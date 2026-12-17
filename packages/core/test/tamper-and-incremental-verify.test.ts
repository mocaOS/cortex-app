/**
 * Wave 47 — belief integrity signing / tamper detection, verify timing
 * telemetry, and explicitly scoped incremental verification.
 *
 * Every negative case mutates a fresh fixture through raw SQLite and asserts
 * `verifyAuditChain()` rejects the mutation with a named diagnostic.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  canonicalize,
  generateKeypair,
  sha256Hex,
  signPayload,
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

const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
});

function setup(scopeId: string): Fixture {
  let clock = NOW;
  const engine = new CortexEngine({ now: () => clock });
  engines.push(engine);
  const human = generateKeypair(`human:${scopeId}`, "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: scopeId, name: "wave 47 tamper", kind: "team" }, human);
  return { engine, human, scopeId: scope.id, setClock: (value: number) => (clock = value) };
}

async function recordEvidence(
  fixture: Fixture,
  content: string,
  options: Partial<Parameters<CortexEngine["recordEvidence"]>[0]> = {},
): Promise<EvidenceRecord> {
  return fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      content,
      cryptoShred: false,
      ...options,
    },
    fixture.human,
  );
}

async function assertBelief(
  fixture: Fixture,
  evidenceId: string,
  claimKey = "tamper.claim",
  content = "the signed belief content",
) {
  return fixture.engine.assertBelief(
    {
      scopeId: fixture.scopeId,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidenceId],
    },
    fixture.human,
  );
}

function rawRow<T>(engine: CortexEngine, sql: string, params: unknown[] = []): T {
  const row = engine.db.prepare(sql).get<T>(...(params as never[]));
  if (!row) throw new Error(`expected row from ${sql}`);
  return row;
}

describe("positive control: full and incremental verification telemetry", () => {
  test("clean database passes full and incremental with timing and coverage populated", async () => {
    const f = setup("scope:wave47:positive");
    const e1 = await recordEvidence(f, "positive control evidence one", {
      integrity: "verified_internal",
    });
    await assertBelief(f, e1.id, "positive.claim", "positive control belief");
    const e2 = await recordEvidence(f, "positive control evidence two");
    f.engine.forget({ scopeId: f.scopeId, evidenceId: e2.id, reason: "positive tombstone" }, f.human);

    const full = f.engine.verifyAuditChain();
    expect(full.ok).toBe(true);
    expect(full.failures).toEqual([]);
    expect(full.mode).toBe("full");
    expect(full.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(full.phases.auditChainMs).toBeGreaterThanOrEqual(0);
    expect(full.phases.evidenceMs).toBeGreaterThanOrEqual(0);
    expect(full.phases.beliefsMs).toBeGreaterThanOrEqual(0);
    expect(full.phases.tombstonesMs).toBeGreaterThanOrEqual(0);
    expect(full.coverage.auditRowsChecked).toBe(full.auditEntries);
    expect(full.coverage.evidenceChecked).toBe(full.evidenceChecked);
    expect(full.coverage.beliefsChecked).toBe(full.beliefChecked);
    expect(full.coverage.tombstonesChecked).toBe(full.tombstoneChecked);
    expect(full.coverage.latestAuditSeq).toBeGreaterThan(0);
    expect(full.coverage.fullVerificationRequiredForHistoricalTamper).toBe(false);
    expect(full.coverage.sinceAuditSeq).toBeUndefined();

    const incremental = f.engine.verifyAuditChain({ mode: "incremental" });
    expect(incremental.ok).toBe(true);
    expect(incremental.failures).toEqual([]);
    expect(incremental.mode).toBe("incremental");
    expect(incremental.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(incremental.phases.auditChainMs).toBeGreaterThanOrEqual(0);
    expect(incremental.phases.evidenceMs).toBeGreaterThanOrEqual(0);
    expect(incremental.phases.beliefsMs).toBeGreaterThanOrEqual(0);
    expect(incremental.phases.tombstonesMs).toBeGreaterThanOrEqual(0);
    expect(incremental.coverage.sinceAuditSeq).toBe(0);
    expect(incremental.coverage.latestAuditSeq).toBe(full.coverage.latestAuditSeq);
    expect(incremental.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);

    // A second incremental run resumes from the persisted checkpoint.
    const again = f.engine.verifyAuditChain({ mode: "incremental" });
    expect(again.ok).toBe(true);
    expect(again.coverage.sinceAuditSeq).toBe(full.coverage.latestAuditSeq);
    expect(again.coverage.auditRowsChecked).toBeGreaterThanOrEqual(1);
    expect(again.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);
  });
});

describe("tamper matrix: every covered mutation fails verifyAuditChain()", () => {
  test("1. evidence content byte flip", async () => {
    const f = setup("scope:wave47:ev-content");
    const evidence = await recordEvidence(f, "immutable evidence payload keep-42");
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    f.engine.db
      .prepare("UPDATE evidence SET content = replace(content, 'keep-42', 'tamperm') WHERE id = ?")
      .run(evidence.id);

    const result = f.engine.verifyAuditChain();
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("evidence_payload_hash_mismatch");
    expect(result.failures.join("\n")).toContain(`evidence ${evidence.id}: content_hash mismatch`);
  });

  test("2. evidence integrity promotion", async () => {
    const f = setup("scope:wave47:ev-integrity");
    const evidence = await recordEvidence(f, "untrusted evidence record", {
      integrity: "untrusted_external",
    });
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    f.engine.db
      .prepare("UPDATE evidence SET integrity = 'trusted_human' WHERE id = ?")
      .run(evidence.id);

    const result = f.engine.verifyAuditChain();
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("evidence_signature_invalid");
    expect(result.failures.join("\n")).toContain(`evidence ${evidence.id}: signature invalid`);
  });

  test("3. evidence signature corruption", async () => {
    const f = setup("scope:wave47:ev-sig");
    const evidence = await recordEvidence(f, "evidence with a signed envelope");
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    f.engine.db
      .prepare("UPDATE evidence SET signature = ? WHERE id = ?")
      .run("00".repeat(64), evidence.id);

    const result = f.engine.verifyAuditChain();
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("evidence_signature_invalid");
  });

  test("4. belief content mutation", async () => {
    const f = setup("scope:wave47:belief-content");
    const evidence = await recordEvidence(f, "belief content root evidence");
    const belief = await assertBelief(f, evidence.id, "belief.content", "the original content");
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    f.engine.db
      .prepare("UPDATE beliefs SET content = 'the mutated contents' WHERE id = ?")
      .run(belief.id);

    const result = f.engine.verifyAuditChain();
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("belief_payload_hash_mismatch");
    expect(result.failures.join("\n")).toContain(`belief ${belief.id}: payload_hash mismatch`);
  });

  test("5. belief integrity promotion (signed row)", async () => {
    const f = setup("scope:wave47:belief-integrity");
    const evidence = await recordEvidence(f, "untrusted evidence parent", {
      integrity: "untrusted_external",
    });
    const belief = await assertBelief(f, evidence.id, "belief.integrity", "inherited integrity");
    expect(belief.integrity).toBe("untrusted_external");
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    // Partial row mutation: only `integrity` is changed directly in SQLite.
    f.engine.db
      .prepare("UPDATE beliefs SET integrity = 'trusted_human' WHERE id = ?")
      .run(belief.id);

    const promoted = f.engine.verifyAuditChain();
    expect(promoted.ok).toBe(false);
    expect(promoted.failures.join("\n")).toContain("belief_integrity_tampered");
    expect(promoted.failures.join("\n")).toContain(
      `belief ${belief.id}: integrity tampered (belief_integrity_tampered)`,
    );

    // Rewriting both `integrity` and `signed_integrity` must still fail the
    // signed payload preimage (the original preimage bound untrusted_external).
    f.engine.db
      .prepare("UPDATE beliefs SET signed_integrity = 'trusted_human' WHERE id = ?")
      .run(belief.id);
    const both = f.engine.verifyAuditChain();
    expect(both.ok).toBe(false);
    expect(both.failures.join("\n")).toContain("belief_payload_hash_mismatch");
  });

  test("6. belief integrity promotion (legacy row with signed_integrity NULL)", async () => {
    const f = setup("scope:wave47:legacy-integrity");
    const evidence = await recordEvidence(f, "legacy untrusted evidence parent", {
      integrity: "untrusted_external",
    });
    const belief = await assertBelief(f, evidence.id, "legacy.integrity", "legacy inherited integrity");

    // Rewrite the row into the pre-Wave-47 legacy envelope: payload_hash and
    // signature cover the legacy preimage without `integrity`, signed_integrity
    // is NULL. Verification must still pass cleanly.
    const row = rawRow<{
      scope_id: string;
      kind: "fact";
      claim_key: string;
      content: string;
      valid_at: number | null;
      invalid_at: number | null;
      builder_model: string | null;
      builder_endpoint: string | null;
    }>(f.engine, "SELECT * FROM beliefs WHERE id = ?", [belief.id]);
    const legacyPayloadHash = sha256Hex(
      canonicalize({
        scopeId: row.scope_id,
        kind: row.kind,
        claimKey: row.claim_key,
        content: row.content,
        derivedFrom: [evidence.id],
        validAt: row.valid_at ?? null,
        invalidAt: row.invalid_at ?? null,
        builderModel: row.builder_model ?? null,
        builderEndpoint: row.builder_endpoint ?? null,
      }),
    );
    const legacySignature = signPayload(legacyPayloadHash, f.human.privateKeyPem);
    f.engine.db
      .prepare(
        "UPDATE beliefs SET payload_hash = ?, signature = ?, signed_integrity = NULL WHERE id = ?",
      )
      .run(legacyPayloadHash, legacySignature, belief.id);

    const cleanLegacy = f.engine.verifyAuditChain();
    expect(cleanLegacy.ok).toBe(true);
    expect(cleanLegacy.failures).toEqual([]);

    // Direct promotion of a legacy row is caught by the equal-or-down
    // parent-evidence invariant even though the legacy preimage ignores integrity.
    f.engine.db
      .prepare("UPDATE beliefs SET integrity = 'trusted_human' WHERE id = ?")
      .run(belief.id);
    const tampered = f.engine.verifyAuditChain();
    expect(tampered.ok).toBe(false);
    expect(tampered.failures.join("\n")).toContain("belief_integrity_exceeds_parent_evidence");
    expect(tampered.failures.join("\n")).toContain(
      `belief ${belief.id}: integrity exceeds parent evidence (belief_integrity_exceeds_parent_evidence)`,
    );
  });

  test("7. belief payload_hash mismatch", async () => {
    const f = setup("scope:wave47:belief-hash");
    const evidence = await recordEvidence(f, "belief payload hash root");
    const belief = await assertBelief(f, evidence.id, "belief.hash", "payload hash bound content");
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    f.engine.db
      .prepare("UPDATE beliefs SET payload_hash = ? WHERE id = ?")
      .run("f".repeat(64), belief.id);

    const result = f.engine.verifyAuditChain();
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("belief_payload_hash_mismatch");
    expect(result.failures.join("\n")).toContain("belief_signature_invalid");
  });

  test("8. belief derivation edge removal / tamper", async () => {
    const f = setup("scope:wave47:belief-derivation");
    const evidence = await recordEvidence(f, "original derivation parent evidence");
    const forged = await recordEvidence(f, "forged replacement derivation parent");
    const belief = await assertBelief(f, evidence.id, "belief.derivation", "derived from one root");
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    f.engine.db.prepare("DELETE FROM derivations WHERE child_id = ?").run(belief.id);
    f.engine.db
      .prepare(
        `INSERT INTO derivations
           (child_id, parent_type, parent_id, edge_strength, scope_id, created_at, attached_after_sign)
         VALUES (?, 'evidence', ?, 'strict', ?, ?, 0)`,
      )
      .run(belief.id, forged.id, f.scopeId, NOW + 1);

    const result = f.engine.verifyAuditChain();
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain(`belief ${belief.id}: payload_hash mismatch`);
  });

  test("9. tombstone signature corruption", async () => {
    const f = setup("scope:wave47:tombstone");
    const evidence = await recordEvidence(f, "evidence to tombstone");
    const forgotten = f.engine.forget(
      { scopeId: f.scopeId, evidenceId: evidence.id, reason: "tamper test tombstone" },
      f.human,
    );
    expect(forgotten.tombstoneIds.length).toBeGreaterThan(0);
    const tombstoneId = forgotten.tombstoneIds[0] as string;
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    f.engine.db
      .prepare("UPDATE tombstones SET signature = ? WHERE id = ?")
      .run("00".repeat(64), tombstoneId);

    const result = f.engine.verifyAuditChain();
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("tombstone_signature_invalid");
    expect(result.failures.join("\n")).toContain(`tombstone ${tombstoneId}: signature invalid`);
  });

  test("10. audit log prev_hash and entry_hash breaks", async () => {
    const f = setup("scope:wave47:audit-chain");
    await recordEvidence(f, "audit chain first evidence");
    await recordEvidence(f, "audit chain second evidence");
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    f.engine.db
      .prepare("UPDATE audit_log SET prev_hash = ? WHERE seq = 2")
      .run("a".repeat(64));
    const prevBreak = f.engine.verifyAuditChain();
    expect(prevBreak.ok).toBe(false);
    expect(prevBreak.failures.join("\n")).toContain("audit 2: prev_hash mismatch");
    expect(prevBreak.failures.join("\n")).toContain("audit_prev_hash_mismatch");

    const f2 = setup("scope:wave47:audit-entry-hash");
    await recordEvidence(f2, "audit entry hash evidence");
    f2.engine.db
      .prepare("UPDATE audit_log SET entry_hash = ? WHERE seq = 1")
      .run("b".repeat(64));
    const entryBreak = f2.engine.verifyAuditChain();
    expect(entryBreak.ok).toBe(false);
    expect(entryBreak.failures.join("\n")).toContain("audit 1: entry_hash mismatch");
    expect(entryBreak.failures.join("\n")).toContain("audit_entry_hash_mismatch");
  });

  test("11. incremental checkpoint hash mismatch fails closed on rewritten history", async () => {
    const f = setup("scope:wave47:checkpoint-mismatch");
    const evidence = await recordEvidence(f, "checkpoint history evidence");
    await assertBelief(f, evidence.id, "checkpoint.claim", "checkpoint history belief");

    const initial = f.engine.verifyAuditChain({ mode: "incremental" });
    expect(initial.ok).toBe(true);
    const checkpointSeq = initial.coverage.latestAuditSeq;
    expect(checkpointSeq).toBeGreaterThan(0);

    // Rewrite the audit row the checkpoint pinned.
    f.engine.db
      .prepare("UPDATE audit_log SET entry_hash = ? WHERE seq = ?")
      .run("c".repeat(64), checkpointSeq);

    const rewritten = f.engine.verifyAuditChain({ mode: "incremental" });
    expect(rewritten.ok).toBe(false);
    expect(rewritten.mode).toBe("incremental");
    expect(rewritten.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);
    expect(rewritten.failures.join("\n")).toContain("checkpoint_hash_mismatch");

    // Same fail-closed behavior with an explicit sinceSeq equal to the pinned seq.
    const explicit = f.engine.verifyAuditChain({
      mode: "incremental",
      sinceSeq: checkpointSeq,
    });
    expect(explicit.ok).toBe(false);
    expect(explicit.failures.join("\n")).toContain("checkpoint_hash_mismatch");
  });

  test("12. incremental verify catches new post-checkpoint tamper with honest coverage", async () => {
    const f = setup("scope:wave47:incremental-tamper");
    const e1 = await recordEvidence(f, "pre-checkpoint evidence");
    await assertBelief(f, e1.id, "pre.checkpoint", "pre-checkpoint belief");
    const first = f.engine.verifyAuditChain({ mode: "incremental" });
    expect(first.ok).toBe(true);
    const checkpointSeq = first.coverage.latestAuditSeq;
    expect(checkpointSeq).toBeGreaterThan(0);

    f.setClock(NOW + 10_000);
    const e2 = await recordEvidence(f, "post-checkpoint evidence", {
      integrity: "untrusted_external",
    });
    const newBelief = await assertBelief(f, e2.id, "post.checkpoint", "post-checkpoint belief");
    f.engine.db
      .prepare("UPDATE beliefs SET integrity = 'trusted_human' WHERE id = ?")
      .run(newBelief.id);

    const result = f.engine.verifyAuditChain({ mode: "incremental" });
    expect(result.ok).toBe(false);
    expect(result.mode).toBe("incremental");
    expect(result.coverage.sinceAuditSeq).toBe(checkpointSeq);
    expect(result.coverage.latestAuditSeq).toBeGreaterThan(checkpointSeq);
    expect(result.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);
    expect(result.coverage.auditRowsChecked).toBeLessThan(result.auditEntries);
    expect(result.coverage.auditRowsChecked).toBeGreaterThan(0);
    expect(result.failures.join("\n")).toContain(
      `belief ${newBelief.id}: integrity tampered (belief_integrity_tampered)`,
    );
    // The historical pre-checkpoint evidence was not re-checked.
    expect(result.evidenceChecked).toBe(1);
    expect(result.beliefChecked).toBe(1);

    // Explicit sinceSeq selects the same new slice.
    const explicit = f.engine.verifyAuditChain({
      mode: "incremental",
      sinceSeq: checkpointSeq,
    });
    expect(explicit.ok).toBe(false);
    expect(explicit.coverage.sinceAuditSeq).toBe(checkpointSeq);
    expect(explicit.failures.join("\n")).toContain("belief_integrity_tampered");
  });
});
