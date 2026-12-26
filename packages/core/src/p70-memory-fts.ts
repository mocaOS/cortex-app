/**
 * P70 scale fast-path — epoch-memoized in-memory FTS5 shortlist index for
 * large scopes.
 *
 * A large scope (thousands of evidence/belief rows) makes every SQLite FTS5
 * `ORDER BY rank` query score the whole table's posting lists across every
 * scope before the `scope_id` filter is applied. This module builds one
 * deterministic in-memory BM25 index per lexical table from the existing
 * `evidence_fts` / `belief_fts` rows and answers the same bounded expression
 * shortlist (`OR` / `AND` / parenthesised quoted terms, prefix `*`, phrases)
 * in JS. Small scopes keep the exact SQLite FTS5 path untouched.
 *
 * The index is a pure read of the FTS rows (zero writes), carries the
 * SQLite `porter unicode61 remove_diacritics 2` tokenisation + BM25
 * weights (`k1=1.2`, `b=0.75`, idf clamped to 1e-6 like FTS5), and returns
 * `null` for any expression outside its supported grammar so the caller can
 * fall back to SQLite FTS5 transparently.
 */

import type { DatabaseHandle } from "./sqlite.ts";
import { lexicalPorterStem } from "./lexical-bm25.ts";

export type MemoryFtsTable = "evidence_fts" | "belief_fts";

export interface MemoryFtsHit {
  id: string;
  score: number;
  content: string;
}

interface FtsTermNode {
  kind: "term";
  tokens: string[];
  prefix: boolean;
}

interface FtsAndNode {
  kind: "and";
  left: FtsNode;
  right: FtsNode;
}

interface FtsOrNode {
  kind: "or";
  left: FtsNode;
  right: FtsNode;
}

type FtsNode = FtsTermNode | FtsAndNode | FtsOrNode;

const PREFIX_TOKEN = /^[\p{L}\p{N}]+$/u;
const FTS_K1 = 1.2;
const FTS_B = 0.75;
const MIN_IDF = 1e-6;
const PHRASE_CACHE_LIMIT = 1_024;
const PREFIX_LEAF_CACHE_LIMIT = 1_024;

function tokenizeFtsContent(content: string): string[] {
  if (content.length === 0) return [];
  const normalized = content.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const matches = normalized.match(/[\p{L}\p{N}]+/gu);
  if (matches === null) return [];
  const out: string[] = new Array(matches.length);
  for (let index = 0; index < matches.length; index += 1) {
    out[index] = lexicalPorterStem(matches[index] as string);
  }
  return out;
}

