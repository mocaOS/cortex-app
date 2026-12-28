/**
 * Multi-forge Git repository connections (GitHub · GitLab · Gitea) with
 * incremental, abortable auto-sync.
 *
 * A connection is a small SQLite row (`git_connections`) that pins a scope to a
 * repository, a branch, a glob set and an optional access token. Tokens are
 * encrypted at rest with AES-256-GCM and never leave the store in plaintext:
 * `GitConnectionRecord` only exposes `hasToken` (and the 4-character
 * `tokenLast4` hint), and every git stderr line is scrubbed of credentials
 * before it is stored or rethrown.
 *
 * Syncing is content-addressed, not commit-graph based: `HEAD` is resolved,
 * tracked files are filtered through the connection's globs, and each file is
 * compared by sha256 with the `fileSha` recorded in the evidence metadata of
 * the previous sync. A file short-circuits before chunking only when every
 * active chunk came from that exact file version (one `fileSha`, matching
 * chunk count). Otherwise the new chunk set is diffed against the active
 * chunks of the exact source URI: unchanged chunks are retained (no tombstone
 * churn), superseded chunks are retracted (`engine.supersedeEvidence`, no
 * `OB-09` value tombstone, so a later revert can re-record the text) and
 * genuinely new chunks are recorded. Files and wiki pages that disappeared
 * from the repository are *forgotten* by exact source URI — never a substring
 * prefix, which would clobber `docs/api.md.txt` when `docs/api.md` is deleted.
 *
 * The forge vendor is a first-class field: the source URI scheme, the
 * `sourceClass`, the clone credential shape and the wiki strategy all follow
 * `connection.vendor` (`github://`, `gitlab://`, `gitea://`). Existing GitHub
 * rows keep working byte-for-byte (`vendor` defaults to `"github"`).
 *
 * All git access uses `spawn` argument arrays — zero shell interpolation.
 * Credentials travel as a transient `http.extraHeader` config argument, never
 * in the URL and never in `.git/config`; `.git/FETCH_HEAD` is scrubbed after
 * every clone/fetch. Subprocesses are killable through a per-connection
 * `AbortController`, so `abortGitSync()` can unlock a stuck sync immediately.
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, sep } from "node:path";

import {
  CortexError,
  sha256Hex,
  type CortexEngine,
  type DatabaseHandle,
  type EvidenceInput,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  detectCodeLanguage,
  extractCodeGraph,
  renderCodeGraphMarkdown,
  type CodeLanguage,
} from "@mocaos/cortex-parsers";

import { chunkMarkdown, verifyChunkTiling } from "./chunker.ts";
import { DEFAULT_EXCLUDE_GLOBS } from "./folder-feeder.ts";
import { createPathFilter } from "./glob.ts";
import {
  createGitForgeProvider,
  detectVendorFromUrl,
  parseRepoNamespace,
  scrubGitToken,
  validateForgeBaseUrl,
  type GitForgeProvider,
  type GitForgeVendor,
  type WikiPage,
  type WikiPageListing,
} from "./git-providers/index.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type GitConnectionStatus = "idle" | "syncing" | "ok" | "error";

/**
 * A configured repository connection as seen by callers. The decrypted token
 * and its ciphertext columns are deliberately absent: only `hasToken` and the
 * `tokenLast4` hint leak the fact that a credential exists.
 */
export interface GitConnectionRecord {
  id: string;
  scopeId: string;
  name: string;
  vendor: GitForgeVendor;
  repoUrl: string;
  baseUrl?: string;
  branch: string;
  globs: string[];
  hasToken: boolean;
  tokenLast4?: string;
  wikiEnabled: boolean;
  autoSyncMinutes: number;
  consecutiveFailures: number;
  nextSyncDue?: number;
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
  /** Omitted → auto-detected from `repoUrl` / `baseUrl` (defaults to `"github"`). */
  vendor?: GitForgeVendor;
  /** Self-hosted forge origin, e.g. `https://git.example.org`. */
  baseUrl?: string;
  branch?: string;
  globs?: string[];
  token?: string;
  autoSyncMinutes?: number;
  wikiEnabled?: boolean;
  allowLocalRepo?: boolean;
}

export interface UpdateGitConnectionInput {
  name?: string;
  branch?: string;
  globs?: string[];
  /** `null` clears the stored token; `undefined` leaves it untouched. */
  token?: string | null;
  autoSyncMinutes?: number;
  /** `null` clears the forge origin. */
  baseUrl?: string | null;
  wikiEnabled?: boolean;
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
  wikiPagesIngested?: number;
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

/** Source class used for every chunk recorded by a GitHub repository sync. */
export const GITHUB_SOURCE_CLASS = "github";

/** Hard cap for scheduled retries: 24 hours. */
export const MAX_GIT_BACKOFF_MINUTES = 1440;

const WIKI_PAGE_MAX_BYTES = 2 * 1024 * 1024;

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
 * Validate a repository URL before it ever reaches `git`.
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
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw invalid("repoUrl must not embed credentials; pass token separately");
    }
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

/**
 * Turn a repository URL into a namespace slug for source URIs.
 *
 * GitLab subgroups keep their full namespace (`https://gitlab.example.org/
 * acme/platform/core.git` → `acme/platform/core`) so two projects can never
 * collide inside one scope. A `baseUrl` mounted under a subpath is stripped
 * first. Local filesystem repositories have no namespace, so they fall back to
 * their directory name.
 */
export function repoSlugFromUrl(repoUrl: string, baseUrl?: string): string {
  const trimmed = String(repoUrl ?? "").trim();
  if (HTTP_URL_RE.test(trimmed)) {
    const { fullPath } = parseRepoNamespace(trimmed, baseUrl);
    return fullPath.length > 0 ? fullPath : "repository";
  }
  const filePath = trimmed
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(FILE_URL_RE, "");
  const segments = filePath.split(/[/\\]+/).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? "repository";
}

/**
 * Strip tokens and `user:pass@` credentials from git stderr/messages.
 *
 * Delegates to the provider layer's `scrubGitToken`, which also removes the
 * base64 basic-auth variants (`x-access-token:<t>`, `oauth2:<t>`, …).
 */
export function sanitizeErrorMessage(message: string, token?: string): string {
  return scrubGitToken(String(message), token);
}

function validateVendor(value: unknown, fallback: GitForgeVendor): GitForgeVendor {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === "github" || value === "gitlab" || value === "gitea") return value;
  throw invalid(`vendor must be one of github, gitlab, gitea (got ${String(value)})`);
}

function vendorOf(value: unknown): GitForgeVendor {
  return value === "gitlab" || value === "gitea" ? value : "github";
}

function normalizeBaseUrl(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = String(raw).trim();
  if (value.length === 0) return undefined;
  try {
    validateForgeBaseUrl(value);
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : "baseUrl is invalid");
  }
  return value.replace(/\/+$/, "");
}

