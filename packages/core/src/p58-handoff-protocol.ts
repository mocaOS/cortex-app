/**
 * Wave 58 §5 (spec 24 §5) — transport-neutral cross-harness handoff protocol.
 *
 * One portable, pure contract shared by Pi and Hermes clients and their
 * daemon/HTTP edges. Nothing here constructs a transport, reads a clock or
 * touches storage; every input and output is plain JSON-serializable data and
 * caller inputs are never mutated.
 *
 * The module owns four cooperating seams:
 *
 *  1. Portable task identity — `derivePortableTaskKey()` normalizes a local
 *     repository root (optionally resolved from a supplied cwd) or a git
 *     remote URL (scheme/user/port-insensitive) plus branch/task slug and
 *     scopeId into one deterministic, content-free key. Two working
 *     directories or machines on the same project derive the same key, and
 *     raw paths, URLs, credentials and branch names never appear in it.
 *
 *  2. Scoped recipient grants — `createRecipientGrantRequest()` builds a
 *     bounded-TTL grant naming exactly one sender and one explicit recipient
 *     (or named target principal) in exactly one scopeId, with approval
 *     authority explicitly retained by the sender. `validateRecipientGrant()`
 *     verifies shape, authority flags, scope/task binding, current recipient,
 *     revocation and expiry before any evidence is shown.
 *
 *  3. Resumable delivery cursor + explicit acknowledgment — delivery records
 *     and per-recipient cursors persist as plain JSON; delivery alone never
 *     advances a cursor. `advanceDeliveryCursor()` handles delivery,
 *     duplicate replay, explicit acknowledgment, dismissal and contiguous
 *     cursor advancement. `planRedeliveryOnCrash()` plans safe redelivery of
 *     unacknowledged work after a crash. `shouldEmitChangeWarning()` enforces
 *     at-most-once warning display per
 *     `(scopeId, taskKey, recipientPrincipalId, decisionRevision, actionKind)`
 *     so crash-before-ack redelivery never repeats an already-displayed
 *     warning while a changed decisionRevision emits a fresh one.
 *
 *  4. Old-daemon compatibility — `negotiateContinuityCapabilities()` maps
 *     HTTP 404/501 responses or a missing continuity capability flag to the
 *     exact typed degradation `{ supported: false, reason:
 *     "legacy_daemon_unsupported" }`, returning no echoed body fields or
 *     secrets and never mutating caller inputs.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import {
  negotiateContinuityCapabilities as negotiateContinuityContractCapabilities,
  type ContinuityCapabilities,
  type ContinuitySourceRef,
} from "./continuity-contract.ts";

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isOpaqueId(value: unknown, maxLength = 128): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxLength &&
    value.trim() === value
  );
}

// ---------------------------------------------------------------------------
// 1. Portable task key derivation
// ---------------------------------------------------------------------------

export const PORTABLE_TASK_KEY_SCHEMA = "cortex/portable-task-key@1" as const;
export const PORTABLE_TASK_KEY_PREFIX = "cortex/task-key@1:" as const;

export interface PortableTaskKeyInput {
  /**
   * Repository root path or git remote URL. Relative local paths are resolved
   * against `cwd` when supplied; without `cwd` they are normalized lexically.
   * Remote URLs lose scheme, transport user/credentials, default port, query,
   * fragment and `.git` suffix so https, ssh and scp-like spellings match.
   */
  repoRootOrRemote: string;
  /** Branch name or task slug; `refs/heads/` and redundant slashes normalize. */
  branchOrTaskSlug: string;
  /** Exactly one scope ID; included in the hashed key material. */
  scopeId: string;
  /** Optional caller working directory for relative local repository paths. */
  cwd?: string;
}

export interface NormalizedPortableTaskKeyParts {
  repoKind: "remote" | "local";
  /** Normalized but still human-readable repo identity (never embedded in key). */
  repo: string;
  branchOrTaskSlug: string;
  scopeId: string;
}

type RepoIdentity = { kind: "remote" | "local"; value: string };

function collapseLocalPath(raw: string): string {
  let value = raw.trim().replace(/\\/gu, "/");
  const driveMatch = /^([A-Za-z]):(?:\/|$)/u.exec(value);
  let drive = "";
  if (driveMatch !== null) {
    drive = `${driveMatch[1]!.toLowerCase()}:`;
    value = value.slice(2);
  }
  const absolute = value.startsWith("/");
  const segments: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      const last = segments[segments.length - 1];
      if (last !== undefined && last !== "..") segments.pop();
      else if (!absolute && drive === "") segments.push("..");
    } else {
      segments.push(part);
    }
  }
  if (drive !== "") return `${drive}/${segments.join("/")}`;
  if (absolute) return `/${segments.join("/")}`;
  return segments.length > 0 ? segments.join("/") : ".";
}

function normalizeRemotePath(rawPath: string): string {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    decoded = rawPath;
  }
  let path = decoded.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/");
  path = path.replace(/^\/+/u, "").replace(/\/+$/u, "");
  if (/\.git$/iu.test(path)) path = path.slice(0, -4);
  path = path.replace(/\/+$/u, "");
  return path.toLowerCase();
}

function parseRemoteIdentity(rawInput: string): RepoIdentity | null {
  const raw = rawInput.trim().replace(/[?#].*$/u, "");
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/u.exec(raw);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]!.toLowerCase().replace(/^git\+/u, "");
    const rest = schemeMatch[2]!;
    if (scheme === "file") {
      let filePath = rest;
      if (!filePath.startsWith("/")) {
        const slash = filePath.indexOf("/");
        if (slash === -1) return null;
        filePath = filePath.slice(slash);
      }
      try {
        filePath = decodeURIComponent(filePath);
      } catch {
        // keep raw path when malformed percent escapes appear
      }
      if (!filePath.startsWith("/")) filePath = `/${filePath}`;
      return { kind: "local", value: collapseLocalPath(filePath) };
    }
    const slashIndex = rest.indexOf("/");
    const authority = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
    const pathPart = slashIndex === -1 ? "" : rest.slice(slashIndex + 1);
    const hostPart = authority.includes("@")
      ? authority.slice(authority.lastIndexOf("@") + 1)
      : authority;
    let host = hostPart;
    let port = "";
    if (hostPart.startsWith("[")) {
      const close = hostPart.indexOf("]");
      if (close !== -1) {
        host = hostPart.slice(0, close + 1);
        if (hostPart[close + 1] === ":") port = hostPart.slice(close + 2);
      }
    } else if (hostPart.includes(":")) {
      const idx = hostPart.lastIndexOf(":");
      host = hostPart.slice(0, idx);
      port = hostPart.slice(idx + 1);
    }
    host = host.toLowerCase();
    const defaultPorts = new Set(["", "22", "80", "443", "9418"]);
    const hostKey = defaultPorts.has(port) ? host : `${host}:${port}`;
    const normalizedPath = normalizeRemotePath(pathPart);
    if (hostKey === "" || normalizedPath === "") return null;
    return { kind: "remote", value: `${hostKey}/${normalizedPath}` };
  }
  const scpMatch = /^[^@\s/:]+@([^:\s/]+):(.+)$/u.exec(raw);
  if (scpMatch !== null) {
    const host = scpMatch[1]!.toLowerCase();
    const normalizedPath = normalizeRemotePath(scpMatch[2]!);
    if (host === "" || normalizedPath === "") return null;
    return { kind: "remote", value: `${host}/${normalizedPath}` };
  }
  return null;
}

function normalizeBranchOrTaskSlug(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("derivePortableTaskKey: branchOrTaskSlug must be a string");
  }
  let slug = value.trim().replace(/\\/gu, "/");
  slug = slug
    .replace(/^refs\/heads\//iu, "")
    .replace(/^refs\/remotes\/origin\//iu, "")
    .replace(/\/{2,}/gu, "/")
    .replace(/^\/+|\/+$/gu, "");
  slug = slug.trim().replace(/\s+/gu, "-");
  if (slug === "" || slug === "." || slug === ".." || slug === "*") {
    throw new TypeError(
      "derivePortableTaskKey: branchOrTaskSlug must name a branch or task",
    );
  }
  return slug;
}

function normalizeTaskScopeId(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("derivePortableTaskKey: scopeId must be a string");
  }
  const scopeId = value.trim();
  if (
    scopeId.length === 0 ||
    scopeId.length > 128 ||
    scopeId === "*" ||
    scopeId.includes(",")
  ) {
    throw new TypeError(
      "derivePortableTaskKey: scopeId must name exactly one scope",
    );
  }
  return scopeId;
}

/**
 * Normalize the portable task-key inputs. Exposed so callers can inspect the
 * normalized repo identity; the task key itself hashes these parts.
 */
