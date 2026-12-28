/** Spec 27 §92 — question preview: membership watermark, validity deadlines, stored-fingerprint comparison. Reads are synchronous and write nothing. */
import { canonicalize, normalizeClaimValueKey, normalizeValueKey, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import { questionMembers } from "./question-members.ts";
import type { QuestionDefinition, QuestionPreview } from "./question-definition.ts";
import { REMOVE_SECTION_REASON_PREFIX, sectionClaimKey } from "./knowledge-pages.ts";
import { CortexError, isEvidenceStatusAlive } from "./types.ts";
export type QuestionMemberStatus = "ready" | "unknown" | "contested";
export interface QuestionMemberState { status: QuestionMemberStatus; beliefIds: string[]; fingerprint: string; }
export interface QuestionInspection extends QuestionPreview {
  definition: QuestionDefinition;
  members: Record<string, QuestionMemberState>;
  storedSections?: Map<string, { section_key: string; fingerprint: string; belief_id: string | null }>;
}
interface QuestionRow { scope_id: string; slug: string; definition_json: string; revision: string; created_by: string; }
interface StoredSectionRow { section_key: string; fingerprint: string; belief_id: string | null; }
type Row = Record<string, unknown>;
type SectionDef = QuestionDefinition["sections"][number];
type DeadlineState = { expired: boolean; notYetValid: boolean; invalid: boolean };
const STATUSES = new Set<string>(["ready", "unknown", "contested"]);
function fail(code: string, message: string, details?: Record<string, unknown>): never { throw new CortexError(code, message, details); }
function hasTable(engine: CortexEngine, name: string): boolean { return Boolean(engine.writeGateway.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name])); }
function loadQuestionRow(engine: CortexEngine, scopeId: string, slug: string): QuestionRow {
  if (!hasTable(engine, "learning_questions")) fail("question.not_found", "learning question was not found", { scopeId, slug });
  const row = engine.writeGateway.get<QuestionRow>("SELECT scope_id, slug, definition_json, revision, created_by FROM learning_questions WHERE scope_id = ? AND slug = ?", [scopeId, slug]);
  if (!row) fail("question.not_found", "learning question was not found", { scopeId, slug });
  return row;
}
function parseDefinition(row: QuestionRow): QuestionDefinition {
  let parsed: unknown; try { parsed = JSON.parse(row.definition_json); } catch { fail("question.invalid_definition", "stored question definition is not valid JSON", { slug: row.slug }); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("question.invalid_definition", "stored question definition must be an object", { slug: row.slug });
  const def = parsed as QuestionDefinition;
  if (typeof def.scopeId !== "string" || typeof def.slug !== "string" || typeof def.title !== "string" || typeof def.question !== "string" || !Array.isArray(def.sections)) fail("question.invalid_definition", "stored question definition is incomplete", { slug: row.slug });
  return def;
}
export function loadQuestionDefinition(engine: CortexEngine, scopeId: string, slug: string): QuestionDefinition { return parseDefinition(loadQuestionRow(engine, scopeId, slug)); }
function loadStoredSections(engine: CortexEngine, scopeId: string, slug: string): Map<string, StoredSectionRow> {
  const stored = new Map<string, StoredSectionRow>(); if (!hasTable(engine, "learning_sections")) return stored;
  for (const row of engine.writeGateway.all<StoredSectionRow>("SELECT section_key, fingerprint, belief_id FROM learning_sections WHERE scope_id = ? AND slug = ?", [scopeId, slug])) stored.set(row.section_key, row);
  return stored;
}
function removedByTombstone(
  engine: CortexEngine,
  scopeId: string,
  claimKey: string,
  rows: readonly { id: string; content: string }[],
): boolean {
  const gateway = engine.writeGateway;
  for (const row of rows) {
    const claimTombstone = gateway.findTombstone(
      scopeId,
      normalizeClaimValueKey(claimKey, row.content),
    );
    if (claimTombstone?.reason?.startsWith(REMOVE_SECTION_REASON_PREFIX)) return true;
    const contentTombstone = gateway.findTombstone(scopeId, normalizeValueKey(row.content));
    if (contentTombstone?.reason?.startsWith(REMOVE_SECTION_REASON_PREFIX)) return true;
    const targetTombstone = gateway.tombstoneForTarget(scopeId, row.id);
    if (targetTombstone?.reason?.startsWith(REMOVE_SECTION_REASON_PREFIX)) return true;
  }
  return false;
}
function removedSectionHistory(
  engine: CortexEngine,
  scopeId: string,
  claimKey: string,
): boolean {
  const rows = engine.writeGateway.all<{ id: string; content: string }>(
    "SELECT id, content FROM beliefs WHERE scope_id = ? AND claim_key = ? ORDER BY seq DESC, id DESC LIMIT 64",
    [scopeId, claimKey],
  );
  return removedByTombstone(engine, scopeId, claimKey, rows);
}
/** True when one managed page section was intentionally removed with remove_section(). */
export function isSectionIntentionallyRemoved(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  sectionKey: string,
): boolean {
  const claimKey = sectionClaimKey(slug, sectionKey);
  const gateway = engine.writeGateway;
  const live = gateway.get<{ id: string }>(
    `SELECT id FROM beliefs
     WHERE scope_id = ? AND claim_key = ?
       AND standing NOT IN ('retracted', 'superseded') AND expired_at IS NULL
     LIMIT 1`,
    [scopeId, claimKey],
  );
  if (live) return false;
  return removedSectionHistory(engine, scopeId, claimKey);
}
function normalizeMember(raw: unknown, sectionKey: string): Partial<QuestionMemberState> | undefined {
  if (Array.isArray(raw)) return raw.every((item): item is string => typeof item === "string") ? { status: raw.length > 0 ? "ready" : "unknown", beliefIds: [...raw] } : undefined;
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Row, membersField = record["members"];
  const nested = record[sectionKey] ?? (membersField && typeof membersField === "object" && !Array.isArray(membersField) ? (membersField as Row)[sectionKey] : undefined);
  if (nested !== undefined && nested !== raw && typeof nested === "object") { const inner = normalizeMember(nested, sectionKey); if (inner) return inner; }
  if (typeof record["status"] !== "string" || !STATUSES.has(record["status"]) || !Array.isArray(record["beliefIds"]) || !record["beliefIds"].every((id) => typeof id === "string")) return undefined;
  return { status: record["status"] as QuestionMemberStatus, beliefIds: record["beliefIds"] as string[], ...(typeof record["fingerprint"] === "string" ? { fingerprint: record["fingerprint"] } : {}) };
}
function observeKey(scopeId: string, slug: string): string {
  return `${scopeId}\u0000${slug}`;
}
const OBSERVED_SECTIONS = new WeakMap<
  CortexEngine,
  Map<string, Record<string, string>>
>();
/** Records read-served active section fingerprints in memory only (zero SQL). */
export function noteObservedQuestionSections(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  fingerprints: Record<string, string>,
): void {
  let perEngine = OBSERVED_SECTIONS.get(engine);
  if (!perEngine) {
    perEngine = new Map();
    OBSERVED_SECTIONS.set(engine, perEngine);
  }
  const current = perEngine.get(observeKey(scopeId, slug)) ?? {};
  perEngine.set(observeKey(scopeId, slug), { ...current, ...fingerprints });
}
function observedQuestionSections(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): Record<string, string> {
  return OBSERVED_SECTIONS.get(engine)?.get(observeKey(scopeId, slug)) ?? {};
}
export function hasObservedQuestionSection(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  sectionKey: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(
    observedQuestionSections(engine, scopeId, slug),
    sectionKey,
  );
}
/** Drop in-memory read observations before publication (zero SQL). */
export function clearObservedQuestionSections(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): Record<string, string> {
  const perEngine = OBSERVED_SECTIONS.get(engine);
  if (!perEngine) return {};
  const key = observeKey(scopeId, slug);
  const previous = perEngine.get(key) ?? {};
  perEngine.delete(key);
  return previous;
}

const DIRTY_PREVIEW_REVISIONS = new WeakMap<CortexEngine, Map<string, string[]>>();
/** Remember a dirty manual preview revision in memory (zero SQL). */
export function noteDirtyQuestionPreview(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  revision: string,
): void {
  let perEngine = DIRTY_PREVIEW_REVISIONS.get(engine);
  if (!perEngine) {
    perEngine = new Map();
    DIRTY_PREVIEW_REVISIONS.set(engine, perEngine);
  }
  const key = observeKey(scopeId, slug);
  const revisions = perEngine.get(key) ?? [];
  if (!revisions.includes(revision)) revisions.push(revision);
  while (revisions.length > 64) revisions.shift();
  perEngine.set(key, revisions);
}
export function isDirtyQuestionPreview(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  revision: string,
): boolean {
  return DIRTY_PREVIEW_REVISIONS.get(engine)?.get(observeKey(scopeId, slug))?.includes(revision) ?? false;
}

function hasLiveSupport(engine: CortexEngine, beliefId: string, now: number): boolean {
  const edges = engine.writeGateway.all<{ parent_type: string; parent_id: string }>("SELECT parent_type, parent_id FROM derivations WHERE child_id = ? ORDER BY parent_type, parent_id", [beliefId]);
  if (edges.length === 0) return false;
  for (const edge of edges) {
    if (edge.parent_type === "evidence") {
      const ev = engine.writeGateway.get<{ status: string; expired_at: number | null }>("SELECT status, expired_at FROM evidence WHERE id = ?", [edge.parent_id]);
      if (!ev || !isEvidenceStatusAlive(ev.status) || (ev.expired_at !== null && ev.expired_at <= now)) return false;
    } else {
      const parent = engine.writeGateway.get<{ standing: string; expired_at: number | null; superseded_by: string | null }>("SELECT standing, expired_at, superseded_by FROM beliefs WHERE id = ?", [edge.parent_id]);
      if (!parent || parent.standing === "retracted" || parent.standing === "superseded" || Boolean(parent.superseded_by) || (parent.expired_at !== null && parent.expired_at <= now)) return false;
    }
  }
  return true;
}
function fallbackMembers(engine: CortexEngine, definition: QuestionDefinition, section: SectionDef): { status: QuestionMemberStatus; beliefIds: string[] } {
  const now = engine.now();
  const claimKeys = [...new Set(section.claimKeys)].filter((key) => typeof key === "string" && key.length > 0);
  const beliefIds: string[] = [];
  let contested = false, covered = claimKeys.length > 0;
  for (const claimKey of claimKeys) {
    const rows = engine.writeGateway.all<{ id: string; standing: string; valid_at: number | null; invalid_at: number | null; expired_at: number | null; superseded_by: string | null }>(
      "SELECT id, standing, valid_at, invalid_at, expired_at, superseded_by FROM beliefs WHERE scope_id = ? AND claim_key = ? ORDER BY seq ASC, id ASC", [definition.scopeId, claimKey]);
    let keyAccepted = false;
    for (const row of rows) {
      const live = (row.expired_at === null || row.expired_at > now) && (row.invalid_at === null || row.invalid_at > now) && (row.valid_at === null || row.valid_at <= now);
      if (!live) continue;
      if (row.standing === "contested") { contested = true; continue; }
      if (row.standing === "accepted" && !row.superseded_by && hasLiveSupport(engine, row.id, now)) { beliefIds.push(row.id); keyAccepted = true; }
    }
    if (!keyAccepted) covered = false;
  }
  const unique = [...new Set(beliefIds)].sort();
  return { status: contested ? "contested" : covered && unique.length > 0 ? "ready" : "unknown", beliefIds: unique };
}
function deadlines(row: Row | undefined, now: number): DeadlineState {
  const num = (key: string): number | null => typeof row?.[key] === "number" ? row?.[key] as number : null;
  const expiredAt = num("expired_at"), validAt = num("valid_at"), invalidAt = num("invalid_at");
  return { expired: expiredAt !== null && expiredAt <= now, notYetValid: validAt !== null && validAt > now, invalid: invalidAt !== null && invalidAt <= now };
}
function parentDigest(
  engine: CortexEngine,
  scopeId: string,
  childIds: string[],
  now: number,
  parentCache?: Map<string, Row | null>,
): Row[] {
  const out: Row[] = [];
  for (const childId of [...new Set(childIds)].sort()) {
    for (const edge of engine.writeGateway.all<{ parent_type: string; parent_id: string; edge_strength: string; created_at: number; attached_after_sign: number }>(
      "SELECT parent_type, parent_id, edge_strength, created_at, attached_after_sign FROM derivations WHERE child_id = ? AND scope_id = ? ORDER BY parent_type, parent_id, edge_strength", [childId, scopeId])) {
      const cacheKey = `${edge.parent_type}\u0000${edge.parent_id}`;
      let parent: Row | undefined;
      if (parentCache?.has(cacheKey)) {
        parent = parentCache.get(cacheKey) ?? undefined;
      } else {
        parent = edge.parent_type === "evidence"
          ? engine.writeGateway.get<Row>(
              "SELECT id, scope_id, status, content_hash, valid_at, expired_at, seq FROM evidence WHERE id = ? AND scope_id = ?",
              [edge.parent_id, scopeId],
            )
          : engine.writeGateway.get<Row>(
              "SELECT id, scope_id, claim_key, standing, content_hash, normalized_content, valid_at, invalid_at, recorded_at, expired_at, seq FROM beliefs WHERE id = ? AND scope_id = ?",
              [edge.parent_id, scopeId],
            );
        parentCache?.set(cacheKey, parent ?? null);
      }
      out.push({ childId, edge, parent: parent ?? null, deadlines: deadlines(parent, now) });
    }
  }
  return out;
}
function sectionPublication(rows: readonly Row[]): { id: string; digest: string } {
  const live = rows.filter((row) => row["standing"] !== "retracted" && row["standing"] !== "superseded");
  const id = live.length > 0 ? String(live[live.length - 1]?.["id"] ?? "") : "";
  const digest = sha256Hex(canonicalize(rows.map((row) => [
    row["id"] ?? null, row["seq"] ?? null, row["standing"] ?? null,
    row["content_hash"] ?? null, row["metadata_json"] ?? null,
  ])));
  return { id, digest };
}
function loadPageSectionRows(engine: CortexEngine, scopeId: string, claimKey: string): Row[] {
  return engine.writeGateway.all<Row>(
    "SELECT id, seq, standing, content_hash, metadata_json, expired_at FROM beliefs WHERE scope_id = ? AND claim_key = ? ORDER BY seq ASC, id ASC",
    [scopeId, claimKey],
  );
}
function loadClaimRows(
  engine: CortexEngine,
  scopeId: string,
  claimKey: string,
  cache?: Map<string, Row[]>,
): Row[] {
  const cached = cache?.get(claimKey);
  if (cached) return cached;
  const rows = engine.writeGateway.all<Row>(
    "SELECT id, scope_id, claim_key, standing, content_hash, normalized_content, valid_at, invalid_at, recorded_at, expired_at, seq FROM beliefs WHERE scope_id = ? AND claim_key = ? ORDER BY seq ASC, id ASC",
    [scopeId, claimKey],
  );
  cache?.set(claimKey, rows);
  return rows;
}
function sectionFingerprint(
  engine: CortexEngine,
  scopeId: string,
  definition: QuestionDefinition,
  section: SectionDef,
  member: { status: QuestionMemberStatus; beliefIds: string[]; siblingFingerprint?: string },
  claimRowsCache?: Map<string, Row[]>,
  parentCache?: Map<string, Row | null>,
  scopePolicy?: Row | null,
): string {
  const now = engine.now();
  const claimKeys = [...new Set(section.claimKeys)].sort();
  const memberIds = [...new Set(member.beliefIds)].sort();
  const beliefs = new Map<string, Row>();
  for (const claimKey of claimKeys) for (const row of loadClaimRows(engine, scopeId, claimKey, claimRowsCache)) if (typeof row["id"] === "string") beliefs.set(row["id"], row);
  for (const id of memberIds) {
    if (beliefs.has(id)) continue;
    const row = engine.writeGateway.get<Row>(
      "SELECT id, scope_id, claim_key, standing, content_hash, normalized_content, valid_at, invalid_at, recorded_at, expired_at, seq FROM beliefs WHERE id = ? AND scope_id = ?",
      [id, scopeId],
    );
    if (row && typeof row["id"] === "string") beliefs.set(row["id"], row);
  }
  const beliefRows = [...beliefs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);
  const standing = beliefRows.map((row) => ({ row, deadlines: deadlines(row, now) }));
  const memberParentRefs = parentDigest(engine, scopeId, memberIds, now, parentCache);
  const watermark = Math.max(0, ...beliefRows.map((row) => typeof row["seq"] === "number" ? row["seq"] : 0));
  const policy = scopePolicy === undefined ? (engine.getScope(scopeId) ?? null) : scopePolicy;
  return sha256Hex(canonicalize({
    v: 1, definition, section: { sectionKey: section.sectionKey, heading: section.heading, claimKeys },
    membership: { status: member.status, beliefIds: memberIds, siblingFingerprint: member.siblingFingerprint ?? null },
    standing, policy, parentRefs: memberParentRefs, coverage: { watermark },
  }));
}
export function inspectQuestion(engine: CortexEngine, scopeId: string, slug: string): QuestionInspection {
  const row = loadQuestionRow(engine, scopeId, slug), definition = parseDefinition(row), stored = loadStoredSections(engine, scopeId, slug);
  const observed = observedQuestionSections(engine, scopeId, slug);
  const members: Record<string, QuestionMemberState> = {}, changed: string[] = [];
  const publications: Record<string, { id: string; digest: string }> = {};
  const removedSections = new Set<string>();
  // Snapshot-scoped reuse only: shared claim keys and parents are read once
  // per inspection; nothing survives the call, so no stale cache can form.
  const claimRowsCache = new Map<string, Row[]>();
  const parentCache = new Map<string, Row | null>();
  const scopePolicy = (engine.getScope(scopeId) ?? null) as unknown as Row | null;
  for (const section of definition.sections) {
    const base = questionMembers(engine, scopeId, section.claimKeys, engine.now()) as { status: QuestionMemberStatus; beliefIds: string[] };
    const beliefIds = [...new Set(base.beliefIds ?? [])].sort(), status = base.status ?? "unknown";
    const fingerprint = sectionFingerprint(engine, scopeId, definition, section, { status, beliefIds }, claimRowsCache, parentCache, scopePolicy);
    const pageClaimKey = sectionClaimKey(slug, section.sectionKey);
    const pageRows = loadPageSectionRows(engine, scopeId, pageClaimKey);
    const publication = sectionPublication(pageRows);
    publications[section.sectionKey] = publication;
    members[section.sectionKey] = { status, beliefIds, fingerprint };
    const previous = stored.get(section.sectionKey);
    let isChanged: boolean;
    if (previous) {
      isChanged = previous.fingerprint !== fingerprint ||
        (previous.belief_id ?? "") !== publication.id;
    } else if (status === "ready" || status === "contested") {
      // A fresh direct read may serve a ready section before any page row is
      // published; only while the question has no publication ledger rows at
      // all does that observation keep the unchanged fresh view clean.
      isChanged = publication.id.length > 0 || observed[section.sectionKey] !== fingerprint;
    } else {
      // Unknown with zero live/historical rows was never materialized and is
      // not dirty; partial or withdrawn membership is dirty until refreshed.
      const anyBeliefRow = [...new Set(section.claimKeys)].some((claimKey) =>
        loadClaimRows(engine, scopeId, claimKey, claimRowsCache).length > 0,
      );
      isChanged = publication.id.length > 0 || anyBeliefRow;
    }
    const livePageRow = pageRows.some((pageRow) =>
      pageRow["standing"] !== "retracted" &&
      pageRow["standing"] !== "superseded" &&
      pageRow["expired_at"] === null,
    );
    if (!livePageRow && removedSectionHistory(engine, scopeId, pageClaimKey)) {
      isChanged = false;
      removedSections.add(section.sectionKey);
    }
    if (isChanged) changed.push(section.sectionKey);
  }
  const revision = sha256Hex(canonicalize({
    v: 1, baseRevision: row.revision, definition,
    sections: definition.sections.map((section) => removedSections.has(section.sectionKey)
      ? { sectionKey: section.sectionKey, removed: true as const }
      : {
          sectionKey: section.sectionKey,
          fingerprint: members[section.sectionKey]?.fingerprint ?? null,
          publication: publications[section.sectionKey]?.digest ?? null,
          beliefId: publications[section.sectionKey]?.id ?? null,
        }),
  }));
  return { revision, changed, definition, members, storedSections: stored };
}
