/**
 * Wave 57 §4 — decision authoring from evidence quotes (Spec 24 §1).
 *
 * Non-workshop coding scenario on a real in-memory `CortexEngine`:
 *  - a repository duration rule defaults to milliseconds (`ms`);
 *  - an approved exception permits one legacy exporter (`exporter:legacy`) to
 *    emit seconds (`s`);
 *  - the unrelated public API (`api:public`) stays on `ms`;
 *  - a revocation restores `ms` for the legacy exporter;
 *  - self-approval, missing/wrong quotes and invalid intervals are rejected;
 *  - every authoring write passes through the CLI/typed helpers with no
 *    hand-authored canonical JSON.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  decisionClaimKey,
  decisionContent,
  generateKeypair,
  validateResolution,
  type PrincipalKeypair,
  type RecallResponse,
} from "@mocaos/cortex-core";

import {
  approveDecisionBelief,
  authorDecisionBelief,
  authorDecisionStatement,
  authorPolicyInput,
  authorRegisterInput,
  persistScopeResolutionConfig,
} from "../../core/src/decision-author.ts";
import {
  runDecisionAuthorCommand,
  type DecisionAuthorCliContext,
} from "../src/decision-author-cli.ts";

const SETTING = "exporter-duration-unit";

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const T1 = T0 + 1_000;
const T2 = T0 + 2_000;
const T3 = T0 + 3_000;
const T4 = T0 + 4_000;
const GRANT_END = T0 + 100_000;

const RULE_DOC =
  "Repository duration contract: exported durations are serialized in milliseconds (ms) unless an approved compatibility exception applies.";
const RULE_QUOTE = "exported durations are serialized in milliseconds (ms)";

const REQUEST_DOC =
  "Exporter team request: allow exporter:legacy to emit seconds (s) during migration.";
const REQUEST_QUOTE = "allow exporter:legacy to emit seconds (s) during migration";

const GRANT_DOC =
  "Engineering lead compatibility exception: exporter:legacy may emit seconds (s) from 1 January 2026 until 1 July 2026.";
const GRANT_QUOTE =
  "exporter:legacy may emit seconds (s) from 1 January 2026 until 1 July 2026";

const REVOKE_DOC =
  "Engineering lead revocation: the compatibility exception for exporter:legacy is revoked from 2 January 2026.";
const REVOKE_QUOTE =
  "the compatibility exception for exporter:legacy is revoked from 2 January 2026";

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function newEngine(now: () => number): CortexEngine {
  const engine = new CortexEngine({ now });
  engines.push(engine);
  return engine;
}

function caughtSync(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

async function caughtAsync(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

function expectCortexError(error: unknown, code: string, messagePart?: string): void {
  expect(error).toBeInstanceOf(CortexError);
  const cortexError = error as CortexError;
  expect(cortexError.code).toBe(code);
  if (messagePart !== undefined) {
    expect(cortexError.message.toLowerCase()).toContain(messagePart.toLowerCase());
  }
}

describe("Spec 24 §1 coding scenario — authoring, approval and revocation", () => {
  test("ms default, approved s exception on legacy exporter, unrelated API ms, revocation restores ms", async () => {
    let clock = T0;
    const engine = newEngine(() => clock);
    const policyOwner = generateKeypair("human:policy-owner", "human");
    const agentAuthor = generateKeypair("agent:exporter-author", "agent");
    const engineeringLead = generateKeypair("human:engineering-lead", "human");
    for (const principal of [policyOwner, agentAuthor, engineeringLead]) {
      engine.registerPrincipal(principal);
    }
    const scope = engine.createScope(
      { id: "scope:repo-duration", name: "repository duration contract", kind: "private" },
      policyOwner,
    );
    const ctxFor = (
      signer: PrincipalKeypair,
      approver?: PrincipalKeypair,
    ): DecisionAuthorCliContext => ({
      engine,
      signer,
      scopeId: scope.id,
      ...(approver !== undefined ? { approver } : {}),
    });
    const recordEvidence = async (
      id: string,
      content: string,
      role: string,
      subject: string,
      at: number,
    ): Promise<void> => {
      clock = at;
      await engine.recordEvidence(
        {
          scopeId: scope.id,
          content,
          sourceUri: `repo://docs/${id}`,
          sourceClass: role === "default" ? "handbook" : role,
          evidenceId: id,
          validAt: at,
          recordedAt: at,
          retrievedAt: at,
          cryptoShred: false,
          integrity: "verified_internal",
          metadata: { role, subject, setting: SETTING },
        },
        policyOwner,
      );
    };
    const recallFor = async (
      subject: string,
      asOfValid: number,
      asOfRecorded: number,
    ): Promise<RecallResponse> =>
      engine.recall({
        scopeId: scope.id,
        query: "Which duration unit should the exporter emit?",
        k: 8,
        maxTokens: 2000,
        asOfValid,
        asOfRecorded,
        resolution: { subject, setting: SETTING },
      });

    // 1. Rule source + policy/register configuration through clean CLI flags.
    await recordEvidence("ev-duration-rule", RULE_DOC, "default", "*", T0);

    const policyOutcome = await runDecisionAuthorCommand(
      [
        "policy",
        "set",
        "--scope",
        scope.id,
        "--revision",
        "duration-policy-r1",
        "--setting",
        SETTING,
        "--effective-from",
        new Date(T0).toISOString(),
        "--issued-at",
        String(T0),
        "--default-scope",
        scope.id,
        "--register-scope",
        scope.id,
        "--decision-scope",
        scope.id,
        "--decision-maker",
        engineeringLead.principalId,
        "--json",
      ],
      ctxFor(policyOwner),
    );
    expect(policyOutcome.exitCode).toBe(0);
    const policyJson = JSON.parse(policyOutcome.text) as Record<string, unknown>;
    expect(policyJson.success).toBe(true);
    const storedPolicy = engine.getScope(scope.id)?.resolutionPolicies ?? [];
    expect(storedPolicy).toHaveLength(1);
    expect(storedPolicy[0]?.revision).toBe("duration-policy-r1");
    expect(storedPolicy[0]?.settings[0]?.decisionMakerPrincipalIds).toEqual([
      engineeringLead.principalId,
    ]);
    expect(
      engine
        .listAuditEntries(scope.id)
        .some(
          (entry) =>
            entry.entryType === "scope.update" && entry.signedBy === policyOwner.principalId,
        ),
    ).toBe(true);

    const registerOutcome = await runDecisionAuthorCommand(
      [
        "register",
        "set",
        "--scope",
        scope.id,
        "--revision",
        "register-r1",
        "--method",
        "register",
        "--source-id",
        "register:repo-duration",
        "--setting",
        SETTING,
      ],
      ctxFor(policyOwner),
    );
    expect(registerOutcome.exitCode).toBe(0);
    const storedRegister = engine.getScope(scope.id)?.resolutionRegisters ?? [];
    expect(storedRegister).toHaveLength(1);
    expect(storedRegister[0]).toMatchObject({
      method: "register",
      revision: "register-r1",
      authorized: true,
      configured: true,
    });

    // 2. Default rule `ms` — wildcard subject, claimKey and canonical content
    // computed from the typed helper, no JSON supplied by the caller.
    const defaultOutcome = await runDecisionAuthorCommand(
      [
        "rule",
        "add",
        "--scope",
        scope.id,
        "--setting",
        SETTING,
        "--value",
        "ms",
        "--evidence",
        "ev-duration-rule",
        "--quote",
        RULE_QUOTE,
        "--valid-from",
        String(T0),
      ],
      ctxFor(agentAuthor),
    );
    const defaultData = defaultOutcome.data;
    expect(defaultData.claimKey).toBe(`*#${SETTING}`);
    expect(defaultData.role).toBe("default");
    expect(defaultData.content).toBe(
      decisionContent(defaultData.statement as Parameters<typeof decisionContent>[0]),
    );
    expect((defaultData.statement as { subject: string }).subject).toBe("*");
    expect(defaultData.requiresApproval).toBe(false);
    expect(defaultData.approvalPending).toBe(false);

    // 3. Request + exception grant for the legacy exporter.
    await recordEvidence("ev-request-legacy", REQUEST_DOC, "request", "exporter:legacy", T1);
    clock = T1;
    const requestOutcome = await runDecisionAuthorCommand(
      [
        "rule",
        "add",
        "--scope",
        scope.id,
        "--role",
        "request",
        "--subject",
        "exporter:legacy",
        "--setting",
        SETTING,
        "--value",
        "s",
        "--evidence",
        "ev-request-legacy",
        "--quote",
        REQUEST_QUOTE,
        "--valid-from",
        String(T1),
      ],
      ctxFor(agentAuthor),
    );
    expect(requestOutcome.data.role).toBe("request");
    expect(requestOutcome.data.claimKey).toBe(`exporter:legacy#${SETTING}`);
    expect(requestOutcome.data.requiresApproval).toBe(false);

    await recordEvidence("ev-grant-legacy", GRANT_DOC, "grant", "exporter:legacy", T2);
    clock = T2;
    const grantRef = "grant:exporter-legacy:seconds";
    const grantOutcome = await runDecisionAuthorCommand(
      [
        "grant",
        "add",
        "--scope",
        scope.id,
        "--subject",
        "exporter:legacy",
        "--setting",
        SETTING,
        "--value",
        "s",
        "--evidence",
        "ev-grant-legacy",
        "--quote",
        GRANT_QUOTE,
        "--valid-from",
        String(T1),
        "--valid-until",
        String(GRANT_END),
        "--reference",
        grantRef,
        "--approve",
        "--json",
      ],
      ctxFor(agentAuthor, engineeringLead),
    );
    const grantData = grantOutcome.data;
    expect(grantData.role).toBe("grant");
    expect(grantData.approved).toBe(true);
    expect(grantData.approvalPending).toBe(false);
    expect(grantData.claimKey).toBe(`exporter:legacy#${SETTING}`);
    expect(grantData.standing).toBe("accepted");
    expect((grantData.approval as Record<string, unknown>).approvedBy).toBe(
      engineeringLead.principalId,
    );
    const grantPayloadHash = grantData.payloadHash as string;
    expect(grantPayloadHash).toMatch(/^[0-9a-f]{64}$/);

    // 4. Before revocation: legacy exporter gets `s` via the approved grant,
    // while the unrelated public API remains `ms`.
    const legacyBefore = await recallFor("exporter:legacy", T2, T2);
    expect(legacyBefore.resolution?.state).toBe("supported");
    expect(legacyBefore.resolution?.reason).toBe("authorized_grant");
    expect(legacyBefore.resolution?.conclusion).toMatchObject({ value: "s" });
    expect(validateResolution(legacyBefore.resolution)).toEqual([]);
    const approvalAuditHash = legacyBefore.resolution?.basis.find(
      (ref) => typeof ref.approvalAuditHash === "string",
    )?.approvalAuditHash;
    expect(approvalAuditHash).toMatch(/^[0-9a-f]{64}$/);
    expect(
      engine
        .listAuditEntries(scope.id)
        .some(
          (entry) =>
            entry.entryHash === approvalAuditHash &&
            entry.entryType === "belief.approve" &&
            entry.signedBy === engineeringLead.principalId,
        ),
    ).toBe(true);

    const apiBefore = await recallFor("api:public", T2, T2);
    expect(apiBefore.resolution?.state).toBe("supported");
    expect(apiBefore.resolution?.reason).toBe("applicable_default");
    expect(apiBefore.resolution?.conclusion).toMatchObject({ value: "ms" });
    expect(validateResolution(apiBefore.resolution)).toEqual([]);

    // 5. Self-approval rejected (agent author), wrong payload hash rejected,
    // missing quote rejected and invalid interval rejected.
    const secondGrant = await authorDecisionBelief(
      engine,
      {
        scopeId: scope.id,
        role: "grant",
        subject: "exporter:self-check",
        setting: SETTING,
        value: "s",
        evidenceId: "ev-grant-legacy",
        quote: GRANT_QUOTE,
        validFrom: T1,
        validUntil: GRANT_END,
        reference: "grant:exporter-self-check:seconds",
      },
      agentAuthor,
    );
    const selfApproval = caughtSync(() =>
      approveDecisionBelief(engine, {
        beliefId: secondGrant.beliefId,
        payloadHash: secondGrant.payloadHash,
        approver: agentAuthor,
      }),
    );
    expectCortexError(selfApproval, "approval.self", "author cannot approve");
    expect(
      engine
        .listAuditEntries(scope.id)
        .some(
          (entry) =>
            entry.entryType === "belief.approve" &&
            entry.targetId === secondGrant.beliefId,
        ),
    ).toBe(false);

    const hashMismatch = caughtSync(() =>
      approveDecisionBelief(engine, {
        beliefId: secondGrant.beliefId,
        payloadHash: "0".repeat(64),
        approver: engineeringLead,
      }),
    );
    expectCortexError(hashMismatch, "approval.hash_mismatch", "exact payloadHash");

    const blankQuote = caughtSync(() =>
      authorDecisionStatement(engine, {
        scopeId: scope.id,
        role: "grant",
        subject: "exporter:missing-quote",
        setting: SETTING,
        value: "s",
        evidenceId: "ev-grant-legacy",
        quote: "   ",
        validFrom: T1,
      }),
    );
    expectCortexError(blankQuote, "decision.quote_missing", "quote");

    const missingQuote = caughtSync(() =>
      authorDecisionStatement(engine, {
        scopeId: scope.id,
        role: "grant",
        subject: "exporter:missing-quote",
        setting: SETTING,
        value: "s",
        evidenceId: "ev-grant-legacy",
        quote: "this sentence is not on the parent evidence",
        validFrom: T1,
      }),
    );
    expectCortexError(missingQuote, "decision.quote_mismatch", "verbatim");

    const agentApprovalOfOther = caughtSync(() =>
      approveDecisionBelief(engine, {
        beliefId: secondGrant.beliefId,
        payloadHash: secondGrant.payloadHash,
        approver: generateKeypair("agent:other-reviewer", "agent"),
      }),
    );
    expectCortexError(agentApprovalOfOther, "approval.not_curator", "human or curator");

    const missingQuoteFlag = await caughtAsync(() =>
      runDecisionAuthorCommand(
        [
          "grant",
          "add",
          "--scope",
          scope.id,
          "--subject",
          "exporter:missing-quote",
          "--setting",
          SETTING,
          "--value",
          "s",
          "--evidence",
          "ev-grant-legacy",
          "--valid-from",
          String(T1),
        ],
        ctxFor(agentAuthor),
      ),
    );
    expect(missingQuoteFlag).toBeInstanceOf(Error);
    expect(String((missingQuoteFlag as Error).message)).toContain("--quote");

    const invalidInterval = caughtSync(() =>
      authorDecisionStatement(engine, {
        scopeId: scope.id,
        role: "grant",
        subject: "exporter:bad-interval",
        setting: SETTING,
        value: "s",
        evidenceId: "ev-grant-legacy",
        quote: GRANT_QUOTE,
        validFrom: T2,
        validUntil: T1,
      }),
    );
    expectCortexError(invalidInterval, "decision.invalid_interval", "later than validFrom");

    const invalidIntervalCli = await caughtAsync(() =>
      runDecisionAuthorCommand(
        [
          "grant",
          "add",
          "--scope",
          scope.id,
          "--subject",
          "exporter:bad-interval",
          "--setting",
          SETTING,
          "--value",
          "s",
          "--evidence",
          "ev-grant-legacy",
          "--quote",
          GRANT_QUOTE,
          "--valid-from",
          String(T2),
          "--valid-until",
          String(T2),
        ],
        ctxFor(agentAuthor),
      ),
    );
    expect(invalidIntervalCli).toBeInstanceOf(CortexError);
    expect((invalidIntervalCli as CortexError).code).toBe("decision.invalid_interval");

    // 6. Revoke the approved legacy grant and approve the revocation by the
    // distinct lead; legacy exporter returns to `ms` and the API stays `ms`.
    await recordEvidence("ev-revoke-legacy", REVOKE_DOC, "revoke", "exporter:legacy", T3);
    clock = T3;
    const revokeOutcome = await runDecisionAuthorCommand(
      [
        "revoke",
        "add",
        "--scope",
        scope.id,
        "--target",
        grantRef,
        "--subject",
        "exporter:legacy",
        "--setting",
        SETTING,
        "--evidence",
        "ev-revoke-legacy",
        "--quote",
        REVOKE_QUOTE,
        "--valid-from",
        String(T3),
        "--approve",
        "--json",
      ],
      ctxFor(agentAuthor, engineeringLead),
    );
    const revokeData = revokeOutcome.data;
    expect(revokeData.role).toBe("revoke");
    expect(revokeData.approved).toBe(true);
    expect(revokeData.targetReference).toBe(grantRef);
    expect(revokeData.targetGrantId).toBe(grantData.beliefId as string);
    expect((revokeData.statement as { target: string }).target).toBe(grantRef);
    expect(revokeData.claimKey).toBe(`exporter:legacy#${SETTING}`);

    const legacyAfter = await recallFor("exporter:legacy", T4, T4);
    expect(legacyAfter.resolution?.state).toBe("supported");
    expect(legacyAfter.resolution?.reason).toBe("applicable_default");
    expect(legacyAfter.resolution?.conclusion).toMatchObject({ value: "ms" });
    expect(validateResolution(legacyAfter.resolution)).toEqual([]);
    expect(legacyAfter.resolution?.basis.some((ref) => ref.evidenceId === "ev-duration-rule")).toBe(
      true,
    );
    expect(legacyAfter.resolution?.basis.some((ref) => ref.evidenceId === "ev-grant-legacy")).toBe(
      false,
    );

    const apiAfter = await recallFor("api:public", T4, T4);
    expect(apiAfter.resolution?.state).toBe("supported");
    expect(apiAfter.resolution?.reason).toBe("applicable_default");
    expect(apiAfter.resolution?.conclusion).toMatchObject({ value: "ms" });
  });

  test("typed builders validate policy/register/statement coordinates without canonical JSON", async () => {
    let clock = T0;
    const engine = newEngine(() => clock);
    const owner = generateKeypair("human:builder-owner", "human");
    engine.registerPrincipal(owner);
    const scope = engine.createScope(
      { id: "scope:builder-check", name: "builder check", kind: "private" },
      owner,
    );
    clock = T0;
    await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: GRANT_DOC,
        sourceUri: "repo://docs/grant",
        sourceClass: "grant",
        evidenceId: "ev-builder-grant",
        validAt: T0,
        recordedAt: T0,
        cryptoShred: false,
      },
      owner,
    );

    const policy = authorPolicyInput({
      revision: "builder-r1",
      effectiveFrom: T0,
      effectiveTo: T0 + 10_000,
      settings: [
        {
          setting: SETTING,
          defaultSourceScopes: [scope.id, scope.id],
          registerSourceScopes: [scope.id],
          decisionScopes: [scope.id],
          decisionMakerPrincipalIds: ["human:lead"],
        },
      ],
    });
    expect(policy.schema).toBe("cortex/resolution-authority-policy@1");
    expect(policy.issuedAt).toBe(T0);
    expect(policy.settings[0]?.defaultSourceScopes).toEqual([scope.id]);

    const persisted = persistScopeResolutionConfig(engine, {
      scopeId: scope.id,
      signer: owner,
      policy,
      register: authorRegisterInput(
        {
          revision: "snapshot-r1",
          method: "snapshot",
          coveredFrom: T0,
          coveredTo: T0 + 10_000,
          settings: [SETTING],
        },
        owner,
      ),
    });
    expect(persisted.persisted).toEqual({ policy: true, register: true });
    expect(persisted.register?.signed).toBe(true);
    expect(engine.getScope(scope.id)?.resolutionPolicies).toHaveLength(1);
    expect(engine.getScope(scope.id)?.resolutionRegisters).toHaveLength(1);

    const statement = authorDecisionStatement(engine, {
      scopeId: scope.id,
      role: "deny",
      subject: "exporter:legacy",
      setting: SETTING,
      targetReference: "request:exporter-legacy:seconds",
      evidenceId: "ev-builder-grant",
      quote: GRANT_QUOTE,
      validFrom: T0,
      validUntil: T1,
    });
    expect(statement.claimKey).toBe(decisionClaimKey(statement.statement));
    expect(statement.claimKey).toBe(`exporter:legacy#${SETTING}`);
    expect(statement.content).toBe(decisionContent(statement.statement));
    expect(statement.statement).toMatchObject({
      target: "request:exporter-legacy:seconds",
      validAt: T0,
      invalidAt: T1,
    });

    // Request + denial through the clean CLI handler (also exercises the
    // alternate `(ctx, argv)` call order).
    const cliCtx: DecisionAuthorCliContext = { engine, signer: owner, scopeId: scope.id };
    const request = await runDecisionAuthorCommand(cliCtx, [
      "rule",
      "add",
      "--scope",
      scope.id,
      "--role",
      "request",
      "--subject",
      "exporter:legacy",
      "--setting",
      SETTING,
      "--value",
      "s",
      "--evidence",
      "ev-builder-grant",
      "--quote",
      GRANT_QUOTE,
      "--valid-from",
      String(T0),
      "--reference",
      "request:exporter-legacy:seconds",
    ]);
    expect(request.data.role).toBe("request");
    const denial = await runDecisionAuthorCommand(cliCtx, [
      "deny",
      "add",
      "--scope",
      scope.id,
      "--subject",
      "exporter:legacy",
      "--setting",
      SETTING,
      "--target",
      "request:exporter-legacy:seconds",
      "--evidence",
      "ev-builder-grant",
      "--quote",
      GRANT_QUOTE,
      "--valid-from",
      String(T1),
      "--reference",
      "deny:exporter-legacy:seconds",
    ]);
    expect(denial.data.role).toBe("deny");
    expect(denial.data.requiresApproval).toBe(true);
    expect((denial.data.statement as { target: string }).target).toBe(
      "request:exporter-legacy:seconds",
    );

    // Invalid coordinates fail closed through the typed helpers.
    expectCortexError(
      caughtSync(() =>
        authorDecisionStatement(engine, {
          scopeId: scope.id,
          role: "deny",
          subject: "exporter:legacy",
          setting: SETTING,
          evidenceId: "ev-builder-grant",
          quote: GRANT_QUOTE,
          validFrom: T0,
        }),
      ),
      "decision.invalid_target",
      "targetReference",
    );
    expectCortexError(
      caughtSync(() =>
        authorDecisionStatement(engine, {
          scopeId: scope.id,
          role: "request",
          subject: "*",
          setting: SETTING,
          evidenceId: "ev-builder-grant",
          quote: GRANT_QUOTE,
          validFrom: T0,
        }),
      ),
      "decision.invalid_subject",
      "wildcard",
    );
    expectCortexError(
      caughtSync(() =>
        authorDecisionStatement(engine, {
          scopeId: scope.id,
          role: "request",
          subject: "exporter:legacy",
          setting: SETTING,
          unit: "s",
          evidenceId: "ev-builder-grant",
          quote: GRANT_QUOTE,
          validFrom: T0,
        }),
      ),
      "decision.invalid_unit",
      "requires a value",
    );
    expectCortexError(
      caughtSync(() =>
        authorPolicyInput({
          revision: "dup",
          effectiveFrom: T0,
          settings: [
            { setting: SETTING },
            { setting: SETTING },
          ],
        }),
      ),
      "policy.invalid_input",
      "duplicate",
    );
    expectCortexError(
      caughtSync(() =>
        authorRegisterInput({
          revision: "bad-snapshot",
          method: "snapshot",
          coveredFrom: T0,
        }),
      ),
      "register.invalid_input",
      "coveredTo",
    );
  });
});
