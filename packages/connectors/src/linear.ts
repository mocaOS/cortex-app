/**
 * Linear connector.
 *
 * Pure `fetch` against the Linear GraphQL API (`POST /graphql`), zero extra npm
 * dependencies, read-only with a personal API key:
 *
 * - `verify()` reads `viewer` + `organization` once and turns `401`/`403` (or a
 *   GraphQL `AUTHENTICATION_ERROR`) into plain-language diagnostics instead of
 *   opaque failures.
 * - `fetchDelta()` pages through `issues(first: 50, after:)` with an
 *   `updatedAt: { gte: $since }` cursor filter (and an optional `team.key.in`
 *   scope), renders every issue plus its comments as one contextual Markdown
 *   document, and advances the cursor to the highest `updatedAt` it saw.
 * - `validAt` is the upstream `updatedAt` (falling back to `createdAt`), so
 *   recalled evidence keeps its upstream temporal position.
 * - Trashed / archived issues retract immediately, and a full-ID reconciliation
 *   sweep compares the live issue ids with the ids tracked in the cursor so an
 *   issue deleted (or moved out of the configured teams) upstream is retracted
 *   on the next sync. The sweep fails open when Linear rate-limits it.
 *
 * Every id in a `sourceUri` (`linear://issues/<identifier>`) is stable, so
 * retraction through the engine's exact-URI forget is precise and idempotent.
 */

import { CortexError, sha256Hex } from "@mocaos/cortex-core";

import { assertNoConfigSecrets, scrubConnectorSecrets } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorSyncCursor,
  ConnectorVerifyResult,
} from "./types.ts";

export interface LinearConfig {
  /** Optional team keys (`ENG`) to scope the sync; empty means every team. */
  teamKeys?: string[] | string;
  /** Include archived issues instead of treating them as retracted. */
  includeArchived?: boolean;
  /** Upper bound on issues read in one sync (default 1000). */
  maxIssues?: number;
  /** GraphQL endpoint override for a proxy or a hermetic test server. */
  baseUrl?: string;
}

export const DEFAULT_LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

/** Default ceiling on issues read in one sync. */
export const DEFAULT_LINEAR_MAX_ISSUES = 1000;

/** Absolute ceiling accepted from configuration for one sync run. */
export const MAX_LINEAR_ISSUES_PER_SYNC = 5000;

/** Issues requested per delta page (Linear caps at 50 for nested reads). */
const ISSUE_PAGE_SIZE = 50;

/** Issues requested per page of the id-only reconciliation sweep. */
const ID_SWEEP_PAGE_SIZE = 250;

/** Safety bound for pagination loops against a misbehaving upstream. */
const MAX_PAGES = 500;

const DEFAULT_TIMEOUT_MS = 20_000;

const VERIFY_QUERY = `query Viewer {
  viewer { id name email }
  organization { id name }
}`;

const ISSUES_QUERY = `query Issues($first: Int!, $after: String, $filter: IssueFilter, $includeArchived: Boolean) {
  issues(first: $first, after: $after, filter: $filter, includeArchived: $includeArchived) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      identifier
      title
      description
      url
      priority
      priorityLabel
      createdAt
      updatedAt
      archivedAt
      trashed
      state { name type }
      team { key name }
      assignee { name email }
      creator { name }
      labels { nodes { name } }
      project { name }
      comments(first: 100) { nodes { id body createdAt updatedAt user { name } } }
    }
  }
}`;

