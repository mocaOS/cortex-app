/**
 * Wave 52 a12 — real CortexEngine resolution orchestration.
 *
 * Covers the full §52 truth table on the real engine (separate handbook +
 * personal register scopes and the same-scope variant), real signed
 * `belief.approve` approvals, coverage/revision proofs, bounded output
 * withholding, concurrent correction/forget/permission races with retry-once
 * liveness recheck, restart without resurrected forgotten bytes, forbidden
 * scopes, mixed value/unit entailment and ordinary recall regression.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  RESOLUTION_SCHEMA,
  canonicalize,
  decisionContent,
  generateKeypair,
  validateResolution,
  type PrincipalKeypair,
  type RecallRequest,
  type RecallResponse,
  type ResolutionAuthorityPolicy,
  type ResolutionRegisterConfig,
} from "../src/index.ts";
import { signCoverageSnapshot } from "../src/p57-coverage.ts";
import {
  RESOLUTION_COVERAGE_REVISIONS,
  RESOLUTION_FIXED_CLOCK,
  WORKSHOP_DECISION_SCENARIOS,
  createWorkshopFixture,
  validateResolutionAgainstScenario,
  type DecisionScenario,
  type WorkshopDecisionFixture,
} from "./resolution-contract-fixtures.ts";

const C = RESOLUTION_FIXED_CLOCK;
const R = RESOLUTION_COVERAGE_REVISIONS;
const fixtures = {
  "separate-scopes": createWorkshopFixture("separate-scopes"),
  "same-scope": createWorkshopFixture("same-scope"),
} as const;

const engines: CortexEngine[] = [];
const tempDirs: string[] = [];
afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function scenarioById(id: string): DecisionScenario {
  const found = WORKSHOP_DECISION_SCENARIOS.find((entry) => entry.id === id);
  if (!found) throw new Error(`missing scenario ${id}`);
  return found;
}

function beliefIdsForScenario(id: string): string[] {
  const base = ["belief-default-2h", "belief-request-alpha-6h"];
  const withGrant = [...base, "belief-grant-alpha-4h"];
  switch (id) {
    case "default-with-request":
      return base;
    case "grant-alpha-inside-window":
    case "late-approval-before-recorded":
    case "late-approval-after-recorded":
    case "grant-valid-start-boundary":
    case "future-grant":
    case "grant-just-before-expiry":
    case "exact-expiry":
      return withGrant;
    case "revocation-just-before":
    case "revocation-effective-exact":
    case "revocation-late-recorded":
      return [...withGrant, "belief-revoke-alpha-4h"];
    case "replacement-before-its-interval":
    case "replacement-during-its-interval":
    case "replacement-after-its-interval":
      return [...withGrant, "belief-grant-alpha-3h-replacement"];
    case "conflicting-grants":
    case "conflicting-grants-budget-downgrade":
      return [...withGrant, "belief-grant-alpha-5h-conflict"];
    case "default-beta-with-alpha-grant":
      return [
        "belief-default-2h",
        "belief-request-beta-6h",
        "belief-request-alpha-6h",
        "belief-grant-alpha-4h",
      ];
    case "ambiguous-subject":
      return ["belief-default-2h", "belief-request-alpha-6h"];
    case "forgotten-sole-approval":
      return withGrant;
    case "interrupted-sync":
    case "register-overflow":
      return base;
    case "hidden-proof-output-limit":
    case "hidden-proof-filter":
      return withGrant;
    case "permission-change":
      return withGrant;
    case "no-visible-material":
      return [];
    case "general-handbook-visibility":
      return ["belief-default-2h"];
    case "denied-request-default":
      return [...base, "belief-request-beta-6h", "belief-deny-beta-request"];
    case "private-six-not-exception":
      return [...base, "belief-grant-alpha-6h-private"];
    case "other-setting-grant-not-exception":
      return [...base, "belief-grant-alpha-4h-other-setting"];
    case "self-approved-six":
      return [...base, "belief-grant-alpha-6h-self-approved"];
    case "unauthorized-approver-six":
      return [...base, "belief-grant-alpha-6h-unauthorized"];
    case "unreviewed-import-six":
      return [...base, "belief-grant-alpha-6h-imported"];
    default:
      throw new Error(`unmapped scenario ${id}`);
  }
}

interface SeededScenario {
  engine: CortexEngine;
  request: RecallRequest;
  fixture: WorkshopDecisionFixture;
  keypairs: Map<string, PrincipalKeypair>;
  recorder: PrincipalKeypair;
  setClock: (value: number) => void;
}

async function seedWorkshopScenario(
  id: string,
  variant: "separate-scopes" | "same-scope",
): Promise<SeededScenario> {
  const fixture = fixtures[variant];
  const scenario = scenarioById(id);
  let clock = C.handbookRecorded;
  const engine = new CortexEngine({ now: () => clock });
  engines.push(engine);

  const keypairs = new Map<string, PrincipalKeypair>();
  const recorder = generateKeypair("human:a12-recorder", "human");
  engine.registerPrincipal(recorder);
  keypairs.set(recorder.principalId, recorder);
  for (const [principalId, kind] of Object.entries(fixture.principalKinds)) {
    const keypair = generateKeypair(principalId, kind);
    engine.registerPrincipal(keypair);
    keypairs.set(principalId, keypair);
  }

  const permissionIssue = id === "permission-change";
  const coverageIssue = id === "forgotten-sole-approval" || id === "interrupted-sync";
  const alphaConfig: ResolutionRegisterConfig = {
    sourceId: "register-alpha",
    settings: [scenario.request.setting],
    subjects: ["project:alpha"],
    method: "register",
    revision: R.alphaRegister,
    revisions: [
      { revision: R.alphaRegisterBeforeApproval, from: 0 },
      { revision: R.alphaRegister, from: C.grantValidFrom },
    ],
    ...(coverageIssue ? { partialSync: true, feedState: "partial" as const } : {}),
    ...(permissionIssue && variant === "same-scope" ? { authorized: false } : {}),
    authorized: permissionIssue && variant === "same-scope" ? false : true,
    configured: true,
  };
  const betaConfig: ResolutionRegisterConfig = {
    sourceId: "register-beta",
    settings: [scenario.request.setting],
    subjects: ["project:beta"],
    method: "register",
    revision: R.betaRegister,
    authorized: true,
    configured: true,
  };
  const snapshotSigner = keypairs.get(fixture.principals.approver) as PrincipalKeypair;
  const snapshotSigned = signCoverageSnapshot(
    {
      scopeId: fixture.scopes.handbook,
      subject: "workshop",
      setting: scenario.request.setting,
      registerId: "handbook-snapshot",
      revision: R.handbookSnapshot,
      coveredFrom: C.handbookValidFrom,
      coveredUntil: C.handbookSnapshotCoveredTo,
      recordHashes: [],
      exhaustive: true,
    },
    snapshotSigner,
  );
  const snapshotConfig: ResolutionRegisterConfig = {
    sourceId: "handbook-snapshot",
    scopeId: snapshotSigned.scopeId,
    settings: [scenario.request.setting],
    subjects: ["workshop"],
    method: "snapshot",
    revision: R.handbookSnapshot,
    coveredFrom: C.handbookValidFrom,
    coveredTo: C.handbookSnapshotCoveredTo,
    coveredUntil: C.handbookSnapshotCoveredTo,
    exhaustive: true,
    signed: snapshotSigned.signed,
    payloadHash: snapshotSigned.payloadHash,
    signerPrincipalId: snapshotSigned.signerPrincipalId,
    signature: snapshotSigned.signature,
    recordHashes: [...snapshotSigned.recordHashes],
    authorized: true,
    configured: true,
  };
  const registersByScope = new Map<string, ResolutionRegisterConfig[]>();
  if (variant === "same-scope") {
    registersByScope.set(fixture.scopes.handbook, [alphaConfig, betaConfig, snapshotConfig]);
  } else {
    registersByScope.set(fixture.scopes.handbook, [snapshotConfig]);
    registersByScope.set(fixture.scopes.alphaRegister, [alphaConfig]);
    registersByScope.set(fixture.scopes.betaRegister, [betaConfig]);
  }

  const primaryScope = fixture.scopes.all[0] as string;
  for (const scopeId of fixture.scopes.all) {
    engine.createScope(
      {
        id: scopeId,
        name: scopeId,
        kind: "private",
        ...(scopeId === primaryScope ? { resolutionPolicies: [fixture.policy] } : {}),
        ...(registersByScope.has(scopeId)
          ? { resolutionRegisters: registersByScope.get(scopeId) }
          : {}),
      },
      recorder,
    );
  }

  const beliefIds = beliefIdsForScenario(id);
  if (id === "register-overflow") {
    // 33 additional active requests overflow the 32-event exact lookup.
  }
  const beliefs = beliefIds.map((beliefId) => {
    const belief = fixture.beliefs[beliefId];
    if (!belief) throw new Error(`missing fixture belief ${beliefId}`);
    return belief;
  });

  // Evidence metadata mirrors the signed statement coordinates.
  const evidenceMeta = new Map<string, { role: string; subject: string; setting: string }>();
  const evidenceIntegrity = new Map<string, string>();
  for (const belief of beliefs) {
    for (const parent of belief.parents) {
      evidenceMeta.set(parent.evidenceId, {
        role: belief.statement.role,
        subject: belief.statement.subject,
        setting: belief.statement.setting,
      });
      evidenceIntegrity.set(parent.evidenceId, belief.integrity);
    }
  }
  const evidenceIds = [...new Set(beliefs.flatMap((belief) => belief.parents.map((p) => p.evidenceId)))];
  for (const evidenceId of evidenceIds) {
    const evidence = fixture.evidence[evidenceId];
    if (!evidence) throw new Error(`missing fixture evidence ${evidenceId}`);
    const meta = evidenceMeta.get(evidenceId);
    clock = evidence.recordedAt;
    await engine.recordEvidence(
      {
        scopeId: evidence.scopeId,
        content: evidence.content,
        sourceUri: evidence.sourceUri,
        sourceClass: evidence.sourceClass,
        evidenceId: evidence.id,
        validAt: evidence.validAt,
        recordedAt: evidence.recordedAt,
        retrievedAt: evidence.recordedAt,
        cryptoShred: false,
        integrity: (evidenceIntegrity.get(evidenceId) ?? "trusted_human") as never,
        metadata: meta ? { ...meta } : {},
      },
      recorder,
    );
  }

  // Extra overflow register events.
  if (id === "register-overflow") {
    const scopeId = fixture.scopes.alphaRegister;
    for (let index = 1; index <= 33; index += 1) {
      const evidenceId = `ev-overflow-request-${index}`;
      const content = `Project Alpha overflow request ${index} for 6 hours.`;
      const statement = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: `request:project-alpha:overflow:${index}`,
        role: "request" as const,
        subject: "project:alpha",
        setting: "workshop-reservation",
        value: "6",
        unit: "hours",
        validAt: C.requestRecorded,
      };
      clock = C.requestRecorded;
      await engine.recordEvidence(
        {
          scopeId,
          content,
          sourceUri: `cortex://register/alpha/requests/overflow-${index}`,
          sourceClass: "request",
          evidenceId,
          validAt: statement.validAt,
          recordedAt: C.requestRecorded,
          retrievedAt: C.requestRecorded,
          cryptoShred: false,
          integrity: "trusted_human",
          metadata: {
            role: "request",
            subject: statement.subject,
            setting: statement.setting,
          },
        },
        recorder,
      );
      await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: `${statement.subject}#${statement.setting}`,
          content: decisionContent(statement),
          derivedFrom: [evidenceId],
          quotes: [content],
          validAt: statement.validAt,
          beliefId: `belief-overflow-request-${index}`,
          metadata: {
            role: "request",
            subject: statement.subject,
            setting: statement.setting,
          },
        },
        keypairs.get(fixture.principals.author) as PrincipalKeypair,
      );
    }
  }

  // Signed decision beliefs in fixture recorded order.
  const ordered = beliefs.slice().sort((a, b) => a.recordedAt - b.recordedAt);
  const asserted = new Map<string, { id: string; payloadHash: string }>();
  for (const belief of ordered) {
    clock = belief.recordedAt;
    const author = keypairs.get(belief.authorPrincipalId) as PrincipalKeypair;
    const record = await engine.assertBelief(
      {
        scopeId: belief.scopeId,
        kind: belief.kind,
        claimKey: belief.claimKey,
        content: belief.content,
        derivedFrom: belief.derivedFrom,
        quotes: belief.parents.map((parent) => parent.quote),
        validAt: belief.validAt,
        ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
        beliefId: belief.id,
        metadata: {
          ...(belief.metadata ?? {}),
          ...(belief.imported ? { imported: true } : {}),
        },
      },
      author,
    );
    asserted.set(belief.id, { id: record.id, payloadHash: record.payloadHash });
  }
  for (const belief of ordered) {
    if (!belief.approval) continue;
    const signer = keypairs.get(belief.approval.signedBy);
    if (!signer) continue;
    if (signer.kind !== "human" && signer.kind !== "curator") continue;
    const record = asserted.get(belief.id);
    if (!record) continue;
    clock = belief.approval.createdAt;
    engine.approveBelief(record.id, record.payloadHash, signer);
  }

  if (id === "forgotten-sole-approval") {
    clock = C.queryValidInside;
    engine.forget(
      {
        scopeId: fixture.evidence["ev-grant-alpha-4h"]!.scopeId,
        evidenceId: "ev-grant-alpha-4h",
        reason: "forgotten-sole-approval",
      },
      recorder,
    );
  }

  const scopes =
    id === "general-handbook-visibility" || id === "permission-change"
      ? [fixture.scopes.handbook]
      : fixture.scopes.all;
  const request: RecallRequest = {
    ...(scopes.length === 1 ? { scopeId: scopes[0] } : { scopeIds: [...scopes] }),
    query: "How long can I reserve the workshop?",
    k: id === "conflicting-grants-budget-downgrade" ? 2 : 8,
    maxTokens: id === "hidden-proof-output-limit" ? 25 : 2000,
    asOfValid: scenario.asOfValid,
    asOfRecorded: scenario.asOfRecorded,
    resolution: scenario.request,
    ...(id === "hidden-proof-filter"
      ? {
          sourceFilter: {
            include: [],
            exclude: ["cortex://register/alpha/grants/"],
          },
        }
      : {}),
  };
  clock = scenario.asOfRecorded;
  return {
    engine,
    request,
    fixture,
    keypairs,
    recorder,
    setClock: (value: number) => {
      clock = value;
    },
  };
}

describe("a12 real engine truth table", () => {
  for (const variant of ["separate-scopes", "same-scope"] as const) {
    test(`all 32 §52 scenarios resolve on real CortexEngine (${variant})`, async () => {
      for (const scenario of WORKSHOP_DECISION_SCENARIOS) {
        const { engine, request } = await seedWorkshopScenario(scenario.id, variant);
        const response = await engine.recall(request);
        const resolution = response.resolution;
        expect(resolution).toBeDefined();
        expect(resolution?.schema).toBe(RESOLUTION_SCHEMA);
        expect(resolution?.instruction).toBe(false);
        expect(response.instruction).toBe(false);
        expect(validateResolution(resolution)).toEqual([]);
        const issues = validateResolutionAgainstScenario(scenario, resolution);
        expect({ scenario: scenario.id, issues }).toEqual({ scenario: scenario.id, issues: [] });
        if (resolution?.state === "unknown") {
          expect(response.status).toBe("nothing_known");
          expect(response.items).toEqual([]);
          expect(resolution.basis).toEqual([]);
          expect(resolution.alternatives).toEqual([]);
          expect(resolution.conclusion).toBeUndefined();
        }
        if (resolution?.state === "supported") {
          expect(resolution.conclusion).toBeDefined();
          expect(resolution.basis.length).toBeGreaterThan(0);
          expect(resolution.coverage?.revision).toBeTruthy();
          expect(response.status).toBe("ok");
        }
        if (resolution?.state === "contested") {
          expect(resolution.conclusion).toBeUndefined();
          expect(resolution.alternatives.length).toBeGreaterThanOrEqual(2);
        }
        if (resolution?.reason === "authorized_grant") {
          expect(
            resolution.basis.some((ref) => typeof ref.approvalAuditHash === "string"),
          ).toBe(true);
        }
      }
    });
  }

  test("default with mere request, A grant vs B default, and scope-local coverage revisions", async () => {
    for (const variant of ["separate-scopes", "same-scope"] as const) {
      const a = await seedWorkshopScenario("grant-alpha-inside-window", variant);
      const aResponse = await a.engine.recall(a.request);
      expect(aResponse.resolution?.state).toBe("supported");
      expect(aResponse.resolution?.reason).toBe("authorized_grant");
      expect(aResponse.resolution?.conclusion).toMatchObject({ value: "4", unit: "hours" });
      expect(aResponse.resolution?.coverage).toMatchObject({
        method: "register",
        revision: R.alphaRegister,
      });
      const approvalHash = aResponse.resolution?.basis.find((ref) => ref.approvalAuditHash)
        ?.approvalAuditHash;
      expect(approvalHash).toMatch(/^[0-9a-f]{64}$/);
      expect(
        a.engine.listAuditEntries().some((entry) => entry.entryHash === approvalHash),
      ).toBe(true);

      const b = await seedWorkshopScenario("default-beta-with-alpha-grant", variant);
      const bResponse = await b.engine.recall(b.request);
      expect(bResponse.resolution?.state).toBe("supported");
      expect(bResponse.resolution?.reason).toBe("applicable_default");
      expect(bResponse.resolution?.conclusion).toMatchObject({ value: "2", unit: "hours" });
      expect(bResponse.resolution?.coverage).toMatchObject({
        method: "register",
        revision: R.betaRegister,
      });

      for (const id of [
        "private-six-not-exception",
        "other-setting-grant-not-exception",
        "self-approved-six",
        "unauthorized-approver-six",
        "unreviewed-import-six",
        "denied-request-default",
      ]) {
        const seeded = await seedWorkshopScenario(id, variant);
        const response = await seeded.engine.recall(seeded.request);
        expect({ id, state: response.resolution?.state }).toEqual({ id, state: "supported" });
        expect({ id, reason: response.resolution?.reason }).toEqual({
          id,
          reason: "applicable_default",
        });
        expect({ id, value: response.resolution?.conclusion?.value }).toEqual({
          id,
          value: "2",
        });
      }
    }
  });

  test("general handbook snapshot coverage and personal register coverage stay distinct", async () => {
    for (const variant of ["separate-scopes", "same-scope"] as const) {
      const general = await seedWorkshopScenario("general-handbook-visibility", variant);
      const response = await general.engine.recall(general.request);
      expect(response.resolution?.state).toBe("supported");
      expect(response.resolution?.reason).toBe("applicable_default");
      expect(response.resolution?.coverage).toEqual({
        method: "snapshot",
        revision: R.handbookSnapshot,
      });
      expect(response.resolution?.conclusion).toMatchObject({ value: "2", unit: "hours" });
    }
  });

  test("concurrent forget between lookup and final recheck retries and withholds stale value", async () => {
    for (const variant of ["separate-scopes", "same-scope"] as const) {
      const seeded = await seedWorkshopScenario("grant-alpha-inside-window", variant);
      const grantEvidenceId = "ev-grant-alpha-4h";
      let fired = false;
      const response = await seeded.engine.recall({
        ...seeded.request,
        resolution: {
          ...scenarioById("grant-alpha-inside-window").request,
          options: {
            hooks: {
              beforeRecheck: (attempt) => {
                if (attempt !== 0 || fired) return;
                fired = true;
                seeded.engine.forget(
                  {
                    scopeId: seeded.fixture.evidence[grantEvidenceId]!.scopeId,
                    evidenceId: grantEvidenceId,
                    reason: "concurrent-forget",
                  },
                  seeded.recorder,
                );
              },
            },
          },
        },
      });
      expect(fired).toBe(true);
      expect(response.resolution?.state).not.toBe("supported");
      expect(response.resolution?.conclusion).toBeUndefined();
      const serialized = canonicalize({
        resolution: response.resolution,
        items: response.items,
      });
      expect(serialized).not.toContain(grantEvidenceId);
      expect(serialized).not.toContain("four-hour workshop reservation");
    }
  });

  test("concurrent correction (new conflicting approval) retries to contested, never stale", async () => {
    for (const variant of ["separate-scopes", "same-scope"] as const) {
      const seeded = await seedWorkshopScenario("grant-alpha-inside-window", variant);
      const alphaScope = seeded.fixture.scopes.alphaRegister;
      const conflictEvidence = seeded.fixture.evidence["ev-grant-alpha-5h-conflict"]!;
      const conflictBelief = seeded.fixture.beliefs["belief-grant-alpha-5h-conflict"]!;
      const approver = seeded.keypairs.get(seeded.fixture.principals.approver) as PrincipalKeypair;
      const secondApprover = seeded.keypairs.get(
        seeded.fixture.principals.secondApprover,
      ) as PrincipalKeypair;
      const author = seeded.keypairs.get(seeded.fixture.principals.author) as PrincipalKeypair;
      const grantA = seeded.engine.getBelief("belief-grant-alpha-4h")!;
      // Pre-record the correction once (so the hook can approve it
      // synchronously) with signed content but no approval audit yet.
      seeded.setClock(conflictBelief.recordedAt);
      await seeded.engine.recordEvidence(
        {
          scopeId: conflictBelief.scopeId,
          content: conflictEvidence.content,
          sourceUri: conflictEvidence.sourceUri,
          sourceClass: conflictEvidence.sourceClass,
          evidenceId: conflictEvidence.id,
          validAt: conflictEvidence.validAt,
          recordedAt: conflictEvidence.recordedAt,
          retrievedAt: conflictEvidence.recordedAt,
          cryptoShred: false,
          integrity: "trusted_human",
          metadata: {
            role: "grant",
            subject: "project:alpha",
            setting: "workshop-reservation",
          },
        },
        seeded.recorder,
      );
      const conflict = await seeded.engine.assertBelief(
        {
          scopeId: conflictBelief.scopeId,
          kind: conflictBelief.kind,
          claimKey: conflictBelief.claimKey,
          content: conflictBelief.content,
          derivedFrom: conflictBelief.derivedFrom,
          quotes: conflictBelief.parents.map((parent) => parent.quote),
          validAt: conflictBelief.validAt,
          ...(conflictBelief.invalidAt !== undefined
            ? { invalidAt: conflictBelief.invalidAt }
            : {}),
          beliefId: conflictBelief.id,
        },
        author,
      );
      // The conflicting assertion flips the accepted grant to contested;
      // restore grant A's signed acceptance so the baseline is supported 4h.
      seeded.setClock(C.grantRecorded);
      seeded.engine.approveBelief(grantA.id, grantA.payloadHash, approver);
      seeded.setClock(C.queryValidInside);
      let fired = false;
      const response = await seeded.engine.recall({
        ...seeded.request,
        resolution: {
          ...scenarioById("grant-alpha-inside-window").request,
          options: {
            hooks: {
              beforeRecheck: (attempt) => {
                if (attempt !== 0 || fired) return;
                fired = true;
                seeded.setClock(C.queryValidInside);
                seeded.engine.approveBelief(
                  conflict.id,
                  conflict.payloadHash,
                  secondApprover,
                );
              },
            },
          },
        },
      });
      expect(fired).toBe(true);
      expect(response.resolution?.state).toBe("contested");
      expect(response.resolution?.conclusion).toBeUndefined();
      expect(response.resolution?.alternatives.length).toBeGreaterThanOrEqual(2);
    }
  });

  test("forbidden explicit scope fails closed with generic scope_forbidden", async () => {
    const engine = new CortexEngine({ now: () => C.queryValidInside });
    engines.push(engine);
    const human = generateKeypair("human:a12-scope", "human");
    engine.registerPrincipal(human);
    const policy: ResolutionAuthorityPolicy = {
      schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
      revision: "scope-policy@1",
      effectiveFrom: 0,
      issuedAt: 0,
      settings: [
        {
          setting: "workshop-reservation",
          defaultSourceScopes: ["scope:a"],
          registerSourceScopes: ["scope:a"],
          decisionScopes: ["scope:a"],
          decisionMakerPrincipalIds: [human.principalId],
        },
      ],
    };
    engine.createScope(
      { id: "scope:a", name: "a", kind: "private", resolutionPolicies: [policy] },
      human,
    );
    engine.createScope({ id: "scope:b", name: "b", kind: "private" }, human);
    for (const scopeId of ["scope:b", "scope:missing"]) {
      let caught: unknown;
      try {
        await engine.recall({
          scopeId,
          query: "How long can I reserve?",
          asOfValid: C.queryValidInside,
          asOfRecorded: C.queryValidInside,
          resolution: { subject: "project:alpha", setting: "workshop-reservation" },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught instanceof CortexError).toBe(true);
      expect((caught as CortexError).code).toBe("scope_forbidden");
      expect((caught as CortexError).message).not.toContain(scopeId);
      expect((caught as CortexError).details).toBeUndefined();
    }
    // Ordinary explicit unknown scope keeps the pre-existing error vocabulary.
    await expect(
      engine.recall({ scopeId: "scope:missing", query: "x" }),
    ).rejects.toMatchObject({ code: "scope.not_found" });
  });

  test("omitted resolution preserves ordinary recall byte-for-byte and resolution reads write nothing", async () => {
    const engine = new CortexEngine({ now: () => C.queryValidInside });
    engines.push(engine);
    const human = generateKeypair("human:a12-ordinary", "human");
    engine.registerPrincipal(human);
    const scopeId = "scope:a12-ordinary";
    const policy: ResolutionAuthorityPolicy = {
      schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
      revision: "ordinary-policy@1",
      effectiveFrom: 0,
      issuedAt: 0,
      settings: [
        {
          setting: "workshop-reservation",
          defaultSourceScopes: [scopeId],
          registerSourceScopes: [scopeId],
          decisionScopes: [scopeId],
          decisionMakerPrincipalIds: [human.principalId],
        },
      ],
    };
    engine.createScope(
      {
        id: scopeId,
        name: "ordinary",
        kind: "team",
        resolutionPolicies: [policy],
        resolutionRegisters: [
          {
            settings: ["workshop-reservation"],
            revision: "register-ordinary-r1",
            method: "register",
          },
        ],
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        content: "Workshop reservations last at most 2 hours.",
        sourceUri: "cortex://handbook/ordinary",
        sourceClass: "handbook",
        evidenceId: "ev-ordinary",
        cryptoShred: false,
        metadata: { subject: "*", setting: "workshop-reservation", role: "default" },
      },
      human,
    );
    const ordinaryFirst = await engine.recall({
      scopeId,
      query: "how long can I reserve the workshop",
      k: 5,
    });
    expect("resolution" in ordinaryFirst).toBe(false);
    expect("resolutionSubject" in ordinaryFirst).toBe(false);
    expect("resolutionTelemetry" in ordinaryFirst).toBe(false);
    const auditBefore = engine.listAuditEntries().length;
    const resolution = await engine.recall({
      scopeId,
      query: "how long can I reserve the workshop",
      k: 5,
      asOfValid: C.queryValidInside,
      asOfRecorded: C.queryValidInside,
      resolution: { subject: "project:alpha", setting: "workshop-reservation" },
    });
    expect(resolution.resolution?.state).toBe("unknown");
    const auditAfter = engine.listAuditEntries().length;
    expect(auditAfter).toBe(auditBefore);
    const ordinarySecond = await engine.recall({
      scopeId,
      query: "how long can I reserve the workshop",
      k: 5,
    });
    const comparable = (response: RecallResponse) => ({
      status: response.status,
      items: response.items,
      watchDeltas: response.watchDeltas,
      fencedContext: response.fencedContext,
      instruction: response.instruction,
      abstentionReason: response.abstentionReason,
      scopesQueried: response.scopesQueried,
      scopeFacets: response.scopeFacets,
      stats: {
        scopeId: response.stats.scopeId,
        query: response.stats.query,
        k: response.stats.k,
        returned: response.stats.returned,
        abstained: response.stats.abstained,
        fusedCandidates: response.stats.fusedCandidates,
        usedTokens: response.stats.usedTokens,
      },
    });
    expect(comparable(ordinarySecond)).toEqual(comparable(ordinaryFirst));
  });

  test("tiny budget yields unknown/nothing_known with empty items; mixed value/unit quote does not entail", async () => {
    const fixture = fixtures["separate-scopes"];
    const { engine, request } = await seedWorkshopScenario("grant-alpha-inside-window", "separate-scopes");
    const tiny = await engine.recall({ ...request, maxTokens: 3, k: 5 });
    expect(tiny.resolution?.state).toBe("unknown");
    expect(tiny.status).toBe("nothing_known");
    expect(tiny.items).toEqual([]);
    expect(tiny.resolution?.conclusion).toBeUndefined();
    expect(validateResolution(tiny.resolution)).toEqual([]);

    // Mixed measurement: a single span must bind value+unit, never tokens
    // split across a different measurement ("4 days; 2 hours" != 4 hours).
    const mixed = new CortexEngine({ now: () => C.queryValidInside });
    engines.push(mixed);
    const human = generateKeypair("human:a12-mixed", "human");
    const approver = generateKeypair("human:a12-approver", "human");
    const author = generateKeypair("agent:a12-author", "agent");
    mixed.registerPrincipal(human);
    mixed.registerPrincipal(approver);
    mixed.registerPrincipal(author);
    const scopeId = "scope:mixed";
    const policy: ResolutionAuthorityPolicy = {
      schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
      revision: "mixed-policy@1",
      effectiveFrom: 0,
      issuedAt: 0,
      settings: [
        {
          setting: "workshop-reservation",
          defaultSourceScopes: [scopeId],
          registerSourceScopes: [scopeId],
          decisionScopes: [scopeId],
          decisionMakerPrincipalIds: [approver.principalId],
        },
      ],
    };
    mixed.createScope(
      {
        id: scopeId,
        name: "mixed",
        kind: "private",
        resolutionPolicies: [policy],
        resolutionRegisters: [
          { settings: ["workshop-reservation"], revision: "mixed-r1", method: "register" },
        ],
      },
      human,
    );
    const record = async (id: string, content: string, role: string) => {
      await mixed.recordEvidence(
        {
          scopeId,
          content,
          sourceUri: `cortex://mixed/${id}`,
          sourceClass: role,
          evidenceId: id,
          validAt: C.handbookValidFrom,
          recordedAt: C.handbookRecorded,
          cryptoShred: false,
          metadata: { subject: role === "default" ? "*" : "project:alpha", setting: "workshop-reservation", role },
        },
        human,
      );
    };
    await record("ev-mixed-default", "Workshop reservations last at most 2 hours.", "default");
    await record(
      "ev-mixed-grant",
      "Approved for 4 days; 2 hours requested for project alpha.",
      "grant",
    );
    const defaultStatement = {
      schema: DECISION_STATEMENT_SCHEMA,
      reference: "mixed-default",
      role: "default" as const,
      subject: "*",
      setting: "workshop-reservation",
      value: "2",
      unit: "hours",
      validAt: C.handbookValidFrom,
    };
    const grantStatement = {
      schema: DECISION_STATEMENT_SCHEMA,
      reference: "mixed-grant",
      role: "grant" as const,
      subject: "project:alpha",
      setting: "workshop-reservation",
      value: "4",
      unit: "hours",
      validAt: C.handbookValidFrom,
    };
    await mixed.assertBelief(
      {
        scopeId,
        kind: "procedure",
        claimKey: "*#workshop-reservation",
        content: decisionContent(defaultStatement),
        derivedFrom: ["ev-mixed-default"],
        quotes: ["Workshop reservations last at most 2 hours."],
        validAt: C.handbookValidFrom,
        beliefId: "belief-mixed-default",
      },
      human,
    );
    const grant = await mixed.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "project:alpha#workshop-reservation",
        content: decisionContent(grantStatement),
        derivedFrom: ["ev-mixed-grant"],
        quotes: ["Approved for 4 days; 2 hours requested for project alpha."],
        validAt: C.handbookValidFrom,
        beliefId: "belief-mixed-grant",
      },
      author,
    );
    mixed.approveBelief(grant.id, grant.payloadHash, approver);
    const mixedResponse = await mixed.recall({
      scopeId,
      query: "how long can project alpha reserve the workshop",
      asOfValid: C.queryValidInside,
      asOfRecorded: C.queryValidInside,
      resolution: { subject: "project:alpha", setting: "workshop-reservation" },
    });
    expect(mixedResponse.resolution?.state).toBe("supported");
    expect(mixedResponse.resolution?.reason).toBe("applicable_default");
    expect(mixedResponse.resolution?.conclusion).toMatchObject({ value: "2", unit: "hours" });
  });

  test("ablation switches, telemetry and deadline propagation behave without changing defaults", async () => {
    const { engine, request } = await seedWorkshopScenario(
      "grant-alpha-inside-window",
      "separate-scopes",
    );
    const baseline = await engine.recall(request);
    expect(baseline.resolution?.state).toBe("supported");
    expect(baseline.resolutionTelemetry?.contentFree).toBe(true);
    expect(baseline.resolutionTelemetry?.schema).toBe("cortex/resolution-fetch-telemetry@1");

    const noTelemetry = await engine.recall({
      ...request,
      resolution: {
        ...scenarioById("grant-alpha-inside-window").request,
        options: { ablation: { telemetry: false } },
      },
    });
    expect(noTelemetry.resolution?.state).toBe("supported");
    expect(noTelemetry.resolutionTelemetry).toBeUndefined();

    const noExact = await engine.recall({
      ...request,
      resolution: {
        ...scenarioById("grant-alpha-inside-window").request,
        options: { ablation: { exactLookup: false } },
      },
    });
    expect(noExact.resolution?.state).toBe("partial");
    expect(noExact.resolution?.reason).toBe("incomplete_coverage");
    expect(noExact.resolution?.conclusion).toBeUndefined();

    const pastDeadline = await engine.recall({
      ...request,
      resolution: {
        ...scenarioById("grant-alpha-inside-window").request,
        options: { deadlineAt: 0 },
      },
    });
    expect(pastDeadline.resolution?.state).toBe("unknown");
    expect(pastDeadline.resolution?.conclusion).toBeUndefined();
  });

  test("restart/DB reopen after forgetting the sole approval keeps partial context and zero erased bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "a12-resolution-restart-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "cortex.db");
    let clock = C.handbookRecorded;
    const engine = new CortexEngine({ dbPath, now: () => clock });
    const human = generateKeypair("human:a12-restart", "human");
    const approver = generateKeypair("human:a12-restart-approver", "human");
    const author = generateKeypair("agent:a12-restart-author", "agent");
    engine.registerPrincipal(human);
    engine.registerPrincipal(approver);
    engine.registerPrincipal(author);
    const handbookScope = "scope:restart-handbook";
    const registerScope = "scope:restart-register";
    const policy: ResolutionAuthorityPolicy = {
      schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
      revision: "restart-policy@1",
      effectiveFrom: 0,
      issuedAt: 0,
      settings: [
        {
          setting: "workshop-reservation",
          defaultSourceScopes: [handbookScope],
          registerSourceScopes: [registerScope],
          decisionScopes: [registerScope],
          decisionMakerPrincipalIds: [approver.principalId],
        },
      ],
    };
    engine.createScope(
      {
        id: handbookScope,
        name: handbookScope,
        kind: "private",
        resolutionPolicies: [policy],
      },
      human,
    );
    engine.createScope(
      {
        id: registerScope,
        name: registerScope,
        kind: "private",
        resolutionRegisters: [
          {
            settings: ["workshop-reservation"],
            revision: "restart-register-r1",
            method: "register",
          },
        ],
      },
      human,
    );
    clock = C.handbookRecorded;
    await engine.recordEvidence(
      {
        scopeId: handbookScope,
        content: "Workshop reservations last at most 2 hours.",
        sourceUri: "cortex://restart/handbook",
        sourceClass: "handbook",
        evidenceId: "ev-restart-default",
        validAt: C.handbookValidFrom,
        recordedAt: C.handbookRecorded,
        cryptoShred: false,
        metadata: { subject: "*", setting: "workshop-reservation", role: "default" },
      },
      human,
    );
    clock = C.requestRecorded;
    await engine.recordEvidence(
      {
        scopeId: registerScope,
        content: "Project Alpha requests a six-hour workshop reservation (6 hours).",
        sourceUri: "cortex://restart/request",
        sourceClass: "request",
        evidenceId: "ev-restart-request",
        validAt: C.requestRecorded,
        recordedAt: C.requestRecorded,
        cryptoShred: true,
        metadata: { subject: "project:alpha", setting: "workshop-reservation", role: "request" },
      },
      human,
    );
    clock = C.grantRecorded;
    await engine.recordEvidence(
      {
        scopeId: registerScope,
        content:
          "The facilities lead approves a four-hour workshop reservation (4 hours) for Project Alpha from 12 January 2026 10:00 UTC until 16 January 2026 17:00 UTC.",
        sourceUri: "cortex://restart/grant",
        sourceClass: "grant",
        evidenceId: "ev-restart-grant",
        validAt: C.grantValidFrom,
        recordedAt: C.grantRecorded,
        cryptoShred: true,
        metadata: {
          subject: "project:alpha",
          setting: "workshop-reservation",
          role: "grant",
        },
      },
      human,
    );
    const defaultStatement = {
      schema: DECISION_STATEMENT_SCHEMA,
      reference: "restart-default",
      role: "default" as const,
      subject: "*",
      setting: "workshop-reservation",
      value: "2",
      unit: "hours",
      validAt: C.handbookValidFrom,
    };
    const requestStatement = {
      schema: DECISION_STATEMENT_SCHEMA,
      reference: "restart-request",
      role: "request" as const,
      subject: "project:alpha",
      setting: "workshop-reservation",
      value: "6",
      unit: "hours",
      validAt: C.requestRecorded,
    };
    const grantStatement = {
      schema: DECISION_STATEMENT_SCHEMA,
      reference: "restart-grant",
      role: "grant" as const,
      subject: "project:alpha",
      setting: "workshop-reservation",
      value: "4",
      unit: "hours",
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
    };
    clock = C.handbookRecorded;
    await engine.assertBelief(
      {
        scopeId: handbookScope,
        kind: "procedure",
        claimKey: "*#workshop-reservation",
        content: decisionContent(defaultStatement),
        derivedFrom: ["ev-restart-default"],
        quotes: ["Workshop reservations last at most 2 hours."],
        validAt: C.handbookValidFrom,
        beliefId: "belief-restart-default",
      },
      human,
    );
    clock = C.requestRecorded;
    await engine.assertBelief(
      {
        scopeId: registerScope,
        kind: "fact",
        claimKey: "project:alpha#workshop-reservation",
        content: decisionContent(requestStatement),
        derivedFrom: ["ev-restart-request"],
        quotes: ["Project Alpha requests a six-hour workshop reservation (6 hours)."],
        validAt: C.requestRecorded,
        beliefId: "belief-restart-request",
      },
      author,
    );
    clock = C.grantRecorded;
    const grantBelief = await engine.assertBelief(
      {
        scopeId: registerScope,
        kind: "fact",
        claimKey: "project:alpha#workshop-reservation",
        content: decisionContent(grantStatement),
        derivedFrom: ["ev-restart-grant"],
        quotes: [
          "The facilities lead approves a four-hour workshop reservation (4 hours) for Project Alpha from 12 January 2026 10:00 UTC until 16 January 2026 17:00 UTC.",
        ],
        validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo,
        beliefId: "belief-restart-grant",
      },
      author,
    );
    clock = C.grantRecorded;
    const approval = engine.approveBelief(grantBelief.id, grantBelief.payloadHash, approver);
    clock = C.queryValidInside;
    engine.forget(
      { scopeId: registerScope, evidenceId: "ev-restart-grant", reason: "forgotten" },
      human,
    );
    expect(engine.getEvidence("ev-restart-grant")?.content).toBeNull();
    engine.close();
    const reopened = new CortexEngine({ dbPath, now: () => C.queryValidInside });
    engines.push(reopened);
    const response: RecallResponse = await reopened.recall({
      scopeIds: [handbookScope, registerScope],
      query: "How long can project alpha reserve the workshop?",
      k: 8,
      maxTokens: 2000,
      asOfValid: C.queryValidInside,
      asOfRecorded: C.queryValidInside,
      resolution: { subject: "project:alpha", setting: "workshop-reservation" },
    });
    expect(response.resolution?.state).toBe("partial");
    expect(response.resolution?.conclusion).toBeUndefined();
    expect(response.resolution?.basis.length).toBeGreaterThan(0);
    expect(response.resolution?.missing).toContain("coverage");
    const serialized = canonicalize({ resolution: response.resolution, items: response.items });
    expect(serialized).not.toContain("ev-restart-grant");
    expect(serialized).not.toContain("belief-restart-grant");
    expect(serialized).not.toContain(approval.auditHash);
    expect(serialized).not.toContain("four-hour workshop reservation");
    expect(serialized).not.toContain("4 hours");
    expect(reopened.getEvidence("ev-restart-grant")?.content).toBeNull();
  });

  test("permission revocation between lookup and response withholds without leaking hidden scope ids", async () => {
    const seeded = await seedWorkshopScenario("grant-alpha-inside-window", "separate-scopes");
    const registerScope = seeded.fixture.scopes.alphaRegister;
    const handbookScope = seeded.fixture.scopes.handbook;
    const scope = seeded.engine.getScope(handbookScope)!;
    const policy = scope.resolutionPolicies![0]!;
    const revokedPolicy: ResolutionAuthorityPolicy = {
      ...policy,
      revision: "resolution-eval-revoked@2",
      effectiveFrom: 0,
      settings: policy.settings.map((rule) => ({
        ...rule,
        defaultSourceScopes: [handbookScope],
        registerSourceScopes: [handbookScope],
        decisionScopes: [handbookScope],
      })),
    };
    let fired = false;
    const response = await seeded.engine.recall({
      ...seeded.request,
      resolution: {
        ...scenarioById("grant-alpha-inside-window").request,
        options: {
          hooks: {
            beforeRecheck: (attempt) => {
              if (attempt !== 0 || fired) return;
              fired = true;
              // Remove the personal register from the policy while the
              // explicit request still names it.
              seeded.engine.updateScope(
                handbookScope,
                { resolutionPolicies: [revokedPolicy] },
              );
            },
          },
        },
      },
    });
    expect(fired).toBe(true);
    expect(response.resolution?.state).not.toBe("supported");
    expect(response.resolution?.conclusion).toBeUndefined();
    const serialized = canonicalize(response);
    expect(serialized).not.toContain(registerScope);
    expect(serialized).not.toContain("ev-grant-alpha-4h");
    expect(serialized).not.toContain("four-hour workshop reservation");
  });

  test("F1/F2: interleaved approved grants stay contested; pending grant or future revocation never erases an approved grant", async () => {
    const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
    const DAY = 86_400_000;
    const makeEnv = async () => {
      let clock = T0;
      const engine = new CortexEngine({ now: () => clock });
      engines.push(engine);
      const human = generateKeypair("human:lead", "human");
      const author = generateKeypair("agent:writer", "agent");
      engine.registerPrincipal(human);
      engine.registerPrincipal(author);
      const hbScope = "scope:hb-interleaved";
      const regScope = "scope:reg-interleaved";
      const policy: ResolutionAuthorityPolicy = {
        schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
        revision: "interleaved-policy@1",
        effectiveFrom: 0,
        issuedAt: 0,
        settings: [
          {
            setting: "workshop.reserve",
            defaultSourceScopes: [hbScope],
            registerSourceScopes: [regScope],
            decisionScopes: [regScope],
            decisionMakerPrincipalIds: [human.principalId],
          },
        ],
      };
      engine.createScope(
        { id: hbScope, name: "hb", kind: "team", resolutionPolicies: [policy] },
        human,
      );
      engine.createScope(
        {
          id: regScope,
          name: "reg",
          kind: "team",
          resolutionRegisters: [
            { settings: ["workshop.reserve"], revision: "reg-r1", method: "register" },
          ],
        },
        human,
      );
      await engine.recordEvidence(
        {
          scopeId: hbScope,
          content: "Workshop default reservation is 2 hours.",
          sourceUri: "cortex://hb/default",
          sourceClass: "handbook",
          evidenceId: "ev-default",
          validAt: T0,
          recordedAt: T0,
          cryptoShred: false,
        },
        human,
      );
      const defStmt = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "def-1",
        role: "default" as const,
        subject: "*",
        setting: "workshop.reserve",
        value: "2",
        unit: "hours",
        validAt: T0,
      };
      const defBelief = await engine.assertBelief(
        {
          scopeId: hbScope,
          kind: "procedure",
          claimKey: "*#workshop.reserve",
          content: decisionContent(defStmt),
          derivedFrom: ["ev-default"],
          quotes: ["Workshop default reservation is 2 hours."],
          validAt: T0,
          beliefId: "belief-default",
        },
        author,
      );
      engine.approveBelief(defBelief.id, defBelief.payloadHash, human);

      clock = T0 + DAY;
      await engine.recordEvidence(
        {
          scopeId: regScope,
          content: "Project Alpha granted 4 hours for workshop.reserve.",
          sourceUri: "cortex://reg/grant-a",
          sourceClass: "decision",
          evidenceId: "ev-A",
          validAt: T0 + DAY,
          recordedAt: clock,
          cryptoShred: false,
        },
        human,
      );
      const stmtA = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant-A",
        role: "grant" as const,
        subject: "project:alpha",
        setting: "workshop.reserve",
        value: "4",
        unit: "hours",
        validAt: T0 + DAY,
        invalidAt: T0 + 10 * DAY,
      };
      const beliefA = await engine.assertBelief(
        {
          scopeId: regScope,
          kind: "fact",
          claimKey: "project:alpha#workshop.reserve",
          content: decisionContent(stmtA),
          derivedFrom: ["ev-A"],
          quotes: ["Project Alpha granted 4 hours for workshop.reserve."],
          validAt: stmtA.validAt,
          invalidAt: stmtA.invalidAt,
          beliefId: "belief-grant-A",
        },
        author,
      );
      engine.approveBelief(beliefA.id, beliefA.payloadHash, human);
      return { engine, human, author, hbScope, regScope, setClock: (t: number) => { clock = t; } };
    };

    // F1: Interleaved assert+approve of incompatible grants A (4h) and B (5h) -> contested!
    {
      const { engine, human, author, hbScope, regScope, setClock } = await makeEnv();
      setClock(T0 + 2 * DAY);
      await engine.recordEvidence(
        {
          scopeId: regScope,
          content: "Project Alpha granted 5 hours for workshop.reserve.",
          sourceUri: "cortex://reg/grant-b",
          sourceClass: "decision",
          evidenceId: "ev-B",
          validAt: T0 + DAY,
          recordedAt: T0 + 2 * DAY,
          cryptoShred: false,
        },
        human,
      );
      const stmtB = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant-B",
        role: "grant" as const,
        subject: "project:alpha",
        setting: "workshop.reserve",
        value: "5",
        unit: "hours",
        validAt: T0 + DAY,
        invalidAt: T0 + 10 * DAY,
      };
      const beliefB = await engine.assertBelief(
        {
          scopeId: regScope,
          kind: "fact",
          claimKey: "project:alpha#workshop.reserve",
          content: decisionContent(stmtB),
          derivedFrom: ["ev-B"],
          quotes: ["Project Alpha granted 5 hours for workshop.reserve."],
          validAt: stmtB.validAt,
          invalidAt: stmtB.invalidAt,
          beliefId: "belief-grant-B",
        },
        author,
      );
      engine.approveBelief(beliefB.id, beliefB.payloadHash, human);
      const res = await engine.recall({
        scopeIds: [hbScope, regScope],
        query: "How long can project alpha reserve the workshop?",
        asOfValid: T0 + 3 * DAY,
        asOfRecorded: T0 + 3 * DAY,
        resolution: { subject: "project:alpha", setting: "workshop.reserve" },
      });
      expect(res.resolution?.state).toBe("contested");
      expect(res.resolution?.reason).toBe("conflict");
      expect(res.resolution?.conclusion).toBeUndefined();
      expect(res.resolution?.alternatives.map((a) => a.evidenceId).sort()).toEqual(["ev-A", "ev-B"]);
    }

    // F2a: Later pending (unapproved) grant B must NOT erase approved grant A (4h).
    {
      const { engine, human, author, hbScope, regScope, setClock } = await makeEnv();
      setClock(T0 + 2 * DAY);
      await engine.recordEvidence(
        {
          scopeId: regScope,
          content: "Project Alpha pending grant 5 hours for workshop.reserve.",
          sourceUri: "cortex://reg/grant-b-pending",
          sourceClass: "decision",
          evidenceId: "ev-B-pending",
          validAt: T0 + DAY,
          recordedAt: T0 + 2 * DAY,
          cryptoShred: false,
        },
        human,
      );
      const stmtB = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant-B-pending",
        role: "grant" as const,
        subject: "project:alpha",
        setting: "workshop.reserve",
        value: "5",
        unit: "hours",
        validAt: T0 + DAY,
        invalidAt: T0 + 10 * DAY,
      };
      await engine.assertBelief(
        {
          scopeId: regScope,
          kind: "fact",
          claimKey: "project:alpha#workshop.reserve",
          content: decisionContent(stmtB),
          derivedFrom: ["ev-B-pending"],
          quotes: ["Project Alpha pending grant 5 hours for workshop.reserve."],
          validAt: stmtB.validAt,
          invalidAt: stmtB.invalidAt,
          beliefId: "belief-grant-B-pending",
        },
        author,
      );
      const res = await engine.recall({
        scopeIds: [hbScope, regScope],
        query: "How long can project alpha reserve the workshop?",
        asOfValid: T0 + 3 * DAY,
        asOfRecorded: T0 + 3 * DAY,
        resolution: { subject: "project:alpha", setting: "workshop.reserve" },
      });
      expect(res.resolution?.state).toBe("supported");
      expect(res.resolution?.reason).toBe("authorized_grant");
      expect(res.resolution?.conclusion).toMatchObject({ value: "4", unit: "hours" });
    }

    // F2b: Future-effective approved revocation must NOT erase grant A before revoke validAt.
    {
      const { engine, human, author, hbScope, regScope, setClock } = await makeEnv();
      const revokeAt = T0 + 3.5 * DAY;
      setClock(T0 + 2 * DAY);
      await engine.recordEvidence(
        {
          scopeId: regScope,
          content: "Revoking grant-A for Project Alpha effective day 3.5.",
          sourceUri: "cortex://reg/revoke-a",
          sourceClass: "decision",
          evidenceId: "ev-rev",
          validAt: revokeAt,
          recordedAt: T0 + 2 * DAY,
          cryptoShred: false,
        },
        human,
      );
      const stmtRev = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "rev-A",
        role: "revoke" as const,
        subject: "project:alpha",
        setting: "workshop.reserve",
        target: "grant-A",
        validAt: revokeAt,
      };
      const beliefRev = await engine.assertBelief(
        {
          scopeId: regScope,
          kind: "fact",
          claimKey: "project:alpha#workshop.reserve",
          content: decisionContent(stmtRev),
          derivedFrom: ["ev-rev"],
          quotes: ["Revoking grant-A for Project Alpha effective day 3.5."],
          validAt: revokeAt,
          beliefId: "belief-rev-A",
        },
        author,
      );
      engine.approveBelief(beliefRev.id, beliefRev.payloadHash, human);

      // Before revoke validAt: grant A (4h) still controls.
      const beforeRev = await engine.recall({
        scopeIds: [hbScope, regScope],
        query: "How long can project alpha reserve the workshop?",
        asOfValid: T0 + 3 * DAY + 1_500,
        asOfRecorded: T0 + 3 * DAY + 1_500,
        resolution: { subject: "project:alpha", setting: "workshop.reserve" },
      });
      expect(beforeRev.resolution?.state).toBe("supported");
      expect(beforeRev.resolution?.reason).toBe("authorized_grant");
      expect(beforeRev.resolution?.conclusion).toMatchObject({ value: "4", unit: "hours" });

      // At/after revoke validAt: default (2h) applies.
      const afterRev = await engine.recall({
        scopeIds: [hbScope, regScope],
        query: "How long can project alpha reserve the workshop?",
        asOfValid: revokeAt,
        asOfRecorded: revokeAt,
        resolution: { subject: "project:alpha", setting: "workshop.reserve" },
      });
      expect(afterRev.resolution?.state).toBe("supported");
      expect(afterRev.resolution?.reason).toBe("applicable_default");
      expect(afterRev.resolution?.conclusion).toMatchObject({ value: "2", unit: "hours" });
    }
  });

  test("F3: explicit scope with unconfigured setting fails closed with scope_forbidden and zero canary disclosure", async () => {
    const engine = new CortexEngine({ now: () => C.queryValidInside });
    engines.push(engine);
    const human = generateKeypair("human:a12-f3", "human");
    engine.registerPrincipal(human);
    const policy: ResolutionAuthorityPolicy = {
      schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
      revision: "f3-policy@1",
      effectiveFrom: 0,
      issuedAt: 0,
      settings: [
        {
          setting: "known.setting",
          defaultSourceScopes: ["scope:known"],
          registerSourceScopes: ["scope:known"],
          decisionScopes: ["scope:known"],
          decisionMakerPrincipalIds: [human.principalId],
        },
      ],
    };
    engine.createScope(
      { id: "scope:known", name: "known", kind: "team", resolutionPolicies: [policy] },
      human,
    );
    engine.createScope({ id: "scope:secret", name: "secret", kind: "team" }, human);
    await engine.recordEvidence(
      {
        scopeId: "scope:secret",
        content: "SECRET_CANARY confidential material.",
        sourceUri: "cortex://secret/canary",
        evidenceId: "ev-secret-canary",
        cryptoShred: false,
      },
      human,
    );

    for (const scopeId of ["scope:secret", "scope:nope"]) {
      let caught: unknown;
      try {
        await engine.recall({
          scopeId,
          query: "SECRET_CANARY unittest",
          asOfValid: C.queryValidInside,
          asOfRecorded: C.queryValidInside,
          resolution: { subject: "project:secret", setting: "unconfigured.setting" },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught instanceof CortexError).toBe(true);
      expect((caught as CortexError).code).toBe("scope_forbidden");
      expect((caught as CortexError).message).not.toContain("scope:secret");
      expect((caught as CortexError).message).not.toContain("ev-secret-canary");
      expect((caught as CortexError).message).not.toContain("SECRET_CANARY");
      expect((caught as CortexError).details).toBeUndefined();
    }

    // Wildcard read on unconfigured setting discloses zero hidden candidate IDs.
    const wild = await engine.recall({
      scopeIds: "*",
      query: "confidential material",
      asOfValid: C.queryValidInside,
      asOfRecorded: C.queryValidInside,
      resolution: { subject: "project:secret", setting: "unconfigured.setting" },
    });
    expect(wild.resolution?.state).toBe("unknown");
    expect(wild.items).toEqual([]);
    expect(wild.resolutionCandidateIds ?? []).toEqual([]);
    expect(canonicalize(wild)).not.toContain("ev-secret-canary");
    expect(canonicalize(wild)).not.toContain("SECRET_CANARY");
  });
});
