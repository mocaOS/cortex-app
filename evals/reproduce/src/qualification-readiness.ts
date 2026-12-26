/**
 * Spec 24 §2 scorecard readiness matrix (offline, deterministic).
 *
 * Enumerates every row in `SPEC24_ROW_IDS` and marks it either
 * `available_local` (local zero-key evidence or bundled inputs exist on this
 * machine) or `unmeasured_missing_prerequisite` (a named prerequisite has not
 * been supplied yet). Missing live model roles, full NFCorpus / LongMemEval-S
 * datasets, human participant / assistive-technology studies and outside
 * clean-machine replication are always named explicitly.
 *
 * Readiness never promotes a row to `pass`: it only distinguishes local
 * measurability from a missing prerequisite.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  SPEC24_ROW_DEFINITIONS,
  type Spec24RowId,
  type Spec24Section,
} from "./p62-replay-kit.ts";

export const SCORECARD_READINESS_SCHEMA =
  "cortex/spec24-scorecard-readiness@1" as const;

export const SCORECARD_READINESS_DISPOSITIONS = [
  "available_local",
  "unmeasured_missing_prerequisite",
] as const;
export type ScorecardReadinessDisposition =
  (typeof SCORECARD_READINESS_DISPOSITIONS)[number];

export interface MissingPrerequisiteDescriptor {
  id: string;
  layer:
    | "on_machine_local_repeatability"
    | "live_model_external_qualification"
    | "independent_external_reproduction";
  kind:
    | "model_role"
    | "dataset"
    | "study"
    | "replication"
    | "hardware"
    | "tasks"
    | "annotation"
    | "integrity"
    | "local_evidence";
  label: string;
  detail: string;
  relatedKitPrerequisiteIds: string[];
}

export const MISSING_PREREQUISITES: readonly MissingPrerequisiteDescriptor[] = [
  {
    id: "live_model_roles",
    layer: "live_model_external_qualification",
    kind: "model_role",
    label:
      "missing live model roles (embedder, reranker, ingestModel, decomposerModel, readerModel, judgeModel)",
    detail:
      "Pinned live model roles and revisions have not been configured for the candidate; local zero-key CPU defaults are not a substitute.",
    relatedKitPrerequisiteIds: ["live_model_roles"],
  },
  {
    id: "beir_scifact_full_dataset",
    layer: "live_model_external_qualification",
    kind: "dataset",
    label:
      "BEIR SciFact full dataset (5,183 documents / 300 queries) with pinned input digest",
    detail:
      "The official BEIR SciFact full test split cache entry and content digest are not pinned for this local run.",
    relatedKitPrerequisiteIds: ["live_dataset_scifact", "live_dataset_cache"],
  },
  {
    id: "beir_nfcorpus_frozen_dataset",
    layer: "live_model_external_qualification",
    kind: "dataset",
    label:
      "NFCorpus full dataset (3,633 documents / 323 queries) with pinned input digest",
    detail:
      "The second frozen BEIR transfer corpus (NFCorpus full) is not present in the local dataset cache and has no pinned digest.",
    relatedKitPrerequisiteIds: ["live_dataset_nfcorpus", "live_dataset_cache"],
  },
  {
    id: "longmemeval_s_full_dataset",
    layer: "live_model_external_qualification",
    kind: "dataset",
    label:
      "LongMemEval-S full dataset (470 answerable cases and 30 _abs cases) with pinned input digest",
    detail:
      "The full cleaned LongMemEval-S release is not present in the local dataset cache; the short oracle slice is never substituted.",
    relatedKitPrerequisiteIds: ["live_dataset_longmemeval", "live_dataset_cache"],
  },
  {
    id: "pinned_dataset_digests",
    layer: "live_model_external_qualification",
    kind: "dataset",
    label:
      "pinned full-dataset SHA-256 digests and verified cache entries for every external protocol",
    detail:
      "Expected dataset digests were not supplied, so external datasets remain `requires_pin` rather than `pinned`.",
    relatedKitPrerequisiteIds: ["live_dataset_cache"],
  },
  {
    id: "frozen_agent_tasks",
    layer: "live_model_external_qualification",
    kind: "tasks",
    label:
      "frozen unseen agent task set (at least 72 pilot tasks) with pinned input digest",
    detail:
      "Only the deterministic development task fixture is local; unseen confirmation tasks and decision pairs are not frozen/pinned.",
    relatedKitPrerequisiteIds: ["live_dataset_agent_tasks"],
  },
  {
    id: "actual_agent_hosts",
    layer: "live_model_external_qualification",
    kind: "model_role",
    label:
      "actual live agent hosts and fixed reader/judge roles invoked through their real entry points",
    detail:
      "Actual host invocation is not configured locally; a loopback protocol test is not an actual agent run.",
    relatedKitPrerequisiteIds: ["live_model_roles", "live_bounded_commands_same_harness"],
  },
  {
    id: "unseen_3_4_hop_cases",
    layer: "live_model_external_qualification",
    kind: "tasks",
    label:
      "unseen 3–4-hop graph cases with graph-on versus graph-off paired measurements",
    detail:
      "Local graph-quality pairs provide regression evidence only, not unseen 3–4-hop qualification evidence.",
    relatedKitPrerequisiteIds: ["live_sealed_evaluation_plan"],
  },
  {
    id: "independently_annotated_code_edges",
    layer: "live_model_external_qualification",
    kind: "annotation",
    label:
      "independently annotated DEFINES/IMPORTS/CALLS edges for precision and resolved-CALLS recall",
    detail:
      "Independent edge annotations are not supplied; local gold pairs do not establish independent annotation.",
    relatedKitPrerequisiteIds: ["live_sealed_evaluation_plan"],
  },
  {
    id: "matched_reference_machine",
    layer: "live_model_external_qualification",
    kind: "hardware",
    label:
      "matched reference machine hardware for paired B0/candidate timing and routine latency",
    detail:
      "The reference machine profile and quiet-machine conditions are not attested for a live qualification run.",
    relatedKitPrerequisiteIds: ["live_reference_machine"],
  },
  {
    id: "sealed_evaluation_plan",
    layer: "live_model_external_qualification",
    kind: "integrity",
    label:
      "sealed evaluation plan with same B0/candidate conditions and bounded commands",
    detail:
      "The sealed live qualification run has not been executed; readiness checks are not confirmation evidence.",
    relatedKitPrerequisiteIds: [
      "live_sealed_evaluation_plan",
      "live_same_conditions_b0_candidate",
    ],
  },
  {
    id: "human_participant_and_at_studies",
    layer: "independent_external_reproduction",
    kind: "study",
    label:
      "human participant and assistive-technology (AT) studies (NVDA, VoiceOver, 200% zoom, reduced motion, WCAG 2.2 AA)",
    detail:
      "The human participant study and live assistive-technology review have not run; automated checks confer no accessibility conformance claim.",
    relatedKitPrerequisiteIds: [],
  },
  {
    id: "outside_clean_machine_replication",
    layer: "independent_external_reproduction",
    kind: "replication",
    label:
      "outside clean-machine replication by an independent operator (a second workspace on this machine is repeatability only)",
    detail:
      "A third-party blank submission accepted by the offline verifier is required; local on-machine repeatability is not independent reproduction.",
    relatedKitPrerequisiteIds: [
      "independent_external_submitter",
      "independent_own_machine",
      "independent_pinned_inputs",
      "independent_published_bundle",
    ],
  },
  {
    id: "local_candidate_evidence",
    layer: "on_machine_local_repeatability",
    kind: "local_evidence",
    label:
      "local candidate evidence files (core engine, bundled corpus, historical ladder receipt)",
    detail:
      "One or more local candidate files were not found under the candidate root.",
    relatedKitPrerequisiteIds: ["local_runtime"],
  },
] as const;

const MISSING_BY_ID: ReadonlyMap<string, MissingPrerequisiteDescriptor> =
  new Map(MISSING_PREREQUISITES.map((entry) => [entry.id, entry]));

export const EXPLICIT_MISSING_PREREQUISITE_IDS = [
  "live_model_roles",
  "beir_nfcorpus_frozen_dataset",
  "longmemeval_s_full_dataset",
  "human_participant_and_at_studies",
  "outside_clean_machine_replication",
] as const;

export interface ScorecardReadinessRow {
  id: Spec24RowId;
  section: Spec24Section;
  order: number;
  title: string;
  requirement: string;
  status: ScorecardReadinessDisposition;
  disposition: ScorecardReadinessDisposition;
  localEvidence: string[];
  missingPrerequisites: string[];
  missingPrerequisiteLabels: string[];
  reason: string;
}

export interface ScorecardReadinessReport {
  schema: typeof SCORECARD_READINESS_SCHEMA;
  candidateRootKind: "local_candidate";
  rows: ScorecardReadinessRow[];
  counts: {
    total: number;
    availableLocal: number;
    unmeasuredMissingPrerequisite: number;
  };
  missingPrerequisites: MissingPrerequisiteDescriptor[];
  explicitMissingPrerequisiteIds: string[];
  allSpec24RowsEnumerated: boolean;
  explicitMissingPrerequisitesNamed: boolean;
  ok: boolean;
}

export interface BuildScorecardReadinessOptions {
  candidateRoot?: string;
}

interface RowPlan {
  localEvidence: string[];
  missing: string[];
  evidenceAvailable?: boolean;
  note?: string;
}

const LADDER_LIVE_MISSING = [
  "live_model_roles",
  "matched_reference_machine",
  "sealed_evaluation_plan",
];
const LADDER_LIVE_EVIDENCE = [
  "standard ladder result receipt at evals/tier-ladder/results/tier-comparison.json",
  "zero-key tier A diagnostic receipt",
];

const ROW_PLANS: Record<Spec24RowId, RowPlan> = {
  ladder_a_cpu_zero_keys_all_seven: {
    localEvidence: [
      "candidate_cpu_zero_key_engine",
      "standard ladder result receipt at evals/tier-ladder/results/tier-comparison.json",
      "zero-key tier A diagnostic run",
    ],
    missing: [],
    evidenceAvailable: true,
    note:
      "zero-key CPU execution path and local diagnostics are available; matched B0/candidate confirmation remains a sealed qualification step",
  },
  ladder_b_dedicated_reranker_all_seven: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  ladder_c_dense_reranker_all_seven: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  ladder_d_enriched_graph_all_seven: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  ladder_d_five_core: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  ladder_d_hidden_bridges: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  ladder_d_four_hop: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  ladder_d_cross_language_ndcg10: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  ladder_d_multihop_synthesis: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  ladder_d_query_p95: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  ladder_d_enrichment_calls: {
    localEvidence: LADDER_LIVE_EVIDENCE,
    missing: LADDER_LIVE_MISSING,
    evidenceAvailable: true,
  },
  beyond_default_recall: {
    localEvidence: [
      "bundled 64/96 expanded abstention split",
      "local zero-key abstention calibration runner",
      "candidate_cpu_zero_key_engine",
    ],
    missing: [],
    evidenceAvailable: true,
    note:
      "bundled split and zero-key calibration runner are available locally; report untouched defaults and calibrated mode separately",
  },
  beyond_document_ranking: {
    localEvidence: [
      "dry-run selector validation for the external protocol",
      "local BEIR fixture diagnostic (never canonical)",
    ],
    missing: [
      "live_model_roles",
      "beir_scifact_full_dataset",
      "beir_nfcorpus_frozen_dataset",
      "pinned_dataset_digests",
      "outside_clean_machine_replication",
    ],
    evidenceAvailable: true,
  },
  beyond_session_memory: {
    localEvidence: [
      "dry-run selector validation for the external protocol",
      "local LongMemEval oracle fixture diagnostic (never canonical)",
    ],
    missing: [
      "live_model_roles",
      "longmemeval_s_full_dataset",
      "pinned_dataset_digests",
      "outside_clean_machine_replication",
    ],
    evidenceAvailable: true,
  },
  beyond_graph_generalization: {
    localEvidence: [
      "local graph-quality regression runner on frozen gold pairs and hard negatives",
      "candidate_cpu_zero_key_engine",
    ],
    missing: [
      "live_model_roles",
      "unseen_3_4_hop_cases",
      "independently_annotated_code_edges",
      "sealed_evaluation_plan",
      "outside_clean_machine_replication",
    ],
    evidenceAvailable: true,
  },
  beyond_primary_agent_endpoint: {
    localEvidence: [
      "local decision-support development tasks and scripted harness",
      "local route-parity probe",
    ],
    missing: [
      "live_model_roles",
      "frozen_agent_tasks",
      "actual_agent_hosts",
      "human_participant_and_at_studies",
      "sealed_evaluation_plan",
      "outside_clean_machine_replication",
    ],
    evidenceAvailable: true,
  },
  beyond_routine_performance: {
    localEvidence: [
      "local CPU engine paired latency path",
      "local decision-cost meter on development tasks",
      "local ops-scale runner",
    ],
    missing: [],
    evidenceAvailable: true,
    note:
      "local CPU routine p95 is measurable locally; missing prices leave cost unknown (never zero) and live first-action quality remains separate",
  },
  integrity_gate: {
    localEvidence: [
      "zero-key local gates (typecheck, TypeScript and Python suites, cold offline rehearsal)",
      "installed-package pack-and-smoke and quickstart checks",
      "public-safety leak scan over replay kit manifest, scorecard markdown and verifier controls",
    ],
    missing: [],
    evidenceAvailable: true,
    note:
      "local integrity gates are available; outside clean-machine replication and human/AT studies remain separate named prerequisites for a broader claim",
  },
};

export function buildSpec24ScorecardReadiness(
  options: BuildScorecardReadinessOptions = {},
): ScorecardReadinessReport {
  const candidateRoot = options.candidateRoot;
  const localFilesPresent =
    candidateRoot === undefined
      ? true
      : existsSync(join(candidateRoot, "packages", "core", "src", "index.ts")) &&
        existsSync(
          join(candidateRoot, "evals", "abstention-bench", "src", "expanded-corpus.ts"),
        ) &&
        existsSync(
          join(candidateRoot, "evals", "tier-ladder", "results", "tier-comparison.json"),
        ) &&
        existsSync(
          join(candidateRoot, "evals", "decision-support", "src", "runner.ts"),
        ) &&
        existsSync(join(candidateRoot, "evals", "ops-scale-bench", "src", "runner.ts"));

  const rows: ScorecardReadinessRow[] = SPEC24_ROW_DEFINITIONS.map((definition) => {
    const plan = ROW_PLANS[definition.id];
    const evidenceAvailable =
      plan.evidenceAvailable === true && localFilesPresent;
    const missingIds = evidenceAvailable
      ? [...plan.missing]
      : ["local_candidate_evidence", ...plan.missing];
    const missingPrerequisiteLabels = missingIds.map(
      (id) => MISSING_BY_ID.get(id)?.label ?? id,
    );
    const disposition: ScorecardReadinessDisposition =
      missingIds.length === 0
        ? "available_local"
        : "unmeasured_missing_prerequisite";
    const reason =
      disposition === "available_local"
        ? plan.note ?? "locally measurable with available local/bundled evidence"
        : `unmeasured_missing_prerequisite: ${missingPrerequisiteLabels.join("; ")}`;
    return {
      id: definition.id,
      section: definition.section,
      order: definition.order,
      title: definition.title,
      requirement: definition.requirement,
      status: disposition,
      disposition,
      localEvidence: [...plan.localEvidence],
      missingPrerequisites: missingIds,
      missingPrerequisiteLabels,
      reason,
    };
  });

  const allSpec24RowsEnumerated =
    rows.length === SPEC24_ROW_DEFINITIONS.length &&
    rows.every((row, index) => row.id === SPEC24_ROW_DEFINITIONS[index]?.id);
  const usedMissingIds = new Set(
    rows.flatMap((row) => row.missingPrerequisites),
  );
  const explicitMissingPrerequisitesNamed =
    EXPLICIT_MISSING_PREREQUISITE_IDS.every((id) => usedMissingIds.has(id)) &&
    rows.some((row) => row.missingPrerequisiteLabels.some((label) => /NFCorpus/u.test(label))) &&
    rows.some((row) => row.missingPrerequisiteLabels.some((label) => /LongMemEval-S/u.test(label))) &&
    rows.some((row) => row.missingPrerequisiteLabels.some((label) => /live model roles/iu.test(label))) &&
    rows.some((row) =>
      row.missingPrerequisiteLabels.some((label) =>
        /human participant.*assistive-technology/iu.test(label),
      ),
    ) &&
    rows.some((row) =>
      row.missingPrerequisiteLabels.some((label) =>
        /outside clean-machine replication/iu.test(label),
      ),
    );
  const availableLocal = rows.filter((row) => row.status === "available_local").length;
  const unmeasuredMissingPrerequisite = rows.filter(
    (row) => row.status === "unmeasured_missing_prerequisite",
  ).length;
  const validRows = rows.every(
    (row) =>
      (row.status === "available_local" &&
        row.missingPrerequisites.length === 0 &&
        row.localEvidence.length > 0) ||
      (row.status === "unmeasured_missing_prerequisite" &&
        row.missingPrerequisites.length > 0 &&
        row.missingPrerequisiteLabels.length === row.missingPrerequisites.length &&
        row.reason.includes("unmeasured_missing_prerequisite")),
  );

  return {
    schema: SCORECARD_READINESS_SCHEMA,
    candidateRootKind: "local_candidate",
    rows,
    counts: {
      total: rows.length,
      availableLocal,
      unmeasuredMissingPrerequisite,
    },
    missingPrerequisites: MISSING_PREREQUISITES.filter((entry) =>
      usedMissingIds.has(entry.id),
    ).map((entry) => ({ ...entry })),
    explicitMissingPrerequisiteIds: [...EXPLICIT_MISSING_PREREQUISITE_IDS],
    allSpec24RowsEnumerated,
    explicitMissingPrerequisitesNamed,
    ok:
      allSpec24RowsEnumerated &&
      explicitMissingPrerequisitesNamed &&
      validRows &&
      availableLocal > 0 &&
      unmeasuredMissingPrerequisite > 0,
  };
}
