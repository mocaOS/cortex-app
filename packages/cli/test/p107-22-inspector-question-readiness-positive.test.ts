/**
 * p107-22 positive control — Inspector maintained-question and learning
 * readiness views over a real loopback daemon.
 *
 * Independent fixture: disposable real SQLite engine, real scope, real
 * accepted evidence/beliefs, real maintained question, real staged/promoted
 * learning event and real work orders. The test uses only HTTP surface plus
 * one explicit engine drain (the learning job completion) and verifies that
 * the Inspector JSON/HTML views track the authoritative preview, revision,
 * selected section, job state and content-free learning readiness.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/server.ts";

type Json = Record<string, any>;
type HtmlDoc = { path: string; body: string };
type SurfaceDoc = { jsons: Json[]; htmls: HtmlDoc[] };

const SCOPE = "scope:p107-22-positive";
const SLUG = "dispatch-routes";
const SECTION = "ordinary";
const SIBLING_SECTION = "cold";
const OLD_TEXT = "Ordinary parcels route through the Blue depot.";
const COLD_TEXT = "Cold parcels route through the Green depot.";
const NEW_TEXT = "Ordinary parcels route through the Amber depot.";
const LEARNING_CONTENT = "Dispatch confirmed ordinary parcels now route through the Amber depot.";

const servers: CortexHttpServer[] = [];
const engines: CortexEngine[] = [];
const dirs: string[] = [];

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
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function objects(root: unknown): Json[] {
  const out: Json[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value !== null && typeof value === "object") {
      const obj = value as Json;
      out.push(obj);
      for (const child of Object.values(obj)) visit(child);
    }
  };
  visit(root);
  return out;
}

function containsString(root: unknown, needle: string): boolean {
  return JSON.stringify(root ?? null).includes(needle);
}

function sectionsFor(root: unknown, sectionKey: string): Json[] {
  return objects(root).filter((obj) =>
    [obj.sectionKey, obj.section_key, obj.affectedSection, obj.section].includes(sectionKey),
  );
}

function sectionText(surface: SurfaceDoc, sectionKey: string): string {
  const chunks: string[] = [];
  for (const doc of surface.jsons) {
    for (const obj of sectionsFor(doc, sectionKey)) {
      for (const field of ["text", "body", "quote", "sourceQuote", "summary", "content"]) {
        if (typeof obj[field] === "string") chunks.push(obj[field] as string);
      }
    }
  }
  return chunks.join("\n");
}

function sectionStatuses(surface: SurfaceDoc, sectionKey: string): string[] {
  const out: string[] = [];
  for (const doc of surface.jsons) {
    for (const obj of sectionsFor(doc, sectionKey)) {
      if (typeof obj.status === "string") out.push(obj.status);
    }
  }
  return out;
}

function readinessObjects(surface: SurfaceDoc): Json[] {
  const out: Json[] = [];
  for (const doc of surface.jsons) {
    for (const obj of objects(doc)) {
      const schemaMatch =
        typeof obj.schema === "string" && obj.schema.includes("learning-readiness");
      const shapeMatch =
        typeof obj.state === "string" &&
        typeof obj.ready === "boolean" &&
        ("queuedJobs" in obj || "dirtySections" in obj || "lastSuccessfulDrainMs" in obj);
      if (schemaMatch || shapeMatch) out.push(obj);
    }
  }
  return out;
}

function allHtml(surface: SurfaceDoc): string {
  return surface.htmls.map((entry) => entry.body).join("\n");
}

function combinedText(surface: SurfaceDoc): string {
  return `${JSON.stringify(surface.jsons)}\n${allHtml(surface)}`;
}

function withParams(path: string, params: Record<string, string | undefined>): string {
  const url = new URL(path, "http://inspector.test");
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return `${url.pathname}${url.search}`;
}

async function collectInspector(
  baseUrl: string,
  params: Record<string, string | undefined> = {},
): Promise<SurfaceDoc> {
  const jsons: Json[] = [];
  const htmls: HtmlDoc[] = [];
  const candidates = [
    "/ui/review",
    "/ui/questions",
    "/ui/readiness",
    `/ui/questions/${SLUG}`,
    `/ui/pages/${SLUG}`,
  ];
  for (const path of candidates) {
    const jsonPath = withParams(path, { ...params, format: "json" });
    const jsonRes = await fetch(`${baseUrl}${jsonPath}`, {
      headers: { accept: "application/json" },
    });
    if (jsonRes.ok) {
      const contentType = jsonRes.headers.get("content-type") ?? "";
      const body = await jsonRes.text();
      if (contentType.includes("application/json")) {
        try {
          const parsed = JSON.parse(body) as unknown;
          if (parsed !== null && typeof parsed === "object") jsons.push(parsed as Json);
        } catch {
          /* ignore non-JSON body */
        }
      }
    }
    const htmlPath = withParams(path, { ...params, locale: "en" });
    const htmlRes = await fetch(`${baseUrl}${htmlPath}`, {
      headers: { accept: "text/html" },
    });
    if (htmlRes.ok) {
      const contentType = htmlRes.headers.get("content-type") ?? "";
      const body = await htmlRes.text();
      if (contentType.includes("text/html")) htmls.push({ path, body });
    }
  }
  return { jsons, htmls };
}

