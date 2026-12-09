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
  startLine: number;
  /** A block containing a fenced code block is never split. */
  atomic: boolean;
}

interface Section {
  headingPath: string[];
  blocks: Block[];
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
  let headingStack: string[] = [];
  let current: Section = { headingPath: [], blocks: [] };
  let blockLines: string[] = [];
  let blockStart = 1;
  let blockAtomic = false;
  let fence: string | undefined;

  const flushBlock = (endLine: number): void => {
    if (blockLines.some((line) => line.trim().length > 0)) {
      current.blocks.push({ lines: blockLines, startLine: blockStart, atomic: blockAtomic });
    }
    blockLines = [];
    blockAtomic = false;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const lineNo = index + 1;

    if (fence) {
      blockLines.push(line);
      if (isFenceClose(line, fence)) fence = undefined;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushBlock(lineNo - 1);
      const level = (heading[1] as string).length;
      const title = (heading[2] as string).trim();
      headingStack = [...headingStack.slice(0, level - 1), title];
      if (current.blocks.length > 0) sections.push(current);
      current = { headingPath: headingStack.slice(), blocks: [] };
      continue;
    }

    const marker = isFence(line);
    if (marker) {
      if (blockLines.length === 0) blockStart = lineNo;
      blockAtomic = true;
      fence = marker;
      blockLines.push(line);
      continue;
    }

    if (line.trim().length === 0) {
      flushBlock(lineNo - 1);
      continue;
    }

    if (blockLines.length === 0) blockStart = lineNo;
    blockLines.push(line);
  }
  flushBlock(lines.length);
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

/** Split a prose block on line boundaries, never inside a line when avoidable. */
function splitProseBlock(block: Block, maxChars: number): string[] {
  const pieces: string[] = [];
  let current: string[] = [];
  let currentChars = 0;

  const flush = (): void => {
    if (current.length > 0) pieces.push(current.join("\n"));
    current = [];
    currentChars = 0;
  };

  for (const line of block.lines) {
    if (line.length > maxChars) {
      flush();
      pieces.push(...splitLongLine(line, maxChars));
      continue;
    }
    const added = current.length === 0 ? line.length : line.length + 1;
    if (currentChars + added > maxChars) flush();
    current.push(line);
    currentChars += current.length === 1 ? line.length : line.length + 1;
  }
  flush();
  return pieces.filter((piece) => piece.trim().length > 0);
}

function chunkId(sourceUri: string, headingPath: string[], content: string): string {
  const breadcrumbKey = headingPath.join(" > ");
  return `ch_${sha256Hex(`${sourceUri}\0${breadcrumbKey}\0${content}`)}`;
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
            continue;
          }
        }
        blocks.push({ lines: block.lines.slice(), startLine: block.startLine, atomic: block.atomic });
      }
    } else {
      blocks.push(...section.blocks);
    }
    for (const block of blocks) {
      const body = block.lines.join("\n").replace(/^\n+|\n+$/g, "");
      if (body.trim().length === 0) continue;
      const pieces =
        block.atomic || body.length <= maxChars ? [body] : splitProseBlock(block, maxChars);
      let lineCursor = block.startLine;
      for (const piece of pieces) {
        const content = piece.replace(/^\n+|\n+$/g, "");
        if (content.trim().length === 0) continue;
        const lineCount = content.split("\n").length;
        const startLine = lineCursor;
        const endLine = lineCursor + lineCount - 1;
        lineCursor = endLine + 1;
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
  return chunks;
}
