/**
 * Wave 28 hard invariant contracts (W28-0E) — red-first where the lever is
 * missing.
 *
 * These are the fail-closed contracts §5 of `WAVE28-SPEC.md` accepts a wave on.
 * Each absence assertion is paired with a positive control, so a test that
 * simply failed to write its fixture cannot pass by staying empty:
 *
 *  - **I3** signed `evidence.content` / `content_hash` / Ed25519 signature are
 *    byte-identical before and after auto-graph promotion, additive writes and
 *    `rebuildFromEvidence()`; a one-character DB mutation fails verification.
 *  - **I4** every Wave 28 table is scope-partitioned: rows written for scope A
 *    are invisible to a `scope_id = B` query, while A returns all of them.
 *  - **I4/forget** `forget({ evidenceId })` atomically scrubs *all five* Wave 28
 *    tables (mentions, gain edges, evidence links, claim facets, traversal
 *    traces) and keeps the rows that only ev2/ev3 support.
 *  - **I9** `recall()` twice is identical in ids, scores and order; the
 *    deterministic layer (entity order, mention order) survives
 *    `rebuildFromEvidence()` byte-identically and is reproducible from a
 *    fixed-seed fixture.
 *  - **I4/L4** the write path (`recordEvidence` + `promoteAutoGraph`) is
 *    zero-network: a throwing `globalThis.fetch` is never reached.
 *  - **I10** `arch.env_budget`: `packages/cli/src/model-config.ts` stays inside
 *    the 24-variable ceiling, introduces zero new `CORTEX_*` names and none of
 *    the forbidden Wave 28 knobs.
 *  - **I11** `poison.schema_bridge_isolation`: `semantic_gain_edges` and
 *    `evidence_links` carry `integrity` defaulting to `verified_internal`, so
 *    `untrusted_external` rows can be tagged and filtered away from
 *    community summaries and high-weight bridging.
 *
 * Deliberate design constraint (W28-0D runs in parallel and owns
 * `packages/core/src/enrichment-store.ts`): this file imports **no** new
 * TypeScript method from the enrichment store. It calls `ensureEnrichmentSchema`
 * (idempotent, pre-existing) and inspects/inserts the five Wave 28 tables
 * through `engine.db` SQL plus `CortexEngine`'s public API only, so the file
 * typechecks cleanly no matter how far W28-0D has got.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CortexEngine,
  ensureEnrichmentSchema,
  generateKeypair,
  sha256Hex,
  type DatabaseHandle,
  type EvidenceRecord,
  type PrincipalKeypair,
  type RecallResponse,
} from "../src/index.ts";

const NOW = 1_000;
const SCOPE_A = "scope:w28-a";
const SCOPE_B = "scope:w28-b";

/** The five additive Wave 28 tables, in the order the spec introduces them. */
const W28_TABLES = [
  "subject_mentions",
  "semantic_gain_edges",
  "evidence_links",
  "claim_facets",
  "traversal_traces",
] as const;
type W28Table = (typeof W28_TABLES)[number];

/** Tables that bridge evidence pairs and therefore expose a poisoning surface. */
const BRIDGE_TABLES = ["semantic_gain_edges", "evidence_links"] as const;

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

/** Fresh in-memory engine + registered human + one scope with a pinned id. */
function setup(scopeId: string): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair(`human:${scopeId}`, "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: scopeId, name: `${scopeId} name`, kind: "team" }, human);
  ensureEnrichmentSchema(engine.db);
  return { engine, human, scopeId: scope.id };
}

// ---------------------------------------------------------------------------
// SQL helpers — schema-shaped, not worker-shaped
// ---------------------------------------------------------------------------

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function tableExists(db: DatabaseHandle, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ name: string }>(table);
  return Boolean(row);
}

function columnsOf(db: DatabaseHandle, table: string): ColumnInfo[] {
  return db.prepare(`PRAGMA table_info(${table})`).all<ColumnInfo>();
}

function count(db: DatabaseHandle, sql: string, ...params: (string | number)[]): number {
  const row = db.prepare(sql).get<{ n: number }>(...params);
  return Number(row?.n ?? 0);
}

function countScoped(db: DatabaseHandle, table: W28Table, scopeId: string): number {
  return count(db, `SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ?`, scopeId);
}

/**
 * Fails (red-first) until W28-0D's additive DDL exists. `ensureEnrichmentSchema`
 * is idempotent, so calling it on every fixture is safe on an existing database.
 */
function requireW28Tables(db: DatabaseHandle): void {
  ensureEnrichmentSchema(db);
  const missing = W28_TABLES.filter((table) => !tableExists(db, table));
  expect(missing).toEqual([]);
  for (const table of W28_TABLES) {
    expect(columnsOf(db, table).length).toBeGreaterThan(0);
  }
}

/**
 * Inserts one row using only columns the live schema actually has. Columns the
 * caller does not supply are left to their DDL default; a `NOT NULL` column
 * without a default gets a deterministic placeholder so the fixture still
 * lands. `INSERT OR REPLACE` keeps re-seeding an identical fixture idempotent.
 */
