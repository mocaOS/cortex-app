/**
 * Wave 28 CLI & daemon wiring.
 *
 * Four seams are pinned here, each through its product-visible shape:
 *
 * 1. Heavy Mode / Confidence Router escalation resolves exclusively from the
 *    EXISTING `builderLlm` ingest role (`CORTEX_LLM_BASE_URL` +
 *    `CORTEX_INGEST_MODEL`): the same model, the same endpoint origin and the
 *    same key as the recognition filter, so the Wave 28 arm adds **zero** new
 *    env vars and **zero** new egress hosts (I10 `arch.env_budget` <= 24).
 * 2. Empty env stays Tier 0: no decomposer, no sockets, no egress.
 * 3. `/v1/recall` forwards the additive Wave 28 request knobs (`routerTau`,
 *    `evidenceBudget`, `conformalAlpha`, `recordTrace`, `useDecomposer`) only
 *    when they are valid, so existing payloads hit the engine byte-for-byte
 *    unchanged.
 * 4. `/health` advertises additive heavy-mode telemetry (`router`,
 *    `gainEdges`, `evidenceLinks`, `subjectMentions`, `abstentions`) that
 *    matches the rows actually present in SQLite.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  DEFAULT_ROUTER_TAU,
  generateKeypair,
  type RecallRequest,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  createModelsFromEnv,
  healthBody,
  openCliContext,
  recallFromPayload,
  runCli,
  type CliRunResult,
  type CortexHttpContext,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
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
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-wave28-cli-"));
  dirs.push(dir);
  return dir;
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

/** The Hermes CLI fallback: `--json` plus an optional JSON payload on stdin. */
async function cli(args: string[], stdin?: string): Promise<CliRunResult> {
  return runCli(args, {
    ...(stdin !== undefined ? { stdin } : {}),
    // An empty env keeps the run independent of the developer machine's
    // CORTEX_* knobs; every path below is passed explicitly.
    env: {},
  });
}

function setup(options: ConstructorParameters<typeof CortexEngine>[0] = {}) {
  const engine = new CortexEngine(options);
  engines.push(engine);
  const signer = generateKeypair("human:test", "human");
  return {
    engine,
    signer,
    scopeId: engine.listScopes()[0]?.id,
    context: { engine, signer } satisfies CortexHttpContext,
  };
}

/** Capture what the HTTP layer hands to `engine.recall` without changing it. */
function captureRecall(engine: CortexEngine): RecallRequest[] {
  const seen: RecallRequest[] = [];
  const original = engine.recall.bind(engine);
  (engine as unknown as { recall: typeof original }).recall = async (request) => {
    seen.push(request);
    return original(request);
  };
  return seen;
}

// ---------------------------------------------------------------------------
// 1 + 2: the decomposer resolves from the ingest role, and only from it
// ---------------------------------------------------------------------------

