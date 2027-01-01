/**
 * `@mocaos/cortex-hub` — the always-on multi-tenant institutional Team Hub.
 *
 * One Web-Standard `(Request) => Response` router over one `CortexEngine`.
 * Every route is scope-checked against the caller's explicit
 * `allowedScopes` allowlist; cross-tenant reads, writes and direct-id access
 * are `403 scope_violation`. Curator actions are a separate credential class
 * (`role === "curator"`), `/metrics` is admin-only, and
 * `/v1/hub/erasure-certificate` seals crypto-shredding plus signed per-replica
 * `DeletionReceipt`s into one verifiable JSON certificate.
 *
 * Hardening layers on top of that frozen surface:
 * - `hub_api_keys` persists key metadata (hash only) so keys survive restarts.
 * - `hub_replicas` / `hub_erasure_requests` make erasure deadlines
 *   hub-authoritative: an overdue replica is `non_compliant` and its reads of
 *   the scope are `403 replica_non_compliant` until a verified receipt lands.
 * - `hub_scope_residency` enforces `hub.residency` on replica sync pulls.
 * - `GET /v1/audit/siem` streams content-free, hash-chained audit entries with
 *   a signed checkpoint.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  canonicalize,
  authoritySetting,
  effectiveAuthorityPolicy,
  parseSourceFilter,
  resolutionCapability,
  sha256Hex,
  signPayload,
  verifySignature,
  type BeliefInput,
  type BeliefKind,
  type BeliefOperation,
  type CortexEngine,
  type EvidenceInput,
  type ForgetInput,
  type ForgetResult,
  type IntegrityLevel,
  type PrincipalKeypair,
  type RecallRequest,
  type ResolutionRequest,
  type SourceFilter,
  type ScopeKind,
  type Standing,
  type WorkOrderStatus,
} from "@mocaos/cortex-core";
import { createMcpHttpHandler } from "@mocaos/cortex-mcp";
import { createInspectorHandler } from "@mocaos/cortex-inspector";
import {
  coerceSyncBundle,
  createDeletionReceipt,
  deletionReceiptId,
  verifyDeletionReceipt,
  type DeletionReceipt,
} from "@mocaos/cortex-sync";

import {
  DEFAULT_QPM,
  HubAuth,
  HubAuthError,
  RateLimiter,
  assertScopeAccess,
  requireCurator,
  requireRole,
  scopeMatches,
  type HubAuthContext,
  type HubRole,
  type JwtVerifierOptions,
  type MintKeyInput,
  type MintedKey,
} from "./auth.ts";
import {
  HubComplianceStore,
  RECEIPT_DEADLINE_HOURS_DEFAULT,
  negativeErasureReceiptId,
  verifyNegativeErasureReceipt,
  type ErasureRequestManifest,
  type ErasureReplicaStatus,
  type NegativeErasureReceipt,
  type RegisteredReplica,
} from "./compliance.ts";
import {
  HubMetrics,
  PROMETHEUS_CONTENT_TYPE,
  parsePrometheus,
} from "./metrics.ts";

type JsonObject = Record<string, unknown>;

const BELIEF_KINDS: readonly BeliefKind[] = [
  "fact",
  "entity",
  "relation",
  "procedure",
  "summary",
  "community",
];
const BELIEF_OPERATIONS: readonly BeliefOperation[] = [
  "add",
  "corroborate",
  "supersede",
  "contest",
];
const SCOPE_KINDS: readonly ScopeKind[] = ["private", "team", "org"];
const STANDINGS: readonly Standing[] = [
  "proposed",
  "corroborated",
  "accepted",
  "contested",
  "retracted",
  "superseded",
];
const INTEGRITY_LEVELS: readonly IntegrityLevel[] = [
  "trusted_human",
  "verified_internal",
  "agent_derived",
  "untrusted_external",
];
const WORK_ORDER_STATUSES: readonly WorkOrderStatus[] = [
  "open",
  "claimed",
  "done",
  "cancelled",
  "failed",
];
const REVIEWABLE_STANDINGS: readonly Standing[] = ["proposed", "corroborated", "contested"];

/**
 * MCP tools that read or write a scope's payload. A non-compliant replica is
 * refused these even when it omits `scope_id` (the tool then targets the hub's
 * default scope).
 */
const MCP_SCOPE_TOOLS: ReadonlySet<string> = new Set([
  "cortex_recall",
  "cortex_graph",
  "cortex_watch",
  "cortex_work",
  "cortex_assert",
  "cortex_record",
  "cortex_forget",
]);

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "content-type, x-api-key, authorization, x-curator-token, x-cortex-replica-id, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id",
  "access-control-expose-headers": "mcp-session-id, retry-after, x-cortex-next-seq",
  "access-control-max-age": "86400",
};
const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;
const GENESIS_HASH = "0".repeat(64);
const SIEM_DEFAULT_LIMIT = 100;
const SIEM_MAX_LIMIT = 1000;

// ---------------------------------------------------------------------------
// payload helpers
// ---------------------------------------------------------------------------

function str(payload: JsonObject, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function bool(payload: JsonObject, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
  }
  return undefined;
}

function num(payload: JsonObject, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function obj(payload: JsonObject, keys: string[]): JsonObject | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as JsonObject;
    }
  }
  return undefined;
}

function strArray(payload: JsonObject, keys: string[]): string[] {
  for (const key of keys) {
    const value = payload[key];
    if (Array.isArray(value)) {
      return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    }
  }
  return [];
}

/**
 * Every scope selector an MCP `tools/call` argument carries.
 *
 * Reads accept a singular `scope_id` **and** a plural `scope_ids` (array or
 * `"*"`); a pre-check that only looked at the singular form let a non-compliant
 * replica or a scoped key fan out through `scope_ids` / omitted scope. This
 * normalizes both forms so the hub can authorize and enforce each one.
 */
interface McpScopeArguments {
  /** Concrete scopes explicitly requested (singular and plural merged). */
  explicit: string[];
  /** `"*"` / `["*"]` was requested. */
  wildcard: boolean;
  /** Any scope selector was supplied (even an invalid one). */
  provided: boolean;
}

function mcpScopeArguments(args: JsonObject | undefined): McpScopeArguments {
  if (!args) return { explicit: [], wildcard: false, provided: false };
  const single = str(args, ["scope_id", "scopeId", "scope"]);
  const rawPlural = args["scope_ids"] ?? args["scopeIds"] ?? args["scopes"];
  const explicit: string[] = [];
  let wildcard = false;
  const add = (value: string): void => {
    if (value === "*") wildcard = true;
    else explicit.push(value);
  };
  if (single !== undefined) add(single);
  if (typeof rawPlural === "string") add(rawPlural);
  else if (Array.isArray(rawPlural)) {
    for (const entry of rawPlural) {
      if (typeof entry === "string") add(entry);
    }
  }
  return {
    explicit: [...new Set(explicit)],
    wildcard,
    provided: single !== undefined || rawPlural !== undefined,
  };
}

/**
 * Parsed `cortex://` resource target (MCP `resources/read` / subscribe).
 *
 * Only the advertised URIs are recognised; anything else is a payload URI the
 * hub refuses to guess about. Every path segment is percent-decoded and then
 * validated, so `%2F`, `.`/`..` or an encoded separator can never create a
 * traversal or a scope the caller did not explicitly name.
 */
type CortexResourceTarget =
  | { kind: "static"; uri: string }
  | { kind: "audit" }
  | { kind: "scope"; scopeId: string; rest: string }
  | { kind: "belief"; beliefId: string };

function decodeCortexSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new HubAuthError(
      403,
      "resource_uri_invalid",
      "cortex resource uri has malformed percent-encoding",
    );
  }
  if (
    decoded.length === 0 ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\")
  ) {
    throw new HubAuthError(
      403,
      "resource_uri_invalid",
      "cortex resource uri contains an invalid path segment",
      { segment },
    );
  }
  return decoded;
}

function parseCortexResourceUri(raw: string): CortexResourceTarget {
  if (!raw.startsWith("cortex://")) {
    throw new HubAuthError(403, "resource_uri_unknown", `unknown resource uri ${raw}`, { uri: raw });
  }
  const path = raw.slice("cortex://".length);
  if (path.includes("?") || path.includes("#")) {
    throw new HubAuthError(403, "resource_uri_invalid", "cortex resource uri must not carry a query or fragment", {
      uri: raw,
    });
  }
  const segments = path.split("/").map(decodeCortexSegment);
  if (segments.length === 1) {
    const name = segments[0] as string;
    if (name === "scopes" || name === "stats") return { kind: "static", uri: raw };
    throw new HubAuthError(403, "resource_uri_unknown", `unknown resource uri ${raw}`, { uri: raw });
  }
  if (segments.length === 2 && segments[0] === "audit" && segments[1] === "verify") {
    return { kind: "audit" };
  }
  if (segments[0] === "belief" && segments.length === 3 && segments[2] === "why") {
    return { kind: "belief", beliefId: segments[1] as string };
  }
  if (segments[0] === "scope" && segments.length >= 3) {
    const scopeId = segments[1] as string;
    const rest = segments.slice(2);
    if (rest.length === 1 && (rest[0] === "graph" || rest[0] === "communities" || rest[0] === "contested")) {
      return { kind: "scope", scopeId, rest: rest[0] as string };
    }
    if (rest.length === 2 && (rest[0] === "belief" || rest[0] === "evidence")) {
      return { kind: "scope", scopeId, rest: `${rest[0] as string}/${rest[1] as string}` };
    }
  }
  throw new HubAuthError(403, "resource_uri_unknown", `unknown resource uri ${raw}`, { uri: raw });
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined) return undefined;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new CortexError("invalid_request", `${field} must be one of ${allowed.join(", ")}`);
}

function bodyLimit(options: TeamHubOptions): number {
  return options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
}

async function readJson(request: Request, limit: number): Promise<JsonObject> {
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > limit) {
    throw new CortexError("payload_too_large", `body exceeds ${limit} bytes`);
  }
  if (text.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CortexError("invalid_json", "request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CortexError("invalid_json", "request body must be a JSON object");
  }
  return parsed as JsonObject;
}

function firstString(payload: JsonObject, keys: string[]): string | undefined {
  return str(payload, keys);
}

function timestamp(payload: JsonObject, keys: string[]): number | undefined {
  const value = num(payload, keys);
  return value !== undefined ? Math.trunc(value) : undefined;
}

// ---------------------------------------------------------------------------
// option and result types
// ---------------------------------------------------------------------------

export interface TeamHubRequestInfo {
  method: string;
  path: string;
  route: string;
  status: number;
  elapsedMs: number;
  principalId?: string;
  role?: HubRole;
  keyId?: string;
}

export interface TeamHubOptions {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  /** Off-agent human/curator principal used to sign `POST /v1/approve`. */
  curatorSigner?: PrincipalKeypair;
  /** Bootstrap admin secret (e.g. from `CORTEX_HUB_ADMIN_KEY`). */
  adminKey?: string;
  /** Additional keys to mint at start-up. */
  bootstrapKeys?: MintKeyInput[];
  /** Optional OIDC/JWT verification configuration. */
  jwt?: JwtVerifierOptions;
  /** Scope used when an allowed key presents no scope. */
  defaultScopeId?: string;
  /** Stable replica id stamped into hub-issued deletion receipts. */
  replicaId?: string;
  /** Optional directory for persisted, verified deletion receipts. */
  receiptStoreDir?: string;
  maxBodyBytes?: number;
  now?: () => number;
  metrics?: HubMetrics;
  onRequest?: (info: TeamHubRequestInfo) => void;
}

export interface TeamHub {
  readonly engine: CortexEngine;
  readonly signer: PrincipalKeypair;
  readonly auth: HubAuth;
  readonly metrics: HubMetrics;
  readonly rateLimiter: RateLimiter;
  handle(request: Request): Promise<Response>;
  listen(port?: number, host?: string): Promise<{ url: string; host: string; port: number }>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// erasure certificate
// ---------------------------------------------------------------------------

export interface ErasureManifestEntry {
  replicaId: string;
  receiptId: string;
  signedBy: string;
  verified: boolean;
  tombstoneId: string;
  valueHash: string;
  /** `negative` receipts explicitly state `targets: []`, `reason: "never_held"`. */
  kind?: "positive" | "negative";
  reason?: string;
}

export interface ErasureReplicaSummaryEntry {
  replicaId: string;
  region: string;
  status: "verified" | "pending" | "non_compliant";
  deadlineAt: number;
  receiptKind?: "positive" | "negative";
}

export interface ErasureCertificateBody {
  version: "cortex/erasure-certificate@1";
  certificateId: string;
  issuedAt: string;
  scopeId: string;
  subject: string;
  requestId?: string;
  target: {
    evidenceId?: string;
    beliefId?: string;
    value?: string;
    tombstoneIds: string[];
    valueHashes: string[];
  };
  cryptoShredded: boolean;
  erasure: ForgetResult;
  hubReceipt: DeletionReceipt;
  replicaReceipts: DeletionReceipt[];
  manifest: ErasureManifestEntry[];
  audit: {
    valid: boolean;
    headHash: string;
    auditEntries: number;
    checkedAt: string;
  };
  replicas: {
    registered: number;
    verified: number;
    nonCompliant: string[];
    /** Replicas that have not answered yet (deadline still open). */
    pending?: string[];
    /** Replicas that answered with a verified negative `never_held` receipt. */
    neverHeld?: string[];
    /** Full per-replica compliance status behind the counts above. */
    statuses?: ErasureReplicaSummaryEntry[];
    /** Hub-authoritative deadline for every registered replica holding the scope. */
    receiptDeadlineHours?: number;
    deadlineAt?: number;
  };
}

export interface ErasureCertificate extends ErasureCertificateBody {
  signature: string;
}

export interface ErasureVerification {
  valid: boolean;
  certificateId: string;
  failures: string[];
  hubSignatureValid: boolean;
  receiptsVerified: number;
}

/** Verify a certificate offline with public keys only. */
export function verifyErasureCertificate(
  certificate: ErasureCertificate,
  hubPublicKeyPem: string,
  replicaPublicKeys: Record<string, string> = {},
): ErasureVerification {
  const failures: string[] = [];
  const { signature, ...body } = certificate;
  const hubSignatureValid = verifySignature(canonicalize(body), signature, hubPublicKeyPem);
  if (!hubSignatureValid) failures.push("hub certificate signature is invalid");

  const draft = { ...body } as Partial<ErasureCertificateBody>;
  const claimedId = draft.certificateId;
  delete draft.certificateId;
  const expectedId = sha256Hex(canonicalize(draft));
  if (claimedId !== expectedId) failures.push("certificateId is not the content address of its body");

  let receiptsVerified = 0;
  for (const receipt of certificate.replicaReceipts) {
    const pem = replicaPublicKeys[receipt.signedBy];
    if (!pem) {
      failures.push(`no public key for replica signer ${receipt.signedBy}`);
      continue;
    }
    if (deletionReceiptId(receipt) !== receipt.receiptId) {
      failures.push(`receipt ${receipt.receiptId} id is not its content address`);
      continue;
    }
    if (!verifyDeletionReceipt(receipt, pem)) {
      failures.push(`receipt ${receipt.receiptId} signature is invalid`);
      continue;
    }
    receiptsVerified += 1;
  }
  if (!verifyDeletionReceipt(certificate.hubReceipt, hubPublicKeyPem)) {
    failures.push("hub receipt signature is invalid");
  }
  if (!certificate.audit.valid) failures.push("audit chain did not verify at seal time");

  return {
    valid: failures.length === 0,
    certificateId: certificate.certificateId,
    failures,
    hubSignatureValid,
    receiptsVerified,
  };
}

// ---------------------------------------------------------------------------
// receipt store
// ---------------------------------------------------------------------------

class ReceiptStore {
  private readonly receipts = new Map<string, DeletionReceipt>();
  private readonly dir?: string;

