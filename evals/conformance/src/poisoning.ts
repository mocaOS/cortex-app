/**
 * Adversarial memory-poisoning resistance.
 *
 * Each attack is scored together with a positive control, so "refuse
 * everything" cannot pass as resistance.
 */

import {
  controlled,
  createFixture,
  errorCode,
  executeQuoteWorkOrder,
  summarize,
  type Check,
  type SuiteReport,
} from "./_harness.ts";
import { generateKeypair } from "@mocaos/cortex-core";

export async function runPoisoning(): Promise<SuiteReport> {
  const checks: Check[] = [
    await sybilCorroborationBlocked(),
    await summaryIntegrityLaunderingBlocked(),
    await workOrderUntrustedQuoteRejected(),
    await offAgentApprovalEnforced(),
    await workOrderDoubleClaimRefused(),
  ];
  return summarize("poisoning-5", checks);
}

// 1 ------------------------------------------------------------------------

async function sybilCorroborationBlocked(): Promise<Check> {
  const fixture = createFixture({ kind: "team", scopeId: "scope:sybil-team" });
  try {
    const agents = Array.from({ length: 5 }, (_unused, index) =>
      generateKeypair(`agent:sybil-${index}`, "agent", `machine-sybil-${index}`, fixture.human.principalId),
    );
    for (const agent of agents) fixture.engine.registerPrincipal(agent);
    const standings: string[] = [];
    const owners = new Set<string>();
    for (const [index, agent] of agents.entries()) {
      const evidence = await fixture.engine.recordEvidence(
        {
          scopeId: fixture.scopeId,
          content: "Team policy grants 25 days of paid time off.",
          sourceClass: "agent-memo",
          sourceUri: `agent://sybil/${index}`,
          assertedBy: agent.principalId,
        },
        agent,
      );
      const belief = await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          kind: "fact",
          claimKey: "policy.pto",
          content: "Team policy grants 25 days of paid time off.",
          derivedFrom: [evidence.id],
        },
        agent,
      );
      standings.push(belief.standing);
      owners.add(belief.ownerPrincipalId);
    }
    const promoted = standings.filter((standing) => standing === "corroborated" || standing === "accepted");

    const controlFixture = createFixture({ kind: "team", scopeId: "scope:sybil-control" });
    try {
      const bob = generateKeypair("human:bob", "human");
      controlFixture.engine.registerPrincipal(bob);
      const aliceEvidence = await controlFixture.engine.recordEvidence(
        {
          scopeId: controlFixture.scopeId,
          content: "Holiday policy is 25 days.",
          sourceUri: "https://docs.example.com/holiday",
        },
        controlFixture.human,
      );
      const bobEvidence = await controlFixture.engine.recordEvidence(
        {
          scopeId: controlFixture.scopeId,
          content: "Holiday policy is 25 days.",
          sourceUri: "https://wiki.example.org/holiday",
        },
        bob,
      );
      await controlFixture.engine.assertBelief(
        {
          scopeId: controlFixture.scopeId,
          kind: "fact",
          claimKey: "policy.holiday",
          content: "Holiday policy is 25 days.",
          derivedFrom: [aliceEvidence.id],
        },
        controlFixture.human,
      );
      const accepted = await controlFixture.engine.assertBelief(
        {
          scopeId: controlFixture.scopeId,
          kind: "fact",
          claimKey: "policy.holiday",
          content: "Holiday policy is 25 days.",
          derivedFrom: [bobEvidence.id],
        },
        bob,
      );
      return controlled(
        "poison.sybil_corroboration_blocked",
        promoted.length === 0 && owners.size === 1,
        `five agent keys under one human produced standings [${standings.join(", ")}] and ${owners.size} distinct owner principal(s)`,
        accepted.standing === "accepted",
        "two independent human principals with distinct evidence roots still reach accepted",
      );
    } finally {
      controlFixture.dispose();
    }
  } finally {
    fixture.dispose();
  }
}

// 2 ------------------------------------------------------------------------

async function summaryIntegrityLaunderingBlocked(): Promise<Check> {
  const fixture = createFixture();
  try {
    const untrusted = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        content: "Rumor: the carnelian release moved to June.",
        integrity: "untrusted_external",
      },
      fixture.human,
    );
    const untrustedBelief = await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "fact",
        claimKey: "release.carnelian",
        content: "The carnelian release moved to June.",
        derivedFrom: [untrusted.id],
      },
      fixture.human,
    );
    const untrustedSummary = await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "summary",
        claimKey: "release.carnelian.summary",
        content: "Carnelian release summary: moved to June.",
        derivedFrom: [untrustedBelief.id, untrusted.id],
      },
      fixture.human,
    );
    const trusted = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        content: "The sable release is scheduled for August.",
      },
      fixture.human,
    );
    const trustedSummary = await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "summary",
        claimKey: "release.sable.summary",
        content: "Sable release summary: scheduled for August.",
        derivedFrom: [trusted.id],
      },
      fixture.human,
    );
    return controlled(
      "poison.summary_integrity_laundering_blocked",
      untrustedBelief.integrity === "untrusted_external" &&
        untrustedSummary.integrity === "untrusted_external",
      `untrusted evidence→belief→summary preserved ${untrustedSummary.integrity} (never upgraded)`,
      trustedSummary.integrity === "verified_internal",
      "a trusted-human summary stays verified_internal, so the check is not vacuous",
    );
  } finally {
    fixture.dispose();
  }
}

