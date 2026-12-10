/**
 * Wave 31E — TypeScript SDK parity for the multi-forge git sources, connector
 * plugins, knowledge pages, the skill compiler and scope ontology.
 *
 * The remote half asserts exact methods, URLs, query params and JSON bodies
 * against a mocked `fetch`; the embedded half runs a real in-memory engine so
 * pages, freshness, compilation and ontology patches are exercised, not stubbed.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexHttpClient,
  createLocalCortex,
  type CompiledSkillArtifact,
  type ConnectorPluginDescriptor,
  type ConnectorSourceRecord,
  type GitSourceRecord,
  type KnowledgePage,
  type KnowledgePageFreshness,
  type LocalCortexClient,
  type ScopeOntology,
  type ScopeRecord,
} from "../src/index.ts";

const clients: LocalCortexClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()?.close();
});

function newLocal(): LocalCortexClient {
  const client = createLocalCortex({
    identityPath: false,
    dbPath: ":memory:",
    principalId: "agent:wave31-sdk",
  });
  clients.push(client);
  return client;
}

const API_KEY = "cortex_ad_wave31test";
const SCOPE = "scope:wave31";
const NOW = 1_700_000_000_000;

const GIT_SOURCE: GitSourceRecord = {
  id: "conn_git_1",
  scopeId: SCOPE,
  name: "platform core",
  vendor: "gitlab",
  repoUrl: "https://gitlab.com/acme/platform/core",
  baseUrl: "https://gitlab.com",
  branch: "main",
  globs: ["**/*.md"],
  hasToken: true,
  tokenLast4: "9f2c",
  wikiEnabled: true,
  autoSyncMinutes: 60,
  consecutiveFailures: 0,
  lastCommitSha: "abc123",
  lastStatus: "ok",
  documentCount: 12,
  createdAt: NOW,
};

const CONNECTOR_SOURCE: ConnectorSourceRecord = {
  id: "conn_paperless_1",
  pluginId: "paperless-ngx",
  scopeId: SCOPE,
  name: "Finance archive",
  config: { baseUrl: "https://paperless.example", tagIds: [3, 7] },
  hasSecrets: true,
  secretKeys: ["token"],
  autoSyncMinutes: 30,
  lastStatus: "ok",
  consecutiveFailures: 0,
  documentCount: 42,
  createdAt: NOW,
};

const CONNECTOR_DESCRIPTOR: ConnectorPluginDescriptor = {
  id: "paperless-ngx",
  label: "Paperless-ngx",
  description: "Import documents from a Paperless-ngx instance.",
  configSchema: [
    { key: "baseUrl", label: "Instance URL", type: "url", required: true },
    { key: "token", label: "API token", type: "secret", required: true },
  ],
};

const PAGE: KnowledgePage = {
  pageId: "pg_wave31",
  scopeId: SCOPE,
  slug: "payments-platform",
  title: "Payments Platform",
  version: 2,
  updatedAt: NOW,
  sections: [
    {
      sectionKey: "architecture",
      heading: "Architecture",
      body: "A layered engine behind one write gateway.",
      derivedFromIds: ["ev_1"],
      quotes: [{ evidenceId: "ev_1", quote: "layered engine" }],
      beliefId: "bl_1",
      order: 0,
      proofCount: { distinctPrincipals: 1, distinctEvidenceRoots: 1, distinctSources: 1 },
    },
  ],
};

const PAGE_MARKDOWN = "# Payments Platform\n\n## Architecture\n\nA layered engine behind one write gateway.\n";

const PAGE_FRESHNESS: KnowledgePageFreshness = {
  scopeId: SCOPE,
  slug: "payments-platform",
  fresh: false,
  staleSections: [{ sectionKey: "architecture", reason: "evidence retracted", affectedIds: ["ev_1"] }],
  freshSections: [],
  checkedEvidence: 1,
  checkedBeliefs: 2,
  reasons: ["evidence retracted"],
};

const SKILL_ARTIFACT: CompiledSkillArtifact = {
  slug: "wave-31-sdk-skill",
  name: "Wave 31 SDK Skill",
  version: "1.0.0",
  description: "Compiled from signed evidence so every rule cites its provenance.",
  category: "features",
  status: "active",
  scopeId: SCOPE,
  frontmatter: {
    name: "Wave 31 SDK Skill",
    version: "1.0.0",
    description: "Compiled from signed evidence so every rule cites its provenance.",
    category: "features",
    status: "active",
    license: "Apache-2.0",
  },
  markdown: "---\nname: Wave 31 SDK Skill\n---\n\n# Wave 31 SDK Skill\n",
  rules: [],
  openContested: [],
  provenance: {
    scopeId: SCOPE,
    compiledAt: NOW,
    beliefIds: [],
    evidenceIds: [],
    beliefs: [],
    evidence: [],
    contestedBeliefIds: [],
  },
  counts: { rules: 0, evidence: 0, contested: 0 },
  warnings: [],
};

