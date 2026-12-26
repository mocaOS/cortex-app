/**
 * Wave 59 (Spec 24 §§3.1, 6) — content-free retrieval stage telemetry and
 * loss-stage attribution.
 *
 * Contracts proven:
 *  - every recall stage snapshot is recorded in canonical order with salted
 *    SHA-256 ids, counts, score ranges, elapsed ms, token consumption, safe
 *    embedder/reranker modes and safe enum reason codes;
 *  - serialized trace JSON never leaks raw query/content/ids/modes;
 *  - unauthorized scopes never contribute ids, counts, scores, scope
 *    attribution or reason counts (no existence signals), including after
 *    `sanitizeStageTrace()` with a narrower authorization allowlist;
 *  - `classifyFirstLossStage()` deterministically names every loss stage
 *    (`candidate_miss`, `fusion_drop`, `rerank_drop`, `topk_cutoff`,
 *    `packing_clip`, `sufficiency_refusal`, `survived`) and picks the earliest
 *    loss independent of required-id input order;
 *  - recording + sanitizing + serializing one trace stays below 1 ms.
 */

import { describe, expect, test } from "bun:test";

import {
  EMBEDDER_MODES,
  LOSS_STAGES,
  RERANKER_MODES,
  STAGE_REASON_CODES,
  STAGE_TRACE_SCHEMA,
  StageTraceRecorder,
  TRACE_STAGES,
  classifyFirstLossStage,
  classifyStageLosses,
  normalizeEmbedderMode,
  normalizeRerankerMode,
  pseudonymizeEvidenceId,
  pseudonymizeScopeId,
  sanitizeStageTrace,
  type LossStage,
  type RetrievalStageTrace,
  type StageSnapshot,
  type StageTraceRecorderOptions,
  type TraceStage,
} from "../src/p59-stage-trace.ts";

const SALT = "p59-unit-salt";
const SCOPE_A = "scope:authorized-alpha";
const SCOPE_B = "scope:authorized-beta";
const FORBIDDEN_SCOPE = "scope:forbidden-hidden";
const RAW_QUERY = "Where is the SECRET_QUERY_TOKEN revocation exception?";
const SECRET_CONTENT = "SECRET_CONTENT_PAYLOAD legacy exporter emits seconds";
const SECRET_UNAUTHORIZED =
  "SECRET_UNAUTHORIZED_SCOPE_PAYLOAD forbidden evidence content";

function assertNoRawSecrets(serialized: string): void {
  for (const secret of [
    RAW_QUERY,
    "SECRET_QUERY_TOKEN",
    SECRET_CONTENT,
    "SECRET_CONTENT_PAYLOAD",
    SECRET_UNAUTHORIZED,
    "SECRET_UNAUTHORIZED_SCOPE_PAYLOAD",
    SCOPE_A,
    SCOPE_B,
    FORBIDDEN_SCOPE,
  ]) {
    expect(serialized).not.toContain(secret);
  }
}

function sampleItems(): Array<{
  id: string;
  scopeId: string;
  score: number;
  content: string;
  query: string;
}> {
  return [
    {
      id: "ev-alpha",
      scopeId: SCOPE_A,
      score: 0.9,
      content: SECRET_CONTENT,
      query: RAW_QUERY,
    },
    {
      id: "ev-beta",
      scopeId: SCOPE_B,
      score: 0.4,
      content: SECRET_CONTENT,
      query: RAW_QUERY,
    },
    {
      id: "ev-gamma",
      scopeId: SCOPE_A,
      score: 0.2,
      content: SECRET_CONTENT,
      query: RAW_QUERY,
    },
    {
      id: "ev-forbidden",
      scopeId: FORBIDDEN_SCOPE,
      score: 0.999,
      content: SECRET_UNAUTHORIZED,
      query: RAW_QUERY,
    },
  ];
}

function options(overrides: StageTraceRecorderOptions = {}): StageTraceRecorderOptions {
  return {
    salt: SALT,
    authorizedScopeIds: [SCOPE_A, SCOPE_B],
    query: RAW_QUERY,
    maxTokens: 2048,
    embedderMode: "deterministic",
    rerankerMode: "cpu",
    ...overrides,
  };
}

