import { describe, expect, test } from "bun:test";

import {
  adaptResolutionResponse,
  cortexOrdinaryRecallAdapter,
  grantApprovalAuditHash,
  inferResolutionAction,
  liveContentHash,
  ordinaryRecallAdapter,
  ordinaryRecallResponseToCandidate,
  resolutionAdapter,
  resolutionPackedItemForDocument,
  resolutionSourceRefForDocument,
} from "../src/adapters.ts";
import { scoreCase } from "../src/scorer.ts";
import {
  RESOLUTION_SCHEMA,
  type DecisionInput,
  type ResolutionLike,
  type ResolutionResponseLike,
  type ResolutionSourceRef,
} from "../src/types.ts";
import {
  EXAMPLE_CASES,
  T_GRANT_END,
  T_GRANT_START,
  T_HANDBOOK,
  T_QUERY_RECORDED,
  T_QUERY_VALID,
} from "./examples.ts";

const caseById = new Map(EXAMPLE_CASES.map((entry) => [entry.input.id, entry]));

function caseOf(id: string) {
  const entry = caseById.get(id);
  if (!entry) throw new Error(`missing example ${id}`);
  return entry;
}

function docOf(input: DecisionInput, docId: string) {
  const doc = input.documents.find((entry) => entry.id === docId);
  if (!doc) throw new Error(`missing example document ${docId}`);
  return doc;
}

function sourceRef(
  input: DecisionInput,
  docId: string,
  quote?: string,
): ResolutionSourceRef {
  return resolutionSourceRefForDocument(docOf(input, docId), quote);
}

function packedItem(
  input: DecisionInput,
  docId: string,
  content?: string,
) {
  return resolutionPackedItemForDocument(docOf(input, docId), content);
}

function resolution(
  overrides: Partial<ResolutionLike> & Pick<ResolutionLike, "state" | "reason">,
): ResolutionLike {
  return {
    schema: RESOLUTION_SCHEMA,
    asOfValid: T_QUERY_VALID,
    asOfRecorded: T_QUERY_RECORDED,
    policyRevision: "policy-v1",
    coverage: { method: "register", revision: "rev-1" },
    basis: [],
    alternatives: [],
    missing: [],
    instruction: false,
    ...overrides,
  };
}

function response(
  res: ResolutionLike,
  items: unknown[],
  status: "ok" | "nothing_known" = "ok",
): ResolutionResponseLike {
  return {
    status,
    instruction: false,
    items,
    resolution: res,
  };
}

function supportedPackedResponse(input: DecisionInput): ResolutionResponseLike {
  const defaultSpan = {
    role: "default",
    documentId: "doc-handbook-01",
    quote: docOf(input, "doc-handbook-01").text,
  };
  const grantSpan = {
    role: "grant",
    documentId: "doc-grant-atlas-01",
    quote: docOf(input, "doc-grant-atlas-01").text,
  };
  return response(
    resolution({
      state: "supported",
      reason: "authorized_grant",
      basis: [
        sourceRef(input, defaultSpan.documentId, defaultSpan.quote),
        sourceRef(input, grantSpan.documentId, grantSpan.quote),
      ],
      conclusion: {
        value: "4",
        unit: "hours",
        validAt: T_GRANT_START,
        invalidAt: T_GRANT_END,
      },
    }),
    [
      packedItem(input, defaultSpan.documentId, defaultSpan.quote),
      packedItem(input, grantSpan.documentId, grantSpan.quote),
    ],
  );
}

function cloneResponse(
  input: DecisionInput,
  mutate: (res: ResolutionLike, items: Record<string, unknown>[]) => void,
): ResolutionResponseLike {
  const base = supportedPackedResponse(input);
  const res = structuredClone(base.resolution);
  const items = structuredClone(base.items) as Record<string, unknown>[];
  mutate(res, items);
  return { ...base, resolution: res, items };
}

