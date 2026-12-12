/**
 * Wave 32 Slice 32F-6 — zero-dependency ecosystem importers.
 *
 * Three external memory ecosystems are read here, and each one imports through
 * the *only* legal write paths (`recordEvidence`, `assertBelief`, `forget`),
 * never through SQL:
 *
 *  - **Letta MemFS / Context Repository** (`MEMORY.md`, `system/*.md`,
 *    `persona/*.md`, `human/*.md`): every Markdown file becomes immutable signed
 *    evidence. The optional frontmatter (`label`, `description`, `limit`,
 *    `read_only`, `updated_at`, `tags`, `pin`) is parsed and preserved as
 *    metadata, and `updated_at` becomes the evidence `validAt`.
 *
 *  - **OpenClaw `memory-wiki`**: every Markdown page becomes signed evidence.
 *    Structured claims (frontmatter / fenced JSON / fenced YAML) whose verbatim
 *    text appears in the page — or whose explicit `evidence` quote does — are
 *    asserted as quote-verified beliefs. A `status: "retracted"` (or
 *    `"deprecated"`) claim is a permanent value-keyed tombstone (`OB-09`), so a
 *    retracted wiki claim can never resurrect on a later re-ingest.
 *
 *  - **Google OKF v0.2** (the projection written by `okf.ts`): frontmatter is
 *    parsed (`okf_version`, `title`, `status`, `trust_tier` / `verified`,
 *    `sources`, `generated`, `stale_after`), the trust tier is mapped onto the
 *    Cortex integrity ladder, `stale_after` is preserved in metadata, and
 *    `status: "retracted"` / `"retired"` entries retract their previously
 *    imported evidence instead of re-creating it.
 *
 * Everything is idempotent: the deterministic evidence id from
 * `importEvidenceId(scopeId, sourceUri, content)` makes a re-run write zero
 * duplicates, which is also exactly what a `dryRun` predicts without mutating
 * SQLite. No external YAML library is used; the bundled parser understands the
 * scalar / inline-array / block-mapping / block-sequence subset these formats
 * emit.
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs";
import { basename, join, relative, sep } from "node:path";

import { canonicalize, normalizeValueText, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import { importEvidenceId } from "./importers.ts";
import {
  CortexError,
  isEvidenceStatusAlive,
  type BeliefRecord,
  type EvidenceRecord,
  type IntegrityLevel,
  type PrincipalKeypair,
} from "./types.ts";

// ---------------------------------------------------------------------------
// YAML-subset frontmatter parser (no external dependency)
// ---------------------------------------------------------------------------

/** A value the zero-dependency YAML subset parser can produce. */
export type EcosystemYamlValue =
  | string
  | number
  | boolean
  | null
  | EcosystemYamlValue[]
  | { [key: string]: EcosystemYamlValue };

export interface MarkdownFrontmatter {
  front: Record<string, EcosystemYamlValue>;
  /** Markdown after the closing `---` (the whole input when there is none). */
  body: string;
  hasFrontmatter: boolean;
}

interface YamlLine {
  indent: number;
  text: string;
}

interface ParsedBlock {
  value: EcosystemYamlValue;
  next: number;
}

function isYamlRecord(value: unknown): value is { [key: string]: EcosystemYamlValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip `indent` leading spaces from every line and drop blanks/comments. */
function toYamlLines(text: string): YamlLine[] {
  const lines: YamlLine[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const expanded = rawLine.replace(/\t/gu, "  ");
    if (expanded.trim().length === 0) continue;
    const trimmedStart = expanded.trimStart();
    if (trimmedStart.startsWith("#")) continue;
    if (trimmedStart === "---" || trimmedStart === "...") continue;
    const indent = expanded.length - trimmedStart.length;
    lines.push({ indent, text: expanded.slice(indent).trimEnd() });
  }
  return lines;
}

function splitMapEntry(text: string): { key: string; rest: string } | undefined {
  if (text.startsWith('"') || text.startsWith("'")) {
    const quote = text[0] as string;
    const end = text.indexOf(quote, 1);
    if (end > 0 && text[end + 1] === ":") {
      return { key: text.slice(1, end), rest: text.slice(end + 2).trim() };
    }
  }
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== ":") continue;
    const next = text[index + 1];
    if (next === undefined || next === " " || next === "\t") {
      const key = text.slice(0, index).trim();
      if (key.length === 0) return undefined;
      return { key, rest: text.slice(index + 1).trim() };
    }
  }
  return undefined;
}

function looksLikeBlockScalar(rest: string): boolean {
  return /^[|>][+-]?$/u.test(rest);
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (quote) {
      current += char;
      if (char === "\\") {
        const escaped = text[index + 1];
        if (escaped !== undefined) {
          current += escaped;
          index += 1;
        }
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "[" || char === "{") depth += 1;
    if (char === "]" || char === "}") depth -= 1;
    if (char === "," && depth <= 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

function parseInlineArray(text: string): EcosystemYamlValue[] {
  const inner = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
  if (inner.trim().length === 0) return [];
  return splitTopLevel(inner).map((part) => parseScalar(part));
}

function parseInlineMap(text: string): { [key: string]: EcosystemYamlValue } | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isYamlRecord(parsed)) return parsed;
    } catch {
      // not JSON: fall through to the lenient key/value splitter
    }
    const inner = trimmed.slice(1, -1);
    const out: { [key: string]: EcosystemYamlValue } = {};
    for (const part of splitTopLevel(inner)) {
      const entry = splitMapEntry(part.trim());
      if (!entry) continue;
      out[entry.key] = parseScalar(entry.rest);
    }
    return out;
  }
  return undefined;
}

const NUMERIC_SCALAR = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