export function normalizePortableTaskKeyParts(
  input: PortableTaskKeyInput,
): NormalizedPortableTaskKeyParts {
  if (!isPlainObject(input)) {
    throw new TypeError("derivePortableTaskKey: input must be an object");
  }
  const rawRepo = input.repoRootOrRemote;
  if (!isNonEmptyString(rawRepo)) {
    throw new TypeError(
      "derivePortableTaskKey: repoRootOrRemote must be a non-empty string",
    );
  }
  let repoIdentity = parseRemoteIdentity(rawRepo);
  if (repoIdentity === null) {
    let rawPath = rawRepo.trim().replace(/\\/gu, "/");
    const isAbsolute =
      rawPath.startsWith("/") || /^[A-Za-z]:\//u.test(rawPath);
    if (!isAbsolute && input.cwd !== undefined) {
      if (!isNonEmptyString(input.cwd)) {
        throw new TypeError("derivePortableTaskKey: cwd must be a non-empty string");
      }
      const cwd = collapseLocalPath(input.cwd);
      rawPath = `${cwd}/${rawPath}`;
    }
    const normalized = collapseLocalPath(rawPath);
    if (normalized === "" || normalized === ".") {
      throw new TypeError(
        "derivePortableTaskKey: repoRootOrRemote must identify a repository",
      );
    }
    repoIdentity = { kind: "local", value: normalized };
  }
  return {
    repoKind: repoIdentity.kind,
    repo: repoIdentity.value,
    branchOrTaskSlug: normalizeBranchOrTaskSlug(input.branchOrTaskSlug),
    scopeId: normalizeTaskScopeId(input.scopeId),
  };
}

/**
 * Derive one deterministic, content-free task key from
 * `{ repoRootOrRemote, branchOrTaskSlug, scopeId }`. Equivalent local roots
 * (including across working directories) and equivalent git remote spellings
 * yield the same key; a different scope, branch/task or repository yields a
 * different key. The returned value contains only a version prefix and SHA-256
 * digest, never raw path, remote, credential, branch or scope text.
 */
export function derivePortableTaskKey(input: PortableTaskKeyInput): string {
  const parts = normalizePortableTaskKeyParts(input);
  const digest = sha256Hex(
    canonicalize({
      schema: PORTABLE_TASK_KEY_SCHEMA,
      repoKind: parts.repoKind,
      repo: parts.repo,
      branchOrTaskSlug: parts.branchOrTaskSlug,
      scopeId: parts.scopeId,
    }),
  );
  return `${PORTABLE_TASK_KEY_PREFIX}${digest}`;
}

// ---------------------------------------------------------------------------
// 2. Scoped recipient grants (explicit sender != recipient, bounded TTL)
// ---------------------------------------------------------------------------

export const RECIPIENT_GRANT_SCHEMA = "cortex/recipient-grant@1" as const;
export const RECIPIENT_GRANT_MAX_ID_LENGTH = 128;
/** Default grant lifetime when the caller supplies no TTL. */
export const RECIPIENT_GRANT_DEFAULT_TTL_MS = 15 * 60_000;
/** Hard upper bound on a recipient grant lifetime (24 hours). */
export const RECIPIENT_GRANT_MAX_TTL_MS = 24 * 60 * 60_000;

export type RecipientGrantApprovalAuthority = "sender_retained";

export interface RecipientGrant {
  schema: typeof RECIPIENT_GRANT_SCHEMA;
  grantId: string;
  scopeId: string;
  senderPrincipalId: string;
  recipientPrincipalId: string;
  taskKey?: string;
  issuedAt: number;
  expiresAt: number;
  ttlMs: number;
  /** Literal: a recipient grant never transfers approval authority. */
  approvalAuthorityTransferred: false;
  approvalAuthority: RecipientGrantApprovalAuthority;
  purpose: "handoff_delivery_only";
  canApprove: false;
  /** Optional revocation instant; revocation is effective at `now >= revokedAt`. */
  revokedAt?: number;
}

export interface RecipientGrantRequestInput {
  scopeId: string;
  /** Explicit sender principal; `sender` is accepted as an alias. */
  senderPrincipalId?: string;
  sender?: string;
  /** Explicit recipient principal; aliases name the same target principal. */
  recipientPrincipalId?: string;
  recipient?: string;
  targetPrincipalId?: string;
  /** Optional portable task key binding. */
  taskKey?: string;
  /** UTC milliseconds when the grant is issued (`issuedAt` alias). */
  now?: number;
  issuedAt?: number;
  /** Bounded lifetime; defaults to RECIPIENT_GRANT_DEFAULT_TTL_MS. */
  ttlMs?: number;
  /** Alternative absolute expiry, bounded by RECIPIENT_GRANT_MAX_TTL_MS. */
  expiresAt?: number;
}

export type RecipientGrantRejectionReason =
  | "invalid_grant"
  | "invalid_context"
  | "scope_mismatch"
  | "task_mismatch"
  | "wrong_recipient"
  | "revoked"
  | "expired"
  | "not_yet_valid"
  | "approval_authority_transferred";

export type RecipientGrantValidationResult =
  | {
      ok: true;
      grant: RecipientGrant;
      scopeId: string;
      senderPrincipalId: string;
      recipientPrincipalId: string;
      taskKey?: string;
      expiresAt: number;
      approvalAuthorityTransferred: false;
      transfersApprovalAuthority: false;
    }
  | {
      ok: false;
      reason: RecipientGrantRejectionReason;
      /** Alias of `reason` for callers that branch on a rejection code. */
      code: RecipientGrantRejectionReason;
      field?: string;
      message: string;
    };

export interface RecipientGrantVerificationContext {
  /** Caller-supplied UTC milliseconds; the only time source. */
  now: number;
  /** Optional expected scope; must equal the grant scope. */
  scopeId?: string;
  expectedScopeId?: string;
  /** Optional expected task; must equal the grant task when both are set. */
  taskKey?: string;
  expectedTaskKey?: string;
  /** Expected recipient principal (aliases accepted). */
  recipientPrincipalId?: string;
  targetPrincipalId?: string;
  expectedRecipientPrincipalId?: string;
  callerPrincipalId?: string;
  /** Revocation inputs: current principal, grant or explicit revocation time. */
  revoked?: boolean;
  revokedAt?: number;
  revokedPrincipalIds?: readonly string[];
  revokedGrantIds?: readonly string[];
}

const RECIPIENT_GRANT_KEYS = [
  "schema",
  "grantId",
  "scopeId",
  "senderPrincipalId",
  "recipientPrincipalId",
  "taskKey",
  "issuedAt",
  "expiresAt",
  "ttlMs",
  "approvalAuthorityTransferred",
  "approvalAuthority",
  "purpose",
  "canApprove",
  "revokedAt",
] as const;

function grantReject(
  reason: RecipientGrantRejectionReason,
  message: string,
  field?: string,
): Extract<RecipientGrantValidationResult, { ok: false }> {
  return {
    ok: false,
    reason,
    code: reason,
    ...(field !== undefined ? { field } : {}),
    message,
  };
}

function normalizeGrantPrincipal(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`createRecipientGrantRequest: ${field} must be a string`);
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > RECIPIENT_GRANT_MAX_ID_LENGTH ||
    trimmed === "*" ||
    trimmed === "all" ||
    trimmed === "any" ||
    /[\s,]/u.test(trimmed)
  ) {
    throw new TypeError(
      `createRecipientGrantRequest: ${field} must name one explicit principal`,
    );
  }
  return trimmed;
}

function normalizeGrantScope(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("createRecipientGrantRequest: scopeId must be a string");
  }
  const scopeId = value.trim();
  if (
    scopeId.length === 0 ||
    scopeId.length > 128 ||
    scopeId === "*" ||
    scopeId.includes(",")
  ) {
    throw new TypeError(
      "createRecipientGrantRequest: scopeId must name exactly one scope",
    );
  }
  return scopeId;
}

function normalizeGrantTaskKey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError("createRecipientGrantRequest: taskKey must be a string");
  }
  const taskKey = value.trim();
  if (taskKey.length === 0 || taskKey.length > 256 || /\s/u.test(taskKey)) {
    throw new TypeError(
      "createRecipientGrantRequest: taskKey must be a non-empty opaque key",
    );
  }
  return taskKey;
}

function recipientGrantBody(input: {
  scopeId: string;
  senderPrincipalId: string;
  recipientPrincipalId: string;
  taskKey?: string;
  issuedAt: number;
  expiresAt: number;
  ttlMs: number;
}) {
  return {
    schema: RECIPIENT_GRANT_SCHEMA,
    scopeId: input.scopeId,
    senderPrincipalId: input.senderPrincipalId,
    recipientPrincipalId: input.recipientPrincipalId,
    ...(input.taskKey !== undefined ? { taskKey: input.taskKey } : {}),
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    ttlMs: input.ttlMs,
    approvalAuthorityTransferred: false as const,
    approvalAuthority: "sender_retained" as const,
    purpose: "handoff_delivery_only" as const,
    canApprove: false as const,
  };
}

