/**
 * Ablation levers, a disk-backed embedding cache and per-query failure diffs.
 *
 * The tier ladder answers "what does a model role buy?". The ablation harness
 * answers the other question a benchmark owes its reader: "how much of the gap
 * comes from *this* mechanism, and did it help every query, or only the mean?"
 * A composite can rise while a suite collapses; a mean can hide a hundred
 * regressed queries. So this module keeps three things separate and honest:
 *
 *   1. `DiskEmbeddingCache` — a durable `(model, kind, sha256(text))` vector
 *      cache, so re-running an ablation against the same documents costs zero
 *      embedding calls and two variants see byte-identical vectors.
 *   2. `DiskCachedEmbedder` — an `Embedder` wrapper with an in-memory L1 in
 *      front of that disk L2, counting real hits and misses. Query vectors are
 *      cached under `kind = "query"`, never under `kind = "doc"`: a query
 *      embedder that applies an asymmetric prefix must not poison document
 *      retrieval with query-space vectors.
 *   3. `diffQueryOutcomes` / `formatAblationSummary` — per-query deltas, not
 *      just means, and a Markdown table with a signed delta column so a
 *      regression is visible in the artifact instead of buried in a JSON file.
 *   4. `diffQueryOutcomesByDepth` / `formatDepthDiffSummary` — the same deltas
 *      regrouped by reasoning hop depth and synthesis shape, because a lever
 *      that lifts 1-hop recall while collapsing 3-hop chains can hold the
 *      composite flat. `formatWave28AblationMatrix` renders a Wave 28 lever
 *      sweep with the dropped rows and their losing deltas still on record.
 *
 * Only model *names* live in the cache key. No URL, host, IP or key is ever
 * written to the database or the rendered summary.
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  openDatabase,
  type DatabaseHandle,
  type Embedder,
  type EvidenceMedia,
} from "@mocaos/cortex-core";

/* ------------------------------------------------------- ablation levers */

/**
 * The mechanisms the v2 engine can switch off, one flag each.
 *
 * A flag is a *presence* flag: `true` means the lever is on for this variant,
 * absent means off. Pure retrieval improvements (triple index, synonyms,
 * community index) and retrieval-shaping levers (recognition filter, query
 * prefix, convex fusion, fair packing) are deliberately one flat shape so an
 * ablation grid is a literal list of booleans rather than a nested config that
 * can silently inherit a different default per depth.
 */
export interface AblationLeverFlags {
  /* Wave 27 — retrieval and index levers. */
  propositionLift?: boolean;
  tripleIndex?: boolean;
  synonymEdges?: boolean;
  recognitionFilter?: boolean;
  contextualRetrieval?: boolean;
  queryPrefix?: boolean;
  convexFusion?: boolean;
  communityIndex?: boolean;
  contestedSurface?: boolean;
  fairPacking?: boolean;
  cpuMultiWindow?: boolean;
  /* Wave 28 — evidence engineering and query-adaptive graph control. */
  subjectMentions?: boolean;
  residualGating?: boolean;
  hopChains?: boolean;
  writeInvariant?: boolean;
  confidenceRouter?: boolean;
  semanticGain?: boolean;
  corefSchema?: boolean;
  conformalSizing?: boolean;
  /* Wave 35 — Tier A/B/C retrieval lifts and Tier D separation levers. */
  selectiveBm25?: boolean;
  rm3Prf?: boolean;
  timeBuckets?: boolean;
  aspectCoverage?: boolean;
  densePrf?: boolean;
  trigraph?: boolean;
  paths?: boolean;
  setRisk?: boolean;
  gbr?: boolean;
  aspectMatrix?: boolean;
  timelineChangePoints?: boolean;
  /* Wave 36 — the default-ON Tier A/B bilingual leg and Tier D separation levers. */
  bilingualAnchor?: boolean;
  residualHop?: boolean;
  anchorBinding?: boolean;
  coverageWindow?: boolean;
  comparativeFairness?: boolean;
  predicateScan?: boolean;
  /* Wave 42 — calibrated dense-only abstention gate (default-ON; `false` disables). */
  abstentionGate?: boolean;
  /* Wave 43 — multi-hop chains, coverage selector, graph fast pass, strict FTS skip. */
  multiHopChains?: boolean;
  coverageSelector?: boolean;
  graphFastPass?: boolean;
  ftsStrictSkip?: boolean;
}

/**
 * Ordered Wave 27 lever names, so a report row can name exactly what was
 * disabled.
 *
 * Deliberately frozen at the Wave 27 set: an ablation grid computed last wave
 * keeps its column meanings, and Wave 28 levers carry their own ordered
 * metadata in `WAVE28_LEVERS` (with `--ablate L1..L8` shorthand) instead of
 * being spliced into this list.
 */
export const ABLATION_LEVERS: readonly (keyof AblationLeverFlags)[] = [
  "propositionLift",
  "tripleIndex",
  "synonymEdges",
  "recognitionFilter",
  "contextualRetrieval",
  "queryPrefix",
  "convexFusion",
  "communityIndex",
  "contestedSurface",
  "fairPacking",
  "cpuMultiWindow",
];

/* ------------------------------------------------------- Wave 28 levers */

/** Ordered Wave 28 lever codes, as the checkpoint numbers them. */
export type Wave28LeverId = "L1" | "L2" | "L3" | "L4" | "L5" | "L6" | "L7" | "L8";

export interface Wave28LeverSpec {
  id: Wave28LeverId;
  flag: keyof AblationLeverFlags;
  name: string;
  /** Rollout phase: `1` ships the evidence/graph base, `2` the adaptive layer on top. */
  phase: 1 | 2;
}

/**
 * Wave 28 lever metadata, ordered L1..L8.
 *
 * `phase` is what a `--ablate` run needs to answer honestly: a phase-2 lever
 * ablated without its phase-1 dependency measures a missing prerequisite, not
 * the lever. Names describe the mechanism, not a dataset.
 */
