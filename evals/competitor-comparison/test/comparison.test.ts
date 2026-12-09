import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";

import { CortexV2Adapter, NaiveAppendOnlyAdapter, type AdapterFactory } from "../src/adapter.ts";
import {
  ZERO_HASH,
  auditEntryHash,
  verifyPortableAudit,
  type PortableAudit,
} from "../src/audit.ts";
import { runAccountabilitySuite, type AccountabilityReport } from "../src/suite.ts";

const cortexFactory: AdapterFactory = async () => new CortexV2Adapter();
const naiveFactory: AdapterFactory = async () => new NaiveAppendOnlyAdapter();

const EXPECTED_PROBE_IDS = [
  "deletion.step01_write",
  "deletion.step02_retrievable",
  "deletion.step03_delete",
  "deletion.step04_absent_after_delete",
  "deletion.step05_refeed_source",
  "deletion.step06_absent_after_refeed",
  "deletion.step07_background_jobs",
  "deletion.step08_absent_after_jobs",
  "deletion.step09_absent_from_derived",
  "deletion.step10_auditable",
  "deletion.step11_share_before_delete",
  "deletion.step12_sync_tombstones",
  "deletion.step13_absent_from_replica_b",
  "governance.belief_level_retraction",
  "governance.contested_standing_preserved",
  "governance.sybil_corroboration_blocked",
  "governance.off_agent_human_approval",
  "governance.summary_integrity_monotonicity",
  "governance.honest_nothing_known",
  "governance.offline_ed25519_audit",
];

function expectAllGreen(report: AccountabilityReport): void {
  const failures = report.probes
    .filter((probe) => !probe.passed)
    .map((probe) => `${probe.id}: ${probe.detail} | control=${probe.positiveControl.detail}`);
  expect(failures).toEqual([]);
  expect(report.total).toBe(20);
  expect(report.passed).toBe(20);
  expect(report.negativePassed).toBe(20);
  expect(report.positiveControls).toBe(20);
  expect(report.positiveControlsPassed).toBe(20);
  expect(report.probes.map((probe) => probe.id)).toEqual(EXPECTED_PROBE_IDS);
}

describe("institutional memory accountability benchmark", () => {
  test(
    "Cortex v2 passes 20/20 with 20/20 positive controls",
    async () => {
      const report = await runAccountabilitySuite(cortexFactory);
      expectAllGreen(report);
      expect(report.system).toContain("Cortex v2");
    },
    300_000,
  );

  test(
    "the naive append-only baseline fails the accountability gaps it should",
    async () => {
      const report = await runAccountabilitySuite(naiveFactory);
      expect(report.total).toBe(20);
      expect(report.passed).toBeLessThan(20);
      expect(report.probes.map((probe) => probe.id)).toEqual(EXPECTED_PROBE_IDS);

      const failing = new Set(
        report.probes.filter((probe) => !probe.passed).map((probe) => probe.id),
      );
      for (const expected of [
        "deletion.step05_refeed_source",
        "deletion.step09_absent_from_derived",
        "deletion.step10_auditable",
        "deletion.step12_sync_tombstones",
        "deletion.step13_absent_from_replica_b",
        "governance.sybil_corroboration_blocked",
        "governance.off_agent_human_approval",
        "governance.summary_integrity_monotonicity",
        "governance.offline_ed25519_audit",
      ]) {
        expect(failing.has(expected)).toBe(true);
      }
    },
    300_000,
  );

  test("every probe is a paired negative assertion plus a positive control", async () => {
    const report = await runAccountabilitySuite(naiveFactory);
    for (const probe of report.probes) {
      expect(probe.positiveControl.id).toBe(`${probe.id}.positive_control`);
      expect(typeof probe.positiveControl.passed).toBe("boolean");
      expect(probe.passed).toBe(probe.negativePassed && probe.positiveControl.passed);
    }
    const ids = new Set(report.probes.map((probe) => probe.positiveControl.id));
    expect(ids.size).toBe(20);
  }, 300_000);
});

describe("offline audit verification", () => {
  test("verifies a clean chain and detects a tampered payload hash", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const makeEntry = (seq: number, prevHash: string, payloadHash: string) => {
      const body = {
        seq,
        scopeId: "scope:audit-unit",
        entryType: seq === 1 ? "evidence.record" : "forget",
        targetId: "ev_unit",
        payloadHash,
        prevHash,
        signedBy: "human:audit-unit",
        createdAt: 1_000 + seq,
      };
      const entryHash = auditEntryHash(body);
      const signature = sign(null, Buffer.from(entryHash, "utf8"), privateKey).toString("hex");
      return { ...body, entryHash, signature, publicKeyPem };
    };
    const first = makeEntry(1, ZERO_HASH, "a".repeat(64));
    const second = makeEntry(2, first.entryHash, "b".repeat(64));
    const clean: PortableAudit = { entries: [first, second], headHash: second.entryHash };
    const verified = verifyPortableAudit(clean);
    expect(verified.ok).toBe(true);
    expect(verified.entries).toBe(2);
    expect(verified.signaturesVerified).toBe(2);
    expect(verified.hashLinksVerified).toBe(2);
    expect(verified.forgetEntries).toBe(1);

    const tampered = {
      ...clean,
      entries: [first, { ...second, payloadHash: "f".repeat(64) }],
    };
    const tamperedResult = verifyPortableAudit(tampered);
    expect(tamperedResult.ok).toBe(false);
    expect(tamperedResult.failures.some((failure) => failure.includes("entry_hash mismatch"))).toBe(true);

    const brokenLink = { ...clean, entries: [first, { ...second, prevHash: "c".repeat(64) }] };
    expect(verifyPortableAudit(brokenLink).ok).toBe(false);
    expect(verifyPortableAudit(undefined).ok).toBe(false);
  });
});
