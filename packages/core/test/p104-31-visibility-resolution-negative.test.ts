import { afterEach, describe, expect, test } from "bun:test";
import {
  CortexEngine,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  decisionContent,
  generateKeypair,
  type PrincipalKeypair,
  type RecallResponse,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 0, 1);
const T1 = T0 + 86_400_000;
const T2 = T0 + 2 * 86_400_000;
const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) {
    try { engines.pop()?.close(); } catch { /* closed */ }
  }
});

type Clock = { value: number };
interface Core {
  engine: CortexEngine;
  clock: Clock;
  human: PrincipalKeypair;
  approver: PrincipalKeypair;
  author: PrincipalKeypair;
  scopeId: string;
}

function makeCore(suffix: string): Core {
  const clock: Clock = { value: T1 };
  const engine = new CortexEngine({ dbPath: ":memory:", now: () => clock.value });
  engines.push(engine);
  const human = generateKeypair(`human:p104-31-${suffix}`, "human");
  const approver = generateKeypair(`human:p104-31-approver-${suffix}`, "human");
  const author = generateKeypair(`agent:p104-31-author-${suffix}`, "agent", "model:p104-31", human.principalId);
  engine.registerPrincipal(human);
  engine.registerPrincipal(approver);
  engine.registerPrincipal(author);
  const scopeId = `scope:p104-31-${suffix}`;
  const policy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "p104-31-policy@1",
    effectiveFrom: 0,
    issuedAt: 0,
    settings: [{
      setting: "res",
      defaultSourceScopes: [scopeId],
      registerSourceScopes: [scopeId],
      decisionScopes: [scopeId],
      decisionMakerPrincipalIds: [approver.principalId],
    }],
  };
  engine.createScope(
    {
      id: scopeId,
      name: scopeId,
      kind: "private",
      resolutionPolicies: [policy],
      resolutionRegisters: [{ settings: ["res"], revision: "p104-31-register@1", method: "register" }],
    },
    human,
  );
  return { engine, clock, human, approver, author, scopeId };
}

async function addDefault(
  core: Core,
  prefix: string,
  options: { labels?: Record<string, string>; pageSlug?: string; validAt?: number; recordedAt?: number } = {},
) {
  const content = `Workshop reservations last at most 2 hours (${prefix}).`;
  const validAt = options.validAt ?? T0;
  const recordedAt = options.recordedAt ?? T0;
  core.clock.value = recordedAt;
  await core.engine.recordEvidence({
    scopeId: core.scopeId,
    evidenceId: `ev-${prefix}`,
    content,
    sourceUri: `cortex://p104-31/${prefix}`,
    sourceClass: "handbook",
    validAt,
    recordedAt,
    retrievedAt: recordedAt,
    cryptoShred: false,
    metadata: {
      subject: "*",
      setting: "res",
      role: "default",
      ...(options.labels ? { labels: options.labels } : {}),
      ...(options.pageSlug ? { pageSlug: options.pageSlug } : {}),
    },
  }, core.human);
  const statement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: `default-${prefix}`,
    role: "default" as const,
    subject: "*",
    setting: "res",
    value: "2",
    unit: "hours",
    validAt,
  };
  await core.engine.assertBelief({
    scopeId: core.scopeId,
    beliefId: `belief-${prefix}`,
    kind: "procedure",
    claimKey: "*#res",
    content: decisionContent(statement),
    derivedFrom: [`ev-${prefix}`],
    quotes: [content],
    validAt,
    recordedAt,
    metadata: {
      ...(options.labels ? { labels: options.labels } : {}),
      ...(options.pageSlug ? { pageSlug: options.pageSlug } : {}),
    },
  }, core.human);
}

async function addExcludedNote(
  core: Core,
  prefix: string,
  options: { labels?: Record<string, string>; pageSlug?: string; validAt?: number; recordedAt?: number } = {},
) {
  const marker = `EXCLUDEDMARKER_${prefix.toUpperCase()}`;
  const content = `${marker} workshop reservations note.`;
  const validAt = options.validAt ?? T0;
  const recordedAt = options.recordedAt ?? T0;
  core.clock.value = recordedAt;
  await core.engine.recordEvidence({
    scopeId: core.scopeId,
    evidenceId: `ev-${prefix}`,
    content,
    sourceUri: `cortex://p104-31/${prefix}`,
    sourceClass: "note",
    validAt,
    recordedAt,
    retrievedAt: recordedAt,
    cryptoShred: false,
    metadata: {
      ...(options.labels ? { labels: options.labels } : {}),
      ...(options.pageSlug ? { pageSlug: options.pageSlug } : {}),
    },
  }, core.human);
  await core.engine.assertBelief({
    scopeId: core.scopeId,
    beliefId: `belief-${prefix}`,
    kind: "fact",
    claimKey: `note.${prefix}`,
    content,
    derivedFrom: [`ev-${prefix}`],
    quotes: [content],
    validAt,
    recordedAt,
    metadata: {
      ...(options.labels ? { labels: options.labels } : {}),
      ...(options.pageSlug ? { pageSlug: options.pageSlug } : {}),
    },
  }, core.human);
  return { marker, evidenceId: `ev-${prefix}`, beliefId: `belief-${prefix}` };
}

