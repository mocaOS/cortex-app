/**
 * Slack connector against a hermetic mock Slack Web API.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of the Slack Web API
 * the connector uses:
 *
 * - `/api/auth.test`,
 * - `/api/users.list` (cursor paginated, `missing_scope` switchable),
 * - `/api/conversations.list` (types filter, cursor paginated),
 * - `/api/conversations.history` (newest first, `oldest` window, tombstones),
 * - `/api/conversations.replies` (root first, then replies oldest first).
 *
 * Slack's real quirk is modelled instead of stubbed away: an auth failure is
 * `HTTP 200 { ok: false, error: "invalid_auth" }`, and `conversations.history`
 * with `oldest` does **not** return a thread root whose own `ts` predates the
 * window — that is exactly why the connector re-reads remembered thread roots.
 */

import { createHash } from "node:crypto";

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import { ConnectorRegistry, ConnectorSourceStore, syncConnectorSource } from "../src/index.ts";
import type { ConnectorDeltaEvent, ConnectorSyncCursor } from "../src/index.ts";
import {
  DEFAULT_SLACK_BASE_URL,
  DEFAULT_SLACK_MAX_MESSAGES_PER_CHANNEL,
  MAX_THREAD_REFRESH_PER_CHANNEL,
  createSlackPlugin,
  parseSlackChannelIds,
  parseSlackMaxMessagesPerChannel,
  slackPlugin,
} from "../src/slack.ts";
import type { SlackConfig } from "../src/slack.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

// ---------------------------------------------------------------------------
// Mock Slack
// ---------------------------------------------------------------------------

const BASE_TS = 1_717_584_600; // 2024-06-05T08:10:00Z

/** A Slack `ts` (`"<epoch>.<micros>"`) `offsetSeconds` after the fixture base. */
function ts(offsetSeconds: number, micros = 100): string {
  return `${BASE_TS + offsetSeconds}.${micros.toString().padStart(6, "0")}`;
}

interface MockUser {
  id: string;
  name: string;
  display: string;
}

interface MockMessage {
  ts: string;
  text: string;
  user?: string;
  botId?: string;
  subtype?: string;
  threadTs?: string;
  deletedTs?: string;
}

interface MockChannel {
  id: string;
  name: string;
  isPrivate: boolean;
  isArchived: boolean;
  messages: MockMessage[];
}

interface HistoryCall {
  channel: string;
  oldest?: string;
  inclusive: boolean;
}

interface RepliesCall {
  channel: string;
  ts: string;
}

