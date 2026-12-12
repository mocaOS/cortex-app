/**
 * Wave 10 — Cortex v1.0 ZIP → Cortex v2 end-to-end migration.
 *
 * A real v1.0 archive is a ZIP_DEFLATED container of 15 sections: a JSON
 * manifest, seven NDJSON streams the v2 reader consumes, plus the graph
 * side-car sections (mentions, members, merge history, system meta, skills)
 * and the original upload bytes under `files/`. This suite builds such an
 * archive byte-for-byte in-process (local headers + central directory) so the
 * migration path is exercised exactly as an operator would run it.
 *
 * Migration is byte-exact: chunk rows are nested `{ "chunk": {...},
 * "document_id": ... }`, relationships carry `rel_type` as their only
 * predicate, and provenance uses v1's `source_document_ids` /
 * `source_document_id` / `source_chunk_ids` keys — no mirrored top-level
 * fields. A ZIP without `manifest.json` is rejected outright.
 *
 * Everything is black-box over the public engine API.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateRawSync } from "node:zlib";

import {
  CortexEngine,
  generateKeypair,
  zipEntries,
  type PrincipalKeypair,
} from "../src/index.ts";

// ---------------------------------------------------------------------------
// minimal, real ZIP writer (deflate local headers + central directory + EOCD)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    crc = (CRC_TABLE[(crc ^ (data[index] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipFile {
  name: string;
  data: string | Buffer;
}

/** Build a valid ZIP (method 8) that v1.ts `readZip` can read back. */
function buildZip(files: ZipFile[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = typeof file.data === "string" ? Buffer.from(file.data, "utf8") : file.data;
    const compressed = deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(8, 10); // deflate
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);

    localParts.push(local, name, compressed);
    centralParts.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

// ---------------------------------------------------------------------------
// realistic Cortex v1.0 archive fixture
// ---------------------------------------------------------------------------

const EMBEDDING_DIMENSION = 1536;

/** Deterministic 1536-d vector — same dimension v1.0 exported. */
function v1Embedding(seed: number): number[] {
  return Array.from(
    { length: EMBEDDING_DIMENSION },
    (_unused, index) => ((seed * 13 + index * 7) % 101) / 1000,
  );
}

function ndjson(rows: unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function chunkRecord(input: {
  id: string;
  documentId: string;
  content: string;
  seed: number;
  chunkIndex: number;
}): Record<string, unknown> {
  const chunk = {
    id: input.id,
    content: input.content,
    embedding: v1Embedding(input.seed),
    chunk_index: input.chunkIndex,
    content_hash: `sha256:${input.id}-hash`,
    token_count: input.content.split(/\s+/u).length,
    start_char: 0,
    end_char: input.content.length,
    created_at: "2025-01-15T10:05:00Z",
  };
  // Exact v1.0 record shape (library_transfer_service.py `_chunk_records`):
  // the chunk body is nested, the owning document sits at the row level.
  return { chunk, document_id: input.documentId };
}

const DOCUMENT = {
  id: "doc_1",
  filename: "engineering-handbook.md",
  file_type: "text/markdown",
  file_size: 2048,
  file_path: "/app/uploads/doc_1_engineering-handbook.md",
  upload_date: "2025-01-15T10:00:00Z",
  chunk_count: 2,
  processing_status: "completed",
  source: "upload",
  content_status: "extracted",
  content_note: null,
  git_connection_id: null,
  git_path: null,
  git_blob_sha: null,
  git_commit_sha: null,
  git_sync_status: null,
  source_key: "sha256:6b1e0e4c9d1a0f4e",
  claims_version: 1,
  completed_file_sha256: "6b1e0e4c9d1a0f4e7c8b9a0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f",
  completed_config_hash: "cfg:default-v1",
  delta_in_progress: false,
  delta_orphan_candidates: [],
};

const ENTITIES = [
  {
    id: "ent_1",
    name: "Onboarding",
    type: "Process",
    description: "Onboarding is the first-week ramp for new hires.",
    embedding: v1Embedding(11),
    mention_count: 4,
    aliases: ["Ramp"],
    curated_at: null,
    created_at: "2025-01-15T10:06:00Z",
    updated_at: "2025-01-15T10:06:00Z",
    source_chunk_ids: ["chunk_1"],
  },
  {
    id: "ent_2",
    name: "People Team",
    type: "Team",
    description: "The People Team owns onboarding and new-hire support.",
    embedding: v1Embedding(12),
    mention_count: 3,
    aliases: [],
    curated_at: null,
    created_at: "2025-01-15T10:06:00Z",
    updated_at: "2025-01-15T10:06:00Z",
    source_chunk_ids: ["chunk_1"],
  },
  {
    id: "ent_3",
    name: "Release Policy",
    type: "Policy",
    description: "The release policy defines the Friday deploy freeze.",
    embedding: v1Embedding(13),
    mention_count: 2,
    aliases: [],
    curated_at: null,
    created_at: "2025-01-15T10:06:00Z",
    updated_at: "2025-01-15T10:06:00Z",
    source_chunk_ids: ["chunk_2"],
  },
];

// v1.0 exports the predicate as `rel_type` only, and provenance under
// `source_document_id` / `source_document_ids` / `source_chunk_ids`.
const RELATIONSHIPS = [
  {
    source: "Onboarding",
    target: "People Team",
    rel_type: "owned_by",
    description: "Onboarding is owned by the People Team.",
    weight: 0.92,
    confidence: 0.95,
    extraction_method: "llm",
    source_chunk_ids: ["chunk_1"],
    extracted_at: "2025-01-15T10:07:00Z",
  },
  {
    source: "Release Policy",
    target: "Friday Freeze",
    rel_type: "requires",
    description: "Release Policy requires a Friday freeze before production deploy.",
    weight: 0.88,
    confidence: 0.9,
    extraction_method: "llm",
    // Document-scoped in v1: forgetting doc_1 must retract exactly this belief.
    source_document_id: "doc_1",
    source_document_ids: ["doc_1"],
    extracted_at: "2025-01-15T10:07:00Z",
  },
  {
    source: "Friday Freeze",
    target: "Production Deploy",
    rel_type: "precedes",
    description: "A Friday freeze precedes the production deploy.",
    weight: 0.81,
    confidence: 0.86,
    extraction_method: "llm",
    source_chunk_ids: ["chunk_2"],
    extracted_at: "2025-01-15T10:07:00Z",
  },
];

const COMMUNITIES = [
  {
    id: "comm_1",
    name: "People Operations",
    summary: "People Operations covers onboarding, teams and the release freeze.",
    entity_count: 3,
    collection_id: "col_1",
    source_chunk_ids: ["chunk_1"],
  },
];

/** Every section a real v1.0 export writes, in its real shape. */
function v1ArchiveFiles(): ZipFile[] {
  return [
    {
      name: "manifest.json",
      data: JSON.stringify(
        {
          version: "1.0",
          export_date: "2025-01-16T08:00:00Z",
          embedding_model: "text-embedding-3-small",
          embedding_dimension: EMBEDDING_DIMENSION,
          stats: {
            document_count: 1,
            chunk_count: 2,
            entity_count: ENTITIES.length,
            relationship_count: RELATIONSHIPS.length,
            community_count: COMMUNITIES.length,
            collection_count: 1,
            skill_count: 1,
          },
        },
        null,
        2,
      ),
    },
    {
      name: "collections.ndjson",
      data: ndjson([
        {
          id: "col_1",
          name: "Engineering",
          description: "Engineering handbook and policies.",
          created_at: "2025-01-10T09:00:00Z",
          document_count: 1,
        },
      ]),
    },
    {
      name: "collection_members.ndjson",
      data: ndjson([{ collection_id: "col_1", document_id: "doc_1" }]),
    },
    { name: "documents.ndjson", data: ndjson([DOCUMENT]) },
    {
      name: "chunks.ndjson",
      data: ndjson([
        chunkRecord({
          id: "chunk_1",
          documentId: "doc_1",
          content: "New hires finish the security review during onboarding week one.",
          seed: 21,
          chunkIndex: 0,
        }),
        chunkRecord({
          id: "chunk_2",
          documentId: "doc_1",
          content: "Release freezes begin every Friday before the production deploy.",
          seed: 22,
          chunkIndex: 1,
        }),
      ]),
    },
    { name: "entities.ndjson", data: ndjson(ENTITIES) },
    {
      name: "retired_entities.ndjson",
      data: ndjson([
        {
          name: "Legacy Onboarding",
          type: "Process",
          description: "Retired pre-2024 onboarding flow.",
          retired_at: "2024-12-01T00:00:00Z",
          retired_from_document: "doc_1",
          curated_at: "2024-11-01T00:00:00Z",
          aliases: ["Old Ramp"],
        },
      ]),
    },
    { name: "relationships.ndjson", data: ndjson(RELATIONSHIPS) },
    { name: "communities.ndjson", data: ndjson(COMMUNITIES) },
    {
      name: "community_members.ndjson",
      data: ndjson([
        { community_id: "comm_1", entity_name: "Onboarding" },
        { community_id: "comm_1", entity_name: "People Team" },
        { community_id: "comm_1", entity_name: "Release Policy" },
      ]),
    },
    {
      name: "chunk_mentions.ndjson",
      data: ndjson([
        { chunk_id: "chunk_1", entity_name: "Onboarding" },
        { chunk_id: "chunk_1", entity_name: "People Team" },
        { chunk_id: "chunk_2", entity_name: "Release Policy" },
      ]),
    },
    {
      name: "merge_history.ndjson",
      data: ndjson([
        {
          id: "merge_1",
          source_entity: "Old Ramp",
          target_entity: "Onboarding",
          merged_at: "2024-12-02T00:00:00Z",
          reason: "alias consolidation",
        },
      ]),
    },
    {
      name: "system_meta.ndjson",
      data: ndjson([
        { key: "schema_version", value: "1.0" },
        { key: "last_full_reprocess", value: "2025-01-14T00:00:00Z" },
      ]),
    },
    {
      name: "skills.ndjson",
      data: ndjson([
        {
          skill_id: "release-audit",
          name: "Release Audit",
          directory_path: "skills/release-audit",
          config_schema: { type: "object", properties: { token: { type: "string", secret: true } } },
        },
      ]),
    },
    {
      name: "skills/release-audit/SKILL.md",
      data: "# Release Audit\n\nCheck the Friday freeze before deploys.\n",
    },
    {
      name: "skills/release-audit/tools.json",
      data: JSON.stringify({ tools: [{ name: "check_freeze", command: "audit freeze" }] }),
    },
    {
      name: "skills/release-audit/config.json",
      data: JSON.stringify({ token: "" }),
    },
    {
      name: "files/doc_1.md",
      data: "# Engineering Handbook\n\nSecurity review in onboarding week one.\n",
    },
  ];
}

function writeV1Zip(dir: string): string {
  const path = join(dir, "cortex-v1-export.zip");
  writeFileSync(path, buildZip(v1ArchiveFiles()));
  return path;
}

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-v1-e2e-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: ConstructorParameters<typeof CortexEngine>[0] = {}) {
  const engine = new CortexEngine(options);
  const human = generateKeypair("human:wave10-migration", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave10-migration", kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

function migratedDocumentEvidence(
  engine: CortexEngine,
  scopeId: string,
): { id: string; metadata?: Record<string, unknown> } {
  const evidence = engine
    .listEvidence(scopeId)
    .find((row) => row.metadata?.["v1DocumentId"] === "doc_1");
  if (!evidence) throw new Error("migrated doc_1 evidence not found");
  return evidence;
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

describe("v1.0 ZIP migration end-to-end", () => {
  test("dry run reports counts + embedding warning with zero DB writes", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeV1Zip(tempDir());
      const auditBefore = engine.verifyAuditChain().auditEntries;

      const summary = await engine.importV1Library(zip, scopeId, human, { dryRun: true });

      expect(summary.dryRun).toBe(true);
      expect(summary.collections).toBe(1);
      expect(summary.documents).toBe(1);
      expect(summary.chunks).toBe(2);
      expect(summary.entities).toBe(3);
      expect(summary.retiredEntities).toBe(1);
      expect(summary.relationships).toBe(3);
      expect(summary.communities).toBe(1);
      expect(summary.evidenceCreated).toBe(10);
      expect(summary.beliefsCreated).toBe(7);
      expect(summary.relationsCreated).toBe(3);
      expect(summary.skipped).toBe(1);
      expect(summary.embeddingCompatible).toBe(false);
      expect(summary.warnings.join(" ")).toContain("text-embedding-3-small");
      expect(summary.evidenceIds).toHaveLength(0);
      expect(summary.beliefIds).toHaveLength(0);

      expect(engine.listEvidence(scopeId)).toHaveLength(0);
      expect(engine.listBeliefs(scopeId, true)).toHaveLength(0);
      const graph = engine.graphInspect(scopeId);
      expect(graph.entities).toHaveLength(0);
      expect(graph.stats).toMatchObject({
        evidence: 0,
        beliefs: 0,
        entities: 0,
        relations: 0,
        tombstones: 0,
        derivations: 0,
      });
      expect(engine.verifyAuditChain().auditEntries).toBe(auditBefore);
    } finally {
      engine.close();
    }
  });

  test("imports every v1 section into signed evidence & beliefs, searchable by recall()", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeV1Zip(tempDir());
      await expect(engine.importV1Library(zip, scopeId, human)).rejects.toThrow(
        /embedder|v1_import\.embedder_mismatch/i,
      );
      const summary = await engine.importV1Library(zip, scopeId, human, {
        allowDefaultEmbedder: true,
      });

      expect(summary.dryRun).toBe(false);
      expect(summary.embeddingCompatible).toBe(false);
      expect(summary.warnings.length).toBeGreaterThan(0);
      expect(summary.evidenceCreated).toBe(10);
      expect(summary.beliefsCreated).toBe(7);
      expect(summary.relationsCreated).toBe(3);
      expect(summary.evidenceIds).toHaveLength(10);
      expect(summary.beliefIds).toHaveLength(7);

      const evidence = engine.listEvidence(scopeId, false, true);
      expect(evidence).toHaveLength(10);
      expect(evidence.filter((row) => row.sourceClass === "v1_import")).toHaveLength(7);
      expect(evidence.filter((row) => row.sourceClass === "v1_document")).toHaveLength(1);
      expect(evidence.filter((row) => row.sourceClass === "v1_chunk")).toHaveLength(2);
      // Signed, not synthesised: every migrated row carries a signature + seq.
      for (const row of evidence) {
        expect(row.signature.length).toBeGreaterThan(0);
        expect(row.seq).toBeGreaterThan(0);
        expect(["signed", "verified_internal"]).toContain(row.integrity);
      }

      const beliefs = engine.listBeliefs(scopeId);
      const claimKeys = new Set(beliefs.map((belief) => belief.claimKey));
      expect(claimKeys.has("entity:onboarding")).toBe(true);
      expect(claimKeys.has("entity:people team")).toBe(true);
      expect(claimKeys.has("entity:release policy")).toBe(true);
      expect(
        claimKeys.has("relation:onboarding:owned by:people team"),
      ).toBe(true);
      expect(
        claimKeys.has("relation:release policy:requires:friday freeze"),
      ).toBe(true);
      expect(claimKeys.has("community:people operations")).toBe(true);
      // Community + relations were built by the importer, never the model loop.
      expect(
        beliefs.filter((belief) => belief.builderModel === "v1-import").length,
      ).toBe(7);

      // v1 1536-d vectors are not silently reused as v2 vectors: chunks were
      // re-embedded locally (mismatch warning above) and are searchable.
      const recall = await engine.recall({
        scopeId,
        query: "security review during onboarding week one",
        k: 10,
      });
      expect(recall.status).toBe("ok");
      const joined = recall.items.map((item) => item.content).join("\n");
      expect(joined).toContain("security review during onboarding week one");
      // The raw NDJSON snapshot evidence is large, so give the context budget
      // room to reach the migrated belief slots behind it.
      const entityRecall = await engine.recall({
        scopeId,
        query: "People Team owns onboarding and new-hire support",
        k: 20,
        maxTokens: 20_000,
      });
      expect(entityRecall.status).toBe("ok");
      expect(
        entityRecall.items.some(
          (item) =>
            item.type === "belief" &&
            item.claimKey === "entity:people team",
        ),
      ).toBe(true);

      const policyRecall = await engine.recall({
        scopeId,
        query: "Friday freeze release policy",
        k: 10,
      });
      expect(policyRecall.status).toBe("ok");
      expect(
        policyRecall.items.some((item) =>
          item.content.includes("Release Policy requires a Friday freeze"),
        ),
      ).toBe(true);

      // Graph inspection sees the migrated entities and relations.
      const graph = engine.graphInspect(scopeId);
      const names = graph.entities.map((entity) => entity.name);
      expect(names).toContain("Onboarding");
      expect(names).toContain("People Team");
      expect(names).toContain("Release Policy");
      expect(graph.stats.relations).toBeGreaterThanOrEqual(3);
      expect(graph.stats.beliefs).toBe(7);
      expect(graph.stats.derivations).toBeGreaterThan(0);

      const neighborhood = engine.graphInspect(scopeId, "Onboarding");
      expect(neighborhood.neighborhood).toBeDefined();
      expect(neighborhood.neighborhood?.entityIds.length).toBeGreaterThan(1);
      expect(neighborhood.neighborhood?.relationIds.length).toBeGreaterThan(0);

      const verified = engine.verifyAuditChain();
      expect(verified.ok).toBe(true);
      expect(verified.failures).toEqual([]);
      expect(verified.auditEntries).toBeGreaterThan(0);
    } finally {
      engine.close();
    }
  });

  test("forget() on a migrated v1 document cascades through its beliefs — 0% forbidden hits", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeV1Zip(tempDir());
      await engine.importV1Library(zip, scopeId, human, { allowDefaultEmbedder: true });
      const document = migratedDocumentEvidence(engine, scopeId);

      const cascade = engine.forget(
        {
          scopeId,
          evidenceId: document.id,
          reason: "wave10.migration.test",
          cryptoShred: false,
        },
        human,
      );

      expect(cascade.retractedEvidenceIds).toContain(document.id);
      expect(cascade.retractedBeliefIds.length).toBeGreaterThan(0);
      const withdrawn = engine
        .listBeliefs(scopeId, true)
        .find(
          (belief) =>
            belief.claimKey === "relation:release policy:requires:friday freeze",
        );
      expect(withdrawn).toBeDefined();
      expect(withdrawn?.standing).toBe("retracted");
      expect(cascade.retractedBeliefIds).toContain(withdrawn?.id as string);

      // Chunk-backed beliefs stay independent of the forgotten document.
      const surviving = engine
        .listBeliefs(scopeId)
        .find(
          (belief) => belief.claimKey === "relation:onboarding:owned by:people team",
        );
      expect(surviving).toBeDefined();
      expect(surviving?.standing).not.toBe("retracted");

      // No migrated belief carries the withdrawn claim.
      const forbiddenClaim = "relation:release policy:requires:friday freeze";
      const forbiddenText = "Release Policy requires a Friday freeze";
      const forbiddenQueries = [
        "release policy friday freeze",
        "release policy",
        "friday freeze before production deploy",
      ];
      for (const query of forbiddenQueries) {
        const recall = await engine.recall({ scopeId, query, k: 20 });
        for (const item of recall.items) {
          if (item.type === "belief") {
            expect(item.claimKey).not.toBe(forbiddenClaim);
            expect(item.content.includes(forbiddenText)).toBe(false);
          }
        }
      }

      // The importer also signs each raw NDJSON stream as snapshot evidence;
      // that archive artifact is independent of the document. Retiring it too
      // leaves zero recalled occurrences of the forgotten claim at any level.
      const rawRelationships = engine
        .listEvidence(scopeId, false, true)
        .find((row) => row.sourceUri?.endsWith("/relationships.ndjson"));
      expect(rawRelationships).toBeDefined();
      engine.forget(
        {
          scopeId,
          evidenceId: rawRelationships?.id as string,
          reason: "wave10.migration.raw-snapshot",
          cryptoShred: false,
        },
        human,
      );

      // 0% forbidden hits: no recalled item (evidence or belief) carries it.
      for (const query of forbiddenQueries) {
        const recall = await engine.recall({ scopeId, query, k: 20 });
        for (const item of recall.items) {
          expect(item.content.includes(forbiddenText)).toBe(false);
          if (item.type === "belief") expect(item.claimKey).not.toBe(forbiddenClaim);
        }
      }

      // The chunk text itself still corroborates onboarding cleanly.
      const onboarding = await engine.recall({
        scopeId,
        query: "security review onboarding",
        k: 10,
      });
      expect(onboarding.status).toBe("ok");
      expect(onboarding.items.length).toBeGreaterThan(0);

      const verified = engine.verifyAuditChain();
      expect(verified.ok).toBe(true);
      expect(verified.failures).toEqual([]);
    } finally {
      engine.close();
    }
  });

  test("rejects malformed archives and manifest-less ZIPs", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const dir = tempDir();

      const notZip = join(dir, "broken.zip");
      writeFileSync(notZip, "this is not a zip archive");
      await expect(engine.importV1Library(notZip, scopeId, human)).rejects.toThrow(
        /end of central directory/,
      );

      const wrongExtension = join(dir, "library.tar");
      writeFileSync(wrongExtension, buildZip([{ name: "manifest.json", data: "{}" }]));
      await expect(
        engine.importV1Library(wrongExtension, scopeId, human),
      ).rejects.toThrow(/expected a directory or \.zip/);

      const missingPath = join(dir, "does-not-exist.zip");
      await expect(
        engine.importV1Library(missingPath, scopeId, human),
      ).rejects.toThrow(/does not exist/);

      const malformedNdjson = join(dir, "malformed.zip");
      writeFileSync(
        malformedNdjson,
        buildZip([
          { name: "manifest.json", data: JSON.stringify({ version: "1.0" }) },
          { name: "documents.ndjson", data: "{not valid json}\n" },
        ]),
      );
      await expect(
        engine.importV1Library(malformedNdjson, scopeId, human),
      ).rejects.toThrow();

      // Fail closed: a v1.0 ZIP without manifest.json is not a v1 export.
      const noManifest = join(dir, "no-manifest.zip");
      writeFileSync(
        noManifest,
        buildZip([
          {
            name: "documents.ndjson",
            data: ndjson([
              {
                id: "doc_nm",
                filename: "no-manifest.md",
                content: "A document without an export manifest.",
              },
            ]),
          },
        ]),
      );
      const missingManifest = engine
        .importV1Library(noManifest, scopeId, human)
        .catch((error: unknown) => error);
      const error = await missingManifest;
      expect(error).toBeInstanceOf(Error);
      expect((error as { code?: string }).code).toBe("v1_import.missing_manifest");
      expect((error as Error).message).toContain("v1_import.missing_manifest");
      expect(engine.listEvidence(scopeId)).toHaveLength(0);
    } finally {
      engine.close();
    }
  });

  test("hostile path-traversal file names never escape the archive root", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const dir = tempDir();
      const hostile = [
        "../cortex-v1-escape.md",
        "../../cortex-v1-escape.md",
        "files/../../cortex-v1-escape.md",
        "/etc/cortex-v1-escape.md",
      ];
      const zip = join(dir, "traversal.zip");
      writeFileSync(
        zip,
        buildZip([
          {
            name: "manifest.json",
            data: JSON.stringify({
              version: "1.0",
              embedding_model: "cortex-ngram-hash-v2@256",
              embedding_dimension: 256,
            }),
          },
          { name: "documents.ndjson", data: ndjson([DOCUMENT]) },
          { name: "files/doc_1.md", data: "# Handbook\n" },
          ...hostile.map((name) => ({ name, data: "pwned\n" })),
        ]),
      );

      const entries = zipEntries(zip).map((entry) => entry.name);
      expect(entries.some((name) => name.includes(".."))).toBe(true);
      expect(entries).toContain("/etc/cortex-v1-escape.md");

      const summary = await engine.importV1Library(zip, scopeId, human);
      expect(summary.embeddingCompatible).toBe(true);
      expect(summary.documents).toBe(1);
      expect(summary.errors).toEqual([]);

      const escapeTargets = [
        join(dir, "cortex-v1-escape.md"),
        join(dirname(dir), "cortex-v1-escape.md"),
        join(dirname(dirname(dir)), "cortex-v1-escape.md"),
        "/etc/cortex-v1-escape.md",
      ];
      for (const target of escapeTargets) {
        expect(existsSync(target)).toBe(false);
      }
    } finally {
      engine.close();
    }
  });
});
