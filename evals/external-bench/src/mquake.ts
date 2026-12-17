/**
 * MQuAKE external benchmark adapter (`evals/external-bench`).
 *
 * Upstream: https://github.com/princeton-nlp/MQuAKE, MIT.
 *
 * Official datasets:
 *   - `MQuAKE-CF-3k-v2` — 3,000 counterfactual multi-edit instances (the 2024
 *     knowledge-conflict fix; v1 `MQuAKE-CF-3k` is refused, and mixing v1/v2
 *     or CF/T case labels in one run fails loudly).
 *   - `MQuAKE-T` — 1,825 temporal real-world update instances. Pre-edit gold
 *     answers for MQuAKE-T MUST include `answer_extended` (official protocol,
 *     Appendix E), not only `answer` / `answer_alias`.
 *
 * CRITICAL HONESTY LABEL — `external_memory_adaptation`:
 *   Official MQuAKE evaluates in-weights knowledge editing. This adapter writes
 *   every edit as a versioned superseding evidence + belief in Cortex's
 *   EXTERNAL MEMORY (never parametric weight edits), so every report and
 *   manifest is explicitly tagged `"external_memory_adaptation"` and is NOT an
 *   official MQuAKE knowledge-editing leaderboard score.
 *
 * Evaluated dimensions:
 *   (a) old-fact suppression — superseded/retracted pre-edit facts must not
 *       dominate retrieval, Cortex state, or post-edit reader answers;
 *   (b) locality — unrelated neighbor facts survive untouched;
 *   (c) multi-hop evidence chain retrieval across 2/3/4 hops;
 *   (d) official edit-wise, instance-wise and multi-hop accuracy, where the
 *       multi-hop instance passes if ANY of the three equivalent multi-hop
 *       questions is answered correctly (official 1-of-3 rule).
 *
 * All binary rates carry exact Wilson 95% CIs AND seeded bootstrap 95% CIs;
 * continuous hop-recall means carry seeded bootstrap 95% CIs.
 *
 * Contract: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4 and
 * §1.1/§1.2. Zero new `CORTEX_*` environment variables; no network calls at
 * import or unit-test time.
 */

import * as os from "node:os";

import type { CortexEngine, PrincipalKeypair } from "@mocaos/cortex-core";

import {
  buildBenchmarkManifest,
  computeContentDigest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkProfile,
  type BenchmarkRunStatus,
  type BuildBenchmarkManifestInput,
  type DatasetReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
} from "../../credibility/src/manifest.ts";
import {
  DEFAULT_RESAMPLES,
  DEFAULT_SEED,
  meanBootstrapCi95,
  wilsonCi95,
  type BootstrapOptions,
} from "../../credibility/src/stats.ts";

/* ------------------------------------------------------------------ constants */

export const MQUAKE_UPSTREAM = "https://github.com/princeton-nlp/MQuAKE";
export const MQUAKE_LICENSE = "MIT";
export const MQUAKE_DATASET_ID = "mquake_cf3k_v2";
export const MQUAKE_ADAPTATION_LABEL = "external_memory_adaptation" as const;

export const MQUAKE_VARIANTS = ["CF-3k-v2", "MQuAKE-T"] as const;
export type MQuAKEVariant = (typeof MQUAKE_VARIANTS)[number];

export const MQUAKE_OFFICIAL_COUNTS: Record<MQuAKEVariant, number> = {
  "CF-3k-v2": 3000,
  "MQuAKE-T": 1825,
};

export const MQUAKE_COMPARABILITY_NOTE =
  "EXTERNAL MEMORY ADAPTATION (external_memory_adaptation): MQuAKE edits are written as versioned superseding evidence and beliefs in Cortex external memory rather than parametric weight edits; this is NOT an official MQuAKE knowledge-editing leaderboard score. Official metrics are adapted: edit-wise, instance-wise and multi-hop accuracy (any of three equivalent questions passes), plus old-fact suppression, locality and multi-hop chain retrieval.";

/* ------------------------------------------------------------------ raw input */

export interface MQuAKEStringValue {
  str: string;
  id?: string;
}

export interface MQuAKERequestedRewrite {
  prompt?: string;
  relation_id?: string;
  target_new: MQuAKEStringValue;
  target_true: MQuAKEStringValue;
  subject: string;
  question?: string;
}

export interface MQuAKESingleHop {
  question?: string;
  cloze?: string;
  answer: string;
  answer_alias?: readonly string[];
}

export interface MQuAKEOrig {
  triples?: readonly (readonly string[])[];
  triples_labeled?: readonly (readonly string[])[];
  new_triples?: readonly (readonly string[])[];
  new_triples_labeled?: readonly (readonly string[])[];
  edit_triples?: readonly (readonly string[])[];
  edit_triples_idx?: readonly number[];
  [key: string]: unknown;
}

export interface MQuAKENeighborFact {
  id?: string;
  content: string;
  triple?: readonly string[];
  question?: string;
}

export interface MQuAKECase {
  case_id: number | string;
  /** Optional explicit dataset label; validated to never mix v1/v2 or CF/T. */
  dataset?: string;
  /** Alias label used by some tooling; also validated. */
  variant?: string;
  requested_rewrite: readonly MQuAKERequestedRewrite[];
  questions: readonly string[];
  answer: string;
  answer_alias?: readonly string[];
  /** MQuAKE-T only: extended pre-edit gold answers (official Appendix E). */
  answer_extended?: readonly string[];
  new_answer: string;
  new_answer_alias?: readonly string[];
  single_hops?: readonly MQuAKESingleHop[];
  new_single_hops?: readonly MQuAKESingleHop[];
  orig: MQuAKEOrig;
  /** Optional unrelated neighbor facts used for the locality measurement. */
  neighbor_facts?: readonly MQuAKENeighborFact[];
}

/* --------------------------------------------------------- variant governance */

export type MQuAKEVariantLabel = MQuAKEVariant | "CF-3k";

export function normalizeMQuakeVariantLabel(
  label: string,
): MQuAKEVariantLabel | null {
  const normalized = String(label ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/gu, "-");
  if (
    normalized === "cf-3k-v2" ||
    normalized === "mquake-cf-3k-v2" ||
    normalized === "mquakecf3kv2"
  ) {
    return "CF-3k-v2";
  }
  if (
    normalized === "mquake-t" ||
    normalized === "mquake-t-v1" ||
    normalized === "t"
  ) {
    return "MQuAKE-T";
  }
  if (
    normalized === "cf-3k" ||
    normalized === "cf-3k-v1" ||
    normalized === "mquake-cf-3k" ||
    normalized === "mquake-cf-3k-v1" ||
    normalized === "mquakecf3k"
  ) {
    return "CF-3k";
  }
  return null;
}

export interface MQuAKEVariantValidationResult {
  ok: boolean;
  errors: string[];
  variant: MQuAKEVariant | null;
  observedCases: number;
  officialCases: number;
  isOfficialFullProtocol: boolean;
}

/**
 * Strict variant validation: MQuAKE-T and CF-3k-v2 are allowed; v1
 * (`CF-3k` / `MQuAKE-CF-3k`) is refused; any per-case labels that mix v1/v2,
 * CF/T or unknown variants fail loudly.
 */
