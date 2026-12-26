/**
 * Contested-claim & opposing-belief sibling evidence protection.
 *
 * Reranking and hop pinning can evict the evidence that supports the *other*
 * side of an active institutional dispute out of the visible top window. That
 * leaves recall showing one side of a live disagreement while the opposing
 * evidence exists, is active and is visible to the caller. This module detects
 * those disputes from the governed `beliefs` + `derivations` graph (never from
 * heuristic text guessing) and promotes the visible opposing sibling evidence
 * into the top window so both sides are surfaced.
 *
 * Two exported building blocks:
 *  - `findContestedSiblingEvidence` reads the graph and maps each anchor
 *    evidence id to the visible evidence ids supporting its opponents.
 *  - `protectContestedSiblings` applies that map to an ordered candidate list,
 *    pulling (or synthesising) the opposing sibling next to its anchor without
 *    ever displacing rank 0, duplicating an id or losing a candidate.
 */

import type { DatabaseHandle } from "./sqlite.ts";
import { isEvidenceStatusAlive } from "./types.ts";

/** One anchor evidence id and the visible opposing evidence ids behind it. */
export interface ContestedSiblingMatch {
  anchorEvidenceId: string;
  siblingEvidenceIds: string[];
}

/**
 * Hard bounds that keep dispute discovery proportional to the visible window
 * instead of the size of the scope. They are exported so the perf tests can
 * pin them and so callers can reason about the worst case.
 */

/** Maximum anchor-derived derivation rows scanned in Step 1. */
export const MAX_ANCHOR_DERIVATION_ROWS = 512;
/** Maximum distinct same-`claim_key` clusters queried in Step 2a. */
export const MAX_CONTESTED_CLAIM_KEYS = 64;
/** Safety cap on every partial-index read (contested / contradicts beliefs). */
export const MAX_PARTIAL_INDEX_ROWS = 512;
/** Bound of every `IN (...)` clause so SQLite's variable limit is never hit. */
export const SQL_IN_CHUNK = 200;

interface BeliefRow {
  id: string;
  claim_key: string;
  normalized_content: string;
  standing: string;
  metadata_json: string | null;
}

/** A belief row hydrated by primary key, carrying the JS-side filter columns. */
interface HydratedBeliefRow extends BeliefRow {
  scope_id: string;
  expired_at: number | null;
}

/** A belief row joined to the anchor evidence id that derived it. */
interface AnchorBeliefRow extends BeliefRow {
  evidence_id: string;
}

interface DerivationRow {
  belief_id: string;
  evidence_id: string;
  scope_id: string;
  parent_type: string;
}

interface EvidenceStateRow {
  id: string;
  scope_id: string;
  status: string;
  expired_at: number | null;
}

interface ActiveBelief {
  claimKey: string;
  normalizedContent: string;
  standing: string;
  contradicts: string[];
}

/** Parse a belief's `metadata_json.contradictsBeliefIds` array defensively. */
function parseContradicts(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { contradictsBeliefIds?: unknown } | null;
    const ids = parsed?.contradictsBeliefIds;
    if (!Array.isArray(ids)) return [];
    return ids.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/** Split a list into `SQL_IN_CHUNK`-sized pieces for safe `IN (...)` binds. */
function chunked<T>(items: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += SQL_IN_CHUNK) {
    chunks.push(items.slice(start, start + SQL_IN_CHUNK));
  }
  return chunks;
}

/**
 * Subject entity prefix of a claim key (`acme#headcount` -> `acme`).
 *
 * Claims are keyed `subject#attribute`; the prefix names the entity the
 * attribute belongs to. Keys without a `#` (or with a leading `#`) have no
 * subject prefix and never join a cross-attribute dispute family.
 */
function subjectEntityPrefix(claimKey: string): string | null {
  const hash = claimKey.indexOf("#");
  if (hash <= 0) return null;
  return claimKey.slice(0, hash);
}

/** Live contested beliefs of one scope — rides `idx_beliefs_scope_contested`. */
const CONTESTED_BELIEFS_SQL = `SELECT id, claim_key, normalized_content, standing, metadata_json
   FROM beliefs
  WHERE scope_id = ?
    AND standing = 'contested'
    AND expired_at IS NULL
  ORDER BY id ASC
  LIMIT ?`;

/**
 * Live beliefs carrying an explicit `contradictsBeliefIds` reference — rides
 * `idx_beliefs_scope_contradicts`. The trailing predicate (a filter over the
 * partial-index rows) is appended by the caller.
 */
const CONTRADICTS_BELIEFS_BASE = `SELECT id, claim_key, normalized_content, standing, metadata_json
   FROM beliefs
  WHERE scope_id = ?
    AND metadata_json IS NOT NULL
    AND instr(metadata_json, 'contradictsBeliefIds') > 0
    AND standing NOT IN ('retracted', 'superseded')
    AND expired_at IS NULL`;

/**
 * Anchor-derived belief rows in one bounded scan. The join keeps the
 * `(scope_id, parent_id)` derivation seek and the `beliefs` primary key seek,
 * and the `LIMIT` means a hub of thousands of derivation rows can never
 * hydrate the whole graph.
 */
const anchorBeliefsSql = (anchorCount: number): string =>
  `SELECT b.id AS id,
          b.claim_key AS claim_key,
          b.normalized_content AS normalized_content,
          b.standing AS standing,
          b.metadata_json AS metadata_json,
          d.parent_id AS evidence_id
     FROM derivations d
     JOIN beliefs b ON b.id = d.child_id
    WHERE d.parent_type = 'evidence'
      AND d.scope_id = ?
      AND d.parent_id IN (${placeholders(anchorCount)})
      AND b.scope_id = ?
      AND b.standing NOT IN ('retracted', 'superseded')
      AND b.expired_at IS NULL
    LIMIT ?`;