function parseScalar(raw: string): EcosystemYamlValue {
  const value = raw.trim();
  if (value.length === 0) return null;
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value) as EcosystemYamlValue;
    } catch {
      return value.replace(/^"|"$/gu, "");
    }
  }
  if (value.startsWith("'")) {
    if (value.endsWith("'") && value.length >= 2) {
      return value.slice(1, -1).replace(/''/gu, "'");
    }
    return value.slice(1);
  }
  if (value.startsWith("[")) return parseInlineArray(value);
  if (value.startsWith("{")) {
    const map = parseInlineMap(value);
    if (map) return map;
  }
  const uncommented = value.replace(/\s+#.*$/u, "").trim();
  if (uncommented === "null" || uncommented === "~") return null;
  if (uncommented === "true") return true;
  if (uncommented === "false") return false;
  if (NUMERIC_SCALAR.test(uncommented)) return Number(uncommented);
  return uncommented;
}

function parseSequence(lines: YamlLine[], start: number, indent: number): ParsedBlock {
  const out: EcosystemYamlValue[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.indent !== indent) break;
    if (!(line.text === "-" || line.text.startsWith("- "))) break;
    const rest = line.text === "-" ? "" : line.text.slice(2).trim();
    if (rest.length === 0) {
      const following = lines[index + 1];
      if (following && following.indent > indent) {
        const nested = parseBlock(lines, index + 1, following.indent);
        out.push(nested.value);
        index = nested.next;
      } else {
        out.push(null);
        index += 1;
      }
      continue;
    }
    if (splitMapEntry(rest)) {
      // `- key: value` starts an inline mapping item. Re-read the item body as
      // a mapping whose first key lives on the `-` line.
      const itemIndent = indent + 2;
      const virtuals: YamlLine[] = [{ indent: itemIndent, text: rest }];
      let lookahead = index + 1;
      while (lookahead < lines.length && (lines[lookahead]?.indent ?? 0) > indent) {
        virtuals.push(lines[lookahead] as YamlLine);
        lookahead += 1;
      }
      const parsed = parseMapBlock(virtuals, 0, itemIndent);
      out.push(parsed.value);
      index += parsed.next;
      continue;
    }
    out.push(parseScalar(rest));
    index += 1;
  }
  return { value: out, next: index };
}

function parseMapBlock(lines: YamlLine[], start: number, indent: number): ParsedBlock {
  const out: { [key: string]: EcosystemYamlValue } = {};
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.indent !== indent) break;
    if (line.text === "-" || line.text.startsWith("- ")) break;
    const entry = splitMapEntry(line.text);
    if (!entry) {
      index += 1;
      continue;
    }
    const { key, rest } = entry;
    if (rest.length === 0) {
      const following = lines[index + 1];
      if (following && following.indent > indent) {
        const nested = parseBlock(lines, index + 1, following.indent);
        out[key] = nested.value;
        index = nested.next;
      } else {
        out[key] = null;
        index += 1;
      }
      continue;
    }
    if (looksLikeBlockScalar(rest)) {
      const marker = rest[0] as string;
      const strip = rest.endsWith("-");
      const collected: string[] = [];
      let lookahead = index + 1;
      let baseIndent = -1;
      while (lookahead < lines.length) {
        const next = lines[lookahead];
        if (!next || next.indent <= indent) break;
        if (baseIndent < 0) baseIndent = next.indent;
        collected.push(" ".repeat(Math.max(0, next.indent - baseIndent)) + next.text);
        lookahead += 1;
      }
      const joined = marker === "|" ? collected.join("\n") : collected.join(" ");
      out[key] = strip ? joined : `${joined}\n`;
      index = lookahead;
      continue;
    }
    out[key] = parseScalar(rest);
    index += 1;
  }
  return { value: out, next: index };
}

function parseBlock(lines: YamlLine[], start: number, indent: number): ParsedBlock {
  const first = lines[start];
  if (!first) return { value: null, next: start };
  if (first.text === "-" || first.text.startsWith("- ")) {
    return parseSequence(lines, start, indent);
  }
  if (splitMapEntry(first.text)) return parseMapBlock(lines, start, indent);
  // A bare scalar block: join the lines rather than silently dropping them.
  const collected: string[] = [];
  let index = start;
  while (index < lines.length && (lines[index]?.indent ?? -1) >= indent) {
    collected.push(lines[index]?.text ?? "");
    index += 1;
  }
  return { value: parseScalar(collected.join(" ")), next: index };
}

/** Parse the indentation-based YAML subset used by the three frontmatters. */
export function parseYamlSubset(text: string): EcosystemYamlValue {
  const lines = toYamlLines(text);
  const first = lines[0];
  if (!first) return {};
  return parseBlock(lines, 0, first.indent).value;
}

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;

/**
 * Split one Markdown document into its YAML frontmatter and body.
 *
 * A document without frontmatter yields `{ front: {}, body: markdown }` so the
 * caller decides whether that is acceptable for its format.
 */
export function parseMarkdownFrontmatter(markdown: string): MarkdownFrontmatter {
  const source = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const match = FRONTMATTER.exec(source);
  if (!match) return { front: {}, body: source, hasFrontmatter: false };
  const parsed = parseYamlSubset(match[1] ?? "");
  return {
    front: isYamlRecord(parsed) ? parsed : {},
    body: source.slice(match[0].length),
    hasFrontmatter: true,
  };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export interface EcosystemImportOptions {
  /** Import into an existing scope. Without it a deterministic scope is used. */
  scopeId?: string;
  /** Validate, parse and count without mutating SQLite. */
  dryRun?: boolean;
}

interface MarkdownFile {
  /** POSIX-style path relative to the import root (stable in `sourceUri`). */
  relPath: string;
  path: string;
}

function toEpochMs(value: EcosystemYamlValue | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return undefined;
}

function firstString(
  record: { [key: string]: EcosystemYamlValue },
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function stringValues(value: EcosystemYamlValue | undefined): string[] {
  if (typeof value === "string") return value.trim().length > 0 ? [value] : [];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const entry of value) {
      if (typeof entry === "string" && entry.trim().length > 0) out.push(entry);
      else if (typeof entry === "number" && Number.isFinite(entry)) out.push(String(entry));
    }
    return out;
  }
  return [];
}

