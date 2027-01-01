/**
 * Wave 107 Lane 7 positive control — keyboard-only citation quote open/close
 * and identity-preserving focus after a live refresh.
 *
 * Independent specification: boots the real Inspector /ui/review handler on a
 * live loopback HTTP server, launches REAL headless Chromium using native Bun
 * WebSocket speaking CDP directly (zero Playwright/Puppeteer), dispatches real
 * browser keyboard events (Tab/Enter/Escape) via Input.dispatchKeyEvent, and
 * asserts the resulting document.activeElement/quote DOM via Runtime.evaluate.
 *
 * Flow:
 *   1. Tab through the live /ui/review page until the originating item's
 *      citation control is the actual browser focus (document.activeElement).
 *   2. Press Enter; assert the navigable citation quote opens visibly and
 *      browser focus lands inside the opened quote (dialog or evidence view).
 *   3. Press Escape; assert the quote closes and focus returns cleanly to the
 *      exact originating item identified by data-item-id (never <body>, never
 *      a detached node).
 *   4. Update the serving router snapshot so the originating item survives by
 *      id while its content/position changes and another item is added/removed,
 *      keyboard-activate "Refresh preview", and assert focus is restored to
 *      the surviving data-item-id (not a positional/index id) and refreshed
 *      live content is rendered.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { createInspectorHandler } from "../src/index.ts";
import {
  createMountedAccessibleReviewRouter,
  type MountedReviewItem,
  type MountedReviewSnapshot,
} from "../src/p75-mounted-review.ts";

const ORIGIN_ID = "evidence:dawn-gate";
const OTHER_ID = "evidence:park-close";
const NEW_ID = "evidence:new-ledger";
const ORIGIN_QUOTE_V1 = "The park opens at dawn.";
const OTHER_QUOTE_V1 = "The park closes at dusk.";
const ORIGIN_QUOTE_V2 = "The park opens at sunrise.";
const ORIGIN_REASON_V1 = "Corrected gate time";
const ORIGIN_REASON_V2 = "Rechecked gate time";
const NEW_QUOTE_V2 = "The ledger opens at noon.";
const SCOPE_ID = "scope:p107-lane7-keyboard";
const SUBJECT_LABEL = "Ada Lovelace";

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

function chromiumPath(): string {
  const candidates: string[] = [];
  const configured = process.env.CORTEX_CHROMIUM_PATH;
  if (configured && configured.trim().length > 0) {
    candidates.push(configured.trim());
  }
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
    /* Playwright cache is optional when a system Chromium exists. */
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Real Chromium binary not found; checked ${candidates.join(", ") || "no candidates"}; set CORTEX_CHROMIUM_PATH to a real Chrome/Chromium binary`,
  );
}

function reviewSnapshot(options: {
  items: MountedReviewItem[];
  selectedId: string;
}): MountedReviewSnapshot {
  return {
    scopeId: SCOPE_ID,
    scope: SCOPE_ID,
    grant: "granted",
    selectedId: options.selectedId,
    items: options.items,
    evidence: options.items,
  };
}

function itemA(overrides: Partial<MountedReviewItem> = {}): MountedReviewItem {
  return {
    id: ORIGIN_ID,
    evidenceId: ORIGIN_ID,
    kind: "evidence",
    label: "Park gate hours",
    quote: ORIGIN_QUOTE_V1,
    sourceQuote: ORIGIN_QUOTE_V1,
    revision: 4,
    changeReason: ORIGIN_REASON_V1,
    affectedSection: "hours",
    jobState: "ready",
    ...overrides,
  };
}

function itemB(overrides: Partial<MountedReviewItem> = {}): MountedReviewItem {
  return {
    id: OTHER_ID,
    evidenceId: OTHER_ID,
    kind: "evidence",
    label: "Park closing hours",
    quote: OTHER_QUOTE_V1,
    sourceQuote: OTHER_QUOTE_V1,
    revision: 2,
    changeReason: "Corrected closing time",
    affectedSection: "hours",
    jobState: "ready",
    ...overrides,
  };
}

function itemNew(overrides: Partial<MountedReviewItem> = {}): MountedReviewItem {
  return {
    id: NEW_ID,
    evidenceId: NEW_ID,
    kind: "evidence",
    label: "Ledger hours",
    quote: NEW_QUOTE_V2,
    sourceQuote: NEW_QUOTE_V2,
    revision: 1,
    changeReason: "New ledger entry",
    affectedSection: "hours",
    jobState: "ready",
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface CdpPending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

class CdpClient {
  private readonly url: string;
  private readonly ws: WebSocket;
  private readonly pending = new Map<number, CdpPending>();
  private readonly listeners = new Map<string, Array<(params: Record<string, unknown>) => void>>();
  private nextId = 1;
  private opened = false;
  private closed = false;
  readonly pageErrors: string[] = [];

  constructor(url: string) {
    this.url = url;
    this.ws = new WebSocket(url);
  }

  async open(timeoutMs = 10_000): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket open timeout")), timeoutMs);
      this.ws.addEventListener("open", () => {
        this.opened = true;
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener("error", () => {
        clearTimeout(timer);
        if (!this.opened) reject(new Error(`CDP WebSocket error: ${this.url}`));
      });
      this.ws.addEventListener("close", () => {
        this.closed = true;
        if (!this.opened) {
          clearTimeout(timer);
          reject(new Error("CDP WebSocket closed before open"));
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
        entry.reject(
          new Error(
            `CDP ${String(error["message"] ?? "error")}${
              error["data"] !== undefined ? ` (${String(error["data"])})` : ""
            }`,
          ),
        );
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

interface PageClient {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  evaluate<T = unknown>(expression: string, awaitPromise?: boolean): Promise<T>;
}

function pageClient(client: CdpClient, sessionId: string): PageClient {
  return {
    send: <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ) => client.send<T>(method, params, sessionId),
    async evaluate<T = unknown>(expression: string, awaitPromise = false): Promise<T> {
      const response = await client.send<{
        result?: { value?: unknown; description?: string };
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

interface ActiveElementInfo {
  url: string;
  view: string | null;
  selectedId: string | null;
  dialogOpen: boolean;
  dialogText: string;
  openQuoteText: string;
  active: {
    tag: string;
    id: string;
    text: string;
    action: string | null;
    evidenceId: string | null;
    itemId: string | null;
    role: string | null;
    ariaLive: string | null;
    tabindex: string | null;
    href: string;
    isBody: boolean;
    inDialog: boolean;
    connected: boolean;
  };
  items: Array<{ id: string; text: string }>;
  quotes: string[];
}

const ACTIVE_INFO_EXPRESSION = `(() => {
  const active = document.activeElement;
  const inItem = active && active.closest ? active.closest('[data-item-id]') : null;
  const dialogCandidates = Array.from(document.querySelectorAll('dialog, [role="dialog"], [data-p75-quote-dialog], [data-p75="quote-dialog"]'));
  const dialogEl = dialogCandidates.find((el) => {
    if (!el || el.hidden || el.getAttribute('hidden') !== null || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.tagName === 'DIALOG') return el.hasAttribute('open');
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return true;
  }) || null;
  const dialogText = dialogEl ? (dialogEl.textContent || '').trim().replace(/\\s+/gu, ' ') : '';
  const openQuoteEl = dialogEl
    ? (dialogEl.querySelector('[data-p75-quote-text], blockquote') || dialogEl)
    : document.querySelector('[data-p75-quote-text]');
  return {
    url: location.href,
    view: document.querySelector('[data-p75="live-section"]')?.getAttribute('data-p75-view') ?? null,
    selectedId: document.querySelector('[data-p75="live-section"]')?.getAttribute('data-selected-id') ?? null,
    dialogOpen: Boolean(dialogEl),
    dialogText,
    openQuoteText: openQuoteEl ? (openQuoteEl.textContent || '').trim().replace(/\\s+/gu, ' ') : '',
    active: {
      tag: active?.tagName ?? '',
      id: active?.id ?? '',
      text: (active?.textContent ?? '').trim().replace(/\\s+/gu, ' ').slice(0, 200),
      action: active?.getAttribute?.('data-p75-action') ?? null,
      evidenceId: active?.getAttribute?.('data-evidence-id') ?? null,
      itemId: active?.getAttribute?.('data-item-id') ?? inItem?.getAttribute?.('data-item-id') ?? null,
      role: active?.getAttribute?.('role') ?? null,
      ariaLive: active?.getAttribute?.('aria-live') ?? null,
      tabindex: active?.getAttribute?.('tabindex') ?? null,
      href: active?.getAttribute?.('href') ?? '',
      isBody: !active || active === document.body || active === document.documentElement,
      inDialog: Boolean(active && active.closest && active.closest('dialog[open], [role="dialog"], [data-p75-quote-dialog], [data-p75="quote-dialog"]')),
      connected: Boolean(active && active.isConnected && document.contains(active)),
    },
    items: Array.from(document.querySelectorAll('[data-item-id]')).map((el) => ({
      id: el.getAttribute('data-item-id') ?? '',
      text: (el.textContent ?? '').trim().replace(/\\s+/gu, ' ').slice(0, 800),
    })),
    quotes: Array.from(document.querySelectorAll('blockquote[data-p75-field="quote"], [data-p75-quote-text]')).map((el) =>
      (el.textContent ?? '').trim().replace(/\\s+/gu, ' ')
    ),
  };
})()`;

async function activeInfo(page: PageClient): Promise<ActiveElementInfo> {
  return page.evaluate<ActiveElementInfo>(ACTIVE_INFO_EXPRESSION);
}

async function waitForActive(
  page: PageClient,
  predicate: (info: ActiveElementInfo) => boolean,
  label: string,
  timeoutMs = 6000,
): Promise<ActiveElementInfo> {
  const deadline = Date.now() + timeoutMs;
  let last: ActiveElementInfo | null = null;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      last = await activeInfo(page);
      if (predicate(last)) return last;
    } catch (error) {
      lastError = error;
    }
    await sleep(40);
  }
  throw new Error(
    `${label} did not occur within ${timeoutMs} ms; last=${JSON.stringify(last)}; lastError=${String(lastError)}`,
  );
}

async function key(
  page: PageClient,
  keyName: string,
  code: string,
  vk: number,
  modifiers = 0,
): Promise<void> {
  const base = {
    key: keyName,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(25);
}

async function pressTab(page: PageClient, shift = false): Promise<void> {
  await key(page, "Tab", "Tab", 9, shift ? 8 : 0);
}

async function pressEnter(page: PageClient): Promise<void> {
  await key(page, "Enter", "Enter", 13);
}

async function pressEscape(page: PageClient): Promise<void> {
  await key(page, "Escape", "Escape", 27);
}

function describeActive(info: ActiveElementInfo): string {
  const a = info.active;
  return `${a.tag}#${a.id}[action=${a.action},evidence=${a.evidenceId},item=${a.itemId}]`;
}