export const WAVE28_LEVERS: readonly Wave28LeverSpec[] = [
  {
    id: "L1",
    flag: "subjectMentions",
    name: "ontology subject mentions",
    phase: 1,
  },
  {
    id: "L2",
    flag: "residualGating",
    name: "residual mention gating",
    phase: 1,
  },
  {
    id: "L3",
    flag: "hopChains",
    name: "passage hop chains",
    phase: 1,
  },
  {
    id: "L4",
    flag: "writeInvariant",
    name: "write-path invariant",
    phase: 1,
  },
  {
    id: "L5",
    flag: "confidenceRouter",
    name: "confidence router",
    phase: 2,
  },
  {
    id: "L6",
    flag: "semanticGain",
    name: "semantic gain graph",
    phase: 2,
  },
  {
    id: "L7",
    flag: "corefSchema",
    name: "coreference-first schema",
    phase: 2,
  },
  {
    id: "L8",
    flag: "conformalSizing",
    name: "conformal evidence sizing",
    phase: 2,
  },
];

/** Code-to-flag lookup; total over `Wave28LeverId` so a lever cannot lack a flag. */
export const WAVE28_LEVER_FLAG_MAP: Record<Wave28LeverId, keyof AblationLeverFlags> = {
  L1: "subjectMentions",
  L2: "residualGating",
  L3: "hopChains",
  L4: "writeInvariant",
  L5: "confidenceRouter",
  L6: "semanticGain",
  L7: "corefSchema",
  L8: "conformalSizing",
};

/* ------------------------------------------------------- Wave 35 levers */

/**
 * Ordered Wave 35 lever codes, as the engine wiring names them.
 *
 * `A` codes are the Tier A/B/C lifts (query-side selective BM25 + gated RM3,
 * eight-bucket temporal window coverage / aspect-covered dedup, the zero-call
 * dense PRF centroid, LinearRAG mention bridging) and `B` codes are the Tier D
 * separation levers (PathRAG flow paths, common-neighbor `R_G` repair, GBR
 * bridge grounding, and the aspect×entity / change-point organizers).
 */
export type Wave35LeverId =
  | "35A1"
  | "35A2"
  | "35A3"
  | "35A4"
  | "35B1"
  | "35B2"
  | "35B3"
  | "35B4";

export interface Wave35LeverSpec {
  id: Wave35LeverId;
  /**
   * Primary presence flag of the lever — the first entry of
   * {@link WAVE35_LEVER_FLAG_MAP} for the same code, used for report columns.
   * A code disables *every* flag it maps to; a single mechanism is still
   * named individually by its own flag (e.g. `--ablate rm3-prf`).
   */
  flag: keyof AblationLeverFlags;
  name: string;
}

/**
 * Wave 35 lever metadata, ordered as the wiring landed.
 *
 * A code names one *lever*, which may be more than one switch (see
 * {@link WAVE35_LEVER_FLAG_MAP}): `--ablate 35A1` turns off both the selective
 * BM25 broad-OR pass and the gated RM3 expansion, because they are one
 * query-side mechanism shipped together.
 *
 * Wave 36 prune: the live Wave 35 4-tier snapshot ablation proved `35A1`
 * (selective BM25 + RM3), `35A2` (temporal buckets + aspect-covered dedup) and
 * the `35B4` change-point timeline regress by default, so the engine now treats
 * exactly those five flags as opt-in. Their codes still parse (an old grid keeps
 * its meaning), but `--ablate 35A1` is now a no-op unless the variant opted the
 * lever in.
 */
export const WAVE35_LEVERS: readonly Wave35LeverSpec[] = [
  { id: "35A1", flag: "selectiveBm25", name: "selective BM25 / gated RM3" },
  { id: "35A2", flag: "timeBuckets", name: "temporal window coverage" },
  { id: "35A3", flag: "densePrf", name: "zero-call dense PRF centroid" },
  { id: "35A4", flag: "trigraph", name: "LinearRAG mention bridging" },
  { id: "35B1", flag: "paths", name: "PathRAG flow paths" },
  { id: "35B2", flag: "setRisk", name: "common-neighbor R_G repair" },
  { id: "35B3", flag: "gbr", name: "GBR bridge grounding" },
  { id: "35B4", flag: "aspectMatrix", name: "aspect×entity / timeline organizer" },
];

/** The flags one Wave 35 lever code disables. */
export type Wave35LeverFlags = readonly (keyof AblationLeverFlags)[];

/**
 * Code-to-flags lookup; total over `Wave35LeverId` so a lever cannot lack a
 * flag and every flag stays reachable by its own name.
 *
 * The Wave 35 wiring shipped paired mechanisms as one lever: selective BM25
 * and gated RM3 are both query-side PRF work (`35A1`), temporal window
 * coverage and the aspect-covered dedup are both set-shape selection
 * (`35A2`), and the aspect×entity matrix and the change-point timeline are
 * both post-selection organizers (`35B4`). `--ablate 35A1` therefore disables
 * the pair, while `--ablate rm3-prf` disables exactly the RM3 arm.
 */
export const WAVE35_LEVER_FLAG_MAP: Record<Wave35LeverId, Wave35LeverFlags> = {
  "35A1": ["selectiveBm25", "rm3Prf"],
  "35A2": ["timeBuckets", "aspectCoverage"],
  "35A3": ["densePrf"],
  "35A4": ["trigraph"],
  "35B1": ["paths"],
  "35B2": ["setRisk"],
  "35B3": ["gbr"],
  "35B4": ["aspectMatrix", "timelineChangePoints"],
};

/* ------------------------------------------------------- Wave 36 levers */

/**
 * Ordered Wave 36 lever codes, as the engine wiring names them.
 *
 * `36A1` is the ratio-neutral Tier A/B bilingual anchor leg (it never runs on
 * Tier C/D). `36D1..36D5` are the Tier D separation levers: EviReform
 * residual-hop + one-step shared-entity propagation, GroundRAG anchor binding,
 * SetR coverage-aware hop-window completion, GlobalRAG on-topic cluster
 * coverage and per-arm max-min comparative fairness.
 */
