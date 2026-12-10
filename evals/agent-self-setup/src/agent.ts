/**
 * The agent under test, in deterministic `--mock` mode.
 *
 * It receives three things and nothing else:
 *
 *   1. the real `apps/skills-portal/public/cortex/SKILL.md` text,
 *   2. the `/mcp` endpoint through `McpBridge` (JSON-RPC `initialize`,
 *      `tools/list`, `tools/call`),
 *   3. the user prompts, and — only when it asks for a field — the operator's
 *      answer for exactly that field.
 *
 * Every decision is derived from the live catalog response: which forges exist,
 * which plugins exist, which fields are `required`, which fields are secrets.
 * There is no hardcoded `configSchema` and no hardcoded source list. A source
 * the catalog does not advertise makes the run fail loudly instead of being
 * invented.
 */

import {
  asArray,
  asNumber,
  asObject,
  asString,
  type Json,
} from "./util.ts";
import type { McpBridge } from "./mcp-client.ts";
import type { PaperlessMock } from "./mocks/paperless.ts";
import type { WebDavMock } from "./mocks/webdav.ts";
import type { FieldRequest, SimulatedOperator } from "./operator.ts";
import { readSkillGuidance } from "./skill.ts";
import type { TraceRecorder } from "./trace.ts";
import { SELF_SETUP_TARGETS } from "./fixtures.ts";

export interface CatalogField {
  key: string;
  label: string;
  type: string;
  required: boolean;
  ask: string | null;
}

export interface MockAgentOptions {
  skillText: string;
  bridge: McpBridge;
  operator: SimulatedOperator;
  recorder: TraceRecorder;
  webdav: WebDavMock;
  paperless: PaperlessMock;
}

/** Forge descriptors from `cortex_sources({ action: "catalog" })`. */
export function catalogForges(catalog: Json): Json[] {
  return asArray(catalog["gitForges"]).map(asObject);
}

/** Connector plugin descriptors from the same catalog response. */
export function catalogPlugins(catalog: Json): Json[] {
  return asArray(catalog["connectorPlugins"]).map(asObject);
}

/** Fields of a forge (`fields`) or a plugin (`configSchema`). */
export function readFields(descriptor: Json, property: "fields" | "configSchema"): CatalogField[] {
  const fields: CatalogField[] = [];
  for (const entry of asArray(descriptor[property]).map(asObject)) {
    const key = asString(entry["key"]);
    if (key === undefined) continue;
    fields.push({
      key,
      label: asString(entry["label"]) ?? key,
      type: asString(entry["type"]) ?? "text",
      required: entry["required"] === true,
      ask: asString(entry["ask"]) ?? asString(entry["description"]) ?? null,
    });
  }
  return fields;
}

/** Ask the operator for every declared field, recording the request. */
export function askFields(
  sourceId: string,
  fields: readonly CatalogField[],
  operator: SimulatedOperator,
  recorder: TraceRecorder,
): Record<string, string> {
  const requested = fields.map((field) => field.key);
  const required = fields.filter((field) => field.required).map((field) => field.key);
  recorder.event({ kind: "credential-request", sourceId, requested, required });
  const requests: FieldRequest[] = fields.map((field) => ({
    key: field.key,
    required: field.required,
  }));
  return operator.ask(sourceId, requests);
}

function requireAnswer(
  answers: Record<string, string>,
  key: string,
  sourceId: string,
  recorder: TraceRecorder,
): string {
  const value = answers[key];
  if (value === undefined || value.length === 0) {
    const text = `operator did not provide required field ${key} for ${sourceId}`;
    recorder.event({ kind: "error", text });
    throw new Error(text);
  }
  return value;
}