function isOriginFocus(info: ActiveElementInfo): boolean {
  return info.active.connected && !info.active.isBody && info.active.itemId === ORIGIN_ID;
}

function isOpenQuoteFocus(info: ActiveElementInfo): boolean {
  const url = new URL(info.url);
  const onOpenEvidence =
    url.pathname === "/ui/review" &&
    url.searchParams.get("view") === "open_evidence" &&
    url.searchParams.get("selected") === ORIGIN_ID;
  const quoteVisible =
    info.quotes.some((quote) => quote.includes(ORIGIN_QUOTE_V1)) ||
    info.openQuoteText.includes(ORIGIN_QUOTE_V1) ||
    info.dialogText.includes(ORIGIN_QUOTE_V1);
  const dialogHasQuote = info.dialogOpen && info.dialogText.includes(ORIGIN_QUOTE_V1);
  const focusInsideOpenedQuote =
    (info.dialogOpen && info.active.inDialog) ||
    (onOpenEvidence &&
      info.active.connected &&
      !info.active.isBody &&
      (info.active.itemId === ORIGIN_ID ||
        info.active.tag === "BLOCKQUOTE" ||
        info.active.text.includes(ORIGIN_QUOTE_V1))) ||
    (info.active.connected &&
      !info.active.isBody &&
      info.active.inDialog &&
      info.active.text.includes(ORIGIN_QUOTE_V1));
  return quoteVisible && (dialogHasQuote || focusInsideOpenedQuote);
}

