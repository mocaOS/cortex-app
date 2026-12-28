/** Proposal p92-16: rebuild oracle for maintained question views. */
import { CortexEngine, generateKeypair, type PrincipalKeypair } from "@mocaos/cortex-core";
type Status = "active" | "withheld_pending_repair" | "contested" | "unknown";
interface QuestionDefinition { scopeId: string; slug: string; title: string; question: string; sections: Array<{ sectionKey: string; heading: string; claimKeys: string[] }> }
interface QuestionViewSection { sectionKey: string; status: Status; text: string | null; supportIds: string[] } interface QuestionView { scopeId: string; slug: string; revision: string; sections: QuestionViewSection[] }
interface QuestionPreview { revision: string; changed: string[] } interface QuestionApi { defineQuestion(def: QuestionDefinition, signer: PrincipalKeypair): { revision: string }; readQuestion(scopeId: string, slug: string): QuestionView; previewQuestion(scopeId: string, slug: string): QuestionPreview; refreshQuestion(scopeId: string, slug: string, expectedRevision: string, signer: PrincipalKeypair): Promise<QuestionView> }
export interface RebuildOracleResult { checks: number; errors: string[] } type Tally = RebuildOracleResult;
interface Ledger { sectionKey: SectionName; claimKey: string; state: "active" | "missing" | "contested"; text: string | null; evidenceId: string | null; supportIds: string[] }
const check = (t: Tally, ok: boolean, message: string): void => { t.checks += 1; if (!ok) t.errors.push(message); };
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const findSection = (view: QuestionView, key: string): QuestionViewSection | undefined => view.sections?.find((s) => s.sectionKey === key);
function questionApi(engine: CortexEngine): QuestionApi {
  const api = engine as unknown as Partial<QuestionApi>; if (typeof api.defineQuestion !== "function" || typeof api.readQuestion !== "function" || typeof api.previewQuestion !== "function" || typeof api.refreshQuestion !== "function") throw new Error("CortexEngine question API is unavailable");
  return api as QuestionApi;
}
export function checkSection(actual: { status: string; text: string | null }, expected: string | null): boolean { return expected === null ? actual.text === null && actual.status !== "active" && STATUSES.has(actual.status) : actual.status === "active" && actual.text === expected; }
function sameIds(a: readonly string[], b: readonly string[]): boolean { if (a.length !== b.length) return false; const xs = [...a].sort(), ys = [...b].sort(); return xs.every((v, i) => v === ys[i]); }
const STATUSES = new Set<string>(["active", "withheld_pending_repair", "contested", "unknown"]);
const SECTIONS = ["ordinary", "cold", "pending"] as const;
type SectionName = (typeof SECTIONS)[number];
type Op = { kind: "noop" } | { kind: "withdraw" | "repair" | "contest" | "add"; section: SectionName };
const sameSection = (a: QuestionViewSection | undefined, b: QuestionViewSection | undefined): boolean => Boolean(a && b) && a!.sectionKey === b!.sectionKey && a!.status === b!.status && a!.text === b!.text && a!.supportIds.length === b!.supportIds.length && a!.supportIds.every((v, i) => v === b!.supportIds[i]);
const sameView = (a: QuestionView, b: QuestionView): boolean => a.scopeId === b.scopeId && a.slug === b.slug && a.revision === b.revision && a.sections.length === b.sections.length && a.sections.every((s, i) => sameSection(s, b.sections[i]));
function engineSignature(engine: CortexEngine, scopeId: string): string {
  const beliefs = engine.listBeliefs(scopeId, true).map((b) => `${b.id}:${b.standing}:${b.seq}`).sort().join("|"); const evidence = engine.listEvidence(scopeId, true, true).map((e) => `${e.id}:${e.status}:${e.seq}`).sort().join("|"); return `${beliefs}#${evidence}`;
}
function checkViewShape(view: QuestionView, scopeId: string, slug: string, ctx: string, t: Tally): boolean {
  const ok = Boolean(view) && view.scopeId === scopeId && view.slug === slug && typeof view.revision === "string" && view.revision.length > 0 && Array.isArray(view.sections) && view.sections.length === SECTIONS.length && SECTIONS.every((k) => view.sections.filter((s) => s && s.sectionKey === k).length === 1) && view.sections.every((s) => Boolean(s) && STATUSES.has(s.status) && (s.text === null || typeof s.text === "string") && Array.isArray(s.supportIds) && s.supportIds.every((id) => typeof id === "string"));
  check(t, ok, `${ctx}: malformed QuestionView`); return ok;
}
function checkFreshView(view: QuestionView, scopeId: string, slug: string, ledgers: Record<SectionName, Ledger>, ctx: string, t: Tally): void {
  if (!checkViewShape(view, scopeId, slug, ctx, t)) return;
  for (const name of SECTIONS) { const l = ledgers[name], s = findSection(view, name); if (!s) continue;
    if (l.state === "active") { check(t, checkSection(s, l.text), `${ctx} ${name}: expected current text`); check(t, sameIds(s.supportIds, l.supportIds), `${ctx} ${name}: supportIds not exhaustive`); continue; }
    const want = l.state === "contested" ? "contested" : "unknown";
    check(t, checkSection(s, null), `${ctx} ${name}: ${l.state} section leaked text`); check(t, s.status === want, `${ctx} ${name}: expected ${want} status`); check(t, s.supportIds.length === 0, `${ctx} ${name}: ${l.state} supportIds must be empty`);
  }
}
function checkFencedView(actual: QuestionView, before: QuestionView, scopeId: string, slug: string, ledgers: Record<SectionName, Ledger>, changed: ReadonlySet<SectionName>, ctx: string, t: Tally): void {
  if (!checkViewShape(actual, scopeId, slug, ctx, t)) return;
  check(t, actual.revision === before.revision, `${ctx}: read advanced revision before refresh`);
  for (const name of SECTIONS) { const a = findSection(actual, name), b = findSection(before, name); if (!a || !b) continue;
    if (!changed.has(name)) { check(t, sameSection(a, b), `${ctx} ${name}: independent sibling changed before refresh`); continue; }
    const l = ledgers[name];
    if (l.state === "active") { check(t, checkSection(a, l.text) || checkSection(a, null), `${ctx} ${name}: stale or wrong text before refresh`); if (b.text !== null && b.text !== l.text) check(t, a.text !== b.text, `${ctx} ${name}: previous text remains visible`); continue; }
    if (l.state === "contested") { check(t, checkSection(a, null) && a.status === "contested", `${ctx} ${name}: expected contested before refresh`); continue; }
    check(t, checkSection(a, null), `${ctx} ${name}: withdrawn section leaked text`); if (b.status === "active") check(t, a.status === "withheld_pending_repair", `${ctx} ${name}: stale section must be withheld_pending_repair`);
  }
}
function checkPreview(preview: QuestionPreview, beforeRevision: string, changed: readonly SectionName[], ctx: string, t: Tally): boolean {
  const ok = Boolean(preview) && typeof preview.revision === "string" && preview.revision.length > 0 && Array.isArray(preview.changed) && preview.changed.every((x) => typeof x === "string");
  check(t, ok, `${ctx}: malformed QuestionPreview`); if (!ok) return false;
  if (changed.length > 0) check(t, preview.revision !== beforeRevision, `${ctx}: changed preview must advance revision`);
  else check(t, preview.revision === beforeRevision, `${ctx}: no-op preview must keep revision`);
  const want = [...changed].sort().join(","), got = [...new Set(preview.changed)].sort().join(",");
  check(t, want === got && preview.changed.length === new Set(preview.changed).size, `${ctx}: preview.changed ${got} expected ${want}`); return true;
}
const LABELS: Record<SectionName, string> = { ordinary: "Ordinary", cold: "Refrigerated", pending: "Overnight" };
const DEPOTS: Record<SectionName, string[]> = { ordinary: ["Blue", "Navy", "Orange", "Cobalt"], cold: ["Green", "Red", "Plum", "Gold"], pending: ["Amber", "Violet", "Silver", "Copper"] };
const initialContent = (name: SectionName, seq: number): string => `${LABELS[name]} parcels for sequence ${seq} route to the ${DEPOTS[name][0]} depot.`;
const revisionContent = (name: SectionName, seq: number, rev: number): string => `${LABELS[name]} parcels for sequence ${seq} route to the ${DEPOTS[name][(name === "ordinary" ? rev + 1 : rev) % DEPOTS[name].length] ?? "Navy"} depot after revision ${rev}.`;
async function addClaim(engine: CortexEngine, scopeId: string, ledger: Ledger, content: string, seq: number, rev: number, signer: PrincipalKeypair, contest: boolean): Promise<void> {
  const evidence = await engine.recordEvidence({ scopeId, content, sourceClass: "note", sourceUri: `https://p92.example/seq-${seq}/${ledger.sectionKey}/${rev}` }, signer);
  const belief = await engine.assertBelief({ scopeId, kind: "summary", claimKey: ledger.claimKey, content, derivedFrom: [evidence.id], quotes: [content] }, signer);
  if (contest) { ledger.state = "contested"; ledger.text = null; ledger.evidenceId = null; ledger.supportIds = []; } else { ledger.state = "active"; ledger.text = content; ledger.evidenceId = evidence.id; ledger.supportIds = [belief.id]; }
}
const SCHEDULE: Op[] = [{ kind: "noop" }, { kind: "withdraw", section: "ordinary" }, { kind: "repair", section: "ordinary" }, { kind: "noop" }, { kind: "contest", section: "cold" }, { kind: "add", section: "pending" }, { kind: "withdraw", section: "pending" }, { kind: "repair", section: "pending" }, { kind: "noop" }, { kind: "contest", section: "ordinary" }];
function planOp(rev: number, ledgers: Record<SectionName, Ledger>): Op {
  if (rev < 10) return SCHEDULE[rev] ?? { kind: "noop" };
  const k = (rev - 10) % 5, active = ledgers.pending.state === "active";
  if (k === 0 || k === 3) return { kind: "noop" };
  if (k === 1 || k === 4) return active ? { kind: "withdraw", section: "pending" } : { kind: "repair", section: "pending" };
  return active ? { kind: "noop" } : { kind: "repair", section: "pending" };
}
async function applyOp(op: Op, engine: CortexEngine, scopeId: string, ledgers: Record<SectionName, Ledger>, seq: number, rev: number, signer: PrincipalKeypair): Promise<Set<SectionName>> {
  const changed = new Set<SectionName>();
  if (op.kind === "noop") return changed;
  const l = ledgers[op.section];
  if (op.kind === "withdraw") {
    if (l.state === "active" && l.evidenceId !== null) { engine.forget({ evidenceId: l.evidenceId, reason: `p92 oracle seq ${seq} rev ${rev}` }, signer); l.state = "missing"; l.text = null; l.evidenceId = null; l.supportIds = []; changed.add(op.section); }
  } else if (op.kind === "contest") {
    if (l.state === "active") { await addClaim(engine, scopeId, l, revisionContent(op.section, seq, rev), seq, rev, signer, true); changed.add(op.section); }
  } else if (l.state !== "active") { await addClaim(engine, scopeId, l, revisionContent(op.section, seq, rev), seq, rev, signer, false); changed.add(op.section); }
  return changed;
}
async function runSequence(seq: number, revisions: number, t: Tally): Promise<void> {
  const engine = new CortexEngine({ now: () => 1_700_000_000_000 + seq });
  try {
    const signer = generateKeypair(`human:p92-rebuild-${seq}`, "human");
    engine.registerPrincipal(signer);
    const scopeId = engine.createScope({ id: `p92-scope-${seq}`, name: `p92 rebuild sequence ${seq}`, kind: "private" }, signer).id, slug = "routes";
    const ledgers = Object.fromEntries(SECTIONS.map((sectionKey) => [sectionKey, { sectionKey, claimKey: `dispatch/routes#${sectionKey}`, state: "missing", text: null, evidenceId: null, supportIds: [] }])) as unknown as Record<SectionName, Ledger>;
    await addClaim(engine, scopeId, ledgers.ordinary, initialContent("ordinary", seq), seq, 0, signer, false);
    await addClaim(engine, scopeId, ledgers.cold, initialContent("cold", seq), seq, 0, signer, false);
    const q = questionApi(engine);
    const def: QuestionDefinition = { scopeId, slug, title: "Dispatch routes", question: `Where should sequence ${seq} parcels route tonight?`, sections: SECTIONS.map((sectionKey) => ({ sectionKey, heading: sectionKey === "ordinary" ? "Ordinary" : sectionKey === "cold" ? "Cold" : "Pending", claimKeys: [ledgers[sectionKey].claimKey] })) };
    const defined = q.defineQuestion(def, signer);
    check(t, Boolean(defined) && typeof defined.revision === "string" && defined.revision.length > 0, `seq ${seq}: defineQuestion revision`);
    let state = engineSignature(engine, scopeId);
    const initial = q.readQuestion(scopeId, slug);
    check(t, sameView(initial, q.readQuestion(scopeId, slug)), `seq ${seq} initial: repeated read differs`);
    check(t, engineSignature(engine, scopeId) === state, `seq ${seq} initial: read mutated engine state`);
    checkFreshView(initial, scopeId, slug, ledgers, `seq ${seq} initial`, t);
    const initPreview = q.previewQuestion(scopeId, slug);
    const initOk = Boolean(initPreview) && typeof initPreview.revision === "string" && initPreview.revision.length > 0 && Array.isArray(initPreview.changed);
    check(t, initOk, `seq ${seq} initial: malformed preview`);
    if (initOk) await q.refreshQuestion(scopeId, slug, initPreview.revision, signer);
    for (let rev = 0; rev < revisions; rev++) {
      const ctx = `seq ${seq} rev ${rev}`, before = q.readQuestion(scopeId, slug);
      const changed = await applyOp(planOp(rev, ledgers), engine, scopeId, ledgers, seq, rev, signer);
      state = engineSignature(engine, scopeId);
      const immediate = q.readQuestion(scopeId, slug), immediateAgain = q.readQuestion(scopeId, slug), preview = q.previewQuestion(scopeId, slug);
      check(t, sameView(immediate, immediateAgain), `${ctx}: repeated read differs`);
      check(t, engineSignature(engine, scopeId) === state, `${ctx}: read or preview mutated engine state`);
      checkFencedView(immediate, before, scopeId, slug, ledgers, changed, ctx, t);
      if (!checkPreview(preview, before.revision, [...changed], ctx, t)) continue;
      let refreshed: QuestionView;
      try { refreshed = await q.refreshQuestion(scopeId, slug, preview.revision, signer); }
      catch (error) { check(t, false, `${ctx}: refresh threw ${errorMessage(error)}`); continue; }
      if (changed.size > 0) check(t, refreshed.revision !== before.revision, `${ctx}: changed refresh must advance revision`);
      else { check(t, refreshed.revision === before.revision, `${ctx}: no-op refresh must keep revision`); check(t, sameView(refreshed, before), `${ctx}: no-op refresh must keep sections byte-identical`); }
      checkFreshView(refreshed, scopeId, slug, ledgers, `${ctx} refreshed`, t);
      const post = engineSignature(engine, scopeId), afterRead = q.readQuestion(scopeId, slug), afterPreview = q.previewQuestion(scopeId, slug);
      check(t, sameView(afterRead, refreshed), `${ctx}: read after refresh differs from refreshed view`);
      const afterOk = Boolean(afterPreview) && typeof afterPreview.revision === "string" && Array.isArray(afterPreview.changed);
      check(t, afterOk && afterPreview.changed.length === 0, `${ctx}: preview after refresh must be clean`);
      if (afterOk) check(t, afterPreview.revision === refreshed.revision, `${ctx}: preview revision differs from refreshed view`);
      check(t, engineSignature(engine, scopeId) === post, `${ctx}: post-refresh reads mutated engine state`);
    }
  } finally { try { engine.close(); } catch { /* dispose best effort */ } }
}
export async function runRebuildOracle(sequences = 100, revisions = 10): Promise<RebuildOracleResult> {
  const seqCount = Number.isFinite(sequences) ? Math.max(0, Math.floor(sequences)) : 0;
  const revCount = Number.isFinite(revisions) ? Math.max(0, Math.floor(revisions)) : 0;
  const t: Tally = { checks: 0, errors: [] };
  for (let seq = 0; seq < seqCount; seq++) {
    try { await runSequence(seq, revCount, t); } catch (error) { check(t, false, `seq ${seq}: ${errorMessage(error)}`); }
  }
  return { checks: t.checks, errors: t.errors };
}
function parseArg(args: string[], name: string, fallback: number): number {
  const eq = args.find((a) => a.startsWith(`--${name}=`)); if (eq !== undefined) return Number(eq.slice(name.length + 3));
  const idx = args.indexOf(`--${name}`), next = idx >= 0 ? args[idx + 1] : undefined;
  return next !== undefined && /^\d+$/.test(next) ? Number(next) : fallback;
}
async function main(): Promise<void> {
  const args = process.argv.slice(2), result = await runRebuildOracle(parseArg(args, "sequences", 100), parseArg(args, "revisions", 10));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.errors.length > 0) process.exitCode = 1;
}
if (import.meta.main) main().catch((error: unknown) => { process.stderr.write(`${errorMessage(error)}\n`); process.exitCode = 1; });
