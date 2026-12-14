/**
 * `/ui` sign-in, session-cookie auth and the curator-queue lock.
 *
 * One live loopback daemon per scenario. The invariant under test is the
 * brief's: a keyless `cortex serve` keeps `/ui` instantly open (zero login
 * friction), while a daemon that enforces auth hands an anonymous browser the
 * Sign-In document — never the workspace — and trades a password for the
 * signed `cortex_ui_session` cookie that the Inspector then runs on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiKeyStore, CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import { INSPECTOR_CLIENT_JS } from "@mocaos/cortex-inspector";

import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";
import { isAuthEnforced } from "../src/auth.ts";
import {
  UI_LOGIN_MAX_BODY_BYTES,
  UI_LOGIN_MAX_FAILURES,
  UI_LOGIN_MAX_TRACKED,
  UI_SESSION_TTL_SECONDS,
  apiKeyFingerprint,
  clearLoginFailures,
  clientAddress,
  deriveUiSessionSecret,
  loginRetryAfterSeconds,
  recordLoginFailure,
  signUiSession,
  trackedLoginAttempts,
} from "../src/ui-auth.ts";

type Json = Record<string, any>;

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

afterEach(async () => {
  clearLoginFailures();
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeEngine(): { engine: CortexEngine; signer: ReturnType<typeof generateKeypair> } {
  const dir = mkdtempSync(join(tmpdir(), "cortex-ui-auth-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.sqlite") });
  engines.push(engine);
  const signer = generateKeypair("human:ui-test", "human");
  engine.registerPrincipal(signer);
  return { engine, signer };
}

async function startServer(
  options: Record<string, unknown> = {},
  runtime?: { engine: CortexEngine; signer: ReturnType<typeof generateKeypair> },
) {
  const { engine, signer } = runtime ?? makeEngine();
  const server = createCortexHttpServer(engine, signer, { port: 0, ...options });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let json: Json | undefined;
    try {
      json = text.length > 0 ? (JSON.parse(text) as Json) : undefined;
    } catch {
      json = undefined;
    }
    return {
      status: response.status,
      response,
      headers: response.headers,
      text,
      json,
    };
  };
  return { engine, signer, server, info, call };
}

/** `POST /ui/login` and return the cookie header value a browser would replay. */
async function login(
  call: Awaited<ReturnType<typeof startServer>>["call"],
  body: Json,
  headers: Record<string, string> = {},
) {
  const result = await call("POST", "/ui/login", body, headers);
  const setCookie = result.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  return { ...result, setCookie, cookie };
}

const SIGN_IN_MARKERS = ['id="signin-form"', 'name="password"', "Sign in"];
const WORKSPACE_MARKERS = [
  'id="view-graph"',
  'id="view-documents"',
  'id="view-keys"',
  'id="api-key-input"',
  'id="snippet-tabs"',
  'id="cortex-inspector-config"',
  'id="global-job-bar"',
  'id="wave28-telemetry-card"',
  'id="ui-signout-btn"',
];

describe("keyless loopback stays open", () => {
  test("GET /ui serves the workspace with zero login friction", async () => {
    const { call } = await startServer();
    const ui = await call("GET", "/ui");
    expect(ui.status).toBe(200);
    expect(ui.headers.get("content-type")).toContain("text/html");
    expect(ui.text).toContain('id="view-graph"');
    expect(ui.text).toContain('id="api-key-input"');
    expect(ui.text).not.toContain('id="signin-form"');

    const health = await call("GET", "/health");
    expect(health.status).toBe(200);
    expect(health.json?.apiKeyRequired).toBe(false);
    expect(health.json?.session).toBeUndefined();

    // `/v1/*` is equally open: nothing gates a first-run install.
    const scopes = await call("GET", "/v1/scopes");
    expect(scopes.status).toBe(200);
    expect(scopes.json?.success).toBe(true);
  });

  test("a login POST on an open daemon answers `open` and mints no cookie", async () => {
    const { call } = await startServer();
    const result = await login(call, { password: "anything" });
    expect(result.status).toBe(200);
    expect(result.json).toEqual({ success: true, mode: "open", role: "admin", scopes: ["*"] });
    // An open daemon must never mint a session that could outlive the window.
    expect(result.headers.get("set-cookie")).toBeNull();
  });
});

