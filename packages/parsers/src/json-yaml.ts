/**
 * JSON / JSONL / YAML / OpenAPI → structured Markdown.
 *
 * A small, strict-enough YAML subset parser (block maps, block sequences,
 * quoted scalars, inline arrays/maps and `|`/`>` block scalars) feeds the same
 * renderer as JSON so API specs, configs and exports become searchable prose
 * with stable heading paths.
 */

export interface StructuredResult {
  title: string;
  markdown: string;
  warnings: string[];
  metadata: Record<string, unknown>;
}

type Scalar = string | number | boolean | null;
type StructuredValue = Scalar | StructuredValue[] | { [key: string]: StructuredValue };

interface YamlLine {
  indent: number;
  text: string;
}

function stripComment(text: string): string {
  let quote: string | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" && (index === 0 || /\s/.test(text[index - 1] as string))) {
      return text.slice(0, index).trimEnd();
    }
  }
  return text;
}

function findKeyColon(text: string): number {
  let quote: string | undefined;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") depth -= 1;
    else if (char === ":" && depth === 0) {
      const next = text[index + 1];
      if (next === undefined || /\s/.test(next)) return index;
    }
  }
  return -1;
}

function splitInline(text: string, separator = ","): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  let depth = 0;
  for (const char of text) {
    if (quote !== undefined) {
      current += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "[" || char === "{" || char === "(") depth += 1;
    else if (char === "]" || char === "}" || char === ")") depth -= 1;
    if (char === separator && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

function parseScalar(raw: string): StructuredValue {
  const text = raw.trim();
  if (text.length === 0) return null;
  if (text === "null" || text === "~" || text === "Null" || text === "NULL") return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text) as StructuredValue;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitInline(inner).map((part) => parseScalar(part));
  }
  if (text.startsWith("{") && text.endsWith("}")) {
    const inner = text.slice(1, -1).trim();
    const result: { [key: string]: StructuredValue } = {};
    if (inner.length === 0) return result;
    for (const part of splitInline(inner)) {
      const colon = findKeyColon(part.trim());
      if (colon < 0) continue;
      const key = parseKey(part.slice(0, colon).trim());
      result[key] = parseScalar(part.slice(colon + 1));
    }
    return result;
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    const number = Number(text);
    if (Number.isFinite(number)) return number;
  }
  return text;
}

function parseKey(raw: string): string {
  const text = raw.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    const parsed = parseScalar(text);
    return typeof parsed === "string" ? parsed : text.slice(1, -1);
  }
  return text;
}

function isKeyLine(text: string): boolean {
  return findKeyColon(text) >= 0;
}

function parseBlockScalar(lines: YamlLine[], index: number, parentIndent: number, folded: boolean): { value: string; next: number } {
  const collected: string[] = [];
  let cursor = index;
  while (cursor < lines.length) {
    const line = lines[cursor] as YamlLine;
    if (line.indent <= parentIndent) break;
    collected.push(line.text);
    cursor += 1;
  }
  const value = folded ? collected.join(" ").trim() : collected.join("\n").replace(/\n+$/, "");
  return { value, next: cursor };
}

function parseMapping(
  lines: YamlLine[],
  index: number,
  indent: number,
  firstText?: string,
): { value: { [key: string]: StructuredValue }; next: number } {
  const result: { [key: string]: StructuredValue } = {};
  let cursor = index;
  let pending: string | undefined = firstText;
  while (true) {
    let text: string;
    if (pending !== undefined) {
      text = pending;
      pending = undefined;
    } else {
      if (cursor >= lines.length) break;
      const line = lines[cursor] as YamlLine;
      if (line.indent < indent) break;
      if (line.indent > indent) break;
      text = line.text;
      cursor += 1;
    }
    const colon = findKeyColon(text);
    if (colon < 0) break;
    const key = parseKey(text.slice(0, colon));
    const remainder = text.slice(colon + 1).trim();
    if (key.length === 0) continue;

    if (remainder === "|" || remainder === "|-" || remainder === "|+" || remainder === ">" || remainder === ">-" || remainder === ">+") {
      const folded = remainder.startsWith(">");
      const block = parseBlockScalar(lines, cursor, indent, folded);
      result[key] = block.value;
      cursor = block.next;
      continue;
    }
    if (remainder.length > 0) {
      result[key] = parseScalar(remainder);
      continue;
    }
    if (cursor < lines.length && (lines[cursor] as YamlLine).indent > indent) {
      const childIndent = (lines[cursor] as YamlLine).indent;
      const child = parseNode(lines, cursor, childIndent);
      result[key] = child.value;
      cursor = child.next;
    } else {
      result[key] = null;
    }
  }
  return { value: result, next: cursor };
}

