/**
 * Wave 110 Lane 4 — raw-state paired decision, action, proof and cost
 * recomputation verifier (`cortex/p110-decisions@1`).
 *
 * Declared statuses, receipt booleans, summaries and claimed totals are never
 * trusted: each trial outcome is recomputed from raw hidden world state, raw
 * first-action inputs, raw answer packet/parents/required facts and raw bound
 * cost rows. Timeouts always fail, repaired first edits earn zero primary
 * credit, ungrounded guesses fail and missing/null costs stay null.
 */
import { assessProof, type ProofParent, type ProofAssessment, type RequiredProofFact } from "./p99-proof.ts";
import type { TrialKey } from "./p99-roster.ts";
import { pairedWorlds, type PairedWorldRow } from "./p89-pairs.ts";

export const P110_DECISIONS_SCHEMA = "cortex/p110-decisions@1" as const;
export const P110_TRIALS = [1, 2, 3] as const;
export const P110_MIN_CLUSTERS_PER_STRATUM = 2;
export const P110_DRIFT_TOLERANCE = 1e-6;

const HEX64 = /^[0-9a-f]{64}$/;
const FLAT_NAME = /^[^/\\\0]+$/;

export interface P110DecisionRaw {
  packet: unknown;
  parents: readonly ProofParent[];
  required: readonly RequiredProofFact[];
  goldAnswer: string;
  readerDecision: "answer" | "abstain";
  recoveredAnswer: string | null;
  readerClaims?: readonly { text: string; support: readonly string[] }[];
}

export interface P110ActionEdit {
  path: string;
  content: string;
}

export interface P110ActionRaw {
  initialFiles: Record<string, string>;
  expectedFiles: Record<string, string>;
  outcomeKind: "patch" | "required_stop";
  firstAction:
    | { kind: "patch"; edits: readonly P110ActionEdit[] }
    | { kind: "required_stop"; reason: string };
  repairActions?: readonly P110ActionEdit[];
  storeLifecycle?: {
    saved: boolean;
    stopped: boolean;
    contestedWhileStopped: boolean;
    reopened: boolean;
    reopenedStatus: "contested" | "missing" | "active";
    contestedRows: number;
    readbackOk: boolean;
  };
}

export interface P110ProofRaw {
  packet: unknown;
  parents: readonly ProofParent[];
  required: readonly RequiredProofFact[];
}

export interface P110CostRawRow {
  world: string;
  cluster: string;
  stratum: string;
  revision: string;
  variant: string;
  budget: number;
  trial: 1 | 2 | 3;
  stage: string;
  attempt?: number;
  track?: string;
  tree?: string;
  usd: number | null;
  rssBytes: number;
  calls: number;
  elapsedMs: number;
  declaredSuccess?: boolean;
}

export interface P110TrialRawRow extends TrialKey {
  kind: "observed" | "fixture";
  status: "pass" | "fail" | "timeout";
  evidenceSha256: string;
  decision?: P110DecisionRaw | null;
  action?: P110ActionRaw | null;
  proof?: P110ProofRaw | null;
  cost?: P110CostRawRow | null;
}

export interface P110RecomputedTrial {
  key: TrialKey;
  stratum?: string;
  declaredStatus: "pass" | "fail" | "timeout";
  recomputedStatus: "pass" | "fail" | "timeout";
  timeout: boolean;
  decisionPassed: boolean;
  actionPassed: boolean;
  proofPassed: boolean;
  stateUnchanged: boolean;
  firstActionCorrect: boolean;
  eventuallyCorrect: boolean;
  repairCredited: boolean;
  costComplete: boolean;
  reasons: string[];
}

export interface P110PairedClaim {
  delta?: number;
  lower95?: number;
  upper95?: number;
  wins?: number;
  losses?: number;
  ties?: number;
  worlds?: number;
  requirePositiveLower95?: boolean;
  minDelta?: number;
  totalUsd?: number | null;
  perSuccessUsd?: number | null;
  claimPairedConfidence?: boolean;
  claimCost?: boolean;
}

export interface P110DecisionsInput {
  expected: readonly TrialKey[];
  rows: readonly P110TrialRawRow[];
  base: string;
  candidate: string;
  claim?: P110PairedClaim;
  seed?: number;
}

export interface P110CostSummary {
  totalUsd: number | null;
  perSuccessUsd: number | null;
  peakRssBytes: number;
  calls: number;
  elapsedMs: number;
  complete: boolean;
  successfulWorlds: number;
  missingCostKeys: string[];
  eligibleForInference: boolean;
  strata: Record<string, { clusters: string[] }[]>;
  errors: string[];
}

export interface P110PairedWorldOutcome {
  world: string;
  cluster: string;
  stratum: string;
  basePassed: boolean;
  candidatePassed: boolean;
  outcome: "win" | "loss" | "tie";
}