function ensureImportableRoot(engine: CortexEngine, signer: PrincipalKeypair, dirPath: string): void {
  if (!engine.getPrincipal(signer.principalId)) {
    throw new CortexError(
      "principal.unknown",
      `principal ${signer.principalId} is not registered`,
    );
  }
  if (!existsSync(dirPath)) {
    throw new CortexError("import.invalid_directory", `${dirPath} does not exist`);
  }
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(dirPath);
  } catch {
    throw new CortexError("import.invalid_directory", `${dirPath} cannot be inspected`);
  }
  if (!info.isDirectory()) {
    throw new CortexError("import.invalid_directory", `${dirPath} is not a directory`);
  }
}

/**
 * Resolve the destination scope exactly like `importers.ts`: an explicit
 * `scopeId` must exist, an implicit scope is deterministic and only created on
 * a real (non-dry) run.
 */
function resolveEcosystemScope(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  requestedScopeId: string | undefined,
  label: string,
  dryRun: boolean,
  warnings: string[],
): string {
  if (requestedScopeId) {
    if (!engine.getScope(requestedScopeId)) {
      throw new CortexError(
        "import.scope_not_found",
        `scope ${requestedScopeId} does not exist`,
        { scopeId: requestedScopeId },
      );
    }
    return requestedScopeId;
  }
  const name = label.trim().length > 0 ? label.trim() : "import";
  const predictedId = `scope_${sha256Hex(canonicalize({ name, kind: "private" })).slice(0, 16)}`;
  if (engine.getScope(predictedId)) return predictedId;
  if (dryRun) {
    warnings.push(`dry run: scope '${name}' does not exist yet and would be created on import`);
    return predictedId;
  }
  return engine.createScope({ name, kind: "private" }, signer).id;
}

function isTombstoneBlocked(error: unknown): boolean {
  return error instanceof CortexError && error.code === "tombstone_blocked";
}

function normalizeSlashes(value: string): string {
  return value.split(sep).join("/");
}

/**
 * Recursively collect `*.md` files in deterministic order.
 *
 * A symlink is only followed when its resolved target still lives inside the
 * import root; anything escaping the root is skipped with a warning instead of
 * silently reading `/etc/passwd` through a planted link.
 */
function collectMarkdownFiles(dirPath: string, warnings: string[]): MarkdownFile[] {
  let rootReal: string;
  try {
    rootReal = realpathSync(dirPath);
  } catch {
    throw new CortexError("import.invalid_directory", `${dirPath} cannot be resolved`);
  }
  const files: MarkdownFile[] = [];
  const visit = (directory: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      warnings.push(`skipped unreadable directory ${normalizeSlashes(relative(dirPath, directory))}`);
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = join(directory, entry.name);
      const relPath = normalizeSlashes(relative(dirPath, full));
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        let real: string;
        try {
          real = realpathSync(full);
        } catch {
          warnings.push(`skipped unresolvable symlink ${relPath}`);
          continue;
        }
        if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) {
          warnings.push(`skipped symlink ${relPath} because it resolves outside the import root`);
          continue;
        }
        let info: ReturnType<typeof statSync>;
        try {
          info = statSync(full);
        } catch {
          warnings.push(`skipped broken symlink ${relPath}`);
          continue;
        }
        isDirectory = info.isDirectory();
        isFile = info.isFile();
        if (isDirectory) {
          warnings.push(`skipped symlinked directory ${relPath}`);
          continue;
        }
      }
      if (isDirectory) {
        visit(full);
        continue;
      }
      if (!isFile) continue;
      if (!entry.name.toLowerCase().endsWith(".md")) continue;
      files.push({ relPath, path: full });
    }
  };
  visit(dirPath);
  return files;
}

function readMarkdown(
  file: MarkdownFile,
  warnings: string[],
): string | undefined {
  try {
    return readFileSync(file.path, "utf8");
  } catch {
    warnings.push(`skipped unreadable file ${file.relPath}`);
    return undefined;
  }
}

function valueTombstoned(engine: CortexEngine, scopeId: string, content: string): boolean {
  return Boolean(engine.writeGateway.tombstoneForValue(scopeId, content));
}

function activeBeliefsWithContent(
  engine: CortexEngine,
  scopeId: string,
  content: string,
): BeliefRecord[] {
  const normalized = normalizeValueText(content);
  return engine
    .listBeliefs(scopeId)
    .filter((belief) => normalizeValueText(belief.content) === normalized);
}

/**
 * The active belief engine B-1 idempotency would reuse: same author, same
 * normalized claim key and same normalized content.
 *
 * Re-checking it here keeps `beliefsImported` honest and means an unrelated
 * prose edit on the page (which changes the page evidence id) never mints a
 * second belief row. The importer deliberately does not pin a `beliefId`, so
 * `assertBelief` itself enforces the same identity.
 */
function existingActiveBelief(
  engine: CortexEngine,
  scopeId: string,
  claimKey: string,
  content: string,
  authorPrincipalId: string,
): BeliefRecord | undefined {
  const normalizedClaim = normalizeValueText(claimKey);
  const normalizedContent = normalizeValueText(content);
  return engine
    .listBeliefs(scopeId)
    .find(
      (belief) =>
        belief.authorPrincipalId === authorPrincipalId &&
        normalizeValueText(belief.claimKey) === normalizedClaim &&
        normalizeValueText(belief.content) === normalizedContent,
    );
}

// ---------------------------------------------------------------------------
// Letta MemFS / Context Repository importer
// ---------------------------------------------------------------------------

export interface LettaImportReport {
  scopeId: string;
  dryRun: boolean;
  filesScanned: number;
  evidenceImported: number;
  evidenceSkipped: number;
  warnings: string[];
}

interface LettaFilePlan {
  relPath: string;
  sourceUri: string;
  content: string;
  evidenceId: string;
  evidenceExists: boolean;
  tombstoned: boolean;
  metadata: Record<string, unknown>;
  validAt?: number;
}

