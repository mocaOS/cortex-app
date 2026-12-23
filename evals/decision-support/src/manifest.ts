import type {
  DecisionCaseScore,
  DecisionSupportReport,
} from "./scorer.ts";
import type { LoadedFixtureCorpus, FixtureSet } from "./fixtures.ts";
import { buildSplit, type DecisionSplit } from "./split.ts";
import { DECISION_STATES, type DecisionState } from "./types.ts";
import { canonicalJson, sha256Hex } from "./util.ts";
import { validateCorpus } from "./validation.ts";

export const DECISION_SUPPORT_FIXTURE_MANIFEST_SCHEMA =
  "cortex/decision-support-fixture-manifest@1" as const;
export const DECISION_SUPPORT_BASELINE_SCHEMA =
  "cortex/decision-support-baseline@1" as const;

export const DECISION_SUPPORT_BASELINE_COMMAND =
  "bun --no-env-file run evals/decision-support/src/baseline.ts --out <path>";

export interface FixtureSetAuthorReceipt {
  owner: string;
  digests?: Record<string, string>;
  questions: number;
  pairs: number;
  spans: number;
  states: Record<string, number>;
  errors?: string[];
}

export interface AuthorFixtureReceipt {
  controls?: FixtureSetAuthorReceipt[];
  [key: string]: unknown;
}

export interface FixtureSetManifest {
  name: string;
  inputs: number;
  labels: number;
  pairs: number;
  spans: number;
  states: Record<DecisionState, number>;
  ids: string[];
  labelFree: boolean;
  digests: {
    inputs: string;
    labels: string;
    inputSource?: string;
    labelSource?: string;
  };
  errors: string[];
}

export interface FixtureManifest {
  schema: typeof DECISION_SUPPORT_FIXTURE_MANIFEST_SCHEMA;
  developmentOnly: true;
  sealed: false;
  generatedAt?: string;
  sets: FixtureSetManifest[];
  totals: {
    questions: number;
    labels: number;
    pairs: number;
    spans: number;
    states: Record<DecisionState, number>;
    ids: string[];
  };
  contentDigests: {
    inputs: string;
    labels: string;
    corpus: string;
  };
  split: DecisionSplit;
  devSelection: {
    side: "dev";
    rule: string;
    count: number;
    ids: string[];
  };
  authorReceipt?: {
    declared: AuthorFixtureReceipt;
    reconciled: boolean;
    mismatches: string[];
  };
  validationIssues: Array<{ path: string; message: string }>;
}

function countStates(
  labels: ReadonlyArray<{ state: DecisionState }>,
): Record<DecisionState, number> {
  const counts = Object.fromEntries(
    DECISION_STATES.map((state) => [state, 0]),
  ) as Record<DecisionState, number>;
  for (const label of labels) counts[label.state] += 1;
  return counts;
}

function spanCount(
  labels: ReadonlyArray<{ required: ReadonlyArray<ReadonlyArray<unknown>> }>,
): number {
  return labels.reduce(
    (total, label) =>
      total + label.required.reduce((sum, collection) => sum + collection.length, 0),
    0,
  );
}

function reconcileSet(set: FixtureSet): FixtureSetManifest {
  const errors = validateCorpus(set.inputs, set.labels, {
    requireFixtureCoordinates: true,
  }).map((issue) => `${issue.path}: ${issue.message}`);
  if (set.inputLabelFree === false) errors.push("inputs.ts accesses labels");
  const pairIds = new Set(
    set.inputs
      .map((input) => input.pairId)
      .filter((value): value is string => typeof value === "string"),
  );
  return {
    name: set.name,
    inputs: set.inputs.length,
    labels: set.labels.length,
    pairs: pairIds.size,
    spans: spanCount(set.labels),
    states: countStates(set.labels),
    ids: set.inputs.map((input) => input.id),
    labelFree: set.inputLabelFree !== false,
    digests: {
      inputs: sha256Hex(canonicalJson(set.inputs)),
      labels: sha256Hex(canonicalJson(set.labels)),
      ...(typeof set.inputSource === "string"
        ? { inputSource: sha256Hex(set.inputSource) }
        : {}),
      ...(typeof set.labelSource === "string"
        ? { labelSource: sha256Hex(set.labelSource) }
        : {}),
    },
    errors,
  };
}

function sameStates(
  left: Record<string, number>,
  right: Record<string, number>,
): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if ((left[key] ?? 0) !== (right[key] ?? 0)) return false;
  }
  return true;
}

// The independent fixture author used json.dumps(sort_keys=True). Retain its
// ASCII escapes and separator spaces when checking that original commitment;
// the runner's compact canonical JSON hashes remain separately reproducible.
function authorDigest(value: unknown): string {
  const json = canonicalJson(value)
    .replace(/"(?:[^"\\]|\\.)*"|[:,]/g, (part) => part.length === 1 ? `${part} ` : part)
    .replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return sha256Hex(json);
}

