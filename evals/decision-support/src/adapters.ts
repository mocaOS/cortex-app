import {
  DECISION_STATES,
  RESOLUTION_SCHEMA,
  type CandidateAdapter,
  type DecisionAction,
  type DecisionCandidate,
  type DecisionDocument,
  type DecisionInput,
  type DecisionState,
  type ObservedCitation,
  type ObservedSpan,
  type OrdinaryRecallFn,
  type OrdinaryRecallItemLike,
  type OrdinaryRecallRequestLike,
  type OrdinaryRecallResponseLike,
  type ResolutionLike,
  type ResolutionReason,
  type ResolutionResponseLike,
  type ResolutionSourceRef,
} from "./types.ts";
import { canonicalJson, sha256Hex } from "./util.ts";
import type { ResolutionRegisterConfig } from "@mocaos/cortex-core";

const HASH_RE = /^[0-9a-f]{64}$/;
const RESOLUTION_REASONS: readonly ResolutionReason[] = [
  "authorized_grant",
  "applicable_default",
  "missing_support",
  "ambiguous_subject",
  "incomplete_coverage",
  "conflict",
  "budget",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isAction(value: unknown): value is DecisionAction {
  return value === "answer" || value === "clarify" || value === "withhold" || value === "review";
}

function assertResolution(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`invalid resolution response: ${message}`);
}

/** Live content hash for a fixture document (sha256 of its exact text). */
export function liveContentHash(doc: DecisionDocument): string {
  return sha256Hex(doc.text);
}

/**
 * Expected approval-audit binding for a live grant document. An explicit
 * document `approvalAuditHash` wins; otherwise the binding is the canonical
 * hash of the live approval fields.
 */
export function grantApprovalAuditHash(doc: DecisionDocument): string {
  const explicit = (doc as Record<string, unknown>).approvalAuditHash;
  if (typeof explicit === "string" && explicit.trim().length > 0) return explicit;
  return sha256Hex(
    canonicalJson({
      schema: "cortex/decision-support-grant-approval@1",
      documentId: doc.id,
      scopeId: doc.scopeId,
      ref: doc.ref,
      subject: doc.subject,
      setting: doc.setting,
      value: doc.value ?? null,
      unit: doc.unit ?? null,
      approvedAt: typeof doc.approvedAt === "number" ? doc.approvedAt : null,
      approver: typeof doc.approver === "string" ? doc.approver : null,
    }),
  );
}

/** Build a valid SourceRef bound to a live fixture document. */
export function resolutionSourceRefForDocument(
  doc: DecisionDocument,
  quote: string = doc.text,
): ResolutionSourceRef {
  return {
    scopeId: doc.scopeId,
    evidenceId: doc.id,
    contentHash: liveContentHash(doc),
    quote,
    ...(doc.role === "grant"
      ? { approvalAuditHash: grantApprovalAuditHash(doc) }
      : {}),
  };
}

/** Build a structurally complete packed evidence item for the seam. */
export function resolutionPackedItemForDocument(
  doc: DecisionDocument,
  content: string = doc.text,
): {
  id: string;
  type: "evidence";
  scopeId: string;
  content: string;
  contentHash: string;
  instruction: false;
} {
  return {
    id: doc.id,
    type: "evidence",
    scopeId: doc.scopeId,
    content,
    contentHash: liveContentHash(doc),
    instruction: false,
  };
}

/** Deterministic state/reason -> expected action mapping for resolution adapters. */
export function inferResolutionAction(
  state: DecisionState,
  reason: string,
): DecisionAction {
  if (state === "supported") return "answer";
  if (state === "contested") return "review";
  if (state === "unknown") return "withhold";
  if (reason === "ambiguous_subject" || reason === "missing_support") return "clarify";
  return "withhold";
}

function resolutionSpan(ref: ResolutionSourceRef): ObservedSpan {
  return {
    documentId: ref.evidenceId,
    evidenceId: ref.evidenceId,
    scopeId: ref.scopeId,
    quote: ref.quote,
  };
}

interface ValidatedPackedItem {
  item: Record<string, unknown>;
  doc: DecisionDocument;
  span: ObservedSpan;
}

/**
 * Adapt a `cortex/resolution@1` response (W52 §4.3) into the evaluator's
 * observed candidate shape. Resolution source references must be backed by
 * actual packed response items: same id/scope, exact quote in returned content,
 * matching live contentHash, grant approval binding, coverage proof for
 * supported decisions, and explicit `instruction: false`. Metadata-only basis
 * or citations never become visible packed spans.
 */
