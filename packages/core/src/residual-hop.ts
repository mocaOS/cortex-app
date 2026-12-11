/**
 * Wave 36 (D1 + D6) — residual-hop planning and one-step shared-entity
 * propagation.
 *
 * Two failures of a fixed multi-hop loop, both purely structural:
 *
 * 1. **D1 — residual-hop planning.** EviReform ("evidence reformulation") shows
 *    that a second planner round that is handed the *whole* question again
 *    mostly re-queries what earlier rounds already established, so the round is
 *    spent on near-duplicate queries and the missing bridge fact is never
 *    asked for. {@link buildResidualHopInstruction} instead hands the planner a
 *    compact block of the facts and entities that are already verified and asks
 *    for the **residual** only: at most `maxQueries` queries that target the
 *    missing link, with an explicit ban on re-querying established evidence.
 *
 * 2. **D6 — one-step shared-entity propagation.** A query answered only by
 *    composing two passages rarely needs a third hop: the sibling passage that
 *    carries the *same typed entity* as the anchor already holds the other half
 *    of the fact. {@link propagateOneStepSharedEntity} runs exactly one
 *    propagation step over a typed entity index, damping by `1/sqrt(deg(e))` so
 *    a widely shared entity cannot lift the whole corpus, and skipping hub
 *    entities above `maxNeighborsPerEntity` outright (a hub is topical
 *    co-occurrence, not evidence). Scores never move downward.
 *
 * {@link combineL1NormalizedSignals} fuses the base ranking with the residual
 * query result lists. Each residual list is L1-normalised **separately**, so a
 * residual pool with many passages cannot drown the base signal the way one
 * shared normaliser would.
 *
 * Everything here is pure and deterministic: no model call, no socket, no
 * clock, no randomness, no environment read. Ordering is always
 * `(score DESC, id ASC)`.
 */

/** Default number of residual queries one round may ask for. */
export const RESIDUAL_HOP_DEFAULT_MAX_QUERIES = 2;
/** Hard ceiling on residual queries per round (prompt stays compact). */
export const RESIDUAL_HOP_MAX_QUERIES_CEILING = 4;
/** Characters kept per established snippet inside the instruction block. */
const RESIDUAL_SNIPPET_MAX_CHARS = 180;
/** Established facts listed in one instruction block. */
const RESIDUAL_MAX_ESTABLISHED_FACTS = 6;
/** Already-covered entities listed in one instruction block. */
const RESIDUAL_MAX_COVERED_ENTITIES = 12;
/** Characters kept per entity name inside the instruction block. */
const RESIDUAL_ENTITY_MAX_CHARS = 80;

/**
 * Retrieval plumbing markers that must never survive into a planner prompt: a
 * hostile or retrieved snippet carrying a chunk fence could otherwise reopen
 * the passage stream inside the instruction block.
 */
