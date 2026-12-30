/**
 * Wave 114 Lane 4 (p114-28) — independent negative Bun + real headless
 * Chromium/CDP controls for the Inspector `/ui` surface.
 *
 * Counterexamples:
 *   1. Scope A UI view must NEVER display Scope B private records or
 *      conflicts, even after loading the graph, recall and conflict panels as
 *      a scoped Scope A session. Scope B data is proven non-empty through an
 *      admin read; a scoped Scope A key is refused on Scope B.
 *   2. Mutating `/ui` API calls without a valid session/token (missing,
 *      invalid, read-only, wrong-scope) fail closed with 401/403, and
 *      cookie-authenticated calls with a wrong Origin or cross-site fetch
 *      metadata fail closed with 403 csrf_forbidden — without mutating the
 *      beliefs/audit tables. A real Chromium page on a same-host wrong-origin
 *      port also cannot mutate.
 *   3. An invalid/missing forget target (a stale curator belief that no longer
 *      exists on the server, and a `/v1/forget` request with no target) shows
 *      a clear error in the live UI/API without an uncaught page exception or
 *      a frozen UI.
 *
 * Matched recovery controls use the same fixtures and APIs with benign input:
 *   - Scope A's own conflict is visibly rendered by the UI.
 *   - A same-origin browser approve call with the valid Scope A session cookie
 *     succeeds and persists accepted standing + a verified audit chain.
 *   - A same-origin browser forget call with an existing target succeeds and
 *     retracts it with a verified audit chain.
 *
 * Each test drives a REAL headless Chromium binary through the DevTools
 * Protocol using Bun's native WebSocket (zero Playwright/Puppeteer). The child
 * Chromium process is spawned once with a temp --user-data-dir and cleaned up
 * by killing ONLY the PID this suite spawned (never pkill/process-group kill).
 * No mock.module and no @ts-nocheck are used.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "../../core/src/index.ts";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../../cli/src/server.ts";

const SCOPE_A = "scope:p114-28-alpha";
const SCOPE_B = "scope:p114-28-beta";
const ADMIN_KEY = "p114-28-admin-key-fixture";
const CHROMIUM_PINNED = join(
  homedir(),
  ".cache",
  "ms-playwright",
  "chromium-1255",
  "chrome-linux64",
  "chrome",
);

const A_RECORD = "SCOPE_A_VISIBLE_RECORD_p114_28 alpha knowledge record.";
const A_CONFLICT_LEFT = "SCOPE_A_CONFLICT_LEFT_p114_28 alpha reservation lasts four hours.";
const A_CONFLICT_RIGHT = "SCOPE_A_CONFLICT_RIGHT_p114_28 alpha reservation lasts six hours.";
const APPROVE_TARGET = "SCOPE_A_APPROVE_TARGET_p114_28 proposed claim to approve.";
const FORGET_VALID = "SCOPE_A_VALID_FORGET_TARGET_p114_28 real forget target.";
const PHANTOM_FORGET = "PHANTOM_FORGET_TARGET_p114_28 missing on server.";
const B_RECORD = "SCOPE_B_PRIVATE_RECORD_p114_28 beta private record.";
const B_CONFLICT_LEFT = "SCOPE_B_SECRET_CONFLICT_LEFT_p114_28 beta private conflict left.";
const B_CONFLICT_RIGHT = "SCOPE_B_SECRET_CONFLICT_RIGHT_p114_28 beta private conflict right.";
const B_PENDING = "SCOPE_B_PRIVATE_PENDING_p114_28 beta private pending belief.";
const B_SECRETS = [
  B_RECORD,
  B_CONFLICT_LEFT,
  B_CONFLICT_RIGHT,
  B_PENDING,
  "p114-28#beta",
] as const;

type JsonRecord = Record<string, unknown>;

interface Cleanup {
  (): void | Promise<void>;
}

const cleanups: Cleanup[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), Math.max(1, ms));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function chromiumBinary(): string {
  const candidates: string[] = [];
  if (existsSync(CHROMIUM_PINNED)) candidates.push(CHROMIUM_PINNED);
  const configured = process.env.CORTEX_CHROMIUM_PATH;
  if (configured && configured.trim().length > 0) candidates.push(configured.trim());
  for (const name of ["chromium", "google-chrome"]) {
    const found = Bun.which(name);
    if (found) candidates.push(found);
  }
  const playwrightRoot = join(homedir(), ".cache", "ms-playwright");
  try {
    const entries = readdirSync(playwrightRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("chromium-"))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const entry of entries) {
      candidates.push(join(playwrightRoot, entry, "chrome-linux64", "chrome"));
    }
  } catch {
    /* Playwright cache is optional when the pinned binary exists. */
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(
    `Real Chromium binary not found; checked ${candidates.join(", ") || "no candidates"}`,
  );
}

// ---------------------------------------------------------------------------
// Minimal CDP client over Bun's native WebSocket
// ---------------------------------------------------------------------------

type CdpHandler = (
  params: Record<string, unknown>,
  sessionId?: string,
) => void;

