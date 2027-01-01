/**
 * Scoped API-key authentication and authorization for the daemon.
 *
 * One place decides who may call which route. Keys live in SQLite
 * (`ApiKeyStore`), are presented as `X-API-Key` or
 * `Authorization: Bearer <token>`, and carry a role (`read` < `ingest` <
 * `write` < `admin`) plus a scope allowlist.
 *
 * Backwards compatibility is deliberate: a legacy single `CORTEX_API_KEY`
 * still works as an all-scope admin, and a daemon with zero configured keys and
 * no presented credential stays open for first-run `/ui` onboarding. The
 * moment a key is presented it is always verified, so a revoked or downgraded
 * credential can never fall back to open mode.
 */

import { createHash, timingSafeEqual } from "node:crypto";

import {
  ApiKeyStore,
  authorizeApiKey,
  type ApiKeyRecord,
  type ApiKeyRole,
} from "@mocaos/cortex-core";

import { presentedUiSession, verifyUiSession, type UiSessionSummary } from "./ui-auth.ts";

export type AuthMode = "open" | "legacy" | "scoped";

/** Identity a request proved, for downstream scope checks. */
export interface RequestAuth {
  mode: AuthMode;
  /** Present only for `mode: "scoped"`. */
  record?: ApiKeyRecord;
  /**
   * Present when the credential was a `cortex_ui_session` cookie: the browser
   * signed in through `/ui/login` instead of presenting a key. `GET /health`
   * surfaces it so the Inspector can honour the session role.
   */
  session?: UiSessionSummary;
}

export type AuthFailureCode =
  | "unauthorized"
  | "invalid_api_key"
  | "insufficient_role"
  | "scope_forbidden"
  /** Wildcard / plural scope on a strictly single-scope (write) operation. */
  | "invalid_request"
  /** Cookie-authenticated mutating request whose Origin / Sec-Fetch-Site lied. */
  | "csrf_forbidden";

export interface AuthFailure {
  ok: false;
  status: 400 | 401 | 403;
  code: AuthFailureCode;
  message: string;
}

export type AuthResult = { ok: true; auth: RequestAuth } | AuthFailure;

/** Read the presented key from `X-API-Key` or `Authorization: Bearer`. */
export function presentedApiKey(request: Request): string | undefined {
  const header = request.headers.get("x-api-key");
  if (typeof header === "string" && header.trim().length > 0) return header.trim();
  const authorization = request.headers.get("authorization");
  if (typeof authorization === "string") {
    const match = /^Bearer\s+(.+)$/iu.exec(authorization.trim());
    if (match?.[1] && match[1].trim().length > 0) return match[1].trim();
  }
  return undefined;
}

function safeEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

/**
 * Minimum role for one HTTP route.
 *
 * `read` routes only observe; `ingest` adds recording and graph promotion;
 * `write` adds corrections, work orders, watches and scopes; `admin` owns
 * credentials, repository connections and verification.
 */
