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
import { CLIENT_CORE } from "../src/client/core.ts";
import { AS_OF_PRESET_KEYS, CLIENT_ASOF } from "../src/client/asof.ts";
import { CLIENT_MEDIA, ROUTE_IMAGE_MIMES, SAFE_IMAGE_MIMES } from "../src/client/media.ts";
import { CLIENT_OKF } from "../src/client/okf.ts";
import { CLIENT_DOCUMENTS } from "../src/client/documents.ts";
import { CLIENT_GRAPH } from "../src/client/graph.ts";
import { CLIENT_KEYS } from "../src/client/keys.ts";
import { CLIENT_PROVENANCE } from "../src/client/provenance.ts";
import { CLIENT_CURATOR } from "../src/client/curator.ts";
import { CLIENT_RECALL } from "../src/client/recall.ts";
import { CLIENT_AUDIT } from "../src/client/audit.ts";
import { CLIENT_GOVERNANCE } from "../src/client/governance.ts";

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

  test("contains the four calm top-level views with the Graph active first", () => {
    const html = renderInspectorHtml({ nonce: "nonce-views" });
    for (const view of ["documents", "graph", "keys", "advanced"]) {
      expect(html).toContain(`id="view-${view}"`);
      expect(html).toContain(`data-view="${view}"`);
      expect(html).toContain(`aria-controls="view-${view}"`);
    }
    expect(html).toContain('role="tablist"');
    expect((html.match(/<section class="view[^"]*" id="view-/gu) ?? []).length).toBe(4);
    expect(html).toContain('<section class="view is-active" id="view-graph"');
    expect(html).toContain('<section class="view" id="view-documents"');
    expect(html.indexOf('data-view="graph"')).toBeLessThan(html.indexOf('data-view="documents"'));
    expect(html.indexOf('data-view="documents"')).toBeLessThan(html.indexOf('data-view="keys"'));
    expect(html).toContain('id="tab-graph"');
    expect(html).toContain('id="tab-graph" data-view="graph" aria-controls="view-graph" aria-selected="true" tabindex="0"');
    expect(html).toContain('id="tab-documents" data-view="documents" aria-controls="view-documents" aria-selected="false" tabindex="-1"');
    expect(INSPECTOR_CLIENT_JS).toContain("activateView('graph')");
    for (const sub of ["recall", "curator", "audit"]) {
      expect(html).toContain(`id="subview-${sub}"`);
      expect(html).toContain(`data-subview="${sub}"`);
    }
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
      "/v1/scopes",
      "/v1/documents",
      "/v1/sources/git",
      "/v1/sources/git/verify",
      "/v1/sources/git/browse",
      "/v1/connectors",
      "/v1/sources/connectors",
      "/v1/graph/core",
      "/v1/graph/neighborhood",
      "/v1/graph/entity",
      "/v1/graph/build",
      "/v1/keys",
      "/v1/ingest/batch",
      "/v1/ingest/dir",
      "/v1/ingest/status",
      "/v1/work",
      "/v1/verify",
      "/v1/forget",
      "/v1/approve",
      "/v1/curator/pending",
      "/v1/watch",
      "/v1/sync/export",
      "/v1/sync/import",
      "/v1/enrich",
      "/v1/enrich/status",
      "/v1/reembed",
      "/v1/reembed/status",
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
    expect(html).toContain("Inter");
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

  test("renders the official Cortex banner logo from a bundled data URI", () => {
    const html = renderInspectorHtml({ nonce: "nonce-logo" });
    expect(html).toContain('class="brand__logo"');
    expect(html).toContain('src="data:image/png;base64,');
    expect(html).toContain('alt="Cortex"');
    expect(html).not.toContain('class="brand__logo" src="http');
  });

  test("ships zero inline handlers and one nonce-guarded inline script", () => {
    const html = renderInspectorHtml({ nonce: "nonce-inline" });
    expect(html).not.toContain("onclick=");
    expect(html).not.toContain("onload=");
    expect(html).not.toContain("onerror=");
    expect(scriptTags(html)).toHaveLength(2);
    expect(html).toContain('<script nonce="nonce-inline">');
    expect(html).toContain("bindAuthInputs");
    expect(html).toContain("bindDocuments");
    expect(html).toContain("bindGraphControls");
    expect(html).toContain("bindKeys");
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

  test("the /ui never leaks internal wave jargon", () => {
    const html = renderInspectorHtml({ nonce: "nonce-no-wave-jargon" });
    expect(html).not.toContain("Wave ");
    expect(html).not.toContain("WAVE ");
    expect(INSPECTOR_CLIENT_JS).not.toContain("Wave ");
    expect(INSPECTOR_CLIENT_JS).not.toContain("WAVE ");
    // Clean product copy replaces the internal release name.
    expect(html).toContain('title="Zero-oracle confidence router"');
    expect(html).toContain(">Evidence Engineering</h2>");
    expect(INSPECTOR_CLIENT_JS).toContain("CONFIDENCE ROUTER & TRAVERSAL");
    expect(INSPECTOR_CLIENT_JS).toContain(
      "Evidence-engineering counters are read from GET /health",
    );
    expect(html).toContain("No retrieval telemetry yet — run a recall or the audit.");
    expect(INSPECTOR_CLIENT_JS).toContain("Confidence router enabled · default τ=");
  });

  test("returning to the Documents view refreshes forge and connector state", () => {
    expect(CLIENT_CORE).toContain(
      "if (typeof loadGitConnections === 'function') loadGitConnections();",
    );
    expect(CLIENT_CORE).toContain(
      "if (typeof loadConnectorSources === 'function') loadConnectorSources();",
    );
    expect(INSPECTOR_CLIENT_JS).toContain("function loadGithubConnections()");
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
  test("keeps the legacy cluster panel wired but hidden in the calm graph view", () => {
    const html = renderInspectorHtml({ nonce: "nonce-clusters" });
    expect(html).toContain('id="cluster-panel"');
    expect(html).toContain('id="cluster-summary"');
    expect(html).toContain('id="cluster-mode-badge"');
    expect(html).toContain("renderClusterSummary");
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
  test("renders AS OF controls in the Recall Playground and keeps graph as-of host", () => {
    const html = renderInspectorHtml({ nonce: "nonce-asof" });
    const recall = ["recall-time-travel", "recall-as-of", "recall-history", "recall-asof-badge"];
    for (const id of recall) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('data-asof-target="recall"');
    expect(html).toContain('id="asof-date"');
    expect(html).toContain('id="asof-badge"');
    expect(html).toContain('id="graph-asof-results"');
    for (const preset of AS_OF_PRESET_KEYS) expect(html).toContain(`data-asof="${preset}"`);
    expect(html).toContain('type="date"');
    expect(html).toContain("Include history");
    expect(html).toContain("BI-TEMPORAL TIME TRAVEL");
  });

  test("scrubs forward asOfValid + includeHistory to /v1/recall", () => {
    expect(INSPECTOR_CLIENT_JS).toContain("asOfValid");
    expect(INSPECTOR_CLIENT_JS).toContain("includeHistory");
    expect(INSPECTOR_CLIENT_JS).toContain("payload.asOfValid = parsed");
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
    expect(INSPECTOR_CLIENT_JS).toContain("renderEvidenceMedia(data.media, node.id)");
  });
});

describe("multimodal evidence preview · media route + fallback", () => {
  /** Minimal DOM node: exactly the surface `renderEvidenceMedia` touches. */
  class FakeNode {
    tag: string;
    className = "";
    children: FakeNode[] = [];
    attributes = new Map<string, string>();
    listeners = new Map<string, Array<() => void>>();
    private text = "";

    constructor(tag: string) {
      this.tag = tag;
    }

    get textContent(): string {
      return this.text;
    }

    set textContent(value: string) {
      this.text = String(value ?? "");
      // Real DOM: assigning "" also removes every child node.
      if (this.text === "") this.children = [];
    }

    setAttribute(name: string, value: string): void {
      this.attributes.set(name, String(value));
    }

    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }

    appendChild(child: FakeNode): FakeNode {
      this.children.push(child);
      return child;
    }

    addEventListener(type: string, handler: () => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(handler);
      this.listeners.set(type, list);
    }

    dispatch(type: string): void {
      for (const handler of this.listeners.get(type) ?? []) handler();
    }
  }

  function evalMedia(): {
    renderEvidenceMedia: (media: unknown, evidenceId?: string) => FakeNode;
    mediaRouteSrc: (evidenceId: string, media: unknown) => string;
    isSafeRouteImageMime: (mime: unknown) => boolean;
  } {
    const factory = new Function(
      "document",
      "apiBase",
      "el",
      `${CLIENT_MEDIA}
      function el(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }
      return { renderEvidenceMedia: renderEvidenceMedia, mediaRouteSrc: mediaRouteSrc, isSafeRouteImageMime: isSafeRouteImageMime };`,
    );
    return factory(
      {
        createElement: (tag: string) => new FakeNode(tag),
      },
      () => "",
      undefined,
    ) as any;
  }

  function find(node: FakeNode, predicate: (candidate: FakeNode) => boolean): FakeNode | undefined {
    if (predicate(node)) return node;
    for (const child of node.children) {
      const match = find(child, predicate);
      if (match) return match;
    }
    return undefined;
  }

  test("the route allowlist serves rasters and never SVG", () => {
    expect([...ROUTE_IMAGE_MIMES]).toEqual(["image/png", "image/jpeg", "image/webp", "image/gif"]);
    const media = evalMedia();
    for (const mime of ROUTE_IMAGE_MIMES) {
      expect(media.mediaRouteSrc("ev_01ABC", { mimeType: mime })).toBe(
        "/v1/evidence/ev_01ABC/media",
      );
    }
    expect(media.mediaRouteSrc("ev_01ABC", { mimeType: "image/svg+xml" })).toBe("");
    expect(media.mediaRouteSrc("ev_01ABC", { mimeType: "text/html" })).toBe("");
    expect(media.mediaRouteSrc("", { mimeType: "image/png" })).toBe("");
  });

  test("renders an authenticated route <img>, then falls back to inline bytes, then to a notice", () => {
    const media = evalMedia();
    const sha256 = "a".repeat(64);
    const box = media.renderEvidenceMedia(
      {
        mimeType: "image/png",
        dataBase64: "iVBORw0KGgo=",
        caption: "Forklift incident, dock 3",
        sha256,
      },
      "ev_01ABC",
    );
    const img = find(box, (node) => node.tag === "img") as FakeNode;
    expect(img).toBeDefined();
    expect(img.getAttribute("src")).toBe("/v1/evidence/ev_01ABC/media");
    expect(img.getAttribute("data-media-source")).toBe("route");
    expect(img.getAttribute("alt")).toBe("Forklift incident, dock 3");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(find(box, (node) => node.textContent.includes("Forklift incident, dock 3"))).toBeDefined();
    expect(find(box, (node) => node.textContent.includes("SHA256 aaaaaaaaaaaaaaaa"))).toBeDefined();

    // A cookie-less/API-key-only tab cannot attach a header to <img>: the route
    // errors and the inline base64 becomes the source.
    img.dispatch("error");
    expect(img.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(img.getAttribute("data-media-source")).toBe("inline-fallback");

    // Both paths failed (e.g. the record was shredded between list and fetch).
    img.dispatch("error");
    const frame = find(box, (node) => node.className === "media__frame") as FakeNode;
    expect(frame.children).toHaveLength(1);
    expect(frame.children[0]?.textContent).toContain("MEDIA PREVIEW UNAVAILABLE");
  });

  test("a GIF-only route payload renders without an inline data URI", () => {
    const media = evalMedia();
    const box = media.renderEvidenceMedia(
      { mimeType: "image/gif", sha256: "b".repeat(64) },
      "ev_gif",
    );
    const img = find(box, (node) => node.tag === "img") as FakeNode;
    expect(img.getAttribute("src")).toBe("/v1/evidence/ev_gif/media");
    img.dispatch("error");
    const frame = find(box, (node) => node.className === "media__frame") as FakeNode;
    expect(frame.children[0]?.textContent).toContain("MEDIA PREVIEW UNAVAILABLE");
  });

  test("erased media renders the crypto-shredded notice without an <img>", () => {
    const media = evalMedia();
    const box = media.renderEvidenceMedia(
      { mimeType: "image/png", erased: true, sha256: "c".repeat(64) },
      "ev_shredded",
    );
    expect(find(box, (node) => node.tag === "img")).toBeUndefined();
    expect(find(box, (node) => node.textContent === "MEDIA CRYPTO-SHREDDED")).toBeDefined();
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
    expect(html).toContain("Copy proof JSON");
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

describe("API keys view", () => {
  test("mints least-privilege keys with a one-time reveal and agent snippets", () => {
    const html = renderInspectorHtml({ nonce: "nonce-keys" });
    for (const id of [
      "key-name",
      "key-role",
      "key-scope-mode",
      "key-create-btn",
      "key-reveal",
      "key-reveal-value",
      "key-reveal-copy",
      "key-reveal-dismiss",
      "snippet-tabs",
      "snippet-code",
      "snippet-copy",
      "keys-list",
      "keys-refresh",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    for (const role of ["read", "ingest", "write", "admin"]) {
      expect(html).toContain(`<option value="${role}">${role}</option>`);
    }
    expect(html).toContain("Shown once");
    expect(html).toContain("MCP · curl · SDK");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/keys");
    expect(INSPECTOR_CLIENT_JS).toContain("headers['x-api-key'] = key");
    expect(CLIENT_KEYS).toContain("loadKeys");
    expect(CLIENT_KEYS).not.toContain(".innerHTML");
  });
});

describe("advanced view preserves governance surfaces", () => {
  test("keeps recall, curator, audit and as-of ids inside view-advanced", () => {
    const html = renderInspectorHtml({ nonce: "nonce-advanced" });
    expect(html).toContain('id="api-key-input"');
    expect(html).toContain('id="curator-token-input"');
    expect(html).toContain('id="tier-badge"');
    for (const id of [
      "recall-form",
      "recall-query",
      "recall-k",
      "recall-results",
      "recall-telemetry",
      "recall-fence",
      "asof-date",
      "asof-badge",
      "curator-groups",
      "curator-refresh",
      "audit-verify-btn",
      "audit-results",
      "swarm-work",
      "swarm-watch",
      "sync-export-btn",
      "sync-import-btn",
      "sync-bundle-input",
      "sync-result",
      "sync-receipts",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    const advanced = html.slice(html.indexOf('id="view-advanced"'));
    for (const marker of ["Recall Playground", "Curator &amp; Claims", "Audit &amp; Sync"]) {
      expect(advanced).toContain(marker);
    }
  });
});

describe("Tier D enrichment UX", () => {
  test("the compact topbar carries the 3 primary counters and a More popover", () => {
    const html = renderInspectorHtml({ nonce: "nonce-tier-stats" });
    for (const id of [
      "graph-stats",
      "stat-documents",
      "stat-entities",
      "stat-relations",
      "graph-stats-more-btn",
      "graph-stats-popover",
      "stat-pop-documents",
      "stat-pop-evidence",
      "stat-pop-beliefs",
      "stat-pop-entities",
      "stat-pop-relations",
      "stat-pop-connected",
      "stat-pop-communities",
      "graph-stats-tier",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('data-stat="documents"');
    expect(html).toContain('data-stat="entities"');
    expect(html).toContain('data-stat="relations"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="graph-stats-popover"');
    expect(html).toContain("GRAPH READINESS (TIER D)");
    // No giant stats grid is left in the graph view body.
    expect(html).not.toContain('<div class="stats-strip" id="graph-stats"');
    expect(html.indexOf('id="graph-stats"')).toBeLessThan(html.indexOf('class="topbar__side"'));
  });

  test("the empty-graph CTA and the slide-over inspector are inert until used", () => {
    const html = renderInspectorHtml({ nonce: "nonce-empty-cta" });
    expect(html).toContain('id="graph-empty-cta" role="region" aria-label="Empty graph" hidden');
    expect(html).toContain('id="graph-empty-title"');
    expect(html).toContain('id="graph-empty-text"');
    expect(html).toContain('id="graph-go-documents">Upload documents →</button>');
    expect(html).toContain('id="graph-show-all-entities" hidden');
    expect(html).toContain('class="btn btn--accent" type="button" id="graph-go-documents"');
    expect(html).toContain('id="graph-inspector" data-open="false"');
    expect(html).toContain('id="graph-inspector-close"');
    expect(INSPECTOR_CLIENT_JS).toContain("activateView('documents')");
    expect(INSPECTOR_CLIENT_JS).toContain("graph-show-all-entities");
  });

  test("the Graph viewport carries a live activity strip and contextual embedding backfill buttons", () => {
    const html = renderInspectorHtml({ nonce: "nonce-graph-activity" });
    for (const id of [
      "graph-activity",
      "graph-activity-spinner",
      "graph-activity-label",
      "graph-activity-track",
      "graph-activity-fill",
      "graph-reembed-btn",
      "docs-reembed-btn",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain(
      'class="graph-activity" id="graph-activity" role="status" aria-live="polite" hidden',
    );
    expect(html).toContain('id="graph-reembed-btn" data-requires-write="self" hidden>Backfill embeddings</button>');
    expect(html).toContain('id="docs-reembed-btn" data-requires-write="self" hidden>Backfill embeddings</button>');
    // Rebuild and the backfill actions are writes: read-only keys never see them.
    expect(html).toContain('id="graph-rebuild-btn" data-requires-write="true"');
    // The strip sits under the HUD, inside the canvas wrap, above the CTA.
    const hud = html.indexOf('class="graph-hud"');
    const activity = html.indexOf('id="graph-activity"');
    const cta = html.indexOf('id="graph-empty-cta"');
    expect(hud).toBeGreaterThan(-1);
    expect(activity).toBeGreaterThan(hud);
    expect(activity).toBeLessThan(cta);
    expect(html).toContain("connect a Git repository or connector");
    expect(INSPECTOR_CLIENT_JS).toContain("renderGraphActivityProgress");
    expect(INSPECTOR_CLIENT_JS).toContain("publishReembedProgress");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/reembed/status?scope=");
    // Zero duplicate ids in the rendered document.
    const seen = new Set<string>();
    for (const match of html.matchAll(/\sid="([^"]+)"/gu)) {
      const id = match[1] ?? "";
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
    expect(seen.size).toBeGreaterThan(100);
  });

  test("the Documents view is library-first: sources strip, collapsible tabs, table above the fold", () => {
    const html = renderInspectorHtml({ nonce: "nonce-docs-library-first" });
    for (const id of [
      "docs-add-source-btn",
      "docs-sources-strip",
      "docs-chip-upload",
      "docs-chip-git",
      "docs-chip-git-count",
      "docs-chip-connectors",
      "docs-chip-conn-count",
      "docs-sources-panel",
      "docs-tab-upload",
      "docs-tab-git",
      "docs-tab-connectors",
      "docs-pane-upload",
      "docs-pane-git",
      "docs-pane-connectors",
      "docs-sources-close",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    // The panel starts collapsed so a populated library is immediately visible.
    expect(html).toMatch(/id="docs-sources-panel"[^>]*hidden/u);
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-controls="docs-pane-upload"');
    expect(html).toContain('aria-controls="docs-pane-git"');
    expect(html).toContain('aria-controls="docs-pane-connectors"');
    expect(html).toContain('id="docs-tab-upload"');
    expect(html).toMatch(/id="docs-tab-upload"[^>]*aria-selected="true"/u);
    expect(html).toMatch(/id="docs-tab-git"[^>]*aria-selected="false"/u);
    // Inactive panes start hidden; the default tab is Upload files.
    expect(html).toMatch(/id="docs-pane-git"[^>]*hidden/u);
    expect(html).toMatch(/id="docs-pane-connectors"[^>]*hidden/u);
    expect(html).not.toMatch(/id="docs-pane-upload"[^>]*hidden/u);
    // Chips launch the matching tab.
    expect(html).toContain('id="docs-chip-upload" data-source-tab="upload"');
    expect(html).toContain('id="docs-chip-git" data-source-tab="git"');
    expect(html).toContain('id="docs-chip-connectors" data-source-tab="connectors"');
    // Order: header → strip → collapsed sources panel → ingested documents.
    const addSource = html.indexOf('id="docs-add-source-btn"');
    const strip = html.indexOf('id="docs-sources-strip"');
    const panel = html.indexOf('id="docs-sources-panel"');
    const table = html.indexOf('id="docs-table-host"');
    expect(addSource).toBeGreaterThan(-1);
    expect(strip).toBeGreaterThan(addSource);
    expect(panel).toBeGreaterThan(strip);
    expect(table).toBeGreaterThan(panel);
    // The existing Upload / Git / Connector surfaces survived the move intact.
    expect(html).toContain('id="doc-drop"');
    expect(html).toContain('id="gh-repo-url"');
    expect(html).toContain('id="connectors-panel"');
    expect(INSPECTOR_CLIENT_JS).toContain("docOpenSourcesPanel");
    expect(INSPECTOR_CLIENT_JS).toContain("docCloseSourcesPanel");
    expect(INSPECTOR_CLIENT_JS).toContain("docBindSourcesPanel");
    expect(INSPECTOR_CLIENT_JS).toContain("docSetSourceTab");
    expect(INSPECTOR_CLIENT_JS).toContain("docs-chip-git-count");
    expect(INSPECTOR_CLIENT_JS).toContain("docs-chip-conn-count");
  });

  test("the Documents view ships a Tier D coverage banner, tier filter and gap action", () => {
    const html = renderInspectorHtml({ nonce: "nonce-docs-coverage" });
    for (const id of [
      "docs-coverage-banner",
      "docs-coverage-title",
      "docs-coverage-bar",
      "docs-coverage-bar-fill",
      "docs-close-gaps-btn",
      "docs-tier-filter",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    // Slim strip: compact static corpus status, no technical paragraph.
    expect(html).toContain('id="docs-coverage-hint"');
    const coverageStart = html.indexOf('id="docs-coverage-banner"');
    const coverageEnd = html.indexOf('id="docs-search"');
    const coverageMarkup = html.slice(coverageStart, coverageEnd);
    expect(coverageMarkup).not.toContain("Tier A–C indexing");
    expect(coverageMarkup).not.toContain("Tier D runs parallel LLM extraction");
    expect(coverageMarkup).not.toContain("coverage-banner__note");
    for (const value of ["all", "unenriched", "tier_d", "partial", "embedded", "basic", "skipped_low_signal"]) {
      expect(html).toContain(`<option value="${value}">`);
    }
    expect(INSPECTOR_CLIENT_JS).toContain("docTierPill");
    expect(INSPECTOR_CLIENT_JS).toContain("renderDocsCoverage");
    expect(INSPECTOR_CLIENT_JS).toContain("loadDocsCoverage");
    expect(INSPECTOR_CLIENT_JS).toContain("renderDocsCoverageProgress");
    expect(INSPECTOR_CLIENT_JS).toContain("&enrichment=");
    expect(INSPECTOR_CLIENT_JS).toContain("'PARTIAL '");
    expect(INSPECTOR_CLIENT_JS).toContain("CORTEX_INGEST_MODEL to enable Tier D LLM enrichment");
  });

  test("the Documents view ships a multi-forge Git panel with scope hints, browse and abort", () => {
    const html = renderInspectorHtml({ nonce: "nonce-docs-git" });
    for (const id of [
      "gh-vendor",
      "gh-base-url-wrap",
      "gh-base-url",
      "gh-scope-hint",
      "gh-repo-url",
      "gh-branch",
      "gh-globs",
      "gh-token",
      "gh-interval",
      "gh-wiki-enabled",
      "gh-verify-btn",
      "gh-verify-status",
      "gh-browse-btn",
      "gh-browse-list",
      "gh-error-notice",
      "gh-connect-btn",
      "gh-list",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("Git repositories (GitHub · GitLab · Gitea)");
    for (const vendor of ["github", "gitlab", "gitea"]) {
      expect(html).toContain(`<option value="${vendor}">`);
    }
    expect(html).toContain("Instance URL (optional)");
    expect(html).toContain('placeholder="Auto (default branch)"');
    expect(html).toContain("Include wiki");
    expect(html).toContain("Test token");
    expect(html).toContain("Browse repos");
    // Source filter gains the new forges and the first connector plugin.
    for (const source of ["gitlab", "gitea", "paperless-ngx"]) {
      expect(html).toContain(`<option value="${source}">`);
    }
    for (const fragment of [
      "DOC_GIT_SCOPE_HINTS",
      "docGitVendor",
      "docSyncGitVendorUi",
      "docExplainGitError",
      "docPickGitRepo",
      "docAbortGit",
      "Token accepted",
      "Raw provider response",
      "/v1/sources/git/verify",
      "/v1/sources/git/browse",
      "'/abort'",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(fragment);
    }
    // Least-privilege tokens that cannot read /user are still accepted.
    expect(INSPECTOR_CLIENT_JS).toContain("data.login ? ' · ' + String(data.login) : ''");
  });

  test("the Documents view ships a schema-driven connectors panel", () => {
    const html = renderInspectorHtml({ nonce: "nonce-docs-connectors" });
    for (const id of [
      "connectors-panel",
      "conn-plugin",
      "conn-plugin-desc",
      "conn-name",
      "conn-interval",
      "conn-fields",
      "conn-verify-btn",
      "conn-verify-status",
      "conn-connect-btn",
      "conn-list",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("Connectors (Paperless-ngx &amp; Plugins)");
    for (const fragment of [
      "/v1/connectors",
      "/v1/sources/connectors",
      "loadConnectorPlugins",
      "loadConnectorSources",
      "connRenderFields",
      "connCollect",
      "connVerify",
      "connConnect",
      "connAbort",
      "configSchema",
      "type === 'secret' ? 'password'",
      "type === 'boolean' ? 'checkbox' : 'text'",
      "value.split(',')",
      "Connectors unavailable on this daemon",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(fragment);
    }
  });

  test("plain-language forge errors name the exact minimum scopes and keep raw detail", () => {
    const docs = evalClientModule<{
      docExplainGitError(raw: unknown): { title: string; fix: string; raw: string };
    }>(CLIENT_DOCUMENTS, ["docExplainGitError"]);

    const granular = docs.docExplainGitError(
      '{"message":"403 insufficient_granular_scope"}',
    );
    expect(granular.title.toLowerCase()).toContain("scope");
    expect(granular.fix).toContain("read_api + read_repository");
    expect(granular.fix).toContain("read_user is not needed");
    expect(granular.fix).toContain("Code: Download");
    expect(granular.raw).toContain("insufficient_granular_scope");

    const rejected = docs.docExplainGitError("HTTP 401 Bad credentials");
    expect(rejected.title).toContain("rejected");

    const hidden = docs.docExplainGitError("404 repository not found");
    expect(hidden.title.toLowerCase()).toContain("not found");

    const offline = docs.docExplainGitError("could not resolve host git.example.org");
    expect(offline.title.toLowerCase()).toContain("unreachable");

    // The operator-facing notice expands raw provider text via createElement.
    expect(CLIENT_DOCUMENTS).not.toContain(".innerHTML");
    expect(CLIENT_DOCUMENTS).toContain("'Raw provider response'");
    expect(CLIENT_DOCUMENTS).toContain("el('details', 'details notice__raw')");
    expect(CLIENT_DOCUMENTS).toContain("el('pre', 'notice__pre'");
  });

  test("Close Tier D gaps and per-row Enrich post the documented /v1/enrich body", async () => {
    interface FetchCall {
      url: string;
      init: { method?: string; body?: unknown };
    }
    const calls: FetchCall[] = [];
    const savedDocument = (globalThis as { document?: unknown }).document;
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    (globalThis as { document?: unknown }).document = {
      getElementById: () => null,
      addEventListener: () => undefined,
    };
    (globalThis as { window?: unknown }).window = {
      sessionStorage: { getItem: () => null, setItem: () => undefined },
      setTimeout: () => 0,
      clearTimeout: () => undefined,
      devicePixelRatio: 1,
    };
    globalThis.fetch = (async (url: string, init: { method?: string; body?: unknown }) => {
      calls.push({ url: String(url), init });
      const body = String(url).includes("/v1/enrich/status")
        ? '{"status":"running","progress":{"phase":"extract","processedChunks":1,"totalChunks":2}}'
        : '{"jobId":"job-1","status":"running"}';
      return { ok: true, status: 200, text: async () => body };
    }) as unknown as typeof fetch;
    try {
      const api = new Function(
        `return ${CLIENT_CORE.trim()}\n${CLIENT_DOCUMENTS}\nreturn { state: state, docStartGapEnrichment: docStartGapEnrichment, docStartDocEnrichment: docStartDocEnrichment };\n})();`,
      )() as {
        state: Record<string, unknown>;
        docStartGapEnrichment: () => void;
        docStartDocEnrichment: (doc: unknown) => void;
      };
      api.state.capabilities = { llm: { active: true } };

      api.docStartGapEnrichment();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(calls[0]?.url).toBe("/v1/enrich");
      expect(calls[0]?.init.method).toBe("POST");
      expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
        scopeId: "scope:private",
        concurrency: 2,
        retireAutoScaffolding: true,
      });

      api.docStartDocEnrichment({ sourceUri: "upload://notes.md" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const second = calls.filter((call) => call.url === "/v1/enrich")[1];
      expect(JSON.parse(String(second?.init.body))).toEqual({
        scopeId: "scope:private",
        concurrency: 2,
        retireAutoScaffolding: true,
        sourceUri: "upload://notes.md",
      });
      // Polling goes through the status route with the job id it was given.
      expect(calls.some((call) => call.url.startsWith("/v1/enrich/status?jobId="))).toBe(true);
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { document?: unknown }).document = savedDocument;
      (globalThis as { window?: unknown }).window = savedWindow;
    }
  });

  test("coverage maths stays honest about gaps, completion and unknown fields", () => {
    const docs = evalClientModule<{
      docTierStatus: (doc: unknown) => string;
      docCoverageNumbers: (coverage: unknown) => Record<string, number | boolean>;
    }>(CLIENT_DOCUMENTS, ["docTierStatus", "docCoverageNumbers"]);

    expect(docs.docTierStatus({ enrichmentStatus: "tier_d" })).toBe("tier_d");
    expect(docs.docTierStatus({ enrichmentStatus: "PARTIAL" })).toBe("partial");
    expect(docs.docTierStatus({ enrichmentStatus: "embedded" })).toBe("embedded");
    expect(docs.docTierStatus({ enrichmentStatus: "basic" })).toBe("basic");
    expect(docs.docTierStatus({})).toBe("unknown");
    expect(docs.docTierStatus(null)).toBe("unknown");

    const gaps = docs.docCoverageNumbers({
      totalDocuments: 10,
      tierDDocuments: 4,
      partialDocuments: 1,
      embeddedDocuments: 3,
      basicDocuments: 2,
      unenrichedDocuments: 6,
      totalChunks: 40,
      enrichedChunks: 16,
      graphComplete: false,
    });
    expect(gaps.total).toBe(10);
    expect(gaps.tierD).toBe(4);
    expect(gaps.unenriched).toBe(6);
    // Coverage counts enriched + partial docs; skipped_low_signal is terminal.
    expect(gaps.enriched).toBe(5);
    expect(gaps.percent).toBe(50);
    expect(gaps.graphComplete).toBe(false);

    const skipped = docs.docCoverageNumbers({
      totalDocuments: 10,
      tierDDocuments: 0,
      embeddedDocuments: 3,
      basicDocuments: 1,
      skippedLowSignalDocuments: 6,
      unenrichedDocuments: 4,
      skippedLowSignalChunks: 30,
      totalChunks: 40,
      enrichedChunks: 0,
      graphComplete: false,
    });
    expect(skipped.skippedDocs).toBe(6);
    expect(skipped.skippedChunks).toBe(30);
    expect(skipped.covered).toBe(6);
    expect(skipped.unenriched).toBe(4);
    expect(skipped.percent).toBe(60);

    const complete = docs.docCoverageNumbers({
      totalDocuments: 2,
      tierDDocuments: 2,
      unenrichedDocuments: 0,
      totalChunks: 8,
      enrichedChunks: 8,
      graphComplete: true,
    });
    expect(complete.unenriched).toBe(0);
    expect(complete.percent).toBe(100);
    expect(complete.graphComplete).toBe(true);

    // A daemon that omits unenrichedDocuments still gets an honest gap count.
    const derived = docs.docCoverageNumbers({ totalDocuments: 5, tierDDocuments: 3 });
    expect(derived.unenriched).toBe(2);
    expect(derived.covered).toBe(3);
  });
});

describe("client core helpers", () => {
  function installFakeDom(elements: Record<string, unknown> = {}): () => void {
    const global = globalThis as { document?: unknown };
    const saved = global.document;
    global.document = {
      getElementById: (id: string) => (elements[id] as unknown) ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({
        appendChild() {},
        removeChild() {},
        setAttribute() {},
        className: "",
        textContent: "",
        style: {},
      }),
    };
    return () => {
      global.document = saved;
    };
  }

  function evalCore<T>(names: string[]): T {
    const picks = names.map((name) => `${name}: ${name}`).join(", ");
    const body = `return ${CLIENT_CORE.trim()}\n  return { ${picks} };\n})();`;
    return new Function(body)() as T;
  }

  test("state defaults to graph/recall with empty caches", () => {
    const restore = installFakeDom();
    try {
      const core = evalCore<{
        state: Record<string, unknown>;
      }>(["state"]);
      expect(core.state.view).toBe("graph");
      expect(core.state.subview).toBe("recall");
      expect(core.state.coreGraph).toBeNull();
      expect(core.state.graph).toBeNull();
      expect(core.state.scopes).toEqual([]);
    } finally {
      restore();
    }
  });

  test("pure formatting helpers stay honest about empty values", () => {
    const restore = installFakeDom();
    try {
      const core = evalCore<{
        formatBytes: (bytes: unknown) => string;
        formatUptime: (ms: unknown) => string;
        shortId: (id: unknown) => string;
        enc: (value: unknown) => string;
        formatTime: (ms: unknown) => string;
      }>(["formatBytes", "formatUptime", "shortId", "enc", "formatTime"]);
      expect(core.formatBytes(0)).toBe("0 B");
      expect(core.formatBytes(1536)).toBe("1.5 KB");
      expect(core.formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
      expect(core.formatUptime(61_000)).toBe("1m 01s");
      expect(core.formatUptime(-1)).toBe("—");
      expect(core.shortId("")).toBe("");
      expect(core.shortId("a".repeat(40)).length).toBeLessThan(20);
      expect(core.enc("a b")).toBe("a%20b");
      expect(core.formatTime(null)).toBe("—");
    } finally {
      restore();
    }
  });

  test("request sends the api key always and the curator token only on demand", async () => {
    const restore = installFakeDom({
      "api-key-input": { value: "cortex_ro_live" },
      "curator-token-input": { value: "curator-secret" },
    });
    const calls: Array<{ url: string; init: Record<string, unknown> }> = [];
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: Record<string, unknown>) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => "{}" };
    }) as unknown as typeof fetch;
    try {
      const core = evalCore<{
        request: (path: string, options?: Record<string, unknown>) => Promise<unknown>;
      }>(["request"]);
      await core.request("/v1/keys/1", { method: "DELETE" });
      const first = calls[0]!;
      const firstHeaders = first.init.headers as Record<string, string>;
      expect(first.url).toBe("/v1/keys/1");
      expect(first.init.method).toBe("DELETE");
      expect(firstHeaders["x-api-key"]).toBe("cortex_ro_live");
      expect(firstHeaders["x-curator-token"]).toBeUndefined();

      await core.request("/v1/approve", { body: { beliefId: "b1" }, curator: true });
      const second = calls[1]!;
      const secondHeaders = second.init.headers as Record<string, string>;
      expect(second.init.method).toBe("POST");
      expect(secondHeaders["x-curator-token"]).toBe("curator-secret");
      expect(second.init.body).toBe('{"beliefId":"b1"}');
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  test("confirmAction resolves a boolean through the shared dialog", async () => {
    const restore = installFakeDom();
    try {
      const core = evalCore<{
        confirmAction: (title: string, lines: string[], ok: string) => Promise<boolean>;
      }>(["confirmAction"]);
      const result = core.confirmAction("Delete?", ["one"], "Delete");
      expect(result).toBeInstanceOf(Promise);
      expect(await result).toBe(true);
    } finally {
      restore();
    }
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

  test("every composed client module avoids innerHTML assignments", () => {
    for (const source of [
      CLIENT_CORE,
      CLIENT_ASOF,
      CLIENT_MEDIA,
      CLIENT_OKF,
      CLIENT_DOCUMENTS,
      CLIENT_GRAPH,
      CLIENT_KEYS,
      CLIENT_PROVENANCE,
      CLIENT_CURATOR,
      CLIENT_RECALL,
      CLIENT_AUDIT,
      CLIENT_GOVERNANCE,
    ]) {
      expect(source).not.toContain(".innerHTML");
    }
  });
});

describe("3-light stack indicator", () => {
  test("renders the compact lights and a hidden enrichment drawer", () => {
    const html = renderInspectorHtml({ nonce: "nonce-stack" });
    expect(html).toContain('class="stack-lights"');
    expect(html).toContain('id="stack-lights"');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="stack-drawer"');
    for (const id of [
      "light-rerank",
      "light-rerank-mode",
      "light-embeddings",
      "light-llm",
      "light-llm-mode",
      "stack-drawer",
      "stack-tier-title",
      "stack-models-summary",
      "stack-enrich-concurrency",
      "stack-job-status",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('<span class="light" id="light-rerank" data-active="false">');
    expect(html).toContain('<span class="light" id="light-embeddings" data-active="false">');
    expect(html).toContain('<span class="light" id="light-llm" data-active="false">');
    expect(html).toContain('<div class="stack-drawer" id="stack-drawer" aria-label="Stack and enrichment capabilities" hidden>');
    expect(html).toContain('id="stack-enrich-concurrency"');
    expect(html).toContain('type="number"');
    expect(html).toContain(">Workers<");
    // The Graph and Documents views own the CTAs now: the drawer must not
    // repeat them.
    const drawer = html.slice(html.indexOf('id="stack-drawer"'), html.indexOf('<main id="main"'));
    expect(drawer).not.toContain('id="stack-reembed-btn"');
    expect(drawer).not.toContain('id="stack-enrich-btn"');
    expect(drawer).not.toContain("Backfill embeddings");
    expect(drawer).not.toContain("Enrich graph with LLM");
    expect(drawer).toContain("Rerank: — · Embeddings: — · LLM: —");
    expect(html.indexOf('id="stack-drawer"')).toBeGreaterThan(html.indexOf("</header>"));
    expect(html.indexOf('id="stack-drawer"')).toBeLessThan(html.indexOf('<main id="main"'));
    expect(html).not.toContain("innerHTML");
  });

  test("the lights start grey and the drawer is hidden by default", () => {
    const html = renderInspectorHtml({ nonce: "nonce-stack-grey" });
    expect(html).toContain('data-active="false"');
    expect((html.match(/class="light" id="light-[a-z]+" data-active="false"/gu) ?? []).length).toBe(3);
    expect(html).toContain('id="light-rerank-mode">Off<');
    expect(html).toContain('id="light-llm-mode" hidden');
  });
});

describe("stack capability lights", () => {
  interface FakeElement {
    attrs: Record<string, string>;
    textContent: string;
    hidden: boolean;
    title: string;
    disabled: boolean;
    value: string;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    addEventListener(name: string, handler: () => void): void;
  }

  function fakeElement(): FakeElement {
    return {
      attrs: {},
      textContent: "",
      hidden: false,
      title: "",
      disabled: false,
      value: "",
      setAttribute(name: string, value: string) {
        this.attrs[name] = String(value);
      },
      removeAttribute(name: string) {
        delete this.attrs[name];
      },
      addEventListener() {},
    };
  }

  function installDom(elements: Record<string, FakeElement>): () => void {
    const global = globalThis as { document?: unknown };
    const saved = global.document;
    global.document = {
      getElementById: (id: string) => elements[id] ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      activeElement: null,
      createElement: () => fakeElement(),
    };
    return () => {
      global.document = saved;
    };
  }

  function evalCore<T>(names: string[]): T {
    const picks = names.map((name) => `${name}: ${name}`).join(", ");
    const body = `return ${CLIENT_CORE.trim()}\n  return { ${picks} };\n})();`;
    return new Function(body)() as T;
  }

  function stackDom(): Record<string, FakeElement> {
    const dom: Record<string, FakeElement> = {};
    for (const id of [
      "light-rerank",
      "light-rerank-mode",
      "light-embeddings",
      "light-llm",
      "light-llm-mode",
      "stack-tier-title",
      "stack-models-summary",
      "stack-enrich-concurrency",
    ]) {
      dom[id] = fakeElement();
    }
    return dom;
  }

  test("reads the /health capabilities contract into three lights", () => {
    const restore = installDom(stackDom());
    try {
      const core = evalCore<{
        capabilitySnapshot: (payload: unknown) => {
          tier: string;
          rerank: { active: boolean; mode: string };
          embeddings: { active: boolean };
          llm: { active: boolean; concurrency: number };
        };
        stackTierTitle: (snapshot: unknown) => string;
        stackConcurrencyTag: (value: unknown) => string;
      }>(["capabilitySnapshot", "stackTierTitle", "stackConcurrencyTag"]);

      const full = core.capabilitySnapshot({
        capabilities: {
          rerank: { on: true, kind: "gpu", model: "bge-reranker-v2" },
          embeddings: { on: true, kind: "remote" },
          llmGraph: { on: true, concurrency: 32 },
          tier: "D",
        },
      });
      expect(full.tier).toBe("D");
      expect(full.rerank.active).toBe(true);
      expect(full.rerank.mode).toBe("gpu");
      expect(full.embeddings.active).toBe(true);
      expect(full.llm.active).toBe(true);
      expect(full.llm.concurrency).toBe(32);
      expect(core.stackTierTitle(full)).toBe(
        "Full Stack · GPU Rerank + Neural Embeddings + LLM Graph (32x)",
      );
      expect(core.stackConcurrencyTag(32)).toBe("32x");

      const cpu = core.capabilitySnapshot({
        capabilities: {
          rerank: { on: true, kind: "cpu", model: "cpu" },
          embeddings: { on: false, kind: "off" },
          llmGraph: { on: false },
        },
      });
      expect(cpu.rerank.mode).toBe("cpu");
      expect(cpu.embeddings.active).toBe(false);
      expect(cpu.llm.active).toBe(false);
      expect(core.stackTierTitle(cpu)).toBe("Basic · CPU Rerank");

      const improved = core.capabilitySnapshot({
        capabilities: {
          rerank: { on: true, kind: "gpu" },
          embeddings: { on: false },
          llmGraph: { on: false },
          tier: "B",
        },
      });
      expect(core.stackTierTitle(improved)).toBe("Improved · GPU Rerank");

      // The daemon's StackCapabilities shape (reranker / llmIngestion / named tier).
      const serverShape = core.capabilitySnapshot({
        capabilities: {
          tier: "full",
          tierLabel: "Full Stack",
          reranker: { active: true, mode: "gpu", model: "bge-reranker-v2" },
          embeddings: { active: true, mode: "remote", model: "text-embedding-3-small", concurrency: 4 },
          llmIngestion: { active: true, model: "qwen2.5-7b", concurrency: 8, autoEnrich: true },
        },
      });
      expect(serverShape.tier).toBe("FULL");
      expect(serverShape.rerank.active).toBe(true);
      expect(serverShape.rerank.mode).toBe("gpu");
      expect(serverShape.embeddings.active).toBe(true);
      expect(serverShape.llm.active).toBe(true);
      expect(serverShape.llm.concurrency).toBe(8);
      expect(core.stackTierTitle(serverShape)).toBe(
        "Full Stack · GPU Rerank + Neural Embeddings + LLM Graph (8x)",
      );

      const serverOff = core.capabilitySnapshot({
        capabilities: {
          tier: "basic",
          reranker: { active: true, mode: "cpu", model: "cortex-rerank-cpu@1" },
          embeddings: { active: false, mode: "hash", model: null, concurrency: 2 },
          llmIngestion: { active: false, model: null, concurrency: 2, autoEnrich: false },
        },
      });
      expect(serverOff.tier).toBe("BASIC");
      expect(serverOff.rerank.mode).toBe("cpu");
      expect(serverOff.embeddings.active).toBe(false);
      expect(serverOff.llm.active).toBe(false);
      expect(core.stackTierTitle(serverOff)).toBe("Basic · CPU Rerank");
    } finally {
      restore();
    }
  });

  test("falls back to /health.models only when capabilities are absent", () => {
    const restore = installDom(stackDom());
    try {
      const core = evalCore<{
        capabilitySnapshot: (payload: unknown) => {
          rerank: { active: boolean; mode: string };
          embeddings: { active: boolean };
          llm: { active: boolean };
        };
      }>(["capabilitySnapshot"]);

      const legacy = core.capabilitySnapshot({
        models: {
          reranker: "cpu",
          embedder: "text-embedding-3-small",
          ingestModel: "qwen2.5-7b",
        },
      });
      expect(legacy.rerank.active).toBe(true);
      expect(legacy.rerank.mode).toBe("cpu");
      expect(legacy.embeddings.active).toBe(true);
      expect(legacy.llm.active).toBe(true);

      const tierA = core.capabilitySnapshot({
        models: { reranker: "cpu", embedder: "cortex-ngram-hash-v2@256" },
      });
      expect(tierA.rerank.mode).toBe("cpu");
      expect(tierA.embeddings.active).toBe(false);
      expect(tierA.llm.active).toBe(false);

      const explicitOff = core.capabilitySnapshot({
        capabilities: { rerank: { on: false, model: "cpu" } },
        models: { reranker: "cpu" },
      });
      expect(explicitOff.rerank.active).toBe(false);
      expect(explicitOff.rerank.mode).toBe("off");
    } finally {
      restore();
    }
  });

  test("renders green active lights, mode tags and a read-only model summary", () => {
    const dom = stackDom();
    const restore = installDom(dom);
    try {
      const core = evalCore<{
        renderStackLights: (snapshot: unknown) => unknown;
        stackModelsSummary: (snapshot: unknown) => string;
        stackRerankTag: (mode: unknown) => string;
        formatEnrichProgress: (data: unknown) => string;
        formatReembedProgress: (data: unknown) => string;
      }>(["renderStackLights", "stackModelsSummary", "stackRerankTag", "formatEnrichProgress", "formatReembedProgress"]);

      const snapshot = {
        tier: "D",
        rerank: { active: true, mode: "gpu", model: "bge" },
        embeddings: { active: true, model: "text-embedding-3-small", backfillRunning: false },
        llm: { active: true, model: "qwen2.5-7b", concurrency: 32, enrich: null },
      };
      core.renderStackLights(snapshot);
      expect(dom["light-rerank"]?.attrs["data-active"]).toBe("true");
      expect(dom["light-rerank-mode"]?.textContent).toBe("GPU");
      expect(dom["light-embeddings"]?.attrs["data-active"]).toBe("true");
      expect(dom["light-llm"]?.attrs["data-active"]).toBe("true");
      expect(dom["light-llm-mode"]?.textContent).toBe("32x");
      expect(dom["light-llm-mode"]?.hidden).toBe(false);
      expect(dom["stack-tier-title"]?.textContent).toBe(
        "Full Stack · GPU Rerank + Neural Embeddings + LLM Graph (32x)",
      );
      expect(dom["stack-enrich-concurrency"]?.value).toBe("32");
      // Clicking the lights is a diagnostic read: which model answers what.
      expect(dom["stack-models-summary"]?.textContent).toBe(
        "Rerank: bge · Embeddings: text-embedding-3-small · LLM: qwen2.5-7b",
      );

      core.renderStackLights({
        tier: "",
        rerank: { active: true, mode: "cpu", model: "cpu" },
        embeddings: { active: false, model: "", backfillRunning: false },
        llm: { active: false, model: "", concurrency: 0, enrich: null },
      });
      expect(dom["light-rerank-mode"]?.textContent).toBe("CPU");
      expect(dom["light-embeddings"]?.attrs["data-active"]).toBe("false");
      expect(dom["light-llm"]?.attrs["data-active"]).toBe("false");
      expect(dom["light-llm-mode"]?.hidden).toBe(true);
      expect(dom["stack-models-summary"]?.textContent).toBe("Rerank: cpu · Embeddings: off · LLM: off");

      expect(
        core.formatEnrichProgress({
          phase: "extract",
          done: 140,
          total: 620,
          entities: 412,
          relations: 890,
          beliefs: 95,
        }),
      ).toBe("Extracting chunks · 140/620 · +412 entities · +890 relations · +95 beliefs");
      expect(core.formatReembedProgress({ state: "running", done: 120, total: 400, skipped: 3, errors: 1 })).toBe(
        "Embedding evidence · 120/400 · skipped 3 · errors 1",
      );
      expect(
        core.formatEnrichProgress({
          success: true,
          status: "running",
          progress: {
            phase: "extracting",
            processedChunks: 140,
            totalChunks: 620,
            entitiesUpserted: 412,
            relationsUpserted: 890,
            beliefsAsserted: 95,
          },
        }),
      ).toBe("Extracting chunks · 140/620 · +412 entities · +890 relations · +95 beliefs");
      expect(
        core.formatReembedProgress({
          success: true,
          status: "running",
          progress: { total: 400, processed: 122, embedded: 120, skipped: 1, failed: 1 },
        }),
      ).toBe("Embedding evidence · 120/400 · skipped 1 · errors 1");
      expect(
        core.formatEnrichProgress({ status: "running", progress: { phase: "consolidating" } }),
      ).toBe("Resolving aliases");
      expect(
        core.formatEnrichProgress({ status: "running", progress: { phase: "communities" } }),
      ).toBe("Summarising communities");
    } finally {
      restore();
    }
  });

  test("drives both enrichment jobs through their status routes", () => {
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/reembed'");
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/reembed/status?jobId='");
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/enrich'");
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/enrich/status?jobId='");
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/enrich/status?scope='");
    expect(INSPECTOR_CLIENT_JS).toContain("state.coreGraph = null");
    expect(INSPECTOR_CLIENT_JS).toContain("bindStackControls");
    expect(INSPECTOR_CLIENT_JS).toContain("stack-enrich-concurrency");
    expect(INSPECTOR_CLIENT_JS).toContain("1500");
    expect(INSPECTOR_CLIENT_JS).toContain("capabilitySnapshot");
    expect(INSPECTOR_CLIENT_JS).toContain("renderStackLights");
    expect(INSPECTOR_CLIENT_JS).not.toContain("innerHTML");
  });
});

describe("enriched entity & relation display", () => {
  const graph = evalClientModule<{
    graphNewGraph: (stats: unknown) => {
      nodes: Array<Record<string, unknown>>;
      links: Array<Record<string, unknown>>;
      nodeById: Record<string, Record<string, unknown>>;
      edgeKeys: Record<string, boolean>;
    };
    graphAddNode: (g: unknown, spec: unknown) => Record<string, unknown> | null;
    graphAddEdge: (g: unknown, spec: unknown) => boolean;
    graphKindPillText: (kind: unknown) => string;
    graphDescriptionText: (value: unknown) => string;
    graphAliasLine: (aliases: unknown) => string;
    graphPredicateLabel: (predicate: unknown) => string;
    graphNeighborLabel: (entry: unknown) => string;
    graphNeighbors: (
      g: unknown,
      node: unknown,
    ) => Array<{ node: Record<string, unknown>; predicate?: string; description?: string; direction: string }>;
  }>(CLIENT_GRAPH, [
    "graphNewGraph",
    "graphAddNode",
    "graphAddEdge",
    "graphKindPillText",
    "graphDescriptionText",
    "graphAliasLine",
    "graphPredicateLabel",
    "graphNeighborLabel",
    "graphNeighbors",
  ]);

  test("shows a kind pill only for real typed entities", () => {
    expect(graph.graphKindPillText("Person")).toBe("Person");
    expect(graph.graphKindPillText("Organization")).toBe("Organization");
    expect(graph.graphKindPillText("auto")).toBe("");
    expect(graph.graphKindPillText("ENTITY")).toBe("");
    expect(graph.graphKindPillText("")).toBe("");
    expect(graph.graphKindPillText(null)).toBe("");
  });

  test("renders descriptions and an aliases line, never markup", () => {
    expect(graph.graphDescriptionText("  A digital art museum.  ")).toBe("A digital art museum.");
    expect(graph.graphDescriptionText("")).toBe("");
    expect(graph.graphDescriptionText(null)).toBe("");
    expect(graph.graphAliasLine(["MOCA", "M○C△"])).toBe("Also known as: MOCA, M○C△");
    expect(graph.graphAliasLine('["MOCA","Museum of Crypto Art"]')).toBe(
      "Also known as: MOCA, Museum of Crypto Art",
    );
    expect(graph.graphAliasLine([])).toBe("");
    expect(graph.graphAliasLine(null)).toBe("");
  });

  test("only surfaces directed predicates, never plain co-occurrence", () => {
    expect(graph.graphPredicateLabel("FOUNDED")).toBe("FOUNDED");
    expect(graph.graphPredicateLabel("COLLECTED")).toBe("COLLECTED");
    expect(graph.graphPredicateLabel("co_occurs")).toBe("");
    expect(graph.graphPredicateLabel("relation")).toBe("");
    expect(graph.graphPredicateLabel("")).toBe("");
    expect(graph.graphNeighborLabel({
      node: { id: "e1", name: "Colborn Bell", degree: 4 },
      predicate: "FOUNDED",
      weight: 2,
      direction: "out",
    })).toBe("FOUNDED · Colborn Bell · w2 · 4 links");
    expect(graph.graphNeighborLabel({
      node: { id: "e2", name: "Museum of Crypto Art", degree: 2 },
      predicate: "COLLECTED",
      weight: 1,
      direction: "in",
    })).toBe("Museum of Crypto Art · COLLECTED · w1 · 2 links");
    expect(graph.graphNeighborLabel({
      node: { id: "e3", name: "Untyped", degree: 1 },
      predicate: "co_occurs",
      weight: 1,
      direction: "out",
    })).toBe("Untyped · w1 · 1 links");
  });

  test("keeps description, aliases and edge descriptions on the view model", () => {
    const g = graph.graphNewGraph({});
    graph.graphAddNode(g, {
      id: "e1",
      name: "Museum of Crypto Art",
      kind: "Organization",
      description: "A digital art museum.",
      aliases: ["MOCA", "M○C△"],
    });
    graph.graphAddNode(g, { id: "e2", name: "Colborn Bell", kind: "Person" });
    graph.graphAddEdge(g, {
      source: "e2",
      target: "e1",
      predicate: "FOUNDED",
      description: "Bell co-founded the museum.",
      weight: 3,
    });
    expect(g.nodes[0]?.description).toBe("A digital art museum.");
    expect(g.nodes[0]?.aliases).toEqual(["MOCA", "M○C△"]);

    // Re-adding the same entity merges enriched aliases instead of dropping them.
    graph.graphAddNode(g, { id: "e1", name: "Museum of Crypto Art", aliases_json: '["MOCA"]' });
    expect(g.nodes[0]?.aliases).toEqual(["MOCA", "M○C△"]);

    const center = g.nodeById["e2"]!;
    const neighbors = graph.graphNeighbors(g, center);
    const museum = neighbors.find((entry) => entry.node["id"] === "e1");
    expect(museum?.predicate).toBe("FOUNDED");
    expect(museum?.description).toBe("Bell co-founded the museum.");
    expect(museum?.direction).toBe("out");
  });

  test("the inspector renders kind, description, aliases and typed edges", () => {
    expect(CLIENT_GRAPH).toContain("graphKindPillText(node.kind)");
    expect(CLIENT_GRAPH).toContain("graphDescriptionText(node.description)");
    expect(CLIENT_GRAPH).toContain("graphAliasLine(node.aliases)");
    expect(CLIENT_GRAPH).toContain("'inspector__description'");
    expect(CLIENT_GRAPH).toContain("inspector__aliases");
    expect(CLIENT_GRAPH).toContain("badge--kind");
    expect(CLIENT_GRAPH).toContain("graphNeighborLabel(entry)");
    expect(CLIENT_GRAPH).toContain("item.title = entry.description");
    expect(CLIENT_GRAPH).not.toContain(".innerHTML");
  });
});

describe("Wave 28 telemetry, as-of sync and provenance", () => {
  interface FakeNode {
    value: string;
    checked: boolean;
    hidden: boolean;
    textContent: string;
    title: string;
    className: string;
    disabled: boolean;
    style: { width: string };
    attrs: Record<string, string>;
    handlers: Record<string, Array<() => void>>;
    children: FakeNode[];
    firstChild: FakeNode | null;
    classList: {
      toggle: (name: string, active: boolean) => void;
      add: (name: string) => void;
      remove: (name: string) => void;
    };
    addEventListener: (name: string, handler: () => void) => void;
    setAttribute: (name: string, value: string) => void;
    removeAttribute: (name: string) => void;
    appendChild: (child: FakeNode) => FakeNode;
    removeChild: (child: FakeNode) => void;
    querySelectorAll: () => FakeNode[];
  }

  function fakeNode(seed: Partial<FakeNode> = {}): FakeNode {
    const node: FakeNode = {
      value: "",
      checked: false,
      hidden: false,
      textContent: "",
      title: "",
      className: "",
      disabled: false,
      style: { width: "" },
      attrs: {},
      handlers: {},
      children: [],
      firstChild: null,
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener(name: string, handler: () => void) {
        node.handlers[name] = [...(node.handlers[name] ?? []), handler];
      },
      setAttribute(name: string, value: string) {
        node.attrs[name] = String(value);
      },
      removeAttribute(name: string) {
        delete node.attrs[name];
      },
      appendChild(child: FakeNode) {
        node.children.push(child);
        node.firstChild = node.children[0] ?? null;
        return child;
      },
      removeChild(child: FakeNode) {
        node.children = node.children.filter((entry) => entry !== child);
        node.firstChild = node.children[0] ?? null;
      },
      querySelectorAll() {
        return [];
      },
      ...seed,
    };
    return node;
  }

  function installDom(elements: Record<string, FakeNode>): () => void {
    const global = globalThis as { document?: unknown };
    const saved = global.document;
    global.document = {
      getElementById: (id: string) => elements[id] ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      activeElement: null,
      createElement: () => fakeNode(),
    };
    return () => {
      global.document = saved;
    };
  }

  function evalWithCore<T>(names: string[], source = ""): T {
    const picks = names.map((name) => `${name}: ${name}`).join(", ");
    const body = `return ${CLIENT_CORE.trim()}\n${source}\nreturn { ${picks} };\n})();`;
    return new Function(body)() as T;
  }

  function textOf(node: FakeNode | null | undefined): string {
    if (!node) return "";
    return [node.textContent, ...node.children.map((child) => textOf(child))].join(" ");
  }

  test("renders the new DOM contract: snippet tabs, router badge and Wave 28 hosts", () => {
    const html = renderInspectorHtml({ nonce: "nonce-wave28-dom" });
    for (const kind of ["mcp", "curl", "sdk"]) {
      expect(html).toContain(`data-snippet="${kind}"`);
    }
    for (const id of [
      "snippet-tabs",
      "stack-router-badge",
      "wave28-telemetry-card",
      "wave28-telemetry-body",
      "recall-router-summary",
      "provenance-body",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  test("the confidence router pill lives in the Advanced telemetry head, not the topbar", () => {
    const html = renderInspectorHtml({ nonce: "nonce-router-badge-placement" });

    // Never in the header: the router is an internal retrieval setting.
    const headerOpen = html.indexOf('<header class="topbar">');
    const headerClose = html.indexOf("</header>", headerOpen);
    expect(headerOpen).toBeGreaterThan(-1);
    expect(headerClose).toBeGreaterThan(headerOpen);
    expect(html.slice(headerOpen, headerClose)).not.toContain("stack-router-badge");

    // Inside the Advanced view's Evidence Engineering panel head.
    const advancedOpen = html.indexOf('id="view-advanced"');
    const cardOpen = html.indexOf('id="wave28-telemetry-card"');
    expect(advancedOpen).toBeGreaterThan(-1);
    expect(cardOpen).toBeGreaterThan(advancedOpen);

    const card = html.slice(cardOpen, html.indexOf("</section>", cardOpen));
    expect(card).toContain('id="wave28-telemetry-card"');
    const cardHead = card.slice(
      card.indexOf('<div class="panel__head">'),
      card.indexOf("</div>"),
    );
    expect(cardHead).toContain('id="stack-router-badge"');
    expect(cardHead).toContain('class="pill muted"');
    expect(cardHead).toContain(">Router: —</span>");
  });

  test("client bundle renders Wave 28 telemetry, as-of sync and provenance", () => {
    for (const marker of [
      "wave28Telemetry",
      "renderStackRouterBadge",
      "renderWave28Telemetry",
      "gainEdges",
      "evidenceLinks",
      "subjectMentions",
      "claimFacets",
      "abstentions",
      "router",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(marker);
    }
    for (const marker of [
      "renderRecallRouterSummary",
      "traversal",
      "reasonCodes",
      "abstentionReason",
      "chainsScored",
      "gainEdgesUsed",
      "evidenceLinksUsed",
      "subjectMentionsUsed",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(marker);
    }
    for (const marker of [
      "asof-date",
      "recall-as-of",
      "recall-asof-badge",
      "bindAsOfField",
      "setAsOfDateValue",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(marker);
    }
    for (const marker of [
      "provenance-body",
      "renderProvenance",
      "graphProvenanceSection",
      "ENTITY PROVENANCE",
      "EVIDENCE LINKS",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(marker);
    }
    for (const marker of [
      "keyEnsureSnippetTabs",
      "data-snippet",
      "aria-selected",
      "/mcp",
      "/v1/recall",
      "scope:private",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(marker);
    }
    expect(INSPECTOR_CLIENT_JS).not.toContain("innerHTML");
  });

  test("normalizes optional /health Wave 28 counters without inventing zeros", () => {
    const restore = installDom({});
    try {
      const core = evalWithCore<{
        wave28Telemetry: (payload: unknown) => {
          router: { enabled: boolean; defaultTau: number | null };
          gainEdges: number | null;
          evidenceLinks: number | null;
          subjectMentions: number | null;
          claimFacets: number | null;
          abstentions: number | null;
        };
        formatTelemetryCount: (value: unknown) => string;
        formatTau: (value: unknown) => string;
      }>(["wave28Telemetry", "formatTelemetryCount", "formatTau"]);

      const full = core.wave28Telemetry({
        router: { enabled: true, defaultTau: 0.55 },
        gainEdges: 12,
        evidenceLinks: 4,
        subjectMentions: 7,
        claimFacets: 2,
        abstentions: 1,
      });
      expect(full.router.enabled).toBe(true);
      expect(full.router.defaultTau).toBe(0.55);
      expect(full.gainEdges).toBe(12);
      expect(full.evidenceLinks).toBe(4);
      expect(full.subjectMentions).toBe(7);
      expect(full.claimFacets).toBe(2);
      expect(full.abstentions).toBe(1);
      expect(core.formatTelemetryCount(full.gainEdges)).toBe("12");
      expect(core.formatTau(0.55)).toBe("0.55");

      const missing = core.wave28Telemetry({});
      expect(missing.router.enabled).toBe(false);
      expect(missing.router.defaultTau).toBeNull();
      expect(missing.gainEdges).toBeNull();
      expect(core.formatTelemetryCount(missing.gainEdges)).toBe("—");

      const snake = core.wave28Telemetry({
        router: { active: "true", tau: 0.7 },
        gain_edges: 3,
        evidence_links: 2,
        subject_mentions: 6,
        claim_facets: 1,
      });
      expect(snake.router.enabled).toBe(true);
      expect(snake.router.defaultTau).toBe(0.7);
      expect(snake.gainEdges).toBe(3);
      expect(snake.evidenceLinks).toBe(2);
      expect(snake.subjectMentions).toBe(6);
      expect(snake.claimFacets).toBe(1);
    } finally {
      restore();
    }
  });

  test("the router badge mirrors /health router state with an orange active dot", () => {
    const badge = fakeNode();
    const restore = installDom({ "stack-router-badge": badge });
    try {
      const core = evalWithCore<{
        renderStackRouterBadge: (payload: unknown) => void;
      }>(["renderStackRouterBadge"]);

      core.renderStackRouterBadge({ router: { enabled: true, defaultTau: 0.55 } });
      expect(badge.textContent).toBe("Router: τ=0.55");
      expect(badge.attrs["data-active"]).toBe("true");

      core.renderStackRouterBadge({ router: { enabled: false, defaultTau: 0.55 } });
      expect(badge.textContent).toBe("Router: off");
      expect(badge.attrs["data-active"]).toBe("false");

      // A daemon that omits router entirely must not throw.
      core.renderStackRouterBadge({});
      expect(badge.textContent).toBe("Router: off");
      core.renderStackRouterBadge(null);
      expect(badge.textContent).toBe("Router: off");
    } finally {
      restore();
    }
  });

  test("a preset and a typed date keep both date fields and both badges in sync", () => {
    const dom: Record<string, FakeNode> = {
      "asof-date": fakeNode(),
      "recall-as-of": fakeNode(),
      "asof-badge": fakeNode(),
      "recall-asof-badge": fakeNode(),
      "recall-history": fakeNode(),
    };
    const restore = installDom(dom);
    try {
      const asof = evalWithCore<{
        applyAsOfPreset: (target: string, preset: string) => void;
        asOfIsoForPreset: (preset: string) => string;
        bindTimeTravelControls: () => void;
      }>(["applyAsOfPreset", "asOfIsoForPreset", "bindTimeTravelControls"], CLIENT_ASOF);

      const expected = asof.asOfIsoForPreset("-7d");
      asof.applyAsOfPreset("recall", "-7d");
      expect(dom["asof-date"]?.value).toBe(expected);
      expect(dom["recall-as-of"]?.value).toBe(expected);
      expect(dom["asof-badge"]?.textContent).toContain(`AS OF ${expected}`);
      expect(dom["recall-asof-badge"]?.textContent).toContain(`AS OF ${expected}`);
      expect(dom["recall-history"]?.checked).toBe(true);

      asof.bindTimeTravelControls();
      const handlers = dom["asof-date"]?.handlers["change"] ?? [];
      expect(handlers.length).toBe(1);
      if (dom["asof-date"]) dom["asof-date"].value = "2026-01-02";
      handlers[0]?.();
      expect(dom["recall-as-of"]?.value).toBe("2026-01-02");
      expect(dom["asof-date"]?.value).toBe("2026-01-02");
      expect(dom["asof-badge"]?.textContent).toContain("AS OF 2026-01-02");
      expect(dom["recall-asof-badge"]?.attrs["data-state"]).toBe("history");
    } finally {
      restore();
    }
  });

  test("graph stats populate the compact topbar counters and the More popover", () => {
    const ids = [
      "stat-documents",
      "stat-entities",
      "stat-relations",
      "stat-pop-documents",
      "stat-pop-evidence",
      "stat-pop-beliefs",
      "stat-pop-entities",
      "stat-pop-relations",
      "stat-pop-connected",
      "stat-pop-communities",
      "graph-tier-pill",
      "graph-close-gaps-btn",
      "graph-stats-tier",
    ];
    const dom: Record<string, FakeNode> = {};
    for (const id of ids) dom[id] = fakeNode();
    const restore = installDom(dom);
    try {
      const graph = evalWithCore<{
        renderGraphStats: (stats: unknown) => void;
      }>(["renderGraphStats"], CLIENT_GRAPH);
      graph.renderGraphStats({
        documents: 4,
        evidence: 9,
        beliefs: 3,
        entities: 7,
        relations: 11,
        connectedEntities: 5,
        communities: 2,
      });
      // The three compact inline counters in the topbar.
      expect(dom["stat-documents"]?.textContent).toBe("4");
      expect(dom["stat-entities"]?.textContent).toBe("7");
      expect(dom["stat-relations"]?.textContent).toBe("11");
      // The full breakdown in the More popover.
      expect(dom["stat-pop-documents"]?.textContent).toBe("4");
      expect(dom["stat-pop-evidence"]?.textContent).toBe("9");
      expect(dom["stat-pop-beliefs"]?.textContent).toBe("3");
      expect(dom["stat-pop-entities"]?.textContent).toBe("7");
      expect(dom["stat-pop-relations"]?.textContent).toBe("11");
      expect(dom["stat-pop-connected"]?.textContent).toBe("5");
      expect(dom["stat-pop-communities"]?.textContent).toBe("2");

      // A daemon that omits counters renders an honest dash, never a zero.
      graph.renderGraphStats({ documents: 1 });
      expect(dom["stat-pop-evidence"]?.textContent).toBe("—");
      expect(dom["stat-pop-connected"]?.textContent).toBe("—");
      expect(dom["graph-tier-pill"]?.textContent).toBe("Tier D status unknown");
      expect(dom["graph-tier-pill"]?.attrs["data-state"]).toBe("unknown");
      expect(dom["graph-close-gaps-btn"]?.hidden).toBe(true);

      // Tier D gaps: pill + a compact orange Enrich gaps button.
      graph.renderGraphStats({
        documents: 4,
        evidence: 9,
        enrichedDocuments: 2,
        unenrichedDocuments: 2,
        graphComplete: false,
      });
      expect(dom["graph-tier-pill"]?.textContent).toBe("2 docs unenriched");
      expect(dom["graph-tier-pill"]?.attrs["data-state"]).toBe("gaps");
      expect(dom["graph-close-gaps-btn"]?.hidden).toBe(false);
      expect(textOf(dom["graph-stats-tier"])).toContain("GRAPH READINESS (TIER D)");
      expect(textOf(dom["graph-stats-tier"])).toContain("2 / 4 docs Tier D enriched (50%)");

      // Complete: no gap button, crisp complete pill.
      graph.renderGraphStats({
        documents: 4,
        evidence: 9,
        enrichedDocuments: 4,
        unenrichedDocuments: 0,
        graphComplete: true,
      });
      expect(dom["graph-tier-pill"]?.textContent).toBe("Tier D complete · 4/4");
      expect(dom["graph-tier-pill"]?.attrs["data-state"]).toBe("complete");
      expect(dom["graph-close-gaps-btn"]?.hidden).toBe(true);
    } finally {
      restore();
    }
  });

  test("the contextual embedding backfill button appears only while embeddings are active and incomplete", () => {
    const dom: Record<string, FakeNode> = {};
    for (const id of [
      "graph-tier-pill",
      "graph-close-gaps-btn",
      "graph-reembed-btn",
      "graph-stats-tier",
    ]) {
      dom[id] = fakeNode();
    }
    const restore = installDom(dom);
    try {
      const graph = evalWithCore<{
        state: { capabilities: unknown };
        renderGraphStats: (stats: unknown) => void;
      }>(["state", "renderGraphStats"], CLIENT_GRAPH);
      const stats = {
        documents: 1000,
        evidence: 68863,
        embeddedEvidence: 0,
        enrichedDocuments: 12,
        unenrichedDocuments: 988,
        graphComplete: false,
      };
      // Embeddings off: the backfill action stays hidden, the honest gap pill remains.
      graph.state.capabilities = { embeddings: { active: false }, llm: { active: true } };
      graph.renderGraphStats(stats);
      expect(dom["graph-reembed-btn"]?.hidden).toBe(true);
      expect(dom["graph-tier-pill"]?.textContent).toBe("988 docs unenriched");

      // Embeddings on but zero chunks embedded: the operator sees both tiers.
      graph.state.capabilities = { embeddings: { active: true }, llm: { active: true } };
      graph.renderGraphStats(stats);
      expect(dom["graph-reembed-btn"]?.hidden).toBe(false);
      expect(dom["graph-tier-pill"]?.textContent).toBe("0% embedded · 12/1,000 enriched");
      expect(dom["graph-tier-pill"]?.attrs["data-state"]).toBe("gaps");

      // Fully embedded, Tier D still partial: 100% embedded, no backfill action.
      graph.renderGraphStats({ ...stats, embeddedEvidence: 68863 });
      expect(dom["graph-tier-pill"]?.textContent).toBe("100% embedded · 12/1,000 enriched");
      expect(dom["graph-reembed-btn"]?.hidden).toBe(true);

      // Tier D complete: one crisp line, no actions.
      graph.renderGraphStats({
        ...stats,
        embeddedEvidence: 68863,
        enrichedDocuments: 1000,
        unenrichedDocuments: 0,
        graphComplete: true,
      });
      expect(dom["graph-tier-pill"]?.textContent).toBe("Tier D complete · 1,000/1,000");
      expect(dom["graph-tier-pill"]?.attrs["data-state"]).toBe("complete");
      expect(dom["graph-reembed-btn"]?.hidden).toBe(true);
      expect(dom["graph-close-gaps-btn"]?.hidden).toBe(true);
    } finally {
      restore();
    }
  });

  test("reembed and enrichment progress drive the single global job bar", () => {
    const dom: Record<string, FakeNode> = {};
    for (const id of [
      "stack-job-status",
      "global-job-bar",
      "global-job-label",
      "global-job-percent",
      "global-job-fill",
      "global-job-track",
      "global-job-stop",
      "global-job-details",
      "global-job-details-toggle",
      "global-job-detail-chunks",
      "global-job-detail-entities",
      "global-job-detail-relations",
      "global-job-detail-beliefs",
      "global-job-detail-skipped",
      "global-job-detail-errors",
      "graph-activity",
      "docs-coverage-banner",
      "docs-coverage-title",
      "docs-coverage-percent",
      "docs-coverage-bar",
      "docs-coverage-bar-fill",
      "docs-coverage-hint",
      "docs-reembed-btn",
      "docs-close-gaps-btn",
    ]) {
      dom[id] = fakeNode();
    }
    dom["global-job-details"]!.hidden = true;
    const restore = installDom(dom);
    try {
      const api = evalWithCore<{
        state: { capabilities: unknown };
        publishReembedProgress: (data: unknown) => string;
        publishEnrichmentProgress: (data: unknown) => string;
        toggleGlobalJobDetails: () => boolean;
      }>(
        ["state", "publishReembedProgress", "publishEnrichmentProgress", "toggleGlobalJobDetails"],
        `${CLIENT_GRAPH}\n${CLIENT_DOCUMENTS}`,
      );
      api.state.capabilities = { embeddings: { active: true }, llm: { active: true } };

      api.publishReembedProgress({ state: "running", embedded: 250, total: 1000 });
      expect(dom["global-job-bar"]?.hidden).toBe(false);
      expect(dom["global-job-bar"]?.attrs["data-mode"]).toBe("determinate");
      expect(dom["global-job-label"]?.textContent).toBe("Embedding");
      expect(dom["global-job-percent"]?.textContent).toBe("25%");
      expect(dom["global-job-fill"]?.style.width).toBe("25%");
      expect(dom["global-job-track"]?.attrs["aria-valuenow"]).toBe("25");
      expect(dom["global-job-stop"]?.hidden).toBe(false);
      expect(dom["global-job-stop"]?.attrs["data-job"]).toBe("reembed");
      // Low density: the detail rows stay folded until asked for.
      expect(dom["global-job-details"]?.hidden).toBe(true);
      expect(dom["global-job-detail-chunks"]?.textContent).toBe("250 / 1,000 chunks embedded");
      expect(api.toggleGlobalJobDetails()).toBe(true);
      expect(dom["global-job-details"]?.hidden).toBe(false);
      expect(dom["global-job-details-toggle"]?.textContent).toBe("Hide ▴");
      api.toggleGlobalJobDetails();
      expect(dom["global-job-details"]?.hidden).toBe(true);
      // The Documents strip stays strictly static: no running % written there.
      expect(dom["docs-coverage-bar-fill"]?.style.width).toBe("");
      expect(dom["docs-coverage-percent"]?.textContent).toBe("");
      expect(dom["stack-job-status"]?.textContent).toContain("250/1,000");

      api.publishEnrichmentProgress({
        state: "running",
        phase: "extracting",
        processedChunks: 1240,
        totalChunks: 68863,
        entitiesUpserted: 310,
        relationsUpserted: 480,
      });
      expect(dom["global-job-bar"]?.attrs["data-mode"]).toBe("determinate");
      expect(dom["global-job-label"]?.textContent).toBe("Enriching");
      // 1,240 / 68,863 = 1.8% — displayed rounded, tracked to one decimal.
      expect(dom["global-job-percent"]?.textContent).toBe("2%");
      expect(dom["global-job-fill"]?.style.width).toBe("1.8%");
      expect(dom["global-job-stop"]?.attrs["data-job"]).toBe("enrich");
      expect(dom["global-job-detail-chunks"]?.textContent).toBe("1,240 / 68,863 actionable chunks");
      expect(dom["global-job-detail-entities"]?.textContent).toBe("310 entities");
      expect(dom["global-job-detail-relations"]?.textContent).toBe("480 relations");
      expect(dom["global-job-detail-beliefs"]?.textContent).toBe("0 beliefs");
      expect(dom["global-job-detail-errors"]?.textContent).toBe("0");
      // One bar only: the legacy graph strip never paints a second wall.
      expect(dom["graph-activity"]?.hidden).toBe(true);

      // A finished job hides the bar instead of pinning a stale track.
      api.publishReembedProgress({ state: "complete", embedded: 1000, total: 1000 });
      expect(dom["global-job-bar"]?.hidden).toBe(true);
      expect(dom["global-job-stop"]?.hidden).toBe(true);
      expect(dom["global-job-details"]?.hidden).toBe(true);
    } finally {
      restore();
    }
  });

  test("a skipped-heavy Tier D run shows its real 0.2% in the global bar only", () => {
    const dom: Record<string, FakeNode> = {};
    for (const id of [
      "global-job-bar",
      "global-job-label",
      "global-job-percent",
      "global-job-fill",
      "global-job-track",
      "global-job-stop",
      "global-job-details",
      "global-job-details-toggle",
      "global-job-detail-chunks",
      "global-job-detail-entities",
      "global-job-detail-relations",
      "global-job-detail-beliefs",
      "global-job-detail-skipped",
      "global-job-detail-errors",
      "docs-coverage-banner",
      "docs-coverage-title",
      "docs-coverage-percent",
      "docs-coverage-bar",
      "docs-coverage-bar-fill",
      "docs-coverage-hint",
      "docs-close-gaps-btn",
      "graph-activity",
      "stack-job-status",
    ]) {
      dom[id] = fakeNode();
    }
    const restore = installDom(dom);
    try {
      const running = {
        progress: {
          state: "running",
          phase: "extracting",
          totalChunks: 68863,
          processedChunks: 118,
          skippedChunks: 16528,
          skippedLowSignal: 4000,
          skippedAlreadyEnriched: 12528,
          entitiesUpserted: 270,
          relationsUpserted: 119,
          beliefsAsserted: 242,
          failedChunks: 2,
        },
      };

      // The Documents strip only states that a job runs; it never writes a %.
      const docs = evalWithCore<{ renderDocsCoverageProgress: (data: unknown, label?: string) => void }>(
        ["renderDocsCoverageProgress"],
        CLIENT_DOCUMENTS,
      );
      docs.renderDocsCoverageProgress(running);
      expect(dom["docs-coverage-banner"]?.attrs["data-state"]).toBe("running");
      expect(dom["docs-coverage-hint"]?.textContent).toBe("Enriching — live progress is in the bar above.");
      expect(dom["docs-coverage-percent"]?.textContent).toBe("");
      expect(dom["docs-coverage-bar-fill"]?.style.width).toBe("");
      expect(dom["docs-close-gaps-btn"]?.disabled).toBe(true);

      // The one global bar carries 118 / (68,863 − 16,528) = 0.2%.
      const graph = evalWithCore<{
        renderGraphActivityProgress: (kind: string, data: unknown, label?: string) => void;
      }>(["renderGraphActivityProgress"], CLIENT_GRAPH);
      graph.renderGraphActivityProgress("enrich", running, "");
      expect(dom["global-job-bar"]?.hidden).toBe(false);
      expect(dom["global-job-bar"]?.attrs["data-state"]).toBe("running");
      expect(dom["global-job-label"]?.textContent).toBe("Enriching");
      expect(dom["global-job-percent"]?.textContent).toBe("0.2%");
      expect(Number.parseFloat(dom["global-job-fill"]?.style.width ?? "0")).toBeGreaterThanOrEqual(1.5);
      expect(dom["global-job-track"]?.attrs["aria-valuenow"]).toBe("0.2");
      expect(dom["global-job-detail-chunks"]?.textContent).toBe("118 / 52,335 actionable chunks");
      expect(dom["global-job-detail-skipped"]?.textContent).toBe(
        "4,000 skipped_low_signal · 12,528 already-enriched",
      );
      expect(dom["global-job-detail-entities"]?.textContent).toBe("270 entities");
      expect(dom["global-job-detail-beliefs"]?.textContent).toBe("242 beliefs");
      expect(dom["global-job-detail-errors"]?.textContent).toBe("2");
    } finally {
      restore();
    }
  });

  test("graphRebuild shows an elapsed timer and the sweeping global bar, then restores", async () => {
    const dom: Record<string, FakeNode> = {};
    for (const id of [
      "graph-rebuild-btn",
      "graph-hint",
      "global-job-bar",
      "global-job-label",
      "global-job-percent",
      "global-job-fill",
      "global-job-track",
      "global-job-stop",
      "global-job-details",
      "global-job-details-toggle",
      "global-job-detail-chunks",
      "global-job-detail-entities",
      "global-job-detail-relations",
      "global-job-detail-beliefs",
      "global-job-detail-skipped",
      "global-job-detail-errors",
      "graph-activity",
      "toast",
    ]) {
      dom[id] = fakeNode();
    }
    if (dom["graph-rebuild-btn"]) dom["graph-rebuild-btn"].textContent = "Rebuild";
    const restoreDom = installDom(dom);

    const global = globalThis as { window?: unknown; fetch?: unknown };
    const savedWindow = global.window;
    const savedFetch = global.fetch;
    const ticks: Array<() => void> = [];
    const cleared: number[] = [];
    global.window = {
      setInterval: (callback: () => void) => {
        ticks.push(callback);
        return ticks.length;
      },
      clearInterval: (handle: number) => {
        cleared.push(handle);
      },
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => undefined,
      devicePixelRatio: 1,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    let settleBuild: (payload: unknown) => void = () => undefined;
    let buildCalls = 0;
    global.fetch = (input: string) => {
      if (String(input).includes("/v1/graph/build")) {
        buildCalls += 1;
        return new Promise((resolve) => {
          settleBuild = (payload: unknown) =>
            resolve({
              ok: true,
              status: 200,
              text: async () => JSON.stringify(payload),
            });
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => "{}" });
    };
    try {
      const graph = evalWithCore<{ graphRebuild: () => void }>(["graphRebuild"], CLIENT_GRAPH);
      graph.graphRebuild();
      expect(buildCalls).toBe(1);
      expect(dom["graph-rebuild-btn"]?.textContent).toBe("Rebuilding… 0s");
      expect(dom["graph-rebuild-btn"]?.disabled).toBe(true);
      expect(dom["global-job-bar"]?.hidden).toBe(false);
      expect(dom["global-job-bar"]?.attrs["data-mode"]).toBe("indeterminate");
      expect(dom["global-job-label"]?.textContent).toContain("Rebuilding graph");
      expect(dom["global-job-percent"]?.textContent).toBe("LIVE");
      expect(dom["global-job-stop"]?.hidden).toBe(true);
      // One bar: the legacy in-viewport strip stays hidden.
      expect(dom["graph-activity"]?.hidden).toBe(true);
      expect(ticks.length).toBe(1);

      ticks[0]?.();
      expect(dom["graph-rebuild-btn"]?.textContent).toMatch(/^Rebuilding… \d+s$/u);
      expect(dom["global-job-label"]?.textContent).toMatch(/\(\d+s\)$/u);

      settleBuild({ entities: 4210, relations: 9876 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(dom["graph-rebuild-btn"]?.textContent).toBe("Rebuild");
      expect(dom["graph-rebuild-btn"]?.disabled).toBe(false);
      expect(dom["global-job-bar"]?.hidden).toBe(true);
      expect(cleared.length).toBeGreaterThanOrEqual(1);
      const toast = dom["toast"]?.textContent ?? "";
      expect(toast).toContain("+4,210 entities");
      expect(toast).toContain("9,876 relations");
      expect(toast).toContain("ms");
    } finally {
      restoreDom();
      global.window = savedWindow;
      global.fetch = savedFetch;
    }
  });

  test("loadDocuments omits sourceType and enrichment for the All defaults", async () => {
    const dom: Record<string, FakeNode> = {};
    for (const id of [
      "docs-table-host",
      "docs-search",
      "docs-filter",
      "docs-tier-filter",
      "docs-count",
      "docs-pagination",
    ]) {
      dom[id] = fakeNode();
    }
    const restore = installDom(dom);
    const global = globalThis as { fetch?: unknown };
    const savedFetch = global.fetch;
    const urls: string[] = [];
    global.fetch = (input: string) => {
      urls.push(String(input));
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ documents: [], total: 0 }),
      });
    };
    try {
      const docs = evalWithCore<{ loadDocuments: (offset?: number) => void }>(
        ["loadDocuments"],
        CLIENT_DOCUMENTS,
      );
      docs.loadDocuments(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(urls.length).toBe(1);
      expect(urls[0]).toContain("/v1/documents?scope=");
      expect(urls[0]).not.toContain("sourceType=");
      expect(urls[0]).not.toContain("enrichment=");
    } finally {
      restore();
      global.fetch = savedFetch;
    }
  });

  test("an empty scope auto-opens the sources panel; a populated one keeps it collapsed", async () => {
    const dom: Record<string, FakeNode> = {};
    for (const id of [
      "docs-table-host",
      "docs-search",
      "docs-filter",
      "docs-tier-filter",
      "docs-count",
      "docs-pagination",
      "docs-sources-panel",
      "docs-add-source-btn",
      "docs-sources-close",
      "docs-tab-upload",
      "docs-tab-git",
      "docs-tab-connectors",
      "docs-pane-upload",
      "docs-pane-git",
      "docs-pane-connectors",
    ]) {
      dom[id] = fakeNode();
    }
    if (dom["docs-sources-panel"]) dom["docs-sources-panel"].hidden = true;
    for (const tab of ["git", "connectors"]) {
      const pane = dom[`docs-pane-${tab}`];
      if (pane) pane.hidden = true;
    }
    const restore = installDom(dom);
    const global = globalThis as { fetch?: unknown };
    const savedFetch = global.fetch;
    let payload: unknown = { documents: [], total: 0 };
    global.fetch = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(payload),
      });
    try {
      const docs = evalWithCore<{
        loadDocuments: (offset?: number) => void;
        docCloseSourcesPanel: () => void;
        docOpenSourcesPanel: (tab?: string) => void;
      }>(["loadDocuments", "docCloseSourcesPanel", "docOpenSourcesPanel"], CLIENT_DOCUMENTS);

      docs.loadDocuments(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Empty scope: the panel opens so first-time users see where to add data.
      expect(dom["docs-sources-panel"]?.hidden).toBe(false);
      expect(dom["docs-pane-upload"]?.hidden).toBe(false);
      expect(dom["docs-pane-git"]?.hidden).toBe(true);

      // Populated library: the panel stays collapsed.
      payload = { documents: [{ sourceUri: "file:///seed/a.md", chunkCount: 1 }], total: 2 };
      docs.loadDocuments(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dom["docs-sources-panel"]?.hidden).toBe(true);
      expect(dom["docs-table-host"]?.children.length).toBeGreaterThan(0);

      // A manual dismissal wins over the empty-scope auto-expand.
      docs.docOpenSourcesPanel("git");
      expect(dom["docs-sources-panel"]?.hidden).toBe(false);
      expect(dom["docs-pane-git"]?.hidden).toBe(false);
      expect(dom["docs-tab-git"]?.attrs["aria-selected"]).toBe("true");
      docs.docCloseSourcesPanel();
      payload = { documents: [], total: 0 };
      docs.loadDocuments(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dom["docs-sources-panel"]?.hidden).toBe(true);
    } finally {
      restore();
      global.fetch = savedFetch;
    }
  });

  test("the graph inspector writes an entity provenance evidence list", () => {
    const provenance = fakeNode({ hidden: true });
    const inspector = fakeNode();
    const restore = installDom({
      "provenance-body": provenance,
      "graph-inspector-body": inspector,
      "graph-inspector-title": fakeNode(),
      "graph-inspector-badge": fakeNode(),
    });
    try {
      const graph = evalWithCore<{
        graphProvenanceSection: (node: unknown) => void;
        graphDocCache: Record<string, Array<Record<string, unknown>>>;
        graphDocPending: Record<string, boolean>;
      }>(["graphProvenanceSection", "graphDocCache", "graphDocPending"], CLIENT_GRAPH);
      const node = {
        id: "entity-1",
        name: "Museum of Crypto Art",
        kind: "Organization",
        degree: 4,
        docFreq: 2,
      };
      graph.graphDocCache["entity-1"] = [
        { evidenceId: "ev-1", filename: "notes.md", sourceUri: "upload://notes.md", snippet: "MOCA opened." },
      ];
      graph.graphProvenanceSection(node);
      expect(provenance.hidden).toBe(false);
      expect(provenance.attrs["hidden"]).toBeUndefined();
      const text = textOf(provenance);
      expect(text).toContain("ENTITY PROVENANCE");
      expect(text).toContain("MENTIONS");
      expect(text).toContain("EVIDENCE LINKS · 1");
      expect(text).toContain("notes.md");

      graph.graphProvenanceSection(null);
      expect(provenance.hidden).toBe(true);
      expect(provenance.attrs["hidden"]).toBe("hidden");
    } finally {
      restore();
    }
  });

  test("Tier D progress and coverage states render into the banner and the Graph pill", () => {
    const dom: Record<string, FakeNode> = {
      "docs-coverage-banner": fakeNode(),
      "docs-coverage-title": fakeNode(),
      "docs-coverage-percent": fakeNode(),
      "docs-coverage-hint": fakeNode(),
      "docs-close-gaps-btn": fakeNode({ hidden: true }),
      "graph-tier-pill": fakeNode(),
    };
    const restore = installDom(dom);
    try {
      const api = evalWithCore<{
        renderDocsCoverage: (coverage: unknown, error?: unknown) => void;
        renderDocsCoverageProgress: (data: unknown, label?: string) => void;
        renderGraphEnrichProgress: (data: unknown, label?: string) => void;
      }>(
        ["renderDocsCoverage", "renderDocsCoverageProgress", "renderGraphEnrichProgress"],
        `${CLIENT_DOCUMENTS}\n${CLIENT_GRAPH}`,
      );

      // Gaps: exact counts, percentage and an actionable orange button.
      api.renderDocsCoverage({
        totalDocuments: 3,
        tierDDocuments: 1,
        partialDocuments: 0,
        embeddedDocuments: 1,
        basicDocuments: 1,
        unenrichedDocuments: 2,
        totalChunks: 6,
        enrichedChunks: 2,
        graphComplete: false,
      });
      expect(dom["docs-coverage-banner"]?.attrs["data-state"]).toBe("gaps");
      // Compact single line: enriched / total docs · pending.
      expect(dom["docs-coverage-title"]?.textContent).toBe("1 / 3 docs enriched · 2 pending");
      expect(dom["docs-coverage-percent"]?.textContent).toBe("33%");
      expect(dom["docs-close-gaps-btn"]?.hidden).toBe(false);
      expect(dom["docs-close-gaps-btn"]?.textContent).toBe("Enrich gaps");
      expect(dom["docs-close-gaps-btn"]?.title).toContain("CORTEX_INGEST_MODEL");

      // Complete: crisp green-ready copy and no gap button.
      api.renderDocsCoverage({
        totalDocuments: 2,
        tierDDocuments: 2,
        unenrichedDocuments: 0,
        totalChunks: 4,
        enrichedChunks: 4,
        graphComplete: true,
      });
      expect(dom["docs-coverage-banner"]?.attrs["data-state"]).toBe("complete");
      expect(dom["docs-coverage-title"]?.textContent).toBe("2 docs · 100% Tier D");
      expect(dom["docs-coverage-hint"]?.textContent).toContain("4 / 4 chunks analyzed");
      expect(dom["docs-close-gaps-btn"]?.hidden).toBe(true);

      // A daemon without coverage must not pretend the graph is complete.
      api.renderDocsCoverage(null);
      expect(dom["docs-coverage-banner"]?.attrs["data-state"]).toBe("unknown");
      expect(dom["docs-coverage-title"]?.textContent).toBe(
        "Tier D coverage unavailable on this daemon",
      );

      // A running job only flags the banner; the % lives in the global bar.
      api.renderDocsCoverageProgress(
        { phase: "extract", processedChunks: 4, totalChunks: 10 },
        "Extracting chunks · 4/10",
      );
      expect(dom["docs-coverage-banner"]?.attrs["data-state"]).toBe("running");
      expect(dom["docs-coverage-hint"]?.textContent).toBe("Enriching — live progress is in the bar above.");
      // The static percent is whatever the corpus read last said (— here).
      expect(dom["docs-coverage-percent"]?.textContent).toBe("—");
      expect(dom["docs-close-gaps-btn"]?.disabled).toBe(true);

      api.renderGraphEnrichProgress(
        { phase: "extract", processedChunks: 4, totalChunks: 10 },
        "Extracting chunks · 4/10",
      );
      expect(dom["graph-tier-pill"]?.textContent).toBe("Enriching · Extracting chunks · 4/10");
    } finally {
      restore();
    }
  });

  test("recall router summary hides without telemetry and shows router/traversal when present", () => {
    const host = fakeNode();
    const restore = installDom({ "recall-router-summary": host });
    try {
      const recall = evalWithCore<{
        renderRecallRouterSummary: (data: unknown) => void;
      }>(["renderRecallRouterSummary"], CLIENT_RECALL);

      recall.renderRecallRouterSummary({ status: "ok", stats: {} });
      expect(host.hidden).toBe(true);
      expect(host.attrs["hidden"]).toBe("hidden");

      recall.renderRecallRouterSummary({
        status: "nothing_known",
        abstentionReason: "beyond_reachability",
        stats: {
          router: {
            route: "escalated",
            confidence: 0.42,
            tau: 0.55,
            policy: "mosaic_balanced",
            rounds: 2,
            llmCalls: 3,
            reasonCodes: ["low_confidence", "beyond_reachability"],
          },
          traversal: {
            maxDepth: 2,
            beamWidth: 6,
            chainsScored: 18,
            gainEdgesUsed: 4,
            evidenceLinksUsed: 2,
            subjectMentionsUsed: 5,
            abstentionReason: "beyond_reachability",
          },
        },
      });
      expect(host.hidden).toBe(false);
      expect(host.attrs["data-state"]).toBe("abstained");
      const text = textOf(host);
      expect(text).toContain("CONFIDENCE ROUTER & TRAVERSAL");
      expect(text).toContain("escalated");
      expect(text).toContain("mosaic_balanced");
      expect(text).toContain("GAIN EDGES USED");
      expect(text).toContain("SUBJECT MENTIONS USED");
      expect(text).toContain("beyond_reachability");
    } finally {
      restore();
    }
  });
});

describe("Inspector UX review regressions", () => {
  interface FakeNode {
    value: string;
    hidden: boolean;
    disabled: boolean;
    textContent: string;
    title: string;
    id: string;
    className: string;
    style: Record<string, string>;
    attrs: Record<string, string>;
    handlers: Record<string, Array<() => void>>;
    children: FakeNode[];
    firstChild: FakeNode | null;
    classList: {
      toggle: (name: string, active: boolean) => void;
      add?: (...names: string[]) => void;
      remove?: (...names: string[]) => void;
    };
    addEventListener: (name: string, handler: () => void) => void;
    setAttribute: (name: string, value: string) => void;
    removeAttribute: (name: string) => void;
    appendChild: (child: FakeNode) => FakeNode;
    removeChild: (child: FakeNode) => void;
    querySelectorAll: () => FakeNode[];
  }

  function fakeNode(seed: Partial<FakeNode> = {}): FakeNode {
    const node: FakeNode = {
      value: "",
      hidden: false,
      disabled: false,
      textContent: "",
      title: "",
      id: "",
      className: "",
      style: {},
      attrs: {},
      handlers: {},
      children: [],
      firstChild: null,
      classList: { toggle() {} },
      addEventListener(name: string, handler: () => void) {
        node.handlers[name] = [...(node.handlers[name] ?? []), handler];
      },
      setAttribute(name: string, value: string) {
        node.attrs[name] = String(value);
      },
      removeAttribute(name: string) {
        delete node.attrs[name];
      },
      appendChild(child: FakeNode) {
        node.children.push(child);
        node.firstChild = node.children[0] ?? null;
        return child;
      },
      removeChild(child: FakeNode) {
        node.children = node.children.filter((entry) => entry !== child);
        node.firstChild = node.children[0] ?? null;
      },
      querySelectorAll() {
        return [];
      },
      ...seed,
    };
    return node;
  }

  function installDom(
    elements: Record<string, FakeNode>,
    selectors: Record<string, FakeNode | null> = {},
  ): () => void {
    const global = globalThis as { document?: unknown };
    const saved = global.document;
    global.document = {
      getElementById: (id: string) => elements[id] ?? null,
      querySelector: (selector: string) => selectors[selector] ?? null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      activeElement: null,
      createElement: () => fakeNode(),
    };
    return () => {
      global.document = saved;
    };
  }

  function evalWithCore<T>(names: string[], source = ""): T {
    const picks = names.map((name) => `${name}: ${name}`).join(", ");
    const body = `return ${CLIENT_CORE.trim()}\n${source}\nreturn { ${picks} };\n})();`;
    return new Function(body)() as T;
  }

  function textOf(node: FakeNode | null | undefined): string {
    if (!node) return "";
    return [node.textContent, ...node.children.map((child) => textOf(child))].join(" ");
  }

  function statsDom(): Record<string, FakeNode> {
    const dom: Record<string, FakeNode> = {};
    for (const id of [
      "stat-documents",
      "stat-entities",
      "stat-relations",
      "stat-pop-documents",
      "stat-pop-evidence",
      "stat-pop-beliefs",
      "stat-pop-entities",
      "stat-pop-relations",
      "stat-pop-connected",
      "stat-pop-communities",
      "graph-tier-pill",
      "graph-stats-tier",
    ]) {
      dom[id] = fakeNode();
    }
    dom["graph-close-gaps-btn"] = fakeNode({ hidden: true });
    dom["status-pill"] = fakeNode();
    dom["status-label"] = fakeNode();
    return dom;
  }

  test("refreshGraphStatsSummary keeps the top-level communities counter", async () => {
    const dom = statsDom();
    const restore = installDom(dom);
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          stats: {
            documents: 2,
            evidence: 4,
            beliefs: 1,
            entities: 3,
            relations: 2,
            connectedEntities: 2,
          },
          communities: 5,
        }),
    })) as unknown as typeof fetch;
    try {
      const graph = evalWithCore<{ refreshGraphStatsSummary: () => void }>(
        ["refreshGraphStatsSummary"],
        CLIENT_GRAPH,
      );
      graph.refreshGraphStatsSummary();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dom["stat-documents"]?.textContent).toBe("2");
      // /v1/graph/core reports communities next to stats — a quiet refresh must
      // not blank the More popover row back to a dash.
      expect(dom["stat-pop-communities"]?.textContent).toBe("5");
      expect(dom["stat-pop-communities"]?.textContent).not.toBe("—");
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  test("an empty modern scope says No documents yet, not an old-daemon warning", () => {
    const dom = statsDom();
    const restore = installDom(dom);
    try {
      const graph = evalWithCore<{ renderGraphStats: (stats: unknown) => void }>(
        ["renderGraphStats"],
        CLIENT_GRAPH,
      );

      graph.renderGraphStats({ documents: 0, enrichedDocuments: 0, graphComplete: false });
      expect(dom["graph-tier-pill"]?.textContent).toBe("No documents yet");
      expect(dom["graph-tier-pill"]?.attrs["data-state"]).toBe("empty");
      expect(dom["graph-close-gaps-btn"]?.hidden).toBe(true);
      expect(textOf(dom["graph-stats-tier"])).toContain("No documents yet");
      expect(textOf(dom["graph-stats-tier"])).not.toContain("does not report enrichment coverage");

      // A genuinely older daemon: no coverage fields at all → unknown copy.
      graph.renderGraphStats({ documents: 1 });
      expect(dom["graph-tier-pill"]?.textContent).toBe("Tier D status unknown");
      expect(dom["graph-tier-pill"]?.attrs["data-state"]).toBe("unknown");
      expect(textOf(dom["graph-stats-tier"])).toContain("does not report enrichment coverage yet");
    } finally {
      restore();
    }
  });

  test("an active enrichment run disables both gap actions and advances the global bar", async () => {
    const dom = statsDom();
    for (const id of [
      "docs-coverage-banner",
      "docs-coverage-title",
      "docs-coverage-percent",
      "docs-coverage-hint",
      "docs-coverage-bar",
      "docs-coverage-bar-fill",
      "global-job-bar",
      "global-job-label",
      "global-job-percent",
      "global-job-fill",
      "global-job-track",
      "global-job-stop",
      "global-job-details",
      "global-job-details-toggle",
      "global-job-detail-chunks",
      "global-job-detail-entities",
      "global-job-detail-relations",
      "global-job-detail-beliefs",
      "global-job-detail-skipped",
      "global-job-detail-errors",
      "graph-activity",
    ]) {
      dom[id] = fakeNode();
    }
    dom["docs-close-gaps-btn"] = fakeNode({ hidden: true });
    const restore = installDom(dom);
    const savedFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      return { ok: true, status: 200, text: async () => "{}" };
    }) as unknown as typeof fetch;
    const findPopAction = (): FakeNode | undefined =>
      dom["graph-stats-tier"]?.children.find((child) => child.id === "stat-pop-enrich-btn");
    try {
      const api = evalWithCore<{
        state: { capabilities: unknown };
        renderGraphStats: (stats: unknown) => void;
        renderGraphEnrichProgress: (data: unknown, label?: string) => void;
        renderGraphActivityProgress: (kind: string, data: unknown, label?: string) => void;
        renderDocsCoverageProgress: (data: unknown, label?: string) => void;
        graphStartGapsEnrichment: () => void;
      }>(
        [
          "state",
          "renderGraphStats",
          "renderGraphEnrichProgress",
          "renderGraphActivityProgress",
          "renderDocsCoverageProgress",
          "graphStartGapsEnrichment",
        ],
        `${CLIENT_DOCUMENTS}\n${CLIENT_GRAPH}`,
      );
      api.state.capabilities = { llm: { active: true } };
      const gaps = {
        documents: 4,
        evidence: 9,
        enrichedDocuments: 2,
        unenrichedDocuments: 2,
        graphComplete: false,
      };

      // Idle with gaps: both actions are live and clickable.
      api.renderGraphStats(gaps);
      expect(dom["graph-close-gaps-btn"]?.hidden).toBe(false);
      expect(dom["graph-close-gaps-btn"]?.disabled).toBe(false);
      expect(findPopAction()?.disabled).toBe(false);

      // A running job disables the HUD action, the More-popover action and
      // the Documents gap action — a second click cannot start a second poll.
      api.renderGraphEnrichProgress(
        { phase: "extract", processedChunks: 5, totalChunks: 10 },
        "Extracting chunks · 5/10",
      );
      expect(dom["graph-close-gaps-btn"]?.disabled).toBe(true);
      expect(dom["graph-close-gaps-btn"]?.attrs["aria-busy"]).toBe("true");
      expect(dom["graph-close-gaps-btn"]?.title).toContain("already running");
      // The popover is rebuilt on every counter refresh; the busy state holds.
      api.renderGraphStats(gaps);
      expect(findPopAction()?.disabled).toBe(true);
      expect(findPopAction()?.attrs["aria-busy"]).toBe("true");

      api.graphStartGapsEnrichment();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(calls.filter((url) => url === "/v1/enrich")).toHaveLength(0);

      // The ONE global bar advances; the Documents strip stays static.
      api.renderDocsCoverageProgress(
        { phase: "extract", processedChunks: 3, totalChunks: 12 },
        "Extracting chunks · 3/12",
      );
      expect(dom["docs-coverage-banner"]?.attrs["data-state"]).toBe("running");
      expect(Number.parseFloat(String(dom["docs-coverage-bar-fill"]?.style.width || "0"))).toBe(0);
      expect(dom["docs-close-gaps-btn"]?.disabled).toBe(true);
      api.renderGraphActivityProgress(
        "enrich",
        { phase: "extract", processedChunks: 3, totalChunks: 12 },
        "Extracting chunks · 3/12",
      );
      expect(dom["global-job-bar"]?.hidden).toBe(false);
      expect(dom["global-job-percent"]?.textContent).toBe("25%");
      expect(dom["global-job-fill"]?.style.width).toBe("25%");
      expect(dom["global-job-track"]?.attrs["aria-valuenow"]).toBe("25");
      api.renderGraphActivityProgress(
        "enrich",
        { phase: "extract", processedChunks: 12, totalChunks: 12 },
        "Extracting chunks · 12/12",
      );
      expect(dom["global-job-percent"]?.textContent).toBe("100%");
      expect(dom["global-job-track"]?.attrs["aria-valuenow"]).toBe("100");

      // The job settles: the buttons come back cleanly.
      api.renderGraphEnrichProgress(
        { status: "done", processedChunks: 10, totalChunks: 10 },
        "Enrichment complete",
      );
      expect(dom["graph-close-gaps-btn"]?.disabled).toBe(false);
      expect(dom["graph-close-gaps-btn"]?.attrs["aria-busy"]).toBeUndefined();
      api.renderGraphStats(gaps);
      expect(findPopAction()?.disabled).toBe(false);
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  test("opening the inspector flags the shell so the zoom controls shift clear", () => {
    const toggles: Array<[string, boolean]> = [];
    const shell = fakeNode({
      classList: {
        toggle(name: string, active: boolean) {
          toggles.push([name, active]);
        },
      },
    });
    const aside = fakeNode();
    const restore = installDom({ "graph-inspector": aside }, { ".graph-shell": shell });
    try {
      const graph = evalWithCore<{ graphSetInspectorOpen: (open: boolean) => void }>(
        ["graphSetInspectorOpen"],
        CLIENT_GRAPH,
      );
      graph.graphSetInspectorOpen(true);
      expect(aside.attrs["data-open"]).toBe("true");
      expect(toggles).toContainEqual(["has-inspector-open", true]);
      graph.graphSetInspectorOpen(false);
      expect(aside.attrs["data-open"]).toBe("false");
      expect(toggles).toContainEqual(["has-inspector-open", false]);
    } finally {
      restore();
    }
  });

  test("inline Stop controls exist hidden and the source filter covers every built-in connector", () => {
    const html = renderInspectorHtml({ nonce: "nonce-job-stop" });
    expect(html).toContain(
      'class="btn btn--sm btn--danger graph-activity__stop" type="button" id="graph-activity-stop" hidden>Stop</button>',
    );
    expect(html).toContain(
      'class="btn btn--sm btn--danger" type="button" id="docs-job-stop-btn" hidden>Stop</button>',
    );
    // Each Stop control lives inside the strip it belongs to.
    const activity = html.indexOf('id="graph-activity"');
    const activityStop = html.indexOf('id="graph-activity-stop"');
    const cta = html.indexOf('id="graph-empty-cta"');
    expect(activity).toBeGreaterThan(-1);
    expect(activityStop).toBeGreaterThan(activity);
    expect(activityStop).toBeLessThan(cta);
    const banner = html.indexOf('id="docs-coverage-banner"');
    const bannerStop = html.indexOf('id="docs-job-stop-btn"');
    const bannerEnd = html.indexOf('id="docs-search"');
    expect(bannerStop).toBeGreaterThan(banner);
    expect(bannerStop).toBeLessThan(bannerEnd);

    // Every built-in connector id is selectable next to the ingest sources.
    for (const source of [
      "upload",
      "github",
      "gitlab",
      "gitea",
      "paperless-ngx",
      "api",
      "web-crawl",
      "webdav",
      "nextcloud",
      "dropbox",
      "gdrive",
      "onedrive",
      "sharepoint",
      "youtube",
    ]) {
      expect(html).toContain(`<option value="${source}">`);
    }

    // Zero duplicate ids after the two new controls.
    const seen = new Set<string>();
    for (const match of html.matchAll(/\sid="([^"]+)"/gu)) {
      const id = match[1] ?? "";
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }

    // The client owns both abort routes; Tier D is one pipeline with no profile name.
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/enrich/abort");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/reembed/abort");
    expect(INSPECTOR_CLIENT_JS).not.toContain("profile: 'fast'");
    expect(INSPECTOR_CLIENT_JS).toContain("retireAutoScaffolding: true");
    expect(INSPECTOR_CLIENT_JS).toContain("abortActiveJob");
    expect(INSPECTOR_CLIENT_JS).not.toContain("onclick=");
  });

  test("enrichment progress names why chunks were skipped", () => {
    const restore = installDom({});
    try {
      const core = evalWithCore<{
        formatEnrichProgress: (data: unknown) => string;
        formatEnrichLiveLine: (data: unknown) => string;
      }>(["formatEnrichProgress", "formatEnrichLiveLine"]);

      // Only the aggregate is known: name the two reasons it stands for.
      expect(
        core.formatEnrichProgress({
          phase: "extracting",
          processedChunks: 118,
          totalChunks: 68863,
          skippedChunks: 16528,
        }),
      ).toBe("Extracting chunks · 118/68,863 · 16,528 low-signal/done skipped");

      // The daemon's breakdown wins when it is present.
      const breakdown = {
        phase: "extracting",
        processedChunks: 118,
        totalChunks: 68863,
        skippedChunks: 16528,
        skippedLowSignal: 4000,
        skippedAlreadyEnriched: 12528,
      };
      expect(core.formatEnrichProgress(breakdown)).toBe(
        "Extracting chunks · 118/68,863 · 4,000 low-signal + 12,528 already-enriched skipped",
      );
      expect(core.formatEnrichLiveLine(breakdown)).toBe(
        "Extracting · 118/52,335 chunks (4,000 low-signal + 12,528 already-enriched skipped)",
      );

      // A clean run says nothing about skipping at all.
      expect(core.formatEnrichProgress({ phase: "extracting", processedChunks: 5, totalChunks: 10 })).toBe(
        "Extracting chunks · 5/10",
      );
    } finally {
      restore();
    }
  });

  test("startEnrichmentJob posts the unified Tier D payload and retires auto scaffolding", async () => {
    const dom: Record<string, FakeNode> = {
      "stack-job-status": fakeNode(),
      "stack-enrich-concurrency": fakeNode({ value: "4" }),
      "global-job-bar": fakeNode({ hidden: true }),
      "global-job-label": fakeNode(),
      "global-job-percent": fakeNode(),
      "global-job-fill": fakeNode(),
      "global-job-track": fakeNode(),
      "global-job-stop": fakeNode({ hidden: true }),
      "global-job-details": fakeNode({ hidden: true }),
      "global-job-details-toggle": fakeNode(),
      "global-job-detail-chunks": fakeNode(),
      "global-job-detail-entities": fakeNode(),
      "global-job-detail-relations": fakeNode(),
      "global-job-detail-beliefs": fakeNode(),
      "global-job-detail-skipped": fakeNode(),
      "global-job-detail-errors": fakeNode(),
      "graph-activity": fakeNode({ hidden: true }),
    };
    const restore = installDom(dom);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    const posts: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      posts.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      return {
        ok: true,
        status: 202,
        text: async () => JSON.stringify({ success: true, jobId: "enrich_1", state: "running" }),
      };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        state: { capabilities: unknown };
        startEnrichmentJob: (options?: unknown) => Promise<{ ok: boolean }>;
      }>(["state", "startEnrichmentJob"]);
      api.state.capabilities = { llm: { active: true } };
      const result = await api.startEnrichmentJob({});
      expect(result.ok).toBe(true);

      const start = posts.find((entry) => entry.url === "/v1/enrich");
      if (!start) throw new Error("startEnrichmentJob never posted /v1/enrich");
      expect(start.body).toEqual({
        scopeId: "scope:private",
        concurrency: 4,
        retireAutoScaffolding: true,
      });

      // A running job exposes the global Stop control, addressed to enrich.
      expect(dom["global-job-bar"]?.hidden).toBe(false);
      expect(dom["global-job-label"]?.textContent).toBe("Enriching");
      expect(dom["global-job-stop"]?.hidden).toBe(false);
      expect(dom["global-job-stop"]?.attrs["data-job"]).toBe("enrich");

      // Drain the first status poll so no request lands after the DOM is gone.
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(posts.some((entry) => entry.url.startsWith("/v1/enrich/status?jobId="))).toBe(true);
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { window?: unknown }).window = savedWindow;
      restore();
    }
  });

  test("abortActiveJob stops each job through its abort route and says so", async () => {
    const dom: Record<string, FakeNode> = {
      "stack-job-status": fakeNode(),
      "global-job-bar": fakeNode(),
      "global-job-label": fakeNode(),
      "global-job-percent": fakeNode(),
      "global-job-fill": fakeNode(),
      "global-job-track": fakeNode(),
      "global-job-stop": fakeNode({ hidden: true }),
      "global-job-details": fakeNode({ hidden: true }),
      "global-job-details-toggle": fakeNode(),
      "graph-activity": fakeNode({ hidden: true }),
      toast: fakeNode({
        classList: { toggle() {}, add() {}, remove() {} },
      }),
    };
    const restore = installDom(dom);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    const posts: Array<{ url: string; body: unknown }> = [];
    let answer: Record<string, unknown> = { success: true, aborted: true };
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      posts.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        abortActiveJob: (kind?: string) => Promise<{ ok: boolean; aborted?: boolean; jobId?: string }>;
      }>(["abortActiveJob"]);

      const enrich = await api.abortActiveJob("enrich");
      expect(enrich).toEqual({ ok: true, aborted: true, jobId: "" });
      expect(posts[0]?.url).toBe("/v1/enrich/abort");
      expect(posts[0]?.body).toEqual({ scopeId: "scope:private" });
      expect(dom["toast"]?.textContent).toBe("Enrichment stopped");
      expect(dom["global-job-stop"]?.hidden).toBe(true);
      expect(dom["global-job-stop"]?.attrs["hidden"]).toBe("hidden");
      expect(dom["global-job-bar"]?.hidden).toBe(true);
      expect(dom["stack-job-status"]?.textContent).toBe("Enrichment stopped");

      const reembed = await api.abortActiveJob("reembed");
      expect(reembed).toEqual({ ok: true, aborted: true, jobId: "" });
      expect(posts[1]?.url).toBe("/v1/reembed/abort");
      expect(posts[1]?.body).toEqual({ scopeId: "scope:private" });
      expect(dom["toast"]?.textContent).toBe("Embedding backfill stopped");

      // {aborted:false} means nothing was in flight: never claim a stop.
      answer = { success: true, aborted: false };
      const idle = await api.abortActiveJob("enrich");
      expect(idle).toEqual({ ok: true, aborted: false, jobId: "" });
      expect(dom["toast"]?.textContent).toBe("Enrichment already finished");
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { window?: unknown }).window = savedWindow;
      restore();
    }
  });

  test("the topbar stays one flex row and the graph view fills the leftover height", () => {
    const html = renderInspectorHtml({ nonce: "nonce-ux-review-css" });

    // One-row flex topbar with nowrap counters and side controls.
    expect(html).toContain(".topbar {\n  position: sticky; top: 0; z-index: 30;\n  display: flex; flex-wrap: wrap; align-items: center;");
    expect(html).toContain("gap: 6px 10px; min-height: var(--topbar-h);");
    expect(html).toContain("display: flex; flex-wrap: nowrap; flex-shrink: 0;");
    expect(html).toContain("padding: 4px 8px; border: 1px solid var(--line);");
    expect(html).not.toContain("grid-template-columns: auto auto minmax(0, 1fr) auto");
    // Medium widths tighten, narrow widths move the counters to their own strip.
    // The router pill left the topbar for the Advanced view, so no responsive
    // topbar rule may hide it any more.
    expect(html).not.toContain("#stack-router-badge { display: none; }");
    expect(html).toContain("order: 4; flex: 0 0 100%; flex-basis: 100%;");
    expect(html).toContain("border-top: 1px solid var(--line); padding-top: 6px;");

    // The graph view is a flex column: the canvas takes exactly what is left.
    expect(html).toContain("body.is-graph-view { display: flex; flex-direction: column; }");
    expect(html).toContain("body.is-graph-view .topbar { flex: 0 0 auto; }");
    expect(html).toContain("flex: 1 1 0%; min-height: 0; height: auto;");
    expect(html).not.toContain("calc(100dvh - var(--topbar-h))");

    // Zoom controls shift clear of the open drawer, and stay reachable on mobile.
    expect(html).toContain("transition: right 160ms ease, bottom 160ms ease;");
    expect(html).toContain('body.is-graph-view .graph-shell:has(.inspector[data-open="true"]) .graph-zoom,');
    expect(html).toContain("body.is-graph-view .graph-shell.has-inspector-open .graph-zoom {\n  right: 382px;\n}");
    expect(html).toContain("bottom: calc(48vh + 20px); z-index: 13;");
  });
});

// ---------------------------------------------------------------------------
// Wave 33D — /ui governance & timeline surfaces, read-only capability gating
// ---------------------------------------------------------------------------

describe("governance surfaces markup, CSP and capability gate", () => {
  interface FakeNode {
    value: string;
    checked: boolean;
    hidden: boolean;
    textContent: string;
    title: string;
    className: string;
    disabled: boolean;
    style: Record<string, string>;
    attrs: Record<string, string>;
    handlers: Record<string, Array<(event?: unknown) => void>>;
    children: FakeNode[];
    firstChild: FakeNode | null;
    classList: {
      toggle: (name: string, active: boolean) => void;
      add: (name: string) => void;
      remove: (name: string) => void;
      contains: (name: string) => boolean;
    };
    addEventListener: (name: string, handler: (event?: unknown) => void) => void;
    setAttribute: (name: string, value: string) => void;
    removeAttribute: (name: string) => void;
    getAttribute: (name: string) => string | null;
    appendChild: (child: FakeNode) => FakeNode;
    insertBefore: (child: FakeNode, reference: FakeNode | null) => FakeNode;
    removeChild: (child: FakeNode) => void;
    querySelectorAll: (selector?: string) => FakeNode[];
    focus: () => void;
  }

  const created: FakeNode[] = [];

  function fakeNode(seed: Partial<FakeNode> = {}): FakeNode {
    const node: FakeNode = {
      value: "",
      checked: false,
      hidden: false,
      textContent: "",
      title: "",
      className: "",
      disabled: false,
      style: {},
      attrs: {},
      handlers: {},
      children: [],
      firstChild: null,
      classList: {
        toggle() {},
        add() {},
        remove() {},
        contains: () => false,
      },
      addEventListener(name, handler) {
        node.handlers[name] = [...(node.handlers[name] ?? []), handler];
      },
      setAttribute(name, value) {
        node.attrs[name] = String(value);
        if (name === "class") node.className = String(value);
      },
      removeAttribute(name) {
        delete node.attrs[name];
      },
      getAttribute(name) {
        if (name === "class") return node.className || null;
        return node.attrs[name] ?? null;
      },
      appendChild(child) {
        node.children.push(child);
        node.firstChild = node.children[0] ?? null;
        return child;
      },
      insertBefore(child, reference) {
        const index = reference ? node.children.indexOf(reference) : -1;
        if (index < 0) return node.appendChild(child);
        node.children.splice(index, 0, child);
        node.firstChild = node.children[0] ?? null;
        return child;
      },
      removeChild(child) {
        node.children = node.children.filter((entry) => entry !== child);
        node.firstChild = node.children[0] ?? null;
      },
      querySelectorAll(selector?: string) {
        const matches: FakeNode[] = [];
        const walk = (current: FakeNode): void => {
          for (const child of current.children) {
            if (selector && child.getAttribute("data-requires-write") !== null) {
              if (selector === "[data-requires-write]") matches.push(child);
            }
            walk(child);
          }
        };
        walk(node);
        return matches;
      },
      focus() {},
      ...seed,
    };
    return node;
  }

  function installDom(elements: Record<string, FakeNode>, gated: FakeNode[] = []): () => void {
    const global = globalThis as { document?: unknown };
    const saved = global.document;
    global.document = {
      getElementById: (id: string) => elements[id] ?? null,
      querySelector: () => null,
      querySelectorAll: (selector: string) => (selector === "[data-requires-write]" ? gated : []),
      addEventListener: () => {},
      activeElement: null,
      createElement: () => {
        const node = fakeNode();
        created.push(node);
        return node;
      },
    };
    return () => {
      global.document = saved;
    };
  }

  function evalWithCore<T>(names: string[], source = ""): T {
    const picks = names.map((name) => `${name}: ${name}`).join(", ");
    const body = `return ${CLIENT_CORE.trim()}\n${source}\nreturn { ${picks} };\n})();`;
    return new Function(body)() as T;
  }

  function installWindow(): () => void {
    const global = globalThis as { window?: unknown };
    const saved = global.window;
    global.window = {
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    return () => {
      global.window = saved;
    };
  }

  function textOf(node: FakeNode | null | undefined): string {
    if (!node) return "";
    return [node.textContent, ...node.children.map((child) => textOf(child))].join(" ");
  }

  function resetCreated(): void {
    created.length = 0;
  }

  function findCreated(predicate: (node: FakeNode) => boolean): FakeNode | undefined {
    return created.find(predicate);
  }

  test("ships the conflicts, timeline, certificate, webhook and prune contracts", () => {
    const html = renderInspectorHtml({ nonce: "nonce-w33d-markup" });
    for (const id of [
      "conflicts-card",
      "conflicts-refresh",
      "conflicts-note",
      "conflicts-list",
      "graph-inspector-tab-overview",
      "graph-inspector-tab-timeline",
      "graph-inspector-timeline-body",
      "cert-card",
      "cert-tombstone-id",
      "cert-download-btn",
      "cert-recent",
      "cert-verify-input",
      "cert-verify-file",
      "cert-verify-btn",
      "cert-verify-result",
      "webhooks-card",
      "webhook-url",
      "webhook-name",
      "webhook-secret",
      "webhook-events",
      "webhook-create-btn",
      "webhook-secret-reveal",
      "webhook-secret-reveal-value",
      "webhook-secret-dismiss",
      "webhooks-refresh",
      "webhooks-note",
      "webhooks-list",
      "prune-card",
      "prune-stale-days",
      "prune-task-ttl-days",
      "prune-limit",
      "prune-hard-forget",
      "prune-reason",
      "prune-dry-run-btn",
      "prune-execute-btn",
      "prune-warning",
      "prune-preview",
      "write-capability-note",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    // The mutating panels are marked for the capability/admin gates.
    expect(html).toContain('id="webhook-create-btn" data-requires-admin="true"');
    expect(html).toContain('id="prune-execute-btn" data-requires-write="self" hidden');
    expect(html).toContain('id="webhooks-admin-note"');
    // Both routes of every governance surface are referenced.
    for (const route of [
      "/v1/conflicts",
      "/v1/conflicts/resolve",
      "/v1/graph/entity/",
      "/timeline",
      "/v1/audit/deletion-certificate/",
      "/verify",
      "/v1/webhooks",
      "/v1/prune",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(route);
    }
    // CSP and the textContent-only DOM contract survive the new panels.
    const csp = inspectorContentSecurityPolicy({ nonce: "nonce-w33d-markup" });
    expect(csp).toContain("script-src 'nonce-nonce-w33d-markup'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(html).toContain('<script nonce="nonce-w33d-markup">');
    expect(html).toContain('<style nonce="nonce-w33d-markup">');
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("onclick=");
    expect(INSPECTOR_CLIENT_JS).toContain("document.createElement");
    expect(INSPECTOR_CLIENT_JS).not.toContain(".innerHTML");

    // Zero duplicate ids after the new panels.
    const seen = new Set<string>();
    for (const match of html.matchAll(/\sid="([^"]+)"/gu)) {
      const id = match[1] ?? "";
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  });

  test("keeps zero wave jargon and zero fast-profile branding user-visible", () => {
    const html = renderInspectorHtml({ nonce: "nonce-w33d-copy" });
    for (const surface of [html, INSPECTOR_CLIENT_JS]) {
      expect(surface).not.toContain("Wave ");
      expect(surface).not.toContain("WAVE ");
      expect(surface).not.toContain("W27F");
      expect(surface).not.toContain("profile: 'fast'");
      expect(surface).not.toContain("(fast profile)");
    }
    expect(INSPECTOR_CLIENT_JS).toContain("retireAutoScaffolding: true");
  });

  test("the top bar is decluttered and the one global job bar is docked under it", () => {
    const html = renderInspectorHtml({ nonce: "nonce-w33d-declutter" });
    const headerOpen = html.indexOf('<header class="topbar">');
    const headerClose = html.indexOf("</header>");
    const header = html.slice(headerOpen, headerClose);

    // Four nav tabs, and Advanced is one of them.
    for (const view of ["graph", "documents", "keys", "advanced"]) {
      expect(header).toContain(`data-view="${view}"`);
    }
    expect(header).toContain('id="tab-advanced"');
    // Brand, counters and the three tiny stack lights only: no scope picker,
    // no status pill, no separate Advanced button.
    expect(header).toContain('class="brand"');
    expect(header).toContain('id="graph-stats"');
    expect(header).toContain('id="stack-lights"');
    expect(header).not.toContain('id="scope-input"');
    expect(header).not.toContain('id="status-pill"');
    expect(header).not.toContain("nav__advanced");

    // Scope + status live in the Advanced auth bar.
    const authOpen = html.indexOf('class="auth-bar"');
    const authClose = html.indexOf('id="subtab-recall"');
    const authBar = html.slice(authOpen, authClose);
    expect(authBar).toContain('id="scope-input"');
    expect(authBar).toContain('id="status-pill"');
    expect(authBar).toContain('id="api-key-input"');
    expect(authBar).toContain('id="curator-token-input"');
    expect(authBar).toContain(">Scope</span>");

    // The single docked job bar + the offline strip sit right under the header.
    const dock = html.indexOf('class="topbar-dock"');
    expect(dock).toBeGreaterThan(headerClose);
    for (const id of [
      "global-job-bar",
      "global-job-spinner",
      "global-job-label",
      "global-job-percent",
      "global-job-track",
      "global-job-fill",
      "global-job-stop",
      "global-job-details-toggle",
      "global-job-details",
      "global-job-detail-chunks",
      "global-job-detail-entities",
      "global-job-detail-relations",
      "global-job-detail-beliefs",
      "global-job-detail-skipped",
      "global-job-detail-errors",
      "offline-banner",
      "offline-banner-text",
      "offline-retry",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('id="global-job-bar" data-mode="determinate" role="status" aria-live="polite" hidden');
    expect(html).toContain('id="global-job-stop" hidden>Stop</button>');
    expect(html).toContain(">Details ▾</button>");
    expect(html).toMatch(/id="global-job-details"[^>]*hidden/u);
    expect(html).toMatch(/id="offline-banner"[^>]*hidden/u);
    // The legacy strips survive for id parity but never paint a second wall.
    expect(html).toContain('id="graph-activity"');
    expect(html).toContain('id="docs-job-stop-btn"');

    // Documents: one primary Upload files + one secondary Connect source.
    expect(html).toContain('class="btn btn--accent" type="button" id="docs-add-source-btn"');
    expect(html).toContain('id="docs-add-source-btn"');
    expect(html).toContain(">Upload files</button>");
    expect(html).toContain('class="btn btn--ghost" type="button" id="docs-connect-btn"');
    expect(html).toContain(">Connect source</button>");
    expect(INSPECTOR_CLIENT_JS).toContain("docOpenSourcesPanel('upload')");
    expect(INSPECTOR_CLIENT_JS).toContain("docOpenSourcesPanel('git')");
    expect(INSPECTOR_CLIENT_JS).toContain("global-job-details-toggle");
    expect(INSPECTOR_CLIENT_JS).toContain("offline-banner");
    expect(INSPECTOR_CLIENT_JS).toContain("setOfflineBanner");
  });

  test("opening the Documents view costs exactly one documents read", async () => {
    resetCreated();
    const dom: Record<string, FakeNode> = {};
    for (const id of [
      "docs-table-host",
      "docs-search",
      "docs-filter",
      "docs-tier-filter",
      "docs-count",
      "docs-pagination",
      "docs-sources-panel",
      "docs-pane-upload",
      "docs-pane-git",
      "docs-pane-connectors",
      "docs-coverage-banner",
      "docs-coverage-title",
      "docs-coverage-percent",
      "docs-coverage-hint",
      "docs-coverage-bar",
      "docs-coverage-bar-fill",
      "docs-close-gaps-btn",
      "docs-reembed-btn",
    ]) {
      dom[id] = fakeNode();
    }
    dom["docs-sources-panel"]!.hidden = true;
    const restore = installDom(dom);
    const savedFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            total: 0,
            documents: [],
            coverage: {
              totalDocuments: 0,
              tierDDocuments: 0,
              unenrichedDocuments: 0,
              totalChunks: 0,
              enrichedChunks: 0,
              graphComplete: false,
            },
          }),
      };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        loadDocuments: (offset?: number) => Promise<unknown>;
        loadDocsCoverage: () => Promise<unknown>;
      }>(["loadDocuments", "loadDocsCoverage"], CLIENT_DOCUMENTS);

      const table = api.loadDocuments(0);
      // The activation path calls both; the coverage read joins the table one.
      api.loadDocsCoverage();
      await table;
      await new Promise((resolve) => setTimeout(resolve, 0));

      const documentReads = calls.filter((url) => url.startsWith("/v1/documents"));
      expect(documentReads).toHaveLength(1);
      expect(dom["docs-coverage-title"]?.textContent).toBe("No documents yet");
      expect(dom["docs-coverage-banner"]?.attrs["data-state"]).toBe("unknown");

      // A later explicit refresh is allowed to read once more.
      await api.loadDocsCoverage();
      expect(calls.filter((url) => url.startsWith("/v1/documents"))).toHaveLength(2);
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  test("Upload files opens the upload pane and Connect source opens the sync panes", () => {
    resetCreated();
    const panel = fakeNode({ hidden: true });
    const uploadPane = fakeNode();
    const gitPane = fakeNode({ hidden: true });
    const connectorsPane = fakeNode({ hidden: true });
    const uploadCta = fakeNode();
    const connectCta = fakeNode();
    const dom: Record<string, FakeNode> = {
      "docs-sources-panel": panel,
      "docs-add-source-btn": uploadCta,
      "docs-connect-btn": connectCta,
      "docs-sources-close": fakeNode(),
      "docs-pane-upload": uploadPane,
      "docs-pane-git": gitPane,
      "docs-pane-connectors": connectorsPane,
      "docs-tab-upload": fakeNode(),
      "docs-tab-git": fakeNode(),
      "docs-tab-connectors": fakeNode(),
      "docs-chip-upload": fakeNode(),
      "docs-chip-git": fakeNode(),
      "docs-chip-connectors": fakeNode(),
    };
    const restore = installDom(dom);
    try {
      const api = evalWithCore<{ docBindSourcesPanel: () => void }>(["docBindSourcesPanel"], CLIENT_DOCUMENTS);
      api.docBindSourcesPanel();

      uploadCta.handlers["click"]?.[0]?.({ preventDefault() {} });
      expect(panel.hidden).toBe(false);
      expect(uploadPane.hidden).toBe(false);
      expect(gitPane.hidden).toBe(true);
      expect(dom["docs-tab-upload"]?.attrs["aria-selected"]).toBe("true");

      connectCta.handlers["click"]?.[0]?.({ preventDefault() {} });
      expect(panel.hidden).toBe(false);
      expect(gitPane.hidden).toBe(false);
      expect(uploadPane.hidden).toBe(true);
      expect(dom["docs-tab-git"]?.attrs["aria-selected"]).toBe("true");
    } finally {
      restore();
    }
  });

  test("editing the API key reloads the open governance lists", async () => {
    resetCreated();
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_ad_demo" }),
      "conflicts-list": fakeNode(),
      "conflicts-note": fakeNode({ hidden: true }),
      "webhooks-list": fakeNode(),
      "webhooks-note": fakeNode({ hidden: true }),
      "write-capability-note": fakeNode({ hidden: true }),
      toast: fakeNode({ classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }),
    };
    const restore = installDom(dom);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    const timers: Array<() => void> = [];
    (globalThis as { window?: unknown }).window = {
      setTimeout: (callback: () => void) => {
        timers.push(callback);
        return timers.length;
      },
      clearTimeout: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      return { ok: true, status: 200, text: async () => "{}" };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        state: { health: unknown };
        scheduleGovernanceReload: () => void;
        refreshGovernanceLists: () => void;
      }>(
        ["state", "scheduleGovernanceReload", "refreshGovernanceLists"],
        `${CLIENT_CURATOR}\n${CLIENT_GOVERNANCE}`,
      );
      api.state.health = { apiKeyRequired: false };
      api.scheduleGovernanceReload();
      expect(timers.length).toBe(1);
      // Nothing is read until the operator stops typing.
      expect(calls).toHaveLength(0);
      timers[0]?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(calls.some((url) => url.startsWith("/v1/conflicts?scope="))).toBe(true);
      expect(calls.some((url) => url.startsWith("/v1/webhooks?scope="))).toBe(true);
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { window?: unknown }).window = savedWindow;
      restore();
    }
  });

  test("webhooks are admin-gated with clear copy for a write-only key", () => {
    const create = fakeNode();
    create.attrs["data-requires-admin"] = "true";
    const note = fakeNode({ hidden: true });
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_rw_demo" }),
      "webhooks-admin-note": note,
      "webhook-create-btn": create,
      "webhook-secret-reveal": fakeNode(),
    };
    const restore = installDom(dom, []);
    const savedDocument = (globalThis as { document?: unknown }).document as {
      querySelectorAll?: (selector: string) => FakeNode[];
    };
    (savedDocument as { querySelectorAll?: unknown }).querySelectorAll = (selector: string) =>
      selector === "[data-requires-admin]" ? [create] : [];
    try {
      const api = evalWithCore<{
        state: { health: unknown };
        hasWriteCapability: () => boolean;
        hasAdminCapability: () => boolean;
        applyAdminCapability: () => boolean;
      }>(["state", "hasWriteCapability", "hasAdminCapability", "applyAdminCapability"]);
      api.state.health = { apiKeyRequired: false };

      expect(api.hasWriteCapability()).toBe(true);
      expect(api.hasAdminCapability()).toBe(false);
      expect(api.applyAdminCapability()).toBe(false);
      expect(create.hidden).toBe(true);
      expect(create.disabled).toBe(true);
      expect(note.hidden).toBe(false);
      expect(note.textContent).toBe("Admin key required to manage webhooks.");

      // An admin key (or a custom operator key) may manage webhooks.
      dom["api-key-input"]!.value = "cortex_ad_demo";
      expect(api.hasAdminCapability()).toBe(true);
      expect(api.applyAdminCapability()).toBe(true);
      expect(create.hidden).toBe(false);
      expect(create.disabled).toBe(false);
      expect(note.hidden).toBe(true);
      dom["api-key-input"]!.value = "operator-custom-key";
      expect(api.hasAdminCapability()).toBe(true);
      dom["api-key-input"]!.value = "cortex_in_demo";
      expect(api.hasAdminCapability()).toBe(false);
    } finally {
      delete (savedDocument as { querySelectorAll?: unknown }).querySelectorAll;
      restore();
    }
  });

  test("the capability gate maps every key prefix the daemon mints", () => {
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "" }),
    };
    const restore = installDom(dom);
    try {
      const api = evalWithCore<{
        state: { health: unknown };
        hasWriteCapability: () => boolean;
        apiKeyRole: (key: string) => string;
        writeCapabilityReason: () => string;
      }>(["state", "hasWriteCapability", "apiKeyRole", "writeCapabilityReason"]);

      expect(api.apiKeyRole("cortex_ro_abc")).toBe("read");
      expect(api.apiKeyRole("cortex_in_abc")).toBe("ingest");
      expect(api.apiKeyRole("cortex_rw_abc")).toBe("write");
      expect(api.apiKeyRole("cortex_ad_abc")).toBe("admin");
      expect(api.apiKeyRole("operator-token")).toBe("custom");
      expect(api.apiKeyRole("")).toBe("");

      // No key + a daemon that requires none: local mode may write.
      api.state.health = { apiKeyRequired: false };
      (dom["api-key-input"] as FakeNode).value = "";
      expect(api.hasWriteCapability()).toBe(true);

      // No key + a daemon that requires one: no writes until a key is entered.
      api.state.health = { apiKeyRequired: true };
      expect(api.hasWriteCapability()).toBe(false);
      expect(api.writeCapabilityReason()).toContain("requires an API key");

      for (const [key, writable] of [
        ["cortex_ro_demo", false],
        ["cortex_in_demo", false],
        ["cortex_rw_demo", true],
        ["cortex_ad_demo", true],
        ["custom-operator-key", true],
      ] as const) {
        (dom["api-key-input"] as FakeNode).value = key;
        expect(api.hasWriteCapability()).toBe(writable);
      }

      (dom["api-key-input"] as FakeNode).value = "  cortex_ro_demo  ";
      expect(api.hasWriteCapability()).toBe(false);
      expect(api.writeCapabilityReason()).toContain("Read-only API key");
      (dom["api-key-input"] as FakeNode).value = "cortex_in_demo";
      expect(api.writeCapabilityReason()).toContain("Ingest-only API key");
    } finally {
      restore();
    }
  });

  test("applyWriteCapability hides and disables every mutating control", () => {
    const create = fakeNode();
    const accept = fakeNode();
    accept.attrs["data-requires-write"] = "true";
    const prune = fakeNode();
    prune.attrs["data-requires-write"] = "self";
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_ro_demo" }),
      "write-capability-note": fakeNode({ hidden: true }),
      "prune-execute-btn": prune,
    };
    const restore = installDom(dom, [accept, create, prune]);
    try {
      const api = evalWithCore<{
        state: { health: unknown };
        applyWriteCapability: () => boolean;
      }>(["state", "applyWriteCapability"]);
      api.state.health = { apiKeyRequired: false };

      expect(api.applyWriteCapability()).toBe(false);
      expect(accept.hidden).toBe(true);
      expect(accept.disabled).toBe(true);
      expect(accept.attrs["hidden"]).toBe("hidden");
      // 'self' gate: disabled by the capability, kept visible/enabled by its own module.
      expect(prune.disabled).toBe(true);
      expect(dom["write-capability-note"]?.hidden).toBe(false);
      expect(dom["write-capability-note"]?.textContent).toContain("Read-only API key");

      // A write key re-shows them and clears the note.
      (dom["api-key-input"] as FakeNode).value = "cortex_rw_demo";
      expect(api.applyWriteCapability()).toBe(true);
      expect(accept.hidden).toBe(false);
      expect(accept.disabled).toBe(false);
      expect(accept.attrs["hidden"]).toBeUndefined();
      expect(prune.disabled).toBe(false);
      expect(dom["write-capability-note"]?.hidden).toBe(true);
    } finally {
      restore();
    }
  });

  test("a 403 renders inline and never clears the operator's key", async () => {
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_rw_demo" }),
      "conflicts-list": fakeNode(),
      "conflicts-note": fakeNode({ hidden: true }),
      toast: fakeNode({ classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }),
    };
    const restore = installDom(dom);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    globalThis.fetch = (async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ success: false, error: "scope_forbidden", code: "scope_forbidden" }),
    })) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{ loadConflicts: () => Promise<void> }>(["loadConflicts"], CLIENT_CURATOR);
      await api.loadConflicts();
      const list = textOf(dom["conflicts-list"]);
      expect(list).toContain("CONFLICTS UNAVAILABLE");
      expect(list).toContain("403");
      expect(list).toContain("Your key is still set");
      expect(list).toContain("Raw detail");
      expect(list).not.toContain("NO OPEN CONTRADICTIONS");
      expect(dom["conflicts-note"]?.attrs["data-state"]).toBe("error");
      // The key is untouched — a refused write is not a logout.
      expect(dom["api-key-input"]?.value).toBe("cortex_rw_demo");
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { window?: unknown }).window = savedWindow;
      restore();
    }
  });

  test("the conflicts panel renders side-by-side evidence and resolves with a receipt", async () => {
    resetCreated();
    const list = fakeNode();
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_rw_demo" }),
      "conflicts-list": list,
      "conflicts-note": fakeNode({ hidden: true }),
      "confirm-dialog": fakeNode(),
      "confirm-title": fakeNode(),
      "confirm-eyebrow": fakeNode(),
      "confirm-body": fakeNode(),
      "confirm-cancel": fakeNode(),
      "confirm-ok": fakeNode(),
      "confirm-reason": fakeNode({ value: "" }),
      "confirm-reason-wrap": fakeNode({ hidden: true }),
      toast: fakeNode({ classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }),
    };
    const restore = installDom(dom);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    const group = {
      scopeId: "scope:private",
      claimKey: "claim:orion:location",
      detectedAt: 1_700_000_000_000,
      candidates: [
        {
          beliefId: "bl_side_a",
          claimKey: "claim:orion:location",
          content: "The ORION-88 payload is stored in Zurich.",
          standing: "contested",
          kind: "fact",
          assertedBy: "human:alice",
          recordedAt: 1_700_000_000_000,
          quotes: [{ evidenceId: "ev_vault", quote: "Helios Vault stores the ORION-88 payload in Zurich." }],
          derivedFrom: ["ev_vault"],
        },
        {
          beliefId: "bl_side_b",
          claimKey: "claim:orion:location",
          content: "The ORION-88 payload is stored in Oslo.",
          standing: "contested",
          kind: "fact",
          assertedBy: "human:bob",
          recordedAt: 1_700_000_100_000,
          quotes: [{ evidenceId: "ev_audit", quote: "The audit placed ORION-88 in Oslo." }],
          derivedFrom: ["ev_audit"],
        },
      ],
    };
    const posts: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      posts.push({ url: String(url), body });
      if (String(url).indexOf("/v1/conflicts/resolve") === 0) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              success: true,
              result: {
                scopeId: "scope:private",
                claimKey: "claim:orion:location",
                action: "accept_winner",
                winnerBeliefId: "bl_side_a",
                approvedBeliefId: "bl_side_a",
                retractedBeliefIds: ["bl_side_b"],
              },
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ success: true, scopeId: "scope:private", conflicts: [group] }),
      };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        bindDialog: () => void;
        loadConflicts: () => Promise<void>;
      }>(["bindDialog", "loadConflicts"], CLIENT_CURATOR);
      api.bindDialog();
      await api.loadConflicts();

      const rendered = textOf(list);
      expect(rendered).toContain("claim:orion:location");
      expect(rendered).toContain("The ORION-88 payload is stored in Zurich.");
      expect(rendered).toContain("The ORION-88 payload is stored in Oslo.");
      expect(rendered).toContain("Helios Vault stores the ORION-88 payload in Zurich.");
      expect(rendered).toContain("human:alice");
      expect(rendered).toContain("human:bob");
      expect(rendered).toContain("CONTESTED");
      expect(rendered).toContain("OPEN CONTRADICTION");
      // Two Accept buttons (one per side) and one Retract both.
      const acceptButtons = created.filter((node) => node.textContent === "ACCEPT THIS SIDE");
      expect(acceptButtons).toHaveLength(2);
      expect(created.filter((node) => node.textContent === "RETRACT BOTH")).toHaveLength(1);
      expect(acceptButtons[0]?.hidden).toBe(false);

      // Accept the first side: the confirm dialog demands a signed reason.
      acceptButtons[0]?.handlers["click"]?.[0]?.();
      expect(dom["confirm-title"]?.textContent).toContain("Accept this side");
      dom["confirm-reason"]!.value = "curator accepts the Zurich side";
      dom["confirm-ok"]?.handlers["click"]?.[0]?.();
      await new Promise((resolve) => setTimeout(resolve, 5));

      const resolvePost = posts.find((entry) => entry.url === "/v1/conflicts/resolve");
      if (!resolvePost) throw new Error("the panel never posted /v1/conflicts/resolve");
      expect(resolvePost.body).toEqual({
        scopeId: "scope:private",
        claimKey: "claim:orion:location",
        action: "accept_winner",
        reason: "curator accepts the Zurich side",
        winnerBeliefId: "bl_side_a",
      });

      // The signed receipt stays visible above the refreshed list.
      const withReceipt = textOf(list);
      expect(withReceipt).toContain("RESOLUTION RECEIPTS");
      expect(withReceipt).toContain("STANDING CHANGE");
      expect(withReceipt).toContain("WINNER → ACCEPTED");
      expect(withReceipt).toContain("RETRACTED");
      expect(withReceipt).toContain("bl_side_b");
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { window?: unknown }).window = savedWindow;
      restore();
    }
  });

  test("retract_both posts the exact conflict enum", async () => {
    resetCreated();
    const list = fakeNode();
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_rw_demo" }),
      "conflicts-list": list,
      "conflicts-note": fakeNode({ hidden: true }),
      "confirm-dialog": fakeNode(),
      "confirm-title": fakeNode(),
      "confirm-eyebrow": fakeNode(),
      "confirm-body": fakeNode(),
      "confirm-cancel": fakeNode(),
      "confirm-ok": fakeNode(),
      "confirm-reason": fakeNode({ value: "" }),
      "confirm-reason-wrap": fakeNode({ hidden: true }),
      toast: fakeNode({ classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }),
    };
    const restore = installDom(dom);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    const posts: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      posts.push({ url: String(url), body });
      if (String(url).indexOf("/v1/conflicts/resolve") === 0) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              success: true,
              result: {
                scopeId: "scope:private",
                claimKey: "claim:orion:location",
                action: "retract_both",
                retractedBeliefIds: ["bl_side_a", "bl_side_b"],
              },
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            scopeId: "scope:private",
            conflicts: [
              {
                scopeId: "scope:private",
                claimKey: "claim:orion:location",
                detectedAt: 1,
                candidates: [
                  { beliefId: "bl_side_a", claimKey: "claim:orion:location", content: "Zurich", standing: "contested", kind: "fact", assertedBy: "human:alice", recordedAt: 1, quotes: [], derivedFrom: [] },
                  { beliefId: "bl_side_b", claimKey: "claim:orion:location", content: "Oslo", standing: "contested", kind: "fact", assertedBy: "human:bob", recordedAt: 2, quotes: [], derivedFrom: [] },
                ],
              },
            ],
          }),
      };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{ bindDialog: () => void; loadConflicts: () => Promise<void> }>(
        ["bindDialog", "loadConflicts"],
        CLIENT_CURATOR,
      );
      api.bindDialog();
      await api.loadConflicts();
      const retract = created.find((node) => node.textContent === "RETRACT BOTH");
      retract?.handlers["click"]?.[0]?.();
      dom["confirm-reason"]!.value = "neither side is good enough";
      dom["confirm-ok"]?.handlers["click"]?.[0]?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
      const post = posts.find((entry) => entry.url === "/v1/conflicts/resolve");
      expect(post?.body).toEqual({
        scopeId: "scope:private",
        claimKey: "claim:orion:location",
        action: "retract_both",
        reason: "neither side is good enough",
      });
      expect(textOf(list)).toContain("ALL SIDES RETRACTED");
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { window?: unknown }).window = savedWindow;
      restore();
    }
  });

  test("the entity timeline renders bi-temporal bars, recorded markers and honest errors", async () => {
    resetCreated();
    const host = fakeNode();
    const dom: Record<string, FakeNode> = {
      "graph-inspector-timeline-body": host,
    };
    const restore = installDom(dom);
    const savedFetch = globalThis.fetch;
    let answer: Record<string, unknown> = { ok: true, status: 200 };
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      if (answer.ok === false) {
        return {
          ok: false,
          status: Number(answer.status),
          text: async () => JSON.stringify({ success: false, error: "scope_forbidden" }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(answer["body"]) };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{ graphLoadTimeline: (node: unknown) => Promise<void> }>(
        ["graphLoadTimeline"],
        CLIENT_GRAPH,
      );
      answer["body"] = {
        success: true,
        timeline: {
          scopeId: "scope:private",
          entity: { id: "ent_1", name: "Zurich", normalizedName: "zurich", kind: "place", aliases: ["ZRH"] },
          events: [
            {
              kind: "evidence",
              id: "ev_1",
              timestamp: 1_700_000_000_000,
              validAt: 1_700_000_000_000,
              recordedAt: 1_700_000_500_000,
              title: "Helios Vault briefing",
              summary: "Helios Vault stores the ORION-88 payload in Zurich.",
              sourceUri: "file:///seed/helios-vault.md",
              quotes: [{ evidenceId: "ev_1", quote: "Helios Vault stores the ORION-88 payload in Zurich." }],
            },
            {
              kind: "belief",
              id: "bl_1",
              timestamp: 1_700_100_000_000,
              validAt: 1_700_100_000_000,
              invalidAt: 1_700_200_000_000,
              recordedAt: 1_700_150_000_000,
              title: "claim:helios:operator",
              summary: "Nordlicht operates Helios Vault.",
              standing: "corroborated",
            },
          ],
        },
      };
      await api.graphLoadTimeline({ id: "ent_1", name: "Zurich" });

      expect(calls[0]).toBe("/v1/graph/entity/ent_1/timeline?scope=scope%3Aprivate");
      const rendered = textOf(host);
      expect(rendered).toContain("BI-TEMPORAL TIMELINE");
      expect(rendered).toContain("Zurich");
      expect(rendered).toContain("EVENTS · 2");
      expect(rendered).toContain("Helios Vault stores the ORION-88 payload in Zurich.");
      const bars = created.filter((node) => node.className === "timeline-bar");
      const markers = created.filter((node) => node.className === "timeline-marker");
      expect(bars).toHaveLength(2);
      expect(markers).toHaveLength(2);
      for (const bar of bars) {
        expect(bar.style["left"]).toMatch(/^\d+(\.\d+)?%$/);
        expect(bar.style["width"]).toMatch(/^\d+(\.\d+)?%$/);
      }
      for (const marker of markers) {
        expect(marker.style["left"]).toMatch(/^\d+(\.\d+)?%$/);
      }
      // The first event sits at the very start of the extent, the second later.
      expect(Number.parseFloat(String(bars[0]?.style["left"]))).toBeLessThan(2);
      expect(Number.parseFloat(String(markers[0]?.style["left"]))).toBeLessThan(2);
      expect(Number.parseFloat(String(bars[1]?.style["left"]))).toBeGreaterThan(40);
      // Clicking a marker opens the existing provenance/detail panel, not a new one.
      const provenanceEvents = markers[0]?.handlers["click"] ?? [];
      expect(provenanceEvents.length).toBe(1);
      provenanceEvents[0]?.();

      // A failed read is honest: the plain reason plus raw detail, never "no events".
      answer = { ok: false, status: 404 };
      host.children.length = 0;
      await api.graphLoadTimeline({ id: "ent_1", name: "Zurich" });
      const failure = textOf(host);
      expect(failure).toContain("TIMELINE UNAVAILABLE");
      expect(failure).toContain("404");
      expect(failure).toContain("Raw detail");
      expect(failure).not.toContain("NO TIMELINE EVENTS");
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  test("a read-only key hides the library and key mutations too", async () => {
    resetCreated();
    const tableHost = fakeNode();
    const keysList = fakeNode();
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_ro_demo" }),
      "docs-table-host": tableHost,
      "docs-search": fakeNode({ value: "" }),
      "docs-filter": fakeNode({ value: "all" }),
      "docs-tier-filter": fakeNode({ value: "all" }),
      "docs-count": fakeNode(),
      "docs-pagination": fakeNode(),
      "docs-sources-panel": fakeNode({ hidden: true }),
      "docs-pane-upload": fakeNode({ hidden: false }),
      "docs-pane-git": fakeNode({ hidden: true }),
      "docs-pane-connectors": fakeNode({ hidden: true }),
      "docs-coverage-banner": fakeNode(),
      "docs-coverage-title": fakeNode(),
      "docs-coverage-percent": fakeNode(),
      "docs-coverage-hint": fakeNode(),
      "docs-coverage-bar": fakeNode(),
      "docs-coverage-bar-fill": fakeNode(),
      "docs-close-gaps-btn": fakeNode({ hidden: true }),
      "docs-reembed-btn": fakeNode({ hidden: true }),
      "doc-upload-start": fakeNode({ disabled: true }),
      "keys-list": keysList,
      "keys-refresh": fakeNode(),
      "key-create-btn": fakeNode(),
      "write-capability-note": fakeNode({ hidden: true }),
      toast: fakeNode({ classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }),
    };
    const restore = installDom(dom, [dom["key-create-btn"]!]);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          success: true,
          total: 1,
          documents: [
            {
              sourceUri: "file:///seed/a.md",
              filename: "a.md",
              chunkCount: 2,
              enrichedChunks: 0,
              enrichmentStatus: "embedded",
            },
          ],
          coverage: {
            totalDocuments: 1,
            tierDDocuments: 0,
            embeddedDocuments: 1,
            unenrichedDocuments: 1,
            totalChunks: 2,
            enrichedChunks: 0,
          },
        }),
    })) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        state: { capabilities: unknown; health: unknown };
        applyWriteCapability: () => boolean;
        loadDocuments: (offset?: number) => Promise<unknown>;
        renderDocsCoverage: (coverage: unknown) => void;
        renderKeys: (keys: unknown[]) => void;
      }>(
        ["state", "applyWriteCapability", "loadDocuments", "renderDocsCoverage", "renderKeys"],
        `${CLIENT_DOCUMENTS}\n${CLIENT_KEYS}`,
      );
      api.state.health = { apiKeyRequired: false };
      api.state.capabilities = { llm: { active: true }, embeddings: { active: true } };
      expect(api.applyWriteCapability()).toBe(false);

      await api.loadDocuments(0);
      const rowMutations = created.filter(
        (node) => /^(Delete|Enrich)$/u.test(node.textContent) && node.getAttribute("data-requires-write") !== null,
      );
      expect(rowMutations.length).toBeGreaterThanOrEqual(2);
      for (const node of rowMutations) {
        expect(node.hidden).toBe(true);
        expect(node.disabled).toBe(true);
      }

      // The corpus gap actions stay gated even when a panel decides to show them.
      api.renderDocsCoverage({
        totalDocuments: 4,
        tierDDocuments: 1,
        embeddedDocuments: 3,
        unenrichedDocuments: 3,
        totalChunks: 8,
        enrichedChunks: 2,
      });
      expect(dom["docs-close-gaps-btn"]?.hidden).toBe(true);
      expect(dom["docs-close-gaps-btn"]?.disabled).toBe(true);
      expect(dom["doc-upload-start"]?.disabled).toBe(true);

      // API keys: create, disable and revoke are writes.
      expect(dom["key-create-btn"]?.hidden).toBe(true);
      expect(dom["key-create-btn"]?.disabled).toBe(true);
      api.renderKeys([{ id: "key_1", name: "ops-read", role: "read", isActive: true }]);
      const keyMutations = created.filter((node) => /^(Disable|Enable|Revoke)$/u.test(node.textContent));
      expect(keyMutations).toHaveLength(2);
      for (const node of keyMutations) {
        expect(node.hidden).toBe(true);
        expect(node.disabled).toBe(true);
      }

      // Positive control: an admin key sees the very same controls live.
      dom["api-key-input"]!.value = "cortex_ad_demo";
      expect(api.applyWriteCapability()).toBe(true);
      api.renderKeys([{ id: "key_2", name: "ops-admin", role: "admin", isActive: true }]);
      const adminKeyMutations = created.filter(
        (node) => /^(Disable|Enable|Revoke)$/u.test(node.textContent) && node.hidden === false,
      );
      expect(adminKeyMutations).toHaveLength(2);
      for (const node of adminKeyMutations) expect(node.disabled).toBe(false);
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { window?: unknown }).window = savedWindow;
      restore();
    }
  });

  test("the certificate card downloads signed JSON and verifies offline", async () => {
    resetCreated();
    const result = fakeNode();
    const downloadResult = fakeNode();
    const dom: Record<string, FakeNode> = {
      "cert-verify-result": result,
      "cert-verify-input": fakeNode({ value: "" }),
      "cert-download-result": downloadResult,
      "cert-tombstone-id": fakeNode({ value: "tmb_1234567890abcdef" }),
      "cert-recent": fakeNode(),
      toast: fakeNode({ classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }),
    };
    const restore = installDom(dom);
    const restoreWindow = installWindow();
    const savedFetch = globalThis.fetch;
    const certificate = {
      schemaVersion: 1,
      certificateId: "dcert_0123456789abcdef",
      issuedAt: 1_700_000_000_000,
      issuerPrincipalId: "human:inspector",
      issuerPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nABC\n-----END PUBLIC KEY-----",
      scopeId: "scope:private",
      tombstoneId: "tmb_1234567890abcdef",
      valueHash: "a".repeat(64),
      reason: "retention sweep",
      tombstoneCreatedAt: 1_700_000_000_000,
      tombstoneSignature: "ff",
      tombstoneSignedBy: "human:inspector",
      cryptoShredded: true,
      auditChainVerified: true,
      payloadHash: "b".repeat(64),
      signature: "cc",
    };
    const calls: Array<{ url: string; body: unknown }> = [];
    let verifyAnswer: Record<string, unknown> = { success: true, valid: true, issues: [] };
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      if (String(url).indexOf("/verify") > 0) {
        return { ok: true, status: 200, text: async () => JSON.stringify(verifyAnswer) };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ success: true, certificate, markdown: "# Deletion certificate" }),
      };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        governanceCertDownload: (id?: string) => Promise<void>;
        governanceCertVerify: () => Promise<void>;
        governanceRememberTombstones: (ids: string[]) => void;
      }>(["governanceCertDownload", "governanceCertVerify", "governanceRememberTombstones"], CLIENT_GOVERNANCE);

      await api.governanceCertDownload();
      expect(calls[0]?.url).toBe("/v1/audit/deletion-certificate/tmb_1234567890abcdef");
      const preview = textOf(downloadResult);
      expect(preview).toContain("SIGNED CERTIFICATE");
      expect(preview).toContain("dcert_0123456789abcdef");
      expect(preview).toContain("scope:private");
      expect(preview).toContain("CRYPTO SHREDDED");
      expect(preview).toContain("TRUE");

      // A valid certificate passes offline with the four structured fields.
      dom["cert-verify-input"]!.value = JSON.stringify(certificate);
      await api.governanceCertVerify();
      const verified = textOf(result);
      expect(verified).toContain("PASS");
      expect(verified).toContain("VALID");
      expect(verified).toContain("TOMBSTONE ID");
      expect(verified).toContain("tmb_1234567890abcdef");
      expect(verified).toContain("SCOPE");
      expect(verified).toContain("scope:private");
      expect(verified).toContain("KEY HANDLE");
      expect(verified).toContain("human:inspector");
      const verifyCall = calls.find((entry) => entry.url === "/v1/audit/deletion-certificate/verify");
      expect(verifyCall?.body).toEqual({ certificate });

      // A tampered certificate fails cleanly with the issues listed.
      verifyAnswer = { success: true, valid: false, issues: ["payload hash mismatch"] };
      await api.governanceCertVerify();
      const tampered = textOf(result);
      expect(tampered).toContain("FAIL");
      expect(tampered).toContain("payload hash mismatch");
      expect(tampered).not.toContain("PASS");

      // Invalid JSON never reaches the daemon.
      const before = calls.length;
      dom["cert-verify-input"]!.value = "{not json";
      await api.governanceCertVerify();
      expect(textOf(result)).toContain("NOT VALID JSON");
      expect(calls.length).toBe(before);

      // Tombstones from a forget result get a one-click certificate.
      api.governanceRememberTombstones(["tmb_from_forget_0001"]);
      expect(textOf(dom["cert-recent"])).toContain("tmb_from_forget_0001");
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  test("webhooks create with a one-time secret reveal and stay masked in the list", async () => {
    resetCreated();
    const list = fakeNode();
    const note = fakeNode({ hidden: true });
    const reveal = fakeNode({ hidden: true });
    const revealValue = fakeNode();
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_ad_demo" }),
      "webhooks-list": list,
      "webhooks-note": note,
      "webhook-secret-reveal": reveal,
      "webhook-secret-reveal-value": revealValue,
      "webhook-url": fakeNode({ value: "http://127.0.0.1:9/hook" }),
      "webhook-name": fakeNode({ value: "ops" }),
      "webhook-secret": fakeNode({ value: "whsec_demo_secret" }),
      "webhook-create-btn": fakeNode(),
      "webhook-event-watch-delta": fakeNode({ checked: true }),
      "webhook-event-conflict-detected": fakeNode({ checked: false }),
      "webhook-event-sync-completed": fakeNode({ checked: false }),
      "webhook-event-sync-failed": fakeNode({ checked: false }),
      "confirm-dialog": fakeNode(),
      "confirm-title": fakeNode(),
      "confirm-eyebrow": fakeNode(),
      "confirm-body": fakeNode(),
      "confirm-cancel": fakeNode(),
      "confirm-ok": fakeNode(),
      "confirm-reason": fakeNode({ value: "" }),
      "confirm-reason-wrap": fakeNode({ hidden: true }),
      toast: fakeNode({ classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }),
    };
    const restore = installDom(dom);
    const restoreWindow = installWindow();
    const savedFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    let hooks: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (url: string, init?: { body?: string; method?: string }) => {
      const target = String(url);
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ url: target, method: String(init?.method || "GET"), body });
      if (target === "/v1/webhooks" && init?.method === "POST") {
        const created = {
          id: "whk_1",
          scopeId: "scope:private",
          name: "ops",
          url: "http://127.0.0.1:9/hook",
          events: ["watch.delta"],
          enabled: true,
          hasSecret: true,
          consecutiveFailures: 0,
          createdAt: 1_700_000_000_000,
        };
        hooks = [created];
        return { ok: true, status: 201, text: async () => JSON.stringify({ success: true, webhook: created }) };
      }
      if (target.indexOf("/test") > 0) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              success: true,
              delivered: true,
              delivery: { webhookId: "whk_1", deliveryId: "whd_1", ok: true, attempts: 1, statusCode: 202, durationMs: 4 },
            }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, scopeId: "scope:private", webhooks: hooks }) };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        governanceLoadWebhooks: () => Promise<void>;
        governanceCreateWebhook: () => Promise<void>;
        governanceTestWebhook: (hook: unknown, outcome: FakeNode, control: FakeNode) => Promise<void>;
        governanceDeleteWebhook: (hook: unknown, card: FakeNode) => void;
        bindDialog: () => void;
      }>(
        [
          "governanceLoadWebhooks",
          "governanceCreateWebhook",
          "governanceTestWebhook",
          "governanceDeleteWebhook",
          "bindDialog",
        ],
        CLIENT_GOVERNANCE,
      );
      api.bindDialog();
      await api.governanceLoadWebhooks();
      expect(textOf(list)).toContain("NO WATCH WEBHOOKS");

      await api.governanceCreateWebhook();
      const create = calls.find((entry) => entry.url === "/v1/webhooks" && entry.method === "POST");
      expect(create?.body).toEqual({
        scopeId: "scope:private",
        url: "http://127.0.0.1:9/hook",
        name: "ops",
        secret: "whsec_demo_secret",
        events: ["watch.delta"],
      });
      // The secret is revealed once, then only ever masked in the list.
      expect(reveal.hidden).toBe(false);
      expect(revealValue.textContent).toBe("whsec_demo_secret");
      const masked = textOf(list);
      expect(masked).toContain("http://127.0.0.1:9/hook");
      expect(masked).toContain("SET · MASKED");
      expect(masked).toContain("WATCH.DELTA");
      expect(masked).not.toContain("whsec_demo_secret");

      // A test ping renders the delivery outcome inline.
      const outcome = fakeNode();
      const control = fakeNode();
      await api.governanceTestWebhook(hooks[0], outcome, control);
      expect(calls.some((entry) => entry.url === "/v1/webhooks/whk_1/test")).toBe(true);
      const ping = textOf(outcome);
      expect(ping).toContain("DELIVERED");
      expect(ping).toContain("HTTP 202");

      // Delete goes through DELETE /v1/webhooks/:id after an explicit confirm.
      api.governanceDeleteWebhook(hooks[0], fakeNode());
      expect(calls.some((entry) => entry.method === "DELETE")).toBe(false);
      dom["confirm-ok"]?.handlers["click"]?.[0]?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
      const deleted = calls.find((entry) => entry.url === "/v1/webhooks/whk_1");
      expect(deleted?.method).toBe("DELETE");
    } finally {
      globalThis.fetch = savedFetch;
      restoreWindow();
      restore();
    }
  });

  test("the prune card previews first and only then offers the destructive run", async () => {
    resetCreated();
    const preview = fakeNode();
    const execute = fakeNode({ hidden: true, disabled: true });
    const warning = fakeNode({ hidden: true });
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_rw_demo" }),
      "prune-preview": preview,
      "prune-execute-btn": execute,
      "prune-warning": warning,
      "prune-stale-days": fakeNode({ value: "0" }),
      "prune-task-ttl-days": fakeNode({ value: "0" }),
      "prune-limit": fakeNode({ value: "0" }),
      "prune-hard-forget": fakeNode({ checked: false }),
      "prune-reason": fakeNode({ value: "quarterly retention sweep" }),
      "confirm-dialog": fakeNode(),
      "confirm-title": fakeNode(),
      "confirm-eyebrow": fakeNode(),
      "confirm-body": fakeNode(),
      "confirm-cancel": fakeNode(),
      "confirm-ok": fakeNode(),
      "confirm-reason": fakeNode({ value: "" }),
      "confirm-reason-wrap": fakeNode({ hidden: true }),
      toast: fakeNode({ classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }),
    };
    const restore = installDom(dom);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    const calls: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ url: String(url), body });
      const report = {
        scopeId: "scope:private",
        now: 1_700_000_000_000,
        dryRun: body?.dryRun === true,
        scannedEvidence: 12,
        scannedBeliefs: 4,
        expiredEvidenceIds: ["ev_old_1", "ev_old_2"],
        expiredBeliefIds: ["bl_old_1"],
        pinnedSkipped: 1,
        prunedEvidenceCount: body?.dryRun === true ? 0 : 2,
        prunedBeliefCount: body?.dryRun === true ? 0 : 1,
      };
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, report }) };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        bindDialog: () => void;
        applyGovernanceGates: () => void;
        governancePruneDryRun: () => Promise<void>;
        governancePruneExecute: () => Promise<void>;
        governanceResetPrune: () => void;
      }>(
        [
          "bindDialog",
          "applyGovernanceGates",
          "governancePruneDryRun",
          "governancePruneExecute",
          "governanceResetPrune",
        ],
        CLIENT_GOVERNANCE,
      );
      api.bindDialog();
      api.applyGovernanceGates();
      expect(execute.hidden).toBe(true);

      await api.governancePruneDryRun();
      const dry = calls[0];
      expect(dry?.url).toBe("/v1/prune");
      const dryBody = dry?.body as Record<string, unknown>;
      expect(dryBody["scopeId"]).toBe("scope:private");
      expect(dryBody["dryRun"]).toBe(true);
      expect(typeof dryBody["now"]).toBe("number");
      expect(dryBody["reason"]).toBe("quarterly retention sweep");
      const previewText = textOf(preview);
      expect(previewText).toContain("DRY RUN PREVIEW");
      expect(previewText).toContain("WOULD RETRACT 2");
      expect(previewText).toContain("WOULD WITHDRAW 1");
      expect(previewText).toContain("ev_old_1");
      expect(previewText).toContain("DRY RUN · NOTHING CHANGED");
      expect(warning.hidden).toBe(false);
      expect(warning.textContent).toContain("DESTRUCTIVE");

      // Only after a reviewed dry run does the destructive button appear.
      expect(execute.hidden).toBe(false);
      expect(execute.disabled).toBe(false);

      await api.governancePruneExecute();
      expect(dom["confirm-title"]?.textContent).toContain("Run the prune sweep");
      dom["confirm-reason"]!.value = "retention deadline";
      dom["confirm-ok"]?.handlers["click"]?.[0]?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
      const destructive = calls.filter((entry) => entry.url === "/v1/prune");
      const finalBody = destructive[destructive.length - 1]?.body as Record<string, unknown>;
      expect(finalBody["dryRun"]).toBe(false);
      expect(finalBody["reason"]).toBe("retention deadline");
      expect(textOf(preview)).toContain("PRUNE EXECUTED");
      expect(textOf(preview)).toContain("RETRACTED 2");
      // The review is consumed: a second run needs a fresh preview.
      expect(execute.hidden).toBe(true);

      // Changing an option invalidates the review.
      await api.governancePruneDryRun();
      expect(execute.hidden).toBe(false);
      dom["prune-stale-days"]!.value = "30";
      api.governanceResetPrune();
      expect(execute.hidden).toBe(true);
      expect(warning.hidden).toBe(true);
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { window?: unknown }).window = savedWindow;
      restore();
    }
  });

  test("a read-only key hides every mutating governance control", async () => {
    resetCreated();
    const list = fakeNode();
    const dom: Record<string, FakeNode> = {
      "api-key-input": fakeNode({ value: "cortex_ro_demo" }),
      "conflicts-list": list,
      "conflicts-note": fakeNode({ hidden: true }),
      "webhooks-list": fakeNode(),
      "webhooks-note": fakeNode({ hidden: true }),
      "curator-groups": fakeNode(),
      "curator-note": fakeNode(),
      "write-capability-note": fakeNode({ hidden: true }),
      toast: fakeNode({ classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }),
    };
    const restore = installDom(dom);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    };
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          success: true,
          scopeId: "scope:private",
          conflicts: [
            {
              scopeId: "scope:private",
              claimKey: "claim:orion:location",
              detectedAt: 1,
              candidates: [
                { beliefId: "bl_a", claimKey: "claim:orion:location", content: "Zurich", standing: "contested", kind: "fact", assertedBy: "human:alice", recordedAt: 1, quotes: [], derivedFrom: [] },
                { beliefId: "bl_b", claimKey: "claim:orion:location", content: "Oslo", standing: "contested", kind: "fact", assertedBy: "human:bob", recordedAt: 2, quotes: [], derivedFrom: [] },
              ],
            },
          ],
          webhooks: [
            { id: "whk_1", scopeId: "scope:private", name: "ops", url: "http://127.0.0.1:9/hook", events: ["watch.delta"], enabled: true, hasSecret: true, consecutiveFailures: 0, createdAt: 1 },
          ],
        }),
    })) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        state: { health: unknown };
        applyWriteCapability: () => boolean;
        loadConflicts: () => Promise<void>;
        governanceLoadWebhooks: () => Promise<void>;
        renderCuratorGroups: (groups: unknown[], note: string) => void;
      }>(
        ["state", "applyWriteCapability", "loadConflicts", "governanceLoadWebhooks", "renderCuratorGroups"],
        CLIENT_CURATOR + CLIENT_GOVERNANCE,
      );
      api.state.health = { apiKeyRequired: false };
      api.applyWriteCapability();
      await api.loadConflicts();
      await api.governanceLoadWebhooks();

      const mutating = created.filter(
        (node) =>
          node.getAttribute("data-requires-write") !== null ||
          node.getAttribute("data-requires-admin") !== null,
      );
      expect(mutating.length).toBeGreaterThanOrEqual(5);
      for (const node of mutating) {
        expect(node.hidden).toBe(true);
        expect(node.disabled).toBe(true);
        expect(node.attrs["hidden"]).toBe("hidden");
      }
      // Webhooks are admin-only: the list controls are admin-gated.
      const adminOnly = created.filter((node) => node.getAttribute("data-requires-admin") !== null);
      expect(adminOnly.length).toBeGreaterThanOrEqual(1);
      expect(dom["write-capability-note"]?.hidden).toBe(false);
      expect(dom["write-capability-note"]?.textContent).toContain("Read-only API key");

      // Curator approvals and retractions are writes too, and are built gated.
      api.renderCuratorGroups(
        [
          {
            claimKey: "claim:helios:operator",
            beliefs: [
              {
                id: "bl_curator_1",
                claimKey: "claim:helios:operator",
                content: "Nordlicht operates Helios Vault.",
                standing: "proposed",
                payloadHash: "payload-hash",
                citations: [],
              },
            ],
          },
        ],
        "SOURCE · test",
      );
      const curatorMutations = created.filter(
        (node) => node.getAttribute("data-requires-write") !== null && /^(APPROVE|RETRACT)$/u.test(node.textContent),
      );
      expect(curatorMutations).toHaveLength(2);
      for (const node of curatorMutations) {
        expect(node.hidden).toBe(true);
        expect(node.disabled).toBe(true);
      }
    } finally {
      globalThis.fetch = savedFetch;
      (globalThis as { window?: unknown }).window = savedWindow;
      restore();
    }
  });

  test("inspector and sign-in shell use unified Cortex brand colors (#e88e38 / #fac56d) and favicon", () => {
    const html = renderInspectorHtml();
    expect(html).toContain("--accent: #e88e38;");
    expect(html).toContain("--accent-secondary: #fac56d;");
    expect(html).toContain('rel="icon" type="image/svg+xml"');
    expect(html).not.toMatch(/#f97316|#fb923c|#fdba74|#ff9500/i);
  });
});