function tokenTail(token: string | undefined): string | undefined {
  if (typeof token !== "string" || token.length === 0) return undefined;
  return token.length >= 4 ? token.slice(-4) : undefined;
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
  vendor: string | null;
  repo_url: string;
  base_url: string | null;
  branch: string;
  globs_json: string;
  token_ciphertext: string | null;
  token_iv: string | null;
  token_tag: string | null;
  token_last4: string | null;
  auto_sync_minutes: number;
  wiki_enabled: number | null;
  consecutive_failures: number | null;
  next_sync_due: number | null;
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
  const record: GitConnectionRecord = {
    id: row.id,
    scopeId: row.scope_id,
    name: row.name,
    vendor: vendorOf(row.vendor),
    repoUrl: row.repo_url,
    branch: row.branch,
    globs: parseGlobs(row.globs_json),
    hasToken: typeof row.token_ciphertext === "string" && row.token_ciphertext.length > 0,
    wikiEnabled: Number(row.wiki_enabled ?? 0) === 1,
    autoSyncMinutes: row.auto_sync_minutes,
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    lastStatus: statusOf(row.last_status),
    documentCount: row.document_count,
    createdAt: row.created_at,
  };
  if (typeof row.base_url === "string" && row.base_url.length > 0) record.baseUrl = row.base_url;
  if (typeof row.token_last4 === "string" && row.token_last4.length > 0) {
    record.tokenLast4 = row.token_last4;
  }
  if (typeof row.next_sync_due === "number") record.nextSyncDue = row.next_sync_due;
  if (row.last_commit_sha) record.lastCommitSha = row.last_commit_sha;
  if (typeof row.last_synced_at === "number") record.lastSyncedAt = row.last_synced_at;
  if (row.last_error) record.lastError = row.last_error;
  return record;
}

const CONNECTIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS git_connections (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  vendor TEXT NOT NULL DEFAULT 'github',
  repo_url TEXT NOT NULL,
  base_url TEXT,
  branch TEXT NOT NULL DEFAULT 'main',
  globs_json TEXT NOT NULL,
  token_ciphertext TEXT,
  token_iv TEXT,
  token_tag TEXT,
  token_last4 TEXT,
  auto_sync_minutes INTEGER NOT NULL DEFAULT 0,
  wiki_enabled INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  next_sync_due INTEGER,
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
 * The vendor index is created *after* `migrate()`: the core gateway creates the
 * pre-Wave-31 `git_connections` table first, so the column does not exist yet
 * when this schema string runs.
 */
const VENDOR_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_git_connections_vendor ON git_connections(vendor, created_at)";

/** Additive columns that older `git_connections` tables may be missing. */
const ADDITIVE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["vendor", "TEXT NOT NULL DEFAULT 'github'"],
  ["base_url", "TEXT"],
  ["wiki_enabled", "INTEGER NOT NULL DEFAULT 0"],
  ["consecutive_failures", "INTEGER NOT NULL DEFAULT 0"],
  ["next_sync_due", "INTEGER"],
  ["token_last4", "TEXT"],
];

/**
 * Exponential backoff, in minutes, for a scheduled git retry.
 *
 * `autoSyncMinutes * 2^(failures - 1)`, capped at 24 hours. Callers only use
 * this when `autoSyncMinutes > 0` (a manual connection never schedules).
 */
export function gitBackoffMinutes(autoSyncMinutes: number, failures: number): number {
  const base = Math.min(Math.max(1, Math.round(autoSyncMinutes)), MAX_GIT_BACKOFF_MINUTES);
  const exponent = Math.min(Math.max(0, Math.round(failures) - 1), 16);
  const cap = Math.max(base, MAX_GIT_BACKOFF_MINUTES);
  return Math.min(base * 2 ** exponent, cap);
}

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
    this.migrate();
  }

  /**
   * Idempotent additive migration for databases created before Wave 31.
   * `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` keeps old rows byte-intact
   * (vendor defaults to `"github"`, counters to 0, everything else NULL).
   */
  private migrate(): void {
    const existing = new Set(
      this.db
        .prepare("PRAGMA table_info(git_connections)")
        .all<{ name: string }>()
        .map((row) => row.name),
    );
    for (const [name, ddl] of ADDITIVE_COLUMNS) {
      if (existing.has(name)) continue;
      try {
        this.db.exec(`ALTER TABLE git_connections ADD COLUMN ${name} ${ddl}`);
      } catch (error) {
        // Multi-process safety: another Cortex process may have added the
        // column between our PRAGMA probe and this ALTER.
        if (!/duplicate column name/i.test(String(error))) throw error;
      }
    }
    this.db.exec(VENDOR_INDEX_SQL);
  }

  list(
    scopeIdOrFilter?: string | { scopeId?: string; vendor?: GitForgeVendor },
  ): GitConnectionRecord[] {
    const filter =
      typeof scopeIdOrFilter === "string"
        ? { scopeId: scopeIdOrFilter }
        : (scopeIdOrFilter ?? {});
    const clauses: string[] = [];
    const params: string[] = [];
    if (typeof filter.scopeId === "string" && filter.scopeId.length > 0) {
      clauses.push("scope_id = ?");
      params.push(filter.scopeId);
    }
    if (filter.vendor !== undefined) {
      clauses.push("vendor = ?");
      params.push(validateVendor(filter.vendor, "github"));
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM git_connections${where} ORDER BY created_at, id`)
      .all<GitConnectionRow>(...params);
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
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const vendor = validateVendor(
      input.vendor,
      detectVendorFromUrl(repoUrl, baseUrl),
    );
    const branch = validateBranch(input.branch ?? "main");
    const globs = validateGlobs(input.globs ?? [...DEFAULT_GITHUB_GLOBS]);
    const autoSyncMinutes = validateAutoSyncMinutes(input.autoSyncMinutes ?? 0);
    const wikiEnabled = input.wikiEnabled === true;
    const name =
      typeof input.name === "string" && input.name.trim().length > 0
        ? input.name.trim()
        : repoSlugFromUrl(repoUrl, baseUrl);
    const id = `gitc_${randomUUID().replace(/-/g, "")}`;
    const createdAt = this.nowFn();

    let encrypted: EncryptedRepoToken | undefined;
    if (input.token !== undefined && input.token.length > 0) {
      encrypted = encryptRepoToken(input.token, this.masterKey);
    }
    const last4 = tokenTail(input.token);

    this.db
      .prepare(
        `INSERT INTO git_connections
         (id, scope_id, name, vendor, repo_url, base_url, branch, globs_json,
          token_ciphertext, token_iv, token_tag, token_last4,
          auto_sync_minutes, wiki_enabled, consecutive_failures, next_sync_due,
          last_commit_sha, last_synced_at, last_status,
          last_error, document_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, 'idle', NULL, 0, ?)`,
      )
      .run(
        id,
        input.scopeId,
        name,
        vendor,
        repoUrl,
        baseUrl ?? null,
        branch,
        JSON.stringify(globs),
        encrypted?.ciphertext ?? null,
        encrypted?.iv ?? null,
        encrypted?.tag ?? null,
        last4 ?? null,
        autoSyncMinutes,
        wikiEnabled ? 1 : 0,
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
      const minutes = validateAutoSyncMinutes(patch.autoSyncMinutes);
      sets.push("auto_sync_minutes = ?");
      params.push(minutes);
      // A manual connection never schedules a retry.
      if (minutes === 0) sets.push("next_sync_due = NULL");
    }
    if (patch.baseUrl !== undefined) {
      const baseUrl = normalizeBaseUrl(patch.baseUrl);
      sets.push("base_url = ?");
      params.push(baseUrl ?? null);
    }
    if (patch.wikiEnabled !== undefined) {
      sets.push("wiki_enabled = ?");
      params.push(patch.wikiEnabled ? 1 : 0);
    }
    if (patch.token !== undefined) {
      if (patch.token === null || patch.token.length === 0) {
        sets.push(
          "token_ciphertext = NULL",
          "token_iv = NULL",
          "token_tag = NULL",
          "token_last4 = NULL",
        );
      } else {
        const encrypted = encryptRepoToken(patch.token, this.masterKey);
        sets.push(
          "token_ciphertext = ?",
          "token_iv = ?",
          "token_tag = ?",
          "token_last4 = ?",
        );
        params.push(
          encrypted.ciphertext,
          encrypted.iv,
          encrypted.tag,
          tokenTail(patch.token) ?? null,
        );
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

  /**
   * Record a failed sync: increment the failure streak, scrub the error, and
   * schedule an exponentially backed-off retry (never for manual connections).
   * `last_commit_sha` is only cleared when `keepCommitSha === false`.
   */
  recordFailure(
    id: string,
    errorMessage: string,
    options: { keepCommitSha?: boolean } = {},
  ): void {
    const row = this.db
      .prepare(
        "SELECT auto_sync_minutes, consecutive_failures FROM git_connections WHERE id = ?",
      )
      .get<{ auto_sync_minutes: number; consecutive_failures: number | null }>(id);
    if (!row) return;
    const now = this.nowFn();
    const failures = Number(row.consecutive_failures ?? 0) + 1;
    const nextSyncDue =
      row.auto_sync_minutes > 0
        ? now + gitBackoffMinutes(row.auto_sync_minutes, failures) * 60_000
        : null;
    const token = this.decryptTokenFor(id);
    const message = scrubGitToken(String(errorMessage ?? ""), token);
    const sets = [
      "last_status = 'error'",
      "last_error = ?",
      "last_synced_at = ?",
      "consecutive_failures = ?",
      "next_sync_due = ?",
    ];
    const params: Array<string | number | null> = [message, now, failures, nextSyncDue];
    if (options.keepCommitSha === false) sets.push("last_commit_sha = NULL");
    params.push(id);
    this.db
      .prepare(`UPDATE git_connections SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
  }

  /** Record a successful sync: reset the failure streak and schedule the next run. */
  recordSuccess(
    id: string,
    extra: { commitSha: string; syncedAt: number; documentCount: number },
  ): void {
    const row = this.db
      .prepare("SELECT auto_sync_minutes FROM git_connections WHERE id = ?")
      .get<{ auto_sync_minutes: number }>(id);
    if (!row) return;
    const syncedAt = Math.round(extra.syncedAt);
    const nextSyncDue =
      row.auto_sync_minutes > 0 ? syncedAt + row.auto_sync_minutes * 60_000 : null;
    this.db
      .prepare(
        `UPDATE git_connections
         SET last_status = 'ok', last_error = NULL, last_commit_sha = ?,
             last_synced_at = ?, document_count = ?, consecutive_failures = 0,
             next_sync_due = ?
         WHERE id = ?`,
      )
      .run(
        extra.commitSha,
        syncedAt,
        Math.max(0, Math.round(extra.documentCount)),
        nextSyncDue,
        id,
      );
  }
}