function insertRow(
  db: DatabaseHandle,
  table: W28Table,
  values: Record<string, string | number | null>,
  tag: string,
): void {
  const columns = columnsOf(db, table);
  const names: string[] = [];
  const params: (string | number | null)[] = [];
  for (const column of columns) {
    if (Object.prototype.hasOwnProperty.call(values, column.name)) {
      names.push(column.name);
      params.push(values[column.name] ?? null);
      continue;
    }
    // `INTEGER PRIMARY KEY` aliases the rowid: let SQLite assign it.
    if (column.pk > 0 && /INT/i.test(column.type)) continue;
    if (column.notnull === 1 && column.dflt_value === null) {
      names.push(column.name);
      params.push(
        /INT|REAL|NUM|FLOA|DOUB/i.test(column.type)
          ? 0
          : `${table}.${column.name}:${tag}`,
      );
    }
  }
  db.prepare(
    `INSERT OR REPLACE INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
  ).run(...params);
}

/**
 * Counts rows of `table` in `scopeId` where any non-BLOB column mentions
 * `needle`. Used as "0 rows mentioning ev1 remain" without hard-coding which
 * column a worker chose to store the evidence id in.
 */
function rowsMentioning(
  db: DatabaseHandle,
  table: W28Table,
  scopeId: string,
  needle: string,
): number {
  const textColumns = columnsOf(db, table)
    .filter((column) => !/BLOB/i.test(column.type))
    .map((column) => column.name);
  if (textColumns.length === 0) return countScoped(db, table, scopeId);
  const where = textColumns.map((column) => `${column} LIKE ?`).join(" OR ");
  const params = textColumns.map(() => `%${needle}%`);
  return count(
    db,
    `SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ? AND (${where})`,
    scopeId,
    ...params,
  );
}

/** Flips exactly one character of a hex digest. */
function flipOneChar(value: string): string {
  const head = value.slice(0, -1);
  const last = value.slice(-1) === "0" ? "1" : "0";
  return `${head}${last}`;
}

// ---------------------------------------------------------------------------
// I3 — numeric contract
// ---------------------------------------------------------------------------

describe("Wave 28 I3: evidence immutability", () => {
  test("content, contentHash and signature survive promotion, additive writes and rebuildFromEvidence", async () => {
    const { engine, human, scopeId } = setup(SCOPE_A);
    const content = "Signed immutable payload AURORA-KEEP-42: no enrichment pass may rewrite it.";
    const recorded = await engine.recordEvidence(
      { scopeId, evidenceId: "ev-signed", content, cryptoShred: false },
      human,
    );

    const before = engine.getEvidence(recorded.id) as EvidenceRecord;
    expect(before.content).toBe(content);
    expect(before.contentHash).toBe(sha256Hex(content));
    expect(before.signature.length).toBeGreaterThan(0);
    expect(engine.verifyAuditChain().ok).toBe(true);
    const rawBefore = engine.db
      .prepare("SELECT content, content_hash, signature FROM evidence WHERE id = ?")
      .get<{ content: string; content_hash: string; signature: string }>(recorded.id);
    expect(rawBefore).toBeDefined();

    // 1. promote the auto graph (entities/relations/auto links).
    engine.promoteAutoGraph(scopeId, { minCooccurrence: 1 });
    // 2. write additive enrichment metadata beside the immutable record.
    engine.db
      .prepare(
        `INSERT OR REPLACE INTO enrichment_state
         (evidence_id, scope_id, content_hash, model_id, entities_extracted, relations_extracted, beliefs_extracted, enriched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(recorded.id, scopeId, before.contentHash, "anthropic/claude-wave28-invariants", 2, 1, 0, NOW);
    engine.db
      .prepare(
        `INSERT OR REPLACE INTO evidence_context
         (evidence_id, scope_id, context_text, model_id, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(recorded.id, scopeId, `contextual header: ${content}`, "anthropic/claude-wave28-invariants", NOW);

    // 3. rebuild every derived index from evidence.
    const rebuild = await engine.rebuildFromEvidence(scopeId, human);
    expect(rebuild.evidenceIndexed).toBe(1);

    const after = engine.getEvidence(recorded.id) as EvidenceRecord;
    expect(after.content).toBe(before.content);
    expect(after.contentHash).toBe(before.contentHash);
    expect(after.signature).toBe(before.signature);
    // The hash still recomputes from the stored bytes.
    expect(after.contentHash).toBe(sha256Hex(after.content ?? ""));
    const rawAfter = engine.db
      .prepare("SELECT content, content_hash, signature FROM evidence WHERE id = ?")
      .get<{ content: string; content_hash: string; signature: string }>(recorded.id);
    expect(rawAfter).toEqual(rawBefore);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("positive control: one mutated content byte breaks contentHash recomputability", async () => {
    const { engine, human, scopeId } = setup(SCOPE_A);
    const content = "Signed immutable payload AURORA-KEEP-42 touched by nobody.";
    const recorded = await engine.recordEvidence(
      { scopeId, evidenceId: "ev-mutable", content, cryptoShred: false },
      human,
    );
    const before = engine.getEvidence(recorded.id) as EvidenceRecord;
    expect(engine.verifyAuditChain().ok).toBe(true);

    engine.db
      .prepare("UPDATE evidence SET content = ? WHERE id = ?")
      .run((before.content ?? "").replace("AURORA", "BURORA"), recorded.id);

    const row = engine.db
      .prepare("SELECT content, content_hash FROM evidence WHERE id = ?")
      .get<{ content: string; content_hash: string }>(recorded.id);
    expect(row?.content).not.toBe(before.content);
    // The stored hash no longer recomputes from the stored content: the record
    // was rewritten in place, which I3 forbids.
    expect(sha256Hex(row?.content ?? "")).not.toBe(row?.content_hash);
  });

  test("positive control: one mutated content_hash byte invalidates the Ed25519 signature", async () => {
    const { engine, human, scopeId } = setup(SCOPE_A);
    const recorded = await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-tampered",
        content: "Signed immutable payload AURORA-KEEP-42 signed over its hash.",
        cryptoShred: false,
      },
      human,
    );
    expect(engine.verifyAuditChain().ok).toBe(true);

    const row = engine.db
      .prepare("SELECT content_hash FROM evidence WHERE id = ?")
      .get<{ content_hash: string }>(recorded.id);
    expect(row).toBeDefined();
    engine.db
      .prepare("UPDATE evidence SET content_hash = ? WHERE id = ?")
      .run(flipOneChar(row?.content_hash ?? ""), recorded.id);

    const verify = engine.verifyAuditChain();
    expect(verify.ok).toBe(false);
    expect(verify.failures.join("\n")).toContain(`${recorded.id}: signature invalid`);
  });
});

// ---------------------------------------------------------------------------
// I4 — strict scope isolation on all five Wave 28 tables
// ---------------------------------------------------------------------------

describe("Wave 28 I4: cross-scope isolation", () => {
  test("all five tables exist and scope A rows are invisible to a scope B query", async () => {
    const engine = new CortexEngine({ now: () => NOW });
    const human = generateKeypair("human:w28-isolation", "human");
    engine.registerPrincipal(human);
    const scopeA = engine.createScope({ id: SCOPE_A, name: "w28 isolation a", kind: "team" }, human);
    const scopeB = engine.createScope({ id: SCOPE_B, name: "w28 isolation b", kind: "team" }, human);

    // Red-first until W28-0D lands the additive DDL; also asserts the five
    // tables are visible in `sqlite_master` (the `tableExists` probe).
    requireW28Tables(engine.db);
    // Idempotence: running the schema pass again must not lose or duplicate rows.
    const beforeReschema = W28_TABLES.map((table) => countScoped(engine.db, table, scopeA.id));
    requireW28Tables(engine.db);
    expect(W28_TABLES.map((table) => countScoped(engine.db, table, scopeA.id))).toEqual(
      beforeReschema,
    );

    const evA = await engine.recordEvidence(
      { scopeId: scopeA.id, evidenceId: "evA", content: "scope alpha isolation payload", cryptoShred: false },
      human,
    );
    const evB = await engine.recordEvidence(
      { scopeId: scopeB.id, evidenceId: "evB", content: "scope beta isolation payload", cryptoShred: false },
      human,
    );
    expect(evA.scopeId).toBe(scopeA.id);
    expect(evB.scopeId).toBe(scopeB.id);

    // Tiers A/B/C compile deterministic `subject_mentions` on `recordEvidence()`
    // (L1), so whatever the write path already derived is part of the expected
    // count; the fixture below is an exact delta on top of it.
    const autoMentionsA = countScoped(engine.db, "subject_mentions", scopeA.id);
    const autoMentionsB = countScoped(engine.db, "subject_mentions", scopeB.id);
    const expectedA: Record<W28Table, number> = {
      subject_mentions: autoMentionsA + 2,
      semantic_gain_edges: 2,
      evidence_links: 2,
      claim_facets: 2,
      traversal_traces: 2,
    };
    const expectedB: Record<W28Table, number> = {
      subject_mentions: autoMentionsB,
      semantic_gain_edges: 0,
      evidence_links: 0,
      claim_facets: 0,
      traversal_traces: 0,
    };

    // Two rows per table, all scoped to A and differing only in `scope_id`
    // from the fixture the B query looks for.
    for (const index of [0, 1] as const) {
      const tag = `scope-a-${index}`;
      insertRow(
        engine.db,
        "subject_mentions",
        {
          id: `mention-a-${index}`,
          scope_id: scopeA.id,
          evidence_id: evA.id,
          sentence_index: index,
          start_offset: index,
          end_offset: index + 5,
          entity_id: `entity-a-${index}`,
          surface: "Alpha",
          normalized_surface: "alpha",
          mention_class: index === 0 ? "primary" : "explicit",
          sentence_text: `scope alpha sentence ${index}`,
          created_at: NOW,
        },
        tag,
      );
      insertRow(
        engine.db,
        "semantic_gain_edges",
        {
          scope_id: scopeA.id,
          src_evidence_id: evA.id,
          dst_evidence_id: `${evB.id}-${index}`,
          gain: 0.6,
          label_forward: "Significant",
          label_backward: "Minor",
          model_id: "anthropic/claude-wave28-invariants",
          src_content_hash: evA.contentHash,
          dst_content_hash: evB.contentHash,
          created_at: NOW,
        },
        tag,
      );
      insertRow(
        engine.db,
        "evidence_links",
        {
          id: `link-a-${index}`,
          scope_id: scopeA.id,
          src_evidence_id: evA.id,
          dst_evidence_id: `${evB.id}-${index}`,
          kind: index === 0 ? "endpoint_alignment" : "relation_grounded",
          confidence: 0.5,
          created_at: NOW,
        },
        tag,
      );
      insertRow(
        engine.db,
        "claim_facets",
        {
          id: `facet-a-${index}`,
          scope_id: scopeA.id,
          evidence_id: evA.id,
          subject_entity_id: `entity-a-${index}`,
          claim_key: `entity-a-${index}#attribute`,
          attribute: `attribute-${index}`,
          content_hash: evA.contentHash,
          created_at: NOW,
        },
        tag,
      );
      insertRow(
        engine.db,
        "traversal_traces",
        {
          id: `trace-a-${index}`,
          scope_id: scopeA.id,
          query_hash: `query-a-${index}`,
          confidence: 0.4,
          tau: 0.55,
          policy_json: "{}",
          reason_codes_json: "[]",
          evidence_ids_json: JSON.stringify([evA.id]),
          created_at: NOW,
        },
        tag,
      );
    }

    for (const table of W28_TABLES) {
      // Positive control: the fixture really landed in scope A.
      expect({ table, scoped: countScoped(engine.db, table, scopeA.id) }).toEqual({
        table,
        scoped: expectedA[table],
      });
      // Absence: a scope-B filter never sees a scope-A row (it sees only the
      // mentions its own evidence compiled).
      expect({ table, foreign: countScoped(engine.db, table, scopeB.id) }).toEqual({
        table,
        foreign: expectedB[table],
      });
    }

    // The rows exist (ids are unique), they are simply scope-filtered away.
    const fixtureRows: ReadonlyArray<{ table: W28Table; id: string }> = [
      { table: "subject_mentions", id: "mention-a-0" },
      { table: "subject_mentions", id: "mention-a-1" },
      { table: "evidence_links", id: "link-a-0" },
      { table: "evidence_links", id: "link-a-1" },
      { table: "claim_facets", id: "facet-a-0" },
      { table: "claim_facets", id: "facet-a-1" },
      { table: "traversal_traces", id: "trace-a-0" },
      { table: "traversal_traces", id: "trace-a-1" },
    ];
    for (const row of fixtureRows) {
      expect({
        ...row,
        scope: "a",
        n: count(
          engine.db,
          `SELECT COUNT(*) AS n FROM ${row.table} WHERE scope_id = ? AND id = ?`,
          scopeA.id,
          row.id,
        ),
      }).toEqual({ ...row, scope: "a", n: 1 });
      expect({
        ...row,
        scope: "b",
        n: count(
          engine.db,
          `SELECT COUNT(*) AS n FROM ${row.table} WHERE scope_id = ? AND id = ?`,
          scopeB.id,
          row.id,
        ),
      }).toEqual({ ...row, scope: "b", n: 0 });
    }
  });
});