function recipientGrantId(body: ReturnType<typeof recipientGrantBody>): string {
  return `rgrant_${sha256Hex(canonicalize(body)).slice(0, 32)}`;
}

/**
 * Build a deterministic, scoped recipient grant payload. The grant names one
 * explicit sender and one different explicit recipient (or named target
 * principal), binds one scopeId, bounds TTL to `RECIPIENT_GRANT_MAX_TTL_MS`
 * and always records `approvalAuthorityTransferred: false`.
 */
export function createRecipientGrantRequest(
  input: RecipientGrantRequestInput,
): RecipientGrant {
  if (!isPlainObject(input)) {
    throw new TypeError("createRecipientGrantRequest: input must be an object");
  }
  const scopeId = normalizeGrantScope(input.scopeId);

  const senderCandidates: string[] = [];
  if (input.senderPrincipalId !== undefined) {
    senderCandidates.push(
      normalizeGrantPrincipal(input.senderPrincipalId, "senderPrincipalId"),
    );
  }
  if (input.sender !== undefined) {
    senderCandidates.push(normalizeGrantPrincipal(input.sender, "sender"));
  }
  if (senderCandidates.length === 0) {
    throw new TypeError(
      "createRecipientGrantRequest: senderPrincipalId is required",
    );
  }
  if (new Set(senderCandidates).size > 1) {
    throw new TypeError(
      "createRecipientGrantRequest: conflicting sender principals",
    );
  }
  const senderPrincipalId = senderCandidates[0]!;

  const recipientCandidates: string[] = [];
  if (input.recipientPrincipalId !== undefined) {
    recipientCandidates.push(
      normalizeGrantPrincipal(
        input.recipientPrincipalId,
        "recipientPrincipalId",
      ),
    );
  }
  if (input.recipient !== undefined) {
    recipientCandidates.push(
      normalizeGrantPrincipal(input.recipient, "recipient"),
    );
  }
  if (input.targetPrincipalId !== undefined) {
    recipientCandidates.push(
      normalizeGrantPrincipal(input.targetPrincipalId, "targetPrincipalId"),
    );
  }
  if (recipientCandidates.length === 0) {
    throw new TypeError(
      "createRecipientGrantRequest: recipientPrincipalId (named target principal) is required",
    );
  }
  if (new Set(recipientCandidates).size > 1) {
    throw new TypeError(
      "createRecipientGrantRequest: conflicting recipient principals",
    );
  }
  const recipientPrincipalId = recipientCandidates[0]!;
  if (senderPrincipalId === recipientPrincipalId) {
    throw new TypeError(
      "createRecipientGrantRequest: sender and recipient principals must differ",
    );
  }

  const taskKey = normalizeGrantTaskKey(input.taskKey);
  const issuedAt = input.issuedAt ?? input.now;
  if (!isSafeNonNegativeInt(issuedAt)) {
    throw new TypeError(
      "createRecipientGrantRequest: issuedAt/now must be UTC milliseconds",
    );
  }
  let ttlMs: number | undefined;
  if (input.ttlMs !== undefined) {
    if (
      !isSafePositiveInt(input.ttlMs) ||
      input.ttlMs > RECIPIENT_GRANT_MAX_TTL_MS
    ) {
      throw new TypeError(
        `createRecipientGrantRequest: ttlMs must be 1..${RECIPIENT_GRANT_MAX_TTL_MS}`,
      );
    }
    ttlMs = input.ttlMs;
  }
  if (input.expiresAt !== undefined) {
    if (!isSafeNonNegativeInt(input.expiresAt)) {
      throw new TypeError(
        "createRecipientGrantRequest: expiresAt must be UTC milliseconds",
      );
    }
    const difference = input.expiresAt - issuedAt;
    if (difference <= 0 || difference > RECIPIENT_GRANT_MAX_TTL_MS) {
      throw new TypeError(
        `createRecipientGrantRequest: expiresAt must be within 1..${RECIPIENT_GRANT_MAX_TTL_MS} ms of issuedAt`,
      );
    }
    if (ttlMs !== undefined && difference !== ttlMs) {
      throw new TypeError(
        "createRecipientGrantRequest: expiresAt conflicts with ttlMs",
      );
    }
    ttlMs = difference;
  }
  const resolvedTtl = ttlMs ?? RECIPIENT_GRANT_DEFAULT_TTL_MS;
  const expiresAt = issuedAt + resolvedTtl;
  const body = recipientGrantBody({
    scopeId,
    senderPrincipalId,
    recipientPrincipalId,
    ...(taskKey !== undefined ? { taskKey } : {}),
    issuedAt,
    expiresAt,
    ttlMs: resolvedTtl,
  });
  return { ...body, grantId: recipientGrantId(body) };
}

function parseVerificationNow(context: unknown): number | null {
  if (typeof context === "number") {
    return isSafeNonNegativeInt(context) ? context : null;
  }
  if (!isPlainObject(context)) return null;
  return isSafeNonNegativeInt(context.now) ? context.now : null;
}

/**
 * Verify a recipient grant before evidence is shown or an action is taken.
 * Rejects wrong recipients, scope/task mismatches, revoked access, expiry
 * (`now >= expiresAt`), not-yet-valid grants and any payload that claims to
 * transfer approval authority. Pure and fail-closed; never mutates inputs.
 */