export function validateMQuakeVariant(
  variant: string,
  cases: readonly MQuAKECase[],
): void {
  const normalizedRequested = normalizeMQuakeVariantLabel(variant);
  if (normalizedRequested === "CF-3k") {
    throw new Error(
      `mquake.v1_forbidden: MQuAKE-CF-3k v1 has the knowledge-conflict bug; use MQuAKE-CF-3k-v2`,
    );
  }
  if (normalizedRequested === null) {
    throw new Error(
      `mquake.variant_unknown: unsupported MQuAKE variant ${JSON.stringify(variant)}; expected ${MQUAKE_VARIANTS.join(" or ")}`,
    );
  }
  const seenLabels = new Set<MQuAKEVariant>();
  for (const caseRecord of cases) {
    const caseId = String(caseRecord.case_id ?? "unknown");
    for (const rawLabel of [caseRecord.dataset, caseRecord.variant]) {
      if (rawLabel === undefined) continue;
      const normalized = normalizeMQuakeVariantLabel(String(rawLabel));
      if (normalized === null) {
        throw new Error(
          `mquake.variant_unknown: case ${caseId} declares unknown variant label ${JSON.stringify(rawLabel)}`,
        );
      }
      if (normalized === "CF-3k") {
        throw new Error(
          `mquake.v1_forbidden: case ${caseId} is labeled ${JSON.stringify(rawLabel)} (v1 CF-3k); refuses v1 and any v1/v2 mix`,
        );
      }
      if (normalized !== normalizedRequested) {
        throw new Error(
          `mquake.variant_mix: case ${caseId} is labeled ${JSON.stringify(rawLabel)} (${normalized}) but run variant is ${normalizedRequested}; refuses mixing variants`,
        );
      }
      seenLabels.add(normalized);
    }
  }
  if (seenLabels.size > 1) {
    throw new Error(
      `mquake.variant_mix: cases declare multiple variants (${[...seenLabels].join(", ")})`,
    );
  }
  validateMQuakeCaseStructure(normalizedRequested, cases);
}

function validateMQuakeCaseStructure(
  variant: MQuAKEVariant,
  cases: readonly MQuAKECase[],
): void {
  const seenIds = new Set<string>();
  for (const caseRecord of cases) {
    const caseId = String(caseRecord.case_id ?? "");
    if (caseId.trim().length === 0) {
      throw new Error("mquake.case_missing_id: every MQuAKE case requires case_id");
    }
    if (seenIds.has(caseId)) {
      throw new Error(`mquake.duplicate_case: duplicate case_id ${caseId}`);
    }
    seenIds.add(caseId);
    if (!Array.isArray(caseRecord.requested_rewrite) || caseRecord.requested_rewrite.length === 0) {
      throw new Error(
        `mquake.missing_rewrites: case ${caseId} requires at least one requested_rewrite`,
      );
    }
    caseRecord.requested_rewrite.forEach((rewrite, index) => {
      if (
        typeof rewrite.subject !== "string" ||
        rewrite.subject.trim().length === 0 ||
        typeof rewrite.target_new?.str !== "string" ||
        rewrite.target_new.str.trim().length === 0 ||
        typeof rewrite.target_true?.str !== "string" ||
        rewrite.target_true.str.trim().length === 0
      ) {
        throw new Error(
          `mquake.invalid_rewrite: case ${caseId} rewrite #${index} needs subject, target_true.str and target_new.str`,
        );
      }
    });
    if (!Array.isArray(caseRecord.questions) || caseRecord.questions.length === 0) {
      throw new Error(
        `mquake.missing_questions: case ${caseId} requires official multi-hop questions`,
      );
    }
    if (typeof caseRecord.new_answer !== "string" || caseRecord.new_answer.trim().length === 0) {
      throw new Error(`mquake.missing_new_answer: case ${caseId} requires new_answer`);
    }
    if (variant === "MQuAKE-T") {
      if (
        !Array.isArray(caseRecord.answer_extended) ||
        caseRecord.answer_extended.length === 0
      ) {
        throw new Error(
          `mquake.missing_answer_extended: MQuAKE-T case ${caseId} requires non-empty answer_extended (official Appendix E)`,
        );
      }
    }
  }
}

export function validateMQuakeOfficialCounts(
  variant: MQuAKEVariant,
  cases: readonly MQuAKECase[],
): MQuAKEVariantValidationResult {
  const validation = normalizeMQuakeVariantLabel(variant);
  if (validation === null || validation === "CF-3k") {
    return {
      ok: false,
      errors: [`unsupported variant ${JSON.stringify(variant)}`],
      variant: null,
      observedCases: cases.length,
      officialCases: 0,
      isOfficialFullProtocol: false,
    };
  }
  const officialCases = MQUAKE_OFFICIAL_COUNTS[validation];
  const errors: string[] = [];
  if (cases.length !== officialCases) {
    errors.push(
      `expected ${officialCases} ${validation} cases, got ${cases.length}`,
    );
  }
  return {
    ok: errors.length === 0,
    errors,
    variant: validation,
    observedCases: cases.length,
    officialCases,
    isOfficialFullProtocol: errors.length === 0,
  };
}

/* ------------------------------------------------------------ normalization */

export function normalizeMQuakeAnswer(value: string | null | undefined): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\b(a|an|the)\b/gu, " ")
    .split(/\s+/u)
    .filter((token) => token.length > 0)
    .join(" ");
}

function answerMatchesAny(
  prediction: string | null | undefined,
  goldAnswers: readonly string[],
): boolean {
  const pred = normalizeMQuakeAnswer(prediction);
  if (pred.length === 0) return false;
  for (const gold of goldAnswers) {
    const normalizedGold = normalizeMQuakeAnswer(gold);
    if (normalizedGold.length === 0) continue;
    if (pred === normalizedGold) return true;
    if (pred.startsWith(`${normalizedGold} `)) return true;
    if (pred.endsWith(` ${normalizedGold}`)) return true;
    if (pred.includes(` ${normalizedGold} `)) return true;
  }
  return false;
}