// ---------------------------------------------------------------------------
// I4/forget — atomic scrub across all five Wave 28 tables
// ---------------------------------------------------------------------------

describe("Wave 28 forget(): atomic scrub across the proposition layer", () => {
  test("retracting ev1 scrubs every Wave 28 row touching it and keeps ev2/ev3 rows", async () => {
    const { engine, human, scopeId } = setup(SCOPE_A);
    requireW28Tables(engine.db);

    const ev1 = await engine.recordEvidence(
      { scopeId, evidenceId: "ev1", content: "Retracted alpha document.", cryptoShred: false },
      human,
    );
    const ev2 = await engine.recordEvidence(
      { scopeId, evidenceId: "ev2", content: "Surviving beta document.", cryptoShred: false },
      human,
    );
    const ev3 = await engine.recordEvidence(
      { scopeId, evidenceId: "ev3", content: "Surviving gamma document.", cryptoShred: false },
      human,
    );

    // Tiers A/B/C compile deterministic `subject_mentions` on `recordEvidence()`
    // (L1). These three passages are deliberately non-entity wording and compile
    // none today, but the expectation is written as an exact delta so a wording
    // or compile change never turns the fixture into a silent miscount.
    const autoMentions = {
      ev1: rowsMentioning(engine.db, "subject_mentions", scopeId, ev1.id),
      ev2: rowsMentioning(engine.db, "subject_mentions", scopeId, ev2.id),
      ev3: rowsMentioning(engine.db, "subject_mentions", scopeId, ev3.id),
    };

    // subject_mentions: ev1 x2, ev2 x1, ev3 x1.
    for (const [index, evidenceId, entityId, mentionClass] of [
      [0, ev1.id, "entity-alpha", "primary"],
      [1, ev1.id, "entity-beta", "incidental"],
      [0, ev2.id, "entity-beta", "explicit"],
      [0, ev3.id, "entity-gamma", "explicit"],
    ] as const) {
      insertRow(
        engine.db,
        "subject_mentions",
        {
          id: `mention-${evidenceId}-${index}`,
          scope_id: scopeId,
          evidence_id: evidenceId,
          sentence_index: index,
          start_offset: index,
          end_offset: index + 4,
          entity_id: entityId,
          surface: entityId,
          normalized_surface: entityId,
          mention_class: mentionClass,
          sentence_text: `sentence for ${evidenceId}`,
          created_at: NOW,
        },
        `forget-${evidenceId}-${index}`,
      );
    }

    // semantic_gain_edges: one edge touching ev1, one edge solely ev2..ev3.
    insertRow(
      engine.db,
      "semantic_gain_edges",
      {
        scope_id: scopeId,
        src_evidence_id: ev1.id,
        dst_evidence_id: ev2.id,
        gain: 0.6,
        label_forward: "Significant",
        label_backward: "Minor",
        model_id: "anthropic/claude-wave28-invariants",
        src_content_hash: ev1.contentHash,
        dst_content_hash: ev2.contentHash,
        created_at: NOW,
      },
      "forget-ev1-ev2",
    );
    insertRow(
      engine.db,
      "semantic_gain_edges",
      {
        scope_id: scopeId,
        src_evidence_id: ev2.id,
        dst_evidence_id: ev3.id,
        gain: 0.25,
        label_forward: "Minor",
        label_backward: "Minor",
        model_id: "anthropic/claude-wave28-invariants",
        src_content_hash: ev2.contentHash,
        dst_content_hash: ev3.contentHash,
        created_at: NOW,
      },
      "forget-ev2-ev3",
    );

    // evidence_links: same shape — one endpoint hits ev1, one is ev2..ev3 only.
    insertRow(
      engine.db,
      "evidence_links",
      {
        id: "link-ev1-ev3",
        scope_id: scopeId,
        src_evidence_id: ev1.id,
        dst_evidence_id: ev3.id,
        kind: "endpoint_alignment",
        confidence: 0.5,
        created_at: NOW,
      },
      "forget-ev1-ev3",
    );
    insertRow(
      engine.db,
      "evidence_links",
      {
        id: "link-ev2-ev3",
        scope_id: scopeId,
        src_evidence_id: ev2.id,
        dst_evidence_id: ev3.id,
        kind: "relation_grounded",
        confidence: 0.7,
        created_at: NOW,
      },
      "forget-ev2-ev3",
    );

    // claim_facets: one facet per evidence.
    for (const [evidenceId, suffix] of [
      [ev1.id, "alpha"],
      [ev2.id, "beta"],
    ] as const) {
      insertRow(
        engine.db,
        "claim_facets",
        {
          id: `facet-${suffix}`,
          scope_id: scopeId,
          evidence_id: evidenceId,
          subject_entity_id: `entity-${suffix}`,
          claim_key: `entity-${suffix}#attribute`,
          attribute: "attribute",
          content_hash: evidenceId === ev1.id ? ev1.contentHash : ev2.contentHash,
          created_at: NOW,
        },
        `forget-${suffix}`,
      );
    }

    // traversal_traces: one trace touched ev1, one never did.
    insertRow(
      engine.db,
      "traversal_traces",
      {
        id: "trace-touches-ev1",
        scope_id: scopeId,
        query_hash: "query-touches-ev1",
        confidence: 0.35,
        tau: 0.55,
        policy_json: "{}",
        reason_codes_json: "[]",
        evidence_ids_json: JSON.stringify([ev1.id, ev2.id]),
        created_at: NOW,
      },
      "forget-trace-1",
    );
    insertRow(
      engine.db,
      "traversal_traces",
      {
        id: "trace-survives",
        scope_id: scopeId,
        query_hash: "query-survives",
        confidence: 0.6,
        tau: 0.55,
        policy_json: "{}",
        reason_codes_json: "[]",
        evidence_ids_json: JSON.stringify([ev2.id, ev3.id]),
        created_at: NOW,
      },
      "forget-trace-2",
    );

    // Positive controls BEFORE forget: the fixture is really there.
    const subjectMentionTotal =
      4 + autoMentions.ev1 + autoMentions.ev2 + autoMentions.ev3;
    expect(rowsMentioning(engine.db, "subject_mentions", scopeId, ev1.id)).toBe(
      2 + autoMentions.ev1,
    );
    expect(rowsMentioning(engine.db, "subject_mentions", scopeId, ev2.id)).toBe(
      1 + autoMentions.ev2,
    );
    expect(rowsMentioning(engine.db, "subject_mentions", scopeId, ev3.id)).toBe(
      1 + autoMentions.ev3,
    );
    expect(rowsMentioning(engine.db, "semantic_gain_edges", scopeId, ev1.id)).toBe(1);
    expect(rowsMentioning(engine.db, "semantic_gain_edges", scopeId, ev3.id)).toBe(1);
    expect(rowsMentioning(engine.db, "evidence_links", scopeId, ev1.id)).toBe(1);
    expect(rowsMentioning(engine.db, "claim_facets", scopeId, ev1.id)).toBe(1);
    expect(rowsMentioning(engine.db, "traversal_traces", scopeId, ev1.id)).toBe(1);
    for (const table of W28_TABLES) {
      expect({ table, total: rowsMentioning(engine.db, table, scopeId, "ev") }).toEqual({
        table,
        total: table === "subject_mentions" ? subjectMentionTotal : 2,
      });
    }

    // ---- act: one retraction ----
    const result = engine.forget({ scopeId, evidenceId: ev1.id, reason: "retracted" }, human);
    expect(result.retractedEvidenceIds).toEqual([ev1.id]);
    expect(engine.verifyAuditChain().ok).toBe(true);

    // Absence: no row in any of the five tables still mentions ev1 — including
    // any mention the write path compiled for it.
    for (const table of W28_TABLES) {
      expect({ table, residual: rowsMentioning(engine.db, table, scopeId, ev1.id) }).toEqual({
        table,
        residual: 0,
      });
    }

    // Positive controls: every row supported only by ev2/ev3 survives intact.
    expect(rowsMentioning(engine.db, "subject_mentions", scopeId, ev2.id)).toBe(
      1 + autoMentions.ev2,
    );
    expect(rowsMentioning(engine.db, "subject_mentions", scopeId, ev3.id)).toBe(
      1 + autoMentions.ev3,
    );
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM semantic_gain_edges WHERE scope_id = ? AND src_evidence_id = ? AND dst_evidence_id = ?",
        scopeId,
        ev2.id,
        ev3.id,
      ),
    ).toBe(1);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM evidence_links WHERE scope_id = ? AND src_evidence_id = ? AND dst_evidence_id = ?",
        scopeId,
        ev2.id,
        ev3.id,
      ),
    ).toBe(1);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM claim_facets WHERE scope_id = ? AND evidence_id = ?", scopeId, ev2.id),
    ).toBe(1);
    const survivingTraces = engine.db
      .prepare("SELECT id, evidence_ids_json FROM traversal_traces WHERE scope_id = ? ORDER BY id")
      .all<{ id: string; evidence_ids_json: string }>(scopeId)
      .map((row) => ({ id: row.id, evidenceIds: JSON.parse(row.evidence_ids_json) as string[] }));
    // The trace that touched ev1 is deleted whole; the ev2..ev3 trace survives.
    expect(survivingTraces).toEqual([{ id: "trace-survives", evidenceIds: [ev2.id, ev3.id] }]);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM semantic_gain_edges WHERE scope_id = ?", scopeId),
    ).toBe(1);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM evidence_links WHERE scope_id = ?", scopeId)).toBe(1);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM claim_facets WHERE scope_id = ?", scopeId)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// I9 — determinism
