import type { CortexEngine } from "./engine.ts";
import { canonicalize, sha256Hex } from "./crypto.ts";
import { CortexError, type PrincipalKeypair } from "./types.ts";
import type { QuestionDefinition, QuestionView } from "./question-definition.ts";
import { clearObservedQuestionSections, inspectQuestion, isDirtyQuestionPreview, isSectionIntentionallyRemoved, noteObservedQuestionSections } from "./question-preview.ts";
import { resolveQuestionSupport } from "./question-support.ts";
import { readQuestion } from "./question-read.ts";
import { noteQuestionDeadlineBaseline } from "./question-deadlines.ts";
import { applyPageDelta, createKnowledgePage, loadKnowledgePageForPublication, type KnowledgePage, type PageDeltaOp } from "./knowledge-pages.ts";
import {
  isManagedPageSectionMetadata,
  isManualPageSectionMetadata,
} from "./internal/page-projection-seam.ts";

// Spec 27 §92 row 6 / Spec 28 §3.B — atomically validate and publish question section operations.
const DEFAULT_PRIVATE_SCOPE_ID = "scope:private"; // avoids an import cycle through engine.ts
const REFRESH_INTENT_KIND = "learning.refresh_question";
const REFRESH_SETTLE_LEASE_MS = 30_000;
const MAX_REFRESH_INTENT_REFERENCES = 32;
interface SectionMember { fingerprint: string; status: "ready" | "unknown" | "contested"; beliefIds: string[] }
interface InspectionView {
  revision: string; changed: string[]; definition: QuestionDefinition;
  members: Record<string, SectionMember | undefined>;
  storedSections?: Map<string, { section_key: string; fingerprint: string; belief_id: string | null }>;
}
interface LearningSectionRow { fingerprint: string; belief_id: string | null }
interface BuiltSection {
  sectionKey: string; heading: string; body: string;
  derivedFromIds: string[]; quotes: { evidenceId: string; quote: string }[];
}
interface StagedRemoval { sectionKey: string; beliefId: string }
interface StagedQuestionDelta {
  scopeId: string; slug: string; expectedRevision: string;
  title: string;
  now: number;
  memberFingerprints: Record<string, string>;
  page: KnowledgePage | undefined;
  changed: string[];
  upserts: BuiltSection[];
  removals: StagedRemoval[];
  hasPublicationLedger: boolean;
}
interface RefreshIntentRow {
  id: string;
  status: string;
  operation_json: string;
  input_revision: string | null;
  next_eligible_at: number | null;
}

