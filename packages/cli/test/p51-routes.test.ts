/**
 * W51 route parity — embedded engine, CLI and HTTP recall for one corpus.
 *
 * One hermetic temporary store (two scopes, fictional workshop material, no
 * provider configuration, no ambient daemon) is queried through all three
 * product routes. Each route is reduced to a safe report containing its
 * effective options, final status, surviving evidence ids, retrieval leg
 * counts and safe reason codes — never raw queries, content or fenced text.
 *
 * The positive controls compare supported, unsupported, ambiguous, bilingual
 * and clock-filtered queries. Discriminating controls exercise the pure
 * comparator/report guards with a test double and the shared `sourcePrefix`
 * option, whose effective-option/status parity is a W51 product requirement.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  parseSourceFilter,
  type Embedder,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  openCliContext,
  runCli,
  type CliRunResult,
} from "../src/index.ts";

type Json = Record<string, unknown>;
type RouteName = "embedded" | "cli" | "http";

const ROUTES: readonly RouteName[] = ["embedded", "cli", "http"];
const WORKSHOP_SCOPE = "scope:workshop";
const PRIVATE_MARKER = "PRIVATE-CORPUS-MARKER-7f3a";
const DEFAULT_K = 4;
const MAX_TOKENS = 512;
const SOURCE_PREFIX = "source://project-atlas";

const QUERIES = {
  supported: "What is the standard workshop reservation?",
  unsupported: "Which planet has the most confirmed moons?",
  ambiguous: "Which workshop reservation lasts longest?",
  bilingual: "Warum ist die Nordwerkstatt am Montag geschlossen?",
  sourcePrefix: "workshop reservation hours policy",
} as const;

const CORPUS: ReadonlyArray<{
  key: string;
  scope: string;
  uri: string;
  content: string;
}> = [
  {
    key: "handbook",
    scope: DEFAULT_PRIVATE_SCOPE_ID,
    uri: "source://handbook",
    content: `Workshop handbook: the standard workshop reservation lasts two hours. ${PRIVATE_MARKER}.`,
  },
  {
    key: "policyA",
    scope: DEFAULT_PRIVATE_SCOPE_ID,
    uri: "source://policy/a",
    content:
      "Workshop reservation hours policy: the workshop reservation hours are reviewed each term.",
  },
  {
    key: "policyB",
    scope: DEFAULT_PRIVATE_SCOPE_ID,
    uri: "source://policy/b",
    content:
      "Workshop reservation hours policy: the north workshop reservation hours policy applies Monday to Friday.",
  },
  {
    key: "policyC",
    scope: DEFAULT_PRIVATE_SCOPE_ID,
    uri: "source://policy/c",
    content:
      "Workshop reservation hours policy: equipment workshop reservation hours require a policy review.",
  },
  {
    key: "request",
    scope: WORKSHOP_SCOPE,
    uri: "source://project-atlas/request",
    content: "Project Atlas requested a six hour workshop reservation for Friday.",
  },
  {
    key: "grant",
    scope: WORKSHOP_SCOPE,
    uri: "source://project-borealis/grant",
    content:
      "Project Borealis approval: the north workshop reservation lasts four hours through Friday.",
  },
  {
    key: "south",
    scope: WORKSHOP_SCOPE,
    uri: "source://south-workshop/handbook",
    content:
      "The South Workshop reservation lasts three hours for equipment maintenance.",
  },
  {
    key: "german",
    scope: DEFAULT_PRIVATE_SCOPE_ID,
    uri: "source://nordwerkstatt/wartung",
    content: "Die Nordwerkstatt bleibt am Montag wegen Wartung geschlossen.",
  },
];

const PRIVATE_TEXTS: readonly string[] = [
  ...CORPUS.map((document) => document.content),
  ...CORPUS.map((document) => document.uri),
  ...Object.values(QUERIES),
  PRIVATE_MARKER,
];

interface EmbedderFacts {
  id: string;
  minCosine?: number;
}

interface CalibrationDiagnostics {
  id: string;
  calibrated: boolean;
  gateEligible: boolean;
  gateSkipReason: "uncalibrated_embedder" | null;
}

/**
 * Pure embedder seam: calibration availability comes from the configured
 * embedder, never from a benchmark name, query string or ambient provider.
 */
