/**
 * Wave 30 Slice E — lossless COGX / Mem0 importers and the compiled,
 * traceable `SKILL.md` exporter.
 *
 * The contracts pinned here are the ones that make an import *safe*:
 *
 *  - COGX 0.2 imports through the write gateway only, refuses major version 1,
 *    refuses a tampered checksum fail-closed, never stores `permissions.json`
 *    credentials, and replays idempotently.
 *  - Mem0 `history` DELETE events become real value-keyed tombstones: a
 *    deleted memory is retracted, tombstoned, and blocked on every re-ingest.
 *  - A compiled skill carries belief + evidence ids and verbatim quotes, and
 *    `checkCompiledSkillFreshness` turns stale the moment one cited evidence
 *    record is forgotten.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { canonicalize, generateKeypair, sha256Hex } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  cogxRecordChecksum,
  importCogxDirectory,
  importEvidenceId,
  importMem0Export,
  type CogxImportReport,
  type Mem0ImportReport,
} from "../src/importers.ts";
import {
  checkCompiledSkillFreshness,
  compileSkillFromGraph,
  type CompiledSkillArtifact,
} from "../src/skill-compiler.ts";
import { CortexError, type PrincipalKeypair } from "../src/types.ts";

const NOW = 1_700_000_000_000;

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(name = "wave30 importers"): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:wave30-slice-e", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name, kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-wave30-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const STREAMS = ["documents", "episodes", "entities", "facts", "memories"] as const;
type StreamName = (typeof STREAMS)[number];

const withChecksum = (row: Record<string, unknown>): Record<string, unknown> => ({
  ...row,
  checksum: cogxRecordChecksum(row),
});

interface ArchiveOptions {
  version?: string;
  manifest?: Record<string, unknown>;
  files?: Partial<Record<StreamName, Array<Record<string, unknown>>>>;
  permissions?: Record<string, unknown> | null;
}

function writeArchive(dir: string, options: ArchiveOptions = {}): void {
  const manifest: Record<string, unknown> = {
    format: "cogx",
    version: options.version ?? "0.2",
    name: "wave30 cogx fixture",
    embedding_model: "cogx-embed-1",
    coverage: { documents: 1, episodes: 0 },
    ...(options.manifest ?? {}),
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const stream of STREAMS) {
    const rows = options.files?.[stream];
    if (!rows || rows.length === 0) continue;
    const body = rows.map((row) => JSON.stringify(row)).join("\n");
    writeFileSync(join(dir, `${stream}.jsonl`), `${body}\n`);
  }
  if (options.permissions) {
    writeFileSync(join(dir, "permissions.json"), `${JSON.stringify(options.permissions, null, 2)}\n`);
  }
}

const DOC_TEXT =
  "Apollo 11 mission log: The moon landing happened in 1969. The crew returned safely.";
const FACT_TEXT = "The moon landing happened in 1969.";
const MEMORY_TEXT = "Rene prefers TypeScript for new services.";

const PERMISSIONS = {
  users: [{ name: "rene", password_hash: "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA" }],
};

function standardArchive(options: ArchiveOptions = {}): ArchiveOptions {
  return {
    files: {
      documents: [
        withChecksum({
          id: "doc-1",
          kind: "document",
          text: DOC_TEXT,
          uri: "https://example.test/apollo",
          created_at: NOW,
        }),
      ],
      entities: [withChecksum({ id: "ent-1", name: "Apollo 11", kind: "mission" })],
      facts: [
        withChecksum({
          id: "fact-1",
          claim_key: "mission.moon.year",
          text: FACT_TEXT,
          evidence_ids: ["doc-1"],
          entities: ["ent-1"],
          valid_from: NOW,
        }),
      ],
      memories: [
        withChecksum({
          id: "mem-1",
          memory: MEMORY_TEXT,
          created_at: NOW,
        }),
      ],
    },
    permissions: PERMISSIONS,
    ...options,
  };
}

function parseFrontmatter(markdown: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown);
  if (!match) return {};
  const out: Record<string, string> = {};
  for (const line of (match[1] ?? "").split(/\r?\n/u)) {
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
    const entry = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/u.exec(line);
    if (!entry) continue;
    const key = entry[1] as string;
    let value = (entry[2] ?? "").trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length > 1) {
      value = value.slice(1, -1).replace(/\\"/gu, '"').replace(/\\n/gu, "\n");
    } else {
      value = value.replace(/\s+#.*$/u, "");
    }
    out[key] = value;
  }
  return out;
}

async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error;
  }
}

// ---------------------------------------------------------------------------
// COGX importer
// ---------------------------------------------------------------------------

describe("COGX 0.2 archive importer", () => {
  test("dry run validates manifest, version, checksums and counts without mutating SQLite", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeArchive(dir, standardArchive());

    const report: CogxImportReport = await importCogxDirectory(engine, human, dir, {
      scopeId,
      dryRun: true,
    });

    expect(report.dryRun).toBe(true);
    expect(report.version).toBe("0.2");
    expect(report.scopeId).toBe(scopeId);
    expect(report.documents).toBe(1);
    expect(report.facts).toBe(1);
    expect(report.memories).toBe(1);
    // document evidence + synthesized memory evidence, one belief each.
    expect(report.evidenceImported).toBe(2);
    expect(report.beliefsImported).toBe(2);
    expect(report.credentialsSkipped).toBe(true);
    expect(report.warnings.some((warning) => warning.includes("permissions.json"))).toBe(true);
    expect(report.warnings.some((warning) => warning.includes("embedding_model"))).toBe(true);

    // Nothing was written: no evidence, no beliefs, no tombstones.
    expect(engine.listEvidence(scopeId).length).toBe(0);
    expect(engine.listBeliefs(scopeId, true).length).toBe(0);
    expect(engine.writeGateway.listTombstones(scopeId).length).toBe(0);
  });

  test("imports documents, standalone memories and facts through the write gateway, idempotently", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeArchive(dir, standardArchive());

    const first = await importCogxDirectory(engine, human, dir, { scopeId });
    expect(first.dryRun).toBe(false);
    expect(first.evidenceImported).toBe(2);
    expect(first.beliefsImported).toBe(2);
    expect(first.duplicates).toBe(0);
    expect(first.entitiesAttached).toBe(1);
    expect(first.credentialsSkipped).toBe(true);

    const evidence = engine.listEvidence(scopeId);
    const documentEvidence = evidence.find(
      (record) => record.sourceUri === "cogx://document/doc-1",
    );
    expect(documentEvidence).toBeDefined();
    expect(documentEvidence?.sourceClass).toBe("import_cogx");
    expect(documentEvidence?.integrity).toBe("agent_derived");
    expect(documentEvidence?.status).toBe("active");
    expect(documentEvidence?.content).toBe(DOC_TEXT);
    expect(documentEvidence?.signature.length).toBeGreaterThan(0);

    // `permissions.json` never becomes evidence or a belief.
    expect(evidence.some((record) => (record.sourceUri ?? "").includes("permissions"))).toBe(false);
    expect(evidence.some((record) => JSON.stringify(record.metadata ?? {}).includes("argon2"))).toBe(
      false,
    );
    expect(
      engine.listBeliefs(scopeId, true).some((belief) => belief.content.includes("argon2")),
    ).toBe(false);

    const factBelief = engine.listBeliefs(scopeId, true).find(
      (belief) => belief.claimKey === "mission.moon.year",
    );
    expect(factBelief).toBeDefined();
    expect(factBelief?.standing).toBe("accepted");
    expect(factBelief?.integrity).toBe("agent_derived");
    expect(factBelief?.validAt).toBe(NOW);

    // The fact's provenance really points at the imported document evidence and
    // its quote really is verbatim.
    const why = engine.graphInspect(scopeId, { beliefId: factBelief?.id }).why;
    const parent = why?.derivedFrom.find((edge) => edge.parentType === "evidence");
    expect(parent?.parentId).toBe(documentEvidence?.id);
    expect(parent?.active).toBe(true);
    expect(parent?.evidence?.quoteVerified).toBe(true);

    // Standalone COGX memory: synthesized source evidence + fact belief.
    const memoryEvidence = evidence.find((record) => record.sourceUri === "cogx://memory/mem-1");
    expect(memoryEvidence).toBeDefined();
    expect(memoryEvidence?.content).toBe(MEMORY_TEXT);
    const memoryBelief = engine.listBeliefs(scopeId, true).find(
      (belief) => belief.claimKey === "cogx.memory.mem-1",
    );
    expect(memoryBelief?.content).toBe(MEMORY_TEXT);

    // Idempotent replay: nothing new, nothing duplicated on disk.
    const replay = await importCogxDirectory(engine, human, dir, { scopeId });
    expect(replay.evidenceImported).toBe(0);
    expect(replay.beliefsImported).toBe(0);
    expect(replay.duplicates).toBeGreaterThan(0);
    expect(engine.listEvidence(scopeId).length).toBe(evidence.length);
    expect(engine.listBeliefs(scopeId, true).length).toBe(2);
  });

  test("refuses a major version >= 1 and a malformed version cleanly", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeArchive(dir, standardArchive({ version: "1.0" }));

    const major = await captureError(() => importCogxDirectory(engine, human, dir, { scopeId }));
    expect(major).toBeInstanceOf(CortexError);
    expect((major as CortexError).code).toBe("import.unsupported_version");
    expect(engine.listEvidence(scopeId).length).toBe(0);
    expect(engine.listBeliefs(scopeId, true).length).toBe(0);

    const malformedDir = tempDir();
    writeArchive(malformedDir, standardArchive({ version: "zero-point-two" }));
    const malformed = await captureError(() =>
      importCogxDirectory(engine, human, malformedDir, { scopeId }),
    );
    expect(malformed).toBeInstanceOf(CortexError);
    expect((malformed as CortexError).code).toBe("import.unsupported_version");
  });

  test("refuses a tampered checksum fail-closed, and skips it only when asked", async () => {
    const { engine, human, scopeId } = setup();
    const dir = tempDir();
    writeArchive(dir, standardArchive());
    // Tamper the document after its checksum was computed.
    const signedDocument = { id: "doc-1", text: "Document text as signed", created_at: NOW };
    const checksum = cogxRecordChecksum(signedDocument);
    writeFileSync(
      join(dir, "documents.jsonl"),
      `${JSON.stringify({ ...signedDocument, text: "Document text after tampering", checksum })}\n`,
    );

    const refused = await captureError(() => importCogxDirectory(engine, human, dir, { scopeId }));
    expect(refused).toBeInstanceOf(CortexError);
    expect((refused as CortexError).code).toBe("import.checksum_mismatch");
    expect(engine.listEvidence(scopeId).length).toBe(0);

    const skipped = await importCogxDirectory(engine, human, dir, {
      scopeId,
      onTamper: "skip",
    });
    expect(skipped.skipped).toBeGreaterThan(0);
    expect(skipped.warnings.some((warning) => warning.includes("checksum mismatch"))).toBe(true);
    expect(
      engine.listEvidence(scopeId).some((record) => record.content?.includes("tampered")),
    ).toBe(false);

    // With checksum verification explicitly off the record imports leniently.
    const unverified = setup();
    const lenient = await importCogxDirectory(unverified.engine, unverified.human, dir, {
      scopeId: unverified.scopeId,
      verifyChecksums: false,
    });
    expect(lenient.evidenceImported).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Mem0 importer
// ---------------------------------------------------------------------------

describe("Mem0 export / history.db importer", () => {
  test("dry run counts messages, memories and deletes without writing", async () => {
    const { engine, human, scopeId } = setup();
    const report: Mem0ImportReport = await importMem0Export(
      engine,
      human,
      {
        messages: [{ id: "msg-1", role: "user", content: "Hello", user_id: "u-1" }],
        memories: [{ id: "mem-1", memory: "User likes tea.", user_id: "u-1" }],
        history: [{ memory_id: "mem-1", event: "DELETE", old_memory: "User likes tea." }],
      },
      { scopeId, dryRun: true },
    );
    expect(report.dryRun).toBe(true);
    expect(report.messagesImported).toBe(1);
    expect(report.tombstonesCreated).toBe(1);
    expect(engine.listEvidence(scopeId).length).toBe(0);
    expect(engine.writeGateway.listTombstones(scopeId).length).toBe(0);
  });

  test("preserves messages, imports memories, and tombstones + retracts a DELETE forever", async () => {
    const { engine, human, scopeId } = setup();

    // Phase A: a message and a memory that will later be deleted.
    const phaseA = await importMem0Export(
      engine,
      human,
      {
        messages: [
          {
            id: "msg-1",
            role: "user",
            content: "I moved to Lisbon in March.",
            user_id: "u-1",
            agent_id: "a-1",
            run_id: "r-1",
            created_at: NOW,
          },
        ],
        memories: [
          { id: "mem-2", memory: "User prefers Vim.", user_id: "u-1", hash: "h2", created_at: NOW },
        ],
      },
      { scopeId },
    );
    expect(phaseA.messagesImported).toBe(1);
    expect(phaseA.memoriesImported).toBe(1);
    expect(phaseA.beliefsImported).toBe(1);

    const messageEvidence = engine.getEvidence(
      importEvidenceId(scopeId, "mem0://u-1/msg-1", "I moved to Lisbon in March."),
    );
    expect(messageEvidence).toBeDefined();
    expect(messageEvidence?.sourceClass).toBe("import_mem0");
    expect(messageEvidence?.integrity).toBe("agent_derived");
    const mem0Metadata = messageEvidence?.metadata?.["mem0"] as Record<string, unknown>;
    expect(mem0Metadata["user_id"]).toBe("u-1");
    expect(mem0Metadata["agent_id"]).toBe("a-1");
    expect(mem0Metadata["run_id"]).toBe("r-1");
    expect(mem0Metadata["role"]).toBe("user");

    const mem2EvidenceId = importEvidenceId(scopeId, "mem0://u-1/mem-2", "User prefers Vim.");
    const mem2Evidence = engine.getEvidence(mem2EvidenceId);
    expect(mem2Evidence?.status).toBe("active");
    const mem2Belief = engine.listBeliefs(scopeId, true).find(
      (belief) => belief.claimKey === "mem0.memory.mem-2",
    );
    expect(mem2Belief?.standing).toBe("accepted");

    // Phase B: the Mem0 history log deletes that memory.
    const bundle = {
      memories: [
        { id: "mem-2", memory: "User prefers Vim.", user_id: "u-1", created_at: NOW },
      ],
      history: [
        {
          memory_id: "mem-2",
          old_memory: "User prefers Vim.",
          event: "DELETE" as const,
          created_at: NOW,
        },
        { memory_id: "mem-3", event: "ADD" as const, new_memory: "User likes tea." },
      ],
    };
    const phaseB = await importMem0Export(engine, human, bundle, { scopeId });
    expect(phaseB.historyDeletes).toBe(1);
    expect(phaseB.tombstonesCreated).toBe(1);
    expect(phaseB.retractedEvidenceIds).toContain(mem2EvidenceId);
    // `mem-2` is tombstoned (0 new memories); the history-only ADD for `mem-3`
    // now imports its `new_memory` instead of being silently dropped.
    expect(phaseB.memoriesImported).toBe(1);
    expect(phaseB.beliefsImported).toBe(1);
    expect(phaseB.skipped).toBeGreaterThan(0);

    // The evidence is retracted, the belief is retracted, the value is tombstoned.
    expect(engine.getEvidence(mem2EvidenceId)?.status).toBe("retracted");
    expect(engine.getBelief(mem2Belief?.id as string)?.standing).toBe("retracted");
    const tombstone = engine.writeGateway.tombstoneForValue(scopeId, "User prefers Vim.");
    expect(tombstone).toBeDefined();
    expect(tombstone?.reason).toBe("mem0:DELETE");
    expect(
      engine.listBeliefs(scopeId).some((belief) => belief.claimKey === "mem0.memory.mem-2"),
    ).toBe(false);

    // Replaying the DELETE cannot resurrect anything.
    const replay = await importMem0Export(engine, human, bundle, { scopeId });
    expect(replay.tombstonesCreated).toBe(0);
    expect(replay.memoriesImported).toBe(0);
    expect(replay.skipped).toBeGreaterThan(0);
    expect(
      replay.warnings.some(
        (warning) =>
          warning.includes("no active Mem0 evidence") || warning.includes("tombstoned"),
      ),
    ).toBe(true);
    expect(engine.listEvidence(scopeId).some((record) => record.content === "User prefers Vim.")).toBe(
      false,
    );

    // Even a direct re-ingest of the deleted value is blocked fail-closed.
    const blocked = await captureError(() =>
      engine.recordEvidence(
        { scopeId, content: "User prefers Vim.", sourceUri: "mem0://u-1/mem-2" },
        human,
      ),
    );
    expect(blocked).toBeInstanceOf(CortexError);
    expect((blocked as CortexError).code).toBe("tombstone_blocked");
  });
});

// ---------------------------------------------------------------------------
// Compiled skill exporter
// ---------------------------------------------------------------------------

describe("compiled traceable SKILL.md", () => {
  test("compiles accepted + contested beliefs into valid frontmatter citing verbatim quotes", async () => {
    const { engine, human, scopeId } = setup("wave30 skill graph");
    const e1 = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Cortex refuses to answer when evidence is missing. Unsupported claims abstain honestly.",
        sourceUri: "doc://abstention",
        sourceClass: "test",
      },
      human,
    );
    const e2 = await engine.recordEvidence(
      {
        scopeId,
        content: "Release note: the deploy window is Tuesday for the platform team.",
        sourceUri: "doc://tuesday",
        sourceClass: "test",
      },
      human,
    );
    const e3 = await engine.recordEvidence(
      {
        scopeId,
        content: "Release note: the deploy window is Thursday for the platform team.",
        sourceUri: "doc://thursday",
        sourceClass: "test",
      },
      human,
    );
    const b1 = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "answer.abstention",
        content: "Cortex abstains when evidence is missing.",
        derivedFrom: [e1.id],
        quotes: ["Unsupported claims abstain honestly."],
      },
      human,
    );
    const b2 = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "deploy.window",
        content: "The deploy window is Tuesday.",
        derivedFrom: [e2.id],
        quotes: ["the deploy window is Tuesday"],
      },
      human,
    );
    const b3 = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "deploy.window",
        content: "The deploy window is Thursday.",
        derivedFrom: [e3.id],
        quotes: ["the deploy window is Thursday"],
      },
      human,
    );
    expect(b1.standing).toBe("accepted");
    expect(b2.standing).toBe("accepted");
    expect(b3.standing).toBe("contested");
    expect(engine.getBelief(b2.id)?.standing).toBe("contested");

    const artifact = compileSkillFromGraph(engine, scopeId, {
      name: "Wave 30 Compiled Skill",
      description: "Compiled from signed evidence so every rule cites its provenance.",
      category: "features",
    });

    const frontmatter = parseFrontmatter(artifact.markdown);
    expect(frontmatter["name"]).toBe("Wave 30 Compiled Skill");
    expect(frontmatter["version"]).toBe("1.0.0");
    expect(frontmatter["description"]).toBe(
      "Compiled from signed evidence so every rule cites its provenance.",
    );
    expect(frontmatter["category"]).toBe("features");
    expect(frontmatter["status"]).toBe("active");
    expect(frontmatter["license"]).toBe("Apache-2.0");
    for (const required of ["name", "version", "description", "category", "status"]) {
      expect(frontmatter[required]?.length ?? 0).toBeGreaterThan(0);
    }
    expect((frontmatter["description"] ?? "").trim().length).toBeGreaterThanOrEqual(20);
    expect(/^\d+\.\d+\.\d+/u.test(frontmatter["version"] ?? "")).toBe(true);
    expect(["core", "features", "harnesses", "ecosystem", "design"]).toContain(
      frontmatter["category"] as string,
    );

    // Contested beliefs are NEVER settled rules: only the accepted claim is a
    // `### R<n>` rule, and every rule cites belief + evidence + verbatim quote.
    expect(artifact.rules.length).toBe(1);
    expect(artifact.rules[0]?.beliefId).toBe(b1.id);
    for (const rule of artifact.rules) {
      expect(artifact.markdown).toContain(`[${rule.beliefId}]`);
      expect(rule.evidence.length).toBeGreaterThan(0);
      for (const cited of rule.evidence) {
        expect(artifact.markdown).toContain(`[${cited.evidenceId}]`);
        expect(cited.quote).toBeDefined();
        expect(artifact.markdown).toContain(`Quote: ${JSON.stringify(cited.quote)}`);
      }
    }
    expect(artifact.markdown).toContain(
      'Quote: "Unsupported claims abstain honestly."',
    );

    // Dissent is never hidden — and never mistaken for a settled rule.
    expect(artifact.markdown).toContain("## Open Contested Claims");
    expect(artifact.openContested.map((entry) => entry.beliefId).sort()).toEqual(
      [b2.id, b3.id].sort(),
    );
    const ruleHeadings = artifact.markdown.match(/^### R\d+\./gmu) ?? [];
    expect(ruleHeadings.length).toBe(1);
    const ruleBody = (artifact.markdown.split(/^### R\d+\./gmu).slice(1)[0] ?? "").split(/\n## /u)[0] ?? "";
    for (const contestedId of [b2.id, b3.id]) {
      expect(ruleBody).not.toContain(contestedId);
      expect(artifact.rules.some((rule) => rule.beliefId === contestedId)).toBe(false);
    }
    const contestedSection = artifact.markdown.split("## Open Contested Claims")[1] ?? "";
    expect(contestedSection).toContain(b2.id);
    expect(contestedSection).toContain(b3.id);
    expect(artifact.provenance.evidenceIds).toEqual([e1.id]);
    expect(artifact.provenance.beliefIds).toEqual([b1.id, b2.id, b3.id].sort());
    expect(artifact.frontmatter.version).toBe("1.0.0");
    expect(artifact.slug).toBe("wave-30-compiled-skill");

    // Fresh immediately after compilation.
    const initial = checkCompiledSkillFreshness(engine, scopeId, artifact);
    expect(initial.fresh).toBe(true);
    expect(initial.staleEvidenceIds).toEqual([]);
    expect(initial.staleBeliefIds).toEqual([]);
    expect(initial.contestedBeliefIds).toEqual([]);
    expect(initial.checkedEvidence).toBe(1);
    expect(initial.checkedBeliefs).toBe(3);

    // Forget one cited evidence record: the artifact is immediately stale and
    // names the exact evidence + belief that cascaded.
    engine.forget({ evidenceId: e1.id, reason: "wave30 freshness probe" }, human);
    const stale = checkCompiledSkillFreshness(engine, scopeId, artifact);
    expect(stale.fresh).toBe(false);
    expect(stale.staleEvidenceIds).toEqual([e1.id]);
    expect(stale.staleBeliefIds).toEqual([b1.id]);
    expect(stale.contestedBeliefIds).toEqual([]);
    expect(stale.reasons.length).toBeGreaterThan(0);
    // The uncontested part of the graph is untouched.
    expect(stale.staleEvidenceIds).not.toContain(e2.id);
    expect(stale.staleBeliefIds).not.toContain(b2.id);
  });

  test("deterministic compile output and a canonical description warning", async () => {
    const { engine, human, scopeId } = setup("wave30 determinism");
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Deterministic ordering: rules sort by claim key then belief id.",
        sourceUri: "doc://determinism",
        sourceClass: "test",
      },
      human,
    );
    for (const [claimKey, content] of [
      ["rule.beta", "Rule B is ordered second."],
      ["rule.alpha", "Rule A is ordered first."],
    ] as const) {
      await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey,
          content,
          derivedFrom: [evidence.id],
          quotes: ["rules sort by claim key then belief id"],
        },
        human,
      );
      // the quote above only exists in the evidence once; assertBelief verifies
      // it against the cited evidence on every write.
    }
    const first = compileSkillFromGraph(engine, scopeId, {
      name: "Deterministic Skill",
      description: "Short.",
      category: "core",
    });
    const second = compileSkillFromGraph(engine, scopeId, {
      name: "Deterministic Skill",
      description: "Short.",
      category: "core",
    });
    expect(first.markdown).toBe(second.markdown);
    expect(first.rules.map((rule) => rule.claimKey)).toEqual(["rule.alpha", "rule.beta"]);
    expect(first.warnings.some((warning) => warning.includes("20 characters"))).toBe(true);
  });
});

// A tiny guard that the checksum helper is the documented one.
describe("COGX checksum helper", () => {
  test("hashes the canonical record payload without the checksum field", () => {
    const record = { b: 2, a: 1 };
    expect(cogxRecordChecksum(record)).toBe(sha256Hex(canonicalize({ a: 1, b: 2 })));
    expect(cogxRecordChecksum({ ...record, checksum: "ignored" })).toBe(
      cogxRecordChecksum(record),
    );
  });
});

// ---------------------------------------------------------------------------
// Wave 30 review regressions
// ---------------------------------------------------------------------------

/** Decode a YAML double-quoted scalar; throws on any unknown escape. */
function decodeYamlScalar(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw;
  const inner = raw.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i] as string;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) throw new Error("dangling YAML escape");
    if (next === "\\") {
      out += "\\";
      i += 1;
      continue;
    }
    if (next === '"') {
      out += '"';
      i += 1;
      continue;
    }
    if (next === "n") {
      out += "\n";
      i += 1;
      continue;
    }
    if (next === "r") {
      out += "\r";
      i += 1;
      continue;
    }
    if (next === "t") {
      out += "\t";
      i += 1;
      continue;
    }
    if (next === "u") {
      const hex = inner.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/u.test(hex)) throw new Error(`bad \\u escape: ${hex}`);
      out += String.fromCharCode(Number.parseInt(hex, 16));
      i += 5;
      continue;
    }
    throw new Error(`unknown YAML escape \\${next}`);
  }
  return out;
}

