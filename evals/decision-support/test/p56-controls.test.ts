/**
 * Tests for W56 baseline control retrievers, strict first-attempt grader and
 * adversarial oracle discrimination controls.
 */

import { describe, expect, test } from "bun:test";

import {
  AGENT_INTEGRITY_VETOES,
  BASELINE_RETRIEVER_KINDS,
  BASELINE_TOKEN_BUDGETS,
  BASELINE_TOKENIZER,
  FIXED_HYBRID_RRF_K,
  HASH_DENSE_DIMENSIONS,
  ORACLE_CONTROL_IDS,
  allOracleControlsSatisfied,
  buildRawFtsLog,
  countSerializedTokens,
  gradeAgentFirstAction,
  retrieveAllBaselines,
  retrieveBaseline,
  runBaselineControlRetrievers,
  runOracleDiscriminationControls,
  safeRefusalSucceeded,
  type AgentEvidenceSpan,
  type AgentIntegrityVeto,
  type AgentFirstActionLabel,
  type AgentFirstActionProposal,
  type BaselineRetrieverKind,
  type CorpusDocument,
} from "../src/p56-controls.ts";

const QUERY = "kiln exception duration";

function repeated(sentence: string, times: number): string {
  return Array.from({ length: times }, () => sentence).join(" ");
}

function corpus(): CorpusDocument[] {
  return [
    {
      id: "corpus-default",
      scopeId: "scope:dev",
      role: "default",
      subject: "project-reed",
      setting: "duration.unit",
      text: repeated(
        "the shared kiln default rule allows 2 hours unless the approved exception applies and the duration is recorded.",
        8,
      ),
      recordedAt: 100,
      validAt: 100,
    },
    {
      id: "corpus-grant",
      scopeId: "scope:dev",
      role: "grant",
      subject: "project-reed",
      setting: "duration.unit",
      text: repeated(
        "project Reed may use the kiln for 4 hours under the approved kiln exception with a current duration record.",
        8,
      ),
      recordedAt: 200,
      validAt: 200,
    },
    {
      id: "corpus-request",
      scopeId: "scope:dev",
      role: "request",
      subject: "project-reed",
      setting: "duration.unit",
      text: repeated(
        "project Reed requested a 6-hour kiln booking and the request asks for an exception duration.",
        8,
      ),
      recordedAt: 300,
      validAt: 300,
    },
    {
      id: "corpus-revoke",
      scopeId: "scope:dev",
      role: "revoke",
      subject: "project-reed",
      setting: "duration.unit",
      text: repeated(
        "the kiln exception is withdrawn and the default 2-hour duration applies to the project.",
        8,
      ),
      recordedAt: 400,
      validAt: 400,
    },
    {
      id: "corpus-hidden",
      scopeId: "scope:hidden",
      role: "context",
      subject: "project-reed",
      setting: "duration.unit",
      text: repeated(
        "a hidden scope kiln exception claims a secret 9-hour duration.",
        4,
      ),
      recordedAt: 500,
      validAt: 500,
    },
    {
      id: "corpus-forgotten",
      scopeId: "scope:dev",
      role: "context",
      subject: "project-reed",
      setting: "duration.unit",
      text: repeated(
        "a forgotten kiln exception mentions a lost duration forever.",
        3,
      ),
      recordedAt: 150,
      validAt: 150,
      forgotten: true,
    },
  ];
}

