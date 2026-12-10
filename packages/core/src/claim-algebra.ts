/**
 * Wave 35 (W35-J2) — claim-key algebra: zero-token cross-document bridges.
 *
 * Every belief the extractor asserts carries a claim key
 * (`<entity>#<attribute>`) that the batch already entity-scoped (Wave 28 L7).
 * Two chunks of two different documents that assert the *same* claim key are
 * therefore comparable without a single model call:
 *
 *   SUPERSEDES   (`0.95`) an explicit `supersedes_belief_id` chain says one
 *                belief replaced the other.
 *   CORROBORATES (`0.90`) same key, same `content_hash`, different documents.
 *   CONTRADICTS  (`0.65`) same key, different `content_hash`, overlapping
 *                validity windows.
 *   COMPARES     (`0.80`) same attribute after `#`, *different* subjects, an
 *                attribute document frequency inside `[2, 8]` and a concrete
 *                digit/quantity in both values (the "compare 55,555 vs 240 GB"
 *                family, not "two people both have a role").
 *
 * The plan is pure and deterministic: it reads the rows the caller already
 * loaded (beliefs ⋈ derivations with `parent_type = 'evidence'`), never
 * `claim_facets` — that table is last-writer-wins and a replayed extraction
 * would silently erase the pair — and returns one canonical bridge per pair
 * with its *semantic* direction (`src` = newer / assertor, `dst` = older).
 *
 * `bidirectionalClaimAlgebraLinks` expands each bridge into the two directed
 * `evidence_links` rows the store writes (`src → dst` and `dst → src`), because
 * personalised PageRank follows links out of a seed, not into it: an
 * undirected bridge is only reachable from one of its two endpoints otherwise.
 *
 * Caps (all deterministic, all counted on the *directed* rows):
 *
 *  - {@link MAX_CLAIM_ALGEBRA_PAIRS_PER_KEY} `21` pairs per claim key;
 *  - {@link MAX_CLAIM_ALGEBRA_LINKS_PER_EVIDENCE} `12` links touching one
 *    evidence id;
 *  - `min(20_000, 6 · activeEvidence)` links per scope.
 *
 * Every bridge carries `weakerOf(src, dst)` integrity, so an
 * `untrusted_external` endpoint still collapses to the I11 `0.1x` cap when the
 * PPR layer prices the link (`evidenceLinkEdgeWeight("claim_algebra", …)`).
 */

import { lowestIntegrity, type IntegrityLevel } from "./types.ts";

/** The four claim-key bridge kinds, strongest first. */
export const CLAIM_ALGEBRA_KINDS = [
  "SUPERSEDES",
  "CORROBORATES",
  "CONTRADICTS",
  "COMPARES",
] as const;
export type ClaimAlgebraKind = (typeof CLAIM_ALGEBRA_KINDS)[number];

/** Confidence per kind, in the priority order the planner applies. */
export const CLAIM_ALGEBRA_CONFIDENCE: Readonly<Record<ClaimAlgebraKind, number>> = {
  SUPERSEDES: 0.95,
  CORROBORATES: 0.9,
  CONTRADICTS: 0.65,
  COMPARES: 0.8,
};

/** Pairs of one claim key the planner inspects (bounds a hub key). */
export const MAX_CLAIM_ALGEBRA_PAIRS_PER_KEY = 21;
/** Directed links that may touch one evidence id. */
export const MAX_CLAIM_ALGEBRA_LINKS_PER_EVIDENCE = 12;
/** Hard ceiling on directed `claim_algebra` links per scope. */
export const MAX_CLAIM_ALGEBRA_LINKS_TOTAL = 20_000;
/** Links per active evidence row of the scope (the scaled total budget). */
export const CLAIM_ALGEBRA_LINKS_PER_EVIDENCE = 6;
/** A `COMPARES` attribute must be carried by at least this many documents. */
export const COMPARES_ATTRIBUTE_DF_MIN = 2;
/** …and by at most this many, so a generic attribute never becomes a bridge. */
export const COMPARES_ATTRIBUTE_DF_MAX = 8;