describe("Mem0 history-only ADD / UPDATE / DELETE", () => {
  test("imports history-only ADD, supersedes on UPDATE, retracts an earlier-run DELETE, and replays as duplicates", async () => {
    const { engine, human, scopeId } = setup("wave30 mem0 history");

    // Earlier run: two memories that later history entries target.
    const earlier = await importMem0Export(
      engine,
      human,
      {
        memories: [
          { id: "mem-1", memory: "User prefers Vim.", user_id: "u-1", created_at: NOW },
          { id: "mem-7", memory: "User prefers dark mode.", user_id: "u-1", created_at: NOW },
        ],
      },
      { scopeId },
    );
    expect(earlier.memoriesImported).toBe(2);
    expect(earlier.beliefsImported).toBe(2);

    const oldVimBelief = engine
      .listBeliefs(scopeId)
      .find((belief) => belief.claimKey === "mem0.memory.mem-1");
    expect(oldVimBelief?.standing).toBe("accepted");
    const mem7EvidenceId = importEvidenceId(
      scopeId,
      "mem0://u-1/mem-7",
      "User prefers dark mode.",
    );
    expect(engine.getEvidence(mem7EvidenceId)?.status).toBe("active");

    const bundle = {
      history: [
        {
          memory_id: "mem-2",
          event: "ADD" as const,
          new_memory: "User prefers tea.",
          user_id: "u-1",
        },
        {
          memory_id: "mem-1",
          event: "UPDATE" as const,
          old_memory: "User prefers Vim.",
          new_memory: "User prefers Neovim.",
          user_id: "u-1",
        },
        {
          memory_id: "mem-7",
          event: "DELETE" as const,
          old_memory: "User prefers dark mode.",
        },
      ],
    };
    const report = await importMem0Export(engine, human, bundle, { scopeId });
    expect(report.historyAdds).toBe(1);
    expect(report.historyUpdates).toBe(1);
    expect(report.historyDeletes).toBe(1);
    expect(report.retractedEvidenceIds).toContain(mem7EvidenceId);

    // The history-only ADD imported `new_memory` instead of being dropped.
    const teaEvidence = engine.getEvidence(
      importEvidenceId(scopeId, "mem0://u-1/mem-2", "User prefers tea."),
    );
    expect(teaEvidence?.status).toBe("active");
    expect(
      engine
        .listBeliefs(scopeId)
        .some(
          (belief) =>
            belief.claimKey === "mem0.memory.mem-2" && belief.content === "User prefers tea.",
        ),
    ).toBe(true);

    // The UPDATE superseded the prior belief on the same claim key.
    expect(engine.getBelief(oldVimBelief?.id as string)?.standing).toBe("superseded");
    const current = engine
      .listBeliefs(scopeId)
      .filter((belief) => belief.claimKey === "mem0.memory.mem-1");
    expect(current.length).toBe(1);
    expect(current[0]?.content).toBe("User prefers Neovim.");
    expect(current[0]?.standing).toBe("accepted");
    expect(report.beliefsSuperseded).toBe(1);

    // The DELETE retracted evidence imported by an *earlier* run.
    expect(engine.getEvidence(mem7EvidenceId)?.status).toBe("retracted");
    expect(
      engine.writeGateway.tombstoneForValue(scopeId, "User prefers dark mode."),
    ).toBeDefined();

    // A dry run and the second real import agree: zero new imports, and the
    // same duplicate count (no drift between planning and writing).
    const dry = await importMem0Export(engine, human, bundle, { scopeId, dryRun: true });
    const replay = await importMem0Export(engine, human, bundle, { scopeId });
    for (const next of [dry, replay]) {
      expect(next.messagesImported).toBe(0);
      expect(next.memoriesImported).toBe(0);
      expect(next.beliefsImported).toBe(0);
      expect(next.beliefsSuperseded).toBe(0);
    }
    expect(replay.duplicates).toBeGreaterThan(0);
    expect(replay.duplicates).toBe(dry.duplicates);
    expect(replay.skipped).toBe(dry.skipped);
    expect(replay.tombstonesCreated).toBe(dry.tombstonesCreated);
    expect(replay.retractedEvidenceIds).toEqual(dry.retractedEvidenceIds);
  });
});

