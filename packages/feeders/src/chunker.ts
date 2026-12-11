/**
 * Structural Markdown / plain-text chunker.
 *
 * Chunks follow document structure instead of fixed windows: heading hierarchy
 * and blank-line paragraphs form chunk boundaries, and fenced code blocks are
 * always kept atomic. Every chunk carries its heading breadcrumb so recall can
 * return context ("lightweight contextual retrieval") and is addressed by a
 * deterministic content hash so feeders can diff chunks across syncs.
 */

import { sha256Hex } from "@mocaos/cortex-core";

/** Default upper bound for prose chunks, in characters. */
export const DEFAULT_MAX_CHARS = 1800;

export interface ChunkOptions {
  /** Upper bound for a prose chunk. Fenced code blocks may exceed it. */
  maxChars?: number;
  /**
   * Optional lower bound for coalescing consecutive prose blocks inside the
   * same heading section. Default 0 preserves one-chunk-per-paragraph diffing;
   * bulk document ingest sets a floor (~450 chars) so tiny metadata lines,
   * horizontal rules and image captions stay attached to real prose.
   */
  minChars?: number;
  /**
   * When true, `chunkMarkdown` verifies that every substantive source line is
   * covered by a chunk in monotonic order and throws instead of silently
   * dropping lines. Default false keeps every existing caller unchanged.
   */
  verifyTiling?: boolean;
}

export interface Chunk {
  /** `ch_` + sha256(sourceUri, headingPath, content) — stable across syncs. */
  id: string;
  sourceUri: string;
  /** Heading hierarchy from the document root, e.g. ["Guide", "Install"]. */
  headingPath: string[];
  /** Rendered breadcrumb, e.g. "Guide > Install". */
  breadcrumb: string;
  /** Chunk body without the breadcrumb prefix. */
  content: string;
  /** Breadcrumb prefix + body: the text that is signed as Evidence. */
  context: string;
  /** 1-based line of the first body line. */
  startLine: number;
  /** 1-based line of the last body line. */
  endLine: number;
  contentHash: string;
}

interface Block {
  lines: string[];
  /** 1-based source line of each entry in `lines`; 0 for synthetic separators. */
  lineNumbers: number[];
  startLine: number;
  /** 1-based source line of the last real line in the block. */
  endLine: number;
  /** A block containing a fenced code block is never split. */
  atomic: boolean;
}

interface Section {
  headingPath: string[];
  blocks: Block[];
}

/**
 * One open heading level.
 *
 * Stacking `(level, title)` pairs instead of bare titles keeps the breadcrumb
 * honest when a document starts below H1 (a changelog that opens at `##`) or
 * skips a level (`#` → `###`): the stack is popped by level, never by index.
 */
interface HeadingFrame {
  level: number;
  title: string;
}

const HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

function isFence(line: string): string | undefined {
  const match = FENCE_RE.exec(line);
  return match ? (match[1] as string) : undefined;
}

function isFenceClose(line: string, marker: string): boolean {
  const fence = isFence(line);
  return fence !== undefined && fence[0] === marker[0] && fence.length >= marker.length;
}

/** Split into sections by heading, then into blank-line blocks. */
function splitSections(lines: string[]): Section[] {
  const sections: Section[] = [];
  const headingStack: HeadingFrame[] = [];
  let current: Section = { headingPath: [], blocks: [] };
  let blockLines: string[] = [];
  let blockLineNumbers: number[] = [];
  let blockStart = 1;
  let blockEnd = 0;
  let blockAtomic = false;
  let fence: string | undefined;

  const flushBlock = (): void => {
    if (blockLines.some((line) => line.trim().length > 0)) {
      current.blocks.push({
        lines: blockLines,
        lineNumbers: blockLineNumbers,
        startLine: blockStart,
        endLine: Math.max(blockStart, blockEnd),
        atomic: blockAtomic,
      });
    }
    blockLines = [];
    blockLineNumbers = [];
    blockAtomic = false;
    blockEnd = 0;
  };

  const appendLine = (line: string, lineNo: number): void => {
    if (blockLines.length === 0) blockStart = lineNo;
    blockLines.push(line);
    blockLineNumbers.push(lineNo);
    blockEnd = lineNo;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const lineNo = index + 1;

    if (fence) {
      appendLine(line, lineNo);
      if (isFenceClose(line, fence)) fence = undefined;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushBlock();
      const level = (heading[1] as string).length;
      const title = (heading[2] as string).trim();
      // Pop every open heading at this level or deeper, then push — the stack
      // is keyed by level, so `##` never lands under a stale sibling `##`.
      while (
        headingStack.length > 0 &&
        (headingStack[headingStack.length - 1] as HeadingFrame).level >= level
      ) {
        headingStack.pop();
      }
      headingStack.push({ level, title });
      if (current.blocks.length > 0) sections.push(current);
      current = { headingPath: headingStack.map((frame) => frame.title), blocks: [] };
      continue;
    }

    const marker = isFence(line);
    if (marker) {
      blockAtomic = true;
      fence = marker;
      appendLine(line, lineNo);
      continue;
    }

    if (line.trim().length === 0) {
      flushBlock();
      continue;
    }

    appendLine(line, lineNo);
  }
  flushBlock();
  if (current.blocks.length > 0) sections.push(current);
  return sections;
}

