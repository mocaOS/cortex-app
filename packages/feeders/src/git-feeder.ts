/**
 * GitFeeder — ingest tracked files from a git repository as signed Evidence,
 * then follow the commit graph incrementally.
 *
 * Every sync resolves `HEAD`, and from the second sync on reads
 * `git diff --name-status <lastCommit>..HEAD` to process only added, modified,
 * deleted and renamed paths. Deletions and rename sources forget their chunks,
 * modified files go through the same chunk-level delta as file feeders, and the
 * commit watermark advances only after the whole delta has been applied.
 *
 * All git access uses `execFileSync` argument arrays (no shell interpolation).
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  sha256Hex,
  type CortexEngine,
  type IntegrityLevel,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  detectCodeLanguage,
  type CodeLanguage,
} from "@mocaos/cortex-parsers";

import { DEFAULT_MAX_CHARS, chunkMarkdown, verifyChunkTiling } from "./chunker.ts";
import { DEFAULT_EXCLUDE_GLOBS, DEFAULT_INCLUDE_GLOBS } from "./folder-feeder.ts";
import { createPathFilter } from "./glob.ts";
import { buildProjectedCodeGraphSource } from "./code-projection.ts";
import { forgetChunks, ingestText, type ChunkEvidenceMap } from "./ingest.ts";

export interface GitFileState {
  hash: string;
  size: number;
  chunks: ChunkEvidenceMap;
}

export interface GitFeederState {
  version: 1;
  scopeId: string;
  repoDir: string;
  lastCommit: string | null;
  /** Last commit attempted when failures deferred the durable watermark. */
  lastAttemptedCommit?: string | null;
  files: Record<string, GitFileState>;
  updatedAt: number;
}

export type GitChangeAction = "added" | "modified" | "deleted" | "renamed" | "unchanged";

export interface GitChange {
  path: string;
  action: GitChangeAction;
}

export interface GitSyncStats {
  repoDir: string;
  repoName: string;
  previousCommit: string | null;
  commit: string | null;
  initialSync: boolean;
  commitUnchanged: boolean;
  filesScanned: number;
  filesAdded: number;
  filesModified: number;
  filesDeleted: number;
  filesRenamed: number;
  filesUnchanged: number;
  chunksAdded: number;
  chunksRetained: number;
  chunksForgotten: number;
  chunksBlocked: number;
  workOrdersCreated: number;
  elapsedMs: number;
  changes: GitChange[];
}

export interface GitFeederOptions {
  /** Repository working tree to read files from. */
  repoDir: string;
  engine: CortexEngine;
  signer: PrincipalKeypair;
  scopeId: string;
  /** Name used in `git://<repoName>/<path>` source URIs. Defaults to the directory name. */
  repoName?: string;
  include?: readonly string[];
  exclude?: readonly string[];
  maxChars?: number;
  enqueueWorkOrders?: boolean;
  integrity?: IntegrityLevel;
  /**
   * Extract deterministic zero-LLM Code-as-Graph evidence for tracked files
   * whose path resolves to a supported code language (`.ts/.tsx/.js/.jsx/.py/
   * .go/.rs`). Non-code files are always ingested as plain text. Defaults to
   * `true`; set `false` to ingest code files as raw text instead.
   */
  codeGraph?: boolean;
  /** Defaults to `<git-dir>/cortex-feeders/git-feeder.json`. */
  statePath?: string;
}

interface DiffEntry {
  status: string;
  path: string;
  oldPath?: string;
}

