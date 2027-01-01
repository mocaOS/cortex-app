/**
 * Wave 114 p114-20 independent positive control — real headless Chromium CDP
 * against a real live `cortex serve` daemon `/ui`.
 *
 * No `mock.module`, no `@ts-nocheck`, no Playwright/Puppeteer: a real daemon
 * process serves the real Inspector document and a real Chromium 1255 process
 * is driven over raw CDP WebSocket with DOM click/change events. The flow
 * covers health/audit rendering, scope switching isolation, live conflict
 * inspection and accept_winner resolution, curator RETRACT / tombstone
 * certificate issuance and offline verification, and persistence across a
 * daemon restart on the same SQLite database, with zero uncaught page or
 * console errors.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCOPE_A = "scope:p114-20-alpha";
const SCOPE_B = "scope:p114-20-beta";
const CONFLICT_KEY = "p11420#workshop-hours";
const FORGET_KEY = "p11420#forget-me";
const CONTENT_FOUR = "Reservation policy p114-20: the workshop lasts four hours under the alpha charter.";
const CONTENT_SIX = "Reservation policy p114-20: the workshop lasts six hours under the alpha charter.";
const QUOTE_FOUR = "The workshop lasts four hours under the alpha charter.";
const QUOTE_SIX = "The workshop lasts six hours under the alpha charter.";
const FORGET_CONTENT = "Draft p114-20 claim queued for curator tombstone.";
const FORGET_QUOTE = "Draft p114-20 claim queued for curator tombstone.";
const RESOLUTION_REASON = "Curator accepts the four-hour alpha charter after reviewing both quotes.";
const FORGET_REASON = "Curator retracts the draft p114-20 claim with a signed tombstone.";
const ALPHA_DOC_TOKEN = "alpha-only-doc-four";
const BETA_DOC_TOKEN = "beta-only-doc";
const CERT_MARKER = "p114-20-tombstone-certificate";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      await cleanup?.();
    } catch {
      /* best-effort teardown */
    }
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  label: string,
  timeoutMs = 15_000,
  intervalMs = 60,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `${label} did not become true within ${timeoutMs} ms` +
      (lastError === undefined ? "" : `; lastError=${String(lastError)}`),
  );
}

function findRepoRoot(): string {
  let dir = resolve(import.meta.dir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (existsSync(join(dir, "packages", "cli", "src", "bin.ts"))) return dir;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `Could not locate repository root with packages/cli/src/bin.ts from ${import.meta.dir}`,
  );
}

function chromiumPath(): string {
  const candidates: string[] = [];
  const configured = process.env.CORTEX_CHROMIUM_PATH;
  if (configured !== undefined && configured.trim().length > 0) {
    candidates.push(configured.trim());
  }
  candidates.push(
    join(homedir(), ".cache", "ms-playwright", "chromium-1255", "chrome-linux64", "chrome"),
  );
  for (const name of ["chromium", "google-chrome", "google-chrome-stable", "chrome"]) {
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
      candidates.push(join(playwrightRoot, entry, "chrome-linux", "chrome"));
    }
  } catch {
    /* Playwright cache is optional when a system Chromium exists. */
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Real Chromium binary not found; checked ${candidates.join(", ") || "no candidates"}`,
  );
}

function cleanDaemonEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("CORTEX_")) continue;
    env[key] = value;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  return env;
}

interface DaemonProcess {
  proc: ReturnType<typeof Bun.spawn>;
  pid: number;
  url: string;
  dataDir: string;
}

async function stopOwnedProcess(proc: ReturnType<typeof Bun.spawn> | null, timeoutMs = 5000): Promise<void> {
  if (!proc) return;
  if (proc.exitCode !== null) return;
  const pid = proc.pid;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* already gone */
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) return;
    await sleep(50);
  }
  if (proc.exitCode === null) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline && proc.exitCode === null) await sleep(50);
  }
}

async function spawnDaemon(
  repoRoot: string,
  home: string,
  dataDir: string,
): Promise<DaemonProcess> {
  const binPath = join(repoRoot, "packages", "cli", "src", "bin.ts");
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      binPath,
      "serve",
      "--dir",
      dataDir,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--json",
      "--quiet",
    ],
    cwd: repoRoot,
    env: cleanDaemonEnv(home),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(() => stopOwnedProcess(proc));
  const pid = proc.pid;
  if (!pid) throw new Error("cortex serve did not expose a PID");
  const lockPath = join(dataDir, "daemon.json");
  const lock = await waitFor(
    async () => {
      if (proc.exitCode !== null) {
        throw new Error(`cortex serve exited early with code ${String(proc.exitCode)}`);
      }
      if (!existsSync(lockPath)) return null;
      try {
        const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
        if (parsed["pid"] !== pid) return null;
        const port = Number(parsed["port"]);
        if (!Number.isFinite(port) || port <= 0) return null;
        const host = typeof parsed["host"] === "string" ? parsed["host"] : "127.0.0.1";
        return { host, port };
      } catch {
        return null;
      }
    },
    "cortex serve daemon.json lock",
    30_000,
    75,
  );
  const url = `http://${lock.host}:${lock.port}`;
  await waitFor(
    async () => {
      const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return null;
      const body = (await response.json()) as Record<string, unknown>;
      return body["status"] === "ok" ? body : null;
    },
    "live /health status ok",
    15_000,
    100,
  );
  return { proc, pid, url, dataDir };
}

async function apiJson(
  baseUrl: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, any>> {
  const init: RequestInit =
    body === undefined
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        };
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    throw new Error(
      `${init.method ?? "GET"} ${path} answered ${response.status}: ${text.slice(0, 800)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} returned non-object JSON: ${text.slice(0, 800)}`);
  }
  return parsed as Record<string, any>;
}

interface CdpPending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

class CdpClient {
  private readonly ws: WebSocket;
  private readonly pending = new Map<number, CdpPending>();
  private readonly listeners = new Map<string, Array<(params: Record<string, unknown>) => void>>();
  private nextId = 1;
  private opened = false;
  private closed = false;
  readonly pageErrors: string[] = [];
  readonly consoleErrors: string[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
  }

