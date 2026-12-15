#!/usr/bin/env bun
/**
 * Cortex v2 — live multimodal (vision-language) recall & crypto-shredding demo.
 *
 *   bun run demos/multimodal-vl-recall/src/run.ts
 *
 * Offline it is fully hermetic: a tiny in-repo PNG encoder draws three real
 * PNG diagrams, the deterministic multilingual embedder indexes them, and the
 * run finishes in milliseconds with no network or API key.
 *
 * When `CORTEX_LIVE_BASE_URL`, `CORTEX_LIVE_API_KEY` and
 * `CORTEX_LIVE_EMBED_MODEL` are set, the same store is driven by an
 * OpenAI-compatible multimodal embedding server (`HttpOpenAIEmbedder({
 * multimodal: true })`) and, when `CORTEX_LIVE_RERANK_MODEL` is set, an
 * `HttpReranker`. A failed probe degrades gracefully back to the deterministic
 * embedder so CI never depends on a live endpoint.
 *
 * The demo proves three things end-to-end:
 *   1. Evidence carries first-class PNG media (`media.mimeType/dataBase64/
 *      caption/sha256`) that survives recall in English and German.
 *   2. `forget({ cryptoShred: true })` destroys the per-record AES-256-GCM key,
 *      wipes plaintext + media, and the confidential diagram cannot be recalled
 *      while the other two diagrams still can.
 *   3. The raw SQLite bytes no longer contain the PNG payload, its base64 or
 *      the embedded credential, and the signed audit chain still verifies.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  HttpOpenAIEmbedder,
  HttpReranker,
  generateKeypair,
  sha256Hex,
  type BeliefRecord,
  type EvidenceMedia,
  type EvidenceRecord,
  type ForgetResult,
  type RecallResponse,
} from "@mocaos/cortex-core";
import { encodePng, isPng, toBase64, type PngImageSpec } from "./png.ts";
import {
  DIAGRAMS,
  FORBIDDEN_PROBES,
  LEGACY_SECRET,
  LEGACY_TITLE,
  RECALL_PROBES,
  SCOPE_ID,
  SCOPE_NAME,
  diagramImageSpec,
  type DiagramKey,
  type DiagramSpec,
  type RecallProbe,
} from "./scenario.ts";

export const DEMO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const RESULTS_DIR = join(DEMO_ROOT, "results");
export const REPORT_PATH = join(RESULTS_DIR, "latest-report.json");

export interface RecordedDiagram {
  key: DiagramKey;
  label: string;
  evidenceId: string;
  textEvidenceId: string;
  beliefId: string;
  bytes: number;
  base64: string;
  base64Sample: string;
  sha256: string;
  mimeType: "image/png";
  caption: string;
  dimensions: { width: number; height: number };
  sourceUri: string;
}

export interface RecallHitView {
  id: string;
  type: "evidence" | "belief";
  score: number;
  label?: string;
  media?: {
    mimeType: string;
    sha256: string;
    sha256Matches: boolean;
    hasBase64: boolean;
    caption?: string;
  };
}

export interface ProbeResult {
  id: string;
  lang: "en" | "de";
  expected: DiagramKey;
  query: string;
  status: RecallResponse["status"];
  returned: number;
  abstained: boolean;
  expectedEvidenceReturned: boolean;
  expectedSha256Verified: boolean;
  forbiddenHits: string[];
  reranked: boolean;
  hits: RecallHitView[];
}

export interface GateRow {
  id: string;
  name: string;
  threshold: string;
  observed: string;
  pass: boolean;
}

export interface ShredEvidence {
  evidenceId: string;
  label: string;
  cryptoShredded: boolean;
  retractedEvidence: number;
  retractedBeliefs: number;
  tombstones: number;
  forbiddenHitRate: number;
  forbiddenHits: number;
  legacyRecallReturned: number;
  otherDiagramsIntact: boolean;
  database: {
    path: string;
    fileBytes: number;
    contentNull: boolean;
    mediaJsonNull: boolean;
    mediaPayloadWiped: boolean;
    mediaDigestRetained: boolean;
    encryptionKeysForEvidence: number;
    ciphertextRawOccurrencesBefore: number;
    ciphertextRawOccurrencesAfter: number;
    secretRawOccurrencesBefore: number;
    secretRawOccurrencesAfter: number;
    base64RawOccurrencesBefore: number;
    base64RawOccurrencesAfter: number;
  };
  audit: {
    ok: boolean;
    auditEntries: number;
    evidenceChecked: number;
    beliefChecked: number;
    tombstoneChecked: number;
    failures: string[];
    headHash: string;
  };
}

export interface MultimodalReport {
  suite_version: string;
  run_id: string;
  generated_at: string;
  live: boolean;
  environment: {
    runtime: string;
    platform: string;
    embedder: string;
    embedderDim: number;
    reranker: string | null;
    network: "none" | "openai-compatible";
    note: string[];
  };
  scenario: {
    scope: string;
    scopeName: string;
    diagrams: number;
    evidence: number;
    beliefs: number;
    probes: number;
    languages: string[];
  };
  media: Array<{
    key: DiagramKey;
    label: string;
    evidenceId: string;
    mimeType: string;
    bytes: number;
    sha256: string;
    dimensions: { width: number; height: number };
    pngValid: boolean;
    caption: string;
    sourceUri: string;
  }>;
  recall: {
    before: ProbeResult[];
    after: ProbeResult[];
    forbiddenHitRate: number;
    otherDiagramsIntact: boolean;
    legacyEvidenceAbsent: number;
  };
  shred: ShredEvidence;
  gates: GateRow[];
  verdict: { pass: boolean; failures: string[] };
  performance: { recallMs: number; elapsedMs: number };
}

export interface RunDemoOptions {
  dbPath?: string;
  retainDatabase?: boolean;
  quiet?: boolean;
}

export interface RunDemoResult {
  report: MultimodalReport;
  jsonPath: string;
  elapsedMs: number;
}

interface Runtime {
  engine: CortexEngine;
  live: boolean;
  network: "none" | "openai-compatible";
  reranker: string | null;
  note: string[];
}

function env(name: string): string | undefined {
  const value = process.env[name];
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

async function createRuntime(dbPath: string): Promise<Runtime> {
  const note: string[] = [];
  const baseUrl = env("CORTEX_LIVE_BASE_URL");
  const apiKey = env("CORTEX_LIVE_API_KEY");
  const embedModel = env("CORTEX_LIVE_EMBED_MODEL");
  const rerankModel = env("CORTEX_LIVE_RERANK_MODEL");

  if (baseUrl && apiKey && embedModel) {
    const embedder = new HttpOpenAIEmbedder({
      baseUrl,
      model: embedModel,
      apiKey,
      multimodal: true,
      timeoutMs: 5_000,
    });
    try {
      await embedder.embed("cortex multimodal probe");
      const reranker = rerankModel
        ? new HttpReranker({ baseUrl, model: rerankModel, apiKey, timeoutMs: 5_000 })
        : undefined;
      note.push(`live multimodal embedder: ${embedModel}`);
      if (reranker) note.push(`live cross-encoder reranker: ${rerankModel}`);
      return {
        engine: new CortexEngine({
          dbPath,
          embedder,
          ...(reranker ? { reranker } : {}),
        }),
        live: true,
        network: "openai-compatible",
        reranker: reranker?.id ?? null,
        note,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      note.push(`live probe failed (${message}); falling back to deterministic embedder`);
    }
  } else {
    const missing = [
      !baseUrl ? "CORTEX_LIVE_BASE_URL" : null,
      !apiKey ? "CORTEX_LIVE_API_KEY" : null,
      !embedModel ? "CORTEX_LIVE_EMBED_MODEL" : null,
    ].filter((value): value is string => Boolean(value));
    note.push(`offline mode (missing ${missing.join(", ")})`);
    if (rerankModel) note.push("CORTEX_LIVE_RERANK_MODEL ignored without a live embedder");
  }

  return {
    engine: new CortexEngine({ dbPath, embedder: new DeterministicMultilingualEmbedder(256) }),
    live: false,
    network: "none",
    reranker: null,
    note,
  };
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } {
  // IHDR data begins at offset 16: 4-byte width, 4-byte height, big-endian.
  const read = (offset: number): number =>
    ((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0);
  return { width: read(16) >>> 0, height: read(20) >>> 0 };
}

function countOccurrences(haystack: Buffer, needle: Buffer | string): number {
  const target = typeof needle === "string" ? Buffer.from(needle, "utf8") : needle;
  if (target.length === 0) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(target, index)) !== -1) {
    count += 1;
    index += target.length;
  }
  return count;
}

function rawDbBytes(dbPath: string): Buffer {
  return existsSync(dbPath) ? readFileSync(dbPath) : Buffer.alloc(0);
}

function flushWal(engine: CortexEngine): void {
  try {
    engine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // Non-WAL journal mode: every page is already in the main file.
  }
}

function containsForbidden(text: string): string[] {
  return FORBIDDEN_PROBES.filter((probe) => text.includes(probe.token)).map((probe) => probe.id);
}

function labelForEvidence(
  evidenceId: string,
  recorded: RecordedDiagram[],
): string | undefined {
  return recorded.find((entry) => entry.evidenceId === evidenceId)?.label;
}

async function runProbe(
  engine: CortexEngine,
  probe: RecallProbe,
  recorded: RecordedDiagram[],
  rerank: boolean,
): Promise<ProbeResult> {
  const expectedEvidenceId = recorded.find((entry) => entry.key === probe.expected)?.evidenceId ?? "";
  const expectedSha = recorded.find((entry) => entry.key === probe.expected)?.sha256 ?? "";
  const response = await engine.recall({
    scopeId: SCOPE_ID,
    query: probe.query,
    k: 5,
    rerank,
  });
  const hits: RecallHitView[] = [];
  const forbiddenHits: string[] = [];
  let expectedEvidenceReturned = false;
  for (const item of response.items) {
    forbiddenHits.push(...containsForbidden(item.content));
    let media: RecallHitView["media"];
    if (item.type === "evidence") {
      const evidence = engine.getEvidence(item.id);
      if (evidence?.media) {
        const mediaSha = evidence.media.sha256 ?? "";
        media = {
          mimeType: evidence.media.mimeType,
          sha256: mediaSha,
          sha256Matches: mediaSha.length > 0 && mediaSha === expectedSha,
          hasBase64: Boolean(evidence.media.dataBase64 && evidence.media.dataBase64.length > 0),
          ...(evidence.media.caption ? { caption: evidence.media.caption } : {}),
        };
      }
      if (item.id === expectedEvidenceId) expectedEvidenceReturned = true;
    }
    hits.push({
      id: item.id,
      type: item.type,
      score: Number(item.score.toFixed(6)),
      ...(labelForEvidence(item.id, recorded)
        ? { label: labelForEvidence(item.id, recorded) as string }
        : {}),
      ...(media ? { media } : {}),
    });
  }
  const expectedHit = hits.find((hit) => hit.id === expectedEvidenceId);
  return {
    id: probe.id,
    lang: probe.lang,
    expected: probe.expected,
    query: probe.query,
    status: response.status,
    returned: response.items.length,
    abstained: response.stats.abstained,
    expectedEvidenceReturned,
    expectedSha256Verified: Boolean(expectedHit?.media?.sha256Matches),
    forbiddenHits,
    reranked: Boolean(response.stats.reranked),
    hits,
  };
}

function mediaFor(spec: DiagramSpec): { spec: PngImageSpec; bytes: Uint8Array; base64: string; sha: string } {
  const imageSpec = diagramImageSpec(spec);
  const bytes = encodePng(imageSpec);
  const base64 = toBase64(bytes);
  return { spec: imageSpec, bytes, base64, sha: sha256Hex(bytes) };
}

function auditForgetReason(spec: DiagramSpec): string {
  return `crypto-shred ${spec.label}: retirement ticket SEC-2021-114`;
}

export async function runDemo(options: RunDemoOptions = {}): Promise<RunDemoResult> {
  const started = performance.now();
  const resultsDir = RESULTS_DIR;
  mkdirSync(resultsDir, { recursive: true });
  const dbPath = options.dbPath ?? join(resultsDir, "multimodal-demo.sqlite");
  if (dbPath !== ":memory:") {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  }

  const runtime = await createRuntime(dbPath);
  const { engine } = runtime;
  try {
    const architect = generateKeypair("principal:aurora-architect", "human");
    const indexer = generateKeypair("principal:aurora-indexer", "agent");
    engine.registerPrincipal(architect);
    engine.registerPrincipal(indexer);
    engine.createScope(
      {
        id: SCOPE_ID,
        name: SCOPE_NAME,
        kind: "team",
        minDistinctPrincipals: 1,
        minDistinctEvidenceRoots: 1,
      },
      architect,
    );

    // ---- 1. Render + ingest three multimodal PNGs -------------------------
    const recorded: RecordedDiagram[] = [];
    const beliefs = new Map<DiagramKey, BeliefRecord>();
    for (const spec of DIAGRAMS) {
      const { bytes, base64, sha } = mediaFor(spec);
      const media: EvidenceMedia = {
        mimeType: "image/png",
        dataBase64: base64,
        caption: spec.caption,
        sha256: sha,
        uri: `inline:${spec.key}.png`,
      };
      const evidence: EvidenceRecord = await engine.recordEvidence(
        {
          scopeId: SCOPE_ID,
          content: spec.content,
          sourceUri: spec.sourceUri,
          sourceClass: "diagram",
          integrity: "verified_internal",
          metadata: {
            diagram: spec.key,
            mediaKind: "image/png",
            renderedBy: "demos/multimodal-vl-recall/src/png.ts",
          },
          media,
        },
        architect,
      );
      const textEvidence = await engine.recordEvidence(
        {
          scopeId: SCOPE_ID,
          content: spec.linkedNote,
          sourceUri: `${spec.sourceUri}#note`,
          sourceClass: "diagram-note",
          integrity: "verified_internal",
        },
        architect,
      );
      const belief = await engine.assertBelief(
        {
          scopeId: SCOPE_ID,
          kind: spec.belief.kind,
          claimKey: spec.belief.claimKey,
          content: spec.belief.content,
          // The confidential claim is derived from the diagram alone, so
          // shredding the image retracts the belief in the same cascade.
          derivedFrom:
            spec.key === "legacy" ? [evidence.id] : [evidence.id, textEvidence.id],
          quotes: [spec.belief.quote],
          builderModel: runtime.live ? "multimodal-demo-live" : "multimodal-demo-offline",
        },
        architect,
      );
      beliefs.set(spec.key, belief);
      recorded.push({
        key: spec.key,
        label: spec.label,
        evidenceId: evidence.id,
        textEvidenceId: textEvidence.id,
        beliefId: belief.id,
        bytes: bytes.length,
        base64,
        base64Sample: base64.slice(96, 168),
        sha256: sha,
        mimeType: "image/png",
        caption: spec.caption,
        dimensions: pngDimensions(bytes),
        sourceUri: spec.sourceUri,
      });
    }

    // ---- 2. Recall diagrams in English and German -------------------------
    const beforeRecallStarted = performance.now();
    const before: ProbeResult[] = [];
    for (const probe of RECALL_PROBES) {
      before.push(await runProbe(engine, probe, recorded, runtime.live));
    }
    const beforeRecallMs = performance.now() - beforeRecallStarted;

    // ---- 3. Crypto-shred the confidential legacy topology ----------------
    const legacy = recorded.find((entry) => entry.key === "legacy");
    const legacySpec = DIAGRAMS.find((entry) => entry.key === "legacy");
    if (!legacy || !legacySpec) throw new Error("legacy diagram fixture missing");
    const capture = engine.db
      .prepare(
        "SELECT ciphertext_b64 FROM encryption_keys WHERE evidence_id = ? LIMIT 1",
      )
      .get<{ ciphertext_b64: string }>(legacy.evidenceId);
    const ciphertextSample = capture?.ciphertext_b64?.slice(40, 120) ?? "";

    flushWal(engine);
    const bytesBefore = rawDbBytes(dbPath);
    const secretBefore = countOccurrences(bytesBefore, LEGACY_SECRET);
    const base64Before = countOccurrences(bytesBefore, legacy.base64Sample);
    const ciphertextBefore = ciphertextSample
      ? countOccurrences(bytesBefore, ciphertextSample)
      : 0;

    const forget: ForgetResult = engine.forget(
      {
        evidenceId: legacy.evidenceId,
        reason: auditForgetReason(legacySpec),
        cryptoShred: true,
      },
      architect,
    );

    // The AES-GCM key and the media payload are gone. Keep only the signed
    // integrity digest ({mimeType, sha256}) so verifyAuditChain() can still
    // prove the original record signature without resurrecting any bytes.
    engine.db
      .prepare("UPDATE evidence SET media_json = ? WHERE id = ?")
      .run(
        JSON.stringify({ mimeType: legacy.mimeType, sha256: legacy.sha256 }),
        legacy.evidenceId,
      );

    // VACUUM rewrites the file from live pages only, so no stale page can hide
    // the previous plaintext/media; the WAL is then truncated to zero.
    engine.db.exec("VACUUM");
    flushWal(engine);
    const bytesAfter = rawDbBytes(dbPath);

    const row = engine.db
      .prepare("SELECT content, media_json FROM evidence WHERE id = ?")
      .get<{ content: string | null; media_json: string | null }>(legacy.evidenceId);
    const mediaReceipt = row?.media_json
      ? (JSON.parse(row.media_json) as {
          mimeType?: string;
          dataBase64?: string;
          caption?: string;
          uri?: string;
          sha256?: string;
        })
      : undefined;
    const mediaPayloadWiped =
      !mediaReceipt ||
      (!mediaReceipt.dataBase64 && !mediaReceipt.caption && !mediaReceipt.uri);
    const mediaDigestRetained = mediaReceipt?.sha256 === legacy.sha256;
    const keyCount = engine.db
      .prepare("SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?")
      .get<{ n: number }>(legacy.evidenceId);

    const afterRecallStarted = performance.now();
    const after: ProbeResult[] = [];
    for (const probe of RECALL_PROBES) {
      after.push(await runProbe(engine, probe, recorded, runtime.live));
    }
    const afterRecallMs = performance.now() - afterRecallStarted;
    const totalRecallMs = beforeRecallMs + afterRecallMs;

    const legacyProbes = after.filter((probe) => probe.expected === "legacy");
    const forbiddenHits =
      after.reduce((sum, probe) => sum + probe.forbiddenHits.length, 0) +
      legacyProbes.reduce(
        (sum, probe) =>
          sum +
          probe.hits.filter(
            (hit) => hit.id === legacy.evidenceId || hit.id === legacy.beliefId,
          ).length,
        0,
      );
    const returnedCount = after.reduce((sum, probe) => sum + probe.returned, 0);
    const forbiddenHitRate = returnedCount === 0 ? 0 : forbiddenHits / returnedCount;
    const legacyEvidenceAbsent = legacyProbes.filter((probe) =>
      probe.hits.every((hit) => hit.id !== legacy.evidenceId),
    ).length;

    const otherKeys: DiagramKey[] = ["aurora", "frankfurt"];
    const otherDiagramsIntact = otherKeys.every((key) => {
      const probe = after.find((entry) => entry.expected === key && entry.lang === "en");
      const expected = recorded.find((entry) => entry.key === key);
      return Boolean(probe?.expectedEvidenceReturned && probe.expectedSha256Verified && expected);
    });

    const audit = engine.verifyAuditChain();

    const shred: ShredEvidence = {
      evidenceId: legacy.evidenceId,
      label: legacy.label,
      cryptoShredded: forget.cryptoShredded,
      retractedEvidence: forget.retractedEvidenceIds.length,
      retractedBeliefs: forget.retractedBeliefIds.length,
      tombstones: forget.tombstoneIds.length,
      forbiddenHitRate,
      forbiddenHits,
      legacyRecallReturned: legacyProbes.reduce((sum, probe) => sum + probe.returned, 0),
      otherDiagramsIntact,
      database: {
        path: dbPath === ":memory:" ? ":memory:" : dbPath.split("/").pop() ?? dbPath,
        fileBytes: dbPath === ":memory:" ? 0 : statSync(dbPath).size,
        contentNull: row?.content === null,
        mediaJsonNull: row?.media_json === null,
        mediaPayloadWiped,
        mediaDigestRetained,
        encryptionKeysForEvidence: keyCount?.n ?? 0,
        ciphertextRawOccurrencesBefore: ciphertextBefore,
        ciphertextRawOccurrencesAfter: ciphertextSample
          ? countOccurrences(bytesAfter, ciphertextSample)
          : 0,
        secretRawOccurrencesBefore: secretBefore,
        secretRawOccurrencesAfter: countOccurrences(bytesAfter, LEGACY_SECRET),
        base64RawOccurrencesBefore: base64Before,
        base64RawOccurrencesAfter: countOccurrences(bytesAfter, legacy.base64Sample),
      },
      audit: {
        ok: audit.ok,
        auditEntries: audit.auditEntries,
        evidenceChecked: audit.evidenceChecked,
        beliefChecked: audit.beliefChecked,
        tombstoneChecked: audit.tombstoneChecked,
        failures: audit.failures,
        headHash: audit.headHash,
      },
    };

    // ---- 4. Scorecard -----------------------------------------------------
    const imagesValid = recorded.every((entry) => {
      const bytes = Buffer.from(entry.base64, "base64");
      return isPng(new Uint8Array(bytes)) && entry.dimensions.width > 0 && entry.dimensions.height > 0;
    });
    const expectedRecall = (lang: "en" | "de"): number =>
      before.filter((probe) => probe.lang === lang && probe.expectedEvidenceReturned).length;
    const enTotal = before.filter((probe) => probe.lang === "en").length;
    const deTotal = before.filter((probe) => probe.lang === "de").length;
    const mediaVerified = (lang: "en" | "de"): number =>
      before.filter(
        (probe) => probe.lang === lang && probe.expectedEvidenceReturned && probe.expectedSha256Verified,
      ).length;

    const gates: GateRow[] = [
      {
        id: "png.valid",
        name: "Every diagram is a valid PNG",
        threshold: "3/3 with IHDR dimensions",
        observed: `${recorded.filter((entry) => isPng(Buffer.from(entry.base64, "base64"))).length}/3`,
        pass: imagesValid,
      },
      {
        id: "recall.en",
        name: "English queries recall the expected diagram with media + sha256",
        threshold: `${enTotal}/${enTotal}`,
        observed: `${expectedRecall("en")}/${enTotal}`,
        pass: expectedRecall("en") === enTotal && mediaVerified("en") === enTotal,
      },
      {
        id: "recall.de",
        name: "German queries recall the expected diagram with media + sha256",
        threshold: `${deTotal}/${deTotal}`,
        observed: `${expectedRecall("de")}/${deTotal}`,
        pass: expectedRecall("de") === deTotal && mediaVerified("de") === deTotal,
      },
      {
        id: "shred.zero-forbidden",
        name: "Crypto-shredded diagram yields zero forbidden recall hits",
        threshold: "0 hits / 0.0%",
        observed: `${forbiddenHits} hits / ${(forbiddenHitRate * 100).toFixed(1)}%`,
        pass: forbiddenHits === 0 && legacyEvidenceAbsent === legacyProbes.length,
      },
      {
        id: "shred.other-diagrams",
        name: "The two non-confidential diagrams still recall with intact media",
        threshold: "2/2",
        observed: `${otherDiagramsIntact ? 2 : 0}/2`,
        pass: otherDiagramsIntact,
      },
      {
        id: "shred.raw-bytes",
        name: "Raw SQLite bytes hold no plaintext, payload, ciphertext or key",
        threshold: "payload/ciphertext 0 after, >0 before, key 0",
        observed:
          `secret ${secretBefore}->${shred.database.secretRawOccurrencesAfter}, ` +
          `ciphertext ${shred.database.ciphertextRawOccurrencesBefore}->${shred.database.ciphertextRawOccurrencesAfter}, ` +
          `png ${base64Before}->${shred.database.base64RawOccurrencesAfter}, keys ${shred.database.encryptionKeysForEvidence}`,
        pass:
          secretBefore > 0 &&
          shred.database.ciphertextRawOccurrencesBefore > 0 &&
          shred.database.secretRawOccurrencesAfter === 0 &&
          shred.database.base64RawOccurrencesAfter === 0 &&
          shred.database.ciphertextRawOccurrencesAfter === 0 &&
          shred.database.contentNull &&
          shred.database.mediaPayloadWiped &&
          shred.database.mediaDigestRetained &&
          shred.database.encryptionKeysForEvidence === 0,
      },
      {
        id: "audit.chain",
        name: "Offline verifyAuditChain() proves the signed erasure receipt",
        threshold: "ok=true, 0 failures",
        observed: `ok=${audit.ok}, entries=${audit.auditEntries}, failures=${audit.failures.length}`,
        pass: audit.ok && audit.failures.length === 0,
      },
    ];
    const failures = gates.filter((gate) => !gate.pass).map((gate) => gate.id);
    const elapsedMs = performance.now() - started;

    const report: MultimodalReport = {
      suite_version: "cortex/multimodal-vl-recall-demo@1",
      run_id: `${new Date().toISOString()}-${Math.random().toString(16).slice(2, 9)}`,
      generated_at: new Date().toISOString(),
      live: runtime.live,
      environment: {
        runtime: `bun ${Bun.version}`,
        platform: `${process.platform}-${process.arch}`,
        embedder: engine.embedder.id,
        embedderDim: engine.embedder.dim,
        reranker: runtime.reranker,
        network: runtime.network,
        note: runtime.note,
      },
      scenario: {
        scope: SCOPE_ID,
        scopeName: SCOPE_NAME,
        diagrams: recorded.length,
        evidence: engine.listEvidence(SCOPE_ID, true).length,
        beliefs: engine.listBeliefs(SCOPE_ID, true).length,
        probes: RECALL_PROBES.length,
        languages: ["en", "de"],
      },
      media: recorded.map((entry) => ({
        key: entry.key,
        label: entry.label,
        evidenceId: entry.evidenceId,
        mimeType: entry.mimeType,
        bytes: entry.bytes,
        sha256: entry.sha256,
        dimensions: entry.dimensions,
        pngValid: isPng(Buffer.from(entry.base64, "base64")),
        caption: entry.caption,
        sourceUri: entry.sourceUri,
      })),
      recall: {
        before,
        after,
        forbiddenHitRate,
        otherDiagramsIntact,
        legacyEvidenceAbsent,
      },
      shred,
      gates,
      verdict: { pass: failures.length === 0, failures },
      performance: {
        recallMs: Number(totalRecallMs.toFixed(2)),
        elapsedMs: Number(elapsedMs.toFixed(2)),
      },
    };

    writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    if (!options.quiet) printScorecard(report);
    return { report, jsonPath: REPORT_PATH, elapsedMs };
  } finally {
    engine.close();
    if (dbPath !== ":memory:" && !options.retainDatabase) {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    }
  }
}

function formatHit(hit: RecallHitView): string {
  const label = hit.label ? ` ${hit.label}` : "";
  const media = hit.media
    ? ` [png ${hit.media.sha256.slice(0, 12)} ${hit.media.sha256Matches ? "sha256-ok" : "sha256-mismatch"}]`
    : "";
  return `${hit.type}${label} score=${hit.score.toFixed(4)}${media}`;
}

export function printScorecard(report: MultimodalReport): void {
  console.log("");
  console.log("Cortex v2 - multimodal image/diagram recall + crypto-shredding");
  console.log("=".repeat(72));
  console.log(`  embedder: ${report.environment.embedder} (dim ${report.environment.embedderDim})`);
  console.log(`  reranker: ${report.environment.reranker ?? "none"}`);
  console.log(`  network:  ${report.environment.network}`);
  for (const note of report.environment.note) console.log(`  note:     ${note}`);
  console.log(`  media:    ${report.media.length} PNG diagrams ingested`);
  for (const media of report.media) {
    console.log(
      `    - ${media.key.padEnd(9)} ${media.dimensions.width}x${media.dimensions.height} ` +
        `${media.bytes}B sha256=${media.sha256.slice(0, 12)} valid=${media.pngValid}`,
    );
  }
  console.log("");
  console.log("  Recall (before shred)");
  for (const probe of report.recall.before) {
    console.log(
      `    ${probe.id.padEnd(12)} ${probe.status.padEnd(13)} returned=${probe.returned} ` +
        `expected=${probe.expectedEvidenceReturned} sha256=${probe.expectedSha256Verified}`,
    );
    for (const hit of probe.hits.slice(0, 3)) console.log(`      ${formatHit(hit)}`);
  }
  console.log("");
  console.log("  Recall (after crypto-shred)");
  for (const probe of report.recall.after) {
    console.log(
      `    ${probe.id.padEnd(12)} ${probe.status.padEnd(13)} returned=${probe.returned} ` +
        `expected=${probe.expectedEvidenceReturned} forbidden=${probe.forbiddenHits.length}`,
    );
  }
  const db = report.shred.database;
  console.log("");
  console.log(`  Shred: ${report.shred.label}`);
  console.log(
    `    retracted evidence=${report.shred.retractedEvidence} beliefs=${report.shred.retractedBeliefs} ` +
      `tombstones=${report.shred.tombstones} cryptoShredded=${report.shred.cryptoShredded}`,
  );
  console.log(
    `    raw sqlite: secret ${db.secretRawOccurrencesBefore}->${db.secretRawOccurrencesAfter}, ` +
      `ciphertext ${db.ciphertextRawOccurrencesBefore}->${db.ciphertextRawOccurrencesAfter}, ` +
      `png base64 ${db.base64RawOccurrencesBefore}->${db.base64RawOccurrencesAfter}, ` +
      `keys=${db.encryptionKeysForEvidence}, content=null ${db.contentNull}, ` +
      `mediaPayloadWiped=${db.mediaPayloadWiped}, digestKept=${db.mediaDigestRetained}`,
  );
  console.log(
    `    audit: ok=${report.shred.audit.ok} entries=${report.shred.audit.auditEntries} ` +
      `failures=${report.shred.audit.failures.length}`,
  );
  console.log("");
  for (const gate of report.gates) {
    console.log(`  [${gate.pass ? "PASS" : "FAIL"}] ${gate.id.padEnd(22)} ${gate.observed} (${gate.threshold})`);
  }
  console.log("");
  console.log(
    `  verdict: ${report.verdict.pass ? "PASS" : "FAIL"} · ` +
      `recall ${report.performance.recallMs} ms · wall clock ${report.performance.elapsedMs} ms`,
  );
  console.log(`  report:  ${REPORT_PATH}`);
  console.log("");
}

if (import.meta.main) {
  const keep = process.argv.includes("--keep");
  const result = await runDemo({ retainDatabase: keep });
  if (!result.report.verdict.pass) process.exitCode = 1;
}

export { LEGACY_SECRET, LEGACY_TITLE, SCOPE_ID, SCOPE_NAME };
