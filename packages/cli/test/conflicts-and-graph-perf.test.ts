/**
 * v2.1.3 — conflicts + full graph HTTP performance, concurrency & gzip.
 *
 * Live file-backed HTTP daemon with 20,000 entities, 20,000 beliefs and 1,000
 * contested conflicts:
 *  - `GET /v1/conflicts?scope=...&limit=50` matches `listScopeConflicts`
 *    exactly, serves warm pages with p95 < 25 ms, walks every page and rejects
 *    an unauthorized scope with 403;
 *  - concurrent full unbounded `GET /v1/graph?scope=...` (off-thread JSON
 *    assembly) + `/v1/conflicts` + 50 `/health` probes keep `/health` p95
 *    < 50 ms with zero stalls, and the graph JSON equals `engine.graphInspect`;
 *  - real-wire `Accept-Encoding: gzip` compresses `/ui` and `/v1/graph`
 *    (including `Vary: Accept-Encoding` and exact gunzip parity), stays raw
 *    without gzip / with `gzip;q=0`, and leaves tiny `/health` untouched.
 */

import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { afterAll, describe, expect, test } from "bun:test";
import {
  ApiKeyStore,
  CortexEngine,
  generateKeypair,
  listScopeConflicts,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";

const NOW = Date.UTC(2026, 0, 1);
const ENTITY_COUNT = 20_000;
const CONFLICT_GROUPS = 1_000;
const ACCEPTED_BELIEFS = 18_000; // 18,000 + 2,000 contested = 20,000 beliefs
const PERF_SCOPE_ID = "scope:perf-big";
const OTHER_SCOPE_ID = "scope:perf-other";

type Json = Record<string, any>;

interface SharedFixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  server: CortexHttpServer;
  url: string;
  scopeId: string;
  otherScopeId: string;
  foreignKey: string;
  dir: string;
}

let sharedPromise: Promise<SharedFixture> | undefined;
let sharedFixture: SharedFixture | undefined;