// ---------------------------------------------------------------------------
// Killable git subprocess
// ---------------------------------------------------------------------------

interface ActiveGitSync {
  controller: AbortController;
  child?: ChildProcess;
  startedAt: number;
}

/** connectionId → in-flight sync. Presence is the lock. */
export const ACTIVE_GIT_SYNCS = new Map<string, ActiveGitSync>();

/** True while a sync for this connection is running (or has an abort pending). */
export function isGitSyncActive(connectionId: string): boolean {
  return ACTIVE_GIT_SYNCS.has(connectionId);
}

/** SIGTERM, then SIGKILL after a short grace period. */
function killChild(child: ChildProcess | undefined): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // already gone
  }
  const timer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }, 1500);
  timer.unref?.();
}

/**
 * Abort an in-flight sync and unlock the connection immediately.
 *
 * The child `git` process is killed, the lock is released and the row is
 * marked `error` / `Sync aborted` without advancing `lastCommitSha`. If the DB
 * still says `syncing` but no in-memory handle exists (e.g. after a crash), the
 * stale row is unlocked too.
 */
export function abortGitSync(connectionId: string, store?: GitConnectionStore): boolean {
  const active = ACTIVE_GIT_SYNCS.get(connectionId);
  if (active) {
    active.controller.abort();
    killChild(active.child);
    ACTIVE_GIT_SYNCS.delete(connectionId);
  }
  const stale = store?.get(connectionId)?.lastStatus === "syncing";
  if (store && (active !== undefined || stale)) {
    store.markStatus(connectionId, "error", {
      error: "Sync aborted",
      syncedAt: Date.now(),
    });
    return true;
  }
  return active !== undefined;
}

/**
 * Extract the real git subcommand past leading `-c <k=v>` / `-C <dir>` flags,
 * so errors read `git clone failed: …` / `git fetch failed: …` and
 * `explainGitError` can diagnose auth failures for both.
 */
export function gitSubcommandOf(args: readonly string[]): string {
  let index = 0;
  while (index < args.length) {
    const token = args[index] ?? "";
    if (token === "-c" || token === "-C" || token === "--git-dir" || token === "--work-tree") {
      index += 2;
      continue;
    }
    if (token.length > 2 && (token.startsWith("-c") || token.startsWith("-C"))) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) {
      index += 1;
      continue;
    }
    return token;
  }
  return "git";
}

class GitCommandError extends Error {
  readonly subcommand: string;
  readonly detail: string;

  constructor(subcommand: string, detail: string) {
    super(`git ${subcommand} failed: ${detail}`);
    this.name = "GitCommandError";
    this.subcommand = subcommand;
    this.detail = detail;
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    GCM_INTERACTIVE: "never",
  };
}

interface RunGitOptions {
  cwd?: string;
  signal?: AbortSignal;
  onChild?: (child: ChildProcess) => void;
}

const MAX_GIT_OUTPUT_CHARS = 64 * 1024 * 1024;

function runGitAsync(args: string[], options: RunGitOptions = {}): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const signal = options.signal;
    if (signal?.aborted) {
      reject(new CortexError("aborted", "Sync aborted"));
      return;
    }

    let child: ChildProcess;
    try {
      child = spawn("git", args, {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: gitEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    options.onChild?.(child);

    let stdout = "";
    let stderr = "";
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      callback();
    };

    const onAbort = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
      killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 1500);
      killTimer.unref?.();
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (data: string) => {
      if (stdout.length < MAX_GIT_OUTPUT_CHARS) stdout += data;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (data: string) => {
      if (stderr.length < MAX_GIT_OUTPUT_CHARS) stderr += data;
    });

    child.on("error", (error) => {
      finish(() => reject(error));
    });

    child.on("close", (code, closeSignal) => {
      if (signal?.aborted) {
        finish(() => reject(new CortexError("aborted", "Sync aborted")));
        return;
      }
      if (code === 0) {
        finish(() => resolve(stdout));
        return;
      }
      const subcommand = gitSubcommandOf(args);
      const detail =
        stderr.trim() ||
        stdout.trim() ||
        `exited with code ${code ?? "unknown"}${closeSignal ? ` (${closeSignal})` : ""}`;
      finish(() => reject(new GitCommandError(subcommand, detail)));
    });
  });
}