export type Wave36LeverId = "36A1" | "36D1" | "36D2" | "36D3" | "36D4" | "36D5";

export interface Wave36LeverSpec {
  id: Wave36LeverId;
  /** The flag the code disables (every Wave 36 lever is a single flag). */
  flag: keyof AblationLeverFlags;
  name: string;
}

/**
 * Wave 36 lever metadata, ordered as the wiring names it.
 *
 * Every Wave 36 code names exactly one flag, so a code and its kebab alias
 * (`36D2` / `anchor-binding`) disable the same mechanism.
 *
 * Defaults differ per lever (the live Wave 37 snapshot ablations):
 * `36A1` `bilingualAnchor` is default-ON (absent runs it, `false` disables it
 * for one request), while `36D1..36D5` (`residualHop`, `anchorBinding`,
 * `coverageWindow`, `predicateScan`, `comparativeFairness`) are **opt-in**
 * (`=== true`): absent *and* `false` both leave them off, so `--ablate 36D1`
 * is a no-op unless the variant opted the lever in. The pruned Wave 35 levers
 * above follow the same opt-in rule.
 */
export const WAVE36_LEVERS: readonly Wave36LeverSpec[] = [
  { id: "36A1", flag: "bilingualAnchor", name: "Tier A/B bilingual anchor leg" },
  { id: "36D1", flag: "residualHop", name: "EviReform residual hop + 1-step propagation" },
  { id: "36D2", flag: "anchorBinding", name: "GroundRAG typed anchor binding" },
  { id: "36D3", flag: "coverageWindow", name: "SetR coverage-aware hop window" },
  { id: "36D4", flag: "predicateScan", name: "GlobalRAG on-topic cluster coverage" },
  { id: "36D5", flag: "comparativeFairness", name: "per-arm max-min comparative window" },
];

/** The flags one Wave 36 lever code disables (always exactly one). */
export type Wave36LeverFlags = readonly (keyof AblationLeverFlags)[];

/** Code-to-flags lookup; total over {@link Wave36LeverId}. */
export const WAVE36_LEVER_FLAG_MAP: Record<Wave36LeverId, Wave36LeverFlags> = {
  "36A1": ["bilingualAnchor"],
  "36D1": ["residualHop"],
  "36D2": ["anchorBinding"],
  "36D3": ["coverageWindow"],
  "36D4": ["predicateScan"],
  "36D5": ["comparativeFairness"],
};

/* ------------------------------------------------------- Wave 43 levers */

/**
 * Ordered Wave 42/43 lever codes, as the checkpoint numbers them.
 *
 * `W43A` is the Wave 42 calibrated dense-only abstention gate; `W43B..W43E`
 * are the Wave 43 retrieval levers (depth-3/4 multi-hop chains, the submodular
 * coverage-constrained selector, the graph fast pass, and strict FTS skip).
 */
export type Wave43LeverId = "W43A" | "W43B" | "W43C" | "W43D" | "W43E";

export interface Wave43LeverSpec {
  id: Wave43LeverId;
  /** The flag the code disables (every Wave 43 lever is a single flag). */
  flag: keyof AblationLeverFlags;
  name: string;
}

/**
 * Wave 43 lever metadata, ordered as the wiring names it.
 *
 * Every code names exactly one flag, so a code and its kebab alias
 * (`W43B` / `multi-hop-chains`) disable the same mechanism. The Wave 27 grid
 * and `WAVE28_LEVERS` stay frozen so historical matrix columns never shift.
 */
export const WAVE43_LEVERS: readonly Wave43LeverSpec[] = [
  { id: "W43A", flag: "abstentionGate", name: "calibrated dense-only abstention gate" },
  { id: "W43B", flag: "multiHopChains", name: "depth-3/4 multi-hop chains" },
  { id: "W43C", flag: "coverageSelector", name: "coverage-constrained evidence selector" },
  { id: "W43D", flag: "graphFastPass", name: "graph fast pass" },
  { id: "W43E", flag: "ftsStrictSkip", name: "strict FTS skip" },
];

/** The flags one Wave 43 lever code disables (always exactly one). */
export type Wave43LeverFlags = readonly (keyof AblationLeverFlags)[];

/** Code-to-flags lookup; total over {@link Wave43LeverId}. */
export const WAVE43_LEVER_FLAG_MAP: Record<Wave43LeverId, Wave43LeverFlags> = {
  W43A: ["abstentionGate"],
  W43B: ["multiHopChains"],
  W43C: ["coverageSelector"],
  W43D: ["graphFastPass"],
  W43E: ["ftsStrictSkip"],
};

/** Every flag this module knows, Wave 27 first so old grids keep their order. */
const ALL_LEVER_FLAGS: readonly (keyof AblationLeverFlags)[] = [
  ...ABLATION_LEVERS,
  ...WAVE28_LEVERS.map((lever) => lever.flag),
  ...WAVE35_LEVERS.flatMap((lever) => WAVE35_LEVER_FLAG_MAP[lever.id]),
  ...WAVE36_LEVERS.flatMap((lever) => WAVE36_LEVER_FLAG_MAP[lever.id]),
  ...WAVE43_LEVERS.flatMap((lever) => WAVE43_LEVER_FLAG_MAP[lever.id]),
];

/**
 * Normalizes one `--ablate` token for comparison: case-folded with every
 * `-` / `_` / whitespace run removed, so the kebab-case spellings the Wave 34 /
 * 35 / 36 docs pre-register (`--ablate set-risk`, `--ablate time-buckets`,
 * `--ablate rm3-prf`, `--ablate anchor-binding`, `--ablate coverage-window`) and
 * their camelCase flag names are the same token.
 */
function normalizeLeverToken(token: string): string {
  return token.toLowerCase().replace(/[-_\s]+/gu, "");
}

/**
 * Resolves one `--ablate` token into the flags it disables.
 *
 * Wave 28 codes (`L1`..`L8`), Wave 35 codes (`35A1`..`35B4`), Wave 36 codes
 * (`36A1`, `36D1`..`36D5`) and Wave 43 codes (`W43A`..`W43E`) resolve through
 * their maps (a Wave 35 code may name two flags); anything else is matched
 * against a known flag name, separators and case folded.
 */
