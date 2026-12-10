/**
 * Wave 31 Slice 31G-1 — Multi-forge Git end-to-end (GitHub · GitLab · Gitea).
 *
 * One hermetic run, zero internet access:
 *
 *   1. Real bare git repositories on disk served over a real local HTTP server
 *      (`Bun.serve` on `127.0.0.1:0`) that speaks the **Git Smart HTTP**
 *      transport by piping `git upload-pack --stateless-rpc` (advertisement and
 *      fetch), and strictly enforces the per-forge `Authorization` header on
 *      every git request:
 *        GitHub → `Basic base64("x-access-token:<pat>")`
 *        GitLab → `Basic base64("oauth2:<pat>")`
 *        Gitea  → `token <pat>`
 *      The same server hosts mock GitHub (`/api/v3`), GitLab (`/api/v4`) and
 *      Gitea (`/api/v1`) REST APIs, so a plain `http://` self-hosted LAN forge
 *      is proven end-to-end for BOTH REST and git clone/fetch.
 *
 *   2. A real live Cortex v2 HTTP daemon (`createCortexHttpServer`) with an
 *      isolated SQLite database and `reposDir` under
 *      `/tmp/opencode/cortex-git-forges-e2e-<uuid>`.
 *
 * Every proof travels through real HTTP calls to the daemon: tolerant
 * least-privilege `verify()` (upstream `403`), bad-PAT translation (`401` →
 * `403 forge_auth_failed`, never `401`), browse (GitLab subgroups preserved),
 * initial + incremental sync, file modify/delete cascades, Code-as-Graph,
 * wiki ingestion/retraction for all three forges, abort/unlock, credential
 * leakage auditing (API, SQLite, `.git/config`, `.git/FETCH_HEAD`) and the
 * backwards-compatible `/v1/sources/github` alias with `?purgeDocuments=true`.
 *
 * The temp directory and every process are torn down in `afterAll`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "@mocaos/cortex";
import { LEAST_PRIVILEGE_VERIFY_MESSAGE } from "@mocaos/cortex-feeders";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

type ForgeVendor = "github" | "gitlab" | "gitea";
type Json = Record<string, any>;

const TEMP_ROOT = "/tmp/opencode";
const ADMIN_KEY = "cortex_git_forges_e2e_admin_key";
const SCOPE = DEFAULT_PRIVATE_SCOPE_ID;
const FORGES: readonly ForgeVendor[] = ["github", "gitlab", "gitea"];

/** One credential triple per forge: working, least-privilege, invalid. */
const TOKENS = {
  github: {
    valid: "ghp_e2eGithubValid7f3a91c2",
    least: "ghp_e2eGithubLeast2b7d4e88",
    bad: "ghp_e2eGithubBad0000c0ffee",
  },
  gitlab: {
    valid: "glpat-e2eGitlabValid9c1d77",
    least: "glpat-e2eGitlabLeast4f8a22",
    bad: "glpat-e2eGitlabBad0000666",
  },
  gitea: {
    valid: "gta_e2eGiteaValid5a2c11",
    least: "gta_e2eGiteaLeast7e9b33",
    bad: "gta_e2eGiteaBad0000888",
  },
} as const;

function b64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

/** Exact git clone auth header each provider must send (per the spec). */
function cloneHeader(vendor: ForgeVendor, token: string): string {
  if (vendor === "github") return `Basic ${b64(`x-access-token:${token}`)}`;
  if (vendor === "gitlab") return `Basic ${b64(`oauth2:${token}`)}`;
  return `token ${token}`;
}

/** Exact REST auth header each provider must send (per the spec). */
function restHeader(vendor: ForgeVendor, token: string): string {
  return vendor === "gitea" ? `token ${token}` : `Bearer ${token}`;
}

// ---------------------------------------------------------------------------
// Repository fixtures
// ---------------------------------------------------------------------------

const GITHUB_README = `# Octocat Docs

Zephyr96 Gateway orchestrates the documentation deployment pipeline. Every build publishes the generated site to the staging bucket, then a reviewer promotes the release to production. The gateway records the commit, the branch and the operator for every promotion so the audit trail stays complete. Rollbacks reuse the same pipeline in reverse order and never rewrite history.
`;

const GUIDE_STABLE = `Anchorage73 is the stable deployment target for every Octocat service. The target runs in the primary region and receives traffic from the documentation CDN. Release trains stop here first, soak for one hour, and only then continue to the secondary region. Operators can pin a release to Anchorage73 when they need to debug a build without affecting readers.`;

const GUIDE_CHANGING_V1 = `Beacon11 is the original rollout codename for the documentation migration. The migration moved every page from the legacy wiki renderer to the static pipeline. Beacon11 ran for three weeks and produced the redirect map that still points old links at their new pages. The migration report lists every redirect that was generated during the cutover.`;

const GUIDE_CHANGING_V2 = `Comet22 is the revised rollout codename after the migration review. The review replaced the legacy redirect table with a generated map, so every old link now resolves through the pipeline itself. Comet22 also introduced a canary step that publishes five percent of the pages before the full release. The review notes are attached to the release record.`;

function guideDoc(changingSection: string): string {
  return [
    "# Deployment Guide",
    "",
    "## Stable Section",
    "",
    GUIDE_STABLE,
    "",
    "## Changing Section",
    "",
    changingSection,
    "",
  ].join("\n");
}

const REMOVED_DOC = `# Deprecated Notes

Vector88 is a deprecated guide that will be deleted from the repository. It described the old release checklist, the manual page freeze and the printer-friendly export. None of those steps survive in the new pipeline, so the document is a candidate for removal.
`;

const PIPELINE_TS = `export interface PipelineInput {
  readonly branch: string;
  readonly commit: string;
}

export interface PipelineResult {
  readonly published: boolean;
  readonly pages: number;
}

function countZephyrPages(branch: string): number {
  return branch.length * 3;
}

export function orchestrateZephyrPipeline(input: PipelineInput): PipelineResult {
  const pages = countZephyrPages(input.branch);
  return { published: input.commit.length > 0, pages };
}

export function summariseZephyrRelease(result: PipelineResult): string {
  return result.published ? "published " + result.pages + " pages" : "not published";
}
`;

const GITLAB_ARCH = `# Platform Core Architecture

Nimbus55 defines the platform core architecture for the Acme platform. The core exposes a request router, a tenant resolver and a shared event bus. Every service registers its routes with the router at start-up, and the resolver attaches the tenant identity to the request context. The event bus fans out domain events to subscribers in the same region.
`;

const GITLAB_RUNBOOK = `# Platform Runbook

Ravine66 is the on-call runbook codename for the platform core. When the request router reports elevated latency, the runbook asks the on-call engineer to check the tenant resolver cache, then the event bus consumer lag. Ravine66 lists the exact dashboards, the rollback command and the escalation path for each severity.
`;

const GITEA_ONBOARDING = `# Handbook Onboarding

Lighthouse44 covers the handbook onboarding flow for new team members. The flow starts with the welcome checklist, then the repository tour, then a first pull request against the handbook itself. Lighthouse44 also lists the review rota, the publishing cadence and the owners of each handbook section.
`;

const GITEA_README = `# Team Handbook

Harbor12 is the team handbook index. It links the onboarding flow, the review rota, the publishing cadence and the archive of retired policies. Every page is reviewed twice a year, and the index records the last review date for each section.
`;

const ALIAS_NOTE = `# Alias Notes

Alias77 is the disposable alias note used to prove the legacy route. It exists only in the handbook repository and is purged with the connection. The note names no other page, so the purge proof is unambiguous.
`;

const WIKI_HOME = `# Wiki Home

WikiGithub33 is the GitHub wiki home page. It links the setup guide, the publishing checklist and the archive. The wiki lives in its own repository, so every page is a Markdown file at the repository root.
`;