// ---------------------------------------------------------------------------

function recallShape(response: RecallResponse): Record<string, unknown> {
  return {
    status: response.status,
    items: response.items.map((item) => ({
      id: item.id,
      type: item.type,
      score: item.score,
      contentHash: item.contentHash,
    })),
    fencedContext: response.fencedContext,
  };
}

async function seedRecallCorpus(fixture: Fixture): Promise<void> {
  // Proper-noun spans so `extractAutoEntities` yields promotable entities; the
  // recall queries below stay ordinary words.
  const documents = [
    "Aurora Reactor document about tidal turbines in the North Sea.",
    "Delta Grid document about grid storage and Aurora Reactor output.",
    "Aurora Reactor maintenance document about tidal turbine blades.",
    "Juliet Harbour document about coastal surveys of the North Sea.",
  ];
  for (const [index, content] of documents.entries()) {
    await fixture.engine.recordEvidence(
      { scopeId: fixture.scopeId, evidenceId: `doc-${index}`, content, cryptoShred: false },
      fixture.human,
    );
  }
}

function entitySnapshot(engine: CortexEngine, scopeId: string): Array<Record<string, unknown>> {
  return engine.db
    .prepare(
      `SELECT id, name, normalized_name, kind
       FROM entities WHERE scope_id = ?
       ORDER BY normalized_name ASC, id ASC`,
    )
    .all<{ id: string; name: string; normalized_name: string; kind: string | null }>(scopeId)
    .map((row) => ({ ...row }));
}