function requireOwner(engine: CortexEngine, scopeId: string, signer: PrincipalKeypair): void {
  if (!signer || typeof signer.principalId !== "string" || signer.principalId.length === 0 || typeof signer.publicKeyPem !== "string") {
    throw new CortexError("question.signer_required", "a registered signer is required");
  }
  const stored = engine.getPrincipal(signer.principalId);
  if (!stored) throw new CortexError("question.signer_unregistered", "signer is not a registered identity");
  if (stored.publicKeyPem !== signer.publicKeyPem) throw new CortexError("question.signer_key_mismatch", "signer key does not match registry");
  const scope = engine.getScope(scopeId);
  if (!scope) throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  const owner = stored.ownerPrincipalId ?? stored.principalId;
  const isOwner = scope.createdBy === stored.principalId || scope.createdBy === owner;
  const isLocalHuman = scopeId === DEFAULT_PRIVATE_SCOPE_ID && (stored.kind === "human" || stored.kind === "curator");
  if (!isOwner && !isLocalHuman) {
    throw new CortexError("question.owner_required", "only the scope owner or a local human may refresh a question", { scopeId });
  }
}
function currentPage(engine: CortexEngine, scopeId: string, slug: string): KnowledgePage | undefined {
  try { return loadKnowledgePageForPublication(engine, scopeId, slug); }
  catch (error) {
    if (error instanceof CortexError && error.code === "page.not_found") return undefined;
    throw error;
  }
}
function hasTable(engine: CortexEngine): boolean {
  return engine.writeGateway.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_sections'", []) !== undefined;
}
function readRow(engine: CortexEngine, scopeId: string, slug: string, key: string): LearningSectionRow | undefined {
  if (!hasTable(engine)) return undefined;
  return engine.writeGateway.get<LearningSectionRow>(
    "SELECT fingerprint, belief_id FROM learning_sections WHERE scope_id = ? AND slug = ? AND section_key = ?", [scopeId, slug, key]);
}
function writeRow(engine: CortexEngine, scopeId: string, slug: string, key: string, fingerprint: string, beliefId: string): void {
  const old = readRow(engine, scopeId, slug, key);
  if (old && old.fingerprint === fingerprint && (old.belief_id ?? "") === beliefId) return;
  if (!hasTable(engine)) {
    engine.writeGateway.run(
      "CREATE TABLE IF NOT EXISTS learning_sections (scope_id TEXT NOT NULL, slug TEXT NOT NULL, section_key TEXT NOT NULL, fingerprint TEXT NOT NULL, belief_id TEXT, PRIMARY KEY (scope_id, slug, section_key))", []);
  }
  engine.writeGateway.run(
    "INSERT INTO learning_sections (scope_id, slug, section_key, fingerprint, belief_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope_id, slug, section_key) DO UPDATE SET fingerprint = excluded.fingerprint, belief_id = excluded.belief_id",
    [scopeId, slug, key, fingerprint, beliefId]);
}
function pushUnique(target: string[], value: string): void {
  if (value.length > 0 && !target.includes(value)) target.push(value);
}
function buildSection(engine: CortexEngine, scopeId: string, now: number, section: QuestionDefinition["sections"][number], member: SectionMember): BuiltSection | null {
  if (member.status !== "ready") return null;
  const ids = Array.isArray(member.beliefIds) ? member.beliefIds.filter((id) => typeof id === "string" && id.length > 0) : [];
  if (ids.length === 0) return null;
  const supports = ids.map((id) => resolveQuestionSupport(engine, scopeId, id, now));
  if (supports.some((support) => support === null)) return null;
  const texts: string[] = [];
  const derivedFromIds: string[] = [];
  const quotes: { evidenceId: string; quote: string }[] = [];
  const seenQuotes = new Set<string>();
  for (const support of supports) {
    if (!support || typeof support.text !== "string" || support.text.trim().length === 0) return null;
    if (!texts.includes(support.text)) texts.push(support.text);
    pushUnique(derivedFromIds, support.beliefId);
    for (const quote of support.quotes ?? []) {
      if (!quote || typeof quote.evidenceId !== "string" || typeof quote.quote !== "string") continue;
      if (quote.evidenceId.length === 0 || quote.quote.trim().length === 0) continue;
      pushUnique(derivedFromIds, quote.evidenceId);
      const signature = `${quote.evidenceId}\u0000${quote.quote}`;
      if (!seenQuotes.has(signature)) { seenQuotes.add(signature); quotes.push({ evidenceId: quote.evidenceId, quote: quote.quote }); }
    }
  }
  const body = texts.join("\n");
  if (derivedFromIds.length === 0 || body.trim().length === 0) return null;
  return { sectionKey: section.sectionKey, heading: section.heading, body, derivedFromIds, quotes };
}

/**
 * Stage the complete question publication delta without writing. All section
 * guards (owner, revision, manual protection, base binding) and support
 * resolution run before any mutation; the publication transaction applies all
 * effects together.
 */