/** Parses the FTS5 boolean expression subset used by the recall legs. */
function parseFtsExpression(expression: string): FtsNode | null {
  const source = expression.trim();
  if (source.length === 0) return null;
  let cursor = 0;
  let failed = false;

  const skipSpace = (): void => {
    while (cursor < source.length && /\s/u.test(source[cursor] as string)) cursor += 1;
  };
  const peekOperator = (): "AND" | "OR" | "NOT" | null => {
    skipSpace();
    const rest = source.slice(cursor);
    const match = /^(AND|OR|NOT)\b/iu.exec(rest);
    if (match === null) return null;
    const op = (match[1] as string).toUpperCase();
    cursor += match[0].length;
    return op as "AND" | "OR" | "NOT";
  };

  const parseTerm = (): FtsNode | null => {
    skipSpace();
    if (cursor >= source.length) return null;
    const char = source[cursor] as string;
    if (char === "(") {
      cursor += 1;
      const inner = parseOr();
      skipSpace();
      if (inner === null || source[cursor] !== ")") return null;
      cursor += 1;
      return inner;
    }
    if (char === '"') {
      cursor += 1;
      let raw = "";
      let closed = false;
      while (cursor < source.length) {
        const c = source[cursor] as string;
        if (c === '"') {
          if (source[cursor + 1] === '"') {
            raw += '"';
            cursor += 2;
            continue;
          }
          cursor += 1;
          closed = true;
          break;
        }
        raw += c;
        cursor += 1;
      }
      if (!closed) return null;
      let prefix = false;
      if (source[cursor] === "*") {
        prefix = true;
        cursor += 1;
      }
      const tokens = tokenizeFtsContent(raw);
      if (tokens.length === 0) return null;
      if (raw.trim().length === 0) return null;
      // A quoted string with punctuation-only content is not a queryable term.
      if (raw.trim().replace(/["'’]/gu, "").trim().length === 0) return null;
      if (prefix && tokens.length !== 1) return null;
      return { kind: "term", tokens, prefix };
    }
    // Bare token (rare in engine expressions but part of FTS5 syntax).
    let end = cursor;
    while (
      end < source.length &&
      !/[\s()"]/u.test(source[end] as string) &&
      source[end] !== "*"
    ) {
      end += 1;
    }
    if (end === cursor) return null;
    let raw = source.slice(cursor, end);
    cursor = end;
    let prefix = false;
    if (source[cursor] === "*") {
      prefix = true;
      cursor += 1;
    }
    if (raw.length === 0) return null;
    raw = raw.replace(/^['’]|['’]$/gu, "");
    if (!PREFIX_TOKEN.test(raw)) {
      // Tokenize punctuation-bearing bare words like FTS5's unicode61.
      const tokens = tokenizeFtsContent(raw);
      if (tokens.length === 0) return null;
      if (prefix && tokens.length !== 1) return null;
      return { kind: "term", tokens, prefix };
    }
    const tokens = tokenizeFtsContent(raw);
    if (tokens.length === 0) return null;
    return { kind: "term", tokens, prefix };
  };

  const parseAnd = (): FtsNode | null => {
    let left = parseTerm();
    if (left === null) return null;
    for (;;) {
      const saved = cursor;
      const op = peekOperator();
      if (op === "NOT") {
        failed = true;
        return null;
      }
      if (op === "AND") {
        const right = parseTerm();
        if (right === null) return null;
        left = { kind: "and", left, right };
        continue;
      }
      if (op === "OR") {
        cursor = saved;
        break;
      }
      // Implicit AND between adjacent terms.
      skipSpace();
      if (cursor < source.length && source[cursor] !== ")") {
        const right = parseTerm();
        if (right === null) return null;
        left = { kind: "and", left, right };
        continue;
      }
      break;
    }
    return left;
  };

  const parseOr = (): FtsNode | null => {
    let left = parseAnd();
    if (left === null) return null;
    for (;;) {
      const saved = cursor;
      const op = peekOperator();
      if (op === "NOT") {
        failed = true;
        return null;
      }
      if (op === "OR") {
        const right = parseAnd();
        if (right === null) return null;
        left = { kind: "or", left, right };
        continue;
      }
      cursor = saved;
      break;
    }
    return left;
  };

  const root = parseOr();
  skipSpace();
  if (root === null || failed || cursor !== source.length) return null;
  return root;
}

interface PhrasePosting {
  df: number;
  idf: number;
}

interface MemoryFtsDoc {
  id: string;
  scopeId: string;
  content: string;
  tokens: string[];
  length: number;
}

interface ScopePostings {
  /** stem -> flat [docIndex, contribution, ...] array. */
  terms: Map<string, number[]>;
  sortedStems: string[];
}

export class MemoryFtsIndex {
  readonly table: MemoryFtsTable;
  private readonly docs: MemoryFtsDoc[];
  private readonly globalDocFreq: Map<string, number>;
  private readonly globalPostings: Map<string, number[]>;
  private readonly globalSortedStems: string[];
  private readonly scopePostings: Map<string, ScopePostings>;
  private readonly averageDocLength: number;
  private readonly totalDocs: number;
  private readonly phraseCache = new Map<string, PhrasePosting>();
  private readonly prefixLeafCache = new Map<string, string[]>();

  constructor(
    table: MemoryFtsTable,
    rows: ReadonlyArray<{ id: string; scope_id: string; content: string }>,
  ) {
    this.table = table;
    this.docs = [];
    this.globalDocFreq = new Map();
    this.globalPostings = new Map();
    this.scopePostings = new Map();
    let totalTokens = 0;
    for (const row of rows) {
      const content = typeof row.content === "string" ? row.content : "";
      const tokens = tokenizeFtsContent(content);
      const docIndex = this.docs.length;
      this.docs.push({
        id: String(row.id),
        scopeId: String(row.scope_id),
        content,
        tokens,
        length: tokens.length,
      });
      totalTokens += tokens.length;
      if (tokens.length === 0) continue;
      const tf = new Map<string, number>();
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
      for (const stem of tf.keys()) {
        this.globalDocFreq.set(stem, (this.globalDocFreq.get(stem) ?? 0) + 1);
        const postings = this.globalPostings.get(stem);
        if (postings === undefined) this.globalPostings.set(stem, [docIndex]);
        else postings.push(docIndex);
      }
    }
    this.totalDocs = this.docs.length;
    this.globalSortedStems = [...this.globalDocFreq.keys()].sort();
    this.averageDocLength =
      this.totalDocs > 0 ? Math.max(1, totalTokens / this.totalDocs) : 1;
    // Second pass: per-scope postings with precomputed single-token BM25 terms.
    for (let docIndex = 0; docIndex < this.docs.length; docIndex += 1) {
      const doc = this.docs[docIndex] as MemoryFtsDoc;
      if (doc.tokens.length === 0) continue;
      const tf = new Map<string, number>();
      for (const token of doc.tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
      let scope = this.scopePostings.get(doc.scopeId);
      if (scope === undefined) {
        scope = { terms: new Map(), sortedStems: [] };
        this.scopePostings.set(doc.scopeId, scope);
      }
      const norm =
        1 - FTS_B + (FTS_B * doc.length) / Math.max(1, this.averageDocLength);
      for (const [stem, termFreq] of tf) {
        const df = this.globalDocFreq.get(stem) ?? 0;
        const idf = Math.max(MIN_IDF, Math.log((this.totalDocs - df + 0.5) / (df + 0.5)));
        const contribution =
          idf * (termFreq * (FTS_K1 + 1)) / (termFreq + FTS_K1 * norm);
        let list = scope.terms.get(stem);
        if (list === undefined) {
          list = [];
          scope.terms.set(stem, list);
        }
        list.push(docIndex, contribution);
      }
    }
    for (const scope of this.scopePostings.values()) {
      scope.sortedStems = [...scope.terms.keys()].sort();
    }
  }

  get size(): number {
    return this.totalDocs;
  }

  /**
   * Scoped document frequency for one queryable single token, matching the
   * SQLite FTS5 `MATCH '"token"' AND scope_id = ?` posting count. Returns
   * `undefined` for punctuation-bearing tokens that require phrase matching.
   */
  docFreq(scopeId: string, token: string, cap = 40_000): number | undefined {
    if (typeof token !== "string" || token.length < 2) return undefined;
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(token)) return undefined;
    const scope = this.scopePostings.get(scopeId);
    if (scope === undefined) return 0;
    if (/[^\p{L}\p{N}]/u.test(token)) return undefined;
    const stem = lexicalPorterStem(token.toLowerCase());
    const list = scope.terms.get(stem);
    if (list === undefined) return 0;
    const df = list.length / 2;
    return Math.min(cap, Math.max(0, Math.floor(df)));
  }

  private phraseTf(doc: MemoryFtsDoc, tokens: readonly string[]): number {
    const haystack = doc.tokens;
    const needle = tokens;
    if (needle.length === 0 || haystack.length < needle.length) return 0;
    let occurrences = 0;
    const limit = haystack.length - needle.length;
    for (let start = 0; start <= limit; start += 1) {
      let match = true;
      for (let offset = 0; offset < needle.length; offset += 1) {
        if (haystack[start + offset] !== needle[offset]) {
          match = false;
          break;
        }
      }
      if (match) occurrences += 1;
    }
    return occurrences;
  }

  private phraseGlobalDf(tokens: readonly string[]): number {
    const key = tokens.join("\u0000");
    const cached = this.phraseCache.get(key);
    if (cached !== undefined) return cached.df;
    let rarest: string | undefined;
    let rarestLength = Number.POSITIVE_INFINITY;
    for (const token of tokens) {
      const posting = this.globalPostings.get(token);
      const length = posting?.length ?? 0;
      if (length < rarestLength) {
        rarest = token;
        rarestLength = length;
      }
    }
    let df = 0;
    if (rarest !== undefined && rarestLength > 0) {
      for (const docIndex of this.globalPostings.get(rarest) ?? []) {
        if (this.phraseTf(this.docs[docIndex] as MemoryFtsDoc, tokens) > 0) df += 1;
      }
    }
    const idf = df > 0
      ? Math.max(MIN_IDF, Math.log((this.totalDocs - df + 0.5) / (df + 0.5)))
      : 0;
    if (this.phraseCache.size >= PHRASE_CACHE_LIMIT) {
      const oldest = this.phraseCache.keys().next().value;
      if (oldest !== undefined) this.phraseCache.delete(oldest);
    }
    this.phraseCache.set(key, { df, idf });
    return df;
  }

  private phraseLeafScores(
    scopeId: string,
    tokens: readonly string[],
  ): Map<number, number> | undefined {
    const scope = this.scopePostings.get(scopeId);
    if (scope === undefined) return new Map();
    let rarest: string | undefined;
    let rarestSize = Number.POSITIVE_INFINITY;
    for (const token of tokens) {
      const list = scope.terms.get(token);
      if (list === undefined) return new Map();
      if (list.length < rarestSize) {
        rarest = token;
        rarestSize = list.length;
      }
    }
    if (rarest === undefined || rarestSize === 0) return new Map();
    this.phraseGlobalDf(tokens);
    const phraseKey = tokens.join("\u0000");
    const cached = this.phraseCache.get(phraseKey);
    const idf = cached?.idf ?? 0;
    if (idf <= 0) return new Map();
    const scores = new Map<number, number>();
    const list = scope.terms.get(rarest) as number[];
    for (let index = 0; index < list.length; index += 2) {
      const docIndex = list[index] as number;
      const doc = this.docs[docIndex] as MemoryFtsDoc;
      const tf = this.phraseTf(doc, tokens);
      if (tf <= 0) continue;
      const norm =
        1 - FTS_B + (FTS_B * doc.length) / Math.max(1, this.averageDocLength);
      scores.set(docIndex, (idf * (tf * (FTS_K1 + 1))) / (tf + FTS_K1 * norm));
    }
    return scores;
  }

  private prefixLeafScores(
    scopeId: string,
    rawToken: string,
  ): Map<number, number> | undefined {
    const scope = this.scopePostings.get(scopeId);
    if (scope === undefined) return new Map();
    const stemPrefix = lexicalPorterStem(rawToken.toLowerCase());
    let matchedStems = this.prefixLeafCache.get(stemPrefix);
    if (matchedStems === undefined) {
      const stems = this.globalSortedStems;
      let low = 0;
      let high = stems.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if ((stems[mid] as string) < stemPrefix) low = mid + 1;
        else high = mid;
      }
      matchedStems = [];
      for (let index = low; index < stems.length; index += 1) {
        const stem = stems[index] as string;
        if (!stem.startsWith(stemPrefix)) break;
        matchedStems.push(stem);
      }
      if (this.prefixLeafCache.size >= PREFIX_LEAF_CACHE_LIMIT) {
        const oldest = this.prefixLeafCache.keys().next().value;
        if (oldest !== undefined) this.prefixLeafCache.delete(oldest);
      }
      this.prefixLeafCache.set(stemPrefix, matchedStems);
    }
    if (matchedStems.length === 0) return new Map();
    const scores = new Map<number, number>();
    for (const stem of matchedStems) {
      const list = scope.terms.get(stem);
      if (list === undefined) continue;
      for (let index = 0; index < list.length; index += 2) {
        const docIndex = list[index] as number;
        scores.set(docIndex, (scores.get(docIndex) ?? 0) + (list[index + 1] as number));
      }
    }
    return scores;
  }

  private evaluateNode(scopeId: string, node: FtsNode): Map<number, number> {
    if (node.kind === "and") {
      const left = this.evaluateNode(scopeId, node.left);
      if (left.size === 0) return left;
      const right = this.evaluateNode(scopeId, node.right);
      if (right.size === 0) return new Map();
      const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
      const out = new Map<number, number>();
      for (const [docIndex, score] of smaller) {
        const other = larger.get(docIndex);
        if (other === undefined) continue;
        out.set(docIndex, score + other);
      }
      return out;
    }
    if (node.kind === "or") {
      const leaves: FtsNode[] = [];
      const collect = (current: FtsNode): void => {
        if (current.kind === "or") {
          collect(current.left);
          collect(current.right);
        } else {
          leaves.push(current);
        }
      };
      collect(node);
      const out = new Map<number, number>();
      for (const leaf of leaves) {
        const scores = this.evaluateNode(scopeId, leaf);
        for (const [docIndex, score] of scores) {
          out.set(docIndex, (out.get(docIndex) ?? 0) + score);
        }
      }
      return out;
    }
    if (node.prefix) return this.prefixLeafScores(scopeId, node.tokens[0] as string) ?? new Map();
    if (node.tokens.length > 1) return this.phraseLeafScores(scopeId, node.tokens) ?? new Map();
    const scope = this.scopePostings.get(scopeId);
    if (scope === undefined) return new Map();
    const list = scope.terms.get(node.tokens[0] as string);
    if (list === undefined) return new Map();
    const scores = new Map<number, number>();
    for (let index = 0; index < list.length; index += 2) {
      scores.set(list[index] as number, list[index + 1] as number);
    }
    return scores;
  }

  private queryExpression(
    scopeId: string,
    expression: string,
    limit: number,
  ): MemoryFtsHit[] | null {
    if (limit <= 0 || expression.trim().length === 0) return [];
    const ast = parseFtsExpression(expression);
    if (ast === null) return null;
    try {
      const scores = this.evaluateNode(scopeId, ast);
      if (scores.size === 0) return [];
      const docs = this.docs;
      const worse = (
        leftIndex: number,
        leftScore: number,
        rightIndex: number,
        rightScore: number,
      ): boolean => {
        if (leftScore !== rightScore) return leftScore < rightScore;
        const leftId = (docs[leftIndex] as MemoryFtsDoc).id;
        const rightId = (docs[rightIndex] as MemoryFtsDoc).id;
        return leftId > rightId;
      };
      if (scores.size <= limit) {
        const hits: MemoryFtsHit[] = [];
        for (const [docIndex, rawScore] of scores) {
          const doc = docs[docIndex] as MemoryFtsDoc;
          if (doc.scopeId !== scopeId) continue;
          hits.push({ id: doc.id, score: Math.max(0, rawScore), content: doc.content });
        }
        hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return hits;
      }
      // Bounded min-heap of the best `limit` entries, root = worst kept entry.
      const heapDoc = new Int32Array(limit);
      const heapScore = new Float64Array(limit);
      let size = 0;
      const swap = (a: number, b: number): void => {
        const td = heapDoc[a] as number;
        const ts = heapScore[a] as number;
        heapDoc[a] = heapDoc[b] as number;
        heapScore[a] = heapScore[b] as number;
        heapDoc[b] = td;
        heapScore[b] = ts;
      };
      const siftUp = (start: number): void => {
        let child = start;
        while (child > 0) {
          const parent = (child - 1) >> 1;
          if (
            !worse(
              heapDoc[child] as number,
              heapScore[child] as number,
              heapDoc[parent] as number,
              heapScore[parent] as number,
            )
          ) {
            break;
          }
          swap(child, parent);
          child = parent;
        }
      };
      const siftDown = (start: number): void => {
        let parent = start;
        for (;;) {
          const left = parent * 2 + 1;
          if (left >= size) break;
          let worst = left;
          const right = left + 1;
          if (
            right < size &&
            worse(
              heapDoc[right] as number,
              heapScore[right] as number,
              heapDoc[left] as number,
              heapScore[left] as number,
            )
          ) {
            worst = right;
          }
          if (
            !worse(
              heapDoc[worst] as number,
              heapScore[worst] as number,
              heapDoc[parent] as number,
              heapScore[parent] as number,
            )
          ) {
            break;
          }
          swap(worst, parent);
          parent = worst;
        }
      };
      for (const [docIndex, rawScore] of scores) {
        const score = Math.max(0, rawScore);
        if (size < limit) {
          heapDoc[size] = docIndex;
          heapScore[size] = score;
          size += 1;
          siftUp(size - 1);
          continue;
        }
        const rootDoc = heapDoc[0] as number;
        const rootScore = heapScore[0] as number;
        if (!worse(rootDoc, rootScore, docIndex, score)) continue;
        heapDoc[0] = docIndex;
        heapScore[0] = score;
        siftDown(0);
      }
      const hits: MemoryFtsHit[] = [];
      for (let index = 0; index < size; index += 1) {
        const docIndex = heapDoc[index] as number;
        const doc = docs[docIndex] as MemoryFtsDoc;
        if (doc.scopeId !== scopeId) continue;
        hits.push({ id: doc.id, score: heapScore[index] as number, content: doc.content });
      }
      hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return hits;
    } catch {
      return null;
    }
  }

  /**
   * Mirrors `queryBoundedFtsShortlist` strict+broad merge for one scope:
   * optional strict expression (capped at `min(60, limit)`), broad expression
   * (capped at `limit`), max score per id, score-desc/id-asc order.
   */
  query(
    scopeId: string,
    expression: string,
    strictExpression: string | undefined,
    limit: number,
  ): MemoryFtsHit[] | null {
    const raw = new Map<string, MemoryFtsHit>();
    if (strictExpression !== undefined && strictExpression.trim().length > 0) {
      const strictHits = this.queryExpression(
        scopeId,
        strictExpression,
        Math.min(60, limit),
      );
      if (strictHits === null) return null;
      for (const hit of strictHits) {
        const prior = raw.get(hit.id);
        if (prior === undefined || hit.score > prior.score) raw.set(hit.id, hit);
      }
    }
    if (expression.trim().length > 0) {
      const broadHits = this.queryExpression(scopeId, expression, limit);
      if (broadHits === null) return null;
      for (const hit of broadHits) {
        const prior = raw.get(hit.id);
        if (prior === undefined || hit.score > prior.score) raw.set(hit.id, hit);
      }
    }
    return [...raw.values()]
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit);
  }
}


/** Builds one deterministic in-memory index from the live FTS5 table rows. */
export function buildMemoryFtsIndex(
  db: DatabaseHandle,
  table: MemoryFtsTable,
): MemoryFtsIndex | undefined {
  try {
    const rows = db
      .prepare(`SELECT id, scope_id, content FROM ${table} ORDER BY rowid`)
      .all<{ id: string; scope_id: string; content: string | null }>();
    if (rows.length === 0) return undefined;
    return new MemoryFtsIndex(
      table,
      rows.map((row) => ({
        id: String(row.id),
        scope_id: String(row.scope_id),
        content: typeof row.content === "string" ? row.content : "",
      })),
    );
  } catch {
    return undefined;
  }
}

/**
 * Builds one deterministic in-memory index for a single scope.
 *
 * Strictly SELECT-only (`WHERE scope_id = ? ORDER BY rowid`): zero SQLite
 * writes, no DDL and no pragmas. Returns `undefined` when the scope has no
 * rows or the table is absent, so callers transparently fall back to SQLite.
 */
export function buildScopedMemoryFtsIndex(
  db: DatabaseHandle,
  table: MemoryFtsTable,
  scopeId: string,
): MemoryFtsIndex | undefined {
  try {
    const rows = db
      .prepare(
        `SELECT id, scope_id, content FROM ${table} WHERE scope_id = ? ORDER BY rowid`,
      )
      .all<{ id: string; scope_id: string; content: string | null }>(scopeId);
    if (rows.length === 0) return undefined;
    return new MemoryFtsIndex(
      table,
      rows.map((row) => ({
        id: String(row.id),
        scope_id: String(row.scope_id),
        content: typeof row.content === "string" ? row.content : "",
      })),
    );
  } catch {
    return undefined;
  }
}