function expectInspectorReadiness(
  surface: SurfaceDoc,
  expectedState: string,
  expected: { queuedJobs?: number; dirtySections?: number } = {},
): void {
  const readies = readinessObjects(surface);
  expect(readies.length, "Inspector exposes learning readiness state").toBeGreaterThan(0);
  const match = readies.find((entry) => entry.state === expectedState);
  expect(match, `Inspector readiness state ${expectedState}`).toBeDefined();
  if (expected.queuedJobs !== undefined && typeof match?.queuedJobs === "number") {
    expect(match.queuedJobs).toBe(expected.queuedJobs);
  }
  if (expected.dirtySections !== undefined && typeof match?.dirtySections === "number") {
    expect(match.dirtySections).toBe(expected.dirtySections);
  }
}

function findSectionId(surface: SurfaceDoc, sectionKey: string): string | undefined {
  for (const doc of surface.jsons) {
    for (const obj of objects(doc)) {
      const matches =
        [obj.sectionKey, obj.section_key, obj.affectedSection, obj.section].includes(sectionKey) ||
        (typeof obj.id === "string" && obj.id.includes(sectionKey));
      if (!matches) continue;
      for (const field of ["id", "itemId", "evidenceId"]) {
        if (typeof obj[field] === "string" && (obj[field] as string).length > 0) {
          return obj[field] as string;
        }
      }
    }
  }
  return undefined;
}

function selectionMarkers(surface: SurfaceDoc): string[] {
  const values: string[] = [];
  for (const doc of surface.jsons) {
    for (const obj of objects(doc)) {
      if (typeof obj.selectedId === "string") values.push(obj.selectedId);
      if (typeof obj.selected === "string") values.push(obj.selected);
      if (obj.selected === true && typeof obj.id === "string") values.push(obj.id);
    }
  }
  const html = allHtml(surface);
  for (const match of html.matchAll(/data-selected-id="([^"]+)"/gu)) {
    values.push(match[1] ?? "");
  }
  for (const match of html.matchAll(/data-item-id="([^"]+)"[^>]*data-selected="true"/gu)) {
    values.push(match[1] ?? "");
  }
  return values.map((value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  });
}

function citationHrefs(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*?\bhref="([^"]+)"/gu)].map((match) =>
    (match[1] ?? "").replace(/&amp;/gu, "&"),
  );
}

function findCitationHref(surface: SurfaceDoc, evidenceIds: readonly string[]): string | undefined {
  for (const doc of surface.htmls) {
    for (const href of citationHrefs(doc.body)) {
      const decoded = decodeURIComponent(href);
      if (evidenceIds.some((id) => decoded.includes(id)) || /\/evidence\//u.test(decoded)) {
        return href;
      }
    }
  }
  return undefined;
}

