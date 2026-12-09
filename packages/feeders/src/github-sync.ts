/**
 * GitHub / Git repository connections with incremental auto-sync.
 *
 * A connection is a small SQLite row (`git_connections`) that pins a scope to a
 * repository, a branch, a glob set and an optional access token. Tokens are
 * encrypted at rest with AES-256-GCM and never leave the store in plaintext:
 * `GitConnectionRecord` only exposes `hasToken`, and every git stderr line is
 * scrubbed of credentials before it is stored or rethrown.
 *
 * Syncing is content-addressed, not commit-graph based: `HEAD` is resolved,
 * tracked files are filtered through the connection's globs, and each file is
 * compared by sha256 with the `fileSha` recorded in the evidence metadata of
 * the previous sync. Unchanged files are skipped before any chunking or
 * embedding, modified files forget their previous chunks first, and files that
 * disappeared from the repository are forgotten through
 * `engine.forgetBySourcePrefix()` with an explicit reason.
 *
 * All git access uses `execFileSync` argument arrays — zero shell
 * interpolation. Credentials travel as a transient `http.extraHeader` config
 * argument, never in the URL and never in `.git/config`.
 */

import { execFileSync } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";

import {
  CortexError,
  sha256Hex,
  type CortexEngine,
  type DatabaseHandle,
  type EvidenceInput,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { chunkMarkdown } from "./chunker.ts";
import { DEFAULT_EXCLUDE_GLOBS } from "./folder-feeder.ts";
import { createPathFilter } from "./glob.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type GitConnectionStatus = "idle" | "syncing" | "ok" | "error";

/**
 * A configured repository connection as seen by callers. The decrypted token
 * and its ciphertext columns are deliberately absent: only `hasToken` leaks
 * the fact that a credential exists.
 */
export interface GitConnectionRecord {
  id: string;
  scopeId: string;
  name: string;
  repoUrl: string;
  branch: string;
  globs: string[];
  hasToken: boolean;
  autoSyncMinutes: number;
  lastCommitSha?: string;
  lastSyncedAt?: number;
  lastStatus: GitConnectionStatus;
  lastError?: string;
  documentCount: number;
  createdAt: number;
}

export interface CreateGitConnectionInput {
  scopeId: string;
  name?: string;
  repoUrl: string;
  branch?: string;
  globs?: string[];
  token?: string;
  autoSyncMinutes?: number;
  allowLocalRepo?: boolean;
}

export interface UpdateGitConnectionInput {
  name?: string;
  branch?: string;
  globs?: string[];
  /** `null` clears the stored token; `undefined` leaves it untouched. */
  token?: string | null;
  autoSyncMinutes?: number;
}

export interface GitSyncResult {
  connectionId: string;
  scopeId: string;
  commitSha: string;
  filesScanned: number;
  filesIngested: number;
  filesSkipped: number;
  filesForgotten: number;
  evidenceCount: number;
  elapsedMs: number;
}

export interface EncryptedRepoToken {
  ciphertext: string;
  iv: string;
  tag: string;
}

/** Files above this size are treated as binary blobs and skipped. */
export const MAX_GITHUB_FILE_BYTES = 10 * 1024 * 1024;

/** Globs ingested by default for a repository connection. */
export const DEFAULT_GITHUB_GLOBS = [
  "**/*.md",
  "**/*.mdx",
  "**/*.txt",
  "**/*.rst",
  "**/*.pdf",
] as const;

/** Source class used for every chunk recorded by a repository sync. */
export const GITHUB_SOURCE_CLASS = "github";

// ---------------------------------------------------------------------------
// URL validation & slugging
// ---------------------------------------------------------------------------

/** Characters with meaning to a shell or to git's own argument parsing. */
const UNSAFE_URL_CHARS_RE = /[\s;|&$`<>(){}[\]\\'"!*?~^]/;
const HTTP_URL_RE = /^https?:\/\//i;
const FILE_URL_RE = /^file:\/\//i;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

/**
 * Validate a repository URL before it ever reaches `execFileSync`.
 *
 * Only `https://` and `http://` (self-hosted Gitea/GitLab on a LAN) are
 * accepted by default. Local filesystem paths and `file://` URLs are accepted
 * only when `allowLocalRepo` is true, which is reserved for hermetic tests.
 * Whitespace, shell metacharacters and a leading `-` (git option injection)
 * are always rejected.
 */
export function validateRepoUrl(url: string, allowLocalRepo = false): string {
  if (typeof url !== "string") throw invalid("repoUrl must be a string");
  if (url.length === 0) throw invalid("repoUrl is required");
  const trimmed = url.trim();
  if (trimmed.length === 0) throw invalid("repoUrl is required");
  if (trimmed !== url) throw invalid("repoUrl must not contain leading or trailing whitespace");
  if (trimmed.startsWith("-")) throw invalid("repoUrl must not start with '-'");
  if (trimmed.includes("\0")) throw invalid("repoUrl must not contain NUL bytes");
  if (UNSAFE_URL_CHARS_RE.test(trimmed)) {
    throw invalid("repoUrl contains whitespace or shell metacharacters");
  }
  if (trimmed.length > 2048) throw invalid("repoUrl is too long");

  if (HTTP_URL_RE.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw invalid("repoUrl is not a valid URL");
    }
    if (parsed.hostname.length === 0) throw invalid("repoUrl must include a host");
    return trimmed;
  }

  if (FILE_URL_RE.test(trimmed)) {
    if (!allowLocalRepo) throw invalid("file:// repoUrl requires allowLocalRepo");
    const path = trimmed.replace(FILE_URL_RE, "");
    if (path.length === 0) throw invalid("file:// repoUrl must include a path");
    return trimmed;
  }

  // Any other scheme (ssh://, git://, ext::, …) is rejected outright.
  if (SCHEME_RE.test(trimmed)) throw invalid("repoUrl scheme is not supported");
  if (!allowLocalRepo) throw invalid("repoUrl must be an https:// URL");
  return trimmed;
}

/** Turn a repository URL into a compact `org/repo` slug for source URIs. */
export function repoSlugFromUrl(repoUrl: string): string {
  const cleaned = repoUrl.trim().replace(/\/+$/, "");
  if (HTTP_URL_RE.test(cleaned)) {
    let path = cleaned;
    try {
      path = new URL(cleaned).pathname;
    } catch {
      path = cleaned.replace(HTTP_URL_RE, "");
    }
    const segments = path
      .replace(/^\/+/, "")
      .replace(/\.git$/i, "")
      .split("/")
      .filter((segment) => segment.length > 0);
    if (segments.length === 0) return "repository";
    return segments.slice(-2).join("/");
  }
  const filePath = cleaned.replace(FILE_URL_RE, "").replace(/\.git$/i, "");
  const segments = filePath.split(/[/\\]+/).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? "repository";
}

/** Strip tokens and `user:pass@` credentials from git stderr/messages. */
export function sanitizeErrorMessage(message: string, token?: string): string {
  let out = String(message);
  if (typeof token === "string" && token.length > 0) {
    out = out.split(token).join("***");
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    out = out.split(basic).join("***");
  }
  // https://user:pass@host/... → https://host/...
  out = out.replace(/(https?:\/\/)[^/@\s]+@/gi, "$1");
  // Authorization: Basic <base64> → Authorization: Basic ***
  out = out.replace(/(authorization:\s*basic\s+)[A-Za-z0-9+/=]+/gi, "$1***");
  out = out.replace(/\bx-access-token:[^\s@]+/gi, "x-access-token:***");
  return out;
}

// ---------------------------------------------------------------------------
// Token encryption at rest
// ---------------------------------------------------------------------------

const KEY_BYTES = 32;
const IV_BYTES = 12;

function normalizeMasterKey(masterKey: Buffer): Buffer {
  if (!Buffer.isBuffer(masterKey) || masterKey.length === 0) {
    throw invalid("masterKey must be a non-empty Buffer");
  }
  return masterKey.length === KEY_BYTES
    ? masterKey
    : createHash("sha256").update(masterKey).digest();
}

/** Encrypt a repository token with AES-256-GCM. All fields are base64. */
export function encryptRepoToken(token: string, masterKey: Buffer): EncryptedRepoToken {
  if (typeof token !== "string" || token.length === 0) {
    throw invalid("token must be a non-empty string");
  }
  const key = normalizeMasterKey(masterKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

/** Decrypt a repository token produced by {@link encryptRepoToken}. */
export function decryptRepoToken(
  ciphertext: string,
  iv: string,
  tag: string,
  masterKey: Buffer,
): string {
  const key = normalizeMasterKey(masterKey);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64")),
      decipher.final(),
    ]);
    return plain.toString("utf8");
  } catch {
    throw new CortexError("invalid_request", "stored repository token could not be decrypted");
  }
}