function splitLongLine(line: string, maxChars: number): string[] {
  const sentences = line.split(/(?<=[.!?])\s+/);
  const pieces: string[] = [];
  let current = "";
  const push = (): void => {
    if (current.trim().length > 0) pieces.push(current);
    current = "";
  };
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      push();
      for (let offset = 0; offset < sentence.length; offset += maxChars) {
        pieces.push(sentence.slice(offset, offset + maxChars));
      }
      continue;
    }
    if (current.length > 0 && current.length + 1 + sentence.length > maxChars) push();
    current = current.length === 0 ? sentence : `${current} ${sentence}`;
  }
  push();
  return pieces;
}

interface ProsePiece {
  text: string;
  /** 1-based source line span carried by the piece. */
  startLine: number;
  endLine: number;
}

/** Split a prose block on line boundaries, never inside a line when avoidable. */
function splitProsePieces(block: Block, maxChars: number): ProsePiece[] {
  const pieces: ProsePiece[] = [];
  let current: string[] = [];
  let currentStart = 0;
  let currentEnd = 0;
  let currentChars = 0;

  const flush = (): void => {
    if (current.length > 0) {
      pieces.push({
        text: current.join("\n"),
        startLine: currentStart > 0 ? currentStart : block.startLine,
        endLine: currentEnd > 0 ? currentEnd : block.endLine,
      });
    }
    current = [];
    currentStart = 0;
    currentEnd = 0;
    currentChars = 0;
  };

  for (let index = 0; index < block.lines.length; index += 1) {
    const line = block.lines[index] as string;
    const sourceLine = block.lineNumbers[index] ?? 0;
    if (line.length > maxChars) {
      flush();
      const longStart = sourceLine > 0 ? sourceLine : block.startLine;
      const longEnd = sourceLine > 0 ? sourceLine : block.endLine;
      for (const piece of splitLongLine(line, maxChars)) {
        // Every piece of one long source line points at the same real span;
        // the cursor must never run past the block's `endLine`.
        pieces.push({ text: piece, startLine: longStart, endLine: longEnd });
      }
      continue;
    }
    const added = current.length === 0 ? line.length : line.length + 1;
    if (currentChars + added > maxChars) flush();
    if (current.length === 0) currentStart = sourceLine > 0 ? sourceLine : block.startLine;
    if (sourceLine > 0) currentEnd = sourceLine;
    current.push(line);
    currentChars += current.length === 1 ? line.length : line.length + 1;
  }
  flush();
  return pieces.filter((piece) => piece.text.trim().length > 0);
}

function chunkId(sourceUri: string, headingPath: string[], content: string): string {
  const breadcrumbKey = headingPath.join(" > ");
  return `ch_${sha256Hex(`${sourceUri}\0${breadcrumbKey}\0${content}`)}`;
}

export interface ChunkTilingReport {
  /** True when every substantive line is covered and chunk order is monotonic. */
  ok: boolean;
  /** 1-based source lines no chunk covers (excluding blank and heading lines). */
  missingLines: number[];
  /** 0-based indexes of chunks that overlap or regress. */
  outOfOrderChunks: number[];
  /** Covered substantive lines / substantive lines, in [0, 1]. */
  coverageRatio: number;
}

/**
 * Verify that a chunk set tiles the source.
 *
 * Every non-empty, non-heading line outside fenced code must be covered by at
 * least one chunk, and chunk ranges must be monotonic (`startLine <= endLine`,
 * no overlap and no regression). Markdown heading lines are structural markers
 * carried in `breadcrumb`, not chunk bodies, so they are exempt. Inside fenced
 * code, `#` lines are body lines, not headings.
 */