  async open(timeoutMs = 10_000): Promise<void> {
    await new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error("CDP WebSocket open timeout")), timeoutMs);
      this.ws.addEventListener("open", () => {
        this.opened = true;
        clearTimeout(timer);
        resolveOpen();
      });
      this.ws.addEventListener("error", () => {
        clearTimeout(timer);
        if (!this.opened) rejectOpen(new Error("CDP WebSocket error"));
      });
      this.ws.addEventListener("close", () => {
        this.closed = true;
        if (!this.opened) {
          clearTimeout(timer);
          rejectOpen(new Error("CDP WebSocket closed before open"));
        }
        for (const entry of this.pending.values()) entry.reject(new Error("CDP WebSocket closed"));
        this.pending.clear();
      });
      this.ws.addEventListener("message", (event: { data: unknown }) => this.onMessage(event.data));
    });
    this.on("Runtime.exceptionThrown", (params) => {
      const details = (params["exceptionDetails"] ?? {}) as Record<string, unknown>;
      const exception = (details["exception"] ?? {}) as Record<string, unknown>;
      this.pageErrors.push(
        String(exception["description"] ?? details["text"] ?? "uncaught page exception"),
      );
    });
    this.on("Runtime.consoleAPICalled", (params) => {
      const type = String(params["type"] ?? "");
      if (type !== "error" && type !== "assert") return;
      const args = Array.isArray(params["args"])
        ? (params["args"] as Array<Record<string, unknown>>)
        : [];
      const text = args
        .map((arg) => {
          if (arg["value"] !== undefined) {
            return typeof arg["value"] === "string" ? arg["value"] : JSON.stringify(arg["value"]);
          }
          return String(arg["description"] ?? arg["type"] ?? "console error");
        })
        .join(" ");
      this.consoleErrors.push(`console.${type}: ${text}`);
    });
    this.on("Log.entryAdded", (params) => {
      const entry = (params["entry"] ?? {}) as Record<string, unknown>;
      if (entry["level"] !== "error") return;
      const source = String(entry["source"] ?? "unknown");
      const url = String(entry["url"] ?? "");
      const text = String(entry["text"] ?? "error");
      // The Inspector's scope switch deliberately probes the two idle-job
      // status routes with settle(); the daemon answers 404 when a scope has
      // no enrichment/reembed job. That is a handled idle probe, not a page or
      // application console error.
      if (
        source === "network" &&
        text.includes("404") &&
        (url.includes("/v1/enrich/status") || url.includes("/v1/reembed/status"))
      ) {
        return;
      }
      this.consoleErrors.push(`log:${source}:${url}: ${text}`);
    });
  }

  private onMessage(data: unknown): void {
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
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      const error = message["error"] as Record<string, unknown> | undefined;
      if (error) {
        entry.reject(new Error(String(error["message"] ?? "CDP error")));
      } else {
        entry.resolve(message["result"] ?? {});
      }
      return;
    }
    const method = typeof message["method"] === "string" ? message["method"] : "";
    if (!method) return;
    const params =
      message["params"] && typeof message["params"] === "object"
        ? (message["params"] as Record<string, unknown>)
        : {};
    for (const listener of this.listeners.get(method) ?? []) {
      try {
        listener(params);
      } catch {
        /* event handlers must not break the CDP stream */
      }
    }
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): void {
    const list = this.listeners.get(method) ?? [];
    list.push(listener);
    this.listeners.set(method, list);
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("CDP connection is closed"));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolveSend, rejectSend) => {
      this.pending.set(id, {
        resolve: (value) => resolveSend(value as T),
        reject: rejectSend,
      });
      try {
        this.ws.send(
          JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }),
        );
      } catch (error) {
        this.pending.delete(id);
        rejectSend(error instanceof Error ? error : new Error(String(error)));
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

interface PageClient {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  evaluate<T = unknown>(expression: string, awaitPromise?: boolean): Promise<T>;
}

function makePageClient(client: CdpClient, sessionId: string): PageClient {
  return {
    send: <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ) => client.send<T>(method, params, sessionId),
    async evaluate<T = unknown>(expression: string, awaitPromise = false): Promise<T> {
      const response = await client.send<{
        result?: { value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        "Runtime.evaluate",
        {
          expression,
          awaitPromise,
          returnByValue: true,
          userGesture: true,
        },
        sessionId,
      );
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
    },
  };
}

async function launchChromium(
  binary: string,
  profileDir: string,
): Promise<{ proc: ReturnType<typeof Bun.spawn>; endpoint: Promise<string> }> {
  mkdirSync(profileDir, { recursive: true });
  const childEnv = { ...process.env };
  delete childEnv.DBUS_SESSION_BUS_ADDRESS;
  const proc = Bun.spawn({
    cmd: [
      binary,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dbus",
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
      "--window-size=1280,900",
      "about:blank",
    ],
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
    env: childEnv,
  });
  const stderr = proc.stderr as ReadableStream<Uint8Array> | null;
  if (!stderr) throw new Error("Chromium stderr pipe unavailable");
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let settled = false;
  const endpoint = new Promise<string>((resolveEndpoint, rejectEndpoint) => {
    const finish = (err: Error | null, ws?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(portPoller);
      if (err) rejectEndpoint(err);
      else resolveEndpoint(ws as string);
    };
    const timer = setTimeout(() => {
      finish(new Error(`Chromium DevTools endpoint timeout: ${tail.slice(-1200)}`));
    }, 45_000);
    const portFile = join(profileDir, "DevToolsActivePort");
    const portPoller = setInterval(() => {
      if (settled) return;
      try {
        if (existsSync(portFile)) {
          const lines = readFileSync(portFile, "utf8").split("\n").map((line) => line.trim());
          const port = Number(lines[0]);
          const path = lines[1] ?? "";
          if (Number.isFinite(port) && port > 0 && path) {
            finish(null, `ws://127.0.0.1:${port}${path}`);
          }
        }
      } catch {
        /* retry on next tick */
      }
    }, 100);
    portPoller.unref?.();
    void (async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            finish(new Error(`Chromium exited before DevTools endpoint: ${tail.slice(-1200)}`));
            return;
          }
          tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(-6000);
          const match = /DevTools listening on (wss?:\/\/[^\s]+)/u.exec(tail);
          if (match?.[1]) {
            finish(null, match[1]);
          }
        }
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    })();
  });
  return { proc, endpoint };
}

interface PageSnapshot {
  url: string;
  readyState: string;
  surface: boolean;
  statusLabel: string;
  statusState: string | null;
  scopeValue: string | null;
  scopeOptions: string[];
  scopeIndicatorHidden: boolean;
  scopeIndicatorText: string;
  activeView: string | null;
  activeSubview: string | null;
  docsText: string;
  docsRows: string[];
  conflictsText: string;
  conflictsNote: string;
  conflictGroupCount: number;
  curatorText: string;
  auditText: string;
  auditHero: string;
  telemetryText: string;
  toastText: string;
  dialogOpen: boolean;
  certRecentText: string;
  certDownloadText: string;
  certVerifyText: string;
  certTombstoneInput: string;
  certVerifyInput: string;
  auditChain: Record<string, string> | null;
  healthCard: Record<string, string> | null;
}

