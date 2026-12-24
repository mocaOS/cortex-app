/**
 * a19 — Inspector DOM integration against the real loopback daemon.
 *
 * Fetches the shipped `/ui?locale=` document from a real `createCortexHttpServer`,
 * runs the exact inline client bundle inside the zero-dependency DOM shim and
 * drives the keyboard-only workshop flow through real a16 `/v1/impact/preview`
 * and `/v1/impact/cancel` responses. DOM simulation only — no live-browser or
 * WCAG/human-AT claim.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  createKnowledgePage,
  decisionClaimKey,
  decisionContent,
  generateKeypair,
  type PrincipalKeypair,
} from "../../../packages/core/src/index.ts";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../../../packages/cli/src/index.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";
import {
  ShimDocument,
  ShimEventBase,
  ShimNode,
  ShimStorage,
} from "../../../evals/e2e/test/w53-dom-shim.ts";

type Json = Record<string, any>;

const CLOCK = 1_767_607_800_000;
const SCOPE = "scope:dom:trailhead";
const SUBJECT = "project:trailhead";
const SETTING = "workshop-reservation";
const QUOTE = "The Main Hall workshop is approved for the Trailhead project for up to 4 hours through Friday.";
const PROJECTOR = "A project may borrow the projector for up to 24 hours.";

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  engine: CortexEngine;
  author: PrincipalKeypair;
  reviewer: PrincipalKeypair;
  url: string;
}

async function seedDaemon(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), "cortex-inspector-a19-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => CLOCK, repairPaused: true });
  engines.push(engine);
  const author = generateKeypair("agent:workshop-author", "agent");
  const reviewer = generateKeypair("curator:workshop-lead", "curator");
  const reader = generateKeypair("human:workshop-reader", "human");
  for (const principal of [author, reviewer, reader]) engine.registerPrincipal(principal);
  engine.createScope(
    {
      id: SCOPE,
      name: "Trailhead",
      kind: "team",
      resolutionPolicies: [
        {
          schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
          revision: "dom-policy@1",
          effectiveFrom: 0,
          issuedAt: CLOCK,
          settings: [
            {
              setting: SETTING,
              defaultSourceScopes: [SCOPE],
              registerSourceScopes: [SCOPE],
              decisionScopes: [SCOPE],
              decisionMakerPrincipalIds: [reviewer.principalId],
            },
          ],
        },
      ],
      resolutionRegisters: [
        {
          sourceId: "register-dom",
          settings: [SETTING],
          subjects: [SUBJECT],
          method: "register",
          revision: "register:dom@1",
          authorized: true,
          configured: true,
        },
      ],
    },
    reviewer,
  );
  const handbook = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: "The Main Hall workshop may be reserved for up to 2 hours.",
      sourceUri: "workshop://handbook",
      sourceClass: "handbook",
      evidenceId: "ev:dom-handbook",
      cryptoShred: false,
      validAt: 0,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: { role: "default", subject: "*", setting: SETTING },
    },
    reviewer,
  );
  const defaultStatement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: "handbook@1#workshop",
    role: "default" as const,
    subject: "*",
    setting: SETTING,
    value: "2",
    unit: "hours",
    validAt: 0,
  };
  const defaultBelief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "fact",
      claimKey: decisionClaimKey(defaultStatement),
      content: decisionContent(defaultStatement),
      derivedFrom: [handbook.id],
      quotes: ["The Main Hall workshop may be reserved for up to 2 hours."],
      validAt: 0,
      beliefId: "belief-dom-default",
      metadata: { role: "default", subject: "*", setting: SETTING },
    },
    author,
  );
  engine.approveBelief(defaultBelief.id, defaultBelief.payloadHash, reviewer);
  const projector = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: PROJECTOR,
      sourceUri: "workshop://handbook/projector",
      sourceClass: "handbook",
      evidenceId: "ev:dom-projector",
      cryptoShred: false,
      validAt: 0,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: { role: "default", subject: "equipment:projector", setting: "loan-window" },
    },
    reviewer,
  );
  const grantEvidence = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: QUOTE,
      sourceUri: "workshop://register/trailhead/grant-4h",
      sourceClass: "grant",
      evidenceId: "ev:dom-grant-4h",
      cryptoShred: false,
      validAt: CLOCK,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: { role: "grant", subject: SUBJECT, setting: SETTING, target: "grant:trailhead" },
    },
    reviewer,
  );
  const grantStatement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: "grant:trailhead",
    role: "grant" as const,
    subject: SUBJECT,
    setting: SETTING,
    value: "4",
    unit: "hours",
    validAt: CLOCK,
    invalidAt: CLOCK + 86_400_000,
  };
  const grantBelief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "fact",
      claimKey: decisionClaimKey(grantStatement),
      content: decisionContent(grantStatement),
      derivedFrom: [grantEvidence.id],
      quotes: [QUOTE],
      validAt: CLOCK,
      invalidAt: CLOCK + 86_400_000,
      beliefId: "belief-dom-grant",
      metadata: {
        role: "grant",
        subject: SUBJECT,
        setting: SETTING,
        target: "grant:trailhead",
        replacementValue: "3",
      },
      entities: [
        { name: SUBJECT, kind: "project" },
        { name: SETTING, kind: "setting" },
      ],
      relations: [{ from: SUBJECT, to: SETTING, predicate: SETTING }],
    },
    author,
  );
  engine.approveBelief(grantBelief.id, grantBelief.payloadHash, reviewer);
  await createKnowledgePage(engine, author, {
    scopeId: SCOPE,
    slug: "trailhead-operations",
    title: "Trailhead operations",
    sections: [
      {
        sectionKey: "projector-loan",
        heading: "Projector loan",
        body: PROJECTOR,
        derivedFromIds: [projector.id],
        quotes: [{ evidenceId: projector.id, quote: PROJECTOR }],
      },
    ],
  });
  const server = createCortexHttpServer(engine, author, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: SCOPE,
    curatorSigner: reviewer,
    uiActorId: reviewer.principalId,
    repairPaused: true,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, author, reviewer, url: info.url };
}

interface DomHarness {
  document: ShimDocument;
  calls: Array<{ url: string; method: string; status: number }>;
  errors: unknown[];
  flush: (rounds?: number, delayMs?: number) => Promise<void>;
  waitFor: (predicate: () => boolean) => Promise<void>;
  cleanup: () => void;
}

function createDomHarness(html: string, baseUrl: string): DomHarness {
  const document = new ShimDocument(html);
  const calls: Array<{ url: string; method: string; status: number }> = [];
  const errors: unknown[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const frames: Array<() => void> = [];
  const record = (error: unknown): void => {
    errors.push(error);
  };
  const guarded = (run: () => void): void => {
    try {
      run();
    } catch (error) {
      record(error);
    }
  };
  const scheduleTimeout = (cb: () => void, ms?: number): ReturnType<typeof setTimeout> => {
    const handle = setTimeout(() => {
      timers.delete(handle);
      guarded(cb);
    }, Number(ms ?? 0));
    timers.add(handle);
    return handle;
  };
  const clearTimer = (handle?: ReturnType<typeof setTimeout> | number): void => {
    if (handle === undefined) return;
    timers.delete(handle as ReturnType<typeof setTimeout>);
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  };
  const scheduleInterval = (cb: () => void, ms?: number): ReturnType<typeof setInterval> => {
    const handle = setInterval(() => guarded(cb), Number(ms ?? 0));
    intervals.add(handle);
    return handle;
  };
  const clearIntervalHandle = (handle?: ReturnType<typeof setInterval> | number): void => {
    if (handle === undefined) return;
    clearInterval(handle as ReturnType<typeof setInterval>);
    for (const entry of [...intervals]) if (entry === handle) intervals.delete(entry);
  };
  const requestFrame = (cb: () => void): number => {
    frames.push(cb);
    return frames.length;
  };
  const flushFrames = (limit: number): void => {
    let drawn = 0;
    while (frames.length > 0 && drawn < limit) {
      const cb = frames.shift();
      drawn += 1;
      if (cb) guarded(cb);
    }
  };
  const flush = async (rounds = 20, delayMs = 6): Promise<void> => {
    for (let round = 0; round < rounds; round += 1) {
      flushFrames(24);
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
    flushFrames(24);
  };
  const waitFor = async (predicate: () => boolean): Promise<void> => {
    for (let round = 0; round < 80; round += 1) {
      flushFrames(24);
      if (predicate()) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 6));
    }
  };
  const onUnhandled = (reason: unknown): void => record(reason);
  process.on("unhandledRejection", onUnhandled);
  const realFetch = globalThis.fetch.bind(globalThis);
  const fetchImpl = (async (input: unknown, init?: Record<string, unknown>) => {
    const raw = String(input);
    const url = raw.startsWith("http") ? raw : new URL(raw, baseUrl).href;
    const method = String(init?.method ?? "GET").toUpperCase();
    const response = await realFetch(url, init as RequestInit);
    const text = await response.text();
    calls.push({ url, method, status: response.status });
    return {
      ok: response.ok,
      status: response.status,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  }) as unknown as typeof fetch;
  const base = new URL(baseUrl);
  const location = {
    href: `${baseUrl}/ui`,
    origin: base.origin,
    protocol: base.protocol,
    host: base.host,
    hostname: base.hostname,
    port: base.port,
    pathname: "/ui",
    search: "",
    hash: "",
    toString: () => `${baseUrl}/ui`,
  };
  const history = { state: null, length: 1, pushState: () => undefined, replaceState: () => undefined, back: () => undefined, forward: () => undefined };
  const sessionStorage = new ShimStorage();
  const localStorage = new ShimStorage();
  const windowShim: Record<string, unknown> = {
    document,
    location,
    history,
    navigator: { userAgent: "cortex-inspector-a19-dom", clipboard: undefined },
    localStorage,
    sessionStorage,
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout: scheduleTimeout,
    clearTimeout: clearTimer,
    setInterval: scheduleInterval,
    clearInterval: clearIntervalHandle,
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    confirm: () => true,
    fetch: fetchImpl,
    URL,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  try {
    const factory = new Function(
      "window",
      "document",
      "navigator",
      "location",
      "history",
      "localStorage",
      "sessionStorage",
      "fetch",
      "Event",
      "CustomEvent",
      "URL",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "FormData",
      "File",
      `${INSPECTOR_CLIENT_JS}\n//# sourceURL=cortex-inspector-a19-dom.js\n`,
    );
    factory(
      windowShim,
      document,
      windowShim["navigator"],
      location,
      history,
      localStorage,
      sessionStorage,
      fetchImpl,
      ShimEventBase,
      ShimEventBase,
      URL,
      requestFrame,
      () => undefined,
      scheduleTimeout,
      clearTimer,
      scheduleInterval,
      clearIntervalHandle,
      globalThis.FormData,
      globalThis.File,
    );
  } catch (error) {
    record(error);
  }
  return {
    document,
    calls,
    errors,
    flush,
    waitFor,
    cleanup: () => {
      process.off("unhandledRejection", onUnhandled);
      for (const handle of timers) clearTimeout(handle);
      for (const handle of intervals) clearInterval(handle);
      frames.length = 0;
      document.activeElement = null;
    },
  };
}

function pressKey(document: ShimDocument, node: ShimNode, key: string): void {
  node.focus();
  const event = document.createEvent("keydown", { key, target: node });
  node.dispatchEvent(event);
  if (!event.defaultPrevented && key === "Enter" && node.localName === "button") node.click();
}

describe("a19 Inspector real-daemon DOM", () => {
  test("serves localized German markup and drives a real preview -> Escape cancel flow", async () => {
    const fixture = await seedDaemon();
    const auditsBefore = fixture.engine.listAuditEntries().length;
    const deResponse = await fetch(`${fixture.url}/ui?locale=de`);
    expect(deResponse.status).toBe(200);
    const html = await deResponse.text();
    expect(html).toContain('<html lang="de"');
    expect(html).toContain("Beziehungen");
    expect(html).toContain("Korrigieren");
    expect(html).toContain("Abbrechen");
    const harness = createDomHarness(html, fixture.url);
    try {
      await harness.waitFor(() => {
        const table = harness.document.getElementById("relationship-table");
        return table?.getAttribute("data-state") === "ready";
      });
      await harness.flush();
      expect(harness.errors).toEqual([]);
      const table = harness.document.getElementById("relationship-table")!;
      expect(table.textContent).toContain(QUOTE);
      const row = table.querySelectorAll("tr").find((entry) => entry.textContent.includes(QUOTE))!;
      expect(row).toBeDefined();
      const correct = row
        .querySelectorAll("button")
        .find((button) => button.getAttribute("data-action") === "correct")!;
      expect(correct).toBeDefined();
      expect(correct.textContent).toBe("Korrigieren");
      pressKey(harness.document, correct, "Enter");
      await harness.waitFor(() => harness.document.getElementById("impact-preview")?.getAttribute("data-state") === "ready");
      const dialog = harness.document.getElementById("impact-preview")!;
      expect(dialog.hidden).toBe(false);
      expect(harness.document.getElementById("impact-preview-title")!.textContent).toBe("Korrektur");
      expect(harness.document.getElementById("impact-confirm")!.textContent).toBe("Korrektur bestätigen");
      const body = harness.document.getElementById("impact-preview-body")!.textContent;
      expect(body).toContain("section:projector-loan");
      expect(body).toContain("localVerified.changedIds");
      expect(body).toContain("remoteErasureClaimed: false");
      expect(body).toContain("localCertificateScope: local_store_only");
      expect(harness.calls.some((call) => call.url.includes("/v1/impact/preview") && call.status === 200)).toBe(true);
      const active = harness.document.activeElement ?? dialog;
      pressKey(harness.document, active, "Escape");
      await harness.flush(8);
      expect(dialog.hidden).toBe(true);
      expect(harness.calls.some((call) => call.url.includes("/v1/impact/cancel") && call.status === 200)).toBe(true);
      expect(fixture.engine.listAuditEntries().length).toBe(auditsBefore);
      expect(harness.errors).toEqual([]);
    } finally {
      harness.cleanup();
    }
  });
});
