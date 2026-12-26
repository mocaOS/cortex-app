/**
 * Cortex code graph v2 — deterministic, movement-stable, multi-language
 * code-graph extraction (TypeScript/JavaScript, Python, Go, Rust).
 *
 * Symbol ids are derived from
 * `(normalizedRelPath, enclosingNamespaceOrClass, symbolKind, symbolName, overloadOrdinal)`
 * and never from line numbers or line hashes, so blank lines, comments and
 * reordered declarations preserve byte-identical ids. Comments and string
 * literals are masked before scanning. `CALLS` edges are `resolved` only when
 * uniquely bound in local scope, class/receiver scope, or an explicit import;
 * shadowed, dynamic and multi-target calls are `ambiguous_candidate`.
 * Every symbol, import and edge carries a verbatim quote and a 1-based
 * `(startLine, endLine, startCol, endCol)` locator (`endCol` exclusive).
 */

import { createHash } from "node:crypto";

import {
  detectCodeLanguage,
  type CodeLanguage,
  type CodeSymbolKind,
} from "./code-graph.ts";

export const CODE_GRAPH_V2_SCHEMA = "cortex/code-graph-v2@1" as const;

export type CodeEdgePredicate = "DEFINES" | "IMPORTS" | "CALLS";
export type CodeResolutionStatus = "resolved" | "ambiguous_candidate";

export interface SourceLocator {
  /** 1-based line. */
  startLine: number;
  /** 1-based inclusive end line. */
  endLine: number;
  /** 1-based inclusive start column. */
  startCol: number;
  /** 1-based exclusive end column on `endLine`. */
  endCol: number;
}

export interface StableCodeSymbol {
  id: string;
  name: string;
  qualifiedName: string;
  kind: CodeSymbolKind;
  exported: boolean;
  language: CodeLanguage;
  filePath: string;
  normalizedRelPath: string;
  enclosingNamespaceOrClass: string;
  overloadOrdinal: number;
  startLine: number;
  endLine: number;
  startCol: number;
  endCol: number;
  locator: SourceLocator;
  signature: string;
  quote: string;
}

export interface StableImportBinding {
  /** Exported/original name; `*` for namespace/module/glob imports. */
  importedName: string;
  /** Local binding name introduced into this file. */
  localName: string;
  isNamespace?: boolean;
  isDefault?: boolean;
  isGlob?: boolean;
  /** Rust `use` full path, when different from `moduleKey::importedName`. */
  fullPath?: string;
}

export interface StableCodeImport {
  /** Module specifier as written (module prefix for Rust groups). */
  specifier: string;
  /** Canonical module key used in edge targets. */
  moduleKey: string;
  /** Resolved local file path for relative imports (when resolvable). */
  resolvedPath?: string;
  importKind: "local" | "external";
  isRelative: boolean;
  language: CodeLanguage;
  /** Local binding names (compatibility with the v1 import shape). */
  symbols: string[];
  bindings: StableImportBinding[];
  line: number;
  startLine: number;
  endLine: number;
  startCol: number;
  endCol: number;
  locator: SourceLocator;
  quote: string;
}

export interface StableCodeEdge {
  predicate: CodeEdgePredicate;
  fromSymbol: string;
  toSymbol: string;
  status: CodeResolutionStatus;
  resolutionReason: string;
  candidateIds?: string[];
  filePath: string;
  line: number;
  startLine: number;
  endLine: number;
  startCol: number;
  endCol: number;
  locator: SourceLocator;
  quote: string;
  /** Present on IMPORTS and imported CALLS edges. */
  specifier?: string;
  moduleKey?: string;
  importKind?: "local" | "external";
  importedName?: string;
  localName?: string;
}

export interface StableCodeGraphExtraction {
  schema: typeof CODE_GRAPH_V2_SCHEMA;
  filePath: string;
  normalizedRelPath: string;
  language: CodeLanguage;
  symbols: StableCodeSymbol[];
  imports: StableCodeImport[];
  edges: StableCodeEdge[];
  warnings: string[];
}

export interface StableSymbolIdInput {
  normalizedRelPath: string;
  enclosingNamespaceOrClass?: string | null;
  symbolKind: CodeSymbolKind | string;
  symbolName: string;
  overloadOrdinal?: number;
}

export function normalizeRelativePath(value: string): string {
  const cleaned = value.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  const absolute = cleaned.startsWith("/");
  const out: string[] = [];
  for (const part of cleaned.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
    } else out.push(part);
  }
  return `${absolute ? "/" : ""}${out.join("/")}`;
}

function normalizeOwner(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/^[.:]+|[.:]+$/g, "").replace(/[.]+/g, ".");
}

export function computeStableSymbolId(input: StableSymbolIdInput): string;
export function computeStableSymbolId(
  normalizedRelPath: string,
  enclosingNamespaceOrClass: string | null | undefined,
  symbolKind: string,
  symbolName: string,
  overloadOrdinal?: number,
): string;
export function computeStableSymbolId(
  inputOrPath: StableSymbolIdInput | string,
  enclosingArg?: string | null,
  kindArg?: string,
  nameArg?: string,
  ordinalArg?: number,
): string {
  const input: StableSymbolIdInput =
    typeof inputOrPath === "string"
      ? {
          normalizedRelPath: inputOrPath,
          enclosingNamespaceOrClass: enclosingArg,
          symbolKind: kindArg ?? "",
          symbolName: nameArg ?? "",
          overloadOrdinal: ordinalArg,
        }
      : inputOrPath;
  const tuple = [
    normalizeRelativePath(input.normalizedRelPath),
    normalizeOwner(input.enclosingNamespaceOrClass),
    String(input.symbolKind).trim().toLowerCase(),
    input.symbolName.trim(),
    Number.isFinite(input.overloadOrdinal) ? Math.max(0, Math.trunc(input.overloadOrdinal as number)) : 0,
  ];
  return createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}

export function formatCodeLocator(filePath: string, locator: SourceLocator): string {
  return `${filePath}:${locator.startLine}-${locator.endLine}`;
}

export function sliceLocator(source: string, locator: SourceLocator): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  if (locator.startLine === locator.endLine) {
    return (lines[locator.startLine - 1] ?? "").slice(locator.startCol - 1, locator.endCol - 1);
  }
  const parts: string[] = [];
  for (let line = locator.startLine; line <= locator.endLine; line += 1) {
    const text = lines[line - 1] ?? "";
    if (line === locator.startLine) parts.push(text.slice(locator.startCol - 1));
    else if (line === locator.endLine) parts.push(text.slice(0, locator.endCol - 1));
    else parts.push(text);
  }
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Source index, spans and masking
// ---------------------------------------------------------------------------

class SourceIndex {
  readonly source: string;
  readonly lineStarts: number[];
  readonly lines: string[];
  readonly masked: string;
  readonly maskedLines: string[];
  readonly starts: number[];
  readonly depths: number[];

  constructor(source: string, language: CodeLanguage) {
    this.source = source.replace(/\r\n?/g, "\n");
    this.lines = this.source.split("\n");
    this.starts = [0];
    for (let index = 0; index < this.source.length; index += 1) {
      if (this.source[index] === "\n") this.starts.push(index + 1);
    }
    this.lineStarts = this.starts;
    this.masked = maskSource(this.source, language);
    this.maskedLines = this.masked.split("\n");
    this.depths = braceDepthByLine(this.masked);
  }

  positionAt(offset: number): { line: number; column: number } {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((this.starts[middle] as number) <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: offset - (this.starts[low] as number) + 1 };
  }

  lineAtOffset(offset: number): number {
    return this.positionAt(offset).line;
  }

  lineStart(line: number): number {
    return this.starts[line - 1] ?? 0;
  }

  lineEndExclusive(line: number): number {
    return this.starts[line] ?? this.source.length;
  }
}

interface SourceSpan {
  startOffset: number;
  endOffset: number;
  locator: SourceLocator;
  quote: string;
}

function trimBounds(source: string, start: number, end: number): [number, number] {
  let left = Math.max(0, Math.min(start, source.length));
  let right = Math.max(left, Math.min(end, source.length));
  while (left < right && /\s/.test(source[left] as string)) left += 1;
  while (right > left && /\s/.test(source[right - 1] as string)) right -= 1;
  return [left, right];
}

function makeSpan(index: SourceIndex, start: number, end: number): SourceSpan {
  const [left, right] = trimBounds(index.source, start, end);
  const startPos = index.positionAt(left);
  const endPos = index.positionAt(right);
  return {
    startOffset: left,
    endOffset: right,
    locator: {
      startLine: startPos.line,
      endLine: endPos.line,
      startCol: startPos.column,
      endCol: endPos.column,
    },
    quote: index.source.slice(left, right),
  };
}

function blankRange(chars: string[], start: number, end: number): void {
  const limit = Math.min(end, chars.length);
  for (let index = start; index < limit; index += 1) {
    if (chars[index] !== "\n") chars[index] = " ";
  }
}

const REGEX_PREFIX_CHARS = new Set([
  "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "<", ">", "+", "-", "*", "%", "^", "~",
]);
const REGEX_PREFIX_WORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do",
  "else", "yield", "await",
]);

