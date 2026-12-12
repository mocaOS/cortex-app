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
 * key plus the signing identity), so a restarted daemon with a new identity or
 * a revoked scoped key invalidates sessions without any new `CORTEX_*` env
 * var. A legacy (`mode: "legacy"`) payload additionally carries a
 * `keyHash` fingerprint, so rotating `CORTEX_API_KEY` kills every old cookie
 * immediately — and a legacy cookie is never honoured by a daemon that has no
 * legacy key configured (a keyless/open daemon can never be entered with a
 * cookie minted while it was open).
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
export const UI_LOGIN_MAX_BODY_BYTES = 8 * 1024;

const SESSION_ROLES: readonly ApiKeyRole[] = ["read", "ingest", "write", "admin"] as const;

export type UiSessionMode = "legacy" | "scoped";

/** The signed payload stored inside `cortex_ui_session`. */
export interface UiSessionPayload {
  v: 1;
  mode: UiSessionMode;
  /** Present only for `mode: "scoped"`; re-checked against `ApiKeyStore`. */
  keyId?: string;
  /**
   * Present only for `mode: "legacy"`: the first 16 hex chars of
   * `sha256(options.apiKey)`. Never the key itself, and rotating the key makes
   * every previously minted cookie fail verification.
   */
  keyHash?: string;
  role: ApiKeyRole;
  /** Absolute expiry, epoch seconds. */
  exp: number;
}

/** Cookie-derived identity surfaced on `GET /health`. */
export interface UiSessionSummary {
  authenticated: true;
  role: ApiKeyRole;
}