interface MockState {
  token: string;
  team: string;
  user: string;
  users: MockUser[];
  channels: MockChannel[];
  /** Server-side page size, lower than the requested limit to force pagination. */
  pageSize: number;
  delayMs: number;
  usersScopeMissing: boolean;
  channelsScopeMissing: boolean;
  leakyErrorOnce: boolean;
  rateLimitAuthOnce: boolean;
  requests: string[];
  historyCalls: HistoryCall[];
  repliesCalls: RepliesCall[];
  authorizations: string[];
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

function envelopeError(error: string, status = 200): Response {
  return json({ ok: false, error }, status);
}

interface Page<T> {
  items: T[];
  next?: string;
}

/** Cursor pagination that resembles Slack's opaque `next_cursor`. */
function page<T>(items: T[], cursorParam: string | null, limit: number): Page<T> {
  const offset = cursorParam === null ? 0 : Number(cursorParam.split(":").pop() ?? "0") || 0;
  const size = Math.max(1, Math.min(limit, 1_000));
  const items_ = items.slice(offset, offset + size);
  const end = offset + items_.length;
  return end < items.length ? { items: items_, next: `page:${end}` } : { items: items_ };
}

function requestedLimit(url: URL, fallback = 200): number {
  const raw = Number(url.searchParams.get("limit") ?? String(fallback));
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : fallback;
}

function repliesOf(channel: MockChannel, rootTs: string): MockMessage[] {
  return channel.messages
    .filter((message) => message.threadTs === rootTs && message.ts !== rootTs)
    .sort((left, right) => Number(left.ts) - Number(right.ts));
}

/** Wire shape of a message, including the thread bookkeeping Slack adds to roots. */
function wireMessage(channel: MockChannel, message: MockMessage): Record<string, unknown> {
  const replies = repliesOf(channel, message.ts);
  const latest = replies[replies.length - 1];
  const wire: Record<string, unknown> = { type: "message", ts: message.ts, text: message.text };
  if (message.user !== undefined) wire.user = message.user;
  if (message.botId !== undefined) wire.bot_id = message.botId;
  if (message.subtype !== undefined) wire.subtype = message.subtype;
  if (message.deletedTs !== undefined) wire.deleted_ts = message.deletedTs;
  if (replies.length > 0) {
    wire.reply_count = replies.length;
    wire.thread_ts = message.ts;
    if (latest !== undefined) wire.latest_reply = latest.ts;
  } else if (message.threadTs !== undefined) {
    wire.thread_ts = message.threadTs;
  }
  return wire;
}

function withCursor(body: Record<string, unknown>, result: Page<unknown>): Response {
  if (result.next === undefined) return json({ ...body, has_more: false });
  return json({
    ...body,
    has_more: true,
    response_metadata: { next_cursor: result.next },
  });
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    token: "xoxb-mock-bot-token",
    team: "Cortex Labs",
    user: "cortex-bot",
    users: [],
    channels: [],
    pageSize: 200,
    delayMs: 0,
    usersScopeMissing: false,
    channelsScopeMissing: false,
    leakyErrorOnce: false,
    rateLimitAuthOnce: false,
    requests: [],
    historyCalls: [],
    repliesCalls: [],
    authorizations: [],
    ...overrides,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const method = url.pathname.replace(/^\/api\//, "");
      state.requests.push(`GET ${url.pathname}${url.search}`);

      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      const authorization = request.headers.get("authorization") ?? "";
      state.authorizations.push(authorization);
      // Slack reports an auth failure with HTTP 200 and an `ok: false` envelope.
      if (authorization !== `Bearer ${state.token}`) {
        return envelopeError("invalid_auth");
      }

      if (method === "auth.test") {
        if (state.rateLimitAuthOnce) {
          state.rateLimitAuthOnce = false;
          return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "0" },
          });
        }
        return json({
          ok: true,
          url: `https://${state.team.toLowerCase().replace(/\s+/g, "")}.slack.com/`,
          team: state.team,
          user: state.user,
          team_id: "T0MOCK",
          user_id: "U0MOCK",
        });
      }

      if (method === "users.list") {
        if (state.usersScopeMissing) return envelopeError("missing_scope");
        const members = state.users.map((user) => ({
          id: user.id,
          name: user.name,
          real_name: user.name,
          profile: { display_name: user.display, real_name: user.name },
        }));
        const paged = page(members, url.searchParams.get("cursor"), Math.min(state.pageSize, requestedLimit(url)));
        return withCursor({ ok: true, members: paged.items }, paged);
      }

      if (method === "conversations.list") {
        if (state.channelsScopeMissing) return envelopeError("missing_scope");
        const types = url.searchParams.get("types") ?? "public_channel";
        const includePrivate = types.includes("private_channel");
        const channels = state.channels
          .filter((channel) => !channel.isArchived)
          .filter((channel) => includePrivate || !channel.isPrivate)
          .map((channel) => ({
            id: channel.id,
            name: channel.name,
            is_private: channel.isPrivate,
            is_archived: channel.isArchived,
            is_member: true,
          }));
        const paged = page(channels, url.searchParams.get("cursor"), Math.min(state.pageSize, requestedLimit(url)));
        return withCursor({ ok: true, channels: paged.items }, paged);
      }

      if (method === "conversations.history") {
        const channel = state.channels.find(
          (candidate) => candidate.id === url.searchParams.get("channel"),
        );
        if (channel === undefined) return envelopeError("channel_not_found");
        if (state.leakyErrorOnce) {
          state.leakyErrorOnce = false;
          // An upstream that echoes the credential in its error text.
          return json({ ok: false, error: `fatal_error ${state.token}` }, 500);
        }
        const oldest = url.searchParams.get("oldest") ?? undefined;
        const inclusive = url.searchParams.get("inclusive") === "true";
        state.historyCalls.push({
          channel: channel.id,
          ...(oldest !== undefined ? { oldest } : {}),
          inclusive,
        });
        const roots = channel.messages
          .filter((message) => message.threadTs === undefined || message.threadTs === message.ts)
          .filter((message) => {
            if (oldest === undefined) return true;
            return inclusive
              ? Number(message.ts) >= Number(oldest)
              : Number(message.ts) > Number(oldest);
          })
          .sort((left, right) => Number(right.ts) - Number(left.ts));
        const paged = page(
          roots,
          url.searchParams.get("cursor"),
          Math.min(state.pageSize, requestedLimit(url)),
        );
        return withCursor(
          { ok: true, messages: paged.items.map((message) => wireMessage(channel, message)) },
          paged,
        );
      }

      if (method === "conversations.replies") {
        const channel = state.channels.find(
          (candidate) => candidate.id === url.searchParams.get("channel"),
        );
        if (channel === undefined) return envelopeError("channel_not_found");
        const rootTs = url.searchParams.get("ts") ?? "";
        const root = channel.messages.find((message) => message.ts === rootTs);
        if (root === undefined) return envelopeError("thread_not_found");
        state.repliesCalls.push({ channel: channel.id, ts: rootTs });
        const thread = [root, ...repliesOf(channel, rootTs)];
        const paged = page(
          thread,
          url.searchParams.get("cursor"),
          Math.min(state.pageSize, requestedLimit(url)),
        );
        return withCursor(
          { ok: true, messages: paged.items.map((message) => wireMessage(channel, message)) },
          paged,
        );
      }

      return envelopeError("unknown_method", 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}/api`;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, baseUrl, close };
}

// ---- fixture builders ------------------------------------------------------

function channelFixture(input: {
  id: string;
  name: string;
  isPrivate?: boolean;
  isArchived?: boolean;
  messages?: MockMessage[];
}): MockChannel {
  return {
    id: input.id,
    name: input.name,
    isPrivate: input.isPrivate ?? false,
    isArchived: input.isArchived ?? false,
    messages: input.messages ?? [],
  };
}

function messageFixture(input: {
  ts: string;
  text: string;
  user?: string;
  botId?: string;
  subtype?: string;
  threadTs?: string;
  deletedTs?: string;
}): MockMessage {
  return {
    ts: input.ts,
    text: input.text,
    ...(input.user !== undefined ? { user: input.user } : {}),
    ...(input.botId !== undefined ? { botId: input.botId } : {}),
    ...(input.subtype !== undefined ? { subtype: input.subtype } : {}),
    ...(input.threadTs !== undefined ? { threadTs: input.threadTs } : {}),
    ...(input.deletedTs !== undefined ? { deletedTs: input.deletedTs } : {}),
  };
}

function channelById(state: MockState, channelId: string): MockChannel {
  const channel = state.channels.find((candidate) => candidate.id === channelId);
  if (channel === undefined) throw new Error(`mock channel ${channelId} not found`);
  return channel;
}

function addMockMessage(state: MockState, channelId: string, message: MockMessage): void {
  channelById(state, channelId).messages.push(message);
}

function deleteMockMessage(state: MockState, channelId: string, messageTs: string): void {
  const channel = channelById(state, channelId);
  channel.messages = channel.messages.filter((message) => message.ts !== messageTs);
}

/** Delete a message the way Slack does: a `message_deleted` tombstone. */
function tombstoneMockMessage(state: MockState, channelId: string, deletedTs: string, atTs: string): void {
  addMockMessage(
    state,
    channelId,
    messageFixture({
      ts: atTs,
      text: "This message was deleted.",
      user: "U1",
      subtype: "message_deleted",
      deletedTs,
    }),
  );
}

const WORKSPACE_USERS: MockUser[] = [
  { id: "U1", name: "alice", display: "Alice" },
  { id: "U2", name: "bob", display: "Bob" },
  { id: "U3", name: "cortex-bot", display: "Cortex Bot" },
];

/**
 * A workspace with one human thread, one standalone note, one pure bot message,
 * one bot-authored root with a human reply, one system message and a second
 * channel.
 */
function standardWorkspace(overrides: Partial<MockState> = {}): MockServer {
  const general = channelFixture({
    id: "C_GENERAL",
    name: "general",
    messages: [
      messageFixture({
        ts: ts(0),
        user: "U1",
        text: "Planning the launch <@U2>? Thread root marker.",
      }),
      messageFixture({ ts: ts(1), user: "U2", text: "Yes, Thursday.", threadTs: ts(0) }),
      messageFixture({ ts: ts(2), user: "U1", text: "Great.", threadTs: ts(0) }),
      messageFixture({
        ts: ts(3),
        user: "U3",
        botId: "B1",
        text: "Deployed build 42.",
      }),
      messageFixture({ ts: ts(4), user: "U1", text: "Standalone note about lunch." }),
      messageFixture({
        ts: ts(5),
        user: "U3",
        botId: "B1",
        text: "Bot question: which environment?",
      }),
      messageFixture({ ts: ts(6), user: "U2", text: "Staging.", threadTs: ts(5) }),
      messageFixture({ ts: ts(7), user: "U2", text: "has joined the channel", subtype: "channel_join" }),
    ],
  });
  const random = channelFixture({
    id: "C_RANDOM",
    name: "random",
    messages: [messageFixture({ ts: ts(8), user: "U2", text: "Random chat marker." })],
  });
  return startMock({
    users: WORKSPACE_USERS,
    channels: [general, random],
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

function slackConfig(mock: MockServer, overrides: Partial<SlackConfig> = {}): SlackConfig {
  return { baseUrl: mock.baseUrl, ...overrides };
}

async function collectDelta(options: {
  config: SlackConfig;
  secrets: Record<string, string>;
  cursor: ConnectorSyncCursor;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ConnectorDeltaEvent[]> {
  const plugin = createSlackPlugin({ timeoutMs: options.timeoutMs ?? 5_000 });
  const events: ConnectorDeltaEvent[] = [];
  const signal = options.signal ?? new AbortController().signal;
  for await (const event of plugin.fetchDelta(options.config, options.secrets, options.cursor, signal)) {
    events.push(event);
  }
  return events;
}

function upserts(events: ConnectorDeltaEvent[]): Array<Extract<ConnectorDeltaEvent, { kind: "upsert" }>> {
  return events.filter(
    (event): event is Extract<ConnectorDeltaEvent, { kind: "upsert" }> => event.kind === "upsert",
  );
}

function deletedIds(events: ConnectorDeltaEvent[]): string[] {
  return events
    .filter((event): event is Extract<ConnectorDeltaEvent, { kind: "delete" }> => event.kind === "delete")
    .map((event) => event.externalId)
    .sort();
}

function expectedHash(channelId: string, messageTs: string, markdown: string): string {
  return createHash("sha256").update(`slack-v1|${channelId}|${messageTs}|${markdown}`).digest("hex");
}

function engineSetup(config: SlackConfig, secrets: Record<string, string>) {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:slack", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("slack-test-master-key"));
  const registry = new ConnectorRegistry();
  registry.register(createSlackPlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "slack",
    scopeId,
    name: "Slack",
    config: config as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// 1. Config
// ---------------------------------------------------------------------------

describe("Slack config", () => {
  const plugin = createSlackPlugin();

  test("describes itself for the generic connector form", () => {
    expect(plugin.id).toBe("slack");
    expect(plugin.label).toBe("Slack");
    expect(plugin.description).not.toMatch(/wave|33g|slice/i);
    expect(plugin.description.toLowerCase()).toContain("thread");
    expect(slackPlugin.id).toBe("slack");
    expect(slackPlugin.configSchema).toBe(plugin.configSchema);

    const fields = plugin.configSchema;
    expect(fields.map((field) => field.key)).toEqual([
      "botToken",
      "channelIds",
      "includeBots",
      "includePrivate",
      "maxMessagesPerChannel",
      "baseUrl",
    ]);
    const botToken = fields.find((field) => field.key === "botToken");
    expect(botToken?.type).toBe("secret");
    expect(botToken?.required).toBe(true);
    expect(botToken?.placeholder).toBe("xoxb-...");
    expect(fields.filter((field) => field.type === "secret")).toHaveLength(1);
    const includeBots = fields.find((field) => field.key === "includeBots");
    expect(includeBots?.type).toBe("boolean");
    expect(includeBots?.defaultValue).toBe(false);
    const includePrivate = fields.find((field) => field.key === "includePrivate");
    expect(includePrivate?.type).toBe("boolean");
    expect(includePrivate?.defaultValue).toBe(false);
    const maxMessages = fields.find((field) => field.key === "maxMessagesPerChannel");
    expect(maxMessages?.type).toBe("number");
    expect(maxMessages?.defaultValue).toBe(DEFAULT_SLACK_MAX_MESSAGES_PER_CHANNEL);
    const baseUrl = fields.find((field) => field.key === "baseUrl");
    expect(baseUrl?.type).toBe("url");
    expect(baseUrl?.defaultValue).toBe(DEFAULT_SLACK_BASE_URL);
    // The form never seeds a secret value.
    expect(fields.every((field) => field.type !== "secret" || field.defaultValue === undefined)).toBe(true);
  });

  test("rejects plaintext credentials in config", () => {
    for (const key of ["botToken", "token", "apiKey", "secret", "password", "accessToken"]) {
      expect(() => plugin.validateConfig({ [key]: "xoxb-plaintext-value" } as SlackConfig)).toThrow(
        /must be supplied in secrets, not config/,
      );
    }
    // An untouched form field round-trips as an empty string.
    expect(() => plugin.validateConfig({ botToken: "" } as unknown as SlackConfig)).not.toThrow();
    expect(() => plugin.validateConfig({ channelIds: "C1", token: "" } as unknown as SlackConfig)).not.toThrow();
  });

  test("validates the base URL, channel ids and numeric limits", () => {
    expect(() =>
      plugin.validateConfig({
        channelIds: "C0123456789, C9876543210, C0123456789" as unknown as string[],
        includeBots: "true" as unknown as boolean,
        includePrivate: "on" as unknown as boolean,
        maxMessagesPerChannel: "50" as unknown as number,
        baseUrl: "https://slack.com/api/",
      }),
    ).not.toThrow();

    expect(() => plugin.validateConfig({ baseUrl: "ftp://slack.example.org" })).toThrow(/http:\/\//);
    expect(() => plugin.validateConfig({ baseUrl: "not a url" })).toThrow(/http:\/\//);
    expect(() => plugin.validateConfig({ baseUrl: "https://host/api?x=1" })).toThrow(/query string/);

    expect(() => plugin.validateConfig({ maxMessagesPerChannel: 0 })).toThrow(/positive integer/);
    expect(() => plugin.validateConfig({ maxMessagesPerChannel: -5 })).toThrow(/positive integer/);
    expect(() => plugin.validateConfig({ maxMessagesPerChannel: 1.5 })).toThrow(/positive integer/);
    expect(() => plugin.validateConfig({ maxMessagesPerChannel: "abc" as unknown as number })).toThrow(
      /positive integer/,
    );

    expect(() => plugin.validateConfig({ channelIds: "C1 C2" as unknown as string[] })).toThrow(
      /not a valid Slack conversation id/,
    );
    expect(() => plugin.validateConfig([] as unknown as SlackConfig)).toThrow(/config must be an object/);

    expect(parseSlackChannelIds("C1, C2")).toEqual(["C1", "C2"]);
    expect(parseSlackChannelIds([])).toEqual([]);
    expect(parseSlackChannelIds("#C1")).toEqual(["C1"]);
    expect(parseSlackMaxMessagesPerChannel(undefined)).toBe(DEFAULT_SLACK_MAX_MESSAGES_PER_CHANNEL);
    expect(parseSlackMaxMessagesPerChannel("12")).toBe(12);
  });
});

// ---------------------------------------------------------------------------
// 2. Verify
// ---------------------------------------------------------------------------

describe("Slack verify", () => {
  test("reports the connected workspace and bot user", async () => {
    const mock = standardWorkspace();
    const plugin = createSlackPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(slackConfig(mock), { botToken: mock.state.token });

    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.message).toBe("Connected to Slack (Cortex Labs as cortex-bot)");
    expect(result.message).not.toContain(mock.state.token);
    // The token travels in the Authorization header, never in the URL.
    expect(mock.state.requests).toEqual(["GET /api/auth.test"]);
    expect(mock.state.authorizations).toEqual([`Bearer ${mock.state.token}`]);
  });

  test("maps Slack's HTTP 200 invalid_auth envelope to 401 with zero token leaks", async () => {
    const mock = standardWorkspace();
    const plugin = createSlackPlugin({ timeoutMs: 5_000 });
    const revoked = "xoxb-revoked-bot-token-value";
    const result = await plugin.verify(slackConfig(mock), { botToken: revoked });

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.message).toContain("rejected the bot token");
    expect(result.message).toContain("invalid_auth");
    expect(result.message).not.toContain(revoked);
    expect(JSON.stringify(result)).not.toContain(revoked);
    // The rejected token is still the only credential that left the process.
    expect(mock.state.authorizations).toEqual([`Bearer ${revoked}`]);
  });

  test("missing credentials and invalid config are reported, not thrown", async () => {
    const mock = standardWorkspace();
    const plugin = createSlackPlugin({ timeoutMs: 5_000 });
    const noToken = await plugin.verify(slackConfig(mock), {});
    expect(noToken.ok).toBe(false);
    expect(noToken.message).toMatch(/botToken/);

    const badUrl = await plugin.verify({ baseUrl: "ftp://nope" }, { botToken: mock.state.token });
    expect(badUrl.ok).toBe(false);
    expect(badUrl.message).toContain("http://");
  });

  test("retries a rate-limited call instead of failing it", async () => {
    const mock = standardWorkspace({ rateLimitAuthOnce: true });
    const plugin = createSlackPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(slackConfig(mock), { botToken: mock.state.token });
    expect(result.ok).toBe(true);
    expect(mock.state.requests.filter((entry) => entry === "GET /api/auth.test")).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 3. Initial sync
// ---------------------------------------------------------------------------

describe("Slack initial sync", () => {
  test("discovers channels, rebuilds threads, resolves mentions and filters bots", async () => {
    const mock = standardWorkspace({ pageSize: 2 });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const events = await collectDelta({
      config: slackConfig(mock),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    const documents = upserts(events).map((event) => event.doc);
    const byId = new Map(documents.map((doc) => [doc.externalId, doc]));

    // Thread + standalone note + bot root with a human reply + random message.
    expect([...byId.keys()].sort()).toEqual(
      [
        `C_GENERAL:${ts(0)}`,
        `C_GENERAL:${ts(4)}`,
        `C_GENERAL:${ts(5)}`,
        `C_RANDOM:${ts(8)}`,
      ].sort(),
    );

    // The pure bot message and the system join message never became documents.
    expect(documents.some((doc) => doc.content.includes("Deployed build 42"))).toBe(false);
    expect(documents.some((doc) => doc.content.includes("has joined the channel"))).toBe(false);

    // Thread reconstruction: root + both replies, chronologically, named.
    const thread = byId.get(`C_GENERAL:${ts(0)}`);
    expect(thread).toBeDefined();
    expect(thread?.sourceUri).toBe(`slack://channels/C_GENERAL/messages/${ts(0)}`);
    expect(thread?.title).toContain("#general");
    expect(thread?.title).toContain("Alice");
    expect(thread?.content).toContain("#general — thread by Alice");
    expect(thread?.content).toContain("**Channel:** #general (`C_GENERAL`)");
    expect(thread?.content).toContain(`**Thread:** \`${ts(0)}\` · 2 replies`);
    expect(thread?.content).toContain("**Participants:** Alice, Bob");
    // Mentions resolve to display names; the raw mention syntax is gone.
    expect(thread?.content).toContain("Planning the launch @Bob?");
    expect(thread?.content).not.toContain("<@U2>");
    // Ordering and per-message timestamps.
    const rootIndex = thread?.content.indexOf("## Alice") ?? -1;
    const firstReply = thread?.content.indexOf("## Bob") ?? -1;
    const secondReply = thread?.content.indexOf("## Alice · " + new Date(BASE_TS * 1000 + 2_000).toISOString()) ?? -1;
    expect(rootIndex).toBeGreaterThan(-1);
    expect(firstReply).toBeGreaterThan(rootIndex);
    expect(secondReply).toBeGreaterThan(firstReply);
    expect(thread?.content).toContain("Yes, Thursday.");
    expect(thread?.content).toContain("Great.");
    // `ts` is the bi-temporal anchor.
    expect(thread?.validAt).toBe(Math.floor(Number(ts(0)) * 1000));
    expect(thread?.metadata.isThread).toBe(true);
    expect(thread?.metadata.channelId).toBe("C_GENERAL");
    expect(thread?.metadata.replyCount).toBe(2);
    expect(thread?.contentHash).toBe(expectedHash("C_GENERAL", ts(0), thread?.content ?? ""));

    // A bot root is kept only because its thread has a human reply.
    const botRootThread = byId.get(`C_GENERAL:${ts(5)}`);
    expect(botRootThread?.content).toContain("Bot question: which environment?");
    expect(botRootThread?.content).toContain("Staging.");
    expect(botRootThread?.metadata.replyCount).toBe(1);

    // Standalone message document.
    const standalone = byId.get(`C_GENERAL:${ts(4)}`);
    expect(standalone?.sourceUri).toBe(`slack://channels/C_GENERAL/messages/${ts(4)}`);
    expect(standalone?.metadata.isThread).toBe(false);
    expect(standalone?.metadata.speaker).toBe("Alice");
    expect(standalone?.content).toContain("**Speaker:** Alice (`U1`)");
    expect(standalone?.content).toContain("Standalone note about lunch.");
    expect(standalone?.validAt).toBe(Math.floor(Number(ts(4)) * 1000));

    // Pagination was exercised on the history and on a thread.
    expect(mock.state.repliesCalls.map((call) => call.ts).sort()).toContain(ts(0));
    expect(mock.state.historyCalls.every((call) => call.oldest === undefined)).toBe(true);

    // The cursor is the versioned per-channel envelope.
    const envelope = JSON.parse(cursor.cursor as string) as {
      v: number;
      channels: Record<string, string>;
      threads?: Record<string, string[]>;
    };
    expect(envelope.v).toBe(1);
    expect(envelope.channels.C_GENERAL).toBe(ts(7));
    expect(envelope.channels.C_RANDOM).toBe(ts(8));
    expect(envelope.threads?.C_GENERAL?.sort()).toEqual([ts(0), ts(5)].sort());
  });

  test("includes bot messages when includeBots is on", async () => {
    const mock = standardWorkspace();
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const events = await collectDelta({
      config: slackConfig(mock, { includeBots: true }),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    const documents = upserts(events).map((event) => event.doc);
    const botMessage = documents.find((doc) => doc.externalId === `C_GENERAL:${ts(3)}`);
    expect(botMessage).toBeDefined();
    expect(botMessage?.content).toContain("Deployed build 42.");
    expect(documents).toHaveLength(5);
    // The system join message is still filtered: it carries no conversation.
    expect(documents.some((doc) => doc.content.includes("has joined the channel"))).toBe(false);
  });

  test("syncs only the configured channel ids and honours the message ceiling", async () => {
    const mock = standardWorkspace();
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const events = await collectDelta({
      config: slackConfig(mock, { channelIds: "C_RANDOM" as unknown as string[] }),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    const documents = upserts(events).map((event) => event.doc);
    expect(documents.map((doc) => doc.externalId)).toEqual([`C_RANDOM:${ts(8)}`]);
    expect(mock.state.historyCalls.map((call) => call.channel)).toEqual(["C_RANDOM"]);

    const cappedMock = standardWorkspace();
    const capped = await collectDelta({
      config: slackConfig(cappedMock, { maxMessagesPerChannel: 2 }),
      secrets: { botToken: cappedMock.state.token },
      cursor: { itemHashes: {} },
    });
    // Two newest roots in #general (the standalone note is not among them).
    expect(upserts(capped).map((event) => event.doc.externalId).sort()).not.toContain(
      `C_GENERAL:${ts(4)}`,
    );
  });

  test("falls back to user ids when users:read is not granted", async () => {
    const mock = standardWorkspace({ usersScopeMissing: true });
    const events = await collectDelta({
      config: slackConfig(mock),
      secrets: { botToken: mock.state.token },
      cursor: { itemHashes: {} },
    });
    const thread = upserts(events)
      .map((event) => event.doc)
      .find((doc) => doc.externalId === `C_GENERAL:${ts(0)}`);
    expect(thread).toBeDefined();
    // Fail-open: raw ids still render, the sync still succeeds.
    expect(thread?.content).toContain("Planning the launch @U2?");
    expect(thread?.content).toContain("**Participants:** U1, U2");
  });
});

// ---------------------------------------------------------------------------
// 4. Incremental sync
// ---------------------------------------------------------------------------

describe("Slack incremental sync", () => {
  test("sends the per-channel oldest, skips unchanged messages and refreshes a thread with a new reply", async () => {
    const mock = standardWorkspace();
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const first = await collectDelta({
      config: slackConfig(mock),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    const firstThread = upserts(first)
      .map((event) => event.doc)
      .find((doc) => doc.externalId === `C_GENERAL:${ts(0)}`);
    expect(firstThread).toBeDefined();
    const firstHash = firstThread?.contentHash as string;
    const firstCursor = cursor.cursor as string;
    const envelope = JSON.parse(firstCursor) as { channels: Record<string, string> };
    expect(envelope.channels.C_GENERAL).toBe(ts(7));

    // A new reply lands on the OLD thread root, plus one new standalone message.
    addMockMessage(
      mock.state,
      "C_GENERAL",
      messageFixture({ ts: ts(9), user: "U2", text: "New reply marker: Friday works.", threadTs: ts(0) }),
    );
    addMockMessage(
      mock.state,
      "C_GENERAL",
      messageFixture({ ts: ts(10), user: "U1", text: "Fresh message marker." }),
    );

    mock.state.requests.length = 0;
    mock.state.historyCalls.length = 0;
    mock.state.repliesCalls.length = 0;

    const second = await collectDelta({
      config: slackConfig(mock),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    const documents = upserts(second).map((event) => event.doc);

    // Every history call for an already-synced channel carried its `oldest`,
    // inclusive so the boundary message (and any deletion of it) stays visible.
    expect(mock.state.historyCalls.length).toBeGreaterThan(0);
    for (const call of mock.state.historyCalls) {
      expect(call.oldest).toBe(envelope.channels[call.channel]);
      expect(call.inclusive).toBe(true);
    }

    expect(documents.map((doc) => doc.externalId).sort()).toEqual(
      [`C_GENERAL:${ts(0)}`, `C_GENERAL:${ts(10)}`].sort(),
    );

    const updatedThread = documents.find((doc) => doc.externalId === `C_GENERAL:${ts(0)}`);
    expect(updatedThread?.contentHash).not.toBe(firstHash);
    expect(updatedThread?.content).toContain("New reply marker: Friday works.");
    expect(updatedThread?.content).toContain("3 replies");
    expect(updatedThread?.contentHash).toBe(
      expectedHash("C_GENERAL", ts(0), updatedThread?.content ?? ""),
    );
    // The new reply on the old root is only reachable through the remembered
    // thread root: `conversations.history?oldest=` excluded it.
    expect(mock.state.repliesCalls.map((call) => call.ts)).toContain(ts(0));

    // Unchanged documents (standalone note, bot root, random) were not re-emitted.
    expect(documents.some((doc) => doc.externalId === `C_GENERAL:${ts(4)}`)).toBe(false);
    expect(documents.some((doc) => doc.externalId === `C_GENERAL:${ts(5)}`)).toBe(false);
    expect(documents.some((doc) => doc.externalId === `C_RANDOM:${ts(8)}`)).toBe(false);

    // The cursor advanced but kept its shape.
    const advanced = JSON.parse(cursor.cursor as string) as { v: number; channels: Record<string, string> };
    expect(advanced.v).toBe(1);
    expect(advanced.channels.C_GENERAL).toBe(ts(10));

    // A third run with nothing new emits nothing at all.
    const third = await collectDelta({
      config: slackConfig(mock),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    expect(upserts(third)).toHaveLength(0);
    expect(deletedIds(third)).toEqual([]);
  });

  test("re-reads remembered thread roots and never re-emits unchanged ones", async () => {
    const mock = standardWorkspace();
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    await collectDelta({
      config: slackConfig(mock),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    mock.state.repliesCalls.length = 0;
    const second = await collectDelta({
      config: slackConfig(mock),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    expect(upserts(second)).toHaveLength(0);
    const refreshed = mock.state.repliesCalls.filter((call) => call.channel === "C_GENERAL");
    expect(refreshed.length).toBeGreaterThan(0);
    expect(refreshed.length).toBeLessThanOrEqual(MAX_THREAD_REFRESH_PER_CHANNEL);
    expect(refreshed.map((call) => call.ts).sort()).toEqual([ts(0), ts(5)].sort());
  });
});

// ---------------------------------------------------------------------------
// 5. Deletion retraction
// ---------------------------------------------------------------------------

describe("Slack deletion retraction", () => {
  test("retracts deleted messages and a removed channel while keeping intact evidence", async () => {
    const mock = startMock({
      users: WORKSPACE_USERS,
      channels: [
        channelFixture({
          id: "C_GENERAL",
          name: "general",
          messages: [
            messageFixture({ ts: ts(0), user: "U1", text: "Thread root marker." }),
            messageFixture({ ts: ts(1), user: "U2", text: "Thread reply marker.", threadTs: ts(0) }),
            messageFixture({ ts: ts(3), user: "U1", text: "Delete me marker." }),
            messageFixture({ ts: ts(4), user: "U2", text: "Newest message marker." }),
          ],
        }),
        channelFixture({
          id: "C_RANDOM",
          name: "random",
          messages: [messageFixture({ ts: ts(8), user: "U2", text: "Removed channel marker." })],
        }),
      ],
    });
    const harness = engineSetup(slackConfig(mock), { botToken: mock.state.token });

    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(first.itemsUpserted).toBe(4);
    expect(first.itemsDeleted).toBe(0);
    const uri = (channelId: string, messageTs: string): string =>
      `slack://channels/${channelId}/messages/${messageTs}`;
    const recalledBefore = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "Delete me marker",
      k: 5,
    });
    expect(recalledBefore.items.some((item) => item.content.includes("Delete me marker"))).toBe(true);

    // 1. Slack tombstones the older message.
    tombstoneMockMessage(mock.state, "C_GENERAL", ts(3), ts(9));
    // 2. The newest message vanishes silently (no tombstone).
    deleteMockMessage(mock.state, "C_GENERAL", ts(4));
    // 3. The bot loses access to the second channel.
    mock.state.channels = mock.state.channels.filter((channel) => channel.id !== "C_RANDOM");

    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsDeleted).toBe(3);
    expect(second.itemsUpserted).toBe(0);

    for (const deleted of [
      uri("C_GENERAL", ts(3)),
      uri("C_GENERAL", ts(4)),
      uri("C_RANDOM", ts(8)),
    ]) {
      expect(harness.engine.listEvidenceBySource(harness.scopeId, deleted, 50)).toHaveLength(0);
    }
    // The thread and its reply remain intact.
    const threadEvidence = harness.engine.listEvidenceBySource(
      harness.scopeId,
      uri("C_GENERAL", ts(0)),
      50,
    );
    expect(threadEvidence.length).toBeGreaterThan(0);
    expect(
      threadEvidence.map((record) => record.content ?? "").join("\n"),
    ).toContain("Thread reply marker.");

    const recalledDeleted = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "Delete me marker",
      k: 5,
    });
    expect(recalledDeleted.items.some((item) => item.content.includes("Delete me marker"))).toBe(false);
    const recalledRemoved = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "Removed channel marker",
      k: 5,
    });
    expect(recalledRemoved.items.some((item) => item.content.includes("Removed channel marker"))).toBe(false);
    const recalledIntact = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "Thread reply marker",
      k: 5,
    });
    expect(recalledIntact.items.some((item) => item.content.includes("Thread reply marker"))).toBe(true);

    // Only the live thread is tracked from now on.
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual([
      `C_GENERAL:${ts(0)}`,
    ]);
    expect(harness.store.get(harness.source.id)?.lastStatus).toBe("ok");
  });

  test("dropping a channel from channelIds retracts exactly that channel", async () => {
    const mock = standardWorkspace();
    const harness = engineSetup(
      slackConfig(mock, { channelIds: "C_GENERAL, C_RANDOM" as unknown as string[] }),
      { botToken: mock.state.token },
    );
    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(first.itemsUpserted).toBe(4);

    harness.store.update(harness.source.id, {
      config: { baseUrl: mock.baseUrl, channelIds: ["C_GENERAL"] },
    });
    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsDeleted).toBe(1);
    expect(
      harness.engine.listEvidenceBySource(
        harness.scopeId,
        `slack://channels/C_RANDOM/messages/${ts(8)}`,
        50,
      ),
    ).toHaveLength(0);
    expect(
      harness.engine.listEvidenceBySource(
        harness.scopeId,
        `slack://channels/C_GENERAL/messages/${ts(0)}`,
        50,
      ).length,
    ).toBeGreaterThan(0);
  });

  test("a capped pass never retracts the live boundary message (ts == oldest)", async () => {
    const mock = startMock({
      users: WORKSPACE_USERS,
      // One message per page so the cap and the page loop are both exercised.
      pageSize: 1,
      channels: [
        channelFixture({
          id: "C_BACKLOG",
          name: "backlog",
          messages: [
            messageFixture({ ts: ts(0), user: "U1", text: "Older backlog message." }),
            messageFixture({ ts: ts(1), user: "U2", text: "Boundary message marker." }),
          ],
        }),
      ],
    });
    const harness = engineSetup(slackConfig(mock, { maxMessagesPerChannel: 2 }), {
      botToken: mock.state.token,
    });
    const uri = `slack://channels/C_BACKLOG/messages/${ts(1)}`;

    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    // The cap stops the first pass after the two newest messages; the boundary
    // message is the tracked high-water mark.
    expect(first.itemsUpserted).toBe(2);
    expect(first.itemsDeleted).toBe(0);
    const cursorAfterFirst = harness.store.getCursor(harness.source.id);
    expect(JSON.parse(cursorAfterFirst.cursor as string).channels.C_BACKLOG).toBe(ts(1));
    expect(Object.keys(cursorAfterFirst.itemHashes).sort()).toEqual(
      [`C_BACKLOG:${ts(0)}`, `C_BACKLOG:${ts(1)}`].sort(),
    );

    // A burst of newer traffic upstream; the boundary message is still live.
    for (const offset of [2, 3, 4]) {
      addMockMessage(
        mock.state,
        "C_BACKLOG",
        messageFixture({ ts: ts(offset), user: "U1", text: `Burst message ${offset}.` }),
      );
    }
    mock.state.historyCalls.length = 0;

    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });

    // The cap truncated the pass (two newest of four in-window messages), so the
    // absence sweep is skipped: no false delete of the live boundary message.
    expect(second.itemsUpserted).toBe(2);
    expect(second.itemsDeleted).toBe(0);
    // The page loop stopped at the cap instead of walking the rest of the window
    // (one message per page: two requests, not four).
    const generalCalls = mock.state.historyCalls.filter((call) => call.channel === "C_BACKLOG");
    expect(generalCalls).toHaveLength(2);
    expect(generalCalls.every((call) => call.oldest === ts(1) && call.inclusive)).toBe(true);

    // The boundary message is still tracked, still active and still recallable.
    const boundaryEvidence = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(boundaryEvidence.length).toBeGreaterThan(0);
    expect(boundaryEvidence.map((record) => record.content ?? "").join("\n")).toContain(
      "Boundary message marker.",
    );
    const recalled = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "Boundary message marker",
      k: 5,
    });
    expect(recalled.items.some((item) => item.content.includes("Boundary message marker"))).toBe(true);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toContain(
      `C_BACKLOG:${ts(1)}`,
    );

    // A real deletion of the older message is still retracted once Slack
    // reports it (its `ts` predates the incremental window, so absence alone
    // would not be enough).
    harness.store.update(harness.source.id, {
      config: { baseUrl: mock.baseUrl, maxMessagesPerChannel: 100 },
    });
    tombstoneMockMessage(mock.state, "C_BACKLOG", ts(1), ts(10));
    const third = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(third.itemsDeleted).toBe(1);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uri, 50)).toHaveLength(0);
  });

  test("never deletes older messages that merely predate the incremental window", async () => {
    const mock = standardWorkspace();
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    await collectDelta({
      config: slackConfig(mock),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    // Nothing changed upstream: the run must retract nothing, even though every
    // tracked message is now older than `oldest`.
    const second = await collectDelta({
      config: slackConfig(mock),
      secrets: { botToken: mock.state.token },
      cursor,
    });
    expect(deletedIds(second)).toEqual([]);
    expect(Object.keys(cursor.itemHashes).sort()).toEqual(
      [
        `C_GENERAL:${ts(0)}`,
        `C_GENERAL:${ts(4)}`,
        `C_GENERAL:${ts(5)}`,
        `C_RANDOM:${ts(8)}`,
      ].sort(),
    );
  });
});