function calibrationDiagnostics(embedder: EmbedderFacts): CalibrationDiagnostics {
  const calibrated = embedder.minCosine !== undefined;
  return {
    id: embedder.id,
    calibrated,
    gateEligible: calibrated,
    gateSkipReason: calibrated ? null : "uncalibrated_embedder",
  };
}

interface RouteRequest {
  k: number;
  maxTokens: number;
  scope?: string;
  sourcePrefix?: string;
  asOfValid?: number;
  asOfRecorded?: number;
}

interface EffectiveOptions {
  scopeSelector: string;
  resolvedScopes: string[];
  k: number | null;
  maxTokens: number;
  asOfValid: number | null;
  asOfRecorded: number | null;
  includeHistory: boolean;
  minStanding: string | null;
  rerankRequested: boolean;
  sourcePrefix: string | null;
  embedderId: string;
  embedderCalibrated: boolean;
  gateEligible: boolean;
  gateSkipReason: string | null;
}

interface SafeRouter {
  route: string;
  confidence: number;
  tau: number;
  policy: string;
  reasonCodes: string[];
  rounds: number;
  llmCalls: number;
}

interface SafeTraversal {
  maxDepth: number;
  beamWidth: number;
  evidenceBudget: number;
  chainsScored: number;
  gainEdgesUsed: number;
  evidenceLinksUsed: number;
  subjectMentionsUsed: number;
  conformalCertified?: boolean;
  abstentionReason?: string;
}

interface SafeOutcome {
  status: string;
  abstentionReason: string | null;
  itemIds: string[];
  itemTypes: string[];
  itemScopes: string[];
  itemCount: number;
  returned: number | null;
  statsScopeId: string | null;
  scopesQueried: string[];
  fusedCandidates: number | null;
  abstained: boolean | null;
  usedTokens: number | null;
  excerptedItems: number | null;
  reranked: boolean;
  legs: { fts: number | null; vector: number | null; ppr: number | null };
  router: SafeRouter | null;
  traversal: SafeTraversal | null;
}

interface RouteView {
  effectiveOptions: EffectiveOptions;
  outcome: SafeOutcome;
}

type RouteViews = Record<RouteName, RouteView>;

interface DivergenceEntry {
  caseId: string;
  field: string;
  values: Record<RouteName, unknown>;
}

interface RouteDivergence {
  status: DivergenceEntry[];
  effectiveOptions: DivergenceEntry[];
  outcome: DivergenceEntry[];
}

interface RouteReport {
  schema: "cortex/w51-routes@1";
  caseId: string;
  queryHash: string;
  embedder: CalibrationDiagnostics;
  routes: RouteViews;
  divergence: RouteDivergence;
}

