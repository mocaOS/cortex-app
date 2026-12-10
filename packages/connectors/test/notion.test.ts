/**
 * Notion connector against a hermetic mock server.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of the Notion API
 * the connector uses (`POST /v1/search`, `GET /v1/blocks/<id>/children`,
 * `GET /v1/users/me`), including cursor pagination, auth headers, archived /
 * trashed results, nested block children and configurable latency — so the
 * tests exercise the real HTTP, pagination and abort paths, not a stubbed
 * `fetch`.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  abortConnectorSync,
  isConnectorSyncActive,
  syncConnectorSource,
} from "../src/index.ts";
import {
  createNotionPlugin,
  extractNotionTitle,
  normalizeNotionBaseUrl,
  normalizeNotionPageId,
  notionPlugin,
  parseNotionIdList,
  parseNotionMaxPages,
  renderNotionBlocks,
  renderNotionRichText,
} from "../src/notion.ts";
import type { NotionConfig } from "../src/notion.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

const PAGE_A = "11111111-1111-1111-1111-111111111111";
const PAGE_A_ID = "11111111111111111111111111111111";
const PAGE_B = "22222222-2222-2222-2222-222222222222";
const PAGE_B_ID = "22222222222222222222222222222222";
const PAGE_C = "33333333-3333-3333-3333-333333333333";
const PAGE_C_ID = "33333333333333333333333333333333";
const PAGE_D = "44444444-4444-4444-4444-444444444444";
const PAGE_D_ID = "44444444444444444444444444444444";

// ---------------------------------------------------------------------------
// Mock Notion API
// ---------------------------------------------------------------------------

interface MockBlock {
  id: string;
  type: string;
  has_children?: boolean;
  children?: MockBlock[];
  [key: string]: unknown;
}

interface MockPage {
  id: string;
  title: string;
  object: "page" | "database";
  lastEditedTime: string;
  createdTime: string;
  archived: boolean;
  inTrash: boolean;
  parent?: Record<string, unknown>;
  blocks: MockBlock[];
}

interface MockState {
  token: string;
  userName: string;
  pages: MockPage[];
  /** Children of nested blocks, keyed by block id. */
  children: Map<string, MockBlock[]>;
  /** Results returned per search page (independent of the requested size). */
  searchPageSize: number;
  /** Blocks returned per children page. */
  blockPageSize: number;
  usersMeStatus?: number;
  searchStatus?: number;
  delayMs: number;
  requests: string[];
  searchCursors: Array<string | undefined>;
  searchBodies: Array<Record<string, unknown>>;
}