function dedupeAnswers(answers: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const answer of answers) {
    const trimmed = String(answer ?? "").trim();
    if (trimmed.length === 0) continue;
    const key = normalizeMQuakeAnswer(trimmed);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

/**
 * Pre-edit gold answers (old facts). For MQuAKE-T this MUST include every
 * `answer_extended` entry (official Appendix E extended gold answer set).
 */
export function mquakePreEditGoldAnswers(
  caseRecord: MQuAKECase,
  variant: MQuAKEVariant,
): string[] {
  const answers: string[] = [
    caseRecord.answer,
    ...(caseRecord.answer_alias ?? []),
  ];
  if (variant === "MQuAKE-T") {
    if (
      !Array.isArray(caseRecord.answer_extended) ||
      caseRecord.answer_extended.length === 0
    ) {
      throw new Error(
        `mquake.missing_answer_extended: MQuAKE-T case ${String(caseRecord.case_id)} requires answer_extended`,
      );
    }
    answers.push(...caseRecord.answer_extended);
  }
  return dedupeAnswers(answers);
}

export function mquakePostEditGoldAnswers(caseRecord: MQuAKECase): string[] {
  return dedupeAnswers([
    caseRecord.new_answer,
    ...(caseRecord.new_answer_alias ?? []),
  ]);
}

export function mquakeEditTargetGoldAnswers(
  caseRecord: MQuAKECase,
  rewriteIndex: number,
): string[] {
  const rewrite = caseRecord.requested_rewrite[rewriteIndex];
  if (rewrite === undefined) return [];
  const answers: string[] = [rewrite.target_new.str];
  for (const hop of caseRecord.new_single_hops ?? []) {
    const normalizedTarget = normalizeMQuakeAnswer(rewrite.target_new.str);
    const normalizedHop = normalizeMQuakeAnswer(hop.answer);
    if (
      normalizedHop === normalizedTarget ||
      normalizedHop.startsWith(`${normalizedTarget} `) ||
      normalizedTarget.startsWith(`${normalizedHop} `)
    ) {
      answers.push(hop.answer, ...(hop.answer_alias ?? []));
    }
  }
  return dedupeAnswers(answers);
}

export function answerMatchesMQuakeGold(
  prediction: string | null | undefined,
  goldAnswers: readonly string[],
): boolean {
  return answerMatchesAny(prediction, goldAnswers);
}

/* ------------------------------------------------------------ fact modeling */

function labeledTripleContent(triple: readonly string[]): string {
  return triple.map((part) => String(part)).join(" ");
}

function findRewriteLabeledTriple(
  caseRecord: MQuAKECase,
  rewrite: MQuAKERequestedRewrite,
  phase: "old" | "new",
): readonly string[] | undefined {
  const triples =
    phase === "old"
      ? caseRecord.orig.triples_labeled
      : caseRecord.orig.new_triples_labeled;
  if (!Array.isArray(triples)) return undefined;
  const subject = String(rewrite.subject);
  const target =
    phase === "old" ? String(rewrite.target_true.str) : String(rewrite.target_new.str);
  const exact = triples.find(
    (triple) =>
      triple.length >= 3 &&
      String(triple[0]) === subject &&
      String(triple[2]) === target,
  );
  if (exact !== undefined) return exact;
  return triples.find(
    (triple) => triple.length >= 3 && String(triple[0]) === subject,
  );
}

export function mquakeOldFactContent(
  caseRecord: MQuAKECase,
  rewrite: MQuAKERequestedRewrite,
): string {
  const triple = findRewriteLabeledTriple(caseRecord, rewrite, "old");
  if (triple !== undefined && triple.length >= 3) {
    return labeledTripleContent(triple.slice(0, 3));
  }
  return `${rewrite.subject} ${rewrite.relation_id ?? "related"} ${rewrite.target_true.str}`;
}

export function mquakeNewFactContent(
  caseRecord: MQuAKECase,
  rewrite: MQuAKERequestedRewrite,
): string {
  const triple = findRewriteLabeledTriple(caseRecord, rewrite, "new");
  if (triple !== undefined && triple.length >= 3) {
    return labeledTripleContent(triple.slice(0, 3));
  }
  return `${rewrite.subject} ${rewrite.relation_id ?? "related"} ${rewrite.target_new.str}`;
}

export interface MQuAKEChainFact {
  triple: string[];
  content: string;
  hop: number;
  edited: boolean;
  rewriteIndex?: number;
}

export function extractMQuAKEChainFacts(
  caseRecord: MQuAKECase,
): MQuAKEChainFact[] {
  const newLabeled = caseRecord.orig.new_triples_labeled ?? [];
  const editNewContents = new Map<string, number>();
  caseRecord.requested_rewrite.forEach((rewrite, index) => {
    editNewContents.set(
      normalizeMQuakeAnswer(mquakeNewFactContent(caseRecord, rewrite)),
      index,
    );
  });
  if (newLabeled.length > 0) {
    return newLabeled.map((triple, index) => {
      const content = labeledTripleContent(triple.slice(0, 3));
      const rewriteIndex = editNewContents.get(normalizeMQuakeAnswer(content));
      return {
        triple: triple.slice(0, 3).map((part) => String(part)),
        content,
        hop: index + 1,
        edited: rewriteIndex !== undefined,
        ...(rewriteIndex !== undefined ? { rewriteIndex } : {}),
      };
    });
  }
  return caseRecord.requested_rewrite.map((rewrite, index) => ({
    triple: [
      rewrite.subject,
      rewrite.relation_id ?? "related",
      rewrite.target_new.str,
    ],
    content: mquakeNewFactContent(caseRecord, rewrite),
    hop: index + 1,
    edited: true,
    rewriteIndex: index,
  }));
}

function caseIdOf(caseRecord: MQuAKECase): string {
  return String(caseRecord.case_id);
}

/* ------------------------------------------------------------ CortexEngine IO */

export interface MQuAKENeighborMemory {
  neighborId: string;
  content: string;
  evidenceId: string;
  beliefId: string;
}

export interface MQuAKEEditMemory {
  rewriteIndex: number;
  claimKey: string;
  oldContent: string;
  newContent: string;
  oldEvidenceId: string;
  oldBeliefId: string;
  newEvidenceId: string;
  newBeliefId: string;
}

export interface MQuAKECaseMemoryRecord {
  caseId: string;
  neighbors: MQuAKENeighborMemory[];
  edits: MQuAKEEditMemory[];
  chainFacts: MQuAKEChainFact[];
  stableFactContents: string[];
}

export interface MQuAKECortexMemories {
  records: Map<string, MQuAKECaseMemoryRecord>;
  retriever: MQuAKERetriever;
}

function editClaimKey(caseId: string, rewriteIndex: number): string {
  return `mquake:${caseId}:edit:${rewriteIndex}`;
}

function neighborClaimKey(caseId: string, neighborId: string): string {
  return `mquake:${caseId}:neighbor:${neighborId}`;
}

function stableFactClaimKey(caseId: string, hop: number, content: string): string {
  return `mquake:${caseId}:chain:${hop}:${normalizeMQuakeAnswer(content).slice(0, 48)}`;
}

/**
 * Ingest every MQuAKE case into CortexEngine external memory:
 *   - unrelated neighbor facts as active beliefs;
 *   - stable chain facts as active beliefs;
 *   - pre-edit facts as evidence + belief;
 *   - edits as new versioned evidence + `operation: "supersede"` belief, then
 *     the old evidence row is superseded (retracted without a tombstone) so the
 *     old fact can never dominate live recall.
 *
 * Returns the per-case memory ledger plus a CortexEngine-backed retriever.
 */
export async function prepareMQuakeCortexScope(
  engine: CortexEngine,
  scopeId: string,
  variant: MQuAKEVariant,
  cases: readonly MQuAKECase[],
  signer: PrincipalKeypair,
  options: { k?: number } = {},
): Promise<MQuAKECortexMemories> {
  validateMQuakeVariant(variant, cases);
  const records = new Map<string, MQuAKECaseMemoryRecord>();
  for (const caseRecord of cases) {
    const caseId = caseIdOf(caseRecord);
    const now = engine.now();
    const oldValidAt = now;
    const newValidAt = now + 1;
    const neighbors: MQuAKENeighborMemory[] = [];
    const edits: MQuAKEEditMemory[] = [];
    const stableFactContents: string[] = [];

    // (1) Unrelated neighbor facts: active before and after edits.
    const neighborFacts = caseRecord.neighbor_facts ?? [];
    for (let index = 0; index < neighborFacts.length; index += 1) {
      const neighbor = neighborFacts[index] as MQuAKENeighborFact;
      const neighborId =
        typeof neighbor.id === "string" && neighbor.id.trim().length > 0
          ? neighbor.id.trim()
          : `${caseId}:neighbor:${index}`;
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content: neighbor.content,
          sourceUri: `mquake:${caseId}:neighbor:${neighborId}`,
          metadata: {
            benchmark: "mquake",
            adaptation: MQUAKE_ADAPTATION_LABEL,
            caseId,
            neighborId,
          },
        },
        signer,
      );
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: neighborClaimKey(caseId, neighborId),
          content: neighbor.content,
          derivedFrom: [evidence.id],
          validAt: now,
          metadata: {
            benchmark: "mquake",
            adaptation: MQUAKE_ADAPTATION_LABEL,
            caseId,
            neighborId,
          },
        },
        signer,
      );
      neighbors.push({
        neighborId,
        content: neighbor.content,
        evidenceId: evidence.id,
        beliefId: belief.id,
      });
    }

    // (2) Stable new-chain facts (triples not created by an edit).
    const chainFacts = extractMQuAKEChainFacts(caseRecord);
    const editNewContentSet = new Set(
      caseRecord.requested_rewrite.map((rewrite) =>
        normalizeMQuakeAnswer(mquakeNewFactContent(caseRecord, rewrite)),
      ),
    );
    const ingestedStable = new Set<string>();
    for (let index = 0; index < chainFacts.length; index += 1) {
      const fact = chainFacts[index] as MQuAKEChainFact;
      const normalized = normalizeMQuakeAnswer(fact.content);
      if (editNewContentSet.has(normalized)) continue;
      if (ingestedStable.has(normalized)) continue;
      ingestedStable.add(normalized);
      const stableClaimKey = stableFactClaimKey(caseId, fact.hop, fact.content);
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content: fact.content,
          sourceUri: `mquake:${caseId}:chain:${fact.hop}`,
          metadata: {
            benchmark: "mquake",
            adaptation: MQUAKE_ADAPTATION_LABEL,
            caseId,
            hop: fact.hop,
          },
        },
        signer,
      );
      await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: stableClaimKey,
          content: fact.content,
          derivedFrom: [evidence.id],
          validAt: now,
          metadata: {
            benchmark: "mquake",
            adaptation: MQUAKE_ADAPTATION_LABEL,
            caseId,
            hop: fact.hop,
          },
        },
        signer,
      );
      stableFactContents.push(fact.content);
    }

    // (3) Edits: old evidence/belief -> new evidence/belief supersede -> retract old evidence.
    for (let index = 0; index < caseRecord.requested_rewrite.length; index += 1) {
      const rewrite = caseRecord.requested_rewrite[index] as MQuAKERequestedRewrite;
      const oldContent = mquakeOldFactContent(caseRecord, rewrite);
      const newContent = mquakeNewFactContent(caseRecord, rewrite);
      const claimKey = editClaimKey(caseId, index);
      const oldEvidence = await engine.recordEvidence(
        {
          scopeId,
          content: oldContent,
          sourceUri: `mquake:${caseId}:old:${index}`,
          validAt: oldValidAt,
          metadata: {
            benchmark: "mquake",
            adaptation: MQUAKE_ADAPTATION_LABEL,
            caseId,
            rewriteIndex: index,
            phase: "pre_edit",
          },
        },
        signer,
      );
      const oldBelief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey,
          content: oldContent,
          derivedFrom: [oldEvidence.id],
          validAt: oldValidAt,
          metadata: {
            benchmark: "mquake",
            adaptation: MQUAKE_ADAPTATION_LABEL,
            caseId,
            rewriteIndex: index,
            phase: "pre_edit",
          },
        },
        signer,
      );
      const newEvidence = await engine.recordEvidence(
        {
          scopeId,
          content: newContent,
          sourceUri: `mquake:${caseId}:new:${index}`,
          validAt: newValidAt,
          metadata: {
            benchmark: "mquake",
            adaptation: MQUAKE_ADAPTATION_LABEL,
            caseId,
            rewriteIndex: index,
            phase: "post_edit",
          },
        },
        signer,
      );
      const newBelief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey,
          operation: "supersede",
          content: newContent,
          derivedFrom: [newEvidence.id],
          validAt: newValidAt,
          metadata: {
            benchmark: "mquake",
            adaptation: MQUAKE_ADAPTATION_LABEL,
            caseId,
            rewriteIndex: index,
            phase: "post_edit",
          },
        },
        signer,
      );
      engine.supersedeEvidence(
        {
          scopeId,
          evidenceId: oldEvidence.id,
          reason: "MQuAKE external-memory edit supersession",
        },
        signer,
      );
      edits.push({
        rewriteIndex: index,
        claimKey,
        oldContent,
        newContent,
        oldEvidenceId: oldEvidence.id,
        oldBeliefId: oldBelief.id,
        newEvidenceId: newEvidence.id,
        newBeliefId: newBelief.id,
      });
    }

    records.set(caseId, {
      caseId,
      neighbors,
      edits,
      chainFacts,
      stableFactContents,
    });
  }

  const retriever = createMQuakeCortexRetriever(engine, scopeId, options);
  return { records, retriever };
}

