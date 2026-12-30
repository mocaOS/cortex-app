/**
 * Wave 110 Lane 6 — public-claim parity verifier (`cortex/p110-public-claims@1`).
 * Read-only, offline, fail-closed: binds current numeric scores in the two
 * public guides to their named measured receipts, requires explicit historical
 * labels, pins source-derived abstention values and audits OpenAPI/manifest.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const P110_PUBLIC_CLAIMS_SCHEMA = "cortex/p110-public-claims@1" as const;
export const P110_GUIDE_PATH = "apps/docs/pages/guides/models-and-tiers.mdx";
export const P110_AUTHORED_PATH = "apps/docs/pages/benchmarks/authored.mdx";
export const P110_TIER_RECEIPT_PATH = "evals/tier-ladder/results/tier-comparison.json";
export const P110_RECONCILIATION_RECEIPT_PATH = "evals/tier-ladder/results/reconciliation-2026-12-11-vs-17.json";
export const P110_LIVE_RECEIPT_PATH = "evals/live-benchmark/results/live-4model-report.json";
export const P110_CONFORMANCE_RECEIPT_PATH = "evals/conformance/results/conformance-report.json";
export const P110_V1_RECEIPT_PATH = "evals/v1-comparison/results.json";
export const P110_OPENAPI_PATH = "apps/docs/apis/openapi.yaml";
export const P110_MANIFEST_PATH = "apps/skills-portal/public/index.json";
export const P110_SKILL_PATH = "apps/skills-portal/public/cortex/SKILL.md";
export const P110_ROOT_SKILL_PATH = "apps/skills-portal/public/SKILL.md";
export const P110_PACKAGE_PATH = "package.json";
export const P110_EXPANDED_CORPUS_PATH = "evals/abstention-bench/src/expanded-corpus.ts";
export const P110_README_PATH = "README.md";
export const P110_OPERATIONS_PATH = "apps/docs/pages/benchmarks/operations.mdx";
export const P110_SCALE_CONTRACT = { paceMs: 1000, eventsCount: 1800, pacedWindowMs: 1_800_000 } as const;
export const P110_DEFAULT_UNMEASURED_TRACK_IDS = [
  "rust_native_uncompiled",
  "docker_unclaimed",
  "external_dataset_longmemeval",
  "pinned_reader_and_human_judge_calibration",
  "third_party_host_utility",
  "full_30min_60k_352k_stress",
] as const;
export const P110_UNMEASURED_QUALIFIER_RE =
  /\b(?:unmeasured|unclaimed|uncompiled|source[- ]reviewed\s+only|explicitly\s+unmeasured|never|not\s+(?:yet\s+)?(?:measured|claimed|verified|supplied|provided|included|available|counted|a\s+claim|required|needed|used|part\s+of|the\s+external|an?\s+external|external\s+vendor|by\s+an?\s+llm\s+judge)|no\s+(?:binary|cargo\s+(?:build|test)|container|docker|receipt|score|external|live|measured|production|trace|service\s+trace|official)|absent|missing|pending|planned|roadmap|future\s+work|authored|synthetic|fixture(?:s|\s+only)?|mock(?:ed)?|degraded|requires?|required|needs?|prerequisite|precondition|do(?:es)?\s+not\s+(?:count|qualify)|rather\s+than|instead\s+of|without\s+(?:a\s+)?(?:docker|container|compiled|binary|live))\b/iu;
export const P110_INTERNAL_JARGON_RE =
  /\b(?:campaigns?|p\d{2,3}-\d{2}|p1\d{2}|w\d{3}(?:-\d{2,4})?|wave\s*#?\s*(?:\d+|[A-Z]\d+)|lane\s*#?\s*\d+|seals?\s*\d+|spec\s*\d+|subagent|workers\/\d+|candidates\/\d+|red[- ]proof)\b/iu;

export const P110_UNMEASURED_CLAIM_RULES: readonly {
  trackId: string;
  subject: RegExp;
  assertion?: RegExp;
}[] = [
  {
    trackId: "rust_native_uncompiled",
    subject: /\b(?:native\s+)?rust\b|\bcortexd\b|\bnative\/cortexd\b|\bcargo\s+(?:build|test)\b/iu,
  },
  {
    trackId: "docker_unclaimed",
    subject: /\bDocker(?:file(?:\.cortex)?)?\b|\bcontainer\s+(?:image|runtime|build|smoke|healthcheck|deployment)\b|\bcompose\s+(?:stack|file|service)\b/iu,
    assertion: /\b(?:builds?|built|passes?|passed|runs?|running|verified|healthcheck|smoke|deploy(?:ed|ment)?|tested|works?|measured|receipt)\b/iu,
  },
  {
    trackId: "external_dataset_longmemeval",
    subject: /\bexternal[- ]+(?:datasets?|benchmarks?|corpus|corpora)\b|\b(?:licensed\s+)?(?:LongMemEval(?:-S)?\s+(?:dataset|benchmark|full|corpus)|NFCorpus|GraphRAG-Bench\s+dataset|KILT\s+full)\b/iu,
    assertion: /\b(?:measured|scores?|scored|benchmarked|results?|receipt|leaderboard|outperform|beats?|ranking|evaluat(?:ed|ion)|graded|passes?|passed|verified|ran|run|published)\b/iu,
  },
  {
    trackId: "external_dataset_longmemeval",
    subject: /\b(?:LongMemEval|NFCorpus|GraphRAG-Bench|KILT)\b[^.]{0,60}\bevaluat(?:ed|ion)\b/iu,
  },
  {
    trackId: "pinned_reader_and_human_judge_calibration",
    subject: /\blive[- ]+(?:llm|llms|model|models|provider|providers|api|judge)s?\b|\b(?:llm|human)[- ]+judge\b|\bpinned[- ]+reader\b|\bjudge[- ]+calibration\b/iu,
  },
  {
    trackId: "third_party_host_utility",
    subject: /\bthird[- ]party\s+host(?:\s+utility)?\b|\breal\s+installed\s+host\b/iu,
  },
  {
    trackId: "full_30min_60k_352k_stress",
    subject: /\b(?:30[- ]min(?:ute)?s?|1\s*event\s*\/\s*s|1,?800\s*(?:events?|seconds?)|five[- ]start|six[- ]start|5[- ]start|6[- ]start|60k\s*\/\s*160k|352,?342|352k|2,?048[- ]dim(?:ensional)?|6\s*GiB|soak)\b/iu,
  },
];
export const P110_JARGON_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  [P110_OPENAPI_PATH]: ["Wave 57", "Wave P3"],
};
export interface P110PublicClaimPolicyAudit {
  scannedSurfaces: string[];
  unmeasuredFindings: number;
  jargonFindings: number;
  fastPreviewFindings: number;
  passed: boolean;
}
export interface P110ScaleFitValidation {
  ok: boolean;
  claimedFit: boolean;
  fastPreviewOnly: boolean;
  errors: string[];
}
export interface P110PolicyFinding {
  line: number;
  sentence: string;
  token: string;
  trackId?: string;
  reason?: string;
}

export const P110_HISTORICAL_CLAIMS = {
  tauSweep: {
    "0.45": { composite: 91.19, escalationRate: 32.5 },
    "0.50": { composite: 91.6, escalationRate: 38.9 },
    "0.60": { composite: 91.14, escalationRate: 41.4 },
    "0.65": { composite: 90.91, escalationRate: 41.4 },
  },
  preQueryAdaptive: { delta: 2.19, ratio: 2.4 },
  highSignal: { gap: 1.12, transitions: ["60.45 → 68.10", "62.24 → 72.81", "75.04 → 85.85", "76.16 → 88.04"], embedC: 2058, embedD: 22480 },
  crossLingualBefore: 0.975,
} as const;

export const P110_SOURCE_DERIVED_ABSTENTION_CLAIMS = {
  splitHash: "940cfdf20cdfe0958c921be1f129fba37a01e89268f89ae444558c7767cb5411",
  probes: 160, queries: 90, dev: 64, tested: 96,
  aurc: 0.3582, threshold: 0.060912,
  heldout: { coverage: 61.5, correctAbstention: 47.6, falseAbstention: 7.7, falseAnswer: 52.4, hardNegativeFalseAnswer: 89.5 },
  hardNegative: ["100% (6/6)", "100% (10/10)", "85.7% (6/7)", "77.8% (7/9)"],
  baselineQueries: 90, baselineRecall5: 100, baselineCorrectAbstention: 45.5,
} as const;

export type P110ClaimKind = "current" | "historical" | "source_derived" | "integrity";
export type P110ErrorCode =
  | "missing_file" | "malformed_receipt" | "receipt_schema_mismatch" | "score_mismatch"
  | "claim_missing" | "uncovered_score_token" | "historical_claim_unlabeled"
  | "historical_value_mismatch" | "current_claim_labeled_historical" | "source_derived_mismatch"
  | "openapi_route_missing" | "openapi_version_mismatch" | "manifest_hash_mismatch"
  | "manifest_version_mismatch" | "manifest_skill_missing" | "doc_canonical_identity_mismatch"
  | "unmeasured_claim" | "internal_wave_jargon" | "fast_preview_fit_claim";

export interface P110ClaimResult {
  id: string; docPath: string; line?: number; kind: P110ClaimKind; label: string;
  found: string; expected: string; status: "pass" | "fail"; errorCode?: P110ErrorCode; reason?: string;
}
export interface P110ReceiptDigest { path: string; sha256: string; bytes: number; schema?: string; }
export interface P110OpenApiAudit {
  version: string | null; citedRoutes: Array<{ method: string | null; path: string; line: number; present: boolean }>;
  missing: string[]; passed: boolean;
}
export interface P110ManifestAudit {
  manifestVersion: number | null; rootVersion: string | null; cortexVersion: string | null;
  checkedFiles: number; mismatches: Array<{ path: string; reason: string }>;
  versionAgreement: boolean; passed: boolean;
}
export interface P110PublicClaimSources {
  guide: string; authored: string; openapiYaml: string; manifestJson: unknown; packageJson: unknown;
  cortexSkill: string; rootSkill: string; tierReceipt: unknown; reconciliationReceipt: unknown;
  liveReceipt: unknown; conformanceReceipt: unknown; v1Receipt: unknown; expandedCorpusSource: string;
  fileBytes?: Record<string, string | Uint8Array>;
  readme?: string;
  operations?: string;
  publicClaims?: readonly unknown[];
  scaleClaims?: readonly unknown[];
}
export interface P110PublicClaimsResult {
  schema: typeof P110_PUBLIC_CLAIMS_SCHEMA; ok: boolean; passed: boolean; strict: boolean;
  checkedClaims: number; passedClaims: number; failedClaims: P110ClaimResult[];
  warnings: string[]; errors: string[]; historicalClaims: P110ClaimResult[];
  sourceDerivedClaims: P110ClaimResult[]; receipts: P110ReceiptDigest[];
  openapi: P110OpenApiAudit; manifest: P110ManifestAudit; receiptsConsistent: boolean;
  reasons: string[]; evidenceDigests: Record<string, string>;
  policy: P110PublicClaimPolicyAudit;
}
export interface P110PublicClaimsOptions {
  strict?: boolean;
  publicClaims?: readonly unknown[];
  scaleClaims?: readonly unknown[];
  claims?: readonly unknown[];
  readme?: string;
  operations?: string;
}
export interface ParsedTable {
  heading: string; header: string[]; rows: Array<{ cells: string[]; line: number }>; line: number;
}

const SHA256 = /^[0-9a-f]{64}$/;
const HIST_RE = /\b(?:historical(?:ly)?|archived|superseded|non-?canonical|not\s+canonical|prior\s+(?:run|receipt|ladder|report)|earlier\s+(?:run|receipt|report|baseline)|previous\s+(?:run|receipt)|Dec(?:ember)?\s+1[12]|2f7e6bd|9a21ead|old\s+run)\b/iu;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const sha256Hex = (v: string | Uint8Array): string => createHash("sha256").update(v).digest("hex");
const compact = (v: string): string => v.replace(/[`*]/gu, "").replace(/\s+/gu, " ").trim();
const cleanCell = (v: string): string => v.replace(/\*\*/gu, "").replace(/`/gu, "").trim();
const lineOf = (source: string, index: number): number => source.slice(0, Math.max(0, index)).split(/\r?\n/u).length;

function splitRow(line: string): string[] {
  return line.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|").map((cell) => cell.trim());
}

export function parseP110MarkdownTables(source: string): ParsedTable[] {
  const lines = source.split(/\r?\n/u);
  const tables: ParsedTable[] = [];
  let heading = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const headingMatch = /^\s*#{1,6}\s+(.*)$/u.exec(line);
    if (headingMatch) {
      heading = (headingMatch[1] ?? "").replace(/\s+#+\s*$/u, "").trim();
      continue;
    }
    if (!/^\s*\|/u.test(line)) continue;
    const separator = lines[i + 1] ?? "";
    if (!/^\s*\|[\s:|-]+\|\s*$/u.test(separator)) continue;
    const header = splitRow(line);
    const rows: Array<{ cells: string[]; line: number }> = [];
    let j = i + 2;
    for (; j < lines.length; j += 1) {
      if (!/^\s*\|/u.test(lines[j] ?? "")) break;
      rows.push({ cells: splitRow(lines[j] ?? ""), line: j + 1 });
    }
    tables.push({ heading, header, rows, line: i + 1 });
    i = j - 1;
  }
  return tables;
}

function tierLetter(cell: string): string | undefined {
  const bold = /\*\*([ABCD])\*\*/u.exec(cell);
  if (bold) return bold[1];
  const plain = /^([ABCD])\b/u.exec(cleanCell(cell));
  return plain?.[1];
}

function firstNumber(cell: string): number | undefined {
  const normalized = cleanCell(cell).replace(/\u2212/gu, "-");
  const match = /[-+]?\d[\d,]*(?:\.\d+)?/u.exec(normalized);
  if (!match) return undefined;
  const n = Number(match[0].replace(/,/gu, ""));
  return Number.isFinite(n) ? n : undefined;
}

function headerIndex(table: ParsedTable, predicate: (cell: string) => boolean): number {
  return table.header.findIndex((cell) => predicate(cleanCell(cell)));
}

function findTable(tables: ParsedTable[], predicate: (table: ParsedTable) => boolean): ParsedTable | undefined {
  return tables.find(predicate);
}

function tierRow(table: ParsedTable, letter: string): { cells: string[]; line: number } | undefined {
  return table.rows.find((row) => tierLetter(row.cells[0] ?? "") === letter);
}

function getNum(obj: unknown, path: string[], fallback = Number.NaN): number {
  let cur: unknown = obj;
  for (const key of path) {
    if (!isRec(cur)) return fallback;
    cur = cur[key];
  }
  return typeof cur === "number" && Number.isFinite(cur) ? cur : fallback;
}

function getRecord(obj: unknown, path: string[]): Rec | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (!isRec(cur)) return undefined;
    cur = cur[key];
  }
  return isRec(cur) ? cur : undefined;
}

function getTier(receipt: unknown, letter: string): Rec | undefined {
  const tiers = getRecord(receipt, [])?.["tiers"];
  if (!Array.isArray(tiers)) return undefined;
  return tiers.find((entry) => isRec(entry) && entry["tier"] === letter) as Rec | undefined;
}

function getSuite(tier: Rec | undefined, suiteId: string): Rec | undefined {
  if (!tier) return undefined;
  const suites = tier["suites"];
  if (!Array.isArray(suites)) return undefined;
  return suites.find((entry) => isRec(entry) && entry["suite"] === suiteId) as Rec | undefined;
}

function getLiveArm(live: unknown, id: string): Rec | undefined {
  const arms = getRecord(live, [])?.["arms"];
  if (!Array.isArray(arms)) return undefined;
  return arms.find((entry) => isRec(entry) && entry["id"] === id) as Rec | undefined;
}

function liveComparison(live: unknown, id: string): Rec | undefined {
  const comparisons = getRecord(live, [])?.["comparisons"];
  if (!Array.isArray(comparisons)) return undefined;
  return comparisons.find((entry) => isRec(entry) && entry["id"] === id) as Rec | undefined;
}

interface AuditState {
  result: P110PublicClaimsResult;
  claim(entry: Omit<P110ClaimResult, "status"> & { pass: boolean }): P110ClaimResult;
}

function createState(strict: boolean): AuditState {
  const result: P110PublicClaimsResult = {
    schema: P110_PUBLIC_CLAIMS_SCHEMA, ok: false, passed: false, strict,
    checkedClaims: 0, passedClaims: 0, failedClaims: [], warnings: [], errors: [],
    historicalClaims: [], sourceDerivedClaims: [], receipts: [],
    openapi: { version: null, citedRoutes: [], missing: [], passed: false },
    manifest: { manifestVersion: null, rootVersion: null, cortexVersion: null, checkedFiles: 0, mismatches: [], versionAgreement: false, passed: false },
    receiptsConsistent: false, reasons: [], evidenceDigests: {},
    policy: { scannedSurfaces: [], unmeasuredFindings: 0, jargonFindings: 0, fastPreviewFindings: 0, passed: false },
  };
  return {
    result,
    claim(entry) {
      result.checkedClaims += 1;
      const { pass, ...rest } = entry;
      const claim: P110ClaimResult = { ...rest, status: pass ? "pass" : "fail" };
      if (pass) {
        result.passedClaims += 1;
        if (claim.kind === "historical") result.historicalClaims.push(claim);
        if (claim.kind === "source_derived") result.sourceDerivedClaims.push(claim);
      } else {
        result.failedClaims.push(claim);
        const code = claim.errorCode ?? "score_mismatch";
        const msg = `${code}: ${claim.docPath}${claim.line !== undefined ? `:${claim.line}` : ""} [${claim.id}] ${claim.label}: found=${claim.found} expected=${claim.expected}${claim.reason ? ` (${claim.reason})` : ""}`;
        result.errors.push(msg);
      }
      return claim;
    },
  };
}

function checkText(
  st: AuditState,
  opts: {
    id: string; docPath: string; source: string; kind: P110ClaimKind; label: string;
    found: string; expected: string; pass: boolean; index?: number; line?: number;
    errorCode?: P110ErrorCode; reason?: string;
  },
): P110ClaimResult {
  return st.claim({
    id: opts.id, docPath: opts.docPath,
    line: opts.line ?? (opts.index !== undefined ? lineOf(opts.source, opts.index) : undefined),
    kind: opts.kind, label: opts.label, found: opts.found, expected: opts.expected,
    pass: opts.pass, errorCode: opts.errorCode, reason: opts.reason,
  });
}

export function validateScaleFitClaim(value: unknown): P110ScaleFitValidation {
  const errors: string[] = [];
  if (!isRec(value)) {
    return { ok: true, claimedFit: false, fastPreviewOnly: false, errors };
  }
  const blocks: Rec[] = [value];
  for (const key of ["paced", "pacedMetrics", "footprint"]) {
    if (isRec(value[key])) blocks.push(value[key] as Rec);
  }
  let touched = false;
  let claimedFit = false;
  let fastPreviewOk = false;
  const reasons: string[] = [];
  let fastFlag = false;
  let pacedBelow = false;
  let nestedFalse = false;
  let fullWindowProof = false;
  let sawEventsCount = false;
  let sawPaceMs = false;
  let windowMsValue: number | undefined;
  for (const block of blocks) {
    for (const key of ["fitClaim", "fastPreviewOk", "fitReasons", "pacedWindowContractMet", "pacedWindowMs", "requiredPacedWindowMs", "eventsCount", "paceMs", "pacedWindowMs", "windowMs", "durationMs"]) {
      if (key in block) touched = true;
    }
    if ("fitClaim" in block) {
      if (typeof block["fitClaim"] !== "boolean") errors.push("fitClaim must be a boolean");
      else if (block["fitClaim"] === true) claimedFit = true;
      else if (block !== value && block["fitClaim"] === false && value["fitClaim"] === true) nestedFalse = true;
    }
    if ("fastPreviewOk" in block) {
      if (typeof block["fastPreviewOk"] !== "boolean") errors.push("fastPreviewOk must be a boolean");
      else if (block["fastPreviewOk"] === true) fastPreviewOk = true;
    }
    if ("fast" in block) {
      if (typeof block["fast"] !== "boolean") errors.push("fast must be a boolean");
      else if (block["fast"] === true) fastFlag = true;
    }
    if ("fitReasons" in block) {
      if (!Array.isArray(block["fitReasons"])) errors.push("fitReasons must be an array");
      else {
        for (const reason of block["fitReasons"] as unknown[]) {
          if (typeof reason !== "string" || reason.trim().length === 0) errors.push("fitReasons entries must be non-empty strings");
          else reasons.push(reason);
        }
      }
    }
    if ("pacedWindowContractMet" in block) {
      if (typeof block["pacedWindowContractMet"] !== "boolean") errors.push("pacedWindowContractMet must be a boolean");
      else if (block["pacedWindowContractMet"] === false) pacedBelow = true;
    }
    const pacedMs = typeof block["pacedWindowMs"] === "number" ? block["pacedWindowMs"] : undefined;
    const requiredMs = typeof block["requiredPacedWindowMs"] === "number" ? block["requiredPacedWindowMs"] : undefined;
    if (pacedMs !== undefined && (!Number.isFinite(pacedMs) || pacedMs < 0)) errors.push("pacedWindowMs must be finite and >= 0");
    if (requiredMs !== undefined && (!Number.isFinite(requiredMs) || requiredMs <= 0)) errors.push("requiredPacedWindowMs must be finite and > 0");
    if (pacedMs !== undefined && requiredMs !== undefined && pacedMs < requiredMs) pacedBelow = true;
    if (typeof block["eventsCount"] === "number") {
      sawEventsCount = true;
      if (!Number.isFinite(block["eventsCount"]) || block["eventsCount"] < 0) errors.push("eventsCount must be finite and >= 0");
    }
    if (typeof block["paceMs"] === "number") {
      sawPaceMs = true;
      if (!Number.isFinite(block["paceMs"]) || block["paceMs"] <= 0) errors.push("paceMs must be finite and > 0");
    }
    if (sawEventsCount && sawPaceMs) {
      const ev = Number(block["eventsCount"] ?? value["eventsCount"]);
      const pace = Number(block["paceMs"] ?? value["paceMs"]);
      if (Number.isFinite(ev) && Number.isFinite(pace)) {
        if (pace !== P110_SCALE_CONTRACT.paceMs || ev < P110_SCALE_CONTRACT.eventsCount || ev * pace < P110_SCALE_CONTRACT.pacedWindowMs) {
          pacedBelow = true;
        } else {
          fullWindowProof = true;
        }
      }
    }
    for (const key of ["pacedWindowMs", "windowMs", "durationMs"] as const) {
      const candidate = block[key];
      if (typeof candidate === "number" && Number.isFinite(candidate)) {
        if (windowMsValue === undefined || candidate > windowMsValue) windowMsValue = candidate;
        if (candidate < P110_SCALE_CONTRACT.pacedWindowMs) pacedBelow = true;
      }
    }
  }
  if (!touched) {
    return { ok: true, claimedFit: false, fastPreviewOnly: false, errors: [] };
  }
  if (windowMsValue !== undefined && windowMsValue >= P110_SCALE_CONTRACT.pacedWindowMs) fullWindowProof = true;
  if (reasons.includes("paced_window_below_contract")) pacedBelow = true;
  if (claimedFit) {
    if (fastFlag) errors.push("fast=true cannot support a full-contract fitClaim");
    if (fastPreviewOk) errors.push("fastPreviewOk and fitClaim overlap");
    if (reasons.length > 0) errors.push("fitClaim must be false when fitReasons are non-empty");
    if (pacedBelow) errors.push("fitClaim must be false when paced_window_below_contract");
    if (nestedFalse) errors.push("fitClaim=true contradicts nested paced/footprint fitClaim=false");
    if (!fullWindowProof) errors.push("fitClaim requires explicit full paced-window proof (paceMs=1000, eventsCount>=1800, pacedWindowMs>=1800000)");
  }
  if (fastPreviewOk && !claimedFit) {
    if (!pacedBelow) errors.push("fastPreviewOk requires paced_window_below_contract");
  }
  const unique = [...new Set(errors)];
  return {
    ok: unique.length === 0,
    claimedFit,
    fastPreviewOnly: fastPreviewOk && !claimedFit && pacedBelow,
    errors: unique,
  };
}

export function scanPublicClaimPolicyText(
  source: string,
  docPath: string,
  options: { jargonAllowlist?: readonly string[] } = {},
): {
  unmeasured: Array<{ trackId: string; token: string; line: number; sentence: string }>;
  jargon: Array<{ token: string; line: number; sentence: string }>;
  fastPreviewFit: Array<{ token: string; line: number; sentence: string; reason: string }>;
} {
  const unmeasured: Array<{ trackId: string; token: string; line: number; sentence: string }> = [];
  const jargon: Array<{ token: string; line: number; sentence: string }> = [];
  const fastPreviewFit: Array<{ token: string; line: number; sentence: string; reason: string }> = [];
  if (typeof source !== "string" || source.length === 0) {
    return { unmeasured, jargon, fastPreviewFit };
  }
  // Jargon scan line-by-line with per-surface legacy allowlist masking.
  let jargonSource = source;
  for (const allowed of options.jargonAllowlist ?? []) {
    if (typeof allowed === "string" && allowed.length > 0) {
      jargonSource = jargonSource.split(allowed).join(" ".repeat(allowed.length));
    }
  }
  const jargonRe = new RegExp(P110_INTERNAL_JARGON_RE.source, "giu");
  const jargonLines = jargonSource.split(/\r?\n/u);
  for (let i = 0; i < jargonLines.length; i += 1) {
    const lineText = jargonLines[i] ?? "";
    let match: RegExpExecArray | null;
    while ((match = jargonRe.exec(lineText)) !== null) {
      jargon.push({ token: match[0], line: i + 1, sentence: lineText.trim().slice(0, 180) });
      if (match[0].length === 0) jargonRe.lastIndex += 1;
    }
  }
  // Paragraph reconstruction for sentence-level unmeasured/fast-preview scanning.
  const lines = source.split(/\r?\n/u);
  const paragraphs: Array<{ text: string; lineMap: number[] }> = [];
  let currentText = "";
  let currentMap: number[] = [];
  const flush = (): void => {
    if (currentText.trim().length > 0) paragraphs.push({ text: currentText, lineMap: currentMap });
    currentText = "";
    currentMap = [];
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0 || /^\s*\|/u.test(line)) {
      flush();
      continue;
    }
    if (currentText.length > 0) {
      currentText += " ";
      currentMap.push(i + 1);
    }
    currentText += line;
    for (let j = 0; j < line.length; j += 1) currentMap.push(i + 1);
  }
  flush();
  const sentenceRe = /[^.!?]+(?:[.!?]+|$)/gu;
  for (const paragraph of paragraphs) {
    const masked = paragraph.text.replace(/`[^`]*`/gu, (match) => " ".repeat(match.length));
    const paragraphQualified = /\b(?:roadmap|planned|pending|future\s+work|explicitly\s+unmeasured|not\s+yet\s+(?:measured|claimed|verified))\b/iu.test(
      paragraph.text.replace(/[`*_]/gu, ""),
    );
    let sentMatch: RegExpExecArray | null;
    while ((sentMatch = sentenceRe.exec(masked)) !== null) {
      const rawSentence = paragraph.text.slice(sentMatch.index, sentMatch.index + sentMatch[0].length);
      if (rawSentence.trim().length === 0) continue;
      const startIdx = paragraph.lineMap[sentMatch.index] ?? 1;
      const sentence = rawSentence.replace(/\s+/gu, " ").trim();
      const withoutCode = rawSentence.replace(/`[^`]*`/gu, " ").replace(/\s+/gu, " ").trim();
      const clean = withoutCode.replace(/[`*_]/gu, "");
      const qualifier = paragraphQualified || P110_UNMEASURED_QUALIFIER_RE.test(clean);
      if (!qualifier) {
        for (const rule of P110_UNMEASURED_CLAIM_RULES) {
          const subjectMatch = rule.subject.exec(clean);
          if (!subjectMatch) continue;
          if (rule.assertion && !rule.assertion.test(clean)) continue;
          unmeasured.push({
            trackId: rule.trackId,
            token: subjectMatch[0],
            line: startIdx,
            sentence: sentence.slice(0, 180),
          });
        }
      }
      const hasFitClaim = /\bfitClaim\b/iu.test(clean);
      const hasFastPreview = /\bfastPreviewOk\b/iu.test(clean);
      if (hasFitClaim || hasFastPreview) {
        const explicitFalse = /\bfitClaim\s*(?::|=)?\s*false\b|\bfitClaim\s+is\s+(?:explicitly\s+)?false\b|\bno\s+fitClaim\b|\bnot\s+a?\s*fitClaim\b|\bonly\s+fastPreview\b|\bfitClaim\s*(?::|=)?\s*false\b/iu.test(clean);
        const explicitTrue = /\bfitClaim\s*(?::|=)?\s*true\b|\bfitClaim\s+is\s+true\b|\bfitClaim\s+true\b/iu.test(clean);
        const pacedNote = /paced_window_below_contract|paced\s+window\s+(?:is\s+)?below/iu.test(clean);
        let reject: string | null = null;
        if (explicitTrue) reject = "fitClaim presented as full-contract fit while fast-preview/paced contract is not met";
        else if (hasFitClaim && hasFastPreview && !explicitFalse) reject = "fastPreviewOk presented as fitClaim without explicit fitClaim=false";
        else if (hasFitClaim && !explicitFalse && /\b(?:claims?|claimed|passes?|passed|returns?|reports?|qualifies?|proves?|confirms?|is)\b/iu.test(clean) && !/\bfalse\b/iu.test(clean)) reject = "fitClaim stated without full-contract window proof";
        else if (hasFastPreview && /\bfit\b/iu.test(clean) && !explicitFalse && !/\b(?:preview[- ]only|not|false|only)\b/iu.test(clean)) reject = "fastPreviewOk presented as full fit claim";
        if (reject !== null) {
          fastPreviewFit.push({ token: explicitTrue ? "fitClaim=true" : "fastPreviewOk", line: startIdx, sentence: sentence.slice(0, 180), reason: reject });
        } else if (hasFastPreview && !claimedPreviewHasPacedNote(pacedNote)) {
          fastPreviewFit.push({ token: "fastPreviewOk", line: startIdx, sentence: sentence.slice(0, 180), reason: "fastPreviewOk requires paced_window_below_contract and fitClaim=false" });
        }
      }
    }
  }
  return { unmeasured, jargon, fastPreviewFit };
}

function claimedPreviewHasPacedNote(pacedNote: boolean): boolean {
  // The scanner passes this through; kept as a named helper for readability.
  return pacedNote;
}

function collectJsonStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonStrings(item, out, depth + 1);
    return;
  }
  if (isRec(value)) {
    for (const item of Object.values(value)) collectJsonStrings(item, out, depth + 1);
  }
}

function findScaleFitRecords(value: unknown, out: Rec[], depth = 0, seen = new WeakSet<object>()): void {
  if (depth > 8 || value === null || typeof value !== "object") return;
  if (seen.has(value as object)) return;
  seen.add(value as object);
  if (Array.isArray(value)) {
    for (const item of value) findScaleFitRecords(item, out, depth + 1, seen);
    return;
  }
  const rec = value as Rec;
  if ("fitClaim" in rec || "fastPreviewOk" in rec || "pacedWindowMs" in rec || "pacedMetrics" in rec) {
    out.push(rec);
  }
  for (const item of Object.values(rec)) findScaleFitRecords(item, out, depth + 1, seen);
}

function checkPublicClaimPolicy(
  st: AuditState,
  surfaces: readonly { id: string; path: string; text: string; jargonAllowlist?: readonly string[]; checkUnmeasured?: boolean }[],
  records: { publicClaims: readonly unknown[]; scaleClaims: readonly unknown[]; receipts: readonly unknown[] },
): P110PublicClaimPolicyAudit {
  let unmeasuredFindings = 0;
  let jargonFindings = 0;
  let fastPreviewFindings = 0;
  const scannedSurfaces: string[] = [];
  for (const surface of surfaces) {
    if (typeof surface.text !== "string") continue;
    scannedSurfaces.push(surface.path);
    const findings = scanPublicClaimPolicyText(surface.text, surface.path, {
      ...(surface.jargonAllowlist !== undefined ? { jargonAllowlist: surface.jargonAllowlist } : {}),
    });
    let surfaceFindings = 0;
    const seenUnmeasured = new Set<string>();
    for (const finding of surface.checkUnmeasured === false ? [] : findings.unmeasured) {
      const key = `${finding.trackId}:${finding.line}:${finding.token}`;
      if (seenUnmeasured.has(key)) continue;
      seenUnmeasured.add(key);
      unmeasuredFindings += 1;
      surfaceFindings += 1;
      checkText(st, {
        id: `policy.unmeasured.${finding.trackId}.${surface.id}.${finding.line}`,
        docPath: surface.path, source: surface.text, line: finding.line, kind: "integrity",
        label: `unmeasured ${finding.trackId} claim requires explicit qualifier`,
        found: finding.token, expected: "explicit unmeasured qualifier",
        pass: false, errorCode: "unmeasured_claim",
        reason: finding.sentence,
      });
    }
    const seenJargon = new Set<string>();
    for (const finding of findings.jargon) {
      const key = `${finding.line}:${finding.token.toLowerCase()}`;
      if (seenJargon.has(key)) continue;
      seenJargon.add(key);
      jargonFindings += 1;
      surfaceFindings += 1;
      checkText(st, {
        id: `policy.jargon.${surface.id}.${finding.line}.${finding.token}`,
        docPath: surface.path, source: surface.text, line: finding.line, kind: "integrity",
        label: "public claim contains internal wave/campaign jargon",
        found: finding.token, expected: "public jargon-free claim",
        pass: false, errorCode: "internal_wave_jargon",
        reason: finding.sentence,
      });
    }
    for (const finding of findings.fastPreviewFit) {
      fastPreviewFindings += 1;
      surfaceFindings += 1;
      checkText(st, {
        id: `policy.fastPreview.${surface.id}.${finding.line}`,
        docPath: surface.path, source: surface.text, line: finding.line, kind: "integrity",
        label: "fastPreviewOk presented as full-contract fitClaim",
        found: finding.token, expected: "honest preview-only fitClaim=false",
        pass: false, errorCode: "fast_preview_fit_claim",
        reason: `${finding.reason}: ${finding.sentence}`,
      });
    }
    if (surfaceFindings === 0) {
      checkText(st, {
        id: `policy.surface.${surface.id}`,
        docPath: surface.path, source: surface.text, kind: "integrity",
        label: "public claim policy surface clean",
        found: "clean", expected: "no unmeasured/jargon/fast-preview findings",
        pass: true,
      });
    }
  }
  // Structured publicClaims records.
  for (let i = 0; i < records.publicClaims.length; i += 1) {
    const entry = records.publicClaims[i];
    if (typeof entry === "string") {
      const findings = scanPublicClaimPolicyText(entry, "publicClaims", {});
      for (const finding of findings.unmeasured) {
        unmeasuredFindings += 1;
        checkText(st, {
          id: `policy.claims.${i}.unmeasured.${finding.trackId}`, docPath: "publicClaims",
          source: entry, kind: "integrity", label: "structured public claim unmeasured track",
          found: finding.token, expected: "explicit unmeasured qualifier",
          pass: false, errorCode: "unmeasured_claim", reason: finding.sentence,
        });
      }
      for (const finding of findings.jargon) {
        jargonFindings += 1;
        checkText(st, {
          id: `policy.claims.${i}.jargon`, docPath: "publicClaims", source: entry,
          kind: "integrity", label: "structured public claim internal jargon",
          found: finding.token, expected: "jargon-free claim", pass: false,
          errorCode: "internal_wave_jargon", reason: finding.sentence,
        });
      }
      for (const finding of findings.fastPreviewFit) {
        fastPreviewFindings += 1;
        checkText(st, {
          id: `policy.claims.${i}.fastPreview`, docPath: "publicClaims", source: entry,
          kind: "integrity", label: "structured claim fast-preview fit mismatch",
          found: finding.token, expected: "honest preview-only fitClaim=false",
          pass: false, errorCode: "fast_preview_fit_claim", reason: finding.reason,
        });
      }
      continue;
    }
    if (!isRec(entry)) continue;
    const text = entry["text"] ?? entry["statement"] ?? entry["claim"] ?? entry["markdown"] ?? entry["content"];
    if (typeof text === "string") {
      const findings = scanPublicClaimPolicyText(text, `publicClaims[${i}]`, {});
      for (const finding of findings.unmeasured) {
        unmeasuredFindings += 1;
        checkText(st, {
          id: `policy.claims.${i}.unmeasured.${finding.trackId}`, docPath: "publicClaims",
          source: text, kind: "integrity", label: "structured public claim unmeasured track",
          found: finding.token, expected: "explicit unmeasured qualifier",
          pass: false, errorCode: "unmeasured_claim", reason: finding.sentence,
        });
      }
      for (const finding of findings.jargon) {
        jargonFindings += 1;
        checkText(st, {
          id: `policy.claims.${i}.jargon`, docPath: "publicClaims", source: text,
          kind: "integrity", label: "structured public claim internal jargon",
          found: finding.token, expected: "jargon-free claim", pass: false,
          errorCode: "internal_wave_jargon", reason: finding.sentence,
        });
      }
      for (const finding of findings.fastPreviewFit) {
        fastPreviewFindings += 1;
        checkText(st, {
          id: `policy.claims.${i}.fastPreview`, docPath: "publicClaims", source: text,
          kind: "integrity", label: "structured claim fast-preview fit mismatch",
          found: finding.token, expected: "honest preview-only fitClaim=false",
          pass: false, errorCode: "fast_preview_fit_claim", reason: finding.reason,
        });
      }
    }
    const trackId = entry["trackId"] ?? entry["track"];
    const status = String(entry["status"] ?? entry["disposition"] ?? "").toLowerCase();
    const explicitlyUnmeasured =
      status === "unmeasured" || status === "explicitly_unmeasured" || entry["claim_scope"] === "none";
    const claimedMeasured =
      !explicitlyUnmeasured &&
      (entry["measured"] === true || entry["passed"] === true || entry["accepted"] === true ||
        status === "measured" || status === "accepted" || status === "passed" || status === "verified" || status === "complete" ||
        entry["generalPromotionQualified"] === true);
    if (
      claimedMeasured &&
      (typeof trackId === "string" && (P110_DEFAULT_UNMEASURED_TRACK_IDS as readonly string[]).includes(trackId) || entry["generalPromotionQualified"] === true)
    ) {
      unmeasuredFindings += 1;
      checkText(st, {
        id: `policy.claims.${i}.unmeasuredStatus`, docPath: "publicClaims", source: "",
        kind: "integrity", label: `unmeasured track ${String(trackId ?? "generalPromotion")} declared measured`,
        found: status || "measured=true", expected: "explicitly unmeasured",
        pass: false, errorCode: "unmeasured_claim",
      });
    }
    const fit = validateScaleFitClaim(entry);
    if (!fit.ok) {
      fastPreviewFindings += 1;
      checkText(st, {
        id: `policy.claims.${i}.fit`, docPath: "publicClaims", source: "",
        kind: "integrity", label: "structured fitClaim validation failed",
        found: fit.errors.join("; "), expected: "honest fitClaim/fastPreviewOk separation",
        pass: false, errorCode: "fast_preview_fit_claim",
      });
    }
  }
  // Structured scaleClaims records + recursive receipt fit keys.
  const scaleRecords: Rec[] = [];
  for (const entry of records.scaleClaims) {
    if (isRec(entry)) scaleRecords.push(entry);
  }
  for (const receipt of records.receipts) findScaleFitRecords(receipt, scaleRecords);
  for (let i = 0; i < scaleRecords.length; i += 1) {
    const fit = validateScaleFitClaim(scaleRecords[i]);
    if (!fit.ok) {
      fastPreviewFindings += 1;
      checkText(st, {
        id: `policy.scaleClaims.${i}.fit`, docPath: "scaleClaims", source: "",
        kind: "integrity", label: "scale fitClaim validation failed",
        found: fit.errors.join("; "), expected: "honest fitClaim/fastPreviewOk separation",
        pass: false, errorCode: "fast_preview_fit_claim",
      });
    }
  }
  const passed = unmeasuredFindings === 0 && jargonFindings === 0 && fastPreviewFindings === 0;
  return {
    scannedSurfaces: [...new Set(scannedSurfaces)],
    unmeasuredFindings,
    jargonFindings,
    fastPreviewFindings,
    passed,
  };
}

function tok(compactSource: string, needle: string): { present: boolean; found: string } {
  const normalized = compact(needle);
  return { present: compactSource.includes(normalized), found: compactSource.includes(normalized) ? normalized : "missing" };
}

function checkContains(
  st: AuditState, docPath: string, source: string, compactSource: string,
  id: string, kind: P110ClaimKind, label: string, needle: string, errorCode: P110ErrorCode = "claim_missing",
): boolean {
  const found = tok(compactSource, needle);
  checkText(st, {
    id, docPath, source, kind, label, found: found.found, expected: compact(needle),
    pass: found.present, errorCode,
  });
  return found.present;
}

function numericEqual(found: number | undefined, expected: number, tolerance: number): boolean {
  return found !== undefined && Number.isFinite(found) && Math.abs(found - expected) <= tolerance;
}

function addAllowedNumber(set: Set<number>, value: number): void {
  if (!Number.isFinite(value)) return;
  set.add(value);
  set.add(Math.round(value));
  set.add(Math.abs(value));
  set.add(Number(value.toFixed(1)));
  set.add(Number(value.toFixed(2)));
  set.add(Number(value.toFixed(3)));
  set.add(Number((value * 100).toFixed(1)));
  set.add(Number((value * 100).toFixed(2)));
  set.add(Number((value * 100).toFixed(3)));
}

function collectAllowedNumbers(value: unknown, out: Set<number>, depth = 0): void {
  if (depth > 8) return;
  if (typeof value === "number") {
    addAllowedNumber(out, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAllowedNumbers(item, out, depth + 1);
    return;
  }
  if (isRec(value)) {
    for (const nested of Object.values(value)) collectAllowedNumbers(nested, out, depth + 1);
  }
}

const STRUCTURAL_NUMBERS = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 16, 24, 30, 32, 40, 41, 60, 64, 90, 96, 100, 160,
  2048, 4096, 14000, 140000, 60000, 160000, 352342, 0.0005, 0.005, 0.06, 0.0006, 0.0001,
  0.1, 0.3, 0.45, 0.25, 0.30, 2.55, 56.6, 0.975, 0.975395, 0.926, 0.938, 0.926186, 0.938488,
  ...Object.values(P110_HISTORICAL_CLAIMS.tauSweep).flatMap((entry) => [entry.composite, entry.escalationRate]),
  P110_HISTORICAL_CLAIMS.preQueryAdaptive.delta, P110_HISTORICAL_CLAIMS.preQueryAdaptive.ratio,
  P110_HISTORICAL_CLAIMS.highSignal.gap, P110_HISTORICAL_CLAIMS.highSignal.embedC, P110_HISTORICAL_CLAIMS.highSignal.embedD,
  60.45, 68.10, 62.24, 72.81, 75.04, 85.85, 76.16, 88.04, 0.899, 0.951, 0.911,
  256, 976.6, 108.3, 902, 40.4, 59.4, 90.9, 108.3,
  0.3582, 0.060912, 61.5, 47.6, 35.8, 59.7, 7.7, 1.4, 33.3, 52.4, 40.3, 64.2, 89.5, 68.6, 97.1,
  72.2, 85.7, 48.7, 97.4, 77.8, 45.3, 93.7, 45.5, 6, 10, 56.6, 100, 58.3, 91.0, 86.0, 14.4, 47.5, 31.3,
  1000, 1.035, 1.229, 0.962, 1.10,
];

function validateReceipts(st: AuditState, root: string, loaded: {
  tierReceipt: unknown; liveReceipt: unknown; reconciliationReceipt: unknown;
  conformanceReceipt: unknown; v1Receipt: unknown;
}): void {
  const r = st.result;
  for (const rel of [
    P110_TIER_RECEIPT_PATH, P110_LIVE_RECEIPT_PATH, P110_RECONCILIATION_RECEIPT_PATH,
    P110_CONFORMANCE_RECEIPT_PATH, P110_V1_RECEIPT_PATH,
  ]) {
    const full = join(root, rel);
    if (!existsSync(full)) continue;
    const bytes = readFileSync(full);
    r.evidenceDigests[rel] = sha256Hex(bytes);
    r.receipts.push({ path: rel, sha256: sha256Hex(bytes), bytes: bytes.length });
  }
  const problems: string[] = [];
  const tier = loaded.tierReceipt;
  if (!isRec(tier)) problems.push("tier receipt malformed/missing");
  else {
    if (tier["schema"] !== "cortex-tier-ladder/1") problems.push("tier receipt schema mismatch");
    if (tier["mock"] !== false) problems.push("tier receipt mock must be false");
    if (tier["scale"] !== "standard") problems.push("tier receipt scale must be standard");
    if (tier["executedAt"] !== "2026-12-17T14:38:09.932Z") problems.push("tier receipt executedAt mismatch");
    const tiers = tier["tiers"];
    const suites = tier["suites"];
    if (!Array.isArray(tiers) || tiers.map((entry) => (isRec(entry) ? entry["tier"] : undefined)).join(",") !== "A,B,C,D") {
      problems.push("tier receipt must contain tiers A-D in order");
    }
    if (!Array.isArray(suites) || suites.length !== 7) problems.push("tier receipt must contain seven suites");
    if (isRec(tier)) {
      const scanZero = (value: unknown, keyName: string): void => {
        if (Array.isArray(value)) { for (const item of value) scanZero(item, keyName); return; }
        if (!isRec(value)) return;
        for (const [key, nested] of Object.entries(value)) {
          if ((key === "providerErrors" || key === "forbiddenHits") && typeof nested === "number" && nested !== 0) {
            problems.push(`tier receipt ${key}=${nested} must be 0`);
          }
          scanZero(nested, key);
        }
      };
      scanZero(tier, "");
    }
  }
  const live = loaded.liveReceipt;
  if (!isRec(live)) problems.push("live receipt malformed/missing");
  else {
    if (live["schema"] !== "cortex.live-benchmark.report.v1") problems.push("live receipt schema mismatch");
    const arms = live["arms"];
    if (!Array.isArray(arms) || arms.map((entry) => (isRec(entry) ? entry["id"] : "")).join(",") !== "naive-flat,cortex-v2-local,cortex-v2-full-4model") {
      problems.push("live receipt arms mismatch");
    } else {
      for (const arm of arms) {
        if (!isRec(arm)) continue;
        if (arm["total"] !== 60) problems.push(`live arm ${String(arm["id"])} total must be 60`);
        if (typeof arm["passRate"] !== "number" || typeof arm["passed"] !== "number" || Math.abs(arm["passRate"] - arm["passed"] / 60) > 1e-4) {
          problems.push(`live arm ${String(arm["id"])} passRate inconsistent`);
        }
      }
    }
    if (!Array.isArray(live["comparisons"]) || live["comparisons"].length !== 3) problems.push("live comparisons must have three entries");
  }
  const recon = loaded.reconciliationReceipt;
  if (!isRec(recon)) problems.push("reconciliation receipt malformed/missing");
  else {
    if (recon["schema"] !== "cortex/reconciliation-receipt@1") problems.push("reconciliation schema mismatch");
    const run = recon["canonicalRun"];
    if (!isRec(run) || run["releaseTag"] !== "v2.0.1" || run["canonicalCommit"] !== "d2bcf9f" || run["executedAt"] !== "2026-12-17T14:38:09.932Z") {
      problems.push("reconciliation canonicalRun identity mismatch");
    }
  }
  const conf = loaded.conformanceReceipt;
  if (!isRec(conf)) problems.push("conformance receipt malformed/missing");
  else {
    const totals = getRecord(conf, ["conformance", "totals"]);
    if (!totals || totals["tests"] !== 41 || totals["passed"] !== 41 || totals["positiveControls"] !== 41 || totals["positiveControlsPassed"] !== 41) {
      problems.push("conformance totals must be 41/41 with 41/41 positive controls");
    }
  }
  const v1 = loaded.v1Receipt;
  if (!isRec(v1)) problems.push("v1 receipt malformed/missing");
  else {
    const closure = getRecord(v1, ["beirStandardClosure"]);
    const slice = closure ? getRecord(closure, ["slice"]) : undefined;
    if (!slice || slice["queries"] !== 60 || slice["documents"] !== 477) {
      problems.push("v1 BEIR standard closure slice must be 60 queries / 477 documents");
    }
    if (!closure || !getRecord(closure, ["v1", "metrics"]) || !getRecord(closure, ["v2", "tiers"])) {
      problems.push("v1 BEIR closure metrics missing");
    }
  }
  r.receiptsConsistent = problems.length === 0;
  for (const problem of problems) {
    const code: P110ErrorCode = /schema|identity|arms|comparisons|totals|slice|metrics|malformed|missing/i.test(problem)
      ? (/schema|identity|arms|comparisons|totals|slice|metrics/i.test(problem) ? "receipt_schema_mismatch" : "malformed_receipt")
      : "malformed_receipt";
    checkText(st, {
      id: `receipt.${problem.slice(0, 40)}`, docPath: "measured-receipts", source: "",
      kind: "integrity", label: problem, found: problem, expected: "consistent named measured receipt",
      pass: false, errorCode: code,
    });
  }
}

function findSuiteScore(tier: Rec | undefined, suiteId: string): number {
  const suite = getSuite(tier, suiteId);
  return suite && typeof suite["score"] === "number" ? suite["score"] : Number.NaN;
}

function checkGuideTables(st: AuditState, guide: string, tier: unknown): void {
  const tables = parseP110MarkdownTables(guide);
  const tierD = getTier(tier, "D");
  const tierC = getTier(tier, "C");
  const suiteIds = ["musique_2wiki", "beir_scifact", "longmemeval", "crosslingual_semantic", "graphrag_governance", "multihop_hidden_bridge", "crossdoc_synthesis"];
  // Headline matrix.
  const headline = findTable(tables, (table) =>
    table.header.some((cell) => /5-core/iu.test(cell)) && table.header.some((cell) => /all.?suite/iu.test(cell)));
  if (!headline) {
    checkText(st, { id: "guide.headline.table", docPath: P110_GUIDE_PATH, source: guide, kind: "current", label: "headline matrix table", found: "missing", expected: "headline matrix table", pass: false, errorCode: "claim_missing" });
  } else {
    const fiveIdx = headerIndex(headline, (cell) => /5-core/iu.test(cell));
    const allIdx = headerIndex(headline, (cell) => /all.?suite/iu.test(cell));
    const deltaIdx = headerIndex(headline, (cell) => /Δ|delta/iu.test(cell));
    const ingestIdx = headerIndex(headline, (cell) => /^ingest$/iu.test(cell));
    const enrichIdx = headerIndex(headline, (cell) => /^enrich$/iu.test(cell));
    const latencyIdx = headerIndex(headline, (cell) => /p50/iu.test(cell) && /p95/iu.test(cell));
    const forbiddenIdx = headerIndex(headline, (cell) => /forbidden/iu.test(cell));
    for (const letter of ["A", "B", "C", "D"]) {
      const row = tierRow(headline, letter);
      const t = getTier(tier, letter);
      if (!row || !t) {
        checkText(st, { id: `guide.headline.${letter}`, docPath: P110_GUIDE_PATH, source: guide, kind: "current", label: `headline row ${letter}`, found: "missing", expected: "present", pass: false, errorCode: "claim_missing" });
        continue;
      }
      const expectedFive = getNum(t, ["macroComposite"]);
      const foundFive = firstNumber(row.cells[fiveIdx] ?? "");
      checkText(st, { id: `guide.headline.${letter}.fiveCore`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} 5-core composite`, found: String(foundFive), expected: expectedFive.toFixed(2), pass: numericEqual(foundFive, expectedFive, 0.0005), errorCode: "score_mismatch" });
      const expectedAll = getNum(t, ["allSuitesComposite"]);
      const foundAll = firstNumber(row.cells[allIdx] ?? "");
      checkText(st, { id: `guide.headline.${letter}.allSuite`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} all-suite composite`, found: String(foundAll), expected: expectedAll.toFixed(2), pass: numericEqual(foundAll, expectedAll, 0.0005), errorCode: "score_mismatch" });
      const expectedDelta = getNum(t, ["deltaVsTierA"]);
      const foundDelta = firstNumber(row.cells[deltaIdx] ?? "");
      checkText(st, { id: `guide.headline.${letter}.delta`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} delta vs A`, found: String(foundDelta), expected: expectedDelta.toFixed(2), pass: numericEqual(foundDelta, expectedDelta, 0.005), errorCode: "score_mismatch" });
      for (const [field, idx, tol, label] of [
        ["ingestMs", ingestIdx, 0.5, "ingest ms"], ["enrichMs", enrichIdx, 0.5, "enrich ms"],
      ] as const) {
        const expected = getNum(t, [field]);
        const found = firstNumber(row.cells[idx] ?? "");
        checkText(st, { id: `guide.headline.${letter}.${field}`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} ${label}`, found: String(found), expected: String(Math.round(expected)), pass: numericEqual(found, Math.round(expected), tol), errorCode: "score_mismatch" });
      }
      const latencyMatch = /([\d.]+)\s*\/\s*([\d.]+)\s*ms/u.exec(cleanCell(row.cells[latencyIdx] ?? ""));
      const p50 = getNum(t, ["queryLatency", "p50Ms"]);
      const p95 = getNum(t, ["queryLatency", "p95Ms"]);
      checkText(st, { id: `guide.headline.${letter}.p50`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} p50`, found: latencyMatch?.[1] ?? "missing", expected: p50.toFixed(1), pass: latencyMatch ? Math.abs(Number(latencyMatch[1]) - Number(p50.toFixed(1))) < 0.001 : false, errorCode: "score_mismatch" });
      checkText(st, { id: `guide.headline.${letter}.p95`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} p95`, found: latencyMatch?.[2] ?? "missing", expected: p95.toFixed(1), pass: latencyMatch ? Math.abs(Number(latencyMatch[2]) - Number(p95.toFixed(1))) < 0.001 : false, errorCode: "score_mismatch" });
      const expectedForbidden = getNum(t, ["forbiddenHits"]);
      const foundForbidden = firstNumber(row.cells[forbiddenIdx] ?? "");
      checkText(st, { id: `guide.headline.${letter}.forbidden`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} forbidden hits`, found: String(foundForbidden), expected: String(expectedForbidden), pass: foundForbidden === expectedForbidden, errorCode: "score_mismatch" });
    }
  }
  // Per-suite table.
  const suiteTable = findTable(tables, (table) =>
    table.header.some((cell) => /musique_2wiki/iu.test(cell)) && table.header.some((cell) => /crossdoc_synthesis/iu.test(cell)));
  if (!suiteTable) {
    checkText(st, { id: "guide.suite.table", docPath: P110_GUIDE_PATH, source: guide, kind: "current", label: "per-suite table", found: "missing", expected: "present", pass: false, errorCode: "claim_missing" });
  } else {
    for (const letter of ["A", "B", "C", "D"]) {
      const row = tierRow(suiteTable, letter);
      const t = getTier(tier, letter);
      if (!row || !t) continue;
      for (const suiteId of suiteIds) {
        const col = suiteTable.header.findIndex((cell) => cleanCell(cell) === suiteId);
        if (col < 0) continue;
        const expected = findSuiteScore(t, suiteId);
        const foundCell = cleanCell(row.cells[col] ?? "");
        const found = firstNumber(foundCell);
        checkText(st, { id: `guide.suite.${letter}.${suiteId}`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} ${suiteId}`, found: foundCell, expected: expected.toFixed(3), pass: found !== undefined && Math.abs(found - Number(expected.toFixed(3))) < 0.0005, errorCode: "score_mismatch" });
      }
    }
  }
  // Multi-hop block table.
  const blockTable = findTable(tables, (table) => table.header.some((cell) => /block composite/iu.test(cell)));
  if (blockTable) {
    const scoreIdx = headerIndex(blockTable, (cell) => /block composite/iu.test(cell));
    const deltaIdx = headerIndex(blockTable, (cell) => /Δ vs C/iu.test(cell));
    const ratioIdx = headerIndex(blockTable, (cell) => /ratio/iu.test(cell));
    for (const letter of ["A", "B", "C", "D"]) {
      const row = tierRow(blockTable, letter);
      const t = getTier(tier, letter);
      const block = t ? getRecord(t, ["multihopBlock"]) : undefined;
      if (!row || !block) continue;
      for (const [key, idx, tol] of [["score", scoreIdx, 0.005], ["deltaVsC", deltaIdx, 0.005], ["ratioVsC", ratioIdx, 0.0006]] as const) {
        const expected = getNum(block, [key]);
        const found = firstNumber(row.cells[idx] ?? "");
        const decimals = key === "ratioVsC" ? 3 : 2;
        checkText(st, { id: `guide.block.${letter}.${key}`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} block ${key}`, found: String(found), expected: expected.toFixed(decimals), pass: numericEqual(found, Number(expected.toFixed(decimals)), tol), errorCode: "score_mismatch" });
      }
    }
  }
  // Synthesis table.
  const synthesisTable = findTable(tables, (table) =>
    table.header.some((cell) => /comparative/iu.test(cell)) && table.header.some((cell) => /causal chain/iu.test(cell)));
  if (synthesisTable) {
    const mapping: Array<[string, string]> = [
      ["comparative", "comparative"], ["causal_chain", "causal chain"],
      ["thematic_overview", "thematic overview"], ["temporal_evolution", "temporal evolution"],
    ];
    for (const letter of ["C", "D"]) {
      const row = tierRow(synthesisTable, letter);
      const t = getTier(tier, letter);
      const synth = t ? getRecord(getSuite(t, "crossdoc_synthesis"), ["bySynthesisType"]) : undefined;
      if (!row || !synth) continue;
      for (const [key, label] of mapping) {
        const col = headerIndex(synthesisTable, (cell) => cell.toLowerCase().includes(label));
        const expected = getNum(synth, [key, "score"]);
        const found = firstNumber(row.cells[col] ?? "");
        const foundCell = cleanCell(row.cells[col] ?? "");
        checkText(st, { id: `guide.synthesis.${letter}.${key}`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} synthesis ${key}`, found: foundCell, expected: expected.toFixed(3), pass: found !== undefined && Math.abs(found - Number(expected.toFixed(3))) < 0.0005, errorCode: "score_mismatch" });
      }
    }
  }
  // Hop-depth table.
  const hopTable = findTable(tables, (table) => table.header.some((cell) => /3-hop/iu.test(cell)));
  if (hopTable) {
    const cols = {
      mh3: headerIndex(hopTable, (cell) => /3-hop/iu.test(cell) && /multihop_hidden_bridge/iu.test(cell)),
      mh4: headerIndex(hopTable, (cell) => /4-hop/iu.test(cell) && /multihop_hidden_bridge/iu.test(cell)),
      mu2: headerIndex(hopTable, (cell) => /musique_2wiki/iu.test(cell) && /2-hop/iu.test(cell)),
      mu4: headerIndex(hopTable, (cell) => /musique_2wiki/iu.test(cell) && /4-hop/iu.test(cell)),
    };
    for (const letter of ["A", "B", "C", "D"]) {
      const row = tierRow(hopTable, letter);
      const t = getTier(tier, letter);
      const mh = t ? getRecord(getSuite(t, "multihop_hidden_bridge"), ["byHopDepth"]) : undefined;
      const mu = t ? getRecord(getSuite(t, "musique_2wiki"), ["byHopDepth"]) : undefined;
      if (!row || !mh || !mu) continue;
      for (const [id, col, expPath] of [
        ["mh3", cols.mh3, ["3hop", "score"]], ["mh4", cols.mh4, ["4hop", "score"]],
        ["mu2", cols.mu2, ["2hop", "score"]], ["mu4", cols.mu4, ["4hop", "score"]],
      ] as const) {
        const expected = getNum(mh, [...expPath]) || getNum(mu, [...expPath]);
        const sourceObj = id.startsWith("mh") ? mh : mu;
        const value = getNum(sourceObj, [...expPath]);
        const found = firstNumber(row.cells[col] ?? "");
        checkText(st, { id: `guide.hop.${letter}.${id}`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} hop ${id}`, found: String(found), expected: value.toFixed(3), pass: numericEqual(found, Number(value.toFixed(3)), 0.0005), errorCode: "score_mismatch" });
        void expected;
      }
    }
  }
  // Graph richness table.
  const richness = findTable(tables, (table) =>
    table.header.some((cell) => cleanCell(cell).toLowerCase() === "entities") &&
    table.header.some((cell) => /claim facets/iu.test(cell)));
  if (richness) {
    const mapping: Array<[string, string]> = [
      ["entities", "entities"], ["typed entities", "typedEntities"], ["relations", "relations"],
      ["typed relations", "typedRelations"], ["beliefs", "beliefs"], ["community summaries", "communitySummaries"],
      ["subject mentions", "subjectMentions"], ["semantic-gain edges", "semanticGainEdges"],
      ["evidence links", "evidenceLinks"], ["claim facets", "claimFacets"],
    ];
    for (const letter of ["A", "B", "C", "D"]) {
      const row = tierRow(richness, letter);
      const t = getTier(tier, letter);
      const graph = t ? getRecord(t, ["graph"]) : undefined;
      if (!row || !graph) continue;
      for (const [label, key] of mapping) {
        const col = richness.header.findIndex((cell) => cleanCell(cell).toLowerCase() === label);
        const expected = getNum(graph, [key]);
        const found = firstNumber(row.cells[col] ?? "");
        checkText(st, { id: `guide.graph.${letter}.${key}`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Tier ${letter} graph ${key}`, found: String(found), expected: String(expected), pass: found === expected, errorCode: "score_mismatch" });
      }
    }
  }
  // Router table.
  const routerTable = findTable(tables, (table) =>
    table.header.some((cell) => /routed fast/iu.test(cell)) && table.header.some((cell) => /escalated/iu.test(cell)));
  if (routerTable) {
    const cols = {
      routedFast: headerIndex(routerTable, (cell) => cell.toLowerCase() === "routed fast"),
      escalated: headerIndex(routerTable, (cell) => cell.toLowerCase() === "escalated"),
      rate: headerIndex(routerTable, (cell) => cell.toLowerCase() === "escalation rate"),
      fastP50: headerIndex(routerTable, (cell) => cell.toLowerCase() === "fast p50"),
      matchedC: headerIndex(routerTable, (cell) => cell.toLowerCase() === "matched c p50"),
      ratio: headerIndex(routerTable, (cell) => cell.toLowerCase() === "fast / c"),
      escP50: headerIndex(routerTable, (cell) => cell.toLowerCase() === "escalated p50"),
      escP95: headerIndex(routerTable, (cell) => cell.toLowerCase() === "escalated p95"),
      abstentions: headerIndex(routerTable, (cell) => cell.toLowerCase() === "abstentions"),
    };
    for (const letter of ["A", "D"]) {
      const row = tierRow(routerTable, letter);
      const t = getTier(tier, letter);
      const stats = t ? getRecord(t, ["routerStats"]) : undefined;
      if (!row || !stats) continue;
      const checks: Array<[string, number, number]> = [
        ["routedFast", cols.routedFast, 0], ["escalated", cols.escalated, 0],
        ["abstentions", cols.abstentions, 0],
      ];
      for (const [key, col, tol] of checks) {
        const expected = getNum(stats, [key]);
        const found = firstNumber(row.cells[col] ?? "");
        checkText(st, { id: `guide.router.${letter}.${key}`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Router ${letter} ${key}`, found: String(found), expected: String(expected), pass: numericEqual(found, expected, tol), errorCode: "score_mismatch" });
      }
      if (letter === "D") {
        const rateExp = getNum(stats, ["escalationRate"]) * 100;
        const rateFound = firstNumber(row.cells[cols.rate] ?? "");
        checkText(st, { id: "guide.router.D.rate", docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: "Router D escalation rate", found: String(rateFound), expected: rateExp.toFixed(1), pass: numericEqual(rateFound, Number(rateExp.toFixed(1)), 0.06), errorCode: "score_mismatch" });
        for (const [key, col, decimals, tol] of [
          ["fastP50Ms", cols.fastP50, 1, 0.06], ["matchedFastCP50Ms", cols.matchedC, 1, 0.06],
          ["fastVsMatchedCRatio", cols.ratio, 3, 0.0006], ["escalatedP50Ms", cols.escP50, 1, 0.06],
          ["escalatedP95Ms", cols.escP95, 1, 0.06],
        ] as const) {
          const expected = getNum(stats, [key]);
          const found = firstNumber(row.cells[col] ?? "");
          checkText(st, { id: `guide.router.D.${key}`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "current", label: `Router D ${key}`, found: String(found), expected: expected.toFixed(decimals), pass: numericEqual(found, Number(expected.toFixed(decimals)), tol), errorCode: "score_mismatch" });
        }
      }
    }
  }
  // Tau calibration table.
  const tauTable = findTable(tables, (table) =>
    table.header.some((cell) => /τ|tau/iu.test(cell)) &&
    table.header.some((cell) => /5-core composite/iu.test(cell)) &&
    table.header.some((cell) => /escalation rate/iu.test(cell)));
  if (!tauTable) {
    checkText(st, { id: "guide.tau.table", docPath: P110_GUIDE_PATH, source: guide, kind: "current", label: "tau calibration table", found: "missing", expected: "present", pass: false, errorCode: "claim_missing" });
  } else {
    const rowsByTau = new Map<number, { cells: string[]; line: number; text: string }>();
    for (const row of tauTable.rows) {
      const tau = firstNumber(row.cells[0] ?? "");
      if (tau !== undefined) rowsByTau.set(tau, { cells: row.cells, line: row.line, text: row.cells.join(" | ") });
    }
    const defaultRow = rowsByTau.get(0.55);
    const routerD = tierD ? getRecord(tierD, ["routerStats"]) : undefined;
    const expectedDefault = getNum(tierD, ["macroComposite"]);
    const expectedRate = routerD ? getNum(routerD, ["escalationRate"]) * 100 : Number.NaN;
    const expectedMulti = getNum(tierD, ["multihopBlock", "score"]);
    const expectedAll = getNum(tierD, ["allSuitesComposite"]);
    const expectedMultihopSuite = findSuiteScore(tierD, "multihop_hidden_bridge");
    if (!defaultRow) {
      checkText(st, { id: "guide.tau.default", docPath: P110_GUIDE_PATH, source: guide, kind: "current", label: "tau 0.55 default row", found: "missing", expected: "present", pass: false, errorCode: "claim_missing" });
    } else {
      const rowText = defaultRow.text;
      const isHist = HIST_RE.test(rowText);
      checkText(st, { id: "guide.tau.default.notHistorical", docPath: P110_GUIDE_PATH, source: guide, line: defaultRow.line, kind: "current", label: "tau 0.55 default must be current (not historical)", found: isHist ? "historical" : "current", expected: "current", pass: !isHist, errorCode: "current_claim_labeled_historical" });
      const foundComp = firstNumber(defaultRow.cells[1] ?? "");
      const foundRate = firstNumber(defaultRow.cells[2] ?? "");
      checkText(st, { id: "guide.tau.default.composite", docPath: P110_GUIDE_PATH, source: guide, line: defaultRow.line, kind: "current", label: "tau 0.55 composite", found: String(foundComp), expected: expectedDefault.toFixed(2), pass: numericEqual(foundComp, Number(expectedDefault.toFixed(2)), 0.005), errorCode: "score_mismatch" });
      checkText(st, { id: "guide.tau.default.rate", docPath: P110_GUIDE_PATH, source: guide, line: defaultRow.line, kind: "current", label: "tau 0.55 escalation rate", found: String(foundRate), expected: expectedRate.toFixed(1), pass: numericEqual(foundRate, Number(expectedRate.toFixed(1)), 0.06), errorCode: "score_mismatch" });
      for (const [id, needle, expected] of [
        ["multihopSuite", expectedMultihopSuite.toFixed(3), expectedMultihopSuite.toFixed(3)],
        ["multihopBlock", expectedMulti.toFixed(2), expectedMulti.toFixed(2)],
        ["allSuites", expectedAll.toFixed(2), expectedAll.toFixed(2)],
      ] as const) {
        checkText(st, { id: `guide.tau.default.${id}`, docPath: P110_GUIDE_PATH, source: guide, line: defaultRow.line, kind: "current", label: `tau 0.55 note ${id}`, found: rowText.includes(needle) ? needle : "missing", expected, pass: rowText.includes(needle), errorCode: "score_mismatch" });
      }
    }
    for (const [tauKey, expected] of Object.entries(P110_HISTORICAL_CLAIMS.tauSweep)) {
      const row = rowsByTau.get(Number(tauKey));
      if (!row) {
        checkText(st, { id: `guide.tau.${tauKey}`, docPath: P110_GUIDE_PATH, source: guide, kind: "historical", label: `tau ${tauKey} row`, found: "missing", expected: "present", pass: false, errorCode: "claim_missing" });
        continue;
      }
      const labeled = HIST_RE.test(row.text);
      checkText(st, { id: `guide.tau.${tauKey}.label`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "historical", label: `tau ${tauKey} historical label`, found: labeled ? "historical" : "unlabeled", expected: "historical label", pass: labeled, errorCode: "historical_claim_unlabeled" });
      const foundComp = firstNumber(row.cells[1] ?? "");
      const foundRate = firstNumber(row.cells[2] ?? "");
      checkText(st, { id: `guide.tau.${tauKey}.composite`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "historical", label: `tau ${tauKey} historical composite`, found: String(foundComp), expected: expected.composite.toFixed(2), pass: numericEqual(foundComp, expected.composite, 0.005), errorCode: "historical_value_mismatch" });
      checkText(st, { id: `guide.tau.${tauKey}.rate`, docPath: P110_GUIDE_PATH, source: guide, line: row.line, kind: "historical", label: `tau ${tauKey} historical escalation rate`, found: String(foundRate), expected: expected.escalationRate.toFixed(1), pass: numericEqual(foundRate, expected.escalationRate, 0.06), errorCode: "historical_value_mismatch" });
    }
  }
  void tierC;
}