export function requiredRoleForHttp(method: string, path: string): ApiKeyRole {
  const verb = method.toUpperCase();
  const route = path.length > 1 ? path.replace(/\/+$/u, "") : path;

  if (route === "/health" || route === "/" || route === "/mcp") return "read";
  if (route === "/v1/keys" || route.startsWith("/v1/keys/")) return "admin";

  // Multi-forge git connections (GitHub / GitLab / Gitea). Credential checks
  // and repo browsing are admin work; a sync writes evidence, so `ingest`.
  if (route === "/v1/sources/git") return verb === "POST" ? "admin" : "read";
  if (route.startsWith("/v1/sources/git/")) {
    if (route === "/v1/sources/git/verify" || route === "/v1/sources/git/browse") return "admin";
    if (route.endsWith("/sync") || route.endsWith("/abort")) return "ingest";
    return verb === "GET" || verb === "HEAD" ? "read" : "admin";
  }

  if (route === "/v1/sources/github") {
    if (verb === "POST") return "admin";
    return "read";
  }
  if (route.startsWith("/v1/sources/github/")) {
    // `/abort` is the same `ingest`-grade unlock as the canonical git route,
    // so a scoped key that can sync a connection can always abort it.
    if (route.endsWith("/sync") || route.endsWith("/abort")) return "ingest";
    return "admin";
  }

  // Connector plugins: the catalogue is public read, verifying a credential is
  // admin, and syncing one writes evidence (`ingest`).
  if (route === "/v1/connectors") return "read";
  if (route.startsWith("/v1/connectors/")) {
    if (route.endsWith("/verify")) return "admin";
    return "read";
  }
  if (route === "/v1/sources/connectors") return verb === "POST" ? "admin" : "read";
  if (route.startsWith("/v1/sources/connectors/")) {
    if (route.endsWith("/sync") || route.endsWith("/abort")) return "ingest";
    return verb === "GET" || verb === "HEAD" ? "read" : "admin";
  }

  // Knowledge pages read freely and are authored by `write` holders.
  if (route === "/v1/pages" || route.startsWith("/v1/pages/")) {
    return verb === "GET" || verb === "HEAD" ? "read" : "write";
  }
  if (route === "/v1/questions" || route.startsWith("/v1/questions/")) {
    return verb === "GET" || verb === "HEAD" ? "read" : "write";
  }
  if (route === "/v1/skills/compile") return "read";

  // Continuity capabilities and resume are read-only; every other lifecycle
  // operation writes governed continuity state.
  if (
    route === "/v1/continuity/capabilities" ||
    route === "/v1/continuity/resume"
  ) {
    return "read";
  }
  if (route === "/v1/continuity/grants") {
    return verb === "GET" || verb === "HEAD" ? "read" : "write";
  }
  if (route.startsWith("/v1/continuity/")) return "write";

  // Impact preview/first-read are pure reads; confirm/cancel use write.
  if (
    route === "/v1/impact/preview" ||
    route === "/v1/impact/first-read" ||
    route === "/v1/impact/read" ||
    route === "/v1/impact/freshness"
  ) {
    return "read";
  }
  if (route === "/v1/impact/confirm" || route === "/v1/impact/cancel") return "write";
  if (route === "/v1/decisions/author" || route === "/v1/decisions/revoke") return "write";

  if (route.startsWith("/v1/sync/")) return "admin";
  if (route === "/v1/verify") return "admin";

  if (
    route === "/v1/record" ||
    route === "/v1/ingest/batch" ||
    route === "/v1/ingest/dir" ||
    route === "/v1/graph/build"
  ) {
    return "ingest";
  }

  // Stopping an in-flight ingest is the same `ingest`-grade unlock as starting
  // it (idempotent, so re-aborting is always safe); polling only reads.
  if (route === "/v1/ingest/abort") return "ingest";

  // Vision backfill writes derived evidence, so starting/aborting a run is
  // `ingest`. A dry run is the same route (0 writes) and keeps one role.
  if (route === "/v1/vision" || route === "/v1/vision/abort") return "ingest";
  if (route === "/v1/vision/status") return "read";

  // Background LLM enrichment starts ingest-grade work; status polling only reads.
  if (route === "/v1/enrich" || route === "/v1/reembed") {
    return verb === "GET" || verb === "HEAD" ? "read" : "ingest";
  }
  if (route === "/v1/enrich/status" || route === "/v1/reembed/status") return "read";
  // Aborting a background run is the same `ingest`-grade unlock as starting it,
  // so a key that can enqueue work can always stop it.
  if (route === "/v1/enrich/abort" || route === "/v1/reembed/abort") return "ingest";

  // Signed deletion certificates are read-only artefacts: issuing signs a
  // receipt, verifying is pure. Neither mutates the graph.
  if (route.startsWith("/v1/audit/deletion-certificate")) return "read";

  // Reading contradictions and timelines observes; resolving one is a signed
  // curator act, so it sits on the `write` rung.
  if (route === "/v1/conflicts/resolve") return "write";
  if (route === "/v1/conflicts") {
    return verb === "GET" || verb === "HEAD" ? "read" : "write";
  }
  if (/^\/v1\/graph\/entity\/[^/]+\/timeline$/u.test(route)) return "read";

  // One evidence record (`/v1/evidence/:id`) or one document's chunks: pure
  // observation, so a `read` key suffices (and is required, never weaker).
  if (route === "/v1/evidence" || route.startsWith("/v1/evidence/")) {
    return verb === "GET" || verb === "HEAD" ? "read" : "write";
  }

  // A TTL/pin sweep retracts records: `write`.
  if (route === "/v1/prune") return "write";

  // Watch webhooks: reading the endpoint list is `read`; every mutation and
  // the signed test ping are credential-grade `admin` work.
  if (route === "/v1/webhooks" || route.startsWith("/v1/webhooks/")) {
    return verb === "GET" || verb === "HEAD" ? "read" : "admin";
  }

  if (route === "/v1/assert" || route === "/v1/forget" || route === "/v1/forget/by-source") {
    return "write";
  }
  // Wave D4b — async bulk forget: supervising a job is a `read`, stopping it is
  // the same `write` rung as starting one (idempotent, so re-aborting is safe).
  if (route === "/v1/forget/status") {
    return verb === "GET" || verb === "HEAD" ? "read" : "write";
  }
  if (route === "/v1/forget/abort") return "write";
  // Wave D4b — archive is the reversible middle state between active and
  // retracted, and every form mutates: `write`.
  if (route === "/v1/archive" || route === "/v1/archive/by-source" || route === "/v1/unarchive") {
    return "write";
  }
  // Wave D4b — read-only statistics, clipped to the caller's scopes.
  if (route === "/v1/stats") return "read";
  // Read-only process memory & concurrency telemetry.
  if (route === "/v1/memory") return "read";
  // Wave 46 — unified background job history: observation only, always read.
  if (route === "/v1/jobs" || route.startsWith("/v1/jobs/")) return "read";
  // Read-only graph/recall POSTs are still `read`: they compute, never write.
  if (route === "/v1/recall" || route === "/v1/graph" || route === "/v1/graph/entity") {
    return "read";
  }
  if (route.startsWith("/v1/graph/communities/")) return "read";
  if (route === "/v1/documents") return verb === "DELETE" ? "write" : "read";
  if (route === "/v1/watch" || route === "/v1/work" || route === "/v1/scopes") {
    return verb === "GET" || verb === "HEAD" ? "read" : "write";
  }
  // One scope: read policy freely, change it as `write`.
  if (route.startsWith("/v1/scopes/")) {
    return verb === "GET" || verb === "HEAD" ? "read" : "write";
  }

  if (verb === "GET" || verb === "HEAD") return "read";
  return "write";
}