describe("locked /ui renders the Sign-In gate", () => {
  test("GET|HEAD /ui, /ui/ and /ui/index.html return the minimal sign-in document", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });

    for (const path of ["/ui", "/ui/", "/ui/index.html"]) {
      const ui = await call("GET", path);
      expect({ path, status: ui.status }).toEqual({ path, status: 200 });
      expect(ui.headers.get("content-type")).toContain("text/html; charset=utf-8");
      expect(ui.headers.get("x-content-type-options")).toBe("nosniff");
      expect(ui.headers.get("x-frame-options")).toBe("DENY");
      expect(ui.headers.get("cache-control")).toBe("no-store");

      const csp = ui.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'nonce-");
      expect(csp).toContain("form-action 'self'");
      expect(csp).toContain("frame-ancestors 'none'");

      // The nonce in the policy is the exact nonce the document carries.
      const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/u.exec(csp)?.[1] ?? "";
      expect(nonce.length).toBeGreaterThan(10);
      expect(ui.text).toContain(`<script nonce="${nonce}">`);
      expect(ui.text).toContain(`<style nonce="${nonce}">`);

      // The product name survives so every historical `/ui` assertion holds.
      expect(ui.text).toContain("Cortex Inspector");
      expect(ui.text).toContain("<title>Cortex Inspector — Sign in</title>");

      // The exact credential field the operator sees — and only that.
      expect(ui.text).toContain(
        '<input type="password" name="password" placeholder="API key or password" autocomplete="current-password"',
      );
      for (const marker of SIGN_IN_MARKERS) expect(ui.text).toContain(marker);

      // Zero workspace DOM leaks into the unauthenticated document.
      for (const marker of WORKSPACE_MARKERS) {
        expect({ path, marker, present: ui.text.includes(marker) }).toEqual({
          path,
          marker,
          present: false,
        });
      }
      expect(ui.text).not.toContain("Inter var");
      expect(ui.text).not.toContain("INSPECTOR_CLIENT_JS");
      expect(ui.text).not.toContain("function pingHealth()");

      // Dark monochrome shell with Cortex brand accents (#e88e38 / #fac56d) and sharp edges.
      expect(ui.text).toContain("#0a0a0a");
      expect(ui.text).toContain("#e88e38");
      expect(ui.text).toContain("#fac56d");
      expect(ui.text).toContain("border-radius: 0");
      expect(ui.text).toContain("data:image/png;base64,");

      const head = await call("HEAD", path);
      expect(head.status).toBe(200);
      expect(head.text).toBe("");
      expect(head.headers.get("content-security-policy")).toContain("script-src 'nonce-");
    }
  });

  test("the API surface still enforces the key while /ui shows the form", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    expect((await call("GET", "/v1/scopes")).status).toBe(401);
    expect((await call("GET", "/health")).status).toBe(401);
    expect(
      (await call("GET", "/v1/scopes", undefined, { "x-api-key": "agent-key" })).status,
    ).toBe(200);
  });
});

describe("wrong password and the per-IP rate limit", () => {
  test("ten consecutive failures block the eleventh attempt with Retry-After", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const ip = { "x-forwarded-for": "203.0.113.7" };

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const wrong = await login(call, { password: `wrong-${attempt}` }, ip);
      expect({ attempt, status: wrong.status }).toEqual({ attempt, status: 401 });
      expect(wrong.json?.code).toBe("invalid_credentials");
    }

    const blocked = await login(call, { password: "agent-key" }, ip);
    expect(blocked.status).toBe(429);
    expect(blocked.json?.code).toBe("too_many_attempts");
    const retryAfter = Number(blocked.headers.get("retry-after"));
    expect(Number.isFinite(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(300);

    // The limit is per client, so a second address logs in immediately.
    const other = await login(call, { password: "agent-key" }, {
      "x-forwarded-for": "203.0.113.8",
    });
    expect(other.status).toBe(200);
    expect(other.json?.role).toBe("admin");
  });

  test("a successful login resets the streak", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const ip = { "x-forwarded-for": "203.0.113.9" };

    for (let attempt = 1; attempt <= 9; attempt += 1) {
      expect((await login(call, { password: "nope" }, ip)).status).toBe(401);
    }
    expect((await login(call, { password: "agent-key" }, ip)).status).toBe(200);

    for (let attempt = 1; attempt <= 9; attempt += 1) {
      expect((await login(call, { password: "nope" }, ip)).status).toBe(401);
    }
    expect((await login(call, { password: "agent-key" }, ip)).status).toBe(200);
  });

  test("form posts get the same 429 with Retry-After and an inline error", async () => {
    const { info } = await startServer({ apiKey: "agent-key" });
    const post = (password: string) =>
      fetch(`${info.url}/ui/login`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-forwarded-for": "198.51.100.4",
        },
        body: new URLSearchParams({ password }).toString(),
      });

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const wrong = await post(`wrong-${attempt}`);
      expect(wrong.status).toBe(401);
      const html = await wrong.text();
      expect(html).toContain('role="alert"');
      expect(html).toContain("Invalid API key or password.");
    }
    const blocked = await post("agent-key");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await blocked.text()).toContain("Too many attempts");
  });
});