/**
 * Clone credentials ride on a transient `-c http.extraHeader=…` argument on
 * BOTH `https://` and `http://` URLs (self-hosted LAN forges must
 * authenticate). Local filesystem / `file://` repos never get an auth header.
 */
function cloneAuthArgs(provider: GitForgeProvider, repoUrl: string): string[] {
  if (!HTTP_URL_RE.test(repoUrl)) return [];
  const header = provider.cloneAuthHeader();
  if (!header) return [];
  return ["-c", `http.extraHeader=${header}`];
}

/**
 * Remove `.git/FETCH_HEAD` (it can echo the remote URL) and scrub any token
 * that leaked into `.git/config`. Neither should ever happen, so this is both
 * a guarantee and a regression detector.
 */
function scrubGitDir(repoDir: string, token?: string): void {
  const gitDir = join(repoDir, ".git");
  if (!existsSync(gitDir)) return;
  try {
    rmSync(join(gitDir, "FETCH_HEAD"), { force: true });
  } catch {
    // best effort
  }
  const configPath = join(gitDir, "config");
  if (!existsSync(configPath)) return;
  try {
    const raw = readFileSync(configPath, "utf8");
    const scrubbed = scrubGitToken(raw, token);
    if (scrubbed !== raw) writeFileSync(configPath, scrubbed, "utf8");
  } catch {
    // best effort
  }
}

