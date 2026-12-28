/** Wave 92 — safe synchronous read projection for maintained questions (no model, writes or scope scans). */
import type { CortexEngine } from "./engine.ts";
import { sectionClaimKey } from "./knowledge-pages.ts";
import type { QuestionView } from "./question-definition.ts";
import { isEvidenceStatusAlive, type RecallItem } from "./types.ts";
import { hasObservedQuestionSection, inspectQuestion, isSectionIntentionallyRemoved, noteObservedQuestionSections } from "./question-preview.ts";
import { resolveQuestionSupport } from "./question-support.ts";

type SectionView = QuestionView["sections"][number];
type BindingRow = Record<string, unknown>;
interface InspectedMember { status: "ready" | "unknown" | "contested"; beliefIds: string[]; fingerprint: string; }
const CLEAN_REVISIONS = new WeakMap<CortexEngine, Map<string, string>>();
function cleanRevisionKey(scopeId: string, slug: string): string { return `${scopeId}\u0000${slug}`; }
function readCleanRevision(engine: CortexEngine, scopeId: string, slug: string): string | undefined {
  return CLEAN_REVISIONS.get(engine)?.get(cleanRevisionKey(scopeId, slug));
}
function writeCleanRevision(engine: CortexEngine, scopeId: string, slug: string, revision: string): void {
  let perEngine = CLEAN_REVISIONS.get(engine);
  if (!perEngine) { perEngine = new Map(); CLEAN_REVISIONS.set(engine, perEngine); }
  perEngine.set(cleanRevisionKey(scopeId, slug), revision);
}
const STALE_STATES = new Set(["dirty", "stale", "pending", "fenced", "withheld", "withheld_pending_repair", "repairing"]);

