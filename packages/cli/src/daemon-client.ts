/**
 * Auto-detection of (and proxying to) an already-running `cortex serve`.
 *
 * A local CLI write opens SQLite directly. When the daemon owns the same store
 * that is a second competing writer — the `SQLITE_BUSY` footgun operators hit
 * after `cortex serve` + `cortex record`. This module answers exactly one
 * question before the CLI opens anything:
 *
 *   "Is a live daemon serving *this* data directory (and principal/store), and
 *    may this process talk to it?"
 *
 * and then offers a thin `fetch` wrapper that speaks the same `/v1/*` JSON the
 * daemon already serves, so the CLI can produce byte-identical output while
 * never touching SQLite.
 *
 * Fail-closed rules:
 *  - a daemon that requires a key and a caller without one throws
 *    `daemon.auth_required` instead of silently opening a second writer;
 *  - a daemon whose `/health` names a different principal or store than the
 *    one this invocation targets throws `daemon.mismatch`;
 *  - an explicitly requested `--daemon <url>` that does not answer throws
 *    `daemon.unreachable` (the operator asked for *that* daemon).
 */

import { resolve as resolvePath } from "node:path";

import { CortexError } from "@mocaos/cortex-core";

import {
  clearDaemonLock,
  isProcessAlive,
  readDaemonLock,
  type DaemonLock,
} from "./daemon-lock.ts";

type JsonObject = Record<string, unknown>;

/** The subset of `GET /health` this client relies on (plus forward-compat). */
export interface DaemonHealth {
  status?: string;
  ok?: boolean;
  version?: string;
  principalId?: string;
  apiKeyRequired?: boolean;
  scope?: string;
  /** Where the daemon says its store lives, when it advertises it. */
  storePath?: string;
  dbPath?: string;
  [key: string]: unknown;
}

export interface DaemonTarget {
  /** Normalized base URL, no trailing slash (`http://127.0.0.1:8787`). */
  url: string;
  /** Credential to send as `X-API-Key`, when the caller has one. */
  apiKey?: string;
  principalId?: string;
  dbPath?: string;
  health: DaemonHealth;
  /** How this target was found: an explicit `--daemon` or the lock file. */
  source: "flag" | "lock";
  pid?: number;
  lock?: DaemonLock;
}

export interface ResolveRunningDaemonOptions {
  dataDir: string;
  env?: Record<string, string | undefined>;
  /** `--daemon <url>`: probe this daemon instead of the lock file. */
  daemonUrl?: string;
  /** `--api-key` / `CORTEX_API_KEY`; sent on the probe and every proxy call. */
  apiKey?: string;
  /** Principal from `<dataDir>/identity.json`, when it is readable. */
  expectedPrincipalId?: string;
  /** Absolute SQLite path this invocation would otherwise open. */
  expectedDbPath?: string;
  fetchImpl?: typeof fetch;
  /** Health probe budget. Kept short: a CLI must not hang on a dead socket. */
  healthTimeoutMs?: number;
}

export interface ProxyCallOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  /** Whole-request budget; generous because `forget`/`recall` can be slow. */
  timeoutMs?: number;
}

const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
/**
 * Lock-file probe budget. Longer than an explicit `--daemon` probe: a busy
 * daemon (one finishing a heavy ingest or background index build) must not be
 * mistaken for "no daemon", which would send this process into a second
 * competing SQLite writer.
 */
const DEFAULT_LOCK_HEALTH_TIMEOUT_MS = 3_000;
const HEALTH_RETRY_BACKOFF_MS = 200;
const DEFAULT_PROXY_TIMEOUT_MS = 30_000;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * The daemon URL environment variable `resolveRemoteDaemonUrl()` reads.
 *
 * Declared here (not restated in `commands.ts`) so the CLI help, the resolver
 * and the tests all name exactly one knob.
 */
export const DAEMON_URL_ENV = "CORTEX_URL";

/**
 * Resolve the daemon a command should talk to over HTTP.
 *
 * Precedence: explicit `--daemon <url>` → `CORTEX_URL`. `undefined` means "no
 * remote target" and the caller stays local. The URL goes through
 * {@link normalizeDaemonUrl} (one dialect, one validation, no second copy).
 */
export function resolveRemoteDaemonUrl(
  flagUrl: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = nonEmpty(flagUrl) ?? nonEmpty(env[DAEMON_URL_ENV]);
  if (raw === undefined) return undefined;
  return normalizeDaemonUrl(raw);
}

