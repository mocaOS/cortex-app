/**
 * Linear connector against a hermetic mock GraphQL server.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of the Linear
 * GraphQL schema the connector uses (`viewer` / `organization`, the paginated
 * `issues` connection with `updatedAt` + `team.key.in` filters, and the id-only
 * reconciliation query) — so the tests exercise the real HTTP, pagination,
 * cursor and retraction paths instead of a stubbed `fetch`.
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
  DEFAULT_LINEAR_GRAPHQL_URL,
  createLinearPlugin,
  linearAuthorizationHeader,
  normalizeLinearGraphqlUrl,
  parseLinearTeamKeys,
  renderLinearIssue,
} from "../src/linear.ts";
import type { LinearConfig } from "../src/linear.ts";
import type { ConnectorDeltaEvent } from "../src/types.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

// ---------------------------------------------------------------------------
// Mock GraphQL server
// ---------------------------------------------------------------------------

interface MockComment {
  author: string;
  body: string;
  createdAt: string;
  updatedAt?: string;
}

interface MockIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url?: string;
  priority?: number;
  priorityLabel?: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  trashed?: boolean;
  team: { key: string; name: string };
  state: { name: string; type: string };
  assignee?: { name: string; email: string } | null;
  creator?: { name: string } | null;
  labels?: string[];
  project?: { name: string } | null;
  comments?: MockComment[];
}

interface MockRequest {
  query: string;
  variables: Record<string, unknown>;
  authorization: string;
}

interface MockState {
  issues: MockIssue[];
  apiKey: string;
  /** Server-side cap on how many nodes one page returns (pagination test). */
  pageSize?: number;
  /** Return trashed/archived rows in the delta query (fault-injects upstream). */
  exposeHidden?: boolean;
  /** Answer the viewer query with a GraphQL AUTHENTICATION_ERROR (HTTP 200). */
  authErrorInGraphql?: boolean;
  /** Echo the API key inside GraphQL error messages (secret-hygiene test). */
  echoKeyInError?: boolean;
  /** Answer the id-only sweep with a RATELIMITED GraphQL error. */
  rateLimitSweep?: boolean;
  /** Non-zero HTTP status for the issues query. */
  issuesStatus?: number;
  delayMs: number;
  requests: MockRequest[];
}

interface MockServer {
  state: MockState;
  graphqlUrl: string;
  close: () => void;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function teamKeyFilter(filter: Record<string, unknown>): string[] | undefined {
  const team = objectValue(filter.team);
  const key = team ? objectValue(team.key) : undefined;
  const entries = key ? key.in : undefined;
  if (!Array.isArray(entries)) return undefined;
  return entries.filter((entry): entry is string => typeof entry === "string");
}

function sinceFilter(filter: Record<string, unknown>): string | undefined {
  const updatedAt = objectValue(filter.updatedAt);
  const gte = updatedAt ? updatedAt.gte : undefined;
  return typeof gte === "string" && gte.length > 0 ? gte : undefined;
}

function commentNode(issue: MockIssue, comment: MockComment, index: number): unknown {
  return {
    id: `cmt_${issue.id}_${index}`,
    body: comment.body,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt ?? comment.createdAt,
    user: { name: comment.author },
  };
}

function issueNode(issue: MockIssue): unknown {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description,
    url: issue.url ?? `https://linear.app/acme/issue/${issue.identifier}`,
    priority: issue.priority ?? 0,
    priorityLabel: issue.priorityLabel ?? "No priority",
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    archivedAt: issue.archivedAt ?? null,
    trashed: issue.trashed === true,
    state: { name: issue.state.name, type: issue.state.type },
    team: { key: issue.team.key, name: issue.team.name },
    assignee: issue.assignee ?? null,
    creator: issue.creator ?? null,
    labels: { nodes: (issue.labels ?? []).map((name) => ({ name })) },
    project: issue.project ?? null,
    comments: {
      nodes: (issue.comments ?? []).map((comment, index) => commentNode(issue, comment, index)),
    },
  };
}