describe("session cookie: admin and scoped roles", () => {
  test("a valid legacy key mints an HttpOnly session that opens the workspace", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const result = await login(call, { password: "agent-key" });
    expect(result.status).toBe(200);
    expect(result.json).toEqual({ success: true, mode: "legacy", role: "admin", scopes: ["*"] });
    expect(result.setCookie).toContain("cortex_ui_session=");
    expect(result.setCookie).toContain("HttpOnly");
    expect(result.setCookie).toContain("SameSite=Lax");
    expect(result.setCookie).toContain("Path=/");
    expect(result.setCookie).toContain("Max-Age=604800");
    expect(result.setCookie).not.toContain("Secure");

    const cookie = { cookie: result.cookie };
    const ui = await call("GET", "/ui", undefined, cookie);
    expect(ui.status).toBe(200);
    expect(ui.text).toContain('id="view-graph"');
    expect(ui.text).toContain('id="ui-signout-btn"');
    expect(ui.text).not.toContain('id="signin-form"');

    const health = await call("GET", "/health", undefined, cookie);
    expect(health.status).toBe(200);
    expect(health.json?.apiKeyRequired).toBe(true);
    expect(health.json?.session).toEqual({ authenticated: true, role: "admin" });

    // A cookie is a full admin credential for the agent API.
    const created = await call("POST", "/v1/scopes", { name: "Cookie Team", kind: "team" }, cookie);
    expect(created.status).toBe(200);
    expect(created.json?.success).toBe(true);
  });

  test("`apiKey` is accepted as a JSON body key name too", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const result = await login(call, { apiKey: "agent-key" });
    expect(result.status).toBe(200);
    expect(result.json?.role).toBe("admin");
  });

  test("a Secure cookie is issued behind https termination", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const result = await login(call, { password: "agent-key" }, { "x-forwarded-proto": "https" });
    expect(result.status).toBe(200);
    expect(result.setCookie).toContain("Secure");
  });

  test("a scoped read key logs in, is enforced, and dies when revoked", async () => {
    const { call, engine } = await startServer({ apiKey: "agent-key" });
    const created = await call("POST", "/v1/keys", {
      name: "read-only",
      role: "read",
      scopes: ["scope:private"],
    }, { "x-api-key": "agent-key" });
    expect(created.status).toBe(201);
    const scopedKey = created.json?.key as string;
    const keyId = created.json?.record?.id as string;

    const result = await login(call, { password: scopedKey });
    expect(result.status).toBe(200);
    expect(result.json?.role).toBe("read");
    expect(result.json?.scopes).toEqual(["scope:private"]);
    const cookie = { cookie: result.cookie };

    const ui = await call("GET", "/ui", undefined, cookie);
    expect(ui.status).toBe(200);
    expect(ui.text).toContain('id="view-graph"');

    const health = await call("GET", "/health", undefined, cookie);
    expect(health.status).toBe(200);
    expect(health.json?.session).toEqual({ authenticated: true, role: "read" });

    // Reads pass, writes are refused by the same role ladder as a header key.
    expect((await call("GET", "/v1/scopes", undefined, cookie)).status).toBe(200);
    const record = await call("POST", "/v1/record", { content: "cookie write" }, cookie);
    expect(record.status).toBe(403);
    expect(record.json?.code).toBe("insufficient_role");
    expect((await call("GET", "/v1/keys", undefined, cookie)).status).toBe(403);

    // Revocation invalidates the cookie on the very next request.
    const revoked = await call("DELETE", `/v1/keys/${keyId}`, undefined, {
      "x-api-key": "agent-key",
    });
    expect(revoked.status).toBe(200);
    expect(new ApiKeyStore(engine.db).get(keyId)?.isActive).toBe(false);

    expect((await call("GET", "/health", undefined, cookie)).status).toBe(401);
    const lockedUi = await call("GET", "/ui", undefined, cookie);
    expect(lockedUi.status).toBe(200);
    expect(lockedUi.text).toContain('id="signin-form"');
    expect(lockedUi.text).not.toContain('id="view-graph"');
  });

  test("a session minted by one daemon is worthless on another", async () => {
    const first = await startServer({ apiKey: "agent-key" });
    const second = await startServer({ apiKey: "agent-key" });
    const result = await login(first.call, { password: "agent-key" });
    expect(result.status).toBe(200);

    const borrowed = await second.call("GET", "/ui", undefined, { cookie: result.cookie });
    expect(borrowed.text).toContain('id="signin-form"');
    expect(borrowed.text).not.toContain('id="view-graph"');
  });

  test("a tampered cookie is rejected", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const result = await login(call, { password: "agent-key" });
    const [name, value] = result.cookie.split("=");
    const [body, signature] = (value ?? "").split(".");
    const forged = `${name}=${body}.${(signature ?? "").slice(0, -2)}aa`;
    const ui = await call("GET", "/ui", undefined, { cookie: forged });
    expect(ui.text).toContain('id="signin-form"');
  });

  test("POST /ui/logout clears the cookie", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const result = await login(call, { password: "agent-key" });
    const out = await call("POST", "/ui/logout", undefined, { cookie: result.cookie });
    expect(out.status).toBe(200);
    expect(out.json).toEqual({ success: true });
    expect(out.headers.get("set-cookie")).toBe(
      "cortex_ui_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
    );
  });
});

