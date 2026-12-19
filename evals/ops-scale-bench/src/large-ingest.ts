/**
 * P-scale qualification harness (`cortex/large-ingest-bench@1`).
 *
 * A streamed, file-backed, real-HTTP benchmark for the large-ingest acceptance
 * thresholds frozen in `.cortex/runs/large-ingest-2026-12-19/jpu-contract.json`
 * (`P.scaleBenchmark`), built on the existing ops-scale-bench lab:
 *
 *   bun run evals/ops-scale-bench/src/large-ingest.ts \
 *     --phase baseline|candidate --preset ci|medium|full [--out <json>]
 *
 * Presets:
 *   - `ci`     — fast smoke fixture (5,000 evidence / 50 docs / 30k relations)
 *   - `medium` — intermediate fixture (50k evidence / 150 docs / 300k relations)
 *   - `full`   — exact handoff scale (181,451 evidence [178,392 active +
 *                3,059 retracted], 502 docs, 176,513 enriched + 1,879 skipped,
 *                352,342 2048-dim vectors, 8,215 vision images, 197,984
 *                entities, 173,950 beliefs, 1,287,000 relations) plus a small
 *                control scope.
 *
 * Everything is deterministic, offline and file-backed. Rows are seeded in
 * streamed 2,000-row transactions from one reusable blob buffer (no in-memory
 * corpus arrays). The harness:
 *
 *   - preflights free disk space and aborts if peak RSS reaches the preset cap;
 *   - measures process-cold requests from fresh child processes (rotating
 *     endpoint order across restarts);
 *   - starts `createCortexHttpServer` over the file-backed SQLite DB on an
 *     ephemeral port in a temp work dir under
 *     `.cortex/runs/large-ingest-2026-12-19/bench-tmp/` (never `/tmp`);
 *   - runs 5 warm-ups then 50 samples per warm endpoint (full preset; smaller
 *     bounded counts for the CI smoke preset);
 *   - probes `/health` and `/v1/scopes` from a separate child process while
 *     cold, warm and changing-scope document/status bursts are in flight;
 *   - measures matched write-batch throughput and verifies post-write
 *     freshness;
 *   - reports peak RSS and DB/WAL bytes;
 *   - tears the daemon down in `finally` and removes the temp work dir unless
 *     `--keep-db` is passed.
 *
 * `--phase baseline` records the JSON without failing the exit code;
 * `--phase candidate` exits non-zero when any frozen threshold or operational
 * check fails.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CortexEngine,
  ensureVisionSchema,
  generateKeypair,
  type DatabaseHandle,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../../../packages/cli/src/server.ts";
import { ensureDaemonJobsSchema } from "../../../packages/cli/src/daemon-jobs.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_WORKDIR = join(REPO_ROOT, ".cortex/runs/large-ingest-2026-12-19/bench-tmp");
const BENCH_API_KEY = "cortex_large_ingest_bench_key";
const PRINCIPAL_ID = "human:large-ingest-bench";
const BASELINE_EPOCH = 1_750_000_000_000;
const BATCH_SIZE = 2_000;
const SCHEMA_ID = "cortex/large-ingest-bench@1";

export type LargeIngestPresetName = "ci" | "medium" | "full";
export type LargeIngestPhase = "baseline" | "candidate";

interface LargeIngestPreset {
  name: LargeIngestPresetName;
  scopeId: string;
  controlScopeId: string;
  evidenceTotal: number;
  evidenceActive: number;
  evidenceRetracted: number;
  documents: number;
  enriched: number;
  skipped: number;
  entities: number;
  beliefs: number;
  relations: number;
  typedRelations: number;
  visionImages: number;
  vectors: number;
  vectorDim: number;
  minFreeDiskBytes: number;
  maxRssGiB: number;
  coldRestarts: number;
  warmUps: number;
  warmSamples: number;
  concurrentProbes: number;
  writeBatches: number;
  writeBatchChunks: number;
}

function preset(
  input: Omit<LargeIngestPreset, "evidenceTotal" | "vectors">,
): LargeIngestPreset {
  return {
    ...input,
    evidenceTotal: input.evidenceActive + input.evidenceRetracted,
    vectors: input.evidenceActive + input.beliefs,
  };
}

const PRESETS: Readonly<Record<LargeIngestPresetName, LargeIngestPreset>> = {
  ci: preset({
    name: "ci",
    scopeId: "scope:large-ingest-ci",
    controlScopeId: "scope:large-ingest-ci-control",
    evidenceActive: 4_900,
    evidenceRetracted: 100,
    documents: 50,
    enriched: 4_750,
    skipped: 150,
    entities: 6_000,
    beliefs: 5_000,
    relations: 30_000,
    typedRelations: 2_000,
    visionImages: 250,
    vectorDim: 64,
    minFreeDiskBytes: 512 * 1024 * 1024,
    maxRssGiB: 4,
    coldRestarts: 1,
    warmUps: 2,
    warmSamples: 8,
    concurrentProbes: 20,
    writeBatches: 2,
    writeBatchChunks: 20,
  }),
  medium: preset({
    name: "medium",
    scopeId: "scope:large-ingest-medium",
    controlScopeId: "scope:large-ingest-medium-control",
    evidenceActive: 49_150,
    evidenceRetracted: 850,
    documents: 150,
    enriched: 48_200,
    skipped: 950,
    entities: 55_000,
    beliefs: 48_000,
    relations: 300_000,
    typedRelations: 20_000,
    visionImages: 2_000,
    vectorDim: 256,
    minFreeDiskBytes: 4 * 1024 * 1024 * 1024,
    maxRssGiB: 4,
    coldRestarts: 3,
    warmUps: 5,
    warmSamples: 30,
    concurrentProbes: 150,
    writeBatches: 5,
    writeBatchChunks: 25,
  }),
  full: preset({
    name: "full",
    scopeId: "scope:large-ingest-full",
    controlScopeId: "scope:large-ingest-full-control",
    evidenceActive: 178_392,
    evidenceRetracted: 3_059,
    documents: 502,
    enriched: 176_513,
    skipped: 1_879,
    entities: 197_984,
    beliefs: 173_950,
    relations: 1_287_000,
    typedRelations: 79_810,
    visionImages: 8_215,
    vectorDim: 2_048,
    minFreeDiskBytes: 15 * 1024 * 1024 * 1024,
    maxRssGiB: 4,
    coldRestarts: 5,
    warmUps: 5,
    warmSamples: 50,
    concurrentProbes: 200,
    writeBatches: 5,
    writeBatchChunks: 50,
  }),
};

const THRESHOLDS = {
  warmDocumentsP95Ms: 100,
  warmEnrichStatusP95Ms: 100,
  concurrentHealthP95Ms: 100,
  concurrentHealthMaxMs: 250,
  concurrentScopesP95Ms: 100,
  concurrentScopesMaxMs: 250,
  warmGraphCoreBootP95Ms: 500,
  firstInteractiveGraphP95Ms: 1500,
} as const;

interface CliOptions {
  phase: LargeIngestPhase;
  preset: LargeIngestPresetName;
  outPath?: string;
  workdir: string;
  vectorDim?: number;
  keepDb: boolean;
  seed: number;
  coldRestarts?: number;
  warmUps?: number;
  warmSamples?: number;
  concurrentProbes?: number;
  writeBatches?: number;
}

function round(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function summarizeTimes(times: readonly number[], errors = 0): {
  samples: number;
  errors: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
} {
  const sorted = [...times].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    samples: sorted.length,
    errors,
    minMs: round(sorted[0] ?? 0),
    meanMs: round(sorted.length > 0 ? sum / sorted.length : 0),
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
  };
}

interface EndpointSample {
  ms: number;
  bytes: number;
  status: number;
  error?: string;
}

interface EndpointSummary {
  samples: number;
  errors: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  payloadBytesAvg: number;
  payloadBytesMax: number;
  payloadBytesLast: number;
}

function summarizeSamples(samples: readonly EndpointSample[]): EndpointSummary {
  const times = summarizeTimes(
    samples.map((sample) => sample.ms),
    samples.filter((sample) => sample.error !== undefined).length,
  );
  const withBytes = samples.filter((sample) => sample.error === undefined);
  const bytesValues = withBytes.map((sample) => sample.bytes);
  const bytesSum = bytesValues.reduce((acc, value) => acc + value, 0);
  return {
    ...times,
    payloadBytesAvg: round(bytesValues.length > 0 ? bytesSum / bytesValues.length : 0, 1),
    payloadBytesMax: Math.max(0, ...bytesValues),
    payloadBytesLast: bytesValues.length > 0 ? (bytesValues[bytesValues.length - 1] ?? 0) : 0,
  };
}

function currentRssBytes(): number {
  try {
    return process.memoryUsage().rss;
  } catch {
    return 0;
  }
}

function vmHwmBytes(): number {
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    const match = /^VmHWM:\s+(\d+)\s+kB$/mu.exec(status);
    if (match?.[1]) return Number(match[1]) * 1024;
  } catch {
    /* non-Linux hosts fall back to current RSS */
  }
  return 0;
}

function fileSizeBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function freeDiskBytes(path: string): number {
  try {
    const result = spawnSync("df", ["-Pk", path], { encoding: "utf8" });
    if (result.status !== 0) return 0;
    const lines = result.stdout.trim().split("\n");
    const last = lines[lines.length - 1];
    if (!last) return 0;
    const fields = last.trim().split(/\s+/u);
    const availableKb = Number(fields[3]);
    return Number.isFinite(availableKb) ? availableKb * 1024 : 0;
  } catch {
    return 0;
  }
}

function loadSigner(engine: CortexEngine, principalId = PRINCIPAL_ID): PrincipalKeypair {
  const existing = engine.getPrincipal(principalId);
  if (!existing) {
    const fresh = generateKeypair(principalId, "human");
    engine.registerPrincipal(fresh);
    return fresh;
  }
  return {
    principalId: existing.principalId,
    kind: existing.kind,
    publicKeyPem: existing.publicKeyPem,
    privateKeyPem: existing.privateKeyPem,
    keyId: existing.keyId,
    ...(existing.machineId ? { machineId: existing.machineId } : {}),
    ...(existing.ownerPrincipalId ? { ownerPrincipalId: existing.ownerPrincipalId } : {}),
  } as PrincipalKeypair;
}

const ENDPOINT_KEYS = [
  "documents_limit_1",
  "documents_limit_30",
  "documents_limit_50",
  "enrich_status",
  "graph_core",
] as const;
type EndpointKey = (typeof ENDPOINT_KEYS)[number];

function endpointPaths(scopeId: string): Record<EndpointKey, string> {
  const scope = encodeURIComponent(scopeId);
  return {
    documents_limit_1: `/v1/documents?scope=${scope}&limit=1`,
    documents_limit_30: `/v1/documents?scope=${scope}&limit=30`,
    documents_limit_50: `/v1/documents?scope=${scope}&limit=50`,
    enrich_status: `/v1/enrich/status?scope=${scope}`,
    graph_core: `/v1/graph/core?scope=${scope}&limit=100&connectedOnly=true`,
  };
}

