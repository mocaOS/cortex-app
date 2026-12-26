/**
 * Wave 65 — observation consolidation tests.
 *
 * Covers exact/near-duplicate source preservation, OB-07 anti-Sybil
 * reinforcement (same root and/or same principal repetition), explicit
 * supersedes/contested evolution without history loss, tag/scope isolation for
 * preferences, and the quote-verified model refinement seam including
 * all-or-nothing rejection of ungrounded proposals.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_MIN_DISTINCT_EVIDENCE_ROOTS,
  DEFAULT_MIN_DISTINCT_PRINCIPALS,
  OBSERVATION_CONSOLIDATION_SCHEMA,
  applyVerifiedModelConsolidation,
  consolidateObservationsDeterministic,
  normalizeObservationValue,
  type ModelConsolidationProposal,
  type ObservationCandidate,
  type StoredEvidence,
} from "../src/p65-consolidation.ts";

const SCOPE = "scope:project-alpha";
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
const T1 = T0 + 60_000;
const T2 = T0 + 120_000;

function candidate(
  overrides: Partial<ObservationCandidate> &
    Pick<
      ObservationCandidate,
      "subject" | "attribute" | "value" | "principalId" | "evidenceId" | "evidenceRootId" | "quote"
    >,
): ObservationCandidate {
  return {
    scopeId: SCOPE,
    kind: "observation",
    ...overrides,
  };
}

function quoteSpan(content: string, quote: string): { quoteStart: number; quoteEnd: number } {
  const quoteStart = content.indexOf(quote);
  if (quoteStart < 0) throw new Error(`quote not found in fixture: ${quote}`);
  return { quoteStart, quoteEnd: quoteStart + quote.length };
}

describe("consolidateObservationsDeterministic — dedup and provenance", () => {
  test("merges normalized exact and near-duplicate claims while preserving every source span", () => {
    const content1 = "Alice prefers dark mode in every editor.";
    const content2 = "Bob prefers dark mode too.";
    const content3 = "Carol noted: prefers dark mode in the editor.";
    const quote1 = "prefers dark mode";
    const quote2 = "prefers dark mode too";
    const quote3 = "prefers dark mode in the editor";

    const result = consolidateObservationsDeterministic(
      [
        candidate({
          subject: "Alice",
          attribute: "theme",
          value: "prefers dark mode",
          principalId: "human:alice",
          evidenceId: "ev-1",
          evidenceRootId: "root:one",
          quote: quote1,
          sourceUri: "memory://turn/1",
          ...quoteSpan(content1, quote1),
        }),
        candidate({
          subject: "alice",
          attribute: "THEME",
          value: "  Prefers   Dark Mode. ",
          principalId: "human:bob",
          evidenceId: "ev-2",
          evidenceRootId: "root:two",
          quote: quote2,
          ...quoteSpan(content2, quote2),
        }),
        candidate({
          subject: "Alice",
          attribute: "theme",
          value: "prefers dark mode in the editor",
          principalId: "human:carol",
          evidenceId: "ev-3",
          evidenceRootId: "root:three",
          quote: quote3,
          ...quoteSpan(content3, quote3),
        }),
      ],
      [],
    );

    expect(result.schema).toBe(OBSERVATION_CONSOLIDATION_SCHEMA);
    expect(result.observations).toHaveLength(1);
    const observation = result.observations[0]!;
    expect(observation.normalizedValue).toBe("prefers dark mode");
    expect(observation.sources).toHaveLength(3);
    expect(observation.sources.map((source) => source.evidenceId).sort()).toEqual([
      "ev-1",
      "ev-2",
      "ev-3",
    ]);
    expect(observation.sources.map((source) => source.evidenceRootId).sort()).toEqual([
      "root:one",
      "root:three",
      "root:two",
    ]);
    expect(observation.sources.map((source) => source.principalId).sort()).toEqual([
      "human:alice",
      "human:bob",
      "human:carol",
    ]);

    const source1 = observation.sources.find((source) => source.evidenceId === "ev-1")!;
    expect(source1.quote).toBe(quote1);
    expect(source1.quoteStart).toBe(content1.indexOf(quote1));
    expect(source1.quoteEnd).toBe(content1.indexOf(quote1) + quote1.length);
    expect(source1.sourceUri).toBe("memory://turn/1");

    const source2 = observation.sources.find((source) => source.evidenceId === "ev-2")!;
    expect(source2.quote).toBe(quote2);
    expect(content2.slice(source2.quoteStart!, source2.quoteEnd!)).toBe(quote2);

    expect(observation.support.sourceCount).toBe(3);
    expect(observation.support.distinctEvidenceRoots).toBe(3);
    expect(observation.support.distinctPrincipals).toBe(3);
    expect(observation.standing).toBe("corroborated");
    expect(observation.authoritativePolicy).toBe(false);
    expect(result.counts.newObservations).toBe(1);
    expect(result.counts.mergedDuplicates).toBe(2);
  });

  test("does not collapse conflicting numeric values as near duplicates", () => {
    const result = consolidateObservationsDeterministic(
      [
        candidate({
          subject: "service",
          attribute: "port",
          value: "port 8080",
          principalId: "human:alice",
          evidenceId: "ev-1",
          evidenceRootId: "root:one",
          quote: "port 8080",
          validAt: T0,
        }),
        candidate({
          subject: "service",
          attribute: "port",
          value: "port 8081",
          principalId: "human:bob",
          evidenceId: "ev-2",
          evidenceRootId: "root:two",
          quote: "port 8081",
          validAt: T0,
        }),
      ],
      [],
    );

    expect(result.observations).toHaveLength(2);
    expect(result.links).toHaveLength(1);
    expect(result.links[0]!.kind).toBe("contested");
    expect(normalizeObservationValue("Port 8080.")).toBe("port 8080");
  });

  test("is deterministic across candidate order", () => {
    const candidates: ObservationCandidate[] = [
      candidate({
        subject: "service",
        attribute: "region",
        value: "eu-west",
        principalId: "human:alice",
        evidenceId: "ev-1",
        evidenceRootId: "root:one",
        quote: "eu-west",
        validAt: T0,
      }),
      candidate({
        subject: "service",
        attribute: "region",
        value: "us-east",
        principalId: "human:alice",
        evidenceId: "ev-2",
        evidenceRootId: "root:one",
        quote: "us-east",
        validAt: T1,
      }),
      candidate({
        subject: "service",
        attribute: "region",
        value: "ap-south",
        principalId: "human:bob",
        evidenceId: "ev-3",
        evidenceRootId: "root:two",
        quote: "ap-south",
        validAt: T1,
      }),
    ];
    const forward = consolidateObservationsDeterministic(candidates, []);
    const reversed = consolidateObservationsDeterministic([...candidates].reverse(), []);
    expect(reversed).toEqual(forward);
  });
});

describe("consolidateObservationsDeterministic — OB-07 anti-inflation", () => {
  test("ten repeats from one session root and one principal never inflate standing or policy authority", () => {
    const sameRootCandidates: ObservationCandidate[] = Array.from({ length: 10 }, (_, index) =>
      candidate({
        subject: "agent",
        attribute: "theme",
        value: "dark mode",
        principalId: "agent:one",
        evidenceId: `ev-session-${index}`,
        evidenceRootId: "root:one-session",
        quote: `turn ${index} says dark mode`,
      }),
    );

    const result = consolidateObservationsDeterministic(sameRootCandidates, []);
    expect(result.observations).toHaveLength(1);
    const observation = result.observations[0]!;
    expect(observation.sources).toHaveLength(10);
    expect(observation.support.distinctEvidenceRoots).toBe(1);
    expect(observation.support.distinctPrincipals).toBe(1);
    expect(observation.support.meetsCorroborationThreshold).toBe(false);
    expect(observation.standing).toBe("proposed");
    expect(observation.authoritativePolicy).toBe(false);
  });

  test("repeated policy claims from one root never become authoritative even with approval flag", () => {
    const candidates: ObservationCandidate[] = Array.from({ length: 10 }, (_, index) =>
      candidate({
        kind: "policy",
        subject: "team",
        attribute: "review-policy",
        value: "two approvals required",
        approvedByHuman: true,
        principalId: "agent:one",
        evidenceId: `ev-policy-${index}`,
        evidenceRootId: "root:one-session",
        quote: `policy turn ${index}`,
      }),
    );

    const result = consolidateObservationsDeterministic(candidates, []);
    expect(result.observations).toHaveLength(1);
    const observation = result.observations[0]!;
    expect(observation.standing).toBe("proposed");
    expect(observation.authoritativePolicy).toBe(false);
  });

  test("corroboration requires distinct evidence roots AND distinct principals", () => {
    const base = candidate({
      subject: "api",
      attribute: "style",
      value: "REST",
      principalId: "agent:one",
      evidenceId: "ev-base",
      evidenceRootId: "root:one",
      quote: "REST",
    });

    // Two principals, one shared root: still one independent evidence root.
    const principalsOnly = consolidateObservationsDeterministic(
      [
        base,
        candidate({
          subject: "api",
          attribute: "style",
          value: "REST",
          principalId: "agent:two",
          evidenceId: "ev-second-principal",
          evidenceRootId: "root:one",
          quote: "REST",
        }),
      ],
      [],
    );
    expect(principalsOnly.observations[0]!.support.distinctPrincipals).toBe(2);
    expect(principalsOnly.observations[0]!.support.distinctEvidenceRoots).toBe(1);
    expect(principalsOnly.observations[0]!.standing).toBe("proposed");

    // Two roots, one principal: still one independent principal.
    const rootsOnly = consolidateObservationsDeterministic(
      [
        base,
        candidate({
          subject: "api",
          attribute: "style",
          value: "REST",
          principalId: "agent:one",
          evidenceId: "ev-second-root",
          evidenceRootId: "root:two",
          quote: "REST",
        }),
      ],
      [],
    );
    expect(rootsOnly.observations[0]!.support.distinctPrincipals).toBe(1);
    expect(rootsOnly.observations[0]!.support.distinctEvidenceRoots).toBe(2);
    expect(rootsOnly.observations[0]!.standing).toBe("proposed");

    // Both independent roots and independent principals: corroborated.
    const both = consolidateObservationsDeterministic(
      [
        base,
        candidate({
          subject: "api",
          attribute: "style",
          value: "REST",
          principalId: "agent:two",
          evidenceId: "ev-independent",
          evidenceRootId: "root:two",
          quote: "REST",
        }),
      ],
      [],
    );
    expect(both.observations[0]!.support.distinctPrincipals).toBe(2);
    expect(both.observations[0]!.support.distinctEvidenceRoots).toBe(2);
    expect(both.observations[0]!.standing).toBe("corroborated");

    // Policy acceptance additionally requires explicit human approval.
    const acceptedPolicy = consolidateObservationsDeterministic(
      [
        candidate({
          kind: "policy",
          subject: "api",
          attribute: "style",
          value: "REST",
          approvedByHuman: true,
          principalId: "human:alice",
          evidenceId: "ev-policy-1",
          evidenceRootId: "root:one",
          quote: "REST",
        }),
        candidate({
          kind: "policy",
          subject: "api",
          attribute: "style",
          value: "REST",
          approvedByHuman: true,
          principalId: "curator:bob",
          evidenceId: "ev-policy-2",
          evidenceRootId: "root:two",
          quote: "REST",
        }),
      ],
      [],
    );
    expect(acceptedPolicy.observations[0]!.standing).toBe("accepted");
    expect(acceptedPolicy.observations[0]!.authoritativePolicy).toBe(true);
    expect(acceptedPolicy.thresholds.minDistinctEvidenceRoots).toBe(
      DEFAULT_MIN_DISTINCT_EVIDENCE_ROOTS,
    );
    expect(acceptedPolicy.thresholds.minDistinctPrincipals).toBe(DEFAULT_MIN_DISTINCT_PRINCIPALS);
  });

  test("an observation with sources but no independent reinforcement stays proposed", () => {
    const result = consolidateObservationsDeterministic(
      [
        candidate({
          subject: "repo",
          attribute: "package-manager",
          value: "bun",
          principalId: "agent:one",
          evidenceId: "ev-1",
          evidenceRootId: "root:one",
          quote: "uses bun",
          sources: [
            {
              evidenceId: "ev-extra",
              evidenceRootId: "root:one",
              principalId: "agent:one",
              quote: "bun again",
            },
          ],
        }),
      ],
      [],
    );
    expect(result.observations[0]!.sources).toHaveLength(2);
    expect(result.observations[0]!.standing).toBe("proposed");
  });
});

describe("consolidateObservationsDeterministic — contradiction and evolution", () => {
  test("same authority with strictly newer validAt emits supersedes and preserves the older record", () => {
    const result = consolidateObservationsDeterministic(
      [
        candidate({
          subject: "service",
          attribute: "port",
          value: "8080",
          authority: "human:owner",
          principalId: "agent:deployer",
          evidenceId: "ev-old",
          evidenceRootId: "root:one",
          quote: "port 8080",
          validAt: T0,
        }),
        candidate({
          subject: "service",
          attribute: "port",
          value: "8081",
          authority: "human:owner",
          principalId: "agent:deployer",
          evidenceId: "ev-new",
          evidenceRootId: "root:one",
          quote: "port 8081",
          validAt: T1,
        }),
      ],
      [],
    );

    expect(result.observations).toHaveLength(2);
    const older = result.observations.find((item) => item.normalizedValue === "8080")!;
    const newer = result.observations.find((item) => item.normalizedValue === "8081")!;
    expect(result.links).toHaveLength(1);
    expect(result.links[0]).toMatchObject({
      kind: "supersedes",
      fromObservationId: newer.id,
      toObservationId: older.id,
      reason: "same-authority-newer-validAt",
    });
    expect(older.standing).toBe("superseded");
    expect(older.supersededByObservationId).toBe(newer.id);
    expect(newer.supersedesObservationIds).toEqual([older.id]);
    expect(older.sources[0]!.quote).toBe("port 8080");
    expect(newer.sources[0]!.quote).toBe("port 8081");
  });

  test("different authorities with a newer validAt still emit contested siblings, never supersedes", () => {
    const result = consolidateObservationsDeterministic(
      [
        candidate({
          subject: "service",
          attribute: "port",
          value: "8080",
          principalId: "human:alice",
          evidenceId: "ev-alice",
          evidenceRootId: "root:alice",
          quote: "port 8080",
          validAt: T0,
        }),
        candidate({
          subject: "service",
          attribute: "port",
          value: "9090",
          principalId: "human:bob",
          evidenceId: "ev-bob",
          evidenceRootId: "root:bob",
          quote: "port 9090",
          validAt: T2,
        }),
      ],
      [],
    );

    expect(result.observations).toHaveLength(2);
    const alice = result.observations.find((item) => item.normalizedValue === "8080")!;
    const bob = result.observations.find((item) => item.normalizedValue === "9090")!;
    expect(result.links).toHaveLength(1);
    expect(result.links[0]!.kind).toBe("contested");
    expect(result.links[0]!.reason).toBe("conflicting-authority");
    expect(alice.standing).toBe("contested");
    expect(bob.standing).toBe("contested");
    expect(alice.contestedWithObservationIds).toEqual([bob.id]);
    expect(bob.contestedWithObservationIds).toEqual([alice.id]);
    expect(result.links.some((link) => link.kind === "supersedes")).toBe(false);
  });

  test("same authority with concurrent validAt emits contested sibling links", () => {
    const result = consolidateObservationsDeterministic(
      [
        candidate({
          subject: "service",
          attribute: "locale",
          value: "en-US",
          authority: "human:owner",
          principalId: "agent:one",
          evidenceId: "ev-1",
          evidenceRootId: "root:one",
          quote: "en-US",
          validAt: T1,
        }),
        candidate({
          subject: "service",
          attribute: "locale",
          value: "de-DE",
          authority: "human:owner",
          principalId: "agent:one",
          evidenceId: "ev-2",
          evidenceRootId: "root:one",
          quote: "de-DE",
          validAt: T1,
        }),
      ],
      [],
    );

    expect(result.observations).toHaveLength(2);
    expect(result.links).toHaveLength(1);
    expect(result.links[0]!.kind).toBe("contested");
    expect(result.links[0]!.reason).toBe("concurrent-valid-interval");
    expect(result.observations.every((item) => item.standing === "contested")).toBe(true);
  });

  test("existing observations are preserved and re-evaluated with new source reinforcement", () => {
    const first = consolidateObservationsDeterministic(
      [
        candidate({
          subject: "service",
          attribute: "port",
          value: "8080",
          authority: "human:owner",
          principalId: "agent:one",
          evidenceId: "ev-1",
          evidenceRootId: "root:one",
          quote: "port 8080",
          validAt: T0,
        }),
      ],
      [],
    );
    const second = consolidateObservationsDeterministic(
      [
        candidate({
          subject: "service",
          attribute: "port",
          value: "8080",
          authority: "human:owner",
          principalId: "agent:two",
          evidenceId: "ev-2",
          evidenceRootId: "root:two",
          quote: "port 8080",
          validAt: T0,
        }),
      ],
      first.observations,
    );

    expect(second.observations).toHaveLength(1);
    const observation = second.observations[0]!;
    expect(observation.id).toBe(first.observations[0]!.id);
    expect(observation.sources).toHaveLength(2);
    expect(observation.standing).toBe("corroborated");
  });
});

describe("consolidateObservationsDeterministic — tag and scope isolation", () => {
  test("preferences and profiles never merge or contest across profile tags or scopes", () => {
    const content = "Alice likes tabs; Bob likes spaces.";
    const aliceQuote = "Alice likes tabs";
    const bobQuote = "Bob likes spaces";

    const conflicted = consolidateObservationsDeterministic(
      [
        candidate({
          kind: "preference",
          profileTag: "user:alice",
          subject: "editor",
          attribute: "indent",
          value: "tabs",
          principalId: "human:alice",
          evidenceId: "ev-alice",
          evidenceRootId: "root:alice",
          quote: aliceQuote,
          validAt: T0,
          ...quoteSpan(content, aliceQuote),
        }),
        candidate({
          kind: "preference",
          profileTag: "user:bob",
          subject: "editor",
          attribute: "indent",
          value: "spaces",
          principalId: "human:bob",
          evidenceId: "ev-bob",
          evidenceRootId: "root:bob",
          quote: bobQuote,
          validAt: T0,
          ...quoteSpan(content, bobQuote),
        }),
        candidate({
          kind: "preference",
          profileTag: "user:alice",
          subject: "editor",
          attribute: "indent",
          value: "spaces",
          principalId: "human:alice",
          evidenceId: "ev-alice-2",
          evidenceRootId: "root:alice",
          quote: bobQuote,
          validAt: T0,
          ...quoteSpan(content, bobQuote),
        }),
        candidate({
          kind: "preference",
          profileTag: "user:alice",
          scopeId: "scope:project-beta",
          subject: "editor",
          attribute: "indent",
          value: "tabs",
          principalId: "human:alice",
          evidenceId: "ev-beta",
          evidenceRootId: "root:alice",
          quote: aliceQuote,
          ...quoteSpan(content, aliceQuote),
        }),
      ],
      [],
    );

    // Alice has two conflicting tab/spaces observations in project alpha, Bob
    // has his own, and project beta's same tag/value stays separate.
    expect(conflicted.observations).toHaveLength(4);
    const alphaAlice = conflicted.observations.filter(
      (item) => item.scopeId === SCOPE && item.profileTag === "user:alice",
    );
    expect(alphaAlice).toHaveLength(2);
    const alphaBob = conflicted.observations.filter(
      (item) => item.scopeId === SCOPE && item.profileTag === "user:bob",
    );
    expect(alphaBob).toHaveLength(1);
    const betaAlice = conflicted.observations.filter(
      (item) => item.scopeId === "scope:project-beta" && item.profileTag === "user:alice",
    );
    expect(betaAlice).toHaveLength(1);

    // Only the two same-scope/same-tag Alice observations conflict.
    expect(conflicted.links).toHaveLength(1);
    expect(conflicted.links[0]!.kind).toBe("contested");
    expect(conflicted.links[0]!.profileTag).toBe("user:alice");
    expect(conflicted.links[0]!.scopeId).toBe(SCOPE);
    expect(new Set([conflicted.links[0]!.fromObservationId, conflicted.links[0]!.toObservationId])).toEqual(
      new Set(alphaAlice.map((item) => item.id)),
    );
    for (const observation of alphaAlice) {
      expect(observation.standing).toBe("contested");
      expect(observation.profileTag).toBe("user:alice");
    }
    expect(alphaBob[0]!.standing).toBe("proposed");
    expect(betaAlice[0]!.standing).toBe("proposed");
    for (const link of conflicted.links) {
      expect(link.profileTag).toBe("user:alice");
      expect(link.scopeId).toBe(SCOPE);
    }
  });
});

describe("applyVerifiedModelConsolidation — quote-verified seam", () => {
  const evidence1 =
    "Alice prefers concise answers over long preambles and keeps migrations type-safe.";
  const evidence2 = "The release uses type-safe migrations with deterministic replays.";
  const storedEvidence: StoredEvidence[] = [
    {
      evidenceId: "ev-1",
      content: evidence1,
      evidenceRootId: "root:one",
      principalId: "human:alice",
      sourceUri: "memory://turn/1",
    },
    {
      evidenceId: "ev-2",
      content: evidence2,
      evidenceRootId: "root:two",
      principalId: "curator:release",
    },
    {
      evidenceId: "ev-shredded",
      content: null,
      evidenceRootId: "root:three",
      principalId: "human:alice",
    },
  ];

  test("accepts a grounded proposal and derives source identity from stored evidence", () => {
    const quote = "concise answers";
    const span = quoteSpan(evidence1, quote);
    const proposal: ModelConsolidationProposal = {
      proposalId: "prop-grounded",
      scopeId: SCOPE,
      kind: "preference",
      profileTag: "user:alice",
      subject: "alice",
      attribute: "answer-style",
      authority: "human:alice",
      claims: [
        {
          value: "Concise answers",
          quotes: [{ evidenceId: "ev-1", quote, ...span }],
        },
      ],
    };

    const result = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [proposal],
    });

    expect(result.model.proposalsReceived).toBe(1);
    expect(result.model.proposalsAccepted).toBe(1);
    expect(result.model.proposalsRejected).toBe(0);
    expect(result.model.acceptedProposalIds).toEqual(["prop-grounded"]);
    expect(result.observations).toHaveLength(1);
    const observation = result.observations[0]!;
    expect(observation.kind).toBe("preference");
    expect(observation.profileTag).toBe("user:alice");
    expect(observation.value).toBe("Concise answers");
    expect(observation.sources).toHaveLength(1);
    expect(observation.sources[0]).toMatchObject({
      evidenceId: "ev-1",
      evidenceRootId: "root:one",
      principalId: "human:alice",
      quote,
      quoteStart: span.quoteStart,
      quoteEnd: span.quoteEnd,
      sourceUri: "memory://turn/1",
    });
    expect(evidence1.slice(span.quoteStart, span.quoteEnd)).toBe(quote);
  });

  test("accepts grounded multi-quote claims and corroborates across independent sources", () => {
    const quote1 = "concise answers";
    const quote2 = "type-safe migrations";
    const result = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [
        {
          proposalId: "prop-multi",
          scopeId: SCOPE,
          subject: "alice",
          attribute: "answer-style",
          value: "concise answers",
          quotes: [
            {
              evidenceId: "ev-1",
              quote: quote1,
              ...quoteSpan(evidence1, quote1),
            },
            {
              evidenceId: "ev-2",
              quote: quote2,
              ...quoteSpan(evidence2, quote2),
            },
          ],
        },
      ],
    });

    expect(result.model.proposalsAccepted).toBe(1);
    expect(result.observations).toHaveLength(1);
    const observation = result.observations[0]!;
    expect(observation.sources).toHaveLength(2);
    expect(observation.sources.map((source) => source.evidenceId).sort()).toEqual([
      "ev-1",
      "ev-2",
    ]);
    expect(observation.support.distinctEvidenceRoots).toBe(2);
    expect(observation.support.distinctPrincipals).toBe(2);
    expect(observation.standing).toBe("corroborated");
  });

  test("rejects hallucinated quotes, unknown evidence, bad spans, and null content", () => {
    const baseProposal = {
      scopeId: SCOPE,
      subject: "alice",
      attribute: "answer-style",
      value: "verbose essays",
    };

    const hallucinated = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [
        {
          proposalId: "prop-hallucinated",
          ...baseProposal,
          claims: [
            {
              value: "verbose essays",
              quotes: [{ evidenceId: "ev-1", quote: "prefers verbose essays" }],
            },
          ],
        },
      ],
    });
    expect(hallucinated.observations).toHaveLength(0);
    expect(hallucinated.model.proposalsRejected).toBe(1);
    expect(hallucinated.model.rejectedProposals[0]).toMatchObject({
      proposalId: "prop-hallucinated",
      reason: "quote_not_verbatim",
      claimIndex: 0,
    });

    const unknown = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [
        {
          proposalId: "prop-unknown",
          ...baseProposal,
          claims: [
            {
              value: "verbose essays",
              quotes: [{ evidenceId: "ev-missing", quote: "concise answers" }],
            },
          ],
        },
      ],
    });
    expect(unknown.model.rejectedProposals[0]).toMatchObject({
      proposalId: "prop-unknown",
      reason: "unknown_evidence",
    });

    const badSpan = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [
        {
          proposalId: "prop-span",
          ...baseProposal,
          claims: [
            {
              value: "concise answers",
              quotes: [{ evidenceId: "ev-1", quote: "concise answers", quoteStart: 0, quoteEnd: 15 }],
            },
          ],
        },
      ],
    });
    expect(badSpan.model.rejectedProposals[0]).toMatchObject({
      proposalId: "prop-span",
      reason: "quote_not_verbatim",
    });

    const partialSpan = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [
        {
          proposalId: "prop-partial-span",
          ...baseProposal,
          claims: [
            {
              value: "concise answers",
              quotes: [{ evidenceId: "ev-1", quote: "concise answers", quoteStart: 6 }],
            },
          ],
        },
      ],
    });
    expect(partialSpan.model.rejectedProposals[0]).toMatchObject({
      proposalId: "prop-partial-span",
      reason: "invalid_quote_span",
    });

    const shredded = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [
        {
          proposalId: "prop-shredded",
          ...baseProposal,
          claims: [
            {
              value: "concise answers",
              quotes: [{ evidenceId: "ev-shredded", quote: "concise answers" }],
            },
          ],
        },
      ],
    });
    expect(shredded.model.rejectedProposals[0]).toMatchObject({
      proposalId: "prop-shredded",
      reason: "evidence_unavailable",
    });

    const spoofedIdentity = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [
        {
          proposalId: "prop-spoof",
          ...baseProposal,
          claims: [
            {
              value: "concise answers",
              quotes: [
                {
                  evidenceId: "ev-1",
                  quote: "concise answers",
                  principalId: "human:mallory",
                },
              ],
            },
          ],
        },
      ],
    });
    expect(spoofedIdentity.model.rejectedProposals[0]).toMatchObject({
      proposalId: "prop-spoof",
      reason: "source_identity_mismatch",
    });
  });

  test("rejects a whole proposal when any one of its output claims is ungrounded", () => {
    const groundedQuote = "concise answers";
    const result = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [
        {
          proposalId: "prop-mixed",
          scopeId: SCOPE,
          subject: "alice",
          attribute: "answer-style",
          claims: [
            {
              value: "concise answers",
              quotes: [
                {
                  evidenceId: "ev-1",
                  quote: groundedQuote,
                  ...quoteSpan(evidence1, groundedQuote),
                },
              ],
            },
            {
              value: "always uses bullet points",
              quotes: [{ evidenceId: "ev-1", quote: "always uses bullet points" }],
            },
          ],
        },
      ],
    });

    expect(result.observations).toHaveLength(0);
    expect(result.model.proposalsAccepted).toBe(0);
    expect(result.model.proposalsRejected).toBe(1);
    expect(result.model.claimsAccepted).toBe(0);
    expect(result.model.rejectedProposals[0]).toMatchObject({
      proposalId: "prop-mixed",
      reason: "quote_not_verbatim",
      claimIndex: 1,
    });
  });

  test("rejects model claims of human approval and applies 100% rejection to ungrounded batches", () => {
    const approvalClaim = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: [
        {
          proposalId: "prop-approved",
          scopeId: SCOPE,
          subject: "alice",
          attribute: "answer-style",
          claims: [
            {
              value: "concise answers",
              approvedByHuman: true,
              quotes: [{ evidenceId: "ev-1", quote: "concise answers" }],
            },
          ],
        },
      ],
    });
    expect(approvalClaim.model.rejectedProposals[0]).toMatchObject({
      proposalId: "prop-approved",
      reason: "model_cannot_claim_human_authority",
    });

    const ungrounded: ModelConsolidationProposal[] = Array.from({ length: 12 }, (_, index) => ({
      proposalId: `prop-ungrounded-${index}`,
      scopeId: SCOPE,
      subject: "alice",
      attribute: `attribute-${index}`,
      value: `hallucinated value ${index}`,
      quotes: [{ evidenceId: "ev-1", quote: `hallucinated value ${index}` }],
    }));
    const batch = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      proposals: ungrounded,
    });
    expect(batch.observations).toHaveLength(0);
    expect(batch.model.proposalsReceived).toBe(12);
    expect(batch.model.proposalsAccepted).toBe(0);
    expect(batch.model.proposalsRejected).toBe(12);
    expect(batch.model.rejectedProposals.every((item) => item.reason === "quote_not_verbatim")).toBe(
      true,
    );
  });

  test("omitted proposals pass through existing observations and preserve base links", () => {
    const base = consolidateObservationsDeterministic(
      [
        candidate({
          subject: "service",
          attribute: "port",
          value: "8080",
          principalId: "human:alice",
          evidenceId: "ev-1",
          evidenceRootId: "root:one",
          quote: "port 8080",
          validAt: T0,
        }),
        candidate({
          subject: "service",
          attribute: "port",
          value: "9090",
          principalId: "human:bob",
          evidenceId: "ev-2",
          evidenceRootId: "root:two",
          quote: "port 9090",
          validAt: T1,
        }),
      ],
      [],
    );

    const passthrough = applyVerifiedModelConsolidation({
      evidence: storedEvidence,
      baseResult: base,
    });
    expect(passthrough.model.proposalsReceived).toBe(0);
    expect(passthrough.observations).toHaveLength(2);
    expect(passthrough.links).toHaveLength(base.links.length);
    expect(passthrough.links[0]).toMatchObject({ kind: "contested" });
  });
});