function parseSequence(
  lines: YamlLine[],
  index: number,
  indent: number,
): { value: StructuredValue[]; next: number } {
  const result: StructuredValue[] = [];
  let cursor = index;
  while (cursor < lines.length) {
    const line = lines[cursor] as YamlLine;
    if (line.indent !== indent || !line.text.startsWith("-")) break;
    const rest = line.text.slice(1).trim();
    cursor += 1;
    if (rest.length === 0) {
      if (cursor < lines.length && (lines[cursor] as YamlLine).indent > indent) {
        const child = parseNode(lines, cursor, (lines[cursor] as YamlLine).indent);
        result.push(child.value);
        cursor = child.next;
      } else {
        result.push(null);
      }
      continue;
    }
    if (isKeyLine(rest)) {
      const child = parseMapping(lines, cursor, indent + 2, rest);
      result.push(child.value);
      cursor = child.next;
      continue;
    }
    result.push(parseScalar(rest));
  }
  return { value: result, next: cursor };
}

function parseNode(lines: YamlLine[], index: number, indent: number): { value: StructuredValue; next: number } {
  const line = lines[index] as YamlLine;
  if (line.text.startsWith("-")) return parseSequence(lines, index, indent);
  if (isKeyLine(line.text)) {
    const mapping = parseMapping(lines, index, indent);
    return { value: mapping.value, next: mapping.next };
  }
  return { value: parseScalar(line.text), next: index + 1 };
}

/** Parse a pragmatic YAML subset into plain JavaScript values. */
export function parseYaml(source: string): StructuredValue {
  const trimmed = source.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as StructuredValue;
    } catch {
      // Fall through to the block parser.
    }
  }
  const lines: YamlLine[] = [];
  for (const rawLine of source.replace(/\r\n?/g, "\n").split("\n")) {
    if (rawLine.trim().length === 0) continue;
    if (/^\s*(---|\.\.\.)\s*$/.test(rawLine)) continue;
    const withoutComment = stripComment(rawLine);
    if (withoutComment.trim().length === 0) continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    lines.push({ indent, text: withoutComment.trim() });
  }
  if (lines.length === 0) return {};
  const first = lines[0] as YamlLine;
  const parsed = parseNode(lines, 0, first.indent);
  return parsed.value;
}

