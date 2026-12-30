import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  RESOLUTION_SCHEMA,
  decisionClaimKey,
  decisionContent,
  generateKeypair,
  normalizeRecallRestrictions,
  recallRestrictionReceipt,
  recallRestrictionReceiptMatches,
  requestedRecallRestrictionFields,
  type RecallRequest,
  type ResolutionAuthorityPolicy,
  type ResolutionRegisterConfig,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const SCOPE_ID = "scope:w104-p104-23-visibility-positive";
const SUBJECT = "Atlas";
const SETTING = "dispatch-window";
const PAGE_SLUG = "dispatch-routes";
const OTHER_PAGE_SLUG = "dispatch-archive";
const LABELS = { all: { route: "cold", env: "prod" } };
const TARGET_VALID_AT = T0 + 2 * HOUR;
const INTERVAL_START = TARGET_VALID_AT;
const INTERVAL_END = T0 + 4 * HOUR;
const AS_OF_VALID = INTERVAL_END;
const AS_OF_RECORDED = T0 + 5 * HOUR;
const TARGET_RECORDED_AT = AS_OF_RECORDED;
const QUERY = "Atlas dispatch window policy hours";

const engines: CortexEngine[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) { try { e.close(); } catch {} }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sortedIds = (items: readonly { id: string }[]) => items.map(i => i.id).sort();

async function resolve(engine: CortexEngine, request: RecallRequest) {
  return engine.recall({
    ...request,
    resolution: { subject: SUBJECT, setting: SETTING },
  });
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-w104-p104-23-"));
  dirs.push(dir);
  let clock = T0;
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock });
  engines.push(engine);
  const human = generateKeypair("human:w104-p104-23", "human");
  engine.registerPrincipal(human);
  const policy: ResolutionAuthorityPolicy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "policy-w104-p104-23-r1",
    effectiveFrom: T0 - DAY,
    issuedAt: T0 - DAY,
    settings: [{
      setting: SETTING,
      defaultSourceScopes: [SCOPE_ID],
      registerSourceScopes: [SCOPE_ID],
      decisionScopes: [SCOPE_ID],
      decisionMakerPrincipalIds: [human.principalId],
      generalDefaultSubjects: [SUBJECT],
    }],
  };
  const register: ResolutionRegisterConfig = {
    sourceId: "register-dispatch",
    settings: [SETTING],
    subjects: ["*"],
    method: "register",
    revision: "register-dispatch-r1",
    authorized: true,
    configured: true,
    consistent: true,
    exhaustive: true,
  };
  engine.createScope({
    id: SCOPE_ID,
    name: "w104 p104-23 visibility positive",
    kind: "private",
    resolutionPolicies: [policy],
    resolutionRegisters: [register],
  }, human);

  const statement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: "default:dispatch-window:4h",
    role: "default" as const,
    subject: "*",
    setting: SETTING,
    value: "4",
    unit: "hours",
    validAt: TARGET_VALID_AT,
  };
  const targetEvidenceContent = "Atlas dispatch window policy: the dispatch window is 4 hours.";
  clock = TARGET_VALID_AT;
  await engine.recordEvidence({
    scopeId: SCOPE_ID,
    evidenceId: "ev-target",
    content: targetEvidenceContent,
    sourceUri: "cortex://w104/p104-23/target",
    validAt: TARGET_VALID_AT,
    recordedAt: TARGET_RECORDED_AT,
    metadata: {
      labels: { route: "cold", env: "prod" },
      pageSlug: PAGE_SLUG,
      role: "default",
      subject: "*",
      setting: SETTING,
      livingTopic: "dispatch",
      heading: "Dispatch window",
    },
  }, human);
  clock = TARGET_RECORDED_AT;
  await engine.assertBelief({
    scopeId: SCOPE_ID,
    beliefId: "belief-target-default",
    kind: "fact",
    claimKey: decisionClaimKey(statement),
    content: decisionContent(statement),
    derivedFrom: ["ev-target"],
    quotes: [targetEvidenceContent],
    validAt: TARGET_VALID_AT,
    metadata: {
      labels: { route: "cold", env: "prod" },
      pageSlug: PAGE_SLUG,
      role: "default",
      subject: "*",
      setting: SETTING,
      livingTopic: "dispatch",
      heading: "Dispatch window",
    },
  }, human);

  // Distractor: wrong label, otherwise matching.
  clock = TARGET_VALID_AT;
  await engine.recordEvidence({
    scopeId: SCOPE_ID,
    evidenceId: "ev-wrong-label",
    content: "Atlas dispatch window label distractor: the dispatch window is 6 hours.",
    sourceUri: "cortex://w104/p104-23/wrong-label",
    validAt: TARGET_VALID_AT,
    recordedAt: TARGET_RECORDED_AT,
    metadata: { labels: { route: "warm", env: "prod" }, pageSlug: PAGE_SLUG },
  }, human);
  // Distractor: recorded after inclusive cutoff.
  await engine.recordEvidence({
    scopeId: SCOPE_ID,
    evidenceId: "ev-late-record",
    content: "Atlas dispatch window late record distractor: the dispatch window is 7 hours.",
    sourceUri: "cortex://w104/p104-23/late-record",
    validAt: TARGET_VALID_AT,
    recordedAt: TARGET_RECORDED_AT + 1,
    metadata: { labels: { route: "cold", env: "prod" }, pageSlug: PAGE_SLUG },
  }, human);
  // Distractor: valid at half-open eventInterval end, still <= inclusive asOfValid.
  await engine.recordEvidence({
    scopeId: SCOPE_ID,
    evidenceId: "ev-interval-end",
    content: "Atlas dispatch window interval end distractor: the dispatch window is 8 hours.",
    sourceUri: "cortex://w104/p104-23/interval-end",
    validAt: INTERVAL_END,
    recordedAt: TARGET_RECORDED_AT,
    metadata: { labels: { route: "cold", env: "prod" }, pageSlug: PAGE_SLUG },
  }, human);
  // Distractor: other page slug for side projection control.
  await engine.recordEvidence({
    scopeId: SCOPE_ID,
    evidenceId: "ev-other-page",
    content: "Atlas dispatch window archived page note: the dispatch window is 9 hours.",
    sourceUri: "cortex://w104/p104-23/other-page",
    validAt: T0,
    recordedAt: TARGET_RECORDED_AT,
    metadata: { labels: { route: "cold", env: "prod" }, pageSlug: OTHER_PAGE_SLUG, livingTopic: "archive", heading: "Archive" },
  }, human);

  clock = TARGET_RECORDED_AT;
  await engine.assertBelief({
    scopeId: SCOPE_ID,
    beliefId: "belief-other-page",
    kind: "fact",
    claimKey: "dispatch.archive.note",
    content: "Archived dispatch window note: the dispatch window is 9 hours.",
    derivedFrom: ["ev-other-page"],
    quotes: ["Atlas dispatch window archived page note: the dispatch window is 9 hours."],
    metadata: { pageSlug: OTHER_PAGE_SLUG, livingTopic: "archive", heading: "Archive" },
  }, human);

  const seedPage = (slug: string, beliefId: string, evidenceId: string, topic: string, content: string) => {
    const belief = engine.getBelief(beliefId);
    if (belief) {
      engine.refreshLivingPage({
        scopeId: SCOPE_ID,
        slug,
        title: slug,
        sourceRevision: `r-${slug}`,
        now: T0,
        observations: [{
          id: belief.id,
          topic,
          heading: topic,
          content: belief.content,
          kind: belief.kind,
          claimKey: belief.claimKey,
          derivedFromIds: [evidenceId],
          quotes: [{ evidenceId, quote: content }],
          standing: belief.standing,
          verified: true,
          active: true,
          recordedAt: belief.recordedAt,
          seq: belief.seq,
        }],
      });
    }
  };
  // Target living page observation supported by target belief (note quote below matches target evidence content)
  // use belief content as observation may not contain quote? refreshLivingPage doesn't verify quotes maybe fine.
  seedPage(PAGE_SLUG, "belief-target-default", "ev-target", "dispatch", targetEvidenceContent);
  seedPage(
    OTHER_PAGE_SLUG,
    "belief-other-page",
    "ev-other-page",
    "archive",
    "Atlas dispatch window archived page note: the dispatch window is 9 hours.",
  );

  return { engine, human };
}

