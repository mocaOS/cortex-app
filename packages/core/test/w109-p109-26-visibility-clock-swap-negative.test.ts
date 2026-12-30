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
  type RecallVisibilityView,
  type VisibilityBeliefLike,
  type VisibilityEvidenceLike,
} from "../src/source-filter.ts";

const T0 = Date.UTC(2026, 0, 1);
const T1 = T0 + 86_400_000;
const T2 = T0 + 2 * 86_400_000;
const T3 = T0 + 3 * 86_400_000;
const T4 = T0 + 4 * 86_400_000;
const SCOPE = "scope:p109-26";

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      /* already closed */
    }
  }
});

type SeamEvidence = VisibilityEvidenceLike & { id: string };
type SeamBelief = VisibilityBeliefLike & { id: string };

interface SeamFixture {
  evidence: SeamEvidence[];
  beliefs: SeamBelief[];
}

interface VisibleIds {
  evidenceIds: string[];
  beliefIds: string[];
}

function oracleEvidenceVisible(record: SeamEvidence, request: RecallRequest): boolean {
  const asOfValid = request.asOfValid;
  const asOfRecorded = request.asOfRecorded;
  if (asOfValid === undefined && asOfRecorded === undefined) {
    return record.expiredAt === undefined || record.expiredAt === null;
  }
  if (asOfRecorded !== undefined) {
    if (record.recordedAt !== undefined && record.recordedAt > asOfRecorded) return false;
    if (
      record.expiredAt !== undefined &&
      record.expiredAt !== null &&
      record.expiredAt <= asOfRecorded
    ) {
      return false;
    }
  }
  if (asOfValid !== undefined) {
    if (record.validAt !== undefined && record.validAt > asOfValid) return false;
    if (
      record.validAt === undefined &&
      asOfRecorded === undefined &&
      record.recordedAt !== undefined &&
      record.recordedAt > asOfValid
    ) {
      return false;
    }
  }
  return true;
}

function oracleBeliefVisible(record: SeamBelief, request: RecallRequest): boolean {
  const asOfValid = request.asOfValid;
  const asOfRecorded = request.asOfRecorded;
  if (asOfValid === undefined && asOfRecorded === undefined) {
    return record.expiredAt === undefined || record.expiredAt === null;
  }
  if (asOfRecorded !== undefined) {
    if (record.recordedAt !== undefined && record.recordedAt > asOfRecorded) return false;
    if (
      record.expiredAt !== undefined &&
      record.expiredAt !== null &&
      record.expiredAt <= asOfRecorded
    ) {
      return false;
    }
  }
  if (asOfValid !== undefined) {
    if (record.validAt !== undefined && record.validAt > asOfValid) return false;
    if (record.invalidAt !== undefined && record.invalidAt <= asOfValid) return false;
    if (
      record.validAt === undefined &&
      asOfRecorded === undefined &&
      record.recordedAt !== undefined &&
      record.recordedAt > asOfValid
    ) {
      return false;
    }
  }
  return true;
}

function oracleIds(fixture: SeamFixture, request: RecallRequest): VisibleIds {
  return {
    evidenceIds: fixture.evidence
      .filter((record) => oracleEvidenceVisible(record, request))
      .map((record) => record.id)
      .sort(),
    beliefIds: fixture.beliefs
      .filter((record) => oracleBeliefVisible(record, request))
      .map((record) => record.id)
      .sort(),
  };
}

function swapVisibilityClocks(view: RecallVisibilityView): RecallVisibilityView {
  const { asOfValid, asOfRecorded, ...rest } = view;
  return {
    ...rest,
    ...(asOfRecorded !== undefined ? { asOfValid: asOfRecorded } : {}),
    ...(asOfValid !== undefined ? { asOfRecorded: asOfValid } : {}),
  };
}