function isRefreshControl(info: ActiveElementInfo): boolean {
  if (info.active.action === "refresh_preview") return true;
  const href = info.active.href;
  if (!href) return false;
  try {
    const url = new URL(href, "http://127.0.0.1");
    return (
      url.pathname === "/ui/review" &&
      (url.searchParams.get("view") === "refresh_preview" ||
        url.searchParams.get("mode") === "refresh_preview")
    );
  } catch {
    return false;
  }
}

async function launchChromium(
  binary: string,
  profileDir: string,
): Promise<{
  kill: () => void;
  endpoint: Promise<string>;
}> {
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
  if (!stderr) throw new Error("Chromium stderr pipe unavailable");
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let portPoller: ReturnType<typeof setInterval> | undefined;
  const resolveFromPortFile = (): string | undefined => {
    try {
      const portFile = join(profileDir, "DevToolsActivePort");
      if (!existsSync(portFile)) return undefined;
      const lines = readFileSync(portFile, "utf8").split("\n").map((line) => line.trim());
      const port = Number(lines[0]);
      const path = lines[1] ?? "";
      if (Number.isFinite(port) && port > 0 && path) return `ws://127.0.0.1:${port}${path}`;
    } catch {
      /* retry on next tick */
    }
    return undefined;
  };
  const endpoint = Promise.race<string>([
    (async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          throw new Error(`Chromium exited before DevTools endpoint: ${tail.slice(-1200)}`);
        }
        tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(-6000);
        const match = /DevTools listening on (wss?:\/\/[^\s]+)/u.exec(tail);
        if (match?.[1]) return match[1];
      }
    })(),
    new Promise<string>((resolve, reject) => {
      portPoller = setInterval(() => {
        const ws = resolveFromPortFile();
        if (ws) resolve(ws);
      }, 100);
      portPoller.unref?.();
      timer = setTimeout(
        () => reject(new Error(`Chromium DevTools endpoint timeout: ${tail.slice(-1200)}`)),
        45_000,
      );
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (portPoller !== undefined) clearInterval(portPoller);
  });

  return {
    kill: () => {
      try {
        proc.kill();
      } catch {
        /* already exited */
      }
    },
    endpoint,
  };
}