describe("w104 p104-23 visibility positive control", () => {
  test("matching record at inclusive cutoffs appears cleanly in recall and resolve with matching receipts and counts", async () => {
    const { engine } = await setup();
    const restrictions = normalizeRecallRestrictions({
      labels: { all: [{ key: "route", value: "cold" }, { key: "env", value: "prod" }] },
      as_of_valid: AS_OF_VALID,
      as_of_recorded: AS_OF_RECORDED,
      event_interval: { start_at: INTERVAL_START, end_at: INTERVAL_END },
      page_slug: PAGE_SLUG,
    });
    // asOfValid not in receipt manifest; add separately
    const requestRestrictions = { ...restrictions, asOfValid: AS_OF_VALID };
    expect(requestRestrictions).toEqual({
      labels: LABELS,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      eventInterval: { start: INTERVAL_START, end: INTERVAL_END },
      pageSlug: PAGE_SLUG,
    });
    const requestedFields = requestedRecallRestrictionFields(requestRestrictions);
    expect(requestedFields).toEqual(["asOfRecorded", "pageSlug", "eventInterval", "labels"]);
    const receipt = recallRestrictionReceipt(requestedFields);
    expect(receipt).toEqual({
      schema: "cortex/recall-restrictions@1",
      fields: ["asOfRecorded", "pageSlug", "eventInterval", "labels"],
    });
    expect(recallRestrictionReceiptMatches(requestedFields, { recallRestrictions: receipt })).toBe(true);

    const baseRequest: RecallRequest = {
      scopeId: SCOPE_ID,
      query: QUERY,
      k: 10,
      maxTokens: 4000,
      minRelevance: 0,
      ...requestRestrictions,
    };
    const recallResponse = await engine.recall({ ...baseRequest, evidenceOnly: true });
    expect(recallResponse.status).toBe("ok");
    expect(sortedIds(recallResponse.items)).toEqual(["ev-target"]);
    expect(recallResponse.stats.returned).toBe(recallResponse.items.length);
    expect(recallResponse.stats.returned).toBe(1);
    expect(recallResponse.timeInterpretation?.eventInterval).toEqual({ start: INTERVAL_START, end: INTERVAL_END });
    expect(recallResponse.timeInterpretation?.referenceTime).toBe(AS_OF_VALID);
    expect(recallResponse.timeInterpretation?.anchorSource).toBe("asOfValid");

    const resolutionRequest: RecallRequest = {
      ...baseRequest,
      resolution: { subject: SUBJECT, setting: SETTING },
    };
    expect(
      recallRestrictionReceipt(requestedRecallRestrictionFields(resolutionRequest)),
    ).toEqual(receipt);
    expect(
      recallRestrictionReceipt(
        requestedRecallRestrictionFields(
          { ...baseRequest, evidenceOnly: true } as unknown as Parameters<
            typeof requestedRecallRestrictionFields
          >[0],
        ),
      ),
    ).toEqual(receipt);
    const resolutionResponse = await resolve(engine, baseRequest);
    expect(resolutionResponse.status).toBe("ok");
    expect(sortedIds(resolutionResponse.items)).toEqual(["ev-target"]);
    expect(resolutionResponse.stats.returned).toBe(resolutionResponse.items.length);
    expect(resolutionResponse.stats.returned).toBe(1);
    expect(resolutionResponse.stats.fusedCandidates).toBe(1);
    expect(resolutionResponse.resolutionCandidateIds).toEqual(["ev-target"]);
    expect(resolutionResponse.resolution?.schema).toBe(RESOLUTION_SCHEMA);
    expect(resolutionResponse.resolution?.state).toBe("supported");
    expect(resolutionResponse.resolution?.reason).toBe("applicable_default");
    expect(resolutionResponse.resolution?.asOfValid).toBe(AS_OF_VALID);
    expect(resolutionResponse.resolution?.asOfRecorded).toBe(AS_OF_RECORDED);
    expect(resolutionResponse.resolution?.basis.map(ref => ref.evidenceId)).toEqual(["ev-target"]);
    expect(resolutionResponse.timeInterpretation?.eventInterval).toEqual({ start: INTERVAL_START, end: INTERVAL_END });
    expect(resolutionResponse.timeInterpretation?.referenceTime).toBe(AS_OF_VALID);
    expect(resolutionResponse.timeInterpretation?.anchorSource).toBe("asOfValid");
    // Both the plain recall and the resolution recall cover the same canonical
    // applied-restriction receipt fields and clock proof.
    expect(recallRestrictionReceiptMatches(requestedFields, { recallRestrictions: receipt })).toBe(true);
    expect(recallRestrictionReceipt(requestedRecallRestrictionFields(resolutionRequest))).toEqual(receipt);

    const pageFields = requestedRecallRestrictionFields({ pageSlug: PAGE_SLUG });
    expect(pageFields).toEqual(["pageSlug"]);
    const pageReceipt = recallRestrictionReceipt(pageFields);
    expect(pageReceipt).toEqual({ schema: "cortex/recall-restrictions@1", fields: ["pageSlug"] });
    const pageRecall = await engine.recall({
      scopeId: SCOPE_ID,
      query: QUERY,
      k: 2,
      maxTokens: 4000,
      pageSlug: PAGE_SLUG,
    });
    expect(pageRecall.status).toBe("ok");
    expect((pageRecall.livingBlocks?.activeBlocks ?? []).map(b => b.slug)).toEqual([PAGE_SLUG]);
    expect(pageRecall.livingBlocks?.activeBlocks[0]?.text).toContain("dispatch window is 4 hours");

    const pageResolution = await engine.recall({
      scopeId: SCOPE_ID,
      query: QUERY,
      k: 2,
      maxTokens: 4000,
      pageSlug: PAGE_SLUG,
      resolution: { subject: SUBJECT, setting: SETTING },
    });
    expect(pageResolution.status).toBe("ok");
    expect(pageResolution.resolution?.state).toBe("supported");
    expect((pageResolution.livingBlocks?.activeBlocks ?? []).map(b => b.slug)).toEqual([PAGE_SLUG]);
    expect(pageResolution.livingBlocks?.activeBlocks[0]?.text).toContain("dispatch window is 4 hours");
    expect(JSON.stringify(pageResolution.livingBlocks)).not.toContain("archived page note");
    expect(recallRestrictionReceiptMatches(pageFields, { recallRestrictions: pageReceipt })).toBe(true);
  });
});
