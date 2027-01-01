/**
 * Spec 24 §7 — project deterministic `extractCodeGraph()` output into
 * strongly-typed, provenance-backed code graph entities and edges.
 *
 * Design rules:
 * 1. Namespaced entities — `code:file:<path>` and
 *    `code:symbol:<path>#<qualifiedName>` — never collide with prose
 *    people/org/concept entities.
 * 2. Every row carries exact provenance (scope, evidence, path, revision,
 *    content hash, span and verbatim quote).
 * 3. Strict call resolution: `CALLS` is `resolutionStatus: "resolved"` only
 *    when the callee is an unambiguous same-file definition, an unambiguous
 *    imported symbol binding, or an explicit receiver on a local module.
 *    Ambiguous bare names and external/untyped receivers stay
 *    `unresolved_candidate`.
 * 4. Stable IDs are SHA-256 over canonical tuples:
 *    edges — `(scopeId, predicate, fromKey, toKey, locator)`;
 *    entities — `(scopeId, "code_entity", entityKey)`.
 * 5. Per-file symbol and edge caps emit explicit truncation counters.
 */

import { createHash } from "node:crypto";

import type {
  CodeEdgePredicate,
  CodeGraphExtraction,
  CodeImport,
  CodeLanguage,
  CodeSymbol,
  CodeSymbolKind,
} from "./code-graph.ts";

export const DEFAULT_MAX_SYMBOLS_PER_FILE = 500;
export const DEFAULT_MAX_EDGES_PER_FILE = 2_000;

export type CodeEntityKind = "file" | "symbol";
export type CodeImportKind = "local" | "external";
export type CodeResolutionStatus = "resolved" | "unresolved_candidate";

export type CodeResolutionReason =
  | "parser_definition"
  | "local_symbol"
  | "local_module"
  | "external_symbol"
  | "external_package"
  | "same_file_definition"
  | "same_file_method"
  | "imported_symbol"
  | "explicit_receiver_method"
  | "explicit_package_member"
  | "ambiguous_same_file_name"
  | "ambiguous_import_binding"
  | "external_untyped_receiver"
  | "unresolved_target";

export interface CodeProvenance {
  scopeId: string;
  evidenceId: string;
  filePath: string;
  gitRevision: string;
  contentHash: string;
  startLine: number;
  endLine: number;
  locator: string;
  quote: string;
}

export interface CodeEntityRow {
  rowType: "code_entity";
  namespace: "code";
  id: string;
  entityKey: string;
  entityKind: CodeEntityKind;
  name: string;
  qualifiedName: string;
  language: CodeLanguage;
  symbolKind?: CodeSymbolKind;
  exported?: boolean;
  signature?: string;
  parentKey?: string;
  scopeId: string;
  evidenceId: string;
  filePath: string;
  gitRevision: string;
  contentHash: string;
  startLine: number;
  endLine: number;
  quote: string;
  provenance: CodeProvenance;
}

export interface CodeEdgeRow {
  rowType: "code_edge";
  namespace: "code";
  id: string;
  predicate: CodeEdgePredicate;
  fromKey: string;
  toKey: string;
  resolutionStatus: CodeResolutionStatus;
  resolutionReason: CodeResolutionReason;
  locator: string;
  scopeId: string;
  evidenceId: string;
  filePath: string;
  gitRevision: string;
  contentHash: string;
  startLine: number;
  endLine: number;
  quote: string;
  provenance: CodeProvenance;
  /** Present on `IMPORTS` rows. */
  importKind?: CodeImportKind;
  /** Imported module specifier as written. */
  specifier?: string;
  /** Imported symbol/local binding (`*` for module-only imports). */
  importedName?: string;
  /** Resolved module target key (local file or external package). */
  moduleKey?: string;
  /** Candidate target keys for `unresolved_candidate` rows. */
  candidateKeys?: string[];
}

export interface CodeProjectionTruncation {
  maxSymbolsPerFile: number;
  maxEdgesPerFile: number;
  symbolsDiscovered: number;
  symbolsEmitted: number;
  symbolsTruncated: number;
  edgesDiscovered: number;
  edgesEmitted: number;
  edgesTruncated: number;
  edgesTruncatedBySymbolCap: number;
  edgesTruncatedByEdgeCap: number;
  truncated: boolean;
}