  constructor(dir?: string) {
    if (dir) this.dir = dir;
    if (this.dir && existsSync(this.dir)) {
      for (const entry of readdirSync(this.dir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        try {
          const receipt = JSON.parse(readFileSync(join(entry.parentPath, entry.name), "utf8")) as DeletionReceipt;
          if (typeof receipt?.receiptId === "string") this.receipts.set(receipt.receiptId, receipt);
        } catch {
          // A corrupt receipt is skipped; it never blocks start-up.
        }
      }
    }
  }

  add(receipt: DeletionReceipt): void {
    this.receipts.set(receipt.receiptId, receipt);
    if (this.dir) {
      const scopeDir = join(this.dir, receipt.scopeId.replace(/[^A-Za-z0-9._-]/gu, "_"));
      mkdirSync(scopeDir, { recursive: true });
      writeFileSync(
        join(scopeDir, `${receipt.receiptId.replace(/[^A-Za-z0-9._-]/gu, "_")}.json`),
        `${JSON.stringify(receipt, null, 2)}\n`,
        "utf8",
      );
    }
  }

  list(scopeId: string): DeletionReceipt[] {
    return [...this.receipts.values()]
      .filter((receipt) => receipt.scopeId === scopeId)
      .sort(
        (left, right) =>
          left.seq - right.seq ||
          left.appliedAt - right.appliedAt ||
          (left.receiptId < right.receiptId ? -1 : left.receiptId > right.receiptId ? 1 : 0),
      );
  }

  get size(): number {
    return this.receipts.size;
  }
}

// ---------------------------------------------------------------------------
// router
// ---------------------------------------------------------------------------

function corsHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...CORS_HEADERS, "x-content-type-options": "nosniff", ...extra };
}

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    }),
  });
}

function methodNotAllowed(path: string, method: string): Response {
  return json({ success: false, code: "method_not_allowed", error: `${method} not allowed on ${path}` }, 405);
}

function statusForCode(code: string): number {
  if (code.endsWith("not_found")) return 404;
  if (
    code === "scope_violation" ||
    code === "scope_mismatch" ||
    code === "scope_forbidden"
  ) {
    return 403;
  }
  if (code === "payload_too_large") return 413;
  return 400;
}

function failure(error: unknown): Response {
  if (error instanceof HubAuthError) {
    const retryAfter = error.details?.["retryAfterSeconds"];
    return json(
      {
        success: false,
        error: error.message,
        code: error.code,
        ...(error.details ? { details: error.details } : {}),
      },
      error.status,
      error.status === 429 && typeof retryAfter === "number"
        ? { "retry-after": String(retryAfter) }
        : {},
    );
  }
  if (error instanceof CortexError) {
    const status = statusForCode(error.code);
    return json(
      {
        success: false,
        error: error.message.replace(`${error.code}: `, ""),
        code: error.code,
        ...(error.details ? { details: error.details } : {}),
      },
      status,
    );
  }
  return json(
    {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      code: "internal_error",
    },
    500,
  );
}

function routeTemplate(method: string, path: string): string {
  if (path.startsWith("/v1/admin/keys/")) return "/v1/admin/keys/:keyId";
  return path;
}

function epochValue(payload: JsonObject, keys: string[]): number | undefined {
  const raw = firstString(payload, keys);
  if (raw !== undefined) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) return Math.trunc(numeric);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  const value = payload[keys[0] ?? ""] ?? payload[keys[1] ?? ""] ?? payload[keys[2] ?? ""];
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim().length > 0) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return Math.trunc(numeric);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeHubResolution(raw: unknown): ResolutionRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new CortexError("invalid_request", "resolution must be a JSON object");
  }
  const source = raw as JsonObject;
  const subject = str(source, ["subject"]);
  const setting = str(source, ["setting"]);
  if (!subject || !setting) {
    throw new CortexError("invalid_request", "resolution requires subject and setting");
  }
  const request: ResolutionRequest = { subject, setting };
  if (source["options"] !== undefined && source["options"] !== null) {
    if (typeof source["options"] !== "object" || Array.isArray(source["options"])) {
      throw new CortexError("invalid_request", "resolution.options must be a JSON object");
    }
    request.options = source["options"] as ResolutionRequest["options"];
  }
  if (source["ablation"] !== undefined && source["ablation"] !== null) {
    request.ablation = source["ablation"] as ResolutionRequest["ablation"];
  }
  const deadlineAt = epochValue(source, ["deadlineAt", "deadline_at"]);
  if (deadlineAt !== undefined) request.deadlineAt = deadlineAt;
  const projectId = str(source, ["projectId", "project_id"]);
  if (projectId !== undefined) request.projectId = projectId;
  const ambiguousSubject = bool(source, ["ambiguousSubject", "ambiguous_subject"]);
  if (ambiguousSubject !== undefined) request.ambiguousSubject = ambiguousSubject;
  if (source["aliases"] !== undefined && source["aliases"] !== null) {
    if (typeof source["aliases"] !== "object" || Array.isArray(source["aliases"])) {
      throw new CortexError("invalid_request", "resolution.aliases must be a JSON object");
    }
    request.aliases = source["aliases"] as Record<string, string>;
  }
  return request;
}

function hubAuthorizedResolutionScopes(
  engine: CortexEngine,
  setting: string,
  asOfRecorded: number,
  allowedScopes: readonly string[],
): Set<string> {
  const scopes = engine
    .listScopes()
    .filter((scope) => scopeMatches(allowedScopes, scope.id));
  const policies = scopes.flatMap((scope) => scope.resolutionPolicies ?? []);
  const effective = effectiveAuthorityPolicy(policies, asOfRecorded);
  if (!effective) return new Set();
  const settingPolicy = authoritySetting(effective, setting);
  if (!settingPolicy) return new Set();
  return new Set([
    ...settingPolicy.defaultSourceScopes,
    ...settingPolicy.registerSourceScopes,
    ...settingPolicy.decisionScopes,
  ]);
}

function hubEmptyResolutionBody(
  engine: CortexEngine,
  resolution: ResolutionRequest,
  asOfValid: number,
  asOfRecorded: number,
  allowedScopes?: readonly string[],
): JsonObject {
  const scopes = allowedScopes
    ? engine.listScopes().filter((scope) => scopeMatches(allowedScopes, scope.id))
    : engine.listScopes();
  const policies = scopes.flatMap((scope) => scope.resolutionPolicies ?? []);
  const effective = effectiveAuthorityPolicy(policies, asOfRecorded);
  return {
    success: true,
    scope: "*",
    status: "nothing_known",
    items: [],
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    abstentionReason: "resolution_missing_support",
    resolution: {
      schema: "cortex/resolution@1",
      state: "unknown",
      reason: "missing_support",
      asOfValid,
      asOfRecorded,
      policyRevision: effective?.revision ?? "unavailable",
      basis: [],
      alternatives: [],
      missing: ["decision"],
      instruction: false,
    },
    resolutionSubject: resolution.subject,
    scopesQueried: [],
  };
}

function hubResolutionScopes(
  payload: JsonObject,
  auth: HubAuthContext,
  engine: CortexEngine,
  setting: string,
  asOfRecorded: number,
): {
  scopeId?: string;
  scopeIds?: string[];
  responseScope: string;
  wildcard: boolean;
} {
  const singular = str(payload, ["scope", "scopeId", "scope_id"]);
  const pluralPresent = ["scopes", "scopeIds", "scope_ids"].some((key) =>
    Object.prototype.hasOwnProperty.call(payload, key) &&
    payload[key] !== undefined &&
    payload[key] !== null,
  );
  if (singular !== undefined && pluralPresent) {
    throw new CortexError(
      "invalid_request",
      "scope cannot be combined with scopes/scopeIds on a read request",
    );
  }
  let pluralList: string[] | undefined;
  let wildcard = false;
  if (pluralPresent) {
    const raw = payload["scopes"] ?? payload["scopeIds"] ?? payload["scope_ids"];
    if (typeof raw === "string") {
      if (raw.trim() === "*") wildcard = true;
      else {
        pluralList = raw
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        if (pluralList.length === 0) {
          throw new CortexError("invalid_request", "scopes must not be empty");
        }
        if (pluralList.includes("*")) {
          if (pluralList.length > 1) {
            throw new CortexError("invalid_request", "cannot mix wildcard '*' with concrete scopes");
          }
          wildcard = true;
          pluralList = undefined;
        }
      }
    } else if (Array.isArray(raw)) {
      if (raw.length === 0) throw new CortexError("invalid_request", "scopes must not be an empty array");
      const entries = raw.map((entry) => String(entry).trim());
      if (entries.some((entry) => entry.length === 0)) {
        throw new CortexError("invalid_request", "scopes entries must be non-empty strings");
      }
      const wildcards = entries.filter((entry) => entry === "*");
      if (wildcards.length > 0) {
        if (entries.length > 1) {
          throw new CortexError("invalid_request", 'a wildcard scopes array must be exactly ["*"]');
        }
        wildcard = true;
      } else {
        pluralList = entries;
      }
    } else {
      throw new CortexError("invalid_request", 'scopes must be an array of strings or "*"');
    }
  }
  if (singular !== undefined) {
    const trimmed = singular.trim();
    if (trimmed.length === 0) throw new CortexError("invalid_request", "scope must be a non-empty string");
    if (trimmed === "*") wildcard = true;
  }
  if (wildcard || (singular === undefined && pluralList === undefined)) {
    const authorized = hubAuthorizedResolutionScopes(
      engine,
      setting,
      asOfRecorded,
      auth.allowedScopes,
    );
    const clipped = engine
      .listScopes()
      .map((scope) => scope.id)
      .filter((id) => scopeMatches(auth.allowedScopes, id))
      .filter((id) => authorized === undefined || authorized.has(id));
    return {
      scopeIds: clipped,
      responseScope: clipped.length === 1 ? (clipped[0] as string) : "*",
      wildcard: true,
    };
  }
  if (pluralList !== undefined) {
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const id of pluralList) {
      if (!scopeMatches(auth.allowedScopes, id)) {
        throw new HubAuthError(403, "scope_forbidden", "scope is forbidden");
      }
      if (!seen.has(id)) {
        seen.add(id);
        deduped.push(id);
      }
    }
    return {
      scopeIds: deduped,
      responseScope: deduped.length === 1 ? (deduped[0] as string) : "*",
      wildcard: true,
    };
  }
  const explicit = (singular as string).trim();
  if (!scopeMatches(auth.allowedScopes, explicit)) {
    throw new HubAuthError(403, "scope_forbidden", "scope is forbidden");
  }
  return { scopeId: explicit, responseScope: explicit, wildcard: false };
}

function scopeFrom(
  payload: JsonObject,
  auth: HubAuthContext,
  options: TeamHubOptions,
  fallback?: string,
): string {
  const requested =
    firstString(payload, ["scope", "scopeId", "scope_id"]) ??
    fallback ??
    auth.allowedScopes.find((scope) => !scope.endsWith("*")) ??
    options.defaultScopeId ??
    DEFAULT_PRIVATE_SCOPE_ID;
  assertScopeAccess(auth, requested);
  return requested;
}

function reviewableBeliefs(engine: CortexEngine, scopeIds: string[]): JsonObject[] {
  const out: JsonObject[] = [];
  for (const scopeId of scopeIds) {
    for (const belief of engine.listBeliefs(scopeId)) {
      if (!REVIEWABLE_STANDINGS.includes(belief.standing)) continue;
      out.push({
        id: belief.id,
        beliefId: belief.id,
        scope: belief.scopeId,
        scopeId: belief.scopeId,
        kind: belief.kind,
        claimKey: belief.claimKey,
        content: belief.content,
        standing: belief.standing,
        integrity: belief.integrity,
        authorPrincipalId: belief.authorPrincipalId,
        payloadHash: belief.payloadHash,
        recordedAt: belief.recordedAt,
        seq: belief.seq,
        citations: [],
      });
    }
  }
  return out;
}