function resolveLeverFlags(
  token: string,
): readonly (keyof AblationLeverFlags)[] | undefined {
  const folded = token.toLowerCase();
  const byWave28Code = WAVE28_LEVER_FLAG_MAP[folded.toUpperCase() as Wave28LeverId];
  if (byWave28Code !== undefined) return [byWave28Code];
  const byWave35Code = WAVE35_LEVER_FLAG_MAP[folded.toUpperCase() as Wave35LeverId];
  if (byWave35Code !== undefined) return byWave35Code;
  const byWave36Code = WAVE36_LEVER_FLAG_MAP[folded.toUpperCase() as Wave36LeverId];
  if (byWave36Code !== undefined) return byWave36Code;
  const byWave43Code = WAVE43_LEVER_FLAG_MAP[folded.toUpperCase() as Wave43LeverId];
  if (byWave43Code !== undefined) return byWave43Code;
  const normalized = normalizeLeverToken(token);
  const flag = ALL_LEVER_FLAGS.find(
    (candidate) => normalizeLeverToken(candidate) === normalized,
  );
  return flag === undefined ? undefined : [flag];
}

/**
 * Parse a `--ablate` argument into a presence-flag map with the named levers
 * *disabled* (`false`), because an ablation is defined by what it removes.
 *
 * Accepts Wave 28 codes (`L1`, `l3,l5` — case-insensitive), Wave 35 codes
 * (`35A1`..`35B4`, each disabling every flag it names), Wave 36 codes
 * (`36A1`, `36D1`..`36D5`), Wave 43 codes (`W43A`..`W43E`) and flag names in
 * camelCase or kebab-case (`hopChains` / `hop-chains`, `set-risk`,
 * `time-buckets`, `rm3-prf`, `anchor-binding`, `comparative-fairness`,
 * `abstention-gate`, `multi-hop-chains`, `coverage-selector`,
 * `graph-fast-pass`, `fts-strict-skip`), comma-separated, trimmed. An unknown
 * token throws rather than being ignored: a silently dropped lever would make
 * a variant look ablated when it still had every mechanism on.
 */
export function parseAblateArg(raw: string): AblationLeverFlags {
  const tokens = raw
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    throw new Error(
      `parseAblateArg: no levers named in "${raw}"; expected Wave 28 codes L1-L8, Wave 35 codes 35A1-35B4, Wave 36 codes 36A1/36D1-36D5, Wave 43 codes W43A-W43E or flag names`,
    );
  }

  const flags: AblationLeverFlags = {};
  for (const token of tokens) {
    const resolved = resolveLeverFlags(token);
    if (!resolved || resolved.length === 0) {
      throw new Error(
        `parseAblateArg: unknown lever "${token}"; expected Wave 28 codes L1-L8, Wave 35 codes 35A1-35B4, Wave 36 codes 36A1/36D1-36D5, Wave 43 codes W43A-W43E or one of: ${ALL_LEVER_FLAGS.join(", ")}`,
      );
    }
    // A code may name a paired mechanism (`35A1` = selective BM25 + RM3), so
    // every flag it resolves to is disabled; a `Map` key makes a token that
    // repeats a flag idempotent.
    for (const flag of resolved) flags[flag] = false;
  }
  return flags;
}

/* ------------------------------------------------------- disk vector cache */

export type EmbeddingKind = "doc" | "query";

/** `~/.local/state/cortex-bench-cache/vec-cache` — a cache, never a source. */
export const DEFAULT_VEC_CACHE_DIR = join(
  homedir(),
  ".local",
  "state",
  "cortex-bench-cache",
  "vec-cache",
);

export const VEC_CACHE_FILE = "vec-cache.sqlite";

const VEC_CACHE_SCHEMA = `CREATE TABLE IF NOT EXISTS vec_cache (
  cache_key TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  updated_at INTEGER NOT NULL
)`;

const VEC_CACHE_INSERT = `INSERT OR REPLACE INTO vec_cache
  (cache_key, model_id, kind, dim, vec, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)`;

const VEC_CACHE_SELECT = `SELECT dim, vec FROM vec_cache WHERE cache_key = ?`;

const VEC_CACHE_COUNT = `SELECT COUNT(*) AS n FROM vec_cache`;

/**
 * One cache key for both L1 (memory) and L2 (disk): `model|kind|sha256(text)`.
 * The kind component is not decoration — it is what keeps a query-space vector
 * from ever being served as a document vector.
 */
export function vecCacheKey(modelId: string, text: string, kind: EmbeddingKind = "doc"): string {
  const digest = createHash("sha256").update(text).digest("hex");
  return `${modelId}|${kind}|${digest}`;
}

/** Copy a Float32Array into a BLOB without retaining a view onto the caller's memory. */
function encodeVector(vector: Float32Array): Uint8Array {
  const view = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  return new Uint8Array(view);
}

function toBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return undefined;
}

/**
 * Decode a BLOB into an owned, correctly aligned Float32Array.
 *
 * SQLite hands back whatever buffer it read; a `Float32Array` view requires a
 * byte offset divisible by 4 and a length divisible by 4. Copying into a fresh
 * `Uint8Array` guarantees both, and means the returned vector cannot alias a
 * driver buffer that is reused or freed.
 */
function decodeVector(value: unknown, expectedDim: number): Float32Array | undefined {
  const source = toBytes(value);
  if (!source) return undefined;
  const byteLength = source.byteLength - (source.byteLength % 4);
  if (byteLength === 0) return expectedDim > 0 ? new Float32Array(expectedDim) : new Float32Array(0);
  const copy = new Uint8Array(byteLength);
  copy.set(source.subarray(0, byteLength));
  const vector = new Float32Array(copy.buffer, 0, byteLength / 4);
  if (expectedDim <= 0 || expectedDim === vector.length) return vector;
  const resized = new Float32Array(expectedDim);
  resized.set(vector.subarray(0, Math.min(expectedDim, vector.length)));
  return resized;
}