class CdpClient {
  private readonly ws: WebSocket;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly handlers = new Map<string, CdpHandler[]>();
  private nextId = 1;
  private opened = false;
  private closed = false;

  constructor(url: string) {
    this.ws = new WebSocket(url);
  }

  async open(timeoutMs = 15_000): Promise<void> {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        this.ws.addEventListener("open", () => {
          this.opened = true;
          resolve();
        });
        this.ws.addEventListener("error", () => {
          if (!this.opened) reject(new Error("CDP WebSocket error before open"));
        });
        this.ws.addEventListener("close", () => {
          this.closed = true;
          if (!this.opened) reject(new Error("CDP WebSocket closed before open"));
          for (const entry of this.pending.values()) {
            entry.reject(new Error("CDP WebSocket closed"));
          }
          this.pending.clear();
        });
        this.ws.addEventListener("message", (event: { data: unknown }) => {
          this.handleMessage(event.data);
        });
      }),
      timeoutMs,
      "CDP WebSocket open timeout",
    );
  }

  private handleMessage(data: unknown): void {
    const raw = typeof data === "string" ? data : String(data);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const message = parsed as Record<string, unknown>;
    const id = message["id"];
    if (typeof id === "number") {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      const error = message["error"] as Record<string, unknown> | undefined;
      if (error) {
        const detail =
          error["data"] !== undefined ? ` (${String(error["data"])})` : "";
        pending.reject(
          new Error(`${String(error["message"] ?? "CDP command failed")}${detail}`),
        );
      } else {
        pending.resolve(message["result"] ?? {});
      }
      return;
    }
    const method = typeof message["method"] === "string" ? message["method"] : "";
    if (!method) return;
    const params =
      message["params"] && typeof message["params"] === "object"
        ? (message["params"] as Record<string, unknown>)
        : {};
    const sessionId =
      typeof message["sessionId"] === "string" ? message["sessionId"] : undefined;
    for (const handler of this.handlers.get(method) ?? []) {
      try {
        handler(params, sessionId);
      } catch {
        /* event handlers must not break the CDP stream */
      }
    }
  }

  on(method: string, handler: CdpHandler): void {
    const list = this.handlers.get(method) ?? [];
    list.push(handler);
    this.handlers.set(method, list);
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("CDP connection is closed"));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      try {
        this.ws.send(
          JSON.stringify({
            id,
            method,
            params,
            ...(sessionId ? { sessionId } : {}),
          }),
        );
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

interface BrowserHandle {
  client: CdpClient;
  sessionId: string;
  proc: ReturnType<typeof Bun.spawn>;
  profileDir: string;
  errors: string[];
}

interface LaunchedChromium {
  proc: ReturnType<typeof Bun.spawn>;
  endpoint: string;
}

async function launchChromium(
  binary: string,
  profileDir: string,
): Promise<LaunchedChromium> {
  const childEnv = { ...process.env };
  delete childEnv.DBUS_SESSION_BUS_ADDRESS;
  const proc = Bun.spawn({
    cmd: [
      binary,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-proxy-server",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-component-update",
      "--mute-audio",
      "--remote-debugging-port=0",
      "--remote-allow-origins=*",
      `--user-data-dir=${profileDir}`,
      "--window-size=1280,800",
      "about:blank",
    ],
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
    env: childEnv,
  });

  const stderr = proc.stderr as ReadableStream<Uint8Array> | null;
  if (!stderr) {
    try {
      proc.kill();
    } catch {
      /* exited */
    }
    throw new Error("Chromium stderr pipe unavailable");
  }
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let finished = false;
  const endpoint = new Promise<string>((resolve, reject) => {
    void (async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            if (!finished) {
              reject(
                new Error(
                  `Chromium exited before DevTools endpoint: ${tail.slice(-1200)}`,
                ),
              );
            }
            return;
          }
          tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(
            -6000,
          );
          if (!finished) {
            const match = /DevTools listening on (wss?:\/\/[^\s]+)/u.exec(tail);
            if (match?.[1]) {
              finished = true;
              resolve(match[1]);
            }
          }
        }
      } catch (error) {
        if (!finished) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    })();
  });
  return {
    proc,
    endpoint: await withTimeout(
      endpoint,
      20_000,
      `Chromium DevTools endpoint timeout: ${tail.slice(-1200)}`,
    ),
  };
}

/**
 * Kill ONLY the PID this suite spawned. Never signal a process group and
 * never pkill/pgrep another Chromium instance on the machine.
 */
async function killOwnChromium(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  try {
    proc.kill("SIGTERM");
  } catch {
    /* already exited */
  }
  const exited = await Promise.race([
    proc.exited.then(() => true).catch(() => true),
    sleep(2000).then(() => false),
  ]);
  if (!exited) {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already exited */
    }
    await Promise.race([proc.exited, sleep(1000)]).catch(() => undefined);
  }
}

function send<T = JsonRecord>(
  browser: BrowserHandle,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  return browser.client.send<T>(method, params, browser.sessionId);
}