function emptyStats(repoDir: string, repoName: string): GitSyncStats {
  return {
    repoDir,
    repoName,
    previousCommit: null,
    commit: null,
    initialSync: false,
    commitUnchanged: false,
    filesScanned: 0,
    filesAdded: 0,
    filesModified: 0,
    filesDeleted: 0,
    filesRenamed: 0,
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

export class GitFeeder {
  readonly repoDir: string;
  readonly repoName: string;
  readonly statePath: string;
  private readonly engine: CortexEngine;
  private readonly signer: PrincipalKeypair;
  private readonly scopeId: string;
  private readonly maxChars: number;
  private readonly enqueueWorkOrders: boolean;
  private readonly integrity?: IntegrityLevel;
  private readonly codeGraph: boolean;
  private readonly filter: ReturnType<typeof createPathFilter>;
  private readonly authorCache = new Map<string, string>();
  private currentTrackedPaths: readonly string[] = [];
  private running?: Promise<GitSyncStats>;

  constructor(options: GitFeederOptions) {
    this.repoDir = resolve(options.repoDir);
    this.repoName = options.repoName ?? basename(this.repoDir);
    this.engine = options.engine;
    this.signer = options.signer;
    this.scopeId = options.scopeId;
    this.maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
    this.enqueueWorkOrders = options.enqueueWorkOrders ?? false;
    this.integrity = options.integrity;
    this.codeGraph = options.codeGraph ?? true;
    this.filter = createPathFilter(
      options.include ?? DEFAULT_INCLUDE_GLOBS,
      options.exclude ?? DEFAULT_EXCLUDE_GLOBS,
    );
    const gitDir = this.git(["rev-parse", "--absolute-git-dir"]).trim();
    this.statePath = resolve(
      options.statePath ?? join(gitDir, "cortex-feeders", "git-feeder.json"),
    );
  }

  async sync(): Promise<GitSyncStats> {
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

  loadState(): GitFeederState {
    if (existsSync(this.statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as GitFeederState;
        if (
          parsed.version === 1 &&
          parsed.repoDir === this.repoDir &&
          parsed.scopeId === this.scopeId
        ) {
          return parsed;
        }
      } catch {
        // Corrupt state is rebuilt from a clean full scan.
      }
    }
    return {
      version: 1,
      scopeId: this.scopeId,
      repoDir: this.repoDir,
      lastCommit: null,
      files: {},
      updatedAt: 0,
    };
  }

  private git(args: string[]): string {
    return execFileSync("git", args, {
      cwd: this.repoDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  private headCommit(): string | null {
    try {
      const head = this.git(["rev-parse", "HEAD"]).trim();
      return head.length > 0 ? head : null;
    } catch {
      return null;
    }
  }

  private commitExists(commit: string): boolean {
    try {
      this.git(["cat-file", "-e", `${commit}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }

  private trackedFiles(): string[] {
    return this.git(["ls-files", "-z"])
      .split("\0")
      .filter((path) => path.length > 0);
  }

  private diffEntries(previousCommit: string, commit: string): DiffEntry[] {
    const output = this.git(["diff", "--name-status", "-z", "-M", `${previousCommit}..${commit}`]);
    const tokens = output.split("\0").filter((token) => token.length > 0);
    const entries: DiffEntry[] = [];
    let index = 0;
    while (index < tokens.length) {
      const status = tokens[index] as string;
      index += 1;
      const letter = status[0] ?? "";
      const first = tokens[index];
      index += 1;
      if (!first) break;
      if (letter === "R" || letter === "C") {
        const second = tokens[index];
        index += 1;
        if (!second) break;
        entries.push({ status: letter, path: second, oldPath: first });
      } else {
        entries.push({ status: letter, path: first });
      }
    }
    return entries;
  }

  private authorFor(path: string): string {
    const cached = this.authorCache.get(path);
    if (cached !== undefined) return cached;
    let author = "";
    try {
      author = this.git(["log", "-1", "--format=%an <%ae>", "--", path]).trim();
    } catch {
      author = "";
    }
    if (author.length === 0) {
      try {
        author = this.git(["log", "-1", "--format=%an <%ae>"]).trim();
      } catch {
        author = "unknown";
      }
    }
    this.authorCache.set(path, author);
    return author;
  }

  private forget(source: GitFeederState, path: string, reason: string, stats: GitSyncStats): void {
    const fileState = source.files[path];
    if (!fileState) return;
    stats.chunksForgotten += forgetChunks(this.engine, this.signer, fileState.chunks, reason);
    delete source.files[path];
  }

  /**
   * Render a supported code file as deterministic Code-as-Graph Markdown.
   *
   * Returns `undefined` when the file is not a supported code language or the
   * structural Markdown would not tile cleanly (so the caller falls back to
   * plain-text ingestion instead of losing provenance).
   */
  private codeGraphSource(
    text: string,
    path: string,
    language: CodeLanguage,
    commit: string,
  ): {
    markdown: string;
    codeGraphDigest: string;
    metadata: Record<string, unknown>;
    primaryChunkMetadata?: Record<string, unknown>;
  } | undefined {
    const projected = buildProjectedCodeGraphSource(text, path, language, {
      scopeId: this.scopeId,
      gitRevision: commit,
      contentHash: sha256Hex(text),
      knownFiles: this.currentTrackedPaths,
    });
    const sourceUri = `git://${this.repoName}/${path}`;
    const tiling = verifyChunkTiling(
      projected.markdown,
      chunkMarkdown(sourceUri, projected.markdown, { maxChars: this.maxChars }),
    );
    if (!tiling.ok) return undefined;
    const { projectedCodeGraph, ...baseMetadata } = projected.metadata;
    return {
      markdown: projected.markdown,
      codeGraphDigest: projected.codeGraphDigest,
      metadata: baseMetadata,
      ...(projectedCodeGraph !== undefined
        ? {
            primaryChunkMetadata: {
              projectedCodeGraph,
              codeGraphDigest: projected.codeGraphDigest,
            },
          }
        : {}),
    };
  }

  private async ingestPath(
    source: GitFeederState,
    path: string,
    commit: string,
    stats: GitSyncStats,
  ): Promise<boolean> {
    const absolute = join(this.repoDir, path);
    let text: string;
    try {
      text = readFileSync(absolute, "utf8").replace(/^\uFEFF/, "");
    } catch {
      // Path is tracked but not present/readable in the working tree (e.g.
      // sparse checkout or interrupted rename): leave its previous state
      // untouched and report failure so the commit watermark does not advance.
      return false;
    }
    const previous = source.files[path];
    const language = detectCodeLanguage(path);
    const useCodeGraph = this.codeGraph && language !== "unknown";
    // Code files hash their graph mode too, so opting in/out (or upgrading a
    // previously raw-text code file) is a real delta instead of "unchanged".
    const hash = useCodeGraph ? sha256Hex(`code\0${text}`) : sha256Hex(text);
    if (previous && previous.hash === hash) {
      stats.filesUnchanged += 1;
      stats.chunksRetained += Object.keys(previous.chunks).length;
      stats.changes.push({ path, action: "unchanged" });
      return true;
    }
    const sourceUri = `git://${this.repoName}/${path}`;
    const codeGraph = useCodeGraph ? this.codeGraphSource(text, path, language, commit) : undefined;
    const outcome = await ingestText(
      this.engine,
      this.signer,
      this.scopeId,
      codeGraph?.markdown ?? text,
      previous?.chunks,
      {
        sourceUri,
        sourceClass: "git_commit",
        metadata: {
          feeder: "git",
          gitRepo: this.repoName,
          gitCommit: commit,
          gitPath: path,
          gitAuthor: this.authorFor(path),
          ...(codeGraph?.metadata ?? {}),
        },
        ...(codeGraph?.primaryChunkMetadata
          ? { primaryChunkMetadata: codeGraph.primaryChunkMetadata }
          : {}),
        ...(codeGraph?.codeGraphDigest !== undefined
          ? { codeGraphDigest: codeGraph.codeGraphDigest }
          : {}),
        maxChars: this.maxChars,
        ...(this.integrity ? { integrity: this.integrity } : {}),
        enqueueWorkOrders: this.enqueueWorkOrders,
        removedReason: "chunk_removed",
      },
    );
    source.files[path] = { hash, size: text.length, chunks: outcome.chunks };
    stats.chunksAdded += outcome.chunksAdded;
    stats.chunksRetained += outcome.chunksRetained;
    stats.chunksForgotten += outcome.chunksForgotten;
    stats.chunksBlocked += outcome.chunksBlocked;
    stats.workOrdersCreated += outcome.workOrdersCreated;
    if (previous) {
      stats.filesModified += 1;
      stats.changes.push({ path, action: "modified" });
    } else {
      stats.filesAdded += 1;
      stats.changes.push({ path, action: "added" });
    }
    return true;
  }

  private async runSync(started: number): Promise<GitSyncStats> {
    const stats = emptyStats(this.repoDir, this.repoName);
    this.authorCache.clear();
    const source = this.loadState();
    stats.previousCommit = source.lastAttemptedCommit ?? source.lastCommit;
    const commit = this.headCommit();
    stats.commit = commit;
    if (!commit) {
      stats.elapsedMs = Date.now() - started;
      return stats;
    }

    const tracked = this.trackedFiles().filter(
      (path) => this.filter.isIncluded(path) && !this.filter.isExcluded(path),
    );
    const trackedSet = new Set(tracked);
    this.currentTrackedPaths = tracked;
    stats.filesScanned = tracked.length;

    const incremental =
      source.lastCommit !== null &&
      source.lastCommit !== commit &&
      this.commitExists(source.lastCommit);

    if (source.lastCommit !== null && source.lastCommit === commit) {
      stats.commitUnchanged = true;
      stats.filesUnchanged = source.lastCommit ? Object.keys(source.files).length : 0;
      stats.elapsedMs = Date.now() - started;
      return stats;
    }

    let dirty = false;
    const failedPaths = new Set<string>();
    // Prior-path entries whose rename destination could not be admitted yet:
    // the safety net below must keep them tracked for the next retry.
    const deferredRetractions = new Set<string>();
    if (incremental) {
      const previousCommit = source.lastCommit as string;
      for (const entry of this.diffEntries(previousCommit, commit)) {
        const status = entry.status[0] ?? "";
        if (status === "D") {
          const before = source.files[entry.path];
          this.forget(source, entry.path, "source_file_deleted", stats);
          if (before) {
            stats.filesDeleted += 1;
            stats.changes.push({ path: entry.path, action: "deleted" });
            dirty = true;
          }
          continue;
        }
        if (status === "R" || status === "C") {
          let destinationAdmitted = true;
          if (trackedSet.has(entry.path)) {
            destinationAdmitted = await this.ingestPath(source, entry.path, commit, stats);
            if (destinationAdmitted) {
              dirty = true;
            } else {
              failedPaths.add(entry.path);
              if (status === "R" && entry.oldPath) deferredRetractions.add(entry.oldPath);
            }
          } else if (status === "R" && entry.oldPath) {
            // Destination filtered out of this scope: retract after admitting
            // the absence decision, same as an ordinary delete.
            destinationAdmitted = true;
          }
          // Admit the destination BEFORE retracting the old path so an
          // interrupted rename never tombstones the prior version.
          if (status === "R" && entry.oldPath && destinationAdmitted) {
            const before = source.files[entry.oldPath];
            this.forget(source, entry.oldPath, "source_file_renamed", stats);
            if (before) {
              stats.filesRenamed += 1;
              stats.changes.push({ path: entry.oldPath, action: "renamed" });
              dirty = true;
            }
          }
          continue;
        }
        // A, M, T and anything else git reports for an existing path.
        if (trackedSet.has(entry.path)) {
          const admitted = await this.ingestPath(source, entry.path, commit, stats);
          if (admitted) {
            dirty = true;
          } else {
            failedPaths.add(entry.path);
          }
        }
      }
    } else {
      stats.initialSync = true;
      for (const path of tracked) {
        const admitted = await this.ingestPath(source, path, commit, stats);
        if (admitted) {
          dirty = true;
        } else {
          failedPaths.add(path);
        }
      }
    }

    // Safety net: state entries that are no longer tracked (deleted between
    // the diff endpoints, branch switches, or a stale watermark) are retracted.
    for (const path of Object.keys(source.files)) {
      if (trackedSet.has(path)) continue;
      if (deferredRetractions.has(path)) continue;
      const before = source.files[path];
      this.forget(source, path, "source_file_deleted", stats);
      if (before) {
        stats.filesDeleted += 1;
        stats.changes.push({ path, action: "deleted" });
        dirty = true;
      }
    }

    // Defer the durable watermark advance whenever any tracked path could not
    // be read/ingested so retrying at the identical commit retries it.
    const advanceWatermark = failedPaths.size === 0;
    if (advanceWatermark && source.lastCommit !== commit) dirty = true;
    if (advanceWatermark) {
      source.lastCommit = commit;
      source.lastAttemptedCommit = null;
    } else {
      // Defer the durable watermark, but remember the attempted commit so the
      // retry reports the interrupted transition while diffing from lastCommit.
      source.lastAttemptedCommit = commit;
      dirty = true;
    }
    if (dirty) {
      source.updatedAt = Date.now();
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(this.statePath, `${JSON.stringify(source, null, 2)}\n`, "utf8");
    }
    stats.elapsedMs = Date.now() - started;
    return stats;
  }
}