/** One bounded same-`claim_key` cluster, in index order (zero temp B-tree). */
const CLAIM_CLUSTER_SQL = `SELECT id, claim_key, normalized_content, standing, metadata_json
   FROM beliefs
  WHERE scope_id = ?
    AND claim_key = ?
    AND standing NOT IN ('retracted', 'superseded')
    AND expired_at IS NULL
  ORDER BY seq ASC
  LIMIT ?`;

/** PK-only belief hydration for explicitly referenced belief ids. */
const beliefByIdSql = (count: number): string =>
  `SELECT id, scope_id, claim_key, normalized_content, standing, expired_at, metadata_json
     FROM beliefs
    WHERE id IN (${placeholders(count)})`;

/** Derivations of one belief set — rides `idx_derivations_child`. */
const derivationsByChildSql = (count: number): string =>
  `SELECT child_id AS belief_id, parent_id AS evidence_id, scope_id, parent_type
     FROM derivations
    WHERE child_id IN (${placeholders(count)})`;

/** Evidence state of one candidate set — rides the `evidence` primary key. */
const evidenceByIdSql = (count: number): string =>
  `SELECT id, scope_id, status, expired_at
     FROM evidence
    WHERE id IN (${placeholders(count)})`;

/** A hydrated belief is a live dispute participant in this scope. */
function isLiveBelief(row: HydratedBeliefRow, scopeId: string): boolean {
  return (
    row.scope_id === scopeId &&
    row.standing !== "retracted" &&
    row.standing !== "superseded" &&
    row.expired_at === null
  );
}

/**
 * Find the visible sibling evidence that supports the opposing side of every
 * contested belief derived from `anchorEvidenceIds`.
 *
 * A belief derived from an anchor is "contested" when any of these governed
 * conditions hold:
 *  (a) its `standing` is `contested`;
 *  (b) another active belief in the same scope shares its `claim_key` but has a
 *      different `normalized_content`;
 *  (c) it references, or is referenced by, an active belief via
 *      `metadata_json.contradictsBeliefIds`;
 *  (d) another `contested` belief in the same scope belongs to the same
 *      subject-entity family — the same `claim_key` prefix before `#`, or a
 *      shared belief-level entity link.
 *
 * Every read is bounded and index-backed:
 *
 *  0. Dispute discovery starts from two tiny partial indexes — the scope's
 *     live `contested` beliefs and its live beliefs that carry an explicit
 *     `contradictsBeliefIds` reference. A belief found there that derives from
 *     an anchor is attached *before* any bulk anchor scan can crowd it out.
 *  1. Normal anchor-local discovery is one `(scope_id, parent_id)` derivation
 *     seek capped at `MAX_ANCHOR_DERIVATION_ROWS` rows.
 *  2a. Same-claim clusters are looked up only for anchor claim keys that pass
 *     the query-token gate, capped at `MAX_CONTESTED_CLAIM_KEYS` keys and read
 *     as `ORDER BY seq` so `idx_beliefs_scope_claim_seq` answers the order
 *     with no temp B-tree.
 *  2b. Explicit `contradictsBeliefIds` peers, forward and reverse, come from
 *     bounded primary-key seeks; reverse referrers are the partial-index rows
 *     filtered in RAM, so no `metadata_json LIKE` scan ever runs.
 *  2c. The contested subject-entity family reuses the partial-index rows and
 *     reads `entity_links` by `(scope_id, subject_id)`, from the bounded
 *     contested + anchor belief set rather than outward from an anchor entity,
 *     so a hub entity's link fanout is never traversed.
 *  3. Opponent derivations and candidate evidence states are primary-key /
 *     `idx_derivations_child` seeks, chunked at `SQL_IN_CHUNK`.
 *
 * Candidate peers are gathered *from the anchors outward*: the derivations
 * join is the only anchor-scoped entry point, so a scope with no belief derived
 * from the anchor set exits in a single indexed lookup instead of scanning and
 * parsing every active belief. Condition (d) keeps the `maxClusterSize` cap, so
 * a generic claim key or a large entity hub is treated as many incidental
 * beliefs rather than one two-sided dispute.
 *
 * For each such belief the opposing beliefs' `derivations` evidence parents are
 * collected. Only ids that are simultaneously inside `visibleEvidenceIds`, not
 * the anchor itself, active (`status = 'active'`), unexpired and in `scopeId`
 * are returned — retracted, forgotten, expired or cross-scope evidence can
 * never leak through.
 *
 * Returns a map keyed by anchor evidence id. Keys with no surviving sibling are
 * omitted, and sibling arrays are deduped and lexicographically sorted so the
 * result is deterministic.
 */
export interface FindContestedSiblingOptions {
  /**
   * Maximum cardinality of a same-`claim_key` cluster treated as one concrete
   * dispute (default `4`). Generic LLM keys like `"study.sample_size"` that
   * span 10+ unrelated documents are not a single two-sided dispute.
   */
  maxClusterSize?: number;
  /**
   * Optional query content tokens: when provided, a same-`claim_key` contested
   * belief only fires if the belief's content or claim key shares at least one
   * token with the query (explicit `contradictsBeliefIds` links always fire).
   */
  queryTokens?: readonly string[];
}

