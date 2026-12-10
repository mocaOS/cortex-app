/**
 * Wave 31 Slice 31G-3 — live-wiring end-to-end suite.
 *
 * Every Wave 31 capability is exercised through the *product surfaces*: a real
 * `createCortexHttpServer` daemon on `127.0.0.1:0` (isolated SQLite + data dir
 * under `/tmp/opencode/cortex-wave31-wiring-e2e-<uuid>`), the real
 * `CortexHttpClient` from `@mocaos/cortex-client`, and the real `runCli` from
 * `@mocaos/cortex`. Nothing is stubbed and nothing touches the network: the
 * default hash embedder is CPU-only, no builder LLM is configured, and every
 * CLI invocation runs with an empty `CORTEX_*` environment.
 *
 * Pinned seams:
 *
 *   1. living knowledge pages — create → list → read → structured delta →
 *      surgical freshness → nested-page rejection (`page.cyclic_or_nested_page`)
 *   2. the traceable `SKILL.md` compiler (`GET /v1/skills/compile`) over HTTP/SDK
 *   3. per-scope `ScopeOntology` on `POST /v1/scopes` + `PATCH /v1/scopes/:id`
 *      (valid create/read/update, 400 on invalid, `ontology: null` clears)
 *   4. Code-as-Graph ingest (`POST /v1/ingest/batch`) with symbol recall, real
 *      line spans and `codeLanguage` metadata for `.ts` *and* `.py`
 *   5. ephemeral FTS-only `task` beliefs: recallable, zero `vectors` rows, while
 *      an `instruction` belief keeps exactly one dense vector
 *   6. `runCli` end-to-end: `import-cogx`, `import-mem0`, `compile-skill
 *      --skill-version 2.0.0 --json` piped into `--check`
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  cogxRecordChecksum,
  generateKeypair,
  type CompiledSkillArtifact,
  type KnowledgePageSection,
  type KnowledgePageSectionInput,
  type ScopeOntology,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  runCli,
  type CliRunResult,
  type CortexHttpServer,
} from "@mocaos/cortex";
import { CortexHttpClient, CortexHttpError } from "@mocaos/cortex-client";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Hermetic daemon fixture
// ---------------------------------------------------------------------------

const RUN_ROOT = "/tmp/opencode";
const RUN_DIR = join(RUN_ROOT, `cortex-wave31-wiring-e2e-${randomUUID()}`);
const DATA_DIR = join(RUN_DIR, "daemon-data");
const DB_PATH = join(RUN_DIR, "wave31.sqlite");
const ADMIN_KEY = "cortex_wave31_e2e_admin_key";
const CURATOR_TOKEN = "cortex_wave31_e2e_curator_token";

let engine: CortexEngine;
let server: CortexHttpServer;
let baseUrl: string;
let client: CortexHttpClient;

beforeAll(async () => {
  mkdirSync(DATA_DIR, { recursive: true });
  engine = new CortexEngine({ dbPath: DB_PATH });
  const signer = generateKeypair("human:wave31-e2e", "human");
  const curator = generateKeypair("human:wave31-e2e-curator", "curator");
  engine.registerPrincipal(signer);
  engine.registerPrincipal(curator);
  server = createCortexHttpServer(engine, signer, {
    apiKey: ADMIN_KEY,
    curatorToken: CURATOR_TOKEN,
    curatorSigner: curator,
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    dataDir: DATA_DIR,
    port: 0,
    host: "127.0.0.1",
  });
  const info = await server.listen(0, "127.0.0.1");
  baseUrl = info.url;
  client = new CortexHttpClient({ baseUrl, apiKey: ADMIN_KEY, timeoutMs: 20_000 });
}, 60_000);

afterAll(async () => {
  try {
    client?.close();
  } catch {
    /* stateless client */
  }
  try {
    server?.server.closeAllConnections?.();
    await server?.close();
  } catch {
    /* already closed */
  }
  try {
    engine?.close();
  } catch {
    /* already closed */
  }
  rmSync(RUN_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ApiResult {
  status: number;
  text: string;
  json: Json;
}

/** Raw daemon call against the same authenticated surface the SDK uses. */
async function api(method: string, path: string, body?: unknown): Promise<ApiResult> {
  const headers: Record<string, string> = { "x-api-key": ADMIN_KEY };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${path}`, init);
  const text = await response.text();
  let json: Json = {};
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text) as Json;
    } catch {
      json = {};
    }
  }
  return { status: response.status, text, json };
}

/** Assert a promise rejects with a typed `CortexHttpError` of one shape. */
async function expectHttpError(
  promise: Promise<unknown>,
  status: number,
  detailFragment?: string,
): Promise<CortexHttpError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CortexHttpError);
  const httpError = caught as CortexHttpError;
  expect(httpError.status).toBe(status);
  if (detailFragment !== undefined) {
    expect(String(httpError.detail ?? "")).toContain(detailFragment);
  }
  return httpError;
}

function vectorsFor(ownerId: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM vectors WHERE owner_type = 'belief' AND owner_id = ?")
    .get(ownerId) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function sectionByKey(
  sections: KnowledgePageSection[],
  sectionKey: string,
): KnowledgePageSection | undefined {
  return sections.find((section) => section.sectionKey === sectionKey);
}

async function waitForIngest(jobId: string, timeoutMs = 30_000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const status = await api("GET", `/v1/ingest/status?jobId=${encodeURIComponent(jobId)}`);
    last = status.json;
    if (last.status === "completed" || last.status === "failed") return last;
    await Bun.sleep(20);
  }
  throw new Error(`ingest job ${jobId} did not finish: ${JSON.stringify(last)}`);
}

/** The last JSON line of a CLI run (works for both success envelopes and errors). */
function cliJson(result: CliRunResult, label: string): Json {
  const line = result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .pop();
  if (!line) {
    throw new Error(`${label}: no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  }
  return JSON.parse(line) as Json;
}

