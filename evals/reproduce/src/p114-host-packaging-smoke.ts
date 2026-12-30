/**
 * Wave 114 Lane 8 — host/packaging E2E smoke evaluator + fail-closed verifier.
 *
 * Schema: cortex/p114-host-packaging-smoke@1. Evaluates exactly six gates:
 * claude_code_mixed_hook_preservation, pi_hermes_require_grant,
 * doctor_uninstall_legacy_install, chromium_ui_cdp_flow,
 * shared_daemon_interop, pack_and_smoke_verified_quote. Any missing, malformed,
 * skipped, inconclusive or failed gate retains the parent.
 */
import { createHash } from "node:crypto";

export const P114_HOST_PACKAGING_SMOKE_SCHEMA = "cortex/p114-host-packaging-smoke@1" as const;
export const P114_HOST_PACKAGING_SMOKE_PARENT =
  "5f8f997b60e10b84e86d4413fae75a1029e225bc33cdb5b7742b393db1b72704" as const;
export const P114_GATE_IDS = [
  "claude_code_mixed_hook_preservation",
  "pi_hermes_require_grant",
  "doctor_uninstall_legacy_install",
  "chromium_ui_cdp_flow",
  "shared_daemon_interop",
  "pack_and_smoke_verified_quote",
] as const;
export const P114_GATE_COUNT = 6;
export const P114_PROTECTED_TREES = [
  "/home/clippy/.local/state/agent-orchestration/cortex-w111-115-2912/.cortex/runs/w111-115-2912/seals/seal113/snapshot-ro",
  "/home/clippy/coding/cortex-app",
  "/home/clippy/.local/state/agent-orchestration/cortex-w111-115-2912/candidates/114",
] as const;
export const P114_ALLOWED_WRITE_ROOTS = ["/tmp/opencode"] as const;
export const P114_EXPECTED_CHROMIUM_FLOWS = ["conflict", "forget", "scope", "health"] as const;
export const P114_EXPECTED_SURFACES = ["cli", "mcp", "python"] as const;

export type P114GateId = (typeof P114_GATE_IDS)[number];
export type P114GateStatus = "pass" | "fail" | "inconclusive";

export interface P114GateVerdict {
  id: P114GateId;
  gate: P114GateId;
  status: P114GateStatus;
  ok: boolean;
  passed: boolean;
  reasons: string[];
  evidence: Record<string, unknown>;
  evidenceDigest: string;
}

export interface P114ReceiptVerification {
  ok: boolean;
  valid: boolean;
  reasons: string[];
}

type Rec = Record<string, any>;

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

/* c8 ignore next 3 */
function isPositiveInt(value: unknown): value is number {
  return isNonNegInt(value) && value > 0;
}

function hasNonFinite(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value as object)) return false;
  seen.add(value as object);
  if (Array.isArray(value)) return value.some((entry) => hasNonFinite(entry, seen));
  return Object.values(value as Rec).some((entry) => hasNonFinite(entry, seen));
}

export function canonicalP114Json(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string" || type === "boolean") return JSON.stringify(value);
  if (type === "number") {
    if (!Number.isFinite(value as number)) return "null";
    return JSON.stringify(value);
  }
  if (type === "bigint") return JSON.stringify(String(value));
  if (Array.isArray(value)) return `[${value.map((entry) => entry === undefined ? "null" : canonicalP114Json(entry)).join(",")}]`;
  if (type === "object") {
    const record = value as Rec;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalP114Json(record[key])}`).join(",")}}`;
  }
  return "null";
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function sameDigestMap(a: unknown, b: unknown): boolean {
  if (isRecord(a) && isRecord(b)) {
    return canonicalP114Json(a) === canonicalP114Json(b);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && canonicalP114Json(a) === canonicalP114Json(b);
  }
  return false;
}