describe("CSRF guard on cookie-authenticated mutations", () => {
  test("a foreign Origin or cross-site fetch is rejected with csrf_forbidden", async () => {
    const { call, info } = await startServer({ apiKey: "agent-key" });
    const result = await login(call, { password: "agent-key" });
    const cookie = { cookie: result.cookie };

    const foreignOrigin = await call(
      "POST",
      "/v1/scopes",
      { name: "CSRF Team", kind: "team" },
      { ...cookie, origin: "https://evil.example" },
    );
    expect(foreignOrigin.status).toBe(403);
    expect(foreignOrigin.json?.code).toBe("csrf_forbidden");

    const crossSite = await call(
      "POST",
      "/v1/scopes",
      { name: "CSRF Team", kind: "team" },
      { ...cookie, "sec-fetch-site": "cross-site" },
    );
    expect(crossSite.status).toBe(403);
    expect(crossSite.json?.code).toBe("csrf_forbidden");

    // Same-origin browser POST is exactly what the Inspector itself sends.
    const sameOrigin = await call(
      "POST",
      "/v1/scopes",
      { name: "CSRF Team", kind: "team" },
      { ...cookie, origin: info.url, "sec-fetch-site": "same-origin" },
    );
    expect(sameOrigin.status).toBe(200);

    // Behind a TLS proxy the effective origin is the forwarded one.
    const proxied = await call(
      "POST",
      "/v1/scopes",
      { name: "Proxy Team", kind: "team" },
      {
        ...cookie,
        origin: "https://cortex.example",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "cortex.example",
      },
    );
    expect(proxied.status).toBe(200);
  });

  test("header-key mutations are never CSRF-gated", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const created = await call(
      "POST",
      "/v1/scopes",
      { name: "Agent Team", kind: "team" },
      { "x-api-key": "agent-key", origin: "https://evil.example" },
    );
    expect(created.status).toBe(200);
  });

  test("cookie-authenticated reads need no Origin", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const result = await login(call, { password: "agent-key" });
    const read = await call("GET", "/v1/scopes", undefined, {
      cookie: result.cookie,
      "sec-fetch-site": "cross-site",
    });
    expect(read.status).toBe(200);
  });
});

describe("GET /v1/curator/pending lock", () => {
  test("an enforcing daemon demands a curator token, API key or session", async () => {
    const { call } = await startServer({
      apiKey: "agent-key",
      curatorToken: "curator-secret",
    });

    const anonymous = await call("GET", "/v1/curator/pending");
    expect(anonymous.status).toBe(401);
    expect(anonymous.json?.success).toBe(false);
    expect(anonymous.json?.code).toBe("unauthorized");

    const withToken = await call("GET", "/v1/curator/pending", undefined, {
      "x-curator-token": "curator-secret",
    });
    expect(withToken.status).toBe(200);
    expect(withToken.json?.success).toBe(true);

    const withKey = await call("GET", "/v1/curator/pending", undefined, {
      "x-api-key": "agent-key",
    });
    expect(withKey.status).toBe(200);

    const session = await login(call, { password: "agent-key" });
    const withCookie = await call("GET", "/v1/curator/pending", undefined, {
      cookie: session.cookie,
    });
    expect(withCookie.status).toBe(200);

    const wrongToken = await call("GET", "/v1/curator/pending", undefined, {
      "x-curator-token": "not-the-curator",
    });
    expect(wrongToken.status).toBe(403);
  });

  test("an open daemon keeps serving the queue unchanged", async () => {
    const { call } = await startServer({ curatorToken: "curator-secret" });
    const open = await call("GET", "/v1/curator/pending");
    expect(open.status).toBe(200);
    expect(open.json?.success).toBe(true);
  });
});

describe("requireApiKey locks /ui only once an active key exists", () => {
  test("zero keys stay open, a minted key closes the surface", async () => {
    const { call, engine } = await startServer({ requireApiKey: true });

    const openUi = await call("GET", "/ui");
    expect(openUi.text).toContain('id="view-graph"');
    expect(openUi.text).not.toContain('id="signin-form"');
    expect((await call("GET", "/health")).json?.apiKeyRequired).toBe(false);

    const created = new ApiKeyStore(engine.db).create({ name: "operator", role: "admin" });

    const lockedUi = await call("GET", "/ui");
    expect(lockedUi.text).toContain('id="signin-form"');
    expect(lockedUi.text).not.toContain('id="view-graph"');
    expect((await call("GET", "/health")).status).toBe(401);

    const session = await login(call, { password: created.key });
    expect(session.status).toBe(200);
    expect(session.json?.role).toBe("admin");
    const health = await call("GET", "/health", undefined, { cookie: session.cookie });
    expect(health.status).toBe(200);
    expect(health.json?.apiKeyRequired).toBe(true);
    expect(health.json?.session).toEqual({ authenticated: true, role: "admin" });

    const ui = await call("GET", "/ui", undefined, { cookie: session.cookie });
    expect(ui.text).toContain('id="view-graph"');
  });
});