const MCP_TOOL_ROLES: Record<string, ApiKeyRole> = {
  cortex_health: "read",
  cortex_recall: "read",
  cortex_graph: "read",
  cortex_graph_core: "read",
  cortex_entity_lookup: "read",
  cortex_community_search: "read",
  cortex_record: "ingest",
  cortex_graph_build: "ingest",
  cortex_enrich: "ingest",
  cortex_assert: "write",
  cortex_forget: "write",
  cortex_archive: "write",
  cortex_stats: "read",
  cortex_watch: "write",
  // Self-configuration tools are multi-action; their tool-level role is the
  // strictest rung of the per-action ladder in `MCP_TOOL_ACTION_ROLES`.
  cortex_sources: "admin",
  cortex_pages: "write",
  cortex_compile_skill: "read",
  cortex_scope_ontology: "write",
  // Multi-action: `list` observes while `resolve` signs a curator act, so the
  // tool-level rung is the strictest action in `MCP_TOOL_ACTION_ROLES`.
  cortex_conflicts: "write",
  cortex_entity_timeline: "read",
  cortex_evidence: "read",
  cortex_deletion_cert: "read",
  cortex_prune: "write",
  cortex_scopes: "read",
  cortex_work: "read",
};

/**
 * Per-action role ladder for the multi-action self-configuration tools.
 *
 * An omitted or unknown action falls back to the tool-level role in
 * `MCP_TOOL_ROLES`, so a caller can never discover a *weaker* path by
 * misspelling `action`.
 */
const MCP_TOOL_ACTION_ROLES: Record<string, Record<string, ApiKeyRole>> = {
  cortex_sources: {
    catalog: "read",
    git_list: "read",
    connector_list: "read",
    // A sync writes evidence (and promotes the graph), so `ingest`.
    git_sync: "ingest",
    git_abort: "ingest",
    connector_sync: "ingest",
    connector_abort: "ingest",
    // Credential checks, repo browsing and every source mutation are `admin`.
    git_verify: "admin",
    git_browse: "admin",
    git_connect: "admin",
    git_update: "admin",
    git_delete: "admin",
    connector_verify: "admin",
    connector_connect: "admin",
    connector_update: "admin",
    connector_delete: "admin",
  },
  cortex_pages: {
    list: "read",
    get: "read",
    freshness: "read",
    create: "write",
    patch: "write",
  },
  cortex_scope_ontology: {
    get: "read",
    set: "write",
    clear: "write",
  },
  cortex_conflicts: {
    list: "read",
    resolve: "write",
  },
  cortex_deletion_cert: {
    // Issuing reads the governed rows and signs a receipt; verifying is pure.
    issue: "read",
    verify: "read",
  },
  cortex_scopes: {
    list: "read",
    get: "read",
    whoami: "read",
    pending_approvals: "read",
    stats: "read",
    create: "write",
    set_policy: "write",
    register_principal: "write",
  },
  cortex_work: {
    list: "read",
    get: "read",
    create: "write",
    claim: "write",
    release: "write",
    submit: "write",
  },
};