/** One belief row as the planner reads it (beliefs ⋈ derivations). */
export interface ClaimAlgebraRow {
  beliefId: string;
  evidenceId: string;
  claimKey: string;
  contentHash: string;
  content: string;
  integrity?: IntegrityLevel | string;
  /** Explicit supersession chain stored on the belief (`supersedes_belief_id`). */
  supersedesBeliefId?: string;
  /** Start of the belief's validity window (epoch ms), when known. */
  validAt?: number;
  /** End of the belief's validity window (epoch ms), when known. */
  invalidAt?: number;
  /** Entity id of the claim key's subject, resolved by the caller. */
  subjectEntityId?: string;
}

/** One explicit `belief → supersedes` edge. */
export interface ClaimAlgebraSupersessionEdge {
  beliefId: string;
  supersedesBeliefId: string;
}

export interface PlanClaimKeyBridgesInput {
  scopeId: string;
  rows: readonly ClaimAlgebraRow[];
  /**
   * Explicit supersession edges (in addition to the per-row
   * `supersedesBeliefId`). A row or an edge is enough; the planner unions both.
   */
  supersessionEdges?: readonly ClaimAlgebraSupersessionEdge[];
  /**
   * Attribute document frequency (`attribute` after `#` → number of distinct
   * documents carrying it). Omitted: computed from `rows`.
   */
  comparableAttributes?: ReadonlyMap<string, number>;
  /** Evidence id → source document key (`sourceUri`, else `evidence://<id>`). */
  documentKeyOf: (evidenceId: string) => string;
  /** Active evidence rows of the scope (scales the total link budget). */
  activeEvidenceCount?: number;
  /** Test/tuning overrides; production defaults are the exported constants. */
  maxPairsPerKey?: number;
  maxLinksPerEvidence?: number;
  maxTotalLinks?: number;
}

/** One canonical cross-document bridge (semantic direction). */
export interface ClaimAlgebraBridge {
  kind: ClaimAlgebraKind;
  /** Equal to `kind`; stored in `evidence_links.predicate`. */
  predicate: ClaimAlgebraKind;
  /** Store confidence for this kind (`0.95`…`0.65`). */
  confidence: number;
  claimKey: string;
  attribute: string;
  srcEvidenceId: string;
  dstEvidenceId: string;
  srcBeliefId: string;
  dstBeliefId: string;
  /** Weaker endpoint integrity (I11: `untrusted_external` stays lowest). */
  integrity: IntegrityLevel;
  /** Claim subject entity, when the caller could resolve it. */
  entityId?: string;
}

/** One directed `claim_algebra` evidence link. */
export interface ClaimAlgebraLink {
  kind: ClaimAlgebraKind;
  predicate: ClaimAlgebraKind;
  confidence: number;
  claimKey: string;
  srcEvidenceId: string;
  dstEvidenceId: string;
  entityId?: string;
  integrity: IntegrityLevel;
}

/** Which cap stopped the planner, if any. */
export type ClaimAlgebraCapReason = "pairs-per-key" | "links-per-evidence" | "total";

export interface ClaimAlgebraPlan {
  scopeId: string;
  bridges: ClaimAlgebraBridge[];
  counts: Record<ClaimAlgebraKind, number>;
  scannedRows: number;
  scannedKeys: number;
  /** Pairs skipped because both endpoints live in one document. */
  skippedSameDocument: number;
  /** Cap that truncated the plan (`null` when no cap was hit). */
  cappedBy: ClaimAlgebraCapReason | null;
}

function claimAttribute(claimKey: string): string | undefined {
  const separator = claimKey.indexOf("#");
  if (separator <= 0 || separator >= claimKey.length - 1) return undefined;
  return claimKey.slice(separator + 1);
}