export function validateRecipientGrant(
  grantInput: unknown,
  contextInput: RecipientGrantVerificationContext | number,
): RecipientGrantValidationResult {
  const now = parseVerificationNow(contextInput);
  if (now === null) {
    return grantReject(
      "invalid_context",
      "grant verification requires caller-supplied UTC milliseconds `now`",
      "now",
    );
  }
  if (!isPlainObject(grantInput)) {
    return grantReject("invalid_grant", "grant must be an object");
  }
  const unknownKey = Object.keys(grantInput).find(
    (key) => !(RECIPIENT_GRANT_KEYS as readonly string[]).includes(key),
  );
  if (unknownKey !== undefined) {
    return grantReject(
      "invalid_grant",
      `unknown grant field: ${unknownKey}`,
      unknownKey,
    );
  }
  if (grantInput.schema !== RECIPIENT_GRANT_SCHEMA) {
    return grantReject(
      "invalid_grant",
      `grant schema must be ${RECIPIENT_GRANT_SCHEMA}`,
      "schema",
    );
  }
  if (!isOpaqueId(grantInput.grantId, 128)) {
    return grantReject("invalid_grant", "grantId must be an opaque id", "grantId");
  }
  if (
    !isOpaqueId(grantInput.scopeId) ||
    grantInput.scopeId === "*" ||
    grantInput.scopeId.includes(",")
  ) {
    return grantReject(
      "invalid_grant",
      "scopeId must name exactly one scope",
      "scopeId",
    );
  }
  if (!isOpaqueId(grantInput.senderPrincipalId)) {
    return grantReject(
      "invalid_grant",
      "senderPrincipalId must be an opaque id",
      "senderPrincipalId",
    );
  }
  if (!isOpaqueId(grantInput.recipientPrincipalId)) {
    return grantReject(
      "invalid_grant",
      "recipientPrincipalId must be an opaque id",
      "recipientPrincipalId",
    );
  }
  if (grantInput.senderPrincipalId === grantInput.recipientPrincipalId) {
    return grantReject(
      "wrong_recipient",
      "sender and recipient principals must differ",
      "recipientPrincipalId",
    );
  }
  if (
    grantInput.taskKey !== undefined &&
    (typeof grantInput.taskKey !== "string" ||
      grantInput.taskKey.length === 0 ||
      grantInput.taskKey.length > 256 ||
      /\s/u.test(grantInput.taskKey))
  ) {
    return grantReject("invalid_grant", "taskKey must be an opaque key", "taskKey");
  }
  if (
    !isSafeNonNegativeInt(grantInput.issuedAt) ||
    !isSafeNonNegativeInt(grantInput.expiresAt) ||
    !isSafePositiveInt(grantInput.ttlMs) ||
    grantInput.ttlMs > RECIPIENT_GRANT_MAX_TTL_MS ||
    grantInput.expiresAt !== grantInput.issuedAt + grantInput.ttlMs
  ) {
    return grantReject(
      "invalid_grant",
      `grant TTL must be 1..${RECIPIENT_GRANT_MAX_TTL_MS} and match issuedAt/expiresAt`,
      "ttlMs",
    );
  }
  if (
    grantInput.revokedAt !== undefined &&
    !isSafeNonNegativeInt(grantInput.revokedAt)
  ) {
    return grantReject(
      "invalid_grant",
      "revokedAt must be UTC milliseconds",
      "revokedAt",
    );
  }
  if (
    grantInput.approvalAuthorityTransferred !== false ||
    grantInput.approvalAuthority !== "sender_retained" ||
    grantInput.purpose !== "handoff_delivery_only" ||
    grantInput.canApprove !== false
  ) {
    return grantReject(
      "approval_authority_transferred",
      "a recipient grant never transfers approval authority",
      "approvalAuthorityTransferred",
    );
  }
  const body = recipientGrantBody({
    scopeId: grantInput.scopeId,
    senderPrincipalId: grantInput.senderPrincipalId,
    recipientPrincipalId: grantInput.recipientPrincipalId,
    ...(grantInput.taskKey !== undefined ? { taskKey: grantInput.taskKey } : {}),
    issuedAt: grantInput.issuedAt,
    expiresAt: grantInput.expiresAt,
    ttlMs: grantInput.ttlMs,
  });
  if (grantInput.grantId !== recipientGrantId(body)) {
    return grantReject(
      "invalid_grant",
      "grantId does not match the grant payload",
      "grantId",
    );
  }

  const context: Record<string, unknown> = isPlainObject(contextInput)
    ? contextInput
    : {};
  const expectedScopeRaw = context.scopeId ?? context.expectedScopeId;
  if (expectedScopeRaw !== undefined) {
    if (!isNonEmptyString(expectedScopeRaw)) {
      return grantReject(
        "invalid_context",
        "expected scopeId must be a non-empty string",
        "scopeId",
      );
    }
    if (expectedScopeRaw.trim() !== grantInput.scopeId) {
      return grantReject(
        "scope_mismatch",
        "grant is scoped to a different scopeId",
        "scopeId",
      );
    }
  }
  const expectedTaskRaw = context.taskKey ?? context.expectedTaskKey;
  if (expectedTaskRaw !== undefined && grantInput.taskKey !== undefined) {
    if (
      typeof expectedTaskRaw !== "string" ||
      expectedTaskRaw.trim() !== grantInput.taskKey
    ) {
      return grantReject(
        "task_mismatch",
        "grant is bound to a different taskKey",
        "taskKey",
      );
    }
  }
  const expectedRecipients: string[] = [];
  for (const candidate of [
    context.recipientPrincipalId,
    context.targetPrincipalId,
    context.expectedRecipientPrincipalId,
    context.callerPrincipalId,
  ]) {
    if (candidate === undefined) continue;
    if (typeof candidate !== "string" || candidate.trim().length === 0) {
      return grantReject(
        "invalid_context",
        "expected recipient principal must be a non-empty string",
        "recipientPrincipalId",
      );
    }
    expectedRecipients.push(candidate.trim());
  }
  for (const expectedRecipient of expectedRecipients) {
    if (expectedRecipient !== grantInput.recipientPrincipalId) {
      return grantReject(
        "wrong_recipient",
        "caller is not the named recipient principal of this grant",
        "recipientPrincipalId",
      );
    }
  }

  const revokedPrincipalIds = Array.isArray(context.revokedPrincipalIds)
    ? context.revokedPrincipalIds.filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  const revokedGrantIds = Array.isArray(context.revokedGrantIds)
    ? context.revokedGrantIds.filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  const contextRevokedAt = isSafeNonNegativeInt(context.revokedAt)
    ? context.revokedAt
    : undefined;
  const grantRevokedAt = isSafeNonNegativeInt(grantInput.revokedAt)
    ? grantInput.revokedAt
    : undefined;
  const revoked =
    context.revoked === true ||
    revokedGrantIds.includes(grantInput.grantId) ||
    revokedPrincipalIds.includes(grantInput.recipientPrincipalId) ||
    revokedPrincipalIds.includes(grantInput.senderPrincipalId) ||
    (contextRevokedAt !== undefined && contextRevokedAt <= now) ||
    (grantRevokedAt !== undefined && grantRevokedAt <= now);
  if (revoked) {
    return grantReject(
      "revoked",
      "recipient access was revoked for this grant",
      "recipientPrincipalId",
    );
  }
  if (now < grantInput.issuedAt) {
    return grantReject(
      "not_yet_valid",
      "grant is not valid yet at the supplied clock",
      "issuedAt",
    );
  }
  if (now >= grantInput.expiresAt) {
    return grantReject("expired", "recipient grant has expired", "expiresAt");
  }

  return {
    ok: true,
    grant: cloneJson({
      ...body,
      grantId: grantInput.grantId,
      ...(grantRevokedAt !== undefined ? { revokedAt: grantRevokedAt } : {}),
    }),
    scopeId: grantInput.scopeId,
    senderPrincipalId: grantInput.senderPrincipalId,
    recipientPrincipalId: grantInput.recipientPrincipalId,
    ...(grantInput.taskKey !== undefined ? { taskKey: grantInput.taskKey } : {}),
    expiresAt: grantInput.expiresAt,
    approvalAuthorityTransferred: false,
    transfersApprovalAuthority: false,
  };
}

// ---------------------------------------------------------------------------
// 3. Resumable cursor + explicit acknowledgment + idempotent warning display
// ---------------------------------------------------------------------------

export const HANDOFF_DELIVERY_SCHEMA = "cortex/handoff-delivery@1" as const;
export const HANDOFF_DELIVERY_STATE_VERSION = 1 as const;
export const HANDOFF_MAX_SOURCE_REFS = 32;

/** References only (never copied conclusions or raw tool output). */
export type HandoffSourceRef = ContinuitySourceRef;

export interface HandoffWarningQuery {
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  decisionRevision: string;
  actionKind: string;
}

/** Stable at-most-once warning slot key for one five-tuple. */
export function handoffWarningDedupKey(query: HandoffWarningQuery): string {
  return sha256Hex(
    canonicalize({
      schema: "cortex/handoff-warning@1",
      scopeId: query.scopeId,
      taskKey: query.taskKey,
      recipientPrincipalId: query.recipientPrincipalId,
      decisionRevision: query.decisionRevision,
      actionKind: query.actionKind,
    }),
  );
}

export interface HandoffDeliveryRecord {
  sequence: number;
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  senderPrincipalId: string;
  decisionRevision: string;
  actionKind: string;
  sourceRefs: HandoffSourceRef[];
  payloadDigest: string;
  deliveredAt: number;
  acknowledged: boolean;
  acknowledgedAt?: number;
  /** Contiguous cursor at this record's original acknowledgment. */
  acknowledgedCursor?: number;
  warningKey: string;
  /** True when this delivery consumed/displayed its warning slot. */
  warningShown: boolean;
  warningShownAt?: number;
}

export interface HandoffCursorEntry {
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  /** Last contiguously acknowledged sequence; 0 before any acknowledgment. */
  cursor: number;
  lastAcknowledgedRevision: string | null;
  verifiedAt: number | null;
  records: HandoffDeliveryRecord[];
  /** Warning slots already displayed or dismissed (at-most-once). */
  emittedWarningKeys: string[];
  /** Subset of emitted slots explicitly dismissed by the recipient. */
  dismissedWarningKeys: string[];
}

/** Plain JSON, reloadable delivery/cursor persistence state. */
export interface HandoffDeliveryState {
  version: typeof HANDOFF_DELIVERY_STATE_VERSION;
  cursors: HandoffCursorEntry[];
}

export interface HandoffDeliverEvent {
  type: "deliver";
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  senderPrincipalId: string;
  sequence: number;
  decisionRevision: string;
  actionKind: string;
  sourceRefs?: readonly HandoffSourceRef[];
  payloadDigest?: string;
  deliveredAt: number;
  /** Defaults to true; false persists delivery without consuming its warning. */
  displayed?: boolean;
}

export interface HandoffAcknowledgeEvent {
  type: "acknowledge";
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  sequence: number;
  decisionRevision: string;
  acknowledgedAt?: number;
  now?: number;
  /** Explicit delivery gate; `false` rejects with `not_delivered`. */
  delivered?: boolean;
  /** Optional authenticated caller principal; must equal the recipient. */
  principal?: string;
}

export interface HandoffDismissWarningEvent {
  type: "dismiss";
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  decisionRevision: string;
  actionKind: string;
  dismissedAt?: number;
}

export type HandoffDeliveryEvent =
  | HandoffDeliverEvent
  | HandoffAcknowledgeEvent
  | HandoffDismissWarningEvent;

export type HandoffDeliveryOutcome =
  | "delivered"
  | "duplicate_delivery"
  | "acknowledged"
  | "duplicate_acknowledgment"
  | "dismissed"
  | "duplicate_dismissal"
  | "rejected";