function predicate(
  id: P114GateId,
  reasons: string[],
  evidence: unknown,
): { ok: boolean; reasons: string[]; evidence: Rec } {
  const ev = isRecord(evidence) ? evidence : {};
  const out = reasons.map((reason) => `${id}: ${reason}`);
  const push = (condition: boolean, message: string): void => {
    if (!condition) out.push(`${id}: ${message}`);
  };
  if (!isRecord(evidence)) {
    out.push(`${id}: missing gate evidence object`);
    return { ok: false, reasons: out, evidence: ev };
  }
  if (hasNonFinite(evidence)) {
    out.push(`${id}: non-finite number in evidence`);
    return { ok: false, reasons: out, evidence: ev };
  }
  switch (id) {
    case "claude_code_mixed_hook_preservation": {
      push(isNonNegInt(ev["foreignHooksBefore"]), "foreignHooksBefore must be a non-negative integer");
      push(isNonNegInt(ev["foreignHooksAfterInstall"]), "foreignHooksAfterInstall must be a non-negative integer");
      push(isNonNegInt(ev["foreignHooksAfterUninstall"]), "foreignHooksAfterUninstall must be a non-negative integer");
      push(ev["foreignPreserved"] === true, "foreignPreserved must be true");
      push(
        isNonNegInt(ev["foreignHooksBefore"]) &&
          ev["foreignHooksBefore"] === ev["foreignHooksAfterInstall"] &&
          ev["foreignHooksAfterInstall"] === ev["foreignHooksAfterUninstall"],
        "foreign hook counts must be equal before/afterInstall/afterUninstall",
      );
      push(isNonNegInt(ev["cortexHooksAdded"]) && ev["cortexHooksAdded"] > 0, "cortexHooksAdded must be > 0");
      push(isNonNegInt(ev["cortexHookCount"]) && ev["cortexHookCount"] >= 0 && ev["cortexHookCount"] >= (ev["cortexHooksAdded"] ?? 0), "cortexHookCount must cover added hooks");
      push(ev["idempotent"] === true, "idempotent must be true");
      push(ev["restoredExact"] === true, "restoredExact must be true");
      push(isSha256Hex(ev["settingsDigestBefore"]), "settingsDigestBefore must be sha256 hex");
      push(isSha256Hex(ev["settingsDigestAfterInstall"]), "settingsDigestAfterInstall must be sha256 hex");
      push(isSha256Hex(ev["settingsDigestAfterUninstall"]), "settingsDigestAfterUninstall must be sha256 hex");
      push(ev["settingsDigestAfterUninstall"] === ev["settingsDigestBefore"], "uninstall digest must equal before digest");
      push(ev["settingsDigestAfterInstall"] !== ev["settingsDigestBefore"], "install digest must differ from before digest");
      if (ev["foreignHookDigestsBefore"] !== undefined) {
        push(Array.isArray(ev["foreignHookDigestsBefore"]) && ev["foreignHookDigestsBefore"].length > 0, "foreignHookDigestsBefore must be non-empty");
        push(canonicalP114Json(ev["foreignHookDigestsBefore"]) === canonicalP114Json(ev["foreignHookDigestsAfterInstall"]), "foreign hooks changed on install");
        push(canonicalP114Json(ev["foreignHookDigestsBefore"]) === canonicalP114Json(ev["foreignHookDigestsAfterUninstall"]), "foreign hooks changed on uninstall");
      }
      if (ev["cortexHookCountAfterSecondInstall"] !== undefined) {
        push(ev["cortexHookCountAfterSecondInstall"] === ev["cortexHookCount"], "cortexHookCount changed on second install");
      }
      if (ev["foreignHooksAfterSecondInstall"] !== undefined) {
        push(ev["foreignHooksAfterSecondInstall"] === ev["foreignHooksBefore"], "foreign hooks changed on second install");
      }
      break;
    }
    case "pi_hermes_require_grant": {
      push(ev["piDefaultEnabled"] === false, "piDefaultEnabled must be false");
      push(ev["piBackwardCompatOk"] === true, "piBackwardCompatOk must be true");
      push(ev["piDeniedWithoutGrant"] === true, "piDeniedWithoutGrant must be true");
      push(ev["piSucceededWithGrant"] === true, "piSucceededWithGrant must be true");
      push(ev["hermesDefaultEnabled"] === false, "hermesDefaultEnabled must be false");
      push(ev["hermesBackwardCompatOk"] === true, "hermesBackwardCompatOk must be true");
      push(ev["hermesDeniedWithoutGrant"] === true, "hermesDeniedWithoutGrant must be true");
      push(ev["hermesSucceededWithGrant"] === true, "hermesSucceededWithGrant must be true");
      push(ev["sideEffectsOnDenialZero"] === true, "sideEffectsOnDenialZero must be true");
      const envelopesRaw = ev["denialEnvelopes"];
      const envelopes: Array<{ surface: string; record: Rec }> = [];
      if (Array.isArray(envelopesRaw)) {
        for (const entry of envelopesRaw) {
          if (!isRecord(entry)) continue;
          const surface = String(entry["surface"] ?? entry["adapter"] ?? "");
          envelopes.push({ surface, record: entry });
        }
      } else if (isRecord(envelopesRaw)) {
        for (const [key, entry] of Object.entries(envelopesRaw)) {
          if (!isRecord(entry)) continue;
          const surface = String(entry["surface"] ?? entry["adapter"] ?? key);
          envelopes.push({ surface, record: entry });
        }
      }
      for (const surface of ["pi", "hermes"] as const) {
        const matches = envelopes.filter((entry) => entry.surface.toLowerCase() === surface);
        push(matches.length > 0, `denialEnvelopes must include a structured ${surface} denial`);
        for (const match of matches) {
          const rec = match.record;
          push(rec["success"] !== true && rec["ok"] !== true, `${surface} denial must not be success=true`);
          const code = String(rec["code"] ?? rec["status"] ?? "").toLowerCase();
          push(
            code.includes("insufficient_grant") || code.includes("denied") || rec["denied"] === true,
            `${surface} denial must carry structured insufficient-grant code`,
          );
          push(rec["structured"] !== false, `${surface} denial must be structured`);
        }
      }
      break;
    }
    case "doctor_uninstall_legacy_install": {
      push(ev["legacyDetectedByDoctor"] === true, "legacyDetectedByDoctor must be true");
      push(
        Array.isArray(ev["legacyFindingIds"]) &&
          ev["legacyFindingIds"].length > 0 &&
          ev["legacyFindingIds"].every((entry: unknown) => isNonEmptyString(entry)),
        "legacyFindingIds must be a non-empty string array",
      );
      const removed = ev["uninstallRemovedArtifacts"];
      push(
        (isNonNegInt(removed) && removed > 0) || (Array.isArray(removed) && removed.length > 0),
        "uninstallRemovedArtifacts must be > 0",
      );
      push(ev["remainingCortexArtifacts"] === 0, "remainingCortexArtifacts must be 0");
      push(ev["userFilesUnchanged"] === true, "userFilesUnchanged must be true");
      push(isRecord(ev["userDigestsBefore"]) || Array.isArray(ev["userDigestsBefore"]), "userDigestsBefore must be non-empty");
      push(isRecord(ev["userDigestsAfter"]) || Array.isArray(ev["userDigestsAfter"]), "userDigestsAfter must be non-empty");
      push(sameDigestMap(ev["userDigestsBefore"], ev["userDigestsAfter"]), "user digest map changed");
      push(ev["postUninstallDoctorClean"] === true, "postUninstallDoctorClean must be true");
      push(ev["uninstallIdempotent"] === true, "uninstallIdempotent must be true");
      break;
    }
    case "chromium_ui_cdp_flow": {
      const chromiumPath = ev["chromiumPath"];
      push(
        isNonEmptyString(chromiumPath) &&
          (chromiumPath.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(chromiumPath)) &&
          !/mock|stub|shim|fake|playwright-shim/iu.test(chromiumPath),
        "chromiumPath must be a real absolute binary path",
      );
      push(ev["cdpAttached"] === true, "cdpAttached must be true");
      push(typeof ev["url"] === "string" && /^http:\/\/127\.0\.0\.1:\d+\/ui$/u.test(String(ev["url"])), "url must be a live http://127.0.0.1:<port>/ui URL");
      const flowsRaw = ev["flows"];
      const flowEntries: Rec[] = [];
      if (Array.isArray(flowsRaw)) {
        for (const entry of flowsRaw) if (isRecord(entry)) flowEntries.push(entry);
      } else if (isRecord(flowsRaw)) {
        for (const [key, entry] of Object.entries(flowsRaw)) {
          if (isRecord(entry)) flowEntries.push({ name: key, ...entry });
        }
      }
      const names = new Set(flowEntries.map((entry) => String(entry["name"] ?? entry["flow"] ?? entry["id"] ?? "")));
      for (const expected of P114_EXPECTED_CHROMIUM_FLOWS) {
        push(names.has(expected), `flows must include ${expected}`);
      }
      for (const flow of flowEntries) {
        push(flow["ok"] !== false && flow["passed"] !== false && flow["status"] !== "fail", `flow ${String(flow["name"] ?? "?")} failed`);
        const domAssertion =
          flow["domAssertion"] === true ||
          flow["domChanged"] === true ||
          flow["stateAssertion"] === true ||
          flow["stateChanged"] === true ||
          flow["visible"] === true;
        push(domAssertion, `flow ${String(flow["name"] ?? "?")} missing DOM/state assertion`);
        const serverConfirmed =
          flow["serverConfirmed"] === true ||
          flow["serverSideConfirmed"] === true ||
          flow["serverAssertion"] === true ||
          flow["serverConfirmedAfterReload"] === true;
        push(serverConfirmed, `flow ${String(flow["name"] ?? "?")} missing server-side confirmation`);
      }
      push(ev["pageErrorCount"] === 0, "pageErrorCount must be 0");
      push(ev["consoleErrorCount"] === 0, "consoleErrorCount must be 0");
      push(ev["networkFailureCount"] === 0, "networkFailureCount must be 0");
      push(Array.isArray(ev["pageErrors"]) && ev["pageErrors"].length === 0, "pageErrors must be empty");
      push(Array.isArray(ev["consoleErrors"]) && ev["consoleErrors"].length === 0, "consoleErrors must be empty");
      if (ev["networkFailures"] !== undefined) push(Array.isArray(ev["networkFailures"]) && ev["networkFailures"].length === 0, "networkFailures must be empty");
      if (ev["unhandledRejectionCount"] !== undefined) push(ev["unhandledRejectionCount"] === 0, "unhandledRejectionCount must be 0");
      if (ev["unhandledRejections"] !== undefined) push(Array.isArray(ev["unhandledRejections"]) && ev["unhandledRejections"].length === 0, "unhandledRejections must be empty");
      const shots = ev["screenshotsOrDomDigests"];
      push(
        (Array.isArray(shots) && shots.length > 0) ||
          (isRecord(shots) && Object.keys(shots).length > 0),
        "screenshotsOrDomDigests must be non-empty",
      );
      push(ev["cleanupOk"] === true, "cleanupOk must be true");
      if (ev["domShim"] !== undefined) push(ev["domShim"] === false, "domShim must be false");
      if (ev["realChromium"] !== undefined) push(ev["realChromium"] === true, "realChromium must be true");
      break;
    }
    case "shared_daemon_interop": {
      const daemon = ev["daemon"];
      push(isRecord(daemon), "daemon must be an object");
      if (isRecord(daemon)) {
        push(isPositiveInt(daemon["pid"]), "daemon.pid must be positive");
        push(isPositiveInt(daemon["port"]), "daemon.port must be positive");
        const endpoint = String(daemon["endpoint"] ?? daemon["url"] ?? daemon["address"] ?? "");
        push(/127\.0\.0\.1|localhost/u.test(endpoint), "daemon endpoint must be loopback");
        push(isNonEmptyString(daemon["storePath"] ?? daemon["store"]), "daemon.storePath required");
        push(isSha256Hex(daemon["storeDigest"] ?? daemon["digest"]), "daemon.storeDigest must be sha256 hex");
      }
      const checkSurface = (name: string, surface: unknown): void => {
        push(isRecord(surface), `${name} surface must be executed evidence object`);
        if (!isRecord(surface)) return;
        push(surface["skipped"] !== true && surface["skipped"] !== "true", `${name} surface must not be skipped`);
        push(surface["stubbed"] !== true && surface["stub"] !== true && surface["stubbed"] !== "true", `${name} surface must not be stubbed`);
        push(surface["ok"] !== false && surface["passed"] !== false && surface["success"] !== false, `${name} surface must succeed`);
        push(
          surface["executed"] === true || surface["ran"] === true || surface["real"] === true || surface["structured"] === true || surface["ok"] === true,
          `${name} surface was not genuinely executed`,
        );
        if (surface["exitCode"] !== undefined) push(surface["exitCode"] === 0, `${name} exitCode must be 0`);
      };
      checkSurface("cli", ev["cli"]);
      checkSurface("mcp", ev["mcp"]);
      checkSurface("python", ev["python"]);
      const checksRaw = ev["crossSurfaceChecks"];
      push(Array.isArray(checksRaw) && checksRaw.length >= 3, "crossSurfaceChecks must contain the cross-surface checks");
      const directional = new Set<string>();
      const operations = new Set<string>();
      if (Array.isArray(checksRaw)) {
        for (const check of checksRaw) {
          if (!isRecord(check)) continue;
          push(check["ok"] !== false && check["passed"] !== false && check["status"] !== "fail", "cross-surface check failed");
          push(check["identical"] !== false && check["idsMatch"] !== false && check["idMatch"] !== false && check["scopesMatch"] !== false && check["scopeMatch"] !== false && check["contentMatches"] !== false && check["contentMatch"] !== false && check["matched"] !== false && check["allAgree"] !== false && check["agreement"] !== false, "cross-surface check mismatch");
          const from = String(check["from"] ?? check["source"] ?? check["fromSurface"] ?? check["writer"] ?? "");
          const to = String(check["to"] ?? check["target"] ?? check["toSurface"] ?? check["surface"] ?? check["reader"] ?? "");
          if (P114_EXPECTED_SURFACES.includes(from as never) && P114_EXPECTED_SURFACES.includes(to as never) && from !== to) {
            directional.add(`${from}->${to}`);
          }
          const op = String(check["operation"] ?? check["id"] ?? check["name"] ?? "").toLowerCase();
          for (const required of ["conflict", "forget", "health"]) {
            if (op.includes(required)) operations.add(required);
          }
        }
      }
      for (const from of P114_EXPECTED_SURFACES) {
        for (const to of P114_EXPECTED_SURFACES) {
          if (from === to) continue;
          push(directional.has(`${from}->${to}`), `missing cross-surface direction ${from}->${to}`);
        }
      }
      for (const op of ["conflict", "forget", "health"]) {
        push(operations.has(op), `missing cross-surface agreement check for ${op}`);
      }
      push(isSha256Hex(ev["singleStoreDigest"]), "singleStoreDigest must be sha256 hex");
      if (isRecord(daemon) && isSha256Hex(daemon["storeDigest"])) {
        push(ev["singleStoreDigest"] === daemon["storeDigest"], "singleStoreDigest must equal daemon store digest");
      }
      push(ev["daemonCount"] === 1, "daemonCount must be 1");
      push(ev["reopenPersistenceOk"] === true, "reopenPersistenceOk must be true (no split daemon)");
      if (ev["reopen"] !== undefined) {
        push(isRecord(ev["reopen"]) && ev["reopen"]["ok"] !== false && ev["reopen"]["passed"] !== false, "reopen block must pass");
      }
      break;
    }
    case "pack_and_smoke_verified_quote": {
      push(isNonEmptyString(ev["checkId"]), "checkId must be non-empty");
      push(isNonEmptyString(ev["reportPath"]), "reportPath must be non-empty");
      const quote = ev["quote"];
      push(isNonEmptyString(quote), "quote must be a non-empty recorded quote");
      push(isSha256Hex(ev["quoteDigest"]), "quoteDigest must be sha256 hex");
      if (isNonEmptyString(quote) && isSha256Hex(ev["quoteDigest"])) {
        push(ev["quoteDigest"] === sha256Hex(Buffer.from(quote, "utf8")), "quoteDigest must match sha256(quote)");
      }
      for (const flag of ["preStopObserved", "stopOk", "reopenOk", "postReopenObserved", "verifiedQuote", "reportOk"]) {
        push(ev[flag] === true, `${flag} must be true`);
      }
      for (const alias of ["preStopQuote", "postReopenQuote", "reopenedQuote", "recalledQuote"]) {
        if (ev[alias] !== undefined) {
          push(isNonEmptyString(ev[alias]), `${alias} must be non-empty`);
          if (isNonEmptyString(quote)) push(ev[alias] === quote, `${alias} mismatch against recorded quote`);
        }
      }
      if (ev["skipped"] !== undefined) push(ev["skipped"] === false, "skipped must be false");
      if (ev["genericRestartOnly"] !== undefined) push(ev["genericRestartOnly"] === false, "genericRestartOnly must be false");
      if (ev["byteIdentical"] !== undefined) push(ev["byteIdentical"] === true, "byteIdentical must be true");
      if (isRecord(ev["report"])) {
        const report = ev["report"];
        push(report["ok"] !== false, "report.ok must not be false");
        if (report["quote"] !== undefined && isNonEmptyString(quote)) push(report["quote"] === quote, "report quote mismatch");
        if (report["quoteDigest"] !== undefined && isSha256Hex(ev["quoteDigest"])) push(report["quoteDigest"] === ev["quoteDigest"], "report quoteDigest mismatch");
        if (report["verifiedQuote"] !== undefined) push(report["verifiedQuote"] === true, "report verifiedQuote must be true");
      }
      break;
    }
  }
  return { ok: out.length === 0, reasons: out, evidence: ev };
}