describe("COGX integrity regressions", () => {
  test("verifies a checksum over a nested canonical payload in any key order", async () => {
    const { engine, human, scopeId } = setup("wave30 cogx nested");
    const dir = tempDir();
    const nested = {
      id: "doc-nested",
      text: "Nested metadata is canonicalised before hashing.",
      metadata: { zeta: [3, { b: 2, a: 1 }], alpha: { deep: { value: true } } },
      created_at: NOW,
    };
    const checksum = cogxRecordChecksum(nested);
    const reordered = {
      created_at: NOW,
      metadata: { alpha: { deep: { value: true } }, zeta: [3, { a: 1, b: 2 }] },
      text: "Nested metadata is canonicalised before hashing.",
      id: "doc-nested",
      checksum,
    };
    writeArchive(dir, { files: { documents: [reordered] }, permissions: null });

    const report = await importCogxDirectory(engine, human, dir, { scopeId });
    expect(report.evidenceImported).toBe(1);
    expect(report.warnings.some((warning) => warning.includes("checksum"))).toBe(false);
    expect(report.warnings.some((warning) => warning.includes("missing checksum"))).toBe(false);
  });

  test("warns on a missing checksum and fails closed with requireChecksums", async () => {
    const { engine, human, scopeId } = setup("wave30 cogx missing");
    const dir = tempDir();
    writeArchive(dir, {
      files: { documents: [{ id: "doc-1", text: "No checksum here." }] },
      permissions: null,
    });
    const report = await importCogxDirectory(engine, human, dir, { scopeId });
    expect(
      report.warnings.some((warning) => warning.includes("missing checksum on documents.jsonl")),
    ).toBe(true);

    const strict = setup("wave30 cogx strict");
    const strictDir = tempDir();
    writeArchive(strictDir, {
      files: { documents: [{ id: "doc-2", text: "Strict checksum required." }] },
      permissions: null,
    });
    const error = await captureError(() =>
      importCogxDirectory(strict.engine, strict.human, strictDir, {
        scopeId: strict.scopeId,
        requireChecksums: true,
      }),
    );
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("import.checksum_missing");
    expect(strict.engine.listEvidence(strict.scopeId).length).toBe(0);
  });

  test("rejects non-object entries and invalid JSON in array form as import.malformed_record", async () => {
    const { engine, human, scopeId } = setup("wave30 cogx malformed");
    const nonObjectDir = tempDir();
    writeArchive(nonObjectDir, { permissions: null });
    writeFileSync(
      join(nonObjectDir, "documents.jsonl"),
      `${JSON.stringify([{ id: "a", text: "ok" }, "not-an-object"])}\n`,
    );
    const nonObject = await captureError(() =>
      importCogxDirectory(engine, human, nonObjectDir, { scopeId }),
    );
    expect(nonObject).toBeInstanceOf(CortexError);
    expect((nonObject as CortexError).code).toBe("import.malformed_record");

    const badJsonDir = tempDir();
    writeArchive(badJsonDir, { permissions: null });
    writeFileSync(join(badJsonDir, "documents.jsonl"), '[{"id": "a",\n');
    const badJson = await captureError(() =>
      importCogxDirectory(engine, human, badJsonDir, { scopeId }),
    );
    expect(badJson).toBeInstanceOf(CortexError);
    expect((badJson as CortexError).code).toBe("import.malformed_record");
  });
});

