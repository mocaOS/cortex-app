import { afterEach, describe, expect, test } from "bun:test";
import {
  CortexEngine,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  decisionContent,
  generateKeypair,
  type PrincipalKeypair,
  type RecallRequest,
  type RecallResponse,
} from "../src/index.ts";
import {
  applyRecallVisibilityView,
  buildRecallVisibilityView,
  type VisibilityBeliefLike,
  type VisibilityDerivationEdge,
  type VisibilityEvidenceLike,
} from "../src/source-filter.ts";
import {
  openDatabase,
  type DatabaseHandle,
  type SqlValue,
} from "../src/sqlite.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const T1 = T0 + DAY;
const T2 = T0 + 2 * DAY;
const T3 = T0 + 3 * DAY;
const HALF = T0 + DAY / 2;

const SCOPE_A = "scope:p109-18-a";
const SCOPE_B = "scope:p109-18-b";
const SCOPE_H = "scope:p109-18-h";
const QUERY = "workshop reservations marker";
const HIST_QUERY = "quartz historical policy marker";

interface FixtureEvidence extends VisibilityEvidenceLike {
  id: string;
  scopeId: string;
  content: string;
  sourceUri?: string;
  metadata: Record<string, unknown>;
  recordedAt: number;
  validAt?: number;
  invalidAt?: number;
}

interface FixtureBelief extends VisibilityBeliefLike {
  id: string;
  scopeId: string;
  content: string;
  claimKey: string;
  kind: "procedure" | "fact";
  metadata: Record<string, unknown>;
  recordedAt: number;
  validAt?: number;
  invalidAt?: number;
}

interface SqlSpy {
  wrapped: DatabaseHandle;
  log: string[];
}

function spyDatabase(db: DatabaseHandle): SqlSpy {
  const log: string[] = [];
  const wrapped: DatabaseHandle = {
    driver: db.driver,
    path: db.path,
    exec: (sql) => {
      log.push(`EXEC ${sql}`);
      db.exec(sql);
    },
    prepare: (sql) => {
      log.push(sql);
      const statement = db.prepare(sql);
      return {
        run: (...params: SqlValue[]) => statement.run(...params),
        get: <T = Record<string, unknown>>(...params: SqlValue[]): T | undefined =>
          statement.get<T>(...params),
        all: <T = Record<string, unknown>>(...params: SqlValue[]): T[] =>
          statement.all<T>(...params),
        finalize: () => statement.finalize(),
      };
    },
    transaction: <T>(fn: () => T): T => db.transaction(fn),
    close: () => db.close(),
  };
  return { wrapped, log };
}

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      // already closed
    }
  }
});

interface Core {
  engine: CortexEngine;
  clock: { value: number };
  sql: SqlSpy;
  human: PrincipalKeypair;
  approver: PrincipalKeypair;
  author: PrincipalKeypair;
}

function makeCore(): Core {
  const clock = { value: T0 };
  const raw = openDatabase(":memory:");
  const sql = spyDatabase(raw);
  const engine = new CortexEngine({ db: sql.wrapped, now: () => clock.value });
  engines.push(engine);
  const human = generateKeypair("human:p109-18", "human");
  const approver = generateKeypair("human:p109-18-approver", "human");
  const author = generateKeypair(
    "agent:p109-18-author",
    "agent",
    "model:p109-18",
    human.principalId,
  );
  for (const principal of [human, approver, author]) engine.registerPrincipal(principal);
  const policy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "p109-18-policy@1",
    effectiveFrom: 0,
    issuedAt: 0,
    settings: [
      {
        setting: "res",
        defaultSourceScopes: [SCOPE_A],
        registerSourceScopes: [SCOPE_A],
        decisionScopes: [SCOPE_A],
        decisionMakerPrincipalIds: [approver.principalId],
      },
    ],
  };
  engine.createScope(
    {
      id: SCOPE_A,
      name: SCOPE_A,
      kind: "private",
      resolutionPolicies: [policy],
      resolutionRegisters: [
        { settings: ["res"], revision: "p109-18-register@1", method: "register" },
      ],
    },
    human,
  );
  engine.createScope({ id: SCOPE_B, name: SCOPE_B, kind: "private" }, human);
  engine.createScope({ id: SCOPE_H, name: SCOPE_H, kind: "private" }, human);
  return { engine, clock, sql, human, approver, author };
}

const fixtureEvidence = new Map<string, FixtureEvidence>();
const fixtureBelief = new Map<string, FixtureBelief>();
const derivationEdges = new Map<string, VisibilityDerivationEdge[]>();

function rememberEvidence(row: FixtureEvidence): void {
  fixtureEvidence.set(row.id, row);
}

function rememberBelief(row: FixtureBelief, parents: readonly string[] = []): void {
  fixtureBelief.set(row.id, row);
  derivationEdges.set(
    row.id,
    parents.map((parentId) => ({
      parentType: "evidence",
      parentId,
      scopeId: row.scopeId,
    })),
  );
}