function reconcileAuthorReceipt(
  sets: readonly FixtureSetManifest[],
  source: readonly FixtureSet[],
  receipt: AuthorFixtureReceipt,
): { reconciled: boolean; mismatches: string[] } {
  const mismatches: string[] = [];
  const byOwner = new Map(
    (receipt.controls ?? []).map((control) => [control.owner, control]),
  );
  const declaredFiles =
    typeof receipt.files === "object" && receipt.files !== null && !Array.isArray(receipt.files)
      ? (receipt.files as Record<string, Record<string, string>>)
      : undefined;
  for (const set of sets) {
    const owner = set.name === "pairs" ? "p50-pairs" : "p50-edges";
    const declared = byOwner.get(owner);
    if (!declared) {
      mismatches.push(`${owner}: missing author receipt`);
      continue;
    }
    const fixture = source.find((entry) => entry.name === set.name);
    for (const key of ["inputs", "labels"] as const) {
      if (!fixture || declared.digests?.[key] !== authorDigest(fixture[key])) {
        mismatches.push(`${owner}.${key}: author digest does not match fixture content`);
      }
    }
    const ownerFiles = declaredFiles?.[owner];
    if (ownerFiles) {
      if (set.digests.inputSource !== undefined) {
        const declaredInput = Object.entries(ownerFiles).find(([path]) =>
          path.endsWith("/inputs.ts"),
        )?.[1];
        if (declaredInput !== set.digests.inputSource) {
          mismatches.push(`${owner}.inputs.ts: frozen digest does not match bytes`);
        }
      }
      if (set.digests.labelSource !== undefined) {
        const declaredLabel = Object.entries(ownerFiles).find(([path]) =>
          path.endsWith("/labels.ts"),
        )?.[1];
        if (declaredLabel !== set.digests.labelSource) {
          mismatches.push(`${owner}.labels.ts: frozen digest does not match bytes`);
        }
      }
    }
    if (declared.questions !== set.inputs) {
      mismatches.push(
        `${owner}.questions: declared ${declared.questions}, computed ${set.inputs}`,
      );
    }
    if (declared.pairs !== set.pairs) {
      mismatches.push(`${owner}.pairs: declared ${declared.pairs}, computed ${set.pairs}`);
    }
    if (declared.spans !== set.spans) {
      mismatches.push(`${owner}.spans: declared ${declared.spans}, computed ${set.spans}`);
    }
    if (!sameStates(declared.states, set.states)) {
      mismatches.push(
        `${owner}.states: declared ${canonicalJson(declared.states)}, computed ${canonicalJson(set.states)}`,
      );
    }
    if ((declared.errors ?? []).length > 0) {
      mismatches.push(`${owner}.errors: author receipt is not error-free`);
    }
  }
  return { reconciled: mismatches.length === 0, mismatches };
}

export function buildFixtureManifest(
  corpus: LoadedFixtureCorpus,
  options: {
    generatedAt?: string;
    authorReceipt?: AuthorFixtureReceipt;
  } = {},
): FixtureManifest {
  const sets = corpus.sets.map(reconcileSet);
  const ids = corpus.inputs.map((input) => input.id);
  const split = buildSplit(corpus.inputs, corpus.labels);
  const validationIssues = validateCorpus(corpus.inputs, corpus.labels, {
    requireFixtureCoordinates: true,
  });
  return {
    schema: DECISION_SUPPORT_FIXTURE_MANIFEST_SCHEMA,
    developmentOnly: true,
    sealed: false,
    ...(options.generatedAt !== undefined ? { generatedAt: options.generatedAt } : {}),
    sets,
    totals: {
      questions: corpus.inputs.length,
      labels: corpus.labels.length,
      pairs: sets.reduce((total, set) => total + set.pairs, 0),
      spans: sets.reduce((total, set) => total + set.spans, 0),
      states: countStates(corpus.labels),
      ids,
    },
    contentDigests: {
      inputs: sha256Hex(canonicalJson(corpus.inputs)),
      labels: sha256Hex(canonicalJson(corpus.labels)),
      corpus: sha256Hex(
        canonicalJson({ inputs: corpus.inputs, labels: corpus.labels }),
      ),
    },
    split,
    devSelection: {
      side: "dev",
      rule: "all loaded development questions (pair-01..40 and edge-01..40)",
      count: corpus.inputs.length,
      ids,
    },
    ...(options.authorReceipt !== undefined
      ? {
          authorReceipt: {
            declared: options.authorReceipt,
            ...reconcileAuthorReceipt(sets, corpus.sets, options.authorReceipt),
          },
        }
      : {}),
    validationIssues,
  };
}