const ISSUE_IDS_QUERY = `query IssueIds($first: Int!, $after: String, $filter: IssueFilter, $includeArchived: Boolean) {
  issues(first: $first, after: $after, filter: $filter, includeArchived: $includeArchived) {
    pageInfo { hasNextPage endCursor }
    nodes { id identifier trashed archivedAt }
  }
}`;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "apiKey",
    label: "API key",
    type: "secret",
    required: true,
    placeholder: "lin_api_...",
    description:
      "Personal API key from Linear → Settings → API. Encrypted at rest (AES-256-GCM).",
  },
  {
    key: "teamKeys",
    label: "Team keys",
    type: "csv",
    placeholder: "ENG, PROD",
    description: "Optional comma-separated Linear team keys to scope sync. Empty means every team.",
  },
  {
    key: "includeArchived",
    label: "Include archived issues",
    type: "boolean",
    defaultValue: false,
    description: "Keep archived issues searchable instead of retracting them.",
  },
  {
    key: "maxIssues",
    label: "Maximum issues per sync",
    type: "number",
    defaultValue: DEFAULT_LINEAR_MAX_ISSUES,
    description: "Safety cap on how many issues one sync reads (default 1000).",
  },
  {
    key: "baseUrl",
    label: "GraphQL endpoint",
    type: "url",
    defaultValue: DEFAULT_LINEAR_GRAPHQL_URL,
    description: "Optional GraphQL endpoint override for proxies. Leave empty for api.linear.app.",
  },
];

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

function syncFailed(message: string): CortexError {
  return new CortexError("connector_sync_failed", message);
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

/**
 * Reject credential-shaped config keys.
 *
 * `assertNoConfigSecrets()` covers `token` / `apiKey` / `password` / `secret`;
 * Linear additionally uses the OAuth name `accessToken`, which must travel in
 * the encrypted secrets payload too.
 */
function assertNoLinearConfigSecrets(config: Record<string, unknown>): void {
  assertNoConfigSecrets(config);
  for (const key of Object.keys(config)) {
    if (key.toLowerCase().replace(/[_-]/g, "") !== "accesstoken") continue;
    const value = config[key];
    if (value === undefined || value === null || value === "") continue;
    throw invalid(`${key} must be supplied in secrets, not config`);
  }
}

/**
 * Validate and normalize the GraphQL endpoint.
 *
 * An empty value means the public endpoint; anything else must be an absolute
 * `http://` or `https://` URL (no fragment).
 */
export function normalizeLinearGraphqlUrl(raw: unknown): string {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length === 0) return DEFAULT_LINEAR_GRAPHQL_URL;
  if (!/^https?:\/\//i.test(trimmed)) {
    throw invalid("baseUrl must start with http:// or https://");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalid("baseUrl is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("baseUrl must start with http:// or https://");
  }
  if (!url.hostname) throw invalid("baseUrl must contain a host");
  if (url.hash.length > 0) throw invalid("baseUrl must not contain a fragment");
  return url.toString();
}

/**
 * Parse team keys from a UI form or API payload.
 *
 * Accepts `["ENG"]`, `"ENG, PROD"` and a single string. Keys are upper-cased,
 * de-duplicated and rejected when they are not Linear-shaped.
 */
export function parseLinearTeamKeys(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [value];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    const text = String(entry ?? "").trim().toUpperCase();
    if (text.length === 0) continue;
    if (!/^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(text)) {
      throw invalid(`team key "${text}" is not a valid Linear team key`);
    }
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

function parseMaxIssues(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_LINEAR_MAX_ISSUES;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid("maxIssues must be a positive integer");
  }
  return Math.min(parsed, MAX_LINEAR_ISSUES_PER_SYNC);
}

function parseIncludeArchived(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "true") return true;
    if (text === "false") return false;
  }
  throw invalid("includeArchived must be true or false");
}

function validateLinearConfig(config: LinearConfig): void {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  assertNoLinearConfigSecrets(config as unknown as Record<string, unknown>);
  normalizeLinearGraphqlUrl(config.baseUrl);
  parseLinearTeamKeys(config.teamKeys);
  parseMaxIssues(config.maxIssues);
  parseIncludeArchived(config.includeArchived);
}

/**
 * Resolve the credential from the encrypted secrets payload.
 *
 * The form field is `apiKey`; `token` is accepted so an OAuth-style secret
 * stored under the generic name keeps working.
 */
export function resolveLinearApiKey(secrets: Record<string, string> | undefined): string {
  const apiKey = typeof secrets?.apiKey === "string" ? secrets.apiKey.trim() : "";
  if (apiKey.length > 0) return apiKey;
  return typeof secrets?.token === "string" ? secrets.token.trim() : "";
}