// ---------------------------------------------------------------------------
// Reviewer regressions
// ---------------------------------------------------------------------------

type TestSigner = ReturnType<typeof generateKeypair>;

/** Mirror of the daemon's `gitMasterKey`: CORTEX_DATA_KEY wins, else identity. */
function masterKeyOf(signer: TestSigner): Buffer {
  const configured = process.env.CORTEX_DATA_KEY?.trim();
  const material =
    configured && configured.length > 0 ? configured : signer.privateKeyPem || signer.principalId;
  return createHash("sha256").update(material).digest();
}

function sessionSecretOf(signer: TestSigner, apiKey?: string): Buffer {
  return deriveUiSessionSecret(masterKeyOf(signer), apiKey, signer.privateKeyPem);
}

/** A cookie value exactly as a daemon would mint it — used to forge replays. */
function legacyCookieValue(
  secret: Buffer,
  apiKey?: string,
  ttlSeconds = UI_SESSION_TTL_SECONDS,
): string {
  const keyHash = apiKeyFingerprint(apiKey);
  return signUiSession(
    {
      v: 1,
      mode: "legacy",
      role: "admin",
      ...(keyHash ? { keyHash } : {}),
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    },
    secret,
  );
}

function requestWithHeaders(headers: Record<string, string>): Request {
  return new Request("http://127.0.0.1/ui/login", { method: "POST", headers });
}

describe("legacy cookies cannot outlive the lock (review fix 1)", () => {
  test("an open daemon mints nothing, and the first key locks every pre-lock cookie out", async () => {
    const { call, engine, signer } = await startServer({ requireApiKey: true });

    // Open window: zero active keys, `/ui` reachable, login answers `open`.
    expect((await call("GET", "/ui")).text).toContain('id="view-graph"');
    const preLogin = await login(call, { password: "not-a-key-yet" });
    expect(preLogin.json).toEqual({ success: true, mode: "open", role: "admin", scopes: ["*"] });
    expect(preLogin.headers.get("set-cookie")).toBeNull();

    // A legacy cookie minted by the open window (the exact old bypass).
    const preLockCookie = `cortex_ui_session=${legacyCookieValue(sessionSecretOf(signer))}`;
    expect((await call("GET", "/v1/scopes", undefined, { cookie: preLockCookie })).status).toBe(200);

    new ApiKeyStore(engine.db).create({ name: "first-key", role: "admin" });

    for (const path of ["/v1/keys", "/v1/scopes", "/health"]) {
      const locked = await call("GET", path, undefined, { cookie: preLockCookie });
      expect({ path, status: locked.status }).toEqual({ path, status: 401 });
    }
    const ui = await call("GET", "/ui", undefined, { cookie: preLockCookie });
    expect(ui.status).toBe(200);
    expect(ui.text).toContain('id="signin-form"');
    expect(ui.text).not.toContain('id="view-graph"');
  });

  test("rotating CORTEX_API_KEY invalidates outstanding legacy cookies", async () => {
    const runtime = makeEngine();
    const before = await startServer({ apiKey: "old-key" }, runtime);
    const after = await startServer({ apiKey: "new-key" }, runtime);

    const oldCookie = (await login(before.call, { password: "old-key" })).cookie;
    expect(oldCookie.length).toBeGreaterThan(0);
    expect(
      (await before.call("GET", "/v1/scopes", undefined, { cookie: oldCookie })).status,
    ).toBe(200);

    // Replayed against the rotated daemon: rejected.
    expect(
      (await after.call("GET", "/v1/scopes", undefined, { cookie: oldCookie })).status,
    ).toBe(401);
    expect(
      (await after.call("GET", "/ui", undefined, { cookie: oldCookie })).text,
    ).toContain('id="signin-form"');

    // Even a cookie signed with the NEW secret but carrying the OLD key
    // fingerprint is rejected: rotation is bound into the payload, not just
    // into the signing key.
    const forged = `cortex_ui_session=${legacyCookieValue(
      sessionSecretOf(runtime.signer, "new-key"),
      "old-key",
    )}`;
    expect((await after.call("GET", "/v1/scopes", undefined, { cookie: forged })).status).toBe(401);

    // The correct new-key cookie works.
    const fresh = `cortex_ui_session=${legacyCookieValue(
      sessionSecretOf(runtime.signer, "new-key"),
      "new-key",
    )}`;
    const health = await after.call("GET", "/health", undefined, { cookie: fresh });
    expect(health.status).toBe(200);
    expect(health.json?.session).toEqual({ authenticated: true, role: "admin" });
  });

  test("a provided scoped key is verified even when auth is not enforced", async () => {
    const { call, engine } = await startServer();
    const reader = new ApiKeyStore(engine.db).create({
      name: "reader",
      role: "read",
      scopes: ["scope:private"],
    });

    const scoped = await login(call, { password: reader.key });
    expect(scoped.status).toBe(200);
    expect(scoped.json).toMatchObject({ success: true, mode: "scoped", role: "read" });
    expect(scoped.cookie).toContain("cortex_ui_session=");
    const record = new ApiKeyStore(engine.db).get(reader.record.id);
    expect(record?.role).toBe("read");

    // An unknown secret on an open daemon: `open` verdict, still no cookie.
    const unknown = await login(call, { password: "nope" });
    expect(unknown.status).toBe(200);
    expect(unknown.json).toMatchObject({ success: true, mode: "open" });
    expect(unknown.headers.get("set-cookie")).toBeNull();
  });
});