const VALIDATORS: Record<P114GateId, (evidence: unknown) => { ok: boolean; reasons: string[]; evidence: Rec }> = {
  claude_code_mixed_hook_preservation: (evidence) => predicate("claude_code_mixed_hook_preservation", [], evidence),
  pi_hermes_require_grant: (evidence) => predicate("pi_hermes_require_grant", [], evidence),
  doctor_uninstall_legacy_install: (evidence) => predicate("doctor_uninstall_legacy_install", [], evidence),
  chromium_ui_cdp_flow: (evidence) => predicate("chromium_ui_cdp_flow", [], evidence),
  shared_daemon_interop: (evidence) => predicate("shared_daemon_interop", [], evidence),
  pack_and_smoke_verified_quote: (evidence) => predicate("pack_and_smoke_verified_quote", [], evidence),
};

function extractGateEntries(raw: unknown): Map<P114GateId, { claimed: Rec; evidence: Rec }> {
  const map = new Map<P114GateId, { claimed: Rec; evidence: Rec }>();
  if (isRecord(raw)) {
    for (const id of P114_GATE_IDS) {
      const entry = raw[id];
      if (!isRecord(entry)) continue;
      const evidence =
        isRecord(entry["evidence"])
          ? entry["evidence"]
          : isRecord(entry["evidence"]) === false && GATE_REQUIRED_HINTS[id].some((field) => field in entry)
            ? entry
            : {};
      map.set(id, { claimed: entry, evidence });
    }
  } else if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const key = entry["id"] ?? entry["gate"] ?? entry["gateId"];
      if (typeof key !== "string" || !(P114_GATE_IDS as readonly string[]).includes(key)) continue;
      const id = key as P114GateId;
      if (map.has(id)) continue;
      const evidence = isRecord(entry["evidence"]) ? entry["evidence"] : entry;
      map.set(id, { claimed: entry, evidence });
    }
  }
  return map;
}