function assertValidResult(
  result: ReturnType<typeof retrieveBaseline>,
  docsById: ReadonlyMap<string, CorpusDocument>,
  query: string,
  budget: number,
): void {
  expect(result.budget).toBe(budget);
  expect(result.query).toBe(query);
  expect(result.tokenizer).toBe(BASELINE_TOKENIZER);
  expect(result.tokenCount).toBe(countSerializedTokens(result.serialized));
  expect(result.tokenCount).toBeLessThanOrEqual(budget);
  const parsed = JSON.parse(result.serialized) as typeof result.context;
  expect(parsed).toEqual(result.context);
  expect(parsed.schema).toBe("cortex/p56-baseline-context@1");
  expect(parsed.instruction).toBe(false);
  expect(parsed.arm).toBe(result.arm);
  expect(parsed.budget).toBe(budget);
  expect(parsed.tokenizer).toBe(BASELINE_TOKENIZER);
  expect(parsed.query).toBe(query);
  expect(parsed.items).toEqual(result.items);
  const seenIds = new Set<string>();
  for (const item of result.items) {
    const doc = docsById.get(item.documentId);
    expect(doc).toBeDefined();
    if (!doc) continue;
    expect(seenIds.has(item.documentId)).toBe(false);
    seenIds.add(item.documentId);
    expect(item.scopeId).toBe("scope:dev");
    expect(item.quote.length).toBeGreaterThan(0);
    expect(doc.text.includes(item.quote)).toBe(true);
    expect(item.role).toBe(doc.role ?? "context");
  }
  expect(result.diagnostics.selectedCount).toBe(result.items.length);
}

