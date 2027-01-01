/**
 * p107-31 — headless Chromium CDP negative/failure controls for focus recovery
 * after the selected review item is removed or resolved on the backend.
 *
 * The suite serves the real mounted `/ui/review` router over HTTP, drives a
 * real headless Chromium through the DevTools Protocol, and reads the runtime
 * `document.activeElement` after a live refresh. DOM-string checks alone are
 * explicitly shown to be insufficient for UI qualification.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

import { createInspectorHandler } from "../src/index.ts";
import {
  createMountedAccessibleReviewRouter,
  type MountedReviewSnapshot,
} from "../src/p75-mounted-review.ts";

const SCOPE = "scope:p107-31";
const OBSOLETE_QUOTE = "OBSOLETE-p107-31-QUOTE route 7 cold lane must clear";
const OBSOLETE_LABEL = "Obsolete route evidence p107-31";
const RETAINED_QUOTE = "RETAINED-p107-31-QUOTE route 9 warm lane stays";

function snapshotWith(items: readonly Record<string, unknown>[], selectedId = "item-x"): MountedReviewSnapshot {
  return {
    scopeId: SCOPE,
    scope: SCOPE,
    grant: "granted",
    grantState: "granted",
    authorized: true,
    items: items.map((item) => ({ ...item })),
    selectedId,
  };
}

function itemX(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "item-x",
    evidenceId: "item-x",
    kind: "evidence",
    label: OBSOLETE_LABEL,
    quote: OBSOLETE_QUOTE,
    sourceQuote: OBSOLETE_QUOTE,
    revision: "rev-1",
    changeReason: "Initial route review",
    affectedSection: "routes",
    jobState: "queued",
    selected: true,
    ...overrides,
  };
}

function itemY(): Record<string, unknown> {
  return {
    id: "item-y",
    evidenceId: "item-y",
    kind: "evidence",
    label: "Retained route evidence p107-31",
    quote: RETAINED_QUOTE,
    sourceQuote: RETAINED_QUOTE,
    revision: "rev-2",
    changeReason: "Retained route review",
    affectedSection: "routes",
    jobState: "ready",
  };
}

function makeRouter(snapshot: MountedReviewSnapshot) {
  return createMountedAccessibleReviewRouter({
    scopeId: SCOPE,
    subjectLabel: "Dispatch review p107-31",
    captureConsent: true,
    modelEgressConsent: true,
    snapshot,
  });
}

// ---------------------------------------------------------------------------
// Chromium + CDP (zero external dependency, Bun native WebSocket)
// ---------------------------------------------------------------------------

function findChromium(): string {
  const roots = [
    ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? [process.env.PLAYWRIGHT_BROWSERS_PATH] : []),
    join(homedir(), ".cache", "ms-playwright"),
  ];
  const candidates: string[] = [
    process.env.CHROMIUM_PATH ?? "",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/snap/bin/chromium",
  ];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(root).filter((n) => n.startsWith("chromium-") || n.startsWith("chromium_headless_shell-")).sort().reverse();
    } catch {
      continue;
    }
    for (const dir of entries) {
      const full = join(root, dir, "chrome-linux64", "chrome");
      const shell = join(root, dir, "chrome-headless-shell-linux64", "chrome-headless-shell");
      if (existsSync(full)) candidates.push(full);
      if (existsSync(shell)) candidates.push(shell);
    }
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error("no Chromium binary found; set CHROMIUM_PATH");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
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

type CdpHandler = (params: Record<string, unknown>, sessionId?: string) => void;

class CdpConnection {
  private readonly ws: WebSocket;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly handlers = new Map<string, CdpHandler[]>();
  private nextId = 1;
  private opened = false;
  private closed = false;

  constructor(url: string) {
    this.ws = new WebSocket(url);
  }

  static async connect(url: string, timeoutMs = 15_000): Promise<CdpConnection> {
    const connection = new CdpConnection(url);
    await withTimeout(connection.open(), timeoutMs, `CDP socket did not open: ${url}`);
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
        for (const entry of this.pending.values()) entry.reject(new Error("CDP WebSocket closed"));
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
        /* event handler errors must not crash the connection */
      }
    }
  }

  on(method: string, handler: CdpHandler): void {
    const list = this.handlers.get(method) ?? [];
    list.push(handler);
    this.handlers.set(method, list);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new Error("CDP connection is closed"));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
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