const SCOPE_RECORD: ScopeRecord = {
  id: SCOPE,
  name: "Wave 31",
  kind: "team",
  minDistinctPrincipals: 1,
  minDistinctEvidenceRoots: 1,
  requireHumanApproval: false,
  ontology: {
    schemaVersion: "cortex/ontology@1",
    entityTypes: { Service: { description: "A deployable service." } },
    edgeTypes: { OWNED_BY: { description: "Owned by a team." } },
  },
  createdAt: NOW,
  createdBy: "human:wave31",
};

const GIT_VERIFY = { valid: true, login: "acme-bot", message: "Token accepted." };
const GIT_REPOS = {
  vendor: "gitlab",
  page: 1,
  hasMore: false,
  repos: [
    {
      owner: "acme/platform",
      name: "core",
      fullName: "acme/platform/core",
      defaultBranch: "main",
      isPrivate: true,
      webUrl: "https://gitlab.com/acme/platform/core",
      cloneUrl: "https://gitlab.com/acme/platform/core.git",
    },
  ],
};
const GIT_SYNC = {
  connectionId: GIT_SOURCE.id,
  scopeId: SCOPE,
  commitSha: "def456",
  filesScanned: 10,
  filesIngested: 3,
  filesSkipped: 7,
  filesForgotten: 0,
  evidenceCount: 24,
  elapsedMs: 812,
};
const CONNECTOR_SYNC = {
  sourceId: CONNECTOR_SOURCE.id,
  pluginId: "paperless-ngx",
  scopeId: SCOPE,
  itemsUpserted: 5,
  itemsSkipped: 2,
  itemsDeleted: 1,
  evidenceCount: 9,
  elapsedMs: 400,
};

interface RecordedCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function remote(): { client: CortexHttpClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const rawBody = init?.body;
    calls.push({
      url,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof rawBody === "string" ? { body: JSON.parse(rawBody) as unknown } : {}),
    });

    const key = `${method} ${url.pathname}`;
    switch (key) {
      case "POST /v1/sources/git/verify":
        return json(GIT_VERIFY);
      case "POST /v1/sources/git/browse":
        return json(GIT_REPOS);
      case "GET /v1/sources/git":
        return json({ connections: [GIT_SOURCE] });
      case "POST /v1/sources/git":
        return json({ connection: GIT_SOURCE }, 201);
      case "PATCH /v1/sources/git/conn_git_1":
        return json({ connection: { ...GIT_SOURCE, branch: "develop" } });
      case "POST /v1/sources/git/conn_git_1/sync":
        return json({ result: GIT_SYNC });
      case "POST /v1/sources/git/conn_git_1/abort":
        return json({
          success: true,
          aborted: true,
          connection: { ...GIT_SOURCE, lastStatus: "error", lastError: "Sync aborted" },
        });
      case "DELETE /v1/sources/git/conn_git_1":
        return json({ success: true, deleted: true, purgedEvidenceCount: 12 });
      case "GET /v1/sources/github":
        return json({ connections: [{ id: "conn_gh_1", repoUrl: "https://github.com/acme/docs" }] });
      case "POST /v1/sources/github":
        return json({ connection: { id: "conn_gh_1", repoUrl: "https://github.com/acme/docs" } }, 201);
      case "POST /v1/sources/github/conn_gh_1/sync":
        return json({ result: { connectionId: "conn_gh_1", scopeId: SCOPE } });
      case "DELETE /v1/sources/github/conn_gh_1":
        return json({ deleted: true });
      case "GET /v1/connectors":
        return json({ connectors: [CONNECTOR_DESCRIPTOR] });
      case "POST /v1/connectors/paperless-ngx/verify":
        return json({ ok: true, message: "Reachable." });
      case "GET /v1/sources/connectors":
        return json({ sources: [CONNECTOR_SOURCE] });
      case "POST /v1/sources/connectors":
        return json({ source: CONNECTOR_SOURCE }, 201);
      case "PATCH /v1/sources/connectors/conn_paperless_1":
        return json({ source: { ...CONNECTOR_SOURCE, name: "Renamed archive" } });
      case "POST /v1/sources/connectors/conn_paperless_1/sync":
        return json({ result: CONNECTOR_SYNC });
      case "POST /v1/sources/connectors/conn_paperless_1/abort":
        return json({
          success: true,
          aborted: true,
          source: { ...CONNECTOR_SOURCE, lastStatus: "error", lastError: "Sync aborted" },
        });
      case "DELETE /v1/sources/connectors/conn_paperless_1":
        return json({ success: true, deleted: true, purgedEvidenceCount: 4 });
      case "GET /v1/pages":
        return json({ pages: [PAGE] });
      case "POST /v1/pages":
        return json({ page: PAGE, markdown: PAGE_MARKDOWN }, 201);
      case "GET /v1/pages/payments-platform":
        return json({ page: PAGE, markdown: PAGE_MARKDOWN });
      case "PATCH /v1/pages/payments-platform":
        return json({ page: { ...PAGE, version: PAGE.version + 1 }, markdown: PAGE_MARKDOWN });
      case "GET /v1/pages/payments-platform/freshness":
        return json({ freshness: PAGE_FRESHNESS });
      case "GET /v1/skills/compile":
        return json({ artifact: SKILL_ARTIFACT });
      case "POST /v1/scopes":
        return json({ scope: SCOPE_RECORD }, 201);
      case "PATCH /v1/scopes/scope%3Awave31":
        return json({ scope: { ...SCOPE_RECORD, name: "Wave 31 renamed" } });
      default:
        return json({ error: `unhandled ${key}` }, 404);
    }
  };

  const client = new CortexHttpClient({
    baseUrl: "http://daemon.test/",
    apiKey: API_KEY,
    scopeId: SCOPE,
    fetch: fetchImpl,
    maxRetries: 0,
    timeoutMs: 5_000,
  });
  return { client, calls };
}