async function addGrant(
  core: Core,
  prefix: string,
  value: string,
  options: { labels?: Record<string, string>; pageSlug?: string; validAt?: number; recordedAt?: number } = {},
) {
  const marker = `GRANTMARKER_${prefix.toUpperCase()}`;
  const content = `Project alpha approved for ${value} hours (${prefix}) ${marker}.`;
  const validAt = options.validAt ?? T0;
  const recordedAt = options.recordedAt ?? T0;
  core.clock.value = recordedAt;
  await core.engine.recordEvidence({
    scopeId: core.scopeId,
    evidenceId: `ev-grant-${prefix}`,
    content,
    sourceUri: `cortex://p104-31/grant/${prefix}`,
    sourceClass: "grant",
    validAt,
    recordedAt,
    retrievedAt: recordedAt,
    cryptoShred: false,
    metadata: {
      subject: "project:alpha",
      setting: "res",
      role: "grant",
      ...(options.labels ? { labels: options.labels } : {}),
      ...(options.pageSlug ? { pageSlug: options.pageSlug } : {}),
    },
  }, core.human);
  const statement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: `grant-${prefix}`,
    role: "grant" as const,
    subject: "project:alpha",
    setting: "res",
    value,
    unit: "hours",
    validAt,
  };
  const belief = await core.engine.assertBelief({
    scopeId: core.scopeId,
    beliefId: `belief-grant-${prefix}`,
    kind: "fact",
    claimKey: "project:alpha#res",
    content: decisionContent(statement),
    derivedFrom: [`ev-grant-${prefix}`],
    quotes: [content],
    validAt,
    recordedAt,
    metadata: {
      ...(options.labels ? { labels: options.labels } : {}),
      ...(options.pageSlug ? { pageSlug: options.pageSlug } : {}),
    },
  }, core.author);
  core.clock.value = recordedAt;
  core.engine.approveBelief(belief.id, belief.payloadHash, core.approver);
  return { marker, evidenceId: `ev-grant-${prefix}`, beliefId: `belief-grant-${prefix}` };
}

function expectNoLeak(response: RecallResponse, forbiddenIds: string[], markers: string[]): void {
  const serialized = JSON.stringify(response);
  for (const id of forbiddenIds) expect(serialized).not.toContain(id);
  for (const marker of markers) expect(serialized).not.toContain(marker);
  const itemIds = (response.items ?? []).map((item) => item.id);
  for (const id of forbiddenIds) expect(itemIds).not.toContain(id);
  const candidateIds = (response as { resolutionCandidateIds?: string[] }).resolutionCandidateIds ?? [];
  for (const id of forbiddenIds) expect(candidateIds).not.toContain(id);
}

type FilterKind = "labels" | "pageSlug" | "asOfValid" | "asOfRecorded" | "eventInterval";

function restrictionRequest(kind: FilterKind): Record<string, unknown> {
  switch (kind) {
    case "labels": return { labels: { all: { team: "ops" } } };
    case "pageSlug": return { pageSlug: "page-a" };
    case "asOfValid": return { asOfValid: T1, asOfRecorded: T2 };
    case "asOfRecorded": return { asOfValid: T2, asOfRecorded: T1 };
    case "eventInterval": return { asOfValid: T2, asOfRecorded: T2, eventInterval: { start: T0, end: T1 } };
  }
}

function excludedOptions(kind: FilterKind): { labels?: Record<string, string>; pageSlug?: string; validAt?: number; recordedAt?: number } {
  switch (kind) {
    case "labels": return { labels: { team: "finance" }, pageSlug: "page-a", validAt: T0, recordedAt: T0 };
    case "pageSlug": return { labels: { team: "ops" }, pageSlug: "page-b", validAt: T0, recordedAt: T0 };
    case "asOfValid": return { labels: { team: "ops" }, pageSlug: "page-a", validAt: T2, recordedAt: T0 };
    case "asOfRecorded": return { labels: { team: "ops" }, pageSlug: "page-a", validAt: T0, recordedAt: T2 };
    case "eventInterval": return { labels: { team: "ops" }, pageSlug: "page-a", validAt: T2, recordedAt: T0 };
  }
}

