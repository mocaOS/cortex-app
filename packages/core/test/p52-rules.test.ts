/**
 * Wave 52 §4.1 — pure decision resolver tests (`p52-rules`).
 *
 * Positive controls replay all 32 immutable workshop scenarios on both scope
 * layouts through the pure resolver and the independent oracle. Discriminating
 * negatives cover malformed replacements/cycles/duplicate refs, coverage
 * before fallback, two clocks, revocation, dissent, source policy, exact
 * measurement entailment, duplicate evidence ids and real signed-audit
 * approval matching (`p52-authority`).
 */

import { describe, expect, test } from "bun:test";

import { canonicalize, generateKeypair, sha256Hex, signPayload } from "../src/crypto.ts";
import {
  decisionBeliefPayloadHash,
  decisionClaimKey,
  decisionContent,
  validateResolution,
  type DecisionStatementV1,
  type RegisterCoverageProof,
} from "../src/resolution-contract.ts";
import {
  AUTHORITY_POLICY_SCHEMA,
  type ApprovalPrincipal,
  type AuthorityPolicy,
  type SignedAuditRecord,
} from "../src/p52-authority.ts";
import { resolveDecisionAt, type ClockEvent } from "../src/p52-clocks.ts";
import {
  resolveDecisionRules,
  type DecisionBeliefInput,
  type DecisionRulesInput,
  type SignedApprovalSeam,
} from "../src/p52-rules.ts";
import {
  RESOLUTION_COVERAGE_REVISIONS,
  RESOLUTION_FIXED_CLOCK,
  WORKSHOP_DECISION_FIXTURE,
  WORKSHOP_DECISION_SCENARIOS,
  buildWorkshopScenarioResolution,
  createWorkshopFixture,
  makeCompleteRegisterCoverageProof,
  makeDecisionApprovalFixture,
  validateResolutionAgainstScenario,
  workshopCoverageProofForScenario,
  type DecisionScenario,
  type WorkshopDecisionFixture,
} from "./resolution-contract-fixtures.ts";
import type { Resolution } from "../src/types.ts";

const C = RESOLUTION_FIXED_CLOCK;
const R = RESOLUTION_COVERAGE_REVISIONS;
const ALPHA = "project:alpha";
const SETTING = "workshop-reservation";
const GRANT4_REF = "grant:project-alpha:2026-01-12:4h";

function clone<T>(value: T): T {
  return structuredClone(value);
}

function scenarioFor(id: string): DecisionScenario {
  const found = WORKSHOP_DECISION_SCENARIOS.find((entry) => entry.id === id);
  if (!found) throw new Error(`missing scenario ${id}`);
  return found;
}

type EphemeralKeypair = ReturnType<typeof generateKeypair>;

interface AdaptedFixture {
  fixture: WorkshopDecisionFixture;
  seam: SignedApprovalSeam;
  keypairs: Record<string, EphemeralKeypair>;
}

const adaptedByFixture = new WeakMap<WorkshopDecisionFixture, AdaptedFixture>();

function makeSignedEntry(
  signer: EphemeralKeypair,
  input: {
    seq?: number;
    scopeId: string;
    targetId: string;
    payloadHash: string;
    createdAt: number;
    entryType?: string;
    prevHash?: string;
  },
): SignedAuditRecord {
  const body = {
    seq: input.seq ?? 900,
    scopeId: input.scopeId,
    entryType: input.entryType ?? "belief.approve",
    targetId: input.targetId,
    payloadHash: input.payloadHash,
    prevHash: input.prevHash ?? "0".repeat(64),
    signedBy: signer.principalId,
    createdAt: input.createdAt,
  };
  const entryHash = sha256Hex(canonicalize(body));
  return {
    ...body,
    entryHash,
    signature: signPayload(entryHash, signer.privateKeyPem),
  };
}

/**
 * Test-only adapter: clones a frozen fixture and replaces each synthetic
 * approval receipt with a real ephemeral Ed25519 signed `belief.approve` audit
 * entry (principal kind, membership and recorded time unchanged). Expected
 * outcomes and scenario labels are untouched; only the receipt hash in the
 * oracle fixture is aligned to the signed entry hash.
 */
function adaptFixture(source: WorkshopDecisionFixture): WorkshopDecisionFixture {
  const fixture = clone(source);
  const keypairs: Record<string, EphemeralKeypair> = {};
  for (const [principalId, kind] of Object.entries(fixture.principalKinds)) {
    keypairs[principalId] = generateKeypair(principalId, kind);
  }
  const principals: ApprovalPrincipal[] = Object.values(keypairs).map((keypair) => ({
    principalId: keypair.principalId,
    kind: keypair.kind,
    publicKeyPem: keypair.publicKeyPem,
  }));
  const auditEntries: SignedAuditRecord[] = [];
  const settings = new Map<
    string,
    { sources: string[]; decisionMakers: Array<{ principalId: string; grantedAt: number }> }
  >();
  for (const belief of Object.values(fixture.beliefs)) {
    const approval = belief.approval;
    if (!approval) continue;
    const signer = keypairs[approval.signedBy];
    if (!signer) continue;
    const entry = makeSignedEntry(signer, {
      seq: approval.seq,
      scopeId: approval.scopeId,
      targetId: approval.targetId,
      payloadHash: approval.payloadHash,
      createdAt: approval.createdAt,
    });
    auditEntries.push(entry);
    approval.entryHash = entry.entryHash;
    approval.approvalAuditHash = entry.entryHash;
    if (!settings.has(belief.statement.setting)) {
      settings.set(belief.statement.setting, {
        sources: [...fixture.scopes.all],
        decisionMakers: [
          { principalId: fixture.principals.approver, grantedAt: C.policyEffectiveFrom },
          { principalId: fixture.principals.secondApprover, grantedAt: C.policyEffectiveFrom },
        ],
      });
    }
  }
  const policy: AuthorityPolicy = {
    schema: AUTHORITY_POLICY_SCHEMA,
    revision: "signed-workshop-policy@1",
    settings: Object.fromEntries(settings),
  };
  adaptedByFixture.set(fixture, {
    fixture,
    seam: { policy, auditEntries, principals },
    keypairs,
  });
  return fixture;
}

function adaptedInfo(fixture: WorkshopDecisionFixture): AdaptedFixture {
  const adapted = adaptedByFixture.get(fixture);
  if (!adapted) throw new Error("fixture must be adapted with adaptFixture");
  return adapted;
}