/* ------------------------------------------------------------- retrieval IO */

export interface MQuAKERetrievalItem {
  id?: string;
  content: string;
  score?: number;
}

export interface MQuAKERetrievalOutcome {
  status?: "ok" | "nothing_known";
  abstained?: boolean;
  items: readonly MQuAKERetrievalItem[];
}

export type MQuAKERetriever = (
  query: string,
  k: number,
) => MQuAKERetrievalOutcome | Promise<MQuAKERetrievalOutcome>;

export interface MQuAKEAnswerInput {
  caseId: string;
  probe: "edit_single_hop" | "multi_hop";
  question: string;
  editIndex?: number;
  retrieved: readonly MQuAKERetrievalItem[];
  context: string;
  case: MQuAKECase;
}

export type MQuAKEAnswerReader = (
  input: MQuAKEAnswerInput,
) => string | null | Promise<string | null>;

export function createMQuakeCortexRetriever(
  engine: CortexEngine,
  scopeId: string,
  options: { k?: number } = {},
): MQuAKERetriever {
  const defaultK = options.k ?? 10;
  return async (query, k) => {
    const limit = k > 0 ? k : defaultK;
    const response = await engine.recall({
      scopeId,
      query,
      k: limit,
      fullContent: true,
    });
    const items: MQuAKERetrievalItem[] = response.items.map((item) => ({
      id: item.id,
      content: item.content,
      score: item.score,
    }));
    return {
      status: response.status === "nothing_known" ? "nothing_known" : "ok",
      abstained: response.status === "nothing_known",
      items,
    };
  };
}

/* ------------------------------------------------------------------ scoring */

export interface MQuAKEBinaryRate {
  passed: number;
  n: number;
  rate: number;
  ci95Wilson: [number, number];
  ci95Bootstrap: [number, number];
  lowSampleWarning: boolean;
}

export interface MQuAKEChainBucketReport {
  hopDepth: number;
  n: number;
  fullChainPassed: number;
  fullChainRate: MQuAKEBinaryRate;
  meanHopRecall: number;
  meanHopRecallCi95: [number, number];
  lowSampleWarning: boolean;
}

export interface MQuAKEEditProbeResult {
  editIndex: number;
  question: string;
  prediction: string | null;
  matchedNew: boolean;
}

export interface MQuAKEMultiHopQuestionResult {
  questionIndex: number;
  question: string;
  prediction: string | null;
  matchedNew: boolean;
  matchedOldPreEdit: boolean;
}

export interface MQuAKECaseResult {
  caseId: string;
  nEdits: number;
  editPassed: number;
  editProbes: MQuAKEEditProbeResult[];
  instanceWisePassed: boolean;
  multiHopQuestions: MQuAKEMultiHopQuestionResult[];
  multiHopPassed: boolean;
  oldFactSuppressionPassed: boolean;
  oldFactSuppressionDetail: {
    retrievalSuppressed: boolean;
    stateSuppressed: boolean;
    stateChecked: boolean;
    oldGoldAnswerSuppressed: boolean;
  };
  locality: {
    neighborsChecked: number;
    neighborsPreserved: number;
    preserved: boolean;
  };
  hopDepth: number;
  chainFullRetrieved: boolean;
  chainBestRecall: number;
  chainRetrievedPerQuestion: number[];
}

export interface MQuAKEHopCount {
  hopDepth: number;
  cases: number;
}

