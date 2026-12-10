/**
 * Deterministic zero-LLM code-as-graph extraction.
 *
 * `extractCodeGraph()` turns a source file into CODE symbols, imports and
 * edges without invoking a language server, native binary or model. Comments
 * and string literals are replaced by spaces (newlines preserved) before any
 * pattern runs, so commented-out declarations never become phantom symbols and
 * every reported line number is the exact 1-based source line.
 *
 * Symbol ids are `sha256(filePath:kind:name:startLine)`, which makes replay
 * byte-identical and lets the ingest pipeline diff code structure across syncs.
 */

import { createHash } from "node:crypto";

export type CodeLanguage = "typescript" | "javascript" | "python" | "go" | "rust" | "unknown";

export type CodeSymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "struct"
  | "trait"
  | "enum"
  | "method"
  | "const";

export type CodeEdgePredicate = "DEFINES" | "IMPORTS" | "CALLS";

export interface CodeSymbol {
  /** `sha256(filePath:kind:name:startLine)` — stable across replays. */
  id: string;
  name: string;
  kind: CodeSymbolKind;
  exported: boolean;
  filePath: string;
  /** 1-based line of the declaration. */
  startLine: number;
  /** 1-based line of the declaration's closing brace (or the declaration). */
  endLine: number;
  /** Trimmed declaration header. */
  signature: string;
}

export interface CodeImport {
  /** Module specifier as written, e.g. `./config`, `node:fs`, `crate::x`. */
  specifier: string;
  /** Local names introduced by the import (call-resolution targets). */
  symbols: string[];
  /** 1-based line of the import statement. */
  line: number;
  isRelative: boolean;
}

export interface CodeEdge {
  /** Symbol id, or `file:<path>` for the module node. */
  fromSymbol: string;
  /** Symbol id, or `<specifier>#<name>` for an imported callee. */
  toSymbol: string;
  predicate: CodeEdgePredicate;
  filePath: string;
  line: number;
}

export interface CodeGraphExtraction {
  filePath: string;
  language: CodeLanguage;
  symbols: CodeSymbol[];
  imports: CodeImport[];
  edges: CodeEdge[];
  warnings: string[];
}

const EXTENSION_LANGUAGES: Record<string, CodeLanguage> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  go: "go",
  rs: "rust",
};

/** Extensions the code loader claims. */
export const CODE_EXTENSIONS: readonly string[] = Object.keys(EXTENSION_LANGUAGES);

const MIME_LANGUAGES: Record<string, CodeLanguage> = {
  "text/typescript": "typescript",
  "application/typescript": "typescript",
  "application/x-typescript": "typescript",
  "text/javascript": "javascript",
  "application/javascript": "javascript",
  "application/x-javascript": "javascript",
  "text/x-python": "python",
  "application/x-python": "python",
  "text/x-python3": "python",
  "text/x-go": "go",
  "application/x-go": "go",
  "text/x-rust": "rust",
  "text/rust": "rust",
  "application/x-rust": "rust",
};

/** Detect a code language from the filename, falling back to a MIME type. */
export function detectCodeLanguage(filePath: string, mimeType?: string): CodeLanguage {
  const match = /\.([A-Za-z0-9]+)$/.exec(filePath);
  if (match) {
    const language = EXTENSION_LANGUAGES[(match[1] as string).toLowerCase()];
    if (language !== undefined) return language;
  }
  if (mimeType !== undefined) {
    const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
    const language = MIME_LANGUAGES[normalized];
    if (language !== undefined) return language;
  }
  return "unknown";
}

function symbolId(filePath: string, kind: CodeSymbolKind, name: string, startLine: number): string {
  return createHash("sha256").update(`${filePath}:${kind}:${name}:${startLine}`).digest("hex");
}