/**
 * Build the `Authorization` header Linear expects.
 *
 * Linear personal API keys (`lin_api_…`) and an already prefixed
 * `Bearer …` token travel verbatim; any other credential is treated as an
 * OAuth access token and prefixed with `Bearer `.
 */
export function linearAuthorizationHeader(apiKey: string): string {
  const value = String(apiKey ?? "").trim();
  if (/^bearer\s+/i.test(value)) return `Bearer ${value.replace(/^bearer\s+/i, "").trim()}`;
  if (value.startsWith("lin_api_")) return value;
  return `Bearer ${value}`;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  body: unknown;
  text: string;
}

type FetchImpl = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

interface RequestContext {
  fetchImpl: FetchImpl;
  timeoutMs: number;
}

interface GraphqlError {
  message?: unknown;
  extensions?: { code?: unknown };
}

function graphqlErrors(body: unknown): GraphqlError[] {
  if (body === null || typeof body !== "object") return [];
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return [];
  return errors.filter(
    (entry): entry is GraphqlError => entry !== null && typeof entry === "object",
  );
}

function graphqlData(body: unknown): Record<string, unknown> | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const data = (body as { data?: unknown }).data;
  return data !== null && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : undefined;
}

function errorCode(error: GraphqlError): string {
  const code = error.extensions?.code;
  return typeof code === "string" ? code.toUpperCase() : "";
}

function isAuthenticationError(error: GraphqlError): boolean {
  const code = errorCode(error);
  if (code === "AUTHENTICATION_ERROR" || code === "UNAUTHENTICATED") return true;
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return message.includes("authentication") || message.includes("unauthorized");
}

function isRateLimitError(error: GraphqlError): boolean {
  const code = errorCode(error);
  if (code === "RATELIMITED" || code === "RATE_LIMITED") return true;
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return message.includes("rate limit");
}

function firstErrorMessage(errors: readonly GraphqlError[], apiKey: string): string {
  const first = errors[0];
  const raw = first && typeof first.message === "string" ? first.message : "unknown GraphQL error";
  return scrubConnectorSecrets(raw, { apiKey });
}

function statusMessage(status: number): string {
  if (status === 401) return "Linear rejected the API key (HTTP 401).";
  if (status === 403) {
    return "Linear denied access for this API key (HTTP 403). Check the key's workspace access.";
  }
  if (status === 404) {
    return "Linear GraphQL endpoint not found (HTTP 404). Check the endpoint URL.";
  }
  if (status === 429) return "Linear rate-limited the request (HTTP 429). Try again later.";
  return `Linear returned HTTP ${status}.`;
}

/**
 * One authenticated GraphQL round trip.
 *
 * The caller's `signal` is linked to a request-local controller so a timeout
 * and an operator abort both terminate the socket. Network errors are scrubbed
 * of the API key before they become a `CortexError`.
 */