const GATE_REQUIRED_HINTS: Record<P114GateId, readonly string[]> = {
  claude_code_mixed_hook_preservation: ["foreignHooksBefore", "settingsDigestBefore"],
  pi_hermes_require_grant: ["piDefaultEnabled", "denialEnvelopes"],
  doctor_uninstall_legacy_install: ["legacyDetectedByDoctor", "legacyFindingIds"],
  chromium_ui_cdp_flow: ["chromiumPath", "cdpAttached", "flows"],
  shared_daemon_interop: ["daemon", "crossSurfaceChecks"],
  pack_and_smoke_verified_quote: ["checkId", "quote", "quoteDigest"],
};

function evaluateProtection(raw: unknown): { ok: boolean; reasons: string[]; protection: Rec } {
  if (!isRecord(raw)) {
    return { ok: false, reasons: ["protection: missing protection evidence"], protection: {} };
  }
  const reasons: string[] = [];
  if (raw["protectedTreesUnmodified"] !== true) {
    reasons.push("protection: protectedTreesUnmodified must be true");
  }
  const writesOnlyUnder = raw["writesOnlyUnder"];
  if (!isNonEmptyString(writesOnlyUnder) || !(writesOnlyUnder.startsWith("/tmp/") || writesOnlyUnder.startsWith("/tmp/opencode"))) {
    reasons.push("protection: writesOnlyUnder must be a disposable /tmp path");
  }
  if (isRecord(raw["protectedTreeDigestsBefore"]) && isRecord(raw["protectedTreeDigestsAfter"])) {
    if (canonicalP114Json(raw["protectedTreeDigestsBefore"]) !== canonicalP114Json(raw["protectedTreeDigestsAfter"])) {
      reasons.push("protection: protected tree digests changed");
    }
  }
  if (raw["modified"] === true || raw["ok"] === false || raw["passed"] === false) {
    reasons.push("protection: protected tree mutation flagged");
  }
  const protection = {
    protectedTreesUnmodified: raw["protectedTreesUnmodified"] === true,
    writesOnlyUnder: typeof writesOnlyUnder === "string" ? writesOnlyUnder : "/tmp/opencode",
    ...(isRecord(raw["protectedTreeDigestsBefore"])
      ? { protectedTreeDigestsBefore: raw["protectedTreeDigestsBefore"] }
      : {}),
    ...(isRecord(raw["protectedTreeDigestsAfter"])
      ? { protectedTreeDigestsAfter: raw["protectedTreeDigestsAfter"] }
      : {}),
  };
  return { ok: reasons.length === 0, reasons, protection };
}