interface MockServer {
  state: MockState;
  baseUrl: string;
  close: () => void;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

let blockSeq = 0;

function rich(
  text: string,
  annotations: Record<string, boolean> = {},
  href: string | null = null,
): Record<string, unknown> {
  return {
    type: "text",
    plain_text: text,
    text: { content: text, link: href === null ? null : { url: href } },
    annotations: {
      bold: false,
      italic: false,
      strikethrough: false,
      underline: false,
      code: false,
      color: "default",
      ...annotations,
    },
    href,
  };
}

function block(
  type: string,
  payload: Record<string, unknown>,
  options: { id?: string; children?: MockBlock[] } = {},
): MockBlock {
  blockSeq += 1;
  const out: MockBlock = {
    object: "block",
    id: options.id ?? `block-${blockSeq}`,
    type,
    [type]: payload,
  };
  if (options.children !== undefined) {
    out.has_children = true;
    out.children = options.children;
  }
  return out;
}

function paragraph(text: string): MockBlock {
  return block("paragraph", { rich_text: [rich(text)] });
}

function page(input: {
  id: string;
  title: string;
  object?: "page" | "database";
  lastEditedTime?: string;
  createdTime?: string;
  archived?: boolean;
  inTrash?: boolean;
  parent?: Record<string, unknown>;
  blocks?: MockBlock[];
}): MockPage {
  return {
    id: input.id,
    title: input.title,
    object: input.object ?? "page",
    lastEditedTime: input.lastEditedTime ?? "2024-03-01T10:00:00.000Z",
    createdTime: input.createdTime ?? "2024-03-01T09:00:00.000Z",
    archived: input.archived ?? false,
    inTrash: input.inTrash ?? false,
    ...(input.parent !== undefined ? { parent: input.parent } : {}),
    blocks: input.blocks ?? [],
  };
}

function pageRecord(target: MockPage): Record<string, unknown> {
  const record: Record<string, unknown> = {
    object: target.object,
    id: target.id,
    created_time: target.createdTime,
    last_edited_time: target.lastEditedTime,
    archived: target.archived,
    in_trash: target.inTrash,
    url: `https://www.notion.so/${normalizeNotionPageId(target.id)}`,
    parent: target.parent ?? { type: "workspace", workspace: true },
  };
  if (target.object === "database") {
    record.title = [rich(target.title)];
  } else {
    record.properties = {
      Name: { id: "title", type: "title", title: [rich(target.title)] },
    };
  }
  return record;
}

function registerPageChildren(state: MockState, target: MockPage): void {
  state.children.set(target.id, target.blocks);
  const walk = (blocks: readonly MockBlock[]): void => {
    for (const child of blocks) {
      if (child.children !== undefined) {
        state.children.set(child.id, child.children);
        walk(child.children);
      }
    }
  };
  walk(target.blocks);
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    token: "ntn_good_token_value",
    userName: "Cortex Bot",
    pages: [],
    children: new Map(),
    searchPageSize: 100,
    blockPageSize: 100,
    delayMs: 0,
    requests: [],
    searchCursors: [],
    searchBodies: [],
    ...overrides,
  };
  for (const target of state.pages) registerPageChildren(state, target);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      state.requests.push(`${url.pathname}${url.search}`);
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      const authorization = request.headers.get("authorization") ?? "";
      if (authorization !== `Bearer ${state.token}`) {
        return json({ object: "error", code: "unauthorized", message: "Invalid token." }, 401);
      }
      if (request.headers.get("notion-version") !== "2022-06-28") {
        return json({ object: "error", code: "validation_error", message: "Bad version." }, 400);
      }

      if (url.pathname === "/v1/users/me") {
        if (state.usersMeStatus !== undefined) {
          return json({ object: "error", message: "mock users/me failure" }, state.usersMeStatus);
        }
        return json({
          object: "user",
          id: "user-1",
          name: state.userName,
          type: "bot",
          bot: {
            owner: { type: "workspace", workspace: true },
            workspace_name: "Cortex Workspace",
          },
        });
      }

      if (url.pathname === "/v1/search" && request.method === "POST") {
        const payload = (await request.json()) as Record<string, unknown>;
        state.searchBodies.push(payload);
        state.searchCursors.push(
          typeof payload.start_cursor === "string" ? payload.start_cursor : undefined,
        );
        if (state.searchStatus !== undefined) {
          return json({ object: "error", message: "mock search failure" }, state.searchStatus);
        }
        const filter = asRecord(payload.filter);
        let items = state.pages.slice();
        if (filter?.value === "page") {
          items = items.filter((entry) => entry.object === "page");
        }
        items.sort((a, b) => Date.parse(b.lastEditedTime) - Date.parse(a.lastEditedTime));
        const pageSize = state.searchPageSize > 0 ? state.searchPageSize : 100;
        const requested =
          typeof payload.start_cursor === "string" ? Number(payload.start_cursor) : 0;
        const start = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 0;
        const results = items.slice(start, start + pageSize);
        const nextOffset = start + pageSize < items.length ? String(start + pageSize) : null;
        return json({
          object: "list",
          results: results.map(pageRecord),
          next_cursor: nextOffset,
          has_more: nextOffset !== null,
          type: "page_or_database",
          page_or_database: {},
        });
      }