async function addEvidenceFixture(
  core: Core,
  input: {
    scopeId: string;
    evidenceId: string;
    content: string;
    sourceUri: string;
    validAt: number;
    recordedAt: number;
    metadata: Record<string, unknown>;
  },
): Promise<void> {
  core.clock.value = input.recordedAt;
  await core.engine.recordEvidence(
    {
      scopeId: input.scopeId,
      evidenceId: input.evidenceId,
      content: input.content,
      sourceUri: input.sourceUri,
      sourceClass: "handbook",
      validAt: input.validAt,
      recordedAt: input.recordedAt,
      retrievedAt: input.recordedAt,
      cryptoShred: false,
      metadata: input.metadata,
    },
    core.human,
  );
  rememberEvidence({
    id: input.evidenceId,
    scopeId: input.scopeId,
    content: input.content,
    sourceUri: input.sourceUri,
    validAt: input.validAt,
    recordedAt: input.recordedAt,
    metadata: input.metadata,
  });
}

async function addBeliefFixture(
  core: Core,
  input: {
    scopeId: string;
    beliefId: string;
    kind: "procedure" | "fact";
    claimKey: string;
    content: string;
    derivedFrom: string[];
    quotes: string[];
    validAt: number;
    invalidAt?: number;
    recordedAt: number;
    metadata: Record<string, unknown>;
    signer?: PrincipalKeypair;
    approve?: boolean;
  },
): Promise<void> {
  core.clock.value = input.recordedAt;
  const signer = input.signer ?? core.human;
  const belief = await core.engine.assertBelief(
    {
      scopeId: input.scopeId,
      beliefId: input.beliefId,
      kind: input.kind,
      claimKey: input.claimKey,
      content: input.content,
      derivedFrom: input.derivedFrom,
      quotes: input.quotes,
      validAt: input.validAt,
      ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
      recordedAt: input.recordedAt,
      metadata: input.metadata,
    },
    signer,
  );
  if (input.approve === true) {
    core.clock.value = input.recordedAt;
    core.engine.approveBelief(belief.id, belief.payloadHash, core.approver);
  }
  rememberBelief(
    {
      id: input.beliefId,
      scopeId: input.scopeId,
      content: input.content,
      claimKey: input.claimKey,
      kind: input.kind,
      validAt: input.validAt,
      ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
      recordedAt: input.recordedAt,
      metadata: input.metadata,
    },
    input.derivedFrom,
  );
}