async function graphqlRequest(
  context: RequestContext,
  url: string,
  apiKey: string,
  payload: { query: string; variables: Record<string, unknown> },
  signal: AbortSignal | undefined,
): Promise<HttpResult> {
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const response = await context.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: linearAuthorizationHeader(apiKey),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: "follow",
    });
    const text = await response.text();
    let body: unknown;
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = undefined;
      }
    }
    return { status: response.status, body, text };
  } catch (error) {
    if (signal?.aborted) throw aborted();
    const raw = error instanceof Error ? error.message : String(error);
    throw syncFailed(`Linear request failed: ${scrubConnectorSecrets(raw, { apiKey })}`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

// ---------------------------------------------------------------------------
// Response parsing helpers
// ---------------------------------------------------------------------------

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nameOf(record: Record<string, unknown> | undefined, key: string): string {
  return record ? stringValue(record[key]).trim() : "";
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor?: string;
}

function parsePageInfo(raw: unknown): PageInfo {
  const record = objectValue(raw);
  const endCursor = record ? stringValue(record.endCursor).trim() : "";
  const info: PageInfo = { hasNextPage: record?.hasNextPage === true };
  if (endCursor.length > 0) info.endCursor = endCursor;
  return info;
}

interface IssuesConnection {
  nodes: unknown[];
  pageInfo: PageInfo;
}

function issuesConnection(body: unknown): IssuesConnection | undefined {
  const data = graphqlData(body);
  if (!data) return undefined;
  const issues = objectValue(data.issues);
  if (!issues) return undefined;
  return {
    nodes: Array.isArray(issues.nodes) ? issues.nodes : [],
    pageInfo: parsePageInfo(issues.pageInfo),
  };
}

function buildIssueFilter(
  since: string | undefined,
  teamKeys: readonly string[],
): Record<string, unknown> | undefined {
  const filter: Record<string, unknown> = {};
  if (since !== undefined && since.length > 0) filter.updatedAt = { gte: since };
  if (teamKeys.length > 0) filter.team = { key: { in: [...teamKeys] } };
  return Object.keys(filter).length > 0 ? filter : undefined;
}

/** Keep the newest ISO timestamp; malformed values fall back to lexicographic order. */
function highestTimestamp(current: string | undefined, candidate: unknown): string | undefined {
  const value = stringValue(candidate).trim();
  if (value.length === 0) return current;
  if (current === undefined) return value;
  const currentTime = Date.parse(current);
  const candidateTime = Date.parse(value);
  if (Number.isFinite(currentTime) && Number.isFinite(candidateTime)) {
    return candidateTime > currentTime ? value : current;
  }
  return value > current ? value : current;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export interface LinearCommentRenderInput {
  author?: string;
  body?: string;
  createdAt?: string;
}

export interface LinearIssueRenderInput {
  identifier: string;
  title: string;
  description?: string;
  url?: string;
  team?: { key?: string; name?: string };
  state?: { name?: string; type?: string };
  priority?: number;
  priorityLabel?: string;
  assignee?: { name?: string; email?: string };
  creator?: { name?: string };
  project?: { name?: string };
  labels?: readonly string[];
  createdAt?: string;
  updatedAt?: string;
  comments?: readonly LinearCommentRenderInput[];
}

const PRIORITY_NAMES: Record<number, string> = {
  0: "No priority",
  1: "Urgent",
  2: "High",
  3: "Medium",
  4: "Low",
};

function teamText(team: { key?: string; name?: string } | undefined): string {
  const name = String(team?.name ?? "").trim();
  const key = String(team?.key ?? "").trim();
  if (name.length > 0 && key.length > 0) return `${name} (${key})`;
  if (name.length > 0) return name;
  if (key.length > 0) return key;
  return "—";
}

function stateText(state: { name?: string; type?: string } | undefined): string {
  const name = String(state?.name ?? "").trim();
  const type = String(state?.type ?? "").trim();
  if (name.length > 0 && type.length > 0) return `${name} (${type})`;
  if (name.length > 0) return name;
  if (type.length > 0) return type;
  return "—";
}

function assigneeText(assignee: { name?: string; email?: string } | undefined): string {
  const name = String(assignee?.name ?? "").trim();
  const email = String(assignee?.email ?? "").trim();
  if (name.length > 0 && email.length > 0) return `${name} <${email}>`;
  if (name.length > 0) return name;
  if (email.length > 0) return email;
  return "—";
}

function priorityText(input: LinearIssueRenderInput): string {
  const label = String(input.priorityLabel ?? "").trim();
  if (label.length > 0) return label;
  const priority = input.priority;
  if (typeof priority === "number" && PRIORITY_NAMES[priority] !== undefined) {
    return PRIORITY_NAMES[priority] as string;
  }
  return "—";
}

function sortedComments(
  comments: readonly LinearCommentRenderInput[],
): LinearCommentRenderInput[] {
  return comments
    .slice()
    .sort((left, right) => {
      const leftTime = Date.parse(String(left.createdAt ?? ""));
      const rightTime = Date.parse(String(right.createdAt ?? ""));
      if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
        return leftTime - rightTime;
      }
      return String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? ""));
    });
}

/**
 * Render one Linear issue as contextual Markdown.
 *
 * The header carries team/state/priority/assignee/project/labels and the issue
 * URL so recall can answer "what did ENG say about billing?" even when the
 * description never names the team, and the comments keep their chronological
 * order so a discussion reads top-down.
 */