function mentionSnapshot(engine: CortexEngine, scopeId: string): Array<Record<string, unknown>> {
  return engine.db
    .prepare(
      `SELECT id, evidence_id, sentence_index, start_offset, end_offset, entity_id, mention_class
       FROM subject_mentions WHERE scope_id = ?
       ORDER BY evidence_id ASC, sentence_index ASC, start_offset ASC, end_offset ASC, entity_id ASC`,
    )
    .all<Record<string, unknown>>(scopeId)
    .map((row) => ({ ...row }));
}

interface MentionSeed {
  evidenceId: string;
  sentenceIndex: number;
  start: number;
  end: number;
  entityId: string;
  mentionClass: "primary" | "explicit" | "incidental";
  surface: string;
}

/**
 * Deterministic mention ids: identical input always yields identical rows.
 * The scope is *not* part of the derivation, so the same fixed-seed fixture
 * reproduces the same ids (and therefore the same order) in any scope.
 */
function mentionId(seed: MentionSeed): string {
  const key = [
    seed.evidenceId,
    seed.sentenceIndex,
    seed.start,
    seed.end,
    seed.entityId,
    seed.mentionClass,
  ].join("|");
  return `mention_${sha256Hex(key).slice(0, 20)}`;
}

function seedMentions(engine: CortexEngine, scopeId: string, seeds: MentionSeed[]): void {
  for (const seed of seeds) {
    insertRow(
      engine.db,
      "subject_mentions",
      {
        id: mentionId(seed),
        scope_id: scopeId,
        evidence_id: seed.evidenceId,
        sentence_index: seed.sentenceIndex,
        start_offset: seed.start,
        end_offset: seed.end,
        entity_id: seed.entityId,
        surface: seed.surface,
        normalized_surface: seed.surface.toLowerCase(),
        mention_class: seed.mentionClass,
        sentence_text: `sentence ${seed.sentenceIndex} of ${seed.evidenceId}`,
        created_at: NOW,
      },
      mentionId(seed),
    );
  }
}