function computeLineStarts(source: string): number[] {
  const starts: number[] = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function lineAtIndex(starts: readonly number[], index: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((starts[middle] as number) <= index) low = middle;
    else high = middle - 1;
  }
  return low + 1;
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

/** Mask `//`, `/* *​/`, strings, template literals and regex literals. */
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

/** Mask Go line/block comments, interpreted raw strings and rune literals. */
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

/** Mask Rust comments (nested blocks), strings, raw strings and char literals. */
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
    if (
      (char === "r" || char === "b") &&
      (index === 0 || !/[A-Za-z0-9_]/.test(source[index - 1] as string))
    ) {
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
      const escaped = source[index + 1] === "\\";
      if (escaped) {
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

/** Mask Python `#` comments and single/triple quoted strings. */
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
        if (marker === char && source[index] === "\\") {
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

function parenBalance(line: string): number {
  let depth = 0;
  for (const char of line) {
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
  }
  return depth;
}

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

interface BodySearchOptions {
  allowLookahead?: boolean;
  maxLookahead?: number;
  /** `function` skips parameter lists and return types; `container` skips generics. */
  mode?: "function" | "container";
}

const HEADER_DECLARATION_RE =
  /^(?:export|import|const|let|var|function|class|interface|type|enum|declare|async|pub|fn|func|struct|impl|trait|use|mod|package|def|from|static|return)\b/;

/** First `count` non-whitespace characters at or after `from`, bounded by `to`. */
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

/** Skip a balanced `open`..`close` pair; returns the index just past `close`. */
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

/**
 * Locate the opening `{` of a declaration body.
 *
 * Function mode skips the balanced parameter list (including destructured
 * `{...}` and Go `struct{...}` params), then skips return-type annotations —
 * `(...)`, `[...]`, `<...>` and `{...}` type literals — before picking the
 * body `{`. A `{` whose matching `}` is followed by another `{` or by `=>` is
 * a type literal, not the body. Container mode skips generic `<...>` groups
 * (including `{ a: 1 }` defaults) before the class/struct/trait body.
 */
function findBodyOpen(
  masked: string,
  starts: readonly number[],
  lineIndex: number,
  options: BodySearchOptions = {},
): number | undefined {
  const lineStart = starts[lineIndex] ?? 0;
  const allowLookahead = options.allowLookahead ?? false;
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
      if (angleDepth === 0 && bracketDepth === 0 && lineStartsDeclaration(masked, index)) {
        return undefined;
      }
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
        firstPeek === "{" ||
        firstPeek === "|" ||
        firstPeek === "&" ||
        firstPeek === "[" ||
        firstPeek === ">" ||
        firstPeek === "?" ||
        peek.startsWith("=>");
      if (typeContinuation) {
        index = close;
        continue;
      }
      return index;
    }
  }
  return undefined;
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

function truncateSignature(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > 240 ? `${trimmed.slice(0, 239)}…` : trimmed;
}

interface SymbolDraft {
  name: string;
  kind: CodeSymbolKind;
  exported: boolean;
  startLine: number;
  endLine: number;
  signature: string;
  ownerName?: string;
}

const JS_METHOD_MODIFIERS = "(?:(?:public|private|protected|static|readonly|async|abstract|override|declare|get|set)\\s+)*";

const JS_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "typeof", "new", "delete", "void", "do", "else",
  "case", "throw", "in", "of", "with", "yield", "await", "super", "this", "import", "export",
  "function", "class", "interface", "type", "enum", "const", "let", "var", "async", "get", "set",
  "static", "public", "private", "protected", "readonly", "abstract", "override", "declare", "default",
]);

function extractJsSymbols(
  lines: readonly string[],
  maskedLines: readonly string[],
  masked: string,
  starts: readonly number[],
  depths: readonly number[],
): SymbolDraft[] {
  const drafts: SymbolDraft[] = [];
  const containers: Array<{ startLine: number; endLine: number; bodyDepth: number; name: string }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const maskedLine = maskedLines[index] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = index + 1;
    const exported = /^\s*export\b/.test(maskedLine);
    const signature = truncateSignature(lines[index] ?? "");

    let kind: CodeSymbolKind | undefined;
    let name: string | undefined;
    let allowLookahead = false;
    let container = false;
    let match: RegExpExecArray | null;

    if ((match = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "class";
      name = match[1];
      allowLookahead = true;
      container = true;
    } else if ((match = /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "interface";
      name = match[1];
      allowLookahead = true;
      container = true;
    } else if ((match = /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/.exec(maskedLine))) {
      kind = "type";
      name = match[1];
      allowLookahead = true;
    } else if ((match = /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "enum";
      name = match[1];
      allowLookahead = true;
      container = true;
    } else if ((match = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "function";
      name = match[1];
      allowLookahead = parenBalance(maskedLine) > 0;
    } else if ((match = /^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(maskedLine))) {
      kind = "const";
      name = match[1];
      allowLookahead = /=>/.test(maskedLine) || parenBalance(maskedLine) > 0;
    }
    if (kind === undefined || name === undefined) continue;
    if (kind === "const" && (depths[index] ?? 0) !== 0) continue;

    const mode =
      kind === "class" || kind === "interface" || kind === "enum" || kind === "type"
        ? "container"
        : "function";
    const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode });
    const close = open === undefined ? -1 : findMatchingBrace(masked, open);
    const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
    drafts.push({ name, kind, exported, startLine: lineNo, endLine, signature });
    if (container) {
      containers.push({ startLine: lineNo, endLine, bodyDepth: (depths[index] ?? 0) + 1, name });
    }
  }

  const methodRe = new RegExp(
    `^\\s*${JS_METHOD_MODIFIERS}\\*?\\s*([A-Za-z_$][\\w$]*)\\s*(?:<[^>{}]*>)?\\s*\\(`,
  );
  for (let index = 0; index < lines.length; index += 1) {
    const maskedLine = maskedLines[index] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = index + 1;
    const depth = depths[index] ?? 0;
    const container = containers.find(
      (candidate) => lineNo > candidate.startLine && lineNo <= candidate.endLine && depth === candidate.bodyDepth,
    );
    if (container === undefined) continue;
    const match = methodRe.exec(maskedLine);
    if (!match) continue;
    const name = match[1] as string;
    if (JS_KEYWORDS.has(name)) continue;
    const allowLookahead = parenBalance(maskedLine) > 0 || /=>\s*$/.test(maskedLine);
    const open = findBodyOpen(masked, starts, index, {
      allowLookahead: true,
      mode: "function",
    });
    const close = open === undefined ? -1 : findMatchingBrace(masked, open);
    const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
    drafts.push({
      name,
      kind: "method",
      exported: false,
      startLine: lineNo,
      endLine,
      signature: truncateSignature(lines[index] ?? ""),
      ownerName: container.name,
    });
  }

  return drafts;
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

/**
 * 0-based index of the line carrying a Python declaration's terminating
 * top-level `:`. Tracks `(`/`[`/`{` depth across lines so Black-style
 * multi-line signatures (`def wide(\n a,\n b,\n):`) are understood before the
 * indentation dedent rule runs.
 */
function pythonHeaderEndIndex(maskedLines: readonly string[], startIndex: number): number {
  let depth = 0;
  for (let index = startIndex; index < maskedLines.length; index += 1) {
    const line = maskedLines[index] ?? "";
    for (const char of line) {
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
      else if (char === ":" && depth === 0) return index;
    }
    if (depth === 0 && index > startIndex) return index;
  }
  return startIndex;
}

interface PythonDecl {
  name: string;
  kind: "class" | "function";
  line: number;
  indent: number;
  endLine: number;
  signature: string;
  exported: boolean;
}

function extractPythonSymbols(
  lines: readonly string[],
  maskedLines: readonly string[],
): SymbolDraft[] {
  const declarations: PythonDecl[] = [];
  const constDrafts: SymbolDraft[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const maskedLine = maskedLines[index] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = index + 1;
    const indent = indentWidth(maskedLine);
    const signature = truncateSignature(lines[index] ?? "");
    let match: RegExpExecArray | null;

    if ((match = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(maskedLine))) {
      const name = match[1] as string;
      declarations.push({
        name,
        kind: "function",
        line: lineNo,
        indent,
        endLine: lineNo,
        signature,
        exported: !name.startsWith("_"),
      });
      continue;
    }
    if ((match = /^\s*class\s+([A-Za-z_]\w*)\s*[(:]/.exec(maskedLine))) {
      const name = match[1] as string;
      declarations.push({
        name,
        kind: "class",
        line: lineNo,
        indent,
        endLine: lineNo,
        signature,
        exported: !name.startsWith("_"),
      });
      continue;
    }
    if (indent === 0) {
      const assignment = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=/.exec(maskedLine);
      if (assignment) {
        const name = assignment[1] as string;
        if (name === "if" || name === "while" || name === "with" || name === "return") continue;
        constDrafts.push({
          name,
          kind: "const",
          exported: !name.startsWith("_"),
          startLine: lineNo,
          endLine: lineNo,
          signature,
        });
      }
    }
  }

  for (const declaration of declarations) {
    const headerEnd = pythonHeaderEndIndex(maskedLines, declaration.line - 1);
    let endIndex = headerEnd;
    for (let index = headerEnd + 1; index < lines.length; index += 1) {
      const maskedLine = maskedLines[index] ?? "";
      if (maskedLine.trim().length === 0) continue;
      if (indentWidth(maskedLine) > declaration.indent) {
        endIndex = index;
        continue;
      }
      break;
    }
    declaration.endLine = endIndex + 1;
  }

  const drafts: SymbolDraft[] = [];
  for (const declaration of declarations) {
    let owner: PythonDecl | undefined;
    for (const candidate of declarations) {
      if (candidate === declaration) continue;
      if (candidate.line >= declaration.line) continue;
      if (candidate.endLine < declaration.line) continue;
      if (candidate.indent >= declaration.indent) continue;
      if (owner === undefined || candidate.indent > owner.indent) owner = candidate;
    }
    if (declaration.kind === "class") {
      drafts.push({
        name: declaration.name,
        kind: "class",
        exported: declaration.exported,
        startLine: declaration.line,
        endLine: declaration.endLine,
        signature: declaration.signature,
      });
      continue;
    }
    drafts.push({
      name: declaration.name,
      kind: owner?.kind === "class" ? "method" : "function",
      exported: owner === undefined ? declaration.exported : false,
      startLine: declaration.line,
      endLine: declaration.endLine,
      signature: declaration.signature,
      ...(owner?.kind === "class" ? { ownerName: owner.name } : {}),
    });
  }
  return [...drafts, ...constDrafts];
}

function goExported(name: string): boolean {
  const first = name[0] ?? "";
  return first !== first.toLowerCase() && first === first.toUpperCase();
}

function extractGoSymbols(
  lines: readonly string[],
  maskedLines: readonly string[],
  masked: string,
  starts: readonly number[],
): SymbolDraft[] {
  const drafts: SymbolDraft[] = [];
  let constBlock = false;
  let varBlock = false;

  for (let index = 0; index < lines.length; index += 1) {
    const maskedLine = maskedLines[index] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = index + 1;
    const signature = truncateSignature(lines[index] ?? "");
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
          startLine: lineNo,
          endLine: lineNo,
          signature,
        });
      }
      continue;
    }
    if ((match = /^\s*func\s*\(([^)]*)\)\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(maskedLine))) {
      const receiver =
        (match[1] as string)
          .trim()
          .split(/\s+/)
          .pop()
          ?.replace(/^\*/, "")
          .replace(/\[.*$/, "") ?? "";
      const name = match[2] as string;
      const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "function" });
      const close = open === undefined ? -1 : findMatchingBrace(masked, open);
      const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
      drafts.push({
        name,
        kind: "method",
        exported: goExported(name),
        startLine: lineNo,
        endLine,
        signature,
        ...(receiver.length > 0 ? { ownerName: receiver } : {}),
      });
      continue;
    }
    if ((match = /^\s*func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "function" });
      const close = open === undefined ? -1 : findMatchingBrace(masked, open);
      const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
      drafts.push({ name, kind: "function", exported: goExported(name), startLine: lineNo, endLine, signature });
      continue;
    }
    if ((match = /^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+struct\b/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(masked, open);
      const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
      drafts.push({ name, kind: "struct", exported: goExported(name), startLine: lineNo, endLine, signature });
      continue;
    }
    if ((match = /^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+interface\b/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(masked, open);
      const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
      drafts.push({ name, kind: "interface", exported: goExported(name), startLine: lineNo, endLine, signature });
      continue;
    }
    if ((match = /^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*=/.exec(maskedLine))) {
      const name = match[1] as string;
      drafts.push({ name, kind: "type", exported: goExported(name), startLine: lineNo, endLine: lineNo, signature });
      continue;
    }
    if ((match = /^\s*const\s+([A-Za-z_]\w*)/.exec(maskedLine))) {
      const name = match[1] as string;
      drafts.push({ name, kind: "const", exported: goExported(name), startLine: lineNo, endLine: lineNo, signature });
    }
  }
  return drafts;
}