function lettaMetadata(
  front: Record<string, EcosystemYamlValue>,
  relPath: string,
): Record<string, unknown> {
  const tags = stringValues(front["tags"]);
  return {
    letta: {
      path: relPath,
      label: firstString(front, ["label"]) ?? null,
      description: firstString(front, ["description"]) ?? null,
      limit: typeof front["limit"] === "number" ? front["limit"] : null,
      read_only: typeof front["read_only"] === "boolean" ? front["read_only"] : null,
      updated_at: front["updated_at"] ?? null,
      pin: typeof front["pin"] === "boolean" ? front["pin"] : null,
      tags,
    },
  };
}

/**
 * Import a Letta MemFS / Context Repository directory.
 *
 * Every `.md` file (`MEMORY.md`, `system/*.md`, `persona/*.md`, `human/*.md`,
 * …) is recorded as immutable signed evidence named `letta://<relPath>`. The
 * file body is the memory content; a frontmatter-only file falls back to its
 * raw text so nothing is lost. Re-running imports zero duplicates because the
 * evidence id is derived deterministically from `(scope, sourceUri, content)`.
 */
export async function importLettaMemfsDirectory(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  dirPath: string,
  options: EcosystemImportOptions = {},
): Promise<LettaImportReport> {
  ensureImportableRoot(engine, signer, dirPath);
  const dryRun = options.dryRun ?? false;
  const warnings: string[] = [];
  const files = collectMarkdownFiles(dirPath, warnings);
  const scopeId = resolveEcosystemScope(
    engine,
    signer,
    options.scopeId,
    `letta memfs ${basename(dirPath) || "import"}`,
    dryRun,
    warnings,
  );
  const report: LettaImportReport = {
    scopeId,
    dryRun,
    filesScanned: files.length,
    evidenceImported: 0,
    evidenceSkipped: 0,
    warnings,
  };

  const plans: LettaFilePlan[] = [];
  for (const file of files) {
    const raw = readMarkdown(file, warnings);
    if (raw === undefined) {
      report.evidenceSkipped += 1;
      continue;
    }
    const { front, body } = parseMarkdownFrontmatter(raw);
    const trimmedBody = body.trim();
    const content = trimmedBody.length > 0 ? trimmedBody : raw.trim();
    if (content.length === 0) {
      report.evidenceSkipped += 1;
      warnings.push(`skipped empty Letta memory file ${file.relPath}`);
      continue;
    }
    const sourceUri = `letta://${file.relPath}`;
    const evidenceId = importEvidenceId(scopeId, sourceUri, content);
    const validAt = toEpochMs(front["updated_at"]);
    plans.push({
      relPath: file.relPath,
      sourceUri,
      content,
      evidenceId,
      evidenceExists: Boolean(engine.getEvidence(evidenceId)),
      tombstoned: valueTombstoned(engine, scopeId, content),
      metadata: lettaMetadata(front, file.relPath),
      ...(validAt !== undefined ? { validAt } : {}),
    });
  }

  for (const plan of plans) {
    if (plan.evidenceExists) {
      report.evidenceSkipped += 1;
      continue;
    }
    if (plan.tombstoned) {
      report.evidenceSkipped += 1;
      warnings.push(
        `skipped tombstoned Letta memory ${plan.sourceUri} (value-keyed tombstone)`,
      );
      continue;
    }
    if (dryRun) {
      report.evidenceImported += 1;
      continue;
    }
    try {
      await engine.recordEvidence(
        {
          scopeId,
          content: plan.content,
          sourceUri: plan.sourceUri,
          sourceClass: "import_letta",
          assertedBy: signer.principalId,
          integrity: "agent_derived",
          metadata: plan.metadata,
          ...(plan.validAt !== undefined ? { validAt: plan.validAt } : {}),
          evidenceId: plan.evidenceId,
        },
        signer,
      );
      report.evidenceImported += 1;
    } catch (error) {
      if (isTombstoneBlocked(error)) {
        report.evidenceSkipped += 1;
        warnings.push(
          `skipped tombstoned Letta memory ${plan.sourceUri} (value-keyed tombstone)`,
        );
        continue;
      }
      throw error;
    }
  }

  return report;
}

// ---------------------------------------------------------------------------
// OpenClaw memory-wiki importer
// ---------------------------------------------------------------------------

export const OPENCLAW_RETRACTION_REASON = "openclaw:retracted";

const OPENCLAW_RETRACTED_STATUSES = new Set(["retracted", "deprecated"]);

export interface OpenClawImportReport {
  scopeId: string;
  dryRun: boolean;
  pagesScanned: number;
  evidenceImported: number;
  beliefsImported: number;
  retractedTombstones: number;
  warnings: string[];
}

interface WikiClaim {
  text: string;
  status: string;
  confidence?: number;
  evidenceTexts: string[];
}

function parseEmbeddedDocument(text: string): EcosystemYamlValue | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as EcosystemYamlValue;
    } catch {
      // fall through to the YAML subset
    }
  }
  if (trimmed.includes("\n")) return parseYamlSubset(trimmed);
  return undefined;
}

function claimFromValue(
  value: { [key: string]: EcosystemYamlValue },
): WikiClaim | undefined {
  const text = firstString(value, ["claim", "text", "statement", "title", "summary"]);
  if (!text) return undefined;
  const status = (firstString(value, ["status", "state", "standing"]) ?? "accepted")
    .trim()
    .toLowerCase();
  let confidence: number | undefined;
  const rawConfidence = value["confidence"] ?? value["score"];
  if (typeof rawConfidence === "number" && Number.isFinite(rawConfidence)) {
    confidence = rawConfidence;
  } else if (typeof rawConfidence === "string") {
    const parsed = Number(rawConfidence);
    if (Number.isFinite(parsed)) confidence = parsed;
  }
  return {
    text: text.trim(),
    status,
    ...(confidence !== undefined ? { confidence } : {}),
    evidenceTexts: stringValues(value["evidence"] ?? value["quote"] ?? value["quotes"]),
  };
}