function asRecord(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function safeRouter(value: unknown): SafeRouter | null {
  const router = asRecord(value);
  if (typeof router.route !== "string") return null;
  return {
    route: router.route,
    confidence: numberOrNull(router.confidence) ?? 0,
    tau: numberOrNull(router.tau) ?? 0,
    policy: stringOrNull(router.policy) ?? "",
    reasonCodes: stringList(router.reasonCodes),
    rounds: numberOrNull(router.rounds) ?? 0,
    llmCalls: numberOrNull(router.llmCalls) ?? 0,
  };
}

function safeTraversal(value: unknown): SafeTraversal | null {
  const traversal = asRecord(value);
  if (Object.keys(traversal).length === 0) return null;
  return {
    maxDepth: numberOrNull(traversal.maxDepth) ?? 0,
    beamWidth: numberOrNull(traversal.beamWidth) ?? 0,
    evidenceBudget: numberOrNull(traversal.evidenceBudget) ?? 0,
    chainsScored: numberOrNull(traversal.chainsScored) ?? 0,
    gainEdgesUsed: numberOrNull(traversal.gainEdgesUsed) ?? 0,
    evidenceLinksUsed: numberOrNull(traversal.evidenceLinksUsed) ?? 0,
    subjectMentionsUsed: numberOrNull(traversal.subjectMentionsUsed) ?? 0,
    ...(typeof traversal.conformalCertified === "boolean"
      ? { conformalCertified: traversal.conformalCertified }
      : {}),
    ...(typeof traversal.abstentionReason === "string"
      ? { abstentionReason: traversal.abstentionReason }
      : {}),
  };
}

function safeOutcome(body: unknown): SafeOutcome {
  const document = asRecord(body);
  const stats = asRecord(document.stats);
  const rawItems = Array.isArray(document.items) ? document.items : [];
  const items = rawItems.map(asRecord);
  const fts = asRecord(stats.fts);
  const vector = asRecord(stats.vector);
  const ppr = asRecord(stats.ppr);
  const traversal = safeTraversal(stats.traversal);
  const scopesQueried = stringList(
    document.scopesQueried ??
      stats.scopesQueried ??
      (typeof stats.scopeId === "string" && stats.scopeId !== "*"
        ? [stats.scopeId]
        : []),
  );
  return {
    status: stringOrNull(document.status) ?? "missing",
    abstentionReason:
      stringOrNull(document.abstentionReason) ??
      stringOrNull(stats.abstentionReason) ??
      stringOrNull(asRecord(stats.traversal).abstentionReason),
    itemIds: items.map((item) => String(item.id)),
    itemTypes: items.map((item) => String(item.type)),
    itemScopes: items.map((item) => String(item.scopeId)),
    itemCount: items.length,
    returned: numberOrNull(stats.returned),
    statsScopeId: stringOrNull(stats.scopeId),
    scopesQueried,
    fusedCandidates: numberOrNull(stats.fusedCandidates),
    abstained: booleanOrNull(stats.abstained),
    usedTokens: numberOrNull(stats.usedTokens),
    excerptedItems: numberOrNull(stats.excerptedItems),
    reranked: stats.reranked === true,
    legs: {
      fts: numberOrNull(fts.candidates),
      vector: numberOrNull(vector.candidates),
      ppr: numberOrNull(ppr.candidates),
    },
    router: safeRouter(stats.router),
    traversal,
  };
}

function effectiveOptions(
  body: unknown,
  request: RouteRequest,
  embedder: CalibrationDiagnostics,
): EffectiveOptions {
  const document = asRecord(body);
  const stats = asRecord(document.stats);
  const scopesQueried = stringList(document.scopesQueried ?? stats.scopesQueried);
  const resolvedScopes =
    scopesQueried.length > 0
      ? scopesQueried
      : typeof stats.scopeId === "string" && stats.scopeId !== "*"
        ? [stats.scopeId]
        : [];
  return {
    scopeSelector: request.scope ?? "*",
    resolvedScopes,
    k: numberOrNull(stats.k),
    maxTokens: request.maxTokens,
    asOfValid: request.asOfValid ?? null,
    asOfRecorded: request.asOfRecorded ?? null,
    includeHistory: false,
    minStanding: null,
    rerankRequested: false,
    sourcePrefix: request.sourcePrefix ?? null,
    embedderId: embedder.id,
    embedderCalibrated: embedder.calibrated,
    gateEligible: embedder.gateEligible,
    gateSkipReason: embedder.gateSkipReason,
  };
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function routeValues<T>(views: RouteViews, pick: (view: RouteView) => T): Record<RouteName, T> {
  return {
    embedded: pick(views.embedded),
    cli: pick(views.cli),
    http: pick(views.http),
  };
}

function divergentValues<T>(values: Record<RouteName, T>): boolean {
  return !sameJson(values.embedded, values.cli) || !sameJson(values.embedded, values.http);
}

/**
 * Compare one case's normalized route observations. Pure seam: synthetic
 * route views are valid test doubles and no product internals are mocked.
 */
function compareRouteViews(caseId: string, views: RouteViews): RouteDivergence {
  const status: DivergenceEntry[] = [];
  for (const field of ["status", "abstentionReason"] as const) {
    const values = routeValues(views, (view) => view.outcome[field]);
    if (divergentValues(values)) status.push({ caseId, field, values });
  }
  const effectiveOptionDivergences: DivergenceEntry[] = [];
  const optionKeys = Object.keys(views.embedded.effectiveOptions) as Array<
    keyof EffectiveOptions
  >;
  for (const field of optionKeys) {
    const values = routeValues(views, (view) => view.effectiveOptions[field]);
    if (divergentValues(values)) effectiveOptionDivergences.push({ caseId, field, values });
  }
  const outcomeDivergences: DivergenceEntry[] = [];
  const outcomeKeys = (Object.keys(views.embedded.outcome) as Array<keyof SafeOutcome>).filter(
    (field) => field !== "status" && field !== "abstentionReason",
  );
  for (const field of outcomeKeys) {
    const values = routeValues(views, (view) => view.outcome[field]);
    if (divergentValues(values)) outcomeDivergences.push({ caseId, field, values });
  }
  return {
    status,
    effectiveOptions: effectiveOptionDivergences,
    outcome: outcomeDivergences,
  };
}

function hashQuery(query: string): string {
  return createHash("sha256").update(query).digest("hex").slice(0, 16);
}

function buildRouteReport(
  caseId: string,
  query: string,
  views: RouteViews,
  embedder: CalibrationDiagnostics,
): RouteReport {
  return {
    schema: "cortex/w51-routes@1",
    caseId,
    queryHash: hashQuery(query),
    embedder,
    routes: views,
    divergence: compareRouteViews(caseId, views),
  };
}

function leaksPrivateText(report: unknown, secrets: readonly string[]): boolean {
  const serialized = JSON.stringify(report);
  return secrets.some((secret) => secret.length > 0 && serialized.includes(secret));
}

// ---------------------------------------------------------------------------
// Hermetic corpus and route runners
// ---------------------------------------------------------------------------

let corpusRoot = "";
let corpusDir = "";
let corpusDbPath = "";
let corpusEnv: Record<string, string | undefined> = {};
let earliestRecordedAt = Number.POSITIVE_INFINITY;
let asOfValid = 0;
let asOfRecorded = 0;
let embedderInfo: CalibrationDiagnostics = {
  id: "",
  calibrated: false,
  gateEligible: false,
  gateSkipReason: "uncalibrated_embedder",
};
const evidenceIds: Record<string, string> = {};

function evidenceId(key: string): string {
  const id = evidenceIds[key];
  if (id === undefined) throw new Error(`missing evidence id: ${key}`);
  return id;
}

async function cliJson(argv: string[]): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli(argv, { env: corpusEnv, stdin: "" });
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) {
    throw new Error(`cortex ${argv[0] ?? "cli"} returned no JSON (exit ${result.exitCode})`);
  }
  let data: Json;
  try {
    data = JSON.parse(line) as Json;
  } catch {
    throw new Error(`cortex ${argv[0] ?? "cli"} returned invalid JSON (exit ${result.exitCode})`);
  }
  return { result, data };
}