class ChromiumPage {
  private constructor(
    private readonly proc: ReturnType<typeof Bun.spawn>,
    private readonly profileDir: string,
    private readonly connection: CdpConnection,
    private readonly sessionId: string,
  ) {}

  static async launch(): Promise<ChromiumPage> {
    const chromiumPath = findChromium();
    const profileDir = mkdtempSync(join(tmpdir(), "p107-31-chromium-"));
    const isHeadlessShell = basename(chromiumPath).includes("headless-shell");
    const childEnv = { ...process.env };
    delete childEnv.DBUS_SESSION_BUS_ADDRESS;
    const proc = Bun.spawn({
      cmd: [
        chromiumPath,
        ...(isHeadlessShell ? [] : ["--headless=new"]),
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
        "--window-size=1280,800",
        "about:blank",
      ],
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      detached: true,
      env: childEnv,
    });
    const endpoint = await ChromiumPage.readEndpoint(proc, 45_000, profileDir);
    const connection = await CdpConnection.connect(endpoint);
    const target = await connection.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const attached = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    });
    const page = new ChromiumPage(proc, profileDir, connection, attached.sessionId);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    return page;
  }

  private static async readEndpoint(
    proc: ReturnType<typeof Bun.spawn>,
    timeoutMs: number,
    profileDir?: string,
  ): Promise<string> {
    const stderr = proc.stderr as ReadableStream<Uint8Array> | null;
    if (!stderr) throw new Error("Chromium stderr pipe unavailable");
    const reader = stderr.getReader();
    const decoder = new TextDecoder();
    let tail = "";
    let done = false;
    const endpoint = new Promise<string>((resolve, reject) => {
      const poller =
        profileDir === undefined
          ? undefined
          : setInterval(() => {
              if (done) return;
              try {
                const portFile = join(profileDir, "DevToolsActivePort");
                if (!existsSync(portFile)) return;
                const lines = readFileSync(portFile, "utf8").split("\n").map((line) => line.trim());
                const port = Number(lines[0]);
                const path = lines[1] ?? "";
                if (Number.isFinite(port) && port > 0 && path) {
                  done = true;
                  if (poller) clearInterval(poller);
                  resolve(`ws://127.0.0.1:${port}${path}`);
                }
              } catch {
                /* retry */
              }
            }, 100);
      poller?.unref?.();
      void (async () => {
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) {
              if (!done) {
                done = true;
                if (poller) clearInterval(poller);
                reject(new Error(`Chromium exited before DevTools endpoint: ${tail.slice(-1200)}`));
              }
              return;
            }
            tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(-6000);
            if (!done) {
              const match = /DevTools listening on (wss?:\/\/[^\s]+)/u.exec(tail);
              if (match?.[1]) {
                done = true;
                if (poller) clearInterval(poller);
                resolve(match[1]);
              }
            }
          }
        } catch (error) {
          if (!done) {
            done = true;
            if (poller) clearInterval(poller);
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        }
      })();
    });
    return withTimeout(endpoint, timeoutMs, `Chromium did not announce DevTools within ${timeoutMs} ms`);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.connection.send<T>(method, params, this.sessionId);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const response = await this.send<{
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, returnByValue: true, userGesture: true, awaitPromise: true });
    if (response.exceptionDetails) {
      const detail = response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? "unknown exception";
      throw new Error(`Runtime.evaluate failed: ${detail}`);
    }
    return response.result?.value as T;
  }

  async navigate(url: string): Promise<void> {
    const loaded = new Promise<void>((resolve) => {
      this.connection.on("Page.loadEventFired", (_params, sessionId) => {
        if (sessionId === this.sessionId) resolve();
      });
    });
    await this.send("Page.navigate", { url });
    await withTimeout(loaded, 15_000, `Page did not load: ${url}`);
    // Let DOMContentLoaded script/autofocus work settle on the live document.
    for (let i = 0; i < 30; i += 1) {
      const state = await this.evaluate<string>("document.readyState");
      if (state === "complete") break;
      await sleep(25);
    }
    await sleep(75);
  }

  async close(): Promise<void> {
    this.connection.close();
    try {
      process.kill(-this.proc.pid, "SIGKILL");
    } catch {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        /* exited */
      }
    }
    await withTimeout(this.proc.exited.then(() => undefined), 2000, "Chromium did not exit").catch(() => undefined);
    try {
      rmSync(this.profileDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------------------
// Runtime qualification probe (evaluated inside real Chromium)
// ---------------------------------------------------------------------------

interface FocusState {
  tag: string | null;
  id: string;
  role: string;
  isBody: boolean;
  itemId: string | null;
  p75FocusTarget: string | null;
  inLive: boolean;
  activeText: string;
  activeMatchesRoleStatus: boolean;
  activeTabindexAttr: string | null;
  activeTabIndex: number | null;
  liveStatusPresent: boolean;
  liveStatusText: string;
  liveStatusTabindexAttr: string | null;
  liveStatusFocusable: boolean;
  liveMarkerPresent: boolean;
  obsoleteTextPresent: boolean;
  itemXPresent: boolean;
  refreshLinkPresent: boolean;
}

async function readFocusState(page: ChromiumPage): Promise<FocusState> {
  const marker = JSON.stringify(OBSOLETE_QUOTE);
  return page.evaluate<FocusState>(`(() => {
    const marker = ${marker};
    const clean = (value) => String(value ?? '').replace(/\\s+/g, ' ').trim();
    const active = document.activeElement;
    const live = document.getElementById('p75-live-section');
    const activeIsLiveStatus = !!(live && active && active.getAttribute('role') === 'status' && live.contains(active));
    const liveStatus = live ? (activeIsLiveStatus ? active : live.querySelector('[role="status"]')) : null;
    const activeRole = active ? (active.getAttribute('role') || '') : '';
    const tabAttr = (node) => node && node.hasAttribute && node.hasAttribute('tabindex') ? node.getAttribute('tabindex') : null;
    const liveStatusFocusable = !!(liveStatus && liveStatus.hasAttribute('tabindex') && typeof liveStatus.tabIndex === 'number' && liveStatus.tabIndex <= 0 && !liveStatus.hasAttribute('disabled'));
    const text = String(document.body ? document.body.textContent : '');
    return {
      tag: active ? active.tagName : null,
      id: active && active.id ? active.id : '',
      role: activeRole,
      isBody: !active || active === document.body || active === document.documentElement,
      itemId: active && active.getAttribute ? active.getAttribute('data-item-id') : null,
      p75FocusTarget: active && active.getAttribute ? active.getAttribute('data-p75-focus-target') : null,
      inLive: !!(live && active && live.contains(active)),
      activeText: clean(active ? active.textContent : ''),
      activeMatchesRoleStatus: !!(active && active.matches && active.matches('[role="status"]')),
      activeTabindexAttr: tabAttr(active),
      activeTabIndex: active && typeof active.tabIndex === 'number' ? active.tabIndex : null,
      liveStatusPresent: !!liveStatus,
      liveStatusText: clean(liveStatus ? liveStatus.textContent : ''),
      liveStatusTabindexAttr: tabAttr(liveStatus),
      liveStatusFocusable,
      liveMarkerPresent: text.includes(marker),
      obsoleteTextPresent: text.includes(marker) || text.includes(${JSON.stringify(OBSOLETE_LABEL)}),
      itemXPresent: !!(live && live.querySelector('[data-item-id="item-x"]')) || !!document.querySelector('[data-item-id="item-x"]'),
      refreshLinkPresent: !!(document.querySelector('[data-p75-action="refresh_preview"]')),
    };
  })()`);
}

function assertRemovalFocusQualifies(state: FocusState): void {
  // Never body/documentElement, never the obsolete item X.
  expect(state.isBody).toBe(false);
  expect(state.itemId).not.toBe("item-x");
  expect(state.itemXPresent).toBe(false);
  // Focus lands on the focusable role="status" element in the live region.
  expect(state.role).toBe("status");
  expect(state.activeMatchesRoleStatus).toBe(true);
  expect(state.inLive).toBe(true);
  expect(state.activeTabindexAttr).not.toBeNull();
  expect(state.activeTabIndex).not.toBeNull();
  expect(state.activeTabIndex ?? -2).toBeGreaterThanOrEqual(-1);
  // That status announces the removal/resolution and obsolete text is cleared.
  expect(state.activeText.length).toBeGreaterThan(0);
  expect(state.activeText).toMatch(/remov|resolv|no longer|deleted|unavailable|gone|cleared/iu);
  expect(state.obsoleteTextPresent).toBe(false);
  expect(state.liveStatusPresent).toBe(true);
  expect(state.liveStatusFocusable).toBe(true);
}

function domStringOnlyQualifies(html: string): {
  liveStatusPresent: boolean;
  nonEmptyStatusText: boolean;
  obsoleteTextCleared: boolean;
  hasActiveElementField: boolean;
  verdict: boolean;
} {
  const liveSection = /<section[^>]*data-p75="live-section"[\s\S]*?<\/section>/u.exec(html)?.[0] ?? "";
  const statusMatch = /role=["']status["'][^>]*>([\s\S]*?)<\/(?:p|div|span)>/u.exec(liveSection);
  const liveStatusPresent = statusMatch !== null;
  const nonEmptyStatusText = (statusMatch?.[1] ?? "").replace(/<[^>]+>/gu, " ").trim().length > 0;
  const obsoleteTextCleared = !html.includes(OBSOLETE_QUOTE) && !html.includes(OBSOLETE_LABEL);
  const hasActiveElementField = /activeElement/u.test(html);
  return {
    liveStatusPresent,
    nonEmptyStatusText,
    obsoleteTextCleared,
    hasActiveElementField,
    verdict: liveStatusPresent && nonEmptyStatusText && obsoleteTextCleared,
  };
}

// ---------------------------------------------------------------------------
// Shared servers + browser lifecycle
// ---------------------------------------------------------------------------

interface Harness {
  page: ChromiumPage;
  baseUrl: string;
  router: ReturnType<typeof makeRouter>;
  server: ReturnType<typeof Bun.serve>;
  setSnapshot(next: MountedReviewSnapshot): void;
}

let page: ChromiumPage;
const servers: Array<ReturnType<typeof Bun.serve>> = [];

beforeAll(async () => {
  page = await ChromiumPage.launch();
}, { timeout: 30_000 });

afterAll(async () => {
  for (const server of servers) {
    try {
      server.stop(true);
    } catch {
      /* stopped */
    }
  }
  if (page) await page.close();
}, { timeout: 30_000 });

function startHarness(snapshot: MountedReviewSnapshot): Harness {
  const router = makeRouter(snapshot);
  const handler = createInspectorHandler({
    reviewRouter: router,
    review: { scopeId: SCOPE, subjectLabel: "Dispatch review p107-31" },
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    page,
    baseUrl,
    router,
    server,
    setSnapshot(next) {
      router.updateSnapshot(next);
    },
  };
}

async function focusSelectedItem(page: ChromiumPage): Promise<{ focusedItemId: string | null; isBody: boolean; inLive: boolean }> {
  return page.evaluate(`(() => {
    const target = document.querySelector('#p75-live-section [data-item-id="item-x"]');
    if (!target) return { focusedItemId: null, isBody: true, inLive: false };
    target.focus();
    const active = document.activeElement;
    const live = document.getElementById('p75-live-section');
    return {
      focusedItemId: active.getAttribute('data-item-id'),
      isBody: active === document.body || active === document.documentElement,
      inLive: !!(live && active && live.contains(active)),
    };
  })()`);
}

// ---------------------------------------------------------------------------
// Counterexamples (negative controls)
// ---------------------------------------------------------------------------

describe("p107-31 headless Chromium focus on removed review item (negative controls)", () => {
  test("N1 removed sole item: live refresh must move real activeElement from item X to focusable removal status", async () => {
    const harness = startHarness(snapshotWith([itemX()]));
    await page.navigate(`${harness.baseUrl}/ui/review?selected=item-x`);
    const before = await focusSelectedItem(page);
    expect(before.focusedItemId).toBe("item-x");
    expect(before.isBody).toBe(false);
    expect(before.inLive).toBe(true);

    // Backend removes item X (the sole accessible item), then user triggers live refresh.
    harness.setSnapshot(snapshotWith([], "item-x"));
    await page.navigate(`${harness.baseUrl}/ui/review?view=refresh_preview&selected=item-x`);

    const after = await readFocusState(page);
    // Baseline stops here: activeElement resets to body and status has no tabindex/focus.
    assertRemovalFocusQualifies(after);
  });

  test("N2 resolved/revoked item X with sibling Y: live refresh keeps stale focus cleared and focuses removal status", async () => {
    const harness = startHarness(snapshotWith([itemX(), itemY()]));
    await page.navigate(`${harness.baseUrl}/ui/review?selected=item-x`);
    const before = await focusSelectedItem(page);
    expect(before.focusedItemId).toBe("item-x");

    // Backend resolves/revokes item X while item Y remains accessible, then refresh.
    harness.setSnapshot(snapshotWith([itemX({ revoked: true, accessible: false, grant: "revoked" }), itemY()], "item-x"));
    await page.navigate(`${harness.baseUrl}/ui/review?view=refresh_preview&selected=item-x`);

    const after = await readFocusState(page);
    assertRemovalFocusQualifies(after);
  });

  test("N3 DOM-string-only qualification is explicitly insufficient without real activeElement", async () => {
    const harness = startHarness(snapshotWith([itemX()]));
    await page.navigate(`${harness.baseUrl}/ui/review?selected=item-x`);
    const before = await focusSelectedItem(page);
    expect(before.focusedItemId).toBe("item-x");

    harness.setSnapshot(snapshotWith([], "item-x"));
    const refreshUrl = `${harness.baseUrl}/ui/review?view=refresh_preview&selected=item-x`;
    const html = await (await fetch(refreshUrl)).text();

    // A DOM-string-only oracle sees a status element, non-empty text and no
    // obsolete text, and would FALSELY qualify the baseline HTML.
    const stringOracle = domStringOnlyQualifies(html);
    expect(stringOracle.liveStatusPresent).toBe(true);
    expect(stringOracle.nonEmptyStatusText).toBe(true);
    expect(stringOracle.obsoleteTextCleared).toBe(true);
    expect(stringOracle.hasActiveElementField).toBe(false);
    expect(stringOracle.verdict).toBe(true);

    // Real Chromium proves the same HTML has activeElement === body and no
    // focusable status, so a DOM-string-only check must not qualify the UI.
    await page.navigate(refreshUrl);
    const runtime = await readFocusState(page);
    expect(runtime.isBody).toBe(false);
    assertRemovalFocusQualifies(runtime);
  });
});

// ---------------------------------------------------------------------------
// Matched recovery controls (pass on baseline and must stay green after fix)
// ---------------------------------------------------------------------------

describe("p107-31 matched recovery controls", () => {
  test("RC1 CDP activeElement observes focus on item X in the real live section", async () => {
    const harness = startHarness(snapshotWith([itemX(), itemY()]));
    await page.navigate(`${harness.baseUrl}/ui/review?selected=item-x`);
    const before = await focusSelectedItem(page);
    expect(before.focusedItemId).toBe("item-x");
    expect(before.isBody).toBe(false);
    expect(before.inLive).toBe(true);
    const state = await readFocusState(page);
    expect(state.itemId).toBe("item-x");
    expect(state.isBody).toBe(false);
    expect(state.p75FocusTarget).toBe("true");
  });

  test("RC2 same harness passes when the refreshed response provides a focused focusable removal status", async () => {
    const harness = startHarness(snapshotWith([itemX()]));
    await page.navigate(`${harness.baseUrl}/ui/review?selected=item-x`);
    const before = await focusSelectedItem(page);
    expect(before.focusedItemId).toBe("item-x");

    harness.setSnapshot(snapshotWith([], "item-x"));
    const baseBody = harness.router.handle({
      path: "/ui/review?view=refresh_preview&selected=item-x",
      method: "GET",
    }).body;

    // Matched recovery fixture: identical refreshed HTML plus the missing
    // focusable status region and runtime focus transfer.
    const recoveryHtml = baseBody
      .replace(
        /<\/section><form class="p75-mounted-review__controls"/u,
        `<p id="p75-recovery-status" class="p75-mounted-review__live-status" role="status" aria-live="polite" aria-atomic="true" tabindex="-1">Evidence item item-x was removed. Obsolete content was cleared.</p></section><form class="p75-mounted-review__controls"`,
      )
      .replace(
        /<\/body>/u,
        `<script>document.getElementById('p75-recovery-status').focus();</script></body>`,
      );
    const recoveryServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(recoveryHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      },
    });
    servers.push(recoveryServer);
    try {
      await page.navigate(`http://127.0.0.1:${recoveryServer.port}/ui/review?view=refresh_preview&selected=item-x`);
      const recovered = await readFocusState(page);
      assertRemovalFocusQualifies(recovered);
      expect(recovered.id).toBe("p75-recovery-status");
      expect(recovered.activeText).toContain("removed");
    } finally {
      recoveryServer.stop(true);
    }
  });
});
