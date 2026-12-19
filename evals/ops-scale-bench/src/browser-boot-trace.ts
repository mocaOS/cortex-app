/**
 * Real headless Chromium authenticated boot tracer (`cortex/browser-boot-trace@1`).
 *
 * Spawns a local Chromium/Chrome headless binary, speaks the Chrome DevTools
 * Protocol directly over Bun's native WebSocket (zero Playwright/Puppeteer
 * dependency), logs in to `/ui` via the session cookie when an API key is
 * supplied, then reloads the authenticated workspace with the browser cache
 * disabled and optionally emulated network RTT.
 *
 * For each run it captures the real boot waterfall (every API request URL,
 * status, timing and transfer bytes), counts the Wave U idle-boot requests
 * (`/v1/documents`, unbounded `/v1/graph`, `/v1/conflicts`, eager
 * connector/git/webhook reads, idle enrich/reembed/vision status reads), waits
 * for the *visible populated interactive graph DOM* (not just `loadEventFired`)
 * and then clicks the Documents tab to capture that activation's request count
 * and render time.
 *
 * CLI:
 *   bun run evals/ops-scale-bench/src/browser-boot-trace.ts \
 *     --url http://127.0.0.1:PORT --api-key KEY --runs 2 --out path.json
 *
 * The Chromium process is always terminated (process group SIGKILL fallback)
 * and its temporary profile removed in a `finally` block.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const BROWSER_BOOT_TRACE_SCHEMA = "cortex/browser-boot-trace@1";

// ---------------------------------------------------------------------------
// CLI arguments
// ---------------------------------------------------------------------------

export interface BrowserBootTraceArgs {
  url: string;
  apiKey: string;
  runs: number;
  outPath: string;
  rttMs: number;
  timeoutMs: number;
  settleMs: number;
  chromiumPath: string;
  json: boolean;
  help: boolean;
}

const DEFAULT_CHROMIUM_CANDIDATES = [
  "/home/clippy/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome",
  "/home/clippy/.cache/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/snap/bin/chromium",
];

function scanPlaywrightCache(): string[] {
  const roots = [
    join(homedir(), ".cache", "ms-playwright"),
    "/home/clippy/.cache/ms-playwright",
  ];
  const found: string[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    const dirs = entries
      .filter((name) => name.startsWith("chromium-") || name.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
    for (const dir of dirs) {
      const fullChrome = join(root, dir, "chrome-linux64", "chrome");
      if (existsSync(fullChrome)) found.push(fullChrome);
      const headlessShell = join(
        root,
        dir,
        "chrome-headless-shell-linux64",
        "chrome-headless-shell",
      );
      if (existsSync(headlessShell)) found.push(headlessShell);
    }
  }
  return found;
}

export function detectChromium(explicit?: string): string {
  const preferred = [
    explicit,
    process.env["CHROMIUM_PATH"],
    ...DEFAULT_CHROMIUM_CANDIDATES,
    ...scanPlaywrightCache(),
  ].filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  for (const candidate of preferred) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep searching */
    }
  }
  throw new Error(
    "no Chromium/Chrome binary found; pass --chromium <path> or set CHROMIUM_PATH " +
      `(checked: ${preferred.slice(0, 6).join(", ")})`,
  );
}

function usage(): string {
  return [
    "browser-boot-trace — real headless Chromium authenticated /ui boot tracer",
    "",
    "Usage:",
    "  bun run evals/ops-scale-bench/src/browser-boot-trace.ts \\",
    "    --url <daemonUrl> [--api-key <key>] [--runs <n>] [--out <jsonPath>]",
    "",
    "Options:",
    "  --url <url>          Cortex daemon base URL (required)",
    "  --api-key <key>      API key or password used to POST /ui/login (optional on an open daemon)",
    "  --runs <n>           Number of authenticated reload traces (default 1)",
    "  --out <jsonPath>     Write the JSON trace to this file",
    "  --rtt-ms <n>         Optional Network.emulateNetworkConditions latency (default 0)",
    "  --timeout-ms <n>     Per-step readiness timeout in ms (default 30000)",
    "  --settle-ms <n>      Post-graph-ready boot network settle window (default 250)",
    "  --chromium <path>    Explicit Chromium/Chrome binary (default auto-detect / CHROMIUM_PATH)",
    "  --json               Print the machine-readable report to stdout",
    "  --help               Show this help",
  ].join("\n");
}

function positiveInteger(raw: string, flag: string, allowZero = false): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`${flag} expects ${allowZero ? "a non-negative" : "a positive"} integer, got "${raw}"`);
  }
  return value;
}