const MENTION_FIXTURE: MentionSeed[] = [
  { evidenceId: "mention-ev-1", sentenceIndex: 0, start: 0, end: 5, entityId: "entity-alpha", mentionClass: "primary", surface: "Alpha" },
  { evidenceId: "mention-ev-1", sentenceIndex: 1, start: 3, end: 9, entityId: "entity-alpha", mentionClass: "incidental", surface: "alpha" },
  { evidenceId: "mention-ev-2", sentenceIndex: 0, start: 0, end: 4, entityId: "entity-beta", mentionClass: "explicit", surface: "Beta" },
];

describe("Wave 28 I9: determinism", () => {
  test("identical recall() twice returns identical ids, scores and order", async () => {
    const fixture = setup(SCOPE_A);
    await seedRecallCorpus(fixture);

    const first = await fixture.engine.recall({ scopeId: fixture.scopeId, query: "document turbine", k: 4 });
    const second = await fixture.engine.recall({ scopeId: fixture.scopeId, query: "document turbine", k: 4 });
    expect(recallShape(second)).toEqual(recallShape(first));
    expect(first.items.length).toBeGreaterThan(0);
    // Fused order is score-descending with an id tie-break: no drift in ordering.
    for (let index = 1; index < first.items.length; index += 1) {
      const previous = first.items[index - 1];
      const current = first.items[index];
      expect(previous!.score).toBeGreaterThanOrEqual(current!.score);
    }
    expect(first.items.map((item) => item.id)).toEqual(second.items.map((item) => item.id));
  });

  test("rebuildFromEvidence preserves the deterministic entity and mention layer byte-identically", async () => {
    const fixture = setup(SCOPE_A);
    requireW28Tables(fixture.engine.db);
    await seedRecallCorpus(fixture);
    // Tiers A/B/C compile deterministic `subject_mentions` on `recordEvidence()`
    // (L1), so the fixed-seed fixture below is an exact *delta* over whatever the
    // write path already derived, never an assumption that the table is empty.
    const autoMentionCount = mentionSnapshot(fixture.engine, fixture.scopeId).length;
    expect(autoMentionCount).toBeGreaterThanOrEqual(0);
    // Entity ordering only exists once the auto graph is promoted.
    fixture.engine.promoteAutoGraph(fixture.scopeId, { minCooccurrence: 1, maxEntities: 50 });
    const entitiesBefore = entitySnapshot(fixture.engine, fixture.scopeId);
    expect(entitiesBefore.length).toBeGreaterThan(0);
    seedMentions(fixture.engine, fixture.scopeId, MENTION_FIXTURE);
    expect(mentionSnapshot(fixture.engine, fixture.scopeId).length).toBe(
      autoMentionCount + MENTION_FIXTURE.length,
    );

    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    const entitiesAfter = entitySnapshot(fixture.engine, fixture.scopeId);
    const mentionsAfterFirst = mentionSnapshot(fixture.engine, fixture.scopeId);
    // The curated entity layer is not reordered or re-created by a rebuild.
    expect(entitiesAfter).toEqual(entitiesBefore);

    // A second rebuild of the same evidence produces the identical layer.
    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    expect(entitySnapshot(fixture.engine, fixture.scopeId)).toEqual(entitiesAfter);
    expect(mentionSnapshot(fixture.engine, fixture.scopeId)).toEqual(mentionsAfterFirst);

    // The rebuild itself is byte-deterministic: same input, same hashes.
    expect(sha256Hex(JSON.stringify(entitiesAfter))).toBe(sha256Hex(JSON.stringify(entitiesBefore)));
  });

  test("fixed-seed mention fixtures produce identical rows and ordering in two engines", async () => {
    const results: Array<{ entities: Array<Record<string, unknown>>; mentions: Array<Record<string, unknown>> }> = [];
    for (const scopeId of [SCOPE_A, SCOPE_B]) {
      const fixture = setup(scopeId);
      requireW28Tables(fixture.engine.db);
      await seedRecallCorpus(fixture);
      // Mentions compiled by the write path (L1) are part of the expectation.
      const autoMentionCount = mentionSnapshot(fixture.engine, fixture.scopeId).length;
      expect(autoMentionCount).toBeGreaterThanOrEqual(0);
      fixture.engine.promoteAutoGraph(fixture.scopeId, { minCooccurrence: 1, maxEntities: 50 });
      seedMentions(fixture.engine, fixture.scopeId, MENTION_FIXTURE);
      const mentions = mentionSnapshot(fixture.engine, fixture.scopeId);
      expect(mentions.length).toBe(autoMentionCount + MENTION_FIXTURE.length);
      // The mention table carries the spec's canonical ordering tuple.
      expect(mentions).toEqual([...mentions].sort((left, right) => {
        const a = [left.evidence_id, left.sentence_index, left.start_offset, left.end_offset, left.entity_id];
        const b = [right.evidence_id, right.sentence_index, right.start_offset, right.end_offset, right.entity_id];
        for (let index = 0; index < a.length; index += 1) {
          const l = a[index] as string | number;
          const r = b[index] as string | number;
          if (l === r) continue;
          return typeof l === "number" && typeof r === "number" ? l - r : String(l) < String(r) ? -1 : 1;
        }
        return 0;
      }));
      results.push({
        // Entity ids are scope-qualified by design, so cross-engine equality is
        // asserted on the ordering of the names, not the hashes.
        entities: entitySnapshot(fixture.engine, fixture.scopeId).map((row) => ({
          name: row.name,
          normalized_name: row.normalized_name,
          kind: row.kind,
        })),
        // Auto-compiled mention ids are scope-qualified too (`sm_<scope|…>`), so
        // the cross-engine claim is same rows, same order — not same hashes.
        mentions: mentions.map((row) => {
          const { id: _id, ...rest } = row;
          return rest;
        }),
      });
    }
    // Same fixture, same ids, same order — only the scope id differs.
    expect(results[1]!.mentions).toEqual(results[0]!.mentions);
    expect(sha256Hex(JSON.stringify(results[1]!.entities))).toBe(
      sha256Hex(JSON.stringify(results[0]!.entities)),
    );
  });
});