function seamFor(fixture: WorkshopDecisionFixture): SignedApprovalSeam {
  return adaptedInfo(fixture).seam;
}

function augmentSyntheticSignedEntries(
  fixture: WorkshopDecisionFixture,
  beliefs: readonly DecisionBeliefInput[],
  base: SignedApprovalSeam,
): SignedApprovalSeam {
  const { keypairs } = adaptedInfo(fixture);
  const entries = [...base.auditEntries];
  let nextSeq = 2000;
  for (const belief of beliefs) {
    if (!isRecordLike(belief)) continue;
    const projection = (belief as unknown as {
      approval?: { signedBy?: string; createdAt?: number; scopeId?: string };
    }).approval;
    if (!projection || typeof projection.signedBy !== "string") continue;
    if (entries.some((entry) => entry.targetId === belief.id)) continue;
    const signer = keypairs[projection.signedBy];
    if (!signer) continue;
    entries.push(
      makeSignedEntry(signer, {
        seq: ++nextSeq,
        scopeId: projection.scopeId ?? belief.scopeId,
        targetId: belief.id,
        payloadHash: belief.payloadHash,
        createdAt: projection.createdAt ?? belief.recordedAt,
      }),
    );
  }
  return entries.length === base.auditEntries.length
    ? base
    : { ...base, auditEntries: entries };
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const FIXTURE = adaptFixture(WORKSHOP_DECISION_FIXTURE);

function registerProof(
  scenario: DecisionScenario,
  fixture: WorkshopDecisionFixture,
  overrides: Partial<RegisterCoverageProof> = {},
): RegisterCoverageProof {
  return makeCompleteRegisterCoverageProof({
    scopeId: fixture.scopes.alphaRegister,
    revision: R.alphaRegister,
    subject: scenario.request.subject,
    setting: scenario.request.setting,
    asOfValid: scenario.asOfValid,
    matchingEvents: 2,
    ...overrides,
  });
}

function beliefIdsFor(scenario: DecisionScenario): string[] {
  const id = scenario.id;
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
      return ["belief-default-2h"];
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

function scenarioInput(
  scenario: DecisionScenario,
  fixture: WorkshopDecisionFixture = FIXTURE,
): DecisionRulesInput {
  const ids = beliefIdsFor(scenario);
  const beliefs = ids.map((id) => {
    const belief = clone(fixture.beliefs[id]);
    if (!belief) throw new Error(`missing fixture belief ${id}`);
    return belief as unknown as DecisionBeliefInput;
  });
  const baseSeam = seamFor(fixture);
  const signedApprovals: SignedApprovalSeam =
    scenario.id === "forgotten-sole-approval"
      ? {
          ...baseSeam,
          auditEntries: baseSeam.auditEntries.filter(
            (entry) => entry.targetId !== "belief-grant-alpha-4h",
          ),
        }
      : baseSeam;
  const helperProof = workshopCoverageProofForScenario(scenario, fixture);
  let coverage: DecisionRulesInput["coverage"];
  let allowedScopes = [...fixture.scopes.all];
  switch (scenario.id) {
    case "ambiguous-subject":
    case "no-visible-material":
      coverage = undefined;
      break;
    case "general-handbook-visibility":
      allowedScopes = [fixture.scopes.handbook];
      coverage = { proof: helperProof! };
      break;
    case "forgotten-sole-approval":
    case "interrupted-sync":
      coverage = {
        proof: registerProof(scenario, fixture, { partialSync: true }),
      };
      break;
    case "hidden-proof-filter":
      coverage = {
        proof: registerProof(scenario, fixture, { filteredRequiredRecords: true }),
      };
      break;
    case "register-overflow":
      coverage = {
        proof: registerProof(scenario, fixture, {
          overflowed: true,
          matchingEvents: 33,
        }),
      };
      break;
    case "permission-change":
      allowedScopes = [fixture.scopes.handbook];
      coverage = {
        proof:
          fixture.variant === "same-scope"
            ? registerProof(scenario, fixture, { authorized: false })
            : registerProof(scenario, fixture),
      };
      break;
    default:
      coverage = helperProof ? { proof: helperProof } : undefined;
  }
  const visibility: DecisionRulesInput["visibility"] =
    scenario.id === "hidden-proof-output-limit"
      ? { packedEvidenceIds: ["ev-handbook-default-2h"] }
      : scenario.id === "conflicting-grants-budget-downgrade"
        ? {
            packedEvidenceIds: Object.keys(fixture.evidence).filter(
              (evidenceId) => evidenceId !== "ev-grant-alpha-5h-conflict",
            ),
          }
        : undefined;
  return {
    request: scenario.request,
    asOfValid: scenario.asOfValid,
    asOfRecorded: scenario.asOfRecorded,
    allowedScopes,
    policies: [fixture.policy],
    beliefs,
    evidence: fixture.evidence,
    signedApprovals,
    ...(coverage !== undefined ? { coverage } : {}),
    ...(scenario.id === "ambiguous-subject" ? { ambiguousSubject: true } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
  };
}

function alphaInput(
  fixture: WorkshopDecisionFixture = FIXTURE,
  overrides: Partial<DecisionRulesInput> = {},
): DecisionRulesInput {
  const scenario = scenarioFor("grant-alpha-inside-window");
  const base = scenarioInput(scenario, fixture);
  return { ...base, ...overrides };
}

function resolutionWith(
  fixture: WorkshopDecisionFixture,
  beliefIds: string[],
  overrides: Partial<DecisionRulesInput> = {},
): Resolution {
  const base = alphaInput(fixture);
  const request = overrides.request ?? base.request;
  const asOfValid = overrides.asOfValid ?? base.asOfValid;
  const baseCoverage: DecisionRulesInput["coverage"] = {
    proof: makeCompleteRegisterCoverageProof({
      scopeId: fixture.scopes.alphaRegister,
      revision: R.alphaRegister,
      subject: request.subject,
      setting: request.setting,
      asOfValid,
      matchingEvents: 2,
    }),
  };
  const beliefs =
    overrides.beliefs ??
    beliefIds.map((id) => clone(fixture.beliefs[id]) as unknown as DecisionBeliefInput);
  const signedApprovals =
    overrides.signedApprovals ??
    augmentSyntheticSignedEntries(fixture, beliefs, seamFor(fixture));
  const input: DecisionRulesInput = {
    ...base,
    request,
    asOfValid,
    ...(overrides.coverage !== undefined || overrides.asOfValid !== undefined
      ? { coverage: overrides.coverage ?? baseCoverage }
      : {}),
    ...overrides,
    beliefs,
    signedApprovals,
  };
  if (overrides.coverage === undefined && overrides.asOfValid !== undefined) {
    input.coverage = baseCoverage;
  }
  const resolution = resolveDecisionRules(input);
  expect(validateResolution(resolution)).toEqual([]);
  return resolution;
}

// ---------------------------------------------------------------------------
// Immutable workshop truth table on both scope layouts
// ---------------------------------------------------------------------------

describe("workshop scenarios through the pure resolver", () => {
  for (const variant of ["separate-scopes", "same-scope"] as const) {
    test(`all 32 frozen scenarios pass on ${variant}`, () => {
      const fixture = adaptFixture(createWorkshopFixture(variant));
      for (const scenario of WORKSHOP_DECISION_SCENARIOS) {
        const input = scenarioInput(scenario, fixture);
        const resolution = resolveDecisionRules(input);
        expect(validateResolution(resolution)).toEqual([]);
        expect(
          validateResolutionAgainstScenario(scenario, resolution, fixture),
        ).toEqual([]);
        const golden = buildWorkshopScenarioResolution(scenario.id, fixture);
        expect(resolution.state).toBe(golden.state);
        expect(resolution.reason).toBe(golden.reason);
        expect(resolution.conclusion ?? null).toEqual(golden.conclusion ?? null);
        expect(resolution.coverage ?? null).toEqual(golden.coverage ?? null);
        expect(resolution.missing).toEqual(golden.missing);
        if (variant === "same-scope") {
          for (const ref of [...resolution.basis, ...resolution.alternatives]) {
            expect(ref.scopeId).toBe(fixture.scopes.handbook);
          }
        }
      }
    });
  }

  test("resolver is pure, deterministic and does not mutate frozen input", () => {
    const scenario = scenarioFor("grant-alpha-inside-window");
    const input = scenarioInput(scenario);
    const before = canonicalize(input);
    const frozen = clone(input);
    deepFreeze(frozen);
    const first = resolveDecisionRules(frozen);
    const second = resolveDecisionRules(frozen);
    expect(first).toEqual(second);
    expect(canonicalize(input)).toBe(before);
  });
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      if (child !== null && typeof child === "object" && !Object.isFrozen(child)) {
        deepFreeze(child);
      }
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// Temporal projection safeguards
// ---------------------------------------------------------------------------

function syntheticGrant(
  fixture: WorkshopDecisionFixture,
  base: DecisionBeliefInput,
  input: {
    id: string;
    reference: string;
    value?: string;
    unit?: string;
    target?: string;
    subject?: string;
    setting?: string;
    validAt?: number;
    invalidAt?: number;
    recordedAt?: number;
    approvedAt?: number;
    approvedBy?: string;
    author?: string;
  },
): DecisionBeliefInput {
  const statement: DecisionStatementV1 = {
    schema: "cortex/decision-statement@1",
    reference: input.reference,
    role: "grant",
    subject: input.subject ?? ALPHA,
    setting: input.setting ?? SETTING,
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.unit !== undefined ? { unit: input.unit } : {}),
    ...(input.target !== undefined ? { target: input.target } : {}),
    validAt: input.validAt ?? C.grantValidFrom,
    ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
  };
  const content = decisionContent(statement);
  const claimKey = decisionClaimKey(statement);
  const beliefBase = {
    id: input.id,
    scopeId: fixture.scopes.alphaRegister,
    kind: "fact",
    claimKey,
    content,
    contentHash: sha256Hex(content),
    parents: base.parents,
    derivedFrom: base.derivedFrom,
    standing: "accepted",
    integrity: "trusted_human",
    authorPrincipalId: input.author ?? fixture.principals.author,
    recordedAt: input.recordedAt ?? input.approvedAt ?? C.grantRecorded,
    validAt: statement.validAt,
    ...(statement.invalidAt !== undefined ? { invalidAt: statement.invalidAt } : {}),
  };
  const payloadHash = decisionBeliefPayloadHash({
    scopeId: beliefBase.scopeId,
    kind: "fact",
    claimKey,
    content,
    derivedFrom: beliefBase.derivedFrom,
    validAt: beliefBase.validAt,
    invalidAt: beliefBase.invalidAt,
    integrity: "trusted_human",
  });
  const approval = makeDecisionApprovalFixture(
    { ...beliefBase, payloadHash },
    {
      signedBy: input.approvedBy ?? fixture.principals.approver,
      signerKind: (input.approvedBy ?? fixture.principals.approver).startsWith("curator:")
        ? "curator"
        : "human",
      createdAt: input.approvedAt ?? C.grantRecorded,
      seq: 40,
    },
  );
  return { ...beliefBase, payloadHash, approval } as unknown as DecisionBeliefInput;
}

describe("malformed replacements, duplicates, cycles and target verification", () => {
  const fixture = FIXTURE;
  const baseGrant = fixture.beliefs["belief-grant-alpha-4h"] as unknown as DecisionBeliefInput;

  test("invalid replacement with missing value cannot knock out the only live grant", () => {
    const shown: ClockEvent = {
      id: baseGrant.id,
      role: "grant",
      subject: ALPHA,
      setting: SETTING,
      ref: GRANT4_REF,
      value: "4",
      unit: "hours",
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
      recordedAt: C.grantRecorded,
      approvedAt: C.grantRecorded,
    };
    const malformed: ClockEvent = {
      id: "grant-malformed-replacement",
      role: "grant",
      subject: ALPHA,
      setting: SETTING,
      ref: "grant:project-alpha:2026-01-14:missing-value",
      target: GRANT4_REF,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
      recordedAt: C.grantRecorded,
      approvedAt: C.grantRecorded,
    };
    // The raw temporal projection alone lets a valueless replacement suppress
    // the only grant; the resolver must exclude it before projecting.
    expect(resolveDecisionAt([shown, malformed], {
      subject: ALPHA,
      setting: SETTING,
      asOfValid: C.queryValidInside,
      asOfRecorded: C.queryValidInside,
    }).state).toBe("unknown");

    const broken = syntheticGrant(fixture, baseGrant, {
      id: "belief-grant-malformed-replacement",
      reference: "grant:project-alpha:2026-01-14:missing-value",
      target: GRANT4_REF,
      unit: undefined,
      value: undefined,
    });
    const resolution = resolutionWith(fixture, [], {
      beliefs: [
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput,
        baseGrant,
        broken,
      ],
    });
    expect(resolution.state).toBe("supported");
    expect(resolution.reason).toBe("authorized_grant");
    expect(resolution.conclusion).toMatchObject({ value: "4", unit: "hours" });
  });

  test("wrong-subject and nonexistent-target replacements never suppress a live grant", () => {
    const baseThree = fixture.beliefs["belief-grant-alpha-3h-replacement"] as unknown as DecisionBeliefInput;
    const wrongSubject = syntheticGrant(fixture, baseThree, {
      id: "belief-grant-wrong-subject-replacement",
      reference: "grant:project-beta:replacement",
      subject: "project:beta",
      value: "3",
      target: GRANT4_REF,
    });
    const wrongSetting = syntheticGrant(fixture, baseThree, {
      id: "belief-grant-wrong-setting-replacement",
      reference: "grant:equipment:replacement",
      setting: "equipment-reservation",
      value: "3",
      target: GRANT4_REF,
    });
    const resolution = resolutionWith(fixture, [], {
      beliefs: [baseGrant, wrongSubject, wrongSetting,
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput],
    });
    expect(resolution.state).toBe("supported");
    expect(resolution.reason).toBe("authorized_grant");
    expect(resolution.conclusion?.value).toBe("4");

    const baseFive = fixture.beliefs["belief-grant-alpha-5h-conflict"] as unknown as DecisionBeliefInput;
    const dangling = syntheticGrant(fixture, baseFive, {
      id: "belief-grant-dangling-replacement",
      reference: "grant:project-alpha:dangling",
      value: "5",
      unit: "hours",
      recordedAt: C.conflictApproved,
      approvedAt: C.conflictApproved,
      target: "grant:project-alpha:does-not-exist",
    });
    const danglingResult = resolutionWith(fixture, [], {
      beliefs: [baseGrant, dangling,
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput],
    });
    expect(danglingResult.state).toBe("contested");
    expect(danglingResult.alternatives).toHaveLength(2);
    expect(danglingResult.alternatives.some((ref) => ref.quote.includes("4 hours"))).toBe(true);
    expect(danglingResult.alternatives.some((ref) => ref.beliefId === dangling.id)).toBe(true);
  });

  test("replacement cycles suppress neither grant and stay contested", () => {
    const baseFive = fixture.beliefs["belief-grant-alpha-5h-conflict"] as unknown as DecisionBeliefInput;
    const a = syntheticGrant(fixture, baseGrant, {
      id: "belief-grant-cycle-a",
      reference: "grant:cycle:a",
      value: "4",
      unit: "hours",
      target: "grant:cycle:b",
    });
    const b = syntheticGrant(fixture, baseFive, {
      id: "belief-grant-cycle-b",
      reference: "grant:cycle:b",
      value: "5",
      unit: "hours",
      recordedAt: C.conflictApproved,
      approvedAt: C.conflictApproved,
      target: "grant:cycle:a",
    });
    const events: ClockEvent[] = [
      { id: a.id, role: "grant", subject: ALPHA, setting: SETTING, ref: "grant:cycle:a",
        value: "4", unit: "hours", target: "grant:cycle:b", validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo, recordedAt: C.grantRecorded, approvedAt: C.grantRecorded },
      { id: b.id, role: "grant", subject: ALPHA, setting: SETTING, ref: "grant:cycle:b",
        value: "5", unit: "hours", target: "grant:cycle:a", validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo, recordedAt: C.conflictApproved, approvedAt: C.conflictApproved },
    ];
    expect(resolveDecisionAt(events, {
      subject: ALPHA, setting: SETTING, asOfValid: C.queryValidInside, asOfRecorded: C.queryValidInside,
    }).state).toBe("unknown");
    const resolution = resolutionWith(fixture, [], {
      beliefs: [a, b,
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput],
    });
    expect(resolution.state).toBe("contested");
    expect(resolution.alternatives).toHaveLength(2);
  });

  test("duplicate grant references make revocation targets ambiguous and remove neither grant", () => {
    const duplicate = syntheticGrant(fixture, baseGrant, {
      id: "belief-grant-duplicate-ref",
      reference: GRANT4_REF,
      value: "4",
      unit: "hours",
    });
    const revoke = clone(fixture.beliefs["belief-revoke-alpha-4h"]) as unknown as DecisionBeliefInput;
    const resolution = resolutionWith(fixture, [], {
      beliefs: [baseGrant, duplicate, revoke,
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput],
    });
    expect(resolution.state).toBe("supported");
    expect(resolution.reason).toBe("authorized_grant");
    expect(resolution.conclusion?.value).toBe("4");
    expect(resolution.basis.some((ref) => ref.beliefId === duplicate.id)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Coverage, source policy and approving authority
// ---------------------------------------------------------------------------

describe("coverage before fallback and trusted source policy", () => {
  const fixture = FIXTURE;

  test("a complete register with no exception permits the default; missing coverage withholds it", () => {
    const withCoverage = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h"]);
    expect(withCoverage.state).toBe("supported");
    expect(withCoverage.reason).toBe("applicable_default");
    expect(withCoverage.coverage).toEqual({ method: "register", revision: R.alphaRegister });

    const noCoverage = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h"], {
      coverage: undefined,
    });
    expect(noCoverage.state).toBe("partial");
    expect(noCoverage.reason).toBe("incomplete_coverage");
    expect(noCoverage.conclusion).toBeUndefined();
    expect(noCoverage.coverage).toBeUndefined();
    expect(noCoverage.missing).toEqual(["coverage", "decision"]);
  });

  test("general subject prefers a complete signed snapshot while personal register is incomplete", () => {
    const scenario = scenarioFor("general-handbook-visibility");
    const snapshot = workshopCoverageProofForScenario(scenario, fixture)!;
    const incompletePersonal = registerProof(scenario, fixture, { partialSync: true });
    const resolution = resolveDecisionRules({
      ...scenarioInput(scenario),
      coverage: [{ proof: incompletePersonal }, { proof: snapshot }],
    });
    expect(validateResolution(resolution)).toEqual([]);
    expect(validateResolutionAgainstScenario(scenario, resolution, fixture)).toEqual([]);
    expect(resolution.state).toBe("supported");
    expect(resolution.coverage).toEqual({ method: "snapshot", revision: R.handbookSnapshot });
  });

  test("unauthorized snapshot, stale/partial/filtered/truncated proofs and unauthorized policy scope fail closed", () => {
    const scenario = scenarioFor("default-with-request");
    const baseProof = registerProof(scenario, fixture);
    const snapshot = workshopCoverageProofForScenario(
      scenarioFor("general-handbook-visibility"),
      fixture,
    )!;
    const cases: Array<[string, Partial<DecisionRulesInput>]> = [
      ["stale", { coverage: { proof: { ...baseProof, stale: true } } }],
      ["truncated", { coverage: { proof: { ...baseProof, truncated: true } } }],
      ["partialSync", { coverage: { proof: { ...baseProof, partialSync: true } } }],
      ["missingFeeds", { coverage: { proof: { ...baseProof, missingFeeds: true } } }],
      ["unresolvedGaps", { coverage: { proof: { ...baseProof, unresolvedGaps: true } } }],
      ["changedSince", { coverage: { proof: { ...baseProof, changedSince: true } } }],
      ["scopeRestricted", { coverage: { proof: { ...baseProof, scopeRestricted: true } } }],
      ["unsignedSnapshot", {
        coverage: {
          proof: {
            ...(snapshot as unknown as Record<string, unknown>),
            signed: false,
          } as never,
        },
      }],
      ["outsideSnapshot", {
        request: scenarioFor("general-handbook-visibility").request,
        allowedScopes: [fixture.scopes.handbook],
        asOfValid: C.handbookSnapshotCoveredTo,
        coverage: {
          proof: { ...snapshot, asOfValid: C.handbookSnapshotCoveredTo } as never,
        },
      }],
      ["policyWrongRegisterScope", {
        policies: [{
          ...fixture.policy,
          settings: [{ ...fixture.policy.settings[0]!, registerSourceScopes: [fixture.scopes.handbook] }],
        }],
      }],
    ];
    for (const [label, overrides] of cases) {
      const input = { ...scenarioInput(scenario), ...overrides };
      if (label === "outsideSnapshot") {
        input.beliefs = [clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput];
        input.request = { subject: "workshop", setting: SETTING };
        (input.coverage as { proof: unknown }).proof = {
          ...(snapshot as unknown as Record<string, unknown>),
          method: "snapshot",
          subject: "workshop",
          asOfValid: C.handbookSnapshotCoveredTo,
        };
      }
      const resolution = resolveDecisionRules(input);
      expect(validateResolution(resolution)).toEqual([]);
      expect(resolution.state).not.toBe("supported");
      expect(resolution.conclusion).toBeUndefined();
      expect(resolution.missing).toContain("coverage");
    }
  });

  test("overlapping/unavailable policy, missing setting and wrong default scope fail closed", () => {
    const noPolicy = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h"], {
      policies: [{ ...fixture.policy, effectiveFrom: C.queryValidInside + 1 }],
    });
    expect(noPolicy.state).not.toBe("supported");
    expect(noPolicy.conclusion).toBeUndefined();
    expect(noPolicy.missing).toContain("policy");

    const overlapping = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h"], {
      policies: [fixture.policy, { ...clone(fixture.policy), revision: "overlap" }],
    });
    expect(overlapping.state).not.toBe("supported");
    expect(overlapping.conclusion).toBeUndefined();
    expect(overlapping.policyRevision).toBe("unavailable");

    const missingSetting = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h"], {
      policies: [{ ...fixture.policy, settings: [] }],
    });
    expect(missingSetting.state).not.toBe("supported");
    expect(missingSetting.missing).toContain("authority");

    const wrongDefaultScope = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h"], {
      policies: [{
        ...fixture.policy,
        settings: [{ ...fixture.policy.settings[0]!, defaultSourceScopes: [fixture.scopes.alphaRegister] }],
      }],
    });
    expect(wrongDefaultScope.state).not.toBe("supported");
    expect(wrongDefaultScope.reason).not.toBe("applicable_default");
  });

  test("signed approval negatives all fall back to the default; pre-filled synthetic approval is ignored", () => {
    const baseGrant = clone(fixture.beliefs["belief-grant-alpha-4h"]) as unknown as DecisionBeliefInput;
    const adapted = adaptedInfo(fixture);
    const baseSeam = adapted.seam;
    const baseEntry = baseSeam.auditEntries.find(
      (entry) => entry.targetId === baseGrant.id,
    )!;
    const approver = adapted.keypairs[fixture.principals.approver]!;
    const replaceEntry = (
      seam: SignedApprovalSeam,
      replacement: SignedAuditRecord,
    ): void => {
      seam.auditEntries = seam.auditEntries.map((entry) =>
        entry.targetId === baseGrant.id ? replacement : entry,
      );
    };
    const signedBy = (
      signer: EphemeralKeypair,
      overrides: Partial<Parameters<typeof makeSignedEntry>[1]> = {},
    ): SignedAuditRecord =>
      makeSignedEntry(signer, {
        seq: baseEntry.seq,
        scopeId: baseEntry.scopeId,
        targetId: baseEntry.targetId ?? baseGrant.id,
        payloadHash: baseGrant.payloadHash,
        createdAt: baseEntry.createdAt,
        ...overrides,
      });
    const defaultBeliefs = () => [
      clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
      clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput,
    ];
    const r1 = clone(fixture.policy);
    r1.effectiveTo = C.grantRecorded + 1;
    const r2 = clone(fixture.policy);
    r2.revision = "policy-workshop-2026-01-12.r2";
    r2.effectiveFrom = C.grantRecorded + 1;
    r2.settings[0]!.decisionMakerPrincipalIds = [fixture.principals.secondApprover];

    type Mutation = [
      string,
      (belief: DecisionBeliefInput, seam: SignedApprovalSeam) => void,
      Partial<DecisionRulesInput>?,
    ];
    const mutations: Mutation[] = [
      ["scope", (_b, seam) => {
        replaceEntry(seam, signedBy(approver, { scopeId: fixture.scopes.betaRegister }));
      }],
      ["target", (_b, seam) => {
        replaceEntry(seam, signedBy(approver, { targetId: "other-belief" }));
      }],
      ["payload", (_b, seam) => {
        replaceEntry(seam, signedBy(approver, { payloadHash: sha256Hex("wrong") }));
      }],
      ["signature", (_b, seam) => {
        const entry = seam.auditEntries.find((item) => item.targetId === baseGrant.id)!;
        entry.signature = "corrupted-signature";
      }],
      ["receipt", (_b, seam) => {
        const entry = seam.auditEntries.find((item) => item.targetId === baseGrant.id)!;
        entry.entryHash = sha256Hex("drift");
      }],
      ["entryType", (_b, seam) => {
        replaceEntry(seam, signedBy(approver, { entryType: "belief.assert" }));
      }],
      ["signerKind", (_b, seam) => {
        replaceEntry(
          seam,
          signedBy(adapted.keypairs[fixture.principals.author]!),
        );
      }],
      ["self", (b) => {
        b.authorPrincipalId = fixture.principals.approver;
      }],
      ["unauthorized", (_b, seam) => {
        replaceEntry(
          seam,
          signedBy(adapted.keypairs[fixture.principals.unauthorizedApprover]!),
        );
      }],
      ["afterRecorded", (_b, seam) => {
        replaceEntry(seam, signedBy(approver, { createdAt: C.queryValidInside + 1 }));
      }],
      ["beforeBelief", (_b, seam) => {
        replaceEntry(seam, signedBy(approver, { createdAt: C.grantRecorded - 1 }));
      }],
      ["standing", (b) => { b.standing = "proposed"; }],
      ["imported", (b) => { b.imported = true; }],
      ["missing", (_b, seam) => {
        seam.auditEntries = seam.auditEntries.filter(
          (entry) => entry.targetId !== baseGrant.id,
        );
      }],
      ["metadataOnly", (b, seam) => {
        seam.auditEntries = seam.auditEntries.filter(
          (entry) => entry.targetId !== baseGrant.id,
        );
        b.metadata = { approvedBy: fixture.principals.approver };
      }],
      ["currentPolicyRemoved", () => {}, { policies: [r1, r2] }],
    ];
    for (const [label, mutate, overrides] of mutations) {
      const belief = clone(baseGrant);
      const seam = clone(baseSeam);
      mutate(belief, seam);
      const resolution = resolutionWith(fixture, [], {
        beliefs: [...defaultBeliefs(), belief],
        signedApprovals: seam,
        ...overrides,
      });
      expect(label).toBeTruthy();
      expect(resolution.state).toBe("supported");
      expect(resolution.reason).toBe("applicable_default");
      expect(resolution.conclusion?.value).toBe("2");
    }

    // Even with a fixture approval projection carrying signatureVerified=true,
    // removing the signed audit seam cannot grant the exception.
    const noSeamInput = scenarioInput(scenarioFor("grant-alpha-inside-window"), fixture);
    delete noSeamInput.signedApprovals;
    const noSeam = resolveDecisionRules(noSeamInput);
    expect(noSeam.reason).toBe("applicable_default");
    expect(noSeam.conclusion?.value).toBe("2");

    const historicalMissing = resolutionWith(fixture, [], {
      beliefs: [...defaultBeliefs(), baseGrant],
      signedApprovals: clone(baseSeam),
      policies: [{ ...fixture.policy, effectiveFrom: C.grantRecorded + 1 }],
    });
    expect(historicalMissing.state).not.toBe("supported");
    expect(historicalMissing.conclusion).toBeUndefined();
    expect(historicalMissing.missing).toContain("authority");
  });

  test("real signed belief.approve audit seam verifies with p52-authority", () => {
    const approver = generateKeypair(fixture.principals.approver, "human");
    const signedPolicy: AuthorityPolicy = {
      schema: AUTHORITY_POLICY_SCHEMA,
      revision: "signed-approval-policy@1",
      settings: {
        [SETTING]: {
          sources: [fixture.scopes.alphaRegister],
          decisionMakers: [
            { principalId: approver.principalId, grantedAt: C.policyEffectiveFrom },
          ],
        },
      },
    };
    const makeEntry = (signer: ReturnType<typeof generateKeypair>, payloadHash: string) => {
      const body = {
        seq: 10,
        scopeId: fixture.scopes.alphaRegister,
        entryType: "belief.approve",
        targetId: "belief-grant-alpha-4h",
        payloadHash,
        prevHash: "0".repeat(64),
        signedBy: signer.principalId,
        createdAt: C.grantRecorded,
      };
      const entryHash = sha256Hex(canonicalize(body));
      return {
        seq: 10,
        scopeId: body.scopeId,
        entryType: "belief.approve",
        targetId: body.targetId,
        payloadHash,
        prevHash: body.prevHash,
        entryHash,
        signature: signPayload(entryHash, signer.privateKeyPem),
        signedBy: signer.principalId,
        createdAt: C.grantRecorded,
      };
    };
    const baseGrant = fixture.beliefs["belief-grant-alpha-4h"]!;
    const positive = resolutionWith(fixture, [], {
      beliefs: [
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput,
        {
          ...(clone(baseGrant) as unknown as DecisionBeliefInput),
          approval: undefined,
        } as DecisionBeliefInput,
      ],
      signedApprovals: {
        policy: signedPolicy,
        auditEntries: [makeEntry(approver, baseGrant.payloadHash)],
        principals: [approver],
      },
    });
    expect(positive.state).toBe("supported");
    expect(positive.reason).toBe("authorized_grant");
    expect(positive.conclusion?.value).toBe("4");
    expect(positive.basis.some((ref) => ref.approvalAuditHash !== undefined)).toBe(true);

    const wrongSigner = generateKeypair(fixture.principals.unauthorizedApprover, "human");
    const negative = resolutionWith(fixture, [], {
      beliefs: [
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput,
        {
          ...(clone(baseGrant) as unknown as DecisionBeliefInput),
          approval: undefined,
        } as DecisionBeliefInput,
      ],
      signedApprovals: {
        policy: signedPolicy,
        auditEntries: [makeEntry(wrongSigner, baseGrant.payloadHash)],
        principals: [approver, wrongSigner],
      },
    });
    expect(negative.reason).toBe("applicable_default");
    expect(negative.conclusion?.value).toBe("2");

    const wrongPayload = resolutionWith(fixture, [], {
      beliefs: [
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput,
        {
          ...(clone(baseGrant) as unknown as DecisionBeliefInput),
          approval: undefined,
        } as DecisionBeliefInput,
      ],
      signedApprovals: {
        policy: signedPolicy,
        auditEntries: [makeEntry(approver, sha256Hex("wrong-payload"))],
        principals: [approver],
      },
    });
    expect(wrongPayload.reason).toBe("applicable_default");
    expect(wrongPayload.conclusion?.value).toBe("2");
  });
});

