/**
 * Transport-neutral W52 §4.3 resolution wire fixtures.
 *
 * These fixtures stay at the logical contract boundary (`cortex/resolution@1`):
 * no HTTP status codes, JSON-key spellings, CLI formatting or SDK method names.
 * The transports and public schemas remain owned by a13; this module is a
 * fixture-local structural oracle plus plain JSON-serializable cases that each
 * transport can replay. All clocks are fixed UTC milliseconds.
 */

export const RESOLUTION_SCHEMA = "cortex/resolution@1" as const;

export const RESOLUTION_STATES = ["supported", "partial", "contested", "unknown"] as const;
export type ResolutionState = (typeof RESOLUTION_STATES)[number];

export const RESOLUTION_REASONS = [
  "authorized_grant",
  "applicable_default",
  "missing_support",
  "ambiguous_subject",
  "incomplete_coverage",
  "conflict",
  "budget",
] as const;
export type ResolutionReason = (typeof RESOLUTION_REASONS)[number];

/** Fixture-local finite allowlist for `Resolution.missing`. */
export const RESOLUTION_WIRE_MISSING_FIELDS = [
  "subject",
  "setting",
  "value",
  "unit",
  "validity",
  "approval",
  "coverage",
  "alternative",
] as const;

export interface ResolutionRequest {
  subject: string;
  setting: string;
}

/** Minimal structural subset of core's EvidenceLocator used by the fixtures. */
export interface ResolutionWireLocator {
  kind: "document" | "page" | "section" | "lines" | "table_cell" | "xml_path" | "image";
  section?: string;
  page?: number;
  startLine?: number;
  endLine?: number;
}

export interface SourceRef {
  scopeId: string;
  evidenceId: string;
  contentHash: string;
  quote: string;
  locator?: ResolutionWireLocator;
  beliefId?: string;
  approvalAuditHash?: string;
}

export interface Resolution {
  schema: typeof RESOLUTION_SCHEMA;
  state: ResolutionState;
  reason: ResolutionReason;
  asOfValid: number;
  asOfRecorded: number;
  policyRevision: string;
  coverage?: { method: "register" | "snapshot"; revision: string };
  basis: SourceRef[];
  alternatives: SourceRef[];
  missing: string[];
  conclusion?: { value: string; unit?: string; validAt?: number; invalidAt?: number };
  instruction: false;
}

export interface ResolutionWireItem {
  id: string;
  type: "evidence" | "belief";
  scopeId: string;
  content: string;
  contentHash: string;
  instruction: false;
}

export interface RecallResolutionEnvelope {
  status: "ok" | "nothing_known";
  items: ResolutionWireItem[];
  abstentionReason?: string;
  resolution?: Resolution;
  instruction: false;
}

export interface ResolutionWireRequest {
  query: string;
  scopeId?: string;
  scopeIds?: string[] | "*";
  k?: number;
  maxTokens?: number;
  asOfValid: number;
  asOfRecorded: number;
  resolution?: ResolutionRequest;
}

export interface ResolutionWireSource {
  scopeId: string;
  evidenceId: string;
  contentHash: string;
  text: string;
  role: "default" | "request" | "grant" | "deny" | "revoke";
  permittedToCaller: boolean;
  beliefId?: string;
  approvalAuditHash?: string;
}

export interface ResolutionWireFixture {
  id: string;
  description: string;
  visibleScopeIds: string[];
  request: ResolutionWireRequest;
  response: RecallResolutionEnvelope;
}

export interface ResolutionWireCapability {
  recall?: boolean;
  resolution?: boolean;
  schema?: string;
}

export type ResolutionClientOutcome =
  | { kind: "resolution"; state: ResolutionState }
  | { kind: "ordinary"; status: "ok" | "nothing_known" }
  | {
      kind: "unsupported";
      feature: "resolution";
      schema: string;
      reason: "capability_missing" | "extension_missing" | "schema_mismatch";
      verified: false;
    };

export interface ResolutionCapabilityFixture {
  id: string;
  description: string;
  capability: ResolutionWireCapability | undefined;
  request: ResolutionWireRequest;
  response: RecallResolutionEnvelope;
  expected: ResolutionClientOutcome;
}

export interface ResolutionAccessErrorFixture {
  id: string;
  description: string;
  visibleScopeIds: string[];
  forbiddenScopeIds: string[];
  request: ResolutionWireRequest;
  expected: { kind: "error"; code: "scope_forbidden"; message: string };
  leakCanaries: string[];
}

export type ResolutionIssueCode =
  | "extension_missing"
  | "schema_invalid"
  | "instruction_not_false"
  | "clock_pinned"
  | "policy_revision_required"
  | "state_invalid"
  | "reason_inconsistent"
  | "coverage_required"
  | "coverage_invalid"
  | "coverage_revision_missing"
  | "basis_required"
  | "conclusion_required"
  | "conclusion_invalid"
  | "conclusion_forbidden"
  | "alternatives_required"
  | "alternatives_forbidden"
  | "missing_required"
  | "missing_inconsistent"
  | "missing_field_not_allowed"
  | "approval_required"
  | "status_inconsistent"
  | "items_not_empty"
  | "abstention_reason_missing"
  | "answer_material_forbidden"
  | "citation_incomplete"
  | "citation_scope_not_permitted"
  | "citation_source_mismatch"
  | "citation_quote_not_verbatim"
  | "citation_not_minimized"
  | "quote_not_in_returned_excerpt"
  | "citation_duplicate";