async function seed(core: Core): Promise<void> {
  fixtureEvidence.clear();
  fixtureBelief.clear();
  derivationEdges.clear();

  const decisionMetadata = (labels: Record<string, string>, pageSlug: string) => ({
    subject: "*",
    setting: "res",
    role: "default",
    labels,
    pageSlug,
  });
  const procedureStatement = (prefix: string) => ({
    schema: DECISION_STATEMENT_SCHEMA,
    reference: `marker-${prefix}`,
    role: "default" as const,
    subject: "*",
    setting: "res",
    value: "2",
    unit: "hours",
    validAt: T0,
  });

  // ---- Scope A: paired recall + resolution corpus -------------------------
  const allowedContent = `Workshop reservations last at most 2 hours marker allowed.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_A,
    evidenceId: "ev-default-allowed",
    content: allowedContent,
    sourceUri: "cortex://p109/allowed",
    validAt: T0,
    recordedAt: T0,
    metadata: decisionMetadata({ team: "ops" }, "page-a"),
  });
  await addBeliefFixture(core, {
    scopeId: SCOPE_A,
    beliefId: "belief-default-allowed",
    kind: "procedure",
    claimKey: "*#res",
    content: decisionContent(procedureStatement("default-allowed")),
    derivedFrom: ["ev-default-allowed"],
    quotes: [allowedContent],
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-a" },
  });

  const exclLabelContent = `Workshop reservations finance note marker EXCLMARKER_LABEL.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_A,
    evidenceId: "ev-excl-label",
    content: exclLabelContent,
    sourceUri: "cortex://p109/excl-label",
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "finance" }, pageSlug: "page-a" },
  });
  await addBeliefFixture(core, {
    scopeId: SCOPE_A,
    beliefId: "belief-excl-label",
    kind: "fact",
    claimKey: "note.excl.label",
    content: exclLabelContent,
    derivedFrom: ["ev-excl-label"],
    quotes: [exclLabelContent],
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "finance" }, pageSlug: "page-a" },
  });

  const exclPageContent = `Workshop reservations page-b note marker EXCLMARKER_PAGE.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_A,
    evidenceId: "ev-excl-page",
    content: exclPageContent,
    sourceUri: "cortex://p109/excl-page",
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-b" },
  });
  await addBeliefFixture(core, {
    scopeId: SCOPE_A,
    beliefId: "belief-excl-page",
    kind: "fact",
    claimKey: "note.excl.page",
    content: exclPageContent,
    derivedFrom: ["ev-excl-page"],
    quotes: [exclPageContent],
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-b" },
  });

  const publicContent = `Workshop reservations mixed public note marker MIXEDPUBLICMARKER.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_A,
    evidenceId: "ev-mixed-public",
    content: publicContent,
    sourceUri: "cortex://p109/public/mixed.md",
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-a" },
  });
  const secretContent = `Workshop reservations mixed secret note marker MIXEDSECRETMARKER.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_A,
    evidenceId: "ev-mixed-secret",
    content: secretContent,
    sourceUri: "cortex://secret/p109/mixed.md",
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-a" },
  });
  const mixedContent = `Workshop reservations mixed claim marker MIXEDBELIEFMARKER.`;
  await addBeliefFixture(core, {
    scopeId: SCOPE_A,
    beliefId: "belief-mixed",
    kind: "fact",
    claimKey: "note.mixed",
    content: mixedContent,
    derivedFrom: ["ev-mixed-public", "ev-mixed-secret"],
    quotes: [publicContent, secretContent],
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-a" },
  });

  const grantOpsContent = `Project alpha approved for 4 hours marker grant ops.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_A,
    evidenceId: "ev-grant-ops",
    content: grantOpsContent,
    sourceUri: "cortex://p109/grant/ops",
    validAt: T0,
    recordedAt: T0,
    metadata: {
      subject: "project:alpha",
      setting: "res",
      role: "grant",
      labels: { team: "ops" },
      pageSlug: "page-a",
    },
  });
  await addBeliefFixture(core, {
    scopeId: SCOPE_A,
    beliefId: "belief-grant-ops",
    kind: "fact",
    claimKey: "project:alpha#res",
    content: decisionContent({
      schema: DECISION_STATEMENT_SCHEMA,
      reference: "marker-grant-ops",
      role: "grant",
      subject: "project:alpha",
      setting: "res",
      value: "4",
      unit: "hours",
      validAt: T0,
    }),
    derivedFrom: ["ev-grant-ops"],
    quotes: [grantOpsContent],
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-a" },
    signer: core.author,
    approve: true,
  });

  const grantFinContent = `Project alpha approved for 5 hours marker EXCLMARKER_GRANT.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_A,
    evidenceId: "ev-grant-fin",
    content: grantFinContent,
    sourceUri: "cortex://p109/grant/fin",
    validAt: T0,
    recordedAt: T0,
    metadata: {
      subject: "project:alpha",
      setting: "res",
      role: "grant",
      labels: { team: "finance" },
      pageSlug: "page-b",
    },
  });
  await addBeliefFixture(core, {
    scopeId: SCOPE_A,
    beliefId: "belief-grant-fin",
    kind: "fact",
    claimKey: "project:alpha#res",
    content: decisionContent({
      schema: DECISION_STATEMENT_SCHEMA,
      reference: "marker-grant-fin",
      role: "grant",
      subject: "project:alpha",
      setting: "res",
      value: "5",
      unit: "hours",
      validAt: T0,
    }),
    derivedFrom: ["ev-grant-fin"],
    quotes: [grantFinContent],
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "finance" }, pageSlug: "page-b" },
    signer: core.author,
    approve: true,
  });

  // ---- Scope B: multi-scope corpus ----------------------------------------
  const bAllowedContent = `Workshop reservations scope B allowed marker BALLOWEDMARKER.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_B,
    evidenceId: "ev-b-allowed",
    content: bAllowedContent,
    sourceUri: "cortex://p109/b-allowed",
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-a" },
  });
  await addBeliefFixture(core, {
    scopeId: SCOPE_B,
    beliefId: "belief-b-allowed",
    kind: "fact",
    claimKey: "note.b.allowed",
    content: bAllowedContent,
    derivedFrom: ["ev-b-allowed"],
    quotes: [bAllowedContent],
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-a" },
  });
  const bHiddenContent = `Workshop reservations scope B hidden marker BHIDDENMARKER.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_B,
    evidenceId: "ev-b-hidden",
    content: bHiddenContent,
    sourceUri: "cortex://secret/p109/b-hidden",
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "finance" }, pageSlug: "page-b" },
  });
  await addBeliefFixture(core, {
    scopeId: SCOPE_B,
    beliefId: "belief-b-hidden",
    kind: "fact",
    claimKey: "note.b.hidden",
    content: bHiddenContent,
    derivedFrom: ["ev-b-hidden"],
    quotes: [bHiddenContent],
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "finance" }, pageSlug: "page-b" },
  });

  // ---- Scope H: historical bi-temporal corpus -----------------------------
  const hMetadata = { labels: { team: "ops" }, pageSlug: "page-h" };
  const earlyContent = `Quartz historical policy marker early window.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_H,
    evidenceId: "ev-hist-early",
    content: earlyContent,
    sourceUri: "cortex://p109/hist/early",
    validAt: T0,
    recordedAt: T0,
    metadata: hMetadata,
  });
  await addBeliefFixture(core, {
    scopeId: SCOPE_H,
    beliefId: "belief-hist-early",
    kind: "fact",
    claimKey: "hist.early",
    content: earlyContent,
    derivedFrom: ["ev-hist-early"],
    quotes: [earlyContent],
    validAt: T0,
    recordedAt: T0,
    metadata: hMetadata,
  });
  const parentContent = `Quartz historical policy marker invalid belief source.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_H,
    evidenceId: "ev-hist-parent",
    content: parentContent,
    sourceUri: "cortex://p109/hist/parent",
    validAt: T0,
    recordedAt: T0,
    metadata: hMetadata,
  });
  await addBeliefFixture(core, {
    scopeId: SCOPE_H,
    beliefId: "belief-hist-invalid",
    kind: "fact",
    claimKey: "hist.invalid",
    content: `Quartz historical policy marker invalid belief window.`,
    derivedFrom: ["ev-hist-parent"],
    quotes: [parentContent],
    validAt: T0,
    invalidAt: T1,
    recordedAt: T0,
    metadata: hMetadata,
  });
  const futureValidContent = `Quartz historical policy marker future valid window.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_H,
    evidenceId: "ev-hist-future-valid",
    content: futureValidContent,
    sourceUri: "cortex://p109/hist/future-valid",
    validAt: T2,
    recordedAt: T0,
    metadata: hMetadata,
  });
  const lateRecordedContent = `Quartz historical policy marker late recorded window.`;
  await addEvidenceFixture(core, {
    scopeId: SCOPE_H,
    evidenceId: "ev-hist-late-recorded",
    content: lateRecordedContent,
    sourceUri: "cortex://p109/hist/late-recorded",
    validAt: T0,
    recordedAt: T2,
    metadata: hMetadata,
  });

  core.clock.value = T3;
}