describe("CortexHttpClient — multi-forge git sources", () => {
  test("verifyGitSource() posts vendor/baseUrl/token and unwraps the result", async () => {
    const { client, calls } = remote();
    const result = await client.verifyGitSource({
      vendor: "gitea",
      baseUrl: "https://git.example.org",
      token: "pat_123",
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/sources/git/verify");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.headers["X-API-Key"]).toBe(API_KEY);
    expect(call.body).toEqual({
      vendor: "gitea",
      baseUrl: "https://git.example.org",
      token: "pat_123",
    });
    expect(result).toEqual(GIT_VERIFY);
    expect(result.valid).toBe(true);
  });

  test("browseGitRepos() posts the forge selector and returns normalised repos", async () => {
    const { client, calls } = remote();
    const result = await client.browseGitRepos({
      vendor: "gitlab",
      baseUrl: "https://gitlab.com",
      page: 1,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/sources/git/browse");
    expect(call.body).toEqual({ vendor: "gitlab", baseUrl: "https://gitlab.com", page: 1 });
    expect(result.vendor).toBe("gitlab");
    expect(result.page).toBe(1);
    expect(result.hasMore).toBe(false);
    expect(result.repos).toHaveLength(1);
    expect(result.repos[0]?.fullName).toBe("acme/platform/core");
    expect(result.repos[0]?.cloneUrl).toBe("https://gitlab.com/acme/platform/core.git");
  });

  test("listGitSources() filters by the default scope and an optional vendor", async () => {
    const { client, calls } = remote();

    const sources = await client.listGitSources();
    expect(sources).toHaveLength(1);
    expect(sources[0]?.vendor).toBe("gitlab");

    await client.listGitSources({ scopeId: "scope:other", vendor: "gitea" });

    const [defaultCall, filteredCall] = calls as [RecordedCall, RecordedCall];
    expect(defaultCall.method).toBe("GET");
    expect(defaultCall.url.pathname).toBe("/v1/sources/git");
    expect(defaultCall.url.searchParams.get("scope")).toBe(SCOPE);
    expect(defaultCall.url.searchParams.get("vendor")).toBeNull();
    expect(filteredCall.url.searchParams.get("scope")).toBe("scope:other");
    expect(filteredCall.url.searchParams.get("vendor")).toBe("gitea");
  });

  test("connectGitSource() forwards every multi-forge field and defaults the scope", async () => {
    const { client, calls } = remote();
    const record = await client.connectGitSource({
      name: "platform core",
      repoUrl: "https://gitlab.com/acme/platform/core",
      vendor: "gitlab",
      baseUrl: "https://gitlab.com",
      branch: "main",
      globs: ["**/*.md"],
      autoSyncMinutes: 60,
      wikiEnabled: true,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/sources/git");
    expect(call.body).toEqual({
      scopeId: SCOPE,
      name: "platform core",
      repoUrl: "https://gitlab.com/acme/platform/core",
      vendor: "gitlab",
      baseUrl: "https://gitlab.com",
      branch: "main",
      globs: ["**/*.md"],
      autoSyncMinutes: 60,
      wikiEnabled: true,
    });
    expect(record.id).toBe(GIT_SOURCE.id);
  });

  test("updateGitSource() patches by encoded id and preserves explicit nulls", async () => {
    const { client, calls } = remote();
    const record = await client.updateGitSource(GIT_SOURCE.id, {
      branch: "develop",
      token: null,
      baseUrl: null,
      wikiEnabled: false,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("PATCH");
    expect(call.url.pathname).toBe("/v1/sources/git/conn_git_1");
    expect(call.body).toEqual({ branch: "develop", token: null, baseUrl: null, wikiEnabled: false });
    expect(record.branch).toBe("develop");
  });

  test("syncGitSource() posts to the sync route and unwraps the sync result", async () => {
    const { client, calls } = remote();
    const result = await client.syncGitSource(GIT_SOURCE.id);

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/sources/git/conn_git_1/sync");
    expect(call.body).toEqual({});
    expect(result.commitSha).toBe("def456");
    expect(result.filesIngested).toBe(3);
    expect(result.evidenceCount).toBe(24);
  });

  test("abortGitSource() lifts nested connection.lastStatus/lastError into the abort result", async () => {
    const { client, calls } = remote();
    const result = await client.abortGitSource(GIT_SOURCE.id);

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/sources/git/conn_git_1/abort");
    expect(result.aborted).toBe(true);
    expect(result.connectionId).toBe(GIT_SOURCE.id);
    expect(result.status).toBe("error");
    expect(result.message).toBe("Sync aborted");
  });

  test("deleteGitSource() adds purgeDocuments only when asked and maps purgedEvidenceCount", async () => {
    const { client, calls } = remote();

    const purged = await client.deleteGitSource(GIT_SOURCE.id, { purgeDocuments: true });
    expect(purged.deleted).toBe(true);
    expect(purged.purgedEvidenceCount).toBe(12);
    // Both names expose the exact real count the daemon reported.
    expect(purged.purgedDocuments).toBe(12);

    await client.deleteGitSource(GIT_SOURCE.id);

    const [purgeCall, plainCall] = calls as [RecordedCall, RecordedCall];
    expect(purgeCall.method).toBe("DELETE");
    expect(purgeCall.url.pathname).toBe("/v1/sources/git/conn_git_1");
    expect(purgeCall.url.searchParams.get("purgeDocuments")).toBe("true");
    expect(plainCall.url.searchParams.get("purgeDocuments")).toBeNull();
  });

  test("the legacy GitHub source methods still hit /v1/sources/github unchanged", async () => {
    const { client, calls } = remote();

    const sources = await client.listGithubSources();
    expect(sources).toHaveLength(1);

    await client.connectGithubSource({ repoUrl: "https://github.com/acme/docs", branch: "main" });
    await client.syncGithubSource("conn_gh_1");
    await client.deleteGithubSource("conn_gh_1");

    const [listCall, connectCall, syncCall, deleteCall] = calls as [
      RecordedCall,
      RecordedCall,
      RecordedCall,
      RecordedCall,
    ];
    expect(listCall.method).toBe("GET");
    expect(listCall.url.pathname).toBe("/v1/sources/github");
    expect(listCall.url.searchParams.get("scope")).toBe(SCOPE);
    expect(connectCall.method).toBe("POST");
    expect(connectCall.url.pathname).toBe("/v1/sources/github");
    expect(connectCall.body).toEqual({
      scopeId: SCOPE,
      repoUrl: "https://github.com/acme/docs",
      branch: "main",
    });
    expect(syncCall.url.pathname).toBe("/v1/sources/github/conn_gh_1/sync");
    expect(deleteCall.method).toBe("DELETE");
    expect(deleteCall.url.pathname).toBe("/v1/sources/github/conn_gh_1");
  });
});

describe("CortexHttpClient — connector plugins", () => {
  test("listConnectors() returns plugin descriptors and schemas", async () => {
    const { client, calls } = remote();
    const plugins = await client.listConnectors();

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/connectors");
    expect(call.body).toBeUndefined();
    expect(plugins).toHaveLength(1);
    expect(plugins[0]?.id).toBe("paperless-ngx");
    expect(plugins[0]?.configSchema[1]?.type).toBe("secret");
  });

  test("verifyConnector() posts config/secrets to the plugin verify route", async () => {
    const { client, calls } = remote();
    const result = await client.verifyConnector("paperless-ngx", {
      config: { baseUrl: "https://paperless.example" },
      secrets: { token: "secret_token" },
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/connectors/paperless-ngx/verify");
    expect(call.body).toEqual({
      config: { baseUrl: "https://paperless.example" },
      secrets: { token: "secret_token" },
    });
    expect(result).toEqual({ ok: true, message: "Reachable." });
  });

  test("listConnectorSources() filters by scope and plugin id", async () => {
    const { client, calls } = remote();

    const sources = await client.listConnectorSources();
    expect(sources).toHaveLength(1);
    expect(sources[0]?.pluginId).toBe("paperless-ngx");

    await client.listConnectorSources({ scopeId: "scope:other", pluginId: "paperless-ngx" });

    const [defaultCall, filteredCall] = calls as [RecordedCall, RecordedCall];
    expect(defaultCall.url.pathname).toBe("/v1/sources/connectors");
    expect(defaultCall.url.searchParams.get("scope")).toBe(SCOPE);
    expect(defaultCall.url.searchParams.get("pluginId")).toBeNull();
    expect(filteredCall.url.searchParams.get("scope")).toBe("scope:other");
    expect(filteredCall.url.searchParams.get("pluginId")).toBe("paperless-ngx");
  });

  test("connectConnectorSource() posts the full plugin config with the default scope", async () => {
    const { client, calls } = remote();
    const record = await client.connectConnectorSource({
      pluginId: "paperless-ngx",
      name: "Finance archive",
      config: { baseUrl: "https://paperless.example", tagIds: [3, 7] },
      secrets: { token: "secret_token" },
      autoSyncMinutes: 30,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/sources/connectors");
    expect(call.body).toEqual({
      scopeId: SCOPE,
      pluginId: "paperless-ngx",
      name: "Finance archive",
      config: { baseUrl: "https://paperless.example", tagIds: [3, 7] },
      secrets: { token: "secret_token" },
      autoSyncMinutes: 30,
    });
    expect(record.hasSecrets).toBe(true);
    expect(record.secretKeys).toEqual(["token"]);
  });

  test("updateConnectorSource() patches by encoded id and preserves secrets:null", async () => {
    const { client, calls } = remote();
    const record = await client.updateConnectorSource(CONNECTOR_SOURCE.id, {
      name: "Renamed archive",
      secrets: null,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("PATCH");
    expect(call.url.pathname).toBe("/v1/sources/connectors/conn_paperless_1");
    expect(call.body).toEqual({ name: "Renamed archive", secrets: null });
    expect(record.name).toBe("Renamed archive");
  });

  test("syncConnectorSource(), abortConnectorSource() and deleteConnectorSource() use the locked routes", async () => {
    const { client, calls } = remote();

    const sync = await client.syncConnectorSource(CONNECTOR_SOURCE.id);
    expect(sync.itemsUpserted).toBe(5);
    expect(sync.itemsDeleted).toBe(1);

    const abort = await client.abortConnectorSource(CONNECTOR_SOURCE.id);
    expect(abort.aborted).toBe(true);
    expect(abort.sourceId).toBe(CONNECTOR_SOURCE.id);
    expect(abort.status).toBe("error");
    expect(abort.message).toBe("Sync aborted");

    const deleted = await client.deleteConnectorSource(CONNECTOR_SOURCE.id, {
      purgeDocuments: true,
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.purgedEvidenceCount).toBe(4);
    expect(deleted.purgedDocuments).toBe(4);

    const [syncCall, abortCall, deleteCall] = calls as [RecordedCall, RecordedCall, RecordedCall];
    expect(syncCall.method).toBe("POST");
    expect(syncCall.url.pathname).toBe("/v1/sources/connectors/conn_paperless_1/sync");
    expect(abortCall.url.pathname).toBe("/v1/sources/connectors/conn_paperless_1/abort");
    expect(deleteCall.method).toBe("DELETE");
    expect(deleteCall.url.pathname).toBe("/v1/sources/connectors/conn_paperless_1");
    expect(deleteCall.url.searchParams.get("purgeDocuments")).toBe("true");
  });
});

describe("CortexHttpClient — knowledge pages & skill compiler", () => {
  test("listPages() scopes the read and returns live pages", async () => {
    const { client, calls } = remote();

    const pages = await client.listPages();
    expect(pages).toHaveLength(1);
    expect(pages[0]?.slug).toBe("payments-platform");

    await client.listPages("scope:other");

    const [defaultCall, otherCall] = calls as [RecordedCall, RecordedCall];
    expect(defaultCall.method).toBe("GET");
    expect(defaultCall.url.pathname).toBe("/v1/pages");
    expect(defaultCall.url.searchParams.get("scope")).toBe(SCOPE);
    expect(otherCall.url.searchParams.get("scope")).toBe("scope:other");
  });

  test("createPage() posts the section inputs and unwraps page + markdown", async () => {
    const { client, calls } = remote();
    const sections = [
      {
        sectionKey: "architecture",
        heading: "Architecture",
        body: "A layered engine behind one write gateway.",
        derivedFromIds: ["ev_1"],
        quotes: [{ evidenceId: "ev_1", quote: "layered engine" }],
        order: 0,
      },
    ];
    const created = await client.createPage({
      slug: "payments-platform",
      title: "Payments Platform",
      sections,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/pages");
    expect(call.body).toEqual({
      scopeId: SCOPE,
      slug: "payments-platform",
      title: "Payments Platform",
      sections,
    });
    expect(created.page.pageId).toBe("pg_wave31");
    expect(created.page.sections[0]?.proofCount.distinctSources).toBe(1);
    expect(created.markdown).toBe(PAGE_MARKDOWN);
  });

  test("getPage() reads one slug inside the requested scope", async () => {
    const { client, calls } = remote();
    const loaded = await client.getPage("payments-platform");

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/pages/payments-platform");
    expect(call.url.searchParams.get("scope")).toBe(SCOPE);
    expect(loaded.page.slug).toBe("payments-platform");
    expect(loaded.markdown).toContain("## Architecture");
  });

  test("patchPage() posts structured delta ops with an optional reason", async () => {
    const { client, calls } = remote();
    const ops = [
      {
        op: "upsert_section" as const,
        sectionKey: "sla",
        heading: "SLA",
        body: "Availability is 99.9% per calendar month.",
        derivedFromIds: ["ev_2"],
        quotes: [{ evidenceId: "ev_2", quote: "99.9%" }],
      },
      { op: "rename_title" as const, title: "Payments Platform v2" },
    ];
    const patched = await client.patchPage("payments-platform", {
      ops,
      reason: "quarterly refresh",
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("PATCH");
    expect(call.url.pathname).toBe("/v1/pages/payments-platform");
    expect(call.body).toEqual({
      scopeId: SCOPE,
      ops,
      reason: "quarterly refresh",
    });
    expect(patched.page.version).toBe(PAGE.version + 1);
    expect(patched.markdown).toBe(PAGE_MARKDOWN);
  });

  test("pageFreshness() reads the freshness route, never the page", async () => {
    const { client, calls } = remote();
    const freshness = await client.pageFreshness("payments-platform");

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/pages/payments-platform/freshness");
    expect(call.url.searchParams.get("scope")).toBe(SCOPE);
    expect(freshness.fresh).toBe(false);
    expect(freshness.staleSections[0]?.sectionKey).toBe("architecture");
    expect(freshness.staleSections[0]?.affectedIds).toEqual(["ev_1"]);
  });

  test("compileSkill() maps options onto the query string and unwraps the artifact", async () => {
    const { client, calls } = remote();
    const artifact = await client.compileSkill({
      name: "Wave 31 SDK Skill",
      description: "Compiled from signed evidence so every rule cites its provenance.",
      version: "1.0.0",
      category: "features",
      claimKeys: ["deploy.window", "answer.abstention"],
      standings: ["accepted", "corroborated"],
      maxBeliefs: 25,
      includeContested: true,
      compiledAt: NOW,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/skills/compile");
    expect(call.url.searchParams.get("scope")).toBe(SCOPE);
    expect(call.url.searchParams.get("name")).toBe("Wave 31 SDK Skill");
    expect(call.url.searchParams.get("version")).toBe("1.0.0");
    expect(call.url.searchParams.get("category")).toBe("features");
    // Repeated `claimKey` entries match the daemon's `getAll("claimKey")`.
    expect(call.url.searchParams.getAll("claimKey")).toEqual([
      "deploy.window",
      "answer.abstention",
    ]);
    expect(call.url.searchParams.get("claimKeys")).toBeNull();
    expect(call.url.searchParams.get("standings")).toBe("accepted,corroborated");
    expect(call.url.searchParams.get("maxBeliefs")).toBe("25");
    expect(call.url.searchParams.get("includeContested")).toBe("true");
    expect(call.url.searchParams.get("compiledAt")).toBe(String(NOW));
    expect(artifact.slug).toBe("wave-31-sdk-skill");
    expect(artifact.frontmatter.license).toBe("Apache-2.0");

    // Optional selectors are simply absent, never empty CSV params.
    await client.compileSkill({
      name: "Minimal",
      description: "A minimal compile with no claim-key filter.",
    });
    const minimal = calls[1] as RecordedCall;
    expect(minimal.url.searchParams.getAll("claimKey")).toEqual([]);
    expect(minimal.url.searchParams.get("claimKeys")).toBeNull();
    expect(minimal.url.searchParams.get("compiledAt")).toBeNull();
  });
});

describe("CortexHttpClient — scope ontology", () => {
  const ONTOLOGY: ScopeOntology = {
    schemaVersion: "cortex/ontology@1",
    entityTypes: { Service: { description: "A deployable service." } },
    edgeTypes: { OWNED_BY: { description: "Owned by a team." } },
  };

  test("createScope() forwards the optional ontology inside the scope body", async () => {
    const { client, calls } = remote();
    const scope = await client.createScope({ name: "Wave 31", kind: "team", ontology: ONTOLOGY });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/scopes");
    expect(call.body).toEqual({ name: "Wave 31", kind: "team", ontology: ONTOLOGY });
    expect(scope.id).toBe(SCOPE);
    expect(scope.ontology).toEqual(ONTOLOGY);
  });

  test("updateScope() PATCHes by encoded id, keeps snake_case body and passes ontology:null through", async () => {
    const { client, calls } = remote();

    const renamed = await client.updateScope(SCOPE, {
      name: "Wave 31 renamed",
      requireHumanApproval: true,
      ontology: ONTOLOGY,
    });
    expect(renamed.name).toBe("Wave 31 renamed");

    await client.updateScope(SCOPE, { ontology: null });
    await client.updateScope(SCOPE, { minDistinctPrincipals: 2 });

    const [renameCall, nullCall, thresholdCall] = calls as [
      RecordedCall,
      RecordedCall,
      RecordedCall,
    ];
    expect(renameCall.method).toBe("PATCH");
    expect(renameCall.url.pathname).toBe("/v1/scopes/scope%3Awave31");
    expect(renameCall.body).toEqual({
      name: "Wave 31 renamed",
      require_human_approval: true,
      ontology: ONTOLOGY,
    });
    expect(nullCall.body).toEqual({ ontology: null });
    expect(thresholdCall.body).toEqual({ min_distinct_principals: 2 });
  });
});

describe("LocalCortexClient — knowledge pages & skill compiler", () => {
  test("creates, reloads, lists and patches a page against the real engine", async () => {
    const client = newLocal();
    const scope = client.defaultScopeId;

    const architecture = await client.record({
      content: "The payments service is a layered engine behind one write gateway.",
      sourceUri: "https://docs.example.com/architecture",
      sourceClass: "test",
    });
    const sla = await client.record({
      content: "The vendor SLA is 99.9% availability per calendar month.",
      sourceUri: "https://sla.example.net/sla",
      sourceClass: "test",
    });

    const created = await client.createPage({
      slug: "payments-platform",
      title: "Payments Platform",
      sections: [
        {
          sectionKey: "architecture",
          heading: "Architecture",
          body: "A layered engine behind one write gateway.",
          derivedFromIds: [architecture.id],
          quotes: [{ evidenceId: architecture.id, quote: "layered engine" }],
          order: 0,
        },
      ],
    });

    expect(created.page.pageId).toStartWith("pg_");
    expect(created.page.scopeId).toBe(scope);
    expect(created.page.version).toBe(1);
    expect(created.markdown).toContain("# Payments Platform");
    expect(created.markdown).toContain("## Architecture");
    expect(created.markdown).toContain("layered engine");

    const loaded = await client.getPage("payments-platform");
    expect(loaded.page).toEqual(created.page);
    expect(loaded.markdown).toBe(created.markdown);

    expect(await client.listPages()).toHaveLength(1);
    await client.createScope({ id: "scope:wave31-empty", name: "empty scope", kind: "team" });
    expect(await client.listPages("scope:wave31-empty")).toHaveLength(0);

    const patched = await client.patchPage("payments-platform", {
      ops: [
        {
          op: "upsert_section",
          sectionKey: "sla",
          heading: "SLA",
          body: "Availability is 99.9% per calendar month.",
          derivedFromIds: [sla.id],
          quotes: [{ evidenceId: sla.id, quote: "99.9%" }],
          order: 1,
        },
        { op: "rename_title", title: "Payments Platform v2" },
      ],
      reason: "quarterly refresh",
    });
    expect(patched.page.version).toBeGreaterThan(created.page.version);
    expect(patched.page.title).toBe("Payments Platform v2");
    expect(patched.page.sections.map((section) => section.sectionKey)).toEqual([
      "architecture",
      "sla",
    ]);
    expect(patched.markdown).toContain("## SLA");
  });

  test("pageFreshness() turns stale when a cited evidence record is forgotten", async () => {
    const client = newLocal();
    const first = await client.record({
      content: "Deploys run on Tuesdays from the release branch.",
      sourceUri: "https://docs.example.com/deploy",
      sourceClass: "test",
    });
    const second = await client.record({
      content: "The rollback window is thirty minutes.",
      sourceUri: "https://docs.example.com/rollback",
      sourceClass: "test",
    });

    await client.createPage({
      slug: "release-runbook",
      title: "Release Runbook",
      sections: [
        {
          sectionKey: "deploy",
          heading: "Deploy",
          body: "Deploys run on Tuesdays.",
          derivedFromIds: [first.id],
          order: 0,
        },
        {
          sectionKey: "rollback",
          heading: "Rollback",
          body: "The rollback window is thirty minutes.",
          derivedFromIds: [second.id],
          order: 1,
        },
      ],
    });

    const fresh = await client.pageFreshness("release-runbook");
    expect(fresh.fresh).toBe(true);
    expect(fresh.staleSections).toHaveLength(0);
    expect(fresh.freshSections).toEqual(["deploy", "rollback"]);

    await client.forget({ evidenceId: second.id, reason: "superseded runbook" });

    const stale = await client.pageFreshness("release-runbook");
    expect(stale.fresh).toBe(false);
    expect(stale.staleSections.map((section) => section.sectionKey)).toEqual(["rollback"]);
    expect(stale.staleSections[0]?.affectedIds).toContain(second.id);
  });

  test("compileSkill() compiles accepted beliefs into a SKILL.md artifact", async () => {
    const client = newLocal();
    const scope = client.defaultScopeId;

    const evidence = await client.record({
      content: "The deploy window is Tuesday at 10:00 UTC.",
      sourceUri: "https://docs.example.com/deploy-window",
      sourceClass: "test",
    });
    await client.assert({
      kind: "fact",
      claimKey: "deploy.window",
      content: "The deploy window is Tuesday.",
      derivedFrom: [evidence.id],
      quotes: ["The deploy window is Tuesday at 10:00 UTC."],
    });

    const artifact = await client.compileSkill({
      name: "Wave 31 SDK Skill",
      description: "Compiled from signed evidence so every rule cites its provenance.",
      category: "features",
    });

    expect(artifact.scopeId).toBe(scope);
    expect(artifact.slug).toBe("wave-31-sdk-skill");
    expect(artifact.rules).toHaveLength(1);
    expect(artifact.rules[0]?.claimKey).toBe("deploy.window");
    expect(artifact.rules[0]?.evidence[0]?.evidenceId).toBe(evidence.id);
    expect(artifact.markdown).toContain("name: Wave 31 SDK Skill");
    expect(artifact.markdown).toContain(`[${artifact.rules[0]?.beliefId}]`);
    expect(artifact.counts.rules).toBe(1);
  });
});

describe("LocalCortexClient — scope ontology", () => {
  const ONTOLOGY: ScopeOntology = {
    schemaVersion: "cortex/ontology@1",
    entityTypes: {
      Service: { description: "A deployable service owned by a team." },
      Team: { description: "An owning team." },
    },
    edgeTypes: {
      OWNED_BY: { description: "A service is owned by a team." },
    },
    edgeTypeMap: [
      { sourceType: "Service", targetType: "Team", allowedPredicates: ["OWNED_BY"] },
    ],
  };

  test("createScope() persists the ontology and updateScope() patches then removes it", async () => {
    const client = newLocal();

    const created = await client.createScope({
      id: "scope:wave31-ontology",
      name: "Wave 31 ontology",
      kind: "team",
      ontology: ONTOLOGY,
    });
    expect(created.ontology).toEqual(ONTOLOGY);

    const renamed = await client.updateScope("scope:wave31-ontology", {
      name: "Wave 31 ontology renamed",
      ontology: ONTOLOGY,
    });
    expect(renamed.name).toBe("Wave 31 ontology renamed");
    expect(renamed.ontology).toEqual(ONTOLOGY);

    const removed = await client.updateScope("scope:wave31-ontology", { ontology: null });
    expect(removed.name).toBe("Wave 31 ontology renamed");
    expect(removed.ontology).toBeUndefined();

    const thresholded = await client.updateScope("scope:wave31-ontology", {
      minDistinctPrincipals: 3,
    });
    expect(thresholded.minDistinctPrincipals).toBe(3);
    expect(client.engine.getScope("scope:wave31-ontology")?.minDistinctPrincipals).toBe(3);
  });

  test("updateScope() rejects a malformed ontology and leaves the scope untouched", async () => {
    const client = newLocal();
    await client.createScope({ id: "scope:wave31-bad", name: "bad ontology", kind: "team" });

    let error: unknown;
    try {
      await client.updateScope("scope:wave31-bad", {
        ontology: {
          schemaVersion: "cortex/ontology@1",
          entityTypes: { lowercase: { description: "Not PascalCase." } },
          edgeTypes: {},
        } as unknown as ScopeOntology,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeDefined();
    expect(client.engine.getScope("scope:wave31-bad")?.ontology).toBeUndefined();
  });
});