/** Empty env keeps every CLI run independent of the developer machine. */
function cli(args: string[]): Promise<CliRunResult> {
  return runCli(args, { env: {} });
}

// ---------------------------------------------------------------------------
// Shared corpus
// ---------------------------------------------------------------------------

const DEPLOY_EVIDENCE =
  "The Halden Works deployment runs on the ORION-88 control plane, verified by signed rollout receipts.";
const HANDBOOK_EVIDENCE =
  "The Halden Works operator handbook requires two-person sign-off for every restart.";
const SKILL_EVIDENCE =
  "Cortex abstains when evidence is missing. Unsupported claims abstain honestly. " +
  "Deployments require two-person sign-off before a restart.";
const TASK_EVIDENCE =
  "The nightly verification job runs at 02:00 UTC and the instruction requires sign-off.";

// ---------------------------------------------------------------------------
// 1. Living knowledge pages over HTTP + SDK
// ---------------------------------------------------------------------------

describe("wave31 living knowledge pages (HTTP + CortexHttpClient)", () => {
  test("create, list, read, delta-edit, freshness and nested-page rejection", async () => {
    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("http");

    const deployEvidence = await client.record({
      content: DEPLOY_EVIDENCE,
      sourceUri: "doc://wave31/pages/deploy",
      sourceClass: "e2e_test",
    });
    const handbookEvidence = await client.record({
      content: HANDBOOK_EVIDENCE,
      sourceUri: "doc://wave31/pages/handbook",
      sourceClass: "e2e_test",
    });
    expect(typeof deployEvidence.id).toBe("string");
    expect(typeof handbookEvidence.id).toBe("string");
    expect(deployEvidence.id).not.toBe(handbookEvidence.id);

    const slug = "wave31-ops-page";
    const sections: KnowledgePageSectionInput[] = [
      {
        sectionKey: "deploy",
        heading: "Deployment",
        body: "Deployment runs on the ORION-88 control plane.",
        derivedFromIds: [deployEvidence.id],
        quotes: [{ evidenceId: deployEvidence.id, quote: "ORION-88 control plane" }],
      },
      {
        sectionKey: "handbook",
        heading: "Handbook",
        body: "Restarts require two-person sign-off.",
        derivedFromIds: [handbookEvidence.id],
        quotes: [{ evidenceId: handbookEvidence.id, quote: "two-person sign-off" }],
      },
    ];

    const created = await client.createPage({
      slug,
      title: "Wave31 Ops Page",
      sections,
    });
    expect(created.page.slug).toBe(slug);
    expect(created.page.title).toBe("Wave31 Ops Page");
    expect(created.page.version).toBe(1);
    expect(created.page.sections).toHaveLength(2);
    expect(created.markdown).toContain("# Wave31 Ops Page");
    expect(created.markdown).toContain("## Deployment");
    expect(created.markdown).toContain("proof:");

    const deploySection = sectionByKey(created.page.sections, "deploy");
    const handbookSection = sectionByKey(created.page.sections, "handbook");
    expect(deploySection).toBeDefined();
    expect(handbookSection).toBeDefined();
    expect(deploySection?.proofCount.distinctPrincipals).toBeGreaterThanOrEqual(1);
    expect(deploySection?.proofCount.distinctEvidenceRoots).toBeGreaterThanOrEqual(1);
    expect(deploySection?.quotes[0]?.quote).toBe("ORION-88 control plane");

    // ---- listing and one-page read ----
    const listed = await client.listPages();
    expect(listed.map((page) => page.slug)).toContain(slug);
    const listedPage = listed.find((page) => page.slug === slug);
    expect(listedPage?.sections.map((section) => section.sectionKey).sort()).toEqual([
      "deploy",
      "handbook",
    ]);

    const read = await client.getPage(slug);
    expect(read.page.slug).toBe(slug);
    expect(read.markdown).toBe(created.markdown);
    expect(sectionByKey(read.page.sections, "deploy")?.beliefId).toBe(deploySection?.beliefId);
    expect(sectionByKey(read.page.sections, "handbook")?.beliefId).toBe(
      handbookSection?.beliefId,
    );

    // ---- structured delta touches exactly one section ----
    const patched = await client.patchPage(slug, {
      reason: "wave31 e2e delta",
      ops: [
        {
          op: "upsert_section",
          sectionKey: "deploy",
          heading: "Deployment",
          body: "Deployment runs on the ORION-88 control plane, supervised by Halden ops.",
          derivedFromIds: [deployEvidence.id],
          quotes: [{ evidenceId: deployEvidence.id, quote: "ORION-88 control plane" }],
        },
      ],
    });
    expect(patched.page.sections).toHaveLength(2);
    expect(patched.page.version).toBe(2);
    const patchedDeploy = sectionByKey(patched.page.sections, "deploy");
    const patchedHandbook = sectionByKey(patched.page.sections, "handbook");
    expect(patchedDeploy?.body).toContain("supervised by Halden ops");
    expect(patchedDeploy?.beliefId).not.toBe(deploySection?.beliefId);
    // The untouched section keeps its exact belief identity — zero churn.
    expect(patchedHandbook?.beliefId).toBe(handbookSection?.beliefId);
    expect(patchedHandbook?.body).toBe("Restarts require two-person sign-off.");
    expect(patchedHandbook?.quotes).toEqual([
      { evidenceId: handbookEvidence.id, quote: "two-person sign-off" },
    ]);

    // ---- a live page is fresh ----
    const fresh = await client.pageFreshness(slug);
    expect(fresh.fresh).toBe(true);
    expect(fresh.staleSections).toEqual([]);
    expect(fresh.freshSections.sort()).toEqual(["deploy", "handbook"]);

    // ---- a page may never derive from another page's belief ----
    const currentDeploy = sectionByKey(
      (await client.getPage(slug)).page.sections,
      "deploy",
    );
    expect(currentDeploy).toBeDefined();
    const nested = await expectHttpError(
      client.createPage({
        slug: "wave31-nested-page",
        title: "Wave31 Nested Page",
        sections: [
          {
            sectionKey: "derived",
            heading: "Derived",
            body: "This section cites a page belief.",
            derivedFromIds: [String(currentDeploy?.beliefId)],
          },
        ],
      }),
      400,
      "page.cyclic_or_nested_page",
    );
    expect(nested.code).toBe("http_error");
    // Nothing was half-written.
    const pagesAfterRejection = await client.listPages();
    expect(pagesAfterRejection.map((page) => page.slug)).not.toContain("wave31-nested-page");

    // ---- forgetting one evidence record flags exactly one section ----
    const forgotten = await client.forget({
      evidenceId: deployEvidence.id,
      reason: "wave31 e2e freshness probe",
    });
    expect(forgotten.retractedEvidenceIds).toContain(deployEvidence.id);

    const stale = await client.pageFreshness(slug);
    expect(stale.fresh).toBe(false);
    expect(stale.staleSections.map((section) => section.sectionKey)).toEqual(["deploy"]);
    expect(stale.freshSections).toEqual(["handbook"]);
    expect(stale.reasons.join("; ")).toContain("deploy");

    const afterForget = await client.getPage(slug);
    const surviving = sectionByKey(afterForget.page.sections, "handbook");
    expect(afterForget.page.sections.map((section) => section.sectionKey)).toEqual(["handbook"]);
    expect(surviving?.beliefId).toBe(handbookSection?.beliefId);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 2. Traceable SKILL.md compiler over HTTP + SDK
// ---------------------------------------------------------------------------

describe("wave31 GET /v1/skills/compile (HTTP + CortexHttpClient)", () => {
  test("compiles accepted, quoted beliefs into a traceable SKILL.md artifact", async () => {
    const evidence = await client.record({
      content: SKILL_EVIDENCE,
      sourceUri: "doc://wave31/skill",
      sourceClass: "e2e_test",
    });

    const abstention = await client.assert({
      kind: "fact",
      claimKey: "wave31.answer.abstention",
      content: "Cortex abstains when evidence is missing.",
      derivedFrom: [evidence.id],
      quotes: ["Unsupported claims abstain honestly."],
    });
    const signoff = await client.assert({
      kind: "fact",
      claimKey: "wave31.deploy.signoff",
      content: "Deployments require two-person sign-off before a restart.",
      derivedFrom: [evidence.id],
      quotes: ["Deployments require two-person sign-off before a restart.", "two-person sign-off"],
    });
    expect(abstention.standing).toBe("accepted");
    expect(signoff.standing).toBe("accepted");

    const artifact: CompiledSkillArtifact = await client.compileSkill({
      name: "ops-runbook",
      description: "Verified operational rules for deployment",
      claimKeys: ["wave31.answer.abstention", "wave31.deploy.signoff"],
    });

    expect(artifact.name).toBe("ops-runbook");
    expect(artifact.version).toBe("1.0.0");
    expect(artifact.status).toBe("active");
    expect(artifact.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(artifact.frontmatter).toEqual({
      name: "ops-runbook",
      version: "1.0.0",
      description: "Verified operational rules for deployment",
      category: "core",
      status: "active",
      license: "Apache-2.0",
    });

    expect(artifact.markdown.startsWith("---\nname: ops-runbook\n")).toBe(true);
    expect(artifact.markdown).toContain("license: Apache-2.0");
    expect(artifact.markdown).toContain("## Rules");
    expect(artifact.markdown).toContain("## Provenance");
    expect(artifact.markdown).toContain(`[${abstention.id}]`);
    expect(artifact.markdown).toContain(`[${signoff.id}]`);
    expect(artifact.markdown).toContain(`[${evidence.id}]`);
    expect(artifact.markdown).toContain("Unsupported claims abstain honestly.");

    expect(artifact.counts.rules).toBe(2);
    expect(artifact.rules.map((rule) => rule.claimKey).sort()).toEqual([
      "wave31.answer.abstention",
      "wave31.deploy.signoff",
    ]);
    expect(artifact.rules.every((rule) => rule.evidence.length >= 1)).toBe(true);
    expect(artifact.provenance.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(artifact.provenance.evidenceIds).toContain(evidence.id);
    expect(artifact.provenance.beliefIds.sort()).toEqual([abstention.id, signoff.id].sort());
    expect(artifact.provenance.evidence[0]?.contentHash.length).toBeGreaterThan(0);
    expect(artifact.provenance.beliefs.map((belief) => belief.role)).toEqual(["rule", "rule"]);
    const abstentionRule = artifact.rules.find(
      (rule) => rule.claimKey === "wave31.answer.abstention",
    );
    expect(abstentionRule?.evidence[0]?.quote).toBe("Unsupported claims abstain honestly.");

    // The same artifact is served by the raw route (no SDK sugar).
    const raw = await api(
      "GET",
      `/v1/skills/compile?${new URLSearchParams({
        name: "ops-runbook",
        description: "Verified operational rules for deployment",
        claimKey: "wave31.deploy.signoff",
      }).toString()}`,
    );
    expect(raw.status).toBe(200);
    expect((raw.json.artifact as Json).counts.rules).toBe(1);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 3. Per-scope ScopeOntology over HTTP + SDK
// ---------------------------------------------------------------------------

describe("wave31 per-scope ScopeOntology (HTTP + CortexHttpClient)", () => {
  const ontologyV1: ScopeOntology = {
    schemaVersion: "cortex/ontology@1",
    entityTypes: {
      Person: { description: "A human being acting as an individual." },
      Deployment: { description: "One recorded deployment run." },
    },
    edgeTypes: { WORKS_FOR: { description: "A person is employed by an organization." } },
    edgeTypeMap: [
      { sourceType: "Person", targetType: "Deployment", allowedPredicates: ["WORKS_FOR"] },
    ],
  };
  const ontologyV2: ScopeOntology = {
    schemaVersion: "cortex/ontology@1",
    entityTypes: { Person: { description: "A human being." } },
    edgeTypes: { WORKS_FOR: { description: "Employment." } },
  };
  const invalidOntology = {
    schemaVersion: "cortex/ontology@1",
    entityTypes: {},
    edgeTypes: {},
  } as unknown as ScopeOntology;

  test("create, read, update, reject and clear an ontology", async () => {
    const scopeId = `scope:wave31-e2e-ontology-${randomUUID().slice(0, 8)}`;
    const created = await client.createScope({
      id: scopeId,
      name: "Wave31 Ontology",
      kind: "team",
      ontology: ontologyV1,
    });
    expect(created.id).toBe(scopeId);
    expect(created.ontology?.schemaVersion).toBe("cortex/ontology@1");
    expect(Object.keys(created.ontology?.entityTypes ?? {}).sort()).toEqual([
      "Deployment",
      "Person",
    ]);

    // ---- GET /v1/scopes/:id over the real route ----
    const read = await api("GET", `/v1/scopes/${encodeURIComponent(scopeId)}`);
    expect(read.status).toBe(200);
    expect(read.json.scope.id).toBe(scopeId);
    expect(Object.keys(read.json.scope.ontology.entityTypes).sort()).toEqual([
      "Deployment",
      "Person",
    ]);
    expect(read.json.scope.ontology.edgeTypeMap[0].allowedPredicates).toEqual(["WORKS_FOR"]);

    // ---- SDK listing agrees ----
    const listed = await client.listScopes();
    const listedScope = listed.find((scope) => scope.id === scopeId);
    expect(listedScope?.ontology?.entityTypes.Person?.description).toBe(
      "A human being acting as an individual.",
    );

    // ---- PATCH replaces the schema ----
    const updated = await client.updateScope(scopeId, { ontology: ontologyV2 });
    expect(updated.id).toBe(scopeId);
    expect(Object.keys(updated.ontology?.entityTypes ?? {})).toEqual(["Person"]);
    expect(updated.ontology?.edgeTypeMap).toBeUndefined();

    // ---- an invalid ontology is rejected with HTTP 400 and zero mutation ----
    await expectHttpError(
      client.updateScope(scopeId, { ontology: invalidOntology }),
      400,
      "scope ontology is invalid",
    );
    await expectHttpError(
      client.createScope({
        id: `scope:wave31-e2e-invalid-${randomUUID().slice(0, 8)}`,
        name: "Wave31 Invalid Ontology",
        kind: "team",
        ontology: invalidOntology,
      }),
      400,
      "scope ontology is invalid",
    );
    const afterRejection = await api("GET", `/v1/scopes/${encodeURIComponent(scopeId)}`);
    expect(Object.keys(afterRejection.json.scope.ontology.entityTypes)).toEqual(["Person"]);

    // ---- `ontology: null` removes the schema explicitly ----
    const cleared = await client.updateScope(scopeId, { ontology: null });
    expect(cleared.id).toBe(scopeId);
    expect(cleared.ontology).toBeUndefined();
    const reread = await api("GET", `/v1/scopes/${encodeURIComponent(scopeId)}`);
    expect(reread.status).toBe(200);
    expect(reread.json.scope.ontology).toBeUndefined();
    expect(reread.text).not.toContain("edgeTypeMap");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 4. Code-as-Graph via POST /v1/ingest/batch
// ---------------------------------------------------------------------------

const TS_SOURCE = `export interface Wave31Widget {
  id: string;
}

export function wave31DeployWidget(widget: Wave31Widget): string {
  return \`widget-\${widget.id}\`;
}

export class Wave31WidgetService {
  run(widget: Wave31Widget): string {
    return wave31DeployWidget(widget);
  }
}
`;

const PY_SOURCE = `class Wave31Report:
    def __init__(self, name: str) -> None:
        self.name = name

    def render(self) -> str:
        return f"report:{self.name}"


def wave31BuildReport(name: str) -> Wave31Report:
    return Wave31Report(name)
`;

describe("wave31 POST /v1/ingest/batch — code as graph", () => {
  test("a .ts and .py upload produce symbol metadata and line-spanning recall", async () => {
    const form = new FormData();
    form.append(
      "files",
      new File([TS_SOURCE], "wave31-widget.ts", { type: "text/typescript" }),
    );
    form.append(
      "files",
      new File([PY_SOURCE], "wave31_report.py", { type: "text/x-python" }),
    );
    form.append("scopeId", DEFAULT_PRIVATE_SCOPE_ID);
    const upload = await fetch(`${baseUrl}/v1/ingest/batch`, {
      method: "POST",
      headers: { "x-api-key": ADMIN_KEY },
      body: form,
    });
    const accepted = (await upload.json()) as Json;
    expect(upload.status).toBe(202);
    expect(accepted.accepted).toBe(2);
    expect(typeof accepted.jobId).toBe("string");

    const job = await waitForIngest(String(accepted.jobId));
    expect(job.status).toBe("completed");
    expect(Number(job.processedFiles)).toBe(2);
    expect(Number(job.failedFiles)).toBe(0);

    const evidenceFor = (sourceUri: string) =>
      engine
        .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
        .filter((record) => record.sourceUri === sourceUri);

    // ---- structured Code-as-Graph evidence for the .ts upload ----
    const tsEvidence = evidenceFor("upload://wave31-widget.ts");
    expect(tsEvidence.length).toBeGreaterThan(0);
    const tsRecord = tsEvidence[0];
    expect(tsRecord).toBeDefined();
    const tsMetadata = tsRecord?.metadata as Json;
    expect(tsMetadata.codeLanguage).toBe("typescript");
    expect(Number(tsMetadata.codeSymbolCount)).toBeGreaterThanOrEqual(2);
    expect(Number(tsMetadata.codeEdgeCount)).toBeGreaterThanOrEqual(1);
    const tsSymbols = tsMetadata.codeSymbols as string[];
    const tsFunction = tsSymbols.find((entry) => entry.startsWith("function:wave31DeployWidget:"));
    expect(tsFunction).toBeDefined();
    const tsSpan = /^function:wave31DeployWidget:(\d+)-(\d+)$/u.exec(String(tsFunction));
    expect(tsSpan).not.toBeNull();
    const tsStartLine = Number(tsSpan?.[1]);
    const tsEndLine = Number(tsSpan?.[2]);
    expect(tsStartLine).toBeGreaterThanOrEqual(1);
    expect(tsEndLine).toBeGreaterThan(tsStartLine);
    expect(tsSymbols.some((entry) => entry.startsWith("class:Wave31WidgetService:"))).toBe(true);

    // ---- structured Code-as-Graph evidence for the .py upload ----
    const pyEvidence = evidenceFor("upload://wave31_report.py");
    expect(pyEvidence.length).toBeGreaterThan(0);
    const pyMetadata = pyEvidence[0]?.metadata as Json;
    expect(pyMetadata.codeLanguage).toBe("python");
    const pySymbols = pyMetadata.codeSymbols as string[];
    expect(pySymbols.some((entry) => entry.startsWith("function:wave31BuildReport:"))).toBe(true);
    expect(pySymbols.some((entry) => entry.startsWith("class:Wave31Report:"))).toBe(true);

    // ---- recall by the exported symbol returns that evidence with a real span ----
    const tsRecall = await client.recall({ query: "wave31DeployWidget", k: 5 });
    expect(tsRecall.status).toBe("ok");
    expect(tsRecall.items.length).toBeGreaterThan(0);
    const tsItem = tsRecall.items.find((item) => item.id === tsRecord?.id);
    expect(tsItem).toBeDefined();
    expect(tsItem?.type).toBe("evidence");
    expect(tsItem?.sourceUri).toBe("upload://wave31-widget.ts");
    expect(tsItem?.content).toContain("wave31DeployWidget");
    // The recalled evidence carries the exact 1-based line span the extractor
    // recorded — the same span the structured metadata reports.
    expect(tsItem?.content).toContain(`wave31-widget.ts:${tsStartLine}-${tsEndLine}`);
    expect(tsItem?.content).toMatch(/wave31-widget\.ts:\d+-\d+/u);

    const pyFunction = pySymbols.find((entry) => entry.startsWith("function:wave31BuildReport:"));
    const pySpan = /^function:wave31BuildReport:(\d+)-(\d+)$/u.exec(String(pyFunction));
    expect(pySpan).not.toBeNull();
    const pyRecall = await client.recall({ query: "wave31BuildReport", k: 5 });
    const pyItem = pyRecall.items.find((item) => item.id === pyEvidence[0]?.id);
    expect(pyItem).toBeDefined();
    expect(pyItem?.content).toContain("wave31BuildReport");
    expect(pyItem?.content).toContain(
      `wave31_report.py:${Number(pySpan?.[1])}-${Number(pySpan?.[2])}`,
    );
    expect(pyItem?.content).toMatch(/wave31_report\.py:\d+-\d+/u);
  }, 90_000);
});

// ---------------------------------------------------------------------------
// 5. Ephemeral FTS-only `task` belief kind over HTTP
// ---------------------------------------------------------------------------

describe("wave31 ephemeral FTS-only task beliefs", () => {
  test("task recalls lexically with zero vectors; instruction keeps one", async () => {
    const evidence = await client.record({
      content: TASK_EVIDENCE,
      sourceUri: "doc://wave31/tasks",
      sourceClass: "e2e_test",
    });

    const task = await client.assert({
      kind: "task",
      claimKey: "wave31.task.nightly",
      content: "WAVE31TASKMARKER run the nightly verification sweep at 02:00 UTC.",
      derivedFrom: [evidence.id],
      quotes: ["nightly verification job runs at 02:00 UTC"],
    });
    const instruction = await client.assert({
      kind: "instruction",
      claimKey: "wave31.instruction.signoff",
      content: "WAVE31INSTRUCTIONMARKER two-person sign-off is required before restarts.",
      derivedFrom: [evidence.id],
      quotes: ["the instruction requires sign-off"],
    });

    expect(task.kind).toBe("task");
    expect(instruction.kind).toBe("instruction");

    // ---- `task` is FTS-only: zero dense rows, `instruction` keeps exactly one ----
    expect(vectorsFor(task.id)).toBe(0);
    expect(vectorsFor(instruction.id)).toBe(1);
    const beliefKinds = engine.db
      .prepare("SELECT id, kind FROM beliefs WHERE id IN (?, ?)")
      .all(task.id, instruction.id) as Array<{ id: string; kind: string }>;
    expect(beliefKinds.sort((left, right) => left.id.localeCompare(right.id))).toHaveLength(2);
    expect(beliefKinds.find((row) => row.id === task.id)?.kind).toBe("task");
    expect(beliefKinds.find((row) => row.id === instruction.id)?.kind).toBe("instruction");

    // ---- `task` is still recalled lexically through /v1/recall ----
    const taskRecall = await client.recall({ query: "WAVE31TASKMARKER", k: 5 });
    expect(taskRecall.status).toBe("ok");
    const taskHit = taskRecall.items.find((item) => item.id === task.id);
    expect(taskHit).toBeDefined();
    expect(taskHit?.type).toBe("belief");
    expect(taskHit?.kind).toBe("task");
    expect(taskHit?.instruction).toBe(false);
    expect(taskHit?.content).toContain("nightly verification sweep");

    const instructionRecall = await client.recall({ query: "WAVE31INSTRUCTIONMARKER", k: 5 });
    const instructionHit = instructionRecall.items.find((item) => item.id === instruction.id);
    expect(instructionHit).toBeDefined();
    expect(instructionHit?.kind).toBe("instruction");
    // A second task stays vector-free too, and the instruction still has one.
    expect(vectorsFor(task.id)).toBe(0);
    expect(vectorsFor(instruction.id)).toBe(1);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 6. CLI end-to-end — import-cogx / import-mem0 / compile-skill
// ---------------------------------------------------------------------------

function writeCogxArchive(dir: string): void {
  const document = {
    id: "wave31-doc-1",
    text: "Apollo 11 mission log: the moon landing happened in 1969.",
    created_at: 1_700_000_000_000,
  };
  writeFileSync(
    join(dir, "manifest.json"),
    `${JSON.stringify({ format: "cogx", version: "0.2", name: "wave31 e2e" }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, "documents.jsonl"),
    `${JSON.stringify({ ...document, checksum: cogxRecordChecksum(document) })}\n`,
  );
}

describe("wave31 CLI wiring via runCli", () => {
  test("import-cogx, import-mem0 and compile-skill --check end-to-end", async () => {
    const cliDir = join(RUN_DIR, "cli");
    const init = await cli(["init", "--dir", cliDir, "--json"]);
    expect(init.exitCode).toBe(0);
    expect(cliJson(init, "init").success).toBe(true);

    // ---- import-cogx ----
    const archiveDir = join(RUN_DIR, "cogx-archive");
    mkdirSync(archiveDir, { recursive: true });
    writeCogxArchive(archiveDir);
    const cogx = await cli(["import-cogx", archiveDir, "--dir", cliDir, "--json"]);
    expect(cogx.exitCode).toBe(0);
    const cogxData = cliJson(cogx, "import-cogx");
    expect(cogxData.command).toBe("import-cogx");
    expect(cogxData.success).toBe(true);
    expect(Number(cogxData.evidenceImported)).toBe(1);
    expect(String(cogxData.scopeId).length).toBeGreaterThan(0);

    // ---- import-mem0 ----
    const mem0Dir = join(RUN_DIR, "mem0");
    mkdirSync(mem0Dir, { recursive: true });
    const mem0File = join(mem0Dir, "memory.json");
    writeFileSync(
      mem0File,
      `${JSON.stringify(
        {
          memories: [
            {
              id: "wave31-mem-1",
              memory: "Cortex compiles traceable skills from signed beliefs.",
              user_id: "wave31-user",
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const mem0 = await cli(["import-mem0", mem0File, "--dir", cliDir, "--json"]);
    expect(mem0.exitCode).toBe(0);
    const mem0Data = cliJson(mem0, "import-mem0");
    expect(mem0Data.command).toBe("import-mem0");
    expect(mem0Data.success).toBe(true);
    expect(Number(mem0Data.memoriesImported)).toBe(1);
    expect(Number(mem0Data.beliefsImported)).toBe(1);

    // ---- compile-skill --skill-version 2.0.0 --json ----
    const compiled = await cli([
      "compile-skill",
      "--dir",
      cliDir,
      "--name",
      "wave31-ops-runbook",
      "--description",
      "Verified operational rules for deployment",
      "--skill-version",
      "2.0.0",
      "--json",
    ]);
    expect(compiled.exitCode).toBe(0);
    const compiledData = cliJson(compiled, "compile-skill");
    expect(compiledData.command).toBe("compile-skill");
    expect(compiledData.success).toBe(true);
    const artifact = compiledData.artifact as Json;
    expect(artifact.version).toBe("2.0.0");
    expect(artifact.name).toBe("wave31-ops-runbook");
    expect(Number(artifact.counts.rules)).toBeGreaterThan(0);
    expect(String(artifact.markdown)).toContain("## Rules");
    expect(String(artifact.markdown)).toContain("---\nname: wave31-ops-runbook\n");

    // ---- pipe the --json envelope into --check ----
    const envelopePath = join(RUN_DIR, "compiled-skill.json");
    writeFileSync(envelopePath, compiled.stdout);
    const checked = await cli([
      "compile-skill",
      "--dir",
      cliDir,
      "--name",
      "wave31-ops-runbook",
      "--check",
      envelopePath,
      "--json",
    ]);
    expect(checked.exitCode).toBe(0);
    const checkedData = cliJson(checked, "compile-skill --check");
    expect(checkedData.command).toBe("compile-skill");
    const check = checkedData.check as Json;
    expect(check.fresh).toBe(true);
    expect(check.staleEvidenceIds).toEqual([]);
    expect(check.staleBeliefIds).toEqual([]);
  }, 90_000);
});