export interface DiskEmbeddingCacheOptions {
  /** Directory holding `vec-cache.sqlite`. Created recursively. */
  cacheDir?: string;
  /** Database file name; override only for tests or parallel variants. */
  fileName?: string;
  /** Clock for `updated_at`; defaults to `Date.now`. */
  now?: () => number;
}

export interface DiskEmbeddingCacheEntry {
  modelId: string;
  text: string;
  vector: Float32Array;
  kind?: EmbeddingKind;
}

/**
 * Durable embedding cache.
 *
 * Writes go through prepared statements on a single handle; `setBatch` wraps
 * them in one transaction so a partially written variant can never be read back
 * as a complete cache. The cache is opened with an explicit directory
 * `mkdirSync(..., { recursive: true })` rather than relying on the driver, so a
 * missing `~/.local/state` chain is not an error on first use.
 */
export class DiskEmbeddingCache {
  readonly path: string;
  private readonly db: DatabaseHandle;
  private readonly now: () => number;
  private closed = false;

  constructor(options: DiskEmbeddingCacheOptions = {}) {
    const cacheDir = options.cacheDir ?? DEFAULT_VEC_CACHE_DIR;
    mkdirSync(cacheDir, { recursive: true });
    this.path = join(cacheDir, options.fileName ?? VEC_CACHE_FILE);
    this.now = options.now ?? Date.now;
    this.db = openDatabase(this.path);
    this.db.exec(VEC_CACHE_SCHEMA);
  }

  get(modelId: string, text: string, kind: EmbeddingKind = "doc"): Float32Array | undefined {
    this.assertOpen();
    const row = this.db
      .prepare(VEC_CACHE_SELECT)
      .get<{ dim: number; vec: Uint8Array }>(vecCacheKey(modelId, text, kind));
    if (!row) return undefined;
    return decodeVector(row.vec, Number(row.dim));
  }

  set(modelId: string, text: string, vector: Float32Array, kind: EmbeddingKind = "doc"): void {
    this.assertOpen();
    this.write({ modelId, text, vector, kind });
  }

  /** Insert many vectors atomically (one transaction, one fsync window). */
  setBatch(entries: ReadonlyArray<DiskEmbeddingCacheEntry>): void {
    this.assertOpen();
    if (entries.length === 0) return;
    this.db.transaction(() => {
      for (const entry of entries) this.write(entry);
    });
  }

  size(): number {
    this.assertOpen();
    const row = this.db.prepare(VEC_CACHE_COUNT).get<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private write(entry: DiskEmbeddingCacheEntry): void {
    const kind = entry.kind ?? "doc";
    const vector = entry.vector;
    this.db
      .prepare(VEC_CACHE_INSERT)
      .run(
        vecCacheKey(entry.modelId, entry.text, kind),
        entry.modelId,
        kind,
        vector.length,
        encodeVector(vector),
        this.now(),
      );
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("DiskEmbeddingCache: already closed");
  }
}

/* ------------------------------------------------------ cached embedder */

export interface DiskCachedEmbedderCounters {
  hits: number;
  misses: number;
}

/** `Embedder` plus the optional asymmetric query path the wrapper preserves. */
type EmbedderWithQuery = Embedder & { embedQuery?: (query: string) => Promise<Float32Array> };

/**
 * Cache front for an `Embedder`: L1 memory, L2 disk (optional), then the inner
 * embedder. `hits` counts vectors answered without a model call (L1 or L2);
 * `misses` counts vectors actually sent to the inner embedder.
 *
 * The wrapper is an honest proxy: `embed`/`embedBatch` cache under
 * `kind = "doc"`, `embedQuery` under `kind = "query"` and delegates to
 * `inner.embedQuery ?? inner.embed`. `embedMultimodal` is exposed only when the
 * inner embedder has it, and is never cached by text — a text key would collide
 * two different images embedded with the same caption.
 */
export class DiskCachedEmbedder implements Embedder {
  readonly counters: DiskCachedEmbedderCounters;
  readonly disk?: DiskEmbeddingCache;
  embedMultimodal?: (input: { text?: string; media?: EvidenceMedia }) => Promise<Float32Array>;
  private readonly inner: EmbedderWithQuery;
  private readonly memory = new Map<string, Float32Array>();

  constructor(
    inner: Embedder,
    disk?: DiskEmbeddingCache,
    counters: DiskCachedEmbedderCounters = { hits: 0, misses: 0 },
  ) {
    this.inner = inner;
    this.disk = disk;
    this.counters = counters;
    if (typeof inner.embedMultimodal === "function") {
      const delegate = inner.embedMultimodal.bind(inner);
      this.embedMultimodal = (input) => delegate(input);
    }
  }

  get id(): string {
    return this.inner.id;
  }

  get dim(): number {
    return this.inner.dim;
  }