      const blockMatch = /^\/v1\/blocks\/([^/]+)\/children$/.exec(url.pathname);
      if (blockMatch) {
        const id = decodeURIComponent(blockMatch[1] as string);
        const owningPage = state.pages.find((entry) => entry.id === id);
        const blocks = owningPage ? owningPage.blocks : (state.children.get(id) ?? []);
        const pageSize = state.blockPageSize > 0 ? state.blockPageSize : 100;
        const requested = Number(url.searchParams.get("start_cursor") ?? "0");
        const start = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 0;
        const results = blocks.slice(start, start + pageSize);
        const nextOffset = start + pageSize < blocks.length ? String(start + pageSize) : null;
        return json({
          object: "list",
          results,
          next_cursor: nextOffset,
          has_more: nextOffset !== null,
          type: "block",
          block: {},
        });
      }

      return json({ object: "error", code: "not_found", message: "not found" }, 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, baseUrl, close };
}

function engineSetup(
  mock: MockServer,
  config: NotionConfig,
  secrets: Record<string, string> = { token: mock.state.token },
) {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:notion", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("notion-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createNotionPlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "notion",
    scopeId,
    name: "Notion",
    config: config as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

function runSync(harness: ReturnType<typeof engineSetup>, signal?: AbortSignal) {
  return syncConnectorSource({
    engine: harness.engine,
    signer: harness.human,
    store: harness.store,
    registry: harness.registry,
    sourceId: harness.source.id,
    ...(signal !== undefined ? { signal } : {}),
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("Notion config helpers", () => {
  test("base URLs are normalized and validated", () => {
    expect(normalizeNotionBaseUrl(undefined)).toBe("https://api.notion.com");
    expect(normalizeNotionBaseUrl("https://api.notion.com/")).toBe("https://api.notion.com");
    expect(normalizeNotionBaseUrl("http://127.0.0.1:9000/proxy/")).toBe(
      "http://127.0.0.1:9000/proxy",
    );
    expect(() => normalizeNotionBaseUrl("ftp://notion.example.org")).toThrow(/http:\/\//);
    expect(() => normalizeNotionBaseUrl("notion.example.org")).toThrow(/http:\/\//);
    expect(() => normalizeNotionBaseUrl("https://host/?q=1")).toThrow(/query/);
  });

  test("page id lists normalize, de-duplicate and reject junk", () => {
    expect(parseNotionIdList(undefined)).toEqual([]);
    expect(parseNotionIdList("")).toEqual([]);
    expect(parseNotionIdList("11111111-1111-1111-1111-111111111111, 22222222-2222-2222-2222-222222222222")).toEqual([
      PAGE_A_ID,
      PAGE_B_ID,
    ]);
    expect(parseNotionIdList([PAGE_A, PAGE_A_ID, " "])).toEqual([PAGE_A_ID]);
    expect(normalizeNotionPageId(PAGE_A)).toBe(PAGE_A_ID);
    expect(() => normalizeNotionPageId("not a page id")).toThrow(/not a valid Notion page id/);
    expect(() => parseNotionIdList("!!!")).toThrow(/not a valid Notion page id/);
  });

  test("validateConfig accepts defaults and rejects secrets and invalid values", () => {
    expect(() => notionPlugin.validateConfig({})).not.toThrow();
    expect(() =>
      notionPlugin.validateConfig({
        baseUrl: "http://127.0.0.1:9000",
        rootPageIds: PAGE_A,
        includeDatabases: false,
        maxPages: 25,
      }),
    ).not.toThrow();

    expect(() =>
      notionPlugin.validateConfig({ token: "ntn_plaintext" } as unknown as NotionConfig),
    ).toThrow(/token must be supplied in secrets, not config/);
    expect(() =>
      notionPlugin.validateConfig({ integrationToken: "ntn_plaintext" } as unknown as NotionConfig),
    ).toThrow(/integrationToken must be supplied in secrets, not config/);
    expect(() =>
      notionPlugin.validateConfig({ apiKey: "secret" } as unknown as NotionConfig),
    ).toThrow(/apiKey must be supplied in secrets, not config/);
    expect(() =>
      notionPlugin.validateConfig({ baseUrl: "ftp://host" } as NotionConfig),
    ).toThrow(/http:\/\//);
    expect(() =>
      notionPlugin.validateConfig({ baseUrl: "https://host/?q=1" }),
    ).toThrow(/query/);
    expect(() => notionPlugin.validateConfig({ maxPages: 0 })).toThrow(/positive integer/);
    expect(() => notionPlugin.validateConfig({ maxPages: 1.5 })).toThrow(/positive integer/);
    expect(parseNotionMaxPages(undefined)).toBe(500);
    expect(parseNotionMaxPages(25)).toBe(25);
    expect(parseNotionMaxPages(99_999)).toBe(5_000);
    // Untouched empty form fields are tolerated.
    expect(() =>
      notionPlugin.validateConfig({ token: "" } as unknown as NotionConfig),
    ).not.toThrow();
  });

  test("Markdown renderers cover annotations and block types", () => {
    const markdown = renderNotionBlocks([
      { object: "block", id: "h", type: "heading_1", heading_1: { rich_text: [rich("Title")] } },
      {
        object: "block",
        id: "p",
        type: "paragraph",
        paragraph: {
          rich_text: [
            rich("bold", { bold: true }),
            rich(" "),
            rich("italic", { italic: true }),
            rich(" "),
            rich("code", { code: true }),
            rich(" "),
            rich("docs", {}, "https://example.com/docs"),
          ],
        },
      },
      {
        object: "block",
        id: "todo",
        type: "to_do",
        to_do: { rich_text: [rich("Task")], checked: true },
      },
      {
        object: "block",
        id: "code",
        type: "code",
        code: { rich_text: [rich("let x = 1;")], language: "typescript" },
      },
      { object: "block", id: "rule", type: "divider", divider: {} },
    ]);
    expect(markdown).toContain("# Title");
    expect(markdown).toContain("**bold**");
    expect(markdown).toContain("*italic*");
    expect(markdown).toContain("`code`");
    expect(markdown).toContain("[docs](https://example.com/docs)");
    expect(markdown).toContain("- [x] Task");
    expect(markdown).toContain("```typescript");
    expect(markdown).toContain("let x = 1;");
    expect(markdown).toContain("---");

    expect(
      renderNotionRichText([
        { plain_text: "strike", annotations: { strikethrough: true } },
        { plain_text: "link", annotations: {}, href: "https://example.com" },
      ]),
    ).toBe("~~strike~~[link](https://example.com)");
    expect(
      extractNotionTitle({
        object: "page",
        properties: { Name: { type: "title", title: [rich("Real title")] } },
      }),
    ).toBe("Real title");
  });
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

describe("Notion verify", () => {
  test("reports the authenticated bot name", async () => {
    const mock = startMock({ userName: "Cortex Workspace Bot" });
    const plugin = createNotionPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify({ baseUrl: mock.baseUrl }, { token: mock.state.token });
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.message).toBe("Connected to Notion (Cortex Workspace Bot)");
    expect(mock.state.requests).toContain("/v1/users/me");
  });

  test("maps 401 and 403 to plain-language rejections", async () => {
    const mock = startMock();
    const plugin = createNotionPlugin({ timeoutMs: 5_000 });

    const rejected = await plugin.verify({ baseUrl: mock.baseUrl }, { token: "ntn_wrong_token" });
    expect(rejected.ok).toBe(false);
    expect(rejected.statusCode).toBe(401);
    expect(rejected.message).toBe("Notion rejected the integration token (HTTP 401).");
    expect(rejected.message).not.toContain("ntn_wrong_token");

    const forbidden = startMock({ usersMeStatus: 403 });
    const denied = await plugin.verify({ baseUrl: forbidden.baseUrl }, { token: mock.state.token });
    expect(denied.ok).toBe(false);
    expect(denied.statusCode).toBe(403);
    expect(denied.message).toMatch(/denied access/);
  });

  test("network errors never echo the token", async () => {
    const plugin = createNotionPlugin({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        throw new Error("connect ECONNREFUSED with token ntn_secret_token_value");
      }) as unknown as typeof fetch,
    });
    const result = await plugin.verify(
      { baseUrl: "http://127.0.0.1:9" },
      { token: "ntn_secret_token_value" },
    );
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("ntn_secret_token_value");
    expect(result.message).toContain("***");
  });
});

// ---------------------------------------------------------------------------
// Delta sync
// ---------------------------------------------------------------------------

describe("Notion delta sync", () => {
  test("initial sync paginates search and blocks and renders Markdown", async () => {
    const nestedBullet = block("bulleted_list_item", { rich_text: [rich("Nested bullet")] });
    const toggleChild = paragraph("Inside toggle");
    const tableRows = [
      block("table_row", { cells: [[rich("Name")], [rich("Value")]] }),
      block("table_row", { cells: [[rich("Owner")], [rich("Ada")]] }),
    ];
    const pageABlocks: MockBlock[] = [
      block("heading_1", { rich_text: [rich("Project Alpha")] }),
      block("heading_2", { rich_text: [rich("Overview")] }),
      block("heading_3", { rich_text: [rich("Details")] }),
      block("paragraph", {
        rich_text: [
          rich("bold", { bold: true }),
          rich(" and "),
          rich("inline", { code: true }),
          rich(" with "),
          rich("docs", {}, "https://example.com/docs"),
        ],
      }),
      block("bulleted_list_item", { rich_text: [rich("Bullet one")] }, { children: [nestedBullet] }),
      block("numbered_list_item", { rich_text: [rich("Numbered one")] }),
      block("to_do", { rich_text: [rich("Todo open")], checked: false }),
      block("to_do", { rich_text: [rich("Todo done")], checked: true }),
      block("quote", { rich_text: [rich("Quoted requirement")] }),
      block("callout", { rich_text: [rich("Callout note")], icon: { type: "emoji", emoji: "💡" } }),
      block("code", { rich_text: [rich("const answer = 42;")], language: "typescript" }),
      block("divider", {}),
      block("table", { table_width: 2, has_column_header: true, has_row_header: false }, { children: tableRows }),
      block("bookmark", { url: "https://example.com/spec", caption: [rich("Spec link")] }),
      block("toggle", { rich_text: [rich("Toggle details")] }, { children: [toggleChild] }),
    ];
    const mock = startMock({
      searchPageSize: 1,
      blockPageSize: 4,
      pages: [
        page({
          id: PAGE_A,
          title: "Project Alpha",
          lastEditedTime: "2024-03-05T09:00:00.000Z",
          blocks: pageABlocks,
        }),
        page({
          id: PAGE_B,
          title: "Second page",
          lastEditedTime: "2024-03-04T09:00:00.000Z",
          blocks: [paragraph("Second page body marker")],
        }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    const result = await runSync(harness);

    expect(result.itemsUpserted).toBe(2);
    expect(result.evidenceCount).toBeGreaterThanOrEqual(2);

    // Search pagination: two windows, the second carrying a start_cursor.
    expect(mock.state.searchCursors.length).toBeGreaterThanOrEqual(2);
    expect(mock.state.searchCursors[0]).toBeUndefined();
    expect(mock.state.searchCursors[1]).toBe("1");
    // Block pagination for the 15 top-level blocks (4 per window).
    expect(
      mock.state.requests.some(
        (url) => url.startsWith(`/v1/blocks/${PAGE_A}/children`) && url.includes("start_cursor="),
      ),
    ).toBe(true);

    const uriA = `notion://pages/${PAGE_A_ID}`;
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uriA, 500);
    expect(records.length).toBeGreaterThan(0);
    const content = records.map((record) => record.content ?? "").join("\n");
    expect(content).toContain("# Project Alpha");
    expect(content).toContain("## Overview");
    expect(content).toContain("### Details");
    expect(content).toContain("**bold**");
    expect(content).toContain("`inline`");
    expect(content).toContain("[docs](https://example.com/docs)");
    expect(content).toContain("- Bullet one");
    expect(content).toContain("Nested bullet");
    expect(content).toContain("1. Numbered one");
    expect(content).toContain("- [ ] Todo open");
    expect(content).toContain("- [x] Todo done");
    expect(content).toContain("> Quoted requirement");
    expect(content).toContain("Callout note");
    expect(content).toContain("```typescript");
    expect(content).toContain("const answer = 42;");
    expect(content).toContain("---");
    expect(content).toContain("| Name | Value |");
    expect(content).toContain("| --- | --- |");
    expect(content).toContain("| Owner | Ada |");
    expect(content).toContain("[Spec link](https://example.com/spec)");
    expect(content).toContain("<summary>Toggle details</summary>");
    expect(content).toContain("Inside toggle");

    expect(records[0]?.validAt).toBe(Date.parse("2024-03-05T09:00:00.000Z"));
    expect(records[0]?.sourceClass).toBe("notion");
    const metadata = records[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe(PAGE_A_ID);
    expect(metadata.pageId).toBe(PAGE_A_ID);
    expect(metadata.notionObject).toBe("page");

    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.documentCount).toBe(2);
    const cursor = harness.store.getCursor(harness.source.id);
    expect(Object.keys(cursor.itemHashes).sort()).toEqual([PAGE_A_ID, PAGE_B_ID].sort());
    expect(cursor.cursor).toBe("2024-03-05T09:00:00.000Z");
    expect(harness.engine.listEvidenceBySource(harness.scopeId, `notion://pages/${PAGE_B_ID}`, 50).length).toBeGreaterThan(0);
  });

  test("incremental sync skips unchanged pages and updates modified ones", async () => {
    const mock = startMock({
      pages: [
        page({
          id: PAGE_A,
          title: "Stable page",
          lastEditedTime: "2024-03-05T09:00:00.000Z",
          blocks: [paragraph("Stable marker")],
        }),
        page({
          id: PAGE_B,
          title: "Changed page",
          lastEditedTime: "2024-03-04T09:00:00.000Z",
          blocks: [paragraph("old changed marker")],
        }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    const first = await runSync(harness);
    expect(first.itemsUpserted).toBe(2);
    const cursorAfterFirst = harness.store.getCursor(harness.source.id);
    expect(cursorAfterFirst.cursor).toBe("2024-03-05T09:00:00.000Z");

    mock.state.requests = [];
    const second = await runSync(harness);
    expect(second.itemsUpserted).toBe(0);
    expect(second.itemsSkipped).toBe(2);
    expect(second.evidenceCount).toBe(0);
    // Unchanged pages never re-read their block trees.
    expect(mock.state.requests.filter((url) => url.startsWith("/v1/blocks/"))).toHaveLength(0);
    expect(harness.store.getCursor(harness.source.id).cursor).toBe("2024-03-05T09:00:00.000Z");

    // Advance PAGE_B's edit time and change its body.
    mock.state.pages[1]!.lastEditedTime = "2024-03-06T10:00:00.000Z";
    mock.state.pages[1]!.blocks = [paragraph("new changed marker")];
    mock.state.requests = [];
    const third = await runSync(harness);
    expect(third.itemsUpserted).toBe(1);
    expect(third.itemsSkipped).toBe(1);
    expect(
      mock.state.requests.some((url) => url.startsWith(`/v1/blocks/${PAGE_B}/children`)),
    ).toBe(true);
    expect(
      mock.state.requests.some((url) => url.startsWith(`/v1/blocks/${PAGE_A}/children`)),
    ).toBe(false);

    const uriB = `notion://pages/${PAGE_B_ID}`;
    const updated = harness.engine.listEvidenceBySource(harness.scopeId, uriB, 500);
    expect(updated.some((record) => record.content?.includes("new changed marker"))).toBe(true);
    expect(updated.some((record) => record.content?.includes("old changed marker"))).toBe(false);
    expect(harness.store.getCursor(harness.source.id).cursor).toBe("2024-03-06T10:00:00.000Z");
  });

  test("archived and removed pages are retracted while siblings survive", async () => {
    const mock = startMock({
      pages: [
        page({
          id: PAGE_A,
          title: "Keep page",
          lastEditedTime: "2024-03-05T09:00:00.000Z",
          blocks: [paragraph("kept page unique marker")],
        }),
        page({
          id: PAGE_B,
          title: "Archive page",
          lastEditedTime: "2024-03-04T09:00:00.000Z",
          blocks: [paragraph("archived page unique marker")],
        }),
        page({
          id: PAGE_C,
          title: "Remove page",
          lastEditedTime: "2024-03-03T09:00:00.000Z",
          blocks: [paragraph("removed page unique marker")],
        }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    await runSync(harness);
    const uriA = `notion://pages/${PAGE_A_ID}`;
    const uriB = `notion://pages/${PAGE_B_ID}`;
    const uriC = `notion://pages/${PAGE_C_ID}`;
    const beforeA = harness.engine.listEvidenceBySource(harness.scopeId, uriA, 500);
    expect(beforeA.length).toBeGreaterThan(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uriB, 500).length).toBeGreaterThan(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uriC, 500).length).toBeGreaterThan(0);

    // PAGE_B is explicitly archived; PAGE_C disappears from search entirely.
    mock.state.pages[1]!.archived = true;
    mock.state.pages = mock.state.pages.filter((entry) => entry.id !== PAGE_C);

    const result = await runSync(harness);
    expect(result.itemsDeleted).toBe(2);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uriB, 500)).toHaveLength(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uriC, 500)).toHaveLength(0);
    expect(
      harness.engine.listEvidenceBySource(harness.scopeId, uriA, 500).map((record) => record.id).sort(),
    ).toEqual(beforeA.map((record) => record.id).sort());
    expect(harness.store.getCursor(harness.source.id).itemHashes).toEqual({
      [PAGE_A_ID]: harness.store.getCursor(harness.source.id).itemHashes[PAGE_A_ID] as string,
    });

    const recalled = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "removed page unique marker",
      k: 5,
    });
    expect(recalled.items.some((item) => item.content.includes("removed page unique marker"))).toBe(false);
    expect(
      (await harness.engine.recall({ scopeId: harness.scopeId, query: "kept page unique marker", k: 5 })).items.some(
        (item) => item.content.includes("kept page unique marker"),
      ),
    ).toBe(true);
  });

  test("rootPageIds scopes to matching pages and their children", async () => {
    const mock = startMock({
      pages: [
        page({
          id: PAGE_A,
          title: "Root",
          lastEditedTime: "2024-03-05T09:00:00.000Z",
          blocks: [paragraph("root marker")],
        }),
        page({
          id: PAGE_B,
          title: "Child of root",
          lastEditedTime: "2024-03-04T09:00:00.000Z",
          parent: { type: "page_id", page_id: PAGE_A },
          blocks: [paragraph("child marker")],
        }),
        page({
          id: PAGE_C,
          title: "Unrelated",
          lastEditedTime: "2024-03-03T09:00:00.000Z",
          blocks: [paragraph("unrelated marker")],
        }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl, rootPageIds: PAGE_A });
    const result = await runSync(harness);
    expect(result.itemsUpserted).toBe(2);
    const ids = Object.keys(harness.store.getCursor(harness.source.id).itemHashes).sort();
    expect(ids).toEqual([PAGE_A_ID, PAGE_B_ID].sort());
    expect(harness.engine.listEvidenceBySource(harness.scopeId, `notion://pages/${PAGE_C_ID}`, 50)).toHaveLength(0);
  });

  test("includeDatabases=false filters databases upstream", async () => {
    const mock = startMock({
      pages: [
        page({
          id: PAGE_A,
          title: "A page",
          lastEditedTime: "2024-03-05T09:00:00.000Z",
          blocks: [paragraph("page marker")],
        }),
        page({
          id: PAGE_D,
          title: "A database",
          object: "database",
          lastEditedTime: "2024-03-04T09:00:00.000Z",
          blocks: [paragraph("database marker")],
        }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl, includeDatabases: false });
    const result = await runSync(harness);
    expect(result.itemsUpserted).toBe(1);
    expect(mock.state.searchBodies[0]?.filter).toEqual({ property: "object", value: "page" });
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual([PAGE_A_ID]);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, `notion://pages/${PAGE_D_ID}`, 50)).toHaveLength(0);
  });

  test("abort mid-sync leaves the cursor untouched", async () => {
    const pages = Array.from({ length: 8 }, (_value, index) =>
      page({
        id: `5555555${index}-5555-5555-5555-555555555555`,
        title: `Page ${index + 1}`,
        lastEditedTime: `2024-05-0${(index % 9) + 1}T10:00:00.000Z`,
        blocks: [paragraph(`page ${index + 1} marker`)],
      }),
    );
    const mock = startMock({ pages, searchPageSize: 1, delayMs: 25 });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    const controller = new AbortController();
    const running = runSync(harness, controller.signal);
    await waitFor(() => isConnectorSyncActive(harness.source.id));
    await waitFor(() => mock.state.requests.length > 0);
    controller.abort();

    let error: unknown;
    try {
      await running;
    } catch (caught) {
      error = caught;
    }
    expect((error as CortexError).code).toBe("aborted");
    expect(isConnectorSyncActive(harness.source.id)).toBe(false);
    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).toBe("Sync aborted");
    expect(harness.store.getCursor(harness.source.id).itemHashes).toEqual({});
    expect(abortConnectorSync(harness.source.id, harness.store)).toBe(false);
  });

  test("secrets never appear in stored config, errors or evidence", async () => {
    const goodToken = "ntn_good_token_value";
    const mock = startMock({
      token: goodToken,
      pages: [
        page({
          id: PAGE_A,
          title: "Secret-safe page",
          lastEditedTime: "2024-03-05T09:00:00.000Z",
          blocks: [paragraph("secret safe marker")],
        }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl }, { token: goodToken });
    await runSync(harness);

    // Stored config exposes no plaintext credential; evidence never carries it.
    expect(JSON.stringify(harness.store.get(harness.source.id))).not.toContain(goodToken);
    expect(JSON.stringify(harness.store.getCursor(harness.source.id))).not.toContain(goodToken);
    const records = harness.engine.listEvidenceBySource(
      harness.scopeId,
      `notion://pages/${PAGE_A_ID}`,
      500,
    );
    expect(records.length).toBeGreaterThan(0);
    expect(JSON.stringify(records)).not.toContain(goodToken);

    // Verify output never echoes a rejected token.
    const plugin = createNotionPlugin({ timeoutMs: 5_000 });
    const badToken = "ntn_revoked_secret_value";
    const verified = await plugin.verify({ baseUrl: mock.baseUrl }, { token: badToken });
    expect(verified.ok).toBe(false);
    expect(verified.statusCode).toBe(401);
    expect(verified.message).not.toContain(badToken);

    // A failing sync scrubs the token from the thrown error and the stored row.
    const revoked = harness.store.create({
      pluginId: "notion",
      scopeId: harness.scopeId,
      name: "Notion revoked",
      config: { baseUrl: mock.baseUrl } as unknown as Record<string, unknown>,
      secrets: { token: badToken },
      autoSyncMinutes: 0,
    });
    let error: unknown;
    try {
      await syncConnectorSource({
        engine: harness.engine,
        signer: harness.human,
        store: harness.store,
        registry: harness.registry,
        sourceId: revoked.id,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as Error).message).toContain("rejected the integration token");
    expect((error as Error).message).not.toContain(badToken);
    const revokedRow = harness.store.get(revoked.id);
    expect(revokedRow?.lastStatus).toBe("error");
    expect(revokedRow?.lastError).toContain("rejected the integration token");
    expect(revokedRow?.lastError).not.toContain(badToken);
  });
});
