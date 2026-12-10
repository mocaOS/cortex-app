/**
 * Subprocess-free git layout detection.
 *
 * Every feeder, adapter and installer that needs "which repository am I in?"
 * otherwise shells out to `git rev-parse`, which costs a process spawn and
 * breaks in sandboxes without a git binary. This module answers the same
 * questions by reading the on-disk layout directly:
 *
 * - regular checkout: `<repo>/.git/` directory,
 * - linked worktree or submodule: `<repo>/.git` **file** holding
 *   `gitdir: <path>` (worktrees additionally carry a `commondir` file that
 *   points back at the main repository's git directory),
 * - symbolic `HEAD` (`ref: refs/heads/<branch>`) or detached `HEAD` (a raw
 *   object id),
 * - `[remote "origin"] url = ...` from the git config, with embedded
 *   credentials stripped.
 *
 * No `child_process`, no network, no clock: a handful of `stat`/`read` calls,
 * typically well under a millisecond.
 */

import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** The resolved layout of the repository containing a starting directory. */
export interface GitRepoLayout {
  /** Working-tree root: the directory that contains the `.git` entry. */
  repoRoot: string;
  /** Git directory for this checkout (per-worktree for linked worktrees). */
  gitDir: string;
  /** Shared git directory (`gitDir` unless a worktree `commondir` is present). */
  commonDir: string;
  /** True when `.git` is a `gitdir:` file with a `commondir` pointer. */
  isWorktree: boolean;
  /** Branch name for a symbolic `HEAD`, `null` for detached `HEAD`. */
  branch: string | null;
  /** Resolved commit id when `HEAD` is detached and loose/packed refs resolve. */
  headSha: string | null;
  /** True when `HEAD` carries a raw object id instead of `ref: ...`. */
  detached: boolean;
  /** `origin` URL with embedded credentials stripped, when configured. */
  remoteOriginUrl?: string;
  /** `owner/repo` slug derived from the origin URL, when one can be derived. */
  repoSlug?: string;
}

const OBJECT_ID_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const GITDIR_FILE_PATTERN = /^gitdir:\s*(.+)$/i;
const HEAD_REF_PATTERN = /^ref:\s*(\S+)$/;
const HEADS_REF_PREFIX = "refs/heads/";

/**
 * Walk upward from `startDir` until a `.git` entry is found and decode it.
 *
 * Returns `undefined` when no repository encloses the directory (or the
 * directory does not exist), and `null` when a `.git` file exists but is
 * malformed — in that case the walk stops instead of silently resolving an
 * enclosing parent repository.
 */
export function detectGitRepoLayout(startDir: string): GitRepoLayout | null | undefined {
  let dir: string;
  try {
    dir = resolve(startDir);
    if (statSync(dir).isFile()) dir = dirname(dir);
  } catch {
    return undefined;
  }

  for (;;) {
    const layout = layoutAt(dir);
    if (layout === null) return null;
    if (layout !== undefined) return layout;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function layoutAt(repoRoot: string): GitRepoLayout | null | undefined {
  const dotGit = join(repoRoot, ".git");
  let stats;
  try {
    stats = statSync(dotGit);
  } catch {
    return undefined;
  }

  let gitDir: string;
  let commonDir: string;
  let isWorktree = false;

  if (stats.isDirectory()) {
    gitDir = dotGit;
    commonDir = readCommonDir(gitDir) ?? gitDir;
    isWorktree = commonDir !== gitDir;
  } else if (stats.isFile()) {
    const pointer = readGitFile(dotGit);
    // A `.git` file that is not a valid `gitdir: ...` pointer is corrupt; stop
    // instead of walking up into an enclosing parent repository.
    if (!pointer) return null;
    gitDir = isAbsolute(pointer) ? resolve(pointer) : resolve(repoRoot, pointer);
    try {
      if (!statSync(gitDir).isDirectory()) return null;
    } catch {
      return null;
    }
    // A worktree `gitdir` always carries `commondir`; submodules do not.
    commonDir = readCommonDir(gitDir) ?? gitDir;
    isWorktree = commonDir !== gitDir;
  } else {
    return undefined;
  }

  const head = readHead(gitDir, commonDir);
  const remoteOriginUrl = readOriginUrl(commonDir);
  const layout: GitRepoLayout = {
    repoRoot,
    gitDir,
    commonDir,
    isWorktree,
    branch: head.branch,
    headSha: head.headSha,
    detached: head.detached,
  };
  if (remoteOriginUrl !== undefined) {
    layout.remoteOriginUrl = remoteOriginUrl;
    const slug = gitRepoSlugFromUrl(remoteOriginUrl);
    if (slug !== undefined) layout.repoSlug = slug;
  }
  return layout;
}

function readGitFile(path: string): string | undefined {
  const text = readText(path);
  if (text === undefined) return undefined;
  const match = GITDIR_FILE_PATTERN.exec(text.trim());
  const target = match?.[1]?.trim();
  return target && target.length > 0 ? target : undefined;
}

function readCommonDir(gitDir: string): string | undefined {
  const text = readText(join(gitDir, "commondir"));
  const target = text?.trim();
  if (!target) return undefined;
  return isAbsolute(target) ? resolve(target) : resolve(gitDir, target);
}

interface HeadInfo {
  branch: string | null;
  headSha: string | null;
  detached: boolean;
}

function readHead(gitDir: string, commonDir: string): HeadInfo {
  const raw = readText(join(gitDir, "HEAD")) ?? readText(join(commonDir, "HEAD"));
  if (raw === undefined) return { branch: null, headSha: null, detached: false };
  const head = raw.trim();

  const refMatch = HEAD_REF_PATTERN.exec(head);
  if (refMatch) {
    const ref = refMatch[1] as string;
    const branch = ref.startsWith(HEADS_REF_PREFIX)
      ? ref.slice(HEADS_REF_PREFIX.length)
      : null;
    return {
      branch,
      headSha: resolveRef(ref, gitDir, commonDir),
      detached: false,
    };
  }

  if (OBJECT_ID_PATTERN.test(head)) {
    return { branch: null, headSha: head.toLowerCase(), detached: true };
  }

  return { branch: null, headSha: null, detached: false };
}

function resolveRef(ref: string, gitDir: string, commonDir: string): string | null {
  for (const base of [gitDir, commonDir]) {
    const loose = readText(join(base, ref))?.trim();
    if (loose && OBJECT_ID_PATTERN.test(loose)) return loose.toLowerCase();
    const packed = readPackedRef(join(base, "packed-refs"), ref);
    if (packed) return packed;
  }
  return null;
}

function readPackedRef(path: string, ref: string): string | null {
  const text = readText(path);
  if (text === undefined) return null;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("^")) {
      continue;
    }
    const space = trimmed.indexOf(" ");
    if (space <= 0) continue;
    const sha = trimmed.slice(0, space);
    const name = trimmed.slice(space + 1).trim();
    if (name === ref && OBJECT_ID_PATTERN.test(sha)) return sha.toLowerCase();
  }
  return null;
}