function readBinding(engine: CortexEngine, scopeId: string, slug: string, sectionKey: string): BindingRow | undefined {
  try {
    return engine.writeGateway.get<BindingRow>(
      `SELECT * FROM learning_sections WHERE scope_id = ? AND slug = ? AND section_key = ?`, [scopeId, slug, sectionKey]) ?? undefined;
  } catch { return undefined; }
}
function bindingBeliefId(row: BindingRow): string | undefined {
  if (typeof row["belief_id"] === "string") return row["belief_id"] as string;
  if (typeof row["current_belief_id"] === "string") return row["current_belief_id"] as string;
  return undefined;
}
function hasStaleFence(row: BindingRow): boolean {
  if (row["dirty"] === 1 || row["dirty"] === true || row["withheld"] === 1 || row["withheld"] === true) return true;
  if (row["active"] === 0 || row["active"] === false || row["current"] === 0 || row["current"] === false) return true;
  for (const key of ["status", "state"] as const) {
    const value = row[key];
    if (typeof value === "string" && STALE_STATES.has(value.toLowerCase())) return true;
  }
  return false;
}
function liveAccepted(belief: { scopeId: string; standing: string; expiredAt?: number; validAt?: number; invalidAt?: number; supersededBy?: string } | undefined, scopeId: string, now: number): boolean {
  if (!belief || belief.scopeId !== scopeId || belief.standing !== "accepted" || belief.expiredAt !== undefined) return false;
  if (belief.validAt !== undefined && belief.validAt > now) return false;
  return !(belief.invalidAt !== undefined && belief.invalidAt <= now);
}
function sortedUnique(ids: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const id of ids) if (typeof id === "string" && id.length > 0) out.add(id);
  return [...out].sort();
}
function sameIds(a: readonly string[], b: readonly string[]): boolean { return a.length === b.length && a.every((value, index) => value === b[index]); }
function verifyClaimKey(engine: CortexEngine, scopeId: string, claimKey: string, now: number): { status: "ready" | "unknown" | "contested"; ids: string[] } {
  const rows = engine.writeGateway.all<{ id: string }>(
    `SELECT id FROM beliefs WHERE scope_id = ? AND claim_key = ? ORDER BY seq DESC`, [scopeId, claimKey]);
  const ids: string[] = [];
  let contested = false;
  for (const row of rows) {
    const belief = engine.getBelief(row.id);
    if (!belief || belief.scopeId !== scopeId) continue;
    if (belief.standing === "retracted" || belief.standing === "superseded" || belief.expiredAt !== undefined) continue;
    if ((belief.validAt !== undefined && belief.validAt > now) || (belief.invalidAt !== undefined && belief.invalidAt <= now)) continue;
    if (belief.standing === "contested") contested = true;
    else if (belief.standing === "accepted") ids.push(belief.id);
  }
  if (contested) return { status: "contested", ids: sortedUnique(ids) };
  return ids.length === 0 ? { status: "unknown", ids: [] } : { status: "ready", ids: sortedUnique(ids) };
}
function currentSectionBeliefId(engine: CortexEngine, scopeId: string, claimKey: string, now: number): string | undefined {
  const row = engine.writeGateway.get<{ id: string }>(
    `SELECT id FROM beliefs
      WHERE scope_id = ? AND claim_key = ? AND standing = 'accepted' AND expired_at IS NULL
        AND (valid_at IS NULL OR valid_at <= ?) AND (invalid_at IS NULL OR invalid_at > ?)
      ORDER BY seq DESC LIMIT 1`,
    [scopeId, claimKey, now, now]);
  return typeof row?.id === "string" ? row.id : undefined;
}
function parentIdsOf(engine: CortexEngine, beliefId: string, metadata: Record<string, unknown> | undefined): Set<string> {
  const parents = new Set<string>();
  for (const row of engine.writeGateway.all<{ parent_id: string }>(`SELECT parent_id FROM derivations WHERE child_id = ?`, [beliefId]))
    if (typeof row.parent_id === "string" && row.parent_id.length > 0) parents.add(row.parent_id);
  const recorded = metadata?.["derivedFromIds"];
  if (Array.isArray(recorded)) for (const id of recorded) if (typeof id === "string" && id.length > 0) parents.add(id);
  return parents;
}
function directFreshText(engine: CortexEngine, scopeId: string, beliefIds: readonly string[], now: number): string | null {
  const texts: string[] = [];
  for (const beliefId of beliefIds) {
    const support = resolveQuestionSupport(engine, scopeId, beliefId, now);
    if (!support || typeof support.text !== "string" || support.text.trim().length === 0) return null;
    if (!texts.includes(support.text)) texts.push(support.text);
  }
  return texts.length > 0 ? texts.join("\n") : null;
}

