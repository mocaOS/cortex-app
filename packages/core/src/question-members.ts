/**
 * Spec 27 §92 — resolve a question section's declared claim keys against live
 * accepted beliefs at `now`, without writing to the graph.
 *
 * A section is `ready` only when every declared key has live rows, all live
 * rows are `accepted` with one normalized value, and no explicit contradiction
 * links a member to another live belief. Contested standing, diverging values
 * or `contradictsBeliefIds` yield `contested`; a missing or not-yet-accepted
 * key yields `unknown`. Reads seek `(scope_id, claim_key, seq)`, enforce the
 * valid/expiry/recorded clocks against `now`, and cap at 64 rows per key.
 */

import type { CortexEngine } from "./engine.ts";

const MAX_ROWS_PER_KEY = 64;

interface MemberRow {
  id: string; standing: string;
  normalized_content: string; metadata_json: string | null;
}

interface BeliefStateRow {
  id: string; scope_id: string; standing: string;
  expired_at: number | null; valid_at: number | null;
  invalid_at: number | null; recorded_at: number;
}

const KEY_ROWS_SQL = `SELECT id, standing, normalized_content, metadata_json
  FROM beliefs
  WHERE scope_id = ? AND claim_key = ?
    AND standing NOT IN ('retracted', 'superseded')
    AND (expired_at IS NULL OR expired_at > ?)
    AND (valid_at IS NULL OR valid_at <= ?)
    AND (invalid_at IS NULL OR invalid_at > ?)
    AND recorded_at <= ?
  ORDER BY seq ASC
  LIMIT ?`;

const REFERENCED_ROWS_SQL = (count: number): string =>
  `SELECT id, scope_id, standing, expired_at, valid_at, invalid_at, recorded_at
     FROM beliefs
    WHERE scope_id = ? AND id IN (${Array.from({ length: count }, () => "?").join(", ")})`;

const REVERSE_REFERENCES_SQL = `SELECT id, standing, metadata_json
  FROM beliefs
  WHERE scope_id = ?
    AND metadata_json IS NOT NULL
    AND instr(metadata_json, 'contradictsBeliefIds') > 0
    AND standing NOT IN ('retracted', 'superseded')
    AND (expired_at IS NULL OR expired_at > ?)
    AND (valid_at IS NULL OR valid_at <= ?)
    AND (invalid_at IS NULL OR invalid_at > ?)
    AND recorded_at <= ?
  ORDER BY id ASC
  LIMIT ?`;

function parseContradicts(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const ids = (JSON.parse(raw) as { contradictsBeliefIds?: unknown } | null)
      ?.contradictsBeliefIds;
    return Array.isArray(ids) ? ids.filter((v: unknown): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function isLiveAt(row: BeliefStateRow, scopeId: string, now: number): boolean {
  return (
    row.scope_id === scopeId &&
    row.standing !== "retracted" &&
    row.standing !== "superseded" &&
    (row.expired_at === null || row.expired_at > now) &&
    (row.valid_at === null || row.valid_at <= now) &&
    (row.invalid_at === null || row.invalid_at > now) &&
    row.recorded_at <= now
  );
}

export function questionMembers(
  engine: CortexEngine,
  scopeId: string,
  claimKeys: readonly string[],
  now: number,
): { status: "ready" | "unknown" | "contested"; beliefIds: string[] } {
  const at = Number.isFinite(now) ? now : engine.now();
  const keys = [...new Set(claimKeys)];
  if (keys.length === 0) return { status: "unknown", beliefIds: [] };

  const gateway = engine.writeGateway;
  const beliefIds: string[] = [];
  const liveIds: string[] = [];
  const loaded = new Map<string, MemberRow>();
  let allQualified = true;
  let conflict = false;
  let missingAny = false;

  for (const key of keys) {
    const rows = gateway.all<MemberRow>(KEY_ROWS_SQL, [scopeId, key, at, at, at, at, MAX_ROWS_PER_KEY]);
    if (rows.length === 0) {
      missingAny = true;
      allQualified = false;
      continue;
    }
    const contents = new Set<string>();
    let allAccepted = true;
    let keyConflict = false;
    for (const row of rows) {
      loaded.set(row.id, row);
      liveIds.push(row.id);
      contents.add(row.normalized_content);
      if (row.standing === "contested") keyConflict = true;
      if (row.standing !== "accepted") allAccepted = false;
    }
    if (contents.size > 1) keyConflict = true;
    if (keyConflict) conflict = true;
    if (!allAccepted || keyConflict) {
      allQualified = false;
      continue;
    }
    for (const row of rows) beliefIds.push(row.id);
  }

  if (missingAny) return { status: "unknown", beliefIds: [] };
  if (conflict) return { status: "contested", beliefIds: liveIds };
  if (!allQualified) return { status: "unknown", beliefIds: [] };

  const memberIds = new Set(beliefIds);
  const externalRefs = new Set<string>();
  for (const row of loaded.values()) {
    for (const ref of parseContradicts(row.metadata_json)) {
      if (memberIds.has(ref)) conflict = true;
      else externalRefs.add(ref);
    }
  }
  const refs = [...externalRefs].slice(0, MAX_ROWS_PER_KEY);
  if (refs.length > 0 && !conflict) {
    const referenced = gateway.all<BeliefStateRow>(REFERENCED_ROWS_SQL(refs.length), [scopeId, ...refs]);
    if (referenced.some((row) => isLiveAt(row, scopeId, at))) conflict = true;
  }
  if (!conflict) {
    const referrers = gateway.all<Pick<MemberRow, "metadata_json">>(REVERSE_REFERENCES_SQL, [scopeId, at, at, at, at, MAX_ROWS_PER_KEY]);
    for (const row of referrers) {
      if (parseContradicts(row.metadata_json).some((ref) => memberIds.has(ref))) {
        conflict = true;
        break;
      }
    }
  }
  if (conflict) return { status: "contested", beliefIds: liveIds };
  return { status: "ready", beliefIds };
}