function providerFor(
  vendor: GitForgeVendor,
  token: string | undefined,
  baseUrl: string | undefined,
  fetchImpl: typeof fetch | undefined,
  signal: AbortSignal | undefined,
): GitForgeProvider {
  return createGitForgeProvider(vendor, {
    ...(token ? { token } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(signal ? { signal } : {}),
  });
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

export type GitParseFileResult =
  | string
  | {
      markdown?: string;
      text?: string;
      warnings?: readonly string[];
      metadata?: Record<string, unknown>;
      truncated?: boolean;
      valid?: boolean;
    };

function parsedFileText(result: GitParseFileResult): {
  text: string;
  warnings: readonly string[];
  metadata: Record<string, unknown> | undefined;
} {
  if (typeof result === "string") return { text: result, warnings: [], metadata: undefined };
  const text =
    typeof result.markdown === "string"
      ? result.markdown
      : typeof result.text === "string"
        ? result.text
        : "";
  return {
    text,
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    metadata: result.metadata,
  };
}

function isCappedParse(result: GitParseFileResult, text: string): boolean {
  if (typeof result === "string") return false;
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  if (result.truncated === true || result.valid === false) return true;
  if (result.metadata?.["truncated"] === true || result.metadata?.["valid"] === false) return true;
  return warnings.some((warning) =>
    /truncat|limit|cap|exceed|maxnodes|maxdepth|stopped|invalid|malformed|parse/i.test(warning),
  ) || text.length === 0;
}

export interface SyncGitConnectionOptions {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  store: GitConnectionStore;
  connectionId: string;
  reposDir: string;
  allowLocalRepo?: boolean;
  /** Optional parser for non-text formats (e.g. PDF). A structured result may
   * report truncation/invalid output so capped files retain their prior state. */
  parseFile?: (
    bytes: Uint8Array,
    filename: string,
  ) => Promise<GitParseFileResult>;
  /** Hermetic tests: replace the global `fetch` used for REST wiki syncs. */
  fetchImpl?: typeof fetch;
  /** External cancellation; forwarded to the per-connection `AbortController`. */
  signal?: AbortSignal;
  /** Hermetic tests: clone the wiki from this URL instead of the derived one. */
  wikiRepoUrlOverride?: string;
  /** Hermetic tests: clone the main repo from this URL (slug/vendor stay put). */
  repoUrlOverride?: string;
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new CortexError("aborted", "Sync aborted");
}

type MetadataPredicate = (metadata: Record<string, unknown>) => boolean;

/** Main-tree records are every non-wiki record; wiki pages carry `wiki: true`. */
const isMainTreeMetadata: MetadataPredicate = (metadata) => metadata.wiki !== true;
const isWikiMetadata: MetadataPredicate = (metadata) => metadata.wiki === true;

/**
 * Retract every active chunk of EXACTLY one `sourceUri`, optionally limited to
 * one partition (`wiki: true` vs main-tree) of that URI.
 *
 * `engine.forgetBySourcePrefix()` matches a SQL `substr(...) = prefix`, so
 * `…/docs/api.md` also clobbers `…/docs/api.md.txt`. Deletes must retract by
 * exact URI only.
 */
function forgetExact(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  reason: string,
  predicate?: MetadataPredicate,
): number {
  let forgotten = 0;
  for (let pass = 0; pass < 100; pass += 1) {
    const exact = engine
      .listEvidenceBySource(scopeId, sourceUri, 500)
      .filter((record) => record.sourceUri === sourceUri)
      .filter(
        (record) =>
          !predicate || predicate((record.metadata ?? {}) as Record<string, unknown>),
      );
    if (exact.length === 0) break;
    for (const record of exact) {
      engine.forget({ scopeId, evidenceId: record.id, reason }, signer);
      forgotten += 1;
    }
    if (exact.length < 500) break;
  }
  return forgotten;
}

interface ChunkDiff {
  /** Chunks that are not active yet and must be recorded. */
  toRecord: EvidenceInput[];
  forgotten: number;
  retained: number;
}

/**
 * What a source URI currently has active in one partition.
 *
 * `expectedChunkCount` comes from the `fileChunkCount` metadata written with
 * every chunk; `-1` marks inconsistent metadata across the active records.
 */
interface PriorSourceState {
  fileShas: Set<string>;
  activeCount: number;
  expectedChunkCount?: number;
}

function addPriorRecord(state: PriorSourceState, metadata: Record<string, unknown>): void {
  state.activeCount += 1;
  if (typeof metadata.fileSha === "string") state.fileShas.add(metadata.fileSha);
  const count = metadata.fileChunkCount;
  if (typeof count === "number" && Number.isFinite(count)) {
    if (state.expectedChunkCount === undefined) state.expectedChunkCount = count;
    else if (state.expectedChunkCount !== count) state.expectedChunkCount = -1;
  }
}

/**
 * True only when the source is already fully ingested for this exact file
 * version: a single `fileSha`, and exactly the number of active chunks the
 * writer recorded. A partial edit leaves mixed `fileSha`s (retained chunks of
 * v1 + new chunks of v2), so a later revert to v1 must NOT short-circuit just
 * because v1's sha is present among them.
 */
function isFullyIngested(state: PriorSourceState | undefined, fileSha: string): boolean {
  if (!state) return false;
  if (state.fileShas.size !== 1 || !state.fileShas.has(fileSha)) return false;
  return state.expectedChunkCount !== undefined && state.activeCount === state.expectedChunkCount;
}

/**
 * Reverts ("v1 → v2 → v1") re-record the exact text of an earlier version.
 *
 * Two things make that possible now that supersession writes no tombstone:
 *
 * 1. `engine.supersedeEvidence()` leaves the replaced chunk's row in place
 *    (retracted), so `recordEvidenceBatch()` would derive the same primary key
 *    for the reverted text and silently skip it as a duplicate. A generation
 *    counter in the id keeps the re-record deterministic for crash-safe
 *    retries.
 * 2. Nothing is ever cleared to enable the revert: every real `OB-09`
 *    tombstone (an explicit `engine.forget({ value })`, a deleted file) is
 *    still enforced inside `recordEvidenceBatch()`, which reports the text as
 *    `blocked` instead of resurrecting it.
 *
 * The map counts stored rows per `${sourceUri}\u0000${contentHash}` for one
 * sync (active AND retracted) and is incremented as chunks are queued.
 */
type ContentGenerations = Map<string, number>;

/** `${sourceUri}\u0000${contentHash}` → rows already stored for that source. */
function generationKey(sourceUri: string, contentHash: string): string {
  return `${sourceUri}\u0000${contentHash}`;
}

function countStoredChunk(
  generations: ContentGenerations,
  sourceUri: string,
  contentHash: string,
): void {
  const key = generationKey(sourceUri, contentHash);
  generations.set(key, (generations.get(key) ?? 0) + 1);
}

/**
 * Deterministic, non-colliding id for a chunk that replaces an already stored
 * (retracted) row of the same source and text.
 */
function revertedChunkId(
  scopeId: string,
  sourceUri: string,
  contentHash: string,
  generation: number,
): string {
  return `ev_${sha256Hex(
    `chunk:${scopeId}:${sourceUri}:${contentHash}:${generation}`,
  ).slice(0, 24)}`;
}

/**
 * Diff one source's new chunk set against its currently active chunks.
 *
 * Unchanged chunks are RETAINED untouched: retracting them first would churn
 * retrieval rows and their provenance for no reason. Only chunks whose content
 * disappeared are retracted; only chunks that are not already active are
 * recorded.
 *
 * A disappeared chunk is *superseded* (`engine.supersedeEvidence`), not
 * forgotten: an edited file replaced it, it did not ban the value. `forget()`
 * writes a permanent value-keyed tombstone (`OB-09`), which would make every
 * `v1 → v2 → v1` git revert impossible. Genuine deletions (file removed from
 * the repo, explicit human `forget`) keep going through `forget()` and stay
 * permanently blocked.
 */
function applyChunkDiff(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  inputs: readonly EvidenceInput[],
  reason: string,
  predicate?: MetadataPredicate,
  generations?: ContentGenerations,
): ChunkDiff {
  const newHashes = new Set(inputs.map((input) => sha256Hex(String(input.content))));
  const retained = new Set<string>();
  let forgotten = 0;

  for (let pass = 0; pass < 100; pass += 1) {
    const exact = engine
      .listEvidenceBySource(scopeId, sourceUri, 500)
      .filter((record) => record.sourceUri === sourceUri)
      .filter(
        (record) =>
          !predicate || predicate((record.metadata ?? {}) as Record<string, unknown>),
      );
    if (exact.length === 0) break;
    let progress = 0;
    for (const record of exact) {
      const hash =
        typeof record.contentHash === "string" && record.contentHash.length > 0
          ? record.contentHash
          : sha256Hex(record.content ?? "");
      if (newHashes.has(hash)) {
        retained.add(hash);
        continue;
      }
      // Supersession, not a ban: no `tombstones` row is written (`OB-09`).
      engine.supersedeEvidence({ scopeId, evidenceId: record.id, reason }, signer);
      forgotten += 1;
      progress += 1;
    }
    // `listEvidenceBySource` caps at 500 rows; keep paging by retracting what
    // is gone. Without progress the remaining rows are all retained.
    if (exact.length < 500 || progress === 0) break;
  }

  const newChunks = inputs.filter(
    (input) => !retained.has(sha256Hex(String(input.content))),
  );
  if (newChunks.length === 0) return { toRecord: [], forgotten, retained: retained.size };

  // A revert to an earlier version re-records text whose retracted row still
  // owns the default derived id; give it a deterministic generation suffix.
  const stored = generations ?? new Map<string, number>();
  const toRecord = newChunks.map((input) => {
    const content = String(input.content);
    const contentHash = sha256Hex(content);
    const key = generationKey(sourceUri, contentHash);
    let generation = stored.get(key) ?? 0;
    if (generation === 0 && generations === undefined) {
      // No shared per-sync index: count this source's stored rows once.
      generation = engine
        .listEvidence(scopeId, true)
        .filter(
          (record) => record.sourceUri === sourceUri && record.contentHash === contentHash,
        ).length;
    }
    if (generation === 0) return input;
    stored.set(key, generation + 1);
    return {
      ...input,
      evidenceId: revertedChunkId(scopeId, sourceUri, contentHash, generation),
    };
  });
  return { toRecord, forgotten, retained: retained.size };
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
    wikiPagesIngested: 0,
    elapsedMs,
  };
}

/**
 * Render a supported code file as deterministic Code-as-Graph Markdown
 * (Wave 30H). Returns `undefined` when the rendered graph would not tile
 * cleanly, so the caller falls back to plain-text ingestion.
 */
function codeGraphSource(
  text: string,
  relPath: string,
  language: CodeLanguage,
  sourceUri: string,
): { markdown: string; metadata: Record<string, unknown> } | undefined {
  const extraction = extractCodeGraph(text, relPath, language);
  const rendered = renderCodeGraphMarkdown(extraction);
  const tiling = verifyChunkTiling(
    rendered.markdown,
    chunkMarkdown(sourceUri, rendered.markdown, { maxChars: 1800, minChars: 450 }),
  );
  if (!tiling.ok) return undefined;
  return {
    markdown: rendered.markdown,
    metadata: {
      codeLanguage: extraction.language,
      codeSymbolCount: extraction.symbols.length,
      codeEdgeCount: extraction.edges.length,
      codeImportCount: extraction.imports.length,
      codeSymbols: extraction.symbols.map(
        (symbol) => `${symbol.kind}:${symbol.name}:${symbol.startLine}-${symbol.endLine}`,
      ),
    },
  };
}

function wikiSourceUri(prefix: string, slug: string): string {
  const cleaned = slug
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\.md$/i, "")
    .replace(/\/{2,}/g, "/");
  const safe = cleaned.replace(/[^A-Za-z0-9._\-/ ]+/g, "-").replace(/\/+$/, "");
  return `${prefix}wiki/${safe.length > 0 ? safe : "index"}.md`;
}

function wikiPagesFromEvidence(
  engine: CortexEngine,
  scopeId: string,
  wikiPrefix: string,
): Map<string, PriorSourceState> {
  const pages = new Map<string, PriorSourceState>();
  for (const record of engine.listEvidence(scopeId)) {
    const uri = record.sourceUri;
    if (!uri || !uri.startsWith(wikiPrefix)) continue;
    const meta = (record.metadata ?? {}) as Record<string, unknown>;
    // Partition by metadata, not by path: a real tracked `wiki/note.md` file
    // is main-tree evidence and must never be treated as a wiki page.
    if (!isWikiMetadata(meta)) continue;
    const state = pages.get(uri) ?? { fileShas: new Set<string>(), activeCount: 0 };
    addPriorRecord(state, meta);
    pages.set(uri, state);
  }
  return pages;
}

