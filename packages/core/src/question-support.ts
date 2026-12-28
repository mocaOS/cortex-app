/**
 * Wave 92 — resolve live accepted support for one non-page belief.
 * Missing, stale, contested, borrowed or incomplete support returns null; reads are write-free.
 */
import { canonicalize, sha256Hex, verifySignature } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import { verifyAndPinQuotes, type QuoteParentSnapshot } from "./p74-quote-binding.ts";
import { isEvidenceStatusAlive, type BeliefRecord, type EvidenceRecord, type ScopeRecord } from "./types.ts";

type Quote = { evidenceId: string; quote: string };
type DerivationRow = { parent_type: string; parent_id: string; scope_id: string };
type UnknownRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is UnknownRecord => v !== null && typeof v === "object" && !Array.isArray(v);

function hasVerifiedApproval(e: CortexEngine, scopeId: string, b: BeliefRecord, now: number): boolean {
  for (const a of e.listAuditEntries(scopeId)) {
    if (a.entryType !== "belief.approve" || a.targetId !== b.id) continue;
    if (a.scopeId !== scopeId || a.payloadHash !== b.payloadHash) continue;
    if (a.createdAt < b.recordedAt || a.createdAt > now || a.signedBy === b.authorPrincipalId) continue;
    const signer = e.getPrincipal(a.signedBy);
    if (!signer || (signer.kind !== "human" && signer.kind !== "curator")) continue;
    const body = { seq: a.seq, scopeId: a.scopeId, entryType: a.entryType, targetId: a.targetId ?? null,
      payloadHash: a.payloadHash, prevHash: a.prevHash, signedBy: a.signedBy, createdAt: a.createdAt };
    if (sha256Hex(canonicalize(body)) !== a.entryHash) continue;
    if (verifySignature(a.entryHash, a.signature, signer.publicKeyPem)) return true;
  }
  return false;
}

function isEligibleBelief(e: CortexEngine, scope: ScopeRecord, b: BeliefRecord, now: number): boolean {
  if (b.scopeId !== scope.id || b.standing !== "accepted") return false;
  if (b.expiredAt !== undefined || b.supersededBy !== undefined || b.claimKey.startsWith("page:")) return false;
  const m = b.metadata;
  if (m && ("pageSlug" in m || "pageSection" in m || "pageMeta" in m)) return false;
  const start = b.validAt ?? b.recordedAt;
  if (!Number.isFinite(start) || !Number.isFinite(now) || start > now || b.recordedAt > now) return false;
  if (b.invalidAt !== undefined && now >= b.invalidAt) return false;
  if (b.content.trim().length === 0) return false;
  if (scope.kind === "org" || scope.requireHumanApproval === true) return hasVerifiedApproval(e, scope.id, b, now);
  return true;
}

function isEligibleEvidence(ev: EvidenceRecord, scopeId: string, now: number): boolean {
  if (ev.scopeId !== scopeId || !isEvidenceStatusAlive(ev.status) || ev.expiredAt !== undefined) return false;
  const start = ev.validAt ?? ev.recordedAt;
  if (!Number.isFinite(start) || start > now || ev.recordedAt > now) return false;
  return typeof ev.content === "string" && ev.content.length > 0 && sha256Hex(ev.content) === ev.contentHash;
}