function evaluateCalibration(raw: unknown): { ok: boolean; reasons: string[]; calibration: Rec } {
  if (!isRecord(raw)) {
    return { ok: false, reasons: ["discriminator_calibration: missing calibration evidence"], calibration: { required: true, passed: false, passingBaseline: false, twins: [], reasons: ["missing"] } };
  }
  const reasons: string[] = [];
  if (raw["required"] !== true) reasons.push("discriminator_calibration: required must be true");
  const passed = raw["passed"] ?? raw["ok"];
  if (passed !== true) reasons.push("discriminator_calibration: calibration did not pass");
  if (raw["passingBaseline"] === false) reasons.push("discriminator_calibration: baseline did not pass");
  const twinsRaw = Array.isArray(raw["twins"])
    ? raw["twins"]
    : Array.isArray(raw["results"])
      ? raw["results"]
      : Array.isArray(raw["knownBadTwins"])
        ? raw["knownBadTwins"]
        : [];
  const twins: Rec[] = [];
  const covered = new Set<string>();
  for (const twin of twinsRaw) {
    if (!isRecord(twin)) continue;
    const gateId = String(twin["gateId"] ?? twin["id"] ?? "");
    if (!(P114_GATE_IDS as readonly string[]).includes(gateId)) continue;
    covered.add(gateId);
    if (twin["baselinePassed"] === false) reasons.push(`discriminator_calibration: ${gateId} baseline did not pass`);
    if (twin["twinRejected"] !== true) reasons.push(`discriminator_calibration: ${gateId} known-bad twin was not rejected`);
    const failedGate = String(twin["failedGateId"] ?? twin["failedGate"] ?? "");
    if (failedGate !== gateId) reasons.push(`discriminator_calibration: ${gateId} twin did not fail its specific gate`);
    const decision = String(twin["decision"] ?? "retain_parent");
    if (decision !== "retain_parent" && decision !== "reject" && decision !== "fail") {
      reasons.push(`discriminator_calibration: ${gateId} twin decision must retain parent`);
    }
    twins.push({
      gateId,
      baselinePassed: twin["baselinePassed"] === true,
      twinRejected: twin["twinRejected"] === true,
      failedGateId: failedGate === gateId ? gateId : null,
      decision: decision === "retain_parent" ? "retain_parent" : decision,
      ...(typeof twin["reason"] === "string" ? { reason: twin["reason"] } : {}),
    });
  }
  for (const gateId of P114_GATE_IDS) {
    if (!covered.has(gateId)) reasons.push(`discriminator_calibration: missing twin for ${gateId}`);
  }
  const calibration = {
    required: true as const,
    passed: reasons.length === 0,
    passingBaseline: raw["passingBaseline"] !== false,
    twins,
    reasons: reasons.map((reason) => `${reason}`),
  };
  return { ok: reasons.length === 0, reasons, calibration };
}

function evaluateEnvironment(raw: unknown): Rec {
  const env = isRecord(raw) ? raw : {};
  return {
    chromiumPath: isNonEmptyString(env["chromiumPath"]) ? env["chromiumPath"] : null,
    python: isNonEmptyString(env["python"]) ? env["python"] : null,
    bun: isNonEmptyString(env["bun"]) ? env["bun"] : "unknown",
    node: isNonEmptyString(env["node"]) ? env["node"] : "unknown",
  };
}