interface SeamOracle {
  evidenceIds: string[];
  beliefIds: string[];
  itemIds: string[];
  evidenceById: Map<string, FixtureEvidence>;
  beliefById: Map<string, FixtureBelief>;
}

function seamOracle(request: RecallRequest, scopes: readonly string[], now: number): SeamOracle {
  const evidenceById = new Map<string, FixtureEvidence>();
  const beliefById = new Map<string, FixtureBelief>();
  for (const scopeId of scopes) {
    const evMap = new Map(
      [...fixtureEvidence.values()]
        .filter((row) => row.scopeId === scopeId)
        .map((row) => [row.id, row] as const),
    );
    const belMap = new Map(
      [...fixtureBelief.values()]
        .filter((row) => row.scopeId === scopeId)
        .map((row) => [row.id, row] as const),
    );
    const view = buildRecallVisibilityView(request, now);
    const applied = applyRecallVisibilityView(
      scopeId,
      evMap,
      belMap,
      view,
      (beliefId) => derivationEdges.get(beliefId) ?? [],
    );
    for (const [id, row] of applied.evidenceVisible) evidenceById.set(id, row);
    for (const [id, row] of applied.beliefsVisible) beliefById.set(id, row);
  }
  const evidenceIds = [...evidenceById.keys()].sort();
  const beliefIds = [...beliefById.keys()].sort();
  return {
    evidenceIds,
    beliefIds,
    itemIds: [...evidenceIds, ...beliefIds].sort(),
    evidenceById,
    beliefById,
  };
}

function sortedIds(response: RecallResponse): string[] {
  return (response.items ?? []).map((item) => item.id).sort();
}

function stripAdvisoryAlternatives(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripAdvisoryAlternatives);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "contestedAlternatives") continue;
      out[key] = stripAdvisoryAlternatives(entry);
    }
    return out;
  }
  return value;
}

function expectNoLeak(
  response: RecallResponse,
  forbiddenIds: readonly string[],
  forbiddenMarkers: readonly string[],
): void {
  const serialized = JSON.stringify(stripAdvisoryAlternatives(response));
  for (const id of forbiddenIds) {
    expect(serialized).not.toContain(id);
    expect(sortedIds(response)).not.toContain(id);
  }
  for (const marker of forbiddenMarkers) expect(serialized).not.toContain(marker);
  const candidateIds = response.resolutionCandidateIds ?? [];
  for (const id of forbiddenIds) expect(candidateIds).not.toContain(id);
}

