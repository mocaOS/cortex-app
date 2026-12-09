/**
 * Hermetic tests for the Cortex Inspector surface.
 *
 * No database, no daemon and no network: this suite covers HTML rendering,
 * XSS-safe embedding, tab/view coverage, CSP headers and handler semantics.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  INSPECTOR_VERSION,
  createInspectorHandler,
  createInspectorNonce,
  escapeHtml,
  inspectorContentSecurityPolicy,
  renderInspectorHtml,
  serializeInspectorConfig,
} from "../src/index.ts";
import {
  buildClusters,
  isLocalModelId,
  modelTierSummary,
  sanitizeModelId,
} from "../src/telemetry.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";
import { AS_OF_PRESET_KEYS, CLIENT_ASOF } from "../src/client/asof.ts";
import { CLIENT_MEDIA, SAFE_IMAGE_MIMES } from "../src/client/media.ts";
import { CLIENT_OKF } from "../src/client/okf.ts";

/** Evaluate the exact shipped client functions (they are plain JS strings). */
function evalClientModule<T>(source: string, names: string[]): T {
  const factory = new Function(
    `${source}\nreturn { ${names.map((name) => `${name}: ${name}`).join(", ")} };`,
  );
  return factory() as T;
}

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

  test("contains all five interactive views and tab controls", () => {
    const html = renderInspectorHtml({ nonce: "nonce-views" });
    for (const view of ["graph", "curator", "recall", "audit", "ingest"]) {
      expect(html).toContain(`id="view-${view}"`);
      expect(html).toContain(`data-view="${view}"`);
      expect(html).toContain(`aria-controls="view-${view}"`);
    }
    expect(html).toContain('role="tablist"');
    expect((html.match(/<section class="view[^"]*" id="view-/gu) ?? []).length).toBe(5);
    expect(html).toContain('id="provenance-body"');
    expect(html).toContain('id="curator-groups"');
    expect(html).toContain('id="recall-results"');
    expect(html).toContain('id="audit-results"');
    expect(html).toContain('id="ingest-results"');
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
      "/v1/sync/export",
      "/v1/sync/import",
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

describe("community cluster highlighting", () => {
  test("ships the Group by Community toggle and sidebar summary", () => {
    const html = renderInspectorHtml({ nonce: "nonce-clusters" });
    expect(html).toContain('id="graph-communities"');
    expect(html).toContain("Group by community / cluster");
    expect(html).toContain('id="cluster-panel"');
    expect(html).toContain('id="cluster-summary"');
    expect(html).toContain('id="cluster-mode-badge"');
    expect(html).toContain("computeClusters");
    expect(html).toContain("renderClusterSummary");
    expect(html).toContain("fitCluster");
  });

  test("connected components become clusters and isolates stay singleton", () => {
    const nodes = [
      { id: "b1", type: "belief" },
      { id: "e1", type: "evidence" },
      { id: "b2", type: "belief" },
      { id: "b3", type: "belief" },
      { id: "e2", type: "evidence" },
      { id: "x", type: "evidence" },
    ];
    const edges = [
      { source: "b1", target: "e1" },
      { source: "b2", target: "b1" },
      { source: { id: "b3" }, target: { id: "b2" } },
    ];
    const clusters = buildClusters(nodes, edges);
    expect(clusters).toHaveLength(3);
    expect(clusters[0]?.size).toBe(4);
    expect(clusters[0]?.nodeIds.slice().sort()).toEqual(["b1", "b2", "b3", "e1"]);
    expect(clusters[0]?.dominantType).toBe("belief");
    expect(clusters.slice(1).map((cluster) => cluster.nodeIds)).toEqual([["e2"], ["x"]]);
    expect(clusters.map((cluster) => cluster.id)).toEqual([1, 2, 3]);
    expect(clusters[0]?.label).toBe("Cluster 1");
  });

  test("honours communities from /v1/graph when present", () => {
    const nodes = [
      { id: "b1", type: "belief" },
      { id: "e1", type: "evidence" },
      { id: "b2", type: "belief" },
      { id: "e2", type: "evidence" },
      { id: "x", type: "evidence" },
    ];
    const edges = [
      { source: "b1", target: "e1" },
      { source: "b2", target: "b1" },
    ];
    const clusters = buildClusters(nodes, edges, [
      { id: "alpha", label: "Alpha Cluster", members: ["b1", "e1"] },
      { id: "beta", members: ["b2", "e2"] },
    ]);
    const byLabel = new Map(clusters.map((cluster) => [cluster.label, cluster.nodeIds.slice().sort()]));
    expect(byLabel.get("Alpha Cluster")).toEqual(["b1", "e1"]);
    expect(byLabel.get("Community beta")).toEqual(["b2", "e2"]);
    expect(clusters).toHaveLength(3);
  });

  test("falls back to components when communities are unrecognized", () => {
    const clusters = buildClusters(
      [
        { id: "a", type: "belief" },
        { id: "b", type: "evidence" },
      ],
      [{ source: "a", target: "b" }],
      "not-a-community-map",
    );
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.nodeIds.slice().sort()).toEqual(["a", "b"]);
  });
});