describe("measurement entailment and duplicate evidence identifiers", () => {
  const fixture = FIXTURE;

  function measurementResolution(
    quote: string,
    input: { value?: string; unit?: string | null } = {},
  ): Resolution {
    const value = input.value ?? "4";
    const unit = input.unit === null ? undefined : (input.unit ?? "hours");
    const evidenceId = "ev-measure";
    const evidence = {
      id: evidenceId,
      scopeId: fixture.scopes.alphaRegister,
      content: quote,
      contentHash: sha256Hex(quote),
      recordedAt: C.grantRecorded,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
      status: "active",
    };
    const statement: DecisionStatementV1 = {
      schema: "cortex/decision-statement@1",
      reference: "grant:measure",
      role: "grant",
      subject: ALPHA,
      setting: SETTING,
      value,
      ...(unit !== undefined ? { unit } : {}),
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
    };
    const content = decisionContent(statement);
    const claimKey = decisionClaimKey(statement);
    const parents = [
      {
        scopeId: fixture.scopes.alphaRegister,
        evidenceId,
        quote,
        contentHash: evidence.contentHash,
      },
    ];
    const derivedFrom = [evidenceId];
    const payloadHash = decisionBeliefPayloadHash({
      scopeId: fixture.scopes.alphaRegister,
      kind: "fact",
      claimKey,
      content,
      derivedFrom,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
      integrity: "trusted_human",
    });
    const belief = {
      id: "belief-measure",
      scopeId: fixture.scopes.alphaRegister,
      kind: "fact",
      claimKey,
      content,
      contentHash: sha256Hex(content),
      parents,
      derivedFrom,
      standing: "accepted",
      integrity: "trusted_human",
      authorPrincipalId: fixture.principals.author,
      recordedAt: C.grantRecorded,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
      payloadHash,
      approval: makeDecisionApprovalFixture(
        {
          id: "belief-measure",
          scopeId: fixture.scopes.alphaRegister,
          payloadHash,
          recordedAt: C.grantRecorded,
        },
        {
          signedBy: fixture.principals.approver,
          signerKind: "human",
          createdAt: C.grantRecorded,
          seq: 60,
        },
      ),
    } as unknown as DecisionBeliefInput;
    return resolutionWith(fixture, [], {
      beliefs: [
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput,
        belief,
      ],
      evidence: [...Object.values(fixture.evidence), evidence],
    });
  }

  test("quote must contain one exact bounded value+unit measurement", () => {
    for (const quote of [
      "Approved for 4 hours here.",
      "Allowance (4 hours) applies.",
      "A 4-hours block.",
    ]) {
      const resolution = measurementResolution(quote);
      expect(resolution.reason).toBe("authorized_grant");
      expect(resolution.conclusion).toMatchObject({ value: "4", unit: "hours" });
    }
    for (const quote of [
      "Approved for 14 hours here.",
      "Approved for 40 hours here.",
      "Approved for 4 days, 2 hours here.",
      "Approved for 4.5 hours here.",
      "Approved for 4 days here.",
      "Approved for 4 hour here.",
      "Approved for 24 hours here.",
    ]) {
      const resolution = measurementResolution(quote);
      expect(resolution.reason).toBe("applicable_default");
      expect(resolution.conclusion).toMatchObject({ value: "2", unit: "hours" });
    }
  });

  test("unitless values are token-bounded too", () => {
    expect(
      measurementResolution("Limit 8 seats.", { value: "8", unit: null }).reason,
    ).toBe("authorized_grant");
    for (const quote of ["Limit 18 seats.", "Limit 8.5 seats.", "Limit 80 seats."]) {
      const resolution = measurementResolution(quote, { value: "8", unit: null });
      expect(resolution.reason).toBe("applicable_default");
    }
  });

  test("duplicate evidence ids across scopes fail closed regardless of order", () => {
    const grant = clone(fixture.beliefs["belief-grant-alpha-4h"]) as unknown as DecisionBeliefInput;
    const grantEvidence = clone(fixture.evidence["ev-grant-alpha-4h"]!);
    const shadow = clone(grantEvidence);
    shadow.scopeId = fixture.scopes.betaRegister;
    const rest = Object.values(fixture.evidence)
      .filter((entry) => entry.id !== "ev-grant-alpha-4h")
      .map((entry) => clone(entry));
    const beliefs = [
      clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
      clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput,
      grant,
    ];
    for (const ordered of [
      [grantEvidence, shadow],
      [shadow, grantEvidence],
    ]) {
      const resolution = resolutionWith(fixture, [], {
        beliefs,
        evidence: [...rest, ...ordered],
      });
      expect(resolution.state).toBe("supported");
      expect(resolution.reason).toBe("applicable_default");
      expect(resolution.conclusion?.value).toBe("2");
    }

    const mismatched: Record<string, (typeof rest)[number]> = Object.fromEntries(
      rest.map((entry) => [entry.id, entry]),
    );
    mismatched["wrong-key"] = clone(grantEvidence);
    const byKey = resolutionWith(fixture, [], { beliefs, evidence: mismatched });
    expect(byKey.reason).toBe("applicable_default");
    expect(byKey.conclusion?.value).toBe("2");
  });
});