function claimsFromValue(
  value: EcosystemYamlValue | undefined,
  out: WikiClaim[],
  depth = 0,
): void {
  if (depth > 6 || value === undefined || value === null) return;
  if (Array.isArray(value)) {
    for (const entry of value) claimsFromValue(entry, out, depth + 1);
    return;
  }
  if (typeof value === "string") {
    const parsed = parseEmbeddedDocument(value);
    if (parsed !== undefined) {
      const nested: WikiClaim[] = [];
      claimsFromValue(parsed, nested, depth + 1);
      if (nested.length > 0) {
        out.push(...nested);
        return;
      }
    }
    const text = value.trim();
    if (text.length > 0) {
      out.push({ text, status: "accepted", evidenceTexts: [] });
    }
    return;
  }
  if (!isYamlRecord(value)) return;
  const nestedClaims = value["claims"];
  if (nestedClaims !== undefined && nestedClaims !== null) {
    claimsFromValue(nestedClaims, out, depth + 1);
    return;
  }
  const single = claimFromValue(value);
  if (single) out.push(single);
}

function fencedBlocks(markdown: string): Array<{ lang: string; content: string }> {
  const blocks: Array<{ lang: string; content: string }> = [];
  let lang: string | null = null;
  let buffer: string[] = [];
  for (const line of markdown.split(/\r?\n/u)) {
    if (lang === null) {
      const open = /^\s*```+\s*([A-Za-z0-9_+-]*)\s*$/u.exec(line);
      if (open) {
        lang = (open[1] ?? "").toLowerCase();
        buffer = [];
      }
      continue;
    }
    if (/^\s*```+\s*$/u.test(line)) {
      blocks.push({ lang, content: buffer.join("\n") });
      lang = null;
      buffer = [];
      continue;
    }
    buffer.push(line);
  }
  return blocks;
}

function hasClaimShape(value: EcosystemYamlValue): boolean {
  if (Array.isArray(value)) {
    return (
      value.length > 0 &&
      value.every(
        (entry) =>
          isYamlRecord(entry) &&
          firstString(entry, ["claim", "text", "statement", "title", "summary"]) !== undefined,
      )
    );
  }
  return isYamlRecord(value) && (value["claims"] !== undefined || value["claim"] !== undefined);
}

function claimsFromMarkdownBody(markdown: string): WikiClaim[] {
  const out: WikiClaim[] = [];
  for (const block of fencedBlocks(markdown)) {
    const lang = block.lang;
    if (lang !== "" && lang !== "json" && lang !== "yaml" && lang !== "yml") continue;
    let parsed: EcosystemYamlValue | undefined;
    try {
      if (lang === "json") parsed = JSON.parse(block.content) as EcosystemYamlValue;
      else parsed = parseEmbeddedDocument(block.content) ?? parseYamlSubset(block.content);
    } catch {
      continue;
    }
    if (parsed === undefined || parsed === null) continue;
    if (lang === "" && !hasClaimShape(parsed)) continue;
    const claims: WikiClaim[] = [];
    claimsFromValue(parsed, claims);
    out.push(...claims);
  }
  return out;
}

function openClawClaimKey(relPath: string, claimText: string): string {
  const slug = relPath.replace(/\.md$/iu, "").split("/").join(".");
  const hash = sha256Hex(normalizeValueText(claimText)).slice(0, 12);
  return `openclaw.${slug}.${hash}`;
}

interface OpenClawClaimPlan {
  page: WikiPagePlan;
  claim: WikiClaim;
  claimKey: string;
  retracted: boolean;
  quote?: string;
  blockedByRetraction: boolean;
  beliefExists: boolean;
  /** False when the page evidence exists but is retracted (quotes unverifiable). */
  pageEvidenceUsable: boolean;
}

interface WikiPagePlan {
  relPath: string;
  sourceUri: string;
  content: string;
  title?: string;
  status?: string;
  metadata: Record<string, unknown>;
  evidenceId: string;
  evidenceExists: boolean;
  evidenceBlocked: boolean;
  claims: OpenClawClaimPlan[];
}

/**
 * Import an OpenClaw `memory-wiki` directory.
 *
 * Every page becomes evidence; claims become quote-verified beliefs only when
 * their text (or an explicit `evidence` quote) is verbatim in the page. A
 * `retracted` / `deprecated` claim writes a permanent value tombstone first, so
 * the claim can never resurrect — and any previously imported belief with the
 * same content is retracted in place.
 */