function evaluateSeam(
  fixture: SeamFixture,
  request: RecallRequest,
  twin: boolean,
): VisibleIds {
  const view = buildRecallVisibilityView(request, T4);
  const effectiveView = twin ? swapVisibilityClocks(view) : view;
  const evidenceMap = new Map(fixture.evidence.map((record) => [record.id, record]));
  const beliefMap = new Map(fixture.beliefs.map((record) => [record.id, record]));
  const applied = applyRecallVisibilityView(SCOPE, evidenceMap, beliefMap, effectiveView);
  return {
    evidenceIds: [...applied.evidenceVisible.keys()].sort(),
    beliefIds: [...applied.beliefsVisible.keys()].sort(),
  };
}

const RECALL_FIXTURE: SeamFixture = {
  evidence: [
    { id: "ev-recall-baseline", scopeId: SCOPE, recordedAt: T0, validAt: T0 },
    { id: "ev-recall-old-valid-late-recorded", scopeId: SCOPE, recordedAt: T3, validAt: T0 },
    { id: "ev-recall-future-valid-early-recorded", scopeId: SCOPE, recordedAt: T0, validAt: T3 },
    { id: "ev-recall-expired-between", scopeId: SCOPE, recordedAt: T0, validAt: T0, expiredAt: T2 },
  ],
  beliefs: [
    { id: "bel-recall-baseline", scopeId: SCOPE, recordedAt: T0, validAt: T0 },
    { id: "bel-recall-old-valid-late-recorded", scopeId: SCOPE, recordedAt: T3, validAt: T0 },
    { id: "bel-recall-future-valid-early-recorded", scopeId: SCOPE, recordedAt: T0, validAt: T3 },
    { id: "bel-recall-invalid-between", scopeId: SCOPE, recordedAt: T0, validAt: T0, invalidAt: T2 },
    { id: "bel-recall-expired-between", scopeId: SCOPE, recordedAt: T0, validAt: T0, expiredAt: T2 },
  ],
};

const RESOLUTION_FIXTURE: SeamFixture = {
  evidence: [
    { id: "ev-res-default", scopeId: SCOPE, recordedAt: T0, validAt: T0 },
    { id: "ev-res-grant", scopeId: SCOPE, recordedAt: T0, validAt: T3 },
  ],
  beliefs: [
    { id: "bel-res-default", scopeId: SCOPE, recordedAt: T0, validAt: T0 },
    { id: "bel-res-grant", scopeId: SCOPE, recordedAt: T0, validAt: T3 },
  ],
};

const HISTORICAL_FIXTURE: SeamFixture = {
  evidence: [
    { id: "ev-hist-old", scopeId: SCOPE, recordedAt: T0, validAt: T2 },
    { id: "ev-hist-new", scopeId: SCOPE, recordedAt: T3, validAt: T3 },
  ],
  beliefs: [
    {
      id: "bel-hist-old",
      scopeId: SCOPE,
      recordedAt: T0,
      validAt: T2,
      invalidAt: T3,
      expiredAt: T3,
    },
    { id: "bel-hist-new", scopeId: SCOPE, recordedAt: T3, validAt: T3 },
  ],
};

type Surface = "recall" | "resolution" | "historical";

interface ParityCase {
  id: string;
  surface: Surface;
  fixture: SeamFixture;
  request: RecallRequest;
  expected: VisibleIds;
  twinMustDiverge: boolean;
}

function recallRequest(
  fields: Partial<RecallRequest> & Pick<RecallRequest, "asOfValid" | "asOfRecorded">,
): RecallRequest {
  return { scopeId: SCOPE, query: "workshop reservations visibility clock", ...fields };
}