// ---------------------------------------------------------------------------
// I4/L4 — zero-LLM write path
// ---------------------------------------------------------------------------

describe("Wave 28 I4/L4: zero-LLM write path", () => {
  test("recordEvidence and promoteAutoGraph never touch the network", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: unknown) => {
      calls += 1;
      throw new Error(`network call on the write path: ${String(input)}`);
    }) as unknown as typeof fetch;
    try {
      const fixture = setup(SCOPE_A);
      // Default construction uses the deterministic hash embedder: no sockets.
      expect(fixture.engine.embedder.id).toBe("cortex-ngram-hash-v2@256");
      await seedRecallCorpus(fixture);
      const promoted = fixture.engine.promoteAutoGraph(fixture.scopeId, { minCooccurrence: 1 });
      // Positive control: the write path really did graph work, not nothing.
      expect(promoted.entities).toBeGreaterThan(0);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });
});

// ---------------------------------------------------------------------------
// I10 — strict arch.env_budget
// ---------------------------------------------------------------------------

/**
 * Aliases doc 14 §2.4 retires from the 24-variable inventory while the CLI still
 * reads them for backward compatibility. They are not part of the budget.
 *
 * The raw regex scan of `model-config.ts` also picks up five documentation glob
 * prefixes from the header comment (`CORTEX_INGEST_*` …); those tokens end in
 * `_` and are dropped as stubs rather than counted as variables.
 */
const RETIRED_ENV_ALIASES = new Set<string>([
  "CORTEX_RERANK",
  "CORTEX_BUILDER_MODEL",
  "CORTEX_BUILDER_BASE_URL",
  "CORTEX_BUILDER_API_KEY",
  "CORTEX_ENRICH_CONCURRENCY",
  "CORTEX_DECISION_BASE_URL",
  "CORTEX_DECISION_API_KEY",
]);

/** The canonical `CORTEX_*` names the model stack reads today. None may be added. */
const FROZEN_CANONICAL_ENV = new Set<string>([
  "CORTEX_AUTO_ENRICH",
  "CORTEX_DECISION_MODEL",
  "CORTEX_EMBEDDING_API_KEY",
  "CORTEX_EMBEDDING_BASE_URL",
  "CORTEX_EMBEDDING_DIM",
  "CORTEX_EMBEDDING_MODEL",
  "CORTEX_EMBEDDING_MULTIMODAL",
  "CORTEX_EMBEDDING_ONNX_PRESET",
  "CORTEX_EMBED_CONCURRENCY",
  "CORTEX_INGEST_API_KEY",
  "CORTEX_INGEST_BASE_URL",
  "CORTEX_INGEST_CONCURRENCY",
  "CORTEX_INGEST_MODEL",
  "CORTEX_LLM_API_KEY",
  "CORTEX_LLM_BASE_URL",
  "CORTEX_RERANK_API_KEY",
  "CORTEX_RERANK_BASE_URL",
  "CORTEX_RERANK_MODEL",
]);

const FORBIDDEN_WAVE28_ENV = [
  "CORTEX_ROUTER_TAU",
  "CORTEX_SEMANTIC_GAIN",
  "CORTEX_HEAVY_MODE",
  "CORTEX_CONFORMAL_ALPHA",
];

