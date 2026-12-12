/**
 * Non-loopback bind safety for the daemon.
 *
 * Minute-1 onboarding stays frictionless: `127.0.0.1`, `::1` and `localhost`
 * never need a credential. The moment `--host` (or `CORTEX_HOST`) names a
 * non-loopback address, an unauthenticated daemon is reachable by everyone who
 * can route to it — so the default is to FAIL CLOSED before `server.listen()`
 * and name the exact remediation. `--insecure-bind` is the one explicit opt-in
 * and it always carries a security warning.
 *
 * `cortex service install` runs the same guard, so an operator cannot generate
 * a systemd/launchd unit bound to `0.0.0.0` with no auth without saying so.
 */

import { ApiKeyStore, CortexError } from "@mocaos/cortex-core";

import { isAuthEnforced } from "./auth.ts";
import { isLoopbackHost, isPrivateAddress } from "./ui-auth.ts";

export type BindLevel = "loopback" | "private" | "public";

export interface BindSafety {
  level: BindLevel;
  /** Present only when `--insecure-bind` let an unauthenticated bind through. */
  warning?: string;
}

export interface AssertSafeBindOptions {
  /** The address `server.listen()` would bind. */
  host: string;
  /** `isAuthEnforced(...)`: this daemon demands a credential on every request. */
  authEnforced: boolean;
  /** `--insecure-bind`: accept unauthenticated non-loopback exposure. */
  insecureBind?: boolean;
}

const TRUTHY = new Set(["on", "true", "1", "yes"]);

/** `CORTEX_REQUIRE_API_KEY` accepts the values `auth.ts` already documents. */
export function isRequireApiKeyValue(raw: unknown): boolean {
  return typeof raw === "string" && TRUTHY.has(raw.trim().toLowerCase());
}

function bareHost(host: string): string {
  const value = host.trim();
  if (value.startsWith("[") && value.endsWith("]")) return value.slice(1, -1);
  return value;
}

/**
 * Classify one bind address. Everything that is not provably loopback or
 * RFC1918/ULA/link-local is `public` (including a hostname: it resolves
 * somewhere unknown, so it may not be treated as private).
 *
 * The two wildcards are `public` even though `isPrivateAddress` answers `true`
 * for them: that predicate keys login attempts by *peer* address (`0/8` is
 * "local"), while a wildcard **bind** listens on every interface.
 */
export function bindLevel(host: string): BindLevel {
  if (isLoopbackHost(host)) return "loopback";
  const bare = bareHost(host).toLowerCase();
  if (bare === "0.0.0.0" || bare === "::") return "public";
  return isPrivateAddress(bare) ? "private" : "public";
}

/**
 * Gate one non-loopback bind.
 *
 * @throws CortexError `bind.insecure` when the address is not loopback, auth is
 *   not enforced and `--insecure-bind` was not passed.
 */
export function assertSafeBind(options: AssertSafeBindOptions): BindSafety {
  const level = bindLevel(options.host);
  if (level === "loopback") return { level };
  if (options.authEnforced) return { level };
  if (options.insecureBind) {
    return {
      level,
      warning:
        `binding ${bareHost(options.host)} (${level}) without authentication because ` +
        "--insecure-bind was passed; anyone who can reach this address can read and write the store",
    };
  }
  throw new CortexError(
    "bind.insecure",
    `refusing to bind ${bareHost(options.host)} (${level}) without authentication: ` +
      "anyone who can reach this address could read and write the store. Fix it with one of: " +
      "--api-key <key>, CORTEX_API_KEY=<key> in the daemon environment, " +
      "`cortex keys create --role admin` together with CORTEX_REQUIRE_API_KEY=on, " +
      "or bind loopback (--host 127.0.0.1). " +
      "Pass --insecure-bind to accept unauthenticated non-loopback exposure.",
    { host: bareHost(options.host), level },
  );
}

export interface BindAuthInputs {
  /** `--api-key` on this invocation, when given. */
  apiKey?: string;
  /** The invocation's environment (already merged with `--env-file`). */
  env?: Record<string, string | undefined>;
  /** `EnvironmentFile=` / LaunchAgent values the daemon will actually see. */
  envFileVars?: Record<string, string>;
  /**
   * Live key store, when the caller has the database open (`cortex serve`).
   * Without it an auth env var/key is taken as "configured" (install time).
   */
  keyStore?: ApiKeyStore;
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/**
 * Would this daemon demand a credential?
 *
 * A legacy key (flag, env, or the unit's env file) always counts. With a live
 * key store the exact runtime predicate (`isAuthEnforced`) wins, including
 * `CORTEX_REQUIRE_API_KEY` + at least one active scoped key. Without a store
 * (`cortex service install`, which must not open SQLite) a configured
 * `CORTEX_REQUIRE_API_KEY` is accepted as "auth is configured" — the daemon's
 * own bind guard re-checks against the key store on every boot.
 */
export function bindAuthEnforced(options: BindAuthInputs = {}): boolean {
  const apiKey = firstNonEmpty(
    options.apiKey,
    options.env?.CORTEX_API_KEY,
    options.envFileVars?.CORTEX_API_KEY,
  );
  if (apiKey) return true;
  const requireApiKey =
    isRequireApiKeyValue(options.env?.CORTEX_REQUIRE_API_KEY) ||
    isRequireApiKeyValue(options.envFileVars?.CORTEX_REQUIRE_API_KEY);
  if (options.keyStore) {
    return isAuthEnforced(
      { ...(requireApiKey ? { requireApiKey: true } : {}) },
      options.keyStore,
    );
  }
  return requireApiKey;
}