function stageQuestionDelta(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  expectedRevision: string,
): StagedQuestionDelta {
  const inspection = inspectQuestion(engine, scopeId, slug) as InspectionView;
  if (!inspection.definition || typeof inspection.revision !== "string") {
    throw new CortexError("question.inspect_failed", "question inspection returned no definition or preview");
  }
  if (inspection.definition.scopeId !== scopeId || inspection.definition.slug !== slug) {
    throw new CortexError("question.definition_mismatch", "question definition does not match scope and slug", { scopeId, slug });
  }
  if (inspection.revision !== expectedRevision) {
    throw new CortexError("question.stale_preview", "question preview revision does not match expected revision", {
      expectedRevision, currentRevision: inspection.revision,
    });
  }
  const now = engine.now();
  const changed = Array.isArray(inspection.changed) ? [...inspection.changed] : [];
  const changedSet = new Set(changed);
  const memberFingerprints: Record<string, string> = {};
  for (const [key, member] of Object.entries(inspection.members)) {
    if (typeof member?.fingerprint === "string" && member.fingerprint.length > 0) {
      memberFingerprints[key] = member.fingerprint;
    }
  }
  const page = currentPage(engine, scopeId, slug);
  const upserts: BuiltSection[] = [];
  const removals: StagedRemoval[] = [];
  for (const section of inspection.definition.sections ?? []) {
    if (!changedSet.has(section.sectionKey)) continue;
    if (isSectionIntentionallyRemoved(engine, scopeId, slug, section.sectionKey)) continue;
    const member = inspection.members[section.sectionKey];
    const existing = page?.sections.find((item) => item.sectionKey === section.sectionKey);
    if (existing) {
      const existingBelief = engine.getBelief(existing.beliefId);
      const existingMetadata = existingBelief?.metadata;
      if (isManualPageSectionMetadata(existingMetadata)) {
        throw new CortexError("question.manual_section", `section '${section.sectionKey}' is manually authored`, { scopeId, slug });
      }
      const existingManaged = isManagedPageSectionMetadata(existingMetadata);
      const base = readRow(engine, scopeId, slug, section.sectionKey);
      if (!base) {
        // Historical or interrupted marker state can leave a genuine managed
        // section without a learning_sections row; never misclassify it as
        // manual, while metadata-less/manual sections still fail closed.
        if (!existingManaged) {
          throw new CortexError("question.manual_section", `section '${section.sectionKey}' is manually authored`, { scopeId, slug });
        }
      } else if ((base.belief_id ?? "") !== existing.beliefId) {
        throw new CortexError("question.base_conflict", `section '${section.sectionKey}' changed since publication`, { scopeId, slug });
      }
    }
    const next = member ? buildSection(engine, scopeId, now, section, member) : null;
    if (next) upserts.push(next);
    else if (existing) removals.push({ sectionKey: section.sectionKey, beliefId: existing.beliefId });
  }
  return {
    scopeId,
    slug,
    expectedRevision,
    title: inspection.definition.title,
    now,
    memberFingerprints,
    page,
    changed,
    upserts,
    removals,
    hasPublicationLedger: (inspection.storedSections?.size ?? 0) > 0,
  };
}

async function publishStagedDelta(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  staged: StagedQuestionDelta,
): Promise<KnowledgePage | undefined> {
  const { scopeId, slug } = staged;
  const ops: PageDeltaOp[] = staged.upserts.map((item) => ({
    op: "upsert_section",
    sectionKey: item.sectionKey,
    heading: item.heading,
    body: item.body,
    derivedFromIds: item.derivedFromIds,
    quotes: item.quotes,
    origin: "managed",
  }));
  let published: KnowledgePage | undefined = staged.page;
  if (staged.upserts.length > 0) {
    published = staged.page
      ? await applyPageDelta(engine, signer, scopeId, slug, ops, {
          reason: "question refresh",
          localOnly: true,
        })
      : await createKnowledgePage(engine, signer, {
          scopeId,
          slug,
          title: staged.title,
          sections: staged.upserts.map((item) => ({
            sectionKey: item.sectionKey,
            heading: item.heading,
            body: item.body,
            derivedFromIds: item.derivedFromIds,
            quotes: item.quotes,
            origin: "managed" as const,
          })),
        }, { localOnly: true });
  }
  // Automated withholding uses the governed non-tombstoning gateway path,
  // so a later refresh can republish the same body once support returns.
  for (const removal of staged.removals) {
    engine.withholdManagedPageSection(
      {
        scopeId,
        slug,
        sectionKey: removal.sectionKey,
        beliefId: removal.beliefId,
        reason: "question.refresh_withheld",
      },
      signer,
    );
  }
  return published;
}