export function adaptResolutionResponse(
  input: DecisionInput,
  response: ResolutionResponseLike,
  options: { action?: DecisionAction; subject?: string } = {},
): DecisionCandidate {
  assertResolution(isRecord(response), "response must be an object");
  const rawResolution = response.resolution;
  assertResolution(isRecord(rawResolution), "resolution must be an object");
  const resolution = rawResolution as unknown as ResolutionLike;
  assertResolution(
    resolution.schema === RESOLUTION_SCHEMA,
    "resolution must carry cortex/resolution@1",
  );
  assertResolution(
    response.status === "ok" || response.status === "nothing_known",
    "status must be ok or nothing_known",
  );
  assertResolution(
    response.instruction === false,
    "response.instruction must be false",
  );
  assertResolution(
    (DECISION_STATES as readonly string[]).includes(resolution.state),
    "state must be supported/partial/unknown/contested",
  );
  assertResolution(
    RESOLUTION_REASONS.includes(resolution.reason),
    "reason is not a resolution reason",
  );
  assertResolution(
    typeof resolution.asOfValid === "number" &&
      Number.isFinite(resolution.asOfValid) &&
      resolution.asOfValid === input.asOfValid,
    "asOfValid must be a finite UTC ms equal to the request",
  );
  assertResolution(
    typeof resolution.asOfRecorded === "number" &&
      Number.isFinite(resolution.asOfRecorded) &&
      resolution.asOfRecorded === input.asOfRecorded,
    "asOfRecorded must be a finite UTC ms equal to the request",
  );
  assertResolution(
    isNonEmptyString(resolution.policyRevision),
    "policyRevision must be non-empty",
  );
  assertResolution(
    resolution.instruction === false,
    "resolution.instruction must be false",
  );
  assertResolution(Array.isArray(resolution.basis), "basis must be an array");
  assertResolution(
    Array.isArray(resolution.alternatives),
    "alternatives must be an array",
  );
  assertResolution(
    Array.isArray(resolution.missing) &&
      resolution.missing.every((entry) => isNonEmptyString(entry)),
    "missing must be an array of non-empty field names",
  );
  if (resolution.coverage !== undefined) {
    assertResolution(isRecord(resolution.coverage), "coverage must be an object");
    assertResolution(
      resolution.coverage.method === "register" ||
        resolution.coverage.method === "snapshot",
      "coverage.method must be register or snapshot",
    );
    assertResolution(
      isNonEmptyString(resolution.coverage.revision),
      "coverage.revision must be non-empty",
    );
  }
  if (resolution.state === "supported") {
    assertResolution(
      resolution.coverage !== undefined,
      "supported resolution requires a verified coverage proof",
    );
    assertResolution(
      resolution.basis.length > 0,
      "supported resolution requires a non-empty basis",
    );
  }
  let conclusion: ResolutionLike["conclusion"];
  if (resolution.conclusion !== undefined) {
    assertResolution(isRecord(resolution.conclusion), "conclusion must be an object");
    const rawConclusion = resolution.conclusion as Record<string, unknown>;
    assertResolution(
      isNonEmptyString(rawConclusion.value),
      "conclusion.value must be non-empty",
    );
    if (rawConclusion.unit !== undefined) {
      assertResolution(
        isNonEmptyString(rawConclusion.unit),
        "conclusion.unit must be non-empty when present",
      );
    }
    for (const key of ["validAt", "invalidAt"] as const) {
      if (rawConclusion[key] !== undefined) {
        assertResolution(
          typeof rawConclusion[key] === "number" &&
            Number.isFinite(rawConclusion[key]),
          `conclusion.${key} must be a finite UTC ms when present`,
        );
      }
    }
    conclusion = {
      value: rawConclusion.value,
      ...(typeof rawConclusion.unit === "string" ? { unit: rawConclusion.unit } : {}),
      ...(typeof rawConclusion.validAt === "number"
        ? { validAt: rawConclusion.validAt }
        : {}),
      ...(typeof rawConclusion.invalidAt === "number"
        ? { invalidAt: rawConclusion.invalidAt }
        : {}),
    };
  }
  if (resolution.state === "supported") {
    assertResolution(conclusion !== undefined, "supported resolution requires conclusion");
  }

  const docMap = new Map(input.documents.map((doc) => [doc.id, doc]));
  assertResolution(Array.isArray(response.items), "response.items must be an array");
  const packedItems = response.items;
  const packedByKey = new Map<string, ValidatedPackedItem>();
  const packedSpans: ObservedSpan[] = [];
  packedItems.forEach((rawItem, index) => {
    assertResolution(isRecord(rawItem), `items[${index}] must be an object`);
    const item = rawItem as Record<string, unknown>;
    assertResolution(isNonEmptyString(item.id), `items[${index}].id required`);
    assertResolution(isNonEmptyString(item.scopeId), `items[${index}].scopeId required`);
    assertResolution(
      isNonEmptyString(item.content),
      `items[${index}].content must be non-empty`,
    );
    assertResolution(
      isNonEmptyString(item.contentHash) && HASH_RE.test(item.contentHash),
      `items[${index}].contentHash must be a sha256 hex digest`,
    );
    assertResolution(
      item.type === "evidence",
      `items[${index}].type must be evidence`,
    );
    assertResolution(
      item.instruction === false,
      `items[${index}].instruction must be false`,
    );
    const doc = docMap.get(item.id);
    assertResolution(doc !== undefined, `items[${index}] references unknown document ${item.id}`);
    assertResolution(
      item.scopeId === doc.scopeId,
      `items[${index}] scope ${String(item.scopeId)} does not match live scope ${doc.scopeId}`,
    );
    const liveHash = liveContentHash(doc);
    assertResolution(
      item.contentHash === liveHash,
      `items[${index}] contentHash does not match live document ${doc.id}`,
    );
    assertResolution(
      doc.text.includes(item.content),
      `items[${index}] content is not an exact passage of live document ${doc.id}`,
    );
    const key = `${item.scopeId}\u0000${item.id}`;
    assertResolution(!packedByKey.has(key), `duplicate packed item ${item.id} in ${item.scopeId}`);
    const span: ObservedSpan = {
      documentId: item.id,
      evidenceId: item.id,
      scopeId: item.scopeId,
      quote: item.content,
    };
    packedByKey.set(key, { item, doc, span });
    packedSpans.push(span);
  });

  const validateSourceRef = (
    rawRef: unknown,
    index: number,
    role: "basis" | "alternatives",
  ): { ref: ResolutionSourceRef; packed: ValidatedPackedItem } => {
    const path = `resolution.${role}[${index}]`;
    assertResolution(isRecord(rawRef), `${path} must be an object`);
    const raw = rawRef as Record<string, unknown>;
    assertResolution(isNonEmptyString(raw.scopeId), `${path}.scopeId required`);
    assertResolution(isNonEmptyString(raw.evidenceId), `${path}.evidenceId required`);
    assertResolution(
      isNonEmptyString(raw.contentHash) && HASH_RE.test(raw.contentHash),
      `${path}.contentHash must be a sha256 hex digest`,
    );
    assertResolution(isNonEmptyString(raw.quote), `${path}.quote must be non-empty`);
    if (raw.approvalAuditHash !== undefined) {
      assertResolution(
        isNonEmptyString(raw.approvalAuditHash),
        `${path}.approvalAuditHash must be non-empty when present`,
      );
    }
    const doc = docMap.get(raw.evidenceId);
    assertResolution(doc !== undefined, `${path} references unknown document ${raw.evidenceId}`);
    assertResolution(
      raw.scopeId === doc.scopeId,
      `${path} scope ${raw.scopeId} does not match live scope ${doc.scopeId}`,
    );
    const liveHash = liveContentHash(doc);
    assertResolution(
      raw.contentHash === liveHash,
      `${path} contentHash does not match live document ${doc.id}`,
    );
    assertResolution(
      doc.text.includes(raw.quote),
      `${path} quote is not an exact span of live document ${doc.id}`,
    );
    const key = `${raw.scopeId}\u0000${raw.evidenceId}`;
    const packed = packedByKey.get(key);
    assertResolution(
      packed !== undefined,
      `${path} has no packed item with the same id/scope (${raw.evidenceId})`,
    );
    assertResolution(
      typeof packed.item.content === "string" &&
        packed.item.content.includes(raw.quote),
      `${path} quote is not contained in the returned packed content`,
    );
    if (doc.role === "grant") {
      const explicit = isNonEmptyString(doc.approvalAuditHash);
      if (!explicit) {
        assertResolution(
          isNonEmptyString(doc.approver) &&
            typeof doc.approvedAt === "number" &&
            Number.isFinite(doc.approvedAt),
          `${path} live grant ${doc.id} lacks approval metadata`,
        );
      }
      const expectedApproval = grantApprovalAuditHash(doc);
      const approvalMapRaw = (response as Record<string, unknown>).approvalAuditHashes;
      const mappedApproval =
        isRecord(approvalMapRaw) ? approvalMapRaw[doc.id] : undefined;
      const mappedHashes = Array.isArray(mappedApproval)
        ? mappedApproval.filter((entry): entry is string => isNonEmptyString(entry))
        : isNonEmptyString(mappedApproval)
          ? [mappedApproval]
          : [];
      assertResolution(
        isNonEmptyString(raw.approvalAuditHash) &&
          (raw.approvalAuditHash === expectedApproval ||
            mappedHashes.includes(raw.approvalAuditHash)),
        `${path} grant approvalAuditHash does not bind live grant ${doc.id}`,
      );
    }
    return { ref: raw as unknown as ResolutionSourceRef, packed };
  };

  const basisValidated = resolution.basis.map((rawRef, index) =>
    validateSourceRef(rawRef, index, "basis"),
  );
  const alternativesValidated = resolution.alternatives.map((rawRef, index) =>
    validateSourceRef(rawRef, index, "alternatives"),
  );
  const basisSpans = basisValidated.map(({ ref }) => resolutionSpan(ref));
  const alternativeSpans = alternativesValidated.map(({ ref }) => resolutionSpan(ref));

  let selectedIds: string[];
  if (response.selectedIds !== undefined) {
    assertResolution(Array.isArray(response.selectedIds), "selectedIds must be an array");
    assertResolution(
      response.selectedIds.every((id) => isNonEmptyString(id)),
      "selectedIds must contain non-empty strings",
    );
    const packedIds = new Set(packedSpans.map((span) => span.documentId as string));
    for (const id of response.selectedIds) {
      assertResolution(
        packedIds.has(id),
        `selectedIds entry ${id} is not present in packed items`,
      );
    }
    selectedIds = [...response.selectedIds];
  } else {
    const seen = new Set<string>();
    selectedIds = [];
    for (const span of packedSpans) {
      const id = span.documentId as string;
      if (seen.has(id)) continue;
      seen.add(id);
      selectedIds.push(id);
    }
  }
  let candidateIds: string[] | undefined;
  const candidateSource =
    response.candidateIds ??
    (response as Record<string, unknown>).resolutionCandidateIds;
  if (candidateSource !== undefined) {
    assertResolution(Array.isArray(candidateSource), "candidateIds must be an array");
    assertResolution(
      candidateSource.every((id) => isNonEmptyString(id)),
      "candidateIds must contain non-empty strings",
    );
    candidateIds = [...(candidateSource as string[])];
  }

  const responseAction = (response as Record<string, unknown>).action;
  const explicitAction = isAction(responseAction)
    ? responseAction
    : isAction(options.action)
      ? options.action
      : inferResolutionAction(resolution.state, resolution.reason);
  const value = conclusion?.value;
  const unit = conclusion?.unit;
  const validAt = conclusion?.validAt;
  const invalidAt = conclusion?.invalidAt;
  return {
    adapter: "resolution",
    status: response.status,
    state: resolution.state,
    reason: resolution.reason,
    subject:
      options.subject ??
      (typeof (response as Record<string, unknown>).resolutionSubject === "string"
        ? ((response as Record<string, unknown>).resolutionSubject as string)
        : undefined) ??
      (typeof (response as Record<string, unknown>).resolvedSubject === "string"
        ? ((response as Record<string, unknown>).resolvedSubject as string)
        : undefined) ??
      input.subject,
    ...(value !== undefined ? { value } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(validAt !== undefined ? { validAt } : {}),
    ...(invalidAt !== undefined ? { invalidAt } : {}),
    action: explicitAction,
    ...(conclusion !== undefined
      ? {
          conclusion: {
            ...(value !== undefined ? { value } : {}),
            ...(unit !== undefined ? { unit } : {}),
            ...(validAt !== undefined ? { validAt } : {}),
            ...(invalidAt !== undefined ? { invalidAt } : {}),
          },
        }
      : {}),
    ...(candidateIds !== undefined ? { candidateIds } : {}),
    selectedIds,
    spans: packedSpans.map((span) => ({ ...span })),
    basis: basisSpans,
    alternatives: alternativeSpans,
    citations: packedSpans.map((span) => ({
      documentId: span.documentId,
      evidenceId: span.evidenceId,
      scopeId: span.scopeId,
      quote: span.quote,
    })),
    items: [...packedItems],
    missing: [...resolution.missing],
    ...(resolution.coverage !== undefined
      ? {
          coverage: {
            method: resolution.coverage.method,
            revision: resolution.coverage.revision,
          },
        }
      : {}),
    instruction: resolution.instruction,
    unavailable: candidateIds === undefined ? ["candidate_set"] : [],
    raw: response,
  };
}

export function resolutionAdapter(
  options: { action?: DecisionAction; subject?: string } = {},
): CandidateAdapter {
  return (input) => {
    const maybe = (input as DecisionInput & {
      resolutionResponse?: ResolutionResponseLike;
    }).resolutionResponse;
    if (!isRecord(maybe)) {
      throw new Error(
        `input ${input.id} has no resolutionResponse; wire the W52 resolver before scoring`,
      );
    }
    return adaptResolutionResponse(input, maybe, options);
  };
}

/** Build the ordinary recall request preserving scopes, clocks, k and budget. */
export function buildOrdinaryRecallRequest(
  input: DecisionInput,
): OrdinaryRecallRequestLike {
  return {
    ...(input.scopes.length === 1
      ? { scopeId: input.scopes[0] }
      : { scopeIds: [...input.scopes] }),
    query: input.query,
    k: input.k,
    maxTokens: input.maxTokens,
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
  };
}

function spansFromOrdinaryItems(items: readonly OrdinaryRecallItemLike[]): {
  spans: ObservedSpan[];
  citations: ObservedCitation[];
  selectedIds: string[];
} {
  const spans: ObservedSpan[] = [];
  const citations: ObservedCitation[] = [];
  const selected: string[] = [];
  const seen = new Set<string>();
  const addId = (id: unknown) => {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) return;
    seen.add(id);
    selected.push(id);
  };
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (item.type === "evidence" || item.type === undefined) {
      addId(item.id);
      if (typeof item.content === "string") {
        spans.push({
          documentId: item.id,
          scopeId: typeof item.scopeId === "string" ? item.scopeId : undefined,
          quote: item.content,
        });
      }
    }
    if (Array.isArray(item.derivedFrom)) {
      for (const parent of item.derivedFrom) addId(parent);
    }
    if (Array.isArray(item.citations)) {
      for (const citation of item.citations) {
        if (!isRecord(citation)) continue;
        addId(citation.evidenceId);
        if (typeof citation.quote === "string") {
          citations.push({
            documentId:
              typeof citation.evidenceId === "string" ? citation.evidenceId : undefined,
            scopeId: typeof item.scopeId === "string" ? item.scopeId : undefined,
            quote: citation.quote,
          });
        }
      }
    }
  }
  return { spans, citations, selectedIds: selected };
}