function idNode(issue: MockIssue): unknown {
  return {
    id: issue.id,
    identifier: issue.identifier,
    trashed: issue.trashed === true,
    archivedAt: issue.archivedAt ?? null,
  };
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    issues: [],
    apiKey: "lin_api_test_key_value",
    delayMs: 0,
    requests: [],
    ...overrides,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== "/graphql") {
        return json({ errors: [{ message: "not found" }] }, 404);
      }
      const raw = await request.text();
      let query = "";
      let variables: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(raw) as unknown;
        const record = objectValue(parsed);
        if (record) {
          if (typeof record.query === "string") query = record.query;
          variables = objectValue(record.variables) ?? {};
        }
      } catch {
        query = "";
      }
      const authorization = request.headers.get("authorization") ?? "";
      state.requests.push({ query, variables, authorization });
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      if (authorization !== state.apiKey && authorization !== `Bearer ${state.apiKey}`) {
        return json(
          {
            errors: [
              {
                message: "Authentication required",
                extensions: { code: "AUTHENTICATION_ERROR" },
              },
            ],
          },
          401,
        );
      }

      if (query.includes("viewer")) {
        if (state.authErrorInGraphql) {
          return json({
            errors: [
              {
                message: `Authentication failed for ${state.apiKey}`,
                extensions: { code: "AUTHENTICATION_ERROR" },
              },
            ],
          });
        }
        if (state.echoKeyInError) {
          return json({ errors: [{ message: `Verification broke for ${state.apiKey}` }] });
        }
        return json({
          data: {
            viewer: { id: "usr_1", name: "Jane Doe", email: "jane@acme.test" },
            organization: { id: "org_1", name: "Acme Corp" },
          },
        });
      }

      const isSweep = query.includes("trashed archivedAt");
      if (isSweep && state.rateLimitSweep) {
        return json({
          errors: [
            { message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } },
          ],
        });
      }
      if (state.echoKeyInError) {
        return json({ errors: [{ message: `Invalid API key ${state.apiKey}` }] });
      }
      if (!isSweep && state.issuesStatus !== undefined) {
        return json({ errors: [{ message: "mock issue failure" }] }, state.issuesStatus);
      }

      const filter = objectValue(variables.filter) ?? {};
      const includeArchived = variables.includeArchived === true;
      let items = state.issues.slice();

      const keys = teamKeyFilter(filter);
      if (keys !== undefined) {
        const wanted = new Set(keys.map((key) => key.toUpperCase()));
        items = items.filter((issue) => wanted.has(issue.team.key.toUpperCase()));
      }
      const since = sinceFilter(filter);
      if (since !== undefined) {
        const threshold = Date.parse(since);
        if (Number.isFinite(threshold)) {
          items = items.filter((issue) => Date.parse(issue.updatedAt) >= threshold);
        }
      }
      if (!includeArchived && state.exposeHidden !== true) {
        items = items.filter((issue) => !issue.archivedAt);
      }
      if (state.exposeHidden !== true) {
        items = items.filter((issue) => issue.trashed !== true);
      }
      items.sort((left, right) => {
        const delta = Date.parse(left.updatedAt) - Date.parse(right.updatedAt);
        if (Number.isFinite(delta) && delta !== 0) return delta;
        return left.identifier.localeCompare(right.identifier);
      });

      const requested = Number(variables.first ?? 50);
      const first = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 50;
      const pageSize = Math.max(1, Math.min(first, state.pageSize ?? first));
      const rawAfter = variables.after;
      const after = typeof rawAfter === "string" ? Number(rawAfter) : 0;
      const start = Number.isFinite(after) && after > 0 ? Math.floor(after) : 0;
      const page = items.slice(start, start + pageSize);
      const endCursor = start + pageSize;

      return json({
        data: {
          issues: {
            pageInfo: {
              hasNextPage: endCursor < items.length,
              endCursor: String(endCursor),
            },
            nodes: page.map((issue) => (isSweep ? idNode(issue) : issueNode(issue))),
          },
        },
      });
    },
  });

  const graphqlUrl = `http://127.0.0.1:${server.port}/graphql`;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, graphqlUrl, close };
}

// ---------------------------------------------------------------------------
// Fixtures and harness
// ---------------------------------------------------------------------------