const SNAPSHOT_EXPRESSION = `(() => {
  const clean = (value) => String(value ?? '').replace(/\\s+/gu, ' ').trim();
  const text = (selector) => {
    const node = document.querySelector(selector);
    return node ? clean(node.textContent) : '';
  };
  const byId = (id) => document.getElementById(id);
  const hidden = (id) => {
    const node = byId(id);
    return !node || node.hidden === true || node.hasAttribute('hidden');
  };
  const activeView = Array.from(document.querySelectorAll('section.view')).find((node) => {
    return !node.hidden && node.getAttribute('hidden') === null && node.classList.contains('is-active');
  });
  const activeSubview = Array.from(document.querySelectorAll('.subview')).find((node) => {
    return !node.hidden && node.getAttribute('hidden') === null && node.classList.contains('is-active');
  });
  const panelValues = (root, title) => {
    if (!root) return null;
    const panel = Array.from(root.querySelectorAll('.panel')).find((node) => {
      const heading = node.querySelector('.panel__title');
      return heading && clean(heading.textContent) === title;
    });
    if (!panel) return null;
    const out = {};
    Array.from(panel.querySelectorAll('dt')).forEach((dt) => {
      const dd = dt.nextElementSibling;
      if (dd && dd.tagName === 'DD') out[clean(dt.textContent)] = clean(dd.textContent);
    });
    return out;
  };
  const scopeSelect = byId('scope-input');
  const docsHost = byId('docs-table-host');
  const docsRows = docsHost ? Array.from(docsHost.querySelectorAll('table tr')).map((row) => clean(row.textContent)).filter(Boolean) : [];
  const statusPill = byId('status-pill');
  const dialog = byId('confirm-dialog');
  const auditRoot = byId('audit-results');
  const toast = byId('toast');
  return {
    url: location.href,
    readyState: document.readyState,
    surface: Boolean(document.querySelector('[data-surface="cortex-inspector"]')),
    statusLabel: text('#status-label'),
    statusState: statusPill ? statusPill.getAttribute('data-state') : null,
    scopeValue: scopeSelect && typeof scopeSelect.value === 'string' ? scopeSelect.value : null,
    scopeOptions: scopeSelect ? Array.from(scopeSelect.options).map((option) => String(option.value)) : [],
    scopeIndicatorHidden: hidden('scope-indicator'),
    scopeIndicatorText: text('#scope-indicator'),
    activeView: activeView ? String(activeView.id) : null,
    activeSubview: activeSubview ? String(activeSubview.id) : null,
    docsText: text('#docs-table-host'),
    docsRows,
    conflictsText: text('#conflicts-list'),
    conflictsNote: text('#conflicts-note'),
    conflictGroupCount: document.querySelectorAll('#conflicts-list .group--conflict').length,
    curatorText: text('#curator-groups'),
    auditText: text('#audit-results'),
    auditHero: text('#audit-results .audit-hero__title'),
    telemetryText: text('#wave28-telemetry-body'),
    toastText: toast ? clean(toast.textContent) : '',
    dialogOpen: Boolean(dialog && dialog.hasAttribute('open')),
    certRecentText: text('#cert-recent'),
    certDownloadText: text('#cert-download-result'),
    certVerifyText: text('#cert-verify-result'),
    certTombstoneInput: byId('cert-tombstone-id') && typeof byId('cert-tombstone-id').value === 'string' ? byId('cert-tombstone-id').value : '',
    certVerifyInput: byId('cert-verify-input') && typeof byId('cert-verify-input').value === 'string' ? byId('cert-verify-input').value : '',
    auditChain: panelValues(auditRoot, 'AUDIT CHAIN'),
    healthCard: panelValues(auditRoot, 'DAEMON & DB HEALTH'),
  };
})()`;

async function snapshot(page: PageClient): Promise<PageSnapshot> {
  return page.evaluate<PageSnapshot>(SNAPSHOT_EXPRESSION);
}

async function clickSelector(page: PageClient, selector: string, label = selector): Promise<void> {
  const clicked = await page.evaluate<boolean>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return false;
    if (node.disabled) return false;
    if (node.scrollIntoView) node.scrollIntoView({ block: 'center' });
    node.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`Could not click ${label}`);
}

async function chooseScope(page: PageClient, scope: string): Promise<void> {
  await waitFor(async () => {
    const state = await snapshot(page);
    return state.scopeOptions.includes(scope) && state.activeView === "view-advanced";
  }, `scope option ${scope} present in Advanced view`, 10_000);
  const changed = await page.evaluate<boolean>(`(() => {
    const select = document.getElementById('scope-input');
    if (!select) return false;
    const has = Array.from(select.options).some((option) => option.value === ${JSON.stringify(scope)});
    if (!has) return false;
    select.value = ${JSON.stringify(scope)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!changed) throw new Error(`Could not switch scope to ${scope}`);
  await waitFor(async () => {
    const state = await snapshot(page);
    return state.scopeValue === scope;
  }, `scope-input reflects ${scope}`, 8000);
}

async function submitConfirmReason(page: PageClient, reason: string): Promise<void> {
  await waitFor(async () => (await snapshot(page)).dialogOpen, "confirm dialog open", 8000);
  const filled = await page.evaluate<boolean>(`(() => {
    const area = document.getElementById('confirm-reason');
    if (!area) return false;
    area.value = ${JSON.stringify(reason)};
    area.dispatchEvent(new Event('input', { bubbles: true }));
    area.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!filled) throw new Error("Could not fill confirm reason");
  await clickSelector(page, "#confirm-ok", "confirm dialog OK");
}

function expectNoPageConsoleErrors(client: CdpClient, stage: string): void {
  expect({ stage, pageErrors: client.pageErrors, consoleErrors: client.consoleErrors }).toEqual({
    stage,
    pageErrors: [],
    consoleErrors: [],
  });
}

interface CertificateCard {
  tombstoneId: string;
  certificateId: string;
  targetId: string;
  valueHash: string;
  scopeId: string;
  reason: string;
  certificate: Record<string, unknown>;
}

async function readCertificateCard(page: PageClient): Promise<CertificateCard> {
  const card = await page.evaluate<Record<string, string> | null>(`(() => {
    const host = document.getElementById('cert-download-result');
    if (!host) return null;
    const node = host.querySelector('.result-card--cert');
    if (!node) return null;
    const out = {};
    Array.from(node.querySelectorAll('dt')).forEach((dt) => {
      const dd = dt.nextElementSibling;
      if (dd && dd.tagName === 'DD') {
        out[String(dt.textContent || '').replace(/\\s+/gu, ' ').trim()] =
          String(dd.textContent || '').replace(/\\s+/gu, ' ').trim();
      }
    });
    return out;
  })()`);
  if (!card) throw new Error("Certificate card missing from #cert-download-result");
  const verifyText = await page.evaluate<string>(
    `(() => { const node = document.getElementById('cert-verify-input'); return node ? String(node.value || '') : ''; })()`,
  );
  let certificate: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(verifyText) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      certificate = parsed as Record<string, unknown>;
    }
  } catch {
    certificate = {};
  }
  return {
    tombstoneId: card["TOMBSTONE ID"] ?? "",
    certificateId: card["CERTIFICATE ID"] ?? "",
    targetId: card["TARGET ID"] ?? "",
    valueHash: card["VALUE HASH"] ?? "",
    scopeId: card["SCOPE"] ?? "",
    reason: card["REASON"] ?? "",
    certificate,
  };
}