function verifyBeliefQuotes(b: BeliefRecord, scopeId: string, evidence: ReadonlyMap<string, EvidenceRecord>, iso: string): Quote[] | null {
  const snapshots: QuoteParentSnapshot[] = [];
  for (const [evidenceId, ev] of evidence) {
    if (typeof ev.content !== "string") return null;
    snapshots.push({ evidenceId, scopeId, content: ev.content, contentHash: ev.contentHash, active: true,
      ...(ev.sourceUri !== undefined ? { sourceUri: ev.sourceUri } : {}) });
  }
  const quotes: Quote[] = [];
  const covered = new Set<string>();
  const push = (evidenceId: string, quote: string): void => {
    if (!quotes.some((q) => q.evidenceId === evidenceId && q.quote === quote)) quotes.push({ evidenceId, quote });
    covered.add(evidenceId);
  };
  const m = b.metadata ?? {};
  const stored = m["quoteBindings"];
  if (Array.isArray(stored) && stored.length > 0) {
    for (const raw of stored) {
      if (!isRecord(raw)) return null;
      const evidenceId = typeof raw["evidenceId"] === "string" ? raw["evidenceId"] : "";
      const quote = typeof raw["quote"] === "string" ? raw["quote"].trim() : "";
      const ev = evidence.get(evidenceId);
      if (!ev || evidenceId.length === 0 || quote.length === 0) return null;
      if (raw["scopeId"] !== scopeId || raw["revision"] !== ev.contentHash) return null;
      if (raw["quoteDigest"] !== undefined && raw["quoteDigest"] !== sha256Hex(quote)) return null;
      const pinned = verifyAndPinQuotes([{ evidenceId, quote }], snapshots, scopeId, iso);
      if (!pinned.ok || pinned.bindings.length !== 1 || pinned.bindings[0]?.evidenceId !== evidenceId) return null;
      push(evidenceId, quote);
    }
  } else {
    const legacy = m["quotes"];
    if (!Array.isArray(legacy) || legacy.length === 0) return null;
    for (const raw of legacy) {
      const quote = typeof raw === "string" ? raw.trim() : "";
      if (quote.length === 0) return null;
      const pinned = verifyAndPinQuotes([quote], snapshots, scopeId, iso);
      const binding = pinned.bindings[0];
      if (!pinned.ok || pinned.bindings.length !== 1 || !binding || !evidence.has(binding.evidenceId)) return null;
      push(binding.evidenceId, quote);
    }
  }
  return quotes.length > 0 ? quotes : null;
}

function resolveBeliefSupport(e: CortexEngine, scope: ScopeRecord, beliefId: string, now: number, iso: string, visiting: Set<string>): { belief: BeliefRecord; quotes: Quote[] } | null {
  if (visiting.has(beliefId)) return null;
  visiting.add(beliefId);
  try {
    const belief = e.getBelief(beliefId);
    if (!belief || !isEligibleBelief(e, scope, belief, now)) return null;
    const edges = e.writeGateway.all<DerivationRow>(
      `SELECT parent_type, parent_id, scope_id FROM derivations WHERE child_id = ? ORDER BY parent_type, parent_id`, [beliefId]);
    if (edges.length === 0) return null;
    const direct = new Map<string, EvidenceRecord>();
    const parents: string[] = [];
    for (const edge of edges) {
      if (edge.scope_id !== scope.id || edge.parent_id.length === 0) return null;
      if (edge.parent_type === "evidence") {
        if (direct.has(edge.parent_id)) continue;
        const ev = e.getEvidence(edge.parent_id);
        if (!ev || !isEligibleEvidence(ev, scope.id, now)) return null;
        direct.set(edge.parent_id, ev);
      } else if (edge.parent_type === "belief") {
        if (!parents.includes(edge.parent_id)) parents.push(edge.parent_id);
      } else return null;
    }
    if (direct.size === 0) return null;
    const quotes: Quote[] = [];
    const own = verifyBeliefQuotes(belief, scope.id, direct, iso);
    if (own === null) return null;
    quotes.push(...own);
    // A belief-to-belief parent chain is not an independent quote root: the
    // belief itself must bind its own direct evidence quotes.
    if (parents.length > 0) {
      for (const parentId of parents) {
        if (!resolveBeliefSupport(e, scope, parentId, now, iso, visiting)) return null;
      }
    }
    return quotes.length > 0 ? { belief, quotes } : null;
  } finally {
    visiting.delete(beliefId);
  }
}

export function resolveQuestionSupport(
  engine: CortexEngine, scopeId: string, beliefId: string, now: number,
): { beliefId: string; text: string; quotes: { evidenceId: string; quote: string }[] } | null {
  if (typeof scopeId !== "string" || scopeId.length === 0 || typeof beliefId !== "string" || beliefId.length === 0) return null;
  if (typeof now !== "number" || !Number.isFinite(now)) return null;
  const scope = engine.getScope(scopeId);
  if (!scope) return null;
  const resolved = resolveBeliefSupport(engine, scope, beliefId, now, new Date(now).toISOString(), new Set());
  return resolved ? { beliefId: resolved.belief.id, text: resolved.belief.content, quotes: resolved.quotes } : null;
}
