/**
 * `/ui` password / session login for the Inspector surface.
 *
 * A daemon that enforces auth (a legacy `CORTEX_API_KEY`, or
 * `CORTEX_REQUIRE_API_KEY` with at least one active scoped key) must not hand
 * an anonymous browser the workspace. `GET /ui` answers with the Sign-In
 * document until the request carries either a valid `cortex_ui_session` cookie
 * or a valid `X-API-Key` / `Authorization: Bearer` credential; `POST
 * /ui/login` exchanges a password for that cookie and `POST /ui/logout`
 * clears it.
 *
 * The session is stateless: `cortex_ui_session=<base64url(payload)>.<base64url(hmac)>`
 * signed with a secret derived from the daemon's own key material (the legacy
 * key plus the signing identity), so a rotated `CORTEX_API_KEY`, a restarted
 * daemon with a new identity, or a revoked scoped key all invalidate sessions
 * without any new `CORTEX_*` env var.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import type { ApiKeyRole, ApiKeyStore } from "@mocaos/cortex-core";
import { signInHtmlResponse } from "@mocaos/cortex-inspector";

export const UI_SESSION_COOKIE = "cortex_ui_session";
export const UI_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Login brute-force window: 10 consecutive failures per IP per 5 minutes. */
export const UI_LOGIN_WINDOW_MS = 5 * 60 * 1000;
export const UI_LOGIN_MAX_FAILURES = 10;
/** Hard cap on tracked client addresses so one hostile client cannot grow RAM. */
export const UI_LOGIN_MAX_TRACKED = 4096;
/** A login body is a single short credential; anything larger is rejected. */
const UI_LOGIN_MAX_BODY_BYTES = 8 * 1024;

const SESSION_ROLES: readonly ApiKeyRole[] = ["read", "ingest", "write", "admin"] as const;

export type UiSessionMode = "legacy" | "scoped";

/** The signed payload stored inside `cortex_ui_session`. */
export interface UiSessionPayload {
  v: 1;
  mode: UiSessionMode;
  /** Present only for `mode: "scoped"`; re-checked against `ApiKeyStore`. */
  keyId?: string;
  role: ApiKeyRole;
  /** Absolute expiry, epoch seconds. */
  exp: number;
}

/** Cookie-derived identity surfaced on `GET /health`. */
export interface UiSessionSummary {
  authenticated: true;
  role: ApiKeyRole;
}

// ---------------------------------------------------------------------------
// signing
// ---------------------------------------------------------------------------

/**
 * Derive the session-signing secret from existing daemon material only.
 *
 * `masterKey` is the already-derived repository/token key (`gitMasterKey`,
 * which honours `CORTEX_DATA_KEY`), `apiKey` is the legacy credential and
 * `identityKey` the daemon's private key. Zero new env vars, and a rotated
 * legacy key re-keys every session.
 */
export function deriveUiSessionSecret(
  masterKey: Uint8Array,
  apiKey: string | undefined,
  identityKey: string | undefined,
): Buffer {
  const material = `${apiKey ?? ""}\u0000${identityKey ?? ""}`;
  return createHmac("sha256", masterKey).update(material).digest();
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Sign one payload into the `payload.signature` cookie value. */
export function signUiSession(payload: UiSessionPayload, secret: Uint8Array): string {
  const body = base64url(JSON.stringify(payload));
  const signature = base64url(createHmac("sha256", secret).update(body).digest());
  return `${body}.${signature}`;
}

function signatureFor(body: string, secret: Uint8Array): string {
  return base64url(createHmac("sha256", secret).update(body).digest());
}

function decodePayload(body: string): UiSessionPayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const candidate = parsed as Partial<UiSessionPayload>;
  if (candidate.v !== 1) return undefined;
  if (candidate.mode !== "legacy" && candidate.mode !== "scoped") return undefined;
  if (typeof candidate.role !== "string") return undefined;
  if (!SESSION_ROLES.includes(candidate.role)) return undefined;
  if (typeof candidate.exp !== "number" || !Number.isFinite(candidate.exp)) return undefined;
  if (candidate.mode === "scoped" && (typeof candidate.keyId !== "string" || !candidate.keyId)) {
    return undefined;
  }
  const payload: UiSessionPayload = {
    v: 1,
    mode: candidate.mode,
    role: candidate.role,
    exp: candidate.exp,
  };
  if (candidate.mode === "scoped") payload.keyId = candidate.keyId;
  return payload;
}

/**
 * Verify a cookie value: signature, expiry, and — for scoped sessions — that
 * the minting key is still active in `ApiKeyStore`. A revoked key kills the
 * session on the next request, and a role change takes effect immediately
 * because the live record wins over the signed snapshot.
 */