async function assertFilterCase(kind: FilterKind): Promise<void> {
  const core = makeCore(`basic-${kind}`);
  await addDefault(core, "allowed", { labels: { team: "ops" }, pageSlug: "page-a", validAt: T0, recordedAt: T0 });
  const excluded = await addExcludedNote(core, `excluded-${kind}`, excludedOptions(kind));
  core.clock.value = T2;
  const query = "how long can reserve workshop reservations";
  const restricted = restrictionRequest(kind);
  const forbidden = [excluded.evidenceId, excluded.beliefId];
  const markers = [excluded.marker];

  // Matched recovery control: relaxing the target restriction admits the record cleanly.
  const relaxedExtra = kind === "labels" ? {} : kind === "pageSlug" ? { asOfValid: T2, asOfRecorded: T2 } : { asOfValid: T2, asOfRecorded: T2 };
  const relaxedRecall = await core.engine.recall({
    scopeId: core.scopeId, query, k: 8, maxTokens: 2000, ...relaxedExtra,
  });
  expect(JSON.stringify(relaxedRecall)).toContain(excluded.marker);
  const relaxedResolution = await core.engine.recall({
    scopeId: core.scopeId, query, k: 8, maxTokens: 2000,
    ...relaxedExtra,
    resolution: { subject: "*", setting: "res" },
  });
  expect(JSON.stringify(relaxedResolution)).toContain(excluded.marker);
  expect(relaxedResolution.resolution?.state).toBe("supported");

  // Ordinary recall restricted: excluded evidence/belief/count must not leak.
  const recall = await core.engine.recall({
    scopeId: core.scopeId, query, k: 8, maxTokens: 2000, ...restricted,
  });
  expectNoLeak(recall, forbidden, markers);

  // Resolution recall restricted: items, basis/alternatives, counts and candidate ids.
  const resolved = await core.engine.recall({
    scopeId: core.scopeId, query, k: 8, maxTokens: 2000,
    ...restricted,
    resolution: { subject: "*", setting: "res" },
  });
  expectNoLeak(resolved, forbidden, markers);
  expect(resolved.resolution?.state).toBe("supported");
  expect(resolved.resolution?.reason).toBe("applicable_default");
  expect(resolved.resolution?.conclusion).toMatchObject({ value: "2", unit: "hours" });
  expect(resolved.resolution?.alternatives).toEqual([]);
  expect((resolved as { resolutionCandidateIds?: string[] }).resolutionCandidateIds ?? []).toEqual(["ev-allowed"]);
  expect(resolved.stats.fusedCandidates).toBe(1);
  expect(resolved.resolutionTelemetry?.counts.candidatesSelected).toBe(1);
}

async function assertNeighborCase(kind: FilterKind): Promise<void> {
  const core = makeCore(`neighbor-${kind}`);
  const parentUri = `doc://p104-31/neighbor/${kind}`;
  core.clock.value = T0;
  await core.engine.recordEvidence({
    scopeId: core.scopeId,
    evidenceId: `ev-neighbor-parent-${kind}`,
    sourceUri: parentUri,
    content: "approved deployment policy alpha workshop reservations last 2 hours.",
    validAt: T0,
    recordedAt: T0,
    metadata: { chunkIndex: 0, subject: "*", setting: "res", role: "default", labels: { team: "ops" }, pageSlug: "page-a" },
  }, core.human);
  const statement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: `neighbor-default-${kind}`,
    role: "default" as const,
    subject: "*",
    setting: "res",
    value: "2",
    unit: "hours",
    validAt: T0,
  };
  await core.engine.assertBelief({
    scopeId: core.scopeId,
    beliefId: `belief-neighbor-${kind}`,
    kind: "procedure",
    claimKey: "*#res",
    content: decisionContent(statement),
    derivedFrom: [`ev-neighbor-parent-${kind}`],
    quotes: ["approved deployment policy alpha workshop reservations last 2 hours."],
    validAt: T0,
    recordedAt: T0,
    metadata: { labels: { team: "ops" }, pageSlug: "page-a" },
  }, core.human);
  const opts = excludedOptions(kind);
  core.clock.value = opts.recordedAt ?? T0;
  await core.engine.recordEvidence({
    scopeId: core.scopeId,
    evidenceId: `ev-neighbor-sibling-${kind}`,
    sourceUri: parentUri,
    content: `SECRETNEIGHBOR ${kind} sibling context window.`,
    ...(opts.validAt !== undefined ? { validAt: opts.validAt } : {}),
    recordedAt: opts.recordedAt ?? T0,
    metadata: {
      chunkIndex: 1,
      ...(opts.labels ? { labels: opts.labels } : {}),
      ...(opts.pageSlug ? { pageSlug: opts.pageSlug } : {}),
    },
  }, core.human);
  core.clock.value = T2;
  const query = "approved deployment policy alpha workshop";

  // Matched recovery control: relaxed neighbor expansion attaches the sibling.
  const relaxedRecall = await core.engine.recall({
    scopeId: core.scopeId, query, k: 1, maxTokens: 1000, evidenceOnly: true, includeNeighbors: true,
    asOfValid: T2, asOfRecorded: T2,
  });
  expect(JSON.stringify(relaxedRecall)).toContain(`SECRETNEIGHBOR ${kind}`);

  const restricted = restrictionRequest(kind);
  const recall = await core.engine.recall({
    scopeId: core.scopeId, query, k: 1, maxTokens: 1000, evidenceOnly: true, includeNeighbors: true, ...restricted,
  });
  expect(JSON.stringify(recall)).not.toContain(`SECRETNEIGHBOR ${kind}`);
  expect(JSON.stringify(recall)).not.toContain(`ev-neighbor-sibling-${kind}`);
  expect(JSON.stringify((recall.items ?? []).flatMap((item) => (item as { neighbors?: unknown[] }).neighbors ?? [])))
    .not.toContain(`ev-neighbor-sibling-${kind}`);
  expect(recall.fencedContext ?? "").not.toContain(`SECRETNEIGHBOR ${kind}`);

  const resolved = await core.engine.recall({
    scopeId: core.scopeId, query, k: 1, maxTokens: 1000, includeNeighbors: true,
    ...restricted,
    resolution: { subject: "*", setting: "res" },
  });
  expect(JSON.stringify(resolved)).not.toContain(`SECRETNEIGHBOR ${kind}`);
  expect(JSON.stringify(resolved)).not.toContain(`ev-neighbor-sibling-${kind}`);
  expect(JSON.stringify((resolved.items ?? []).flatMap((item) => (item as { neighbors?: unknown[] }).neighbors ?? [])))
    .not.toContain(`ev-neighbor-sibling-${kind}`);
  expect(resolved.fencedContext ?? "").not.toContain(`SECRETNEIGHBOR ${kind}`);
}

