/**
 * `@mocaos/cortex-hub` authentication.
 *
 * Two credentials, one principal model:
 *
 * 1. **Scoped API keys** for long-lived agents and replicas. The plaintext
 *    secret is shown exactly once at mint time; only `sha256(secret)` is
 *    stored and every verification is a timing-safe comparison. Each key
 *    carries an explicit `allowedScopes` allowlist and a per-key token bucket
 *    (`qpm`) so one noisy agent cannot exhaust the hub.
 * 2. **OIDC / JWT bearer tokens** (`HS256` shared secret or `EdDSA` public
 *    key / JWKS entry). The IdP authenticates a human; the hub binds the
 *    stable `(iss, sub)` pair to a Cortex principal id and maps an explicit
 *    group allowlist onto roles and scopes. IdP claims never become signing
 *    authority — they only select an already-registered signing principal.
 *
 * The governance invariant `gateway.model_cannot_claim_human_authority` is
 * enforced at both entry points: neither an agent-kind API key nor an
 * agent-kind token can ever hold `curator` or `admin`.
 */

import {
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";

import { sha256Hex, type DatabaseHandle } from "@mocaos/cortex-core";

export type HubRole = "reader" | "writer" | "curator" | "admin" | "auditor";
export type HubPrincipalKind = "human" | "agent" | "service";

/**
 * Role ranks. `auditor` deliberately sits *below* `reader`: an auditor may read
 * hashes, receipts, manifests and the SIEM export, but every payload route
 * (`recall`, `graph`, ...) still demands `reader`, so `auditor` can never read
 * evidence or belief plaintext (doc 11 §4.2).
 */
const ROLE_RANK: Record<HubRole, number> = {
  auditor: 0,
  reader: 1,
  writer: 2,
  curator: 3,
  admin: 4,
};

const ROLES: readonly HubRole[] = ["auditor", "reader", "writer", "curator", "admin"];
const KINDS: readonly HubPrincipalKind[] = ["human", "agent", "service"];

export const DEFAULT_QPM = 600;
const JWT_CLOCK_SKEW_SECONDS = 60;

/** Authenticated caller context attached to every routed request. */
export interface HubAuthContext {
  source: "api_key" | "jwt";
  /** Present for API keys. */
  keyId?: string;
  principalId: string;
  role: HubRole;
  allowedScopes: string[];
  kind: HubPrincipalKind;
  /** Principal that owns an agent/service token (doc 05 §4.2 binding rule 4). */
  ownerPrincipalId?: string;
  /** Replica this credential is bound to, if the key was minted that way. */
  replicaId?: string;
  /** Token bucket identity — never a plaintext credential. */
  bucketId: string;
  /** Per-minute quota for this bucket (0 = unlimited). */
  qpm: number;
  notAfter?: number;
}

/** Stored key metadata. **No plaintext secret is ever retained.** */
export interface ApiKeyRecord {
  keyId: string;
  name: string;
  role: HubRole;
  allowedScopes: string[];
  qpm: number;
  principalId: string;
  kind: HubPrincipalKind;
  /** `sha256(secret)` hex — the only representation of the secret on disk. */
  keyHash: string;
  createdAt: string;
  createdBy: string;
  /** Replica identity this key speaks for (`hub.erasure_receipt` attribution). */
  replicaId?: string;
  revokedAt?: string;
  lastUsedAt?: string;
}

/** Input accepted by `mintKey`. */
export interface MintKeyInput {
  name: string;
  role: HubRole;
  allowedScopes: string[];
  qpm?: number;
  principalId?: string;
  kind?: HubPrincipalKind;
  createdBy?: string;
  notAfter?: number;
  /** Bind the key to one registered replica id. */
  replicaId?: string;
}

/** Mint result: the plaintext secret appears here and nowhere else. */
export interface MintedKey {
  key: string;
  keyId: string;
  record: ApiKeyRecord;
}

export interface JwtVerifierOptions {
  /** Exact issuer allowlist (never a prefix match). */
  issuer: string | string[];
  /** Required `aud` value. Defaults to `cortex`. */
  audience?: string;
  /** HS256 shared secret (base64 or raw UTF-8). */
  hs256Secret?: string;
  /** EdDSA (Ed25519) public key PEM for single-key deployments. */
  eddsaPublicKeyPem?: string;
  /** `kid`-pinned public keys for JWKS-style rotation. */
  jwks?: Record<string, string>;
  /** Explicit, exhaustive group → role allowlist. */
  groupRoles?: Record<string, HubRole>;
  /** Explicit group → scope grants. */
  groupScopes?: Record<string, string[]>;
  /** Defaults to `cortex`. */
  expectedAzp?: string;
  clockSkewSeconds?: number;
  now?: () => number;
  defaultQpm?: number;
}

export interface HubAuthOptions {
  /** Bootstrap keys minted at construction. */
  keys?: MintKeyInput[];
  jwt?: JwtVerifierOptions;
  now?: () => number;
  /**
   * Hub SQLite handle. When present, key metadata (hash, scopes, revocation,
   * `lastUsedAt`) survives a hub restart in the additive `hub_api_keys` table.
   * Omitted ⇒ the registry stays in-memory only.
   */
  db?: DatabaseHandle;
}

/** Typed auth failure carrying the HTTP status the router should emit. */
export class HubAuthError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "HubAuthError";
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

// ---------------------------------------------------------------------------
// scope matching
// ---------------------------------------------------------------------------

/** `*` matches everything, `dept:*` matches a namespace, otherwise exact. */
export function scopeMatches(allowedScopes: readonly string[], scopeId: string): boolean {
  for (const allowed of allowedScopes) {
    if (allowed === "*") return true;
    if (allowed === scopeId) {
      if (!allowed.endsWith(":*") || !scopeId.endsWith("*")) return true;
    }
    if (allowed.endsWith(":*") && !scopeId.endsWith("*") && scopeId.startsWith(allowed.slice(0, -1))) {
      return true;
    }
  }
  return false;
}

export function hasRole(auth: HubAuthContext, role: HubRole): boolean {
  return ROLE_RANK[auth.role] >= ROLE_RANK[role];
}

export function requireRole(auth: HubAuthContext, role: HubRole): void {
  if (!hasRole(auth, role)) {
    throw new HubAuthError(403, "insufficient_role", `role ${role} required (have ${auth.role})`, {
      required: role,
      actual: auth.role,
    });
  }
}

/** Curator actions require the exact role — a writer never inherits it. */
export function requireCurator(auth: HubAuthContext): void {
  if (auth.role !== "curator") {
    throw new HubAuthError(403, "curator_required", "role curator required", {
      required: "curator",
      actual: auth.role,
    });
  }
}

export function assertScopeAccess(auth: HubAuthContext, scopeId: string): void {
  if (!scopeMatches(auth.allowedScopes, scopeId)) {
    throw new HubAuthError(403, "scope_violation", "scope is forbidden");
  }
}

// ---------------------------------------------------------------------------
// token bucket
// ---------------------------------------------------------------------------

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/** Per-bucket token bucket, refilled at `qpm / 60_000` tokens per ms. */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Returns 0 when admitted, otherwise the `Retry-After` milliseconds. */
  consume(bucketId: string, qpm: number, cost = 1): number {
    if (qpm <= 0) {
      return 0;
    }
    const now = this.now();
    const bucket = this.buckets.get(bucketId) ?? { tokens: qpm, updatedAt: now };
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(qpm, bucket.tokens + (elapsed * qpm) / 60_000);
    bucket.updatedAt = now;
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      this.buckets.set(bucketId, bucket);
      return 0;
    }
    this.buckets.set(bucketId, bucket);
    const deficit = cost - bucket.tokens;
    return Math.max(1, Math.ceil((deficit * 60_000) / qpm));
  }

  reset(bucketId?: string): void {
    if (bucketId) this.buckets.delete(bucketId);
    else this.buckets.clear();
  }
}