export type HandoffDeliveryRejection =
  | "invalid_event"
  | "invalid_state"
  | "payload_conflict"
  | "revision_conflict"
  | "not_delivered"
  | "wrong_recipient"
  | "scope_mismatch"
  | "unknown_sequence";

export interface HandoffAcknowledgment {
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  sequence: number;
  decisionRevision: string;
  /** Cursor at the moment of the original acknowledgment. */
  cursor: number;
  verifiedAt: number;
}

export interface HandoffDeliveryTransitionResult {
  state: HandoffDeliveryState;
  outcome: HandoffDeliveryOutcome;
  /** Present only when `outcome` is `rejected`. */
  reason?: HandoffDeliveryRejection;
  /** True only when a sourced change warning should be emitted now. */
  display: boolean;
  /** Warning slot key for the delivered tuple, when determinable. */
  warningKey?: string;
  /** True when `state` changed relative to the input state. */
  changed: boolean;
  /** Current contiguous acknowledged sequence. */
  cursor: number;
  awaitingSequence: number;
  pendingAcks: number[];
  ackedOutOfOrder: number[];
  blockedByGap: boolean;
  acknowledgment?: HandoffAcknowledgment;
  record?: HandoffDeliveryRecord;
}

export interface HandoffCursorView {
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  cursor: number;
  awaitingSequence: number;
  verifiedAt: number | null;
  lastAcknowledgedRevision: string | null;
  pendingAcks: number[];
  ackedOutOfOrder: number[];
  blockedByGap: boolean;
  deliveries: HandoffDeliveryRecord[];
  emittedWarningKeys: string[];
  dismissedWarningKeys: string[];
}

export interface HandoffCursorSelector {
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
}

export function createHandoffDeliveryState(): HandoffDeliveryState {
  return { version: HANDOFF_DELIVERY_STATE_VERSION, cursors: [] };
}

function cloneSourceRef(ref: HandoffSourceRef): HandoffSourceRef {
  return {
    scopeId: ref.scopeId,
    evidenceId: ref.evidenceId,
    contentHash: ref.contentHash,
    ...(ref.beliefId !== undefined ? { beliefId: ref.beliefId } : {}),
  };
}

function cloneDeliveryRecord(record: HandoffDeliveryRecord): HandoffDeliveryRecord {
  return {
    ...record,
    sourceRefs: record.sourceRefs.map(cloneSourceRef),
  };
}

function cloneCursorEntry(entry: HandoffCursorEntry): HandoffCursorEntry {
  return {
    ...entry,
    records: entry.records.map(cloneDeliveryRecord),
    emittedWarningKeys: [...entry.emittedWarningKeys],
    dismissedWarningKeys: [...entry.dismissedWarningKeys],
  };
}

function findCursorEntry(
  state: HandoffDeliveryState,
  scopeId: string,
  taskKey: string,
  recipientPrincipalId: string,
): HandoffCursorEntry | undefined {
  return state.cursors.find(
    (entry) =>
      entry.scopeId === scopeId &&
      entry.taskKey === taskKey &&
      entry.recipientPrincipalId === recipientPrincipalId,
  );
}

function withCursorEntry(
  state: HandoffDeliveryState,
  entry: HandoffCursorEntry,
): HandoffDeliveryState {
  const cursors = state.cursors.slice();
  const index = cursors.findIndex(
    (candidate) =>
      candidate.scopeId === entry.scopeId &&
      candidate.taskKey === entry.taskKey &&
      candidate.recipientPrincipalId === entry.recipientPrincipalId,
  );
  if (index === -1) cursors.push(entry);
  else cursors[index] = entry;
  return { version: state.version, cursors };
}

function summarizeCursorEntry(entry: HandoffCursorEntry | undefined) {
  const cursor = entry?.cursor ?? 0;
  const records = entry?.records ?? [];
  const pendingAcks = records
    .filter((record) => record.sequence > cursor && !record.acknowledged)
    .map((record) => record.sequence)
    .sort((a, b) => a - b);
  const ackedOutOfOrder = records
    .filter((record) => record.sequence > cursor && record.acknowledged)
    .map((record) => record.sequence)
    .sort((a, b) => a - b);
  const aheadOfGap = records.some((record) => record.sequence > cursor + 1);
  return {
    cursor,
    awaitingSequence: cursor + 1,
    pendingAcks,
    ackedOutOfOrder,
    blockedByGap: ackedOutOfOrder.length > 0 || aheadOfGap,
  };
}

function deliveryResult(
  state: HandoffDeliveryState,
  entry: HandoffCursorEntry | undefined,
  fields: {
    outcome: HandoffDeliveryOutcome;
    display: boolean;
    changed: boolean;
    reason?: HandoffDeliveryRejection;
    warningKey?: string;
    acknowledgment?: HandoffAcknowledgment;
    record?: HandoffDeliveryRecord;
  },
): HandoffDeliveryTransitionResult {
  const summary = summarizeCursorEntry(entry);
  const out: HandoffDeliveryTransitionResult = {
    state,
    outcome: fields.outcome,
    display: fields.display,
    changed: fields.changed,
    ...summary,
  };
  if (fields.reason !== undefined) out.reason = fields.reason;
  if (fields.warningKey !== undefined) out.warningKey = fields.warningKey;
  if (fields.acknowledgment !== undefined) out.acknowledgment = fields.acknowledgment;
  if (fields.record !== undefined) out.record = fields.record;
  return out;
}

function invalidDeliveryState(state: unknown): boolean {
  if (!isPlainObject(state)) return true;
  if (state.version !== HANDOFF_DELIVERY_STATE_VERSION) return true;
  if (!Array.isArray(state.cursors)) return true;
  return false;
}

function validWarningQuery(value: unknown): value is HandoffWarningQuery {
  if (!isPlainObject(value)) return false;
  return (
    isOpaqueId(value.scopeId) &&
    isNonEmptyString(value.taskKey) &&
    isOpaqueId(value.recipientPrincipalId) &&
    isNonEmptyString(value.decisionRevision) &&
    isNonEmptyString(value.actionKind)
  );
}

/**
 * At-most-once warning predicate for
 * `(scopeId, taskKey, recipientPrincipalId, decisionRevision, actionKind)`.
 * Accepts the full delivery state or one cursor entry; pure and read-only.
 * A changed decisionRevision (or actionKind, scope, task or recipient) is a
 * fresh slot; a dismissed slot never resurfaces.
 */
export function shouldEmitChangeWarning(
  stateOrEntry: HandoffDeliveryState | HandoffCursorEntry,
  query: HandoffWarningQuery,
): boolean {
  if (!validWarningQuery(query)) return false;
  const key = handoffWarningDedupKey(query);
  let entry: HandoffCursorEntry | undefined;
  if (Array.isArray((stateOrEntry as HandoffDeliveryState).cursors)) {
    entry = findCursorEntry(
      stateOrEntry as HandoffDeliveryState,
      query.scopeId,
      query.taskKey,
      query.recipientPrincipalId,
    );
  } else if (isPlainObject(stateOrEntry)) {
    const candidate = stateOrEntry as HandoffCursorEntry;
    if (
      candidate.scopeId === query.scopeId &&
      candidate.taskKey === query.taskKey &&
      candidate.recipientPrincipalId === query.recipientPrincipalId
    ) {
      entry = candidate;
    } else {
      return true;
    }
  }
  if (entry === undefined) return true;
  return (
    !entry.emittedWarningKeys.includes(key) &&
    !entry.dismissedWarningKeys.includes(key)
  );
}

function normalizeSourceRefs(
  raw: unknown,
  scopeId: string,
):
  | { ok: true; refs: HandoffSourceRef[] }
  | { ok: false; reason: HandoffDeliveryRejection } {
  if (raw === undefined) return { ok: true, refs: [] };
  if (!Array.isArray(raw) || raw.length > HANDOFF_MAX_SOURCE_REFS) {
    return { ok: false, reason: "invalid_event" };
  }
  const allowed = ["scopeId", "evidenceId", "contentHash", "beliefId"] as const;
  const refs: HandoffSourceRef[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return { ok: false, reason: "invalid_event" };
    for (const key of Object.keys(item)) {
      if (!(allowed as readonly string[]).includes(key)) {
        return { ok: false, reason: "invalid_event" };
      }
    }
    if (!isOpaqueId(item.scopeId) || !isOpaqueId(item.evidenceId)) {
      return { ok: false, reason: "invalid_event" };
    }
    if (item.scopeId !== scopeId) {
      return { ok: false, reason: "scope_mismatch" };
    }
    if (!isNonEmptyString(item.contentHash) || item.contentHash.length > 128) {
      return { ok: false, reason: "invalid_event" };
    }
    if (item.beliefId !== undefined && !isOpaqueId(item.beliefId)) {
      return { ok: false, reason: "invalid_event" };
    }
    refs.push({
      scopeId: item.scopeId,
      evidenceId: item.evidenceId,
      contentHash: item.contentHash,
      ...(item.beliefId !== undefined ? { beliefId: item.beliefId } : {}),
    });
  }
  return { ok: true, refs };
}

