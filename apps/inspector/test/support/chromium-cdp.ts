/**
 * Reusable zero-dependency headless Chromium CDP driver (Bun native WebSocket).
 * Child-PID-scoped cleanup only: never pkill/pgrep or signal host Chromium.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface ChromiumCdpOptions {
  chromiumPath?: string;
  timeoutMs?: number;
  tempRoot?: string;
  viewport?: { width: number; height: number };
  blockedUrlPatterns?: string[];
}

export interface ChromiumCdpSession {
  readonly pid: number;
  readonly profileDir: string;
  readonly wsEndpoint: string;
  newPage(url?: string): Promise<CdpPage>;
  close(): Promise<void>;
}

export function findChromiumBinary(explicitPath?: string): string {
  const candidates: string[] = [];
  if (explicitPath && explicitPath.trim()) candidates.push(explicitPath.trim());
  const envPath = process.env.CORTEX_CHROMIUM_PATH;
  if (envPath && envPath.trim()) candidates.push(envPath.trim());
  candidates.push(
    join(homedir(), ".cache", "ms-playwright", "chromium-1255", "chrome-linux64", "chrome"),
  );
  const root = join(homedir(), ".cache", "ms-playwright");
  try {
    const entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("chromium-"))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const entry of entries) {
      candidates.push(join(root, entry, "chrome-linux64", "chrome"));
      candidates.push(join(root, entry, "chrome-linux", "chrome"));
    }
  } catch {
    /* optional cache */
  }
  for (const name of ["chromium", "google-chrome", "google-chrome-stable", "chrome"]) {
    const found = Bun.which(name);
    if (found) candidates.push(found);
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Chromium binary not found; checked ${candidates.join(", ") || "none"}`);
}

class CdpConnection {
  private readonly ws: WebSocket;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Map<string, Array<(params: Record<string, unknown>, sessionId?: string) => void>>();
  private nextId = 1;
  private opened = false;
  private closed = false;

  private constructor(url: string) {
    this.ws = new WebSocket(url);
  }

  static async connect(url: string, timeoutMs = 15_000): Promise<CdpConnection> {
    const connection = new CdpConnection(url);
    await connection.open(timeoutMs);
    return connection;
  }

  private async open(timeoutMs: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP open timeout")), timeoutMs);
      this.ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.opened = true;
        resolve();
      });
      this.ws.addEventListener("error", () => {
        if (!this.opened) {
          clearTimeout(timer);
          reject(new Error("CDP WebSocket error"));
        }
      });
      this.ws.addEventListener("message", (event: { data?: unknown }) => {
        this.handle(event.data);
      });
      this.ws.addEventListener("close", () => {
        this.closed = true;
        for (const entry of this.pending.values()) entry.reject(new Error("CDP closed"));
        this.pending.clear();
      });
    });
  }

  private handle(data: unknown): void {
    const raw = typeof data === "string" ? data : String(data ?? "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const message = parsed as Record<string, unknown>;
    if (typeof message["id"] === "number") {
      const pending = this.pending.get(message["id"]);
      if (!pending) return;
      this.pending.delete(message["id"]);
      if (message["error"]) {
        pending.reject(new Error(JSON.stringify(message["error"])));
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
    const sessionId = typeof message["sessionId"] === "string" ? message["sessionId"] : undefined;
    for (const listener of this.listeners.get(method) ?? []) {
      try {
        listener(params, sessionId);
      } catch {
        /* listeners never break stream */
      }
    }
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("CDP connection closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload["sessionId"] = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  on(method: string, listener: (params: Record<string, unknown>, sessionId?: string) => void): void {
    const list = this.listeners.get(method) ?? [];
    list.push(listener);
    this.listeners.set(method, list);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

export class CdpPage {
  readonly errors: string[] = [];
  private readonly connection: CdpConnection;
  private readonly sessionId: string;
  private readonly timeoutMs: number;

  constructor(connection: CdpConnection, sessionId: string, timeoutMs: number) {
    this.connection = connection;
    this.sessionId = sessionId;
    this.timeoutMs = timeoutMs;
    connection.on("Runtime.exceptionThrown", (params) => {
      this.errors.push(`exception: ${JSON.stringify(params["exceptionDetails"] ?? params)}`);
    }, );
    connection.on("Runtime.consoleAPICalled", (params) => {
      const type = String(params["type"] ?? "");
      if (type === "error" || type === "assert") {
        this.errors.push(`console.${type}: ${JSON.stringify(params["args"] ?? [])}`);
      }
    });
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.connection.send<T>(method, params, this.sessionId);
  }

  async evaluate<T = unknown>(expression: string, awaitPromise = true): Promise<T> {
    const result = await this.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    return result.result?.value as T;
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitForExpression("document.readyState === 'complete'", "page complete", this.timeoutMs);
  }

  async waitFor<T>(label: string, probe: () => Promise<T | null | undefined | false>, timeoutMs?: number): Promise<T> {
    const deadline = Date.now() + (timeoutMs ?? this.timeoutMs);
    let last: unknown;
    while (Date.now() < deadline) {
      try {
        const value = await probe();
        if (value) return value;
      } catch (error) {
        last = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    throw new Error(`waitFor ${label} timed out${last ? `: ${String(last)}` : ""}`);
  }

  async waitForExpression<T = unknown>(expression: string, label: string, timeoutMs?: number): Promise<T> {
    return this.waitFor<T>(label, async () => {
      const value = await this.evaluate<T>(expression);
      return value ? value : null;
    }, timeoutMs);
  }

  async click(selector: string): Promise<void> {
    const ok = await this.evaluate<boolean>(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return false;
      if (node.scrollIntoView) node.scrollIntoView({block:'center'});
      node.click();
      return true;
    })()`);
    if (!ok) throw new Error(`click: selector not found ${selector}`);
  }

  async setValue(selector: string, value: string): Promise<void> {
    const ok = await this.evaluate<boolean>(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return false;
      node.focus();
      node.value = ${JSON.stringify(value)};
      node.dispatchEvent(new Event('input', { bubbles: true }));
      node.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error(`setValue: selector not found ${selector}`);
  }

  async select(selector: string, value: string): Promise<void> {
    await this.setValue(selector, value);
  }

  async pressKey(key: string, code = key, vk = 0): Promise<void> {
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: vk,
    });
  }

  async text(selector: string): Promise<string> {
    return this.evaluate<string>(
      `(() => String((document.querySelector(${JSON.stringify(selector)}) || {}).textContent || ''))()`,
    );
  }

  async has(selector: string): Promise<boolean> {
    return this.evaluate<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`);
  }

  async close(): Promise<void> {
    try {
      await this.send("Page.close");
    } catch {
      /* target may already be closed */
    }
  }
}

export async function launchChromiumCdp(
  options: ChromiumCdpOptions = {},
): Promise<ChromiumCdpSession> {
  const binary = findChromiumBinary(options.chromiumPath);
  const timeoutMs = options.timeoutMs ?? 45_000;
  const baseTemp = options.tempRoot ?? (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());
  const profileDir = mkdtempSync(join(baseTemp, "cortex-chromium-"));
  const viewport = options.viewport ?? { width: 1280, height: 800 };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "DBUS_SESSION_BUS_ADDRESS") continue;
    env[key] = value;
  }
  const child = Bun.spawn({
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
      "--disable-sync",
      "--remote-debugging-port=0",
      "--remote-allow-origins=*",
      `--user-data-dir=${profileDir}`,
      `--window-size=${viewport.width},${viewport.height}`,
      "about:blank",
    ],
    cwd: profileDir,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const pid = child.pid;
  let wsEndpoint = "";
  try {
    const portFile = join(profileDir, "DevToolsActivePort");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Chromium exited before CDP ready (${child.exitCode})`);
      if (existsSync(portFile)) {
        const lines = readFileSync(portFile, "utf8").split("\n").map((line) => line.trim());
        const port = Number(lines[0]);
        const path = lines[1] ?? "";
        if (Number.isFinite(port) && port > 0 && path) {
          wsEndpoint = `ws://127.0.0.1:${port}${path}`;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!wsEndpoint) throw new Error("Chromium DevToolsActivePort did not appear");
  } catch (error) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    rmSync(profileDir, { recursive: true, force: true });
    throw error;
  }
  let connection: CdpConnection | null = null;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (connection) {
      try {
        connection.send("Browser.close").catch(() => undefined);
      } catch {
        /* ignore */
      }
      connection.close();
      connection = null;
    }
    if (pid) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* already gone */
      }
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && child.exitCode === null) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (child.exitCode === null) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  };
  const session: ChromiumCdpSession = {
    pid,
    profileDir,
    wsEndpoint,
    async newPage(url?: string): Promise<CdpPage> {
      if (!connection) connection = await CdpConnection.connect(wsEndpoint, timeoutMs);
      const created = await connection.send<{ targetId?: string }>("Target.createTarget", {
        url: url ?? "about:blank",
      });
      if (!created.targetId) throw new Error("Target.createTarget returned no targetId");
      const attached = await connection.send<{ sessionId?: string }>("Target.attachToTarget", {
        targetId: created.targetId,
        flatten: true,
      });
      if (!attached.sessionId) throw new Error("Target.attachToTarget returned no sessionId");
      const page = new CdpPage(connection, attached.sessionId, timeoutMs);
      for (const domain of ["Page", "Runtime", "Log", "Network"]) {
        await page.send(`${domain}.enable`).catch(() => undefined);
      }
      await page.send("Network.setCacheDisabled", { cacheDisabled: true }).catch(() => undefined);
      const blocked = options.blockedUrlPatterns ?? ["*fonts.googleapis.com*", "*fonts.gstatic.com*"];
      if (blocked.length > 0) {
        await page.send("Network.setBlockedURLs", { urls: blocked }).catch(() => undefined);
      }
      if (url) await page.navigate(url);
      return page;
    },
    close,
  };
  return session;
}

export async function withChromiumCdp<T>(
  options: ChromiumCdpOptions | undefined,
  run: (session: ChromiumCdpSession) => Promise<T>,
): Promise<T> {
  const session = await launchChromiumCdp(options ?? {});
  try {
    return await run(session);
  } finally {
    await session.close();
  }
}
