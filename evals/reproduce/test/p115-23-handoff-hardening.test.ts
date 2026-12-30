import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  P110_CORE_PUBLIC_DECLARATION_COUNT,
  P110_LOCAL_UNCOMMITTED_SCOPE,
  P110_HANDOFF_SCHEMA,
  canonicalJson,
  sha256Hex,
  verifyLocalUncommittedHead,
  verifyP110Handoff,
  verifyP113ReceiptForHandoff,
  verifyProtectedFileManifest,
  type HandoffTransportReceipt,
} from "../src/p110-handoff.ts";
import { verifyProductFreezePaths } from "../src/p110-qualify.ts";
import { P113_EQUIVALENCE_SCHEMA, P113_GATE_IDS, P113_PARENT_COMMIT, P113_PARENT_SEAL } from "../src/p113-equivalence.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const FROZEN = "a".repeat(64);
const HEAD = "b".repeat(40);

function cleanTransport(): HandoffTransportReceipt {
  return {
    schema: "cortex/p110-handoff-boundary@1",
    scope: P110_LOCAL_UNCOMMITTED_SCOPE,
    headBefore: HEAD,
    headAfter: HEAD,
    baselineHead: HEAD,
    workingTreeUncommittedOnly: true,
    committed: false,
    pushed: false,
    tagged: false,
    released: false,
    remoteRefsUnchanged: true,
    changedPaths: ["evals/reproduce/src/p110-handoff.ts"],
  };
}

function cleanP113Receipt(admit = true): Record<string, unknown> {
  const gates: Record<string, unknown> = {};
  for (const id of P113_GATE_IDS) {
    gates[id] = { id, gate: id, status: "pass", ok: true, passed: true, reasons: [], evidence: { ok: true } };
  }
  const calibration = {
    kind: "A/A",
    clusters: 40,
    status: "pass",
    ok: true,
    passed: true,
    reasons: [],
  };
  const seamFiles = [
    "packages/core/src/internal/a.ts",
    "packages/core/src/internal/b.ts",
    "packages/core/src/internal/c.ts",
    "packages/core/src/internal/d.ts",
    "packages/core/src/internal/e.ts",
    "packages/core/src/internal/f.ts",
  ];
  const rehearsals = seamFiles.map((file) => ({
    editedFiles: [file],
    consumerEditedFiles: [],
    ownerPredicateMatches: 1,
    beforeSiteCount: 2,
    afterSiteCount: 1,
    typecheckOk: true,
    consumerTestsOk: true,
    changedOutcomes: ["expected"],
  }));
  return {
    schema: P113_EQUIVALENCE_SCHEMA,
    parentSeal: P113_PARENT_SEAL,
    parentCommit: P113_PARENT_COMMIT,
    admit,
    decision: admit ? "accept_candidate" : "retain_parent",
    reasons: admit ? [] : ["failed gate"],
    gates,
    bootstrap: {
      seed: 42,
      draws: 10000,
      clusters: 40,
      warmUpper95: 1.0,
      coldUpper95: 1.0,
      rssUpper95: 1.0,
      warmPointRatio: 1,
      coldPointRatio: 1,
      rssPointRatio: 1,
      valid: true,
      reasons: [],
      requestsMeasured: 100,
      timeouts: 0,
    },
    calibration,
    aaCalibration: { ...calibration },
    sqlDelta: 0,
    rehearsals,
    multiSeamRehearsal: { seamCount: 6, seams: rehearsals, passed: true, ok: true, status: "pass", reasons: [] },
    lineReduction: {
      ok: true,
      file: "packages/core/src/engine.ts",
      beforeLines: 100,
      afterLines: 90,
      removedLines: 10,
      minimumReductionLines: 1,
      seamFiles,
    },
  };
}

function wrapReceipt(receipt: Record<string, unknown>, path = "evals/reproduce/receipts/p113-equivalence.json") {
  const bytes = canonicalJson(receipt);
  return {
    path,
    sha256: sha256Hex(bytes),
    treeDigest: FROZEN,
    bytes,
    receipt,
  };
}

function walkPublicCoreTs(dir: string, rel: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const childRel = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name === "internal") continue;
      walkPublicCoreTs(join(dir, entry.name), childRel, out);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(`packages/core/src/${childRel}`);
    }
  }
}