/** Deterministic payload digest for a handoff delivery (references only). */
export function handoffDeliveryDigest(input: {
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  senderPrincipalId: string;
  decisionRevision: string;
  actionKind: string;
  sourceRefs: readonly HandoffSourceRef[];
}): string {
  return sha256Hex(
    canonicalize({
      schema: HANDOFF_DELIVERY_SCHEMA,
      scopeId: input.scopeId,
      taskKey: input.taskKey,
      recipientPrincipalId: input.recipientPrincipalId,
      senderPrincipalId: input.senderPrincipalId,
      decisionRevision: input.decisionRevision,
      actionKind: input.actionKind,
      sourceRefs: input.sourceRefs.map(cloneSourceRef),
    }),
  );
}

/** Read a recipient's resumable cursor without changing state. */
export function readHandoffCursor(
  state: HandoffDeliveryState,
  selector: HandoffCursorSelector,
): HandoffCursorView {
  const entry = invalidDeliveryState(state)
    ? undefined
    : findCursorEntry(
        state,
        selector.scopeId,
        selector.taskKey,
        selector.recipientPrincipalId,
      );
  const summary = summarizeCursorEntry(entry);
  return {
    scopeId: selector.scopeId,
    taskKey: selector.taskKey,
    recipientPrincipalId: selector.recipientPrincipalId,
    cursor: summary.cursor,
    awaitingSequence: summary.awaitingSequence,
    verifiedAt: entry?.verifiedAt ?? null,
    lastAcknowledgedRevision: entry?.lastAcknowledgedRevision ?? null,
    pendingAcks: summary.pendingAcks,
    ackedOutOfOrder: summary.ackedOutOfOrder,
    blockedByGap: summary.blockedByGap,
    deliveries: (entry?.records ?? []).map(cloneDeliveryRecord),
    emittedWarningKeys: entry ? [...entry.emittedWarningKeys] : [],
    dismissedWarningKeys: entry ? [...entry.dismissedWarningKeys] : [],
  };
}

/**
 * Apply one delivery, explicit acknowledgment or warning-dismissal event.
 * Pure: inputs are never mutated and a new JSON-serializable state is returned
 * when `changed` is true (otherwise the input state reference is preserved).
 *
 * - `deliver` records references/revision; it never advances the cursor.
 *   Identical replay is `duplicate_delivery`; a changed payload under the same
 *   sequence is `payload_conflict`.
 * - `acknowledge` requires a delivered record and advances the cursor only
 *   across contiguous acknowledged sequences; duplicate ack returns the
 *   original acknowledgment cursor. `delivered: false` rejects `not_delivered`.
 * - `dismiss` marks one warning slot seen so it cannot resurface; a new
 *   decisionRevision (or actionKind) still has a fresh slot.
 */