interface WikiSyncContext {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  connection: GitConnectionRecord;
  provider: GitForgeProvider;
  token: string | undefined;
  reposDir: string;
  prefix: string;
  wikiPrefix: string;
  commitSha: string;
  signal: AbortSignal;
  runGit: (args: string[], cwd?: string) => Promise<string>;
  /** Shared per-sync stored-content index (see `ContentGenerations`). */
  generations?: ContentGenerations;
}

function pushWikiEvidence(
  ctx: WikiSyncContext,
  pending: EvidenceInput[],
  active: Set<string>,
  sourceUri: string,
  relPath: string,
  content: string,
  prior: PriorSourceState | undefined,
): { ingested: boolean; skipped: boolean } {
  const normalized = content.replace(/^\uFEFF/, "");
  if (normalized.trim().length === 0) {
    if (prior) active.add(sourceUri);
    return { ingested: false, skipped: true };
  }
  const hash = `wiki:${sha256Hex(normalized).slice(0, 16)}`;
  if (isFullyIngested(prior, hash)) {
    active.add(sourceUri);
    return { ingested: false, skipped: true };
  }
  const chunks = chunkMarkdown(sourceUri, normalized, { maxChars: 1800, minChars: 450 });
  if (chunks.length === 0) return { ingested: false, skipped: true };
  const inputs: EvidenceInput[] = chunks.map((chunk, chunkIndex) => ({
    scopeId: ctx.connection.scopeId,
    content: chunk.context,
    sourceUri,
    sourceClass: ctx.connection.vendor,
    metadata: {
      filename: basename(relPath),
      repoUrl: ctx.connection.repoUrl,
      vendor: ctx.connection.vendor,
      branch: ctx.connection.branch,
      commitSha: ctx.commitSha,
      fileSha: hash,
      fileChunkCount: chunks.length,
      chunkIndex,
      path: relPath,
      connectionId: ctx.connection.id,
      wiki: true,
      chunkId: chunk.id,
      headingPath: chunk.headingPath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      contentHash: chunk.contentHash,
    },
  }));
  const diff = applyChunkDiff(
    ctx.engine,
    ctx.signer,
    ctx.connection.scopeId,
    sourceUri,
    inputs,
    "updated in git wiki",
    isWikiMetadata,
    ctx.generations,
  );
  pending.push(...diff.toRecord);
  active.add(sourceUri);
  if (diff.toRecord.length === 0 && diff.forgotten === 0) {
    return { ingested: false, skipped: true };
  }
  return { ingested: true, skipped: false };
}

/**
 * Retract `${prefix}wiki/…` pages that no longer exist upstream. Only records
 * flagged `wiki: true` are touched, so a real tracked `wiki/note.md` file in
 * the main tree survives a wiki retraction (and vice versa).
 */
function retractOrphanWikiPages(
  ctx: WikiSyncContext,
  existing: Map<string, PriorSourceState>,
  active: Set<string>,
): number {
  let forgotten = 0;
  for (const uri of existing.keys()) {
    if (active.has(uri)) continue;
    if (!uri.startsWith(ctx.wikiPrefix)) continue;
    const count = forgetExact(
      ctx.engine,
      ctx.signer,
      ctx.connection.scopeId,
      uri,
      "removed from git wiki",
      isWikiMetadata,
    );
    if (count > 0) forgotten += 1;
  }
  return forgotten;
}

async function syncWikiClone(
  ctx: WikiSyncContext,
  wikiUrl: string,
  existing: Map<string, PriorSourceState>,
): Promise<{ ingested: number; active: Set<string> }> {
  const wikiDir = join(ctx.reposDir, `${ctx.connection.id}-wiki`);
  const auth = cloneAuthArgs(ctx.provider, wikiUrl);
  if (!existsSync(join(wikiDir, ".git"))) {
    rmSync(wikiDir, { recursive: true, force: true });
    await ctx.runGit([
      ...auth,
      "clone",
      "--depth",
      "1",
      "--single-branch",
      "--",
      wikiUrl,
      wikiDir,
    ]);
  } else {
    await ctx.runGit([...auth, "-C", wikiDir, "fetch", "--depth", "1", "origin"]);
    await ctx.runGit(["-C", wikiDir, "reset", "--hard", "FETCH_HEAD"]);
  }
  scrubGitDir(wikiDir, ctx.token);

  const pending: EvidenceInput[] = [];
  const active = new Set<string>();
  let ingested = 0;
  const listing = listMarkdownFiles(wikiDir);

  for (const relPath of listing.files) {
    assertNotAborted(ctx.signal);
    const sourceUri = `${ctx.wikiPrefix}${relPath}`;
    const retainWiki = (): void => {
      if (existing.has(sourceUri)) active.add(sourceUri);
    };
    let bytes: Buffer;
    try {
      const stat = statSync(join(wikiDir, relPath));
      if (!stat.isFile() || stat.size === 0 || stat.size > WIKI_PAGE_MAX_BYTES) {
        retainWiki();
        continue;
      }
      bytes = readFileSync(join(wikiDir, relPath));
    } catch {
      retainWiki();
      continue;
    }
    const outcome = pushWikiEvidence(
      ctx,
      pending,
      active,
      sourceUri,
      relPath,
      Buffer.from(bytes).toString("utf8"),
      existing.get(sourceUri),
    );
    if (outcome.ingested) ingested += 1;
  }

  assertNotAborted(ctx.signal);
  if (pending.length > 0) {
    await ctx.engine.recordEvidenceBatch(pending, ctx.signer);
  }
  assertNotAborted(ctx.signal);
  if (listing.complete) {
    retractOrphanWikiPages(ctx, existing, active);
  } else {
    for (const uri of existing.keys()) {
      if (!active.has(uri)) active.add(uri);
    }
  }
  return { ingested, active };
}

async function syncWikiRest(
  ctx: WikiSyncContext,
  existing: Map<string, PriorSourceState>,
): Promise<{ ingested: number; active: Set<string> }> {
  const namespace = parseRepoNamespace(ctx.connection.repoUrl, ctx.connection.baseUrl);
  let pages: WikiPage[] | null;
  let complete = true;
  const listingProvider = ctx.provider as GitForgeProvider & {
    listWikiPagesListing?: (
      owner: string,
      name: string,
      signal?: AbortSignal,
    ) => Promise<WikiPageListing>;
  };
  if (typeof listingProvider.listWikiPagesListing === "function") {
    const listing = await listingProvider.listWikiPagesListing(
      namespace.owner,
      namespace.name,
      ctx.signal,
    );
    pages = listing.pages;
    complete = listing.complete === true && listing.truncated !== true && listing.failed !== true;
  } else {
    pages = await ctx.provider.listWikiPages(
      namespace.owner,
      namespace.name,
      ctx.signal,
    );
  }
  const active = new Set<string>();
  // `null` means "the wiki feature is unavailable" — fail open, never retract.
  if (pages === null) {
    for (const uri of existing.keys()) active.add(uri);
    return { ingested: 0, active };
  }

  const pending: EvidenceInput[] = [];
  let ingested = 0;
  for (const page of pages) {
    assertNotAborted(ctx.signal);
    const relPath = `${page.slug || page.title}`.replace(/\\/g, "/");
    const sourceUri = wikiSourceUri(ctx.prefix, relPath);
    if (typeof page.content !== "string" || page.content.length === 0) {
      if (existing.has(sourceUri)) active.add(sourceUri);
      continue;
    }
    const outcome = pushWikiEvidence(
      ctx,
      pending,
      active,
      sourceUri,
      `${relPath}.md`,
      page.content,
      existing.get(sourceUri),
    );
    if (outcome.ingested) ingested += 1;
  }
  assertNotAborted(ctx.signal);
  if (pending.length > 0) {
    await ctx.engine.recordEvidenceBatch(pending, ctx.signer);
  }
  assertNotAborted(ctx.signal);
  if (complete) {
    retractOrphanWikiPages(ctx, existing, active);
  } else {
    for (const uri of existing.keys()) {
      if (!active.has(uri)) active.add(uri);
    }
  }
  return { ingested, active };
}

