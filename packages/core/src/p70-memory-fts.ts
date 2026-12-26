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
const PHRASE_SCORES_CACHE_LIMIT = 256;
const PREFIX_LEAF_CACHE_LIMIT = 1_024;
/** Above this intersected candidate count, delegate positional phrase scoring to SQLite FTS5 when a DB handle is attached. */
const PHRASE_SQLITE_DELEGATE_MIN_CANDIDATES = 64;
const PHRASE_SQLITE_DELEGATE_LIMIT = 512;

/** Fast two-pointer intersection of sorted ascending Uint32Arrays. */
function intersectSortedUint32(arrays: readonly Uint32Array[]): Uint32Array {
  if (arrays.length === 0) return new Uint32Array(0);
  if (arrays.length === 1) return arrays[0]!;
  // Start with the two smallest arrays to shrink intermediate size immediately.
  const ordered = [...arrays].sort((a, b) => a.length - b.length);
  let cur = ordered[0]!;
  for (let k = 1; k < ordered.length && cur.length > 0; k += 1) {
    const next = ordered[k]!;
    const out: number[] = [];
    let i = 0;
    let j = 0;
    while (i < cur.length && j < next.length) {
      const a = cur[i]!;
      const b = next[j]!;
      if (a === b) {
        out.push(a);
        i += 1;
        j += 1;
      } else if (a < b) {
        i += 1;
      } else {
        j += 1;
      }
    }
    cur = Uint32Array.from(out);
  }
  return cur;
}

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
      if (prefix && tokens.length !== 1 && /\s/u.test(raw)) return null;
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

/** Compact typed-array posting list: parallel doc-index and BM25 weight arrays. */
interface CompactPosting {
  docIds: Uint32Array;
  weights: Float64Array;
}

interface ScopePostings {
  /** stem -> compact parallel Uint32Array(docIndex) + Float64Array(BM25 weight). */
  terms: Map<string, CompactPosting>;
  sortedStems: string[];
}

export interface MemoryFtsBuildOptions {
  /** Optional read-only DB handle enabling zero-content-heap rowid hydration. */
  db?: DatabaseHandle;
}

export class MemoryFtsIndex {
  readonly table: MemoryFtsTable;
  private readonly docIds: string[];
  private readonly singleScopeId: string | undefined;
  private readonly docScopeIds: string[] | undefined;
  private readonly docLengths: Uint32Array;
  private readonly docRowids: Float64Array | undefined;
  private readonly docContents: string[] | undefined;
  private readonly db: DatabaseHandle | undefined;
  private readonly globalDocFreq: Map<string, number>;
  /** Only populated for multi-scope indexes; single-scope indexes reuse scopePostings directly. */
  private readonly globalPostings: Map<string, Uint32Array> | undefined;
  private readonly globalSortedStems: string[];
  private readonly scopePostings: Map<string, ScopePostings>;
  private readonly averageDocLength: number;
  private readonly totalDocs: number;
  private readonly phraseCache = new Map<string, PhrasePosting>();
  private readonly phraseScoresCache = new Map<string, CompactPosting>();
  private readonly prefixLeafCache = new Map<string, string[]>();
  /** Reusable dense sparse-set accumulator eliminating per-query Map allocations on OR/prefix queries. */
  private readonly accScores: Float64Array;
  private readonly accStamp: Uint32Array;
  private readonly accTouched: Uint32Array;
  private accGen = 0;