export interface CodeGraphProjection {
  scopeId: string;
  evidenceId: string;
  filePath: string;
  gitRevision: string;
  contentHash: string;
  language: CodeLanguage;
  entities: CodeEntityRow[];
  edges: CodeEdgeRow[];
  truncation: CodeProjectionTruncation;
  truncated: boolean;
}

export interface CodeGraphProjectionOptions {
  scopeId: string;
  evidenceId: string;
  filePath: string;
  gitRevision: string;
  contentHash: string;
  /** Optional normalized or raw source; enables exact source-line quotes. */
  source?: string;
  /** Optional repo file list for exact extensionless local import resolution. */
  knownFiles?: readonly string[];
  maxSymbolsPerFile?: number;
  maxEdgesPerFile?: number;
  /** Aliases for the per-file caps. */
  maxSymbols?: number;
  maxEdges?: number;
}

// ---------------------------------------------------------------------------
// Keys, IDs and canonical locators
// ---------------------------------------------------------------------------

export function codeFileKey(filePath: string): string {
  return `code:file:${filePath}`;
}

export function codeSymbolKey(filePath: string, qualifiedName: string): string {
  return `code:symbol:${filePath}#${qualifiedName}`;
}

export function codeExternalModuleKey(specifier: string): string {
  return `code:external:${specifier}`;
}

export function codeExternalSymbolKey(specifier: string, name: string): string {
  return `code:external:${specifier}#${name}`;
}

export function codeUnresolvedKey(filePath: string, name: string): string {
  return `code:unresolved:${filePath}#${name}`;
}