export async function importOpenClawWikiDirectory(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  dirPath: string,
  options: EcosystemImportOptions = {},
): Promise<OpenClawImportReport> {
  ensureImportableRoot(engine, signer, dirPath);
  const dryRun = options.dryRun ?? false;
  const warnings: string[] = [];
  const files = collectMarkdownFiles(dirPath, warnings);
  const scopeId = resolveEcosystemScope(
    engine,
    signer,
    options.scopeId,
    `openclaw wiki ${basename(dirPath) || "import"}`,
    dryRun,
    warnings,
  );
  const report: OpenClawImportReport = {
    scopeId,
    dryRun,
    pagesScanned: files.length,
    evidenceImported: 0,
    beliefsImported: 0,
    retractedTombstones: 0,
    warnings,
  };

  const pages: WikiPagePlan[] = [];
  for (const file of files) {
    const raw = readMarkdown(file, warnings);
    if (raw === undefined) continue;
    const { front, body } = parseMarkdownFrontmatter(raw);
    if (raw.trim().length === 0) {
      warnings.push(`skipped empty OpenClaw page ${file.relPath}`);
      continue;
    }
    const sourceUri = `openclaw://${file.relPath}`;
    const evidenceId = importEvidenceId(scopeId, sourceUri, raw);
    const title = firstString(front, ["title"]);
    const status = firstString(front, ["status"]);
    const page: WikiPagePlan = {
      relPath: file.relPath,
      sourceUri,
      content: raw,
      ...(title !== undefined ? { title } : {}),
      ...(status !== undefined ? { status } : {}),
      metadata: {
        openclaw: {
          page: file.relPath,
          title: title ?? null,
          status: status ?? null,
          updated: front["updated"] ?? null,
          tags: stringValues(front["tags"]),
          sources: stringValues(front["sources"]),
        },
      },
      evidenceId,
      evidenceExists: Boolean(engine.getEvidence(evidenceId)),
      evidenceBlocked: valueTombstoned(engine, scopeId, raw),
      claims: [],
    };
    const rawClaims: WikiClaim[] = [];
    claimsFromValue(front["claims"], rawClaims);
    rawClaims.push(...claimsFromMarkdownBody(body));
    // A claim may be stated twice on one page (frontmatter `claims:` plus a
    // fenced JSON/YAML block). Deduplicate on the normalized (claimKey, text)
    // identity *before* planning, so it counts once and can never attempt a
    // second belief row for the same identity.
    const claimsByKey = new Map<string, WikiClaim>();
    for (const claim of rawClaims) {
      if (claim.text.length === 0) continue;
      const key = `${normalizeValueText(openClawClaimKey(file.relPath, claim.text))}\u0000${normalizeValueText(claim.text)}`;
      const existing = claimsByKey.get(key);
      if (existing === undefined) {
        claimsByKey.set(key, claim);
        continue;
      }
      // A retracted duplicate always wins over an accepted one.
      if (
        !OPENCLAW_RETRACTED_STATUSES.has(existing.status) &&
        OPENCLAW_RETRACTED_STATUSES.has(claim.status)
      ) {
        claimsByKey.set(key, claim);
      }
    }
    for (const claim of claimsByKey.values()) {
      const retracted = OPENCLAW_RETRACTED_STATUSES.has(claim.status);
      const quote = findVerbatimQuote(claim, body);
      const claimKey = openClawClaimKey(file.relPath, claim.text);
      page.claims.push({
        page,
        claim,
        claimKey,
        retracted,
        ...(quote !== undefined ? { quote } : {}),
        blockedByRetraction: false,
        beliefExists: false,
        pageEvidenceUsable: pageEvidenceUsable(engine, page),
      });
    }
    pages.push(page);
  }

  // ---- retraction plan: permanent tombstones first, before any assertion ----
  const plannedRetractionValues = new Set<string>();
  for (const page of pages) {
    for (const claim of page.claims) {
      if (!claim.retracted) continue;
      if (
        !valueTombstoned(engine, scopeId, claim.claim.text) &&
        !plannedRetractionValues.has(normalizeValueText(claim.claim.text))
      ) {
        plannedRetractionValues.add(normalizeValueText(claim.claim.text));
        report.retractedTombstones += 1;
      } else {
        plannedRetractionValues.add(normalizeValueText(claim.claim.text));
      }
    }
  }
  const isRetractedValue = (text: string): boolean =>
    valueTombstoned(engine, scopeId, text) ||
    plannedRetractionValues.has(normalizeValueText(text));

  // ---- belief plan: only quote-verified, non-retracted, non-blocked claims ----
  for (const page of pages) {
    for (const claim of page.claims) {
      if (claim.retracted) continue;
      if (claim.quote === undefined) {
        warnings.push(
          `skipped OpenClaw claim in ${page.relPath}: text and evidence quotes are not verbatim in the page`,
        );
        continue;
      }
      claim.blockedByRetraction = isRetractedValue(claim.claim.text);
      if (claim.blockedByRetraction) {
        warnings.push(
          `skipped OpenClaw claim ${claim.claimKey}: value is tombstoned by a retracted claim`,
        );
        continue;
      }
      claim.beliefExists = Boolean(
        existingActiveBelief(engine, scopeId, claim.claimKey, claim.claim.text, signer.principalId),
      );
      if (!claim.pageEvidenceUsable) {
        warnings.push(
          `skipped claims on ${page.relPath}: the page evidence is retracted or missing`,
        );
      }
    }
  }

  // ---- evidence plan ----
  for (const page of pages) {
    if (page.evidenceExists || page.evidenceBlocked) continue;
    report.evidenceImported += 1;
  }
  for (const page of pages) {
    for (const claim of page.claims) {
      if (claim.retracted || claim.blockedByRetraction || claim.quote === undefined) continue;
      if (!claim.pageEvidenceUsable) continue;
      if (!claim.beliefExists) report.beliefsImported += 1;
    }
  }

  if (dryRun) return report;

  // ---- execute: page evidence ----
  for (const page of pages) {
    if (page.evidenceExists) continue;
    if (page.evidenceBlocked) {
      warnings.push(
        `skipped tombstoned OpenClaw page ${page.sourceUri} (value-keyed tombstone)`,
      );
      continue;
    }
    try {
      await engine.recordEvidence(
        {
          scopeId,
          content: page.content,
          sourceUri: page.sourceUri,
          sourceClass: "import_openclaw",
          assertedBy: signer.principalId,
          integrity: "agent_derived",
          metadata: page.metadata,
          evidenceId: page.evidenceId,
        },
        signer,
      );
    } catch (error) {
      if (isTombstoneBlocked(error)) {
        report.evidenceImported = Math.max(0, report.evidenceImported - 1);
        page.evidenceBlocked = true;
        warnings.push(
          `skipped tombstoned OpenClaw page ${page.sourceUri} (value-keyed tombstone)`,
        );
        continue;
      }
      throw error;
    }
  }

  // ---- execute: retraction tombstones + in-place belief retraction ----
  for (const page of pages) {
    for (const claim of page.claims) {
      if (!claim.retracted) continue;
      const text = claim.claim.text;
      if (!valueTombstoned(engine, scopeId, text)) {
        engine.forget({ scopeId, value: text, reason: OPENCLAW_RETRACTION_REASON }, signer);
      }
      for (const belief of activeBeliefsWithContent(engine, scopeId, text)) {
        if (belief.standing === "retracted" || belief.standing === "superseded") continue;
        engine.forget(
          { scopeId, beliefId: belief.id, reason: OPENCLAW_RETRACTION_REASON },
          signer,
        );
      }
    }
  }

  // ---- execute: quote-verified beliefs ----
  for (const page of pages) {
    const evidence = engine.getEvidence(page.evidenceId);
    if (!evidence || !isEvidenceStatusAlive(evidence.status)) continue;
    for (const claim of page.claims) {
      if (claim.retracted || claim.blockedByRetraction || claim.quote === undefined) continue;
      if (!claim.pageEvidenceUsable) continue;
      if (claim.beliefExists) continue;
      try {
        await engine.assertBelief(
          {
            scopeId,
            kind: "fact",
            claimKey: claim.claimKey,
            content: claim.claim.text,
            derivedFrom: [page.evidenceId],
            quotes: [claim.quote],
            metadata: {
              openclaw: {
                page: page.relPath,
                title: page.title ?? null,
                status: claim.claim.status,
                confidence: claim.claim.confidence ?? null,
                evidence: claim.claim.evidenceTexts,
              },
            },
          },
          signer,
        );
      } catch (error) {
        if (isTombstoneBlocked(error)) {
          report.beliefsImported = Math.max(0, report.beliefsImported - 1);
          claim.blockedByRetraction = true;
          warnings.push(
            `skipped tombstoned OpenClaw claim ${claim.claimKey} (retracted claim cannot resurrect)`,
          );
          continue;
        }
        throw error;
      }
    }
  }

  return report;
}