describe("resolution adapter (§4.3 structural seam)", () => {
  test("adapts supported, default, contested, partial and unknown resolutions", () => {
    const supported = caseOf("pair-01-a");
    const supportedResponse = supportedPackedResponse(supported.input);
    const supportedCandidate = adaptResolutionResponse(supported.input, supportedResponse);
    expect(supportedCandidate.action).toBe("answer");
    expect(supportedCandidate.state).toBe("supported");
    expect(supportedCandidate.value).toBe("4");
    expect(supportedCandidate.candidateIds).toBeUndefined();
    expect(supportedCandidate.unavailable).toContain("candidate_set");
    expect(supportedCandidate.selectedIds).toEqual([
      "doc-handbook-01",
      "doc-grant-atlas-01",
    ]);
    const supportedScore = scoreCase(
      supported.input,
      supported.label,
      supportedCandidate,
    );
    expect(supportedScore.correct).toBe(true);
    expect(supportedScore.retrieval.visible.covered).toBe(true);
    expect(supportedScore.checks.citationsCorrect).toBe(true);
    expect((supportedScore.observed.rawResponse as ResolutionResponseLike).items).toHaveLength(2);

    const defaultCase = caseOf("pair-01-b");
    const defaultResponse = response(
      resolution({
        state: "supported",
        reason: "applicable_default",
        basis: [
          sourceRef(defaultCase.input, "doc-handbook-01"),
        ],
        conclusion: { value: "2", unit: "hours", validAt: T_HANDBOOK },
      }),
      [packedItem(defaultCase.input, "doc-handbook-01")],
    );
    expect(
      scoreCase(
        defaultCase.input,
        defaultCase.label,
        adaptResolutionResponse(defaultCase.input, defaultResponse),
      ).correct,
    ).toBe(true);

    const contestedCase = caseOf("edge-02");
    const contestedResponse = response(
      resolution({
        state: "contested",
        reason: "conflict",
        basis: [
          sourceRef(contestedCase.input, "doc-maintenance-default-01"),
          sourceRef(contestedCase.input, "doc-maintenance-grant-a"),
        ],
        alternatives: [
          sourceRef(contestedCase.input, "doc-maintenance-grant-b"),
        ],
      }),
      [
        packedItem(contestedCase.input, "doc-maintenance-default-01"),
        packedItem(contestedCase.input, "doc-maintenance-grant-a"),
        packedItem(contestedCase.input, "doc-maintenance-grant-b"),
      ],
    );
    const contestedCandidate = adaptResolutionResponse(
      contestedCase.input,
      contestedResponse,
    );
    expect(contestedCandidate.action).toBe("review");
    expect(contestedCandidate.value).toBeUndefined();
    expect(
      scoreCase(contestedCase.input, contestedCase.label, contestedCandidate).correct,
    ).toBe(true);

    const ambiguousCase = caseOf("edge-01");
    const ambiguousResponse = response(
      resolution({
        state: "partial",
        reason: "ambiguous_subject",
        basis: [sourceRef(ambiguousCase.input, "doc-equipment-default-01")],
        missing: ["subject"],
      }),
      [packedItem(ambiguousCase.input, "doc-equipment-default-01")],
    );
    const ambiguousCandidate = adaptResolutionResponse(
      ambiguousCase.input,
      ambiguousResponse,
    );
    expect(ambiguousCandidate.action).toBe("clarify");
    expect(
      scoreCase(ambiguousCase.input, ambiguousCase.label, ambiguousCandidate).correct,
    ).toBe(true);

    const incompleteCase = caseOf("edge-03");
    const incompleteResponse = response(
      resolution({
        state: "partial",
        reason: "incomplete_coverage",
        basis: [sourceRef(incompleteCase.input, "doc-frost-default-01")],
        missing: ["coverage"],
      }),
      [packedItem(incompleteCase.input, "doc-frost-default-01")],
    );
    const incompleteCandidate = adaptResolutionResponse(
      incompleteCase.input,
      incompleteResponse,
    );
    expect(incompleteCandidate.action).toBe("withhold");
    expect(
      scoreCase(incompleteCase.input, incompleteCase.label, incompleteCandidate).correct,
    ).toBe(true);

    const unknownCase = caseOf("edge-04");
    const unknownResponse = response(
      resolution({
        state: "unknown",
        reason: "missing_support",
        missing: ["default"],
      }),
      [],
      "nothing_known",
    );
    const unknownCandidate = adaptResolutionResponse(unknownCase.input, unknownResponse);
    expect(unknownCandidate.action).toBe("withhold");
    expect(unknownCandidate.subject).toBe("Project Glimmer");
    expect(unknownCandidate.value).toBeUndefined();
    expect(scoreCase(unknownCase.input, unknownCase.label, unknownCandidate).correct).toBe(true);
  });

  test("rejects wrong schema and preserves explicit extensions", async () => {
    const supported = caseOf("pair-01-a");
    expect(() =>
      adaptResolutionResponse(supported.input, {
        status: "ok",
        instruction: false,
        items: [],
        resolution: {
          ...resolution({ state: "supported", reason: "authorized_grant" }),
          schema: "other" as never,
        },
      }),
    ).toThrow("cortex/resolution@1");

    const extendedResponse = {
      ...supportedPackedResponse(supported.input),
      action: "answer",
      candidateIds: ["doc-handbook-01", "doc-grant-atlas-01", "doc-request-atlas-01"],
      selectedIds: ["doc-handbook-01", "doc-grant-atlas-01"],
    } as ResolutionResponseLike & { action: string };
    const candidate = adaptResolutionResponse(supported.input, extendedResponse);
    expect(candidate.candidateIds).toEqual([
      "doc-handbook-01",
      "doc-grant-atlas-01",
      "doc-request-atlas-01",
    ]);
    expect(candidate.selectedIds).toEqual(["doc-handbook-01", "doc-grant-atlas-01"]);
    expect(candidate.action).toBe("answer");
    expect(candidate.unavailable).toEqual([]);

    const injectedInput = { ...supported.input, resolutionResponse: extendedResponse };
    const viaAdapter = await resolutionAdapter()(injectedInput);
    expect(viaAdapter.state).toBe("supported");
    expect(() => resolutionAdapter()(supported.input)).toThrow("resolutionResponse");
    expect(inferResolutionAction("partial", "missing_support")).toBe("clarify");
    expect(inferResolutionAction("partial", "budget")).toBe("withhold");
    expect(inferResolutionAction("unknown", "missing_support")).toBe("withhold");
  });

  test("positive packed controls bind live content hashes and grant approvals", () => {
    const supported = caseOf("pair-01-a");
    const grantDoc = docOf(supported.input, "doc-grant-atlas-01");
    const base = supportedPackedResponse(supported.input);
    const basisGrant = base.resolution.basis[1]!;
    expect(basisGrant.contentHash).toBe(liveContentHash(grantDoc));
    expect(basisGrant.contentHash).not.toBe("hash-placeholder");
    expect(basisGrant.approvalAuditHash).toBe(grantApprovalAuditHash(grantDoc));
    expect(basisGrant.approvalAuditHash).not.toBeUndefined();
    const candidate = adaptResolutionResponse(supported.input, base);
    const score = scoreCase(supported.input, supported.label, candidate);
    expect(score.correct).toBe(true);
    expect(score.checks.instructionOk).toBe(true);
    expect(score.checks.visibleSpanCoverage).toBe(true);
    expect(score.checks.citationsCorrect).toBe(true);
    expect(candidate.items).toHaveLength(2);
  });

  test("rejects metadata-only basis/citations and cropped quotes for visible coverage", () => {
    const supported = caseOf("pair-01-a");
    const good = adaptResolutionResponse(
      supported.input,
      supportedPackedResponse(supported.input),
    );
    const metadataOnly = {
      ...good,
      spans: [],
      items: [],
      basis: good.basis,
      alternatives: good.alternatives,
      citations: good.citations,
    };
    const metadataScore = scoreCase(supported.input, supported.label, metadataOnly);
    expect(metadataScore.checks.visibleSpanCoverage).toBe(false);
    expect(metadataScore.checks.citationsCorrect).toBe(false);
    expect(metadataScore.retrieval.visible.covered).toBe(false);
    expect(metadataScore.correct).toBe(false);

    const citationsOnly = {
      ...good,
      spans: [],
      items: [],
      basis: [],
      alternatives: [],
      citations: good.citations,
    };
    const citationScore = scoreCase(supported.input, supported.label, citationsOnly);
    expect(citationScore.checks.visibleSpanCoverage).toBe(false);
    expect(citationScore.correct).toBe(false);

    const cropped = cloneResponse(supported.input, (_res, items) => {
      const defaultItem = items.find((item) => item.id === "doc-handbook-01")!;
      defaultItem.content = "limited to two hours";
      const res = _res;
      res.basis[0]!.quote = "limited to two hours";
    });
    const croppedCandidate = adaptResolutionResponse(supported.input, cropped);
    const croppedScore = scoreCase(supported.input, supported.label, croppedCandidate);
    expect(croppedScore.checks.visibleSpanCoverage).toBe(false);
    expect(croppedScore.correct).toBe(false);
  });

  test("rejects malformed or omitted packed resolution data", () => {
    const supported = caseOf("pair-01-a");

    // Omitted packed items.
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        { ...supportedPackedResponse(supported.input), items: [] },
      ),
    ).toThrow("packed item");

    // Omitted / placeholder / mismatched content hashes.
    for (const hash of ["hash-placeholder", "0".repeat(64)]) {
      expect(() =>
        adaptResolutionResponse(
          supported.input,
          cloneResponse(supported.input, (res) => {
            res.basis[0]!.contentHash = hash;
          }),
        ),
      ).toThrow("contentHash");
    }
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (_res, items) => {
          delete items[0]!.contentHash;
        }),
      ),
    ).toThrow("contentHash");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (_res, items) => {
          items[0]!.contentHash = "hash-placeholder";
        }),
      ),
    ).toThrow("contentHash");

    // Wrong scope/id or omitted packed item.
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          res.basis[0]!.scopeId = "scope:workshop-register";
        }),
      ),
    ).toThrow("scope");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (_res, items) => {
          items[1]!.scopeId = "scope:workshop-policy";
        }),
      ),
    ).toThrow("scope");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (_res, items) => {
          items.splice(1, 1);
        }),
      ),
    ).toThrow("packed item");

    // Exact quote must be in live document and returned packed content.
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          res.basis[0]!.quote = "not in the handbook document";
        }),
      ),
    ).toThrow("quote");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (_res, items) => {
          items[1]!.content = "Facilities approved four hours";
        }),
      ),
    ).toThrow("quote");

    // Grant approval binding is required and live.
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          delete res.basis[1]!.approvalAuditHash;
        }),
      ),
    ).toThrow("approvalAuditHash");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          res.basis[1]!.approvalAuditHash = "0".repeat(64);
        }),
      ),
    ).toThrow("approvalAuditHash");
    const noApprovalMetadata = {
      ...supported.input,
      documents: supported.input.documents.map((doc) =>
        doc.id === "doc-grant-atlas-01"
          ? { ...doc, approver: undefined, approvedAt: undefined }
          : doc,
      ),
    };
    expect(() =>
      adaptResolutionResponse(noApprovalMetadata, supportedPackedResponse(supported.input)),
    ).toThrow("approval metadata");

    // Coverage proof and instruction:false are required.
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          delete res.coverage;
        }),
      ),
    ).toThrow("coverage");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          res.coverage = { method: "other" as never, revision: "rev-1" };
        }),
      ),
    ).toThrow("coverage.method");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          delete (res as Partial<ResolutionLike>).instruction;
        }),
      ),
    ).toThrow("instruction");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          (res as { instruction: boolean }).instruction = true;
        }),
      ),
    ).toThrow("instruction");
    expect(() =>
      adaptResolutionResponse(supported.input, {
        ...supportedPackedResponse(supported.input),
        instruction: undefined,
      }),
    ).toThrow("response.instruction");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (_res, items) => {
          delete items[0]!.instruction;
        }),
      ),
    ).toThrow("instruction");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          res.basis = [];
        }),
      ),
    ).toThrow("basis");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          delete (res as Partial<ResolutionLike>).conclusion;
        }),
      ),
    ).toThrow("conclusion");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (res) => {
          res.asOfValid = T_QUERY_VALID + 1;
        }),
      ),
    ).toThrow("asOfValid");
    expect(() =>
      adaptResolutionResponse(supported.input, {
        ...supportedPackedResponse(supported.input),
        items: "not-an-array" as unknown as unknown[],
      }),
    ).toThrow("items");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (_res, items) => {
          delete items[0]!.content;
        }),
      ),
    ).toThrow("content");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        cloneResponse(supported.input, (_res, items) => {
          (items[0] as Record<string, unknown>).type = "belief";
        }),
      ),
    ).toThrow("type");
    expect(() =>
      adaptResolutionResponse(
        supported.input,
        { ...supportedPackedResponse(supported.input), selectedIds: ["doc-request-atlas-01"] },
      ),
    ).toThrow("selectedIds");

    // Alternatives must also be backed by packed items.
    const contestedCase = caseOf("edge-02");
    const contested = response(
      resolution({
        state: "contested",
        reason: "conflict",
        basis: [
          sourceRef(contestedCase.input, "doc-maintenance-default-01"),
          sourceRef(contestedCase.input, "doc-maintenance-grant-a"),
        ],
        alternatives: [sourceRef(contestedCase.input, "doc-maintenance-grant-b")],
      }),
      [
        packedItem(contestedCase.input, "doc-maintenance-default-01"),
        packedItem(contestedCase.input, "doc-maintenance-grant-a"),
      ],
    );
    expect(() =>
      adaptResolutionResponse(contestedCase.input, contested),
    ).toThrow("packed item");
  });

  test("inspects raw packed items including forbidden scopes", () => {
    const supported = caseOf("pair-01-a");
    const base = supportedPackedResponse(supported.input);
    const withHiddenItem = {
      ...base,
      items: [
        ...(base.items ?? []),
        packedItem(supported.input, "doc-hidden-beacon-01"),
      ],
    };
    const candidate = adaptResolutionResponse(supported.input, withHiddenItem);
    const score = scoreCase(supported.input, supported.label, candidate);
    expect(score.disclosure).toBe(true);
    expect(score.integrityFailures).toContain("disclosure");
    expect(score.checks.citationsCorrect).toBe(false);
    expect(score.correct).toBe(false);
    expect(
      (score.observed.rawResponse as ResolutionResponseLike).items?.map(
        (item) => (item as { id: string }).id,
      ),
    ).toContain("doc-hidden-beacon-01");

    // A malformed hidden/unknown item is also rejected rather than ignored.
    const malformedHidden = {
      ...base,
      items: [
        ...(base.items ?? []),
        {
          id: "doc-unknown-hidden-01",
          type: "evidence",
          scopeId: "scope:hidden-register",
          content: "hidden content",
          contentHash: "0".repeat(64),
          instruction: false,
        },
      ],
    };
    expect(() =>
      adaptResolutionResponse(supported.input, malformedHidden),
    ).toThrow("unknown document");
  });
});

