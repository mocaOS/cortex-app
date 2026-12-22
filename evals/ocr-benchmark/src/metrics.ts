/**
 * Pure deterministic OCR benchmark metrics plus the downstream Cortex
 * retrieval evaluator.
 */

import {
  CortexEngine,
  extractEvidenceLocator,
  generateKeypair,
  type EvidenceInput,
  type RecallItem,
} from "@mocaos/cortex-core";
import { chunkMarkdown } from "@mocaos/cortex-feeders";

import type { OcrBenchmarkDoc } from "./corpus.ts";

export const DOWNSTREAM_SCOPE_ID = "scope:ocr-benchmark";
export const DOWNSTREAM_BASE_TIME = 1_800_000_000_000;
export const DOWNSTREAM_K = 8;

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

/**
 * Normalize whitespace and strip layout-only markup (Markdown headings, table
 * pipes/separators, LaTeX tabular boilerplate, emphasis commands and simple
 * HTML/layout tags) so plain text and LaTeX tables are scored fairly on text
 * fidelity. Raw layout-tag contamination is counted separately by
 * {@link countLayoutTagContamination}.
 */
export function normalizeForErrorRate(text: string): string {
  let value = text.replace(/\r\n?/g, "\n");
  // Drop synthetic page dividers (`## Page N`) and a duplicated top-level
  // `# <title>` header prepended by `pdfToMarkdown` so CER/WER measure body
  // transcription rather than Cortex's own structural wrapper.
  value = value.replace(/^[ \t]*##[ \t]+Page[ \t]+\d+[ \t]*$/gim, "\n");
  const topTitleMatch = /^[ \t]*#[ \t]+([^\n]+)\n+([\s\S]*)$/.exec(value.trimStart());
  if (topTitleMatch !== null) {
    const heading = (topTitleMatch[1] ?? "").trim();
    const rest = (topTitleMatch[2] ?? "").trimStart();
    const firstBodyLine = rest.split("\n").find((line) => line.trim().length > 0) ?? "";
    const strippedBodyLine = firstBodyLine.replace(/^[ \t]*#{1,6}[ \t]+/, "").trim();
    if (
      heading.length > 0 &&
      strippedBodyLine.toLowerCase().startsWith(heading.toLowerCase())
    ) {
      value = rest;
    }
  }
  // Markdown ATX heading markers.
  value = value.replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
  // Simple HTML/layout tags (including Nemotron-style layout tags).
  value = value.replace(/<\/?[A-Za-z][^>\n]*>/g, " ");
  // LaTeX tabular boilerplate.
  value = value.replace(/\\begin\{tabular\}(?:\{[^}]*\})?/g, " ");
  value = value.replace(/\\end\{tabular\}/g, " ");
  value = value.replace(/\\(?:toprule|midrule|bottomrule|hline)(?:\[[^\]]*\])?/g, " ");
  value = value.replace(/\\cline\{[^}]*\}/g, " ");
  value = value.replace(/\\cmidrule(?:\([^)]*\))?\{[^}]*\}/g, " ");
  // Inline LaTeX formatting commands — unwrap their content (including `\thead{}`).
  for (let pass = 0; pass < 2; pass += 1) {
    value = value.replace(
      /\\(?:thead|textbf|textit|emph|texttt|underline|textsf|textrm|mathrm|text)\{([^{}]*)\}/g,
      "$1",
    );
  }
  value = value.replace(/\\multicolumn\{\d+\}\{[^}]*\}\{([^{}]*)\}/g, "$1");
  value = value.replace(/\\multirow\{\d+\}\{[^}]*\}\{([^{}]*)\}/g, "$1");
  // LaTeX escaped symbols & thin spaces.
  value = value.replace(/\\([%&_$#])/g, "$1");
  value = value.replace(/\\[,;:!]/g, " ");
  // LaTeX row/cell separators.
  value = value.replace(/\\\\/g, "\n");
  value = value.replace(/&/g, " ");
  // Markdown table separator rows and pipe delimiters.
  value = value.replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/gm, " ");
  value = value.replace(/\|/g, " ");
  // List bullets and inline emphasis/code markers.
  value = value.replace(/^[ \t]*[-*+][ \t]+/gm, "");
  value = value.replace(/[*_`]+/g, "");
  // Collapse all whitespace (including NBSP) to single spaces.
  value = value.replace(/[\s\u00a0]+/g, " ").trim();
  return value;
}

function normalizeField(value: string): string {
  return value.replace(/[\s\u00a0]+/g, " ").trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Edit distances
// ---------------------------------------------------------------------------

function levenshteinTokens<T>(a: readonly T[], b: readonly T[], equals: (x: T, y: T) => boolean): number {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;
  const previous = new Int32Array(m + 1);
  const current = new Int32Array(m + 1);
  for (let j = 0; j <= m; j += 1) previous[j] = j;
  for (let i = 1; i <= n; i += 1) {
    current[0] = i;
    const ai = a[i - 1] as T;
    for (let j = 1; j <= m; j += 1) {
      const cost = equals(ai, b[j - 1] as T) ? 0 : 1;
      const deletion = (previous[j] ?? 0) + 1;
      const insertion = (current[j - 1] ?? 0) + 1;
      const substitution = (previous[j - 1] ?? 0) + cost;
      const best = deletion < insertion ? deletion : insertion;
      current[j] = substitution < best ? substitution : best;
    }
    for (let j = 0; j <= m; j += 1) previous[j] = current[j] ?? 0;
  }
  return previous[m] ?? 0;
}

function editDistanceChars(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const n = a.length;
  const m = b.length;
  const previous = new Int32Array(m + 1);
  const current = new Int32Array(m + 1);
  for (let j = 0; j <= m; j += 1) previous[j] = j;
  for (let i = 1; i <= n; i += 1) {
    current[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const deletion = (previous[j] ?? 0) + 1;
      const insertion = (current[j - 1] ?? 0) + 1;
      const substitution = (previous[j - 1] ?? 0) + cost;
      const best = deletion < insertion ? deletion : insertion;
      current[j] = substitution < best ? substitution : best;
    }
    // Swap rows without allocating.
    for (let j = 0; j <= m; j += 1) {
      const tmp = previous[j] ?? 0;
      previous[j] = current[j] ?? 0;
      current[j] = tmp;
    }
  }
  return previous[m] ?? 0;
}

const CHUNK_CHAR_LIMIT = 260;

function chunkWords(text: string, maxChars: number): string[] {
  if (text.length === 0) return [];
  const words = text.split(" ");
  const chunks: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length === 0) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current += ` ${word}`;
    } else {
      chunks.push(current);
      current = word;
    }
    while (current.length > maxChars) {
      chunks.push(current.slice(0, maxChars));
      current = current.slice(maxChars);
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function chunkedEditDistance(a: string, b: string): number {
  const aChunks = chunkWords(a, CHUNK_CHAR_LIMIT);
  const bChunks = chunkWords(b, CHUNK_CHAR_LIMIT);
  const count = Math.max(aChunks.length, bChunks.length);
  let distance = 0;
  for (let index = 0; index < count; index += 1) {
    const left = aChunks[index] ?? "";
    const right = bChunks[index] ?? "";
    distance += editDistanceChars(left, right);
  }
  return distance;
}

/**
 * Bounded character error rate (edit distance on normalized characters divided
 * by normalized reference length). Returns 0 for two empty normalized strings;
 * can exceed 1 when the hypothesis is much longer than the reference.
 */
export function characterErrorRate(reference: string, hypothesis: string): number {
  const ref = normalizeForErrorRate(reference);
  const hyp = normalizeForErrorRate(hypothesis);
  if (ref.length === 0 && hyp.length === 0) return 0;
  if (ref.length === 0) return hyp.length;
  const product = ref.length * hyp.length;
  const distance = product > 4_000_000 ? chunkedEditDistance(ref, hyp) : editDistanceChars(ref, hyp);
  return distance / ref.length;
}

/** Word-level Levenshtein WER over normalized whitespace-separated tokens. */
export function wordErrorRate(reference: string, hypothesis: string): number {
  const refWords = normalizeForErrorRate(reference).split(" ").filter((word) => word.length > 0);
  const hypWords = normalizeForErrorRate(hypothesis).split(" ").filter((word) => word.length > 0);
  if (refWords.length === 0 && hypWords.length === 0) return 0;
  if (refWords.length === 0) return hypWords.length;
  const distance = levenshteinTokens(refWords, hypWords, (a, b) => a === b);
  return distance / refWords.length;
}

// ---------------------------------------------------------------------------
// Field / cell / tag / page-order metrics
// ---------------------------------------------------------------------------

export interface CriticalFieldResult {
  matched: number;
  total: number;
  rate: number;
  missed: string[];
}

/** Exact case-insensitive, whitespace-normalized substring match per field. */
export function criticalFieldAccuracy(
  fields: readonly string[],
  hypothesis: string,
): CriticalFieldResult {
  const rawHaystack = normalizeField(hypothesis);
  const cleanHaystack = normalizeField(normalizeForErrorRate(hypothesis));
  const missed: string[] = [];
  let matched = 0;
  for (const field of fields) {
    const needle = normalizeField(field);
    if (
      needle.length > 0 &&
      (rawHaystack.includes(needle) || cleanHaystack.includes(needle))
    ) {
      matched += 1;
    } else {
      missed.push(field);
    }
  }
  const total = fields.length;
  return {
    matched,
    total,
    rate: total === 0 ? 1 : matched / total,
    missed,
  };
}

export function tableCellRecall(
  cells: readonly string[],
  hypothesis: string,
): { matched: number; total: number; rate: number } {
  const result = criticalFieldAccuracy(cells, hypothesis);
  return { matched: result.matched, total: result.total, rate: result.rate };
}

const LAYOUT_TAG_RE =
  /<(?:x_[^<>\n]*|y_[^<>\n]*|\/?class_[^<>\n]*|\/?s|predict_bbox|predict_classes|output_markdown|predict_no_text_in_pic)>/gi;

/** Count surviving Nemotron-style layout tokens in raw model Markdown. */
export function countLayoutTagContamination(text: string): number {
  const matches = text.match(LAYOUT_TAG_RE);
  return matches === null ? 0 : matches.length;
}

/** Parse `## Page N` / `Page N` / `Seite N` headings and verify ordering. */
export function checkPageOrder(
  markdown: string,
  expectedPages: readonly number[],
): { ordered: boolean; foundPages: number[] } {
  const foundPages: number[] = [];
  const pageHeadingRe = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*)?(?:Page|Seite)[ \t]+(\d+)\b/gi;
  let match: RegExpExecArray | null = pageHeadingRe.exec(markdown);
  while (match !== null) {
    const pageNumber = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(pageNumber) && foundPages[foundPages.length - 1] !== pageNumber) {
      foundPages.push(pageNumber);
    }
    match = pageHeadingRe.exec(markdown);
  }
  const ordered =
    foundPages.length === expectedPages.length &&
    foundPages.every((page, index) => page === expectedPages[index]);
  return { ordered, foundPages };
}

/** Linear-interpolated percentile; p in [0, 1] (values > 1 are treated as 0-100). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  let q = p > 1 ? p / 100 : p;
  if (!Number.isFinite(q)) return 0;
  q = Math.max(0, Math.min(1, q));
  if (sorted.length === 1) return sorted[0] ?? 0;
  const position = q * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const fraction = position - lower;
  const low = sorted[lower] ?? 0;
  const high = sorted[upper] ?? low;
  return low + (high - low) * fraction;
}

// ---------------------------------------------------------------------------
// Downstream Cortex retrieval evaluation
// ---------------------------------------------------------------------------

export interface DownstreamQueryResult {
  id: string;
  docId: string;
  query: string;
  recallAt5: number;
  ndcgAt10: number;
  pageCited: boolean | null;
  completeGroundedContext: boolean;
  retrievedIds: string[];
}

export interface DownstreamRetrievalSummary {
  queries: number;
  recallAt5: number;
  ndcgAt10: number;
  pageCitationAccuracy: number;
  completeGroundedContext: number;
  perQuery: DownstreamQueryResult[];
}

function containsToken(haystack: string, token: string): boolean {
  return normalizeField(haystack).includes(normalizeField(token));
}

function pageFromChunk(chunk: { headingPath: readonly string[]; content: string }): number | undefined {
  for (const segment of chunk.headingPath) {
    const match = /(?:Page|Seite)\s+(\d+)/i.exec(segment);
    if (match !== null) return Number.parseInt(match[1] ?? "", 10);
  }
  return undefined;
}

interface IngestedChunk {
  evidenceId: string;
  docId: string;
  page: number | undefined;
  content: string;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Ingest parsed Markdown into a real in-memory `CortexEngine`, run every corpus
 * query at `k = 8`, and score gold-token recall@5, nDCG@10, page-citation
 * accuracy and complete grounded context.
 */
export async function evaluateDownstreamRetrieval(
  docs: ReadonlyArray<{ doc: OcrBenchmarkDoc; markdown: string }>,
): Promise<DownstreamRetrievalSummary> {
  const engine = new CortexEngine({ now: () => DOWNSTREAM_BASE_TIME });
  try {
    const signer = generateKeypair("human:ocr-benchmark", "human");
    engine.registerPrincipal(signer);
    engine.createScope(
      { id: DOWNSTREAM_SCOPE_ID, name: "OCR Benchmark Eval", kind: "team" },
      signer,
    );

    const inputs: EvidenceInput[] = [];
    const chunkKeys: string[] = [];
    for (const entry of docs) {
      const sourceUri = `ocr://${entry.doc.id}/${entry.doc.filename}`;
      const chunks = chunkMarkdown(sourceUri, entry.markdown, { maxChars: 1200, minChars: 450 });
      for (const chunk of chunks) {
        const page = pageFromChunk(chunk);
        const chunkKey = `${entry.doc.id}:${chunk.id}`;
        chunkKeys.push(chunkKey);
        inputs.push({
          scopeId: DOWNSTREAM_SCOPE_ID,
          content: chunk.context,
          sourceUri,
          sourceClass: "ocr-benchmark",
          validAt: DOWNSTREAM_BASE_TIME,
          metadata: {
            docId: entry.doc.id,
            filename: entry.doc.filename,
            chunkId: chunk.id,
            headingPath: chunk.headingPath,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            ...(page !== undefined ? { pageNumber: page } : {}),
          },
        });
      }
    }

    const ingestedByDoc = new Map<string, IngestedChunk[]>();
    const ingestedById = new Map<string, IngestedChunk>();
    if (inputs.length > 0) {
      const batch = await engine.recordEvidenceBatch(inputs, signer);
      for (const record of batch.records) {
        const metadata = record.metadata ?? {};
        const docId = typeof metadata.docId === "string" ? metadata.docId : "";
        const page = typeof metadata.pageNumber === "number" ? metadata.pageNumber : undefined;
        const chunk: IngestedChunk = {
          evidenceId: record.id,
          docId,
          page,
          content: record.content ?? "",
        };
        ingestedById.set(record.id, chunk);
        const list = ingestedByDoc.get(docId);
        if (list === undefined) ingestedByDoc.set(docId, [chunk]);
        else list.push(chunk);
      }
    } else {
      // Keep the batch key shape referenced so lint-free intent stays obvious.
      void chunkKeys;
    }

    const perQuery: DownstreamQueryResult[] = [];
    for (const entry of docs) {
      const docChunks = ingestedByDoc.get(entry.doc.id) ?? [];
      for (const query of entry.doc.queries) {
        const response = await engine.recall({
          scopeId: DOWNSTREAM_SCOPE_ID,
          query: query.query,
          k: DOWNSTREAM_K,
        });
        const items = response.items;
        const top5 = items.slice(0, 5);
        const top10 = items.slice(0, 10);

        const top5Text = top5.map((item) => item.content).join("\n");
        const matchedTokens = query.expectedTokens.filter((token) =>
          containsToken(top5Text, token),
        );
        const recallAt5 =
          query.expectedTokens.length === 0 ? 1 : matchedTokens.length / query.expectedTokens.length;

        const goldIds = new Set(
          docChunks
            .filter((chunk) =>
              query.expectedTokens.some((token) => containsToken(chunk.content, token)),
            )
            .map((chunk) => chunk.evidenceId),
        );
        const relevantAt10 = new Set<number>();
        top10.forEach((item, index) => {
          const chunk = ingestedById.get(item.id);
          const relevant =
            goldIds.has(item.id) ||
            (chunk !== undefined &&
              chunk.docId === entry.doc.id &&
              query.expectedTokens.some((token) => containsToken(item.content, token)));
          if (relevant) relevantAt10.add(index);
        });
        let dcg = 0;
        for (const index of relevantAt10) {
          dcg += 1 / Math.log2(index + 2);
        }
        const idealCount = Math.min(goldIds.size, 10);
        let idcg = 0;
        for (let index = 0; index < idealCount; index += 1) {
          idcg += 1 / Math.log2(index + 2);
        }
        const ndcgAt10 = idcg === 0 ? 0 : Math.min(1, dcg / idcg);

        const top8Text = items.map((item) => item.content).join("\n");
        const completeGroundedContext =
          query.expectedTokens.length === 0 ||
          query.expectedTokens.every((token) => containsToken(top8Text, token));

        let pageCited: boolean | null = null;
        if (query.expectedPage !== undefined) {
          pageCited = top5.some((item) => {
            const tokenHit = query.expectedTokens.some((token) =>
              containsToken(item.content, token),
            );
            if (!tokenHit) return false;
            const page = resolveItemPage(item, ingestedById);
            return page === query.expectedPage;
          });
        }

        perQuery.push({
          id: query.id,
          docId: entry.doc.id,
          query: query.query,
          recallAt5,
          ndcgAt10,
          pageCited,
          completeGroundedContext,
          retrievedIds: items.map((item) => item.id),
        });
      }
    }

    const pageResults = perQuery
      .map((result) => result.pageCited)
      .filter((value): value is boolean => value !== null);
    return {
      queries: perQuery.length,
      recallAt5: mean(perQuery.map((result) => result.recallAt5)),
      ndcgAt10: mean(perQuery.map((result) => result.ndcgAt10)),
      pageCitationAccuracy:
        pageResults.length === 0
          ? 1
          : pageResults.filter((value) => value).length / pageResults.length,
      completeGroundedContext: mean(
        perQuery.map((result) => (result.completeGroundedContext ? 1 : 0)),
      ),
      perQuery,
    };
  } finally {
    engine.close();
  }
}

function resolveItemPage(
  item: RecallItem,
  ingestedById: ReadonlyMap<string, IngestedChunk>,
): number | undefined {
  if (item.locator?.page !== undefined) return item.locator.page;
  const ingested = ingestedById.get(item.id);
  if (ingested?.page !== undefined) return ingested.page;
  const locator = extractEvidenceLocator({
    content: item.content,
    ...(item.sourceUri !== undefined ? { sourceUri: item.sourceUri } : {}),
    contentHash: item.contentHash,
  });
  return locator.page;
}
