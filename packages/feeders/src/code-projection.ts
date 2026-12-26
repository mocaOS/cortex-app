/**
 * Shared deterministic code-graph projection for folder and git ingestion.
 *
 * Runs the parser's `extractCodeGraph()` and the Wave 60
 * `projectCodeGraphToRows()` once per source file, then serializes the
 * projected graph into evidence metadata so the governed `recordEvidence()`
 * path can persist typed `DEFINES` / `IMPORTS` / resolved `CALLS` rows
 * (ambiguous calls remain `unresolved_candidate`) and rebuild them verbatim.
 */

import { sha256Hex, type ProjectedCodeGraphInput } from "@mocaos/cortex-core";
import {
  extractCodeGraph,
  projectCodeGraphToRows,
  renderCodeGraphMarkdown,
  type CodeGraphExtraction,
  type CodeLanguage,
} from "@mocaos/cortex-parsers";

export interface ProjectedCodeGraphOptions {
  scopeId: string;
  gitRevision: string;
  contentHash: string;
  knownFiles?: readonly string[];
}

export interface ProjectedCodeGraphSource {
  extraction: CodeGraphExtraction;
  markdown: string;
  /** SHA-256 of the canonical projectedCodeGraph JSON (order-independent). */
  codeGraphDigest: string;
  metadata: Record<string, unknown>;
}

/** Deterministic JSON with sorted object keys, used for the graph digest. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

export function buildProjectedCodeGraphSource(
  source: string,
  filePath: string,
  language: CodeLanguage,
  options: ProjectedCodeGraphOptions,
): ProjectedCodeGraphSource {
  const extraction = extractCodeGraph(source, filePath, language);
  const rendered = renderCodeGraphMarkdown(extraction);
  const projection = projectCodeGraphToRows(extraction, {
    scopeId: options.scopeId,
    evidenceId: `pending:${filePath}`,
    filePath,
    gitRevision: options.gitRevision,
    contentHash: options.contentHash,
    source,
    ...(options.knownFiles !== undefined ? { knownFiles: options.knownFiles } : {}),
  });

  const projectedCodeGraph: ProjectedCodeGraphInput = {
    filePath,
    language: extraction.language,
    symbols: projection.entities
      .filter((entity) => entity.entityKind === "symbol")
      .map((entity) => ({
        id: entity.entityKey,
        name: entity.qualifiedName,
        kind: entity.symbolKind ?? "symbol",
        ...(entity.exported !== undefined ? { exported: entity.exported } : {}),
        filePath: entity.filePath,
        startLine: entity.startLine,
        endLine: entity.endLine,
        ...(entity.signature !== undefined ? { signature: entity.signature } : {}),
      })),
    imports: extraction.imports.map((entry) => ({
      specifier: entry.specifier,
      symbols: [...entry.symbols],
      line: entry.line,
      isRelative: entry.isRelative,
    })),
    edges: projection.edges.map((edge) => ({
      fromSymbol: edge.fromKey,
      toSymbol: edge.toKey,
      predicate: edge.predicate,
      filePath: edge.filePath,
      gitRevision: edge.gitRevision,
      startLine: edge.startLine,
      endLine: edge.endLine,
      quote: edge.quote,
      resolution: edge.resolutionStatus === "resolved" ? "resolved" : "unresolved_candidate",
      resolutionReason: edge.resolutionReason,
    })),
    warnings: [...extraction.warnings],
  };

  const codeGraphDigest = sha256Hex(canonicalJson(projectedCodeGraph));

  return {
    extraction,
    markdown: rendered.markdown,
    codeGraphDigest,
    metadata: {
      codeLanguage: extraction.language,
      codeSymbolCount: extraction.symbols.length,
      codeEdgeCount: extraction.edges.length,
      codeImportCount: extraction.imports.length,
      codeSymbols: extraction.symbols.map(
        (symbol) => `${symbol.kind}:${symbol.name}:${symbol.startLine}-${symbol.endLine}`,
      ),
      projectedCodeGraph,
    },
  };
}
