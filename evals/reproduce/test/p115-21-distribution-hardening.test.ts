import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  P110_DISTRIBUTION_P114_CHECK_ID,
  P110_DISTRIBUTION_SCHEMA,
  verifyDistributionEvidence,
  verifyDistributionP114HostPackaging,
  verifyDistributionSmoke,
} from "../src/p110-distribution.ts";
import {
  P114_GATE_IDS,
  P114_HOST_PACKAGING_SMOKE_PARENT,
  P114_HOST_PACKAGING_SMOKE_SCHEMA,
  evaluateP114HostPackagingSmoke,
} from "../src/p114-host-packaging-smoke.ts";

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

function gate(id: string, evidence: Record<string, unknown>): Record<string, unknown> {
  return { id, gate: id, status: "pass", ok: true, passed: true, reasons: [], evidence, ...evidence };
}

function makeP114Input(): Record<string, unknown> {
  const quote = "P115-21 verified quote nonce";
  const settingsBefore = sha("settings-before");
  const settingsInstall = sha("settings-install");
  const storeDigest = sha("shared-store");
  const flows = ["conflict", "forget", "scope", "health"].map((name) => ({
    name, passed: true, ok: true, status: "pass", domAssertion: true, domChanged: true, stateAssertion: true, serverConfirmed: true, serverSideConfirmed: true,
  }));
  const directions: Array<[string, string]> = [
    ["cli", "mcp"], ["cli", "python"], ["mcp", "cli"], ["mcp", "python"], ["python", "cli"], ["python", "mcp"],
  ];
  const checks = [
    ...directions.map(([from, to]) => ({
      id: `${from}_to_${to}`, from, to, fromSurface: from, toSurface: to, writer: from, reader: to,
      operation: "record/assert then recall", matched: true, ok: true, passed: true, idsMatch: true, scopeMatch: true, contentMatch: true,
    })),
    ...["conflict", "forget", "health"].map((operation) => ({
      id: `cross_surface_${operation}`, from: "cli", to: "mcp", fromSurface: "cli", toSurface: "mcp",
      surfaces: ["cli", "mcp", "python"], operation, matched: true, ok: true, passed: true, idsMatch: true, scopeMatch: true, contentMatch: true, agreement: true,
    })),
  ];
  const surface = { executed: true, ran: true, real: true, skipped: false, stubbed: false, exitCode: 0, ok: true, status: "ok" };
  const gates = {
    claude_code_mixed_hook_preservation: gate("claude_code_mixed_hook_preservation", {
      foreignHooksBefore: 2, foreignHooksAfterInstall: 2, foreignHooksAfterUninstall: 2, foreignPreserved: true,
      cortexHooksAdded: 1, cortexHookCount: 1, idempotent: true, restoredExact: true,
      settingsDigestBefore: settingsBefore, settingsDigestAfterInstall: settingsInstall, settingsDigestAfterUninstall: settingsBefore,
    }),
    pi_hermes_require_grant: gate("pi_hermes_require_grant", {
      piDefaultEnabled: false, piBackwardCompatOk: true, piDeniedWithoutGrant: true, piSucceededWithGrant: true,
      hermesDefaultEnabled: false, hermesBackwardCompatOk: true, hermesDeniedWithoutGrant: true, hermesSucceededWithGrant: true,
      sideEffectsOnDenialZero: true,
      denialEnvelopes: [
        { surface: "pi", denied: true, allowed: false, success: false, ok: false, status: "denied", code: "insufficient_grant", structured: true, envelope: { code: "insufficient_grant", denied: true }, sideEffects: 0 },
        { surface: "hermes", denied: true, allowed: false, success: false, ok: false, status: "denied", code: "insufficient_grant", structured: true, envelope: { code: "insufficient_grant", denied: true }, sideEffects: 0 },
      ],
    }),
    doctor_uninstall_legacy_install: gate("doctor_uninstall_legacy_install", {
      legacyDetectedByDoctor: true, legacyFindingIds: ["legacy_install_detected"], uninstallRemovedArtifacts: 2,
      remainingCortexArtifacts: 0, userFilesUnchanged: true,
      userDigestsBefore: { "notes.md": sha("notes") }, userDigestsAfter: { "notes.md": sha("notes") },
      postUninstallDoctorClean: true, uninstallIdempotent: true,
    }),
    chromium_ui_cdp_flow: gate("chromium_ui_cdp_flow", {
      chromiumPath: "/usr/bin/chromium", cdpAttached: true, url: "http://127.0.0.1:43219/ui", flows, flowResults: flows,
      pageErrorCount: 0, consoleErrorCount: 0, networkFailureCount: 0, pageErrors: [], consoleErrors: [], networkFailures: [],
      screenshotsOrDomDigests: [{ flow: "conflict", domDigest: sha("dom") }], cleanupOk: true, domShim: false, realChromium: true,
    }),
    shared_daemon_interop: gate("shared_daemon_interop", {
      daemon: { pid: 4242, port: 43219, endpoint: "http://127.0.0.1:43219", storePath: "/tmp/opencode/store", storeDigest },
      cli: surface, mcp: surface, python: surface, crossSurfaceChecks: checks, singleStoreDigest: storeDigest,
      daemonCount: 1, reopenPersistenceOk: true, reopen: { ok: true, passed: true },
    }),
    pack_and_smoke_verified_quote: gate("pack_and_smoke_verified_quote", {
      checkId: "verified_quote_stop_reopen", reportPath: "/tmp/opencode/report.json", quote, quoteDigest: sha(quote),
      preStopObserved: true, stopOk: true, reopenOk: true, postReopenObserved: true, verifiedQuote: true, reportOk: true,
      skipped: false, genericRestartOnly: false, byteIdentical: true,
      report: { ok: true, quote, quoteDigest: sha(quote), verifiedQuote: true },
    }),
  };
  const twins = P114_GATE_IDS.map((id) => ({
    gateId: id, id, baselinePassed: true, twinRejected: true, failedGateId: id, failedGate: id, decision: "retain_parent", status: "pass", ok: true, passed: true,
  }));
  const protection = {
    protectedTreesUnmodified: true, modified: false, ok: true, passed: true, writesOnlyUnder: "/tmp/opencode",
    protectedTreeDigestsBefore: { "a": sha("a") }, protectedTreeDigestsAfter: { "a": sha("a") },
  };
  return {
    schema: P114_HOST_PACKAGING_SMOKE_SCHEMA,
    parent: P114_HOST_PACKAGING_SMOKE_PARENT,
    candidateDigest: sha("candidate"),
    gates,
    gateEvidence: gates,
    protection,
    discriminatorCalibration: { required: true, passed: true, passingBaseline: true, twins },
    environment: { chromiumPath: "/usr/bin/chromium", python: "/usr/bin/python3", bun: "1.4.4", node: process.version },
  };
}