export function parseBrowserBootTraceArgs(argv: readonly string[]): BrowserBootTraceArgs {
  let url = "";
  let apiKey = "";
  let runs = 1;
  let outPath = "";
  let rttMs = 0;
  let timeoutMs = 30_000;
  let settleMs = 250;
  let chromiumPath = "";
  let json = false;
  let help = false;

  const takeValue = (flag: string, index: number): { value: string; nextIndex: number } => {
    const token = argv[index] as string;
    const eq = token.indexOf("=");
    if (eq > 0) return { value: token.slice(eq + 1), nextIndex: index };
    const next = argv[index + 1];
    if (next === undefined) throw new Error(`${flag} requires a value`);
    return { value: next, nextIndex: index + 1 };
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!token.startsWith("--")) throw new Error(`unexpected argument "${token}"`);
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    switch (flag) {
      case "--url": {
        const { value, nextIndex } = takeValue(flag, index);
        url = value.trim().replace(/\/+$/u, "");
        index = nextIndex;
        break;
      }
      case "--api-key": {
        const { value, nextIndex } = takeValue(flag, index);
        apiKey = value;
        index = nextIndex;
        break;
      }
      case "--runs": {
        const { value, nextIndex } = takeValue(flag, index);
        runs = positiveInteger(value, flag);
        index = nextIndex;
        break;
      }
      case "--out": {
        const { value, nextIndex } = takeValue(flag, index);
        outPath = value;
        index = nextIndex;
        break;
      }
      case "--rtt-ms": {
        const { value, nextIndex } = takeValue(flag, index);
        rttMs = positiveInteger(value, flag, true);
        index = nextIndex;
        break;
      }
      case "--timeout-ms": {
        const { value, nextIndex } = takeValue(flag, index);
        timeoutMs = positiveInteger(value, flag);
        index = nextIndex;
        break;
      }
      case "--settle-ms": {
        const { value, nextIndex } = takeValue(flag, index);
        settleMs = positiveInteger(value, flag, true);
        index = nextIndex;
        break;
      }
      case "--chromium": {
        const { value, nextIndex } = takeValue(flag, index);
        chromiumPath = value;
        index = nextIndex;
        break;
      }
      case "--json":
        json = true;
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      default:
        throw new Error(`unknown option "${token}"`);
    }
  }

  if (!help && !url) throw new Error("--url is required");
  if (!help) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`--url is not a valid URL: "${url}"`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`--url must use http(s): "${url}"`);
    }
  }
  return {
    url,
    apiKey,
    runs,
    outPath,
    rttMs,
    timeoutMs,
    settleMs,
    chromiumPath,
    json,
    help,
  };
}

// ---------------------------------------------------------------------------
// Trace shapes
// ---------------------------------------------------------------------------

export interface TraceRequest {
  url: string;
  path: string;
  query: string;
  method: string;
  status: number | null;
  startMs: number;
  durationMs: number | null;
  transferBytes: number | null;
  error?: string;
}

export interface BootCounts {
  totalApiRequests: number;
  documentsRequests: number;
  documentsLimit1Requests: number;
  graphCoreRequests: number;
  unboundedGraphRequests: number;
  conflictsRequests: number;
  enrichStatusRequests: number;
  reembedStatusRequests: number;
  visionStatusRequests: number;
  eagerConnectorOrWebhookRequests: number;
}

export interface DocumentsActivationTrace {
  clicked: boolean;
  renderMs: number;
  requests: TraceRequest[];
  documentsRequests: number;
  limit30Requests: number;
  limit1Requests: number;
  state: {
    countText: string;
    coverageState: string;
    coverageTitle: string;
    tableRows: number;
    hasTable: boolean;
    hasEmpty: boolean;
  };
}

export interface BootRunTrace {
  run: number;
  authenticated: boolean;
  cacheDisabled: boolean;
  rttMs: number;
  navigationUrl: string;
  loadEventMs: number | null;
  firstInteractiveGraphMs: number;
  bootSettledMs: number;
  graph: {
    ready: boolean;
    documents: string;
    entities: string;
    relations: string;
    hint: string;
    activeView: boolean;
    emptyCtaVisible: boolean;
  };
  bootCounts: BootCounts;
  requests: TraceRequest[];
  bootRequests: TraceRequest[];
  documentsActivation: DocumentsActivationTrace;
  errors: string[];
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

function summarize(values: number[]): { p50: number | null; p95: number | null; max: number | null } {
  return {
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: values.length > 0 ? Math.max(...values) : null,
  };
}

export interface BrowserBootTraceReport {
  schema: typeof BROWSER_BOOT_TRACE_SCHEMA;
  generatedAt: string;
  target: {
    url: string;
    runs: number;
    rttMs: number;
    cacheDisabled: boolean;
    chromium: string;
    bun: string;
    platform: string;
  };
  runs: BootRunTrace[];
  summary: {
    firstInteractiveGraphMs: ReturnType<typeof summarize>;
    documentsActivationRenderMs: ReturnType<typeof summarize>;
    boot: {
      documentsRequests: number[];
      unboundedGraphRequests: number[];
      conflictsRequests: number[];
      eagerConnectorOrWebhookRequests: number[];
      idleStatusRequests: number[];
    };
    documentsActivation: {
      documentsRequests: number[];
      limit1Requests: number[];
    };
  };
}

// ---------------------------------------------------------------------------
// Small async helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  makeError: () => Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(makeError()), Math.max(1, ms));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), Math.max(1, ms));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// CDP client over Bun's native WebSocket
// ---------------------------------------------------------------------------

type CdpHandler = (params: Record<string, unknown>, sessionId?: string) => void;

class CdpConnection {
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