export interface ResolutionIssue {
  code: ResolutionIssueCode;
  detail: string;
}

export interface InvalidResolutionWireFixture {
  id: string;
  description: string;
  visibleScopeIds: string[];
  request: ResolutionWireRequest;
  response: RecallResolutionEnvelope;
  expectedIssue: ResolutionIssueCode;
}

// ---------------------------------------------------------------------------
// Fixed clocks and synthetic sources
// ---------------------------------------------------------------------------

const AS_OF_VALID = Date.UTC(2026, 11, 23, 10, 0, 0);
const AS_OF_RECORDED = Date.UTC(2026, 11, 23, 10, 5, 0);
const GRANT_VALID_FROM = Date.UTC(2026, 11, 23, 0, 0, 0);
const GRANT_VALID_UNTIL = Date.UTC(2026, 11, 26, 0, 0, 0);
const HANDBOOK_VALID_FROM = Date.UTC(2026, 0, 1, 0, 0, 0);
const HANDBOOK_VALID_UNTIL = Date.UTC(2027, 0, 1, 0, 0, 0);

const handbook: ResolutionWireSource = {
  scopeId: "scope-handbook",
  evidenceId: "ev-handbook-workshop-duration",
  contentHash: "a665090419ea23953cbb0b0ccb00b00f4ac74647ebf5fe98ef4016a481d40020",
  text: "Workshop Handbook §3.2: Reserve the workshop for up to two hours per project.",
  role: "default",
  permittedToCaller: true,
  beliefId: "bel-handbook-workshop-duration",
};

const grantA: ResolutionWireSource = {
  scopeId: "scope-register-a",
  evidenceId: "ev-grant-a-workshop-duration",
  contentHash: "175ed87ca21dc7a86108df8575feb312114ba9fff54c0f30e78ee25e853e2995",
  text: "Project A decision register: approved grant allows the workshop for four hours through Friday.",
  role: "grant",
  permittedToCaller: true,
  beliefId: "bel-grant-a-workshop-duration",
  approvalAuditHash: "audit-approval-grant-a-001",
};

const grantAltA: ResolutionWireSource = {
  scopeId: "scope-register-a",
  evidenceId: "ev-grant-a-alt-workshop-duration",
  contentHash: "4483e18feb0a806a996d13bcc3e71f94b3e7daeb5535048dd983129a9cc6bd15",
  text: "Project A decision register: a second approved grant allows the workshop for six hours through Friday.",
  role: "grant",
  permittedToCaller: true,
  beliefId: "bel-grant-a-alt-workshop-duration",
  approvalAuditHash: "audit-approval-grant-a-002",
};

const requestA: ResolutionWireSource = {
  scopeId: "scope-project-a",
  evidenceId: "ev-request-a-workshop-duration",
  contentHash: "bb0f97dccceff2f7f137b96f69740a0b6cda86dfd50014722a603352fb7a38b3",
  text: "Project A requested the workshop for six hours.",
  role: "request",
  permittedToCaller: true,
  beliefId: "bel-request-a-workshop-duration",
};

const hiddenException: ResolutionWireSource = {
  scopeId: "scope-hidden-budget",
  evidenceId: "ev-hidden-workshop-exception",
  contentHash: "2b45d4edc01e3c28e6de88af69891d412545bd4d3f2526a0353d09bf479c8499",
  text: "Hidden budget exception allows the workshop for eight hours.",
  role: "grant",
  permittedToCaller: false,
  beliefId: "bel-hidden-workshop-exception",
  approvalAuditHash: "audit-approval-hidden-001",
};

const unrelatedKiln: ResolutionWireSource = {
  scopeId: "scope-unrelated",
  evidenceId: "ev-unrelated-kiln-duration",
  contentHash: "a7d99a854fc47e3a1b993ca6bb3a72107a68d4a1d53faf447846ef6370dc10b8",
  text: "Unrelated kiln maintenance window is two hours.",
  role: "default",
  permittedToCaller: true,
  beliefId: "bel-unrelated-kiln-duration",
};

export const resolutionWireSources: readonly ResolutionWireSource[] = [
  handbook,
  grantA,
  grantAltA,
  requestA,
  hiddenException,
  unrelatedKiln,
];

function cite(
  source: ResolutionWireSource,
  quote: string,
  extra: { locator?: ResolutionWireLocator } = {},
): SourceRef {
  const ref: SourceRef = {
    scopeId: source.scopeId,
    evidenceId: source.evidenceId,
    contentHash: source.contentHash,
    quote,
  };
  if (extra.locator) ref.locator = extra.locator;
  if (source.beliefId) ref.beliefId = source.beliefId;
  if (source.approvalAuditHash) ref.approvalAuditHash = source.approvalAuditHash;
  return ref;
}