describe("brute-force limiter keying and eviction (review fix 2)", () => {
  test("keys on the socket peer unless that peer is a local/LAN proxy", () => {
    // A public peer's forwarded headers are attacker-controlled.
    expect(clientAddress(requestWithHeaders({ "x-forwarded-for": "198.51.100.1" }), "203.0.113.9")).toBe(
      "203.0.113.9",
    );
    expect(clientAddress(requestWithHeaders({ "x-real-ip": "198.51.100.1" }), "203.0.113.9")).toBe(
      "203.0.113.9",
    );
    // A loopback peer (a local reverse proxy) may report the real client.
    expect(clientAddress(requestWithHeaders({ "x-real-ip": "198.51.100.20" }), "127.0.0.1")).toBe(
      "198.51.100.20",
    );
    // Rightmost non-private XFF hop wins; the spoofable left hop is ignored.
    expect(
      clientAddress(
        requestWithHeaders({ "x-forwarded-for": "1.1.1.1, 198.51.100.7, 10.0.0.4" }),
        "::1",
      ),
    ).toBe("198.51.100.7");
    // An entirely private chain (LAN client behind a LAN proxy) keeps the client.
    expect(
      clientAddress(requestWithHeaders({ "x-forwarded-for": "192.168.1.20, 10.0.0.4" }), "127.0.0.1"),
    ).toBe("192.168.1.20");
    // IPv4-mapped loopback and ports are normalized.
    expect(
      clientAddress(requestWithHeaders({ "x-forwarded-for": "198.51.100.4" }), "::ffff:127.0.0.1"),
    ).toBe("198.51.100.4");
    expect(clientAddress(requestWithHeaders({ "x-real-ip": "203.0.113.8:4321" }), "10.1.2.3")).toBe(
      "203.0.113.8",
    );
    // ULA peer counts as a local proxy too.
    expect(
      clientAddress(requestWithHeaders({ "x-forwarded-for": "198.51.100.5" }), "fd00::1"),
    ).toBe("198.51.100.5");
    // Garbage forwarded values are ignored instead of becoming a bucket name.
    expect(
      clientAddress(
        requestWithHeaders({ "x-real-ip": "unknown", "x-forwarded-for": "not-an-ip" }),
        "127.0.0.1",
      ),
    ).toBe("127.0.0.1");
    // No transport peer at all: a stable, header-free bucket.
    expect(clientAddress(requestWithHeaders({ "x-forwarded-for": "198.51.100.1" }))).toBe("local");
  });

  test("a full map never evicts an actively blocked client", () => {
    clearLoginFailures();
    const blocked = "198.51.100.99";
    for (let attempt = 0; attempt < UI_LOGIN_MAX_FAILURES; attempt += 1) {
      recordLoginFailure(blocked, 1_000);
    }
    expect(loginRetryAfterSeconds(blocked, 1_000)).toBeGreaterThan(0);

    for (let index = 0; index < UI_LOGIN_MAX_TRACKED + 64; index += 1) {
      recordLoginFailure(`10.9.${Math.floor(index / 256)}.${index % 256}`, 1_000);
    }

    expect(trackedLoginAttempts()).toBeLessThanOrEqual(UI_LOGIN_MAX_TRACKED);
    expect(loginRetryAfterSeconds(blocked, 1_000)).toBeGreaterThan(0);
    clearLoginFailures();
  });

  test("a saturated, fully blocked map still throttles fresh addresses", () => {
    clearLoginFailures();
    const now = 1_000;
    const blocked: string[] = [];
    for (let index = 0; index < UI_LOGIN_MAX_TRACKED; index += 1) {
      const ip = `10.20.${Math.floor(index / 256)}.${index % 256}`;
      blocked.push(ip);
      for (let attempt = 0; attempt < UI_LOGIN_MAX_FAILURES; attempt += 1) {
        recordLoginFailure(ip, now);
      }
    }
    expect(blocked).toHaveLength(UI_LOGIN_MAX_TRACKED);
    expect(trackedLoginAttempts()).toBe(UI_LOGIN_MAX_TRACKED);
    expect(loginRetryAfterSeconds(blocked[0] as string, now)).toBeGreaterThan(0);

    // A brand-new address is not blocked yet …
    const fresh = "198.51.100.123";
    expect(loginRetryAfterSeconds(fresh, now)).toBe(0);

    // … but its consecutive failures land in the shared overflow bucket, so it
    // still trips the limiter even though every ordinary slot is blocked.
    for (let attempt = 0; attempt < UI_LOGIN_MAX_FAILURES; attempt += 1) {
      expect(recordLoginFailure(fresh, now)).toBe(attempt + 1);
    }
    expect(loginRetryAfterSeconds(fresh, now)).toBeGreaterThan(0);

    // No original blocked entry was evicted, and the map stayed bounded.
    for (const ip of [blocked[0], blocked[1234], blocked[blocked.length - 1]]) {
      expect(loginRetryAfterSeconds(ip as string, now)).toBeGreaterThan(0);
    }
    expect(trackedLoginAttempts()).toBeLessThanOrEqual(UI_LOGIN_MAX_TRACKED + 1);

    // A second fresh address inherits the same block instead of a free pass.
    expect(loginRetryAfterSeconds("198.51.100.124", now)).toBeGreaterThan(0);
    clearLoginFailures();
  });
});