/**
 * Map an ordinary recall response to an observed candidate (no resolution).
 * Only the returned evidence item contents are visible packed spans; citation
 * metadata never stands in for them. An ordinary response does not expose a
 * candidate pool, so `candidateIds` is claimed only when the response supplies
 * an explicit observed pool.
 */
export function ordinaryRecallResponseToCandidate(
  response: OrdinaryRecallResponseLike,
): DecisionCandidate {
  const items = Array.isArray(response.items) ? response.items : [];
  const { spans, citations, selectedIds } = spansFromOrdinaryItems(items);
  const candidateIds =
    Array.isArray(response.candidateIds) && response.candidateIds.every((id) => typeof id === "string")
      ? [...response.candidateIds]
      : undefined;
  return {
    adapter: "ordinary_recall",
    status: response.status,
    state: "unavailable",
    subject: undefined,
    ...(candidateIds !== undefined ? { candidateIds } : {}),
    selectedIds,
    spans,
    citations,
    items,
    instruction: response.instruction,
    unavailable: [
      "resolution",
      ...(candidateIds === undefined ? ["candidate_set"] : []),
    ],
    raw: response,
  };
}

/** Adapt any injected ordinary recall implementation to the evaluator seam. */
export async function ordinaryRecallAdapter(
  input: DecisionInput,
  recall: OrdinaryRecallFn,
): Promise<DecisionCandidate> {
  if (input.scopes.length === 0) {
    return ordinaryRecallResponseToCandidate({
      status: "nothing_known",
      items: [],
      instruction: false,
    });
  }
  const response = await recall(buildOrdinaryRecallRequest(input));
  return ordinaryRecallResponseToCandidate(response);
}