  constructor(
    table: MemoryFtsTable,
    rows: Iterable<{ id: string; scope_id: string; content: string; rowid?: number }>,
    options: MemoryFtsBuildOptions = {},
  ) {
    this.table = table;
    const docIds: string[] = [];
    const docScopeIdsTemp: string[] = [];
    const docLengthsTemp: number[] = [];
    const docRowidsTemp: number[] = [];
    const docContentsTemp: string[] = [];
    let allHaveRowids = options.db !== undefined;
    let firstScope: string | undefined;
    let multiScope = false;

    this.globalDocFreq = new Map();
    const rawScopePostings = new Map<string, Map<string, number[]>>();

    // Pass 1: single streaming pass over rows (no full-table JS row array peak!).
    let totalTokens = 0;
    const tf = new Map<string, number>();
    for (const row of rows) {
      const docIndex = docIds.length;
      const id = String(row.id);
      const scopeId = String(row.scope_id);
      const content = typeof row.content === "string" ? row.content : "";
      if (firstScope === undefined) firstScope = scopeId;
      else if (scopeId !== firstScope) multiScope = true;

      docIds.push(id);
      docScopeIdsTemp.push(scopeId);
      if (allHaveRowids) {
        if (typeof row.rowid === "number" && Number.isFinite(row.rowid)) {
          docRowidsTemp.push(row.rowid);
        } else {
          allHaveRowids = false;
          docRowidsTemp.length = 0;
        }
      }
      if (!allHaveRowids) docContentsTemp.push(content);

      const tokens = tokenizeFtsContent(content);
      docLengthsTemp.push(tokens.length);
      totalTokens += tokens.length;
      if (tokens.length === 0) continue;

      tf.clear();
      for (let t = 0; t < tokens.length; t += 1) {
        const stem = tokens[t]!;
        tf.set(stem, (tf.get(stem) ?? 0) + 1);
      }
      let scopeTerms = rawScopePostings.get(scopeId);
      if (scopeTerms === undefined) {
        scopeTerms = new Map();
        rawScopePostings.set(scopeId, scopeTerms);
      }
      for (const [stem, termFreq] of tf) {
        this.globalDocFreq.set(stem, (this.globalDocFreq.get(stem) ?? 0) + 1);
        let sp = scopeTerms.get(stem);
        if (sp === undefined) {
          sp = [docIndex, termFreq];
          scopeTerms.set(stem, sp);
        } else {
          sp.push(docIndex, termFreq);
        }
      }
    }

    const total = docIds.length;
    this.totalDocs = total;
    this.docIds = docIds;
    this.docLengths = Uint32Array.from(docLengthsTemp);
    const useLazyContent = allHaveRowids && total > 0 && options.db !== undefined;
    this.db = useLazyContent ? options.db : undefined;
    this.docRowids = useLazyContent ? Float64Array.from(docRowidsTemp) : undefined;
    this.docContents = useLazyContent ? undefined : docContentsTemp;
    this.singleScopeId = !multiScope ? firstScope : undefined;
    this.docScopeIds = multiScope ? docScopeIdsTemp : undefined;

    this.globalSortedStems = [...this.globalDocFreq.keys()].sort();
    this.averageDocLength = total > 0 ? Math.max(1, totalTokens / total) : 1;

    // Build globalPostings only for multi-scope indexes (derived directly from rawScopePostings).
    if (multiScope) {
      this.globalPostings = new Map();
      const merged = new Map<string, number[]>();
      for (const rawTerms of rawScopePostings.values()) {
        for (const [stem, pairs] of rawTerms) {
          let list = merged.get(stem);
          if (list === undefined) {
            list = [];
            merged.set(stem, list);
          }
          for (let i = 0; i < pairs.length; i += 2) list.push(pairs[i]!);
        }
      }
      for (const [stem, list] of merged) {
        list.sort((a, b) => a - b);
        this.globalPostings.set(stem, Uint32Array.from(list));
      }
      merged.clear();
    } else {
      this.globalPostings = undefined;
    }

    this.scopePostings = new Map();
    for (const [scopeId, rawTerms] of rawScopePostings) {
      const compactTerms = new Map<string, CompactPosting>();
      for (const [stem, pairs] of rawTerms) {
        const df = this.globalDocFreq.get(stem) ?? 0;
        const idf = Math.max(MIN_IDF, Math.log((total - df + 0.5) / (df + 0.5)));
        const count = pairs.length >>> 1;
        const docArr = new Uint32Array(count);
        const weightArr = new Float64Array(count);
        for (let i = 0; i < count; i += 1) {
          const dIdx = pairs[i << 1]!;
          const termFreq = pairs[(i << 1) + 1]!;
          const norm = 1 - FTS_B + (FTS_B * this.docLengths[dIdx]!) / Math.max(1, this.averageDocLength);
          docArr[i] = dIdx;
          weightArr[i] = (idf * (termFreq * (FTS_K1 + 1))) / (termFreq + FTS_K1 * norm);
        }
        compactTerms.set(stem, { docIds: docArr, weights: weightArr });
      }
      rawTerms.clear();
      this.scopePostings.set(scopeId, {
        terms: compactTerms,
        sortedStems: !multiScope ? this.globalSortedStems : [...compactTerms.keys()].sort(),
      });
    }
    rawScopePostings.clear();
    if (!multiScope) this.globalDocFreq.clear();

    this.accScores = new Float64Array(total);
    this.accStamp = new Uint32Array(total);
    this.accTouched = new Uint32Array(total);
  }