export function formatCodeLocator(filePath: string, startLine: number, endLine: number): string {
  return `${filePath}:${startLine}-${endLine}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export interface CodeEdgeIdInput {
  scopeId: string;
  predicate: CodeEdgePredicate;
  fromKey: string;
  toKey: string;
  locator: string;
}

/** SHA-256 over canonical `(scopeId, predicate, fromKey, toKey, locator)`. */
export function codeEdgeId(input: CodeEdgeIdInput): string {
  return sha256(
    JSON.stringify([input.scopeId, input.predicate, input.fromKey, input.toKey, input.locator]),
  );
}

/** SHA-256 over canonical `(scopeId, "code_entity", entityKey)`. */
export function codeEntityId(scopeId: string, entityKey: string): string {
  return sha256(JSON.stringify([scopeId, "code_entity", entityKey]));
}

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

const TS_JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

function normalizePosix(value: string): string {
  const parts = value.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else out.push("..");
    } else {
      out.push(part);
    }
  }
  return out.join("/");
}

function dirnamePosix(value: string): string {
  const index = value.lastIndexOf("/");
  return index === -1 ? "" : value.slice(0, index);
}

function joinPosix(base: string, rest: string): string {
  if (base.length === 0) return rest;
  if (rest.length === 0) return base;
  return `${base}/${rest}`;
}

function extensionOf(value: string): string {
  const base = value.slice(value.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

function findCrateRoot(fromFile: string): string {
  if (fromFile.startsWith("src/")) return "src";
  const marker = fromFile.lastIndexOf("/src/");
  if (marker >= 0) return `${fromFile.slice(0, marker)}/src`;
  return dirnamePosix(fromFile);
}

const normalizedKnownFilesCache = new WeakMap<readonly string[], ReadonlySet<string>>();
const EMPTY_KNOWN_FILES = new Set<string>();

function normalizedKnownFilesSet(knownFiles: readonly string[] | undefined): ReadonlySet<string> {
  if (!knownFiles || knownFiles.length === 0) return EMPTY_KNOWN_FILES;
  const cached = normalizedKnownFilesCache.get(knownFiles);
  if (cached !== undefined) return cached;
  const built = new Set(knownFiles.map(normalizePosix));
  normalizedKnownFilesCache.set(knownFiles, built);
  return built;
}

function resolveLocalModulePath(
  fromFile: string,
  specifier: string,
  language: CodeLanguage,
  knownFiles: readonly string[] | undefined,
): string {
  const known = normalizedKnownFilesSet(knownFiles);
  const file = normalizePosix(fromFile);
  const dir = dirnamePosix(file);

  if (language === "python") {
    const dots = /^\.+/.exec(specifier)?.[0].length ?? 0;
    const rest = specifier.slice(dots).replace(/\./g, "/");
    let baseDir = dir;
    for (let index = 1; index < Math.max(1, dots); index += 1) {
      baseDir = dirnamePosix(baseDir);
    }
    const base = rest.length > 0 ? normalizePosix(joinPosix(baseDir, rest)) : normalizePosix(joinPosix(baseDir, "__init__"));
    if (base.endsWith(".py")) return base;
    const direct = `${base}.py`;
    const init = `${base}/__init__.py`;
    if (known.has(direct)) return direct;
    if (known.has(init)) return init;
    return direct;
  }

  if (language === "rust") {
    let base: string;
    if (specifier === "crate" || specifier.startsWith("crate::")) {
      const rest = specifier.slice("crate".length).replace(/^::/, "").replace(/::/g, "/");
      base = normalizePosix(joinPosix(findCrateRoot(file), rest.length > 0 ? rest : "lib"));
    } else if (specifier === "self" || specifier.startsWith("self::")) {
      const rest = specifier.slice("self".length).replace(/^::/, "").replace(/::/g, "/");
      base = normalizePosix(joinPosix(dir, rest.length > 0 ? rest : "mod"));
    } else if (specifier === "super" || specifier.startsWith("super::")) {
      const rest = specifier.slice("super".length).replace(/^::/, "").replace(/::/g, "/");
      const parent = dirnamePosix(dir);
      base = normalizePosix(joinPosix(parent, rest.length > 0 ? rest : "mod"));
    } else {
      const clean = specifier.startsWith(".") ? specifier : specifier.replace(/::/g, "/");
      base = normalizePosix(joinPosix(dir, clean));
    }
    if (base.endsWith(".rs")) return base;
    const direct = `${base}.rs`;
    const mod = `${base}/mod.rs`;
    if (known.has(direct)) return direct;
    if (known.has(mod)) return mod;
    return direct;
  }

  // TypeScript / JavaScript relative specifier.
  const base = normalizePosix(joinPosix(dir, specifier));
  if (TS_JS_EXTENSIONS.some((ext) => base.endsWith(ext))) return base;
  const currentExt = extensionOf(file);
  const exts: string[] = TS_JS_EXTENSIONS.includes(currentExt as (typeof TS_JS_EXTENSIONS)[number])
    ? [currentExt, ...TS_JS_EXTENSIONS.filter((ext) => ext !== currentExt)]
    : [...TS_JS_EXTENSIONS];
  const direct = exts.map((ext) => `${base}${ext}`);
  const indexes = exts.map((ext) => `${base}/index${ext}`);
  for (const candidate of [...direct, ...indexes]) {
    if (known.has(candidate)) return candidate;
  }
  if (specifier.endsWith("/")) return `${base}/index${exts[0] as string}`;
  return `${base}${exts[0] as string}`;
}

interface ResolvedImportModule {
  importKind: CodeImportKind;
  moduleKey: string;
  resolvedPath?: string;
  specifier: string;
}

function resolveImportModule(
  entry: CodeImport,
  language: CodeLanguage,
  filePath: string,
  knownFiles: readonly string[] | undefined,
): ResolvedImportModule {
  const local = entry.isRelative || (language === "go" && entry.specifier.startsWith("."));
  if (local) {
    const resolvedPath = resolveLocalModulePath(filePath, entry.specifier, language, knownFiles);
    return {
      importKind: "local",
      moduleKey: codeFileKey(resolvedPath),
      resolvedPath,
      specifier: entry.specifier,
    };
  }
  return {
    importKind: "external",
    moduleKey: codeExternalModuleKey(entry.specifier),
    specifier: entry.specifier,
  };
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

interface ProjectedSymbol {
  symbol: CodeSymbol;
  entityKey: string;
  qualifiedName: string;
  parentKey: string;
}

interface MutableProvenanceInput {
  startLine: number;
  endLine: number;
  quote: string;
}

function clampCap(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

export function projectCodeGraphToRows(
  parsed: CodeGraphExtraction,
  options: CodeGraphProjectionOptions,
): CodeGraphProjection {
  const filePath = options.filePath;
  const language = parsed.language;
  const fileKey = codeFileKey(filePath);
  const maxSymbols = clampCap(
    options.maxSymbolsPerFile ?? options.maxSymbols,
    DEFAULT_MAX_SYMBOLS_PER_FILE,
  );
  const maxEdges = clampCap(
    options.maxEdgesPerFile ?? options.maxEdges,
    DEFAULT_MAX_EDGES_PER_FILE,
  );

  const normalizedSource = options.source?.replace(/\r\n?/g, "\n");
  const sourceLines = normalizedSource?.split("\n");
  const lineQuote = (lineNo: number, fallback: string): string => {
    const raw = sourceLines?.[lineNo - 1];
    if (raw !== undefined) {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed.length > 240 ? trimmed.slice(0, 240) : trimmed;
    }
    const trimmedFallback = fallback.trim();
    return trimmedFallback.length > 240 ? trimmedFallback.slice(0, 240) : trimmedFallback;
  };

  const makeProvenance = (
    scopeId: string,
    evidenceId: string,
    gitRevision: string,
    contentHash: string,
    span: MutableProvenanceInput,
  ): CodeProvenance => ({
    scopeId,
    evidenceId,
    filePath,
    gitRevision,
    contentHash,
    startLine: span.startLine,
    endLine: span.endLine,
    locator: formatCodeLocator(filePath, span.startLine, span.endLine),
    quote: span.quote,
  });

  const lastKnownLine = Math.max(
    1,
    ...parsed.symbols.map((symbol) => symbol.endLine),
    ...parsed.imports.map((entry) => entry.line),
    ...parsed.edges.map((edge) => edge.line),
    sourceLines?.length ?? 1,
  );
  const firstNonEmptySourceLine = sourceLines?.find((line) => line.trim().length > 0)?.trim();
  const fileQuote = lineQuote(1, firstNonEmptySourceLine ?? filePath);
  const fileProvenance = makeProvenance(
    options.scopeId,
    options.evidenceId,
    options.gitRevision,
    options.contentHash,
    { startLine: 1, endLine: lastKnownLine, quote: fileQuote },
  );
  const fileEntity: CodeEntityRow = {
    rowType: "code_entity",
    namespace: "code",
    id: codeEntityId(options.scopeId, fileKey),
    entityKey: fileKey,
    entityKind: "file",
    name: filePath,
    qualifiedName: filePath,
    language,
    scopeId: options.scopeId,
    evidenceId: options.evidenceId,
    filePath,
    gitRevision: options.gitRevision,
    contentHash: options.contentHash,
    startLine: 1,
    endLine: lastKnownLine,
    quote: fileQuote,
    provenance: fileProvenance,
  };

  // ---- Symbol ownership and qualified names ------------------------------
  const symbolById = new Map<string, CodeSymbol>();
  for (const symbol of parsed.symbols) symbolById.set(symbol.id, symbol);

  const parentIdByChild = new Map<string, string>();
  for (const edge of parsed.edges) {
    if (edge.predicate !== "DEFINES") continue;
    if (edge.fromSymbol.startsWith("file:")) continue;
    if (!symbolById.has(edge.fromSymbol) || !symbolById.has(edge.toSymbol)) continue;
    if (edge.fromSymbol === edge.toSymbol) continue;
    const existing = parentIdByChild.get(edge.toSymbol);
    if (existing === undefined) {
      parentIdByChild.set(edge.toSymbol, edge.fromSymbol);
      continue;
    }
    if (existing === edge.fromSymbol) continue;
    const existingSymbol = symbolById.get(existing);
    const nextSymbol = symbolById.get(edge.fromSymbol);
    const existingSpan =
      existingSymbol === undefined ? Number.POSITIVE_INFINITY : existingSymbol.endLine - existingSymbol.startLine;
    const nextSpan =
      nextSymbol === undefined ? Number.POSITIVE_INFINITY : nextSymbol.endLine - nextSymbol.startLine;
    if (nextSpan < existingSpan || (nextSpan === existingSpan && edge.fromSymbol < existing)) {
      parentIdByChild.set(edge.toSymbol, edge.fromSymbol);
    }
  }

  const qualifiedCache = new Map<string, string>();
  const qualifiedNameOf = (symbol: CodeSymbol, visiting: Set<string>): string => {
    const cached = qualifiedCache.get(symbol.id);
    if (cached !== undefined) return cached;
    const parentId = parentIdByChild.get(symbol.id);
    const parent = parentId === undefined ? undefined : symbolById.get(parentId);
    if (parent === undefined || visiting.has(symbol.id)) return symbol.name;
    visiting.add(symbol.id);
    const name = `${qualifiedNameOf(parent, visiting)}.${symbol.name}`;
    visiting.delete(symbol.id);
    qualifiedCache.set(symbol.id, name);
    return name;
  };

  const orderedSymbols = [...parsed.symbols].sort(
    (left, right) =>
      left.startLine - right.startLine ||
      left.endLine - right.endLine ||
      (left.name < right.name ? -1 : left.name > right.name ? 1 : 0) ||
      (left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );

  const projectedSymbols: ProjectedSymbol[] = [];
  const keyBySymbolId = new Map<string, string>();
  const usedKeys = new Set<string>();
  for (const symbol of orderedSymbols) {
    const qualifiedName = qualifiedNameOf(symbol, new Set());
    let entityKey = codeSymbolKey(filePath, qualifiedName);
    if (usedKeys.has(entityKey)) {
      entityKey = codeSymbolKey(filePath, `${qualifiedName}@${symbol.startLine}`);
    }
    usedKeys.add(entityKey);
    const parentId = parentIdByChild.get(symbol.id);
    const parentKey =
      parentId !== undefined && keyBySymbolId.has(parentId)
        ? (keyBySymbolId.get(parentId) as string)
        : parentId !== undefined
          ? codeSymbolKey(filePath, qualifiedNameOf(symbolById.get(parentId) as CodeSymbol, new Set()))
          : fileKey;
    const projected: ProjectedSymbol = { symbol, entityKey, qualifiedName, parentKey };
    projectedSymbols.push(projected);
    keyBySymbolId.set(symbol.id, entityKey);
    // Make parent keys resolve against already-assigned collision suffixes.
    if (parentId !== undefined) projected.parentKey = keyBySymbolId.get(parentId) ?? parentKey;
  }

  // Resolve parent keys once all symbol keys are known (handles ordering).
  for (const projected of projectedSymbols) {
    const parentId = parentIdByChild.get(projected.symbol.id);
    projected.parentKey = parentId === undefined ? fileKey : (keyBySymbolId.get(parentId) ?? fileKey);
  }

  const retainedSymbols = projectedSymbols.slice(0, maxSymbols);
  const droppedSymbolKeys = new Set(projectedSymbols.slice(maxSymbols).map((entry) => entry.entityKey));

  const entities: CodeEntityRow[] = [fileEntity];
  for (const projected of retainedSymbols) {
    const symbol = projected.symbol;
    const quote = lineQuote(symbol.startLine, symbol.signature);
    const provenance = makeProvenance(
      options.scopeId,
      options.evidenceId,
      options.gitRevision,
      options.contentHash,
      { startLine: symbol.startLine, endLine: symbol.endLine, quote },
    );
    entities.push({
      rowType: "code_entity",
      namespace: "code",
      id: codeEntityId(options.scopeId, projected.entityKey),
      entityKey: projected.entityKey,
      entityKind: "symbol",
      name: symbol.name,
      qualifiedName: projected.qualifiedName,
      language,
      symbolKind: symbol.kind,
      exported: symbol.exported,
      signature: symbol.signature,
      parentKey: projected.parentKey,
      scopeId: options.scopeId,
      evidenceId: options.evidenceId,
      filePath,
      gitRevision: options.gitRevision,
      contentHash: options.contentHash,
      startLine: symbol.startLine,
      endLine: symbol.endLine,
      quote,
      provenance,
    });
  }

  // ---- Typed edge construction -------------------------------------------
  const edgeRows = new Map<string, CodeEdgeRow>();
  const addEdge = (
    input: {
      predicate: CodeEdgePredicate;
      fromKey: string;
      toKey: string;
      span: MutableProvenanceInput;
      resolutionStatus: CodeResolutionStatus;
      resolutionReason: CodeResolutionReason;
    } & Partial<
      Pick<CodeEdgeRow, "importKind" | "specifier" | "importedName" | "moduleKey" | "candidateKeys">
    >,
  ): void => {
    const provenance = makeProvenance(
      options.scopeId,
      options.evidenceId,
      options.gitRevision,
      options.contentHash,
      input.span,
    );
    const id = codeEdgeId({
      scopeId: options.scopeId,
      predicate: input.predicate,
      fromKey: input.fromKey,
      toKey: input.toKey,
      locator: provenance.locator,
    });
    const row: CodeEdgeRow = {
      rowType: "code_edge",
      namespace: "code",
      id,
      predicate: input.predicate,
      fromKey: input.fromKey,
      toKey: input.toKey,
      resolutionStatus: input.resolutionStatus,
      resolutionReason: input.resolutionReason,
      locator: provenance.locator,
      scopeId: options.scopeId,
      evidenceId: options.evidenceId,
      filePath,
      gitRevision: options.gitRevision,
      contentHash: options.contentHash,
      startLine: provenance.startLine,
      endLine: provenance.endLine,
      quote: provenance.quote,
      provenance,
      ...(input.importKind !== undefined ? { importKind: input.importKind } : {}),
      ...(input.specifier !== undefined ? { specifier: input.specifier } : {}),
      ...(input.importedName !== undefined ? { importedName: input.importedName } : {}),
      ...(input.moduleKey !== undefined ? { moduleKey: input.moduleKey } : {}),
      ...(input.candidateKeys !== undefined ? { candidateKeys: input.candidateKeys } : {}),
    };
    const existing = edgeRows.get(id);
    if (existing === undefined) {
      edgeRows.set(id, row);
    } else if (
      existing.resolutionStatus === "unresolved_candidate" &&
      row.resolutionStatus === "resolved"
    ) {
      edgeRows.set(id, row);
    }
  };

  const fromKeyFor = (fromSymbol: string): string => {
    if (fromSymbol.startsWith("file:")) return fileKey;
    return keyBySymbolId.get(fromSymbol) ?? fileKey;
  };

  // DEFINES — deterministic parser facts.
  for (const edge of parsed.edges) {
    if (edge.predicate !== "DEFINES") continue;
    const target = symbolById.get(edge.toSymbol);
    if (target === undefined) continue;
    const targetKey = keyBySymbolId.get(target.id);
    if (targetKey === undefined) continue;
    const fromKey = fromKeyFor(edge.fromSymbol);
    if (fromKey === fileKey && !edge.fromSymbol.startsWith("file:")) continue;
    const quote = lineQuote(target.startLine, target.signature);
    addEdge({
      predicate: "DEFINES",
      fromKey,
      toKey: targetKey,
      span: { startLine: target.startLine, endLine: target.endLine, quote },
      resolutionStatus: "resolved",
      resolutionReason: "parser_definition",
    });
  }

  // IMPORTS — one edge per resolved binding; module edge when no bindings.
  const importModules = parsed.imports.map((entry) => ({
    entry,
    module: resolveImportModule(entry, language, filePath, options.knownFiles),
  }));
  for (const { entry, module } of importModules) {
    const quote = lineQuote(entry.line, entry.specifier);
    const span = { startLine: entry.line, endLine: entry.line, quote };
    const bindings =
      language === "go" || entry.symbols.length === 0 ? ["*"] : entry.symbols;
    for (const binding of bindings) {
      const isModuleOnly = binding === "*";
      const isLocal = module.importKind === "local";
      const toKey = isModuleOnly
        ? module.moduleKey
        : isLocal
          ? codeSymbolKey(module.resolvedPath as string, binding)
          : codeExternalSymbolKey(entry.specifier, binding);
      const reason: CodeResolutionReason = isModuleOnly
        ? isLocal
          ? "local_module"
          : "external_package"
        : isLocal
          ? "local_symbol"
          : "external_symbol";
      addEdge({
        predicate: "IMPORTS",
        fromKey: fileKey,
        toKey,
        span,
        resolutionStatus: "resolved",
        resolutionReason: reason,
        importKind: module.importKind,
        specifier: entry.specifier,
        importedName: binding,
        moduleKey: module.moduleKey,
      });
    }
  }

  // ---- CALLS — strict resolution discipline ------------------------------
  const symbolsByName = new Map<string, CodeSymbol[]>();
  for (const projected of projectedSymbols) {
    const list = symbolsByName.get(projected.symbol.name) ?? [];
    list.push(projected.symbol);
    symbolsByName.set(projected.symbol.name, list);
  }
  const entityKeyOfSymbolName = (name: string, symbol: CodeSymbol): string =>
    keyBySymbolId.get(symbol.id) ?? codeSymbolKey(filePath, name);

  const specifiersByLocal = new Map<string, Set<string>>();
  for (const entry of parsed.imports) {
    if (language === "go") continue;
    for (const localName of entry.symbols) {
      const set = specifiersByLocal.get(localName) ?? new Set<string>();
      set.add(entry.specifier);
      specifiersByLocal.set(localName, set);
    }
  }
  const localBindingUnambiguous = (localName: string): boolean =>
    (specifiersByLocal.get(localName)?.size ?? 0) <= 1;

  for (const edge of parsed.edges) {
    if (edge.predicate !== "CALLS") continue;
    const fromKey = fromKeyFor(edge.fromSymbol);
    const startLine = edge.line;
    const spanBase = (quote: string): MutableProvenanceInput => ({
      startLine,
      endLine: startLine,
      quote,
    });

    const targetSymbol = symbolById.get(edge.toSymbol);
    if (targetSymbol !== undefined) {
      const candidates = symbolsByName.get(targetSymbol.name) ?? [targetSymbol];
      const candidateKeys = sortedUnique(
        candidates.map((candidate) => entityKeyOfSymbolName(candidate.name, candidate)),
      );
      const quote = lineQuote(startLine, targetSymbol.name);
      if (candidates.length > 1) {
        addEdge({
          predicate: "CALLS",
          fromKey,
          toKey: codeUnresolvedKey(filePath, targetSymbol.name),
          span: spanBase(quote),
          resolutionStatus: "unresolved_candidate",
          resolutionReason: "ambiguous_same_file_name",
          candidateKeys,
        });
      } else {
        addEdge({
          predicate: "CALLS",
          fromKey,
          toKey: candidateKeys[0] as string,
          span: spanBase(quote),
          resolutionStatus: "resolved",
          resolutionReason: targetSymbol.kind === "method" ? "same_file_method" : "same_file_definition",
          candidateKeys,
        });
      }
      continue;
    }

    const hashIndex = edge.toSymbol.lastIndexOf("#");
    const specifier = hashIndex >= 0 ? edge.toSymbol.slice(0, hashIndex) : edge.toSymbol;
    const callee =
      hashIndex >= 0
        ? edge.toSymbol.slice(hashIndex + 1)
        : edge.toSymbol.includes("/")
          ? (edge.toSymbol.split("/").pop() as string)
          : edge.toSymbol;
    const matchedImports = importModules.filter(({ entry }) => entry.specifier === specifier);
    if (matchedImports.length === 0) {
      addEdge({
        predicate: "CALLS",
        fromKey,
        toKey: codeUnresolvedKey(filePath, callee),
        span: spanBase(lineQuote(startLine, callee)),
        resolutionStatus: "unresolved_candidate",
        resolutionReason: "unresolved_target",
        candidateKeys: sortedUnique([codeUnresolvedKey(filePath, callee)]),
      });
      continue;
    }

    const { entry, module } = matchedImports[0] as (typeof matchedImports)[number];
    const quote = lineQuote(startLine, callee);

    const directBinding = matchedImports.some(({ entry: candidateEntry }) =>
      candidateEntry.symbols.includes(callee),
    );
    if (directBinding) {
      const unambiguousBinding = localBindingUnambiguous(callee);
      const sameFileCandidates = symbolsByName.get(callee) ?? [];
      const candidateKey =
        module.importKind === "local"
          ? codeSymbolKey(module.resolvedPath as string, callee)
          : codeExternalSymbolKey(entry.specifier, callee);
      if (!unambiguousBinding || sameFileCandidates.length > 0) {
        addEdge({
          predicate: "CALLS",
          fromKey,
          toKey: codeUnresolvedKey(filePath, callee),
          span: spanBase(quote),
          resolutionStatus: "unresolved_candidate",
          resolutionReason: "ambiguous_import_binding",
          candidateKeys: sortedUnique([
            candidateKey,
            ...sameFileCandidates.map((candidate) => entityKeyOfSymbolName(candidate.name, candidate)),
          ]),
        });
      } else {
        addEdge({
          predicate: "CALLS",
          fromKey,
          toKey: candidateKey,
          span: spanBase(quote),
          resolutionStatus: "resolved",
          resolutionReason: "imported_symbol",
          candidateKeys: [candidateKey],
        });
      }
      continue;
    }

    // Selector/member call on an imported receiver (`specifier#member`).
    const receiverNames = matchedImports.flatMap(({ entry: candidateEntry }) =>
      candidateEntry.symbols,
    );
    const receiverUnambiguous =
      receiverNames.length === 0 || receiverNames.every((name) => localBindingUnambiguous(name));
    if (!receiverUnambiguous) {
      const candidateKey =
        module.importKind === "local"
          ? codeSymbolKey(module.resolvedPath as string, callee)
          : codeExternalSymbolKey(entry.specifier, callee);
      addEdge({
        predicate: "CALLS",
        fromKey,
        toKey: codeUnresolvedKey(filePath, callee),
        span: spanBase(quote),
        resolutionStatus: "unresolved_candidate",
        resolutionReason: "ambiguous_import_binding",
        candidateKeys: [candidateKey],
      });
      continue;
    }

    if (module.importKind === "local") {
      const resolvedPath = module.resolvedPath as string;
      const sameFileCandidates = symbolsByName.get(callee) ?? [];
      if (sameFileCandidates.length > 1) {
        addEdge({
          predicate: "CALLS",
          fromKey,
          toKey: codeUnresolvedKey(filePath, callee),
          span: spanBase(quote),
          resolutionStatus: "unresolved_candidate",
          resolutionReason: "ambiguous_same_file_name",
          candidateKeys: sortedUnique(
            sameFileCandidates.map((candidate) => entityKeyOfSymbolName(candidate.name, candidate)),
          ),
        });
        continue;
      }
      const candidateKey = codeSymbolKey(resolvedPath, callee);
      addEdge({
        predicate: "CALLS",
        fromKey,
        toKey: candidateKey,
        span: spanBase(quote),
        resolutionStatus: "resolved",
        resolutionReason: "explicit_receiver_method",
        candidateKeys: [candidateKey],
      });
      continue;
    }

    if (language === "go") {
      const candidateKey = codeExternalSymbolKey(entry.specifier, callee);
      addEdge({
        predicate: "CALLS",
        fromKey,
        toKey: candidateKey,
        span: spanBase(quote),
        resolutionStatus: "resolved",
        resolutionReason: "explicit_package_member",
        candidateKeys: [candidateKey],
      });
      continue;
    }

    // External package/untyped receiver: keep as a clearly-labelled candidate.
    const candidateKey = codeExternalSymbolKey(entry.specifier, callee);
    addEdge({
      predicate: "CALLS",
      fromKey,
      toKey: candidateKey,
      span: spanBase(quote),
      resolutionStatus: "unresolved_candidate",
      resolutionReason: "external_untyped_receiver",
      candidateKeys: [candidateKey],
    });
  }

  // ---- Deterministic ordering and caps -----------------------------------
  const allEdges = [...edgeRows.values()].sort((left, right) => {
    const predicateOrder: Record<CodeEdgePredicate, number> = {
      DEFINES: 0,
      IMPORTS: 1,
      CALLS: 2,
    };
    return (
      predicateOrder[left.predicate] - predicateOrder[right.predicate] ||
      left.startLine - right.startLine ||
      (left.fromKey < right.fromKey ? -1 : left.fromKey > right.fromKey ? 1 : 0) ||
      (left.toKey < right.toKey ? -1 : left.toKey > right.toKey ? 1 : 0) ||
      (left.locator < right.locator ? -1 : left.locator > right.locator ? 1 : 0) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    );
  });

  const edgesDiscovered = allEdges.length;
  const edgesAfterSymbolCap = allEdges.filter(
    (edge) => !droppedSymbolKeys.has(edge.fromKey) && !droppedSymbolKeys.has(edge.toKey),
  );
  const edgesTruncatedBySymbolCap = edgesDiscovered - edgesAfterSymbolCap.length;
  const edges = edgesAfterSymbolCap.slice(0, maxEdges);
  const edgesTruncatedByEdgeCap = edgesAfterSymbolCap.length - edges.length;
  const edgesTruncated = edgesTruncatedBySymbolCap + edgesTruncatedByEdgeCap;

  const symbolsTruncated = projectedSymbols.length - retainedSymbols.length;
  const truncated = symbolsTruncated > 0 || edgesTruncated > 0;

  return {
    scopeId: options.scopeId,
    evidenceId: options.evidenceId,
    filePath,
    gitRevision: options.gitRevision,
    contentHash: options.contentHash,
    language,
    entities,
    edges,
    truncation: {
      maxSymbolsPerFile: maxSymbols,
      maxEdgesPerFile: maxEdges,
      symbolsDiscovered: projectedSymbols.length,
      symbolsEmitted: retainedSymbols.length,
      symbolsTruncated,
      edgesDiscovered,
      edgesEmitted: edges.length,
      edgesTruncated,
      edgesTruncatedBySymbolCap,
      edgesTruncatedByEdgeCap,
      truncated,
    },
    truncated,
  };
}