export function advanceDeliveryCursor(
  stateInput: HandoffDeliveryState,
  eventInput: HandoffDeliveryEvent | unknown,
): HandoffDeliveryTransitionResult {
  const state = stateInput as HandoffDeliveryState;
  if (invalidDeliveryState(stateInput)) {
    return deliveryResult(state, undefined, {
      outcome: "rejected",
      reason: "invalid_state",
      display: false,
      changed: false,
    });
  }
  if (!isPlainObject(eventInput)) {
    return deliveryResult(state, undefined, {
      outcome: "rejected",
      reason: "invalid_event",
      display: false,
      changed: false,
    });
  }
  const raw = eventInput as Record<string, unknown>;
  const scopeId = raw.scopeId;
  const taskKey = raw.taskKey;
  const recipientPrincipalId = raw.recipientPrincipalId;
  const existingEntry =
    isOpaqueId(scopeId) && isNonEmptyString(taskKey) && isOpaqueId(recipientPrincipalId)
      ? findCursorEntry(state, scopeId, taskKey, recipientPrincipalId)
      : undefined;

  if (
    !isOpaqueId(scopeId) ||
    !isNonEmptyString(taskKey) ||
    taskKey.length > 256 ||
    !isOpaqueId(recipientPrincipalId)
  ) {
    return deliveryResult(state, existingEntry, {
      outcome: "rejected",
      reason: "invalid_event",
      display: false,
      changed: false,
    });
  }

  if (raw.type === "deliver") {
    const sequence = raw.sequence;
    const decisionRevision = raw.decisionRevision;
    const actionKind = raw.actionKind;
    const senderPrincipalId = raw.senderPrincipalId;
    const deliveredAt = raw.deliveredAt;
    if (
      !isSafePositiveInt(sequence) ||
      !isNonEmptyString(decisionRevision) ||
      decisionRevision.length > 128 ||
      !isNonEmptyString(actionKind) ||
      actionKind.length > 128 ||
      !isOpaqueId(senderPrincipalId) ||
      !isSafeNonNegativeInt(deliveredAt) ||
      (raw.displayed !== undefined && typeof raw.displayed !== "boolean") ||
      (raw.payloadDigest !== undefined &&
        (!isNonEmptyString(raw.payloadDigest) ||
          (raw.payloadDigest as string).length > 128))
    ) {
      return deliveryResult(state, existingEntry, {
        outcome: "rejected",
        reason: "invalid_event",
        display: false,
        changed: false,
      });
    }
    if (senderPrincipalId === recipientPrincipalId) {
      return deliveryResult(state, existingEntry, {
        outcome: "rejected",
        reason: "wrong_recipient",
        display: false,
        changed: false,
      });
    }
    const refsResult = normalizeSourceRefs(raw.sourceRefs, scopeId);
    if (!refsResult.ok) {
      return deliveryResult(state, existingEntry, {
        outcome: "rejected",
        reason: refsResult.reason,
        display: false,
        changed: false,
      });
    }
    const payloadDigest =
      raw.payloadDigest !== undefined
        ? (raw.payloadDigest as string)
        : handoffDeliveryDigest({
            scopeId,
            taskKey,
            recipientPrincipalId,
            senderPrincipalId,
            decisionRevision,
            actionKind,
            sourceRefs: refsResult.refs,
          });
    const query: HandoffWarningQuery = {
      scopeId,
      taskKey,
      recipientPrincipalId,
      decisionRevision,
      actionKind,
    };
    const warningKey = handoffWarningDedupKey(query);
    const entry: HandoffCursorEntry =
      existingEntry === undefined
        ? {
            scopeId,
            taskKey,
            recipientPrincipalId,
            cursor: 0,
            lastAcknowledgedRevision: null,
            verifiedAt: null,
            records: [],
            emittedWarningKeys: [],
            dismissedWarningKeys: [],
          }
        : cloneCursorEntry(existingEntry);

    const existingRecord = entry.records.find(
      (record) => record.sequence === sequence,
    );
    if (existingRecord !== undefined) {
      const identical =
        existingRecord.senderPrincipalId === senderPrincipalId &&
        existingRecord.decisionRevision === decisionRevision &&
        existingRecord.actionKind === actionKind &&
        existingRecord.payloadDigest === payloadDigest &&
        canonicalize(existingRecord.sourceRefs) === canonicalize(refsResult.refs);
      if (!identical) {
        return deliveryResult(state, existingEntry, {
          outcome: "rejected",
          reason: "payload_conflict",
          display: false,
          changed: false,
          warningKey,
          record: cloneDeliveryRecord(existingRecord),
        });
      }
      const alreadyConsumed =
        existingRecord.warningShown ||
        entry.emittedWarningKeys.includes(warningKey) ||
        entry.dismissedWarningKeys.includes(warningKey);
      const display = !alreadyConsumed && raw.displayed !== false;
      if (display) {
        existingRecord.warningShown = true;
        existingRecord.warningShownAt = deliveredAt;
        if (!entry.emittedWarningKeys.includes(warningKey)) {
          entry.emittedWarningKeys.push(warningKey);
        }
        const nextState = withCursorEntry(state, entry);
        return deliveryResult(nextState, entry, {
          outcome: "duplicate_delivery",
          display: true,
          changed: true,
          warningKey,
          record: cloneDeliveryRecord(existingRecord),
        });
      }
      return deliveryResult(state, existingEntry, {
        outcome: "duplicate_delivery",
        display: false,
        changed: false,
        warningKey,
        record: cloneDeliveryRecord(existingRecord),
      });
    }

    const shouldEmit = shouldEmitChangeWarning(entry, query);
    const display = shouldEmit && raw.displayed !== false;
    const record: HandoffDeliveryRecord = {
      sequence,
      scopeId,
      taskKey,
      recipientPrincipalId,
      senderPrincipalId,
      decisionRevision,
      actionKind,
      sourceRefs: refsResult.refs.map(cloneSourceRef),
      payloadDigest,
      deliveredAt,
      acknowledged: false,
      warningKey,
      warningShown: display,
      ...(display ? { warningShownAt: deliveredAt } : {}),
    };
    entry.records.push(record);
    entry.records.sort((a, b) => a.sequence - b.sequence);
    if (display) entry.emittedWarningKeys.push(warningKey);
    const nextState = withCursorEntry(state, entry);
    return deliveryResult(nextState, entry, {
      outcome: "delivered",
      display,
      changed: true,
      warningKey,
      record: cloneDeliveryRecord(record),
    });
  }

  if (raw.type === "acknowledge") {
    const sequence = raw.sequence;
    const decisionRevision = raw.decisionRevision;
    const acknowledgedAt = raw.acknowledgedAt ?? raw.now;
    if (
      !isSafePositiveInt(sequence) ||
      !isNonEmptyString(decisionRevision) ||
      decisionRevision.length > 128 ||
      !isSafeNonNegativeInt(acknowledgedAt)
    ) {
      return deliveryResult(state, existingEntry, {
        outcome: "rejected",
        reason: "invalid_event",
        display: false,
        changed: false,
      });
    }
    if (raw.delivered === false) {
      return deliveryResult(state, existingEntry, {
        outcome: "rejected",
        reason: "not_delivered",
        display: false,
        changed: false,
      });
    }
    if (raw.principal !== undefined) {
      if (!isOpaqueId(raw.principal)) {
        return deliveryResult(state, existingEntry, {
          outcome: "rejected",
          reason: "invalid_event",
          display: false,
          changed: false,
        });
      }
      if (raw.principal !== recipientPrincipalId) {
        return deliveryResult(state, existingEntry, {
          outcome: "rejected",
          reason: "wrong_recipient",
          display: false,
          changed: false,
        });
      }
    }
    if (existingEntry === undefined) {
      return deliveryResult(state, undefined, {
        outcome: "rejected",
        reason: "not_delivered",
        display: false,
        changed: false,
      });
    }
    const record = existingEntry.records.find(
      (candidate) => candidate.sequence === sequence,
    );
    if (record === undefined) {
      return deliveryResult(state, existingEntry, {
        outcome: "rejected",
        reason: "not_delivered",
        display: false,
        changed: false,
      });
    }
    if (record.decisionRevision !== decisionRevision) {
      return deliveryResult(state, existingEntry, {
        outcome: "rejected",
        reason: "revision_conflict",
        display: false,
        changed: false,
        warningKey: record.warningKey,
      });
    }
    if (record.acknowledged) {
      const acknowledgment: HandoffAcknowledgment = {
        scopeId,
        taskKey,
        recipientPrincipalId,
        sequence,
        decisionRevision,
        cursor: record.acknowledgedCursor ?? existingEntry.cursor,
        verifiedAt:
          record.acknowledgedAt ?? existingEntry.verifiedAt ?? acknowledgedAt,
      };
      return deliveryResult(state, existingEntry, {
        outcome: "duplicate_acknowledgment",
        display: false,
        changed: false,
        warningKey: record.warningKey,
        acknowledgment,
        record: cloneDeliveryRecord(record),
      });
    }
    const entry = cloneCursorEntry(existingEntry);
    const clonedRecord = entry.records.find(
      (candidate) => candidate.sequence === sequence,
    )!;
    clonedRecord.acknowledged = true;
    clonedRecord.acknowledgedAt = acknowledgedAt;
    let nextCursor = entry.cursor;
    const bySequence = new Map(
      entry.records.map((candidate) => [candidate.sequence, candidate]),
    );
    for (;;) {
      const next = bySequence.get(nextCursor + 1);
      if (next === undefined || !next.acknowledged) break;
      nextCursor = next.sequence;
    }
    clonedRecord.acknowledgedCursor = nextCursor;
    entry.cursor = nextCursor;
    entry.verifiedAt = acknowledgedAt;
    entry.lastAcknowledgedRevision = decisionRevision;
    const nextState = withCursorEntry(state, entry);
    const acknowledgment: HandoffAcknowledgment = {
      scopeId,
      taskKey,
      recipientPrincipalId,
      sequence,
      decisionRevision,
      cursor: nextCursor,
      verifiedAt: acknowledgedAt,
    };
    return deliveryResult(nextState, entry, {
      outcome: "acknowledged",
      display: false,
      changed: true,
      warningKey: clonedRecord.warningKey,
      acknowledgment,
      record: cloneDeliveryRecord(clonedRecord),
    });
  }

  if (raw.type === "dismiss") {
    const decisionRevision = raw.decisionRevision;
    const actionKind = raw.actionKind;
    if (
      !isNonEmptyString(decisionRevision) ||
      decisionRevision.length > 128 ||
      !isNonEmptyString(actionKind) ||
      actionKind.length > 128 ||
      (raw.dismissedAt !== undefined && !isSafeNonNegativeInt(raw.dismissedAt))
    ) {
      return deliveryResult(state, existingEntry, {
        outcome: "rejected",
        reason: "invalid_event",
        display: false,
        changed: false,
      });
    }
    const query: HandoffWarningQuery = {
      scopeId,
      taskKey,
      recipientPrincipalId,
      decisionRevision,
      actionKind,
    };
    const warningKey = handoffWarningDedupKey(query);
    if (existingEntry?.dismissedWarningKeys.includes(warningKey)) {
      return deliveryResult(state, existingEntry, {
        outcome: "duplicate_dismissal",
        display: false,
        changed: false,
        warningKey,
      });
    }
    const entry: HandoffCursorEntry =
      existingEntry === undefined
        ? {
            scopeId,
            taskKey,
            recipientPrincipalId,
            cursor: 0,
            lastAcknowledgedRevision: null,
            verifiedAt: null,
            records: [],
            emittedWarningKeys: [warningKey],
            dismissedWarningKeys: [warningKey],
          }
        : cloneCursorEntry(existingEntry);
    if (!entry.emittedWarningKeys.includes(warningKey)) {
      entry.emittedWarningKeys.push(warningKey);
    }
    entry.dismissedWarningKeys.push(warningKey);
    const nextState = withCursorEntry(state, entry);
    return deliveryResult(nextState, entry, {
      outcome: "dismissed",
      display: false,
      changed: true,
      warningKey,
    });
  }

  return deliveryResult(state, existingEntry, {
    outcome: "rejected",
    reason: "invalid_event",
    display: false,
    changed: false,
  });
}

export interface CrashRedeliverySelector {
  scopeId?: string;
  taskKey?: string;
  recipientPrincipalId?: string;
}

export interface CrashRedeliveryEntryPlan {
  scopeId: string;
  taskKey: string;
  recipientPrincipalId: string;
  cursor: number;
  awaitingSequence: number;
  pendingAcks: number[];
  /** Unacknowledged deliveries above the durable cursor, ordered by sequence. */
  deliveries: HandoffDeliveryRecord[];
  /** Warning slots whose delivery is unacked and whose warning was not shown yet. */
  emitWarnings: HandoffWarningQuery[];
  /** Unacked deliveries whose already-displayed warning is suppressed on replay. */
  duplicateWarningsSuppressed: number;
  display: boolean;
  requiresExplicitAck: true;
}

export interface CrashRedeliveryPlan {
  plans: CrashRedeliveryEntryPlan[];
  deliveries: HandoffDeliveryRecord[];
  emitWarnings: HandoffWarningQuery[];
  redeliver: boolean;
  display: boolean;
  duplicateWarningsSuppressed: number;
  cursor: number;
  awaitingSequence: number;
  pendingAcks: number[];
  requiresExplicitAck: true;
  changed: false;
}

/**
 * Read-only crash recovery plan. Replays persist unacknowledged deliveries
 * after the last explicit acknowledgment; no cursor advances until the caller
 * submits an explicit acknowledgment. Already-displayed warnings are counted
 * as suppressed so redelivery never duplicates them, while a delivery whose
 * warning was never shown (crash before display) plans to display it once.
 */