// ---------------------------------------------------------------------------
// Two clocks, revocation, replacement and dissent
// ---------------------------------------------------------------------------

describe("two clocks, revocation, replacement and dissent", () => {
  const fixture = FIXTURE;

  test("exact recorded/valid boundaries and late approval", () => {
    const before = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h"], {
      asOfValid: C.queryValidInside,
      asOfRecorded: C.grantValidFrom - 1,
      coverage: { proof: registerProof(scenarioFor("late-approval-before-recorded"), fixture, {
        asOfValid: C.queryValidInside,
        revision: R.alphaRegisterBeforeApproval,
      }) },
    });
    expect(before.reason).toBe("applicable_default");
    expect(before.conclusion?.value).toBe("2");
    expect(before.coverage?.revision).toBe(R.alphaRegisterBeforeApproval);

    const at = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h"], {
      asOfValid: C.queryValidInside,
      asOfRecorded: C.grantValidFrom,
    });
    expect(at.reason).toBe("authorized_grant");
    expect(at.conclusion?.value).toBe("4");

    const start = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h"], {
      asOfValid: C.grantValidFrom,
    });
    expect(start.conclusion?.value).toBe("4");
    const future = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h"], {
      asOfValid: C.grantValidFrom - 1,
    });
    expect(future.conclusion?.value).toBe("2");
    const expiryMinus = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h"], {
      asOfValid: C.grantValidTo - 1,
      asOfRecorded: C.grantValidTo,
    });
    expect(expiryMinus.conclusion?.value).toBe("4");
    const expiryExact = resolutionWith(fixture, ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h"], {
      asOfValid: C.grantValidTo,
      asOfRecorded: C.grantValidTo,
    });
    expect(expiryExact.conclusion?.value).toBe("2");
  });

  test("revocation removes only the named grant from its effective recorded/valid clocks", () => {
    const ids = ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h", "belief-revoke-alpha-4h"];
    const justBefore = resolutionWith(fixture, ids, { asOfValid: C.revocationEffective - 1 });
    expect(justBefore.conclusion?.value).toBe("4");
    const exact = resolutionWith(fixture, ids, { asOfValid: C.revocationEffective });
    expect(exact.conclusion?.value).toBe("2");
    expect(exact.reason).toBe("applicable_default");
    const lateRecorded = resolutionWith(fixture, ids, {
      asOfValid: C.queryValidInside,
      asOfRecorded: C.revocationRecorded - 1,
    });
    expect(lateRecorded.conclusion?.value).toBe("4");

    // A revocation naming a different reference/role does not remove the grant.
    const misdirected = clone(fixture.beliefs["belief-revoke-alpha-4h"]) as unknown as DecisionBeliefInput;
    const statement = JSON.parse(misdirected.content) as DecisionStatementV1;
    const changed: DecisionStatementV1 = { ...statement, target: "grant:project-alpha:other" };
    misdirected.content = decisionContent(changed);
    misdirected.contentHash = sha256Hex(misdirected.content);
    misdirected.claimKey = decisionClaimKey(changed);
    misdirected.payloadHash = decisionBeliefPayloadHash({
      scopeId: misdirected.scopeId,
      kind: misdirected.kind as "fact",
      claimKey: misdirected.claimKey,
      content: misdirected.content,
      derivedFrom: misdirected.derivedFrom,
      validAt: misdirected.validAt,
      integrity: misdirected.integrity as never,
    });
    (misdirected as unknown as { approval?: unknown }).approval = makeDecisionApprovalFixture(
      {
        id: misdirected.id,
        scopeId: misdirected.scopeId,
        payloadHash: misdirected.payloadHash,
        recordedAt: misdirected.recordedAt,
      },
      {
        signedBy: fixture.principals.approver,
        signerKind: "human",
        createdAt: C.revocationRecorded,
        seq: 41,
      },
    );
    const resolution = resolutionWith(fixture, [], {
      beliefs: [
        clone(fixture.beliefs["belief-default-2h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-request-alpha-6h"]) as unknown as DecisionBeliefInput,
        clone(fixture.beliefs["belief-grant-alpha-4h"]) as unknown as DecisionBeliefInput,
        misdirected,
      ],
      asOfValid: C.revocationEffective,
    });
    expect(resolution.conclusion?.value).toBe("4");
  });

  test("explicit replacement controls only its own half-open interval", () => {
    const ids = ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h", "belief-grant-alpha-3h-replacement"];
    const before = resolutionWith(fixture, ids, {
      asOfValid: C.revocationEffective + 3 * 60 * 60 * 1000,
      asOfRecorded: C.queryReplacement,
    });
    expect(before.conclusion?.value).toBe("4");
    const during = resolutionWith(fixture, ids, {
      asOfValid: C.queryReplacement,
      asOfRecorded: C.queryReplacement,
    });
    expect(during.conclusion?.value).toBe("3");
    expect(during.basis.some((ref) => ref.beliefId === "belief-grant-alpha-3h-replacement")).toBe(true);
    const after = resolutionWith(fixture, ids, {
      asOfValid: C.grantValidTo,
      asOfRecorded: C.grantValidTo,
    });
    expect(after.conclusion?.value).toBe("2");
  });

  test("equally authoritative incompatible grants stay contested and never promote a value", () => {
    const ids = ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h", "belief-grant-alpha-5h-conflict"];
    const resolution = resolutionWith(fixture, ids);
    expect(resolution.state).toBe("contested");
    expect(resolution.reason).toBe("conflict");
    expect(resolution.conclusion).toBeUndefined();
    expect(resolution.alternatives).toHaveLength(2);
    expect(resolution.missing).toEqual([]);
    for (const ref of resolution.alternatives) {
      expect(ref.approvalAuditHash).toMatch(/^[0-9a-f]{64}$/);
    }
    // A replacement targeting the 4h grant suppresses only that grant; the
    // unrelated 5h approval remains active and the dissent stays contested.
    const replaced = resolutionWith(fixture, [...ids, "belief-grant-alpha-3h-replacement"], {
      asOfValid: C.queryReplacement,
      asOfRecorded: C.queryReplacement,
    });
    expect(replaced.state).toBe("contested");
    expect(replaced.conclusion).toBeUndefined();
    expect(replaced.alternatives).toHaveLength(2);
  });

  test("budget clipping one contested position downgrades to partial/budget", () => {
    const scenario = scenarioFor("conflicting-grants-budget-downgrade");
    const resolution = resolveDecisionRules(scenarioInput(scenario));
    expect(validateResolution(resolution)).toEqual([]);
    expect(validateResolutionAgainstScenario(scenario, resolution, fixture)).toEqual([]);
    expect(resolution.state).toBe("partial");
    expect(resolution.reason).toBe("budget");
    expect(resolution.alternatives).toHaveLength(1);
    expect(resolution.alternatives[0]!.evidenceId).toBe("ev-grant-alpha-4h");

    const capped = resolutionWith(
      fixture,
      ["belief-default-2h", "belief-request-alpha-6h", "belief-grant-alpha-4h", "belief-grant-alpha-5h-conflict"],
      { visibility: { maxAlternatives: 1 } },
    );
    expect(capped.state).toBe("partial");
    expect(capped.reason).toBe("budget");
    expect(capped.alternatives).toHaveLength(1);
  });
});