async function observeEmbedded(
  query: string,
  request: RouteRequest,
): Promise<{ body: unknown; exitCode: number; httpStatus: number | null }> {
  const engine = new CortexEngine({ dbPath: corpusDbPath });
  try {
    const response = await engine.recall({
      ...(request.scope !== undefined
        ? { scopeId: request.scope }
        : { scopeIds: "*" as const }),
      query,
      k: request.k,
      maxTokens: request.maxTokens,
      includeHistory: false,
      rerank: false,
      ...(request.sourcePrefix !== undefined
        ? { sourceFilter: parseSourceFilter({ sourcePrefix: request.sourcePrefix }) }
        : {}),
      ...(request.asOfValid !== undefined ? { asOfValid: request.asOfValid } : {}),
      ...(request.asOfRecorded !== undefined ? { asOfRecorded: request.asOfRecorded } : {}),
    });
    return { body: response, exitCode: 0, httpStatus: null };
  } finally {
    engine.close();
  }
}

async function observeCli(
  query: string,
  request: RouteRequest,
): Promise<{ body: unknown; exitCode: number; httpStatus: number | null }> {
  const argv = [
    "recall",
    query,
    "--dir",
    corpusDir,
    "--local",
    "--json",
    "--k",
    String(request.k),
    "--max-tokens",
    String(request.maxTokens),
  ];
  if (request.scope !== undefined) argv.push("--scope", request.scope);
  if (request.sourcePrefix !== undefined) {
    argv.push("--source-prefix", request.sourcePrefix);
  }
  if (request.asOfValid !== undefined) argv.push("--as-of", String(request.asOfValid));
  if (request.asOfRecorded !== undefined) {
    argv.push("--as-of-recorded", String(request.asOfRecorded));
  }
  const result = await runCli(argv, { env: corpusEnv, stdin: "" });
  let body: unknown = {
    status: "cli_error",
    errorCode: asRecord(result.result).code ?? null,
  };
  if (result.exitCode === 0) {
    const line = result.stdout.trim().split("\n").filter(Boolean).pop();
    if (!line) throw new Error("CLI recall returned no JSON");
    try {
      body = JSON.parse(line) as unknown;
    } catch {
      throw new Error("CLI recall returned invalid JSON");
    }
  }
  return { body, exitCode: result.exitCode, httpStatus: null };
}