function checkGuideProse(st: AuditState, guide: string, tier: unknown, recon: unknown, live: unknown, conf: unknown, v1: unknown): void {
  const c = compact(guide);
  const tierA = getTier(tier, "A");
  const tierB = getTier(tier, "B");
  const tierC = getTier(tier, "C");
  const tierD = getTier(tier, "D");
  const suiteMeta = getRecord(tier, [])?.["suites"];
  const suiteCount = Array.isArray(suiteMeta) ? suiteMeta.length : 0;
  const queriesSum = Array.isArray(suiteMeta) ? suiteMeta.reduce((sum, entry) => sum + (isRec(entry) ? getNum(entry, ["queries"], 0) : 0), 0) : 0;
  const docsSum = Array.isArray(suiteMeta) ? suiteMeta.reduce((sum, entry) => sum + (isRec(entry) ? getNum(entry, ["documents"], 0) : 0), 0) : 0;
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.run", "current", "run description queries/documents/suites", `${queriesSum} queries across ${docsSum.toLocaleString("en-US").replace(/,/g, ",")} documents in ${["one","two","three","four","five","six","seven"][suiteCount - 1] ?? String(suiteCount)} frozen suites`);
  // Early Tier A/B latencies.
  const aP50 = getNum(tierA ?? {}, ["queryLatency", "p50Ms"]).toFixed(1);
  const aP95 = getNum(tierA ?? {}, ["queryLatency", "p95Ms"]).toFixed(1);
  const bP50 = getNum(tierB ?? {}, ["queryLatency", "p50Ms"]).toFixed(1);
  const bP95 = getNum(tierB ?? {}, ["queryLatency", "p95Ms"]).toFixed(1);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.tierA.latency", "current", "Tier A current latency", `p50 \`${aP50} ms\` / p95 \`${aP95} ms\``);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.tierB.latency", "current", "Tier B current latency hop", `query p50 \`${aP50} → ${bP50} ms\` and p95 \`${aP95} → ${bP95} ms\``);
  // Cache + embedding work.
  const cache = getRecord(tier, ["cache"]);
  const cacheVectors = getNum(cache ?? {}, ["vectors"]).toLocaleString("en-US");
  const cacheEmbed = getNum(cache ?? {}, ["embedTexts"]).toLocaleString("en-US");
  const cacheHits = getNum(cache ?? {}, ["embedCacheHits"]).toLocaleString("en-US");
  const cHits = getNum(tierC ?? {}, ["usage", "embedCacheHits"]);
  const dHits = getNum(tierD ?? {}, ["usage", "embedCacheHits"]);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.cache", "current", "embedding cache counts", `\`${cacheVectors}\` unique vectors, \`${cacheEmbed}\` embedded texts and \`${cacheHits}\` in-run cache hits (\`${cHits}\` in Tier C, \`${dHits.toLocaleString("en-US")}\` in Tier D)`);
  const cEmbed = getNum(tierC ?? {}, ["usage", "embedTexts"]).toLocaleString("en-US");
  const dEmbed = getNum(tierD ?? {}, ["usage", "embedTexts"]).toLocaleString("en-US");
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.embedTexts.current", "current", "current Tier C/D embedded texts", `keeps the \`${cEmbed.replace(/,/g, ",")}\` (Tier C) and \`${dEmbed}\` (Tier D) embedded texts`);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.enrichmentD", "current", "Tier D enrichment counts", "`1,691` LLM calls (`902.2k` output tokens, `511.8` tok/chunk, `413` indexed wire answers, `0` dropped quotes)");
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.enrichmentD2", "current", "Tier D enrichment chunk counts", "`1,762` enriched + `13` `skipped_low_signal` / `1,776` active chunks, `1` failed, `8,924` beliefs, `5,879` typed relations, `12,492` evidence links");
  // Routed fast prose.
  const routerD = tierD ? getRecord(tierD, ["routerStats"]) : undefined;
  const fastP50 = getNum(routerD ?? {}, ["fastP50Ms"]).toFixed(1);
  const matchedC = getNum(routerD ?? {}, ["matchedFastCP50Ms"]).toFixed(1);
  const ratio = getNum(routerD ?? {}, ["fastVsMatchedCRatio"]).toFixed(3);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.routedFast", "current", "routed fast prose", `\`${fastP50}\` ms p50 against matched Tier C \`${matchedC}\` ms — **\`${ratio}×\`**`);
  // Single-hop parity bullets.
  const singleStart = guide.indexOf("### Single-hop parity");
  const singleEnd = guide.indexOf("### The query-adaptive confidence router");
  if (singleStart < 0 || singleEnd <= singleStart) {
    checkText(st, { id: "guide.prose.singleHop.section", docPath: P110_GUIDE_PATH, source: guide, kind: "current", label: "single-hop parity section", found: "missing", expected: "present", pass: false, errorCode: "claim_missing" });
  } else {
    const singleSection = guide.slice(singleStart, singleEnd);
    const pairedDBySuite = tierD ? getRecord(tierD, ["pairedVsC"]) : undefined;
    const pairedBySuite = pairedDBySuite?.["bySuite"];
    for (const line of singleSection.split(/\r?\n/u)) {
      const match = /^-\s+`([a-z0-9_]+)`: D `([0-9.]+)` against C `([0-9.]+)`/u.exec(line);
      if (!match) continue;
      const suiteId = match[1] ?? "";
      const dScore = findSuiteScore(tierD, suiteId);
      const cScore = findSuiteScore(tierC, suiteId);
      checkText(st, { id: `guide.singleHop.${suiteId}.D`, docPath: P110_GUIDE_PATH, source: guide, line: lineOf(guide, guide.indexOf(line)), kind: "current", label: `single-hop ${suiteId} Tier D score`, found: match[2] ?? "", expected: dScore.toFixed(3), pass: match[2] === dScore.toFixed(3), errorCode: "score_mismatch" });
      checkText(st, { id: `guide.singleHop.${suiteId}.C`, docPath: P110_GUIDE_PATH, source: guide, line: lineOf(guide, guide.indexOf(line)), kind: "current", label: `single-hop ${suiteId} Tier C score`, found: match[3] ?? "", expected: cScore.toFixed(3), pass: match[3] === cScore.toFixed(3), errorCode: "score_mismatch" });
      const lineCompact = compact(line);
      if (suiteId === "crosslingual_semantic") {
        const paired = Array.isArray(pairedBySuite) ? pairedBySuite.find((entry) => isRec(entry) && entry["suite"] === suiteId) as Rec | undefined : undefined;
        const wins = getNum(paired ?? {}, ["wins"]);
        const losses = getNum(paired ?? {}, ["losses"]);
        const ties = getNum(paired ?? {}, ["ties"]);
        const p = getNum(paired ?? {}, ["signTestP"]).toFixed(4);
        const suiteD = getSuite(tierD, suiteId);
        const recall = getNum(suiteD ?? {}, ["metrics", "recall5"]) * 100;
        const mrr = getNum(suiteD ?? {}, ["metrics", "mrr10"]) * 100;
        for (const [id, needle, expected] of [
          ["paired", `${wins} wins / ${losses} loss / ${ties} ties`, `${wins} wins / ${losses} loss / ${ties} ties`],
          ["p", `p = ${p}`, `p = ${p}`],
          ["recall", `${recall.toFixed(1)}% Recall@5`, `${recall.toFixed(1)}% Recall@5`],
          ["mrr", `${mrr.toFixed(1)}% MRR@10`, `${mrr.toFixed(1)}% MRR@10`],
        ] as const) {
          checkText(st, { id: `guide.singleHop.crosslingual.${id}`, docPath: P110_GUIDE_PATH, source: guide, line: lineOf(guide, guide.indexOf(line)), kind: "current", label: `cross-lingual bullet ${id}`, found: lineCompact.includes(needle) ? needle : "missing", expected, pass: lineCompact.includes(needle), errorCode: "score_mismatch" });
        }
      }
    }
  }
  // Historical pre-query-adaptive row.
  const preIdx = c.indexOf("high-signal receipt made Tier D");
  const preWindow = preIdx >= 0 ? c.slice(Math.max(0, preIdx - 120), preIdx + 260) : "";
  const preLabeled = HIST_RE.test(preWindow);
  checkText(st, { id: "guide.prose.preAdaptive.historical", docPath: P110_GUIDE_PATH, source: guide, index: preIdx >= 0 ? guide.indexOf("high-signal receipt made Tier D") : undefined, kind: "historical", label: "pre-query-adaptive historical label", found: preLabeled ? "historical" : "unlabeled", expected: "historical label", pass: preIdx >= 0 && preLabeled, errorCode: "historical_claim_unlabeled" });
  const preValuesOk = preWindow.includes("+2.19") && preWindow.includes("2.4x");
  checkText(st, { id: "guide.prose.preAdaptive.values", docPath: P110_GUIDE_PATH, source: guide, index: preIdx >= 0 ? guide.indexOf("high-signal receipt made Tier D") : undefined, kind: "historical", label: "pre-query-adaptive historical values", found: preValuesOk ? "+2.19 / 2.4x" : "missing", expected: "+2.19 / 2.4x", pass: preValuesOk, errorCode: "historical_value_mismatch" });
  // Historical high-signal section.
  const highHeadingLine = guide.split(/\r?\n/u).find((line) => line.includes("What high-signal retrieval changed"));
  checkText(st, { id: "guide.prose.highSignal.heading", docPath: P110_GUIDE_PATH, source: guide, kind: "historical", label: "high-signal section heading historical label", found: highHeadingLine ?? "missing", expected: "heading with historical marker", pass: highHeadingLine !== undefined && HIST_RE.test(highHeadingLine), errorCode: "historical_claim_unlabeled" });
  const highStart = guide.indexOf("### What high-signal retrieval changed");
  const highEnd = guide.indexOf("### Headline matrix");
  const highSection = highStart >= 0 && highEnd > highStart ? guide.slice(highStart, highEnd) : "";
  const highCompact = compact(highSection);
  checkText(st, { id: "guide.prose.highSignal.sectionLabel", docPath: P110_GUIDE_PATH, source: guide, kind: "historical", label: "high-signal section historical marker", found: HIST_RE.test(highSection) ? "historical" : "unlabeled", expected: "historical label", pass: HIST_RE.test(highSection), errorCode: "historical_claim_unlabeled" });
  for (const [id, needle] of [
    ["gap", "+1.12"], ["transition0", "60.45 → 68.10"], ["transition1", "62.24 → 72.81"],
    ["transition2", "75.04 → 85.85"], ["transition3", "76.16 → 88.04"],
    ["embedC", "`2,058` (Tier C)"], ["embedD", "`22,480` (Tier D)"],
  ] as const) {
    const normalizedNeedle = compact(needle);
    checkText(st, { id: `guide.prose.highSignal.${id}`, docPath: P110_GUIDE_PATH, source: guide, kind: "historical", label: `high-signal historical value ${id}`, found: highCompact.includes(normalizedNeedle) ? needle : "missing", expected: needle, pass: highCompact.includes(normalizedNeedle), errorCode: "historical_value_mismatch" });
  }
  // Conformance paragraph.
  const confTotals = getRecord(conf, ["conformance", "totals"]);
  const confPassed = getNum(confTotals ?? {}, ["passed"]);
  const confTotal = getNum(confTotals ?? {}, ["tests"]);
  const posPassed = getNum(confTotals ?? {}, ["positiveControlsPassed"]);
  const posTotal = getNum(confTotals ?? {}, ["positiveControls"]);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.conformance", "current", "conformance 41/41 + positive controls", `runs \`${confPassed}/${confTotal}\` conformance checks with \`${posPassed}/${posTotal}\` positive controls`);
  // v1 BEIR closure.
  const closure = getRecord(v1, ["beirStandardClosure"]);
  const v1Ndcg = closure ? getNum(closure, ["v1", "metrics", "ndcg10"]) * 100 : Number.NaN;
  const v2Tiers = closure ? getRecord(closure, ["v2", "tiers"]) : undefined;
  const cNdcg = v2Tiers ? getNum(v2Tiers, ["C", "metrics", "ndcg10"]) * 100 : Number.NaN;
  const dNdcg = v2Tiers ? getNum(v2Tiers, ["D", "metrics", "ndcg10"]) * 100 : Number.NaN;
  const deltaC = cNdcg - v1Ndcg;
  const deltaD = dNdcg - v1Ndcg;
  const v1Slice = closure ? getRecord(closure, ["slice"]) : undefined;
  const v1Queries = getNum(v1Slice ?? {}, ["queries"]);
  const v1Docs = getNum(v1Slice ?? {}, ["documents"]);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.v1ClosureBeir", "current", "v1 BEIR standard closure", `Tier C \`${cNdcg.toFixed(2)}\` / Tier D \`${dNdcg.toFixed(2)}\` beat v1 \`search\` \`${v1Ndcg.toFixed(2)}\``);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.v1ClosureDelta", "current", "v1 BEIR delta prose", "+`" + deltaC.toFixed(2) + "` to `+" + deltaD.toFixed(2) + "`");
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.v1ClosureSlice", "current", "v1 BEIR closure slice", `(${v1Docs} docs / ${v1Queries} queries)`);
  // Richness prose + honest losses.
  const gD = tierD ? getRecord(tierD, ["graph"]) : undefined;
  const uD = tierD ? getRecord(tierD, ["usage"]) : undefined;
  const eD = tierD ? getRecord(tierD, ["enrichment"]) : undefined;
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.richness1", "current", "richness typed entity ratio", `${getNum(gD ?? {}, ["typedEntities"]).toLocaleString("en-US")} of ${getNum(gD ?? {}, ["entities"]).toLocaleString("en-US")} entities are typed (**${((getNum(gD ?? {}, ["typedEntities"]) / getNum(gD ?? {}, ["entities"])) * 100).toFixed(1)}%**)`);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.richness2", "current", "richness typed relation ratio", `${getNum(gD ?? {}, ["typedRelations"]).toLocaleString("en-US")} of ${getNum(gD ?? {}, ["relations"]).toLocaleString("en-US")} relations are typed (**${((getNum(gD ?? {}, ["typedRelations"]) / getNum(gD ?? {}, ["relations"])) * 100).toFixed(1)}%**)`);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.richness3", "current", "richness token counts", `at \`1,691\` LLM calls (\`${getNum(uD ?? {}, ["llmInputTokens"]).toLocaleString("en-US")}\` input / \`${getNum(uD ?? {}, ["llmOutputTokens"]).toLocaleString("en-US")}\` output tokens, \`${getNum(eD ?? {}, ["outputTokensPerChunk"]).toFixed(1)}\` tok/chunk, \`${getNum(uD ?? {}, ["decomposerCalls"])}\` decomposer/Heavy Mode calls in this run)`);
  const rerank = ["A", "B", "C", "D"].map((letter) => getNum(getTier(tier, letter) ?? {}, ["usage", "rerankCalls"]));
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.richness4", "current", "rerank calls per tier", `Rerank calls are \`${rerank[0]}\` (A), \`${rerank[1]}\` (B), \`${rerank[2]}\` (C) and \`${rerank[3]}\` (D)`);
  checkContains(st, P110_GUIDE_PATH, guide, c, "guide.prose.richness5", "current", "cold embed counts", `Tier C embeds \`${cEmbed}\` texts (\`${cHits}\` in-run cache hits) and Tier D embeds \`${dEmbed}\` (\`${dHits.toLocaleString("en-US")}\` in-run cache hits)`);
  const escP50 = getNum(routerD ?? {}, ["escalatedP50Ms"]).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const escP95 = getNum(routerD ?? {}, ["escalatedP95Ms"]).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  void escP50; void escP95;
  void recon; void live;
}