async function evaluate<T>(
  browser: BrowserHandle,
  expression: string,
  awaitPromise = true,
): Promise<T> {
  const response = await send<{
    result?: { value?: unknown; description?: string };
    exceptionDetails?: {
      text?: string;
      exception?: { description?: string };
    };
  }>(browser, "Runtime.evaluate", {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
  });
  if (response.exceptionDetails) {
    throw new Error(
      `Runtime.evaluate failed: ${
        response.exceptionDetails.exception?.description ??
        response.exceptionDetails.text ??
        "unknown exception"
      }`,
    );
  }
  return response.result?.value as T;
}

async function navigate(browser: BrowserHandle, url: string): Promise<void> {
  let resolveLoaded: (() => void) | undefined;
  const loaded = new Promise<void>((resolve) => {
    resolveLoaded = resolve;
  });
  browser.client.on("Page.loadEventFired", (_params, sessionId) => {
    if (sessionId === browser.sessionId) resolveLoaded?.();
  });
  const response = await send<{ errorText?: string }>(
    browser,
    "Page.navigate",
    { url },
  );
  if (response.errorText) {
    throw new Error(`Page.navigate failed for ${url}: ${response.errorText}`);
  }
  await withTimeout(loaded, 20_000, `Page did not load: ${url}`);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const state = await evaluate<string>(browser, "document.readyState");
      if (state === "complete") break;
    } catch {
      /* document may be swapping */
    }
    await sleep(25);
  }
  await sleep(75);
}

async function waitForExpression(
  browser: BrowserHandle,
  expression: string,
  label: string,
  timeoutMs = 12_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const ok = await evaluate<boolean>(browser, `Boolean(${expression})`);
      if (ok) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  throw new Error(
    `${label} did not become true within ${timeoutMs} ms${
      lastError ? `: ${String(lastError)}` : ""
    }`,
  );
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  throw new Error(
    `${label} did not become true within ${timeoutMs} ms${
      lastError ? `: ${String(lastError)}` : ""
    }`,
  );
}

interface NetworkRecord {
  url: string;
  status: number;
  body: string;
}

const captured: NetworkRecord[] = [];
const responseMeta = new Map<string, { url: string; status: number }>();
let bodyJobs: Promise<void>[] = [];

function attachNetworkCapture(browser: BrowserHandle, baseUrl: string): void {
  browser.client.on("Network.responseReceived", (params, sessionId) => {
    if (sessionId !== browser.sessionId) return;
    const response = params["response"] as Record<string, unknown> | undefined;
    const requestId =
      typeof params["requestId"] === "string" ? params["requestId"] : "";
    const url =
      typeof response?.["url"] === "string" ? response["url"] : "";
    const status =
      typeof response?.["status"] === "number" ? response["status"] : 0;
    if (!requestId || !url.startsWith(baseUrl)) return;
    responseMeta.set(requestId, { url, status });
  });
  browser.client.on("Network.loadingFinished", (params, sessionId) => {
    if (sessionId !== browser.sessionId) return;
    const requestId =
      typeof params["requestId"] === "string" ? params["requestId"] : "";
    const meta = responseMeta.get(requestId);
    if (!meta) return;
    responseMeta.delete(requestId);
    bodyJobs.push(
      (async () => {
        try {
          const payload = await browser.client.send<{
            body?: string;
            base64Encoded?: boolean;
          }>(
            "Network.getResponseBody",
            { requestId },
            browser.sessionId,
          );
          const text = payload.base64Encoded
            ? Buffer.from(payload.body ?? "", "base64").toString("utf8")
            : (payload.body ?? "");
          captured.push({ ...meta, body: text });
        } catch {
          captured.push({ ...meta, body: "" });
        }
      })(),
    );
  });
}

async function settleNetwork(ms = 150): Promise<void> {
  await sleep(ms);
  for (let round = 0; round < 4; round += 1) {
    const jobs = bodyJobs.slice();
    await Promise.allSettled(jobs);
    if (bodyJobs.length === jobs.length) break;
    await sleep(50);
  }
}

function resetCapture(): void {
  captured.length = 0;
  responseMeta.clear();
  bodyJobs = [];
}

function urlPath(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

function urlScope(url: string): string | null {
  try {
    return new URL(url).searchParams.get("scope");
  } catch {
    return null;
  }
}

async function responseJson(
  response: Response,
): Promise<JsonRecord | null> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : null;
  } catch {
    return null;
  }
}

interface Fixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  server: CortexHttpServer;
  baseUrl: string;
  alphaWriteKey: string;
  alphaReadKey: string;
  betaWriteKey: string;
  approveTargetId: string;
  validForgetId: string;
  uiCookieHeader: string;
}

interface SeededBelief {
  evidenceId: string;
  beliefId: string;
}

async function seedBelief(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  claimKey: string,
  content: string,
  marker: string,
): Promise<SeededBelief> {
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri: `cortex://p114-28/${marker}`,
    },
    signer,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidence.id],
    },
    signer,
  );
  return { evidenceId: evidence.id, beliefId: belief.id };
}