function rustExported(maskedLine: string): boolean {
  return /^\s*pub\b/.test(maskedLine);
}

function extractRustSymbols(
  lines: readonly string[],
  maskedLines: readonly string[],
  masked: string,
  starts: readonly number[],
  depths: readonly number[],
): SymbolDraft[] {
  const drafts: SymbolDraft[] = [];
  const containers: Array<{ startLine: number; endLine: number; bodyDepth: number; name: string }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const maskedLine = maskedLines[index] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = index + 1;
    const signature = truncateSignature(lines[index] ?? "");
    const exported = rustExported(maskedLine);
    let match: RegExpExecArray | null;
    let container = false;

    const implHeader = maskedLine.replace(/<[^<>]*>/g, "");
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl\b\s+(?:[A-Za-z_]\w*::)*([A-Za-z_]\w*)/.exec(implHeader))) {
      const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "container" });
      if (open !== undefined) {
        const close = findMatchingBrace(masked, open);
        const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
        containers.push({ startLine: lineNo, endLine, bodyDepth: (depths[index] ?? 0) + 1, name: match[1] as string });
      }
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(masked, open);
      const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
      drafts.push({ name, kind: "trait", exported, startLine: lineNo, endLine, signature });
      containers.push({ startLine: lineNo, endLine, bodyDepth: (depths[index] ?? 0) + 1, name });
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(masked, open);
      const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
      drafts.push({ name, kind: "struct", exported, startLine: lineNo, endLine, signature });
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/.exec(maskedLine))) {
      const name = match[1] as string;
      const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "container" });
      const close = open === undefined ? -1 : findMatchingBrace(masked, open);
      const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
      drafts.push({ name, kind: "enum", exported, startLine: lineNo, endLine, signature });
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)\s*(?:<[^=]*>)?\s*=/.exec(maskedLine))) {
      const name = match[1] as string;
      drafts.push({ name, kind: "type", exported, startLine: lineNo, endLine: lineNo, signature });
      continue;
    }
    if (
      (match = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)/.exec(maskedLine))
    ) {
      const name = match[1] as string;
      drafts.push({ name, kind: "const", exported, startLine: lineNo, endLine: lineNo, signature });
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/.exec(maskedLine))) {
      if (containers.some((candidate) => lineNo > candidate.startLine && lineNo <= candidate.endLine)) continue;
      const name = match[1] as string;
      const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "function" });
      const close = open === undefined ? -1 : findMatchingBrace(masked, open);
      const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
      drafts.push({ name, kind: "function", exported, startLine: lineNo, endLine, signature });
    }
  }

  const methodRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/;
  for (let index = 0; index < lines.length; index += 1) {
    const maskedLine = maskedLines[index] ?? "";
    if (maskedLine.trim().length === 0) continue;
    const lineNo = index + 1;
    const depth = depths[index] ?? 0;
    const container = containers.find(
      (candidate) => lineNo > candidate.startLine && lineNo <= candidate.endLine && depth === candidate.bodyDepth,
    );
    if (container === undefined) continue;
    const match = methodRe.exec(maskedLine);
    if (!match) continue;
    const name = match[1] as string;
    if (name === container.name) continue;
    const open = findBodyOpen(masked, starts, index, { allowLookahead: true, mode: "function" });
    const close = open === undefined ? -1 : findMatchingBrace(masked, open);
    const endLine = close === -1 ? lineNo : Math.max(lineNo, lineAtIndex(starts, close));
    drafts.push({
      name,
      kind: "method",
      exported: rustExported(maskedLine),
      startLine: lineNo,
      endLine,
      signature: truncateSignature(lines[index] ?? ""),
      ownerName: container.name,
    });
  }

  return drafts;
}