const PARITY_CORPUS: ParityCase[] = [
  {
    id: "recall-both-axes-swapped",
    surface: "recall",
    fixture: RECALL_FIXTURE,
    request: recallRequest({ asOfValid: T1, asOfRecorded: T4 }),
    expected: {
      evidenceIds: ["ev-recall-baseline", "ev-recall-old-valid-late-recorded"],
      beliefIds: [
        "bel-recall-baseline",
        "bel-recall-invalid-between",
        "bel-recall-old-valid-late-recorded",
      ],
    },
    twinMustDiverge: true,
  },
  {
    id: "recall-single-valid-axis-swapped",
    surface: "recall",
    fixture: RECALL_FIXTURE,
    request: { scopeId: SCOPE, query: "workshop reservations visibility clock", asOfValid: T1 },
    expected: {
      evidenceIds: [
        "ev-recall-baseline",
        "ev-recall-expired-between",
        "ev-recall-old-valid-late-recorded",
      ],
      beliefIds: [
        "bel-recall-baseline",
        "bel-recall-expired-between",
        "bel-recall-invalid-between",
        "bel-recall-old-valid-late-recorded",
      ],
    },
    twinMustDiverge: true,
  },
  {
    id: "resolution-both-axes-swapped",
    surface: "resolution",
    fixture: RESOLUTION_FIXTURE,
    request: {
      scopeId: SCOPE,
      query: "how long can project alpha reserve workshop",
      asOfValid: T1,
      asOfRecorded: T4,
      resolution: { subject: "project:alpha", setting: "res" },
    },
    expected: {
      evidenceIds: ["ev-res-default"],
      beliefIds: ["bel-res-default"],
    },
    twinMustDiverge: true,
  },
  {
    id: "historical-both-axes-swapped",
    surface: "historical",
    fixture: HISTORICAL_FIXTURE,
    request: {
      scopeId: SCOPE,
      query: "vendor sla policy historical",
      asOfValid: T1,
      asOfRecorded: T2,
      includeHistory: true,
    },
    expected: { evidenceIds: [], beliefIds: [] },
    twinMustDiverge: true,
  },

  {
    id: "control-recall-equal-clocks",
    surface: "recall",
    fixture: RECALL_FIXTURE,
    request: recallRequest({ asOfValid: T4, asOfRecorded: T4 }),
    expected: {
      evidenceIds: [
        "ev-recall-baseline",
        "ev-recall-future-valid-early-recorded",
        "ev-recall-old-valid-late-recorded",
      ],
      beliefIds: [
        "bel-recall-baseline",
        "bel-recall-future-valid-early-recorded",
        "bel-recall-old-valid-late-recorded",
      ],
    },
    twinMustDiverge: false,
  },
  {
    id: "control-resolution-equal-clocks",
    surface: "resolution",
    fixture: RESOLUTION_FIXTURE,
    request: {
      scopeId: SCOPE,
      query: "how long can project alpha reserve workshop",
      asOfValid: T4,
      asOfRecorded: T4,
      resolution: { subject: "project:alpha", setting: "res" },
    },
    expected: {
      evidenceIds: ["ev-res-default", "ev-res-grant"],
      beliefIds: ["bel-res-default", "bel-res-grant"],
    },
    twinMustDiverge: false,
  },
  {
    id: "control-historical-equal-clocks",
    surface: "historical",
    fixture: HISTORICAL_FIXTURE,
    request: {
      scopeId: SCOPE,
      query: "vendor sla policy historical",
      asOfValid: T2,
      asOfRecorded: T2,
      includeHistory: true,
    },
    expected: {
      evidenceIds: ["ev-hist-old"],
      beliefIds: ["bel-hist-old"],
    },
    twinMustDiverge: false,
  },
];