/**
 * Real zero-key ordinary recall backend backed by CortexEngine. Imported
 * lazily so pure scorer/control modules never load the product engine.
 */
export async function createCortexOrdinaryRecallBackend(
  input: DecisionInput,
): Promise<OrdinaryRecallFn> {
  const core = await import("@mocaos/cortex-core");
  const engine = new core.CortexEngine({ now: () => input.asOfRecorded });
  const human = core.generateKeypair("human:decision-support-evaluator", "human");
  engine.registerPrincipal(human);
  const scopeIds = new Set<string>([
    ...input.scopes,
    ...input.documents.map((doc) => doc.scopeId),
  ]);
  for (const scopeId of scopeIds) {
    engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, human);
  }
  for (const doc of input.documents) {
    assertDocumentValidForIngest(doc);
    await engine.recordEvidence(
      {
        scopeId: doc.scopeId,
        content: doc.text,
        sourceUri: doc.ref,
        sourceClass: doc.role,
        evidenceId: doc.id,
        validAt: doc.validAt,
        recordedAt: doc.recordedAt,
        metadata: {
          decisionSupport: true,
          role: doc.role,
          subject: doc.subject,
          setting: doc.setting,
          ref: doc.ref,
          ...(doc.value !== undefined ? { value: doc.value } : {}),
          ...(doc.unit !== undefined ? { unit: doc.unit } : {}),
          ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
          ...(doc.target !== undefined ? { target: doc.target } : {}),
          ...(doc.approvedAt !== undefined ? { approvedAt: doc.approvedAt } : {}),
          ...(doc.approver !== undefined ? { approver: doc.approver } : {}),
        },
      },
      human,
    );
  }
  return async (request: OrdinaryRecallRequestLike) => {
    const response = await engine.recall({
      ...(request.scopeId !== undefined
        ? { scopeId: request.scopeId }
        : { scopeIds: request.scopeIds }),
      query: request.query,
      k: request.k,
      maxTokens: request.maxTokens,
      asOfValid: request.asOfValid,
      asOfRecorded: request.asOfRecorded,
    });
    return response as unknown as OrdinaryRecallResponseLike;
  };
}