export function evaluateP114HostPackagingSmoke(rawInput: unknown): Rec {
  const input: Rec = isRecord(rawInput) ? rawInput : {};
  const topReasons: string[] = [];
  if (isRecord(input["input"]) && !isRecord(input["gates"]) && !isRecord(input["gateEvidence"])) {
    return evaluateP114HostPackagingSmoke(input["input"]);
  }
  if (isRecord(input["evidence"]) && !isRecord(input["gates"]) && !isRecord(input["gateEvidence"])) {
    return evaluateP114HostPackagingSmoke(input["evidence"]);
  }
  const gatesSource = input["gates"] ?? undefined;
  const gateEvidence = isRecord(input["gateEvidence"]) ? input["gateEvidence"] : undefined;
  const gatesEntries = extractGateEntries(gatesSource);
  if (Array.isArray(gatesSource)) {
    const seen = new Set<string>();
    for (const entry of gatesSource) {
      if (!isRecord(entry)) {
        topReasons.push("gates: non-object gate entry");
        continue;
      }
      const key = entry["id"] ?? entry["gate"] ?? entry["gateId"];
      if (typeof key !== "string" || !(P114_GATE_IDS as readonly string[]).includes(key)) {
        topReasons.push(`gates: unknown gate id ${String(key)}`);
        continue;
      }
      if (seen.has(key)) topReasons.push(`gates: duplicate gate id ${key}`);
      seen.add(key);
    }
  } else if (isRecord(gatesSource)) {
    for (const key of Object.keys(gatesSource)) {
      if (!(P114_GATE_IDS as readonly string[]).includes(key)) {
        topReasons.push(`gates: unknown gate id ${key}`);
      }
    }
    for (const id of P114_GATE_IDS) {
      if (!(id in gatesSource)) topReasons.push(`gates: missing gate id ${id}`);
    }
  } else if (gatesSource !== undefined) {
    topReasons.push("gates: malformed gates container");
  }

  const verdicts: Record<P114GateId, P114GateVerdict> = {} as Record<P114GateId, P114GateVerdict>;
  const evidenceDigests: Record<P114GateId, string> = {} as Record<P114GateId, string>;
  for (const id of P114_GATE_IDS) {
    const entry = gatesEntries.get(id);
    const directEvidence = gateEvidence?.[id];
    const evidenceSource: unknown = isRecord(entry?.evidence) && Object.keys(entry.evidence).length > 0
      ? entry.evidence
      : isRecord(directEvidence)
        ? directEvidence
        : entry?.evidence;
    const validation = VALIDATORS[id](evidenceSource);
    const reasons = [...validation.reasons];
    let nonPassStatus: P114GateStatus | undefined;
    if (entry) {
      const claimed = entry.claimed;
      const claimedStatus = String(claimed["status"] ?? (claimed["skipped"] === true ? "skipped" : "pass"));
      if (claimedStatus === "inconclusive") nonPassStatus = "inconclusive";
      else if (claimedStatus !== "pass") nonPassStatus = "fail";
      if (claimedStatus !== "pass") {
        reasons.push(`${id}: ${claimedStatus} gate is not passing`);
      }
      if (claimedStatus === "pass") {
        if (claimed["ok"] === false || claimed["passed"] === false) {
          nonPassStatus = "fail";
          reasons.push(`${id}: claimed pass contradicts ok/passed=false`);
        }
        if (Array.isArray(claimed["reasons"]) && claimed["reasons"].length > 0) {
          nonPassStatus = "fail";
          reasons.push(`${id}: claimed pass carries non-empty reasons`);
        }
      }
      if (Array.isArray(claimed["reasons"])) {
        for (const claimedReason of claimed["reasons"]) {
          if (typeof claimedReason === "string" && claimedReason.includes(id)) {
            /* already represented by status */
          }
        }
      }
    }
    for (const check of ["conflict", "forget", "scope", "health"] as const) {
      if (id === "chromium_ui_cdp_flow") {
        const failed = reasons.some((reason) => reason.includes(`flow ${check}`));
        if (failed) reasons.push(`${id}: ${check} flow failed`);
      }
    }
    const status: P114GateStatus =
      nonPassStatus === "inconclusive" && validation.ok
        ? "inconclusive"
        : validation.ok && nonPassStatus === undefined
          ? "pass"
          : "fail";
    const ok = status === "pass" && validation.ok && nonPassStatus === undefined;
    const uniqueReasons = [...new Set(reasons)];
    if (ok) uniqueReasons.length = 0;
    verdicts[id] = {
      id,
      gate: id,
      status: ok ? "pass" : status === "inconclusive" ? "inconclusive" : "fail",
      ok,
      passed: ok,
      reasons: ok ? [] : uniqueReasons.length > 0 ? uniqueReasons : [`${id}: gate failed`],
      evidence: validation.evidence,
      evidenceDigest: sha256Hex(canonicalP114Json(validation.evidence)),
    };
    evidenceDigests[id] = verdicts[id].evidenceDigest;
  }

  const protectionRaw =
    isRecord(input["protection"])
      ? input["protection"]
      : isRecord(input["evidence"]) && isRecord((input["evidence"] as Rec)["protection"])
        ? (input["evidence"] as Rec)["protection"]
        : undefined;
  const protectionEval = evaluateProtection(protectionRaw);
  const calibrationRaw =
    input["discriminatorCalibration"] ??
    (isRecord(input["evidence"]) ? (input["evidence"] as Rec)["discriminatorCalibration"] : undefined);
  const calibrationEval = evaluateCalibration(calibrationRaw);
  const candidateDigestRaw = input["candidateDigest"] ?? input["candidateTreeDigest"];
  const candidateDigest = isSha256Hex(candidateDigestRaw) ? candidateDigestRaw : "";
  const environmentRaw =
    isRecord(input["environment"])
      ? input["environment"]
      : isRecord(input["evidence"])
        ? (input["evidence"] as Rec)["environment"]
        : undefined;
  const environment = evaluateEnvironment(environmentRaw);

  for (const id of P114_GATE_IDS) {
    const gate = verdicts[id];
    if (!gate.ok) topReasons.push(...gate.reasons);
  }
  topReasons.push(...protectionEval.reasons, ...calibrationEval.reasons);
  if (!candidateDigest) topReasons.push("candidate_digest: missing or invalid sha256 candidate digest");
  if (!isRecord(environmentRaw)) topReasons.push("environment: missing environment evidence");
  if (topReasons.includes("gates: malformed gates container")) {
    /* already captured */
  }
  const allGatesPass = P114_GATE_IDS.every((id) => verdicts[id].status === "pass" && verdicts[id].ok === true);
  if (
    !allGatesPass &&
    (input["ok"] === true ||
      input["passed"] === true ||
      input["admit"] === true ||
      input["decision"] === "accept_candidate" ||
      isRecord(input["rollup"]) ||
      isRecord(input["summary"]))
  ) {
    topReasons.push("rollup: tampered ok/admit decision inconsistent with failing gate evidence");
  }
  const uniqueTopReasons = [...new Set(topReasons)];
  const admit =
    allGatesPass &&
    uniqueTopReasons.length === 0 &&
    protectionEval.ok &&
    protectionEval.protection["protectedTreesUnmodified"] === true &&
    calibrationEval.ok &&
    candidateDigest.length === 64;
  if (!admit && uniqueTopReasons.length === 0) {
    uniqueTopReasons.push("admission: one or more gates or invariants failed");
  }
  const receiptBase: Rec = {
    schema: P114_HOST_PACKAGING_SMOKE_SCHEMA,
    parent: P114_HOST_PACKAGING_SMOKE_PARENT,
    candidateDigest,
    admit,
    decision: admit ? "accept_candidate" : "retain_parent",
    reasons: admit ? [] : uniqueTopReasons,
    ok: admit,
    passed: admit,
    valid: admit,
    gates: verdicts,
    environment,
    protection: protectionEval.protection,
    discriminatorCalibration: calibrationEval.calibration,
    evidenceDigests,
  };
  receiptBase["receiptDigest"] = sha256Hex(canonicalP114Json(receiptBase));
  return receiptBase;
}