function issue(overrides: Partial<MockIssue> & { identifier: string }): MockIssue {
  const identifier = overrides.identifier;
  return {
    id: `uuid-${identifier.toLowerCase()}`,
    title: `Issue ${identifier}`,
    description: `Description for ${identifier}.`,
    createdAt: "2024-03-01T09:00:00.000Z",
    updatedAt: "2024-03-01T10:00:00.000Z",
    team: { key: "ENG", name: "Engineering" },
    state: { name: "Todo", type: "unstarted" },
    comments: [],
    ...overrides,
  };
}

interface Harness {
  engine: CortexEngine;
  human: ReturnType<typeof generateKeypair>;
  store: ConnectorSourceStore;
  registry: ConnectorRegistry;
  scopeId: string;
  source: ReturnType<ConnectorSourceStore["create"]>;
}

function engineSetup(
  mock: MockServer,
  config: Partial<LinearConfig> = {},
  secrets: Record<string, string> = { apiKey: mock.state.apiKey },
): Harness {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:linear", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("linear-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createLinearPlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const fullConfig: LinearConfig = { baseUrl: mock.graphqlUrl, ...config };
  const source = store.create({
    pluginId: "linear",
    scopeId,
    name: "Linear",
    config: fullConfig as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

function runSync(harness: Harness, signal?: AbortSignal) {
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

function issueQueries(mock: MockServer): MockRequest[] {
  return mock.state.requests.filter(
    (request) => request.query.includes("description") && !request.query.includes("viewer"),
  );
}

function sweepQueries(mock: MockServer): MockRequest[] {
  return mock.state.requests.filter((request) => request.query.includes("trashed archivedAt"));
}

function contentOf(harness: Harness, uri: string): string {
  return harness.engine
    .listEvidenceBySource(harness.scopeId, uri, 100)
    .map((record) => record.content ?? "")
    .join("\n");
}

// ---------------------------------------------------------------------------
// Config + schema
// ---------------------------------------------------------------------------

describe("Linear config", () => {
  test("validateConfig rejects secrets, bad endpoints and bad caps", () => {
    const plugin = createLinearPlugin();

    expect(() =>
      plugin.validateConfig({ teamKeys: ["ENG"], includeArchived: false, maxIssues: 500 }),
    ).not.toThrow();
    expect(() => plugin.validateConfig({ teamKeys: "ENG, prod", maxIssues: "250" as unknown as number })).not.toThrow();

    expect(() => plugin.validateConfig({ apiKey: "lin_api_secret" } as unknown as LinearConfig)).toThrow(
      /apiKey must be supplied in secrets, not config/,
    );
    expect(() => plugin.validateConfig({ token: "lin_api_secret" } as unknown as LinearConfig)).toThrow(
      /token must be supplied in secrets, not config/,
    );
    expect(
      () => plugin.validateConfig({ accessToken: "lin_api_secret" } as unknown as LinearConfig),
    ).toThrow(/accessToken must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ apiKey: "" } as unknown as LinearConfig),
    ).not.toThrow();

    expect(() => plugin.validateConfig({ baseUrl: "ftp://linear.app/graphql" })).toThrow(/http:\/\//);
    expect(() => plugin.validateConfig({ baseUrl: "linear.app/graphql" })).toThrow(/http:\/\//);
    expect(() => normalizeLinearGraphqlUrl("https://api.linear.app/graphql#frag")).toThrow(/fragment/);
    expect(normalizeLinearGraphqlUrl(undefined)).toBe(DEFAULT_LINEAR_GRAPHQL_URL);
    expect(normalizeLinearGraphqlUrl("https://api.linear.app/graphql")).toBe(
      "https://api.linear.app/graphql",
    );

    expect(() => plugin.validateConfig({ maxIssues: 0 })).toThrow(/positive integer/);
    expect(() => plugin.validateConfig({ maxIssues: 2.5 })).toThrow(/positive integer/);
    expect(() => plugin.validateConfig({ maxIssues: "many" as unknown as number })).toThrow(
      /positive integer/,
    );

    expect(() => plugin.validateConfig({ teamKeys: "ENG, bad key" })).toThrow(
      /not a valid Linear team key/,
    );
    expect(parseLinearTeamKeys("eng, PROD,eng")).toEqual(["ENG", "PROD"]);
    expect(parseLinearTeamKeys(undefined)).toEqual([]);

    expect(() => plugin.validateConfig({ includeArchived: "yes" as unknown as boolean })).toThrow(
      /true or false/,
    );
  });

  test("the config schema drives the generic form without per-connector UI code", () => {
    const plugin = createLinearPlugin();
    expect(plugin.id).toBe("linear");
    expect(plugin.label).toBe("Linear");
    expect(plugin.description.toLowerCase()).not.toContain("wave");
    expect(plugin.configSchema.map((field) => field.key)).toEqual([
      "apiKey",
      "teamKeys",
      "includeArchived",
      "maxIssues",
      "baseUrl",
    ]);
    expect(plugin.configSchema[0]).toMatchObject({
      type: "secret",
      required: true,
      placeholder: "lin_api_...",
    });
    expect(plugin.configSchema[1]).toMatchObject({ type: "csv", placeholder: "ENG, PROD" });
    expect(plugin.configSchema[2]).toMatchObject({ type: "boolean", defaultValue: false });
    expect(plugin.configSchema[3]).toMatchObject({ type: "number", defaultValue: 1000 });
    expect(plugin.configSchema[4]).toMatchObject({
      type: "url",
      defaultValue: DEFAULT_LINEAR_GRAPHQL_URL,
    });
  });
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

describe("Linear verify", () => {
  test("reports the organization and viewer, and maps auth failures to 401", async () => {
    const mock = startMock();
    const plugin = createLinearPlugin({ timeoutMs: 5_000 });

    const ok = await plugin.verify({ baseUrl: mock.graphqlUrl }, { apiKey: mock.state.apiKey });
    expect(ok).toEqual({
      ok: true,
      statusCode: 200,
      message: "Connected to Linear (Acme Corp as Jane Doe)",
    });
    // A `lin_api_` key travels verbatim, exactly as Linear documents it.
    expect(mock.state.requests[0]?.authorization).toBe(mock.state.apiKey);
    expect(linearAuthorizationHeader("lin_api_abc")).toBe("lin_api_abc");
    expect(linearAuthorizationHeader("Bearer oauth-token")).toBe("Bearer oauth-token");
    expect(linearAuthorizationHeader("oauth-token")).toBe("Bearer oauth-token");

    const rejectedKey = "lin_api_wrong_key_value";
    const rejected = await plugin.verify({ baseUrl: mock.graphqlUrl }, { apiKey: rejectedKey });
    expect(rejected.ok).toBe(false);
    expect(rejected.statusCode).toBe(401);
    expect(rejected.message).toBe("Linear rejected the API key (HTTP 401).");
    expect(JSON.stringify(rejected)).not.toContain(rejectedKey);

    const graphqlAuth = startMock({ authErrorInGraphql: true });
    const failed = await plugin.verify(
      { baseUrl: graphqlAuth.graphqlUrl },
      { apiKey: graphqlAuth.state.apiKey },
    );
    expect(failed.ok).toBe(false);
    expect(failed.statusCode).toBe(401);
    expect(JSON.stringify(failed)).not.toContain(graphqlAuth.state.apiKey);

    const missing = await plugin.verify({}, {});
    expect(missing.ok).toBe(false);
    expect(missing.message).toBe("A Linear API key is required.");
  });

  test("an OAuth-style `token` secret works and network errors never echo the key", async () => {
    const mock = startMock({ apiKey: "oauth-raw-token-value" });
    const plugin = createLinearPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify({ baseUrl: mock.graphqlUrl }, { token: "oauth-raw-token-value" });
    expect(result.ok).toBe(true);
    expect(mock.state.requests[0]?.authorization).toBe("Bearer oauth-raw-token-value");

    const failing = createLinearPlugin({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        throw new Error("connect ECONNREFUSED with key lin_api_secret_value");
      }) as unknown as typeof fetch,
    });
    const failure = await failing.verify(
      { baseUrl: "http://127.0.0.1:9/graphql" },
      { apiKey: "lin_api_secret_value" },
    );
    expect(failure.ok).toBe(false);
    expect(failure.message).not.toContain("lin_api_secret_value");
    expect(failure.message).toContain("***");
  });
});

// ---------------------------------------------------------------------------
// Initial sync
// ---------------------------------------------------------------------------

describe("Linear delta sync", () => {
  test("paginates, honors team keys, renders Markdown and tracks the updatedAt cursor", async () => {
    const mock = startMock({
      pageSize: 1,
      issues: [
        issue({
          identifier: "ENG-1",
          title: "Login redirect loops",
          description: "After SSO the redirect loops twice.",
          priority: 2,
          priorityLabel: "High",
          state: { name: "In Progress", type: "started" },
          assignee: { name: "Jane Doe", email: "jane@acme.test" },
          project: { name: "Q3 Roadmap" },
          labels: ["bug", "auth"],
          comments: [
            { author: "Sam", body: "Reproduced on staging.", createdAt: "2024-03-02T12:00:00.000Z" },
            { author: "Jane", body: "Fixed in the auth branch.", createdAt: "2024-03-01T12:00:00.000Z" },
          ],
          updatedAt: "2024-03-02T12:00:00.000Z",
        }),
        issue({
          identifier: "ENG-2",
          title: "Billing export slow",
          description: "The nightly export times out.",
          updatedAt: "2024-03-03T08:00:00.000Z",
        }),
        issue({
          identifier: "PROD-1",
          title: "Pricing page copy",
          team: { key: "PROD", name: "Product" },
          updatedAt: "2024-03-04T08:00:00.000Z",
        }),
      ],
    });

    const harness = engineSetup(mock, { teamKeys: ["ENG"] });
    const result = await runSync(harness);
    expect(result.itemsUpserted).toBe(2);
    expect(result.itemsDeleted).toBe(0);

    // Team scoping is sent upstream, and pagination follows pageInfo.
    const pages = issueQueries(mock);
    expect(pages.length).toBe(2);
    expect(JSON.stringify(pages[0]?.variables.filter)).toContain('"team":{"key":{"in":["ENG"]}}');
    expect(pages[0]?.variables.after).toBeNull();
    expect(pages[1]?.variables.after).toBe("1");
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "linear://issues/PROD-1", 50)).toHaveLength(0);

    const uri = "linear://issues/ENG-1";
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(records.length).toBeGreaterThan(0);
    const content = contentOf(harness, uri);
    expect(content).toContain("# ENG-1: Login redirect loops");
    expect(content).toContain("Team: Engineering (ENG)");
    expect(content).toContain("State: In Progress (started)");
    expect(content).toContain("Priority: High");
    expect(content).toContain("Assignee: Jane Doe <jane@acme.test>");
    expect(content).toContain("Project: Q3 Roadmap");
    expect(content).toContain("Labels: bug, auth");
    expect(content).toContain("URL: https://linear.app/acme/issue/ENG-1");
    expect(content).toContain("After SSO the redirect loops twice.");
    expect(content).toContain("## Comments");
    // Comments are chronological even though upstream returned them newest-first.
    expect(content.indexOf("Fixed in the auth branch.")).toBeGreaterThan(-1);
    expect(content.indexOf("Fixed in the auth branch.")).toBeLessThan(
      content.indexOf("Reproduced on staging."),
    );

    expect(records[0]?.validAt).toBe(Date.parse("2024-03-02T12:00:00.000Z"));
    expect(records[0]?.sourceClass).toBe("linear");
    expect(records[0]?.sourceUri).toBe(uri);
    const metadata = records[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe("ENG-1");
    expect(metadata.linearId).toBe("uuid-eng-1");
    expect(metadata.teamKey).toBe("ENG");
    expect(metadata.state).toBe("In Progress");
    expect(metadata.commentCount).toBe(2);

    const cursor = harness.store.getCursor(harness.source.id);
    expect(Object.keys(cursor.itemHashes).sort()).toEqual(["ENG-1", "ENG-2"]);
    expect(cursor.cursor).toBe("2024-03-03T08:00:00.000Z");
    expect(harness.store.get(harness.source.id)?.documentCount).toBe(2);
  });

  test("an issue with a missing identifier falls back to its id", () => {
    const markdown = renderLinearIssue({
      identifier: "ENG-7",
      title: "No description",
      team: { key: "ENG", name: "Engineering" },
      state: { name: "Backlog", type: "backlog" },
      comments: [],
    });
    expect(markdown).toContain("# ENG-7: No description");
    expect(markdown).toContain("## Description");
    expect(markdown).toContain("(no description)");
    expect(markdown).toContain("(no comments)");
    expect(markdown).toContain("Priority: —");
  });
});

// ---------------------------------------------------------------------------
// Incremental sync
// ---------------------------------------------------------------------------

describe("Linear incremental sync", () => {
  test("sends the updatedAt cursor, skips unchanged issues and re-ingests changed ones", async () => {
    const mock = startMock({
      issues: [
        issue({
          identifier: "ENG-1",
          updatedAt: "2024-03-01T11:00:00.000Z",
          comments: [
            { author: "Jane", body: "first comment marker", createdAt: "2024-03-01T09:30:00.000Z" },
          ],
        }),
        issue({ identifier: "ENG-2", updatedAt: "2024-03-01T11:00:00.000Z" }),
      ],
    });
    const harness = engineSetup(mock);

    const first = await runSync(harness);
    expect(first.itemsUpserted).toBe(2);
    expect(harness.store.getCursor(harness.source.id).cursor).toBe("2024-03-01T11:00:00.000Z");

    mock.state.requests.length = 0;
    const second = await runSync(harness);
    expect(second.itemsUpserted).toBe(0);
    expect(second.itemsSkipped).toBe(2);
    expect(second.evidenceCount).toBe(0);
    const incrementalFilter = issueQueries(mock)[0]?.variables.filter;
    expect(JSON.stringify(incrementalFilter)).toContain('"gte":"2024-03-01T11:00:00.000Z"');

    // A new comment bumps `updatedAt` upstream: exactly one issue is re-ingested.
    const changed = mock.state.issues[0] as MockIssue;
    changed.comments = [
      ...(changed.comments ?? []),
      { author: "Sam", body: "second comment marker", createdAt: "2024-03-02T08:00:00.000Z" },
    ];
    changed.updatedAt = "2024-03-02T08:00:00.000Z";

    mock.state.requests.length = 0;
    const third = await runSync(harness);
    expect(third.itemsUpserted).toBe(1);
    expect(third.itemsSkipped).toBe(1);
    const content = contentOf(harness, "linear://issues/ENG-1");
    expect(content).toContain("first comment marker");
    expect(content).toContain("second comment marker");
    expect(harness.store.getCursor(harness.source.id).cursor).toBe("2024-03-02T08:00:00.000Z");
  });

  test("a state change alone re-ingests the issue", async () => {
    const mock = startMock({
      issues: [
        issue({
          identifier: "ENG-1",
          state: { name: "Todo", type: "unstarted" },
          updatedAt: "2024-03-01T10:00:00.000Z",
        }),
      ],
    });
    const harness = engineSetup(mock);
    await runSync(harness);
    expect(contentOf(harness, "linear://issues/ENG-1")).toContain("State: Todo (unstarted)");

    mock.state.issues[0]!.state = { name: "Done", type: "completed" };
    mock.state.issues[0]!.updatedAt = "2024-03-05T10:00:00.000Z";
    const result = await runSync(harness);
    expect(result.itemsUpserted).toBe(1);
    const content = contentOf(harness, "linear://issues/ENG-1");
    expect(content).toContain("State: Done (completed)");
    expect(content).not.toContain("State: Todo (unstarted)");
  });
});

// ---------------------------------------------------------------------------
// Deletion / archival
// ---------------------------------------------------------------------------

describe("Linear retraction", () => {
  test("trashed and archived issues surface as delete events", async () => {
    const mock = startMock({
      exposeHidden: true,
      issues: [
        issue({ identifier: "ENG-1" }),
        issue({ identifier: "ENG-2", trashed: true }),
        issue({ identifier: "ENG-3", archivedAt: "2024-03-02T09:00:00.000Z" }),
      ],
    });
    const plugin = createLinearPlugin({ timeoutMs: 5_000 });
    const events: ConnectorDeltaEvent[] = [];
    for await (const event of plugin.fetchDelta(
      { baseUrl: mock.graphqlUrl, includeArchived: false },
      { apiKey: mock.state.apiKey },
      { itemHashes: {} },
      new AbortController().signal,
    )) {
      events.push(event);
    }
    const deletes = events.filter((event) => event.kind === "delete");
    expect(deletes).toHaveLength(2);
    expect(deletes).toContainEqual({
      kind: "delete",
      externalId: "ENG-2",
      sourceUri: "linear://issues/ENG-2",
    });
    expect(deletes).toContainEqual({
      kind: "delete",
      externalId: "ENG-3",
      sourceUri: "linear://issues/ENG-3",
    });
    expect(events.filter((event) => event.kind === "upsert")).toHaveLength(1);
  });

  test("trashed or archived issues retract while sibling issues are spared", async () => {
    const mock = startMock({
      issues: [
        issue({ identifier: "ENG-1", title: "Keep me", description: "keep marker content" }),
        issue({ identifier: "ENG-2", title: "Trash me", description: "trash marker content" }),
        issue({ identifier: "ENG-3", title: "Archive me", description: "archive marker content" }),
      ],
    });
    const harness = engineSetup(mock);
    const first = await runSync(harness);
    expect(first.itemsUpserted).toBe(3);

    mock.state.issues[1]!.trashed = true;
    mock.state.issues[2]!.archivedAt = "2024-03-02T09:00:00.000Z";
    const second = await runSync(harness);
    expect(second.itemsDeleted).toBe(2);
    expect(second.itemsUpserted).toBe(0);

    expect(harness.engine.listEvidenceBySource(harness.scopeId, "linear://issues/ENG-2", 50)).toHaveLength(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "linear://issues/ENG-3", 50)).toHaveLength(0);
    const keep = harness.engine.listEvidenceBySource(harness.scopeId, "linear://issues/ENG-1", 50);
    expect(keep.length).toBeGreaterThan(0);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual(["ENG-1"]);

    const stale = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "trash marker content",
      k: 5,
    });
    expect(stale.items.filter((item) => item.content.includes("trash marker")).length).toBe(0);
    const fresh = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "keep marker content",
      k: 5,
    });
    expect(fresh.items.some((item) => item.content.includes("keep marker"))).toBe(true);
  });

  test("an issue deleted upstream is retracted by the id reconciliation sweep", async () => {
    const mock = startMock({
      issues: [
        issue({ identifier: "ENG-1", title: "Keep", description: "keep sweep marker" }),
        issue({ identifier: "ENG-10", title: "Remove", description: "removed sweep marker" }),
      ],
    });
    const harness = engineSetup(mock);
    await runSync(harness);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "linear://issues/ENG-10", 50).length).toBeGreaterThan(0);

    mock.state.issues = mock.state.issues.filter((entry) => entry.identifier !== "ENG-10");
    const result = await runSync(harness);
    expect(result.itemsDeleted).toBe(1);
    // `ENG-10` must not clobber `ENG-1` (exact-URI retraction, no prefix match).
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "linear://issues/ENG-10", 50)).toHaveLength(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "linear://issues/ENG-1", 50).length).toBeGreaterThan(0);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual(["ENG-1"]);
    expect(sweepQueries(mock).length).toBeGreaterThan(0);
  });

  test("the id sweep fails open when Linear rate-limits it", async () => {
    const mock = startMock({
      rateLimitSweep: true,
      issues: [issue({ identifier: "ENG-1", description: "rate limit marker" })],
    });
    const harness = engineSetup(mock);
    const first = await runSync(harness);
    expect(first.itemsUpserted).toBe(1);
    // Nothing was retracted, and the sync still passed.
    mock.state.issues = [];
    const second = await runSync(harness);
    expect(second.itemsUpserted).toBe(0);
    expect(second.itemsDeleted).toBe(0);
    expect(harness.store.get(harness.source.id)?.lastStatus).toBe("ok");
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "linear://issues/ENG-1", 50).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Abort
// ---------------------------------------------------------------------------

describe("Linear abort", () => {
  test("abort mid-sync throws aborted and preserves the prior cursor", async () => {
    const mock = startMock({
      pageSize: 1,
      delayMs: 40,
      issues: [issue({ identifier: "ENG-1", updatedAt: "2024-03-01T10:00:00.000Z" })],
    });
    const harness = engineSetup(mock);
    const first = await runSync(harness);
    expect(first.itemsUpserted).toBe(1);
    const priorCursor = harness.store.getCursor(harness.source.id);
    expect(priorCursor.cursor).toBe("2024-03-01T10:00:00.000Z");
    const priorSyncedAt = harness.store.get(harness.source.id)?.lastSyncedAt;
    expect(priorSyncedAt).toBeNumber();

    for (const suffix of ["2", "3", "4"]) {
      mock.state.issues.push(
        issue({ identifier: `ENG-${suffix}`, updatedAt: `2024-03-0${suffix}T10:00:00.000Z` }),
      );
    }
    mock.state.requests.length = 0;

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
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("aborted");
    expect(isConnectorSyncActive(harness.source.id)).toBe(false);
    expect(harness.store.get(harness.source.id)?.lastError).toBe("Sync aborted");
    expect(harness.store.get(harness.source.id)?.lastStatus).toBe("error");
    expect(harness.store.get(harness.source.id)?.lastSyncedAt).toBe(priorSyncedAt);

    const cursor = harness.store.getCursor(harness.source.id);
    expect(cursor.cursor).toBe(priorCursor.cursor);
    expect(Object.keys(cursor.itemHashes)).toEqual(["ENG-1"]);
    expect(abortConnectorSync(harness.source.id, harness.store)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Secret hygiene
// ---------------------------------------------------------------------------

describe("Linear secret hygiene", () => {
  test("the API key never leaks into records, errors or stored config", async () => {
    const apiKey = "lin_api_super_secret_value_987";
    const mock = startMock({
      apiKey,
      issues: [issue({ identifier: "ENG-1", description: "secret hygiene marker" })],
    });
    const harness = engineSetup(mock, {}, { apiKey });
    const result = await runSync(harness);
    expect(result.itemsUpserted).toBe(1);

    const records = harness.engine.listEvidenceBySource(harness.scopeId, "linear://issues/ENG-1", 50);
    expect(records.length).toBeGreaterThan(0);
    expect(JSON.stringify(records)).not.toContain(apiKey);
    const stored = harness.store.get(harness.source.id);
    expect(JSON.stringify(stored)).not.toContain(apiKey);
    expect(stored?.secretKeys).toEqual(["apiKey"]);

    // Upstream echoes the key inside a GraphQL error → thrown *and* stored errors scrub it.
    const failing = startMock({ apiKey, echoKeyInError: true, issues: [issue({ identifier: "ENG-9" })] });
    const failingHarness = engineSetup(failing, {}, { apiKey });
    let error: unknown;
    try {
      await runSync(failingHarness);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("connector_sync_failed");
    expect((error as Error).message).not.toContain(apiKey);
    expect((error as Error).message).toContain("***");
    const row = failingHarness.store.get(failingHarness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError ?? "").not.toContain(apiKey);

    // `verify` scrubs the same echo.
    const plugin = createLinearPlugin({ timeoutMs: 5_000 });
    const verified = await plugin.verify({ baseUrl: failing.graphqlUrl }, { apiKey });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified)).not.toContain(apiKey);

    // A rejected key never reaches the stored error either.
    const wrongKey = "lin_api_revoked_value_123";
    const rejecting = startMock({ apiKey, issues: [issue({ identifier: "ENG-8" })] });
    const rejectedHarness = engineSetup(rejecting, {}, { apiKey: wrongKey });
    let rejectedError: unknown;
    try {
      await runSync(rejectedHarness);
    } catch (caught) {
      rejectedError = caught;
    }
    expect((rejectedError as Error).message).toContain("rejected the API key");
    expect((rejectedError as Error).message).not.toContain(wrongKey);
    expect(rejectedHarness.store.get(rejectedHarness.source.id)?.lastError ?? "").not.toContain(wrongKey);
  });
});