describe("login body cap (review fix 3)", () => {
  test("a body over 8 KiB is rejected with 413 before it is parsed", async () => {
    const { call, server, info } = await startServer({ apiKey: "agent-key" });
    const huge = { password: "x".repeat(UI_LOGIN_MAX_BODY_BYTES + 64) };
    const viaHeader = await call("POST", "/ui/login", huge, { "x-forwarded-for": "203.0.113.61" });
    expect(viaHeader.status).toBe(413);
    expect(viaHeader.json?.code).toBe("payload_too_large");
    // The limiter must not treat a size rejection as a credential failure.
    expect((await login(call, { password: "agent-key" }, { "x-forwarded-for": "203.0.113.61" })).status).toBe(200);

    // Chunked, no content-length: the stream accumulator trips on its own.
    const chunk = new TextEncoder().encode(`{"password":"${"y".repeat(4096)}"}`);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const request = new Request(`${info.url}/ui/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.62" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const response = await server.handle(request);
    expect(response.status).toBe(413);
    expect(((await response.json()) as Json).code).toBe("payload_too_large");
  });
});

describe("isAuthEnforced fails closed (review fix 4)", () => {
  const store = (impl: () => boolean) => ({ hasActiveKeys: impl }) as unknown as ApiKeyStore;

  test("only a missing api_keys table counts as legacy, every other error locks", () => {
    expect(
      isAuthEnforced({ requireApiKey: true }, store(() => {
        throw new Error("no such table: api_keys");
      })),
    ).toBe(false);
    for (const message of [
      "database is locked (SQLITE_BUSY)",
      "disk I/O error",
      "database table is locked",
    ]) {
      expect(
        isAuthEnforced({ requireApiKey: true }, store(() => {
          throw new Error(message);
        })),
      ).toBe(true);
    }
    // Not enforced at all: an error cannot invent enforcement.
    expect(
      isAuthEnforced({}, store(() => {
        throw new Error("disk I/O error");
      })),
    ).toBe(false);
    // A legacy key is enforced without touching the database at all.
    expect(
      isAuthEnforced({ apiKey: "agent-key" }, store(() => {
        throw new Error("disk I/O error");
      })),
    ).toBe(true);
  });
});

describe("curator queue honours key scopes (review fix 5)", () => {
  test("a scope-restricted key only ever sees its own scope's beliefs", async () => {
    const { call, engine, signer } = await startServer({ apiKey: "agent-key" });
    const scopeA = engine.createScope({ name: "Team A", kind: "team" }, signer);
    const scopeB = engine.createScope({ name: "Team B", kind: "team" }, signer);
    for (const scope of [scopeA, scopeB]) {
      const recorded = await call("POST", "/v1/record", {
        scope: scope.id,
        content: `${scope.name} deploys on Tuesday mornings.`,
        sourceUri: `note://${scope.id}`,
      }, { "x-api-key": "agent-key" });
      const asserted = await call("POST", "/v1/assert", {
        scope: scope.id,
        content: `${scope.name} deploys Tuesday morning.`,
        claimKey: `deploy-${scope.id}`,
        derivedFrom: [recorded.json?.evidenceId],
      }, { "x-api-key": "agent-key" });
      expect(asserted.json?.standing).toBe("proposed");
    }

    const created = await call("POST", "/v1/keys", {
      name: "team-a-reader",
      role: "read",
      scopes: [scopeA.id],
    }, { "x-api-key": "agent-key" });
    expect(created.status).toBe(201);
    const scopedKey = created.json?.key as string;

    const scoped = await call("GET", "/v1/curator/pending", undefined, { "x-api-key": scopedKey });
    expect(scoped.status).toBe(200);
    const rows = scoped.json?.pending as Json[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.scopeId).toBe(scopeA.id);
    expect(scoped.json?.total).toBe(1);
    expect(scoped.json?.counts.proposed).toBe(1);
    expect(scoped.json?.scopes).toBe(1);

    // Asking for a scope the key does not own is the normal 403.
    const foreign = await call(
      "GET",
      `/v1/curator/pending?scope=${encodeURIComponent(scopeB.id)}`,
      undefined,
      { "x-api-key": scopedKey },
    );
    expect(foreign.status).toBe(403);
    expect(foreign.json?.code).toBe("scope_forbidden");

    // Its own scope explicitly is fine.
    const own = await call(
      "GET",
      `/v1/curator/pending?scope=${encodeURIComponent(scopeA.id)}`,
      undefined,
      { "x-api-key": scopedKey },
    );
    expect(own.status).toBe(200);
    expect((own.json?.pending as Json[]).length).toBe(1);

    // An all-scope admin still sees both.
    const admin = await call("GET", "/v1/curator/pending", undefined, { "x-api-key": "agent-key" });
    expect((admin.json?.pending as Json[]).length).toBe(2);
  });
});