const WIKI_SETUP = `# Wiki Setup

WikiSetup34 explains the wiki setup. Clone the wiki repository, add a Markdown page, then push to the default branch. The wiki rebuilds automatically, and the publishing checklist covers the review step before a page goes live.
`;

const GITLAB_WIKI_HOME = `# Home

WikiGitlab36 is the project wiki home page for the platform core. It links the architecture notes, the runbook and the release calendar.
`;

const GITLAB_WIKI_ONBOARDING = `# Onboarding

WikiGitlabOnboard37 walks a new maintainer through the project wiki. It lists the review rota, the release calendar and the owners of each page.
`;

const GITEA_WIKI_HOME = `# Home

WikiGitea38 is the handbook wiki home page. It links the onboarding flow and the review rota.
`;

const GITEA_WIKI_OPS = `# Ops

WikiGiteaOps39 is the handbook operations page. It lists the publishing cadence, the backup schedule and the escalation path.
`;

// ---------------------------------------------------------------------------
// Tiny HTTP + process helpers
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: Json;
}

async function httpRequest(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${path}`, init);
  const text = await response.text();
  let json: Json = {};
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Json;
    } catch {
      json = {};
    }
  }
  return { status: response.status, headers: response.headers, text, json };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll an async predicate until it returns a value or the deadline passes. */
async function until<T>(
  probe: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await probe();
    if (last !== undefined) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

interface SeedRepo {
  readonly bareDir: string;
  readonly workDir: string;
  write(relativePath: string, content: string): void;
  remove(relativePath: string): void;
  commit(message: string): string;
}

/**
 * Create a real working repository, mirror it into a bare repository under the
 * served tree, and keep the working copy wired to push new commits there.
 */
function createServedRepo(
  root: string,
  repoPath: string,
  files: Record<string, string>,
): SeedRepo {
  const bareDir = join(root, "serve", repoPath);
  const workDir = join(root, "work", repoPath.replace(/\.git$/, "").replace(/\//g, "__"));
  mkdirSync(workDir, { recursive: true });
  git(workDir, ["init", "-q", "-b", "main"]);
  git(workDir, ["config", "user.email", "e2e@cortex.test"]);
  git(workDir, ["config", "user.name", "Cortex E2E"]);
  git(workDir, ["config", "commit.gpgsign", "false"]);

  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(workDir, relativePath);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  git(workDir, ["add", "-A"]);
  git(workDir, ["commit", "-q", "-m", "seed"]);

  mkdirSync(dirname(bareDir), { recursive: true });
  git(root, ["clone", "--bare", "-q", workDir, bareDir]);
  git(workDir, ["remote", "add", "origin", bareDir]);

  return {
    bareDir,
    workDir,
    write(relativePath: string, content: string): void {
      const absolute = join(workDir, relativePath);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, content, "utf8");
    },
    remove(relativePath: string): void {
      rmSync(join(workDir, relativePath), { force: true });
    },
    commit(message: string): string {
      git(workDir, ["add", "-A"]);
      git(workDir, ["commit", "-q", "-m", message]);
      git(workDir, ["push", "-q", "origin", "main"]);
      return git(workDir, ["rev-parse", "HEAD"]).trim();
    },
  };
}

// ---------------------------------------------------------------------------
// Git Smart HTTP over a real child process (`git upload-pack --stateless-rpc`)
// ---------------------------------------------------------------------------

interface GitChildResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

function runGitChild(
  args: string[],
  input?: Uint8Array,
  env: Record<string, string> = {},
): Promise<GitChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk: Buffer) => err.push(Buffer.from(chunk)));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 0,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    if (input && input.length > 0) child.stdin.write(input);
    child.stdin.end();
  });
}

function pktLine(text: string): Buffer {
  const body = Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0"), "utf8"), body]);
}

const FLUSH_PKT = Buffer.from("0000", "utf8");

// ---------------------------------------------------------------------------
// Mock forge server: git transport + GitHub/GitLab/Gitea REST on one origin
// ---------------------------------------------------------------------------

interface MockRequestEntry {
  kind: "git" | "rest";
  vendor: ForgeVendor | null;
  method: string;
  path: string;
  auth: string | null;
  status: number;
}

interface WikiFixture {
  slug: string;
  title: string;
  content: string;
}

interface ForgeMock {
  url: string;
  readonly root: string;
  readonly requests: MockRequestEntry[];
  gitDelayMs: number;
  gitlabWiki: WikiFixture[];
  giteaWiki: WikiFixture[];
  close(): void;
}

function decodeBasic(auth: string | null): string | null {
  if (!auth || !auth.startsWith("Basic ")) return null;
  try {
    return Buffer.from(auth.slice("Basic ".length).trim(), "base64").toString("utf8");
  } catch {
    return null;
  }
}

function bearerToken(auth: string | null): string | null {
  const match = /^Bearer\s+(.+)$/iu.exec(auth ?? "");
  return match ? (match[1] as string).trim() : null;
}

function schemeToken(auth: string | null): string | null {
  const match = /^token\s+(.+)$/iu.exec(auth ?? "");
  return match ? (match[1] as string).trim() : null;
}

/** Which forge owns a git URL (`/octocat/…`, `/acme/…`, `/team/…`). */
function vendorForRepoPath(pathname: string): ForgeVendor | null {
  if (pathname.startsWith("/octocat/")) return "github";
  if (pathname.startsWith("/acme/")) return "gitlab";
  if (pathname.startsWith("/team/")) return "gitea";
  return null;
}

function gitAuthAccepted(vendor: ForgeVendor, auth: string | null): boolean {
  const tokens = TOKENS[vendor];
  if (vendor === "github") {
    const credential = decodeBasic(auth);
    return (
      credential === `x-access-token:${tokens.valid}` ||
      credential === `x-access-token:${tokens.least}`
    );
  }
  if (vendor === "gitlab") {
    const credential = decodeBasic(auth);
    return credential === `oauth2:${tokens.valid}` || credential === `oauth2:${tokens.least}`;
  }
  const presented = schemeToken(auth);
  return presented === tokens.valid || presented === tokens.least;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Resolve a git request path to an on-disk bare repository, or null. */
function repoDirFor(root: string, pathname: string): string | null {
  const base = pathname.replace(/\/info\/refs$/u, "").replace(/\/git-upload-pack$/u, "");
  const segments = base
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  if (segments.length === 0 || segments.some((segment) => segment === "..")) return null;
  const dir = join(root, "serve", ...segments);
  if (!existsSync(join(dir, "HEAD"))) return null;
  return dir;
}

function delayWithAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      timer = undefined;
      resolve();
    }, ms);
    signal?.addEventListener(
      "abort",
      () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        resolve();
      },
      { once: true },
    );
  });
}

async function startForgeMock(root: string): Promise<ForgeMock> {
  const mock: ForgeMock = {
    url: "",
    root,
    requests: [],
    gitDelayMs: 0,
    gitlabWiki: [
      { slug: "home", title: "Home", content: GITLAB_WIKI_HOME },
      { slug: "onboarding", title: "Onboarding", content: GITLAB_WIKI_ONBOARDING },
    ],
    giteaWiki: [
      { slug: "Home", title: "Home", content: GITEA_WIKI_HOME },
      { slug: "Ops", title: "Ops", content: GITEA_WIKI_OPS },
    ],
    close: () => undefined,
  };

  const serveGit = async (
    request: Request,
    url: URL,
    vendor: ForgeVendor,
    auth: string | null,
  ): Promise<Response> => {
    if (!gitAuthAccepted(vendor, auth)) {
      return new Response("unauthorized", {
        status: 401,
        headers: { "www-authenticate": 'Basic realm="cortex-forge-e2e"' },
      });
    }
    const repoDir = repoDirFor(root, url.pathname);
    if (!repoDir) return new Response("repository not found", { status: 404 });

    if (mock.gitDelayMs > 0) await delayWithAbort(mock.gitDelayMs, request.signal);

    const protocol = request.headers.get("git-protocol");
    const env: Record<string, string> = protocol ? { GIT_PROTOCOL: protocol } : {};

    if (url.pathname.endsWith("/info/refs")) {
      const service = url.searchParams.get("service") ?? "git-upload-pack";
      if (service !== "git-upload-pack") {
        return new Response("receive-pack not supported", { status: 403 });
      }
      const result = await runGitChild(
        ["upload-pack", "--stateless-rpc", "--advertise-refs", repoDir],
        undefined,
        env,
      );
      if (result.code !== 0) return new Response(result.stderr, { status: 500 });
      const body = Buffer.concat([
        pktLine("# service=git-upload-pack\n"),
        FLUSH_PKT,
        result.stdout,
      ]);
      return new Response(new Uint8Array(body), {
        status: 200,
        headers: {
          "content-type": "application/x-git-upload-pack-advertisement",
          "cache-control": "no-cache",
        },
      });
    }

    const input = new Uint8Array(await request.arrayBuffer());
    const result = await runGitChild(["upload-pack", "--stateless-rpc", repoDir], input, env);
    if (result.code !== 0) return new Response(result.stderr, { status: 500 });
    return new Response(new Uint8Array(result.stdout), {
      status: 200,
      headers: {
        "content-type": "application/x-git-upload-pack-result",
        "cache-control": "no-cache",
      },
    });
  };

  const serveRest = (url: URL, auth: string | null): Response => {
    const segments = url.pathname
      .split("/")
      .filter((segment) => segment.length > 0)
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });
    const api = segments[1];
    const tail = segments.slice(2);

    if (api === "v3") {
      const bearer = bearerToken(auth);
      const accepted =
        bearer === TOKENS.github.valid || bearer === TOKENS.github.least;
      if (!accepted) return jsonResponse({ message: "Bad credentials" }, 401);

      if (tail.length === 1 && tail[0] === "user") {
        if (bearer === TOKENS.github.least) {
          return jsonResponse(
            { message: "Resource not accessible by personal access token" },
            403,
          );
        }
        return jsonResponse({ login: "octocat", id: 9001, type: "User" });
      }
      if (tail.length === 2 && tail[0] === "user" && tail[1] === "repos") {
        return jsonResponse([
          {
            id: 1,
            name: "docs",
            full_name: "octocat/docs",
            private: true,
            default_branch: "main",
            html_url: `${mock.url}/octocat/docs`,
            clone_url: `${mock.url}/octocat/docs.git`,
            owner: { login: "octocat" },
          },
          {
            id: 2,
            name: "handbook",
            full_name: "octocat/handbook",
            private: true,
            default_branch: "main",
            html_url: `${mock.url}/octocat/handbook`,
            clone_url: `${mock.url}/octocat/handbook.git`,
            owner: { login: "octocat" },
          },
        ]);
      }
      if (tail.length === 3 && tail[0] === "repos") {
        const fullName = `${tail[1]}/${tail[2]}`;
        if (!existsSync(join(root, "serve", "octocat", `${tail[2]}.git`, "HEAD"))) {
          return jsonResponse({ message: "Not Found" }, 404);
        }
        return jsonResponse({
          full_name: fullName,
          name: tail[2],
          private: true,
          default_branch: "main",
          owner: { login: tail[1] },
        });
      }
      return jsonResponse({ message: "Not Found" }, 404);
    }

    if (api === "v4") {
      const bearer = bearerToken(auth);
      const accepted = bearer === TOKENS.gitlab.valid || bearer === TOKENS.gitlab.least;
      if (!accepted) return jsonResponse({ message: "401 Unauthorized" }, 401);

      if (tail.length === 1 && tail[0] === "user") {
        if (bearer === TOKENS.gitlab.least) {
          return jsonResponse(
            { message: "insufficient_granular_scope", error: "insufficient_granular_scope" },
            403,
          );
        }
        return jsonResponse({ username: "acme-bot", id: 42 });
      }
      if (tail.length === 1 && tail[0] === "projects") {
        return jsonResponse([
          {
            id: 101,
            path: "core",
            path_with_namespace: "acme/platform/core",
            visibility: "private",
            default_branch: "main",
            web_url: `${mock.url}/acme/platform/core`,
            http_url_to_repo: `${mock.url}/acme/platform/core.git`,
          },
        ]);
      }
      if (tail.length >= 2 && tail[0] === "projects") {
        const projectId = tail[1] ?? "";
        if (projectId !== "acme/platform/core") {
          return jsonResponse({ message: "404 Project Not Found" }, 404);
        }
        if (tail.length === 2) {
          return jsonResponse({
            id: 101,
            path: "core",
            path_with_namespace: projectId,
            visibility: "private",
            default_branch: "main",
            web_url: `${mock.url}/acme/platform/core`,
            http_url_to_repo: `${mock.url}/acme/platform/core.git`,
          });
        }
        if (tail.length === 3 && tail[2] === "wikis") {
          return jsonResponse(
            mock.gitlabWiki.map((page) => ({
              slug: page.slug,
              title: page.title,
              content: page.content,
            })),
          );
        }
        return jsonResponse({ message: "Not Found" }, 404);
      }
      return jsonResponse({ message: "Not Found" }, 404);
    }

    if (api === "v1") {
      const presented = schemeToken(auth);
      const accepted =
        presented === TOKENS.gitea.valid || presented === TOKENS.gitea.least;
      if (!accepted) return jsonResponse({ message: "Unauthorized" }, 401);

      if (tail.length === 1 && tail[0] === "user") {
        if (presented === TOKENS.gitea.least) {
          return jsonResponse(
            {
              message: "token does not have required scope",
              errors: ["required scope: read:user"],
            },
            403,
          );
        }
        return jsonResponse({ login: "gitea-team", id: 77 });
      }
      if (tail.length === 2 && tail[0] === "user" && tail[1] === "repos") {
        return jsonResponse([
          {
            id: 7,
            name: "handbook",
            full_name: "team/handbook",
            private: true,
            default_branch: "main",
            html_url: `${mock.url}/team/handbook`,
            clone_url: `${mock.url}/team/handbook.git`,
            owner: { login: "team" },
          },
        ]);
      }
      if (tail.length >= 3 && tail[0] === "repos") {
        const owner = tail[1] ?? "";
        const name = tail[2] ?? "";
        const fullName = `${owner}/${name}`;
        if (!existsSync(join(root, "serve", "team", `${name}.git`, "HEAD"))) {
          return jsonResponse({ message: "Not Found" }, 404);
        }
        if (tail.length === 3) {
          return jsonResponse({
            full_name: fullName,
            name,
            private: true,
            default_branch: "main",
            owner: { login: owner },
            clone_url: `${mock.url}/${fullName}.git`,
          });
        }
        if (tail.length === 5 && tail[3] === "wiki" && tail[4] === "pages") {
          return jsonResponse(mock.giteaWiki.map((page) => ({ title: page.title })));
        }
        if (tail.length === 6 && tail[3] === "wiki" && tail[4] === "page") {
          const title = tail[5] ?? "";
          const page = mock.giteaWiki.find((entry) => entry.title === title);
          if (!page) return jsonResponse({ message: "Not Found" }, 404);
          return jsonResponse({
            title: page.title,
            content_base64: b64(page.content),
            sub_url: page.slug,
          });
        }
        return jsonResponse({ message: "Not Found" }, 404);
      }
      return jsonResponse({ message: "Not Found" }, 404);
    }

    return jsonResponse({ message: "Not Found" }, 404);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const auth = request.headers.get("authorization");
      const isGit =
        url.pathname.endsWith("/info/refs") || url.pathname.endsWith("/git-upload-pack");
      const vendor = isGit
        ? vendorForRepoPath(url.pathname)
        : url.pathname.startsWith("/api/v3")
          ? "github"
          : url.pathname.startsWith("/api/v4")
            ? "gitlab"
            : url.pathname.startsWith("/api/v1")
              ? "gitea"
              : null;

      let response: Response;
      try {
        if (isGit) {
          if (!vendor) {
            response = new Response("unknown forge path", { status: 404 });
          } else {
            response = await serveGit(request, url, vendor, auth);
          }
        } else {
          response = serveRest(url, auth);
        }
      } catch (error) {
        response = new Response(String(error), { status: 500 });
      }

      mock.requests.push({
        kind: isGit ? "git" : "rest",
        vendor,
        method: request.method,
        path: url.pathname,
        auth,
        status: response.status,
      });
      return response;
    },
  });

  mock.url = `http://127.0.0.1:${server.port}`;
  mock.close = () => {
    server.stop(true);
  };
  return mock;
}