export function renderLinearIssue(input: LinearIssueRenderInput): string {
  const identifier = String(input.identifier ?? "").trim();
  const title = String(input.title ?? "").trim() || identifier || "Untitled issue";
  const labels = (input.labels ?? []).map((label) => String(label ?? "").trim()).filter(
    (label) => label.length > 0,
  );
  const header = identifier.length > 0 ? `# ${identifier}: ${title}` : `# ${title}`;
  const metadata =
    `Team: ${teamText(input.team)} · State: ${stateText(input.state)} · ` +
    `Priority: ${priorityText(input)} · Assignee: ${assigneeText(input.assignee)} · ` +
    `Project: ${String(input.project?.name ?? "").trim() || "—"} · ` +
    `Labels: ${labels.length > 0 ? labels.join(", ") : "—"}`;
  const headerLines = [header, metadata];
  const url = String(input.url ?? "").trim();
  if (url.length > 0) headerLines.push(`URL: ${url}`);

  const description = String(input.description ?? "").trim();
  const commentBlocks = sortedComments(input.comments ?? []).map((comment) => {
    const author = String(comment.author ?? "").trim() || "Unknown author";
    const createdAt = String(comment.createdAt ?? "").trim();
    const body = String(comment.body ?? "").trim() || "(empty comment)";
    const heading = createdAt.length > 0 ? `### ${author} · ${createdAt}` : `### ${author}`;
    return `${heading}\n\n${body}`;
  });

  const blocks = [
    headerLines.join("\n"),
    `## Description\n\n${description.length > 0 ? description : "(no description)"}`,
    `## Comments\n\n${
      commentBlocks.length > 0 ? commentBlocks.join("\n\n") : "(no comments)"
    }`,
  ];
  return blocks.join("\n\n");
}

interface ParsedComment extends LinearCommentRenderInput {
  id?: string;
  updatedAt?: string;
}

function collectComments(raw: unknown): ParsedComment[] {
  const labels = objectValue(raw);
  const nodes = labels && Array.isArray(labels.nodes) ? labels.nodes : [];
  const comments: ParsedComment[] = [];
  for (const node of nodes) {
    const record = objectValue(node);
    if (!record) continue;
    const body = stringValue(record.body);
    const createdAt = stringValue(record.createdAt).trim();
    const updatedAt = stringValue(record.updatedAt).trim();
    const author = nameOf(objectValue(record.user), "name");
    const comment: ParsedComment = { body, createdAt };
    if (author.length > 0) comment.author = author;
    if (updatedAt.length > 0) comment.updatedAt = updatedAt;
    const id = stringValue(record.id).trim();
    if (id.length > 0) comment.id = id;
    comments.push(comment);
  }
  return comments;
}

function collectLabelNames(raw: unknown): string[] {
  const record = objectValue(raw);
  const nodes = record && Array.isArray(record.nodes) ? record.nodes : [];
  const names: string[] = [];
  for (const node of nodes) {
    const name = nameOf(objectValue(node), "name");
    if (name.length > 0) names.push(name);
  }
  return names;
}