describe("replica sync panel", () => {
  test("renders export preview and import controls inside Audit & Swarm", () => {
    const html = renderInspectorHtml({ nonce: "nonce-sync" });
    expect(html).toContain('id="sync-panel"');
    expect(html).toContain('id="sync-export"');
    expect(html).toContain('id="sync-import"');
    expect(html).toContain('id="sync-bundle"');
    expect(html).toContain('id="sync-since"');
    expect(html).toContain('id="sync-export-result"');
    expect(html).toContain('id="sync-import-result"');
    expect(html).toContain("Replica sync · signed bundles");
  });

  test("surfaces tombstone precedence and imported counts without innerHTML", () => {
    const html = renderInspectorHtml({ nonce: "nonce-sync-js" });
    expect(html).toContain("evidenceRetractedByTombstone");
    expect(html).toContain("tombstonesImported");
    expect(html).toContain("tombstoneBlocked");
    expect(html).toContain("PROPAGATED DELETIONS");
    expect(html).toContain("TOMBSTONE PRECEDENCE");
    expect(html).toContain("signatureValid");
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("document.write");
  });
});

describe("model tier telemetry", () => {
  test("classifies the local deterministic stack as Tier 0", () => {
    const summary = modelTierSummary({
      embedder: "cortex-ngram-hash-v2@256",
      reranker: null,
      decisionModel: null,
    });
    expect(summary.label).toBe("Tier 0 Local");
    expect(summary.tier).toBe(0);
    expect(summary.local).toBe(true);
    expect(summary.configured).toBe(1);
    expect(summary.remote).toBe(0);
    expect(summary.slots[0]?.id).toBe("cortex-ngram-hash-v2@256");
    expect(summary.slots[1]?.configured).toBe(false);
  });

  test("classifies a full remote stack without leaking URLs or keys", () => {
    const summary = modelTierSummary({
      embedder: "https://user:pass@llm.internal.test/v1/text-embedding-3-small?key=sk-live-1234567890",
      reranker: "rerank:bge-reranker-v2",
      decisionModel: "decision:qwen2.5-7b",
    });
    expect(summary.label).toBe("4-Model Stack");
    expect(summary.remote).toBe(3);
    expect(summary.local).toBe(false);
    expect(summary.slots.map((slot) => slot.id)).toEqual([
      "text-embedding-3-small",
      "bge-reranker-v2",
      "qwen2.5-7b",
    ]);
    const rendered = summary.detail + summary.label + summary.slots.map((slot) => slot.id).join(" ");
    expect(rendered).not.toContain("http");
    expect(rendered).not.toContain("user:pass");
    expect(rendered).not.toContain("llm.internal");
    expect(rendered).not.toContain("sk-live");
  });

  test("sanitizes hostile model ids and detects local prefixes", () => {
    expect(sanitizeModelId(null)).toBe("—");
    expect(sanitizeModelId("openai-compatible:gpt-4o-mini")).toBe("gpt-4o-mini");
    expect(sanitizeModelId("https://host.test/v1/models/m1?widget=1")).toBe("m1");
    expect(sanitizeModelId("x".repeat(80)).length).toBeLessThanOrEqual(32);
    expect(isLocalModelId("cortex-ngram-hash-v2@256")).toBe(true);
    expect(isLocalModelId("local:mini")).toBe(true);
    expect(isLocalModelId("openai-compatible:text-embedding-3-small")).toBe(false);
  });

  test("header badge renders tiers from /health.models", () => {
    const html = renderInspectorHtml({ nonce: "nonce-tier" });
    expect(html).toContain('id="model-tier"');
    expect(html).toContain('id="model-tier-label"');
    expect(html).toContain("renderModelTier");
    expect(html).toContain("modelTierSummary");
    expect(html).toContain("decisionModel");
    expect(html).toContain("Tier 0 Local");
  });
});

