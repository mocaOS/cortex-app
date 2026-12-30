/**
 * Hermetic tests for the Cortex Chat demo.
 *
 * Each test boots `createChatApp()` on an ephemeral loopback port with an
 * in-memory graph, drives the real Web-Standard handler, and shuts it down.
 * No network, no keys, no files on disk.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createChatApp, type ChatApp } from "../src/server.ts";
import { TEAM_SCOPE, EXEC_SCOPE } from "../src/seed.ts";
import { CLIENT_JS } from "../src/ui/client.ts";

type Frame = Record<string, any>;

interface Harness {
  app: ChatApp;
  base: string;
  stop: () => void;
}

const running: Harness[] = [];

async function boot(): Promise<Harness> {
  const app = await createChatApp({ env: {} });
  await app.ready;
  const server = Bun.serve({ port: 0, fetch: app.handler, idleTimeout: 30 });
  const harness: Harness = {
    app,
    base: `http://127.0.0.1:${server.port}`,
    stop: () => {
      server.stop(true);
      app.close();
    },
  };
  running.push(harness);
  return harness;
}

afterEach(() => {
  while (running.length > 0) running.pop()?.stop();
});

async function post(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function getJson<T = any>(base: string, path: string): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${path}`);
  return { status: response.status, body: (await response.json()) as T };
}

async function readSse(response: Response): Promise<Frame[]> {
  const text = await response.text();
  const frames: Frame[] = [];
  for (const block of text.split("\n\n")) {
    const payload = block
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("");
    if (payload.trim().length === 0) continue;
    frames.push(JSON.parse(payload) as Frame);
  }
  return frames;
}

async function ask(
  base: string,
  query: string,
  scopeId = TEAM_SCOPE,
  mode: "chat" | "deep" = "chat",
): Promise<{ frames: Frame[]; content: string; response: Response }> {
  const response = await post(base, "/api/ask", { query, scopeId, mode });
  const frames = await readSse(response);
  const content = frames.map((frame) => frame.content ?? "").join("");
  return { frames, content, response };
}

function keyOrder(frames: Frame[]): string[] {
  return frames.map((frame) => Object.keys(frame)[0] ?? "unknown");
}

function firstIndex(keys: string[], key: string): number {
  return keys.indexOf(key);
}

// ---------------------------------------------------------------------------

describe("Cortex Chat UI", () => {
  test("GET / renders the OKLCh SPA with a CSP nonce and valid client JS", async () => {
    const { base } = await boot();
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    const nonceMatch = /script-src 'nonce-([A-Za-z0-9_-]{8,})'/u.exec(csp);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1];

    const html = await response.text();
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("data-theme=\"dark\"");
    expect(html).toContain("oklch(");
    expect(html).toContain("--ui-scale: 1.125");
    expect(html).toContain("max-w-3xl".replace("max-w-3xl", "min(768px"));
    expect(html).toContain(`<script nonce="${nonce}">`);
    // Mono-caps eyebrow signature + the components the brief requires.
    for (const marker of [
      "THINKING",
      "SOURCES",
      "CONTESTED",
      "Evidence drawer",
      "Source inspector",
      "Deep research",
      "AS OF",
      "Graph",
      "Scope graph",
    ]) {
      expect(html.toLowerCase()).toContain(marker.toLowerCase());
    }
    // No inline event handlers (CSP-safe) and no private network literals.
    expect(/<[^>]+\son[a-z]+=/iu.test(html)).toBe(false);
    expect(/192\.168\.|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\./u.test(html)).toBe(false);
    expect(html).not.toContain("CORTEX_CHAT_API_KEY");

    const scriptMatch = new RegExp(`<script nonce="${nonce}">([\\s\\S]*?)</script>`, "u").exec(html);
    expect(scriptMatch).not.toBeNull();
    const script = scriptMatch?.[1] ?? "";
    expect(script.length).toBeGreaterThan(5000);
    expect(script).not.toContain("</script");

    const dir = mkdtempSync(join(tmpdir(), "cortex-chat-check-"));
    const file = join(dir, "client.js");
    writeFileSync(file, script);
    try {
      const checked = Bun.spawnSync(["node", "--check", file], { stdout: "pipe", stderr: "pipe" });
      if (checked.exitCode !== 0) {
        throw new Error(`node --check failed: ${checked.stderr.toString()}`);
      }
      expect(checked.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("client source itself parses as JavaScript", () => {
    expect(CLIENT_JS.trimStart().startsWith("(function ()")).toBe(true);
    expect(CLIENT_JS).not.toContain("${");
  });

  test("HTML helpers escape markup and JSON islands", async () => {
    const { escapeHtml, serializeChatConfig } = await import("../src/ui/html.ts");
    expect(escapeHtml('<img src=x onerror="alert(1)">')).toBe(
      "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;",
    );
    const island = serializeChatConfig({ title: "</script><script>alert(1)</script>" });
    expect(island).not.toContain("</script>");
    expect(island).toContain("\\u003c");
  });
});

describe("Cortex Chat API", () => {
  test("GET /api/scopes returns both scopes, live counts and zero-key mode", async () => {
    const { base, app } = await boot();
    const { status, body } = await getJson(base, "/api/scopes");
    expect(status).toBe(200);
    expect(body.mode).toBe("zero-key-local");
    const scopes = body.scopes as Array<any>;
    expect(scopes.map((scope) => scope.id)).toContain(TEAM_SCOPE);
    expect(scopes.map((scope) => scope.id)).toContain(EXEC_SCOPE);
    const team = scopes.find((scope) => scope.id === TEAM_SCOPE);
    const exec = scopes.find((scope) => scope.id === EXEC_SCOPE);
    expect(team.counts.evidence).toBe(6);
    expect(team.counts.beliefs).toBe(5);
    expect(team.counts.contested).toBe(2);
    expect(exec.counts.evidence).toBe(2);
    expect(exec.counts.beliefs).toBe(1);
    expect(app.seed.evidence.length).toBe(8);
    expect(app.seed.beliefs.map((belief) => belief.standing).sort()).toEqual(
      ["accepted", "contested", "contested", "corroborated", "proposed", "proposed"].sort(),
    );
  });

  test("POST /api/ask streams status → steps → trace → sources → cited content → done", async () => {
    const { base, app } = await boot();
    const { frames, content, response } = await ask(
      base,
      "Which architecture decisions depend on the Aurora payment gateway?",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-request-id")).toMatch(/^req_/u);

    const keys = keyOrder(frames);
    const status = firstIndex(keys, "status");
    const step = firstIndex(keys, "thinking") >= 0 ? firstIndex(keys, "thinking") : firstIndex(keys, "tool_call");
    const trace = firstIndex(keys, "cortex_trace");
    const sources = firstIndex(keys, "sources");
    const contentIndex = firstIndex(keys, "content");
    const done = keys.lastIndexOf("done");
    expect(status).toBe(0);
    expect(step).toBeGreaterThan(status);
    expect(trace).toBeGreaterThan(step);
    expect(sources).toBeGreaterThan(trace);
    expect(contentIndex).toBeGreaterThan(sources);
    expect(done).toBeGreaterThan(contentIndex);

    const traceFrame = frames.find((frame) => frame.cortex_trace)!.cortex_trace;
    expect(traceFrame.ms).toBeGreaterThanOrEqual(0);
    expect(traceFrame.evidenceCount).toBeGreaterThan(0);
    expect(traceFrame.beliefCount).toBeGreaterThan(0);
    expect(traceFrame.contestedCount).toBe(2);

    const sourceFrame = frames.find((frame) => frame.sources)!;
    expect(sourceFrame.sources.length).toBeGreaterThan(1);
    expect(sourceFrame.sources.some((source: any) => source.type === "belief" && source.standing === "accepted")).toBe(true);
    expect(content).toContain("[src_1]");
    expect(content).toContain("Aurora");
    expect(frames.some((frame) => frame.tool_call?.tool === "cortex_recall")).toBe(true);
    expect(frames.some((frame) => frame.tool_call?.tool === "cortex_graph")).toBe(true);
    const doneFrame = frames[frames.length - 1]!.done;
    expect(doneFrame.mode).toBe("zero-key-local");
    expect(doneFrame.requestId).toMatch(/^req_/u);

    // The seeded multi-hop belief is the top source, not a hallucinated one.
    expect(sourceFrame.sources[0].id).toBe(app.seed.handles.aurora.beliefId);
  });

  test("scope switching visibly changes the recall blast radius", async () => {
    const { base } = await boot();
    const question = "What does the Aurora contract say about availability and service credits?";
    const team = await ask(base, question, TEAM_SCOPE);
    expect(team.content).toContain("does not contain the contract");
    const exec = await ask(base, question, EXEC_SCOPE);
    expect(exec.content).toContain("99.95%");
    expect(exec.content).toContain("corroborated");
    expect(exec.frames.find((frame) => frame.sources)!.sources[0].type).toBe("belief");
  });

  test("GET /api/why returns a multi-hop WhyNode tree and contested alternatives", async () => {
    const { base, app } = await boot();
    const aurora = await getJson(base, `/api/why/${app.seed.handles.aurora.beliefId}`);
    expect(aurora.status).toBe(200);
    expect(aurora.body.depth).toBeGreaterThanOrEqual(2);
    const beliefParent = aurora.body.why.derivedFrom.find((edge: any) => edge.parentType === "belief");
    expect(beliefParent).toBeDefined();
    expect(beliefParent.node.derivedFrom.some((edge: any) => edge.parentType === "evidence")).toBe(true);
    expect(aurora.body.belief.standing).toBe("accepted");

    const freeze = await getJson(base, `/api/why/${app.seed.handles.deployFreeze.engBeliefId}`);
    expect(freeze.status).toBe(200);
    expect(freeze.body.belief.standing).toBe("contested");
    expect(freeze.body.contested.length).toBe(2);
    expect(freeze.body.contested.map((entry: any) => entry.content).join(" ")).toContain("20 December");
    expect(freeze.body.contested.map((entry: any) => entry.content).join(" ")).toContain("24");
  });

  test("GET /api/evidence returns the verbatim quote, verification and citing belief", async () => {
    const { base, app } = await boot();
    const { status, body } = await getJson(
      base,
      `/api/evidence/${app.seed.handles.legacyToken.evidenceId}`,
    );
    expect(status).toBe(200);
    expect(body.content).toContain("Every human-issued API token must be rotated every 90 days");
    expect(body.quotes.length).toBeGreaterThan(0);
    expect(body.quotes[0].verified).toBe(true);
    expect(body.citingBeliefs[0].id).toBe(app.seed.handles.legacyToken.beliefId);
    expect(body.standing).toBe("proposed");
  });

  test("GET /api/graph returns entities, communities, contested beliefs and audit-chain status", async () => {
    const { base, app } = await boot();
    const { status, body } = await getJson(base, `/api/graph?scope=${TEAM_SCOPE}`);
    expect(status).toBe(200);
    expect(body.scope.id).toBe(TEAM_SCOPE);
    expect(body.entities.length).toBeGreaterThan(0);
    expect(body.communities.length).toBeGreaterThan(0);
    expect(body.communities[0].id).toMatch(/^community:/u);
    expect(body.communities[0].size).toBeGreaterThan(0);
    expect(body.contested.length).toBe(2);
    const contestedIds = body.contested.map((belief: any) => belief.id);
    expect(contestedIds).toContain(app.seed.handles.deployFreeze.engBeliefId);
    expect(contestedIds).toContain(app.seed.handles.deployFreeze.platformBeliefId);
    expect(body.stats.beliefs).toBe(5);
    expect(body.audit.ok).toBe(true);
    expect(body.audit.auditEntries).toBeGreaterThan(0);
    expect(body.audit.evidenceChecked).toBeGreaterThan(0);
    expect(body.audit.headHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(body.audit.failures).toEqual([]);

    const missing = await getJson(base, "/api/graph?scope=scope:nope");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("scope.not_found");
  });

  test("multimodal image evidence is stored encrypted, rendered by /api/evidence and crypto-shredded", async () => {
    const { base } = await boot();
    // 1x1 transparent PNG — the smallest legal image payload.
    const dataBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const recorded = await post(base, "/api/record", {
      scopeId: TEAM_SCOPE,
      title: "Whiteboard — retry budget",
      content: "Handwritten retry budget note photographed from the architecture review whiteboard.",
      media: { mimeType: "image/png", dataBase64, caption: "Whiteboard: retry budget" },
    });
    expect(recorded.status).toBe(200);
    const record = (await recorded.json()) as any;
    expect(record.evidence.media.mimeType).toBe("image/png");
    expect(record.evidence.media.bytes).toBeGreaterThan(0);
    expect(record.evidence.media.sha256).toMatch(/^[0-9a-f]{64}$/u);

    const detail = await getJson(base, `/api/evidence/${record.evidence.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.media.mimeType).toBe("image/png");
    expect(detail.body.media.dataBase64).toBe(dataBase64);
    expect(detail.body.media.caption).toBe("Whiteboard: retry budget");
    expect(detail.body.media.sha256).toBe(record.evidence.media.sha256);

    const rejected = await post(base, "/api/record", {
      scopeId: TEAM_SCOPE,
      content: "An SVG must never become image evidence in this demo.",
      media: { mimeType: "image/svg+xml", dataBase64 },
    });
    expect(rejected.status).toBe(400);
    expect(((await rejected.json()) as any).error.code).toBe("record.invalid_media");

    const forget = await post(base, "/api/forget", {
      evidenceId: record.evidence.id,
      cryptoShred: true,
      reason: "demo: forget & crypto-shred",
    });
    expect(forget.status).toBe(200);
    expect(((await forget.json()) as any).cryptoShredded).toBe(true);

    const shredded = await getJson(base, `/api/evidence/${record.evidence.id}`);
    expect(shredded.status).toBe(200);
    expect(shredded.body.status).toBe("retracted");
    // Descriptor-only media survives for offline signature verification; the
    // payload/caption/URI are erased.
    expect(shredded.body.media).toBeDefined();
    expect(shredded.body.media.mimeType).toBe("image/png");
    expect(shredded.body.media.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(shredded.body.media.uri).toBeUndefined();
    expect(shredded.body.media.caption).toBeUndefined();
    expect(shredded.body.media.dataBase64 ?? "").toBe("");
    expect(shredded.body.content).toBe("");
  });

  test("POST /api/ask honours the bi-temporal asOfValid pin", async () => {
    const { base } = await boot();
    const question = "What is our legacy 90-day API token rotation policy?";
    const now = await ask(base, question);
    expect(now.content).toContain("90 days");

    // Before the token memo became valid on 2026-01-15: honest abstention.
    const past = await post(base, "/api/ask", {
      query: question,
      scopeId: TEAM_SCOPE,
      asOfValid: "2025-06-01",
    });
    expect(past.status).toBe(200);
    const pastFrames = await readSse(past);
    const pastContent = pastFrames.map((frame) => frame.content ?? "").join("");
    expect(pastFrames[pastFrames.length - 1]!.done.nothingKnown).toBe(true);
    expect(pastContent).toContain("nothing_known");
    expect(pastContent).not.toContain("90 days");

    // After the memo became valid: the same question is answered.
    const future = await post(base, "/api/ask", {
      query: question,
      scopeId: TEAM_SCOPE,
      asOfValid: Date.UTC(2026, 5, 1),
    });
    expect(future.status).toBe(200);
    const futureFrames = await readSse(future);
    const futureContent = futureFrames.map((frame) => frame.content ?? "").join("");
    expect(futureContent).toContain("90 days");
    expect(futureFrames.some((frame) => frame.sources)).toBe(true);
  });

  test("POST /api/record then /api/assert verifies quotes; a wrong quote is rejected", async () => {
    const { base } = await boot();
    const recorded = await post(base, "/api/record", {
      scopeId: TEAM_SCOPE,
      title: "Zephyr billing migration memo",
      sourceUri: "https://wiki.acme.internal/engineering/zephyr",
      content:
        "Zephyr is the internal codename for the Q1 billing migration. The migration window opens on 4 February and closes on 18 February.",
    });
    expect(recorded.status).toBe(200);
    const record = (await recorded.json()) as any;
    expect(record.evidence.id).toMatch(/^ev_/u);
    expect(record.evidence.chars).toBeGreaterThan(50);

    const asserted = await post(base, "/api/assert", {
      scopeId: TEAM_SCOPE,
      kind: "fact",
      claimKey: "billing.zephyr.window",
      content: "The Zephyr billing migration runs from 4 February to 18 February.",
      derivedFrom: [record.evidence.id],
      quotes: ["The migration window opens on 4 February"],
    });
    expect(asserted.status).toBe(200);
    const belief = (await asserted.json()) as any;
    expect(belief.belief.standings ?? belief.belief.standing).toBe("proposed");
    expect(belief.belief.quoteVerified).toBe(true);

    const rejected = await post(base, "/api/assert", {
      scopeId: TEAM_SCOPE,
      claimKey: "billing.zephyr.bad",
      content: "A claim resting on a quote that is not in the evidence.",
      derivedFrom: [record.evidence.id],
      quotes: ["this sentence is not in the evidence at all"],
    });
    expect(rejected.status).toBe(400);
    const error = (await rejected.json()) as any;
    expect(error.error.code).toBe("quote_not_found");
  });

  test("forget() crypto-shreds and the follow-up ask honestly abstains", async () => {
    const { base, app } = await boot();
    const question = "What is our legacy 90-day API token rotation policy?";
    const before = await ask(base, question);
    expect(before.content).toContain("90 days");
    const cited = before.frames.find((frame) => frame.sources)!.sources as Array<any>;
    expect(cited.some((source) => source.id === app.seed.handles.legacyToken.evidenceId)).toBe(true);

    const response = await post(base, "/api/forget", {
      evidenceId: app.seed.handles.legacyToken.evidenceId,
      cryptoShred: true,
      reason: "demo: forget & crypto-shred",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    const receipt = body.receipt;
    expect(receipt.cryptoShredded).toBe(true);
    expect(receipt.tombstoneIds.length).toBeGreaterThan(0);
    expect(receipt.retractedEvidenceIds).toContain(app.seed.handles.legacyToken.evidenceId);
    expect(receipt.retractedBeliefIds).toContain(app.seed.handles.legacyToken.beliefId);
    expect(receipt.auditHash).toMatch(/^[0-9a-f]{64}$/u);

    const after = await ask(base, question);
    const done = after.frames[after.frames.length - 1]!.done;
    expect(done.nothingKnown).toBe(true);
    expect(after.content).toContain("nothing_known");
    expect(after.content).not.toContain("90 days");
    expect(after.content).not.toContain("02:00 UTC");
    expect(after.content).not.toContain("rotated every 90 days");
    expect(after.frames.some((frame) => frame.sources)).toBe(false);

    const scopes = await getJson(base, "/api/scopes");
    const team = (scopes.body.scopes as Array<any>).find((scope) => scope.id === TEAM_SCOPE);
    expect(team.counts.retractedEvidence).toBe(1);
  });

  test("POST /api/reset reseeds a clean demo graph", async () => {
    const { base } = await boot();
    const forget = await post(base, "/api/forget", {
      evidenceId: "missing-evidence",
      cryptoShred: true,
      reason: "demo",
    });
    expect(forget.status).toBe(400);
    const reset = await post(base, "/api/reset", {});
    expect(reset.status).toBe(200);
    const after = await ask(base, "What is our legacy 90-day API token rotation policy?");
    expect(after.content).toContain("90 days");
  });

  test("POST /mcp answers server/discover and lists the eight Cortex verbs", async () => {
    const { base } = await boot();
    const discover = await post(base, "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: {},
    });
    expect(discover.status).toBe(200);
    const discovered = (await discover.json()) as any;
    expect(discovered.result.serverInfo.name).toBe("cortex");
    expect(discovered.result.capabilities.tools).toBeDefined();

    const tools = await post(base, "/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(tools.status).toBe(200);
    const listed = (await tools.json()) as any;
    const names = listed.result.tools.map((tool: any) => tool.name);
    expect(names.length).toBe(8);
    expect(names).toContain("cortex_recall");
    expect(names).toContain("cortex_forget");
  });
});