  static async connect(url: string, timeoutMs = 10_000): Promise<CdpConnection> {
    const connection = new CdpConnection(url);
    await withTimeout(connection.open(), timeoutMs, () => new Error(`CDP socket did not open: ${url}`));
    return connection;
  }

  private open(): Promise<void> {
    return new Promise((resolve, reject) => {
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
      this.ws.addEventListener("message", (event: { data: unknown }) => this.handleMessage(event.data));
    });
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
        const detail = error["data"] !== undefined ? ` (${String(error["data"])})` : "";
        pending.reject(new Error(`${String(error["message"] ?? "CDP command failed")}${detail}`));
      } else {
        pending.resolve(message["result"] ?? {});
      }
      return;
    }
    const method = message["method"];
    if (typeof method !== "string") return;
    const list = this.handlers.get(method);
    if (!list || list.length === 0) return;
    const params =
      message["params"] && typeof message["params"] === "object"
        ? (message["params"] as Record<string, unknown>)
        : {};
    const sessionId = typeof message["sessionId"] === "string" ? message["sessionId"] : undefined;
    for (const handler of list) {
      try {
        handler(params, sessionId);
      } catch {
        /* a trace handler must never crash the connection */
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
    if (this.closed) return Promise.reject(new Error("CDP connection is closed"));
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

// ---------------------------------------------------------------------------
// Chromium spawn + devtools endpoint discovery
// ---------------------------------------------------------------------------

interface SpawnedChromium {
  pid: number;
  stderr: ReadableStream<Uint8Array> | null;
  exited: Promise<number>;
  kill(signal?: number | string): void;
}

function spawnChromium(chromiumPath: string, profileDir: string): SpawnedChromium {
  const isHeadlessShell = basename(chromiumPath).includes("headless-shell");
  const args = [
    ...(isHeadlessShell ? [] : ["--headless=new"]),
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
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--metrics-recording-only",
    "--mute-audio",
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    `--user-data-dir=${profileDir}`,
    "--window-size=1280,800",
    "about:blank",
  ];
  const proc = Bun.spawn({
    cmd: [chromiumPath, ...args],
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
    detached: true,
    env: { ...process.env },
  });
  return proc as unknown as SpawnedChromium;
}

async function waitForDevtoolsEndpoint(proc: SpawnedChromium, timeoutMs: number): Promise<string> {
  const stderr = proc.stderr;
  if (!stderr) throw new Error("Chromium stderr pipe is unavailable");
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let found = false;
  const endpoint = new Promise<string>((resolve, reject) => {
    void (async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            if (!found) reject(new Error(`Chromium exited before announcing DevTools: ${tail.slice(-1200)}`));
            return;
          }
          const text = decoder.decode(chunk.value, { stream: true });
          tail = (tail + text).slice(-6000);
          if (!found) {
            const match = /DevTools listening on (wss?:\/\/[^\s]+)/u.exec(tail);
            if (match && match[1]) {
              found = true;
              resolve(match[1]);
            }
          }
        }
      } catch (error) {
        if (!found) reject(error instanceof Error ? error : new Error(String(error)));
      }
    })();
  });
  void proc.exited.then(() => {
    if (!found) {
      // Let the stderr drain flush before the timeout path reports it.
      setTimeout(() => {
        if (!found) {
          /* the reader loop rejects on done */
        }
      }, 50);
    }
  });
  return withTimeout(endpoint, timeoutMs, () => {
    throw new Error(
      `Chromium did not announce a DevTools endpoint within ${timeoutMs} ms${tail ? ` (stderr: ${tail.slice(-1200)})` : ""}`,
    );
  });
}

// ---------------------------------------------------------------------------
// Page evaluation + DOM readiness probes
// ---------------------------------------------------------------------------

interface PageSession {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
}

async function evaluatePage<T>(
  page: PageSession,
  expression: string,
  awaitPromise = false,
): Promise<T> {
  const response = await page.send<{
    result?: { value?: unknown; description?: string };
    exceptionDetails?: {
      text?: string;
      exception?: { description?: string };
    };
  }>("Runtime.evaluate", {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
  });
  if (response.exceptionDetails) {
    const detail =
      response.exceptionDetails.exception?.description ??
      response.exceptionDetails.text ??
      "unknown exception";
    throw new Error(`Runtime.evaluate failed: ${detail}`);
  }
  return response.result?.value as T;
}

interface GraphReadyInfo {
  ready: boolean;
  documents: string;
  entities: string;
  relations: string;
  hint: string;
  activeView: boolean;
  emptyCtaVisible: boolean;
  hasGraphTab: boolean;
  hasSignIn: boolean;
}