  get size(): number {
    return this.totalDocs;
  }

  private scopeOfDoc(docIndex: number): string {
    return this.docScopeIds !== undefined
      ? (this.docScopeIds[docIndex] as string)
      : (this.singleScopeId ?? "");
  }

  /** Fetch content strings on-demand for a small batch of docIndexes (strictly SELECT-only). */
  private fetchContentsByDocIndexes(indexes: readonly number[]): Map<number, string> {
    const out = new Map<number, string>();
    if (indexes.length === 0) return out;
    if (this.docContents !== undefined) {
      for (const idx of indexes) out.set(idx, this.docContents[idx] ?? "");
      return out;
    }
    if (this.db === undefined || this.docRowids === undefined) return out;
    const rowidToIndexes = new Map<number, number[]>();
    const uniqueRowids: number[] = [];
    for (const idx of indexes) {
      const rid = this.docRowids[idx];
      if (rid === undefined) continue;
      let list = rowidToIndexes.get(rid);
      if (list === undefined) {
        list = [idx];
        rowidToIndexes.set(rid, list);
        uniqueRowids.push(rid);
      } else {
        list.push(idx);
      }
    }
    const BATCH = 200;
    for (let offset = 0; offset < uniqueRowids.length; offset += BATCH) {
      const slice = uniqueRowids.slice(offset, offset + BATCH);
      const placeholders = slice.map(() => "?").join(",");
      const rows = this.db
        .prepare(`SELECT rowid, content FROM ${this.table} WHERE rowid IN (${placeholders})`)
        .all<{ rowid: number; content: string | null }>(...slice);
      for (const row of rows) {
        const text = typeof row.content === "string" ? row.content : "";
        const targets = rowidToIndexes.get(Number(row.rowid));
        if (targets === undefined) continue;
        for (const idx of targets) out.set(idx, text);
      }
    }
    return out;
  }

  private globalDocIdsForStem(stem: string): Uint32Array | undefined {
    if (this.globalPostings !== undefined) return this.globalPostings.get(stem);
    if (this.singleScopeId !== undefined) {
      return this.scopePostings.get(this.singleScopeId)?.terms.get(stem)?.docIds;
    }
    return undefined;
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
    const posting = scope.terms.get(stem);
    if (posting === undefined) return 0;
    const df = posting.docIds.length;
    return Math.min(cap, Math.max(0, df));
  }

  private phraseTfFromContent(
    content: string,
    tokens: readonly string[],
    prefixLast = false,
  ): number {
    if (tokens.length === 0 || content.length === 0) return 0;
    const haystack = tokenizeFtsContent(content);
    if (haystack.length < tokens.length) return 0;
    let occurrences = 0;
    const lastIdx = tokens.length - 1;
    const limit = haystack.length - tokens.length;
    for (let start = 0; start <= limit; start += 1) {
      let match = true;
      for (let offset = 0; offset < tokens.length; offset += 1) {
        const h = haystack[start + offset]!;
        const n = tokens[offset]!;
        if (prefixLast && offset === lastIdx) {
          if (!h.startsWith(n)) {
            match = false;
            break;
          }
        } else if (h !== n) {
          match = false;
          break;
        }
      }
      if (match) occurrences += 1;
    }
    return occurrences;
  }

