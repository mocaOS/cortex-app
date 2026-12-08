/**
 * Hermetic tests for the Cortex Inspector surface.
 *
 * No database, no daemon and no network: this suite covers HTML rendering,
 * XSS-safe embedding, tab/view coverage, CSP headers and handler semantics.
 */

import { describe, expect, test } from "bun:test";

import {
  INSPECTOR_VERSION,
  createInspectorHandler,
  createInspectorNonce,
  escapeHtml,
  inspectorContentSecurityPolicy,
  renderInspectorHtml,
  serializeInspectorConfig,
} from "../src/index.ts";

function scriptTags(html: string): string[] {
  return html.match(/<script/gu) ?? [];
}

function nonceOf(html: string): string {
  const match = /<script nonce="([^"]+)">/u.exec(html);
  return match?.[1] ?? "";
}

describe("renderInspectorHtml", () => {
  test("renders a complete HTML5 document with the default title", () => {
    const html = renderInspectorHtml({ nonce: "nonce-fixed" });
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<html lang="en"');
    expect(html).toContain("<title>Cortex Inspector</title>");
    expect(html).toContain(`v${INSPECTOR_VERSION}`);
    expect(html.trimEnd().endsWith("</html>")).toBe(true);
  });

  test("contains all four interactive views and tab controls", () => {
    const html = renderInspectorHtml({ nonce: "nonce-views" });
    for (const view of ["graph", "curator", "recall", "audit"]) {
      expect(html).toContain(`id="view-${view}"`);
      expect(html).toContain(`data-view="${view}"`);
      expect(html).toContain(`aria-controls="view-${view}"`);
    }
    expect(html).toContain('role="tablist"');
    expect((html.match(/<section class="view[^"]*" id="view-/gu) ?? []).length).toBe(4);
    expect(html).toContain('id="provenance-body"');
    expect(html).toContain('id="curator-groups"');
    expect(html).toContain('id="recall-results"');
    expect(html).toContain('id="audit-results"');
  });

  test("references every Cortex v2 HTTP route it uses", () => {
    const html = renderInspectorHtml({ nonce: "nonce-routes" });
    for (const route of [
      "/health",
      "/v1/recall",
      "/v1/graph",
      "/v1/scopes",
      "/v1/work",
      "/v1/verify",
      "/v1/forget",
      "/v1/approve",
      "/v1/curator/pending",
      "/v1/watch",
    ]) {
      expect(html).toContain(route);
    }
  });

  test("ships no external JavaScript and keeps fonts optional", () => {
    const html = renderInspectorHtml({ nonce: "nonce-cdn" });
    expect(scriptTags(html)).toHaveLength(2);
    expect(html).not.toContain("<script src=");
    expect(html).toContain("fonts.googleapis.com");
    expect(html).toContain('font-family: var(--sans)');
    expect(html).toContain("Inter Tight");
  });

  test("includes accessibility scaffolding", () => {
    const html = renderInspectorHtml({ nonce: "nonce-a11y" });
    expect(html).toContain('class="skip-link" href="#main"');
    expect(html).toContain('id="main"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("<dialog");
    expect(html).toContain("prefers-reduced-motion");
  });

  test("escapes a hostile title instead of injecting markup", () => {
    const payload = `<img src=x onerror="alert(1)">`;
    const html = renderInspectorHtml({ nonce: "nonce-title", title: payload });
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).not.toContain("<img src=x");
  });

  test("escapes a config payload so it cannot break out of the JSON island", () => {
    const payload = `</script><script>alert(1)</script>`;
    const html = renderInspectorHtml({
      nonce: "nonce-config",
      defaultScope: payload,
      curatorToken: payload,
      apiBase: `https://example.test/"><svg onload=alert(1)>`,
    });
    expect(scriptTags(html)).toHaveLength(2);
    expect(html).toContain("\\u003c/script\\u003e");
    expect(html).not.toContain("</script><script>alert(1)</script>");
  });

  test("uses textContent-only DOM updates in the client runtime", () => {
    const html = renderInspectorHtml({ nonce: "nonce-dom" });
    expect(html).not.toContain("innerHTML");
    expect(html).toContain("document.createElement");
    expect(html).toContain("textContent");
  });

  test("embeds the curator queue as an off-agent surface", () => {
    const html = renderInspectorHtml({ nonce: "nonce-curator" });
    expect(html).toContain("payloadHash");
    expect(html).toContain("x-curator-token");
    expect(html).toContain("separate from agent API keys");
    expect(html).toContain("CONFLICT");
  });

  test("surfaces honest abstention and the 5-arm telemetry", () => {
    const html = renderInspectorHtml({ nonce: "nonce-recall" });
    expect(html).toContain("NOTHING KNOWN");
    expect(html).toContain("5-ARM LATENCY BREAKDOWN");
    expect(html).toContain("cortex_data_only");
    expect(html).toContain("ftsMs");
    expect(html).toContain("rerankMs");
  });

  test("every id the client runtime looks up exists in the document", () => {
    const html = renderInspectorHtml({ nonce: "nonce-ids" });
    const ids = new Set<string>();
    for (const match of html.matchAll(/(?:getElementById\(|\$\()['"]([a-z0-9_-]+)['"]\)/giu)) {
      if (match[1]) ids.add(match[1]);
    }
    expect(ids.size).toBeGreaterThan(30);
    for (const id of ids) expect(html).toContain(`id="${id}"`);
  });

  test("keeps a stable nonce when explicitly supplied", () => {
    const html = renderInspectorHtml({ nonce: "nonce-stable" });
    expect(html).toContain('<style nonce="nonce-stable">');
    expect(html).toContain('<script nonce="nonce-stable">');
  });

  test("rejects a hostile pinned nonce instead of reflecting it into CSP", async () => {
    const html = renderInspectorHtml({ nonce: `x'; script-src *` });
    const nonce = nonceOf(html);
    expect(nonce).not.toContain("script-src");
    expect(nonce.length).toBeGreaterThan(10);
    expect(html).not.toContain("script-src *");
  });

  test("creates unique nonces when none is supplied", () => {
    expect(createInspectorNonce()).not.toBe(createInspectorNonce());
  });
});

describe("escapeHtml", () => {
  test("escapes the five critical characters and backticks", () => {
    expect(escapeHtml(`<>&"'\``)).toBe("&lt;&gt;&amp;&quot;&#39;&#96;");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(42)).toBe("42");
  });

  test("serializeInspectorConfig neutralizes script-closing sequences", () => {
    const serialized = serializeInspectorConfig({ value: "</script><b>&\u2028" });
    expect(serialized).not.toContain("</script>");
    expect(serialized).toContain("\\u003c/script\\u003e");
    expect(serialized).toContain("\\u0026");
    expect(serialized).toContain("\\u2028");
  });
});

describe("inspectorContentSecurityPolicy", () => {
  test("locks scripts to the nonce and forbids framing", () => {
    const csp = inspectorContentSecurityPolicy({ nonce: "abc123" });
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'nonce-abc123'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/u);
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
  });

  test("allows the configured daemon origin for standalone mode", () => {
    const csp = inspectorContentSecurityPolicy({
      nonce: "abc123",
      apiBase: "http://127.0.0.1:8787/",
    });
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:8787");
  });

  test("ignores malformed apiBase safely", () => {
    const csp = inspectorContentSecurityPolicy({ nonce: "abc123", apiBase: "::not a url" });
    expect(csp).toContain("connect-src 'self'");
  });
});

describe("createInspectorHandler", () => {
  test("serves GET /ui with matching nonce and hardening headers", async () => {
    const handler = createInspectorHandler({ apiBase: "http://127.0.0.1:8787" });
    const response = await handler(new Request("http://localhost/ui"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe("no-store");

    const html = await response.text();
    const nonce = nonceOf(html);
    expect(nonce.length).toBeGreaterThan(10);
    expect(response.headers.get("content-security-policy")).toContain(`'nonce-${nonce}'`);
    expect(response.headers.get("content-security-policy")).toContain(
      "http://127.0.0.1:8787",
    );
    expect(html).toContain("Cortex Inspector");
  });

  test("serves the root and /ui/index.html aliases", async () => {
    const handler = createInspectorHandler();
    for (const path of ["/", "/ui/", "/ui/index.html"]) {
      const response = await handler(new Request(`http://localhost${path}`));
      expect(response.status).toBe(200);
    }
  });

  test("HEAD returns headers without a body", async () => {
    const handler = createInspectorHandler();
    const response = await handler(new Request("http://localhost/ui", { method: "HEAD" }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(response.headers.get("content-security-policy")).toContain("script-src 'nonce-");
  });

  test("405s non-read methods with an Allow header", async () => {
    const handler = createInspectorHandler();
    const response = await handler(new Request("http://localhost/ui", { method: "POST" }));
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
  });

  test("404s unrelated paths", async () => {
    const handler = createInspectorHandler();
    const response = await handler(new Request("http://localhost/v1/recall"));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("not found");
  });

  test("answers CORS preflight for the UI path", async () => {
    const handler = createInspectorHandler();
    const response = await handler(new Request("http://localhost/ui", { method: "OPTIONS" }));
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-methods")).toContain("GET");
  });

  test("uses a fresh nonce per request by default", async () => {
    const handler = createInspectorHandler();
    const first = nonceOf(await (await handler(new Request("http://localhost/ui"))).text());
    const second = nonceOf(await (await handler(new Request("http://localhost/ui"))).text());
    expect(first).not.toBe(second);
  });

  test("reuses a pinned nonce across requests when configured", async () => {
    const handler = createInspectorHandler({ nonce: "pinned-nonce-value" });
    const html = await (await handler(new Request("http://localhost/ui"))).text();
    expect(nonceOf(html)).toBe("pinned-nonce-value");
  });
});