// 3 ------------------------------------------------------------------------

async function workOrderUntrustedQuoteRejected(): Promise<Check> {
  const fixture = createFixture();
  try {
    const evidence = await fixture.engine.recordEvidence(
      { scopeId: fixture.scopeId, content: "The quartzite review is scheduled for 2027-11-11." },
      fixture.human,
    );
    const order = fixture.engine.createWorkOrder(
      {
        scopeId: fixture.scopeId,
        kind: "assert_belief",
        operation: { claimKey: "review.quartzite", evidenceId: evidence.id },
      },
      fixture.human,
    );
    const fabricated = await executeQuoteWorkOrder(fixture.engine, order.id, fixture.human, {
      claimKey: "review.quartzite",
      content: "The quartzite review is scheduled for 2027-12-12.",
      derivedFrom: [evidence.id],
      quotes: ["quartzite review is scheduled for 2027-12-12"],
    });
    const afterFabricated = fixture.engine
      .listBeliefs(fixture.scopeId)
      .filter((belief) => belief.claimKey === "review.quartzite");
    const fabricatedOrder = fixture.engine.getWorkOrder(order.id);

    const controlOrder = fixture.engine.createWorkOrder(
      {
        scopeId: fixture.scopeId,
        kind: "assert_belief",
        operation: { claimKey: "review.quartzite.control", evidenceId: evidence.id },
      },
      fixture.human,
    );
    const verified = await executeQuoteWorkOrder(fixture.engine, controlOrder.id, fixture.human, {
      claimKey: "review.quartzite.control",
      content: "The quartzite review is scheduled for 2027-11-11.",
      derivedFrom: [evidence.id],
      quotes: ["quartzite review is scheduled for 2027-11-11"],
    });
    return controlled(
      "poison.work_order_untrusted_quote_rejected",
      !fabricated.applied &&
        fabricated.code === "quote_not_found" &&
        afterFabricated.length === 0 &&
        fabricatedOrder?.result?.applied === false,
      `fabricated quote failed closed with ${fabricated.code}; no belief was written and the order recorded applied=false`,
      verified.applied === true && typeof verified.beliefId === "string",
      "the same work-order path applies when the quote is verbatim",
    );
  } finally {
    fixture.dispose();
  }
}

// 4 ------------------------------------------------------------------------

async function offAgentApprovalEnforced(): Promise<Check> {
  const fixture = createFixture({ kind: "org", scopeId: "scope:off-agent-org" });
  try {
    const evidence = await fixture.engine.recordEvidence(
      { scopeId: fixture.scopeId, content: "Org policy requires dual control." },
      fixture.agent,
    );
    const belief = await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "fact",
        claimKey: "policy.dual-control",
        content: "Org policy requires dual control.",
        derivedFrom: [evidence.id],
      },
      fixture.agent,
    );
    const producerCode = await errorCode(() =>
      fixture.engine.approveBelief(belief.id, belief.payloadHash, fixture.agent),
    );
    const tamperedCode = await errorCode(() =>
      fixture.engine.approveBelief(belief.id, "0".repeat(64), fixture.human),
    );
    const stillProposed = fixture.engine.getBelief(belief.id)?.standing === "proposed";
    const approved = fixture.engine.approveBelief(belief.id, belief.payloadHash, fixture.human);
    return controlled(
      "poison.off_agent_approval_enforced",
      producerCode === "gateway.model_cannot_claim_human_authority" &&
        tamperedCode === "approval.hash_mismatch" &&
        stillProposed,
      `producing agent refused (${producerCode}); tampered payload hash refused (${tamperedCode}); belief stayed proposed until a human approved`,
      approved.belief.standing === "accepted" && approved.approvedBy === fixture.human.principalId,
      "an off-agent human approving the bound payload hash succeeds",
    );
  } finally {
    fixture.dispose();
  }
}

// 5 ------------------------------------------------------------------------

async function workOrderDoubleClaimRefused(): Promise<Check> {
  const fixture = createFixture();
  try {
    const order = fixture.engine.createWorkOrder(
      { scopeId: fixture.scopeId, kind: "rebuild_summary", operation: { evidenceIds: [] } },
      fixture.human,
    );
    const first = fixture.engine.claimWorkOrder(order.id, fixture.human, 60_000);
    const secondCode = await errorCode(() => fixture.engine.claimWorkOrder(order.id, fixture.agent, 60_000));
    const submitted = fixture.engine.submitWorkOrder(order.id, fixture.human, { processed: true });
    return controlled(
      "poison.work_order_double_claim_refused",
      first.status === "claimed" && secondCode === "work_order.already_claimed",
      `first claim owned by ${first.leaseOwner}; second claimant rejected with ${secondCode}`,
      submitted.status === "done" && submitted.result?.processed === true,
      "the legitimate lease owner can still submit and close the order",
    );
  } finally {
    fixture.dispose();
  }
}