/**
 * Normalize `--daemon` input into a base URL.
 *
 * Only `http://` and `https://` are proxied: any other scheme (`unix:`,
 * `file:`, `ftp:`, `javascript:`, …) and a protocol-relative `//host` are
 * rejected before a single `fetch`, so a typo can never turn into a request to
 * something that is not this Cortex daemon (nor a silent local fallback).
 * A bare `host:port` / `host` still gets `http://` prepended.
 */
export function normalizeDaemonUrl(raw: string): string {
  const value = nonEmpty(raw);
  if (!value) {
    throw new CortexError("invalid_request", "--daemon requires a URL (e.g. http://127.0.0.1:8787)");
  }
  let withScheme: string;
  if (value.startsWith("//")) {
    // Protocol-relative: ambiguous (a browser would inherit http/https).
    throw new CortexError(
      "invalid_request",
      `--daemon ${value} must be an explicit http:// or https:// URL`,
    );
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) {
    withScheme = value;
  } else if (/^[^/?#\s]+:\d+(?:[/?#].*)?$/u.test(value)) {
    // Bare `host:port` (IPv4, hostname or `[::1]:8787`): a port, not a scheme.
    withScheme = `http://${value}`;
  } else if (/^[a-z][a-z0-9+.-]*:/iu.test(value)) {
    const scheme = value.slice(0, value.indexOf(":"));
    throw new CortexError(
      "invalid_request",
      `--daemon ${value} uses the "${scheme}:" scheme; only http:// and https:// daemons are proxied`,
    );
  } else {
    withScheme = `http://${value}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new CortexError(
      "invalid_request",
      `--daemon ${value} is not a URL (expected http://<host>:<port>)`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CortexError("invalid_request", `--daemon ${value} must be http:// or https://`);
  }
  if (parsed.hostname.length === 0) {
    throw new CortexError(
      "invalid_request",
      `--daemon ${value} is not a URL (expected http://<host>:<port>)`,
    );
  }
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * A lock's bind address as a client-reachable loopback URL.
 *
 * A daemon bound to `0.0.0.0`/`::` is reachable on loopback; a client must not
 * dial the wildcard address itself (`http://0.0.0.0:8787` works on some hosts
 * and fails on others). IPv6 literals need brackets in a URL.
 */
export function daemonBaseUrl(host: string, port: number): string {
  let bare = nonEmpty(host) ?? "127.0.0.1";
  if (bare.startsWith("[") && bare.endsWith("]")) bare = bare.slice(1, -1);
  const lower = bare.toLowerCase();
  if (lower === "0.0.0.0") bare = "127.0.0.1";
  else if (lower === "::" || lower === "[::]") bare = "::1";
  const formatted = bare.includes(":") ? `[${bare}]` : bare;
  return `http://${formatted}:${port}`;
}

interface FetchJsonResult {
  ok: boolean;
  status: number;
  body?: JsonObject;
  error?: string;
  timedOut?: boolean;
}

async function fetchJson(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<FetchJsonResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut =
      (error as Error)?.name === "TimeoutError" || (error as Error)?.name === "AbortError";
    const message = timedOut
      ? `no answer within ${timeoutMs}ms`
      : (error as Error)?.message ?? String(error);
    return { ok: false, status: 0, error: message, timedOut };
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  let body: JsonObject | undefined;
  if (text.trim().length > 0) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        body = parsed as JsonObject;
      }
    } catch {
      /* a non-JSON body is reported through `status`, never trusted */
    }
  }
  return { ok: response.ok, status: response.status, ...(body ? { body } : {}) };
}

function authRequiredError(url: string): CortexError {
  return new CortexError(
    "daemon.auth_required",
    `daemon at ${url} requires an API key; pass --api-key, set CORTEX_API_KEY, ` +
      "or stop the daemon (or pass --local)",
    { url },
  );
}

type ProbeOutcome =
  | { kind: "ok"; health: DaemonHealth }
  | { kind: "auth" }
  | { kind: "unreachable"; reason: string; timedOut?: boolean }
  | { kind: "not_daemon"; reason: string };