afterAll(async () => {
  const fixture = sharedFixture;
  sharedFixture = undefined;
  sharedPromise = undefined;
  if (!fixture) return;
  try {
    fixture.server.server.closeAllConnections?.();
    await fixture.server.close().catch(() => undefined);
  } finally {
    try {
      fixture.engine.close();
    } catch {
      /* already closed */
    }
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

function seedLargeScope(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
): void {
  engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, signer);
  const insertEntity = engine.db.prepare(
    `INSERT INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by)
     VALUES (?, ?, ?, ?, 'organization', ?, ?)`,
  );
  const insertBelief = engine.db.prepare(
    `INSERT INTO beliefs
       (id, scope_id, kind, claim_key, content, content_hash, normalized_content,
        normalized_claim, integrity, standing, author_principal_id, owner_principal_id,
        recorded_at, payload_hash, signature, seq)
     VALUES (?, ?, 'fact', ?, ?, ?, ?, ?, 'verified_internal', ?, ?, ?, ?, ?, ?, ?)`,
  );
  let seq = 0;
  engine.db.transaction(() => {
    for (let index = 0; index < ENTITY_COUNT; index += 1) {
      const n = String(index).padStart(5, "0");
      insertEntity.run(
        `ent_${n}`,
        scopeId,
        `Entity ${n}`,
        `entity ${n}`,
        NOW,
        signer.principalId,
      );
    }
    for (let group = 0; group < CONFLICT_GROUPS; group += 1) {
      const key = `contested.claim.${String(group).padStart(4, "0")}`;
      for (const side of ["A", "B"]) {
        seq += 1;
        const id = `bel_conflict_${String(group).padStart(4, "0")}_${side}`;
        const content = `Contested ${key} side ${side} reports deterministic conflict value ${side} for large-corpus coverage.`;
        insertBelief.run(
          id,
          scopeId,
          key,
          content,
          `hash_${id}`,
          content.toLowerCase(),
          key,
          "contested",
          signer.principalId,
          signer.principalId,
          NOW,
          `payload_${id}`,
          `sig_${id}`,
          seq,
        );
      }
    }
    for (let index = 0; index < ACCEPTED_BELIEFS; index += 1) {
      seq += 1;
      const n = String(index).padStart(5, "0");
      const key = `accepted.claim.${n}`;
      const id = `bel_accepted_${n}`;
      const content = `Accepted belief ${n} describes deterministic corpus content for full graph export coverage.`;
      insertBelief.run(
        id,
        scopeId,
        key,
        content,
        `hash_${id}`,
        content.toLowerCase(),
        key,
        "accepted",
        signer.principalId,
        signer.principalId,
        NOW,
        `payload_${id}`,
        `sig_${id}`,
        seq,
      );
    }
  });
}

async function getSharedFixture(): Promise<SharedFixture> {
  if (!sharedPromise) {
    sharedPromise = (async () => {
      const dir = mkdtempSync(join(tmpdir(), "cortex-conflicts-graph-perf-"));
      const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
      const signer = generateKeypair("human:conflicts-graph-perf", "human");
      engine.registerPrincipal(signer);
      seedLargeScope(engine, signer, PERF_SCOPE_ID);
      engine.createScope({ id: OTHER_SCOPE_ID, name: "other perf scope", kind: "team" }, signer);
      const foreign = new ApiKeyStore(engine.db).create({
        name: "perf foreign read key",
        role: "read",
        scopes: [OTHER_SCOPE_ID],
      });
      const server = createCortexHttpServer(engine, signer, {
        port: 0,
        host: "127.0.0.1",
        defaultScopeId: PERF_SCOPE_ID,
        dataDir: dir,
      });
      const info = await server.listen(0, "127.0.0.1");
      const fixture: SharedFixture = {
        engine,
        signer,
        server,
        url: info.url,
        scopeId: PERF_SCOPE_ID,
        otherScopeId: OTHER_SCOPE_ID,
        foreignKey: foreign.key,
        dir,
      };
      sharedFixture = fixture;
      return fixture;
    })();
    sharedPromise.catch(() => {
      sharedPromise = undefined;
    });
  }
  return sharedPromise;
}

async function fetchJson(
  url: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; json: Json }> {
  const response = await fetch(`${url}${path}`, { headers });
  const text = await response.text();
  return {
    status: response.status,
    text,
    json: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
  };
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** Real-wire HTTP GET with `node:http` (no automatic decompression). */
function rawGet(
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  const target = new URL(path, baseUrl);
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? 0;
}

describe("v2.1.3 conflicts + full graph HTTP performance", () => {
  test(
    "paged conflicts: oracle parity, warm p95 < 25 ms, full pagination walk, 403 on foreign scope",
    async () => {
      const fixture = await getSharedFixture();
      const { engine, url, scopeId } = fixture;

      const fullConflicts = listScopeConflicts(engine, scopeId);
      expect(fullConflicts.length).toBe(CONFLICT_GROUPS);

      // Cold first page (off-thread conflict-key computation) matches oracle.
      const first = await fetchJson(
        url,
        `/v1/conflicts?scope=${encodeURIComponent(scopeId)}&limit=50&offset=0`,
      );
      expect(first.status).toBe(200);
      expect(first.json).toEqual({
        success: true,
        scopeId,
        totalGroups: fullConflicts.length,
        offset: 0,
        limit: 50,
        hasMore: true,
        conflicts: fullConflicts.slice(0, 50),
      });

      // Scoped key for another scope is rejected BEFORE any read.
      const denied = await fetchJson(
        url,
        `/v1/conflicts?scope=${encodeURIComponent(scopeId)}&limit=50`,
        { "x-api-key": fixture.foreignKey },
      );
      expect(denied.status).toBe(403);
      expect(denied.json["code"]).toBe("scope_forbidden");

      // Warm latency: 40 sequential limit=50 pages (rotating offsets).
      const samples: number[] = [];
      for (let index = 0; index < 40; index += 1) {
        const offset = (index % 10) * 50;
        const started = performance.now();
        const page = await fetchJson(
          url,
          `/v1/conflicts?scope=${encodeURIComponent(scopeId)}&limit=50&offset=${offset}`,
        );
        samples.push(performance.now() - started);
        expect(page.status).toBe(200);
        expect(page.json["limit"]).toBe(50);
      }
      const p50 = percentile(samples, 0.5);
      const p95 = percentile(samples, 0.95);
      const max = Math.max(...samples);
      console.log(
        `[perf] warm conflicts limit=50: p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${max.toFixed(2)}ms`,
      );
      expect(p95).toBeLessThan(25);

      // Full pagination walk over HTTP: 20 pages × 50 = 1,000 unique groups.
      const seen: string[] = [];
      let offset = 0;
      let pages = 0;
      for (;;) {
        const page = await fetchJson(
          url,
          `/v1/conflicts?scope=${encodeURIComponent(scopeId)}&limit=50&offset=${offset}`,
        );
        expect(page.status).toBe(200);
        expect(page.json["totalGroups"]).toBe(CONFLICT_GROUPS);
        expect(page.json["limit"]).toBe(50);
        expect(page.json["offset"]).toBe(offset);
        const conflicts = page.json["conflicts"] as Array<{ claimKey: string }>;
        expect(conflicts.length).toBeLessThanOrEqual(50);
        seen.push(...conflicts.map((group) => group.claimKey));
        pages += 1;
        if (!page.json["hasMore"]) break;
        offset += conflicts.length;
        expect(pages).toBeLessThanOrEqual(CONFLICT_GROUPS);
      }
      expect(pages).toBe(CONFLICT_GROUPS / 50);
      expect(seen.length).toBe(CONFLICT_GROUPS);
      expect(new Set(seen).size).toBe(CONFLICT_GROUPS);
      expect(seen).toEqual(fullConflicts.map((group) => group.claimKey));

      // Filter parity via HTTP (`query`) stays exact and SQL-pushed.
      const filtered = await fetchJson(
        url,
        `/v1/conflicts?scope=${encodeURIComponent(scopeId)}&query=claim.0999&limit=50`,
      );
      expect(filtered.status).toBe(200);
      expect(filtered.json["totalGroups"]).toBe(1);
      expect((filtered.json["conflicts"] as Array<{ claimKey: string }>)[0]?.claimKey).toBe(
        "contested.claim.0999",
      );
    },
    120_000,
  );

  test(
    "concurrent full graph + conflicts keep /health p95 < 50 ms and graph JSON equals graphInspect",
    async () => {
      const fixture = await getSharedFixture();
      const { engine, url, scopeId } = fixture;

      // Warm the conflicts cache for the concurrent read.
      const warm = await fetchJson(
        url,
        `/v1/conflicts?scope=${encodeURIComponent(scopeId)}&limit=50&offset=0`,
      );
      expect(warm.status).toBe(200);

      const graphPath = `/v1/graph?scope=${encodeURIComponent(scopeId)}`;
      const conflictsPath = `/v1/conflicts?scope=${encodeURIComponent(scopeId)}&limit=50&offset=0`;
      const graphStarted = performance.now();
      const graphPromise = fetch(`${url}${graphPath}`).then(async (response) => ({
        status: response.status,
        text: await response.text(),
      }));
      // Let the graph request enter the server handler before probing health.
      await new Promise((resolve) => setTimeout(resolve, 5));

      const healthSamples: number[] = [];
      const healthPromises = Array.from({ length: 50 }, async () => {
        const started = performance.now();
        const response = await fetch(`${url}/health`);
        await response.text();
        healthSamples.push(performance.now() - started);
        return response.status;
      });
      const conflictsPromises = Array.from({ length: 4 }, async () => {
        const response = await fetch(`${url}${conflictsPath}`);
        await response.text();
        return response.status;
      });

      const [graph, healthStatuses, conflictsStatuses] = await Promise.all([
        graphPromise,
        Promise.all(healthPromises),
        Promise.all(conflictsPromises),
      ]);
      const graphElapsed = performance.now() - graphStarted;
      expect(graph.status).toBe(200);
      expect(healthStatuses.every((status) => status === 200)).toBe(true);
      expect(conflictsStatuses.every((status) => status === 200)).toBe(true);

      const healthP50 = percentile(healthSamples, 0.5);
      const healthP95 = percentile(healthSamples, 0.95);
      const healthMax = Math.max(...healthSamples);
      console.log(
        `[perf] concurrent full graph=${graphElapsed.toFixed(0)}ms health: p50=${healthP50.toFixed(2)}ms p95=${healthP95.toFixed(2)}ms max=${healthMax.toFixed(2)}ms`,
      );
      expect(healthSamples.length).toBe(50);
      expect(healthP95).toBeLessThan(50);
      expect(healthMax).toBeLessThan(1500);

      expect(graph.text).toBe(JSON.stringify({ success: true, ...engine.graphInspect(scopeId) }));
    },
    120_000,
  );

  test(
    "HTTP Accept-Encoding: gzip compresses /ui and /v1/graph, honors gzip;q=0 and skips tiny /health",
    async () => {
      const fixture = await getSharedFixture();
      const { engine, url, scopeId } = fixture;

      // ---- /ui (HTML) ----
      const uiPlain = await rawGet(url, "/ui", {});
      expect(uiPlain.status).toBe(200);
      expect(String(uiPlain.headers["content-type"] ?? "")).toContain("text/html");
      expect(uiPlain.headers["content-encoding"]).toBeUndefined();
      expect(uiPlain.body.length).toBeGreaterThanOrEqual(4096);

      const uiGzip = await rawGet(url, "/ui", { "accept-encoding": "gzip" });
      expect(uiGzip.status).toBe(200);
      expect(uiGzip.headers["content-encoding"]).toBe("gzip");
      expect(String(uiGzip.headers["vary"] ?? "").toLowerCase()).toContain("accept-encoding");
      expect(uiGzip.body.length).toBeLessThan(uiPlain.body.length);
      // Each /ui render gets a fresh fixed-length CSP nonce; strip it before
      // asserting the decompressed document equals the raw HTML byte-for-byte.
      const stripNonce = (html: string): string => html.replace(/nonce="[^"]*"/gu, 'nonce="N"');
      expect(stripNonce(gunzipSync(uiGzip.body).toString("utf8"))).toBe(
        stripNonce(uiPlain.body.toString("utf8")),
      );

      // ---- /v1/graph (multi-MB JSON) ----
      const graphPath = `/v1/graph?scope=${encodeURIComponent(scopeId)}`;
      const graphPlain = await rawGet(url, graphPath, {});
      expect(graphPlain.status).toBe(200);
      expect(graphPlain.headers["content-encoding"]).toBeUndefined();
      expect(graphPlain.body.length).toBeGreaterThan(1024 * 1024);
      expect(graphPlain.body.toString("utf8")).toBe(
        JSON.stringify({ success: true, ...engine.graphInspect(scopeId) }),
      );

      const graphGzipStarted = performance.now();
      const graphGzip = await rawGet(url, graphPath, { "accept-encoding": "gzip" });
      const graphGzipMs = performance.now() - graphGzipStarted;
      expect(graphGzip.status).toBe(200);
      expect(graphGzip.headers["content-encoding"]).toBe("gzip");
      expect(String(graphGzip.headers["vary"] ?? "").toLowerCase()).toContain("accept-encoding");
      expect(graphGzip.body.length).toBeLessThan(graphPlain.body.length * 0.5);
      expect(gunzipSync(graphGzip.body).equals(graphPlain.body)).toBe(true);
      console.log(
        `[gzip] /v1/graph raw=${graphPlain.body.length}B gzip=${graphGzip.body.length}B ratio=${(graphGzip.body.length / graphPlain.body.length).toFixed(3)} gzipRequest=${graphGzipMs.toFixed(0)}ms; /ui raw=${uiPlain.body.length}B gzip=${uiGzip.body.length}B`,
      );

      // `gzip;q=0` opts out: raw bytes, no content-encoding.
      const graphQ0 = await rawGet(url, graphPath, { "accept-encoding": "gzip;q=0" });
      expect(graphQ0.status).toBe(200);
      expect(graphQ0.headers["content-encoding"]).toBeUndefined();
      expect(graphQ0.body.equals(graphPlain.body)).toBe(true);

      // Tiny response: `/health` is NOT compressed even when gzip is accepted.
      const healthPlain = await rawGet(url, "/health", {});
      expect(healthPlain.status).toBe(200);
      expect(healthPlain.body.length).toBeLessThan(4096);
      const healthGzip = await rawGet(url, "/health", { "accept-encoding": "gzip" });
      expect(healthGzip.status).toBe(200);
      expect(healthGzip.headers["content-encoding"]).toBeUndefined();
      expect(String(healthGzip.headers["content-type"] ?? "")).toContain("application/json");
      expect(healthGzip.body.length).toBeLessThan(4096);
      expect(() => JSON.parse(healthGzip.body.toString("utf8")) as unknown).not.toThrow();
    },
    120_000,
  );
});