// ---------------------------------------------------------------------------
// Connection store
// ---------------------------------------------------------------------------

interface GitConnectionRow {
  id: string;
  scope_id: string;
  name: string;
  repo_url: string;
  branch: string;
  globs_json: string;
  token_ciphertext: string | null;
  token_iv: string | null;
  token_tag: string | null;
  auto_sync_minutes: number;
  last_commit_sha: string | null;
  last_synced_at: number | null;
  last_status: string;
  last_error: string | null;
  document_count: number;
  created_at: number;
}

const BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;

function validateBranch(branch: string): string {
  if (typeof branch !== "string" || branch.length === 0) throw invalid("branch is required");
  if (branch.startsWith("-")) throw invalid("branch must not start with '-'");
  if (branch.includes("..")) throw invalid("branch must not contain '..'");
  if (!BRANCH_RE.test(branch)) throw invalid("branch contains unsupported characters");
  if (branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".lock")) {
    throw invalid("branch is not a valid git branch name");
  }
  if (branch.includes("//") || branch.startsWith(".")) {
    throw invalid("branch is not a valid git branch name");
  }
  return branch;
}

function validateGlobs(globs: readonly string[]): string[] {
  if (!Array.isArray(globs) || globs.length === 0) {
    throw invalid("globs must be a non-empty array of glob strings");
  }
  return globs.map((glob) => {
    if (typeof glob !== "string" || glob.trim().length === 0) {
      throw invalid("globs must contain non-empty strings");
    }
    if (glob.length > 200 || /[\r\n\0]/.test(glob)) throw invalid("glob is invalid");
    return glob;
  });
}