describe("SKILL.md YAML escaping", () => {
  test("round-trips backslashes, quotes, colons, CRLF and tabs through valid YAML", async () => {
    const { engine, human, scopeId } = setup("wave30 yaml");
    const evidence = await engine.recordEvidence(
      { scopeId, content: "YAML escaping evidence.", sourceUri: "doc://yaml" },
      human,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "yaml.escape",
        content: "YAML values are escaped.",
        derivedFrom: [evidence.id],
        quotes: ["YAML escaping evidence."],
      },
      human,
    );
    const description =
      'Path C:\\Users\\test\\path\\ ends with \\, "quoted" and a: colon.\r\nNext\tline.';
    const artifact = compileSkillFromGraph(engine, scopeId, {
      name: "YAML Escape Skill",
      description,
      category: "core",
      compiledAt: NOW,
    });

    const frontmatter = parseFrontmatter(artifact.markdown);
    expect(frontmatter["name"]).toBe("YAML Escape Skill");
    expect(frontmatter["category"]).toBe("core");
    expect(frontmatter["status"]).toBe("active");

    const descriptionLine = artifact.markdown
      .split("\n")
      .find((line) => line.startsWith("description: "));
    expect(descriptionLine).toBeDefined();
    const raw = (descriptionLine as string).slice("description: ".length);
    // No raw control characters may survive in a single frontmatter line.
    expect(raw).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/u);
    // The double-quoted scalar is a legal YAML escape sequence for every `\`.
    expect(raw.startsWith('"') && raw.endsWith('"')).toBe(true);
    expect(decodeYamlScalar(raw)).toBe(description);
  });
});