function mcpActionOf(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const raw = args["action"] ?? args["op"];
  if (typeof raw !== "string") return undefined;
  const action = raw.trim().toLowerCase();
  return action.length > 0 ? action : undefined;
}

/**
 * Minimum role for one MCP tool; unknown tools default to `write`.
 *
 * Passing `args` opts into the action-aware ladder: `cortex_sources` `catalog`
 * is a `read` while `git_connect` is `admin`. Omitting `args` keeps the
 * historical tool-level answer, so every existing caller is unaffected.
 *
 * `cortex_graph { mode: "audit" }` is the one mode-based exception: it returns
 * `engine.verifyAuditChain()`, which is *global* (unscoped, cross-scope counts
 * and failure ids), so it demands `admin` exactly like `POST /v1/verify`
 * instead of the tool's ordinary `read`. Every other graph mode stays `read`.
 */
export function requiredRoleForMcpTool(
  name: string,
  args?: Record<string, unknown>,
): ApiKeyRole {
  if (name === "cortex_graph") {
    const rawMode = args?.["mode"];
    if (typeof rawMode === "string" && rawMode.trim().toLowerCase() === "audit") {
      return "admin";
    }
  }
  const base = MCP_TOOL_ROLES[name] ?? "write";
  const action = mcpActionOf(args);
  if (!action) return base;
  return MCP_TOOL_ACTION_ROLES[name]?.[action] ?? base;
}

/**
 * Scope allowlist check that tolerates the daemon's alias form: a key minted
 * for `scope:team-a` also matches a request for `team-a` (and vice versa).
 */
export function keyAllowsScopeId(record: ApiKeyRecord, scopeId?: string): boolean {
  if (!scopeId) return true;
  // `"*"` is a transport-level wildcard hint (R3), not a concrete scope: only an
  // all-scope key literally lists it, so a restricted key clips it downstream.
  if (scopeId === "*") return record.scopes.includes("*");
  if (record.scopes.includes("*")) return true;
  const candidates = scopeId.startsWith("scope:")
    ? [scopeId, scopeId.slice("scope:".length)]
    : [scopeId, `scope:${scopeId}`];
  return candidates.some((candidate) => record.scopes.includes(candidate));
}

/**
 * R3 — the scope ids a caller may read when a query defaults to full scope.
 *
 * Open mode and a legacy key are scope-omnipotent (`[...allScopeIds]`); a
 * scoped API key is clipped to its own allowlist so a `"*"` / omitted read can
 * never widen beyond the grant. Alias forms (`team-a` ↔ `scope:team-a`) are
 * honoured by {@link keyAllowsScopeId}.
 */
export function allowedScopesForAuth(
  auth: RequestAuth | undefined,
  allScopeIds: readonly string[],
): string[] {
  if (!auth || auth.mode !== "scoped" || !auth.record) return [...allScopeIds];
  const record = auth.record;
  return allScopeIds.filter((id) => keyAllowsScopeId(record, id));
}

function isEnforcedByEnv(): boolean {
  const raw = process.env.CORTEX_REQUIRE_API_KEY;
  if (typeof raw !== "string") return false;
  return ["on", "true", "1", "yes"].includes(raw.trim().toLowerCase());
}

/**
 * True when this daemon actually demands a credential.
 *
 * A legacy `CORTEX_API_KEY` always locks the daemon; `requireApiKey` (or
 * `CORTEX_REQUIRE_API_KEY`) only locks it once at least one active scoped key
 * exists, so a fresh keyless install stays open. `/ui`, `/v1/curator/pending`
 * and `/health` all read this one predicate.
 */
export function isAuthEnforced(options: AuthOptions, keyStore: ApiKeyStore): boolean {
  if (options.apiKey) return true;
  const enforced = options.requireApiKey === true || isEnforcedByEnv();
  if (!enforced) return false;
  try {
    return keyStore.hasActiveKeys();
  } catch (error) {
    // A database from before `api_keys` existed answers `false`; every other
    // failure (locked/busy/IO) must FAIL CLOSED so an outage cannot open the
    // daemon.
    const message = error instanceof Error ? error.message : String(error);
    return !/no such table/iu.test(message);
  }
}