function buildIssueEvent(raw: unknown, includeArchived: boolean): ConnectorDeltaEvent | undefined {
  const record = objectValue(raw);
  if (!record) return undefined;

  const identifier = stringValue(record.identifier).trim();
  const id = stringValue(record.id).trim();
  const externalId = identifier.length > 0 ? identifier : id;
  if (externalId.length === 0) return undefined;
  const sourceUri = `linear://issues/${externalId}`;

  const archivedAt = stringValue(record.archivedAt).trim();
  const trashed = record.trashed === true;
  if (trashed || (archivedAt.length > 0 && !includeArchived)) {
    return { kind: "delete", externalId, sourceUri };
  }

  const title = stringValue(record.title).trim() || externalId;
  const url = stringValue(record.url).trim();
  const createdAt = stringValue(record.createdAt).trim();
  const updatedAt = stringValue(record.updatedAt).trim();

  const team = objectValue(record.team);
  const state = objectValue(record.state);
  const assignee = objectValue(record.assignee);
  const creator = objectValue(record.creator);
  const project = objectValue(record.project);
  const labels = collectLabelNames(record.labels);
  const comments = collectComments(record.comments);

  const teamKey = nameOf(team, "key");
  const teamName = nameOf(team, "name");
  const stateName = nameOf(state, "name");
  const stateType = nameOf(state, "type");
  const assigneeName = nameOf(assignee, "name");
  const assigneeEmail = nameOf(assignee, "email");
  const creatorName = nameOf(creator, "name");
  const projectName = nameOf(project, "name");
  const priority = numberValue(record.priority);
  const priorityLabel = stringValue(record.priorityLabel).trim();

  const markdown = renderLinearIssue({
    identifier: externalId,
    title,
    description: stringValue(record.description),
    ...(url.length > 0 ? { url } : {}),
    ...(teamKey.length > 0 || teamName.length > 0 ? { team: { key: teamKey, name: teamName } } : {}),
    ...(stateName.length > 0 || stateType.length > 0
      ? { state: { name: stateName, type: stateType } }
      : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(priorityLabel.length > 0 ? { priorityLabel } : {}),
    ...(assigneeName.length > 0 || assigneeEmail.length > 0
      ? { assignee: { name: assigneeName, email: assigneeEmail } }
      : {}),
    ...(creatorName.length > 0 ? { creator: { name: creatorName } } : {}),
    ...(projectName.length > 0 ? { project: { name: projectName } } : {}),
    labels,
    ...(createdAt.length > 0 ? { createdAt } : {}),
    ...(updatedAt.length > 0 ? { updatedAt } : {}),
    comments,
  });

  const contentHash = sha256Hex(`linear-v1|${externalId}|${updatedAt}|${markdown}`);
  const doc: ConnectorDocument = {
    externalId,
    sourceUri,
    title,
    content: markdown,
    contentHash,
    metadata: {
      linearId: id.length > 0 ? id : null,
      identifier: identifier.length > 0 ? identifier : null,
      teamKey: teamKey.length > 0 ? teamKey : null,
      teamName: teamName.length > 0 ? teamName : null,
      state: stateName.length > 0 ? stateName : null,
      stateType: stateType.length > 0 ? stateType : null,
      priority: priority ?? null,
      priorityLabel: priorityLabel.length > 0 ? priorityLabel : null,
      assignee: assigneeName.length > 0 ? assigneeName : null,
      assigneeEmail: assigneeEmail.length > 0 ? assigneeEmail : null,
      creator: creatorName.length > 0 ? creatorName : null,
      project: projectName.length > 0 ? projectName : null,
      labels,
      url: url.length > 0 ? url : null,
      createdAt: createdAt.length > 0 ? createdAt : null,
      updatedAt: updatedAt.length > 0 ? updatedAt : null,
      archivedAt: archivedAt.length > 0 ? archivedAt : null,
      commentCount: comments.length,
    },
  };
  const validAt = Date.parse(updatedAt.length > 0 ? updatedAt : createdAt);
  if (Number.isFinite(validAt)) doc.validAt = validAt;
  return { kind: "upsert", doc };
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

async function* fetchLinearDelta(
  context: RequestContext,
  config: LinearConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  validateLinearConfig(config);
  const url = normalizeLinearGraphqlUrl(config.baseUrl);
  const apiKey = resolveLinearApiKey(secrets);
  if (apiKey.length === 0) throw invalid("Linear API key is required");
  const teamKeys = parseLinearTeamKeys(config.teamKeys);
  const includeArchived = parseIncludeArchived(config.includeArchived);
  const maxIssues = parseMaxIssues(config.maxIssues);

  const filter = buildIssueFilter(cursor.cursor, teamKeys);
  let highest = cursor.cursor;
  let after: string | undefined;
  let emitted = 0;
  let truncated = false;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal.aborted) throw aborted();
    const response = await graphqlRequest(
      context,
      url,
      apiKey,
      {
        query: ISSUES_QUERY,
        variables: {
          first: ISSUE_PAGE_SIZE,
          after: after ?? null,
          filter: filter ?? null,
          includeArchived,
        },
      },
      signal,
    );

    if (response.status === 401 || response.status === 403) {
      throw syncFailed(
        `Linear issue listing failed. ${scrubConnectorSecrets(statusMessage(response.status), { apiKey })}`,
      );
    }
    if (response.status >= 400) {
      throw syncFailed(`Linear issue listing failed. ${statusMessage(response.status)}`);
    }
    const errors = graphqlErrors(response.body);
    if (errors.length > 0) {
      if (errors.some(isAuthenticationError)) {
        throw syncFailed("Linear rejected the API key.");
      }
      throw syncFailed(`Linear issue listing failed: ${firstErrorMessage(errors, apiKey)}`);
    }
    const connection = issuesConnection(response.body);
    if (!connection) throw syncFailed("Linear returned an unexpected GraphQL response.");

    let stopped = false;
    for (const node of connection.nodes) {
      if (signal.aborted) throw aborted();
      if (emitted >= maxIssues) {
        stopped = true;
        break;
      }
      const event = buildIssueEvent(node, includeArchived);
      if (!event) continue;
      if (event.kind === "upsert") {
        highest = highestTimestamp(highest, event.doc.metadata.updatedAt);
      }
      emitted += 1;
      yield event;
    }

    const next = connection.pageInfo;
    if (!next.hasNextPage || next.endCursor === undefined) break;
    if (stopped || page === MAX_PAGES - 1) {
      // The cap stopped a paginated read: keep the old cursor so the next run
      // re-reads the same window (already-ingested issues are hash-skipped).
      truncated = true;
      break;
    }
    after = next.endCursor;
  }

  if (!truncated && highest !== undefined && highest !== cursor.cursor) cursor.cursor = highest;

  if (truncated) {
    yield {
      kind: "sweep",
      sweepStatus: "partial",
      truncated: true,
      enumerationComplete: false,
      partialSweep: true,
      uncertaintyReason: "max_issues",
    };
  }

  // Full-ID reconciliation: every tracked issue that is no longer live upstream
  // (deleted, trashed, archived, or moved out of the configured teams) is
  // retracted. The sweep is id-only, so it stays cheap and fail-open.
  const active = await fetchActiveIssueIds(
    context,
    url,
    apiKey,
    teamKeys,
    includeArchived,
    signal,
  );
  if (active && !truncated) {
    for (const externalId of Object.keys(cursor.itemHashes)) {
      if (signal.aborted) throw aborted();
      if (active.has(externalId)) continue;
      yield { kind: "delete", externalId, sourceUri: `linear://issues/${externalId}` };
    }
  }
  if (!truncated && !active) {
    yield {
      kind: "sweep",
      sweepStatus: "partial",
      truncated: true,
      enumerationComplete: false,
      partialSweep: true,
      uncertaintyReason: "sweep_failed",
    };
  }
}

