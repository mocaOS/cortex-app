/**
 * Wave 65 — model-free-first L4/L5 living knowledge pages and procedural skill
 * synthesis.
 *
 * Three contracts share one correction model:
 *
 *  - **Stable block-ID delta refresh** ({@link refreshLivingPageDelta}):
 *    verified beliefs/observations are grouped by normalized topic and every
 *    section gets a deterministic `block:<topicHash>` identity. A refresh
 *    renders only blocks whose content revision changed; every untouched block
 *    keeps its exact bytes, markdown digest, version and timestamp. Unchanged
 *    refreshes are true no-ops, snapshot cutoffs never include newer
 *    observations, and `seenWatermark` advances monotonically. A deterministic
 *    refresh token plus {@link LivingPageRefreshSingleFlight} makes concurrent
 *    triggers single-flight (never racing or duplicating work). Zero model or
 *    network calls are made.
 *  - **Correction-aware paused-repair reads** ({@link readLivingPageSafe}):
 *    when any supporting evidence/belief of a block is withdrawn, superseded,
 *    retracted or tombstoned, the block is immediately replaced by a typed
 *    `withheld_pending_repair` notice naming the invalidated revision, while
 *    every independently supported block stays served byte-identically. The
 *    same projection applies to procedural cards passed alongside the page.
 *  - **Deterministic procedural cards** ({@link compileDeterministicProcedure}):
 *    repeated verified successful workflows compile into versioned, inspectable
 *    cards with cited commands/decisions and their full transitive derivation
 *    closure. A card inherits the withdrawal of every ancestor in that closure
 *    ({@link readProceduralCardSafe}).
 *
 * Everything is pure and deterministic for the same input values; optional
 * `engine` inputs only read existing evidence/belief state (never write, never
 * call a model).
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import {
  CortexError,
  isEvidenceStatusAlive,
  type Standing,
  type WhyNode,
} from "./types.ts";
import {
  isBeliefRecordLive,
  isBeliefStandingLive,
  isEvidenceRecordAlive,
  isExpiredAt,
} from "./internal/visibility-seam.ts";

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

export const LIVING_PAGE_SCHEMA = "cortex/living-page@1" as const;
export const LIVING_PAGE_SAFE_SCHEMA = "cortex/living-page-safe@1" as const;
export const LIVING_PROCEDURE_SCHEMA = "cortex/living-procedure@1" as const;
export const LIVING_PROCEDURE_SAFE_SCHEMA = "cortex/living-procedure-safe@1" as const;

export const LIVING_BLOCK_ID_PREFIX = "block:" as const;
export const WITHHELD_PENDING_REPAIR = "withheld_pending_repair" as const;
export const DEFAULT_LIVING_TOPIC = "general";
export const DEFAULT_MIN_REPEATED_WORKFLOWS = 2;

const DEFAULT_ALLOWED_STANDINGS: readonly Standing[] = ["accepted", "corroborated"];
const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;

// ---------------------------------------------------------------------------
// Small deterministic helpers
// ---------------------------------------------------------------------------

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function uniqueSorted(values: readonly (string | undefined | null)[]): string[] {
  const set = new Set<string>();
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) set.add(value);
  }
  return [...set].sort(compareStrings);
}

function uniqueQuotes(quotes: readonly LivingPageQuote[]): LivingPageQuote[] {
  const map = new Map<string, LivingPageQuote>();
  for (const quote of quotes) {
    const evidenceId = cleanString(quote.evidenceId);
    const text = cleanString(quote.quote);
    if (evidenceId === undefined || text === undefined) continue;
    map.set(`${evidenceId}\u0000${text}`, { evidenceId, quote: text });
  }
  return [...map.values()].sort(
    (a, b) => compareStrings(a.evidenceId, b.evidenceId) || compareStrings(a.quote, b.quote),
  );
}

function normalizeStandings(standings: readonly Standing[] | undefined): Set<Standing> {
  return new Set(standings ?? DEFAULT_ALLOWED_STANDINGS);
}

function titleFromKey(key: string): string {
  const words = key
    .replace(/[^A-Za-z0-9]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter((word) => word.length > 0);
  if (words.length === 0) return "Living Page";
  return words
    .map((word) => word.slice(0, 1).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

function slugifyKey(key: string): string {
  const slug = key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : "living-procedure";
}

// ---------------------------------------------------------------------------
// Stable block IDs
// ---------------------------------------------------------------------------

/** Canonical topic identity used for grouping observations and block IDs. */
export function normalizeLivingTopic(topic: string): string {
  if (typeof topic !== "string") return "";
  return topic.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
}

/** Deterministic topic hash; the first 16 hex chars of the canonical digest. */
export function livingPageBlockTopicHash(topic: string): string {
  const normalized = normalizeLivingTopic(topic);
  if (normalized.length === 0) {
    throw new CortexError("living.topic_required", "living page block topic must be non-empty");
  }
  return sha256Hex(canonicalize({ schema: "cortex/living-block@1", topic: normalized })).slice(0, 16);
}

/** Stable block identity: `block:<topicHash>`. */
export function livingPageBlockId(topic: string): string {
  return `${LIVING_BLOCK_ID_PREFIX}${livingPageBlockTopicHash(topic)}`;
}

// ---------------------------------------------------------------------------
// Cutoffs, watermarks and derivation support
// ---------------------------------------------------------------------------

export interface LivingPageCutoff {
  seq?: number;
  recordedAt?: number;
  revision?: string;
}

export type LivingPageCutoffInput = number | LivingPageCutoff;

export interface LivingPageWatermark {
  /** Highest observation sequence included in the snapshot. */
  seq: number;
  /** Highest observation recordedAt included in the snapshot. */
  recordedAt: number;
  /** Revision tag of the processed snapshot. */
  revision: string;
}

export interface LivingPageDerivationEdge {
  id: string;
  parents: readonly string[];
}

export interface LivingPageQuote {
  evidenceId: string;
  quote: string;
}

export type LivingPageInvalidationKind =
  | "withdrawn"
  | "superseded"
  | "tombstoned"
  | "retracted";

export interface LivingPageInvalidation {
  id: string;
  kind: LivingPageInvalidationKind;
  /** Revision of the invalidation event referenced by the withheld notice. */
  revision?: string;
  /** Alias for `revision`. */
  invalidatedRevision?: string;
  reason?: string;
  at?: number;
}

function normalizeCutoff(input: LivingPageCutoffInput | undefined): LivingPageCutoff {
  if (input === undefined) return {};
  if (typeof input === "number") {
    if (!Number.isFinite(input)) {
      throw new CortexError("living.cutoff_invalid", "snapshot cutoff must be a finite number");
    }
    return { recordedAt: input };
  }
  const out: LivingPageCutoff = {};
  const seq = finiteNumber(input.seq);
  const recordedAt = finiteNumber(input.recordedAt);
  const revision = cleanString(input.revision);
  if (seq !== undefined) out.seq = seq;
  if (recordedAt !== undefined) out.recordedAt = recordedAt;
  if (revision !== undefined) out.revision = revision;
  return out;
}

function sameCutoff(a: LivingPageCutoff, b: LivingPageCutoff): boolean {
  return canonicalize(a) === canonicalize(b);
}

function sameWatermark(a: LivingPageWatermark, b: LivingPageWatermark): boolean {
  return a.seq === b.seq && a.recordedAt === b.recordedAt && a.revision === b.revision;
}

function buildEdgeMap(
  edges: readonly LivingPageDerivationEdge[] | undefined,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const edge of edges ?? []) {
    const id = cleanString(edge.id);
    if (id === undefined) continue;
    const parents = uniqueSorted(Array.isArray(edge.parents) ? edge.parents : []);
    const existing = map.get(id);
    map.set(id, uniqueSorted([...(existing ?? []), ...parents]));
  }
  return map;
}

function collectWhyParentIds(why: WhyNode | undefined): string[] {
  const out = new Set<string>();
  const seen = new Set<string>();
  const walk = (node: WhyNode | undefined): void => {
    if (node === undefined || seen.has(node.beliefId)) return;
    seen.add(node.beliefId);
    out.add(node.beliefId);
    for (const edge of node.derivedFrom ?? []) {
      if (typeof edge.parentId === "string" && edge.parentId.length > 0) {
        out.add(edge.parentId);
      }
      walk(edge.node);
    }
  };
  walk(why);
  return [...out];
}

interface SupportExpander {
  expand(seeds: readonly string[]): string[];
}

function createSupportExpander(
  edges: readonly LivingPageDerivationEdge[] | undefined,
  engine: CortexEngine | undefined,
  scopeId: string,
): SupportExpander {
  const edgeMap = buildEdgeMap(edges);
  const parentCache = new Map<string, string[]>();
  const parentsOf = (id: string): string[] => {
    const cached = parentCache.get(id);
    if (cached !== undefined) return cached;
    const parents = new Set<string>(edgeMap.get(id) ?? []);
    if (engine !== undefined) {
      const belief = engine.getBelief(id);
      if (belief !== undefined && belief.scopeId === scopeId) {
        try {
          const why =
            typeof engine.explainBelief === "function"
              ? engine.explainBelief(scopeId, id)
              : engine.graphInspect(scopeId, { beliefId: id }).why;
          for (const parentId of collectWhyParentIds(why)) {
            if (parentId !== id) parents.add(parentId);
          }
        } catch {
          // Read-only best effort: explicit support ids still participate.
        }
      }
    }
    const result = uniqueSorted([...parents]);
    parentCache.set(id, result);
    return result;
  };
  return {
    expand(seeds: readonly string[]): string[] {
      const seen = new Set<string>();
      const stack = uniqueSorted(seeds);
      while (stack.length > 0 && seen.size < 4096) {
        const current = stack.pop();
        if (current === undefined) break;
        if (seen.has(current)) continue;
        seen.add(current);
        for (const parent of parentsOf(current)) {
          if (!seen.has(parent)) stack.push(parent);
        }
      }
      return [...seen].sort(compareStrings);
    },
  };
}

// ---------------------------------------------------------------------------
// Living page observation and block contracts
// ---------------------------------------------------------------------------

export interface LivingPageWorkflowMeta {
  procedureKey?: string;
  runId?: string;
  step?: number;
  command?: string;
  decision?: string;
  outcome?: "success" | "failure" | "unknown";
}

export interface LivingPageObservation {
  /** Stable observation/belief/evidence id. */
  id: string;
  /** Topic key; falls back to `claimKey` prefix, then `general`. */
  topic?: string;
  heading?: string;
  content: string;
  kind?: string;
  claimKey?: string;
  derivedFromIds?: readonly string[];
  /** Alias for `derivedFromIds` (e.g. workflow-level support citations). */
  supportIds?: readonly string[];
  quotes?: readonly LivingPageQuote[];
  standing?: Standing;
  /** Explicit verification marker; default `true`. */
  verified?: boolean;
  /** Explicit liveness marker; default `true`. */
  active?: boolean;
  order?: number;
  recordedAt?: number;
  seq?: number;
  revision?: string;
  sourceUri?: string;
  workflow?: LivingPageWorkflowMeta;
}