export function findContestedSiblingEvidence(
  db: DatabaseHandle,
  scopeId: string,
  anchorEvidenceIds: readonly string[],
  visibleEvidenceIds: ReadonlySet<string>,
  options: FindContestedSiblingOptions = {},
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const anchors = [...new Set(anchorEvidenceIds)];
  if (anchors.length === 0) return result;
  const maxClusterSize = Math.max(2, Math.floor(options.maxClusterSize ?? 4));
  const queryTokens = (options.queryTokens ?? [])
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length >= 3);

  // ---- 1. Bounded anchor-local belief discovery ---------------------------
  //
  // Only beliefs actually derived from the requested anchors can start a
  // dispute for this recall. The lookup rides `idx_derivations_scope_parent`
  // plus the `beliefs` primary key and is capped at
  // `MAX_ANCHOR_DERIVATION_ROWS` rows, so a mega-hub of derivation-linked
  // relation beliefs cannot hydrate the whole scope or build a large sort.
  // When nothing live derives from the anchors this returns before any
  // scope-wide belief query runs.
  const anchorRows: AnchorBeliefRow[] = [];
  let truncated = false;
  for (const anchorChunk of chunked(anchors)) {
    const remaining = MAX_ANCHOR_DERIVATION_ROWS - anchorRows.length;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const rows = db
      .prepare(anchorBeliefsSql(anchorChunk.length))
      .all<AnchorBeliefRow>(scopeId, ...anchorChunk, scopeId, remaining);
    if (rows.length >= remaining) truncated = true;
    anchorRows.push(...rows);
    if (truncated) break;
  }
  if (anchorRows.length === 0) return result;

  // The active-belief map starts as the anchor set and grows only with the
  // beliefs a governed dispute rule actually asks about — never with the whole
  // scope. `parseContradicts` therefore runs over a bounded row count even when
  // the scope holds tens of thousands of active beliefs.
  const beliefs = new Map<string, ActiveBelief>();
  const beliefAnchors = new Map<string, Set<string>>();
  const hydrate = (rows: readonly BeliefRow[]): void => {
    for (const row of rows) {
      if (beliefs.has(row.id)) continue;
      beliefs.set(row.id, {
        claimKey: row.claim_key,
        normalizedContent: row.normalized_content,
        standing: row.standing,
        contradicts: parseContradicts(row.metadata_json),
      });
    }
  };
  const attachAnchor = (beliefId: string, evidenceId: string): void => {
    let anchorSet = beliefAnchors.get(beliefId);
    if (!anchorSet) {
      anchorSet = new Set<string>();
      beliefAnchors.set(beliefId, anchorSet);
    }
    anchorSet.add(evidenceId);
  };

  const anchorEvidenceSet = new Set(anchors);
  for (const row of anchorRows) {
    hydrate([row]);
    attachAnchor(row.id, row.evidence_id);
  }

  // ---- 0a. Live contested beliefs of the scope ----------------------------
  //
  // One partial-index read, reused by Step 2c. A contested belief derived from
  // an anchor is a dispute by definition, so it is attached to its anchors
  // regardless of how many normal beliefs the Step 1 cap admitted.
  const contestedRows = db
    .prepare(CONTESTED_BELIEFS_SQL)
    .all<BeliefRow>(scopeId, MAX_PARTIAL_INDEX_ROWS);
  const contestedById = new Map<string, BeliefRow>();
  for (const row of contestedRows) contestedById.set(row.id, row);

  // ---- 0b. Live explicit `contradictsBeliefIds` beliefs -------------------
  //
  // These rows are both explicit-contradiction anchor candidates and the
  // complete reverse-contradiction referrer pool. When Step 1 truncated, the
  // pool must be read unfiltered so a dispute cannot hide behind the cap;
  // otherwise it is narrowed to the beliefs that actually reference an anchor
  // belief id. Either way the partial index answers `scope_id` and no
  // `metadata_json LIKE` scan runs.
  const contradictionRows: BeliefRow[] = [];
  if (truncated) {
    contradictionRows.push(
      ...db
        .prepare(`${CONTRADICTS_BELIEFS_BASE} ORDER BY id ASC LIMIT ?`)
        .all<BeliefRow>(scopeId, MAX_PARTIAL_INDEX_ROWS),
    );
  } else {
    const referrerTargets = [...beliefAnchors.keys()].sort();
    for (const chunk of chunked(referrerTargets)) {
      const matches = chunk.map(() => "instr(metadata_json, ?) > 0").join(" OR ");
      contradictionRows.push(
        ...db
          .prepare(`${CONTRADICTS_BELIEFS_BASE} AND (${matches}) ORDER BY id ASC LIMIT ?`)
          .all<BeliefRow>(scopeId, ...chunk, MAX_PARTIAL_INDEX_ROWS),
      );
    }
  }
  for (const row of contradictionRows) {
    if (row.standing === "contested" && !contestedById.has(row.id)) {
      contestedById.set(row.id, row);
    }
  }

  // Attach the disputes discovered above to the anchors they derive from. One
  // chunked `idx_derivations_child` read resolves both partial-index slices,
  // and the scope / parent-type / anchor checks run in RAM.
  if (truncated) {
    const disputeRowsById = new Map<string, BeliefRow>();
    for (const row of contestedRows) disputeRowsById.set(row.id, row);
    for (const row of contradictionRows) disputeRowsById.set(row.id, row);
    for (const chunk of chunked([...disputeRowsById.keys()].sort())) {
      const edges = db
        .prepare(derivationsByChildSql(chunk.length))
        .all<DerivationRow>(...chunk);
      for (const edge of edges) {
        if (edge.scope_id !== scopeId || edge.parent_type !== "evidence") continue;
        if (!anchorEvidenceSet.has(edge.evidence_id)) continue;
        const row = disputeRowsById.get(edge.belief_id);
        if (!row) continue;
        hydrate([row]);
        attachAnchor(edge.belief_id, edge.evidence_id);
      }
    }
  }

  const anchorBeliefIds = [...beliefAnchors.keys()].sort();
  const anchorBeliefIdSet = new Set(anchorBeliefIds);

  const matchesQuery = (belief: ActiveBelief): boolean => {
    if (queryTokens.length === 0) return true;
    const haystack = `${belief.claimKey} ${belief.normalizedContent}`.toLowerCase();
    return queryTokens.some((token) => haystack.includes(token));
  };

  // ---- 2a. Same-claim clusters --------------------------------------------
  //
  // One bounded indexed lookup per anchor claim key that passes the query
  // gate. The keys are prioritised — contested first, then higher query-token
  // overlap, then lexicographic — and capped at `MAX_CONTESTED_CLAIM_KEYS`, so
  // a hub of thousands of distinct claim keys costs at most 64 short seeks. A
  // generic key spanning thousands of unrelated documents is then rejected as
  // "not one two-sided dispute" without hydrating its rows.
  const claimKeyCandidates = new Map<
    string,
    { claimKey: string; contested: boolean; overlap: number }
  >();
  for (const beliefId of anchorBeliefIds) {
    const belief = beliefs.get(beliefId);
    if (!belief || belief.claimKey.length === 0 || !matchesQuery(belief)) continue;
    const haystack = `${belief.claimKey} ${belief.normalizedContent}`.toLowerCase();
    const candidate = {
      claimKey: belief.claimKey,
      contested: belief.standing === "contested",
      overlap: queryTokens.filter((token) => haystack.includes(token)).length,
    };
    const existing = claimKeyCandidates.get(candidate.claimKey);
    if (
      !existing ||
      (candidate.contested && !existing.contested) ||
      (candidate.contested === existing.contested && candidate.overlap > existing.overlap)
    ) {
      claimKeyCandidates.set(candidate.claimKey, candidate);
    }
  }
  const anchorClaimKeys = [...claimKeyCandidates.values()]
    .sort((left, right) => {
      if (left.contested !== right.contested) return left.contested ? -1 : 1;
      if (left.overlap !== right.overlap) return right.overlap - left.overlap;
      if (left.claimKey === right.claimKey) return 0;
      return left.claimKey < right.claimKey ? -1 : 1;
    })
    .slice(0, MAX_CONTESTED_CLAIM_KEYS)
    .map((candidate) => candidate.claimKey);

  const clusterIds = new Map<string, readonly string[] | null>();
  for (const claimKey of anchorClaimKeys) {
    const rows = db
      .prepare(CLAIM_CLUSTER_SQL)
      .all<BeliefRow>(scopeId, claimKey, maxClusterSize + 1);
    if (rows.length > maxClusterSize) {
      clusterIds.set(claimKey, null);
      continue;
    }
    clusterIds.set(
      claimKey,
      rows.map((row) => row.id).sort(),
    );
    hydrate(rows);
  }

  // ---- 2b. Explicit `contradictsBeliefIds` peers --------------------------
  //
  // Forward references come from the anchor beliefs themselves and hydrate
  // through primary-key seeks. Reverse references are the `0b` partial-index
  // rows whose targets intersect the anchor set — the referrer pool is built
  // entirely in RAM, so the old full-scope `metadata_json LIKE ?` probe is
  // gone and no variable limit can ever be hit.
  const forwardIds = new Set<string>();
  for (const beliefId of anchorBeliefIds) {
    const belief = beliefs.get(beliefId);
    if (!belief) continue;
    for (const targetId of belief.contradicts) {
      if (targetId === beliefId || beliefs.has(targetId)) continue;
      forwardIds.add(targetId);
    }
  }
  for (const chunk of chunked([...forwardIds].sort())) {
    const rows = db.prepare(beliefByIdSql(chunk.length)).all<HydratedBeliefRow>(...chunk);
    hydrate(rows.filter((row) => isLiveBelief(row, scopeId)));
  }

  const referrersByTarget = new Map<string, Set<string>>();
  for (const row of contradictionRows) {
    const targets = parseContradicts(row.metadata_json);
    let referencesAnchor = false;
    for (const targetId of targets) {
      if (anchorBeliefIdSet.has(targetId)) referencesAnchor = true;
      if (targetId === row.id) continue;
      let referrers = referrersByTarget.get(targetId);
      if (!referrers) {
        referrers = new Set<string>();
        referrersByTarget.set(targetId, referrers);
      }
      referrers.add(row.id);
    }
    // Hydrate only the referrers that actually oppose an anchor belief.
    if (referencesAnchor) hydrate([row]);
  }

  // ---- 2c. Contested family on the same subject entity --------------------
  //
  // Two disputes about one entity can be the same live disagreement under
  // different attribute keys (`acme#revenue` vs `acme#headcount`). Only
  // `contested` beliefs join a family, the family is capped at
  // `maxClusterSize` so an entity hub cannot leak every dispute, and the
  // query-token relevance gate is applied per anchor in `opponentsOf`. The
  // `0a` partial-index rows are reused directly — no duplicate query.
  const familyPeers = new Map<string, Set<string>>();
  const contestedAnchorIds = anchorBeliefIds.filter(
    (beliefId) => beliefs.get(beliefId)?.standing === "contested",
  );
  if (contestedAnchorIds.length > 0) {
    const prefixesByAnchor = new Map<string, string>();
    for (const beliefId of contestedAnchorIds) {
      const prefix = subjectEntityPrefix(beliefs.get(beliefId)?.claimKey ?? "");
      if (prefix) prefixesByAnchor.set(beliefId, prefix);
    }

    const addFamilyPeers = (anchorId: string, peerIds: ReadonlySet<string>): void => {
      for (const peerId of peerIds) {
        if (peerId === anchorId) continue;
        if (!beliefs.has(peerId)) {
          const row = contestedById.get(peerId);
          if (!row) continue;
          hydrate([row]);
        }
        let peers = familyPeers.get(anchorId);
        if (!peers) {
          peers = new Set<string>();
          familyPeers.set(anchorId, peers);
        }
        peers.add(peerId);
      }
    };

    if (prefixesByAnchor.size > 0) {
      const byPrefix = new Map<string, Set<string>>();
      for (const row of contestedById.values()) {
        const prefix = subjectEntityPrefix(row.claim_key);
        if (!prefix) continue;
        let ids = byPrefix.get(prefix);
        if (!ids) {
          ids = new Set<string>();
          byPrefix.set(prefix, ids);
        }
        ids.add(row.id);
      }
      for (const [anchorId, prefix] of prefixesByAnchor) {
        const family = byPrefix.get(prefix);
        if (!family || family.size > maxClusterSize) continue;
        addFamilyPeers(anchorId, family);
      }
    }

    // Belief-level entity links (`entity_links.subject_type = 'belief'`).
    //
    // Only two link sets can ever matter: the anchor beliefs' own links, which
    // identify the shared entities, and the `contested` beliefs read in Step 0a,
    // which are the only rows that can join a family. Reading both in one pass
    // keyed by `subject_id` yields exactly the rows the entity-keyed fanout
    // produced *inside* the anchor entity set, while a hub entity linked to
    // thousands of ordinary beliefs is never traversed. The anchor beliefs are
    // unioned in explicitly, so an anchor whose `standing` is `contested` still
    // contributes its own links even when the Step 0a partial-index cap did not
    // admit it.
    const contestedAnchorSet = new Set(contestedAnchorIds);
    const inspectedBeliefIds = [
      ...new Set([...contestedById.keys(), ...contestedAnchorIds]),
    ].sort();
    const beliefEntityLinks: Array<{ belief_id: string; entity_id: string }> = [];
    for (const chunk of chunked(inspectedBeliefIds)) {
      beliefEntityLinks.push(
        ...db
          .prepare(
            `SELECT subject_id AS belief_id, entity_id
               FROM entity_links
              WHERE scope_id = ?
                AND subject_type = 'belief'
                AND subject_id IN (${placeholders(chunk.length)})`,
          )
          .all<{ belief_id: string; entity_id: string }>(scopeId, ...chunk),
      );
    }
    const anchorEntityIds = new Set<string>();
    for (const link of beliefEntityLinks) {
      if (contestedAnchorSet.has(link.belief_id)) anchorEntityIds.add(link.entity_id);
    }
    if (anchorEntityIds.size > 0) {
      // The exact same rows, re-keyed in RAM: entity -> the beliefs whose links
      // that entity carries inside the bounded inspected set.
      const beliefsByEntity = new Map<string, Set<string>>();
      for (const link of beliefEntityLinks) {
        if (!anchorEntityIds.has(link.entity_id)) continue;
        let ids = beliefsByEntity.get(link.entity_id);
        if (!ids) {
          ids = new Set<string>();
          beliefsByEntity.set(link.entity_id, ids);
        }
        ids.add(link.belief_id);
      }
      for (const linkedBeliefIds of beliefsByEntity.values()) {
        const family = new Set<string>();
        for (const beliefId of linkedBeliefIds) {
          if (contestedById.has(beliefId)) family.add(beliefId);
        }
        if (family.size === 0 || family.size > maxClusterSize) continue;
        for (const anchorId of contestedAnchorIds) {
          if (!linkedBeliefIds.has(anchorId)) continue;
          addFamilyPeers(anchorId, family);
        }
      }
    }
  }

  // Opposing active beliefs for one anchor belief id: the bounded same-claim
  // cluster with differing normalized content, explicit contradiction
  // references in either direction (always fire), and contested peers of the
  // same subject-entity family (gated like a claim cluster).
  const opponentsOf = (beliefId: string): string[] => {
    const belief = beliefs.get(beliefId);
    if (!belief) return [];
    const opponents = new Set<string>();
    if (belief.claimKey.length > 0 && matchesQuery(belief)) {
      const cluster = clusterIds.get(belief.claimKey);
      if (cluster) {
        for (const otherId of cluster) {
          if (otherId === beliefId) continue;
          const other = beliefs.get(otherId);
          if (other && other.normalizedContent !== belief.normalizedContent) {
            opponents.add(otherId);
          }
        }
      }
    }
    for (const linkedId of belief.contradicts) {
      if (linkedId !== beliefId && beliefs.has(linkedId)) opponents.add(linkedId);
    }
    for (const referrerId of referrersByTarget.get(beliefId) ?? []) {
      if (referrerId !== beliefId) opponents.add(referrerId);
    }
    if (matchesQuery(belief)) {
      for (const peerId of familyPeers.get(beliefId) ?? []) {
        if (peerId !== beliefId && beliefs.has(peerId)) opponents.add(peerId);
      }
    }
    return [...opponents];
  };

  const contestedBeliefIds = [...beliefAnchors.keys()]
    .filter((beliefId) => {
      const belief = beliefs.get(beliefId);
      if (!belief) return false;
      return belief.standing === "contested" || opponentsOf(beliefId).length > 0;
    })
    .sort();
  if (contestedBeliefIds.length === 0) return result;

  const opponentIds = new Set<string>();
  const opponentsByContested = new Map<string, string[]>();
  for (const beliefId of contestedBeliefIds) {
    const opponents = opponentsOf(beliefId);
    opponentsByContested.set(beliefId, opponents);
    for (const opponentId of opponents) opponentIds.add(opponentId);
  }
  if (opponentIds.size === 0) return result;

  // ---- 3. Opponent evidence and candidate state ---------------------------
  //
  // Both reads are seeks, never scope scans: `idx_derivations_child` for the
  // opponent derivations and the `evidence` primary key for the candidate
  // state, with the scope / status / expiry checks in RAM.
  const evidenceByOpponent = new Map<string, Set<string>>();
  for (const chunk of chunked([...opponentIds].sort())) {
    const opponentEdges = db
      .prepare(derivationsByChildSql(chunk.length))
      .all<DerivationRow>(...chunk);
    for (const edge of opponentEdges) {
      if (edge.scope_id !== scopeId || edge.parent_type !== "evidence") continue;
      let evidenceIds = evidenceByOpponent.get(edge.belief_id);
      if (!evidenceIds) {
        evidenceIds = new Set<string>();
        evidenceByOpponent.set(edge.belief_id, evidenceIds);
      }
      evidenceIds.add(edge.evidence_id);
    }
  }

  // HARD INVARIANT guard: candidate sibling evidence must still be active in
  // this scope. Retracted, expired or cross-scope rows are dropped here even if
  // the caller's visible set is stale.
  const candidateEvidenceIds = [
    ...new Set([...evidenceByOpponent.values()].flatMap((set) => [...set])),
  ].sort();
  const activeEvidence = new Set<string>();
  for (const chunk of chunked(candidateEvidenceIds)) {
    const rows = db.prepare(evidenceByIdSql(chunk.length)).all<EvidenceStateRow>(...chunk);
    for (const row of rows) {
      if (row.scope_id !== scopeId) continue;
      if (!isEvidenceStatusAlive(row.status) || row.expired_at !== null) continue;
      activeEvidence.add(row.id);
    }
  }

  const collected = new Map<string, Set<string>>();
  for (const beliefId of contestedBeliefIds) {
    const anchorsForBelief = beliefAnchors.get(beliefId);
    if (!anchorsForBelief) continue;
    const siblingEvidence = new Set<string>();
    for (const opponentId of opponentsByContested.get(beliefId) ?? []) {
      for (const evidenceId of evidenceByOpponent.get(opponentId) ?? []) {
        siblingEvidence.add(evidenceId);
      }
    }
    if (siblingEvidence.size === 0) continue;

    for (const anchorId of [...anchorsForBelief].sort()) {
      for (const siblingId of siblingEvidence) {
        if (siblingId === anchorId) continue;
        if (!visibleEvidenceIds.has(siblingId)) continue;
        if (!activeEvidence.has(siblingId)) continue;
        let bucket = collected.get(anchorId);
        if (!bucket) {
          bucket = new Set<string>();
          collected.set(anchorId, bucket);
        }
        bucket.add(siblingId);
      }
    }
  }

  for (const [anchorId, siblingIds] of collected) {
    if (siblingIds.size === 0) continue;
    result.set(anchorId, [...siblingIds].sort());
  }
  return result;
}

