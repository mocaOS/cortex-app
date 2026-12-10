/**
 * Wave 31 Slice E — CLI handlers for `import-cogx`, `import-mem0` and
 * `compile-skill`.
 *
 * These tests pin the product-visible contract of the three commands against a
 * real `CortexEngine`, a real temp COGX archive and a real temp Mem0 export:
 *
 *  - `import-cogx` rehearses without mutating SQLite, refuses a tampered
 *    archive fail-closed (and skips it only when asked), honours `--scope`, and
 *    fails with a `UsageError` on a missing directory.
 *  - `import-mem0` accepts both the object bundle and a bare memories array,
 *    turns a `DELETE` history event into a real tombstone + retraction, and
 *    rejects invalid JSON with a `UsageError`.
 *  - `compile-skill` prints the Markdown by default, writes `--out SKILL.md`
 *    (creating parents), honours `--max-beliefs` / `--include-contested`, cites
 *    belief + evidence + verbatim quotes in its provenance, and flags a stale
 *    `--check` artifact with exit code 1.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  CortexError,
  cogxRecordChecksum,
  generateKeypair,
  importEvidenceId,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { UsageError } from "../src/errors.ts";
import {
  commandCompileSkill,
  commandImportCogx,
  commandImportMem0,
  createWave31FlagReader,
  type Wave31CliContext,
  type Wave31FlagReader,
} from "../src/commands-wave31.ts";

const NOW = 1_700_000_000_000;

function reader(
  flags: Record<string, string | readonly string[]> = {},
  booleans: string[] = [],
): Wave31FlagReader {
  return createWave31FlagReader(flags, booleans);
}

const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
});

interface Fixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  scopeId: string;
  ctx: Wave31CliContext;
}

function setup(name = "wave31 cli"): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  engines.push(engine);
  const signer = generateKeypair("human:wave31-cli", "human");
  engine.registerPrincipal(signer);
  const scope = engine.createScope({ name, kind: "private" }, signer);
  return {
    engine,
    signer,
    scopeId: scope.id,
    ctx: { engine, signer, scopeId: scope.id },
  };
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-wave31-cli-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error;
  }
}

// ---------------------------------------------------------------------------
// COGX fixture
// ---------------------------------------------------------------------------

const DOC_TEXT = "Apollo 11 mission log: the moon landing happened in 1969.";
const FACT_TEXT = "The moon landing happened in 1969.";
const MEMORY_TEXT = "Rene prefers TypeScript for new services.";

const withChecksum = (row: Record<string, unknown>): Record<string, unknown> => ({
  ...row,
  checksum: cogxRecordChecksum(row),
});

interface ArchiveOptions {
  version?: string;
  documents?: Array<Record<string, unknown>>;
  facts?: Array<Record<string, unknown>>;
  memories?: Array<Record<string, unknown>>;
  permissions?: boolean;
}

function writeArchive(dir: string, options: ArchiveOptions = {}): void {
  const manifest = {
    format: "cogx",
    version: options.version ?? "0.2",
    name: "wave31 cli fixture",
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const streams: Record<string, Array<Record<string, unknown>> | undefined> = {
    documents: options.documents ?? [
      withChecksum({ id: "doc-1", text: DOC_TEXT, created_at: NOW }),
    ],
    facts: options.facts ?? [
      withChecksum({
        id: "fact-1",
        claim_key: "mission.moon.year",
        text: FACT_TEXT,
        evidence_ids: ["doc-1"],
      }),
    ],
    memories: options.memories ?? [withChecksum({ id: "mem-1", memory: MEMORY_TEXT })],
  };
  for (const [stream, rows] of Object.entries(streams)) {
    if (!rows || rows.length === 0) continue;
    const body = rows.map((row) => JSON.stringify(row)).join("\n");
    writeFileSync(join(dir, `${stream}.jsonl`), `${body}\n`);
  }
  if (options.permissions) {
    writeFileSync(
      join(dir, "permissions.json"),
      `${JSON.stringify({ users: [{ password_hash: "$argon2id$secret" }] }, null, 2)}\n`,
    );
  }
}

// ---------------------------------------------------------------------------
// cortex import-cogx
// ---------------------------------------------------------------------------

describe("cortex import-cogx", () => {
  test("--dry-run plans counts without writing, the real run imports through the gateway", async () => {
    const { engine, scopeId, ctx } = setup();
    const dir = tempDir();
    writeArchive(dir);

    const dry = await commandImportCogx(ctx, [dir], reader({}, ["dry-run"]));
    expect(dry.data["success"]).toBe(true);
    expect(dry.data["command"]).toBe("import-cogx");
    expect(dry.data["dryRun"]).toBe(true);
    expect(dry.data["version"]).toBe("0.2");
    expect(dry.data["scopeId"]).toBe(scopeId);
    expect(dry.data["evidenceImported"]).toBe(2);
    expect(dry.data["beliefsImported"]).toBe(2);
    expect(dry.text.startsWith("Dry run: ")).toBe(true);
    expect(engine.listEvidence(scopeId).length).toBe(0);
    expect(engine.listBeliefs(scopeId, true).length).toBe(0);

    const real = await commandImportCogx(ctx, [dir], reader());
    expect(real.data["dryRun"]).toBe(false);
    expect(real.data["evidenceImported"]).toBe(2);
    expect(real.data["beliefsImported"]).toBe(2);
    expect(real.text.startsWith("Imported COGX 0.2 archive")).toBe(true);
    expect(real.exitCode).toBeUndefined();

    const evidence = engine.listEvidence(scopeId);
    expect(evidence.length).toBe(2);
    const document = evidence.find((record) => record.sourceUri === "cogx://document/doc-1");
    expect(document?.content).toBe(DOC_TEXT);
    expect(document?.sourceClass).toBe("import_cogx");
    expect(document?.signature.length).toBeGreaterThan(0);
    expect(
      engine.listBeliefs(scopeId, true).some((belief) => belief.claimKey === "mission.moon.year"),
    ).toBe(true);

    // Replay is a no-op that reports duplicates instead of new imports.
    const replay = await commandImportCogx(ctx, [dir], reader());
    expect(replay.data["evidenceImported"]).toBe(0);
    expect(replay.data["beliefsImported"]).toBe(0);
    expect(Number(replay.data["duplicates"])).toBeGreaterThan(0);
    expect(engine.listEvidence(scopeId).length).toBe(2);
  });

  test("a tampered checksum aborts unless --on-tamper skip is asked for", async () => {
    const { engine, scopeId, ctx } = setup();
    const dir = tempDir();
    const signed = { id: "doc-1", text: "Document text as signed", created_at: NOW };
    const checksum = cogxRecordChecksum(signed);
    writeArchive(dir, {
      documents: [{ ...signed, text: "Document text after tampering", checksum }],
      facts: [],
      memories: [],
    });

    const refused = await captureError(() => commandImportCogx(ctx, [dir], reader()));
    expect(refused).toBeInstanceOf(CortexError);
    expect((refused as CortexError).code).toBe("import.checksum_mismatch");
    expect(engine.listEvidence(scopeId).length).toBe(0);

    const invalid = await captureError(() =>
      commandImportCogx(ctx, [dir], reader({ "on-tamper": "explode" })),
    );
    expect(invalid).toBeInstanceOf(UsageError);

    const skipped = await commandImportCogx(ctx, [dir], reader({ "on-tamper": "skip" }));
    expect(Number(skipped.data["skipped"])).toBeGreaterThan(0);
    expect(JSON.stringify(skipped.data["warnings"])).toContain("checksum mismatch");
    expect(
      engine.listEvidence(scopeId).some((record) => record.content?.includes("tampered")),
    ).toBe(false);

    // `--no-verify-checksums` imports the tampered record leniently.
    const unverified = setup("wave31 cli lenient");
    const dir2 = tempDir();
    writeArchive(dir2, {
      documents: [{ ...signed, text: "Document text after tampering", checksum }],
      facts: [],
      memories: [],
    });
    const lenient = await commandImportCogx(unverified.ctx, [dir2], reader({}, ["no-verify-checksums"]));
    expect(lenient.data["evidenceImported"]).toBe(1);
  });

  test("honours --scope and reports a per-run checksum failure with --require-checksums", async () => {
    const { engine, signer, scopeId, ctx } = setup();
    const target = engine.createScope({ name: "Import target", kind: "org" }, signer);
    const dir = tempDir();
    writeArchive(dir);

    const scoped = await commandImportCogx(ctx, [dir], reader({ scope: target.id }));
    expect(scoped.data["scopeId"]).toBe(target.id);
    expect(engine.listEvidence(target.id).length).toBe(2);
    expect(engine.listEvidence(scopeId).length).toBe(0);

    const strict = tempDir();
    writeArchive(strict, {
      documents: [{ id: "doc-1", text: "No checksum here." }],
      facts: [],
      memories: [],
    });
    const missing = await captureError(() =>
      commandImportCogx(setup("wave31 cli strict").ctx, [strict], reader({}, ["require-checksums"])),
    );
    expect(missing).toBeInstanceOf(CortexError);
    expect((missing as CortexError).code).toBe("import.checksum_missing");
  });

  test("rejects a missing positional and a non-existent directory with UsageError", async () => {
    const { ctx } = setup();
    const missing = await captureError(() => commandImportCogx(ctx, [], reader()));
    expect(missing).toBeInstanceOf(UsageError);
    expect((missing as UsageError).message).toContain("<dir>");

    const notThere = await captureError(() =>
      commandImportCogx(ctx, [join(tempDir(), "no-such-archive")], reader()),
    );
    expect(notThere).toBeInstanceOf(UsageError);
  });
});

// ---------------------------------------------------------------------------
// cortex import-mem0
// ---------------------------------------------------------------------------

function writeMem0(file: string, payload: unknown): void {
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
}

describe("cortex import-mem0", () => {
  test("--dry-run reports counts without writing; the real run imports evidence and beliefs", async () => {
    const { engine, scopeId, ctx } = setup();
    const file = join(tempDir(), "mem0-export.json");
    writeMem0(file, {
      messages: [{ id: "msg-1", role: "user", content: "I moved to Lisbon.", user_id: "u-1" }],
      memories: [{ id: "mem-2", memory: "User prefers Vim.", user_id: "u-1" }],
    });

    const dry = await commandImportMem0(ctx, [file], reader({}, ["dry-run"]));
    expect(dry.data["success"]).toBe(true);
    expect(dry.data["command"]).toBe("import-mem0");
    expect(dry.data["dryRun"]).toBe(true);
    expect(dry.data["messagesImported"]).toBe(1);
    expect(dry.data["memoriesImported"]).toBe(1);
    expect(dry.data["beliefsImported"]).toBe(1);
    expect(dry.text.startsWith("Dry run: ")).toBe(true);
    expect(engine.listEvidence(scopeId).length).toBe(0);

    const real = await commandImportMem0(ctx, [file], reader());
    expect(real.data["dryRun"]).toBe(false);
    expect(real.data["messagesImported"]).toBe(1);
    expect(real.data["memoriesImported"]).toBe(1);
    expect(real.data["beliefsImported"]).toBe(1);
    expect(real.text.startsWith("Imported Mem0 export")).toBe(true);

    const message = engine.getEvidence(
      importEvidenceId(scopeId, "mem0://u-1/msg-1", "I moved to Lisbon."),
    );
    expect(message?.sourceClass).toBe("import_mem0");
    expect(message?.status).toBe("active");
    expect(
      engine.listBeliefs(scopeId, true).some((belief) => belief.claimKey === "mem0.memory.mem-2"),
    ).toBe(true);
  });

  test("accepts a bare memories array by wrapping it as a bundle", async () => {
    const { engine, scopeId, ctx } = setup();
    const file = join(tempDir(), "mem0-array.json");
    writeMem0(file, [
      { id: "mem-a", memory: "User likes tea.", user_id: "u-1" },
      { id: "mem-b", memory: "User drinks coffee in the morning.", user_id: "u-1" },
    ]);

    const outcome = await commandImportMem0(ctx, [file], reader());
    expect(outcome.data["memoriesImported"]).toBe(2);
    expect(outcome.data["beliefsImported"]).toBe(2);
    expect(engine.listEvidence(scopeId).length).toBe(2);
  });

  test("a DELETE history event becomes a real tombstone and retracts the memory", async () => {
    const { engine, scopeId, ctx } = setup();
    const first = join(tempDir(), "mem0-first.json");
    writeMem0(first, {
      memories: [{ id: "mem-2", memory: "User prefers Vim.", user_id: "u-1", created_at: NOW }],
    });
    await commandImportMem0(ctx, [first], reader());
    const evidenceId = importEvidenceId(scopeId, "mem0://u-1/mem-2", "User prefers Vim.");
    expect(engine.getEvidence(evidenceId)?.status).toBe("active");

    const deletion = join(tempDir(), "mem0-delete.json");
    writeMem0(deletion, {
      memories: [{ id: "mem-2", memory: "User prefers Vim.", user_id: "u-1" }],
      history: [{ memory_id: "mem-2", event: "DELETE", old_memory: "User prefers Vim." }],
    });
    const outcome = await commandImportMem0(ctx, [deletion], reader());
    expect(outcome.data["historyDeletes"]).toBe(1);
    expect(Number(outcome.data["tombstonesCreated"])).toBeGreaterThan(0);
    expect(outcome.data["retractedEvidenceIds"]).toContain(evidenceId);
    expect(outcome.text).toContain("tombstones");
    expect(engine.getEvidence(evidenceId)?.status).toBe("retracted");
    const tombstone = engine.writeGateway.tombstoneForValue(scopeId, "User prefers Vim.");
    expect(tombstone?.reason).toBe("mem0:DELETE");

    // The deleted value can never resurrect through the CLI re-ingest.
    const replay = await commandImportMem0(ctx, [deletion], reader());
    expect(replay.data["memoriesImported"]).toBe(0);
    expect(Number(replay.data["tombstonesCreated"])).toBe(0);
    expect(
      engine.listEvidence(scopeId).some((record) => record.content === "User prefers Vim."),
    ).toBe(false);
  });

  test("honours --scope", async () => {
    const { engine, signer, scopeId, ctx } = setup();
    const target = engine.createScope({ name: "Mem0 target", kind: "org" }, signer);
    const file = join(tempDir(), "mem0-scoped.json");
    writeMem0(file, [{ id: "mem-scoped", memory: "Scoped memory.", user_id: "u-2" }]);

    const outcome = await commandImportMem0(ctx, [file], reader({ scope: target.id }));
    expect(outcome.data["scopeId"]).toBe(target.id);
    expect(engine.listEvidence(target.id).length).toBe(1);
    expect(engine.listEvidence(scopeId).length).toBe(0);
  });

  test("rejects invalid JSON, a missing file and an empty bundle with UsageError", async () => {
    const { ctx } = setup();
    const invalid = join(tempDir(), "broken.json");
    writeFileSync(invalid, '{"memories": [');

    const bad = await captureError(() => commandImportMem0(ctx, [invalid], reader()));
    expect(bad).toBeInstanceOf(UsageError);
    expect((bad as UsageError).message).toContain("not valid JSON");

    const absent = await captureError(() =>
      commandImportMem0(ctx, [join(tempDir(), "nope.json")], reader()),
    );
    expect(absent).toBeInstanceOf(UsageError);

    const empty = join(tempDir(), "empty.json");
    writeMem0(empty, {});
    const emptyBundle = await captureError(() => commandImportMem0(ctx, [empty], reader()));
    expect(emptyBundle).toBeInstanceOf(UsageError);

    const noPositional = await captureError(() => commandImportMem0(ctx, [], reader()));
    expect(noPositional).toBeInstanceOf(UsageError);
  });
});

// ---------------------------------------------------------------------------
// cortex compile-skill
// ---------------------------------------------------------------------------

const SKILL_DESCRIPTION = "Compiled from signed evidence so every rule cites its provenance.";

async function seedSkillGraph(fixture: Fixture): Promise<{
  evidenceId: string;
  beliefId: string;
  contestedIds: string[];
}> {
  const { engine, signer, scopeId } = fixture;
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content: "Cortex abstains when evidence is missing. Unsupported claims abstain honestly.",
      sourceUri: "doc://abstention",
      sourceClass: "test",
    },
    signer,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "answer.abstention",
      content: "Cortex abstains when evidence is missing.",
      derivedFrom: [evidence.id],
      quotes: ["Unsupported claims abstain honestly."],
    },
    signer,
  );
  const conflictingEvidence = await engine.recordEvidence(
    {
      scopeId,
      content: "Release note: the deploy window is Tuesday. Another note says Thursday.",
      sourceUri: "doc://deploy",
      sourceClass: "test",
    },
    signer,
  );
  const tuesday = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "deploy.window",
      content: "The deploy window is Tuesday.",
      derivedFrom: [conflictingEvidence.id],
      quotes: ["the deploy window is Tuesday"],
    },
    signer,
  );
  const thursday = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "deploy.window",
      content: "The deploy window is Thursday.",
      derivedFrom: [conflictingEvidence.id],
      quotes: ["Another note says Thursday."],
    },
    signer,
  );
  expect(engine.getBelief(tuesday.id)?.standing).toBe("contested");
  expect(engine.getBelief(thursday.id)?.standing).toBe("contested");
  return { evidenceId: evidence.id, beliefId: belief.id, contestedIds: [tuesday.id, thursday.id] };
}

describe("cortex compile-skill", () => {
  test("prints the traceable Markdown by default and cites belief, evidence and verbatim quote", async () => {
    const fixture = setup("wave31 skill");
    const seeded = await seedSkillGraph(fixture);
    const outcome = await commandCompileSkill(
      fixture.ctx,
      [],
      reader({ name: "Wave 31 Skill", description: SKILL_DESCRIPTION }),
    );

    expect(outcome.data["success"]).toBe(true);
    expect(outcome.data["command"]).toBe("compile-skill");
    expect(outcome.data["outPath"]).toBeUndefined();
    const artifact = outcome.data["artifact"] as {
      markdown: string;
      rules: Array<{ beliefId: string; evidence: Array<{ evidenceId: string; quote?: string }> }>;
      provenance: { scopeId: string; beliefIds: string[]; evidenceIds: string[] };
      openContested: unknown[];
      counts: { rules: number };
    };
    expect(outcome.text).toBe(artifact.markdown);
    expect(artifact.markdown.startsWith("---\n")).toBe(true);
    expect(artifact.markdown).toContain("name: Wave 31 Skill");
    expect(artifact.markdown).toContain(SKILL_DESCRIPTION);
    expect(artifact.markdown).toContain("## Provenance");
    expect(artifact.counts.rules).toBe(1);
    const rule = artifact.rules[0];
    expect(rule?.beliefId).toBe(seeded.beliefId);
    expect(artifact.markdown).toContain(`[${seeded.beliefId}]`);
    expect(rule?.evidence[0]?.evidenceId).toBe(seeded.evidenceId);
    expect(rule?.evidence[0]?.quote).toBe("Unsupported claims abstain honestly.");
    expect(artifact.markdown).toContain(`[${seeded.evidenceId}]`);
    expect(artifact.markdown).toContain('Quote: "Unsupported claims abstain honestly."');
    expect(artifact.provenance.scopeId).toBe(fixture.scopeId);
    expect(artifact.provenance.beliefIds).toEqual([seeded.beliefId]);
    expect(artifact.provenance.evidenceIds).toEqual([seeded.evidenceId]);

    // Without `--include-contested` the open contested claims are excluded.
    expect(artifact.openContested).toEqual([]);
    expect(artifact.markdown).not.toContain("## Open Contested Claims");
    expect(artifact.markdown).toContain("category: core");

    // A description is optional: the generated default still exceeds the
    // 20-character skills-portal floor and names the compiled scope.
    const defaulted = await commandCompileSkill(fixture.ctx, [], reader({ name: "Defaulted Skill" }));
    const defaultArtifact = defaulted.data["artifact"] as { description: string };
    expect(defaultArtifact.description.length).toBeGreaterThanOrEqual(20);
    expect(defaultArtifact.description).toContain(fixture.scopeId);
  });

  test("--out writes SKILL.md byte-for-byte and creates parent directories", async () => {
    const fixture = setup("wave31 skill out");
    await seedSkillGraph(fixture);
    const outPath = join(tempDir(), "skills", "wave31", "SKILL.md");

    const outcome = await commandCompileSkill(
      fixture.ctx,
      [],
      reader({ name: "Wave 31 Out Skill", out: outPath, category: "features", version: "2.1.0" }),
    );

    const artifact = outcome.data["artifact"] as { markdown: string };
    expect(outcome.data["outPath"]).toBe(outPath);
    expect(outcome.text.startsWith("Compiled ")).toBe(true);
    expect(existsSync(outPath)).toBe(true);
    const written = readFileSync(outPath, "utf8");
    expect(written).toBe(artifact.markdown);
    expect(written).toContain("name: Wave 31 Out Skill");
    expect(written).toContain("version: 2.1.0");
    expect(written).toContain("category: features");
    expect(outcome.exitCode).toBeUndefined();
  });

  test("--max-beliefs caps the rules and surfaces the truncation note", async () => {
    const fixture = setup("wave31 skill cap");
    await seedSkillGraph(fixture);
    // Two settled claims under distinct keys so the cap has something to cut.
    for (const [claimKey, content] of [
      ["cap.alpha", "Alpha claim."],
      ["cap.beta", "Beta claim."],
    ] as const) {
      const evidence = await fixture.engine.recordEvidence(
        {
          scopeId: fixture.scopeId,
          content: `Cap evidence for ${claimKey}.`,
          sourceUri: `doc://${claimKey}`,
        },
        fixture.signer,
      );
      await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          kind: "fact",
          claimKey,
          content,
          derivedFrom: [evidence.id],
          quotes: [`Cap evidence for ${claimKey}.`],
        },
        fixture.signer,
      );
    }

    const outcome = await commandCompileSkill(
      fixture.ctx,
      [],
      reader({ name: "Capped Skill", "max-beliefs": "2" }),
    );
    const artifact = outcome.data["artifact"] as {
      rules: unknown[];
      markdown: string;
      warnings: string[];
    };
    expect(artifact.rules.length).toBe(2);
    expect(artifact.markdown).toContain("_Note: truncated to 2 of 3 matching beliefs._");
    expect(artifact.warnings.some((warning) => warning.includes("maxBeliefs=2"))).toBe(true);

    const invalid = await captureError(() =>
      commandCompileSkill(fixture.ctx, [], reader({ name: "Bad", "max-beliefs": "zero" })),
    );
    expect(invalid).toBeInstanceOf(UsageError);

    const nonPositive = await captureError(() =>
      commandCompileSkill(fixture.ctx, [], reader({ name: "Bad", "max-beliefs": "0" })),
    );
    expect(nonPositive).toBeInstanceOf(UsageError);
  });

  test("--include-contested surfaces dissent in an explicit unresolved section", async () => {
    const fixture = setup("wave31 skill contested");
    const seeded = await seedSkillGraph(fixture);

    const settledOnly = await commandCompileSkill(
      fixture.ctx,
      [],
      reader({ name: "Settled Skill" }),
    );
    const settledArtifact = settledOnly.data["artifact"] as {
      openContested: unknown[];
      rules: Array<{ beliefId: string }>;
    };
    expect(settledArtifact.openContested).toEqual([]);

    const withContested = await commandCompileSkill(
      fixture.ctx,
      [],
      reader({ name: "Dissent Skill" }, ["include-contested"]),
    );
    const artifact = withContested.data["artifact"] as {
      openContested: Array<{ beliefId: string }>;
      rules: Array<{ beliefId: string }>;
      markdown: string;
      provenance: { contestedBeliefIds: string[] };
    };
    expect(artifact.openContested.map((entry) => entry.beliefId).sort()).toEqual(
      [...seeded.contestedIds].sort(),
    );
    expect(artifact.markdown).toContain("## Open Contested Claims");
    expect(artifact.provenance.contestedBeliefIds).toEqual([...seeded.contestedIds].sort());
    // A contested belief is never rendered as a settled rule.
    expect(artifact.rules.some((rule) => seeded.contestedIds.includes(rule.beliefId))).toBe(false);
  });

  test("--claim-key restricts the compile to the named claims", async () => {
    const fixture = setup("wave31 skill claims");
    await seedSkillGraph(fixture);
    const evidence = await fixture.engine.recordEvidence(
      { scopeId: fixture.scopeId, content: "Extra claim evidence.", sourceUri: "doc://extra" },
      fixture.signer,
    );
    await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "fact",
        claimKey: "extra.claim",
        content: "Extra claim.",
        derivedFrom: [evidence.id],
        quotes: ["Extra claim evidence."],
      },
      fixture.signer,
    );

    const outcome = await commandCompileSkill(
      fixture.ctx,
      [],
      reader({ name: "Claim Skill", "claim-key": ["extra.claim", "answer.abstention"] }),
    );
    const artifact = outcome.data["artifact"] as {
      rules: Array<{ claimKey: string }>;
    };
    expect(artifact.rules.map((rule) => rule.claimKey).sort()).toEqual([
      "answer.abstention",
      "extra.claim",
    ]);
  });

  test("--check re-verifies a written artifact and exits non-zero once the graph moves", async () => {
    const fixture = setup("wave31 skill check");
    const seeded = await seedSkillGraph(fixture);
    const outPath = join(tempDir(), "skill.json");
    const first = await commandCompileSkill(
      fixture.ctx,
      [],
      reader({ name: "Checkable Skill", out: join(tempDir(), "SKILL.md") }),
    );
    writeFileSync(outPath, JSON.stringify(first.data["artifact"], null, 2));

    const fresh = await commandCompileSkill(
      fixture.ctx,
      [],
      reader({ name: "Checkable Skill", check: outPath }),
    );
    const freshCheck = fresh.data["check"] as { fresh: boolean };
    expect(freshCheck.fresh).toBe(true);
    expect(fresh.text).toContain("Fresh:");
    expect(fresh.exitCode).toBeUndefined();

    fixture.engine.forget(
      { evidenceId: seeded.evidenceId, reason: "wave31 cli --check probe" },
      fixture.signer,
    );

    const stale = await commandCompileSkill(
      fixture.ctx,
      [],
      reader({ name: "Checkable Skill", check: outPath }),
    );
    const staleCheck = stale.data["check"] as {
      fresh: boolean;
      staleEvidenceIds: string[];
      staleBeliefIds: string[];
    };
    expect(staleCheck.fresh).toBe(false);
    expect(staleCheck.staleEvidenceIds).toEqual([seeded.evidenceId]);
    expect(staleCheck.staleBeliefIds).toEqual([seeded.beliefId]);
    expect(stale.text).toContain("STALE");
    expect(stale.exitCode).toBe(1);

    const notJson = join(tempDir(), "skill.md");
    writeFileSync(notJson, first.text);
    const bad = await captureError(() =>
      commandCompileSkill(fixture.ctx, [], reader({ name: "Checkable Skill", check: notJson })),
    );
    expect(bad).toBeInstanceOf(UsageError);
  });

  test("requires --name and rejects an unknown --category", async () => {
    const fixture = setup("wave31 skill usage");
    const missing = await captureError(() => commandCompileSkill(fixture.ctx, [], reader()));
    expect(missing).toBeInstanceOf(UsageError);
    expect((missing as UsageError).message).toContain("--name");

    const blank = await captureError(() =>
      commandCompileSkill(fixture.ctx, [], reader({ name: "  " })),
    );
    expect(blank).toBeInstanceOf(UsageError);

    const category = await captureError(() =>
      commandCompileSkill(fixture.ctx, [], reader({ name: "Cat", category: "nonsense" })),
    );
    expect(category).toBeInstanceOf(UsageError);
    expect((category as UsageError).message).toContain("--category");
  });
});

// ---------------------------------------------------------------------------
// flag reader adapter
// ---------------------------------------------------------------------------

describe("createWave31FlagReader", () => {
  test("normalizes names, reads repeatable values, booleans and negations", () => {
    const flags = new Map<string, string[]>([
      ["claim-key", ["a", "b"]],
      ["max-beliefs", ["7"]],
      ["dry-run", []],
      ["json", ["true"]],
      ["quiet", ["false"]],
    ]);
    const booleans = new Set(["json", "no-verify-checksums", "include-contested"]);
    const adapter = createWave31FlagReader(flags, booleans);

    expect(adapter.value("claimKey")).toBe("b");
    expect(adapter.values("claim-key")).toEqual(["a", "b"]);
    expect(adapter.integer("max-beliefs")).toBe(7);
    expect(adapter.boolean("dry-run")).toBe(true);
    expect(adapter.boolean("json")).toBe(true);
    expect(adapter.boolean("quiet")).toBe(false);
    expect(adapter.boolean("verify-checksums")).toBe(false);
    expect(adapter.negated("verify-checksums")).toBe(true);
    expect(adapter.integer("absent")).toBeUndefined();
    expect(() => adapter.integer("claim-key")).toThrow(UsageError);
  });

  test("accepts a plain record of flag values", () => {
    const adapter = createWave31FlagReader({ scope: "scope_other", out: "SKILL.md" });
    expect(adapter.value("--scope")).toBe("scope_other");
    expect(adapter.values("out")).toEqual(["SKILL.md"]);
    expect(adapter.boolean("out")).toBe(true);
    expect(adapter.boolean("missing")).toBe(false);
  });
});