function recordSample(
  recorder: StageTraceRecorder,
  stageOrder: readonly TraceStage[],
  reverseItems = false,
): StageTraceRecorder {
  const items = reverseItems ? sampleItems().reverse() : sampleItems();
  for (const stage of stageOrder) {
    switch (stage) {
      case "candidate_lexical":
        recorder.recordStage(stage, {
          items,
          elapsedMs: 1.234,
          tokensUsed: 10,
          reasons: ["ranked_below_k"],
        });
        break;
      case "candidate_dense":
        recorder.recordStage(stage, {
          items: reverseItems
            ? [
                { id: "ev-beta", scopeId: SCOPE_B, score: 0.7 },
                { id: "ev-alpha", scopeId: SCOPE_A, score: 0.5 },
              ]
            : [
                { id: "ev-alpha", scopeId: SCOPE_A, score: 0.5 },
                { id: "ev-beta", scopeId: SCOPE_B, score: 0.7 },
              ],
          elapsedMs: 2.5,
          tokensUsed: 40,
          embedderMode: "deterministic",
        });
        break;
      case "candidate_graph":
        recorder.recordStage(stage, {
          items: [{ id: "ev-gamma", scopeId: SCOPE_A, score: 0.3 }],
          elapsedMs: 0.25,
          tokensUsed: 50,
        });
        break;
      case "fused":
        recorder.recordStage(stage, {
          items: [
            { id: "ev-alpha", scopeId: SCOPE_A, score: 0.1 },
            { id: "ev-beta", scopeId: SCOPE_B, score: 0.2 },
            { id: "ev-gamma", scopeId: SCOPE_A, score: 0.3 },
            { id: "ev-delta", scopeId: SCOPE_A, score: 0.4 },
          ],
          dropped: [
            {
              id: "ev-forbidden-drop",
              scopeId: FORBIDDEN_SCOPE,
              reason: "filtered_by_clock_or_scope",
              content: SECRET_UNAUTHORIZED,
            },
            {
              id: "ev-beta-drop",
              scopeId: SCOPE_A,
              reason: "filtered_by_clock_or_scope",
            },
          ],
          reasons: ["ranked_below_k", "not_retrieved"],
          scopes: {
            [SCOPE_A]: 2,
            [SCOPE_B]: 2,
            [FORBIDDEN_SCOPE]: 9,
          },
          elapsedMs: 0.1,
          tokensUsed: 60,
        });
        break;
      case "reranked":
        recorder.recordStage(stage, {
          items: [{ id: "ev-alpha", scopeId: SCOPE_A, score: 0.8 }],
          dropped: [{ id: "ev-gamma", scopeId: SCOPE_A, reason: "dropped_at_rerank" }],
          elapsedMs: 0.05,
          tokensUsed: 80,
          rerankerMode: "cpu",
        });
        break;
      case "selected_topk":
        recorder.recordStage(stage, {
          items: [{ id: "ev-alpha", scopeId: SCOPE_A, score: 0.8 }],
          elapsedMs: 0.05,
          tokensUsed: 100,
        });
        break;
      case "packed_serialized":
        recorder.recordStage(stage, {
          items: [{ id: "ev-alpha", scopeId: SCOPE_A, score: 0.8 }],
          dropped: [{ id: "ev-beta", scopeId: SCOPE_A, reason: "clipped_at_packing" }],
          elapsedMs: 0.05,
          tokensUsed: 120,
        });
        break;
      case "sufficiency_gate":
        recorder.recordStage(stage, {
          items: [{ id: "ev-alpha", scopeId: SCOPE_A, score: 0.8 }],
          elapsedMs: 0.05,
          tokensUsed: 120,
        });
        break;
    }
  }
  return recorder;
}

function buildTrace(
  stageIds: Partial<Record<TraceStage, string[]>>,
  overrides: StageTraceRecorderOptions = {},
): RetrievalStageTrace {
  const recorder = new StageTraceRecorder({
    salt: "p59-loss-salt",
    authorizedScopeIds: [SCOPE_A],
    ...overrides,
  });
  for (const stage of TRACE_STAGES) {
    const ids = stageIds[stage];
    if (ids === undefined) continue;
    recorder.recordStage(stage, {
      items: ids.map((id, index) => ({
        id,
        scopeId: SCOPE_A,
        score: 1 - index / 100,
      })),
    });
  }
  return recorder.toTrace();
}

function fullStages(overrides: Partial<Record<TraceStage, string[]>> = {}): Partial<Record<TraceStage, string[]>> {
  const out: Partial<Record<TraceStage, string[]>> = {};
  for (const stage of TRACE_STAGES) out[stage] = overrides[stage] ?? [];
  return out;
}

function snapshotOf(
  trace: RetrievalStageTrace,
  stage: TraceStage,
): StageSnapshot {
  const found = trace.stages.find((entry) => entry.stage === stage);
  expect(found).toBeDefined();
  return found!;
}