/** Build the Team Hub router and (optionally) start a Bun daemon. */
export function createTeamHub(options: TeamHubOptions): TeamHub {
  const engine = options.engine;
  const signer = options.signer;
  const now = options.now ?? (() => Date.now());
  const metrics = options.metrics ?? new HubMetrics();
  const auth = new HubAuth({
    ...(options.jwt ? { jwt: options.jwt } : {}),
    now,
    // Durable key metadata lives in the hub's own additive `hub_api_keys`
    // table inside `engine.db`; core tables and `user_version` are untouched.
    db: engine.db,
  });
  const compliance = new HubComplianceStore(engine.db, now);
  const receipts = new ReceiptStore(options.receiptStoreDir);
  const limit = bodyLimit(options);
  const replicaId = options.replicaId ?? signer.machineId ?? `hub_${signer.principalId}`;

  if (!engine.getPrincipal(signer.principalId)) engine.registerPrincipal(signer);
  if (options.curatorSigner && !engine.getPrincipal(options.curatorSigner.principalId)) {
    engine.registerPrincipal(options.curatorSigner);
  }

  if (options.adminKey) {
    auth.mintKey(
      {
        name: "bootstrap-admin",
        role: "admin",
        allowedScopes: ["*"],
        qpm: DEFAULT_QPM,
        principalId: signer.principalId,
        kind: "human",
      },
      "bootstrap",
      options.adminKey,
    );
  }
  for (const key of options.bootstrapKeys ?? []) auth.mintKey(key, "bootstrap");

  /**
   * MCP handlers are created per *authorized scope set*, not once globally:
   * the MCP layer compares exact scope ids, so wildcard patterns must be
   * resolved against the engine's inventory and every caller must be clipped
   * to its own allowlist. Cached per scope set so subscription state survives
   * across requests for the same credential class.
   */
  type McpHttpHandler = (request: Request) => Promise<Response>;
  const mcpHandlers = new Map<string, McpHttpHandler>();
  function mcpHandlerFor(allowedScopes: readonly string[]): McpHttpHandler {
    const cacheKey = JSON.stringify([...allowedScopes].sort());
    const cached = mcpHandlers.get(cacheKey);
    if (cached) return cached;
    const handler = createMcpHttpHandler(engine, signer, {
      ...(options.defaultScopeId ? { defaultScopeId: options.defaultScopeId } : {}),
      allowedScopes: [...allowedScopes],
    });
    mcpHandlers.set(cacheKey, handler);
    return handler;
  }
  const inspector = createInspectorHandler({
    ...(options.defaultScopeId ? { defaultScope: options.defaultScopeId } : {}),
  });

  function requireWrite(authCtx: HubAuthContext): void {
    requireRole(authCtx, "writer");
  }

  function failClosedScope(): HubAuthError {
    return new HubAuthError(403, "scope_violation", "scope is forbidden");
  }

  function callerHasWildcard(authCtx: HubAuthContext): boolean {
    return authCtx.allowedScopes.includes("*");
  }

  function replicaVisibleTo(authCtx: HubAuthContext, replica: RegisteredReplica): boolean {
    if (callerHasWildcard(authCtx)) return true;
    if (replica.scopeIds.includes("*")) return false;
    return (
      replica.scopeIds.length > 0 &&
      replica.scopeIds.every((scopeId) => scopeMatches(authCtx.allowedScopes, scopeId))
    );
  }

  function keyVisibleTo(authCtx: HubAuthContext | undefined, record: { allowedScopes: string[] }): boolean {
    if (!authCtx) return false;
    if (callerHasWildcard(authCtx)) return true;
    return (
      record.allowedScopes.length > 0 &&
      record.allowedScopes.every(
        (scopeId) => !scopeId.includes("*") && scopeMatches(authCtx.allowedScopes, scopeId),
      )
    );
  }

  function hubAudit(
    authCtx: HubAuthContext | undefined,
    scopeId: string,
    entryType: string,
    targetId: string | undefined,
    extra: Record<string, unknown> = {},
  ): void {
    if (!authCtx) return;
    try {
      const metadata: Record<string, unknown> = {
        actorPrincipalId: authCtx.principalId,
        credentialSource: authCtx.source,
        role: authCtx.role,
        principalKind: authCtx.kind,
        ...(authCtx.keyId ? { keyId: authCtx.keyId } : {}),
        ...(authCtx.ownerPrincipalId
          ? { ownerPrincipalId: authCtx.ownerPrincipalId }
          : {}),
        ...(authCtx.replicaId ? { replicaId: authCtx.replicaId } : {}),
        ...extra,
      };
      const payloadHash = sha256Hex(
        canonicalize({
          entryType,
          scopeId,
          targetId: targetId ?? null,
          metadata,
        }),
      );
      engine.writeGateway.appendAudit(signer, {
        scopeId,
        entryType: entryType as never,
        ...(targetId ? { targetId } : {}),
        payloadHash,
        metadata,
      });
    } catch {
      // Attribution audit is additive; never mask the committed operation.
    }
  }

  function scopeOfDirect(
    authCtx: HubAuthContext,
    scopeId: string | undefined,
    _label: string,
  ): string {
    if (!scopeId || !scopeMatches(authCtx.allowedScopes, scopeId)) {
      throw failClosedScope();
    }
    return scopeId;
  }

  function workOrderScope(workOrderId: string): string | undefined {
    return engine.db
      .prepare("SELECT scope_id FROM work_orders WHERE id = ?")
      .get<{ scope_id: string }>(workOrderId)?.scope_id;
  }

  function watchScope(watchId: string): string | undefined {
    return engine.db
      .prepare("SELECT scope_id FROM watches WHERE id = ?")
      .get<{ scope_id: string }>(watchId)?.scope_id;
  }

  /**
   * By-id MCP tool targets. `cortex_work get/claim/release/submit` resolves the
   * order by id and ignores `scope_id`, so a caller could pair a foreign id with
   * a decoy `scope_id` inside its allowlist. Every id that has a resolvable
   * owner scope is returned so the pre-check can authorize and enforce the
   * **real** scope (and reject a conflicting decoy).
   */
  function mcpByIdTargets(
    name: string | undefined,
    args: JsonObject | undefined,
  ): Array<{ field: string; id: string; scopeId: string }> {
    if (!name || !args) return [];
    const targets: Array<{ field: string; id: string; scopeId: string }> = [];
    const push = (field: string, id: string, scopeId: string | undefined): void => {
      if (id.length > 0 && scopeId) targets.push({ field, id, scopeId });
    };
    if (name === "cortex_work") {
      const id = str(args, ["id", "work_order_id", "workOrderId"]);
      if (id) push("work_order_id", id, workOrderScope(id));
    }
    if (name === "cortex_graph" || name === "cortex_forget") {
      const beliefId = str(args, ["belief_id", "beliefId"]);
      if (beliefId) push("belief_id", beliefId, engine.getBelief(beliefId)?.scopeId);
      const evidenceId = str(args, ["evidence_id", "evidenceId"]);
      if (evidenceId) push("evidence_id", evidenceId, engine.getEvidence(evidenceId)?.scopeId);
    }
    if (name === "cortex_watch") {
      const id = str(args, ["watch_id", "watchId", "id"]);
      if (id) push("watch_id", id, watchScope(id));
    }
    return targets;
  }

  /**
   * `hub.erasure_receipt` for the MCP resource surface: a `resources/read` (or
   * subscribe) URI names a scope or belief directly, so it must be authorized
   * and replica-enforced exactly like `tools/call`. Unknown payload URIs fail
   * closed; the advertised non-payload statics stay readable and the audit view
   * requires an auditor/curator/admin credential.
   */
  function enforceMcpResourceAccess(
    authCtx: HubAuthContext,
    callerReplica: RegisteredReplica | undefined,
    uri: string,
    authorizedScopeIds: readonly string[],
  ): void {
    const target = parseCortexResourceUri(uri);
    if (target.kind === "static") return;
    if (target.kind === "audit") {
      requireAuditReader(authCtx);
      return;
    }
    if (target.kind === "scope") {
      assertScopeAccess(authCtx, target.scopeId);
      enforceReplicaAccess(callerReplica, target.scopeId);
      return;
    }
    const belief = engine.getBelief(target.beliefId);
    if (!belief || !scopeMatches(authCtx.allowedScopes, belief.scopeId)) {
      throw failClosedScope();
    }
    assertScopeAccess(authCtx, belief.scopeId);
    enforceReplicaAccess(callerReplica, belief.scopeId);
  }

  /** `curator` or `admin` — the hub-governance credential class. */
  function requireCuratorOrAdmin(authCtx: HubAuthContext, action: string): void {
    if (authCtx.role !== "curator" && authCtx.role !== "admin") {
      throw new HubAuthError(403, "curator_required", `${action} requires a curator or admin role`);
    }
  }

  /** Hashes/receipts/audit only: auditor, curator and admin. */
  function requireAuditReader(authCtx: HubAuthContext): void {
    if (
      authCtx.role !== "auditor" &&
      authCtx.role !== "curator" &&
      authCtx.role !== "admin"
    ) {
      throw new HubAuthError(
        403,
        "siem_required",
        "SIEM export requires the auditor, curator or admin role",
        { required: "auditor", actual: authCtx.role },
      );
    }
  }

  /** Receipt/manifest reads: readers plus auditors (never writers-only). */
  function requireReceiptReader(authCtx: HubAuthContext): void {
    if (authCtx.role === "auditor") return;
    requireRole(authCtx, "reader");
  }

  /**
   * Receipt provenance: a receipt for a registered replica may only be signed
   * by that replica's registered principal. Otherwise any other registered
   * principal could sign a receipt "on behalf of" a replica it does not own.
   * Unregistered replicas return `undefined` (certificate evidence only).
   */
  function assertReceiptProvenance(
    replicaId: string,
    signedBy: string,
  ): RegisteredReplica | undefined {
    const registered = compliance.getReplica(replicaId);
    if (registered && registered.principalId !== signedBy) {
      throw new HubAuthError(
        403,
        "sync.receipt_principal_mismatch",
        `receipt for replica ${replicaId} must be signed by ${registered.principalId}, not ${signedBy}`,
        { replicaId, signedBy, expectedSigner: registered.principalId },
      );
    }
    return registered;
  }

  /**
   * Resolve which registered replica a request is attributed to.
   *
   * A replica bound at key-mint time is **authoritative**: an explicit
   * `X-Cortex-Replica-Id` may never override it. A conflicting header is
   * `403 replica_mismatch`, and a bound replica that is not registered fails
   * closed (`403 replica_unknown`) rather than silently skipping enforcement.
   * An unbound key may name a registered replica via the header.
   */
  function replicaFor(request: Request, authCtx: HubAuthContext): RegisteredReplica | undefined {
    const header = request.headers.get("x-cortex-replica-id")?.trim();
    const claimedHeader = header && header.length > 0 ? header : undefined;
    if (authCtx.replicaId) {
      if (claimedHeader && claimedHeader !== authCtx.replicaId) {
        throw new HubAuthError(
          403,
          "replica_mismatch",
          `X-Cortex-Replica-Id ${claimedHeader} conflicts with the key-bound replica ${authCtx.replicaId}`,
          { boundReplicaId: authCtx.replicaId, headerReplicaId: claimedHeader },
        );
      }
      const registered = compliance.getReplica(authCtx.replicaId);
      if (!registered) {
        throw new HubAuthError(
          403,
          "replica_unknown",
          `key is bound to replica ${authCtx.replicaId}, which is not registered`,
          { replicaId: authCtx.replicaId },
        );
      }
      return registered;
    }
    if (!claimedHeader) return undefined;
    const registered = compliance.getReplica(claimedHeader);
    if (!registered) {
      throw new HubAuthError(403, "replica_unknown", `replica ${claimedHeader} is not registered`, {
        replicaId: claimedHeader,
      });
    }
    return registered;
  }

  /**
   * `hub.erasure_receipt` + `hub.residency` data-plane enforcement. A
   * non-compliant replica is refused the scope; a replica outside the scope's
   * declared residency is refused a sync pull.
   */
  function enforceReplicaAccess(
    replica: RegisteredReplica | undefined,
    scopeId: string,
    options: { residency?: boolean } = {},
  ): void {
    if (!replica) return;
    const violation = compliance.erasureViolation(replica.replicaId, scopeId);
    if (violation) {
      throw new HubAuthError(
        403,
        "replica_non_compliant",
        `replica ${replica.replicaId} is non_compliant on scope ${scopeId}`,
        {
          replicaId: replica.replicaId,
          scopeId,
          requestId: violation.requestId,
          deadlineAt: violation.deadlineAt,
        },
      );
    }
    if (options.residency && compliance.residencyViolation(replica, scopeId)) {
      throw new HubAuthError(
        403,
        "residency_violation",
        `scope ${scopeId} does not allow replica region ${replica.region}`,
        {
          replicaId: replica.replicaId,
          scopeId,
          region: replica.region,
          allowedRegions: compliance.residencyFor(scopeId) ?? [],
        },
      );
    }
  }

  function verifyReplicaReceipt(
    raw: unknown,
    scopeId: string,
    tombstoneIds: Set<string>,
  ): { receipt: DeletionReceipt; entry: ErasureManifestEntry } {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new CortexError("erasure.invalid_receipt", "replica receipt must be a JSON object");
    }
    const source = raw as JsonObject;
    const receipt = source as unknown as DeletionReceipt;
    for (const field of [
      "receiptId",
      "tombstoneId",
      "scopeId",
      "valueHash",
      "replicaId",
      "transport",
      "signedBy",
      "signature",
    ] as const) {
      if (typeof (receipt as unknown as Record<string, unknown>)[field] !== "string") {
        throw new CortexError("erasure.invalid_receipt", `receipt.${field} is required`);
      }
    }
    const normalized: DeletionReceipt = {
      receiptId: receipt.receiptId,
      tombstoneId: receipt.tombstoneId,
      scopeId: receipt.scopeId,
      valueHash: receipt.valueHash,
      replicaId: receipt.replicaId,
      transport: receipt.transport,
      seq: typeof receipt.seq === "number" ? receipt.seq : 0,
      appliedAt: typeof receipt.appliedAt === "number" ? receipt.appliedAt : now(),
      signedBy: receipt.signedBy,
      signature: receipt.signature,
    };
    if (normalized.scopeId !== scopeId) {
      throw new CortexError("erasure.invalid_receipt", "receipt belongs to another scope");
    }
    if (!tombstoneIds.has(normalized.tombstoneId)) {
      throw new CortexError("erasure.invalid_receipt", "receipt names a foreign tombstone");
    }
    if (deletionReceiptId(normalized) !== normalized.receiptId) {
      throw new CortexError("erasure.invalid_receipt", "receiptId is not its content address");
    }
    const principal = engine.getPrincipal(normalized.signedBy);
    if (!principal) {
      throw new CortexError("erasure.invalid_receipt", `unknown replica signer ${normalized.signedBy}`);
    }
    if (!verifyDeletionReceipt(normalized, principal.publicKeyPem)) {
      throw new CortexError("erasure.invalid_receipt", `receipt signature invalid for ${normalized.signedBy}`);
    }
    const registeredReplica = assertReceiptProvenance(normalized.replicaId, normalized.signedBy);
    if (
      registeredReplica &&
      !registeredReplica.scopeIds.includes("*") &&
      !registeredReplica.scopeIds.includes(scopeId)
    ) {
      throw new CortexError(
        "erasure.invalid_receipt",
        "receipt replica is not registered for this scope",
      );
    }
    return {
      receipt: normalized,
      entry: {
        replicaId: normalized.replicaId,
        receiptId: normalized.receiptId,
        signedBy: normalized.signedBy,
        verified: true,
        tombstoneId: normalized.tombstoneId,
        valueHash: normalized.valueHash,
        kind: "positive",
      },
    };
  }

  /**
   * Verify an explicit negative receipt (`targets: []`, `reason: "never_held"`).
   * Silence is never a receipt, so the document must carry a real content
   * address and a real Ed25519 signature from a registered principal.
   */
  function verifyNegativeReceipt(
    raw: unknown,
    scopeId: string,
    tombstoneIds: Set<string>,
    valueHashes: Map<string, string>,
  ): { receipt: NegativeErasureReceipt; entry: ErasureManifestEntry } {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new CortexError("erasure.invalid_receipt", "negative receipt must be a JSON object");
    }
    const source = raw as JsonObject;
    if (source["reason"] !== "never_held") {
      throw new CortexError(
        "erasure.invalid_receipt",
        'negative receipt must carry reason "never_held"',
      );
    }
    if (!Array.isArray(source["targets"]) || source["targets"].length !== 0) {
      throw new CortexError("erasure.invalid_receipt", "negative receipt must carry targets: []");
    }
    for (const field of [
      "receiptId",
      "replicaId",
      "scopeId",
      "tombstoneId",
      "signedBy",
      "signature",
    ] as const) {
      if (typeof source[field] !== "string" || (source[field] as string).length === 0) {
        throw new CortexError("erasure.invalid_receipt", `negative receipt.${field} is required`);
      }
    }
    if (typeof source["signedAt"] !== "number") {
      throw new CortexError("erasure.invalid_receipt", "negative receipt.signedAt is required");
    }
    const receipt = source as unknown as NegativeErasureReceipt;
    if (receipt.scopeId !== scopeId) {
      throw new CortexError("erasure.invalid_receipt", "negative receipt belongs to another scope");
    }
    if (!tombstoneIds.has(receipt.tombstoneId)) {
      throw new CortexError("erasure.invalid_receipt", "negative receipt names a foreign tombstone");
    }
    if (negativeErasureReceiptId(receipt) !== receipt.receiptId) {
      throw new CortexError(
        "erasure.invalid_receipt",
        "negative receiptId is not its content address",
      );
    }
    const principal = engine.getPrincipal(receipt.signedBy);
    if (!principal) {
      throw new CortexError(
        "erasure.invalid_receipt",
        `unknown negative receipt signer ${receipt.signedBy}`,
      );
    }
    if (!verifyNegativeErasureReceipt(receipt, principal.publicKeyPem)) {
      throw new CortexError(
        "erasure.invalid_receipt",
        `negative receipt signature invalid for ${receipt.signedBy}`,
      );
    }
    const registeredReplica = assertReceiptProvenance(receipt.replicaId, receipt.signedBy);
    if (
      registeredReplica &&
      !registeredReplica.scopeIds.includes("*") &&
      !registeredReplica.scopeIds.includes(scopeId)
    ) {
      throw new CortexError(
        "erasure.invalid_receipt",
        "negative receipt replica is not registered for this scope",
      );
    }
    return {
      receipt,
      entry: {
        replicaId: receipt.replicaId,
        receiptId: receipt.receiptId,
        signedBy: receipt.signedBy,
        verified: true,
        tombstoneId: receipt.tombstoneId,
        valueHash: valueHashes.get(receipt.tombstoneId) ?? "",
        kind: "negative",
        reason: "never_held",
      },
    };
  }

  async function handle(request: Request): Promise<Response> {
    const startedAt = now();
    const url = new URL(request.url);
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/u, "") : url.pathname;
    const method = request.method.toUpperCase();
    const route = routeTemplate(method, path);
    let status = 500;
    let authCtx: HubAuthContext | undefined;

    try {
      if (method === "OPTIONS") {
        status = 204;
        return new Response(null, { status, headers: corsHeaders() });
      }

      // Public surfaces: liveness and the zero-build Inspector workbench.
      if (path === "/health") {
        status = 200;
        return json({
          success: true,
          status: "ok",
          service: "cortex-hub",
          version: "2.3.7",
          mode: "hub",
          capabilities: {
            resolution: resolutionCapability(true),
          },
        });
      }
      if (path === "/ui" || path === "/ui/" || path === "/ui/index.html") {
        status = 200;
        const ui = await inspector(request);
        status = ui.status;
        return ui;
      }

      authCtx = auth.authenticate(request);
      auth.checkRate(authCtx);
      const earlyReplica = replicaFor(request, authCtx);
      if (earlyReplica) {
        const scopesToCheck = engine
          .listScopes()
          .map((scope) => scope.id)
          .filter((scopeId) => scopeMatches(authCtx!.allowedScopes, scopeId));
        for (const scopeId of scopesToCheck) {
          enforceReplicaAccess(earlyReplica, scopeId);
        }
      }

      if (path === "/") {
        status = 200;
        return json({
          name: "cortex-hub",
          version: "2.3.7",
          mode: "hub",
          principalId: authCtx.principalId,
          role: authCtx.role,
          routes: [
            "POST /v1/record",
            "POST /v1/recall",
            "POST /v1/assert",
            "POST /v1/forget",
            "GET|POST /v1/graph",
            "GET|POST /v1/work",
            "GET|POST /v1/watch",
            "GET|POST /v1/scopes",
            "GET /v1/sync/export",
            "POST /v1/sync/import",
            "GET|POST /v1/sync/receipts",
            "GET /v1/curator/pending",
            "POST /v1/approve",
            "POST /v1/hub/erasure-certificate",
            "GET /v1/hub/erasure-requests",
            "GET|POST /v1/hub/replicas",
            "GET|POST /v1/hub/residency",
            "GET /v1/audit/siem",
            "GET /metrics",
            "GET|POST|DELETE /v1/admin/keys",
            "POST /mcp",
            "GET /ui",
          ],
        });
      }

      // ---- admin: keys + metrics -------------------------------------------
      if (path === "/metrics") {
        if (method !== "GET" && method !== "HEAD") return methodNotAllowed(path, method);
        requireRole(authCtx, "admin");
        const scopedReceiptCount = callerHasWildcard(authCtx)
          ? receipts.size
          : engine
              .listScopes()
              .map((scope) => scope.id)
              .filter((scopeId) => scopeMatches(authCtx!.allowedScopes, scopeId))
              .reduce((total, scopeId) => total + receipts.list(scopeId).length, 0);
        const body = metrics.render(engine, {
          syncReceipts: scopedReceiptCount,
          allowedScopes: authCtx.allowedScopes,
          scopeMatches,
        });
        status = 200;
        return new Response(method === "HEAD" ? null : body, {
          status,
          headers: corsHeaders({
            "content-type": PROMETHEUS_CONTENT_TYPE,
            "cache-control": "no-store",
          }),
        });
      }

      if (path === "/v1/admin/keys") {
        requireRole(authCtx, "admin");
        if (method === "GET" || method === "HEAD") {
          const visibleKeys = auth.listKeys().filter((record) => keyVisibleTo(authCtx, record));
          status = 200;
          return json({ success: true, keys: visibleKeys, count: visibleKeys.length });
        }
        if (method === "POST") {
          const payload = await readJson(request, limit);
          const roleInput = oneOf(
            str(payload, ["role"]),
            ["auditor", "reader", "writer", "curator", "admin"] as const,
            "role",
          );
          const kindInput = oneOf(
            str(payload, ["kind"]),
            ["human", "agent", "service"] as const,
            "kind",
          );
          const principalInput = str(payload, ["principalId", "principal_id"]);
          const replicaInput = str(payload, ["replicaId", "replica_id"]);
          const allowedScopesInput = strArray(payload, ["allowedScopes", "allowed_scopes", "scopes"]);
          if (!callerHasWildcard(authCtx)) {
            if (allowedScopesInput.length === 0) {
              throw new CortexError("invalid_key", "allowedScopes must name at least one scope");
            }
            for (const scopeId of allowedScopesInput) {
              if (
                scopeId === "*" ||
                scopeId.includes("*") ||
                !scopeMatches(authCtx.allowedScopes, scopeId)
              ) {
                throw failClosedScope();
              }
            }
            if (principalInput) {
              const foreignPrincipals = new Set<string>();
              for (const existingKey of auth.listKeys()) {
                if (!keyVisibleTo(authCtx, existingKey)) foreignPrincipals.add(existingKey.principalId);
              }
              for (const replica of compliance.listReplicas()) {
                if (!replicaVisibleTo(authCtx, replica)) foreignPrincipals.add(replica.principalId);
              }
              if (foreignPrincipals.has(principalInput)) throw failClosedScope();
            }
            if (replicaInput) {
              const replica = compliance.getReplica(replicaInput);
              if (!replica || !replicaVisibleTo(authCtx, replica)) throw failClosedScope();
            }
          }
          const minted: MintedKey = auth.mintKey(
            {
              name: str(payload, ["name"]) ?? "unnamed",
              role: (roleInput ?? "reader") as HubRole,
              allowedScopes: allowedScopesInput,
              qpm: Math.trunc(num(payload, ["qpm", "rateLimit", "rate_limit"]) ?? DEFAULT_QPM),
              ...(principalInput ? { principalId: principalInput } : {}),
              ...(kindInput ? { kind: kindInput } : {}),
              ...(replicaInput ? { replicaId: replicaInput } : {}),
              createdBy: authCtx.principalId,
            },
            authCtx.principalId,
          );
          hubAudit(authCtx, minted.record.allowedScopes[0] ?? "*", "hub.key_mint", minted.keyId, {
            route: "/v1/admin/keys",
            method: "POST",
            outcome: "allow",
          });
          status = 201;
          return json(
            {
              success: true,
              key: minted.key,
              keyId: minted.keyId,
              // The secret is returned exactly once; only its hash is retained.
              record: { ...minted.record, keyHash: undefined },
            },
            201,
          );
        }
        return methodNotAllowed(path, method);
      }

      if (path.startsWith("/v1/admin/keys/")) {
        requireRole(authCtx, "admin");
        if (method !== "DELETE") return methodNotAllowed(path, method);
        const keyId = decodeURIComponent(path.slice("/v1/admin/keys/".length));
        const keyRecord = auth.getKey(keyId);
        if (!callerHasWildcard(authCtx) && (!keyRecord || !keyVisibleTo(authCtx, keyRecord))) {
          status = 404;
          return json({ success: false, error: "key not found", code: "key_not_found" }, 404);
        }
        const revoked = auth.revokeKey(keyId);
        if (!revoked) {
          status = 404;
          return json({ success: false, error: "key not found", code: "key_not_found" }, 404);
        }
        if (keyRecord) {
          hubAudit(authCtx, keyRecord.allowedScopes[0] ?? "*", "hub.key_revoke", keyId, {
            route: "/v1/admin/keys/:keyId",
            method: "DELETE",
            outcome: "allow",
          });
        }
        status = 200;
        return json({ success: true, revoked: true, keyId });
      }

      // ---- curator governance ----------------------------------------------
      if (path === "/v1/curator/pending") {
        requireCurator(authCtx);
        if (method !== "GET" && method !== "HEAD") return methodNotAllowed(path, method);
        const requested = url.searchParams.get("scope") ?? url.searchParams.get("scope_id");
        let scopeIds: string[];
        if (requested) {
          assertScopeAccess(authCtx, requested);
          scopeIds = [requested];
        } else {
          const allowedScopes = authCtx.allowedScopes;
          scopeIds = engine
            .listScopes()
            .map((scope) => scope.id)
            .filter((scopeId) => scopeMatches(allowedScopes, scopeId));
        }
        const pending = reviewableBeliefs(engine, scopeIds);
        status = 200;
        return json({
          success: true,
          pending,
          items: pending,
          beliefs: pending,
          total: pending.length,
          scopes: scopeIds.length,
        });
      }

      if (path === "/v1/approve") {
        if (method !== "POST") return methodNotAllowed(path, method);
        requireCurator(authCtx);
        const payload = await readJson(request, limit);
        const beliefId = str(payload, ["beliefId", "belief_id", "id"]);
        if (!beliefId) throw new CortexError("invalid_request", "beliefId is required");
        const belief = engine.getBelief(beliefId);
        if (!belief || !scopeMatches(authCtx.allowedScopes, belief.scopeId)) {
          throw failClosedScope();
        }
        assertScopeAccess(authCtx, belief.scopeId);
        const payloadHash = str(payload, ["payloadHash", "payload_hash"]);
        if (!payloadHash) {
          throw new CortexError(
            "approval.hash_required",
            "payloadHash is required: approval binds to the exact reviewed payload",
          );
        }
        const curator =
          options.curatorSigner ??
          (() => {
            const registered = engine.getPrincipal(authCtx.principalId);
            return registered && registered.privateKeyPem ? registered : undefined;
          })();
        if (!curator) {
          throw new CortexError(
            "approval.curator_not_configured",
            "no off-agent curator signer is configured for this hub",
          );
        }
        const result = engine.approveBelief(beliefId, payloadHash, curator);
        hubAudit(authCtx, belief.scopeId, "hub.approve", beliefId, {
          route: "/v1/approve",
          method: "POST",
          outcome: "allow",
          approvingCurator: curator.principalId,
        });
        status = 200;
        return json({
          success: true,
          ...result,
          beliefId: result.belief.id,
          standing: result.belief.standing,
          approvedBy: result.approvedBy,
        });
      }

      // ---- hub-only GDPR erasure -------------------------------------------
      if (path === "/v1/hub/erasure-certificate") {
        if (method !== "POST") return methodNotAllowed(path, method);
        requireCuratorOrAdmin(authCtx, "erasure");
        const payload = await readJson(request, limit);
        const scopeId = scopeFrom(payload, authCtx, options);
        const evidenceId = str(payload, ["evidenceId", "evidence_id"]);
        const beliefId = str(payload, ["beliefId", "belief_id"]);
        const value = str(payload, ["value"]);
        if (!evidenceId && !beliefId && !value) {
          throw new CortexError(
            "erasure.no_target",
            "one of evidenceId, beliefId or value is required",
          );
        }
        if (evidenceId) {
          const evidence = engine.getEvidence(evidenceId);
          if (
            !evidence ||
            !scopeMatches(authCtx.allowedScopes, evidence.scopeId) ||
            evidence.scopeId !== scopeId
          ) {
            throw failClosedScope();
          }
        }
        if (beliefId) {
          const belief = engine.getBelief(beliefId);
          if (
            !belief ||
            !scopeMatches(authCtx.allowedScopes, belief.scopeId) ||
            belief.scopeId !== scopeId
          ) {
            throw failClosedScope();
          }
        }
        const reason = str(payload, ["reason"]) ?? "hub.gdpr.erasure";
        const subject =
          str(payload, ["subject", "dataSubject", "data_subject"]) ??
          evidenceId ??
          beliefId ??
          `value:${value ?? "unknown"}`;
        const receiptDeadlineHours = Math.trunc(
          num(payload, ["receiptDeadlineHours", "receipt_deadline_hours"]) ??
            RECEIPT_DEADLINE_HOURS_DEFAULT,
        );
        if (
          !Number.isFinite(receiptDeadlineHours) ||
          receiptDeadlineHours < 0 ||
          receiptDeadlineHours > 24 * 365
        ) {
          throw new CortexError(
            "erasure.invalid_deadline",
            "receiptDeadlineHours must be an integer between 0 and 8760",
          );
        }

        const requestedErasureId = str(payload, ["requestId", "request_id"]);
        if (requestedErasureId) {
          const existingRequest = compliance.getErasureRequest(requestedErasureId);
          if (existingRequest && existingRequest.scopeId !== scopeId) {
            throw new HubAuthError(
              409,
              "erasure.request_id_conflict",
              "requestId already exists for another scope",
            );
          }
        }
        const input: ForgetInput = {
          scopeId,
          reason,
          cryptoShred: true,
          ...(evidenceId ? { evidenceId } : {}),
          ...(beliefId ? { beliefId } : {}),
          ...(value ? { value } : {}),
        };
        const erasure = engine.forget(input, signer);

        const erasedTargets = [evidenceId, beliefId].filter(
          (target): target is string => typeof target === "string",
        );
        const allTombstones = engine.writeGateway.listTombstones(scopeId);
        const certifiedTombstones = allTombstones.filter(
          (tombstone) =>
            erasure.tombstoneIds.includes(tombstone.id) ||
            (tombstone.targetId !== undefined && erasedTargets.includes(tombstone.targetId)),
        );
        const tombstones = certifiedTombstones;
        if (tombstones.length === 0) {
          throw new CortexError("erasure.no_tombstone", "forget produced no tombstone to certify");
        }
        const tombstoneIds = new Set(tombstones.map((tombstone) => tombstone.id));
        const tombstoneValueHashes = new Map(
          tombstones.map((tombstone) => [tombstone.id, tombstone.valueHash] as const),
        );
        const hubReceipt = createDeletionReceipt(
          {
            tombstoneId: tombstones[0]!.id,
            scopeId,
            valueHash: tombstones[0]!.valueHash,
            replicaId,
            transport: "hub-direct",
            seq: Math.max(...tombstones.map((tombstone) => tombstone.seq)),
            appliedAt: now(),
          },
          signer,
        );

        // Classify submitted replica documents: a positive `DeletionReceipt`
        // or the explicit negative `targets: []` / `never_held` form.
        const replicaReceipts: DeletionReceipt[] = [];
        const negativeReceipts: NegativeErasureReceipt[] = [];
        const manifest: ErasureManifestEntry[] = [];
        const rawReceipts = payload["replicaReceipts"] ?? payload["replica_receipts"] ?? [];
        if (!Array.isArray(rawReceipts)) {
          throw new CortexError("erasure.invalid_receipt", "replicaReceipts must be an array");
        }
        const rawNegatives = payload["negativeReceipts"] ?? payload["negative_receipts"] ?? [];
        if (!Array.isArray(rawNegatives)) {
          throw new CortexError("erasure.invalid_receipt", "negativeReceipts must be an array");
        }
        for (const raw of [...rawReceipts, ...rawNegatives]) {
          const isNegative =
            typeof raw === "object" &&
            raw !== null &&
            (raw as JsonObject)["reason"] === "never_held";
          if (isNegative) {
            const verified = verifyNegativeReceipt(raw, scopeId, tombstoneIds, tombstoneValueHashes);
            negativeReceipts.push(verified.receipt);
            manifest.push(verified.entry);
          } else {
            const verified = verifyReplicaReceipt(raw, scopeId, tombstoneIds);
            replicaReceipts.push(verified.receipt);
            manifest.push(verified.entry);
          }
        }

        // Hub-authoritative deadline for every registered replica holding the
        // scope. Receipts already on file (submitted through
        // `POST /v1/sync/receipts` before this certificate call) count too.
        const holders = compliance.replicasForScope(scopeId);
        const erasureRequest = compliance.createErasureRequest({
          ...(requestedErasureId ? { requestId: requestedErasureId } : {}),
          scopeId,
          tombstoneId: tombstones[0]!.id,
          subject,
          receiptDeadlineHours,
          createdBy: authCtx.principalId,
          replicaIds: holders.map((holder) => holder.replicaId),
        });
        const knownReceipts = receipts.list(scopeId);
        for (const holder of holders) {
          const existing = knownReceipts.find(
            (stored) =>
              stored.replicaId === holder.replicaId &&
              stored.tombstoneId === erasureRequest.tombstoneId,
          );
          if (existing) {
            compliance.recordReceipt({
              scopeId,
              tombstoneId: existing.tombstoneId,
              replicaId: existing.replicaId,
              receiptId: existing.receiptId,
              kind: "positive",
            });
          }
        }
        for (const receipt of replicaReceipts) {
          compliance.recordReceipt({
            scopeId,
            tombstoneId: receipt.tombstoneId,
            replicaId: receipt.replicaId,
            receiptId: receipt.receiptId,
            kind: "positive",
          });
        }
        for (const receipt of negativeReceipts) {
          compliance.recordReceipt({
            scopeId,
            tombstoneId: receipt.tombstoneId,
            replicaId: receipt.replicaId,
            receiptId: receipt.receiptId,
            kind: "negative",
          });
        }
        const requestManifest = compliance.manifestFor(erasureRequest);
        const replicaStatuses: ErasureReplicaStatus[] = requestManifest.replicas;

        const audit = engine.verifyAuditChain();
        const draft: Omit<ErasureCertificateBody, "certificateId"> = {
          version: "cortex/erasure-certificate@1",
          issuedAt: new Date(now()).toISOString(),
          scopeId,
          subject,
          requestId: erasureRequest.requestId,
          target: {
            ...(evidenceId ? { evidenceId } : {}),
            ...(beliefId ? { beliefId } : {}),
            ...(value ? { value } : {}),
            tombstoneIds: [...tombstoneIds],
            valueHashes: tombstones.map((tombstone) => tombstone.valueHash),
          },
          cryptoShredded: erasure.cryptoShredded,
          erasure,
          hubReceipt,
          replicaReceipts,
          manifest,
          audit: {
            valid: audit.ok,
            headHash: audit.headHash,
            auditEntries: audit.auditEntries,
            checkedAt: new Date(now()).toISOString(),
          },
          replicas: {
            registered: holders.length,
            // Distinct registered replicas with a verified receipt. Duplicate
            // receipts and unregistered evidence never inflate this count.
            verified: requestManifest.verified.length,
            nonCompliant: requestManifest.nonCompliant,
            pending: requestManifest.pending,
            neverHeld: requestManifest.neverHeld,
            statuses: replicaStatuses.map((entry) => ({
              replicaId: entry.replicaId,
              region: entry.region,
              status: entry.status,
              deadlineAt: entry.deadlineAt,
              ...(entry.receiptKind ? { receiptKind: entry.receiptKind } : {}),
            })),
            receiptDeadlineHours: erasureRequest.receiptDeadlineHours,
            deadlineAt: erasureRequest.deadlineAt,
          },
        };
        const certificateId = sha256Hex(canonicalize(draft));
        const body: ErasureCertificateBody = { ...draft, certificateId };
        const certificate: ErasureCertificate = {
          ...body,
          signature: signPayload(canonicalize(body), signer.privateKeyPem),
        };
        for (const receipt of replicaReceipts) receipts.add(receipt);
        receipts.add(hubReceipt);
        metrics.setSyncReceipts(receipts.size);
        hubAudit(authCtx, scopeId, "hub.erasure_certificate", tombstones[0]!.id, {
          route: "/v1/hub/erasure-certificate",
          method: "POST",
          outcome: "allow",
          requestId: erasureRequest.requestId,
        });

        status = 201;
        return json(
          {
            success: true,
            // Flat copy for callers that consume the certificate directly,
            // plus the sealed document under `certificate`.
            ...certificate,
            certificate,
            certificateId,
            cryptoShredded: erasure.cryptoShredded,
            auditValid: audit.ok,
            verifiedReceipts: replicaReceipts.length,
            negativeReceipts: negativeReceipts.length,
            erasureRequest: {
              requestId: erasureRequest.requestId,
              scopeId: erasureRequest.scopeId,
              tombstoneId: erasureRequest.tombstoneId,
              subject: erasureRequest.subject,
              deadlineAt: erasureRequest.deadlineAt,
              receiptDeadlineHours: erasureRequest.receiptDeadlineHours,
              registered: holders.length,
              verified: requestManifest.verified,
              pending: requestManifest.pending,
              nonCompliant: requestManifest.nonCompliant,
            },
            verification: verifyErasureCertificate(
              certificate,
              signer.publicKeyPem,
              Object.fromEntries(
                replicaReceipts.map((receipt) => [
                  receipt.signedBy,
                  engine.getPrincipal(receipt.signedBy)?.publicKeyPem ?? "",
                ]),
              ),
            ),
          },
          201,
        );
      }

      // ---- hub-only compliance administration ------------------------------
      if (path === "/v1/hub/replicas") {
        requireCuratorOrAdmin(authCtx, "replica registry");
        if (method === "GET" || method === "HEAD") {
          const requested = url.searchParams.get("scope") ?? url.searchParams.get("scope_id");
          let replicas: RegisteredReplica[];
          if (requested) {
            assertScopeAccess(authCtx, requested);
            replicas = compliance
              .replicasForScope(requested)
              .filter((replica) => replicaVisibleTo(authCtx!, replica));
          } else {
            replicas = compliance
              .listReplicas()
              .filter((replica) => replicaVisibleTo(authCtx!, replica));
          }
          status = 200;
          return json({ success: true, replicas, count: replicas.length });
        }
        if (method !== "POST") return methodNotAllowed(path, method);
        const payload = await readJson(request, limit);
        const replicaId = str(payload, ["replicaId", "replica_id", "id"]);
        if (!replicaId) throw new CortexError("replica.invalid", "replicaId is required");
        const principalId = str(payload, ["principalId", "principal_id"]);
        if (!principalId) throw new CortexError("replica.invalid", "principalId is required");
        if (!engine.getPrincipal(principalId)) {
          throw new CortexError(
            "replica.unknown_principal",
            `principal ${principalId} is not registered on this hub`,
          );
        }
        const scopeIds = strArray(payload, ["scopeIds", "scope_ids", "scopes"]);
        if (scopeIds.length === 0) {
          throw new CortexError("replica.invalid", "scopeIds must name at least one scope");
        }
        for (const scopeId of scopeIds) {
          if (!scopeMatches(authCtx.allowedScopes, scopeId)) {
            throw failClosedScope();
          }
        }
        const existingReplica = compliance.getReplica(replicaId);
        if (existingReplica && !replicaVisibleTo(authCtx, existingReplica)) {
          throw failClosedScope();
        }
        if (
          existingReplica &&
          existingReplica.principalId !== principalId &&
          !callerHasWildcard(authCtx)
        ) {
          throw failClosedScope();
        }
        const region = str(payload, ["region"]);
        if (!region) throw new CortexError("replica.invalid", "region is required");
        const replica = compliance.registerReplica({ replicaId, principalId, scopeIds, region });
        for (const scopeId of scopeIds) {
          if (scopeId === "*") continue;
          hubAudit(authCtx, scopeId, "hub.replica_register", replicaId, {
            route: "/v1/hub/replicas",
            method: "POST",
            outcome: "allow",
          });
        }
        status = 201;
        return json({ success: true, replica, replicas: [replica] }, 201);
      }

      if (path === "/v1/hub/residency") {
        requireCuratorOrAdmin(authCtx, "scope residency");
        if (method === "GET" || method === "HEAD") {
          const requested = url.searchParams.get("scope") ?? url.searchParams.get("scope_id");
          if (requested) {
            assertScopeAccess(authCtx, requested);
            const regions = compliance.residencyFor(requested) ?? [];
            status = 200;
            return json({
              success: true,
              scopeId: requested,
              regions,
              restricted: regions.length > 0,
            });
          }
          const callerScopes = authCtx.allowedScopes;
          const declarations = compliance
            .listResidency()
            .filter((entry) => scopeMatches(callerScopes, entry.scopeId));
          status = 200;
          return json({ success: true, declarations, count: declarations.length });
        }
        if (method !== "POST") return methodNotAllowed(path, method);
        const payload = await readJson(request, limit);
        const scopeId = str(payload, ["scope", "scopeId", "scope_id"]);
        if (!scopeId) throw new CortexError("invalid_request", "scope is required");
        assertScopeAccess(authCtx, scopeId);
        const rawRegions =
          payload["regions"] ?? payload["allowedRegions"] ?? payload["allowed_regions"];
        const regions = Array.isArray(rawRegions)
          ? rawRegions.filter((entry): entry is string => typeof entry === "string")
          : typeof rawRegions === "string"
            ? [rawRegions]
            : strArray(payload, ["region"]);
        if (regions.length === 0 && rawRegions === undefined) {
          throw new CortexError(
            "invalid_request",
            "regions is required (an array of allowed region tokens)",
          );
        }
        const normalized = compliance.declareResidency(scopeId, regions, authCtx.principalId);
        hubAudit(authCtx, scopeId, "hub.residency_declare", scopeId, {
          route: "/v1/hub/residency",
          method: "POST",
          outcome: "allow",
          regions: normalized,
        });
        status = 200;
        return json({
          success: true,
          scopeId,
          regions: normalized,
          restricted: normalized.length > 0,
        });
      }

      if (path === "/v1/hub/erasure-requests") {
        // Payload-free manifest (request metadata + subject + per-replica
        // receipt status, no evidence/belief content): readers and auditors may
        // read it, matching doc 11 §4.2 (`verify`, receipts, manifests, SIEM
        // export are auditor surfaces).
        requireReceiptReader(authCtx);
        if (method !== "GET" && method !== "HEAD") return methodNotAllowed(path, method);
        const requested = url.searchParams.get("scope") ?? url.searchParams.get("scope_id");
        let requests: ErasureRequestManifest[];
        if (requested) {
          assertScopeAccess(authCtx, requested);
          requests = compliance.listErasureRequests(requested);
        } else {
          const callerScopes = authCtx.allowedScopes;
          requests = engine
            .listScopes()
            .map((scope) => scope.id)
            .filter((scopeId) => scopeMatches(callerScopes, scopeId))
            .flatMap((scopeId) => compliance.listErasureRequests(scopeId));
        }
        status = 200;
        return json({ success: true, requests, count: requests.length });
      }

      // ---- content-free SIEM audit export -----------------------------------
      if (path === "/v1/audit/siem") {
        if (method !== "GET" && method !== "HEAD") return methodNotAllowed(path, method);
        requireAuditReader(authCtx);
        const scopeId = url.searchParams.get("scope") ?? url.searchParams.get("scope_id");
        if (!scopeId) throw new CortexError("invalid_request", "scope is required");
        assertScopeAccess(authCtx, scopeId);
        const afterSeq = Math.max(
          0,
          Math.trunc(
            Number(url.searchParams.get("afterSeq") ?? url.searchParams.get("after_seq") ?? 0) || 0,
          ),
        );
        const rawLimit = Math.trunc(
          Number(url.searchParams.get("limit") ?? SIEM_DEFAULT_LIMIT) || SIEM_DEFAULT_LIMIT,
        );
        const limit = Math.min(SIEM_MAX_LIMIT, Math.max(1, rawLimit));
        const rows = engine.db
          .prepare(
            `SELECT seq, scope_id, entry_type, target_id, payload_hash, prev_hash,
                    entry_hash, signed_by, signature, created_at
               FROM audit_log
              WHERE scope_id = ? AND seq > ?
              ORDER BY seq ASC
              LIMIT ?`,
          )
          .all<{
            seq: number;
            scope_id: string;
            entry_type: string;
            target_id: string | null;
            payload_hash: string;
            prev_hash: string;
            entry_hash: string;
            signed_by: string;
            signature: string;
            created_at: number;
          }>(scopeId, afterSeq, limit);
        const lines = rows.map((row) =>
          JSON.stringify({
            seq: Number(row.seq),
            scopeId: row.scope_id,
            entryType: row.entry_type,
            targetId: row.target_id ?? undefined,
            payloadHash: row.payload_hash,
            prevHash: row.prev_hash,
            entryHash: row.entry_hash,
            signedBy: row.signed_by,
            signature: row.signature,
            createdAt: Number(row.created_at),
          }),
        );
        const last = rows[rows.length - 1];
        const previousHead =
          engine.db
            .prepare(
              "SELECT entry_hash FROM audit_log WHERE scope_id = ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
            )
            .get<{ entry_hash: string }>(scopeId, afterSeq)?.entry_hash ?? GENESIS_HASH;
        const checkpointBody = {
          version: "cortex/audit-siem-checkpoint@1",
          scopeId,
          entries: rows.length,
          afterSeq,
          lastSeq: last ? Number(last.seq) : afterSeq,
          headHash: last?.entry_hash ?? previousHead,
          issuedAt: new Date(now()).toISOString(),
          signedBy: signer.principalId,
        };
        const checkpointLine = JSON.stringify({
          type: "checkpoint",
          checkpoint: checkpointBody,
          signature: signPayload(canonicalize(checkpointBody), signer.privateKeyPem),
        });
        const bodyText = `${[...lines, checkpointLine].join("\n")}\n`;
        status = 200;
        return new Response(method === "HEAD" ? null : bodyText, {
          status,
          headers: corsHeaders({
            "content-type": "application/x-ndjson; charset=utf-8",
            "cache-control": "no-store",
            "x-cortex-next-seq": String(checkpointBody.lastSeq),
          }),
        });
      }

      // ---- knowledge verbs --------------------------------------------------
      if (path === "/v1/record") {
        requireWrite(authCtx);
        if (method !== "POST") return methodNotAllowed(path, method);
        const payload = await readJson(request, limit);
        const requested = scopeFrom(payload, authCtx, options);
        const content = str(payload, ["content", "text"]);
        if (!content) throw new CortexError("invalid_request", "content is required");
        const metadata = obj(payload, ["metadata"]);
        const validAt = timestamp(payload, ["validAt", "valid_at"]);
        const retrievedAt = timestamp(payload, ["retrievedAt", "retrieved_at"]);
        const cryptoShred = bool(payload, ["cryptoShred", "crypto_shred"]);
        const integrity = oneOf(str(payload, ["integrity"]), INTEGRITY_LEVELS, "integrity");
        const input: EvidenceInput = {
          scopeId: requested,
          content,
          sourceClass: str(payload, ["sourceClass", "source_class"]) ?? "api",
          assertedBy: authCtx.principalId,
          ...(str(payload, ["sourceUri", "source_uri"])
            ? { sourceUri: str(payload, ["sourceUri", "source_uri"]) as string }
            : {}),
          ...(validAt !== undefined ? { validAt } : {}),
          ...(retrievedAt !== undefined ? { retrievedAt } : {}),
          ...(metadata ? { metadata } : {}),
          ...(cryptoShred !== undefined ? { cryptoShred } : {}),
          ...(integrity ? { integrity } : {}),
        };
        const record = await engine.recordEvidence(input, signer);
        hubAudit(authCtx, requested, "hub.record", record.id, {
          route: "/v1/record",
          method: "POST",
          outcome: "allow",
        });
        status = 201;
        return json(
          {
            success: true,
            id: record.id,
            evidenceId: record.id,
            evidence_id: record.id,
            scope: requested,
            scopeId: requested,
            seq: record.seq,
            contentHash: record.contentHash,
            status: record.status,
            evidence: record,
          },
          201,
        );
      }

      if (path === "/v1/recall") {
        requireRole(authCtx, "reader");
        if (method !== "POST") return methodNotAllowed(path, method);
        const payload = await readJson(request, limit);
        if (payload["resolution"] !== undefined && payload["resolution"] !== null) {
          const resolution = normalizeHubResolution(payload["resolution"]);
          const resolutionAsOfValid =
            epochValue(payload, ["asOfValid", "as_of_valid", "asOf"]) ?? now();
          const resolutionAsOfRecorded =
            epochValue(payload, ["asOfRecorded", "as_of_recorded"]) ?? now();
          const scopes = hubResolutionScopes(
            payload,
            authCtx,
            engine,
            resolution.setting,
            resolutionAsOfRecorded,
          );
          if (
            scopes.scopeId === undefined &&
            (scopes.scopeIds === undefined || scopes.scopeIds.length === 0)
          ) {
            status = 200;
            return json(
              hubEmptyResolutionBody(
                engine,
                resolution,
                resolutionAsOfValid,
                resolutionAsOfRecorded,
                authCtx!.allowedScopes,
              ),
            );
          }
          const replica = replicaFor(request, authCtx);
          if (scopes.scopeId !== undefined) enforceReplicaAccess(replica, scopes.scopeId);
          for (const id of scopes.scopeIds ?? []) enforceReplicaAccess(replica, id);
          const requestBody: RecallRequest = {
            ...(scopes.scopeId !== undefined
              ? { scopeId: scopes.scopeId }
              : { scopeIds: scopes.scopeIds ?? [] }),
            query: str(payload, ["query", "q"]) ?? "",
            k: Math.max(1, Math.min(100, Math.trunc(num(payload, ["k", "limit"]) ?? 8))),
            maxTokens: Math.max(1, Math.trunc(num(payload, ["maxTokens", "max_tokens"]) ?? 2000)),
            includeHistory: bool(payload, ["includeHistory", "include_history"]) ?? false,
            rerank: bool(payload, ["rerank"]) ?? false,
            resolution,
          };
          const minStanding = oneOf(str(payload, ["minStanding", "min_standing"]), STANDINGS, "minStanding");
          if (minStanding) requestBody.minStanding = minStanding;
          const asOfValid = epochValue(payload, ["asOfValid", "as_of_valid", "asOf"]);
          if (asOfValid !== undefined) requestBody.asOfValid = asOfValid;
          const asOfRecorded = epochValue(payload, ["asOfRecorded", "as_of_recorded"]);
          if (asOfRecorded !== undefined) requestBody.asOfRecorded = asOfRecorded;
          const minRelevance = num(payload, ["minRelevance", "min_relevance"]);
          if (minRelevance !== undefined) requestBody.minRelevance = minRelevance;
          const sourcePrefix = str(payload, ["sourcePrefix", "source_prefix"]);
          const includeSourcePrefixes = strArray(payload, [
            "includeSourcePrefixes",
            "include_source_prefixes",
          ]);
          const excludeSourcePrefixes = strArray(payload, [
            "excludeSourcePrefixes",
            "exclude_source_prefixes",
          ]);
          if (
            sourcePrefix !== undefined ||
            includeSourcePrefixes.length > 0 ||
            excludeSourcePrefixes.length > 0
          ) {
            const filter: SourceFilter = parseSourceFilter({
              ...(sourcePrefix !== undefined ? { sourcePrefix } : {}),
              ...(includeSourcePrefixes.length > 0 ? { includeSourcePrefixes } : {}),
              ...(excludeSourcePrefixes.length > 0 ? { excludeSourcePrefixes } : {}),
            });
            requestBody.sourceFilter = filter;
          }
          const recallStart = now();
          let response;
          try {
            response = await engine.recall(requestBody);
          } catch (error) {
            if (error instanceof CortexError && error.code === "scope_forbidden") {
              throw new HubAuthError(403, "scope_forbidden", "scope is forbidden");
            }
            throw error;
          }
          metrics.observeRecall(now() - recallStart);
          status = 200;
          return json({ success: true, scope: scopes.responseScope, ...response });
        }
        const requested = scopeFrom(payload, authCtx, options);
        enforceReplicaAccess(replicaFor(request, authCtx), requested);
        const requestBody: RecallRequest = {
          scopeId: requested,
          query: str(payload, ["query", "q"]) ?? "",
          k: Math.max(1, Math.min(100, Math.trunc(num(payload, ["k", "limit"]) ?? 8))),
          maxTokens: Math.max(1, Math.trunc(num(payload, ["maxTokens", "max_tokens"]) ?? 2000)),
          includeHistory: bool(payload, ["includeHistory", "include_history"]) ?? false,
          rerank: bool(payload, ["rerank"]) ?? false,
        };
        const minStanding = oneOf(str(payload, ["minStanding", "min_standing"]), STANDINGS, "minStanding");
        if (minStanding) requestBody.minStanding = minStanding;
        const recallStart = now();
        const response = await engine.recall(requestBody);
        metrics.observeRecall(now() - recallStart);
        status = 200;
        return json({ success: true, scope: requested, ...response });
      }

      if (path === "/v1/assert") {
        requireWrite(authCtx);
        if (method !== "POST") return methodNotAllowed(path, method);
        const payload = await readJson(request, limit);
        const requested = scopeFrom(payload, authCtx, options);
        const claimKey = str(payload, ["claimKey", "claim_key"]);
        const content = str(payload, ["content", "claim"]);
        if (!claimKey) throw new CortexError("belief.empty_claim_key", "claimKey is required");
        if (!content) throw new CortexError("belief.empty_content", "content is required");
        const kind = oneOf(str(payload, ["kind"]), BELIEF_KINDS, "kind") ?? "fact";
        const operation = oneOf(str(payload, ["operation"]), BELIEF_OPERATIONS, "operation") ?? "add";
        const standing = oneOf(str(payload, ["standing"]), STANDINGS, "standing");
        const input: BeliefInput = {
          scopeId: requested,
          kind,
          operation,
          claimKey,
          content,
          derivedFrom: strArray(payload, ["derivedFrom", "derived_from", "citations"]),
          quotes: strArray(payload, ["quotes", "quote"]),
          ...(standing ? { standing } : {}),
        };
        const belief = await engine.assertBelief(input, signer);
        hubAudit(authCtx, requested, "hub.assert", belief.id, {
          route: "/v1/assert",
          method: "POST",
          outcome: "allow",
        });
        status = 201;
        return json(
          {
            success: true,
            id: belief.id,
            beliefId: belief.id,
            belief_id: belief.id,
            scope: requested,
            scopeId: requested,
            claimKey: belief.claimKey,
            standing: belief.standing,
            integrity: belief.integrity,
            belief,
          },
          201,
        );
      }

      if (path === "/v1/forget") {
        requireWrite(authCtx);
        if (method !== "POST") return methodNotAllowed(path, method);
        const payload = await readJson(request, limit);
        const evidenceId = str(payload, ["evidenceId", "evidence_id", "evidence"]);
        const beliefId = str(payload, ["beliefId", "belief_id", "belief"]);
        const value = str(payload, ["value"]);
        if (!evidenceId && !beliefId && !value) {
          throw new CortexError("forget.no_target", "one of evidence, belief or value is required");
        }
        const explicitScope = firstString(payload, ["scope", "scopeId", "scope_id"]);
        let requested: string;
        const evidenceRow = evidenceId ? engine.getEvidence(evidenceId) : undefined;
        const beliefRow = beliefId ? engine.getBelief(beliefId) : undefined;
        if (evidenceId) {
          if (
            !evidenceRow ||
            !scopeMatches(authCtx.allowedScopes, evidenceRow.scopeId) ||
            (explicitScope !== undefined && explicitScope !== evidenceRow.scopeId)
          ) {
            throw failClosedScope();
          }
        }
        if (beliefId) {
          if (
            !beliefRow ||
            !scopeMatches(authCtx.allowedScopes, beliefRow.scopeId) ||
            (explicitScope !== undefined && explicitScope !== beliefRow.scopeId)
          ) {
            throw failClosedScope();
          }
        }
        if (evidenceRow) {
          requested = evidenceRow.scopeId;
        } else if (beliefRow) {
          requested = beliefRow.scopeId;
        } else {
          requested = scopeFrom(payload, authCtx, options);
        }
        const reason = str(payload, ["reason"]);
        if (!reason) throw new CortexError("invalid_request", "reason is required");
        const cryptoShred = bool(payload, ["cryptoShred", "crypto_shred", "shred"]);
        const result = engine.forget(
          {
            scopeId: requested,
            reason,
            ...(evidenceId ? { evidenceId } : {}),
            ...(beliefId ? { beliefId } : {}),
            ...(value ? { value } : {}),
            ...(cryptoShred !== undefined ? { cryptoShred } : {}),
          },
          signer,
        );
        hubAudit(authCtx, requested, "hub.forget", evidenceId ?? beliefId, {
          route: "/v1/forget",
          method: "POST",
          outcome: "allow",
        });
        status = 200;
        return json({
          success: true,
          ...result,
          retracted_evidence_ids: result.retractedEvidenceIds,
          retracted_belief_ids: result.retractedBeliefIds,
          tombstone_id: result.tombstoneIds[0] ?? null,
        });
      }

      if (path === "/v1/graph") {
        requireRole(authCtx, "reader");
        const payload =
          method === "GET"
            ? Object.fromEntries(url.searchParams.entries())
            : method === "POST"
              ? await readJson(request, limit)
              : undefined;
        if (!payload) return methodNotAllowed(path, method);
        const requested = scopeFrom(payload, authCtx, options);
        enforceReplicaAccess(replicaFor(request, authCtx), requested);
        const beliefId = str(payload, ["beliefId", "belief_id", "why"]);
        if (beliefId) {
          const belief = engine.getBelief(beliefId);
          if (!belief || !scopeMatches(authCtx.allowedScopes, belief.scopeId)) {
            throw failClosedScope();
          }
          if (belief.scopeId !== requested) {
            throw failClosedScope();
          }
        }
        const entity = str(payload, ["entity", "query", "q"]);
        const depth = num(payload, ["depth"]);
        const query =
          beliefId !== undefined
            ? { ...(entity ? { entity } : {}), beliefId, ...(depth !== undefined ? { depth } : {}) }
            : entity !== undefined || depth !== undefined
              ? { ...(entity ? { entity } : {}), ...(depth !== undefined ? { depth } : {}) }
              : undefined;
        const result = engine.graphInspect(requested, query);
        status = 200;
        return json({ success: true, scope: requested, ...result });
      }

      if (path === "/v1/work") {
        requireRole(authCtx, "reader");
        const payload =
          method === "GET"
            ? Object.fromEntries(url.searchParams.entries())
            : method === "POST"
              ? await readJson(request, limit)
              : undefined;
        if (!payload) return methodNotAllowed(path, method);
        const requested = scopeFrom(payload, authCtx, options);
        enforceReplicaAccess(replicaFor(request, authCtx), requested);
        const action = str(payload, ["action", "op"])?.toLowerCase() ?? (str(payload, ["kind"]) ? "create" : "list");
        if (method === "GET" || action === "list") {
          const statusFilter = oneOf(str(payload, ["status"]), WORK_ORDER_STATUSES, "status");
          const orders = engine.listWorkOrders(requested, {
            ...(statusFilter ? { status: statusFilter } : {}),
            ...(str(payload, ["kind"]) ? { kind: str(payload, ["kind"]) as string } : {}),
          });
          status = 200;
          return json({ success: true, scope: requested, scopeId: requested, workOrders: orders });
        }
        requireWrite(authCtx);
        if (action === "create" || action === "add") {
          const kind = str(payload, ["kind"]);
          if (!kind) throw new CortexError("work_order.invalid", "kind is required");
          const workOrder = engine.createWorkOrder(
            { scopeId: requested, kind, operation: obj(payload, ["operation"]) ?? {} },
            signer,
          );
          status = 201;
          return json({ success: true, scope: requested, workOrder }, 201);
        }
        const workOrderId = str(payload, ["workOrderId", "work_order_id", "id"]);
        if (!workOrderId) throw new CortexError("invalid_request", "workOrderId is required");
        const ownedScope = workOrderScope(workOrderId);
        if (!ownedScope || !scopeMatches(authCtx.allowedScopes, ownedScope) || ownedScope !== requested) {
          throw failClosedScope();
        }
        scopeOfDirect(authCtx, ownedScope, "workOrderId");
        enforceReplicaAccess(replicaFor(request, authCtx), ownedScope);
        if (action === "claim") {
          const ttl = num(payload, ["ttlMs", "ttl_ms", "ttl"]);
          const workOrder = engine.claimWorkOrder(
            workOrderId,
            signer,
            ttl !== undefined ? Math.max(1000, Math.trunc(ttl)) : 30_000,
          );
          status = 200;
          return json({ success: true, scope: requested, workOrder });
        }
        if (action === "submit") {
          const workOrder = engine.submitWorkOrder(
            workOrderId,
            signer,
            obj(payload, ["result", "output"]) ?? {},
          );
          status = 200;
          return json({ success: true, scope: requested, workOrder });
        }
        throw new CortexError("invalid_request", `unknown work action ${action}`);
      }

      if (path === "/v1/watch") {
        requireRole(authCtx, "reader");
        const payload =
          method === "GET"
            ? Object.fromEntries(url.searchParams.entries())
            : method === "POST"
              ? await readJson(request, limit)
              : undefined;
        if (!payload) return methodNotAllowed(path, method);
        const requested = scopeFrom(payload, authCtx, options);
        enforceReplicaAccess(replicaFor(request, authCtx), requested);
        if (method === "GET") {
          const since = Math.max(0, Math.trunc(num(payload, ["sinceSeq", "since_seq"]) ?? 0));
          const watches = engine.listWatches(requested);
          const deltas = engine.db
            .prepare(
              `SELECT watch_id, scope_id, event_type, target_id, summary, seq, created_at
                 FROM watch_events WHERE scope_id = ? AND seq > ? ORDER BY seq ASC LIMIT 200`,
            )
            .all<{
              watch_id: string;
              scope_id: string;
              event_type: string;
              target_id: string;
              summary: string;
              seq: number;
              created_at: number;
            }>(requested, since)
            .map((row) => ({
              watchId: row.watch_id,
              scopeId: row.scope_id,
              eventType: row.event_type,
              targetId: row.target_id,
              summary: row.summary,
              seq: row.seq,
              createdAt: row.created_at,
            }));
          const nextSeq = engine.db
            .prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM watch_events WHERE scope_id = ?")
            .get<{ n: number }>(requested)?.n ?? 0;
          status = 200;
          return json({
            success: true,
            scope: requested,
            scopeId: requested,
            watches,
            deltas,
            watchDeltas: deltas,
            nextSeq: Math.max(nextSeq, since),
          });
        }
        requireWrite(authCtx);
        const action = str(payload, ["action", "type", "kind"])?.toLowerCase() ?? "create";
        if (action === "list") {
          status = 200;
          return json({ success: true, scope: requested, watches: engine.listWatches(requested) });
        }
        if (action === "intent") {
          const subject = str(payload, ["subject"]);
          const content = str(payload, ["content"]);
          if (!subject || !content) {
            throw new CortexError("invalid_request", "intent requires subject and content");
          }
          const intent = engine.createIntent(
            { scopeId: requested, subject, content, ttlMs: num(payload, ["ttlMs", "ttl_ms"]) ?? 86_400_000 },
            signer,
          );
          status = 201;
          return json({ success: true, scope: requested, intent }, 201);
        }
        if (action === "handoff") {
          const toPrincipal = str(payload, ["toPrincipal", "to_principal", "to"]);
          if (!toPrincipal) throw new CortexError("invalid_request", "handoff requires to_principal");
          const handoff = engine.createHandoff(
            {
              scopeId: requested,
              toPrincipal,
              beliefIds: strArray(payload, ["beliefIds", "belief_ids"]),
              ...(str(payload, ["note"]) ? { note: str(payload, ["note"]) as string } : {}),
            },
            signer,
          );
          status = 201;
          return json({ success: true, scope: requested, handoff }, 201);
        }
        const query = str(payload, ["query"]);
        if (!query) throw new CortexError("invalid_request", "watch query is required");
        const watch = engine.createWatch(
          { scopeId: requested, query, active: bool(payload, ["active"]) ?? true },
          signer,
        );
        status = 201;
        return json({ success: true, scope: requested, watch }, 201);
      }

      if (path === "/v1/scopes") {
        requireRole(authCtx, "reader");
        if (method === "GET" || method === "HEAD") {
          const scopes = engine
            .listScopes()
            .filter((scope) => scopeMatches(authCtx!.allowedScopes, scope.id));
          status = 200;
          return json({ success: true, scopes, count: scopes.length });
        }
        if (method === "POST") {
          requireWrite(authCtx);
          const payload = await readJson(request, limit);
          const name = str(payload, ["name", "title"]);
          if (!name) throw new CortexError("scope.invalid_name", "scope name is required");
          const id = str(payload, ["id", "scopeId", "scope_id"]);
          if (id) assertScopeAccess(authCtx, id);
          const kind = oneOf(str(payload, ["kind"]), SCOPE_KINDS, "kind") ?? "private";
          const scope = engine.createScope({ name, kind, ...(id ? { id } : {}) }, signer);
          if (!scopeMatches(authCtx.allowedScopes, scope.id)) {
            throw failClosedScope();
          }
          hubAudit(authCtx, scope.id, "hub.scope_create", scope.id, {
            route: "/v1/scopes",
            method: "POST",
            outcome: "allow",
          });
          status = 201;
          return json({ success: true, scope }, 201);
        }
        return methodNotAllowed(path, method);
      }

      if (path === "/v1/sync/export") {
        requireRole(authCtx, "reader");
        if (method !== "GET") return methodNotAllowed(path, method);
        const requested = scopeFrom(
          { scope: url.searchParams.get("scope") ?? url.searchParams.get("scope_id") ?? undefined },
          authCtx,
          options,
        );
        enforceReplicaAccess(replicaFor(request, authCtx), requested, { residency: true });
        const since = Math.max(0, Math.trunc(Number(url.searchParams.get("sinceSeq") ?? 0) || 0));
        const bundle = engine.exportSyncBundle(requested, since, signer);
        status = 200;
        return json({
          success: true,
          ...bundle,
          exporter: {
            principalId: signer.principalId,
            kind: signer.kind,
            publicKeyPem: signer.publicKeyPem,
            keyId: signer.keyId,
          },
        });
      }

      if (path === "/v1/sync/import") {
        requireWrite(authCtx);
        if (method !== "POST") return methodNotAllowed(path, method);
        const payload = await readJson(request, limit);
        const raw = payload["bundle"] ?? payload;
        const bundle = coerceSyncBundle(raw);
        assertScopeAccess(authCtx, bundle.scopeId);
        enforceReplicaAccess(replicaFor(request, authCtx), bundle.scopeId, { residency: true });
        for (const collection of [
          bundle.evidence,
          bundle.beliefs,
          bundle.tombstones,
          bundle.entities,
          bundle.derivations,
          bundle.relations,
          bundle.entityLinks,
        ]) {
          for (const entry of collection as unknown as Array<Record<string, unknown>>) {
            if (
              entry &&
              typeof entry === "object" &&
              typeof entry["scopeId"] === "string" &&
              entry["scopeId"] !== bundle.scopeId
            ) {
              throw new CortexError(
                "sync.scope_mismatch",
                "bundle contains nested records from another scope",
              );
            }
          }
        }
        const exporter = obj(payload, ["exporter"]);
        let peerRegistered = false;
        if (exporter) {
          const principalId = str(exporter, ["principalId", "principal_id"]);
          const publicKeyPem = str(exporter, ["publicKeyPem", "public_key_pem"]);
          const keyId = str(exporter, ["keyId", "key_id"]);
          const kind = str(exporter, ["kind"]);
          if (
            principalId &&
            publicKeyPem &&
            keyId &&
            kind &&
            bundle.signature &&
            (!bundle.exportedBy || bundle.exportedBy === principalId) &&
            !engine.getPrincipal(principalId)
          ) {
            const authorizedExporter =
              principalId === authCtx.principalId ||
              (authCtx.ownerPrincipalId !== undefined &&
                principalId === authCtx.ownerPrincipalId) ||
              principalId === signer.principalId;
            if (!authorizedExporter) {
              throw new HubAuthError(
                403,
                "sync.exporter_unauthorized",
                "exporter principal is not authorized",
              );
            }
            const { signature, ...body } = bundle;
            if (!verifySignature(canonicalize(body), signature, publicKeyPem)) {
              throw new CortexError("sync.invalid_signature", "bundle signature does not verify");
            }
            engine.registerPrincipal({
              principalId,
              kind: kind as PrincipalKeypair["kind"],
              publicKeyPem,
              privateKeyPem: "",
              keyId,
            });
            peerRegistered = true;
          } else if (principalId && !engine.getPrincipal(principalId)) {
            const authorizedExporter =
              principalId === authCtx.principalId ||
              (authCtx.ownerPrincipalId !== undefined &&
                principalId === authCtx.ownerPrincipalId) ||
              principalId === signer.principalId;
            if (!authorizedExporter) {
              throw new HubAuthError(
                403,
                "sync.exporter_unauthorized",
                "exporter principal is not authorized",
              );
            }
          }
        }
        const result = await engine.importSyncBundle(bundle, signer);
        hubAudit(authCtx, bundle.scopeId, "hub.sync_import", bundle.scopeId, {
          route: "/v1/sync/import",
          method: "POST",
          outcome: "allow",
        });
        status = 200;
        return json({ success: true, ...result, peerRegistered });
      }

      if (path === "/v1/sync/receipts") {
        if (method === "GET" || method === "HEAD") {
          requireReceiptReader(authCtx);
          const requested = scopeFrom(
            { scope: url.searchParams.get("scope") ?? url.searchParams.get("scope_id") ?? undefined },
            authCtx,
            options,
          );
          const stored = receipts.list(requested);
          status = 200;
          return json({ success: true, scopeId: requested, count: stored.length, receipts: stored });
        }
        if (method === "POST") {
          requireWrite(authCtx);
          const payload = await readJson(request, limit);
          const raw = payload["receipt"] ?? payload;
          const source = raw as JsonObject;
          for (const field of [
            "receiptId",
            "tombstoneId",
            "scopeId",
            "valueHash",
            "replicaId",
            "transport",
            "signedBy",
            "signature",
          ] as const) {
            if (typeof source[field] !== "string") {
              throw new CortexError("sync.invalid_receipt", `receipt.${field} is required`);
            }
          }
          const receipt = source as unknown as DeletionReceipt;
          assertScopeAccess(authCtx, receipt.scopeId);
          if (!engine.getPrincipal(receipt.signedBy)) {
            throw new CortexError("sync.unknown_principal", `unknown principal ${receipt.signedBy}`);
          }
          if (deletionReceiptId(receipt) !== receipt.receiptId) {
            throw new CortexError("sync.invalid_receipt", "receiptId is not its content address");
          }
          const principal = engine.getPrincipal(receipt.signedBy);
          if (!principal || !verifyDeletionReceipt(receipt, principal.publicKeyPem)) {
            throw new CortexError("sync.invalid_receipt_signature", "receipt signature is invalid");
          }
          // Receipt provenance: only a registered replica can submit a receipt,
          // and only its registered principal may sign it.
          const registered = compliance.getReplica(receipt.replicaId);
          if (!registered) {
            throw new HubAuthError(
              403,
              "replica_unknown",
              `replica ${receipt.replicaId} is not registered on this hub`,
              { replicaId: receipt.replicaId },
            );
          }
          if (registered.principalId !== receipt.signedBy) {
            throw new HubAuthError(
              403,
              "sync.receipt_principal_mismatch",
              `receipt for replica ${receipt.replicaId} must be signed by ${registered.principalId}, not ${receipt.signedBy}`,
              {
                replicaId: receipt.replicaId,
                signedBy: receipt.signedBy,
                expectedSigner: registered.principalId,
              },
            );
          }
          if (
            !registered.scopeIds.includes("*") &&
            !registered.scopeIds.includes(receipt.scopeId)
          ) {
            throw new HubAuthError(
              403,
              "sync.receipt_scope_forbidden",
              "replica is not registered for this scope",
            );
          }
          const scopedTombstones = engine.writeGateway.listTombstones(receipt.scopeId);
          if (!scopedTombstones.some((tombstone) => tombstone.id === receipt.tombstoneId)) {
            throw new CortexError(
              "sync.invalid_receipt",
              "receipt names a tombstone outside its scope",
            );
          }
          receipts.add(receipt);
          metrics.setSyncReceipts(receipts.size);
          // `hub.erasure_receipt`: a verified receipt from a registered replica
          // satisfies every outstanding deadline for that tombstone, and
          // restores `compliant` once nothing is overdue any more.
          const erasureRequestsSatisfied = compliance.recordReceipt({
            scopeId: receipt.scopeId,
            tombstoneId: receipt.tombstoneId,
            replicaId: receipt.replicaId,
            receiptId: receipt.receiptId,
            kind: "positive",
          });
          hubAudit(authCtx, receipt.scopeId, "hub.receipt_submit", receipt.tombstoneId, {
            route: "/v1/sync/receipts",
            method: "POST",
            outcome: "allow",
            receiptId: receipt.receiptId,
            replicaId: receipt.replicaId,
          });
          status = 201;
          return json(
            {
              success: true,
              stored: true,
              verified: true,
              scopeId: receipt.scopeId,
              receiptId: receipt.receiptId,
              signedBy: receipt.signedBy,
              erasureRequestsSatisfied,
            },
            201,
          );
        }
        return methodNotAllowed(path, method);
      }

      if (path === "/v1/verify") {
        if (
          authCtx.role !== "curator" &&
          authCtx.role !== "admin" &&
          authCtx.role !== "auditor"
        ) {
          throw new HubAuthError(403, "curator_required", "audit verification requires curator or admin");
        }
        if (method !== "POST" && method !== "GET") return methodNotAllowed(path, method);
        const result = engine.verifyAuditChain();
        status = 200;
        return json({ success: true, ...result });
      }

      if (path === "/mcp") {
        requireRole(authCtx, "reader");
        if (method !== "POST") return methodNotAllowed(path, method);
        // Replica attribution is resolved once; a bound key never lets the
        // header choose a different replica, and an unregistered binding fails
        // closed before any tool runs.
        const callerReplica = replicaFor(request, authCtx);
        // The caller's authorized scope inventory, resolved from the allowlist
        // (including `dept:*`-style patterns) against existing scopes. It both
        // clips the MCP handler and bounds wildcard/omitted fan-out checks.
        const callerScopes = authCtx.allowedScopes;
        const authorizedScopeIds = engine
          .listScopes()
          .map((scope) => scope.id)
          .filter((scopeId) => scopeMatches(callerScopes, scopeId));
        // Enforce the same scope allowlist inside JSON-RPC tool arguments.
        let cloneOk = true;
        let message: unknown;
        try {
          message = await request.clone().json();
        } catch {
          cloneOk = false;
        }
        if (!cloneOk) {
          throw new CortexError("invalid_json", "request body is not valid JSON");
        }
        {
          const messages = Array.isArray(message) ? message : [message];
          for (const entry of messages) {
            if (typeof entry !== "object" || entry === null) continue;
            const record = entry as JsonObject;
            const params = record["params"] as JsonObject | undefined;
            const name = typeof params?.["name"] === "string" ? (params["name"] as string) : undefined;
            const args = params?.["arguments"] as JsonObject | undefined;
            const messageMethod =
              typeof record["method"] === "string" ? (record["method"] as string) : undefined;
            // `resources/read` / subscribe name a scope or belief in `uri`; that
            // direct read surface is authorized and enforced exactly like a tool.
            if (
              (messageMethod === "resources/read" || messageMethod === "resources/subscribe") &&
              typeof params?.["uri"] === "string"
            ) {
              enforceMcpResourceAccess(
                authCtx,
                callerReplica,
                params["uri"] as string,
                authorizedScopeIds,
              );
            }
            if (name && name !== "cortex_recall") {
              requireWrite(authCtx);
            }
            const scopeArgs = mcpScopeArguments(args);
            // Explicit scopes (singular `scope_id` OR plural `scope_ids`)
            // must each be authorized and compliant — for every tool.
            for (const scopeId of scopeArgs.explicit) {
              assertScopeAccess(authCtx, scopeId);
              enforceReplicaAccess(callerReplica, scopeId);
            }
            if (name && MCP_SCOPE_TOOLS.has(name)) {
              // A write tool ignores `scope_ids` and falls back to the default
              // scope when no singular scope_id is given; check that target.
              if (str(args ?? {}, ["scope_id", "scopeId", "scope"]) === undefined) {
                enforceReplicaAccess(
                  callerReplica,
                  options.defaultScopeId ?? DEFAULT_PRIVATE_SCOPE_ID,
                );
              }
              // `"*"` or an omitted selector fans out to every authorized
              // scope: the replica must be compliant on all of them.
              if (scopeArgs.wildcard || !scopeArgs.provided) {
                for (const scopeId of authorizedScopeIds) {
                  enforceReplicaAccess(callerReplica, scopeId);
                }
              }
            }
            // By-id targets resolve their own scope: `cortex_work id=…`,
            // `cortex_graph`/`cortex_forget` belief_id/evidence_id and
            // `cortex_watch` watch ids must be authorized and enforced on the
            // real scope, never the declared one.
            const declaredScope = str(args ?? {}, ["scope_id", "scopeId", "scope"]);
            const byIdTargets = mcpByIdTargets(name, args);
            for (const target of byIdTargets) {
              if (!scopeMatches(authCtx.allowedScopes, target.scopeId)) {
                throw failClosedScope();
              }
              enforceReplicaAccess(callerReplica, target.scopeId);
              if (
                declaredScope !== undefined &&
                declaredScope !== "*" &&
                declaredScope !== target.scopeId
              ) {
                throw failClosedScope();
              }
            }
            const byIdFields: Array<[string, string[]]> =
              name === "cortex_work"
                ? [["work_order_id", ["id", "work_order_id", "workOrderId"]]]
                : name === "cortex_graph" || name === "cortex_forget"
                  ? [
                      ["belief_id", ["belief_id", "beliefId"]],
                      ["evidence_id", ["evidence_id", "evidenceId"]],
                    ]
                  : name === "cortex_watch"
                    ? [["watch_id", ["watch_id", "watchId", "id"]]]
                    : [];
            for (const [field, keys] of byIdFields) {
              const supplied = str(args ?? {}, keys);
              if (supplied !== undefined && !byIdTargets.some((target) => target.field === field)) {
                throw failClosedScope();
              }
            }
          }
        }
        const response = await mcpHandlerFor(authorizedScopeIds)(request);
        status = response.status;
        return response;
      }

      status = 404;
      return json({ success: false, error: `no route for ${method} ${path}`, code: "not_found" }, 404);
    } catch (error) {
      const response = failure(error);
      status = response.status;
      return response;
    } finally {
      const elapsedMs = Math.max(0, now() - startedAt);
      metrics.observeRequest(route, method, status);
      options.onRequest?.({
        method,
        path,
        route,
        status,
        elapsedMs,
        ...(authCtx ? { principalId: authCtx.principalId, role: authCtx.role } : {}),
        ...(authCtx?.keyId ? { keyId: authCtx.keyId } : {}),
      });
    }
  }

  let server: { stop(force?: boolean): void; port: number; hostname: string } | undefined;

  return {
    engine,
    signer,
    auth,
    metrics,
    rateLimiter: auth.rateLimiter,
    handle,
    async listen(port = 0, host = "127.0.0.1") {
      const bun = (globalThis as { Bun?: { serve(options: unknown): typeof server } }).Bun;
      if (!bun) {
        throw new Error("createTeamHub.listen requires the Bun runtime; use handle(request) elsewhere");
      }
      server = bun.serve({ port, hostname: host, fetch: handle });
      const address = typeof server?.hostname === "string" ? server.hostname : host;
      const actualPort = server?.port ?? port;
      return { url: `http://${address}:${actualPort}`, host: address, port: actualPort };
    },
    async close() {
      server?.stop(true);
      server = undefined;
    },
  };
}

/** Re-exported so tests can assert the Prometheus body without a network hop. */
export { parsePrometheus, HubMetrics };