function cleanEvidence() {
  const root = "/tmp/p115-21-consumer/node_modules";
  const nm = `${root}/@mocaos`;
  return {
    tarballs: [
      { package: "@mocaos/cortex-core", filename: "mocaos-cortex-core-2.3.7.tgz", sha256: "a".repeat(64) },
      { package: "@mocaos/cortex-mcp", filename: "mocaos-cortex-mcp-2.3.7.tgz", sha256: "b".repeat(64) },
      { package: "@mocaos/cortex-client", filename: "mocaos-cortex-client-2.3.7.tgz", sha256: "c".repeat(64) },
      { package: "@mocaos/cortex", filename: "mocaos-cortex-2.3.7.tgz", sha256: "d".repeat(64) },
      { package: "@mocaos/cortex-pi", filename: "mocaos-cortex-pi-2.3.7.tgz", sha256: "e".repeat(64) },
    ],
    pythonSdk: { wheelFilename: "mocaos_cortex-2.3.7-py3-none-any.whl", wheelSha256: "f".repeat(64), wheelSmokePassed: true },
    consumer: {
      nodeModulesRoot: root,
      packages: [
        { name: "@mocaos/cortex-core", resolvedPath: `${nm}/cortex-core/dist/index.js`, symlink: false, exists: true },
        { name: "@mocaos/cortex-mcp", resolvedPath: `${nm}/cortex-mcp/dist/cortex-mcp.js`, symlink: false, exists: true },
        { name: "@mocaos/cortex-client", resolvedPath: `${nm}/cortex-client/dist/index.js`, symlink: false, exists: true },
        { name: "@mocaos/cortex", resolvedPath: `${nm}/cortex/dist/cortex.js`, symlink: false, exists: true },
        { name: "@mocaos/cortex-pi", resolvedPath: `${nm}/cortex-pi/dist/index.js`, symlink: false, exists: true },
      ],
      plugins: [
        { host: "opencode", pluginPath: `${nm}/cortex/adapters/opencode/plugin.js`, symlink: false, exists: true, resolved: true },
        { host: "pi", pluginPath: `${nm}/cortex-pi/dist/index.js`, symlink: false, exists: true, resolved: true },
      ],
      service: { runtimePath: process.execPath, cliEntrypoint: `${nm}/cortex/dist/cortex.js`, exists: true },
    },
  };
}

