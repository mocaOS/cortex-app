/**
 * Wave 30 Slice I — living, section-structured Knowledge Pages.
 *
 * A page groups independently supported sections. Cortex's derivation DAG
 * tracks which sections need repair and keeps retries and sibling agents
 * from inflating the support count:
 *
 *  - **Every section is an accountable belief.** A section is persisted through
 *    `engine.assertBelief()` as a `kind: "summary"` belief with
 *    `claimKey: page:<slug>#<sectionKey>`, carrying `metadata.pageSlug`,
 *    `metadata.sectionKey`, `metadata.pageTitle` and `metadata.pageOrder`. Its
 *    verbatim quotes are verified by the same write path every other belief
 *    uses (`quote_not_found`), and *additionally* pinned to the exact evidence
 *    record they came from.
 *  - **Pages never read pages, structurally — transitively.** Before any
 *    section is written, every direct parent *and every transitive ancestor*
 *    is inspected (via the belief's `why()` derivation closure with a visited
 *    set). A parent or ancestor that is a knowledge page belief (`claimKey`
 *    starting with `page:` or any `metadata.pageSlug`) throws
 *    {@link CortexError} `page.cyclic_or_nested_page`, so a section can never
 *    reach a page through a non-page bridge belief. This is an invariant of the
 *    write path, not a default flag.
 *  - **Structured deltas, zero drift.** `applyPageDelta()` supersedes only the
 *    sections an `upsert_section` names and retracts only the sections a
 *    `remove_section` names (through `engine.forget()`, with an explicit
 *    reason). Untouched sections keep their exact `beliefId`, body, provenance
 *    and quotes — no rewrite, no churn.
 *  - **Atomic pre-write validation.** Every create/delta validates all parents
 *    (existence, scope, active status, transitive no-page closure), all quotes
 *    and every duplicate/removal target **before** the first
 *    `assertBelief()`/`forget()` write, so a rejected create or delta leaves
 *    zero partial mutations.
 *  - **Surgical freshness.** `inspectPageFreshness()` walks each section's
 *    direct parents *and* its `why()` chain, so forgetting one evidence record
 *    flags exactly the section(s) that cited it while every independent section
 *    stays live and fresh. An ancestor that is transitively superseded, or a
 *    page belief that a post-hoc bridge re-assertion added to the live closure
 *    (`nested_page_ancestor`), also flags. A section removed through
 *    `remove_section()` is recorded with the
 *    {@link REMOVE_SECTION_REASON_PREFIX} tombstone reason and is treated as
 *    **absent**, not stale.
 *  - **Sybil-resistant proof count.** `proofCount` counts distinct
 *    `ownerPrincipalId`s (two agents owned by the same human count as one) and
 *    the recursive `why()` support closure of every parent — never raw rows, so
 *    retries cannot inflate it.
 *
 * All mutations go through the engine's WriteGateway (`recordEvidence` /
 * `assertBelief` / `forget`). The one read-side indexed lookup is the
 * metadata.pageSlug history query in `loadKnowledgePage()`.
 */