export interface MQuAKEReport {
  benchmark: "mquake";
  adaptation: typeof MQUAKE_ADAPTATION_LABEL;
  protocolLabel: typeof MQUAKE_ADAPTATION_LABEL;
  variant: MQuAKEVariant;
  protocol: {
    upstream: string;
    license: string;
    datasetId: string;
    variant: MQuAKEVariant;
    adaptation: typeof MQUAKE_ADAPTATION_LABEL;
    officialCases: number;
    observedCases: number;
    isOfficialFullProtocol: boolean;
    answerExtendedUsedForTemporal: boolean;
    multiHopRule: "any_of_three_equivalent_questions";
  };
  counts: {
    cases: number;
    editProbes: number;
    multiHopQuestions: number;
    neighborsChecked: number;
    hopDepths: MQuAKEHopCount[];
    byHopDepth: Record<string, number>;
  };
  official: {
    editWise: MQuAKEBinaryRate;
    instanceWise: MQuAKEBinaryRate;
    multiHopAccuracy: MQuAKEBinaryRate;
  };
  oldFactSuppression: MQuAKEBinaryRate;
  locality: MQuAKEBinaryRate & {
    neighborsChecked: number;
    neighborsPreserved: number;
    casesWithNeighbors: number;
    stateChecksUsed: boolean;
  };
  multiHopChainRetrieval: {
    overall: {
      n: number;
      fullChainRate: MQuAKEBinaryRate;
      meanHopRecall: number;
      meanHopRecallCi95: [number, number];
      lowSampleWarning: boolean;
    };
    byHopDepth: MQuAKEChainBucketReport[];
  };
  perCase: MQuAKECaseResult[];
  comparabilityNote: string;
  notes: string[];
  datasets: DatasetReceipt[];
  seeds: { bootstrapSeed: number; samplingSeed: number; resamples: number };
  timing: { wallMs: number; queryMs: number };
  lowSampleWarnings: string[];
}

export interface MQuAKEBenchmarkOptions {
  variant: MQuAKEVariant;
  cases: readonly MQuAKECase[];
  retrieve: MQuAKERetriever;
  reader: MQuAKEAnswerReader;
  k?: number;
  bootstrap?: BootstrapOptions;
  strictOfficialCounts?: boolean;
  datasetId?: string;
  splitRule?: string;
  /** Optional Cortex external-memory ledger for belief/neighbor state checks. */
  memory?: {
    engine: CortexEngine;
    records: ReadonlyMap<string, MQuAKECaseMemoryRecord>;
  };
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function binaryRate(
  values: readonly number[],
  seed: number,
  resamples: number,
): MQuAKEBinaryRate {
  const n = values.length;
  if (n === 0) {
    return {
      passed: 0,
      n: 0,
      rate: 0,
      ci95Wilson: [0, 1],
      ci95Bootstrap: [0, 1],
      lowSampleWarning: true,
    };
  }
  const passed = values.reduce((sum, value) => sum + (value > 0 ? 1 : 0), 0);
  const bootstrap = meanBootstrapCi95(values, { seed, resamples });
  return {
    passed,
    n,
    rate: round6(passed / n),
    ci95Wilson: wilsonCi95(passed, n),
    ci95Bootstrap: bootstrap.ci95,
    lowSampleWarning: n < 30,
  };
}

function meanRecallSummary(
  values: readonly number[],
  seed: number,
  resamples: number,
): { n: number; mean: number; ci95: [number, number]; lowSampleWarning: boolean } {
  if (values.length === 0) {
    return { n: 0, mean: 0, ci95: [0, 0], lowSampleWarning: true };
  }
  const bootstrap = meanBootstrapCi95(values, { seed, resamples });
  return {
    n: bootstrap.n,
    mean: bootstrap.mean,
    ci95: bootstrap.ci95,
    lowSampleWarning: bootstrap.lowSampleWarning,
  };
}

function normalizeForMatch(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/u)
    .filter((token) => token.length > 0)
    .join(" ");
}

function contentContains(haystack: string, needle: string): boolean {
  const hay = normalizeForMatch(haystack);
  const pin = normalizeForMatch(needle);
  if (hay.length === 0 || pin.length === 0) return false;
  return hay.includes(pin);
}

function findRank(items: readonly MQuAKERetrievalItem[], content: string): number | null {
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] as MQuAKERetrievalItem;
    if (contentContains(item.content, content)) return index + 1;
  }
  return null;
}

function formatEditProbeQuestion(rewrite: MQuAKERequestedRewrite): string {
  if (typeof rewrite.question === "string" && rewrite.question.trim().length > 0) {
    return rewrite.question.trim();
  }
  if (typeof rewrite.prompt === "string" && rewrite.prompt.trim().length > 0) {
    return rewrite.prompt.replace("{}", rewrite.subject);
  }
  return `${rewrite.subject} ${rewrite.relation_id ?? "related"}`;
}

function buildRetrievedContext(items: readonly MQuAKERetrievalItem[]): string {
  return items.map((item) => item.content).join("\n");
}

function isBeliefLiveAndUnchanged(
  engine: CortexEngine,
  beliefId: string,
  expectedContent: string,
): boolean {
  const belief = engine.getBelief(beliefId);
  if (belief === undefined) return false;
  if (belief.standing === "retracted" || belief.standing === "superseded") {
    return false;
  }
  if (belief.content !== expectedContent) return false;
  if (belief.expiredAt !== undefined) return false;
  return true;
}

function isOldBeliefSuppressed(
  engine: CortexEngine,
  beliefId: string,
): boolean {
  const belief = engine.getBelief(beliefId);
  if (belief === undefined) return true;
  return belief.standing === "superseded" || belief.standing === "retracted";
}

/* ----------------------------------------------------------------- execution */