describe("p115-21 distribution Wave 114 six-gate host/packaging receipt binding", () => {
  test("accepts a real six-gate p114 receipt and rejects missing/tampered receipts", () => {
    const receipt = evaluateP114HostPackagingSmoke(makeP114Input());
    expect(receipt["admit"]).toBe(true);
    const binding = verifyDistributionP114HostPackaging(receipt);
    expect(binding.ok).toBe(true);
    expect(binding.gatesChecked).toBe(6);
    expect(binding.gatesPassed).toBe(6);
    expect(binding.reasons).toEqual([]);

    const missing = verifyDistributionP114HostPackaging(null);
    expect(missing.ok).toBe(false);
    expect(missing.verdict).toBe("BLOCK");

    const tampered = { ...receipt, receiptDigest: "0".repeat(64) };
    const tamperedBinding = verifyDistributionP114HostPackaging(tampered);
    expect(tamperedBinding.ok).toBe(false);
    expect(tamperedBinding.reasons.join(" ")).toMatch(/receiptDigest/i);

    const failedGate = { ...receipt, gates: { ...(receipt["gates"] as Record<string, unknown>) } };
    const gateMap = failedGate.gates as Record<string, Record<string, unknown>>;
    gateMap["chromium_ui_cdp_flow"] = { ...gateMap["chromium_ui_cdp_flow"], status: "fail", ok: false, passed: false, reasons: ["chromium_ui_cdp_flow: failed"] };
    expect(verifyDistributionP114HostPackaging(failedGate).ok).toBe(false);
  });

  test("fails closed on missing/failed p114 receipt when required by distribution evidence or smoke report", () => {
    const clean = cleanEvidence();
    const legacy = verifyDistributionEvidence(clean);
    expect(legacy.ok).toBe(true);
    expect(legacy.verdict).toBe("PASS");

    const required = verifyDistributionEvidence({ ...clean, requireP114HostPackaging: true } as Parameters<typeof verifyDistributionEvidence>[0]);
    expect(required.ok).toBe(false);
    expect(required.reasons.join(" ")).toMatch(/p114/i);

    const nullAlias = verifyDistributionEvidence({ ...clean, p114Receipt: null } as Parameters<typeof verifyDistributionEvidence>[0]);
    expect(nullAlias.ok).toBe(false);
    expect(nullAlias.reasons.join(" ")).toMatch(/p114|missing/i);

    const receipt = evaluateP114HostPackagingSmoke(makeP114Input());
    const accepted = verifyDistributionEvidence({ ...clean, p114HostPackagingReceipt: receipt } as Parameters<typeof verifyDistributionEvidence>[0]);
    expect(accepted.ok).toBe(true);
    expect(accepted.verdict).toBe("PASS");

    const failedReceipt = { ...receipt, receiptDigest: "1".repeat(64) };
    const rejected = verifyDistributionEvidence({ ...clean, p114HostPackagingReceipt: failedReceipt } as Parameters<typeof verifyDistributionEvidence>[0]);
    expect(rejected.ok).toBe(false);
    expect(rejected.reasons.join(" ")).toMatch(/p114_host_packaging/i);

    const report = {
      schema: P110_DISTRIBUTION_SCHEMA,
      ok: true,
      runId: "p115-21-smoke",
      version: "2.3.7",
      checks: [{ id: P110_DISTRIBUTION_P114_CHECK_ID, category: "audit", passed: true, failClosed: true, evidence: {}, reasonCodes: [] }],
      qualifiedHosts: ["node"],
      unmeasuredHosts: [],
      npmTarballs: [
        { name: "@mocaos/cortex-core", version: "2.3.7", path: "/tmp/a.tgz", sha256: "a".repeat(64) },
        { name: "@mocaos/cortex-mcp", version: "2.3.7", path: "/tmp/b.tgz", sha256: "b".repeat(64) },
        { name: "@mocaos/cortex-client", version: "2.3.7", path: "/tmp/c.tgz", sha256: "c".repeat(64) },
        { name: "@mocaos/cortex", version: "2.3.7", path: "/tmp/d.tgz", sha256: "d".repeat(64) },
        { name: "@mocaos/cortex-pi", version: "2.3.7", path: "/tmp/e.tgz", sha256: "e".repeat(64) },
      ],
      npmInstalled: true,
      pythonWheelInstalled: true,
      daemonQuote: null,
      errors: [],
      p114HostPackagingReceipt: null,
    } as unknown as Parameters<typeof verifyDistributionSmoke>[0];
    const smoke = verifyDistributionSmoke(report);
    expect(smoke.ok).toBe(false);
    expect(smoke.errors.join(" ")).toMatch(/p114/i);
  });
});