import { canonicalize, normalizeClaimValueKey, normalizeValueText, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import type { QuestionView } from "./question-definition.ts";
import {
  CortexError,
  isEvidenceStatusAlive,
  type BeliefRecord,
  type PrincipalKeypair,
  type WhyNode,
} from "./types.ts";

/** Every knowledge page belief claim key starts with this prefix. */
export const KNOWLEDGE_PAGE_CLAIM_PREFIX = "page:";

/**
 * Tombstone reason prefix `remove_section()` writes.
 *
 * Freshness reads it back from the claim-key tombstone, so an intentionally
 * removed section is **absent** (never "stale") while an evidence-retraction
 * cascade — which writes no such tombstone — still reports stale.
 */
export const REMOVE_SECTION_REASON_PREFIX = "page.remove_section:";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;
const SECTION_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

/** A verbatim quote and the exact evidence record it was taken from. */
export interface KnowledgePageQuote {
  evidenceId: string;
  quote: string;
}

/**
 * Sybil-resistant proof count for one section.
 *
 * - `distinctPrincipals` counts distinct `ownerPrincipalId`s in the recursive
 *   support closure, so two agents under one human count as **one**.
 * - `distinctEvidenceRoots` counts distinct canonical evidence **roots** in
 *   that closure (HTTP(S) origin, `github://owner/repo`, full `upload://` URI,
 *   else `sourceClass` for a URI-less record) — so a retried URL or a second
 *   page of one host stays **one** root, and citing a corroborated belief
 *   reports the real roots behind it, never `0`.
 * - `distinctSources` counts distinct `sourceUri` values in the closure.
 */
export interface KnowledgePageProofCount {
  distinctEvidenceRoots: number;
  distinctPrincipals: number;
  distinctSources: number;
}

/** Caller-supplied shape of one section. */
export interface KnowledgePageSectionInput {
  /** Unique within the page (`architecture`, `sla`, `pricing`, …). */
  sectionKey: string;
  heading: string;
  body: string;
  /** Evidence or belief ids backing **this** section. */
  derivedFromIds: string[];
  /** Verbatim quotes; each `evidenceId` must be one of `derivedFromIds`. */
  quotes?: KnowledgePageQuote[];
  /** Render order; defaults to the section's create/delta position. */
  order?: number;
  /** Section ownership: automated refresh sections are managed; authored ones manual. */
  origin?: "managed" | "manual";
}

/** A live section, reconstructed from the accountable belief that persists it. */
export interface KnowledgePageSection {
  sectionKey: string;
  heading: string;
  body: string;
  derivedFromIds: string[];
  quotes: KnowledgePageQuote[];
  /** The `BeliefRecord.id` that currently carries this section. */
  beliefId: string;
  order: number;
  proofCount: KnowledgePageProofCount;
}

/** The live knowledge page as reconstructed from Cortex's active beliefs. */
export interface KnowledgePage {
  pageId: string;
  scopeId: string;
  slug: string;
  title: string;
  version: number;
  updatedAt: number;
  sections: KnowledgePageSection[];
}

export interface CreateKnowledgePageInput {
  scopeId: string;
  slug: string;
  title: string;
  sections: KnowledgePageSectionInput[];
}

/** One structured delta operation. Only the named sections are touched. */
export type PageDeltaOp =
  | {
      op: "upsert_section";
      sectionKey: string;
      heading: string;
      body: string;
      derivedFromIds: string[];
      quotes: Array<{ evidenceId: string; quote: string }>;
      order?: number;
      origin?: "managed" | "manual";
    }
  | { op: "remove_section"; sectionKey: string; reason: string }
  | { op: "rename_title"; title: string };

export interface PageDeltaOptions {
  /** Used as the retraction reason when an op's own reason is blank. */
  reason?: string;
  /** Use the deterministic local embedder (model-free auto-refresh). */
  localOnly?: boolean;
}

/** One stale section: the section key, why it is stale and the ids responsible. */
export interface PageSectionFreshnessReport {
  sectionKey: string;
  reason: string;
  affectedIds: string[];
}

/** Result of `inspectPageFreshness()`. */
export interface KnowledgePageFreshness {
  scopeId: string;
  slug: string;
  fresh: boolean;
  staleSections: PageSectionFreshnessReport[];
  /** Sections that are live **and** every parent in their chain is active. */
  freshSections: string[];
  checkedEvidence: number;
  checkedBeliefs: number;
  reasons: string[];
}

// ---------------------------------------------------------------------------
// Claim-key helpers
// ---------------------------------------------------------------------------

/** The manifest claim key of a page (`page:<slug>`, no section suffix). */
export function pageClaimKey(slug: string): string {
  return `${KNOWLEDGE_PAGE_CLAIM_PREFIX}${slug}`;
}

/** The claim key of one page section (`page:<slug>#<sectionKey>`). */
export function sectionClaimKey(slug: string, sectionKey: string): string {
  return `${pageClaimKey(slug)}#${sectionKey}`;
}

// ---------------------------------------------------------------------------
// Belief inspection helpers
// ---------------------------------------------------------------------------

function isLive(belief: BeliefRecord): boolean {
  return (
    belief.standing !== "retracted" &&
    belief.standing !== "superseded" &&
    belief.expiredAt === undefined
  );
}

function pageSlugOf(belief: BeliefRecord): string | undefined {
  const value = belief.metadata?.["pageSlug"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sectionKeyOf(belief: BeliefRecord): string | undefined {
  if (pageSlugOf(belief) === undefined) return undefined;
  const value = belief.metadata?.["sectionKey"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isPageManifest(belief: BeliefRecord): boolean {
  return pageSlugOf(belief) !== undefined && belief.metadata?.["pageMeta"] === true;
}

/** The section belief's direct parents, as written by `assertBelief()`. */
function sectionParentIds(belief: BeliefRecord): string[] {
  const raw = belief.metadata?.["derivedFromIds"];
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((value): value is string => typeof value === "string" && value.length > 0))];
}

/**
 * Structured quotes of a section. `pageQuotes` is authoritative (it pins each
 * quote to one evidence record); a belief written by an older caller that only
 * carries verified `quotes` strings is matched back to a parent evidence record
 * by content, so the reconstructed page never invents provenance.
 */
function structuredQuotes(engine: CortexEngine, belief: BeliefRecord): KnowledgePageQuote[] {
  const raw = belief.metadata?.["pageQuotes"];
  if (Array.isArray(raw)) {
    const quotes: KnowledgePageQuote[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const evidenceId = (entry as { evidenceId?: unknown }).evidenceId;
      const quote = (entry as { quote?: unknown }).quote;
      if (typeof evidenceId !== "string" || typeof quote !== "string") continue;
      const trimmed = quote.trim();
      if (trimmed.length === 0) continue;
      quotes.push({ evidenceId, quote: trimmed });
    }
    if (quotes.length > 0) return quotes;
  }
  const legacy = belief.metadata?.["quotes"];
  if (!Array.isArray(legacy)) return [];
  const parents = sectionParentIds(belief);
  const quotes: KnowledgePageQuote[] = [];
  for (const entry of legacy) {
    if (typeof entry !== "string") continue;
    const quote = entry.trim();
    if (quote.length === 0) continue;
    const evidenceId = parents.find((id) => {
      const evidence = engine.getEvidence(id);
      return typeof evidence?.content === "string" && evidence.content.includes(quote);
    });
    if (evidenceId !== undefined) quotes.push({ evidenceId, quote });
  }
  return quotes;
}

/** `ownerPrincipalId` of a principal, matching the engine's own grouping. */
function ownerOf(engine: CortexEngine, principalId: string): string {
  return engine.getPrincipal(principalId)?.ownerPrincipalId ?? principalId;
}

/**
 * Canonical evidence *root* — the retry-proof identity of a source, matching
 * the engine's host semantics and extending them to the non-HTTP schemes the
 * engine's importers write:
 *
 * - `http(s)://host/...` → `scheme://host` (so every page of one host is one
 *   root, and a retried URL of the same origin stays one root);
 * - `github://owner/repo/...` → `github://owner/repo`;
 * - `upload://...` → the full `sourceUri` (one upload is one root);
 * - any other URI → `scheme://host` when it has a host, else the URI itself;
 * - no `sourceUri` → the record's `sourceClass`, matching the engine's
 *   `domainRoot()`, so two URI-less records of the same class (e.g. from
 *   sibling agents) stay **one** root.
 */
function evidenceRootOf(evidence: {
  id: string;
  sourceUri?: string;
  sourceClass: string;
}): string {
  const uri = typeof evidence.sourceUri === "string" ? evidence.sourceUri.trim() : "";
  if (uri.length === 0) return evidence.sourceClass;
  if (uri.startsWith("upload://")) return uri;
  if (uri.startsWith("github://")) {
    const [owner, repo] = uri.slice("github://".length).split("/").filter(Boolean);
    if (owner && repo) return `github://${owner}/${repo}`;
    return uri;
  }
  try {
    const url = new URL(uri);
    if (url.host.length > 0) return `${url.protocol}//${url.host}`;
  } catch {
    // Malformed URI: fall through to the URI itself as its own root.
  }
  return uri;
}

/** Accumulators for one proof-count walk. */
interface SupportAccumulator {
  principals: Set<string>;
  roots: Set<string>;
  sources: Set<string>;
  visited: Set<string>;
}

/**
 * Walk a parent id's support closure.
 *
 * An evidence id contributes its recorder's owner, its canonical `evidenceRoot`
 * and its `sourceUri`. A belief id contributes its owner and then recurses
 * through its direct derivation parents (`why().derivedFrom`, or the exact
 * `metadata.derivedFromIds` a page section records). Retracted evidence and
 * inactive beliefs are skipped, so the count reflects the live graph.
 */
function collectSupport(
  engine: CortexEngine,
  scopeId: string,
  parentId: string,
  accumulator: SupportAccumulator,
): void {
  if (accumulator.visited.has(parentId)) return;
  accumulator.visited.add(parentId);

  const evidence = engine.getEvidence(parentId);
  if (evidence) {
    if (!isEvidenceStatusAlive(evidence.status)) return;
    accumulator.principals.add(ownerOf(engine, evidence.recordedBy));
    accumulator.roots.add(evidenceRootOf(evidence));
    if (evidence.sourceUri) accumulator.sources.add(evidence.sourceUri);
    return;
  }

  const belief = engine.getBelief(parentId);
  if (!belief || !isLive(belief)) return;
  accumulator.principals.add(belief.ownerPrincipalId);

  // Page sections (and any belief written with explicit provenance) carry
  // their exact parents; otherwise read the engine's `why` closure.
  const recordedParents = sectionParentIds(belief);
  if (recordedParents.length > 0) {
    for (const recorded of recordedParents) {
      collectSupport(engine, scopeId, recorded, accumulator);
    }
    return;
  }
  // Fall back to the belief's direct indexed derivation edges instead of a
  // full graph inspection; this keeps page loading bounded beside large scopes.
  const edges = engine.writeGateway.all<{ parent_id: string }>(
    `SELECT parent_id FROM derivations
      WHERE scope_id = ? AND child_id = ? AND parent_type IN ('evidence', 'belief')
      ORDER BY parent_type, parent_id`,
    [scopeId, belief.id],
  );
  for (const edge of edges) {
    if (typeof edge.parent_id === "string" && edge.parent_id.length > 0) {
      collectSupport(engine, scopeId, edge.parent_id, accumulator);
    }
  }
}

/** Sybil-resistant proof count for one set of direct parents. */
function computeProofCount(
  engine: CortexEngine,
  scopeId: string,
  parentIds: readonly string[],
): KnowledgePageProofCount {
  const accumulator: SupportAccumulator = {
    principals: new Set<string>(),
    roots: new Set<string>(),
    sources: new Set<string>(),
    visited: new Set<string>(),
  };
  for (const parentId of parentIds) {
    collectSupport(engine, scopeId, parentId, accumulator);
  }
  return {
    distinctEvidenceRoots: accumulator.roots.size,
    distinctPrincipals: accumulator.principals.size,
    distinctSources: accumulator.sources.size,
  };
}

function sortedSections(
  sections: readonly KnowledgePageSection[],
): KnowledgePageSection[] {
  return [...sections].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return a.sectionKey < b.sectionKey ? -1 : a.sectionKey > b.sectionKey ? 1 : 0;
  });
}

function maxPageVersion(history: readonly BeliefRecord[]): number {
  let max = 0;
  for (const belief of history) {
    const value = belief.metadata?.["pageVersion"];
    if (typeof value === "number" && Number.isFinite(value)) {
      max = Math.max(max, Math.trunc(value));
    }
  }
  return max;
}

/** Latest row of a list already ordered by `seq` ascending. */
function latestBySeq(rows: readonly BeliefRecord[]): BeliefRecord | undefined {
  let latest: BeliefRecord | undefined;
  for (const row of rows) {
    if (!latest || row.seq > latest.seq) latest = row;
  }
  return latest;
}

function pageIdOf(scopeId: string, slug: string): string {
  return `pg_${sha256Hex(canonicalize({ scopeId, slug })).slice(0, 20)}`;
}

// ---------------------------------------------------------------------------
// Why-chain reading (the engine exposes it through `graphInspect`)
// ---------------------------------------------------------------------------

/**
 * Read one belief's `why` lineage.
 *
 * `engine.why(id)` is the canonical route when a host engine exposes it;
 * otherwise `graphInspect(scope, { beliefId })` returns the identical tree.
 */
function readWhy(engine: CortexEngine, scopeId: string, beliefId: string): WhyNode | undefined {
  const candidate = (
    engine as CortexEngine & { why?: (id: string, scope?: string) => unknown }
  ).why;
  if (typeof candidate === "function") {
    const result = candidate.call(engine, beliefId, scopeId);
    if (result && typeof (result as { then?: unknown }).then === "function") {
      (result as Promise<unknown>).catch(() => undefined);
    } else if (result && typeof result === "object") {
      return result as WhyNode;
    }
  }
  try {
    return engine.graphInspect(scopeId, { beliefId }).why;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Page creation
// ---------------------------------------------------------------------------

interface PageContext {
  scopeId: string;
  slug: string;
  title: string;
}

interface NormalizedSection {
  sectionKey: string;
  heading: string;
  body: string;
  derivedFromIds: string[];
  quotes: KnowledgePageQuote[];
  order: number;
  origin: "managed" | "manual";
}

function requireScope(engine: CortexEngine, scopeId: string): void {
  if (!engine.getScope(scopeId)) {
    throw new CortexError("page.scope_not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
}

function requireSlug(slug: string): void {
  if (!SLUG_PATTERN.test(slug)) {
    throw new CortexError(
      "page.invalid_slug",
      `slug '${slug}' must match ${SLUG_PATTERN.source} (lowercase, no '#')`,
      { slug },
    );
  }
}

function requireSectionKey(sectionKey: string): void {
  if (!SECTION_KEY_PATTERN.test(sectionKey)) {
    throw new CortexError(
      "page.invalid_section_key",
      `sectionKey '${sectionKey}' must match ${SECTION_KEY_PATTERN.source} (lowercase, no '#')`,
      { sectionKey },
    );
  }
}

function requireTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new CortexError("page.invalid_title", "page title is required");
  }
  return trimmed;
}

function throwNestedPage(
  sectionKey: string,
  beliefId: string,
  claimKey: string,
  pageSlug: string | undefined,
): never {
  throw new CortexError(
    "page.cyclic_or_nested_page",
    `section '${sectionKey}' may not derive from knowledge page belief ${beliefId}`,
    {
      sectionKey,
      parentId: beliefId,
      parentClaimKey: claimKey,
      parentPageSlug: pageSlug ?? null,
    },
  );
}

function isPageClaimKey(claimKey: string | undefined): boolean {
  return typeof claimKey === "string" && claimKey.startsWith(KNOWLEDGE_PAGE_CLAIM_PREFIX);
}

/** Walk the `why()` children of an already-checked node. */
function walkWhyChildrenForPage(
  engine: CortexEngine,
  scopeId: string,
  sectionKey: string,
  why: WhyNode,
  visited: Set<string>,
): void {
  for (const edge of why.derivedFrom) {
    if (edge.parentType !== "belief") continue;
    if (edge.node) {
      if (visited.has(edge.node.beliefId)) continue;
      visited.add(edge.node.beliefId);
      const belief = engine.getBelief(edge.node.beliefId);
      const slug = belief ? pageSlugOf(belief) : undefined;
      if (isPageClaimKey(edge.node.claimKey) || slug !== undefined) {
        throwNestedPage(sectionKey, edge.node.beliefId, edge.node.claimKey, slug);
      }
      walkWhyChildrenForPage(engine, scopeId, sectionKey, edge.node, visited);
      continue;
    }
    assertNoPageAncestor(engine, scopeId, sectionKey, edge.parentId, visited);
  }
}

/**
 * Reject a belief whose derivation closure reaches a knowledge page belief.
 *
 * The closure is walked with a visited set, so shared ancestry and any cycle in
 * the derivation graph terminate. A direct page parent and a page reached
 * through a non-page bridge belief both throw the same error.
 */
function assertNoPageAncestor(
  engine: CortexEngine,
  scopeId: string,
  sectionKey: string,
  beliefId: string,
  visited: Set<string>,
): void {
  if (visited.has(beliefId)) return;
  visited.add(beliefId);
  const belief = engine.getBelief(beliefId);
  const slug = belief ? pageSlugOf(belief) : undefined;
  if ((belief !== undefined && isPageClaimKey(belief.claimKey)) || slug !== undefined) {
    throwNestedPage(sectionKey, beliefId, belief?.claimKey ?? beliefId, slug);
  }
  const why = readWhy(engine, scopeId, beliefId);
  if (!why) return;
  if (isPageClaimKey(why.claimKey)) {
    throwNestedPage(sectionKey, why.beliefId, why.claimKey, slug);
  }
  walkWhyChildrenForPage(engine, scopeId, sectionKey, why, visited);
}

/**
 * Structural invariant: a section may never cite a knowledge page belief,
 * directly **or transitively** through any derivation chain.
 *
 * Catches both a *section* belief (`claimKey` starting with `page:`) and the
 * page *manifest* belief (`metadata.pageSlug` set), at any depth, so a page can
 * never be reached through a bridge belief and the graph stays acyclic.
 */
function assertNoNestedPageParent(
  engine: CortexEngine,
  scopeId: string,
  parentIds: readonly string[],
  sectionKey: string,
): void {
  const visited = new Set<string>();
  for (const parentId of parentIds) {
    if (engine.getEvidence(parentId)) continue; // evidence is never a belief
    assertNoPageAncestor(engine, scopeId, sectionKey, parentId, visited);
  }
}

/**
 * Validate every direct parent before any write: it must exist in this scope,
 * be active, and its derivation closure must not reach a page belief.
 */
function validateParents(
  engine: CortexEngine,
  scopeId: string,
  parentIds: readonly string[],
  sectionKey: string,
): void {
  for (const parentId of parentIds) {
    const evidence = engine.getEvidence(parentId);
    if (evidence) {
      if (evidence.scopeId !== scopeId) {
        throw new CortexError(
          "page.parent_cross_scope",
          `section '${sectionKey}' cites evidence ${parentId} from another scope`,
          { sectionKey, parentId, scopeId, parentScopeId: evidence.scopeId },
        );
      }
      if (!isEvidenceStatusAlive(evidence.status)) {
        throw new CortexError(
          "page.parent_inactive",
          `section '${sectionKey}' cites ${evidence.status} evidence ${parentId}`,
          { sectionKey, parentId, status: evidence.status },
        );
      }
      continue;
    }
    const belief = engine.getBelief(parentId);
    if (!belief) {
      throw new CortexError(
        "page.parent_missing",
        `section '${sectionKey}' cites ${parentId}, which does not exist`,
        { sectionKey, parentId, scopeId },
      );
    }
    if (belief.scopeId !== scopeId) {
      throw new CortexError(
        "page.parent_cross_scope",
        `section '${sectionKey}' cites belief ${parentId} from another scope`,
        { sectionKey, parentId, scopeId, parentScopeId: belief.scopeId },
      );
    }
    if (!isLive(belief)) {
      throw new CortexError(
        "page.parent_inactive",
        `section '${sectionKey}' cites ${belief.standing} belief ${parentId}`,
        { sectionKey, parentId, standing: belief.standing },
      );
    }
  }
  assertNoNestedPageParent(engine, scopeId, parentIds, sectionKey);
}

/**
 * Pre-write tombstone check for one write's exact `(claimKey, content)` pair.
 *
 * `engine.assertBelief()` would reject a tombstoned value, but only after the
 * earlier sections of the same create/delta were already written. Doing the
 * exact same two checks up front keeps a rejected create/delta at **zero**
 * partial mutations.
 */
function assertContentNotTombstoned(
  engine: CortexEngine,
  scopeId: string,
  claimKey: string,
  content: string,
  label: string,
): void {
  const contentBlocked = engine.writeGateway.tombstoneForValue(scopeId, content);
  const claimBlocked = engine.writeGateway.findTombstone(
    scopeId,
    normalizeClaimValueKey(claimKey, content),
  );
  const blocked = contentBlocked ?? claimBlocked;
  if (blocked !== undefined) {
    throw new CortexError(
      "tombstone_blocked",
      `${label} for '${claimKey}' is value-keyed tombstoned`,
      { claimKey, tombstoneId: blocked.id, reason: blocked.reason },
    );
  }
}

function assertSectionNotTombstoned(
  engine: CortexEngine,
  scopeId: string,
  claimKey: string,
  body: string,
): void {
  assertContentNotTombstoned(engine, scopeId, claimKey, body, "section body");
}

/** The deterministic content of the page manifest row for one version. */
function pageManifestContent(slug: string, version: number, title: string): string {
  return `page ${slug} — v${version}: ${title}`;
}

function assertManifestNotTombstoned(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  version: number,
  title: string,
): void {
  assertContentNotTombstoned(
    engine,
    scopeId,
    pageClaimKey(slug),
    pageManifestContent(slug, version, title),
    "page manifest",
  );
}

/** Validate a caller-supplied section and freeze its exact writes shape. */
function normalizeSection(
  engine: CortexEngine,
  scopeId: string,
  input: KnowledgePageSectionInput,
  order: number,
): NormalizedSection {
  const sectionKey = input.sectionKey.trim();
  requireSectionKey(sectionKey);
  const heading = input.heading.trim();
  if (heading.length === 0) {
    throw new CortexError("page.empty_heading", `section '${sectionKey}' needs a heading`, {
      sectionKey,
    });
  }
  const body = input.body;
  if (body.trim().length === 0) {
    throw new CortexError("page.empty_body", `section '${sectionKey}' needs a body`, {
      sectionKey,
    });
  }
  const derivedFromIds = [
    ...new Set((input.derivedFromIds ?? []).filter((id) => typeof id === "string" && id.length > 0)),
  ];
  if (derivedFromIds.length === 0) {
    throw new CortexError(
      "page.section_without_provenance",
      `section '${sectionKey}' needs at least one evidence/belief parent`,
      { sectionKey },
    );
  }
  validateParents(engine, scopeId, derivedFromIds, sectionKey);

  const quotes: KnowledgePageQuote[] = [];
  for (const raw of input.quotes ?? []) {
    const quote = raw.quote.trim();
    if (quote.length === 0) {
      throw new CortexError("page.empty_quote", `section '${sectionKey}' has an empty quote`, {
        sectionKey,
      });
    }
    if (!derivedFromIds.includes(raw.evidenceId)) {
      throw new CortexError(
        "page.quote_not_a_parent",
        `quote in section '${sectionKey}' cites ${raw.evidenceId}, which is not a parent of the section`,
        { sectionKey, evidenceId: raw.evidenceId },
      );
    }
    const evidence = engine.getEvidence(raw.evidenceId);
    if (!evidence || evidence.scopeId !== scopeId || !isEvidenceStatusAlive(evidence.status)) {
      throw new CortexError(
        "page.quote_evidence_inactive",
        `quote in section '${sectionKey}' cites ${raw.evidenceId}, which is not active in scope ${scopeId}`,
        { sectionKey, evidenceId: raw.evidenceId },
      );
    }
    if (typeof evidence.content !== "string" || !evidence.content.includes(quote)) {
      throw new CortexError(
        "page.quote_unverified",
        `quote in section '${sectionKey}' does not appear verbatim in evidence ${raw.evidenceId}`,
        { sectionKey, evidenceId: raw.evidenceId },
      );
    }
    quotes.push({ evidenceId: raw.evidenceId, quote });
  }

  return {
    sectionKey, heading, body, derivedFromIds, quotes, order,
    origin: input.origin === "managed" ? "managed" : "manual",
  };
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function quoteSignature(quotes: readonly KnowledgePageQuote[]): string[] {
  return quotes
    .map((entry) => `${entry.evidenceId}\u0000${entry.quote}`)
    .sort();
}

/** True when the persisted section already carries exactly these bytes. */
function sectionMatches(
  engine: CortexEngine,
  belief: BeliefRecord,
  section: NormalizedSection,
): boolean {
  if (belief.content !== section.body) return false;
  if (belief.metadata?.["heading"] !== section.heading) return false;
  if (belief.metadata?.["pageOrder"] !== section.order) return false;
  if ((belief.metadata?.["pageOrigin"] ?? "manual") !== section.origin) return false;
  if (!sameStringSet(sectionParentIds(belief), section.derivedFromIds)) return false;
  return sameStringSet(quoteSignature(structuredQuotes(engine, belief)), quoteSignature(section.quotes));
}

function mintSectionBeliefId(
  engine: CortexEngine,
  parts: Record<string, unknown>,
): string {
  let nonce = 0;
  while (true) {
    const id = nonce === 0
      ? `bl_${sha256Hex(canonicalize(parts)).slice(0, 24)}`
      : `bl_${sha256Hex(canonicalize({ ...parts, nonce })).slice(0, 24)}`;
    if (!engine.getBelief(id)) return id;
    nonce += 1;
  }
}

interface SectionWriteResult {
  belief: BeliefRecord;
  changed: boolean;
}

/**
 * Persist one section through `engine.assertBelief()`.
 *
 * Three write paths, all accountable:
 *  - identical body + heading + order + parents + quotes → **no write** (zero
 *    churn);
 *  - changed body → `operation: "supersede"` with a strictly later `validAt`,
 *    so exactly this section's previous belief is replaced;
 *  - same body, changed metadata (a heading/order refresh) → a new row under
 *    the same claim key with an explicit `beliefId`; identical content is
 *    corroboration, not a replacement, so nothing is contested or lost.
 */
async function writeSection(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  page: PageContext,
  section: NormalizedSection,
  existing: BeliefRecord | undefined,
  localOnly = false,
): Promise<SectionWriteResult> {
  const beliefOptions = localOnly ? { localOnly: true } : undefined;
  const claimKey = sectionClaimKey(page.slug, section.sectionKey);
  const metadata: Record<string, unknown> = {
    pageSlug: page.slug,
    pageTitle: page.title,
    sectionKey: section.sectionKey,
    heading: section.heading,
    pageOrder: section.order,
    pageSection: true,
    pageOrigin: section.origin,
    pageManaged: section.origin === "managed",
    derivedFromIds: [...section.derivedFromIds],
    ...(section.quotes.length > 0 ? { pageQuotes: section.quotes } : {}),
  };
  const quoteStrings = section.quotes.map((entry) => entry.quote);

  if (existing && isLive(existing) && sectionMatches(engine, existing, section)) {
    return { belief: existing, changed: false };
  }

  const base = {
    scopeId: page.scopeId,
    kind: "summary" as const,
    claimKey,
    content: section.body,
    derivedFrom: [...section.derivedFromIds],
    metadata,
    ...(quoteStrings.length > 0 ? { quotes: quoteStrings } : {}),
  };

  if (existing && isLive(existing) && existing.content === section.body) {
    const beliefId = mintSectionBeliefId(engine, {
      scopeId: page.scopeId,
      claimKey,
      content: section.body,
      derivedFrom: [...section.derivedFromIds].sort(),
      heading: section.heading,
      order: section.order,
      quotes: quoteSignature(section.quotes),
      now: engine.now(),
    });
    const belief = await engine.assertBelief({ ...base, beliefId }, signer, beliefOptions);
    return { belief, changed: true };
  }

  if (existing && isLive(existing)) {
    const targetStart = existing.validAt ?? existing.recordedAt;
    const validAt = Math.max(engine.now(), targetStart + 1);
    const belief = await engine.assertBelief(
      { ...base, operation: "supersede", validAt },
      signer,
      beliefOptions,
    );
    return { belief, changed: true };
  }

  // Explicitly mint a non-colliding id for a fresh section row: republishing
  // identical text at a fixed clock may otherwise reproduce the deterministic
  // id of an earlier retracted/superseded section row under the same claim key.
  const recordedAt = engine.now();
  const beliefId = mintSectionBeliefId(engine, {
    scopeId: page.scopeId,
    kind: "summary",
    claimKey,
    content: section.body,
    derivedFrom: [...section.derivedFromIds].sort(),
    recordedAt,
    author: signer.principalId,
  });
  const belief = await engine.assertBelief({ ...base, beliefId }, signer, beliefOptions);
  return { belief, changed: true };
}

/** Evidence/belief parents the page manifest may safely derive from. */
function manifestParents(
  engine: CortexEngine,
  history: readonly BeliefRecord[],
): string[] {
  const evidence = new Set<string>();
  const beliefs = new Set<string>();
  const add = (row: BeliefRecord): void => {
    for (const parentId of sectionParentIds(row)) {
      const parentEvidence = engine.getEvidence(parentId);
      if (parentEvidence) {
        if (isEvidenceStatusAlive(parentEvidence.status)) evidence.add(parentId);
        continue;
      }
      const parentBelief = engine.getBelief(parentId);
      if (
        parentBelief &&
        isLive(parentBelief) &&
        pageSlugOf(parentBelief) === undefined &&
        !parentBelief.claimKey.startsWith(KNOWLEDGE_PAGE_CLAIM_PREFIX)
      ) {
        beliefs.add(parentId);
      }
    }
  };
  for (const row of history) {
    if (isLive(row) && sectionKeyOf(row) !== undefined) add(row);
  }
  if (evidence.size === 0 && beliefs.size === 0) {
    const latestHistoricalSection = [...history]
      .filter((row) => sectionKeyOf(row) !== undefined)
      .sort((a, b) => b.seq - a.seq)[0];
    if (latestHistoricalSection) add(latestHistoricalSection);
  }
  return [...evidence].sort().concat([...beliefs].sort());
}

/**
 * Write (or supersede) the page manifest belief — the single row that carries
 * the current `title` + `version`.
 *
 * The manifest is **not** a page section and a section may never cite it: it
 * derives from the sections' own parents, so a page's title record never
 * becomes a page-to-page edge.
 */
async function writePageManifest(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  page: PageContext,
  localOnly = false,
): Promise<number | undefined> {
  const beliefOptions = localOnly ? { localOnly: true } : undefined;
  const history = engine
    .listBeliefs(page.scopeId, true)
    .filter((belief) => pageSlugOf(belief) === page.slug);
  const version = maxPageVersion(history) + 1;
  const parents = manifestParents(engine, history);
  if (parents.length === 0) return undefined;

  const content = `page ${page.slug} — v${version}: ${page.title}`;
  const metadata: Record<string, unknown> = {
    pageSlug: page.slug,
    pageTitle: page.title,
    pageVersion: version,
    pageMeta: true,
  };
  const liveManifest = latestBySeq(
    history.filter((belief) => isPageManifest(belief) && isLive(belief)),
  );
  if (liveManifest) {
    const targetStart = liveManifest.validAt ?? liveManifest.recordedAt;
    const validAt = Math.max(engine.now(), targetStart + 1);
    await engine.assertBelief(
      {
        scopeId: page.scopeId,
        kind: "summary",
        claimKey: pageClaimKey(page.slug),
        content,
        derivedFrom: parents,
        operation: "supersede",
        validAt,
        metadata,
      },
      signer,
      beliefOptions,
    );
    return version;
  }
  await engine.assertBelief(
    {
      scopeId: page.scopeId,
      kind: "summary",
      claimKey: pageClaimKey(page.slug),
      content,
      derivedFrom: parents,
      metadata,
    },
    signer,
    beliefOptions,
  );
  return version;
}

/**
 * Create a page: every section becomes an accountable, quote-verified
 * `kind: "summary"` belief, then one manifest belief carries the title and
 * version.
 */
export async function createKnowledgePage(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  input: CreateKnowledgePageInput,
  options?: { localOnly?: boolean },
): Promise<KnowledgePage> {
  requireScope(engine, input.scopeId);
  const slug = input.slug.trim();
  requireSlug(slug);
  const title = requireTitle(input.title);
  if (!Array.isArray(input.sections) || input.sections.length === 0) {
    throw new CortexError("page.no_sections", `page '${slug}' needs at least one section`, { slug });
  }

  const existing = engine
    .listBeliefs(input.scopeId, true)
    .filter((belief) => pageSlugOf(belief) === slug);
  if (existing.length > 0) {
    throw new CortexError("page.already_exists", `page '${slug}' already exists in scope`, {
      scopeId: input.scopeId,
      slug,
    });
  }

  // A new page starts at version 1; reject a tombstoned manifest *before* the
  // first section write so the page never half-exists.
  assertManifestNotTombstoned(engine, input.scopeId, slug, 1, title);

  const seen = new Set<string>();
  const sections = input.sections.map((section, index) => {
    const normalized = normalizeSection(engine, input.scopeId, section, section.order ?? index);
    const identity = normalizeValueText(normalized.sectionKey);
    if (seen.has(identity)) {
      throw new CortexError(
        "page.duplicate_section",
        `page '${slug}' lists section '${normalized.sectionKey}' twice`,
        { slug, sectionKey: normalized.sectionKey },
      );
    }
    seen.add(identity);
    assertSectionNotTombstoned(
      engine,
      input.scopeId,
      sectionClaimKey(slug, normalized.sectionKey),
      normalized.body,
    );
    return normalized;
  });

  const page: PageContext = { scopeId: input.scopeId, slug, title };
  for (const section of sections) {
    await writeSection(engine, signer, page, section, undefined, options?.localOnly === true);
  }
  await writePageManifest(engine, signer, page, options?.localOnly === true);
  const created = loadKnowledgePageForPublication(engine, input.scopeId, slug);
  (engine as unknown as { noteKnowledgePageSnapshot?: (page: KnowledgePage) => void })
    .noteKnowledgePageSnapshot?.(created);
  return created;
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function sectionFromBelief(
  engine: CortexEngine,
  belief: BeliefRecord,
): KnowledgePageSection {
  const sectionKey = sectionKeyOf(belief) ?? "";
  const headingRaw = belief.metadata?.["heading"];
  const orderRaw = belief.metadata?.["pageOrder"];
  const derivedFromIds = sectionParentIds(belief);
  return {
    sectionKey,
    heading: typeof headingRaw === "string" && headingRaw.length > 0 ? headingRaw : sectionKey,
    body: belief.content,
    derivedFromIds,
    quotes: structuredQuotes(engine, belief),
    beliefId: belief.id,
    order: typeof orderRaw === "number" && Number.isFinite(orderRaw) ? orderRaw : 0,
    proofCount: computeProofCount(engine, belief.scopeId, derivedFromIds),
  };
}

interface PageHistoryRow {
  id: string;
  scope_id: string;
  kind: BeliefRecord["kind"];
  claim_key: string;
  content: string;
  content_hash: string;
  normalized_content: string;
  normalized_claim: string;
  integrity: BeliefRecord["integrity"];
  standing: BeliefRecord["standing"];
  author_principal_id: string;
  owner_principal_id: string;
  builder_model: string | null;
  builder_endpoint: string | null;
  valid_at: number | null;
  invalid_at: number | null;
  recorded_at: number;
  expired_at: number | null;
  superseded_by: string | null;
  supersedes_belief_id?: string | null;
  payload_hash: string;
  signature: string;
  seq: number;
  metadata_json: string | null;
}

function beliefFromPageHistoryRow(row: PageHistoryRow): BeliefRecord {
  return {
    id: row.id,
    scopeId: row.scope_id,
    kind: row.kind,
    claimKey: row.claim_key,
    content: row.content,
    contentHash: row.content_hash,
    normalizedContent: row.normalized_content,
    normalizedClaim: row.normalized_claim,
    integrity: row.integrity,
    standing: row.standing,
    authorPrincipalId: row.author_principal_id,
    ownerPrincipalId: row.owner_principal_id,
    ...(row.builder_model ? { builderModel: row.builder_model } : {}),
    ...(row.builder_endpoint ? { builderEndpoint: row.builder_endpoint } : {}),
    ...(row.valid_at !== null ? { validAt: row.valid_at } : {}),
    ...(row.invalid_at !== null ? { invalidAt: row.invalid_at } : {}),
    recordedAt: row.recorded_at,
    ...(row.expired_at !== null ? { expiredAt: row.expired_at } : {}),
    ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
    ...(row.supersedes_belief_id ? { supersedesBeliefId: row.supersedes_belief_id } : {}),
    payloadHash: row.payload_hash,
    signature: row.signature,
    seq: row.seq,
    ...(row.metadata_json
      ? { metadata: JSON.parse(row.metadata_json) as Record<string, unknown> }
      : {}),
  };
}

/**
 * Page history for one slug, read through the expression index on
 * `metadata.pageSlug`. This replaces a full-scope `listBeliefs` scan while
 * returning the same rows: canonical `page:<slug>` beliefs and legacy
 * metadata-mapped beliefs both carry `metadata.pageSlug`, and the final JS
 * filter keeps the exact old value semantics (non-string/empty slugs excluded).
 */
function loadPageHistory(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): BeliefRecord[] {
  const canonical = pageClaimKey(slug);
  const sectionPrefix = `${canonical}#`;
  const sectionUpper = `${sectionPrefix}\uffff`;
  const metadataSlug =
    "(CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.pageSlug') END)";
  return engine.writeGateway
    .all<PageHistoryRow>(
      `SELECT * FROM beliefs
        WHERE scope_id = ?
          AND (
            ${metadataSlug} = ?
            OR (
              ${metadataSlug} IS NULL
              AND (claim_key = ? OR (claim_key >= ? AND claim_key < ?))
            )
          )`,
      [scopeId, slug, canonical, sectionPrefix, sectionUpper],
    )
    .map(beliefFromPageHistoryRow)
    .filter((belief) => {
      if (pageSlugOf(belief) === slug) return true;
      if (pageSlugOf(belief) !== undefined) return false;
      return belief.claimKey === canonical || belief.claimKey.startsWith(sectionPrefix);
    })
    .sort((a, b) => a.seq - b.seq);
}

interface PublicationPageState {
  page: KnowledgePage;
  managedSectionBeliefIds: Set<string>;
}

/**
 * Reconstruct the live page from Cortex's active beliefs.
 *
 * Sections are read from live `kind: "summary"` beliefs (newest row per
 * `sectionKey`), the title/version from the live manifest with a deterministic
 * fallback to section metadata, and `proofCount` is recomputed from the live
 * parents (never from a stored number).
 */
function loadKnowledgePagePublicationState(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): PublicationPageState {
  requireScope(engine, scopeId);
  requireSlug(slug);
  const history = loadPageHistory(engine, scopeId, slug);
  if (history.length === 0) {
    throw new CortexError("page.not_found", `page '${slug}' does not exist in scope`, {
      scopeId,
      slug,
    });
  }

  const live = history.filter(isLive);
  const liveSections = new Map<string, BeliefRecord>();
  for (const belief of live) {
    const sectionKey = sectionKeyOf(belief);
    if (sectionKey === undefined) continue;
    const previous = liveSections.get(sectionKey);
    if (!previous || belief.seq > previous.seq) liveSections.set(sectionKey, belief);
  }
  const sections = sortedSections(
    [...liveSections.values()].map((belief) => sectionFromBelief(engine, belief)),
  );
  const managedSectionBeliefIds = new Set<string>();
  for (const belief of liveSections.values()) {
    if (
      belief.metadata?.["pageOrigin"] === "managed" ||
      belief.metadata?.["pageManaged"] === true
    ) {
      managedSectionBeliefIds.add(belief.id);
    }
  }

  const liveManifest = latestBySeq(live.filter(isPageManifest));
  const liveSectionRows = latestBySeq(live.filter((belief) => sectionKeyOf(belief) !== undefined));
  const historicalAny = latestBySeq(history);
  const titleOf = (belief: BeliefRecord | undefined): string | undefined => {
    const value = belief?.metadata?.["pageTitle"];
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
  };
  const title = titleOf(liveManifest) ?? titleOf(liveSectionRows) ?? titleOf(historicalAny) ?? slug;

  const recorded = history.filter(isLive).map((belief) => belief.recordedAt);
  const updatedAt =
    recorded.length > 0 ? Math.max(...recorded) : Math.max(...history.map((belief) => belief.recordedAt));

  return {
    managedSectionBeliefIds,
    page: {
      pageId: pageIdOf(scopeId, slug),
      scopeId,
      slug,
      title,
      version: Math.max(1, maxPageVersion(history)),
      updatedAt,
      sections,
    },
  };
}

export function loadKnowledgePageForPublication(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): KnowledgePage {
  return loadKnowledgePagePublicationState(engine, scopeId, slug).page;
}

/**
 * Public page projection.
 *
 * When a maintained question owns this slug, managed sections are exposed only
 * through the question's authoritative read state: a section is served with
 * the exact active text from `engine.readQuestion()`, and a withheld,
 * contested or unknown managed section is omitted so stale stored text is
 * never returned before repair. Manual sections are left untouched, and a
 * scope/slug without a question returns the stored page unchanged.
 */
export function loadKnowledgePage(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): KnowledgePage {
  const state = loadKnowledgePagePublicationState(engine, scopeId, slug);
  const page = state.page;
  let question: QuestionView;
  try {
    question = engine.readQuestion(scopeId, slug);
  } catch (error) {
    if (error instanceof CortexError && error.code === "question.not_found") return page;
    throw error;
  }
  const active = new Map<string, string>();
  for (const section of question.sections) {
    if (section.status === "active" && typeof section.text === "string") {
      active.set(section.sectionKey, section.text);
    }
  }
  const sections: KnowledgePageSection[] = [];
  for (const section of page.sections) {
    if (!state.managedSectionBeliefIds.has(section.beliefId)) {
      sections.push(section);
      continue;
    }
    const activeText = active.get(section.sectionKey);
    if (activeText === undefined) continue;
    sections.push(activeText === section.body ? section : { ...section, body: activeText });
  }
  return { ...page, sections: sortedSections(sections) };
}

// ---------------------------------------------------------------------------
// Listing pages
// ---------------------------------------------------------------------------

/**
 * Every live knowledge page in one scope, sorted by slug.
 *
 * The slug set comes from active beliefs whose `claimKey` starts with
 * `page:` (a section `page:<slug>#<sectionKey>` or a page manifest `page:<slug>`)
 * — never from a page-specific table, because the beliefs are the source of
 * truth and a page whose last section was retracted must disappear. Each slug
 * is then loaded through {@link loadKnowledgePage}; a slug with zero active
 * sections (manifest only, or every section removed) is skipped.
 *
 * Resilience: `loadKnowledgePage` selects history via `metadata.pageSlug`, so a
 * hand-written `claimKey: "page:<slug>"` belief that carries no (or a
 * mismatched) `pageSlug` metadata is an **orphan**, not a page. The listing
 * therefore requires the metadata to corroborate the claim key — otherwise one
 * stray row would make `loadKnowledgePage` throw `page.not_found` and take the
 * whole scope's listing down with it. The load step is guarded for the same
 * reason: a slug that disappears between the scan and the load is skipped.
 */
export function listKnowledgePages(engine: CortexEngine, scopeId: string): KnowledgePage[] {
  requireScope(engine, scopeId);
  const slugs = new Set<string>();
  for (const belief of engine.listBeliefs(scopeId, true)) {
    if (!isLive(belief)) continue;
    const metaSlug = pageSlugOf(belief);
    const claimKey = belief.claimKey ?? "";
    if (!claimKey.startsWith(KNOWLEDGE_PAGE_CLAIM_PREFIX)) {
      if (metaSlug !== undefined) slugs.add(metaSlug);
      continue;
    }
    // No `pageSlug` metadata: `page:<slug>` alone proves nothing.
    if (metaSlug === undefined) continue;
    const claimSlug = claimKey.slice(KNOWLEDGE_PAGE_CLAIM_PREFIX.length).split("#")[0] ?? "";
    // Mismatched metadata: the claim key names a different slug than the
    // metadata, so neither is trustworthy — treat the row as an orphan.
    if (claimSlug.length > 0 && claimSlug !== metaSlug) continue;
    slugs.add(metaSlug);
  }
  const pages: KnowledgePage[] = [];
  for (const slug of [...slugs].sort()) {
    if (!SLUG_PATTERN.test(slug)) continue;
    let page: KnowledgePage;
    try {
      page = loadKnowledgePage(engine, scopeId, slug);
    } catch (error) {
      // A page whose live history vanished between scan and load is absent,
      // never a fatal error for every other page in the scope.
      if (error instanceof CortexError && error.code === "page.not_found") continue;
      throw error;
    }
    if (page.sections.length === 0) continue;
    pages.push(page);
  }
  return pages;
}

// ---------------------------------------------------------------------------
// Structured deltas
// ---------------------------------------------------------------------------

interface PreparedDelta {
  /** Normalized upsert sections, keyed by trimmed section key (op order). */
  upserts: Map<string, NormalizedSection>;
  /** Upserts that already match the live section byte-for-byte (no write). */
  noops: Set<string>;
  /** Removal targets (pre-delta existence already proven), op order. */
  removals: Map<string, string>;
  /** Last `rename_title` in the delta, if any. */
  title?: string;
}

/**
 * Validate a whole delta before the first write: title shape, duplicate
 * normalized section keys, every removal target, and — through
 * `normalizeSection` — every upsert parent (existence, scope, active status,
 * transitive no-page closure) plus every quote.
 *
 * Tombstone checks run here too, but only for writes that will actually
 * happen: an identical no-op upsert has no body write, so a post-hoc value
 * tombstone on that body must not reject it. The planned **manifest** content
 * is checked whenever the delta will write one.
 *
 * A rejected delta therefore leaves zero partial mutations.
 */
function prepareDelta(
  engine: CortexEngine,
  scopeId: string,
  page: KnowledgePage,
  ops: readonly PageDeltaOp[],
): PreparedDelta {
  const prepared: PreparedDelta = {
    upserts: new Map<string, NormalizedSection>(),
    noops: new Set<string>(),
    removals: new Map<string, string>(),
  };
  const seen = new Set<string>();
  let nextNewOrder = nextOrder(page);

  for (const op of ops) {
    if (op.op === "rename_title") {
      prepared.title = requireTitle(op.title);
      continue;
    }
    const sectionKey = op.sectionKey.trim();
    requireSectionKey(sectionKey);
    const identity = normalizeValueText(sectionKey);
    if (seen.has(identity)) {
      throw new CortexError(
        "page.duplicate_section",
        `delta for page '${page.slug}' names section '${sectionKey}' twice`,
        { slug: page.slug, sectionKey },
      );
    }
    seen.add(identity);

    if (op.op === "remove_section") {
      const reason = op.reason.trim();
      if (reason.length === 0) {
        throw new CortexError(
          "page.remove_reason_required",
          `removing section '${sectionKey}' needs an explicit reason`,
          { sectionKey },
        );
      }
      const live = page.sections.some((section) => section.sectionKey === sectionKey);
      if (!live) {
        throw new CortexError(
          "page.section_not_found",
          `page '${page.slug}' has no live section '${sectionKey}'`,
          { scopeId, slug: page.slug, sectionKey },
        );
      }
      prepared.removals.set(sectionKey, reason);
      continue;
    }

    if (op.op !== "upsert_section") {
      const exhaustive: never = op;
      throw new CortexError("page.unknown_delta_op", `unknown delta op ${String(exhaustive)}`);
    }
    const existing = page.sections.find((section) => section.sectionKey === sectionKey);
    const order = op.order ?? existing?.order ?? nextNewOrder;
    const normalized = normalizeSection(
      engine,
      scopeId,
      {
        sectionKey: op.sectionKey,
        heading: op.heading,
        body: op.body,
        derivedFromIds: op.derivedFromIds,
        quotes: op.quotes,
        ...(op.order !== undefined ? { order: op.order } : {}),
        ...(op.origin !== undefined ? { origin: op.origin } : {}),
      },
      order,
    );
    const liveBelief = liveSectionBeliefs(engine, scopeId, page.slug, sectionKey).at(-1);
    const noop =
      liveBelief !== undefined && isLive(liveBelief) && sectionMatches(engine, liveBelief, normalized);
    if (noop) {
      prepared.noops.add(sectionKey);
    } else {
      assertSectionNotTombstoned(
        engine,
        scopeId,
        sectionClaimKey(page.slug, sectionKey),
        normalized.body,
      );
    }
    prepared.upserts.set(sectionKey, normalized);
    if (order >= nextNewOrder) nextNewOrder = order + 1;
  }

  // The manifest is written only when the delta actually changes something;
  // check its exact planned content now, before any section write.
  const plannedTitle = prepared.title ?? page.title;
  const titleChanged = prepared.title !== undefined && prepared.title !== page.title;
  const sectionWrite = [...prepared.upserts.keys()].some(
    (sectionKey) => !prepared.noops.has(sectionKey),
  );
  if (prepared.removals.size > 0 || titleChanged || sectionWrite) {
    const history = engine
      .listBeliefs(scopeId, true)
      .filter((belief) => pageSlugOf(belief) === page.slug);
    assertManifestNotTombstoned(
      engine,
      scopeId,
      page.slug,
      maxPageVersion(history) + 1,
      plannedTitle,
    );
  }
  return prepared;
}

function nextOrder(page: KnowledgePage): number {
  return page.sections.reduce((max, section) => Math.max(max, section.order), -1) + 1;
}

/** Every **live** belief that currently carries one page section. */
function liveSectionBeliefs(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  sectionKey: string,
): BeliefRecord[] {
  const claimKey = sectionClaimKey(slug, sectionKey);
  return engine
    .listBeliefs(scopeId)
    .filter(
      (belief) =>
        belief.claimKey === claimKey &&
        isLive(belief) &&
        pageSlugOf(belief) === slug &&
        sectionKeyOf(belief) === sectionKey,
    )
    .sort((a, b) => a.seq - b.seq);
}

/** The tombstone reason an intentional `remove_section()` writes, if any. */
function removedSectionReason(
  engine: CortexEngine,
  scopeId: string,
  belief: BeliefRecord,
): string | undefined {
  const tombstone = engine.writeGateway.findTombstone(
    scopeId,
    normalizeClaimValueKey(belief.claimKey, belief.content),
  );
  if (
    tombstone !== undefined &&
    typeof tombstone.reason === "string" &&
    tombstone.reason.startsWith(REMOVE_SECTION_REASON_PREFIX)
  ) {
    return tombstone.reason;
  }
  return undefined;
}

/**
 * Apply structured deltas to a live page.
 *
 * The whole delta is validated first (`prepareDelta`), so a rejected delta
 * writes nothing. Only sections named by `upsert_section` / `remove_section`
 * are touched: every other section keeps its exact `beliefId`, body, quotes and
 * provenance. `remove_section` retracts **every** live belief carrying that
 * claim key (a same-body metadata refresh may have left more than one) through
 * `engine.forget()`, with the {@link REMOVE_SECTION_REASON_PREFIX} reason so
 * freshness treats it as absent rather than stale.
 */
export async function applyPageDelta(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  slug: string,
  ops: PageDeltaOp[],
  opts: PageDeltaOptions = {},
): Promise<KnowledgePage> {
  requireScope(engine, scopeId);
  requireSlug(slug);
  let page = loadKnowledgePageForPublication(engine, scopeId, slug);
  const prepared = prepareDelta(engine, scopeId, page, ops);

  let title = prepared.title ?? page.title;
  let changed =
    prepared.title !== undefined && prepared.title !== page.title;

  for (const [sectionKey, opReason] of prepared.removals) {
    const rows = liveSectionBeliefs(engine, scopeId, slug, sectionKey);
    if (rows.length === 0) {
      throw new CortexError(
        "page.section_not_found",
        `page '${slug}' has no live section '${sectionKey}'`,
        { scopeId, slug, sectionKey },
      );
    }
    const reason = `${REMOVE_SECTION_REASON_PREFIX} ${opReason}${
      opts.reason !== undefined && opts.reason.trim().length > 0
        ? ` (${opts.reason.trim()})`
        : ""
    }`;
    for (const row of rows) {
      const forget = engine.forget({ scopeId, beliefId: row.id, reason }, signer);
      if (!forget.retractedBeliefIds.includes(row.id)) {
        throw new CortexError(
          "page.remove_section_failed",
          `section '${sectionKey}' was not retracted by the forget cascade`,
          { scopeId, slug, sectionKey, beliefId: row.id },
        );
      }
    }
    page = loadKnowledgePageForPublication(engine, scopeId, slug);
    changed = true;
  }

  for (const [sectionKey, section] of prepared.upserts) {
    if (prepared.noops.has(sectionKey)) continue; // identical live section — zero churn
    const liveRows = liveSectionBeliefs(engine, scopeId, slug, sectionKey);
    const existingBelief = liveRows.at(-1);
    const result = await writeSection(
      engine,
      signer,
      { scopeId, slug, title },
      section,
      existingBelief,
      opts.localOnly === true,
    );
    changed = changed || result.changed;
    page = loadKnowledgePageForPublication(engine, scopeId, slug);
  }

  if (changed) {
    await writePageManifest(engine, signer, { scopeId, slug, title }, opts.localOnly === true);
    page = loadKnowledgePageForPublication(engine, scopeId, slug);
  }
  (engine as unknown as { noteKnowledgePageSnapshot?: (page: KnowledgePage) => void })
    .noteKnowledgePageSnapshot?.(page);
  return page;
}

// ---------------------------------------------------------------------------
// Freshness — surgical per-section repair
// ---------------------------------------------------------------------------

interface FreshnessCounters {
  evidence: Set<string>;
  beliefs: Set<string>;
}

function walkWhy(
  engine: CortexEngine,
  scopeId: string,
  why: WhyNode | undefined,
  affected: Set<string>,
  reasons: string[],
  counters: FreshnessCounters,
  visited: Set<string>,
): void {
  if (!why || visited.has(why.beliefId)) return;
  visited.add(why.beliefId);
  counters.beliefs.add(why.beliefId);
  for (const edge of why.derivedFrom) {
    if (edge.parentType === "evidence") {
      counters.evidence.add(edge.parentId);
      if (!edge.active) {
        affected.add(edge.parentId);
        reasons.push(`derivation parent ${edge.parentId} is inactive (evidence retracted)`);
        continue;
      }
      if (edge.evidence && !isEvidenceStatusAlive(edge.evidence.status)) {
        affected.add(edge.parentId);
        reasons.push(`derivation parent ${edge.parentId} is ${edge.evidence.status}`);
      }
      continue;
    }
    counters.beliefs.add(edge.parentId);
    // Authoritative live check: `edge.active` only knows "not retracted", so a
    // transitively **superseded** ancestor would otherwise look active.
    const ancestor = engine.getBelief(edge.parentId);
    if (!ancestor) {
      affected.add(edge.parentId);
      reasons.push(`derivation parent belief ${edge.parentId} is missing`);
    } else {
      if (!isLive(ancestor)) {
        affected.add(edge.parentId);
        reasons.push(`derivation parent belief ${edge.parentId} is ${ancestor.standing}`);
      }
      // A post-hoc bridge re-assertion can add a page belief as an ancestor
      // after the section was written; that is the invariant re-surfacing.
      const ancestorPageSlug = pageSlugOf(ancestor);
      if (
        ancestor.claimKey.startsWith(KNOWLEDGE_PAGE_CLAIM_PREFIX) ||
        ancestorPageSlug !== undefined
      ) {
        affected.add(edge.parentId);
        reasons.push(
          `nested_page_ancestor: derivation parent belief ${edge.parentId} is knowledge page ${ancestor.claimKey}`,
        );
      }
    }
    if (!edge.active) {
      affected.add(edge.parentId);
      reasons.push(`derivation parent belief ${edge.parentId} is not active`);
    }
    if (edge.node) {
      walkWhy(engine, scopeId, edge.node, affected, reasons, counters, visited);
    } else {
      // `buildWhy()` truncates at depth 8 (`depth > 8`); re-read that ancestor
      // and continue with the shared visited set, matching the write-time guard.
      walkWhy(
        engine,
        scopeId,
        readWhy(engine, scopeId, edge.parentId),
        affected,
        reasons,
        counters,
        visited,
      );
    }
  }
}

/**
 * Check every section against the live graph.
 *
 * A section is stale when its **own** section belief was retracted/superseded,
 * when any direct parent is missing or inactive, when its `why()` chain
 * exposes an inactive **or superseded** ancestor (a superseded belief's
 * `edge.active` still reads true, so the live belief is re-checked
 * explicitly), or when a post-hoc bridge re-assertion introduced a page belief
 * into the live closure (`nested_page_ancestor`). A section whose parents are
 * all still active is fresh — forgetting the evidence behind section B never
 * touches section A.
 */
export function inspectPageFreshness(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): KnowledgePageFreshness {
  requireScope(engine, scopeId);
  requireSlug(slug);
  const history = engine
    .listBeliefs(scopeId, true)
    .filter((belief) => pageSlugOf(belief) === slug);
  if (history.length === 0) {
    throw new CortexError("page.not_found", `page '${slug}' does not exist in scope`, {
      scopeId,
      slug,
    });
  }

  const rowsBySection = new Map<string, BeliefRecord[]>();
  for (const belief of history) {
    const sectionKey = sectionKeyOf(belief);
    if (sectionKey === undefined) continue;
    const rows = rowsBySection.get(sectionKey) ?? [];
    rows.push(belief);
    rowsBySection.set(sectionKey, rows);
  }

  const staleSections: PageSectionFreshnessReport[] = [];
  const freshSections: string[] = [];
  const counters: FreshnessCounters = { evidence: new Set(), beliefs: new Set() };
  const reasons: string[] = [];

  for (const sectionKey of [...rowsBySection.keys()].sort()) {
    const rows = rowsBySection.get(sectionKey) ?? [];
    const latest = latestBySeq(rows);
    if (!latest) continue;
    // An intentional `remove_section()` is *absent*, not stale: the claim-key
    // tombstone it wrote says so. An evidence-retraction cascade writes no
    // such tombstone and still reports stale below.
    if (!isLive(latest) && removedSectionReason(engine, scopeId, latest) !== undefined) {
      continue;
    }
    counters.beliefs.add(latest.id);
    const affected = new Set<string>();
    const sectionReasons: string[] = [];

    for (const parentId of sectionParentIds(latest)) {
      const evidence = engine.getEvidence(parentId);
      if (evidence) {
        counters.evidence.add(parentId);
        if (!isEvidenceStatusAlive(evidence.status)) {
          affected.add(parentId);
          sectionReasons.push(`evidence ${parentId} is ${evidence.status}`);
        }
        continue;
      }
      const parentBelief = engine.getBelief(parentId);
      if (parentBelief) {
        counters.beliefs.add(parentId);
        if (!isLive(parentBelief)) {
          affected.add(parentId);
          sectionReasons.push(`parent belief ${parentId} is ${parentBelief.standing}`);
        }
        if (
          parentBelief.claimKey.startsWith(KNOWLEDGE_PAGE_CLAIM_PREFIX) ||
          pageSlugOf(parentBelief) !== undefined
        ) {
          affected.add(parentId);
          sectionReasons.push(
            `nested_page_ancestor: parent belief ${parentId} is knowledge page ${parentBelief.claimKey}`,
          );
        }
        continue;
      }
      affected.add(parentId);
      sectionReasons.push(`parent ${parentId} is missing from scope ${scopeId}`);
    }

    walkWhy(
      engine,
      scopeId,
      readWhy(engine, scopeId, latest.id),
      affected,
      sectionReasons,
      counters,
      new Set<string>(),
    );

    if (!isLive(latest)) {
      affected.add(latest.id);
      sectionReasons.unshift(
        `section belief ${latest.id} is ${latest.standing}${
          latest.expiredAt !== undefined ? ` (expired ${latest.expiredAt})` : ""
        }`,
      );
    }

    const uniqueReasons = [...new Set(sectionReasons)];
    if (uniqueReasons.length > 0) {
      staleSections.push({
        sectionKey,
        reason: uniqueReasons.join("; "),
        affectedIds: [...affected].sort(),
      });
      reasons.push(`section '${sectionKey}': ${uniqueReasons.join("; ")}`);
    } else {
      freshSections.push(sectionKey);
    }
  }

  return {
    scopeId,
    slug,
    fresh: staleSections.length === 0,
    staleSections,
    freshSections,
    checkedEvidence: counters.evidence.size,
    checkedBeliefs: counters.beliefs.size,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Deterministic Markdown of one page.
 *
 * Section order is `pageOrder`, then `sectionKey`; every section ends with its
 * provenance footnote (`[proof: N principals · M evidence roots]`) and its
 * verbatim quotes. The same page renders byte-identically on every call.
 */
export function renderKnowledgePageMarkdown(page: KnowledgePage): string {
  const lines: string[] = [];
  lines.push(`# ${page.title}`, "");
  lines.push(
    `> \`${page.slug}\` · v${page.version} · updated ${new Date(page.updatedAt).toISOString()}`,
    "",
  );
  for (const section of sortedSections(page.sections)) {
    lines.push(`## ${section.heading}`, "");
    lines.push(section.body, "");
    if (section.quotes.length > 0) {
      for (const quote of section.quotes) {
        lines.push(`> ${JSON.stringify(quote.quote)} — \`[${quote.evidenceId}]\``);
      }
      lines.push("");
    }
    lines.push(
      `[proof: ${section.proofCount.distinctPrincipals} principals · ${section.proofCount.distinctEvidenceRoots} evidence roots]`,
      "",
    );
  }
  return lines.join("\n");
}
