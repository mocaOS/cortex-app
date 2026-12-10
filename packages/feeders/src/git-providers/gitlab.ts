/**
 * GitLab (gitlab.com and self-hosted) provider.
 *
 * REST root: `${baseUrl}/api/v4`, so a plain `http://` LAN instance and a
 * forge mounted under a subpath both work unchanged.
 * Clone auth: `oauth2:<pat>` as HTTP basic (GitLab's documented OAuth token
 * form). Project ids are URL-encoded full namespaces, which is what preserves
 * nested subgroups (`acme/platform/core` → `acme%2Fplatform%2Fcore`).
 * Wikis: the project wiki REST API, content included in one round trip.
 */

import {
  BaseGitForgeProvider,
  GitForgeError,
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

const DEFAULT_GITLAB_BASE_URL = "https://gitlab.com";

function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

export class GitLabGitForgeProvider extends BaseGitForgeProvider {
  constructor(options: GitForgeProviderOptions = {}) {
    const requested = options.baseUrl?.trim() || DEFAULT_GITLAB_BASE_URL;
    const parsed = validateForgeBaseUrl(requested, options.allowPrivate);
    const baseUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
    super("gitlab", baseUrl, `${baseUrl}/api/v4`, { ...options, baseUrl });
  }

  protected restHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  cloneAuthHeader(): string | undefined {
    if (!this.token) return undefined;
    return `Authorization: Basic ${base64(`oauth2:${this.token}`)}`;
  }

  verify(signal?: AbortSignal): Promise<VerifyResult> {
    return this.verifyIdentity("/user", "username", signal);
  }

  async listRepos(page = 1, signal?: AbortSignal): Promise<GitRepoRef[]> {
    const path = `/projects?membership=true&per_page=100&page=${page}&order_by=last_activity_at`;
    const json = await this.requestJsonOrThrow(path, {}, signal);
    return asRepoArray(json).map((project) => {
      const fullPath = asString(project.path_with_namespace) ?? "";
      const lastSlash = fullPath.lastIndexOf("/");
      const owner = lastSlash === -1 ? "" : fullPath.slice(0, lastSlash);
      const name =
        lastSlash === -1
          ? (asString(project.path) ?? fullPath)
          : fullPath.slice(lastSlash + 1);
      const visibility = asString(project.visibility);
      return buildGitRepoRef({
        owner,
        name,
        fullName: fullPath,
        defaultBranch: asString(project.default_branch),
        isPrivate: visibility ? visibility !== "public" : project.private === true,
        webUrl: asString(project.web_url),
        cloneUrl: asString(project.http_url_to_repo) ?? `${this.baseUrl}/${fullPath}.git`,
      });
    });
  }

  async defaultBranch(owner: string, name: string, signal?: AbortSignal): Promise<string | null> {
    const json = await this.requestJsonOrThrow(`/projects/${this.projectId(owner, name)}`, {}, signal);
    const record = asRecord(json);
    return asString(record?.default_branch);
  }

  async listWikiPages(owner: string, name: string, signal?: AbortSignal): Promise<WikiPage[] | null> {
    try {
      const json = await this.requestJsonOrThrow(
        `/projects/${this.projectId(owner, name)}/wikis?with_content=true`,
        {},
        signal,
      );
      const pages: WikiPage[] = [];
      for (const record of asRepoArray(json)) {
        const slug = asString(record.slug);
        const title = asString(record.title);
        if (!slug && !title) continue;
        pages.push({
          slug: slug ?? title ?? "",
          title: title ?? slug ?? "",
          content: typeof record.content === "string" ? record.content : "",
        });
      }
      return pages;
    } catch (error) {
      // A project with the wiki feature disabled answers 404; that is "no
      // wiki pages", not a broken connection.
      if (error instanceof GitForgeError && error.statusCode === 404) return null;
      throw error;
    }
  }

  wikiCloneUrl(_repoUrl: string): string | null {
    // GitLab wikis are served by the REST API above.
    return null;
  }

  /** Full namespace, URL-encoded as GitLab's `:id` accepts subgroups that way. */
  private projectId(owner: string, name: string): string {
    return encodeURIComponent(`${owner}/${name}`);
  }
}