export function verifyChunkTiling(source: string, chunks: readonly Chunk[]): ChunkTilingReport {
  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const covered = new Uint8Array(lines.length + 2);
  for (const chunk of chunks) {
    // An inverted span covers nothing and is reported as out-of-order below.
    if (chunk.startLine > chunk.endLine) continue;
    const start = Math.max(1, chunk.startLine);
    const end = Math.min(lines.length, chunk.endLine);
    for (let line = start; line <= end; line += 1) covered[line] = 1;
  }

  const missingLines: number[] = [];
  let substantive = 0;
  let fence: string | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (fence !== undefined) {
      if (isFenceClose(line, fence)) fence = undefined;
      substantive += 1;
      if (covered[index + 1] !== 1) missingLines.push(index + 1);
      continue;
    }
    const marker = isFence(line);
    if (marker !== undefined) {
      fence = marker;
      substantive += 1;
      if (covered[index + 1] !== 1) missingLines.push(index + 1);
      continue;
    }
    if (line.trim().length === 0) continue;
    if (HEADING_RE.test(line)) continue;
    substantive += 1;
    if (covered[index + 1] !== 1) missingLines.push(index + 1);
  }

  const outOfOrderChunks: number[] = [];
  let previousStart = 0;
  let previousEnd = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index] as Chunk;
    if (chunk.startLine > chunk.endLine) {
      outOfOrderChunks.push(index);
      continue;
    }
    // Same-line splits repeat `startLine`; only a regression or a shrinking
    // span at the same start is out of order.
    if (chunk.startLine < previousStart) {
      outOfOrderChunks.push(index);
      continue;
    }
    if (chunk.startLine === previousStart && chunk.endLine < previousEnd) {
      outOfOrderChunks.push(index);
      continue;
    }
    previousStart = chunk.startLine;
    previousEnd = chunk.endLine;
  }

  const coverageRatio = substantive === 0 ? 1 : (substantive - missingLines.length) / substantive;
  return {
    ok: missingLines.length === 0 && outOfOrderChunks.length === 0,
    missingLines,
    outOfOrderChunks,
    coverageRatio,
  };
}

function tilingErrorMessage(report: ChunkTilingReport): string {
  const missing = report.missingLines.slice(0, 10).join(", ");
  const order = report.outOfOrderChunks.slice(0, 10).join(", ");
  return (
    `chunkMarkdown tiling invariant violated (${report.coverageRatio.toFixed(3)} coverage): ` +
    `missing lines [${missing}]${report.missingLines.length > 10 ? "…" : ""}; ` +
    `out-of-order chunks [${order}]${report.outOfOrderChunks.length > 10 ? "…" : ""}`
  );
}

/** Fail closed on a tiling report that dropped lines or broke chunk order. */
export function assertChunkTiling(source: string, chunks: readonly Chunk[]): ChunkTilingReport {
  const report = verifyChunkTiling(source, chunks);
  if (!report.ok) throw new Error(tilingErrorMessage(report));
  return report;
}

/**
 * Split Markdown (or any plain text) into structural chunks.
 *
 * Markdown headings (`#`..`####`) start new sections and are never recognised
 * inside fenced code blocks. Blank lines end a paragraph block; every block is
 * one chunk unless it exceeds `maxChars`, in which case prose is split on line
 * or sentence boundaries. Fenced code blocks stay atomic.
 */
export function chunkMarkdown(
  sourceUri: string,
  text: string,
  options: ChunkOptions = {},
): Chunk[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    throw new RangeError("maxChars must be a positive finite number");
  }
  const minChars = Math.max(0, Math.min(options.minChars ?? 0, maxChars));
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const chunks: Chunk[] = [];

  for (const section of splitSections(lines)) {
    const breadcrumb = section.headingPath.join(" > ");
    const blocks: Block[] = [];
    if (minChars > 0) {
      for (const block of section.blocks) {
        const body = block.lines.join("\n").replace(/^\n+|\n+$/g, "");
        if (body.trim().length === 0) continue;
        const prev = blocks[blocks.length - 1];
        if (prev && !prev.atomic && !block.atomic) {
          const prevBody = prev.lines.join("\n").replace(/^\n+|\n+$/g, "");
          const combinedLen = prevBody.length + 2 + body.length;
          if (combinedLen <= maxChars && (prevBody.length < minChars || body.length < minChars)) {
            prev.lines = [...prev.lines, "", ...block.lines];
            prev.lineNumbers = [...prev.lineNumbers, 0, ...block.lineNumbers];
            prev.endLine = block.endLine;
            continue;
          }
        }
        blocks.push({
          lines: block.lines.slice(),
          lineNumbers: block.lineNumbers.slice(),
          startLine: block.startLine,
          endLine: block.endLine,
          atomic: block.atomic,
        });
      }
    } else {
      blocks.push(...section.blocks);
    }
    for (const block of blocks) {
      const body = block.lines.join("\n").replace(/^\n+|\n+$/g, "");
      if (body.trim().length === 0) continue;
      const pieces: ProsePiece[] =
        block.atomic || body.length <= maxChars
          ? [{ text: body, startLine: block.startLine, endLine: block.endLine }]
          : splitProsePieces(block, maxChars);
      for (const piece of pieces) {
        const content = piece.text.replace(/^\n+|\n+$/g, "");
        if (content.trim().length === 0) continue;
        const startLine = Math.min(piece.startLine, piece.endLine);
        const endLine = Math.max(piece.startLine, piece.endLine);
        chunks.push({
          id: chunkId(sourceUri, section.headingPath, content),
          sourceUri,
          headingPath: section.headingPath.slice(),
          breadcrumb,
          content,
          context: breadcrumb.length > 0 ? `${breadcrumb}\n\n${content}` : content,
          startLine,
          endLine,
          contentHash: sha256Hex(content),
        });
      }
    }
  }
  if (options.verifyTiling === true) {
    assertChunkTiling(normalized, chunks);
  }
  return chunks;
}