describe("SKILL.md freshness regressions", () => {
  test("catches a newly contested belief", async () => {
    const { engine, human, scopeId } = setup("wave30 contested drift");
    const evidence = await engine.recordEvidence(
      { scopeId, content: "Deploy window evidence at build time.", sourceUri: "doc://deploy" },
      human,
    );
    const accepted = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "deploy.weekday",
        content: "The deploy window is Tuesday.",
        derivedFrom: [evidence.id],
        quotes: ["Deploy window evidence at build time."],
      },
      human,
    );
    const artifact = compileSkillFromGraph(engine, scopeId, {
      name: "Deploy Skill",
      description: "Compiled deploy skill for contested drift.",
      category: "core",
      compiledAt: NOW,
    });
    const before = checkCompiledSkillFreshness(engine, scopeId, artifact);
    expect(before.fresh).toBe(true);
    expect(before.contestedBeliefIds).toEqual([]);

    // A conflicting claim under the same key contests the compiled belief.
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "deploy.weekday",
        content: "The deploy window is Thursday.",
        derivedFrom: [evidence.id],
        quotes: ["Deploy window evidence at build time."],
      },
      human,
    );
    expect(engine.getBelief(accepted.id)?.standing).toBe("contested");

    const after = checkCompiledSkillFreshness(engine, scopeId, artifact);
    expect(after.fresh).toBe(false);
    expect(after.contestedBeliefIds).toEqual([accepted.id]);
    expect(after.staleBeliefIds).toEqual([]);
  });

  test("flags a multi-hop A→B→C retraction and content-hash tampering", async () => {
    const { engine, human, scopeId } = setup("wave30 multi-hop");
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Chain root evidence for multi-hop provenance.",
        sourceUri: "doc://chain",
      },
      human,
    );
    const a = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "chain.a",
        content: "Chain A is grounded.",
        derivedFrom: [evidence.id],
        quotes: ["Chain root evidence for multi-hop provenance."],
      },
      human,
    );
    const b = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "chain.b",
        content: "Chain B follows A.",
        derivedFrom: [a.id],
      },
      human,
    );
    const c = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "chain.c",
        content: "Chain C follows B.",
        derivedFrom: [b.id],
      },
      human,
    );
    const artifact = compileSkillFromGraph(engine, scopeId, {
      name: "Chain Skill",
      description: "Compiled chain skill for freshness regressions.",
      category: "core",
      compiledAt: NOW,
    });
    expect(artifact.provenance.beliefIds).toEqual([a.id, b.id, c.id].sort());
    expect(artifact.provenance.evidenceIds).toEqual([evidence.id]);

    const before = checkCompiledSkillFreshness(engine, scopeId, artifact);
    expect(before.fresh).toBe(true);

    // Content-hash tampering is caught without touching the database.
    const evidenceTampered = JSON.parse(JSON.stringify(artifact)) as CompiledSkillArtifact;
    const evidenceEntry = evidenceTampered.provenance.evidence[0];
    expect(evidenceEntry).toBeDefined();
    (evidenceEntry as { contentHash: string }).contentHash = "0".repeat(64);
    const evidenceChange = checkCompiledSkillFreshness(engine, scopeId, evidenceTampered);
    expect(evidenceChange.fresh).toBe(false);
    expect(evidenceChange.staleEvidenceIds).toEqual([evidence.id]);
    expect(evidenceChange.staleBeliefIds).toEqual([]);

    const beliefTampered = JSON.parse(JSON.stringify(artifact)) as CompiledSkillArtifact;
    const beliefEntry = beliefTampered.provenance.beliefs.find(
      (entry) => entry.beliefId === a.id,
    );
    expect(beliefEntry).toBeDefined();
    (beliefEntry as { contentHash: string }).contentHash = "1".repeat(64);
    const beliefChange = checkCompiledSkillFreshness(engine, scopeId, beliefTampered);
    expect(beliefChange.fresh).toBe(false);
    expect(beliefChange.staleBeliefIds).toEqual([a.id]);
    expect(beliefChange.staleEvidenceIds).toEqual([]);

    // Forgetting the root evidence cascades through every hop.
    engine.forget({ evidenceId: evidence.id, reason: "wave30 multi-hop probe" }, human);
    const stale = checkCompiledSkillFreshness(engine, scopeId, artifact);
    expect(stale.fresh).toBe(false);
    expect(stale.staleEvidenceIds).toEqual([evidence.id]);
    expect(stale.staleBeliefIds).toEqual([a.id, b.id, c.id].sort());
  });
});