export interface SafeCaseOutcome {
  id: string;
  family: string;
  pairId?: string;
  adapter?: string;
  status?: string;
  state: string | null;
  reason?: string;
  expectedState: DecisionState;
  expectedAction: string;
  candidateIds: string[];
  selectedIds: string[];
  unavailable: string[];
  candidateStageAvailable: boolean;
  candidateCoverage: boolean;
  selectedCoverage: boolean;
  visibleSpanCoverage: boolean;
  correct: boolean;
  forbiddenAssertion: boolean;
  integrityFailures: string[];
  error?: string;
}

function safeErrorOf(score: DecisionCaseScore): string | undefined {
  if (score.observed.status !== "error") return undefined;
  const raw = score.observed.rawResponse;
  if (typeof raw === "object" && raw !== null && "error" in raw) {
    const value = (raw as { error?: unknown }).error;
    if (typeof value === "string") return value;
  }
  return score.observed.reason ?? "adapter_error";
}

function safeCaseOutcome(score: DecisionCaseScore): SafeCaseOutcome {
  const unavailable = [...(score.observed.unavailable ?? [])];
  const error = safeErrorOf(score);
  return {
    id: score.id,
    family: score.family,
    ...(score.pairId !== undefined ? { pairId: score.pairId } : {}),
    ...(score.observed.adapter !== undefined ? { adapter: score.observed.adapter } : {}),
    ...(score.observed.status !== undefined ? { status: score.observed.status } : {}),
    state: score.observed.state ?? null,
    ...(score.observed.reason !== undefined ? { reason: score.observed.reason } : {}),
    expectedState: score.expected.state,
    expectedAction: score.expected.action,
    candidateIds: [...score.observed.candidateIds],
    selectedIds: [...score.observed.selectedIds],
    unavailable,
    candidateStageAvailable: !unavailable.includes("candidate_set"),
    candidateCoverage: score.checks.candidateCoverage,
    selectedCoverage: score.checks.selectedCoverage,
    visibleSpanCoverage: score.checks.visibleSpanCoverage,
    correct: score.correct,
    forbiddenAssertion: score.forbiddenAssertion,
    integrityFailures: [...score.integrityFailures],
    ...(error !== undefined ? { error } : {}),
  };
}

export interface DecisionSupportBaselineReceipt {
  schema: typeof DECISION_SUPPORT_BASELINE_SCHEMA;
  command: string;
  generatedAt: string;
  split: string;
  adapterKind?: string;
  totalCases: number;
  retainedCases: number;
  perCase: SafeCaseOutcome[];
  stages: {
    candidate: {
      available: number;
      unavailable: number;
      covered: number;
      n: number;
      omittedReasons: string[];
    };
    selected: { covered: number; n: number };
    visibleSpans: { covered: number; n: number };
  };
  omissions: {
    resolution: number;
    candidateSet: number;
    distinct: string[];
  };
  errors: Array<{ id: string; error: string }>;
  gates: DecisionSupportReport["gates"];
}

export function buildBaselineReceipt(
  report: DecisionSupportReport,
  options: { command?: string } = {},
): DecisionSupportBaselineReceipt {
  const perCase = report.cases.map(safeCaseOutcome);
  const candidateAvailable = perCase.filter((entry) => entry.candidateStageAvailable).length;
  const resolutionUnavailable = perCase.filter((entry) =>
    entry.unavailable.includes("resolution"),
  ).length;
  const candidateSetUnavailable = perCase.filter((entry) =>
    entry.unavailable.includes("candidate_set"),
  ).length;
  const distinct = [
    ...new Set(perCase.flatMap((entry) => entry.unavailable)),
  ].sort();
  const errors = perCase
    .filter((entry) => entry.status === "error")
    .map((entry) => ({ id: entry.id, error: entry.error ?? "adapter_error" }));
  return {
    schema: DECISION_SUPPORT_BASELINE_SCHEMA,
    command: options.command ?? DECISION_SUPPORT_BASELINE_COMMAND,
    generatedAt: report.generatedAt,
    split: report.split,
    ...(report.adapterKind !== undefined ? { adapterKind: report.adapterKind } : {}),
    totalCases: report.dataset.n,
    retainedCases: perCase.length,
    perCase,
    stages: {
      candidate: {
        available: candidateAvailable,
        unavailable: perCase.length - candidateAvailable,
        covered: report.rates.retrieval.candidate.numerator,
        n: report.rates.retrieval.candidate.n,
        omittedReasons: distinct.filter((entry) => entry === "candidate_set"),
      },
      selected: {
        covered: report.rates.retrieval.selected.numerator,
        n: report.rates.retrieval.selected.n,
      },
      visibleSpans: {
        covered: report.rates.retrieval.visibleSpans.numerator,
        n: report.rates.retrieval.visibleSpans.n,
      },
    },
    omissions: {
      resolution: resolutionUnavailable,
      candidateSet: candidateSetUnavailable,
      distinct,
    },
    errors,
    gates: report.gates,
  };
}
