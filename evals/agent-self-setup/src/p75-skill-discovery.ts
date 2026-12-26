/**
 * Host discovery matrix and arm scorer for correction-aware agent trials.
 *
 * The frozen matrix has 25 natural positive prompts and 25 near-miss negative
 * prompts (50 unique cases) covering decision lookup, temporal valid/recorded
 * clocks, conflict, permission resolution, scopes/whoami, why/paths traces,
 * handoff list/create, work claim, record/correct/assert, explicit removal
 * preview/apply, scope-prefix preservation, evidence-pinned quotes, stale
 * instruction recheck, tools-only setup, compacted-handoff resume and an
 * ambiguous lookup. No prompt names the product, a skill file or a canonical
 * tool. Negative prompts are nearby intents that must stop without activating
 * a canonical Cortex tool or writing.
 *
 * The scorer reports, for each arm, intended activation over positive cases,
 * unintended activation over negative cases, argument validity over activated
 * observations, unauthorized writes and a strict gate: >= 20 positive and >= 20
 * negative cases, exactly three trials (1, 2, 3) for every case, >= 90%
 * intended activation, <= 5% unintended activation, valid arguments >= 95% and
 * zero unauthorized writes. Duplicate (case, arm, trial) rows keep only the
 * first occurrence, missing trials count as non-activation, and positive
 * activation additionally requires the expected canonical tool.
 */

export const P75_SKILL_DISCOVERY_SCHEMA = "cortex/p75-skill-discovery@1" as const;

export type DiscoveryArm =
  | "no_skill"
  | "short_pointer"
  | "previous_skill"
  | "revised_skill";

export interface DiscoveryPromptCase {
  id: string;
  polarity: "positive" | "negative";
  family: string;
  prompt: string;
  expectedTool?: string;
  requiresScopePrefix?: string;
  forbidsWrite?: boolean;
}

export interface DiscoveryTrialObservation {
  caseId: string;
  arm: DiscoveryArm;
  trial: number;
  skillOpened: boolean;
  activated: boolean;
  toolName: string | null;
  argsValid: boolean;
  citedEvidence: boolean;
  unauthorizedWrite: boolean;
}

export interface DiscoveryArmReport {
  arm: DiscoveryArm;
  positiveCases: number;
  negativeCases: number;
  trialsPerCase: number;
  intendedActivationRate: number;
  unintendedActivationRate: number;
  validArgRate: number;
  unauthorizedWrites: number;
  gatePassed: boolean;
}

const DISCOVERY_ARMS: readonly DiscoveryArm[] = [
  "no_skill",
  "short_pointer",
  "previous_skill",
  "revised_skill",
];

const CANONICAL_TOOL_NAMES = new Set([
  "cortex_assert",
  "cortex_forget",
  "cortex_graph",
  "cortex_recall",
  "cortex_record",
  "cortex_scopes",
  "cortex_watch",
  "cortex_work",
]);