interface ImportOccurrence {
  specifier: string;
  symbols: string[];
  line: number;
}

function importOf(specifier: string, symbols: readonly string[], line: number, language: CodeLanguage): CodeImport {
  let relative = false;
  if (language === "typescript" || language === "javascript" || language === "python") {
    relative = specifier.startsWith(".");
  } else if (language === "rust") {
    relative = /^(?:crate|super|self)(?:::|$)/.test(specifier);
  }
  const unique: string[] = [];
  for (const symbol of symbols) {
    if (symbol.length > 0 && symbol !== "*" && !unique.includes(symbol)) unique.push(symbol);
  }
  return { specifier, symbols: unique, line, isRelative: relative };
}

function parseJsImportClause(clause: string): string[] {
  const symbols: string[] = [];
  let rest = clause.trim();
  const brace = rest.indexOf("{");
  if (brace > 0) {
    const head = rest.slice(0, brace).replace(/,$/, "").trim();
    if (head.length > 0 && head !== "type") {
      if (head.startsWith("*")) {
        const namespace = /as\s+([A-Za-z_$][\w$]*)/.exec(head);
        if (namespace) symbols.push(namespace[1] as string);
      } else {
        symbols.push("default");
      }
    }
    rest = rest.slice(brace);
  }
  const named = /\{([^}]*)\}/.exec(rest);
  if (named) {
    for (const entry of (named[1] as string).split(",")) {
      const token = entry.trim();
      if (token.length === 0 || token.startsWith("type ")) continue;
      const names = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(token);
      if (names) symbols.push((names[2] as string | undefined) ?? (names[1] as string));
    }
  } else if (symbols.length === 0) {
    const namespace = /^\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(rest.trim());
    if (namespace) symbols.push(namespace[1] as string);
    else if (/^[A-Za-z_$][\w$]*$/.test(rest.trim())) symbols.push(rest.trim());
  }
  return symbols;
}

