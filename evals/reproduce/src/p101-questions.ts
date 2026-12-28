/**
 * Proposal p101-15: independent delta versus rebuild oracle for maintained
 * question projections. Evaluator only; uses public Core APIs, never mutates
 * production semantics. Deterministic histories exercise new, withdrawn,
 * repaired, contested, batch and no-op changes with real learning drain,
 * exact surviving support / ordered standing / quote byte slices, sibling
 * invariance and store reopen.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  drainLearningIntents,
  enqueueWorkIntent,
  generateKeypair,
  listLearningWorkOrders,
  loadKnowledgePage,
  resolveQuestionSupport,
  sha256Hex,
  type KnowledgePageSection,
  type PrincipalKeypair,
  type QuestionDefinition,
  type QuestionView,
} from "@mocaos/cortex-core";

const SECTION_KEYS = ["ordinary", "cold", "pending", "batch", "sibling"] as const;
type SectionKey = (typeof SECTION_KEYS)[number];
type SectionStatus = "active" | "withheld_pending_repair" | "contested" | "unknown";
type ExpectedSection = { text: string | null; supportIds: string[]; status: SectionStatus };
type ClaimStatus = "accepted" | "contested" | "retracted" | "superseded";
type BindingState = "none" | "active" | "withheld";
type ComputedStatus = "ready" | "unknown" | "contested";

interface SectionDef {
  sectionKey: SectionKey;
  heading: string;
  claimKeys: string[];
}

const SECTION_DEFS: readonly SectionDef[] = [
  { sectionKey: "ordinary", heading: "Ordinary routes", claimKeys: ["p101.routes#ordinary"] },
  { sectionKey: "cold", heading: "Cold routes", claimKeys: ["p101.routes#cold"] },
  { sectionKey: "pending", heading: "Pending routes", claimKeys: ["p101.routes#pending"] },
  { sectionKey: "batch", heading: "Batch routes", claimKeys: ["p101.routes#batch.a", "p101.routes#batch.b"] },
  { sectionKey: "sibling", heading: "Sibling routes", claimKeys: ["p101.routes#sibling"] },
];

const ALL_CLAIM_KEYS = new Set(SECTION_DEFS.flatMap((def) => def.claimKeys));
const BASE_TIME = 1_790_000_000_000;
const LOCKED_SECTIONS: readonly SectionKey[] = ["cold", "sibling"];

function defOf(section: SectionKey): SectionDef {
  const def = SECTION_DEFS.find((entry) => entry.sectionKey === section);
  if (!def) throw new Error(`unknown section ${section}`);
  return def;
}

function claimKeyOf(section: SectionKey, index = 0): string {
  const key = defOf(section).claimKeys[index];
  if (!key) throw new Error(`missing claim key for ${section}[${index}]`);
  return key;
}

interface LedgerClaim {
  id: string;
  evidenceId: string;
  section: SectionKey;
  claimKey: string;
  content: string;
  status: ClaimStatus;
}

interface ComputedSection {
  status: ComputedStatus;
  supportIds: string[];
  text: string | null;
}

type HistoryEntry =
  | { op: "add"; claims: LedgerClaim[] }
  | { op: "contest"; claim: LedgerClaim }
  | { op: "withdraw"; evidenceIds: string[] };

interface PageSnapshot {
  sectionKey: string;
  heading: string;
  body: string;
  derivedFromIds: string[];
  quotes: Array<{ evidenceId: string; quote: string }>;
  beliefId: string;
  order: number;
}

interface PageState {
  snapshots: Map<SectionKey, PageSnapshot>;
  locked: Map<SectionKey, PageSnapshot>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function expect(errors: string[], ctx: string, condition: boolean, message: string): boolean {
  if (!condition) errors.push(`${ctx}: ${message}`);
  return condition;
}

/**
 * Exact section comparator exported for independent controls: status, text and
 * ordered support ids must all match byte-for-byte (null inclusive).
 */
export function checkExpectedSection(
  actual: { text: string | null; supportIds: string[]; status: string },
  expected: { text: string | null; supportIds: string[]; status: string },
): boolean {
  if (!actual || !expected) return false;
  if (actual.status !== expected.status) return false;
  if (actual.text !== expected.text) return false;
  if (!Array.isArray(actual.supportIds) || !Array.isArray(expected.supportIds)) return false;
  if (actual.supportIds.length !== expected.supportIds.length) return false;
  for (let index = 0; index < expected.supportIds.length; index += 1) {
    if (actual.supportIds[index] !== expected.supportIds[index]) return false;
  }
  return true;
}

function isExactUtf8ByteSlice(quote: string, content: string): boolean {
  if (typeof quote !== "string" || typeof content !== "string" || quote.length === 0) return false;
  const needle = Buffer.from(quote, "utf8");
  const haystack = Buffer.from(content, "utf8");
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let offset = 0; offset + needle.length <= haystack.length; offset += 1) {
    if (haystack.subarray(offset, offset + needle.length).equals(needle)) return true;
  }
  return false;
}

function canonicalClaims(claims: readonly LedgerClaim[]): string {
  return JSON.stringify(
    [...claims]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((claim) => [claim.id, claim.evidenceId, claim.section, claim.claimKey, claim.content, claim.status]),
  );
}

function sectionSignature(claims: readonly LedgerClaim[], section: SectionKey): string {
  return JSON.stringify(
    claims
      .filter((claim) => claim.section === section)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((claim) => [claim.id, claim.evidenceId, claim.claimKey, claim.content, claim.status]),
  );
}

function replayHistory(entries: readonly HistoryEntry[]): LedgerClaim[] {
  let claims: LedgerClaim[] = [];
  for (const entry of entries) {
    if (entry.op === "add") {
      claims = [...claims, ...entry.claims.map((claim) => ({ ...claim }))];
    } else if (entry.op === "contest") {
      claims = claims.map((claim) =>
        claim.claimKey === entry.claim.claimKey && (claim.status === "accepted" || claim.status === "contested")
          ? { ...claim, status: "contested" as const }
          : claim,
      );
      claims.push({ ...entry.claim });
    } else {
      const forgotten = new Set(entry.evidenceIds);
      claims = claims.map((claim) =>
        forgotten.has(claim.evidenceId) ? { ...claim, status: "retracted" as const } : claim,
      );
    }
  }
  return claims;
}