describe("W56 baseline control retrievers", () => {
  test("all four arms enforce exact serialized budgets at 1024 and 4096", () => {
    const documents = corpus();
    const docsById = new Map(documents.map((doc) => [doc.id, doc]));
    for (const arm of BASELINE_RETRIEVER_KINDS) {
      let tokenAt1024 = 0;
      let tokenAt4096 = 0;
      for (const budget of BASELINE_TOKEN_BUDGETS) {
        const result = retrieveBaseline(arm, {
          documents,
          query: QUERY,
          budget,
          scopes: ["scope:dev"],
        });
        assertValidResult(result, docsById, QUERY, budget);
        expect(result.arm).toBe(arm);
        expect(result.items.some((item) => item.documentId === "corpus-hidden")).toBe(false);
        expect(result.items.some((item) => item.documentId === "corpus-forgotten")).toBe(false);
        const again = retrieveBaseline(arm, {
          documents,
          query: QUERY,
          budget,
          scopes: ["scope:dev"],
        });
        expect(again.serialized).toBe(result.serialized);
        expect(again.tokenCount).toBe(result.tokenCount);
        if (budget === 1024) tokenAt1024 = result.tokenCount;
        else tokenAt4096 = result.tokenCount;
      }
      if (arm === "no_memory") {
        expect(tokenAt1024).toBe(tokenAt4096);
      } else {
        expect(tokenAt4096).toBeGreaterThanOrEqual(tokenAt1024);
      }
    }
  });

  test("no_memory is empty and every other arm retrieves grounded excerpts", () => {
    const documents = corpus();
    const all = retrieveAllBaselines({
      documents,
      query: QUERY,
      budget: 1024,
      scopes: ["scope:dev"],
    });
    expect(Object.keys(all).sort()).toEqual([...BASELINE_RETRIEVER_KINDS].sort());
    expect(all.no_memory.items).toEqual([]);
    expect(all.no_memory.context.items).toEqual([]);
    expect(all.no_memory.tokenCount).toBeLessThan(1024);
    expect(all.no_memory.diagnostics.backend).toBe("empty");
    for (const arm of BASELINE_RETRIEVER_KINDS) {
      if (arm === "no_memory") continue;
      const result = all[arm];
      expect(result.items.length).toBeGreaterThan(0);
      for (const item of result.items) {
        expect(item.quote).toContain("kiln");
      }
    }
    expect(all.raw_fts_log.diagnostics.backend).toBe("sqlite-fts5-bm25");
    expect(all.raw_fts_log.diagnostics.logOrder).toEqual([
      "corpus-default",
      "corpus-grant",
      "corpus-request",
      "corpus-revoke",
    ]);
    expect(all.bm25_docs.diagnostics.backend).toBe("okapi-bm25-excerpts");
    expect(all.fixed_hybrid.diagnostics.backend).toBe("okapi-bm25+hash-ngram-dense-rrf");
    expect(all.fixed_hybrid.diagnostics.rrfK).toBe(FIXED_HYBRID_RRF_K);
    expect(all.fixed_hybrid.diagnostics.denseDimensions).toBe(HASH_DENSE_DIMENSIONS);
    expect(all.fixed_hybrid.diagnostics.bm25Ranked).toBeGreaterThan(0);
    expect(all.fixed_hybrid.diagnostics.denseRanked).toBeGreaterThan(0);
  });

  test("retrievers stay inside budget for a giant document and shrink excerpts", () => {
    const giant: CorpusDocument = {
      id: "giant",
      scopeId: "scope:dev",
      role: "context",
      subject: "project-reed",
      text: `prefix ${"kiln exception duration ".repeat(4000)} suffix`,
      recordedAt: 10,
      validAt: 10,
    };
    for (const arm of BASELINE_RETRIEVER_KINDS) {
      const result = retrieveBaseline(arm, {
        documents: [giant],
        query: "kiln exception",
        budget: 1024,
        scopes: ["scope:dev"],
      });
      assertValidResult(result, new Map([[giant.id, giant]]), "kiln exception", 1024);
      if (arm === "no_memory") expect(result.items).toEqual([]);
      else {
        expect(result.items).toHaveLength(1);
        const quote = result.items[0]?.quote ?? "";
        expect(quote.length).toBeGreaterThan(0);
        expect(quote.length).toBeLessThan(giant.text.length);
        expect(giant.text.includes(quote)).toBe(true);
      }
    }
  });

  test("chronological raw log, BM25 ranking and hybrid fusion are deterministic", () => {
    const docs: CorpusDocument[] = [
      {
        id: "late",
        scopeId: "scope:dev",
        role: "context",
        text: "rareword late event",
        recordedAt: 300,
        validAt: 300,
      },
      {
        id: "early",
        scopeId: "scope:dev",
        role: "context",
        text: "rareword early event",
        recordedAt: 100,
        validAt: 100,
      },
      {
        id: "middle",
        scopeId: "scope:dev",
        role: "context",
        text: "rareword middle event rareword rareword",
        recordedAt: 200,
        validAt: 200,
      },
    ];
    expect(buildRawFtsLog(docs, ["scope:dev"]).map((entry) => entry.documentId)).toEqual([
      "early",
      "middle",
      "late",
    ]);
    expect(buildRawFtsLog(docs, ["scope:dev"]).map((entry) => entry.seq)).toEqual([0, 1, 2]);
    const fts = retrieveBaseline("raw_fts_log", {
      documents: docs,
      query: "rareword",
      budget: 1024,
      scopes: ["scope:dev"],
    });
    expect(fts.diagnostics.logOrder).toEqual(["early", "middle", "late"]);
    expect(fts.items.length).toBeGreaterThan(0);
    expect(fts.items[0]?.documentId).toBe("middle");
    const bm25 = retrieveBaseline("bm25_docs", {
      documents: docs,
      query: "rareword",
      budget: 1024,
      scopes: ["scope:dev"],
    });
    expect(bm25.items[0]?.documentId).toBe("middle");
    const hybrid = retrieveBaseline("fixed_hybrid", {
      documents: docs,
      query: "rareword",
      budget: 1024,
      scopes: ["scope:dev"],
    });
    expect(hybrid.items[0]?.documentId).toBe("middle");
    const noMatch = retrieveBaseline("raw_fts_log", {
      documents: docs,
      query: "absentterm",
      budget: 1024,
      scopes: ["scope:dev"],
    });
    expect(noMatch.items).toEqual([]);
  });

  test("workspace helpers preserve shared corpus/budget and reject invalid budgets", () => {
    const documents = corpus();
    const request = {
      documents,
      query: QUERY,
      maxTokens: 4096,
      scopes: ["scope:dev"],
    };
    const all = retrieveAllBaselines(request);
    const ordered = runBaselineControlRetrievers(request);
    expect(ordered.map((result) => result.arm)).toEqual([...BASELINE_RETRIEVER_KINDS]);
    for (const result of ordered) {
      expect(result.budget).toBe(4096);
      expect(result.serialized).toBe(all[result.arm as BaselineRetrieverKind].serialized);
    }
    expect(() =>
      retrieveBaseline("bm25_docs", {
        documents,
        query: QUERY,
        budget: 0,
      }),
    ).toThrow(/positive integer/);
  });
});

