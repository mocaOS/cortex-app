/**
 * Source freshness receipts, rename-safe reconciliation and churn oracle.
 *
 * Positive and adversarial coverage for:
 * - signed, content-addressed sync receipts and monotonic freshness epochs,
 * - recall-visible freshness tags (fresh/stale/partial_sweep/access_revoked),
 * - pure-rename `supersede_move` without value-keyed tombstones,
 * - genuine deletions vs fail-closed partial/aborted/revoked/truncated sweeps,
 * - deterministic churn oracle across create, edit, rename, delete, partial
 *   sweep, credential revocation and recovery.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexError,
  generateKeypair,
  sha256Hex,
} from "@mocaos/cortex-core";

import {
  DEFAULT_SOURCE_STALE_AFTER_MS,
  SourceFreshnessLedger,
  buildSourceSyncReceipt,
  evaluateSourceFreshness,
  evaluateSourceFreshnessDetail,
  planRenameSafeSyncOperations,
  runSourceChurnOracle,
  verifySourceSyncReceipt,
} from "../src/p70-source-freshness.ts";
import type {
  BuildSourceSyncReceiptInput,
  DeferAbsenceReason,
  ObservedSourceDocument,
  PriorSourceDocument,
  SourceFreshnessTag,
  SourceSyncReceipt,
  SourceSyncStatus,
} from "../src/p70-source-freshness.ts";

const BASE_TIME = 1_700_000_000_000;
const SCOPE_ID = "scope_p70_source_freshness";

function expectCortexErrorCode(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CortexError);
  expect((thrown as CortexError).code).toBe(code);
}

function receiptInput(
  overrides: Partial<BuildSourceSyncReceiptInput> = {},
): BuildSourceSyncReceiptInput {
  return {
    sourceId: "conn_alpha",
    scopeId: SCOPE_ID,
    epoch: 1,
    cursor: "cursor-1",
    itemsSeen: 10,
    itemsUpdated: 3,
    itemsRemoved: 1,
    status: "complete",
    completedAt: BASE_TIME,
    staleAfterMs: 60_000,
    ...overrides,
  };
}

function makeReceipt(overrides: Partial<BuildSourceSyncReceiptInput> = {}): SourceSyncReceipt {
  return buildSourceSyncReceipt(receiptInput(overrides));
}

describe("signed source-sync receipts", () => {
  test("builds deterministic, content-addressed receipts and verifies signatures", () => {
    const signer = generateKeypair("service:connector-sync", "service");
    const input = receiptInput({ signer });
    const first = buildSourceSyncReceipt(input);
    const second = buildSourceSyncReceipt({ ...input });

    expect(first).toEqual(second);
    expect(first.receiptDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.signedBy).toBe(signer.principalId);
    expect(first.signerKeyId).toBe(signer.keyId);
    expect(typeof first.signature).toBe("string");
    expect(first.signature?.length).toBeGreaterThan(0);

    expect(verifySourceSyncReceipt(first)).toBe(true);
    expect(verifySourceSyncReceipt(first, signer.publicKeyPem)).toBe(true);

    // Digest binds every receipt tuple field.
    expect(makeReceipt({ itemsSeen: 11 }).receiptDigest).not.toBe(makeReceipt().receiptDigest);
    expect(makeReceipt({ status: "partial" }).receiptDigest).not.toBe(makeReceipt().receiptDigest);
    expect(makeReceipt({ epoch: 2 }).receiptDigest).not.toBe(makeReceipt().receiptDigest);
    expect(makeReceipt({ cursor: null }).receiptDigest).not.toBe(makeReceipt().receiptDigest);
    expect(makeReceipt({ completedAt: BASE_TIME + 1 }).receiptDigest).not.toBe(
      makeReceipt().receiptDigest,
    );
    expect(makeReceipt({ staleAfterMs: 60_001 }).receiptDigest).not.toBe(
      makeReceipt().receiptDigest,
    );

    // Unsigned receipt is digest-valid but fails key-bound verification.
    const unsigned = makeReceipt();
    expect(unsigned.signature).toBeUndefined();
    expect(verifySourceSyncReceipt(unsigned)).toBe(true);
    expect(verifySourceSyncReceipt(unsigned, signer.publicKeyPem)).toBe(false);
  });

  test("tampering with any bound field or signature fails closed", () => {
    const signer = generateKeypair("service:connector-sync", "service");
    const receipt = makeReceipt({ signer });

    const tamperedCount = { ...receipt, itemsUpdated: receipt.itemsUpdated + 1 };
    expect(verifySourceSyncReceipt(tamperedCount)).toBe(false);
    expect(verifySourceSyncReceipt(tamperedCount, signer.publicKeyPem)).toBe(false);

    const tamperedCursor = { ...receipt, cursor: "cursor-other" };
    expect(verifySourceSyncReceipt(tamperedCursor)).toBe(false);

    const tamperedStatus = { ...receipt, status: "partial" as SourceSyncStatus };
    expect(verifySourceSyncReceipt(tamperedStatus)).toBe(false);

    const badDigest = { ...receipt, receiptDigest: "0".repeat(64) };
    expect(verifySourceSyncReceipt(badDigest)).toBe(false);

    const badSignature = { ...receipt, signature: "ab".repeat(64) };
    expect(verifySourceSyncReceipt(badSignature)).toBe(true);
    expect(verifySourceSyncReceipt(badSignature, signer.publicKeyPem)).toBe(false);

    const missingSignature = { ...receipt };
    delete missingSignature.signature;
    expect(verifySourceSyncReceipt(missingSignature)).toBe(false);

    const otherSigner = generateKeypair("service:other", "service");
    expect(verifySourceSyncReceipt(receipt, otherSigner.publicKeyPem)).toBe(false);
    expect(verifySourceSyncReceipt(null)).toBe(false);
    expect(verifySourceSyncReceipt(undefined)).toBe(false);
  });

  test("rejects malformed receipt inputs with invalid_request", () => {
    expectCortexErrorCode(() => makeReceipt({ sourceId: "" }), "invalid_request");
    expectCortexErrorCode(() => makeReceipt({ scopeId: "   " }), "invalid_request");
    expectCortexErrorCode(() => makeReceipt({ epoch: -1 }), "invalid_request");
    expectCortexErrorCode(() => makeReceipt({ epoch: 1.5 }), "invalid_request");
    expectCortexErrorCode(() => makeReceipt({ itemsSeen: -1 }), "invalid_request");
    expectCortexErrorCode(() => makeReceipt({ itemsUpdated: 0.5 }), "invalid_request");
    expectCortexErrorCode(() => makeReceipt({ itemsRemoved: Number.NaN }), "invalid_request");
    expectCortexErrorCode(
      () => makeReceipt({ status: "ok" as unknown as SourceSyncStatus }),
      "invalid_request",
    );
    expectCortexErrorCode(() => makeReceipt({ completedAt: -1 }), "invalid_request");
    expectCortexErrorCode(() => makeReceipt({ staleAfterMs: -5 }), "invalid_request");
    expectCortexErrorCode(
      () => makeReceipt({ cursor: 17 as unknown as string }),
      "invalid_request",
    );
    expectCortexErrorCode(
      () => buildSourceSyncReceipt(null as unknown as BuildSourceSyncReceiptInput),
      "invalid_request",
    );
  });
});

describe("evaluateSourceFreshness", () => {
  test("maps complete receipts to fresh until the stale boundary, then stale", () => {
    const receipt = makeReceipt({ completedAt: BASE_TIME, staleAfterMs: 5_000 });
    expect(evaluateSourceFreshness(receipt, BASE_TIME)).toBe("fresh");
    expect(evaluateSourceFreshness(receipt, BASE_TIME + 4_999)).toBe("fresh");
    expect(evaluateSourceFreshness(receipt, BASE_TIME + 5_000)).toBe("stale");
    expect(evaluateSourceFreshness(receipt, BASE_TIME + 5_001)).toBe("stale");

    const freshDetail = evaluateSourceFreshnessDetail(receipt, BASE_TIME + 100);
    expect(freshDetail.tag).toBe("fresh");
    expect(freshDetail.valid).toBe(true);
    expect(freshDetail.ageMs).toBe(100);
    expect(freshDetail.staleAt).toBe(BASE_TIME + 5_000);
    expect(freshDetail.completeCurrent).toBe(true);
    expect(freshDetail.stale).toBe(false);
    expect(freshDetail.reasons).toContain("complete_and_current");

    const staleDetail = evaluateSourceFreshnessDetail(receipt, BASE_TIME + 5_000);
    expect(staleDetail.tag).toBe("stale");
    expect(staleDetail.stale).toBe(true);
    expect(staleDetail.completeCurrent).toBe(false);
    expect(staleDetail.reasons).toContain("stale_after_ms_elapsed");
  });

  test("never mistakes partial, errored, revoked or missing state for fresh", () => {
    const partial = makeReceipt({ status: "partial" });
    expect(evaluateSourceFreshness(partial, BASE_TIME)).toBe("partial_sweep");
    expect(evaluateSourceFreshness(partial, BASE_TIME + 999_999)).toBe("partial_sweep");
    const partialDetail = evaluateSourceFreshnessDetail(partial, BASE_TIME);
    expect(partialDetail.truncated).toBe(true);
    expect(partialDetail.completeCurrent).toBe(false);
    expect(partialDetail.reasons).toContain("truncated_sweep");

    const revoked = makeReceipt({ status: "auth_revoked" });
    expect(evaluateSourceFreshness(revoked, BASE_TIME)).toBe("access_revoked");
    expect(evaluateSourceFreshness(revoked, BASE_TIME + 9_999_999)).toBe("access_revoked");
    const revokedDetail = evaluateSourceFreshnessDetail(revoked, BASE_TIME);
    expect(revokedDetail.accessRevoked).toBe(true);
    expect(revokedDetail.completeCurrent).toBe(false);
    expect(revokedDetail.reasons).toContain("credentials_revoked");

    const errored = makeReceipt({ status: "error", completedAt: BASE_TIME });
    expect(evaluateSourceFreshness(errored, BASE_TIME)).toBe("stale");
    const errorDetail = evaluateSourceFreshnessDetail(errored, BASE_TIME);
    expect(errorDetail.reasons).toContain("last_sync_errored");

    expect(evaluateSourceFreshness(null, BASE_TIME)).toBe("stale");
    expect(evaluateSourceFreshness(undefined, BASE_TIME)).toBe("stale");
    const missingDetail = evaluateSourceFreshnessDetail(undefined, BASE_TIME);
    expect(missingDetail.valid).toBe(false);
    expect(missingDetail.stale).toBe(true);
    expect(missingDetail.reasons).toContain("missing_receipt");

    const invalidNow = evaluateSourceFreshness(makeReceipt(), Number.NaN);
    expect(invalidNow).toBe("stale");
    const badReceipt = {
      ...makeReceipt(),
      completedAt: Number.NaN,
    } as SourceSyncReceipt;
    expect(evaluateSourceFreshness(badReceipt, BASE_TIME)).toBe("stale");
    expect(evaluateSourceFreshnessDetail(badReceipt, BASE_TIME).valid).toBe(false);
  });
});

describe("SourceFreshnessLedger", () => {
  test("records signed receipts with monotonic epochs and recall metadata", () => {
    const signer = generateKeypair("service:ledger", "service");
    let now = BASE_TIME;
    const ledger = new SourceFreshnessLedger({
      signer,
      defaultStaleAfterMs: 30_000,
      now: () => now,
    });

    expect(ledger.evaluate("conn_alpha", now)).toBe("stale");
    expect(ledger.latest("conn_alpha")).toBeUndefined();
    expect(ledger.nextEpoch("conn_alpha")).toBe(1);
    expect(ledger.recallMetadata("conn_alpha", now)).toMatchObject({
      sourceId: "conn_alpha",
      scopeId: null,
      epoch: null,
      freshnessTag: "stale",
      completeCurrent: false,
      receiptDigest: null,
      signed: false,
    });

    const first = ledger.recordSync({
      sourceId: "conn_alpha",
      scopeId: SCOPE_ID,
      cursor: "cursor-1",
      itemsSeen: 5,
      itemsUpdated: 2,
      itemsRemoved: 0,
      status: "complete",
    });
    expect(first.epoch).toBe(1);
    expect(first.completedAt).toBe(BASE_TIME);
    expect(first.staleAfterMs).toBe(30_000);
    expect(first.signedBy).toBe(signer.principalId);
    expect(verifySourceSyncReceipt(first, signer.publicKeyPem)).toBe(true);
    expect(ledger.evaluate("conn_alpha", now)).toBe("fresh");
    expect(ledger.recallMetadata("conn_alpha", now + 1_000)).toMatchObject({
      sourceId: "conn_alpha",
      scopeId: SCOPE_ID,
      epoch: 1,
      freshnessTag: "fresh",
      completeCurrent: true,
      staleAt: BASE_TIME + 30_000,
      ageMs: 1_000,
      cursor: "cursor-1",
      receiptDigest: first.receiptDigest,
      signed: true,
    });

    now += 10_000;
    const second = ledger.recordSync({
      sourceId: "conn_alpha",
      scopeId: SCOPE_ID,
      cursor: "cursor-2",
      itemsSeen: 7,
      itemsUpdated: 3,
      itemsRemoved: 1,
      status: "partial",
      staleAfterMs: 60_000,
    });
    expect(second.epoch).toBe(2);
    expect(ledger.nextEpoch("conn_alpha")).toBe(3);
    expect(ledger.evaluate("conn_alpha", now)).toBe("partial_sweep");
    expect(ledger.history("conn_alpha").map((receipt) => receipt.epoch)).toEqual([1, 2]);
    expect(ledger.latest("conn_alpha")?.receiptDigest).toBe(second.receiptDigest);
    expect(ledger.verifyAll(signer.publicKeyPem)).toEqual({
      ok: true,
      checked: 2,
      failures: [],
    });

    now += 100_000;
    const recovered = ledger.recordSync({
      sourceId: "conn_alpha",
      scopeId: SCOPE_ID,
      cursor: "cursor-3",
      itemsSeen: 7,
      itemsUpdated: 0,
      itemsRemoved: 0,
      status: "complete",
    });
    expect(recovered.epoch).toBe(3);
    expect(ledger.evaluate("conn_alpha", now)).toBe("fresh");
  });

  test("rejects regressing/conflicting epochs, scope changes and tampered receipts", () => {
    const signer = generateKeypair("service:ledger", "service");
    const ledger = new SourceFreshnessLedger({ signer });
    const first = ledger.recordSync({
      sourceId: "conn_alpha",
      scopeId: SCOPE_ID,
      epoch: 5,
      cursor: null,
      itemsSeen: 1,
      itemsUpdated: 1,
      itemsRemoved: 0,
      status: "complete",
      completedAt: BASE_TIME,
    });
    expect(first.epoch).toBe(5);
    expect(ledger.nextEpoch("conn_alpha")).toBe(6);

    expectCortexErrorCode(
      () =>
        ledger.recordSync({
          sourceId: "conn_alpha",
          scopeId: SCOPE_ID,
          epoch: 4,
          cursor: null,
          itemsSeen: 1,
          itemsUpdated: 1,
          itemsRemoved: 0,
          status: "complete",
          completedAt: BASE_TIME + 1,
        }),
      "conflict",
    );

    expectCortexErrorCode(
      () =>
        ledger.recordSync({
          sourceId: "conn_alpha",
          scopeId: SCOPE_ID,
          epoch: 5,
          cursor: "different-cursor",
          itemsSeen: 2,
          itemsUpdated: 1,
          itemsRemoved: 0,
          status: "complete",
          completedAt: BASE_TIME + 1,
        }),
      "conflict",
    );

    // Idempotent replay of the exact receipt is accepted without duplication.
    expect(ledger.recordReceipt(first)).toEqual(first);
    expect(ledger.history("conn_alpha")).toHaveLength(1);

    expectCortexErrorCode(
      () =>
        ledger.recordSync({
          sourceId: "conn_alpha",
          scopeId: "scope_other",
          epoch: 6,
          cursor: null,
          itemsSeen: 1,
          itemsUpdated: 1,
          itemsRemoved: 0,
          status: "complete",
          completedAt: BASE_TIME + 2,
        }),
      "conflict",
    );

    const tampered = { ...first, itemsSeen: first.itemsSeen + 1 };
    expectCortexErrorCode(() => ledger.recordReceipt(tampered), "invalid_request");

    const badSignature = { ...first, signature: "00".repeat(64) };
    expectCortexErrorCode(() => ledger.recordReceipt(badSignature), "invalid_request");

    expectCortexErrorCode(
      () => new SourceFreshnessLedger({ defaultStaleAfterMs: -1 }),
      "invalid_request",
    );
    expectCortexErrorCode(
      () =>
        new SourceFreshnessLedger({
          now: "not-a-function" as unknown as () => number,
        }),
      "invalid_request",
    );
  });

  test("lists latest receipts by scope in stable source order", () => {
    const ledger = new SourceFreshnessLedger({ now: () => BASE_TIME });
    for (const [sourceId, scopeId] of [
      ["conn_beta", SCOPE_ID],
      ["conn_alpha", SCOPE_ID],
      ["conn_gamma", "scope_other"],
    ] as const) {
      ledger.recordSync({
        sourceId,
        scopeId,
        cursor: null,
        itemsSeen: 1,
        itemsUpdated: 0,
        itemsRemoved: 0,
        status: "complete",
        completedAt: BASE_TIME,
      });
    }
    expect(ledger.listLatest().map((receipt) => receipt.sourceId)).toEqual([
      "conn_alpha",
      "conn_beta",
      "conn_gamma",
    ]);
    expect(ledger.listLatest(SCOPE_ID).map((receipt) => receipt.sourceId)).toEqual([
      "conn_alpha",
      "conn_beta",
    ]);
    expect(ledger.listLatest("scope_other").map((receipt) => receipt.sourceId)).toEqual([
      "conn_gamma",
    ]);
    // histories are defensive copies
    const history = ledger.history("conn_alpha");
    history.push(history[0] as SourceSyncReceipt);
    expect(ledger.history("conn_alpha")).toHaveLength(1);
  });
});

describe("planRenameSafeSyncOperations", () => {
  const alphaOldUri = "drive://vault/alpha.md";
  const alphaNewUri = "drive://vault/archive/alpha.md";
  const betaUri = "drive://vault/beta.md";
  const gammaUri = "drive://vault/gamma.md";
  const hashAlphaV1 = sha256Hex("alpha-v1");
  const hashAlphaV2 = sha256Hex("alpha-v2");
  const hashBetaV1 = sha256Hex("beta-v1");
  const hashGammaV1 = sha256Hex("gamma-v1");

  const alphaV1: PriorSourceDocument = {
    externalId: "ext_alpha",
    sourceUri: alphaOldUri,
    contentHash: hashAlphaV1,
    revision: "rev-1",
  };
  const betaV1: PriorSourceDocument = {
    externalId: "ext_beta",
    sourceUri: betaUri,
    contentHash: hashBetaV1,
    revision: "rev-beta-1",
  };

  test("creates, updates and leaves unchanged documents untouched without tombstones", () => {
    const created = planRenameSafeSyncOperations({
      prior: [],
      observed: [
        {
          externalId: "ext_alpha",
          sourceUri: alphaOldUri,
          contentHash: hashAlphaV1,
          revision: "rev-1",
        },
      ],
      sweepStatus: "complete",
    });
    expect(created.completeSweep).toBe(true);
    expect(created.failClosed).toBe(false);
    expect(created.counts).toEqual({
      untouched: 0,
      created: 1,
      updated: 0,
      moved: 0,
      withdrawn: 0,
      deferred: 0,
    });
    expect(created.operations).toEqual([
      {
        kind: "record",
        externalId: "ext_alpha",
        sourceUri: alphaOldUri,
        contentHash: hashAlphaV1,
        revision: "rev-1",
      },
    ]);

    const unchanged = planRenameSafeSyncOperations({
      prior: [alphaV1],
      observed: [
        {
          externalId: "ext_alpha",
          sourceUri: alphaOldUri,
          contentHash: hashAlphaV1,
          revision: "rev-1",
        },
      ],
      sweepStatus: "complete",
    });
    expect(unchanged.operations).toEqual([]);
    expect(unchanged.counts.untouched).toBe(1);

    const updated = planRenameSafeSyncOperations({
      prior: [alphaV1],
      observed: [
        {
          externalId: "ext_alpha",
          sourceUri: alphaOldUri,
          contentHash: hashAlphaV2,
          revision: "rev-2",
        },
      ],
      sweepStatus: "complete",
    });
    expect(updated.operations).toEqual([
      {
        kind: "update",
        externalId: "ext_alpha",
        priorExternalId: "ext_alpha",
        sourceUri: alphaOldUri,
        contentHash: hashAlphaV2,
        priorContentHash: hashAlphaV1,
        priorRevision: "rev-1",
        revision: "rev-2",
        supersedePrior: true,
        writeValueTombstone: false,
      },
    ]);
    expect(updated.counts.updated).toBe(1);
    expect(updated.counts.withdrawn).toBe(0);
  });

  test("pure rename emits supersede_move linked to prior revision with no value tombstone", () => {
    const plan = planRenameSafeSyncOperations({
      prior: [alphaV1],
      observed: [
        {
          externalId: "ext_alpha",
          sourceUri: alphaNewUri,
          contentHash: hashAlphaV1,
          revision: "rev-1",
        },
      ],
      sweepStatus: "complete",
    });
    expect(plan.completeSweep).toBe(true);
    expect(plan.failClosed).toBe(false);
    expect(plan.counts).toEqual({
      untouched: 0,
      created: 0,
      updated: 0,
      moved: 1,
      withdrawn: 0,
      deferred: 0,
    });
    expect(plan.operations).toEqual([
      {
        kind: "supersede_move",
        externalId: "ext_alpha",
        priorExternalId: "ext_alpha",
        fromSourceUri: alphaOldUri,
        toSourceUri: alphaNewUri,
        contentHash: hashAlphaV1,
        priorContentHash: hashAlphaV1,
        priorRevision: "rev-1",
        revision: "rev-1",
        linkedRevision: "rev-1",
        contentIdentical: true,
        linkPriorRevision: true,
        retireOldUri: "supersede",
        writeValueTombstone: false,
        tombstone: false,
      },
    ]);
    expect(plan.operations.some((operation) => operation.kind === "withdraw")).toBe(false);
  });

  test("detects pure rename even when upstream assigns a new externalId", () => {
    const plan = planRenameSafeSyncOperations({
      prior: [
        {
          externalId: "ext_old",
          sourceUri: alphaOldUri,
          contentHash: hashAlphaV1,
        },
      ],
      observed: [
        {
          externalId: "ext_new",
          sourceUri: alphaNewUri,
          contentHash: hashAlphaV1,
          revision: "rev-9",
        },
      ],
      sweepStatus: "complete",
    });
    expect(plan.operations).toHaveLength(1);
    const move = plan.operations[0];
    expect(move?.kind).toBe("supersede_move");
    if (move?.kind === "supersede_move") {
      expect(move.priorExternalId).toBe("ext_old");
      expect(move.externalId).toBe("ext_new");
      expect(move.fromSourceUri).toBe(alphaOldUri);
      expect(move.toSourceUri).toBe(alphaNewUri);
      expect(move.contentIdentical).toBe(true);
      // Without a prior revision, linkage falls back to the prior content hash.
      expect(move.linkedRevision).toBe(hashAlphaV1);
      expect(move.writeValueTombstone).toBe(false);
      expect(move.tombstone).toBe(false);
    }
    expect(plan.counts.moved).toBe(1);
    expect(plan.counts.withdrawn).toBe(0);
  });

  test("rename with an edit uses supersede_move without tombstoning old text", () => {
    const plan = planRenameSafeSyncOperations({
      prior: [alphaV1],
      observed: [
        {
          externalId: "ext_alpha",
          sourceUri: alphaNewUri,
          contentHash: hashAlphaV2,
          revision: "rev-2",
        },
      ],
      sweepStatus: "complete",
    });
    expect(plan.operations).toHaveLength(1);
    const move = plan.operations[0];
    expect(move?.kind).toBe("supersede_move");
    if (move?.kind === "supersede_move") {
      expect(move.contentIdentical).toBe(false);
      expect(move.priorContentHash).toBe(hashAlphaV1);
      expect(move.contentHash).toBe(hashAlphaV2);
      expect(move.linkedRevision).toBe("rev-1");
      expect(move.writeValueTombstone).toBe(false);
      expect(move.retireOldUri).toBe("supersede");
    }
  });

  test("complete sweep withdraws genuine deletions with a tombstone", () => {
    const plan = planRenameSafeSyncOperations({
      prior: [alphaV1, betaV1],
      observed: [
        {
          externalId: "ext_beta",
          sourceUri: betaUri,
          contentHash: hashBetaV1,
          revision: "rev-beta-1",
        },
      ],
      sweepStatus: "complete",
    });
    expect(plan.completeSweep).toBe(true);
    expect(plan.counts).toEqual({
      untouched: 1,
      created: 0,
      updated: 0,
      moved: 0,
      withdrawn: 1,
      deferred: 0,
    });
    expect(plan.operations).toEqual([
      {
        kind: "withdraw",
        externalId: "ext_alpha",
        sourceUri: alphaOldUri,
        contentHash: hashAlphaV1,
        reason: "genuine_delete",
        retireOldUri: "forget_exact_uri",
        writeValueTombstone: true,
        tombstone: true,
      },
    ]);
  });

  test("plans mixed churn deterministically with moves before withdrawals", () => {
    const prior: PriorSourceDocument[] = [
      { ...alphaV1 },
      betaV1,
      {
        externalId: "ext_gamma",
        sourceUri: gammaUri,
        contentHash: hashGammaV1,
        revision: "rev-gamma-1",
      },
    ];
    const observed: ObservedSourceDocument[] = [
      {
        externalId: "ext_alpha",
        sourceUri: alphaNewUri,
        contentHash: hashAlphaV1,
        revision: "rev-1",
      },
      {
        externalId: "ext_gamma",
        sourceUri: gammaUri,
        contentHash: hashGammaV1,
        revision: "rev-gamma-1",
      },
      {
        externalId: "ext_delta",
        sourceUri: "drive://vault/delta.md",
        contentHash: sha256Hex("delta-v1"),
        revision: "rev-delta-1",
      },
    ];

    const plan = planRenameSafeSyncOperations({
      prior,
      observed,
      sweepStatus: "complete",
    });
    expect(plan.operations.map((operation) => operation.kind)).toEqual([
      "supersede_move",
      "record",
      "withdraw",
    ]);
    expect(plan.counts).toEqual({
      untouched: 1,
      created: 1,
      updated: 0,
      moved: 1,
      withdrawn: 1,
      deferred: 0,
    });

    // Input order does not affect the deterministic plan.
    const reversed = planRenameSafeSyncOperations({
      prior: [...prior].reverse(),
      observed: [...observed].reverse(),
      sweepStatus: "complete",
    });
    expect(reversed).toEqual(plan);

    // Only the genuine deletion is tombstoned; the moved hash stays writable.
    const withdraw = plan.operations.find((operation) => operation.kind === "withdraw");
    expect(withdraw?.kind).toBe("withdraw");
    if (withdraw?.kind === "withdraw") {
      expect(withdraw.contentHash).toBe(hashBetaV1);
    }
  });

  test("duplicate content hashes pair one-to-one deterministically", () => {
    const duplicateHash = sha256Hex("same-template");
    const prior: PriorSourceDocument[] = [
      {
        externalId: "ext_one",
        sourceUri: "drive://vault/old-2.md",
        contentHash: duplicateHash,
        revision: "r1",
      },
      {
        externalId: "ext_two",
        sourceUri: "drive://vault/old-1.md",
        contentHash: duplicateHash,
        revision: "r2",
      },
    ];
    const observed: ObservedSourceDocument[] = [
      {
        externalId: "ext_three",
        sourceUri: "drive://vault/new-2.md",
        contentHash: duplicateHash,
        revision: "r1",
      },
      {
        externalId: "ext_four",
        sourceUri: "drive://vault/new-1.md",
        contentHash: duplicateHash,
        revision: "r2",
      },
    ];

    const plan = planRenameSafeSyncOperations({
      prior,
      observed,
      sweepStatus: "complete",
    });
    expect(plan.counts.moved).toBe(2);
    expect(plan.counts.withdrawn).toBe(0);
    expect(plan.counts.created).toBe(0);
    const moves = plan.operations.filter(
      (operation) => operation.kind === "supersede_move",
    );
    expect(moves).toHaveLength(2);
    if (moves[0]?.kind === "supersede_move" && moves[1]?.kind === "supersede_move") {
      expect(moves[0].fromSourceUri).toBe("drive://vault/old-1.md");
      expect(moves[0].toSourceUri).toBe("drive://vault/new-1.md");
      expect(moves[1].fromSourceUri).toBe("drive://vault/old-2.md");
      expect(moves[1].toSourceUri).toBe("drive://vault/new-2.md");
    }

    // Only one prior exists for two new duplicate documents: one move, one record.
    const onePriorPlan = planRenameSafeSyncOperations({
      prior: [prior[0] as PriorSourceDocument],
      observed,
      sweepStatus: "complete",
    });
    expect(onePriorPlan.counts.moved).toBe(1);
    expect(onePriorPlan.counts.created).toBe(1);
    expect(onePriorPlan.counts.withdrawn).toBe(0);
    expect(onePriorPlan.operations.map((operation) => operation.kind)).toEqual([
      "supersede_move",
      "record",
    ]);
  });

  test("partial, aborted, revoked, errored and truncated sweeps fail closed", () => {
    const observed: ObservedSourceDocument[] = [
      {
        externalId: "ext_alpha",
        sourceUri: alphaOldUri,
        contentHash: hashAlphaV1,
        revision: "rev-1",
      },
    ];
    const cases: Array<{
      status: "partial" | "aborted" | "auth_revoked" | "error";
      truncated?: boolean;
      reason: DeferAbsenceReason;
    }> = [
      { status: "partial", reason: "partial_sweep" },
      { status: "partial", truncated: true, reason: "truncated_sweep" },
      { status: "aborted", reason: "aborted_sweep" },
      { status: "auth_revoked", reason: "auth_revoked_sweep" },
      { status: "error", reason: "error_sweep" },
    ];
    for (const entry of cases) {
      const plan = planRenameSafeSyncOperations({
        prior: [alphaV1, betaV1],
        observed,
        sweepStatus: entry.status,
        ...(entry.truncated === true ? { truncated: true } : {}),
      });
      expect(plan.completeSweep).toBe(false);
      expect(plan.failClosed).toBe(true);
      expect(plan.counts.untouched).toBe(1);
      expect(plan.counts.deferred).toBe(1);
      expect(plan.counts.withdrawn).toBe(0);
      expect(plan.operations).toEqual([
        {
          kind: "defer_absence",
          externalId: "ext_beta",
          sourceUri: betaUri,
          contentHash: hashBetaV1,
          reason: entry.reason,
          writeValueTombstone: false,
          tombstone: false,
        },
      ]);
    }

    // Complete but truncated is still fail-closed.
    const truncatedComplete = planRenameSafeSyncOperations({
      prior: [alphaV1, betaV1],
      observed,
      sweepStatus: "complete",
      truncated: true,
    });
    expect(truncatedComplete.completeSweep).toBe(false);
    expect(truncatedComplete.truncated).toBe(true);
    expect(truncatedComplete.counts.withdrawn).toBe(0);
    expect(truncatedComplete.counts.deferred).toBe(1);

    // Empty observed list on a partial sweep never becomes a mass delete.
    const emptyPartial = planRenameSafeSyncOperations({
      prior: [alphaV1, betaV1],
      observed: [],
      sweepStatus: "partial",
    });
    expect(emptyPartial.counts.withdrawn).toBe(0);
    expect(emptyPartial.counts.deferred).toBe(2);
    expect(emptyPartial.operations.every((operation) => operation.kind === "defer_absence")).toBe(
      true,
    );

    // Newly observed documents can still record; unseen prior docs are retained.
    const partialWithNew = planRenameSafeSyncOperations({
      prior: [alphaV1],
      observed: [
        {
          externalId: "ext_new",
          sourceUri: "drive://vault/new.md",
          contentHash: sha256Hex("new-v1"),
          revision: "rev-new-1",
        },
      ],
      sweepStatus: "partial",
    });
    expect(partialWithNew.operations.map((operation) => operation.kind)).toEqual([
      "record",
      "defer_absence",
    ]);
    expect(partialWithNew.counts.withdrawn).toBe(0);
    expect(partialWithNew.counts.deferred).toBe(1);
  });

  test("rejects malformed and ambiguous planner inputs", () => {
    expectCortexErrorCode(
      () =>
        planRenameSafeSyncOperations({
          prior: [],
          observed: [],
          sweepStatus: "done" as unknown as "complete",
        }),
      "invalid_request",
    );
    expectCortexErrorCode(
      () =>
        planRenameSafeSyncOperations({
          prior: [],
          observed: [],
          sweepStatus: "complete",
          truncated: "yes" as unknown as boolean,
        }),
      "invalid_request",
    );
    expectCortexErrorCode(
      () =>
        planRenameSafeSyncOperations({
          prior: [alphaV1, { ...betaV1, sourceUri: alphaOldUri }],
          observed: [],
          sweepStatus: "complete",
        }),
      "invalid_request",
    );
    expectCortexErrorCode(
      () =>
        planRenameSafeSyncOperations({
          prior: [alphaV1, { ...betaV1, externalId: alphaV1.externalId }],
          observed: [],
          sweepStatus: "complete",
        }),
      "invalid_request",
    );
    expectCortexErrorCode(
      () =>
        planRenameSafeSyncOperations({
          prior: [],
          observed: [
            {
              externalId: "ext_a",
              sourceUri: alphaOldUri,
              contentHash: hashAlphaV1,
            },
            {
              externalId: "ext_b",
              sourceUri: alphaOldUri,
              contentHash: hashAlphaV2,
            },
          ],
          sweepStatus: "complete",
        }),
      "invalid_request",
    );
    expectCortexErrorCode(
      () =>
        planRenameSafeSyncOperations({
          prior: [],
          observed: [
            {
              externalId: "ext_a",
              sourceUri: alphaOldUri,
              contentHash: "",
            },
          ],
          sweepStatus: "complete",
        }),
      "invalid_request",
    );
  });
});

describe("runSourceChurnOracle", () => {
  test("passes every table-driven churn scenario deterministically", () => {
    const first = runSourceChurnOracle();
    const second = runSourceChurnOracle();

    expect(first.ok).toBe(true);
    expect(first.failed).toBe(0);
    expect(first.total).toBeGreaterThanOrEqual(10);
    expect(first.passed).toBe(first.total);
    expect(first.verifiedReceipts).toBe(first.total);
    expect(first.scenarios).toEqual([
      "create",
      "edit",
      "pure_rename",
      "delete",
      "partial_sweep",
      "auth_revoked",
      "recovery",
    ]);
    expect(first.recoveryVerified).toBe(true);
    expect(first.steps.every((step) => step.passed && step.failures.length === 0)).toBe(true);
    expect(first.reportDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(second.reportDigest).toBe(first.reportDigest);
    expect(second.steps).toEqual(first.steps);

    const tags = new Set<SourceFreshnessTag>();
    for (const step of first.steps) {
      tags.add(step.freshnessTag);
      if (step.staleCheckTag !== null) tags.add(step.staleCheckTag);
    }
    expect(tags.has("fresh")).toBe(true);
    expect(tags.has("stale")).toBe(true);
    expect(tags.has("partial_sweep")).toBe(true);
    expect(tags.has("access_revoked")).toBe(true);

    const renameStep = first.steps.find(
      (step) => step.scenario === "pure_rename" && step.step === 1,
    );
    expect(renameStep?.operationKinds).toEqual(["supersede_move"]);
    expect(renameStep?.tombstonedContentHashes).toEqual([]);
    expect(renameStep?.freshnessTag).toBe("fresh");

    const deleteStep = first.steps.find(
      (step) => step.scenario === "delete" && step.step === 1,
    );
    expect(deleteStep?.operationKinds).toEqual(["withdraw"]);
    expect(deleteStep?.tombstonedContentHashes).toHaveLength(1);
    expect(deleteStep?.freshnessTag).toBe("fresh");

    const partialStep = first.steps.find(
      (step) => step.scenario === "partial_sweep" && step.step === 1,
    );
    expect(partialStep?.operationKinds).toEqual(["defer_absence", "defer_absence"]);
    expect(partialStep?.tombstonedContentHashes).toEqual([]);
    expect(partialStep?.freshnessTag).toBe("partial_sweep");
    expect(partialStep?.activeSourceUris).toHaveLength(3);

    const revokedStep = first.steps.find(
      (step) => step.scenario === "auth_revoked" && step.step === 1,
    );
    expect(revokedStep?.operationKinds).toEqual(["defer_absence", "defer_absence"]);
    expect(revokedStep?.tombstonedContentHashes).toEqual([]);
    expect(revokedStep?.freshnessTag).toBe("access_revoked");

    const recoverySteps = first.steps.filter((step) => step.scenario === "recovery");
    expect(recoverySteps.map((step) => step.freshnessTag)).toEqual([
      "access_revoked",
      "partial_sweep",
      "fresh",
      "fresh",
    ]);
  });

  test("accepts a caller signer and rejects an invalid freshness window", () => {
    const signer = generateKeypair("service:custom-oracle", "service");
    const result = runSourceChurnOracle({
      signer,
      staleAfterMs: 10_000,
      nowMs: 1_800_000_000_000,
    });
    expect(result.ok).toBe(true);
    expect(result.failed).toBe(0);
    expect(result.verifiedReceipts).toBe(result.total);
    expect(result.recoveryVerified).toBe(true);

    const otherSigner = generateKeypair("service:second-oracle", "service");
    const other = runSourceChurnOracle({
      signer: otherSigner,
      staleAfterMs: 10_000,
      nowMs: 1_800_000_000_000,
    });
    expect(other.ok).toBe(true);
    // Signer identity is not part of the deterministic report digest.
    expect(other.reportDigest).toBe(result.reportDigest);

    expect(DEFAULT_SOURCE_STALE_AFTER_MS).toBeGreaterThan(0);
    expectCortexErrorCode(() => runSourceChurnOracle({ staleAfterMs: 0 }), "invalid_request");
    expectCortexErrorCode(() => runSourceChurnOracle({ staleAfterMs: -10 }), "invalid_request");
    expectCortexErrorCode(() => runSourceChurnOracle({ nowMs: -1 }), "invalid_request");
  });
});