const GRAPH_READY_EXPRESSION = `(() => {
  const text = (id) => { const node = document.getElementById(id); return node ? String(node.textContent || '') : ''; };
  const statValue = (id) => { const node = document.getElementById(id); return node ? String(node.textContent || '').trim() : ''; };
  const documents = statValue('stat-documents');
  const entities = statValue('stat-entities');
  const relations = statValue('stat-relations');
  const hint = text('graph-hint');
  const view = document.getElementById('view-graph');
  const activeView = !!view && !view.hasAttribute('hidden');
  const cta = document.getElementById('graph-empty-cta');
  const emptyCtaVisible = !!cta && !cta.hasAttribute('hidden');
  const hasGraphTab = !!document.getElementById('tab-graph');
  const hasSignIn = !!document.getElementById('signin-password');
  const populated = documents !== '' && documents !== '—' && entities !== '' && entities !== '—' && relations !== '' && relations !== '—';
  const notLoading = !/loading/iu.test(hint);
  const entityNumber = Number(entities.replace(/[^0-9]/gu, ''));
  const graphVisible = entityNumber === 0 ? emptyCtaVisible || /no (connected )?entities|empty/iu.test(hint) : /entities/iu.test(hint);
  return {
    ready: hasGraphTab && activeView && populated && notLoading && graphVisible,
    documents,
    entities,
    relations,
    hint,
    activeView,
    emptyCtaVisible,
    hasGraphTab,
    hasSignIn,
  };
})()`;

interface DocsReadyInfo {
  ready: boolean;
  active: boolean;
  loading: boolean;
  hasTable: boolean;
  hasEmpty: boolean;
  countText: string;
  coverageState: string;
  coverageTitle: string;
  tableRows: number;
}

const DOCS_READY_EXPRESSION = `(() => {
  const host = document.getElementById('docs-table-host');
  const view = document.getElementById('view-documents');
  const text = (id) => { const node = document.getElementById(id); return node ? String(node.textContent || '') : ''; };
  const active = !!view && !view.hasAttribute('hidden');
  const loading = !!host && !!host.querySelector('.loading');
  const hasTable = !!host && !!host.querySelector('table');
  const hasEmpty = !!host && !!host.querySelector('.empty');
  const hostText = host ? String(host.textContent || '') : '';
  const hasContent = hasTable || hasEmpty || /no documents yet/iu.test(hostText);
  const tableRows = host ? host.querySelectorAll('table tr').length : 0;
  return {
    ready: active && hasContent && !loading,
    active,
    loading,
    hasTable,
    hasEmpty,
    countText: text('docs-count'),
    coverageState: (document.getElementById('docs-coverage-banner') && document.getElementById('docs-coverage-banner').getAttribute('data-state')) || '',
    coverageTitle: text('docs-coverage-title'),
    tableRows,
  };
})()`;