describe("p114-20 live /ui real Chromium CDP positive control", () => {
  test(
    "real headless Chromium against a live cortex daemon /ui: health/audit, scope switching, conflict resolution, forget tombstone persistence, zero page/console errors",
    async () => {
      const repoRoot = findRepoRoot();
      const browserBinary = chromiumPath();
      const baseTmp = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
      const root = mkdtempSync(join(baseTmp, "p114-20-ui-"));
      const home = join(root, "home");
      const dataDir = join(root, "data");
      const profileDir = join(root, "chrome-profile");
      mkdirSync(home, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(profileDir, { recursive: true });

      let daemon: DaemonProcess | null = null;
      let chromiumProc: ReturnType<typeof Bun.spawn> | null = null;
      let cdp: CdpClient | null = null;
      let page: PageClient | null = null;

      try {
        // -----------------------------------------------------------------
        // 0. Real daemon process + live HTTP seed in two isolated scopes.
        // -----------------------------------------------------------------
        daemon = await spawnDaemon(repoRoot, home, dataDir);
        const baseUrl = daemon.url;

        for (const [id, name, kind] of [
          [SCOPE_A, "p114-20 alpha", "team"],
          [SCOPE_B, "p114-20 beta", "private"],
        ] as const) {
          await apiJson(baseUrl, "/v1/scopes", { id, name, kind });
        }

        const evFour = await apiJson(baseUrl, "/v1/record", {
          scope: SCOPE_A,
          content: `Alpha conflict source four: ${QUOTE_FOUR} ${ALPHA_DOC_TOKEN}`,
          sourceUri: `cortex://p114-20/alpha/${ALPHA_DOC_TOKEN}`,
          sourceClass: "doc",
        });
        const evSix = await apiJson(baseUrl, "/v1/record", {
          scope: SCOPE_A,
          content: `Alpha conflict source six: ${QUOTE_SIX} alpha-only-doc-six`,
          sourceUri: "cortex://p114-20/alpha/alpha-only-doc-six",
          sourceClass: "doc",
        });
        const evForget = await apiJson(baseUrl, "/v1/record", {
          scope: SCOPE_A,
          content: `Alpha forget candidate source: ${FORGET_QUOTE} alpha-forget-doc`,
          sourceUri: "cortex://p114-20/alpha/alpha-forget-doc",
          sourceClass: "doc",
        });
        await apiJson(baseUrl, "/v1/record", {
          scope: SCOPE_B,
          content: `Beta isolated document that only belongs to beta. ${BETA_DOC_TOKEN}`,
          sourceUri: `cortex://p114-20/beta/${BETA_DOC_TOKEN}`,
          sourceClass: "doc",
        });

        const winner = await apiJson(baseUrl, "/v1/assert", {
          scope: SCOPE_A,
          kind: "fact",
          claimKey: CONFLICT_KEY,
          content: CONTENT_FOUR,
          derivedFrom: [evFour["evidenceId"]],
          quotes: [QUOTE_FOUR],
          standing: "proposed",
        });
        const loser = await apiJson(baseUrl, "/v1/assert", {
          scope: SCOPE_A,
          kind: "fact",
          claimKey: CONFLICT_KEY,
          content: CONTENT_SIX,
          derivedFrom: [evSix["evidenceId"]],
          quotes: [QUOTE_SIX],
          standing: "proposed",
        });
        const forgotten = await apiJson(baseUrl, "/v1/assert", {
          scope: SCOPE_A,
          kind: "fact",
          claimKey: FORGET_KEY,
          content: FORGET_CONTENT,
          derivedFrom: [evForget["evidenceId"]],
          quotes: [FORGET_QUOTE],
          standing: "proposed",
        });

        const preConflicts = await apiJson(
          baseUrl,
          `/v1/conflicts?scope=${encodeURIComponent(SCOPE_A)}&limit=50`,
        );
        expect(preConflicts["totalGroups"]).toBe(1);
        expect(preConflicts["conflicts"]).toHaveLength(1);
        const preGroup = preConflicts["conflicts"][0] as Record<string, any>;
        expect(preGroup["claimKey"]).toBe(CONFLICT_KEY);
        expect((preGroup["candidates"] as Array<Record<string, any>>).map((c) => c["content"])).toEqual(
          expect.arrayContaining([CONTENT_FOUR, CONTENT_SIX]),
        );
        const preBetaConflicts = await apiJson(
          baseUrl,
          `/v1/conflicts?scope=${encodeURIComponent(SCOPE_B)}&limit=50`,
        );
        expect(preBetaConflicts["totalGroups"]).toBe(0);

        // -----------------------------------------------------------------
        // 1. Launch REAL Chromium and attach to a fresh page over raw CDP.
        // -----------------------------------------------------------------
        const launched = await launchChromium(browserBinary, profileDir);
        chromiumProc = launched.proc;
        cleanups.push(() => stopOwnedProcess(chromiumProc));
        let wsUrl: string;
        try {
          wsUrl = await launched.endpoint;
        } catch {
          // Slow CI runners can occasionally stall first Chromium launch; retry once with a fresh profile.
          await stopOwnedProcess(chromiumProc, 3000);
          chromiumProc = null;
          const retryDir = join(profileDir, "retry");
          const relaunched = await launchChromium(browserBinary, retryDir);
          chromiumProc = relaunched.proc;
          cleanups.push(() => stopOwnedProcess(chromiumProc));
          wsUrl = await relaunched.endpoint;
        }
        const connection = new CdpClient(wsUrl);
        cdp = connection;
        await connection.open(15_000);
        cleanups.push(() => connection.close());

        const version = await connection.send<{ product?: string }>("Browser.getVersion", {});
        expect(String(version.product ?? "")).toMatch(/Chrome\//u);

        const created = await connection.send<{ targetId?: string }>("Target.createTarget", {
          url: "about:blank",
        });
        if (!created.targetId) throw new Error("Target.createTarget returned no targetId");
        const attached = await connection.send<{ sessionId?: string }>("Target.attachToTarget", {
          targetId: created.targetId,
          flatten: true,
        });
        if (!attached.sessionId) throw new Error("Target.attachToTarget returned no sessionId");
        page = makePageClient(connection, attached.sessionId);

        await page.send("Page.enable");
        await page.send("Runtime.enable");
        await page.send("Log.enable");

        // Keep the only external asset (optional Google Fonts stylesheet) from
        // turning an offline sandbox into a console noise test. App requests
        // and every /ui / /v1 / /health request still hit the real daemon.
        connection.on("Fetch.requestPaused", (params) => {
          const requestId = typeof params["requestId"] === "string" ? params["requestId"] : "";
          if (!requestId || !attached.sessionId) return;
          void connection
            .send(
              "Fetch.fulfillRequest",
              {
                requestId,
                responseCode: 200,
                responseHeaders: [{ name: "content-type", value: "text/css" }],
                body: "",
              },
              attached.sessionId,
            )
            .catch(() => undefined);
        });
        await page.send("Fetch.enable", {
          patterns: [
            { urlPattern: "*fonts.googleapis.com*", requestStage: "Request" },
            { urlPattern: "*fonts.gstatic.com*", requestStage: "Request" },
          ],
        });

        await page.send("Page.navigate", { url: `${baseUrl}/ui?locale=en` });
        const initial = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.surface &&
            state.readyState === "complete" &&
            state.scopeOptions.includes(SCOPE_A) &&
            state.scopeOptions.includes(SCOPE_B) &&
            state.statusLabel.includes("CONNECTED")
          ) {
            return state;
          }
          return null;
        }, "live /ui loaded with health status and scopes", 20_000);
        expect(initial.url.startsWith(`${baseUrl}/ui`)).toBe(true);
        expect(initial.statusState).toBe("online");
        expect(initial.statusLabel).toMatch(/CONNECTED/u);
        expect(initial.scopeOptions).toEqual(expect.arrayContaining(["*", SCOPE_A, SCOPE_B]));
        expect(initial.activeView).toBe("view-graph");
        expect(initial.scopeValue).not.toBeNull();

        // -----------------------------------------------------------------
        // 2. Health + Audit render inside the live /ui Audit & Sync subview.
        // -----------------------------------------------------------------
        await clickSelector(page, "#tab-advanced", "Advanced tab");
        await waitFor(async () => (await snapshot(page!)).activeView === "view-advanced", "Advanced view active");
        await clickSelector(page, "#subtab-audit", "Audit & Sync subview");
        const audit = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.activeSubview === "subview-audit" &&
            state.auditHero === "CHAIN VERIFIED" &&
            state.auditText.includes("DAEMON & DB HEALTH") &&
            state.auditText.includes("AUDIT CHAIN") &&
            state.auditText.includes("NO HASH-CHAIN OR SIGNATURE FAILURES")
          ) {
            return state;
          }
          return null;
        }, "Audit & Sync renders health and verified chain", 20_000);
        expect(audit.healthCard?.["STATUS"]).toBe("ok");
        expect(audit.healthCard?.["ENGINE"]).toBe("sqlite");
        expect(audit.healthCard?.["DRIVER"]).toBeTruthy();
        expect(audit.auditChain?.["CHAIN OK"]).toBe("TRUE");
        expect(Number(audit.auditChain?.["AUDIT ENTRIES"] ?? "0")).toBeGreaterThanOrEqual(1);
        expect(audit.auditText).toContain("WORK ORDERS · SWARM");
        expect(audit.auditText).toContain("WATCHES · INTENTS · HANDOFFS");
        expect(audit.telemetryText).toContain("ROUTER");
        expect(audit.telemetryText).toContain("SUBJECT MENTIONS");

        // -----------------------------------------------------------------
        // 3. Scope switching isolation via the real scope select + Documents.
        // -----------------------------------------------------------------
        await chooseScope(page, SCOPE_A);
        const scopeAState = await snapshot(page);
        expect(scopeAState.scopeIndicatorHidden).toBe(true);
        await clickSelector(page, "#tab-documents", "Documents tab");
        const alphaDocs = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.activeView === "view-documents" &&
            state.docsRows.some((row) => row.includes(ALPHA_DOC_TOKEN)) &&
            !state.docsRows.some((row) => row.includes(BETA_DOC_TOKEN))
          ) {
            return state;
          }
          return null;
        }, "Documents view renders only alpha evidence in alpha scope", 15_000);
        expect(alphaDocs.docsText).toContain(ALPHA_DOC_TOKEN);
        expect(alphaDocs.docsText).toContain("alpha-forget-doc");
        expect(alphaDocs.docsText).not.toContain(BETA_DOC_TOKEN);

        await clickSelector(page, "#tab-advanced", "Advanced tab");
        await waitFor(async () => (await snapshot(page!)).activeView === "view-advanced", "Advanced view active again");
        await chooseScope(page, SCOPE_B);
        await clickSelector(page, "#tab-documents", "Documents tab");
        const betaDocs = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.activeView === "view-documents" &&
            state.docsRows.some((row) => row.includes(BETA_DOC_TOKEN)) &&
            !state.docsRows.some((row) => row.includes(ALPHA_DOC_TOKEN))
          ) {
            return state;
          }
          return null;
        }, "Documents view renders only beta evidence in beta scope", 15_000);
        expect(betaDocs.docsText).toContain(BETA_DOC_TOKEN);
        expect(betaDocs.docsText).not.toContain(ALPHA_DOC_TOKEN);
        expect(betaDocs.docsText).not.toContain("alpha-forget-doc");

        // Wildcard indicator works and merges both scopes (honest "All scopes").
        await clickSelector(page, "#tab-advanced", "Advanced tab");
        await waitFor(async () => (await snapshot(page!)).activeView === "view-advanced", "Advanced view active");
        await chooseScope(page, "*");
        const allScopesState = await waitFor(async () => {
          const state = await snapshot(page!);
          if (state.scopeValue === "*" && !state.scopeIndicatorHidden && state.scopeIndicatorText === "All scopes") {
            return state;
          }
          return null;
        }, "All scopes indicator visible for wildcard", 8000);
        expect(allScopesState.scopeIndicatorText).toBe("All scopes");
        await clickSelector(page, "#tab-documents", "Documents tab");
        const allDocs = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.activeView === "view-documents" &&
            state.docsText.includes(ALPHA_DOC_TOKEN) &&
            state.docsText.includes(BETA_DOC_TOKEN)
          ) {
            return state;
          }
          return null;
        }, "All scopes Documents view merges alpha and beta", 15_000);
        expect(allDocs.docsText).toContain(BETA_DOC_TOKEN);

        // -----------------------------------------------------------------
        // 4. Conflict inspection and accept_winner via live /ui Curator UI.
        // -----------------------------------------------------------------
        await clickSelector(page, "#tab-advanced", "Advanced tab");
        await waitFor(async () => (await snapshot(page!)).activeView === "view-advanced", "Advanced view active");
        await chooseScope(page, SCOPE_A);
        await clickSelector(page, "#subtab-curator", "Curator & Claims subview");
        const conflictState = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.activeSubview === "subview-curator" &&
            state.conflictGroupCount === 1 &&
            state.conflictsText.includes(CONFLICT_KEY) &&
            state.conflictsText.includes(CONTENT_FOUR) &&
            state.conflictsText.includes(CONTENT_SIX) &&
            state.conflictsText.includes(QUOTE_FOUR) &&
            state.conflictsText.includes(QUOTE_SIX) &&
            state.conflictsText.includes("ACCEPT THIS SIDE") &&
            state.conflictsText.includes("RETRACT BOTH")
          ) {
            return state;
          }
          return null;
        }, "Curator conflict inspection renders both sides and quotes", 20_000);
        expect(conflictState.conflictsText).toContain("OPEN CONTRADICTION");
        expect(conflictState.conflictsText).toContain("2 competing sides");

        const acceptClicked = await page.evaluate<boolean>(`(() => {
          const groups = Array.from(document.querySelectorAll('#conflicts-list .group--conflict'));
          const group = groups.find((node) => (node.textContent || '').includes(${JSON.stringify(CONFLICT_KEY)}));
          if (!group) return false;
          const sides = Array.from(group.querySelectorAll('.conflict-side'));
          const side = sides.find((node) => (node.textContent || '').includes(${JSON.stringify(CONTENT_FOUR)}));
          if (!side) return false;
          const button = Array.from(side.querySelectorAll('button')).find((node) => (node.textContent || '').trim().toUpperCase() === 'ACCEPT THIS SIDE');
          if (!button || button.disabled) return false;
          if (button.scrollIntoView) button.scrollIntoView({ block: 'center' });
          button.click();
          return true;
        })()`);
        expect(acceptClicked).toBe(true);
        const dialogTitle = await waitFor(async () => {
          const state = await snapshot(page!);
          if (!state.dialogOpen) return null;
          const title = await page!.evaluate<string>(
            "(() => String(document.getElementById('confirm-title')?.textContent || ''))()",
          );
          return { title, state };
        }, "conflict resolution confirm dialog opens", 8000);
        expect(dialogTitle.title).toContain(CONFLICT_KEY);
        await submitConfirmReason(page, RESOLUTION_REASON);
        const resolved = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.toastText.includes("CONFLICT RESOLVED · WINNER ACCEPTED") &&
            state.conflictGroupCount === 0 &&
            state.conflictsText.includes("NO OPEN CONTRADICTIONS") &&
            state.conflictsText.includes("RESOLUTION RECEIPTS") &&
            state.conflictsText.includes(CONFLICT_KEY) &&
            state.conflictsText.includes("WINNER → ACCEPTED")
          ) {
            return state;
          }
          return null;
        }, "conflict resolved with receipt and refreshed empty list", 15_000);
        expect(resolved.conflictsText).not.toContain("ACCEPT THIS SIDE");
        expect(resolved.conflictsText).not.toContain("RETRACT BOTH");
        expect(resolved.conflictsText).not.toContain(CONTENT_SIX);
        expect(resolved.toastText).toContain("WINNER ACCEPTED");

        const postResolveConflicts = await apiJson(
          baseUrl,
          `/v1/conflicts?scope=${encodeURIComponent(SCOPE_A)}&limit=50`,
        );
        expect(postResolveConflicts["totalGroups"]).toBe(0);
        const postResolvePending = await apiJson(
          baseUrl,
          `/v1/curator/pending?scope=${encodeURIComponent(SCOPE_A)}`,
        );
        const pendingIds = (postResolvePending["pending"] as Array<Record<string, any>>).map(
          (entry) => String(entry["id"]),
        );
        expect(pendingIds).not.toContain(winner["beliefId"]);
        expect(pendingIds).not.toContain(loser["beliefId"]);
        expect(pendingIds).toContain(forgotten["beliefId"]);

        // -----------------------------------------------------------------
        // 5. Forget / tombstone feedback through curator RETRACT queue.
        // -----------------------------------------------------------------
        await clickSelector(page, "#curator-refresh", "Reload curator queue");
        const forgetCard = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.curatorText.includes(FORGET_KEY) &&
            state.curatorText.includes(FORGET_CONTENT) &&
            !state.curatorText.includes(CONFLICT_KEY)
          ) {
            return state;
          }
          return null;
        }, "curator queue shows the proposed forget candidate after resolution refresh", 15_000);
        expect(forgetCard.curatorText).toContain("PROPOSED");

        const retractClicked = await page.evaluate<boolean>(`(() => {
          const groups = Array.from(document.querySelectorAll('#curator-groups .group'));
          const group = groups.find((node) => !node.classList.contains('group--conflict') && (node.textContent || '').includes(${JSON.stringify(FORGET_KEY)}));
          if (!group) return false;
          const button = Array.from(group.querySelectorAll('button')).find((node) => (node.textContent || '').trim().toUpperCase() === 'RETRACT');
          if (!button || button.disabled) return false;
          if (button.scrollIntoView) button.scrollIntoView({ block: 'center' });
          button.click();
          return true;
        })()`);
        expect(retractClicked).toBe(true);
        await waitFor(async () => (await snapshot(page!)).dialogOpen, "forget confirm dialog opens", 8000);
        const forgetDialogTitle = await page.evaluate<string>(
          "(() => String(document.getElementById('confirm-title')?.textContent || ''))()",
        );
        expect(forgetDialogTitle).toContain(FORGET_KEY);
        await submitConfirmReason(page, FORGET_REASON);
        await waitFor(async () => {
          const state = await snapshot(page!);
          return (
            state.toastText.includes("RETRACTED · 1 beliefs · tombstone") &&
            !state.curatorText.includes(FORGET_KEY) &&
            state.curatorText.includes("NO PROPOSED, CORROBORATED OR CONTESTED BELIEFS IN THIS SCOPE")
          );
        }, "curator forget reports tombstone and removes claim", 15_000);

        const preRestartHealth = await apiJson(baseUrl, "/health");
        expect(preRestartHealth["status"]).toBe("ok");
        expect(Number(preRestartHealth["tombstoneCount"])).toBeGreaterThanOrEqual(2);
        const preRestartVerify = await apiJson(baseUrl, "/v1/verify", {});
        expect(preRestartVerify["ok"]).not.toBe(false);
        expect(Number(preRestartVerify["tombstoneChecked"])).toBeGreaterThanOrEqual(2);
        const preRestartPending = await apiJson(
          baseUrl,
          `/v1/curator/pending?scope=${encodeURIComponent(SCOPE_A)}`,
        );
        const preRestartPendingIds = (preRestartPending["pending"] as Array<Record<string, any>>).map(
          (entry) => String(entry["id"]),
        );
        expect(preRestartPendingIds).not.toContain(forgotten["beliefId"]);
        expect(preRestartPendingIds).not.toContain(loser["beliefId"]);

        // Tombstone deletion certificate from the real /ui Audit subview.
        await clickSelector(page, "#subtab-audit", "Audit & Sync subview");
        await waitFor(async () => {
          const state = await snapshot(page!);
          return (
            state.activeSubview === "subview-audit" &&
            state.certRecentText.includes("RECENT TOMBSTONES") &&
            state.certRecentText.includes("TOMBSTONE")
          );
        }, "recent tombstone appears in deletion certificate card", 10_000);
        const certClicked = await page.evaluate<boolean>(`(() => {
          const host = document.getElementById('cert-recent');
          if (!host) return false;
          const button = Array.from(host.querySelectorAll('button')).find((node) => (node.textContent || '').trim().toUpperCase() === 'CERTIFICATE');
          if (!button) return false;
          button.click();
          return true;
        })()`);
        expect(certClicked).toBe(true);
        await waitFor(async () => {
          const state = await snapshot(page!);
          return (
            state.certDownloadText.includes("SIGNED CERTIFICATE") &&
            state.certDownloadText.includes("TOMBSTONE ID") &&
            state.certTombstoneInput.startsWith("ts_")
          );
        }, "signed deletion certificate rendered for forgotten tombstone", 12_000);
        const certCard = await readCertificateCard(page);
        expect(certCard.tombstoneId).toMatch(/^ts_[0-9a-f]{24}$/u);
        expect(certCard.certificateId).toMatch(/^dcert_/u);
        expect(certCard.scopeId).toBe(SCOPE_A);
        expect(certCard.reason).toBe(FORGET_REASON);
        expect(certCard.targetId).toBe(forgotten["beliefId"]);

        const verifyCertClicked = await page.evaluate<boolean>(`(() => {
          const host = document.getElementById('cert-download-result');
          if (!host) return false;
          const button = Array.from(host.querySelectorAll('button')).find((node) => (node.textContent || '').trim().toUpperCase() === 'VERIFY THIS CERTIFICATE');
          if (!button) return false;
          button.click();
          return true;
        })()`);
        expect(verifyCertClicked).toBe(true);
        await waitFor(async () => {
          const state = await snapshot(page!);
          return (
            state.certVerifyText.includes("SIGNATURE + PAYLOAD HASH VERIFIED") &&
            state.certVerifyText.includes("PASS") &&
            state.certVerifyInput.trim().length > 0
          );
        }, "deletion certificate offline verify passes in /ui", 12_000);
        const verifyState = await snapshot(page);
        expect(verifyState.certVerifyText).toContain(certCard.tombstoneId);
        expect(verifyState.certVerifyText).toContain("VALIDTRUE");
        const verifiedCert = await readCertificateCard(page);
        expect(verifiedCert.certificate["tombstoneId"]).toBe(certCard.tombstoneId);
        expect(verifiedCert.certificate["certificateId"]).toBe(certCard.certificateId);
        expect(verifiedCert.certificate["reason"]).toBe(FORGET_REASON);

        // Re-run audit chain verify after forget so the live UI reflects tombstones.
        await clickSelector(page, "#verify-btn", "Verify audit chain");
        const postForgetAudit = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.auditHero === "CHAIN VERIFIED" &&
            state.auditChain?.["CHAIN OK"] === "TRUE" &&
            Number(state.auditChain?.["TOMBSTONES CHECKED"] ?? "0") >= 2 &&
            state.auditText.includes("NO HASH-CHAIN OR SIGNATURE FAILURES")
          ) {
            return state;
          }
          return null;
        }, "Audit & Sync verifies chain with persisted tombstones", 15_000);
        expect(postForgetAudit.auditChain?.["TOMBSTONES CHECKED"]).toBe(
          String(preRestartHealth["tombstoneCount"]),
        );
        expectNoPageConsoleErrors(connection, "before daemon restart");

        // -----------------------------------------------------------------
        // 6. Restart the SAME daemon SQLite store and prove persistence.
        // -----------------------------------------------------------------
        await page.send("Page.navigate", { url: "about:blank" });
        await sleep(150);
        const oldDaemon = daemon;
        daemon = null;
        await stopOwnedProcess(oldDaemon.proc, 8000);
        expect(oldDaemon.proc.exitCode).not.toBeNull();

        daemon = await spawnDaemon(repoRoot, home, dataDir);
        expect(daemon.pid).not.toBe(oldDaemon.pid);
        const restartedUrl = daemon.url;

        const postRestartHealth = await apiJson(restartedUrl, "/health");
        expect(postRestartHealth["status"]).toBe("ok");
        expect(Number(postRestartHealth["tombstoneCount"])).toBe(
          Number(preRestartHealth["tombstoneCount"]),
        );
        const postRestartVerify = await apiJson(restartedUrl, "/v1/verify", {});
        expect(postRestartVerify["ok"]).not.toBe(false);
        expect(Number(postRestartVerify["tombstoneChecked"])).toBeGreaterThanOrEqual(2);
        const postRestartConflicts = await apiJson(
          restartedUrl,
          `/v1/conflicts?scope=${encodeURIComponent(SCOPE_A)}&limit=50`,
        );
        expect(postRestartConflicts["totalGroups"]).toBe(0);
        const postRestartPending = await apiJson(
          restartedUrl,
          `/v1/curator/pending?scope=${encodeURIComponent(SCOPE_A)}`,
        );
        const postRestartPendingIds = (
          postRestartPending["pending"] as Array<Record<string, any>>
        ).map((entry) => String(entry["id"]));
        expect(postRestartPendingIds).not.toContain(winner["beliefId"]);
        expect(postRestartPendingIds).not.toContain(loser["beliefId"]);
        expect(postRestartPendingIds).not.toContain(forgotten["beliefId"]);

        const persistedCert = await apiJson(
          restartedUrl,
          `/v1/audit/deletion-certificate/${encodeURIComponent(certCard.tombstoneId)}`,
        );
        const persistedCertBody = persistedCert["certificate"] as Record<string, any>;
        expect(persistedCertBody["tombstoneId"]).toBe(certCard.tombstoneId);
        expect(persistedCertBody["certificateId"]).toMatch(/^dcert_[0-9a-f]{16}$/u);
        expect(persistedCertBody["reason"]).toBe(FORGET_REASON);
        expect(persistedCertBody["targetId"]).toBe(forgotten["beliefId"]);
        expect(persistedCertBody["valueHash"]).toBe(certCard.valueHash);
        expect(persistedCertBody["tombstoneSignature"]).toBe(
          verifiedCert.certificate["tombstoneSignature"],
        );
        expect(persistedCertBody["tombstoneCreatedAt"]).toBe(
          verifiedCert.certificate["tombstoneCreatedAt"],
        );
        const persistedVerify = await apiJson(
          restartedUrl,
          "/v1/audit/deletion-certificate/verify",
          { certificate: persistedCertBody },
        );
        expect(persistedVerify["valid"]).toBe(true);
        expect(persistedVerify["issues"]).toEqual([]);

        // -----------------------------------------------------------------
        // 7. Re-open /ui on the restarted daemon and verify live persistence.
        // -----------------------------------------------------------------
        await page.send("Page.navigate", { url: `${restartedUrl}/ui?locale=en` });
        const reloaded = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.url.startsWith(`${restartedUrl}/ui`) &&
            state.surface &&
            state.readyState === "complete" &&
            state.scopeOptions.includes(SCOPE_A) &&
            state.scopeOptions.includes(SCOPE_B) &&
            state.statusLabel.includes("CONNECTED")
          ) {
            return state;
          }
          return null;
        }, "reloaded /ui after daemon restart", 20_000);
        expect(reloaded.statusState).toBe("online");

        await clickSelector(page, "#tab-advanced", "Advanced tab after restart");
        await waitFor(async () => (await snapshot(page!)).activeView === "view-advanced", "Advanced view active after restart");
        await chooseScope(page, SCOPE_A);
        await clickSelector(page, "#subtab-curator", "Curator & Claims subview after restart");
        const persistedCurator = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.activeSubview === "subview-curator" &&
            state.conflictGroupCount === 0 &&
            state.conflictsText.includes("NO OPEN CONTRADICTIONS") &&
            state.conflictsText.includes(SCOPE_A.toUpperCase()) &&
            state.curatorText.includes("NO PROPOSED, CORROBORATED OR CONTESTED BELIEFS IN THIS SCOPE")
          ) {
            return state;
          }
          return null;
        }, "restarted /ui curator shows resolved conflict and forgotten claim gone", 20_000);
        expect(persistedCurator.conflictsText).not.toContain(CONFLICT_KEY);
        expect(persistedCurator.curatorText).not.toContain(FORGET_KEY);
        expect(persistedCurator.curatorText).not.toContain(CONTENT_FOUR);

        await clickSelector(page, "#subtab-audit", "Audit & Sync subview after restart");
        const persistedAudit = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.activeSubview === "subview-audit" &&
            state.auditHero === "CHAIN VERIFIED" &&
            state.auditChain?.["CHAIN OK"] === "TRUE" &&
            Number(state.auditChain?.["TOMBSTONES CHECKED"] ?? "0") >= 2
          ) {
            return state;
          }
          return null;
        }, "restarted /ui audit verifies chain and tombstones", 20_000);
        expect(persistedAudit.auditChain?.["TOMBSTONES CHECKED"]).toBe(
          String(postRestartHealth["tombstoneCount"]),
        );
        expect(persistedAudit.healthCard?.["STATUS"]).toBe("ok");

        // Persistent tombstone certificate still downloads + offline-verifies in the restarted UI.
        const certInputSet = await page.evaluate<boolean>(`(() => {
          const input = document.getElementById('cert-tombstone-id');
          const button = document.getElementById('cert-download-btn');
          if (!input || !button) return false;
          input.value = ${JSON.stringify(certCard.tombstoneId)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          button.click();
          return true;
        })()`);
        expect(certInputSet).toBe(true);
        const persistedCertCard = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.certDownloadText.includes("SIGNED CERTIFICATE") &&
            state.certTombstoneInput === certCard.tombstoneId &&
            state.certDownloadText.includes(FORGET_REASON) &&
            state.certDownloadText.includes(certCard.tombstoneId)
          ) {
            return readCertificateCard(page!);
          }
          return null;
        }, "persisted deletion certificate downloads after restart", 12_000);
        expect(persistedCertCard.tombstoneId).toBe(certCard.tombstoneId);
        expect(persistedCertCard.certificateId).toMatch(/^dcert_[0-9a-f]{16}$/u);
        expect(persistedCertCard.reason).toBe(FORGET_REASON);
        expect(persistedCertCard.valueHash).toBe(certCard.valueHash);
        expect(persistedCertCard.targetId).toBe(forgotten["beliefId"]);
        const verifyAgain = await page.evaluate<boolean>(`(() => {
          const host = document.getElementById('cert-download-result');
          if (!host) return false;
          const button = Array.from(host.querySelectorAll('button')).find((node) => (node.textContent || '').trim().toUpperCase() === 'VERIFY THIS CERTIFICATE');
          if (!button) return false;
          button.click();
          return true;
        })()`);
        expect(verifyAgain).toBe(true);
        await waitFor(async () => {
          const state = await snapshot(page!);
          return (
            state.certVerifyText.includes("SIGNATURE + PAYLOAD HASH VERIFIED") &&
            state.certVerifyText.includes("PASS")
          );
        }, "persisted deletion certificate offline verify passes after restart", 12_000);

        // Scope isolation still intact after restart.
        await chooseScope(page, SCOPE_B);
        await clickSelector(page, "#tab-documents", "Documents tab after restart");
        const betaAfter = await waitFor(async () => {
          const state = await snapshot(page!);
          if (
            state.activeView === "view-documents" &&
            state.docsText.includes(BETA_DOC_TOKEN) &&
            !state.docsText.includes(ALPHA_DOC_TOKEN)
          ) {
            return state;
          }
          return null;
        }, "scope isolation persists after restart", 15_000);
        expect(betaAfter.docsText).toContain(BETA_DOC_TOKEN);
        expect(betaAfter.docsText).not.toContain(ALPHA_DOC_TOKEN);

        expectNoPageConsoleErrors(connection, "after daemon restart and final /ui verification");
        expect(connection.pageErrors).toEqual([]);
        expect(connection.consoleErrors).toEqual([]);
      } finally {
        try {
          cdp?.close();
        } catch {
          /* already closed */
        }
        await stopOwnedProcess(chromiumProc, 4000);
        await stopOwnedProcess(daemon?.proc ?? null, 6000);
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {
          /* best-effort cleanup */
        }
      }
    },
    180_000,
  );
});