/** Methods where a cookie credential needs CSRF evidence. */
const CSRF_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * `Sec-Fetch-Site` values a same-origin browser request may carry.
 * `same-site` is rejected as well: a sibling subdomain is not this daemon.
 */
const SAFE_FETCH_SITES = new Set(["same-origin", "none"]);

/**
 * The request's effective origin, honouring a TLS-terminating proxy, so a
 * same-origin browser POST behind `x-forwarded-proto` compares correctly.
 */
function effectiveOrigin(request: Request): { protocol: string; host: string } {
  const url = new URL(request.url);
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = (forwardedHost || request.headers.get("host") || url.host).toLowerCase();
  const protocol = (forwardedProto || url.protocol.replace(/:$/u, "")).toLowerCase();
  return { protocol, host };
}

/**
 * Origin / Fetch-Metadata veto for one request.
 *
 * Returns a message when the request PROVES it came from another origin, and
 * `undefined` when it carries no evidence at all (curl, server-to-server API
 * calls) or the evidence is same-origin. Browsers always attach `Origin` to a
 * non-GET fetch/form POST and `Sec-Fetch-Site` to every request, so an
 * attacker-forged mutation cannot slip through.
 */
export function crossSiteRequestViolation(request: Request): string | undefined {
  const site = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (typeof site === "string" && site.length > 0 && !SAFE_FETCH_SITES.has(site)) {
    return `Sec-Fetch-Site ${site} is not same-origin`;
  }
  const origin = request.headers.get("origin");
  if (origin === null) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return `origin ${JSON.stringify(origin)} is not a URL`;
  }
  const expected = effectiveOrigin(request);
  const expectedLabel = `${expected.protocol}://${expected.host}`;
  if (parsed.protocol.replace(/:$/u, "").toLowerCase() !== expected.protocol) {
    return `origin ${parsed.origin} does not match ${expectedLabel}`;
  }
  if (parsed.host.toLowerCase() !== expected.host) {
    return `origin ${parsed.origin} does not match ${expectedLabel}`;
  }
  return undefined;
}

/**
 * CSRF veto for cookie-authenticated mutations.
 *
 * Browsers attach the session cookie to cross-site POSTs; a presented key is
 * never attached automatically and stays unaffected.
 */
function cookieCsrfViolation(request: Request): string | undefined {
  if (!CSRF_METHODS.has(request.method.toUpperCase())) return undefined;
  return crossSiteRequestViolation(request);
}

function enforceScoped(
  record: ApiKeyRecord,
  requiredRole: ApiKeyRole,
  scopeId?: string,
): AuthResult {
  // Role first via the core decision helper (single source of truth for the
  // read < ingest < write < admin lattice), then the alias-tolerant scope check.
  const decision = authorizeApiKey(record, requiredRole, undefined);
  if (!decision.allowed) {
    return { ok: false, status: 403, code: decision.code, message: decision.message };
  }
  // A `"*"` scope hint is the R3 wildcard form: on a **read** it is clipped to
  // the key's allowlist inside the handler, so the middleware must not reject a
  // restricted key here. On a write (role above `read`) a wildcard is invalid
  // (R5) and rejected as a caller error, never a 403.
  if (scopeId === "*") {
    if (requiredRole !== "read") {
      return {
        ok: false,
        status: 400,
        code: "invalid_request",
        message: "wildcard scope '*' is not allowed for single-scope operations",
      };
    }
    return { ok: true, auth: { mode: "scoped", record } };
  }
  if (!keyAllowsScopeId(record, scopeId)) {
    return {
      ok: false,
      status: 403,
      code: "scope_forbidden",
      message: `key scopes do not include ${scopeId}`,
    };
  }
  return { ok: true, auth: { mode: "scoped", record } };
}

export interface AuthOptions {
  /** Legacy single credential from `CORTEX_API_KEY`; behaves as an all-scope admin. */
  apiKey?: string;
  /** Force `401` for unauthenticated requests when active scoped keys exist. */
  requireApiKey?: boolean;
  /**
   * HMAC secret for `cortex_ui_session` cookies (see `deriveUiSessionSecret`).
   * Supplied by the daemon from its own key material — zero new env vars. When
   * absent, cookie credentials are simply not honoured.
   */
  sessionSecret?: Buffer | Uint8Array;
}

function withSession(result: AuthResult, session: UiSessionSummary): AuthResult {
  if (!result.ok) return result;
  return { ok: true, auth: { ...result.auth, session } };
}