export interface LivingPageBlock {
  blockId: string;
  topic: string;
  topicHash: string;
  heading: string;
  order: number;
  status: "active";
  markdown: string;
  markdownDigest: string;
  observationRevision: string;
  observationIds: string[];
  supportIds: string[];
  citations: LivingPageQuote[];
  version: number;
  updatedAt: number;
  revision: string;
}

export interface LivingPageSnapshot {
  schema: typeof LIVING_PAGE_SCHEMA;
  scopeId: string;
  slug: string;
  title: string;
  version: number;
  updatedAt: number;
  revision: string;
  pageDigest: string;
  blocks: LivingPageBlock[];
  markdown: string;
  seenWatermark: LivingPageWatermark;
  snapshotCutoff: LivingPageCutoff;
}

export interface RefreshLivingPageDeltaInput {
  scopeId: string;
  slug: string;
  title?: string;
  previous?: LivingPageSnapshot | null;
  observations: readonly LivingPageObservation[];
  /** Inclusive snapshot cutoff; observations newer than the cutoff are excluded. */
  snapshotCutoff?: LivingPageCutoffInput;
  /** Deterministic clock for changed/new blocks; defaults to data timestamps. */
  now?: number;
  /** Optional explicit content revision (e.g. commit digest). */
  sourceRevision?: string;
  allowedStandings?: readonly Standing[];
  derivationEdges?: readonly LivingPageDerivationEdge[];
  /** Optional read-only engine used to expand derivation parents. */
  engine?: CortexEngine;
  /** Active single-flight token for this page, when a refresh is in flight. */
  activeRefreshToken?: string;
  /** Optional explicit trigger token; defaults to a deterministic digest. */
  triggerToken?: string;
}

export interface LivingPageSingleFlightOutcome {
  acquired: boolean;
  triggerToken: string;
  refreshToken?: string;
  activeToken?: string;
  reason: "acquired" | "in_flight" | "no_op";
}

export interface RefreshLivingPageDeltaResult {
  schema: typeof LIVING_PAGE_SCHEMA;
  page: LivingPageSnapshot;
  markdown: string;
  changed: boolean;
  noOp: boolean;
  watermarkAdvanced: boolean;
  addedBlockIds: string[];
  changedBlockIds: string[];
  removedBlockIds: string[];
  preservedBlockIds: string[];
  seenWatermark: LivingPageWatermark;
  snapshotCutoff: LivingPageCutoff;
  revision: string;
  version: number;
  empty: boolean;
  excludedBeforeCutoff: number;
  rejectedUnverifiedIds: string[];
  rejectedInactiveIds: string[];
  rejectedStandingIds: string[];
  rejectedEmptyIds: string[];
  singleFlight: LivingPageSingleFlightOutcome;
  duplicateTrigger: boolean;
  skippedInFlight: boolean;
  modelCalls: 0;
  wrote: false;
  llm: "none";
}

export interface LivingPageRefreshTokenInput {
  scopeId: string;
  slug: string;
  baseVersion?: number;
  snapshotCutoff?: LivingPageCutoffInput;
  revision?: string;
}

/** Deterministic refresh token for one page snapshot trigger. */
export function livingPageRefreshToken(input: LivingPageRefreshTokenInput): string {
  const scopeId = cleanString(input.scopeId);
  const slug = cleanString(input.slug);
  if (scopeId === undefined || slug === undefined) {
    throw new CortexError("living.refresh_token_invalid", "refresh token needs scopeId and slug");
  }
  return `rt_${sha256Hex(
    canonicalize({
      schema: "cortex/living-refresh-token@1",
      scopeId,
      slug,
      baseVersion: finiteNumber(input.baseVersion) ?? 0,
      cutoff: normalizeCutoff(input.snapshotCutoff),
      revision: cleanString(input.revision) ?? null,
    }),
  ).slice(0, 24)}`;
}

// ---------------------------------------------------------------------------
// Single-flight token coordinator
// ---------------------------------------------------------------------------

export interface SingleFlightAcquireOptions {
  now?: number;
  ttlMs?: number;
}

export interface SingleFlightAcquireResult {
  acquired: boolean;
  token: string;
  activeToken?: string;
}

export interface SingleFlightRunResult<T> {
  executed: boolean;
  token: string;
  activeToken?: string;
  result?: T;
}

/**
 * Deterministic in-process single-flight gate. Acquisition is synchronous, so
 * two concurrent triggers for the same page key never both enter the work
 * body. Leases release on completion/failure or after their logical TTL.
 */
export class LivingPageRefreshSingleFlight {
  private readonly leases = new Map<
    string,
    { token: string; acquiredAt: number; expiresAt?: number }
  >();

  activeToken(key: string, now = 0): string | undefined {
    const lease = this.leases.get(key);
    if (lease === undefined) return undefined;
    if (lease.expiresAt !== undefined && now >= lease.expiresAt) {
      this.leases.delete(key);
      return undefined;
    }
    return lease.token;
  }

