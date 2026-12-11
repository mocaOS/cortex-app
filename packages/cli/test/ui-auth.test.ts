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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiKeyStore, CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";
import { clearLoginFailures } from "../src/ui-auth.ts";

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

  test("a login POST on an open daemon still lands on a live session", async () => {
    const { call } = await startServer();
    const result = await login(call, { password: "anything" });
    expect(result.status).toBe(200);
    expect(result.json?.success).toBe(true);
    expect(result.json?.role).toBe("admin");
    expect(result.setCookie).toContain("cortex_ui_session=");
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

      // Dark monochrome shell with the single orange accent and sharp edges.
      expect(ui.text).toContain("#0a0a0a");
      expect(ui.text).toContain("#ff9500");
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
    expect(result.json).toEqual({ success: true, role: "admin", scopes: ["*"] });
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