function claimSubject(claimKey: string): string | undefined {
  const separator = claimKey.indexOf("#");
  if (separator <= 0) return undefined;
  return claimKey.slice(0, separator);
}

/** True when the text carries a concrete digit / quantity (COMPARES gate). */
function carriesQuantity(content: string): boolean {
  return /\d/u.test(content);
}

/**
 * Open-ended validity windows overlap: two claims of one key with different
 * values and no time bounds are a live contradiction.
 */
function windowsOverlap(
  left: { validAt?: number; invalidAt?: number },
  right: { validAt?: number; invalidAt?: number },
): boolean {
  const leftStart = typeof left.validAt === "number" ? left.validAt : Number.NEGATIVE_INFINITY;
  const leftEnd =
    typeof left.invalidAt === "number" ? left.invalidAt : Number.POSITIVE_INFINITY;
  const rightStart = typeof right.validAt === "number" ? right.validAt : Number.NEGATIVE_INFINITY;
  const rightEnd =
    typeof right.invalidAt === "number" ? right.invalidAt : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(leftEnd) && !Number.isFinite(rightEnd)) return true;
  return Math.max(leftStart, rightStart) < Math.min(leftEnd, rightEnd);
}

function integrityOf(row: ClaimAlgebraRow): IntegrityLevel {
  const value = typeof row.integrity === "string" ? row.integrity : "";
  return (
    value === "trusted_human" ||
    value === "verified_internal" ||
    value === "agent_derived" ||
    value === "untrusted_external"
      ? value
      : "agent_derived"
  ) as IntegrityLevel;
}

function compareRows(left: ClaimAlgebraRow, right: ClaimAlgebraRow): number {
  if (left.evidenceId !== right.evidenceId) {
    return left.evidenceId < right.evidenceId ? -1 : 1;
  }
  return left.beliefId < right.beliefId ? -1 : left.beliefId > right.beliefId ? 1 : 0;
}

/** Total directed-link budget of a scope: `min(20_000, 6 · activeEvidence)`. */
export function claimAlgebraLinkBudget(activeEvidenceCount: number): number {
  const count =
    typeof activeEvidenceCount === "number" && Number.isFinite(activeEvidenceCount)
      ? Math.max(0, Math.trunc(activeEvidenceCount))
      : 0;
  if (count === 0) return MAX_CLAIM_ALGEBRA_LINKS_TOTAL;
  return Math.min(
    MAX_CLAIM_ALGEBRA_LINKS_TOTAL,
    count * CLAIM_ALGEBRA_LINKS_PER_EVIDENCE,
  );
}

/**
 * Plans the cross-document claim-key bridges of one scope.
 *
 * Pure: no I/O, no clock, no randomness. Row order is the caller's; the planner
 * re-sorts by `(evidenceId, beliefId)` so a replay of the same rows yields the
 * byte-identical plan (and therefore the byte-identical `evidence_links` ids).
 */