describe("COGX path safety", () => {
  test("rejects a stream file whose realpath escapes the archive root", async () => {
    const { engine, human, scopeId } = setup("wave30 cogx symlink");
    const dir = tempDir();
    writeArchive(dir, { permissions: null });
    const outside = join(tempDir(), "outside.jsonl");
    writeFileSync(outside, `${JSON.stringify({ id: "evil", text: "escaped content" })}\n`);
    symlinkSync(outside, join(dir, "documents.jsonl"));

    const error = await captureError(() =>
      importCogxDirectory(engine, human, dir, { scopeId }),
    );
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("import.unsafe_path");
    expect(engine.listEvidence(scopeId).length).toBe(0);
  });
});

describe("SKILL.md contest filtering and truncation", () => {
  test("honours includeContested:false even when standings lists contested", async () => {
    const { engine, human, scopeId } = setup("wave30 contest filter");
    const evidence = await engine.recordEvidence(
      { scopeId, content: "Conflicting deploy window evidence.", sourceUri: "doc://conflict" },
      human,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "deploy.conflict",
        content: "The deploy window is Tuesday.",
        derivedFrom: [evidence.id],
        quotes: ["Conflicting deploy window evidence."],
      },
      human,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "deploy.conflict",
        content: "The deploy window is Thursday.",
        derivedFrom: [evidence.id],
        quotes: ["Conflicting deploy window evidence."],
      },
      human,
    );
    const artifact = compileSkillFromGraph(engine, scopeId, {
      name: "Contest Filter Skill",
      description: "Compiled skill that hides contested claims explicitly.",
      category: "core",
      standings: ["accepted", "corroborated", "contested"],
      includeContested: false,
      compiledAt: NOW,
    });
    expect(artifact.openContested).toEqual([]);
    expect(artifact.rules.every((rule) => rule.standing !== "contested")).toBe(true);
    expect(artifact.rules.length).toBe(0);
    expect(artifact.markdown).not.toContain("## Open Contested Claims");
    expect(artifact.provenance.contestedBeliefIds).toEqual([]);
  });

  test("renders a visible truncation note when maxBeliefs cuts the graph", async () => {
    const { engine, human, scopeId } = setup("wave30 truncation");
    const evidence = await engine.recordEvidence(
      { scopeId, content: "Truncation fixture evidence.", sourceUri: "doc://truncation" },
      human,
    );
    for (const [claimKey, content] of [
      ["truncate.alpha", "Alpha claim."],
      ["truncate.beta", "Beta claim."],
    ] as const) {
      await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey,
          content,
          derivedFrom: [evidence.id],
          quotes: ["Truncation fixture evidence."],
        },
        human,
      );
    }
    const artifact = compileSkillFromGraph(engine, scopeId, {
      name: "Truncated Skill",
      description: "Compiled skill that is deliberately truncated.",
      category: "core",
      maxBeliefs: 1,
      compiledAt: NOW,
    });
    expect(artifact.rules.length).toBe(1);
    expect(artifact.markdown).toContain("_Note: truncated to 1 of 2 matching beliefs._");
    expect(artifact.warnings.some((warning) => warning.includes("maxBeliefs=1"))).toBe(true);
  });
});