async function timedGet(
  baseUrl: string,
  path: string,
  apiKey: string,
  timeoutMs = 180_000,
): Promise<EndpointSample> {
  const startedAt = performance.now();
  try {
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { "x-api-key": apiKey },
      ...(signal ? { signal } : {}),
    });
    const buffer = await response.arrayBuffer();
    const ms = performance.now() - startedAt;
    const bytes = buffer.byteLength;
    if (!response.ok) {
      return { ms, bytes, status: response.status, error: `HTTP ${response.status}` };
    }
    return { ms, bytes, status: response.status };
  } catch (error) {
    const ms = performance.now() - startedAt;
    return {
      ms,
      bytes: 0,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function runChildJson<T>(args: readonly string[], timeoutMs: number): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      reject(new Error(`child timed out after ${timeoutMs}ms (${args[0] ?? "worker"})`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new Error(
            `child exit ${String(code)} (${args[0] ?? "worker"}): ${stderr.slice(-1200)} ${stdout.slice(-400)}`,
          ),
        );
        return;
      }
      const line = stdout
        .trim()
        .split("\n")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
        .pop();
      if (!line) {
        reject(new Error(`child produced no JSON (${args[0] ?? "worker"}): ${stderr.slice(-800)}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(line) as T);
      } catch (error) {
        reject(
          new Error(
            `child emitted invalid JSON (${args[0] ?? "worker"}): ${line.slice(0, 400)} / ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Streaming fixture seeding (direct SQL in bounded transactions)
// ---------------------------------------------------------------------------

interface CorpusSeedSpec {
  scopeId: string;
  prefix: string;
  evidenceActive: number;
  evidenceRetracted: number;
  documents: number;
  enriched: number;
  skipped: number;
  entities: number;
  beliefs: number;
  relations: number;
  typedRelations: number;
  visionImages: number;
  vectorDim: number;
}

interface RssGuard {
  peakBytes: number;
  maxBytes: number;
  sample(label: string): void;
}

function makeRssGuard(maxRssGiB: number): RssGuard {
  const guard: RssGuard = {
    peakBytes: currentRssBytes(),
    maxBytes: maxRssGiB * 1024 * 1024 * 1024,
    sample(label: string): void {
      const current = Math.max(currentRssBytes(), vmHwmBytes());
      if (current > guard.peakBytes) guard.peakBytes = current;
      if (guard.peakBytes >= guard.maxBytes) {
        throw new Error(
          `large-ingest bench: peak RSS ${round(guard.peakBytes / (1024 * 1024), 1)} MiB reached the ${maxRssGiB} GiB cap during ${label}`,
        );
      }
    },
  };
  return guard;
}

function dropEpochTriggers(db: DatabaseHandle): string[] {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL")
    .all<{ name: string; sql: string }>();
  const keep: string[] = [];
  for (const row of rows) {
    if (!/\bscope_change_epochs\b/iu.test(row.sql)) continue;
    const safeName = row.name.replace(/"/gu, '""');
    db.exec(`DROP TRIGGER IF EXISTS "${safeName}"`);
    keep.push(row.sql);
  }
  return keep;
}

function restoreTriggers(db: DatabaseHandle, sqls: readonly string[]): void {
  for (const sql of sqls) db.exec(sql);
}

function runBatches(
  db: DatabaseHandle,
  label: string,
  total: number,
  rss: RssGuard,
  fn: (start: number, end: number) => void,
): void {
  for (let start = 0; start < total; start += BATCH_SIZE) {
    const end = Math.min(total, start + BATCH_SIZE);
    db.transaction(() => {
      for (let index = start; index < end; index += 1) fn(index, end);
    });
    rss.sample(label);
  }
}

function padNumber(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function seedCorpus(db: DatabaseHandle, spec: CorpusSeedSpec, signer: PrincipalKeypair, rss: RssGuard): void {
  const dim = spec.vectorDim;
  const binary = new Uint8Array(Math.ceil(dim / 8));
  const int8 = new Uint8Array(dim);
  const float = new Uint8Array(dim * 4);
  for (let index = 0; index < binary.length; index += 1) {
    binary[index] = (index * 31 + 7) & 0xff;
  }
  for (let index = 0; index < int8.length; index += 1) {
    int8[index] = (index * 17 + 3) & 0xff;
  }
  for (let index = 0; index < float.length; index += 1) {
    float[index] = (index * 29 + 11) & 0xff;
  }

  const insertEvidence = db.prepare(
    `INSERT INTO evidence
     (id, scope_id, content_hash, content, source_uri, source_class, recorded_by, asserted_by,
      retrieved_at, valid_at, recorded_at, expired_at, status, integrity, embedder_id, dim,
      crypto_shred, key_id, signature, seq, metadata_json, media_json)
     VALUES (?, ?, ?, NULL, ?, 'upload', ?, ?, ?, NULL, ?, NULL, ?, 'verified_internal', ?, ?,
             1, NULL, 'sig', ?, ?, NULL)`,
  );
  const insertEnrichment = db.prepare(
    `INSERT INTO enrichment_state
     (evidence_id, scope_id, content_hash, model_id, status, entities_extracted, relations_extracted,
      beliefs_extracted, enriched_at)
     VALUES (?, ?, ?, ?, ?, 1, 1, 1, ?)`,
  );
  const insertVector = db.prepare(
    `INSERT OR REPLACE INTO vectors
     (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertEntity = db.prepare(
    `INSERT INTO entities (id, scope_id, name, normalized_name, kind, created_at, created_by)
     VALUES (?, ?, ?, ?, 'manual', ?, ?)`,
  );
  const insertBelief = db.prepare(
    `INSERT INTO beliefs
     (id, scope_id, kind, claim_key, content, content_hash, normalized_content, normalized_claim,
      integrity, standing, author_principal_id, owner_principal_id, recorded_at, payload_hash,
      signature, seq)
     VALUES (?, ?, 'fact', ?, ?, ?, ?, ?, 'verified_internal', 'active', ?, ?, ?, ?, 'sig', ?)`,
  );
  const insertRelation = db.prepare(
    `INSERT INTO relations
     (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
  );
  const insertVision = db.prepare(
    `INSERT INTO vision_images
     (id, scope_id, parent_evidence_id, parent_source_uri, image_sha256, mime_type, width, height,
      page_number, media_name, byte_length, status, derived_evidence_id, error, media_key_id,
      created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'image/png', 640, 480, ?, ?, 2048, ?, NULL, NULL, NULL, ?, ?)`,
  );

  const evidenceId = (index: number): string => `${spec.prefix}_ev_${index}`;
  const beliefId = (index: number): string => `${spec.prefix}_bl_${index}`;
  const entityId = (index: number): string => `${spec.prefix}_ent_${index}`;
  const docUri = (docIndex: number): string =>
    `ingest://large-ingest/${spec.prefix}/doc-${padNumber(docIndex + 1, 4)}.pdf`;
  const docForActive = (index: number): number =>
    Math.floor((index * spec.documents) / spec.evidenceActive);
  const firstActiveForDoc = (docIndex: number): number => {
    const start = Math.ceil((docIndex * spec.evidenceActive) / spec.documents);
    return Math.min(spec.evidenceActive - 1, Math.max(0, start));
  };
  const docMetadata: string[] = [];
  for (let doc = 0; doc < spec.documents; doc += 1) {
    docMetadata.push(
      JSON.stringify({
        title: `Large ingest ${spec.prefix} document ${doc + 1}`,
        format: "pdf",
        byteLength: 1_048_576 + doc,
        contentBytes: 512,
        documentKey: docUri(doc),
        sourceClass: "bulk_upload",
        padding: "m".repeat(512),
      }),
    );
  }
  const modelId = "mock/large-ingest-model";
  const embedderId = `bge-m3@${dim}`;

  runBatches(db, `${spec.prefix}:evidence`, spec.evidenceActive, rss, (index) => {
    const docIndex = docForActive(index);
    const id = evidenceId(index);
    const contentHash = `ch_${spec.prefix}_${index}`;
    const recordedAt = BASELINE_EPOCH + docIndex * 100_000 + (index % 1_000);
    const status = index < spec.enriched ? "enriched" : "skipped_low_signal";
    const skip = status === "skipped_low_signal";
    insertEvidence.run(
      id,
      spec.scopeId,
      contentHash,
      docUri(docIndex),
      signer.principalId,
      signer.principalId,
      recordedAt,
      recordedAt,
      "active",
      embedderId,
      dim,
      index + 1,
      docMetadata[docIndex] ?? null,
    );
    insertEnrichment.run(
      id,
      spec.scopeId,
      contentHash,
      skip ? "system:low-signal" : modelId,
      status,
      BASELINE_EPOCH + index,
    );
    insertVector.run(id, "evidence", spec.scopeId, embedderId, dim, binary, int8, float);
  });

  runBatches(db, `${spec.prefix}:retracted`, spec.evidenceRetracted, rss, (index) => {
    const docIndex = index % spec.documents;
    const id = `${spec.prefix}_rx_${index}`;
    const recordedAt = BASELINE_EPOCH + docIndex * 100_000 - 1_000;
    insertEvidence.run(
      id,
      spec.scopeId,
      `ch_rx_${spec.prefix}_${index}`,
      docUri(docIndex),
      signer.principalId,
      signer.principalId,
      recordedAt,
      recordedAt,
      "retracted",
      embedderId,
      dim,
      spec.evidenceActive + index + 1,
      docMetadata[docIndex] ?? null,
    );
  });

  runBatches(db, `${spec.prefix}:entities`, spec.entities, rss, (index) => {
    const name = `Large Entity ${spec.prefix} ${index}`;
    insertEntity.run(
      entityId(index),
      spec.scopeId,
      name,
      name.toLowerCase(),
      BASELINE_EPOCH,
      "system:large-ingest-bench",
    );
  });

  runBatches(db, `${spec.prefix}:beliefs`, spec.beliefs, rss, (index) => {
    const id = beliefId(index);
    const content = `Benchmark belief ${spec.prefix} ${index} states a deterministic corpus fact.`;
    const recordedAt = BASELINE_EPOCH + index * 10;
    insertBelief.run(
      id,
      spec.scopeId,
      `claim-${spec.prefix}-${index}`,
      content,
      `bh_${spec.prefix}_${index}`,
      content.toLowerCase(),
      `claim ${spec.prefix} ${index}`,
      signer.principalId,
      signer.principalId,
      recordedAt,
      `ph_${spec.prefix}_${index}`,
      index + 1,
    );
    insertVector.run(id, "belief", spec.scopeId, embedderId, dim, binary, int8, float);
  });

  runBatches(db, `${spec.prefix}:relations`, spec.relations, rss, (index) => {
    const fromIndex = index % spec.entities;
    const cycle = Math.floor(index / spec.entities);
    const toIndex = (fromIndex + 1 + cycle) % spec.entities;
    const typed = index < spec.typedRelations;
    const id = typed ? `rel_llm_${spec.prefix}_${index}` : `rel_co_${spec.prefix}_${index}`;
    insertRelation.run(
      id,
      spec.scopeId,
      entityId(fromIndex),
      entityId(toIndex),
      typed ? "rel_typed" : "co_occurs",
      1 + (index % 5) * 0.1,
      BASELINE_EPOCH + (index % 1_000_000),
    );
  });

  runBatches(db, `${spec.prefix}:vision`, spec.visionImages, rss, (index) => {
    const docIndex = index % spec.documents;
    const parentIndex = firstActiveForDoc(docIndex);
    const status =
      index < Math.floor(spec.visionImages * 0.97)
        ? "captioned"
        : index < Math.floor(spec.visionImages * 0.99)
          ? "skipped_low_signal"
          : index % 2 === 0
            ? "failed"
            : "pending";
    const timestamp = BASELINE_EPOCH + index * 100;
    insertVision.run(
      `${spec.prefix}_vi_${index}`,
      spec.scopeId,
      evidenceId(parentIndex),
      docUri(docIndex),
      `${spec.prefix}${padNumber(index, 56)}`,
      index % 20,
      `image-${index}.png`,
      status,
      timestamp,
      timestamp,
    );
  });
}

interface SeedResult {
  seedMs: number;
  peakRssBytes: number;
  dbBytes: number;
  walBytes: number;
  signer: PrincipalKeypair;
}

function controlSpecFor(presetConfig: LargeIngestPreset): CorpusSeedSpec {
  return {
    scopeId: presetConfig.controlScopeId,
    prefix: "ctrl",
    evidenceActive: 100,
    evidenceRetracted: 0,
    documents: 2,
    enriched: 80,
    skipped: 20,
    entities: 20,
    beliefs: 10,
    relations: 50,
    typedRelations: 50,
    visionImages: 5,
    vectorDim: presetConfig.vectorDim,
  };
}

function primarySpecFor(presetConfig: LargeIngestPreset): CorpusSeedSpec {
  return {
    scopeId: presetConfig.scopeId,
    prefix: "main",
    evidenceActive: presetConfig.evidenceActive,
    evidenceRetracted: presetConfig.evidenceRetracted,
    documents: presetConfig.documents,
    enriched: presetConfig.enriched,
    skipped: presetConfig.skipped,
    entities: presetConfig.entities,
    beliefs: presetConfig.beliefs,
    relations: presetConfig.relations,
    typedRelations: presetConfig.typedRelations,
    visionImages: presetConfig.visionImages,
    vectorDim: presetConfig.vectorDim,
  };
}

function seedDatabase(
  dbPath: string,
  presetConfig: LargeIngestPreset,
  rss: RssGuard,
): SeedResult {
  const startedAt = performance.now();
  const spec = primarySpecFor(presetConfig);
  if (spec.enriched + spec.skipped !== spec.evidenceActive) {
    throw new Error("large-ingest preset enriched + skipped must equal active evidence");
  }
  if (spec.evidenceActive + spec.beliefs !== presetConfig.vectors) {
    throw new Error("large-ingest preset vectors must equal active evidence + beliefs");
  }
  if (spec.typedRelations > spec.relations) {
    throw new Error("large-ingest preset typedRelations cannot exceed relations");
  }

  const engine = new CortexEngine({ dbPath });
  let signer: PrincipalKeypair;
  try {
    signer = loadSigner(engine);
    engine.createScope({ id: spec.scopeId, name: "Large ingest benchmark", kind: "team" }, signer);
    engine.createScope(
      { id: presetConfig.controlScopeId, name: "Large ingest control", kind: "team" },
      signer,
    );
    ensureDaemonJobsSchema(engine.db);
    ensureVisionSchema(engine.db);

    const epochTriggers = dropEpochTriggers(engine.db);
    engine.db.exec("PRAGMA synchronous = OFF");
    engine.db.exec("PRAGMA wal_autocheckpoint = 0");
    try {
      seedCorpus(engine.db, spec, signer, rss);
      seedCorpus(engine.db, controlSpecFor(presetConfig), signer, rss);
      rss.sample("seed:complete");
    } finally {
      try {
        engine.db.exec("DELETE FROM scope_change_epochs");
      } catch {
        /* legacy schema without the epoch table */
      }
      restoreTriggers(engine.db, epochTriggers);
      engine.db.exec("PRAGMA wal_autocheckpoint = 2000");
      engine.db.exec("PRAGMA synchronous = NORMAL");
    }

    const now = Date.now();
    engine.db
      .prepare(
        `INSERT OR REPLACE INTO daemon_jobs
           (id, kind, scope_id, status, last_status, phase, request_json, progress_json, result_json,
            error, owner, pid, created_at, started_at, heartbeat_at, finished_at)
         VALUES ('enrich_bench_completed', 'enrich', ?, 'completed', 'completed', 'enrich',
                 ?, NULL, NULL, NULL, 'large-ingest-bench', ?, ?, ?, ?, ?)`,
      )
      .run(
        spec.scopeId,
        JSON.stringify({ scope: spec.scopeId }),
        process.pid,
        now - 60_000,
        now - 60_000,
        now - 60_000,
        now - 60_000,
      );

    try {
      engine.db.exec("ANALYZE");
    } catch {
      /* ANALYZE is an optimization, never a correctness requirement */
    }
    try {
      engine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* checkpoint is best-effort */
    }
    rss.sample("seed:final");
    const dbBytes = fileSizeBytes(dbPath);
    const walBytes = fileSizeBytes(`${dbPath}-wal`);
    return {
      seedMs: round(performance.now() - startedAt),
      peakRssBytes: rss.peakBytes,
      dbBytes,
      walBytes,
      signer,
    };
  } finally {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
}

// ---------------------------------------------------------------------------
// Child workers: process-cold request probe and concurrent external probe
// ---------------------------------------------------------------------------

interface ColdChildResult {
  timings: Partial<Record<EndpointKey, EndpointSample>>;
}

async function runColdWorker(argv: readonly string[]): Promise<void> {
  const [dbPath, scopeId, coldIndexRaw] = argv;
  if (!dbPath || !scopeId) throw new Error("cold worker requires dbPath and scopeId");
  const coldIndex = Number(coldIndexRaw ?? 0) || 0;
  const dataDir = join(dirname(dbPath), "daemon-data");
  mkdirSync(dataDir, { recursive: true });
  const engine = new CortexEngine({ dbPath });
  let server: CortexHttpServer | undefined;
  try {
    const signer = loadSigner(engine);
    server = createCortexHttpServer(engine, signer, {
      apiKey: BENCH_API_KEY,
      defaultScopeId: scopeId,
      dataDir,
      host: "127.0.0.1",
      port: 0,
    });
    const info = await server.listen(0, "127.0.0.1");
    const paths = endpointPaths(scopeId);
    const count = ENDPOINT_KEYS.length;
    const offset = ((coldIndex % count) + count) % count;
    const order: EndpointKey[] = [];
    for (let index = 0; index < count; index += 1) {
      order.push(ENDPOINT_KEYS[(index + offset) % count] as EndpointKey);
    }
    const timings: Partial<Record<EndpointKey, EndpointSample>> = {};
    for (const key of order) {
      timings[key] = await timedGet(info.url, paths[key], BENCH_API_KEY);
    }
    const result: ColdChildResult = { timings };
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    try {
      server?.server.closeAllConnections?.();
      await server?.close();
    } catch {
      /* already closed */
    }
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
}

interface ProbeChildResult {
  health: { times: number[]; errors: number };
  scopes: { times: number[]; errors: number };
}

async function runProbeWorker(argv: readonly string[]): Promise<void> {
  const [baseUrl, apiKey, countRaw] = argv;
  if (!baseUrl || !apiKey) throw new Error("probe worker requires baseUrl and apiKey");
  const count = Math.max(1, Math.trunc(Number(countRaw ?? 100) || 100));
  const healthTimes: number[] = [];
  const scopesTimes: number[] = [];
  let healthErrors = 0;
  let scopesErrors = 0;
  for (let index = 0; index < count; index += 1) {
    const isHealth = index % 2 === 0;
    const sample = await timedGet(
      baseUrl,
      isHealth ? "/health" : "/v1/scopes",
      apiKey,
      60_000,
    );
    if (isHealth) {
      healthTimes.push(sample.ms);
      if (sample.error) healthErrors += 1;
    } else {
      scopesTimes.push(sample.ms);
      if (sample.error) scopesErrors += 1;
    }
  }
  const result: ProbeChildResult = {
    health: { times: healthTimes, errors: healthErrors },
    scopes: { times: scopesTimes, errors: scopesErrors },
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

interface BurstResult {
  iterations: number;
  requests: number;
  errors: number;
  writes: number;
}

async function runBurstDuringProbe(input: {
  baseUrl: string;
  scopeId: string;
  mode: "cold" | "warm" | "changing";
  stop: { done: boolean };
  engine?: CortexEngine;
  signer?: PrincipalKeypair;
  writeChunkCount: number;
}): Promise<BurstResult> {
  const paths = endpointPaths(input.scopeId);
  const result: BurstResult = { iterations: 0, requests: 0, errors: 0, writes: 0 };
  let writeSequence = 0;
  while (!input.stop.done) {
    const responses = await Promise.allSettled([
      timedGet(input.baseUrl, paths.documents_limit_1, BENCH_API_KEY),
      timedGet(input.baseUrl, paths.documents_limit_30, BENCH_API_KEY),
      timedGet(input.baseUrl, paths.enrich_status, BENCH_API_KEY),
    ]);
    result.iterations += 1;
    result.requests += responses.length;
    for (const response of responses) {
      if (response.status === "rejected") {
        result.errors += 1;
        continue;
      }
      if (response.value.error !== undefined) result.errors += 1;
    }
    if (
      input.mode === "changing" &&
      input.engine &&
      input.signer &&
      result.iterations % 5 === 0
    ) {
      const sequence = writeSequence;
      writeSequence += 1;
      const sourceUri = `upload://large-ingest/changing-${process.pid}-${sequence}.md`;
      const changeChunks = Math.max(1, Math.min(input.writeChunkCount, 5));
      const inputs = Array.from({ length: changeChunks }, (_, chunk) => ({
        scopeId: input.scopeId,
        content: `Changing scope burst ${sequence} chunk ${chunk} ${Date.now()} deterministic write.`,
        sourceUri,
        sourceClass: "upload",
        assertedBy: input.signer?.principalId ?? PRINCIPAL_ID,
        metadata: { title: `Changing burst ${sequence}`, format: "md" },
      }));
      try {
        const written = await input.engine.recordEvidenceBatch(inputs, input.signer);
        result.writes += written.records.length;
      } catch {
        result.errors += 1;
      }
    }
  }
  return result;
}

interface ConcurrentCondition {
  health: ReturnType<typeof summarizeTimes>;
  scopes: ReturnType<typeof summarizeTimes>;
  burst: BurstResult;
}

async function runConcurrentCondition(input: {
  label: "cold" | "warm" | "changing";
  baseUrl: string;
  scopeId: string;
  probeCount: number;
  writeChunkCount: number;
  engine?: CortexEngine;
  signer?: PrincipalKeypair;
}): Promise<ConcurrentCondition> {
  const stop = { done: false };
  const probePromise = runChildJson<ProbeChildResult>(
    ["--probe-worker", input.baseUrl, BENCH_API_KEY, String(input.probeCount)],
    180_000,
  );
  const burstPromise = runBurstDuringProbe({
    baseUrl: input.baseUrl,
    scopeId: input.scopeId,
    mode: input.label,
    stop,
    ...(input.engine ? { engine: input.engine } : {}),
    ...(input.signer ? { signer: input.signer } : {}),
    writeChunkCount: input.writeChunkCount,
  });
  let probeResult: ProbeChildResult | undefined;
  let probeError: unknown;
  try {
    probeResult = await probePromise;
  } catch (error) {
    probeError = error;
  } finally {
    stop.done = true;
  }
  const burst = await burstPromise.catch(
    (): BurstResult => ({ iterations: 0, requests: 0, errors: 1, writes: 0 }),
  );
  if (probeError) throw probeError;
  if (!probeResult) throw new Error(`probe worker returned no result for ${input.label}`);
  return {
    health: summarizeTimes(probeResult.health.times, probeResult.health.errors),
    scopes: summarizeTimes(probeResult.scopes.times, probeResult.scopes.errors),
    burst,
  };
}

function worstProbeMetric(
  conditions: Record<string, ConcurrentCondition>,
  endpoint: "health" | "scopes",
): { p95Ms: number; maxMs: number; errors: number; samples: number } {
  let p95Ms = 0;
  let maxMs = 0;
  let errors = 0;
  let samples = 0;
  for (const condition of Object.values(conditions)) {
    const metric = condition[endpoint];
    p95Ms = Math.max(p95Ms, metric.p95Ms);
    maxMs = Math.max(maxMs, metric.maxMs);
    errors += metric.errors;
    samples += metric.samples;
  }
  return { p95Ms: round(p95Ms), maxMs: round(maxMs), errors, samples };
}

interface JsonSample {
  ms: number;
  bytes: number;
  status: number;
  json: Record<string, unknown> | unknown[];
  error?: string;
}

async function fetchJsonSample(baseUrl: string, path: string, apiKey: string): Promise<JsonSample> {
  const startedAt = performance.now();
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { "x-api-key": apiKey },
    });
    const text = await response.text();
    const ms = performance.now() - startedAt;
    const bytes = text.length;
    if (!response.ok) {
      return { ms, bytes, status: response.status, json: {}, error: `HTTP ${response.status}` };
    }
    let json: Record<string, unknown> | unknown[] = {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object") {
        json = parsed as Record<string, unknown> | unknown[];
      }
    } catch {
      return { ms, bytes, status: response.status, json: {}, error: "invalid JSON" };
    }
    return { ms, bytes, status: response.status, json };
  } catch (error) {
    return {
      ms: performance.now() - startedAt,
      bytes: 0,
      status: 0,
      json: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function emptyEndpointSamples(): Record<EndpointKey, EndpointSample[]> {
  return {
    documents_limit_1: [],
    documents_limit_30: [],
    documents_limit_50: [],
    enrich_status: [],
    graph_core: [],
  };
}

function summarizeEndpointSamples(
  samples: Record<EndpointKey, EndpointSample[]>,
): Record<EndpointKey, EndpointSummary> {
  return {
    documents_limit_1: summarizeSamples(samples.documents_limit_1),
    documents_limit_30: summarizeSamples(samples.documents_limit_30),
    documents_limit_50: summarizeSamples(samples.documents_limit_50),
    enrich_status: summarizeSamples(samples.enrich_status),
    graph_core: summarizeSamples(samples.graph_core),
  };
}

function sumEndpointErrors(summaries: Record<EndpointKey, EndpointSummary>): number {
  return ENDPOINT_KEYS.reduce((acc, key) => acc + summaries[key].errors, 0);
}

function sumEndpointSamples(summaries: Record<EndpointKey, EndpointSummary>): number {
  return ENDPOINT_KEYS.reduce((acc, key) => acc + summaries[key].samples, 0);
}

interface WriteBatchResult {
  batch: number;
  chunks: number;
  writeMs: number;
  chunksPerSec: number;
  postWriteReadMs: number;
  postWriteHttpStatus: number;
  postWriteBytes: number;
  coverageDelta: number | null;
  fresh: boolean;
  errors: number;
}

interface ThresholdCheck {
  id: string;
  threshold: number;
  actual: number;
  ok: boolean;
  source: string;
}

interface LargeIngestReport {
  schema: string;
  phase: LargeIngestPhase;
  preset: LargeIngestPresetName;
  generatedAt: string;
  ok: boolean;
  failures: string[];
  environment: Record<string, unknown>;
  preflight: Record<string, unknown>;
  fixture: Record<string, unknown>;
  plan: Record<string, unknown>;
  cold: Record<string, unknown>;
  warm: Record<string, unknown>;
  concurrent: Record<string, unknown>;
  writes: Record<string, unknown>;
  resources: Record<string, unknown>;
  statusChecks: Record<string, unknown>;
  checks: ThresholdCheck[];
  thresholds: typeof THRESHOLDS;
  [key: string]: unknown;
}

async function runBench(options: CliOptions): Promise<LargeIngestReport> {
  const base = PRESETS[options.preset];
  const plan = {
    vectorDim: options.vectorDim ?? base.vectorDim,
    coldRestarts: options.coldRestarts ?? base.coldRestarts,
    warmUps: options.warmUps ?? base.warmUps,
    warmSamples: options.warmSamples ?? base.warmSamples,
    concurrentProbes: options.concurrentProbes ?? base.concurrentProbes,
    writeBatches: options.writeBatches ?? base.writeBatches,
    writeBatchChunks: base.writeBatchChunks,
  };
  const presetConfig: LargeIngestPreset = {
    ...base,
    vectorDim: plan.vectorDim,
    coldRestarts: plan.coldRestarts,
    warmUps: plan.warmUps,
    warmSamples: plan.warmSamples,
    concurrentProbes: plan.concurrentProbes,
    writeBatches: plan.writeBatches,
  };

  const workdir = resolve(options.workdir);
  mkdirSync(workdir, { recursive: true });
  const freeBefore = freeDiskBytes(workdir);
  if (freeBefore < presetConfig.minFreeDiskBytes) {
    throw new Error(
      `large-ingest bench: free disk ${round(freeBefore / (1024 ** 3), 2)} GiB < required ${round(presetConfig.minFreeDiskBytes / (1024 ** 3), 2)} GiB (${workdir})`,
    );
  }
  const runDir = mkdtempSync(join(workdir, "large-ingest-"));
  const dbPath = join(runDir, "cortex.db");

  try {
    const rss = makeRssGuard(presetConfig.maxRssGiB);
    const seedResult = seedDatabase(dbPath, presetConfig, rss);

    // 1. Process-cold requests from fresh child processes (rotating order).
    const coldSamples = emptyEndpointSamples();
    for (let restart = 0; restart < plan.coldRestarts; restart += 1) {
      const child = await runChildJson<ColdChildResult>(
        ["--cold-worker", dbPath, presetConfig.scopeId, String(restart)],
        900_000,
      );
      for (const key of ENDPOINT_KEYS) {
        const sample = child.timings[key];
        coldSamples[key].push(
          sample ?? { ms: 0, bytes: 0, status: 0, error: "cold child returned no timing" },
        );
      }
    }
    const coldEndpoints = summarizeEndpointSamples(coldSamples);

    // 2. Warm daemon over the same file-backed DB.
    const engine = new CortexEngine({ dbPath });
    let server: CortexHttpServer | undefined;
    const warmSamples = emptyEndpointSamples();
    let warmEndpoints = summarizeEndpointSamples(warmSamples);
    const concurrent: Record<string, ConcurrentCondition> = {};
    const writeResults: WriteBatchResult[] = [];
    let durableStatus = false;
    let durableHttpStatus = 0;
    let baseUrl = "";

    try {
      const signer = loadSigner(engine);
      const dataDir = join(runDir, "daemon-data");
      mkdirSync(dataDir, { recursive: true });
      server = createCortexHttpServer(engine, signer, {
        apiKey: BENCH_API_KEY,
        defaultScopeId: presetConfig.scopeId,
        dataDir,
        host: "127.0.0.1",
        port: 0,
      });
      const info = await server.listen(0, "127.0.0.1");
      baseUrl = info.url;
      const paths = endpointPaths(presetConfig.scopeId);

      const statusProbe = await fetchJsonSample(baseUrl, paths.enrich_status, BENCH_API_KEY);
      durableHttpStatus = statusProbe.status;
      durableStatus =
        statusProbe.status === 200 &&
        typeof statusProbe.json === "object" &&
        !Array.isArray(statusProbe.json) &&
        (statusProbe.json as Record<string, unknown>).durable === true;

      // Cold concurrent probe: first requests on this fresh daemon process.
      concurrent.cold = await runConcurrentCondition({
        label: "cold",
        baseUrl,
        scopeId: presetConfig.scopeId,
        probeCount: plan.concurrentProbes,
        writeChunkCount: plan.writeBatchChunks,
        engine,
        signer,
      });
      rss.sample("concurrent:cold");

      // 5 warm-ups then N samples per warm endpoint.
      for (let warmUp = 0; warmUp < plan.warmUps; warmUp += 1) {
        for (const key of ENDPOINT_KEYS) {
          await timedGet(baseUrl, paths[key], BENCH_API_KEY);
        }
      }
      for (const key of ENDPOINT_KEYS) {
        for (let sample = 0; sample < plan.warmSamples; sample += 1) {
          warmSamples[key].push(await timedGet(baseUrl, paths[key], BENCH_API_KEY));
        }
        rss.sample(`warm:${key}`);
      }
      warmEndpoints = summarizeEndpointSamples(warmSamples);

      concurrent.warm = await runConcurrentCondition({
        label: "warm",
        baseUrl,
        scopeId: presetConfig.scopeId,
        probeCount: plan.concurrentProbes,
        writeChunkCount: plan.writeBatchChunks,
        engine,
        signer,
      });
      rss.sample("concurrent:warm");

      concurrent.changing = await runConcurrentCondition({
        label: "changing",
        baseUrl,
        scopeId: presetConfig.scopeId,
        probeCount: plan.concurrentProbes,
        writeChunkCount: plan.writeBatchChunks,
        engine,
        signer,
      });
      rss.sample("concurrent:changing");

      // 3. Matched write batches + post-write freshness check.
      const beforeWrite = await fetchJsonSample(
        baseUrl,
        paths.documents_limit_1,
        BENCH_API_KEY,
      );
      let previousCoverage: number | null = null;
      if (
        beforeWrite.json &&
        typeof beforeWrite.json === "object" &&
        !Array.isArray(beforeWrite.json)
      ) {
        const coverage = (beforeWrite.json as Record<string, unknown>).coverage;
        if (coverage && typeof coverage === "object" && !Array.isArray(coverage)) {
          const total = (coverage as Record<string, unknown>).totalChunks;
          if (typeof total === "number" && Number.isFinite(total)) previousCoverage = total;
        }
      }

      for (let batch = 0; batch < plan.writeBatches; batch += 1) {
        const sourceUri = `upload://large-ingest/write-batch-${batch}-${Date.now()}-${process.pid}.md`;
        const stamp = Date.now();
        const inputs = Array.from({ length: plan.writeBatchChunks }, (_, chunk) => ({
          scopeId: presetConfig.scopeId,
          content: `Matched write batch ${batch} chunk ${chunk} at ${stamp} deterministic ingest passage ${process.pid}.`,
          sourceUri,
          sourceClass: "upload",
          assertedBy: signer.principalId,
          metadata: { title: `Matched write batch ${batch}`, format: "md" },
        }));
        const startedAt = performance.now();
        let writtenCount = 0;
        let writeError = false;
        try {
          const written = await engine.recordEvidenceBatch(inputs, signer);
          writtenCount = written.records.length;
        } catch {
          writeError = true;
        }
        const writeMs = performance.now() - startedAt;
        const post = await fetchJsonSample(
          baseUrl,
          `/v1/documents?scope=${encodeURIComponent(presetConfig.scopeId)}&limit=50`,
          BENCH_API_KEY,
        );
        const postJson =
          post.json && typeof post.json === "object" && !Array.isArray(post.json)
            ? (post.json as Record<string, unknown>)
            : {};
        const postDocs = Array.isArray(postJson.documents)
          ? (postJson.documents as Array<Record<string, unknown>>)
          : [];
        const found = postDocs.some(
          (doc) =>
            doc.sourceUri === sourceUri && Number(doc.chunkCount) === plan.writeBatchChunks,
        );
        let coverageTotal: number | null = null;
        const coverage = postJson.coverage;
        if (coverage && typeof coverage === "object" && !Array.isArray(coverage)) {
          const total = (coverage as Record<string, unknown>).totalChunks;
          if (typeof total === "number" && Number.isFinite(total)) coverageTotal = total;
        }
        const delta =
          coverageTotal !== null && previousCoverage !== null
            ? coverageTotal - previousCoverage
            : null;
        const fresh =
          !writeError &&
          post.status === 200 &&
          found &&
          delta === plan.writeBatchChunks &&
          writtenCount === plan.writeBatchChunks;
        if (coverageTotal !== null) previousCoverage = coverageTotal;
        writeResults.push({
          batch,
          chunks: writtenCount,
          writeMs: round(writeMs),
          chunksPerSec: round(writtenCount / Math.max(writeMs / 1000, 0.0001), 2),
          postWriteReadMs: round(post.ms),
          postWriteHttpStatus: post.status,
          postWriteBytes: post.bytes,
          coverageDelta: delta,
          fresh,
          errors: (writeError ? 1 : 0) + (post.error ? 1 : 0) + (fresh ? 0 : 1),
        });
        rss.sample(`write:${batch}`);
      }
    } finally {
      try {
        server?.server.closeAllConnections?.();
        await server?.close();
      } catch {
        /* already closed */
      }
      try {
        engine.close();
      } catch {
        /* already closed */
      }
    }

    rss.sample("run:final");
    const peakRssBytes = Math.max(rss.peakBytes, vmHwmBytes(), currentRssBytes());
    const finalDbBytes = fileSizeBytes(dbPath);
    const finalWalBytes = fileSizeBytes(`${dbPath}-wal`);
    const writeErrors = writeResults.reduce((acc, entry) => acc + entry.errors, 0);
    const freshnessOk =
      writeResults.length > 0 && writeResults.every((entry) => entry.fresh);
    const writeMsValues = writeResults.map((entry) => entry.writeMs).sort((a, b) => a - b);
    const chunksPerSecValues = writeResults
      .map((entry) => entry.chunksPerSec)
      .sort((a, b) => a - b);
    const totalEndpointErrors =
      sumEndpointErrors(coldEndpoints) + sumEndpointErrors(warmEndpoints);
    const healthWorst = worstProbeMetric(concurrent, "health");
    const scopesWorst = worstProbeMetric(concurrent, "scopes");
    const probeErrors = healthWorst.errors + scopesWorst.errors;
    const burstErrors = Object.values(concurrent).reduce((acc, entry) => acc + entry.burst.errors, 0);
    const warmDocsP95 = Math.max(
      warmEndpoints.documents_limit_1.p95Ms,
      warmEndpoints.documents_limit_30.p95Ms,
      warmEndpoints.documents_limit_50.p95Ms,
    );
    const warmGraphP95 = warmEndpoints.graph_core.p95Ms;
    const firstInteractiveGraphP95 = warmGraphP95 + 60; // 30 ms emulated RTT each way

    const checks: ThresholdCheck[] = [
      {
        id: "warmDocumentsP95Ms",
        threshold: THRESHOLDS.warmDocumentsP95Ms,
        actual: round(warmDocsP95),
        ok: warmDocsP95 <= THRESHOLDS.warmDocumentsP95Ms,
        source: "jpu-contract.json:P.scaleBenchmark.thresholds",
      },
      {
        id: "warmEnrichStatusP95Ms",
        threshold: THRESHOLDS.warmEnrichStatusP95Ms,
        actual: round(warmEndpoints.enrich_status.p95Ms),
        ok: warmEndpoints.enrich_status.p95Ms <= THRESHOLDS.warmEnrichStatusP95Ms,
        source: "jpu-contract.json:P.scaleBenchmark.thresholds",
      },
      {
        id: "warmGraphCoreBootP95Ms",
        threshold: THRESHOLDS.warmGraphCoreBootP95Ms,
        actual: round(warmGraphP95),
        ok: warmGraphP95 <= THRESHOLDS.warmGraphCoreBootP95Ms,
        source: "jpu-contract.json:P.scaleBenchmark.thresholds",
      },
      {
        id: "firstInteractiveGraphP95Ms",
        threshold: THRESHOLDS.firstInteractiveGraphP95Ms,
        actual: round(firstInteractiveGraphP95),
        ok: firstInteractiveGraphP95 <= THRESHOLDS.firstInteractiveGraphP95Ms,
        source: "jpu-contract.json:P.scaleBenchmark.thresholds",
      },
      {
        id: "concurrentHealthP95Ms",
        threshold: THRESHOLDS.concurrentHealthP95Ms,
        actual: healthWorst.p95Ms,
        ok: healthWorst.p95Ms <= THRESHOLDS.concurrentHealthP95Ms,
        source: "jpu-contract.json:P.scaleBenchmark.thresholds",
      },
      {
        id: "concurrentHealthMaxMs",
        threshold: THRESHOLDS.concurrentHealthMaxMs,
        actual: healthWorst.maxMs,
        ok: healthWorst.maxMs <= THRESHOLDS.concurrentHealthMaxMs,
        source: "jpu-contract.json:P.scaleBenchmark.thresholds",
      },
      {
        id: "concurrentScopesP95Ms",
        threshold: THRESHOLDS.concurrentScopesP95Ms,
        actual: scopesWorst.p95Ms,
        ok: scopesWorst.p95Ms <= THRESHOLDS.concurrentScopesP95Ms,
        source: "jpu-contract.json:P.scaleBenchmark.thresholds",
      },
      {
        id: "concurrentScopesMaxMs",
        threshold: THRESHOLDS.concurrentScopesMaxMs,
        actual: scopesWorst.maxMs,
        ok: scopesWorst.maxMs <= THRESHOLDS.concurrentScopesMaxMs,
        source: "jpu-contract.json:P.scaleBenchmark.thresholds",
      },
      {
        id: "maxRssGiB",
        threshold: presetConfig.maxRssGiB,
        actual: round(peakRssBytes / (1024 ** 3), 3),
        ok: peakRssBytes <= presetConfig.maxRssGiB * 1024 ** 3,
        source: "jpu-contract.json:P.scaleBenchmark.fullScaleTarget.maxRssGiB",
      },
      {
        id: "endpointHttpErrors",
        threshold: 0,
        actual: totalEndpointErrors,
        ok: totalEndpointErrors === 0,
        source: "operational:zero request errors",
      },
      {
        id: "concurrentProbeErrors",
        threshold: 0,
        actual: probeErrors,
        ok: probeErrors === 0,
        source: "operational:zero probe errors",
      },
      {
        id: "burstErrors",
        threshold: 0,
        actual: burstErrors,
        ok: burstErrors === 0,
        source: "operational:zero burst errors",
      },
      {
        id: "postWriteFreshness",
        threshold: 1,
        actual: freshnessOk ? 1 : 0,
        ok: freshnessOk,
        source: "operational:post-write documents/coverage freshness",
      },
      {
        id: "durableEnrichStatus",
        threshold: 1,
        actual: durableStatus ? 1 : 0,
        ok: durableStatus,
        source: "operational:completed durable enrich status endpoint",
      },
    ];
    const failures = checks.filter((check) => !check.ok).map((check) => check.id);
    const report: LargeIngestReport = {
      schema: SCHEMA_ID,
      phase: options.phase,
      preset: options.preset,
      generatedAt: new Date().toISOString(),
      ok: failures.length === 0,
      failures,
      environment: {
        runtime:
          typeof (globalThis as { Bun?: { version?: string } }).Bun?.version === "string"
            ? `bun ${(globalThis as { Bun?: { version?: string } }).Bun?.version}`
            : `bun ${process.versions.bun ?? "unknown"}`,
        os: process.platform,
        arch: process.arch,
        cpuCount: cpus().length,
        totalMemoryMb: round(totalmem() / (1024 * 1024)),
        seed: options.seed,
      },
      preflight: {
        workdir,
        runDir: options.keepDb ? runDir : null,
        keepDb: options.keepDb,
        freeDiskBytes: freeBefore,
        minFreeDiskBytes: presetConfig.minFreeDiskBytes,
        freeDiskGiB: round(freeBefore / (1024 ** 3), 2),
      },
      fixture: {
        primaryScopeId: presetConfig.scopeId,
        controlScopeId: presetConfig.controlScopeId,
        targets: {
          evidenceTotal: presetConfig.evidenceTotal,
          evidenceActive: presetConfig.evidenceActive,
          evidenceRetracted: presetConfig.evidenceRetracted,
          documents: presetConfig.documents,
          enriched: presetConfig.enriched,
          skippedLowSignal: presetConfig.skipped,
          entities: presetConfig.entities,
          beliefs: presetConfig.beliefs,
          relations: presetConfig.relations,
          typedRelations: presetConfig.typedRelations,
          coOccurRelations: presetConfig.relations - presetConfig.typedRelations,
          vectors: presetConfig.vectors,
          vectorDim: presetConfig.vectorDim,
          visionImages: presetConfig.visionImages,
        },
        control: {
          evidenceActive: 100,
          evidenceRetracted: 0,
          documents: 2,
          enriched: 80,
          skippedLowSignal: 20,
          entities: 20,
          beliefs: 10,
          relations: 50,
          visionImages: 5,
          vectorDim: presetConfig.vectorDim,
        },
        seedMs: seedResult.seedMs,
        dbBytes: seedResult.dbBytes,
        walBytes: seedResult.walBytes,
        seedPeakRssMiB: round(seedResult.peakRssBytes / (1024 * 1024), 2),
      },
      plan: {
        coldRestarts: plan.coldRestarts,
        warmUps: plan.warmUps,
        warmSamples: plan.warmSamples,
        concurrentProbesPerCondition: plan.concurrentProbes,
        writeBatches: plan.writeBatches,
        writeBatchChunks: plan.writeBatchChunks,
        endpoints: [...ENDPOINT_KEYS],
        emulatedRttMs: 30,
      },
      cold: {
        restarts: plan.coldRestarts,
        endpoints: coldEndpoints,
      },
      warm: {
        warmUps: plan.warmUps,
        samplesPerEndpoint: plan.warmSamples,
        endpoints: warmEndpoints,
      },
      concurrent: {
        conditions: concurrent,
        overall: {
          health: {
            worstP95Ms: healthWorst.p95Ms,
            worstMaxMs: healthWorst.maxMs,
            errors: healthWorst.errors,
            samples: healthWorst.samples,
          },
          scopes: {
            worstP95Ms: scopesWorst.p95Ms,
            worstMaxMs: scopesWorst.maxMs,
            errors: scopesWorst.errors,
            samples: scopesWorst.samples,
          },
        },
      },
      writes: {
        batches: writeResults,
        summary: {
          count: writeResults.length,
          chunksPerBatch: plan.writeBatchChunks,
          totalChunks: writeResults.reduce((acc, entry) => acc + entry.chunks, 0),
          writeMsP50: round(percentile(writeMsValues, 0.5)),
          writeMsP95: round(percentile(writeMsValues, 0.95)),
          chunksPerSecP50: round(percentile(chunksPerSecValues, 0.5), 2),
          errors: writeErrors,
          freshnessOk,
        },
      },
      resources: {
        peakRssBytes,
        peakRssMiB: round(peakRssBytes / (1024 * 1024), 2),
        peakRssGiB: round(peakRssBytes / (1024 ** 3), 3),
        maxRssGiB: presetConfig.maxRssGiB,
        dbBytes: finalDbBytes,
        walBytes: finalWalBytes,
        totalStoreBytes: finalDbBytes + finalWalBytes,
      },
      statusChecks: {
        durableHttpStatus,
        durableStatus,
      },
      checks,
      thresholds: THRESHOLDS,
    };
    return report;
  } finally {
    if (!options.keepDb) {
      rmSync(runDir, { recursive: true, force: true });
      try {
        rmdirSync(workdir);
      } catch {
        /* workdir had other entries or was supplied by the caller */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const LARGE_INGEST_USAGE = `Usage: bun run evals/ops-scale-bench/src/large-ingest.ts [options]

Options:
  --phase <baseline|candidate>   baseline records JSON (exit 0); candidate exits
                                 non-zero when any frozen threshold fails
  --preset <ci|medium|full>      fixture preset (default ci)
  --out <path>                   write the JSON report to this file
  --workdir <dir>                temp work dir (default
                                 .cortex/runs/large-ingest-2026-12-19/bench-tmp)
  --vector-dim <n>               override vector dimension (default: preset)
  --keep-db                      keep the temp run directory and SQLite DB
  --seed <n>                     deterministic seed metadata (default 42)
  --cold-restarts <n>            process-cold child restarts (default: preset)
  --warm-ups <n>                 warm-up requests per endpoint (default: preset)
  --warm-samples <n>             warm samples per endpoint (default: preset)
  --concurrent-probes <n>        external probes per condition (default: preset)
  --write-batches <n>            matched write batches (default: preset)
  --help                         print this help

Hidden worker entry points (spawned by the harness):
  --cold-worker <db> <scope> <index>
  --probe-worker <baseUrl> <apiKey> <count>`;

function parseIntFlag(name: string, raw: string | undefined): number {
  if (raw === undefined) throw new Error(`${name} requires a value`);
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw new Error(`${name} must be a non-negative number`);
  }
  return Math.trunc(numeric);
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let phase: LargeIngestPhase = "baseline";
  let presetName: LargeIngestPresetName = "ci";
  let outPath: string | undefined;
  let workdir = DEFAULT_WORKDIR;
  let vectorDim: number | undefined;
  let keepDb = false;
  let seed = 42;
  let coldRestarts: number | undefined;
  let warmUps: number | undefined;
  let warmSamples: number | undefined;
  let concurrentProbes: number | undefined;
  let writeBatches: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    let flag = token;
    let inline: string | undefined;
    if (token.startsWith("--") && token.includes("=")) {
      const splitAt = token.indexOf("=");
      flag = token.slice(0, splitAt);
      inline = token.slice(splitAt + 1);
    }
    const nextValue = (): string => {
      if (inline !== undefined) return inline;
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
      }
      index += 1;
      return value;
    };
    switch (flag) {
      case "--phase": {
        const value = nextValue().trim().toLowerCase();
        if (value !== "baseline" && value !== "candidate") {
          throw new Error(`--phase must be baseline or candidate (got ${value})`);
        }
        phase = value;
        break;
      }
      case "--preset": {
        const value = nextValue().trim().toLowerCase();
        if (value !== "ci" && value !== "medium" && value !== "full") {
          throw new Error(`--preset must be ci, medium or full (got ${value})`);
        }
        presetName = value;
        break;
      }
      case "--out":
        outPath = resolve(process.cwd(), nextValue());
        break;
      case "--workdir":
        workdir = resolve(process.cwd(), nextValue());
        break;
      case "--vector-dim":
        vectorDim = parseIntFlag("--vector-dim", nextValue());
        if (vectorDim <= 0) throw new Error("--vector-dim must be positive");
        break;
      case "--keep-db":
        keepDb = true;
        break;
      case "--seed":
        seed = parseIntFlag("--seed", nextValue());
        break;
      case "--cold-restarts":
        coldRestarts = parseIntFlag("--cold-restarts", nextValue());
        break;
      case "--warm-ups":
        warmUps = parseIntFlag("--warm-ups", nextValue());
        break;
      case "--warm-samples":
        warmSamples = parseIntFlag("--warm-samples", nextValue());
        break;
      case "--concurrent-probes":
        concurrentProbes = parseIntFlag("--concurrent-probes", nextValue());
        break;
      case "--write-batches":
        writeBatches = parseIntFlag("--write-batches", nextValue());
        break;
      default:
        throw new Error(`unknown argument: ${token}`);
    }
  }
  return {
    phase,
    preset: presetName,
    ...(outPath !== undefined ? { outPath } : {}),
    workdir,
    ...(vectorDim !== undefined ? { vectorDim } : {}),
    keepDb,
    seed,
    ...(coldRestarts !== undefined ? { coldRestarts } : {}),
    ...(warmUps !== undefined ? { warmUps } : {}),
    ...(warmSamples !== undefined ? { warmSamples } : {}),
    ...(concurrentProbes !== undefined ? { concurrentProbes } : {}),
    ...(writeBatches !== undefined ? { writeBatches } : {}),
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--cold-worker") {
    await runColdWorker(argv.slice(1));
    return;
  }
  if (argv[0] === "--probe-worker") {
    await runProbeWorker(argv.slice(1));
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${LARGE_INGEST_USAGE}\n`);
    return;
  }
  try {
    const options = parseCliArgs(argv);
    const report = await runBench(options);
    if (options.outPath !== undefined) {
      mkdirSync(dirname(options.outPath), { recursive: true });
      writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      process.stdout.write(
        `large-ingest bench (${options.phase}/${options.preset}) ok=${report.ok} checks=${report.checks.filter((check) => check.ok).length}/${report.checks.length} failures=${report.failures.join(",") || "none"} -> ${options.outPath}\n`,
      );
    } else {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }
    if (options.phase === "candidate" && !report.ok) {
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(
      `large-ingest bench failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