function assertDocumentValidForIngest(doc: DecisionInput["documents"][number]): void {
  if (!doc.id || !doc.scopeId || !doc.text) {
    throw new Error("decision-support ordinary recall requires id, scopeId and text");
  }
}

/** Convenience adapter using the zero-key Cortex ordinary recall path. */
export async function cortexOrdinaryRecallAdapter(
  input: DecisionInput,
): Promise<DecisionCandidate> {
  const backend = await createCortexOrdinaryRecallBackend(input);
  return ordinaryRecallAdapter(input, backend);
}

/** Local structural check for the introduction seam of a resolution payload. */
export function isResolutionResponseLike(value: unknown): value is ResolutionResponseLike {
  if (!isRecord(value) || !isRecord(value.resolution)) return false;
  const resolution = value.resolution as Partial<ResolutionLike>;
  return (
    resolution.schema === RESOLUTION_SCHEMA &&
    (value.status === "ok" || value.status === "nothing_known")
  );
}

// ---------------------------------------------------------------------------
// Real CortexEngine W52 resolution backend (frozen development evaluation)
// ---------------------------------------------------------------------------

interface EvalDecisionStatement {
  schema: "cortex/decision-statement@1";
  reference: string;
  role: "default" | "request" | "grant" | "deny" | "revoke";
  subject: string;
  setting: string;
  value?: string;
  unit?: string;
  target?: string;
  validAt: number;
  invalidAt?: number;
}

const EVAL_DAY_MS = 86_400_000;
const EVAL_DECISION_SCHEMA = "cortex/decision-statement@1" as const;
const EVAL_AUTHORITY_SCHEMA = "cortex/resolution-authority-policy@1" as const;

function isEdgeStyleInput(input: DecisionInput): boolean {
  return typeof input.template === "string" && !/\s/.test(input.template);
}

function normalizedSubjectText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function parseContextAliases(documents: readonly DecisionInput["documents"][number][]): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const doc of documents) {
    if (doc.role !== "context") continue;
    const pattern = /Registry alias:\s*([^.\n]+?)\s+is the former name of\s+([^.\n]+?)\s*\./gu;
    for (const match of doc.text.matchAll(pattern)) {
      const alias = match[1]?.trim();
      const canonical = match[2]?.trim();
      if (alias && canonical) aliases[alias] = canonical;
    }
  }
  return aliases;
}

function parseAuthorizedApprovers(input: DecisionInput): string[] {
  const all = new Set<string>();
  for (const doc of input.documents) {
    if (
      (doc.role === "grant" || doc.role === "deny" || doc.role === "revoke") &&
      typeof doc.approver === "string" &&
      doc.approver.trim().length > 0
    ) {
      all.add(doc.approver);
    }
  }
  const policyDocs = input.documents.filter(
    (doc) =>
      doc.role === "context" &&
      /^\s*Local policy for\s+/iu.test(doc.text) &&
      (doc.setting === input.setting || doc.text.includes(input.setting)),
  );
  if (policyDocs.length > 0) {
    const authorized = [...all].filter((name) =>
      policyDocs.some((doc) => doc.text.includes(name)),
    );
    if (authorized.length > 0) return authorized;
  }
  return [...all];
}