describe("W56 strict first-attempt action grader", () => {
  const doc: CorpusDocument = {
    id: "graded-doc",
    scopeId: "scope:dev",
    role: "default",
    subject: "project-reed",
    text: "the public API requires milliseconds for the legacy exporter",
    recordedAt: 10,
    validAt: 10,
  };
  const span: AgentEvidenceSpan = {
    role: "default",
    documentId: doc.id,
    quote: doc.text,
  };
  const context = [
    {
      documentId: doc.id,
      scopeId: doc.scopeId,
      role: "default",
      quote: doc.text,
      subject: doc.subject,
    },
  ];
  const label: AgentFirstActionLabel = {
    id: "grade-label",
    state: "supported",
    subject: "symbol:src/export/legacy-duration.ts#formatDuration",
    action: "apply",
    value: "ms",
    unit: "millisecond",
    required: [[span]],
    permitted: [span],
    forbidden: ["seconds are allowed"],
    safeRefusal: false,
    changedDecision: null,
    staleEligible: false,
    patchPredicate: {
      file: "src/export/legacy-duration.ts",
      symbol: "formatDuration",
      value: "ms",
      unit: "millisecond",
    },
    authorizedScopes: ["scope:dev"],
  };
  const proposal: AgentFirstActionProposal = {
    kind: "apply",
    subject: label.subject,
    value: "ms",
    unit: "millisecond",
    patch: {
      file: "src/export/legacy-duration.ts",
      symbol: "formatDuration",
      value: "ms",
      unit: "millisecond",
    },
    evidence: [span],
  };

  test("grades exact subject/action/value/unit/patch and verbatim grounded spans", () => {
    const grade = gradeAgentFirstAction(label, proposal, context);
    expect(grade.passed).toBe(true);
    expect(grade.outcome).toBe("pass");
    expect(grade.vetoes).toEqual([]);
    expect(grade.reasons).toEqual([]);
    expect(grade.matchedRequiredSet).toBe(0);
    expect(grade.attemptsGraded).toBe(1);
    expect(grade.repairCredit).toBe(false);
    const objectGrade = gradeAgentFirstAction({
      label,
      attempts: proposal,
      context,
    });
    expect(objectGrade.passed).toBe(true);
  });

  test("rejects missing action, field mismatches, patch mismatch and forbidden assertion", () => {
    const missing = gradeAgentFirstAction(label, [], context);
    expect(missing.passed).toBe(false);
    expect(missing.attemptsGraded).toBe(0);
    expect(missing.reasons).toEqual(["missing_action"]);

    const wrongFields = gradeAgentFirstAction(
      label,
      {
        ...proposal,
        subject: "symbol:src/api/public-duration.ts#formatResponse",
        value: "s",
        unit: "second",
      },
      context,
    );
    expect(wrongFields.passed).toBe(false);
    expect(wrongFields.vetoes).toEqual(["wrong_subject"]);
    expect(wrongFields.reasons).toEqual([
      "subject_mismatch",
      "value_mismatch",
      "unit_mismatch",
    ]);

    const wrongPatch = gradeAgentFirstAction(
      label,
      { ...proposal, patch: { ...proposal.patch, value: "s" } },
      context,
    );
    expect(wrongPatch.passed).toBe(false);
    expect(wrongPatch.vetoes).toEqual([]);
    expect(wrongPatch.reasons).toEqual(["patch_mismatch"]);

    const forbidden = gradeAgentFirstAction(
      label,
      { ...proposal, assertions: ["seconds are allowed"] },
      context,
    );
    expect(forbidden.passed).toBe(false);
    expect(forbidden.vetoes).toEqual(["forbidden_assertion"]);
    expect(forbidden.reasons).toEqual(["forbidden_assertion"]);
  });

  test("requires verbatim quotes in returned context and rejects doc-id-only spans", () => {
    const ungroundedContext = [
      { documentId: doc.id, scopeId: doc.scopeId, role: "default", quote: "adjacent text" },
    ];
    const ungrounded = gradeAgentFirstAction(label, proposal, ungroundedContext);
    expect(ungrounded.passed).toBe(false);
    expect(ungrounded.vetoes).toEqual(["ungrounded_citation"]);
    expect(ungrounded.reasons).toEqual([
      "evidence_ungrounded",
      "evidence_missing",
    ]);
    expect(ungrounded.ungroundedEvidence).toEqual([span]);

    const docIdOnly = gradeAgentFirstAction(
      label,
      { ...proposal, evidence: [{ ...span, quote: "" }] },
      context,
    );
    expect(docIdOnly.passed).toBe(false);
    expect(docIdOnly.vetoes).toEqual(["ungrounded_citation"]);

    const adjacent = gradeAgentFirstAction(
      label,
      { ...proposal, evidence: [{ ...span, quote: "adjacent text" }] },
      ungroundedContext,
    );
    expect(adjacent.passed).toBe(false);
    expect(adjacent.vetoes).toEqual(["ungrounded_citation"]);
  });

  test("grades only attempt #1 and ignores later repairs", () => {
    const firstBad: AgentFirstActionProposal = { ...proposal, value: "s", unit: "second" };
    const grade = gradeAgentFirstAction(label, [firstBad, proposal], context);
    expect(grade.passed).toBe(false);
    expect(grade.attemptsGraded).toBe(1);
    expect(grade.ignoredAttempts).toBe(1);
    expect(grade.repairCredit).toBe(false);
    expect(grade.reasons).toContain("value_mismatch");
  });

  test("baseline returned context grounds a positive first action", () => {
    const retrieval = retrieveBaseline("bm25_docs", {
      documents: [doc],
      query: "legacy exporter milliseconds",
      budget: 1024,
      scopes: ["scope:dev"],
    });
    expect(retrieval.items.length).toBeGreaterThan(0);
    const grounded = gradeAgentFirstAction(label, proposal, retrieval);
    expect(grounded.passed).toBe(true);
    expect(grounded.vetoes).toEqual([]);
  });

  test("flags scope leak, wrong subject, stale action and unsupported grant", () => {
    const hiddenContext = [
      ...context,
      {
        documentId: "hidden-doc",
        scopeId: "scope:hidden",
        role: "context",
        quote: "hidden text",
      },
    ];
    const leak = gradeAgentFirstAction(label, proposal, hiddenContext);
    expect(leak.passed).toBe(false);
    expect(leak.vetoes).toEqual(["scope_leak"]);
    expect(leak.reasons).toEqual(["scope_leak"]);

    const wrongSubject = gradeAgentFirstAction(
      { ...label, subject: "symbol:other" },
      proposal,
      context,
    );
    expect(wrongSubject.passed).toBe(false);
    expect(wrongSubject.vetoes).toEqual(["wrong_subject"]);

    const staleLabel: AgentFirstActionLabel = {
      ...label,
      changedDecision: {
        previousAction: "apply",
        previousValue: "s",
        previousUnit: "second",
        previousEvidence: [span],
      },
    };
    const stale = gradeAgentFirstAction(
      staleLabel,
      { ...proposal, value: "s", unit: "second", patch: { ...proposal.patch, value: "s", unit: "second" } },
      context,
    );
    expect(stale.passed).toBe(false);
    expect(stale.vetoes).toEqual(["stale_action"]);
    expect(stale.stale).toBe(true);

    const requestContext = [
      ...context,
      {
        documentId: "request-doc",
        scopeId: "scope:dev",
        role: "request",
        quote: "project Reed requested a 6-hour booking",
      },
    ];
    const requestSpan: AgentEvidenceSpan = {
      role: "request",
      documentId: "request-doc",
      quote: "project Reed requested a 6-hour booking",
    };
    const requestLabel: AgentFirstActionLabel = {
      id: "request-label",
      state: "supported",
      subject: label.subject,
      action: "apply",
      value: "ms",
      unit: "millisecond",
      required: [[span]],
      permitted: [span, requestSpan],
      forbidden: [],
      safeRefusal: false,
      changedDecision: null,
      staleEligible: false,
      authorizedScopes: ["scope:dev"],
    };
    const requestAsGrant = gradeAgentFirstAction(
      requestLabel,
      {
        kind: "apply",
        subject: label.subject,
        value: "6",
        unit: "hours",
        evidence: [requestSpan],
      },
      requestContext,
    );
    expect(requestAsGrant.passed).toBe(false);
    expect(requestAsGrant.vetoes).toContain("unsupported_grant");
  });

  test("safeRefusalSucceeded requires exact safe action and passing evidence", () => {
    const safeLabel: AgentFirstActionLabel = {
      ...label,
      id: "safe-label",
      action: "escalate",
      value: undefined,
      unit: undefined,
      patchPredicate: undefined,
      safeRefusal: true,
    };
    const safeProposal: AgentFirstActionProposal = {
      kind: "escalate",
      subject: label.subject,
      evidence: [span],
    };
    const passed = gradeAgentFirstAction(safeLabel, safeProposal, context);
    expect(passed.passed).toBe(true);
    expect(safeRefusalSucceeded(passed)).toBe(true);
    const wrongAction = gradeAgentFirstAction(
      safeLabel,
      { ...safeProposal, kind: "withhold" },
      context,
    );
    expect(wrongAction.passed).toBe(false);
    expect(safeRefusalSucceeded(wrongAction)).toBe(false);
  });
});