/** Read one maintained question without writes, models or scope scans. */
export function readQuestion(engine: CortexEngine, scopeId: string, slug: string): QuestionView {
  const inspection = inspectQuestion(engine, scopeId, slug);
  const definition = inspection.definition;
  const members = inspection.members;
  const storedSections = inspection.storedSections ?? new Map<string, { section_key: string; fingerprint: string; belief_id: string | null }>();
  const hasStoredRows = storedSections.size > 0;
  const now = engine.now();
  const sections: SectionView[] = [];
  const observed: Record<string, string> = {};
  for (const section of definition.sections) {
    const sectionKey = section.sectionKey;
    const member = members[sectionKey] as InspectedMember | undefined;
    const memberIds = sortedUnique(Array.isArray(member?.beliefIds) ? member.beliefIds : []);
    const storedRow = storedSections.get(sectionKey);
    const binding: BindingRow | undefined = storedRow ? { ...storedRow } : undefined;
    const storedBeliefId = binding !== undefined ? bindingBeliefId(binding) : undefined;
    const withheld = (supportIds: string[] = memberIds): SectionView => ({ sectionKey, status: "withheld_pending_repair", text: null, supportIds });
    if (isSectionIntentionallyRemoved(engine, scopeId, slug, sectionKey)) {
      sections.push({ sectionKey, status: "unknown", text: null, supportIds: [] });
      continue;
    }

    if (!member || member.status === "unknown") {
      if (binding !== undefined) {
        sections.push(storedBeliefId && storedBeliefId.length > 0 ? withheld() : { sectionKey, status: "unknown", text: null, supportIds: [] });
      } else {
        sections.push(hasObservedQuestionSection(engine, scopeId, slug, sectionKey)
          ? withheld([])
          : { sectionKey, status: "unknown", text: null, supportIds: [] });
      }
      continue;
    }
    if (member.status === "contested") {
      sections.push({ sectionKey, status: "contested", text: null, supportIds: [] });
      continue;
    }
    if (member.status !== "ready") {
      sections.push(withheld());
      continue;
    }

    const claimKeys = sortedUnique(Array.isArray(section.claimKeys) ? section.claimKeys : []);
    if (claimKeys.length === 0) { sections.push(withheld()); continue; }
    const currentSupportIds = memberIds;

    if (binding === undefined) {
      // Before any page publication a fresh named brief serves independently
      // sufficient direct evidence with zero writes (spec 27 §92.5). Once a
      // publication ledger exists, a new unbound section waits for refresh.
      if (!hasStoredRows) {
        const directText = directFreshText(engine, scopeId, currentSupportIds, now);
        if (directText === null) { sections.push(withheld(currentSupportIds)); continue; }
        observed[sectionKey] = member.fingerprint;
        sections.push({ sectionKey, status: "active", text: directText, supportIds: currentSupportIds });
        continue;
      }
      sections.push({ sectionKey, status: "unknown", text: null, supportIds: [] });
      continue;
    }
    if (hasStaleFence(binding)) { sections.push(withheld(currentSupportIds)); continue; }
    const beliefId = storedBeliefId;
    const fingerprint = binding["fingerprint"];
    if (!beliefId || beliefId.length === 0 || typeof fingerprint !== "string" || fingerprint.length === 0 ||
        typeof member.fingerprint !== "string" || fingerprint !== member.fingerprint) {
      sections.push(withheld(currentSupportIds)); continue;
    }
    const sectionBelief = engine.getBelief(beliefId);
    const expectedClaimKey = sectionClaimKey(slug, sectionKey);
    if (!liveAccepted(sectionBelief, scopeId, now) || sectionBelief!.claimKey !== expectedClaimKey) {
      sections.push(withheld(currentSupportIds)); continue;
    }
    const metadata = sectionBelief!.metadata;
    const pageSlug = metadata?.["pageSlug"];
    const metadataSectionKey = metadata?.["sectionKey"];
    if (metadata?.["pageMeta"] === true || (typeof pageSlug === "string" && pageSlug !== slug) ||
        (typeof metadataSectionKey === "string" && metadataSectionKey !== sectionKey)) {
      sections.push(withheld(currentSupportIds)); continue;
    }
    if (currentSectionBeliefId(engine, scopeId, expectedClaimKey, now) !== beliefId) {
      sections.push(withheld(currentSupportIds)); continue;
    }
    const parents = parentIdsOf(engine, beliefId, metadata);
    const beliefParents: string[] = [];
    let valid = parents.size > 0;
    const seen = new Set<string>([beliefId]);
    const stack = [...parents];
    while (valid && stack.length > 0) {
      const parentId = stack.pop()!;
      if (seen.has(parentId)) continue;
      seen.add(parentId);
      const evidence = engine.getEvidence(parentId);
      if (evidence) {
        if (evidence.scopeId !== scopeId || !isEvidenceStatusAlive(evidence.status)) valid = false;
        continue;
      }
      const parent = engine.getBelief(parentId);
      if (!liveAccepted(parent, scopeId, now)) { valid = false; break; }
      if (parents.has(parentId)) beliefParents.push(parentId);
      for (const ancestor of parentIdsOf(engine, parentId, parent!.metadata)) stack.push(ancestor);
    }
    if (!valid || !sameIds(sortedUnique(beliefParents), currentSupportIds)) {
      sections.push(withheld(currentSupportIds)); continue;
    }
    observed[sectionKey] = member.fingerprint;
    sections.push({ sectionKey, status: "active", text: sectionBelief!.content, supportIds: currentSupportIds });
  }
  if (Object.keys(observed).length > 0 && !hasStoredRows) {
    noteObservedQuestionSections(engine, scopeId, slug, observed);
  }
  const clean = inspection.changed.length === 0;
  if (clean) writeCleanRevision(engine, scopeId, slug, inspection.revision);
  const revision = clean ? inspection.revision : (readCleanRevision(engine, scopeId, slug) ?? inspection.revision);
  return { scopeId, slug, revision, sections };
}