const TEXTUAL_CONTEST_CUE =
  /\b(?:disput(?:e|ed|es|ing)?|contest(?:ed|s|ing)?|contradict(?:s|ed|ing)?|conflict(?:s|ed|ing)?|controvers(?:y|ies|ial)?|disagree(?:s|d|ment)?|pass\s+or\s+fail|oppos(?:e|ed|ing)|versus|vs\.?|umstritten\w*|streit\w*|konflikt\w*|widerspruch\w*)\b/iu;
const TEXTUAL_DISPUTE_MARKER =
  /\b(?:disput(?:e|ed|es|ing)?|contest(?:ed|s|ing)?|contradict(?:s|ed|ing)?|conflict(?:s|ed|ing)?|controvers(?:y|ies|ial)?|disagree(?:s|d|ment)?|oppos(?:e|ed|ing)|side\s+[ab12]\b|umstritten\w*|streit\w*|konflikt\w*|widerspruch\w*)\b/iu;
const TEXTUAL_CONTEST_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "about", "over",
  "under", "what", "which", "who", "whom", "when", "where", "why", "how", "are",
  "was", "were", "has", "have", "had", "does", "did", "can", "could", "will",
  "would", "should", "may", "might", "its", "their", "they", "them", "there",
  "here", "than", "then", "also", "such", "been", "being", "not", "but", "all",
  "any", "each", "one", "two", "more", "most", "some", "between", "among",
  "der", "die", "das", "und", "oder", "mit", "von", "zu", "im", "am", "ist",
  "sind", "ein", "eine", "einer", "eines", "auf", "für", "über", "nicht",
]);

function textualContestTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    if (word.length < 3 || TEXTUAL_CONTEST_STOPWORDS.has(word)) continue;
    let stem = word;
    if (stem.length > 5 && stem.endsWith("ing")) stem = stem.slice(0, -3);
    else if (stem.length > 4 && stem.endsWith("ed")) stem = stem.slice(0, -2);
    else if (stem.length > 4 && stem.endsWith("es")) stem = stem.slice(0, -2);
    else if (stem.length > 3 && stem.endsWith("s")) stem = stem.slice(0, -1);
    if (stem.length > 3 && stem.endsWith("e")) stem = stem.slice(0, -1);
    if (stem.length >= 3) tokens.add(stem);
  }
  return tokens;
}

/**
 * Zero-belief textual fallback for contested-claim sibling discovery.
 *
 * When a tier carries no governed `beliefs`/`derivations` graph, an explicit
 * dispute question still needs both opposing passages in the visible window.
 * A document is a dispute participant when it carries an explicit opposition
 * marker (dispute / contested / contradict / conflict / side A-B / …); for
 * each anchor in the visible window the sibling documents share at least one
 * distinctive query token (or two anchor tokens) and are ordered by query
 * overlap then id. Purely textual, bounded, deterministic; zero LLM.
 */
const TEXTUAL_CONTEST_DOC_CACHE_LIMIT = 2048;
const textualContestDocCache = new Map<
  string,
  { tokens: Set<string>; marked: boolean }