function expectProofs(
  response: RecallResponse,
  oracle: SeamOracle,
): void {
  for (const item of response.items ?? []) {
    if (item.type === "evidence") {
      expect(oracle.evidenceById.has(item.id)).toBe(true);
      const fixture = oracle.evidenceById.get(item.id);
      expect(fixture).toBeDefined();
      if (fixture?.sourceUri !== undefined) expect(item.sourceUri).toBe(fixture.sourceUri);
    } else {
      expect(oracle.beliefById.has(item.id)).toBe(true);
      for (const citation of item.citations ?? []) {
        if (citation.evidenceId !== undefined) {
          expect(oracle.evidenceById.has(citation.evidenceId)).toBe(true);
          const fixture = oracle.evidenceById.get(citation.evidenceId);
          if (fixture && typeof citation.quote === "string" && citation.quote.length > 0) {
            expect(fixture.content).toContain(citation.quote.trim());
          }
        }
      }
    }
  }
  const refs = [
    ...(response.resolution?.basis ?? []),
    ...(response.resolution?.alternatives ?? []),
  ];
  for (const ref of refs) {
    expect(oracle.evidenceById.has(ref.evidenceId)).toBe(true);
    const fixture = oracle.evidenceById.get(ref.evidenceId);
    expect(fixture).toBeDefined();
    if (fixture && ref.quote.length > 0) {
      expect(fixture.content).toContain(ref.quote.trim());
    }
  }
  for (const candidateId of response.resolutionCandidateIds ?? []) {
    expect(oracle.evidenceById.has(candidateId)).toBe(true);
  }
}

function normalizedSqlTemplates(statements: readonly string[]): string[] {
  return statements.map((sql) => sql.replace(/\s+/gu, " ").trim());
}