export interface StaleManagedRecallSelection {
  ids: Set<string>;
  contents: Set<string>;
}

/**
 * Identify recall belief items that are managed page-section renderings whose
 * owning maintained-question section is not active or whose published
 * learning_sections binding no longer points at this exact belief.
 * Strictly read-only: zero SQL writes; question views memoized per call.
 */
export function staleManagedPageRecallSelection(
  engine: CortexEngine,
  items: readonly RecallItem[],
): StaleManagedRecallSelection {
  const ids = new Set<string>();
  const contents = new Set<string>();
  if (!Array.isArray(items) || items.length === 0) return { ids, contents };
  const views = new Map<string, QuestionView | null>();
  const bindings = new Map<string, string | null>();
  for (const item of items) {
    if (!item || item.type !== "belief" || typeof item.id !== "string" || item.id.length === 0) continue;
    let row: { claim_key: string; metadata_json: string | null } | undefined;
    try {
      row = engine.writeGateway.get<{ claim_key: string; metadata_json: string | null }>(
        "SELECT claim_key, metadata_json FROM beliefs WHERE id = ? AND scope_id = ?",
        [item.id, item.scopeId],
      );
    } catch {
      continue;
    }
    if (!row || typeof row.claim_key !== "string" || !row.claim_key.startsWith("page:")) continue;
    let metadata: Record<string, unknown> | undefined;
    try {
      const parsed = row.metadata_json ? JSON.parse(row.metadata_json) as unknown : undefined;
      metadata = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined;
    } catch {
      metadata = undefined;
    }
    const managed =
      metadata?.["pageOrigin"] === "managed" ||
      metadata?.["pageManaged"] === true;
    if (!managed) continue;
    const suffix = row.claim_key.slice("page:".length);
    const hash = suffix.indexOf("#");
    if (hash <= 0) continue;
    const slug = suffix.slice(0, hash);
    const rawSectionKey = metadata?.["sectionKey"];
    const sectionKey =
      typeof rawSectionKey === "string" && rawSectionKey.length > 0
        ? rawSectionKey
        : suffix.slice(hash + 1);
    let questionExists = false;
    try {
      questionExists = Boolean(engine.writeGateway.get<{ slug: string }>(
        "SELECT slug FROM learning_questions WHERE scope_id = ? AND slug = ?",
        [item.scopeId, slug],
      ));
    } catch {
      questionExists = false;
    }
    if (!questionExists) continue;
    const viewKey = `${item.scopeId}\u0000${slug}`;
    let view = views.get(viewKey);
    if (view === undefined) {
      try {
        view = readQuestion(engine, item.scopeId, slug);
      } catch {
        view = null;
      }
      views.set(viewKey, view);
    }
    const section = view?.sections.find((entry) => entry.sectionKey === sectionKey);
    let active = section?.status === "active";
    if (active) {
      const bindingKey = `${viewKey}\u0000${sectionKey}`;
      let boundBeliefId = bindings.get(bindingKey);
      if (boundBeliefId === undefined) {
        try {
          boundBeliefId = engine.writeGateway.get<{ belief_id: string | null }>(
            "SELECT belief_id FROM learning_sections WHERE scope_id = ? AND slug = ? AND section_key = ?",
            [item.scopeId, slug, sectionKey],
          )?.belief_id ?? null;
        } catch {
          boundBeliefId = null;
        }
        bindings.set(bindingKey, boundBeliefId);
      }
      if (!boundBeliefId || boundBeliefId !== item.id) active = false;
    }
    if (!active) {
      ids.add(item.id);
      contents.add(item.content);
    }
  }
  return { ids, contents };
}
