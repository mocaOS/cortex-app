/**
 * Mock self-hosted GitLab on `127.0.0.1:0`, zero internet.
 *
 * One origin serves both halves of a real GitLab:
 *
 *   - **Git Smart HTTP** for `acme/platform/handbook.git` (nested subgroup),
 *     piping `git upload-pack --stateless-rpc` against a real bare repository.
 *     Clone auth is exactly GitLab's: `Authorization: Basic base64("oauth2:<pat>")`.
 *   - **REST `/api/v4`**: `/user` (Bearer PAT) and the URL-encoded subgroup
 *     project, which is what the daemon's default-branch lookup calls.
 *
 * The auth header itself is never stored in the request log — only its scheme —
 * because the encoded PAT is one of the secret representations the C12 scanner
 * looks for.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { jsonResponse } from "../util.ts";

export interface UpstreamRequestLog {
  method: string;
  path: string;
  status: number;
  auth: "none" | "basic" | "bearer" | "token" | "other";
}

export interface GitLabMock {
  url: string;
  pat: string;
  repoPath: string;
  requests: UpstreamRequestLog[];
  close(): void;
}

export interface GitLabMockOptions {
  /** Directory that holds `serve/` (the bare repo tree) and `work/`. */
  root: string;
  pat: string;
  repoPath: string;
  files: Record<string, string>;
  branch?: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

/** Materialise a working repo, mirror it into a bare repo under `serve/`. */
export function seedServedRepo(
  root: string,
  repoPath: string,
  files: Record<string, string>,
  branch = "main",
): string {
  const bareDir = join(root, "serve", repoPath);
  const workDir = join(root, "work", repoPath.replace(/\.git$/u, "").replace(/\//gu, "__"));
  mkdirSync(workDir, { recursive: true });
  git(workDir, ["init", "-q", "-b", branch]);
  git(workDir, ["config", "user.email", "self-setup@cortex.test"]);
  git(workDir, ["config", "user.name", "Cortex Self Setup Eval"]);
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
  return bareDir;
}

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
  return Buffer.concat([
    Buffer.from((body.length + 4).toString(16).padStart(4, "0"), "utf8"),
    body,
  ]);
}

const FLUSH_PKT = Buffer.from("0000", "utf8");

function decodeBasic(auth: string | null): string | null {
  if (!auth || !auth.startsWith("Basic ")) return null;
  return Buffer.from(auth.slice("Basic ".length).trim(), "base64").toString("utf8");
}

function bearerToken(auth: string | null): string | null {
  const match = /^Bearer\s+(.+)$/iu.exec(auth ?? "");
  return match ? (match[1] ?? "").trim() : null;
}

function authScheme(auth: string | null): UpstreamRequestLog["auth"] {
  if (!auth) return "none";
  if (auth.startsWith("Basic ")) return "basic";
  if (auth.startsWith("Bearer ")) return "bearer";
  if (/^token\s/iu.test(auth)) return "token";
  return "other";
}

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

export async function startGitLabMock(options: GitLabMockOptions): Promise<GitLabMock> {
  const branch = options.branch ?? "main";
  seedServedRepo(options.root, options.repoPath, options.files, branch);
  const projectPath = options.repoPath.replace(/\.git$/u, "");
  const root = options.root;

  const projectBody = (): Record<string, unknown> => ({
    id: 101,
    path: "handbook",
    path_with_namespace: projectPath,
    visibility: "private",
    default_branch: branch,
    web_url: `${mock.url}/${projectPath}`,
    http_url_to_repo: `${mock.url}/${options.repoPath}`,
  });

  const serveGit = async (request: Request, url: URL, auth: string | null): Promise<Response> => {
    if (decodeBasic(auth) !== `oauth2:${options.pat}`) {
      return new Response("unauthorized", {
        status: 401,
        headers: { "www-authenticate": 'Basic realm="cortex-self-setup"' },
      });
    }
    const repoDir = repoDirFor(root, url.pathname);
    if (!repoDir) return new Response("repository not found", { status: 404 });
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
      const body = Buffer.concat([pktLine("# service=git-upload-pack\n"), FLUSH_PKT, result.stdout]);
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
    if (segments[0] !== "api" || segments[1] !== "v4") {
      return jsonResponse({ message: "Not Found" }, 404);
    }
    const bearer = bearerToken(auth);
    if (bearer !== options.pat) {
      return jsonResponse({ message: "401 Unauthorized" }, 401);
    }
    const tail = segments.slice(2);
    if (tail.length === 1 && tail[0] === "user") {
      return jsonResponse({ username: "handbook-bot", id: 42 });
    }
    if (tail.length === 1 && tail[0] === "projects") {
      return jsonResponse([projectBody()]);
    }
    if (tail.length >= 2 && tail[0] === "projects") {
      if (tail[1] !== projectPath) {
        return jsonResponse({ message: "404 Project Not Found" }, 404);
      }
      if (tail.length === 2) return jsonResponse(projectBody());
      if (tail.length === 3 && tail[2] === "wikis") return jsonResponse([]);
      return jsonResponse({ message: "Not Found" }, 404);
    }
    return jsonResponse({ message: "Not Found" }, 404);
  };

  const requests: UpstreamRequestLog[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const auth = request.headers.get("authorization");
      const isGit =
        url.pathname.endsWith("/info/refs") || url.pathname.endsWith("/git-upload-pack");
      let response: Response;
      try {
        response = isGit ? await serveGit(request, url, auth) : serveRest(url, auth);
      } catch (error) {
        response = new Response(String(error), { status: 500 });
      }
      requests.push({
        method: request.method,
        path: url.pathname,
        status: response.status,
        auth: authScheme(auth),
      });
      return response;
    },
  });

  const mock: GitLabMock = {
    url: `http://127.0.0.1:${server.port}`,
    pat: options.pat,
    repoPath: options.repoPath,
    requests,
    close: () => {
      server.stop(true);
    },
  };
  return mock;
}
