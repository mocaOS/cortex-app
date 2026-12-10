/**
 * Wave 32 Slice 32F-6 — ecosystem importers (Letta MemFS, OpenClaw wiki, OKF).
 *
 * The contracts pinned here are the ones that make importing another memory
 * ecosystem safe:
 *
 *  - a dry run parses and counts without writing a single row;
 *  - a real run goes through `recordEvidence` / `assertBelief` / `forget` only;
 *  - a replay of the same directory imports zero duplicates;
 *  - a retracted OpenClaw claim becomes a permanent tombstone and retracts any
 *    belief that already carried the same text;
 *  - OKF v0.2 survives an `exportMarkdownVault` → `importOkfDirectory` roundtrip
 *    byte-for-byte, with trust tiers mapped onto the Cortex integrity ladder.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  importLettaMemfsDirectory,
  importOkfDirectory,
  importOpenClawWikiDirectory,
  parseMarkdownFrontmatter,
} from "../src/importers-ecosystem.ts";
import type { PrincipalKeypair } from "../src/types.ts";

const NOW = 1_700_000_000_000;

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(name = "wave32 ecosystem importers"): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:wave32-slice-32f-6", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name, kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-wave32-eco-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function writeMarkdown(root: string, relPath: string, content: string): string {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

// ---------------------------------------------------------------------------
// YAML-subset frontmatter parser
// ---------------------------------------------------------------------------

describe("zero-dependency frontmatter parsing", () => {
  test("parses scalars, inline arrays, booleans, numbers and nested claim maps", () => {
    const document = [
      "---",
      'title: "Apollo 11 landing"',
      "limit: 2000",
      "read_only: false",
      "pin: true",
      "tags: [moon, apollo, \"1969\"]",
      "sources: [\"https://example.test/apollo\"]",
      "claims:",
      "  - claim: \"Apollo 11 landed in 1969.\"",
      "    status: accepted",
      "    confidence: 0.98",
      "    evidence: \"Apollo 11 landed in 1969.\"",
      "  - claim: \"The Moon is made of cheese.\"",
      "    status: retracted",
      "---",
      "Body text.",
      "",
    ].join("\n");

    const parsed = parseMarkdownFrontmatter(document);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.body.trim()).toBe("Body text.");
    expect(parsed.front["title"]).toBe("Apollo 11 landing");
    expect(parsed.front["limit"]).toBe(2000);
    expect(parsed.front["read_only"]).toBe(false);
    expect(parsed.front["pin"]).toBe(true);
    expect(parsed.front["tags"]).toEqual(["moon", "apollo", "1969"]);

    const claims = parsed.front["claims"];
    expect(Array.isArray(claims)).toBe(true);
    const first = Array.isArray(claims) ? claims[0] : undefined;
    expect(typeof first).toBe("object");
    if (typeof first === "object" && first !== null && !Array.isArray(first)) {
      expect(first["claim"]).toBe("Apollo 11 landed in 1969.");
      expect(first["confidence"]).toBe(0.98);
    }
  });

  test("returns the whole document as body when there is no frontmatter", () => {
    const parsed = parseMarkdownFrontmatter("# just a page\n\nNo frontmatter here.\n");
    expect(parsed.hasFrontmatter).toBe(false);
    expect(parsed.front).toEqual({});
    expect(parsed.body).toContain("No frontmatter here.");
  });
});

// ---------------------------------------------------------------------------
// Letta MemFS importer
// ---------------------------------------------------------------------------

const LETTA_UPDATED_AT = Date.parse("2024-02-03T04:05:06.000Z");

const LETTA_MEMORY = [
  "---",
  'label: "core-memory"',
  'description: "Long-lived agent memory"',
  "limit: 2000",
  "read_only: false",
  `updated_at: "2024-02-03T04:05:06.000Z"`,
  "tags: [persona, core]",
  "pin: true",
  "---",
  "# Memory",
  "",
  "The user prefers TypeScript for new services.",
  "",
].join("\n");

function writeLettaDirectory(dir: string): void {
  writeMarkdown(dir, "MEMORY.md", LETTA_MEMORY);
  writeMarkdown(
    dir,
    "system/context.md",
    "Ongoing work: Wave 32 ecosystem importers.\n",
  );
  writeMarkdown(
    dir,
    "persona/identity.md",
    [
      "---",
      'label: "identity"',
      "tags: [persona]",
      "---",
      "You are Cortex, an accountable memory system.",
      "",
    ].join("\n"),
  );
  writeMarkdown(
    dir,
    "human/profile.md",
    ["---", 'label: "human"', "read_only: true", "---", "The human is a builder.", ""].join(
      "\n",
    ),
  );
  writeMarkdown(dir, "notes.txt", "not markdown, must be ignored\n");
}

describe("Letta MemFS / Context Repository importer", () => {
  test("dry run scans and counts without mutating SQLite", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeLettaDirectory(dir);

    const report = await importLettaMemfsDirectory(engine, human, dir, {
      scopeId,
      dryRun: true,
    });

    expect(report.dryRun).toBe(true);
    expect(report.scopeId).toBe(scopeId);
    expect(report.filesScanned).toBe(4);
    expect(report.evidenceImported).toBe(4);
    expect(report.evidenceSkipped).toBe(0);
    expect(engine.listEvidence(scopeId).length).toBe(0);
    expect(engine.writeGateway.listTombstones(scopeId).length).toBe(0);
  });

  test("imports every memory file as signed evidence with parsed frontmatter, idempotently", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeLettaDirectory(dir);

    const first = await importLettaMemfsDirectory(engine, human, dir, { scopeId });
    expect(first.dryRun).toBe(false);
    expect(first.filesScanned).toBe(4);
    expect(first.evidenceImported).toBe(4);
    expect(first.evidenceSkipped).toBe(0);
    expect(first.warnings).toEqual([]);

    const evidence = engine.listEvidence(scopeId);
    expect(evidence.length).toBe(4);

    const memory = evidence.find((record) => record.sourceUri === "letta://MEMORY.md");
    expect(memory).toBeDefined();
    expect(memory?.sourceClass).toBe("import_letta");
    expect(memory?.integrity).toBe("agent_derived");
    expect(memory?.status).toBe("active");
    expect(memory?.signature.length).toBeGreaterThan(0);
    expect(memory?.content).toBe("# Memory\n\nThe user prefers TypeScript for new services.");
    // The frontmatter `updated_at` is forwarded, not `engine.now()`.
    expect(memory?.validAt).toBe(LETTA_UPDATED_AT);
    expect(memory?.validAt).not.toBe(NOW);

    const lettaMetadata = memory?.metadata?.["letta"] as Record<string, unknown> | undefined;
    expect(lettaMetadata?.["label"]).toBe("core-memory");
    expect(lettaMetadata?.["description"]).toBe("Long-lived agent memory");
    expect(lettaMetadata?.["limit"]).toBe(2000);
    expect(lettaMetadata?.["read_only"]).toBe(false);
    expect(lettaMetadata?.["pin"]).toBe(true);
    expect(lettaMetadata?.["tags"]).toEqual(["persona", "core"]);

    // Nested directories keep a stable POSIX relative sourceUri.
    expect(evidence.some((record) => record.sourceUri === "letta://system/context.md")).toBe(true);
    expect(evidence.some((record) => record.sourceUri === "letta://persona/identity.md")).toBe(
      true,
    );
    expect(evidence.some((record) => record.sourceUri === "letta://human/profile.md")).toBe(true);

    // Replay: deterministic ids mean zero new rows.
    const replay = await importLettaMemfsDirectory(engine, human, dir, { scopeId });
    expect(replay.evidenceImported).toBe(0);
    expect(replay.evidenceSkipped).toBe(4);
    expect(engine.listEvidence(scopeId).length).toBe(4);
  });

  test("skips a symlink that resolves outside the import root", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    const outside = tempDir();
    const secret = writeMarkdown(outside, "secret.md", "OUTSIDE-SECRET-CONTENT\n");
    writeMarkdown(dir, "ok.md", "Inside content.\n");
    symlinkSync(secret, join(dir, "escape.md"));

    const report = await importLettaMemfsDirectory(engine, human, dir, { scopeId });
    expect(report.filesScanned).toBe(1);
    expect(report.evidenceImported).toBe(1);
    expect(report.warnings.some((warning) => warning.includes("outside the import root"))).toBe(
      true,
    );
    expect(
      engine
        .listEvidence(scopeId)
        .some((record) => (record.content ?? "").includes("OUTSIDE-SECRET-CONTENT")),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// OpenClaw memory-wiki importer
// ---------------------------------------------------------------------------

const OPENCLAW_ACCEPTED = "Apollo 11 landed on the Moon in July 1969.";
const OPENCLAW_RETRACTED = "The Moon is made of cheese.";

function openClawPage(claimStatus: string): string {
  return [
    "---",
    'title: "Apollo 11 landing"',
    "status: active",
    `updated: "2023-11-14"`,
    "tags: [space, history]",
    'sources: ["https://example.test/apollo11"]',
    "claims:",
    `  - claim: "${OPENCLAW_ACCEPTED}"`,
    `    status: ${claimStatus}`,
    "    confidence: 0.98",
    `    evidence: "${OPENCLAW_ACCEPTED}"`,
    `  - claim: "${OPENCLAW_RETRACTED}"`,
    "    status: retracted",
    "---",
    "",
    "# Apollo 11",
    "",
    `${OPENCLAW_ACCEPTED} The crew returned safely.`,
    "",
  ].join("\n");
}

function writeOpenClawWiki(dir: string, claimStatus = "accepted"): void {
  writeMarkdown(dir, "pages/moon.md", openClawPage(claimStatus));
  const yamlClaim = [
    "---",
    'title: "Fenced claim page"',
    "---",
    "",
    "# Crew",
    "",
    "The mission crew returned safely after splashdown.",
    "",
    "```yaml",
    "claims:",
    '  - claim: "The mission crew returned safely after splashdown."',
    "    status: accepted",
    "```",
    "",
  ].join("\n");
  writeMarkdown(dir, "pages/crew.md", yamlClaim);
}

describe("OpenClaw memory-wiki importer", () => {
  test("dry run plans pages, beliefs and retraction tombstones without writing", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeOpenClawWiki(dir);

    const report = await importOpenClawWikiDirectory(engine, human, dir, {
      scopeId,
      dryRun: true,
    });
    expect(report.dryRun).toBe(true);
    expect(report.pagesScanned).toBe(2);
    expect(report.evidenceImported).toBe(2);
    // Accepted frontmatter claim + fenced YAML claim.
    expect(report.beliefsImported).toBe(2);
    // One retracted frontmatter claim is tombstoned.
    expect(report.retractedTombstones).toBe(1);
    expect(engine.listEvidence(scopeId).length).toBe(0);
    expect(engine.listBeliefs(scopeId, true).length).toBe(0);
    expect(engine.writeGateway.listTombstones(scopeId).length).toBe(0);
  });

  test("imports pages, asserts quote-verified beliefs and replays idempotently", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeOpenClawWiki(dir);

    const first = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(first.dryRun).toBe(false);
    expect(first.pagesScanned).toBe(2);
    expect(first.evidenceImported).toBe(2);
    expect(first.beliefsImported).toBe(2);
    expect(first.retractedTombstones).toBe(1);

    const evidence = engine.listEvidence(scopeId);
    expect(evidence.length).toBe(2);
    const pageEvidence = evidence.find(
      (record) => record.sourceUri === "openclaw://pages/moon.md",
    );
    expect(pageEvidence).toBeDefined();
    expect(pageEvidence?.sourceClass).toBe("import_openclaw");
    expect(pageEvidence?.signature.length).toBeGreaterThan(0);

    const beliefs = engine.listBeliefs(scopeId, true);
    const accepted = beliefs.find((belief) => belief.content === OPENCLAW_ACCEPTED);
    expect(accepted).toBeDefined();
    expect(accepted?.claimKey.startsWith("openclaw.pages.moon.")).toBe(true);
    expect(accepted?.standing).toBe("accepted");

    // The belief's quote is verbatim in the imported page evidence.
    const why = engine.graphInspect(scopeId, { beliefId: accepted?.id }).why;
    const parent = why?.derivedFrom.find((edge) => edge.parentType === "evidence");
    expect(parent?.parentId).toBe(pageEvidence?.id);
    expect(parent?.evidence?.quoteVerified).toBe(true);

    // The fenced YAML claim also imports.
    expect(
      beliefs.some(
        (belief) => belief.content === "The mission crew returned safely after splashdown.",
      ),
    ).toBe(true);

    // Retracted claims never become beliefs and are permanently tombstoned.
    expect(beliefs.some((belief) => belief.content === OPENCLAW_RETRACTED)).toBe(false);
    const tombstones = engine.writeGateway.listTombstones(scopeId);
    expect(tombstones.length).toBe(1);
    expect(tombstones[0]?.reason).toBe("openclaw:retracted");

    // Replay writes nothing new.
    const replay = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(replay.evidenceImported).toBe(0);
    expect(replay.beliefsImported).toBe(0);
    expect(replay.retractedTombstones).toBe(0);
    expect(engine.listEvidence(scopeId).length).toBe(2);
    expect(engine.listBeliefs(scopeId, true).length).toBe(2);
    expect(engine.writeGateway.listTombstones(scopeId).length).toBe(1);
  });

  test("a later retraction retracts the existing belief and blocks resurrection", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeOpenClawWiki(dir);
    await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    const accepted = engine
      .listBeliefs(scopeId)
      .find((belief) => belief.content === OPENCLAW_ACCEPTED);
    expect(accepted).toBeDefined();

    // The wiki is edited: the same claim is now retracted.
    writeMarkdown(dir, "pages/moon.md", openClawPage("retracted"));
    const retraction = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(retraction.retractedTombstones).toBe(1);
    expect(engine.getBelief(accepted!.id)?.standing).toBe("retracted");
    expect(
      engine.listBeliefs(scopeId).some((belief) => belief.content === OPENCLAW_ACCEPTED),
    ).toBe(false);

    // Another page re-states the retracted claim: the tombstone wins.
    writeMarkdown(
      dir,
      "pages/resurrect.md",
      [
        "---",
        'title: "Resurrection"',
        "claims:",
        `  - claim: "${OPENCLAW_ACCEPTED}"`,
        "    status: accepted",
        "---",
        "",
        OPENCLAW_ACCEPTED,
        "",
      ].join("\n"),
    );
    const resurrection = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(
      resurrection.warnings.some((warning) => warning.includes("retracted claim")),
    ).toBe(true);
    expect(
      engine.listBeliefs(scopeId).some((belief) => belief.content === OPENCLAW_ACCEPTED),
    ).toBe(false);

    // Replaying the retraction never re-creates the tombstone or the belief.
    const replay = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(replay.retractedTombstones).toBe(0);
    expect(replay.beliefsImported).toBe(0);
  });

  test("skips a claim that is not verbatim in the page", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeMarkdown(
      dir,
      "pages/unquoted.md",
      [
        "---",
        'title: "Unquoted"',
        "claims:",
        '  - claim: "Users always prefer tabs."',
        "    status: accepted",
        "---",
        "",
        "The page body says nothing like that.",
        "",
      ].join("\n"),
    );

    const report = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(report.pagesScanned).toBe(1);
    expect(report.beliefsImported).toBe(0);
    expect(
      report.warnings.some((warning) => warning.includes("not verbatim in the page")),
    ).toBe(true);
    expect(engine.listBeliefs(scopeId, true).length).toBe(0);
  });

  test("deduplicates the same claim stated in frontmatter and a fenced block", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    const claim = "Apollo 11 landed on the Moon in July 1969.";
    writeMarkdown(
      dir,
      "pages/duplicate.md",
      [
        "---",
        'title: "Duplicate claim"',
        "claims:",
        `  - claim: "${claim}"`,
        "    status: accepted",
        "---",
        "",
        claim,
        "",
        "```json",
        JSON.stringify({ claims: [{ claim, status: "accepted" }] }),
        "```",
        "",
      ].join("\n"),
    );

    const dry = await importOpenClawWikiDirectory(engine, human, dir, { scopeId, dryRun: true });
    expect(dry.beliefsImported).toBe(1);
    expect(dry.evidenceImported).toBe(1);

    const report = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(report.beliefsImported).toBe(1);
    expect(engine.listBeliefs(scopeId).filter((belief) => belief.content === claim).length).toBe(1);
    expect(engine.listBeliefs(scopeId, true).length).toBe(1);
  });

  test("editing unrelated prose does not duplicate the claim belief", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    const claim = "Saturn V used five F-1 engines.";
    const page = (prose: string): string =>
      [
        "---",
        'title: "Engines"',
        "claims:",
        `  - claim: "${claim}"`,
        "    status: accepted",
        "---",
        "",
        claim,
        "",
        prose,
        "",
      ].join("\n");

    writeMarkdown(dir, "pages/engines.md", page("Original prose about the mission."));
    const first = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(first.evidenceImported).toBe(1);
    expect(first.beliefsImported).toBe(1);
    expect(engine.listBeliefs(scopeId, true).length).toBe(1);

    // Edit unrelated prose: the page evidence id changes, the claim does not.
    writeMarkdown(dir, "pages/engines.md", page("Edited prose about the same mission."));
    const edited = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(edited.evidenceImported).toBe(1);
    expect(edited.beliefsImported).toBe(0);
    expect(engine.listBeliefs(scopeId).filter((belief) => belief.content === claim).length).toBe(1);
    expect(engine.listBeliefs(scopeId, true).length).toBe(1);

    // A replay of the edited page still writes no belief.
    const replay = await importOpenClawWikiDirectory(engine, human, dir, { scopeId });
    expect(replay.evidenceImported).toBe(0);
    expect(replay.beliefsImported).toBe(0);
    expect(engine.listBeliefs(scopeId, true).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// OKF v0.2 importer
// ---------------------------------------------------------------------------

function okfPage(front: Record<string, string>, body: string): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(front)) lines.push(`${key}: ${value}`);
  lines.push("---", "", body, "");
  return lines.join("\n");
}

const OKF_HUMAN_BODY = "Human-reviewed content about the Apollo program.";
const OKF_MACHINE_BODY = "Machine-confirmed content about the Saturn V.";
const OKF_UNVERIFIED_BODY = "Unverified content about mission patches.";
const OKF_RETIRED_BODY = "Retired content that must not re-import.";

function writeOkfDirectory(dir: string): void {
  writeMarkdown(
    dir,
    "pages/human.md",
    okfPage(
      {
        okf_version: '"0.2"',
        title: '"Human reviewed"',
        status: '"accepted"',
        trust_tier: '"human-reviewed"',
        sources: '["https://example.test/human"]',
        generated: '"2023-11-14T22:13:20.000Z"',
        stale_after: '"2024-11-14T00:00:00.000Z"',
      },
      OKF_HUMAN_BODY,
    ),
  );
  writeMarkdown(
    dir,
    "pages/machine.md",
    okfPage(
      { okf_version: '"0.2"', title: '"Machine confirmed"', trust_tier: '"machine-confirmed"' },
      OKF_MACHINE_BODY,
    ),
  );
  writeMarkdown(
    dir,
    "pages/unverified.md",
    okfPage(
      { okf_version: '"0.2"', title: '"Unverified"', trust_tier: '"unverified"' },
      OKF_UNVERIFIED_BODY,
    ),
  );
  writeMarkdown(
    dir,
    "pages/retired.md",
    okfPage({ okf_version: '"0.2"', title: '"Retired"', status: '"retired"' }, OKF_RETIRED_BODY),
  );
  writeMarkdown(
    dir,
    "pages/v1.md",
    okfPage({ okf_version: '"1.0"', title: '"Future"' }, "Future format content."),
  );
}

describe("OKF v0.2 importer", () => {
  test("dry run scans and plans without writing", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeOkfDirectory(dir);

    const report = await importOkfDirectory(engine, human, dir, { scopeId, dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.filesScanned).toBe(5);
    expect(report.evidenceImported).toBe(3);
    expect(report.retractedCount).toBe(1);
    expect(report.skippedCount).toBe(1);
    expect(
      report.warnings.some((warning) => warning.includes("unsupported okf_version")),
    ).toBe(true);
    expect(engine.listEvidence(scopeId).length).toBe(0);
  });

  test("maps trust tiers, preserves stale_after and replays idempotently", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeOkfDirectory(dir);

    const first = await importOkfDirectory(engine, human, dir, { scopeId });
    expect(first.dryRun).toBe(false);
    expect(first.filesScanned).toBe(5);
    expect(first.evidenceImported).toBe(3);
    expect(first.retractedCount).toBe(1);
    expect(first.skippedCount).toBe(1);

    const evidence = engine.listEvidence(scopeId);
    expect(evidence.length).toBe(3);
    const humanPage = evidence.find((record) => record.sourceUri === "okf://pages/human.md");
    expect(humanPage).toBeDefined();
    expect(humanPage?.sourceClass).toBe("import_okf");
    expect(humanPage?.integrity).toBe("trusted_human");
    expect(humanPage?.content).toBe(OKF_HUMAN_BODY);
    const okfMeta = humanPage?.metadata?.["okf"] as Record<string, unknown> | undefined;
    expect(okfMeta?.["stale_after"]).toBe("2024-11-14T00:00:00.000Z");
    expect(okfMeta?.["trust_tier"]).toBe("human-reviewed");
    expect(okfMeta?.["integrity"]).toBe("trusted_human");

    expect(
      evidence.find((record) => record.sourceUri === "okf://pages/machine.md")?.integrity,
    ).toBe("verified_internal");
    expect(
      evidence.find((record) => record.sourceUri === "okf://pages/unverified.md")?.integrity,
    ).toBe("agent_derived");
    expect(evidence.some((record) => record.sourceUri === "okf://pages/retired.md")).toBe(false);
    expect(evidence.some((record) => record.sourceUri === "okf://pages/v1.md")).toBe(false);

    // Replay: no duplicates, only counts.
    const replay = await importOkfDirectory(engine, human, dir, { scopeId });
    expect(replay.evidenceImported).toBe(0);
    expect(replay.skippedCount).toBe(4);
    expect(replay.retractedCount).toBe(1);
    expect(engine.listEvidence(scopeId).length).toBe(3);
  });

  test("retracts an already imported OKF entry instead of re-creating it", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeMarkdown(
      dir,
      "pages/entry.md",
      okfPage(
        { okf_version: '"0.2"', title: '"Entry"', status: '"accepted"' },
        "An OKF entry that will later be retracted.",
      ),
    );
    await importOkfDirectory(engine, human, dir, { scopeId });
    expect(engine.listEvidence(scopeId).length).toBe(1);

    writeMarkdown(
      dir,
      "pages/entry.md",
      okfPage(
        { okf_version: '"0.2"', title: '"Entry"', status: '"retracted"' },
        "An OKF entry that will later be retracted.",
      ),
    );
    const retraction = await importOkfDirectory(engine, human, dir, { scopeId });
    expect(retraction.evidenceImported).toBe(0);
    expect(retraction.retractedCount).toBe(1);
    expect(engine.listEvidence(scopeId).length).toBe(0);
    const all = engine.listEvidence(scopeId, true);
    expect(all.length).toBe(1);
    expect(all[0]?.status).toBe("retracted");

    // A replay never resurrects it.
    const replay = await importOkfDirectory(engine, human, dir, { scopeId });
    expect(replay.evidenceImported).toBe(0);
    expect(engine.listEvidence(scopeId).length).toBe(0);
  });

  test("retracts every active version imported at the same OKF sourceUri", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    const writeEntry = (status: string, body: string): void => {
      writeMarkdown(
        dir,
        "pages/entry.md",
        okfPage({ okf_version: '"0.2"', title: '"Entry"', status: `"${status}"` }, body),
      );
    };

    // Version A.
    writeEntry("accepted", "Version A content.");
    await importOkfDirectory(engine, human, dir, { scopeId });
    expect(engine.listEvidence(scopeId).length).toBe(1);

    // Version B: a body edit adds a second active row at the same sourceUri.
    writeEntry("accepted", "Version B content.");
    const second = await importOkfDirectory(engine, human, dir, { scopeId });
    expect(second.evidenceImported).toBe(1);
    expect(engine.listEvidence(scopeId).length).toBe(2);

    // Retraction must retract BOTH versions, not only the current body hash.
    writeEntry("retracted", "Version B content.");
    const retraction = await importOkfDirectory(engine, human, dir, { scopeId });
    expect(retraction.evidenceImported).toBe(0);
    expect(retraction.retractedCount).toBe(1);
    expect(engine.listEvidence(scopeId).length).toBe(0);
    const all = engine.listEvidence(scopeId, true);
    expect(all.length).toBe(2);
    expect(all.every((record) => record.status === "retracted")).toBe(true);

    const replay = await importOkfDirectory(engine, human, dir, { scopeId });
    expect(replay.evidenceImported).toBe(0);
    expect(engine.listEvidence(scopeId).length).toBe(0);
  });

  test("roundtrips an exportMarkdownVault export through importOkfDirectory", async () => {
    const source = setup("okf export source");
    const content = "The moon landing happened in 1969 and the crew returned safely.";
    const evidence = await source.engine.recordEvidence(
      {
        scopeId: source.scopeId,
        content,
        sourceUri: "https://example.test/apollo",
        sourceClass: "upload",
        integrity: "verified_internal",
      },
      source.human,
    );
    await source.engine.assertBelief(
      {
        scopeId: source.scopeId,
        kind: "fact",
        claimKey: "mission.apollo.landing",
        content: "Apollo 11 landed in 1969.",
        derivedFrom: [evidence.id],
        quotes: ["The moon landing happened in 1969"],
      },
      source.human,
    );

    const exported = source.engine.exportMarkdownVault(source.scopeId, tempDir());
    expect(exported.evidenceCount).toBe(1);
    expect(exported.beliefCount).toBe(1);
    expect(exported.files.length).toBe(2);

    const target = setup("okf export target");
    const report = await importOkfDirectory(target.engine, target.human, exported.outDir, {
      scopeId: target.scopeId,
    });
    expect(report.evidenceImported).toBe(2);
    expect(report.skippedCount).toBe(0);

    const imported = target.engine.listEvidence(target.scopeId);
    expect(imported.length).toBe(2);
    const exportedRel = (file: string): string => relative(exported.outDir, file).split(sep).join("/");
    const evidenceUri = `okf://${exportedRel(exported.files.find((file) => file.includes(`${sep}evidence${sep}`)) ?? "")}`;
    const beliefUri = `okf://${exportedRel(exported.files.find((file) => file.includes(`${sep}beliefs${sep}`)) ?? "")}`;

    const roundtripEvidence = imported.find((record) => record.sourceUri === evidenceUri);
    expect(roundtripEvidence).toBeDefined();
    expect(roundtripEvidence?.content).toBe(content);
    expect(roundtripEvidence?.integrity).toBe("verified_internal");
    expect(roundtripEvidence?.sourceClass).toBe("import_okf");

    const roundtripBelief = imported.find((record) => record.sourceUri === beliefUri);
    expect(roundtripBelief).toBeDefined();
    expect(roundtripBelief?.content).toBe("Apollo 11 landed in 1969.");

    // Replaying the export imports zero duplicates.
    const replay = await importOkfDirectory(target.engine, target.human, exported.outDir, {
      scopeId: target.scopeId,
    });
    expect(replay.evidenceImported).toBe(0);
    expect(replay.skippedCount).toBe(2);
  });
});