describe("p115-23 handoff local-uncommitted transport, protected manifest and p113 binding", () => {
  test("requires local_uncommitted_only transport with unchanged HEAD and rejects commit/push/tag/release", () => {
    const ok = verifyLocalUncommittedHead({ transport: cleanTransport() }, { expectedBaselineHead: HEAD });
    expect(ok.ok).toBe(true);
    expect(ok.changedPaths).toEqual(["evals/reproduce/src/p110-handoff.ts"]);

    const changedHead = { ...cleanTransport(), headAfter: "c".repeat(40) };
    const changed = verifyLocalUncommittedHead({ transport: changedHead });
    expect(changed.ok).toBe(false);
    expect(changed.errors.join(" ")).toMatch(/HEAD changed/i);

    const committed = { ...cleanTransport(), committed: true as unknown as false, pushed: true as unknown as false };
    const badFlags = verifyLocalUncommittedHead({ transport: committed });
    expect(badFlags.ok).toBe(false);
    expect(badFlags.errors.join(" ")).toMatch(/committed|pushed/i);

    const wrongScope = { ...cleanTransport(), scope: "push_to_remote" as unknown as typeof P110_LOCAL_UNCOMMITTED_SCOPE };
    expect(verifyLocalUncommittedHead({ transport: wrongScope }).ok).toBe(false);
  });

  test("verifies 223-file protected manifest parity and rejects touched/foreign protected paths", () => {
    const coreTs: string[] = [];
    walkPublicCoreTs(join(REPO_ROOT, "packages", "core", "src"), "", coreTs);
    coreTs.sort();
    expect(coreTs.length).toBe(P110_CORE_PUBLIC_DECLARATION_COUNT);
    const paths = ["package.json", "tsconfig.base.json", "bun.lock", ...coreTs];
    const records = paths.map((path) => {
      const hash = createHash("sha256").update(readFileSync(join(REPO_ROOT, path))).digest("hex");
      return { path, beforeSha256: hash, afterSha256: hash };
    });
    const ok = verifyProtectedFileManifest(records, { repoRoot: REPO_ROOT });
    expect(ok.ok).toBe(true);
    expect(ok.checked).toBe(226);

    const touched = verifyProtectedFileManifest(records, {
      repoRoot: REPO_ROOT,
      changedPaths: ["package.json"],
    });
    expect(touched.ok).toBe(false);
    expect(touched.errors.join(" ")).toMatch(/protected_file_touched:package\.json/i);

    const mutated = records.map((record, index) =>
      index === 0 ? { ...record, afterSha256: "0".repeat(64) } : record,
    );
    expect(verifyProtectedFileManifest(mutated, { repoRoot: REPO_ROOT }).ok).toBe(false);

    const missing = records.filter((record) => record.path !== "bun.lock");
    expect(verifyProtectedFileManifest(missing, { repoRoot: REPO_ROOT }).ok).toBe(false);
  });

  test("accepts digest-bound p113 accept_candidate and rejects retain_parent or missing binding", () => {
    const accepted = verifyP113ReceiptForHandoff(wrapReceipt(cleanP113Receipt(true)), {
      frozenTreeDigest: FROZEN,
      requireDigestBinding: true,
    });
    expect(accepted.ok).toBe(true);
    expect(accepted.decision).toBe("accept_candidate");

    const retained = cleanP113Receipt(false);
    const retainedCheck = verifyP113ReceiptForHandoff(wrapReceipt(retained), {
      frozenTreeDigest: FROZEN,
      requireDigestBinding: true,
    });
    expect(retainedCheck.ok).toBe(false);
    expect(retainedCheck.reasons.join(" ")).toMatch(/retain_parent|admit/i);

    const bare = verifyP113ReceiptForHandoff(cleanP113Receipt(true), {
      frozenTreeDigest: FROZEN,
      requireDigestBinding: true,
    });
    expect(bare.ok).toBe(false);
    expect(bare.reasons.join(" ")).toMatch(/digest-bound/i);

    const tamperedBytes = { ...wrapReceipt(cleanP113Receipt(true)), sha256: "f".repeat(64) };
    expect(
      verifyP113ReceiptForHandoff(tamperedBytes, { frozenTreeDigest: FROZEN, requireDigestBinding: true }).ok,
    ).toBe(false);
  });

  test("strict hardened handoff fails closed when transport, p113 binding, breakdown and honesty tracks are missing", () => {
    const result = verifyP110Handoff({
      schema: P110_HANDOFF_SCHEMA,
      parentDigest: FROZEN,
      releaseFree: true,
      requireHardenedHandoff: true,
      localObservations: [
        {
          observationId: "local-1",
          passed: true,
          status: "accepted",
          digest: "c".repeat(64),
          evidenceLink: { digest: "c".repeat(64) },
        },
      ],
      unmeasuredTracks: [],
      rejectedTracks: [],
    });
    expect(result.ok).toBe(false);
    expect(result.localHandoffQualified).toBe(false);
    expect(result.generalPromotionQualified).toBe(false);
    expect(result.errors.join(" ")).toMatch(/hardening_|releaseFree|transport/i);
    expect(verifyProductFreezePaths(["evals/reproduce/src/p110-handoff.ts"]).ok).toBe(true);
    expect(verifyProductFreezePaths(["evals/reproduce/src/p110-handoff.ts", "packages/core/src/index.ts"]).ok).toBe(false);
  });
});