describe("p59 StageTraceRecorder", () => {
  test("records canonical ordered snapshots, ranges, modes, reasons and token budget", () => {
    const recorder = new StageTraceRecorder(options());
    recordSample(recorder, TRACE_STAGES);
    const trace = recorder.toTrace();
    const serialized = recorder.serialize();

    expect(trace.schema).toBe(STAGE_TRACE_SCHEMA);
    expect(trace.schema).toBe("cortex/retrieval-stage-trace@1");
    expect(trace.contentFree).toBe(true);
    expect(trace.salt).toMatch(/^[0-9a-f]{64}$/);
    expect(trace.traceId).toMatch(/^[0-9a-f]{64}$/);
    expect(trace.salt).not.toBe(SALT);
    expect(trace.stages.map((stage) => stage.stage)).toEqual([...TRACE_STAGES]);
    expect(trace.embedderMode).toBe("deterministic");
    expect(trace.rerankerMode).toBe("cpu");
    expect(trace.tokenBudget.maxTokens).toBe(2048);
    expect(trace.tokenBudget.consumedTokens).toBe(120);
    expect(trace.elapsedMs).toBe(
      Math.round(
        trace.stages.reduce((sum, stage) => sum + stage.elapsedMs, 0) * 100,
      ) / 100,
    );

    const lexical = snapshotOf(trace, "candidate_lexical");
    expect(lexical.count).toBe(3);
    expect(lexical.countBasis).toBe("ids");
    expect(lexical.ids).toHaveLength(3);
    expect(lexical.ids).toEqual([...lexical.ids].sort());
    for (const id of lexical.ids) expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(lexical.ids).toContain(pseudonymizeEvidenceId(trace.salt, "ev-alpha"));
    expect(lexical.ids).not.toContain(pseudonymizeEvidenceId(trace.salt, "ev-forbidden"));
    expect(lexical.scores).toEqual({ min: 0.2, median: 0.4, max: 0.9 });
    expect(lexical.elapsedMs).toBe(1.23);
    expect(lexical.tokensUsed).toBe(10);
    expect(lexical.embedderMode).toBe("deterministic");
    expect(lexical.rerankerMode).toBe("cpu");
    expect(lexical.reasons).toEqual(["ranked_below_k"]);
    expect(lexical.reasonCounts).toEqual({ ranked_below_k: 1 });
    expect(lexical.scopeCounts).toEqual(
      [
        { scopeHash: pseudonymizeScopeId(trace.salt, SCOPE_A), count: 2 },
        { scopeHash: pseudonymizeScopeId(trace.salt, SCOPE_B), count: 1 },
      ].sort((a, b) => (a.scopeHash < b.scopeHash ? -1 : 1)),
    );

    const fused = snapshotOf(trace, "fused");
    expect(fused.count).toBe(4);
    expect(fused.scores).toEqual({ min: 0.1, median: 0.25, max: 0.4 });
    expect(fused.reasons).toEqual([
      "not_retrieved",
      "ranked_below_k",
      "filtered_by_clock_or_scope",
    ]);
    expect(fused.reasonCounts).toEqual({
      not_retrieved: 1,
      ranked_below_k: 1,
      filtered_by_clock_or_scope: 1,
    });
    expect(fused.reasonCounts.filtered_by_clock_or_scope).toBe(1);
    expect(fused.scopeCounts).toEqual(
      [
        { scopeHash: pseudonymizeScopeId(trace.salt, SCOPE_A), count: 3 },
        { scopeHash: pseudonymizeScopeId(trace.salt, SCOPE_B), count: 1 },
      ].sort((a, b) => (a.scopeHash < b.scopeHash ? -1 : 1)),
    );
    expect(fused.scopeCounts.some((entry) =>
      entry.scopeHash === pseudonymizeScopeId(trace.salt, FORBIDDEN_SCOPE)
    )).toBe(false);
    expect(fused.reasons).toEqual(
      [...fused.reasons].sort(
        (a, b) => STAGE_REASON_CODES.indexOf(a) - STAGE_REASON_CODES.indexOf(b),
      ),
    );
    expect(snapshotOf(trace, "packed_serialized").reasons).toEqual(["clipped_at_packing"]);

    expect(trace.authorizedScopes).toEqual(
      [
        pseudonymizeScopeId(trace.salt, SCOPE_A),
        pseudonymizeScopeId(trace.salt, SCOPE_B),
      ].sort(),
    );
    expect(trace.queryHash).toBeDefined();
    expect(trace.queryHash).toMatch(/^[0-9a-f]{64}$/);

    assertNoRawSecrets(serialized);
    expect(serialized).not.toContain("ev-alpha");
    expect(serialized).not.toContain("scopeId");
    expect(serialized).not.toContain('"query"');
    expect(serialized).not.toContain('"content"');
    expect(serialized).toContain('"schema":"cortex/retrieval-stage-trace@1"');
    expect(JSON.parse(serialized)).toEqual(trace);
  });

  test("recording order and item order do not change serialized output", () => {
    const shuffledStages = [...TRACE_STAGES].reverse();
    const first = recordSample(new StageTraceRecorder(options()), TRACE_STAGES).serialize();
    const second = recordSample(
      new StageTraceRecorder(options()),
      shuffledStages,
      true,
    ).serialize();
    expect(second).toBe(first);
    expect(JSON.parse(second).stages.map((s: StageSnapshot) => s.stage)).toEqual([
      ...TRACE_STAGES,
    ]);
  });

  test("mode enums are safe and unknown raw values never leak", () => {
    expect(normalizeEmbedderMode("https://secret-model.example/v1?token=SECRET_URL")).toBe("remote");
    expect(normalizeEmbedderMode("mystery-provider-internal")).toBe("other");
    expect(normalizeRerankerMode("https://secret-reranker.example/SECRET_URL")).toBe("remote");
    expect(normalizeRerankerMode("mystery-reranker")).toBe("other");
    for (const mode of EMBEDDER_MODES) expect(EMBEDDER_MODES).toContain(mode);
    for (const mode of RERANKER_MODES) expect(RERANKER_MODES).toContain(mode);

    const recorder = new StageTraceRecorder({
      salt: SALT,
      authorizedScopeIds: [SCOPE_A],
      embedderMode: "https://secret-embedder.example/SECRET_URL",
      rerankerMode: "https://secret-reranker.example/SECRET_URL",
      query: RAW_QUERY,
    });
    recorder.recordStage("candidate_lexical", {
      items: [{ id: "ev-alpha", scopeId: SCOPE_A, score: 0.5 }],
      elapsedMs: 1,
    });
    const trace = recorder.toTrace();
    expect(trace.embedderMode).toBe("remote");
    expect(trace.rerankerMode).toBe("remote");
    const serialized = JSON.stringify(trace);
    expect(serialized).not.toContain("secret-embedder.example");
    expect(serialized).not.toContain("secret-reranker.example");
    expect(serialized).not.toContain("SECRET_URL");
  });

  test("withheld sufficiency gate clears present ids and records the safe reason", () => {
    const recorder = new StageTraceRecorder(options());
    recorder.recordStage("packed_serialized", {
      items: [{ id: "ev-alpha", scopeId: SCOPE_A, score: 0.8 }],
      tokensUsed: 100,
    });
    recorder.recordStage("sufficiency_gate", {
      items: [{ id: "ev-alpha", scopeId: SCOPE_A, score: 0.8 }],
      withheld: true,
      tokensUsed: 100,
    });
    const trace = recorder.toTrace();
    const gate = snapshotOf(trace, "sufficiency_gate");
    expect(gate.count).toBe(0);
    expect(gate.ids).toEqual([]);
    expect(gate.scores).toBeNull();
    expect(gate.reasons).toEqual(["withheld_by_sufficiency"]);
    expect(gate.reasonCounts).toEqual({ withheld_by_sufficiency: 1 });
  });

  test("aggregate counts are preserved and unauthorized scope counts are excluded", () => {
    const recorder = new StageTraceRecorder(options());
    recorder.recordStage("candidate_lexical", {
      count: 7,
      elapsedMs: 1,
    });
    recorder.recordStage("fused", {
      scopes: { [SCOPE_A]: 4, [FORBIDDEN_SCOPE]: 7 },
      elapsedMs: 2,
    });
    const trace = recorder.toTrace();
    const lexical = snapshotOf(trace, "candidate_lexical");
    expect(lexical.count).toBe(7);
    expect(lexical.countBasis).toBe("aggregate");
    expect(lexical.ids).toEqual([]);
    const fused = snapshotOf(trace, "fused");
    expect(fused.count).toBe(4);
    expect(fused.countBasis).toBe("aggregate");
    expect(fused.scopeCounts).toEqual([
      { scopeHash: pseudonymizeScopeId(trace.salt, SCOPE_A), count: 4 },
    ]);

    // Sanitizing an aggregate trace preserves its count without ids.
    const sanitized = sanitizeStageTrace(trace, { authorizedScopeIds: [SCOPE_A] });
    expect(snapshotOf(sanitized, "candidate_lexical").count).toBe(7);
    expect(snapshotOf(sanitized, "fused").count).toBe(4);
  });

  test("elapsed clock seam and pseudonym isolation across salts", () => {
    let now = 100;
    const timed = new StageTraceRecorder({
      salt: SALT,
      authorizedScopeIds: [SCOPE_A],
      now: () => now,
    });
    now = 112.345;
    timed.recordStage("candidate_lexical", {
      items: [{ id: "ev-alpha", scopeId: SCOPE_A }],
    });
    now = 120;
    timed.recordStage("fused", {
      items: [{ id: "ev-alpha", scopeId: SCOPE_A }],
    });
    const timedTrace = timed.toTrace();
    expect(snapshotOf(timedTrace, "candidate_lexical").elapsedMs).toBe(12.35);
    expect(snapshotOf(timedTrace, "fused").elapsedMs).toBe(7.66);

    const other = new StageTraceRecorder({
      salt: "different-salt",
      authorizedScopeIds: [SCOPE_A],
    });
    expect(timed.pseudonymize("ev-alpha")).toBe(
      pseudonymizeEvidenceId(timedTrace.salt, "ev-alpha"),
    );
    expect(other.pseudonymize("ev-alpha")).not.toBe(
      pseudonymizeEvidenceId(timedTrace.salt, "ev-alpha"),
    );
  });
});