async function waitUntil<T>(
  page: PageSession,
  expression: string,
  timeoutMs: number,
  predicate: (value: T) => boolean,
  label: string,
): Promise<T> {
  const started = Date.now();
  let last: unknown = null;
  while (Date.now() - started <= timeoutMs) {
    try {
      const value = await evaluatePage<T>(page, expression);
      last = value;
      if (predicate(value)) return value;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(15);
  }
  throw new Error(
    `timed out after ${timeoutMs} ms waiting for ${label}; last observation: ${JSON.stringify(last)}`,
  );
}

async function waitForDocumentReady(page: PageSession, timeoutMs: number): Promise<void> {
  await waitUntil<{ ready: boolean; readyState: string }>(
    page,
    `(() => ({ ready: document.readyState === 'interactive' || document.readyState === 'complete', readyState: String(document.readyState || '') }))()`,
    timeoutMs,
    (value) => Boolean(value.ready),
    "document readyState",
  );
}

// ---------------------------------------------------------------------------
// Network capture
// ---------------------------------------------------------------------------

interface RawRequestRecord {
  requestId: string;
  url: string;
  method: string;
  path: string;
  query: string;
  status: number | null;
  startedAt: number;
  startMs: number;
  finishedAt: number | null;
  durationMs: number | null;
  transferBytes: number | null;
  error?: string;
}

interface CaptureState {
  runStartAt: number;
  requests: RawRequestRecord[];
  byId: Map<string, RawRequestRecord>;
  errors: string[];
  loadEventMs: number | null;
  runStartEpoch: number;
}

function isApiPath(path: string): boolean {
  return (
    path.startsWith("/v1/") ||
    path === "/health" ||
    path === "/ui" ||
    path.startsWith("/ui/") ||
    path === "/ui/logout" ||
    path === "/ui/login"
  );
}

function serializeRequest(record: RawRequestRecord, snapshotAt: number): TraceRequest {
  const finishedDuration =
    record.durationMs !== null ? record.durationMs : Math.max(0, snapshotAt - record.startedAt);
  return {
    url: record.url,
    path: record.path,
    query: record.query,
    method: record.method,
    status: record.status,
    startMs: Math.round(record.startMs * 10) / 10,
    durationMs: record.finishedAt !== null || record.status !== null || record.error
      ? Math.round(finishedDuration * 10) / 10
      : null,
    transferBytes: record.transferBytes,
    ...(record.error ? { error: record.error } : {}),
  };
}

function requestPath(url: string): { path: string; query: string; href: string } {
  try {
    const parsed = new URL(url);
    return { path: parsed.pathname, query: parsed.search, href: parsed.toString() };
  } catch {
    return { path: url, query: "", href: url };
  }
}

function requestParam(record: RawRequestRecord, name: string): string | null {
  try {
    return new URL(record.url).searchParams.get(name);
  } catch {
    return null;
  }
}

function isUnboundedGraphRequest(record: RawRequestRecord): boolean {
  return (
    record.path === "/v1/graph" &&
    requestParam(record, "mode") === null &&
    requestParam(record, "limit") === null
  );
}

function isEagerConnectorOrWebhookRequest(record: RawRequestRecord): boolean {
  const path = record.path;
  if (path.startsWith("/v1/sources/git")) return true;
  if (path === "/v1/connectors" || path.startsWith("/v1/connectors/")) return true;
  if (path.startsWith("/v1/sources/connectors")) return true;
  if (path.startsWith("/v1/webhooks")) return true;
  return false;
}

function countBoot(records: RawRequestRecord[], snapshotAt: number): BootCounts {
  const boot = records.filter((record) => record.startedAt <= snapshotAt && isApiPath(record.path));
  const countPath = (path: string): number => boot.filter((record) => record.path === path).length;
  const documents = boot.filter((record) => record.path === "/v1/documents");
  return {
    totalApiRequests: boot.length,
    documentsRequests: documents.length,
    documentsLimit1Requests: documents.filter((record) => requestParam(record, "limit") === "1").length,
    graphCoreRequests: countPath("/v1/graph/core"),
    unboundedGraphRequests: boot.filter(isUnboundedGraphRequest).length,
    conflictsRequests: countPath("/v1/conflicts"),
    enrichStatusRequests: countPath("/v1/enrich/status"),
    reembedStatusRequests: countPath("/v1/reembed/status"),
    visionStatusRequests: countPath("/v1/vision/status"),
    eagerConnectorOrWebhookRequests: boot.filter(isEagerConnectorOrWebhookRequest).length,
  };
}

// ---------------------------------------------------------------------------
// Browser lifecycle
// ---------------------------------------------------------------------------

async function authenticate(
  page: PageSession,
  baseUrl: string,
  apiKey: string,
  timeoutMs: number,
  cacheDisabled: boolean,
): Promise<boolean> {
  await page.send("Page.navigate", { url: `${baseUrl}/ui` });
  await waitForDocumentReady(page, timeoutMs);
  const initial = await waitUntil<{ hasGraphTab: boolean; hasSignIn: boolean }>(
    page,
    `(() => ({ hasGraphTab: !!document.getElementById('tab-graph'), hasSignIn: !!document.getElementById('signin-password') }))()`,
    timeoutMs,
    (value) => value.hasGraphTab || value.hasSignIn,
    "/ui workspace or sign-in document",
  );
  if (initial.hasGraphTab) return true; // open daemon: no session needed
  if (!apiKey) {
    throw new Error(
      "daemon requires authentication (sign-in document served) but no --api-key was provided",
    );
  }
  const loginResult = await evaluatePage<{
    status: number;
    ok: boolean;
    text: string;
    data?: { success?: boolean; mode?: string; error?: string };
  }>(
    page,
    `(async () => {
      const response = await fetch('/ui/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ apiKey: ${JSON.stringify(apiKey)} }),
        credentials: 'same-origin'
      });
      const text = await response.text();
      let data = null;
      try { data = JSON.parse(text); } catch (error) { data = null; }
      return { status: response.status, ok: response.ok, text, data };
    })()`,
    true,
  );
  if (!loginResult.ok) {
    throw new Error(
      `POST /ui/login failed with HTTP ${loginResult.status}: ${loginResult.data?.error ?? loginResult.text.slice(0, 200)}`,
    );
  }
  // Reload with the new HttpOnly session cookie and verify the workspace.
  if (cacheDisabled) await page.send("Network.setCacheDisabled", { cacheDisabled: true });
  await page.send("Page.navigate", { url: `${baseUrl}/ui` });
  await waitForDocumentReady(page, timeoutMs);
  const afterLogin = await waitUntil<{ hasGraphTab: boolean; hasSignIn: boolean }>(
    page,
    `(() => ({ hasGraphTab: !!document.getElementById('tab-graph'), hasSignIn: !!document.getElementById('signin-password') }))()`,
    timeoutMs,
    (value) => value.hasGraphTab || value.hasSignIn,
    "authenticated /ui workspace",
  );
  if (!afterLogin.hasGraphTab) {
    throw new Error("authentication succeeded but /ui still served the sign-in document");
  }
  return true;
}

async function runBrowserBootTrace(args: BrowserBootTraceArgs): Promise<BrowserBootTraceReport> {
  const chromiumPath = detectChromium(args.chromiumPath || undefined);
  const baseTmp = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
  const profileDir = mkdtempSync(join(baseTmp, "cortex-browser-boot-trace-"));
  const baseUrl = args.url.replace(/\/+$/u, "");

  let proc: SpawnedChromium | null = null;
  let connection: CdpConnection | null = null;
  try {
    proc = spawnChromium(chromiumPath, profileDir);
    const devtoolsUrl = await waitForDevtoolsEndpoint(proc, Math.min(args.timeoutMs, 20_000));
    connection = await CdpConnection.connect(devtoolsUrl, 10_000);

    const created = await connection.send<{ targetId?: string }>("Target.createTarget", {
      url: "about:blank",
    });
    if (!created.targetId) throw new Error("Target.createTarget returned no targetId");
    const attached = await connection.send<{ sessionId?: string }>("Target.attachToTarget", {
      targetId: created.targetId,
      flatten: true,
    });
    if (!attached.sessionId) throw new Error("Target.attachToTarget returned no sessionId");
    const sessionId = attached.sessionId;
    const page: PageSession = {
      send: <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) =>
        connection!.send<T>(method, params, sessionId),
    };

    let capture: CaptureState | null = null;
    connection.on("Network.requestWillBeSent", (params) => {
      if (!capture) return;
      const request = (params["request"] ?? {}) as Record<string, unknown>;
      const requestId = String(params["requestId"] ?? "");
      if (!requestId) return;
      const rawUrl = String(request["url"] ?? "");
      const { path, query, href } = requestPath(rawUrl);
      const now = Date.now();
      const record: RawRequestRecord = {
        requestId,
        url: href,
        method: String(request["method"] ?? "GET").toUpperCase(),
        path,
        query,
        status: null,
        startedAt: now,
        startMs: now - capture.runStartAt,
        finishedAt: null,
        durationMs: null,
        transferBytes: null,
      };
      capture.requests.push(record);
      capture.byId.set(requestId, record);
    });
    connection.on("Network.responseReceived", (params) => {
      if (!capture) return;
      const requestId = String(params["requestId"] ?? "");
      const record = capture.byId.get(requestId);
      if (!record) return;
      const response = (params["response"] ?? {}) as Record<string, unknown>;
      const status = Number(response["status"]);
      if (Number.isFinite(status)) record.status = status;
      const encoded = Number(response["encodedDataLength"]);
      if (Number.isFinite(encoded) && encoded > 0) record.transferBytes = encoded;
    });
    connection.on("Network.loadingFinished", (params) => {
      if (!capture) return;
      const requestId = String(params["requestId"] ?? "");
      const record = capture.byId.get(requestId);
      if (!record) return;
      const now = Date.now();
      record.finishedAt = now;
      record.durationMs = Math.max(0, now - record.startedAt);
      const encoded = Number(params["encodedDataLength"]);
      if (Number.isFinite(encoded) && encoded >= 0) record.transferBytes = encoded;
    });
    connection.on("Network.loadingFailed", (params) => {
      if (!capture) return;
      const requestId = String(params["requestId"] ?? "");
      const record = capture.byId.get(requestId);
      if (!record) return;
      const now = Date.now();
      record.finishedAt = now;
      record.durationMs = Math.max(0, now - record.startedAt);
      record.error = String(params["errorText"] ?? "loadingFailed");
    });
    connection.on("Page.loadEventFired", () => {
      if (!capture) return;
      capture.loadEventMs = Date.now() - capture.runStartAt;
    });
    connection.on("Runtime.exceptionThrown", (params) => {
      if (!capture) return;
      const details = (params["exceptionDetails"] ?? {}) as Record<string, unknown>;
      const exception = (details["exception"] ?? {}) as Record<string, unknown>;
      const text = String(exception["description"] ?? details["text"] ?? "runtime exception");
      capture.errors.push(text);
    });
    connection.on("Runtime.consoleAPICalled", (params) => {
      if (!capture) return;
      if (String(params["type"] ?? "") !== "error") return;
      const args = Array.isArray(params["args"]) ? (params["args"] as Array<Record<string, unknown>>) : [];
      const text = args
        .map((entry) => String(entry["value"] ?? entry["description"] ?? ""))
        .filter((entry) => entry.length > 0)
        .join(" ");
      if (text) capture.errors.push(`console.error: ${text}`);
    });

    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable", {
      maxTotalBufferSize: 100_000_000,
      maxResourceBufferSize: 20_000_000,
      maxPostDataSize: 1_000_000,
    });
    await page.send("Network.setCacheDisabled", { cacheDisabled: true });
    if (args.rttMs > 0) {
      await page.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: args.rttMs,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    }

    const authenticated = await authenticate(page, baseUrl, args.apiKey, args.timeoutMs, true);

    // Warm-up reload: flush the authentication navigation's boot requests so
    // the measured runs start from a clean event stream and an empty cache.
    capture = null;
    await page.send("Network.clearBrowserCache");
    await page.send("Page.reload", { ignoreCache: true });
    await waitUntil<GraphReadyInfo>(
      page,
      GRAPH_READY_EXPRESSION,
      args.timeoutMs,
      (value) => Boolean(value.ready),
      "warm-up populated interactive graph DOM",
    );
    if (args.settleMs > 0) await sleep(args.settleMs);

    const runTraces: BootRunTrace[] = [];
    for (let runIndex = 1; runIndex <= args.runs; runIndex += 1) {
      const runStartEpoch = Date.now();
      capture = {
        runStartAt: runStartEpoch,
        requests: [],
        byId: new Map(),
        errors: [],
        loadEventMs: null,
        runStartEpoch,
      };
      const activeCapture = capture;
      await page.send("Network.clearBrowserCache");
      await page.send("Page.reload", { ignoreCache: true });

      const graphInfo = await waitUntil<GraphReadyInfo>(
        page,
        GRAPH_READY_EXPRESSION,
        args.timeoutMs,
        (value) => Boolean(value.ready),
        `run ${runIndex}: populated interactive graph DOM`,
      );
      const firstInteractiveGraphMs = Date.now() - runStartEpoch;

      if (args.settleMs > 0) await sleep(args.settleMs);
      const bootSettledMs = Date.now() - runStartEpoch;
      const bootSnapshotAt = Date.now();
      const bootCounts = countBoot(activeCapture.requests, bootSnapshotAt);
      const bootRequests = activeCapture.requests
        .filter((record) => record.startedAt <= bootSnapshotAt && isApiPath(record.path))
        .map((record) => serializeRequest(record, bootSnapshotAt));

      // Click the Documents tab and capture its activation.
      const clickEpoch = Date.now();
      const clickInfo = await evaluatePage<{ clicked: boolean }>(
        page,
        `(() => {
          const tab = document.getElementById('tab-documents');
          if (!tab) return { clicked: false };
          tab.click();
          return { clicked: true };
        })()`,
      );
      const docsReady = await (async (): Promise<{ dom: DocsReadyInfo; renderMs: number }> => {
        const started = Date.now();
        let lastDom: unknown = null;
        while (Date.now() - started <= args.timeoutMs) {
          try {
            const dom = await evaluatePage<DocsReadyInfo>(page, DOCS_READY_EXPRESSION);
            lastDom = dom;
            const docsFinishedAfterClick = activeCapture.requests.some(
              (record) =>
                record.path === "/v1/documents" &&
                record.startedAt >= clickEpoch &&
                record.finishedAt !== null,
            );
            if (dom.ready && (docsFinishedAfterClick || Date.now() - clickEpoch > 500)) {
              return { dom, renderMs: Date.now() - clickEpoch };
            }
          } catch (error) {
            lastDom = error instanceof Error ? error.message : String(error);
          }
          await sleep(15);
        }
        throw new Error(
          `run ${runIndex}: timed out waiting for Documents tab render; last=${JSON.stringify(lastDom)}`,
        );
      })();
      if (args.settleMs > 0) await sleep(Math.min(args.settleMs, 250));
      const activationSnapshotAt = Date.now();
      const docsActivationRequests = activeCapture.requests.filter(
        (record) => record.startedAt >= clickEpoch && isApiPath(record.path),
      );
      const docsRequestsAfterClick = docsActivationRequests.filter(
        (record) => record.path === "/v1/documents",
      );
      const documentsActivation: DocumentsActivationTrace = {
        clicked: clickInfo.clicked,
        renderMs: docsReady.renderMs,
        requests: docsActivationRequests.map((record) =>
          serializeRequest(record, activationSnapshotAt),
        ),
        documentsRequests: docsRequestsAfterClick.length,
        limit30Requests: docsRequestsAfterClick.filter(
          (record) => requestParam(record, "limit") === "30",
        ).length,
        limit1Requests: docsRequestsAfterClick.filter(
          (record) => requestParam(record, "limit") === "1",
        ).length,
        state: {
          countText: docsReady.dom.countText,
          coverageState: docsReady.dom.coverageState,
          coverageTitle: docsReady.dom.coverageTitle,
          tableRows: docsReady.dom.tableRows,
          hasTable: docsReady.dom.hasTable,
          hasEmpty: docsReady.dom.hasEmpty,
        },
      };

      const snapshotAt = Date.now();
      const apiRequests = activeCapture.requests
        .filter((record) => isApiPath(record.path))
        .map((record) => serializeRequest(record, snapshotAt));

      runTraces.push({
        run: runIndex,
        authenticated,
        cacheDisabled: true,
        rttMs: args.rttMs,
        navigationUrl: `${baseUrl}/ui`,
        loadEventMs: activeCapture.loadEventMs,
        firstInteractiveGraphMs,
        bootSettledMs,
        graph: {
          ready: graphInfo.ready,
          documents: graphInfo.documents,
          entities: graphInfo.entities,
          relations: graphInfo.relations,
          hint: graphInfo.hint,
          activeView: graphInfo.activeView,
          emptyCtaVisible: graphInfo.emptyCtaVisible,
        },
        bootCounts,
        requests: apiRequests,
        bootRequests,
        documentsActivation,
        errors: activeCapture.errors,
      });
    }

    const report: BrowserBootTraceReport = {
      schema: BROWSER_BOOT_TRACE_SCHEMA,
      generatedAt: new Date().toISOString(),
      target: {
        url: baseUrl,
        runs: args.runs,
        rttMs: args.rttMs,
        cacheDisabled: true,
        chromium: chromiumPath,
        bun: `bun ${Bun.version}`,
        platform: `${process.platform}-${process.arch}`,
      },
      runs: runTraces,
      summary: {
        firstInteractiveGraphMs: summarize(runTraces.map((run) => run.firstInteractiveGraphMs)),
        documentsActivationRenderMs: summarize(
          runTraces.map((run) => run.documentsActivation.renderMs),
        ),
        boot: {
          documentsRequests: runTraces.map((run) => run.bootCounts.documentsRequests),
          unboundedGraphRequests: runTraces.map((run) => run.bootCounts.unboundedGraphRequests),
          conflictsRequests: runTraces.map((run) => run.bootCounts.conflictsRequests),
          eagerConnectorOrWebhookRequests: runTraces.map(
            (run) => run.bootCounts.eagerConnectorOrWebhookRequests,
          ),
          idleStatusRequests: runTraces.map(
            (run) =>
              run.bootCounts.enrichStatusRequests +
              run.bootCounts.reembedStatusRequests +
              run.bootCounts.visionStatusRequests,
          ),
        },
        documentsActivation: {
          documentsRequests: runTraces.map((run) => run.documentsActivation.documentsRequests),
          limit1Requests: runTraces.map((run) => run.documentsActivation.limit1Requests),
        },
      },
    };
    return report;
  } finally {
    await cleanupBrowser(connection, proc, profileDir);
  }
}