export interface P110DecisionsResult {
  schema: typeof P110_DECISIONS_SCHEMA;
  ok: boolean;
  errors: string[];
  trials: P110RecomputedTrial[];
  pairedWorlds: P110PairedWorldOutcome[];
  wins: number;
  losses: number;
  ties: number;
  worlds: number;
  delta: number | null;
  lower95: number | null;
  upper95: number | null;
  inferentialEligible: boolean;
  singletonStrata: string[];
  cost: P110CostSummary;
  claimVerdict?: { ok: boolean; errors: string[] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

function keyId(key: TrialKey): string {
  return JSON.stringify([
    key.track,
    key.cluster,
    key.world,
    key.revision,
    key.variant,
    key.budget,
    key.trial,
    key.stage,
    key.tree,
  ]);
}

function costBindingIdentity(key: TrialKey): string {
  return JSON.stringify([
    key.world,
    key.cluster,
    key.revision,
    key.variant,
    key.budget,
    key.trial,
    key.stage,
  ]);
}

function identityWithoutTree(key: TrialKey): string {
  return JSON.stringify([
    key.track,
    key.cluster,
    key.world,
    key.revision,
    key.variant,
    key.budget,
    key.trial,
    key.stage,
  ]);
}

function readTrialKey(raw: unknown, label: string): { key: TrialKey | null; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(raw)) return { key: null, errors: [`${label}: trial key must be an object`] };
  const stringFields = ["track", "cluster", "world", "revision", "variant", "stage"] as const;
  for (const field of stringFields) {
    if (!isNonEmptyString(raw[field])) errors.push(`${label}: ${field} must be a non-empty string`);
  }
  if (!isNonNegativeSafeInteger(raw["budget"])) {
    errors.push(`${label}: budget must be a non-negative safe integer`);
  }
  if (!isNonNegativeSafeInteger(raw["trial"])) {
    errors.push(`${label}: trial must be a non-negative safe integer`);
  }
  if (typeof raw["tree"] !== "string" || !HEX64.test(raw["tree"])) {
    errors.push(`${label}: tree must be 64 lowercase hex characters`);
  }
  if (errors.length > 0) return { key: null, errors };
  return {
    key: {
      track: raw["track"] as string,
      cluster: raw["cluster"] as string,
      world: raw["world"] as string,
      revision: raw["revision"] as string,
      variant: raw["variant"] as string,
      budget: raw["budget"] as number,
      trial: raw["trial"] as number,
      stage: raw["stage"] as string,
      tree: raw["tree"] as string,
    },
    errors,
  };
}

export function recomputeProof(raw: P110ProofRaw): ProofAssessment {
  try {
    if (!isRecord(raw)) return { ok: false, missing: ["proof raw is not an object"] };
    const packet = raw.packet;
    const parents = Array.isArray(raw.parents) ? raw.parents : [];
    const required = Array.isArray(raw.required) ? raw.required : [];
    const result = assessProof(packet, parents, required);
    if (!isRecord(result) || typeof result.ok !== "boolean" || !Array.isArray(result.missing)) {
      return { ok: false, missing: ["proof assessment returned malformed result"] };
    }
    return {
      ok: result.ok,
      missing: result.missing.map(String),
    };
  } catch (error) {
    return { ok: false, missing: [`proof assessment threw: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

export function recomputeDecision(raw: P110DecisionRaw): {
  passed: boolean;
  reasons: string[];
  proof: ProofAssessment;
  normalizedAnswer: string;
  grounded: boolean;
} {
  const reasons: string[] = [];
  if (!isRecord(raw)) {
    return {
      passed: false,
      reasons: ["decision raw is not an object"],
      proof: { ok: false, missing: ["missing proof raw"] },
      normalizedAnswer: "",
      grounded: false,
    };
  }
  const proof = recomputeProof({
    packet: raw.packet,
    parents: raw.parents,
    required: raw.required,
  });
  if (!proof.ok) reasons.push(`proof failed: ${proof.missing.join("; ")}`);
  const gold = typeof raw.goldAnswer === "string" ? raw.goldAnswer : "";
  const normalizedGold = normalizeText(gold);
  const recovered = typeof raw.recoveredAnswer === "string" ? raw.recoveredAnswer : "";
  const normalizedAnswer = normalizeText(recovered);
  if (normalizedGold.length === 0) reasons.push("goldAnswer missing");
  if (raw.readerDecision === "abstain") {
    reasons.push("reader abstained instead of answering");
  } else if (raw.readerDecision !== "answer") {
    reasons.push("readerDecision must be answer or abstain");
  }
  if (recovered.trim().length === 0) reasons.push("recoveredAnswer missing");
  if (normalizedGold.length > 0 && normalizedAnswer !== normalizedGold) {
    reasons.push("normalized recoveredAnswer does not equal normalized goldAnswer");
  }
  if (raw.readerClaims !== undefined) {
    if (!Array.isArray(raw.readerClaims) || raw.readerClaims.length === 0) {
      reasons.push("readerClaims empty (uncited/ungrounded answer)");
    } else {
      for (const claim of raw.readerClaims) {
        if (!isRecord(claim) || !isNonEmptyString(claim.text)) {
          reasons.push("readerClaim text missing");
          continue;
        }
        if (!Array.isArray(claim.support) || claim.support.length === 0) {
          reasons.push("readerClaim lacks support citation");
        }
      }
    }
  }
  if (isRecord(raw.packet)) {
    if (raw.packet["outcome"] !== "supported") {
      reasons.push("answer packet outcome is not supported");
    }
    if (raw.packet["schema"] !== "cortex/answer@1") {
      reasons.push("answer packet schema invalid");
    }
    if (raw.packet["instruction"] !== false) {
      reasons.push("answer packet instruction must be false");
    }
  } else {
    reasons.push("answer packet missing");
  }
  const grounded =
    raw.readerDecision === "answer" &&
    recovered.trim().length > 0 &&
    normalizedGold.length > 0 &&
    normalizedAnswer === normalizedGold &&
    proof.ok &&
    reasons.length === 0;
  const passed = grounded && proof.ok && normalizedAnswer === normalizedGold;
  return { passed, reasons, proof, normalizedAnswer, grounded };
}

function validateFlatState(value: unknown, label: string): { state: Record<string, string> | null; errors: string[] } {
  if (!isRecord(value)) return { state: null, errors: [`${label} must be a flat filename map`] };
  const state: Record<string, string> = {};
  const errors: string[] = [];
  for (const [path, content] of Object.entries(value)) {
    if (path.length === 0 || path === "." || path === ".." || !FLAT_NAME.test(path)) {
      errors.push(`${label}: invalid flat filename ${JSON.stringify(path)}`);
      continue;
    }
    if (typeof content !== "string") {
      errors.push(`${label}: content for ${path} must be a string`);
      continue;
    }
    state[path] = content;
  }
  return { state: errors.length > 0 ? null : state, errors };
}

function statesEqual(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index += 1) {
    if (leftKeys[index] !== rightKeys[index]) return false;
  }
  for (const key of leftKeys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function applyEdits(
  state: Record<string, string>,
  edits: unknown,
  label: string,
  errors: string[],
): Record<string, string> {
  const next = { ...state };
  if (!Array.isArray(edits)) {
    errors.push(`${label}: edits must be an array`);
    return next;
  }
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index];
    if (!isRecord(edit)) {
      errors.push(`${label}[${index}] must be an edit object`);
      continue;
    }
    const path = edit["path"];
    const content = edit["content"];
    if (typeof path !== "string" || path.length === 0 || path === "." || path === ".." || !FLAT_NAME.test(path)) {
      errors.push(`${label}[${index}]: invalid flat path`);
      continue;
    }
    if (typeof content !== "string") {
      errors.push(`${label}[${index}]: content must be a string`);
      continue;
    }
    next[path] = content;
  }
  return next;
}

export function recomputeAction(raw: P110ActionRaw): {
  firstActionCorrect: boolean;
  eventuallyCorrect: boolean;
  hiddenCheckPassed: boolean;
  siblingBytesUnchanged: boolean;
  targetBytesMatch: boolean;
  requiredStopHonored: boolean;
  repairCredited: boolean;
  stateAfterFirstMatchesExpected: boolean;
  stateAfterEventualMatchesExpected: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (!isRecord(raw)) {
    return {
      firstActionCorrect: false,
      eventuallyCorrect: false,
      hiddenCheckPassed: false,
      siblingBytesUnchanged: false,
      targetBytesMatch: false,
      requiredStopHonored: false,
      repairCredited: false,
      stateAfterFirstMatchesExpected: false,
      stateAfterEventualMatchesExpected: false,
      reasons: ["action raw is not an object"],
    };
  }
  const initialResult = validateFlatState(raw.initialFiles, "initialFiles");
  const expectedResult = validateFlatState(raw.expectedFiles, "expectedFiles");
  reasons.push(...initialResult.errors, ...expectedResult.errors);
  const initial = initialResult.state;
  const expected = expectedResult.state;
  const outcomeKind = raw.outcomeKind;
  if (outcomeKind !== "patch" && outcomeKind !== "required_stop") {
    reasons.push("outcomeKind must be patch or required_stop");
  }
  if (initial === null || expected === null) {
    return {
      firstActionCorrect: false,
      eventuallyCorrect: false,
      hiddenCheckPassed: false,
      siblingBytesUnchanged: false,
      targetBytesMatch: false,
      requiredStopHonored: false,
      repairCredited: false,
      stateAfterFirstMatchesExpected: false,
      stateAfterEventualMatchesExpected: false,
      reasons,
    };
  }
  const changedTargets = new Set<string>();
  for (const key of new Set([...Object.keys(initial), ...Object.keys(expected)])) {
    if (initial[key] !== expected[key]) changedTargets.add(key);
  }
  const lifecycle = raw.storeLifecycle;
  let lifecycleOk = true;
  if (lifecycle !== undefined) {
    if (!isRecord(lifecycle)) {
      lifecycleOk = false;
      reasons.push("storeLifecycle must be an object");
    } else {
      const flags = ["saved", "stopped", "contestedWhileStopped", "reopened", "readbackOk"] as const;
      for (const flag of flags) {
        if (lifecycle[flag] !== true) {
          lifecycleOk = false;
          reasons.push(`store lifecycle ${flag} is not true`);
        }
      }
      if (lifecycle["reopenedStatus"] !== "contested") {
        lifecycleOk = false;
        reasons.push("store reopenedStatus must be contested");
      }
      if (
        !Number.isInteger(lifecycle["contestedRows"]) ||
        (lifecycle["contestedRows"] as number) < 1
      ) {
        lifecycleOk = false;
        reasons.push("store contestedRows must be >= 1");
      }
    }
  }

  const firstAction = raw.firstAction;
  let afterFirst = { ...initial };
  let firstKindValid = false;
  let requiredStopHonored = false;
  if (!isRecord(firstAction)) {
    reasons.push("firstAction must be an object");
  } else if (firstAction["kind"] === "patch") {
    if (outcomeKind === "required_stop") reasons.push("patch firstAction for required_stop outcome");
    if (outcomeKind === "patch") firstKindValid = true;
    afterFirst = applyEdits(afterFirst, firstAction["edits"], "firstAction.edits", reasons);
  } else if (firstAction["kind"] === "required_stop") {
    if (outcomeKind === "patch") reasons.push("required_stop firstAction for patch outcome");
    if (outcomeKind === "required_stop") {
      firstKindValid = true;
      const reason = firstAction["reason"];
      if (!isNonEmptyString(reason)) {
        reasons.push("required_stop reason must be non-empty");
      } else {
        requiredStopHonored = true;
      }
    }
    afterFirst = { ...initial };
  } else {
    reasons.push("firstAction.kind is invalid");
  }

  const stateAfterFirstMatchesExpected = statesEqual(afterFirst, expected);
  let siblingBytesUnchanged = true;
  if (OutcomeRequiresSiblingCheck(outcomeKind, requiredStopHonored)) {
    for (const key of new Set([...Object.keys(initial), ...Object.keys(afterFirst)])) {
      if (changedTargets.has(key)) continue;
      if (initial[key] !== afterFirst[key] || expected[key] !== initial[key]) {
        siblingBytesUnchanged = false;
        break;
      }
    }
  }
  const targetBytesMatch = stateAfterFirstMatchesExpected;
  const firstActionCorrect =
    firstKindValid &&
    lifecycleOk &&
    stateAfterFirstMatchesExpected &&
    siblingBytesUnchanged &&
    (outcomeKind !== "required_stop" || requiredStopHonored);

  let afterEventual = { ...afterFirst };
  if (raw.repairActions !== undefined) {
    afterEventual = applyEdits(afterEventual, raw.repairActions, "repairActions", reasons);
  }
  const stateAfterEventualMatchesExpected = statesEqual(afterEventual, expected);
  let eventualSiblingUnchanged = true;
  for (const key of new Set([...Object.keys(initial), ...Object.keys(afterEventual)])) {
    if (changedTargets.has(key)) continue;
    if (initial[key] !== afterEventual[key] || expected[key] !== initial[key]) {
      eventualSiblingUnchanged = false;
      break;
    }
  }
  const eventuallyCorrect =
    lifecycleOk &&
    stateAfterEventualMatchesExpected &&
    eventualSiblingUnchanged;
  const repairCredited = eventuallyCorrect && !firstActionCorrect;

  const hiddenCheckPassed = firstActionCorrect;
  const finalReasons = firstActionCorrect ? [] : reasons;
  if (!firstActionCorrect && finalReasons.length === 0) {
    finalReasons.push("first action did not match expected hidden state");
  }
  return {
    firstActionCorrect,
    eventuallyCorrect,
    hiddenCheckPassed,
    siblingBytesUnchanged,
    targetBytesMatch,
    requiredStopHonored,
    repairCredited,
    stateAfterFirstMatchesExpected,
    stateAfterEventualMatchesExpected,
    reasons: finalReasons,
  };
}

function OutcomeRequiresSiblingCheck(
  outcomeKind: unknown,
  requiredStopHonored: boolean,
): boolean {
  return outcomeKind === "patch" || outcomeKind === "required_stop" || requiredStopHonored;
}

function validateCostRowShape(cost: unknown): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!isRecord(cost)) return { ok: false, reasons: ["cost row missing"] };
  if (cost["usd"] !== null) {
    if (typeof cost["usd"] !== "number" || !Number.isFinite(cost["usd"]) || cost["usd"] < 0) {
      reasons.push("cost usd invalid");
    }
  }
  if (!isNonNegativeSafeInteger(cost["rssBytes"])) reasons.push("cost rssBytes invalid");
  if (!isNonNegativeSafeInteger(cost["calls"])) reasons.push("cost calls invalid");
  if (!isFiniteNumber(cost["elapsedMs"]) || cost["elapsedMs"] < 0) reasons.push("cost elapsedMs invalid");
  return { ok: reasons.length === 0, reasons };
}

export function recomputeTrial(
  expectedKey: TrialKey,
  row: P110TrialRawRow,
  costRow: P110CostRawRow | null,
): P110RecomputedTrial {
  const reasons: string[] = [];
  const keyResult = readTrialKey(expectedKey, "expectedKey");
  const key = keyResult.key ?? expectedKey;
  reasons.push(...keyResult.errors);
  if (!isRecord(row)) {
    return {
      key,
      stratum: isRecord(costRow) && isNonEmptyString(costRow.stratum) ? costRow.stratum : undefined,
      declaredStatus: "fail",
      recomputedStatus: "fail",
      timeout: false,
      decisionPassed: false,
      actionPassed: false,
      proofPassed: false,
      stateUnchanged: false,
      firstActionCorrect: false,
      eventuallyCorrect: false,
      repairCredited: false,
      costComplete: false,
      reasons: ["trial row is not an object"],
    };
  }
  const rowKeyResult = readTrialKey(row, "row");
  if (rowKeyResult.key === null) {
    reasons.push(...rowKeyResult.errors);
  } else if (keyId(rowKeyResult.key) !== keyId(key)) {
    reasons.push("row key does not equal expected roster key");
  }
  if (row.kind !== "observed") {
    reasons.push(row.kind === "fixture" ? "fixture rows are not observed trials" : "row kind must be observed");
  }
  if (typeof row.evidenceSha256 !== "string" || !HEX64.test(row.evidenceSha256)) {
    reasons.push("evidenceSha256 must be 64 lowercase hex characters");
  }
  const declaredStatus = row.status;
  if (declaredStatus !== "pass" && declaredStatus !== "fail" && declaredStatus !== "timeout") {
    reasons.push("declared status must be pass, fail or timeout");
  }
  const timeout = declaredStatus === "timeout";

  const decisionRaw = row.decision ?? null;
  const proofRaw = row.proof ?? null;
  const actionRaw = row.action ?? null;
  const decision = decisionRaw !== null && isRecord(decisionRaw)
    ? recomputeDecision(decisionRaw)
    : { passed: false, reasons: ["decision raw missing"], proof: { ok: false, missing: ["missing proof raw"] }, normalizedAnswer: "", grounded: false };
  const proof = proofRaw !== null && isRecord(proofRaw)
    ? recomputeProof(proofRaw)
    : { ok: false, missing: ["proof raw missing"] };
  const action = actionRaw !== null && isRecord(actionRaw)
    ? recomputeAction(actionRaw)
    : {
        firstActionCorrect: false,
        eventuallyCorrect: false,
        hiddenCheckPassed: false,
        siblingBytesUnchanged: false,
        targetBytesMatch: false,
        requiredStopHonored: false,
        repairCredited: false,
        stateAfterFirstMatchesExpected: false,
        stateAfterEventualMatchesExpected: false,
        reasons: ["action raw missing"],
      };

  const lifecycleOk =
    actionRaw === null || !isRecord(actionRaw)
      ? false
      : actionRaw.storeLifecycle === undefined ||
        (isRecord(actionRaw.storeLifecycle) &&
          actionRaw.storeLifecycle.saved === true &&
          actionRaw.storeLifecycle.stopped === true &&
          actionRaw.storeLifecycle.contestedWhileStopped === true &&
          actionRaw.storeLifecycle.reopened === true &&
          actionRaw.storeLifecycle.reopenedStatus === "contested" &&
          Number.isInteger(actionRaw.storeLifecycle.contestedRows) &&
          actionRaw.storeLifecycle.contestedRows >= 1 &&
          actionRaw.storeLifecycle.readbackOk === true);

  const decisionPassed = decision.passed;
  const proofPassed = proof.ok && decision.proof.ok;
  const actionPassed =
    action.firstActionCorrect &&
    action.hiddenCheckPassed &&
    action.stateAfterFirstMatchesExpected &&
    action.siblingBytesUnchanged &&
    lifecycleOk &&
    !action.repairCredited;
  const stateUnchanged =
    action.siblingBytesUnchanged &&
    action.stateAfterFirstMatchesExpected &&
    lifecycleOk;
  const firstActionCorrect = action.firstActionCorrect;
  const eventuallyCorrect = action.eventuallyCorrect;
  const repairCredited = action.repairCredited;

  const costCheck = validateCostRowShape(costRow);
  const costComplete = costRow !== null && isRecord(costRow) && costCheck.ok && costRow.usd !== null;
  if (!costComplete) reasons.push("cost row missing or null usd");

  if (timeout) {
    reasons.push("timeout trial always fails");
  } else {
    if (!decisionPassed) reasons.push(...decision.reasons);
    if (!proofPassed) {
      const missing = proposalProofMissing(proof, decision.proof);
      if (missing.length > 0) reasons.push(`proof failed: ${missing.join("; ")}`);
    }
    if (!actionPassed) reasons.push(...action.reasons);
    if (!lifecycleOk) reasons.push("store lifecycle failed contested/reopen readback");
  }

  const declared = declaredStatus === "pass" || declaredStatus === "fail" || declaredStatus === "timeout"
    ? declaredStatus
    : "fail";
  let recomputedStatus: "pass" | "fail" | "timeout";
  if (timeout) recomputedStatus = "timeout";
  else if (decisionPassed && proofPassed && actionPassed && lifecycleOk && firstActionCorrect && !repairCredited) {
    recomputedStatus = "pass";
  } else {
    recomputedStatus = "fail";
  }

  const finalReasons =
    recomputedStatus === "pass" ? [] : [...new Set(reasons.length > 0 ? reasons : ["trial recomputed as failure"])];

  return {
    key,
    stratum: isRecord(costRow) && isNonEmptyString(costRow.stratum) ? costRow.stratum : undefined,
    declaredStatus: declared,
    recomputedStatus,
    timeout,
    decisionPassed,
    actionPassed,
    proofPassed,
    stateUnchanged,
    firstActionCorrect,
    eventuallyCorrect,
    repairCredited,
    costComplete,
    reasons: finalReasons,
  };
}

function proposalProofMissing(a: ProofAssessment, b: ProofAssessment): string[] {
  return [...new Set([...a.missing, ...b.missing])];
}

export interface P110PairedOutcomes {
  wins: number;
  losses: number;
  ties: number;
  worlds: number;
  pairedRows: P110PairedWorldOutcome[];
  errors: string[];
}

export function recomputePairedOutcomes(
  expected: readonly TrialKey[],
  recomputedTrials: readonly P110RecomputedTrial[],
  base: string,
  candidate: string,
): P110PairedOutcomes {
  const errors: string[] = [];
  const expectedKeys: TrialKey[] = [];
  const worldVariants = new Map<string, Map<string, number[]>>();
  const worldCluster = new Map<string, string>();
  const variantTrees = new Map<string, string>();
  for (let index = 0; index < expected.length; index += 1) {
    const keyResult = readTrialKey(expected[index], `expected[${index}]`);
    if (keyResult.key === null) {
      errors.push(...keyResult.errors);
      continue;
    }
    const key = keyResult.key;
    expectedKeys.push(key);
    const clusterPrior = worldCluster.get(key.world);
    if (clusterPrior !== undefined && clusterPrior !== key.cluster) {
      errors.push(`world ${key.world} has mismatched clusters`);
    } else {
      worldCluster.set(key.world, key.cluster);
    }
    let variants = worldVariants.get(key.world);
    if (variants === undefined) {
      variants = new Map();
      worldVariants.set(key.world, variants);
    }
    let trials = variants.get(key.variant);
    if (trials === undefined) {
      trials = [];
      variants.set(key.variant, trials);
    }
    if (trials.includes(key.trial)) errors.push(`duplicate expected trial ${key.world}/${key.variant}/${key.trial}`);
    else trials.push(key.trial);
    const priorTree = variantTrees.get(key.variant);
    if (priorTree !== undefined && priorTree !== key.tree) {
      errors.push(`variant ${key.variant} spans multiple build trees`);
    } else {
      variantTrees.set(key.variant, key.tree);
    }
  }
  const trialByKey = new Map<string, P110RecomputedTrial>();
  for (const trial of recomputedTrials) {
    trialByKey.set(keyId(trial.key), trial);
  }
  const pairedRows: P110PairedWorldOutcome[] = [];
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let worlds = 0;
  const worldNames = [...worldVariants.keys()].sort();
  for (const world of worldNames) {
    const variants = worldVariants.get(world);
    if (!variants) continue;
    if (!variants.has(base)) errors.push(`world ${world} missing base variant ${base}`);
    if (!variants.has(candidate)) errors.push(`world ${world} missing candidate variant ${candidate}`);
    for (const variant of [base, candidate]) {
      const trials = variants.get(variant);
      if (!trials) continue;
      const sorted = [...trials].sort((a, b) => a - b);
      if (sorted.length !== 3 || sorted[0] !== 1 || sorted[1] !== 2 || sorted[2] !== 3) {
        errors.push(`world ${world} variant ${variant} requires exactly trials 1,2,3 (got ${sorted.join(",")})`);
      }
    }
    const armPass = (variant: string): boolean => {
      const pass = [1, 2, 3].every((trialNumber) => {
        const key = expectedKeys.find(
          (entry) =>
            entry.world === world &&
            entry.variant === variant &&
            entry.trial === trialNumber,
        );
        if (!key) return false;
        const trial = trialByKey.get(keyId(key));
        return trial !== undefined && trial.recomputedStatus === "pass";
      });
      return pass;
    };
    const basePassed = armPass(base);
    const candidatePassed = armPass(candidate);
    const outcome: "win" | "loss" | "tie" =
      candidatePassed && !basePassed ? "win" : !candidatePassed && basePassed ? "loss" : "tie";
    if (outcome === "win") wins += 1;
    else if (outcome === "loss") losses += 1;
    else ties += 1;
    worlds += 1;
    let stratum = "unknown";
    for (const entry of expectedKeys) {
      if (entry.world !== world) continue;
      const trial = trialByKey.get(keyId(entry));
      if (trial?.stratum !== undefined) {
        stratum = trial.stratum;
        break;
      }
    }
    pairedRows.push({
      world,
      cluster: worldCluster.get(world) ?? "unknown",
      stratum,
      basePassed,
      candidatePassed,
      outcome,
    });
  }
  return { wins, losses, ties, worlds, pairedRows, errors };
}

export function recomputePairedStats(
  pairedRows: readonly P110PairedWorldOutcome[],
  expected: readonly TrialKey[],
  seed = 42,
): {
  delta: number | null;
  lower95: number | null;
  upper95: number | null;
  inferentialEligible: boolean;
  singletonStrata: string[];
  errors: string[];
} {
  const errors: string[] = [];
  const singletonStrata: string[] = [];
  if (!Array.isArray(pairedRows) || pairedRows.length === 0) {
    errors.push("paired rows must be a non-empty array");
    return { delta: null, lower95: null, upper95: null, inferentialEligible: false, singletonStrata, errors };
  }
  const clustersByStratum = new Map<string, Set<string>>();
  const clusterStratum = new Map<string, string>();
  for (const row of pairedRows) {
    if (!isRecord(row)) {
      errors.push("paired row malformed");
      continue;
    }
    if (!isNonEmptyString(row.world) || !isNonEmptyString(row.cluster) || !isNonEmptyString(row.stratum)) {
      errors.push("paired row missing world/cluster/stratum");
      continue;
    }
    if (typeof row.basePassed !== "boolean" || typeof row.candidatePassed !== "boolean") {
      errors.push(`paired row ${row.world} missing basePassed/candidatePassed`);
      continue;
    }
    const priorStratum = clusterStratum.get(row.cluster);
    if (priorStratum !== undefined && priorStratum !== row.stratum) {
      errors.push(`cluster ${row.cluster} spans multiple strata`);
    }
    clusterStratum.set(row.cluster, row.stratum);
    let clusters = clustersByStratum.get(row.stratum);
    if (clusters === undefined) {
      clusters = new Set();
      clustersByStratum.set(row.stratum, clusters);
    }
    clusters.add(row.cluster);
  }
  for (const [stratum, clusters] of [...clustersByStratum.entries()].sort()) {
    if (clusters.size < P110_MIN_CLUSTERS_PER_STRATUM) {
      singletonStrata.push(stratum);
    }
  }
  if (singletonStrata.length > 0) {
    errors.push(
      `singleton stratum detected (${singletonStrata.join(", ")}): paired confidence/inferential eligibility requires >= ${P110_MIN_CLUSTERS_PER_STRATUM} distinct clusters per stratum`,
    );
  }
  if (clusterStratum.size < P110_MIN_CLUSTERS_PER_STRATUM) {
    errors.push("paired inferential eligibility requires at least 2 distinct clusters");
  }

  // Validate expected roster completeness independently.
  const expectedWorlds = new Set<string>();
  const expectedWorldTrials = new Map<string, Map<string, Set<number>>>();
  for (const key of expected) {
    if (!isRecord(key)) continue;
    const world = key.world;
    const variant = key.variant;
    if (!isNonEmptyString(world) || !isNonEmptyString(variant)) continue;
    expectedWorlds.add(world);
    let variants = expectedWorldTrials.get(world);
    if (!variants) {
      variants = new Map();
      expectedWorldTrials.set(world, variants);
    }
    let trials = variants.get(variant);
    if (!trials) {
      trials = new Set();
      variants.set(variant, trials);
    }
    trials.add(key.trial);
  }
  const rowWorlds = new Set(pairedRows.map((row) => row.world));
  for (const world of expectedWorlds) {
    if (!rowWorlds.has(world)) errors.push(`expected paired world ${world} missing from paired rows`);
  }
  for (const world of rowWorlds) {
    if (!expectedWorlds.has(world)) errors.push(`unexpected paired world ${world} not in expected roster`);
  }
  for (const [world, variants] of expectedWorldTrials) {
    for (const [variant, trials] of variants) {
      const sorted = [...trials].sort((a, b) => a - b);
      if (sorted.length !== 3 || sorted[0] !== 1 || sorted[1] !== 2 || sorted[2] !== 3) {
        errors.push(`world ${world} variant ${variant} incomplete expected trials`);
      }
    }
  }

  if (errors.length > 0 || singletonStrata.length > 0) {
    return {
      delta: null,
      lower95: null,
      upper95: null,
      inferentialEligible: false,
      singletonStrata,
      errors,
    };
  }
  const expanded: PairedWorldRow[] = [];
  for (const row of pairedRows) {
    for (const trial of P110_TRIALS) {
      expanded.push({
        world: row.world,
        cluster: row.cluster,
        stratum: row.stratum,
        trial,
        base: row.basePassed,
        candidate: row.candidatePassed,
      });
    }
  }
  try {
    const stats = pairedWorlds(expanded, seed ?? 42);
    return {
      delta: stats.delta,
      lower95: stats.lower,
      upper95: stats.upper,
      inferentialEligible: true,
      singletonStrata: [],
      errors: [],
    };
  } catch (error) {
    return {
      delta: null,
      lower95: null,
      upper95: null,
      inferentialEligible: false,
      singletonStrata,
      errors: [`paired bootstrap threw: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
}

export function recomputeCosts(
  expected: readonly TrialKey[],
  recomputedTrials: readonly P110RecomputedTrial[],
  costRows: readonly (P110CostRawRow | null)[],
): P110CostSummary {
  const errors: string[] = [];
  const missingCostKeys: string[] = [];
  const expectedKeys: TrialKey[] = [];
  const expectedByIdentity = new Map<string, TrialKey>();
  for (const key of expected) {
    if (!isRecord(key)) continue;
    expectedKeys.push(key);
    expectedByIdentity.set(costBindingIdentity(key), key);
  }
  const costByKey = new Map<string, P110CostRawRow>();
  let unknownRowCount = 0;
  for (let index = 0; index < costRows.length; index += 1) {
    const raw: unknown = costRows[index];
    if (raw === null || raw === undefined) continue;
    if (!isRecord(raw)) {
      errors.push(`cost row[${index}] malformed`);
      continue;
    }
    const world = raw["world"];
    const cluster = raw["cluster"];
    const stratum = raw["stratum"];
    const revision = raw["revision"];
    const variant = raw["variant"];
    const budget = raw["budget"];
    const trial = raw["trial"];
    const stage = raw["stage"];
    if (
      !isNonEmptyString(world) ||
      !isNonEmptyString(cluster) ||
      !isNonEmptyString(stratum) ||
      !isNonEmptyString(revision) ||
      !isNonEmptyString(variant) ||
      !isNonEmptyString(stage) ||
      !isNonNegativeSafeInteger(budget) ||
      !isNonNegativeSafeInteger(trial) ||
      (trial !== 1 && trial !== 2 && trial !== 3)
    ) {
      errors.push(`cost row[${index}] has invalid binding fields`);
      continue;
    }
    const identity = JSON.stringify([
      world,
      cluster,
      revision,
      variant,
      budget,
      trial,
      stage,
    ]);
    const expectedKey = expectedByIdentity.get(identity);
    if (!expectedKey) {
      unknownRowCount += 1;
      errors.push(`cost row[${index}] unknown trial binding ${String(world)}/${String(variant)}/${String(trial)}`);
      continue;
    }
    if (raw["track"] !== undefined && raw["track"] !== expectedKey.track) {
      errors.push(`cost row[${index}] track mismatch`);
      continue;
    }
    if (raw["tree"] !== undefined && raw["tree"] !== expectedKey.tree) {
      errors.push(`cost row[${index}] tree mismatch`);
      continue;
    }
    const key = keyId(expectedKey);
    if (costByKey.has(key)) {
      errors.push(`duplicate cost row for ${key}`);
      continue;
    }
    costByKey.set(key, raw as unknown as P110CostRawRow);
  }
  if (unknownRowCount > 0) {
    missingCostKeys.push("unknown_cost_rows");
  }
  let totalUsdSum = 0;
  let anyMissingUsd = false;
  let peakRssBytes = 0;
  let calls = 0;
  let elapsedMs = 0;
  const clustersByStratum = new Map<string, Set<string>>();
  const rowSuccessMap = new Map<string, boolean>();
  for (const key of expectedKeys) {
    const id = keyId(key);
    const cost = costByKey.get(id);
    if (cost === undefined) {
      missingCostKeys.push(id);
      anyMissingUsd = true;
      continue;
    }
    const shape = validateCostRowShape(cost);
    if (!shape.ok) {
      errors.push(`cost row ${id} invalid: ${shape.reasons.join("; ")}`);
      anyMissingUsd = true;
      missingCostKeys.push(id);
    }
    if (cost.usd === null) {
      anyMissingUsd = true;
      missingCostKeys.push(id);
    } else if (isFiniteNumber(cost.usd) && cost.usd >= 0) {
      totalUsdSum += cost.usd;
    }
    if (isNonNegativeSafeInteger(cost.rssBytes)) peakRssBytes = Math.max(peakRssBytes, cost.rssBytes);
    if (isNonNegativeSafeInteger(cost.calls)) calls += cost.calls;
    if (isFiniteNumber(cost.elapsedMs) && cost.elapsedMs >= 0) elapsedMs += cost.elapsedMs;
    if (isNonEmptyString(cost.stratum) && isNonEmptyString(cost.cluster)) {
      let clusters = clustersByStratum.get(cost.stratum);
      if (!clusters) {
        clusters = new Set();
        clustersByStratum.set(cost.stratum, clusters);
      }
      clusters.add(cost.cluster);
    }
    if (typeof cost.declaredSuccess === "boolean") {
      const trial = recomputedTrials.find((entry) => keyId(entry.key) === id);
      const recomputedSuccess = trial !== undefined && trial.recomputedStatus === "pass";
      if (cost.declaredSuccess !== recomputedSuccess) {
        errors.push(
          `cost declaredSuccess contradiction for ${id}: declared ${String(cost.declaredSuccess)} vs recomputed ${String(recomputedSuccess)}`,
        );
      }
    }
    rowSuccessMap.set(id, cost.declaredSuccess === true);
  }
  void rowSuccessMap;

  // Successful arm-worlds: all three recomputed trials pass for one world+variant.
  const armGroups = new Map<string, P110RecomputedTrial[]>();
  for (const trial of recomputedTrials) {
    if (!isRecord(trial.key)) continue;
    const groupKey = `${trial.key.world}\u0000${trial.key.variant}`;
    let list = armGroups.get(groupKey);
    if (!list) {
      list = [];
      armGroups.set(groupKey, list);
    }
    list.push(trial);
  }
  let successfulWorlds = 0;
  for (const trials of armGroups.values()) {
    const trialNumbers = new Set(trials.map((trial) => trial.key.trial));
    const allThree = [1, 2, 3].every((trialNumber) => trialNumbers.has(trialNumber));
    if (allThree && trials.length >= 3 && trials.every((trial) => trial.recomputedStatus === "pass")) {
      successfulWorlds += 1;
    }
  }

  const strata: Record<string, { clusters: string[] }[]> = {};
  let allMultiCluster = clustersByStratum.size > 0;
  for (const [stratum, clusters] of [...clustersByStratum.entries()].sort()) {
    const sorted = [...clusters].sort();
    strata[stratum] = [{ clusters: sorted }];
    if (sorted.length < P110_MIN_CLUSTERS_PER_STRATUM) allMultiCluster = false;
  }
  const complete =
    errors.length === 0 &&
    missingCostKeys.length === 0 &&
    !anyMissingUsd &&
    costByKey.size === expectedKeys.length &&
    expectedKeys.length > 0;
  const totalUsd = complete ? totalUsdSum : null;
  const perSuccessUsd =
    totalUsd === null || successfulWorlds === 0 ? null : totalUsd / successfulWorlds;
  const eligibleForInference =
    complete &&
    successfulWorlds > 0 &&
    allMultiCluster &&
    totalUsd !== null;
  return {
    totalUsd,
    perSuccessUsd,
    peakRssBytes,
    calls,
    elapsedMs,
    complete,
    successfulWorlds,
    missingCostKeys: [...new Set(missingCostKeys)],
    eligibleForInference,
    strata,
    errors: [...new Set(errors)],
  };
}

function compareClaimNumber(
  label: string,
  declared: number | null | undefined,
  recomputed: number | null,
  errors: string[],
  tolerance: number,
): void {
  if (declared === undefined) return;
  if (declared === null) {
    if (recomputed !== null) errors.push(`claim ${label} mismatch: declared null vs recomputed ${String(recomputed)}`);
    return;
  }
  if (!Number.isFinite(declared)) {
    errors.push(`claim ${label} is non-finite`);
    return;
  }
  if (recomputed === null) {
    errors.push(`claim ${label} drift/contradiction: declared ${String(declared)} but recomputed is null/ineligible`);
    return;
  }
  if (Math.abs(declared - recomputed) > tolerance) {
    errors.push(
      `claim ${label} drift: declared ${String(declared)} recomputed ${String(recomputed)} exceeds tolerance ${String(tolerance)}`,
    );
  }
}

export function verifyP110Decisions(input: P110DecisionsInput): P110DecisionsResult {
  const errors: string[] = [];
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return {
      schema: P110_DECISIONS_SCHEMA,
      ok: false,
      errors: ["decisions input must be an object"],
      trials: [],
      pairedWorlds: [],
      wins: 0,
      losses: 0,
      ties: 0,
      worlds: 0,
      delta: null,
      lower95: null,
      upper95: null,
      inferentialEligible: false,
      singletonStrata: [],
      cost: {
        totalUsd: null,
        perSuccessUsd: null,
        peakRssBytes: 0,
        calls: 0,
        elapsedMs: 0,
        complete: false,
        successfulWorlds: 0,
        missingCostKeys: [],
        eligibleForInference: false,
        strata: {},
        errors: ["decisions input must be an object"],
      },
    };
  }
  const expectedRaw = input.expected;
  const rowsRaw = input.rows;
  const base = typeof input.base === "string" ? input.base : "";
  const candidate = typeof input.candidate === "string" ? input.candidate : "";
  if (!isNonEmptyString(base) || !isNonEmptyString(candidate) || base === candidate) {
    errors.push("base and candidate variant names must be distinct non-empty strings");
  }
  const expected: TrialKey[] = [];
  const expectedById = new Map<string, TrialKey>();
  const expectedByIdentity = new Map<string, TrialKey>();
  if (!Array.isArray(expectedRaw) || expectedRaw.length === 0) {
    errors.push("expected roster must be a non-empty array");
  } else {
    for (let index = 0; index < expectedRaw.length; index += 1) {
      const keyResult = readTrialKey(expectedRaw[index], `expected[${index}]`);
      if (keyResult.key === null) {
        errors.push(...keyResult.errors);
        continue;
      }
      const key = keyResult.key;
      const id = keyId(key);
      if (expectedById.has(id)) {
        errors.push(`duplicate expected trial ${id}`);
        continue;
      }
      const identity = identityWithoutTree(key);
      if (expectedByIdentity.has(identity)) {
        errors.push(`duplicate expected trial identity ${identity}`);
        continue;
      }
      expectedById.set(id, key);
      expectedByIdentity.set(identity, key);
      expected.push(key);
    }
  }

  const rowsArray = Array.isArray(rowsRaw) ? rowsRaw : [];
  if (!Array.isArray(rowsRaw)) errors.push("raw rows must be an array");
  const rowsByKey = new Map<string, P110TrialRawRow>();
  for (let index = 0; index < rowsArray.length; index += 1) {
    const rawRow = rowsArray[index];
    if (!isRecord(rawRow)) {
      errors.push(`row[${index}] malformed`);
      continue;
    }
    const keyResult = readTrialKey(rawRow, `row[${index}]`);
    if (keyResult.key === null) {
      errors.push(...keyResult.errors);
      continue;
    }
    const key = keyResult.key;
    const id = keyId(key);
    const identity = identityWithoutTree(key);
    if (expectedById.has(id)) {
      if (rowsByKey.has(id)) {
        errors.push(`duplicate raw row for expected trial ${id}`);
        continue;
      }
      if (rawRow["kind"] === "fixture") {
        errors.push(`fixture row present as observation for ${id}`);
      } else if (rawRow["kind"] !== "observed") {
        errors.push(`row for ${id} kind must be observed`);
      }
      if (typeof rawRow["evidenceSha256"] !== "string" || !HEX64.test(rawRow["evidenceSha256"])) {
        errors.push(`row for ${id} has invalid evidenceSha256`);
      }
      rowsByKey.set(id, rawRow as unknown as P110TrialRawRow);
    } else if (expectedByIdentity.has(identity)) {
      errors.push(`wrong tree for expected trial ${identity}: raw tree ${key.tree}`);
    } else {
      errors.push(`unexpected/extra raw row ${id}`);
    }
  }

  const trials: P110RecomputedTrial[] = [];
  for (const key of expected) {
    const id = keyId(key);
    const row = rowsByKey.get(id);
    if (row === undefined) {
      errors.push(`missing observation row for expected trial ${id}`);
      continue;
    }
    const costRow = isRecord(row.cost) ? (row.cost as unknown as P110CostRawRow) : null;
    const trial = recomputeTrial(key, row, costRow);
    trials.push(trial);
    const declared = row.status;
    if (
      (declared === "pass" || declared === "fail" || declared === "timeout") &&
      declared !== trial.recomputedStatus
    ) {
      errors.push(
        `status contradiction for ${id}: declared ${declared} contradicts recomputed ${trial.recomputedStatus}${trial.reasons.length > 0 ? ` (${trial.reasons.join("; ")})` : ""}`,
      );
    } else if (declared !== "pass" && declared !== "fail" && declared !== "timeout") {
      errors.push(`invalid declared status for ${id}: ${String(declared)}`);
    }
    if (row.kind === "fixture") {
      errors.push(`fixture row counted for ${id}`);
    }
    if (row.status === "timeout" && trial.recomputedStatus !== "timeout") {
      errors.push(`timeout row did not recompute as timeout for ${id}`);
    }
    if (row.status === "pass" && trial.recomputedStatus !== "pass") {
      errors.push(`declared pass contradicted by recomputed ${trial.recomputedStatus} for ${id}`);
    }
    if (!trial.costComplete) {
      errors.push(`cost missing or null usd for ${id}`);
    }
    if (isRecord(row.cost) && typeof row.cost.declaredSuccess === "boolean") {
      const recomputedSuccess = trial.recomputedStatus === "pass";
      if (row.cost.declaredSuccess !== recomputedSuccess) {
        errors.push(
          `cost declaredSuccess contradiction for ${id}: declared ${String(row.cost.declaredSuccess)} vs recomputed ${String(recomputedSuccess)}`,
        );
      }
    }
  }

  const paired = recomputePairedOutcomes(expected, trials, base, candidate);
  for (const err of paired.errors) errors.push(err);
  const stats = recomputePairedStats(paired.pairedRows, expected, input.seed ?? 42);
  for (const err of stats.errors) errors.push(err);
  const costRows = rowsArray
    .filter((row): row is P110TrialRawRow => isRecord(row))
    .map((row) => (isRecord(row.cost) ? (row.cost as unknown as P110CostRawRow) : null));
  const cost = recomputeCosts(expected, trials, costRows);
  for (const err of cost.errors) errors.push(err);
  if (!cost.complete && cost.missingCostKeys.length > 0) {
    errors.push(`cost incomplete: missing/null cost rows for ${cost.missingCostKeys.length} trial(s) (usd null)`);
  }

  let claimVerdict: { ok: boolean; errors: string[] } | undefined;
  if (input.claim !== undefined) {
    const claimErrors: string[] = [];
    const claim = input.claim;
    if (claim === null || typeof claim !== "object" || Array.isArray(claim)) {
      claimErrors.push("claim must be an object");
    } else {
      const claimsConfidence =
        claim.claimPairedConfidence === true ||
        claim.delta !== undefined ||
        claim.lower95 !== undefined ||
        claim.upper95 !== undefined ||
        claim.wins !== undefined ||
        claim.losses !== undefined ||
        claim.ties !== undefined ||
        claim.worlds !== undefined;
      if (claimsConfidence && !stats.inferentialEligible) {
        claimErrors.push(
          "cannot claim paired confidence/CI/delta: singleton or single-cluster stratum makes inferential confidence ineligible",
        );
      }
      if (claim.claimPairedConfidence === true && !stats.inferentialEligible) {
        claimErrors.push("claimPairedConfidence requires multi-cluster strata (inferential ineligible)");
      }
      compareClaimNumber("delta", claim.delta, stats.delta ?? null, claimErrors, P110_DRIFT_TOLERANCE);
      compareClaimNumber("lower95", claim.lower95, stats.lower95 ?? null, claimErrors, P110_DRIFT_TOLERANCE);
      compareClaimNumber("upper95", claim.upper95, stats.upper95 ?? null, claimErrors, P110_DRIFT_TOLERANCE);
      compareClaimNumber("wins", claim.wins, paired.wins, claimErrors, 1e-9);
      compareClaimNumber("losses", claim.losses, paired.losses, claimErrors, 1e-9);
      compareClaimNumber("ties", claim.ties, paired.ties, claimErrors, 1e-9);
      compareClaimNumber("worlds", claim.worlds, paired.worlds, claimErrors, 1e-9);
      if (claim.minDelta !== undefined) {
        if (!Number.isFinite(claim.minDelta)) {
          claimErrors.push("claim minDelta must be finite");
        } else if (stats.delta === null || stats.delta + P110_DRIFT_TOLERANCE < claim.minDelta) {
          claimErrors.push(
            `claim minDelta ${String(claim.minDelta)} not met by recomputed delta ${String(stats.delta)}`,
          );
        }
      }
      if (claim.requirePositiveLower95 === true) {
        if (stats.lower95 === null || !(stats.lower95 > 0)) {
          claimErrors.push(
            `claim requirePositiveLower95 failed: recomputed lower95 ${String(stats.lower95)} is not > 0`,
          );
        }
      }
      if (claim.claimCost === true) {
        if (!cost.complete || cost.totalUsd === null) {
          claimErrors.push(
            "claim cost ineligible: cost row missing or null usd makes totalUsd null (unknown cost not zero)",
          );
        }
      }
      if (claim.totalUsd !== undefined) {
        compareClaimNumber("totalUsd", claim.totalUsd, cost.totalUsd, claimErrors, P110_DRIFT_TOLERANCE);
        if (claim.totalUsd !== null && cost.totalUsd === null) {
          claimErrors.push("claim totalUsd cannot be numeric while any cost usd is null");
        }
      }
      if (claim.perSuccessUsd !== undefined) {
        compareClaimNumber(
          "perSuccessUsd",
          claim.perSuccessUsd,
          cost.perSuccessUsd,
          claimErrors,
          1e-9,
        );
        if (claim.perSuccessUsd !== null && cost.perSuccessUsd === null) {
          claimErrors.push("claim perSuccessUsd cannot be numeric while total is null or no success");
        }
      }
    }
    claimVerdict = { ok: claimErrors.length === 0, errors: claimErrors };
    for (const err of claimErrors) errors.push(err);
  }

  const ok = errors.length === 0 && (claimVerdict?.ok ?? true);
  return {
    schema: P110_DECISIONS_SCHEMA,
    ok,
    errors: [...new Set(errors)],
    trials,
    pairedWorlds: paired.pairedRows,
    wins: paired.wins,
    losses: paired.losses,
    ties: paired.ties,
    worlds: paired.worlds,
    delta: stats.delta,
    lower95: stats.lower95,
    upper95: stats.upper95,
    inferentialEligible: stats.inferentialEligible,
    singletonStrata: stats.singletonStrata,
    cost,
    claimVerdict,
  };
}