  private docIndexForRowid(rowid: number): number {
    const rowids = this.docRowids;
    if (rowids === undefined) return -1;
    let low = 0;
    let high = rowids.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const val = rowids[mid]!;
      if (val === rowid) return mid;
      if (val < rowid) low = mid + 1;
      else high = mid - 1;
    }
    return -1;
  }

  private phraseGlobalDf(tokens: readonly string[]): number {
    const key = tokens.join("\u0000");
    const cached = this.phraseCache.get(key);
    if (cached !== undefined) return cached.df;
    const lists: Uint32Array[] = [];
    for (const token of tokens) {
      const posting = this.globalDocIdsForStem(token);
      if (posting === undefined || posting.length === 0) {
        this.phraseCache.set(key, { df: 0, idf: 0 });
        return 0;
      }
      lists.push(posting);
    }
    const intersected = intersectSortedUint32(lists);
    let df = 0;
    if (intersected.length > 0) {
      const candIndexes = Array.from(intersected);
      const contents = this.fetchContentsByDocIndexes(candIndexes);
      for (const docIndex of candIndexes) {
        if (this.phraseTfFromContent(contents.get(docIndex) ?? "", tokens) > 0) df += 1;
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

  private phraseLeafCompact(
    scopeId: string,
    tokens: readonly string[],
    prefixLast = false,
  ): CompactPosting {
    const cacheKey = `${scopeId}\u0000${prefixLast ? "1" : "0"}\u0000${tokens.join("\u0000")}`;
    const cachedPosting = this.phraseScoresCache.get(cacheKey);
    if (cachedPosting !== undefined) {
      this.phraseScoresCache.delete(cacheKey);
      this.phraseScoresCache.set(cacheKey, cachedPosting);
      return cachedPosting;
    }

    const storeAndReturn = (posting: CompactPosting): CompactPosting => {
      if (this.phraseScoresCache.size >= PHRASE_SCORES_CACHE_LIMIT) {
        const oldest = this.phraseScoresCache.keys().next().value;
        if (oldest !== undefined) this.phraseScoresCache.delete(oldest);
      }
      this.phraseScoresCache.set(cacheKey, posting);
      return posting;
    };

    const empty: CompactPosting = { docIds: new Uint32Array(0), weights: new Float64Array(0) };
    const scope = this.scopePostings.get(scopeId);
    if (scope === undefined) return storeAndReturn(empty);
    const lists: Uint32Array[] = [];
    const lastIdx = tokens.length - 1;
    for (let ti = 0; ti < tokens.length; ti += 1) {
      const token = tokens[ti]!;
      if (prefixLast && ti === lastIdx) {
        const matchedStems = this.prefixMatchedStems(token);
        if (matchedStems.length === 0) return storeAndReturn(empty);
        if (matchedStems.length === 1) {
          const p = scope.terms.get(matchedStems[0]!);
          if (p === undefined || p.docIds.length === 0) return storeAndReturn(empty);
          lists.push(p.docIds);
        } else {
          const union = new Set<number>();
          for (const st of matchedStems) {
            const p = scope.terms.get(st);
            if (p !== undefined) for (let j = 0; j < p.docIds.length; j += 1) union.add(p.docIds[j]!);
          }
          if (union.size === 0) return storeAndReturn(empty);
          lists.push(Uint32Array.from([...union].sort((a, b) => a - b)));
        }
      } else {
        const posting = scope.terms.get(token);
        if (posting === undefined || posting.docIds.length === 0) return storeAndReturn(empty);
        lists.push(posting.docIds);
      }
    }
    const intersected = intersectSortedUint32(lists);
    if (intersected.length === 0) return storeAndReturn(empty);

    if (
      intersected.length > PHRASE_SQLITE_DELEGATE_MIN_CANDIDATES &&
      this.db !== undefined &&
      this.docRowids !== undefined
    ) {
      const phraseExpr = prefixLast ? `"${tokens.join(" ")}"*` : `"${tokens.join(" ")}"`;
      const rows = this.db
        .prepare(
          `SELECT rowid, -bm25(${this.table}) AS s
             FROM ${this.table}
            WHERE ${this.table} MATCH ? AND scope_id = ?
            ORDER BY bm25(${this.table})
            LIMIT ?`,
        )
        .all<{ rowid: number; s: number }>(phraseExpr, scopeId, PHRASE_SQLITE_DELEGATE_LIMIT);
      const docIdsOut: number[] = [];
      const weightsOut: number[] = [];
      for (const row of rows) {
        const docIndex = this.docIndexForRowid(Number(row.rowid));
        if (docIndex >= 0) {
          docIdsOut.push(docIndex);
          weightsOut.push(Math.max(0, Number(row.s ?? 0)));
        }
      }
      return storeAndReturn({
        docIds: Uint32Array.from(docIdsOut),
        weights: Float64Array.from(weightsOut),
      });
    }

    const df = prefixLast
      ? (() => {
          const candIndexes = Array.from(intersected);
          const contents = this.fetchContentsByDocIndexes(candIndexes);
          let count = 0;
          for (const d of candIndexes) {
            if (this.phraseTfFromContent(contents.get(d) ?? "", tokens, true) > 0) count += 1;
          }
          return count;
        })()
      : this.phraseGlobalDf(tokens);
    const idf = df > 0
      ? Math.max(MIN_IDF, Math.log((this.totalDocs - df + 0.5) / (df + 0.5)))
      : 0;
    if (idf <= 0) return storeAndReturn(empty);
    const candIndexes = Array.from(intersected);
    const contents = this.fetchContentsByDocIndexes(candIndexes);
    const docIdsOut: number[] = [];
    const weightsOut: number[] = [];
    for (const docIndex of candIndexes) {
      const tf = this.phraseTfFromContent(contents.get(docIndex) ?? "", tokens, prefixLast);
      if (tf <= 0) continue;
      const norm =
        1 - FTS_B + (FTS_B * this.docLengths[docIndex]!) / Math.max(1, this.averageDocLength);
      docIdsOut.push(docIndex);
      weightsOut.push((idf * (tf * (FTS_K1 + 1))) / (tf + FTS_K1 * norm));
    }
    return storeAndReturn({
      docIds: Uint32Array.from(docIdsOut),
      weights: Float64Array.from(weightsOut),
    });
  }

  private phraseLeafScores(
    scopeId: string,
    tokens: readonly string[],
    prefixLast = false,
  ): Map<number, number> | undefined {
    const posting = this.phraseLeafCompact(scopeId, tokens, prefixLast);
    const scores = new Map<number, number>();
    const { docIds, weights } = posting;
    for (let i = 0; i < docIds.length; i += 1) scores.set(docIds[i]!, weights[i]!);
    return scores;
  }

  private prefixMatchedStems(rawToken: string): string[] {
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
    return matchedStems;
  }

  private prefixLeafScores(
    scopeId: string,
    rawToken: string,
  ): Map<number, number> | undefined {
    const scope = this.scopePostings.get(scopeId);
    if (scope === undefined) return new Map();
    const matchedStems = this.prefixMatchedStems(rawToken);
    if (matchedStems.length === 0) return new Map();
    const scores = new Map<number, number>();
    for (const stem of matchedStems) {
      const posting = scope.terms.get(stem);
      if (posting === undefined) continue;
      const { docIds, weights } = posting;
      for (let index = 0; index < docIds.length; index += 1) {
        const docIndex = docIds[index]!;
        scores.set(docIndex, (scores.get(docIndex) ?? 0) + weights[index]!);
      }
    }
    return scores;
  }

  /** Fast zero-Map sparse-array accumulation for flat OR / leaf queries. */
  private tryAccumulatePureOr(scopeId: string, root: FtsNode): number | null {
    const leaves: FtsTermNode[] = [];
    const collect = (node: FtsNode): boolean => {
      if (node.kind === "or") return collect(node.left) && collect(node.right);
      if (node.kind === "term") {
        leaves.push(node);
        return true;
      }
      return false;
    };
    if (!collect(root)) return null;
    const scope = this.scopePostings.get(scopeId);
    if (scope === undefined) return 0;

    this.accGen += 1;
    if (this.accGen >= 0x7fffffff) {
      this.accStamp.fill(0);
      this.accGen = 1;
    }
    const gen = this.accGen;
    const accScores = this.accScores;
    const accStamp = this.accStamp;
    const accTouched = this.accTouched;
    let touchedCount = 0;

    const addPosting = (posting: CompactPosting): void => {
      const { docIds, weights } = posting;
      for (let i = 0; i < docIds.length; i += 1) {
        const d = docIds[i]!;
        const w = weights[i]!;
        if (accStamp[d] !== gen) {
          accStamp[d] = gen;
          accScores[d] = w;
          accTouched[touchedCount] = d;
          touchedCount += 1;
        } else {
          accScores[d] = accScores[d]! + w;
        }
      }
    };

    for (const leaf of leaves) {
      if (leaf.tokens.length > 1) {
        const posting = this.phraseLeafCompact(scopeId, leaf.tokens, leaf.prefix);
        if (posting.docIds.length > 0) addPosting(posting);
      } else if (leaf.prefix) {
        const matchedStems = this.prefixMatchedStems(leaf.tokens[0] as string);
        for (const stem of matchedStems) {
          const posting = scope.terms.get(stem);
          if (posting !== undefined) addPosting(posting);
        }
      } else {
        const posting = scope.terms.get(leaf.tokens[0] as string);
        if (posting !== undefined) addPosting(posting);
      }
    }
    return touchedCount;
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
    if (node.tokens.length > 1) return this.phraseLeafScores(scopeId, node.tokens, node.prefix) ?? new Map();
    if (node.prefix) return this.prefixLeafScores(scopeId, node.tokens[0] as string) ?? new Map();
    const scope = this.scopePostings.get(scopeId);
    if (scope === undefined) return new Map();
    const posting = scope.terms.get(node.tokens[0] as string);
    if (posting === undefined) return new Map();
    const scores = new Map<number, number>();
    const { docIds, weights } = posting;
    for (let index = 0; index < docIds.length; index += 1) {
      scores.set(docIds[index]!, weights[index]!);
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
      const docIds = this.docIds;
      const worse = (
        leftIndex: number,
        leftScore: number,
        rightIndex: number,
        rightScore: number,
      ): boolean => {
        if (leftScore !== rightScore) return leftScore < rightScore;
        return (docIds[leftIndex] as string) > (docIds[rightIndex] as string);
      };

      const selectTopK = (
        count: number,
        forEachEntry: (fn: (docIndex: number, rawScore: number) => void) => void,
      ): MemoryFtsHit[] => {
        if (count === 0) return [];
        if (count <= limit) {
          const kept: Array<{ docIndex: number; score: number }> = [];
          forEachEntry((docIndex, rawScore) => {
            if (this.scopeOfDoc(docIndex) !== scopeId) return;
            kept.push({ docIndex, score: Math.max(0, rawScore) });
          });
          const contents = this.fetchContentsByDocIndexes(kept.map((k) => k.docIndex));
          const hits: MemoryFtsHit[] = kept.map((k) => ({
            id: docIds[k.docIndex] as string,
            score: k.score,
            content: contents.get(k.docIndex) ?? "",
          }));
          hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          return hits;
        }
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
            if (!worse(heapDoc[child]!, heapScore[child]!, heapDoc[parent]!, heapScore[parent]!)) {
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
            if (right < size && worse(heapDoc[right]!, heapScore[right]!, heapDoc[left]!, heapScore[left]!)) {
              worst = right;
            }
            if (!worse(heapDoc[worst]!, heapScore[worst]!, heapDoc[parent]!, heapScore[parent]!)) {
              break;
            }
            swap(worst, parent);
            parent = worst;
          }
        };
        forEachEntry((docIndex, rawScore) => {
          const score = Math.max(0, rawScore);
          if (size < limit) {
            heapDoc[size] = docIndex;
            heapScore[size] = score;
            size += 1;
            siftUp(size - 1);
            return;
          }
          if (!worse(heapDoc[0]!, heapScore[0]!, docIndex, score)) return;
          heapDoc[0] = docIndex;
          heapScore[0] = score;
          siftDown(0);
        });
        const winnerIndexes: number[] = [];
        const winnerScores: number[] = [];
        for (let index = 0; index < size; index += 1) {
          const docIndex = heapDoc[index] as number;
          if (this.scopeOfDoc(docIndex) !== scopeId) continue;
          winnerIndexes.push(docIndex);
          winnerScores.push(heapScore[index] as number);
        }
        const contents = this.fetchContentsByDocIndexes(winnerIndexes);
        const hits: MemoryFtsHit[] = winnerIndexes.map((docIndex, i) => ({
          id: docIds[docIndex] as string,
          score: winnerScores[i] as number,
          content: contents.get(docIndex) ?? "",
        }));
        hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return hits;
      };

      const pureOrCount = this.tryAccumulatePureOr(scopeId, ast);
      if (pureOrCount !== null) {
        const accTouched = this.accTouched;
        const accScores = this.accScores;
        return selectTopK(pureOrCount, (fn) => {
          for (let i = 0; i < pureOrCount; i += 1) {
            const d = accTouched[i]!;
            fn(d, accScores[d]!);
          }
        });
      }

      const scores = this.evaluateNode(scopeId, ast);
      return selectTopK(scores.size, (fn) => {
        for (const [docIndex, rawScore] of scores) fn(docIndex, rawScore);
      });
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
    const stmt = db.prepare(`SELECT rowid, id, scope_id, content FROM ${table} ORDER BY rowid`);
    const iterStmt = stmt as unknown as {
      iterate?: () => Iterable<{ rowid: number; id: string; scope_id: string; content: string | null }>;
    };
    const rows = typeof iterStmt.iterate === "function"
      ? iterStmt.iterate()
      : stmt.all<{ rowid: number; id: string; scope_id: string; content: string | null }>();
    function* normalizeRows(): Generator<{ rowid: number; id: string; scope_id: string; content: string }> {
      for (const row of rows) {
        yield {
          rowid: Number(row.rowid),
          id: String(row.id),
          scope_id: String(row.scope_id),
          content: typeof row.content === "string" ? row.content : "",
        };
      }
    }
    const idx = new MemoryFtsIndex(table, normalizeRows(), { db });
    return idx.size > 0 ? idx : undefined;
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
    const stmt = db.prepare(
      `SELECT rowid, id, scope_id, content FROM ${table} WHERE scope_id = ? ORDER BY rowid`,
    );
    const iterStmt = stmt as unknown as {
      iterate?: (s: string) => Iterable<{ rowid: number; id: string; scope_id: string; content: string | null }>;
    };
    const rows = typeof iterStmt.iterate === "function"
      ? iterStmt.iterate(scopeId)
      : stmt.all<{ rowid: number; id: string; scope_id: string; content: string | null }>(scopeId);
    function* normalizeRows(): Generator<{ rowid: number; id: string; scope_id: string; content: string }> {
      for (const row of rows) {
        yield {
          rowid: Number(row.rowid),
          id: String(row.id),
          scope_id: String(row.scope_id),
          content: typeof row.content === "string" ? row.content : "",
        };
      }
    }
    const idx = new MemoryFtsIndex(table, normalizeRows(), { db });
    return idx.size > 0 ? idx : undefined;
  } catch {
    return undefined;
  }
}