async function cleanupBrowser(
  connection: CdpConnection | null,
  proc: SpawnedChromium | null,
  profileDir: string,
): Promise<void> {
  if (connection) {
    try {
      await withTimeout(connection.send("Browser.close"), 1_500, () => new Error("close timeout"));
    } catch {
      /* process kill below is authoritative */
    }
  }
  if (proc) {
    const exited = await settleWithin(
      proc.exited.then(() => true),
      2_500,
      false,
    );
    if (!exited) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        /* group already gone */
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already dead */
      }
      await settleWithin(
        proc.exited.then(() => true),
        2_000,
        false,
      );
    } else {
      // Reap any lingering renderer/helper in the detached session group.
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        /* group already gone */
      }
    }
  }
  try {
    connection?.close();
  } catch {
    /* already closed */
  }
  if (profileDir) {
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface BrowserBootTraceCliResult {
  exitCode: number;
  report?: BrowserBootTraceReport;
  stdout: string;
  stderr: string;
}

export async function runBrowserBootTraceCli(
  argv: readonly string[],
  io: { stdout: (text: string) => void; stderr: (text: string) => void } = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<BrowserBootTraceCliResult> {
  let stdout = "";
  let stderr = "";
  const out = (text: string): void => {
    stdout += text;
    io.stdout(text);
  };
  const err = (text: string): void => {
    stderr += text;
    io.stderr(text);
  };
  try {
    const args = parseBrowserBootTraceArgs(argv);
    if (args.help) {
      out(`${usage()}\n`);
      return { exitCode: 0, stdout, stderr };
    }
    const report = await runBrowserBootTrace(args);
    if (args.outPath) {
      const fullPath = resolve(args.outPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, `${JSON.stringify(report, null, 2)}\n`);
    }
    if (args.json) {
      out(`${JSON.stringify(report)}\n`);
    } else {
      out(
        `browser-boot-trace: ${report.runs.length} authenticated run(s) against ${report.target.url} (rtt=${report.target.rttMs}ms)\n`,
      );
      for (const run of report.runs) {
        out(
          `  run ${run.run}: firstInteractiveGraph=${run.firstInteractiveGraphMs}ms` +
            ` bootDocs=${run.bootCounts.documentsRequests}` +
            ` bootDocsLimit1=${run.bootCounts.documentsLimit1Requests}` +
            ` unboundedGraph=${run.bootCounts.unboundedGraphRequests}` +
            ` conflicts=${run.bootCounts.conflictsRequests}` +
            ` eagerConnectorOrWebhook=${run.bootCounts.eagerConnectorOrWebhookRequests}` +
            ` idleStatus=${run.bootCounts.enrichStatusRequests + run.bootCounts.reembedStatusRequests + run.bootCounts.visionStatusRequests}` +
            ` docsClick=${run.documentsActivation.renderMs}ms` +
            ` docsReqs=${run.documentsActivation.documentsRequests}` +
            ` docsLimit1=${run.documentsActivation.limit1Requests}\n`,
        );
      }
      out(
        `  summary: graph p50=${report.summary.firstInteractiveGraphMs.p50}ms p95=${report.summary.firstInteractiveGraphMs.p95}ms max=${report.summary.firstInteractiveGraphMs.max}ms` +
          ` · docs activation p50=${report.summary.documentsActivationRenderMs.p50}ms p95=${report.summary.documentsActivationRenderMs.p95}ms\n`,
      );
      if (args.outPath) out(`  wrote ${resolve(args.outPath)}\n`);
    }
    return { exitCode: 0, report, stdout, stderr };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    err(`browser-boot-trace: ${message}\n`);
    return { exitCode: 1, stdout, stderr };
  }
}

if (import.meta.main) {
  const result = await runBrowserBootTraceCli(process.argv.slice(2));
  process.exitCode = result.exitCode;
}