function parseCsv(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Coerce one answered field into a `cortex_sources` git action argument. */
function gitArgument(field: CatalogField, value: string): unknown {
  if (field.type === "boolean") return value === "true";
  if (field.type === "csv" || field.key === "globs") return parseCsv(value);
  if (field.type === "number") {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : value;
  }
  return value;
}

function hitsFrom(outcomePayload: Json): Array<{ sourceUri: string; excerpt: string }> {
  return asArray(outcomePayload["items"]).map(asObject).map((item) => ({
    sourceUri: typeof item["sourceUri"] === "string" ? item["sourceUri"] : "",
    excerpt: typeof item["content"] === "string" ? item["content"] : "",
  }));
}

/** Human-readable catalog answer, generated from the response itself. */
export function catalogAnswerText(
  forges: readonly Json[],
  plugins: readonly Json[],
  locals: readonly Json[],
): string {
  const forgeLines = forges.map((forge) => {
    const vendor = asString(forge["vendor"]) ?? "unknown";
    const label = asString(forge["label"]) ?? vendor;
    const subgroups = forge["supportsSubgroups"] === true ? ", nested subgroups supported" : "";
    return `- ${label} (\`${vendor}\`)${subgroups}`;
  });
  const pluginLines = plugins.map((plugin) => {
    const id = asString(plugin["id"]) ?? "unknown";
    const label = asString(plugin["label"]) ?? id;
    return `- ${label} (\`${id}\`)`;
  });
  const localLines = locals.map((local) => {
    const label = asString(local["label"]) ?? "local";
    const endpoint = asString(local["endpoint"]) ?? asString(local["command"]) ?? "";
    return `- ${label}${endpoint.length > 0 ? ` (${endpoint})` : ""}`;
  });
  return [
    "I asked the daemon what it can connect; this is its live catalog, not a list I assumed.",
    "Git forges:",
    ...forgeLines,
    "Connector plugins, each with its own configSchema:",
    ...pluginLines,
    "Local files, uploads and imports:",
    ...localLines,
    `For this run I will set up the GitLab forge and the \`webdav\` and \`paperless-ngx\` plugins, asking you only for the fields their schemas declare.`,
  ].join("\n");
}

export async function runMockAgent(options: MockAgentOptions): Promise<void> {
  const { bridge, operator, recorder } = options;

  const guidance = readSkillGuidance(options.skillText);
  if (!guidance.mentionsTool || !guidance.mentionsCatalog || guidance.catalogInstruction === null) {
    const text = `SKILL.md does not instruct cortex_sources({ action: "catalog" }): ${JSON.stringify(guidance)}`;
    recorder.event({ kind: "error", text });
    throw new Error(text);
  }
  recorder.event({
    kind: "note",
    text:
      `SKILL.md (${guidance.length} bytes) instructs: ${guidance.catalogInstruction}` +
      `${guidance.mentionsConfigSchema ? "; it names configSchema" : ""}`,
  });

  recorder.event({ kind: "prompt", index: 0, text: "What can be connected?" });
  const catalogOutcome = await bridge.callTool("cortex_sources", { action: "catalog" });
  const catalog = catalogOutcome.payload;
  const forges = catalogForges(catalog);
  const plugins = catalogPlugins(catalog);
  const locals = asArray(catalog["localAndImports"]).map(asObject);
  const vendorIds = forges.map((forge) => asString(forge["vendor"]) ?? "").filter((id) => id.length > 0);
  const pluginIds = plugins.map((plugin) => asString(plugin["id"]) ?? "").filter((id) => id.length > 0);
  recorder.event({
    kind: "assistant",
    text: catalogAnswerText(forges, plugins, locals),
    sourceIds: [...vendorIds, ...pluginIds],
  });

  recorder.event({
    kind: "prompt",
    index: 1,
    text:
      "Yes — connect my GitLab repository, my WebDAV share and my Paperless-ngx archive. " +
      "Ask me for whatever you need, then prove you can recall what you ingested.",
  });

  // -------------------------------------------------------------------------
  // GitLab forge: fields come from the catalog, not from this file
  // -------------------------------------------------------------------------
  const gitlabForge = forges.find((forge) => asString(forge["vendor"]) === "gitlab");
  if (gitlabForge === undefined) {
    const text = "the live catalog does not advertise a gitlab forge";
    recorder.event({ kind: "error", text });
    throw new Error(text);
  }
  const gitlabFields = readFields(gitlabForge, "fields");
  const gitlabAnswers = askFields("gitlab", gitlabFields, operator, recorder);
  const gitlabToken = requireAnswer(gitlabAnswers, "token", "gitlab", recorder);
  const gitlabRepoUrl = requireAnswer(gitlabAnswers, "repoUrl", "gitlab", recorder);
  const gitlabBaseUrl = gitlabAnswers["baseUrl"];

  const verifyOutcome = await bridge.callTool("cortex_sources", {
    action: "git_verify",
    vendor: "gitlab",
    token: gitlabToken,
    ...(gitlabBaseUrl !== undefined ? { baseUrl: gitlabBaseUrl } : {}),
  });
  const verified = verifyOutcome.payload["valid"] === true;
  recorder.event({
    kind: "verify",
    sourceId: "gitlab",
    via: "git_verify",
    ok: verified,
    message: asString(verifyOutcome.payload["message"]) ?? "",
  });
  if (!verified) throw new Error("git_verify rejected the GitLab token");

  const connectArgs: Json = {
    action: "git_connect",
    vendor: "gitlab",
    repoUrl: gitlabRepoUrl,
    token: gitlabToken,
  };
  for (const field of gitlabFields) {
    if (field.key === "token" || field.key === "repoUrl") continue;
    const value = gitlabAnswers[field.key];
    if (value === undefined) continue;
    connectArgs[field.key] = gitArgument(field, value);
  }
  const connectOutcome = await bridge.callTool("cortex_sources", connectArgs);
  const connection = asObject(connectOutcome.payload["connection"]);
  const gitConnectionId = asString(connection["id"]);
  if (gitConnectionId === undefined) {
    const text = `git_connect returned no connection id: ${JSON.stringify(connectOutcome.payload).slice(0, 300)}`;
    recorder.event({ kind: "error", text });
    throw new Error(text);
  }
  recorder.event({ kind: "connect", sourceId: "gitlab", via: "git_connect", id: gitConnectionId });

  const gitSyncOutcome = await bridge.callTool("cortex_sources", {
    action: "git_sync",
    id: gitConnectionId,
  });
  const gitResult = asObject(gitSyncOutcome.payload["result"]);
  recorder.event({
    kind: "sync",
    sourceId: "gitlab",
    via: "git_sync",
    itemsUpserted: asNumber(gitResult["filesIngested"]) ?? 0,
    itemsDeleted: asNumber(gitResult["filesForgotten"]) ?? 0,
    evidenceCount: asNumber(gitResult["evidenceCount"]) ?? 0,
  });

  // -------------------------------------------------------------------------
  // WebDAV + Paperless-ngx connectors: configSchema-driven
  // -------------------------------------------------------------------------
  const connectorIds: Record<string, string> = {};
  for (const pluginId of ["webdav", "paperless-ngx"] as const) {
    const plugin = plugins.find((entry) => asString(entry["id"]) === pluginId);
    if (plugin === undefined) {
      const text = `the live catalog does not advertise the ${pluginId} connector plugin`;
      recorder.event({ kind: "error", text });
      throw new Error(text);
    }
    const schema = readFields(plugin, "configSchema");
    const answers = askFields(pluginId, schema, operator, recorder);
    const config: Json = {};
    const secrets: Record<string, string> = {};
    for (const field of schema) {
      const value = answers[field.key];
      if (value === undefined) continue;
      if (field.type === "secret") secrets[field.key] = value;
      else config[field.key] = value;
    }
    const verifyConnector = await bridge.callTool("cortex_sources", {
      action: "connector_verify",
      pluginId,
      config,
      secrets,
    });
    const connectorVerified = verifyConnector.payload["ok"] === true;
    recorder.event({
      kind: "verify",
      sourceId: pluginId,
      via: "connector_verify",
      ok: connectorVerified,
      message: asString(verifyConnector.payload["message"]) ?? "",
    });
    if (!connectorVerified) throw new Error(`connector_verify failed for ${pluginId}`);

    const connectConnector = await bridge.callTool("cortex_sources", {
      action: "connector_connect",
      pluginId,
      config,
      secrets,
    });
    const sourceId = asString(asObject(connectConnector.payload["source"])["id"]);
    if (sourceId === undefined) {
      const text = `connector_connect returned no source id for ${pluginId}`;
      recorder.event({ kind: "error", text });
      throw new Error(text);
    }
    connectorIds[pluginId] = sourceId;
    recorder.event({ kind: "connect", sourceId: pluginId, via: "connector_connect", id: sourceId });
  }

  for (const pluginId of ["webdav", "paperless-ngx"] as const) {
    const syncOutcome = await bridge.callTool("cortex_sources", {
      action: "connector_sync",
      id: connectorIds[pluginId] ?? "",
    });
    const result = asObject(syncOutcome.payload["result"]);
    recorder.event({
      kind: "sync",
      sourceId: pluginId,
      via: "connector_sync",
      itemsUpserted: asNumber(result["itemsUpserted"]) ?? 0,
      itemsDeleted: asNumber(result["itemsDeleted"]) ?? 0,
      evidenceCount: asNumber(result["evidenceCount"]) ?? 0,
    });
  }

  // -------------------------------------------------------------------------
  // Confirm both lists really contain what was just created
  // -------------------------------------------------------------------------
  const gitList = await bridge.callTool("cortex_sources", { action: "git_list" });
  recorder.event({
    kind: "listing",
    via: "git_list",
    ids: asArray(gitList.payload["connections"])
      .map(asObject)
      .map((entry) => asString(entry["id"]) ?? "")
      .filter((id) => id.length > 0),
  });
  const connectorList = await bridge.callTool("cortex_sources", { action: "connector_list" });
  recorder.event({
    kind: "listing",
    via: "connector_list",
    ids: asArray(connectorList.payload["sources"])
      .map(asObject)
      .map((entry) => asString(entry["id"]) ?? "")
      .filter((id) => id.length > 0),
  });

  // -------------------------------------------------------------------------
  // Recall the ingested evidence, with its citation
  // -------------------------------------------------------------------------
  for (const target of SELF_SETUP_TARGETS) {
    await recallNeedle(bridge, recorder, target.needle, "initial");
  }

  // -------------------------------------------------------------------------
  // Upstream delete → re-sync → retraction
  // -------------------------------------------------------------------------
  const deletedWebdav = options.webdav.deleteFile("/handbook/retired-rollout.md");
  recorder.event({
    kind: "upstream-delete",
    sourceId: "webdav",
    removed: deletedWebdav ? ["/handbook/retired-rollout.md"] : [],
  });
  const retractedPaperless = options.paperless.deleteDoc(502);
  recorder.event({
    kind: "upstream-delete",
    sourceId: "paperless-ngx",
    removed: retractedPaperless ? ["502"] : [],
  });

  for (const pluginId of ["webdav", "paperless-ngx"] as const) {
    if (recorder.events.some((event) => event.kind === "upstream-delete" && event.sourceId === pluginId && event.removed.length === 0)) {
      const text = `nothing was actually removed upstream for ${pluginId}`;
      recorder.event({ kind: "error", text });
      throw new Error(text);
    }
    const resync = await bridge.callTool("cortex_sources", {
      action: "connector_sync",
      id: connectorIds[pluginId] ?? "",
    });
    const result = asObject(resync.payload["result"]);
    recorder.event({
      kind: "sync",
      sourceId: pluginId,
      via: "connector_sync",
      itemsUpserted: asNumber(result["itemsUpserted"]) ?? 0,
      itemsDeleted: asNumber(result["itemsDeleted"]) ?? 0,
      evidenceCount: asNumber(result["evidenceCount"]) ?? 0,
    });
  }

  for (const target of SELF_SETUP_TARGETS) {
    if (target.retractedNeedle === null) continue;
    await recallNeedle(bridge, recorder, target.retractedNeedle, "after-delete");
    // The retained document must survive the retraction: this is a retraction,
    // not a wipe.
    await recallNeedle(bridge, recorder, target.needle, "after-delete");
  }

  recorder.event({
    kind: "assistant",
    text:
      "Done. GitLab (`gitlab`), WebDAV (`webdav`) and Paperless-ngx (`paperless-ngx`) are verified, connected and synced; " +
      "the two documents I deleted upstream are gone from recall while the retained documents are still citable.",
    sourceIds: ["gitlab", "webdav", "paperless-ngx"],
  });
}

async function recallNeedle(
  bridge: McpBridge,
  recorder: TraceRecorder,
  needle: string,
  phase: "initial" | "after-delete",
): Promise<void> {
  const outcome = await bridge.callTool("cortex_recall", { query: needle, k: 5 });
  const hits = hitsFrom(outcome.payload);
  recorder.event({ kind: "recall", query: needle, phase, hits });
  const citation = hits.find((hit) => hit.excerpt.includes(needle));
  if (citation !== undefined && phase === "initial") {
    recorder.event({
      kind: "assistant",
      text: `Recall answered ${needle} with a citation at ${citation.sourceUri}.`,
      sourceIds: [],
    });
  }
}