// ---------------------------------------------------------------------------
// Live daemon harness
// ---------------------------------------------------------------------------

interface DaemonHarness {
  engine: CortexEngine;
  server: CortexHttpServer;
  signer: PrincipalKeypair;
  url: string;
  dbPath: string;
  dataDir: string;
  reposDir: string;
  headers: Record<string, string>;
  call(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<HttpResult>;
  close(): Promise<void>;
}

async function startDaemon(root: string): Promise<DaemonHarness> {
  const dataDir = join(root, "daemon");
  const reposDir = join(dataDir, "repos");
  mkdirSync(reposDir, { recursive: true });
  const dbPath = join(root, "cortex.sqlite");

  const engine = new CortexEngine({ dbPath });
  const signer = generateKeypair("human:git-forges-e2e", "human");
  engine.registerPrincipal(signer);

  const options: CortexHttpOptions = {
    apiKey: ADMIN_KEY,
    defaultScopeId: SCOPE,
    dataDir,
    reposDir,
    port: 0,
    host: "127.0.0.1",
  };
  const server = createCortexHttpServer(engine, signer, options);
  const info = await server.listen(0, "127.0.0.1");
  const headers = { "x-api-key": ADMIN_KEY };

  return {
    engine,
    server,
    signer,
    url: info.url,
    dbPath,
    dataDir,
    reposDir,
    headers,
    call: (method, path, body, extraHeaders = {}) =>
      httpRequest(info.url, method, path, body, { ...headers, ...extraHeaders }),
    close: async () => {
      server.server.closeAllConnections?.();
      await server.close().catch(() => undefined);
      try {
        engine.close();
      } catch {
        /* already closed */
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Secret-leak helpers
// ---------------------------------------------------------------------------

/** Every representation a PAT can take on disk or on the wire. */
const SECRET_VARIANTS: string[] = (() => {
  const variants: string[] = [];
  for (const vendor of FORGES) {
    for (const token of [TOKENS[vendor].valid, TOKENS[vendor].least, TOKENS[vendor].bad]) {
      variants.push(token);
      variants.push(b64(`x-access-token:${token}`));
      variants.push(b64(`oauth2:${token}`));
      variants.push(b64(`${token}:`));
      variants.push(b64(`:${token}`));
    }
  }
  return variants;
})();

function leaksSecret(text: string): string | null {
  for (const variant of SECRET_VARIANTS) {
    if (variant.length > 0 && text.includes(variant)) return variant;
  }
  return null;
}

function expectNoSecret(text: string, label: string): void {
  const leaked = leaksSecret(text);
  expect(leaked, `${label} leaked ${leaked ? `${leaked.slice(0, 8)}…` : ""}`).toBeNull();
}

function walkFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) files.push(absolute);
    }
  };
  visit(root);
  return files;
}

// ---------------------------------------------------------------------------
// Shared harness state
// ---------------------------------------------------------------------------

type RepoKey =
  | "githubDocs"
  | "githubWiki"
  | "githubHandbook"
  | "gitlabCore"
  | "giteaHandbook"
  | "giteaSlow";

interface Harness {
  root: string;
  mock: ForgeMock;
  daemon: DaemonHarness;
  repos: Record<RepoKey, SeedRepo>;
}

let harness: Harness;
const connectionIds: Partial<Record<ForgeVendor | "slow" | "alias", string>> = {};

function call(method: string, path: string, body?: unknown): Promise<HttpResult> {
  return harness.daemon.call(method, path, body);
}

async function createConnection(payload: Json): Promise<Json> {
  const response = await call("POST", "/v1/sources/git", payload);
  expect(response.status, JSON.stringify(response.json)).toBe(201);
  return response.json.connection as Json;
}

async function syncConnection(id: string): Promise<Json> {
  const response = await call("POST", `/v1/sources/git/${encodeURIComponent(id)}/sync`);
  expect(response.status, response.text).toBe(200);
  expect(response.json.success).toBe(true);
  return response.json.result as Json;
}

async function recall(query: string, k = 8): Promise<Json[]> {
  const response = await call("POST", "/v1/recall", { scope: SCOPE, query, k, maxTokens: 100_000 });
  expect(response.status, response.text).toBe(200);
  expect(Array.isArray(response.json.items)).toBe(true);
  return response.json.items as Json[];
}

function hitsContaining(items: Json[], needle: string): Json[] {
  return items.filter((item) => String(item.content ?? "").includes(needle));
}

async function recallSources(query: string, needle: string): Promise<string[]> {
  return hitsContaining(await recall(query), needle).map((item) => String(item.sourceUri ?? ""));
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("Wave 31 multi-forge Git E2E (GitHub · GitLab · Gitea)", () => {
  beforeAll(async () => {
    mkdirSync(TEMP_ROOT, { recursive: true });
    const root = join(TEMP_ROOT, `cortex-git-forges-e2e-${randomUUID()}`);
    mkdirSync(root, { recursive: true });

    const repos: Record<RepoKey, SeedRepo> = {
      githubDocs: createServedRepo(root, "octocat/docs.git", {
        "README.md": GITHUB_README,
        "docs/guide.md": guideDoc(GUIDE_CHANGING_V1),
        "docs/removed.md": REMOVED_DOC,
        "src/pipeline.ts": PIPELINE_TS,
      }),
      githubWiki: createServedRepo(root, "octocat/docs.wiki.git", {
        "Home.md": WIKI_HOME,
        "Setup.md": WIKI_SETUP,
      }),
      githubHandbook: createServedRepo(root, "octocat/handbook.git", {
        "notes/alias.md": ALIAS_NOTE,
      }),
      gitlabCore: createServedRepo(root, "acme/platform/core.git", {
        "docs/architecture.md": GITLAB_ARCH,
        "docs/runbook.md": GITLAB_RUNBOOK,
      }),
      giteaHandbook: createServedRepo(root, "team/handbook.git", {
        "README.md": GITEA_README,
        "handbook/onboarding.md": GITEA_ONBOARDING,
      }),
      giteaSlow: createServedRepo(root, "team/slow.git", {
        "README.md": "# Slow Repository\n\nThis repository hangs long enough for the abort proof.\n",
      }),
    };

    const mock = await startForgeMock(root);
    const daemon = await startDaemon(root);
    harness = { root, mock, daemon, repos };
  }, 180_000);

  afterAll(async () => {
    if (!harness) return;
    try {
      harness.mock.close();
    } catch {
      /* already stopped */
    }
    try {
      await harness.daemon.close();
    } catch {
      /* already closed */
    }
    rmSync(harness.root, { recursive: true, force: true });
  }, 120_000);

  // -------------------------------------------------------------------------
  // 1. Least-privilege `verify()` tolerance for all three forges
  // -------------------------------------------------------------------------

  test("least-privilege tokens (GET /user → 403) verify as valid on every forge", async () => {
    for (const vendor of FORGES) {
      const response = await call("POST", "/v1/sources/git/verify", {
        vendor,
        baseUrl: harness.mock.url,
        token: TOKENS[vendor].least,
      });
      expect(response.status, response.text).toBe(200);
      expect(response.json.success).toBe(true);
      expect(response.json.vendor).toBe(vendor);
      expect(response.json.valid).toBe(true);
      expect(response.json.login).toBeNull();
      expect(response.json.message).toBe(LEAST_PRIVILEGE_VERIFY_MESSAGE);
    }

    // The forge really denied the profile read; the daemon tolerated it.
    for (const vendor of FORGES) {
      const profileRead = harness.mock.requests.find(
        (entry) =>
          entry.kind === "rest" &&
          entry.path.endsWith("/user") &&
          entry.auth === restHeader(vendor, TOKENS[vendor].least),
      );
      expect(profileRead, `${vendor} profile read was never attempted`).toBeDefined();
      expect(profileRead?.status).toBe(403);
    }

    // A least-privilege token still clones and syncs: only its profile read
    // was denied, exactly as the real forges behave.
    const leastConnection = await createConnection({
      scope: SCOPE,
      vendor: "gitea",
      repoUrl: `${harness.mock.url}/team/slow.git`,
      baseUrl: harness.mock.url,
      token: TOKENS.gitea.least,
      branch: "main",
      globs: ["**/*.md"],
    });
    const leastSync = await syncConnection(String(leastConnection.id));
    expect(leastSync.filesIngested).toBeGreaterThanOrEqual(1);
    expect(String(leastSync.commitSha).length).toBe(40);
    const leastDeleted = await call("DELETE", `/v1/sources/git/${String(leastConnection.id)}`);
    expect(leastDeleted.status).toBe(200);
  }, 60_000);

  // -------------------------------------------------------------------------
  // 2. Bad PAT → HTTP 403 forge_auth_failed (never 401) with plain language
  // -------------------------------------------------------------------------

  test("a rejected PAT never surfaces as HTTP 401 and explains itself", async () => {
    for (const vendor of FORGES) {
      const verify = await call("POST", "/v1/sources/git/verify", {
        vendor,
        baseUrl: harness.mock.url,
        token: TOKENS[vendor].bad,
      });
      expect(verify.status).toBe(403);
      expect(verify.status).not.toBe(401);
      expect(verify.json.success).toBe(false);
      expect(verify.json.error?.code).toBe("forge_auth_failed");
      expect(typeof verify.json.error?.explained?.title).toBe("string");
      expect(String(verify.json.error.explained.title).length).toBeGreaterThan(0);
      expect(String(verify.json.error.explained.fix).length).toBeGreaterThan(0);
      expect(String(verify.json.error.explained.raw).length).toBeGreaterThan(0);
      expectNoSecret(verify.text, `${vendor} bad-token verify`);

      const browse = await call("POST", "/v1/sources/git/browse", {
        vendor,
        baseUrl: harness.mock.url,
        token: TOKENS[vendor].bad,
      });
      expect(browse.status).toBe(403);
      expect(browse.status).not.toBe(401);
      expect(browse.json.error?.code).toBe("forge_auth_failed");
      expect(String(browse.json.error?.explained?.title ?? "").length).toBeGreaterThan(0);
      expectNoSecret(browse.text, `${vendor} bad-token browse`);
    }

    // The forge answered 401 and the daemon translated it.
    const github401 = harness.mock.requests.find(
      (entry) =>
        entry.kind === "rest" &&
        entry.path === "/api/v3/user" &&
        entry.auth === restHeader("github", TOKENS.github.bad),
    );
    expect(github401?.status).toBe(401);

    // A git request without an Authorization header is rejected outright.
    const anonymous = await fetch(
      `${harness.mock.url}/octocat/docs.git/info/refs?service=git-upload-pack`,
    );
    expect(anonymous.status).toBe(401);
    expect(String(anonymous.headers.get("www-authenticate") ?? "")).toContain("Basic");
    expect((await anonymous.text()).length).toBeGreaterThan(0);

    // A bad PAT also fails a real clone with the same 403 shape.
    const badConnection = await createConnection({
      scope: SCOPE,
      vendor: "github",
      repoUrl: `${harness.mock.url}/octocat/docs.git`,
      baseUrl: harness.mock.url,
      token: TOKENS.github.bad,
      branch: "main",
      globs: ["**/*.md"],
    });
    const badSync = await call("POST", `/v1/sources/git/${String(badConnection.id)}/sync`);
    expect(badSync.status).toBe(403);
    expect(badSync.status).not.toBe(401);
    expect(badSync.json.error?.code).toBe("forge_auth_failed");
    expect(String(badSync.json.error?.explained?.title ?? "").length).toBeGreaterThan(0);
    expectNoSecret(badSync.text, "bad-token clone");

    const deleted = await call("DELETE", `/v1/sources/git/${String(badConnection.id)}`);
    expect(deleted.status).toBe(200);
  }, 60_000);

  // -------------------------------------------------------------------------
  // 3. Browse repos (GitLab subgroups preserved)
  // -------------------------------------------------------------------------

  test("browse lists repositories for every forge and keeps GitLab subgroups", async () => {
    const github = await call("POST", "/v1/sources/git/browse", {
      vendor: "github",
      baseUrl: harness.mock.url,
      token: TOKENS.github.least,
    });
    expect(github.status, github.text).toBe(200);
    const githubRepos = (github.json.repos ?? []) as Json[];
    const githubDocs = githubRepos.find((repo) => repo.fullName === "octocat/docs");
    expect(githubDocs).toBeDefined();
    expect(String(githubDocs?.cloneUrl)).toBe(`${harness.mock.url}/octocat/docs.git`);

    const gitlab = await call("POST", "/v1/sources/git/browse", {
      vendor: "gitlab",
      baseUrl: harness.mock.url,
      token: TOKENS.gitlab.least,
    });
    expect(gitlab.status, gitlab.text).toBe(200);
    const gitlabRepos = (gitlab.json.repos ?? []) as Json[];
    const subgroup = gitlabRepos.find((repo) => repo.fullName === "acme/platform/core");
    expect(subgroup, JSON.stringify(gitlabRepos)).toBeDefined();
    expect(subgroup?.owner).toBe("acme/platform");
    expect(subgroup?.name).toBe("core");
    expect(String(subgroup?.cloneUrl)).toBe(`${harness.mock.url}/acme/platform/core.git`);

    const gitea = await call("POST", "/v1/sources/git/browse", {
      vendor: "gitea",
      baseUrl: harness.mock.url,
      token: TOKENS.gitea.least,
    });
    expect(gitea.status, gitea.text).toBe(200);
    const giteaRepos = (gitea.json.repos ?? []) as Json[];
    expect(giteaRepos.some((repo) => repo.fullName === "team/handbook")).toBe(true);
  }, 30_000);

  // -------------------------------------------------------------------------
  // 4. GitHub: connect, initial sync, Code-as-Graph, wiki clone
  // -------------------------------------------------------------------------

  test("GitHub: plain http clone, code graph, docs and .wiki.git ingestion", async () => {
    const connection = await createConnection({
      scope: SCOPE,
      vendor: "github",
      repoUrl: `${harness.mock.url}/octocat/docs.git`,
      baseUrl: harness.mock.url,
      token: TOKENS.github.valid,
      globs: ["**/*.md", "**/*.ts"],
      wikiEnabled: true,
    });
    connectionIds.github = String(connection.id);
    // `branch` was omitted: the daemon resolved the forge default branch.
    expect(connection.vendor).toBe("github");
    expect(connection.branch).toBe("main");
    expect(connection.hasToken).toBe(true);
    expect(connection.tokenLast4).toBe(TOKENS.github.valid.slice(-4));
    expect(connection.wikiEnabled).toBe(true);

    const result = await syncConnection(String(connection.id));
    expect(result.filesIngested).toBeGreaterThanOrEqual(4);
    expect(String(result.commitSha).length).toBe(40);
    expect(Number(result.wikiPagesIngested)).toBeGreaterThanOrEqual(2);

    // Both the repository and `.wiki.git` are real shallow clones (depth 1).
    expect(
      existsSync(join(harness.daemon.reposDir, String(connection.id), ".git", "shallow")),
    ).toBe(true);
    expect(
      existsSync(
        join(harness.daemon.reposDir, `${String(connection.id)}-wiki`, ".git", "shallow"),
      ),
    ).toBe(true);

    const readme = await recallSources("Zephyr96", "Zephyr96");
    expect(readme).toContain("github://octocat/docs/README.md");

    const stable = await recallSources("Anchorage73", "Anchorage73");
    expect(stable).toContain("github://octocat/docs/docs/guide.md");

    const code = await recall("orchestrateZephyrPipeline");
    const codeHit = hitsContaining(code, "orchestrateZephyrPipeline")[0];
    expect(codeHit).toBeDefined();
    expect(String(codeHit?.sourceUri)).toBe("github://octocat/docs/src/pipeline.ts");

    const codeEvidence = await call(
      "GET",
      `/v1/evidence/by-source?scope=${encodeURIComponent(SCOPE)}&sourceUri=${encodeURIComponent("github://octocat/docs/src/pipeline.ts")}`,
    );
    expect(codeEvidence.status, codeEvidence.text).toBe(200);
    const codeItems = (codeEvidence.json.items ?? []) as Json[];
    expect(codeItems.length).toBeGreaterThan(0);
    const symbolCount = Math.max(
      ...codeItems.map((item) => Number(item.metadata?.codeSymbolCount ?? 0)),
    );
    expect(symbolCount).toBeGreaterThanOrEqual(3);
    expect(
      codeItems.some((item) =>
        (item.metadata?.codeSymbols ?? []).some?.((symbol: string) =>
          symbol.includes("orchestrateZephyrPipeline"),
        ),
      ),
    ).toBe(true);

    const wiki = await recallSources("WikiGithub33", "WikiGithub33");
    expect(wiki).toContain("github://octocat/docs/wiki/Home.md");
  }, 120_000);

  // -------------------------------------------------------------------------
  // 5. GitLab: subgroup connect + REST wiki
  // -------------------------------------------------------------------------

  test("GitLab: deep subgroup repo syncs and its REST wiki is ingestion-ready", async () => {
    const connection = await createConnection({
      scope: SCOPE,
      vendor: "gitlab",
      repoUrl: `${harness.mock.url}/acme/platform/core.git`,
      baseUrl: harness.mock.url,
      token: TOKENS.gitlab.valid,
      globs: ["**/*.md"],
      wikiEnabled: true,
    });
    connectionIds.gitlab = String(connection.id);
    expect(connection.vendor).toBe("gitlab");
    expect(connection.name).toBe("acme/platform/core");
    expect(connection.branch).toBe("main");

    const result = await syncConnection(String(connection.id));
    expect(result.filesIngested).toBeGreaterThanOrEqual(2);
    expect(Number(result.wikiPagesIngested)).toBeGreaterThanOrEqual(2);

    const architecture = await recallSources("Nimbus55", "Nimbus55");
    expect(architecture).toContain("gitlab://acme/platform/core/docs/architecture.md");

    const runbook = await recallSources("Ravine66", "Ravine66");
    expect(runbook.some((uri) => uri.startsWith("gitlab://acme/platform/core/"))).toBe(true);

    const wiki = await recallSources("WikiGitlab36", "WikiGitlab36");
    expect(wiki).toContain("gitlab://acme/platform/core/wiki/home.md");

    // The wiki REST call carried the URL-encoded subgroup project id.
    expect(
      harness.mock.requests.some(
        (entry) =>
          entry.path === "/api/v4/projects/acme%2Fplatform%2Fcore/wikis" &&
          entry.auth === restHeader("gitlab", TOKENS.gitlab.valid),
      ),
    ).toBe(true);
    // The default-branch lookup used the same encoded subgroup project id.
    expect(
      harness.mock.requests.some(
        (entry) =>
          entry.path === "/api/v4/projects/acme%2Fplatform%2Fcore" &&
          entry.auth === restHeader("gitlab", TOKENS.gitlab.valid),
      ),
    ).toBe(true);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 6. Gitea over plain http:// LAN
  // -------------------------------------------------------------------------

  test("Gitea: plain http:// LAN forge syncs the repository and its base64 wiki", async () => {
    const connection = await createConnection({
      scope: SCOPE,
      vendor: "gitea",
      repoUrl: `${harness.mock.url}/team/handbook.git`,
      baseUrl: harness.mock.url,
      token: TOKENS.gitea.valid,
      globs: ["**/*.md"],
      wikiEnabled: true,
    });
    connectionIds.gitea = String(connection.id);
    expect(connection.vendor).toBe("gitea");
    expect(connection.baseUrl).toBe(harness.mock.url);
    expect(connection.branch).toBe("main");

    const result = await syncConnection(String(connection.id));
    expect(result.filesIngested).toBeGreaterThanOrEqual(2);
    expect(Number(result.wikiPagesIngested)).toBeGreaterThanOrEqual(2);

    const onboarding = await recallSources("Lighthouse44", "Lighthouse44");
    expect(onboarding).toContain("gitea://team/handbook/handbook/onboarding.md");

    const wikiHome = await recallSources("WikiGitea38", "WikiGitea38");
    expect(wikiHome).toContain("gitea://team/handbook/wiki/Home.md");

    // The wiki page body arrived base64-encoded, exactly like Gitea's API.
    expect(
      harness.mock.requests.some(
        (entry) =>
          entry.path === "/api/v1/repos/team/handbook/wiki/page/Home" &&
          entry.auth === restHeader("gitea", TOKENS.gitea.valid),
      ),
    ).toBe(true);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 7. Exact auth headers and clone auth schemes
  // -------------------------------------------------------------------------

  test("every git request uses the exact per-forge clone auth scheme", () => {
    const gitEntries = harness.mock.requests.filter((entry) => entry.kind === "git");
    expect(gitEntries.length).toBeGreaterThan(0);
    // No forge ever clones with a Bearer REST credential.
    expect(gitEntries.every((entry) => !/^Bearer\s/iu.test(entry.auth ?? ""))).toBe(true);
    // Every ACCEPTED git request was authenticated.
    expect(gitEntries.filter((entry) => entry.status === 200).every((entry) => entry.auth !== null)).toBe(
      true,
    );

    for (const vendor of FORGES) {
      const accepted = gitEntries.filter((entry) => entry.vendor === vendor && entry.status === 200);
      expect(accepted.length, `${vendor} had no accepted git requests`).toBeGreaterThan(0);
      const allowed = new Set([
        cloneHeader(vendor, TOKENS[vendor].valid),
        cloneHeader(vendor, TOKENS[vendor].least),
      ]);
      for (const entry of accepted) expect(allowed.has(entry.auth ?? "")).toBe(true);
      expect(
        accepted.some((entry) => entry.auth === cloneHeader(vendor, TOKENS[vendor].valid)),
      ).toBe(true);

      // Both the ref advertisement (GET) and the upload-pack body (POST) are
      // authenticated individually.
      const methods = new Set(accepted.map((entry) => entry.method));
      expect(methods.has("GET")).toBe(true);
      expect(methods.has("POST")).toBe(true);
    }

    // The GitHub wiki is cloned with the same x-access-token basic scheme.
    expect(
      gitEntries.some(
        (entry) =>
          entry.path.startsWith("/octocat/docs.wiki.git") &&
          entry.status === 200 &&
          entry.auth === cloneHeader("github", TOKENS.github.valid),
      ),
    ).toBe(true);

    // The GitLab clone proves the oauth2:<pat> user, not a plain token.
    const gitlabClone = gitEntries.find(
      (entry) => entry.path.startsWith("/acme/platform/core.git") && entry.status === 200,
    );
    expect(decodeBasic(gitlabClone?.auth ?? null)).toBe(`oauth2:${TOKENS.gitlab.valid}`);

    // Gitea sends the `token <pat>` header for git as well as REST.
    const giteaClone = gitEntries.find(
      (entry) => entry.path.startsWith("/team/handbook.git") && entry.status === 200,
    );
    expect(giteaClone?.auth).toBe(`token ${TOKENS.gitea.valid}`);

    // Rejected git requests carried the rejected token (or no token at all).
    const rejected = gitEntries.filter((entry) => entry.status === 401);
    expect(rejected.length).toBeGreaterThanOrEqual(2);
    expect(rejected.some((entry) => entry.auth === null)).toBe(true);
    for (const entry of rejected) {
      if (entry.auth === null) continue;
      expect(entry.auth).toBe(cloneHeader("github", TOKENS.github.bad));
    }

    // REST uses the per-forge REST scheme on every successful call.
    for (const vendor of FORGES) {
      const allowed = new Set([
        restHeader(vendor, TOKENS[vendor].valid),
        restHeader(vendor, TOKENS[vendor].least),
      ]);
      const restOk = harness.mock.requests.filter(
        (entry) => entry.kind === "rest" && entry.vendor === vendor && entry.status < 300,
      );
      expect(restOk.length, `${vendor} had no successful REST calls`).toBeGreaterThan(0);
      for (const entry of restOk) expect(allowed.has(entry.auth ?? "")).toBe(true);
      expect(restOk.some((entry) => entry.auth === restHeader(vendor, TOKENS[vendor].valid))).toBe(
        true,
      );
    }
  }, 30_000);

  // -------------------------------------------------------------------------
  // 8. Incremental sync: unchanged repo skips every file
  // -------------------------------------------------------------------------

  test("second sync with no upstream change skips every file", async () => {
    const before = await call("GET", `/v1/sources/git/${String(connectionIds.github)}`);
    expect(before.status).toBe(200);
    const previousSha = String(before.json.connection.lastCommitSha ?? "");

    const result = await syncConnection(String(connectionIds.github));
    expect(result.filesIngested).toBe(0);
    expect(Number(result.filesSkipped)).toBeGreaterThanOrEqual(4);
    expect(Number(result.filesScanned)).toBeGreaterThanOrEqual(4);
    expect(Number(result.wikiPagesIngested ?? 0)).toBe(0);
    expect(result.commitSha).toBe(previousSha);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 9. Modify replaces only the changed chunk
  // -------------------------------------------------------------------------

  test("modifying one section replaces it while the unchanged chunk survives", async () => {
    harness.repos.githubDocs.write("docs/guide.md", guideDoc(GUIDE_CHANGING_V2));
    const head = harness.repos.githubDocs.commit("update the changing section");

    const result = await syncConnection(String(connectionIds.github));
    expect(result.filesIngested).toBe(1);
    expect(Number(result.filesForgotten)).toBeGreaterThanOrEqual(1);
    expect(result.commitSha).toBe(head);

    const stable = await recallSources("Anchorage73", "Anchorage73");
    expect(stable).toContain("github://octocat/docs/docs/guide.md");

    const revised = await recallSources("Comet22", "Comet22");
    expect(revised).toContain("github://octocat/docs/docs/guide.md");

    expect(hitsContaining(await recall("Beacon11"), "Beacon11").length).toBe(0);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 10. Delete retracts the file completely
  // -------------------------------------------------------------------------

  test("deleting a file retracts its evidence with zero stale recall hits", async () => {
    harness.repos.githubDocs.remove("docs/removed.md");
    harness.repos.githubDocs.commit("delete the deprecated notes");

    const result = await syncConnection(String(connectionIds.github));
    expect(Number(result.filesForgotten)).toBeGreaterThanOrEqual(1);

    expect(hitsContaining(await recall("Vector88"), "Vector88").length).toBe(0);
    const bySource = await call(
      "GET",
      `/v1/evidence/by-source?scope=${encodeURIComponent(SCOPE)}&sourceUri=${encodeURIComponent("github://octocat/docs/docs/removed.md")}`,
    );
    expect(bySource.status).toBe(200);
    expect((bySource.json.items ?? []).length).toBe(0);

    // The untouched files are still there.
    expect((await recallSources("Zephyr96", "Zephyr96")).length).toBeGreaterThan(0);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 11. GitHub wiki removal retracts the page
  // -------------------------------------------------------------------------

  test("removing a GitHub wiki page upstream retracts it on the next sync", async () => {
    harness.repos.githubWiki.remove("Setup.md");
    harness.repos.githubWiki.commit("remove the setup page");

    const result = await syncConnection(String(connectionIds.github));
    expect(Number(result.wikiPagesIngested ?? 0)).toBe(0);

    expect(hitsContaining(await recall("WikiSetup34"), "WikiSetup34").length).toBe(0);
    expect((await recallSources("WikiGithub33", "WikiGithub33")).length).toBeGreaterThan(0);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 12. GitLab wiki removal retracts the page
  // -------------------------------------------------------------------------

  test("removing a GitLab wiki page upstream retracts it on the next sync", async () => {
    harness.mock.gitlabWiki = harness.mock.gitlabWiki.filter(
      (page) => page.slug !== "onboarding",
    );

    await syncConnection(String(connectionIds.gitlab));

    expect(hitsContaining(await recall("WikiGitlabOnboard37"), "WikiGitlabOnboard37").length).toBe(
      0,
    );
    expect((await recallSources("WikiGitlab36", "WikiGitlab36")).length).toBeGreaterThan(0);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 13. Gitea wiki removal retracts the page
  // -------------------------------------------------------------------------

  test("removing a Gitea wiki page upstream retracts it on the next sync", async () => {
    harness.mock.giteaWiki = harness.mock.giteaWiki.filter((page) => page.title !== "Ops");

    await syncConnection(String(connectionIds.gitea));

    expect(hitsContaining(await recall("WikiGiteaOps39"), "WikiGiteaOps39").length).toBe(0);
    expect((await recallSources("WikiGitea38", "WikiGitea38")).length).toBeGreaterThan(0);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 14. Abort/unlock on an in-flight sync
  // -------------------------------------------------------------------------

  test("abort unlocks an in-flight sync without advancing the commit and retry succeeds", async () => {
    const connection = await createConnection({
      scope: SCOPE,
      vendor: "gitea",
      repoUrl: `${harness.mock.url}/team/slow.git`,
      baseUrl: harness.mock.url,
      token: TOKENS.gitea.valid,
      branch: "main",
      globs: ["**/*.md"],
    });
    const id = String(connection.id);
    connectionIds.slow = id;
    expect(connection.lastCommitSha).toBeUndefined();

    // A first, uninterrupted sync fixes the commit watermark the abort must
    // never advance.
    const baseline = await syncConnection(id);
    expect(String(baseline.commitSha).length).toBe(40);
    const before = await call("GET", `/v1/sources/git/${id}`);
    expect(before.json.connection.lastStatus).toBe("ok");
    expect(before.json.connection.lastCommitSha).toBe(baseline.commitSha);

    harness.mock.gitDelayMs = 5_000;
    const inFlight = call("POST", `/v1/sources/git/${id}/sync`);

    try {
      await until(async () => {
        const status = await call("GET", `/v1/sources/git/${id}`);
        return status.json.connection?.lastStatus === "syncing" ? status : undefined;
      }, "the sync to be in flight");
    } finally {
      harness.mock.gitDelayMs = 0;
    }

    const abort = await call("POST", `/v1/sources/git/${id}/abort`);
    expect(abort.status, abort.text).toBe(200);
    expect(abort.json.aborted).toBe(true);
    expect(abort.json.connection.lastStatus).toBe("error");
    expect(abort.json.connection.lastError).toBe("Sync aborted");
    // The watermark stayed exactly where the aborted run found it.
    expect(abort.json.connection.lastCommitSha).toBe(baseline.commitSha);

    // The killed request unwinds as a clean conflict/aborted, never a 200.
    const abortedResponse = await inFlight;
    expect(abortedResponse.status).toBe(409);
    expect(abortedResponse.json.code).toBe("aborted");

    // The connection is unlocked: an immediate retry succeeds cleanly.
    const retry = await syncConnection(id);
    expect(String(retry.commitSha).length).toBe(40);

    const after = await call("GET", `/v1/sources/git/${id}`);
    expect(after.json.connection.lastStatus).toBe("ok");
    expect(after.json.connection.lastError).toBeUndefined();
    expect(after.json.connection.lastCommitSha).toBe(retry.commitSha);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 15. Zero credential leakage
  // -------------------------------------------------------------------------

  test("no PAT ever reaches an API response, SQLite column or clone directory", async () => {
    const bodies: string[] = [];

    for (const vendor of FORGES) {
      const list = await call("GET", "/v1/sources/git");
      expect(list.status).toBe(200);
      bodies.push(list.text);

      const id = connectionIds[vendor];
      expect(id).toBeDefined();
      const single = await call("GET", `/v1/sources/git/${String(id)}`);
      expect(single.status).toBe(200);
      bodies.push(single.text);

      const filtered = await call("GET", `/v1/sources/git?vendor=${vendor}`);
      expect(filtered.status).toBe(200);
      bodies.push(filtered.text);

      const verifyBad = await call("POST", "/v1/sources/git/verify", {
        vendor,
        baseUrl: harness.mock.url,
        token: TOKENS[vendor].bad,
      });
      bodies.push(verifyBad.text);
      const browseBad = await call("POST", "/v1/sources/git/browse", {
        vendor,
        baseUrl: harness.mock.url,
        token: TOKENS[vendor].bad,
      });
      bodies.push(browseBad.text);
    }

    for (const [index, body] of bodies.entries()) {
      expectNoSecret(body, `API response #${index}`);
    }

    // SQLite: every plaintext column of git_connections.
    const db = new Database(harness.daemon.dbPath, { readonly: true });
    try {
      const rows = db.prepare("SELECT * FROM git_connections").all() as Json[];
      expect(rows.length).toBeGreaterThanOrEqual(3);
      const dump = JSON.stringify(rows);
      expectNoSecret(dump, "git_connections rows");
      // Only the 4-character hint and the AES-256-GCM ciphertext are stored.
      expect(rows.some((row) => typeof row.token_last4 === "string")).toBe(true);
      expect(rows.some((row) => typeof row.token_ciphertext === "string")).toBe(true);
      expect(rows.some((row) => typeof row.token_iv === "string" && typeof row.token_tag === "string")).toBe(true);
      for (const row of rows) {
        expect(Object.keys(row).length).toBeGreaterThan(10);
      }
    } finally {
      db.close();
    }

    // Clone directories: no token in any file, no auth header persisted.
    const files = walkFiles(harness.daemon.reposDir);
    expect(files.length).toBeGreaterThan(0);
    let configs = 0;
    for (const file of files) {
      let stat;
      try {
        stat = statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      const text = readFileSync(file).toString("utf8");
      expectNoSecret(text, `clone file ${file}`);
      // The transient `-c http.extraHeader=…` credential is never persisted.
      if (file.endsWith(".git/config")) {
        configs += 1;
        expect(text.toLowerCase()).not.toContain("extraheader");
        expect(text).not.toContain("x-access-token");
        expect(text).not.toContain("oauth2:");
      }
      // `.git/FETCH_HEAD` is scrubbed after every clone/fetch.
      expect(file.endsWith("FETCH_HEAD"), `FETCH_HEAD was not scrubbed: ${file}`).toBe(false);
    }
    expect(configs).toBeGreaterThan(0);
  }, 60_000);

  // -------------------------------------------------------------------------
  // 16. Backwards-compatible alias + purge-on-delete
  // -------------------------------------------------------------------------

  test("/v1/sources/github alias still works and purge deletes every trace", async () => {
    const aliasResponse = await call("POST", "/v1/sources/github", {
      scope: SCOPE,
      repoUrl: `${harness.mock.url}/octocat/handbook.git`,
      baseUrl: harness.mock.url,
      token: TOKENS.github.valid,
      globs: ["**/*.md"],
    });
    expect(aliasResponse.status, aliasResponse.text).toBe(201);
    const aliasConnection = aliasResponse.json.connection as Json;
    connectionIds.alias = String(aliasConnection.id);
    expect(aliasConnection.vendor).toBe("github");

    await syncConnection(String(aliasConnection.id));
    const beforePurge = await recallSources("Alias77", "Alias77");
    expect(beforePurge).toContain("github://octocat/handbook/notes/alias.md");

    const githubList = await call("GET", "/v1/sources/github");
    expect(githubList.status).toBe(200);
    const listed = (githubList.json.connections ?? []) as Json[];
    expect(listed.some((entry) => entry.id === aliasConnection.id)).toBe(true);
    expect(listed.every((entry) => entry.vendor === "github")).toBe(true);
    expect(listed.some((entry) => entry.id === connectionIds.gitlab)).toBe(false);
    expect(listed.some((entry) => entry.id === connectionIds.gitea)).toBe(false);

    const purge = await call(
      "DELETE",
      `/v1/sources/git/${String(aliasConnection.id)}?purgeDocuments=true`,
    );
    expect(purge.status, purge.text).toBe(200);
    expect(purge.json.deleted).toBe(true);
    expect(Number(purge.json.purgedEvidenceCount)).toBeGreaterThan(0);

    expect(hitsContaining(await recall("Alias77"), "Alias77").length).toBe(0);

    const gone = await call("GET", `/v1/sources/git/${String(aliasConnection.id)}`);
    expect(gone.status).toBe(404);
    expect(existsSync(join(harness.daemon.reposDir, String(aliasConnection.id)))).toBe(false);

    const remaining = harness.daemon.engine
      .listEvidence(SCOPE)
      .filter((record) => String(record.sourceUri ?? "").startsWith("github://octocat/handbook/"));
    expect(remaining.length).toBe(0);

    // The other repositories survive the purge untouched.
    expect((await recallSources("Zephyr96", "Zephyr96")).length).toBeGreaterThan(0);
    expect((await recallSources("Nimbus55", "Nimbus55")).length).toBeGreaterThan(0);
    expect((await recallSources("Lighthouse44", "Lighthouse44")).length).toBeGreaterThan(0);
  }, 120_000);
});