export function planRedeliveryOnCrash(
  state: HandoffDeliveryState,
  selector: CrashRedeliverySelector = {},
): CrashRedeliveryPlan {
  const plans: CrashRedeliveryEntryPlan[] = [];
  if (!invalidDeliveryState(state)) {
    const wantedScope =
      typeof selector.scopeId === "string" && selector.scopeId.length > 0
        ? selector.scopeId
        : undefined;
    const wantedTask =
      typeof selector.taskKey === "string" && selector.taskKey.length > 0
        ? selector.taskKey
        : undefined;
    const wantedRecipient =
      typeof selector.recipientPrincipalId === "string" &&
      selector.recipientPrincipalId.length > 0
        ? selector.recipientPrincipalId
        : undefined;
    const matching = state.cursors.filter(
      (entry) =>
        (wantedScope === undefined || entry.scopeId === wantedScope) &&
        (wantedTask === undefined || entry.taskKey === wantedTask) &&
        (wantedRecipient === undefined ||
          entry.recipientPrincipalId === wantedRecipient),
    );
    for (const entry of matching) {
      plans.push(planCrashEntry(entry));
    }
    if (
      plans.length === 0 &&
      wantedScope !== undefined &&
      wantedTask !== undefined &&
      wantedRecipient !== undefined
    ) {
      plans.push(
        planCrashEntry({
          scopeId: wantedScope,
          taskKey: wantedTask,
          recipientPrincipalId: wantedRecipient,
          cursor: 0,
          lastAcknowledgedRevision: null,
          verifiedAt: null,
          records: [],
          emittedWarningKeys: [],
          dismissedWarningKeys: [],
        }),
      );
    }
  }
  const deliveries = plans.flatMap((plan) => plan.deliveries);
  const emitWarnings = plans.flatMap((plan) => plan.emitWarnings);
  const pendingAcks = [
    ...new Set(plans.flatMap((plan) => plan.pendingAcks)),
  ].sort((a, b) => a - b);
  const firstPlan = plans[0];
  return {
    plans,
    deliveries: deliveries.map(cloneDeliveryRecord),
    emitWarnings: emitWarnings.map((query) => ({ ...query })),
    redeliver: deliveries.length > 0,
    display: emitWarnings.length > 0,
    duplicateWarningsSuppressed: plans.reduce(
      (total, plan) => total + plan.duplicateWarningsSuppressed,
      0,
    ),
    cursor: firstPlan?.cursor ?? 0,
    awaitingSequence: firstPlan?.awaitingSequence ?? 1,
    pendingAcks,
    requiresExplicitAck: true,
    changed: false,
  };
}

function planCrashEntry(entry: HandoffCursorEntry): CrashRedeliveryEntryPlan {
  const summary = summarizeCursorEntry(entry);
  const pendingRecords = entry.records
    .filter(
      (record) => record.sequence > entry.cursor && !record.acknowledged,
    )
    .sort((a, b) => a.sequence - b.sequence);
  const emitWarnings: HandoffWarningQuery[] = [];
  let duplicateWarningsSuppressed = 0;
  for (const record of pendingRecords) {
    const query: HandoffWarningQuery = {
      scopeId: record.scopeId,
      taskKey: record.taskKey,
      recipientPrincipalId: record.recipientPrincipalId,
      decisionRevision: record.decisionRevision,
      actionKind: record.actionKind,
    };
    const alreadyConsumed =
      record.warningShown ||
      entry.emittedWarningKeys.includes(record.warningKey) ||
      entry.dismissedWarningKeys.includes(record.warningKey);
    if (!alreadyConsumed && shouldEmitChangeWarning(entry, query)) {
      emitWarnings.push(query);
    } else {
      duplicateWarningsSuppressed += 1;
    }
  }
  return {
    scopeId: entry.scopeId,
    taskKey: entry.taskKey,
    recipientPrincipalId: entry.recipientPrincipalId,
    cursor: summary.cursor,
    awaitingSequence: summary.awaitingSequence,
    pendingAcks: summary.pendingAcks,
    deliveries: pendingRecords.map(cloneDeliveryRecord),
    emitWarnings: emitWarnings.map((query) => ({ ...query })),
    duplicateWarningsSuppressed,
    display: emitWarnings.length > 0,
    requiresExplicitAck: true,
  };
}

// ---------------------------------------------------------------------------
// 4. Old-daemon compatibility (typed legacy degradation, no state mutation)
// ---------------------------------------------------------------------------

export const LEGACY_DAEMON_UNSUPPORTED_REASON =
  "legacy_daemon_unsupported" as const;

export type HandoffCapabilityNegotiation =
  | { supported: true; capabilities: ContinuityCapabilities }
  | {
      supported: false;
      reason: typeof LEGACY_DAEMON_UNSUPPORTED_REASON;
    };

export interface ContinuityCapabilityResponseMeta {
  status?: number;
  statusCode?: number;
  httpStatus?: number;
}

function legacyUnsupported(): HandoffCapabilityNegotiation {
  return {
    supported: false,
    reason: LEGACY_DAEMON_UNSUPPORTED_REASON,
  };
}

function numericHttpStatus(value: unknown): number | undefined {
  if (!isPlainObject(value)) return undefined;
  for (const key of ["httpStatus", "statusCode", "status"]) {
    const candidate = value[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isFailureStatus(status: number): boolean {
  return (
    status === 404 ||
    status === 501 ||
    status < 200 ||
    status >= 300
  );
}

function parsePotentialJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Negotiate continuity support from a daemon capability shape, HTTP response
 * envelope or raw status code. HTTP 404/501 (and other non-2xx statuses), a
 * missing/invalid continuity capability flag, or a schema mismatch degrade to
 * the exact typed result `{ supported: false, reason:
 * "legacy_daemon_unsupported" }`. Pure: never mutates inputs and the failure
 * result echoes no response body, header or secret. A full continuity-v1
 * capability payload returns `{ supported: true, capabilities }` with a fresh
 * sanitized capability object.
 */
export function negotiateContinuityCapabilities(
  responseInput: unknown,
  responseMeta?:
    | number
    | ContinuityCapabilityResponseMeta
    | HandoffCapabilityNegotiation,
): HandoffCapabilityNegotiation {
  try {
    let status: number | undefined;
    if (typeof responseMeta === "number") status = responseMeta;
    else if (isPlainObject(responseMeta)) status = numericHttpStatus(responseMeta);
    if (typeof responseInput === "number") {
      if (status === undefined) status = responseInput;
      if (isFailureStatus(responseInput)) return legacyUnsupported();
    }
    if (status !== undefined && isFailureStatus(status)) {
      return legacyUnsupported();
    }
    let value: unknown = responseInput;
    if (typeof value === "string") {
      const parsed = parsePotentialJson(value);
      if (parsed === undefined) return legacyUnsupported();
      value = parsed;
    }
    if (isPlainObject(value)) {
      const embeddedStatus = numericHttpStatus(value);
      if (embeddedStatus !== undefined && isFailureStatus(embeddedStatus)) {
        return legacyUnsupported();
      }
      if (value.status === "unsupported" || value.supported === false) {
        return legacyUnsupported();
      }
      if (isPlainObject(value.response)) {
        const responseStatus = numericHttpStatus(value.response);
        if (responseStatus !== undefined && isFailureStatus(responseStatus)) {
          return legacyUnsupported();
        }
      }
      if ("body" in value && value.body !== undefined) {
        const body = parsePotentialJson(value.body);
        if (body === undefined) return legacyUnsupported();
        if (isPlainObject(body)) {
          const bodyStatus = numericHttpStatus(body);
          if (bodyStatus !== undefined && isFailureStatus(bodyStatus)) {
            return legacyUnsupported();
          }
        }
        value = body;
      } else if (isPlainObject(value.response)) {
        value = value.response;
      }
    }
    if (!isPlainObject(value)) return legacyUnsupported();
    if (value.status === "unsupported" || value.supported === false) {
      return legacyUnsupported();
    }
    if (value.continuity === false) return legacyUnsupported();
    if (value.capabilities !== undefined) {
      if (value.capabilities === null || value.capabilities === false) {
        return legacyUnsupported();
      }
      value = value.capabilities;
    } else if (value.continuityCapabilities !== undefined) {
      if (
        value.continuityCapabilities === null ||
        value.continuityCapabilities === false
      ) {
        return legacyUnsupported();
      }
      value = value.continuityCapabilities;
    } else if (isPlainObject(value.continuity)) {
      value = value.continuity;
    } else if (value.status === "ok" && value.capabilities === undefined) {
      return legacyUnsupported();
    }
    if (!isPlainObject(value)) return legacyUnsupported();
    if (value.continuity === false || value.supported === false) {
      return legacyUnsupported();
    }
    const negotiated = negotiateContinuityContractCapabilities(value);
    if (negotiated.status !== "ok") return legacyUnsupported();
    const capabilities = negotiated.capabilities;
    return {
      supported: true,
      capabilities: {
        schema: capabilities.schema,
        events: [...capabilities.events],
        capture: capabilities.capture,
        maxRevalidationCheckpoints: capabilities.maxRevalidationCheckpoints,
      },
    };
  } catch {
    return legacyUnsupported();
  }
}