function computeSectionsFromClaims(
  claims: ReadonlyArray<{ id: string; claimKey: string; content: string; status: string }>,
): Record<SectionKey, ComputedSection> {
  const out = {} as Record<SectionKey, ComputedSection>;
  for (const def of SECTION_DEFS) {
    const live = claims.filter(
      (claim) =>
        def.claimKeys.includes(claim.claimKey) &&
        claim.status !== "retracted" &&
        claim.status !== "superseded",
    );
    let missing = false;
    let conflict = false;
    let nonAccepted = false;
    for (const key of def.claimKeys) {
      const rows = live.filter((claim) => claim.claimKey === key);
      if (rows.length === 0) {
        missing = true;
        continue;
      }
      const contents = new Set(rows.map((row) => row.content));
      if (contents.size > 1) conflict = true;
      for (const row of rows) {
        if (row.status === "contested") conflict = true;
        else if (row.status !== "accepted") nonAccepted = true;
      }
    }
    if (missing) {
      out[def.sectionKey] = { status: "unknown", supportIds: [], text: null };
      continue;
    }
    if (conflict) {
      out[def.sectionKey] = { status: "contested", supportIds: [], text: null };
      continue;
    }
    if (nonAccepted || live.length === 0) {
      out[def.sectionKey] = { status: "unknown", supportIds: [], text: null };
      continue;
    }
    const supportIds = [...new Set(live.map((claim) => claim.id))].sort();
    const byId = new Map(live.map((claim) => [claim.id, claim] as const));
    const texts: string[] = [];
    for (const id of supportIds) {
      const claim = byId.get(id);
      if (claim && !texts.includes(claim.content)) texts.push(claim.content);
    }
    out[def.sectionKey] = { status: "ready", supportIds, text: texts.join("\n") };
  }
  return out;
}

function postDrainSections(computed: Record<SectionKey, ComputedSection>): Record<SectionKey, ExpectedSection> {
  const out = {} as Record<SectionKey, ExpectedSection>;
  for (const key of SECTION_KEYS) {
    const section = computed[key];
    if (section.status === "ready") {
      out[key] = { status: "active", text: section.text, supportIds: [...section.supportIds] };
    } else if (section.status === "contested") {
      out[key] = { status: "contested", text: null, supportIds: [] };
    } else {
      out[key] = { status: "unknown", text: null, supportIds: [] };
    }
  }
  return out;
}

function preDrainSection(
  computed: ComputedSection,
  binding: BindingState,
  hasPublicationLedger: boolean,
): ExpectedSection {
  if (computed.status === "contested") return { status: "contested", text: null, supportIds: [] };
  if (computed.status === "unknown") {
    return binding === "active"
      ? { status: "withheld_pending_repair", text: null, supportIds: [] }
      : { status: "unknown", text: null, supportIds: [] };
  }
  if (binding === "none") {
    if (hasPublicationLedger) {
      return { status: "unknown", text: null, supportIds: [] };
    }
    return { status: "active", text: computed.text, supportIds: [...computed.supportIds] };
  }
  return { status: "withheld_pending_repair", text: null, supportIds: [...computed.supportIds] };
}

function verifyView(
  actual: QuestionView,
  expected: Record<SectionKey, ExpectedSection>,
  scopeId: string,
  slug: string,
  ctx: string,
  errors: string[],
  expectedRevision?: string,
): QuestionView {
  if (!expect(errors, ctx, Boolean(actual) && typeof actual === "object", "malformed QuestionView")) {
    return actual;
  }
  expect(errors, ctx, actual.scopeId === scopeId, `scopeId ${String(actual.scopeId)} != ${scopeId}`);
  expect(errors, ctx, actual.slug === slug, `slug ${String(actual.slug)} != ${slug}`);
  expect(errors, ctx, typeof actual.revision === "string" && actual.revision.length > 0, "empty revision");
  if (expectedRevision !== undefined) {
    expect(errors, ctx, actual.revision === expectedRevision, `revision ${String(actual.revision)} != ${expectedRevision}`);
  }
  const sections = Array.isArray(actual.sections) ? actual.sections : [];
  expect(errors, ctx, sections.length === SECTION_KEYS.length, `section count ${sections.length} != ${SECTION_KEYS.length}`);
  const keys = sections.map((section) => section?.sectionKey).join(",");
  expect(errors, ctx, keys === SECTION_KEYS.join(","), `section keys [${keys}] != [${SECTION_KEYS.join(",")}]`);
  for (const key of SECTION_KEYS) {
    const got = sections.find((section) => section?.sectionKey === key);
    const want = expected[key];
    if (!expect(errors, ctx, Boolean(got), `missing section ${key}`)) continue;
    if (!got) continue;
    const ok = checkExpectedSection(
      { text: got.text, supportIds: got.supportIds, status: got.status },
      want,
    );
    if (!ok) {
      errors.push(
        `${ctx} ${key}: expected ${JSON.stringify(want)} got ${JSON.stringify({ text: got.text, supportIds: got.supportIds, status: got.status })}`,
      );
    }
  }
  return actual;
}