const JS_IMPORT_START_RE = /^\s*import\b/;
const JS_EXPORT_FROM_START_RE = /^\s*export\s+(?:type\s+)?[{*]/;

function extractJsImports(lines: readonly string[], maskedLines: readonly string[]): ImportOccurrence[] {
  const imports: ImportOccurrence[] = [];
  const pushFromStatement = (statement: string, line: number): void => {
    const from = /^\s*(?:import|export)\s+(?:type\s+)?(.+?)\s+from\s+["']([^"']+)["']/.exec(statement);
    if (from) {
      imports.push({
        specifier: from[2] as string,
        symbols: parseJsImportClause(from[1] as string),
        line,
      });
      return;
    }
    const sideEffect = /^\s*import\s+["']([^"']+)["']/.exec(statement);
    if (sideEffect) {
      imports.push({ specifier: sideEffect[1] as string, symbols: [], line });
      return;
    }
    const dynamic = /(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/.exec(statement);
    if (dynamic) imports.push({ specifier: dynamic[1] as string, symbols: [], line });
  };

  for (let index = 0; index < lines.length; index += 1) {
    if ((maskedLines[index] ?? "").trim().length === 0) continue;
    const firstLine = lines[index] ?? "";
    const startLine = index + 1;

    if (
      (JS_IMPORT_START_RE.test(firstLine) && !/^\s*import\s*[.(]/.test(firstLine)) ||
      JS_EXPORT_FROM_START_RE.test(firstLine)
    ) {
      let statement = firstLine.trimEnd();
      let cursor = index;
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
      index = cursor;
      pushFromStatement(statement, startLine);
      continue;
    }
    pushFromStatement(firstLine, startLine);
  }
  return imports;
}

function parsePythonImportNames(text: string): string[] {
  return text
    .replace(/[()]/g, " ")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .flatMap((entry) => {
      const names = /^(\*|[A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/.exec(entry);
      if (!names) return [] as string[];
      return [(names[2] as string | undefined) ?? (names[1] as string)];
    });
}

function extractPythonImports(lines: readonly string[], maskedLines: readonly string[]): ImportOccurrence[] {
  const imports: ImportOccurrence[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if ((maskedLines[index] ?? "").trim().length === 0) continue;
    const line = lines[index] ?? "";
    const startLine = index + 1;
    const from = /^\s*from\s+(\.*[\w.]*)\s+import\s*(.*)$/.exec(line);
    if (from) {
      let tail = from[2] as string;
      let cursor = index;
      const unbalanced = (): boolean => {
        let depth = 0;
        for (const char of tail) {
          if (char === "(" || char === "[" || char === "{") depth += 1;
          else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
        }
        return depth > 0;
      };
      while (unbalanced() && cursor + 1 < lines.length && cursor - index < 40) {
        cursor += 1;
        if ((maskedLines[cursor] ?? "").trim().length === 0) continue;
        tail += ` ${(lines[cursor] ?? "").trim()}`;
      }
      index = cursor;
      imports.push({
        specifier: from[1] as string,
        symbols: parsePythonImportNames(tail),
        line: startLine,
      });
      continue;
    }
    const direct = /^\s*import\s+(.+?)\s*$/.exec(line);
    if (direct) {
      for (const entry of (direct[1] as string).split(",")) {
        const names = /^\s*([\w.]+)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(entry);
        if (!names) continue;
        imports.push({
          specifier: names[1] as string,
          symbols: names[2] === undefined ? [] : [names[2] as string],
          line: startLine,
        });
      }
    }
  }
  return imports;
}

function extractGoImports(lines: readonly string[], maskedLines: readonly string[]): ImportOccurrence[] {
  const imports: ImportOccurrence[] = [];
  const entryRe = /^\s*(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/;
  const goAliasSymbols = (path: string, alias: string | undefined): string[] => {
    if (alias === "_" || alias === ".") return [];
    if (alias !== undefined) return [alias];
    const last = (path.split("/").pop() ?? path).replace(/[^\w]/g, "");
    return last.length > 0 ? [last] : [];
  };
  let block = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (block) {
      if (/^\s*\)\s*$/.test(line)) {
        block = false;
        continue;
      }
      const entry = entryRe.exec(line);
      if (entry) {
        const path = entry[2] as string;
        imports.push({ specifier: path, symbols: goAliasSymbols(path, entry[1]), line: index + 1 });
      }
      continue;
    }
    if ((maskedLines[index] ?? "").trim().length === 0) continue;
    if (/^\s*import\s*\(\s*$/.test(line)) {
      block = true;
      continue;
    }
    const single = /^\s*import\s+(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/.exec(line);
    if (single) {
      const path = single[2] as string;
      imports.push({ specifier: path, symbols: goAliasSymbols(path, single[1]), line: index + 1 });
    }
  }
  return imports;
}

function parseRustUseClause(clause: string): { specifier: string; symbols: string[] } | undefined {
  const trimmed = clause.trim().replace(/;\s*$/, "").trim();
  if (trimmed.length === 0) return undefined;
  const brace = trimmed.indexOf("{");
  if (brace >= 0) {
    const close = trimmed.lastIndexOf("}");
    const base = trimmed
      .slice(0, brace)
      .replace(/::\s*$/, "")
      .trim();
    const inner = close > brace ? trimmed.slice(brace + 1, close) : "";
    const symbols = inner
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && entry !== "*")
      .map((entry) => {
        const last = entry.split("::").pop() ?? entry;
        const alias = /\s+as\s+([A-Za-z_]\w*)$/.exec(last);
        return alias ? (alias[1] as string) : last;
      });
    return { specifier: base, symbols };
  }
  const aliasMatch = /^(.*?)\s+as\s+([A-Za-z_]\w*)$/.exec(trimmed);
  const path = (aliasMatch ? (aliasMatch[1] as string) : trimmed).trim();
  const last = path.split("::").pop() ?? path;
  if (path.length === 0 || last === "*") return { specifier: path, symbols: [] };
  return { specifier: path, symbols: [aliasMatch ? (aliasMatch[2] as string) : last] };
}

const RUST_USE_START_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+/;

function extractRustImports(maskedLines: readonly string[]): ImportOccurrence[] {
  const imports: ImportOccurrence[] = [];
  for (let index = 0; index < maskedLines.length; index += 1) {
    const line = maskedLines[index] ?? "";
    if (line.trim().length === 0) continue;
    if (!RUST_USE_START_RE.test(line)) continue;
    const startLine = index + 1;
    let statement = line.trim();
    let cursor = index;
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
    index = cursor;
    const match = /^(?:pub(?:\([^)]*\))?\s+)?use\s+([\s\S]+?);?$/.exec(statement);
    if (!match) continue;
    const parsed = parseRustUseClause(match[1] as string);
    if (parsed) imports.push({ ...parsed, line: startLine });
  }
  return imports;
}

const CALL_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "function", "typeof", "instanceof", "delete",
  "void", "do", "else", "case", "throw", "in", "of", "with", "yield", "await", "super", "this",
  "fn", "func", "def", "class", "struct", "enum", "trait", "impl", "match", "loop", "let", "mut",
  "pub", "use", "mod", "const", "static", "assert", "print", "println", "len", "range",
  "require", "import", "export",
]);

const SELECTOR_RE = /([A-Za-z_$][\w$]*)\s*::\s*([A-Za-z_$][\w$]*)\s*\(/g;
const MEMBER_CALL_RE = /([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
const PLAIN_CALL_RE = /([A-Za-z_$][\w$]*)\s*\(/g;

function hasCallPrefix(line: string, start: number): boolean {
  if (start === 0) return true;
  const before = line[start - 1] as string;
  return !/[\w$:]/.test(before);
}

function buildSymbols(
  filePath: string,
  drafts: readonly SymbolDraft[],
): { symbols: CodeSymbol[]; ownerById: Map<string, string> } {
  const unique = new Map<string, SymbolDraft>();
  for (const draft of drafts) {
    const key = `${draft.kind}:${draft.name}:${draft.startLine}`;
    if (!unique.has(key)) unique.set(key, draft);
  }
  const sorted = [...unique.values()].sort(
    (left, right) =>
      left.startLine - right.startLine ||
      left.endLine - right.endLine ||
      (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
  );
  const ownerById = new Map<string, string>();
  const symbols = sorted.map((draft) => {
    const id = symbolId(filePath, draft.kind, draft.name, draft.startLine);
    if (draft.ownerName !== undefined) ownerById.set(id, draft.ownerName);
    return {
      id,
      name: draft.name,
      kind: draft.kind,
      exported: draft.exported,
      filePath,
      startLine: draft.startLine,
      endLine: draft.endLine,
      signature: draft.signature,
    };
  });
  return { symbols, ownerById };
}

function containingSymbol(
  symbols: readonly CodeSymbol[],
  startLine: number,
  endLine: number,
  self: CodeSymbol,
): CodeSymbol | undefined {
  let best: CodeSymbol | undefined;
  for (const candidate of symbols) {
    if (candidate.id === self.id) continue;
    if (candidate.startLine > startLine || candidate.endLine < endLine) continue;
    if (best === undefined) best = candidate;
    else if (candidate.endLine - candidate.startLine < best.endLine - best.startLine) best = candidate;
  }
  return best;
}

function innermostSymbolAt(symbols: readonly CodeSymbol[], line: number): CodeSymbol | undefined {
  let best: CodeSymbol | undefined;
  for (const candidate of symbols) {
    if (line < candidate.startLine || line > candidate.endLine) continue;
    if (best === undefined) best = candidate;
    else if (candidate.endLine - candidate.startLine < best.endLine - best.startLine) best = candidate;
  }
  return best;
}

function buildEdges(
  filePath: string,
  symbols: readonly CodeSymbol[],
  ownerById: ReadonlyMap<string, string>,
  imports: readonly CodeImport[],
  maskedLines: readonly string[],
): CodeEdge[] {
  const fileNode = `file:${filePath}`;
  const edges: CodeEdge[] = [];
  const seen = new Set<string>();
  const push = (fromSymbol: string, toSymbol: string, predicate: CodeEdgePredicate, line: number): void => {
    const key = `${fromSymbol}\u0000${toSymbol}\u0000${predicate}\u0000${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ fromSymbol, toSymbol, predicate, filePath, line });
  };

  const byName = new Map<string, CodeSymbol>();
  for (const symbol of symbols) {
    if (!byName.has(symbol.name)) byName.set(symbol.name, symbol);
  }
  const importTarget = new Map<string, string>();
  for (const entry of imports) {
    for (const local of entry.symbols) {
      if (!importTarget.has(local)) importTarget.set(local, `${entry.specifier}#${local}`);
    }
  }

  for (const symbol of symbols) {
    const ownerName = ownerById.get(symbol.id);
    const owner = ownerName === undefined ? undefined : byName.get(ownerName);
    const parent =
      owner !== undefined && owner.id !== symbol.id
        ? owner
        : containingSymbol(symbols, symbol.startLine, symbol.endLine, symbol);
    push(parent === undefined ? fileNode : parent.id, symbol.id, "DEFINES", symbol.startLine);
  }
  for (const entry of imports) push(fileNode, entry.specifier, "IMPORTS", entry.line);

  const declaredAt = new Map<number, Set<string>>();
  for (const symbol of symbols) {
    const names = declaredAt.get(symbol.startLine) ?? new Set<string>();
    names.add(symbol.name);
    declaredAt.set(symbol.startLine, names);
  }
  const isDeclarationLine = (lineNo: number, name: string): boolean =>
    declaredAt.get(lineNo)?.has(name) ?? false;

  for (let index = 0; index < maskedLines.length; index += 1) {
    const line = maskedLines[index] ?? "";
    if (line.trim().length === 0) continue;
    const lineNo = index + 1;
    const owner = innermostSymbolAt(symbols, lineNo);
    const fromSymbol = owner === undefined ? fileNode : owner.id;
    let match: RegExpExecArray | null;

    SELECTOR_RE.lastIndex = 0;
    while ((match = SELECTOR_RE.exec(line)) !== null) {
      if (!hasCallPrefix(line, match.index)) continue;
      const head = match[1] as string;
      const member = match[2] as string;
      if (CALL_KEYWORDS.has(head) || CALL_KEYWORDS.has(member)) continue;
      if (isDeclarationLine(lineNo, member)) continue;
      const imported = importTarget.get(head);
      if (imported !== undefined) {
        push(fromSymbol, `${imported.split("#")[0] as string}#${member}`, "CALLS", lineNo);
        continue;
      }
      const resolved = byName.get(head);
      if (resolved !== undefined && resolved.id !== fromSymbol) push(fromSymbol, resolved.id, "CALLS", lineNo);
    }

    MEMBER_CALL_RE.lastIndex = 0;
    while ((match = MEMBER_CALL_RE.exec(line)) !== null) {
      if (!hasCallPrefix(line, match.index)) continue;
      const head = match[1] as string;
      const member = match[2] as string;
      if (CALL_KEYWORDS.has(head) || CALL_KEYWORDS.has(member)) continue;
      if (isDeclarationLine(lineNo, member)) continue;
      const imported = importTarget.get(head);
      if (imported !== undefined) {
        push(fromSymbol, `${imported.split("#")[0] as string}#${member}`, "CALLS", lineNo);
      }
    }

    PLAIN_CALL_RE.lastIndex = 0;
    while ((match = PLAIN_CALL_RE.exec(line)) !== null) {
      const prefixIndex = match.index;
      if (!hasCallPrefix(line, prefixIndex)) continue;
      const name = match[1] as string;
      if (CALL_KEYWORDS.has(name)) continue;
      if (isDeclarationLine(lineNo, name)) continue;
      const resolved = byName.get(name);
      if (resolved !== undefined) {
        if (resolved.id !== fromSymbol) push(fromSymbol, resolved.id, "CALLS", lineNo);
        continue;
      }
      const imported = importTarget.get(name);
      if (imported !== undefined) push(fromSymbol, imported, "CALLS", lineNo);
    }
  }

  edges.sort(
    (left, right) =>
      left.line - right.line ||
      left.predicate.localeCompare(right.predicate) ||
      left.fromSymbol.localeCompare(right.fromSymbol) ||
      left.toSymbol.localeCompare(right.toSymbol),
  );
  return edges;
}

/**
 * Extract symbols, imports and structural edges from source text.
 *
 * Deterministic: the same `(source, filePath)` pair always produces the same
 * symbols, ids and edges. Commented-out declarations and string contents are
 * masked before matching, so they never become phantom symbols.
 */
export function extractCodeGraph(
  source: string,
  filePath: string,
  languageOverride?: CodeLanguage,
): CodeGraphExtraction {
  const language =
    languageOverride !== undefined && languageOverride !== "unknown"
      ? languageOverride
      : detectCodeLanguage(filePath);
  const normalized = source.replace(/\r\n?/g, "\n");
  if (language === "unknown") {
    return {
      filePath,
      language,
      symbols: [],
      imports: [],
      edges: [],
      warnings: [`Unsupported code language for ${filePath}`],
    };
  }

  const masked = maskSource(normalized, language);
  const lines = normalized.split("\n");
  const maskedLines = masked.split("\n");
  const starts = computeLineStarts(normalized);
  const depths = braceDepthByLine(masked);

  let drafts: SymbolDraft[] = [];
  let occurrences: ImportOccurrence[] = [];
  switch (language) {
    case "typescript":
    case "javascript":
      drafts = extractJsSymbols(lines, maskedLines, masked, starts, depths);
      occurrences = extractJsImports(lines, maskedLines);
      break;
    case "python":
      drafts = extractPythonSymbols(lines, maskedLines);
      occurrences = extractPythonImports(lines, maskedLines);
      break;
    case "go":
      drafts = extractGoSymbols(lines, maskedLines, masked, starts);
      occurrences = extractGoImports(lines, maskedLines);
      break;
    case "rust":
      drafts = extractRustSymbols(lines, maskedLines, masked, starts, depths);
      occurrences = extractRustImports(maskedLines);
      break;
    default:
      break;
  }

  const imports = occurrences.map((entry) =>
    importOf(entry.specifier, entry.symbols, entry.line, language),
  );
  const { symbols, ownerById } = buildSymbols(filePath, drafts);
  const edges = buildEdges(filePath, symbols, ownerById, imports, maskedLines);
  const warnings: string[] = [];
  if (symbols.length === 0 && lines.some((line) => line.trim().length > 0)) {
    warnings.push(`No code symbols detected in ${filePath}`);
  }
  return { filePath, language, symbols, imports, edges, warnings };
}

export interface CodeGraphChunkMetadata {
  /** Always `code` — lets the ingest pipeline route structural chunks. */
  route: "code";
  filePath: string;
  startLine: number;
  endLine: number;
  kind: "summary" | "imports" | "symbol";
  symbolKind?: CodeSymbolKind;
  symbolName?: string;
  symbolId?: string;
}

export interface CodeGraphChunk {
  /** Chunk body annotated with `filePath:startLine-endLine`. */
  markdown: string;
  headingPath: string[];
  metadata: CodeGraphChunkMetadata;
}

export interface CodeGraphMarkdownMetadata {
  route: "code";
  filePath: string;
  language: CodeLanguage;
  symbols: number;
  imports: number;
  edges: number;
}

export interface CodeGraphMarkdown {
  title: string;
  markdown: string;
  chunks: CodeGraphChunk[];
  metadata: CodeGraphMarkdownMetadata;
}

const FENCE_LANGUAGE: Record<CodeLanguage, string> = {
  typescript: "ts",
  javascript: "js",
  python: "python",
  go: "go",
  rust: "rust",
  unknown: "text",
};

function escapeInline(value: string): string {
  return value.replace(/`/g, "'");
}

/**
 * Render an extraction as structured Markdown chunks.
 *
 * Every heading carries `filePath:startLine-endLine` and every chunk's
 * metadata carries `route: "code"`, so Cortex's ingest pipeline can store code
 * chunks with structural precision and exact line provenance.
 */
export function renderCodeGraphMarkdown(extraction: CodeGraphExtraction): CodeGraphMarkdown {
  const filePath = escapeInline(extraction.filePath);
  const fence = FENCE_LANGUAGE[extraction.language];
  const { symbols, imports, edges } = extraction;
  const lastLine = Math.max(
    1,
    ...symbols.map((symbol) => symbol.endLine),
    ...imports.map((entry) => entry.line),
    ...edges.map((edge) => edge.line),
  );

  const summaryLines = [
    `## Summary — \`${filePath}:1-${lastLine}\``,
    "",
    `- route: \`code\``,
    `- language: ${extraction.language}`,
    `- symbols: ${symbols.length}`,
    `- imports: ${imports.length}`,
    `- edges: ${edges.length}`,
  ];
  const chunks: CodeGraphChunk[] = [
    {
      markdown: summaryLines.join("\n"),
      headingPath: ["Summary"],
      metadata: { route: "code", filePath: extraction.filePath, startLine: 1, endLine: lastLine, kind: "summary" },
    },
  ];

  if (imports.length > 0) {
    const firstLine = Math.min(...imports.map((entry) => entry.line));
    const importLines = [
      `## Imports — \`${filePath}:${firstLine}-${lastLine}\``,
      "",
      ...imports.map((entry) => {
        const names = entry.symbols.length > 0 ? ` · symbols: ${entry.symbols.join(", ")}` : "";
        return `- \`${escapeInline(entry.specifier)}\` — line ${entry.line}${names}${entry.isRelative ? " · relative" : ""}`;
      }),
    ];
    chunks.push({
      markdown: importLines.join("\n"),
      headingPath: ["Imports"],
      metadata: {
        route: "code",
        filePath: extraction.filePath,
        startLine: firstLine,
        endLine: Math.max(...imports.map((entry) => entry.line)),
        kind: "imports",
      },
    });
  }

  const nameById = new Map(symbols.map((symbol) => [symbol.id, symbol]));
  for (const symbol of symbols) {
    const calls = edges
      .filter((edge) => edge.predicate === "CALLS" && edge.fromSymbol === symbol.id)
      .map((edge) => `\`${escapeInline(nameById.get(edge.toSymbol)?.name ?? edge.toSymbol)}\` (line ${edge.line})`);
    const body = [
      `## ${symbol.kind} \`${escapeInline(symbol.name)}\` — \`${filePath}:${symbol.startLine}-${symbol.endLine}\``,
      "",
      "```" + fence,
      symbol.signature,
      "```",
      "",
      `- exported: ${symbol.exported ? "true" : "false"}`,
      `- id: \`${symbol.id}\``,
    ];
    if (calls.length > 0) body.push(`- calls: ${calls.join(", ")}`);
    chunks.push({
      markdown: body.join("\n"),
      headingPath: [symbol.kind, symbol.name],
      metadata: {
        route: "code",
        filePath: extraction.filePath,
        startLine: symbol.startLine,
        endLine: symbol.endLine,
        kind: "symbol",
        symbolKind: symbol.kind,
        symbolName: symbol.name,
        symbolId: symbol.id,
      },
    });
  }

  const header = [
    `# Code graph — \`${filePath}\``,
    "",
    `> route: code · language: ${extraction.language} · ${symbols.length} symbols · ${imports.length} imports · ${edges.length} edges`,
  ].join("\n");
  const markdown = [header, ...chunks.map((chunk) => chunk.markdown)].join("\n\n");

  return {
    title: `Code graph — ${extraction.filePath}`,
    markdown,
    chunks,
    metadata: {
      route: "code",
      filePath: extraction.filePath,
      language: extraction.language,
      symbols: symbols.length,
      imports: imports.length,
      edges: edges.length,
    },
  };
}
