/**
 * Hermetic tests for the `/ui` "Build knowledge graph" panel (View 05).
 *
 * Covers the rendered markup, the daemon endpoint reference, the client's
 * textContent-only rendering and the idempotent-build copy.
 */

import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../src/index.ts";
import { CLIENT_GRAPH_BUILD } from "../src/client/graph-build.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";

function evalGraphBuild<T>(names: string[]): T {
  const factory = new Function(
    `${CLIENT_GRAPH_BUILD}
     function $(id) { return document.getElementById(id); }
     return { ${names.map((name) => `${name}: ${name}`).join(", ")} };`,
  );
  return factory() as T;
}

describe("build knowledge graph panel", () => {
  test("renders the card at the top of 05 Ingest", () => {
    const html = renderInspectorHtml({ nonce: "nonce-graph-build" });
    expect(html).toContain('id="graph-build-title"');
    expect(html).toContain("Build knowledge graph");
    expect(html).toContain("POST /v1/graph/build");
    for (const id of [
      "graph-build-max-entities",
      "graph-build-max-relations",
      "graph-build-start",
      "graph-build-result",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('value="2000"');
    expect(html).toContain('value="20000"');
    expect(html).toContain("BUILD KNOWLEDGE GRAPH");
    expect(html).toContain("zero-LLM Auto-KG entities");
    expect(html).toContain("idempotent, safe to repeat");
    // The panel sits inside View 05 and before the upload panels.
    const viewIndex = html.indexOf('id="view-ingest"');
    const panelIndex = html.indexOf('id="graph-build-title"');
    const uploadIndex = html.indexOf('id="ingest-upload-title"');
    expect(viewIndex).toBeGreaterThanOrEqual(0);
    expect(panelIndex).toBeGreaterThan(viewIndex);
    expect(panelIndex).toBeLessThan(uploadIndex);
  });

  test("wires the client to the build endpoint and refreshes the graph", () => {
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/graph/build");
    expect(INSPECTOR_CLIENT_JS).toContain("bindGraphBuild()");
    expect(INSPECTOR_CLIENT_JS).toContain("startGraphBuild()");
    expect(INSPECTOR_CLIENT_JS).toContain("renderGraphBuildResult");
    expect(INSPECTOR_CLIENT_JS).toContain("refreshIngestedGraph()");
    expect(CLIENT_GRAPH_BUILD).toContain("scopeValue()");
    expect(CLIENT_GRAPH_BUILD).toContain("maxEntities");
    expect(CLIENT_GRAPH_BUILD).toContain("maxRelations");
    expect(CLIENT_GRAPH_BUILD).not.toContain("innerHTML");
    expect(CLIENT_GRAPH_BUILD).toContain("textContent");
  });

  test("clamps the numeric inputs before posting", () => {
    const { graphBuildNumber } = evalGraphBuild<{
      graphBuildNumber(id: string, fallback: number, min: number): number;
    }>(["graphBuildNumber"]);
    const inputs: Record<string, { value: string }> = {
      "graph-build-max-entities": { value: "0" },
      "graph-build-max-relations": { value: "-5" },
    };
    const savedDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      getElementById: (id: string) => inputs[id] ?? null,
    };
    try {
      // The module's `$()` helper prefers `document.getElementById`.
      expect(graphBuildNumber("graph-build-max-entities", 2000, 1)).toBe(1);
      expect(graphBuildNumber("graph-build-max-relations", 20000, 0)).toBe(0);
      expect(graphBuildNumber("missing-input", 2000, 1)).toBe(2000);
    } finally {
      (globalThis as { document?: unknown }).document = savedDocument;
    }
  });
});
