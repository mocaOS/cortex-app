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
  test("renders the stats strip, calm toolbar and canvas inspector", () => {
    const html = renderInspectorHtml({ nonce: "nonce-graph" });
    for (const id of [
      "graph-stats",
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
      "graph-inspector-title",
      "graph-inspector-body",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    // Connected-only is checked by default; the node limit is 100.
    expect(html).toMatch(/id="graph-connected-only" type="checkbox" checked/u);
    expect(html).toContain('<option value="100" selected>100</option>');
    for (const limit of ["50", "200", "350"]) {
      expect(html).toContain(`<option value="${limit}">${limit}</option>`);
    }
    expect(html.indexOf('id="graph-stats"')).toBeLessThan(html.indexOf('id="graph-canvas"'));
  });

  test("rebuild is uncapped: no maxEntities / maxRelations inputs remain", () => {
    const html = renderInspectorHtml({ nonce: "nonce-graph-uncapped" });
    expect(html).not.toContain("graph-build-max-entities");
    expect(html).not.toContain("graph-build-max-relations");
    expect(INSPECTOR_CLIENT_JS).not.toContain("maxEntities");
    expect(INSPECTOR_CLIENT_JS).not.toContain("maxRelations");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/graph/build");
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