function validateAutoSyncMinutes(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalid("autoSyncMinutes must be a non-negative finite number");
  }
  return Math.round(value);
}

function statusOf(value: string): GitConnectionStatus {
  return value === "syncing" || value === "ok" || value === "error" ? value : "idle";
}

function parseGlobs(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed as string[];
    }
  } catch {
    // fall through to defaults
  }
  return [...DEFAULT_GITHUB_GLOBS];
}

function toRecord(row: GitConnectionRow): GitConnectionRecord {
  return {
    id: row.id,
    scopeId: row.scope_id,
    name: row.name,
    repoUrl: row.repo_url,
    branch: row.branch,
    globs: parseGlobs(row.globs_json),
    hasToken: typeof row.token_ciphertext === "string" && row.token_ciphertext.length > 0,
    autoSyncMinutes: row.auto_sync_minutes,
    ...(row.last_commit_sha ? { lastCommitSha: row.last_commit_sha } : {}),
    ...(typeof row.last_synced_at === "number" ? { lastSyncedAt: row.last_synced_at } : {}),
    lastStatus: statusOf(row.last_status),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    documentCount: row.document_count,
    createdAt: row.created_at,
  };
}

const CONNECTIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS git_connections (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  globs_json TEXT NOT NULL,
  token_ciphertext TEXT,
  token_iv TEXT,
  token_tag TEXT,
  auto_sync_minutes INTEGER NOT NULL DEFAULT 0,
  last_commit_sha TEXT,
  last_synced_at INTEGER,
  last_status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  document_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_git_connections_scope ON git_connections(scope_id, created_at);
`;

/**
 * CRUD + credential handling for `git_connections`.
 *
 * The store never returns ciphertext or plaintext tokens. Sync code asks for a
 * token explicitly through `decryptTokenFor()` so the secret's lifetime stays
 * inside one function call.
 */
export class GitConnectionStore {
  private readonly db: DatabaseHandle;
  private readonly masterKey: Buffer;
  private readonly nowFn: () => number;

  constructor(
    db: DatabaseHandle,
    masterKey: Buffer,
    nowFn: () => number = () => Date.now(),
  ) {
    this.db = db;
    this.masterKey = normalizeMasterKey(masterKey);
    this.nowFn = nowFn;
    this.db.exec(CONNECTIONS_SCHEMA);
  }

  list(scopeId?: string): GitConnectionRecord[] {
    const rows = scopeId
      ? this.db
          .prepare(
            "SELECT * FROM git_connections WHERE scope_id = ? ORDER BY created_at, id",
          )
          .all<GitConnectionRow>(scopeId)
      : this.db
          .prepare("SELECT * FROM git_connections ORDER BY created_at, id")
          .all<GitConnectionRow>();
    return rows.map(toRecord);
  }

  get(id: string): GitConnectionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM git_connections WHERE id = ?")
      .get<GitConnectionRow>(id);
    return row ? toRecord(row) : undefined;
  }

  create(input: CreateGitConnectionInput): GitConnectionRecord {
    if (typeof input.scopeId !== "string" || input.scopeId.length === 0) {
      throw invalid("scopeId is required");
    }
    const repoUrl = validateRepoUrl(input.repoUrl, input.allowLocalRepo ?? false);
    const branch = validateBranch(input.branch ?? "main");
    const globs = validateGlobs(input.globs ?? [...DEFAULT_GITHUB_GLOBS]);
    const autoSyncMinutes = validateAutoSyncMinutes(input.autoSyncMinutes ?? 0);
    const name =
      typeof input.name === "string" && input.name.trim().length > 0
        ? input.name.trim()
        : repoSlugFromUrl(repoUrl);
    const id = `gitc_${randomUUID().replace(/-/g, "")}`;
    const createdAt = this.nowFn();

    let encrypted: EncryptedRepoToken | undefined;
    if (input.token !== undefined && input.token.length > 0) {
      encrypted = encryptRepoToken(input.token, this.masterKey);
    }

    this.db
      .prepare(
        `INSERT INTO git_connections
         (id, scope_id, name, repo_url, branch, globs_json,
          token_ciphertext, token_iv, token_tag,
          auto_sync_minutes, last_commit_sha, last_synced_at, last_status,
          last_error, document_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'idle', NULL, 0, ?)`,
      )
      .run(
        id,
        input.scopeId,
        name,
        repoUrl,
        branch,
        JSON.stringify(globs),
        encrypted?.ciphertext ?? null,
        encrypted?.iv ?? null,
        encrypted?.tag ?? null,
        autoSyncMinutes,
        createdAt,
      );

    return this.get(id) as GitConnectionRecord;
  }

  update(id: string, patch: UpdateGitConnectionInput): GitConnectionRecord | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;

    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name.length === 0) throw invalid("name must not be empty");
      sets.push("name = ?");
      params.push(name);
    }
    if (patch.branch !== undefined) {
      sets.push("branch = ?");
      params.push(validateBranch(patch.branch));
    }
    if (patch.globs !== undefined) {
      sets.push("globs_json = ?");
      params.push(JSON.stringify(validateGlobs(patch.globs)));
    }
    if (patch.autoSyncMinutes !== undefined) {
      sets.push("auto_sync_minutes = ?");
      params.push(validateAutoSyncMinutes(patch.autoSyncMinutes));
    }
    if (patch.token !== undefined) {
      if (patch.token === null || patch.token.length === 0) {
        sets.push("token_ciphertext = NULL", "token_iv = NULL", "token_tag = NULL");
      } else {
        const encrypted = encryptRepoToken(patch.token, this.masterKey);
        sets.push(
          "token_ciphertext = ?",
          "token_iv = ?",
          "token_tag = ?",
        );
        params.push(encrypted.ciphertext, encrypted.iv, encrypted.tag);
      }
    }

    if (sets.length === 0) return existing;
    params.push(id);
    this.db
      .prepare(`UPDATE git_connections SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
    return this.get(id);
  }

  delete(id: string): boolean {
    const result = this.db
      .prepare("DELETE FROM git_connections WHERE id = ?")
      .run(id);
    return Number(result.changes) > 0;
  }

  /** Internal helper for sync: decrypt the stored token, if any. */
  decryptTokenFor(id: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT token_ciphertext, token_iv, token_tag FROM git_connections WHERE id = ?",
      )
      .get<Pick<GitConnectionRow, "token_ciphertext" | "token_iv" | "token_tag">>(id);
    if (!row) return undefined;
    if (
      typeof row.token_ciphertext !== "string" ||
      typeof row.token_iv !== "string" ||
      typeof row.token_tag !== "string"
    ) {
      return undefined;
    }
    return decryptRepoToken(row.token_ciphertext, row.token_iv, row.token_tag, this.masterKey);
  }

  markStatus(
    id: string,
    status: GitConnectionStatus,
    extra: {
      commitSha?: string;
      syncedAt?: number;
      error?: string | null;
      documentCount?: number;
    } = {},
  ): void {
    const sets = ["last_status = ?"];
    const params: Array<string | number | null> = [status];
    if (extra.commitSha !== undefined) {
      sets.push("last_commit_sha = ?");
      params.push(extra.commitSha);
    }
    if (extra.syncedAt !== undefined) {
      sets.push("last_synced_at = ?");
      params.push(extra.syncedAt);
    }
    if (extra.error !== undefined) {
      sets.push("last_error = ?");
      if (extra.error === null) {
        params.push(null);
      } else {
        const token = this.decryptTokenFor(id);
        params.push(sanitizeErrorMessage(extra.error, token));
      }
    }
    if (extra.documentCount !== undefined) {
      sets.push("document_count = ?");
      params.push(Math.max(0, Math.round(extra.documentCount)));
    }
    params.push(id);
    this.db
      .prepare(`UPDATE git_connections SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
  }
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

export interface SyncGitConnectionOptions {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  store: GitConnectionStore;
  connectionId: string;
  reposDir: string;
  allowLocalRepo?: boolean;
  /** Optional parser for non-text formats (e.g. PDF). */
  parseFile?: (bytes: Uint8Array, filename: string) => Promise<string>;
}

interface GitRunOptions {
  cwd?: string;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    GCM_INTERACTIVE: "never",
  };
}

function runGit(args: string[], options: GitRunOptions = {}): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300_000,
    env: gitEnv(),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
}

function authArgs(token: string | undefined): string[] {
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return ["-c", `http.extraHeader=Authorization: Basic ${basic}`];
}

function isHttpsUrl(repoUrl: string): boolean {
  return /^https:\/\//i.test(repoUrl);
}

function forgetExact(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  reason: string,
): number {
  let forgotten = 0;
  for (const record of engine.listEvidenceBySource(scopeId, sourceUri, 500)) {
    engine.forget({ scopeId, evidenceId: record.id, reason }, signer);
    forgotten += 1;
  }
  return forgotten;
}

function posixPath(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

function emptyResult(connectionId: string, scopeId: string, elapsedMs: number): GitSyncResult {
  return {
    connectionId,
    scopeId,
    commitSha: "",
    filesScanned: 0,
    filesIngested: 0,
    filesSkipped: 0,
    filesForgotten: 0,
    evidenceCount: 0,
    elapsedMs,
  };
}

/**
 * Clone or fast-forward a connection's worktree and ingest its tracked files.
 *
 * The first sync clones `--depth 1 --single-branch`; later syncs fetch the
 * branch shallowly and hard-reset to `FETCH_HEAD`. Changed files replace their
 * own chunks, removed files are forgotten, and the connection row advances its
 * commit watermark, status, error and document count.
 */
export async function syncGitConnection(
  options: SyncGitConnectionOptions,
): Promise<GitSyncResult> {
  const started = Date.now();
  const {
    engine,
    signer,
    store,
    connectionId,
    reposDir,
    allowLocalRepo = false,
    parseFile,
  } = options;

  const connection = store.get(connectionId);
  if (!connection) {
    throw new CortexError("not_found", `git connection ${connectionId} not found`);
  }
  validateRepoUrl(connection.repoUrl, allowLocalRepo);

  const token = store.decryptTokenFor(connectionId);
  const repoDir = join(reposDir, connection.id);
  const slug = repoSlugFromUrl(connection.repoUrl);
  const prefix = `github://${slug}/`;
  const filter = createPathFilter(
    connection.globs.length > 0 ? connection.globs : [...DEFAULT_GITHUB_GLOBS],
    [...DEFAULT_EXCLUDE_GLOBS],
  );

  store.markStatus(connectionId, "syncing");

  try {
    mkdirSync(reposDir, { recursive: true });
    if (!existsSync(join(repoDir, ".git"))) {
      rmSync(repoDir, { recursive: true, force: true });
      const httpToken = isHttpsUrl(connection.repoUrl) ? token : undefined;
      runGit([
        ...authArgs(httpToken),
        "clone",
        "--single-branch",
        "--branch",
        connection.branch,
        "--depth",
        "1",
        "--",
        connection.repoUrl,
        repoDir,
      ]);
    } else {
      const httpToken = isHttpsUrl(connection.repoUrl) ? token : undefined;
      runGit([
        ...authArgs(httpToken),
        "-C",
        repoDir,
        "fetch",
        "--depth",
        "1",
        "origin",
        connection.branch,
      ]);
      runGit(["-C", repoDir, "reset", "--hard", "FETCH_HEAD"]);
    }

    const commitSha = runGit(["-C", repoDir, "rev-parse", "HEAD"]).trim();
    const tracked = runGit(["-C", repoDir, "ls-files", "-z"])
      .split("\0")
      .filter((path) => path.length > 0);
    const selected = tracked.filter(
      (path) => filter.isIncluded(posixPath(path)) && !filter.isExcluded(posixPath(path)),
    );

    // index every active chunk per source URI, with the file sha it was
    // recorded from (chunks of one file all carry the same fileSha).
    const existing = new Map<string, { fileSha?: string }>();
    for (const record of engine.listEvidence(connection.scopeId)) {
      const uri = record.sourceUri;
      if (!uri || !uri.startsWith(prefix)) continue;
      if (existing.has(uri)) continue;
      const meta = (record.metadata ?? {}) as Record<string, unknown>;
      existing.set(uri, {
        ...(typeof meta.fileSha === "string" ? { fileSha: meta.fileSha } : {}),
      });
    }

    const active = new Set<string>();
    const pending: EvidenceInput[] = [];
    let filesIngested = 0;
    let filesSkipped = 0;
    let filesForgotten = 0;

    for (const relPath of selected) {
      const sourceUri = `${prefix}${posixPath(relPath)}`;
      let size: number;
      try {
        const stat = statSync(join(repoDir, relPath));
        if (!stat.isFile()) {
          filesSkipped += 1;
          continue;
        }
        size = stat.size;
      } catch {
        filesSkipped += 1;
        continue;
      }
      if (size === 0 || size > MAX_GITHUB_FILE_BYTES) {
        filesSkipped += 1;
        continue;
      }

      const bytes = readFileSync(join(repoDir, relPath));
      const fileSha = sha256Hex(bytes);
      const prior = existing.get(sourceUri);
      if (prior && prior.fileSha === fileSha) {
        active.add(sourceUri);
        filesSkipped += 1;
        continue;
      }
      if (prior) {
        forgetExact(
          engine,
          signer,
          connection.scopeId,
          sourceUri,
          "updated in git repo",
        );
        filesForgotten += 1;
      }

      let text: string;
      try {
        text = parseFile
          ? await parseFile(bytes, relPath)
          : Buffer.from(bytes).toString("utf8");
      } catch {
        filesSkipped += 1;
        continue;
      }
      const normalized = text.replace(/^\uFEFF/, "");
      if (normalized.trim().length === 0) {
        filesSkipped += 1;
        continue;
      }

      const chunks = chunkMarkdown(sourceUri, normalized, { maxChars: 1800, minChars: 450 });
      for (const chunk of chunks) {
        pending.push({
          scopeId: connection.scopeId,
          content: chunk.context,
          sourceUri,
          sourceClass: GITHUB_SOURCE_CLASS,
          metadata: {
            filename: basename(relPath),
            repoUrl: connection.repoUrl,
            branch: connection.branch,
            commitSha,
            fileSha,
            path: posixPath(relPath),
            connectionId: connection.id,
            chunkId: chunk.id,
            headingPath: chunk.headingPath,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            contentHash: chunk.contentHash,
          },
        });
      }
      if (chunks.length > 0) active.add(sourceUri);
      filesIngested += 1;
    }

    // Removed files: active evidence under this connection's prefix that no
    // longer corresponds to a tracked file is retracted in one bulk pass.
    for (const uri of existing.keys()) {
      if (active.has(uri)) continue;
      const forgotten = engine.forgetBySourcePrefix(connection.scopeId, uri, signer, {
        reason: "removed from git repo",
      });
      if (forgotten.evidenceIds.length > 0) filesForgotten += 1;
    }

    let evidenceCount = 0;
    if (pending.length > 0) {
      const batch = await engine.recordEvidenceBatch(pending, signer);
      evidenceCount = batch.records.length + batch.duplicates.length;
    }

    store.markStatus(connectionId, "ok", {
      commitSha,
      syncedAt: Date.now(),
      error: null,
      documentCount: active.size,
    });

    const result = emptyResult(connectionId, connection.scopeId, Date.now() - started);
    result.commitSha = commitSha;
    result.filesScanned = selected.length;
    result.filesIngested = filesIngested;
    result.filesSkipped = filesSkipped;
    result.filesForgotten = filesForgotten;
    result.evidenceCount = evidenceCount;
    return result;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const message = sanitizeErrorMessage(raw, token);
    store.markStatus(connectionId, "error", { error: message, syncedAt: Date.now() });
    throw new CortexError("git_sync_failed", message);
  }
}