const FENCE_TOKEN = /<<<\s*(?:END_)?(?:CORTEX_)?CHUNK[^>]*>{0,3}/giu;
const SOURCE_ATTRIBUTE = /\bsource\s*=\s*"?/giu;
const FENCE_CHARS = /[<>"]+/gu;

/**
 * Whitespace-collapses prompt text and strips every retrieval fence marker
 * (`<<<CORTEX_CHUNK`, `<<<END_CHUNK`, `source="`) plus the raw `<`, `>`, `"`
 * characters, so no snippet can inject a passage delimiter into the block.
 */
function clampText(value: string): string {
  return String(value ?? "")
    .replace(FENCE_TOKEN, " ")
    .replace(SOURCE_ATTRIBUTE, " ")
    .replace(FENCE_CHARS, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function clampInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.floor(value);
}

/** Deterministic, locale-independent string order. */
function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Snaps `text` back to a word boundary when the cut is clean; otherwise cuts
 * hard so a single long token still respects the budget.
 */
function trimToBudget(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastBreak = slice.lastIndexOf(" ");
  const cut = lastBreak >= Math.floor(maxChars * 0.6) ? lastBreak : maxChars;
  return slice.slice(0, cut).trimEnd();
}

export interface ResidualHopInstructionInput {
  /** The user question, unchanged. */
  question: string;
  /** Snippets already verified in rounds `1..round-1`. */
  verifiedSnippets?: readonly string[];
  /** Typed entities already found while establishing those facts. */
  coveredEntities?: readonly string[];
  /** 1-based planner round that will receive the block. */
  round?: number;
  /** Residual queries the planner may emit; clamped to `1..4`, defaults to 2. */
  maxQueries?: number;
}

export interface ResidualHopInstruction {
  /** The complete, deterministic instruction block handed to the planner. */
  instruction: string;
  /** Sanitized 1-based round number. */
  round: number;
  /** Sanitized residual-query budget. */
  maxQueries: number;
  /** Established facts echoed into the block, in input order (deduplicated). */
  establishedFacts: string[];
  /** Covered entities echoed into the block, in input order (deduplicated). */
  coveredEntities: string[];
}

/**
 * Builds the residual-hop instruction block for a Heavy Mode planner round.
 *
 * The block carries the question, the facts and entities already established,
 * and asks for at most `maxQueries` queries that target **only** the missing
 * bridge fact. It deliberately contains no retrieval plumbing markers (no
 * `source="` attribute, no chunk delimiter), because it is prompt text the
 * planner reads, not a serialized passage.
 *
 * Pure and deterministic: the same input always yields byte-identical text.
 */
export function buildResidualHopInstruction(
  input: ResidualHopInstructionInput,
): ResidualHopInstruction {
  const round = Math.max(1, clampInt(input.round, 1));
  const requestedQueries = clampInt(input.maxQueries, RESIDUAL_HOP_DEFAULT_MAX_QUERIES);
  const maxQueries = Math.min(
    RESIDUAL_HOP_MAX_QUERIES_CEILING,
    Math.max(1, requestedQueries),
  );

  const establishedFacts: string[] = [];
  const seenFacts = new Set<string>();
  for (const raw of input.verifiedSnippets ?? []) {
    const text = trimToBudget(clampText(raw), RESIDUAL_SNIPPET_MAX_CHARS);
    if (text.length === 0) continue;
    const key = text.toLowerCase();
    if (seenFacts.has(key)) continue;
    seenFacts.add(key);
    establishedFacts.push(text);
    if (establishedFacts.length >= RESIDUAL_MAX_ESTABLISHED_FACTS) break;
  }

  const coveredEntities: string[] = [];
  const seenEntities = new Set<string>();
  for (const raw of input.coveredEntities ?? []) {
    const text = trimToBudget(clampText(raw), RESIDUAL_ENTITY_MAX_CHARS);
    if (text.length === 0) continue;
    const key = text.toLowerCase();
    if (seenEntities.has(key)) continue;
    seenEntities.add(key);
    coveredEntities.push(text);
    if (coveredEntities.length >= RESIDUAL_MAX_COVERED_ENTITIES) break;
  }

  const question = clampText(input.question);
  const lines: string[] = [];
  lines.push(`Residual hop — planner round ${round}.`);
  lines.push(`Question: ${question.length > 0 ? question : "(empty question)"}`);

  const factRounds = round - 1;
  if (establishedFacts.length === 0) {
    lines.push(
      factRounds <= 0
        ? "Established facts: none yet — establish the primary bridge fact first, not the answer."
        : "Established facts: none — earlier rounds verified nothing usable; restate the primary bridge fact only.",
    );
  } else {
    lines.push(`Established facts — rounds 1..${factRounds}, already verified:`);
    for (const fact of establishedFacts) lines.push(`- ${fact}`);
  }

  if (coveredEntities.length === 0) {
    lines.push("Entities already covered: none.");
  } else {
    lines.push("Entities already covered:");
    for (const entity of coveredEntities) lines.push(`- ${entity}`);
  }

  lines.push(
    "Task: identify ONLY the missing bridge fact(s) not established above, then emit at most " +
      `${maxQueries} concise residual search queries that target that missing link alone.`,
  );
  lines.push("Rules:");
  lines.push(
    "1. Every query must target the missing link between the established facts and the question.",
  );
  lines.push(
    "2. Never re-query an established fact or an already covered entity — they are settled.",
  );
  lines.push(
    "3. One short phrase per query (entity + relation). No sentences, no explanations, no numbering restarts.",
  );
  lines.push(
    `4. Emit at most ${maxQueries} quer${maxQueries === 1 ? "y" : "ies"} and nothing else. If nothing is missing, emit none.`,
  );

  return {
    instruction: lines.join("\n"),
    round,
    maxQueries,
    establishedFacts,
    coveredEntities,
  };
}

export interface CombineL1SignalsInput {
  /** Base ranking scores (any non-negative scale). */
  baseScores: ReadonlyMap<string, number>;
  /** One score map per residual query; all-zero maps are skipped. */
  residualScoreLists: ReadonlyArray<ReadonlyMap<string, number>>;
  /** Weight on the base signal in `[0, 1]`; defaults to `0.5`. */
  beta?: number;
}

export interface CombinedL1Signals {
  /** Fused scores, L1-normalised when a residual list was active. */
  scores: Map<string, number>;
  /** Candidate ids in `(score DESC, id ASC)` order. */
  rankedIds: string[];
  /** Number of residual lists that carried any signal. */
  activeResiduals: number;
}

/** Clamps one score map: non-finite / negative values become `0`. */
function sanitizeScoreMap(map: ReadonlyMap<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [rawId, rawScore] of map) {
    const id = String(rawId ?? "").trim();
    if (id.length === 0) continue;
    const value =
      typeof rawScore === "number" && Number.isFinite(rawScore) && rawScore > 0
        ? rawScore
        : 0;
    out.set(id, value);
  }
  return out;
}

/** L1-normalises a clamped score map; an all-zero map returns an empty map. */
function l1Normalize(map: ReadonlyMap<string, number>): Map<string, number> {
  let total = 0;
  for (const value of map.values()) total += value;
  const out = new Map<string, number>();
  if (total <= 0 || !Number.isFinite(total)) return out;
  for (const [id, value] of map) {
    if (value <= 0) continue;
    out.set(id, value / total);
  }
  return out;
}

/**
 * Fuses a base ranking with residual query result lists under **separate** L1
 * normalisation.
 *
 * `baseScores` is clamped (non-finite / negative entries become `0`) and
 * L1-normalised on its own. Every residual map is clamped and L1-normalised on
 * its own as well; a map whose clamped total is `0` is skipped entirely and
 * does not count as an active residual. Because each list sums to `1`, a
 * residual pool of forty passages contributes the same total mass as a pool of
 * two — the base ranking keeps its contracted share `beta`.
 *
 * With no active residual the result is the normalised base ranking (the
 * pre-residual behaviour). Otherwise, for every id in the union of keys,
 *
 *     s(id) = beta * baseNorm(id)
 *           + (1 - beta) * (Σ_l resNorm_l(id) / activeResiduals)
 *
 * and ids are returned in `(score DESC, id ASC)` order. Pure, deterministic,
 * fail-open on an empty input.
 */
export function combineL1NormalizedSignals(
  input: CombineL1SignalsInput,
): CombinedL1Signals {
  const rawBeta = input.beta;
  const beta =
    rawBeta === undefined || !Number.isFinite(rawBeta)
      ? 0.5
      : Math.min(1, Math.max(0, rawBeta));

  const baseNorm = l1Normalize(sanitizeScoreMap(input.baseScores));

  const residualNorms: Array<Map<string, number>> = [];
  for (const list of input.residualScoreLists ?? []) {
    const normalized = l1Normalize(sanitizeScoreMap(list));
    if (normalized.size > 0) residualNorms.push(normalized);
  }
  const activeResiduals = residualNorms.length;

  const fused = new Map<string, number>();
  if (activeResiduals === 0) {
    for (const [id, value] of baseNorm) fused.set(id, value);
  } else {
    const ids = new Set<string>(baseNorm.keys());
    for (const residual of residualNorms) {
      for (const id of residual.keys()) ids.add(id);
    }
    for (const id of ids) {
      let residualSum = 0;
      for (const residual of residualNorms) residualSum += residual.get(id) ?? 0;
      const value =
        beta * (baseNorm.get(id) ?? 0) +
        (1 - beta) * (residualSum / activeResiduals);
      if (value > 0) fused.set(id, value);
    }
  }

  const rankedIds = [...fused.entries()]
    .sort((a, b) => b[1] - a[1] || compareIds(a[0], b[0]))
    .map(([id]) => id);

  return { scores: fused, rankedIds, activeResiduals };
}

export interface SharedEntityPropagationInput {
  /** Current ranking score per passage id. */
  scores: ReadonlyMap<string, number>;
  /** Typed entity → passages that carry it. */
  entityToEvidence: ReadonlyMap<string, readonly string[]>;
  /** Passage → typed entities it carries (used as a consistency gate). */
  evidenceToEntities?: ReadonlyMap<string, readonly string[]>;
  /** Boost scale in `(0, 1]`; defaults to `0.25`. Negative values become `0`. */
  damping?: number;
  /** Entities shared by more passages than this are hubs and are skipped. */
  maxNeighborsPerEntity?: number;
  /** Only seeds strictly above this score can radiate a signal. */
  minSeedScore?: number;
}

export interface SharedEntityPropagationResult {
  /** New score map: original score plus every boost (never reduced). */
  scores: Map<string, number>;
  /** Ids that gained score, in `(score DESC, id ASC)` order. */
  promotedIds: string[];
  /** Entities skipped because their degree exceeded the hub ceiling. */
  skippedHubEntities: number;
}

/** Total order on scores: `+Infinity` highest, `NaN` lowest, then descending. */
function compareScoreDesc(a: number, b: number): number {
  const left = Number.isNaN(a) ? Number.NEGATIVE_INFINITY : a;
  const right = Number.isNaN(b) ? Number.NEGATIVE_INFINITY : b;
  if (left === right) return 0;
  return left > right ? -1 : 1;
}

/**
 * Runs exactly **one** shared-entity propagation step.
 *
 * For every typed entity `e` with `1 < deg(e) <= maxNeighborsPerEntity` the
 * entity signal is the maximum score among its seeds (`score > minSeedScore`),
 * and every sibling passage `d' ∈ e` gains
 *
 *     damping * entitySignal(e) / sqrt(deg(e))
 *
 * so a two-passage entity passes a quarter of the signal through at `damping =
 * 0.25` (and `1/sqrt(2) ≈ 0.707` of it), while an entity shared by many
 * passages attenuates. Entities *above* the hub ceiling contribute nothing at
 * all — they are topical co-occurrence, not evidence — and are counted in
 * `skippedHubEntities`. Boosts accumulate additively across entities and are
 * only applied to passages that are already in `scores`, so no id is invented
 * and no score ever moves downward. A `+Infinity` original score is preserved
 * as `+Infinity` (never clamped to `0`); `NaN` and `-Infinity` map to `0`. A
 * finite seed computes a finite boost, and an infinite seed propagates
 * `+Infinity` monotonically. When `evidenceToEntities` is supplied and has an
 * entry for a sibling, that entry must list the entity; a missing entry fails
 * open.
 *
 * Deterministic: entities are visited in sorted order, and `promotedIds` is
 * sorted by `(score DESC, id ASC)` under a total order that puts `+Infinity`
 * first and `NaN` last.
 */
export function propagateOneStepSharedEntity(
  input: SharedEntityPropagationInput,
): SharedEntityPropagationResult {
  const scores = new Map<string, number>();
  for (const [rawId, rawScore] of input.scores) {
    const id = String(rawId ?? "").trim();
    if (id.length === 0) continue;
    // `+Infinity` is a legitimate "max" score and must stay monotone; `NaN`
    // and `-Infinity` are unusable and map to 0.
    const value =
      rawScore === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : typeof rawScore === "number" && Number.isFinite(rawScore)
          ? rawScore
          : 0;
    // A duplicate key keeps the higher score instead of the later one.
    scores.set(id, Math.max(scores.get(id) ?? Number.NEGATIVE_INFINITY, value));
  }

  const rawDamping = input.damping;
  const damping =
    rawDamping === undefined || !Number.isFinite(rawDamping)
      ? 0.25
      : Math.max(0, rawDamping);

  const rawMaxNeighbors = input.maxNeighborsPerEntity;
  const maxNeighborsPerEntity =
    rawMaxNeighbors === undefined || !Number.isFinite(rawMaxNeighbors)
      ? 200
      : Math.max(1, Math.floor(rawMaxNeighbors));

  const rawMinSeed = input.minSeedScore;
  const minSeedScore =
    rawMinSeed === undefined || !Number.isFinite(rawMinSeed) ? 0 : rawMinSeed;

  const evidenceToEntities = input.evidenceToEntities;
  const boosts = new Map<string, number>();
  let skippedHubEntities = 0;

  const entities = [...input.entityToEvidence.keys()].map((key) => String(key ?? "")).sort(
    compareIds,
  );

  for (const entity of entities) {
    const evidence = input.entityToEvidence.get(entity) ?? [];
    const siblings: string[] = [];
    const seen = new Set<string>();
    for (const rawId of evidence) {
      const id = String(rawId ?? "").trim();
      if (id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      siblings.push(id);
    }
    const degree = siblings.length;
    if (degree <= 1) continue;
    if (degree > maxNeighborsPerEntity) {
      skippedHubEntities += 1;
      continue;
    }
    if (damping <= 0) continue;

    let entitySignal = Number.NEGATIVE_INFINITY;
    for (const id of siblings) {
      const score = scores.get(id);
      if (score === undefined) continue;
      if (!(score > minSeedScore)) continue;
      if (score > entitySignal) entitySignal = score;
    }
    if (entitySignal === Number.NEGATIVE_INFINITY || entitySignal <= 0) continue;

    const boost = (damping * entitySignal) / Math.sqrt(degree);
    if (!(boost > 0)) continue;

    for (const id of siblings) {
      if (!scores.has(id)) continue;
      const entityList = evidenceToEntities?.get(id);
      if (entityList !== undefined && !entityList.includes(entity)) continue;
      boosts.set(id, (boosts.get(id) ?? 0) + boost);
    }
  }

  const out = new Map<string, number>(scores);
  for (const [id, boost] of boosts) {
    out.set(id, (out.get(id) ?? 0) + boost);
  }

  const promotedIds = [...out.entries()]
    .filter(([id]) => (boosts.get(id) ?? 0) > 0)
    .sort((a, b) => compareScoreDesc(a[1], b[1]) || compareIds(a[0], b[0]))
    .map(([id]) => id);

  return { scores: out, promotedIds, skippedHubEntities };
}