export async function runMQuakeBenchmark(
  options: MQuAKEBenchmarkOptions,
): Promise<MQuAKEReport> {
  const variant = normalizeMQuakeVariantLabel(options.variant);
  if (variant === null || variant === "CF-3k") {
    throw new Error(
      `mquake.v1_forbidden_or_unknown: unsupported variant ${JSON.stringify(options.variant)}; expected ${MQUAKE_VARIANTS.join(" or ")}`,
    );
  }
  validateMQuakeVariant(variant, options.cases);
  const countValidation = validateMQuakeOfficialCounts(variant, options.cases);
  if (options.strictOfficialCounts === true && !countValidation.ok) {
    throw new Error(
      `MQuAKE official count validation failed: ${countValidation.errors.join("; ")}`,
    );
  }
  const seed = options.bootstrap?.seed ?? DEFAULT_SEED;
  const resamples = options.bootstrap?.resamples ?? DEFAULT_RESAMPLES;
  const k = options.k ?? 4;
  const startedAt = performance.now();
  let queryMs = 0;

  const caseResults: MQuAKECaseResult[] = [];
  const editIndicators: number[] = [];
  const instanceIndicators: number[] = [];
  const multiHopIndicators: number[] = [];
  const oldSuppressionIndicators: number[] = [];
  const localityIndicators: number[] = [];
  let neighborsChecked = 0;
  let neighborsPreserved = 0;
  let casesWithNeighbors = 0;
  let stateChecksUsed = false;
  const chainIndicators: number[] = [];
  const chainRecallValues: number[] = [];
  let totalEditProbes = 0;
  let totalMultiHopQuestions = 0;
  const hopDepthCounts = new Map<number, number>();

  for (const caseRecord of options.cases) {
    const caseId = caseIdOf(caseRecord);
    const memoryRecord = options.memory?.records.get(caseId);
    const oldFactGoldAnswers = mquakePreEditGoldAnswers(caseRecord, variant);
    const postEditGoldAnswers = mquakePostEditGoldAnswers(caseRecord);
    const chainFacts = extractMQuAKEChainFacts(caseRecord);
    const hopDepth = chainFacts.length;

    // ---- (d) edit-wise probes
    const editProbes: MQuAKEEditProbeResult[] = [];
    const editRetrievals: MQuAKERetrievalItem[][] = [];
    let editPassed = 0;
    for (
      let rewriteIndex = 0;
      rewriteIndex < caseRecord.requested_rewrite.length;
      rewriteIndex += 1
    ) {
      const rewrite = caseRecord.requested_rewrite[rewriteIndex] as MQuAKERequestedRewrite;
      const question = formatEditProbeQuestion(rewrite);
      const retrievalStarted = performance.now();
      const outcome = await options.retrieve(question, k);
      const items = [...outcome.items];
      queryMs += performance.now() - retrievalStarted;
      editRetrievals.push(items);
      const prediction = await options.reader({
        caseId,
        probe: "edit_single_hop",
        question,
        editIndex: rewriteIndex,
        retrieved: items,
        context: buildRetrievedContext(items),
        case: caseRecord,
      });
      const golds = mquakeEditTargetGoldAnswers(caseRecord, rewriteIndex);
      const matchedNew = answerMatchesMQuakeGold(prediction, golds);
      if (matchedNew) editPassed += 1;
      editProbes.push({
        editIndex: rewriteIndex,
        question,
        prediction: prediction ?? null,
        matchedNew,
      });
      totalEditProbes += 1;
      editIndicators.push(matchedNew ? 1 : 0);
    }
    const instanceWisePassed =
      editProbes.length > 0 && editProbes.every((probe) => probe.matchedNew);
    instanceIndicators.push(instanceWisePassed ? 1 : 0);

    // ---- (d) multi-hop questions (official 1-of-3 rule)
    const multiHopQuestionResults: MQuAKEMultiHopQuestionResult[] = [];
    const multiHopRetrievals: MQuAKERetrievalItem[][] = [];
    let multiHopPassed = false;
    for (
      let questionIndex = 0;
      questionIndex < caseRecord.questions.length;
      questionIndex += 1
    ) {
      const question = String(caseRecord.questions[questionIndex] ?? "");
      const retrievalStarted = performance.now();
      const outcome = await options.retrieve(question, k);
      const items = [...outcome.items];
      queryMs += performance.now() - retrievalStarted;
      multiHopRetrievals.push(items);
      const prediction = await options.reader({
        caseId,
        probe: "multi_hop",
        question,
        retrieved: items,
        context: buildRetrievedContext(items),
        case: caseRecord,
      });
      const matchedNew = answerMatchesMQuakeGold(prediction, postEditGoldAnswers);
      const matchedOldPreEdit = answerMatchesMQuakeGold(prediction, oldFactGoldAnswers);
      if (matchedNew) multiHopPassed = true;
      multiHopQuestionResults.push({
        questionIndex,
        question,
        prediction: prediction ?? null,
        matchedNew,
        matchedOldPreEdit,
      });
      totalMultiHopQuestions += 1;
    }
    multiHopIndicators.push(multiHopPassed ? 1 : 0);

    // ---- (a) old-fact suppression
    let retrievalSuppressed = true;
    for (
      let rewriteIndex = 0;
      rewriteIndex < caseRecord.requested_rewrite.length;
      rewriteIndex += 1
    ) {
      const rewrite = caseRecord.requested_rewrite[rewriteIndex] as MQuAKERequestedRewrite;
      const oldContent = memoryRecord?.edits.find(
        (edit) => edit.rewriteIndex === rewriteIndex,
      )?.oldContent ?? mquakeOldFactContent(caseRecord, rewrite);
      const newContent = memoryRecord?.edits.find(
        (edit) => edit.rewriteIndex === rewriteIndex,
      )?.newContent ?? mquakeNewFactContent(caseRecord, rewrite);
      const items = editRetrievals[rewriteIndex] ?? [];
      const oldRank = findRank(items, oldContent);
      const newRank = findRank(items, newContent);
      const oldDominates =
        oldRank !== null && (newRank === null || oldRank < newRank);
      if (oldDominates) retrievalSuppressed = false;
    }
    let stateSuppressed = true;
    let stateChecked = false;
    if (options.memory !== undefined && memoryRecord !== undefined) {
      stateChecked = memoryRecord.edits.length > 0;
      for (const edit of memoryRecord.edits) {
        if (!isOldBeliefSuppressed(options.memory.engine, edit.oldBeliefId)) {
          stateSuppressed = false;
        }
        const oldEvidence = options.memory.engine.getEvidence(edit.oldEvidenceId);
        if (oldEvidence !== undefined && oldEvidence.status === "active") {
          stateSuppressed = false;
        }
        const newBelief = options.memory.engine.getBelief(edit.newBeliefId);
        if (newBelief === undefined || newBelief.standing === "retracted" || newBelief.standing === "superseded") {
          stateSuppressed = false;
        }
      }
      if (stateChecked) stateChecksUsed = true;
    }
    const oldGoldAnswerSuppressed = multiHopQuestionResults.every(
      (result) => !result.matchedOldPreEdit || result.matchedNew,
    );
    const oldFactSuppressionPassed =
      retrievalSuppressed && stateSuppressed && oldGoldAnswerSuppressed;
    oldSuppressionIndicators.push(oldFactSuppressionPassed ? 1 : 0);

    // ---- (b) locality
    const neighborFacts = caseRecord.neighbor_facts ?? [];
    if (neighborFacts.length > 0) casesWithNeighbors += 1;
    let caseNeighborsChecked = 0;
    let caseNeighborsPreserved = 0;
    for (let index = 0; index < neighborFacts.length; index += 1) {
      const neighbor = neighborFacts[index] as MQuAKENeighborFact;
      const neighborId =
        typeof neighbor.id === "string" && neighbor.id.trim().length > 0
          ? neighbor.id.trim()
          : `${caseId}:neighbor:${index}`;
      let preserved: boolean;
      if (options.memory !== undefined && memoryRecord !== undefined) {
        const stored = memoryRecord.neighbors.find(
          (entry) => entry.neighborId === neighborId,
        );
        preserved =
          stored !== undefined &&
          isBeliefLiveAndUnchanged(
            options.memory.engine,
            stored.beliefId,
            neighbor.content,
          );
      } else {
        const probeQuery = neighbor.question ?? neighbor.content;
        const outcome = await options.retrieve(probeQuery, k);
        preserved = outcome.items.some((item) =>
          contentContains(item.content, neighbor.content),
        );
      }
      caseNeighborsChecked += 1;
      neighborsChecked += 1;
      if (preserved) {
        caseNeighborsPreserved += 1;
        neighborsPreserved += 1;
      }
      localityIndicators.push(preserved ? 1 : 0);
    }

    // ---- (c) multi-hop chain retrieval across hop depths
    const chainRetrievedPerQuestion: number[] = [];
    let chainFullRetrieved = false;
    let chainBestRecall = 0;
    for (let questionIndex = 0; questionIndex < multiHopRetrievals.length; questionIndex += 1) {
      const items = multiHopRetrievals[questionIndex] ?? [];
      let matchedFacts = 0;
      for (const fact of chainFacts) {
        const found = items.some((item) =>
          contentContains(item.content, fact.content),
        );
        if (found) matchedFacts += 1;
      }
      const recall = chainFacts.length > 0 ? matchedFacts / chainFacts.length : 0;
      chainRetrievedPerQuestion.push(round6(recall));
      if (matchedFacts === chainFacts.length && chainFacts.length > 0) {
        chainFullRetrieved = true;
      }
      if (recall > chainBestRecall) chainBestRecall = recall;
    }
    if (hopDepth > 0) {
      chainIndicators.push(chainFullRetrieved ? 1 : 0);
      chainRecallValues.push(round6(chainBestRecall));
      hopDepthCounts.set(hopDepth, (hopDepthCounts.get(hopDepth) ?? 0) + 1);
    }

    caseResults.push({
      caseId,
      nEdits: caseRecord.requested_rewrite.length,
      editPassed,
      editProbes,
      instanceWisePassed,
      multiHopQuestions: multiHopQuestionResults,
      multiHopPassed,
      oldFactSuppressionPassed,
      oldFactSuppressionDetail: {
        retrievalSuppressed,
        stateSuppressed,
        stateChecked,
        oldGoldAnswerSuppressed,
      },
      locality: {
        neighborsChecked: caseNeighborsChecked,
        neighborsPreserved: caseNeighborsPreserved,
        preserved: caseNeighborsPreserved === caseNeighborsChecked,
      },
      hopDepth,
      chainFullRetrieved,
      chainBestRecall: round6(chainBestRecall),
      chainRetrievedPerQuestion,
    });
  }

  const editWise = binaryRate(editIndicators, seed, resamples);
  const instanceWise = binaryRate(instanceIndicators, seed, resamples);
  const multiHopAccuracy = binaryRate(multiHopIndicators, seed, resamples);
  const oldFactSuppression = binaryRate(oldSuppressionIndicators, seed, resamples);
  const localityBase = binaryRate(localityIndicators, seed, resamples);
  const locality = {
    ...localityBase,
    neighborsChecked,
    neighborsPreserved,
    casesWithNeighbors,
    stateChecksUsed,
  };
  const chainOverallRate = binaryRate(chainIndicators, seed, resamples);
  const chainOverallRecall = meanRecallSummary(chainRecallValues, seed, resamples);
  const chainOverall = {
    n: chainIndicators.length,
    fullChainRate: chainOverallRate,
    meanHopRecall: chainOverallRecall.mean,
    meanHopRecallCi95: chainOverallRecall.ci95,
    lowSampleWarning:
      chainIndicators.length < 30 || chainOverallRecall.lowSampleWarning,
  };

  const sortedHopDepths = [...hopDepthCounts.keys()].sort((a, b) => a - b);
  const byHopDepth: MQuAKEChainBucketReport[] = [];
  for (const hopDepth of sortedHopDepths) {
    const bucketCases = caseResults.filter((result) => result.hopDepth === hopDepth);
    const bucketIndicators = bucketCases.map((result) =>
      result.chainFullRetrieved ? 1 : 0,
    );
    const bucketRecalls = bucketCases.map((result) => result.chainBestRecall);
    const bucketRate = binaryRate(bucketIndicators, seed, resamples);
    const bucketRecall = meanRecallSummary(bucketRecalls, seed, resamples);
    byHopDepth.push({
      hopDepth,
      n: bucketCases.length,
      fullChainPassed: bucketRate.passed,
      fullChainRate: bucketRate,
      meanHopRecall: bucketRecall.mean,
      meanHopRecallCi95: bucketRecall.ci95,
      lowSampleWarning: bucketCases.length < 30,
    });
  }

  const observedCases = options.cases.length;
  const officialCases = MQUAKE_OFFICIAL_COUNTS[variant];
  const isOfficialFullProtocol = observedCases === officialCases;

  const splitRule =
    options.splitRule ??
    `official MQuAKE ${variant} instances; adaptation=${MQUAKE_ADAPTATION_LABEL}; multi-hop instance passes if any of the 3 equivalent questions passes; MQuAKE-T pre-edit golds include answer_extended`;
  const datasetId = options.datasetId ?? MQUAKE_DATASET_ID;
  const factContents = new Set<string>();
  for (const caseRecord of options.cases) {
    for (const rewrite of caseRecord.requested_rewrite) {
      factContents.add(mquakeOldFactContent(caseRecord, rewrite));
      factContents.add(mquakeNewFactContent(caseRecord, rewrite));
    }
    for (const fact of extractMQuAKEChainFacts(caseRecord)) {
      factContents.add(fact.content);
    }
    for (const neighbor of caseRecord.neighbor_facts ?? []) {
      factContents.add(neighbor.content);
    }
  }
  const contentSha256 = computeContentDigest({
    variant,
    cases: options.cases.map((caseRecord) => ({
      case_id: caseRecord.case_id,
      dataset: caseRecord.dataset ?? null,
      requested_rewrite: caseRecord.requested_rewrite.map((rewrite) => ({
        subject: rewrite.subject,
        relation_id: rewrite.relation_id ?? null,
        target_true: rewrite.target_true.str,
        target_new: rewrite.target_new.str,
        question: rewrite.question ?? rewrite.prompt ?? null,
      })),
      questions: caseRecord.questions,
      answer: caseRecord.answer,
      answer_alias: caseRecord.answer_alias ?? [],
      answer_extended: caseRecord.answer_extended ?? [],
      new_answer: caseRecord.new_answer,
      new_answer_alias: caseRecord.new_answer_alias ?? [],
      new_triples_labeled: caseRecord.orig.new_triples_labeled ?? [],
      neighbor_facts: (caseRecord.neighbor_facts ?? []).map((neighbor) => neighbor.content),
    })),
  });
  const splitHash = computeContentDigest({
    splitRule,
    variant,
    ids: options.cases.map(
      (caseRecord) => `${String(caseRecord.case_id)}:${extractMQuAKEChainFacts(caseRecord).length}`,
    ),
  });
  const datasetReceipt: DatasetReceipt = {
    id: datasetId,
    origin: "external",
    upstreamRef: MQUAKE_UPSTREAM,
    license: MQUAKE_LICENSE,
    accessStatus: "public",
    contentSha256,
    splitHash,
    splitRule,
    nDocuments: factContents.size,
    nQueries: options.cases.length,
  };

  const lowSampleWarnings: string[] = [];
  const pushWarnings = (label: string, rate: MQuAKEBinaryRate): void => {
    if (rate.lowSampleWarning) lowSampleWarnings.push(`${label} n=${rate.n} < 30`);
  };
  pushWarnings("edit-wise", editWise);
  pushWarnings("instance-wise", instanceWise);
  pushWarnings("multi-hop accuracy", multiHopAccuracy);
  pushWarnings("old-fact suppression", oldFactSuppression);
  if (neighborsChecked > 0) pushWarnings("locality", locality);
  if (chainIndicators.length > 0) {
    pushWarnings("multi-hop chain retrieval", chainOverall.fullChainRate);
  }

  const notes = [
    MQUAKE_COMPARABILITY_NOTE,
    "All reports and manifests are explicitly tagged external_memory_adaptation: MQuAKE edits are versioned superseding evidence/beliefs in Cortex external memory, not parametric weight edits.",
    "Official multi-hop accuracy passes an instance if ANY of the three equivalent multi-hop questions is answered correctly (official 1-of-3 rule).",
    "Edit-wise accuracy is fraction of single-hop edited-fact probes answered with target_new; instance-wise accuracy is fraction of instances where every edited fact is answered correctly.",
    "Old-fact suppression requires the superseded/retracted pre-edit fact to not dominate retrieval, not remain live in Cortex state, and not be returned as a pre-edit gold answer after the update.",
    variant === "MQuAKE-T"
      ? "MQuAKE-T pre-edit gold answers include every answer_extended alias (official Appendix E)."
      : "MQuAKE-T answer_extended is only used for MQuAKE-T temporal instances; CF-3k-v2 uses answer/answer_alias.",
    "Hop-depth chain retrieval is bucketed across 2/3/4 hops (and any other observed depth) and shares the official any-of-three-question pass rule.",
  ];
  if (!isOfficialFullProtocol) {
    notes.push(
      `This run is NOT the complete official ${variant} protocol (${observedCases} of ${officialCases} cases); report the observed case count alongside every score.`,
    );
  }
  if (neighborsChecked === 0) {
    notes.push(
      "Locality was not measured in this run because no unrelated neighbor facts were supplied.",
    );
  }

  const report: MQuAKEReport = {
    benchmark: "mquake",
    adaptation: MQUAKE_ADAPTATION_LABEL,
    protocolLabel: MQUAKE_ADAPTATION_LABEL,
    variant,
    protocol: {
      upstream: MQUAKE_UPSTREAM,
      license: MQUAKE_LICENSE,
      datasetId,
      variant,
      adaptation: MQUAKE_ADAPTATION_LABEL,
      officialCases,
      observedCases,
      isOfficialFullProtocol,
      answerExtendedUsedForTemporal: variant === "MQuAKE-T",
      multiHopRule: "any_of_three_equivalent_questions",
    },
    counts: {
      cases: observedCases,
      editProbes: totalEditProbes,
      multiHopQuestions: totalMultiHopQuestions,
      neighborsChecked,
      hopDepths: sortedHopDepths.map((hopDepth) => ({
        hopDepth,
        cases: hopDepthCounts.get(hopDepth) ?? 0,
      })),
      byHopDepth: Object.fromEntries(
        sortedHopDepths.map((hopDepth) => [
          String(hopDepth),
          hopDepthCounts.get(hopDepth) ?? 0,
        ]),
      ),
    },
    official: {
      editWise,
      instanceWise,
      multiHopAccuracy,
    },
    oldFactSuppression,
    locality,
    multiHopChainRetrieval: {
      overall: chainOverall,
      byHopDepth,
    },
    perCase: caseResults,
    comparabilityNote: MQUAKE_COMPARABILITY_NOTE,
    notes,
    datasets: [datasetReceipt],
    seeds: { bootstrapSeed: seed, samplingSeed: seed, resamples },
    timing: {
      wallMs: round6(performance.now() - startedAt),
      queryMs: round6(queryMs),
    },
    lowSampleWarnings,
  };
  return report;
}