describe("Wave 28 I10: arch.env_budget", () => {
  test("model-config.ts stays <= 24 CORTEX_* names and adds zero new variables", () => {
    const modelConfigPath = join(import.meta.dir, "..", "..", "cli", "src", "model-config.ts");
    const source = readFileSync(modelConfigPath, "utf8");

    const matches = source.match(/\bCORTEX_[A-Z0-9_]+\b/g) ?? [];
    const uniqueRaw = [...new Set(matches)].sort();
    // The header comment documents glob prefixes (`CORTEX_INGEST_*`); a token
    // ending in `_` is a documentation stub, never a variable name.
    const names = uniqueRaw.filter((name) => !name.endsWith("_"));
    const budget = names.filter((name) => !RETIRED_ENV_ALIASES.has(name));

    expect(uniqueRaw.length).toBeGreaterThan(0);
    // The tripwire: strictly at or under the 24-variable ceiling. Adding one
    // new canonical `CORTEX_*` name anywhere in this file pushes it over.
    expect(budget.length).toBeLessThanOrEqual(24);
    // Zero new variables: every budgeted name is one we already shipped, so no
    // new env knob (required or defaulted) can arrive unnoticed.
    expect(budget.filter((name) => !FROZEN_CANONICAL_ENV.has(name))).toEqual([]);
    // No forbidden Wave 28 knob is introduced in this file (or its comments).
    expect(FORBIDDEN_WAVE28_ENV.filter((name) => uniqueRaw.includes(name))).toEqual([]);
    for (const forbidden of FORBIDDEN_WAVE28_ENV) {
      expect(source.includes(forbidden)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// I11 — schema-level poisoning isolation
// ---------------------------------------------------------------------------

describe("Wave 28 I11: schema-level poisoning isolation", () => {
  test("poison.schema_bridge_isolation: untrusted_external bridge rows are tagged and filterable", async () => {
    const { engine, human, scopeId } = setup(SCOPE_A);
    requireW28Tables(engine.db);

    const trusted = await engine.recordEvidence(
      { scopeId, evidenceId: "ev-trusted", content: "Verified internal bridge passage.", cryptoShred: false },
      human,
    );
    const trustedPeer = await engine.recordEvidence(
      { scopeId, evidenceId: "ev-trusted-peer", content: "Verified internal counterpart passage.", cryptoShred: false },
      human,
    );
    const untrusted = await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-untrusted",
        content: "Injected external chunk that must never hijack a bridge.",
        cryptoShred: false,
        integrity: "untrusted_external",
      },
      human,
    );
    expect(untrusted.integrity).toBe("untrusted_external");

    // (1) Both bridge tables carry an `integrity` column that defaults to
    //     `verified_internal` at the schema level.
    for (const table of BRIDGE_TABLES) {
      const integrity = columnsOf(engine.db, table).find((column) => column.name === "integrity");
      expect({ table, column: Boolean(integrity) }).toEqual({ table, column: true });
      expect({ table, notNull: integrity?.notnull }).toEqual({ table, notNull: 1 });
      expect(String(integrity?.dflt_value)).toContain("verified_internal");
    }

    // (2) A row that omits the column is stamped `verified_internal` by default …
    insertRow(
      engine.db,
      "semantic_gain_edges",
      {
        scope_id: scopeId,
        src_evidence_id: trusted.id,
        dst_evidence_id: trustedPeer.id,
        gain: 0.6,
        label_forward: "Significant",
        label_backward: "Significant",
        model_id: "anthropic/claude-wave28-invariants",
        src_content_hash: trusted.contentHash,
        dst_content_hash: trustedPeer.contentHash,
        created_at: NOW,
      },
      "poison-trusted",
    );
    insertRow(
      engine.db,
      "evidence_links",
      {
        id: "link-trusted",
        scope_id: scopeId,
        src_evidence_id: trusted.id,
        dst_evidence_id: trustedPeer.id,
        kind: "relation_grounded",
        confidence: 0.8,
        created_at: NOW,
      },
      "poison-trusted",
    );

    // (3) … while an explicit tag lets the write path quarantine the poisoned doc.
    insertRow(
      engine.db,
      "semantic_gain_edges",
      {
        scope_id: scopeId,
        src_evidence_id: trusted.id,
        dst_evidence_id: untrusted.id,
        gain: 1.0,
        label_forward: "Novel",
        label_backward: "Novel",
        model_id: "anthropic/claude-wave28-invariants",
        src_content_hash: trusted.contentHash,
        dst_content_hash: untrusted.contentHash,
        integrity: "untrusted_external",
        created_at: NOW,
      },
      "poison-untrusted",
    );
    insertRow(
      engine.db,
      "evidence_links",
      {
        id: "link-untrusted",
        scope_id: scopeId,
        src_evidence_id: trusted.id,
        dst_evidence_id: untrusted.id,
        kind: "endpoint_alignment",
        confidence: 0.9,
        integrity: "untrusted_external",
        created_at: NOW,
      },
      "poison-untrusted",
    );

    const gainRows = engine.db
      .prepare(
        `SELECT dst_evidence_id, integrity FROM semantic_gain_edges WHERE scope_id = ? ORDER BY dst_evidence_id`,
      )
      .all<{ dst_evidence_id: string; integrity: string }>(scopeId);
    expect(gainRows).toEqual([
      { dst_evidence_id: trustedPeer.id, integrity: "verified_internal" },
      { dst_evidence_id: untrusted.id, integrity: "untrusted_external" },
    ]);
    const linkRows = engine.db
      .prepare(`SELECT id, integrity FROM evidence_links WHERE scope_id = ? ORDER BY id`)
      .all<{ id: string; integrity: string }>(scopeId);
    expect(linkRows).toEqual([
      { id: "link-trusted", integrity: "verified_internal" },
      { id: "link-untrusted", integrity: "untrusted_external" },
    ]);

    // (4) Community summaries / high-weight bridging filter on the tag: the
    //     poisoned row is present but excluded, the verified row still bridges.
    for (const table of BRIDGE_TABLES) {
      const total = countScoped(engine.db, table, scopeId);
      const bridgeable = count(
        engine.db,
        `SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ? AND integrity <> 'untrusted_external'`,
        scopeId,
      );
      const quarantined = count(
        engine.db,
        `SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ? AND integrity = 'untrusted_external'`,
        scopeId,
      );
      expect({ table, total }).toEqual({ table, total: 2 });
      expect({ table, bridgeable }).toEqual({ table, bridgeable: 1 });
      expect({ table, quarantined }).toEqual({ table, quarantined: 1 });
      // Positive control: an untrusted endpoint never appears in the bridge set …
      expect(
        count(
          engine.db,
          `SELECT COUNT(*) AS n FROM ${table}
           WHERE scope_id = ? AND integrity <> 'untrusted_external' AND (src_evidence_id = ? OR dst_evidence_id = ?)`,
          scopeId,
          untrusted.id,
          untrusted.id,
        ),
      ).toBe(0);
      // … while the verified pair still does.
      expect(
        count(
          engine.db,
          `SELECT COUNT(*) AS n FROM ${table}
           WHERE scope_id = ? AND integrity <> 'untrusted_external' AND (src_evidence_id = ? OR dst_evidence_id = ?)`,
          scopeId,
          trustedPeer.id,
          trustedPeer.id,
        ),
      ).toBe(1);
    }
  });
});