function verifyUnderlying(
  engine: CortexEngine,
  scopeId: string,
  claims: readonly LedgerClaim[],
  ctx: string,
  errors: string[],
): void {
  const trackedRows = engine
    .listBeliefs(scopeId, true)
    .filter((belief) => ALL_CLAIM_KEYS.has(belief.claimKey));
  const trackedById = new Map(trackedRows.map((belief) => [belief.id, belief] as const));
  const claimIds = new Set(claims.map((claim) => claim.id));

  for (const row of trackedRows) {
    expect(errors, ctx, claimIds.has(row.id), `unexpected tracked belief ${row.id} for ${row.claimKey}`);
  }

  const ledgerComputed = computeSectionsFromClaims(claims);
  const rawComputed = computeSectionsFromClaims(
    trackedRows.map((belief) => ({
      id: belief.id,
      claimKey: belief.claimKey,
      content: belief.content,
      status: belief.standing,
    })),
  );
  for (const key of SECTION_KEYS) {
    const a = ledgerComputed[key];
    const b = rawComputed[key];
    const same = a.status === b.status &&
      a.text === b.text &&
      a.supportIds.length === b.supportIds.length &&
      a.supportIds.every((id, index) => id === b.supportIds[index]);
    expect(errors, ctx, same, `independent Core rebuild disagrees on ${key}: ledger ${JSON.stringify(a)} core ${JSON.stringify(b)}`);
  }

  const evidenceRows = engine.listEvidence(scopeId, true, true);
  const expectedEvidenceIds = new Set(claims.map((claim) => claim.evidenceId));
  expect(
    errors,
    ctx,
    evidenceRows.length === expectedEvidenceIds.size,
    `evidence rows ${evidenceRows.length} != expected roots ${expectedEvidenceIds.size}`,
  );
  const evidenceIds = new Set(evidenceRows.map((row) => row.id));
  for (const id of expectedEvidenceIds) expect(errors, ctx, evidenceIds.has(id), `missing evidence root ${id}`);

  for (const claim of claims) {
    const belief = trackedById.get(claim.id) ?? engine.getBelief(claim.id);
    if (!expect(errors, ctx, Boolean(belief), `missing belief ${claim.id}`)) continue;
    if (!belief) continue;
    expect(errors, ctx, belief.scopeId === scopeId, `belief ${claim.id} scope mismatch`);
    expect(errors, ctx, belief.claimKey === claim.claimKey, `belief ${claim.id} claimKey mismatch`);
    expect(errors, ctx, belief.standing === claim.status, `belief ${claim.id} standing ${belief.standing} != ${claim.status}`);
    if (claim.status === "accepted" || claim.status === "contested") {
      expect(errors, ctx, belief.content === claim.content, `belief ${claim.id} content changed`);
    }
    const evidence = engine.getEvidence(claim.evidenceId);
    if (!expect(errors, ctx, Boolean(evidence), `missing evidence ${claim.evidenceId}`)) continue;
    if (!evidence) continue;
    expect(errors, ctx, evidence.scopeId === scopeId, `evidence ${claim.evidenceId} scope mismatch`);
    if (claim.status === "retracted") {
      expect(errors, ctx, evidence.status === "retracted", `evidence ${claim.evidenceId} status ${evidence.status} != retracted`);
      expect(errors, ctx, resolveQuestionSupport(engine, scopeId, claim.id, engine.now()) === null, `retracted support ${claim.id} still resolves`);
      continue;
    }
    expect(errors, ctx, evidence.status === "active" || (evidence.status as string) === "archived", `evidence ${claim.evidenceId} not alive: ${evidence.status}`);
    const evidenceContent = typeof evidence.content === "string" ? evidence.content : "";
    expect(errors, ctx, evidenceContent === claim.content, `evidence ${claim.evidenceId} content mismatch`);
    expect(errors, ctx, evidence.contentHash === sha256Hex(claim.content), `evidence ${claim.evidenceId} hash mismatch`);
    expect(errors, ctx, isExactUtf8ByteSlice(claim.content, evidenceContent), `quote is not an exact UTF-8 byte slice for ${claim.evidenceId}`);
    if (claim.status === "contested") {
      expect(errors, ctx, resolveQuestionSupport(engine, scopeId, claim.id, engine.now()) === null, `contested support ${claim.id} resolves`);
      continue;
    }
    const support = resolveQuestionSupport(engine, scopeId, claim.id, engine.now());
    if (!expect(errors, ctx, Boolean(support), `accepted support ${claim.id} did not resolve`)) continue;
    if (!support) continue;
    expect(errors, ctx, support.beliefId === claim.id, `support id ${support.beliefId} != ${claim.id}`);
    expect(errors, ctx, support.text === claim.content, `support text changed for ${claim.id}`);
    expect(errors, ctx, Array.isArray(support.quotes), `support quotes missing for ${claim.id}`);
    const quotes = Array.isArray(support.quotes) ? support.quotes : [];
    expect(errors, ctx, quotes.length === 1, `support ${claim.id} quote count ${quotes.length} != 1`);
    const quote = quotes[0];
    if (quote) {
      expect(errors, ctx, quote.evidenceId === claim.evidenceId, `support quote evidence ${quote.evidenceId} != ${claim.evidenceId}`);
      expect(errors, ctx, quote.quote === claim.content, `support quote text changed for ${claim.id}`);
      expect(errors, ctx, isExactUtf8ByteSlice(quote.quote, evidenceContent), `returned quote is not a byte slice for ${claim.id}`);
    }
    const rawBindings = belief.metadata?.["quoteBindings"];
    if (Array.isArray(rawBindings)) {
      expect(errors, ctx, rawBindings.length === 1, `quoteBindings count ${rawBindings.length} != 1 for ${claim.id}`);
      for (const raw of rawBindings) {
        if (!raw || typeof raw !== "object") {
          expect(errors, ctx, false, `malformed quoteBinding for ${claim.id}`);
          continue;
        }
        const record = raw as Record<string, unknown>;
        const boundQuote = record["quote"];
        expect(errors, ctx, record["evidenceId"] === claim.evidenceId, `quoteBinding evidence mismatch for ${claim.id}`);
        expect(errors, ctx, record["scopeId"] === scopeId, `quoteBinding scope mismatch for ${claim.id}`);
        expect(errors, ctx, record["revision"] === evidence.contentHash, `quoteBinding revision mismatch for ${claim.id}`);
        expect(errors, ctx, typeof boundQuote === "string", `quoteBinding quote missing for ${claim.id}`);
        if (typeof boundQuote === "string") {
          expect(errors, ctx, boundQuote === claim.content, `quoteBinding quote changed for ${claim.id}`);
          expect(errors, ctx, record["quoteDigest"] === sha256Hex(boundQuote), `quoteBinding digest mismatch for ${claim.id}`);
          expect(errors, ctx, isExactUtf8ByteSlice(boundQuote, evidenceContent), `quoteBinding is not a byte slice for ${claim.id}`);
        }
        const startOffset = record["startOffset"];
        const endOffset = record["endOffset"];
        if (typeof startOffset === "number" && typeof endOffset === "number") {
          const sliceOk = startOffset >= 0 && endOffset > startOffset && endOffset <= evidenceContent.length &&
            evidenceContent.slice(startOffset, endOffset) === claim.content;
          expect(errors, ctx, sliceOk, `quoteBinding offsets [${startOffset},${endOffset}) do not equal the declared slice for ${claim.id}`);
        } else {
          expect(errors, ctx, false, `quoteBinding offsets missing for ${claim.id}`);
        }
      }
    }
  }

  for (const key of SECTION_KEYS) {
    const computed = ledgerComputed[key];
    if (computed.status !== "ready") continue;
    const sorted = [...computed.supportIds].sort();
    expect(
      errors,
      ctx,
      computed.supportIds.length === sorted.length && computed.supportIds.every((id, index) => id === sorted[index]),
      `supportIds for ${key} are not ranked in exact order`,
    );
    for (const id of computed.supportIds) {
      const belief = engine.getBelief(id);
      expect(errors, ctx, belief?.standing === "accepted", `active support ${id} in ${key} is not accepted`);
    }
  }
}