/**
 * The verbatim quote that justifies a claim: the claim text itself when it is in
 * the page body, otherwise an explicit `evidence` quote that is in the body.
 *
 * The frontmatter is deliberately not consulted: a claim that only exists in
 * its own frontmatter declaration is unsupported prose, not a quote-verified
 * wiki statement.
 */
function findVerbatimQuote(claim: WikiClaim, pageBody: string): string | undefined {
  const text = claim.text.trim();
  if (text.length > 0 && pageBody.includes(text)) return text;
  for (const candidate of claim.evidenceTexts) {
    const quote = candidate.trim();
    if (quote.length > 0 && pageBody.includes(quote)) return quote;
  }
  return undefined;
}

/**
 * Claims can only cite page evidence that is (or will be) active. An existing
 * retracted page evidence row cannot back a quote-verified belief, so its claims
 * are planned as no-ops instead of over-counting `beliefsImported`.
 */
function pageEvidenceUsable(engine: CortexEngine, page: WikiPagePlan): boolean {
  if (page.evidenceBlocked) {
    return isEvidenceStatusAlive(engine.getEvidence(page.evidenceId)?.status ?? "");
  }
  if (page.evidenceExists) {
    return isEvidenceStatusAlive(engine.getEvidence(page.evidenceId)?.status ?? "");
  }
  return true;
}

// ---------------------------------------------------------------------------
// OKF v0.2 importer
// ---------------------------------------------------------------------------

export interface OkfImportReport {
  scopeId: string;
  dryRun: boolean;
  filesScanned: number;
  evidenceImported: number;
  retractedCount: number;
  skippedCount: number;
  warnings: string[];
}

const OKF_RETRACTED_STATUSES = new Set(["retracted", "retired"]);

const OKF_TRUST_TIERS: Readonly<Record<string, IntegrityLevel>> = {
  "trusted_human": "trusted_human",
  "verified_internal": "verified_internal",
  "agent_derived": "agent_derived",
  "untrusted_external": "untrusted_external",
  "human-reviewed": "trusted_human",
  "machine-confirmed": "verified_internal",
  "unverified": "agent_derived",
};

function mapOkfTrustTier(
  front: Record<string, EcosystemYamlValue>,
  warnings: string[],
  relPath: string,
): IntegrityLevel {
  const declared = firstString(front, ["trust_tier", "trustTier"]);
  if (declared) {
    const mapped = OKF_TRUST_TIERS[declared.trim().toLowerCase()];
    if (mapped) return mapped;
    warnings.push(
      `unknown OKF trust_tier '${declared}' in ${relPath}; importing as agent_derived`,
    );
    return "agent_derived";
  }
  const verified = front["verified"];
  if (
    (typeof verified === "string" && verified.trim().length > 0) ||
    verified === true
  ) {
    return "verified_internal";
  }
  return "agent_derived";
}

/**
 * The content an OKF file projects.
 *
 * `okf.ts` renders projection files as `# Evidence <id>` / `# <claimKey>`
 * followed by a blank line and the record body; that heading is presentation,
 * not content, so it is stripped for `type: evidence` / `type: belief` to keep
 * an export → import roundtrip byte-identical to the original record text.
 */
function okfContent(front: Record<string, EcosystemYamlValue>, body: string): string {
  let text = body.replace(/^\r?\n+/u, "");
  const type = firstString(front, ["type"])?.trim().toLowerCase();
  if (type === "evidence" || type === "belief") {
    const heading = /^#[ \t]+[^\r\n]*\r?\n(?:[ \t]*\r?\n)?/u.exec(text);
    if (heading) text = text.slice(heading[0].length);
  }
  if (text.endsWith("\n")) text = text.slice(0, -1);
  return text;
}

function okfMetadata(
  front: Record<string, EcosystemYamlValue>,
  relPath: string,
  integrity: IntegrityLevel,
): Record<string, unknown> {
  return {
    okf: {
      version: front["okf_version"] ?? null,
      path: relPath,
      id: front["id"] ?? null,
      type: front["type"] ?? null,
      title: firstString(front, ["title"]) ?? null,
      status: firstString(front, ["status"]) ?? null,
      claim_key: front["claim_key"] ?? null,
      scope: front["scope"] ?? null,
      trust_tier: firstString(front, ["trust_tier"]) ?? null,
      integrity,
      verified: front["verified"] ?? null,
      sources: stringValues(front["sources"]),
      generated: front["generated"] ?? null,
      stale_after: front["stale_after"] ?? null,
      valid_from: front["valid_from"] ?? null,
      valid_until: front["valid_until"] ?? null,
    },
  };
}