async function expectNavigableCitation(
  surface: SurfaceDoc,
  baseUrl: string,
  evidenceIds: readonly string[],
  quoteText: string,
): Promise<string> {
  const href = findCitationHref(surface, evidenceIds);
  expect(href, "Inspector renders a citation anchor to seeded evidence").toBeDefined();
  const url = new URL(href as string, baseUrl).toString();
  const response = await fetch(url);
  expect(response.status, `citation ${url} resolves`).toBe(200);
  const body = await response.text();
  let decodedHref = href as string;
  try {
    decodedHref = decodeURIComponent(href as string);
  } catch {
    /* keep raw href */
  }
  const targetId = evidenceIds.find((id) => `${decodedHref}\n${body}`.includes(id));
  expect(targetId, "citation target carries the real evidence id").toBeDefined();
  expect(
    body.includes(quoteText) || body.includes(targetId as string),
    "citation resolves to real quote/evidence content",
  ).toBe(true);
  return href as string;
}

async function getJson(baseUrl: string, path: string): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${baseUrl}${path}`);
  const text = await response.text();
  let body: Json = {};
  try {
    body = text.length > 0 ? (JSON.parse(text) as Json) : {};
  } catch {
    body = {};
  }
  return { status: response.status, body };
}

async function postJson(
  baseUrl: string,
  path: string,
  payload: Json,
): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let body: Json = {};
  try {
    body = text.length > 0 ? (JSON.parse(text) as Json) : {};
  } catch {
    body = {};
  }
  return { status: response.status, body };
}

async function jobsReadiness(baseUrl: string): Promise<{ jobs: Json; readiness: Json }> {
  const jobs = await getJson(
    baseUrl,
    `/v1/jobs?kind=work&scope=${encodeURIComponent(SCOPE)}`,
  );
  expect(jobs.status).toBe(200);
  const readiness = (jobs.body["learningReadiness"] ?? jobs.body["readiness"]) as Json;
  expect(readiness && typeof readiness === "object").toBe(true);
  return { jobs: jobs.body, readiness };
}

describe("p107-22 Inspector question and readiness positive control", () => {
  test("Inspector exposes real scope, revision, citations and job readiness, and preview -> apply -> refresh updates the selected section cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p107-22-positive-"));
    dirs.push(dir);
    const baseNow = Date.UTC(2026, 11, 28, 12);
    let clock = baseNow;
    const engine = new CortexEngine({
      dbPath: join(dir, "cortex.db"),
      now: () => clock,
    });
    engines.push(engine);

    const signer = generateKeypair("human:p107-22-positive", "human");
    engine.registerPrincipal(signer);
    engine.createScope({ id: SCOPE, name: "p107-22 positive", kind: "private" }, signer);
    engine.grantContinuity(SCOPE, signer.principalId);
    engine.configureLearning(
      SCOPE,
      { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" },
      signer,
    );

    const seed = async (
      claimKey: string,
      content: string,
      sourceUri: string,
    ): Promise<{ evidenceId: string; beliefId: string }> => {
      const evidence = await engine.recordEvidence(
        { scopeId: SCOPE, content, sourceUri },
        signer,
      );
      const belief = await engine.assertBelief(
        {
          scopeId: SCOPE,
          kind: "fact",
          claimKey,
          content,
          derivedFrom: [evidence.id],
          quotes: [content],
        },
        signer,
      );
      return { evidenceId: evidence.id, beliefId: belief.id };
    };

    const ordinary = await seed(
      "route.ordinary",
      OLD_TEXT,
      "https://p107.example.test/route.ordinary.v1",
    );
    const cold = await seed(
      "route.cold",
      COLD_TEXT,
      "https://p107.example.test/route.cold.v1",
    );

    engine.defineQuestion(
      {
        scopeId: SCOPE,
        slug: SLUG,
        title: "Dispatch routes",
        question: "Where do parcels route?",
        sections: [
          { sectionKey: SECTION, heading: "Ordinary parcels", claimKeys: ["route.ordinary"] },
          { sectionKey: SIBLING_SECTION, heading: "Cold parcels", claimKeys: ["route.cold"] },
        ],
      },
      signer,
    );

    const staged = engine.appendLearningEvents(
      {
        scopeId: SCOPE,
        sessionId: "session:p107-22-positive",
        consent: true,
        events: [
          {
            eventId: "event:p107-22-positive",
            sequence: 1,
            role: "user",
            content: LEARNING_CONTENT,
            timestamp: clock,
            final: true,
          },
        ],
      },
      signer,
    );
    const stagedReceipt = staged.receipts[0];
    expect(stagedReceipt?.status).toBe("staged");
    if (!stagedReceipt || typeof stagedReceipt.revision !== "string") {
      throw new Error("learning event was not staged with a revision");
    }
    const promoted = await engine.promoteLearningEvent(
      {
        scopeId: SCOPE,
        sessionId: "session:p107-22-positive",
        eventId: "event:p107-22-positive",
        revision: stagedReceipt.revision,
        consent: true,
      },
      signer,
    );
    expect(typeof promoted.workOrderId).toBe("string");

    const server = createCortexHttpServer(engine, signer, {
      host: "127.0.0.1",
      port: 0,
      defaultScopeId: SCOPE,
      dataDir: dir,
    });
    servers.push(server);
    const { url: baseUrl } = await server.listen(0, "127.0.0.1");

    // --- Initial real preview and daemon readiness state -----------------
    const preview1 = await getJson(
      baseUrl,
      `/v1/pages/${SLUG}/preview?scope=${encodeURIComponent(SCOPE)}`,
    );
    expect(preview1.status).toBe(200);
    const previewRevision1 = typeof preview1.body["revision"] === "string"
      ? (preview1.body["revision"] as string)
      : (preview1.body["preview"] as Json | undefined)?.["revision"] as string;
    expect(typeof previewRevision1).toBe("string");
    const changed1 = Array.isArray(preview1.body["changed"])
      ? (preview1.body["changed"] as string[])
      : Array.isArray((preview1.body["preview"] as Json | undefined)?.["changed"])
        ? ((preview1.body["preview"] as Json)["changed"] as string[])
        : [];
    expect(changed1).toContain(SECTION);
    expect(changed1).toContain(SIBLING_SECTION);

    const jobsInitial = await jobsReadiness(baseUrl);
    expect(jobsInitial.readiness["state"]).toBe("unknown");
    expect(jobsInitial.readiness["ready"]).toBe(false);
    expect(Number(jobsInitial.readiness["queuedJobs"])).toBeGreaterThanOrEqual(1);
    expect(Number(jobsInitial.readiness["dirtySections"])).toBeGreaterThanOrEqual(1);
    expect(
      (jobsInitial.jobs["jobs"] as Json[]).some((job) => job["status"] === "open"),
    ).toBe(true);
    const healthInitial = await getJson(baseUrl, "/health");
    expect(healthInitial.status).toBe(200);
    expect((healthInitial.body["learningReadiness"] as Json | undefined)?.["state"]).toBe("unknown");

    const initialSurface = await collectInspector(baseUrl);
    expect(initialSurface.jsons.length, "Inspector JSON surface responds").toBeGreaterThan(0);
    expect(initialSurface.htmls.length, "Inspector HTML surface responds").toBeGreaterThan(0);

    // Real scope, real maintained question identity and real preview revision.
    expect(containsString(initialSurface.jsons, SCOPE)).toBe(true);
    expect(allHtml(initialSurface)).toContain(SCOPE);
    expect(containsString(initialSurface.jsons, SLUG)).toBe(true);
    expect(initialSurface.jsons.some((doc) => sectionsFor(doc, SECTION).length > 0)).toBe(true);
    expect(containsString(initialSurface.jsons, previewRevision1)).toBe(true);
    expect(allHtml(initialSurface)).toContain(previewRevision1);

    // Structured readiness endpoint mirror and HTML/JSON projections agree
    // with authoritative scope-clipped jobs readiness.
    expectInspectorReadiness(initialSurface, "unknown", {
      queuedJobs: Number(jobsInitial.readiness["queuedJobs"]),
      dirtySections: Number(jobsInitial.readiness["dirtySections"]),
    });
    expect(
      containsString(initialSurface.jsons, ordinary.evidenceId) ||
        combinedText(initialSurface).includes(ordinary.evidenceId) ||
        combinedText(initialSurface).includes(encodeURIComponent(ordinary.evidenceId)),
    ).toBe(true);

    // Navigable citation to a real seeded record.
    await expectNavigableCitation(
      initialSurface,
      baseUrl,
      [ordinary.evidenceId, cold.evidenceId],
      OLD_TEXT,
    );

    const sectionId = findSectionId(initialSurface, SECTION);
    const selectedQuery = sectionId ?? SECTION;

    // --- Apply initial preview via daemon question route ----------------
    const apply1 = await postJson(baseUrl, `/v1/pages/${SLUG}/refresh`, {
      scopeId: SCOPE,
      expected_revision: previewRevision1,
    });
    expect(apply1.status).toBe(200);
    const revision2 = typeof apply1.body["revision"] === "string"
      ? (apply1.body["revision"] as string)
      : ((apply1.body["question"] as Json | undefined)?.["revision"] as string);
    expect(typeof revision2).toBe("string");
    expect(revision2).not.toBe(previewRevision1);
    const outcome1 = apply1.body["outcome"] ?? apply1.body["status"];
    expect(["updated", "unchanged", "withheld"]).toContain(outcome1);
    expect(outcome1).toBe("updated");
    const appliedSections1 = (apply1.body["sections"] as Json[] | undefined) ??
      ((apply1.body["question"] as Json | undefined)?.["sections"] as Json[] | undefined) ??
      [];
    const ordinary1 = appliedSections1.find((entry) => entry["sectionKey"] === SECTION);
    expect(ordinary1?.["status"]).toBe("active");
    expect(ordinary1?.["text"]).toContain(OLD_TEXT);
    expect(ordinary1?.["supportIds"]).toContain(ordinary.beliefId);

    const freshness1 = await getJson(
      baseUrl,
      `/v1/pages/${SLUG}/freshness?scope=${encodeURIComponent(SCOPE)}`,
    );
    expect(freshness1.status).toBe(200);
    expect(freshness1.body["gaps"]).toEqual([]);

    const jobsAfterApply1 = await jobsReadiness(baseUrl);
    expect(jobsAfterApply1.readiness["state"]).toBe("unknown");
    expect(Number(jobsAfterApply1.readiness["dirtySections"])).toBe(0);
    expect(Number(jobsAfterApply1.readiness["queuedJobs"])).toBeGreaterThanOrEqual(1);

    const afterApply1 = await collectInspector(baseUrl, {
      selected: selectedQuery,
      view: "refresh_preview",
    });
    expect(sectionText(afterApply1, SECTION)).toContain(OLD_TEXT);
    expect(containsString(afterApply1.jsons, revision2)).toBe(true);
    expect(allHtml(afterApply1)).toContain(OLD_TEXT);
    expect(allHtml(afterApply1)).toContain(revision2);
    expectInspectorReadiness(afterApply1, "unknown", {
      dirtySections: 0,
      queuedJobs: Number(jobsAfterApply1.readiness["queuedJobs"]),
    });
    const selectedAfterApply1 = selectionMarkers(afterApply1);
    if (sectionId !== undefined) {
      expect(
        selectedAfterApply1.some((value) => value === sectionId || value.includes(sectionId)),
        "refresh_preview preserves the selected section identity",
      ).toBe(true);
    }
    await expectNavigableCitation(
      afterApply1,
      baseUrl,
      [ordinary.evidenceId, cold.evidenceId],
      OLD_TEXT,
    );

    // --- Change membership behind the selected section ------------------
    clock = baseNow + 10_000;
    const revisedEvidence = await engine.recordEvidence(
      {
        scopeId: SCOPE,
        content: NEW_TEXT,
        sourceUri: "https://p107.example.test/route.ordinary.v2",
      },
      signer,
    );
    const revisedBelief = await engine.assertBelief(
      {
        scopeId: SCOPE,
        operation: "supersede",
        validAt: clock,
        kind: "fact",
        claimKey: "route.ordinary",
        content: NEW_TEXT,
        derivedFrom: [revisedEvidence.id],
        quotes: [NEW_TEXT],
      },
      signer,
    );

    const preview2 = await getJson(
      baseUrl,
      `/v1/pages/${SLUG}/preview?scope=${encodeURIComponent(SCOPE)}`,
    );
    expect(preview2.status).toBe(200);
    const previewRevision2 = typeof preview2.body["revision"] === "string"
      ? (preview2.body["revision"] as string)
      : ((preview2.body["preview"] as Json | undefined)?.["revision"] as string);
    expect(typeof previewRevision2).toBe("string");
    expect(previewRevision2).not.toBe(revision2);
    const changed2 = Array.isArray(preview2.body["changed"])
      ? (preview2.body["changed"] as string[])
      : Array.isArray((preview2.body["preview"] as Json | undefined)?.["changed"])
        ? ((preview2.body["preview"] as Json)["changed"] as string[])
        : [];
    expect(changed2).toEqual([SECTION]);

    const previewSurface = await collectInspector(baseUrl, {
      selected: selectedQuery,
      view: "refresh_preview",
    });
    expect(containsString(previewSurface.jsons, previewRevision2)).toBe(true);
    expect(
      sectionStatuses(previewSurface, SECTION).some((status) =>
        ["withheld_pending_repair", "unknown", "contested", "stale", "preview"].includes(status),
      ) || sectionStatuses(previewSurface, SECTION).length === 0,
      "preview exposes that the selected section moved or awaits repair",
    ).toBe(true);

    // --- Apply the changed preview and verify the selected section ------
    const apply2 = await postJson(baseUrl, `/v1/pages/${SLUG}/refresh`, {
      scopeId: SCOPE,
      expected_revision: previewRevision2,
    });
    expect(apply2.status).toBe(200);
    const revision3 = typeof apply2.body["revision"] === "string"
      ? (apply2.body["revision"] as string)
      : ((apply2.body["question"] as Json | undefined)?.["revision"] as string);
    expect(typeof revision3).toBe("string");
    expect(revision3).not.toBe(previewRevision2);
    expect(apply2.body["outcome"] ?? apply2.body["status"]).toBe("updated");
    const appliedSections2 = (apply2.body["sections"] as Json[] | undefined) ??
      ((apply2.body["question"] as Json | undefined)?.["sections"] as Json[] | undefined) ??
      [];
    const ordinary2 = appliedSections2.find((entry) => entry["sectionKey"] === SECTION);
    const cold2 = appliedSections2.find((entry) => entry["sectionKey"] === SIBLING_SECTION);
    expect(ordinary2?.["status"]).toBe("active");
    expect(ordinary2?.["text"]).toBe(NEW_TEXT);
    expect(ordinary2?.["supportIds"]).toEqual([revisedBelief.id]);
    expect(cold2?.["status"]).toBe("active");
    expect(cold2?.["text"]).toBe(COLD_TEXT);
    expect(cold2?.["supportIds"]).toEqual([cold.beliefId]);

    const freshness2 = await getJson(
      baseUrl,
      `/v1/pages/${SLUG}/freshness?scope=${encodeURIComponent(SCOPE)}`,
    );
    expect(freshness2.status).toBe(200);
    expect(freshness2.body["gaps"]).toEqual([]);

    const afterApply2 = await collectInspector(baseUrl, {
      selected: selectedQuery,
      view: "refresh_preview",
    });
    expect(sectionText(afterApply2, SECTION)).toContain(NEW_TEXT);
    expect(sectionText(afterApply2, SECTION)).not.toContain(OLD_TEXT);
    expect(sectionText(afterApply2, SIBLING_SECTION)).toContain(COLD_TEXT);
    expect(containsString(afterApply2.jsons, revision3)).toBe(true);
    expect(allHtml(afterApply2)).toContain(NEW_TEXT);
    expect(allHtml(afterApply2)).toContain(revision3);
    expect(allHtml(afterApply2)).not.toContain(OLD_TEXT);
    const selectedAfterApply2 = selectionMarkers(afterApply2);
    if (sectionId !== undefined) {
      expect(
        selectedAfterApply2.some((value) => value === sectionId || value.includes(sectionId)),
        "refresh keeps selection on the surviving updated section",
      ).toBe(true);
    }
    await expectNavigableCitation(
      afterApply2,
      baseUrl,
      [revisedEvidence.id, ordinary.evidenceId, cold.evidenceId],
      NEW_TEXT,
    );

    // Question read endpoint and Inspector agree on one revision/projection.
    const readQuestion = await getJson(
      baseUrl,
      `/v1/pages/${SLUG}?scope=${encodeURIComponent(SCOPE)}`,
    );
    expect(readQuestion.status).toBe(200);
    const readRevision = readQuestion.body["revision"] ??
      (readQuestion.body["question"] as Json | undefined)?.["revision"];
    expect(readRevision).toBe(revision3);
    const readSections = (readQuestion.body["sections"] as Json[] | undefined) ??
      ((readQuestion.body["question"] as Json | undefined)?.["sections"] as Json[] | undefined) ??
      [];
    expect(readSections.find((entry) => entry["sectionKey"] === SECTION)?.["text"]).toBe(NEW_TEXT);

    // --- Complete the real learning job and observe readiness recovery --
    const drained = await engine.drainLearningIntents(SCOPE, 10, signer);
    expect(drained.failed).toEqual([]);
    expect(drained.processed).toBeGreaterThanOrEqual(1);

    const jobsFinal = await jobsReadiness(baseUrl);
    expect(jobsFinal.readiness["state"]).toBe("ready");
    expect(jobsFinal.readiness["ready"]).toBe(true);
    expect(jobsFinal.readiness["queuedJobs"]).toBe(0);
    expect(jobsFinal.readiness["dirtySections"]).toBe(0);
    expect(jobsFinal.readiness["terminalFailures"]).toBe(0);
    expect(
      (jobsFinal.jobs["jobs"] as Json[]).every((job) =>
        ["done", "cancelled"].includes(String(job["status"])),
      ),
      "all real work orders reached terminal state",
    ).toBe(true);

    const healthFinal = await getJson(baseUrl, "/health");
    expect(healthFinal.status).toBe(200);
    expect((healthFinal.body["learningReadiness"] as Json | undefined)?.["state"]).toBe("ready");
    expect(JSON.stringify(healthFinal.body["learningReadiness"])).not.toContain(NEW_TEXT);
    expect(JSON.stringify(healthFinal.body["learningReadiness"])).not.toContain(SCOPE);

    const finalSurface = await collectInspector(baseUrl, {
      selected: selectedQuery,
      view: "refresh_preview",
    });
    expectInspectorReadiness(finalSurface, "ready", {
      queuedJobs: 0,
      dirtySections: 0,
    });
    expect(sectionText(finalSurface, SECTION)).toContain(NEW_TEXT);
    expect(sectionText(finalSurface, SECTION)).not.toContain(OLD_TEXT);
    expect(containsString(finalSurface.jsons, revision3)).toBe(true);
    expect(containsString(finalSurface.jsons, SCOPE)).toBe(true);
    expect(allHtml(finalSurface)).toContain("ready");
    expect(allHtml(finalSurface)).toContain(SCOPE);
    expect(allHtml(finalSurface)).toContain(NEW_TEXT);
    expect(allHtml(finalSurface)).toContain(revision3);
    const finalSelection = selectionMarkers(finalSurface);
    if (sectionId !== undefined) {
      expect(
        finalSelection.some((value) => value === sectionId || value.includes(sectionId)),
        "job completion leaves the selected updated section intact",
      ).toBe(true);
    }
    await expectNavigableCitation(
      finalSurface,
      baseUrl,
      [revisedEvidence.id, ordinary.evidenceId, cold.evidenceId],
      NEW_TEXT,
    );
  });
});
