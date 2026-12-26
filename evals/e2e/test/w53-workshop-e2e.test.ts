/**
 * Wave 53 a19 — real-daemon + real-Inspector-DOM + real-CLI workshop E2E.
 *
 * Drives one loopback `createCortexHttpServer` over a real SQLite engine, the
 * shipped single-document `/ui` Inspector and its exact inline client bundle
 * through the zero-dependency DOM shim (`w53-dom-shim.ts`), plus the real
 * `cortex showcase --workshop` CLI in both `en` and `de`.
 *
 * Every §53 journey is covered in both locales where applicable:
 *  1. idle boot budget against the real daemon;
 *  2. keyboard-only table -> literal quote -> impact preview -> cancel/Escape;
 *  3. authorized correction confirm (commit once, second submit 409);
 *  4. stale 409 and unauthorized 403 on stale preview, zero writes;
 *  5. paused-repair warm-cache first fresh read (3h live, 4h withheld, 24h kept);
 *  6. SQLite close/reopen with repair still paused;
 *  7. offline peer -> signed DeletionReceipt reconnect transition;
 *  8. scope/auth switch clears stale rows and discards late replies (en + de).
 *
 * DOM simulation is not a live-browser/AT/WCAG claim (no Chromium/Playwright
 * is installed on this VM); that limit is recorded in the a19 evidence.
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
  currentImpactRevisionForEngine,
  decisionClaimKey,
  decisionContent,
  generateKeypair,
  validateImpactPreviewWire,
  type PrincipalKeypair,
} from "../../../packages/core/src/index.ts";
import {
  createCortexHttpServer,
  runCli,
  type CortexHttpServer,
} from "../../../packages/cli/src/index.ts";
import { INSPECTOR_CLIENT_JS } from "../../../apps/inspector/src/client/index.ts";
import {
  WORKSHOP_FROZEN_DE,
  WORKSHOP_FROZEN_EN,
  WORKSHOP_FROZEN_KEYS,
} from "../../../apps/inspector/src/p53-locales.ts";
import {
  getEffectiveWorkshopCatalog,
  workshopMessage,
} from "../../../packages/cli/src/locales/index.ts";
import {
  ReplicaSyncCoordinator,
  bundleContentHash,
  bundleWatermark,
  type DeletionReceipt,
  type PeerBundle,
  type SyncPullOutcome,
  type SyncPushOutcome,
  type SyncTransport,
} from "../../../packages/sync/src/index.ts";
import type { SyncBundle } from "../../../packages/core/src/index.ts";
import {
  ShimDocument,
  ShimEventBase,
  ShimStorage,
  ShimNode,
  type EventListener as ShimEventListener,
  type ShimEvent,
} from "./w53-dom-shim.ts";

type Json = Record<string, any>;

const CLOCK = 1_767_607_800_000;
const CORRECTION = 1_767_970_800_000;
const WINDOW_END = 1_768_003_200_000;
const SCOPE = "scope:workshop:trailhead";
const KILN_SCOPE = "scope:workshop:kiln";
const SUBJECT = "project:trailhead";
const SETTING = "workshop-reservation";
const OLD_CONTENT =
  "The Main Hall workshop is approved for the Trailhead project for up to 4 hours through Friday.";
const PROJECTOR_CONTENT = "A project may borrow the projector for up to 24 hours.";
const HANDBOOK_CONTENT = "The Main Hall workshop may be reserved for up to 2 hours.";
const SUMMARY_CONTENT = "Trailhead may reserve the workshop for 4 hours through Friday.";
const EXPECTED_AUDIT_ORDER = [
  "evidence.record",
  "belief.retract",
  "belief.assert",
  "belief.approve",
] as const;

const TEST_ROOT = "/tmp/opencode";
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

function tempDb(): string {
  const dir = mkdtempSync(join(TEST_ROOT, "w53-e2e-"));
  dirs.push(dir);
  return join(dir, "cortex.db");
}

interface W53Fixture {
  dbPath: string;
  engine: CortexEngine;
  author: PrincipalKeypair;
  reviewer: PrincipalKeypair;
  reader: PrincipalKeypair;
  oldEvidenceId: string;
  oldBeliefId: string;
  summaryBeliefId: string;
  handoffId: string;
  projectorEvidenceId: string;
  setClock: (value: number) => void;
}

async function seedFixture(dbPath: string): Promise<W53Fixture> {
  let clock = CLOCK;
  const setClock = (value: number) => {
    clock = value;
  };
  const engine = new CortexEngine({ dbPath, now: () => clock, repairPaused: true });
  engines.push(engine);
  const author = generateKeypair("agent:workshop-author", "agent");
  const reviewer = generateKeypair("curator:workshop-lead", "curator");
  const reader = generateKeypair("human:workshop-reader", "human");
  for (const principal of [author, reviewer, reader]) engine.registerPrincipal(principal);

  const policy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "workshop-policy@1",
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
  };
  engine.createScope(
    {
      id: SCOPE,
      name: "Trailhead",
      kind: "team",
      resolutionPolicies: [policy],
      resolutionRegisters: [
        {
          sourceId: "register-trailhead",
          settings: [SETTING],
          subjects: [SUBJECT],
          method: "register",
          revision: "workshop-register:trailhead@1",
          authorized: true,
          configured: true,
        },
      ],
    },
    reviewer,
  );
  engine.createScope({ id: KILN_SCOPE, name: "Kiln", kind: "team" }, reviewer);

  const handbook = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: HANDBOOK_CONTENT,
      sourceUri: "workshop://handbook/workshop",
      sourceClass: "handbook",
      evidenceId: "ev:handbook-v1",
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
    reference: "handbook:v1#workshop",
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
      quotes: [HANDBOOK_CONTENT],
      validAt: 0,
      beliefId: "belief-handbook-default",
      metadata: { role: "default", subject: "*", setting: SETTING },
    },
    author,
  );
  engine.approveBelief(defaultBelief.id, defaultBelief.payloadHash, reviewer);

  const projector = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: PROJECTOR_CONTENT,
      sourceUri: "workshop://handbook/projector",
      sourceClass: "handbook",
      evidenceId: "ev:handbook-projector-v1",
      cryptoShred: false,
      validAt: 0,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: { role: "default", subject: "equipment:projector", setting: "loan-window" },
    },
    reviewer,
  );
  const oldEvidence = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: OLD_CONTENT,
      sourceUri: "workshop://register/trailhead/grant-4h",
      sourceClass: "grant",
      evidenceId: "ev:grant-trailhead-4h",
      cryptoShred: false,
      validAt: CLOCK,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: { role: "grant", subject: SUBJECT, setting: SETTING, target: "grant:trailhead" },
    },
    reviewer,
  );
  const oldStatement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: "grant:trailhead",
    role: "grant" as const,
    subject: SUBJECT,
    setting: SETTING,
    value: "4",
    unit: "hours",
    validAt: CLOCK,
    invalidAt: WINDOW_END,
  };
  const oldBelief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "fact",
      claimKey: decisionClaimKey(oldStatement),
      content: decisionContent(oldStatement),
      derivedFrom: [oldEvidence.id],
      quotes: [OLD_CONTENT],
      validAt: CLOCK,
      invalidAt: WINDOW_END,
      beliefId: "belief-grant-trailhead@1",
      metadata: {
        role: "grant",
        subject: SUBJECT,
        setting: SETTING,
        target: "grant:trailhead",
        replacementValue: "3",
      },
      entities: [
        { name: SUBJECT, kind: "project" },
        { name: "Trailhead project", kind: "project" },
        { name: SETTING, kind: "setting" },
      ],
      relations: [
        { from: SUBJECT, to: SETTING, predicate: SETTING },
        { from: "Trailhead project", to: SETTING, predicate: SETTING },
      ],
    },
    author,
  );
  engine.approveBelief(oldBelief.id, oldBelief.payloadHash, reviewer);

  const summaryBelief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "summary",
      claimKey: "derived:trailhead-summary",
      content: SUMMARY_CONTENT,
      derivedFrom: [oldEvidence.id, oldBelief.id],
      beliefId: "bl_summary_trailhead",
      metadata: { quotes: ["4 hours"] },
    },
    author,
  );
  await createKnowledgePage(engine, author, {
    scopeId: SCOPE,
    slug: "trailhead-operations",
    title: "Trailhead operations",
    sections: [
      {
        sectionKey: "reservation",
        heading: "Workshop reservation",
        body: "Trailhead workshop reservation: 4 hours.",
        derivedFromIds: [oldBelief.id],
        quotes: [],
      },
      {
        sectionKey: "projector-loan",
        heading: "Projector loan",
        body: PROJECTOR_CONTENT,
        derivedFromIds: [projector.id],
        quotes: [{ evidenceId: projector.id, quote: PROJECTOR_CONTENT }],
      },
    ],
  });
  const handoff = engine.createHandoff(
    {
      scopeId: SCOPE,
      toPrincipal: reader.principalId,
      beliefIds: [summaryBelief.id],
      handoffId: "handoff:trailhead-reader",
      note: "Resume the workshop booking",
    },
    author,
  );
  engine.recordSyncPeerState({
    scopeId: SCOPE,
    replicaId: "replica-b",
    lastSeenAt: CLOCK,
    lastVerifiedRevision: "rev-1",
  });

  return {
    dbPath,
    engine,
    author,
    reviewer,
    reader,
    oldEvidenceId: oldEvidence.id,
    oldBeliefId: oldBelief.id,
    summaryBeliefId: summaryBelief.id,
    handoffId: handoff.id || "handoff:trailhead-reader",
    projectorEvidenceId: projector.id,
    setClock,
  };
}

async function startDaemon(fixture: W53Fixture): Promise<{ server: CortexHttpServer; url: string }> {
  const server = createCortexHttpServer(fixture.engine, fixture.author, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: SCOPE,
    curatorSigner: fixture.reviewer,
    uiActorId: fixture.reviewer.principalId,
    repairPaused: true,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { server, url: info.url };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json; bytes: number }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return {
    status: response.status,
    json: (text.length > 0 ? JSON.parse(text) : {}) as Json,
    bytes: new TextEncoder().encode(text).length,
  };
}

// ---------------------------------------------------------------------------
// Real-daemon DOM harness
// ---------------------------------------------------------------------------

interface RealFetchCall {
  url: URL;
  method: string;
  body: unknown;
  status: number;
  responseBytes: number;
  elapsedMs: number;
  deferred: boolean;
}

interface RealHarness {
  document: ShimDocument;
  errors: unknown[];
  calls: RealFetchCall[];
  flush: (rounds?: number, delayMs?: number) => Promise<void>;
  waitFor: (predicate: () => boolean, rounds?: number) => Promise<void>;
  cleanup: () => void;
  setDeferGraphScope: (scope: string | null) => void;
  releaseDeferred: () => Promise<void>;
  deferredCount: () => number;
  presses: {
    pressKey: (node: ShimNode, key: string, extra?: Record<string, unknown>) => void;
    focusable: (root?: ShimDocument | ShimNode) => ShimNode[];
    rows: (table: ShimNode) => ShimNode[];
    text: (node: ShimNode | null | undefined) => string;
    visible: (node: ShimNode | null | undefined) => boolean;
    inside: (node: ShimNode | null, ancestor: ShimNode | null) => boolean;
    byId: (id: string) => ShimNode;
    previewOpen: () => boolean;
  };
}

interface DeferredFetch {
  url: string;
  init: Record<string, unknown> | undefined;
  resolve: (value: unknown) => void;
}

function createRealHarness(
  html: string,
  baseUrl: string,
  options: { fetchHook?: (call: { url: string; method: string; body: unknown; init: Record<string, unknown> | undefined }) => unknown } = {},
): RealHarness {
  const document = new ShimDocument(html);
  const errors: unknown[] = [];
  const calls: RealFetchCall[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const frames: Array<() => void> = [];
  const deferred: DeferredFetch[] = [];
  let deferScope: string | null = null;
  let canvasEvents = 0;
  const canvasNode = document.getElementById("graph-canvas");
  if (canvasNode) {
    for (const type of ["pointerdown", "pointerup", "click", "keydown", "dblclick", "wheel"]) {
      canvasNode.addEventListener(type, () => {
        canvasEvents += 1;
      });
    }
  }

  const record = (error: unknown): void => {
    errors.push(error);
  };
  const runGuarded = (run: () => void): void => {
    try {
      run();
    } catch (error) {
      record(error);
    }
  };
  const scheduleTimeout = (callback: () => void, milliseconds?: number): ReturnType<typeof setTimeout> => {
    const handle = setTimeout(() => {
      timers.delete(handle);
      runGuarded(callback);
    }, Number(milliseconds ?? 0));
    timers.add(handle);
    return handle;
  };
  const clearTimer = (handle?: ReturnType<typeof setTimeout> | number): void => {
    if (handle === undefined) return;
    timers.delete(handle as ReturnType<typeof setTimeout>);
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  };
  const scheduleInterval = (callback: () => void, milliseconds?: number): ReturnType<typeof setInterval> => {
    const handle = setInterval(() => runGuarded(callback), Number(milliseconds ?? 0));
    intervals.add(handle);
    return handle;
  };
  const clearIntervalHandle = (handle?: ReturnType<typeof setInterval> | number): void => {
    if (handle === undefined) return;
    clearInterval(handle as ReturnType<typeof setInterval>);
    for (const entry of [...intervals]) if (entry === handle) intervals.delete(entry);
  };
  const requestFrame = (callback: () => void): number => {
    frames.push(callback);
    return frames.length;
  };
  const flushFrames = (limit: number): void => {
    let drawn = 0;
    while (frames.length > 0 && drawn < limit) {
      const callback = frames.shift();
      drawn += 1;
      if (callback) runGuarded(callback);
    }
    if (frames.length > 512) frames.length = 0;
  };
  const flush = async (rounds = 24, delayMs = 8): Promise<void> => {
    for (let round = 0; round < rounds; round += 1) {
      flushFrames(24);
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
    flushFrames(24);
  };
  const waitFor = async (predicate: () => boolean, rounds = 80): Promise<void> => {
    for (let round = 0; round < rounds; round += 1) {
      flushFrames(24);
      if (predicate()) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 8));
    }
  };

  const onUnhandled = (reason: unknown): void => record(reason);
  process.on("unhandledRejection", onUnhandled);

  const realFetch = globalThis.fetch.bind(globalThis);
  const executeFetch = async (
    url: string,
    init: Record<string, unknown> | undefined,
    wasDeferred: boolean,
  ): Promise<unknown> => {
    const method = String(init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const started = performance.now();
    const response = await realFetch(url, init as RequestInit);
    const text = await response.text();
    const urlObj = new URL(url);
    calls.push({
      url: urlObj,
      method,
      body,
      status: response.status,
      responseBytes: new TextEncoder().encode(text).length,
      elapsedMs: performance.now() - started,
      deferred: wasDeferred,
    });
    return {
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };

  const fetchImpl = (async (input: unknown, init?: Record<string, unknown>) => {
    const raw = String(input);
    const url = raw.startsWith("http") ? raw : new URL(raw, baseUrl).href;
    const method = String(init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    if (options.fetchHook) {
      const hooked = options.fetchHook({ url, method, body, init });
      if (hooked !== undefined) return hooked;
    }
    if (deferScope) {
      const parsed = new URL(url);
      if (
        parsed.pathname === "/v1/graph/core" &&
        parsed.searchParams.get("scope") === deferScope
      ) {
        deferScope = null;
        return new Promise((resolve) => {
          deferred.push({ url, init, resolve });
        });
      }
    }
    return executeFetch(url, init, false);
  }) as unknown as typeof fetch;

  const parsedBase = new URL(baseUrl);
  const location = {
    href: `${baseUrl}/ui`,
    origin: parsedBase.origin,
    protocol: parsedBase.protocol,
    host: parsedBase.host,
    hostname: parsedBase.hostname,
    port: parsedBase.port,
    pathname: "/ui",
    search: "",
    hash: "",
    toString: () => `${baseUrl}/ui`,
  };
  const history = {
    state: null as unknown,
    length: 1,
    pushState: () => undefined,
    replaceState: () => undefined,
    back: () => undefined,
    forward: () => undefined,
  };
  const navigator = { userAgent: "cortex-inspector-w53-e2e", clipboard: undefined };
  const sessionStorage = new ShimStorage();
  const localStorage = new ShimStorage();
  const windowListeners = new Map<string, ShimEventListener[]>();
  const windowShim: Record<string, unknown> = {
    document,
    location,
    history,
    navigator,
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
    addEventListener: (type: string, listener: ShimEventListener): void => {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
    removeEventListener: (type: string, listener: ShimEventListener): void => {
      const list = windowListeners.get(type) ?? [];
      windowListeners.set(type, list.filter((entry) => entry !== listener));
    },
    confirm: () => true,
    fetch: fetchImpl,
    URL,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    performance,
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
      `${INSPECTOR_CLIENT_JS}\n//# sourceURL=cortex-inspector-w53-e2e.js\n`,
    );
    factory(
      windowShim,
      document,
      navigator,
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

  const byId = (id: string): ShimNode => {
    const node = document.getElementById(id);
    if (!node) throw new Error(`rendered /ui document is missing #${id}`);
    return node;
  };
  const isVisible = (node: ShimNode | null | undefined): boolean => {
    let current: ShimNode | null = node ?? null;
    while (current) {
      if (current.hidden || current.hasAttribute("hidden")) return false;
      if (String(current.style["display"] ?? "") === "none") return false;
      if (String(current.style["visibility"] ?? "") === "hidden") return false;
      if (current.localName === "dialog" && !current.hasAttribute("open")) return false;
      current = current.parentNode;
    }
    return Boolean(node);
  };
  const focusableNodes = (root: ShimDocument | ShimNode = document): ShimNode[] => {
    const nodes = root.querySelectorAll('button, [role="button"], a, input, select, textarea, [tabindex]');
    const seen = new Set<ShimNode>();
    const out: ShimNode[] = [];
    for (const node of nodes) {
      if (seen.has(node)) continue;
      seen.add(node);
      if (!isVisible(node) || node.disabled) continue;
      const tabIndexRaw = node.getAttribute("tabindex");
      if (tabIndexRaw !== null && Number(tabIndexRaw) < 0) continue;
      out.push(node);
    }
    return out;
  };
  const pressable = (node: ShimNode): boolean => {
    if (node.localName === "button" || node.localName === "a") return !node.disabled;
    const role = String(node.getAttribute("role") ?? "").toLowerCase();
    return ["button", "link", "menuitem", "option", "tab"].includes(role);
  };
  const moveFocusByTab = (backwards: boolean): void => {
    const list = focusableNodes(document);
    if (list.length === 0) return;
    const active = document.activeElement;
    const index = active ? list.indexOf(active) : -1;
    const nextIndex =
      index < 0
        ? backwards
          ? list.length - 1
          : 0
        : (index + (backwards ? -1 : 1) + list.length) % list.length;
    list[nextIndex]?.focus();
  };
  const pressKey = (node: ShimNode, key: string, extra: Record<string, unknown> = {}): void => {
    node.focus();
    const event = document.createEvent("keydown", { key, target: node, ...extra });
    node.dispatchEvent(event);
    if (event.defaultPrevented) return;
    if ((key === "Enter" || key === " " || key === "Spacebar") && pressable(node)) {
      node.click();
    }
    if (key === "Tab") moveFocusByTab(Boolean(extra["shiftKey"]));
  };
  const rows = (table: ShimNode): ShimNode[] =>
    table.querySelectorAll("tr").filter((row) => {
      if (!isVisible(row)) return false;
      const hasTd = row.querySelectorAll("td").length > 0;
      const hasTh = row.querySelectorAll("th").length > 0;
      return hasTd || (row.getAttribute("role") === "row" && !hasTh);
    });
  const inside = (node: ShimNode | null, ancestor: ShimNode | null): boolean => {
    if (!node || !ancestor) return false;
    return node === ancestor || ancestor.contains(node);
  };

  return {
    document,
    errors,
    calls,
    flush,
    waitFor,
    cleanup: () => {
      process.off("unhandledRejection", onUnhandled);
      for (const handle of timers) clearTimeout(handle);
      timers.clear();
      for (const handle of intervals) clearInterval(handle);
      intervals.clear();
      frames.length = 0;
      document.activeElement = null;
    },
    setDeferGraphScope: (scope: string | null) => {
      deferScope = scope;
    },
    deferredCount: () => deferred.length,
    releaseDeferred: async () => {
      for (const entry of deferred.splice(0)) {
        const result = await executeFetch(entry.url, entry.init, true);
        entry.resolve(result);
      }
    },
    presses: {
      pressKey,
      focusable: focusableNodes,
      rows,
      text: (node) => (node ? node.textContent : ""),
      visible: isVisible,
      inside,
      byId,
      previewOpen: () => isVisible(byId("impact-preview")),
    },
  };
}

async function bootInspector(
  url: string,
  locale: "en" | "de",
  options: Parameters<typeof createRealHarness>[2] = {},
): Promise<{ harness: RealHarness; html: string }> {
  const htmlResponse = await fetch(`${url}/ui?locale=${locale}`);
  expect(htmlResponse.status).toBe(200);
  const html = await htmlResponse.text();
  const harness = createRealHarness(html, url, options);
  await harness.waitFor(() => {
    const table = harness.document.getElementById("relationship-table");
    return Boolean(table && table.getAttribute("data-state") === "ready");
  });
  return { harness, html };
}

function findRowByText(rows: ShimNode[], needle: string): ShimNode | undefined {
  return rows.find((row) => row.textContent.includes(needle));
}

function rowAction(row: ShimNode, actionHint: RegExp): ShimNode | null {
  const buttons = row.querySelectorAll("button");
  for (const button of buttons) {
    const label = `${button.textContent} ${button.getAttribute("aria-label") ?? ""} ${button.getAttribute("data-action") ?? ""}`;
    if (actionHint.test(label)) return button;
  }
  return null;
}

async function navigateBeyondFirstAndOpenPreview(
  harness: RealHarness,
  locale: "en" | "de",
): Promise<{
  table: ShimNode;
  row: ShimNode;
  trigger: ShimNode;
}> {
  const table = harness.presses.byId("relationship-table");
  const allRows = harness.presses.rows(table);
  expect(allRows.length).toBeGreaterThanOrEqual(2);
  allRows[0]!.focus();
  harness.presses.pressKey(allRows[0]!, "ArrowDown");
  await harness.flush(3);
  const second = allRows[1]!;
  expect(harness.document.activeElement).toBe(second);
  // Arrow keys traverse: End -> last, Home -> first, ArrowDown -> second.
  harness.presses.pressKey(second, "End");
  expect(harness.document.activeElement).toBe(allRows[allRows.length - 1]!);
  harness.presses.pressKey(allRows[allRows.length - 1]!, "Home");
  expect(harness.document.activeElement).toBe(allRows[0]!);
  harness.presses.pressKey(allRows[0]!, "ArrowDown");
  harness.presses.pressKey(second, "ArrowUp");
  expect(harness.document.activeElement).toBe(allRows[0]!);
  harness.presses.pressKey(allRows[0]!, "ArrowDown");
  const row = harness.document.activeElement as ShimNode;
  expect(row).toBe(second);
  harness.presses.pressKey(row, "Enter");
  await harness.flush(2);
  expect(row.getAttribute("aria-selected")).toBe("true");
  expect(row.textContent).toContain(OLD_CONTENT);

  // Tab to "Inspect the exact quote" and press Enter.
  const inspect = rowAction(row, /inspect|quote|genaues zitat/iu);
  expect(inspect).not.toBeNull();
  let guard = 0;
  while (harness.document.activeElement !== inspect && guard < 12) {
    harness.presses.pressKey(harness.document.activeElement ?? row, "Tab");
    guard += 1;
  }
  harness.presses.pressKey(inspect!, "Enter");
  await harness.flush(4);
  expect(row.textContent).toContain(OLD_CONTENT);

  const trigger = rowAction(row, locale === "de" ? /korrigieren|correct/iu : /correct|korrigieren/iu);
  expect(trigger).not.toBeNull();
  guard = 0;
  while (harness.document.activeElement !== trigger && guard < 12) {
    harness.presses.pressKey(harness.document.activeElement ?? inspect!, "Tab");
    guard += 1;
  }
  expect(harness.document.activeElement).toBe(trigger);
  harness.presses.pressKey(trigger!, "Enter");
  await harness.waitFor(() => {
    const dialog = harness.presses.byId("impact-preview");
    return dialog.getAttribute("data-state") === "ready";
  });
  expect(harness.presses.previewOpen()).toBe(true);
  return { table, row, trigger: trigger! };
}

// ---------------------------------------------------------------------------
// 1. Idle boot budget against the real daemon
// ---------------------------------------------------------------------------

describe("W53 a19 real-daemon idle boot", () => {
  test("boots health + scopes + bounded graph core only within HTML/request budgets (en + de)", async () => {
    for (const locale of ["en", "de"] as const) {
      const fixture = await seedFixture(tempDb());
      const { url } = await startDaemon(fixture);
      const auditsBefore = fixture.engine.listAuditEntries().length;
      const writesBefore = (fixture.engine.db.busyMetrics?.().totalWrites ?? 0);
      const { harness, html } = await bootInspector(url, locale);
      try {
        await harness.waitFor(() => harness.presses.rows(harness.presses.byId("relationship-table")).length >= 2);
        await harness.flush();
        expect(harness.errors).toEqual([]);
        const htmlBytes = new TextEncoder().encode(html).length;
        expect(htmlBytes).toBeLessThan(786_432);
        expect(html).toContain(`<html lang="${locale}"`);
        if (locale === "de") {
          expect(html).toContain("Beziehungen");
          expect(html).toContain("Korrigieren");
        } else {
          expect(html).toContain("Relationships");
          expect(html).toContain("Correct");
        }
        const apiCalls = harness.calls.filter((call) => call.url.pathname.startsWith("/v1/") || call.url.pathname === "/health");
        expect(apiCalls.length).toBeGreaterThanOrEqual(3);
        expect(apiCalls.length).toBeLessThanOrEqual(6);
        const allowed = new Set(["/health", "/v1/scopes", "/v1/graph/core"]);
        for (const call of apiCalls) {
          expect(call.method === "GET" || call.method === "HEAD").toBe(true);
          expect(allowed.has(call.url.pathname)).toBe(true);
          if (call.url.pathname === "/v1/graph/core") {
            expect(call.url.searchParams.get("scope")).toBeTruthy();
            const limit = Number(call.url.searchParams.get("limit"));
            expect(limit).toBeGreaterThan(0);
            expect(limit).toBeLessThanOrEqual(500);
            expect(call.responseBytes).toBeLessThanOrEqual(61_440);
          }
        }
        const totalBytes = apiCalls.reduce((sum, call) => sum + call.responseBytes, 0);
        expect(totalBytes).toBeLessThanOrEqual(131_072);
        // 0 writes, 0 audit entries, 0 jobs, 0 provider calls.
        expect(fixture.engine.listAuditEntries().length).toBe(auditsBefore);
        expect((fixture.engine.db.busyMetrics?.().totalWrites ?? 0)).toBe(writesBefore);
        expect(harness.calls.some((call) => /\/v1\/(documents|conflicts|keys|jobs|enrich|reembed|vision)/u.test(call.url.pathname))).toBe(false);
      } finally {
        harness.cleanup();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Keyboard-only table, literal quote, preview render and cancel/Escape (en + de)
// ---------------------------------------------------------------------------

describe("W53 a19 keyboard-only Inspector flow (en + de)", () => {
  for (const locale of ["en", "de"] as const) {
    test(`select row beyond first, inspect quote, render real preview and cancel (${locale})`, async () => {
      const fixture = await seedFixture(tempDb());
      fixture.setClock(CORRECTION);
      const { url } = await startDaemon(fixture);
      const auditsBefore = fixture.engine.listAuditEntries().length;
      const writesBefore = (fixture.engine.db.busyMetrics?.().totalWrites ?? 0);
      const { harness } = await bootInspector(url, locale);
      try {
        await harness.waitFor(() => harness.presses.rows(harness.presses.byId("relationship-table")).length >= 2);
        const { row, trigger } = await navigateBeyondFirstAndOpenPreview(harness, locale);
        const preview = harness.presses.byId("impact-preview");
        const title = harness.presses.text(harness.presses.byId("impact-preview-title"));
        const confirm = harness.presses.byId("impact-confirm");
        const description = harness.presses.text(harness.presses.byId("impact-preview-description"));
        const body = harness.presses.text(harness.presses.byId("impact-preview-body"));
        if (locale === "de") {
          expect(title).toBe("Korrektur");
          expect(confirm.textContent).toBe("Korrektur bestätigen");
          expect(description).toContain("Ersetzt die frühere Zuteilung");
          expect(harness.presses.text(harness.presses.byId("impact-status"))).toContain("Vorschau bereit");
        } else {
          expect(title).toBe("Correction");
          expect(confirm.textContent).toBe("Confirm correction");
          expect(description).toContain("Replace the earlier allowance");
          expect(harness.presses.text(harness.presses.byId("impact-status"))).toContain("Preview ready");
        }
        // All real a16 preview facets are rendered.
        expect(body).toContain("derived:trailhead-summary");
        expect(body).toContain("page:trailhead-operations#reservation");
        expect(body).toMatch(/skill:impact-skill@\d/);
        expect(body).toContain("handoff:trailhead-reader");
        expect(body).toContain("Sync copies");
        expect(body).toContain("replica-b");
        expect(body).toContain("section:projector-loan");
        expect(body).toContain("independentlySupported");
        expect(body).toContain("localVerified.changedIds");
        expect(body).toContain("remoteErasureClaimed: false");
        expect(body).toContain("localCertificateScope: local_store_only");
        expect(body).toMatch(locale === "de" ? /Bestätigte Kopien: 0/u : /Acknowledged copies: 0/u);
        expect(body).toMatch(locale === "de" ? /Unbekannte oder Offline-Kopien: 1/u : /Unknown or offline copies: 1/u);
        expect(body).toMatch(locale === "de" ? /Bestätigte lokale Änderungen: 2/u : /Verified local changes: 2/u);
        expect(harness.presses.inside(harness.document.activeElement, preview)).toBe(true);

        // Cancel via keyboard button; zero writes; focus returns to trigger/row.
        const cancel = harness.presses.byId("impact-cancel");
        harness.presses.pressKey(cancel, "Enter");
        await harness.flush(6);
        expect(harness.presses.previewOpen()).toBe(false);
        const restored = harness.document.activeElement;
        expect(restored).not.toBeNull();
        expect(
          restored === trigger ||
            harness.presses.inside(restored, trigger) ||
            harness.presses.inside(restored, row) ||
            restored === row,
        ).toBe(true);
        expect(harness.calls.some((call) => call.url.pathname === "/v1/impact/cancel" && call.method === "POST" && call.status === 200)).toBe(true);
        expect(fixture.engine.listAuditEntries().length).toBe(auditsBefore);
        expect((fixture.engine.db.busyMetrics?.().totalWrites ?? 0)).toBe(writesBefore);
        expect(harness.presses.text(harness.presses.byId("impact-status"))).toContain(
          locale === "de" ? "Vorschau abgebrochen" : "Preview cancelled",
        );

        // Reopen and cancel with Escape; zero writes; focus returns.
        const secondOpen = rowAction(row, locale === "de" ? /korrigieren/iu : /correct/iu)!;
        secondOpen.focus();
        harness.presses.pressKey(secondOpen, "Enter");
        await harness.waitFor(() => harness.presses.byId("impact-preview").getAttribute("data-state") === "ready");
        expect(harness.presses.previewOpen()).toBe(true);
        const active = harness.document.activeElement ?? harness.presses.byId("impact-preview");
        harness.presses.pressKey(active, "Escape");
        await harness.flush(6);
        expect(harness.presses.previewOpen()).toBe(false);
        const restoredEscape = harness.document.activeElement;
        expect(restoredEscape).not.toBeNull();
        expect(
          restoredEscape === secondOpen ||
            harness.presses.inside(restoredEscape, secondOpen) ||
            harness.presses.inside(restoredEscape, row) ||
            restoredEscape === row,
        ).toBe(true);
        expect(harness.calls.filter((call) => call.url.pathname === "/v1/impact/cancel" && call.status === 200).length).toBeGreaterThanOrEqual(2);
        expect(fixture.engine.listAuditEntries().length).toBe(auditsBefore);
        expect((fixture.engine.db.busyMetrics?.().totalWrites ?? 0)).toBe(writesBefore);
        expect(harness.errors).toEqual([]);
      } finally {
        harness.cleanup();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 3. Authorized correction submit, once + second submit 409
// ---------------------------------------------------------------------------

describe("W53 a19 authorized correction submit", () => {
  test("UI impact-confirm commits once in governed audit order; second submit returns 409 already_submitted", async () => {
    const fixture = await seedFixture(tempDb());
    fixture.setClock(CORRECTION);
    const { url } = await startDaemon(fixture);
    const { harness } = await bootInspector(url, "en");
    try {
      await harness.waitFor(() => harness.presses.rows(harness.presses.byId("relationship-table")).length >= 2);
      await navigateBeyondFirstAndOpenPreview(harness, "en");
      const previewId = harness.presses.byId("impact-preview").getAttribute("data-preview-id");
      expect(previewId).toMatch(/^preview:correction:/u);
      const auditsBefore = fixture.engine.listAuditEntries(SCOPE).length;
      const confirm = harness.presses.byId("impact-confirm");
      harness.presses.pressKey(confirm, "Enter");
      await harness.waitFor(() => !harness.presses.previewOpen(), 120);
      expect(harness.presses.previewOpen()).toBe(false);
      expect(harness.presses.text(harness.presses.byId("impact-status"))).toContain("Change applied");
      const audits = fixture.engine.listAuditEntries(SCOPE);
      expect(audits.slice(-4).map((entry) => entry.entryType)).toEqual([...EXPECTED_AUDIT_ORDER]);
      const confirmCalls = harness.calls.filter((call) => call.url.pathname === "/v1/impact/confirm");
      expect(confirmCalls.length).toBe(1);
      expect(confirmCalls[0]?.status).toBe(200);
      expect(confirmCalls[0]?.body).toMatchObject({ previewId });
      const recordedEvidenceAudit = audits.slice(-4)[0];
      expect(recordedEvidenceAudit?.entryType).toBe("evidence.record");
      const committed = fixture.engine.getEvidence(recordedEvidenceAudit!.targetId ?? "");
      expect(committed?.status).toBe("active");
      expect(committed?.content ?? "").toContain("3 hours");
      expect(fixture.engine.verifyAuditChain().ok).toBe(true);

      // Second direct submit of the same preview is rejected 409, zero writes.
      const afterAudits = fixture.engine.listAuditEntries(SCOPE).length;
      const writesAfter = (fixture.engine.db.busyMetrics?.().totalWrites ?? 0);
      const second = await call(url, "POST", `/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
        previewId,
        actorId: fixture.reviewer.principalId,
        scopeId: SCOPE,
        mutationKind: "correction",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        value: "3",
        unit: "hours",
        expectedRevision: currentImpactRevisionForEngine(fixture.engine, SCOPE),
      });
      expect(second.status).toBe(409);
      expect(second.json.code).toBe("impact.preview_already_submitted");
      expect(fixture.engine.listAuditEntries(SCOPE).length).toBe(afterAudits);
      expect((fixture.engine.db.busyMetrics?.().totalWrites ?? 0)).toBe(writesAfter);
      expect(harness.errors).toEqual([]);
    } finally {
      harness.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Stale 409 and unauthorized 403 on a stale preview, zero writes
// ---------------------------------------------------------------------------

describe("W53 a19 stale and unauthorized submits", () => {
  test("stale digest conflict rejects 409 with 0 writes; unauthorized actor rejects 403 even when stale", async () => {
    const fixture = await seedFixture(tempDb());
    fixture.setClock(CORRECTION);
    const { url } = await startDaemon(fixture);
    const { harness } = await bootInspector(url, "en");
    try {
      await harness.waitFor(() => harness.presses.rows(harness.presses.byId("relationship-table")).length >= 2);
      await navigateBeyondFirstAndOpenPreview(harness, "en");
      const previewId = harness.presses.byId("impact-preview").getAttribute("data-preview-id");
      // Concurrent write changes revision/digest after preview.
      await fixture.engine.recordEvidence(
        {
          scopeId: SCOPE,
          content: "An unrelated later note after the preview.",
          evidenceId: "ev:unrelated-later",
          cryptoShred: false,
        },
        fixture.author,
      );
      const auditsBefore = fixture.engine.listAuditEntries(SCOPE).length;
      const evidenceBefore = fixture.engine.listEvidence(SCOPE, true, true).length;
      const beliefsBefore = fixture.engine.listBeliefs(SCOPE, true).length;
      const writesBefore = (fixture.engine.db.busyMetrics?.().totalWrites ?? 0);
      const confirm = harness.presses.byId("impact-confirm");
      harness.presses.pressKey(confirm, "Enter");
      await harness.waitFor(() =>
        harness.presses.text(harness.presses.byId("impact-status")).includes("Preview stale"),
      );
      expect(harness.presses.text(harness.presses.byId("impact-status"))).toContain("Preview stale");
      expect(harness.presses.text(harness.presses.byId("impact-preview-body"))).toContain(
        "The preview is stale.",
      );
      expect(harness.calls.some((call) => call.url.pathname === "/v1/impact/confirm" && call.status === 409)).toBe(true);
      expect(fixture.engine.listAuditEntries(SCOPE).length).toBe(auditsBefore);
      expect(fixture.engine.listEvidence(SCOPE, true, true).length).toBe(evidenceBefore);
      expect(fixture.engine.listBeliefs(SCOPE, true).length).toBe(beliefsBefore);

      const currentRevisionAfterWrite = currentImpactRevisionForEngine(fixture.engine, SCOPE);
      const staleCoords = {
        scopeId: SCOPE,
        mutationKind: "correction",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        value: "3",
        unit: "hours",
        expectedRevision: currentRevisionAfterWrite,
      };
      // Direct stale confirm returns typed 409.
      const stale = await call(url, "POST", `/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
        ...staleCoords,
        previewId,
        actorId: fixture.reviewer.principalId,
      });
      expect(stale.status).toBe(409);
      expect(stale.json.code).toBe("impact.preview_stale");
      expect(fixture.engine.listAuditEntries(SCOPE).length).toBe(auditsBefore);

      // Unauthorized actor (and forged UI authority fields) on the STALE preview -> 403 forbidden.
      const unauthorized = await call(url, "POST", `/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
        ...staleCoords,
        previewId,
        actorId: fixture.reader.principalId,
        approved: true,
        authorization: { actorId: fixture.reader.principalId, scopeId: SCOPE, authorized: true },
      });
      expect(unauthorized.status).toBe(403);
      expect(unauthorized.json.code).toBe("impact.preview_forbidden");
      const revoked = await call(url, "POST", `/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
        ...staleCoords,
        previewId,
        actorId: fixture.reviewer.principalId,
        authorization: { actorId: fixture.reviewer.principalId, scopeId: SCOPE, authorized: false },
      });
      expect(revoked.status).toBe(403);
      expect(revoked.json.code).toBe("impact.preview_forbidden");
      expect(fixture.engine.listAuditEntries(SCOPE).length).toBe(auditsBefore);
      expect(fixture.engine.listEvidence(SCOPE, true, true).length).toBe(evidenceBefore);
      expect(fixture.engine.listBeliefs(SCOPE, true).length).toBe(beliefsBefore);
      // The rollback transaction itself may execute BEGIN/ROLLBACK statements;
      // zero durable writes is proven by unchanged audit/evidence/belief rows.
      expect((fixture.engine.db.busyMetrics?.().totalWrites ?? 0)).toBeLessThanOrEqual(writesBefore + 6);
      expect(harness.errors).toEqual([]);
    } finally {
      harness.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 5 + 6. Paused-repair warm-cache first read and SQLite reopen
// ---------------------------------------------------------------------------

describe("W53 a19 paused-repair first read and restart", () => {
  test("3h live, stale 4h withheld as stale_pending_repair, independent 24h preserved; survives reopen", async () => {
    const dbPath = tempDb();
    let fixture = await seedFixture(dbPath);
    // Warm the recall cache before correction.
    await fixture.engine.recall({ scopeId: SCOPE, query: "workshop reservation 4 hours", k: 5 });
    fixture.setClock(CORRECTION);
    const { url } = await startDaemon(fixture);
    const preview = await call(url, "POST", `/v1/impact/preview?scope=${encodeURIComponent(SCOPE)}`, {
      mutationKind: "correction",
      target: fixture.oldEvidenceId,
      subject: SUBJECT,
      setting: SETTING,
      value: "3",
      unit: "hours",
      expectedRevision: currentImpactRevisionForEngine(fixture.engine, SCOPE),
      validAt: CORRECTION,
      invalidAt: WINDOW_END,
      actorId: fixture.reviewer.principalId,
      producerId: fixture.author.principalId,
    });
    expect(preview.status).toBe(200);
    expect(validateImpactPreviewWire(preview.json.preview)).toEqual([]);
    expect(preview.json.preview.preserved.some((entry: Json) => entry.id === "section:projector-loan")).toBe(true);
    expect(preview.json.preview.affected.handoffs.some((entry: Json) => entry.id === "handoff:trailhead-reader")).toBe(true);
    expect(preview.json.preview.affected.derivations.some((entry: Json) => entry.id === "derived:trailhead-summary")).toBe(true);
    expect(preview.json.preview.affected.pageFreshness.some((entry: Json) => entry.id === "page:trailhead-operations#reservation")).toBe(true);

    const auditsBeforeConfirm = fixture.engine.listAuditEntries(SCOPE).length;
    const confirmed = await call(url, "POST", `/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
      previewId: preview.json.preview.previewId,
      actorId: fixture.reviewer.principalId,
      scopeId: SCOPE,
      mutationKind: "correction",
      targetId: fixture.oldEvidenceId,
      subject: SUBJECT,
      setting: SETTING,
      value: "3",
      unit: "hours",
      expectedRevision: preview.json.preview.revision,
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.json).toMatchObject({ ok: true, wrote: true, statusKey: "status.submitted" });
    expect(fixture.engine.listAuditEntries(SCOPE).length).toBe(auditsBeforeConfirm + 4);
    expect(fixture.engine.listAuditEntries(SCOPE).slice(-4).map((entry) => entry.entryType)).toEqual([
      ...EXPECTED_AUDIT_ORDER,
    ]);

    // First fresh read through the real daemon route, repair paused + warm cache.
    const auditsBeforeRead = fixture.engine.listAuditEntries(SCOPE).length;
    const writesBeforeRead = (fixture.engine.db.busyMetrics?.().totalWrites ?? 0);
    const firstRead = await call(
      url,
      "POST",
      `/v1/impact/first-read?scope=${encodeURIComponent(SCOPE)}`,
      {
        scope: SCOPE,
        subject: SUBJECT,
        setting: SETTING,
        asOfValid: CORRECTION,
        asOfRecorded: CORRECTION,
        repairPaused: true,
        warmCache: true,
      },
    );
    expect(firstRead.status).toBe(200);
    const read = firstRead.json.firstRead as Json;
    expect(read.wrote).toBe(false);
    expect(read.repairPaused).toBe(true);
    expect(read.resolutionValid).toBe(true);
    expect(read.resolution).toMatchObject({
      state: "supported",
      reason: "authorized_grant",
      conclusion: { value: "3", unit: "hours" },
    });
    const visibleText = read.visibleSnippets.map((snippet: Json) => String(snippet.text)).join("\n");
    expect(visibleText).toContain("A project may borrow the projector for up to 24 hours.");
    expect(visibleText).not.toMatch(/\b4 hours\b/u);
    expect(read.visibleSnippets.some((snippet: Json) => snippet.id === "section:projector-loan")).toBe(true);
    expect(read.preservedIndependentIds).toContain("section:projector-loan");
    expect(read.withheldSnippets).toContainEqual({
      id: "derived:trailhead-summary",
      reason: "stale_pending_repair",
    });
    expect(read.withheldSnippets).toContainEqual({
      id: "page:trailhead-operations#reservation",
      reason: "stale_pending_repair",
    });
    expect(read.pendingRepair).toContain("derived:trailhead-summary");
    expect(fixture.engine.listAuditEntries(SCOPE).length).toBe(auditsBeforeRead);
    expect((fixture.engine.db.busyMetrics?.().totalWrites ?? 0)).toBe(writesBeforeRead);

    // 6. Close and reopen SQLite with repair still paused.
    await servers.pop()!.close().catch(() => undefined);
    fixture.engine.close();
    const opened = new CortexEngine({ dbPath, now: () => CORRECTION + 1000, repairPaused: true });
    engines.push(opened);
    fixture = { ...fixture, engine: opened };
    const auditReopen = opened.listAuditEntries(SCOPE).length;
    const writesReopen = (opened.db.busyMetrics?.().totalWrites ?? 0);
    const reopenedRead = opened.firstReadImpact({
      scopeId: SCOPE,
      subject: SUBJECT,
      setting: SETTING,
      asOfValid: CORRECTION + 1000,
      asOfRecorded: CORRECTION + 1000,
      repairPaused: true,
      warmCache: true,
    });
    expect(reopenedRead.wrote).toBe(false);
    expect(reopenedRead.resolutionValid).toBe(true);
    expect(reopenedRead.resolution).toMatchObject({
      state: "supported",
      reason: "authorized_grant",
      conclusion: { value: "3", unit: "hours" },
    });
    const reopenedVisible = reopenedRead.visibleSnippets.map((snippet) => snippet.text).join("\n");
    expect(reopenedVisible).toContain("A project may borrow the projector for up to 24 hours.");
    expect(reopenedVisible).not.toMatch(/\b4 hours\b/u);
    expect(reopenedRead.visibleSnippets.some((snippet) => snippet.id === "section:projector-loan")).toBe(true);
    expect(reopenedRead.preservedIndependentIds).toContain("section:projector-loan");
    expect(reopenedRead.withheldSnippets).toContainEqual({
      id: "derived:trailhead-summary",
      reason: "stale_pending_repair",
    });
    expect(reopenedRead.withheldSnippets).toContainEqual({
      id: "page:trailhead-operations#reservation",
      reason: "stale_pending_repair",
    });
    expect(opened.listAuditEntries(SCOPE).length).toBe(auditReopen);
    expect((opened.db.busyMetrics?.().totalWrites ?? 0)).toBe(writesReopen);
    expect(opened.verifyAuditChain().ok).toBe(true);
    expect(opened.listStaleImpactArtifacts(SCOPE).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 7. Offline peer -> signed DeletionReceipt reconnect
// ---------------------------------------------------------------------------

describe("W53 a19 sync offline peer and reconnect", () => {
  test("offline peer appears only in unknownOfflineCopies; signed DeletionReceipt moves it to acknowledgedCopies", async () => {
    const scope = "scope:workshop:sync";
    let clock = CLOCK;
    const engineA = new CortexEngine({ now: () => clock });
    const engineB = new CortexEngine({ now: () => clock });
    engines.push(engineA, engineB);
    const signerA = generateKeypair("human:alice", "human");
    const signerB = generateKeypair("human:bob", "human");
    const reviewerA = generateKeypair("curator:sync-reviewer", "curator");
    engineA.registerPrincipal(signerA);
    engineA.registerPrincipal(reviewerA);
    engineB.registerPrincipal(signerB);
    engineA.createScope({ id: scope, name: "Sync", kind: "team" }, signerA);
    engineB.createScope({ id: scope, name: "Sync", kind: "team" }, signerB);

    const peers = new Map<string, { version: number; bundle: SyncBundle }>();
    const visibleReceipts: DeletionReceipt[] = [];
    const offline = new Set<string>();
    const seenVersions = new Map<string, Map<string, number>>();
    const seenReceipts = new Map<string, Set<string>>();
    let version = 0;
    class MemoryTransport implements SyncTransport {
      readonly kind = "memory";
      readonly name: string;
      readonly region = "eu-central-1";
      readonly scopeId = scope;
      readonly supportsReceipts = true;
      private readonly hub = { peers, offline };
      constructor(readonly replicaId: string) {
        this.name = `memory:${replicaId}`;
      }
      async push(bundle: SyncBundle): Promise<SyncPushOutcome> {
        if (offline.has(this.replicaId)) throw new Error("sync.offline");
        version += 1;
        peers.set(this.replicaId, { version, bundle: JSON.parse(JSON.stringify(bundle)) });
        return { seq: bundleWatermark(bundle), hash: bundleContentHash(bundle) };
      }
      async pull(): Promise<SyncPullOutcome> {
        if (offline.has(this.replicaId)) throw new Error("sync.offline");
        const bundles: PeerBundle[] = [];
        const seen = seenVersions.get(this.replicaId) ?? new Map<string, number>();
        seenVersions.set(this.replicaId, seen);
        let watermark = 0;
        for (const [peerId, entry] of peers) {
          if (peerId === this.replicaId) continue;
          watermark = Math.max(watermark, bundleWatermark(entry.bundle));
          if (entry.version <= (seen.get(peerId) ?? 0)) continue;
          seen.set(peerId, entry.version);
          bundles.push({
            peerReplicaId: peerId,
            seq: bundleWatermark(entry.bundle),
            bundle: JSON.parse(JSON.stringify(entry.bundle)),
          });
        }
        const seenIds = seenReceipts.get(this.replicaId) ?? new Set<string>();
        seenReceipts.set(this.replicaId, seenIds);
        const receipts: DeletionReceipt[] = [];
        for (const receipt of visibleReceipts) {
          if (receipt.replicaId === this.replicaId) continue;
          if (seenIds.has(receipt.receiptId)) continue;
          seenIds.add(receipt.receiptId);
          receipts.push(JSON.parse(JSON.stringify(receipt)));
        }
        return { bundles, receipts, watermark };
      }
      async publishReceipt(receipt: DeletionReceipt): Promise<boolean> {
        if (offline.has(this.replicaId)) throw new Error("sync.offline");
        if (!visibleReceipts.some((entry) => entry.receiptId === receipt.receiptId)) {
          visibleReceipts.push(JSON.parse(JSON.stringify(receipt)));
        }
        return true;
      }
    }
    const coordinatorA = new ReplicaSyncCoordinator({
      engine: engineA,
      replicaId: "replica-a",
      scopeId: scope,
      signer: signerA,
      transports: [new MemoryTransport("replica-a")],
      residency: { allowedRegions: ["eu-central-1"], requireSignedReceipts: true },
      peerPrincipals: [signerB],
      now: () => clock,
    });
    const coordinatorB = new ReplicaSyncCoordinator({
      engine: engineB,
      replicaId: "replica-b",
      scopeId: scope,
      signer: signerB,
      transports: [new MemoryTransport("replica-b")],
      residency: { allowedRegions: ["eu-central-1"], requireSignedReceipts: true },
      peerPrincipals: [signerA],
      now: () => clock,
    });
    const record = await engineA.recordEvidence(
      {
        scopeId: scope,
        content: "Workshop secret for project alpha: four hours.",
        cryptoShred: true,
        evidenceId: "ev:sync-secret",
      },
      signerA,
    );
    expect((await coordinatorA.run("push"))[0]?.errors).toEqual([]);
    expect((await coordinatorB.run("pull"))[0]?.errors).toEqual([]);
    expect(engineB.getEvidence(record.id)?.content).toContain("four hours");

    offline.add("replica-b");
    expect((await coordinatorA.run("push"))[0]?.errors).toEqual([]);
    const server = createCortexHttpServer(engineA, signerA, { curatorSigner: reviewerA });
    servers.push(server);
    const info = await server.listen(0, "127.0.0.1");
    const previewBody = () => ({
      scope,
      mutationKind: "forget",
      evidenceId: record.id,
      subject: "project:alpha",
      setting: "workshop",
      expectedRevision: currentImpactRevisionForEngine(engineA, scope),
      actorId: reviewerA.principalId,
      producerId: signerA.principalId,
    });
    const offlinePreview = await call(
      info.url,
      "POST",
      `/v1/impact/preview?scope=${encodeURIComponent(scope)}`,
      previewBody(),
    );
    expect(offlinePreview.status).toBe(200);
    const offlineWire = offlinePreview.json.preview as Json;
    expect(validateImpactPreviewWire(offlineWire)).toEqual([]);
    expect(offlineWire.effects.remoteErasureClaimed).toBe(false);
    expect(offlineWire.effects.localCertificateScope).toBe("local_store_only");
    expect(offlineWire.effects.localVerified.deletedLocal).toBe(true);
    expect(offlineWire.effects.localVerified.certificate).toBe("cortex/deletion-certificate@1");
    expect(offlineWire.effects.acknowledgedCopies).toEqual([]);
    expect(offlineWire.effects.unknownOfflineCopies.map((copy: Json) => copy.replicaId)).toContain("replica-b");
    expect(offlineWire.affected.syncCopies.length).toBeGreaterThan(0);

    const confirmed = engineA.confirmImpact(
      {
        previewId: offlineWire.previewId,
        scopeId: scope,
        mutationKind: "forget",
        targetId: record.id,
        subject: "project:alpha",
        setting: "workshop",
        expectedRevision: offlineWire.revision,
        actorId: reviewerA.principalId,
        producerId: signerA.principalId,
      },
      reviewerA,
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) throw new Error(confirmed.code);
    expect((await coordinatorA.run("push"))[0]?.errors).toEqual([]);
    expect((await coordinatorB.run("pull"))[0]?.errors.some((line) => line.includes("sync.offline"))).toBe(true);
    const offlineAgain = await call(
      info.url,
      "POST",
      `/v1/impact/preview?scope=${encodeURIComponent(scope)}`,
      previewBody(),
    );
    expect(offlineAgain.json.preview.effects.unknownOfflineCopies.map((copy: Json) => copy.replicaId)).toContain("replica-b");
    expect(offlineAgain.json.preview.effects.acknowledgedCopies).toEqual([]);

    // Reconnect: real tombstone pull + signed DeletionReceipt published + verified.
    offline.delete("replica-b");
    const reconnect = await coordinatorB.run("pull");
    expect(reconnect[0]?.tombstonesApplied).toBeGreaterThan(0);
    expect(reconnect[0]?.receiptsPublished).toBeGreaterThan(0);
    expect(engineB.getEvidence(record.id)?.status).toBe("retracted");
    const ackPull = await coordinatorA.run("pull");
    expect(ackPull[0]?.receiptsReceived).toBeGreaterThan(0);
    const ackPreview = await call(
      info.url,
      "POST",
      `/v1/impact/preview?scope=${encodeURIComponent(scope)}`,
      previewBody(),
    );
    expect(ackPreview.status).toBe(200);
    const ackWire = ackPreview.json.preview as Json;
    expect(ackWire.effects.acknowledgedCopies.length).toBeGreaterThan(0);
    const acked = ackWire.effects.acknowledgedCopies.find((copy: Json) => copy.replicaId === "replica-b");
    expect(acked?.status).toBe("acknowledged");
    expect(typeof acked?.receiptId).toBe("string");
    expect(String(acked?.receiptId).length).toBeGreaterThan(0);
    expect(ackWire.effects.unknownOfflineCopies.some((copy: Json) => copy.replicaId === "replica-b")).toBe(false);
    expect(ackWire.effects.remoteErasureClaimed).toBe(false);
    expect(ackWire.effects.localCertificateScope).toBe("local_store_only");
  });
});

// ---------------------------------------------------------------------------
// 8. Scope switch clears stale rows and discards late replies (en + de)
// ---------------------------------------------------------------------------

describe("W53 a19 scope switch and late reply race (en + de)", () => {
  for (const locale of ["en", "de"] as const) {
    test(`scope switch clears rows, discards late prior-scope reply and auth change clears rows (${locale})`, async () => {
      const fixture = await seedFixture(tempDb());
      const { url } = await startDaemon(fixture);
      const { harness } = await bootInspector(url, locale);
      try {
        await harness.waitFor(() => harness.presses.rows(harness.presses.byId("relationship-table")).length >= 2);
        const table = harness.presses.byId("relationship-table");
        expect(harness.presses.text(table)).toContain("4 hours");

        harness.setDeferGraphScope(KILN_SCOPE);
        const scopeInput = harness.presses.byId("scope-input");
        scopeInput.value = KILN_SCOPE;
        scopeInput.dispatchEvent(harness.document.createEvent("change", { target: scopeInput }));
        await harness.flush(8);
        expect(harness.deferredCount()).toBe(1);
        expect(harness.presses.rows(table).length).toBe(0);
        expect(harness.presses.text(table)).not.toContain("4 hours");
        const scopeChangedCopy =
          locale === "de"
            ? "Bereich oder Berechtigung geändert; veraltete Daten gelöscht."
            : "Scope or authorization changed; stale data cleared.";
        expect(harness.presses.text(harness.presses.byId("impact-status"))).toContain(scopeChangedCopy);

        // Switch back to Trailhead while the Kiln reply is still in flight; the
        // late Kiln (empty) reply must not overwrite the new Trailhead rows.
        scopeInput.value = SCOPE;
        scopeInput.dispatchEvent(harness.document.createEvent("change", { target: scopeInput }));
        await harness.waitFor(() => harness.presses.rows(table).length >= 2);
        expect(harness.presses.text(table)).toContain("4 hours");
        await harness.releaseDeferred();
        await harness.flush(10);
        expect(harness.presses.rows(table).length).toBeGreaterThanOrEqual(2);
        expect(harness.presses.text(table)).toContain("4 hours");

        // Authorization/key change clears stale rows immediately.
        const apiKey = harness.presses.byId("api-key-input");
        apiKey.value = "cortex_rw_w53_auth_change";
        apiKey.dispatchEvent(harness.document.createEvent("change", { target: apiKey }));
        await harness.flush(6);
        expect(harness.presses.rows(table).length).toBe(0);
        expect(harness.presses.text(harness.presses.byId("impact-status"))).toContain(scopeChangedCopy);
        expect(harness.errors).toEqual([]);
      } finally {
        harness.cleanup();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Real CLI showcase in both locales
// ---------------------------------------------------------------------------

describe("W53 a19 real `cortex showcase --workshop` CLI", () => {
  test("runs the real W52 resolver + a16 impact loop in en and de with isolated cleanup", async () => {
    for (const locale of ["en", "de"] as const) {
      const root = mkdtempSync(join(TEST_ROOT, "w53-cli-showcase-"));
      dirs.push(root);
      const env = {
        HOME: join(root, "home"),
        TMPDIR: join(root, "tmp"),
        CORTEX_ALLOW_CLI: "0",
      };
      const result = await runCli(
        [
          "showcase",
          "--workshop",
          "--lang",
          locale,
          "--dir",
          join(root, "owned"),
          "--cleanup",
          "--json",
        ],
        { env },
      );
      expect(result.exitCode).toBe(0);
      const data = JSON.parse(result.stdout.trim().split("\n").pop()!) as Json;
      expect(data.success).toBe(true);
      expect(data.mode).toBe("workshop");
      expect(data.locale).toBe(locale);
      expect(data.providerCallsDefault).toBe(0);
      expect(data.liveProviderCalls).toBe(0);
      expect(data.walkthrough.passed).toBe(true);
      expect(data.walkthrough.order).toEqual([
        "setup.database-location",
        "setup.active-scope",
        "record.handbook",
        "inspect.quote",
        "record.request",
        "authorize.reviewer",
        "approve.grant",
        "resolve.trailhead",
        "switch.project",
        "resolve.kiln",
        "preview.correction",
        "submit.correction",
        "verify.first-read",
        "verify.independent",
        "verify.audit",
      ]);
      expect(data.walkthrough.firstRead.resolution.conclusion).toMatchObject({ value: "3", unit: "hours" });
      expect(data.walkthrough.firstRead.preservedIndependentIds).toContain("section:projector-loan");
      expect(data.walkthrough.firstRead.visibleSnippets.some((snippet: Json) => /\b4 hours\b/u.test(snippet.text))).toBe(false);
      expect(data.walkthrough.correction.submit.commitResult.auditOrder).toEqual([...EXPECTED_AUDIT_ORDER]);
      expect(data.walkthrough.audit.ok).toBe(true);
      expect(data.cleanup.removed).toBe(true);
      const firstLabel = data.walkthrough.events[0].label as string;
      expect(firstLabel.length).toBeGreaterThan(0);
      expect(result.stdout.length + result.stderr.length).toBeGreaterThan(0);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 9. Five mutation confirmation copies rendered through the real preview API
// ---------------------------------------------------------------------------

describe("W53 a19 five mutation kinds render distinct confirmation copy (en + de)", () => {
  for (const locale of ["en", "de"] as const) {
    test(`real previews for correction/expiry/archiving/revocation/forget are distinct and localized (${locale})`, async () => {
      const fixture = await seedFixture(tempDb());
      fixture.setClock(CORRECTION);
      const { url } = await startDaemon(fixture);
      const auditsBefore = fixture.engine.listAuditEntries().length;
      const { harness } = await bootInspector(url, locale);
      try {
        await harness.waitFor(() => harness.presses.rows(harness.presses.byId("relationship-table")).length >= 2);
        const row = harness.presses.rows(harness.presses.byId("relationship-table"))[1]!;
        const actionIds = ["correct", "expiry", "archiving", "revocation", "forget"] as const;
        const seen = { title: new Set<string>(), confirm: new Set<string>(), description: new Set<string>() };
        const expectedKinds = ["correction", "expiry", "archiving", "revocation", "forget"];
        for (let index = 0; index < actionIds.length; index += 1) {
          const actionId = actionIds[index]!;
          const button = row.querySelectorAll("button").find((entry) => entry.getAttribute("data-action") === actionId);
          expect(button).toBeDefined();
          button!.focus();
          harness.presses.pressKey(button!, "Enter");
          await harness.waitFor(() => harness.presses.byId("impact-preview").getAttribute("data-state") === "ready");
          const dialog = harness.presses.byId("impact-preview");
          expect(dialog.getAttribute("data-kind")).toBe(expectedKinds[index]!);
          const title = harness.presses.text(harness.presses.byId("impact-preview-title")).trim();
          const confirm = harness.presses.text(harness.presses.byId("impact-confirm")).trim();
          const description = harness.presses.text(harness.presses.byId("impact-preview-description")).trim();
          expect(title.length).toBeGreaterThan(0);
          expect(confirm.length).toBeGreaterThan(0);
          expect(description.length).toBeGreaterThan(0);
          if (locale === "de") {
            expect(title).not.toBe("Correction");
          } else {
            expect(title).not.toBe("Korrektur");
          }
          seen.title.add(title);
          seen.confirm.add(confirm);
          seen.description.add(description);
          const cancel = harness.presses.byId("impact-cancel");
          harness.presses.pressKey(cancel, "Enter");
          await harness.flush(5);
          expect(harness.presses.previewOpen()).toBe(false);
        }
        expect(seen.title.size).toBe(5);
        expect(seen.confirm.size).toBe(5);
        expect(seen.description.size).toBe(5);
        const cancelCalls = harness.calls.filter(
          (call) => call.url.pathname === "/v1/impact/cancel" && call.status === 200,
        );
        expect(cancelCalls.length).toBeGreaterThanOrEqual(5);
        expect(fixture.engine.listAuditEntries().length).toBe(auditsBefore);
        expect(harness.errors).toEqual([]);
      } finally {
        harness.cleanup();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 10. Shared EN/DE locale catalog parity (single frozen source of truth)
// ---------------------------------------------------------------------------

describe("W53 a19 shared locale catalog parity", () => {
  test("effective EN/DE catalogs cover all 128 frozen keys, differ in translation and preserve {quote}/{unit}", () => {
    const en = getEffectiveWorkshopCatalog("en");
    const de = getEffectiveWorkshopCatalog("de");
    expect(WORKSHOP_FROZEN_KEYS.length).toBe(128);
    for (const key of WORKSHOP_FROZEN_KEYS) {
      expect(en[key]).toBe(WORKSHOP_FROZEN_EN[key]);
      expect(de[key]).toBe(WORKSHOP_FROZEN_DE[key]);
      expect(en[key]).not.toBe(de[key]);
      const placeholders = (value: string): string[] =>
        [...value.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)].map((match) => match[1] ?? "").sort();
      expect(placeholders(de[key] ?? "")).toEqual(placeholders(en[key] ?? ""));
    }
    const quote = "A project may borrow the projector for up to 24 hours.";
    expect(workshopMessage("en", "answer.quote", { quote })).toContain(quote);
    expect(workshopMessage("de", "answer.quote", { quote })).toContain(quote);
    expect(workshopMessage("en", "answer.unit", { unit: "hours" })).toContain("hours");
    expect(workshopMessage("de", "answer.unit", { unit: "hours" })).toContain("hours");
  });
});