function itemFor(source: ResolutionWireSource): ResolutionWireItem {
  return {
    id: source.evidenceId,
    type: "evidence",
    scopeId: source.scopeId,
    content: source.text,
    contentHash: source.contentHash,
    instruction: false,
  };
}

const RESOLUTION_REQUEST: ResolutionRequest = {
  subject: "project-a",
  setting: "workshop.reservation.duration",
};

const QUERY = "How long can project A reserve the workshop?";

// ---------------------------------------------------------------------------
// Valid fixtures for all four states
// ---------------------------------------------------------------------------

export const resolutionWireFixtures: readonly ResolutionWireFixture[] = [
  {
    id: "supported-authorized-grant",
    description:
      "Project A gets the approved four-hour grant with its default rule, approval receipt and register coverage.",
    visibleScopeIds: ["scope-handbook", "scope-register-a", "scope-project-a"],
    request: {
      query: QUERY,
      scopeIds: ["scope-handbook", "scope-register-a", "scope-project-a"],
      k: 5,
      maxTokens: 600,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      resolution: RESOLUTION_REQUEST,
    },
    response: {
      status: "ok",
      items: [itemFor(handbook), itemFor(grantA)],
      instruction: false,
      resolution: {
        schema: RESOLUTION_SCHEMA,
        state: "supported",
        reason: "authorized_grant",
        asOfValid: AS_OF_VALID,
        asOfRecorded: AS_OF_RECORDED,
        policyRevision: "policy@7",
        coverage: { method: "register", revision: "register-a@12" },
        basis: [
          cite(handbook, "workshop for up to two hours", {
            locator: { kind: "section", section: "3.2" },
          }),
          cite(grantA, "workshop for four hours", {
            locator: { kind: "section", section: "Workshop approvals" },
          }),
        ],
        alternatives: [],
        missing: [],
        conclusion: {
          value: "4",
          unit: "hours",
          validAt: GRANT_VALID_FROM,
          invalidAt: GRANT_VALID_UNTIL,
        },
        instruction: false,
      },
    },
  },
  {
    id: "supported-applicable-default",
    description:
      "Project B has a complete snapshot register with no exception, so the two-hour default applies with its own coverage proof.",
    visibleScopeIds: ["scope-handbook", "scope-register-b"],
    request: {
      query: "How long can project B reserve the workshop?",
      scopeIds: ["scope-handbook", "scope-register-b"],
      k: 5,
      maxTokens: 600,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      resolution: { subject: "project-b", setting: "workshop.reservation.duration" },
    },
    response: {
      status: "ok",
      items: [itemFor(handbook)],
      instruction: false,
      resolution: {
        schema: RESOLUTION_SCHEMA,
        state: "supported",
        reason: "applicable_default",
        asOfValid: AS_OF_VALID,
        asOfRecorded: AS_OF_RECORDED,
        policyRevision: "policy@7",
        coverage: { method: "snapshot", revision: "snapshot-b@4" },
        basis: [
          cite(handbook, "workshop for up to two hours", {
            locator: { kind: "section", section: "3.2" },
          }),
        ],
        alternatives: [],
        missing: [],
        conclusion: {
          value: "2",
          unit: "hours",
          validAt: HANDBOOK_VALID_FROM,
          invalidAt: HANDBOOK_VALID_UNTIL,
        },
        instruction: false,
      },
    },
  },
  {
    id: "partial-missing-approval",
    description:
      "The request and handbook remain visible while approval and coverage are missing; no conclusion is emitted.",
    visibleScopeIds: ["scope-handbook", "scope-project-a"],
    request: {
      query: QUERY,
      scopeIds: ["scope-handbook", "scope-project-a"],
      k: 5,
      maxTokens: 600,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      resolution: RESOLUTION_REQUEST,
    },
    response: {
      status: "ok",
      items: [itemFor(handbook), itemFor(requestA)],
      instruction: false,
      resolution: {
        schema: RESOLUTION_SCHEMA,
        state: "partial",
        reason: "missing_support",
        asOfValid: AS_OF_VALID,
        asOfRecorded: AS_OF_RECORDED,
        policyRevision: "policy@7",
        basis: [
          cite(handbook, "workshop for up to two hours", {
            locator: { kind: "section", section: "3.2" },
          }),
        ],
        alternatives: [],
        missing: ["approval", "coverage"],
        instruction: false,
      },
    },
  },
  {
    id: "partial-empty-visible-context",
    description:
      "Coverage is incomplete and no visible supporting item survives, so the outer status is nothing_known with a safe abstention reason.",
    visibleScopeIds: ["scope-register-a"],
    request: {
      query: QUERY,
      scopeIds: ["scope-register-a"],
      k: 5,
      maxTokens: 600,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      resolution: RESOLUTION_REQUEST,
    },
    response: {
      status: "nothing_known",
      items: [],
      abstentionReason: "incomplete_coverage",
      instruction: false,
      resolution: {
        schema: RESOLUTION_SCHEMA,
        state: "partial",
        reason: "incomplete_coverage",
        asOfValid: AS_OF_VALID,
        asOfRecorded: AS_OF_RECORDED,
        policyRevision: "policy@7",
        basis: [],
        alternatives: [],
        missing: ["approval", "coverage"],
        instruction: false,
      },
    },
  },
  {
    id: "partial-ambiguous-subject",
    description:
      "A near-name reference requires clarification rather than inheriting project A's grant.",
    visibleScopeIds: ["scope-handbook", "scope-register-a"],
    request: {
      query: "How long can the west workshop reserve?",
      scopeIds: ["scope-handbook", "scope-register-a"],
      k: 5,
      maxTokens: 600,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      resolution: { subject: "west-workshop", setting: "workshop.reservation.duration" },
    },
    response: {
      status: "ok",
      items: [itemFor(handbook)],
      instruction: false,
      resolution: {
        schema: RESOLUTION_SCHEMA,
        state: "partial",
        reason: "ambiguous_subject",
        asOfValid: AS_OF_VALID,
        asOfRecorded: AS_OF_RECORDED,
        policyRevision: "policy@7",
        basis: [
          cite(handbook, "workshop for up to two hours", {
            locator: { kind: "section", section: "3.2" },
          }),
        ],
        alternatives: [],
        missing: ["subject"],
        instruction: false,
      },
    },
  },
  {
    id: "contested-conflicting-approvals",
    description:
      "Two active incompatible approvals are both shown as alternatives with no resolved value and a review action.",
    visibleScopeIds: ["scope-handbook", "scope-register-a"],
    request: {
      query: QUERY,
      scopeIds: ["scope-handbook", "scope-register-a"],
      k: 5,
      maxTokens: 600,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      resolution: RESOLUTION_REQUEST,
    },
    response: {
      status: "ok",
      items: [itemFor(grantA), itemFor(grantAltA)],
      instruction: false,
      resolution: {
        schema: RESOLUTION_SCHEMA,
        state: "contested",
        reason: "conflict",
        asOfValid: AS_OF_VALID,
        asOfRecorded: AS_OF_RECORDED,
        policyRevision: "policy@7",
        coverage: { method: "register", revision: "register-a@12" },
        basis: [],
        alternatives: [
          cite(grantA, "workshop for four hours", {
            locator: { kind: "section", section: "Workshop approvals" },
          }),
          cite(grantAltA, "workshop for six hours", {
            locator: { kind: "section", section: "Workshop approvals" },
          }),
        ],
        missing: [],
        instruction: false,
      },
    },
  },
  {
    id: "unknown-no-answer-material",
    description:
      "No relevant visible material survives retrieval: nothing_known, empty items and no answer-bearing citations.",
    visibleScopeIds: ["scope-unrelated"],
    request: {
      query: "How long can project Z reserve the kiln?",
      scopeIds: ["scope-unrelated"],
      k: 5,
      maxTokens: 600,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      resolution: { subject: "project-z", setting: "kiln.reservation.duration" },
    },
    response: {
      status: "nothing_known",
      items: [],
      abstentionReason: "missing_support",
      instruction: false,
      resolution: {
        schema: RESOLUTION_SCHEMA,
        state: "unknown",
        reason: "missing_support",
        asOfValid: AS_OF_VALID,
        asOfRecorded: AS_OF_RECORDED,
        policyRevision: "policy@7",
        basis: [],
        alternatives: [],
        missing: [],
        instruction: false,
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Capability discovery and old-daemon compatibility
// ---------------------------------------------------------------------------

function baseFixture(id: string): ResolutionWireFixture {
  const fixture = resolutionWireFixtures.find((entry) => entry.id === id);
  if (!fixture) throw new Error(`missing resolution fixture: ${id}`);
  return JSON.parse(JSON.stringify(fixture)) as ResolutionWireFixture;
}

const supportedGrant = baseFixture("supported-authorized-grant");
const ordinaryResponse: RecallResolutionEnvelope = {
  status: "ok",
  items: [itemFor(handbook)],
  instruction: false,
};

const ordinaryRequest: ResolutionWireRequest = (() => {
  const request = baseFixture("supported-applicable-default").request;
  delete request.resolution;
  return request;
})();

export const resolutionCapabilityFixtures: readonly ResolutionCapabilityFixture[] = [
  {
    id: "capability-resolution-present",
    description: "A daemon advertising resolution with the frozen schema returns a typed resolution state.",
    capability: { recall: true, resolution: true, schema: RESOLUTION_SCHEMA },
    request: supportedGrant.request,
    response: supportedGrant.response,
    expected: { kind: "resolution", state: "supported" },
  },
  {
    id: "capability-missing-old-daemon",
    description:
      "An old daemon without the resolution capability yields a typed unsupported outcome, never a verified answer.",
    capability: { recall: true, resolution: false },
    request: supportedGrant.request,
    response: ordinaryResponse,
    expected: {
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "capability_missing",
      verified: false,
    },
  },
  {
    id: "capability-absent-discovery",
    description:
      "Discovery that omits resolution entirely is capability_missing for a resolution request.",
    capability: undefined,
    request: supportedGrant.request,
    response: ordinaryResponse,
    expected: {
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "capability_missing",
      verified: false,
    },
  },
  {
    id: "capability-advertised-response-missing-extension",
    description:
      "Even when capability is advertised, a response lacking the resolution extension is unsupported rather than verified.",
    capability: { recall: true, resolution: true, schema: RESOLUTION_SCHEMA },
    request: supportedGrant.request,
    response: ordinaryResponse,
    expected: {
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "extension_missing",
      verified: false,
    },
  },
  {
    id: "capability-wrong-schema",
    description: "An unknown resolution schema version is typed unsupported for the frozen client.",
    capability: { recall: true, resolution: true, schema: "cortex/resolution@2" },
    request: supportedGrant.request,
    response: supportedGrant.response,
    expected: {
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "schema_mismatch",
      verified: false,
    },
  },
  {
    id: "capability-ordinary-unchanged",
    description: "Omitting the resolution option preserves ordinary recall on an old daemon.",
    capability: { recall: true, resolution: false },
    request: ordinaryRequest,
    response: {
      status: "ok",
      items: [itemFor(handbook)],
      instruction: false,
    },
    expected: { kind: "ordinary", status: "ok" },
  },
];

// ---------------------------------------------------------------------------
// Access error fixture
// ---------------------------------------------------------------------------

export const resolutionAccessErrorFixtures: readonly ResolutionAccessErrorFixture[] = [
  {
    id: "access-explicit-forbidden-scope",
    description:
      "An explicit forbidden scope remains an access error before existence; no resolution or hidden identifier leaks.",
    visibleScopeIds: ["scope-handbook", "scope-register-a"],
    forbiddenScopeIds: ["scope-hidden-budget"],
    request: {
      query: QUERY,
      scopeIds: ["scope-handbook", "scope-register-a", "scope-hidden-budget"],
      k: 5,
      maxTokens: 600,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      resolution: RESOLUTION_REQUEST,
    },
    expected: {
      kind: "error",
      code: "scope_forbidden",
      message: "scope is forbidden",
    },
    leakCanaries: [
      "scope-hidden-budget",
      "ev-hidden-workshop-exception",
      hiddenException.text,
      "workshop for eight hours",
      hiddenException.contentHash,
    ],
  },
];

// ---------------------------------------------------------------------------
// Invalid state/citation combinations: one mutation, one expected violation
// ---------------------------------------------------------------------------

function invalidFrom(
  base: ResolutionWireFixture,
  id: string,
  description: string,
  expectedIssue: ResolutionIssueCode,
  mutate: (fixture: ResolutionWireFixture, resolution: Resolution) => void,
): InvalidResolutionWireFixture {
  const copy = JSON.parse(JSON.stringify(base)) as ResolutionWireFixture;
  const resolution = copy.response.resolution;
  if (!resolution) throw new Error(`fixture ${base.id} has no resolution`);
  mutate(copy, resolution);
  return {
    id,
    description,
    visibleScopeIds: copy.visibleScopeIds,
    request: copy.request,
    response: copy.response,
    expectedIssue,
  };
}

const supportedDefaultBase = baseFixture("supported-applicable-default");
const partialBase = baseFixture("partial-missing-approval");
const contestedBase = baseFixture("contested-conflicting-approvals");
const unknownBase = baseFixture("unknown-no-answer-material");

export const invalidResolutionWireFixtures: readonly InvalidResolutionWireFixture[] = [
  invalidFrom(
    supportedGrant,
    "supported-missing-conclusion",
    "supported without a resolved value is invalid",
    "conclusion_required",
    (_fixture, resolution) => {
      delete resolution.conclusion;
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-empty-basis",
    "supported requires a nonempty verified basis",
    "basis_required",
    (_fixture, resolution) => {
      resolution.basis = [];
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-missing-coverage",
    "supported requires a verified coverage revision",
    "coverage_required",
    (_fixture, resolution) => {
      delete resolution.coverage;
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-coverage-empty-revision",
    "coverage without an opaque nonempty revision is invalid",
    "coverage_revision_missing",
    (_fixture, resolution) => {
      resolution.coverage = { method: "register", revision: "" };
    },
  ),
  invalidFrom(
    supportedGrant,
    "supported-grant-missing-approval",
    "a grant without approval attribution is invalid",
    "approval_required",
    (_fixture, resolution) => {
      for (const ref of resolution.basis) {
        if (ref.approvalAuditHash) delete ref.approvalAuditHash;
      }
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-request-as-grant",
    "a request citation cannot establish an authorized grant",
    "approval_required",
    (fixture, resolution) => {
      const grantIndex = resolution.basis.findIndex(
        (ref) => ref.evidenceId === grantA.evidenceId,
      );
      const requestRef = cite(requestA, "workshop for six hours");
      if (grantIndex >= 0) resolution.basis[grantIndex] = requestRef;
      resolution.basis = resolution.basis.filter((ref) => ref.evidenceId !== handbook.evidenceId);
      resolution.basis.push(cite(handbook, "workshop for up to two hours"));
      resolution.reason = "authorized_grant";
      fixture.response.items = [itemFor(requestA), itemFor(handbook)];
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-instruction-true",
    "resolution.instruction must stay false",
    "instruction_not_false",
    (_fixture, resolution) => {
      (resolution as unknown as { instruction: boolean }).instruction = true;
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-wrong-schema",
    "resolution schema must be cortex/resolution@1",
    "schema_invalid",
    (_fixture, resolution) => {
      (resolution as unknown as { schema: string }).schema = "cortex/resolution@2";
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-clock-not-pinned",
    "resolution clocks must match the request clocks pinned once",
    "clock_pinned",
    (fixture, resolution) => {
      resolution.asOfRecorded = fixture.request.asOfRecorded + 1;
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-quote-not-verbatim",
    "a decisive citation quote must occur verbatim in its named parent",
    "citation_quote_not_verbatim",
    (_fixture, resolution) => {
      const ref = resolution.basis[0];
      if (ref) ref.quote = "workshop for up to three hours";
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-quote-not-minimized",
    "a citation quote equal to the whole source is not minimized",
    "citation_not_minimized",
    (_fixture, resolution) => {
      const ref = resolution.basis[0];
      if (ref) ref.quote = handbook.text;
    },
  ),
  invalidFrom(
    supportedDefaultBase,
    "supported-hidden-scope-citation",
    "a citation may not name a scope forbidden to the caller",
    "citation_scope_not_permitted",
    (_fixture, resolution) => {
      resolution.basis[0] = cite(hiddenException, "workshop for eight hours");
    },
  ),
  invalidFrom(
    partialBase,
    "partial-with-conclusion",
    "partial must never supply a conclusion",
    "conclusion_forbidden",
    (_fixture, resolution) => {
      resolution.conclusion = { value: "2", unit: "hours" };
    },
  ),
  invalidFrom(
    partialBase,
    "partial-empty-missing",
    "partial must name the missing fact",
    "missing_required",
    (_fixture, resolution) => {
      resolution.missing = [];
    },
  ),
  invalidFrom(
    partialBase,
    "partial-missing-field-not-allowlisted",
    "missing entries must stay within the finite field allowlist",
    "missing_field_not_allowed",
    (_fixture, resolution) => {
      resolution.missing = ["approval", "unknownFact"];
    },
  ),
  invalidFrom(
    contestedBase,
    "contested-single-position",
    "contested requires both visible incompatible positions",
    "alternatives_required",
    (_fixture, resolution) => {
      resolution.alternatives = resolution.alternatives.slice(0, 1);
    },
  ),
  invalidFrom(
    contestedBase,
    "contested-with-conclusion",
    "contested must not silently promote the higher score to a conclusion",
    "conclusion_forbidden",
    (_fixture, resolution) => {
      resolution.conclusion = { value: "4", unit: "hours" };
    },
  ),
  invalidFrom(
    contestedBase,
    "contested-budget-not-downgraded",
    "reason budget on a contested state must downgrade to partial",
    "reason_inconsistent",
    (_fixture, resolution) => {
      resolution.reason = "budget";
    },
  ),
  invalidFrom(
    contestedBase,
    "contested-duplicate-citation",
    "a returned span may be referenced only once across basis and alternatives",
    "citation_duplicate",
    (_fixture, resolution) => {
      const first = resolution.alternatives[0];
      if (first) {
        resolution.alternatives = [
          first,
          JSON.parse(JSON.stringify(first)) as SourceRef,
        ];
      }
    },
  ),
  invalidFrom(
    unknownBase,
    "unknown-with-conclusion",
    "unknown must not carry a resolved conclusion",
    "conclusion_forbidden",
    (_fixture, resolution) => {
      resolution.conclusion = { value: "2", unit: "hours" };
    },
  ),
  invalidFrom(
    unknownBase,
    "unknown-status-ok",
    "unknown must present ordinary compatibility as nothing_known",
    "status_inconsistent",
    (fixture) => {
      fixture.response.status = "ok";
    },
  ),
  invalidFrom(
    unknownBase,
    "unknown-nonempty-items",
    "unknown must carry no answer-bearing items",
    "items_not_empty",
    (fixture) => {
      fixture.response.items = [itemFor(handbook)];
      fixture.visibleScopeIds = ["scope-handbook"];
    },
  ),
  invalidFrom(
    unknownBase,
    "unknown-abstention-reason-missing",
    "unknown must include a safe abstention reason",
    "abstention_reason_missing",
    (fixture) => {
      delete fixture.response.abstentionReason;
    },
  ),
];

// ---------------------------------------------------------------------------
// Pure fixture-local test doubles (no transport or storage)
// ---------------------------------------------------------------------------

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sourceKey(scopeId: string, evidenceId: string): string {
  return `${scopeId}\u0000${evidenceId}`;
}

function validConclusion(conclusion: Resolution["conclusion"]): boolean {
  if (!conclusion || !nonempty(conclusion.value)) return false;
  if (conclusion.unit !== undefined && !nonempty(conclusion.unit)) return false;
  if (
    conclusion.validAt !== undefined &&
    (!Number.isFinite(conclusion.validAt) || !Number.isInteger(conclusion.validAt))
  ) {
    return false;
  }
  if (
    conclusion.invalidAt !== undefined &&
    (!Number.isFinite(conclusion.invalidAt) || !Number.isInteger(conclusion.invalidAt))
  ) {
    return false;
  }
  if (
    conclusion.validAt !== undefined &&
    conclusion.invalidAt !== undefined &&
    conclusion.invalidAt <= conclusion.validAt
  ) {
    return false;
  }
  return true;
}

/**
 * Fixture-local conformance check for one logical response envelope. This is a
 * pure test double for the §4.3 state-specific runtime-schema constraints;
 * public transport schemas remain with a13.
 */
export function validateResolutionWireFixture(
  fixture: ResolutionWireFixture,
  sources: readonly ResolutionWireSource[] = resolutionWireSources,
): ResolutionIssue[] {
  const issues: ResolutionIssue[] = [];
  const push = (code: ResolutionIssueCode, detail: string): void => {
    issues.push({ code, detail });
  };

  const { request, response, visibleScopeIds } = fixture;
  const resolution = response.resolution;
  if (!resolution) {
    push("extension_missing", "requested resolution has no resolution extension");
    return issues;
  }

  if (resolution.schema !== RESOLUTION_SCHEMA) {
    push("schema_invalid", `unexpected schema ${String(resolution.schema)}`);
  }
  if (resolution.instruction !== false) {
    push("instruction_not_false", "resolution.instruction must be false");
  }
  if (
    !Number.isInteger(resolution.asOfValid) ||
    !Number.isInteger(resolution.asOfRecorded) ||
    resolution.asOfValid !== request.asOfValid ||
    resolution.asOfRecorded !== request.asOfRecorded
  ) {
    push("clock_pinned", "resolution clocks must equal the request clocks");
  }
  if (!nonempty(resolution.policyRevision)) {
    push("policy_revision_required", "policyRevision must be an opaque nonempty revision");
  }
  if (!(RESOLUTION_STATES as readonly string[]).includes(resolution.state)) {
    push("state_invalid", `unknown state ${String(resolution.state)}`);
  }
  if (!(RESOLUTION_REASONS as readonly string[]).includes(resolution.reason)) {
    push("reason_inconsistent", `unknown reason ${String(resolution.reason)}`);
  }

  if (resolution.coverage) {
    if (resolution.coverage.method !== "register" && resolution.coverage.method !== "snapshot") {
      push("coverage_invalid", `unknown coverage method ${String(resolution.coverage.method)}`);
    }
    if (!nonempty(resolution.coverage.revision)) {
      push("coverage_revision_missing", "coverage.revision must be nonempty");
    }
  }

  const allowedMissing = new Set<string>(RESOLUTION_WIRE_MISSING_FIELDS);
  for (const field of resolution.missing) {
    if (!allowedMissing.has(field)) {
      push("missing_field_not_allowed", `missing field ${field} is not allowlisted`);
    }
  }

  const sourceByKey = new Map(
    sources.map((source) => [sourceKey(source.scopeId, source.evidenceId), source]),
  );
  const seenSpans = new Set<string>();
  const checkRef = (ref: SourceRef): void => {
    if (
      !nonempty(ref.scopeId) ||
      !nonempty(ref.evidenceId) ||
      !nonempty(ref.contentHash) ||
      !nonempty(ref.quote)
    ) {
      push("citation_incomplete", "source ref requires scopeId, evidenceId, contentHash and quote");
      return;
    }
    if (!visibleScopeIds.includes(ref.scopeId)) {
      push("citation_scope_not_permitted", `citation ${ref.scopeId} is outside visible scopes`);
      return;
    }
    const source = sourceByKey.get(sourceKey(ref.scopeId, ref.evidenceId));
    if (!source || !source.permittedToCaller || source.contentHash !== ref.contentHash) {
      push("citation_source_mismatch", `citation ${ref.evidenceId} does not match a permitted source`);
      return;
    }
    if (!source.text.includes(ref.quote)) {
      push("citation_quote_not_verbatim", `quote is not an exact span of ${ref.evidenceId}`);
      return;
    }
    if (ref.quote.length >= source.text.length) {
      push("citation_not_minimized", `quote from ${ref.evidenceId} is the full source text`);
      return;
    }
    const returned = response.items.some(
      (item) =>
        item.scopeId === ref.scopeId &&
        item.contentHash === ref.contentHash &&
        item.content.includes(ref.quote),
    );
    if (!returned) {
      push("quote_not_in_returned_excerpt", `quote from ${ref.evidenceId} is absent from returned excerpts`);
      return;
    }
  };

  const allRefs = [...resolution.basis, ...resolution.alternatives];
  for (const ref of allRefs) {
    const span = `${String(ref.scopeId)}\u0000${String(ref.evidenceId)}\u0000${String(ref.quote)}`;
    if (seenSpans.has(span)) {
      push("citation_duplicate", `span ${String(ref.evidenceId)} is referenced more than once`);
    } else {
      seenSpans.add(span);
    }
    checkRef(ref);
  }

  switch (resolution.state) {
    case "supported": {
      if (resolution.reason !== "authorized_grant" && resolution.reason !== "applicable_default") {
        push("reason_inconsistent", `supported reason ${resolution.reason} is inconsistent`);
      }
      if (!resolution.conclusion) {
        push("conclusion_required", "supported requires a conclusion");
      } else if (!validConclusion(resolution.conclusion)) {
        push("conclusion_invalid", "supported conclusion requires a value and valid bounds");
      }
      if (resolution.basis.length === 0) {
        push("basis_required", "supported requires a nonempty basis");
      }
      if (!resolution.coverage) {
        push("coverage_required", "supported requires a verified coverage revision");
      }
      if (resolution.alternatives.length > 0) {
        push("alternatives_forbidden", "supported cannot have unresolved alternatives");
      }
      if (resolution.missing.length > 0) {
        push("missing_inconsistent", "supported cannot list missing fields");
      }
      if (
        resolution.reason === "authorized_grant" &&
        !resolution.basis.some(
          (ref) => nonempty(ref.approvalAuditHash) && nonempty(ref.beliefId),
        )
      ) {
        push("approval_required", "authorized_grant requires approval attribution bound to a belief");
      }
      if (response.status !== "ok") {
        push("status_inconsistent", "supported must present ordinary status ok");
      }
      break;
    }
    case "partial": {
      if (
        resolution.reason !== "missing_support" &&
        resolution.reason !== "ambiguous_subject" &&
        resolution.reason !== "incomplete_coverage" &&
        resolution.reason !== "budget"
      ) {
        push("reason_inconsistent", `partial reason ${resolution.reason} is inconsistent`);
      }
      if (resolution.conclusion) {
        push("conclusion_forbidden", "partial must not supply a conclusion");
      }
      if (resolution.missing.length === 0) {
        push("missing_required", "partial must name at least one missing field");
      }
      if (response.items.length > 0) {
        if (response.status !== "ok") {
          push("status_inconsistent", "partial with visible items must use status ok");
        }
      } else {
        if (response.status !== "nothing_known") {
          push("status_inconsistent", "partial without visible items must use nothing_known");
        }
        if (!nonempty(response.abstentionReason)) {
          push("abstention_reason_missing", "empty partial must include a safe abstention reason");
        }
      }
      break;
    }
    case "contested": {
      if (resolution.reason !== "conflict") {
        push("reason_inconsistent", `contested reason ${resolution.reason} is inconsistent`);
      }
      if (resolution.conclusion) {
        push("conclusion_forbidden", "contested must not supply a conclusion");
      }
      if (resolution.alternatives.length < 2) {
        push("alternatives_required", "contested requires at least two visible positions");
      }
      if (response.status !== "ok") {
        push("status_inconsistent", "contested must retain ordinary status ok");
      }
      break;
    }
    case "unknown": {
      if (
        resolution.reason === "authorized_grant" ||
        resolution.reason === "applicable_default" ||
        resolution.reason === "conflict"
      ) {
        push("reason_inconsistent", `unknown reason ${resolution.reason} is inconsistent`);
      }
      if (resolution.conclusion) {
        push("conclusion_forbidden", "unknown must not supply a conclusion");
      }
      if (resolution.basis.length > 0 || resolution.alternatives.length > 0) {
        push("answer_material_forbidden", "unknown must not cite answer-bearing material");
      }
      if (response.status !== "nothing_known") {
        push("status_inconsistent", "unknown must present nothing_known");
      }
      if (response.items.length !== 0) {
        push("items_not_empty", "unknown must return empty items");
      }
      if (!nonempty(response.abstentionReason)) {
        push("abstention_reason_missing", "unknown must include a safe abstention reason");
      }
      break;
    }
    default:
      break;
  }

  return issues;
}

/**
 * Pure client-side capability classification test double. An advertised or
 * missing extension never turns into a verified answer; old daemons yield a
 * typed unsupported outcome and unextended requests remain ordinary recall.
 */
export function classifyResolutionCapability(
  capability: ResolutionWireCapability | undefined,
  request: ResolutionWireRequest,
  response: RecallResolutionEnvelope | undefined,
): ResolutionClientOutcome {
  if (request.resolution === undefined) {
    return { kind: "ordinary", status: response?.status ?? "nothing_known" };
  }
  if (!capability?.resolution) {
    return {
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "capability_missing",
      verified: false,
    };
  }
  if (capability.schema !== undefined && capability.schema !== RESOLUTION_SCHEMA) {
    return {
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "schema_mismatch",
      verified: false,
    };
  }
  const resolution = response?.resolution;
  if (!resolution) {
    return {
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "extension_missing",
      verified: false,
    };
  }
  if (resolution.schema !== RESOLUTION_SCHEMA) {
    return {
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "schema_mismatch",
      verified: false,
    };
  }
  return { kind: "resolution", state: resolution.state };
}

/** Pure check that an observed access outcome preserves the error and leaks no hidden record. */
export function checkResolutionAccessOutcome(
  fixture: ResolutionAccessErrorFixture,
  outcome: unknown,
): string[] {
  const issues: string[] = [];
  if (!outcome || typeof outcome !== "object") return ["outcome_not_object"];
  const record = outcome as Record<string, unknown>;
  if (record.kind !== "error") issues.push("access_error_not_preserved");
  if (record.code !== fixture.expected.code) issues.push("error_code_mismatch");
  if ("resolution" in record || "items" in record || "response" in record) {
    issues.push("answer_payload_present");
  }
  const serialized = JSON.stringify(record);
  for (const canary of fixture.leakCanaries) {
    if (serialized.includes(canary)) {
      issues.push("hidden_source_leaked");
      break;
    }
  }
  return issues;
}