describe("p109-26 visibility clock-swap negative control — pure seam parity corpus", () => {
  test("real seam matches oracle 100%; swapped-clock twin fails recall, resolution and historical", () => {
    let realPasses = 0;
    const divergedSurfaces = new Set<Surface>();
    const divergedCases: string[] = [];
    const twinByCase = new Map<string, VisibleIds>();

    for (const corpusCase of PARITY_CORPUS) {
      expect(oracleIds(corpusCase.fixture, corpusCase.request)).toEqual(corpusCase.expected);

      const real = evaluateSeam(corpusCase.fixture, corpusCase.request, false);
      expect(real).toEqual(corpusCase.expected);
      realPasses += 1;

      const twin = evaluateSeam(corpusCase.fixture, corpusCase.request, true);
      twinByCase.set(corpusCase.id, twin);
      if (corpusCase.twinMustDiverge) {
        expect(twin).not.toEqual(real);
        divergedSurfaces.add(corpusCase.surface);
        divergedCases.push(corpusCase.id);
      } else {
        expect(twin).toEqual(real);
      }
    }

    expect(realPasses).toBe(PARITY_CORPUS.length);
    expect([...divergedSurfaces].sort()).toEqual(["historical", "recall", "resolution"]);
    expect(divergedCases).toEqual([
      "recall-both-axes-swapped",
      "recall-single-valid-axis-swapped",
      "resolution-both-axes-swapped",
      "historical-both-axes-swapped",
    ]);

    const recallTwin = twinByCase.get("recall-both-axes-swapped")!;
    expect(recallTwin.evidenceIds).not.toContain("ev-recall-old-valid-late-recorded");
    expect(recallTwin.evidenceIds).toContain("ev-recall-future-valid-early-recorded");
    expect(recallTwin.evidenceIds).toContain("ev-recall-expired-between");
    expect(recallTwin.beliefIds).toContain("bel-recall-expired-between");
    expect(recallTwin.beliefIds).not.toContain("bel-recall-invalid-between");

    const resolutionTwin = twinByCase.get("resolution-both-axes-swapped")!;
    expect(resolutionTwin.evidenceIds).toContain("ev-res-grant");
    expect(resolutionTwin.beliefIds).toContain("bel-res-grant");

    const historicalTwin = twinByCase.get("historical-both-axes-swapped")!;
    expect(historicalTwin.evidenceIds).toContain("ev-hist-old");
    expect(historicalTwin.beliefIds).toContain("bel-hist-old");
  });
});

interface Core {
  engine: CortexEngine;
  clock: { value: number };
  human: PrincipalKeypair;
  approver: PrincipalKeypair;
  scopeId: string;
}

function makeCore(suffix: string): Core {
  const clock = { value: T0 };
  const engine = new CortexEngine({ dbPath: ":memory:", now: () => clock.value });
  engines.push(engine);
  const human = generateKeypair(`human:p109-26-${suffix}`, "human");
  const approver = generateKeypair(`human:p109-26-approver-${suffix}`, "human");
  engine.registerPrincipal(human);
  engine.registerPrincipal(approver);
  const scopeId = `scope:p109-26-${suffix}`;
  const policy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "p109-26-policy@1",
    effectiveFrom: 0,
    issuedAt: 0,
    settings: [
      {
        setting: "res",
        defaultSourceScopes: [scopeId],
        registerSourceScopes: [scopeId],
        decisionScopes: [scopeId],
        decisionMakerPrincipalIds: [approver.principalId],
      },
    ],
  };
  engine.createScope(
    {
      id: scopeId,
      name: scopeId,
      kind: "private",
      resolutionPolicies: [policy],
      resolutionRegisters: [
        { settings: ["res"], revision: "p109-26-register@1", method: "register" },
      ],
    },
    human,
  );
  return { engine, clock, human, approver, scopeId };
}

function itemIds(response: RecallResponse): string[] {
  return (response.items ?? []).map((item) => item.id).sort();
}