describe("bi-temporal time-travel controls", () => {
  test("renders AS OF controls in the Graph Explorer and Recall Playground heads", () => {
    const html = renderInspectorHtml({ nonce: "nonce-asof" });
    for (const target of ["graph", "recall"]) {
      expect(html).toContain(`id="${target}-time-travel"`);
      expect(html).toContain(`id="${target}-as-of"`);
      expect(html).toContain(`id="${target}-history"`);
      expect(html).toContain(`id="${target}-asof-badge"`);
      expect(html).toContain(`data-asof-target="${target}"`);
    }
    expect(html).toContain('id="graph-asof-results"');
    for (const preset of AS_OF_PRESET_KEYS) expect(html).toContain(`data-asof="${preset}"`);
    expect(html).toContain('type="date"');
    expect(html).toContain("Include history");
    expect(html).toContain("BI-TEMPORAL TIME TRAVEL");
  });

  test("scrubs forward asOfValid + includeHistory to /v1/recall", () => {
    expect(INSPECTOR_CLIENT_JS).toContain("asOfValid");
    expect(INSPECTOR_CLIENT_JS).toContain("includeHistory");
    expect(INSPECTOR_CLIENT_JS).toContain("recallBody.asOfValid = asOf");
    expect(INSPECTOR_CLIENT_JS).toContain("seedBody.asOfValid = asOf");
    expect(INSPECTOR_CLIENT_JS).toContain("scrubGraphAsOf");
    expect(INSPECTOR_CLIENT_JS).toContain("renderGraphAsOfSummary");
    expect(INSPECTOR_CLIENT_JS).toContain("WHAT THE ORGANIZATION KNEW AS OF");
    expect(INSPECTOR_CLIENT_JS).toContain("bindTimeTravelControls");
  });

  test("preset pills resolve to ISO dates against a fixed clock", () => {
    const helpers = evalClientModule<{ asOfIsoForPreset: (preset: string, now: number) => string }>(
      CLIENT_ASOF,
      ["asOfIsoForPreset"],
    );
    const now = Date.UTC(2026, 0, 31, 12, 0, 0);
    expect(helpers.asOfIsoForPreset("now", now)).toBe("");
    expect(helpers.asOfIsoForPreset("-7d", now)).toBe("2026-01-24");
    expect(helpers.asOfIsoForPreset("-30d", now)).toBe("2026-01-01");
    expect(helpers.asOfIsoForPreset("-1y", now)).toBe("2025-01-31");
  });
});

describe("multimodal evidence preview", () => {
  const media = evalClientModule<{
    isSafeImageMedia: (value: unknown) => boolean;
    mediaImageSrc: (value: unknown) => string;
    isMediaErased: (value: unknown) => boolean;
  }>(CLIENT_MEDIA, ["isSafeImageMedia", "mediaImageSrc", "isMediaErased"]);

  test("allowlists only png / jpeg / webp base64 payloads", () => {
    for (const mimeType of SAFE_IMAGE_MIMES) {
      expect(media.isSafeImageMedia({ mimeType, dataBase64: "iVBORw0KGgo=" })).toBe(true);
    }
    expect(media.isSafeImageMedia({ mimeType: "image/svg+xml", dataBase64: "PHN2Zz4=" })).toBe(false);
    expect(media.isSafeImageMedia({ mimeType: "image/gif", dataBase64: "R0lGOD" })).toBe(false);
    expect(media.isSafeImageMedia({ mimeType: "text/html", dataBase64: "PGgxPg==" })).toBe(false);
    expect(media.isSafeImageMedia({ mimeType: "image/png", dataBase64: "javascript:alert(1)" })).toBe(false);
    expect(media.isSafeImageMedia({ mimeType: "image/png", dataBase64: "<svg onload=alert(1)>" })).toBe(false);
    expect(media.isSafeImageMedia({ mimeType: "image/png", dataBase64: "" })).toBe(false);
    expect(media.isSafeImageMedia(null)).toBe(false);
    expect(media.isSafeImageMedia({ mimeType: "image/png", dataBase64: "A".repeat(9 * 1024 * 1024) })).toBe(false);
  });

  test("builds the data URI itself and never trusts a supplied prefix", () => {
    expect(media.mediaImageSrc({ mimeType: "image/webp", dataBase64: "UklGRg==" })).toBe(
      "data:image/webp;base64,UklGRg==",
    );
    expect(
      media.mediaImageSrc({ mimeType: "image/jpeg", dataBase64: "data:text/html;base64,PHNjcmlwdD4=" }),
    ).toBe("");
    expect(media.mediaImageSrc({ mimeType: "javascript:alert(1)", dataBase64: "AAAA" })).toBe("");
    expect(media.mediaImageSrc({ mimeType: "image/png" })).toBe("");
  });

  test("marks erased media as crypto-shredded", () => {
    expect(media.isMediaErased({ erased: true })).toBe(true);
    expect(media.isMediaErased({ status: "erased" })).toBe(true);
    expect(media.isMediaErased({ erasedAt: 1_700_000_000_000 })).toBe(true);
    expect(media.isMediaErased({ mimeType: "image/png", dataBase64: "AAAA" })).toBe(false);
    expect(media.isMediaErased(null)).toBe(false);
  });

  test("renders through createElement / setAttribute with no innerHTML", () => {
    expect(CLIENT_MEDIA).toContain("document.createElement('img')");
    expect(CLIENT_MEDIA).toContain("img.setAttribute('src', src)");
    expect(CLIENT_MEDIA).toContain("MEDIA CRYPTO-SHREDDED");
    expect(CLIENT_MEDIA).toContain("MEDIA PREVIEW BLOCKED");
    expect(CLIENT_MEDIA).not.toContain("innerHTML");
    expect(INSPECTOR_CLIENT_JS).toContain("renderEvidenceMedia(data.media)");
  });
});

