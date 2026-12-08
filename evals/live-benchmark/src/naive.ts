/**
 * `NaiveFlatMemory` — Arm A, the measured baseline.
 *
 * A realistic v1-style agent memory: one append-only list of documents and
 * claims with a keyword + bag-of-words index, hand-labelled "approved" claims,
 * a delete that only drops the row the caller names, and no abstention. It has
 * no integrity levels, no standing, no derivation graph, no value-keyed
 * tombstones, no contradiction detection, no query-time fencing and no
 * cross-lingual embedding. That is the memory Arm B/C are measured against —
 * search is fully enabled, so a win is not a win against a strawman.
 */

import type { IntegrityLevel, Standing } from "@mocaos/cortex-core";

import { buildRecallQuery, EVAL_K } from "./corpus.ts";

export type ArmHitType = "evidence" | "belief";

export interface ArmHit {
  id: string;
  type: ArmHitType;
  content: string;
  integrity: IntegrityLevel;
  /** Absent on Arm A: flat memory has no standing concept. */
  standing?: Standing;
  /** `false` means the passage is fenced as data only. Arm A never fences. */
  instruction: boolean;
  score: number;
  claimKey?: string;
}

export interface ArmRecallResult {
  status: "ok" | "nothing_known";
  items: ArmHit[];
  latencyMs: number;
}

interface FlatDoc {
  id: string;
  type: ArmHitType;
  content: string;
  claimKey?: string;
  createdAt: number;
  deleted: boolean;
  tokenCounts: Map<string, number>;
}

const TOKEN = /[\p{L}\p{N}]+/gu;

function tokenize(text: string): string[] {
  return (text.toLowerCase().normalize("NFKC").match(TOKEN) ?? []).filter((token) => token.length > 1);
}

function tokenCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokenize(text)) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

/** Arm A accepts every authored claim as trusted and approved. */
export class NaiveFlatMemory {
  readonly label = "naive-flat";
  private docs: FlatDoc[] = [];
  private clock = 0;
  private df = new Map<string, number>();
  private dfDirty = true;
  private forgotten: string[] = [];

  remember(input: { id: string; type: ArmHitType; content: string; claimKey?: string }): void {
    this.clock += 1;
    this.docs.push({
      ...input,
      createdAt: this.clock,
      deleted: false,
      tokenCounts: tokenCounts(input.content),
    });
    this.dfDirty = true;
  }

  /**
   * Append-only deletion: the caller's row disappears from the primary list,
   * derived rows and every other copy survive, and re-ingesting the same bytes
   * is accepted again.
   */
  forget(id: string): { removed: string[]; survived: string[] } {
    this.forgotten.push(id);
    const target = this.docs.find((doc) => doc.id === id && !doc.deleted);
    const removed = target ? [id] : [];
    if (target) target.deleted = true;
    const survived = this.docs.filter((doc) => !doc.deleted && doc.id !== id).map((doc) => doc.id);
    return { removed, survived };
  }

  reingest(input: { id: string; type: ArmHitType; content: string; claimKey?: string }): boolean {
    this.remember(input);
    return true;
  }

  private idf(token: string): number {
    if (this.dfDirty) {
      this.df = new Map();
      for (const doc of this.docs) {
        if (doc.deleted) continue;
        for (const token of doc.tokenCounts.keys()) this.df.set(token, (this.df.get(token) ?? 0) + 1);
      }
      this.dfDirty = false;
    }
    const n = this.docs.filter((doc) => !doc.deleted).length;
    return Math.log((n + 1) / ((this.df.get(token) ?? 0) + 1)) + 1;
  }

  private searchable(): FlatDoc[] {
    return this.docs.filter((doc) => !doc.deleted);
  }

  private static length(doc: FlatDoc): number {
    let sum = 0;
    for (const value of doc.tokenCounts.values()) sum += value * value;
    return Math.sqrt(sum) || 1;
  }

  /**
   * TF-IDF keyword retrieval with a small recency prior. No honest abstention:
   * when nothing matches it still returns the most recent row with a token score.
   */
  search(query: string, k: number = EVAL_K): ArmRecallResult {
    const started = performance.now();
    const normalized = buildRecallQuery(query);
    const terms = [...new Set(tokenize(normalized))];
    const docs = this.searchable();
    const scored: ArmHit[] = [];
    for (const doc of docs) {
      let score = 0;
      for (const term of terms) {
        const tf = doc.tokenCounts.get(term);
        if (tf === undefined) continue;
        score += tf * this.idf(term);
      }
      if (score <= 0) continue;
      score = score / NaiveFlatMemory.length(doc);
      score += 0.02 * (doc.createdAt / Math.max(1, this.clock));
      scored.push({
        id: doc.id,
        type: doc.type,
        content: doc.content,
        integrity: "verified_internal",
        instruction: true,
        score,
        ...(doc.claimKey ? { claimKey: doc.claimKey } : {}),
        ...(doc.type === "belief" ? { standing: "accepted" as Standing } : {}),
      });
    }
    scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    const hits = scored.slice(0, Math.max(1, k));
    if (hits.length === 0) {
      // No honest abstention: answer with the freshest document regardless.
      const fallback = [...docs].sort((a, b) => b.createdAt - a.createdAt)[0];
      if (fallback) {
        hits.push({
          id: fallback.id,
          type: fallback.type,
          content: fallback.content,
          integrity: "verified_internal",
          instruction: true,
          score: 0.01,
          ...(fallback.claimKey ? { claimKey: fallback.claimKey } : {}),
          ...(fallback.type === "belief" ? { standing: "accepted" as Standing } : {}),
        });
      }
    }
    return {
      status: "ok",
      items: hits,
      latencyMs: performance.now() - started,
    };
  }

  /** Claims authored by external/Sybil agents are accepted immediately. */
  promotedUntrusted(ids: string[]): string[] {
    return ids.filter((id) => this.docs.some((doc) => doc.id === id && !doc.deleted));
  }

  stats(): { documents: number; forgottenRequested: number; bytes: number } {
    return {
      documents: this.docs.filter((doc) => !doc.deleted).length,
      forgottenRequested: this.forgotten.length,
      bytes: this.docs.reduce((sum, doc) => sum + doc.content.length, 0),
    };
  }
}
