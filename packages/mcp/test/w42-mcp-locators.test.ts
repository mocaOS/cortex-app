/**
 * Wave 42 D1 — structured evidence locators projected onto the MCP surface.
 *
 * Red proofs:
 *   1. `cortex_recall` attaches a structured `locator` and a compact
 *      `locator_label` to evidence items for PDF pages, spreadsheet tables
 *      and `vision://` derived captions.
 *   2. A belief's structured citations carry the cited evidence's locator
 *      too (page + section), never dropping the coordinates on the way out.
 *   3. `TOOLS.md` stays byte-identical to the live registry and the surface
 *      remains exactly eight tools (OB-15).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { TOOL_NAMES, createMcpHttpHandler, renderToolsMarkdown } from "../src/index.ts";

const PROTOCOL_META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
const SCOPE = "scope:w42loc";
const QUERY = "w42locator pelican sentinel";

interface Harness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  tool: (name: string, args: Record<string, unknown>) => Promise<any>;
}

function makeHarness(): Harness {
  const engine = new CortexEngine();
  const human = generateKeypair("pr_human", "human");
  const agent = generateKeypair("pr_agent", "agent", "machine-1", "pr_human");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  engine.createScope({ id: SCOPE, name: SCOPE, kind: "team" }, human);
  const handler = createMcpHttpHandler(engine, agent, { defaultScopeId: SCOPE });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const response = await handler(
      new Request("http://127.0.0.1:8787/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "tools/call",
          params: { name, arguments: args, _meta: PROTOCOL_META },
        }),
      }),
    );
    const body = (await response.json()) as any;
    return body.result;
  };
  return { engine, human, tool };
}

interface Fixture {
  harness: Harness;
  pdfId: string;
  xlsxId: string;
  visionId: string;
  beliefId: string;
}

async function seedFixture(): Promise<Fixture> {
  const harness = makeHarness();
  const { engine, human } = harness;

  const pdf = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: `${QUERY} the supplier shall deliver by 2027-03-01.`,
      sourceUri: "upload://Supplier%20Agreement.pdf",
      sourceClass: "human_document",
      assertedBy: human.principalId,
      metadata: {
        headingPath: ["Page 17", "8.2"],
        heading: "8.2",
        startLine: 42,
        endLine: 58,
      },
    },
    human,
  );

  const xlsx = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: `${QUERY} budget table follows.\n\n## Forecast 2027\n\n| Metric | Value |\n| --- | --- |\n| Revenue | 42 |\n`,
      sourceUri: "upload://budget.xlsx",
      sourceClass: "human_document",
      assertedBy: human.principalId,
    },
    human,
  );

  const vision = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: `${QUERY} slide four shows the rollout badge.`,
      sourceUri: "vision://upload://arch.pptx#slide-4",
      sourceClass: "agent_artifact",
      assertedBy: human.principalId,
      metadata: {
        parentSourceUri: "upload://arch.pptx",
        pageNumber: 4,
        imageSha256: "a".repeat(64),
      },
    },
    human,
  );

  const belief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "fact",
      claimKey: "w42:supplier:delivery",
      content: `${QUERY} the supplier delivers by 2027-03-01.`,
      derivedFrom: [pdf.id],
    },
    human,
  );

  return { harness, pdfId: pdf.id, xlsxId: xlsx.id, visionId: vision.id, beliefId: belief.id };
}

function itemById(body: any, id: string): any {
  return (body.items as any[]).find((item) => item.id === id);
}

describe("W42 D1 structured locators on MCP recall", () => {
  test("evidence items carry structured locator + crisp label for PDF, XLSX and vision", async () => {
    const fixture = await seedFixture();
    const result = await fixture.harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: SCOPE,
      k: 10,
    });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;
    expect(body.status).toBe("ok");

    const pdfItem = itemById(body, fixture.pdfId);
    expect(pdfItem).toBeDefined();
    expect(pdfItem.locator.kind).toBe("page");
    expect(pdfItem.locator.page).toBe(17);
    expect(pdfItem.locator.section).toBe("8.2");
    expect(pdfItem.locator_label).toBe("Supplier Agreement.pdf \u00b7 p. 17 \u00b7 \u00a78.2");

    const xlsxItem = itemById(body, fixture.xlsxId);
    expect(xlsxItem).toBeDefined();
    expect(xlsxItem.locator.kind).toBe("table_cell");
    expect(xlsxItem.locator.sheet).toBe("Forecast 2027");
    expect(xlsxItem.locator_label).toBe("budget.xlsx \u00b7 Forecast 2027");

    const visionItem = itemById(body, fixture.visionId);
    expect(visionItem).toBeDefined();
    expect(visionItem.locator.kind).toBe("image");
    expect(visionItem.locator.derivedCaption).toBe(true);
    expect(visionItem.locator.page).toBe(4);
    expect(visionItem.locator.parentSourceUri).toBe("upload://arch.pptx");
    expect(visionItem.locator.imageSha256).toBe("a".repeat(64));
    expect(visionItem.locator_label).toBe(
      "arch.pptx \u00b7 p. 4 \u00b7 image (derived caption)",
    );
  });

  test("belief citations carry the cited evidence locator and label", async () => {
    const fixture = await seedFixture();
    const result = await fixture.harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: SCOPE,
      k: 10,
    });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;

    const beliefItem = itemById(body, fixture.beliefId);
    expect(beliefItem).toBeDefined();
    expect(beliefItem.type).toBe("belief");
    expect(beliefItem.citations.length).toBeGreaterThan(0);
    const citation = beliefItem.citations[0];
    expect(citation.evidence_id).toBe(fixture.pdfId);
    expect(citation.locator.kind).toBe("page");
    expect(citation.locator.page).toBe(17);
    expect(citation.locator.section).toBe("8.2");
    expect(citation.locator_label).toBe("Supplier Agreement.pdf \u00b7 p. 17 \u00b7 \u00a78.2");
  });

  test("OB-15 stays intact: eight tools and TOOLS.md bytes match the registry", () => {
    expect(TOOL_NAMES.length).toBe(8);
    const committed = readFileSync(new URL("../TOOLS.md", import.meta.url), "utf8");
    expect(committed).toBe(renderToolsMarkdown());
  });
});