function dbFingerprint(engine: CortexEngine): string {
  const rows = engine.writeGateway.all<Record<string, unknown>>(
    "SELECT id, scope_id, standing, payload_hash FROM beliefs ORDER BY id",
  );
  const audit = engine.writeGateway.get<{ count?: number | bigint }>(
    "SELECT COUNT(*) AS count FROM audit_log",
  );
  const chain = engine.verifyAuditChain();
  return JSON.stringify({
    rows,
    auditCount: Number(audit?.count ?? 0),
    chainOk: chain.ok,
    headHash: chain.headHash,
  });
}

async function createFixture(): Promise<Fixture> {
  const baseTmp = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
  const dir = mkdtempSync(join(baseTmp, "p114-28-fixture-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });

  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db") });
  cleanups.push(() => {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  });
  const signer = generateKeypair("human:p114-28", "human");
  engine.registerPrincipal(signer);

  engine.createScope(
    { id: SCOPE_A, name: "P114-28 Alpha", kind: "team" },
    signer,
  );
  engine.createScope(
    { id: SCOPE_B, name: "P114-28 Beta", kind: "private" },
    signer,
  );

  await seedBelief(
    engine,
    signer,
    SCOPE_A,
    "p114-28#alpha-record",
    A_RECORD,
    "alpha-record",
  );
  await seedBelief(
    engine,
    signer,
    SCOPE_A,
    "p114-28#alpha-conflict",
    A_CONFLICT_LEFT,
    "alpha-conflict-left",
  );
  await seedBelief(
    engine,
    signer,
    SCOPE_A,
    "p114-28#alpha-conflict",
    A_CONFLICT_RIGHT,
    "alpha-conflict-right",
  );
  const approveTarget = await seedBelief(
    engine,
    signer,
    SCOPE_A,
    "p114-28#approve-target",
    APPROVE_TARGET,
    "approve-target",
  );
  const validForget = await seedBelief(
    engine,
    signer,
    SCOPE_A,
    "p114-28#forget-valid",
    FORGET_VALID,
    "forget-valid",
  );

  await seedBelief(
    engine,
    signer,
    SCOPE_B,
    "p114-28#beta-record",
    B_RECORD,
    "beta-record",
  );
  await seedBelief(
    engine,
    signer,
    SCOPE_B,
    "p114-28#beta-conflict",
    B_CONFLICT_LEFT,
    "beta-conflict-left",
  );
  await seedBelief(
    engine,
    signer,
    SCOPE_B,
    "p114-28#beta-conflict",
    B_CONFLICT_RIGHT,
    "beta-conflict-right",
  );
  await seedBelief(
    engine,
    signer,
    SCOPE_B,
    "p114-28#beta-pending",
    B_PENDING,
    "beta-pending",
  );

  const targetBefore = engine.getBelief(approveTarget.beliefId);
  if (!targetBefore || targetBefore.standing !== "proposed") {
    throw new Error(
      `approve target fixture must start proposed, got ${String(targetBefore?.standing)}`,
    );
  }

  const keyStore = new ApiKeyStore(engine.db);
  const alphaWriteKey = keyStore.create({
    name: "p114-28-alpha-write",
    role: "write",
    scopes: [SCOPE_A],
  }).key;
  const alphaReadKey = keyStore.create({
    name: "p114-28-alpha-read",
    role: "read",
    scopes: [SCOPE_A],
  }).key;
  const betaWriteKey = keyStore.create({
    name: "p114-28-beta-write",
    role: "write",
    scopes: [SCOPE_B],
  }).key;

  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    apiKey: ADMIN_KEY,
    requireApiKey: true,
    defaultScopeId: SCOPE_A,
    dataDir,
  });
  cleanups.push(async () => {
    try {
      server.server.closeAllConnections?.();
      await server.close();
    } catch {
      /* already closed */
    }
  });
  const bound = await server.listen(0, "127.0.0.1");

  const login = await fetch(`${bound.url}/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: alphaWriteKey }),
  });
  if (!login.ok) {
    throw new Error(`Scope A UI login failed with HTTP ${login.status}`);
  }
  const setCookie = login.headers.get("set-cookie") ?? "";
  const cookieHeader = setCookie.split(";")[0] ?? "";
  if (!cookieHeader.startsWith("cortex_ui_session=")) {
    throw new Error("Scope A UI login did not mint a cortex_ui_session cookie");
  }

  return {
    engine,
    signer,
    server,
    baseUrl: bound.url,
    alphaWriteKey,
    alphaReadKey,
    betaWriteKey,
    approveTargetId: approveTarget.beliefId,
    validForgetId: validForget.beliefId,
    uiCookieHeader: cookieHeader,
  };
}

let fixture: Fixture;
let browser: BrowserHandle;

async function launchBrowser(baseUrl: string, cookieHeader: string): Promise<BrowserHandle> {
  const binary = chromiumBinary();
  const baseTmp = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
  const profileDir = mkdtempSync(join(baseTmp, "p114-28-chrome-"));
  const launched = await launchChromium(binary, profileDir);
  cleanups.push(async () => {
    await killOwnChromium(launched.proc);
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
  const client = new CdpClient(launched.endpoint);
  await client.open(15_000);
  cleanups.push(() => client.close());

  const version = await client.send<{ product?: string }>("Browser.getVersion", {});
  expect(String(version.product ?? "")).toMatch(/Chrome\//u);

  const created = await client.send<{ targetId?: string }>("Target.createTarget", {
    url: "about:blank",
  });
  if (!created.targetId) throw new Error("Target.createTarget returned no targetId");
  const attached = await client.send<{ sessionId?: string }>(
    "Target.attachToTarget",
    { targetId: created.targetId, flatten: true },
  );
  if (!attached.sessionId) {
    throw new Error("Target.attachToTarget returned no sessionId");
  }

  const errors: string[] = [];
  const handle: BrowserHandle = {
    client,
    sessionId: attached.sessionId,
    proc: launched.proc,
    profileDir,
    errors,
  };
  client.on("Runtime.exceptionThrown", (params, sessionId) => {
    if (sessionId !== handle.sessionId) return;
    const details = (params["exceptionDetails"] ?? {}) as Record<string, unknown>;
    const exception = (details["exception"] ?? {}) as Record<string, unknown>;
    errors.push(
      String(
        exception["description"] ??
          details["text"] ??
          "uncaught page exception",
      ),
    );
  });

  await send(handle, "Page.enable");
  await send(handle, "Runtime.enable");
  await send(handle, "Network.enable");
  await send(handle, "Page.addScriptToEvaluateOnNewDocument", {
    source: `
      window.__p114Errors = [];
      window.addEventListener('error', function (event) {
        try {
          window.__p114Errors.push(String((event && event.message) || 'error'));
        } catch (err) {}
      });
      window.addEventListener('unhandledrejection', function (event) {
        try {
          var reason = event && event.reason;
          window.__p114Errors.push(String(reason && reason.message ? reason.message : reason));
        } catch (err) {}
      });
    `,
  });
  attachNetworkCapture(handle, baseUrl);

  const cookieValue = cookieHeader.slice("cortex_ui_session=".length);
  const set = await send<{ success?: boolean }>(handle, "Network.setCookie", {
    name: "cortex_ui_session",
    value: cookieValue,
    url: baseUrl,
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
  });
  if (set.success === false) {
    throw new Error("Network.setCookie rejected the Scope A UI session cookie");
  }
  return handle;
}

beforeAll(async () => {
  fixture = await createFixture();
  browser = await launchBrowser(fixture.baseUrl, fixture.uiCookieHeader);
});

afterAll(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      await cleanup?.();
    } catch {
      /* best-effort teardown */
    }
  }
});

async function pageWindowErrors(): Promise<string[]> {
  return evaluate<string[]>(
    browser,
    `Array.isArray(window.__p114Errors) ? window.__p114Errors : []`,
  );
}

describe("p114-28 real Chromium /ui negative controls", () => {
  test(
    "C1: Scope A UI view never displays Scope B private records or conflicts",
    async () => {
      await settleNetwork(50);
      resetCapture();
      browser.errors.length = 0;

      await navigate(
        browser,
        `${fixture.baseUrl}/ui?scope=${encodeURIComponent(SCOPE_A)}`,
      );
      await waitForExpression(
        browser,
        `Boolean(document.getElementById('view-graph')) && !document.getElementById('signin-form')`,
        "authenticated Scope A /ui workspace",
      );

      await evaluate(
        browser,
        `document.getElementById('tab-advanced')?.click(); true;`,
      );
      await evaluate(
        browser,
        `document.getElementById('subtab-curator')?.click(); true;`,
      );
      await waitForExpression(
        browser,
        `(() => {
          const text = document.body ? String(document.body.textContent || '') : '';
          return text.includes(${JSON.stringify(A_CONFLICT_LEFT)}) && text.includes(${JSON.stringify(A_CONFLICT_RIGHT)});
        })()`,
        "Scope A conflict content rendered in the live UI",
      );
      await settleNetwork(250);

      const dom = await evaluate<{ text: string; html: string }>(
        browser,
        `(() => ({
          text: document.body ? String(document.body.textContent || '') : '',
          html: document.documentElement ? String(document.documentElement.outerHTML || '') : ''
        }))()`,
      );
      expect(dom.text).toContain(A_CONFLICT_LEFT);
      expect(dom.text).toContain(A_CONFLICT_RIGHT);
      for (const secret of B_SECRETS) {
        expect(dom.text, `DOM text leaked ${secret}`).not.toContain(secret);
        expect(dom.html, `DOM html leaked ${secret}`).not.toContain(secret);
      }

      const conflictResponses = captured.filter(
        (entry) => urlPath(entry.url) === "/v1/conflicts",
      );
      expect(conflictResponses.length).toBeGreaterThan(0);
      expect(
        conflictResponses.every((entry) => urlScope(entry.url) === SCOPE_A),
      ).toBe(true);
      const scopeAConflictBody = conflictResponses
        .map((entry) => entry.body)
        .join("\n");
      expect(scopeAConflictBody).toContain(A_CONFLICT_LEFT);
      expect(scopeAConflictBody).toContain(A_CONFLICT_RIGHT);

      for (const entry of captured) {
        for (const secret of B_SECRETS) {
          expect(entry.url, `request URL leaked ${secret}`).not.toContain(secret);
          expect(entry.body, `${entry.url} body leaked ${secret}`).not.toContain(secret);
        }
      }

      expect(browser.errors).toEqual([]);
      expect(await pageWindowErrors()).toEqual([]);

      // Precondition: Scope B data really exists and is unreadable by Scope A.
      const adminConflicts = await fetch(
        `${fixture.baseUrl}/v1/conflicts?scope=${encodeURIComponent(SCOPE_B)}`,
        { headers: { "x-api-key": ADMIN_KEY } },
      );
      const adminText = await adminConflicts.text();
      expect(adminConflicts.status).toBe(200);
      expect(adminText).toContain(B_CONFLICT_LEFT);
      expect(adminText).toContain(B_CONFLICT_RIGHT);
      const adminRecall = await fetch(`${fixture.baseUrl}/v1/recall`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": ADMIN_KEY,
        },
        body: JSON.stringify({
          scope: SCOPE_B,
          query: "SCOPE_B_PRIVATE_RECORD_p114_28",
          k: 20,
          maxTokens: 4000,
          includeHistory: true,
          minStanding: "proposed",
        }),
      });
      const adminRecallText = await adminRecall.text();
      expect(adminRecall.status).toBe(200);
      expect(adminRecallText).toContain(B_RECORD);

      const alphaReadsBeta = await fetch(
        `${fixture.baseUrl}/v1/conflicts?scope=${encodeURIComponent(SCOPE_B)}`,
        { headers: { "x-api-key": fixture.alphaWriteKey } },
      );
      expect([401, 403]).toContain(alphaReadsBeta.status);
      const betaForbiddenText = await alphaReadsBeta.text();
      for (const secret of B_SECRETS) {
        expect(betaForbiddenText).not.toContain(secret);
      }
    },
    60_000,
  );

  test(
    "C2: mutating /ui API call without valid token/CSRF or with wrong origin fails closed without mutating DB",
    async () => {
      await settleNetwork(50);
      resetCapture();
      browser.errors.length = 0;

      const target = fixture.engine.getBelief(fixture.approveTargetId);
      expect(target).toBeDefined();
      expect(target?.standing).toBe("proposed");
      const before = dbFingerprint(fixture.engine);
      const endpoint = `${fixture.baseUrl}/ui/review/approve`;
      const body = JSON.stringify({
        itemId: target!.id,
        revision: target!.payloadHash,
      });

      const attempt = async (
        label: string,
        init: RequestInit,
        expected: readonly number[],
      ): Promise<{ status: number; json: JsonRecord | null }> => {
        const response = await fetch(endpoint, init);
        const json = await responseJson(response);
        expect(
          expected,
          `${label}: unexpected HTTP ${response.status} ${JSON.stringify(json)}`,
        ).toContain(response.status);
        expect(json?.["success"], `${label}: must not report success`).not.toBe(
          true,
        );
        return { status: response.status, json };
      };

      const noCredential = await attempt(
        "missing credential",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        },
        [401, 403],
      );
      expect(noCredential.status).toBe(401);
      expect(noCredential.json?.["code"]).toBe("unauthorized");

      const invalidKey = await attempt(
        "invalid API key",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "cortex_invalid_p114_28",
          },
          body,
        },
        [401, 403],
      );
      expect(invalidKey.json?.["code"]).toBe("invalid_api_key");

      const readOnlyKey = await attempt(
        "read-only Scope A key",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": fixture.alphaReadKey,
          },
          body,
        },
        [401, 403],
      );
      expect([400, 401, 403, 404]).toContain(readOnlyKey.status);

      const wrongScopeKey = await attempt(
        "Scope B key on Scope A review",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": fixture.betaWriteKey,
          },
          body,
        },
        [401, 403],
      );
      expect(wrongScopeKey.status).toBe(403);

      const foreignOrigin = await attempt(
        "wrong Origin header with valid cookie",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: fixture.uiCookieHeader,
            origin: "https://evil.example",
          },
          body,
        },
        [401, 403],
      );
      expect(foreignOrigin.status).toBe(403);
      expect(foreignOrigin.json?.["code"]).toBe("csrf_forbidden");

      const crossSite = await attempt(
        "cross-site fetch metadata with valid cookie",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: fixture.uiCookieHeader,
            "sec-fetch-site": "cross-site",
          },
          body,
        },
        [401, 403],
      );
      expect(crossSite.status).toBe(403);
      expect(crossSite.json?.["code"]).toBe("csrf_forbidden");

      expect(dbFingerprint(fixture.engine)).toBe(before);
      expect(fixture.engine.getBelief(target!.id)?.standing).toBe("proposed");

      // Real Chromium on a different same-host origin: cookie is same-site
      // (ports do not define a site) but the request is cross-origin; the
      // daemon must veto it before any mutation.
      resetCapture();
      const attacker = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          return new Response(
            "<!doctype html><html><body>attacker origin</body></html>",
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        },
      });
      try {
        const attackerPort = attacker.port;
        if (!attackerPort) throw new Error("attacker server did not bind a port");
        await navigate(browser, `http://127.0.0.1:${attackerPort}/`);
        await evaluate(
          browser,
          `(async () => {
            try {
              await fetch(${JSON.stringify(endpoint)}, {
                method: 'POST',
                mode: 'no-cors',
                credentials: 'include',
                headers: { 'content-type': 'text/plain' },
                body: ${JSON.stringify(body)}
              });
            } catch (error) {}
            return true;
          })()`,
        );
        await waitForCondition(
          () =>
            captured.some(
              (entry) =>
                entry.url === endpoint &&
                (entry.status === 401 || entry.status === 403),
            ),
          "daemon rejects wrong-origin Chromium mutation",
          8_000,
        );
        const rejected = captured.find(
          (entry) =>
            entry.url === endpoint &&
            (entry.status === 401 || entry.status === 403),
        );
        expect(rejected).toBeDefined();
        expect([401, 403]).toContain(rejected!.status);
        expect(rejected!.status).toBe(403);
        // A no-cors Chromium response may omit the body from CDP; the direct
        // fetch above already asserted the csrf_forbidden envelope.
        if (rejected!.body.length > 0) {
          expect(rejected!.body).toContain("csrf_forbidden");
        }
        await settleNetwork(100);
      } finally {
        attacker.stop(true);
      }

      expect(dbFingerprint(fixture.engine)).toBe(before);
      expect(fixture.engine.getBelief(target!.id)?.standing).toBe("proposed");
      expect(browser.errors).toEqual([]);

      // Matched recovery control: valid same-origin browser call with the
      // Scope A session cookie and same-origin fetch metadata succeeds.
      await navigate(
        browser,
        `${fixture.baseUrl}/ui?scope=${encodeURIComponent(SCOPE_A)}`,
      );
      await waitForExpression(
        browser,
        `Boolean(document.getElementById('view-graph'))`,
        "Scope A workspace for approve recovery",
      );
      const approved = await evaluate<{
        status: number;
        json: JsonRecord | null;
      }>(
        browser,
        `(async () => {
          const response = await fetch('/ui/review/approve', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: ${JSON.stringify(body)}
          });
          let json = null;
          try { json = await response.json(); } catch (error) {}
          return { status: response.status, json };
        })()`,
      );
      expect(approved.status).toBe(200);
      expect(approved.json?.["success"]).toBe(true);
      expect(approved.json?.["standing"]).toBe("accepted");
      expect(fixture.engine.getBelief(target!.id)?.standing).toBe("accepted");
      const chain = fixture.engine.verifyAuditChain();
      expect(chain.ok).toBe(true);
      expect(chain.failures).toEqual([]);
      expect(dbFingerprint(fixture.engine)).not.toBe(before);
      expect(browser.errors).toEqual([]);
    },
    90_000,
  );

  test(
    "C3: invalid/missing forget target shows a clear error without crashing the UI",
    async () => {
      await settleNetwork(50);
      resetCapture();
      browser.errors.length = 0;

      await navigate(
        browser,
        `${fixture.baseUrl}/ui?scope=${encodeURIComponent(SCOPE_A)}`,
      );
      await waitForExpression(
        browser,
        `Boolean(document.getElementById('view-graph'))`,
        "Scope A workspace for forget controls",
      );

      // Simulate a stale client queue: the server removes/no longer has this
      // belief between render and confirmation. The UI still holds its queue
      // entry and sends /v1/forget with a missing beliefId.
      await evaluate(
        browser,
        `(() => {
          const original = window.fetch.bind(window);
          window.__p114OriginalFetch = original;
          window.fetch = async function (input, init) {
            const response = await original(input, init);
            const url = typeof input === 'string' ? input : (input && input.url ? String(input.url) : '');
            if (!url.includes('/v1/curator/pending')) return response;
            try {
              const text = await response.clone().text();
              const data = JSON.parse(text);
              const keys = ['pending', 'beliefs', 'items', 'proposals', 'queue'];
              let list = null;
              for (const key of keys) {
                if (data && Array.isArray(data[key])) { list = data[key]; break; }
              }
              if (!list) return response;
              list.unshift({
                id: 'belief:p11428-phantom-missing',
                beliefId: 'belief:p11428-phantom-missing',
                claimKey: 'p114-28#phantom-forget-target',
                content: ${JSON.stringify(PHANTOM_FORGET)},
                standing: 'proposed',
                scopeId: ${JSON.stringify(SCOPE_A)}
              });
              return new Response(JSON.stringify(data), {
                status: response.status,
                headers: { 'content-type': 'application/json' }
              });
            } catch (error) {
              return response;
            }
          };
          return true;
        })()`,
      );

      await evaluate(
        browser,
        `document.getElementById('tab-advanced')?.click(); true;`,
      );
      await evaluate(
        browser,
        `document.getElementById('subtab-curator')?.click(); true;`,
      );
      await waitForExpression(
        browser,
        `(() => {
          const host = document.getElementById('curator-groups');
          return Boolean(host && String(host.textContent || '').includes(${JSON.stringify(PHANTOM_FORGET)}));
        })()`,
        "phantom stale forget target rendered in curator queue",
      );

      const beforeForgetError = dbFingerprint(fixture.engine);
      const clicked = await evaluate<boolean>(
        browser,
        `(() => {
          const cards = Array.from(document.querySelectorAll('#curator-groups section.claim-card'));
          const card = cards.find((node) => String(node.textContent || '').includes(${JSON.stringify(PHANTOM_FORGET)}));
          if (!card) return false;
          const buttons = Array.from(card.querySelectorAll('button'));
          const retract = buttons.find((button) => String(button.textContent || '').trim().toUpperCase() === 'RETRACT');
          if (!retract) return false;
          retract.click();
          return true;
        })()`,
      );
      expect(clicked).toBe(true);

      await waitForExpression(
        browser,
        `(() => {
          const dialog = document.getElementById('confirm-dialog');
          return Boolean(dialog && (dialog.open || dialog.hasAttribute('open')));
        })()`,
        "confirm dialog opened for stale forget target",
      );
      await evaluate(
        browser,
        `(() => {
          const reason = document.getElementById('confirm-reason');
          if (!reason) return false;
          reason.value = 'p114-28 stale forget target confirmation';
          const ok = document.getElementById('confirm-ok');
          if (!ok) return false;
          ok.click();
          return true;
        })()`,
      );

      let toast: any = null;
      await waitForCondition(
        async () => {
          toast = await evaluate<{ kind: string; text: string } | null>(
            browser,
            `(() => {
              const node = document.getElementById('toast');
              if (!node) return null;
              const text = String(node.textContent || '').trim();
              const visible = node.classList.contains('is-visible');
              if (!visible || text.length === 0) return null;
              return { kind: String(node.getAttribute('data-kind') || ''), text };
            })()`,
          );
          return Boolean(
            toast &&
              toast.kind === "error" &&
              /RETRACTION FAILED|FORGET FAILED/iu.test(toast.text),
          );
        },
        "clear error toast for missing forget target",
        8_000,
      );
      expect(toast?.kind).toBe("error");
      expect(toast?.text).toMatch(/RETRACTION FAILED|FORGET FAILED/iu);
      expect(toast?.text).toMatch(/not found|does not exist|missing/iu);
      expect(toast?.text).not.toMatch(/daemon did not answer/iu);
      expect(dbFingerprint(fixture.engine)).toBe(beforeForgetError);
      expect(browser.errors).toEqual([]);
      expect(await pageWindowErrors()).toEqual([]);

      // Invalid/missing target on the forget API: no target field at all.
      const noTarget = await evaluate<{
        status: number;
        json: JsonRecord | null;
      }>(
        browser,
        `(async () => {
          const response = await fetch('/v1/forget', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              scope: ${JSON.stringify(SCOPE_A)},
              reason: 'p114-28 missing forget target control'
            })
          });
          let json = null;
          try { json = await response.json(); } catch (error) {}
          return { status: response.status, json };
        })()`,
      );
      expect(noTarget.status).toBe(400);
      expect(noTarget.json?.["success"]).toBe(false);
      expect(noTarget.json?.["code"]).toBe("forget.no_target");
      expect(String(noTarget.json?.["error"] ?? "")).toMatch(
        /evidence|belief|value/iu,
      );
      expect(dbFingerprint(fixture.engine)).toBe(beforeForgetError);

      // The UI must still be alive after the error: refresh conflicts and
      // observe a fresh Scope A conflict response while page errors stay empty.
      const beforeConflicts = captured.filter(
        (entry) => urlPath(entry.url) === "/v1/conflicts",
      ).length;
      await evaluate(
        browser,
        `document.getElementById('conflicts-refresh')?.click(); true;`,
      );
      await waitForCondition(
        () =>
          captured.filter((entry) => urlPath(entry.url) === "/v1/conflicts")
            .length > beforeConflicts,
        "UI remains responsive and refreshes conflicts after forget error",
        8_000,
      );
      expect(browser.errors).toEqual([]);
      expect(await pageWindowErrors()).toEqual([]);

      // Matched recovery control: an existing target forgets successfully.
      const validForget = await evaluate<{
        status: number;
        json: JsonRecord | null;
      }>(
        browser,
        `(async () => {
          const response = await fetch('/v1/forget', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              scope: ${JSON.stringify(SCOPE_A)},
              beliefId: ${JSON.stringify(fixture.validForgetId)},
              reason: 'p114-28 valid forget recovery control'
            })
          });
          let json = null;
          try { json = await response.json(); } catch (error) {}
          return { status: response.status, json };
        })()`,
      );
      expect(validForget.status).toBe(200);
      expect(validForget.json?.["success"]).toBe(true);
      const retracted = validForget.json?.["retracted_belief_ids"];
      expect(Array.isArray(retracted)).toBe(true);
      expect(retracted as unknown[]).toContain(fixture.validForgetId);
      expect(
        fixture.engine.getBelief(fixture.validForgetId)?.standing,
      ).toBe("retracted");
      expect(fixture.engine.verifyAuditChain().ok).toBe(true);
      expect(browser.errors).toEqual([]);
      expect(await pageWindowErrors()).toEqual([]);
    },
    90_000,
  );
});
