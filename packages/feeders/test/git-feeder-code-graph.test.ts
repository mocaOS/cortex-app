/**
 * Wave 31 Slice 31A-2 — wire Wave 30H code-as-graph into the live GitFeeder.
 *
 * Pins that tracked code files (`.ts/.py/.go/.rs`) become structured,
 * deterministic Code-as-Graph Evidence (symbols, imports, calls and exact
 * line spans) while prose keeps the existing raw-text path. Also pins that
 * incremental edits and deletions retract stale code chunks, and that
 * `codeGraph: false` falls back to raw-text ingestion.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type EvidenceRecord,
} from "@mocaos/cortex-core";
import { extractCodeGraph, renderCodeGraphMarkdown } from "@mocaos/cortex-parsers";

import { chunkMarkdown, GitFeeder, verifyChunkTiling } from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    (cleanups.pop() as () => void)();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function setup() {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:feeder", "human");
  engine.registerPrincipal(human);
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function initRepo(prefix: string): string {
  const repo = tempDir(prefix);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "tester@example.com"]);
  git(repo, ["config", "user.name", "Tester"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  return repo;
}

function write(repo: string, path: string, content: string): void {
  const absolute = join(repo, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function commitAll(repo: string, message: string): string {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

function metadata(record: EvidenceRecord): Record<string, unknown> {
  return (record.metadata ?? {}) as Record<string, unknown>;
}

function contentOf(record: EvidenceRecord): string {
  return String(record.content ?? "");
}

function recordsFor(records: EvidenceRecord[], suffix: string): EvidenceRecord[] {
  return records.filter((record) => String(record.sourceUri ?? "").endsWith(suffix));
}

function symbolsOf(record: EvidenceRecord): string[] {
  const value = metadata(record).codeSymbols;
  return Array.isArray(value) ? value.map((entry) => String(entry)) : [];
}

const TS_SOURCE = `import { helper } from "./helper";

export class ConfigLoader {
  load(): number {
    return helper();
  }
}

export function loadConfig(): number {
  const loader = new ConfigLoader();
  return loader.load();
}
`;

const PY_SOURCE = `from pathlib import Path

def load(path):
    data = Path(path).read_text()
    return parse(data)

def parse(text):
    return text.strip()
`;

const GO_SOURCE = `package main

import "fmt"

func NewServer(name string) string {
    return fmt.Sprint(name)
}
`;

const RS_SOURCE = `use crate::config::Settings;

pub fn start_server(settings: Settings) -> bool {
    helper(settings)
}

fn helper(settings: Settings) -> bool {
    true
}
`;

const README_SOURCE = `# Readme

## Overview

This repository holds prose documentation only — no code symbols here.
`;

describe("GitFeeder code-as-graph wiring", () => {
  test("supported code files become structured evidence with exact spans and metadata", async () => {
    const repo = initRepo("cortex-git-cg-");
    const repoName = basename(repo);
    write(repo, "src/app.ts", TS_SOURCE);
    write(repo, "src/lib.py", PY_SOURCE);
    write(repo, "src/main.go", GO_SOURCE);
    write(repo, "src/lib.rs", RS_SOURCE);
    write(repo, "README.md", README_SOURCE);
    const commit = commitAll(repo, "seed mixed tree");

    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });
    const stats = await feeder.sync();
    expect(stats.initialSync).toBe(true);
    expect(stats.filesAdded).toBe(5);

    const evidence = engine.listEvidence(scopeId);
    const ts = recordsFor(evidence, "/src/app.ts");
    const py = recordsFor(evidence, "/src/lib.py");
    const go = recordsFor(evidence, "/src/main.go");
    const rs = recordsFor(evidence, "/src/lib.rs");
    const readme = recordsFor(evidence, "/README.md");
    expect(ts.length).toBeGreaterThan(0);
    expect(py.length).toBeGreaterThan(0);
    expect(go.length).toBeGreaterThan(0);
    expect(rs.length).toBeGreaterThan(0);
    expect(readme.length).toBeGreaterThan(0);

    // Every code chunk carries the structured file metadata.
    for (const record of [...ts, ...py, ...go, ...rs]) {
      const meta = metadata(record);
      expect(meta.feeder).toBe("git");
      expect(meta.gitCommit).toBe(commit);
      expect(typeof meta.codeLanguage).toBe("string");
      expect(Number(meta.codeSymbolCount)).toBeGreaterThan(0);
      expect(Number(meta.codeImportCount)).toBeGreaterThanOrEqual(0);
      expect(Number(meta.codeEdgeCount)).toBeGreaterThan(0);
      expect(Array.isArray(meta.codeSymbols)).toBe(true);
      expect(String(meta.gitPath)).toMatch(/^src\//);
    }

    // TypeScript: class + method + function with exact 1-based spans.
    const tsSymbols = new Set(ts.flatMap(symbolsOf));
    expect(tsSymbols.has("class:ConfigLoader:3-7")).toBe(true);
    expect(tsSymbols.has("method:load:4-6")).toBe(true);
    expect(tsSymbols.has("function:loadConfig:9-12")).toBe(true);
    expect(metadata(ts[0] as EvidenceRecord).codeLanguage).toBe("typescript");
    expect(Number(metadata(ts[0] as EvidenceRecord).codeImportCount)).toBe(1);
    expect(ts.some((record) => contentOf(record).includes("src/app.ts:9-12"))).toBe(true);
    expect(
      ts.some(
        (record) =>
          contentOf(record).includes("export function loadConfig") &&
          contentOf(record).includes("src/app.ts:9-12"),
      ),
    ).toBe(true);
    // The rendered graph preserves the imported callee edge as call evidence.
    expect(ts.some((record) => contentOf(record).includes("./helper#helper"))).toBe(true);

    // Python: top-level functions with imports.
    const pySymbols = new Set(py.flatMap(symbolsOf));
    expect(pySymbols.has("function:load:3-5")).toBe(true);
    expect(pySymbols.has("function:parse:7-8")).toBe(true);
    expect(metadata(py[0] as EvidenceRecord).codeLanguage).toBe("python");
    expect(py.some((record) => contentOf(record).includes("src/lib.py:3-5"))).toBe(true);
    expect(py.some((record) => contentOf(record).includes("pathlib"))).toBe(true);

    // Go: function + package import.
    const goSymbols = new Set(go.flatMap(symbolsOf));
    expect(goSymbols.has("function:NewServer:5-7")).toBe(true);
    expect(metadata(go[0] as EvidenceRecord).codeLanguage).toBe("go");
    expect(go.some((record) => contentOf(record).includes("src/main.go:5-7"))).toBe(true);
    expect(go.some((record) => contentOf(record).includes("fmt"))).toBe(true);

    // Rust: two functions + use import.
    const rsSymbols = new Set(rs.flatMap(symbolsOf));
    expect(rsSymbols.has("function:start_server:3-5")).toBe(true);
    expect(rsSymbols.has("function:helper:7-9")).toBe(true);
    expect(metadata(rs[0] as EvidenceRecord).codeLanguage).toBe("rust");
    expect(rs.some((record) => contentOf(record).includes("src/lib.rs:3-5"))).toBe(true);
    expect(rs.some((record) => contentOf(record).includes("crate::config::Settings"))).toBe(true);

    // Prose keeps the existing raw-text path: no code metadata, raw content.
    for (const record of readme) {
      expect(metadata(record).codeLanguage).toBeUndefined();
      expect(metadata(record).codeSymbols).toBeUndefined();
      expect(metadata(record).gitPath).toBe("README.md");
    }
    expect(readme.some((record) => contentOf(record).includes("prose documentation only"))).toBe(true);

    // Every code chunk sourceUri keeps the feeder's stable git:// scheme.
    for (const record of [...ts, ...py, ...go, ...rs]) {
      expect(String(record.sourceUri).startsWith(`git://${repoName}/`)).toBe(true);
      expect(record.sourceClass).toBe("git_commit");
    }

    // Recallable by symbol / function name.
    for (const [query, suffix] of [
      ["loadConfig", "/src/app.ts"],
      ["parse", "/src/lib.py"],
      ["NewServer", "/src/main.go"],
      ["start_server", "/src/lib.rs"],
    ] as const) {
      const recall = await engine.recall({ scopeId, query, k: 20 });
      expect(recall.items.some((item) => String(item.sourceUri ?? "").endsWith(suffix))).toBe(true);
    }
  });

  test("rendered code-graph markdown tiles cleanly and preserves exact spans", () => {
    const extraction = extractCodeGraph(TS_SOURCE, "src/app.ts");
    const rendered = renderCodeGraphMarkdown(extraction);
    const chunks = chunkMarkdown(`git://repo/src/app.ts`, rendered.markdown);
    const report = verifyChunkTiling(rendered.markdown, chunks);
    expect(report.ok).toBe(true);
    expect(report.coverageRatio).toBe(1);
    expect(report.missingLines).toEqual([]);
    expect(report.outOfOrderChunks).toEqual([]);
    const loadConfig = chunks.find((chunk) => chunk.context.includes("src/app.ts:9-12"));
    expect(loadConfig).toBeDefined();
    expect(loadConfig!.context).toContain("export function loadConfig");
  });

  test("incremental edits update code-graph chunks and retract stale symbols", async () => {
    const repo = initRepo("cortex-git-cg-inc-");
    write(
      repo,
      "src/alpha.ts",
      `export function alpha(): number {\n  return 1;\n}\n\nexport function beta(): number {\n  return 2;\n}\n`,
    );
    commitAll(repo, "two functions");

    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });
    const initial = await feeder.sync();
    expect(initial.filesAdded).toBe(1);

    const first = engine.listEvidence(scopeId);
    const betaRecords = recordsFor(first, "/src/alpha.ts").filter((record) =>
      contentOf(record).includes("beta"),
    );
    expect(betaRecords.length).toBeGreaterThan(0);
    const alphaRecord = recordsFor(first, "/src/alpha.ts").find((record) =>
      contentOf(record).includes("export function alpha"),
    );
    expect(alphaRecord).toBeDefined();

    write(
      repo,
      "src/alpha.ts",
      `export function alpha(): number {\n  return 1;\n}\n\nexport function gamma(): number {\n  return 3;\n}\n`,
    );
    commitAll(repo, "rename beta to gamma");

    const incremental = await feeder.sync();
    expect(incremental.filesModified).toBe(1);
    expect(incremental.chunksAdded).toBeGreaterThanOrEqual(1);
    expect(incremental.chunksForgotten).toBeGreaterThanOrEqual(1);
    expect(incremental.chunksRetained).toBeGreaterThanOrEqual(1);

    // Removed symbol chunks are retracted; unchanged symbol chunk is retained.
    for (const record of betaRecords) {
      expect(engine.getEvidence(record.id)?.status).toBe("retracted");
    }
    const second = engine.listEvidence(scopeId);
    const current = recordsFor(second, "/src/alpha.ts");
    expect(current.some((record) => contentOf(record).includes("beta"))).toBe(false);
    expect(current.some((record) => contentOf(record).includes("gamma"))).toBe(true);
    expect(current.some((record) => contentOf(record).includes("export function alpha"))).toBe(true);
    expect(second.map((record) => record.id)).toContain(alphaRecord!.id);
    expect(new Set(current.flatMap(symbolsOf)).has("function:gamma:5-7")).toBe(true);

    const recallGamma = await engine.recall({ scopeId, query: "gamma", k: 20 });
    expect(recallGamma.items.some((item) => item.content.includes("gamma"))).toBe(true);
    const recallBeta = await engine.recall({ scopeId, query: "beta", k: 20 });
    expect(recallBeta.items.some((item) => String(item.content).includes("beta"))).toBe(false);
  });

  test("deleting a code file retracts all of its code-graph chunks", async () => {
    const repo = initRepo("cortex-git-cg-del-");
    write(repo, "src/gone.ts", `export function gone(): number {\n  return 42;\n}\n`);
    write(repo, "src/keep.ts", `export function keep(): number {\n  return 7;\n}\n`);
    commitAll(repo, "two code files");

    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });
    await feeder.sync();

    const before = engine.listEvidence(scopeId);
    const goneRecords = recordsFor(before, "/src/gone.ts");
    const keepRecords = recordsFor(before, "/src/keep.ts");
    expect(goneRecords.length).toBeGreaterThan(0);
    expect(keepRecords.length).toBeGreaterThan(0);
    expect(goneRecords.some((record) => contentOf(record).includes("src/gone.ts:1-3"))).toBe(true);

    rmSync(join(repo, "src/gone.ts"));
    commitAll(repo, "delete gone.ts");

    const stats = await feeder.sync();
    expect(stats.filesDeleted).toBe(1);

    for (const record of goneRecords) {
      expect(engine.getEvidence(record.id)?.status).toBe("retracted");
    }
    const after = engine.listEvidence(scopeId);
    expect(recordsFor(after, "/src/gone.ts")).toHaveLength(0);
    for (const record of keepRecords) {
      expect(after.map((entry) => entry.id)).toContain(record.id);
    }

    const recallGone = await engine.recall({ scopeId, query: "gone", k: 20 });
    expect(recallGone.items.some((item) => String(item.sourceUri ?? "").endsWith("/src/gone.ts"))).toBe(false);
  });

  test("codeGraph: false ingests code files as raw text", async () => {
    const repo = initRepo("cortex-git-cg-off-");
    write(repo, "src/plain.ts", `export function plainThing(): number {\n  return 7;\n}\n`);
    commitAll(repo, "plain code file");

    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({
      repoDir: repo,
      engine,
      signer: human,
      scopeId,
      codeGraph: false,
    });
    await feeder.sync();

    const records = recordsFor(engine.listEvidence(scopeId), "/src/plain.ts");
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(metadata(record).codeLanguage).toBeUndefined();
      expect(metadata(record).codeSymbols).toBeUndefined();
      expect(metadata(record).codeSymbolCount).toBeUndefined();
      expect(contentOf(record)).not.toContain("route: code");
    }
    expect(records.some((record) => contentOf(record).includes("export function plainThing"))).toBe(true);
  });
});