  get minCosine(): number | undefined {
    return this.inner.minCosine;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedDoc(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const out = new Array<Float32Array>(texts.length);
    const missing: Array<{ index: number; text: string }> = [];
    for (const [index, text] of texts.entries()) {
      const hit = this.lookup(text, "doc");
      if (hit) {
        this.counters.hits += 1;
        out[index] = hit;
      } else {
        missing.push({ index, text });
      }
    }
    if (missing.length === 0) return out;

    const vectors = await this.inner.embedBatch(missing.map((entry) => entry.text));
    const writes: DiskEmbeddingCacheEntry[] = [];
    for (const [offset, entry] of missing.entries()) {
      const vector = vectors[offset] ?? new Float32Array(this.inner.dim);
      this.counters.misses += 1;
      this.remember(entry.text, vector, "doc");
      writes.push({ modelId: this.inner.id, text: entry.text, vector, kind: "doc" });
      out[entry.index] = vector;
    }
    this.disk?.setBatch(writes);
    return out;
  }

  /**
   * Query-side embedding. Never shares a cache slot with `embed`: an asymmetric
   * `query:`-prefixed vector is not interchangeable with the document vector of
   * the same text, so a shared key would silently degrade retrieval.
   */
  async embedQuery(query: string): Promise<Float32Array> {
    const hit = this.lookup(query, "query");
    if (hit) {
      this.counters.hits += 1;
      return hit;
    }
    const embedQuery = this.inner.embedQuery;
    const vector = embedQuery
      ? await embedQuery.call(this.inner, query)
      : await this.inner.embed(query);
    this.counters.misses += 1;
    this.remember(query, vector, "query");
    this.disk?.set(this.inner.id, query, vector, "query");
    return vector;
  }

  private async embedDoc(text: string): Promise<Float32Array> {
    const hit = this.lookup(text, "doc");
    if (hit) {
      this.counters.hits += 1;
      return hit;
    }
    const vector = await this.inner.embed(text);
    this.counters.misses += 1;
    this.remember(text, vector, "doc");
    this.disk?.set(this.inner.id, text, vector, "doc");
    return vector;
  }

  private lookup(text: string, kind: EmbeddingKind): Float32Array | undefined {
    const key = vecCacheKey(this.inner.id, text, kind);
    const memory = this.memory.get(key);
    if (memory) return memory;
    const disk = this.disk?.get(this.inner.id, text, kind);
    if (!disk) return undefined;
    this.memory.set(key, disk);
    return disk;
  }

  private remember(text: string, vector: Float32Array, kind: EmbeddingKind): void {
    this.memory.set(vecCacheKey(this.inner.id, text, kind), vector);
  }
}

/* ------------------------------------------------------- per-query diff */

export interface QueryScoreRecord {
  queryId: string;
  suite: string;
  /** Primary suite metric for this query in [0, 1]. */
  score: number;
  /** Ranked evidence ids, best first, as the run actually returned them. */
  topIds: string[];
  goldIds?: string[];
  /** Reasoning hops this query exercises; absent means single-hop (`1`). */
  hopDepth?: number;
  /** Answer synthesis shape (e.g. `"comparison"`); absent means unlabelled. */
  synthesisType?: string;
}

export interface QueryDelta {
  queryId: string;
  suite: string;
  baseline: number;
  candidate: number;
  delta: number;
  baselineTopIds: string[];
  candidateTopIds: string[];
  /** Hop depth carried from the scored records, candidate first. */
  hopDepth?: number;
  /** Synthesis type carried from the scored records, candidate first. */
  synthesisType?: string;
}

export interface QueryDiffSummary {
  total: number;
  improved: number;
  regressed: number;
  tied: number;
  baselineMean: number;
  candidateMean: number;
  meanDelta: number;
  topWins: QueryDelta[];
  topRegressions: QueryDelta[];
}

/** Float noise guard: scores below this are ties, not wins. */
const DELTA_EPSILON = 1e-9;

function recordKey(record: Pick<QueryScoreRecord, "queryId" | "suite">): string {
  return `${record.suite}::${record.queryId}`;
}

function zero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/** A mean whose every component is float noise is a tie, not a tiny win. */
function denoise(value: number): number {
  return Math.abs(value) < DELTA_EPSILON ? 0 : zero(value);
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** One paired delta, carrying the depth/synthesis labels the run recorded. */
function buildDelta(prior: QueryScoreRecord, record: QueryScoreRecord): QueryDelta {
  const delta: QueryDelta = {
    queryId: record.queryId,
    suite: record.suite,
    baseline: prior.score,
    candidate: record.score,
    delta: zero(record.score - prior.score),
    baselineTopIds: [...prior.topIds],
    candidateTopIds: [...record.topIds],
  };
  // The candidate is the variant under test, so its label wins; the baseline
  // label is the fallback when a variant forwards fewer fields than it scored.
  const hopDepth = record.hopDepth ?? prior.hopDepth;
  if (hopDepth !== undefined) delta.hopDepth = hopDepth;
  const synthesisType = record.synthesisType ?? prior.synthesisType;
  if (synthesisType !== undefined) delta.synthesisType = synthesisType;
  return delta;
}

/**
 * Pair the two runs. Only queries scored in *both* runs survive: a query a
 * variant skipped entirely has no comparable outcome, and folding it in as a
 * zero would turn a harness bug into a fabricated regression.
 */
function collectDeltas(
  baseline: readonly QueryScoreRecord[],
  candidate: readonly QueryScoreRecord[],
): QueryDelta[] {
  const before = new Map<string, QueryScoreRecord>();
  for (const record of baseline) before.set(recordKey(record), record);

  const deltas: QueryDelta[] = [];
  for (const record of candidate) {
    const prior = before.get(recordKey(record));
    if (!prior) continue;
    deltas.push(buildDelta(prior, record));
  }
  return deltas;
}

/**
 * Summarize a set of paired deltas. Wins and losses are ordered by absolute
 * delta with a stable `suite::queryId` tie-break, so the same inputs always
 * render the same table.
 */
function summarizeDeltas(deltas: readonly QueryDelta[], topN: number): QueryDiffSummary {
  const limit = Number.isFinite(topN) ? Math.max(0, Math.trunc(topN)) : 0;
  const wins = deltas
    .filter((entry) => entry.delta > DELTA_EPSILON)
    .sort((left, right) => right.delta - left.delta || recordKey(left).localeCompare(recordKey(right)));
  const losses = deltas
    .filter((entry) => entry.delta < -DELTA_EPSILON)
    .sort((left, right) => left.delta - right.delta || recordKey(left).localeCompare(recordKey(right)));

  const baselineMean = average(deltas.map((entry) => entry.baseline));
  const candidateMean = average(deltas.map((entry) => entry.candidate));

  return {
    total: deltas.length,
    improved: wins.length,
    regressed: losses.length,
    tied: deltas.length - wins.length - losses.length,
    baselineMean: zero(baselineMean),
    candidateMean: zero(candidateMean),
    meanDelta: denoise(average(deltas.map((entry) => entry.delta))),
    topWins: wins.slice(0, limit),
    topRegressions: losses.slice(0, limit),
  };
}

/**
 * Compare two runs query by query.
 *
 * `total` is the intersection of both runs, means are over that intersection
 * only, and a delta inside float noise is a tie rather than a tiny win.
 */
export function diffQueryOutcomes(
  baseline: readonly QueryScoreRecord[],
  candidate: readonly QueryScoreRecord[],
  topN = 10,
): QueryDiffSummary {
  return summarizeDeltas(collectDeltas(baseline, candidate), topN);
}

/* ------------------------------------------------------ depth-bucketed diff */

/** One hop-depth slice of a diff; `hopDepth` is `1` when the run was unlabelled. */
export interface DepthDiffBucket {
  hopDepth: number;
  total: number;
  improved: number;
  regressed: number;
  tied: number;
  baselineMean: number;
  candidateMean: number;
  meanDelta: number;
  topRegressions: QueryDelta[];
}

/**
 * Overall diff plus two slices that a single mean hides: by reasoning depth and
 * by synthesis shape.
 *
 * A lever that lifts 1-hop recall while collapsing 3-hop chains can hold the
 * composite flat; only the per-depth row names the trade. Buckets are sorted by
 * ascending hop depth so a reader sees the ladder a multi-hop suite walks.
 */
export interface DepthDiffReport {
  overall: QueryDiffSummary;
  byDepth: DepthDiffBucket[];
  /** Keyed by synthesis type; records without a non-empty label are excluded. */
  bySynthesisType: Record<string, QueryDiffSummary>;
}

/** Unlabelled or non-finite depth is single-hop; a depth is a count, not a score. */
function normalizeHopDepth(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1;
  return value;
}

function synthesisTypeOf(delta: QueryDelta): string | undefined {
  const type = delta.synthesisType;
  return typeof type === "string" && type.length > 0 ? type : undefined;
}

/**
 * Diff two runs with the same intersection rule as `diffQueryOutcomes`, then
 * regroup that same intersection by hop depth and synthesis type.
 *
 * Grouping never re-pairs or re-weights: every record counted in a bucket is a
 * record counted in `overall`, so the buckets sum back to the whole.
 */
export function diffQueryOutcomesByDepth(
  baseline: readonly QueryScoreRecord[],
  candidate: readonly QueryScoreRecord[],
  topN = 10,
): DepthDiffReport {
  const deltas = collectDeltas(baseline, candidate);

  const depthGroups = new Map<number, QueryDelta[]>();
  for (const delta of deltas) {
    const hopDepth = normalizeHopDepth(delta.hopDepth);
    const group = depthGroups.get(hopDepth);
    if (group) group.push(delta);
    else depthGroups.set(hopDepth, [delta]);
  }

  const byDepth: DepthDiffBucket[] = [...depthGroups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([hopDepth, group]) => {
      const summary = summarizeDeltas(group, topN);
      return {
        hopDepth,
        total: summary.total,
        improved: summary.improved,
        regressed: summary.regressed,
        tied: summary.tied,
        baselineMean: summary.baselineMean,
        candidateMean: summary.candidateMean,
        meanDelta: summary.meanDelta,
        topRegressions: summary.topRegressions,
      };
    });

  const typeGroups = new Map<string, QueryDelta[]>();
  for (const delta of deltas) {
    const type = synthesisTypeOf(delta);
    if (type === undefined) continue;
    const group = typeGroups.get(type);
    if (group) group.push(delta);
    else typeGroups.set(type, [delta]);
  }

  const bySynthesisType: Record<string, QueryDiffSummary> = {};
  for (const type of [...typeGroups.keys()].sort((left, right) => left.localeCompare(right))) {
    const group = typeGroups.get(type);
    if (group) bySynthesisType[type] = summarizeDeltas(group, topN);
  }

  return {
    overall: summarizeDeltas(deltas, topN),
    byDepth,
    bySynthesisType,
  };
}

/* --------------------------------------------------------- summary table */

export interface AblationRunRow {
  label: string;
  composite: number;
  deltaVsBaseline: number;
  suites: Record<string, number>;
  p50Ms?: number;
  p95Ms?: number;
}

const MISSING_CELL = "—";

function fixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) return MISSING_CELL;
  const rounded = Number(value.toFixed(digits));
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(digits);
}

function signed(value: number, digits: number): string {
  if (!Number.isFinite(value)) return MISSING_CELL;
  const rounded = Number(value.toFixed(digits));
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  const sign = normalized > 0 ? "+" : "";
  return `${sign}${normalized.toFixed(digits)}`;
}

function optionalFixed(value: number | undefined, digits: number): string {
  return value === undefined || value === null || !Number.isFinite(value)
    ? MISSING_CELL
    : fixed(value, digits);
}

/** Percent of a [0, 1] rate; an absent or non-finite rate is a missing cell. */
function percent(value: number | undefined, digits: number): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return MISSING_CELL;
  const scaled = Number((value * 100).toFixed(digits));
  const normalized = Object.is(scaled, -0) ? 0 : scaled;
  return `${normalized.toFixed(digits)}%`;
}