/**
 * Authenticate one request and enforce a minimum role (and scope, when known).
 *
 * `scopeId` is the request's target scope when the transport can supply it
 * (query string, JSON body or MCP arguments). It is only consulted for scoped
 * keys; a legacy key and open mode are scope-omnipotent.
 *
 * `verifyOptions` is forwarded verbatim into `keyStore.verify`, so a pure
 * read-only route (`GET /health`) can authenticate with `{ recordUsage: false }`
 * and never execute `UPDATE api_keys` — no request counter, no `last_used_at`,
 * no SQLite WAL write lock. Omitted, behaviour is byte-for-byte unchanged.
 */
export function authenticateRequest(
  request: Request,
  options: AuthOptions,
  keyStore: ApiKeyStore,
  requiredRole: ApiKeyRole,
  scopeId?: string,
  verifyOptions?: { recordUsage?: boolean },
): AuthResult {
  const presented = presentedApiKey(request);

  // A `cortex_ui_session` cookie is only consulted when no explicit header was
  // presented: a typed key always wins, and a cookie can never widen one.
  if (!presented && options.sessionSecret) {
    const token = presentedUiSession(request);
    const payload = token
      ? verifyUiSession(token, options.sessionSecret, keyStore, {
          ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        })
      : undefined;
    if (payload) {
      const csrf = cookieCsrfViolation(request);
      if (csrf) {
        return { ok: false, status: 403, code: "csrf_forbidden", message: csrf };
      }
      if (payload.mode === "scoped") {
        const record = payload.keyId ? keyStore.get(payload.keyId) : undefined;
        if (record) {
          // The live record wins: a revoked key already failed verification and
          // a downgraded role is enforced as the downgrade, not the snapshot.
          return withSession(
            enforceScoped(record, requiredRole, scopeId),
            { authenticated: true, role: record.role },
          );
        }
      } else {
        return {
          ok: true,
          auth: {
            mode: "legacy",
            session: { authenticated: true, role: payload.role },
          },
        };
      }
    }
  }

  // Legacy single-key mode: the static key is an all-scope admin, and a
  // scoped key minted through `/v1/keys` is accepted on its own terms.
  if (options.apiKey) {
    if (!presented) {
      return { ok: false, status: 401, code: "unauthorized", message: "missing X-API-Key" };
    }
    if (safeEqual(presented, options.apiKey)) {
      return { ok: true, auth: { mode: "legacy" } };
    }
    const verified = keyStore.verify(presented, verifyOptions);
    if (!verified.ok) {
      return { ok: false, status: 403, code: "invalid_api_key", message: "invalid X-API-Key" };
    }
    return enforceScoped(verified.record, requiredRole, scopeId);
  }

  // No legacy key. A presented credential is ALWAYS verified and enforced —
  // a revocable key must never degrade into open mode.
  if (presented) {
    const verified = keyStore.verify(presented, verifyOptions);
    if (!verified.ok) {
      const message =
        verified.reason === "missing"
          ? "missing X-API-Key"
          : `api key is ${verified.reason}`;
      return { ok: false, status: 401, code: "unauthorized", message };
    }
    return enforceScoped(verified.record, requiredRole, scopeId);
  }

  // Zero-credential requests: enforce only when the operator asked for it and
  // at least one active scoped key actually exists.
  if (isAuthEnforced(options, keyStore)) {
    return { ok: false, status: 401, code: "unauthorized", message: "missing X-API-Key" };
  }
  return { ok: true, auth: { mode: "open" } };
}

/**
 * Enforce a tool role and scope for an already-authenticated MCP caller.
 *
 * `args` is optional; when supplied the required role is resolved per action
 * (`cortex_sources { action: "catalog" }` is `read`, `git_connect` is `admin`).
 */
export function authorizeMcpCall(
  auth: RequestAuth,
  toolName: string,
  scopeId?: string,
  args?: Record<string, unknown>,
): void {
  if (auth.mode !== "scoped" || !auth.record) return;
  const required = requiredRoleForMcpTool(toolName, args);
  const decision = authorizeApiKey(auth.record, required, undefined);
  // A `"*"` hint is clipped (reads) or rejected with `invalid_request` (writes)
  // by the tool handler itself, so it must never be a premature middleware 403.
  const code = !decision.allowed
    ? decision.code
    : scopeId === "*"
      ? undefined
      : keyAllowsScopeId(auth.record, scopeId)
        ? undefined
        : "scope_forbidden";
  if (!code) return;
  const message = !decision.allowed
    ? decision.message
    : `key scopes do not include ${scopeId}`;
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  throw error;
}