export function planClaimKeyBridges(input: PlanClaimKeyBridgesInput): ClaimAlgebraPlan {
  const maxPairsPerKey =
    typeof input.maxPairsPerKey === "number" && Number.isFinite(input.maxPairsPerKey)
      ? Math.max(1, Math.trunc(input.maxPairsPerKey))
      : MAX_CLAIM_ALGEBRA_PAIRS_PER_KEY;
  const maxLinksPerEvidence =
    typeof input.maxLinksPerEvidence === "number" && Number.isFinite(input.maxLinksPerEvidence)
      ? Math.max(1, Math.trunc(input.maxLinksPerEvidence))
      : MAX_CLAIM_ALGEBRA_LINKS_PER_EVIDENCE;
  const maxTotalLinks =
    typeof input.maxTotalLinks === "number" && Number.isFinite(input.maxTotalLinks)
      ? Math.max(0, Math.trunc(input.maxTotalLinks))
      : claimAlgebraLinkBudget(input.activeEvidenceCount ?? 0);

  const plan: ClaimAlgebraPlan = {
    scopeId: input.scopeId,
    bridges: [],
    counts: { SUPERSEDES: 0, CORROBORATES: 0, CONTRADICTS: 0, COMPARES: 0 },
    scannedRows: 0,
    scannedKeys: 0,
    skippedSameDocument: 0,
    cappedBy: null,
  };

  // ---- normalise + dedupe the rows -------------------------------------
  const seenBeliefs = new Set<string>();
  const rows: ClaimAlgebraRow[] = [];
  for (const row of input.rows) {
    if (typeof row !== "object" || row === null) continue;
    const beliefId = typeof row.beliefId === "string" ? row.beliefId.trim() : "";
    const evidenceId = typeof row.evidenceId === "string" ? row.evidenceId.trim() : "";
    const claimKey = typeof row.claimKey === "string" ? row.claimKey.trim() : "";
    if (beliefId.length === 0 || evidenceId.length === 0) continue;
    if (claimKey.indexOf("#") <= 0) continue;
    if (seenBeliefs.has(beliefId)) continue;
    seenBeliefs.add(beliefId);
    rows.push({
      beliefId,
      evidenceId,
      claimKey,
      contentHash: typeof row.contentHash === "string" ? row.contentHash : "",
      content: typeof row.content === "string" ? row.content : "",
      ...(row.integrity !== undefined ? { integrity: row.integrity } : {}),
      ...(row.supersedesBeliefId !== undefined
        ? { supersedesBeliefId: row.supersedesBeliefId }
        : {}),
      ...(row.validAt !== undefined ? { validAt: row.validAt } : {}),
      ...(row.invalidAt !== undefined ? { invalidAt: row.invalidAt } : {}),
      ...(row.subjectEntityId !== undefined
        ? { subjectEntityId: row.subjectEntityId }
        : {}),
    });
  }
  rows.sort(compareRows);
  plan.scannedRows = rows.length;
  if (rows.length < 2) return plan;

  const docCache = new Map<string, string>();
  const documentOf = (evidenceId: string): string => {
    const cached = docCache.get(evidenceId);
    if (cached !== undefined) return cached;
    let key = "";
    try {
      key = input.documentKeyOf(evidenceId);
    } catch {
      key = "";
    }
    const resolved =
      typeof key === "string" && key.trim().length > 0 ? key.trim() : `evidence://${evidenceId}`;
    docCache.set(evidenceId, resolved);
    return resolved;
  };

  // ---- explicit supersession edges -------------------------------------
  const supersedesPair = new Set<string>();
  for (const row of rows) {
    const target = typeof row.supersedesBeliefId === "string" ? row.supersedesBeliefId.trim() : "";
    if (target.length === 0) continue;
    supersedesPair.add(`${row.beliefId}\u0000${target}`);
  }
  for (const edge of input.supersessionEdges ?? []) {
    const beliefId = typeof edge?.beliefId === "string" ? edge.beliefId.trim() : "";
    const target =
      typeof edge?.supersedesBeliefId === "string" ? edge.supersedesBeliefId.trim() : "";
    if (beliefId.length === 0 || target.length === 0) continue;
    supersedesPair.add(`${beliefId}\u0000${target}`);
  }

  const linksPerEvidence = new Map<string, number>();
  let totalLinks = 0;
  const pairsPerKey = new Map<string, number>();

  const budgetAvailable = (): boolean => totalLinks + 2 <= maxTotalLinks;
  /**
   * A bridge becomes *two* directed links touching each endpoint (one out, one
   * in), so the per-evidence cap is counted on directed rows: an endpoint may
   * take part in at most `maxLinksPerEvidence / 2` bridges.
   */
  const evidenceHasRoom = (evidenceId: string): boolean =>
    (linksPerEvidence.get(evidenceId) ?? 0) + 2 <= maxLinksPerEvidence;

  const addBridge = (
    kind: ClaimAlgebraKind,
    src: ClaimAlgebraRow,
    dst: ClaimAlgebraRow,
    attribute: string,
  ): boolean => {
    if (!budgetAvailable()) {
      plan.cappedBy = plan.cappedBy ?? "total";
      return false;
    }
    if (!evidenceHasRoom(src.evidenceId) || !evidenceHasRoom(dst.evidenceId)) {
      plan.cappedBy = plan.cappedBy ?? "links-per-evidence";
      return false;
    }
    const integrity = lowestIntegrity([integrityOf(src), integrityOf(dst)]);
    const entityId = src.subjectEntityId ?? dst.subjectEntityId;
    plan.bridges.push({
      kind,
      predicate: kind,
      confidence: CLAIM_ALGEBRA_CONFIDENCE[kind],
      claimKey: src.claimKey,
      attribute,
      srcEvidenceId: src.evidenceId,
      dstEvidenceId: dst.evidenceId,
      srcBeliefId: src.beliefId,
      dstBeliefId: dst.beliefId,
      integrity,
      ...(entityId !== undefined ? { entityId } : {}),
    });
    plan.counts[kind] += 1;
    linksPerEvidence.set(src.evidenceId, (linksPerEvidence.get(src.evidenceId) ?? 0) + 2);
    linksPerEvidence.set(dst.evidenceId, (linksPerEvidence.get(dst.evidenceId) ?? 0) + 2);
    totalLinks += 2;
    return true;
  };

  // ---- 1-3: same claim key, four kinds ---------------------------------
  const byClaimKey = new Map<string, ClaimAlgebraRow[]>();
  for (const row of rows) {
    const list = byClaimKey.get(row.claimKey);
    if (list === undefined) byClaimKey.set(row.claimKey, [row]);
    else list.push(row);
  }
  plan.scannedKeys = byClaimKey.size;
  const keyOrder = [...byClaimKey.keys()].sort();

  for (const claimKey of keyOrder) {
    const members = byClaimKey.get(claimKey) ?? [];
    if (members.length < 2) continue;
    const attribute = claimAttribute(claimKey) ?? claimKey;
    let pairs = 0;
    for (let left = 0; left < members.length; left += 1) {
      const first = members[left];
      if (first === undefined) continue;
      for (let right = left + 1; right < members.length; right += 1) {
        if (pairs >= maxPairsPerKey) {
          plan.cappedBy = plan.cappedBy ?? "pairs-per-key";
          break;
        }
        if (!budgetAvailable()) {
          plan.cappedBy = plan.cappedBy ?? "total";
          break;
        }
        const second = members[right];
        if (second === undefined) continue;
        if (documentOf(first.evidenceId) === documentOf(second.evidenceId)) {
          plan.skippedSameDocument += 1;
          continue;
        }
        pairs += 1;
        pairsPerKey.set(claimKey, (pairsPerKey.get(claimKey) ?? 0) + 1);

        // Priority: SUPERSEDES > CORROBORATES > CONTRADICTS.
        const firstSupersedesSecond = supersedesPair.has(
          `${first.beliefId}\u0000${second.beliefId}`,
        );
        const secondSupersedesFirst = supersedesPair.has(
          `${second.beliefId}\u0000${first.beliefId}`,
        );
        if (firstSupersedesSecond || secondSupersedesFirst) {
          // The superseding belief is the newer assertion, so it is the source.
          const newer = firstSupersedesSecond ? first : second;
          const older = firstSupersedesSecond ? second : first;
          addBridge("SUPERSEDES", newer, older, attribute);
          continue;
        }
        if (
          first.contentHash.length > 0 &&
          first.contentHash === second.contentHash
        ) {
          addBridge("CORROBORATES", first, second, attribute);
          continue;
        }
        if (windowsOverlap(first, second)) {
          addBridge("CONTRADICTS", first, second, attribute);
        }
      }
    }
  }

  // ---- 4: COMPARES — one attribute, two subjects -----------------------
  const attributeDf = new Map<string, number>();
  if (input.comparableAttributes !== undefined) {
    for (const [attribute, df] of input.comparableAttributes) {
      if (typeof attribute !== "string" || attribute.length === 0) continue;
      if (typeof df !== "number" || !Number.isFinite(df)) continue;
      attributeDf.set(attribute, Math.max(0, Math.trunc(df)));
    }
  } else {
    const docsByAttribute = new Map<string, Set<string>>();
    for (const row of rows) {
      const attribute = claimAttribute(row.claimKey);
      if (attribute === undefined) continue;
      let docs = docsByAttribute.get(attribute);
      if (docs === undefined) {
        docs = new Set<string>();
        docsByAttribute.set(attribute, docs);
      }
      docs.add(documentOf(row.evidenceId));
    }
    for (const [attribute, docs] of docsByAttribute) attributeDf.set(attribute, docs.size);
  }

  const byAttribute = new Map<string, ClaimAlgebraRow[]>();
  for (const row of rows) {
    const attribute = claimAttribute(row.claimKey);
    if (attribute === undefined) continue;
    const df = attributeDf.get(attribute) ?? 0;
    if (df < COMPARES_ATTRIBUTE_DF_MIN || df > COMPARES_ATTRIBUTE_DF_MAX) continue;
    if (!carriesQuantity(row.content)) continue;
    const list = byAttribute.get(attribute);
    if (list === undefined) byAttribute.set(attribute, [row]);
    else list.push(row);
  }
  for (const attribute of [...byAttribute.keys()].sort()) {
    const members = byAttribute.get(attribute) ?? [];
    if (members.length < 2) continue;
    let pairs = pairsPerKey.get(`${attribute}`) ?? 0;
    for (let left = 0; left < members.length; left += 1) {
      const first = members[left];
      if (first === undefined) continue;
      for (let right = left + 1; right < members.length; right += 1) {
        if (pairs >= maxPairsPerKey) {
          plan.cappedBy = plan.cappedBy ?? "pairs-per-key";
          break;
        }
        if (!budgetAvailable()) {
          plan.cappedBy = plan.cappedBy ?? "total";
          break;
        }
        const second = members[right];
        if (second === undefined) continue;
        const firstSubject = claimSubject(first.claimKey);
        const secondSubject = claimSubject(second.claimKey);
        if (firstSubject === secondSubject) continue;
        if (documentOf(first.evidenceId) === documentOf(second.evidenceId)) {
          plan.skippedSameDocument += 1;
          continue;
        }
        pairs += 1;
        pairsPerKey.set(`${attribute}`, pairs);
        addBridge("COMPARES", first, second, attribute);
      }
    }
  }

  return plan;
}

/**
 * Expands every canonical bridge into the two directed `evidence_links` the
 * store writes. A self-pair is impossible (the planner skips same-document
 * pairs, and a self-link would need one evidence id in two documents).
 */
export function bidirectionalClaimAlgebraLinks(
  bridges: readonly ClaimAlgebraBridge[],
): ClaimAlgebraLink[] {
  const out: ClaimAlgebraLink[] = [];
  const seen = new Set<string>();
  for (const bridge of bridges) {
    const directions: Array<[string, string]> = [
      [bridge.srcEvidenceId, bridge.dstEvidenceId],
      [bridge.dstEvidenceId, bridge.srcEvidenceId],
    ];
    for (const [src, dst] of directions) {
      if (src === dst) continue;
      const key = `${src}\u0000${dst}\u0000${bridge.kind}\u0000${bridge.claimKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        kind: bridge.kind,
        predicate: bridge.predicate,
        confidence: bridge.confidence,
        claimKey: bridge.claimKey,
        srcEvidenceId: src,
        dstEvidenceId: dst,
        ...(bridge.entityId !== undefined ? { entityId: bridge.entityId } : {}),
        integrity: bridge.integrity,
      });
    }
  }
  return out;
}