function isPlainObject(value: unknown): value is { [key: string]: StructuredValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scalarText(value: Scalar): string {
  if (value === null) return "null";
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  return String(value);
}

function heading(level: number, text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return `${"#".repeat(Math.min(6, Math.max(1, level)))} ${clean}`;
}

function itemLabel(key: string, item: StructuredValue, index: number): string {
  if (isPlainObject(item)) {
    for (const candidate of ["title", "name", "operationId", "id", "summary"]) {
      const value = item[candidate];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
  }
  return `${key} ${index + 1}`;
}

function renderObject(value: { [key: string]: StructuredValue }, level: number): string[] {
  const blocks: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (isPlainObject(child)) {
      blocks.push(heading(level, key));
      blocks.push(...renderObject(child, level + 1));
      continue;
    }
    if (Array.isArray(child)) {
      if (child.length === 0) {
        blocks.push(`- **${key}**: _(empty)_`);
        continue;
      }
      if (child.every((item) => !isPlainObject(item) && !Array.isArray(item))) {
        blocks.push(`- **${key}**: ${child.map((item) => scalarText(item as Scalar)).join(", ")}`);
        continue;
      }
      blocks.push(heading(level, key));
      const sub: string[] = [];
      child.forEach((item, itemIndex) => {
        if (isPlainObject(item)) {
          sub.push(heading(level + 1, itemLabel(key, item, itemIndex)));
          sub.push(...renderObject(item, level + 2));
        } else if (Array.isArray(item)) {
          sub.push(`- ${item.map((entry) => scalarText(entry as Scalar)).join(", ")}`);
        } else {
          sub.push(`- ${scalarText(item as Scalar)}`);
        }
      });
      blocks.push(sub.join("\n\n"));
      continue;
    }
    const text = scalarText(child as Scalar);
    const rendered = text.includes("\n")
      ? `${text
          .split("\n")
          .map((line) => `  ${line}`)
          .join("\n")}`
      : text;
    blocks.push(`- **${key}**: ${rendered}`);
  }
  return blocks.filter((block) => block.trim().length > 0);
}

function deriveTitle(filename: string, value: StructuredValue, fallback: string): string {
  if (isPlainObject(value)) {
    for (const key of ["title", "name", "info", "info.title"]) {
      if (key === "info.title" && isPlainObject(value.info) && typeof value.info.title === "string") {
        return value.info.title;
      }
      const candidate = value[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
    }
  }
  const base = filename.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  return base.length > 0 ? base : fallback;
}

/** Render a parsed structured value as Markdown sections. */
export function structuredToMarkdown(value: StructuredValue, title: string): string {
  if (!isPlainObject(value) && !Array.isArray(value)) {
    return `${heading(1, title)}\n\n${scalarText(value)}`.trim();
  }
  const blocks: string[] = [heading(1, title)];
  if (Array.isArray(value)) {
    blocks.push(...renderObject({ items: value }, 2));
  } else {
    blocks.push(...renderObject(value, 2));
  }
  return blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Convert a JSON document to Markdown. */
export function jsonToMarkdown(source: string, filename: string): StructuredResult {
  const warnings: string[] = [];
  let value: StructuredValue;
  try {
    value = JSON.parse(source) as StructuredValue;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`Invalid JSON: ${message}`);
    return {
      title: filename,
      markdown: `${heading(1, filename)}\n\n\`\`\`\n${source.trim()}\n\`\`\``,
      warnings,
      metadata: { valid: false },
    };
  }
  const title = deriveTitle(filename, value, "JSON document");
  return {
    title,
    markdown: structuredToMarkdown(value, title),
    warnings,
    metadata: { valid: true, kind: isPlainObject(value) ? "object" : Array.isArray(value) ? "array" : "scalar" },
  };
}

/** Convert newline-delimited JSON records to Markdown sections. */
export function jsonlToMarkdown(source: string, filename: string): StructuredResult {
  const warnings: string[] = [];
  const blocks: string[] = [];
  let records = 0;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] as string).trim();
    if (line.length === 0) continue;
    try {
      const value = JSON.parse(line) as StructuredValue;
      records += 1;
      blocks.push(heading(2, `Record ${records}`));
      if (isPlainObject(value)) blocks.push(...renderObject(value, 3));
      else if (Array.isArray(value)) blocks.push(...renderObject({ items: value }, 3));
      else blocks.push(scalarText(value));
    } catch {
      warnings.push(`Skipped invalid JSONL on line ${index + 1}`);
    }
  }
  const title = filename.replace(/\.[^.]+$/, "").trim() || "JSONL records";
  const markdown = [heading(1, title), ...blocks].join("\n\n").trim();
  return { title, markdown, warnings, metadata: { records } };
}

/** Convert YAML (including OpenAPI documents) to Markdown. */
export function yamlToMarkdown(source: string, filename: string): StructuredResult {
  const warnings: string[] = [];
  let value: StructuredValue;
  try {
    value = parseYaml(source);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`Invalid YAML: ${message}`);
    return {
      title: filename,
      markdown: `${heading(1, filename)}\n\n\`\`\`yaml\n${source.trim()}\n\`\`\``,
      warnings,
      metadata: { valid: false },
    };
  }
  const title = deriveTitle(filename, value, "YAML document");
  const isOpenApi = isPlainObject(value) && (typeof value.openapi === "string" || typeof value.swagger === "string");
  return {
    title,
    markdown: structuredToMarkdown(value, title),
    warnings,
    metadata: {
      valid: true,
      openapi: isOpenApi,
      paths: isPlainObject(value) && isPlainObject(value.paths) ? Object.keys(value.paths).length : 0,
    },
  };
}