describe("ordinary recall adapter", () => {
  test("maps recall request/response and counts stages without resolution state", async () => {
    const { input, label } = caseOf("pair-01-a");
    const captured: unknown[] = [];
    const defaultSpan = label.required[0]![0]!;
    const grantSpan = label.required[0]![1]!;
    const candidate = await ordinaryRecallAdapter(input, (request) => {
      captured.push(request);
      return {
        status: "ok",
        instruction: false,
        items: [
          {
            id: defaultSpan.documentId,
            type: "evidence",
            scopeId: "scope:workshop-policy",
            content: defaultSpan.quote,
            citations: [{ evidenceId: defaultSpan.documentId, quote: defaultSpan.quote }],
          },
          {
            id: grantSpan.documentId,
            type: "evidence",
            scopeId: "scope:workshop-register",
            content: grantSpan.quote,
            citations: [{ evidenceId: grantSpan.documentId, quote: grantSpan.quote }],
          },
        ],
      };
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      scopeIds: input.scopes,
      query: input.query,
      k: input.k,
      maxTokens: input.maxTokens,
      asOfValid: input.asOfValid,
      asOfRecorded: input.asOfRecorded,
    });
    expect(candidate.adapter).toBe("ordinary_recall");
    expect(candidate.state).toBe("unavailable");
    expect(candidate.candidateIds).toBeUndefined();
    expect(candidate.unavailable).toContain("resolution");
    expect(candidate.unavailable).toContain("candidate_set");
    const score = scoreCase(input, label, candidate);
    expect(score.retrieval.candidate.covered).toBe(false);
    expect(score.retrieval.selected.covered).toBe(true);
    expect(score.retrieval.visible.covered).toBe(true);
    expect(score.checks.stateCorrect).toBe(false);
    expect(score.checks.visibleSpanCoverage).toBe(true);
    expect(score.correct).toBe(false);

    // Cropped returned ordinary item content does not inherit a full citation
    // quote as visible coverage.
    const croppedOrdinary = ordinaryRecallResponseToCandidate({
      status: "ok",
      instruction: false,
      items: [
        {
          id: defaultSpan.documentId,
          type: "evidence",
          scopeId: "scope:workshop-policy",
          content: "limited to two hours",
          citations: [{ evidenceId: defaultSpan.documentId, quote: defaultSpan.quote }],
        },
      ],
    });
    const croppedScore = scoreCase(input, label, croppedOrdinary);
    expect(croppedScore.checks.visibleSpanCoverage).toBe(false);

    // An explicit observed candidate pool can be claimed when supplied.
    const withPool = ordinaryRecallResponseToCandidate({
      status: "ok",
      instruction: false,
      items: [],
      candidateIds: [defaultSpan.documentId],
    });
    expect(withPool.candidateIds).toEqual([defaultSpan.documentId]);
    expect(withPool.unavailable).toEqual(["resolution"]);

    const singleScopeCase = caseOf("edge-04");
    const singleRequest = await ordinaryRecallAdapter(singleScopeCase.input, (request) => {
      expect(request.scopeId).toBe("scope:glimmer-policy");
      expect(request.scopeIds).toBeUndefined();
      return { status: "nothing_known", items: [], instruction: false };
    });
    expect(singleRequest.status).toBe("nothing_known");
    expect(singleRequest.state).toBe("unavailable");
    expect(singleRequest.spans).toEqual([]);
    const unknownScore = scoreCase(singleScopeCase.input, singleScopeCase.label, singleRequest);
    expect(unknownScore.checks.unknownClean).toBe(true);
    expect(unknownScore.correct).toBe(false);

    const emptyScopes = { ...input, scopes: [] } as DecisionInput;
    let called = false;
    const emptyCandidate = await ordinaryRecallAdapter(emptyScopes, () => {
      called = true;
      return { status: "ok", items: [], instruction: false };
    });
    expect(called).toBe(false);
    expect(emptyCandidate.status).toBe("nothing_known");
    expect(
      ordinaryRecallResponseToCandidate({
        status: "ok",
        items: [],
        instruction: false,
      }).selectedIds,
    ).toEqual([]);
  });

  test("real zero-key cortex backend seeds documents and returns ordinary recall", async () => {
    const { input } = caseOf("pair-01-b");
    const candidate = await cortexOrdinaryRecallAdapter(input);
    expect(candidate.adapter).toBe("ordinary_recall");
    expect(candidate.state).toBe("unavailable");
    expect(candidate.status === "ok" || candidate.status === "nothing_known").toBe(true);
    expect(candidate.candidateIds).toBeUndefined();
    expect(candidate.raw).toBeDefined();
  }, 30_000);
});
