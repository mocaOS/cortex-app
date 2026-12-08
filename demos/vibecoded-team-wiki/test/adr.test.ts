import { beforeAll, describe, expect, test } from "bun:test";

import {
  createDemoTracker,
  type ADRHandle,
  type ADRTracker,
  type TeamMemoryAnswer,
} from "../src/adr-tracker.ts";

let tracker: ADRTracker;
let close: () => void;
let proposed: ADRHandle;
let sybilPromoted: boolean;
let sybilStanding: string;
let sybilAnswer: TeamMemoryAnswer;
let gracePromoted: boolean;
let corroborated: TeamMemoryAnswer;
let deploy: ADRHandle;
let replacement: ADRHandle;
let nowAnswer: TeamMemoryAnswer;
let thenAnswer: TeamMemoryAnswer;
let billing: ADRHandle;
let retraction: TeamMemoryAnswer;
let retractedEvidence: number;
let retractedBeliefs: number;
let rebuildOrders: number;
let unknown: TeamMemoryAnswer;
let brief: string;
let auditOk: boolean;
let auditEntries: number;

beforeAll(async () => {
  const ctx = createDemoTracker();
  tracker = ctx.tracker;
  close = ctx.close;

  proposed = await tracker.proposeADR({
    adrNumber: 1,
    title: "Adopt PostgreSQL 17 as the primary datastore",
    rationale:
      "PostgreSQL 17 gives us logical replication and a managed failover path the current team can operate.",
    author: "human:ada",
    sourceUri: "https://github.com/acme/architecture/pull/42",
  });
  const sybilA = await tracker.corroborateADR({
    adrId: proposed.adrId,
    reviewer: "agent:ada-reviewer",
    note: "LGTM, ship it.",
  });
  const sybilB = await tracker.corroborateADR({
    adrId: proposed.adrId,
    reviewer: "agent:ada-scribe",
    note: "Also LGTM.",
  });
  sybilPromoted = sybilA.promoted || sybilB.promoted;
  sybilStanding = sybilB.belief.standing;
  sybilAnswer = await tracker.askTeamMemory("primary datastore PostgreSQL");

  const grace = await tracker.corroborateADR({
    adrId: proposed.adrId,
    reviewer: "human:grace",
    note: "Independent review: logical replication and failover were exercised in staging.",
  });
  gracePromoted = grace.promoted;
  corroborated = await tracker.askTeamMemory("primary datastore PostgreSQL");

  const start = Date.now() - 2_000;
  const end = Date.now() - 1_000;
  deploy = await tracker.proposeADR({
    adrNumber: 2,
    title: "Route all service deploys through Argo CD",
    rationale: "Argo CD gives the platform team one declarative deployment control plane.",
    author: "human:linus",
    sourceUri: "https://github.com/acme/architecture/pull/51",
    validAt: start,
    invalidAt: end,
  });
  replacement = await tracker.supersedeADR({
    oldAdrKey: deploy.adrId,
    newAdrNumber: 3,
    title: "Route all service deploys through Flux CD",
    rationale: "Flux CD removes the Argo control plane and reconciles every service from git.",
    author: "human:linus",
    validAt: deploy.invalidAt ?? end,
  });
  nowAnswer = await tracker.askTeamMemory("service deploys control plane");
  thenAnswer = await tracker.askTeamMemory("service deploys control plane", deploy.validAt);

  billing = await tracker.proposeADR({
    adrNumber: 4,
    title: "Retire the legacy billing cron",
    rationale: "The nightly billing cron is replaced by the event-driven invoicing worker.",
    author: "human:linus",
    sourceUri: "https://github.com/acme/architecture/pull/64",
  });
  await tracker.summarizeADR(billing.adrId, "human:linus");
  const source = billing.evidenceIds[0];
  if (!source) throw new Error("billing ADR is missing its source evidence");
  const result = await tracker.retractADR({
    evidenceId: source,
    reason: "The cron was never retired; the worker launch slipped a quarter.",
    actor: "human:grace",
  });
  retractedEvidence = result.result.retractedEvidenceIds.length;
  retractedBeliefs = result.result.retractedBeliefIds.length;
  rebuildOrders = result.result.rebuildWorkOrderIds.length;
  retraction = await tracker.askTeamMemory("legacy billing cron");

  unknown = await tracker.askTeamMemory("quantum compiler budget");
  brief = await tracker.renderMarkdownBrief();
  const audit = await tracker.cortex.verifyAudit();
  auditOk = audit.ok;
  auditEntries = audit.auditEntries;
}, 60_000);