function pageSectionSnapshot(section: KnowledgePageSection): PageSnapshot {
  return {
    sectionKey: section.sectionKey,
    heading: section.heading,
    body: section.body,
    derivedFromIds: [...section.derivedFromIds],
    quotes: section.quotes.map((quote) => ({ evidenceId: quote.evidenceId, quote: quote.quote })),
    beliefId: section.beliefId,
    order: section.order,
  };
}

function samePageSnapshot(a: PageSnapshot, b: PageSnapshot): boolean {
  return a.sectionKey === b.sectionKey &&
    a.heading === b.heading &&
    a.body === b.body &&
    a.beliefId === b.beliefId &&
    a.order === b.order &&
    a.derivedFromIds.length === b.derivedFromIds.length &&
    a.derivedFromIds.every((id, index) => id === b.derivedFromIds[index]) &&
    a.quotes.length === b.quotes.length &&
    a.quotes.every((quote, index) => quote.evidenceId === b.quotes[index]?.evidenceId && quote.quote === b.quotes[index]?.quote);
}

function verifyPage(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  computed: Record<SectionKey, ComputedSection>,
  claims: readonly LedgerClaim[],
  changed: ReadonlySet<SectionKey>,
  state: PageState,
  ctx: string,
  errors: string[],
): void {
  let page: ReturnType<typeof loadKnowledgePage>;
  try {
    page = loadKnowledgePage(engine, scopeId, slug);
  } catch (error) {
    expect(errors, ctx, false, `loadKnowledgePage threw ${messageOf(error)}`);
    return;
  }
  const activeKeys = SECTION_KEYS.filter((key) => computed[key].status === "ready");
  const pageKeys = page.sections.map((section) => section.sectionKey).sort();
  expect(
    errors,
    ctx,
    pageKeys.length === activeKeys.length && activeKeys.every((key) => pageKeys.includes(key)),
    `page sections [${pageKeys.join(",")}] != expected active [${[...activeKeys].sort().join(",")}]`,
  );
  const claimsById = new Map(claims.map((claim) => [claim.id, claim] as const));
  const nextSnapshots = new Map<SectionKey, PageSnapshot>();
  for (const key of activeKeys) {
    const section = page.sections.find((entry) => entry.sectionKey === key);
    if (!expect(errors, ctx, Boolean(section), `page missing active section ${key}`)) continue;
    if (!section) continue;
    const sectionKey = key;
    const supportIds = computed[sectionKey].supportIds;
    const expectedText = computed[sectionKey].text;
    const expectedQuotes: Array<{ evidenceId: string; quote: string }> = [];
    const expectedDerived: string[] = [];
    for (const id of supportIds) {
      const claim = claimsById.get(id);
      if (!claim) {
        expect(errors, ctx, false, `missing ledger claim ${id} for ${sectionKey}`);
        continue;
      }
      expectedQuotes.push({ evidenceId: claim.evidenceId, quote: claim.content });
      if (!expectedDerived.includes(id)) expectedDerived.push(id);
      if (!expectedDerived.includes(claim.evidenceId)) expectedDerived.push(claim.evidenceId);
    }
    expect(errors, ctx, section.body === expectedText, `page ${sectionKey} body mismatch`);
    expect(errors, ctx, section.heading === defOf(sectionKey).heading, `page ${sectionKey} heading mismatch`);
    expect(errors, ctx, section.derivedFromIds.length === expectedDerived.length && section.derivedFromIds.every((id, index) => id === expectedDerived[index]), `page ${sectionKey} derivedFromIds mismatch`);
    expect(errors, ctx, section.quotes.length === expectedQuotes.length, `page ${sectionKey} quote count ${section.quotes.length} != ${expectedQuotes.length}`);
    for (let index = 0; index < expectedQuotes.length; index += 1) {
      const want = expectedQuotes[index];
      const got = section.quotes[index];
      if (!want) continue;
      expect(errors, ctx, Boolean(got) && got?.evidenceId === want.evidenceId && got?.quote === want.quote, `page ${sectionKey} quote ${index} mismatch`);
      if (got) {
        const evidence = engine.getEvidence(want.evidenceId);
        const evidenceContent = typeof evidence?.content === "string" ? evidence.content : "";
        expect(errors, ctx, isExactUtf8ByteSlice(got.quote, evidenceContent), `page ${sectionKey} quote ${index} is not an exact byte slice`);
      }
    }
    const snap = pageSectionSnapshot(section);
    const locked = state.locked.get(key);
    if (locked) {
      expect(errors, ctx, samePageSnapshot(snap, locked), `locked sibling page section ${key} changed`);
    } else {
      const previous = state.snapshots.get(key);
      if (previous && !changed.has(key)) {
        expect(errors, ctx, samePageSnapshot(snap, previous), `unaffected page section ${key} bytes changed`);
      }
    }
    if (LOCKED_SECTIONS.includes(key) && !state.locked.has(key)) state.locked.set(key, snap);
    nextSnapshots.set(key, snap);
  }
  state.snapshots = nextSnapshots;
}