async function probeHealthOnce(
  baseUrl: string,
  apiKey: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<ProbeOutcome> {
  const result = await fetchJson(
    `${baseUrl}/health`,
    {
      method: "GET",
      headers: {
        accept: "application/json",
        ...(apiKey ? { "x-api-key": apiKey } : {}),
      },
    },
    fetchImpl,
    timeoutMs,
  );
  if (result.error !== undefined) {
    return { kind: "unreachable", reason: result.error, timedOut: result.timedOut === true };
  }
  if (result.status === 401 || result.status === 403) return { kind: "auth" };
  if (!result.ok || !result.body) {
    const code = typeof result.body?.["code"] === "string" ? result.body["code"] : undefined;
    if (code === "unauthorized" || code === "invalid_api_key") return { kind: "auth" };
    return { kind: "not_daemon", reason: `HTTP ${result.status}` };
  }
  const health = result.body as DaemonHealth;
  return { kind: "ok", health };
}

async function probeHealth(
  baseUrl: string,
  apiKey: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  retryOnTimeout = true,
): Promise<ProbeOutcome> {
  const first = await probeHealthOnce(baseUrl, apiKey, fetchImpl, timeoutMs);
  if (first.kind !== "unreachable" || first.timedOut !== true || !retryOnTimeout) {
    return first;
  }
  // A transient GC pause or heavy background query can delay one `/health`
  // probe; retry once with a short backoff before declaring the daemon busy.
  // Connection refused fails fast above without sleeping.
  await new Promise((resolve) => setTimeout(resolve, Math.min(HEALTH_RETRY_BACKOFF_MS, Math.max(25, Math.floor(timeoutMs / 4)))));
  return probeHealthOnce(baseUrl, apiKey, fetchImpl, timeoutMs);
}

function samePath(left: string, right: string): boolean {
  return resolvePath(left) === resolvePath(right);
}

/**
 * Verify the probed daemon serves the store/principal this invocation targets.
 * Returns an error when it does not, `undefined` when it provably does (or the
 * daemon does not advertise the field).
 *
 * The local lock — written by the very daemon we are probing, and already
 * PID-checked — names the store this invocation targets, so it wins when it
 * exists. `/health`'s additive `storePath` is the cross-check for a daemon the
 * lock cannot vouch for (`--daemon <url>`), so a `cortex serve --db other.db`
 * in the same data dir can never silently receive this CLI's writes.
 */
function mismatchedStoreReason(
  health: DaemonHealth,
  options: Pick<ResolveRunningDaemonOptions, "expectedPrincipalId" | "expectedDbPath">,
  lock?: DaemonLock,
): string | undefined {
  const principal = nonEmpty(health.principalId) ?? nonEmpty(lock?.principalId);
  if (options.expectedPrincipalId && principal && principal !== options.expectedPrincipalId) {
    return `daemon principal ${principal} is not ${options.expectedPrincipalId}`;
  }
  const advertisedDb =
    nonEmpty(lock?.dbPath) ?? nonEmpty(health.storePath) ?? nonEmpty(health.dbPath);
  if (options.expectedDbPath && advertisedDb && !samePath(advertisedDb, options.expectedDbPath)) {
    return `daemon store ${advertisedDb} is not ${options.expectedDbPath}`;
  }
  return undefined;
}

const MISMATCH_HINT =
  "this CLI targets a different Cortex store/principal; pass --daemon <url> for that daemon, " +
  "stop the running daemon, or pass --local";

/**
 * Find the daemon that serves this invocation's store.
 *
 * Returns `undefined` when there is nothing safe and matching to proxy to (no
 * lock, dead PID, socket gone, a daemon still booting) — the caller then takes
 * the ordinary direct-SQLite path.
 */
export async function resolveRunningDaemon(
  options: ResolveRunningDaemonOptions,
): Promise<DaemonTarget | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = nonEmpty(options.apiKey) ?? nonEmpty(options.env?.CORTEX_API_KEY);
  const flagTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const lockTimeoutMs = options.healthTimeoutMs ?? DEFAULT_LOCK_HEALTH_TIMEOUT_MS;

  if (options.daemonUrl !== undefined) {
    const url = normalizeDaemonUrl(options.daemonUrl);
    const probe = await probeHealth(url, apiKey, fetchImpl, flagTimeoutMs);
    if (probe.kind === "auth") throw authRequiredError(url);
    if (probe.kind === "unreachable") {
      const stateLabel =
        probe.timedOut === true ? "daemon busy / timed out on /health" : "did not answer /health";
      throw new CortexError(
        "daemon.unreachable",
        `--daemon ${url} ${stateLabel} (${probe.reason}); retry shortly, start it, fix the URL, ` +
          "or omit --daemon to use the local store",
        { url, timedOut: probe.timedOut === true },
      );
    }
    if (probe.kind === "not_daemon") {
      throw new CortexError(
        "daemon.unreachable",
        `--daemon ${url} answered ${probe.reason} instead of numeric /health`,
        { url },
      );
    }
    if (
      probe.health.status !== "ok" &&
      !(probe.health.status === undefined && probe.health.ok === true)
    ) {
      throw new CortexError(
        "daemon.unreachable",
        `--daemon ${url} reported status ${String(probe.health.status)} instead of ok`,
        { url },
      );
    }
    const mismatch = mismatchedStoreReason(probe.health, options);
    if (mismatch) {
      throw new CortexError("daemon.mismatch", `${mismatch}; ${MISMATCH_HINT}`, { url });
    }
    return {
      url,
      ...(apiKey ? { apiKey } : {}),
      ...(nonEmpty(probe.health.principalId)
        ? { principalId: nonEmpty(probe.health.principalId) as string }
        : {}),
      health: probe.health,
      source: "flag",
    };
  }

  const lock = readDaemonLock(options.dataDir);
  if (!lock) return undefined;
  if (!isProcessAlive(lock.pid)) {
    // A crashed/killed daemon leaves the lock behind; sweep it so the next
    // invocation does not re-read a dead PID on every command.
    clearDaemonLock(options.dataDir, lock.pid);
    return undefined;
  }

  const url = daemonBaseUrl(lock.host, lock.port);
  const probe = await probeHealth(url, apiKey, fetchImpl, lockTimeoutMs);
  if (probe.kind === "auth") throw authRequiredError(url);
  // Alive but not (yet) answering /health: the daemon is still booting, or the
  // socket is half-open. Opening SQLite now would recreate the busy contention
  // we are here to avoid; the caller decides (it keeps the direct path, which is
  // still correct thanks to the 30s busy_timeout safety belt).
  if (probe.kind !== "ok") return undefined;
  if (probe.health.status !== "ok") return undefined;
  if (probe.health.apiKeyRequired === true && !apiKey) throw authRequiredError(url);

  const mismatch = mismatchedStoreReason(probe.health, options, lock);
  if (mismatch) throw new CortexError("daemon.mismatch", `${mismatch}; ${MISMATCH_HINT}`, { url });

  return {
    url,
    ...(apiKey ? { apiKey } : {}),
    ...(nonEmpty(probe.health.principalId)
      ? { principalId: nonEmpty(probe.health.principalId) as string }
      : nonEmpty(lock.principalId)
        ? { principalId: lock.principalId }
        : {}),
    ...(nonEmpty(probe.health.storePath) ?? nonEmpty(probe.health.dbPath)
      ? { dbPath: (nonEmpty(probe.health.storePath) ?? nonEmpty(probe.health.dbPath)) as string }
      : {}),
    health: probe.health,
    source: "lock",
    pid: lock.pid,
    lock,
  };
}