export function verifyUiSession(
  token: string | undefined,
  secret: Uint8Array,
  keyStore: ApiKeyStore,
  now: () => number = Date.now,
): UiSessionPayload | undefined {
  const raw = typeof token === "string" ? token.trim() : "";
  if (raw.length === 0) return undefined;
  const separator = raw.lastIndexOf(".");
  if (separator <= 0 || separator === raw.length - 1) return undefined;
  const body = raw.slice(0, separator);
  const signature = raw.slice(separator + 1);
  if (!constantTimeEqual(signature, signatureFor(body, secret))) return undefined;

  const payload = decodePayload(body);
  if (!payload) return undefined;
  if (payload.exp * 1000 <= now()) return undefined;

  if (payload.mode === "scoped") {
    const record = payload.keyId ? keyStore.get(payload.keyId) : undefined;
    if (!record || !record.isActive || record.revokedAt !== undefined) return undefined;
    return { v: 1, mode: "scoped", keyId: record.id, role: record.role, exp: payload.exp };
  }
  return payload;
}

// ---------------------------------------------------------------------------
// cookies
// ---------------------------------------------------------------------------

/** Read one cookie value from the request's `Cookie` header. */
export function readRequestCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (typeof header !== "string" || header.length === 0) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    if (value.length === 0) return undefined;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

/** The session cookie value the request presents, if any. */
export function presentedUiSession(request: Request): string | undefined {
  return readRequestCookie(request, UI_SESSION_COOKIE);
}