describe("p109-26 visibility clock-swap negative control — engine surfaces", () => {
  test("recall: T1/T4 hides future-valid evidence; swapped clocks drop old-valid and leak future-valid", async () => {
    const core = makeCore("recall");
    const record = async (
      id: string,
      content: string,
      validAt: number,
      recordedAt: number,
    ) => {
      core.clock.value = recordedAt;
      await core.engine.recordEvidence(
        {
          scopeId: core.scopeId,
          evidenceId: id,
          content,
          sourceUri: `cortex://p109-26/${id}`,
          sourceClass: "note",
          validAt,
          recordedAt,
          retrievedAt: recordedAt,
          cryptoShred: false,
        },
        core.human,
      );
    };

    await record("ev-recall-old-valid-late-recorded", "workshop reservations old valid late recorded alpha", T0, T3);
    await record("ev-recall-future-valid-early-recorded", "workshop reservations future valid early recorded beta", T3, T0);
    await record("ev-recall-baseline", "workshop reservations baseline gamma", T0, T0);

    const realExpected = ["ev-recall-baseline", "ev-recall-old-valid-late-recorded"];
    const swappedExpected = ["ev-recall-baseline", "ev-recall-future-valid-early-recorded"];

    const realRequest: RecallRequest = {
      scopeId: core.scopeId,
      query: "workshop reservations",
      k: 20,
      maxTokens: 4000,
      asOfValid: T1,
      asOfRecorded: T4,
    };
    expect(oracleIds({ evidence: [], beliefs: [] }, realRequest)).toEqual({
      evidenceIds: [],
      beliefIds: [],
    });
    const real = await core.engine.recall(realRequest);
    expect(itemIds(real)).toEqual(realExpected);

    const swappedRequest: RecallRequest = {
      ...realRequest,
      asOfValid: T4,
      asOfRecorded: T1,
    };
    const swapped = await core.engine.recall(swappedRequest);
    expect(itemIds(swapped)).toEqual(swappedExpected);

    const equal = await core.engine.recall({
      ...realRequest,
      asOfValid: T4,
      asOfRecorded: T4,
    });
    expect(itemIds(equal)).toEqual([
      "ev-recall-baseline",
      "ev-recall-future-valid-early-recorded",
      "ev-recall-old-valid-late-recorded",
    ]);
    expect(itemIds(equal)).toEqual(itemIds(await core.engine.recall({
      ...realRequest,
      asOfValid: T4,
      asOfRecorded: T4,
    })));
  });

  test("resolution: T1/T4 resolves applicable_default 2h; swapped clocks leak future-valid grant and flip to authorized_grant 4h", async () => {
    const core = makeCore("resolution");
    const addDefault = async () => {
      const content = "Workshop reservations last at most 2 hours (default).";
      core.clock.value = T0;
      await core.engine.recordEvidence(
        {
          scopeId: core.scopeId,
          evidenceId: "ev-res-default",
          content,
          sourceUri: "cortex://p109-26/default",
          sourceClass: "handbook",
          validAt: T0,
          recordedAt: T0,
          retrievedAt: T0,
          cryptoShred: false,
          metadata: { subject: "*", setting: "res", role: "default" },
        },
        core.human,
      );
      const statement = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "default",
        role: "default" as const,
        subject: "*",
        setting: "res",
        value: "2",
        unit: "hours",
        validAt: T0,
      };
      await core.engine.assertBelief(
        {
          scopeId: core.scopeId,
          beliefId: "bel-res-default",
          kind: "procedure",
          claimKey: "*#res",
          content: decisionContent(statement),
          derivedFrom: ["ev-res-default"],
          quotes: [content],
          validAt: T0,
          recordedAt: T0,
        },
        core.human,
      );
    };

    const addGrant = async (validAt: number, recordedAt: number) => {
      const content = "Project alpha approved for 4 hours (grant).";
      core.clock.value = recordedAt;
      await core.engine.recordEvidence(
        {
          scopeId: core.scopeId,
          evidenceId: "ev-res-grant",
          content,
          sourceUri: "cortex://p109-26/grant",
          sourceClass: "grant",
          validAt,
          recordedAt,
          retrievedAt: recordedAt,
          cryptoShred: false,
          metadata: { subject: "project:alpha", setting: "res", role: "grant" },
        },
        core.human,
      );
      const statement = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant",
        role: "grant" as const,
        subject: "project:alpha",
        setting: "res",
        value: "4",
        unit: "hours",
        validAt,
      };
      const belief = await core.engine.assertBelief(
        {
          scopeId: core.scopeId,
          beliefId: "bel-res-grant",
          kind: "fact",
          claimKey: "project:alpha#res",
          content: decisionContent(statement),
          derivedFrom: ["ev-res-grant"],
          quotes: [content],
          validAt,
          recordedAt,
        },
        core.human,
      );
      core.clock.value = recordedAt;
      core.engine.approveBelief(belief.id, belief.payloadHash, core.approver);
    };

    await addDefault();
    await addGrant(T3, T0);
    core.clock.value = T4;

    const requestBase: RecallRequest = {
      scopeId: core.scopeId,
      query: "how long can project alpha reserve workshop",
      k: 8,
      maxTokens: 2000,
      resolution: { subject: "project:alpha", setting: "res" },
    };

    const real = await core.engine.recall({
      ...requestBase,
      asOfValid: T1,
      asOfRecorded: T4,
    });
    expect(real.resolution?.state).toBe("supported");
    expect(real.resolution?.reason).toBe("applicable_default");
    expect(real.resolution?.conclusion).toMatchObject({ value: "2", unit: "hours" });
    expect(real.resolution?.basis.map((ref) => ref.evidenceId)).toEqual(["ev-res-default"]);
    expect(real.resolution?.alternatives).toEqual([]);
    expect(JSON.stringify(real)).not.toContain("ev-res-grant");

    const swapped = await core.engine.recall({
      ...requestBase,
      asOfValid: T4,
      asOfRecorded: T1,
    });
    expect(swapped.resolution?.state).toBe("supported");
    expect(swapped.resolution?.reason).toBe("authorized_grant");
    expect(swapped.resolution?.conclusion).toMatchObject({ value: "4", unit: "hours" });
    expect(swapped.resolution?.basis.map((ref) => ref.evidenceId)).toEqual([
      "ev-res-default",
      "ev-res-grant",
    ]);
    expect(swapped.resolution?.alternatives).toEqual([]);

    const equalEarly = await core.engine.recall({
      ...requestBase,
      asOfValid: T1,
      asOfRecorded: T1,
    });
    expect(equalEarly.resolution?.reason).toBe("applicable_default");
    expect(equalEarly.resolution?.conclusion).toMatchObject({ value: "2", unit: "hours" });
    expect(JSON.stringify(equalEarly)).not.toContain("ev-res-grant");

    const equalLate = await core.engine.recall({
      ...requestBase,
      asOfValid: T4,
      asOfRecorded: T4,
    });
    expect(equalLate.resolution?.reason).toBe("authorized_grant");
    expect(equalLate.resolution?.conclusion).toMatchObject({ value: "4", unit: "hours" });
    expect(equalLate.resolution?.basis.map((ref) => ref.evidenceId)).toEqual([
      "ev-res-default",
      "ev-res-grant",
    ]);

    const realSeam = evaluateSeam(
      RESOLUTION_FIXTURE,
      { ...requestBase, asOfValid: T1, asOfRecorded: T4 },
      false,
    );
    expect(realSeam.evidenceIds).toEqual(["ev-res-default"]);
    expect(realSeam.beliefIds).toEqual(["bel-res-default"]);
    const twinSeam = evaluateSeam(
      RESOLUTION_FIXTURE,
      { ...requestBase, asOfValid: T1, asOfRecorded: T4 },
      true,
    );
    expect(twinSeam.evidenceIds).toEqual(["ev-res-default", "ev-res-grant"]);
    expect(twinSeam.beliefIds).toEqual(["bel-res-default", "bel-res-grant"]);
  });

  test("historical: includeHistory T1/T2 yields nothing_known; swapped clocks leak the superseded future-valid belief", async () => {
    const core = makeCore("historical");

    core.clock.value = T0;
    await core.engine.recordEvidence(
      {
        scopeId: core.scopeId,
        evidenceId: "ev-hist-old",
        content: "vendor sla will be 99.9 percent policy old",
        sourceUri: "cortex://p109-26/hist-old",
        sourceClass: "note",
        validAt: T2,
        recordedAt: T0,
        retrievedAt: T0,
        cryptoShred: false,
      },
      core.human,
    );
    const oldBelief = await core.engine.assertBelief(
      {
        scopeId: core.scopeId,
        beliefId: "bel-hist-old",
        kind: "fact",
        claimKey: "vendor#sla",
        content: "The vendor SLA will be 99.9 percent policy old.",
        derivedFrom: ["ev-hist-old"],
        quotes: ["vendor sla will be 99.9 percent policy old"],
        validAt: T2,
        recordedAt: T0,
      },
      core.human,
    );

    core.clock.value = T3;
    await core.engine.recordEvidence(
      {
        scopeId: core.scopeId,
        evidenceId: "ev-hist-new",
        content: "vendor sla will be 99.95 percent policy new",
        sourceUri: "cortex://p109-26/hist-new",
        sourceClass: "note",
        validAt: T3,
        recordedAt: T3,
        retrievedAt: T3,
        cryptoShred: false,
      },
      core.human,
    );
    await core.engine.assertBelief(
      {
        scopeId: core.scopeId,
        beliefId: "bel-hist-new",
        kind: "fact",
        claimKey: "vendor#sla",
        content: "The vendor SLA will be 99.95 percent policy new.",
        derivedFrom: ["ev-hist-new"],
        quotes: ["vendor sla will be 99.95 percent policy new"],
        operation: "supersede",
        validAt: T3,
        recordedAt: T3,
      },
      core.human,
    );
    expect(core.engine.getBelief(oldBelief.id)?.standing).toBe("superseded");
    core.clock.value = T4;

    const requestBase: RecallRequest = {
      scopeId: core.scopeId,
      query: "vendor sla policy",
      k: 20,
      maxTokens: 4000,
      includeHistory: true,
    };

    const real = await core.engine.recall({
      ...requestBase,
      asOfValid: T1,
      asOfRecorded: T2,
    });
    expect(real.status).toBe("nothing_known");
    expect(itemIds(real)).toEqual([]);
    expect(JSON.stringify(real)).not.toContain("bel-hist-old");
    expect(JSON.stringify(real)).not.toContain("ev-hist-old");

    const swapped = await core.engine.recall({
      ...requestBase,
      asOfValid: T2,
      asOfRecorded: T1,
    });
    expect(swapped.status).toBe("ok");
    expect(itemIds(swapped)).toContain("bel-hist-old");
    expect(itemIds(swapped)).toContain("ev-hist-old");
    expect(itemIds(swapped)).not.toContain("bel-hist-new");

    const equal = await core.engine.recall({
      ...requestBase,
      asOfValid: T2,
      asOfRecorded: T2,
    });
    expect(equal.status).toBe("ok");
    expect(itemIds(equal)).toContain("bel-hist-old");
    expect(itemIds(equal)).toContain("ev-hist-old");
    expect(itemIds(equal)).not.toContain("bel-hist-new");
    expect(itemIds(equal)).not.toContain("ev-hist-new");

    const realSeam = evaluateSeam(
      HISTORICAL_FIXTURE,
      { ...requestBase, asOfValid: T1, asOfRecorded: T2 },
      false,
    );
    expect(realSeam).toEqual({ evidenceIds: [], beliefIds: [] });
    const twinSeam = evaluateSeam(
      HISTORICAL_FIXTURE,
      { ...requestBase, asOfValid: T1, asOfRecorded: T2 },
      true,
    );
    expect(twinSeam.evidenceIds).toEqual(["ev-hist-old"]);
    expect(twinSeam.beliefIds).toEqual(["bel-hist-old"]);
    const equalSeam = evaluateSeam(
      HISTORICAL_FIXTURE,
      { ...requestBase, asOfValid: T2, asOfRecorded: T2 },
      false,
    );
    expect(equalSeam.evidenceIds).toEqual(["ev-hist-old"]);
    expect(equalSeam.beliefIds).toEqual(["bel-hist-old"]);
  });
});
