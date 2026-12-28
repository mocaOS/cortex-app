/**
 * FolderFeeder — turn a directory (Markdown vault, Obsidian vault, docs tree,
 * source tree, institutional document archive) into signed Cortex Evidence
 * with incremental delta sync.
 *
 * Markdown, plain text and source files are chunked verbatim; institutional
 * formats (`.html`, `.csv`, `.docx`, `.pptx`, `.xlsx`, `.xml`, `.epub`, `.pdf`,
 * `.json`, `.yaml`, …) are normalized through `@mocaos/cortex-parsers` first.
 * State lives in a small JSON file: per file we keep the content hash plus the
 * `chunkId -> evidenceId` map. Unchanged files are skipped before any chunking
 * or embedding; edited files only emit evidence for new chunks and only forget
 * chunks that disappeared; deleted files forget every chunk they owned.
 */

import {
  readdirSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  watch as watchFs,
  type FSWatcher,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import { sha256Hex, type CortexEngine, type IntegrityLevel, type PrincipalKeypair } from "@mocaos/cortex-core";
import {
  detectCodeLanguage,
  parseDocument,
  SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS,
} from "@mocaos/cortex-parsers";

import { DEFAULT_MAX_CHARS } from "./chunker.ts";
import { buildProjectedCodeGraphSource } from "./code-projection.ts";
import { createPathFilter } from "./glob.ts";
import {
  forgetChunks,
  ingestTexts,
  type ChunkEvidenceMap,
  type IngestSource,
} from "./ingest.ts";

/**
 * Extensions ingested verbatim (never routed through `parseDocument()`):
 * Markdown, plain text, reStructuredText and source code.
 */
export const VERBATIM_TEXT_EXTENSIONS: readonly string[] = [
  "md",
  "markdown",
  "mdx",
  "txt",
  "text",
  "log",
  "rst",
  "ts",
  "tsx",
  "js",
  "py",
  "rs",
  "go",
];

/**
 * Extensions that are read as bytes and normalized through
 * `parseDocument()` before chunking (institutional documents).
 *
 * Derived from `@mocaos/cortex-parsers`' single authoritative extension list
 * minus {@link VERBATIM_TEXT_EXTENSIONS}, so a newly supported format (`.xlsx`,
 * `.xml`, …) is picked up here without a second hand-maintained list.
 */
export const PARSED_DOCUMENT_EXTENSIONS: readonly string[] = SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS.filter(
  (extension) => !VERBATIM_TEXT_EXTENSIONS.includes(extension),
);

/** File extensions ingested by default (verbatim text plus parsed documents). */
export const DEFAULT_INCLUDE_GLOBS: readonly string[] = [
  ...VERBATIM_TEXT_EXTENSIONS.map((extension) => `**/*.${extension}`),
  ...PARSED_DOCUMENT_EXTENSIONS.map((extension) => `**/*.${extension}`),
];

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** Directories and files never ingested by default. */
export const DEFAULT_EXCLUDE_GLOBS: readonly string[] = [
  "**/.git/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/.next/**",
  "**/.cortex/**",
  "**/*.lock",
  "**/*-lock.json",
  "**/bun.lockb",
];

export interface FolderFileState {
  /** sha256 of the whole file, used to skip unchanged files. */
  hash: string;
  size: number;
  chunks: ChunkEvidenceMap;
}

export interface FolderFeederState {
  version: 1;
  scopeId: string;
  root: string;
  files: Record<string, FolderFileState>;
  updatedAt: number;
}

export type FileChangeAction = "added" | "modified" | "deleted" | "unchanged";

export interface FileChange {
  path: string;
  action: FileChangeAction;
}

export interface FolderSyncStats {
  root: string;
  filesScanned: number;
  filesAdded: number;
  filesModified: number;
  filesDeleted: number;
  filesUnchanged: number;
  chunksAdded: number;
  chunksRetained: number;
  chunksForgotten: number;
  chunksBlocked: number;
  workOrdersCreated: number;
  elapsedMs: number;
  changes: FileChange[];
}

export interface FolderFeederOptions {
  /** Directory to scan. */
  root: string;
  engine: CortexEngine;
  /** Principal that signs every evidence record and work order. */
  signer: PrincipalKeypair;
  scopeId: string;
  /** Glob allow-list, defaults to markdown/docs/source extensions. */
  include?: readonly string[];
  /** Glob deny-list, defaults to VCS/build/lockfile noise. */
  exclude?: readonly string[];
  /** Prose chunk cap passed to the chunker (default 1800). */
  maxChars?: number;
  /** Enqueue an `extract_graph` work order for each newly added chunk. */
  enqueueWorkOrders?: boolean;
  /**
   * Project supported code files through `projectCodeGraphToRows()` and carry
   * the typed graph in evidence metadata (default `true`).
   */
  codeGraph?: boolean;
  /** Overrides the integrity level of recorded evidence. */
  integrity?: IntegrityLevel;
  /** Defaults to `<root>/.cortex/folder-feeder.json`. */
  statePath?: string;
}

export interface FeedWatchOptions {
  debounceMs?: number;
  onSync?: (stats: FolderSyncStats) => void;
  onError?: (error: unknown) => void;
}

export interface FeedWatcher {
  close(): void;
  stop(): void;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function emptyStats(root: string): FolderSyncStats {
  return {
    root,
    filesScanned: 0,
    filesAdded: 0,
    filesModified: 0,
    filesDeleted: 0,
    filesUnchanged: 0,
    chunksAdded: 0,
    chunksRetained: 0,
    chunksForgotten: 0,
    chunksBlocked: 0,
    workOrdersCreated: 0,
    elapsedMs: 0,
    changes: [],
  };
}

export class FolderFeeder {
  readonly root: string;
  readonly statePath: string;
  private readonly engine: CortexEngine;
  private readonly signer: PrincipalKeypair;
  private readonly scopeId: string;
  private readonly maxChars: number;
  private readonly enqueueWorkOrders: boolean;
  private readonly codeGraph: boolean;
  private readonly integrity?: IntegrityLevel;
  private readonly filter: ReturnType<typeof createPathFilter>;
  private readonly stateRel: string;
  private running?: Promise<FolderSyncStats>;

  constructor(options: FolderFeederOptions) {
    this.root = resolve(options.root);
    this.engine = options.engine;
    this.signer = options.signer;
    this.scopeId = options.scopeId;
    this.maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
    this.enqueueWorkOrders = options.enqueueWorkOrders ?? false;
    this.codeGraph = options.codeGraph ?? true;
    this.integrity = options.integrity;
    this.statePath = resolve(options.statePath ?? join(this.root, ".cortex", "folder-feeder.json"));
    const relativeState = toPosix(relative(this.root, this.statePath));
    this.stateRel = relativeState.startsWith("..") ? "" : relativeState;
    const exclude = [...(options.exclude ?? DEFAULT_EXCLUDE_GLOBS)];
    if (this.stateRel.length > 0 && !exclude.includes(this.stateRel)) exclude.push(this.stateRel);
    this.filter = createPathFilter(options.include ?? DEFAULT_INCLUDE_GLOBS, exclude);
  }

  /** Run one incremental sync. Concurrent calls share the in-flight run. */
  async sync(): Promise<FolderSyncStats> {
    if (this.running) return this.running;
    const started = Date.now();
    const run = this.runSync(started);
    this.running = run;
    try {
      return await run;
    } finally {
      this.running = undefined;
    }
  }

  /** Watch the tree and sync after a debounced burst of filesystem events. */
  watch(options: FeedWatchOptions = {}): FeedWatcher {
    const debounceMs = options.debounceMs ?? 150;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        this.sync()
          .then((stats) => options.onSync?.(stats))
          .catch((error: unknown) => options.onError?.(error));
      }, debounceMs);
      (timer as { unref?: () => void }).unref?.();
    };
    const onChange = (_event: string, filename: string | Buffer | null): void => {
      const name = filename ? toPosix(String(filename)) : "";
      if (this.stateRel.length > 0 && name === this.stateRel) return;
      schedule();
    };

    let watcher: FSWatcher;
    try {
      watcher = watchFs(this.root, { recursive: true }, onChange);
    } catch {
      // Platforms without recursive watch still catch top-level edits.
      watcher = watchFs(this.root, onChange);
    }
    const close = (): void => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      watcher.close();
    };
    return { close, stop: close };
  }

  /** Load the persisted state file, or a fresh empty state. */
  loadState(): FolderFeederState {
    if (existsSync(this.statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as FolderFeederState;
        if (parsed.version === 1 && parsed.root === this.root && parsed.scopeId === this.scopeId) {
          return parsed;
        }
      } catch {
        // Corrupt state is rebuilt from a clean full scan.
      }
    }
    return { version: 1, scopeId: this.scopeId, root: this.root, files: {}, updatedAt: 0 };
  }

  private walk(): { files: string[]; complete: boolean } {
    const files: string[] = [];
    let complete = true;
    const stack: string[] = [""];
    while (stack.length > 0) {
      const relDir = stack.pop() as string;
      const absDir = relDir.length === 0 ? this.root : join(this.root, relDir);
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        // An unreadable or temporarily missing directory makes the listing
        // partial: unseen paths must not be inferred deleted.
        complete = false;
        continue;
      }
      for (const entry of entries) {
        const rel = relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!this.filter.isExcluded(`${rel}/`)) stack.push(rel);
          continue;
        }
        if (!entry.isFile()) continue;
        if (this.filter.isExcluded(rel)) continue;
        if (!this.filter.isIncluded(rel)) continue;
        files.push(rel);
      }
    }
    files.sort();
    return { files, complete };
  }

  private async forgetFile(
    state: FolderFeederState,
    rel: string,
    reason: string,
    stats: FolderSyncStats,
  ): Promise<void> {
    const fileState = state.files[rel];
    if (!fileState) return;
    stats.chunksForgotten += forgetChunks(this.engine, this.signer, fileState.chunks, reason);
    delete state.files[rel];
    stats.filesDeleted += 1;
    stats.changes.push({ path: rel, action: "deleted" });
  }

  private async runSync(started: number): Promise<FolderSyncStats> {
    const state = this.loadState();
    const stats = emptyStats(this.root);
    const seen = new Set<string>();
    const listing = this.walk();
    const files = listing.files;
    stats.filesScanned = files.length;
    let dirty = false;

    // A skipped path (read/parse failure, capped or missing content) keeps its
    // previously verified state; it is neither replaced nor inferred deleted.
    const retainPrevious = (rel: string): void => {
      const previous = state.files[rel];
      if (!previous) return;
      stats.filesUnchanged += 1;
      stats.chunksRetained += Object.keys(previous.chunks).length;
      stats.changes.push({ path: rel, action: "unchanged" });
    };
    const isCapped = (document: { warnings: string[]; metadata: Record<string, unknown> }): boolean =>
      document.metadata["truncated"] === true ||
      document.metadata["valid"] === false ||
      document.warnings.some((warning) =>
        /truncat|limit|cap|exceed|maxnodes|maxdepth|stopped|invalid|malformed|parse/i.test(warning),
      );

    interface PendingFile {
      rel: string;
      hash: string;
      size: number;
      action: FileChangeAction;
      source: IngestSource;
    }

    // (primary chunk metadata is carried per source below)
    const pending: PendingFile[] = [];

    // Phase 1 — read, parse and hash every candidate file. Unchanged files
    // short-circuit before any chunking or embedding work.
    for (const rel of files) {
      seen.add(rel);
      const absolute = join(this.root, rel);
      const parsed = PARSED_DOCUMENT_EXTENSIONS.includes(extensionOf(rel));
      let text: string;
      let hash: string;
      let size: number;
      let metadata: Record<string, unknown>;
      let primaryChunkMetadata: Record<string, unknown> | undefined;
      let codeGraphDigest: string | undefined;
      try {
        if (parsed) {
          const bytes = readFileSync(absolute);
          hash = sha256Hex(bytes);
          size = bytes.byteLength;
          const document = await parseDocument(bytes, rel);
          if (isCapped(document)) {
            retainPrevious(rel);
            continue;
          }
          text = document.markdown;
          metadata = {
            feeder: "folder",
            filePath: rel,
            sourceUri: `file://${rel}`,
            documentFormat: document.format,
            documentTitle: document.title,
            byteLength: document.byteLength,
            parserSha256: document.sha256,
            ...(document.warnings.length > 0 ? { parserWarnings: document.warnings } : {}),
          };
        } else {
          text = readFileSync(absolute, "utf8").replace(/^\uFEFF/, "");
          hash = sha256Hex(text);
          size = text.length;
          metadata = { feeder: "folder", filePath: rel, sourceUri: `file://${rel}` };
          const language = this.codeGraph ? detectCodeLanguage(rel) : "unknown";
          if (language !== "unknown") {
            const projected = buildProjectedCodeGraphSource(text, rel, language, {
              scopeId: this.scopeId,
              gitRevision: hash,
              contentHash: hash,
              knownFiles: files,
            });
            text = projected.markdown;
            const { projectedCodeGraph, ...baseMetadata } = projected.metadata;
            metadata = { ...metadata, ...baseMetadata };
            codeGraphDigest = projected.codeGraphDigest;
            if (projectedCodeGraph !== undefined) {
              primaryChunkMetadata = {
                projectedCodeGraph,
                codeGraphDigest: projected.codeGraphDigest,
              };
            }
          }
        }
      } catch {
        // Unreadable or unparseable files retain prior state and are retried.
        retainPrevious(rel);
        continue;
      }
      if (text.trim().length === 0) {
        // Missing extracted content is not evidence of deletion.
        retainPrevious(rel);
        continue;
      }
      const previous = state.files[rel];
      if (previous && previous.hash === hash) {
        stats.filesUnchanged += 1;
        stats.chunksRetained += Object.keys(previous.chunks).length;
        stats.changes.push({ path: rel, action: "unchanged" });
        continue;
      }
      pending.push({
        rel,
        hash,
        size,
        action: previous ? "modified" : "added",
        source: {
          sourceUri: `file://${rel}`,
          sourceClass: "local_file",
          metadata,
          ...(primaryChunkMetadata ? { primaryChunkMetadata } : {}),
          ...(codeGraphDigest !== undefined ? { codeGraphDigest } : {}),
          text,
          ...(previous ? { previous: previous.chunks } : {}),
        },
      });
    }

    // Phase 2 — one chunk-delta pass over every changed file. New chunks from
    // all files share a single batched embed pass/transaction when the engine
    // supports `recordEvidenceBatch()`; retained chunks never re-embed.
    if (pending.length > 0) {
      const outcomes = await ingestTexts(
        this.engine,
        this.signer,
        this.scopeId,
        pending.map((entry) => entry.source),
        {
          maxChars: this.maxChars,
          ...(this.integrity ? { integrity: this.integrity } : {}),
          enqueueWorkOrders: this.enqueueWorkOrders,
          removedReason: "chunk_removed",
        },
      );
      pending.forEach((entry, index) => {
        const outcome = outcomes[index];
        if (!outcome) return;
        state.files[entry.rel] = { hash: entry.hash, size: entry.size, chunks: outcome.chunks };
        stats.chunksAdded += outcome.chunksAdded;
        stats.chunksRetained += outcome.chunksRetained;
        stats.chunksForgotten += outcome.chunksForgotten;
        stats.chunksBlocked += outcome.chunksBlocked;
        stats.workOrdersCreated += outcome.workOrdersCreated;
        stats.filesAdded += entry.action === "added" ? 1 : 0;
        stats.filesModified += entry.action === "modified" ? 1 : 0;
        stats.changes.push({ path: entry.rel, action: entry.action });
        dirty = true;
      });
    }

    // Only a complete listing can prove genuine absence; a partial listing
    // defers deletion inference and retains prior evidence.
    if (listing.complete) {
      for (const rel of Object.keys(state.files)) {
        if (seen.has(rel)) continue;
        await this.forgetFile(state, rel, "source_file_deleted", stats);
        dirty = true;
      }
    }

    if (dirty) {
      state.updatedAt = Date.now();
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(this.statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    }
    stats.elapsedMs = Date.now() - started;
    return stats;
  }
}
