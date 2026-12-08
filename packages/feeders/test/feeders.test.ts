import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type EvidenceRecord,
} from "@mocaos/cortex-core";

import {
  chunkMarkdown,
  FolderFeeder,
  GitFeeder,
  type Chunk,
} from "../src/index.ts";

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

function setup() {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:feeder", "human");
  engine.registerPrincipal(human);
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function metadata(record: EvidenceRecord): Record<string, unknown> {
  return (record.metadata ?? {}) as Record<string, unknown>;
}

function byChunk(records: EvidenceRecord[], needle: string): EvidenceRecord | undefined {
  return records.find((record) =>
    String(record.content ?? "").includes(needle),
  );
}

const NOTES = [
  "# Alpha",
  "",
  "First paragraph about embeddings and vector search.",
  "",
  "## Beta",
  "",
  "Second paragraph about tombstone retraction and forgetting.",
  "",
  "```ts",
  "const alpha = 1;",
  "",
  "const beta = 2;",
  "```",
  "",
].join("\n");

describe("chunkMarkdown", () => {
  test("keeps fenced code blocks atomic and never splits them", () => {
    const chunks = chunkMarkdown("file://notes.md", NOTES, { maxChars: 40 });
    const code = chunks.find((chunk) => chunk.content.includes("```ts")) as Chunk;
    expect(code).toBeDefined();
    expect(code.content).toContain("const alpha = 1;");
    expect(code.content).toContain("const beta = 2;");
    expect(code.content.trim().endsWith("```")).toBe(true);
    // Atomic: the fence exceeds maxChars but is still one chunk.
    expect(code.content.length).toBeGreaterThan(40);
    expect(code.headingPath).toEqual(["Alpha", "Beta"]);
    expect(code.context.startsWith("Alpha > Beta\n\n")).toBe(true);
  });

  test("assigns stable content-addressed ids and respects maxChars for prose", () => {
    const first = chunkMarkdown("file://notes.md", NOTES, { maxChars: 60 });
    const second = chunkMarkdown("file://notes.md", NOTES, { maxChars: 60 });
    expect(second).toEqual(first);
    const ids = new Set(first.map((chunk) => chunk.id));
    expect(ids.size).toBe(first.length);
    for (const chunk of first) {
      if (!chunk.content.includes("```")) expect(chunk.content.length).toBeLessThanOrEqual(60);
      expect(chunk.id).toMatch(/^ch_[0-9a-f]{64}$/);
    }
    const otherUri = chunkMarkdown("file://other.md", NOTES, { maxChars: 60 });
    expect(otherUri[0]?.id).not.toBe(first[0]?.id);
  });

  test("splits a long paragraph on sentence boundaries without overlap", () => {
    const sentence = "Vectors capture semantic meaning in a compact numeric form.";
    const text = `# Long\n\n${`${sentence} `.repeat(20).trim()}`;
    const chunks = chunkMarkdown("file://long.md", text, { maxChars: 120 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.content.length).toBeLessThanOrEqual(120);
    const joined = chunks.map((chunk) => chunk.content).join(" ");
    expect(joined).toContain(sentence);
    for (const chunk of chunks) expect(chunk.headingPath).toEqual(["Long"]);
  });
});

describe("FolderFeeder", () => {
  test("incremental ingest, chunk delta on edit and retraction on delete", async () => {
    const root = tempDir("cortex-folder-");
    const notePath = join(root, "notes.md");
    writeFileSync(notePath, NOTES, "utf8");
    const { engine, human, scopeId } = setup();
    const feeder = new FolderFeeder({
      root,
      engine,
      signer: human,
      scopeId,
      statePath: join(root, ".cortex", "folder-feeder.json"),
    });

    const initial = await feeder.sync();
    expect(initial.filesAdded).toBe(1);
    expect(initial.chunksAdded).toBe(3);
    const original = engine.listEvidence(scopeId);
    expect(original.length).toBe(3);
    const alpha = byChunk(original, "embeddings and vector search") as EvidenceRecord;
    const beta = byChunk(original, "tombstone retraction") as EvidenceRecord;
    const code = byChunk(original, "const alpha = 1;") as EvidenceRecord;
    for (const record of original) {
      expect(record.sourceClass).toBe("local_file");
      expect(record.sourceUri).toBe("file://notes.md");
      expect(String(metadata(record).filePath)).toBe("notes.md");
    }
    expect(alpha.id).not.toBe(beta.id);

    const rescan = await feeder.sync();
    expect(rescan.filesUnchanged).toBe(1);
    expect(rescan.chunksAdded).toBe(0);
    expect(rescan.chunksForgotten).toBe(0);
    expect(rescan.chunksRetained).toBe(3);
    const afterRescan = engine.listEvidence(scopeId);
    expect(afterRescan.map((record) => record.id)).toEqual(original.map((record) => record.id));

    writeFileSync(
      notePath,
      NOTES.replace(
        "Second paragraph about tombstone retraction and forgetting.",
        "Second paragraph now covers provenance and lineage tracking.",
      ),
      "utf8",
    );
    const edited = await feeder.sync();
    expect(edited.filesModified).toBe(1);
    expect(edited.chunksAdded).toBe(1);
    expect(edited.chunksForgotten).toBe(1);
    expect(edited.chunksRetained).toBe(2);
    expect(engine.getEvidence(beta.id)?.status).toBe("retracted");
    const afterEdit = engine.listEvidence(scopeId);
    expect(afterEdit.length).toBe(3);
    expect(afterEdit.map((record) => record.id)).toContain(alpha.id);
    expect(afterEdit.map((record) => record.id)).toContain(code.id);
    expect(afterEdit.map((record) => record.id)).not.toContain(beta.id);
    const recallEdit = await engine.recall({ scopeId, query: "provenance lineage", k: 5 });
    expect(recallEdit.items.some((item) => item.content.includes("provenance"))).toBe(true);

    rmSync(notePath);
    const deleted = await feeder.sync();
    expect(deleted.filesDeleted).toBe(1);
    expect(deleted.chunksForgotten).toBe(3);
    expect(engine.listEvidence(scopeId).length).toBe(0);
    const recallDeleted = await engine.recall({ scopeId, query: "provenance lineage", k: 5 });
    expect(recallDeleted.items.some((item) => item.content.includes("provenance"))).toBe(false);
    expect(engine.getEvidence(alpha.id)?.status).toBe("retracted");
  });
});

describe("GitFeeder", () => {
  test("initial sync then incremental commit delta retracts deletions and adds changes", async () => {
    const repo = tempDir("cortex-git-");
    const repoName = basename(repo);
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "tester@example.com"]);
    git(repo, ["config", "user.name", "Tester"]);
    git(repo, ["config", "commit.gpgsign", "false"]);

    writeFileSync(
      join(repo, "alpha.md"),
      "# Alpha\n\nAlpha paragraph about embeddings in the alpha source.\n\n## Part\n\nBeta paragraph about retraction.\n",
      "utf8",
    );
    writeFileSync(
      join(repo, "beta.md"),
      "# Beta\n\nZebrafish marker content that will be deleted.\n",
      "utf8",
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "one"]);
    const firstCommit = git(repo, ["rev-parse", "HEAD"]).trim();

    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });

    const initial = await feeder.sync();
    expect(initial.initialSync).toBe(true);
    expect(initial.commit).toBe(firstCommit);
    expect(initial.filesAdded).toBe(2);
    const afterFirst = engine.listEvidence(scopeId);
    expect(afterFirst.length).toBe(initial.chunksAdded);
    const alpha = byChunk(afterFirst, "embeddings in the alpha source") as EvidenceRecord;
    const zebrafish = byChunk(afterFirst, "Zebrafish marker") as EvidenceRecord;
    expect(alpha).toBeDefined();
    expect(zebrafish).toBeDefined();
    for (const record of afterFirst) {
      expect(record.sourceClass).toBe("git_commit");
      expect(String(record.sourceUri).startsWith(`git://${repoName}/`)).toBe(true);
      const meta = metadata(record);
      expect(meta.gitRepo).toBe(repoName);
      expect(meta.gitCommit).toBe(firstCommit);
      expect(String(meta.gitAuthor)).toContain("Tester");
      expect(typeof meta.gitPath).toBe("string");
    }

    writeFileSync(
      join(repo, "alpha.md"),
      "# Alpha\n\nAlpha paragraph about embeddings in the alpha source.\n\n## Part\n\nBeta paragraph about provenance and lineage.\n",
      "utf8",
    );
    rmSync(join(repo, "beta.md"));
    writeFileSync(
      join(repo, "gamma.md"),
      "# Gamma\n\nGamma paragraph about lineage and graph conservation.\n",
      "utf8",
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "two"]);
    const secondCommit = git(repo, ["rev-parse", "HEAD"]).trim();
    expect(secondCommit).not.toBe(firstCommit);

    const incremental = await feeder.sync();
    expect(incremental.initialSync).toBe(false);
    expect(incremental.previousCommit).toBe(firstCommit);
    expect(incremental.commit).toBe(secondCommit);
    expect(incremental.filesModified).toBe(1);
    expect(incremental.filesDeleted).toBe(1);
    expect(incremental.filesAdded).toBe(1);
    expect(incremental.chunksRetained).toBeGreaterThanOrEqual(1);

    expect(engine.getEvidence(zebrafish.id)?.status).toBe("retracted");
    const afterSecond = engine.listEvidence(scopeId);
    expect(afterSecond.map((record) => record.id)).toContain(alpha.id);
    expect(afterSecond.map((record) => record.id)).not.toContain(zebrafish.id);
    expect(afterSecond.some((record) => String(record.sourceUri).endsWith("/gamma.md"))).toBe(true);

    const recallProvenance = await engine.recall({ scopeId, query: "provenance lineage", k: 5 });
    expect(recallProvenance.items.some((item) => item.content.includes("provenance"))).toBe(true);
    const recallGamma = await engine.recall({ scopeId, query: "graph conservation", k: 5 });
    expect(recallGamma.items.some((item) => String(item.sourceUri).endsWith("/gamma.md"))).toBe(true);
    const recallZebrafish = await engine.recall({ scopeId, query: "zebrafish", k: 5 });
    expect(recallZebrafish.items.some((item) => item.content.includes("Zebrafish"))).toBe(false);

    const state = feeder.loadState();
    expect(state.lastCommit).toBe(secondCommit);

    const unchanged = await feeder.sync();
    expect(unchanged.commitUnchanged).toBe(true);
    expect(unchanged.chunksAdded).toBe(0);
    expect(unchanged.chunksForgotten).toBe(0);
    expect(engine.listEvidence(scopeId).length).toBe(afterSecond.length);
  });
});