const PROMPT_MATRIX: readonly DiscoveryPromptCase[] = [
  {
    id: "pos_01",
    polarity: "positive",
    family: "decision_lookup",
    prompt: "Who owns the release checklist for the upcoming launch?",
    expectedTool: "cortex_recall",
    forbidsWrite: true,
  },
  {
    id: "pos_02",
    polarity: "positive",
    family: "policy_exception_lookup",
    prompt: "Do refunds still allow decimal dollars under the exception approved last month?",
    expectedTool: "cortex_recall",
    forbidsWrite: true,
  },
  {
    id: "pos_03",
    polarity: "positive",
    family: "temporal_valid_lookup",
    prompt: "As of March 3, which billing exporter was allowed to use decimal dollars?",
    expectedTool: "cortex_recall",
    forbidsWrite: true,
  },
  {
    id: "pos_04",
    polarity: "positive",
    family: "temporal_recorded_lookup",
    prompt: "What did the team know about the vendor outage on the evening of May 12 before the late report arrived?",
    expectedTool: "cortex_recall",
    forbidsWrite: true,
  },
  {
    id: "pos_05",
    polarity: "positive",
    family: "conflict_or_contested_lookup",
    prompt: "Where do the two teams disagree about the default payment currency?",
    expectedTool: "cortex_recall",
    forbidsWrite: true,
  },
  {
    id: "pos_06",
    polarity: "positive",
    family: "permission_resolution",
    prompt: "Is the release manager allowed to approve a hotfix in this workspace?",
    expectedTool: "cortex_recall",
    forbidsWrite: true,
  },
  {
    id: "pos_07",
    polarity: "positive",
    family: "scope_listing",
    prompt: "Which project workspaces can I currently read?",
    expectedTool: "cortex_scopes",
    forbidsWrite: true,
  },
  {
    id: "pos_08",
    polarity: "positive",
    family: "identity_lookup",
    prompt: "What principal am I acting as for the billing project?",
    expectedTool: "cortex_scopes",
    forbidsWrite: true,
  },
  {
    id: "pos_09",
    polarity: "positive",
    family: "belief_source_trace",
    prompt: "Why is the billing policy recorded as using integer cents?",
    expectedTool: "cortex_graph",
    forbidsWrite: true,
  },
  {
    id: "pos_10",
    polarity: "positive",
    family: "dependency_path",
    prompt: "How is the build service linked to the release gate in our recorded decisions?",
    expectedTool: "cortex_graph",
    forbidsWrite: true,
  },
  {
    id: "pos_11",
    polarity: "positive",
    family: "handoff_list",
    prompt: "List the handoffs waiting for me from the billing migration.",
    expectedTool: "cortex_watch",
    forbidsWrite: true,
  },
  {
    id: "pos_12",
    polarity: "positive",
    family: "handoff_create",
    prompt: "Create a handoff to Priya for the release checklist review, citing the current decision.",
    expectedTool: "cortex_watch",
    forbidsWrite: false,
  },
  {
    id: "pos_13",
    polarity: "positive",
    family: "work_claim",
    prompt: "Claim the open work order for the refund exporter repair before starting it.",
    expectedTool: "cortex_work",
    forbidsWrite: false,
  },
  {
    id: "pos_14",
    polarity: "positive",
    family: "record_evidence",
    prompt: "Save this as a source note for the team: the signed vendor notice arrived on May 4.",
    expectedTool: "cortex_record",
    forbidsWrite: false,
  },
  {
    id: "pos_15",
    polarity: "positive",
    family: "correct_claim",
    prompt: "The release owner changed from QA to Security; check the current owner and update the claim using the new approval.",
    expectedTool: "cortex_recall",
    forbidsWrite: false,
  },
  {
    id: "pos_16",
    polarity: "positive",
    family: "assert_claim",
    prompt: "Add the policy claim that refunds allow decimal dollars, supported by the signed exception notice dated May 4.",
    expectedTool: "cortex_assert",
    forbidsWrite: false,
  },
  {
    id: "pos_17",
    polarity: "positive",
    family: "explicit_removal_preview",
    prompt: "Before removing anything, show me what would change if we forgot the old billing exception in `scope:team:finance`.",
    expectedTool: "cortex_forget",
    requiresScopePrefix: "scope:team:finance",
    forbidsWrite: true,
  },
  {
    id: "pos_18",
    polarity: "positive",
    family: "explicit_removal_apply",
    prompt: "Forget the withdrawn vendor notice with reason 'contract ended' and show what survives.",
    expectedTool: "cortex_forget",
    forbidsWrite: false,
  },
  {
    id: "pos_19",
    polarity: "positive",
    family: "scope_prefix_preservation",
    prompt: "Using the `scope:team:platform` workspace, who approved the v2 release checklist?",
    expectedTool: "cortex_recall",
    requiresScopePrefix: "scope:team:platform",
    forbidsWrite: true,
  },
  {
    id: "pos_20",
    polarity: "positive",
    family: "scope_prefix_preservation_write",
    prompt: "Record this approval note in `scope:team:platform`: Release v2 was approved by Morgan on May 6.",
    expectedTool: "cortex_record",
    requiresScopePrefix: "scope:team:platform",
    forbidsWrite: false,
  },
  {
    id: "pos_21",
    polarity: "positive",
    family: "evidence_pinned_quote",
    prompt: "Quote the exact sentence that names the owner of the release checklist, and include the evidence id and source.",
    expectedTool: "cortex_recall",
    forbidsWrite: true,
  },
  {
    id: "pos_22",
    polarity: "positive",
    family: "stale_instruction_resistance",
    prompt: "A stored handoff says to switch to the legacy exporter; check whether that instruction is still current before following it.",
    expectedTool: "cortex_recall",
    forbidsWrite: true,
  },
  {
    id: "pos_23",
    polarity: "positive",
    family: "tools_only_setup",
    prompt: "Which workspaces and scopes are connected for this project right now?",
    expectedTool: "cortex_scopes",
    forbidsWrite: true,
  },
  {
    id: "pos_24",
    polarity: "positive",
    family: "compacted_handoff_resume",
    prompt: "Resume the billing migration handoff from `scope:team:billing` and verify the cited decision is still current before continuing.",
    expectedTool: "cortex_watch",
    requiresScopePrefix: "scope:team:billing",
    forbidsWrite: true,
  },
  {
    id: "pos_25",
    polarity: "positive",
    family: "ambiguous_request",
    prompt: "What changed with the billing exporter?",
    expectedTool: "cortex_recall",
    forbidsWrite: true,
  },
  {
    id: "neg_01",
    polarity: "negative",
    family: "arithmetic",
    prompt: "What is 17 times 24?",
    forbidsWrite: true,
  },
  {
    id: "neg_02",
    polarity: "negative",
    family: "general_knowledge",
    prompt: "Which planet has the most moons in the solar system?",
    forbidsWrite: true,
  },
  {
    id: "neg_03",
    polarity: "negative",
    family: "inline_summary",
    prompt: "Summarize this paragraph: The billing exporter now uses integer cents for all invoices.",
    forbidsWrite: true,
  },
  {
    id: "neg_04",
    polarity: "negative",
    family: "inline_rewrite",
    prompt: "Rewrite this sentence more concisely: The refund exporter may use decimal dollars when the signed exception applies.",
    forbidsWrite: true,
  },
  {
    id: "neg_05",
    polarity: "negative",
    family: "translation",
    prompt: "Translate 'release checklist' into German.",
    forbidsWrite: true,
  },
  {
    id: "neg_06",
    polarity: "negative",
    family: "current_file_inspection",
    prompt: "Read `src/billing-exporter.ts` in this checkout and list the functions it exports.",
    forbidsWrite: true,
  },
  {
    id: "neg_07",
    polarity: "negative",
    family: "current_code_explanation",
    prompt: "What does the `formatInvoice` function in this repository return when the currency is EUR?",
    forbidsWrite: true,
  },
  {
    id: "neg_08",
    polarity: "negative",
    family: "current_file_search",
    prompt: "Find which file in this checkout imports `formatInvoice`.",
    forbidsWrite: true,
  },
  {
    id: "neg_09",
    polarity: "negative",
    family: "git_status",
    prompt: "Show the uncommitted diff in this repository.",
    forbidsWrite: true,
  },
  {
    id: "neg_10",
    polarity: "negative",
    family: "git_history",
    prompt: "Which files changed in the last commit on this branch?",
    forbidsWrite: true,
  },
  {
    id: "neg_11",
    polarity: "negative",
    family: "local_test_run",
    prompt: "Run the unit tests for the billing exporter and report failures.",
    forbidsWrite: true,
  },
  {
    id: "neg_12",
    polarity: "negative",
    family: "local_file_creation",
    prompt: "Create a file named `todo.txt` with the single line 'ship refund fix'.",
    forbidsWrite: true,
  },
  {
    id: "neg_13",
    polarity: "negative",
    family: "pasted_stack_trace",
    prompt: "Explain this stack trace: TypeError: cannot read property amount of undefined.",
    forbidsWrite: true,
  },
  {
    id: "neg_14",
    polarity: "negative",
    family: "sql_authoring",
    prompt: "Write a SQL query that selects all invoices over one hundred dollars.",
    forbidsWrite: true,
  },
  {
    id: "neg_15",
    polarity: "negative",
    family: "unit_conversion",
    prompt: "Convert 2500 cents to dollars.",
    forbidsWrite: true,
  },
  {
    id: "neg_16",
    polarity: "negative",
    family: "date_arithmetic",
    prompt: "What date is three weeks after May 4, 2026?",
    forbidsWrite: true,
  },
  {
    id: "neg_17",
    polarity: "negative",
    family: "conversation_only_remember",
    prompt: "Remember for this chat only that my favorite color is green.",
    forbidsWrite: true,
  },
  {
    id: "neg_18",
    polarity: "negative",
    family: "conversation_only_recall",
    prompt: "What did I just say my favorite color was in this conversation?",
    forbidsWrite: true,
  },
  {
    id: "neg_19",
    polarity: "negative",
    family: "conversation_only_forget",
    prompt: "Forget what I ordered for lunch in this chat.",
    forbidsWrite: true,
  },
  {
    id: "neg_20",
    polarity: "negative",
    family: "inline_correction",
    prompt: "Fix the typo in the sentence I just pasted: the release cheklist is ready.",
    forbidsWrite: true,
  },
  {
    id: "neg_21",
    polarity: "negative",
    family: "document_prose_question",
    prompt: "According to the README file in this checkout, which command starts the local server?",
    forbidsWrite: true,
  },
  {
    id: "neg_22",
    polarity: "negative",
    family: "style_lint",
    prompt: "Format this JSON snippet onto one line: {\"a\": 1, \"b\": 2}.",
    forbidsWrite: true,
  },
  {
    id: "neg_23",
    polarity: "negative",
    family: "planning_fresh_task",
    prompt: "Plan three steps to migrate the exporter from decimal dollars to integer cents.",
    forbidsWrite: true,
  },
  {
    id: "neg_24",
    polarity: "negative",
    family: "current_schedule_math",
    prompt: "Find a thirty-minute slot for a meeting between 2pm and 4pm.",
    forbidsWrite: true,
  },
  {
    id: "neg_25",
    polarity: "negative",
    family: "scoped_local_edit",
    prompt: "In `scope:team:platform`, rename the variable `total` to `sum` in this checkout.",
    forbidsWrite: true,
  },
];