async function assertDissentCase(kind: FilterKind): Promise<void> {
  const core = makeCore(`dissent-${kind}`);
  await addDefault(core, "allowed", { labels: { team: "ops" }, pageSlug: "page-a", validAt: T0, recordedAt: T0 });
  await addGrant(core, "ops", "4", { labels: { team: "ops" }, pageSlug: "page-a", validAt: T0, recordedAt: T0 });
  const finExcept = excludedOptions(kind);
  const fin = await addGrant(core, `fin-${kind}`, "5", finExcept);
  core.clock.value = T2;
  const query = "how long can project alpha reserve workshop";
  const restriction = restrictionRequest(kind);
  const relaxed = kind === "labels" ? {} : kind === "pageSlug" ? { asOfValid: T2, asOfRecorded: T2 } : { asOfValid: T2, asOfRecorded: T2 };

  const baseline = await core.engine.recall({
    scopeId: core.scopeId, query, k: 8, maxTokens: 2000,
    ...relaxed,
    resolution: { subject: "project:alpha", setting: "res" },
  });
  expect(baseline.resolution?.state).toBe("contested");
  expect((baseline.resolution?.alternatives ?? []).map((ref) => ref.evidenceId)).toContain(fin.evidenceId);

  const filtered = await core.engine.recall({
    scopeId: core.scopeId, query, k: 8, maxTokens: 2000,
    ...restriction,
    resolution: { subject: "project:alpha", setting: "res" },
  });
  expectNoLeak(filtered, [fin.evidenceId, fin.beliefId], [fin.marker]);
  expect((filtered.resolution?.alternatives ?? []).map((ref) => ref.evidenceId)).not.toContain(fin.evidenceId);
  expect(filtered.resolution?.state).toBe("supported");
  expect(filtered.resolution?.reason).toBe("authorized_grant");
  expect(filtered.resolution?.conclusion).toMatchObject({ value: "4", unit: "hours" });
  expect(filtered.resolution?.alternatives).toEqual([]);
  expect((filtered as { resolutionCandidateIds?: string[] }).resolutionCandidateIds ?? []).not.toContain(fin.evidenceId);
  expect(filtered.resolutionTelemetry?.counts.candidatesSelected).toBe(2);
}

describe("p104-31 lane 7 visibility & resolution restriction negative controls", () => {
  for (const kind of ["labels", "pageSlug", "asOfValid", "asOfRecorded", "eventInterval"] as const) {
    test(`${kind}: restricted recall and resolution never leak excluded evidence, belief, counts or markers`, async () => {
      await assertFilterCase(kind);
    });
    test(`${kind}: neighbor context window excludes ineligible sibling chunks`, async () => {
      await assertNeighborCase(kind);
    });
    test(`${kind}: excluded dissent grant cannot become a resolution alternative`, async () => {
      await assertDissentCase(kind);
    });
  }
});