/**
 * Collect every live issue id (`identifier` preferred) for the reconciliation
 * sweep.
 *
 * Returns `undefined` — skipping the sweep for this run — when Linear
 * rate-limits the id query, so a busy workspace never blocks the incremental
 * ingest.
 */
async function fetchActiveIssueIds(
  context: RequestContext,
  url: string,
  apiKey: string,
  teamKeys: readonly string[],
  includeArchived: boolean,
  signal: AbortSignal,
): Promise<Set<string> | undefined> {
  const active = new Set<string>();
  const filter = buildIssueFilter(undefined, teamKeys);
  let after: string | undefined;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal.aborted) throw aborted();
    const response = await graphqlRequest(
      context,
      url,
      apiKey,
      {
        query: ISSUE_IDS_QUERY,
        variables: {
          first: ID_SWEEP_PAGE_SIZE,
          after: after ?? null,
          filter: filter ?? null,
          includeArchived,
        },
      },
      signal,
    );

    if (response.status === 429) return undefined;
    if (response.status >= 400) {
      throw syncFailed(`Linear issue id sweep failed. ${statusMessage(response.status)}`);
    }
    const errors = graphqlErrors(response.body);
    if (errors.length > 0) {
      if (errors.some((error) => isRateLimitError(error))) return undefined;
      throw syncFailed(`Linear issue id sweep failed: ${firstErrorMessage(errors, apiKey)}`);
    }
    const connection = issuesConnection(response.body);
    if (!connection) throw syncFailed("Linear returned an unexpected GraphQL response.");

    for (const node of connection.nodes) {
      const record = objectValue(node);
      if (!record) continue;
      if (record.trashed === true) continue;
      const archivedAt = stringValue(record.archivedAt).trim();
      if (archivedAt.length > 0 && !includeArchived) continue;
      const identifier = stringValue(record.identifier).trim();
      const id = stringValue(record.id).trim();
      const key = identifier.length > 0 ? identifier : id;
      if (key.length > 0) active.add(key);
    }

    const next = connection.pageInfo;
    if (!next.hasNextPage || next.endCursor === undefined) break;
    after = next.endCursor;
  }
  return active;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Build the Linear plugin.
 *
 * `fetchImpl`, `baseUrl` and `timeoutMs` are injectable so hermetic tests can
 * point the connector at a local mock GraphQL server with a short timeout.
 */
