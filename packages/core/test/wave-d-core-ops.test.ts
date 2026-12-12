/**
 * Wave D core operations: five production findings from a 60k-evidence /
 * 160k-belief self-hosted instance.
 *
 * 1. `verifyAuditChain()` integrity after enrichment-written beliefs: B-1
 *    idempotent corroboration / paraphrase (sequential and same-ms batch),
 *    contest and supersede must all leave a verifiable chain — tampering with
 *    the signed preimage must still fail it.
 * 2. `forgetEvidenceBatch()` and the range-based `forgetBySourcePrefix()`:
 *    one transaction, one degree rebuild, zero cross-prefix leak.
 * 3. First-class `archived` evidence: invisible to recall/FTS/vectors/listings,
 *    still a citable, support-bearing anchor, reversible with `unarchive`.
 * 4. `v1` streaming import: stream anchors auto-archived, `community_summaries`
 *    populated and searchable.
 * 5. Shared `source-filter.ts` and the crypto-shredded `minChars` filter.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  CortexError,
  baseDocumentUri,
  canonicalize,
  generateKeypair,
  isEvidenceStatusAlive,
  matchesSourceFilter,
  matchesSourcePrefix,
  parseSourceFilter,
  runStreamingV1Import,
  sha256Hex,
  signPayload,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  setClock: (value: number) => void;
}

function setup(scopeId = "scope:wave-d"): Fixture {
  let clock = NOW;
  const engine = new CortexEngine({ now: () => clock });
  const human = generateKeypair("human:wave-d", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: scopeId, name: "wave d", kind: "team" }, human);
  return { engine, human, scopeId: scope.id, setClock: (value: number) => (clock = value) };
}

async function record(
  fixture: Fixture,
  content: string,
  options: Partial<Parameters<CortexEngine["recordEvidence"]>[0]> = {},
): Promise<EvidenceRecord> {
  return fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      content,
      cryptoShred: true,
      ...options,
    },
    fixture.human,
  );
}

function evidenceStatus(engine: CortexEngine, evidenceId: string): string | undefined {
  return engine.writeGateway.get<{ status: string }>(
    "SELECT status FROM evidence WHERE id = ?",
    [evidenceId],
  )?.status;
}

function count(engine: CortexEngine, sql: string, params: unknown[] = []): number {
  return Number(engine.writeGateway.get<{ n: number }>(sql, params)?.n ?? 0);
}

function auditTypeCount(engine: CortexEngine, scopeId: string, entryType: string): number {
  return count(engine, "SELECT COUNT(*) AS n FROM audit_log WHERE scope_id = ? AND entry_type = ?", [
    scopeId,
    entryType,
  ]);
}

function expectChainVerifies(engine: CortexEngine): void {
  const audit = engine.verifyAuditChain();
  expect({
    ok: audit.ok,
    failures: audit.failures,
  }).toEqual({ ok: true, failures: [] });
}

// ---------------------------------------------------------------------------
// 1. belief payload_hash integrity
// ---------------------------------------------------------------------------

describe("belief payload_hash integrity after enrichment-written corroboration", () => {
  test("idempotent corroboration, paraphrase, same-ms batch, contest and supersede stay verifiable", async () => {
    const f = setup("scope:wave-d:chain");
    f.setClock(NOW);
    const e1 = await record(f, "the release freeze starts on friday in production");
    const base = {
      scopeId: f.scopeId,
      kind: "fact" as const,
      claimKey: "release.freeze",
    };
    const original = await f.engine.assertBelief(
      { ...base, content: "the release freeze starts on friday", derivedFrom: [e1.id] },
      f.human,
    );

    // Sequential re-assertion from a second evidence root (B-1 corroboration).
    f.setClock(NOW + 1_000);
    const e2 = await record(f, "release freeze begins friday according to operations");
    const replay = await f.engine.assertBelief(
      { ...base, content: "the release freeze starts on friday", derivedFrom: [e2.id] },
      f.human,
    );
    expect(replay.id).toBe(original.id);

    // Same-author paraphrase under the same claim key: reorders the same
    // content tokens, so it joins the same memory unit instead of minting a
    // contested twin.
    f.setClock(NOW + 2_000);
    const e3 = await record(f, "on friday the release freeze starts for operations");
    const paraphrase = await f.engine.assertBelief(
      { ...base, content: "on friday the release freeze starts", derivedFrom: [e3.id] },
      f.human,
    );
    expect(paraphrase.id).toBe(original.id);

    // Same-millisecond batch: the second identical item attaches to the row the
    // batch just committed instead of creating a second memory unit.
    const e4 = await record(f, "batch evidence one for the freeze");
    const e5 = await record(f, "batch evidence two for the freeze");
    const batch = await f.engine.assertBeliefBatch(
      [
        { ...base, content: "the release freeze starts on friday", derivedFrom: [e4.id] },
        { ...base, content: "the release freeze starts on friday", derivedFrom: [e5.id] },
      ],
      f.human,
    );
    expect(batch.failed).toEqual([]);
    expect(batch.beliefs).toHaveLength(2);
    expect(batch.beliefs[0]?.id).toBe(original.id);
    expect(batch.beliefs[1]?.id).toBe(original.id);

    // Contest: a genuinely different value under the same claim key.
    f.setClock(NOW + 3_000);
    const e6 = await record(f, "the release freeze starts on monday instead");
    const contested = await f.engine.assertBelief(
      { ...base, content: "the release freeze starts on monday", derivedFrom: [e6.id] },
      f.human,
    );
    expect(contested.id).not.toBe(original.id);

    // Supersede mutates the target's `invalid_at`; the signed boundary must
    // survive in `signed_invalid_at` or this target fails verification.
    f.setClock(NOW + 4_000);
    const e7 = await record(f, "the release freeze now starts on thursday");
    const replacement = await f.engine.assertBelief(
      {
        ...base,
        operation: "supersede",
        content: "the release freeze starts on thursday",
        derivedFrom: [e7.id],
        validAt: NOW + 50_000,
      },
      f.human,
    );

    const superseded = f.engine
      .listBeliefs(f.scopeId, true)
      .filter((belief: BeliefRecord) => belief.standing === "superseded");
    expect(superseded.length).toBeGreaterThan(0);
    expect(superseded.some((belief) => belief.supersededBy === replacement.id)).toBe(true);

    expectChainVerifies(f.engine);
  });

  test("a pre-migration B-1 corroborated belief verifies through the earliest-edge subset", async () => {
    const f = setup("scope:wave-d:chain-legacy");
    f.setClock(NOW);
    const e1 = await record(f, "legacy corroboration first root");
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "legacy.claim",
        content: "legacy claim is corroborated by two roots",
        derivedFrom: [e1.id],
      },
      f.human,
    );
    f.setClock(NOW + 1_000);
    const e2 = await record(f, "legacy corroboration second root");
    await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "legacy.claim",
        content: "legacy claim is corroborated by two roots",
        derivedFrom: [e2.id],
      },
      f.human,
    );

    // Simulate a database written before the additive migration: the support
    // edge exists with the default `attached_after_sign = 0` AND the replay
    // audit entry predates the `attachedParentIds` binding.
    f.engine.db
      .prepare("UPDATE derivations SET attached_after_sign = 0 WHERE child_id = ? AND parent_id = ?")
      .run(belief.id, e2.id);
    const replayAudit = f.engine.writeGateway.get<{ seq: number; metadata_json: string }>(
      `SELECT seq, metadata_json FROM audit_log
       WHERE entry_type = 'belief.assert' AND target_id = ?
         AND metadata_json LIKE '%"idempotent":true%'
       ORDER BY seq DESC LIMIT 1`,
      [belief.id],
    );
    const replayMetadata = JSON.parse(replayAudit?.metadata_json ?? "{}") as Record<string, unknown>;
    delete replayMetadata.attachedParentIds;
    f.engine.db
      .prepare("UPDATE audit_log SET metadata_json = ? WHERE seq = ?")
      .run(JSON.stringify(replayMetadata), replayAudit?.seq ?? 0);
    expectChainVerifies(f.engine);
  });

  test("a pre-migration superseded belief verifies against its unsigned initial invalidAt", async () => {
    const f = setup("scope:wave-d:chain-legacy-supersede");
    f.setClock(NOW);
    const e1 = await record(f, "the legacy tier was bronze before the migration");
    const old = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "legacy.tier",
        content: "the legacy tier is bronze",
        derivedFrom: [e1.id],
      },
      f.human,
    );
    f.setClock(NOW + 1_000);
    const e2 = await record(f, "the tier is now gold after the migration");
    await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "legacy.tier",
        operation: "supersede",
        content: "the tier is gold",
        derivedFrom: [e2.id],
        validAt: NOW + 60_000,
      },
      f.human,
    );

    // Drop the signed-stamp columns, exactly as a pre-migration row has them.
    f.engine.db
      .prepare(
        "UPDATE beliefs SET signed_invalid_at = NULL, signed_invalid_at_set = 0 WHERE id = ?",
      )
      .run(old.id);
    expectChainVerifies(f.engine);
  });

  test("negative controls: content, payload hash and derivation tampering still fail", async () => {
    const f = setup("scope:wave-d:chain-tamper");
    const e1 = await record(f, "tamper control evidence one");
    const e2 = await record(f, "tamper control evidence two");
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "tamper.claim",
        content: "the original signed content",
        derivedFrom: [e1.id],
      },
      f.human,
    );
    await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "tamper.claim",
        content: "the original signed content",
        derivedFrom: [e2.id],
      },
      f.human,
    );
    expectChainVerifies(f.engine);

    f.engine.db
      .prepare("UPDATE beliefs SET content = ? WHERE id = ?")
      .run("the tampered one byte content", belief.id);
    const tamperedContent = f.engine.verifyAuditChain();
    expect(tamperedContent.ok).toBe(false);
    expect(
      tamperedContent.failures.some((failure) =>
        failure.startsWith(`belief ${belief.id}: payload_hash mismatch`),
      ),
    ).toBe(true);

    f.engine.db
      .prepare("UPDATE beliefs SET content = ?, payload_hash = ? WHERE id = ?")
      .run("the original signed content", "0".repeat(64), belief.id);
    const tamperedHash = f.engine.verifyAuditChain();
    expect(tamperedHash.ok).toBe(false);
    expect(
      tamperedHash.failures.some((failure) =>
        failure.startsWith(`belief ${belief.id}: payload_hash mismatch`),
      ),
    ).toBe(true);
  });

  test("negative control: replacing an original derivation edge with a forged edge fails", async () => {
    const f = setup("scope:wave-d:chain-forged-edge");
    const e1 = await record(f, "forged edge original evidence");
    const forged = await record(f, "forged edge replacement evidence");
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "forged.claim",
        content: "this belief cites exactly one original root",
        derivedFrom: [e1.id],
      },
      f.human,
    );
    expectChainVerifies(f.engine);

    f.engine.db.prepare("DELETE FROM derivations WHERE child_id = ?").run(belief.id);
    f.engine.db
      .prepare(
        `INSERT INTO derivations
         (child_id, parent_type, parent_id, edge_strength, scope_id, created_at, attached_after_sign)
         VALUES (?, 'evidence', ?, 'strict', ?, ?, 0)`,
      )
      .run(belief.id, forged.id, f.scopeId, NOW);

    const audit = f.engine.verifyAuditChain();
    expect(audit.ok).toBe(false);
    expect(
      audit.failures.some((failure) =>
        failure.startsWith(`belief ${belief.id}: payload_hash mismatch`),
      ),
    ).toBe(true);
  });

  test("negative control: a forged attached_after_sign=1 edge on a non-replayed belief fails", async () => {
    const f = setup("scope:wave-d:chain-forged-attached");
    const e1 = await record(f, "non-replayed belief has one signed root");
    const injected = await record(f, "DB-injected support edge root");
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "forged.attached",
        content: "this belief was never idempotently replayed",
        derivedFrom: [e1.id],
      },
      f.human,
    );
    expectChainVerifies(f.engine);

    f.engine.db
      .prepare(
        `INSERT INTO derivations
         (child_id, parent_type, parent_id, edge_strength, scope_id, created_at, attached_after_sign)
         VALUES (?, 'evidence', ?, 'strict', ?, ?, 1)`,
      )
      .run(belief.id, injected.id, f.scopeId, NOW + 1);

    const audit = f.engine.verifyAuditChain();
    expect(audit.ok).toBe(false);
    expect(
      audit.failures.some((failure) =>
        failure.startsWith(`belief ${belief.id}: payload_hash mismatch`),
      ),
    ).toBe(true);
  });

  test("negative control: an excess attached edge beyond the signed replay fails", async () => {
    const f = setup("scope:wave-d:chain-excess-attached");
    f.setClock(NOW);
    const e1 = await record(f, "excess attached signed root");
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "excess.attached",
        content: "one signed replay attaches exactly one root",
        derivedFrom: [e1.id],
      },
      f.human,
    );
    f.setClock(NOW + 1_000);
    const e2 = await record(f, "excess attached replay root");
    await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "excess.attached",
        content: "one signed replay attaches exactly one root",
        derivedFrom: [e2.id],
      },
      f.human,
    );
    expectChainVerifies(f.engine);

    const extra = await record(f, "excess attached extra root");
    f.engine.db
      .prepare(
        `INSERT INTO derivations
         (child_id, parent_type, parent_id, edge_strength, scope_id, created_at, attached_after_sign)
         VALUES (?, 'evidence', ?, 'strict', ?, ?, 1)`,
      )
      .run(belief.id, extra.id, f.scopeId, NOW + 2_000);

    const audit = f.engine.verifyAuditChain();
    expect(audit.ok).toBe(false);
    expect(
      audit.failures.some((failure) =>
        failure.startsWith(`belief ${belief.id}: payload_hash mismatch`),
      ),
    ).toBe(true);
  });

  test("negative control: a forged attached_after_sign=0 edge on a post-migration replay fails", async () => {
    const f = setup("scope:wave-d:chain-forged-signed");
    f.setClock(NOW);
    const e1 = await record(f, "post-migration replay first root");
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "forged.signed",
        content: "a post-migration replay binds its attached parents",
        derivedFrom: [e1.id],
      },
      f.human,
    );
    f.setClock(NOW + 1_000);
    const e2 = await record(f, "post-migration replay second root");
    await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "forged.signed",
        content: "a post-migration replay binds its attached parents",
        derivedFrom: [e2.id],
      },
      f.human,
    );
    expectChainVerifies(f.engine);

    // The replay has `attachedParentIds`, so no legacy insertion-prefix search
    // may be used to excuse a forged *signed* (flag 0) edge.
    const forged = await record(f, "post-migration forged signed root");
    f.engine.db
      .prepare(
        `INSERT INTO derivations
         (child_id, parent_type, parent_id, edge_strength, scope_id, created_at, attached_after_sign)
         VALUES (?, 'evidence', ?, 'strict', ?, ?, 0)`,
      )
      .run(belief.id, forged.id, f.scopeId, NOW + 2_000);

    const audit = f.engine.verifyAuditChain();
    expect(audit.ok).toBe(false);
    expect(
      audit.failures.some((failure) =>
        failure.startsWith(`belief ${belief.id}: payload_hash mismatch`),
      ),
    ).toBe(true);
  });

  test("negative control: tampering signed attachedParentIds metadata fails", async () => {
    const f = setup("scope:wave-d:chain-attached-metadata");
    f.setClock(NOW);
    const e1 = await record(f, "metadata binding signed root");
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "metadata.attached",
        content: "the replay metadata is cryptographically bound",
        derivedFrom: [e1.id],
      },
      f.human,
    );
    f.setClock(NOW + 1_000);
    const e2 = await record(f, "metadata binding replay root");
    await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "metadata.attached",
        content: "the replay metadata is cryptographically bound",
        derivedFrom: [e2.id],
      },
      f.human,
    );
    expectChainVerifies(f.engine);

    const row = f.engine.writeGateway.get<{ seq: number; metadata_json: string }>(
      `SELECT seq, metadata_json FROM audit_log
       WHERE entry_type = 'belief.assert' AND target_id = ?
         AND metadata_json LIKE '%"idempotent":true%'
       ORDER BY seq DESC LIMIT 1`,
      [belief.id],
    );
    expect(row).toBeDefined();
    const metadata = JSON.parse(row?.metadata_json ?? "{}") as Record<string, unknown>;
    metadata.attachedParentIds = ["injected-parent"];
    f.engine.db
      .prepare("UPDATE audit_log SET metadata_json = ? WHERE seq = ?")
      .run(JSON.stringify(metadata), row?.seq ?? 0);

    const audit = f.engine.verifyAuditChain();
    expect(audit.ok).toBe(false);
    expect(
      audit.failures.some((failure) => failure.endsWith(": payload_hash mismatch")),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 1b. invalid_at authentication + replica parity + OB-09 archive guards
// ---------------------------------------------------------------------------

describe("temporal / sync / unarchive security regressions", () => {
  test("a live UPDATE of invalid_at fails verification; a genuine supersede passes", async () => {
    const f = setup("scope:wave-d:invalid-at");
    f.setClock(NOW);
    const e1 = await record(f, "live invalid_at boundary evidence");
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "temporal.claim",
        content: "a live belief has a fixed temporal boundary",
        derivedFrom: [e1.id],
      },
      f.human,
    );
    expectChainVerifies(f.engine);

    f.engine.db
      .prepare("UPDATE beliefs SET invalid_at = ? WHERE id = ?")
      .run(NOW + 999_999, belief.id);
    const tampered = f.engine.verifyAuditChain();
    expect(tampered.ok).toBe(false);
    expect(
      tampered.failures.some((failure) =>
        failure.startsWith(`belief ${belief.id}: payload_hash mismatch`),
      ),
    ).toBe(true);
  });

  test("sync parity: corroborated belief and archived evidence verify on replica B", async () => {
    const human = generateKeypair("human:wave-d-sync", "human");
    const scopeId = "scope:wave-d:sync";
    const source = new CortexEngine({ now: () => NOW });
    const replica = new CortexEngine({ now: () => NOW });
    source.registerPrincipal(human);
    replica.registerPrincipal(human);
    source.createScope({ id: scopeId, name: "sync source", kind: "team" }, human);

    const recordIn = (engine: CortexEngine, content: string, sourceUri: string) =>
      engine.recordEvidence(
        { scopeId, content, sourceUri, cryptoShred: true },
        human,
      );
    const e1 = await recordIn(source, "sync parity first root", "sync://doc/one.md");
    const e2 = await recordIn(source, "sync parity second root", "sync://doc/two.md");
    const belief = await source.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "sync.parity",
        content: "the synced belief is corroborated by two roots",
        derivedFrom: [e1.id],
      },
      human,
    );
    await source.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "sync.parity",
        content: "the synced belief is corroborated by two roots",
        derivedFrom: [e2.id],
      },
      human,
    );
    // A superseded belief carries the signed temporal boundary across sync.
    const e3 = await recordIn(source, "sync parity supersede root", "sync://doc/three.md");
    await source.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "sync.parity",
        operation: "supersede",
        content: "the synced belief is now corroborated by three roots",
        derivedFrom: [e3.id],
        validAt: NOW + 100_000,
      },
      human,
    );
    // Archived evidence must stay archived, without FTS or dense vectors.
    await source.archiveEvidence({ scopeId, evidenceId: e1.id }, human);
    expectChainVerifies(source);

    const bundle = source.exportSyncBundle(scopeId, 0, human);
    const imported = await replica.importSyncBundle(bundle, human);
    expect(imported.evidenceImported).toBe(3);
    expect(imported.beliefsImported).toBeGreaterThanOrEqual(2);
    expectChainVerifies(replica);

    expect((replica.getEvidence(e1.id)?.status as string)).toBe("archived");
    expect(
      count(replica, "SELECT COUNT(*) AS n FROM evidence_fts WHERE id = ?", [e1.id]),
    ).toBe(0);
    expect(
      count(replica, "SELECT COUNT(*) AS n FROM vectors WHERE owner_id = ?", [e1.id]),
    ).toBe(0);
    // Paraphrase/corroboration replay support arrived attached, not signed.
    expect(
      count(
        replica,
        `SELECT COUNT(*) AS n FROM derivations
         WHERE child_id = ? AND parent_id = ? AND attached_after_sign = 1`,
        [belief.id, e2.id],
      ),
    ).toBe(1);
    expect(
      count(
        replica,
        `SELECT COUNT(*) AS n FROM derivations
         WHERE child_id = ? AND parent_id = ? AND attached_after_sign = 0`,
        [belief.id, e1.id],
      ),
    ).toBe(1);
  });

  test("pre-D1 sync bundle imports a superseded belief with an unsigned boundary", async () => {
    const human = generateKeypair("human:wave-d-sync-pre-d1", "human");
    const scopeId = "scope:wave-d:sync-pre-d1";
    const source = new CortexEngine({ now: () => NOW });
    const replica = new CortexEngine({ now: () => NOW });
    source.registerPrincipal(human);
    replica.registerPrincipal(human);
    source.createScope({ id: scopeId, name: "pre d1 source", kind: "team" }, human);

    const e1 = await source.recordEvidence(
      { scopeId, content: "pre-D1 boundary first root", sourceUri: "pred1://one.md" },
      human,
    );
    const old = await source.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "pred1.tier",
        content: "the pre-D1 tier is bronze",
        derivedFrom: [e1.id],
      },
      human,
    );
    const e2 = await source.recordEvidence(
      { scopeId, content: "pre-D1 boundary replacement root", sourceUri: "pred1://two.md" },
      human,
    );
    await source.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "pred1.tier",
        operation: "supersede",
        content: "the pre-D1 tier is gold",
        derivedFrom: [e2.id],
        validAt: NOW + 100_000,
      },
      human,
    );
    expectChainVerifies(source);

    const bundle = source.exportSyncBundle(scopeId, 0, human);
    expect(
      bundle.signedTemporalBoundaries?.some((entry) => entry.beliefId === old.id),
    ).toBe(true);
    // A pre-D1 exporter never carried the signed temporal boundary.
    delete bundle.signedTemporalBoundaries;
    const { signature: _signature, ...body } = bundle;
    bundle.signature = signPayload(canonicalize(body), human.privateKeyPem);

    const imported = await replica.importSyncBundle(bundle, human);
    expect(imported.beliefsImported).toBeGreaterThanOrEqual(2);
    expectChainVerifies(replica);
    const boundary = replica.writeGateway.get<{
      signed_invalid_at: number | null;
      signed_invalid_at_set: number;
    }>("SELECT signed_invalid_at, signed_invalid_at_set FROM beliefs WHERE id = ?", [old.id]);
    expect(boundary?.signed_invalid_at_set).toBe(0);
    expect(boundary?.signed_invalid_at).toBeNull();
  });

  test("unarchive refuses a tombstoned value and keeps FTS/recall empty", async () => {
    const f = setup("scope:wave-d:unarchive-tombstone");
    const value = "a tombstoned value must never be resurrected";
    const a = await record(f, value, { sourceUri: "tomb://a.md" });
    const b = await record(f, value, { sourceUri: "tomb://b.md" });
    await f.engine.archiveEvidence({ scopeId: f.scopeId, evidenceId: a.id }, f.human);
    f.engine.forget({ scopeId: f.scopeId, evidenceId: b.id, reason: "OB-09 ban" }, f.human);

    await expect(
      f.engine.unarchiveEvidence({ scopeId: f.scopeId, evidenceId: a.id }, f.human),
    ).rejects.toMatchObject({ code: "tombstone_blocked" });
    expect(evidenceStatus(f.engine, a.id)).toBe("archived");
    expect(
      count(f.engine, "SELECT COUNT(*) AS n FROM evidence_fts WHERE id = ?", [a.id]),
    ).toBe(0);
    const recalled = await f.engine.recall({
      scopeId: f.scopeId,
      query: "tombstoned value resurrected",
      includeHistory: true,
    });
    expect(recalled.items.some((item) => item.type === "evidence" && item.id === a.id)).toBe(false);
    expectChainVerifies(f.engine);
  });

  test("prefix unarchive skips tombstoned rows and reports them", async () => {
    const f = setup("scope:wave-d:unarchive-prefix-tombstone");
    const value = "prefix tombstoned value stays dead";
    const a = await record(f, value, { sourceUri: "tombprefix://a.md" });
    const b = await record(f, value, { sourceUri: "tombprefix://b.md" });
    await f.engine.archiveEvidence({ scopeId: f.scopeId, sourcePrefix: "tombprefix://" }, f.human);
    f.engine.forget({ scopeId: f.scopeId, evidenceId: b.id, reason: "OB-09 ban" }, f.human);
    const result = await f.engine.unarchiveEvidence(
      { scopeId: f.scopeId, sourcePrefix: "tombprefix://" },
      f.human,
    );
    expect(result.restored).toBe(0);
    // Only rows still archived are candidates; the forgotten row is already
    // retracted and therefore not part of the unarchive scan.
    expect(result.skippedTombstoned).toEqual([a.id]);
    expect(evidenceStatus(f.engine, a.id)).toBe("archived");
    expect(
      count(f.engine, "SELECT COUNT(*) AS n FROM evidence_fts WHERE id = ?", [a.id]),
    ).toBe(0);
    expectChainVerifies(f.engine);
  });

  test("superseding an archived evidence row retracts it", async () => {
    const f = setup("scope:wave-d:supersede-archived");
    const evidence = await record(f, "archived then superseded", {
      sourceUri: "supersede://archived.md",
    });
    await f.engine.archiveEvidence({ scopeId: f.scopeId, evidenceId: evidence.id }, f.human);
    const result = f.engine.supersedeEvidence(
      { scopeId: f.scopeId, evidenceId: evidence.id, reason: "new revision" },
      f.human,
    );
    expect(result.supersededEvidenceId).toBe(evidence.id);
    expect(evidenceStatus(f.engine, evidence.id)).toBe("retracted");
    expectChainVerifies(f.engine);
  });
});

// ---------------------------------------------------------------------------
// 2. bulk forget
// ---------------------------------------------------------------------------

describe("forgetEvidenceBatch and forgetBySourcePrefix", () => {
  test("50-row batch retracts cleanly with one degree rebuild and a valid chain", async () => {
    const f = setup("scope:wave-d:forget-batch");
    const inputs = Array.from({ length: 50 }, (_unused, index) => ({
      scopeId: f.scopeId,
      content: `forgotten batch sentence number ${index} token${index}`,
      sourceUri: `batch://doc/${index}`,
      cryptoShred: true,
    }));
    const recorded = await f.engine.recordEvidenceBatch(inputs, f.human);
    expect(recorded.records).toHaveLength(50);
    const ids = recorded.records.map((row: EvidenceRecord) => row.id);

    // A belief that loses all support must be retracted by the same cascade.
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "batch.claim",
        content: "a belief supported only by the forgotten batch",
        derivedFrom: [ids[0] as string],
      },
      f.human,
    );

    const gateway = f.engine.writeGateway as unknown as {
      recomputeScopeDegrees: (scopeId: string) => number;
    };
    const original = gateway.recomputeScopeDegrees.bind(f.engine.writeGateway);
    let degreeRebuilds = 0;
    gateway.recomputeScopeDegrees = (scopeId: string) => {
      degreeRebuilds += 1;
      return original(scopeId);
    };

    const result = f.engine.forgetEvidenceBatch(
      { scopeId: f.scopeId, evidenceIds: ids, reason: "wave-d batch forget" },
      f.human,
    );
    expect(result.retractedEvidenceIds).toHaveLength(50);
    expect(result.failedEvidenceIds).toEqual([]);
    expect(result.retractedBeliefIds).toContain(belief.id);
    expect(result.tombstoneIds).toHaveLength(50);
    expect(degreeRebuilds).toBe(1);

    expect(f.engine.listEvidence(f.scopeId)).toHaveLength(0);
    for (const id of ids) expect(evidenceStatus(f.engine, id)).toBe("retracted");
    expect(auditTypeCount(f.engine, f.scopeId, "forget")).toBe(50);
    expectChainVerifies(f.engine);

    const recalled = await f.engine.recall({ scopeId: f.scopeId, query: "forgotten token42" });
    expect(recalled.items).toHaveLength(0);
  });

  test("forgetBySourcePrefix uses the range predicate without cross-prefix leakage", async () => {
    const f = setup("scope:wave-d:forget-prefix");
    const alpha = [
      await record(f, "alpha one", { sourceUri: "prefix://alpha/one.md" }),
      await record(f, "alpha two", { sourceUri: "prefix://alpha/two.md" }),
      await record(f, "alpha three", { sourceUri: "prefix://alpha/sub/three.md" }),
    ];
    const beta = [await record(f, "beta one", { sourceUri: "prefix://beta/one.md" })];
    const alphabet = [await record(f, "alphabet one", { sourceUri: "prefix://alphabet/one.md" })];

    const result = f.engine.forgetBySourcePrefix(f.scopeId, "prefix://alpha/", f.human, {
      reason: "wave-d prefix forget",
    });
    expect(result.matched).toBe(3);
    expect(result.retracted).toBe(3);
    expect(result.failed).toBe(0);
    expect(result.evidenceIds.sort()).toEqual(alpha.map((row) => row.id).sort());
    for (const row of alpha) expect(evidenceStatus(f.engine, row.id)).toBe("retracted");
    for (const row of [...beta, ...alphabet]) {
      expect(evidenceStatus(f.engine, row.id)).toBe("active");
    }
    // `forgetBySourcePrefix` keeps the historical no-wipe behaviour.
    for (const row of alpha) {
      expect(f.engine.getEvidence(row.id)?.content).toBeString();
    }
    expectChainVerifies(f.engine);
  });
});

// ---------------------------------------------------------------------------
// 3. archive / unarchive
// ---------------------------------------------------------------------------

describe("archived evidence is support-only and reversible", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("archive hides from recall/FTS/vectors/listings but stays a citation anchor", async () => {
    const f = setup("scope:wave-d:archive");
    const anchor = await record(f, "archivestation anchor holds the unique policy detail");
    const belief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "archive.claim",
        content: "the archived anchor proves the policy",
        derivedFrom: [anchor.id],
      },
      f.human,
    );

    const archived = await f.engine.archiveEvidence(
      { scopeId: f.scopeId, evidenceId: anchor.id },
      f.human,
    );
    expect(archived.archived).toBe(1);

    const stored = f.engine.getEvidence(anchor.id);
    expect(stored?.status as string).toBe("archived");
    expect(stored?.content).toContain("archivestation anchor");
    expect(evidenceStatus(f.engine, anchor.id)).toBe("archived");
    expect(
      count(f.engine, "SELECT COUNT(*) AS n FROM evidence_fts WHERE id = ?", [anchor.id]),
    ).toBe(0);
    expect(
      count(f.engine, "SELECT COUNT(*) AS n FROM vectors WHERE owner_id = ?", [anchor.id]),
    ).toBe(0);

    expect(f.engine.listEvidence(f.scopeId).map((row: EvidenceRecord) => row.id)).not.toContain(
      anchor.id,
    );
    expect(
      f.engine.listEvidence(f.scopeId, false, true).map((row: EvidenceRecord) => row.id),
    ).toContain(anchor.id);

    for (const includeHistory of [false, true]) {
      const recalled = await f.engine.recall({
        scopeId: f.scopeId,
        query: "archivestation anchor",
        includeHistory,
      });
      expect(recalled.items.some((item) => item.type === "evidence" && item.id === anchor.id)).toBe(
        false,
      );
    }

    // Still a valid citation anchor for a new belief.
    const citing = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: "fact",
        claimKey: "archive.citation",
        content: "a new belief may cite the archived anchor",
        derivedFrom: [anchor.id],
      },
      f.human,
    );
    const why = f.engine.graphInspect(f.scopeId, { beliefId: citing.id }).why;
    const edge = why?.derivedFrom.find((parent) => parent.parentId === anchor.id);
    expect(edge?.active).toBe(true);
    expect(edge?.evidence?.status).toBe("archived");

    // Zero cascade, zero tombstone.
    expect(f.engine.getBelief(belief.id)?.standing).toBe(belief.standing);
    expect(
      count(f.engine, "SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ?", [f.scopeId]),
    ).toBe(0);
    expect(f.engine.listBeliefs(f.scopeId, true)).toHaveLength(2);
    expect(count(f.engine, "SELECT COUNT(*) AS n FROM work_orders WHERE scope_id = ?", [f.scopeId]))
      .toBe(0);

    const stats = f.engine.scopeStats().find((row) => row.id === f.scopeId);
    expect(stats?.counts.archivedEvidence).toBe(1);
    expect(stats?.counts.retractedEvidence).toBe(0);

    // Reversible: unarchive restores recall, FTS and the dense vector.
    const restored = await f.engine.unarchiveEvidence(
      { scopeId: f.scopeId, evidenceId: anchor.id },
      f.human,
    );
    expect(restored.restored).toBe(1);
    expect((f.engine.getEvidence(anchor.id)?.status as string)).toBe("active");
    expect(
      count(f.engine, "SELECT COUNT(*) AS n FROM evidence_fts WHERE id = ?", [anchor.id]),
    ).toBe(1);
    expect(
      count(f.engine, "SELECT COUNT(*) AS n FROM vectors WHERE owner_id = ?", [anchor.id]),
    ).toBe(1);
    const recalledAfter = await f.engine.recall({
      scopeId: f.scopeId,
      query: "archivestation anchor",
    });
    expect(recalledAfter.items.some((item) => item.type === "evidence" && item.id === anchor.id)).toBe(
      true,
    );
    expect(auditTypeCount(f.engine, f.scopeId, "evidence.archive")).toBe(1);
    expect(auditTypeCount(f.engine, f.scopeId, "evidence.unarchive")).toBe(1);
    expectChainVerifies(f.engine);
  });

  test("archiveEvidence records a trimmed reason in the signed audit provenance", async () => {
    const f = setup("scope:wave-d:archive-reason");
    const row = await record(f, "archivestation runbook v6 body", {
      sourceUri: "archive://runbooks/v6.md",
    });

    const result = f.engine.archiveEvidence(
      { scopeId: f.scopeId, evidenceId: row.id, reason: "  superseded runbook v7  " },
      f.human,
    );
    expect(result.archived).toBe(1);
    expect(evidenceStatus(f.engine, row.id)).toBe("archived");

    const entry = f.engine.writeGateway.get<{
      payload_hash: string;
      metadata_json: string | null;
    }>(
      `SELECT payload_hash, metadata_json FROM audit_log
       WHERE scope_id = ? AND entry_type = 'evidence.archive' AND target_id = ?`,
      [f.scopeId, row.id],
    );
    const metadata = JSON.parse(entry?.metadata_json ?? "{}") as Record<string, unknown>;
    // Trimmed, and part of the signed payload preimage — not just metadata.
    expect(metadata.reason).toBe("superseded runbook v7");
    expect(metadata.archivedBy).toBe(f.human.principalId);
    expect(entry?.payload_hash).toBe(
      sha256Hex(
        canonicalize({
          scopeId: f.scopeId,
          evidenceId: row.id,
          action: "archive",
          reason: "superseded runbook v7",
        }),
      ),
    );
    // Without a reason the preimage stays byte-identical to the pre-D4 entry.
    const other = await record(f, "archivestation runbook v5 body", {
      sourceUri: "archive://runbooks/v5.md",
    });
    const untyped = f.engine.archiveEvidence(
      { scopeId: f.scopeId, evidenceId: other.id },
      f.human,
    );
    expect(untyped.archived).toBe(1);
    const otherEntry = f.engine.writeGateway.get<{
      payload_hash: string;
      metadata_json: string | null;
    }>(
      `SELECT payload_hash, metadata_json FROM audit_log
       WHERE scope_id = ? AND entry_type = 'evidence.archive' AND target_id = ?`,
      [f.scopeId, other.id],
    );
    expect(
      JSON.parse(otherEntry?.metadata_json ?? "{}") as Record<string, unknown>,
    ).not.toHaveProperty("reason");
    expect(otherEntry?.payload_hash).toBe(
      sha256Hex(canonicalize({ scopeId: f.scopeId, evidenceId: other.id, action: "archive" })),
    );
    // The prefix wrapper forwards the reason through the same trim + preimage.
    const ranged = await record(f, "archivestation ranged runbook", {
      sourceUri: "archive://range/v1.md",
    });
    const prefixed = f.engine.archiveBySourcePrefix(f.scopeId, "archive://range/", f.human, {
      reason: "  rotate runbooks  ",
    });
    expect(prefixed.archived).toBe(1);
    const prefixedEntry = f.engine.writeGateway.get<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM audit_log
       WHERE scope_id = ? AND entry_type = 'evidence.archive' AND target_id = ?`,
      [f.scopeId, ranged.id],
    );
    expect(
      (JSON.parse(prefixedEntry?.metadata_json ?? "{}") as Record<string, unknown>)["reason"],
    ).toBe("rotate runbooks");
    expectChainVerifies(f.engine);
  });

  test("archiveBySourcePrefix archives a range once and keeps support alive", async () => {
    const f = setup("scope:wave-d:archive-prefix");
    const rows = [
      await record(f, "archive prefix one", { sourceUri: "archive://src/one.md" }),
      await record(f, "archive prefix two", { sourceUri: "archive://src/two.md" }),
      await record(f, "archive prefix other", { sourceUri: "archive://other/one.md" }),
    ];
    const result = await f.engine.archiveBySourcePrefix(f.scopeId, "archive://src/", f.human);
    expect(result.archived).toBe(2);
    expect(result.evidenceIds.sort()).toEqual([rows[0]?.id as string, rows[1]?.id as string].sort());
    expect(evidenceStatus(f.engine, rows[2]?.id as string)).toBe("active");
    expect(isEvidenceStatusAlive("archived")).toBe(true);
    expect(
      count(f.engine, "SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ?", [f.scopeId]),
    ).toBe(0);
    expectChainVerifies(f.engine);
  });
});

// ---------------------------------------------------------------------------
// 4. v1 streaming import anchors + community summaries
// ---------------------------------------------------------------------------

describe("v1 streaming import", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function writeV1Directory(): string {
    const dir = mkdtempSync(join(tmpdir(), "cortex-wave-d-v1-"));
    dirs.push(dir);
    const ndjson = (rows: unknown[]): string =>
      rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({}));
    writeFileSync(
      join(dir, "documents.ndjson"),
      ndjson([{ id: "doc_1", content: "Onboarding handbook body." }]),
    );
    writeFileSync(
      join(dir, "chunks.ndjson"),
      ndjson([
        { id: "chunk_1", document_id: "doc_1", content: "Onboarding covers the first week." },
      ]),
    );
    writeFileSync(
      join(dir, "entities.ndjson"),
      ndjson([
        {
          id: "ent_1",
          name: "Onboarding",
          type: "Process",
          description: "Onboarding is the first-week process.",
          // No source refs: the importer falls back to the stream anchor.
        },
      ]),
    );
    writeFileSync(
      join(dir, "communities.ndjson"),
      ndjson([
        {
          id: "comm_1",
          name: "People Operations",
          summary: "People Operations covers onboarding and the release freeze.",
          members: ["Onboarding", "People Team"],
          source_chunk_ids: ["chunk_1"],
        },
      ]),
    );
    return dir;
  }

  test("stream anchors are archived by default and community summaries are populated", async () => {
    const f = setup("scope:wave-d:v1");
    const dir = writeV1Directory();
    const summary = await runStreamingV1Import(f.engine, dir, f.scopeId, f.human, {
      resume: false,
    });
    expect(summary.errors).toEqual([]);
    expect(summary.communities).toBe(1);

    const anchors = f.engine
      .listEvidence(f.scopeId, false, true)
      .filter((row: EvidenceRecord) => row.sourceClass === "v1_import");
    expect(anchors.length).toBeGreaterThan(0);
    for (const anchor of anchors) expect(anchor.status as string).toBe("archived");
    expect(
      f.engine
        .listEvidence(f.scopeId)
        .filter((row: EvidenceRecord) => row.sourceClass === "v1_import"),
    ).toHaveLength(0);

    // The entity belief fell back to the archived stream anchor and imported.
    const entityBelief = f.engine
      .listBeliefs(f.scopeId)
      .find((belief) => belief.claimKey === "entity:onboarding");
    expect(entityBelief).toBeDefined();
    const entityWhy = entityBelief
      ? f.engine.graphInspect(f.scopeId, { beliefId: entityBelief.id }).why
      : undefined;
    expect(
      entityWhy?.derivedFrom.some(
        (parent) => parent.parentType === "evidence" && parent.evidence?.status === "archived",
      ),
    ).toBe(true);

    // Imported beliefs are recallable; the anchors themselves are not.
    const recalled = await f.engine.recall({ scopeId: f.scopeId, query: "onboarding first week" });
    expect(recalled.items.some((item) => item.type === "belief")).toBe(true);
    expect(
      recalled.items.some(
        (item) =>
          item.type === "evidence" &&
          anchors.some((anchor) => anchor.id === item.id),
      ),
    ).toBe(false);

    // community_summaries + FTS are populated and point at the imported belief.
    const summaries = f.engine.enrichmentStore.listCommunitySummaries(f.scopeId);
    const people = summaries.find((row) => row.communityId === "v1:people operations");
    expect(people).toBeDefined();
    expect(people?.beliefId).toBeString();
    expect(people?.entityNames).toContain("People Team");
    const searched = f.engine.enrichmentStore.searchCommunitySummaries(
      f.scopeId,
      "People Operations",
    );
    expect(searched.some((row) => row.communityId === "v1:people operations")).toBe(true);
    const fts = f.engine.db
      .prepare(
        "SELECT COUNT(*) AS n FROM community_summaries_fts WHERE community_summaries_fts MATCH ?",
      )
      .get<{ n: number }>("operations");
    expect(Number(fts?.n ?? 0)).toBeGreaterThan(0);
    expectChainVerifies(f.engine);
  });

  test("keepStreamAnchors: true leaves the anchors active", async () => {
    const f = setup("scope:wave-d:v1-keep");
    const dir = writeV1Directory();
    await runStreamingV1Import(f.engine, dir, f.scopeId, f.human, {
      resume: false,
      keepStreamAnchors: true,
    });
    const activeAnchors = f.engine
      .listEvidence(f.scopeId)
      .filter((row: EvidenceRecord) => row.sourceClass === "v1_import");
    expect(activeAnchors.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 5. source filter + shredded minChars
// ---------------------------------------------------------------------------

describe("shared source-filter.ts and crypto-shredded minChars", () => {
  test("matchesSourcePrefix respects URI and path boundaries", () => {
    expect(matchesSourcePrefix("gitlab://org/repo-a", "gitlab://org/repo-a")).toBe(true);
    expect(matchesSourcePrefix("gitlab://org/repo-a/CHANGELOG.md", "gitlab://org/repo-a")).toBe(
      true,
    );
    expect(matchesSourcePrefix("gitlab://org/repo-ab/CHANGELOG.md", "gitlab://org/repo-a")).toBe(
      false,
    );
    expect(matchesSourcePrefix("gitlab://org/repo-a-extra", "gitlab://org/repo-a/")).toBe(false);
    expect(matchesSourcePrefix("upload://acme/agent-repo/file.md", "acme/agent-repo")).toBe(true);
    expect(matchesSourcePrefix("upload://acme/agent-repo-old/file.md", "acme/agent-repo")).toBe(
      false,
    );
    expect(matchesSourcePrefix("upload://acme/agent-repo-old/file.md", "acme/agent-repo/")).toBe(
      false,
    );
    expect(matchesSourcePrefix(undefined, "anything")).toBe(false);
  });

  test("parseSourceFilter dedupes, caps, accepts snake_case and rejects conflicts", () => {
    const parsed = parseSourceFilter({
      sourcePrefix: " gitlab://org/repo-a ",
      includeSourcePrefixes: ["gitlab://org/repo-a", "upload://docs"],
      exclude_source_prefixes: ["upload://docs/private", "upload://docs/private"],
    });
    expect(parsed.include).toEqual(["gitlab://org/repo-a", "upload://docs"]);
    expect(parsed.exclude).toEqual(["upload://docs/private"]);
    expect(parsed.include.length).toBeLessThanOrEqual(200);

    expect(() =>
      parseSourceFilter({
        includeSourcePrefixes: ["upload://docs"],
        excludeSourcePrefixes: ["upload://docs"],
      }),
    ).toThrow(CortexError);
    try {
      parseSourceFilter({
        includeSourcePrefixes: ["upload://docs"],
        excludeSourcePrefixes: ["upload://docs"],
      });
    } catch (error) {
      expect((error as CortexError).code).toBe("source_filter.conflict");
    }

    const many = parseSourceFilter({
      includeSourcePrefixes: Array.from({ length: 300 }, (_unused, index) => `upload://doc-${index}`),
    });
    expect(many.include).toHaveLength(200);
  });

  test("matchesSourceFilter: exclude wins, empty include means all", () => {
    const filter = parseSourceFilter({
      includeSourcePrefixes: ["gitlab://org"],
      excludeSourcePrefixes: ["gitlab://org/secret"],
    });
    expect(matchesSourceFilter("gitlab://org/repo", filter)).toBe(true);
    expect(matchesSourceFilter("gitlab://org/secret/repo", filter)).toBe(false);
    expect(matchesSourceFilter("upload://elsewhere", filter)).toBe(false);
    expect(matchesSourceFilter("upload://elsewhere", parseSourceFilter({}))).toBe(true);
    expect(
      matchesSourceFilter("upload://elsewhere", parseSourceFilter({ excludeSourcePrefixes: ["upload://"] })),
    ).toBe(false);
  });

  test("baseDocumentUri is exported and strips chunk/fragment addressing", () => {
    expect(baseDocumentUri("https://example.test/doc.md?part=2#chunk-3")).toBe(
      "https://example.test/doc.md",
    );
    expect(baseDocumentUri("https://example.test/doc.md?view=1#frag")).toBe(
      "https://example.test/doc.md?view=1",
    );
    expect(baseDocumentUri(undefined)).toBeUndefined();
  });

  test("minChars counts crypto-shredded chunks through metadata.contentBytes", async () => {
    const f = setup("scope:wave-d:minchars");
    const long = await record(
      f,
      "this shredded chunk is long enough to pass the minimum character filter",
    );
    const short = await record(f, "tiny");
    expect(
      count(f.engine, "SELECT COUNT(*) AS n FROM evidence WHERE id = ? AND content IS NULL", [
        long.id,
      ]),
    ).toBe(1);

    const queued = f.engine.enrichmentStore.listUnenrichedEvidenceIds(f.scopeId, { minChars: 20 });
    expect(queued.map((row) => row.id)).toContain(long.id);
    expect(queued.map((row) => row.id)).not.toContain(short.id);
  });

  test("malformed metadata_json never crashes the minChars queue", async () => {
    const f = setup("scope:wave-d:minchars-malformed");
    const shredded = await record(f, "a shredded chunk with malformed metadata JSON");
    f.engine.db
      .prepare("UPDATE evidence SET metadata_json = ? WHERE id = ?")
      .run("{not valid json", shredded.id);
    const queued = f.engine.enrichmentStore.listUnenrichedEvidenceIds(f.scopeId, { minChars: 10 });
    expect(queued.map((row) => row.id)).not.toContain(shredded.id);
    expect(evidenceStatus(f.engine, shredded.id)).toBe("active");
  });

  test("non-BMP prefix bounds match emoji paths; cryptoShred defaults to false", async () => {
    const f = setup("scope:wave-d:non-bmp-prefix");
    const emoji = await record(f, "emoji path is matched by the range bound", {
      sourceUri: "emoji://root/😀/file.md",
    });
    const other = await record(f, "other prefix stays untouched", {
      sourceUri: "emoji://other/😀/file.md",
    });
    const forgotten = f.engine.forgetBySourcePrefix(f.scopeId, "emoji://root/", f.human, {
      reason: "wave-d emoji prefix",
    });
    expect(forgotten.matched).toBe(1);
    expect(forgotten.retracted).toBe(1);
    expect(forgotten.evidenceIds).toEqual([emoji.id]);
    expect(evidenceStatus(f.engine, emoji.id)).toBe("retracted");
    expect(evidenceStatus(f.engine, other.id)).toBe("active");
    // Backward-compatible default: forgetBySourcePrefix does not crypto-shred.
    expect(f.engine.getEvidence(emoji.id)?.content).toContain("emoji path");
    const forgetAudit = f.engine.writeGateway
      .auditEntries(f.scopeId)
      .find((entry) => entry.entryType === "forget" && entry.targetId === emoji.id);
    expect(forgetAudit?.metadata?.cryptoShredded).toBe(false);

    const archiveA = await record(f, "archive emoji one", {
      sourceUri: "archiveemoji://root/😀/one.md",
    });
    const archived = await f.engine.archiveBySourcePrefix(f.scopeId, "archiveemoji://root/", f.human);
    expect(archived.archived).toBe(1);
    expect(archived.evidenceIds).toEqual([archiveA.id]);
    expectChainVerifies(f.engine);
  });

  test("forgetBySourcePrefix forwards cryptoShred: true", async () => {
    const f = setup("scope:wave-d:prefix-shred");
    const evidence = await record(f, "shred this prefix on forget", {
      sourceUri: "shred://root/file.md",
    });
    const result = f.engine.forgetBySourcePrefix(f.scopeId, "shred://root/", f.human, {
      reason: "wave-d shred",
      cryptoShred: true,
    });
    expect(result.retracted).toBe(1);
    expect(f.engine.getEvidence(evidence.id)?.content).toBeNull();
    const audit = f.engine.writeGateway
      .auditEntries(f.scopeId)
      .find((entry) => entry.entryType === "forget" && entry.targetId === evidence.id);
    expect(audit?.metadata?.cryptoShredded).toBe(true);
    expectChainVerifies(f.engine);
  });
});