/** Enumerate `*.md` files under a wiki worktree, skipping `.git/`. */
function listMarkdownFiles(root: string): { files: string[]; complete: boolean } {
  const files: string[] = [];
  let complete = true;
  const walk = (relative: string): void => {
    let entries;
    try {
      entries = readdirSync(relative.length === 0 ? root : join(root, relative), {
        withFileTypes: true,
      });
    } catch {
      complete = false;
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const relPath = relative.length === 0 ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(relPath);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(relPath);
    }
  };
  walk("");
  return { files: files.sort(), complete };
}

/**
 * Clone or fast-forward a connection's worktree and ingest its tracked files.
 *
 * The first sync clones `--depth 1 --single-branch`; later syncs fetch the
 * branch shallowly and hard-reset to `FETCH_HEAD`. Changed files replace their
 * own chunks, removed files are forgotten, and the connection row advances its
 * commit watermark, status, error and document count — unless the sync was
 * aborted, in which case the watermark stays put and the row is unlocked.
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
    fetchImpl,
    signal,
    wikiRepoUrlOverride,
    repoUrlOverride,
  } = options;

  const connection = store.get(connectionId);
  if (!connection) {
    throw new CortexError("not_found", `git connection ${connectionId} not found`);
  }
  validateRepoUrl(connection.repoUrl, allowLocalRepo);
  const cloneUrl = repoUrlOverride ?? connection.repoUrl;
  if (repoUrlOverride !== undefined) validateRepoUrl(repoUrlOverride, allowLocalRepo);

  if (ACTIVE_GIT_SYNCS.has(connectionId)) {
    throw new CortexError("conflict", "A sync is already running for this connection");
  }

  const controller = new AbortController();
  const active: ActiveGitSync = { controller, startedAt: Date.now() };
  ACTIVE_GIT_SYNCS.set(connectionId, active);
  const forwardAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const release = (): void => {
    if (ACTIVE_GIT_SYNCS.get(connectionId) === active) ACTIVE_GIT_SYNCS.delete(connectionId);
  };

  const runGit = (args: string[], cwd?: string): Promise<string> =>
    runGitAsync(args, {
      ...(cwd ? { cwd } : {}),
      signal: controller.signal,
      onChild: (child) => {
        active.child = child;
      },
    });

  const token = store.decryptTokenFor(connectionId);
  const isCurrentSync = (): boolean => ACTIVE_GIT_SYNCS.get(connectionId) === active;

  try {
    const provider = providerFor(
      connection.vendor,
      token,
      connection.baseUrl,
      fetchImpl,
      controller.signal,
    );
    const slug = repoSlugFromUrl(connection.repoUrl, connection.baseUrl);
    const prefix = `${connection.vendor}://${slug}/`;
    const wikiPrefix = `${prefix}wiki/`;
    const repoDir = join(reposDir, connection.id);
    const filter = createPathFilter(
      connection.globs.length > 0 ? connection.globs : [...DEFAULT_GITHUB_GLOBS],
      [...DEFAULT_EXCLUDE_GLOBS],
    );

    if (isCurrentSync()) store.markStatus(connectionId, "syncing");

    mkdirSync(reposDir, { recursive: true });
    const auth = cloneAuthArgs(provider, cloneUrl);
    if (!existsSync(join(repoDir, ".git"))) {
      rmSync(repoDir, { recursive: true, force: true });
      await runGit([
        ...auth,
        "clone",
        "--single-branch",
        "--branch",
        connection.branch,
        "--depth",
        "1",
        "--",
        cloneUrl,
        repoDir,
      ]);
    } else {
      await runGit([...auth, "-C", repoDir, "fetch", "--depth", "1", "origin", connection.branch]);
      await runGit(["-C", repoDir, "reset", "--hard", "FETCH_HEAD"]);
    }
    scrubGitDir(repoDir, token);

    if (controller.signal.aborted) throw new CortexError("aborted", "Sync aborted");

    const commitSha = (await runGit(["-C", repoDir, "rev-parse", "HEAD"])).trim();
    const tracked = (await runGit(["-C", repoDir, "ls-files", "-z"]))
      .split("\0")
      .filter((path) => path.length > 0);
    const selected = tracked.filter(
      (path) => filter.isIncluded(posixPath(path)) && !filter.isExcluded(posixPath(path)),
    );

    // Index every active main-tree chunk per source URI, with the file shas it
    // was recorded from. Wiki pages carry `wiki: true` metadata and live in
    // their own namespace, so a real tracked `wiki/note.md` file never
    // collides with wiki sync.
    //
    // The same pass counts stored content per source (ACTIVE **and**
    // RETRACTED, one scope read per sync): a revert to an earlier version
    // re-records text whose retracted row still owns the derived id.
    const existing = new Map<string, PriorSourceState>();
    const generations: ContentGenerations = new Map();
    for (const record of engine.listEvidence(connection.scopeId, true)) {
      const uri = record.sourceUri;
      if (uri) countStoredChunk(generations, uri, record.contentHash);
      if (record.status !== "active") continue;
      if (!uri || !uri.startsWith(prefix)) continue;
      const meta = (record.metadata ?? {}) as Record<string, unknown>;
      if (!isMainTreeMetadata(meta)) continue;
      const state = existing.get(uri) ?? { fileShas: new Set<string>(), activeCount: 0 };
      addPriorRecord(state, meta);
      existing.set(uri, state);
    }

    const activeUris = new Set<string>();
    const pending: EvidenceInput[] = [];
    let filesIngested = 0;
    let filesSkipped = 0;
    let filesForgotten = 0;

    // A skipped path in a still-complete repository listing is not proof of
    // absence: retain its previously verified evidence until a later sweep can
    // read and parse it. Genuine removals are handled only below.
    const retainPrior = (sourceUri: string): void => {
      if (existing.has(sourceUri)) activeUris.add(sourceUri);
      filesSkipped += 1;
    };

    for (const relPath of selected) {
      assertNotAborted(controller.signal);
      const sourceUri = `${prefix}${posixPath(relPath)}`;
      let size: number;
      try {
        const stat = statSync(join(repoDir, relPath));
        if (!stat.isFile()) {
          retainPrior(sourceUri);
          continue;
        }
        size = stat.size;
      } catch {
        retainPrior(sourceUri);
        continue;
      }
      if (size === 0 || size > MAX_GITHUB_FILE_BYTES) {
        retainPrior(sourceUri);
        continue;
      }

      let bytes: Buffer;
      try {
        bytes = readFileSync(join(repoDir, relPath));
      } catch {
        retainPrior(sourceUri);
        continue;
      }
      const language = detectCodeLanguage(relPath);
      const isCode = language !== "unknown";

      let text: string;
      try {
        if (isCode) {
          text = Buffer.from(bytes).toString("utf8");
        } else if (parseFile) {
          const parsed = await parseFile(bytes, relPath);
          assertNotAborted(controller.signal);
          if (!isCode && isCappedParse(parsed, parsedFileText(parsed).text)) {
            retainPrior(sourceUri);
            continue;
          }
          text = parsedFileText(parsed).text;
        } else {
          text = Buffer.from(bytes).toString("utf8");
        }
      } catch {
        retainPrior(sourceUri);
        continue;
      }
      const normalized = text.replace(/^\uFEFF/, "");
      if (normalized.trim().length === 0) {
        retainPrior(sourceUri);
        continue;
      }

      // Code files hash their graph mode too, so opting into Code-as-Graph
      // routing (or editing code) is a real delta instead of "unchanged".
      const fileSha = isCode ? sha256Hex(`code:${normalized}`) : sha256Hex(bytes);
      if (isFullyIngested(existing.get(sourceUri), fileSha)) {
        activeUris.add(sourceUri);
        filesSkipped += 1;
        continue;
      }

      let body = normalized;
      let codeMetadata: Record<string, unknown> | undefined;
      if (isCode) {
        const routed = codeGraphSource(normalized, posixPath(relPath), language, sourceUri);
        if (routed) {
          body = routed.markdown;
          codeMetadata = routed.metadata;
        }
      }

      const chunks = chunkMarkdown(sourceUri, body, { maxChars: 1800, minChars: 450 });
      if (!isCode || codeMetadata === undefined) {
        // Sanity check only: a valid Markdown doc must tile cleanly, but an
        // unusual one is still ingested instead of being dropped.
        verifyChunkTiling(body, chunks);
      }
      const inputs: EvidenceInput[] = chunks.map((chunk, chunkIndex) => ({
        scopeId: connection.scopeId,
        content: chunk.context,
        sourceUri,
        sourceClass: connection.vendor,
        metadata: {
          filename: basename(relPath),
          repoUrl: connection.repoUrl,
          vendor: connection.vendor,
          branch: connection.branch,
          commitSha,
          fileSha,
          fileChunkCount: chunks.length,
          chunkIndex,
          path: posixPath(relPath),
          connectionId: connection.id,
          chunkId: chunk.id,
          headingPath: chunk.headingPath,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          contentHash: chunk.contentHash,
          ...(codeMetadata ?? {}),
        },
      }));
      // Chunk-level delta: unchanged sections keep their evidence rows (no
      // retraction churn), replaced sections are SUPERSEDED (edit marker, no
      // `OB-09` tombstone, so a later revert can re-record the text), new
      // sections land.
      assertNotAborted(controller.signal);
      const diff = applyChunkDiff(
        engine,
        signer,
        connection.scopeId,
        sourceUri,
        inputs,
        "updated in git repo",
        isMainTreeMetadata,
        generations,
      );
      pending.push(...diff.toRecord);
      filesForgotten += diff.forgotten;
      if (inputs.length > 0) activeUris.add(sourceUri);
      if (diff.toRecord.length === 0 && diff.forgotten === 0) {
        // Same content already active under a mixed-version state (e.g. a
        // whitespace-only edit): zero writes, so it is a skip, not an ingest.
        filesSkipped += 1;
      } else {
        filesIngested += 1;
      }
    }

    if (controller.signal.aborted) throw new CortexError("aborted", "Sync aborted");

    // Removed files: retract EXACTLY the main-tree URIs that no longer
    // correspond to a tracked file (exact URI, never a substring prefix, so
    // deleting `docs/api.md` keeps `docs/api.md.txt` alive).
    for (const uri of existing.keys()) {
      if (activeUris.has(uri)) continue;
      const forgotten = forgetExact(
        engine,
        signer,
        connection.scopeId,
        uri,
        "removed from git repo",
        isMainTreeMetadata,
      );
      if (forgotten > 0) filesForgotten += 1;
    }

    assertNotAborted(controller.signal);
    let evidenceCount = 0;
    if (pending.length > 0) {
      const batch = await engine.recordEvidenceBatch(pending, signer);
      evidenceCount = batch.records.length + batch.duplicates.length;
    }

    // Wiki ingestion is additive and fail-open: a missing wiki repository or a
    // forge without the wiki feature must never fail the main repository sync.
    let wikiPagesIngested = 0;
    let wikiDocumentCount = 0;
    if (connection.wikiEnabled) {
      try {
        const wikiExisting = wikiPagesFromEvidence(
          engine,
          connection.scopeId,
          wikiPrefix,
        );
        const wikiContext: WikiSyncContext = {
          engine,
          signer,
          connection,
          provider,
          token,
          reposDir,
          prefix,
          wikiPrefix,
          commitSha,
          signal: controller.signal,
          runGit,
          generations,
        };
        const override = wikiRepoUrlOverride;
        const derived = provider.wikiCloneUrl(connection.repoUrl);
        const wikiUrl = override ?? derived;
        if (wikiUrl !== null && wikiUrl !== undefined) {
          const outcome = await syncWikiClone(wikiContext, wikiUrl, wikiExisting);
          wikiPagesIngested = outcome.ingested;
          wikiDocumentCount = outcome.active.size;
        } else if (connection.vendor !== "github") {
          const outcome = await syncWikiRest(wikiContext, wikiExisting);
          wikiPagesIngested = outcome.ingested;
          wikiDocumentCount = outcome.active.size;
        }
      } catch {
        // Fail open: the main tree above is already committed.
      }
    }

    assertNotAborted(controller.signal);
    if (!isCurrentSync()) throw new CortexError("aborted", "Sync aborted");

    store.recordSuccess(connectionId, {
      commitSha,
      syncedAt: Date.now(),
      documentCount: activeUris.size + wikiDocumentCount,
    });

    const result = emptyResult(connectionId, connection.scopeId, Date.now() - started);
    result.commitSha = commitSha;
    result.filesScanned = selected.length;
    result.filesIngested = filesIngested;
    result.filesSkipped = filesSkipped;
    result.filesForgotten = filesForgotten;
    result.evidenceCount = evidenceCount;
    result.wikiPagesIngested = wikiPagesIngested;
    return result;
  } catch (error) {
    const aborted = controller.signal.aborted || !isCurrentSync();
    const raw = error instanceof Error ? error.message : String(error);
    const message = scrubGitToken(raw, token);
    if (aborted) {
      // `abortGitSync()` may already have marked the row before releasing the
      // lock; a stale unwinding promise must never clobber a newer retry's row.
      if (isCurrentSync()) {
        store.markStatus(connectionId, "error", {
          error: "Sync aborted",
          syncedAt: Date.now(),
        });
      }
      throw new CortexError("aborted", "Sync aborted");
    }
    if (isCurrentSync()) store.recordFailure(connectionId, message);
    throw new CortexError("git_sync_failed", message);
  } finally {
    if (signal) signal.removeEventListener("abort", forwardAbort);
    release();
  }
}