>();

function textualContestDocInfo(text: string): { tokens: Set<string>; marked: boolean } {
  const cached = textualContestDocCache.get(text);
  if (cached !== undefined) return cached;
  const info = {
    tokens: textualContestTokens(text),
    marked: TEXTUAL_DISPUTE_MARKER.test(text),
  };
  if (textualContestDocCache.size >= TEXTUAL_CONTEST_DOC_CACHE_LIMIT) {
    const oldest = textualContestDocCache.keys().next().value;
    if (oldest !== undefined) textualContestDocCache.delete(oldest);
  }
  textualContestDocCache.set(text, info);
  return info;
}

/** True when the query text carries an explicit disputed/contested cue. */
export function queryHasTextualContestCue(queryText: string): boolean {
  return TEXTUAL_CONTEST_CUE.test(queryText);
}

export function findTextualContestedSiblingEvidence(
  docs: readonly { id: string; text: string }[],
  anchorIds: readonly string[],
  queryTokens: readonly string[],
  queryText: string,
  options: FindContestedSiblingOptions = {},
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (docs.length < 2 || anchorIds.length === 0) return result;
  const queryStemTokens = new Set(
    queryTokens
      .map((token) => [...textualContestTokens(token)][0] ?? "")
      .filter((token) => token.length >= 3),
  );
  const queryStemTokenList = [...queryStemTokens];
  const queryHasCue = TEXTUAL_CONTEST_CUE.test(queryText);
  if (!queryHasCue) return result;
  const maxClusterSize = Math.max(2, Math.floor(options.maxClusterSize ?? 4));
  const docTokens = new Map<string, Set<string>>();
  const marked = new Set<string>();
  for (const doc of docs) {
    const info = textualContestDocInfo(doc.text);
    docTokens.set(doc.id, info.tokens);
    if (info.marked) marked.add(doc.id);
  }
  if (marked.size === 0) return result;
  for (const anchorId of anchorIds) {
    const anchorTokens = docTokens.get(anchorId);
    if (!anchorTokens) continue;
    const anchorMarked = marked.has(anchorId);
    if (!anchorMarked) continue;
    const anchorTokenList = [...anchorTokens];
    const scored: Array<{ id: string; overlap: number }> = [];
    for (const doc of docs) {
      if (doc.id === anchorId) continue;
      const tokens = docTokens.get(doc.id);
      if (!tokens) continue;
      const docMarked = marked.has(doc.id);
      // A sibling must carry an opposition marker OR share both a query token
      // and a strong anchor overlap with a marked anchor.
      let queryOverlap = 0;
      for (let index = 0; index < queryStemTokenList.length; index += 1) {
        if (tokens.has(queryStemTokenList[index]!)) queryOverlap += 1;
      }
      if (!docMarked && queryOverlap === 0) continue;
      let anchorOverlap = 0;
      for (let index = 0; index < anchorTokenList.length; index += 1) {
        if (tokens.has(anchorTokenList[index]!)) anchorOverlap += 1;
      }
      if (!docMarked && !(anchorMarked && queryOverlap > 0 && anchorOverlap >= 2)) continue;
      if (queryStemTokenList.length > 0 && queryOverlap === 0) {
        if (anchorOverlap < 2) continue;
      }
      scored.push({
        id: doc.id,
        overlap: queryOverlap * 3 + anchorOverlap,
      });
    }
    if (scored.length === 0) continue;
    scored.sort(
      (left, right) =>
        right.overlap - left.overlap ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
    const siblings = scored.slice(0, maxClusterSize).map((entry) => entry.id);
    if (siblings.length > 0) result.set(anchorId, siblings);
  }
  return result;
}

/** Options for {@link protectContestedSiblings}. */
export interface ProtectContestedOptions<T> {
  /** Size of the visible top window (default 5). */
  topWindow?: number;
  /** Maximum total sibling promotions (default 2). */
  maxProtected?: number;
  /** Optional factory if a visible sibling wasn't in `orderedCandidates` yet. */
  createCandidate?: (evidenceId: string, anchorScore: number) => T | undefined;
}

/**
 * Promote the visible opposing sibling of each disputed anchor inside the top
 * window so both sides of an active dispute are surfaced.
 *
 * Rules:
 *  - Only `evidence` candidates in the top `topWindow` act as anchors.
 *  - If any sibling is already inside the top window, the dispute is already
 *    surfaced and nothing moves.
 *  - Otherwise the first sibling ranked at `index >= topWindow` is pulled up,
 *    or built with `createCandidate` when it is absent from the list.
 *  - The sibling is inserted directly after its anchor, never at index 0 and
 *    clamped to `[1, topWindow - 1]`, capped by `maxProtected`.
 *  - No duplicate ids are produced and no candidate is lost (an existing
 *    sibling is moved, never cloned).
 *
 * Always returns a fresh array; the input is never mutated.
 */
/** Options for {@link promotePriorityEvidence}. */
export interface PromotePriorityEvidenceOptions {
  /** Visible top window whose membership is protected (default 5). */
  topWindow?: number;
  /** Maximum number of missing priority ids promoted into the window (default 2). */
  maxPromoted?: number;
  /** Keep rank 0 pinned (default `true`). */
  preserveRankZero?: boolean;
  /** Ids already in the window that must not be displaced (default `priorityIds`). */
  protectIds?: readonly string[];
}

/**
 * Promote the highest-priority missing evidence ids into the top window.
 *
 * Every id in `priorityIds` that already sits inside the top window is kept.
 * For each missing priority id (in priority order, capped at `maxPromoted`),
 * the weakest non-priority slot inside the window is replaced: the promoted
 * candidate moves into that slot and the displaced candidate moves to the
 * tail. No id is invented, duplicated or lost; rank 0 stays pinned when
 * `preserveRankZero` is true; the input array is never mutated.
 */
export function promotePriorityEvidence<T extends { id: string }>(
  orderedCandidates: readonly T[],
  priorityIds: readonly string[],
  options: PromotePriorityEvidenceOptions = {},
): T[] {
  const result = [...orderedCandidates];
  if (result.length === 0 || priorityIds.length === 0) return result;
  const windowSize = Math.min(
    result.length,
    Math.max(1, Math.floor(options.topWindow ?? 5)),
  );
  const maxPromoted = Math.max(0, Math.floor(options.maxPromoted ?? 2));
  if (maxPromoted === 0 || windowSize < 2) return result;
  const preserveRankZero = options.preserveRankZero !== false;
  const protectSet = new Set(options.protectIds ?? priorityIds);
  const promotedIds = new Set<string>();
  let promoted = 0;
  for (const id of priorityIds) {
    if (promoted >= maxPromoted) break;
    if (promotedIds.has(id)) continue;
    const inWindow = result
      .slice(0, windowSize)
      .some((candidate) => candidate.id === id);
    if (inWindow) continue;
    const sourceIndex = result.findIndex((candidate) => candidate.id === id);
    if (sourceIndex < 0) continue;
    let targetIndex = -1;
    const firstReplaceable = preserveRankZero ? 1 : 0;
    for (let index = windowSize - 1; index >= firstReplaceable; index -= 1) {
      const candidate = result[index];
      if (!candidate) continue;
      if (protectSet.has(candidate.id) || promotedIds.has(candidate.id)) continue;
      targetIndex = index;
      break;
    }
    if (targetIndex < 0) continue;
    const [promotedCandidate] = result.splice(sourceIndex, 1);
    if (!promotedCandidate) continue;
    const [displaced] = result.splice(targetIndex, 1, promotedCandidate);
    if (displaced) result.push(displaced);
    promotedIds.add(id);
    promoted += 1;
  }
  return result;
}

export function protectContestedSiblings<
  T extends { id: string; type: "evidence" | "belief"; score: number },
>(
  orderedCandidates: readonly T[],
  siblingMap: ReadonlyMap<string, readonly string[]>,
  options: ProtectContestedOptions<T> = {},
): T[] {
  const result = [...orderedCandidates];
  if (siblingMap.size === 0 || result.length === 0) return result;

  const topWindow = Math.max(1, Math.floor(options.topWindow ?? 5));
  const maxProtected = Math.max(0, Math.floor(options.maxProtected ?? 2));
  if (maxProtected === 0 || topWindow < 2) return result;

  // Snapshot the anchors from the original ordering: only visible evidence
  // items in the top window can pull in a sibling.
  const anchorIds = orderedCandidates
    .slice(0, topWindow)
    .filter((candidate) => candidate.type === "evidence")
    .map((candidate) => candidate.id);

  let promotions = 0;
  for (const anchorId of anchorIds) {
    if (promotions >= maxProtected) break;

    const siblings = siblingMap.get(anchorId);
    if (!siblings || siblings.length === 0) continue;

    const anchorIndex = result.findIndex((candidate) => candidate.id === anchorId);
    if (anchorIndex < 0 || anchorIndex >= topWindow) continue;

    const visibleTop = new Set(result.slice(0, topWindow).map((candidate) => candidate.id));
    if (siblings.some((siblingId) => siblingId !== anchorId && visibleTop.has(siblingId))) {
      continue;
    }

    const anchor = result[anchorIndex];
    if (!anchor) continue;

    let promoteIndex = -1;
    let constructed: T | undefined;
    for (const siblingId of siblings) {
      if (siblingId === anchorId) continue;
      const existingIndex = result.findIndex((candidate) => candidate.id === siblingId);
      if (existingIndex >= topWindow) {
        promoteIndex = existingIndex;
        break;
      }
      if (existingIndex === -1 && options.createCandidate) {
        const candidate = options.createCandidate(siblingId, anchor.score * 0.96);
        if (candidate && !result.some((entry) => entry.id === candidate.id)) {
          constructed = candidate;
          break;
        }
      }
    }
    if (promoteIndex === -1 && !constructed) continue;

    const insertAt = Math.min(Math.max(anchorIndex + 1, 1), topWindow - 1);
    if (insertAt < 1 || insertAt > topWindow - 1) continue;

    if (constructed) {
      result.splice(insertAt, 0, constructed);
    } else {
      const [moved] = result.splice(promoteIndex, 1);
      if (!moved) continue;
      result.splice(insertAt, 0, moved);
    }
    promotions += 1;
  }

  return result;
}