  acquire(
    key: string,
    token: string,
    options: SingleFlightAcquireOptions = {},
  ): SingleFlightAcquireResult {
    const normalizedKey = cleanString(key);
    const normalizedToken = cleanString(token);
    if (normalizedKey === undefined) {
      throw new CortexError("living.refresh_key_required", "single-flight key is required");
    }
    if (normalizedToken === undefined) {
      throw new CortexError("living.refresh_token_required", "single-flight token is required");
    }
    const now = finiteNumber(options.now) ?? 0;
    const active = this.activeToken(normalizedKey, now);
    if (active !== undefined) {
      return { acquired: false, token: normalizedToken, activeToken: active };
    }
    const ttl = finiteNumber(options.ttlMs);
    const expiresAt = ttl !== undefined && ttl > 0 ? now + ttl : undefined;
    this.leases.set(normalizedKey, {
      token: normalizedToken,
      acquiredAt: now,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
    return { acquired: true, token: normalizedToken };
  }

  complete(key: string, token: string): boolean {
    const lease = this.leases.get(key);
    if (lease === undefined || lease.token !== token) return false;
    this.leases.delete(key);
    return true;
  }

  release(key: string, token: string): boolean {
    return this.complete(key, token);
  }

  activeKeys(now = 0): string[] {
    return [...this.leases.keys()]
      .filter((key) => this.activeToken(key, now) !== undefined)
      .sort(compareStrings);
  }

  async runExclusive<T>(
    key: string,
    token: string,
    work: (token: string) => T | Promise<T>,
    options: SingleFlightAcquireOptions = {},
  ): Promise<SingleFlightRunResult<T>> {
    const lease = this.acquire(key, token, options);
    if (!lease.acquired) {
      return {
        executed: false,
        token: lease.token,
        ...(lease.activeToken !== undefined ? { activeToken: lease.activeToken } : {}),
      };
    }
    try {
      const result = await work(lease.token);
      this.complete(key, lease.token);
      return { executed: true, token: lease.token, result };
    } catch (error) {
      this.release(key, lease.token);
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Observation normalization / rendering
// ---------------------------------------------------------------------------

interface NormalizedObservation {
  observation: LivingPageObservation;
  id: string;
  topic: string;
  rawTopic?: string;
  heading?: string;
  content: string;
  quotes: LivingPageQuote[];
  supportIds: string[];
  order: number;
  recordedAt: number;
  seq: number;
  fingerprint: Record<string, unknown>;
}

function observationTopic(observation: LivingPageObservation): string {
  const explicit = cleanString(observation.topic);
  const claimPrefix = cleanString(observation.claimKey?.split(/[#.:/]/u)[0]);
  const topic = normalizeLivingTopic(explicit ?? claimPrefix ?? DEFAULT_LIVING_TOPIC);
  return topic.length > 0 ? topic : DEFAULT_LIVING_TOPIC;
}

function rawObservationTopic(observation: LivingPageObservation): string | undefined {
  return cleanString(observation.topic) ?? cleanString(observation.claimKey?.split(/[#.:/]/u)[0]);
}

function normalizeObservation(
  observation: LivingPageObservation,
  expander: SupportExpander,
): NormalizedObservation | undefined {
  const id = cleanString(observation.id);
  if (id === undefined) return undefined;
  const content = (typeof observation.content === "string" ? observation.content : "")
    .replace(/\r\n?/gu, "\n")
    .trim();
  const workflow = observation.workflow;
  const workflowCommand = cleanString(workflow?.command);
  const workflowDecision = cleanString(workflow?.decision);
  if (content.length === 0 && workflowCommand === undefined && workflowDecision === undefined) {
    return undefined;
  }
  const quotes = uniqueQuotes(
    (observation.quotes ?? []).map((quote) => ({
      evidenceId: quote.evidenceId,
      quote: quote.quote,
    })),
  );
  const supportSeeds = uniqueSorted([
    id,
    ...(observation.derivedFromIds ?? []),
    ...(observation.supportIds ?? []),
    ...quotes.map((quote) => quote.evidenceId),
  ]);
  const supportIds = expander.expand(supportSeeds);
  const topic = observationTopic(observation);
  const rawTopic = rawObservationTopic(observation);
  const heading = cleanString(observation.heading);
  const order = finiteNumber(observation.order) ?? 0;
  const recordedAt = finiteNumber(observation.recordedAt) ?? 0;
  const seq = finiteNumber(observation.seq) ?? 0;
  const revision = cleanString(observation.revision);
  const normalizedWorkflow =
    workflow === undefined
      ? undefined
      : {
          procedureKey: cleanString(workflow.procedureKey) ?? null,
          runId: cleanString(workflow.runId) ?? null,
          step: finiteNumber(workflow.step) ?? null,
          command: workflowCommand ?? null,
          decision: workflowDecision ?? null,
          outcome: cleanString(workflow.outcome) ?? null,
        };
  const fingerprint: Record<string, unknown> = {
    id,
    topic,
    heading: heading ?? null,
    content,
    kind: cleanString(observation.kind) ?? null,
    claimKey: cleanString(observation.claimKey) ?? null,
    supportIds,
    quotes,
    order,
    recordedAt,
    seq,
    revision: revision ?? null,
    workflow: normalizedWorkflow ?? null,
  };
  return {
    observation,
    id,
    topic,
    rawTopic,
    heading,
    content,
    quotes,
    supportIds,
    order,
    recordedAt,
    seq,
    fingerprint,
  };
}

function compareNormalizedObservations(a: NormalizedObservation, b: NormalizedObservation): number {
  return (
    a.order - b.order ||
    a.recordedAt - b.recordedAt ||
    a.seq - b.seq ||
    compareStrings(a.id, b.id)
  );
}

function pickBlockHeading(topic: string, observations: readonly NormalizedObservation[]): string {
  const counts = new Map<string, number>();
  const sorted = [...observations].sort((a, b) => compareStrings(a.id, b.id));
  for (const entry of sorted) {
    if (entry.heading === undefined) continue;
    counts.set(entry.heading, (counts.get(entry.heading) ?? 0) + 1);
  }
  if (counts.size > 0) {
    const ranked = [...counts.entries()].sort(
      (a, b) => b[1] - a[1] || compareStrings(a[0], b[0]),
    );
    const first = ranked[0];
    if (first !== undefined) return first[0];
  }
  for (const entry of sorted) {
    if (entry.rawTopic !== undefined) return entry.rawTopic;
  }
  return topic;
}

function renderObservationBullet(entry: NormalizedObservation): string {
  const workflow = entry.observation.workflow;
  const command = cleanString(workflow?.command);
  const decision = cleanString(workflow?.decision);
  let detail = entry.content.replace(/\n/gu, "\n  ");
  if (detail.length === 0) {
    if (command !== undefined) detail = `\`${command}\``;
    else if (decision !== undefined) detail = `**decision:** ${decision}`;
  } else if (command !== undefined && !detail.includes(command)) {
    detail = `\`${command}\` — ${detail}`;
  } else if (decision !== undefined && !detail.includes(decision)) {
    detail = `**decision:** ${decision} — ${detail}`;
  }
  return `- ${detail} \`[${entry.id}]\``;
}

function renderBlockMarkdown(
  blockId: string,
  heading: string,
  observations: readonly NormalizedObservation[],
  supportIds: readonly string[],
  quotes: readonly LivingPageQuote[],
): string {
  const lines: string[] = [`<!-- ${blockId} -->`, `## ${heading}`, ""];
  for (const entry of observations) lines.push(renderObservationBullet(entry));
  if (quotes.length > 0) {
    lines.push("");
    for (const quote of quotes) {
      lines.push(`> ${JSON.stringify(quote.quote)} — \`[${quote.evidenceId}]\``);
    }
  }
  lines.push("", `[support: ${supportIds.length > 0 ? supportIds.join(", ") : "none"}]`);
  return lines.join("\n");
}

function renderLivingPageMarkdown(
  page: Pick<LivingPageSnapshot, "title" | "slug" | "version" | "blocks">,
): string {
  const header = [
    `# ${page.title}`,
    "",
    `> \`${page.slug}\` · v${page.version} · ${page.blocks.length} block${page.blocks.length === 1 ? "" : "s"}`,
  ];
  if (page.blocks.length === 0) {
    return [...header, "", "_No verified blocks yet._", ""].join("\n");
  }
  return [...header, "", page.blocks.map((block) => block.markdown).join("\n\n"), ""].join("\n");
}

function observationExcludedByCutoff(
  observation: LivingPageObservation,
  cutoff: LivingPageCutoff,
): boolean {
  const recordedAt = finiteNumber(observation.recordedAt);
  const seq = finiteNumber(observation.seq);
  if (cutoff.recordedAt !== undefined && recordedAt !== undefined && recordedAt > cutoff.recordedAt) {
    return true;
  }
  if (cutoff.seq !== undefined && seq !== undefined && seq > cutoff.seq) return true;
  return false;
}

function maxObservationSeq(observations: readonly NormalizedObservation[]): number {
  let max = 0;
  for (const entry of observations) {
    if (entry.seq > max) max = entry.seq;
  }
  return max;
}

function maxObservationRecordedAt(observations: readonly NormalizedObservation[]): number {
  let max = 0;
  for (const entry of observations) {
    if (entry.recordedAt > max) max = entry.recordedAt;
  }
  return max;
}

function resolveChangedRevision(
  explicit: string | undefined,
  fallback: string,
  previousRevision: string | undefined,
  contentDigest: string,
): string {
  if (explicit === undefined) return fallback;
  if (previousRevision !== undefined && explicit === previousRevision) {
    return `${explicit}:${contentDigest.slice(0, 12)}`;
  }
  return explicit;
}

// ---------------------------------------------------------------------------
// 1. Stable block-ID delta refresh
// ---------------------------------------------------------------------------

/**
 * Render deterministic Markdown pages from verified beliefs/observations and
 * produce a delta refresh that preserves untouched blocks byte-for-byte.
 *
 * Zero model calls; pure function of the inputs. When `activeRefreshToken` is
 * present the trigger is treated as a duplicate in-flight refresh and no block
 * or page mutation is reported.
 */
export function refreshLivingPageDelta(
  input: RefreshLivingPageDeltaInput,
): RefreshLivingPageDeltaResult {
  const scopeId = cleanString(input.scopeId);
  if (scopeId === undefined) {
    throw new CortexError("living.scope_required", "refreshLivingPageDelta needs a scopeId");
  }
  const slug = cleanString(input.slug);
  if (slug === undefined || !SLUG_PATTERN.test(slug)) {
    throw new CortexError("living.slug_invalid", "refreshLivingPageDelta needs a lowercase slug", {
      slug: input.slug,
    });
  }
  const previous = input.previous ?? null;
  if (previous !== null) {
    if (previous.scopeId !== scopeId) {
      throw new CortexError("living.previous_scope_mismatch", "previous page belongs to another scope");
    }
    if (previous.slug !== slug) {
      throw new CortexError("living.previous_slug_mismatch", "previous page belongs to another slug");
    }
  }
  const title = cleanString(input.title) ?? previous?.title ?? titleFromKey(slug);
  const cutoff = normalizeCutoff(input.snapshotCutoff);
  const allowedStandings = normalizeStandings(input.allowedStandings);
  const expander = createSupportExpander(input.derivationEdges, input.engine, scopeId);

  const rejectedUnverifiedIds: string[] = [];
  const rejectedInactiveIds: string[] = [];
  const rejectedStandingIds: string[] = [];
  const rejectedEmptyIds: string[] = [];
  let excludedBeforeCutoff = 0;
  const byId = new Map<string, LivingPageObservation>();

  for (const observation of input.observations ?? []) {
    const id = cleanString(observation.id);
    if (id === undefined) {
      rejectedEmptyIds.push("");
      continue;
    }
    if (observationExcludedByCutoff(observation, cutoff)) {
      excludedBeforeCutoff += 1;
      continue;
    }
    if (observation.active === false) {
      rejectedInactiveIds.push(id);
      continue;
    }
    if (observation.verified === false) {
      rejectedUnverifiedIds.push(id);
      continue;
    }
    if (observation.standing !== undefined && !allowedStandings.has(observation.standing)) {
      rejectedStandingIds.push(id);
      continue;
    }
    const existing = byId.get(id);
    if (existing === undefined) {
      byId.set(id, observation);
      continue;
    }
    // Deterministic duplicate handling: latest recordedAt/seq wins, then
    // canonical bytes.
    const existingKey = [
      finiteNumber(existing.recordedAt) ?? 0,
      finiteNumber(existing.seq) ?? 0,
    ];
    const nextKey = [
      finiteNumber(observation.recordedAt) ?? 0,
      finiteNumber(observation.seq) ?? 0,
    ];
    if (
      nextKey[0]! > existingKey[0]! ||
      (nextKey[0]! === existingKey[0]! && nextKey[1]! > existingKey[1]!) ||
      (nextKey[0]! === existingKey[0]! &&
        nextKey[1]! === existingKey[1]! &&
        compareStrings(canonicalize(observation), canonicalize(existing)) < 0)
    ) {
      byId.set(id, observation);
    }
  }

  const normalizedInput: NormalizedObservation[] = [];
  for (const observation of [...byId.values()].sort((a, b) =>
    compareStrings(cleanString(a.id) ?? "", cleanString(b.id) ?? ""),
  )) {
    const normalized = normalizeObservation(observation, expander);
    if (normalized === undefined) {
      rejectedEmptyIds.push(cleanString(observation.id) ?? "");
      continue;
    }
    normalizedInput.push(normalized);
  }
  normalizedInput.sort(compareNormalizedObservations);

  // Group by normalized topic, then render blocks.
  const groups = new Map<string, NormalizedObservation[]>();
  for (const entry of normalizedInput) {
    const list = groups.get(entry.topic);
    if (list === undefined) groups.set(entry.topic, [entry]);
    else list.push(entry);
  }

  const previousBlocks = new Map<string, LivingPageBlock>();
  for (const block of previous?.blocks ?? []) previousBlocks.set(block.blockId, block);

  const maxRecordedAt = maxObservationRecordedAt(normalizedInput);
  const effectiveNow =
    finiteNumber(input.now) ??
    (maxRecordedAt > 0 ? maxRecordedAt : previous?.updatedAt ?? 0);

  const nextBlocks: LivingPageBlock[] = [];
  const addedBlockIds: string[] = [];
  const changedBlockIds: string[] = [];
  const preservedBlockIds: string[] = [];

  for (const [topic, observationsRaw] of [...groups.entries()].sort((a, b) =>
    compareStrings(a[0], b[0]),
  )) {
    const observations = [...observationsRaw].sort(compareNormalizedObservations);
    const topicHash = livingPageBlockTopicHash(topic);
    const blockId = `${LIVING_BLOCK_ID_PREFIX}${topicHash}`;
    const heading = pickBlockHeading(topic, observations);
    const supportIds = uniqueSorted(observations.flatMap((entry) => entry.supportIds));
    const quotes = uniqueQuotes(observations.flatMap((entry) => entry.quotes));
    const markdown = renderBlockMarkdown(blockId, heading, observations, supportIds, quotes);
    const markdownDigest = sha256Hex(markdown);
    const observationRevision = sha256Hex(
      canonicalize({
        schema: "cortex/living-block-revision@1",
        blockId,
        topic,
        heading,
        observations: observations.map((entry) => entry.fingerprint),
      }),
    );
    const explicitOrders = observations
      .map((entry) => finiteNumber(entry.observation.order))
      .filter((value): value is number => value !== undefined);
    const order = explicitOrders.length > 0 ? Math.min(...explicitOrders) : 0;
    const previousBlock = previousBlocks.get(blockId);
    const same =
      previousBlock !== undefined &&
      previousBlock.markdownDigest === markdownDigest &&
      previousBlock.observationRevision === observationRevision &&
      previousBlock.heading === heading &&
      previousBlock.topic === topic &&
      previousBlock.order === order;
    if (same && previousBlock !== undefined) {
      nextBlocks.push(previousBlock);
      preservedBlockIds.push(blockId);
      continue;
    }
    nextBlocks.push({
      blockId,
      topic,
      topicHash,
      heading,
      order,
      status: "active",
      markdown,
      markdownDigest,
      observationRevision,
      observationIds: observations.map((entry) => entry.id),
      supportIds,
      citations: quotes,
      version: previousBlock === undefined ? 1 : previousBlock.version + 1,
      updatedAt: effectiveNow,
      revision: `blk_${markdownDigest.slice(0, 16)}`,
    });
    if (previousBlock === undefined) addedBlockIds.push(blockId);
    else changedBlockIds.push(blockId);
  }

  nextBlocks.sort((a, b) => a.order - b.order || compareStrings(a.blockId, b.blockId));
  const nextBlockIds = new Set(nextBlocks.map((block) => block.blockId));
  const removedBlockIds = [...previousBlocks.keys()]
    .filter((blockId) => !nextBlockIds.has(blockId))
    .sort(compareStrings);

  const titleChanged = previous !== null && previous.title !== title;
  const blocksChanged =
    addedBlockIds.length > 0 || changedBlockIds.length > 0 || removedBlockIds.length > 0;
  const pageChanged = previous === null || titleChanged || blocksChanged;
  const blockDigestList = nextBlocks.map((block) => ({
    blockId: block.blockId,
    markdownDigest: block.markdownDigest,
  }));
  const snapshotDigest = sha256Hex(
    canonicalize({
      schema: "cortex/living-page-revision@1",
      scopeId,
      slug,
      title,
      cutoff,
      blocks: blockDigestList,
      sourceRevision: cleanString(input.sourceRevision) ?? null,
    }),
  );
  const observationDigest = sha256Hex(
    canonicalize({
      schema: "cortex/living-observations@1",
      scopeId,
      slug,
      observations: normalizedInput.map((entry) => entry.fingerprint),
      cutoff,
    }),
  );
  const watermarkRevision =
    cleanString(input.sourceRevision) ??
    cutoff.revision ??
    `wm_${observationDigest.slice(0, 24)}`;
  const seenWatermark: LivingPageWatermark = {
    seq: Math.max(previous?.seenWatermark.seq ?? 0, maxObservationSeq(normalizedInput)),
    recordedAt: Math.max(
      previous?.seenWatermark.recordedAt ?? 0,
      maxObservationRecordedAt(normalizedInput),
    ),
    revision: watermarkRevision,
  };
  const proposedRevision = pageChanged
    ? resolveChangedRevision(
        cleanString(input.sourceRevision),
        `rev_${snapshotDigest.slice(0, 24)}`,
        previous?.revision,
        snapshotDigest,
      )
    : previous?.revision ?? `rev_${snapshotDigest.slice(0, 24)}`;
  const proposedVersion = previous === null ? 1 : previous.version + (pageChanged ? 1 : 0);
  const proposedUpdatedAt = pageChanged ? effectiveNow : previous?.updatedAt ?? effectiveNow;
  const proposedMarkdown =
    previous !== null && !pageChanged && previous.title === title && previous.version === proposedVersion
      ? previous.markdown
      : renderLivingPageMarkdown({
          title,
          slug,
          version: proposedVersion,
          blocks: nextBlocks,
        });
  const proposedPage: LivingPageSnapshot = {
    schema: LIVING_PAGE_SCHEMA,
    scopeId,
    slug,
    title,
    version: proposedVersion,
    updatedAt: proposedUpdatedAt,
    revision: proposedRevision,
    pageDigest: sha256Hex(proposedMarkdown),
    blocks: nextBlocks,
    markdown: proposedMarkdown,
    seenWatermark,
    snapshotCutoff: cutoff,
  };

  const triggerToken =
    cleanString(input.triggerToken) ??
    livingPageRefreshToken({
      scopeId,
      slug,
      baseVersion: previous?.version ?? 0,
      snapshotCutoff: cutoff,
      revision: proposedRevision,
    });
  const activeRefreshToken = cleanString(input.activeRefreshToken);
  const metadataChanged =
    previous !== null &&
    (!sameWatermark(previous.seenWatermark, seenWatermark) ||
      !sameCutoff(previous.snapshotCutoff, cutoff));

  let page: LivingPageSnapshot;
  let singleFlight: LivingPageSingleFlightOutcome;
  let changed = false;
  let noOp = true;
  let skippedInFlight = false;
  let duplicateTrigger = false;
  let added = addedBlockIds;
  let changedBlocks = changedBlockIds;
  let removed = removedBlockIds;
  let preserved = preservedBlockIds;

  if (activeRefreshToken !== undefined) {
    skippedInFlight = true;
    duplicateTrigger = activeRefreshToken === triggerToken;
    page = previous ?? proposedPage;
    singleFlight = {
      acquired: false,
      triggerToken,
      activeToken: activeRefreshToken,
      reason: "in_flight",
    };
    added = [];
    changedBlocks = [];
    removed = [];
    preserved = page.blocks.map((block) => block.blockId);
  } else if (!pageChanged) {
    page =
      previous !== null && !metadataChanged
        ? previous
        : previous !== null
          ? { ...previous, seenWatermark, snapshotCutoff: cutoff }
          : proposedPage;
    singleFlight = { acquired: false, triggerToken, reason: "no_op" };
    preserved = page.blocks.map((block) => block.blockId);
    added = [];
    changedBlocks = [];
    removed = [];
  } else {
    page = proposedPage;
    changed = true;
    noOp = false;
    singleFlight = {
      acquired: true,
      triggerToken,
      refreshToken: triggerToken,
      reason: "acquired",
    };
  }

  const watermarkAdvanced =
    previous === null
      ? page.seenWatermark.seq > 0 || page.seenWatermark.recordedAt > 0
      : !sameWatermark(previous.seenWatermark, page.seenWatermark);

  return {
    schema: LIVING_PAGE_SCHEMA,
    page,
    markdown: page.markdown,
    changed,
    noOp,
    watermarkAdvanced,
    addedBlockIds: uniqueSorted(added),
    changedBlockIds: uniqueSorted(changedBlocks),
    removedBlockIds: uniqueSorted(removed),
    preservedBlockIds: uniqueSorted(preserved),
    seenWatermark: page.seenWatermark,
    snapshotCutoff: page.snapshotCutoff,
    revision: page.revision,
    version: page.version,
    empty: page.blocks.length === 0,
    excludedBeforeCutoff,
    rejectedUnverifiedIds: uniqueSorted(rejectedUnverifiedIds),
    rejectedInactiveIds: uniqueSorted(rejectedInactiveIds),
    rejectedStandingIds: uniqueSorted(rejectedStandingIds),
    rejectedEmptyIds: uniqueSorted(rejectedEmptyIds),
    singleFlight,
    duplicateTrigger,
    skippedInFlight,
    modelCalls: 0,
    wrote: false,
    llm: "none",
  };
}

// ---------------------------------------------------------------------------
// Engine observation reader (verified beliefs/observations only)
// ---------------------------------------------------------------------------

export interface CollectLivingPageObservationsOptions {
  asOfRecorded?: number;
  asOfSeq?: number;
  standings?: readonly Standing[];
  includeBeliefs?: boolean;
  includeEvidence?: boolean;
  defaultTopic?: string;
}

function quotesFromBelief(
  engine: CortexEngine,
  belief: { metadata?: Record<string, unknown> },
  why: WhyNode | undefined,
): LivingPageQuote[] {
  const structured = belief.metadata?.["pageQuotes"];
  if (Array.isArray(structured)) {
    const out: LivingPageQuote[] = [];
    for (const entry of structured) {
      if (entry === null || typeof entry !== "object") continue;
      const evidenceId = cleanString((entry as { evidenceId?: unknown }).evidenceId);
      const quote = cleanString((entry as { quote?: unknown }).quote);
      if (evidenceId !== undefined && quote !== undefined) out.push({ evidenceId, quote });
    }
    if (out.length > 0) return uniqueQuotes(out);
  }
  const legacy = belief.metadata?.["quotes"];
  if (!Array.isArray(legacy)) return [];
  const evidenceIds = collectWhyParentIds(why).filter((id) => {
    const parent = why?.derivedFrom.find((edge) => edge.parentId === id);
    return parent === undefined || parent.parentType === "evidence";
  });
  const out: LivingPageQuote[] = [];
  for (const raw of legacy) {
    const quote = cleanString(raw);
    if (quote === undefined) continue;
    for (const evidenceId of evidenceIds) {
      const evidence = engine.getEvidence(evidenceId);
      if (typeof evidence?.content === "string" && evidence.content.includes(quote)) {
        out.push({ evidenceId, quote });
        break;
      }
    }
  }
  return uniqueQuotes(out);
}

/**
 * Read verified live beliefs (and optionally active evidence) from a scope as
 * living-page observations. Model-free and read-only.
 */
export function collectLivingPageObservations(
  engine: CortexEngine,
  scopeId: string,
  options: CollectLivingPageObservationsOptions = {},
): LivingPageObservation[] {
  const scope = engine.getScope(scopeId);
  if (scope === undefined) {
    throw new CortexError("living.scope_not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  const standings = normalizeStandings(options.standings);
  const asOfRecorded = finiteNumber(options.asOfRecorded);
  const asOfSeq = finiteNumber(options.asOfSeq);
  const defaultTopic = cleanString(options.defaultTopic) ?? DEFAULT_LIVING_TOPIC;
  const observations: LivingPageObservation[] = [];

  if (options.includeBeliefs !== false) {
    for (const belief of engine.listBeliefs(scopeId)) {
      if (isExpiredAt(belief.expiredAt)) continue;
      if (!standings.has(belief.standing)) continue;
      if (asOfRecorded !== undefined && belief.recordedAt > asOfRecorded) continue;
      if (asOfSeq !== undefined && belief.seq > asOfSeq) continue;
      let why: WhyNode | undefined;
      try {
        why =
          typeof engine.explainBelief === "function"
            ? engine.explainBelief(scopeId, belief.id)
            : engine.graphInspect(scopeId, { beliefId: belief.id }).why;
      } catch {
        why = undefined;
      }
      const supportIds = collectWhyParentIds(why).filter((id) => id !== belief.id);
      const metadataTopic =
        cleanString(belief.metadata?.["livingTopic"]) ??
        cleanString(belief.metadata?.["pageTopic"]) ??
        cleanString(belief.metadata?.["sectionKey"]) ??
        cleanString(belief.metadata?.["topic"]);
      const topic =
        metadataTopic ??
        cleanString(belief.claimKey.split(/[#.:/]/u)[0]) ??
        defaultTopic;
      observations.push({
        id: belief.id,
        topic,
        ...(cleanString(belief.metadata?.["heading"]) !== undefined
          ? { heading: cleanString(belief.metadata?.["heading"]) as string }
          : cleanString(belief.metadata?.["pageHeading"]) !== undefined
            ? { heading: cleanString(belief.metadata?.["pageHeading"]) as string }
            : {}),
        content: belief.content,
        kind: belief.kind,
        claimKey: belief.claimKey,
        derivedFromIds: supportIds,
        quotes: quotesFromBelief(engine, belief, why),
        standing: belief.standing,
        verified: true,
        active: true,
        recordedAt: belief.recordedAt,
        seq: belief.seq,
      });
    }
  }

  if (options.includeEvidence === true) {
    for (const evidence of engine.listEvidence(scopeId, false, true)) {
      if (evidence.content === null || !isEvidenceRecordAlive(evidence.status, evidence.expiredAt)) continue;
      if (asOfRecorded !== undefined && evidence.recordedAt > asOfRecorded) continue;
      if (asOfSeq !== undefined && evidence.seq > asOfSeq) continue;
      observations.push({
        id: evidence.id,
        topic: defaultTopic,
        content: evidence.content,
        kind: "observation",
        quotes: [],
        verified: true,
        active: true,
        recordedAt: evidence.recordedAt,
        seq: evidence.seq,
        ...(evidence.sourceUri !== undefined ? { sourceUri: evidence.sourceUri } : {}),
      });
    }
  }

  return observations.sort(
    (a, b) =>
      compareStrings(normalizeLivingTopic(a.topic ?? defaultTopic), normalizeLivingTopic(b.topic ?? defaultTopic)) ||
      compareStrings(a.id, b.id),
  );
}

// ---------------------------------------------------------------------------
// Invalidations and safe reads
// ---------------------------------------------------------------------------

interface NormalizedInvalidation {
  id: string;
  kind: string;
  revision: string;
  reason?: string;
  at?: number;
}

function normalizeInvalidations(
  invalidations: readonly LivingPageInvalidation[] | undefined,
  invalidatedIds: readonly string[] | undefined,
  fallbackRevision: string,
): NormalizedInvalidation[] {
  const out = new Map<string, NormalizedInvalidation>();
  const add = (entry: NormalizedInvalidation): void => {
    const key = `${entry.id}\u0000${entry.kind}\u0000${entry.revision}`;
    if (!out.has(key)) out.set(key, entry);
  };
  for (const invalidation of invalidations ?? []) {
    const id = cleanString(invalidation?.id);
    if (id === undefined) continue;
    const kind = cleanString(invalidation.kind) ?? "withdrawn";
    const revision =
      cleanString(invalidation.revision) ??
      cleanString(invalidation.invalidatedRevision) ??
      fallbackRevision;
    add({
      id,
      kind,
      revision,
      ...(cleanString(invalidation.reason) !== undefined
        ? { reason: cleanString(invalidation.reason) as string }
        : {}),
      ...(finiteNumber(invalidation.at) !== undefined ? { at: finiteNumber(invalidation.at) } : {}),
    });
  }
  for (const rawId of invalidatedIds ?? []) {
    const id = cleanString(rawId);
    if (id === undefined) continue;
    add({ id, kind: "withdrawn", revision: fallbackRevision });
  }
  return [...out.values()].sort(
    (a, b) =>
      compareStrings(a.id, b.id) ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.revision, b.revision),
  );
}

function engineTombstoneFor(
  engine: CortexEngine,
  scopeId: string | undefined,
  id: string,
): { id: string; reason?: string } | undefined {
  if (scopeId === undefined) return undefined;
  const gateway = (
    engine as unknown as {
      writeGateway?: {
        tombstoneForTarget?: (
          scope: string,
          target: string,
        ) => { id?: unknown; reason?: unknown } | undefined;
      };
    }
  ).writeGateway;
  if (gateway === undefined || typeof gateway.tombstoneForTarget !== "function") return undefined;
  try {
    const record = gateway.tombstoneForTarget(scopeId, id);
    if (record === undefined || typeof record.id !== "string") return undefined;
    return {
      id: record.id,
      ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    };
  } catch {
    return undefined;
  }
}

function engineInvalidationsForIds(
  engine: CortexEngine,
  scopeId: string | undefined,
  supportIds: readonly string[],
  fallbackRevision: string,
): NormalizedInvalidation[] {
  const out: NormalizedInvalidation[] = [];
  for (const id of supportIds) {
    const evidence = engine.getEvidence(id);
    if (evidence !== undefined && (scopeId === undefined || evidence.scopeId === scopeId)) {
      if (!isEvidenceRecordAlive(evidence.status, evidence.expiredAt)) {
        const tombstone = engineTombstoneFor(engine, scopeId, id);
        const kind = tombstone !== undefined || evidence.content === null ? "tombstoned" : "withdrawn";
        const revision =
          tombstone !== undefined
            ? `tombstone:${tombstone.id}`
            : `evidence:${evidence.status}:${evidence.contentHash.slice(0, 12)}`;
        out.push({
          id,
          kind,
          revision,
          ...(tombstone?.reason !== undefined
            ? { reason: tombstone.reason }
            : { reason: `evidence ${evidence.status}` }),
        });
      }
    }
    const belief = engine.getBelief(id);
    if (belief !== undefined && (scopeId === undefined || belief.scopeId === scopeId)) {
      if (!isBeliefRecordLive(belief.standing, belief.expiredAt)) {
        const superseded = belief.standing === "superseded" || belief.supersededBy !== undefined;
        const kind = superseded ? "superseded" : "withdrawn";
        const revision = superseded
          ? `belief:superseded:${belief.supersededBy ?? belief.id}`
          : `belief:${belief.standing}:${belief.contentHash.slice(0, 12)}`;
        out.push({ id, kind, revision, reason: `belief ${belief.standing}` });
      }
    }
  }
  return out.sort(
    (a, b) =>
      compareStrings(a.id, b.id) ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.revision, b.revision),
  );
}

function matchingInvalidations(
  supportIds: readonly string[],
  invalidations: readonly NormalizedInvalidation[],
): NormalizedInvalidation[] {
  const support = new Set(supportIds);
  return invalidations
    .filter((invalidation) => support.has(invalidation.id))
    .sort(
      (a, b) =>
        compareStrings(a.id, b.id) ||
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.revision, b.revision),
    );
}

function mergeInvalidationSets(
  explicit: readonly NormalizedInvalidation[],
  engineDetected: readonly NormalizedInvalidation[],
): NormalizedInvalidation[] {
  const map = new Map<string, NormalizedInvalidation>();
  for (const entry of [...explicit, ...engineDetected]) {
    const key = `${entry.id}\u0000${entry.kind}\u0000${entry.revision}`;
    if (!map.has(key)) map.set(key, entry);
  }
  return [...map.values()].sort(
    (a, b) =>
      compareStrings(a.id, b.id) ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.revision, b.revision),
  );
}

function primaryRevision(
  matched: readonly NormalizedInvalidation[],
  fallback: string,
): string {
  const withRevision = matched.find((entry) => entry.revision.length > 0);
  return withRevision?.revision ?? fallback;
}

function renderWithheldBlockMarkdown(input: {
  blockId: string;
  heading: string;
  invalidatedRevision: string;
  invalidatedRevisions: readonly string[];
  affectedIds: readonly string[];
  invalidationKinds: readonly string[];
  repairPaused: boolean;
}): string {
  const lines: string[] = [
    `<!-- ${input.blockId} ${WITHHELD_PENDING_REPAIR} -->`,
    `## Withheld pending repair: ${input.heading}`,
    "",
    `> **${WITHHELD_PENDING_REPAIR}** — \`${input.blockId}\` is withheld because its supporting evidence or belief was invalidated at revision \`${input.invalidatedRevision}\`.`,
  ];
  if (input.invalidatedRevisions.length > 1) {
    lines.push(
      `> Invalidated revisions: ${input.invalidatedRevisions.map((rev) => `\`${rev}\``).join(", ")}.`,
    );
  }
  lines.push(
    `> Affected support: ${input.affectedIds.map((id) => `\`${id}\``).join(", ")} (${input.invalidationKinds.join(", ")}).`,
    `> Background repair is ${input.repairPaused ? "paused" : "pending"}; independently supported blocks remain served.`,
  );
  return lines.join("\n");
}

export interface WithheldPendingRepairNotice {
  type: typeof WITHHELD_PENDING_REPAIR;
  reason: typeof WITHHELD_PENDING_REPAIR;
  blockId: string;
  heading: string;
  topic: string;
  invalidatedRevision: string;
  invalidatedRevisions: string[];
  affectedIds: string[];
  invalidationKinds: string[];
  repairPaused: boolean;
  sourceContentDigest: string;
  message: string;
  markdown: string;
}

export interface WithheldLivingPageBlock {
  blockId: string;
  topic: string;
  topicHash: string;
  heading: string;
  order: number;
  kind: typeof WITHHELD_PENDING_REPAIR;
  status: typeof WITHHELD_PENDING_REPAIR;
  reason: typeof WITHHELD_PENDING_REPAIR;
  invalidatedRevision: string;
  invalidatedRevisions: string[];
  affectedIds: string[];
  invalidationKinds: string[];
  repairPaused: boolean;
  markdown: string;
  notice: WithheldPendingRepairNotice;
}

export type SafeLivingPageBlock = LivingPageBlock | WithheldLivingPageBlock;

export interface ProceduralStep {
  stepId: string;
  order: number;
  command?: string;
  decision?: string;
  description?: string;
  occurrences: number;
  runIds: string[];
  supportIds: string[];
  quotes: LivingPageQuote[];
}

export interface ProceduralDerivation {
  runIds: string[];
  stepIds: string[];
  supportIds: string[];
}

export interface ProceduralCard {
  schema: typeof LIVING_PROCEDURE_SCHEMA;
  procedureId: string;
  scopeId: string;
  procedureKey: string;
  slug: string;
  title: string;
  description: string;
  version: number;
  updatedAt: number;
  revision: string;
  status: "active";
  steps: ProceduralStep[];
  commands: string[];
  decisions: string[];
  witnessRunIds: string[];
  supportIds: string[];
  derivation: ProceduralDerivation;
  markdown: string;
  markdownDigest: string;
  contentDigest: string;
  seenWatermark: LivingPageWatermark;
}

export interface WithheldProcedureNotice {
  type: typeof WITHHELD_PENDING_REPAIR;
  reason: typeof WITHHELD_PENDING_REPAIR;
  procedureId: string;
  procedureKey: string;
  title: string;
  version: number;
  invalidatedRevision: string;
  invalidatedRevisions: string[];
  affectedIds: string[];
  invalidationKinds: string[];
  repairPaused: boolean;
  message: string;
  markdown: string;
}

export interface ReadProceduralCardSafeInput {
  card: ProceduralCard;
  invalidatedIds?: readonly string[];
  invalidations?: readonly LivingPageInvalidation[];
  invalidatedRevision?: string;
  repairPaused?: boolean;
  engine?: CortexEngine;
}

export interface ProceduralCardSafeRead {
  schema: typeof LIVING_PROCEDURE_SAFE_SCHEMA;
  procedureId: string;
  procedureKey: string;
  scopeId: string;
  title: string;
  version: number;
  status: "active" | typeof WITHHELD_PENDING_REPAIR;
  withdrawn: boolean;
  card: ProceduralCard | null;
  markdown: string;
  notice?: WithheldProcedureNotice;
  affectedIds: string[];
  repairPaused: boolean;
  modelCalls: 0;
  wrote: false;
  readPath: "zero_llm";
}

function renderWithheldProcedureMarkdown(input: {
  procedureId: string;
  procedureKey: string;
  title: string;
  version: number;
  invalidatedRevision: string;
  invalidatedRevisions: readonly string[];
  affectedIds: readonly string[];
  invalidationKinds: readonly string[];
  repairPaused: boolean;
}): string {
  const lines: string[] = [
    `<!-- ${input.procedureId} ${WITHHELD_PENDING_REPAIR} -->`,
    `# Withheld pending repair: ${input.title}`,
    "",
    `> **${WITHHELD_PENDING_REPAIR}** — procedure \`${input.procedureKey}\` v${input.version} is withheld because its derivation support was invalidated at revision \`${input.invalidatedRevision}\`.`,
  ];
  if (input.invalidatedRevisions.length > 1) {
    lines.push(
      `> Invalidated revisions: ${input.invalidatedRevisions.map((rev) => `\`${rev}\``).join(", ")}.`,
    );
  }
  lines.push(
    `> Affected support: ${input.affectedIds.map((id) => `\`${id}\``).join(", ")} (${input.invalidationKinds.join(", ")}).`,
    `> Background repair is ${input.repairPaused ? "paused" : "pending"}; independently supported procedures remain served.`,
  );
  return lines.join("\n");
}

/**
 * Correction-safe read of one procedural card. Any invalidated ancestor in the
 * card's full derivation closure withdraws the whole card with a typed
 * `withheld_pending_repair` notice; an active card is served byte-identically.
 */
export function readProceduralCardSafe(
  input: ReadProceduralCardSafeInput,
): ProceduralCardSafeRead {
  const card = input.card;
  if (card === undefined || card.schema !== LIVING_PROCEDURE_SCHEMA) {
    throw new CortexError("living.procedure_invalid", "readProceduralCardSafe needs a procedural card");
  }
  const repairPaused = input.repairPaused === true;
  const fallbackRevision = cleanString(input.invalidatedRevision) ?? card.revision;
  const explicit = normalizeInvalidations(
    input.invalidations,
    input.invalidatedIds,
    fallbackRevision,
  );
  const engineDetected =
    input.engine !== undefined
      ? engineInvalidationsForIds(input.engine, card.scopeId, card.supportIds, fallbackRevision)
      : [];
  const invalidations = mergeInvalidationSets(explicit, engineDetected);
  const matched = matchingInvalidations(card.supportIds, invalidations);
  if (matched.length === 0) {
    return {
      schema: LIVING_PROCEDURE_SAFE_SCHEMA,
      procedureId: card.procedureId,
      procedureKey: card.procedureKey,
      scopeId: card.scopeId,
      title: card.title,
      version: card.version,
      status: "active",
      withdrawn: false,
      card,
      markdown: card.markdown,
      affectedIds: [],
      repairPaused,
      modelCalls: 0,
      wrote: false,
      readPath: "zero_llm",
    };
  }
  const affectedIds = uniqueSorted(matched.map((entry) => entry.id));
  const invalidatedRevisions = uniqueSorted(matched.map((entry) => entry.revision));
  const invalidationKinds = uniqueSorted(matched.map((entry) => entry.kind));
  const invalidatedRevision = primaryRevision(matched, fallbackRevision);
  const markdown = renderWithheldProcedureMarkdown({
    procedureId: card.procedureId,
    procedureKey: card.procedureKey,
    title: card.title,
    version: card.version,
    invalidatedRevision,
    invalidatedRevisions,
    affectedIds,
    invalidationKinds,
    repairPaused,
  });
  const notice: WithheldProcedureNotice = {
    type: WITHHELD_PENDING_REPAIR,
    reason: WITHHELD_PENDING_REPAIR,
    procedureId: card.procedureId,
    procedureKey: card.procedureKey,
    title: card.title,
    version: card.version,
    invalidatedRevision,
    invalidatedRevisions,
    affectedIds,
    invalidationKinds,
    repairPaused,
    message: `Procedure ${card.procedureKey} v${card.version} withheld_pending_repair: support ${affectedIds.join(", ")} invalidated at revision ${invalidatedRevision}.`,
    markdown,
  };
  return {
    schema: LIVING_PROCEDURE_SAFE_SCHEMA,
    procedureId: card.procedureId,
    procedureKey: card.procedureKey,
    scopeId: card.scopeId,
    title: card.title,
    version: card.version,
    status: WITHHELD_PENDING_REPAIR,
    withdrawn: true,
    card: null,
    markdown,
    notice,
    affectedIds,
    repairPaused,
    modelCalls: 0,
    wrote: false,
    readPath: "zero_llm",
  };
}

export interface ReadLivingPageSafeInput {
  page: LivingPageSnapshot;
  invalidatedIds?: readonly string[];
  invalidations?: readonly LivingPageInvalidation[];
  invalidatedRevision?: string;
  repairPaused?: boolean;
  engine?: CortexEngine;
  procedures?: readonly ProceduralCard[];
}

export interface SafeLivingPageRead {
  schema: typeof LIVING_PAGE_SAFE_SCHEMA;
  scopeId: string;
  slug: string;
  title: string;
  version: number;
  updatedAt: number;
  revision: string;
  seenWatermark: LivingPageWatermark;
  snapshotCutoff: LivingPageCutoff;
  status: "fresh" | "partial" | "withheld" | "empty";
  blocks: SafeLivingPageBlock[];
  markdown: string;
  freshBlockIds: string[];
  withheldBlockIds: string[];
  independentlyServedBlockIds: string[];
  withheldNotices: WithheldPendingRepairNotice[];
  pendingRepairBlockIds: string[];
  procedures: ProceduralCardSafeRead[];
  withheldProcedures: WithheldProcedureNotice[];
  repairPaused: boolean;
  modelCalls: 0;
  workerCalls: 0;
  wrote: false;
  readPath: "zero_llm";
}

/**
 * Zero-model, zero-worker read path with immediate correction-aware
 * withholding. Invalidated blocks are replaced by a typed
 * `withheld_pending_repair` notice referencing the invalidated revision;
 * independent blocks stay served byte-for-byte.
 */
export function readLivingPageSafe(input: ReadLivingPageSafeInput): SafeLivingPageRead {
  const page = input.page;
  if (page === undefined || page.schema !== LIVING_PAGE_SCHEMA) {
    throw new CortexError("living.page_invalid", "readLivingPageSafe needs a living page snapshot");
  }
  const repairPaused = input.repairPaused === true;
  const fallbackRevision = cleanString(input.invalidatedRevision) ?? page.revision;
  const storedInvalidatedSupportIds = (block: unknown): string[] => {
    if (block === null || typeof block !== "object") return [];
    const raw = (block as { invalidatedSupportIds?: unknown }).invalidatedSupportIds;
    return Array.isArray(raw)
      ? raw.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
  };
  const supportIds = uniqueSorted(
    page.blocks.flatMap((block) => [...block.supportIds, ...storedInvalidatedSupportIds(block)]),
  );
  const explicit = normalizeInvalidations(
    input.invalidations,
    input.invalidatedIds,
    fallbackRevision,
  );
  const engineDetected =
    input.engine !== undefined
      ? engineInvalidationsForIds(input.engine, page.scopeId, supportIds, fallbackRevision)
      : [];
  const invalidations = mergeInvalidationSets(explicit, engineDetected);

  const blocks: SafeLivingPageBlock[] = [];
  const freshBlockIds: string[] = [];
  const withheldBlockIds: string[] = [];
  const withheldNotices: WithheldPendingRepairNotice[] = [];

  for (const block of page.blocks) {
    const matched = matchingInvalidations(
      [...block.supportIds, ...storedInvalidatedSupportIds(block)],
      invalidations,
    );
    if (matched.length === 0) {
      blocks.push(block);
      freshBlockIds.push(block.blockId);
      continue;
    }
    const affectedIds = uniqueSorted(matched.map((entry) => entry.id));
    const invalidatedRevisions = uniqueSorted(matched.map((entry) => entry.revision));
    const invalidationKinds = uniqueSorted(matched.map((entry) => entry.kind));
    const invalidatedRevision = primaryRevision(matched, fallbackRevision);
    const markdown = renderWithheldBlockMarkdown({
      blockId: block.blockId,
      heading: block.heading,
      invalidatedRevision,
      invalidatedRevisions,
      affectedIds,
      invalidationKinds,
      repairPaused,
    });
    const notice: WithheldPendingRepairNotice = {
      type: WITHHELD_PENDING_REPAIR,
      reason: WITHHELD_PENDING_REPAIR,
      blockId: block.blockId,
      heading: block.heading,
      topic: block.topic,
      invalidatedRevision,
      invalidatedRevisions,
      affectedIds,
      invalidationKinds,
      repairPaused,
      sourceContentDigest: block.markdownDigest,
      message: `Block ${block.blockId} (${block.heading}) withheld_pending_repair: support ${affectedIds.join(", ")} invalidated at revision ${invalidatedRevision}.`,
      markdown,
    };
    const withheld: WithheldLivingPageBlock = {
      blockId: block.blockId,
      topic: block.topic,
      topicHash: block.topicHash,
      heading: block.heading,
      order: block.order,
      kind: WITHHELD_PENDING_REPAIR,
      status: WITHHELD_PENDING_REPAIR,
      reason: WITHHELD_PENDING_REPAIR,
      invalidatedRevision,
      invalidatedRevisions,
      affectedIds,
      invalidationKinds,
      repairPaused,
      markdown,
      notice,
    };
    blocks.push(withheld);
    withheldBlockIds.push(block.blockId);
    withheldNotices.push(notice);
  }

  const procedures: ProceduralCardSafeRead[] = [];
  const withheldProcedures: WithheldProcedureNotice[] = [];
  for (const card of input.procedures ?? []) {
    const safe = readProceduralCardSafe({
      card,
      ...(input.invalidations !== undefined ? { invalidations: input.invalidations } : {}),
      ...(input.invalidatedIds !== undefined ? { invalidatedIds: input.invalidatedIds } : {}),
      invalidatedRevision: fallbackRevision,
      repairPaused,
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
    });
    procedures.push(safe);
    if (safe.notice !== undefined) withheldProcedures.push(safe.notice);
  }

  let status: SafeLivingPageRead["status"];
  if (page.blocks.length === 0) status = "empty";
  else if (withheldBlockIds.length === 0) status = "fresh";
  else if (freshBlockIds.length === 0) status = "withheld";
  else status = "partial";

  let markdown = page.markdown;
  if (withheldBlockIds.length > 0) {
    const header = [
      `# ${page.title}`,
      "",
      `> \`${page.slug}\` · v${page.version} · ${freshBlockIds.length} served · ${withheldBlockIds.length} ${WITHHELD_PENDING_REPAIR}`,
    ];
    const body = blocks.map((block) => block.markdown).join("\n\n");
    markdown = [...header, "", body, ""].join("\n");
  }

  return {
    schema: LIVING_PAGE_SAFE_SCHEMA,
    scopeId: page.scopeId,
    slug: page.slug,
    title: page.title,
    version: page.version,
    updatedAt: page.updatedAt,
    revision: page.revision,
    seenWatermark: page.seenWatermark,
    snapshotCutoff: page.snapshotCutoff,
    status,
    blocks,
    markdown,
    freshBlockIds: uniqueSorted(freshBlockIds),
    withheldBlockIds: uniqueSorted(withheldBlockIds),
    independentlyServedBlockIds: uniqueSorted(freshBlockIds),
    withheldNotices,
    pendingRepairBlockIds: uniqueSorted(withheldBlockIds),
    procedures,
    withheldProcedures,
    repairPaused,
    modelCalls: 0,
    workerCalls: 0,
    wrote: false,
    readPath: "zero_llm",
  };
}

// ---------------------------------------------------------------------------
// 2. Deterministic procedural skill extraction
// ---------------------------------------------------------------------------

export interface ProcedureWorkflowStep {
  id?: string;
  order?: number;
  command?: string;
  decision?: string;
  description?: string;
  outcome?: "success" | "failure" | "unknown";
  verified?: boolean;
  active?: boolean;
  standing?: Standing;
  derivedFromIds?: readonly string[];
  supportIds?: readonly string[];
  quotes?: readonly LivingPageQuote[];
  recordedAt?: number;
  seq?: number;
}

export interface ProcedureWorkflowRun {
  runId?: string;
  workflowKey: string;
  title?: string;
  outcome: "success" | "failure";
  verified?: boolean;
  active?: boolean;
  standing?: Standing;
  steps: readonly ProcedureWorkflowStep[];
  derivedFromIds?: readonly string[];
  supportIds?: readonly string[];
  quotes?: readonly LivingPageQuote[];
  recordedAt?: number;
  seq?: number;
  revision?: string;
}

export interface CompileDeterministicProcedureInput {
  scopeId: string;
  workflowKey?: string;
  title?: string;
  description?: string;
  workflows: readonly ProcedureWorkflowRun[];
  minRepeatedRuns?: number;
  minStepOccurrences?: number;
  requireStepCitations?: boolean;
  previous?: ProceduralCard | null;
  now?: number;
  sourceRevision?: string;
  snapshotCutoff?: LivingPageCutoffInput;
  allowedStandings?: readonly Standing[];
  derivationEdges?: readonly LivingPageDerivationEdge[];
  invalidatedIds?: readonly string[];
  invalidations?: readonly LivingPageInvalidation[];
  invalidatedRevision?: string;
  repairPaused?: boolean;
  /** Optional read-only engine used to expand full derivation support. */
  engine?: CortexEngine;
}

export type ProcedureRejectionReason =
  | "failure_outcome"
  | "unverified"
  | "inactive"
  | "disallowed_standing"
  | "wrong_workflow_key"
  | "withdrawn_parent_evidence"
  | "no_cited_steps";

export interface RejectedProcedureWorkflow {
  runId: string;
  reason: ProcedureRejectionReason;
  affectedIds: string[];
}

export type ProcedureCompileFailureReason =
  | "insufficient_verified_successes"
  | "no_repeated_cited_steps";

export interface CompileDeterministicProcedureResult {
  schema: typeof LIVING_PROCEDURE_SCHEMA;
  compiled: boolean;
  reason?: ProcedureCompileFailureReason;
  card: ProceduralCard | null;
  procedureKey: string;
  version: number;
  changed: boolean;
  noOp: boolean;
  witnessRunIds: string[];
  rejectedWorkflows: RejectedProcedureWorkflow[];
  withdrawnSupportIds: string[];
  supportIds: string[];
  seenWatermark: LivingPageWatermark;
  snapshotCutoff: LivingPageCutoff;
  revision: string;
  modelCalls: 0;
  wrote: false;
  llm: "none";
}

interface NormalizedProcedureStep {
  signature: string;
  command?: string;
  decision?: string;
  description?: string;
  orderHint: number;
  position: number;
  supportIds: string[];
  quotes: LivingPageQuote[];
}

interface NormalizedProcedureRun {
  runId: string;
  supportIds: string[];
  steps: NormalizedProcedureStep[];
  recordedAt: number;
  seq: number;
}

function cleanStepCopy(
  step: ProcedureWorkflowStep,
  expander: SupportExpander,
): Omit<NormalizedProcedureStep, "position"> | undefined {
  if (step.verified === false || step.active === false) return undefined;
  if (step.outcome === "failure") return undefined;
  const command = cleanString(step.command);
  const decision = cleanString(step.decision);
  const description = cleanString(step.description);
  if (command === undefined && decision === undefined && description === undefined) {
    return undefined;
  }
  const quotes = uniqueQuotes(
    (step.quotes ?? []).map((quote) => ({
      evidenceId: quote.evidenceId,
      quote: quote.quote,
    })),
  );
  const seedIds = uniqueSorted([
    cleanString(step.id) ?? "",
    ...(step.derivedFromIds ?? []),
    ...(step.supportIds ?? []),
    ...quotes.map((quote) => quote.evidenceId),
  ]);
  const signature = canonicalize({
    command: command ?? null,
    decision: decision ?? null,
    description: description ?? null,
  });
  return {
    signature,
    ...(command !== undefined ? { command } : {}),
    ...(decision !== undefined ? { decision } : {}),
    ...(description !== undefined ? { description } : {}),
    orderHint: finiteNumber(step.order) ?? 0,
    supportIds: expander.expand(seedIds),
    quotes,
  };
}

function renderProcedureMarkdown(input: {
  procedureId: string;
  procedureKey: string;
  title: string;
  description: string;
  version: number;
  revision: string;
  steps: readonly ProceduralStep[];
  commands: readonly string[];
  decisions: readonly string[];
  witnessRunIds: readonly string[];
  supportIds: readonly string[];
}): string {
  const lines: string[] = [
    `<!-- ${input.procedureId} -->`,
    `# ${input.title}`,
    "",
    `> \`${input.procedureKey}\` · v${input.version} · ${input.witnessRunIds.length} verified workflow run${input.witnessRunIds.length === 1 ? "" : "s"} · revision \`${input.revision}\``,
    "",
    input.description,
    "",
    "## Steps",
    "",
  ];
  for (const step of input.steps) {
    const label =
      step.command !== undefined
        ? `\`${step.command}\``
        : step.decision !== undefined
          ? `**decision:** ${step.decision}`
          : step.description ?? "";
    const suffix =
      step.command !== undefined && step.decision !== undefined
        ? ` — **decision:** ${step.decision}`
        : "";
    const detail =
      step.description !== undefined && step.command !== undefined
        ? ` — ${step.description}`
        : step.command === undefined && step.decision !== undefined && step.description !== undefined
          ? ` — ${step.description}`
          : "";
    lines.push(`${step.order}. ${label}${suffix}${detail}`);
    lines.push(`   - occurrences: ${step.occurrences} · runs: ${step.runIds.join(", ")}`);
    lines.push(`   - support: ${step.supportIds.length > 0 ? step.supportIds.join(", ") : "none"}`);
    for (const quote of step.quotes) {
      lines.push(`   - quote: ${JSON.stringify(quote.quote)} — \`[${quote.evidenceId}]\``);
    }
  }
  if (input.commands.length > 0) {
    lines.push("", "## Commands", "");
    for (const command of input.commands) lines.push(`- \`${command}\``);
  }
  if (input.decisions.length > 0) {
    lines.push("", "## Decisions", "");
    for (const decision of input.decisions) lines.push(`- ${decision}`);
  }
  lines.push("", "## Witness Runs", "");
  for (const runId of input.witnessRunIds) lines.push(`- \`${runId}\``);
  lines.push("", "## Derivation Support", "");
  for (const supportId of input.supportIds) lines.push(`- \`${supportId}\``);
  lines.push("");
  return lines.join("\n");
}

/**
 * Compile repeated verified successful workflows into an inspectable, versioned
 * procedural card with cited commands/decisions and full derivation support.
 *
 * Workflows with a withdrawn ancestor are rejected; a card inherits withdrawal
 * of every support id in its transitive closure (see
 * {@link readProceduralCardSafe}). Zero model calls; pure function.
 */
export function compileDeterministicProcedure(
  input: CompileDeterministicProcedureInput,
): CompileDeterministicProcedureResult {
  const scopeId = cleanString(input.scopeId);
  if (scopeId === undefined) {
    throw new CortexError("living.scope_required", "compileDeterministicProcedure needs a scopeId");
  }
  const runs = input.workflows ?? [];
  const requestedKey = cleanString(input.workflowKey);
  const runKeys = uniqueSorted(
    runs.map((run) => normalizeLivingTopic(cleanString(run.workflowKey) ?? "")),
  );
  const procedureKey =
    requestedKey ?? (runKeys.length === 1 ? (runKeys[0] as string) : undefined);
  if (procedureKey === undefined) {
    throw new CortexError(
      "living.procedure_key_ambiguous",
      "compileDeterministicProcedure needs workflowKey when runs span multiple or zero keys",
    );
  }
  const normalizedKey = normalizeLivingTopic(procedureKey);
  const previous = input.previous ?? null;
  if (previous !== null && previous.scopeId !== scopeId) {
    throw new CortexError(
      "living.previous_scope_mismatch",
      "previous procedural card belongs to another scope",
    );
  }
  const cutoff = normalizeCutoff(input.snapshotCutoff);
  const allowedStandings = normalizeStandings(input.allowedStandings);
  const minRepeatedRuns = Math.max(
    1,
    Math.trunc(finiteNumber(input.minRepeatedRuns) ?? DEFAULT_MIN_REPEATED_WORKFLOWS),
  );
  const expander = createSupportExpander(input.derivationEdges, input.engine, scopeId);
  const fallbackRevision =
    cleanString(input.invalidatedRevision) ??
    cleanString(input.sourceRevision) ??
    previous?.revision ??
    "invalidated";
  const explicitInvalidations = normalizeInvalidations(
    input.invalidations,
    input.invalidatedIds,
    fallbackRevision,
  );
  const rejectRun = (
    runId: string,
    reason: ProcedureRejectionReason,
    affectedIds: readonly string[] = [],
  ): RejectedProcedureWorkflow => ({
    runId,
    reason,
    affectedIds: uniqueSorted(affectedIds),
  });

  const rejectedWorkflows: RejectedProcedureWorkflow[] = [];
  const withdrawnSupportIds = new Set<string>();
  const eligibleRuns: NormalizedProcedureRun[] = [];
  const requireCitations = input.requireStepCitations !== false;

  const sortedRuns = [...runs].sort((a, b) => {
    const aId = cleanString(a.runId) ?? canonicalize(a);
    const bId = cleanString(b.runId) ?? canonicalize(b);
    return compareStrings(aId, bId);
  });

  for (const run of sortedRuns) {
    const generatedRunId = `run:${sha256Hex(canonicalize(run)).slice(0, 16)}`;
    const runId = cleanString(run.runId) ?? generatedRunId;
    const runKey = normalizeLivingTopic(cleanString(run.workflowKey) ?? "");
    if (runKey !== normalizedKey) {
      rejectedWorkflows.push(rejectRun(runId, "wrong_workflow_key"));
      continue;
    }
    if (run.outcome !== "success") {
      rejectedWorkflows.push(rejectRun(runId, "failure_outcome"));
      continue;
    }
    if (run.active === false) {
      rejectedWorkflows.push(rejectRun(runId, "inactive"));
      continue;
    }
    if (run.verified === false) {
      rejectedWorkflows.push(rejectRun(runId, "unverified"));
      continue;
    }
    if (run.standing !== undefined && !allowedStandings.has(run.standing)) {
      rejectedWorkflows.push(rejectRun(runId, "disallowed_standing"));
      continue;
    }
    const runQuotes = uniqueQuotes(
      (run.quotes ?? []).map((quote) => ({
        evidenceId: quote.evidenceId,
        quote: quote.quote,
      })),
    );
    const runSeedIds = uniqueSorted([
      runId,
      ...(run.derivedFromIds ?? []),
      ...(run.supportIds ?? []),
      ...runQuotes.map((quote) => quote.evidenceId),
    ]);
    const rawSteps: NormalizedProcedureStep[] = [];
    for (const step of run.steps ?? []) {
      const cleaned = cleanStepCopy(step, expander);
      if (cleaned === undefined) continue;
      if (requireCitations && cleaned.supportIds.length === 0) continue;
      rawSteps.push({ ...cleaned, position: rawSteps.length });
    }
    if (rawSteps.length === 0) {
      rejectedWorkflows.push(rejectRun(runId, "no_cited_steps"));
      continue;
    }
    rawSteps.sort(
      (a, b) =>
        a.orderHint - b.orderHint ||
        compareStrings(a.signature, b.signature),
    );
    const steps = rawSteps.map((step, index) => ({ ...step, position: index }));
    const stepSeeds = steps.flatMap((step) => step.supportIds);
    const supportIds = expander.expand([...runSeedIds, ...stepSeeds]);
    const supportSet = new Set(supportIds);
    const engineDetected =
      input.engine !== undefined
        ? engineInvalidationsForIds(input.engine, scopeId, supportIds, fallbackRevision)
        : [];
    const invalidations = mergeInvalidationSets(explicitInvalidations, engineDetected);
    const matched = matchingInvalidations(supportIds, invalidations).filter((entry) =>
      supportSet.has(entry.id),
    );
    if (matched.length > 0) {
      for (const entry of matched) withdrawnSupportIds.add(entry.id);
      rejectedWorkflows.push(
        rejectRun(
          runId,
          "withdrawn_parent_evidence",
          matched.map((entry) => entry.id),
        ),
      );
      continue;
    }
    eligibleRuns.push({
      runId,
      supportIds,
      steps,
      recordedAt: finiteNumber(run.recordedAt) ?? 0,
      seq: finiteNumber(run.seq) ?? 0,
    });
  }

  const witnessRunIds = uniqueSorted(eligibleRuns.map((run) => run.runId));
  const maxRecordedAt = eligibleRuns.reduce((max, run) => Math.max(max, run.recordedAt), 0);
  const maxSeq = eligibleRuns.reduce((max, run) => Math.max(max, run.seq), 0);
  const effectiveNow =
    finiteNumber(input.now) ?? (maxRecordedAt > 0 ? maxRecordedAt : previous?.updatedAt ?? 0);
  const notCompiled = (
    reason: ProcedureCompileFailureReason,
    supportIds: readonly string[],
    seenWatermark: LivingPageWatermark,
  ): CompileDeterministicProcedureResult => ({
    schema: LIVING_PROCEDURE_SCHEMA,
    compiled: false,
    reason,
    card: null,
    procedureKey,
    version: previous?.version ?? 0,
    changed: false,
    noOp: false,
    witnessRunIds,
    rejectedWorkflows: rejectedWorkflows.sort(
      (a, b) => compareStrings(a.runId, b.runId) || compareStrings(a.reason, b.reason),
    ),
    withdrawnSupportIds: uniqueSorted([...withdrawnSupportIds]),
    supportIds: uniqueSorted(supportIds),
    seenWatermark,
    snapshotCutoff: cutoff,
    revision: previous?.revision ?? fallbackRevision,
    modelCalls: 0,
    wrote: false,
    llm: "none",
  });

  const allSupportIds = expander.expand(eligibleRuns.flatMap((run) => run.supportIds));
  const provisionalWatermark: LivingPageWatermark = {
    seq: Math.max(previous?.seenWatermark.seq ?? 0, maxSeq),
    recordedAt: Math.max(previous?.seenWatermark.recordedAt ?? 0, maxRecordedAt),
    revision: cleanString(input.sourceRevision) ?? cutoff.revision ?? "pending",
  };
  if (eligibleRuns.length < minRepeatedRuns) {
    return notCompiled("insufficient_verified_successes", allSupportIds, provisionalWatermark);
  }

  const stepThreshold = Math.max(
    1,
    Math.trunc(
      finiteNumber(input.minStepOccurrences) ??
        Math.min(minRepeatedRuns, eligibleRuns.length),
    ),
  );
  interface StepAggregate {
    signature: string;
    command?: string;
    decision?: string;
    description?: string;
    runIds: Set<string>;
    supportIds: Set<string>;
    quotes: Map<string, LivingPageQuote>;
    positionSum: number;
    positionCount: number;
  }
  const aggregates = new Map<string, StepAggregate>();
  for (const run of eligibleRuns) {
    const seenInRun = new Set<string>();
    for (const step of run.steps) {
      if (seenInRun.has(step.signature)) continue;
      seenInRun.add(step.signature);
      let aggregate = aggregates.get(step.signature);
      if (aggregate === undefined) {
        aggregate = {
          signature: step.signature,
          ...(step.command !== undefined ? { command: step.command } : {}),
          ...(step.decision !== undefined ? { decision: step.decision } : {}),
          ...(step.description !== undefined ? { description: step.description } : {}),
          runIds: new Set<string>(),
          supportIds: new Set<string>(),
          quotes: new Map<string, LivingPageQuote>(),
          positionSum: 0,
          positionCount: 0,
        };
        aggregates.set(step.signature, aggregate);
      }
      aggregate.runIds.add(run.runId);
      for (const supportId of step.supportIds) aggregate.supportIds.add(supportId);
      for (const quote of step.quotes) {
        aggregate.quotes.set(`${quote.evidenceId}\u0000${quote.quote}`, quote);
      }
      aggregate.positionSum += step.position;
      aggregate.positionCount += 1;
    }
  }

  const retained = [...aggregates.values()]
    .filter((aggregate) => aggregate.runIds.size >= stepThreshold)
    .sort((a, b) => {
      const aAvg = a.positionCount > 0 ? a.positionSum / a.positionCount : 0;
      const bAvg = b.positionCount > 0 ? b.positionSum / b.positionCount : 0;
      const aRounded = Math.round(aAvg * 1000);
      const bRounded = Math.round(bAvg * 1000);
      return aRounded - bRounded || compareStrings(a.signature, b.signature);
    });
  if (retained.length === 0) {
    return notCompiled("no_repeated_cited_steps", allSupportIds, provisionalWatermark);
  }

  const procedureId = `procedure:${sha256Hex(
    canonicalize({ schema: "cortex/living-procedure-id@1", scopeId, procedureKey }),
  ).slice(0, 16)}`;
  const steps: ProceduralStep[] = retained.map((aggregate, index) => {
    const signatureDigest = sha256Hex(
      canonicalize({ procedureKey, signature: aggregate.signature }),
    );
    return {
      stepId: `step:${signatureDigest.slice(0, 16)}`,
      order: index + 1,
      ...(aggregate.command !== undefined ? { command: aggregate.command } : {}),
      ...(aggregate.decision !== undefined ? { decision: aggregate.decision } : {}),
      ...(aggregate.description !== undefined ? { description: aggregate.description } : {}),
      occurrences: aggregate.runIds.size,
      runIds: uniqueSorted([...aggregate.runIds]),
      supportIds: expander.expand([...aggregate.supportIds]),
      quotes: uniqueQuotes([...aggregate.quotes.values()]),
    };
  });
  const commands = uniqueSorted(
    steps.map((step) => step.command).filter((value): value is string => value !== undefined),
  );
  const decisions = uniqueSorted(
    steps.map((step) => step.decision).filter((value): value is string => value !== undefined),
  );
  const supportIds = expander.expand([
    ...allSupportIds,
    ...steps.flatMap((step) => step.supportIds),
  ]);
  const title = cleanString(input.title) ?? previous?.title ?? titleFromKey(procedureKey);
  const description =
    cleanString(input.description) ??
    previous?.description ??
    "Deterministic procedure compiled from repeated verified successful workflows.";
  const derivation: ProceduralDerivation = {
    runIds: witnessRunIds,
    stepIds: steps.map((step) => step.stepId),
    supportIds,
  };
  const core = {
    schema: LIVING_PROCEDURE_SCHEMA,
    procedureId,
    scopeId,
    procedureKey,
    title,
    description,
    steps: steps.map((step) => ({
      stepId: step.stepId,
      order: step.order,
      command: step.command ?? null,
      decision: step.decision ?? null,
      description: step.description ?? null,
      occurrences: step.occurrences,
      runIds: step.runIds,
      supportIds: step.supportIds,
      quotes: step.quotes,
    })),
    commands,
    decisions,
    witnessRunIds,
    supportIds,
  };
  const contentDigest = sha256Hex(canonicalize(core));
  const matchingPrevious =
    previous !== null && previous.scopeId === scopeId && previous.procedureKey === procedureKey
      ? previous
      : null;
  const supportDigest = sha256Hex(canonicalize(supportIds));
  const watermarkRevision =
    cleanString(input.sourceRevision) ??
    cutoff.revision ??
    `proc_wm_${sha256Hex(
      canonicalize({
        scopeId,
        procedureKey,
        witnessRunIds,
        supportDigest,
        contentDigest,
      }),
    ).slice(0, 24)}`;
  const seenWatermark: LivingPageWatermark = {
    seq: Math.max(previous?.seenWatermark.seq ?? 0, maxSeq),
    recordedAt: Math.max(previous?.seenWatermark.recordedAt ?? 0, maxRecordedAt),
    revision: watermarkRevision,
  };

  if (matchingPrevious !== null && matchingPrevious.contentDigest === contentDigest) {
    return {
      schema: LIVING_PROCEDURE_SCHEMA,
      compiled: true,
      card: matchingPrevious,
      procedureKey,
      version: matchingPrevious.version,
      changed: false,
      noOp: true,
      witnessRunIds,
      rejectedWorkflows: rejectedWorkflows.sort(
        (a, b) => compareStrings(a.runId, b.runId) || compareStrings(a.reason, b.reason),
      ),
      withdrawnSupportIds: uniqueSorted([...withdrawnSupportIds]),
      supportIds: matchingPrevious.supportIds,
      seenWatermark,
      snapshotCutoff: cutoff,
      revision: matchingPrevious.revision,
      modelCalls: 0,
      wrote: false,
      llm: "none",
    };
  }

  const version = matchingPrevious === null ? 1 : matchingPrevious.version + 1;
  const revision = resolveChangedRevision(
    cleanString(input.sourceRevision),
    `proc_${contentDigest.slice(0, 24)}`,
    matchingPrevious?.revision,
    contentDigest,
  );
  const markdown = renderProcedureMarkdown({
    procedureId,
    procedureKey,
    title,
    description,
    version,
    revision,
    steps,
    commands,
    decisions,
    witnessRunIds,
    supportIds,
  });
  const card: ProceduralCard = {
    schema: LIVING_PROCEDURE_SCHEMA,
    procedureId,
    scopeId,
    procedureKey,
    slug: slugifyKey(procedureKey),
    title,
    description,
    version,
    updatedAt: effectiveNow,
    revision,
    status: "active",
    steps,
    commands,
    decisions,
    witnessRunIds,
    supportIds,
    derivation,
    markdown,
    markdownDigest: sha256Hex(markdown),
    contentDigest,
    seenWatermark,
  };
  return {
    schema: LIVING_PROCEDURE_SCHEMA,
    compiled: true,
    card,
    procedureKey,
    version,
    changed: true,
    noOp: false,
    witnessRunIds,
    rejectedWorkflows: rejectedWorkflows.sort(
      (a, b) => compareStrings(a.runId, b.runId) || compareStrings(a.reason, b.reason),
    ),
    withdrawnSupportIds: uniqueSorted([...withdrawnSupportIds]),
    supportIds,
    seenWatermark,
    snapshotCutoff: cutoff,
    revision,
    modelCalls: 0,
    wrote: false,
    llm: "none",
  };
}

/** True when any invalidated ancestor lies in the card's derivation closure. */
export function isProceduralCardWithdrawn(
  card: ProceduralCard,
  invalidations: readonly LivingPageInvalidation[] | readonly string[],
): boolean {
  const normalized =
    invalidations.length > 0 && typeof invalidations[0] === "string"
      ? normalizeInvalidations(undefined, invalidations as readonly string[], card.revision)
      : normalizeInvalidations(invalidations as readonly LivingPageInvalidation[], undefined, card.revision);
  return matchingInvalidations(card.supportIds, normalized).length > 0;
}
