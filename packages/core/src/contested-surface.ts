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

/** One anchor evidence id and the visible opposing evidence ids behind it. */
export interface ContestedSiblingMatch {
  anchorEvidenceId: string;
  siblingEvidenceIds: string[];
}

interface BeliefRow {
  id: string;
  claim_key: string;
  normalized_content: string;
  standing: string;
  metadata_json: string | null;
}

/** A belief row joined to the anchor evidence id that derived it. */
interface AnchorBeliefRow extends BeliefRow {
  evidence_id: string;
}

interface DerivationRow {
  belief_id: string;
  evidence_id: string;
}

interface IdRow {
  id: string;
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

/** Escape `LIKE` metacharacters so a belief id is matched literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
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

  // ---- 1. Anchor-local belief discovery -----------------------------------
  //
  // Only beliefs actually derived from the requested anchors can start a
  // dispute for this recall. The lookup rides `idx_derivations_parent` plus the
  // `beliefs` primary key, so it is proportional to the anchor count rather
  // than the number of active beliefs in the scope. When nothing is derived
  // from the anchors this returns before any scope-wide belief query runs.
  const anchorRows = db
    .prepare(
      `SELECT DISTINCT b.id AS id,
              b.claim_key AS claim_key,
              b.normalized_content AS normalized_content,
              b.standing AS standing,
              b.metadata_json AS metadata_json,
              d.parent_id AS evidence_id
         FROM derivations d
         JOIN beliefs b ON b.id = d.child_id
        WHERE d.parent_type = 'evidence'
          AND d.scope_id = ?
          AND d.parent_id IN (${placeholders(anchors.length)})
          AND b.scope_id = ?
          AND b.standing NOT IN ('retracted', 'superseded')
          AND b.expired_at IS NULL
        ORDER BY id ASC`,
    )
    .all<AnchorBeliefRow>(scopeId, ...anchors, scopeId);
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

  for (const row of anchorRows) {
    hydrate([row]);
    let anchorSet = beliefAnchors.get(row.id);
    if (!anchorSet) {
      anchorSet = new Set<string>();
      beliefAnchors.set(row.id, anchorSet);
    }
    anchorSet.add(row.evidence_id);
  }
  const anchorBeliefIds = [...beliefAnchors.keys()].sort();

  // ---- 2a. Same-claim clusters --------------------------------------------
  //
  // One bounded indexed lookup per anchor claim key. A generic key spanning
  // thousands of unrelated documents costs a short `LIMIT`ed scan and is then
  // rejected as "not one two-sided dispute" without hydrating its rows.
  const clusterIds = new Map<string, readonly string[] | null>();
  const anchorClaimKeys = new Set<string>();
  for (const beliefId of anchorBeliefIds) {
    const belief = beliefs.get(beliefId);
    if (belief && belief.claimKey.length > 0) anchorClaimKeys.add(belief.claimKey);
  }
  for (const claimKey of anchorClaimKeys) {
    const rows = db
      .prepare(
        `SELECT id, claim_key, normalized_content, standing, metadata_json
           FROM beliefs
          WHERE scope_id = ?
            AND claim_key = ?
            AND standing NOT IN ('retracted', 'superseded')
            AND expired_at IS NULL
          ORDER BY id ASC
          LIMIT ?`,
      )
      .all<BeliefRow>(scopeId, claimKey, maxClusterSize + 1);
    if (rows.length > maxClusterSize) {
      clusterIds.set(claimKey, null);
      continue;
    }
    clusterIds.set(
      claimKey,
      rows.map((row) => row.id),
    );
    hydrate(rows);
  }

  // ---- 2b. Explicit `contradictsBeliefIds` peers --------------------------
  //
  // Forward references come from the anchor beliefs themselves. Reverse
  // references need one metadata probe bounded to the anchor belief ids and to
  // this scope (no JSON parsing happens unless the id really occurs).
  const forwardIds = new Set<string>();
  for (const beliefId of anchorBeliefIds) {
    const belief = beliefs.get(beliefId);
    if (!belief) continue;
    for (const targetId of belief.contradicts) {
      if (targetId === beliefId || beliefs.has(targetId)) continue;
      forwardIds.add(targetId);
    }
  }
  if (forwardIds.size > 0) {
    const ids = [...forwardIds].sort();
    hydrate(
      db
        .prepare(
          `SELECT id, claim_key, normalized_content, standing, metadata_json
             FROM beliefs
            WHERE scope_id = ?
              AND id IN (${placeholders(ids.length)})
              AND standing NOT IN ('retracted', 'superseded')
              AND expired_at IS NULL
            ORDER BY id ASC`,
        )
        .all<BeliefRow>(scopeId, ...ids),
    );
  }

  const referrersByTarget = new Map<string, Set<string>>();
  const reversePatterns = anchorBeliefIds.map((id) => `%"${escapeLike(id)}"%`);
  const referrerRows = db
    .prepare(
      `SELECT id, claim_key, normalized_content, standing, metadata_json
         FROM beliefs
        WHERE scope_id = ?
          AND standing NOT IN ('retracted', 'superseded')
          AND expired_at IS NULL
          AND metadata_json IS NOT NULL
          AND (${reversePatterns.map(() => "metadata_json LIKE ? ESCAPE '\\'").join(" OR ")})
        ORDER BY id ASC`,
    )
    .all<BeliefRow>(scopeId, ...reversePatterns);
  hydrate(referrerRows);
  for (const row of referrerRows) {
    const referrer = beliefs.get(row.id);
    if (!referrer) continue;
    for (const targetId of referrer.contradicts) {
      if (targetId === row.id) continue;
      let referrers = referrersByTarget.get(targetId);
      if (!referrers) {
        referrers = new Set<string>();
        referrersByTarget.set(targetId, referrers);
      }
      referrers.add(row.id);
    }
  }

  // ---- 2c. Contested family on the same subject entity --------------------
  //
  // Two disputes about one entity can be the same live disagreement under
  // different attribute keys (`acme#revenue` vs `acme#headcount`). Only
  // `contested` beliefs join a family, the family is capped at
  // `maxClusterSize` so an entity hub cannot leak every dispute, and the
  // query-token relevance gate is applied per anchor in `opponentsOf`.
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

    const contestedRows = db
      .prepare(
        `SELECT id, claim_key, normalized_content, standing, metadata_json
           FROM beliefs
          WHERE scope_id = ?
            AND standing = 'contested'
            AND expired_at IS NULL
          ORDER BY id ASC`,
      )
      .all<BeliefRow>(scopeId);
    const contestedById = new Map<string, BeliefRow>();
    for (const row of contestedRows) contestedById.set(row.id, row);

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
      for (const row of contestedRows) {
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
    const anchorEntityRows = db
      .prepare(
        `SELECT DISTINCT entity_id
           FROM entity_links
          WHERE scope_id = ?
            AND subject_type = 'belief'
            AND subject_id IN (${placeholders(contestedAnchorIds.length)})`,
      )
      .all<{ entity_id: string }>(scopeId, ...contestedAnchorIds);
    const anchorEntityIds = [...new Set(anchorEntityRows.map((row) => row.entity_id))].sort();
    if (anchorEntityIds.length > 0) {
      const links = db
        .prepare(
          `SELECT subject_id AS belief_id, entity_id
             FROM entity_links
            WHERE scope_id = ?
              AND subject_type = 'belief'
              AND entity_id IN (${placeholders(anchorEntityIds.length)})`,
        )
        .all<{ belief_id: string; entity_id: string }>(scopeId, ...anchorEntityIds);
      const beliefsByEntity = new Map<string, Set<string>>();
      for (const link of links) {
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

  const matchesQuery = (belief: ActiveBelief): boolean => {
    if (queryTokens.length === 0) return true;
    const haystack = `${belief.claimKey} ${belief.normalizedContent}`.toLowerCase();
    return queryTokens.some((token) => haystack.includes(token));
  };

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

  const opponentList = [...opponentIds].sort();
  const opponentEdges = db
    .prepare(
      `SELECT DISTINCT d.child_id AS belief_id, d.parent_id AS evidence_id
         FROM derivations d
        WHERE d.parent_type = 'evidence'
          AND d.scope_id = ?
          AND d.child_id IN (${placeholders(opponentList.length)})`,
    )
    .all<DerivationRow>(scopeId, ...opponentList);

  const evidenceByOpponent = new Map<string, Set<string>>();
  for (const edge of opponentEdges) {
    let evidenceIds = evidenceByOpponent.get(edge.belief_id);
    if (!evidenceIds) {
      evidenceIds = new Set<string>();
      evidenceByOpponent.set(edge.belief_id, evidenceIds);
    }
    evidenceIds.add(edge.evidence_id);
  }

  // HARD INVARIANT guard: candidate sibling evidence must still be active in
  // this scope. Retracted, expired or cross-scope rows are dropped here even if
  // the caller's visible set is stale.
  const candidateEvidenceIds = [...new Set([...evidenceByOpponent.values()].flatMap((s) => [...s]))].sort();
  const activeEvidence = new Set<string>();
  if (candidateEvidenceIds.length > 0) {
    const rows = db
      .prepare(
        `SELECT id
           FROM evidence
          WHERE scope_id = ?
            AND status = 'active'
            AND expired_at IS NULL
            AND id IN (${placeholders(candidateEvidenceIds.length)})`,
      )
      .all<IdRow>(scopeId, ...candidateEvidenceIds);
    for (const row of rows) activeEvidence.add(row.id);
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