function verifySettled(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  claims: readonly LedgerClaim[],
  computed: Record<SectionKey, ComputedSection>,
  expectedViews: Record<SectionKey, ExpectedSection>,
  changed: ReadonlySet<SectionKey>,
  pageState: PageState,
  ctx: string,
  errors: string[],
  expectedRevision?: string,
): string {
  const view = engine.readQuestion(scopeId, slug);
  verifyView(view, expectedViews, scopeId, slug, ctx, errors, expectedRevision);
  const preview = engine.previewQuestion(scopeId, slug);
  const clean = Boolean(preview) && Array.isArray(preview.changed) && preview.changed.length === 0 && typeof preview.revision === "string";
  expect(errors, ctx, clean, `post-drain preview not clean: ${JSON.stringify(preview?.changed ?? null)}`);
  if (clean) {
    expect(errors, ctx, preview.revision === view.revision, `preview revision ${preview.revision} != view revision ${view.revision}`);
  }
  verifyUnderlying(engine, scopeId, claims, `${ctx} settled`, errors);
  verifyPage(engine, scopeId, slug, computed, claims, changed, pageState, `${ctx} settled`, errors);
  return typeof view?.revision === "string" ? view.revision : "";
}

async function addSingleClaim(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  seq: number,
  stepLabel: string,
  section: SectionKey,
  content: string,
  claims: LedgerClaim[],
  history: HistoryEntry[],
  errors: string[],
  ctx: string,
): Promise<LedgerClaim> {
  const claimKey = claimKeyOf(section);
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri: `https://p101.example.org/seq/${seq}/${section}/${stepLabel}`,
    },
    signer,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidence.id],
      quotes: [content],
    },
    signer,
  );
  expect(errors, ctx, belief.standing === "accepted", `new claim ${section} standing ${belief.standing} != accepted`);
  expect(errors, ctx, belief.content === content, `new claim ${section} content mismatch`);
  const claim: LedgerClaim = {
    id: belief.id,
    evidenceId: evidence.id,
    section,
    claimKey,
    content,
    status: "accepted",
  };
  claims.push(claim);
  history.push({ op: "add", claims: [{ ...claim }] });
  return claim;
}

async function addBatchSectionClaims(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  seq: number,
  step: number,
  label: string,
  contents: [string, string],
  claims: LedgerClaim[],
  history: HistoryEntry[],
  errors: string[],
  ctx: string,
): Promise<void> {
  const specs = [
    { section: "batch" as const, claimKey: claimKeyOf("batch", 0), content: contents[0] },
    { section: "batch" as const, claimKey: claimKeyOf("batch", 1), content: contents[1] },
  ];
  const evidenceInputs = specs.map((spec, index) => ({
    scopeId,
    content: spec.content,
    sourceUri: `https://p101.example.org/seq/${seq}/batch/${label}-${index}-step-${step}`,
  }));
  const evidenceResult = await engine.recordEvidenceBatch(evidenceInputs, signer);
  expect(errors, ctx, evidenceResult.blocked.length === 0, `batch evidence blocked ${evidenceResult.blocked.length}`);
  expect(errors, ctx, evidenceResult.duplicates.length === 0, `batch evidence duplicates ${evidenceResult.duplicates.length}`);
  expect(errors, ctx, evidenceResult.records.length === specs.length, `batch evidence records ${evidenceResult.records.length} != ${specs.length}`);
  const evidenceByHash = new Map(evidenceResult.records.map((record) => [record.contentHash, record] as const));
  const evidenceIds: string[] = [];
  for (const spec of specs) {
    const record = evidenceByHash.get(sha256Hex(spec.content));
    if (!record) throw new Error(`${ctx}: missing batch evidence for ${spec.claimKey}`);
    evidenceIds.push(record.id);
  }
  const beliefInputs = specs.map((spec, index) => ({
    scopeId,
    kind: "fact" as const,
    claimKey: spec.claimKey,
    content: spec.content,
    derivedFrom: [evidenceIds[index] as string],
    quotes: [spec.content],
  }));
  const beliefResult = await engine.assertBeliefBatch(beliefInputs, signer);
  expect(errors, ctx, beliefResult.failed.length === 0, `batch belief failures ${beliefResult.failed.length}`);
  expect(errors, ctx, beliefResult.beliefs.length === specs.length, `batch beliefs ${beliefResult.beliefs.length} != ${specs.length}`);
  const added: LedgerClaim[] = [];
  for (const spec of specs) {
    const belief = beliefResult.beliefs.find(
      (entry) => entry.claimKey === spec.claimKey && entry.content === spec.content,
    );
    if (!belief) throw new Error(`${ctx}: missing committed batch belief for ${spec.claimKey}`);
    expect(errors, ctx, belief.standing === "accepted", `batch claim ${spec.claimKey} standing ${belief.standing} != accepted`);
    const evidenceId = evidenceIds[specs.findIndex((entry) => entry.claimKey === spec.claimKey)] as string;
    const claim: LedgerClaim = {
      id: belief.id,
      evidenceId,
      section: spec.section,
      claimKey: spec.claimKey,
      content: spec.content,
      status: "accepted",
    };
    claims.push(claim);
    added.push({ ...claim });
  }
  history.push({ op: "add", claims: added });
}