function maskJs(source: string): string {
  const chars = source.split("");
  const length = source.length;
  let index = 0;
  let lastSignificant = "";
  let lastWord = "";
  let wordBuffer = "";
  while (index < length) {
    const char = source[index] as string;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const start = index;
      while (index < length && source[index] !== "\n") index += 1;
      blankRange(chars, start, index);
      continue;
    }
    if (char === "/" && next === "*") {
      const start = index;
      index += 2;
      while (index < length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
      index = Math.min(length, index + 2);
      blankRange(chars, start, index);
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const start = index;
      index += 1;
      while (index < length) {
        const inner = source[index] as string;
        if (inner === "\\") {
          index += 2;
          continue;
        }
        if (inner === char) {
          index += 1;
          break;
        }
        if (inner === "\n" && char !== "`") break;
        index += 1;
      }
      blankRange(chars, start, index);
      lastSignificant = char;
      lastWord = "";
      wordBuffer = "";
      continue;
    }
    if (
      char === "/" &&
      (lastSignificant === "" || REGEX_PREFIX_CHARS.has(lastSignificant) || REGEX_PREFIX_WORDS.has(lastWord))
    ) {
      const start = index;
      let cursor = index + 1;
      let inClass = false;
      let closed = false;
      while (cursor < length) {
        const inner = source[cursor] as string;
        if (inner === "\\") {
          cursor += 2;
          continue;
        }
        if (inner === "\n") break;
        if (inner === "[") inClass = true;
        else if (inner === "]") inClass = false;
        else if (inner === "/" && !inClass) {
          closed = true;
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      if (closed) {
        blankRange(chars, start, cursor);
        index = cursor;
        lastSignificant = "/";
        lastWord = "";
        wordBuffer = "";
        continue;
      }
    }
    if (/[A-Za-z0-9_$]/.test(char)) {
      wordBuffer += char;
      index += 1;
      continue;
    }
    if (char.trim().length > 0) {
      lastSignificant = char;
      lastWord = wordBuffer;
      wordBuffer = "";
    } else if (wordBuffer.length > 0) {
      lastWord = wordBuffer;
      wordBuffer = "";
    }
    index += 1;
  }
  return chars.join("");
}

function maskGo(source: string): string {
  const chars = source.split("");
  const length = source.length;
  let index = 0;
  while (index < length) {
    const char = source[index] as string;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const start = index;
      while (index < length && source[index] !== "\n") index += 1;
      blankRange(chars, start, index);
      continue;
    }
    if (char === "/" && next === "*") {
      const start = index;
      index += 2;
      while (index < length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
      index = Math.min(length, index + 2);
      blankRange(chars, start, index);
      continue;
    }
    if (char === "`" || char === '"' || char === "'") {
      const start = index;
      index += 1;
      while (index < length) {
        const inner = source[index] as string;
        if (inner === "\\" && char !== "`") {
          index += 2;
          continue;
        }
        if (inner === char) {
          index += 1;
          break;
        }
        if (inner === "\n" && char !== "`") break;
        index += 1;
      }
      blankRange(chars, start, index);
      continue;
    }
    index += 1;
  }
  return chars.join("");
}

function maskRust(source: string): string {
  const chars = source.split("");
  const length = source.length;
  let index = 0;
  while (index < length) {
    const char = source[index] as string;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const start = index;
      while (index < length && source[index] !== "\n") index += 1;
      blankRange(chars, start, index);
      continue;
    }
    if (char === "/" && next === "*") {
      const start = index;
      let depth = 1;
      index += 2;
      while (index < length && depth > 0) {
        if (source[index] === "/" && source[index + 1] === "*") {
          depth += 1;
          index += 2;
          continue;
        }
        if (source[index] === "*" && source[index + 1] === "/") {
          depth -= 1;
          index += 2;
          continue;
        }
        index += 1;
      }
      blankRange(chars, start, index);
      continue;
    }
    if ((char === "r" || char === "b") && (index === 0 || !/[A-Za-z0-9_]/.test(source[index - 1] as string))) {
      const rawMatch = /^(?:b?r|r)(#*)"/.exec(source.slice(index));
      if (rawMatch) {
        const hashes = (rawMatch[1] as string).length;
        const terminator = `"${"#".repeat(hashes)}`;
        const start = index;
        index += (rawMatch[0] as string).length;
        while (index < length && !source.startsWith(terminator, index)) index += 1;
        index = Math.min(length, index + terminator.length);
        blankRange(chars, start, index);
        continue;
      }
    }
    if (char === '"') {
      const start = index;
      index += 1;
      while (index < length) {
        const inner = source[index] as string;
        if (inner === "\\") {
          index += 2;
          continue;
        }
        if (inner === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      blankRange(chars, start, index);
      continue;
    }
    if (char === "'") {
      if (source[index + 1] === "\\") {
        const start = index;
        index += 2;
        while (index < length && source[index] !== "'" && source[index] !== "\n") index += 1;
        if (source[index] === "'") index += 1;
        blankRange(chars, start, index);
        continue;
      }
      if (source[index + 2] === "'" && source[index + 1] !== "\n") {
        const start = index;
        index += 3;
        blankRange(chars, start, index);
        continue;
      }
      index += 1;
      continue;
    }
    index += 1;
  }
  return chars.join("");
}

function maskPython(source: string): string {
  const chars = source.split("");
  const length = source.length;
  let index = 0;
  while (index < length) {
    const char = source[index] as string;
    if (char === "#") {
      const start = index;
      while (index < length && source[index] !== "\n") index += 1;
      blankRange(chars, start, index);
      continue;
    }
    if (char === "'" || char === '"') {
      const triple = source.startsWith(char.repeat(3), index);
      const start = index;
      const marker = triple ? char.repeat(3) : char;
      index += marker.length;
      while (index < length) {
        if (source[index] === "\\") {
          index += 2;
          continue;
        }
        if (source.startsWith(marker, index)) {
          index += marker.length;
          break;
        }
        if (!triple && source[index] === "\n") break;
        index += 1;
      }
      blankRange(chars, start, index);
      continue;
    }
    index += 1;
  }
  return chars.join("");
}

function maskSource(source: string, language: CodeLanguage): string {
  switch (language) {
    case "typescript":
    case "javascript":
      return maskJs(source);
    case "go":
      return maskGo(source);
    case "rust":
      return maskRust(source);
    case "python":
      return maskPython(source);
    default:
      return source;
  }
}

// ---------------------------------------------------------------------------
// Structural helpers
// ---------------------------------------------------------------------------

function findMatchingBrace(masked: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findMatchingParen(masked: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function braceDepthByLine(masked: string): number[] {
  const depths: number[] = [];
  let depth = 0;
  for (const line of masked.split("\n")) {
    depths.push(depth);
    for (const char of line) {
      if (char === "{") depth += 1;
      else if (char === "}") depth = Math.max(0, depth - 1);
    }
  }
  return depths;
}

function parenBalance(line: string): number {
  let depth = 0;
  for (const char of line) {
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
  }
  return depth;
}

const HEADER_DECLARATION_RE =
  /^(?:export|import|const|let|var|function|class|interface|type|enum|declare|async|pub|fn|func|struct|impl|trait|use|mod|package|def|from|static|return)\b/;

function nextSignificant(masked: string, from: number, to: number, count = 2): string {
  let result = "";
  for (let index = from; index < to && result.length < count; index += 1) {
    const char = masked[index] as string;
    if (char === " " || char === "\t" || char === "\n" || char === "\r") continue;
    result += char;
  }
  return result;
}

function lineStartsDeclaration(masked: string, newlineIndex: number): boolean {
  let cursor = newlineIndex + 1;
  while (cursor < masked.length && (masked[cursor] === " " || masked[cursor] === "\t")) cursor += 1;
  const word = /^[A-Za-z_]\w*/.exec(masked.slice(cursor, cursor + 32));
  return word !== null && HEADER_DECLARATION_RE.test(word[0] as string);
}

function skipBalanced(
  masked: string,
  openIndex: number,
  endLimit: number,
  open: string,
  close: string,
  ignoreArrowGreater = false,
): number {
  let depth = 0;
  for (let index = openIndex; index < endLimit; index += 1) {
    const char = masked[index] as string;
    if (char === open) depth += 1;
    else if (char === close) {
      if (ignoreArrowGreater && masked[index - 1] === "=") continue;
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return endLimit;
}

interface BodySearchOptions {
  allowLookahead?: boolean;
  maxLookahead?: number;
  mode?: "function" | "container";
}

function findBodyOpen(
  masked: string,
  starts: readonly number[],
  lineIndex: number,
  options: BodySearchOptions = {},
): number | undefined {
  const lineStart = starts[lineIndex] ?? 0;
  const allowLookahead = options.allowLookahead ?? true;
  const maxLookahead = options.maxLookahead ?? 24;
  const endLimit = allowLookahead
    ? (starts[lineIndex + maxLookahead] ?? masked.length)
    : (starts[lineIndex + 1] ?? masked.length);
  const mode = options.mode ?? "function";
  let angleDepth = 0;
  let bracketDepth = 0;
  for (let index = lineStart; index < endLimit; index += 1) {
    const char = masked[index] as string;
    if (char === "\n") {
      if (angleDepth === 0 && bracketDepth === 0 && lineStartsDeclaration(masked, index)) return undefined;
      continue;
    }
    if (char === "(") {
      index = skipBalanced(masked, index, endLimit, "(", ")") - 1;
      continue;
    }
    if (char === "[") {
      bracketDepth += 1;
      continue;
    }
    if (char === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (char === "<") {
      angleDepth += 1;
      continue;
    }
    if (char === ">" && angleDepth > 0 && masked[index - 1] !== "=") {
      angleDepth -= 1;
      continue;
    }
    if (angleDepth > 0 || bracketDepth > 0) continue;
    if (char === ";") return undefined;
    if (char === "{") {
      if (mode === "container") return index;
      const close = findMatchingBrace(masked, index);
      if (close === -1) return index;
      const peek = nextSignificant(masked, close + 1, Math.min(masked.length, close + 120));
      const firstPeek = peek[0] ?? "";
      const typeContinuation =
        firstPeek === "{" || firstPeek === "|" || firstPeek === "&" || firstPeek === "[" ||
        firstPeek === ">" || firstPeek === "?" || peek.startsWith("=>");
      if (typeContinuation) {
        index = close;
        continue;
      }
      return index;
    }
  }
  return undefined;
}

function truncateSignature(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > 240 ? `${trimmed.slice(0, 239)}…` : trimmed;
}

// ---------------------------------------------------------------------------
// Symbol extraction
// ---------------------------------------------------------------------------

interface ContainerRange {
  name: string;
  qualifiedName: string;
  kind: "class" | "interface" | "struct" | "trait" | "enum" | "namespace";
  startOffset: number;
  endOffset: number;
  bodyOpenOffset: number;
  bodyCloseOffset: number;
  bodyDepth: number;
  startLine: number;
  endLine: number;
}

interface RawSymbolDraft {
  name: string;
  kind: CodeSymbolKind;
  exported: boolean;
  ownerOverride?: string;
  declarationNameOffset: number;
  startOffset: number;
  endOffset: number;
  signature: string;
}

interface ExtractionDraft {
  drafts: RawSymbolDraft[];
  containers: ContainerRange[];
}

function qualifyContainers(containers: ContainerRange[]): void {
  const ordered = [...containers].sort(
    (left, right) => left.bodyOpenOffset - right.bodyOpenOffset || left.startOffset - right.startOffset,
  );
  for (const container of ordered) {
    const parent = containers
      .filter(
        (candidate) =>
          candidate !== container &&
          candidate.bodyOpenOffset < container.startOffset &&
          candidate.bodyCloseOffset >= container.startOffset,
      )
      .sort((left, right) => left.bodyCloseOffset - left.bodyOpenOffset - (right.bodyCloseOffset - right.bodyOpenOffset))[0];
    container.qualifiedName = parent ? `${parent.qualifiedName}.${container.name}` : container.name;
  }
}

function innermostContainerAt(
  containers: readonly ContainerRange[],
  offset: number,
): ContainerRange | undefined {
  return containers
    .filter((c) => c.bodyOpenOffset < offset && c.bodyCloseOffset >= offset)
    .sort((left, right) => left.bodyCloseOffset - left.bodyOpenOffset - (right.bodyCloseOffset - right.bodyOpenOffset))[0];
}

function memberContainerAt(
  containers: readonly ContainerRange[],
  offset: number,
  depth: number,
  kinds?: readonly ContainerRange["kind"][],
): ContainerRange | undefined {
  return containers
    .filter(
      (c) =>
        offset > c.bodyOpenOffset &&
        offset <= c.bodyCloseOffset &&
        depth === c.bodyDepth &&
        (kinds === undefined || kinds.includes(c.kind)),
    )
    .sort((left, right) => left.bodyCloseOffset - left.bodyOpenOffset - (right.bodyCloseOffset - right.bodyOpenOffset))[0];
}

function makeContainer(
  index: SourceIndex,
  name: string,
  kind: ContainerRange["kind"],
  startLineIndex: number,
  startOffset: number,
  open: number | undefined,
): ContainerRange | undefined {
  if (open === undefined) return undefined;
  const close = findMatchingBrace(index.masked, open);
  if (close === -1) return undefined;
  const endLine = index.lineAtOffset(close);
  return {
    name,
    qualifiedName: name,
    kind,
    startOffset,
    endOffset: close + 1,
    bodyOpenOffset: open,
    bodyCloseOffset: close,
    bodyDepth: (index.depths[startLineIndex] ?? 0) + 1,
    startLine: startLineIndex + 1,
    endLine,
  };
}

function lineEndOffset(index: SourceIndex, lineIndex: number): number {
  return index.lineEndExclusive(lineIndex + 1);
}

const JS_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "typeof", "new", "delete", "void", "do", "else",
  "case", "throw", "in", "of", "with", "yield", "await", "super", "this", "import", "export",
  "function", "class", "interface", "type", "enum", "const", "let", "var", "async", "get", "set",
  "static", "public", "private", "protected", "readonly", "abstract", "override", "declare", "default",
]);
const JS_METHOD_MODIFIERS =
  "(?:(?:public|private|protected|static|readonly|async|abstract|override|declare|get|set)\\s+)*";

function extractJsSymbols(index: SourceIndex): ExtractionDraft {
  const drafts: RawSymbolDraft[] = [];
  const containers: ContainerRange[] = [];
  const lines = index.lines;
  const maskedLines = index.maskedLines;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const maskedLine = maskedLines[lineIndex] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = lineIndex + 1;
    const lineStart = index.lineStart(lineNo);
    const startOffset = lineStart + (maskedLine.length - maskedLine.trimStart().length);
    const exported = /^\s*export\b/.test(maskedLine);
    const signature = truncateSignature(lines[lineIndex] ?? "");
    let kind: CodeSymbolKind | undefined;
    let name: string | undefined;
    let containerKind: ContainerRange["kind"] | undefined;
    let match: RegExpExecArray | null;

    if ((match = /^\s*(?:export\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      name = match[1] as string;
      containerKind = "namespace";
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "container" });
      const container = makeContainer(index, name, "namespace", lineIndex, startOffset, open);
      if (container) containers.push(container);
      continue;
    }
    if ((match = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "class";
      name = match[1];
      containerKind = "class";
    } else if ((match = /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "interface";
      name = match[1];
      containerKind = "interface";
    } else if ((match = /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/.exec(maskedLine))) {
      kind = "type";
      name = match[1];
    } else if ((match = /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "enum";
      name = match[1];
      containerKind = "enum";
    } else if ((match = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "function";
      name = match[1];
    } else if ((match = /^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "const";
      name = match[1];
      if ((index.depths[lineIndex] ?? 0) !== 0) continue;
    }
    if (kind === undefined || name === undefined) continue;
    const mode =
      kind === "class" || kind === "interface" || kind === "enum" || kind === "type" ? "container" : "function";
    const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode });
    const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
    const endOffset = close === -1 ? lineEndOffset(index, lineIndex) : close + 1;
    const declarationNameOffset = lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name));
    drafts.push({
      name,
      kind,
      exported,
      declarationNameOffset,
      startOffset,
      endOffset,
      signature,
    });
    if (containerKind !== undefined && open !== undefined) {
      const container = makeContainer(index, name, containerKind, lineIndex, startOffset, open);
      if (container) containers.push(container);
    }
  }

  qualifyContainers(containers);
  const methodRe = new RegExp(
    `^\\s*${JS_METHOD_MODIFIERS}\\*?\\s*([A-Za-z_$][\\w$]*)\\s*(?:<[^>{}]*>)?\\s*\\(`,
  );
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const maskedLine = maskedLines[lineIndex] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = lineIndex + 1;
    const lineStart = index.lineStart(lineNo);
    const depth = index.depths[lineIndex] ?? 0;
    const container = memberContainerAt(containers, lineStart, depth, ["class", "interface", "enum"]);
    if (container === undefined) continue;
    const match = methodRe.exec(maskedLine);
    if (!match) continue;
    const name = match[1] as string;
    if (JS_KEYWORDS.has(name)) continue;
    const startOffset = lineStart + (maskedLine.length - maskedLine.trimStart().length);
    const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "function" });
    const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
    const endOffset = close === -1 ? lineEndOffset(index, lineIndex) : close + 1;
    drafts.push({
      name,
      kind: "method",
      exported: false,
      ownerOverride: container.qualifiedName,
      declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
      startOffset,
      endOffset,
      signature: truncateSignature(lines[lineIndex] ?? ""),
    });
  }
  return { drafts, containers };
}

function indentWidth(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === " ") width += 1;
    else if (char === "\t") width += 4;
    else break;
  }
  return width;
}

function pythonHeaderEndIndex(maskedLines: readonly string[], startIndex: number): number {
  let depth = 0;
  for (let lineIndex = startIndex; lineIndex < maskedLines.length; lineIndex += 1) {
    const line = maskedLines[lineIndex] ?? "";
    for (const char of line) {
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
      else if (char === ":" && depth === 0) return lineIndex;
    }
    if (depth === 0 && lineIndex > startIndex) return lineIndex;
  }
  return startIndex;
}

interface PythonDecl {
  name: string;
  kind: "class" | "function";
  line: number;
  lineIndex: number;
  indent: number;
  endLine: number;
  endLineIndex: number;
  startOffset: number;
  endOffset: number;
  signature: string;
  exported: boolean;
  declarationNameOffset: number;
  ownerQualified: string;
  qualifiedName: string;
}

function extractPythonSymbols(index: SourceIndex): ExtractionDraft {
  const lines = index.lines;
  const maskedLines = index.maskedLines;
  const declarations: PythonDecl[] = [];
  const constDrafts: RawSymbolDraft[] = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const maskedLine = maskedLines[lineIndex] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = lineIndex + 1;
    const indent = indentWidth(maskedLine);
    const lineStart = index.lineStart(lineNo);
    const startOffset = lineStart + (maskedLine.length - maskedLine.trimStart().length);
    const signature = truncateSignature(lines[lineIndex] ?? "");
    let match: RegExpExecArray | null;

    if ((match = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(maskedLine))) {
      const name = match[1] as string;
      const headerEnd = pythonHeaderEndIndex(maskedLines, lineIndex);
      let endLineIndex = headerEnd;
      for (let probe = headerEnd + 1; probe < lines.length; probe += 1) {
        const candidate = maskedLines[probe] ?? "";
        if (candidate.trim().length === 0) continue;
        if (indentWidth(candidate) > indent) endLineIndex = probe;
        else break;
      }
      const endOffset = index.lineEndExclusive(endLineIndex + 1);
      declarations.push({
        name,
        kind: "function",
        line: lineNo,
        lineIndex,
        indent,
        endLine: endLineIndex + 1,
        endLineIndex,
        startOffset,
        endOffset,
        signature,
        exported: !name.startsWith("_"),
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        ownerQualified: "",
        qualifiedName: name,
      });
      continue;
    }
    if ((match = /^\s*class\s+([A-Za-z_]\w*)\s*[(:]/.exec(maskedLine))) {
      const name = match[1] as string;
      const headerEnd = pythonHeaderEndIndex(maskedLines, lineIndex);
      let endLineIndex = headerEnd;
      for (let probe = headerEnd + 1; probe < lines.length; probe += 1) {
        const candidate = maskedLines[probe] ?? "";
        if (candidate.trim().length === 0) continue;
        if (indentWidth(candidate) > indent) endLineIndex = probe;
        else break;
      }
      declarations.push({
        name,
        kind: "class",
        line: lineNo,
        lineIndex,
        indent,
        endLine: endLineIndex + 1,
        endLineIndex,
        startOffset,
        endOffset: index.lineEndExclusive(endLineIndex + 1),
        signature,
        exported: !name.startsWith("_"),
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        ownerQualified: "",
        qualifiedName: name,
      });
      continue;
    }
    if (indent === 0) {
      const assignment = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=/.exec(maskedLine);
      if (assignment) {
        const name = assignment[1] as string;
        if (["if", "while", "with", "return", "for", "def", "class"].includes(name)) continue;
        constDrafts.push({
          name,
          kind: "const",
          exported: !name.startsWith("_"),
          declarationNameOffset: lineStart + Math.max(0, (assignment[0] as string).lastIndexOf(name)),
          startOffset,
          endOffset: lineEndOffset(index, lineIndex),
          signature,
        });
      }
    }
  }

  const classQualified = new Map<PythonDecl, string>();
  const enclosingClassOf = (decl: PythonDecl): PythonDecl | undefined => {
    let owner: PythonDecl | undefined;
    for (const candidate of declarations) {
      if (candidate === decl || candidate.kind !== "class") continue;
      if (candidate.line >= decl.line || candidate.endLine < decl.line) continue;
      if (candidate.indent >= decl.indent) continue;
      if (owner === undefined || candidate.indent > owner.indent) owner = candidate;
    }
    return owner;
  };
  for (const declaration of declarations.filter((d) => d.kind === "class").sort((a, b) => a.line - b.line)) {
    const parent = enclosingClassOf(declaration);
    const parentName = parent === undefined ? "" : (classQualified.get(parent) ?? parent.name);
    classQualified.set(declaration, parentName ? `${parentName}.${declaration.name}` : declaration.name);
  }

  const drafts: RawSymbolDraft[] = [];
  for (const declaration of declarations) {
    let ownerQualified = "";
    if (declaration.kind === "class") {
      ownerQualified = enclosingClassOf(declaration) === undefined ? "" : (classQualified.get(enclosingClassOf(declaration)!) ?? "");
    } else {
      let parent: PythonDecl | undefined;
      for (const candidate of declarations) {
        if (candidate === declaration) continue;
        if (candidate.line >= declaration.line || candidate.endLine < declaration.line) continue;
        if (candidate.indent >= declaration.indent) continue;
        if (parent === undefined || candidate.indent > parent.indent) parent = candidate;
      }
      if (parent?.kind === "class") ownerQualified = classQualified.get(parent) ?? parent.name;
    }
    const isMethod = declaration.kind === "function" && ownerQualified.length > 0;
    drafts.push({
      name: declaration.name,
      kind: isMethod ? "method" : declaration.kind,
      exported: isMethod ? false : declaration.exported,
      ...(ownerQualified.length > 0 ? { ownerOverride: ownerQualified } : {}),
      declarationNameOffset: declaration.declarationNameOffset,
      startOffset: declaration.startOffset,
      endOffset: declaration.endOffset,
      signature: declaration.signature,
    });
  }
  return { drafts: [...drafts, ...constDrafts], containers: [] };
}

function goExported(name: string): boolean {
  const first = name[0] ?? "";
  return first !== first.toLowerCase() && first === first.toUpperCase();
}

function extractGoSymbols(index: SourceIndex): ExtractionDraft {
  const drafts: RawSymbolDraft[] = [];
  const lines = index.lines;
  const maskedLines = index.maskedLines;
  let constBlock = false;
  let varBlock = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const maskedLine = maskedLines[lineIndex] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = lineIndex + 1;
    const lineStart = index.lineStart(lineNo);
    const startOffset = lineStart + (maskedLine.length - maskedLine.trimStart().length);
    const signature = truncateSignature(lines[lineIndex] ?? "");
    let match: RegExpExecArray | null;

    if (/^\s*const\s*\(\s*$/.test(maskedLine)) {
      constBlock = true;
      continue;
    }
    if (/^\s*var\s*\(\s*$/.test(maskedLine)) {
      varBlock = true;
      continue;
    }
    if ((constBlock || varBlock) && /^\s*\)\s*$/.test(maskedLine)) {
      constBlock = false;
      varBlock = false;
      continue;
    }
    if (constBlock || varBlock) {
      const blockEntry = /^\s*([A-Za-z_]\w*)\s*(?:[\w*[\].]+\s*)?=/.exec(maskedLine);
      if (blockEntry) {
        const name = blockEntry[1] as string;
        drafts.push({
          name,
          kind: "const",
          exported: goExported(name),
          declarationNameOffset: lineStart + Math.max(0, (blockEntry[0] as string).lastIndexOf(name)),
          startOffset,
          endOffset: lineEndOffset(index, lineIndex),
          signature,
        });
      }
      continue;
    }
    if ((match = /^\s*func\s*\(([^)]*)\)\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(maskedLine))) {
      const receiver =
        (match[1] as string).trim().split(/\s+/).pop()?.replace(/^\*/, "").replace(/\[.*$/, "") ?? "";
      const name = match[2] as string;
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "function" });
      const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
      drafts.push({
        name,
        kind: "method",
        exported: goExported(name),
        ...(receiver.length > 0 ? { ownerOverride: receiver } : {}),
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: close === -1 ? lineEndOffset(index, lineIndex) : close + 1,
        signature,
      });
      continue;
    }
    if ((match = /^\s*func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "function" });
      const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
      drafts.push({
        name,
        kind: "function",
        exported: goExported(name),
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: close === -1 ? lineEndOffset(index, lineIndex) : close + 1,
        signature,
      });
      continue;
    }
    if ((match = /^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+struct\b/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
      drafts.push({
        name,
        kind: "struct",
        exported: goExported(name),
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: close === -1 ? lineEndOffset(index, lineIndex) : close + 1,
        signature,
      });
      continue;
    }
    if ((match = /^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+interface\b/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
      drafts.push({
        name,
        kind: "interface",
        exported: goExported(name),
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: close === -1 ? lineEndOffset(index, lineIndex) : close + 1,
        signature,
      });
      continue;
    }
    if ((match = /^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*=/.exec(maskedLine))) {
      const name = match[1] as string;
      drafts.push({
        name,
        kind: "type",
        exported: goExported(name),
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: lineEndOffset(index, lineIndex),
        signature,
      });
      continue;
    }
    if ((match = /^\s*const\s+([A-Za-z_]\w*)/.exec(maskedLine))) {
      const name = match[1] as string;
      drafts.push({
        name,
        kind: "const",
        exported: goExported(name),
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: lineEndOffset(index, lineIndex),
        signature,
      });
    }
  }
  return { drafts, containers: [] };
}

function rustExported(maskedLine: string): boolean {
  return /^\s*pub\b/.test(maskedLine);
}

function extractRustSymbols(index: SourceIndex): ExtractionDraft {
  const drafts: RawSymbolDraft[] = [];
  const containers: ContainerRange[] = [];
  const lines = index.lines;
  const maskedLines = index.maskedLines;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const maskedLine = maskedLines[lineIndex] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = lineIndex + 1;
    const lineStart = index.lineStart(lineNo);
    const startOffset = lineStart + (maskedLine.length - maskedLine.trimStart().length);
    const signature = truncateSignature(lines[lineIndex] ?? "");
    const exported = rustExported(maskedLine);
    let match: RegExpExecArray | null;

    const modMatch = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*\{/.exec(maskedLine);
    if (modMatch) {
      const name = modMatch[1] as string;
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "container" });
      const container = makeContainer(index, name, "namespace", lineIndex, startOffset, open);
      if (container) containers.push(container);
      continue;
    }
    const implHeader = maskedLine.replace(/<[^<>]*>/g, "");
    const implFor = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl\b[^{]*?\bfor\s+(?:[A-Za-z_]\w*::)*([A-Za-z_]\w*)/.exec(implHeader);
    const implPlain = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl\b\s+(?:[A-Za-z_]\w*::)*([A-Za-z_]\w*)/.exec(implHeader);
    if (implFor || implPlain) {
      const name = (implFor?.[1] ?? implPlain?.[1]) as string;
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "container" });
      const container = makeContainer(index, name, "class", lineIndex, startOffset, open);
      if (container) containers.push(container);
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
      drafts.push({
        name,
        kind: "trait",
        exported,
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: close === -1 ? lineEndOffset(index, lineIndex) : close + 1,
        signature,
      });
      const container = makeContainer(index, name, "trait", lineIndex, startOffset, open);
      if (container) containers.push(container);
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
      drafts.push({
        name,
        kind: "struct",
        exported,
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: close === -1 ? lineEndOffset(index, lineIndex) : close + 1,
        signature,
      });
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
      drafts.push({
        name,
        kind: "enum",
        exported,
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: close === -1 ? lineEndOffset(index, lineIndex) : close + 1,
        signature,
      });
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)\s*(?:<[^=]*>)?\s*=/.exec(maskedLine))) {
      const name = match[1] as string;
      drafts.push({
        name,
        kind: "type",
        exported,
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: lineEndOffset(index, lineIndex),
        signature,
      });
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)/.exec(maskedLine))) {
      const name = match[1] as string;
      drafts.push({
        name,
        kind: "const",
        exported,
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: lineEndOffset(index, lineIndex),
        signature,
      });
    }
  }

  qualifyContainers(containers);
  const fnRe =
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const maskedLine = maskedLines[lineIndex] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = lineIndex + 1;
    const lineStart = index.lineStart(lineNo);
    const depth = index.depths[lineIndex] ?? 0;
    const match = fnRe.exec(maskedLine);
    if (!match) continue;
    const name = match[1] as string;
    const startOffset = lineStart + (maskedLine.length - maskedLine.trimStart().length);
    const container = memberContainerAt(containers, lineStart, depth);
    if (container !== undefined && (container.kind === "trait" || container.kind === "class")) {
      const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "function" });
      const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
      drafts.push({
        name,
        kind: "method",
        exported: rustExported(maskedLine),
        ownerOverride: container.qualifiedName,
        declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
        startOffset,
        endOffset: close === -1 ? lineEndOffset(index, lineIndex) : close + 1,
        signature: truncateSignature(lines[lineIndex] ?? ""),
      });
      continue;
    }
    if (innermostContainerAt(containers, startOffset) !== undefined) continue;
    const open = findBodyOpen(index.masked, index.starts, lineIndex, { allowLookahead: true, mode: "function" });
    const close = open === undefined ? -1 : findMatchingBrace(index.masked, open);
    drafts.push({
      name,
      kind: "function",
      exported: rustExported(maskedLine),
      declarationNameOffset: lineStart + Math.max(0, ((match?.[0] ?? name) as string).lastIndexOf(name)),
      startOffset,
      endOffset: close === -1 ? lineEndOffset(index, lineIndex) : close + 1,
      signature: truncateSignature(lines[lineIndex] ?? ""),
    });
  }
  return { drafts, containers };
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