// ---------------------------------------------------------------------------
// 6. Abort
// ---------------------------------------------------------------------------

describe("Slack abort", () => {
  test("an abort mid-sync throws aborted and preserves the prior cursor", async () => {
    const mock = standardWorkspace();
    const harness = engineSetup(slackConfig(mock), { botToken: mock.state.token });

    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    const cursorBefore = harness.store.getCursor(harness.source.id);
    expect(cursorBefore.cursor?.length).toBeGreaterThan(0);
    const evidenceBefore = harness.engine.listEvidenceBySource(
      harness.scopeId,
      `slack://channels/C_GENERAL/messages/${ts(0)}`,
      50,
    ).length;
    expect(evidenceBefore).toBeGreaterThan(0);

    // New traffic that would advance the cursor if the run completed.
    addMockMessage(mock.state, "C_GENERAL", messageFixture({ ts: ts(20), user: "U1", text: "During abort." }));
    mock.state.delayMs = 30;
    mock.state.requests.length = 0;

    const controller = new AbortController();
    const running = syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
      signal: controller.signal,
    });
    await waitFor(() => mock.state.requests.length > 0);
    controller.abort();

    let error: unknown;
    try {
      await running;
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("aborted");

    const cursorAfter = harness.store.getCursor(harness.source.id);
    expect(cursorAfter.cursor).toBe(cursorBefore.cursor as string);
    expect(cursorAfter.itemHashes).toEqual(cursorBefore.itemHashes);
    expect(harness.store.get(harness.source.id)?.lastStatus).toBe("error");
    expect(harness.store.get(harness.source.id)?.lastError).toBe("Sync aborted");
  });

  test("the delta generator checks the signal before every request", async () => {
    const mock = standardWorkspace({ delayMs: 20, pageSize: 1 });
    const plugin = createSlackPlugin({ timeoutMs: 5_000 });
    const controller = new AbortController();
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const events: ConnectorDeltaEvent[] = [];

    const running = (async () => {
      for await (const event of plugin.fetchDelta(
        slackConfig(mock),
        { botToken: mock.state.token },
        cursor,
        controller.signal,
      )) {
        events.push(event);
      }
    })();

    await waitFor(() => mock.state.requests.length > 0);
    controller.abort();

    let error: unknown;
    try {
      await running;
    } catch (caught) {
      error = caught;
    }
    expect((error as CortexError).code).toBe("aborted");
    expect(cursor.cursor).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 7. Secret hygiene
// ---------------------------------------------------------------------------

describe("Slack secret hygiene", () => {
  test("the bot token never leaks into responses, errors, stores or evidence", async () => {
    const mock = standardWorkspace();
    const token = mock.state.token;
    const harness = engineSetup(slackConfig(mock), { botToken: token });

    const record = harness.store.get(harness.source.id);
    expect(JSON.stringify(record)).not.toContain(token);
    expect(record?.secretKeys).toEqual(["botToken"]);
    expect(record?.hasSecrets).toBe(true);
    expect(JSON.stringify(harness.store.list())).not.toContain(token);

    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    const evidence = harness.engine.listEvidence(harness.scopeId);
    expect(evidence.length).toBeGreaterThan(0);
    expect(JSON.stringify(evidence)).not.toContain(token);
    expect(JSON.stringify(harness.store.getCursor(harness.source.id))).not.toContain(token);

    // An upstream that echoes the credential in a 500 body is scrubbed before
    // it reaches the thrown error and the stored `lastError`.
    addMockMessage(mock.state, "C_GENERAL", messageFixture({ ts: ts(20), user: "U1", text: "Trigger." }));
    mock.state.leakyErrorOnce = true;
    let error: unknown;
    try {
      await syncConnectorSource({
        engine: harness.engine,
        signer: harness.human,
        store: harness.store,
        registry: harness.registry,
        sourceId: harness.source.id,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as Error).message).toContain("HTTP 500");
    // The mocked upstream echoed the credential in its error code; it is
    // scrubbed before the message is thrown.
    expect((error as Error).message).toContain("fatal_error");
    expect((error as Error).message).not.toContain(token);
    const failedRow = harness.store.get(harness.source.id);
    expect(failedRow?.lastStatus).toBe("error");
    expect(failedRow?.lastError).not.toContain(token);
    expect(JSON.stringify(failedRow)).not.toContain(token);

    // No request ever put the token in a URL.
    expect(mock.state.requests.every((entry) => !entry.includes(token))).toBe(true);
    expect(mock.state.authorizations.every((header) => header === `Bearer ${token}`)).toBe(true);
  });
});