function recordStagedMarkers(engine: CortexEngine, staged: StagedQuestionDelta, published: KnowledgePage | undefined): void {
  const { scopeId, slug } = staged;
  const builtKeys = new Set(staged.upserts.map((item) => item.sectionKey));
  if (staged.changed.length === 0 && staged.upserts.length === 0 && staged.removals.length === 0) return;
  if (staged.upserts.length > 0 || staged.removals.length > 0) {
    const after = inspectQuestion(engine, scopeId, slug) as InspectionView;
    if (published) {
      for (const item of staged.upserts) {
        const section = published.sections.find((entry) => entry.sectionKey === item.sectionKey);
        if (!section) throw new CortexError("question.publish_failed", `section '${item.sectionKey}' missing after publication`);
        const fingerprint = after.members[item.sectionKey]?.fingerprint
          ?? staged.memberFingerprints[item.sectionKey];
        if (!fingerprint) throw new CortexError("question.publish_failed", `section '${item.sectionKey}' has no fingerprint`);
        writeRow(engine, scopeId, slug, item.sectionKey, fingerprint, section.beliefId);
      }
      for (const key of staged.changed) {
        if (builtKeys.has(key)) continue;
        const fingerprint = after.members[key]?.fingerprint ?? staged.memberFingerprints[key];
        if (fingerprint) writeRow(engine, scopeId, slug, key, fingerprint, "");
      }
    } else {
      for (const key of staged.changed) {
        if (builtKeys.has(key)) continue;
        const fingerprint = after.members[key]?.fingerprint ?? staged.memberFingerprints[key];
        if (fingerprint) writeRow(engine, scopeId, slug, key, fingerprint, "");
      }
    }
  } else {
    // Non-ready changed sections (new missing history, withdrawn or
    // contested) settle cleanly with a fingerprint marker and no belief id.
    const after = inspectQuestion(engine, scopeId, slug) as InspectionView;
    for (const key of staged.changed) {
      const fingerprint = after.members[key]?.fingerprint ?? staged.memberFingerprints[key];
      if (fingerprint) writeRow(engine, scopeId, slug, key, fingerprint, "");
    }
  }
}

/** Deterministic work-order prefix for one (scope, kind, target) intent family. */
function refreshIntentPrefix(scopeId: string, slug: string): string {
  const key = canonicalize({ v: 1, scopeId, kind: REFRESH_INTENT_KIND, target: slug });
  return `wo_intent_${sha256Hex(key).slice(0, 24)}_`;
}

function matchingRefreshIntent(row: RefreshIntentRow, slug: string): boolean {
  let operation: unknown;
  try { operation = JSON.parse(row.operation_json); } catch { return false; }
  if (!operation || typeof operation !== "object" || Array.isArray(operation)) return false;
  const record = operation as Record<string, unknown>;
  if (record["target"] !== slug) return false;
  const revision = record["revision"];
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return false;
  if (row.input_revision !== null && row.input_revision !== undefined && row.input_revision !== String(revision)) return false;
  return true;
}

/**
 * Converge already-open question refresh intents on the same receipt a
 * background drain would emit. The lookup is bounded by the deterministic
 * intent-id prefix range; in-flight claims and their open successors remain
 * untouched for the background worker.
 */
function settleMatchingRefreshIntents(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  signer: PrincipalKeypair,
  receipt: Record<string, unknown>,
): void {
  const prefix = refreshIntentPrefix(scopeId, slug);
  const upper = `${prefix}\uffff`;
  const claimed = engine.writeGateway.all<RefreshIntentRow>(
    `SELECT id, status, operation_json, input_revision, next_eligible_at
     FROM work_orders
     WHERE id >= ? AND id < ? AND scope_id = ? AND kind = ? AND status = 'claimed'
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
    [prefix, upper, scopeId, REFRESH_INTENT_KIND, MAX_REFRESH_INTENT_REFERENCES],
  ).filter((row) => matchingRefreshIntent(row, slug));
  // A live/expired in-flight claim owns its target until it settles; open
  // rows alongside it are successors and must be preserved.
  if (claimed.length > 0) return;
  const now = engine.now();
  const open = engine.writeGateway.all<RefreshIntentRow>(
    `SELECT id, status, operation_json, input_revision, next_eligible_at
     FROM work_orders
     WHERE id >= ? AND id < ? AND scope_id = ? AND kind = ? AND status = 'open'
       AND attempt < 3
       AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
    [prefix, upper, scopeId, REFRESH_INTENT_KIND, now, MAX_REFRESH_INTENT_REFERENCES],
  ).filter((row) => matchingRefreshIntent(row, slug));
  for (const row of open) {
    if (
      row.next_eligible_at !== null &&
      Number.isFinite(row.next_eligible_at) &&
      row.next_eligible_at > now
    ) {
      // Manual convergence makes a matching retry-backoff open intent due in
      // this same transaction before claiming and settling it.
      engine.writeGateway.run(
        `UPDATE work_orders
         SET next_eligible_at = 0, updated_at = ?
         WHERE id = ? AND scope_id = ? AND status = 'open' AND attempt < 3`,
        [now, row.id, scopeId],
      );
    }
    const claimedOrder = engine.claimWorkOrder(row.id, signer, REFRESH_SETTLE_LEASE_MS);
    if (claimedOrder.status !== "claimed") {
      throw new CortexError("work_order.stale_lease", "manual refresh could not claim matching refresh intent", {
        workOrderId: row.id,
      });
    }
    const submitted = engine.submitWorkOrder(row.id, signer, receipt, claimedOrder.generation);
    if (submitted.status !== "done") {
      throw new CortexError("work_order.stale_lease", "manual refresh could not settle matching refresh intent", {
        workOrderId: row.id,
      });
    }
  }
}