describe("logout mirrors the Secure flag (review fix 6)", () => {
  test("HTTPS terminates with a Secure deletion cookie", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const plain = await call("POST", "/ui/logout");
    expect(plain.headers.get("set-cookie")).toBe(
      "cortex_ui_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
    );
    const tls = await call("POST", "/ui/logout", undefined, { "x-forwarded-proto": "https" });
    expect(tls.status).toBe(200);
    const cookie = tls.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("Max-Age=0");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
  });
});

describe("CSRF guard tightening (review fix 7)", () => {
  test("same-site fetch metadata is rejected on cookie mutations", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const result = await login(call, { password: "agent-key" });
    const cookie = { cookie: result.cookie };
    for (const site of ["same-site", "cross-site"]) {
      const response = await call(
        "POST",
        "/v1/scopes",
        { name: `CSRF ${site}`, kind: "team" },
        { ...cookie, "sec-fetch-site": site },
      );
      expect({ site, status: response.status }).toEqual({ site, status: 403 });
      expect(response.json?.code).toBe("csrf_forbidden");
    }
    // `none` (typed URL / bookmark) is a legitimate browser value.
    const direct = await call(
      "POST",
      "/v1/scopes",
      { name: "CSRF none", kind: "team" },
      { ...cookie, "sec-fetch-site": "none" },
    );
    expect(direct.status).toBe(200);
  });

  test("login and logout carry the same origin veto", async () => {
    const { call, info } = await startServer({ apiKey: "agent-key" });

    const evilLogin = await call("POST", "/ui/login", { password: "agent-key" }, {
      origin: "https://evil.example",
    });
    expect(evilLogin.status).toBe(403);
    expect(evilLogin.json?.code).toBe("csrf_forbidden");
    expect(evilLogin.headers.get("set-cookie")).toBeNull();

    const crossSiteLogin = await call("POST", "/ui/login", { password: "agent-key" }, {
      "sec-fetch-site": "cross-site",
    });
    expect(crossSiteLogin.status).toBe(403);

    const sameSiteLogin = await call("POST", "/ui/login", { password: "agent-key" }, {
      origin: info.url,
      "sec-fetch-site": "same-origin",
    });
    expect(sameSiteLogin.status).toBe(200);

    const evilLogout = await call("POST", "/ui/logout", undefined, {
      origin: "https://evil.example",
    });
    expect(evilLogout.status).toBe(403);
    expect(evilLogout.json?.code).toBe("csrf_forbidden");
    expect(evilLogout.headers.get("set-cookie")).toBeNull();

    // A header-less API/curl call is still allowed on both routes.
    expect((await call("POST", "/ui/logout")).status).toBe(200);
  });
});

describe("stale stored keys are cleared (review fix 8)", () => {
  test("the Sign-In page and the client runtime drop cortex.apiKey", async () => {
    const { call } = await startServer({ apiKey: "agent-key" });
    const page = (await call("GET", "/ui")).text;
    for (const store of ["localStorage", "sessionStorage"]) {
      expect(page).toContain(`${store}.removeItem('cortex.apiKey')`);
      expect(INSPECTOR_CLIENT_JS).toContain(`${store}.removeItem('cortex.apiKey')`);
    }
  });
});