describe("p107-23 keyboard-only citation quote and refresh focus positive control", () => {
  test(
    "real headless Chromium: Tab/Enter opens quote, Escape returns to originating item, live refresh preserves focus on surviving item id",
    async () => {
      const binary = chromiumPath();
      const router = createMountedAccessibleReviewRouter({
        scopeId: SCOPE_ID,
        subjectLabel: SUBJECT_LABEL,
        snapshot: reviewSnapshot({ items: [itemA(), itemB()], selectedId: ORIGIN_ID }),
      });
      const handler = createInspectorHandler({
        reviewRouter: router,
        review: { scopeId: SCOPE_ID, subjectLabel: SUBJECT_LABEL },
      });
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
      cleanups.push(() => server.stop(true));
      const port = server.port;
      if (!port) throw new Error("Bun.serve did not bind a loopback port");
      const baseUrl = `http://127.0.0.1:${port}`;

      const baseTmp = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
      const profileDir = mkdtempSync(join(baseTmp, "p107-23-chrome-"));
      let killChromium: (() => void) | null = null;
      let cdp: CdpClient | null = null;
      try {
        const launched = await launchChromium(binary, profileDir);
        killChromium = launched.kill;
        cleanups.push(() => killChromium?.());
        const wsUrl = await launched.endpoint;
        const connection = new CdpClient(wsUrl);
        cdp = connection;
        await connection.open(10_000);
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
        const page = pageClient(connection, attached.sessionId);

        await page.send("Page.enable");
        await page.send("Runtime.enable");
        await page.send("Page.navigate", { url: `${baseUrl}/ui/review?locale=en` });

        const loaded = await waitForActive(
          page,
          (info) =>
            info.items.some((item) => item.id === ORIGIN_ID) &&
            info.items.some((item) => item.id === OTHER_ID),
          "initial /ui/review page with both live items",
        );
        expect(new URL(loaded.url).pathname).toBe("/ui/review");

        // -----------------------------------------------------------------
        // 1. Real Tab traversal to the originating item's citation control.
        // -----------------------------------------------------------------
        const visited: string[] = [];
        let focused = await activeInfo(page);
        for (let step = 0; step < 100; step += 1) {
          await pressTab(page);
          focused = await activeInfo(page);
          visited.push(describeActive(focused));
          if (isOriginFocus(focused)) break;
        }
        expect(visited.length).toBeGreaterThan(0);
        if (!isOriginFocus(focused)) {
          throw new Error(
            `Tab traversal never reached originating item ${ORIGIN_ID}; visited=${visited.join(" -> ")}`,
          );
        }
        expect(focused.active.connected).toBe(true);
        expect(focused.active.isBody).toBe(false);
        expect(focused.active.tag).toMatch(/^(A|ARTICLE|BUTTON)$/u);
        expect(focused.active.itemId).toBe(ORIGIN_ID);
        const focusedText = `${focused.active.text} ${focused.active.href}`;
        expect(focusedText.toLowerCase()).toMatch(/evidence|dawn|open|quote/u);

        // -----------------------------------------------------------------
        // 2. Enter opens the navigable citation quote and moves focus into it.
        // -----------------------------------------------------------------
        await pressEnter(page);
        const opened = await waitForActive(
          page,
          isOpenQuoteFocus,
          "Enter on the focused citation control opens the quote with focus inside it",
          6000,
        );
        expect(opened.active.connected).toBe(true);
        expect(opened.active.isBody).toBe(false);
        const openedUrl = new URL(opened.url);
        const openedViaDialog = opened.dialogOpen && opened.dialogText.includes(ORIGIN_QUOTE_V1);
        const openedViaEvidenceView =
          openedUrl.pathname === "/ui/review" &&
          openedUrl.searchParams.get("view") === "open_evidence" &&
          openedUrl.searchParams.get("selected") === ORIGIN_ID &&
          opened.quotes.some((quote) => quote.includes(ORIGIN_QUOTE_V1));
        expect(openedViaDialog || openedViaEvidenceView).toBe(true);
        if (openedViaDialog) {
          expect(opened.active.inDialog).toBe(true);
        } else {
          expect(opened.quotes.some((quote) => quote.includes(ORIGIN_QUOTE_V1))).toBe(true);
        }
        // The unrelated second item must not be confused with the opened quote.
        expect(opened.dialogText.includes(OTHER_QUOTE_V1)).toBe(false);

        // -----------------------------------------------------------------
        // 3. Escape closes the quote and returns focus to the exact item.
        // -----------------------------------------------------------------
        await pressEscape(page);
        const returned = await waitForActive(
          page,
          (info) => {
            const url = new URL(info.url);
            const stillOnOpenEvidence =
              url.pathname === "/ui/review" && url.searchParams.get("view") === "open_evidence";
            return (
              !info.dialogOpen &&
              !stillOnOpenEvidence &&
              isOriginFocus(info) &&
              !info.active.isBody
            );
          },
          "Escape closes the quote and returns focus to the originating item",
          6000,
        );
        expect(returned.active.connected).toBe(true);
        expect(returned.active.isBody).toBe(false);
        expect(returned.active.itemId).toBe(ORIGIN_ID);
        expect(returned.active.inDialog).toBe(false);
        expect(returned.items.some((item) => item.id === ORIGIN_ID)).toBe(true);

        // -----------------------------------------------------------------
        // 4. Live refresh: update the serving snapshot so ORIGIN survives by
        //    identity but changes position/content, OTHER disappears and NEW
        //    appears before ORIGIN. Keyboard-activate Refresh preview and
        //    assert focus follows the surviving data-item-id, not the index.
        // -----------------------------------------------------------------
        router.updateSnapshot(
          reviewSnapshot({
            items: [
              itemNew(),
              itemA({
                quote: ORIGIN_QUOTE_V2,
                sourceQuote: ORIGIN_QUOTE_V2,
                revision: 5,
                changeReason: ORIGIN_REASON_V2,
              }),
            ],
            selectedId: ORIGIN_ID,
          }),
        );

        const refreshVisited: string[] = [];
        let onRefresh = await activeInfo(page);
        for (let step = 0; step < 120; step += 1) {
          if (isRefreshControl(onRefresh)) break;
          await pressTab(page);
          onRefresh = await activeInfo(page);
          refreshVisited.push(describeActive(onRefresh));
        }
        if (!isRefreshControl(onRefresh)) {
          throw new Error(
            `Tab traversal never reached Refresh preview control; visited=${refreshVisited.join(" -> ")}`,
          );
        }
        expect(onRefresh.active.connected).toBe(true);
        expect(onRefresh.active.isBody).toBe(false);

        await pressEnter(page);
        const refreshed = await waitForActive(
          page,
          (info) => {
            const origin = info.items.find((item) => item.id === ORIGIN_ID);
            const hasNew = info.items.some((item) => item.id === NEW_ID);
            const oldGone = !info.items.some((item) => item.id === OTHER_ID);
            return (
              Boolean(origin) &&
              origin!.text.includes(ORIGIN_QUOTE_V2) &&
              origin!.text.includes(ORIGIN_REASON_V2) &&
              hasNew &&
              oldGone &&
              isOriginFocus(info) &&
              !info.active.isBody
            );
          },
          "live refresh renders updated snapshot and preserves focus on the surviving item id",
          8000,
        );

        expect(refreshed.active.connected).toBe(true);
        expect(refreshed.active.isBody).toBe(false);
        expect(refreshed.active.itemId).toBe(ORIGIN_ID);
        expect(refreshed.active.inDialog).toBe(false);
        expect(refreshed.items.map((item) => item.id)).toContain(ORIGIN_ID);
        expect(refreshed.items.map((item) => item.id)).toContain(NEW_ID);
        expect(refreshed.items.map((item) => item.id)).not.toContain(OTHER_ID);
        const refreshedOrigin = refreshed.items.find((item) => item.id === ORIGIN_ID);
        expect(refreshedOrigin?.text).toContain(ORIGIN_QUOTE_V2);
        expect(refreshedOrigin?.text).toContain(ORIGIN_REASON_V2);
        expect(refreshedOrigin?.text).toMatch(/Revision:?\s*5(?:[^0-9]|$)/u);
        // The new item precedes the surviving item in render order; active
        // focus must still belong to the surviving ORIGIN identity, never the
        // first-positional item.
        expect(refreshed.items[0]?.id).toBe(NEW_ID);
        expect(refreshed.active.itemId).not.toBe(NEW_ID);
        expect(connection.pageErrors).toEqual([]);
      } finally {
        cdp?.close();
        killChromium?.();
        rmSync(profileDir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
