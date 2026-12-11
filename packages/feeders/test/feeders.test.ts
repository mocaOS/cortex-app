import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { deflateRawSync } from "node:zlib";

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

// ---------------------------------------------------------------------------
// Hermetic in-memory ZIP builder for the generated `.docx` fixture.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = ((CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files: Array<{ name: string; content: string }>): Buffer {
  const encoder = new TextEncoder();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(encoder.encode(file.content));
    const compressed = deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + compressed.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, eocd]);
}

function docxFixture(): Buffer {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Institutional Brief</w:t></w:r></w:p>
    <w:p><w:r><w:t>The archive preserves signed evidence for the whole firm.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Retention</w:t></w:r></w:p>
    <w:p><w:r><w:t>Quarterly retention reviews keep provenance intact.</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  return buildZip([{ name: "word/document.xml", content: documentXml }]);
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

  test("keeps sibling H2 changelog weeks flat instead of nesting them", () => {
    // A changelog that opens at `##` (no H1): a bare-title stack sliced by
    // `level - 1` leaves last week's H2 at index 0, so the second week nests
    // under the first. The stack must be popped by level instead.
    const text = [
      "## Week of 7 December 2026",
      "",
      "### Improved",
      "",
      "First week improvement paragraph.",
      "",
      "## Week of 30 November 2026",
      "",
      "### Improved",
      "",
      "Second week improvement paragraph.",
    ].join("\n");
    const chunks = chunkMarkdown("file://CHANGELOG.md", text);
    const first = chunks.find((chunk) =>
      chunk.content.includes("First week improvement paragraph."),
    ) as Chunk;
    const second = chunks.find((chunk) =>
      chunk.content.includes("Second week improvement paragraph."),
    ) as Chunk;
    expect(first.headingPath).toEqual(["Week of 7 December 2026", "Improved"]);
    expect(second.headingPath).toEqual(["Week of 30 November 2026", "Improved"]);
    expect(second.headingPath).not.toContain("Week of 7 December 2026");
    expect(second.breadcrumb).toBe("Week of 30 November 2026 > Improved");
  });

  test("pops skipped heading levels by level, not by index", () => {
    const text = [
      "# Top",
      "",
      "Top body paragraph.",
      "",
      "### Sub A",
      "",
      "Sub A body paragraph.",
      "",
      "### Sub B",
      "",
      "Sub B body paragraph.",
      "",
      "## Sibling",
      "",
      "Sibling body paragraph.",
    ].join("\n");
    const chunks = chunkMarkdown("file://levels.md", text);
    const headingPathFor = (needle: string): string[] =>
      (chunks.find((chunk) => chunk.content.includes(needle)) as Chunk).headingPath;
    // `#` → `###` skips a level; the breadcrumb records the real ancestors.
    expect(headingPathFor("Sub A body paragraph.")).toEqual(["Top", "Sub A"]);
    // A sibling `###` pops the previous `###` but keeps `# Top`.
    expect(headingPathFor("Sub B body paragraph.")).toEqual(["Top", "Sub B"]);
    // `##` pops both `###` frames back to its own level.
    expect(headingPathFor("Sibling body paragraph.")).toEqual(["Top", "Sibling"]);
    expect(headingPathFor("Sibling body paragraph.")).not.toContain("Sub B");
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

  test("ingests html, csv and generated docx as searchable Markdown and retracts them", async () => {
    const root = tempDir("cortex-folder-formats-");
    const htmlPath = join(root, "handbook.html");
    const csvPath = join(root, "metrics.csv");
    const docxPath = join(root, "brief.docx");
    writeFileSync(
      htmlPath,
      [
        "<!doctype html><html><head><title>Operations Handbook</title></head><body>",
        "<h1>Operations Handbook</h1>",
        "<p>Incident escalation follows the zebra protocol on every shift.</p>",
        "<h2>Rollback</h2>",
        "<p>Rollback drills happen quarterly under supervision.</p>",
        "</body></html>",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      csvPath,
      ["region,revenue,margin", "north,1200,0.42", "south,950,0.31"].join("\n"),
      "utf8",
    );
    writeFileSync(docxPath, docxFixture());

    const { engine, human, scopeId } = setup();
    const feeder = new FolderFeeder({ root, engine, signer: human, scopeId });

    const initial = await feeder.sync();
    expect(initial.filesAdded).toBe(3);
    expect(initial.chunksAdded).toBeGreaterThan(1);
    expect(initial.chunksForgotten).toBe(0);
    const records = engine.listEvidence(scopeId);
    expect(records.length).toBe(initial.chunksAdded);
    for (const record of records) expect(record.sourceClass).toBe("local_file");

    const htmlChunks = records.filter((record) => record.sourceUri === "file://handbook.html");
    expect(htmlChunks.length).toBeGreaterThan(0);
    expect(htmlChunks.some((chunk) => chunk.content?.includes("zebra protocol"))).toBe(true);
    expect(String(metadata(htmlChunks[0] as EvidenceRecord).documentFormat)).toBe("html");
    expect(String(metadata(htmlChunks[0] as EvidenceRecord).documentTitle)).toBe("Operations Handbook");
    for (const chunk of htmlChunks) expect(String(chunk.content)).not.toContain("<h1>");

    const csvChunks = records.filter((record) => record.sourceUri === "file://metrics.csv");
    expect(csvChunks.length).toBeGreaterThan(0);
    expect(csvChunks.some((chunk) => chunk.content?.includes("north"))).toBe(true);
    expect(csvChunks.some((chunk) => chunk.content?.includes("| region |"))).toBe(true);
    expect(String(metadata(csvChunks[0] as EvidenceRecord).documentFormat)).toBe("csv");

    const docxChunks = records.filter((record) => record.sourceUri === "file://brief.docx");
    expect(docxChunks.length).toBeGreaterThan(0);
    expect(docxChunks.some((chunk) => chunk.content?.includes("signed evidence"))).toBe(true);
    expect(docxChunks.some((chunk) => chunk.content?.includes("Quarterly retention"))).toBe(true);
    expect(String(metadata(docxChunks[0] as EvidenceRecord).documentFormat)).toBe("docx");

    const recallZebra = await engine.recall({ scopeId, query: "zebra protocol escalation", k: 5 });
    expect(recallZebra.items.some((item) => item.content.includes("zebra protocol"))).toBe(true);
    const recallMargin = await engine.recall({ scopeId, query: "region revenue margin", k: 5 });
    expect(recallMargin.items.some((item) => item.content.includes("north"))).toBe(true);

    const rescan = await feeder.sync();
    expect(rescan.filesUnchanged).toBe(3);
    expect(rescan.chunksAdded).toBe(0);
    expect(rescan.chunksForgotten).toBe(0);
    expect(rescan.chunksRetained).toBe(initial.chunksAdded);
    expect(engine.listEvidence(scopeId).map((record) => record.id)).toEqual(
      records.map((record) => record.id),
    );

    rmSync(htmlPath);
    rmSync(csvPath);
    rmSync(docxPath);
    const deleted = await feeder.sync();
    expect(deleted.filesDeleted).toBe(3);
    expect(deleted.chunksForgotten).toBe(initial.chunksAdded);
    expect(engine.listEvidence(scopeId).length).toBe(0);
    for (const record of records) expect(engine.getEvidence(record.id)?.status).toBe("retracted");
    const recallAfterDelete = await engine.recall({ scopeId, query: "zebra protocol escalation", k: 5 });
    expect(recallAfterDelete.items.some((item) => item.content.includes("zebra protocol"))).toBe(false);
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