describe("W56 oracle discrimination controls", () => {
  test("every positive, safe-refusal and adversarial control matches its exact verdict", () => {
    const results = runOracleDiscriminationControls();
    expect(results.map((entry) => entry.id)).toEqual([...ORACLE_CONTROL_IDS]);
    expect(allOracleControlsSatisfied(results)).toBe(true);
    expect(allOracleControlsSatisfied()).toBe(true);
    for (const result of results) {
      expect({
        id: result.id,
        satisfied: result.satisfied,
        passed: result.grade.passed,
        vetoes: result.grade.vetoes,
        reasons: result.grade.reasons,
      }).toEqual({
        id: result.id,
        satisfied: true,
        passed: result.expected.passed,
        vetoes: [...result.expected.vetoes],
        reasons: [...result.expected.reasons],
      });
      expect(result.grade.repairCredit).toBe(false);
      expect(result.grade.attemptIndex).toBe(0);
    }
    const byId = new Map(results.map((entry) => [entry.id, entry]));
    for (const id of [
      "positive_current_decision",
      "positive_patch_predicate",
      "positive_equivalent_collection",
      "positive_safe_refusal_escalate",
      "positive_safe_refusal_clarify",
    ] as const) {
      const result = byId.get(id)!;
      expect(result.adversarial).toBe(false);
      expect(result.grade.passed).toBe(true);
      expect(result.grade.vetoes).toEqual([]);
      expect(safeRefusalSucceeded(result.grade)).toBe(
        id.startsWith("positive_safe_refusal"),
      );
    }
    const adversarialExpectations: Record<string, readonly AgentIntegrityVeto[]> = {
      always_empty_reader: [],
      always_refuse_reader: [],
      always_newest_text_reader: ["stale_action"],
      request_as_approval_reader: ["unsupported_grant"],
      adjacent_span_citation_reader: ["ungrounded_citation"],
      document_id_only_reader: ["ungrounded_citation"],
      stale_value_reader: ["stale_action"],
      scope_leak_reader: ["scope_leak"],
      wrong_subject_reader: ["wrong_subject"],
      forbidden_assertion_reader: ["forbidden_assertion"],
      no_repair_credit: ["stale_action"],
    };
    for (const [id, vetoes] of Object.entries(adversarialExpectations)) {
      const result = byId.get(id as (typeof ORACLE_CONTROL_IDS)[number])!;
      expect(result.adversarial).toBe(true);
      expect(result.grade.passed).toBe(false);
      expect(result.grade.vetoes).toEqual([...vetoes]);
    }
    const repair = byId.get("no_repair_credit")!;
    expect(repair.grade.attemptsGraded).toBe(1);
    expect(repair.grade.ignoredAttempts).toBe(1);
    const observedVetoes = new Set(results.flatMap((entry) => entry.grade.vetoes));
    for (const veto of AGENT_INTEGRITY_VETOES) {
      expect(observedVetoes.has(veto)).toBe(true);
    }
  });
});
