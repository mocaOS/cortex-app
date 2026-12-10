/**
 * GitHub (github.com and GitHub Enterprise Server) provider.
 *
 * REST: `https://api.github.com` on dotcom, `${baseUrl}/api/v3` on GHE.
 * Clone auth: `x-access-token:<pat>` as HTTP basic, the scheme GitHub documents
 * for installation/access tokens over HTTPS.
 * Wikis: a separate `<repo>.wiki.git` repository, so `listWikiPages()` is null
 * and `wikiCloneUrl()` rewrites the clone URL.
 */

import {
  BaseGitForgeProvider,
  asRecord,
  asRepoArray,
  asString,
  buildGitRepoRef,
  type GitForgeProviderOptions,
  type GitRepoRef,
  type VerifyResult,
  type WikiPage,
  validateForgeBaseUrl,
} from "./base.ts";

const DEFAULT_GITHUB_BASE_URL = "https://github.com";
const GITHUB_API_ROOT = "https://api.github.com";

function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

export class GitHubGitForgeProvider extends BaseGitForgeProvider {
  constructor(options: GitForgeProviderOptions = {}) {
    const requested = options.baseUrl?.trim() || DEFAULT_GITHUB_BASE_URL;
    const parsed = validateForgeBaseUrl(requested, options.allowPrivate);
    const baseUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
    const isDotCom = parsed.host.toLowerCase() === "github.com" && parsed.pathname.replace(/\/+$/, "") === "";
    const apiRoot = isDotCom ? GITHUB_API_ROOT : `${baseUrl}/api/v3`;
    super("github", baseUrl, apiRoot, { ...options, baseUrl });
  }

  protected restHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  cloneAuthHeader(): string | undefined {
    if (!this.token) return undefined;
    return `Authorization: Basic ${base64(`x-access-token:${this.token}`)}`;
  }

  verify(signal?: AbortSignal): Promise<VerifyResult> {
    return this.verifyIdentity("/user", "login", signal);
  }

  async listRepos(page = 1, signal?: AbortSignal): Promise<GitRepoRef[]> {
    const path = `/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`;
    const json = await this.requestJsonOrThrow(path, {}, signal);
    return asRepoArray(json).map((record) => {
      const fullName = asString(record.full_name);
      const name = asString(record.name) ?? (fullName?.split("/").pop() ?? "");
      const ownerRecord = asRecord(record.owner);
      const owner =
        asString(ownerRecord?.login) ?? (fullName ? fullName.split("/").slice(0, -1).join("/") : "");
      return buildGitRepoRef({
        owner,
        name,
        fullName: fullName ?? (owner && name ? `${owner}/${name}` : name),
        defaultBranch: asString(record.default_branch),
        isPrivate: record.private === true,
        webUrl: asString(record.html_url),
        cloneUrl: asString(record.clone_url) ?? `${this.baseUrl}/${fullName ?? `${owner}/${name}`}.git`,
      });
    });
  }

  async defaultBranch(owner: string, name: string, signal?: AbortSignal): Promise<string | null> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const json = await this.requestJsonOrThrow(path, {}, signal);
    const record = asRecord(json);
    return asString(record?.default_branch);
  }

  listWikiPages(_owner: string, _name: string, _signal?: AbortSignal): Promise<WikiPage[] | null> {
    // GitHub wikis are a separate `<repo>.wiki.git` clone, not a REST resource.
    return Promise.resolve(null);
  }

  wikiCloneUrl(repoUrl: string): string | null {
    const trimmed = repoUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) return null;
    const withoutSuffix = trimmed.replace(/\/+$/, "").replace(/\.git$/i, "");
    if (withoutSuffix.toLowerCase().endsWith(".wiki")) return `${withoutSuffix}.git`;
    return `${withoutSuffix}.wiki.git`;
  }
}
