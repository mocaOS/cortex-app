/** Strict TOML validation + byte-preserving Cortex table block editing. */
import { parse } from "smol-toml";

export class HostConfigParseError extends Error {
  readonly path: string;
  readonly format: "json" | "toml" | "text";
  readonly cause?: unknown;

  constructor(message: string, path: string, format: "json" | "toml" | "text", cause?: unknown) {
    super(message);
    this.name = "HostConfigParseError";
    this.path = path;
    this.format = format;
    this.cause = cause;
  }
}

export function validateTomlText(path: string, text: string): void {
  if (text.trim().length === 0) return;
  try {
    parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new HostConfigParseError(
      `cannot install into ${path}: existing file is invalid TOML (parse error: ${detail})`,
      path,
      "toml",
      error,
    );
  }
}

export interface TomlCortexBlock {
  header: string;
  lines: readonly string[];
}

function headerName(line: string): string | undefined {
  const stripped = line.trim();
  if (!stripped.startsWith("[") || !stripped.endsWith("]")) return undefined;
  if (stripped.startsWith("[[")) return undefined;
  const inner = stripped.slice(1, -1).trim();
  return inner.length > 0 ? inner : undefined;
}

function removeOwnedTables(text: string, owned: ReadonlySet<string>): string {
  if (text.length === 0) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const header = headerName(line);
    if (header !== undefined) {
      skipping = owned.has(header);
      if (!skipping) kept.push(line);
      continue;
    }
    if (!skipping) kept.push(line);
  }
  let result = kept.join("\n");
  // Drop a trailing separator only when it was introduced by our append.
  while (result.endsWith("\n\n\n")) result = result.slice(0, -1);
  return result;
}

export function prepareTomlCortexText(
  path: string,
  existingText: string,
  blocks: readonly TomlCortexBlock[],
  mode: "install" | "uninstall",
): { text: string; changed: boolean } {
  validateTomlText(path, existingText);
  const owned = new Set(blocks.map((block) => block.header));
  const base = removeOwnedTables(existingText, owned);
  if (mode === "uninstall") {
    const restored =
      base !== existingText && existingText.endsWith("\n") && !base.endsWith("\n")
        ? `${base}\n`
        : base;
    return { text: restored, changed: restored !== existingText };
  }
  const rendered = blocks
    .map((block) => `[${block.header}]\n${block.lines.join("\n")}\n`)
    .join("\n");
  const needsLeadingNewline = base.length > 0 && !base.endsWith("\n");
  const next = `${base}${needsLeadingNewline ? "\n" : ""}${rendered}`;
  return { text: next, changed: next !== existingText };
}