describe("wave28 query decomposer wiring", () => {
  test("reuses the ingest endpoint, model and key with zero new egress hosts", async () => {
    const calls: Array<{ url: string; init?: Json }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: Json) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '{"sub_queries":["who founded aurora labs"],"synonyms":["aurora labs"]}',
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const stack = createModelsFromEnv({
        CORTEX_LLM_BASE_URL: "http://localhost:4000/v1",
        CORTEX_INGEST_MODEL: "local-agent",
        CORTEX_INGEST_API_KEY: "ingest-secret",
      });

      expect(stack.queryDecomposer).toBeDefined();
      // Model space id only — never the URL or the key.
      expect(stack.queryDecomposer?.id).toBe("decompose:local-agent");
      expect(stack.summary.queryDecomposer).toBe("decompose:local-agent");
      // One env var pair, one egress host: the ingest origin.
      expect(stack.summary.egressHosts).toEqual(["http://localhost:4000"]);
      expect(stack.builderLlm?.endpointLabel).toBe("http://localhost:4000");
      expect(stack.recognitionFilter?.id).toBe("recognition:local-agent");
      const summary = JSON.stringify(stack.summary);
      expect(summary).not.toContain("ingest-secret");
      expect(summary).not.toContain("/v1");

      // The client really talks to the shared ingest endpoint with the shared
      // key — no second provider, no second credential.
      const subQueries = await stack.queryDecomposer!.decompose(
        "Who founded the laboratory behind Aurora Labs?",
      );
      expect(subQueries).toEqual(["who founded aurora labs"]);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("http://localhost:4000/v1/chat/completions");
      const body = JSON.parse(String(calls[0]?.init?.body)) as Json;
      expect(body.model).toBe("local-agent");
      expect((calls[0]?.init?.headers as Json).authorization).toBe("Bearer ingest-secret");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a role-specific ingest base URL is the only origin consulted", () => {
    const stack = createModelsFromEnv({
      CORTEX_INGEST_BASE_URL: "http://ingest.internal:8000/v1",
      CORTEX_INGEST_MODEL: "builder-model",
    });

    expect(stack.queryDecomposer?.id).toBe("decompose:builder-model");
    expect(stack.summary.egressHosts).toEqual(["http://ingest.internal:8000"]);
  });

  test("empty env stays Tier 0: no decomposer, no egress", () => {
    const stack = createModelsFromEnv({});
    expect(stack.queryDecomposer).toBeUndefined();
    expect(stack.recognitionFilter).toBeUndefined();
    expect(stack.builderLlm).toBeUndefined();
    expect(stack.summary.queryDecomposer).toBeNull();
    expect(stack.summary.egressHosts).toEqual([]);
    expect(stack.summary.mode).toBe("local-deterministic");

    // A shared base URL without an ingest model is still zero-egress for the
    // decomposer arm.
    expect(
      createModelsFromEnv({ CORTEX_LLM_BASE_URL: "http://localhost:4000/v1" })
        .queryDecomposer,
    ).toBeUndefined();
  });

  test("model-config.ts adds zero new CORTEX_* names (I10 arch.env_budget)", () => {
    const source = readFileSync(
      join(import.meta.dir, "..", "src", "model-config.ts"),
      "utf8",
    );
    for (const forbidden of [
      "CORTEX_ROUTER_TAU",
      "CORTEX_SEMANTIC_GAIN",
      "CORTEX_HEAVY_MODE",
      "CORTEX_CONFORMAL_ALPHA",
      "CORTEX_DECOMPOSER_MODEL",
      "CORTEX_DECOMPOSER_BASE_URL",
      "CORTEX_DECOMPOSER_API_KEY",
    ]) {
      expect(source.includes(forbidden)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 3: /v1/recall forwards the additive Wave 28 knobs
// ---------------------------------------------------------------------------

describe("wave28 /v1/recall forwarding", () => {
  test("forwards routerTau, evidenceBudget, conformalAlpha and recordTrace", async () => {
    const { engine, signer, scopeId, context } = setup();
    const seen = captureRecall(engine);
    servers.push(createCortexHttpServer(engine, signer, { defaultScopeId: scopeId }));

    const server = servers[servers.length - 1]!;
    const response = await server.handle(
      new Request("http://127.0.0.1/v1/recall", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: "Who founded the laboratory behind Aurora Labs?",
          routerTau: 0.3,
          evidenceBudget: 6,
          conformalAlpha: 0.1,
          recordTrace: true,
          useDecomposer: false,
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    const request = seen[0]!;
    expect(request.routerTau).toBe(0.3);
    expect(request.evidenceBudget).toBe(6);
    expect(request.conformalAlpha).toBe(0.1);
    expect(request.recordTrace).toBe(true);
    expect(request.useDecomposer).toBe(false);

    // The plain context has no ingest role, so heavy mode never self-enables.
    await recallFromPayload({ query: "Who founded Aurora Labs?" }, context);
    expect(seen[1]?.useDecomposer).toBeUndefined();
  });

  test("invalid Wave 28 values fall back to the engine defaults", async () => {
    const { engine, signer, scopeId, context } = setup();
    const seen = captureRecall(engine);

    await recallFromPayload(
      {
        query: "Who founded the laboratory behind Aurora Labs?",
        routerTau: -1,
        evidenceBudget: 2.5,
        conformalAlpha: 1.4,
        recordTrace: "maybe",
      },
      { ...context, options: { defaultScopeId: scopeId } },
    );

    const request = seen[0]!;
    expect("routerTau" in request).toBe(false);
    expect("evidenceBudget" in request).toBe(false);
    expect("conformalAlpha" in request).toBe(false);
    expect("recordTrace" in request).toBe(false);
    expect("useDecomposer" in request).toBe(false);
  });

  test("heavy mode defaults on exactly when the daemon has an ingest role", async () => {
    const { engine, signer, scopeId, context } = setup();
    const seen = captureRecall(engine);
    const daemonContext: CortexHttpContext = {
      ...context,
      options: {
        defaultScopeId: scopeId,
        builderLlm: {
          baseUrl: "http://localhost:4000/v1",
          model: "local-agent",
          endpointLabel: "http://localhost:4000",
        },
      },
    };

    await recallFromPayload({ query: "Who founded the laboratory behind Aurora Labs?" }, daemonContext);
    expect(seen[0]?.useDecomposer).toBe(true);

    // An explicit boolean always wins, both ways.
    await recallFromPayload(
      { query: "Who founded the laboratory behind Aurora Labs?", useDecomposer: false },
      daemonContext,
    );
    expect(seen[1]?.useDecomposer).toBe(false);
    await recallFromPayload(
      { query: "Who founded the laboratory behind Aurora Labs?", useDecomposer: true },
      { ...context, options: { defaultScopeId: scopeId } },
    );
    expect(seen[2]?.useDecomposer).toBe(true);
  });

  test("existing recall payloads stay unchanged", async () => {
    const { engine, signer, scopeId, context } = setup();
    const seen = captureRecall(engine);

    await recallFromPayload(
      { query: "Who founded Aurora Labs?", k: 3 },
      { ...context, options: { defaultScopeId: scopeId } },
    );

    const request = seen[0]!;
    expect(request.query).toBe("Who founded Aurora Labs?");
    expect(request.k).toBe(3);
    for (const key of [
      "routerTau",
      "evidenceBudget",
      "conformalAlpha",
      "recordTrace",
      "useDecomposer",
    ]) {
      expect(key in request).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 4: /health additive heavy-mode telemetry
// ---------------------------------------------------------------------------

function insertWave28Rows(engine: CortexEngine, scopeId: string): void {
  const db = engine.db;
  const now = Date.now();

  const mention = db.prepare(
    `INSERT INTO subject_mentions
       (id, scope_id, evidence_id, sentence_index, start_offset, end_offset,
        entity_id, surface, normalized_surface, mention_class, sentence_text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  mention.run(
    "mention:1",
    scopeId,
    "evidence:1",
    0,
    0,
    6,
    "entity:aurora",
    "Aurora",
    "aurora",
    "entity",
    "Aurora shipped the prototype.",
    now,
  );
  mention.run(
    "mention:2",
    scopeId,
    "evidence:2",
    1,
    12,
    20,
    "entity:ren",
    "Ren",
    "ren",
    "person",
    "Ren founded Aurora Labs.",
    now,
  );

  db.prepare(
    `INSERT INTO semantic_gain_edges
       (scope_id, src_evidence_id, dst_evidence_id, gain, label_forward, label_backward,
        model_id, src_content_hash, dst_content_hash, integrity, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    scopeId,
    "evidence:1",
    "evidence:2",
    0.42,
    "ren founded aurora labs",
    "aurora labs was founded by ren",
    "builder-model",
    "hash:1",
    "hash:2",
    "verified_internal",
    now,
  );

  const link = db.prepare(
    `INSERT INTO evidence_links
       (id, scope_id, src_evidence_id, dst_evidence_id, kind, relation_id, entity_id,
        predicate, sentence_offset, confidence, integrity, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  link.run(
    "link:1",
    scopeId,
    "evidence:1",
    "evidence:2",
    "entity",
    "relation:1",
    "entity:aurora",
    "founded",
    0,
    0.9,
    "verified_internal",
    now,
  );
  link.run(
    "link:2",
    scopeId,
    "evidence:2",
    "evidence:3",
    "predicate",
    null,
    "entity:aurora",
    "located_in",
    1,
    0.7,
    "verified_internal",
    now,
  );
  link.run(
    "link:3",
    scopeId,
    "evidence:3",
    "evidence:4",
    "entity",
    null,
    "entity:ren",
    "works_at",
    2,
    0.6,
    "verified_internal",
    now,
  );

  const trace = db.prepare(
    `INSERT INTO traversal_traces
       (id, scope_id, query_hash, confidence, tau, policy_json, reason_codes_json,
        rounds, llm_calls, evidence_ids_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // One honest abstention, one escalation that reached its target.
  trace.run(
    "trace:abstain",
    scopeId,
    "hash:q1",
    0.12,
    DEFAULT_ROUTER_TAU,
    "{}",
    '["beyond_reachability"]',
    2,
    1,
    "[]",
    now,
  );
  trace.run(
    "trace:covered",
    scopeId,
    "hash:q2",
    0.91,
    DEFAULT_ROUTER_TAU,
    "{}",
    '["covered"]',
    1,
    0,
    '["evidence:1"]',
    now,
  );

  const facet = db.prepare(
    `INSERT INTO claim_facets
       (id, scope_id, evidence_id, belief_id, subject_entity_id, claim_key, attribute,
        value_summary, supersedes_claim_id, content_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  facet.run(
    "cf_1",
    scopeId,
    "evidence:1",
    null,
    "entity:aurora",
    "aurora:founded_by",
    "founded_by",
    "Ren",
    null,
    "hash:1",
    now,
  );
  facet.run(
    "cf_2",
    scopeId,
    "evidence:2",
    null,
    "entity:aurora",
    "aurora:located_in",
    "located_in",
    "Lisbon",
    null,
    "hash:2",
    now,
  );
}

describe("wave28 /health heavy-mode telemetry", () => {
  test("counts semantic gain edges, evidence links, subject mentions, claim facets and abstentions", async () => {
    const { engine, signer, scopeId, context } = setup();
    insertWave28Rows(engine, scopeId ?? "scope:private");

    const health = healthBody(context);
    expect(health.status).toBe("ok");
    expect(health.gainEdges).toBe(1);
    expect(health.evidenceLinks).toBe(3);
    expect(health.subjectMentions).toBe(2);
    expect(health.claimFacets).toBe(2);
    expect(health.abstentions).toBe(1);
    expect(health.router).toEqual({ enabled: false, defaultTau: DEFAULT_ROUTER_TAU });

    // An ingest role flips the router light on; the counters stay identical.
    const daemon = healthBody({
      ...context,
      options: {
        builderLlm: {
          baseUrl: "http://localhost:4000/v1",
          model: "local-agent",
          endpointLabel: "http://localhost:4000",
        },
      },
    });
    expect(daemon.router).toEqual({ enabled: true, defaultTau: DEFAULT_ROUTER_TAU });
    expect(daemon.gainEdges).toBe(1);
    expect(daemon.claimFacets).toBe(2);
    expect(daemon.abstentions).toBe(1);

    // The HTTP route surfaces exactly the same numbers.
    const server = createCortexHttpServer(engine, signer, {});
    servers.push(server);
    const response = await server.handle(new Request("http://127.0.0.1/health"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.gainEdges).toBe(1);
    expect(body.evidenceLinks).toBe(3);
    expect(body.subjectMentions).toBe(2);
    expect(typeof body.claimFacets).toBe("number");
    expect(body.claimFacets).toBe(2);
    expect(body.abstentions).toBe(1);
    expect(body.router).toEqual({ enabled: false, defaultTau: DEFAULT_ROUTER_TAU });
  });

  test("a fresh database reports zero counters instead of throwing", async () => {
    const { context } = setup();
    const health = healthBody(context);
    expect(health.gainEdges).toBe(0);
    expect(health.evidenceLinks).toBe(0);
    expect(health.subjectMentions).toBe(0);
    expect(health.claimFacets).toBe(0);
    expect(health.abstentions).toBe(0);
  });

  test("a daemon whose database predates claim_facets still answers /health", async () => {
    const { engine, context } = setup();
    // Simulates an older database: the additive counter must read as `0`.
    engine.db.exec("DROP TABLE claim_facets");
    const health = healthBody(context);
    expect(health.claimFacets).toBe(0);
    expect(Number.isInteger(health.claimFacets)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5: `cortex watch list` matches `GET /v1/watch` (Hermes CLI fallback)
// ---------------------------------------------------------------------------

const TEAM_SCOPE_ID = "scope:team";

/**
 * Two scopes, one watch each and five ordered deltas. The cursor test only has
 * meaning if the scopes carry *different* events, so no row is shared.
 */
function seedWatchState(dataDir: string): void {
  const ctx = openCliContext({ dataDir, env: {} });
  try {
    ctx.engine.createScope(
      { id: TEAM_SCOPE_ID, name: "Team", kind: "team" },
      ctx.identity,
    );
    ctx.engine.createWatch(
      { scopeId: DEFAULT_PRIVATE_SCOPE_ID, query: "release day" },
      ctx.identity,
    );
    ctx.engine.createWatch({ scopeId: TEAM_SCOPE_ID, query: "launch" }, ctx.identity);

    const insert = ctx.engine.db.prepare(
      `INSERT INTO watch_events
         (id, watch_id, scope_id, event_type, target_id, summary, seq, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const now = Date.now();
    const privateWatch = ctx.engine.listWatches(DEFAULT_PRIVATE_SCOPE_ID)[0]!;
    const teamWatch = ctx.engine.listWatches(TEAM_SCOPE_ID)[0]!;
    for (const [seq, summary] of [
      [1, "Friday is the release day"],
      [2, "Release moved to Monday"],
      [3, "Release stays Friday"],
    ] as const) {
      insert.run(
        `we:private:${seq}`,
        privateWatch.id,
        DEFAULT_PRIVATE_SCOPE_ID,
        "belief.created",
        `belief:private:${seq}`,
        summary,
        seq,
        now,
      );
    }
    for (const [seq, summary] of [
      [1, "Team launches in May"],
      [2, "Team launches in June"],
    ] as const) {
      insert.run(
        `we:team:${seq}`,
        teamWatch.id,
        TEAM_SCOPE_ID,
        "belief.created",
        `belief:team:${seq}`,
        summary,
        seq,
        now,
      );
    }
  } finally {
    ctx.close();
  }
}

describe("wave28 cortex watch CLI parity", () => {
  test("list honours --since-seq and --scope", async () => {
    const dir = tempDir();
    seedWatchState(dir);

    // No cursor, no scope: the private scope from seq 0, exactly like the GET.
    const all = parseJson(await cli(["watch", "list", "--json", "--dir", dir]));
    expect(all.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect((all.deltas as Json[]).map((delta) => delta.seq)).toEqual([1, 2, 3]);
    expect((all.watches as Json[]).map((watch) => watch.query)).toEqual(["release day"]);
    expect(all.next_seq).toBe(3);

    // A cursor must be applied instead of the previous hardcoded `0`.
    const tail = parseJson(
      await cli(["watch", "list", "--json", "--dir", dir, "--since-seq", "1"]),
    );
    expect((tail.deltas as Json[]).map((delta) => delta.seq)).toEqual([2, 3]);

    // A scope must be applied instead of the hardcoded default.
    const team = parseJson(
      await cli([
        "watch",
        "list",
        "--json",
        "--dir",
        dir,
        "--since-seq",
        "1",
        "--scope",
        TEAM_SCOPE_ID,
      ]),
    );
    expect(team.scope).toBe(TEAM_SCOPE_ID);
    expect(team.scopeId).toBe(TEAM_SCOPE_ID);
    expect((team.watches as Json[]).map((watch) => watch.query)).toEqual(["launch"]);
    expect((team.deltas as Json[]).map((delta) => delta.seq)).toEqual([2]);
  });

  test("list honours the --json stdin payload, with flags winning", async () => {
    const dir = tempDir();
    seedWatchState(dir);

    const fromStdin = parseJson(
      await cli(
        ["watch", "list", "--json", "--dir", dir],
        JSON.stringify({ scope: "team", since_seq: 1 }),
      ),
    );
    expect(fromStdin.scope).toBe(TEAM_SCOPE_ID);
    expect((fromStdin.deltas as Json[]).map((delta) => delta.seq)).toEqual([2]);

    // An explicit flag is authoritative, like every other payloadFromFlags command.
    const flagWins = parseJson(
      await cli(
        ["watch", "list", "--json", "--dir", dir, "--since-seq", "0"],
        JSON.stringify({ scope: "team", since_seq: 2 }),
      ),
    );
    expect((flagWins.deltas as Json[]).map((delta) => delta.seq)).toEqual([1, 2]);

    // Absent/invalid stdin values fall back to the private scope from seq 0.
    const fallback = parseJson(
      await cli(
        ["watch", "list", "--json", "--dir", dir],
        JSON.stringify({ since_seq: "not-a-number" }),
      ),
    );
    expect(fallback.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect((fallback.deltas as Json[]).map((delta) => delta.seq)).toEqual([1, 2, 3]);
  });

  test("the CLI body is byte-for-byte the GET /v1/watch body", async () => {
    const dir = tempDir();
    seedWatchState(dir);

    const ctx = openCliContext({ dataDir: dir, env: {} });
    engines.push(ctx.engine);
    const server = createCortexHttpServer(ctx.engine, ctx.identity, {});
    servers.push(server);
    // Bare `team` is the alias the Hermes client sends; both sides resolve it.
    const httpBody = (await (
      await server.handle(new Request("http://127.0.0.1/v1/watch?scope=team&since_seq=1"))
    ).json()) as Json;
    expect(httpBody.scope).toBe(TEAM_SCOPE_ID);

    const cliData = parseJson(
      await cli(
        ["watch", "list", "--json", "--dir", dir, "--since-seq", "1"],
        JSON.stringify({ scope: "team" }),
      ),
    );
    const cliBody = { ...cliData };
    delete cliBody.command;
    delete cliBody.action;
    expect(cliBody).toEqual(httpBody);
  });
});

// ---------------------------------------------------------------------------
// 6: zero new CORTEX_* env vars (I10 arch.env_budget stays strictly unchanged)
// ---------------------------------------------------------------------------

/**
 * Every `CORTEX_*` token the two Wave 28 CLI files carry today, pinned verbatim.
 * `CORTEX_VERSION` is the package version constant, not an env knob, and the
 * documentation stub `CORTEX_BUILDER_*` is dropped by the `_` suffix filter.
 */
const FROZEN_CLI_ENV: Record<string, string[]> = {
  "server.ts": [
    "CORTEX_API_KEY",
    "CORTEX_AUTO_ENRICH",
    "CORTEX_DATA_KEY",
    "CORTEX_EMBED_CONCURRENCY",
    "CORTEX_INGEST_CONCURRENCY",
    "CORTEX_INGEST_DIR",
    "CORTEX_INGEST_MODEL",
    "CORTEX_LLM_BASE_URL",
    "CORTEX_REQUIRE_API_KEY",
    "CORTEX_VERSION",
  ],
  "commands.ts": [
    "CORTEX_API_KEY",
    "CORTEX_BUILDER_API_KEY",
    "CORTEX_BUILDER_BASE_URL",
    "CORTEX_BUILDER_MODEL",
    "CORTEX_CURATOR_ID",
    "CORTEX_CURATOR_TOKEN",
    "CORTEX_DATA_DIR",
    "CORTEX_DB",
    "CORTEX_INGEST_DIR",
    "CORTEX_PRINCIPAL_ID",
    "CORTEX_PRINCIPAL_KIND",
    "CORTEX_RERANK",
    "CORTEX_SCOPE",
    "CORTEX_SHOWCASE_DIR",
    "CORTEX_VERSION",
  ],
};

describe("wave28 CLI env budget", () => {
  test("server.ts and commands.ts add zero new CORTEX_* variables", () => {
    const union = new Set<string>();
    for (const [file, expected] of Object.entries(FROZEN_CLI_ENV)) {
      const source = readFileSync(join(import.meta.dir, "..", "src", file), "utf8");
      const found = [...new Set(source.match(/\bCORTEX_[A-Z0-9_]+\b/g) ?? [])]
        .filter((name) => !name.endsWith("_"))
        .sort();
      // Adding one knob anywhere in these files trips this strict comparison.
      expect({ file, found }).toEqual({ file, found: [...expected].sort() });
      for (const name of found) union.add(name);
    }
    // The whole shipped budget (model-config.ts + these files) stays <= 24.
    expect(union.size).toBeLessThanOrEqual(24);
  });

  test("no Wave 28 knob leaks into the CLI wiring", () => {
    for (const file of Object.keys(FROZEN_CLI_ENV)) {
      const source = readFileSync(join(import.meta.dir, "..", "src", file), "utf8");
      for (const forbidden of [
        "CORTEX_ROUTER_TAU",
        "CORTEX_SEMANTIC_GAIN",
        "CORTEX_HEAVY_MODE",
        "CORTEX_CONFORMAL_ALPHA",
        "CORTEX_DECOMPOSER_MODEL",
        "CORTEX_DECOMPOSER_BASE_URL",
        "CORTEX_DECOMPOSER_API_KEY",
      ]) {
        expect(source.includes(forbidden)).toBe(false);
      }
    }
  });
});