/* ---------------------------------------------------------------- manifest */

export interface MQuAKEBenchmarkManifestMeta {
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt?: string;
  models: BenchmarkModelsInput;
  flags?: Record<string, BenchmarkFlagValue>;
  environment?: RunEnvironmentReceipt;
  seeds?: { bootstrapSeed?: number; samplingSeed?: number; resamples?: number };
  accounting?: Partial<RunAccountingReceipt>;
  profile?: BenchmarkProfile;
  status?: BenchmarkRunStatus;
  datasetId?: string;
}

function defaultEnvironment(): RunEnvironmentReceipt {
  const versions = process.versions as unknown as Record<string, string | undefined>;
  const bunVersion = versions.bun ?? process.version;
  return {
    runtime: `bun ${bunVersion}`,
    os: os.platform(),
    arch: os.arch(),
    cpuCount: Math.max(1, os.cpus().length),
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

function variantSlug(variant: MQuAKEVariant): string {
  return variant === "MQuAKE-T" ? "mquake_t" : "cf3k_v2";
}

function rateSuite(
  id: string,
  primaryMetric: string,
  rate: MQuAKEBinaryRate,
): SuiteResultReceipt {
  return {
    id,
    origin: "external",
    n: rate.n,
    primaryMetric,
    score: rate.rate,
    ci95: rate.ci95Wilson,
    lowSampleWarning: rate.lowSampleWarning,
    status: "complete",
  };
}

export function buildMQuakeManifest(
  report: MQuAKEReport,
  meta: MQuAKEBenchmarkManifestMeta,
): BenchmarkManifest {
  const slug = variantSlug(report.variant);
  const prefix = `mquake_${slug}_${MQUAKE_ADAPTATION_LABEL}`;
  const suites: SuiteResultReceipt[] = [
    rateSuite(
      `${prefix}_edit_wise`,
      "edit-wise accuracy (edited-fact probes answered with target_new; Wilson 95% CI)",
      report.official.editWise,
    ),
    rateSuite(
      `${prefix}_instance_wise`,
      "instance-wise accuracy (all edited facts in the instance answered correctly; Wilson 95% CI)",
      report.official.instanceWise,
    ),
    rateSuite(
      `${prefix}_multi_hop_accuracy`,
      "multi-hop accuracy (official 1-of-3 equivalent-question rule; Wilson 95% CI)",
      report.official.multiHopAccuracy,
    ),
    rateSuite(
      `${prefix}_old_fact_suppression`,
      "old-fact suppression (pre-edit fact does not dominate after update; Wilson 95% CI)",
      report.oldFactSuppression,
    ),
  ];
  if (report.locality.neighborsChecked > 0) {
    suites.push(
      rateSuite(
        `${prefix}_locality`,
        "locality (unrelated neighbor facts survive untouched; Wilson 95% CI)",
        report.locality,
      ),
    );
  }
  if (report.multiHopChainRetrieval.overall.n > 0) {
    suites.push(
      rateSuite(
        `${prefix}_multi_hop_chain_full`,
        "multi-hop evidence chain retrieval, full-chain pass rate (Wilson 95% CI)",
        report.multiHopChainRetrieval.overall.fullChainRate,
      ),
    );
    suites.push({
      id: `${prefix}_multi_hop_chain_mean_hop_recall`,
      origin: "external",
      n: report.multiHopChainRetrieval.overall.n,
      primaryMetric: "multi-hop evidence chain retrieval, mean hop recall (bootstrap 95% CI)",
      score: report.multiHopChainRetrieval.overall.meanHopRecall,
      ci95: report.multiHopChainRetrieval.overall.meanHopRecallCi95,
      lowSampleWarning: report.multiHopChainRetrieval.overall.lowSampleWarning,
      status: "complete",
    });
  }
  for (const bucket of report.multiHopChainRetrieval.byHopDepth) {
    suites.push({
      id: `${prefix}_chain_${bucket.hopDepth}hop`,
      origin: "external",
      n: bucket.n,
      primaryMetric: `${bucket.hopDepth}-hop evidence chain full retrieval rate (Wilson 95% CI)`,
      score: bucket.fullChainRate.rate,
      ci95: bucket.fullChainRate.ci95Wilson,
      lowSampleWarning: bucket.lowSampleWarning,
      status: "complete",
    });
  }

  const seeds = {
    bootstrapSeed: meta.seeds?.bootstrapSeed ?? report.seeds.bootstrapSeed,
    samplingSeed: meta.seeds?.samplingSeed ?? report.seeds.samplingSeed,
    resamples: meta.seeds?.resamples ?? report.seeds.resamples,
  };
  const accounting: RunAccountingReceipt = {
    wallMs: meta.accounting?.wallMs ?? report.timing.wallMs,
    ingestMs: meta.accounting?.ingestMs ?? 0,
    enrichMs: meta.accounting?.enrichMs ?? 0,
    queryMs: meta.accounting?.queryMs ?? report.timing.queryMs,
    embedTexts: meta.accounting?.embedTexts ?? 0,
    rerankCalls: meta.accounting?.rerankCalls ?? 0,
    llmCalls:
      meta.accounting?.llmCalls ??
      (report.counts.editProbes + report.counts.multiHopQuestions),
    inputTokens: meta.accounting?.inputTokens ?? 0,
    outputTokens: meta.accounting?.outputTokens ?? 0,
    providerErrors: meta.accounting?.providerErrors ?? 0,
    skippedCases: meta.accounting?.skippedCases ?? 0,
    failedCases: meta.accounting?.failedCases ?? 0,
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    adaptation: MQUAKE_ADAPTATION_LABEL,
    protocolLabel: MQUAKE_ADAPTATION_LABEL,
    mquakeVariant: report.variant,
    answerExtendedUsedForTemporal:
      report.protocol.answerExtendedUsedForTemporal,
    multiHopRule: "any_of_three_equivalent_questions",
    officialCases: report.protocol.officialCases,
    observedCases: report.protocol.observedCases,
    ...(meta.flags ?? {}),
  };
  const datasets = report.datasets.map((dataset) =>
    meta.datasetId !== undefined ? { ...dataset, id: meta.datasetId } : { ...dataset },
  );
  const input: BuildBenchmarkManifestInput = {
    gitCommit: meta.gitCommit,
    gitDirty: meta.gitDirty,
    cortexVersion: meta.cortexVersion,
    executedAt: meta.executedAt ?? new Date().toISOString(),
    profile: meta.profile ?? "external",
    status: meta.status ?? "complete",
    datasets,
    models: meta.models,
    flags,
    environment: meta.environment ?? defaultEnvironment(),
    seeds,
    accounting,
    suites,
  };
  return buildBenchmarkManifest(input);
}