/** Suite columns are the union in first-seen order, so rows stay comparable. */
function unionSuiteIds(rows: readonly { suites: Record<string, number> }[]): string[] {
  const suiteIds: string[] = [];
  for (const row of rows) {
    for (const id of Object.keys(row.suites)) {
      if (!suiteIds.includes(id)) suiteIds.push(id);
    }
  }
  return suiteIds;
}

/** Keep a label from breaking the table: a raw `|` would add a phantom column. */
function cellText(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/**
 * Render an ablation grid as GitHub-flavored Markdown.
 *
 * Suite columns are the union of every row's suites in first-seen order (never
 * sorted), so variants stay compared column-for-column even when one run lacked
 * a suite; a missing score renders as an em dash rather than a zero. Delta is
 * signed and labeled in points so "+1.20" cannot be read as a ratio.
 */
export function formatAblationSummary(rows: readonly AblationRunRow[]): string {
  const suiteIds = unionSuiteIds(rows);

  const header = [
    "Variant",
    "Composite",
    "Δ vs baseline (pts)",
    ...suiteIds,
    "p50 (ms)",
    "p95 (ms)",
  ];
  const divider = ["---", "---:", "---:", ...suiteIds.map(() => "---:"), "---:", "---:"];
  const lines: string[] = ["### Ablation summary", ""];

  if (rows.length === 0) {
    lines.push("_No ablation rows._");
    return lines.join("\n");
  }

  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${divider.join(" | ")} |`);
  for (const row of rows) {
    const cells = [
      row.label,
      fixed(row.composite, 2),
      signed(row.deltaVsBaseline, 2),
      ...suiteIds.map((id) => {
        const score = row.suites[id];
        return score === undefined ? MISSING_CELL : fixed(score, 3);
      }),
      optionalFixed(row.p50Ms, 1),
      optionalFixed(row.p95Ms, 1),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

/* ------------------------------------------------------ depth diff table */

const DEPTH_HEADER = [
  "Hop depth",
  "Queries",
  "Improved",
  "Regressed",
  "Tied",
  "Baseline mean",
  "Candidate mean",
  "Δ mean",
];

const DEPTH_DIVIDER = ["---", "---:", "---:", "---:", "---:", "---:", "---:", "---:"];

const SYNTHESIS_HEADER = ["Synthesis", ...DEPTH_HEADER.slice(1)];

type DepthRowMetrics = Pick<
  DepthDiffBucket,
  | "total"
  | "improved"
  | "regressed"
  | "tied"
  | "baselineMean"
  | "candidateMean"
  | "meanDelta"
>;

function depthDiffRow(label: string, metrics: DepthRowMetrics): string {
  const cells = [
    cellText(label),
    String(metrics.total),
    String(metrics.improved),
    String(metrics.regressed),
    String(metrics.tied),
    fixed(metrics.baselineMean, 3),
    fixed(metrics.candidateMean, 3),
    signed(metrics.meanDelta, 3),
  ];
  return `| ${cells.join(" | ")} |`;
}

/**
 * Render a depth-bucketed diff as GitHub-flavored Markdown.
 *
 * One row per hop depth, ascending, plus an `all` row so a bucket can be read
 * against the whole intersection. `Δ mean` is signed and in score units (not
 * percentage points): a 3-hop row is where a multi-hop lever either pays or
 * hides behind a flat composite. Synthesis-type slices follow when the run
 * labelled them.
 */
export function formatDepthDiffSummary(report: DepthDiffReport): string {
  const lines: string[] = ["### Depth diff summary", ""];

  if (report.byDepth.length === 0) {
    lines.push("_No depth-bucketed queries._");
  } else {
    lines.push(`| ${DEPTH_HEADER.join(" | ")} |`);
    lines.push(`| ${DEPTH_DIVIDER.join(" | ")} |`);
    for (const bucket of report.byDepth) {
      lines.push(depthDiffRow(`${bucket.hopDepth}-hop`, bucket));
    }
    lines.push(depthDiffRow("all", report.overall));
  }

  const types = Object.keys(report.bySynthesisType);
  if (types.length > 0) {
    lines.push("", "### Diff by synthesis type", "");
    lines.push(`| ${SYNTHESIS_HEADER.join(" | ")} |`);
    lines.push(`| ${DEPTH_DIVIDER.join(" | ")} |`);
    for (const type of types) {
      const summary = report.bySynthesisType[type];
      if (summary) lines.push(depthDiffRow(type, summary));
    }
  }

  return lines.join("\n");
}

/* ------------------------------------------------- Wave 28 ablation matrix */

/** An ablation row that also names the Wave 28 lever and its fate. */
export interface Wave28AblationRow extends AblationRunRow {
  leverId?: Wave28LeverId;
  /** `baseline` is the all-levers reference; `dropped` keeps a loss on record. */
  status?: "kept" | "dropped" | "baseline";
  /** Escalation rate in [0, 1], rendered as a percentage. */
  escalationRate?: number;
  /** Mean LLM calls per query for this variant. */
  llmCalls?: number;
}

/**
 * Render the Wave 28 lever matrix as GitHub-flavored Markdown.
 *
 * Input order is preserved, because the row order *is* the lever order the run
 * walked. `Lever` and `Status` render an em dash when a row does not name them,
 * suite columns are a first-seen union like `formatAblationSummary`, and a
 * dropped lever keeps its row: a matrix that shows only wins has not proven its
 * losses were measured.
 */
export function formatWave28AblationMatrix(rows: readonly Wave28AblationRow[]): string {
  const suiteIds = unionSuiteIds(rows);
  const header = [
    "Lever",
    "Variant",
    "Status",
    "Composite",
    "Δ vs baseline (pts)",
    "Escalation",
    "LLM calls",
    ...suiteIds,
  ];
  const divider = [
    "---",
    "---",
    "---",
    "---:",
    "---:",
    "---:",
    "---:",
    ...suiteIds.map(() => "---:"),
  ];
  const lines: string[] = ["### Wave 28 ablation matrix", ""];

  if (rows.length === 0) {
    lines.push("_No ablation rows._");
    return lines.join("\n");
  }

  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${divider.join(" | ")} |`);
  for (const row of rows) {
    const cells = [
      row.leverId === undefined ? MISSING_CELL : cellText(row.leverId),
      cellText(row.label),
      row.status === undefined ? MISSING_CELL : cellText(row.status),
      fixed(row.composite, 2),
      signed(row.deltaVsBaseline, 2),
      percent(row.escalationRate, 1),
      optionalFixed(row.llmCalls, 1),
      ...suiteIds.map((id) => {
        const score = row.suites[id];
        return score === undefined ? MISSING_CELL : fixed(score, 3);
      }),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }

  if (rows.some((row) => row.status === "dropped")) {
    lines.push(
      "",
      "_A dropped lever keeps the delta that dropped it; a matrix that reports only wins has not measured its losses._",
    );
  }
  return lines.join("\n");
}