function gateMapFromReceipt(raw: unknown): { map: Map<string, Rec>; reasons: string[] } {
  const reasons: string[] = [];
  const map = new Map<string, Rec>();
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (!(P114_GATE_IDS as readonly string[]).includes(key)) {
        reasons.push(`gates: unknown gate id ${key}`);
        continue;
      }
      if (!isRecord(value)) {
        reasons.push(`gate ${key}: verdict must be an object`);
        continue;
      }
      const id = String(value["id"] ?? value["gate"] ?? key);
      if (id !== key) reasons.push(`gate ${key}: id mismatch (${id})`);
      map.set(key, value);
    }
  } else if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry)) {
        reasons.push("gates: non-object gate verdict");
        continue;
      }
      const key = String(entry["id"] ?? entry["gate"] ?? entry["gateId"] ?? "");
      if (!(P114_GATE_IDS as readonly string[]).includes(key)) {
        reasons.push(`gates: unknown gate id ${key}`);
        continue;
      }
      if (map.has(key)) reasons.push(`gates: duplicate gate id ${key}`);
      map.set(key, entry);
    }
  } else {
    reasons.push("gates: missing gates collection");
  }
  for (const id of P114_GATE_IDS) {
    if (!map.has(id)) reasons.push(`gates: missing gate id ${id}`);
  }
  return { map, reasons };
}

