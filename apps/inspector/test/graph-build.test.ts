/**
 * Hermetic tests for the `/ui` Graph view (View 2) and its lazy core /
 * neighborhood projection.
 *
 * Covers the rendered toolbar markup, the daemon endpoints, the uncapped
 * rebuild (no maxEntities / maxRelations knobs) and the textContent-only
 * client rendering.
 */

import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../src/index.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";
import { CLIENT_GRAPH } from "../src/client/graph.ts";

function evalGraph<T>(names: string[]): T {
  const factory = new Function(
    `${CLIENT_GRAPH}
     function $(id) { return document.getElementById(id); }
     return { ${names.map((name) => `${name}: ${name}`).join(", ")} };`,
  );
  return factory() as T;
}

describe("graph view markup", () => {
  test("renders the compact stats bar, floating HUD and canvas inspector", () => {
    const html = renderInspectorHtml({ nonce: "nonce-graph" });
    for (const id of [
      "graph-stats",
      "graph-stats-more-btn",
      "graph-stats-popover",
      "graph-search",
      "graph-search-results",
      "graph-connected-only",
      "graph-limit",
      "graph-reload",
      "graph-rebuild-btn",
      "graph-canvas",
      "graph-hint",
      "graph-zoom-in",
      "graph-zoom-out",
      "graph-zoom-reset",
      "graph-inspector",
      "graph-inspector-close",
      "graph-inspector-title",
      "graph-inspector-body",
      "graph-tier-pill",
      "graph-close-gaps-btn",
      "graph-reembed-btn",
      "graph-activity",
      "graph-activity-spinner",
      "graph-activity-label",
      "graph-activity-track",
      "graph-activity-fill",
      "graph-empty-cta",
      "graph-empty-title",
      "graph-empty-text",
      "graph-go-documents",
      "graph-show-all-entities",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    // Connected-only is checked by default; the node limit is 100.
    expect(html).toMatch(/id="graph-connected-only" type="checkbox" checked/u);
    expect(html).toContain('<option value="100" selected>100</option>');
    for (const limit of ["50", "200", "350"]) {
      expect(html).toContain(`<option value="${limit}">${limit}</option>`);
    }
    // The counters live in the topbar (with the four nav tabs and the tiny
    // stack lights); the canvas owns the view body.
    expect(html.indexOf('id="graph-stats"')).toBeLessThan(html.indexOf('id="graph-canvas"'));
    const headerOpen = html.indexOf('<header class="topbar">');
    const headerClose = html.indexOf("</header>");
    expect(html.indexOf('id="graph-stats"')).toBeGreaterThan(headerOpen);
    expect(html.indexOf('id="graph-stats"')).toBeLessThan(headerClose);
    expect(html.indexOf('id="tab-advanced"')).toBeGreaterThan(headerOpen);
    expect(html.indexOf('id="tab-advanced"')).toBeLessThan(headerClose);
    expect(html).toContain('data-view="graph"');
    expect(html.indexOf('data-view="graph"')).toBeLessThan(html.indexOf('data-view="documents"'));
    // The empty-graph CTA overlays the canvas and starts hidden.
    expect(html).toContain('id="graph-empty-cta" role="region" aria-label="Empty graph" hidden');
    expect(html).toContain("Upload documents →");
    expect(html).toContain("Show disconnected entities");
  });

  test("rebuild is uncapped: no maxEntities / maxRelations inputs remain", () => {
    const html = renderInspectorHtml({ nonce: "nonce-graph-uncapped" });
    expect(html).not.toContain("graph-build-max-entities");
    expect(html).not.toContain("graph-build-max-relations");
    expect(INSPECTOR_CLIENT_JS).not.toContain("maxEntities");
    expect(INSPECTOR_CLIENT_JS).not.toContain("maxRelations");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/graph/build");
  });

  test("the activity strip carries both determinate and indeterminate modes in one accent", () => {
    const html = renderInspectorHtml({ nonce: "nonce-graph-activity-css" });
    expect(html).toContain(".graph-activity {");
    expect(html).toContain(".graph-activity__spinner {");
    expect(html).toContain(".graph-activity__fill {");
    expect(html).toContain('.graph-activity[data-mode="indeterminate"] .graph-activity__fill');
    expect(html).toContain("@keyframes graph-activity-sweep");
    expect(html).toContain("animation: spin 780ms linear infinite");
    expect(html).toContain("border-top-color: var(--accent)");
    expect(CLIENT_GRAPH).toContain("'Rebuilding… '");
    // One short label for the global bar, no duplicated verbose wall.
    expect(CLIENT_GRAPH).toContain("'Rebuilding graph…'");
    expect(CLIENT_GRAPH).toContain("showGlobalJobBar");
    expect(CLIENT_GRAPH).toContain("graphActivityHideLegacy");
    expect(CLIENT_GRAPH).toContain("graphRebuildStopTimer");
    expect(CLIENT_GRAPH).toContain("renderGraphActivityProgress");
    expect(INSPECTOR_CLIENT_JS).toContain("publishReembedProgress");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/reembed/status?scope=");
  });
});

describe("graph client runtime", () => {
  test("loads lazily through core / neighborhood / entity routes", () => {
    for (const route of [
      "/v1/graph/core",
      "/v1/graph/neighborhood",
      "/v1/graph/entity",
      "/v1/graph/build",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(route);
    }
    expect(INSPECTOR_CLIENT_JS).toContain("bindGraphControls()");
    expect(INSPECTOR_CLIENT_JS).toContain("loadGraph(");
    expect(INSPECTOR_CLIENT_JS).toContain("refreshGraphView");
    expect(INSPECTOR_CLIENT_JS).toContain("refreshIngestedGraph");
    expect(INSPECTOR_CLIENT_JS).toContain("connectedOnly=");
    expect(INSPECTOR_CLIENT_JS).not.toContain(".innerHTML");
    expect(CLIENT_GRAPH).not.toContain(".innerHTML");
  });

  test("defaults to connected-only and a 100-node core", () => {
    const global = globalThis as { document?: unknown };
    const saved = global.document;
    global.document = { getElementById: () => null };
    try {
      const graph = evalGraph<{
        graphConnectedOnlyValue: () => boolean;
        graphLimitValue: () => number;
      }>(["graphConnectedOnlyValue", "graphLimitValue"]);
      expect(graph.graphConnectedOnlyValue()).toBe(true);
      expect(graph.graphLimitValue()).toBe(100);
    } finally {
      global.document = saved;
    }
  });

  test("the graph view is full-screen and the canvas is sized without style writes", () => {
    const html = renderInspectorHtml({ nonce: "nonce-graph-full" });
    expect(html).toContain("body.is-graph-view");
    expect(html).toContain("html.is-graph-view, body.is-graph-view { height: 100dvh; overflow: hidden; }");
    expect(html).toContain("body.is-graph-view .graph-shell {");
    expect(html).toContain("body.is-graph-view .canvas-wrap {");
    expect(html).toContain("body.is-graph-view .inspector {");
    expect(html).toContain("body.is-graph-view .footer { display: none; }");

    // The client toggles the body/html class from the tab router.
    expect(INSPECTOR_CLIENT_JS).toContain("classList.toggle('is-graph-view'");
    // Sizing reads the client box, never getBoundingClientRect, and never styles.
    expect(CLIENT_GRAPH).toContain("wrap.clientWidth");
    expect(CLIENT_GRAPH).toContain("wrap.clientHeight");
    expect(CLIENT_GRAPH).not.toContain("canvas.style.height");
    expect(CLIENT_GRAPH).not.toContain("canvas.style.width");
    expect(CLIENT_GRAPH).not.toContain("parentElement.getBoundingClientRect");
    // The empty CTA, Tier D pill and gap enrichment are wired.
    expect(CLIENT_GRAPH).toContain("graphUpdateEmptyCta");
    expect(CLIENT_GRAPH).toContain("graph-go-documents");
    expect(CLIENT_GRAPH).toContain("graph-show-all-entities");
    expect(CLIENT_GRAPH).toContain("graphUpdateTierPill");
    expect(CLIENT_GRAPH).toContain("graph-close-gaps-btn");
    expect(CLIENT_GRAPH).toContain("graph-reembed-btn");
    expect(CLIENT_GRAPH).toContain("graph-activity");
    expect(html).toContain('id="docs-reembed-btn"');
    expect(INSPECTOR_CLIENT_JS).toContain("startEnrichmentJob");
    expect(INSPECTOR_CLIENT_JS).toContain("sourceUri");
    expect(INSPECTOR_CLIENT_JS).not.toContain("canvas.style.height");
  });

  test("graphFromCore drops dangling edges and dedupes pair+predicate", () => {
    const graph = evalGraph<{
      graphFromCore: (data: unknown) => {
        nodes: Array<{ id: string }>;
        links: Array<{ predicate: string; weight: number }>;
        stats: Record<string, unknown>;
      };
      graphCountLabel: (value: unknown) => string;
    }>(["graphFromCore", "graphCountLabel"]).graphFromCore({
      stats: { documents: 3, entities: 2, relations: 1, communities: 0 },
      nodes: [
        { id: "a", name: "Alpha", degree: 4 },
        { id: "b", name: "Beta", degree: 1 },
      ],
      edges: [
        { source: "a", target: "b", predicate: "mentions", weight: 2 },
        { source: "b", target: "a", predicate: "mentions", weight: 3 },
        { source: "b", target: "missing", predicate: "mentions" },
      ],
    });
    expect(graph.nodes.map((node) => node.id).sort()).toEqual(["a", "b"]);
    expect(graph.links).toHaveLength(1);
    expect(graph.links[0]?.predicate).toBe("mentions");
    expect(graph.links[0]?.weight).toBe(2);
    expect(graph.stats.entities).toBe(2);

    const { graphCountLabel } = evalGraph<{ graphCountLabel: (value: unknown) => string }>([
      "graphCountLabel",
    ]);
    expect(graphCountLabel(1234567)).toBe("1,234,567");
    expect(graphCountLabel(-42)).toBe("-42");
    expect(graphCountLabel(undefined)).toBe("0");
  });
});
