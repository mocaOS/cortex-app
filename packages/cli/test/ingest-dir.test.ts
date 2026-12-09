/**
 * Wave 11: `cortex ingest-dir` — recursive document-tree import.
 *
 * One hermetic surface, no network: a temp directory with 25 mixed
 * `.md` / `.html` / `.csv` files is walked recursively, parsed through
 * `@mocaos/cortex-parsers` and written through `recordEvidenceBatch()`.
 * The test asserts every file produced signed, active evidence, that recall
 * finds the imported prose, and that the `--json` envelope has the documented
 * `{ files, evidence, failed, elapsedMs }` shape.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID } from "@mocaos/cortex-core";

import {
  commandIngestDir,
  openCliContext,
  parseArgv,
  runCli,
  type CliContext,
  type CliRunResult,
} from "../src/index.ts";

type Json = Record<string, any>;

const dirs: string[] = [];
const contexts: CliContext[] = [];

afterEach(() => {
  for (const ctx of contexts.splice(0)) {
    try {
      ctx.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

/** 25 mixed documents across nested folders; the runbook phrase is in `a-00.md`. */
function seedDocumentTree(root: string): string[] {
  const written: string[] = [];
  const write = (relativePath: string, content: string): void => {
    const path = join(root, relativePath);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content, "utf8");
    written.push(path);
  };

  for (let index = 0; index < 10; index += 1) {
    const label = String(index).padStart(2, "0");
    write(
      `notes/a-${label}.md`,
      [
        `# Runbook note ${label}`,
        "",
        index === 0
          ? "The Frankfurt replica is promoted within four minutes of a primary failure."
          : `Operational note ${label} covers routine on-call rotation details.`,
        "",
        `Every failover is logged in the institutional runbook (note ${label}).`,
      ].join("\n"),
    );
  }
  for (let index = 0; index < 8; index += 1) {
    const label = String(index).padStart(2, "0");
    write(
      `pages/b-${label}.html`,
      [
        "<!doctype html><html><head>",
        `<title>Vendor page ${label}</title></head><body>`,
        `<h1>Vendor page ${label}</h1>`,
        `<p>Vendor contract ${label} lists the regional support windows.</p>`,
        "</body></html>",
      ].join("\n"),
    );
  }
  for (let index = 0; index < 7; index += 1) {
    const label = String(index).padStart(2, "0");
    write(
      `tables/c-${label}.csv`,
      [
        "vendor,region,rto_ms",
        `vendor-${label}-a,region-${index},${100 + index}`,
        `vendor-${label}-b,region-${index},${200 + index}`,
      ].join("\n"),
    );
  }
  return written;
}

describe("cortex ingest-dir", () => {
  test("imports 25 mixed documents as recallable evidence via commandIngestDir", async () => {
    const dataDir = tempDir("cortex-ingest-dir-data-");
    const docsDir = tempDir("cortex-ingest-dir-docs-");
    const written = seedDocumentTree(docsDir);
    expect(written.length).toBe(25);

    const ctx = openCliContext({
      dataDir,
      env: { CORTEX_PRINCIPAL_ID: "agent:ingest-dir" },
    });
    contexts.push(ctx);

    const args = parseArgv(["ingest-dir", docsDir]);
    const outcome = await commandIngestDir(args, ctx);
    expect(outcome.exitCode).toBeUndefined();
    expect(outcome.data["command"]).toBe("ingest-dir");
    expect(outcome.data["files"]).toBe(25);
    expect(outcome.data["evidence"]).toBe(25);
    expect(outcome.data["failed"]).toBe(0);
    expect((outcome.data["failures"] as unknown[]).length).toBe(0);
    expect(typeof outcome.data["elapsedMs"]).toBe("number");
    expect((outcome.data["evidenceIds"] as string[]).length).toBe(25);

    // Every record is signed, active evidence in the private scope.
    const engine = new CortexEngine({ dbPath: ctx.dbPath });
    try {
      for (const id of outcome.data["evidenceIds"] as string[]) {
        const record = engine.getEvidence(id);
        expect(record?.status).toBe("active");
        expect(record?.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
        expect(record?.sourceUri?.startsWith("file://")).toBe(true);
      }
      const recall = await engine.recall({
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        query: "Frankfurt replica failover runbook",
        k: 5,
      });
      expect(recall.items.length).toBeGreaterThan(0);
      expect(recall.fencedContext).toContain("Frankfurt replica");
    } finally {
      engine.close();
    }
  }, 60_000);

  test("--json envelope exposes files/evidence/failed/elapsedMs and honours --chunk", async () => {
    const dataDir = tempDir("cortex-ingest-dir-cli-data-");
    const docsDir = tempDir("cortex-ingest-dir-cli-docs-");
    const written = seedDocumentTree(docsDir);
    const longPath = join(docsDir, "notes", "long.md");
    writeFileSync(
      longPath,
      ["# Long document", "", ...Array.from({ length: 200 }, (_, i) => `Paragraph ${i} about resilience drills.`)].join(
        "\n\n",
      ),
      "utf8",
    );
    expect(written.length).toBe(25);

    const result = await runCli(["ingest-dir", docsDir, "--chunk", "--json"], {
      env: { CORTEX_PRINCIPAL_ID: "agent:ingest-dir-cli", CORTEX_DATA_DIR: dataDir },
    });
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.success).toBe(true);
    expect(data.command).toBe("ingest-dir");
    expect(data.files).toBe(26);
    expect(data.failed).toBe(0);
    expect(data.elapsedMs).toBeGreaterThanOrEqual(0);
    // --chunk splits the long document, so evidence outnumbers files.
    expect(data.evidence).toBeGreaterThan(data.files);
    expect(data.evidenceIds.length).toBe(data.evidence);
  }, 60_000);
});