function parseOkfMajor(version: string | undefined): number | undefined {
  if (!version) return undefined;
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/u.exec(version.trim());
  if (!match) return undefined;
  return Number.parseInt(match[1] as string, 10);
}

interface OkfFilePlan {
  relPath: string;
  sourceUri: string;
  evidenceId: string;
  content: string;
  integrity: IntegrityLevel;
  metadata: Record<string, unknown>;
  retracted: boolean;
  evidenceExists: boolean;
  evidenceTombstoned: boolean;
}

/**
 * Every *active* evidence row previously imported at one exact OKF sourceUri,
 * regardless of which body version produced it.
 *
 * `listEvidenceBySource` has a tail-segment fallback for clean filenames, so the
 * result is filtered back to the exact URI: retraction must never reach a
 * neighbouring source.
 */
function activeOkfEvidenceAtSource(
  engine: CortexEngine,
  scopeId: string,
  sourceUri: string,
): EvidenceRecord[] {
  return engine
    .listEvidenceBySource(scopeId, sourceUri, 500)
    .filter((record) => record.sourceUri === sourceUri && record.status === "active");
}

/**
 * Import a directory of Google OKF v0.2 Markdown files.
 *
 * Each file is recorded as signed `okf://<relPath>` evidence. `trust_tier` is
 * mapped onto the Cortex integrity ladder, `stale_after` is preserved in
 * metadata, and a `status: "retracted"` / `"retired"` file retracts its earlier
 * import instead of writing new evidence. Re-running imports zero duplicates
 * and never resurrects a retracted entry.
 */
export async function importOkfDirectory(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  dirPath: string,
  options: EcosystemImportOptions = {},
): Promise<OkfImportReport> {
  ensureImportableRoot(engine, signer, dirPath);
  const dryRun = options.dryRun ?? false;
  const warnings: string[] = [];
  const files = collectMarkdownFiles(dirPath, warnings);
  const scopeId = resolveEcosystemScope(
    engine,
    signer,
    options.scopeId,
    `okf ${basename(dirPath) || "import"}`,
    dryRun,
    warnings,
  );
  const report: OkfImportReport = {
    scopeId,
    dryRun,
    filesScanned: files.length,
    evidenceImported: 0,
    retractedCount: 0,
    skippedCount: 0,
    warnings,
  };

  const plans: OkfFilePlan[] = [];
  for (const file of files) {
    const raw = readMarkdown(file, warnings);
    if (raw === undefined) {
      report.skippedCount += 1;
      continue;
    }
    const { front, body, hasFrontmatter } = parseMarkdownFrontmatter(raw);
    if (!hasFrontmatter) {
      warnings.push(`OKF file ${file.relPath} has no frontmatter; importing it as plain evidence`);
    }
    const version = firstString(front, ["okf_version", "okfVersion"]);
    const major = parseOkfMajor(version);
    if (version !== undefined && major !== 0) {
      report.skippedCount += 1;
      warnings.push(
        `skipped OKF file ${file.relPath}: unsupported okf_version '${version}' (supports 0.x)`,
      );
      continue;
    }
    if (version === undefined && hasFrontmatter) {
      warnings.push(`OKF file ${file.relPath} declares no okf_version; reading it leniently`);
    }
    const status = (firstString(front, ["status"]) ?? "").trim().toLowerCase();
    const retracted = OKF_RETRACTED_STATUSES.has(status);
    const content = okfContent(front, body);
    if (content.trim().length === 0) {
      report.skippedCount += 1;
      warnings.push(`skipped empty OKF file ${file.relPath}`);
      continue;
    }
    const sourceUri = `okf://${file.relPath}`;
    const evidenceId = importEvidenceId(scopeId, sourceUri, content);
    const existing = engine.getEvidence(evidenceId);
    const integrity = mapOkfTrustTier(front, warnings, file.relPath);
    plans.push({
      relPath: file.relPath,
      sourceUri,
      evidenceId,
      content,
      integrity,
      metadata: okfMetadata(front, file.relPath, integrity),
      retracted,
      evidenceExists: Boolean(existing),
      evidenceTombstoned: valueTombstoned(engine, scopeId, content),
    });
  }

  for (const plan of plans) {
    if (plan.retracted) {
      report.retractedCount += 1;
      if (dryRun) continue;
      // Retract every active version imported at this exact sourceUri, not just
      // the current file body: an earlier pre-edit version must not survive.
      for (const record of activeOkfEvidenceAtSource(engine, scopeId, plan.sourceUri)) {
        engine.forget(
          { scopeId, evidenceId: record.id, reason: "okf:retracted" },
          signer,
        );
      }
      continue;
    }
    if (plan.evidenceExists) {
      report.skippedCount += 1;
      continue;
    }
    if (plan.evidenceTombstoned) {
      report.skippedCount += 1;
      warnings.push(
        `skipped tombstoned OKF entry ${plan.sourceUri} (value-keyed tombstone)`,
      );
      continue;
    }
    if (dryRun) {
      report.evidenceImported += 1;
      continue;
    }
    try {
      await engine.recordEvidence(
        {
          scopeId,
          content: plan.content,
          sourceUri: plan.sourceUri,
          sourceClass: "import_okf",
          assertedBy: signer.principalId,
          integrity: plan.integrity,
          metadata: plan.metadata,
          evidenceId: plan.evidenceId,
        },
        signer,
      );
      report.evidenceImported += 1;
    } catch (error) {
      if (isTombstoneBlocked(error)) {
        report.skippedCount += 1;
        warnings.push(
          `skipped tombstoned OKF entry ${plan.sourceUri} (value-keyed tombstone)`,
        );
        continue;
      }
      throw error;
    }
  }

  return report;
}
