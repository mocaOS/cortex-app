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
  /** Internal pre-built compact state from `buildScopedMemoryFtsIndexChunked`. */
  _prebuilt?: PrebuiltSingleScopeFtsState;
}

export interface ChunkedMemoryFtsBuildOptions {
  /** Rows read per SQLite keyset chunk (default 250). */
  chunkRows?: number;
  /** Max synchronous CPU budget per event-loop slice in milliseconds (default 8). */
  sliceBudgetMs?: number;
  /** Abort signal (e.g. engine shutdown or scope clear). */
  signal?: AbortSignal;
  /** Optional custom event-loop yield hook (defaults to `setImmediate` / `setTimeout(0)`). */
  yieldFn?: () => Promise<void>;
}

interface OverlayDoc {
  id: string;
  scopeId: string;
  rowid?: number;
  content: string;
  length: number;
  tf: Map<string, number>;
}

interface PrebuiltSingleScopeFtsState {
  scopeId: string;
  docIds: string[];
  docLengths: Uint32Array;
  docRowids: Float64Array | undefined;
  docContents: string[] | undefined;
  db: DatabaseHandle | undefined;
  totalTokens: number;
  compactTerms: Map<string, CompactPosting>;
  sortedStems: string[];
}

function defaultEventLoopYield(): Promise<void> {
  return new Promise((resolve) => {
    const immediate = (globalThis as { setImmediate?: (cb: () => void) => unknown }).setImmediate;
    if (typeof immediate === "function") immediate(() => resolve());
    else setTimeout(() => resolve(), 0);
  });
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
  private readonly baseTotalTokens: number;
  private readonly phraseCache = new Map<string, PhrasePosting>();
  private readonly phraseScoresCache = new Map<string, CompactPosting>();
  private readonly prefixLeafCache = new Map<string, string[]>();
  /** Reusable dense sparse-set accumulator eliminating per-query Map allocations on OR/prefix queries. */
  private readonly accScores: Float64Array;
  private readonly accStamp: Uint32Array;
  private readonly accTouched: Uint32Array;
  private accGen = 0;

  // Incremental write overlay — lazily allocated on first mutation so untouched
  // indexes pay zero memory or query overhead.
  private baseDocIndexById: Map<string, number> | undefined;
  private tombstonedBaseDocs: Set<number> | undefined;
  private tombstonedTokens = 0;
  private tombstonedStemDfByScope: Map<string, Map<string, number>> | undefined;
  private overlayDocs: Map<string, OverlayDoc> | undefined;
  private overlayTermsByScope: Map<string, Map<string, Map<string, number>>> | undefined;
  private overlayTotalTokens = 0;
  private mutationCount = 0;

  constructor(
    table: MemoryFtsTable,
    rows: Iterable<{ id: string; scope_id: string; content: string; rowid?: number }>,
    options: MemoryFtsBuildOptions = {},
  ) {
    this.table = table;
    if (options._prebuilt !== undefined) {
      const pre = options._prebuilt;
      const total = pre.docIds.length;
      this.totalDocs = total;
      this.baseTotalTokens = pre.totalTokens;
      this.docIds = pre.docIds;
      this.docLengths = pre.docLengths;
      this.db = pre.db;
      this.docRowids = pre.docRowids;
      this.docContents = pre.docContents;
      this.singleScopeId = total > 0 ? pre.scopeId : undefined;
      this.docScopeIds = undefined;
      this.globalDocFreq = new Map();
      this.globalPostings = undefined;
      this.globalSortedStems = pre.sortedStems;
      this.averageDocLength = total > 0 ? Math.max(1, pre.totalTokens / total) : 1;
      this.scopePostings = new Map();
      if (total > 0) {
        this.scopePostings.set(pre.scopeId, {
          terms: pre.compactTerms,
          sortedStems: pre.sortedStems,
        });
      }
      this.accScores = new Float64Array(total);
      this.accStamp = new Uint32Array(total);
      this.accTouched = new Uint32Array(total);
      return;
    }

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
    this.baseTotalTokens = totalTokens;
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
    return Math.max(
      0,
      this.totalDocs - (this.tombstonedBaseDocs?.size ?? 0) + (this.overlayDocs?.size ?? 0),
    );
  }

  /** Number of incremental upserts/removals applied since the base build. */
  get deltaCount(): number {
    return this.mutationCount;
  }

  /** True when the incremental overlay has grown enough to warrant background compaction. */
  shouldCompact(): boolean {
    return this.mutationCount >= Math.max(256, Math.floor(this.totalDocs * 0.05));
  }

  private ensureBaseDocIndexById(): Map<string, number> {
    if (this.baseDocIndexById === undefined) {
      const map = new Map<string, number>();
      for (let i = 0; i < this.docIds.length; i += 1) {
        map.set(this.docIds[i]!, i);
      }
      this.baseDocIndexById = map;
    }
    return this.baseDocIndexById;
  }

  private clearQueryMicroCaches(): void {
    this.phraseCache.clear();
    this.phraseScoresCache.clear();
    this.prefixLeafCache.clear();
  }

  private removeOverlayDoc(id: string): boolean {
    const existing = this.overlayDocs?.get(id);
    if (existing === undefined) return false;
    this.overlayDocs!.delete(id);
    this.overlayTotalTokens = Math.max(0, this.overlayTotalTokens - existing.length);
    const scopeTerms = this.overlayTermsByScope?.get(existing.scopeId);
    if (scopeTerms !== undefined) {
      for (const stem of existing.tf.keys()) {
        const docsForStem = scopeTerms.get(stem);
        if (docsForStem !== undefined) {
          docsForStem.delete(id);
          if (docsForStem.size === 0) scopeTerms.delete(stem);
        }
      }
      if (scopeTerms.size === 0) this.overlayTermsByScope!.delete(existing.scopeId);
    }
    return true;
  }

  private tombstoneBaseDoc(docIndex: number): void {
    if (this.tombstonedBaseDocs === undefined) this.tombstonedBaseDocs = new Set();
    if (this.tombstonedBaseDocs.has(docIndex)) return;
    this.tombstonedBaseDocs.add(docIndex);
    this.tombstonedTokens += this.docLengths[docIndex] ?? 0;
    const scopeId = this.scopeOfDoc(docIndex);
    const content = this.fetchContentsByDocIndexes([docIndex]).get(docIndex) ?? "";
    if (content.length > 0) {
      const uniqueStems = new Set(tokenizeFtsContent(content));
      if (uniqueStems.size > 0) {
        if (this.tombstonedStemDfByScope === undefined) {
          this.tombstonedStemDfByScope = new Map();
        }
        let stemCounts = this.tombstonedStemDfByScope.get(scopeId);
        if (stemCounts === undefined) {
          stemCounts = new Map();
          this.tombstonedStemDfByScope.set(scopeId, stemCounts);
        }
        for (const stem of uniqueStems) {
          stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1);
        }
      }
    }
  }

  /**
   * Incrementally inserts or replaces one document in O(tokens(doc)) without
   * rebuilding the base typed-array index. Pass `isNew: true` when `id` is a
   * freshly minted UUID so the lazy `baseDocIndexById` map is not even built.
   */
  upsertDocument(
    doc: { id: string; scope_id: string; content: string; rowid?: number },
    options?: { isNew?: boolean },
  ): void {
    const id = String(doc.id);
    const scopeId = String(doc.scope_id);
    const content = typeof doc.content === "string" ? doc.content : "";
    if (this.overlayDocs?.has(id)) {
      this.removeOverlayDoc(id);
    } else if (options?.isNew !== true || this.baseDocIndexById !== undefined) {
      const map = options?.isNew === true ? this.baseDocIndexById : this.ensureBaseDocIndexById();
      const baseIdx = map?.get(id);
      if (baseIdx !== undefined) this.tombstoneBaseDoc(baseIdx);
    }

    const tokens = tokenizeFtsContent(content);
    const tf = new Map<string, number>();
    for (let i = 0; i < tokens.length; i += 1) {
      const stem = tokens[i]!;
      tf.set(stem, (tf.get(stem) ?? 0) + 1);
    }

    if (this.overlayDocs === undefined) this.overlayDocs = new Map();
    if (this.overlayTermsByScope === undefined) this.overlayTermsByScope = new Map();
    this.overlayDocs.set(id, {
      id,
      scopeId,
      ...(doc.rowid !== undefined ? { rowid: doc.rowid } : {}),
      content,
      length: tokens.length,
      tf,
    });
    this.overlayTotalTokens += tokens.length;
    if (tf.size > 0) {
      let scopeTerms = this.overlayTermsByScope.get(scopeId);
      if (scopeTerms === undefined) {
        scopeTerms = new Map();
        this.overlayTermsByScope.set(scopeId, scopeTerms);
      }
      for (const [stem, freq] of tf) {
        let posting = scopeTerms.get(stem);
        if (posting === undefined) {
          posting = new Map();
          scopeTerms.set(stem, posting);
        }
        posting.set(id, freq);
      }
    }
    this.mutationCount += 1;
    this.clearQueryMicroCaches();
  }

  /**
   * Incrementally removes a retracted/deleted document from the index so it is
   * immediately absent from recall without rebuilding the scope.
   */
  removeDocument(id: string): boolean {
    const key = String(id);
    let changed = this.removeOverlayDoc(key);
    const baseIdx = this.ensureBaseDocIndexById().get(key);
    if (baseIdx !== undefined && !this.tombstonedBaseDocs?.has(baseIdx)) {
      this.tombstoneBaseDoc(baseIdx);
      changed = true;
    }
    if (changed) {
      this.mutationCount += 1;
      this.clearQueryMicroCaches();
    }
    return changed;
  }

  /** True when `id` is currently live (either in the overlay or untombstoned in base). */
  hasDocument(id: string): boolean {
    const key = String(id);
    if (this.overlayDocs?.has(key)) return true;
    const baseIdx = this.ensureBaseDocIndexById().get(key);
    return baseIdx !== undefined && !this.tombstonedBaseDocs?.has(baseIdx);
  }

  private effectiveTotalDocs(): number {
    return Math.max(1, this.size);
  }

  private effectiveAverageDocLength(): number {
    const total = this.size;
    if (total <= 0) return 1;
    const tokens = Math.max(0, this.baseTotalTokens - this.tombstonedTokens + this.overlayTotalTokens);
    return Math.max(1, tokens / total);
  }

  private effectiveGlobalStemDf(scopeId: string, stem: string): number {
    const baseDf = this.globalDocIdsForStem(stem)?.length ?? 0;
    let tombDf = 0;
    if (this.tombstonedStemDfByScope !== undefined) {
      if (this.singleScopeId !== undefined) {
        tombDf = this.tombstonedStemDfByScope.get(scopeId)?.get(stem) ?? 0;
      } else {
        for (const map of this.tombstonedStemDfByScope.values()) {
          tombDf += map.get(stem) ?? 0;
        }
      }
    }
    let overlayDf = 0;
    if (this.overlayTermsByScope !== undefined) {
      if (this.singleScopeId !== undefined) {
        overlayDf = this.overlayTermsByScope.get(scopeId)?.get(stem)?.size ?? 0;
      } else {
        for (const map of this.overlayTermsByScope.values()) {
          overlayDf += map.get(stem)?.size ?? 0;
        }
      }
    }
    return Math.max(0, baseDf - tombDf + overlayDf);
  }

  private evaluateNodeOverlay(scopeId: string, node: FtsNode): Map<string, number> {
    const out = new Map<string, number>();
    const scopeTerms = this.overlayTermsByScope?.get(scopeId);
    if (scopeTerms === undefined || scopeTerms.size === 0 || this.overlayDocs === undefined) {
      return out;
    }
    if (node.kind === "and") {
      const left = this.evaluateNodeOverlay(scopeId, node.left);
      if (left.size === 0) return out;
      const right = this.evaluateNodeOverlay(scopeId, node.right);
      if (right.size === 0) return out;
      const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
      for (const [docId, score] of smaller) {
        const other = larger.get(docId);
        if (other !== undefined) out.set(docId, score + other);
      }
      return out;
    }
    if (node.kind === "or") {
      const left = this.evaluateNodeOverlay(scopeId, node.left);
      for (const [docId, score] of left) out.set(docId, score);
      const right = this.evaluateNodeOverlay(scopeId, node.right);
      for (const [docId, score] of right) out.set(docId, (out.get(docId) ?? 0) + score);
      return out;
    }
    const effectiveN = this.effectiveTotalDocs();
    const avgLen = this.effectiveAverageDocLength();
    const scoreTf = (docLen: number, tf: number, df: number): number => {
      const idf = Math.max(MIN_IDF, Math.log((effectiveN - df + 0.5) / (df + 0.5)));
      const norm = 1 - FTS_B + (FTS_B * docLen) / avgLen;
      return (idf * (tf * (FTS_K1 + 1))) / (tf + FTS_K1 * norm);
    };

    if (node.tokens.length > 1) {
      const tokens = node.tokens;
      const lastIdx = tokens.length - 1;
      let candidates: Set<string> | undefined;
      for (let ti = 0; ti < tokens.length; ti += 1) {
        const token = tokens[ti]!;
        const matched = new Set<string>();
        if (node.prefix && ti === lastIdx) {
          const prefixStem = lexicalPorterStem(token.toLowerCase());
          for (const [stem, posting] of scopeTerms) {
            if (!stem.startsWith(prefixStem)) continue;
            for (const docId of posting.keys()) matched.add(docId);
          }
        } else {
          const posting = scopeTerms.get(token);
          if (posting !== undefined) {
            for (const docId of posting.keys()) matched.add(docId);
          }
        }
        if (matched.size === 0) return out;
        if (candidates === undefined) {
          candidates = matched;
        } else {
          for (const docId of [...candidates]) {
            if (!matched.has(docId)) candidates.delete(docId);
          }
          if (candidates.size === 0) return out;
        }
      }
      if (candidates === undefined || candidates.size === 0) return out;
      const tfs: Array<{ doc: OverlayDoc; tf: number }> = [];
      for (const docId of candidates) {
        const doc = this.overlayDocs.get(docId);
        if (doc === undefined || doc.scopeId !== scopeId) continue;
        const tf = this.phraseTfFromContent(doc.content, tokens, node.prefix);
        if (tf > 0) tfs.push({ doc, tf });
      }
      if (tfs.length === 0) return out;
      const baseDf = node.prefix ? 0 : this.phraseGlobalDf(tokens);
      const df = Math.max(1, baseDf + tfs.length);
      for (const { doc, tf } of tfs) {
        out.set(doc.id, scoreTf(doc.length, tf, df));
      }
      return out;
    }

    if (node.prefix) {
      const stemPrefix = lexicalPorterStem((node.tokens[0] as string).toLowerCase());
      for (const [stem, posting] of scopeTerms) {
        if (!stem.startsWith(stemPrefix)) continue;
        const df = Math.max(1, this.effectiveGlobalStemDf(scopeId, stem));
        for (const [docId, tf] of posting) {
          const doc = this.overlayDocs.get(docId);
          if (doc === undefined || doc.scopeId !== scopeId) continue;
          out.set(docId, (out.get(docId) ?? 0) + scoreTf(doc.length, tf, df));
        }
      }
      return out;
    }

    const stem = node.tokens[0] as string;
    const posting = scopeTerms.get(stem);
    if (posting === undefined) return out;
    const df = Math.max(1, this.effectiveGlobalStemDf(scopeId, stem));
    for (const [docId, tf] of posting) {
      const doc = this.overlayDocs.get(docId);
      if (doc === undefined || doc.scopeId !== scopeId) continue;
      out.set(docId, scoreTf(doc.length, tf, df));
    }
    return out;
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
    const overlayTerms = this.overlayTermsByScope?.get(scopeId);
    if (scope === undefined && overlayTerms === undefined) return 0;
    if (/[^\p{L}\p{N}]/u.test(token)) return undefined;
    const stem = lexicalPorterStem(token.toLowerCase());
    const baseDf = scope?.terms.get(stem)?.docIds.length ?? 0;
    const tombDf = this.tombstonedStemDfByScope?.get(scopeId)?.get(stem) ?? 0;
    const overlayDf = overlayTerms?.get(stem)?.size ?? 0;
    const df = Math.max(0, baseDf - tombDf + overlayDf);
    return Math.min(cap, df);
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
    isEligible?: (id: string) => boolean,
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

      const tombstoned = this.tombstonedBaseDocs;
      const selectTopK = (
        count: number,
        forEachEntry: (fn: (docIndex: number, rawScore: number) => void) => void,
      ): MemoryFtsHit[] => {
        if (count === 0) return [];
        if (count <= limit) {
          const kept: Array<{ docIndex: number; score: number }> = [];
          forEachEntry((docIndex, rawScore) => {
            if (tombstoned !== undefined && tombstoned.has(docIndex)) return;
            if (this.scopeOfDoc(docIndex) !== scopeId) return;
            if (isEligible !== undefined && !isEligible(docIds[docIndex] as string)) return;
            kept.push({ docIndex, score: Math.max(0, rawScore) });
          });
          if (kept.length === 0) return [];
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
          if (tombstoned !== undefined && tombstoned.has(docIndex)) return;
          if (this.scopeOfDoc(docIndex) !== scopeId) return;
          if (isEligible !== undefined && !isEligible(docIds[docIndex] as string)) return;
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
        if (size === 0) return [];
        const winnerIndexes: number[] = [];
        const winnerScores: number[] = [];
        for (let index = 0; index < size; index += 1) {
          const docIndex = heapDoc[index] as number;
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

      const mergeWithOverlay = (baseHits: MemoryFtsHit[]): MemoryFtsHit[] => {
        const overlayDocs = this.overlayDocs;
        if (overlayDocs === undefined || overlayDocs.size === 0) return baseHits;
        const overlayScores = this.evaluateNodeOverlay(scopeId, ast);
        if (overlayScores.size === 0) return baseHits;
        const merged = new Map<string, MemoryFtsHit>();
        for (const hit of baseHits) {
          if (!overlayDocs.has(hit.id)) merged.set(hit.id, hit);
        }
        for (const [docId, rawScore] of overlayScores) {
          const doc = overlayDocs.get(docId);
          if (doc === undefined || doc.scopeId !== scopeId) continue;
          if (isEligible !== undefined && !isEligible(docId)) continue;
          const score = Math.max(0, rawScore);
          const prior = merged.get(docId);
          if (prior === undefined || score > prior.score) {
            merged.set(docId, { id: docId, score, content: doc.content });
          }
        }
        return [...merged.values()]
          .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, limit);
      };

      const pureOrCount = this.tryAccumulatePureOr(scopeId, ast);
      if (pureOrCount !== null) {
        const accTouched = this.accTouched;
        const accScores = this.accScores;
        const baseHits = selectTopK(pureOrCount, (fn) => {
          for (let i = 0; i < pureOrCount; i += 1) {
            const d = accTouched[i]!;
            fn(d, accScores[d]!);
          }
        });
        return mergeWithOverlay(baseHits);
      }

      const scores = this.evaluateNode(scopeId, ast);
      const baseHits = selectTopK(scores.size, (fn) => {
        for (const [docIndex, rawScore] of scores) fn(docIndex, rawScore);
      });
      return mergeWithOverlay(baseHits);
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
    isEligible?: (id: string) => boolean,
  ): MemoryFtsHit[] | null {
    const raw = new Map<string, MemoryFtsHit>();
    if (strictExpression !== undefined && strictExpression.trim().length > 0) {
      const strictHits = this.queryExpression(
        scopeId,
        strictExpression,
        Math.min(60, limit),
        isEligible,
      );
      if (strictHits === null) return null;
      for (const hit of strictHits) {
        const prior = raw.get(hit.id);
        if (prior === undefined || hit.score > prior.score) raw.set(hit.id, hit);
      }
    }
    if (expression.trim().length > 0) {
      const broadHits = this.queryExpression(scopeId, expression, limit, isEligible);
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

/**
 * Prepares an O(log N) INTEGER PRIMARY KEY keyset-pagination query against the
 * FTS5 shadow content table (`${table}_content`).
 *
 * SQLite's FTS5 virtual table executes `WHERE rowid > ?` as a linear scan from
 * rowid 1 on every chunk (`SCAN ... VIRTUAL TABLE INDEX 64:>`), turning a
 * 160k-row chunked build into O(N² / chunkRows) (~50M row reads). Reading
 * `${table}_content` via `WHERE id > ? ORDER BY id ASC LIMIT ?` uses
 * `SEARCH ${table}_content USING INTEGER PRIMARY KEY (rowid>?)` — strictly
 * O(log N) seek per chunk and O(N) total rows across the whole build. Falls
 * back to the virtual table automatically if the shadow table is absent.
 */
function prepareChunkedFtsContentReader(
  db: DatabaseHandle,
  table: MemoryFtsTable,
): {
  readChunk: (
    scopeId: string,
    afterRowid: number,
    limit: number,
  ) => Array<{ rowid: number; doc_id: string; scope_id: string; content: string | null }>;
  usesShadowContent: boolean;
} {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all<{ cid: number; name: string }>();
    const hasExpectedLayout =
      cols.length >= 3 &&
      cols[0]?.name === "id" &&
      cols[1]?.name === "scope_id" &&
      cols[2]?.name === "content";
    if (hasExpectedLayout) {
      const contentStmt = db.prepare(
        `SELECT id AS rowid, c0 AS doc_id, c1 AS scope_id,
                CASE WHEN c1 = ? THEN c2 ELSE NULL END AS content
           FROM ${table}_content
          WHERE id > ?
          ORDER BY id ASC
          LIMIT ?`,
      );
      return {
        readChunk: (scopeId, afterRowid, limit) =>
          contentStmt.all<{
            rowid: number;
            doc_id: string;
            scope_id: string;
            content: string | null;
          }>(scopeId, afterRowid, limit),
        usesShadowContent: true,
      };
    }
  } catch {
    // Contentless FTS5 or mock handle without shadow tables: fall back cleanly.
  }
  const fallbackStmt = db.prepare(
    `SELECT rowid, id AS doc_id, scope_id, content FROM ${table} WHERE scope_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`,
  );
  return {
    readChunk: (scopeId, afterRowid, limit) =>
      fallbackStmt.all<{
        rowid: number;
        doc_id: string;
        scope_id: string;
        content: string | null;
      }>(scopeId, afterRowid, limit),
    usesShadowContent: false,
  };
}

/**
 * Builds one deterministic single-scope `MemoryFtsIndex` cooperatively in
 * bounded event-loop slices so `/health`, concurrent writes and live SQLite
 * FTS5 recalls stay responsive throughout cold materialisation of 60k–250k
 * row scopes.
 *
 * Strictly SELECT-only: zero SQLite writes, zero DDL, O(N) total row visits
 * via `${table}_content` INTEGER PRIMARY KEY seeks, and cleanly abortable via
 * `options.signal`.
 */
export async function buildScopedMemoryFtsIndexChunked(
  db: DatabaseHandle,
  table: MemoryFtsTable,
  scopeId: string,
  options: ChunkedMemoryFtsBuildOptions = {},
): Promise<MemoryFtsIndex | undefined> {
  const chunkRows = Math.max(16, Math.min(2_000, Math.floor(options.chunkRows ?? 500)));
  const sliceBudgetMs = Math.max(1, Math.min(50, Number(options.sliceBudgetMs ?? 8)));
  const signal = options.signal;
  const yieldLoop = options.yieldFn ?? defaultEventLoopYield;
  if (signal?.aborted) return undefined;

  try {
    const reader = prepareChunkedFtsContentReader(db, table);
    const docIds: string[] = [];
    const docLengthsTemp: number[] = [];
    const docRowidsTemp: number[] = [];
    const rawTerms = new Map<string, number[]>();
    const tf = new Map<string, number>();
    let totalTokens = 0;
    let lastRowid = Number.MIN_SAFE_INTEGER;
    let sliceStart = performance.now();

    for (;;) {
      if (signal?.aborted) return undefined;
      const chunk = reader.readChunk(scopeId, lastRowid, chunkRows);
      if (chunk.length === 0) break;

      for (let i = 0; i < chunk.length; i += 1) {
        const row = chunk[i]!;
        const rid = Number(row.rowid);
        if (rid > lastRowid) lastRowid = rid;
        if (String(row.scope_id) !== scopeId) continue;
        const docIndex = docIds.length;
        docIds.push(String(row.doc_id));
        docRowidsTemp.push(rid);
        const content = typeof row.content === "string" ? row.content : "";
        const tokens = tokenizeFtsContent(content);
        docLengthsTemp.push(tokens.length);
        totalTokens += tokens.length;
        if (tokens.length > 0) {
          tf.clear();
          for (let t = 0; t < tokens.length; t += 1) {
            const stem = tokens[t]!;
            tf.set(stem, (tf.get(stem) ?? 0) + 1);
          }
          for (const [stem, termFreq] of tf) {
            let sp = rawTerms.get(stem);
            if (sp === undefined) {
              sp = [docIndex, termFreq];
              rawTerms.set(stem, sp);
            } else {
              sp.push(docIndex, termFreq);
            }
          }
        }
        if ((i & 31) === 31 && performance.now() - sliceStart >= sliceBudgetMs) {
          await yieldLoop();
          if (signal?.aborted) return undefined;
          sliceStart = performance.now();
        }
      }

      if (chunk.length < chunkRows) break;
      await yieldLoop();
      if (signal?.aborted) return undefined;
      sliceStart = performance.now();
    }

    const total = docIds.length;
    if (total === 0) return undefined;
    const docLengths = Uint32Array.from(docLengthsTemp);
    const docRowids = Float64Array.from(docRowidsTemp);
    const averageDocLength = Math.max(1, totalTokens / total);
    const compactTerms = new Map<string, CompactPosting>();

    let compacted = 0;
    for (const [stem, pairs] of rawTerms) {
      const count = pairs.length >>> 1;
      const df = count;
      const idf = Math.max(MIN_IDF, Math.log((total - df + 0.5) / (df + 0.5)));
      const docArr = new Uint32Array(count);
      const weightArr = new Float64Array(count);
      for (let i = 0; i < count; i += 1) {
        const dIdx = pairs[i << 1]!;
        const termFreq = pairs[(i << 1) + 1]!;
        const norm = 1 - FTS_B + (FTS_B * docLengths[dIdx]!) / averageDocLength;
        docArr[i] = dIdx;
        weightArr[i] = (idf * (termFreq * (FTS_K1 + 1))) / (termFreq + FTS_K1 * norm);
      }
      compactTerms.set(stem, { docIds: docArr, weights: weightArr });
      compacted += 1;
      if ((compacted & 511) === 0 && performance.now() - sliceStart >= sliceBudgetMs) {
        await yieldLoop();
        if (signal?.aborted) return undefined;
        sliceStart = performance.now();
      }
    }
    rawTerms.clear();

    if (signal?.aborted) return undefined;
    const sortedStems = [...compactTerms.keys()].sort();
    const idx = new MemoryFtsIndex(table, [], {
      db,
      _prebuilt: {
        scopeId,
        docIds,
        docLengths,
        docRowids,
        docContents: undefined,
        db,
        totalTokens,
        compactTerms,
        sortedStems,
      },
    });
    return idx.size > 0 ? idx : undefined;
  } catch {
    return undefined;
  }
}