describe("Wave 109 Lane 2 — extracted visibility seam positive control", () => {
  test("paired recall, multi-scope, resolution and historical requests match pure seam eligibility, proofs and denial reasons with zero extra SQL", async () => {
    const core = makeCore();
    await seed(core);
    const now = T3;

    // Requests are derived before tracing so engine warmup cannot be mistaken
    // for visibility work.
    const pairedRelaxed = {
      scopeId: SCOPE_A,
      query: QUERY,
      k: 30,
      maxTokens: 40_000,
    } satisfies RecallRequest;
    const pairedRestricted = {
      scopeId: SCOPE_A,
      query: QUERY,
      k: 30,
      maxTokens: 40_000,
      labels: { all: { team: "ops" } },
      pageSlug: "page-a",
    } satisfies RecallRequest;
    const sourceFilterRequest = {
      scopeId: SCOPE_A,
      query: QUERY,
      k: 30,
      maxTokens: 40_000,
      sourceFilter: { include: [], exclude: ["cortex://secret"] },
    } satisfies RecallRequest;
    const multiRelaxed = {
      scopeIds: [SCOPE_A, SCOPE_B],
      query: QUERY,
      k: 30,
      maxTokens: 40_000,
    } satisfies RecallRequest;
    const multiRestricted = {
      scopeIds: [SCOPE_A, SCOPE_B],
      query: QUERY,
      k: 30,
      maxTokens: 40_000,
      labels: { all: { team: "ops" } },
      pageSlug: "page-a",
    } satisfies RecallRequest;
    const resolutionRelaxed = {
      scopeId: SCOPE_A,
      query: QUERY,
      k: 30,
      maxTokens: 40_000,
      resolution: { subject: "project:alpha", setting: "res" },
    } satisfies RecallRequest;
    const resolutionRestricted = {
      scopeId: SCOPE_A,
      query: QUERY,
      k: 30,
      maxTokens: 40_000,
      labels: { all: { team: "ops" } },
      pageSlug: "page-a",
      resolution: { subject: "project:alpha", setting: "res" },
    } satisfies RecallRequest;
    const resolutionDefault = {
      scopeId: SCOPE_A,
      query: QUERY,
      k: 30,
      maxTokens: 40_000,
      labels: { all: { team: "ops" } },
      pageSlug: "page-a",
      resolution: { subject: "*", setting: "res" },
    } satisfies RecallRequest;
    const resolutionMissing = {
      scopeId: SCOPE_A,
      query: QUERY,
      k: 30,
      maxTokens: 40_000,
      pageSlug: "page-missing",
      resolution: { subject: "*", setting: "res" },
    } satisfies RecallRequest;
    const historicalAtT1 = {
      scopeId: SCOPE_H,
      query: HIST_QUERY,
      k: 30,
      maxTokens: 40_000,
      labels: { all: { team: "ops" } },
      pageSlug: "page-h",
      asOfValid: T1,
      asOfRecorded: T1,
    } satisfies RecallRequest;
    const historicalAtHalf = {
      scopeId: SCOPE_H,
      query: HIST_QUERY,
      k: 30,
      maxTokens: 40_000,
      labels: { all: { team: "ops" } },
      pageSlug: "page-h",
      asOfValid: HALF,
      asOfRecorded: HALF,
    } satisfies RecallRequest;
    const historicalAtT2 = {
      scopeId: SCOPE_H,
      query: HIST_QUERY,
      k: 30,
      maxTokens: 40_000,
      labels: { all: { team: "ops" } },
      pageSlug: "page-h",
      asOfValid: T2,
      asOfRecorded: T2,
    } satisfies RecallRequest;
    const historicalRelaxedAtT1 = {
      scopeId: SCOPE_H,
      query: HIST_QUERY,
      k: 30,
      maxTokens: 40_000,
      asOfValid: T1,
      asOfRecorded: T1,
    } satisfies RecallRequest;

    const requestMatrix: ReadonlyArray<readonly [string, RecallRequest]> = [
      ["pairedRelaxed", pairedRelaxed],
      ["pairedRestricted", pairedRestricted],
      ["sourceFilter", sourceFilterRequest],
      ["multiRelaxed", multiRelaxed],
      ["multiRestricted", multiRestricted],
      ["resolutionRelaxed", resolutionRelaxed],
      ["resolutionRestricted", resolutionRestricted],
      ["resolutionDefault", resolutionDefault],
      ["resolutionMissing", resolutionMissing],
      ["historicalAtT1", historicalAtT1],
      ["historicalAtHalf", historicalAtHalf],
      ["historicalAtT2", historicalAtT2],
      ["historicalRelaxedAtT1", historicalRelaxedAtT1],
    ];

    // The visibility seam itself is pure and executes zero SQL statements for
    // every paired request projection.
    const oracles = new Map<string, SeamOracle>();
    core.sql.log.length = 0;
    for (const [name, request] of requestMatrix) {
      const scopes = request.scopeIds !== undefined ? [SCOPE_A, SCOPE_B] : [request.scopeId as string];
      oracles.set(name, seamOracle(request, scopes, now));
    }
    expect(core.sql.log).toEqual([]);

    const oracleOf = (name: string): SeamOracle => {
      const oracle = oracles.get(name);
      if (oracle === undefined) throw new Error(`missing oracle ${name}`);
      return oracle;
    };

    // Direct seam checks: restrictions narrow exactly the expected rows, while
    // the paired relaxed view retains the excluded rows.
    expect(oracleOf("pairedRestricted").evidenceIds).toEqual([
      "ev-default-allowed",
      "ev-grant-ops",
      "ev-mixed-public",
      "ev-mixed-secret",
    ]);
    expect(oracleOf("pairedRestricted").beliefIds).toEqual([
      "belief-default-allowed",
      "belief-grant-ops",
      "belief-mixed",
    ]);
    expect(oracleOf("pairedRelaxed").evidenceIds).toContain("ev-excl-label");
    expect(oracleOf("pairedRelaxed").evidenceIds).toContain("ev-grant-fin");
    expect(oracleOf("sourceFilter").evidenceIds).not.toContain("ev-mixed-secret");
    expect(oracleOf("sourceFilter").beliefIds).not.toContain("belief-mixed");
    expect(oracleOf("resolutionMissing").itemIds).toEqual([]);
    expect(oracleOf("historicalAtT1").evidenceIds).toEqual([
      "ev-hist-early",
      "ev-hist-parent",
    ]);
    expect(oracleOf("historicalAtT1").beliefIds).toEqual(["belief-hist-early"]);
    expect(oracleOf("historicalAtHalf").beliefIds).toEqual([
      "belief-hist-early",
      "belief-hist-invalid",
    ]);
    expect(oracleOf("historicalAtT2").evidenceIds).toEqual([
      "ev-hist-early",
      "ev-hist-future-valid",
      "ev-hist-late-recorded",
      "ev-hist-parent",
    ]);
    expect(oracleOf("historicalAtT2").beliefIds).toEqual(["belief-hist-early"]);

    // Synthetic seam boundary proof: expired rows are excluded live, admitted
    // before expiry, and excluded again at the inclusive expiry boundary.
    const synthetic = new Map<string, VisibilityEvidenceLike>([
      [
        "expired-proof",
        {
          id: "expired-proof",
          scopeId: "scope:seam",
          recordedAt: T0,
          validAt: T0,
          expiredAt: T1,
          metadata: {},
        },
      ],
    ]);
    core.sql.log.length = 0;
    const liveView = buildRecallVisibilityView({ scopeId: "scope:seam", query: "x", k: 1 }, now);
    expect(
      applyRecallVisibilityView("scope:seam", synthetic, new Map(), liveView).evidenceVisible.size,
    ).toBe(0);
    const beforeExpiry = buildRecallVisibilityView(
      { scopeId: "scope:seam", query: "x", k: 1, asOfRecorded: HALF, asOfValid: HALF },
      now,
    );
    expect(
      applyRecallVisibilityView("scope:seam", synthetic, new Map(), beforeExpiry).evidenceVisible.size,
    ).toBe(1);
    const atExpiry = buildRecallVisibilityView(
      { scopeId: "scope:seam", query: "x", k: 1, asOfRecorded: T1, asOfValid: T1 },
      now,
    );
    expect(
      applyRecallVisibilityView("scope:seam", synthetic, new Map(), atExpiry).evidenceVisible.size,
    ).toBe(0);
    expect(core.sql.log).toEqual([]);

    // Warm every request twice, then trace one run per request through the real
    // engine so visibility selection is measured without cold-start noise.
    for (const [, request] of requestMatrix) {
      await core.engine.recall(request);
      await core.engine.recall(request);
    }
    const responses = new Map<string, RecallResponse>();
    const traces = new Map<string, string[]>();
    for (const [name, request] of requestMatrix) {
      core.sql.log.length = 0;
      const response = await core.engine.recall(request);
      traces.set(name, normalizedSqlTemplates(core.sql.log));
      responses.set(name, response);
    }
    const responseOf = (name: string): RecallResponse => {
      const response = responses.get(name);
      if (response === undefined) throw new Error(`missing response ${name}`);
      return response;
    };
    const traceOf = (name: string): string[] => {
      const trace = traces.get(name);
      if (trace === undefined) throw new Error(`missing trace ${name}`);
      return trace;
    };

    // Paired single-scope recall: both sides agree with the seam, and the
    // restricted side never leaks eligible-ineligible IDs or markers.
    const relaxedRecall = responseOf("pairedRelaxed");
    const restrictedRecall = responseOf("pairedRestricted");
    expect(sortedIds(relaxedRecall)).toEqual(oracleOf("pairedRelaxed").itemIds);
    expect(sortedIds(restrictedRecall)).toEqual(oracleOf("pairedRestricted").itemIds);
    expectProofs(relaxedRecall, oracleOf("pairedRelaxed"));
    expectProofs(restrictedRecall, oracleOf("pairedRestricted"));
    expectNoLeak(
      restrictedRecall,
      ["ev-excl-label", "belief-excl-label", "ev-excl-page", "belief-excl-page", "ev-grant-fin", "belief-grant-fin"],
      ["EXCLMARKER_LABEL", "EXCLMARKER_PAGE", "EXCLMARKER_GRANT"],
    );
    expect(traceOf("pairedRestricted").length).toBeLessThanOrEqual(
      traceOf("pairedRelaxed").length,
    );
    const relaxedTemplates = new Set(traceOf("pairedRelaxed"));
    for (const sql of traceOf("pairedRestricted")) expect(relaxedTemplates.has(sql)).toBe(true);

    // Source exclude-only filter taints the mixed belief through its excluded
    // parent and drops the excluded evidence.
    const sourceFilterRecall = responseOf("sourceFilter");
    expect(sortedIds(sourceFilterRecall)).toEqual(oracleOf("sourceFilter").itemIds);
    expectProofs(sourceFilterRecall, oracleOf("sourceFilter"));
    expectNoLeak(
      sourceFilterRecall,
      ["ev-mixed-secret", "belief-mixed"],
      ["MIXEDSECRETMARKER", "MIXEDBELIEFMARKER", "cortex://secret"],
    );

    // Multi-scope recall: union of per-scope seam eligibility, same proofs and
    // reasons, no cross-scope or excluded leak.
    const multiRelaxedResp = responseOf("multiRelaxed");
    const multiRestrictedResp = responseOf("multiRestricted");
    expect(sortedIds(multiRelaxedResp)).toEqual(oracleOf("multiRelaxed").itemIds);
    expect(sortedIds(multiRestrictedResp)).toEqual(oracleOf("multiRestricted").itemIds);
    expectProofs(multiRelaxedResp, oracleOf("multiRelaxed"));
    expectProofs(multiRestrictedResp, oracleOf("multiRestricted"));
    expect(new Set(multiRestrictedResp.scopesQueried ?? [])).toEqual(new Set([SCOPE_A, SCOPE_B]));
    for (const item of multiRestrictedResp.items) {
      expect([SCOPE_A, SCOPE_B]).toContain(item.scopeId);
    }
    const facetTotal = (multiRestrictedResp.scopeFacets ?? []).reduce(
      (sum, facet) => sum + facet.count,
      0,
    );
    expect(facetTotal).toBe(multiRestrictedResp.items.length);
    expectNoLeak(
      multiRestrictedResp,
      [
        "ev-excl-label",
        "belief-excl-label",
        "ev-excl-page",
        "belief-excl-page",
        "ev-grant-fin",
        "belief-grant-fin",
        "ev-b-hidden",
        "belief-b-hidden",
      ],
      ["EXCLMARKER_LABEL", "EXCLMARKER_PAGE", "EXCLMARKER_GRANT", "BHIDDENMARKER"],
    );
    expect(traceOf("multiRestricted").length).toBeLessThanOrEqual(
      traceOf("multiRelaxed").length,
    );

    // Resolution: paired relaxed contest -> restricted authorized grant, with
    // every basis/alternative/candidate drawn from the seam-eligible set.
    const resolutionRelaxedResp = responseOf("resolutionRelaxed");
    const resolutionRestrictedResp = responseOf("resolutionRestricted");
    expect(resolutionRelaxedResp.resolution?.state).toBe("contested");
    expect(resolutionRelaxedResp.resolution?.reason).toBe("conflict");
    expectProofs(resolutionRelaxedResp, oracleOf("resolutionRelaxed"));
    const relaxedResolutionRefIds = [
      ...(resolutionRelaxedResp.resolution?.basis ?? []),
      ...(resolutionRelaxedResp.resolution?.alternatives ?? []),
    ].map((ref) => ref.evidenceId);
    expect(relaxedResolutionRefIds).toContain("ev-grant-fin");
    expect(relaxedResolutionRefIds.every((id) => oracleOf("resolutionRelaxed").evidenceIds.includes(id))).toBe(true);

    expect(resolutionRestrictedResp.resolution?.state).toBe("supported");
    expect(resolutionRestrictedResp.resolution?.reason).toBe("authorized_grant");
    expect(resolutionRestrictedResp.resolution?.conclusion).toMatchObject({
      value: "4",
      unit: "hours",
    });
    expect(resolutionRestrictedResp.resolution?.alternatives).toEqual([]);
    expect(
      (resolutionRestrictedResp.resolution?.basis ?? []).map((ref) => ref.evidenceId),
    ).toContain("ev-grant-ops");
    expectProofs(resolutionRestrictedResp, oracleOf("resolutionRestricted"));
    for (const item of resolutionRestrictedResp.items) {
      expect(oracleOf("resolutionRestricted").evidenceIds).toContain(item.id);
    }
    expectNoLeak(
      resolutionRestrictedResp,
      ["ev-grant-fin", "belief-grant-fin", "ev-excl-label", "belief-excl-label", "ev-excl-page", "belief-excl-page"],
      ["EXCLMARKER_GRANT", "EXCLMARKER_LABEL", "EXCLMARKER_PAGE"],
    );
    expect(traceOf("resolutionRestricted").length).toBeLessThanOrEqual(
      traceOf("resolutionRelaxed").length,
    );

    const defaultResolutionResp = responseOf("resolutionDefault");
    expect(defaultResolutionResp.resolution?.state).toBe("supported");
    expect(defaultResolutionResp.resolution?.reason).toBe("applicable_default");
    expect(defaultResolutionResp.resolution?.conclusion).toMatchObject({
      value: "2",
      unit: "hours",
    });
    expect(
      (defaultResolutionResp.resolution?.basis ?? []).map((ref) => ref.evidenceId),
    ).toContain("ev-default-allowed");
    expectProofs(defaultResolutionResp, oracleOf("resolutionDefault"));
    expectNoLeak(
      defaultResolutionResp,
      ["ev-grant-fin", "belief-grant-fin"],
      ["EXCLMARKER_GRANT"],
    );

    const missingResolutionResp = responseOf("resolutionMissing");
    expect(missingResolutionResp.status).toBe("nothing_known");
    expect(missingResolutionResp.resolution?.state).toBe("unknown");
    expect(missingResolutionResp.resolution?.reason).toBe("missing_support");
    expect(missingResolutionResp.resolution?.basis).toEqual([]);
    expect(missingResolutionResp.resolution?.alternatives).toEqual([]);
    expect(missingResolutionResp.items).toEqual([]);
    expect(missingResolutionResp.resolutionCandidateIds ?? []).toEqual([]);
    expectNoLeak(
      missingResolutionResp,
      ["ev-default-allowed", "belief-default-allowed", "ev-grant-ops", "belief-grant-ops"],
      ["MARKER"],
    );

    // Historical bi-temporal requests: valid/recorded windows and inclusive
    // boundaries match the seam exactly, with proofs from the historical slice.
    for (const [name, forbiddenIds, forbiddenMarkers] of [
      [
        "historicalAtT1",
        ["ev-hist-future-valid", "ev-hist-late-recorded", "belief-hist-invalid"],
        ["future valid window", "late recorded window", "invalid belief window"],
      ],
      [
        "historicalAtHalf",
        ["ev-hist-future-valid", "ev-hist-late-recorded"],
        ["future valid window", "late recorded window"],
      ],
      [
        "historicalAtT2",
        ["belief-hist-invalid"],
        ["invalid belief window"],
      ],
    ] as const) {
      const historicalResp = responseOf(name);
      expect(sortedIds(historicalResp)).toEqual(oracleOf(name).itemIds);
      expectProofs(historicalResp, oracleOf(name));
      expectNoLeak(historicalResp, forbiddenIds, forbiddenMarkers);
    }
    expect(traceOf("historicalAtT1").length).toBeLessThanOrEqual(
      traceOf("historicalRelaxedAtT1").length,
    );
    const histRelaxedTemplates = new Set(traceOf("historicalRelaxedAtT1"));
    for (const sql of traceOf("historicalAtT1")) expect(histRelaxedTemplates.has(sql)).toBe(true);
  });
});
