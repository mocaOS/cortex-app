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

export type AuthMode = "open" | "legacy" | "scoped";

/** Identity a request proved, for downstream scope checks. */
export interface RequestAuth {
  mode: AuthMode;
  /** Present only for `mode: "scoped"`. */
  record?: ApiKeyRecord;
}

export type AuthFailureCode =
  | "unauthorized"
  | "invalid_api_key"
  | "insufficient_role"
  | "scope_forbidden";

export interface AuthFailure {
  ok: false;
  status: 401 | 403;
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
  if (route === "/v1/sources/github") {
    if (verb === "POST") return "admin";
    return "read";
  }
  if (route.startsWith("/v1/sources/github/")) {
    if (route.endsWith("/sync")) return "ingest";
    return "admin";
  }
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

  // Background LLM enrichment starts ingest-grade work; status polling only reads.
  if (route === "/v1/enrich" || route === "/v1/reembed") {
    return verb === "GET" || verb === "HEAD" ? "read" : "ingest";
  }
  if (route === "/v1/enrich/status" || route === "/v1/reembed/status") return "read";

  if (route === "/v1/assert" || route === "/v1/forget" || route === "/v1/forget/by-source") {
    return "write";
  }
  // Read-only graph/recall POSTs are still `read`: they compute, never write.
  if (route === "/v1/recall" || route === "/v1/graph" || route === "/v1/graph/entity") {
    return "read";
  }
  if (route.startsWith("/v1/graph/communities/")) return "read";
  if (route === "/v1/documents") return verb === "DELETE" ? "write" : "read";
  if (route === "/v1/watch" || route === "/v1/work" || route === "/v1/scopes") {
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
  cortex_watch: "write",
};

/** Minimum role for one MCP tool; unknown tools default to `write`. */
export function requiredRoleForMcpTool(name: string): ApiKeyRole {
  return MCP_TOOL_ROLES[name] ?? "write";
}

/**
 * Scope allowlist check that tolerates the daemon's alias form: a key minted
 * for `scope:team-a` also matches a request for `team-a` (and vice versa).
 */
export function keyAllowsScopeId(record: ApiKeyRecord, scopeId?: string): boolean {
  if (!scopeId) return true;
  if (record.scopes.includes("*")) return true;
  const candidates = scopeId.startsWith("scope:")
    ? [scopeId, scopeId.slice("scope:".length)]
    : [scopeId, `scope:${scopeId}`];
  return candidates.some((candidate) => record.scopes.includes(candidate));
}

function isEnforcedByEnv(): boolean {
  const raw = process.env.CORTEX_REQUIRE_API_KEY;
  if (typeof raw !== "string") return false;
  return ["on", "true", "1", "yes"].includes(raw.trim().toLowerCase());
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
}

/**
 * Authenticate one request and enforce a minimum role (and scope, when known).
 *
 * `scopeId` is the request's target scope when the transport can supply it
 * (query string, JSON body or MCP arguments). It is only consulted for scoped
 * keys; a legacy key and open mode are scope-omnipotent.
 */
export function authenticateRequest(
  request: Request,
  options: AuthOptions,
  keyStore: ApiKeyStore,
  requiredRole: ApiKeyRole,
  scopeId?: string,
): AuthResult {
  const presented = presentedApiKey(request);

  // Legacy single-key mode: the static key is an all-scope admin, and a
  // scoped key minted through `/v1/keys` is accepted on its own terms.
  if (options.apiKey) {
    if (!presented) {
      return { ok: false, status: 401, code: "unauthorized", message: "missing X-API-Key" };
    }
    if (safeEqual(presented, options.apiKey)) {
      return { ok: true, auth: { mode: "legacy" } };
    }
    const verified = keyStore.verify(presented);
    if (!verified.ok) {
      return { ok: false, status: 403, code: "invalid_api_key", message: "invalid X-API-Key" };
    }
    return enforceScoped(verified.record, requiredRole, scopeId);
  }

  // No legacy key. A presented credential is ALWAYS verified and enforced —
  // a revocable key must never degrade into open mode.
  if (presented) {
    const verified = keyStore.verify(presented);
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
  const enforced = options.requireApiKey === true || isEnforcedByEnv();
  if (enforced && keyStore.hasActiveKeys()) {
    return { ok: false, status: 401, code: "unauthorized", message: "missing X-API-Key" };
  }
  return { ok: true, auth: { mode: "open" } };
}

/** Enforce a tool role and scope for an already-authenticated MCP caller. */
export function authorizeMcpCall(
  auth: RequestAuth,
  toolName: string,
  scopeId?: string,
): void {
  if (auth.mode !== "scoped" || !auth.record) return;
  const required = requiredRoleForMcpTool(toolName);
  const decision = authorizeApiKey(auth.record, required, undefined);
  const code = !decision.allowed
    ? decision.code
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