interface RawImportOccurrence {
  specifier: string;
  moduleKey: string;
  resolvedPath?: string;
  importKind: "local" | "external";
  isRelative: boolean;
  bindings: StableImportBinding[];
  startOffset: number;
  endOffset: number;
  line: number;
}

function dirnamePosix(value: string): string {
  const slash = value.lastIndexOf("/");
  return slash === -1 ? "" : value.slice(0, slash);
}

function joinPosix(base: string, rest: string): string {
  if (base.length === 0) return normalizeRelativePath(rest);
  if (rest.length === 0) return normalizeRelativePath(base);
  return normalizeRelativePath(`${base}/${rest}`);
}

const TS_JS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

function resolveRelativeModule(
  fromFile: string,
  specifier: string,
  language: CodeLanguage,
): { moduleKey: string; resolvedPath: string } {
  const file = normalizeRelativePath(fromFile);
  const dir = dirnamePosix(file);
  if (language === "python") {
    const dots = /^\.+/.exec(specifier)?.[0].length ?? 0;
    const rest = specifier.slice(dots).replace(/\./g, "/");
    let baseDir = dir;
    for (let index = 1; index < Math.max(1, dots); index += 1) baseDir = dirnamePosix(baseDir);
    const base = rest.length > 0 ? joinPosix(baseDir, rest) : joinPosix(baseDir, "__init__");
    const resolvedPath = base.endsWith(".py") ? base : `${base}.py`;
    return { moduleKey: resolvedPath, resolvedPath };
  }
  if (language === "rust") {
    const marker = file.lastIndexOf("/src/");
    const crateRoot = file.startsWith("src/") ? "src" : marker >= 0 ? `${file.slice(0, marker)}/src` : dir;
    let base: string;
    if (specifier === "crate" || specifier.startsWith("crate::")) {
      const rest = specifier.slice("crate".length).replace(/^::/, "").replace(/::/g, "/");
      base = joinPosix(crateRoot, rest);
    } else if (specifier === "self" || specifier.startsWith("self::")) {
      const rest = specifier.slice("self".length).replace(/^::/, "").replace(/::/g, "/");
      base = joinPosix(dir, rest);
    } else if (specifier === "super" || specifier.startsWith("super::")) {
      const parent = dirnamePosix(dir);
      const rest = specifier.slice("super".length).replace(/^::/, "").replace(/::/g, "/");
      base = joinPosix(parent, rest);
    } else {
      base = joinPosix(dir, specifier.replace(/::/g, "/"));
    }
    const resolvedPath = base.endsWith(".rs") ? base : `${base}.rs`;
    return { moduleKey: resolvedPath, resolvedPath };
  }
  const base = joinPosix(dir, specifier);
  if (TS_JS_EXTS.some((ext) => base.endsWith(ext))) {
    return { moduleKey: base, resolvedPath: base };
  }
  const currentExt = TS_JS_EXTS.find((ext) => file.endsWith(ext)) ?? ".ts";
  const resolvedPath = specifier.endsWith("/") ? `${base}/index${currentExt}` : `${base}${currentExt}`;
  return { moduleKey: resolvedPath, resolvedPath };
}

function parseJsImportClause(clause: string): StableImportBinding[] {
  const bindings: StableImportBinding[] = [];
  let rest = clause.trim().replace(/^type\s+/, "");
  if (/^type\s*\{/.test(clause.trim())) return bindings;
  const brace = rest.indexOf("{");
  if (brace > 0) {
    const head = rest.slice(0, brace).replace(/,$/, "").trim();
    if (head.length > 0 && head !== "type") {
      if (head.startsWith("*")) {
        const namespace = /as\s+([A-Za-z_$][\w$]*)/.exec(head);
        if (namespace) {
          const localName = namespace[1] as string;
          bindings.push({ importedName: "*", localName, isNamespace: true });
        }
      } else {
        bindings.push({ importedName: "default", localName: head, isDefault: true });
      }
    }
    rest = rest.slice(brace);
  }
  const named = /\{([^}]*)\}/.exec(rest);
  if (named) {
    for (const entry of (named[1] as string).split(",")) {
      const token = entry.trim().replace(/^type\s+/, "");
      if (token.length === 0) continue;
      const names = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(token);
      if (names) {
        const importedName = names[1] as string;
        const localName = (names[2] as string | undefined) ?? importedName;
        bindings.push({ importedName, localName });
      }
    }
  } else if (bindings.length === 0) {
    const namespace = /^\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(rest.trim());
    if (namespace) bindings.push({ importedName: "*", localName: namespace[1] as string, isNamespace: true });
    else if (/^[A-Za-z_$][\w$]*$/.test(rest.trim())) {
      bindings.push({ importedName: "default", localName: rest.trim(), isDefault: true });
    }
  }
  return bindings;
}