async function observeHttp(
  query: string,
  request: RouteRequest,
): Promise<{ body: unknown; exitCode: number; httpStatus: number | null }> {
  const ctx = openCliContext({ dataDir: corpusDir, env: corpusEnv });
  const server = createCortexHttpServer(ctx.engine, ctx.identity, {
    defaultScopeId: ctx.scopeId,
  });
  try {
    const payload: Json = {
      query,
      k: request.k,
      maxTokens: request.maxTokens,
      includeHistory: false,
      rerank: false,
      ...(request.scope !== undefined ? { scopeId: request.scope } : {}),
      ...(request.sourcePrefix !== undefined ? { sourcePrefix: request.sourcePrefix } : {}),
      ...(request.asOfValid !== undefined ? { asOfValid: request.asOfValid } : {}),
      ...(request.asOfRecorded !== undefined ? { asOfRecorded: request.asOfRecorded } : {}),
    };
    const response = await server.handle(
      new Request("http://cortex.test/v1/recall", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
    const body = (await response.json()) as unknown;
    return { body, exitCode: 0, httpStatus: response.status };
  } finally {
    await server.close();
    ctx.close();
  }
}

async function observeRoute(
  route: RouteName,
  query: string,
  request: RouteRequest,
): Promise<RouteView> {
  const observed =
    route === "embedded"
      ? await observeEmbedded(query, request)
      : route === "cli"
        ? await observeCli(query, request)
        : await observeHttp(query, request);
  if (route === "cli" && observed.exitCode !== 0) {
    throw new Error(`CLI recall returned exit ${observed.exitCode}`);
  }
  if (route === "http" && observed.httpStatus !== 200) {
    throw new Error(`HTTP recall returned status ${String(observed.httpStatus)}`);
  }
  return {
    effectiveOptions: effectiveOptions(observed.body, request, embedderInfo),
    outcome: safeOutcome(observed.body),
  };
}

async function observeAllRoutes(
  query: string,
  request: RouteRequest,
): Promise<RouteViews> {
  const views = {} as RouteViews;
  for (const route of ROUTES) {
    views[route] = await observeRoute(route, query, request);
  }
  return views;
}

beforeAll(async () => {
  corpusRoot = mkdtempSync(join(tmpdir(), "cortex-p51-routes-"));
  corpusDir = join(corpusRoot, "data");
  corpusDbPath = join(corpusDir, "cortex.db");
  const home = join(corpusRoot, "home");
  const scratch = join(corpusRoot, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  corpusEnv = {
    HOME: home,
    TMPDIR: scratch,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
    CORTEX_ALLOW_CLI: "0",
  };

  const initialized = await cliJson(["init", "--dir", corpusDir, "--json"]);
  expect(initialized.result.exitCode).toBe(0);
  const createdScope = await cliJson([
    "scopes",
    "create",
    WORKSHOP_SCOPE,
    "--dir",
    corpusDir,
    "--id",
    WORKSHOP_SCOPE,
    "--kind",
    "team",
    "--json",
  ]);
  expect(createdScope.result.exitCode).toBe(0);

  for (const document of CORPUS) {
    const recorded = await cliJson([
      "record",
      document.content,
      "--dir",
      corpusDir,
      "--scope",
      document.scope,
      "--source-uri",
      document.uri,
      "--json",
    ]);
    expect(recorded.result.exitCode).toBe(0);
    evidenceIds[document.key] = String(recorded.data.evidenceId);
    const recordedAt = numberOrNull(recorded.data.recordedAt);
    if (recordedAt !== null) earliestRecordedAt = Math.min(earliestRecordedAt, recordedAt);
  }

  const probe = new CortexEngine({ dbPath: corpusDbPath });
  try {
    embedderInfo = calibrationDiagnostics(probe.embedder);
  } finally {
    probe.close();
  }
  const now = Date.now();
  asOfValid = now + 60_000;
  asOfRecorded = now + 60_000;
});

afterAll(() => {
  if (corpusRoot.length > 0) rmSync(corpusRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Positive controls — one corpus through embedded, CLI and HTTP recall
// ---------------------------------------------------------------------------

describe("W51 route parity on one hermetic corpus", () => {
  test("supported, unsupported, ambiguous and bilingual queries report equal options and status", async () => {
    const request: RouteRequest = {
      k: DEFAULT_K,
      maxTokens: MAX_TOKENS,
      asOfValid,
      asOfRecorded,
    };
    const cases = [
      {
        id: "supported",
        query: QUERIES.supported,
        expectedStatus: "ok",
        requiredId: evidenceId("handbook"),
        minItems: 1,
      },
      {
        id: "unsupported",
        query: QUERIES.unsupported,
        expectedStatus: "nothing_known",
        requiredId: undefined,
        minItems: 0,
      },
      {
        id: "ambiguous",
        query: QUERIES.ambiguous,
        expectedStatus: "ok",
        requiredId: undefined,
        minItems: 2,
      },
      {
        id: "bilingual",
        query: QUERIES.bilingual,
        expectedStatus: "ok",
        requiredId: evidenceId("german"),
        minItems: 1,
      },
    ] as const;

    for (const routeCase of cases) {
      const views = await observeAllRoutes(routeCase.query, request);
      const report = buildRouteReport(routeCase.id, routeCase.query, views, embedderInfo);
      expect(leaksPrivateText(report, PRIVATE_TEXTS)).toBe(false);
      expect(report.divergence.status).toEqual([]);
      expect(report.divergence.effectiveOptions).toEqual([]);
      expect(report.divergence.outcome).toEqual([]);

      for (const route of ROUTES) {
        const view = report.routes[route];
        expect(view.outcome.status).toBe(routeCase.expectedStatus);
        if (routeCase.requiredId !== undefined) {
          expect(view.outcome.itemIds).toContain(routeCase.requiredId);
        }
        expect(view.outcome.itemCount).toBeGreaterThanOrEqual(routeCase.minItems);
        expect(view.effectiveOptions.scopeSelector).toBe("*");
        expect(view.effectiveOptions.resolvedScopes).toHaveLength(2);
        expect(view.effectiveOptions.resolvedScopes).toEqual(
          expect.arrayContaining([DEFAULT_PRIVATE_SCOPE_ID, WORKSHOP_SCOPE]),
        );
        expect(view.effectiveOptions.k).toBe(DEFAULT_K);
        expect(view.effectiveOptions.maxTokens).toBe(MAX_TOKENS);
        expect(view.effectiveOptions.asOfValid).toBe(asOfValid);
        expect(view.effectiveOptions.asOfRecorded).toBe(asOfRecorded);
        expect(view.effectiveOptions.embedderId).toBe(embedderInfo.id);
        expect(view.effectiveOptions.embedderCalibrated).toBe(false);
        expect(view.effectiveOptions.gateEligible).toBe(false);
        expect(view.effectiveOptions.gateSkipReason).toBe("uncalibrated_embedder");
        expect(
          view.outcome.usedTokens === null || view.outcome.usedTokens <= MAX_TOKENS,
        ).toBe(true);
        expect(typeof view.outcome.legs.fts).toBe("number");
        expect(typeof view.outcome.legs.vector).toBe("number");
        expect(typeof view.outcome.legs.ppr).toBe("number");
        if (routeCase.expectedStatus === "ok") {
          const total =
            (view.outcome.legs.fts ?? 0) +
            (view.outcome.legs.vector ?? 0) +
            (view.outcome.legs.ppr ?? 0);
          expect(total).toBeGreaterThan(0);
        }
      }
    }
  });

  test("effective k and concrete scope options propagate identically across routes", async () => {
    const request: RouteRequest = {
      k: 1,
      maxTokens: MAX_TOKENS,
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      asOfValid,
      asOfRecorded,
    };
    const views = await observeAllRoutes(QUERIES.supported, request);
    const report = buildRouteReport("concrete-scope-k1", QUERIES.supported, views, embedderInfo);
    expect(leaksPrivateText(report, PRIVATE_TEXTS)).toBe(false);
    expect(report.divergence.status).toEqual([]);
    expect(report.divergence.effectiveOptions).toEqual([]);
    expect(report.divergence.outcome).toEqual([]);

    for (const route of ROUTES) {
      const view = report.routes[route];
      expect(view.effectiveOptions.scopeSelector).toBe(DEFAULT_PRIVATE_SCOPE_ID);
      expect(view.effectiveOptions.resolvedScopes).toEqual([DEFAULT_PRIVATE_SCOPE_ID]);
      expect(view.effectiveOptions.k).toBe(1);
      expect(view.outcome.statsScopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
      expect(view.outcome.status).toBe("ok");
      expect(view.outcome.itemIds).toContain(evidenceId("handbook"));
      expect(view.outcome.itemCount).toBeLessThanOrEqual(1);
      expect(view.outcome.itemCount).toBe(1);
    }
  });

  test("effective as_of clocks exclude all evidence identically across routes", async () => {
    expect(Number.isFinite(earliestRecordedAt)).toBe(true);
    const cutoff = earliestRecordedAt - 1_000;
    const request: RouteRequest = {
      k: DEFAULT_K,
      maxTokens: MAX_TOKENS,
      asOfValid: cutoff,
      asOfRecorded: cutoff,
    };
    const views = await observeAllRoutes(QUERIES.supported, request);
    const report = buildRouteReport("as-of-before-corpus", QUERIES.supported, views, embedderInfo);
    expect(leaksPrivateText(report, PRIVATE_TEXTS)).toBe(false);
    expect(report.divergence.status).toEqual([]);
    expect(report.divergence.effectiveOptions).toEqual([]);
    expect(report.divergence.outcome).toEqual([]);

    for (const route of ROUTES) {
      const view = report.routes[route];
      expect(view.effectiveOptions.asOfValid).toBe(cutoff);
      expect(view.effectiveOptions.asOfRecorded).toBe(cutoff);
      expect(view.outcome.status).toBe("nothing_known");
      expect(view.outcome.itemIds).toEqual([]);
      expect(view.outcome.itemCount).toBe(0);
    }
  });

  test("spec requirement: multi-scope sourcePrefix keeps matching evidence and CLI/HTTP status aligned", async () => {
    const request: RouteRequest = {
      k: 2,
      maxTokens: MAX_TOKENS,
      sourcePrefix: SOURCE_PREFIX,
      asOfValid,
      asOfRecorded,
    };
    const views = await observeAllRoutes(QUERIES.sourcePrefix, request);
    const report = buildRouteReport("source-prefix", QUERIES.sourcePrefix, views, embedderInfo);
    expect(leaksPrivateText(report, PRIVATE_TEXTS)).toBe(false);
    expect(report.divergence.effectiveOptions).toEqual([]);

    for (const route of ROUTES) {
      const view = report.routes[route];
      expect(view.effectiveOptions.sourcePrefix).toBe(SOURCE_PREFIX);
      if (!sameJson(view.outcome.itemIds, [evidenceId("request")])) {
        throw new Error(
          JSON.stringify({
            caseId: report.caseId,
            route,
            field: "itemIds",
            actual: view.outcome.itemIds,
            expected: [evidenceId("request")],
            status: view.outcome.status,
            abstentionReason: view.outcome.abstentionReason,
            divergence: report.divergence,
          }),
        );
      }
    }
    // The CLI view must not filter after top-k while the HTTP route widens and
    // filters before returning; both must agree on status, evidence and reason.
    const cliStatus = report.routes.cli.outcome.status;
    const httpStatus = report.routes.http.outcome.status;
    const cliReason = report.routes.cli.outcome.abstentionReason;
    const httpReason = report.routes.http.outcome.abstentionReason;
    if (cliStatus !== httpStatus || cliReason !== httpReason) {
      throw new Error(
        JSON.stringify({
          caseId: report.caseId,
          field: "status",
          cli: { status: cliStatus, abstentionReason: cliReason },
          http: { status: httpStatus, abstentionReason: httpReason },
        }),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Discriminating negative controls — pure seams and test doubles
// ---------------------------------------------------------------------------

describe("W51 route report controls", () => {
  const baseOptions: EffectiveOptions = {
    scopeSelector: "*",
    resolvedScopes: [DEFAULT_PRIVATE_SCOPE_ID, WORKSHOP_SCOPE],
    k: DEFAULT_K,
    maxTokens: MAX_TOKENS,
    asOfValid: 1_800_000_000_000,
    asOfRecorded: 1_800_000_000_000,
    includeHistory: false,
    minStanding: null,
    rerankRequested: false,
    sourcePrefix: null,
    embedderId: "cortex-ngram-hash-v2@256",
    embedderCalibrated: false,
    gateEligible: false,
    gateSkipReason: "uncalibrated_embedder",
  };
  const baseOutcome: SafeOutcome = {
    status: "ok",
    abstentionReason: null,
    itemIds: ["ev_test"],
    itemTypes: ["evidence"],
    itemScopes: [DEFAULT_PRIVATE_SCOPE_ID],
    itemCount: 1,
    returned: 1,
    statsScopeId: "*",
    scopesQueried: [DEFAULT_PRIVATE_SCOPE_ID, WORKSHOP_SCOPE],
    fusedCandidates: 1,
    abstained: false,
    usedTokens: 12,
    excerptedItems: 0,
    reranked: false,
    legs: { fts: 1, vector: 1, ppr: 0 },
    router: null,
    traversal: null,
  };
  const baseView: RouteView = {
    effectiveOptions: baseOptions,
    outcome: baseOutcome,
  };

  test("comparator reports status and effective-option divergence from injected route doubles", () => {
    const clean = compareRouteViews("clean", {
      embedded: baseView,
      cli: baseView,
      http: baseView,
    });
    expect(clean).toEqual({ status: [], effectiveOptions: [], outcome: [] });

    const diverged = compareRouteViews("injected", {
      embedded: baseView,
      cli: {
        effectiveOptions: { ...baseOptions, k: 2 },
        outcome: {
          ...baseOutcome,
          status: "nothing_known",
          abstentionReason: "filtered_by_source",
          itemIds: [],
          itemCount: 0,
          returned: 0,
        },
      },
      http: baseView,
    });
    expect(diverged.status).toEqual([
      {
        caseId: "injected",
        field: "status",
        values: { embedded: "ok", cli: "nothing_known", http: "ok" },
      },
      {
        caseId: "injected",
        field: "abstentionReason",
        values: { embedded: null, cli: "filtered_by_source", http: null },
      },
    ]);
    expect(diverged.effectiveOptions).toContainEqual({
      caseId: "injected",
      field: "k",
      values: { embedded: DEFAULT_K, cli: 2, http: DEFAULT_K },
    });
    expect(diverged.outcome.some((entry) => entry.field === "itemIds")).toBe(true);
    expect(diverged.outcome.some((entry) => entry.field === "itemCount")).toBe(true);
  });

  test("private-text guard accepts a clean report and flags a leaked query or content", () => {
    const cleanReport: RouteReport = buildRouteReport(
      "clean",
      QUERIES.supported,
      { embedded: baseView, cli: baseView, http: baseView },
      embedderInfo,
    );
    expect(leaksPrivateText(cleanReport, PRIVATE_TEXTS)).toBe(false);
    expect(leaksPrivateText({ ...cleanReport, rawQuery: QUERIES.supported }, PRIVATE_TEXTS)).toBe(
      true,
    );
    expect(
      leaksPrivateText(
        { ...cleanReport, rawContent: CORPUS[0]!.content },
        PRIVATE_TEXTS,
      ),
    ).toBe(true);
    expect(leaksPrivateText({ leaked: PRIVATE_MARKER }, PRIVATE_TEXTS)).toBe(true);
  });

  test("calibration diagnostics use the embedder seam with positive and negative doubles", () => {
    expect(embedderInfo.calibrated).toBe(false);
    expect(embedderInfo.gateEligible).toBe(false);
    expect(embedderInfo.gateSkipReason).toBe("uncalibrated_embedder");

    const calibratedDouble: Pick<Embedder, "id" | "minCosine"> = {
      id: "test:calibrated-embedder-double",
      minCosine: 0.5,
    };
    expect(calibrationDiagnostics(calibratedDouble)).toEqual({
      id: "test:calibrated-embedder-double",
      calibrated: true,
      gateEligible: true,
      gateSkipReason: null,
    });
    expect(calibrationDiagnostics({ id: embedderInfo.id })).toEqual({
      id: embedderInfo.id,
      calibrated: false,
      gateEligible: false,
      gateSkipReason: "uncalibrated_embedder",
    });
  });
});