function checkAuthored(st: AuditState, authored: string, tier: unknown, live: unknown, recon: unknown, conf: unknown, expandedSource: string): void {
  const c = compact(authored);
  const canonicalRun = getRecord(recon, ["canonicalRun"]);
  const releaseTag = typeof canonicalRun?.["releaseTag"] === "string" ? canonicalRun["releaseTag"] : "";
  const commit = typeof canonicalRun?.["canonicalCommit"] === "string" ? canonicalRun["canonicalCommit"] : "";
  const executedAt = typeof canonicalRun?.["executedAt"] === "string" ? canonicalRun["executedAt"] : "";
  const scale = typeof getRecord(tier, [])?.["scale"] === "string" ? String(getRecord(tier, [])?.["scale"]) : "";
  checkContains(st, P110_AUTHORED_PATH, authored, c, "authored.identity.tag", "current", "canonical release tag", `\`${releaseTag}\``, "doc_canonical_identity_mismatch");
  checkContains(st, P110_AUTHORED_PATH, authored, c, "authored.identity.commit", "current", "canonical commit", `\`${commit}\``, "doc_canonical_identity_mismatch");
  checkContains(st, P110_AUTHORED_PATH, authored, c, "authored.identity.time", "current", "canonical executedAt", `\`${executedAt}\``, "doc_canonical_identity_mismatch");
  checkContains(st, P110_AUTHORED_PATH, authored, c, "authored.identity.scale", "current", "canonical scale", `scale \`${scale}\``, "doc_canonical_identity_mismatch");
  const tables = parseP110MarkdownTables(authored);
  const suiteIds = ["crosslingual_semantic", "graphrag_governance", "multihop_hidden_bridge", "crossdoc_synthesis"];
  const suiteTable = findTable(tables, (table) =>
    table.header.some((cell) => /authored suite/iu.test(cell)) &&
    table.header.some((cell) => /tier a/iu.test(cell)) && table.header.some((cell) => /tier d/iu.test(cell)));
  if (!suiteTable) {
    checkText(st, { id: "authored.suite.table", docPath: P110_AUTHORED_PATH, source: authored, kind: "current", label: "authored suite table", found: "missing", expected: "present", pass: false, errorCode: "claim_missing" });
  } else {
    const tierCols = new Map<string, number>();
    for (const letter of ["A", "B", "C", "D"]) {
      tierCols.set(letter, headerIndex(suiteTable, (cell) => cell.toLowerCase() === `tier ${letter.toLowerCase()}`));
    }
    const qdIdx = headerIndex(suiteTable, (cell) => /queries\s*\/\s*documents/iu.test(cell));
    const suiteMetaRaw = getRecord(tier, [])?.["suites"];
    for (const suiteId of suiteIds) {
      const row = suiteTable.rows.find((entry) => cleanCell(entry.cells[0] ?? "") === suiteId);
      const meta = Array.isArray(suiteMetaRaw) ? suiteMetaRaw.find((entry) => isRec(entry) && entry["id"] === suiteId) as Rec | undefined : undefined;
      if (!row || !meta) {
        checkText(st, { id: `authored.suite.${suiteId}.row`, docPath: P110_AUTHORED_PATH, source: authored, kind: "current", label: `authored suite row ${suiteId}`, found: "missing", expected: "present", pass: false, errorCode: "claim_missing" });
        continue;
      }
      const qd = /(\d+)\s*\/\s*(\d+)/u.exec(cleanCell(row.cells[qdIdx] ?? ""));
      const qOk = qd !== null && Number(qd[1]) === getNum(meta, ["queries"]) && Number(qd[2]) === getNum(meta, ["documents"]);
      checkText(st, { id: `authored.suite.${suiteId}.qd`, docPath: P110_AUTHORED_PATH, source: authored, line: row.line, kind: "current", label: `${suiteId} queries/documents`, found: cleanCell(row.cells[qdIdx] ?? ""), expected: `${getNum(meta, ["queries"])} / ${getNum(meta, ["documents"])}`, pass: qOk, errorCode: "score_mismatch" });
      for (const letter of ["A", "B", "C", "D"]) {
        const col = tierCols.get(letter) ?? -1;
        const expected = findSuiteScore(getTier(tier, letter), suiteId);
        const foundCell = cleanCell(row.cells[col] ?? "");
        checkText(st, { id: `authored.suite.${suiteId}.${letter}`, docPath: P110_AUTHORED_PATH, source: authored, line: row.line, kind: "current", label: `${suiteId} Tier ${letter} score`, found: foundCell, expected: expected.toFixed(3), pass: foundCell === expected.toFixed(3), errorCode: "score_mismatch" });
      }
    }
  }
  // Live 60-query table.
  const liveTable = findTable(tables, (table) =>
    table.header.some((cell) => /pass rate/iu.test(cell)) && table.header.some((cell) => /Wilson 95% CI/iu.test(cell)));
  if (!liveTable) {
    checkText(st, { id: "authored.live.table", docPath: P110_AUTHORED_PATH, source: authored, kind: "current", label: "live benchmark table", found: "missing", expected: "present", pass: false, errorCode: "claim_missing" });
  } else {
    const col = {
      pass: headerIndex(liveTable, (cell) => /pass rate/iu.test(cell)),
      ci: headerIndex(liveTable, (cell) => /wilson/iu.test(cell)),
      recall: headerIndex(liveTable, (cell) => /recall@5/iu.test(cell)),
      mrr: headerIndex(liveTable, (cell) => /mrr@5/iu.test(cell)),
      ndcg: headerIndex(liveTable, (cell) => /ndcg@5/iu.test(cell)),
      forbidden: headerIndex(liveTable, (cell) => /forbidden/iu.test(cell)),
      poison: headerIndex(liveTable, (cell) => /poison trusted/iu.test(cell)),
      contradiction: headerIndex(liveTable, (cell) => /contradiction/iu.test(cell)),
      abstentions: headerIndex(liveTable, (cell) => /abstentions/iu.test(cell)),
    };
    const armForRow = (label: string): { id: string; arm: Rec | undefined } => {
      const cleaned = cleanCell(label).toLowerCase();
      const id = cleaned.includes("naive") ? "naive-flat" : cleaned.includes("tier 0") ? "cortex-v2-local" : "cortex-v2-full-4model";
      return { id, arm: getLiveArm(live, id) };
    };
    for (const row of liveTable.rows) {
      const { id, arm } = armForRow(row.cells[0] ?? "");
      if (!arm) continue;
      const expectedPass = `${(getNum(arm, ["passRate"]) * 100).toFixed(1)}% (${getNum(arm, ["passed"])}/${getNum(arm, ["total"])})`;
      const foundPass = cleanCell(row.cells[col.pass] ?? "");
      checkText(st, { id: `authored.live.${id}.pass`, docPath: P110_AUTHORED_PATH, source: authored, line: row.line, kind: "current", label: `live arm ${id} pass rate`, found: foundPass, expected: expectedPass, pass: foundPass === expectedPass, errorCode: "score_mismatch" });
      const ciArr = getRecord(arm, ["passCi95"]);
      const ciLow = Array.isArray(arm["passCi95"]) ? Number(arm["passCi95"][0]) * 100 : Number.NaN;
      const ciHigh = Array.isArray(arm["passCi95"]) ? Number(arm["passCi95"][1]) * 100 : Number.NaN;
      const ciCell = cleanCell(row.cells[col.ci] ?? "");
      const ciExpected = `${ciLow.toFixed(1)}%–${ciHigh.toFixed(1)}%`;
      checkText(st, { id: `authored.live.${id}.ci`, docPath: P110_AUTHORED_PATH, source: authored, line: row.line, kind: "current", label: `live arm ${id} Wilson CI`, found: ciCell, expected: ciExpected, pass: ciCell === ciExpected, errorCode: "score_mismatch" });
      void ciArr;
      for (const [metric, idx, key, tol] of [
        ["recall", col.recall, "recallAtK", 0.0005], ["mrr", col.mrr, "mrrAtK", 0.0005], ["ndcg", col.ndcg, "ndcgAtK", 0.0005],
      ] as const) {
        const expected = getNum(arm, ["retrieval", key]).toFixed(3);
        const found = cleanCell(row.cells[idx] ?? "");
        checkText(st, { id: `authored.live.${id}.${metric}`, docPath: P110_AUTHORED_PATH, source: authored, line: row.line, kind: "current", label: `live arm ${id} ${metric}`, found, expected, pass: found === expected, errorCode: "score_mismatch" });
        void tol;
      }
      const forbidden = `${(getNum(arm, ["safety", "forbiddenHitRate"]) * 100).toFixed(1)}%`;
      const contradiction = `${(getNum(arm, ["safety", "contradictionFlagRate"]) * 100).toFixed(1)}%`;
      const abstentions = `${(getNum(arm, ["safety", "abstentionAccuracy"]) * 100).toFixed(1)}%`;
      const poison = String(getNum(arm, ["safety", "poisonedTrusted"]));
      for (const [key, idx, expected, label] of [
        ["forbidden", col.forbidden, forbidden, "forbidden hit rate"],
        ["poison", col.poison, poison, "poisoned trusted"],
        ["contradiction", col.contradiction, contradiction, "contradiction flag rate"],
        ["abstentions", col.abstentions, abstentions, "abstention accuracy"],
      ] as const) {
        const found = cleanCell(row.cells[idx] ?? "");
        checkText(st, { id: `authored.live.${id}.${key}`, docPath: P110_AUTHORED_PATH, source: authored, line: row.line, kind: "current", label: `live arm ${id} ${label}`, found, expected, pass: found === expected, errorCode: "score_mismatch" });
      }
    }
  }
  // Paired comparisons table.
  const compareTable = findTable(tables, (table) =>
    table.header.some((cell) => /comparison/iu.test(cell)) &&
    table.header.some((cell) => /paired bootstrap/iu.test(cell)) &&
    table.header.some((cell) => /sign-test p/iu.test(cell)));
  if (compareTable) {
    const ccol = {
      delta: headerIndex(compareTable, (cell) => cell === "Δ" || cell === "δ" || cell.toLowerCase() === "delta"),
      fixed: headerIndex(compareTable, (cell) => /fixed\s*\/\s*broken/iu.test(cell)),
      ci: headerIndex(compareTable, (cell) => /paired bootstrap/iu.test(cell)),
      p: headerIndex(compareTable, (cell) => /sign-test p/iu.test(cell)),
      verdict: headerIndex(compareTable, (cell) => cell.toLowerCase() === "verdict"),
    };
    for (const row of compareTable.rows) {
      const cleaned = cleanCell(row.cells[0] ?? "").toLowerCase();
      const id = cleaned.includes("naive") && cleaned.includes("tier 0")
        ? "compare:naive-flat:cortex-v2-local"
        : cleaned.includes("naive") && cleaned.includes("four-model")
          ? "compare:naive-flat:cortex-v2-full-4model"
          : "compare:cortex-v2-local:cortex-v2-full-4model";
      const comparison = liveComparison(live, id);
      if (!comparison) continue;
      const expectedDelta = `${getNum(comparison, ["delta"]) >= 0 ? "+" : ""}${(getNum(comparison, ["delta"]) * 100).toFixed(1)}%`;
      const expectedFixed = `${getNum(comparison, ["fixed"])} / ${getNum(comparison, ["broken"])}`;
      const ciArr = comparison["ci95Delta"];
      const expectedCi = Array.isArray(ciArr) ? `${Number(ciArr[0]).toFixed(3)}–${Number(ciArr[1]).toFixed(3)}` : "";
      const expectedP = getNum(comparison, ["signTestP"]).toFixed(4);
      const expectedVerdict = String(comparison["verdict"] ?? "");
      for (const [key, idx, expected, label] of [
        ["delta", ccol.delta, expectedDelta, "delta"], ["fixed", ccol.fixed, expectedFixed, "fixed/broken"],
        ["ci", ccol.ci, expectedCi, "bootstrap CI"], ["p", ccol.p, expectedP, "sign-test p"],
        ["verdict", ccol.verdict, expectedVerdict, "verdict"],
      ] as const) {
        const found = cleanCell(row.cells[idx] ?? "");
        checkText(st, { id: `authored.compare.${id}.${key}`, docPath: P110_AUTHORED_PATH, source: authored, line: row.line, kind: "current", label: `comparison ${id} ${label}`, found, expected, pass: found === expected, errorCode: "score_mismatch" });
      }
    }
  }
  // Historical cross-lingual caveat.
  const caveatPhrase = "stayed at 100% while nDCG@10 moved";
  const caveatIdxRaw = authored.indexOf(caveatPhrase);
  const caveatWindow = caveatIdxRaw >= 0 ? compact(authored.slice(Math.max(0, caveatIdxRaw - 200), caveatIdxRaw + 320)) : "";
  const heuristic = caveatWindow;
  const caveatLabeled = HIST_RE.test(heuristic);
  checkText(st, { id: "authored.crosslingual.historicalLabel", docPath: P110_AUTHORED_PATH, source: authored, index: caveatIdxRaw >= 0 ? caveatIdxRaw : undefined, kind: "historical", label: "Dec 11 cross-lingual historical label", found: caveatLabeled ? "historical" : "unlabeled", expected: "historical label", pass: caveatIdxRaw >= 0 && caveatLabeled, errorCode: "historical_claim_unlabeled" });
  const known = getRecord(recon, ["knownLimitations"]);
  const limitations = Array.isArray(recon && isRec(recon) ? recon["knownLimitations"] : undefined) ? (recon as Rec)["knownLimitations"] as unknown[] : [];
  const crossLimit = limitations.find((entry) => isRec(entry) && typeof entry["description"] === "string" && entry["description"].includes("crosslingual_semantic dropped")) as Rec | undefined;
  const beforeVal = crossLimit && typeof crossLimit["before"] === "number" ? crossLimit["before"] : Number.NaN;
  const dCross = findSuiteScore(getTier(tier, "D"), "crosslingual_semantic");
  const cCross = findSuiteScore(getTier(tier, "C"), "crosslingual_semantic");
  checkText(st, { id: "authored.crosslingual.before", docPath: P110_AUTHORED_PATH, source: authored, kind: "historical", label: "Dec 11 cross-lingual beforeMean 0.975", found: caveatWindow.includes(beforeVal.toFixed(3)) ? beforeVal.toFixed(3) : "missing", expected: beforeVal.toFixed(3), pass: Number.isFinite(beforeVal) && caveatWindow.includes(beforeVal.toFixed(3)), errorCode: "historical_value_mismatch" });
  checkText(st, { id: "authored.crosslingual.D", docPath: P110_AUTHORED_PATH, source: authored, kind: "current", label: "cross-lingual Tier D current score", found: caveatWindow.includes(dCross.toFixed(3)) ? dCross.toFixed(3) : "missing", expected: dCross.toFixed(3), pass: caveatWindow.includes(dCross.toFixed(3)), errorCode: "score_mismatch" });
  checkText(st, { id: "authored.crosslingual.C", docPath: P110_AUTHORED_PATH, source: authored, kind: "current", label: "cross-lingual Tier C current score", found: caveatWindow.includes(cCross.toFixed(3)) ? cCross.toFixed(3) : "missing", expected: cCross.toFixed(3), pass: caveatWindow.includes(cCross.toFixed(3)), errorCode: "score_mismatch" });
  void known;
  // GraphRAG / multihop / crossdoc caveats bound to receipt.
  const govD = getSuite(getTier(tier, "D"), "graphrag_governance");
  const multiD = getSuite(getTier(tier, "D"), "multihop_hidden_bridge");
  const crossdocD = getSuite(getTier(tier, "D"), "crossdoc_synthesis");
  checkContains(st, P110_AUTHORED_PATH, authored, c, "authored.caveat.graphrag", "current", "GraphRAG caveat 58.3%", `${((getNum(govD ?? {}, ["metrics", "communitySummaryQuality"]) * 100).toFixed(1))}% in the canonical run`);
  checkContains(st, P110_AUTHORED_PATH, authored, c, "authored.caveat.multihop", "current", "multihop caveat scores", `scores ${findSuiteScore(getTier(tier, "D"), "multihop_hidden_bridge").toFixed(3)} with ${((getNum(multiD ?? {}, ["metrics", "allSupport5"]) * 100).toFixed(1))}% AllSupport@5`);
  checkContains(st, P110_AUTHORED_PATH, authored, c, "authored.caveat.multihop4", "current", "multihop 4-hop caveat", `subset is harder at ${getNum(multiD ?? {}, ["byHopDepth", "4hop", "score"]).toFixed(3)} and ${((getNum(multiD ?? {}, ["byHopDepth", "4hop", "allSupport5"]) * 100).toFixed(1))}% AllSupport@5`);
  checkContains(st, P110_AUTHORED_PATH, authored, c, "authored.caveat.crossdoc", "current", "crossdoc caveat", `scores ${findSuiteScore(getTier(tier, "D"), "crossdoc_synthesis").toFixed(3)} with ${((getNum(crossdocD ?? {}, ["metrics", "themeCoverage8"]) * 100).toFixed(1))}% theme coverage, ${((getNum(crossdocD ?? {}, ["metrics", "evidenceRecall8"]) * 100).toFixed(1))}% evidence recall and ${((getNum(crossdocD ?? {}, ["metrics", "redundancy8"]) * 100).toFixed(1))}% redundancy`);
  // Live corpus metadata.
  const corpus = getRecord(live, ["corpus"]);
  checkContains(st, P110_AUTHORED_PATH, authored, c, "authored.live.corpus", "current", "live corpus metadata", `49-document (10 external), 32-claim corpus and 60 queries split into six slices of 10`);
  void corpus;
  // Source-derived abstention claims (pinned; no committed result JSON).
  const pins = P110_SOURCE_DERIVED_ABSTENTION_CLAIMS;
  const sourceHasPin = expandedSource.includes(pins.splitHash) && expandedSource.includes("160");
  checkText(st, { id: "authored.abstention.splitHashSource", docPath: P110_EXPANDED_CORPUS_PATH, source: expandedSource, kind: "source_derived", label: "expanded corpus split hash present in source", found: sourceHasPin ? pins.splitHash : "missing", expected: pins.splitHash, pass: sourceHasPin, errorCode: "source_derived_mismatch" });
  const pinnedChecks: Array<[string, string, P110ErrorCode]> = [
    ["splitHash", `\`${pins.splitHash}\``, "source_derived_mismatch"],
    ["aurc", `\`${pins.aurc.toFixed(4)}\``, "source_derived_mismatch"],
    ["threshold", `\`${pins.threshold.toFixed(6)}\``, "source_derived_mismatch"],
    ["heldout", `coverage ${pins.heldout.coverage.toFixed(1)}%; correct abstention ${pins.heldout.correctAbstention.toFixed(1)}%`, "source_derived_mismatch"],
    ["heldoutFalse", `false abstention ${pins.heldout.falseAbstention.toFixed(1)}%`, "source_derived_mismatch"],
    ["heldoutAnswer", `false answer ${pins.heldout.falseAnswer.toFixed(1)}%`, "source_derived_mismatch"],
    ["hardNegAlso", `hard-negative false answer ${pins.heldout.hardNegativeFalseAnswer.toFixed(1)}%`, "source_derived_mismatch"],
    ["hardNegTable1", `${pins.hardNegative[0]}, CI 61.0%–100%`, "source_derived_mismatch"],
    ["hardNegTable2", `**100% (10/10)**, CI 72.2%–100%`, "source_derived_mismatch"],
    ["hardNegTable3", `${pins.hardNegative[2]}, CI 48.7%–97.4%`, "source_derived_mismatch"],
    ["hardNegTable4", `**77.8% (7/9)**, CI 45.3%–93.7%`, "source_derived_mismatch"],
    ["leaks", "Zero leaks:** forbidden, archived and cross-scope leak counts are 0", "source_derived_mismatch"],
    ["baseline", `45.5% correct abstention overall`, "source_derived_mismatch"],
    ["expandedCount", `160-probe corpus (10 categories × 16`, "source_derived_mismatch"],
  ];
  for (const [id, needle, code] of pinnedChecks) {
    checkContains(st, P110_AUTHORED_PATH, authored, c, `authored.abstention.${id}`, "source_derived", `abstention pinned value ${id}`, needle, code);
  }
  void conf;
}