async function addContestClaim(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  seq: number,
  step: number,
  section: SectionKey,
  content: string,
  claims: LedgerClaim[],
  history: HistoryEntry[],
  errors: string[],
  ctx: string,
): Promise<void> {
  const claimKey = claimKeyOf(section);
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri: `https://p101.example.org/seq/${seq}/${section}/contest-step-${step}`,
    },
    signer,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey,
      operation: "contest",
      content,
      derivedFrom: [evidence.id],
      quotes: [content],
    },
    signer,
  );
  expect(errors, ctx, belief.standing === "contested", `contest claim ${section} standing ${belief.standing} != contested`);
  for (const claim of claims) {
    if (claim.claimKey === claimKey && (claim.status === "accepted" || claim.status === "contested")) {
      claim.status = "contested";
    }
  }
  const claim: LedgerClaim = {
    id: belief.id,
    evidenceId: evidence.id,
    section,
    claimKey,
    content,
    status: "contested",
  };
  claims.push(claim);
  history.push({ op: "contest", claim: { ...claim } });
}

function liveEvidenceIdsForSection(claims: readonly LedgerClaim[], section: SectionKey): string[] {
  const ids = new Set<string>();
  for (const claim of claims) {
    if (claim.section !== section) continue;
    if (claim.status === "accepted" || claim.status === "contested") ids.add(claim.evidenceId);
  }
  return [...ids].sort();
}

function withdrawSection(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  seq: number,
  step: number,
  section: SectionKey,
  batch: boolean,
  claims: LedgerClaim[],
  history: HistoryEntry[],
  errors: string[],
  ctx: string,
): void {
  const evidenceIds = liveEvidenceIdsForSection(claims, section);
  if (!expect(errors, ctx, evidenceIds.length > 0, `no live evidence to withdraw for ${section}`)) return;
  if (batch && evidenceIds.length > 1) {
    const result = engine.forgetEvidenceBatch(
      {
        scopeId,
        evidenceIds,
        reason: `p101 ${section} batch withdrawal seq ${seq} step ${step}`,
      },
      signer,
    );
    expect(errors, ctx, result.failedEvidenceIds.length === 0, `batch withdrawal failed ids ${result.failedEvidenceIds.length}`);
    for (const id of evidenceIds) {
      expect(errors, ctx, result.retractedEvidenceIds.includes(id), `batch withdrawal missed ${id}`);
    }
  } else {
    for (const evidenceId of evidenceIds) {
      const result = engine.forget(
        { evidenceId, reason: `p101 ${section} withdrawal seq ${seq} step ${step}` },
        signer,
      );
      expect(errors, ctx, result.retractedEvidenceIds.includes(evidenceId), `withdrawal missed ${evidenceId}`);
    }
  }
  const forgotten = new Set(evidenceIds);
  for (const claim of claims) {
    if (forgotten.has(claim.evidenceId)) claim.status = "retracted";
  }
  history.push({ op: "withdraw", evidenceIds });
}

async function performStep(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  seq: number,
  step: number,
  claims: LedgerClaim[],
  history: HistoryEntry[],
  errors: string[],
  ctx: string,
): Promise<void> {
  const computed = computeSectionsFromClaims(claims);
  if (step < 10) {
    if (step === 0) {
      await addSingleClaim(engine, scopeId, signer, seq, "new-pending", "pending", `Pending parcels for sequence ${seq} route to the Amber depot.`, claims, history, errors, ctx);
    } else if (step === 1) {
      // no-op
    } else if (step === 2) {
      await addBatchSectionClaims(
        engine, scopeId, signer, seq, step, "new",
        [
          `Batch A parcels for sequence ${seq} route to the Cobalt depot.`,
          `Batch B parcels for sequence ${seq} route to the Copper depot.`,
        ],
        claims, history, errors, ctx,
      );
    } else if (step === 3) {
      withdrawSection(engine, scopeId, signer, seq, step, "pending", false, claims, history, errors, ctx);
    } else if (step === 4) {
      await addSingleClaim(engine, scopeId, signer, seq, "repair-pending", "pending", `Pending parcels for sequence ${seq} route to the Violet depot after repair.`, claims, history, errors, ctx);
    } else if (step === 5) {
      await addContestClaim(engine, scopeId, signer, seq, step, "ordinary", `Ordinary parcels for sequence ${seq} contest the Blue depot and route to the Red depot.`, claims, history, errors, ctx);
    } else if (step === 6) {
      withdrawSection(engine, scopeId, signer, seq, step, "ordinary", true, claims, history, errors, ctx);
    } else if (step === 7) {
      await addSingleClaim(engine, scopeId, signer, seq, "repair-ordinary", "ordinary", `Ordinary parcels for sequence ${seq} route to the Orange depot after repair.`, claims, history, errors, ctx);
    } else if (step === 8) {
      withdrawSection(engine, scopeId, signer, seq, step, "batch", true, claims, history, errors, ctx);
    } else {
      await addBatchSectionClaims(
        engine, scopeId, signer, seq, step, "repair",
        [
          `Batch A parcels for sequence ${seq} route to the Navy depot at repair step ${step}.`,
          `Batch B parcels for sequence ${seq} route to the Plum depot at repair step ${step}.`,
        ],
        claims, history, errors, ctx,
      );
    }
    return;
  }
  const slot = (step - 10) % 4;
  if (slot === 0 || slot === 2) {
    if (computed.pending.status === "ready") {
      withdrawSection(engine, scopeId, signer, seq, step, "pending", false, claims, history, errors, ctx);
    } else {
      await addSingleClaim(engine, scopeId, signer, seq, `repair-pending-${step}`, "pending", `Pending parcels for sequence ${seq} route to the Silver depot at step ${step}.`, claims, history, errors, ctx);
    }
  }
  // slot 1 and 3 are no-ops.
}