/** `Set-Cookie` value for a freshly minted session. */
export function sessionCookieHeader(token: string, secure: boolean): string {
  const parts = [
    `${UI_SESSION_COOKIE}=${token}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${UI_SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** `Set-Cookie` value that deletes the session cookie. */
export function clearedSessionCookieHeader(): string {
  return `${UI_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

/** True when the browser reached the daemon over TLS (directly or via a proxy). */
export function isSecureRequest(request: Request, url: URL): boolean {
  if (url.protocol === "https:") return true;
  const forwarded = request.headers.get("x-forwarded-proto");
  return forwarded?.split(",")[0]?.trim().toLowerCase() === "https";
}

// ---------------------------------------------------------------------------
// login rate limit (per client address, bounded)
// ---------------------------------------------------------------------------

interface LoginAttempt {
  failures: number;
  resetAt: number;
}

const LOGIN_ATTEMPTS = new Map<string, LoginAttempt>();

function pruneLoginAttempts(now: number): void {
  for (const [key, attempt] of LOGIN_ATTEMPTS) {
    if (attempt.resetAt <= now) LOGIN_ATTEMPTS.delete(key);
  }
}

/** The client address behind a request; `x-forwarded-for` wins when proxied. */
export function clientAddress(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  if (first) return first;
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  return "local";
}

/**
 * Seconds a client must wait before trying again, or `0` when it may try now.
 * Only consecutive failures are counted; a success resets the window.
 */
export function loginRetryAfterSeconds(ip: string, now: number = Date.now()): number {
  const attempt = LOGIN_ATTEMPTS.get(ip);
  if (!attempt) return 0;
  if (attempt.resetAt <= now) {
    LOGIN_ATTEMPTS.delete(ip);
    return 0;
  }
  if (attempt.failures < UI_LOGIN_MAX_FAILURES) return 0;
  return Math.max(1, Math.ceil((attempt.resetAt - now) / 1000));
}

/** Record one failed attempt and return the new failure count for that IP. */
export function recordLoginFailure(ip: string, now: number = Date.now()): number {
  const existing = LOGIN_ATTEMPTS.get(ip);
  if (existing && existing.resetAt > now) {
    existing.failures += 1;
    LOGIN_ATTEMPTS.delete(ip);
    LOGIN_ATTEMPTS.set(ip, existing);
    return existing.failures;
  }
  if (LOGIN_ATTEMPTS.size >= UI_LOGIN_MAX_TRACKED) {
    pruneLoginAttempts(now);
    while (LOGIN_ATTEMPTS.size >= UI_LOGIN_MAX_TRACKED) {
      const oldest = LOGIN_ATTEMPTS.keys().next();
      if (oldest.done) break;
      LOGIN_ATTEMPTS.delete(oldest.value);
    }
  }
  LOGIN_ATTEMPTS.delete(ip);
  LOGIN_ATTEMPTS.set(ip, { failures: 1, resetAt: now + UI_LOGIN_WINDOW_MS });
  return 1;
}

/** Successful login clears the streak for that client. */
export function resetLoginFailures(ip: string): void {
  LOGIN_ATTEMPTS.delete(ip);
}

/** Test hook: forget every tracked client address. */
export function clearLoginFailures(): void {
  LOGIN_ATTEMPTS.clear();
}

// ---------------------------------------------------------------------------
// login / logout handlers
// ---------------------------------------------------------------------------

export interface UiLoginContext {
  request: Request;
  /** Legacy `CORTEX_API_KEY`, when configured. */
  apiKey?: string;
  /** Derived session secret (see `deriveUiSessionSecret`). */
  secret: Uint8Array;
  keyStore: ApiKeyStore;
  /** Auth is not enforced at all: every login is trivially accepted. */
  open: boolean;
  /** The daemon base the form posts back to (cookie `Secure` + redirects). */
  url: URL;
  now?: () => number;
}

interface LoginCredentials {
  secret: string;
}

function safeEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

function isFormRequest(request: Request): boolean {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  return (
    contentType.includes("application/x-www-form-urlencoded") ||
    contentType.includes("multipart/form-data")
  );
}

async function readLoginCredentials(request: Request): Promise<LoginCredentials | undefined> {
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > UI_LOGIN_MAX_BODY_BYTES) return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;

  if (isFormRequest(request)) {
    const params = new URLSearchParams(trimmed);
    const secret = params.get("password") ?? params.get("apiKey") ?? params.get("api_key");
    return secret && secret.trim().length > 0 ? { secret: secret.trim() } : undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const params = new URLSearchParams(trimmed);
    const secret = params.get("password") ?? params.get("apiKey");
    return secret && secret.trim().length > 0 ? { secret: secret.trim() } : undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const candidate = parsed as Record<string, unknown>;
  const raw = candidate["password"] ?? candidate["apiKey"] ?? candidate["api_key"];
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  return { secret: raw.trim() };
}

function jsonResponse(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
  });
}

function loginFailureResponse(
  request: Request,
  status: 401 | 429,
  message: string,
  extra: Record<string, string> = {},
): Response {
  if (isFormRequest(request)) {
    const response = signInHtmlResponse({ error: message }, status);
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    return new Response(response.body, { status, headers });
  }
  return jsonResponse(
    {
      success: false,
      error: message,
      code: status === 429 ? "too_many_attempts" : "invalid_credentials",
    },
    status,
    extra,
  );
}

function redirectToUi(url: URL): Response {
  return new Response(null, {
    status: 303,
    headers: { location: "/ui", "cache-control": "no-store" },
  });
}

/**
 * `POST /ui/login`.
 *
 * Accepts `application/json` (`{ password }` or `{ apiKey }`) and
 * `application/x-www-form-urlencoded` (`password=…`). JSON callers get a JSON
 * verdict; form callers get `303 See Other` to `/ui` on success and the
 * Sign-In document with an inline error otherwise.
 */
export async function handleUiLogin(ctx: UiLoginContext): Promise<Response> {
  const now = ctx.now ?? Date.now;
  const ip = clientAddress(ctx.request);
  const form = isFormRequest(ctx.request);

  const retryAfter = loginRetryAfterSeconds(ip, now());
  if (retryAfter > 0) {
    return loginFailureResponse(
      ctx.request,
      429,
      "Too many attempts — wait a few minutes and try again.",
      { "retry-after": String(retryAfter) },
    );
  }

  const credentials = await readLoginCredentials(ctx.request);
  if (!credentials) {
    return loginFailureResponse(ctx.request, 401, "Enter your API key or password.");
  }

  let role: ApiKeyRole = "admin";
  let scopes: string[] = ["*"];
  let mode: UiSessionMode = "legacy";
  let keyId: string | undefined;

  if (ctx.open) {
    // Keyless loopback daemon: the login form is never shown, but a POSTed
    // credential must still land on a working session instead of a dead end.
    role = "admin";
  } else if (ctx.apiKey && safeEqual(credentials.secret, ctx.apiKey)) {
    role = "admin";
    mode = "legacy";
  } else {
    const verified = ctx.keyStore.verify(credentials.secret, { recordUsage: false });
    if (!verified.ok) {
      recordLoginFailure(ip, now());
      return loginFailureResponse(ctx.request, 401, "Invalid API key or password.");
    }
    role = verified.record.role;
    scopes = [...verified.record.scopes];
    mode = "scoped";
    keyId = verified.record.id;
  }

  resetLoginFailures(ip);
  const payload: UiSessionPayload = {
    v: 1,
    mode,
    role,
    exp: Math.floor(now() / 1000) + UI_SESSION_TTL_SECONDS,
  };
  if (mode === "scoped" && keyId) payload.keyId = keyId;
  const token = signUiSession(payload, ctx.secret);
  const cookie = sessionCookieHeader(token, isSecureRequest(ctx.request, ctx.url));

  if (form) {
    return new Response(null, {
      status: 303,
      headers: { location: "/ui", "set-cookie": cookie, "cache-control": "no-store" },
    });
  }
  return jsonResponse({ success: true, role, scopes }, 200, { "set-cookie": cookie });
}

/** `POST /ui/logout` — clear the cookie; sessions are stateless. */
export function handleUiLogout(): Response {
  return jsonResponse(
    { success: true },
    200,
    { "set-cookie": clearedSessionCookieHeader() },
  );
}