function readOriginUrl(commonDir: string): string | undefined {
  const text = readText(join(commonDir, "config"));
  if (text === undefined) return undefined;

  let inOrigin = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;

    const section = /^\[([^\]]+)\]$/u.exec(line);
    if (section) {
      const name = (section[1] as string).trim();
      inOrigin = /^remote\s+"origin"$/iu.test(name);
      continue;
    }
    if (!inOrigin) continue;

    const assignment = /^url\s*=\s*(.+)$/iu.exec(line);
    if (!assignment) continue;
    const value = unquote((assignment[1] as string).trim());
    if (value.length > 0) return stripCredentials(value);
  }
  return undefined;
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Remove embedded credentials from a remote URL.
 *
 * - `https://user:token@host/org/repo.git` → `https://host/org/repo.git`
 * - `https://ghp_token@host/org/repo.git` → `https://host/org/repo.git`
 * - `ssh://git@github.com/org/repo.git` keeps its standard username
 * - scp-like `git@host:org/repo.git` is returned unchanged
 */
export function stripCredentials(url: string): string {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//iu.exec(url);
  if (!scheme) {
    // scp-like syntax allows `user@host:path`; only `user:password@host:path`
    // holds a credential worth stripping.
    const scp = /^([^@/]+)@([^:]+:.+)$/u.exec(url);
    if (scp) {
      const userinfo = (scp[1] as string).trim();
      const rest = scp[2] as string;
      const colon = userinfo.indexOf(":");
      if (colon >= 0) return rest;
    }
    return url;
  }

  try {
    const parsed = new URL(url);
    if (parsed.password.length > 0) {
      parsed.username = "";
      parsed.password = "";
    } else if (/^https?:$/iu.test(parsed.protocol) && parsed.username.length > 0) {
      // In http(s) a username without a password is a token.
      parsed.username = "";
    }
    return parsed.toString();
  } catch {
    // Fallback for URLs `URL` cannot parse: drop everything before the last @.
    const at = url.lastIndexOf("@");
    const schemeEnd = url.indexOf("://");
    if (at > schemeEnd && schemeEnd >= 0) {
      return `${url.slice(0, schemeEnd + 3)}${url.slice(at + 1)}`;
    }
    return url;
  }
}

/** Derive `owner/repo` from an http(s), ssh or scp-like remote URL. */
export function gitRepoSlugFromUrl(url: string): string | undefined {
  let path = "";
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(url)) {
    try {
      path = new URL(url).pathname;
    } catch {
      path = url.slice(url.indexOf("://") + 3);
    }
  } else {
    const scp = /^[^@/]+@[^:]+:(.+)$/u.exec(url);
    path = scp ? (scp[1] as string) : url;
  }

  const segments = path
    .replace(/^\/+/u, "")
    .replace(/\.git$/iu, "")
    .replace(/\/+$/u, "")
    .split("/")
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return undefined;
  if (segments.length === 1) return segments[0];
  return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
