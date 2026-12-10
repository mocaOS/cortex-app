/**
 * Hermetic unit tests for the multi-forge provider layer.
 *
 * No socket is opened: every provider takes an injected `fetchImpl` and the
 * assertions read the exact URL, method and headers the provider would send on
 * the wire. The `Bun.serve` variant is unnecessary here because the provider
 * contract is "what goes out", which a recording fetch captures byte-for-byte.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_FORGE_TIMEOUT_MS,
  GitForgeError,
  LEAST_PRIVILEGE_VERIFY_MESSAGE,
  createGitForgeProvider,
  detectVendorFromUrl,
  explainGitError,
  parseRepoNamespace,
  scrubGitToken,
  validateForgeBaseUrl,
  type ExplainedGitError,
  type GitForgeVendor,
} from "../src/git-providers/index.ts";

// ---------------------------------------------------------------------------
// Fetch harness
// ---------------------------------------------------------------------------

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal | null;
}

function normalizeHeaders(headers: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      const [key, value] = pair;
      if (key !== undefined && value !== undefined) out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers as Record<string, string>)) out[key] = value;
  return out;
}

function mockFetch(
  handler: (call: RecordedCall) => Response | Promise<Response>,
): { impl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const impl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: RecordedCall = {
      url,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: normalizeHeaders(init?.headers),
      signal: init?.signal ?? null,
    };
    if (typeof init?.body === "string") call.body = init.body;
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { impl, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function headerOf(call: RecordedCall | undefined, name: string): string | undefined {
  if (!call) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(call.headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function b64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

async function captureGitForgeError(promise: Promise<unknown>): Promise<GitForgeError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GitForgeError) return error;
    throw error;
  }
  throw new Error("expected the provider to throw a GitForgeError");
}

const VENDORS: GitForgeVendor[] = ["github", "gitlab", "gitea"];

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

describe("GitHub provider", () => {
  const token = "ghp_secret_token_value";

  test("defaults to github.com and sends the exact REST + clone auth headers", async () => {
    const { impl, calls } = mockFetch((call) =>
      call.url.endsWith("/user") ? json({ login: "octocat" }) : json({}, 404),
    );
    const provider = createGitForgeProvider("github", { token, fetchImpl: impl });

    expect(provider.vendor).toBe("github");
    expect(provider.baseUrl).toBe("https://github.com");
    expect(provider.apiRoot).toBe("https://api.github.com");

    const result = await provider.verify();
    expect(result).toEqual({ valid: true, login: "octocat" });

    const call = calls[0];
    expect(call?.url).toBe("https://api.github.com/user");
    expect(call?.method).toBe("GET");
    expect(headerOf(call, "Authorization")).toBe(`Bearer ${token}`);
    expect(headerOf(call, "Accept")).toBe("application/vnd.github+json");
    expect(headerOf(call, "X-GitHub-Api-Version")).toBe("2022-11-28");
    expect(provider.cloneAuthHeader()).toBe(`Authorization: Basic ${b64(`x-access-token:${token}`)}`);
  });

  test("custom GitHub Enterprise baseUrl moves the REST root to /api/v3", async () => {
    for (const [baseUrl, apiRoot] of [
      ["https://ghe.example.com", "https://ghe.example.com/api/v3"],
      ["http://ghe.lan:8080", "http://ghe.lan:8080/api/v3"],
    ] as const) {
      const { impl, calls } = mockFetch(() => json({ login: "ghe-user" }));
      const provider = createGitForgeProvider("github", { baseUrl, token, fetchImpl: impl });
      expect(provider.baseUrl).toBe(baseUrl);
      expect(provider.apiRoot).toBe(apiRoot);
      await provider.verify();
      expect(calls[0]?.url).toBe(`${apiRoot}/user`);
    }
  });

  test("least-privilege 403 is accepted as a valid token", async () => {
    const { impl } = mockFetch(() => json({ message: "Resource not accessible by personal access token" }, 403));
    const provider = createGitForgeProvider("github", { token, fetchImpl: impl });
    expect(await provider.verify()).toEqual({
      valid: true,
      login: null,
      message: LEAST_PRIVILEGE_VERIFY_MESSAGE,
    });
  });

  test("401 throws a scrubbed GitForgeError with a 401 status and explanation", async () => {
    const { impl } = mockFetch(() => json({ message: "Bad credentials" }, 401));
    const provider = createGitForgeProvider("github", { token, fetchImpl: impl });

    const error = await captureGitForgeError(provider.verify());
    expect(error).toBeInstanceOf(GitForgeError);
    expect(error.statusCode).toBe(401);
    expect(error.message).not.toContain(token);
    expect(error.message).toContain("HTTP 401");
    expect(error.explained.title.length).toBeGreaterThan(0);
    expect(error.explained.fix.length).toBeGreaterThan(0);
    expect(error.explained.raw).not.toContain(token);
  });

  test("listRepos uses the accessible-repos endpoint and maps every field", async () => {
    const { impl, calls } = mockFetch(() =>
      json([
        {
          full_name: "acme/rocket",
          name: "rocket",
          owner: { login: "acme" },
          default_branch: "main",
          private: true,
          html_url: "https://github.com/acme/rocket",
          clone_url: "https://github.com/acme/rocket.git",
        },
        {
          full_name: "acme/empty",
          name: "empty",
          owner: { login: "acme" },
          default_branch: null,
          private: false,
          html_url: null,
          clone_url: null,
        },
      ]),
    );
    const provider = createGitForgeProvider("github", { token, fetchImpl: impl });

    const repos = await provider.listRepos(2);
    expect(calls[0]?.url).toBe(
      "https://api.github.com/user/repos?per_page=100&page=2&sort=updated&affiliation=owner,collaborator,organization_member",
    );
    expect(repos[0]).toEqual({
      owner: "acme",
      name: "rocket",
      fullName: "acme/rocket",
      defaultBranch: "main",
      isPrivate: true,
      webUrl: "https://github.com/acme/rocket",
      cloneUrl: "https://github.com/acme/rocket.git",
    });
    expect(repos[1]?.cloneUrl).toBe("https://github.com/acme/empty.git");
    expect(repos[1]?.defaultBranch).toBeNull();
  });

  test("defaultBranch encodes owner and name and reads default_branch", async () => {
    const { impl, calls } = mockFetch(() => json({ default_branch: "trunk" }));
    const provider = createGitForgeProvider("github", { token, fetchImpl: impl });

    expect(await provider.defaultBranch("acme inc", "rocket ship")).toBe("trunk");
    expect(calls[0]?.url).toBe("https://api.github.com/repos/acme%20inc/rocket%20ship");
  });

  test("wikis are a separate clone, never REST; wikiCloneUrl preserves http(s)", async () => {
    const { impl, calls } = mockFetch(() => json([]));
    const provider = createGitForgeProvider("github", { token, fetchImpl: impl });

    expect(await provider.listWikiPages("acme", "rocket")).toBeNull();
    expect(calls).toHaveLength(0);

    expect(provider.wikiCloneUrl("https://github.com/acme/rocket.git")).toBe(
      "https://github.com/acme/rocket.wiki.git",
    );
    expect(provider.wikiCloneUrl("http://ghe.lan:8080/acme/rocket")).toBe(
      "http://ghe.lan:8080/acme/rocket.wiki.git",
    );
    expect(provider.wikiCloneUrl("https://github.com/acme/rocket/")).toBe(
      "https://github.com/acme/rocket.wiki.git",
    );
    expect(provider.wikiCloneUrl("https://github.com/acme/rocket.wiki.git")).toBe(
      "https://github.com/acme/rocket.wiki.git",
    );
    expect(provider.wikiCloneUrl("git@github.com:acme/rocket.git")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// GitLab
// ---------------------------------------------------------------------------

describe("GitLab provider", () => {
  const token = "glpat_secret_token_value";

  test("defaults to gitlab.com, uses Bearer REST auth and oauth2 clone auth", async () => {
    const { impl, calls } = mockFetch(() => json({ username: "gl-user" }));
    const provider = createGitForgeProvider("gitlab", { token, fetchImpl: impl });

    expect(provider.vendor).toBe("gitlab");
    expect(provider.baseUrl).toBe("https://gitlab.com");
    expect(provider.apiRoot).toBe("https://gitlab.com/api/v4");

    expect(await provider.verify()).toEqual({ valid: true, login: "gl-user" });
    expect(calls[0]?.url).toBe("https://gitlab.com/api/v4/user");
    expect(headerOf(calls[0], "Authorization")).toBe(`Bearer ${token}`);
    expect(provider.cloneAuthHeader()).toBe(`Authorization: Basic ${b64(`oauth2:${token}`)}`);
  });

  test("a plain http:// self-hosted LAN instance is honored for API and clone URLs", async () => {
    const { impl, calls } = mockFetch(() =>
      json([
        {
          path_with_namespace: "acme/platform/core",
          path: "core",
          name: "Core",
          default_branch: "main",
          visibility: "private",
          web_url: "http://gitlab.lan:8929/acme/platform/core",
          http_url_to_repo: "http://gitlab.lan:8929/acme/platform/core.git",
        },
        {
          path_with_namespace: "acme/public/tool",
          path: "tool",
          name: "Tool",
          default_branch: null,
          visibility: "public",
          web_url: null,
        },
      ]),
    );
    const provider = createGitForgeProvider("gitlab", {
      baseUrl: "http://gitlab.lan:8929",
      token,
      fetchImpl: impl,
    });

    expect(provider.baseUrl).toBe("http://gitlab.lan:8929");
    expect(provider.apiRoot).toBe("http://gitlab.lan:8929/api/v4");

    const repos = await provider.listRepos();
    expect(calls[0]?.url).toBe(
      "http://gitlab.lan:8929/api/v4/projects?membership=true&per_page=100&page=1&order_by=last_activity_at",
    );
    expect(repos[0]).toEqual({
      owner: "acme/platform",
      name: "core",
      fullName: "acme/platform/core",
      defaultBranch: "main",
      isPrivate: true,
      webUrl: "http://gitlab.lan:8929/acme/platform/core",
      cloneUrl: "http://gitlab.lan:8929/acme/platform/core.git",
    });
    expect(repos[1]?.cloneUrl).toBe("http://gitlab.lan:8929/acme/public/tool.git");
    expect(repos[1]?.isPrivate).toBe(false);
  });

  test("least-privilege 403 is accepted as a valid token", async () => {
    const { impl } = mockFetch(() => json({ message: "insufficient_granular_scope: [User: Read]" }, 403));
    const provider = createGitForgeProvider("gitlab", { token, fetchImpl: impl });
    expect(await provider.verify()).toEqual({
      valid: true,
      login: null,
      message: LEAST_PRIVILEGE_VERIFY_MESSAGE,
    });
  });

  test("401 throws a scrubbed GitForgeError", async () => {
    const { impl } = mockFetch(() => json({ error: "invalid_token" }, 401));
    const provider = createGitForgeProvider("gitlab", { token, fetchImpl: impl });

    const error = await captureGitForgeError(provider.verify());
    expect(error.statusCode).toBe(401);
    expect(error.message).not.toContain(token);
    expect(error.explained.title.length).toBeGreaterThan(0);
  });

  test("nested subgroup namespaces are URL-encoded in REST paths", async () => {
    const { impl, calls } = mockFetch((call) =>
      call.url.includes("/wikis") ? json([{ slug: "home", title: "Home", content: "# Hi" }]) : json({ default_branch: "main" }),
    );
    const provider = createGitForgeProvider("gitlab", { token, fetchImpl: impl });

    expect(await provider.defaultBranch("acme/platform", "core")).toBe("main");
    expect(calls[0]?.url).toBe("https://gitlab.com/api/v4/projects/acme%2Fplatform%2Fcore");

    const pages = await provider.listWikiPages("acme/platform", "core");
    expect(calls[1]?.url).toBe(
      "https://gitlab.com/api/v4/projects/acme%2Fplatform%2Fcore/wikis?with_content=true",
    );
    expect(pages).toEqual([{ slug: "home", title: "Home", content: "# Hi" }]);
    expect(provider.wikiCloneUrl("https://gitlab.com/acme/platform/core.git")).toBeNull();
  });

  test("a project without a wiki feature (404) yields null, not a failure", async () => {
    const { impl } = mockFetch(() => json({ message: "404 Wiki Not Found" }, 404));
    const provider = createGitForgeProvider("gitlab", { token, fetchImpl: impl });
    expect(await provider.listWikiPages("acme", "core")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Gitea
// ---------------------------------------------------------------------------

describe("Gitea provider", () => {
  const token = "gitea_secret_token_value";

  test("defaults to gitea.com and uses token auth for REST and clone", async () => {
    const { impl, calls } = mockFetch(() => json({ login: "tea-user" }));
    const provider = createGitForgeProvider("gitea", { token, fetchImpl: impl });

    expect(provider.vendor).toBe("gitea");
    expect(provider.baseUrl).toBe("https://gitea.com");
    expect(provider.apiRoot).toBe("https://gitea.com/api/v1");

    expect(await provider.verify()).toEqual({ valid: true, login: "tea-user" });
    expect(calls[0]?.url).toBe("https://gitea.com/api/v1/user");
    expect(headerOf(calls[0], "Authorization")).toBe(`token ${token}`);
    expect(headerOf(calls[0], "Accept")).toBe("application/json");
    expect(provider.cloneAuthHeader()).toBe(`Authorization: token ${token}`);
  });

  test("a plain http:// LAN forge keeps its scheme in API and clone URLs", async () => {
    const { impl, calls } = mockFetch(() =>
      json([
        {
          full_name: "acme/rocket",
          name: "rocket",
          owner: { login: "acme" },
          default_branch: "main",
          private: true,
          html_url: "http://gitea.lan:3000/acme/rocket",
          clone_url: "http://gitea.lan:3000/acme/rocket.git",
        },
        {
          full_name: "acme/empty",
          name: "empty",
          owner: { login: "acme" },
        },
      ]),
    );
    const provider = createGitForgeProvider("gitea", {
      baseUrl: "http://gitea.lan:3000",
      token,
      fetchImpl: impl,
    });

    expect(provider.apiRoot).toBe("http://gitea.lan:3000/api/v1");
    const repos = await provider.listRepos(3);
    expect(calls[0]?.url).toBe("http://gitea.lan:3000/api/v1/user/repos?limit=50&page=3");
    expect(repos[0]?.cloneUrl).toBe("http://gitea.lan:3000/acme/rocket.git");
    expect(repos[0]?.isPrivate).toBe(true);
    expect(repos[1]?.cloneUrl).toBe("http://gitea.lan:3000/acme/empty.git");
  });

  test("least-privilege 403 is accepted as a valid token", async () => {
    const { impl } = mockFetch(() => json({ message: "token does not have required scope" }, 403));
    const provider = createGitForgeProvider("gitea", { token, fetchImpl: impl });
    expect(await provider.verify()).toEqual({
      valid: true,
      login: null,
      message: LEAST_PRIVILEGE_VERIFY_MESSAGE,
    });
  });

  test("401 throws a scrubbed GitForgeError", async () => {
    const { impl } = mockFetch(() => json({ message: "unauthorized" }, 401));
    const provider = createGitForgeProvider("gitea", { token, fetchImpl: impl });

    const error = await captureGitForgeError(provider.verify());
    expect(error.statusCode).toBe(401);
    expect(error.message).not.toContain(token);
    expect(error.explained.fix.length).toBeGreaterThan(0);
  });

  test("wiki pages paginate, decode content_base64 as UTF-8 and encode titles", async () => {
    const specialTitle = "My Page?";
    const firstBatch = Array.from({ length: 50 }, (_, index) => ({ title: `Doc ${index + 1}` }));
    const { impl, calls } = mockFetch((call) => {
      if (call.url.includes("/wiki/pages?page=1")) return json(firstBatch);
      if (call.url.includes("/wiki/pages?page=2")) return json([{ title: specialTitle }]);
      const pageMatch = call.url.match(/\/wiki\/page\/(.+)$/);
      if (pageMatch?.[1]) {
        const title = decodeURIComponent(pageMatch[1]);
        const content = title === specialTitle ? "Grüße 👋" : `content for ${title}`;
        return json({
          title,
          sub_url: title === specialTitle ? `Sub/${title}` : `docs/${title}`,
          content_base64: Buffer.from(content, "utf8").toString("base64"),
        });
      }
      return json({ message: "not found" }, 404);
    });
    const provider = createGitForgeProvider("gitea", { token, fetchImpl: impl });

    const pages = await provider.listWikiPages("acme", "rocket");
    expect(pages).not.toBeNull();
    expect(pages).toHaveLength(51);

    const listCalls = calls.filter((call) => call.url.includes("/wiki/pages")).map((call) => call.url);
    expect(listCalls).toEqual([
      "https://gitea.com/api/v1/repos/acme/rocket/wiki/pages?page=1&limit=50",
      "https://gitea.com/api/v1/repos/acme/rocket/wiki/pages?page=2&limit=50",
    ]);

    const special = pages?.at(-1);
    expect(special?.title).toBe(specialTitle);
    expect(special?.slug).toBe(`Sub/${specialTitle}`);
    expect(special?.content).toBe("Grüße 👋");
    expect(calls.some((call) => call.url.endsWith("/wiki/page/My%20Page%3F"))).toBe(true);
    expect(pages?.[0]?.content).toBe("content for Doc 1");
    expect(pages?.[0]?.slug).toBe("docs/Doc 1");
    expect(provider.wikiCloneUrl("http://gitea.lan:3000/acme/rocket.git")).toBeNull();
  });

  test("defaultBranch encodes owner and name", async () => {
    const { impl, calls } = mockFetch(() => json({ default_branch: "main" }));
    const provider = createGitForgeProvider("gitea", { token, fetchImpl: impl });

    expect(await provider.defaultBranch("acme inc", "rocket ship")).toBe("main");
    expect(calls[0]?.url).toBe("https://gitea.com/api/v1/repos/acme%20inc/rocket%20ship");
  });

  test("a repository with wikis disabled (404) yields null, not a misleading error", async () => {
    const { impl } = mockFetch(() => json({ message: "wiki not found" }, 404));
    const provider = createGitForgeProvider("gitea", { token, fetchImpl: impl });

    expect(await provider.listWikiPages("acme", "rocket")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Cross-vendor invariants
// ---------------------------------------------------------------------------

describe("cross-vendor invariants", () => {
  test("verify() is tolerant of least-privilege 403 for every vendor", async () => {
    for (const vendor of VENDORS) {
      const { impl } = mockFetch(() => json({ message: "insufficient scope" }, 403));
      const provider = createGitForgeProvider(vendor, { token: `${vendor}_token_value`, fetchImpl: impl });
      expect(await provider.verify()).toEqual({
        valid: true,
        login: null,
        message: LEAST_PRIVILEGE_VERIFY_MESSAGE,
      });
    }
  });

  test("verify() rejects 401 for every vendor without leaking the token", async () => {
    for (const vendor of VENDORS) {
      const token = `${vendor}_super_secret_token`;
      const { impl } = mockFetch(() => json({ message: "Bad credentials" }, 401));
      const provider = createGitForgeProvider(vendor, { token, fetchImpl: impl });

      const error = await captureGitForgeError(provider.verify());
      expect(error).toBeInstanceOf(GitForgeError);
      expect(error.vendor).toBe(vendor);
      expect(error.statusCode).toBe(401);
      expect(error.message).not.toContain(token);
      expect(error.explained.title.length).toBeGreaterThan(0);
    }
  });

  test("no auth header is sent when no token is configured", async () => {
    for (const vendor of VENDORS) {
      const { impl, calls } = mockFetch(() => json({}, 200));
      const provider = createGitForgeProvider(vendor, { fetchImpl: impl });
      await provider.listRepos();
      expect(headerOf(calls[0], "Authorization")).toBeUndefined();
      expect(provider.cloneAuthHeader()).toBeUndefined();
    }
  });

  test("network failures become explained GitForgeErrors", async () => {
    const { impl } = mockFetch(() => {
      throw new TypeError("fetch failed");
    });
    const provider = createGitForgeProvider("gitlab", { token: "glpat_secret", fetchImpl: impl });

    let error: GitForgeError | null = null;
    try {
      await provider.defaultBranch("acme", "core");
    } catch (caught) {
      error = caught as GitForgeError;
    }
    expect(error).toBeInstanceOf(GitForgeError);
    expect(error?.statusCode).toBeUndefined();
    expect(error?.explained.title).toBe("Forge server is unreachable");
    expect(error?.message).not.toContain("glpat_secret");
  });

  test("an in-flight external abort terminates the REST call immediately", async () => {
    const controller = new AbortController();
    const { impl, calls } = mockFetch(
      () =>
        new Promise<Response>((_resolve, reject) => {
          const signal = calls.at(-1)?.signal;
          if (!signal) {
            reject(new Error("no signal forwarded to fetch"));
            return;
          }
          if (signal.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        }),
    );
    const provider = createGitForgeProvider("github", { token: "ghp_abort_token", fetchImpl: impl });

    const pending = captureGitForgeError(provider.verify(controller.signal));
    controller.abort();
    const error = await pending;

    expect(error).toBeInstanceOf(GitForgeError);
    expect(error.explained.title).toBe("Git sync was aborted");
    expect(error.message.toLowerCase()).toContain("aborted");
    expect(calls[0]?.signal?.aborted).toBe(true);
  });

  test("options.signal cancels every call by default before a socket opens", async () => {
    const controller = new AbortController();
    controller.abort();
    const { impl, calls } = mockFetch(() => json({ default_branch: "main" }));
    const provider = createGitForgeProvider("gitlab", {
      token: "glpat_abort_token",
      signal: controller.signal,
      fetchImpl: impl,
    });

    const error = await captureGitForgeError(provider.defaultBranch("acme", "core"));
    expect(error.explained.title).toBe("Git sync was aborted");
    expect(calls).toHaveLength(0);
  });

  test("Gitea wiki pagination stops between pages when aborted", async () => {
    const controller = new AbortController();
    const firstBatch = Array.from({ length: 50 }, (_, index) => ({ title: `Doc ${index + 1}` }));
    const { impl, calls } = mockFetch((call) => {
      if (call.url.includes("/wiki/pages")) {
        if (call.url.includes("page=1")) {
          controller.abort();
          return json(firstBatch);
        }
        return json([{ title: "Second Page" }]);
      }
      return json({ title: "Doc", content_base64: Buffer.from("x", "utf8").toString("base64") });
    });
    const provider = createGitForgeProvider("gitea", { token: "gitea_abort_token", fetchImpl: impl });

    const error = await captureGitForgeError(provider.listWikiPages("acme", "rocket", controller.signal));
    expect(error.explained.title).toBe("Git sync was aborted");
    expect(calls.filter((call) => call.url.includes("/wiki/pages"))).toHaveLength(1);
  });

  test("provider.scrub removes the configured token in every representation", () => {
    const token = "sekret-token-value";
    const provider = createGitForgeProvider("github", { token });
    const raw = [
      token,
      b64(`x-access-token:${token}`),
      b64(`oauth2:${token}`),
      `Authorization: Bearer ${token}`,
      `Authorization: token ${token}`,
      `https://user:${token}@git.example.org/acme/repo.git`,
    ].join("\n");
    const scrubbed = provider.scrub(raw);
    expect(scrubbed).not.toContain(token);
    expect(scrubbed).not.toContain(b64(`x-access-token:${token}`));
    expect(scrubbed).not.toContain(b64(`oauth2:${token}`));
    expect(scrubbed).toContain("https://git.example.org/acme/repo.git");
  });

  test("default timeout is a fixed operational bound, not an env variable", () => {
    expect(DEFAULT_FORGE_TIMEOUT_MS).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// explainGitError
// ---------------------------------------------------------------------------

describe("explainGitError", () => {
  const cases: Array<{
    name: string;
    raw: string;
    vendor?: GitForgeVendor;
    title: RegExp;
    fixes: string[];
  }> = [
    {
      name: "GitLab fine-grained scope limited to User: Read needs nothing",
      raw: "insufficient_granular_scope: [User: Read]",
      vendor: "gitlab",
      title: /User: Read/i,
      fixes: ["never requires User: Read", "fine-grained"],
    },
    {
      name: "GitLab fine-grained scope without User: Read names the read scopes",
      raw: "insufficient_granular_scope: missing [Project: Read]",
      vendor: "gitlab",
      title: /Fine-grained token/i,
      fixes: ["Code: Download", "Project: Read", "Repository: Read", "Wiki: Read"],
    },
    {
      name: "GitLab classic insufficient_scope names read_api + read_repository",
      raw: "insufficient_scope: scopes: read_user",
      vendor: "gitlab",
      title: /token is missing a scope/i,
      fixes: ["read_api", "read_repository", "read_user"],
    },
    {
      name: "Gitea required scope names Repository: Read",
      raw: "token does not have required scope",
      vendor: "gitea",
      title: /Gitea token/i,
      fixes: ["Repository: Read"],
    },
    {
      name: "GitHub Resource not accessible names fine-grained and classic scopes",
      raw: "Resource not accessible by personal access token",
      vendor: "github",
      title: /GitHub token lacks repository access/i,
      fixes: ["Contents: Read-only", "Metadata: Read-only", "classic token", "repo scope"],
    },
    {
      name: "401 / bad credentials names rejection/expiry",
      raw: "HTTP 401 Bad credentials",
      vendor: "github",
      title: /rejected or has expired/i,
      fixes: ["Create a new token", "expiry"],
    },
    {
      name: "404 on /projects/ explains hidden projects and full subgroup paths",
      raw: "GitLab GET /projects/acme%2Fcore failed: HTTP 404 Not Found",
      vendor: "gitlab",
      title: /project not found/i,
      fixes: ["subgroup", "404 instead of 403", "group/subgroup/project"],
    },
    {
      name: "404 on /repos/ explains hidden repositories",
      raw: "GitHub GET /repos/acme/core failed: HTTP 404 Not Found",
      vendor: "github",
      title: /not found/i,
      fixes: ["404 instead of 403"],
    },
    {
      name: "git clone auth failure names the GitLab read_repository scope",
      raw: "git clone failed: Authentication failed for 'https://gitlab.com/acme/core.git'",
      vendor: "gitlab",
      title: /clone credential/i,
      fixes: ["read_repository", "oauth2:<token>"],
    },
    {
      name: "git clone auth failure names the Gitea repository scope and token header",
      raw: "git fetch failed: could not read Username for 'http://gitea.lan'",
      vendor: "gitea",
      title: /clone credential/i,
      fixes: ["Repository: Read", "Authorization: token <pat>"],
    },
    {
      name: "raw git stderr authentication failure needs no git-command prefix",
      raw: "remote: HTTP Basic: Access denied\nfatal: Authentication failed for 'https://gitlab.example.org/acme/core.git'",
      vendor: "gitlab",
      title: /clone credential/i,
      fixes: ["read_repository", "oauth2:<token>"],
    },
    {
      name: "raw could-not-read-username stderr is translated",
      raw: "fatal: could not read Username for 'https://gitea.lan': terminal prompts disabled",
      vendor: "gitea",
      title: /clone credential/i,
      fixes: ["Repository: Read", "Authorization: token <pat>"],
    },
    {
      name: "raw GitHub authentication stderr is translated",
      raw: "fatal: could not read Password for 'https://github.com': terminal prompts disabled",
      vendor: "github",
      title: /clone credential/i,
      fixes: ["Contents: Read", "x-access-token:<pat>"],
    },
    {
      name: "git clone auth failure names the GitHub contents scope",
      raw: "git ls-remote failed: repository not found",
      vendor: "github",
      title: /clone credential/i,
      fixes: ["Contents: Read", "x-access-token:<pat>"],
    },
    {
      name: "network failure explains reachability, http and TLS",
      raw: "request failed: ECONNREFUSED 127.0.0.1:3000",
      vendor: "gitea",
      title: /unreachable/i,
      fixes: ["baseUrl", "http://", "TLS"],
    },
    {
      name: "HTTP 502 is a server problem",
      raw: "GitLab GET /api/v4/user failed: HTTP 502 Bad Gateway",
      vendor: "gitlab",
      title: /unreachable/i,
      fixes: ["reachable"],
    },
    {
      name: "fallback keeps the raw text and never throws",
      raw: "something entirely unexpected happened",
      title: /request failed/i,
      fixes: ["instance URL"],
    },
  ];

  for (const entry of cases) {
    test(entry.name, () => {
      const explained: ExplainedGitError = explainGitError(entry.raw, entry.vendor);
      expect(explained.raw).toBe(entry.raw);
      expect(explained.title).toMatch(entry.title);
      expect(explained.title.length).toBeGreaterThan(0);
      for (const needle of entry.fixes) {
        expect(explained.fix.toLowerCase()).toContain(needle.toLowerCase());
      }
    });
  }

  test("infers the vendor from the raw text when none is passed", () => {
    expect(explainGitError("git clone failed: Authentication failed for gitlab.com").fix).toContain("read_repository");
    expect(explainGitError("git clone failed: Authentication failed for gitea.com").fix).toContain("Repository: Read");
    expect(explainGitError("git clone failed: Authentication failed for github.com").fix).toContain("Contents: Read");
  });
});

// ---------------------------------------------------------------------------
// scrubGitToken
// ---------------------------------------------------------------------------

describe("scrubGitToken", () => {
  test("scrubs raw, base64, header and URL representations", () => {
    const token = "glpat-abc123secret";
    const forms = [
      token,
      b64(`x-access-token:${token}`),
      b64(`oauth2:${token}`),
      b64(`${token}:`),
      b64(`:${token}`),
      `Authorization: Basic ${b64(`oauth2:${token}`)}`,
      `Authorization: Bearer ${token}`,
      `Authorization: token ${token}`,
      `Bearer ${token}`,
      `https://user:${token}@git.example.org/acme/repo.git`,
      `?access_token=${token}`,
    ];
    const scrubbed = scrubGitToken(forms.join("\n"), token);

    expect(scrubbed).not.toContain(token);
    for (const form of forms.slice(1, 10)) {
      if (form.startsWith("http")) continue;
      expect(scrubbed).not.toContain(form.replace("Authorization: ", ""));
    }
    expect(scrubbed).toContain("Authorization: Basic ***");
    expect(scrubbed).toContain("https://git.example.org/acme/repo.git");
  });

  test("still scrubs headers and URL userinfo when no token is supplied", () => {
    const scrubbed = scrubGitToken(
      "Authorization: Basic dXNlcjpwYXNz\nAuthorization: Bearer abcdefghijklmnop\nhttps://u:p@host/x.git",
    );
    expect(scrubbed).toContain("Authorization: Basic ***");
    expect(scrubbed).toContain("Authorization: Bearer ***");
    expect(scrubbed).toContain("https://host/x.git");
    expect(scrubbed).not.toContain("dXNlcjpwYXNz");
    expect(scrubbed).not.toContain("abcdefghijklmnop");
  });

  test("leaves ordinary prose intact", () => {
    const message = "Token accepted (profile read not granted); repository access verified on connect.";
    expect(scrubGitToken(message, "unrelated-token")).toBe(message);
  });
});

// ---------------------------------------------------------------------------
// validateForgeBaseUrl
// ---------------------------------------------------------------------------

describe("validateForgeBaseUrl", () => {
  test("accepts https and plain http self-hosted origins", () => {
    expect(validateForgeBaseUrl("https://gitlab.example.org").toString()).toBe("https://gitlab.example.org/");
    expect(validateForgeBaseUrl("http://gitlab.lan:8929").toString()).toBe("http://gitlab.lan:8929/");
    expect(validateForgeBaseUrl("http://192.168.1.10:3009").toString()).toBe("http://192.168.1.10:3009/");
    expect(validateForgeBaseUrl("https://host/gitlab").pathname).toBe("/gitlab");
  });

  test("rejects non-http schemes, empty hosts and shell metacharacters", () => {
    for (const invalid of [
      "file:///etc/passwd",
      "ssh://git@host/acme/repo",
      "ftp://host/repo",
      "https://",
      "https://git.example.org; rm -rf /",
      "https://git.example.org/$(whoami)",
      "https://git.example.org/`id`",
      "  https://git.example.org",
    ]) {
      expect(() => validateForgeBaseUrl(invalid)).toThrow();
    }
  });

  test("SSRF guard rejects loopback/RFC1918/link-local only when allowPrivate is false", () => {
    for (const privateUrl of [
      "http://127.0.0.1:3000",
      "http://10.0.0.5",
      "http://172.16.4.2",
      "http://192.168.0.2",
      "http://169.254.1.2",
      "http://localhost:3000",
      "http://[::1]:3000",
      "http://[::]",
      "http://[0:0:0:0:0:0:0:0]",
      "http://[::ffff:169.254.169.254]",
      "http://[::ffff:10.0.0.5]",
      "http://[::ffff:7f00:1]",
      "http://[::ffff:a9fe:a9fe]",
      "http://[::ffff:a00:5]",
      "http://[::127.0.0.1]",
      "http://[::7f00:1]",
      "http://[fec0::1]",
      "http://[feff::]",
      "http://[fe80::1]",
      "http://[fc00::1]",
      "http://[fd12:3456::1]",
    ]) {
      expect(validateForgeBaseUrl(privateUrl)).toBeInstanceOf(URL);
      expect(() => validateForgeBaseUrl(privateUrl, false)).toThrow();
    }
    expect(validateForgeBaseUrl("https://git.example.org", false)).toBeInstanceOf(URL);
    expect(validateForgeBaseUrl("https://[2001:db8::1]", false)).toBeInstanceOf(URL);
    expect(validateForgeBaseUrl("https://[2606:4700:4700::1111]", false)).toBeInstanceOf(URL);
  });

  test("a rejected base URL fails provider construction", () => {
    expect(() => createGitForgeProvider("gitlab", { baseUrl: "http://127.0.0.1:8929", allowPrivate: false })).toThrow();
    expect(() => createGitForgeProvider("gitea", { baseUrl: "ssh://git@gitea.lan" })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// parseRepoNamespace
// ---------------------------------------------------------------------------

describe("parseRepoNamespace", () => {
  test("preserves arbitrary GitLab subgroup depth", () => {
    expect(parseRepoNamespace("https://gitlab.example.org/acme/platform/core.git")).toEqual({
      owner: "acme/platform",
      name: "core",
      fullPath: "acme/platform/core",
    });
  });

  test("decodes percent-encoded slashes before splitting segments", () => {
    expect(parseRepoNamespace("https://gitlab.com/acme%2Fplatform%2Fcore")).toEqual({
      owner: "acme/platform",
      name: "core",
      fullPath: "acme/platform/core",
    });
    expect(parseRepoNamespace("https://gitlab.com/acme%2fplatform%2fcore.git")).toEqual({
      owner: "acme/platform",
      name: "core",
      fullPath: "acme/platform/core",
    });
  });

  test("strips a baseUrl mounted under a subpath", () => {
    expect(parseRepoNamespace("https://host/gitlab/acme/repo.git", "https://host/gitlab")).toEqual({
      owner: "acme",
      name: "repo",
      fullPath: "acme/repo",
    });
  });

  test("handles simple https, scp-like and non-git URLs", () => {
    expect(parseRepoNamespace("https://github.com/octo/hello.git")).toEqual({
      owner: "octo",
      name: "hello",
      fullPath: "octo/hello",
    });
    expect(parseRepoNamespace("git@github.com:octo/hello.git")).toEqual({
      owner: "octo",
      name: "hello",
      fullPath: "octo/hello",
    });
    expect(parseRepoNamespace("https://gitlab.com/acme/platform/core")).toEqual({
      owner: "acme/platform",
      name: "core",
      fullPath: "acme/platform/core",
    });
    expect(parseRepoNamespace("https://github.com/octo/hello/")).toEqual({
      owner: "octo",
      name: "hello",
      fullPath: "octo/hello",
    });
    expect(parseRepoNamespace("")).toEqual({ owner: "", name: "", fullPath: "" });
  });
});

// ---------------------------------------------------------------------------
// detectVendorFromUrl / createGitForgeProvider
// ---------------------------------------------------------------------------

describe("vendor detection and factory", () => {
  test("detects GitLab, Gitea/Forgejo, the Gitea ports and the GitHub fallback", () => {
    expect(detectVendorFromUrl("https://gitlab.com/acme/core")).toBe("gitlab");
    expect(detectVendorFromUrl("https://gitlab.example.org/acme/core")).toBe("gitlab");
    expect(detectVendorFromUrl("https://gitea.com/acme/core")).toBe("gitea");
    expect(detectVendorFromUrl("https://forgejo.example.org/acme/core")).toBe("gitea");
    expect(detectVendorFromUrl("https://code.example.org:3000/acme/core")).toBe("gitea");
    expect(detectVendorFromUrl("https://code.example.org:3009/acme/core")).toBe("gitea");
    expect(detectVendorFromUrl("https://github.com/acme/core")).toBe("github");
    expect(detectVendorFromUrl("https://example.org/acme/core")).toBe("github");
    expect(detectVendorFromUrl("https://example.org/acme/core", "https://gitlab.example.org")).toBe("gitlab");
  });

  test("createGitForgeProvider returns the matching provider per vendor", () => {
    for (const vendor of VENDORS) {
      const provider = createGitForgeProvider(vendor);
      expect(provider.vendor).toBe(vendor);
      expect(provider.baseUrl.startsWith("https://")).toBe(true);
      expect(provider.apiRoot).not.toBe(provider.baseUrl);
    }
  });
});