describe("OKF v0.2 markdown copy", () => {
  const okf = evalClientModule<{
    buildOkfMarkdown: (node: unknown, extra?: unknown) => string;
  }>(CLIENT_OKF, ["buildOkfMarkdown"]);

  const belief = {
    id: "belief-1",
    type: "belief",
    label: "pricing",
    content: 'Median price is "120 EUR" per guest.\nSecond line.',
    standing: "corroborated",
    data: {
      claimKey: "pricing.guest",
      kind: "fact",
      standing: "corroborated",
      integrity: "corroborated",
      contentHash: "abc123",
      payloadHash: "def456",
      recordedAt: 1_700_000_000_000,
      validAt: 1_690_000_000_000,
      authorPrincipalId: "principal:human:rene",
      citations: [
        {
          evidenceId: "ev-1",
          sourceUri: "https://example.test/invoice",
          quote: 'Price: "120"',
          contentHash: "0123456789abcdef",
        },
      ],
    },
  };

  test("emits OKF v0.2 front matter plus a cited claim", () => {
    const markdown = okf.buildOkfMarkdown(belief, { scope: "scope:private" });
    expect(markdown.startsWith('---\nokf_version: "0.2"')).toBe(true);
    expect(markdown).toContain('type: "belief"');
    expect(markdown).toContain('scope: "scope:private"');
    expect(markdown).toContain('claim_key: "pricing.guest"');
    expect(markdown).toContain('derived_from: ["ev-1"]');
    expect(markdown).toContain('sources: ["https://example.test/invoice"]');
    expect(markdown).toContain("# pricing.guest");
    expect(markdown).toContain("## Cited evidence");
    expect(markdown).toContain("0123456789abcdef");
    expect(markdown).toContain('Price: \\"120\\"');
  });

  test("quotes hostile text instead of letting it break the YAML front matter", () => {
    const hostile = {
      id: 'x"\n---\nokf_version: "9.9"',
      type: "belief",
      content: "</script><img src=x onerror=alert(1)>",
      data: { claimKey: 'a: b\n"c"', citations: [] },
    };
    const markdown = okf.buildOkfMarkdown(hostile, { scope: "scope:private" });
    expect(markdown.split("\n# ")[0]).not.toContain('okf_version: "9.9"');
    expect(markdown).toContain('okf_version: "0.2"');
    expect(markdown.split("---").length).toBeGreaterThan(1);
  });

  test("marks evidence nodes as evidence", () => {
    const markdown = okf.buildOkfMarkdown(
      { id: "ev-1", type: "evidence", content: "raw bytes", data: { contentHash: "hash" } },
      { scope: "scope:private" },
    );
    expect(markdown).toContain('type: "evidence"');
    expect(markdown).toContain('content_hash: "hash"');
  });
});

describe("1-click audit proof copy", () => {
  test("the Audit Dashboard exposes a signed receipt copy control", () => {
    const html = renderInspectorHtml({ nonce: "nonce-proof" });
    expect(html).toContain('id="audit-copy-proof"');
    expect(html).toContain("Copy audit proof JSON");
    expect(INSPECTOR_CLIENT_JS).toContain("state.auditProof");
    expect(INSPECTOR_CLIENT_JS).toContain("COPY AUDIT PROOF JSON");
    expect(INSPECTOR_CLIENT_JS).toContain("verifyAuditChain");
    expect(INSPECTOR_CLIENT_JS).toContain("AUDIT PROOF JSON COPIED");
  });

  test("the Provenance Inspector offers OKF v0.2 markdown copy", () => {
    const html = renderInspectorHtml({ nonce: "nonce-okf" });
    expect(html).toContain("copyOkfMarkdown");
    expect(INSPECTOR_CLIENT_JS).toContain("COPY OKF V0.2 MARKDOWN");
    expect(INSPECTOR_CLIENT_JS).toContain("buildOkfMarkdown");
    expect(INSPECTOR_CLIENT_JS).toContain("OKF V0.2 MARKDOWN COPIED");
    expect(INSPECTOR_CLIENT_JS).toContain("okf_version: \"0.2\"");
  });
});

describe("client runtime hygiene", () => {
  test("the shipped client bundle passes node --check", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-inspector-"));
    const file = join(dir, "client.js");
    try {
      writeFileSync(file, INSPECTOR_CLIENT_JS, "utf8");
      const result = spawnSync(process.env.CORTEX_NODE_BIN || "node", ["--check", file], {
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