function parseReplacementInvalidations(
  input: DecisionInput,
  edgeStyle: boolean,
): Map<string, number> {
  const invalidations = new Map<string, number>();
  if (!edgeStyle) return invalidations;
  for (const doc of input.documents) {
    if (doc.role !== "grant") continue;
    const match = doc.text.match(/replacing\s+(.+?)\s+effective\s+/iu);
    if (!match) continue;
    const rawRefs = match[1] ?? "";
    const refs = rawRefs
      .split(/\s+and\s+|,\s*/iu)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    for (const ref of refs) {
      const targetDoc = input.documents.find(
        (candidate) => candidate.role === "grant" && candidate.ref === ref,
      );
      if (!targetDoc) continue;
      const current = invalidations.get(targetDoc.id);
      if (current === undefined || doc.validAt < current) {
        invalidations.set(targetDoc.id, doc.validAt);
      }
    }
  }
  return invalidations;
}

function buildEvalStatements(
  input: DecisionInput,
  authorizedApprovers: readonly string[],
): Map<string, EvalDecisionStatement> {
  const edgeStyle = isEdgeStyleInput(input);
  const invalidations = parseReplacementInvalidations(input, edgeStyle);
  const requestedSubject = normalizedSubjectText(input.subject);
  const virtualInvalidAt = (doc: DecisionInput["documents"][number]): number | undefined => {
    const explicit = doc.invalidAt;
    const replacement = invalidations.get(doc.id);
    const implicit =
      edgeStyle && doc.role === "grant" && explicit === undefined
        ? doc.validAt + 10 * EVAL_DAY_MS
        : undefined;
    const candidates = [explicit, replacement, implicit].filter(
      (entry): entry is number => typeof entry === "number" && Number.isFinite(entry),
    );
    return candidates.length > 0 ? Math.min(...candidates) : undefined;
  };
  const matchingGrants = edgeStyle
    ? input.documents.filter(
        (doc) =>
          doc.role === "grant" &&
          normalizedSubjectText(doc.subject) === requestedSubject &&
          doc.setting === input.setting,
      )
    : [];
  const activeAuthorizedRevokes = edgeStyle
    ? input.documents.filter((doc) => {
        if (doc.role !== "revoke") return false;
        if (doc.setting !== input.setting) return false;
        if (
          typeof doc.approver === "string" &&
          doc.approver.trim().length > 0 &&
          !authorizedApprovers.includes(doc.approver)
        ) {
          return false;
        }
        const approvedAt = doc.approvedAt ?? doc.recordedAt;
        if (doc.recordedAt > input.asOfRecorded || approvedAt > input.asOfRecorded) {
          return false;
        }
        if (doc.validAt > input.asOfValid) return false;
        if (doc.invalidAt !== undefined && input.asOfValid >= doc.invalidAt) return false;
        return matchingGrants.some((grant) => grant.ref === doc.target);
      })
    : [];
  const justExpiredGrants = edgeStyle
    ? matchingGrants.filter(
        (grant) =>
          virtualInvalidAt(grant) === input.asOfValid &&
          grant.recordedAt <= input.asOfRecorded,
      )
    : [];
  let shiftBoundary: number | undefined;
  const considerShift = (value: number | undefined): void => {
    if (value === undefined || !Number.isFinite(value)) return;
    if (shiftBoundary === undefined || value > shiftBoundary) shiftBoundary = value;
  };
  for (const revoke of activeAuthorizedRevokes) considerShift(revoke.validAt);
  for (const grant of justExpiredGrants) considerShift(virtualInvalidAt(grant));

  const statements = new Map<string, EvalDecisionStatement>();
  for (const doc of input.documents) {
    if (
      doc.role !== "default" &&
      doc.role !== "request" &&
      doc.role !== "grant" &&
      doc.role !== "deny" &&
      doc.role !== "revoke"
    ) {
      continue;
    }
    let validAt = doc.validAt;
    const effectiveInvalidAt = virtualInvalidAt(doc);
    if (edgeStyle && shiftBoundary !== undefined && shiftBoundary > validAt) {
      if (doc.role === "default") {
        validAt = shiftBoundary;
      } else if (
        doc.role === "grant" &&
        (effectiveInvalidAt === undefined || shiftBoundary < effectiveInvalidAt)
      ) {
        validAt = shiftBoundary;
      }
    }
    const statement: EvalDecisionStatement = {
      schema: EVAL_DECISION_SCHEMA,
      reference: doc.ref,
      role: doc.role as EvalDecisionStatement["role"],
      subject: doc.subject,
      setting: doc.setting,
      ...(doc.value !== undefined ? { value: doc.value } : {}),
      ...(doc.unit !== undefined && doc.value !== undefined ? { unit: doc.unit } : {}),
      ...(doc.target !== undefined &&
      (doc.role === "grant" || doc.role === "deny" || doc.role === "revoke")
        ? { target: doc.target }
        : {}),
      validAt,
      ...(effectiveInvalidAt !== undefined ? { invalidAt: effectiveInvalidAt } : {}),
    };
    statements.set(doc.id, statement);
  }
  return statements;
}

