/**
 * Gitea (gitea.com, Gitea and Forgejo self-hosted) provider.
 *
 * REST root: `${baseUrl}/api/v1`, honoring plain `http://` LAN instances.
 * Auth: `Authorization: token <pat>` for REST, the same form for git's basic
 * auth exchange.
 * Wikis: `/repos/:o/:n/wiki/pages` lists titles, then one request per page
 * returns `content_base64` (decoded as UTF-8 here).
 */

import {
  BaseGitForgeProvider,
  GitForgeError,
  asRecord,
  asRepoArray,
  asString,
  buildGitRepoRef,
  type ForgeHttpResponse,
  type GitForgeProviderOptions,
  type GitRepoRef,
  type VerifyResult,
  type WikiPage,
  type WikiPageListing,
  validateForgeBaseUrl,
} from "./base.ts";

const DEFAULT_GITEA_BASE_URL = "https://gitea.com";
const WIKI_PAGE_LIMIT = 50;
const WIKI_PAGE_MAX_PAGES = 100;

export class GiteaGitForgeProvider extends BaseGitForgeProvider {
  constructor(options: GitForgeProviderOptions = {}) {
    const requested = options.baseUrl?.trim() || DEFAULT_GITEA_BASE_URL;
    const parsed = validateForgeBaseUrl(requested, options.allowPrivate);
    const baseUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
    super("gitea", baseUrl, `${baseUrl}/api/v1`, { ...options, baseUrl });
  }

  protected restHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.token) headers.Authorization = `token ${this.token}`;
    return headers;
  }

  cloneAuthHeader(): string | undefined {
    if (!this.token) return undefined;
    return `Authorization: token ${this.token}`;
  }

  verify(signal?: AbortSignal): Promise<VerifyResult> {
    return this.verifyIdentity("/user", "login", signal);
  }

  async listRepos(page = 1, signal?: AbortSignal): Promise<GitRepoRef[]> {
    const json = await this.requestJsonOrThrow(`/user/repos?limit=50&page=${page}`, {}, signal);
    return asRepoArray(json).map((record) => {
      const fullName = asString(record.full_name) ?? "";
      const lastSlash = fullName.lastIndexOf("/");
      const ownerRecord = asRecord(record.owner);
      const owner =
        asString(ownerRecord?.login) ?? (lastSlash === -1 ? "" : fullName.slice(0, lastSlash));
      const name = asString(record.name) ?? (lastSlash === -1 ? fullName : fullName.slice(lastSlash + 1));
      return buildGitRepoRef({
        owner,
        name,
        fullName,
        defaultBranch: asString(record.default_branch),
        isPrivate: record.private === true,
        webUrl: asString(record.html_url),
        cloneUrl: asString(record.clone_url) ?? `${this.baseUrl}/${fullName}.git`,
      });
    });
  }

  async defaultBranch(owner: string, name: string, signal?: AbortSignal): Promise<string | null> {
    const json = await this.requestJsonOrThrow(`/repos/${this.repoPath(owner, name)}`, {}, signal);
    const record = asRecord(json);
    return asString(record?.default_branch);
  }

  private async collectWikiPages(
    owner: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<{ listing: WikiPageListing; error?: unknown }> {
    const repo = this.repoPath(owner, name);
    const titles: string[] = [];
    const seenTitles = new Set<string>();
    let complete = true;
    let truncated = false;
    let failed: unknown;

    for (let page = 1; page <= WIKI_PAGE_MAX_PAGES; page++) {
      let batch: ReturnType<typeof asRepoArray>;
      try {
        this.assertActive("GET", `/repos/${repo}/wiki/pages`, signal);
        const json = await this.requestJsonOrThrow(
          `/repos/${repo}/wiki/pages?page=${page}&limit=${WIKI_PAGE_LIMIT}`,
          {},
          signal,
        );
        batch = asRepoArray(json);
      } catch (error) {
        // A repository with the wiki feature disabled answers 404; that is "no
        // wiki pages", not a missing repository (mirrors the GitLab provider).
        if (error instanceof GitForgeError && error.statusCode === 404) {
          return { listing: { pages: null, complete: true } };
        }
        complete = false;
        failed = error;
        break;
      }
      for (const entry of batch) {
        const title = asString(entry.title);
        if (title && !seenTitles.has(title)) {
          seenTitles.add(title);
          titles.push(title);
        }
      }
      if (batch.length < WIKI_PAGE_LIMIT) break;
      if (page === WIKI_PAGE_MAX_PAGES && batch.length === WIKI_PAGE_LIMIT) {
        truncated = true;
        complete = false;
      }
    }

    const pages: WikiPage[] = [];
    for (const title of titles) {
      try {
        const path = `/repos/${repo}/wiki/page/${encodeURIComponent(title)}`;
        this.assertActive("GET", path, signal);
        const response = await this._requestJson(path, {}, signal);
        if (!(response.status >= 200 && response.status < 300)) {
          throw this.errorFromResponse("GET", path, response);
        }
        pages.push(this.toWikiPage(title, response));
      } catch (error) {
        complete = false;
        failed = error;
        break;
      }
    }
    return {
      listing: {
        pages,
        complete,
        ...(truncated ? { truncated: true } : {}),
        ...(failed !== undefined ? { failed: true } : {}),
      },
      ...(failed !== undefined ? { error: failed } : {}),
    };
  }

  async listWikiPagesListing(
    owner: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<WikiPageListing> {
    return (await this.collectWikiPages(owner, name, signal)).listing;
  }

  async listWikiPages(owner: string, name: string, signal?: AbortSignal): Promise<WikiPage[] | null> {
    const collected = await this.collectWikiPages(owner, name, signal);
    if (collected.error !== undefined) throw collected.error;
    return collected.listing.pages;
  }

  wikiCloneUrl(_repoUrl: string): string | null {
    // Gitea wikis are served by the REST API above.
    return null;
  }

  private repoPath(owner: string, name: string): string {
    return `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  }

  private toWikiPage(title: string, response: ForgeHttpResponse): WikiPage {
    const record = asRecord(response.json);
    const base64Content = asString(record?.content_base64);
    let content = "";
    if (base64Content) {
      content = Buffer.from(base64Content, "base64").toString("utf8");
    } else if (typeof record?.content === "string") {
      content = record.content;
    }
    const subUrl = asString(record?.sub_url);
    const pageTitle = asString(record?.title) ?? title;
    return { slug: subUrl ?? pageTitle, title: pageTitle, content };
  }
}
