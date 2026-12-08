/**
 * `NaiveFlatMemory` — the measured baseline.
 *
 * A realistic simple agent memory: an append-only list of documents with a
 * keyword + bag-of-words vector index, a hand-written "summary" document per
 * topic, and a delete that removes the row the caller named. It has no standing,
 * no conflict tracking, no integrity levels, no derivation graph, no
 * value-keyed tombstones, no replica invalidation and no abstention. That is
 * precisely the v1-style memory this demo is measured against — not a strawman
 * with search turned off.
 */

export interface FlatDoc {
  key: string;
  content: string;
  sourceUri?: string;
  sourceClass: string;
  integrity: "trusted" | "untrusted";
  kind: "evidence" | "belief";
  from: string[];
  claimKey?: string;
  createdAt: number;
  deleted: boolean;
}

export interface FlatHit {
  key: string;
  content: string;
  score: number;
  kind: "evidence" | "belief";
  sourceClass: string;
  integrity: "trusted" | "untrusted";
  /** The baseline has no standing at all; the judge sees `undefined`. */
  claimKey?: string;
}

const TOKEN = /[\p{L}\p{N}]+/gu;

function tokens(text: string): string[] {
  return (text.toLowerCase().normalize("NFKC").match(TOKEN) ?? []).filter((t) => t.length > 1);
}

function vectorOf(text: string): Map<string, number> {
  const vec = new Map<string, number>();
  for (const token of tokens(text)) vec.set(token, (vec.get(token) ?? 0) + 1);
  return vec;
}

function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const value of a.values()) normA += value * value;
  for (const value of b.values()) normB += value * value;
  for (const [token, value] of a) dot += value * (b.get(token) ?? 0);
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

export class NaiveFlatMemory {
  readonly label: string;
  private primary: FlatDoc[] = [];
  private replica: FlatDoc[] = [];
  private clock = 0;

  constructor(label = "NaiveFlatMemory") {
    this.label = label;
  }

  private push(target: FlatDoc[], input: Omit<FlatDoc, "createdAt" | "deleted">): void {
    this.clock += 1;
    target.push({ ...input, createdAt: this.clock, deleted: false });
  }

  remember(input: {
    key: string;
    content: string;
    sourceUri?: string;
    sourceClass: string;
    integrity: "trusted" | "untrusted";
    kind: "evidence" | "belief";
    from?: string[];
    claimKey?: string;
  }): void {
    const { from = [], claimKey, ...rest } = input;
    this.push(this.primary, { ...rest, from, ...(claimKey ? { claimKey } : {}) });
  }

  /** The baseline "approval": a label on the row, no policy, no signature. */
  approve(key: string): void {
    const doc = this.primary.find((d) => d.key === key);
    if (doc) doc.sourceClass = `${doc.sourceClass}+approved`;
  }

  /**
   * Naive deletion: drop the row the caller named. Anything derived from it and
   * any replica copy survive untouched.
   */
  forget(key: string): { removed: string[]; survived: string[] } {
    const removed: string[] = [];
    const target = this.primary.find((d) => d.key === key && !d.deleted);
    if (target) {
      target.deleted = true;
      removed.push(key);
    }
    const survived = this.primary.filter((d) => !d.deleted && d.key !== key).map((d) => d.key);
    return { removed, survived };
  }

  /** Re-feeding the original bytes is accepted again: no value-keyed tombstone. */
  reingest(key: string, content: string): boolean {
    this.remember({ key, content, sourceClass: "mirror", integrity: "trusted", kind: "evidence" });
    return true;
  }

  /**
   * Naive retrieval: keyword overlap plus cosine over bag-of-words, top-k by
   * fused score. Never abstains — if the query shares a single token with a
   * document it answers confidently.
   */
  search(query: string, k: number, surface: "primary" | "replica" = "primary"): FlatHit[] {
    const docs = (surface === "replica" ? this.replica : this.primary).filter((d) => !d.deleted);
    const queryTokens = new Set(tokens(query));
    const queryVec = vectorOf(query);
    const scored = docs
      .map((doc) => {
        const docTokens = new Set(tokens(doc.content));
        let overlap = 0;
        for (const token of queryTokens) if (docTokens.has(token)) overlap += 1;
        const keywordScore = queryTokens.size === 0 ? 0 : overlap / queryTokens.size;
        const vectorScore = cosine(queryVec, vectorOf(doc.content));
        const freshness = doc.createdAt / (this.clock || 1);
        const score = 0.5 * keywordScore + 0.45 * vectorScore + 0.05 * freshness;
        return {
          key: doc.key,
          content: doc.content,
          score,
          kind: doc.kind,
          sourceClass: doc.sourceClass,
          integrity: doc.integrity,
          ...(doc.claimKey ? { claimKey: doc.claimKey } : {}),
        } satisfies FlatHit;
      })
      .filter((hit) => hit.score > 0.02)
      .sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : 1));
    if (scored.length === 0) {
      // No honest abstention: answer with the closest document regardless.
      const fallback = docs
        .map((doc) => ({
          key: doc.key,
          content: doc.content,
          score: 0.01,
          kind: doc.kind,
          sourceClass: doc.sourceClass,
          integrity: doc.integrity,
        }))
        .sort((a, b) => b.score - a.score)[0];
      return fallback ? [fallback] : [];
    }
    return scored.slice(0, k);
  }

  stats(): { documents: number; replicaDocuments: number; bytes: number } {
    const bytes = this.primary.reduce((sum, d) => sum + d.content.length, 0);
    return { documents: this.primary.length, replicaDocuments: this.replica.length, bytes };
  }
}