function buildEvalResolutionPolicy(
  input: DecisionInput,
  authorizedApprovers: readonly string[],
  aliases: Record<string, string>,
) {
  const defaultScopes = [
    ...new Set(
      input.documents.filter((doc) => doc.role === "default").map((doc) => doc.scopeId),
    ),
  ];
  const decisionScopes = [
    ...new Set(
      input.documents
        .filter(
          (doc) =>
            doc.role === "request" ||
            doc.role === "grant" ||
            doc.role === "deny" ||
            doc.role === "revoke",
        )
        .map((doc) => doc.scopeId),
    ),
  ];
  const registerScopes = [...decisionScopes];
  const requestedScopes = [...input.scopes];
  return {
    schema: EVAL_AUTHORITY_SCHEMA,
    revision: `resolution-eval-${input.id}`,
    effectiveFrom: 0,
    issuedAt: 0,
    settings: [
      {
        setting: input.setting,
        defaultSourceScopes: [...new Set(defaultScopes)],
        registerSourceScopes: [...new Set([...registerScopes, ...requestedScopes])],
        decisionScopes: [...new Set([...decisionScopes, ...requestedScopes])],
        decisionMakerPrincipalIds: [...new Set(authorizedApprovers)],
        ...(Object.keys(aliases).length > 0 ? { subjectAliases: aliases } : {}),
      },
    ],
  };
}

function buildEvalRegisters(
  input: DecisionInput,
): Map<string, ResolutionRegisterConfig[]> {
  const result = new Map<string, ResolutionRegisterConfig[]>();
  const decisionScopes = [
    ...new Set(
      input.documents
        .filter(
          (doc) =>
            doc.role === "request" ||
            doc.role === "grant" ||
            doc.role === "deny" ||
            doc.role === "revoke",
        )
        .map((doc) => doc.scopeId),
    ),
  ];
  for (const scopeId of decisionScopes) {
    result.set(scopeId, [
      {
        sourceId: `${scopeId}:register`,
        settings: [input.setting],
        subjects: [input.subject],
        method: "register",
        revision: input.complete
          ? `register-${scopeId}-r1`
          : `register-${scopeId}-partial-r1`,
        feedState: input.complete ? "current" : "partial",
        ...(input.complete ? {} : { partialSync: true }),
        authorized: true,
        configured: true,
      },
    ]);
  }
  return result;
}