export function createLinearPlugin(
  options: { fetchImpl?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {},
): ConnectorPlugin<LinearConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };
  const defaultBaseUrl = options.baseUrl;

  return {
    id: "linear",
    label: "Linear",
    description:
      "Ingest Linear issues with their state, assignee, project, labels and comments as searchable Markdown, kept current through an updatedAt cursor.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: LinearConfig): void {
      validateLinearConfig(config ?? ({} as LinearConfig));
      if (defaultBaseUrl !== undefined) normalizeLinearGraphqlUrl(defaultBaseUrl);
    },
    async verify(
      config: LinearConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let url: string;
      try {
        validateLinearConfig(config ?? ({} as LinearConfig));
        url = normalizeLinearGraphqlUrl(config?.baseUrl ?? defaultBaseUrl);
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? stripCode(error.message) : "Invalid configuration.",
        };
      }
      const apiKey = resolveLinearApiKey(secrets);
      if (apiKey.length === 0) {
        return { ok: false, message: "A Linear API key is required." };
      }
      try {
        const response = await graphqlRequest(
          context,
          url,
          apiKey,
          { query: VERIFY_QUERY, variables: {} },
          undefined,
        );
        if (response.status === 401 || response.status === 403) {
          return {
            ok: false,
            statusCode: 401,
            message: scrubConnectorSecrets(statusMessage(response.status), { apiKey }),
          };
        }
        if (response.status >= 400) {
          return {
            ok: false,
            statusCode: response.status,
            message: statusMessage(response.status),
          };
        }
        const errors = graphqlErrors(response.body);
        if (errors.length > 0) {
          if (errors.some((error) => isAuthenticationError(error))) {
            return { ok: false, statusCode: 401, message: "Linear rejected the API key." };
          }
          return {
            ok: false,
            statusCode: response.status,
            message: `Linear rejected the request: ${firstErrorMessage(errors, apiKey)}`,
          };
        }
        const data = graphqlData(response.body);
        const viewer = objectValue(data?.viewer);
        if (!viewer) {
          return {
            ok: false,
            statusCode: response.status,
            message: "Linear returned no viewer for this API key.",
          };
        }
        const viewerName =
          nameOf(viewer, "name") || nameOf(viewer, "email") || stringValue(viewer.id).trim();
        const organization = nameOf(objectValue(data?.organization), "name");
        const who = viewerName.length > 0 ? viewerName : "unknown user";
        return {
          ok: true,
          statusCode: 200,
          message:
            organization.length > 0
              ? `Connected to Linear (${organization} as ${who})`
              : `Connected to Linear (${who})`,
        };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(
            error instanceof Error ? stripCode(error.message) : String(error),
            { apiKey },
          ),
        };
      }
    },
    fetchDelta(
      config: LinearConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      const effectiveConfig: LinearConfig =
        config?.baseUrl === undefined && defaultBaseUrl !== undefined
          ? { ...config, baseUrl: defaultBaseUrl }
          : config;
      return fetchLinearDelta(context, effectiveConfig, secrets, cursor, signal);
    },
  };
}

/** Default Linear plugin instance registered by the default registry. */
export const linearPlugin: ConnectorPlugin<LinearConfig> = createLinearPlugin();
