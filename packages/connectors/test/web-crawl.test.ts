/**
 * Web Import & Crawler connector against hermetic `Bun.serve` mock sites.
 *
 * The mocks serve real HTTP (HTML, sitemaps, conditional requests, redirects,
 * delays, 404s) so the tests exercise the actual BFS crawl, SSRF guard,
 * HTML→Markdown conversion, incremental re-crawl and exact-URI retraction —
 * no stubbed `fetch` and no network access.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  abortConnectorSync,
  isConnectorSyncActive,
  syncConnectorSource,
} from "../src/index.ts";
import type { ConnectorSyncResult } from "../src/index.ts";
import {
  assertCrawlUrlAllowed,
  createWebCrawlPlugin,
  extractCrawlLinks,
  isPrivateCrawlHost,
  normalizeCrawlUrl,
  parseCrawlSitemap,
  parseWebCrawlConfig,
  type WebCrawlConfig,
} from "../src/web-crawl.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

// ---------------------------------------------------------------------------
// Mock site
// ---------------------------------------------------------------------------

interface MockPage {
  status?: number;
  /** Status returned for a HEAD probe (to exercise the GET fallback). */
  headStatus?: number;
  contentType?: string;
  body?: string | ((baseUrl: string) => string);
  etag?: string;
  lastModified?: string;
  delayMs?: number;
  redirectTo?: string;
  headers?: Record<string, string>;
}

interface MockRequest {
  path: string;
  method: string;
  ifNoneMatch?: string;
  authorization?: string;
}

interface MockSite {
  pages: Map<string, MockPage>;
  requests: MockRequest[];
  baseUrl: string;
  close: () => void;
}

function startSite(initial: Record<string, MockPage> = {}): MockSite {
  const pages = new Map<string, MockPage>(Object.entries(initial));
  const requests: MockRequest[] = [];
  const holder = { base: "" };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const ifNoneMatch = request.headers.get("if-none-match") ?? undefined;
      const authorization = request.headers.get("authorization") ?? undefined;
      requests.push({
        path: url.pathname,
        method: request.method,
        ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
        ...(authorization !== undefined ? { authorization } : {}),
      });

      const page = pages.get(url.pathname);
      if (page === undefined) {
        return new Response("not found", {
          status: 404,
          headers: { "content-type": "text/plain" },
        });
      }
      if (page.delayMs !== undefined) await Bun.sleep(page.delayMs);

      const headers: Record<string, string> = { ...(page.headers ?? {}) };
      if (page.contentType !== undefined) headers["content-type"] = page.contentType;
      if (page.etag !== undefined) headers.etag = page.etag;
      if (page.lastModified !== undefined) headers["last-modified"] = page.lastModified;
      if (page.redirectTo !== undefined) {
        headers.location = page.redirectTo;
        return new Response(null, { status: page.status ?? 302, headers });
      }
      if (page.etag !== undefined && ifNoneMatch === page.etag) {
        return new Response(null, { status: 304, headers });
      }
      const status = page.status ?? 200;
      if (request.method === "HEAD") {
        return new Response(null, { status: page.headStatus ?? status, headers });
      }
      const body =
        typeof page.body === "function" ? page.body(holder.base) : (page.body ?? "");
      return new Response(body, {
        status,
        headers: { "content-type": "text/html; charset=utf-8", ...headers },
      });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  holder.base = baseUrl;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { pages, requests, baseUrl, close };
}

function htmlPage(title: string, body: string): string {
  return [
    "<!doctype html>",
    "<html>",
    `<head><title>${title}</title></head>`,
    "<body>",
    `<h1>${title}</h1>`,
    body,
    "</body>",
    "</html>",
  ].join("");
}

function contentPage(title: string, heading: string, paragraphs: string[]): string {
  return htmlPage(
    title,
    [`<h2>${heading}</h2>`, ...paragraphs.map((text) => `<p>${text}</p>`)].join(""),
  );
}

// ---------------------------------------------------------------------------
// Engine harness
// ---------------------------------------------------------------------------

interface Harness {
  engine: CortexEngine;
  human: ReturnType<typeof generateKeypair>;
  store: ConnectorSourceStore;
  registry: ConnectorRegistry;
  scopeId: string;
  sourceId: string;
}