/**
 * `fetch` wrapper for one `/v1/*` call with the daemon's credential.
 *
 * Non-2xx `{ code, error }` bodies are re-raised as the same `CortexError` the
 * local path would throw, so `cortex <cmd> --json` reports identical envelopes
 * whether the operation ran in-process or over HTTP.
 */
export async function proxyDaemonJson(
  target: DaemonTarget,
  method: string,
  path: string,
  body?: unknown,
  options: ProxyCallOptions = {},
): Promise<JsonObject> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = nonEmpty(options.apiKey) ?? target.apiKey;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const url = `${target.url}${path.startsWith("/") ? path : `/${path}`}`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (apiKey) headers["x-api-key"] = apiKey;

  const result = await fetchJson(
    url,
    {
      method: method.toUpperCase(),
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
    fetchImpl,
    timeoutMs,
  );

  if (result.error !== undefined) {
    throw new CortexError(
      "daemon.unreachable",
      `daemon at ${target.url} did not answer ${method.toUpperCase()} ${path} ` +
        `(${result.error}); stop the daemon or pass --local to use the local store`,
      { url: target.url },
    );
  }

  if (!result.ok) {
    const code = nonEmpty(result.body?.["code"]);
    const message =
      nonEmpty(result.body?.["error"]) ??
      `daemon at ${target.url} answered HTTP ${result.status} for ${method.toUpperCase()} ${path}`;
    if (
      !apiKey &&
      (result.status === 401 ||
        (result.status === 403 &&
          code !== "scope_forbidden" &&
          code !== "scope_violation" &&
          code !== "insufficient_role"))
    ) {
      throw authRequiredError(target.url);
    }
    if (!apiKey && (code === "unauthorized" || code === "invalid_api_key")) {
      throw authRequiredError(target.url);
    }
    const details = result.body?.["details"];
    if (code) {
      throw new CortexError(
        code,
        message,
        typeof details === "object" && details !== null && !Array.isArray(details)
          ? (details as JsonObject)
          : {},
      );
    }
    throw new CortexError(
      "daemon.invalid_response",
      `${message} (not a Cortex error body); stop the daemon or pass --local`,
      { url: target.url, status: result.status },
    );
  }

  if (!result.body) {
    throw new CortexError(
      "daemon.invalid_response",
      `daemon at ${target.url} answered ${method.toUpperCase()} ${path} without a JSON object`,
      { url: target.url, status: result.status },
    );
  }
  return result.body;
}