const JS_IMPORT_START_RE = /^\s*import\b/;
const JS_EXPORT_FROM_START_RE = /^\s*export\s+(?:type\s+)?[{*]/;

function extractJsImports(index: SourceIndex, language: CodeLanguage, filePath: string): RawImportOccurrence[] {
  const imports: RawImportOccurrence[] = [];
  const lines = index.lines;
  const maskedLines = index.maskedLines;

  const pushStatement = (statement: string, startLine: number, endLine: number): void => {
    const startOffset = index.lineStart(startLine) + ((lines[startLine - 1] ?? "").length - (lines[startLine - 1] ?? "").trimStart().length);
    const endOffset = index.lineEndExclusive(endLine);
    const from = /^\s*(?:import|export)\s+(?:type\s+)?(.+?)\s+from\s+["']([^"']+)["']/.exec(statement);
    if (from) {
      const specifier = from[2] as string;
      const isRelative = specifier.startsWith(".");
      const resolved = isRelative
        ? resolveRelativeModule(filePath, specifier, language)
        : undefined;
      imports.push({
        specifier,
        moduleKey: resolved?.moduleKey ?? specifier,
        ...(resolved ? { resolvedPath: resolved.resolvedPath } : {}),
        importKind: isRelative ? "local" : "external",
        isRelative,
        bindings: parseJsImportClause(from[1] as string),
        startOffset,
        endOffset,
        line: startLine,
      });
      return;
    }
    const sideEffect = /^\s*import\s+["']([^"']+)["']/.exec(statement);
    if (sideEffect) {
      const specifier = sideEffect[1] as string;
      const isRelative = specifier.startsWith(".");
      const resolved = isRelative
        ? resolveRelativeModule(filePath, specifier, language)
        : undefined;
      imports.push({
        specifier,
        moduleKey: resolved?.moduleKey ?? specifier,
        ...(resolved ? { resolvedPath: resolved.resolvedPath } : {}),
        importKind: isRelative ? "local" : "external",
        isRelative,
        bindings: [],
        startOffset,
        endOffset,
        line: startLine,
      });
      return;
    }
    const dynamic = /(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/.exec(statement);
    if (dynamic) {
      const specifier = dynamic[1] as string;
      const isRelative = specifier.startsWith(".");
      const resolved = isRelative
        ? resolveRelativeModule(filePath, specifier, language)
        : undefined;
      imports.push({
        specifier,
        moduleKey: resolved?.moduleKey ?? specifier,
        ...(resolved ? { resolvedPath: resolved.resolvedPath } : {}),
        importKind: isRelative ? "local" : "external",
        isRelative,
        bindings: [],
        startOffset,
        endOffset,
        line: startLine,
      });
    }
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    if ((maskedLines[lineIndex] ?? "").trim().length === 0) continue;
    const firstLine = lines[lineIndex] ?? "";
    const startLine = lineIndex + 1;
    if (
      (JS_IMPORT_START_RE.test(firstLine) && !/^\s*import\s*[.(]/.test(firstLine)) ||
      JS_EXPORT_FROM_START_RE.test(firstLine)
    ) {
      let statement = firstLine.trimEnd();
      let cursor = lineIndex;
      let guard = 0;
      while (
        !/from\s*["'][^"']*["']/.test(statement) &&
        !/^\s*import\s+["'][^"']*["']/.test(statement) &&
        !/;\s*$/.test(statement) &&
        guard < 40 &&
        cursor + 1 < lines.length
      ) {
        cursor += 1;
        guard += 1;
        if ((maskedLines[cursor] ?? "").trim().length === 0) continue;
        statement += ` ${(lines[cursor] ?? "").trim()}`;
      }
      lineIndex = cursor;
      pushStatement(statement, startLine, cursor + 1);
      continue;
    }
    pushStatement(firstLine, startLine, startLine);
  }
  return imports;
}

function parsePythonImportNames(text: string): StableImportBinding[] {
  const bindings: StableImportBinding[] = [];
  for (const rawEntry of text.replace(/[()]/g, " ").split(",")) {
    const entry = rawEntry.trim();
    if (entry.length === 0) continue;
    const names = /^(\*|[A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/.exec(entry);
    if (!names) continue;
    const importedName = names[1] as string;
    const localName = (names[2] as string | undefined) ?? importedName;
    if (importedName === "*") bindings.push({ importedName: "*", localName: "*", isGlob: true });
    else bindings.push({ importedName, localName });
  }
  return bindings;
}

function extractPythonImports(index: SourceIndex, filePath: string): RawImportOccurrence[] {
  const imports: RawImportOccurrence[] = [];
  const lines = index.lines;
  const maskedLines = index.maskedLines;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    if ((maskedLines[lineIndex] ?? "").trim().length === 0) continue;
    const line = lines[lineIndex] ?? "";
    const startLine = lineIndex + 1;
    const from = /^\s*from\s+(\.*[\w.]*)\s+import\s*(.*)$/.exec(line);
    if (from) {
      let tail = from[2] as string;
      let cursor = lineIndex;
      const unbalanced = (): boolean => {
        let depth = 0;
        for (const char of tail) {
          if (char === "(" || char === "[" || char === "{") depth += 1;
          else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
        }
        return depth > 0;
      };
      while (unbalanced() && cursor + 1 < lines.length && cursor - lineIndex < 40) {
        cursor += 1;
        if ((maskedLines[cursor] ?? "").trim().length === 0) continue;
        tail += ` ${(lines[cursor] ?? "").trim()}`;
      }
      const specifier = from[1] as string;
      const isRelative = specifier.startsWith(".");
      const resolved = isRelative ? resolveRelativeModule(filePath, specifier, "python") : undefined;
      const startOffset = index.lineStart(startLine) + ((lines[lineIndex] ?? "").length - (lines[lineIndex] ?? "").trimStart().length);
      const endOffset = index.lineEndExclusive(cursor + 1);
      const bindings = parsePythonImportNames(tail.replace(/#.*$/, ""));
      lineIndex = cursor;
      imports.push({
        specifier,
        moduleKey: resolved?.moduleKey ?? specifier,
        ...(resolved ? { resolvedPath: resolved.resolvedPath } : {}),
        importKind: isRelative ? "local" : "external",
        isRelative,
        bindings,
        startOffset,
        endOffset,
        line: startLine,
      });
      continue;
    }
    const direct = /^\s*import\s+(.+?)\s*$/.exec(line.replace(/#.*$/, ""));
    if (direct) {
      const startOffset = index.lineStart(startLine) + ((lines[lineIndex] ?? "").length - (lines[lineIndex] ?? "").trimStart().length);
      const endOffset = lineEndOffset(index, lineIndex);
      for (const rawEntry of (direct[1] as string).split(",")) {
        const names = /^\s*([\w.]+)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(rawEntry);
        if (!names) continue;
        const specifier = names[1] as string;
        const alias = names[2] as string | undefined;
        const defaultLocal = specifier.split(".")[0] as string;
        const localName = alias ?? defaultLocal;
        imports.push({
          specifier,
          moduleKey: specifier,
          importKind: "external",
          isRelative: false,
          bindings: [{ importedName: "*", localName, isNamespace: true }],
          startOffset,
          endOffset,
          line: startLine,
        });
      }
    }
  }
  return imports;
}

function extractGoImports(index: SourceIndex): RawImportOccurrence[] {
  const imports: RawImportOccurrence[] = [];
  const lines = index.lines;
  const maskedLines = index.maskedLines;
  const entryRe = /^\s*(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/;
  const pushImport = (path: string, alias: string | undefined, lineIndex: number): void => {
    const localName =
      alias === "_" ? undefined
        : alias === "." ? "*"
          : alias ?? (path.split("/").pop() ?? path).replace(/[^\w]/g, "");
    const bindings: StableImportBinding[] = [];
    if (localName === "*") bindings.push({ importedName: "*", localName: "*", isGlob: true, isNamespace: true });
    else if (localName !== undefined && localName.length > 0) {
      bindings.push({ importedName: "*", localName, isNamespace: true });
    }
    const isRelative = path.startsWith(".");
    const resolved = isRelative ? resolveRelativeModule("main.go", path, "go") : undefined;
    const line = lineIndex + 1;
    const startOffset = index.lineStart(line) + ((lines[lineIndex] ?? "").length - (lines[lineIndex] ?? "").trimStart().length);
    imports.push({
      specifier: path,
      moduleKey: resolved?.moduleKey ?? path,
      ...(resolved ? { resolvedPath: resolved.resolvedPath } : {}),
      importKind: isRelative ? "local" : "external",
      isRelative,
      bindings,
      startOffset,
      endOffset: lineEndOffset(index, lineIndex),
      line,
    });
  };
  let block = false;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    if (block) {
      if (/^\s*\)\s*$/.test(line)) {
        block = false;
        continue;
      }
      const entry = entryRe.exec(line);
      if (entry) pushImport(entry[2] as string, entry[1], lineIndex);
      continue;
    }
    if ((maskedLines[lineIndex] ?? "").trim().length === 0) continue;
    if (/^\s*import\s*\(\s*$/.test(line)) {
      block = true;
      continue;
    }
    const single = /^\s*import\s+(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/.exec(line);
    if (single) pushImport(single[2] as string, single[1], lineIndex);
  }
  return imports;
}

interface RustUseEntry {
  fullSegments: string[];
  localName: string;
  isGlob: boolean;
  isModuleSelf?: boolean;
}

function splitTopLevelComma(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "{") depth += 1;
    else if (char === "}") depth = Math.max(0, depth - 1);
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseRustUseTree(clause: string, prefix: string[], out: RustUseEntry[]): void {
  const trimmed = clause.trim().replace(/^::/, "");
  if (trimmed.length === 0) return;
  let depth = 0;
  let braceIndex = -1;
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (char === "{") {
      if (depth === 0) {
        braceIndex = index;
        break;
      }
      depth += 1;
    }
  }
  if (braceIndex >= 0) {
    const baseText = trimmed.slice(0, braceIndex).replace(/::\s*$/, "").trim();
    const baseSegments = baseText.length > 0 ? baseText.split("::").filter((s) => s.length > 0) : [];
    const combined = [...prefix, ...baseSegments];
    const close = trimmed.lastIndexOf("}");
    const inner = close > braceIndex ? trimmed.slice(braceIndex + 1, close) : "";
    for (const part of splitTopLevelComma(inner)) parseRustUseTree(part, combined, out);
    return;
  }
  const aliasMatch = /^(.*?)\s+as\s+([A-Za-z_]\w*)$/.exec(trimmed);
  const pathText = (aliasMatch ? (aliasMatch[1] as string) : trimmed).trim();
  const segments = [...prefix, ...pathText.split("::").filter((s) => s.length > 0)];
  if (segments.length === 0) return;
  const last = segments[segments.length - 1] as string;
  if (last === "*") {
    out.push({ fullSegments: segments.slice(0, -1), localName: "*", isGlob: true });
    return;
  }
  if (last === "self") {
    const base = segments.slice(0, -1);
    const localName = aliasMatch ? (aliasMatch[2] as string) : (base[base.length - 1] ?? "self");
    out.push({ fullSegments: base, localName, isGlob: false, isModuleSelf: true });
    return;
  }
  out.push({
    fullSegments: segments,
    localName: aliasMatch ? (aliasMatch[2] as string) : last,
    isGlob: false,
  });
}

const RUST_USE_START_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+/;

function extractRustImports(index: SourceIndex, filePath: string): RawImportOccurrence[] {
  const imports: RawImportOccurrence[] = [];
  const maskedLines = index.maskedLines;
  for (let lineIndex = 0; lineIndex < maskedLines.length; lineIndex += 1) {
    const line = maskedLines[lineIndex] ?? "";
    if (line.trim().length === 0) continue;
    if (!RUST_USE_START_RE.test(line)) continue;
    const startLine = lineIndex + 1;
    let statement = line.trim();
    let cursor = lineIndex;
    let guard = 0;
    while (!statement.includes(";") && cursor + 1 < maskedLines.length && guard < 40) {
      const next = (maskedLines[cursor + 1] ?? "").trim();
      if (next.length === 0) {
        cursor += 1;
        guard += 1;
        continue;
      }
      if (RUST_USE_START_RE.test(next) && !statement.includes("{")) break;
      cursor += 1;
      guard += 1;
      statement += ` ${next}`;
    }
    lineIndex = cursor;
    const match = /^(?:pub(?:\([^)]*\))?\s+)?use\s+([\s\S]+?);?$/.exec(statement);
    if (!match) continue;
    const clause = (match[1] as string).trim();
    const entries: RustUseEntry[] = [];
    parseRustUseTree(clause, [], entries);
    if (entries.length === 0) continue;
    const specifier = clause.replace(/\s+as\s+[A-Za-z_]\w*\s*$/, "").replace(/\s+/g, " ").trim();
    const groups = new Map<string, { moduleKey: string; resolvedPath?: string; importKind: "local" | "external"; isRelative: boolean; bindings: StableImportBinding[] }>();
    for (const entry of entries) {
      const isGlob = entry.isGlob;
      const isModuleSelf = entry.isModuleSelf === true;
      const moduleSegments = isGlob || isModuleSelf ? entry.fullSegments : entry.fullSegments.slice(0, -1);
      const importedName = isGlob || isModuleSelf ? "*" : entry.fullSegments[entry.fullSegments.length - 1]!;
      const moduleSpecifier = moduleSegments.join("::");
      const head = moduleSegments[0] ?? "";
      const isRelative = head === "crate" || head === "self" || head === "super";
      let moduleKey = moduleSpecifier.length > 0 ? moduleSpecifier : "crate";
      let resolvedPath: string | undefined;
      if (isRelative) {
        const resolved = resolveRelativeModule(filePath, moduleSpecifier, "rust");
        moduleKey = resolved.moduleKey;
        resolvedPath = resolved.resolvedPath;
      }
      const fullPath = entry.fullSegments.join("::");
      const binding: StableImportBinding = isGlob
        ? { importedName: "*", localName: entry.localName, isGlob: true, fullPath }
        : isModuleSelf
          ? { importedName: "*", localName: entry.localName, isNamespace: true, fullPath }
          : {
            importedName,
            localName: entry.localName,
            ...(entry.localName !== importedName ? {} : {}),
            fullPath,
          };
      if (moduleSegments.length === 0 && entry.fullSegments.length === 1) {
        // `use foo;` imports an external root item.
        moduleKey = "crate";
      }
      const key = `${isRelative ? "local" : "external"}|${moduleKey}`;
      const group = groups.get(key) ?? {
        moduleKey,
        ...(resolvedPath ? { resolvedPath } : {}),
        importKind: isRelative ? "local" : "external",
        isRelative,
        bindings: [],
      };
      group.bindings.push(binding);
      groups.set(key, group);
    }
    const startLineOffset = index.lineStart(startLine) + ((index.lines[startLine - 1] ?? "").length - (index.lines[startLine - 1] ?? "").trimStart().length);
    for (const group of groups.values()) {
      imports.push({
        specifier,
        moduleKey: group.moduleKey,
        ...(group.resolvedPath ? { resolvedPath: group.resolvedPath } : {}),
        importKind: group.importKind,
        isRelative: group.isRelative,
        bindings: group.bindings,
        startOffset: startLineOffset,
        endOffset: index.lineEndExclusive(cursor + 1),
        line: startLine,
      });
    }
  }
  return imports;
}

// ---------------------------------------------------------------------------
// Finalization and binding resolution helpers
// ---------------------------------------------------------------------------

function offsetFromLocator(index: SourceIndex, locator: SourceLocator): { start: number; end: number } {
  return {
    start: index.lineStart(locator.startLine) + locator.startCol - 1,
    end: index.lineStart(locator.endLine) + locator.endCol - 1,
  };
}

function finalizeSymbols(
  index: SourceIndex,
  draft: ExtractionDraft,
  filePath: string,
  normalizedRelPath: string,
  language: CodeLanguage,
): StableCodeSymbol[] {
  qualifyContainers(draft.containers);
  const unique = new Map<string, RawSymbolDraft>();
  for (const entry of draft.drafts) {
    const key = `${entry.kind}:${entry.name}:${entry.startOffset}:${entry.ownerOverride ?? ""}`;
    if (!unique.has(key)) unique.set(key, entry);
  }
  const ordered = [...unique.values()].sort((left, right) => left.startOffset - right.startOffset);
  const ordinals = new Map<string, number>();
  const symbols: StableCodeSymbol[] = [];
  for (const entry of ordered) {
    const owner =
      entry.ownerOverride !== undefined && entry.ownerOverride.length > 0
        ? normalizeOwner(entry.ownerOverride)
        : normalizeOwner(innermostContainerAt(draft.containers, entry.startOffset)?.qualifiedName);
    const ordinalKey = `${owner}\u0000${entry.kind}\u0000${entry.name}`;
    const overloadOrdinal = ordinals.get(ordinalKey) ?? 0;
    ordinals.set(ordinalKey, overloadOrdinal + 1);
    const span = makeSpan(index, entry.startOffset, entry.endOffset);
    const id = computeStableSymbolId({
      normalizedRelPath,
      enclosingNamespaceOrClass: owner,
      symbolKind: entry.kind,
      symbolName: entry.name,
      overloadOrdinal,
    });
    symbols.push({
      id,
      name: entry.name,
      qualifiedName: owner.length > 0 ? `${owner}.${entry.name}` : entry.name,
      kind: entry.kind,
      exported: entry.exported,
      language,
      filePath,
      normalizedRelPath,
      enclosingNamespaceOrClass: owner,
      overloadOrdinal,
      startLine: span.locator.startLine,
      endLine: span.locator.endLine,
      startCol: span.locator.startCol,
      endCol: span.locator.endCol,
      locator: span.locator,
      signature: entry.signature,
      quote: span.quote,
    });
  }
  return symbols.sort(
    (left, right) =>
      left.startLine - right.startLine ||
      left.startCol - right.startCol ||
      left.kind.localeCompare(right.kind) ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id),
  );
}

interface FinalizedImport {
  import: StableCodeImport;
  bindings: StableImportBinding[];
  startOffset: number;
  endOffset: number;
}

function finalizeImports(
  index: SourceIndex,
  occurrences: readonly RawImportOccurrence[],
  language: CodeLanguage,
): FinalizedImport[] {
  const result: FinalizedImport[] = [];
  for (const occurrence of occurrences) {
    const span = makeSpan(index, occurrence.startOffset, occurrence.endOffset);
    const symbols: string[] = [];
    for (const binding of occurrence.bindings) {
      if (binding.localName.length > 0 && binding.localName !== "*" && !symbols.includes(binding.localName)) {
        symbols.push(binding.localName);
      }
    }
    const record: StableCodeImport = {
      specifier: occurrence.specifier,
      moduleKey: occurrence.moduleKey,
      ...(occurrence.resolvedPath !== undefined ? { resolvedPath: occurrence.resolvedPath } : {}),
      importKind: occurrence.importKind,
      isRelative: occurrence.isRelative,
      language,
      symbols,
      bindings: occurrence.bindings.map((binding) => ({ ...binding })),
      line: occurrence.line,
      startLine: span.locator.startLine,
      endLine: span.locator.endLine,
      startCol: span.locator.startCol,
      endCol: span.locator.endCol,
      locator: span.locator,
      quote: span.quote,
    };
    result.push({
      import: record,
      bindings: occurrence.bindings,
      startOffset: occurrence.startOffset,
      endOffset: occurrence.endOffset,
    });
  }
  return result.sort((left, right) => left.startOffset - right.startOffset);
}

function importTargetKey(moduleKey: string, importedName: string): string {
  return importedName === "*" || importedName.length === 0
    ? `import:${moduleKey}`
    : `import:${moduleKey}#${importedName}`;
}

interface ImportBindingRef {
  record: StableCodeImport;
  binding: StableImportBinding;
  targetKey: string;
  moduleMemberKey: string;
}

function buildImportBindingIndex(
  imports: readonly StableCodeImport[],
): Map<string, ImportBindingRef[]> {
  const byLocal = new Map<string, ImportBindingRef[]>();
  for (const record of imports) {
    for (const binding of record.bindings) {
      if (binding.localName.length === 0 || binding.localName === "*") continue;
      const targetKey = importTargetKey(record.moduleKey, binding.importedName);
      const moduleMemberKey = `${importTargetKey(record.moduleKey, binding.importedName)}`;
      const list = byLocal.get(binding.localName) ?? [];
      list.push({ record, binding, targetKey, moduleMemberKey });
      byLocal.set(binding.localName, list);
    }
  }
  return byLocal;
}

interface CallSite {
  head?: string;
  name: string;
  separator?: "." | "::";
  headOffset: number;
  nameOffset: number;
  openParenOffset: number;
  endOffset: number;
  span: SourceSpan;
}

const CALL_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "typeof", "instanceof", "delete", "void", "do",
  "else", "case", "throw", "in", "of", "with", "yield", "await", "super", "this", "fn", "func",
  "def", "class", "struct", "enum", "trait", "impl", "match", "loop", "let", "mut", "pub", "use",
  "mod", "const", "static", "assert", "function", "import", "export", "new", "where", "select",
]);

const LANGUAGE_BUILTINS = new Set([
  "console", "Math", "JSON", "Object", "Array", "Number", "String", "Boolean", "Promise", "Set",
  "Map", "WeakMap", "WeakSet", "Date", "Error", "TypeError", "RangeError", "RegExp", "Symbol",
  "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent",
  "encodeURI", "decodeURI", "setTimeout", "setInterval", "clearTimeout", "clearInterval",
  "fetch", "require", "process", "Buffer", "globalThis", "undefined", "NaN", "Infinity",
  "print", "len", "range", "str", "int", "float", "bool", "list", "dict", "set", "tuple",
  "object", "open", "isinstance", "issubclass", "super", "type", "getattr", "setattr", "hasattr",
  "min", "max", "sum", "sorted", "enumerate", "zip", "map", "filter", "any", "all", "abs",
  "round", "repr", "format", "id", "iter", "next", "bytes", "frozenset", "complex", "divmod",
  "pow", "ord", "chr", "hex", "bin", "oct", "callable", "vars", "dir", "locals", "globals",
  "make", "new", "append", "cap", "copy", "close", "panic", "recover", "println", "complex",
  "real", "imag", "defer", "go", "len", "nil", "true", "false",
  "Some", "None", "Ok", "Err", "Vec", "Box", "Option", "Result", "Self", "self", "crate",
  "drop", "matches", "todo", "unimplemented", "unreachable", "panic", "format", "assert",
  "assert_eq", "assert_ne", "vec", "println", "eprintln", "dbg", "write", "writeln",
]);

const SELECTOR_CALL_RE =
  /([A-Za-z_$][\w$]*)\s*(::|\.)\s*([A-Za-z_$][\w$]*)\s*(?:<[^<>{};]{0,80}>)?\s*\(/g;
const PLAIN_CALL_RE = /([A-Za-z_$][\w$]*)\s*(?:<[^<>{};]{0,80}>)?\s*\(/g;

function collectCallSites(
  index: SourceIndex,
  declarationNameOffsets: ReadonlySet<number>,
  language: CodeLanguage,
): CallSite[] {
  const sites: CallSite[] = [];
  const masked = index.masked;
  const seen = new Set<string>();
  const pushSite = (
    name: string,
    head: string | undefined,
    separator: "." | "::" | undefined,
    headOffset: number,
    nameOffset: number,
    openParenOffset: number,
  ): void => {
    if (declarationNameOffsets.has(nameOffset)) return;
    const prev = masked[headOffset - 1] ?? "";
    if (prev.length > 0 && /[\w$:.]/.test(prev)) return;
    if (head === undefined && prev === "@") return;
    const close = findMatchingParen(masked, openParenOffset);
    if (close !== -1 && (language === "typescript" || language === "javascript")) {
      let probe = close + 1;
      while (probe < masked.length && /\s/.test(masked[probe] as string)) probe += 1;
      if (masked[probe] === ":") return;
    }
    const endOffset = close === -1 ? index.lineEndExclusive(index.lineAtOffset(openParenOffset)) : close + 1;
    const key = `${nameOffset}:${headOffset}`;
    if (seen.has(key)) return;
    seen.add(key);
    const span = makeSpan(index, headOffset, endOffset);
    sites.push({
      name,
      ...(head !== undefined ? { head } : {}),
      ...(separator !== undefined ? { separator } : {}),
      headOffset,
      nameOffset,
      openParenOffset,
      endOffset,
      span,
    });
  };

  SELECTOR_CALL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SELECTOR_CALL_RE.exec(masked)) !== null) {
    const head = match[1] as string;
    const member = match[3] as string;
    const separator = match[2] as "." | "::";
    if (head !== "this" && CALL_KEYWORDS.has(head)) continue;
    const headOffset = match.index;
    const nameOffset = match.index + match[0].indexOf(member, head.length);
    const openParenOffset = match.index + match[0].lastIndexOf("(");
    if (head === "super" || head === "this") {
      if (head === "super") continue;
    }
    pushSite(member, head, separator, headOffset, nameOffset, openParenOffset);
  }

  PLAIN_CALL_RE.lastIndex = 0;
  while ((match = PLAIN_CALL_RE.exec(masked)) !== null) {
    const name = match[1] as string;
    if (CALL_KEYWORDS.has(name)) continue;
    const prev = masked[match.index - 1] ?? "";
    if (prev.length > 0 && /[\w$:.]/.test(prev)) continue;
    if (prev === "@") continue;
    const openParenOffset = match.index + match[0].lastIndexOf("(");
    pushSite(name, undefined, undefined, match.index, match.index, openParenOffset);
  }

  return sites.sort(
    (left, right) =>
      left.span.startOffset - right.span.startOffset ||
      left.nameOffset - right.nameOffset ||
      left.name.localeCompare(right.name),
  );
}

interface LocalBinding {
  name: string;
  offset: number;
  kind: "param" | "variable" | "function" | "receiver" | "receiver-import";
  typeName?: string;
  symbolId?: string;
  importRef?: ImportBindingRef;
}

function splitTopLevel(text: string, delimiter = ","): string[] {
  const parts: string[] = [];
  let depth = 0;
  let angle = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
    else if (char === "<") angle += 1;
    else if (char === ">") angle = Math.max(0, angle - 1);
    else if (char === delimiter && depth === 0 && angle === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function firstTypeIdentifier(text: string): string | undefined {
  const cleaned = text.replace(/^[\s&*[\]]+/, "");
  const match = /^([A-Za-z_][\w.]*)/.exec(cleaned);
  if (!match) return undefined;
  return (match[1] as string).split(".").pop();
}

function parseParams(
  paramText: string,
  language: CodeLanguage,
  offset: number,
  enclosingType: string,
): LocalBinding[] {
  const bindings: LocalBinding[] = [];
  if (language === "go") {
    let pending: string[] = [];
    for (const rawPart of splitTopLevel(paramText)) {
      const part = rawPart.trim();
      if (part.length === 0) continue;
      const tokens = part.replace(/^\.\.\./, "").split(/\s+/).filter((t) => t.length > 0);
      if (tokens.length === 1) {
        const token = tokens[0] as string;
        if (/^[A-Za-z_]\w*$/.test(token)) pending.push(token);
        continue;
      }
      const name = tokens[0] as string;
      if (!/^[A-Za-z_]\w*$/.test(name)) continue;
      const typePart = tokens.slice(1).join(" ");
      const typeName = firstTypeIdentifier(typePart.replace(/^\.\.\./, ""));
      for (const pendingName of [...pending, name]) {
        bindings.push({ name: pendingName, offset, kind: "param", ...(typeName ? { typeName } : {}) });
      }
      pending = [];
    }
    return bindings;
  }
  for (const rawPart of splitTopLevel(paramText)) {
    let part = rawPart.trim().replace(/^\.\.\./, "");
    if (part.length === 0) continue;
    if (language === "typescript" || language === "javascript") {
      part = part.replace(/^(?:public|private|protected|readonly|override)\s+/g, "").trim();
      if (part.startsWith("{") || part.startsWith("[")) {
        for (const destructured of part.slice(1, Math.max(1, part.search(/[}\]]/))).split(",")) {
          const candidate = destructured.split(":")[0]?.trim();
          if (candidate && /^[A-Za-z_$][\w$]*$/.test(candidate)) {
            bindings.push({ name: candidate, offset, kind: "param" });
          }
        }
        continue;
      }
      const colonIndex = part.indexOf(":");
      const equalsIndex = part.indexOf("=");
      const beforeType = (colonIndex >= 0 && (equalsIndex < 0 || colonIndex < equalsIndex)) ? part.slice(0, colonIndex) : part.split("=")[0]!;
      const name = beforeType.replace(/\?$/, "").trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      const typeText = colonIndex >= 0 ? part.slice(colonIndex + 1).split("=")[0]! : "";
      const typeName = firstTypeIdentifier(typeText);
      bindings.push({ name, offset, kind: name === "self" ? "receiver" : "param", ...(typeName ? { typeName } : {}) });
      continue;
    }
    if (language === "python") {
      const beforeDefault = part.split("=")[0]!;
      const colonIndex = beforeDefault.indexOf(":");
      const name = (colonIndex >= 0 ? beforeDefault.slice(0, colonIndex) : beforeDefault).replace(/^\*+/, "").trim();
      if (!/^[A-Za-z_]\w*$/.test(name)) continue;
      const typeName = colonIndex >= 0 ? firstTypeIdentifier(beforeDefault.slice(colonIndex + 1).trim()) : undefined;
      const isSelf = name === "self" || name === "cls";
      bindings.push({
        name,
        offset,
        kind: isSelf ? "receiver" : "param",
        ...(isSelf && enclosingType.length > 0 ? { typeName: enclosingType } : typeName ? { typeName } : {}),
      });
      continue;
    }
    if (language === "rust") {
      part = part.replace(/^mut\s+/, "");
      if (/(?:^|[&'\w\s])self(?:\s*:|$)/.test(part)) {
        bindings.push({
          name: "self",
          offset,
          kind: "receiver",
          ...(enclosingType.length > 0 ? { typeName: enclosingType } : {}),
        });
        continue;
      }
      const colonIndex = part.indexOf(":");
      if (colonIndex < 0) continue;
      const name = part.slice(0, colonIndex).replace(/^&\s*/, "").replace(/^mut\s+/, "").replace(/^'.*?\s+/, "").trim();
      if (!/^[A-Za-z_]\w*$/.test(name)) continue;
      const typeName = firstTypeIdentifier(part.slice(colonIndex + 1).trim());
      bindings.push({ name, offset, kind: "param", ...(typeName ? { typeName } : {}) });
    }
  }
  return bindings;
}

interface RuntimeSymbol {
  symbol: StableCodeSymbol;
  startOffset: number;
  endOffset: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tokenOffsetsInRange(
  masked: string,
  start: number,
  end: number,
  token: string,
): number[] {
  const result: number[] = [];
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(token)}(?![A-Za-z0-9_$])`, "g");
  re.lastIndex = start;
  let match: RegExpExecArray | null;
  while ((match = re.exec(masked)) !== null && match.index < end) result.push(match.index);
  return result;
}

function buildLocalBindings(
  index: SourceIndex,
  runtime: RuntimeSymbol,
  allRuntimes: readonly RuntimeSymbol[],
  language: CodeLanguage,
): LocalBinding[] {
  const symbol = runtime.symbol;
  const bindings: LocalBinding[] = [];
  const lineStart = index.lineStart(symbol.startLine);
  const lineEnd = index.lineEndExclusive(symbol.startLine);
  const nameOffsets = tokenOffsetsInRange(index.masked, lineStart, lineEnd, symbol.name);
  const nameOffset = nameOffsets[0] ?? lineStart;
  const enclosingType = symbol.kind === "method" ? symbol.enclosingNamespaceOrClass : "";

  if (language === "go" && symbol.kind === "method" && enclosingType.length > 0) {
    const receiverOpen = index.masked.indexOf("(", lineStart);
    if (receiverOpen >= 0 && receiverOpen < nameOffset) {
      const receiverClose = findMatchingParen(index.masked, receiverOpen);
      if (receiverClose > receiverOpen) {
        const receiverText = index.masked.slice(receiverOpen + 1, receiverClose);
        for (const binding of parseParams(receiverText, "go", runtime.startOffset, enclosingType)) {
          bindings.push({ ...binding, kind: "receiver", typeName: binding.typeName ?? enclosingType });
        }
      }
    }
  }

  const paramOpen = index.masked.indexOf("(", nameOffset);
  if (paramOpen >= 0 && paramOpen < lineEnd + 240) {
    const paramClose = findMatchingParen(index.masked, paramOpen);
    if (paramClose > paramOpen) {
      const paramText = index.masked.slice(paramOpen + 1, paramClose);
      bindings.push(...parseParams(paramText, language, runtime.startOffset, enclosingType));
    }
  } else if (language === "go") {
    for (const binding of parseParams("", "go", runtime.startOffset, enclosingType)) bindings.push(binding);
  }

  const bodyStart = runtime.startOffset;
  const bodyEnd = runtime.endOffset;
  const body = index.masked.slice(bodyStart, bodyEnd);
  if (language === "typescript" || language === "javascript") {
    const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?/g;
    let match: RegExpExecArray | null;
    while ((match = declRe.exec(body)) !== null) {
      const name = match[1] as string;
      let typeName = match[2] as string | undefined;
      const after = body.slice(match.index + match[0].length, match.index + match[0].length + 120);
      const newMatch = /^\s*=\s*new\s+([A-Za-z_$][\w$]*)/.exec(after);
      if (typeName === undefined && newMatch) typeName = newMatch[1];
      bindings.push({
        name,
        offset: bodyStart + match.index,
        kind: "variable",
        ...(typeName ? { typeName } : {}),
      });
    }
    const destructRe = /\b(?:const|let|var)\s*\{([^}]*)\}/g;
    while ((match = destructRe.exec(body)) !== null) {
      for (const entry of (match[1] as string).split(",")) {
        const name = entry.trim().split(":")[0]?.trim();
        if (name && /^[A-Za-z_$][\w$]*$/.test(name)) {
          bindings.push({ name, offset: bodyStart + match.index, kind: "variable" });
        }
      }
    }
    const catchRe = /\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g;
    while ((match = catchRe.exec(body)) !== null) {
      bindings.push({ name: match[1] as string, offset: bodyStart + match.index, kind: "variable" });
    }
  } else if (language === "python") {
    const declRe = /(?:^|\n)[ \t]*([A-Za-z_]\w*)\s*(?::\s*([A-Za-z_][\w.]*))?\s*=[^=]/g;
    let match: RegExpExecArray | null;
    while ((match = declRe.exec(body)) !== null) {
      const name = match[1] as string;
      if (["if", "while", "for", "with", "return", "def", "class"].includes(name)) continue;
      bindings.push({
        name,
        offset: runtime.startOffset,
        kind: "variable",
        ...(match[2] ? { typeName: (match[2] as string).split(".").pop() } : {}),
      });
    }
    const forRe = /\bfor\s+([A-Za-z_]\w*)\s+in\b/g;
    while ((match = forRe.exec(body)) !== null) {
      bindings.push({ name: match[1] as string, offset: runtime.startOffset, kind: "variable" });
    }
    const withRe = /\bas\s+([A-Za-z_]\w*)/g;
    while ((match = withRe.exec(body)) !== null) {
      bindings.push({ name: match[1] as string, offset: runtime.startOffset, kind: "variable" });
    }
  } else if (language === "go") {
    const shortRe = /\b([A-Za-z_]\w*)\s*:=\s*&?([A-Za-z_]\w*)\s*\{/g;
    const seenShort = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = shortRe.exec(body)) !== null) {
      seenShort.add(match[1] as string);
      bindings.push({ name: match[1] as string, offset: bodyStart + match.index, kind: "variable", typeName: match[2] as string });
    }
    const shortVarRe = /\b([A-Za-z_]\w*)\s*:=/g;
    while ((match = shortVarRe.exec(body)) !== null) {
      if (seenShort.has(match[1] as string)) continue;
      bindings.push({ name: match[1] as string, offset: bodyStart + match.index, kind: "variable" });
    }
    const varRe = /\bvar\s+([A-Za-z_]\w*)\s+([A-Za-z_*[\].\w]+)/g;
    while ((match = varRe.exec(body)) !== null) {
      const typeName = firstTypeIdentifier(match[2] as string);
      bindings.push({
        name: match[1] as string,
        offset: bodyStart + match.index,
        kind: "variable",
        ...(typeName ? { typeName } : {}),
      });
    }
  } else if (language === "rust") {
    const letRe = /\blet\s+(?:mut\s+)?([A-Za-z_]\w*)(?:\s*:\s*([A-Za-z_]\w*))?\s*=\s*&?([A-Za-z_]\w*)(?:::|\s*\{)/g;
    let match: RegExpExecArray | null;
    while ((match = letRe.exec(body)) !== null) {
      const typeName = (match[2] as string | undefined) ?? (match[3] as string | undefined);
      bindings.push({
        name: match[1] as string,
        offset: bodyStart + match.index,
        kind: "variable",
        ...(typeName ? { typeName } : {}),
      });
    }
    const letNoInit = /\blet\s+(?:mut\s+)?([A-Za-z_]\w*)(?:\s*:\s*([A-Za-z_]\w*))?/g;
    while ((match = letNoInit.exec(body)) !== null) {
      if (bindings.some((b) => b.name === match![1] && b.offset === bodyStart + match!.index)) continue;
      if (match[2] === undefined) continue;
      bindings.push({
        name: match[1] as string,
        offset: bodyStart + match.index,
        kind: "variable",
        typeName: match[2] as string,
      });
    }
  }

  for (const candidate of allRuntimes) {
    if (candidate.symbol.id === symbol.id) continue;
    if (candidate.startOffset <= runtime.startOffset || candidate.endOffset > runtime.endOffset) continue;
    if (candidate.symbol.kind !== "function" && candidate.symbol.kind !== "class") continue;
    bindings.push({
      name: candidate.symbol.name,
      offset: candidate.startOffset,
      kind: "function",
      symbolId: candidate.symbol.id,
      typeName: candidate.symbol.kind === "class" ? candidate.symbol.name : undefined,
    });
  }
  return bindings;
}

function findLocalBinding(
  bindings: readonly LocalBinding[],
  offset: number,
  name: string,
): LocalBinding | undefined {
  const matching = bindings
    .filter((binding) => binding.name === name && binding.offset <= offset)
    .sort((left, right) => right.offset - left.offset);
  return matching[0];
}

function innermostRuntimeAt(
  runtimes: readonly RuntimeSymbol[],
  offset: number,
): RuntimeSymbol | undefined {
  return runtimes
    .filter(
      (runtime) =>
        (runtime.symbol.kind === "function" || runtime.symbol.kind === "method") &&
        runtime.startOffset <= offset &&
        offset <= runtime.endOffset,
    )
    .sort((left, right) => left.endOffset - left.startOffset - (right.endOffset - right.startOffset))[0];
}

interface ResolvedCall {
  status: CodeResolutionStatus;
  resolutionReason: string;
  toSymbol: string;
  candidateIds?: string[];
  specifier?: string;
  moduleKey?: string;
  importKind?: "local" | "external";
  importedName?: string;
  localName?: string;
}

interface EdgeBuilderContext {
  index: SourceIndex;
  filePath: string;
  normalizedRelPath: string;
  language: CodeLanguage;
  fileNode: string;
  symbols: readonly StableCodeSymbol[];
  runtimes: readonly RuntimeSymbol[];
  runtimeById: ReadonlyMap<string, RuntimeSymbol>;
  imports: readonly StableCodeImport[];
  importByLocal: ReadonlyMap<string, ImportBindingRef[]>;
  byName: ReadonlyMap<string, RuntimeSymbol[]>;
  byOwnerName: ReadonlyMap<string, RuntimeSymbol[]>;
  topLevelByName: ReadonlyMap<string, RuntimeSymbol[]>;
  localBindingCache: Map<string, LocalBinding[]>;
}

function symbolsMatchingMethod(ctx: EdgeBuilderContext, owner: string, member: string): RuntimeSymbol[] {
  return ctx.byOwnerName.get(`${normalizeOwner(owner)}\u0000${member}`) ?? [];
}

function allMethodsNamed(ctx: EdgeBuilderContext, member: string): RuntimeSymbol[] {
  return (ctx.byName.get(member) ?? []).filter((runtime) => runtime.symbol.kind === "method");
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function resolveReceiverMember(
  ctx: EdgeBuilderContext,
  typeName: string,
  member: string,
): ResolvedCall | undefined {
  const localMethods = symbolsMatchingMethod(ctx, typeName, member);
  if (localMethods.length === 1) {
    return {
      status: "resolved",
      resolutionReason: "receiver_scope",
      toSymbol: (localMethods[0] as RuntimeSymbol).symbol.id,
      candidateIds: [(localMethods[0] as RuntimeSymbol).symbol.id],
    };
  }
  if (localMethods.length > 1) {
    const candidateIds = uniqueSorted(localMethods.map((runtime) => runtime.symbol.id));
    return {
      status: "ambiguous_candidate",
      resolutionReason: "multi_target",
      toSymbol: `unresolved:${ctx.normalizedRelPath}#${member}`,
      candidateIds,
    };
  }
  const typeImports = (ctx.importByLocal.get(typeName) ?? []).filter(
    (ref) => !ref.binding.isNamespace && ref.binding.localName === typeName,
  );
  const distinctTargets = uniqueSorted(typeImports.map((ref) => ref.targetKey));
  if (distinctTargets.length === 1) {
    const ref = typeImports[0] as ImportBindingRef;
    return {
      status: "resolved",
      resolutionReason: "imported_receiver_method",
      toSymbol: `${ref.targetKey}.${member}`,
      candidateIds: [`${ref.targetKey}.${member}`],
      specifier: ref.record.specifier,
      moduleKey: ref.record.moduleKey,
      importKind: ref.record.importKind,
      importedName: member,
      localName: typeName,
    };
  }
  if (distinctTargets.length > 1) {
    return {
      status: "ambiguous_candidate",
      resolutionReason: "multi_target",
      toSymbol: `unresolved:${ctx.normalizedRelPath}#${member}`,
      candidateIds: distinctTargets.map((target) => `${target}.${member}`),
    };
  }
  const fallbackMethods = allMethodsNamed(ctx, member);
  return {
    status: "ambiguous_candidate",
    resolutionReason: fallbackMethods.length > 0 ? "dynamic_receiver" : "unknown_member",
    toSymbol: `unresolved:${ctx.normalizedRelPath}#${member}`,
    candidateIds: uniqueSorted(fallbackMethods.map((runtime) => runtime.symbol.id)),
  };
}

function resolveCallSite(
  ctx: EdgeBuilderContext,
  call: CallSite,
  callerRuntime: RuntimeSymbol | undefined,
): ResolvedCall | undefined {
  const localBindings = callerRuntime === undefined
    ? []
    : ctx.localBindingCache.get(callerRuntime.symbol.id) ??
      buildLocalBindings(ctx.index, callerRuntime, ctx.runtimes, ctx.language);
  if (callerRuntime !== undefined && !ctx.localBindingCache.has(callerRuntime.symbol.id)) {
    ctx.localBindingCache.set(callerRuntime.symbol.id, localBindings);
  }
  const enclosingType = callerRuntime?.symbol.kind === "method"
    ? callerRuntime.symbol.enclosingNamespaceOrClass
    : "";

  if (call.head !== undefined) {
    const head = call.head;
    const member = call.name;
    if (head === "this" || head === "self") {
      if (enclosingType.length === 0) {
        const fallback = allMethodsNamed(ctx, member);
        return {
          status: "ambiguous_candidate",
          resolutionReason: "dynamic_receiver",
          toSymbol: `unresolved:${ctx.normalizedRelPath}#${member}`,
          candidateIds: uniqueSorted(fallback.map((runtime) => runtime.symbol.id)),
        };
      }
      const resolved = resolveReceiverMember(ctx, enclosingType, member);
      if (resolved?.status === "resolved") return { ...resolved, resolutionReason: "class_scope" };
      return resolved;
    }

    const local = findLocalBinding(localBindings, call.span.startOffset, head);
    if (local !== undefined) {
      if (local.kind === "function" && local.symbolId !== undefined) {
        const method = resolveReceiverMember(ctx, local.typeName ?? "", member);
        if (method?.status === "resolved") return method;
      }
      if (local.typeName !== undefined && local.typeName.length > 0) {
        return resolveReceiverMember(ctx, local.typeName, member);
      }
      const fallback = allMethodsNamed(ctx, member);
      return {
        status: "ambiguous_candidate",
        resolutionReason: "dynamic_receiver",
        toSymbol: `unresolved:${ctx.normalizedRelPath}#${member}`,
        candidateIds: uniqueSorted(fallback.map((runtime) => runtime.symbol.id)),
      };
    }

    const topLevelHead = (ctx.topLevelByName.get(head) ?? []).filter((runtime) =>
      ["function", "class", "struct", "trait", "interface", "enum", "const"].includes(runtime.symbol.kind),
    );
    if (topLevelHead.length === 1) {
      const headSymbol = (topLevelHead[0] as RuntimeSymbol).symbol;
      const owner = headSymbol.qualifiedName;
      const resolved = resolveReceiverMember(ctx, owner, member);
      if (resolved !== undefined) return resolved.status === "resolved" ? { ...resolved, resolutionReason: "class_scope" } : resolved;
    }

    const importedHead = ctx.importByLocal.get(head) ?? [];
    if (importedHead.length > 0) {
      const targets: Array<{ targetKey: string; ref: ImportBindingRef }> = [];
      for (const ref of importedHead) {
        if (ref.binding.isNamespace) {
          targets.push({ targetKey: importTargetKey(ref.record.moduleKey, member), ref });
        } else {
          targets.push({ targetKey: `${ref.targetKey}.${member}`, ref });
        }
      }
      const distinct = new Map<string, ImportBindingRef>();
      for (const entry of targets) {
        if (!distinct.has(entry.targetKey)) distinct.set(entry.targetKey, entry.ref);
      }
      if (distinct.size === 1) {
        const [targetKey, ref] = [...distinct.entries()][0] as [string, ImportBindingRef];
        return {
          status: "resolved",
          resolutionReason: ref.binding.isNamespace ? "imported_namespace_member" : "imported_receiver_method",
          toSymbol: targetKey,
          candidateIds: [targetKey],
          specifier: ref.record.specifier,
          moduleKey: ref.record.moduleKey,
          importKind: ref.record.importKind,
          importedName: ref.binding.isNamespace ? member : ref.binding.importedName,
          localName: ref.binding.localName,
        };
      }
      const candidateIds = uniqueSorted([...distinct.keys()]);
      return {
        status: "ambiguous_candidate",
        resolutionReason: "multi_target",
        toSymbol: `unresolved:${ctx.normalizedRelPath}#${member}`,
        candidateIds,
      };
    }

    if (LANGUAGE_BUILTINS.has(head)) return undefined;
    const fallback = allMethodsNamed(ctx, member);
    return {
      status: "ambiguous_candidate",
      resolutionReason: "dynamic_receiver",
      toSymbol: `unresolved:${ctx.normalizedRelPath}#${member}`,
      candidateIds: uniqueSorted(fallback.map((runtime) => runtime.symbol.id)),
    };
  }

  const name = call.name;
  const localCallees = localBindings.filter(
    (binding) => binding.name === name && binding.kind === "function" && binding.symbolId !== undefined,
  );
  if (localCallees.length === 1) {
    const symbolId = localCallees[0]!.symbolId as string;
    return { status: "resolved", resolutionReason: "local_scope", toSymbol: symbolId, candidateIds: [symbolId] };
  }
  if (localCallees.length > 1) {
    const candidateIds = uniqueSorted(localCallees.map((binding) => binding.symbolId as string));
    return {
      status: "ambiguous_candidate",
      resolutionReason: "multi_target",
      toSymbol: `unresolved:${ctx.normalizedRelPath}#${name}`,
      candidateIds,
    };
  }

  const shadowing = localBindings
    .filter((binding) => binding.name === name && binding.kind !== "function")
    .sort((left, right) => right.offset - left.offset)[0];
  if (shadowing !== undefined) {
    const outerCandidates: string[] = [];
    for (const ref of ctx.importByLocal.get(name) ?? []) outerCandidates.push(ref.targetKey);
    for (const runtime of ctx.topLevelByName.get(name) ?? []) outerCandidates.push(runtime.symbol.id);
    for (const runtime of ctx.byName.get(name) ?? []) outerCandidates.push(runtime.symbol.id);
    return {
      status: "ambiguous_candidate",
      resolutionReason: "shadowed_local",
      toSymbol: `unresolved:${ctx.normalizedRelPath}#${name}`,
      candidateIds: uniqueSorted(outerCandidates),
    };
  }

  const imported = ctx.importByLocal.get(name) ?? [];
  if (imported.length > 0) {
    const distinct = new Map<string, ImportBindingRef>();
    for (const ref of imported) {
      const targetKey = ref.binding.isNamespace
        ? importTargetKey(ref.record.moduleKey, "*")
        : ref.targetKey;
      if (!distinct.has(targetKey)) distinct.set(targetKey, ref);
    }
    if (distinct.size === 1) {
      const [targetKey, ref] = [...distinct.entries()][0] as [string, ImportBindingRef];
      const aliased = ref.binding.localName !== ref.binding.importedName && !ref.binding.isNamespace;
      return {
        status: "resolved",
        resolutionReason: aliased ? "aliased_import" : ref.binding.isNamespace ? "imported_module" : "imported_symbol",
        toSymbol: targetKey,
        candidateIds: [targetKey],
        specifier: ref.record.specifier,
        moduleKey: ref.record.moduleKey,
        importKind: ref.record.importKind,
        importedName: ref.binding.importedName,
        localName: ref.binding.localName,
      };
    }
    return {
      status: "ambiguous_candidate",
      resolutionReason: "multi_target",
      toSymbol: `unresolved:${ctx.normalizedRelPath}#${name}`,
      candidateIds: uniqueSorted([...distinct.keys()]),
    };
  }

  const callableKinds = new Set(["function", "class", "const", "struct"]);
  const topLevel = (ctx.topLevelByName.get(name) ?? []).filter((runtime) =>
    callableKinds.has(runtime.symbol.kind),
  );
  if (topLevel.length === 1) {
    const symbolId = (topLevel[0] as RuntimeSymbol).symbol.id;
    return { status: "resolved", resolutionReason: "same_file_symbol", toSymbol: symbolId, candidateIds: [symbolId] };
  }
  if (topLevel.length > 1) {
    const candidateIds = uniqueSorted(topLevel.map((runtime) => runtime.symbol.id));
    return {
      status: "ambiguous_candidate",
      resolutionReason: "multi_target",
      toSymbol: `unresolved:${ctx.normalizedRelPath}#${name}`,
      candidateIds,
    };
  }

  const methods = allMethodsNamed(ctx, name);
  if (methods.length > 0) {
    const candidateIds = uniqueSorted(methods.map((runtime) => runtime.symbol.id));
    return {
      status: "ambiguous_candidate",
      resolutionReason: methods.length > 1 ? "multi_target" : "unqualified_member",
      toSymbol: `unresolved:${ctx.normalizedRelPath}#${name}`,
      candidateIds,
    };
  }

  const globImports = ctx.imports.filter((record) => record.bindings.some((binding) => binding.isGlob));
  if (globImports.length > 0) {
    return {
      status: "ambiguous_candidate",
      resolutionReason: ctx.language === "go" ? "dot_import" : "glob_import",
      toSymbol: `unresolved:${ctx.normalizedRelPath}#${name}`,
      candidateIds: uniqueSorted(
        globImports.map((record) => importTargetKey(record.moduleKey, name)),
      ),
    };
  }

  if (LANGUAGE_BUILTINS.has(name)) return undefined;
  return {
    status: "ambiguous_candidate",
    resolutionReason: "unknown_callee",
    toSymbol: `unresolved:${ctx.normalizedRelPath}#${name}`,
    candidateIds: [],
  };
}

function buildEdges(
  index: SourceIndex,
  draft: ExtractionDraft,
  finalizedImports: readonly FinalizedImport[],
  symbols: readonly StableCodeSymbol[],
  filePath: string,
  normalizedRelPath: string,
  language: CodeLanguage,
): StableCodeEdge[] {
  const fileNode = `file:${normalizedRelPath}`;
  const edges: StableCodeEdge[] = [];
  const runtimes: RuntimeSymbol[] = symbols.map((symbol) => {
    const offsets = offsetFromLocator(index, symbol.locator);
    return { symbol, startOffset: offsets.start, endOffset: offsets.end };
  });
  const runtimeById = new Map(runtimes.map((runtime) => [runtime.symbol.id, runtime]));
  const imports = finalizedImports.map((entry) => entry.import);
  const importByLocal = buildImportBindingIndex(imports);

  const byName = new Map<string, RuntimeSymbol[]>();
  const byOwnerName = new Map<string, RuntimeSymbol[]>();
  const topLevelByName = new Map<string, RuntimeSymbol[]>();
  const symbolsByQualifiedName = new Map<string, StableCodeSymbol[]>();
  for (const runtime of runtimes) {
    const { symbol } = runtime;
    const nameList = byName.get(symbol.name) ?? [];
    nameList.push(runtime);
    byName.set(symbol.name, nameList);
    const ownerKey = `${normalizeOwner(symbol.enclosingNamespaceOrClass)}\u0000${symbol.name}`;
    const ownerList = byOwnerName.get(ownerKey) ?? [];
    ownerList.push(runtime);
    byOwnerName.set(ownerKey, ownerList);
    if (symbol.enclosingNamespaceOrClass.length === 0) {
      const topList = topLevelByName.get(symbol.name) ?? [];
      topList.push(runtime);
      topLevelByName.set(symbol.name, topList);
    }
    const qualifiedList = symbolsByQualifiedName.get(symbol.qualifiedName) ?? [];
    qualifiedList.push(symbol);
    symbolsByQualifiedName.set(symbol.qualifiedName, qualifiedList);
  }

  const containerKinds = new Set<CodeSymbolKind>([
    "class", "interface", "struct", "trait", "enum",
  ]);
  for (const symbol of symbols) {
    let parentId = fileNode;
    if (symbol.enclosingNamespaceOrClass.length > 0) {
      const parent = (symbolsByQualifiedName.get(symbol.enclosingNamespaceOrClass) ?? []).find((candidate) =>
        containerKinds.has(candidate.kind),
      );
      if (parent !== undefined) parentId = parent.id;
    }
    edges.push({
      predicate: "DEFINES",
      fromSymbol: parentId,
      toSymbol: symbol.id,
      status: "resolved",
      resolutionReason: "parser_definition",
      filePath,
      line: symbol.startLine,
      startLine: symbol.startLine,
      endLine: symbol.endLine,
      startCol: symbol.startCol,
      endCol: symbol.endCol,
      locator: symbol.locator,
      quote: symbol.quote,
    });
  }

  for (const entry of finalizedImports) {
    const record = entry.import;
    const makeImportEdge = (
      toSymbol: string,
      binding: StableImportBinding | undefined,
    ): StableCodeEdge => ({
      predicate: "IMPORTS",
      fromSymbol: fileNode,
      toSymbol,
      status: "resolved",
      resolutionReason:
        binding === undefined
          ? "module_import"
          : binding.localName !== binding.importedName && !binding.isNamespace && !binding.isGlob
            ? "aliased_import"
            : record.isRelative
              ? "relative_import"
              : "explicit_import",
      filePath,
      line: record.line,
      startLine: record.startLine,
      endLine: record.endLine,
      startCol: record.startCol,
      endCol: record.endCol,
      locator: record.locator,
      quote: record.quote,
      specifier: record.specifier,
      moduleKey: record.moduleKey,
      importKind: record.importKind,
      ...(binding !== undefined
        ? { importedName: binding.importedName, localName: binding.localName }
        : {}),
    });
    if (record.bindings.length === 0) {
      edges.push(makeImportEdge(importTargetKey(record.moduleKey, "*"), undefined));
    } else {
      for (const binding of record.bindings) {
        edges.push(makeImportEdge(importTargetKey(record.moduleKey, binding.importedName), binding));
      }
    }
  }

  const declarationOffsets = new Set(draft.drafts.map((entry) => entry.declarationNameOffset));
  const callSites = collectCallSites(index, declarationOffsets, language);
  const context: EdgeBuilderContext = {
    index,
    filePath,
    normalizedRelPath,
    language,
    fileNode,
    symbols,
    runtimes,
    runtimeById,
    imports,
    importByLocal,
    byName,
    byOwnerName,
    topLevelByName,
    localBindingCache: new Map(),
  };
  for (const call of callSites) {
    const callerRuntime = innermostRuntimeAt(runtimes, call.span.startOffset);
    const fromSymbol = callerRuntime?.symbol.id ?? fileNode;
    const resolved = resolveCallSite(context, call, callerRuntime);
    if (resolved === undefined) continue;
    edges.push({
      predicate: "CALLS",
      fromSymbol,
      toSymbol: resolved.toSymbol,
      status: resolved.status,
      resolutionReason: resolved.resolutionReason,
      ...(resolved.candidateIds !== undefined && resolved.candidateIds.length > 0
        ? { candidateIds: resolved.candidateIds }
        : {}),
      filePath,
      line: call.span.locator.startLine,
      startLine: call.span.locator.startLine,
      endLine: call.span.locator.endLine,
      startCol: call.span.locator.startCol,
      endCol: call.span.locator.endCol,
      locator: call.span.locator,
      quote: call.span.quote,
      ...(resolved.specifier !== undefined ? { specifier: resolved.specifier } : {}),
      ...(resolved.moduleKey !== undefined ? { moduleKey: resolved.moduleKey } : {}),
      ...(resolved.importKind !== undefined ? { importKind: resolved.importKind } : {}),
      ...(resolved.importedName !== undefined ? { importedName: resolved.importedName } : {}),
      ...(resolved.localName !== undefined ? { localName: resolved.localName } : {}),
    });
  }

  const predicateOrder: Record<CodeEdgePredicate, number> = { DEFINES: 0, IMPORTS: 1, CALLS: 2 };
  return edges.sort(
    (left, right) =>
      left.startLine - right.startLine ||
      left.startCol - right.startCol ||
      predicateOrder[left.predicate] - predicateOrder[right.predicate] ||
      left.fromSymbol.localeCompare(right.fromSymbol) ||
      left.toSymbol.localeCompare(right.toSymbol) ||
      left.status.localeCompare(right.status) ||
      left.quote.localeCompare(right.quote),
  );
}

export interface ExtractCodeGraphV2Options {
  language?: CodeLanguage;
}

export function extractCodeGraphV2(
  source: string,
  filePath: string,
  options: ExtractCodeGraphV2Options | CodeLanguage = {},
): StableCodeGraphExtraction {
  const resolvedOptions: ExtractCodeGraphV2Options =
    typeof options === "string" ? { language: options } : options;
  const language =
    resolvedOptions.language !== undefined && resolvedOptions.language !== "unknown"
      ? resolvedOptions.language
      : detectCodeLanguage(filePath);
  const normalizedRelPath = normalizeRelativePath(filePath);
  const normalizedSource = source.replace(/\r\n?/g, "\n");
  if (language === "unknown") {
    return {
      schema: CODE_GRAPH_V2_SCHEMA,
      filePath,
      normalizedRelPath,
      language,
      symbols: [],
      imports: [],
      edges: [],
      warnings: [`Unsupported code language for ${filePath}`],
    };
  }
  const index = new SourceIndex(normalizedSource, language);
  let draft: ExtractionDraft;
  let occurrences: RawImportOccurrence[];
  switch (language) {
    case "typescript":
    case "javascript":
      draft = extractJsSymbols(index);
      occurrences = extractJsImports(index, language, filePath);
      break;
    case "python":
      draft = extractPythonSymbols(index);
      occurrences = extractPythonImports(index, filePath);
      break;
    case "go":
      draft = extractGoSymbols(index);
      occurrences = extractGoImports(index);
      break;
    case "rust":
      draft = extractRustSymbols(index);
      occurrences = extractRustImports(index, filePath);
      break;
    default:
      draft = { drafts: [], containers: [] };
      occurrences = [];
  }
  const symbols = finalizeSymbols(index, draft, filePath, normalizedRelPath, language);
  const finalizedImports = finalizeImports(index, occurrences, language);
  const edges = buildEdges(index, draft, finalizedImports, symbols, filePath, normalizedRelPath, language);
  const warnings: string[] = [];
  if (symbols.length === 0 && index.lines.some((line) => line.trim().length > 0)) {
    warnings.push(`No code symbols detected in ${filePath}`);
  }
  return {
    schema: CODE_GRAPH_V2_SCHEMA,
    filePath,
    normalizedRelPath,
    language,
    symbols,
    imports: finalizedImports.map((entry) => entry.import),
    edges,
    warnings,
  };
}

export const extractStableCodeGraph = extractCodeGraphV2;

// ---------------------------------------------------------------------------
// Symbol impact neighborhood
// ---------------------------------------------------------------------------

export interface SymbolBoundGovernanceDecision {
  decisionId?: string;
  id?: string;
  symbolId?: string;
  symbolNodeId?: string;
  subjectSymbolId?: string;
  targetSymbolId?: string;
  symbolIds?: readonly string[];
  predicate?: string;
  title?: string;
  summary?: string;
  status?: string;
  [key: string]: unknown;
}

export interface SymbolGovernanceDecisionJoin {
  decisionId: string;
  symbolId: string;
  hop: number;
  predicate: string;
  decision: SymbolBoundGovernanceDecision;
}

export interface ImpactNeighborhoodNode {
  nodeId: string;
  hop: number;
  kind: "root" | "symbol" | "file" | "import_target" | "unresolved";
  relation: "root" | "CALLS" | "IMPORTS";
  viaNodeId?: string;
  symbolId?: string;
  filePath?: string;
  name?: string;
  qualifiedName?: string;
  edge?: StableCodeEdge;
}

export interface SymbolImpactNeighborhoodInput {
  symbolId: string;
  graph?: StableCodeGraphExtraction;
  graphs?: readonly StableCodeGraphExtraction[];
  extractions?: readonly StableCodeGraphExtraction[];
  edges?: readonly StableCodeEdge[];
  symbols?: readonly StableCodeSymbol[];
  decisions?: readonly SymbolBoundGovernanceDecision[];
  bindings?: readonly SymbolBoundGovernanceDecision[];
  decisionBindings?: readonly SymbolBoundGovernanceDecision[];
  governanceDecisions?: readonly SymbolBoundGovernanceDecision[];
  maxHops?: number;
  maxNodes?: number;
  includeAmbiguous?: boolean;
}

export interface SymbolImpactNeighborhood {
  rootSymbolId: string;
  maxHops: number;
  hopsReached: number;
  nodes: ImpactNeighborhoodNode[];
  symbolIds: string[];
  impactedSymbolIds: string[];
  files: string[];
  edges: StableCodeEdge[];
  decisions: SymbolGovernanceDecisionJoin[];
  governanceDecisions: SymbolGovernanceDecisionJoin[];
  decisionIds: string[];
  truncated: boolean;
}

function normalizeDecisionSymbolId(value: string): string {
  return value.startsWith("code:symbol:") ? value.slice("code:symbol:".length) : value;
}

function decisionSymbolIds(decision: SymbolBoundGovernanceDecision): string[] {
  const ids: string[] = [];
  for (const field of ["symbolId", "symbolNodeId", "subjectSymbolId", "targetSymbolId"] as const) {
    const value = decision[field];
    if (typeof value === "string" && value.trim().length > 0) ids.push(normalizeDecisionSymbolId(value.trim()));
  }
  if (Array.isArray(decision.symbolIds)) {
    for (const value of decision.symbolIds) {
      if (typeof value === "string" && value.trim().length > 0) ids.push(normalizeDecisionSymbolId(value.trim()));
    }
  }
  return uniqueSorted(ids);
}

function parseImportTarget(target: string): { moduleKey: string; importedName?: string } | undefined {
  if (!target.startsWith("import:")) return undefined;
  const payload = target.slice("import:".length);
  const hash = payload.indexOf("#");
  if (hash < 0) return { moduleKey: payload };
  return { moduleKey: payload.slice(0, hash), importedName: payload.slice(hash + 1) };
}

function computeSymbolImpactNeighborhood(input: SymbolImpactNeighborhoodInput): SymbolImpactNeighborhood;
function computeSymbolImpactNeighborhood(
  symbolId: string,
  graphs: readonly StableCodeGraphExtraction[] | StableCodeGraphExtraction,
  decisions?: readonly SymbolBoundGovernanceDecision[],
  maxHops?: number,
): SymbolImpactNeighborhood;
function computeSymbolImpactNeighborhood(
  inputOrSymbolId: SymbolImpactNeighborhoodInput | string,
  graphsArg?: readonly StableCodeGraphExtraction[] | StableCodeGraphExtraction,
  decisionsArg?: readonly SymbolBoundGovernanceDecision[],
  maxHopsArg?: number,
): SymbolImpactNeighborhood {
  const input: SymbolImpactNeighborhoodInput =
    typeof inputOrSymbolId === "string"
      ? {
          symbolId: inputOrSymbolId,
          graphs: Array.isArray(graphsArg) ? graphsArg : graphsArg !== undefined ? [graphsArg] : [],
          decisions: decisionsArg ?? [],
          maxHops: maxHopsArg,
        }
      : inputOrSymbolId;
  const graphs = [
    ...(input.graphs ?? []),
    ...(input.extractions ?? []),
    ...(input.graph !== undefined ? [input.graph] : []),
  ];
  const allSymbols: StableCodeSymbol[] = [
    ...input.symbols ?? [],
    ...graphs.flatMap((graph) => graph.symbols),
  ];
  const allEdges: StableCodeEdge[] = [
    ...input.edges ?? [],
    ...graphs.flatMap((graph) => graph.edges),
  ];
  const maxHops = Math.min(
    16,
    Math.max(0, Math.floor(input.maxHops !== undefined && Number.isFinite(input.maxHops) ? input.maxHops : 3)),
  );
  const maxNodes = Math.min(
    10_000,
    Math.max(1, Math.floor(input.maxNodes !== undefined && Number.isFinite(input.maxNodes) ? input.maxNodes : 1_000)),
  );
  const includeAmbiguous = input.includeAmbiguous === true;
  const rootSymbolId = normalizeDecisionSymbolId(input.symbolId.trim());

  const symbolById = new Map<string, StableCodeSymbol>();
  for (const symbol of allSymbols) if (!symbolById.has(symbol.id)) symbolById.set(symbol.id, symbol);

  const importTargetToSymbol = new Map<string, string>();
  const symbolImportTargetKeys = new Map<string, string[]>();
  for (const symbol of symbolById.values()) {
    const path = normalizeRelativePath(symbol.normalizedRelPath || symbol.filePath);
    const keys = new Set<string>([
      `import:${path}`,
      `import:${path}#${symbol.name}`,
      `import:${path}#${symbol.qualifiedName}`,
    ]);
    if (symbol.enclosingNamespaceOrClass.length > 0) {
      keys.add(`import:${path}#${symbol.enclosingNamespaceOrClass}`);
      const lastOwner = symbol.enclosingNamespaceOrClass.split(".").pop();
      if (lastOwner) keys.add(`import:${path}#${lastOwner}`);
    }
    symbolImportTargetKeys.set(symbol.id, [...keys]);
    for (const key of keys) {
      if (key.includes("#") && !importTargetToSymbol.has(key)) importTargetToSymbol.set(key, symbol.id);
    }
  }

  const matchesTarget = (nodeId: string, edge: StableCodeEdge): boolean => {
    if (edge.toSymbol === nodeId) return true;
    const nodeSymbol = symbolById.get(nodeId);
    if (nodeSymbol !== undefined) {
      const keys = symbolImportTargetKeys.get(nodeId) ?? [];
      if (keys.includes(edge.toSymbol)) return true;
      const mapped = importTargetToSymbol.get(edge.toSymbol);
      if (mapped === nodeId) return true;
    }
    if (nodeId.startsWith("file:")) {
      const path = normalizeRelativePath(nodeId.slice("file:".length));
      const parsed = parseImportTarget(edge.toSymbol);
      if (parsed !== undefined && normalizeRelativePath(parsed.moduleKey) === path) return true;
    }
    if (nodeId.startsWith("import:")) {
      return edge.toSymbol === nodeId || edge.toSymbol.startsWith(`${nodeId}.`);
    }
    return false;
  };

  const traversableEdges = allEdges.filter(
    (edge) =>
      (edge.predicate === "CALLS" || edge.predicate === "IMPORTS") &&
      (edge.status === "resolved" || includeAmbiguous),
  );

  const visited = new Map<
    string,
    {
      hop: number;
      relation: "root" | "CALLS" | "IMPORTS";
      viaNodeId?: string;
      edge?: StableCodeEdge;
    }
  >();
  visited.set(rootSymbolId, { hop: 0, relation: "root" });
  let frontier = [rootSymbolId];
  let truncated = false;
  let hopsReached = 0;
  const traversedEdges = new Map<string, StableCodeEdge>();
  const edgeKey = (edge: StableCodeEdge): string =>
    `${edge.predicate}\u0000${edge.fromSymbol}\u0000${edge.toSymbol}\u0000${edge.filePath}\u0000${edge.startLine}:${edge.startCol}:${edge.endLine}:${edge.endCol}`;

  for (let hop = 1; hop <= maxHops && frontier.length > 0; hop += 1) {
    const nextFrontier: string[] = [];
    for (const nodeId of frontier) {
      for (const edge of traversableEdges) {
        if (!matchesTarget(nodeId, edge)) continue;
        traversedEdges.set(edgeKey(edge), edge);
        const sourceNode = edge.fromSymbol;
        if (visited.has(sourceNode)) continue;
        if (visited.size >= maxNodes) {
          truncated = true;
          continue;
        }
        visited.set(sourceNode, {
          hop,
          relation: edge.predicate as "CALLS" | "IMPORTS",
          viaNodeId: nodeId,
          edge,
        });
        hopsReached = Math.max(hopsReached, hop);
        nextFrontier.push(sourceNode);
      }
    }
    frontier = nextFrontier;
  }

  const nodeKind = (nodeId: string): ImpactNeighborhoodNode["kind"] => {
    if (nodeId === rootSymbolId) return "root";
    if (nodeId.startsWith("file:")) return "file";
    if (nodeId.startsWith("import:")) return "import_target";
    if (nodeId.startsWith("unresolved:")) return "unresolved";
    return symbolById.has(nodeId) ? "symbol" : "symbol";
  };

  const nodes: ImpactNeighborhoodNode[] = [];
  const files = new Set<string>();
  const symbolIds: string[] = [];
  for (const [nodeId, info] of visited.entries()) {
    const kind = nodeKind(nodeId);
    const symbol = symbolById.get(nodeId);
    const node: ImpactNeighborhoodNode = {
      nodeId,
      hop: info.hop,
      kind,
      relation: info.relation,
      ...(info.viaNodeId !== undefined ? { viaNodeId: info.viaNodeId } : {}),
      ...(info.edge !== undefined ? { edge: info.edge } : {}),
    };
    if (symbol !== undefined) {
      node.symbolId = symbol.id;
      node.filePath = symbol.filePath;
      node.name = symbol.name;
      node.qualifiedName = symbol.qualifiedName;
      files.add(normalizeRelativePath(symbol.normalizedRelPath || symbol.filePath));
      symbolIds.push(symbol.id);
    } else if (nodeId.startsWith("file:")) {
      const path = normalizeRelativePath(nodeId.slice("file:".length));
      node.filePath = path;
      files.add(path);
    } else if (nodeId.startsWith("import:")) {
      const parsed = parseImportTarget(nodeId);
      if (parsed !== undefined) {
        node.filePath = parsed.moduleKey;
        files.add(normalizeRelativePath(parsed.moduleKey));
      }
    } else if (!nodeId.startsWith("unresolved:")) {
      symbolIds.push(nodeId);
    }
    nodes.push(node);
  }
  if (!symbolIds.includes(rootSymbolId)) symbolIds.push(rootSymbolId);
  nodes.sort((left, right) => left.hop - right.hop || left.nodeId.localeCompare(right.nodeId));
  const sortedSymbolIds = uniqueSorted(symbolIds);
  const impactedSymbolIds = sortedSymbolIds.filter((id) => id !== rootSymbolId);
  const visitedSymbolSet = new Set(sortedSymbolIds);

  const decisionsInput = [
    ...(input.decisions ?? []),
    ...(input.bindings ?? []),
    ...(input.decisionBindings ?? []),
    ...(input.governanceDecisions ?? []),
  ];
  const joinedDecisions: SymbolGovernanceDecisionJoin[] = [];
  const seenDecisions = new Set<string>();
  for (const decision of decisionsInput) {
    const predicate = typeof decision.predicate === "string" && decision.predicate.trim().length > 0
      ? decision.predicate.trim()
      : "governed_by";
    const decisionId =
      (typeof decision.decisionId === "string" && decision.decisionId.trim()) ||
      (typeof decision.id === "string" && decision.id.trim()) ||
      `decision:${joinedDecisions.length}`;
    for (const boundSymbolId of decisionSymbolIds(decision)) {
      if (!visitedSymbolSet.has(boundSymbolId)) continue;
      const key = `${decisionId}\u0000${boundSymbolId}\u0000${predicate}`;
      if (seenDecisions.has(key)) continue;
      seenDecisions.add(key);
      const hop = visited.get(boundSymbolId)?.hop ?? 0;
      joinedDecisions.push({
        decisionId: decisionId as string,
        symbolId: boundSymbolId,
        hop,
        predicate,
        decision,
      });
    }
  }
  joinedDecisions.sort(
    (left, right) =>
      left.hop - right.hop ||
      left.decisionId.localeCompare(right.decisionId) ||
      left.symbolId.localeCompare(right.symbolId) ||
      left.predicate.localeCompare(right.predicate),
  );

  const sortedEdges = [...traversedEdges.values()].sort(
    (left, right) =>
      left.startLine - right.startLine ||
      left.startCol - right.startCol ||
      left.predicate.localeCompare(right.predicate) ||
      left.fromSymbol.localeCompare(right.fromSymbol) ||
      left.toSymbol.localeCompare(right.toSymbol),
  );

  return {
    rootSymbolId,
    maxHops,
    hopsReached,
    nodes,
    symbolIds: sortedSymbolIds,
    impactedSymbolIds,
    files: [...files].sort((left, right) => left.localeCompare(right)),
    edges: sortedEdges,
    decisions: joinedDecisions,
    governanceDecisions: joinedDecisions,
    decisionIds: uniqueSorted(joinedDecisions.map((entry) => entry.decisionId)),
    truncated,
  };
}

export { computeSymbolImpactNeighborhood };