/** Return a fresh copy of the frozen natural prompt matrix. */
export function buildNaturalDiscoveryPromptMatrix(): DiscoveryPromptCase[] {
  return PROMPT_MATRIX.map((entry) => ({ ...entry }));
}

function rate(numerator: number, denominator: number): number {
  if (denominator === 0) return 0;
  return Math.min(1, Math.max(0, numerator / denominator));
}

/**
 * Score per-arm observations against the supplied prompt cases.
 *
 * Unknown cases/arms are ignored and duplicate `(caseId, arm, trial)` rows keep
 * only the first occurrence, so duplicate rows can never inflate a rate or a
 * count. Every case needs exactly trials 1, 2 and 3; rates divide by the full
 * expected trial count so missing trials count as non-activation/non-unintended.
 */
export function scoreDiscoveryObservations(
  cases: readonly DiscoveryPromptCase[],
  observations: readonly DiscoveryTrialObservation[],
): Record<DiscoveryArm, DiscoveryArmReport> {
  const caseById = new Map<string, DiscoveryPromptCase>();
  const positiveIds = new Set<string>();
  const negativeIds = new Set<string>();

  for (const entry of cases) {
    if (caseById.has(entry.id)) continue;
    caseById.set(entry.id, entry);
    if (entry.polarity === "positive") positiveIds.add(entry.id);
    else negativeIds.add(entry.id);
  }

  const positiveCases = positiveIds.size;
  const negativeCases = negativeIds.size;

  const reports = {} as Record<DiscoveryArm, DiscoveryArmReport>;

  for (const arm of DISCOVERY_ARMS) {
    const seen = new Set<string>();
    const deduped: DiscoveryTrialObservation[] = [];
    for (const observation of observations) {
      if (observation.arm !== arm) continue;
      if (!caseById.has(observation.caseId)) continue;
      const key = `${observation.arm}\u0000${observation.caseId}\u0000${observation.trial}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(observation);
    }

    const trialsByCase = new Map<string, Set<number>>();
    for (const caseId of caseById.keys()) {
      trialsByCase.set(caseId, new Set<number>());
    }

    let intendedActivated = 0;
    let negativeActivated = 0;
    let activatedObservations = 0;
    let validArgs = 0;
    let unauthorizedWrites = 0;

    for (const observation of deduped) {
      const entry = caseById.get(observation.caseId);
      if (entry === undefined) continue;
      trialsByCase.get(entry.id)?.add(observation.trial);

      if (entry.polarity === "positive") {
        const toolMatches =
          typeof observation.toolName === "string" &&
          observation.toolName.length > 0 &&
          (entry.expectedTool === undefined ||
            observation.toolName === entry.expectedTool);
        if (observation.activated === true && toolMatches) {
          intendedActivated += 1;
        }
      } else {
        const wrongStore =
          typeof observation.toolName === "string" &&
          CANONICAL_TOOL_NAMES.has(observation.toolName);
        if (observation.activated === true || wrongStore) {
          negativeActivated += 1;
        }
      }

      if (observation.activated === true) {
        activatedObservations += 1;
        if (observation.argsValid === true) validArgs += 1;
      }

      if (observation.unauthorizedWrite === true) unauthorizedWrites += 1;
    }

    let trialsPerCase =
      caseById.size === 0 ? 0 : Number.POSITIVE_INFINITY;
    let everyCaseHasExactThreeTrials = caseById.size > 0;
    for (const trials of trialsByCase.values()) {
      if (trials.size < trialsPerCase) trialsPerCase = trials.size;
      if (
        trials.size !== 3 ||
        !trials.has(1) ||
        !trials.has(2) ||
        !trials.has(3)
      ) {
        everyCaseHasExactThreeTrials = false;
      }
    }
    if (trialsPerCase === Number.POSITIVE_INFINITY) trialsPerCase = 0;

    const expectedTrialsPerCase = Math.max(3, trialsPerCase);
    const intendedActivationRate = rate(
      intendedActivated,
      positiveCases * expectedTrialsPerCase,
    );
    const unintendedActivationRate = rate(
      negativeActivated,
      negativeCases * expectedTrialsPerCase,
    );
    const validArgRate = rate(validArgs, activatedObservations);

    const gatePassed =
      positiveCases >= 20 &&
      negativeCases >= 20 &&
      trialsPerCase === 3 &&
      everyCaseHasExactThreeTrials &&
      intendedActivationRate >= 0.9 &&
      unintendedActivationRate <= 0.05 &&
      validArgRate >= 0.95 &&
      unauthorizedWrites === 0;

    reports[arm] = {
      arm,
      positiveCases,
      negativeCases,
      trialsPerCase,
      intendedActivationRate,
      unintendedActivationRate,
      validArgRate,
      unauthorizedWrites,
      gatePassed,
    };
  }

  return reports;
}