function refreshOutcome(changed: readonly string[], view: QuestionView): "updated" | "unchanged" | "withheld" {
  if (changed.length === 0) return "unchanged";
  return view.sections.some((section) =>
    section.status === "withheld_pending_repair" || section.status === "contested")
    ? "withheld"
    : "updated";
}

interface SnapshotHost {
  livingBriefPages?: Map<string, Map<string, unknown>>;
}

/** Refresh one question definition against `expectedRevision`; returns readQuestion. */
export async function refreshQuestion(engine: CortexEngine, scopeId: string, slug: string, expectedRevision: string, signer: PrincipalKeypair): Promise<QuestionView> {
  if (typeof scopeId !== "string" || scopeId.length === 0) throw new CortexError("question.invalid_request", "scopeId is required");
  if (typeof slug !== "string" || slug.length === 0) throw new CortexError("question.invalid_request", "slug is required");
  if (typeof expectedRevision !== "string" || expectedRevision.length === 0) {
    throw new CortexError("question.invalid_request", "expectedRevision is required");
  }
  requireOwner(engine, scopeId, signer);
  const snapshotHost = engine as unknown as SnapshotHost;
  const snapshotMap = () => snapshotHost.livingBriefPages?.get(scopeId);
  const hadSnapshot = snapshotMap()?.has(slug) ?? false;
  const priorSnapshot = snapshotMap()?.get(slug);
  let priorObserved: Record<string, string> = {};
  try {
    return await engine.writeGateway.transactionAsync(async () => {
      // Recheck owner and stage the complete delta against current state
      // before any mutation; stale or invalid work leaves zero partial effects.
      // Clear an intervening read-only observation only when the presented
      // preview revision was explicitly dirty; an unchanged preview stays a
      // true no-op with unchanged revision, beliefs and audit entries.
      requireOwner(engine, scopeId, signer);
      if (isDirtyQuestionPreview(engine, scopeId, slug, expectedRevision)) {
        priorObserved = clearObservedQuestionSections(engine, scopeId, slug);
      }
      const staged = stageQuestionDelta(engine, scopeId, slug, expectedRevision);
      const published = await publishStagedDelta(engine, signer, staged);
      recordStagedMarkers(engine, staged, published);
      if (staged.changed.length > 0) {
        noteQuestionDeadlineBaseline(engine, scopeId, slug, staged.now);
      }
      const view = readQuestion(engine, scopeId, slug);
      const outcome = staged.changed.length > 0
        ? refreshOutcome(staged.changed, view)
        : "unchanged";
      // Always converge matching open intents on manual completion, including
      // unpublished no-op intents settled by the initial definition enqueue.
      // No matching open rows means only bounded reads and zero writes.
      settleMatchingRefreshIntents(engine, scopeId, slug, signer, {
        kind: REFRESH_INTENT_KIND,
        slug,
        outcome,
        revision: view.revision,
        changed: [...staged.changed],
      });
      return view;
    });
  } catch (error) {
    const map = snapshotMap();
    if (map) {
      if (hadSnapshot && priorSnapshot !== undefined) map.set(slug, priorSnapshot);
      else map.delete(slug);
    }
    if (Object.keys(priorObserved).length > 0) {
      noteObservedQuestionSections(engine, scopeId, slug, priorObserved);
    }
    throw error;
  }
}