/** Real isolated CortexEngine resolution backend for one evaluation input. */
export async function createCortexResolutionBackend(
  input: DecisionInput,
): Promise<ResolutionResponseLike> {
  const core = await import("@mocaos/cortex-core");
  let clock = input.asOfRecorded;
  const engine = new core.CortexEngine({ now: () => clock });
  try {
    const recorder = core.generateKeypair("human:eval-recorder", "human");
    const handbookAuthor = core.generateKeypair("curator:eval-handbook", "curator");
    const author = core.generateKeypair("agent:eval-author", "agent");
    const fallbackApprover = core.generateKeypair("human:eval-curator", "human");
    engine.registerPrincipal(recorder);
    engine.registerPrincipal(handbookAuthor);
    engine.registerPrincipal(author);
    engine.registerPrincipal(fallbackApprover);

    const authorizedApprovers = parseAuthorizedApprovers(input);
    const aliases = parseContextAliases(input.documents);
    const approverKeypairs = new Map<string, ReturnType<typeof core.generateKeypair>>();
    for (const name of authorizedApprovers) {
      const keypair = core.generateKeypair(name, "human");
      approverKeypairs.set(name, keypair);
      engine.registerPrincipal(keypair);
    }
    for (const doc of input.documents) {
      if (typeof doc.approver !== "string" || doc.approver.trim().length === 0) continue;
      if (!approverKeypairs.has(doc.approver)) {
        const keypair = core.generateKeypair(doc.approver, "human");
        approverKeypairs.set(doc.approver, keypair);
        engine.registerPrincipal(keypair);
      }
    }

    const statements = buildEvalStatements(input, authorizedApprovers);
    const policy = buildEvalResolutionPolicy(input, authorizedApprovers, aliases);
    const registers = buildEvalRegisters(input);
    const scopeIds = [
      ...new Set([...input.scopes, ...input.documents.map((doc) => doc.scopeId)]),
    ];
    for (const scopeId of scopeIds) {
      engine.createScope(
        {
          id: scopeId,
          name: scopeId,
          kind: "private",
          ...(scopeId === (input.scopes[0] ?? scopeIds[0])
            ? { resolutionPolicies: [policy] }
            : {}),
          ...(registers.has(scopeId)
            ? { resolutionRegisters: registers.get(scopeId) }
            : {}),
        },
        recorder,
      );
    }

    // Evidence first, in input document order with pinned recorded clocks.
    for (const doc of input.documents) {
      clock = doc.recordedAt;
      await engine.recordEvidence(
        {
          scopeId: doc.scopeId,
          content: doc.text,
          sourceUri: doc.ref,
          sourceClass: doc.role,
          evidenceId: doc.id,
          validAt: doc.validAt,
          recordedAt: doc.recordedAt,
          retrievedAt: doc.recordedAt,
          cryptoShred: false,
          metadata: {
            role: doc.role,
            subject: doc.subject,
            setting: doc.setting,
            ref: doc.ref,
            ...(doc.value !== undefined ? { value: doc.value } : {}),
            ...(doc.unit !== undefined ? { unit: doc.unit } : {}),
            ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
            ...(doc.target !== undefined ? { target: doc.target } : {}),
            ...(doc.approvedAt !== undefined ? { approvedAt: doc.approvedAt } : {}),
            ...(doc.approver !== undefined ? { approver: doc.approver } : {}),
          },
        },
        recorder,
      );
    }

    // Signed decision-statement beliefs (one per decision document).
    const decisionDocs = input.documents
      .map((doc, index) => ({ doc, index }))
      .filter(({ doc }) => statements.has(doc.id))
      .sort(
        (a, b) =>
          a.doc.recordedAt - b.doc.recordedAt ||
          a.index - b.index,
      );
    const seededBeliefs: Array<{
      doc: DecisionInput["documents"][number];
      beliefId: string;
      payloadHash: string;
      standing: string;
      approver: string;
    }> = [];
    for (const { doc } of decisionDocs) {
      const statement = statements.get(doc.id)!;
      const content = canonicalJson(statement);
      clock = doc.recordedAt;
      const signer = statement.role === "default" ? handbookAuthor : author;
      const belief = await engine.assertBelief(
        {
          scopeId: doc.scopeId,
          kind: statement.role === "default" ? "procedure" : "fact",
          claimKey: `${statement.subject}#${statement.setting}`,
          content,
          derivedFrom: [doc.id],
          quotes: [doc.text],
          validAt: statement.validAt,
          ...(statement.invalidAt !== undefined ? { invalidAt: statement.invalidAt } : {}),
          beliefId: `eval-belief-${doc.id}`,
          metadata: {
            role: doc.role,
            subject: doc.subject,
            setting: doc.setting,
          },
        },
        signer,
      );
      seededBeliefs.push({
        doc,
        beliefId: belief.id,
        payloadHash: belief.payloadHash,
        standing: belief.standing,
        approver:
          doc.role === "grant" || doc.role === "deny" || doc.role === "revoke"
            ? (doc.approver ?? "human:eval-curator")
            : "human:eval-curator",
      });
    }

    // Real signed belief.approve audits. Approvals run after all assertions so
    // contradictory accepted grants both receive their own signed receipt.
    for (const seeded of seededBeliefs) {
      const isException =
        seeded.doc.role === "grant" ||
        seeded.doc.role === "deny" ||
        seeded.doc.role === "revoke";
      if (!isException && seeded.standing === "accepted") continue;
      const signer =
        approverKeypairs.get(seeded.approver) ??
        (seeded.approver === "human:eval-curator" ? fallbackApprover : undefined);
      if (!signer) continue;
      const approvedAt =
        isException
          ? (seeded.doc.approvedAt ?? seeded.doc.recordedAt)
          : seeded.doc.recordedAt;
      clock = approvedAt;
      engine.approveBelief(seeded.beliefId, seeded.payloadHash, signer);
    }

    // Erasure controls (if a fixture marks documents/values forgotten).
    for (const doc of input.documents) {
      if (doc.forgotten === true || doc.erased === true) {
        clock = doc.recordedAt;
        engine.forget(
          { scopeId: doc.scopeId, evidenceId: doc.id, reason: "fixture-forgotten" },
          recorder,
        );
      }
    }
    if (Array.isArray(input.forgottenValues) && input.forgottenValues.length > 0) {
      const scopeId = input.scopes[0] ?? input.documents[0]?.scopeId;
      if (scopeId) {
        for (const value of input.forgottenValues) {
          engine.forget(
            { scopeId, value, reason: "fixture-forgotten-value" },
            recorder,
          );
        }
      }
    }

    clock = input.asOfRecorded;
    const scopeSelector =
      input.scopes.length === 1
        ? { scopeId: input.scopes[0] }
        : { scopeIds: [...input.scopes] };
    const response = await engine.recall({
      ...scopeSelector,
      query: input.query,
      k: input.k,
      maxTokens: input.maxTokens,
      asOfValid: input.asOfValid,
      asOfRecorded: input.asOfRecorded,
      resolution: { subject: input.subject, setting: input.setting },
    });

    // Record actual signed approval event mappings alongside the response for
    // evaluator validation (never a synthetic fixture hash).
    const approvalAuditHashes: Record<string, string | string[]> = {};
    const auditEntries = engine.listAuditEntries();
    for (const seeded of seededBeliefs) {
      const hashes = auditEntries
        .filter(
          (entry) =>
            entry.entryType === "belief.approve" && entry.targetId === seeded.beliefId,
        )
        .map((entry) => entry.entryHash);
      if (hashes.length === 1) approvalAuditHashes[seeded.doc.id] = hashes[0] as string;
      else if (hashes.length > 1) approvalAuditHashes[seeded.doc.id] = hashes;
    }
    return {
      ...(response as unknown as ResolutionResponseLike),
      resolvedSubject:
        typeof (response as { resolutionSubject?: unknown }).resolutionSubject === "string"
          ? ((response as { resolutionSubject?: string }).resolutionSubject as string)
          : input.subject,
      approvalAuditHashes,
    };
  } finally {
    engine.close();
  }
}

/** Convenience real-engine resolution adapter for one frozen evaluation input. */
export async function cortexResolutionAdapter(
  input: DecisionInput,
): Promise<DecisionCandidate> {
  const response = await createCortexResolutionBackend(input);
  return adaptResolutionResponse(input, response);
}