function scanUncoveredTokens(
  st: AuditState, docPath: string, source: string, regionStart: string, regionEnd: string | null,
  allowed: Set<number>,
): void {
  const start = regionStart.length > 0 ? source.indexOf(regionStart) : 0;
  if (start < 0) return;
  const end = regionEnd ? source.indexOf(regionEnd, start) : -1;
  const region = source.slice(start, end > start ? end : undefined);
  const baseLine = lineOf(source, start);
  const lines = region.split(/\r?\n/u);
  for (let offset = 0; offset < lines.length; offset += 1) {
    const rawLine = lines[offset] ?? "";
    if (rawLine.trim().startsWith("```")) continue;
    const cleaned = rawLine
      .replace(/https?:\/\/\S+/gu, "")
      .replace(/arXiv:\d+\.\d+/gu, "")
      .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/gu, "")
      .replace(/[0-9a-f]{32,}/giu, "")
      .replace(/\bv?\d+\.\d+\.\d+\b/gu, "")
      .replace(/`[^`]*`/gu, (token) => token)
      .replace(/\b(?:Qwen|WARMIND|granite|mozilla|hindsight|ibm)-?[A-Za-z0-9._/-]*/gu, "")
      .replace(/\b(?:SONNET|ONNX|PPR|FTS5?|cg-?\d+)\b/giu, "");
    const re = /(?<![A-Za-z0-9_])([+-]?\d[\d,]*(?:\.\d+)?)(?![A-Za-z0-9_])/gu;
    for (const match of cleaned.matchAll(re)) {
      const token = match[0] ?? "";
      const index = match.index ?? 0;
      if (index >= 2 && cleaned[index - 1] === "-" && /[A-Za-z]/.test(cleaned[index - 2] ?? "")) continue;
      const numericText = token.replace(/^[+-]/u, "").replace(/,/gu, "");
      const value = Number(numericText);
      if (!Number.isFinite(value)) continue;
      const decimals = numericText.includes(".") ? (numericText.split(".")[1]?.length ?? 0) : 0;
      const tolerance = decimals === 0 ? 0 : Math.max(0.0005, 0.5 * 10 ** -decimals);
      let ok = false;
      for (const allowedValue of allowed) {
        if (Math.abs(value - allowedValue) <= tolerance) {
          ok = true;
          break;
        }
      }
      if (!ok) {
        const line = baseLine + offset;
        checkText(st, {
          id: `uncovered.${docPath}.${line}.${token}`,
          docPath, source, line, kind: "current",
          label: "uncovered score token in measured region",
          found: token, expected: "receipt-bound or pinned value",
          pass: false, errorCode: "uncovered_score_token",
          reason: `line ${line}: ${rawLine.trim().slice(0, 140)}`,
        });
      }
    }
  }
}

function auditOpenApiAndManifest(
  st: AuditState, root: string, sources: {
    openapiYaml: string; manifestJson: unknown; packageJson: unknown;
    cortexSkill: string; rootSkill: string; guide: string;
    fileBytes?: Record<string, string | Uint8Array>;
  },
): { openapi: P110OpenApiAudit; manifest: P110ManifestAudit } {
  const r = st.result;
  const pkg = isRec(sources.packageJson) ? sources.packageJson : {};
  const pkgVersion = typeof pkg["version"] === "string" ? pkg["version"] : null;
  const openapiYaml = sources.openapiYaml;
  const infoVersionMatch = /^ {2}version:\s*([0-9]+\.[0-9]+\.[0-9]+)\s*$/mu.exec(openapiYaml);
  const openapiVersion = infoVersionMatch?.[1] ?? null;
  const paths = new Map<string, Set<string>>();
  let currentPath: string | null = null;
  for (const line of openapiYaml.split(/\r?\n/u)) {
    const pathMatch = /^ {2}(\/[^:]+):\s*$/u.exec(line);
    if (pathMatch) {
      currentPath = pathMatch[1] ?? null;
      if (currentPath) paths.set(currentPath, new Set());
      continue;
    }
    if (!currentPath) continue;
    const methodMatch = /^ {4}(get|post|put|delete|patch):\s*$/u.exec(line);
    if (methodMatch?.[1]) paths.get(currentPath)?.add(methodMatch[1].toUpperCase());
  }
  const citedRoutes: P110OpenApiAudit["citedRoutes"] = [];
  const seenRoute = new Set<string>();
  const excludeProvider = new Set(["/v1/rerank", "/v1/systemone", "/v1/models"]);
  const guideLines = sources.guide.split(/\r?\n/u);
  for (let index = 0; index < guideLines.length; index += 1) {
    const line = guideLines[index] ?? "";
    const explicit = /(GET|POST|PUT|DELETE|PATCH)\s+`?(\/(?:v1|health|ui)[A-Za-z0-9_/{}-]*)`?/gu;
    for (const match of line.matchAll(explicit)) {
      const method = (match[1] ?? "").toUpperCase();
      const path = match[2] ?? "";
      if (excludeProvider.has(path)) continue;
      const key = `${method} ${path}`;
      if (seenRoute.has(key)) continue;
      seenRoute.add(key);
      const present = paths.get(path)?.has(method) ?? false;
      citedRoutes.push({ method, path, line: index + 1, present });
      if (!present) {
        checkText(st, { id: `openapi.route.${method}.${path}`, docPath: P110_OPENAPI_PATH, source: openapiYaml, line: index + 1, kind: "integrity", label: `cited route ${method} ${path}`, found: "missing", expected: "present in OpenAPI", pass: false, errorCode: "openapi_route_missing" });
      }
    }
    const backtick = /`(\/(?:v1|health|ui)[A-Za-z0-9_/{}-]*)`/gu;
    for (const match of line.matchAll(backtick)) {
      const path = match[1] ?? "";
      if (excludeProvider.has(path)) continue;
      if (path.includes("/v1/rerank")) continue;
      if (path === "/v1/systemone") continue;
      if (!paths.has(path)) {
        // Only flag routes that are not provider endpoints.
        if (path.startsWith("/v1/") || path === "/health" || path === "/ui") {
          const key = `ANY ${path}`;
          if (!seenRoute.has(key)) {
            seenRoute.add(key);
            citedRoutes.push({ method: null, path, line: index + 1, present: false });
            checkText(st, { id: `openapi.route.${path}`, docPath: P110_OPENAPI_PATH, source: openapiYaml, line: index + 1, kind: "integrity", label: `cited route ${path}`, found: "missing", expected: "present in OpenAPI", pass: false, errorCode: "openapi_route_missing" });
          }
        }
      } else {
        const key = `ANY ${path}`;
        if (!seenRoute.has(key)) {
          seenRoute.add(key);
          citedRoutes.push({ method: null, path, line: index + 1, present: true });
        }
      }
    }
  }
  const openapiVersionOk = openapiVersion !== null && pkgVersion !== null && openapiVersion === pkgVersion;
  if (!openapiVersionOk) {
    checkText(st, { id: "openapi.version", docPath: P110_OPENAPI_PATH, source: openapiYaml, kind: "integrity", label: "OpenAPI info.version agreement", found: String(openapiVersion), expected: String(pkgVersion), pass: false, errorCode: "openapi_version_mismatch" });
  }
  const openapiMissing = citedRoutes.filter((route) => !route.present).map((route) => `${route.method ?? "ANY"} ${route.path}`);
  const openapi: P110OpenApiAudit = {
    version: openapiVersion,
    citedRoutes,
    missing: openapiMissing,
    passed: openapiVersionOk && openapiMissing.length === 0,
  };

  const manifestRaw = isRec(sources.manifestJson) ? sources.manifestJson : {};
  const manifestVersion = typeof manifestRaw["manifest_version"] === "number" ? manifestRaw["manifest_version"] : null;
  const rootEntry = getRecord(manifestRaw, ["root"]);
  const rootVersion = rootEntry && typeof rootEntry["version"] === "string" ? rootEntry["version"] : null;
  const skills = Array.isArray(manifestRaw["skills"]) ? manifestRaw["skills"] as unknown[] : [];
  const cortexSkillEntry = skills.find((entry) => isRec(entry) && entry["slug"] === "cortex") as Rec | undefined;
  const cortexVersion = cortexSkillEntry && typeof cortexSkillEntry["version"] === "string" ? cortexSkillEntry["version"] : null;
  const frontmatterVersion = /^---[\s\S]*?^version:\s*"([^"]+)"/mu.exec(sources.cortexSkill)?.[1] ?? null;
  const manifestMismatches: Array<{ path: string; reason: string }> = [];
  let checkedFiles = 0;
  const verifyBytes = (relPath: string, sha256: unknown, bytes: unknown, label: string): void => {
    const full = join(root, relPath);
    let data: string | Uint8Array | null = null;
    if (sources.fileBytes && Object.prototype.hasOwnProperty.call(sources.fileBytes, relPath)) {
      data = sources.fileBytes[relPath] ?? null;
    }
    if (data === null) {
      if (!existsSync(full)) {
        manifestMismatches.push({ path: label, reason: `missing file ${relPath}` });
        return;
      }
      data = readFileSync(full);
    }
    const actualBytes = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.length;
    const actualSha = sha256Hex(typeof data === "string" ? Buffer.from(data, "utf8") : data);
    checkedFiles += 1;
    if (sha256 !== actualSha) manifestMismatches.push({ path: label, reason: `sha256 mismatch (declared ${String(sha256)} actual ${actualSha})` });
    if (bytes !== actualBytes) manifestMismatches.push({ path: label, reason: `byte count mismatch (declared ${String(bytes)} actual ${actualBytes})` });
  };
  if (rootEntry) {
    verifyBytes("apps/skills-portal/public/SKILL.md", rootEntry["sha256"], rootEntry["bytes"], "/SKILL.md");
    if (rootEntry["path"] !== "/SKILL.md") manifestMismatches.push({ path: "/SKILL.md", reason: "root path must be /SKILL.md" });
  } else {
    manifestMismatches.push({ path: "/SKILL.md", reason: "manifest root entry missing" });
  }
  for (const skill of skills) {
    if (!isRec(skill)) continue;
    const files = Array.isArray(skill["files"]) ? skill["files"] as unknown[] : [];
    for (const fileEntry of files) {
      if (!isRec(fileEntry)) continue;
      const filePath = typeof fileEntry["path"] === "string" ? fileEntry["path"] : "";
      if (!filePath.startsWith("/")) {
        manifestMismatches.push({ path: filePath || "<empty>", reason: "manifest skill file path invalid" });
        continue;
      }
      verifyBytes(`apps/skills-portal/public${filePath}`, fileEntry["sha256"], fileEntry["bytes"], filePath);
    }
  }
  // Version agreement across package, openapi, manifest root/cortex, skill frontmatter.
  const versionAgreement =
    pkgVersion !== null &&
    openapiVersion === pkgVersion &&
    manifestVersion === 2 &&
    rootVersion === pkgVersion &&
    cortexVersion === pkgVersion &&
    frontmatterVersion === pkgVersion;
  if (manifestVersion !== 2) {
    checkText(st, { id: "manifest.versionField", docPath: P110_MANIFEST_PATH, source: JSON.stringify(sources.manifestJson), kind: "integrity", label: "manifest_version", found: String(manifestVersion), expected: "2", pass: false, errorCode: "manifest_version_mismatch" });
  }
  if (rootVersion !== pkgVersion) {
    checkText(st, { id: "manifest.rootVersion", docPath: P110_MANIFEST_PATH, source: JSON.stringify(sources.manifestJson), kind: "integrity", label: "manifest root version agreement", found: String(rootVersion), expected: String(pkgVersion), pass: false, errorCode: "manifest_version_mismatch" });
  }
  if (cortexVersion !== pkgVersion) {
    checkText(st, { id: "manifest.cortexVersion", docPath: P110_MANIFEST_PATH, source: JSON.stringify(sources.manifestJson), kind: "integrity", label: "manifest cortex version agreement", found: String(cortexVersion), expected: String(pkgVersion), pass: false, errorCode: "manifest_version_mismatch" });
  }
  if (frontmatterVersion !== pkgVersion) {
    checkText(st, { id: "skill.frontmatterVersion", docPath: P110_SKILL_PATH, source: sources.cortexSkill, kind: "integrity", label: "cortex SKILL frontmatter version agreement", found: String(frontmatterVersion), expected: String(pkgVersion), pass: false, errorCode: "manifest_version_mismatch" });
  }
  for (const mismatch of manifestMismatches) {
    checkText(st, { id: `manifest.file.${mismatch.path}`, docPath: P110_MANIFEST_PATH, source: JSON.stringify(sources.manifestJson), kind: "integrity", label: `manifest file ${mismatch.path}`, found: mismatch.reason, expected: "matching sha256/bytes on disk", pass: false, errorCode: mismatch.reason.startsWith("missing") ? "manifest_skill_missing" : "manifest_hash_mismatch" });
  }
  const manifest: P110ManifestAudit = {
    manifestVersion,
    rootVersion,
    cortexVersion,
    checkedFiles,
    mismatches: manifestMismatches,
    versionAgreement: versionAgreement && manifestMismatches.length === 0,
    passed: versionAgreement && manifestMismatches.length === 0,
  };
  r.openapi = openapi;
  r.manifest = manifest;
  return { openapi, manifest };
}

function readRel(root: string, rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function loadReceiptJson(root: string, rel: string): { value: unknown; error: string | null } {
  const full = join(root, rel);
  if (!existsSync(full)) return { value: null, error: `missing file ${rel}` };
  try {
    return { value: JSON.parse(readFileSync(full, "utf8")) as unknown, error: null };
  } catch (error) {
    return { value: null, error: `${rel} malformed JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function mintReceiptJson(root: string, rel: string): { value: unknown; error: string | null } {
  return loadReceiptJson(root, rel);
}

function runAuditFromSources(root: string, sources: P110PublicClaimSources, options: P110PublicClaimsOptions = {}): P110PublicClaimsResult {
  const strict = options.strict !== false;
  const st = createState(strict);
  const r = st.result;
  const tierLoaded = loadReceiptJson(root, P110_TIER_RECEIPT_PATH);
  const liveLoaded = loadReceiptJson(root, P110_LIVE_RECEIPT_PATH);
  const reconLoaded = loadReceiptJson(root, P110_RECONCILIATION_RECEIPT_PATH);
  const confLoaded = loadReceiptJson(root, P110_CONFORMANCE_RECEIPT_PATH);
  const v1Loaded = loadReceiptJson(root, P110_V1_RECEIPT_PATH);
  const tier = isRec(sources.tierReceipt) ? sources.tierReceipt : tierLoaded.value;
  const live = isRec(sources.liveReceipt) ? sources.liveReceipt : liveLoaded.value;
  const recon = isRec(sources.reconciliationReceipt) ? sources.reconciliationReceipt : reconLoaded.value;
  const conf = isRec(sources.conformanceReceipt) ? sources.conformanceReceipt : confLoaded.value;
  const v1 = isRec(sources.v1Receipt) ? sources.v1Receipt : v1Loaded.value;
  for (const loaded of [tierLoaded, liveLoaded, reconLoaded, confLoaded, v1Loaded]) {
    if (loaded.error !== null && isRec(tierLoaded.value) === false) {
      // receipt errors are recorded by validateReceipts below
    }
  }
  validateReceipts(st, root, {
    tierReceipt: tier, liveReceipt: live, reconciliationReceipt: recon,
    conformanceReceipt: conf, v1Receipt: v1,
  });
  // If a receipt is missing/malformed but sources supplied it, validation only sees sources.
  for (const [rel, loaded] of [
    [P110_TIER_RECEIPT_PATH, tierLoaded], [P110_LIVE_RECEIPT_PATH, liveLoaded],
    [P110_RECONCILIATION_RECEIPT_PATH, reconLoaded], [P110_CONFORMANCE_RECEIPT_PATH, confLoaded],
    [P110_V1_RECEIPT_PATH, v1Loaded],
  ] as const) {
    if (loaded.error !== null && !isRec(sources.tierReceipt) && !isRec(sources.liveReceipt)) {
      checkText(st, { id: `receipt.load.${rel}`, docPath: rel, source: "", kind: "integrity", label: "receipt load", found: loaded.error, expected: "valid JSON receipt", pass: false, errorCode: loaded.error.startsWith("missing") ? "missing_file" : "malformed_receipt" });
    }
  }
  checkGuideTables(st, sources.guide, tier);
  checkGuideProse(st, sources.guide, tier, recon, live, conf, v1);
  checkAuthored(st, sources.authored, tier, live, recon, conf, sources.expandedCorpusSource);
  // Uncovered score token guard.
  const allowed = new Set<number>();
  for (const receipt of [tier, live, recon, conf, v1]) collectAllowedNumbers(receipt, allowed);
  for (const value of STRUCTURAL_NUMBERS) addAllowedNumber(allowed, value);
  const v1Closure = getRecord(v1, ["beirStandardClosure"]);
  if (v1Closure) {
    const v1m = getNum(v1Closure, ["v1", "metrics", "ndcg10"]) * 100;
    const cm = getNum(v1Closure, ["v2", "tiers", "C", "metrics", "ndcg10"]) * 100;
    const dm = getNum(v1Closure, ["v2", "tiers", "D", "metrics", "ndcg10"]) * 100;
    addAllowedNumber(allowed, cm - v1m);
    addAllowedNumber(allowed, dm - v1m);
  }
  for (const entry of Object.values(P110_SOURCE_DERIVED_ABSTENTION_CLAIMS)) {
    if (typeof entry === "number") addAllowedNumber(allowed, entry);
    else if (Array.isArray(entry)) for (const item of entry) {
      const match = /[\d.]+/u.exec(String(item));
      if (match) addAllowedNumber(allowed, Number(match[0]));
    }
  }
  scanUncoveredTokens(st, P110_GUIDE_PATH, sources.guide, "## Measured: the 4-tier ladder", "## Model-role contracts", allowed);
  scanUncoveredTokens(st, P110_GUIDE_PATH, sources.guide, "## Tier A — Basic", "## Tier C — Embeddings", allowed);
  scanUncoveredTokens(st, P110_AUTHORED_PATH, sources.authored, "## The four authored ladder suites", null, allowed);
  const audited = auditOpenApiAndManifest(st, root, {
    openapiYaml: sources.openapiYaml,
    manifestJson: sources.manifestJson,
    packageJson: sources.packageJson,
    cortexSkill: sources.cortexSkill,
    rootSkill: sources.rootSkill,
    guide: sources.guide,
    fileBytes: sources.fileBytes,
  });
  r.openapi = audited.openapi;
  r.manifest = audited.manifest;
  // Policy gates: unmeasured claims, internal wave jargon, fastPreviewOk vs fitClaim.
  const policyTextSurfaces: Array<{ id: string; path: string; text: string; jargonAllowlist?: readonly string[]; checkUnmeasured?: boolean }> = [
    { id: "guide", path: P110_GUIDE_PATH, text: sources.guide },
    { id: "authored", path: P110_AUTHORED_PATH, text: sources.authored },
    { id: "openapi", path: P110_OPENAPI_PATH, text: sources.openapiYaml, jargonAllowlist: P110_JARGON_ALLOWLIST[P110_OPENAPI_PATH] ?? [] },
    { id: "package", path: P110_PACKAGE_PATH, text: JSON.stringify(sources.packageJson ?? {}, null, 2) },
    { id: "manifest", path: P110_MANIFEST_PATH, text: JSON.stringify(sources.manifestJson ?? {}, null, 2) },
    { id: "cortexSkill", path: P110_SKILL_PATH, text: sources.cortexSkill },
    { id: "rootSkill", path: P110_ROOT_SKILL_PATH, text: sources.rootSkill },
  ];
  if (typeof sources.readme === "string" && sources.readme.length > 0) {
    policyTextSurfaces.push({ id: "readme", path: P110_README_PATH, text: sources.readme });
  }
  if (typeof sources.operations === "string" && sources.operations.length > 0) {
    policyTextSurfaces.push({ id: "operations", path: P110_OPERATIONS_PATH, text: sources.operations });
  }
  for (const extra of [
    { id: "deployment", path: "apps/docs/pages/guides/deployment.mdx" },
    { id: "external", path: "apps/docs/pages/benchmarks/external.mdx" },
    { id: "overview", path: "apps/docs/pages/benchmarks/overview.mdx", jargonAllowlist: ["campaign", "campaigns"] },
    { id: "knownLimitations", path: "apps/docs/pages/benchmarks/known-limitations.mdx" },
    { id: "releaseComparisons", path: "apps/docs/pages/benchmarks/release-comparisons.mdx" },
    { id: "changelog", path: "apps/docs/pages/changelog.mdx", jargonAllowlist: ["campaign", "campaigns"], checkUnmeasured: false },
  ] as const) {
    const extraText = fileExistsText(root, extra.path);
    if (extraText !== null) {
      policyTextSurfaces.push({
        id: extra.id,
        path: extra.path,
        text: extraText,
        ...("jargonAllowlist" in extra ? { jargonAllowlist: extra.jargonAllowlist } : {}),
        ...("checkUnmeasured" in extra ? { checkUnmeasured: extra.checkUnmeasured } : {}),
      });
    }
  }
  r.policy = checkPublicClaimPolicy(st, policyTextSurfaces, {
    publicClaims: sources.publicClaims ?? [],
    scaleClaims: sources.scaleClaims ?? [],
    receipts: [sources.tierReceipt, sources.liveReceipt, sources.reconciliationReceipt, sources.conformanceReceipt, sources.v1Receipt],
  });
  for (const warning of r.warnings) {
    if (strict) r.errors.push(`warning: ${warning}`);
  }
  r.reasons = [...new Set(r.errors)];
  r.ok = r.errors.length === 0 && r.failedClaims.length === 0 && r.receiptsConsistent && r.openapi.passed && r.manifest.passed && r.policy.passed;
  r.passed = r.ok;
  if (!r.openapi.passed && !r.errors.some((err) => err.includes("openapi"))) {
    r.errors.push("openapi: audit failed");
    r.reasons = [...r.errors];
  }
  if (!r.manifest.passed && !r.errors.some((err) => err.includes("manifest"))) {
    r.errors.push("manifest: audit failed");
    r.reasons = [...r.errors];
  }
  if (!r.policy.passed && !r.errors.some((err) => /unmeasured_claim|internal_wave_jargon|fast_preview_fit_claim/u.test(err))) {
    r.errors.push("policy: public claim policy failed");
    r.reasons = [...r.errors];
  }
  r.ok = r.errors.length === 0 && r.failedClaims.length === 0 && r.receiptsConsistent && r.openapi.passed && r.manifest.passed && r.policy.passed;
  r.passed = r.ok;
  return r;
}

function fileExistsText(root: string, rel: string): string | null {
  const full = join(root, rel);
  if (!existsSync(full)) return null;
  return readFileSync(full, "utf8");
}

export function verifyPublicClaims(rootOrOptions: unknown, maybeOptions?: P110PublicClaimsOptions | boolean): P110PublicClaimsResult {
  let root = "";
  let strict = true;
  let optionSources: P110PublicClaimsOptions = {};
  if (typeof rootOrOptions === "string") {
    root = rootOrOptions;
    if (typeof maybeOptions === "boolean") strict = maybeOptions;
    else if (isRec(maybeOptions)) {
      if (maybeOptions["strict"] === false) strict = false;
      optionSources = maybeOptions;
    }
  } else if (isRec(rootOrOptions)) {
    const opts = rootOrOptions;
    const candidate = opts["rootDir"] ?? opts["root"] ?? opts["repoRoot"] ?? opts["repo"] ?? opts["baseDir"] ?? opts["directory"] ?? opts["workspaceRoot"] ?? opts["cwd"];
    root = typeof candidate === "string" ? candidate : ".";
    if (opts["strict"] === false) strict = false;
    optionSources = opts as P110PublicClaimsOptions;
  } else {
    root = ".";
  }
  const st = createState(strict);
  const failMissing = (rel: string): void => {
    checkText(st, { id: `missing.${rel}`, docPath: rel, source: "", kind: "integrity", label: `required file ${rel}`, found: "missing", expected: "present", pass: false, errorCode: "missing_file" });
  };
  const requiredText = [
    P110_GUIDE_PATH, P110_AUTHORED_PATH, P110_OPENAPI_PATH, P110_PACKAGE_PATH,
    P110_SKILL_PATH, P110_ROOT_SKILL_PATH, P110_EXPANDED_CORPUS_PATH,
  ];
  const texts: Record<string, string> = {};
  for (const rel of requiredText) {
    const text = fileExistsText(root, rel);
    if (text === null) {
      failMissing(rel);
      texts[rel] = "";
    } else {
      texts[rel] = text;
    }
  }
  const loadJson = (rel: string): unknown => {
    const text = fileExistsText(root, rel);
    if (text === null) {
      failMissing(rel);
      return null;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      checkText(st, { id: `json.${rel}`, docPath: rel, source: text, kind: "integrity", label: `${rel} valid JSON`, found: error instanceof Error ? error.message : String(error), expected: "valid JSON", pass: false, errorCode: "malformed_receipt" });
      return null;
    }
  };
  const sources: P110PublicClaimSources = {
    guide: texts[P110_GUIDE_PATH] ?? "",
    authored: texts[P110_AUTHORED_PATH] ?? "",
    openapiYaml: texts[P110_OPENAPI_PATH] ?? "",
    manifestJson: loadJson(P110_MANIFEST_PATH),
    packageJson: loadJson(P110_PACKAGE_PATH),
    cortexSkill: texts[P110_SKILL_PATH] ?? "",
    rootSkill: texts[P110_ROOT_SKILL_PATH] ?? "",
    tierReceipt: loadJson(P110_TIER_RECEIPT_PATH),
    reconciliationReceipt: loadJson(P110_RECONCILIATION_RECEIPT_PATH),
    liveReceipt: loadJson(P110_LIVE_RECEIPT_PATH),
    conformanceReceipt: loadJson(P110_CONFORMANCE_RECEIPT_PATH),
    v1Receipt: loadJson(P110_V1_RECEIPT_PATH),
    expandedCorpusSource: texts[P110_EXPANDED_CORPUS_PATH] ?? "",
    readme: fileExistsText(root, P110_README_PATH) ?? optionSources.readme ?? "",
    operations: fileExistsText(root, P110_OPERATIONS_PATH) ?? optionSources.operations ?? "",
    ...(optionSources.publicClaims !== undefined ? { publicClaims: optionSources.publicClaims } : {}),
    ...(optionSources.scaleClaims !== undefined ? { scaleClaims: optionSources.scaleClaims } : {}),
    ...(optionSources.claims !== undefined && optionSources.publicClaims === undefined ? { publicClaims: optionSources.claims } : {}),
  };
  const result = runAuditFromSources(root, sources, { strict });
  // Merge any pre-load missing-file claims.
  for (const claim of st.result.failedClaims) {
    if (!result.failedClaims.some((entry) => entry.id === claim.id)) result.failedClaims.push(claim);
  }
  for (const err of st.result.errors) {
    if (!result.errors.includes(err)) result.errors.push(err);
  }
  result.checkedClaims += st.result.checkedClaims;
  result.passedClaims += st.result.passedClaims;
  result.reasons = [...new Set(result.errors)];
  result.ok = result.errors.length === 0 && result.failedClaims.length === 0 && result.receiptsConsistent && result.openapi.passed && result.manifest.passed && result.policy.passed;
  result.passed = result.ok;
  return result;
}

export function auditPublicClaims(
  sources: P110PublicClaimSources,
  options: P110PublicClaimsOptions = {},
): P110PublicClaimsResult {
  return runAuditFromSources(".", sources, options);
}

export function formatPublicClaimsReport(result: P110PublicClaimsResult): string {
  const lines: string[] = [];
  lines.push(`${result.ok ? "PASS" : "FAIL"} public-claims audit (${result.schema}, strict=${String(result.strict)})`);
  lines.push(`checked=${result.checkedClaims} passed=${result.passedClaims} failed=${result.failedClaims.length} receipts=${result.receipts.length}`);
  lines.push(`openapi=${result.openapi.passed ? "PASS" : "FAIL"} manifest=${result.manifest.passed ? "PASS" : "FAIL"} receiptsConsistent=${String(result.receiptsConsistent)}`);
  for (const claim of result.failedClaims) {
    lines.push(`FAIL ${claim.errorCode ?? "score_mismatch"} ${claim.docPath}${claim.line !== undefined ? `:${claim.line}` : ""} [${claim.id}] ${claim.label} found=${claim.found} expected=${claim.expected}`);
  }
  for (const [path, digest] of Object.entries(result.evidenceDigests).sort()) {
    lines.push(`receipt ${path} sha256=${digest}`);
  }
  return `${lines.join("\n")}\n`;
}