export function verifyP114HostPackagingSmokeReceipt(receipt: unknown): P114ReceiptVerification {
  const reasons: string[] = [];
  if (!isRecord(receipt)) {
    return { ok: false, valid: false, reasons: ["receipt: must be an object"] };
  }
  if (receipt["schema"] !== P114_HOST_PACKAGING_SMOKE_SCHEMA) {
    reasons.push(`schema: must equal ${P114_HOST_PACKAGING_SMOKE_SCHEMA}`);
  }
  if (receipt["parent"] !== P114_HOST_PACKAGING_SMOKE_PARENT) {
    reasons.push(`parent: must equal ${P114_HOST_PACKAGING_SMOKE_PARENT}`);
  }
  const gateInfo = gateMapFromReceipt(receipt["gates"]);
  reasons.push(...gateInfo.reasons);
  const evidenceDigests = isRecord(receipt["evidenceDigests"]) ? receipt["evidenceDigests"] : {};
  let allGatesPass = gateInfo.map.size === P114_GATE_COUNT;
  for (const id of P114_GATE_IDS) {
    const entry = gateInfo.map.get(id);
    if (!entry) {
      allGatesPass = false;
      continue;
    }
    const status = String(entry["status"] ?? "");
    if (status !== "pass" && status !== "fail" && status !== "inconclusive") {
      reasons.push(`gate ${id}: invalid status ${status}`);
      allGatesPass = false;
      continue;
    }
    const ok = entry["ok"];
    const passed = entry["passed"];
    const gateReasons = Array.isArray(entry["reasons"]) ? entry["reasons"].filter((r: unknown) => typeof r === "string") : [];
    if (!Array.isArray(entry["reasons"])) reasons.push(`gate ${id}: reasons must be an array`);
    if (status === "pass") {
      if (ok !== true || passed !== true) {
        reasons.push(`gate ${id}: pass verdict must have ok=true and passed=true`);
        allGatesPass = false;
      }
      if (gateReasons.length > 0) {
        reasons.push(`gate ${id}: passing gate must not carry reasons`);
        allGatesPass = false;
      }
    } else {
      allGatesPass = false;
      if (ok !== false || (passed !== undefined && passed !== false)) {
        reasons.push(`gate ${id}: non-pass verdict must have ok=false and passed=false`);
      }
      if (gateReasons.length === 0) reasons.push(`gate ${id}: non-pass verdict must carry reasons`);
      if (gateReasons.some((reason: string) => !reason.startsWith(`${id}:`) && !reason.includes(id))) {
        reasons.push(`gate ${id}: non-pass reasons must be gate-prefixed`);
      }
    }
    const validation = VALIDATORS[id](entry["evidence"]);
    if (!validation.ok) {
      if (status === "pass") reasons.push(`gate ${id}: pass contradicts failing semantic evidence`);
      for (const failure of validation.reasons) reasons.push(failure);
      allGatesPass = false;
    }
    const digest = sha256Hex(canonicalP114Json(validation.evidence));
    if (typeof entry["evidenceDigest"] === "string" && entry["evidenceDigest"] !== digest) {
      reasons.push(`gate ${id}: evidenceDigest mismatch`);
    }
    if (typeof evidenceDigests[id] === "string" && evidenceDigests[id] !== digest) {
      reasons.push(`gate ${id}: evidenceDigests mismatch`);
    }
    if (evidenceDigests[id] === undefined) {
      reasons.push(`gate ${id}: missing evidenceDigests entry`);
    }
  }
  if (isRecord(receipt["environment"])) {
    if (!isRecord(receipt["environment"])) reasons.push("environment: malformed");
  } else {
    reasons.push("environment: missing environment object");
  }
  const protection = isRecord(receipt["protection"]) ? receipt["protection"] : undefined;
  if (!protection || protection["protectedTreesUnmodified"] !== true) {
    reasons.push("protection: protectedTreesUnmodified must be true");
  } else if (
    !isNonEmptyString(protection["writesOnlyUnder"]) ||
    !(protection["writesOnlyUnder"].startsWith("/tmp/") || protection["writesOnlyUnder"].startsWith("/tmp/opencode"))
  ) {
    reasons.push("protection: writesOnlyUnder must be a disposable /tmp path");
  } else if (
    isRecord(protection["protectedTreeDigestsBefore"]) &&
    isRecord(protection["protectedTreeDigestsAfter"]) &&
    canonicalP114Json(protection["protectedTreeDigestsBefore"]) !== canonicalP114Json(protection["protectedTreeDigestsAfter"])
  ) {
    reasons.push("protection: protected tree digests changed");
  }
  const calibration = evaluateCalibration(receipt["discriminatorCalibration"]);
  if (!calibration.ok) reasons.push(...calibration.reasons);
  const candidateDigest = receipt["candidateDigest"];
  const candidateOk = isSha256Hex(candidateDigest);
  const admit = receipt["admit"];
  const decision = receipt["decision"];
  if (typeof admit !== "boolean") reasons.push("admit: must be boolean");
  if (decision !== "accept_candidate" && decision !== "retain_parent") {
    reasons.push("decision: must be accept_candidate or retain_parent");
  }
  const topReasons = Array.isArray(receipt["reasons"])
    ? receipt["reasons"].filter((reason: unknown) => typeof reason === "string")
    : [];
  if (!Array.isArray(receipt["reasons"])) reasons.push("reasons: must be an array");
  const expectedAdmit = allGatesPass && protection?.protectedTreesUnmodified === true && calibration.ok && candidateOk;
  if (admit === true) {
    if (!candidateOk) reasons.push("candidateDigest: missing or invalid sha256 on accepted receipt");
    if (!allGatesPass) reasons.push("admit: true contradicts failing gates");
    if (!calibration.ok) reasons.push("admit: true contradicts failed discriminator calibration");
    if (topReasons.length > 0) reasons.push("admit: true with non-empty top-level reasons");
    if (decision !== "accept_candidate") reasons.push("decision: admit=true must be accept_candidate");
  } else if (admit === false) {
    if (decision !== "retain_parent") reasons.push("decision: admit=false must be retain_parent");
    if (topReasons.length === 0) reasons.push("reasons: non-admit receipt must carry non-empty reasons");
  }
  if ((typeof receipt["ok"] === "boolean" && receipt["ok"] !== admit) ||
      (typeof receipt["passed"] === "boolean" && receipt["passed"] !== admit) ||
      (typeof receipt["valid"] === "boolean" && receipt["valid"] !== admit)) {
    reasons.push("ok/rollup: rollup flags inconsistent with admit");
  }
  if (admit === true && !expectedAdmit) reasons.push("admit: inconsistent with gate/evidence state");
  if (isRecord(receipt["rollup"]) && isRecord(receipt["summary"]) && admit === true && !allGatesPass) {
    reasons.push("rollup: tampered rollup overrides failing gate evidence");
  }
  const baseForDigest: Rec = { ...receipt };
  delete baseForDigest["receiptDigest"];
  if (hasNonFinite(baseForDigest)) reasons.push("receipt: non-finite number present");
  if (typeof receipt["receiptDigest"] === "string") {
    const expectedDigest = sha256Hex(canonicalP114Json(baseForDigest));
    if (receipt["receiptDigest"] !== expectedDigest) reasons.push("receiptDigest: mismatch");
  } else {
    reasons.push("receiptDigest: missing");
  }
  const unique = [...new Set(reasons)];
  return { ok: unique.length === 0, valid: unique.length === 0, reasons: unique };
}

export const verifyP114HostPackagingReceipt = verifyP114HostPackagingSmokeReceipt;
export const verifyP114HostPackagingSmoke = verifyP114HostPackagingSmokeReceipt;
export const verifyP114HostPackaging = verifyP114HostPackagingSmokeReceipt;

export async function runP114HostPackagingSmoke(options: unknown = {}): Promise<Rec> {
  if (isRecord(options) && (isRecord(options["gates"]) || isRecord(options["gateEvidence"]) || isRecord(options["evidence"]))) {
    return evaluateP114HostPackagingSmoke(options);
  }
  return evaluateP114HostPackagingSmoke({});
}

export const runHostPackagingSmoke = runP114HostPackagingSmoke;
export const evaluateHostPackagingSmoke = evaluateP114HostPackagingSmoke;
export const evaluateP114HostPackaging = evaluateP114HostPackagingSmoke;
export const runP114HostPackaging = runP114HostPackagingSmoke;

if (import.meta.main) {
  const path = process.argv[2];
  try {
    if (path) {
      const parsed: unknown = JSON.parse(await Bun.file(path).text());
      const verifyMode = process.argv.includes("--verify");
      const out = verifyMode
        ? verifyP114HostPackagingSmokeReceipt(parsed)
        : evaluateP114HostPackagingSmoke(parsed);
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      const pass = verifyMode
        ? (out as P114ReceiptVerification).ok === true
        : (out as Rec)["admit"] === true;
      if (!pass) process.exit(1);
    } else {
      const out = await runP114HostPackagingSmoke();
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      if (out["admit"] !== true) process.exit(1);
    }
  } catch (error) {
    process.stderr.write(`p114-host-packaging-smoke: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