function setup(
  config: WebCrawlConfig,
  secrets: Record<string, string> = {},
  options: { timeoutMs?: number } = {},
): Harness {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:web-crawl", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("web-crawl-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createWebCrawlPlugin({ timeoutMs: options.timeoutMs ?? 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "web-crawl",
    scopeId,
    name: "Web import",
    config: config as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, sourceId: source.id };
}

function updateConfig(harness: Harness, config: WebCrawlConfig): void {
  harness.store.update(harness.sourceId, {
    config: config as unknown as Record<string, unknown>,
  });
}

function run(harness: Harness, signal?: AbortSignal): Promise<ConnectorSyncResult> {
  return syncConnectorSource({
    engine: harness.engine,
    signer: harness.human,
    store: harness.store,
    registry: harness.registry,
    sourceId: harness.sourceId,
    ...(signal !== undefined ? { signal } : {}),
  });
}

function trackedUrls(harness: Harness): string[] {
  return Object.keys(harness.store.getCursor(harness.sourceId).itemHashes).sort();
}

function evidenceFor(harness: Harness, uri: string) {
  return harness.engine
    .listEvidenceBySource(harness.scopeId, uri, 200)
    .filter((record) => record.sourceUri === uri);
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// Config, URL normalization and SSRF guard
// ---------------------------------------------------------------------------

describe("Web import config and SSRF guard", () => {
  test("CSV strings from UI forms are accepted and numbers clamped", () => {
    const parsed = parseWebCrawlConfig({
      seedUrls: "https://example.com/a, https://example.com/b\nhttps://example.com/a" as unknown as string[],
      maxDepth: "99" as unknown as number,
      maxPages: "10" as unknown as number,
      includePrefixes: "https://example.com/docs, https://example.com/handbook" as unknown as string[],
      excludePrefixes: ["https://example.com/changelog/"] as unknown as string[],
    });
    expect(parsed.seedUrls).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(parsed.maxDepth).toBe(3);
    expect(parsed.maxPages).toBe(10);
    expect(parsed.includePrefixes).toEqual([
      "https://example.com/docs",
      "https://example.com/handbook",
    ]);
    expect(parsed.excludePrefixes).toEqual(["https://example.com/changelog/"]);
    expect(parsed.allowPrivate).toBe(false);
    expect(parsed.userAgent).toContain("CortexWebCrawl");
  });

  test("a source needs seeds or a sitemap, and bad values are rejected", () => {
    const plugin = createWebCrawlPlugin();
    expect(() =>
      plugin.validateConfig({ seedUrls: "" as unknown as string[] }),
    ).toThrow(/seedUrls is required/);
    expect(() =>
      plugin.validateConfig({ seedUrls: [] as string[], sitemapUrl: "  " }),
    ).toThrow(/seedUrls is required/);
    expect(() =>
      plugin.validateConfig({ seedUrls: ["https://example.com"], maxDepth: -1 }),
    ).toThrow(/at least 0/);
    expect(() =>
      plugin.validateConfig({ seedUrls: ["https://example.com"], maxPages: "many" as unknown as number }),
    ).toThrow(/integer/);
    // A plaintext bearer token must travel in secrets, like every connector.
    expect(() =>
      plugin.validateConfig({
        seedUrls: ["https://example.com"],
        bearerToken: "plaintext",
      } as unknown as WebCrawlConfig),
    ).toThrow(/bearerToken must be supplied in secrets/);
    expect(() =>
      plugin.validateConfig({
        seedUrls: ["https://example.com"],
        token: "plaintext",
      } as unknown as WebCrawlConfig),
    ).toThrow(/token must be supplied in secrets/);
    expect(() =>
      plugin.validateConfig({ seedUrls: ["https://example.com"], sitemapUrl: "https://example.com/sitemap.xml" }),
    ).not.toThrow();
  });

  test("non-HTTP schemes, loopback and private ranges are blocked by default", () => {
    for (const blocked of [
      "file:///etc/passwd",
      "ftp://files.example.org/pub",
      "http://127.0.0.1:8080/",
      "http://localhost:3000/",
      "http://[::1]/",
      "http://10.1.2.3/",
      "http://172.20.0.9/",
      "http://192.168.1.20/",
      "http://169.254.169.254/latest/meta-data/",
      "http://0x7f.1/",
      "http://[::ffff:127.0.0.1]/",
      "http://intranet/",
    ]) {
      expect(() => assertCrawlUrlAllowed(blocked)).toThrow();
    }
    expect(assertCrawlUrlAllowed("https://docs.example.org/")).toBe("https://docs.example.org/");
    expect(assertCrawlUrlAllowed("http://127.0.0.1:8080/wiki/", true)).toBe(
      "http://127.0.0.1:8080/wiki/",
    );
    const parsed = parseWebCrawlConfig({
      seedUrls: ["http://192.168.1.20:8000/wiki/"],
      allowPrivate: true,
    });
    expect(parsed.seedUrls).toEqual(["http://192.168.1.20:8000/wiki"]);
    expect(() =>
      parseWebCrawlConfig({ seedUrls: ["http://192.168.1.20:8000/wiki/"] }),
    ).toThrow(/private or link-local/);
  });

  test("isPrivateCrawlHost classifies IPv4/IPv6 literals and intranet names", () => {
    for (const privateHost of [
      "localhost",
      "localhost.",
      "wiki.local",
      "intranet",
      "127.0.0.1",
      "10.20.30.40",
      "172.31.255.254",
      "192.168.0.1",
      "100.64.1.1",
      "169.254.1.1",
      "0.0.0.0",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
      "::ffff:192.168.0.1",
      "::ffff:7f00:1",
    ]) {
      expect(isPrivateCrawlHost(privateHost)).toBe(true);
    }
    for (const publicHost of [
      "docs.example.org",
      "example.com.",
      "8.8.8.8",
      "1.1.1.1",
      "2001:4860:4860::8888",
      "::ffff:8.8.8.8",
    ]) {
      expect(isPrivateCrawlHost(publicHost)).toBe(false);
    }
  });

  test("URLs normalize to one stable identity (fragment and trailing slash stripped)", () => {
    expect(normalizeCrawlUrl("https://Example.com:443/docs/page/?a=1#section")).toBe(
      "https://example.com/docs/page?a=1",
    );
    expect(normalizeCrawlUrl("https://example.com/")).toBe("https://example.com/");
    expect(normalizeCrawlUrl("http://example.com//a//")).toBe("http://example.com//a");
  });

  test("link extraction resolves relatives and drops non-HTTP targets", () => {
    const links = extractCrawlLinks(
      [
        '<a href="/absolute">a</a>',
        "<a href='relative/page'>b</a>",
        '<a href="https://other.example/c?x=1&amp;y=2#frag">c</a>',
        '<a href="mailto:team@example.com">mail</a>',
        '<a href="#top">hash</a>',
        '<a href="file:///etc/passwd">file</a>',
        '<a href="javascript:void(0)">js</a>',
        '<a href="/absolute">dupe</a>',
      ].join(""),
      "https://example.com/docs/page",
    );
    expect(links).toEqual([
      "https://example.com/absolute",
      "https://example.com/docs/relative/page",
      "https://other.example/c?x=1&y=2",
    ]);
  });

  test("sitemap parsing handles urlset, lastmod and sitemapindex", () => {
    const set = parseCrawlSitemap(
      `<?xml version="1.0"?><urlset>
         <url><loc>https://docs.example.org/one</loc><lastmod>2024-05-01T10:00:00Z</lastmod></url>
         <url><loc>/two</loc></url>
       </urlset>`,
      "https://docs.example.org/sitemap.xml",
    );
    expect(set).toEqual([
      { url: "https://docs.example.org/one", lastmod: Date.parse("2024-05-01T10:00:00Z") },
      { url: "https://docs.example.org/two" },
    ]);

    const index = parseCrawlSitemap(
      `<sitemapindex><sitemap><loc>https://docs.example.org/sitemap-a.xml</loc></sitemap></sitemapindex>`,
    );
    expect(index).toEqual([{ url: "https://docs.example.org/sitemap-a.xml", nested: true }]);
    expect(parseCrawlSitemap("")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

describe("Web import verify", () => {
  test("reports reachability and sends the bearer token", async () => {
    const site = startSite({ "/": { body: () => htmlPage("Home", "<p>hello</p>") } });
    const plugin = createWebCrawlPlugin({ timeoutMs: 3_000 });
    const result = await plugin.verify(
      { seedUrls: [site.baseUrl], allowPrivate: true },
      { bearerToken: "intranet-token-value" },
    );
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.message).toContain("can reach");
    expect(site.requests.some((entry) => entry.method === "HEAD")).toBe(true);
    expect(site.requests[0]?.authorization).toBe("Bearer intranet-token-value");
  });

  test("maps 404 and 401 to plain-language diagnostics", async () => {
    const site = startSite();
    const plugin = createWebCrawlPlugin({ timeoutMs: 3_000 });
    const missing = await plugin.verify(
      { seedUrls: [`${site.baseUrl}/missing`], allowPrivate: true },
      {},
    );
    expect(missing.ok).toBe(false);
    expect(missing.statusCode).toBe(404);
    expect(missing.message).toContain("was not found");

    const unauthorized = startSite({ "/": { status: 401, body: "no" } });
    const denied = await plugin.verify(
      { seedUrls: [unauthorized.baseUrl], allowPrivate: true },
      {},
    );
    expect(denied.ok).toBe(false);
    expect(denied.statusCode).toBe(401);
    expect(denied.message).toMatch(/bearer token may be required/);
  });

  test("falls back to GET when HEAD is not allowed", async () => {
    const site = startSite({
      "/": { headStatus: 405, body: () => htmlPage("Home", "<p>ok</p>") },
    });
    const plugin = createWebCrawlPlugin({ timeoutMs: 3_000 });
    const result = await plugin.verify({ seedUrls: [site.baseUrl], allowPrivate: true }, {});
    expect(result.ok).toBe(true);
    expect(site.requests.some((entry) => entry.method === "GET")).toBe(true);
  });

  test("rejects private seeds cleanly and never echoes the token", async () => {
    const plugin = createWebCrawlPlugin({ timeoutMs: 3_000 });
    const privateSeed = await plugin.verify({ seedUrls: ["http://10.0.0.5/wiki"] }, {});
    expect(privateSeed.ok).toBe(false);
    expect(privateSeed.message).toMatch(/private or link-local/);

    const failing = createWebCrawlPlugin({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        throw new Error("connect ECONNREFUSED for bearer secret-token-value");
      }) as unknown as typeof fetch,
    });
    const result = await failing.verify(
      { seedUrls: ["https://docs.example.org/"] },
      { bearerToken: "secret-token-value" },
    );
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("secret-token-value");
    expect(result.message).toContain("***");
  });
});

// ---------------------------------------------------------------------------
// Crawl: depth, HTML→Markdown, sitemaps
// ---------------------------------------------------------------------------

describe("Web import crawl", () => {
  function siteGraph(): MockSite {
    return startSite({
      "/": {
        body: () =>
          htmlPage(
            "Home",
            [
              '<a href="/about">About</a>',
              '<a href="/docs/guide">Guide</a>',
              '<a href="https://example.org/external">External</a>',
            ].join(""),
          ),
      },
      "/about": {
        contentType: "text/html; charset=utf-8",
        lastModified: "Wed, 01 May 2024 10:00:00 GMT",
        body: () =>
          contentPage("About us", "Who we are", [
            "We build things.",
            "<strong>Bold</strong> and <em>italic</em> text.",
            '<a href="/about/team">Meet the team</a>',
          ]),
      },
      "/about/team": { body: () => contentPage("Team", "People", ["Alice and Bob."]) },
      "/docs/guide": {
        body: () => contentPage("Guide", "Getting started", ["Run the thing."]),
      },
    });
  }

  test("crawls to maxDepth, stays on the seed origin and converts HTML to Markdown", async () => {
    const site = siteGraph();
    const config: WebCrawlConfig = {
      seedUrls: [site.baseUrl],
      allowPrivate: true,
      maxDepth: 1,
    };
    const harness = setup(config);
    const first = await run(harness);
    expect(first.itemsUpserted).toBe(3);
    expect(trackedUrls(harness)).toEqual(
      [site.baseUrl + "/", `${site.baseUrl}/about`, `${site.baseUrl}/docs/guide`].sort(),
    );
    expect(site.requests.map((entry) => entry.path)).not.toContain("/about/team");
    // The absolute external link stays outside the seed origin.
    expect(site.requests.map((entry) => entry.path)).not.toContain("/external");

    const aboutUri = `${site.baseUrl}/about`;
    const records = evidenceFor(harness, aboutUri);
    expect(records.length).toBeGreaterThan(0);
    const content = records.map((record) => record.content ?? "").join("\n");
    expect(content).toContain("# About us");
    expect(content).toContain(`Source: ${aboutUri}`);
    expect(content).toContain("## Who we are");
    expect(content).toContain("We build things.");
    expect(content).toContain("**Bold** and *italic* text.");
    expect(records[0]?.sourceClass).toBe("web-crawl");
    expect(records[0]?.validAt).toBe(Date.parse("Wed, 01 May 2024 10:00:00 GMT"));
    const metadata = records[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe(aboutUri);
    expect(metadata.url).toBe(aboutUri);
    expect(metadata.pageKind).toBe("html");
    expect(metadata.depth).toBe(1);

    // Depth 2 reaches the team page.
    updateConfig(harness, { ...config, maxDepth: 2 });
    const second = await run(harness);
    expect(second.itemsUpserted).toBe(1);
    expect(site.requests.map((entry) => entry.path)).toContain("/about/team");
    expect(evidenceFor(harness, `${site.baseUrl}/about/team`).length).toBeGreaterThan(0);
  });

  test("imports a sitemap, including a nested sitemap index", async () => {
    const site = startSite({
      "/sitemap.xml": {
        contentType: "application/xml",
        body: (base) =>
          `<?xml version="1.0"?><urlset>
             <url><loc>${base}/docs/one/</loc><lastmod>2024-05-01T10:00:00Z</lastmod></url>
             <url><loc>${base}/docs/two</loc></url>
           </urlset>`,
      },
      "/sitemap-index.xml": {
        contentType: "application/xml",
        body: (base) =>
          `<sitemapindex><sitemap><loc>${base}/sitemap-child.xml</loc></sitemap></sitemapindex>`,
      },
      "/sitemap-child.xml": {
        contentType: "application/xml",
        body: (base) => `<urlset><url><loc>${base}/docs/three</loc></url></urlset>`,
      },
      "/docs/one": { body: () => contentPage("One", "Section", ["first page"]) },
      "/docs/two": { body: () => contentPage("Two", "Section", ["second page"]) },
      "/docs/three": { body: () => contentPage("Three", "Section", ["third page"]) },
    });

    const harness = setup({
      seedUrls: [],
      sitemapUrl: `${site.baseUrl}/sitemap.xml`,
      allowPrivate: true,
    });
    const result = await run(harness);
    expect(result.itemsUpserted).toBe(2);
    expect(trackedUrls(harness)).toEqual([
      `${site.baseUrl}/docs/one`,
      `${site.baseUrl}/docs/two`,
    ]);
    expect(evidenceFor(harness, `${site.baseUrl}/docs/one`)[0]?.validAt).toBe(
      Date.parse("2024-05-01T10:00:00Z"),
    );

    const indexed = setup({
      seedUrls: [],
      sitemapUrl: `${site.baseUrl}/sitemap-index.xml`,
      allowPrivate: true,
    });
    const indexedResult = await run(indexed);
    expect(indexedResult.itemsUpserted).toBe(1);
    expect(trackedUrls(indexed)).toEqual([`${site.baseUrl}/docs/three`]);
  });

  test("includePrefixes expands beyond seed origins, excludePrefixes wins", async () => {
    const siteA = startSite({
      "/about": { body: () => contentPage("About", "Section", ["about body"]) },
      "/docs/inside": { body: () => contentPage("Docs", "Section", ["docs body"]) },
    });
    const siteB = startSite({
      "/shared/page": { body: () => contentPage("Shared", "Section", ["shared body"]) },
    });
    siteA.pages.set("/", {
      body: () =>
        htmlPage(
          "Home",
          [
            '<a href="/about">About</a>',
            '<a href="/docs/inside">Docs</a>',
            `<a href="${siteB.baseUrl}/shared/page">Shared</a>`,
          ].join(""),
        ),
    });

    const harness = setup({
      seedUrls: [siteA.baseUrl],
      allowPrivate: true,
      maxDepth: 1,
      includePrefixes: [`${siteB.baseUrl}/shared`],
      excludePrefixes: [`${siteA.baseUrl}/docs`],
    });
    await run(harness);
    expect(trackedUrls(harness)).toEqual(
      [siteA.baseUrl + "/", `${siteA.baseUrl}/about`, `${siteB.baseUrl}/shared/page`].sort(),
    );
    expect(siteA.requests.map((entry) => entry.path)).not.toContain("/docs/inside");

    // Dropping the include prefix retracts the page that fell out of scope.
    updateConfig(harness, {
      seedUrls: [siteA.baseUrl],
      allowPrivate: true,
      maxDepth: 1,
      excludePrefixes: [`${siteA.baseUrl}/docs`],
    });
    const result = await run(harness);
    expect(result.itemsDeleted).toBe(1);
    expect(evidenceFor(harness, `${siteB.baseUrl}/shared/page`)).toHaveLength(0);
    expect(trackedUrls(harness)).toEqual(
      [siteA.baseUrl + "/", `${siteA.baseUrl}/about`].sort(),
    );
  });

  test("redirects are followed but never to a non-HTTP target", async () => {
    const site = startSite({
      "/": { redirectTo: "/home" },
      "/home": { body: () => contentPage("Home", "Section", ["redirect target body"]) },
      "/ftp": { redirectTo: "ftp://files.example.org/x" },
    });
    const harness = setup({
      seedUrls: [site.baseUrl, `${site.baseUrl}/ftp`],
      allowPrivate: true,
      maxDepth: 0,
    });
    let error: unknown;
    try {
      await run(harness);
    } catch (caught) {
      error = caught;
    }
    // The seed redirecting to `ftp:` fails the sync with a clear message.
    expect(error).toBeInstanceOf(CortexError);
    expect((error as Error).message).toMatch(/http:\/\/ or https:\/\//);
  });
});

// ---------------------------------------------------------------------------
// Incremental behaviour
// ---------------------------------------------------------------------------

describe("Web import incremental crawl", () => {
  test("identical pages are skipped by content hash on the second run", async () => {
    const site = startSite({
      "/": { body: () => htmlPage("Home", '<p>stable home</p><a href="/a">a</a>') },
      "/a": { body: () => contentPage("A", "Section", ["stable a"]) },
    });
    const harness = setup({ seedUrls: [site.baseUrl], allowPrivate: true, maxDepth: 1 });
    const first = await run(harness);
    expect(first.itemsUpserted).toBe(2);
    const evidenceBefore = evidenceFor(harness, `${site.baseUrl}/a`).map((record) => record.id);

    const second = await run(harness);
    expect(second.itemsUpserted).toBe(0);
    expect(second.itemsSkipped).toBe(2);
    expect(second.evidenceCount).toBe(0);
    expect(evidenceFor(harness, `${site.baseUrl}/a`).map((record) => record.id)).toEqual(
      evidenceBefore,
    );
  });

  test("ETag / Last-Modified make a re-crawl conditional (304 keeps evidence)", async () => {
    const site = startSite({
      "/": {
        etag: '"home-v1"',
        lastModified: "Wed, 01 May 2024 10:00:00 GMT",
        body: () => htmlPage("Home", '<p>home body</p><a href="/a">a</a>'),
      },
      "/a": {
        etag: '"a-v1"',
        body: () => contentPage("A", "Section", ["page a body"]),
      },
    });
    const harness = setup({ seedUrls: [site.baseUrl], allowPrivate: true, maxDepth: 1 });
    await run(harness);
    const evidenceBefore = evidenceFor(harness, `${site.baseUrl}/a`).map((record) => record.id);
    expect(harness.store.getCursor(harness.sourceId).cursor).toContain("home-v1");

    site.requests.length = 0;
    const second = await run(harness);
    expect(second.itemsUpserted).toBe(0);
    // Leaf pages are revalidated conditionally; the parent page is re-fetched
    // so newly added links are still discovered (it is skipped by content hash).
    const conditional = site.requests.filter((entry) => entry.ifNoneMatch !== undefined);
    expect(conditional.map((entry) => entry.ifNoneMatch)).toEqual(['"a-v1"']);
    expect(site.requests.filter((entry) => entry.path === "/").every((entry) => entry.ifNoneMatch === undefined)).toBe(true);
    expect(second.itemsSkipped).toBe(1);
    expect(evidenceFor(harness, `${site.baseUrl}/a`).map((record) => record.id)).toEqual(
      evidenceBefore,
    );
  });

  test("a page that vanishes upstream is retracted, its sibling is untouched", async () => {
    const site = startSite({
      "/": {
        body: () =>
          htmlPage("Home", '<a href="/docs/4">four</a><a href="/docs/42">forty-two</a>'),
      },
      "/docs/4": { body: () => contentPage("Four", "Section", ["four body marker"]) },
      "/docs/42": { body: () => contentPage("Forty-two", "Section", ["forty two marker"]) },
    });
    const harness = setup({ seedUrls: [site.baseUrl], allowPrivate: true, maxDepth: 1 });
    await run(harness);
    expect(trackedUrls(harness)).toHaveLength(3);

    site.pages.set("/docs/4", { status: 404, contentType: "text/html", body: "gone" });
    const result = await run(harness);
    expect(result.itemsDeleted).toBe(1);
    expect(evidenceFor(harness, `${site.baseUrl}/docs/4`)).toHaveLength(0);
    // Exact-URI retraction: /docs/4 must never touch /docs/42.
    expect(evidenceFor(harness, `${site.baseUrl}/docs/42`).length).toBeGreaterThan(0);
    expect(trackedUrls(harness)).toEqual(
      [site.baseUrl + "/", `${site.baseUrl}/docs/42`].sort(),
    );
  });

  test("pages that fall out of the sitemap are retracted", async () => {
    const site = startSite({
      "/sitemap.xml": {
        contentType: "application/xml",
        body: (base) =>
          `<urlset><url><loc>${base}/a</loc></url><url><loc>${base}/b</loc></url></urlset>`,
      },
      "/a": { body: () => contentPage("A", "Section", ["a body"]) },
      "/b": { body: () => contentPage("B", "Section", ["b body"]) },
    });
    const config: WebCrawlConfig = {
      seedUrls: [],
      sitemapUrl: `${site.baseUrl}/sitemap.xml`,
      allowPrivate: true,
    };
    const harness = setup(config);
    await run(harness);
    expect(trackedUrls(harness)).toEqual([`${site.baseUrl}/a`, `${site.baseUrl}/b`]);

    site.pages.set("/sitemap.xml", {
      contentType: "application/xml",
      body: (base) => `<urlset><url><loc>${base}/a</loc></url></urlset>`,
    });
    const result = await run(harness);
    expect(result.itemsDeleted).toBe(1);
    expect(evidenceFor(harness, `${site.baseUrl}/b`)).toHaveLength(0);
    expect(trackedUrls(harness)).toEqual([`${site.baseUrl}/a`]);
  });

  test("a maxPages-truncated crawl never deletes merely unreached pages", async () => {
    const site = startSite({
      "/": {
        body: () =>
          htmlPage(
            "Home",
            '<a href="/p1">1</a><a href="/p2">2</a><a href="/p3">3</a>',
          ),
      },
      "/p1": { body: () => contentPage("P1", "Section", ["p1 body"]) },
      "/p2": { body: () => contentPage("P2", "Section", ["p2 body"]) },
      "/p3": { body: () => contentPage("P3", "Section", ["p3 body"]) },
    });
    const config: WebCrawlConfig = {
      seedUrls: [site.baseUrl],
      allowPrivate: true,
      maxDepth: 1,
      maxPages: 5,
    };
    const harness = setup(config);
    await run(harness);
    expect(trackedUrls(harness)).toHaveLength(4);
    const p2Evidence = evidenceFor(harness, `${site.baseUrl}/p2`).map((record) => record.id);
    expect(p2Evidence.length).toBeGreaterThan(0);

    updateConfig(harness, { ...config, maxPages: 1 });
    const result = await run(harness);
    expect(result.itemsDeleted).toBe(0);
    expect(trackedUrls(harness)).toHaveLength(4);
    expect(evidenceFor(harness, `${site.baseUrl}/p2`).map((record) => record.id)).toEqual(
      p2Evidence,
    );
  });

  test("a transient 5xx on a parent page never sweeps its unvisited children", async () => {
    const site = startSite({
      "/": { body: () => htmlPage("Home", '<a href="/a">a</a>') },
      "/a": {
        body: () => htmlPage("A", '<a href="/a/b">b</a><p>page a body</p>'),
      },
      "/a/b": { body: () => contentPage("B", "Section", ["deep child body"]) },
    });
    const config: WebCrawlConfig = {
      seedUrls: [site.baseUrl],
      allowPrivate: true,
      maxDepth: 2,
    };
    const harness = setup(config);
    const first = await run(harness);
    expect(first.itemsUpserted).toBe(3);
    const deepUri = `${site.baseUrl}/a/b`;
    const deepEvidence = evidenceFor(harness, deepUri).map((record) => record.id);
    expect(deepEvidence.length).toBeGreaterThan(0);

    // `/a` is transiently down: `/a/b` is unreachable this run and its link was
    // never discovered, so it must not be mistaken for a vanished page.
    site.pages.set("/a", { status: 500, contentType: "text/html", body: "boom" });
    const second = await run(harness);
    expect(second.itemsDeleted).toBe(0);
    expect(evidenceFor(harness, deepUri).map((record) => record.id)).toEqual(deepEvidence);
    expect(trackedUrls(harness)).toEqual(
      [site.baseUrl + "/", `${site.baseUrl}/a`, deepUri].sort(),
    );
  });

  test("explicit 404 retractions still apply while another page is transiently down", async () => {
    const site = startSite({
      "/": {
        body: () =>
          htmlPage("Home", '<a href="/a">a</a><a href="/gone">gone</a>'),
      },
      "/a": {
        body: () => htmlPage("A", '<a href="/a/b">b</a><p>page a body</p>'),
      },
      "/a/b": { body: () => contentPage("B", "Section", ["deep child body"]) },
      "/gone": { body: () => contentPage("Gone", "Section", ["soon gone body"]) },
    });
    const config: WebCrawlConfig = {
      seedUrls: [site.baseUrl],
      allowPrivate: true,
      maxDepth: 2,
    };
    const harness = setup(config);
    await run(harness);
    const deepUri = `${site.baseUrl}/a/b`;
    const deepEvidence = evidenceFor(harness, deepUri).map((record) => record.id);

    site.pages.set("/a", { status: 503, contentType: "text/html", body: "boom" });
    site.pages.set("/gone", { status: 410, contentType: "text/html", body: "gone" });
    const result = await run(harness);
    // The 410 is an explicit retraction; the 5xx only makes the crawl incomplete.
    expect(result.itemsDeleted).toBe(1);
    expect(evidenceFor(harness, `${site.baseUrl}/gone`)).toHaveLength(0);
    expect(evidenceFor(harness, deepUri).map((record) => record.id)).toEqual(deepEvidence);
  });
});

// ---------------------------------------------------------------------------
// Safety, abort and full engine integration
// ---------------------------------------------------------------------------

describe("Web import safety and integration", () => {
  test("non-HTTP links discovered in HTML are never fetched", async () => {
    const site = startSite({
      "/": {
        body: () =>
          htmlPage(
            "Home",
            [
              '<a href="file:///etc/passwd">passwd</a>',
              '<a href="ftp://files.example.org/data">ftp</a>',
              '<a href="javascript:void(0)">js</a>',
              '<a href="/safe">safe</a>',
            ].join(""),
          ),
      },
      "/safe": { body: () => contentPage("Safe", "Section", ["safe body"]) },
    });
    const harness = setup({ seedUrls: [site.baseUrl], allowPrivate: true, maxDepth: 1 });
    await run(harness);
    expect(trackedUrls(harness)).toEqual([site.baseUrl + "/", `${site.baseUrl}/safe`].sort());
    expect(site.requests.map((entry) => entry.path).sort()).toEqual(["/", "/safe"]);
  });

  test("a public seed redirecting to a private address is blocked before the hop", async () => {
    const site = startSite({
      "/": { redirectTo: "/" },
      "/secret": { body: () => contentPage("Secret", "Section", ["metadata body"]) },
    });
    const port = new URL(site.baseUrl).port;
    const targets = [
      `http://127.0.0.1:${port}/secret`,
      "http://169.254.169.254/latest/meta-data/",
    ];

    for (const target of targets) {
      site.pages.set("/", { redirectTo: target });
      site.requests.length = 0;
      const calls: string[] = [];
      // Only the public seed hostname is mapped onto the hermetic mock; any
      // other URL would leave the machine, so a leak shows up as an extra call.
      const plugin = createWebCrawlPlugin({
        timeoutMs: 2_000,
        fetchImpl: (async (
          input: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1],
        ) => {
          const url = String(input);
          calls.push(url);
          if (url.startsWith("https://public.example.test/")) {
            return globalThis.fetch(`${site.baseUrl}/`, init);
          }
          return globalThis.fetch(input, init);
        }) as typeof fetch,
      });

      let error: unknown;
      try {
        for await (const _event of plugin.fetchDelta(
          { seedUrls: ["https://public.example.test/"], maxDepth: 0 },
          {},
          { itemHashes: {} },
          new AbortController().signal,
        )) {
          // The private hop is rejected before an event can be produced.
        }
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(CortexError);
      expect((error as Error).message).toMatch(/private or link-local/);
      expect(calls).toEqual(["https://public.example.test/"]);
      expect(site.requests.map((entry) => entry.path)).toEqual(["/"]);
    }
  });

  test("abort mid-crawl unlocks immediately and keeps the cursor empty", async () => {
    const site = startSite({
      "/slow": { delayMs: 250, body: () => contentPage("Slow", "Section", ["slow body"]) },
    });
    const harness = setup({
      seedUrls: [`${site.baseUrl}/slow`],
      allowPrivate: true,
      maxDepth: 0,
    });
    const controller = new AbortController();
    const running = run(harness, controller.signal);
    await waitFor(() => isConnectorSyncActive(harness.sourceId));
    await waitFor(() => site.requests.length > 0);
    controller.abort();

    let error: unknown;
    try {
      await running;
    } catch (caught) {
      error = caught;
    }
    expect((error as CortexError).code).toBe("aborted");
    expect(isConnectorSyncActive(harness.sourceId)).toBe(false);
    const row = harness.store.get(harness.sourceId);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).toBe("Sync aborted");
    expect(trackedUrls(harness)).toEqual([]);
    expect(abortConnectorSync(harness.sourceId, harness.store)).toBe(false);
  });

  test("full syncConnectorSource integration: sitemap + crawl + recall + metadata", async () => {
    const site = startSite({
      "/": { body: () => htmlPage("Home", '<a href="/handbook/onboarding">Onboarding</a>') },
      "/sitemap.xml": {
        contentType: "application/xml",
        body: (base) =>
          `<urlset>
             <url><loc>${base}/handbook/security</loc></url>
           </urlset>`,
      },
      "/handbook/onboarding": {
        lastModified: "Thu, 02 May 2024 08:30:00 GMT",
        body: () =>
          contentPage("Onboarding", "First week", [
            "The onboarding zygote checklist lives here.",
          ]),
      },
      "/handbook/security": {
        body: () => contentPage("Security", "Policy", ["Rotate your keys quarterly."]),
      },
      "/handbook/releases": { body: () => contentPage("Releases", "Notes", ["v1 shipped."]) },
    });

    const harness = setup({
      seedUrls: [site.baseUrl],
      sitemapUrl: `${site.baseUrl}/sitemap.xml`,
      allowPrivate: true,
      maxDepth: 1,
      maxPages: 10,
    });
    const result = await run(harness);
    expect(result.itemsUpserted).toBe(3);
    expect(result.itemsBlocked).toBe(0);

    const pageUri = `${site.baseUrl}/handbook/onboarding`;
    const records = evidenceFor(harness, pageUri);
    expect(records.length).toBeGreaterThan(0);
    expect(records[0]?.validAt).toBe(Date.parse("Thu, 02 May 2024 08:30:00 GMT"));
    expect(records[0]?.sourceClass).toBe("web-crawl");

    const recalled = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "onboarding zygote checklist",
      k: 5,
    });
    expect(recalled.items.some((item) => item.content.includes("zygote"))).toBe(true);

    const row = harness.store.get(harness.sourceId);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.documentCount).toBe(3);
    expect(trackedUrls(harness)).toEqual(
      [
        site.baseUrl + "/",
        `${site.baseUrl}/handbook/onboarding`,
        `${site.baseUrl}/handbook/security`,
      ].sort(),
    );
  });

  test("plain text and Markdown pages pass through, unknown binaries are skipped", async () => {
    const site = startSite({
      "/": {
        body: () =>
          htmlPage(
            "Home",
            [
              '<a href="/notes.txt">notes</a>',
              '<a href="/readme.md">readme</a>',
              '<a href="/image.png">image</a>',
            ].join(""),
          ),
      },
      "/notes.txt": {
        contentType: "text/plain; charset=utf-8",
        body: "Plain notes title\n\nSome plain body text.",
      },
      "/readme.md": {
        contentType: "text/markdown",
        body: "# Readme title\n\nMarkdown body text.",
      },
      "/image.png": { contentType: "image/png", body: "not really a png" },
    });
    const harness = setup({ seedUrls: [site.baseUrl], allowPrivate: true, maxDepth: 1 });
    const result = await run(harness);
    expect(result.itemsUpserted).toBe(3);
    // The image consumes a fetch but produces no document.
    expect(trackedUrls(harness)).toEqual(
      [
        site.baseUrl + "/",
        `${site.baseUrl}/notes.txt`,
        `${site.baseUrl}/readme.md`,
      ].sort(),
    );
    const markdown = evidenceFor(harness, `${site.baseUrl}/readme.md`)
      .map((record) => record.content ?? "")
      .join("\n");
    expect(markdown).toContain("# Readme title");
    expect(markdown).toContain("Markdown body text.");
    expect(markdown).not.toContain("# Readme title\n\n# ");
    const text = evidenceFor(harness, `${site.baseUrl}/notes.txt`)
      .map((record) => record.content ?? "")
      .join("\n");
    expect(text).toContain("# Plain notes title");
    expect(text).toContain("Some plain body text.");
  });
});