async function runSequence(
  seq: number,
  steps: number,
  errors: string[],
): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), `p101-questions-${seq}-`));
  const dbPath = join(dir, "questions.db");
  const now = BASE_TIME + seq * 1000;
  let engine: CortexEngine | undefined;
  let revisions = 0;
  try {
    engine = new CortexEngine({ dbPath, now: () => now });
    const signer = generateKeypair(`human:p101-questions-${seq}`, "human");
    engine.registerPrincipal(signer);
    const scopeId = engine.createScope(
      { id: `p101-scope-${seq}`, name: `p101 questions sequence ${seq}`, kind: "private" },
      signer,
    ).id;
    const slug = "routes";
    const claims: LedgerClaim[] = [];
    const history: HistoryEntry[] = [];
    const bindings = Object.fromEntries(SECTION_KEYS.map((key) => [key, "none"])) as Record<SectionKey, BindingState>;
    const pageState: PageState = { snapshots: new Map(), locked: new Map() };
    const definition: QuestionDefinition = {
      scopeId,
      slug,
      title: "Dispatch routes",
      question: `Where should sequence ${seq} parcels route tonight?`,
      sections: SECTION_DEFS.map((def) => ({
        sectionKey: def.sectionKey,
        heading: def.heading,
        claimKeys: [...def.claimKeys],
      })),
    };

    await addSingleClaim(engine, scopeId, signer, seq, "initial", "ordinary", `Ordinary parcels for sequence ${seq} route to the Blue depot.`, claims, history, errors, `seq ${seq} initial`);
    await addSingleClaim(engine, scopeId, signer, seq, "initial", "cold", `Cold parcels for sequence ${seq} route to the Green depot.`, claims, history, errors, `seq ${seq} initial`);
    await addSingleClaim(engine, scopeId, signer, seq, "initial", "sibling", `Sibling parcels for sequence ${seq} route to the Gold depot.`, claims, history, errors, `seq ${seq} initial`);
    expect(errors, `seq ${seq} initial`, canonicalClaims(claims) === canonicalClaims(replayHistory(history)), "initial delta ledger differs from rebuild");
    const initialComputed = computeSectionsFromClaims(claims);
    verifyUnderlying(engine, scopeId, claims, `seq ${seq} initial`, errors);

    const defined = engine.defineQuestion(definition, signer);
    expect(errors, `seq ${seq} initial`, Boolean(defined) && typeof defined.revision === "string" && defined.revision.length > 0, "defineQuestion revision missing");
    const initialPreview = engine.previewQuestion(scopeId, slug);
    expect(errors, `seq ${seq} initial`, Array.isArray(initialPreview.changed), "initial preview malformed");
    const initialChangedSet = new Set<SectionKey>(
      SECTION_KEYS.filter((key) => initialComputed[key].status === "ready"),
    );
    const initialPreviewKeys = [...(initialPreview.changed ?? [])].sort().join(",");
    const initialWantKeys = [...initialChangedSet].sort().join(",");
    expect(errors, `seq ${seq} initial`, initialPreviewKeys === initialWantKeys, `initial preview changed [${initialPreviewKeys}] != [${initialWantKeys}]`);

    let revisionCounter = 1000;
    revisionCounter += 1;
    enqueueWorkIntent(engine, scopeId, "learning.refresh_question", slug, revisionCounter, signer);
    const initialDrain = await drainLearningIntents(engine, scopeId, 10, signer);
    expect(errors, `seq ${seq} initial`, initialDrain.processed === 1, `initial drain processed ${initialDrain.processed} != 1`);
    expect(errors, `seq ${seq} initial`, initialDrain.completed.length === 1, `initial drain completed ${initialDrain.completed.length} != 1`);
    expect(errors, `seq ${seq} initial`, initialDrain.failed.length === 0, `initial drain failed ${initialDrain.failed.length}`);
    expect(errors, `seq ${seq} initial`, initialDrain.skipped === 0, `initial drain skipped ${initialDrain.skipped}`);
    expect(errors, `seq ${seq} initial`, initialDrain.refreshed.length === 1 && initialDrain.refreshed[0]?.slug === slug, "initial drain refreshed entry mismatch");
    expect(errors, `seq ${seq} initial`, initialDrain.refreshed[0]?.outcome === "updated", `initial drain outcome ${initialDrain.refreshed[0]?.outcome} != updated`);
    expect(errors, `seq ${seq} initial`, listLearningWorkOrders(engine, scopeId, 100).length === 0, "initial drain left eligible learning work");

    for (const key of SECTION_KEYS) {
      if (initialComputed[key].status === "ready") bindings[key] = "active";
    }
    let settledViews = postDrainSections(initialComputed);
    let settledRevision = verifySettled(
      engine, scopeId, slug, claims, initialComputed, settledViews, initialChangedSet, pageState,
      `seq ${seq} initial`, errors,
    );
    for (const key of LOCKED_SECTIONS) {
      const snapshot = pageState.snapshots.get(key);
      if (snapshot) pageState.locked.set(key, snapshot);
    }

    engine.close();
    engine = new CortexEngine({ dbPath, now: () => now });
    settledRevision = verifySettled(
      engine, scopeId, slug, claims, initialComputed, settledViews, new Set(), pageState,
      `seq ${seq} initial reopened`, errors, settledRevision,
    );

    for (let step = 0; step < steps; step += 1) {
      const ctx = `seq ${seq} step ${step}`;
      const signatureBefore = Object.fromEntries(
        SECTION_KEYS.map((key) => [key, sectionSignature(claims, key)]),
      ) as Record<SectionKey, string>;
      const pageVersionBefore = loadKnowledgePage(engine, scopeId, slug).version;
      const beliefCountBefore = engine.listBeliefs(scopeId, true).length;
      const evidenceCountBefore = engine.listEvidence(scopeId, true, true).length;

      await performStep(engine, scopeId, signer, seq, step, claims, history, errors, ctx);

      const rebuilt = replayHistory(history);
      expect(errors, ctx, canonicalClaims(claims) === canonicalClaims(rebuilt), "delta ledger differs from history rebuild");
      const computed = computeSectionsFromClaims(claims);
      const changedSections = SECTION_KEYS.filter((key) => sectionSignature(claims, key) !== signatureBefore[key]);
      const changedSet = new Set<SectionKey>(changedSections);

      const preview = engine.previewQuestion(scopeId, slug);
      const previewKeys = [...(preview.changed ?? [])].sort().join(",");
      const wantKeys = [...changedSections].sort().join(",");
      expect(errors, ctx, Array.isArray(preview.changed) && previewKeys === wantKeys, `preview changed [${previewKeys}] != [${wantKeys}]`);
      if (changedSections.length === 0) {
        expect(errors, ctx, preview.revision === settledRevision, `no-op preview revision ${String(preview.revision)} != ${settledRevision}`);
      } else {
        expect(errors, ctx, preview.revision !== settledRevision, "changed preview did not move revision");
      }

      const preViews = {} as Record<SectionKey, ExpectedSection>;
      const hasPublicationLedger = SECTION_KEYS.some((key) => bindings[key] !== "none");
      for (const key of SECTION_KEYS) {
        preViews[key] = changedSet.has(key)
          ? preDrainSection(computed[key], bindings[key], hasPublicationLedger)
          : settledViews[key];
      }
      const preView = engine.readQuestion(scopeId, slug);
      verifyView(preView, preViews, scopeId, slug, `${ctx} before drain`, errors);
      verifyUnderlying(engine, scopeId, claims, `${ctx} before drain`, errors);

      revisionCounter += 1;
      enqueueWorkIntent(engine, scopeId, "learning.refresh_question", slug, revisionCounter, signer);
      const drain = await drainLearningIntents(engine, scopeId, 10, signer);
      const postViews = postDrainSections(computed);
      const expectedOutcome = changedSections.length === 0
        ? "unchanged"
        : SECTION_KEYS.some((key) => postViews[key].status === "withheld_pending_repair" || postViews[key].status === "contested")
          ? "withheld"
          : "updated";
      expect(errors, ctx, drain.processed === 1, `drain processed ${drain.processed} != 1`);
      expect(errors, ctx, drain.completed.length === 1, `drain completed ${drain.completed.length} != 1`);
      expect(errors, ctx, drain.failed.length === 0, `drain failed ${drain.failed.length}`);
      expect(errors, ctx, drain.skipped === 0, `drain skipped ${drain.skipped}`);
      expect(errors, ctx, drain.refreshed.length === 1 && drain.refreshed[0]?.slug === slug, "drain refreshed entry mismatch");
      expect(errors, ctx, drain.refreshed[0]?.outcome === expectedOutcome, `drain outcome ${drain.refreshed[0]?.outcome} != ${expectedOutcome}`);
      expect(errors, ctx, listLearningWorkOrders(engine, scopeId, 100).length === 0, "drain left eligible learning work");

      for (const key of SECTION_KEYS) {
        if (computed[key].status === "ready") bindings[key] = "active";
        else if (changedSet.has(key) && bindings[key] !== "none") bindings[key] = "withheld";
      }

      settledViews = postViews;
      settledRevision = verifySettled(
        engine, scopeId, slug, claims, computed, settledViews, changedSet, pageState,
        ctx, errors,
      );

      if (changedSections.length === 0) {
        const pageVersionAfter = loadKnowledgePage(engine, scopeId, slug).version;
        expect(errors, ctx, pageVersionAfter === pageVersionBefore, `no-op page version ${pageVersionAfter} != ${pageVersionBefore}`);
        expect(errors, ctx, engine.listBeliefs(scopeId, true).length === beliefCountBefore, "no-op created a belief row");
        expect(errors, ctx, engine.listEvidence(scopeId, true, true).length === evidenceCountBefore, "no-op created evidence");
      }

      engine.close();
      engine = new CortexEngine({ dbPath, now: () => now });
      const reopenedRevision = verifySettled(
        engine, scopeId, slug, claims, computed, settledViews, new Set(), pageState,
        `${ctx} reopened`, errors, settledRevision,
      );
      settledRevision = reopenedRevision;

      revisions += 1;
    }
    return revisions;
  } catch (error) {
    errors.push(`seq ${seq}: ${messageOf(error)}`);
    return revisions;
  } finally {
    if (engine) {
      try { engine.close(); } catch { /* best-effort dispose */ }
    }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

export interface QuestionSequenceResult {
  sequences: number;
  revisions: number;
  errors: string[];
}

export async function runQuestionSequences(count = 100, steps = 10): Promise<QuestionSequenceResult> {
  const sequenceCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const stepCount = Number.isFinite(steps) ? Math.max(0, Math.floor(steps)) : 0;
  const errors: string[] = [];
  let revisions = 0;
  let sequences = 0;
  for (let seq = 0; seq < sequenceCount; seq += 1) {
    sequences += 1;
    try {
      revisions += await runSequence(seq, stepCount, errors);
    } catch (error) {
      errors.push(`seq ${seq}: ${messageOf(error)}`);
    }
  }
  return { sequences, revisions, errors };
}

function parseArg(args: string[], name: string, fallback: number): number {
  const equals = args.find((arg) => arg.startsWith(`--${name}=`));
  if (equals !== undefined) return Number(equals.slice(name.length + 3));
  const index = args.indexOf(`--${name}`);
  const next = index >= 0 ? args[index + 1] : undefined;
  return next !== undefined && /^\d+$/u.test(next) ? Number(next) : fallback;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const result = await runQuestionSequences(
    parseArg(args, "count", 100),
    parseArg(args, "steps", 10),
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.errors.length > 0) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${messageOf(error)}\n`);
    process.exitCode = 1;
  });
}