describe("p59 sanitizeStageTrace privacy and scope safety", () => {
  test("strips raw text/query content and forbidden scope counts/existence signals", () => {
    const polluted = {
      schema: STAGE_TRACE_SCHEMA,
      traceId: `raw-trace-id-${RAW_QUERY}`,
      salt: "legacy-p59-salt",
      query: RAW_QUERY,
      content: SECRET_CONTENT,
      text: SECRET_CONTENT,
      scopeId: SCOPE_A,
      unauthorizedScopes: [FORBIDDEN_SCOPE],
      forbiddenScopes: { [FORBIDDEN_SCOPE]: 3 },
      forbiddenItemCount: 3,
      existenceSignal: true,
      embedderMode: "https://secret-embedder.example/v1?token=SECRET_URL",
      rerankerMode: "https://secret-reranker.example/SECRET_URL",
      tokenBudget: { maxTokens: 1000, consumedTokens: 20, forbiddenBudget: 9 },
      elapsedMs: 3.2556,
      extraTopLevel: "SECRET_EXTRA",
      stages: [
        {
          stage: "candidate_lexical",
          query: RAW_QUERY,
          content: SECRET_CONTENT,
          scopeId: FORBIDDEN_SCOPE,
          existenceSignal: true,
          forbiddenItemCount: 1,
          ids: [
            {
              id: "ev-allowed",
              scopeId: SCOPE_A,
              authorized: true,
              score: 0.8,
              content: SECRET_CONTENT,
              query: RAW_QUERY,
            },
            {
              id: "ev-forbidden",
              scopeId: FORBIDDEN_SCOPE,
              authorized: true,
              score: 0.99,
              content: SECRET_UNAUTHORIZED,
            },
          ],
          dropped: [
            {
              id: "ev-allowed-dropped",
              scopeId: SCOPE_A,
              reason: "filtered_by_clock_or_scope",
            },
            {
              id: "ev-forbidden-dropped",
              scopeId: FORBIDDEN_SCOPE,
              reason: "filtered_by_clock_or_scope",
            },
          ],
          scopes: { [SCOPE_A]: 1, [FORBIDDEN_SCOPE]: 5 },
          reasons: ["ranked_below_k"],
          elapsedMs: 1.239,
          tokensUsed: 12,
          extraStageKey: "SECRET_EXTRA_STAGE",
        },
        {
          stage: "fused",
          scopes: { [SCOPE_A]: 4, [FORBIDDEN_SCOPE]: 7 },
          count: 11,
          elapsedMs: 2,
          tokensUsed: 20,
        },
        {
          stage: "not_a_real_stage",
          query: RAW_QUERY,
          ids: ["ev-allowed"],
        },
      ],
    };
    const before = JSON.stringify(polluted);

    const sanitized = sanitizeStageTrace(polluted, {
      authorizedScopeIds: [SCOPE_A],
    });
    const serialized = JSON.stringify(sanitized);

    expect(JSON.stringify(polluted)).toBe(before);
    expect(sanitized.schema).toBe(STAGE_TRACE_SCHEMA);
    expect(sanitized.contentFree).toBe(true);
    expect(sanitized.salt).toMatch(/^[0-9a-f]{64}$/);
    expect(sanitized.salt).not.toBe("legacy-p59-salt");
    expect(sanitized.traceId).toMatch(/^[0-9a-f]{64}$/);
    expect(sanitized.embedderMode).toBe("remote");
    expect(sanitized.rerankerMode).toBe("remote");
    expect(sanitized.elapsedMs).toBe(3.26);
    expect(sanitized.tokenBudget).toEqual({ maxTokens: 1000, consumedTokens: 20 });
    expect(sanitized.queryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(sanitized.authorizedScopes).toEqual([
      pseudonymizeScopeId(sanitized.salt, SCOPE_A),
    ]);
    expect(sanitized.stages.map((stage) => stage.stage)).toEqual([
      "candidate_lexical",
      "fused",
    ]);

    const lexical = snapshotOf(sanitized, "candidate_lexical");
    expect(lexical.count).toBe(1);
    expect(lexical.ids).toEqual([
      pseudonymizeEvidenceId(sanitized.salt, "ev-allowed"),
    ]);
    expect(lexical.scores).toEqual({ min: 0.8, median: 0.8, max: 0.8 });
    expect(lexical.reasons).toEqual(["ranked_below_k", "filtered_by_clock_or_scope"]);
    expect(lexical.reasonCounts).toEqual({
      ranked_below_k: 1,
      filtered_by_clock_or_scope: 1,
    });
    expect(lexical.scopeCounts).toEqual([
      { scopeHash: pseudonymizeScopeId(sanitized.salt, SCOPE_A), count: 1 },
    ]);
    expect(lexical.itemScopes).toEqual({
      [pseudonymizeEvidenceId(sanitized.salt, "ev-allowed")]:
        pseudonymizeScopeId(sanitized.salt, SCOPE_A),
    });

    const fused = snapshotOf(sanitized, "fused");
    expect(fused.count).toBe(4);
    expect(fused.countBasis).toBe("aggregate");
    expect(fused.scopeCounts).toEqual([
      { scopeHash: pseudonymizeScopeId(sanitized.salt, SCOPE_A), count: 4 },
    ]);

    assertNoRawSecrets(serialized);
    for (const secret of [
      "secret-embedder.example",
      "secret-reranker.example",
      "SECRET_URL",
      "SECRET_EXTRA",
      "ev-allowed",
      "ev-forbidden",
      "legacy-p59-salt",
      "existenceSignal",
      "forbiddenItemCount",
      "unauthorizedScopes",
      "forbiddenBudget",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect(Object.keys(sanitized).sort()).toEqual(
      [
        "schema",
        "traceId",
        "salt",
        "contentFree",
        "embedderMode",
        "rerankerMode",
        "tokenBudget",
        "elapsedMs",
        "queryHash",
        "authorizedScopes",
        "stages",
      ].sort(),
    );
    const allowedStageKeys = new Set([
      "stage",
      "count",
      "countBasis",
      "ids",
      "scores",
      "elapsedMs",
      "tokensUsed",
      "embedderMode",
      "rerankerMode",
      "reasons",
      "reasonCounts",
      "scopeCounts",
      "itemScopes",
    ]);
    for (const stage of sanitized.stages) {
      for (const key of Object.keys(stage)) expect(allowedStageKeys.has(key)).toBe(true);
    }

    // Idempotent, and a serialized polluted trace sanitizes identically.
    expect(sanitizeStageTrace(sanitized, { authorizedScopeIds: [SCOPE_A] })).toEqual(
      sanitized,
    );
    expect(
      sanitizeStageTrace(JSON.stringify(polluted), { authorizedScopeIds: [SCOPE_A] }),
    ).toEqual(sanitized);
  });

  test("narrower authorization filters canonical scoped ids, counts and score ranges", () => {
    const recorder = new StageTraceRecorder({
      salt: "narrow-scope-salt",
      authorizedScopeIds: [SCOPE_A, SCOPE_B],
      query: RAW_QUERY,
    });
    recorder.recordStage("candidate_lexical", {
      items: [
        { id: "ev-a", scopeId: SCOPE_A, score: 0.9, content: SECRET_CONTENT },
        { id: "ev-b", scopeId: SCOPE_B, score: 0.4, content: SECRET_CONTENT },
      ],
      elapsedMs: 1,
    });
    recorder.recordStage("fused", {
      items: [
        { id: "ev-a", scopeId: SCOPE_A, score: 0.9 },
        { id: "ev-b", scopeId: SCOPE_B, score: 0.4 },
      ],
      elapsedMs: 1,
    });
    const trace = recorder.toTrace();
    const onlyA = sanitizeStageTrace(trace, { authorizedScopeIds: [SCOPE_A] });
    const serialized = JSON.stringify(onlyA);
    const hashA = pseudonymizeEvidenceId(trace.salt, "ev-a");
    const hashB = pseudonymizeEvidenceId(trace.salt, "ev-b");
    const scopeHashB = pseudonymizeScopeId(trace.salt, SCOPE_B);

    expect(serialized).not.toContain(hashB);
    expect(serialized).not.toContain(scopeHashB);
    assertNoRawSecrets(serialized);
    expect(onlyA.authorizedScopes).toEqual([
      pseudonymizeScopeId(trace.salt, SCOPE_A),
    ]);
    for (const stage of onlyA.stages) {
      expect(stage.ids).toEqual([hashA]);
      expect(stage.count).toBe(1);
      expect(stage.scores).toBeNull();
      expect(stage.scopeCounts).toEqual([
        { scopeHash: pseudonymizeScopeId(trace.salt, SCOPE_A), count: 1 },
      ]);
    }

    // No allowlist preserves the canonical scoped trace unchanged.
    expect(sanitizeStageTrace(trace)).toEqual(trace);
  });

  test("raw scoped items without authorization attestation fail closed", () => {
    const trace = sanitizeStageTrace({
      salt: "raw-fail-closed",
      stages: [
        {
          stage: "candidate_lexical",
          ids: [
            { id: "ev-unattested", scopeId: SCOPE_A, score: 0.5 },
            { id: "ev-attested", scopeId: SCOPE_A, authorized: true, score: 0.4 },
          ],
          count: 2,
        },
      ],
    });
    const stage = snapshotOf(trace, "candidate_lexical");
    expect(stage.ids).toEqual([
      pseudonymizeEvidenceId(trace.salt, "ev-attested"),
    ]);
    expect(stage.count).toBe(1);
    expect(stage.scores).toEqual({ min: 0.4, median: 0.4, max: 0.4 });
  });
});

describe("p59 classifyFirstLossStage loss attribution", () => {
  test("classifies every loss stage deterministically", () => {
    const req = "ev-required";
    const cases: Array<{
      loss: LossStage;
      stageIds: Partial<Record<TraceStage, string[]>>;
    }> = [
      {
        loss: "candidate_miss",
        stageIds: fullStages(),
      },
      {
        loss: "fusion_drop",
        stageIds: fullStages({
          candidate_lexical: [req],
          candidate_dense: [req],
          fused: ["ev-other"],
        }),
      },
      {
        loss: "rerank_drop",
        stageIds: fullStages({
          candidate_lexical: [req],
          fused: [req],
          reranked: ["ev-other"],
        }),
      },
      {
        loss: "topk_cutoff",
        stageIds: fullStages({
          candidate_lexical: [req],
          fused: [req],
          reranked: [req],
          selected_topk: ["ev-other"],
        }),
      },
      {
        loss: "packing_clip",
        stageIds: fullStages({
          candidate_lexical: [req],
          fused: [req],
          reranked: [req],
          selected_topk: [req],
          packed_serialized: ["ev-other"],
        }),
      },
      {
        loss: "sufficiency_refusal",
        stageIds: fullStages({
          candidate_lexical: [req],
          fused: [req],
          reranked: [req],
          selected_topk: [req],
          packed_serialized: [req],
          sufficiency_gate: [],
        }),
      },
      {
        loss: "survived",
        stageIds: fullStages({
          candidate_lexical: [req, "ev-other"],
          candidate_dense: [req],
          candidate_graph: [req],
          fused: [req, "ev-other"],
          reranked: [req],
          selected_topk: [req],
          packed_serialized: [req],
          sufficiency_gate: [req],
        }),
      },
    ];

    for (const entry of cases) {
      const trace = buildTrace(entry.stageIds);
      expect(classifyFirstLossStage(trace, [req])).toBe(entry.loss);
      expect(classifyFirstLossStage(trace, new Set([req]))).toBe(entry.loss);
      expect(classifyFirstLossStage(JSON.stringify(trace), [req])).toBe(entry.loss);
      const detail = classifyStageLosses(trace, [req]);
      expect(detail.lossStage).toBe(entry.loss);
      expect(LOSS_STAGES).toContain(detail.lossStage);
      if (entry.loss === "survived") {
        expect(detail.lostAtStage).toBeNull();
        expect(detail.lostIds).toEqual([]);
      } else {
        expect(detail.lostAtStage).not.toBeNull();
        expect(detail.lostIds).toEqual([
          pseudonymizeEvidenceId(trace.salt, req),
        ]);
      }
    }
  });

  test("dense or graph candidate presence prevents candidate_miss", () => {
    const req = "ev-required";
    for (const candidateStage of ["candidate_dense", "candidate_graph"] as const) {
      const stageIds = fullStages({
        fused: [req],
        reranked: [req],
        selected_topk: [req],
        packed_serialized: [req],
        sufficiency_gate: [req],
      });
      stageIds[candidateStage] = [req];
      const trace = buildTrace(stageIds);
      expect(classifyFirstLossStage(trace, [req])).toBe("survived");
    }
  });

  test("withheld sufficiency gate classifies as sufficiency_refusal", () => {
    const recorder = new StageTraceRecorder({
      salt: "p59-withheld-salt",
      authorizedScopeIds: [SCOPE_A],
    });
    for (const stage of [
      "candidate_lexical",
      "fused",
      "reranked",
      "selected_topk",
      "packed_serialized",
    ] as const) {
      recorder.recordStage(stage, {
        items: [{ id: "ev-required", scopeId: SCOPE_A, score: 0.8 }],
      });
    }
    recorder.recordStage("sufficiency_gate", {
      items: [{ id: "ev-required", scopeId: SCOPE_A, score: 0.8 }],
      withheld: true,
    });
    const trace = recorder.toTrace();
    expect(classifyFirstLossStage(trace, ["ev-required"])).toBe(
      "sufficiency_refusal",
    );
    const detail = classifyStageLosses(trace, ["ev-required"]);
    expect(detail.lostAtStage).toBe("sufficiency_gate");
    expect(detail.lostIds).toEqual([
      pseudonymizeEvidenceId(trace.salt, "ev-required"),
    ]);
  });

  test("multiple required ids resolve to the earliest loss independent of input order", () => {
    const survived = "ev-survived";
    const fusionLost = "ev-fusion-lost";
    const topkLost = "ev-topk-lost";
    const packLost = "ev-pack-lost";
    const trace = buildTrace(
      fullStages({
        candidate_lexical: [survived, fusionLost, topkLost, packLost],
        fused: [survived, topkLost, packLost],
        reranked: [survived, topkLost, packLost],
        selected_topk: [survived, packLost],
        packed_serialized: [survived],
        sufficiency_gate: [survived],
      }),
    );
    const orders = [
      [packLost, survived, fusionLost, topkLost],
      [topkLost, fusionLost, survived, packLost],
      [survived, topkLost, packLost, fusionLost],
    ];
    for (const order of orders) {
      expect(classifyFirstLossStage(trace, order)).toBe("fusion_drop");
    }
    expect(classifyFirstLossStage(trace, [...orders[0]!].reverse())).toBe("fusion_drop");

    const detail = classifyStageLosses(trace, [
      packLost,
      survived,
      fusionLost,
      topkLost,
    ]);
    expect(detail.lossStage).toBe("fusion_drop");
    expect(detail.lostAtStage).toBe("fused");
    expect(detail.lostIds).toEqual([
      pseudonymizeEvidenceId(trace.salt, fusionLost),
    ]);
    expect(detail.required).toEqual(
      [...detail.required].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    );
    const byRaw = new Map(
      [
        [survived, "survived"],
        [fusionLost, "fusion_drop"],
        [topkLost, "topk_cutoff"],
        [packLost, "packing_clip"],
      ] as const,
    );
    for (const [raw, expected] of byRaw) {
      const entry = detail.required.find(
        (candidate) =>
          candidate.id === pseudonymizeEvidenceId(trace.salt, raw),
      );
      expect(entry?.lossStage).toBe(expected);
    }
    expect(classifyStageLosses(trace, [packLost, survived, fusionLost, topkLost]))
      .toEqual(detail);
  });

  test("empty required set survives and already-pseudonymous ids are accepted", () => {
    const trace = buildTrace(
      fullStages({
        candidate_lexical: ["ev-required"],
        fused: ["ev-required"],
        reranked: ["ev-required"],
        selected_topk: ["ev-required"],
        packed_serialized: ["ev-required"],
        sufficiency_gate: ["ev-required"],
      }),
    );
    expect(classifyFirstLossStage(trace, [])).toBe("survived");
    expect(classifyFirstLossStage(trace, new Set<string>())).toBe("survived");
    expect(classifyStageLosses(trace, [])).toEqual({
      lossStage: "survived",
      lostAtStage: null,
      lostIds: [],
      required: [],
    });
    expect(
      classifyFirstLossStage(trace, [
        pseudonymizeEvidenceId(trace.salt, "ev-required"),
      ]),
    ).toBe("survived");
  });

  test("missing intermediate stages pass membership through", () => {
    const req = "ev-required";
    const trace = buildTrace({
      candidate_lexical: [req],
      fused: [req],
      packed_serialized: [req],
      sufficiency_gate: [req],
    });
    expect(classifyFirstLossStage(trace, [req])).toBe("survived");
  });
});

describe("p59 overhead", () => {
  test("record + sanitize + serialize stays under 1 ms per trace", () => {
    const ids = Array.from({ length: 8 }, (_, index) => `ev-perf-${index}`);
    const rawContent = "PERF_SECRET_CONTENT ".repeat(8);
    const build = (): string => {
      const recorder = new StageTraceRecorder({
        salt: SALT,
        authorizedScopeIds: [SCOPE_A, SCOPE_B],
        query: RAW_QUERY,
        maxTokens: 4096,
        embedderMode: "deterministic",
        rerankerMode: "cpu",
      });
      for (const stage of TRACE_STAGES) {
        recorder.recordStage(stage, {
          items: ids.map((id, index) => ({
            id,
            scopeId: index % 2 === 0 ? SCOPE_A : SCOPE_B,
            score: 1 - index / 10,
            content: rawContent,
            query: RAW_QUERY,
          })),
          elapsedMs: 2,
          tokensUsed: 64,
          reasons: stage === "sufficiency_gate" ? ["withheld_by_sufficiency"] : [],
        });
      }
      const trace = recorder.toTrace();
      const clean = sanitizeStageTrace(trace, {
        authorizedScopeIds: [SCOPE_A, SCOPE_B],
      });
      return JSON.stringify(clean);
    };

    for (let i = 0; i < 20; i += 1) build();
    const iterations = 100;
    const started = performance.now();
    for (let i = 0; i < iterations; i += 1) build();
    const perTraceMs = (performance.now() - started) / iterations;
    expect(perTraceMs).toBeLessThan(1);
    expect(build()).not.toContain("PERF_SECRET_CONTENT");
  });
});