describe("vibecoded ADR tracker", () => {
  test("proposeADR records signed evidence and asserts a cited procedure belief", () => {
    expect(proposed.adrId).toBe("adr.0001");
    expect(proposed.status).toBe("proposed");
    expect(proposed.evidenceIds).toHaveLength(1);
    expect(proposed.content).toContain("PostgreSQL 17");
    expect(sybilAnswer.status).toBe("ok");
    const belief = sybilAnswer.items.find((item) => item.type === "belief");
    expect(belief?.citations ?? []).not.toHaveLength(0);
    expect((belief?.citations ?? [])[0]?.sourceUri).toContain("github.com/acme/architecture/pull/42");
  });

  test("Sybil agents under the author's owner id cannot self-corroborate", () => {
    expect(sybilPromoted).toBe(false);
    expect(sybilStanding).toBe("proposed");
    const belief = sybilAnswer.items.find((item) => item.type === "belief");
    expect(belief?.standing).toBe("proposed");
  });

  test("an independent human reviewer promotes the ADR to accepted", () => {
    expect(gracePromoted).toBe(true);
    const belief = corroborated.items.find((item) => item.type === "belief");
    expect(belief?.standing).toBe("accepted");
    const citations = belief?.citations ?? [];
    expect(citations.length).toBeGreaterThanOrEqual(2);
    expect(citations.some((citation) => citation.sourceUri?.includes("human:grace"))).toBe(true);
  });

  test("supersedeADR updates the active view and preserves the old valid-time", () => {
    expect(replacement.content).toContain("Flux CD");
    const current = nowAnswer.items.find((item) => item.type === "belief");
    expect(current?.content).toContain("Flux CD");
    expect(nowAnswer.items.some((item) => item.content.includes("Argo CD"))).toBe(false);
    const historical = thenAnswer.items.find((item) => item.type === "belief");
    expect(historical?.content).toContain("Argo CD");
    expect(historical?.standing).toBe("superseded");
    expect(thenAnswer.items.some((item) => item.content.includes("Flux CD"))).toBe(false);
  });

  test("retractADR cascades the stale ADR and its executive summary immediately", async () => {
    expect(retractedEvidence).toBe(1);
    expect(retractedBeliefs).toBeGreaterThanOrEqual(2);
    expect(rebuildOrders).toBeGreaterThanOrEqual(1);
    expect(retraction.status).toBe("nothing_known");
    expect(retraction.items).toHaveLength(0);
    const answer = await tracker.askTeamMemory("event-driven invoicing worker");
    expect(answer.items.some((item) => item.claimKey === `${billing.adrId}.summary`)).toBe(false);
  });

  test("askTeamMemory abstains honestly instead of inventing an answer", () => {
    expect(unknown.status).toBe("nothing_known");
    expect(unknown.items).toHaveLength(0);
    expect(unknown.note).toContain("nothing_known");
  });

  test("renderMarkdownBrief is graph-derived and carries a valid audit badge", () => {
    expect(auditOk).toBe(true);
    expect(auditEntries).toBeGreaterThan(0);
    expect(brief).toContain("**VALID**");
    expect(brief).toContain("## Active decisions");
    expect(brief).toContain("adr.0001");
    expect(brief).toContain("adr.0002");
    expect(brief).toContain("Flux CD");
    expect(brief).toContain("superseded");
    expect(brief.split("## Superseded")[0]).not.toContain("legacy billing cron");
  });

  test("quotes must appear verbatim in cited evidence", async () => {
    const evidence = await tracker.cortex.record(
      {
        scopeId: "scope_engineering_architecture",
        content: "The sky is blue.",
        sourceUri: "https://example.com/sky",
      },
      tracker.cortex.identity,
    );
    await expect(
      tracker.cortex.assert(
        {
          scopeId: "scope_engineering_architecture",
          kind: "fact",
          claimKey: "test.bad.quote",
          content: "The sky is green.",
          derivedFrom: [evidence.id],
          quotes: ["The sky is green."],
        },
        tracker.cortex.identity,
      ),
    ).rejects.toThrow(/quote_not_found/);
  });
});

// Keep the client open until the file finishes, then release the in-memory engine.
process.on("exit", () => close?.());