/** Verification inputs: the cookie secret plus the daemon's live credential. */
export interface UiSessionVerifyOptions {
  /** Legacy `CORTEX_API_KEY` currently configured on this daemon, if any. */
  apiKey?: string;
  now?: () => number;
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

/**
 * Rotation fingerprint of the legacy credential: `sha256(apiKey)[0..16)`.
 * A one-way 64-bit tag — enough to detect rotation, never enough to guess.
 */
export function apiKeyFingerprint(apiKey: string | undefined): string | undefined {
  const value = typeof apiKey === "string" ? apiKey.trim() : "";
  if (value.length === 0) return undefined;
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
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
  if (typeof candidate.keyHash === "string") payload.keyHash = candidate.keyHash;
  return payload;
}

/**
 * Verify a cookie value: signature, expiry, and — for scoped sessions — that
 * the minting key is still active in `ApiKeyStore`. A revoked key kills the
 * session on the next request, and a role change takes effect immediately
 * because the live record wins over the signed snapshot.
 *
 * Legacy sessions are only honoured by a daemon that actually has a legacy key
 * configured, and only for cookies minted against that exact key. This is what
 * makes an open (keyless) daemon unreachable with a stale cookie, and what
 * makes a `CORTEX_API_KEY` rotation invalidate every outstanding browser.
 */
export function verifyUiSession(
  token: string | undefined,
  secret: Uint8Array,
  keyStore: ApiKeyStore,
  options: UiSessionVerifyOptions = {},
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
  const now = options.now ?? Date.now;
  if (payload.exp * 1000 <= now()) return undefined;

  if (payload.mode === "scoped") {
    const record = payload.keyId ? keyStore.get(payload.keyId) : undefined;
    if (!record || !record.isActive || record.revokedAt !== undefined) return undefined;
    return { v: 1, mode: "scoped", keyId: record.id, role: record.role, exp: payload.exp };
  }

  // Legacy: the daemon must still have the exact key the cookie was minted for.
  const liveFingerprint = apiKeyFingerprint(options.apiKey);
  if (!liveFingerprint) return undefined;
  if (typeof payload.keyHash !== "string") return undefined;
  if (!constantTimeEqual(payload.keyHash, liveFingerprint)) return undefined;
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

/**
 * `Set-Cookie` value that deletes the session cookie. `Secure` mirrors the
 * request exactly like the minted cookie, so a browser on HTTPS still accepts
 * the deletion.
 */
export function clearedSessionCookieHeader(secure = false): string {
  const parts = [
    `${UI_SESSION_COOKIE}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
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
  /** Consecutive failures inside the current window. */
  fails: number;
  /** Start of the current failure window. */
  windowStart: number;
  /** Set once `fails` reaches the limit; `0` while not blocked. */
  blockedUntil: number;
}

const LOGIN_ATTEMPTS = new Map<string, LoginAttempt>();

function attemptExpired(attempt: LoginAttempt, now: number): boolean {
  return attempt.windowStart + UI_LOGIN_WINDOW_MS <= now && attempt.blockedUntil <= now;
}

function pruneLoginAttempts(now: number): void {
  for (const [key, attempt] of LOGIN_ATTEMPTS) {
    if (attemptExpired(attempt, now)) LOGIN_ATTEMPTS.delete(key);
  }
}

/**
 * Key one login attempt by the real peer, not by a client-supplied header.
 *
 * `x-real-ip` / `x-forwarded-for` are attacker-controlled unless the socket
 * peer is a local/LAN proxy, so they are honoured only for loopback, RFC1918,
 * link-local and ULA peers; a direct (public) caller is keyed strictly on its
 * socket address. The forwarded value used is the rightmost non-private hop,
 * which is the hop the nearest trusted proxy appended.
 */
export function clientAddress(request: Request, peerAddress?: string): string {
  const peer = normalizeAddress(peerAddress);
  if (!peer) {
    // A transport that cannot report a peer (tests, embedded) still has to key
    // on something stable rather than on a spoofable header.
    return "local";
  }
  if (!isPrivateAddress(peer)) return peer;

  const real = normalizeAddress(request.headers.get("x-real-ip") ?? undefined);
  if (real && looksLikeAddress(real)) return real;

  const forwarded = forwardedAddress(request.headers.get("x-forwarded-for"));
  if (forwarded) return forwarded;
  return peer;
}

/**
 * Rightmost non-private `x-forwarded-for` hop, falling back to the leftmost
 * hop when a proxy chain is entirely private (a LAN client behind a LAN proxy).
 */
function forwardedAddress(header: string | null): string | undefined {
  if (typeof header !== "string" || header.length === 0) return undefined;
  const hops = header
    .split(",")
    .map((hop) => normalizeAddress(hop))
    .filter((hop): hop is string => typeof hop === "string" && looksLikeAddress(hop));
  const first = hops[0];
  if (first === undefined) return undefined;
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    const hop = hops[index];
    if (hop !== undefined && !isPrivateAddress(hop)) return hop;
  }
  return first;
}

/** A forwarded value is only usable when it actually looks like an address. */
function looksLikeAddress(value: string): boolean {
  if (ipv4Parts(value)) return true;
  return value.includes(":") && /^[0-9a-f:.]{2,45}$/u.test(value);
}

/** Normalize an address for keying: drop ports/zones, unwrap `::ffff:` v4. */
function normalizeAddress(raw: string | undefined): string | undefined {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value.length === 0) return undefined;
  let host = value;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end > 0) host = host.slice(1, end);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/u.test(host)) {
    host = host.slice(0, host.lastIndexOf(":"));
  }
  const zone = host.indexOf("%");
  if (zone > 0) host = host.slice(0, zone);
  host = host.toLowerCase();
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (ipv4Parts(mapped)) return mapped;
  }
  return host;
}

function ipv4Parts(ip: string): [number, number, number, number] | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(ip);
  if (!match) return undefined;
  const parts = match.slice(1).map((part) => Number(part));
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined;
  return parts as [number, number, number, number];
}

/**
 * Loopback bind/peer host: `localhost`, `127.0.0.0/8`, `::1`.
 *
 * Case-insensitive, tolerant of a `[::1]` bracket pair and of a trailing dot
 * (`localhost.`), and never true for a wildcard (`0.0.0.0`, `::`) — a wildcard
 * is reachable from the network even though its address family is local.
 */
export function isLoopbackHost(host: string): boolean {
  const raw = typeof host === "string" ? host.trim() : "";
  if (raw.length === 0) return false;
  let value = raw;
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  value = value.toLowerCase();
  if (value.endsWith(".")) value = value.slice(0, -1);
  if (value === "localhost") return true;
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (value === "::ffff:127.0.0.1") return true;
  const v4 = ipv4Parts(value);
  return v4 !== undefined && v4[0] === 127;
}

/**
 * Loopback, RFC1918, CGNAT/link-local and ULA space: the peers a local proxy
 * plausibly connects from, i.e. the only peers whose forwarded headers mean
 * anything.
 */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ipv4Parts(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 0 || a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const value = ip.toLowerCase();
  if (value === "::1" || value === "::") return true;
  if (/^f[cd][0-9a-f]{0,2}:/u.test(value)) return true; // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]?:/u.test(value)) return true; // fe80::/10 link-local
  return false;
}

/**
 * Single shared bucket that keeps fresh addresses throttled once every one of
 * the `UI_LOGIN_MAX_TRACKED` ordinary slots is actively blocked. It is exempt
 * from eviction, so the map stays bounded at `MAX_TRACKED + 1` and a saturated
 * limiter can never leave a new client unthrottled.
 */
const OVERFLOW_BUCKET = "__overflow__";

/** Seconds inside an attempt's block window, or `0` when it may try now. */
function retryAfterOf(attempt: LoginAttempt, now: number): number {
  if (attempt.blockedUntil <= now) return 0;
  return Math.max(1, Math.ceil((attempt.blockedUntil - now) / 1000));
}

/**
 * Seconds a client must wait before trying again, or `0` when it may try now.
 * Only consecutive failures are counted; a success resets the window. While the
 * map is saturated a fresh (or expired) address inherits the shared overflow
 * block — otherwise a flood that filled every slot would buy unlimited tries.
 */
export function loginRetryAfterSeconds(ip: string, now: number = Date.now()): number {
  const own = LOGIN_ATTEMPTS.get(ip);
  if (own) {
    if (!attemptExpired(own, now)) return retryAfterOf(own, now);
    LOGIN_ATTEMPTS.delete(ip);
  }
  if (LOGIN_ATTEMPTS.size >= UI_LOGIN_MAX_TRACKED) {
    const overflow = LOGIN_ATTEMPTS.get(OVERFLOW_BUCKET);
    if (overflow) {
      if (attemptExpired(overflow, now)) {
        LOGIN_ATTEMPTS.delete(OVERFLOW_BUCKET);
        return 0;
      }
      return retryAfterOf(overflow, now);
    }
  }
  return 0;
}

/** Add one failure to an existing attempt and re-insert it (touch order). */
function bumpLoginAttempt(key: string, attempt: LoginAttempt, now: number): number {
  attempt.fails += 1;
  if (attempt.fails >= UI_LOGIN_MAX_FAILURES) {
    attempt.blockedUntil = now + UI_LOGIN_WINDOW_MS;
  }
  LOGIN_ATTEMPTS.delete(key);
  LOGIN_ATTEMPTS.set(key, attempt);
  return attempt.fails;
}

/** Record one failed attempt and return the new failure count for that IP. */
export function recordLoginFailure(ip: string, now: number = Date.now()): number {
  const existing = LOGIN_ATTEMPTS.get(ip);
  if (existing) {
    if (!attemptExpired(existing, now)) return bumpLoginAttempt(ip, existing, now);
    LOGIN_ATTEMPTS.delete(ip);
  }

  if (LOGIN_ATTEMPTS.size >= UI_LOGIN_MAX_TRACKED) {
    pruneLoginAttempts(now);
    // Evict only entries that are NOT currently blocked, lowest failure count
    // first, so a hostile flood of fresh addresses can never free a
    // rate-limited attacker early. The overflow bucket is never a victim.
    while (LOGIN_ATTEMPTS.size >= UI_LOGIN_MAX_TRACKED) {
      let victim: string | undefined;
      let victimFails = Number.POSITIVE_INFINITY;
      for (const [key, attempt] of LOGIN_ATTEMPTS) {
        if (key === OVERFLOW_BUCKET) continue;
        if (attempt.blockedUntil > now) continue;
        if (attempt.fails < victimFails) {
          victimFails = attempt.fails;
          victim = key;
        }
      }
      if (victim === undefined) break; // every slot is actively blocked
      LOGIN_ATTEMPTS.delete(victim);
    }
    if (LOGIN_ATTEMPTS.size >= UI_LOGIN_MAX_TRACKED) {
      // Every slot is actively blocked: throttle this and every other fresh
      // address through the single shared overflow bucket (cap `MAX + 1`).
      const overflow = LOGIN_ATTEMPTS.get(OVERFLOW_BUCKET);
      if (overflow) {
        if (!attemptExpired(overflow, now)) return bumpLoginAttempt(OVERFLOW_BUCKET, overflow, now);
        LOGIN_ATTEMPTS.delete(OVERFLOW_BUCKET);
      }
      LOGIN_ATTEMPTS.set(OVERFLOW_BUCKET, { fails: 1, windowStart: now, blockedUntil: 0 });
      return 1;
    }
  }

  LOGIN_ATTEMPTS.delete(ip);
  LOGIN_ATTEMPTS.set(ip, { fails: 1, windowStart: now, blockedUntil: 0 });
  return 1;
}

/**
 * Successful login clears the streak for that client only — the shared
 * overflow bucket is left untouched so one lucky address cannot re-open the
 * door for everyone else while the map is saturated.
 */
export function resetLoginFailures(ip: string): void {
  if (ip === OVERFLOW_BUCKET) return;
  LOGIN_ATTEMPTS.delete(ip);
}

/** Test hook: forget every tracked client address. */
export function clearLoginFailures(): void {
  LOGIN_ATTEMPTS.clear();
}

/** Test hook: how many client addresses the limiter is currently holding. */
export function trackedLoginAttempts(): number {
  return LOGIN_ATTEMPTS.size;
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
  /**
   * Auth is enforced. When it is not, an unknown secret still gets an open
   * verdict (`mode: "open"`) and — crucially — no cookie: an open daemon must
   * never mint a `legacy` admin session that could outlive the open window.
   */
  enforced: boolean;
  /** Socket peer address reported by the HTTP transport (spoof-proof keying). */
  peerAddress?: string;
  /** The daemon base the form posts back to (cookie `Secure` + redirects). */
  url: URL;
  now?: () => number;
}

interface LoginCredentials {
  secret: string;
}

const BODY_TOO_LARGE = "too_large";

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

/**
 * Read the login body under a strict byte cap.
 *
 * The declared `content-length` is rejected before a single byte is read, and
 * the stream is accumulated manually so a chunked/lying request is cancelled
 * the instant it crosses 8 KiB — never an unbounded `request.text()`.
 */
async function readLoginBody(
  request: Request,
  limit: number = UI_LOGIN_MAX_BODY_BYTES,
): Promise<string | typeof BODY_TOO_LARGE | undefined> {
  const declared = request.headers.get("content-length");
  if (typeof declared === "string" && declared.trim().length > 0) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > limit) return BODY_TOO_LARGE;
  }
  const stream = request.body;
  if (!stream) return undefined;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        return BODY_TOO_LARGE;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

async function readLoginCredentials(
  request: Request,
): Promise<LoginCredentials | typeof BODY_TOO_LARGE | undefined> {
  const body = await readLoginBody(request);
  if (body === BODY_TOO_LARGE) return BODY_TOO_LARGE;
  const trimmed = (body ?? "").trim();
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

const LOGIN_FAILURE_CODES: Record<number, string> = {
  401: "invalid_credentials",
  413: "payload_too_large",
  429: "too_many_attempts",
};

function loginFailureResponse(
  request: Request,
  status: 401 | 413 | 429,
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
      code: LOGIN_FAILURE_CODES[status] ?? "invalid_credentials",
    },
    status,
    extra,
  );
}

function redirectToUi(): Response {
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
 * verdict; form callers get `303 See Other` to `/ui` on success.
 *
 * A provided secret is ALWAYS verified — legacy key first, then any active
 * scoped key — even when auth is not enforced, so a `read` key can only ever
 * produce a `read` session. Only when nothing matches and the daemon is open
 * does the caller get an `open` verdict, and that verdict carries no cookie.
 */
export async function handleUiLogin(ctx: UiLoginContext): Promise<Response> {
  const now = ctx.now ?? Date.now;
  const ip = clientAddress(ctx.request, ctx.peerAddress);
  // Form posts redirect to the workspace; JSON callers get the verdict inline.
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
  if (credentials === BODY_TOO_LARGE) {
    return loginFailureResponse(
      ctx.request,
      413,
      `Login payload exceeds ${UI_LOGIN_MAX_BODY_BYTES} bytes.`,
    );
  }
  if (!credentials) {
    return loginFailureResponse(ctx.request, 401, "Enter your API key or password.");
  }

  const legacyFingerprint = apiKeyFingerprint(ctx.apiKey);
  let mode: UiSessionMode;
  let role: ApiKeyRole;
  let scopes: string[];
  let keyId: string | undefined;

  if (ctx.apiKey && legacyFingerprint && safeEqual(credentials.secret, ctx.apiKey)) {
    mode = "legacy";
    role = "admin";
    scopes = ["*"];
  } else {
    const verified = ctx.keyStore.verify(credentials.secret, { recordUsage: false });
    if (!verified.ok) {
      if (!ctx.enforced) {
        // Open daemon: no cookie, no admin escalation — just say the workspace
        // is already reachable. (The form is never served in open mode.)
        resetLoginFailures(ip);
        if (form) return redirectToUi();
        return jsonResponse(
          { success: true, mode: "open", role: "admin", scopes: ["*"] },
          200,
        );
      }
      recordLoginFailure(ip, now());
      return loginFailureResponse(ctx.request, 401, "Invalid API key or password.");
    }
    mode = "scoped";
    role = verified.record.role;
    scopes = [...verified.record.scopes];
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
  if (mode === "legacy" && legacyFingerprint) payload.keyHash = legacyFingerprint;
  const token = signUiSession(payload, ctx.secret);
  const cookie = sessionCookieHeader(token, isSecureRequest(ctx.request, ctx.url));

  if (form) {
    return new Response(null, {
      status: 303,
      headers: { location: "/ui", "set-cookie": cookie, "cache-control": "no-store" },
    });
  }
  return jsonResponse({ success: true, mode, role, scopes }, 200, { "set-cookie": cookie });
}

/** `POST /ui/logout` — clear the cookie; sessions are stateless. */
export function handleUiLogout(request: Request, url: URL): Response {
  return jsonResponse(
    { success: true },
    200,
    { "set-cookie": clearedSessionCookieHeader(isSecureRequest(request, url)) },
  );
}