// ---------------------------------------------------------------------------
// JWT
// ---------------------------------------------------------------------------

interface JwtHeader {
  alg?: string;
  typ?: string;
  kid?: string;
}

interface JwtClaims {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  azp?: string;
  groups?: unknown;
  roles?: unknown;
  scopes?: unknown;
  scope?: unknown;
  principal_id?: string;
  principal_kind?: string;
  actor_kind?: string;
  owner_principal_id?: string;
  [key: string]: unknown;
}

export interface JwtVerification {
  claims: JwtClaims;
  auth: HubAuthContext;
}

function base64urlJson<T>(segment: string, label: string): T {
  let text: string;
  try {
    text = Buffer.from(segment, "base64url").toString("utf8");
  } catch {
    throw new HubAuthError(401, "invalid_token", `malformed JWT ${label}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HubAuthError(401, "invalid_token", `malformed JWT ${label}`);
  }
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return value.split(/\s+/u).filter(Boolean);
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function normalizeGroups(value: unknown): { roles: string[]; scopes: string[] } {
  const groups: string[] = [];
  const scopes: string[] = [];
  if (Array.isArray(value)) {
    groups.push(...stringList(value));
  } else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    groups.push(...stringList(record["roles"]));
    scopes.push(...stringList(record["scopes"]));
  } else {
    groups.push(...stringList(value));
  }
  return { roles: groups, scopes };
}

function signingInput(token: string): { headerB64: string; payloadB64: string; signatureB64: string; data: Buffer } {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new HubAuthError(401, "invalid_token", "JWT must have three segments");
  }
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  return {
    headerB64,
    payloadB64,
    signatureB64,
    data: Buffer.from(`${headerB64}.${payloadB64}`, "utf8"),
  };
}

function safeEqualBytes(left: Buffer, right: Buffer): boolean {
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Verify one JWT and bind it to a Cortex principal + role + scopes. */
export function verifyJwt(token: string, options: JwtVerifierOptions): JwtVerification {
  const { headerB64, payloadB64, signatureB64, data } = signingInput(token);
  const header = base64urlJson<JwtHeader>(headerB64, "header");
  const claims = base64urlJson<JwtClaims>(payloadB64, "payload");
  const signature = Buffer.from(signatureB64, "base64url");

  if (header.alg === "none" || !header.alg) {
    throw new HubAuthError(401, "invalid_token", "JWT alg=none is never accepted");
  }

  if (header.alg === "HS256") {
    if (!options.hs256Secret) {
      throw new HubAuthError(401, "invalid_token", "HS256 is not configured on this hub");
    }
    const expected = createHmac("sha256", options.hs256Secret).update(data).digest();
    if (!safeEqualBytes(expected, signature)) {
      throw new HubAuthError(401, "invalid_token_signature", "JWT HS256 signature is invalid");
    }
  } else if (header.alg === "EdDSA") {
    const pem =
      header.kid && options.jwks
        ? options.jwks[header.kid]
        : options.eddsaPublicKeyPem;
    if (!pem) {
      throw new HubAuthError(
        401,
        "invalid_token",
        header.kid ? `no pinned JWKS key for kid ${header.kid}` : "EdDSA is not configured",
      );
    }
    let valid = false;
    try {
      valid = cryptoVerify(null, data, createPublicKey(pem), signature);
    } catch {
      valid = false;
    }
    if (!valid) {
      throw new HubAuthError(401, "invalid_token_signature", "JWT EdDSA signature is invalid");
    }
  } else {
    throw new HubAuthError(401, "invalid_token", `unsupported JWT alg ${header.alg}`);
  }

  const nowSeconds = Math.floor((options.now?.() ?? Date.now()) / 1000);
  const skew = options.clockSkewSeconds ?? JWT_CLOCK_SKEW_SECONDS;
  const issuers = Array.isArray(options.issuer) ? options.issuer : [options.issuer];
  if (typeof claims.iss !== "string" || !issuers.includes(claims.iss)) {
    throw new HubAuthError(401, "invalid_token", "JWT issuer is not allowlisted", {
      issuer: claims.iss ?? null,
    });
  }
  const audience = options.audience ?? "cortex";
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(audience)) {
    throw new HubAuthError(401, "invalid_token", `JWT audience must include ${audience}`);
  }
  if (typeof claims.exp !== "number" || claims.exp + skew < nowSeconds) {
    throw new HubAuthError(401, "token_expired", "JWT is missing exp or has expired");
  }
  if (typeof claims.nbf === "number" && claims.nbf - skew > nowSeconds) {
    throw new HubAuthError(401, "token_not_yet_valid", "JWT nbf is in the future");
  }
  if (options.expectedAzp && claims.azp !== options.expectedAzp) {
    throw new HubAuthError(401, "invalid_token", "JWT azp does not match the pinned client");
  }
  if (typeof claims.sub !== "string" || claims.sub.length === 0) {
    throw new HubAuthError(401, "invalid_token", "JWT sub is required");
  }

  const kindClaim = claims.principal_kind ?? claims.actor_kind ?? claims.kind;
  if (
    kindClaim !== undefined &&
    (typeof kindClaim !== "string" || !(KINDS as readonly string[]).includes(kindClaim))
  ) {
    throw new HubAuthError(401, "invalid_token", "JWT principal_kind is invalid");
  }
  const kind: HubPrincipalKind =
    typeof kindClaim === "string" ? (kindClaim as HubPrincipalKind) : "human";
  const owner =
    typeof claims.owner_principal_id === "string" ? claims.owner_principal_id : undefined;
  if (kind !== "human" && !owner) {
    throw new HubAuthError(
      401,
      "owner_required",
      `${kind} principals must carry an owner_principal_id claim`,
    );
  }

  const groups = normalizeGroups(claims.groups);
  const mappedRoles: HubRole[] = [];
  const mappedScopes: string[] = [];
  const groupScopes = options.groupScopes ?? {};
  const groupRoles = options.groupRoles ?? {};
  for (const group of groups.roles) {
    const role = groupRoles[group];
    if (role && ROLES.includes(role)) mappedRoles.push(role);
    const scopes = groupScopes[group];
    if (scopes) mappedScopes.push(...scopes);
  }

  // No mapped role keeps the historical `reader` default; a mapped role takes
  // the highest rank actually granted (so an auditor-only token is an auditor,
  // never silently promoted to reader).
  const role: HubRole =
    mappedRoles.length === 0
      ? "reader"
      : mappedRoles.reduce<HubRole>(
          (best, current) => (ROLE_RANK[current] > ROLE_RANK[best] ? current : best),
          mappedRoles[0] as HubRole,
        );

  if (kind !== "human" && (role === "curator" || role === "admin")) {
    throw new HubAuthError(
      403,
      "model_cannot_claim_human_authority",
      "model_cannot_claim_human_authority: agent/service principals may never hold curator or admin",
      { role, kind },
    );
  }

  const allowedScopes = [...new Set(mappedScopes)].filter((scope) => scope.length > 0);
  const principalId =
    typeof claims.principal_id === "string" && claims.principal_id.length > 0
      ? claims.principal_id
      : `pr_oidc_${sha256Hex(`${claims.iss}\u0000${claims.sub}`).slice(0, 16)}`;

  const notAfter =
    typeof claims.exp === "number" ? claims.exp * 1000 : undefined;

  return {
    claims,
    auth: {
      source: "jwt",
      principalId,
      role,
      allowedScopes,
      kind,
      ...(owner ? { ownerPrincipalId: owner } : {}),
      bucketId: `jwt:${claims.iss}:${claims.sub}`,
      qpm: options.defaultQpm ?? DEFAULT_QPM,
      ...(notAfter !== undefined ? { notAfter } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// authenticator
// ---------------------------------------------------------------------------

/**
 * Additive, hub-owned key metadata table. Created with
 * `CREATE TABLE IF NOT EXISTS`, so it never touches a core table, never bumps
 * `user_version`, and an older hub opening the same file keeps working.
 * **Only `key_hash` is stored — never a plaintext secret.**
 */
const HUB_KEY_STORE_SQL = `
CREATE TABLE IF NOT EXISTS hub_api_keys (
  key_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  allowed_scopes_json TEXT NOT NULL,
  qpm INTEGER NOT NULL,
  principal_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  replica_id TEXT,
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_hub_api_keys_hash ON hub_api_keys(key_hash);
`;

interface ApiKeyRow {
  key_id: string;
  name: string;
  role: string;
  allowed_scopes_json: string;
  qpm: number;
  principal_id: string;
  kind: string;
  key_hash: string;
  created_at: string;
  created_by: string;
  replica_id: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

function recordFromRow(row: ApiKeyRow): ApiKeyRecord {
  let allowedScopes: string[] = [];
  try {
    const parsed = JSON.parse(row.allowed_scopes_json) as unknown;
    if (Array.isArray(parsed)) {
      allowedScopes = parsed.filter((scope): scope is string => typeof scope === "string");
    }
  } catch {
    allowedScopes = [];
  }
  return {
    keyId: row.key_id,
    name: row.name,
    role: (ROLES as readonly string[]).includes(row.role) ? (row.role as HubRole) : "reader",
    allowedScopes,
    qpm: Number(row.qpm),
    principalId: row.principal_id,
    kind: (KINDS as readonly string[]).includes(row.kind)
      ? (row.kind as HubPrincipalKind)
      : "human",
    keyHash: row.key_hash,
    createdAt: row.created_at,
    createdBy: row.created_by,
    ...(row.replica_id ? { replicaId: row.replica_id } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
  };
}

/**
 * Key registry. In-memory by default; when a hub `DatabaseHandle` is supplied
 * every mint, revocation and `lastUsedAt` touch is mirrored into
 * `hub_api_keys`, so a restart authenticates the same keys and still rejects
 * revoked ones.
 */
export class HubAuth {
  private readonly keys = new Map<string, ApiKeyRecord>();
  private readonly limiter: RateLimiter;
  private readonly jwt?: JwtVerifierOptions;
  private readonly now: () => number;
  private readonly db?: DatabaseHandle;

  constructor(options: HubAuthOptions = {}) {
    this.now = options.now ?? Date.now;
    this.limiter = new RateLimiter(this.now);
    if (options.jwt) this.jwt = options.jwt;
    if (options.db) {
      this.db = options.db;
      this.db.exec(HUB_KEY_STORE_SQL);
      for (const record of this.loadPersistedKeys()) this.keys.set(record.keyId, record);
    }
    for (const key of options.keys ?? []) this.mintKey(key);
  }

  get rateLimiter(): RateLimiter {
    return this.limiter;
  }

  private loadPersistedKeys(): ApiKeyRecord[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare("SELECT * FROM hub_api_keys")
      .all<ApiKeyRow>();
    return rows.map(recordFromRow);
  }

  private recordByHash(keyHash: string): ApiKeyRecord | undefined {
    for (const record of this.keys.values()) {
      if (record.keyHash === keyHash) return record;
    }
    return undefined;
  }

  private persistRecord(record: ApiKeyRecord): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO hub_api_keys
         (key_id, name, role, allowed_scopes_json, qpm, principal_id, kind, key_hash,
          created_at, created_by, replica_id, revoked_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.keyId,
        record.name,
        record.role,
        JSON.stringify(record.allowedScopes),
        record.qpm,
        record.principalId,
        record.kind,
        record.keyHash,
        record.createdAt,
        record.createdBy,
        record.replicaId ?? null,
        record.revokedAt ?? null,
        record.lastUsedAt ?? null,
      );
  }

  /**
   * Mint a key. The returned `key` is the only time the secret is visible.
   * `secretOverride` exists for bootstrap keys supplied via the environment;
   * re-minting the same secret after a restart reuses the stored record (so a
   * revoked bootstrap key stays revoked).
   */
  mintKey(input: MintKeyInput, createdBy = "system", secretOverride?: string): MintedKey {
    if (!input.name || input.name.trim().length === 0) {
      throw new HubAuthError(400, "invalid_key", "key name is required");
    }
    if (!ROLES.includes(input.role)) {
      throw new HubAuthError(400, "invalid_key", `unknown role ${String(input.role)}`);
    }
    const kind = input.kind ?? "human";
    if (!KINDS.includes(kind)) {
      throw new HubAuthError(400, "invalid_key", `unknown principal kind ${String(kind)}`);
    }
    if (kind !== "human" && (input.role === "curator" || input.role === "admin")) {
      throw new HubAuthError(
        403,
        "model_cannot_claim_human_authority",
        "model_cannot_claim_human_authority: agent/service keys may never hold curator or admin",
        { role: input.role, kind },
      );
    }
    const allowedScopes = [...new Set(input.allowedScopes ?? [])].filter(
      (scope) => typeof scope === "string" && scope.length > 0,
    );
    if (allowedScopes.length === 0) {
      throw new HubAuthError(400, "invalid_key", "allowedScopes must name at least one scope");
    }
    for (const scope of allowedScopes) {
      if (/\s/u.test(scope) || scope !== scope.trim()) {
        throw new HubAuthError(400, "invalid_key", "allowedScopes entries must not contain whitespace");
      }
      if (scope.includes("*") && scope !== "*" && !scope.endsWith(":*")) {
        throw new HubAuthError(400, "invalid_key", "allowedScopes wildcard patterns must be '*' or end with ':*'");
      }
    }
    const qpm = Math.trunc(input.qpm ?? DEFAULT_QPM);
    if (!Number.isFinite(qpm) || qpm < 0) {
      throw new HubAuthError(400, "invalid_key", "qpm must be a non-negative integer");
    }

    const secret = secretOverride ?? `cxk_${randomBytes(32).toString("base64url")}`;
    const keyHash = sha256Hex(secret);
    const existing = this.recordByHash(keyHash);
    if (existing) {
      return { key: secret, keyId: existing.keyId, record: existing };
    }
    let keyId = `key_${randomBytes(8).toString("hex")}`;
    while (this.keys.has(keyId)) keyId = `key_${randomBytes(8).toString("hex")}`;
    const replicaId = input.replicaId?.trim();
    const record: ApiKeyRecord = {
      keyId,
      name: input.name.trim(),
      role: input.role,
      allowedScopes,
      qpm,
      principalId: input.principalId ?? `pr_key_${keyId.slice(4)}`,
      kind,
      keyHash,
      createdAt: new Date(this.now()).toISOString(),
      createdBy: input.createdBy ?? createdBy,
      ...(replicaId ? { replicaId } : {}),
    };
    this.keys.set(keyId, record);
    this.persistRecord(record);
    return { key: secret, keyId, record };
  }

  /** Public metadata only — `keyHash` is stripped. */
  listKeys(): Omit<ApiKeyRecord, "keyHash">[] {
    return [...this.keys.values()].map(({ keyHash: _hash, ...rest }) => ({ ...rest }));
  }

  getKey(keyId: string): Omit<ApiKeyRecord, "keyHash"> | undefined {
    const record = this.keys.get(keyId);
    if (!record) return undefined;
    const { keyHash: _hash, ...rest } = record;
    return { ...rest };
  }

  revokeKey(keyId: string): boolean {
    const record = this.keys.get(keyId);
    if (!record || record.revokedAt) return false;
    record.revokedAt = new Date(this.now()).toISOString();
    this.db
      ?.prepare("UPDATE hub_api_keys SET revoked_at = ? WHERE key_id = ?")
      .run(record.revokedAt, keyId);
    return true;
  }

  /** Match a presented secret against every live hash without early exit. */
  private matchKey(secret: string): ApiKeyRecord | undefined {
    const presented = Buffer.from(sha256Hex(secret), "utf8");
    let match: ApiKeyRecord | undefined;
    for (const record of this.keys.values()) {
      if (record.revokedAt) continue;
      const stored = Buffer.from(record.keyHash, "utf8");
      if (safeEqualBytes(presented, stored)) match = record;
    }
    return match;
  }

  /** Authenticate the request's `X-API-Key` / bearer credential. */
  authenticate(request: Request): HubAuthContext {
    const headerKey = request.headers.get("x-api-key")?.trim();
    const authorization = request.headers.get("authorization")?.trim();
    const bearer = authorization?.replace(/^Bearer\s+/iu, "").trim();
    const secret = headerKey && headerKey.length > 0 ? headerKey : bearer;

    if (!secret) {
      throw new HubAuthError(401, "unauthorized", "missing X-API-Key or bearer token");
    }

    if (secret.split(".").length === 3) {
      if (!this.jwt) {
        throw new HubAuthError(401, "invalid_token", "JWT bearer tokens are not enabled");
      }
      const { auth } = verifyJwt(secret, this.jwt);
      if (auth.notAfter !== undefined && auth.notAfter <= this.now()) {
        throw new HubAuthError(401, "token_expired", "token notAfter has passed");
      }
      return auth;
    }

    const record = this.matchKey(secret);
    if (!record) {
      throw new HubAuthError(401, "invalid_api_key", "invalid or revoked API key");
    }
    record.lastUsedAt = new Date(this.now()).toISOString();
    this.db
      ?.prepare("UPDATE hub_api_keys SET last_used_at = ? WHERE key_id = ?")
      .run(record.lastUsedAt, record.keyId);
    return {
      source: "api_key",
      keyId: record.keyId,
      principalId: record.principalId,
      role: record.role,
      allowedScopes: [...record.allowedScopes],
      kind: record.kind,
      ...(record.replicaId ? { replicaId: record.replicaId } : {}),
      bucketId: `key:${record.keyId}`,
      qpm: record.qpm,
    };
  }

  /** Admit the request or throw a 429 with a `Retry-After` hint. */
  checkRate(auth: HubAuthContext): void {
    const retryMs = this.limiter.consume(auth.bucketId, auth.qpm);
    if (retryMs > 0) {
      throw new HubAuthError(429, "rate_limited", "per-key QPM quota exceeded", {
        retryAfterMs: retryMs,
        retryAfterSeconds: Math.ceil(retryMs / 1000),
        qpm: auth.qpm,
      });
    }
  }
}
