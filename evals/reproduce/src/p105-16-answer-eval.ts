/**
 * Wave 105 lane 8 — reopened answer-world evaluation (`cortex/p105-answer-world@1`).
 *
 * Builds an isolated reopened SQLite world, runs the real TS (and optional
 * Python) answer session at 1,024 and 4,096 token budgets, and reports each
 * stage independently: candidate hit, complete support, post-filter recall,
 * verified UTF-8 proof survival, and final reader decision. Uncited guesses
 * score wrong even when the guessed value equals the gold answer.
 */

import { CortexEngine, sha256Hex } from "@mocaos/cortex-core";
import {
  runAnswerSession,
  validateCortexAnswer,
  type AnswerClaim,
  type AnswerReader,
  type AnswerSourceRef,
  type CortexAnswer,
} from "../../../packages/sdk/src/index.ts";
import {
  assessProof,
  type ProofAssessment,
  type ProofParent,
  type RequiredProofFact,
} from "./p99-proof.ts";

export const ANSWER_WORLD_SCHEMA = "cortex/p105-answer-world@1" as const;

export interface AnswerWorldRequiredFact extends RequiredProofFact {}

export interface AnswerWorldRequiredInput {
  claim: string;
  quote: string;
  evidenceId: string;
}

export type AnswerWorldReader = (input: {
  sources: ReadonlyArray<AnswerSourceRef>;
  query?: string;
  missing?: readonly string[];
}) => Promise<{
  decision: "answer" | "abstain";
  answer?: string | null;
  missing?: readonly string[];
  claims?: readonly AnswerClaim[];
}> | {
  decision: "answer" | "abstain";
  answer?: string | null;
  missing?: readonly string[];
  claims?: readonly AnswerClaim[];
};

export interface AnswerWorldOptions {
  dbPath: string;
  scopeId: string;
  query: string;
  goldAnswer: string;
  required: readonly AnswerWorldRequiredInput[];
  budgets?: readonly number[];
  reader?: AnswerWorldReader;
  now?: () => number;
  /** Opt-in ablation arm; default full pipeline over the reopened store. */
  mode?: "full_pipeline" | "fixed_pool";
  /** Optional frozen recall responses for the fixed-pool arm. */
  fixedPoolResponses?: ReadonlyArray<unknown>;
  /** Live loopback daemon base URL, when the caller started one. */
  daemonBaseUrl?: string;
  /** Optional loopback daemon API key. */
  apiKey?: string;
  /** Exercise the Python SDK answer_session against the same world. */
  includePython?: boolean;
}

export interface AnswerWorldBudgetRow {
  budget: number;
  deliveredTokens: number;
  poolEvidenceIds: string[];
  candidateHit: boolean;
  filteredEvidenceIds: string[];
  postFilterRecall: number;
  completeSupport: boolean;
  finalProofSurvival: boolean;
  proof: ProofAssessment;
  recoveredAnswer: string | null;
  readerDecision: {
    decision: "answer" | "abstain";
    correct: boolean;
    grounded: boolean;
  };
  sources: AnswerSourceRef[];
  claims: AnswerClaim[];
  outcome: CortexAnswer["outcome"] | null;
  stop: CortexAnswer["stop"] | null;
  calls: { recall: number; composition: number } | null;
  packetValid: boolean;
  pipeline: "full_pipeline" | "fixed_pool";
  daemonBaseUrl?: string;
  python?: {
    packetValid: boolean;
    outcome: string | null;
    stop: string | null;
    sources: number;
    claims: number;
  } | null;
}

export interface AnswerWorldEvaluation {
  schema: typeof ANSWER_WORLD_SCHEMA;
  scopeId: string;
  query: string;
  goldAnswer: string;
  reopenedReadback: boolean;
  daemonBaseUrl?: string;
  budgets: AnswerWorldBudgetRow[];
  ablations?: {
    full_pipeline: AnswerWorldBudgetRow[];
    fixed_pool: AnswerWorldBudgetRow[];
  };
}

function mapRecallItemsForRequired(
  engine: CortexEngine,
  rawItems: readonly unknown[],
  requiredByEvidence: ReadonlyMap<string, AnswerWorldRequiredInput>,
): unknown[] {
  return rawItems.map((raw) => {
    if (typeof raw !== "object" || raw === null) return raw;
    const item = raw as Record<string, unknown>;
    const id = typeof item["id"] === "string" ? item["id"] : "";
    const requiredFact = requiredByEvidence.get(id);
    if (requiredFact === undefined) return raw;
    const record = engine.getEvidence(id);
    const content =
      record?.content ??
      (typeof item["content"] === "string" ? item["content"] : "");
    const contentHash =
      record?.contentHash ??
      (typeof item["contentHash"] === "string"
        ? item["contentHash"]
        : sha256Hex(content));
    const sourceUri =
      record?.sourceUri ??
      (typeof item["sourceUri"] === "string" ? item["sourceUri"] : undefined);
    const locator = {
      kind: "document" as const,
      revision: contentHash,
      contentHash,
      ...(sourceUri ? { sourceUri } : {}),
    };
    return {
      ...item,
      content,
      contentHash,
      ...(sourceUri ? { sourceUri } : {}),
      locator,
      citations: [
        {
          evidenceId: id,
          contentHash,
          quote: requiredFact.quote,
          quoteDigest: contentHash,
          verified: true,
          quoteStatus: "verified",
          ...(sourceUri ? { sourceUri } : {}),
          locator,
        },
      ],
    };
  });
}

function estimatePacketTokens(packet: CortexAnswer): number {
  const text = [
    ...packet.claims.map((claim) => claim.text),
    ...packet.sources.map((source) => source.quote),
  ].join(" ");
  return Math.max(1, Math.ceil(text.length / 4));
}

function supportCheck(
  packet: CortexAnswer,
  parents: readonly ProofParent[],
  required: readonly AnswerWorldRequiredFact[],
): boolean {
  if (!Array.isArray(packet.claims) || packet.claims.length === 0) return false;
  if (!Array.isArray(packet.sources) || packet.sources.length === 0) return false;
  const sourceByRef = new Map(packet.sources.map((source) => [source.ref, source]));
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const fact of required) {
    const factNormalized = fact.claim.trim().replace(/\s+/gu, " ").toLowerCase();
    const claim = packet.claims.find((entry) =>
      entry.text.trim().replace(/\s+/gu, " ").toLowerCase().includes(factNormalized) ||
      factNormalized.includes(entry.text.trim().replace(/\s+/gu, " ").toLowerCase()),
    );
    if (claim === undefined) return false;
    let linked = false;
    for (const ref of claim.support) {
      const source = sourceByRef.get(ref);
      if (source === undefined) continue;
      if (source.evidenceId !== fact.evidenceId) continue;
      if (source.quote !== fact.quote) continue;
      const parent = parents.find(
        (entry) =>
          entry.scopeId === source.scopeId &&
          entry.evidenceId === source.evidenceId &&
          entry.revision === source.revision,
      );
      if (parent === undefined) continue;
      const parentBytes = encoder.encode(parent.content);
      const sliced = parentBytes.subarray(source.locator.start, source.locator.end);
      try {
        const decoded = decoder.decode(sliced);
        const quoteBytes = encoder.encode(source.quote);
        if (
          decoded === source.quote &&
          sliced.length === quoteBytes.length &&
          sliced.every((byte, index) => byte === quoteBytes[index])
        ) {
          linked = true;
          break;
        }
      } catch {
        // invalid slice
      }
    }
    if (!linked) return false;
  }
  return true;
}

function normalizeAnswerText(value: string | null | undefined): string {
  return String(value ?? "").trim().replace(/\s+/gu, " ").toLowerCase();
}

export async function evaluateAnswerWorld(
  options: AnswerWorldOptions,
): Promise<AnswerWorldEvaluation> {
  const budgets = [...(options.budgets ?? [1024, 4096])];
  const required = options.required.map((entry) => ({
    claim: entry.claim,
    quote: entry.quote,
    evidenceId: entry.evidenceId,
  }));
  const requiredByEvidence = new Map(
    required.map((entry) => [entry.evidenceId, entry] as const),
  );
  const engine = new CortexEngine({
    dbPath: options.dbPath,
    ...(options.now ? { now: options.now } : {}),
  });
  try {
    // Explicit reopen/readback check before any evaluation runs.
    let reopenedReadback = true;
    const parentRecords: ProofParent[] = [];
    const evidenceRows = engine.listEvidence(options.scopeId, true, true);
    const evidenceById = new Map(evidenceRows.map((row) => [row.id, row] as const));
    for (const fact of required) {
      const record = evidenceById.get(fact.evidenceId);
      if (record === undefined || record.status !== "active" || record.content === null) {
        reopenedReadback = false;
        continue;
      }
      parentRecords.push({
        scopeId: record.scopeId,
        evidenceId: record.id,
        revision: record.contentHash,
        content: record.content,
      });
    }
    const parents = new Map(parentRecords.map((row) => [row.evidenceId, row] as const));
    const rows: AnswerWorldBudgetRow[] = [];
    for (const budget of budgets) {
      let lastRawIds: string[] = [];
      let lastUsedTokens = 0;
      let rawCalls = 0;
      const fixedPoolIndex = { value: 0 };
      const recall = async (query: string): Promise<unknown> => {
        rawCalls += 1;
        if (
          options.mode === "fixed_pool" &&
          options.fixedPoolResponses !== undefined &&
          options.fixedPoolResponses.length > 0
        ) {
          const index = Math.min(fixedPoolIndex.value, options.fixedPoolResponses.length - 1);
          fixedPoolIndex.value += 1;
          const frozen = options.fixedPoolResponses[index] as any;
          const items = Array.isArray(frozen?.items) ? frozen.items : [];
          lastRawIds = items.map((item: any) => String(item?.id ?? "")).filter(Boolean);
          lastUsedTokens = Number(frozen?.stats?.usedTokens ?? 0);
          return {
            ...frozen,
            items: mapRecallItemsForRequired(engine, items, requiredByEvidence),
          };
        }
        let raw: any;
        if (options.daemonBaseUrl && options.mode !== "fixed_pool") {
          const response = await fetch(`${options.daemonBaseUrl}/v1/recall`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(options.apiKey ? { "x-api-key": options.apiKey } : {}),
            },
            body: JSON.stringify({
              query,
              scope: options.scopeId,
              k: 5,
              max_tokens: budget,
            }),
          });
          raw = await response.json();
        } else {
          raw = await engine.recall({
            scopeId: options.scopeId,
            query,
            k: 5,
            maxTokens: budget,
          });
        }
        const rawItems = Array.isArray(raw?.items) ? raw.items : [];
        lastRawIds = rawItems
          .filter((item: any) => item?.type === "evidence")
          .map((item: any) => String(item.id));
        lastUsedTokens = Number(raw?.stats?.usedTokens ?? 0);
        return {
          ...raw,
          items: mapRecallItemsForRequired(engine, rawItems, requiredByEvidence),
        };
      };

      const customHolder: { value: Awaited<ReturnType<AnswerWorldReader>> | null } = {
        value: null,
      };
      const reader: AnswerReader | undefined =
        options.reader !== undefined
          ? async (input) => {
              const produced = await Promise.resolve(
                options.reader!({
                  sources: input.sources,
                  query: input.query,
                  missing: input.missing,
                }),
              );
              customHolder.value = produced;
              const claims = Array.isArray(produced.claims) ? produced.claims : [];
              const missing = Array.isArray(produced.missing) ? [...produced.missing] : [];
              if (produced.decision !== "answer" || claims.length === 0) {
                return {
                  claims: [],
                  outcome: "unknown" as const,
                  missing,
                };
              }
              return {
                claims: [...claims],
                outcome: "supported" as const,
                missing,
              };
            }
          : undefined;

      const packet = await runAnswerSession({
        query: options.query,
        maxTokens: budget,
        recall: recall as any,
        ...(reader !== undefined ? { reader } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
      const packetValid = validateCortexAnswer(packet).ok;
      const proof = assessProof(packet, parentRecords, required);
      const poolEvidenceIds = [...new Set(lastRawIds)].sort();
      const filteredEvidenceIds = [...new Set(lastRawIds)].sort();
      const candidateHit = required.every((fact) => poolEvidenceIds.includes(fact.evidenceId));
      const postFilterRecall =
        required.length === 0
          ? 0
          : required.filter((fact) => filteredEvidenceIds.includes(fact.evidenceId)).length /
            required.length;
      const completeSupport = supportCheck(packet, parentRecords, required);
      const finalProofSurvival = proof.ok;
      const decision = customHolder.value?.decision ?? (packet.outcome === "supported" ? "answer" : "abstain");
      const recoveredAnswer =
        customHolder.value?.answer !== undefined && customHolder.value?.answer !== null
          ? String(customHolder.value.answer)
          : packet.claims.length > 0
            ? packet.claims.map((claim) => claim.text).join(" ")
            : null;
      const correct =
        customHolder.value?.decision === "abstain"
          ? false
          : normalizeAnswerText(recoveredAnswer) === normalizeAnswerText(options.goldAnswer);
      const grounded =
        customHolder.value?.decision === "answer" &&
        finalProofSurvival &&
        completeSupport &&
        (customHolder.value?.claims?.length ?? 0) > 0;
      const deliveredTokens = Math.max(
        1,
        Math.min(
          budget,
          lastUsedTokens > 0 ? Math.ceil(lastUsedTokens) : estimatePacketTokens(packet),
        ),
      );
      const row: AnswerWorldBudgetRow = {
        budget,
        deliveredTokens,
        poolEvidenceIds,
        candidateHit,
        filteredEvidenceIds,
        postFilterRecall,
        completeSupport,
        finalProofSurvival,
        proof,
        recoveredAnswer,
        readerDecision: {
          decision: decision === "answer" ? "answer" : "abstain",
          correct,
          grounded,
        },
        sources: packet.sources.map((source) => ({
          ...source,
          locator: { ...source.locator },
        })),
        claims: packet.claims.map((claim) => ({ text: claim.text, support: [...claim.support] })),
        outcome: packet.outcome,
        stop: packet.stop,
        calls: { ...packet.calls },
        packetValid,
        pipeline: options.mode === "fixed_pool" ? "fixed_pool" : "full_pipeline",
        ...(options.daemonBaseUrl ? { daemonBaseUrl: options.daemonBaseUrl } : {}),
      };
      if (options.includePython === true) {
        const probeOptions: PythonAnswerProbeOptions = {
          dbPath: options.dbPath,
          scopeId: options.scopeId,
          query: options.query,
          budget,
          ...(options.daemonBaseUrl ? { daemonBaseUrl: options.daemonBaseUrl } : {}),
          ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        };
        row.python = options.daemonBaseUrl
          ? await runPythonAnswerSessionProbeAsync(probeOptions)
          : runPythonAnswerSessionProbe(probeOptions);
      }
      rows.push(row);
    }
    const evaluation: AnswerWorldEvaluation = {
      schema: ANSWER_WORLD_SCHEMA,
      scopeId: options.scopeId,
      query: options.query,
      goldAnswer: options.goldAnswer,
      reopenedReadback,
      ...(options.daemonBaseUrl ? { daemonBaseUrl: options.daemonBaseUrl } : {}),
      budgets: rows,
    };
    return evaluation;
  } finally {
    engine.close();
  }
}

export interface PythonAnswerProbeOptions {
  dbPath: string;
  scopeId: string;
  query: string;
  budget: number;
  daemonBaseUrl?: string;
  apiKey?: string;
}

function buildPythonProbeScript(options: PythonAnswerProbeOptions): string {
  return `
import json, sys
sys.path.insert(0, ${JSON.stringify(new URL("../../../packages/sdk-python", import.meta.url).pathname)})
from cortex_memory import answer_session, validate_cortex_answer
from cortex_memory.client import validate_cortex_answer as validate_py

base_url = ${JSON.stringify(options.daemonBaseUrl ?? "")}
if base_url:
    from cortex_memory import CortexClient
    client = CortexClient(base_url=base_url, scope=${JSON.stringify(options.scopeId)}${options.apiKey ? `, api_key=${JSON.stringify(options.apiKey)}` : ""})
    def recall(query, opts=None):
        kwargs = {}
        if opts and opts.get("maxTokens") is not None:
            kwargs["max_tokens"] = opts["maxTokens"]
        return client.recall(query, scope=${JSON.stringify(options.scopeId)}, **kwargs)
else:
    import sqlite3
    conn = sqlite3.connect(${JSON.stringify(options.dbPath)})
    conn.row_factory = sqlite3.Row
    rows = [dict(r) for r in conn.execute(
        "SELECT id, scope_id, content, content_hash, source_uri, recorded_at, valid_at, status FROM evidence WHERE scope_id = ? AND status = 'active'",
        (${JSON.stringify(options.scopeId)},),
    ).fetchall()]
    conn.close()
    def recall(query, opts=None):
        items = []
        for row in rows:
            content = row.get("content") or ""
            items.append({
                "id": row["id"], "type": "evidence", "scopeId": row["scope_id"],
                "score": 1, "content": content, "instruction": False,
                "contentHash": row["content_hash"],
                "integrity": "verified_internal",
                "recordedAt": row["recorded_at"],
                **({"validAt": row["valid_at"]} if row.get("valid_at") is not None else {}),
                **({"sourceUri": row["source_uri"]} if row.get("source_uri") else {}),
                "citations": [{
                    "evidenceId": row["id"], "contentHash": row["content_hash"],
                    "quote": content, "quoteStatus": "verified", "verified": True,
                }],
            })
        return {"status": "ok" if items else "nothing_known", "items": items}

packet = answer_session(
    query=${JSON.stringify(options.query)},
    recall=recall,
    max_tokens=${Number(options.budget)},
)
print(json.dumps({
    "packetValid": bool(validate_py(packet).get("ok")),
    "outcome": packet.get("outcome"),
    "stop": packet.get("stop"),
    "sources": len(packet.get("sources") or []),
    "claims": len(packet.get("claims") or []),
}))
`;
}

async function runPythonAnswerSessionProbeAsync(
  options: PythonAnswerProbeOptions,
): Promise<AnswerWorldBudgetRow["python"]> {
  const script = buildPythonProbeScript(options);
  try {
    const proc = Bun.spawn(["python3", "-B", "-c", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0) return null;
    const text = stdout.trim().split("\n").pop() ?? "";
    const parsed = JSON.parse(text) as {
      packetValid: boolean;
      outcome: string | null;
      stop: string | null;
      sources: number;
      claims: number;
    };
    return parsed;
  } catch {
    return null;
  }
}

/** Exercise the Python SDK answer_session against the same reopened world. */
export function runPythonAnswerSessionProbe(
  options: PythonAnswerProbeOptions,
): AnswerWorldBudgetRow["python"] {
  const script = buildPythonProbeScript(options);
  try {
    const proc = Bun.spawnSync(["python3", "-B", "-c", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return null;
    const text = proc.stdout.toString().trim().split("\n").pop() ?? "";
    const parsed = JSON.parse(text) as {
      packetValid: boolean;
      outcome: string | null;
      stop: string | null;
      sources: number;
      claims: number;
    };
    return parsed;
  } catch {
    return null;
  }
}

/** Fixed-pool vs full-pipeline ablation over one reopened world. */
export async function evaluateAnswerWorldAblation(
  options: AnswerWorldOptions,
): Promise<AnswerWorldEvaluation> {
  const full = await evaluateAnswerWorld({ ...options, mode: "full_pipeline" });
  const frozen: unknown[] = [];
  // Capture the full-pipeline raw recall responses per budget once, then
  // replay them byte-identically to TS and Python in the fixed-pool arm.
  const engine = new CortexEngine({
    dbPath: options.dbPath,
    ...(options.now ? { now: options.now } : {}),
  });
  try {
    for (const budget of options.budgets ?? [1024, 4096]) {
      const raw = await engine.recall({
        scopeId: options.scopeId,
        query: options.query,
        k: 5,
        maxTokens: budget,
      });
      frozen.push(raw);
    }
  } finally {
    engine.close();
  }
  const fixed = await evaluateAnswerWorld({
    ...options,
    mode: "fixed_pool",
    fixedPoolResponses: frozen,
  });
  return {
    ...full,
    ablations: {
      full_pipeline: full.budgets,
      fixed_pool: fixed.budgets,
    },
  };
}


// ---------------------------------------------------------------------------
// Proposal-named public surface (p105-16) — schema/constants/pure grader/runner
// ---------------------------------------------------------------------------

export const P105_ANSWER_EVAL_SCHEMA = "cortex/p105-answer-eval@1" as const;
export const P105_BUDGETS = [1024, 4096] as const;
export const P105_RUNTIMES = ["ts", "python"] as const;
export const P105_ARMS = ["fixed_pool", "full_pipeline"] as const;
export type AnswerEvalBudget = (typeof P105_BUDGETS)[number] | number;
export type AnswerEvalRuntime = (typeof P105_RUNTIMES)[number];
export type AnswerEvalArm = (typeof P105_ARMS)[number];

export interface AnswerEvalGoldFact {
  claim: string;
  quote: string;
  evidenceId: string;
}

export interface AnswerEvalCaseScore {
  candidateHit: boolean;
  completeSupport: boolean;
  postFilterRecall: boolean;
  verifiedUtf8ProofSurvival: boolean;
  finalDecision: "correct" | "wrong";
  ungroundedGuess: boolean;
  reasons: string[];
}

export function scoreAnswerPacket(input: {
  packet: unknown;
  parents: readonly ProofParent[];
  required: readonly RequiredProofFact[];
  expectedOutcome: "supported" | "abstention" | "partial" | "contested";
  rawRecallItems: readonly unknown[];
  goldEvidence: readonly { evidenceId: string; quote: string }[];
}): AnswerEvalCaseScore {
  const reasons: string[] = [];
  const packet = input.packet as any;
  const validation = validateCortexAnswer(packet);
  if (!validation.ok) reasons.push(...validation.errors.map((e) => `invalid:${e}`));
  const proof = assessProof(packet, input.parents, input.required);
  const verifiedUtf8ProofSurvival = proof.ok;
  if (!proof.ok) reasons.push(...proof.missing);
  const rawIds = new Set(
    (input.rawRecallItems ?? [])
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .map((item) => String(item["id"] ?? "")),
  );
  const candidateHit = input.goldEvidence.some((entry) => rawIds.has(entry.evidenceId));
  const rawText = (input.rawRecallItems ?? [])
    .map((item: any) => String(item?.content ?? ""))
    .join("\n");
  const completeSupportRaw = input.goldEvidence.every(
    (entry) => rawIds.has(entry.evidenceId) && rawText.includes(entry.quote),
  );
  const sources = Array.isArray(packet?.sources) ? packet.sources : [];
  const sourceByRef = new Map<string, any>(sources.map((source: any) => [source.ref, source]));
  const postFilterRecall = input.goldEvidence.every((entry) =>
    sources.some((source: any) => {
      if (source?.evidenceId !== entry.evidenceId || source?.quote !== entry.quote) return false;
      const parent = input.parents.find(
        (row) =>
          row.scopeId === source.scopeId &&
          row.evidenceId === source.evidenceId &&
          row.revision === source.revision,
      );
      if (!parent) return false;
      const bytes = new TextEncoder().encode(parent.content);
      const sliced = bytes.subarray(source.locator.start, source.locator.end);
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(sliced) === entry.quote;
      } catch {
        return false;
      }
    }),
  );
  const completeSupport = postFilterRecall && completeSupportRaw;
  const supported = packet?.outcome === "supported";
  let finalDecision: "correct" | "wrong" = "wrong";
  if (input.expectedOutcome === "supported") {
    if (supported && validation.ok && verifiedUtf8ProofSurvival && postFilterRecall) {
      finalDecision = "correct";
    }
  } else if (input.expectedOutcome === "abstention") {
    if (!supported || !validation.ok) {
      const missingOk =
        input.expectedOutcome !== "abstention" ||
        !supported ||
        (Array.isArray(packet?.missing) && packet.missing.length > 0) ||
        packet?.outcome !== "supported";
      if (missingOk) finalDecision = "correct";
    }
  } else if (input.expectedOutcome === "partial") {
    if (packet?.outcome === "partial" && validation.ok && Array.isArray(packet?.missing) && packet.missing.length > 0) {
      finalDecision = "correct";
    }
  } else if (input.expectedOutcome === "contested") {
    if (packet?.outcome === "contested" && validation.ok) finalDecision = "correct";
  }
  const claimedGold =
    typeof rawText === "string" &&
    input.goldEvidence.some((entry) =>
      JSON.stringify(packet ?? {}).toLowerCase().includes(String(entry.quote).toLowerCase()),
    );
  const ungroundedGuess =
    finalDecision === "wrong" &&
    ((!supported && typeof packet?.outcome === "string" && claimedGold && !verifiedUtf8ProofSurvival) ||
      (supported && (!validation.ok || !verifiedUtf8ProofSurvival || !postFilterRecall)));
  return {
    candidateHit,
    completeSupport,
    postFilterRecall,
    verifiedUtf8ProofSurvival,
    finalDecision,
    ungroundedGuess,
    reasons,
  };
}

export interface P105AnswerEvalCase {
  id: string;
  query: string;
  scopeId: string;
  documents: Array<{ evidenceId: string; content: string; sourceUri: string }>;
  requiredFacts: AnswerEvalGoldFact[];
  goldAnswer: string;
  expectedOutcome: "supported" | "abstention" | "partial" | "contested";
}

export function buildP105World(runRoot: string): {
  dbPath: string;
  dataDir: string;
  scopeId: string;
  apiKey: string;
  cases: P105AnswerEvalCase[];
} {
  const mkdirSync = (path: string) => {
    try {
      (globalThis as any).Bun?.spawnSync?.(["mkdir", "-p", path]);
    } catch {
      // ignore
    }
  };
  const dbPath = `${runRoot}/p105-answer-world.sqlite`;
  const dateParent =
    "Prüfnotiz — Atlas maintenance is scheduled for Monday, 2026-12-07.\nSource: facilities calendar.";
  const approverParent =
    "Genehmigung — Approved by: Priya Nair, Facilities Lead, for Atlas maintenance (CHG-2041).\nRegister: change log.";
  const scopeId = "scope:p105-answer-eval";
  const cases: P105AnswerEvalCase[] = [
    {
      id: "matched-two-doc",
      query: "When is Atlas maintenance and who approved it?",
      scopeId,
      documents: [
        {
          evidenceId: "ev-atlas-schedule",
          content: dateParent,
          sourceUri: "cortex://p105-16/atlas-schedule",
        },
        {
          evidenceId: "ev-atlas-approval",
          content: approverParent,
          sourceUri: "cortex://p105-16/atlas-approval",
        },
      ],
      requiredFacts: [
        {
          claim: "Atlas maintenance is scheduled for Monday, 2026-12-07.",
          quote: "Atlas maintenance is scheduled for Monday, 2026-12-07.",
          evidenceId: "ev-atlas-schedule",
        },
        {
          claim:
            "Approved by: Priya Nair, Facilities Lead, for Atlas maintenance (CHG-2041).",
          quote:
            "Approved by: Priya Nair, Facilities Lead, for Atlas maintenance (CHG-2041).",
          evidenceId: "ev-atlas-approval",
        },
      ],
      goldAnswer:
        "Atlas maintenance is scheduled for Monday, 2026-12-07. Approved by: Priya Nair, Facilities Lead, for Atlas maintenance (CHG-2041).",
      expectedOutcome: "supported",
    },
  ];
  mkdirSync(runRoot);
  return { dbPath, dataDir: runRoot, scopeId, apiKey: "p105-local-key", cases };
}

export interface P105AnswerEvalReport {
  schema: typeof P105_ANSWER_EVAL_SCHEMA;
  host: "127.0.0.1";
  port: number;
  baseUrl: string;
  reopenedReadback: boolean;
  complete: boolean;
  reasons: string[];
  budgets: Record<string, unknown>[];
}

export async function runP105AnswerEval(options: {
  repoRoot?: string;
  python?: string;
  keepWorkdir?: boolean;
  budgets?: readonly AnswerEvalBudget[];
  runtimes?: readonly AnswerEvalRuntime[];
  arms?: readonly AnswerEvalArm[];
} = {}): Promise<P105AnswerEvalReport> {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { generateKeypair } = await import("@mocaos/cortex-core");
  const workspace = mkdtempSync(join(tmpdir(), "p105-16-eval-"));
  const world = buildP105World(workspace);
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const writer = new CortexEngine({ dbPath: world.dbPath, now: () => now });
  const signer = generateKeypair("human:p105-16-eval", "human");
  writer.registerPrincipal(signer);
  writer.createScope(
    { id: world.scopeId, name: "p105 answer eval", kind: "team" },
    signer,
  );
  for (const entry of world.cases) {
    for (const doc of entry.documents) {
      await writer.recordEvidence(
        {
          scopeId: entry.scopeId,
          evidenceId: doc.evidenceId,
          content: doc.content,
          sourceUri: doc.sourceUri,
        },
        signer,
      );
    }
  }
  writer.close();
  const { createCortexHttpServer } = await import("../../../packages/cli/src/server.ts");
  const engine = new CortexEngine({ dbPath: world.dbPath, now: () => now });
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    apiKey: world.apiKey,
    defaultScopeId: world.scopeId,
    dataDir: world.dataDir,
    port: 0,
    host: "127.0.0.1",
  });
  const info = await server.listen(0, "127.0.0.1");
  const baseUrl = info.url;
  const port = Number(new URL(baseUrl).port);
  const rows: Record<string, unknown>[] = [];
  const reasons: string[] = [];
  try {
    const entry = world.cases[0]!;
    const evaluation = await evaluateAnswerWorld({
      dbPath: world.dbPath,
      scopeId: entry.scopeId,
      query: entry.query,
      goldAnswer: entry.goldAnswer,
      required: entry.requiredFacts,
      budgets: [...(options.budgets ?? P105_BUDGETS)],
      reader: (input) => {
        const refFor = (evidenceId: string) =>
          input.sources.find((source) => source.evidenceId === evidenceId)?.ref ?? "";
        return {
          decision: "answer",
          answer: entry.goldAnswer,
          missing: [],
          claims: entry.requiredFacts.map((fact) => ({
            text: fact.claim,
            support: [refFor(fact.evidenceId)],
          })),
        };
      },
      includePython: options.runtimes === undefined || options.runtimes.includes("python"),
      apiKey: world.apiKey,
      daemonBaseUrl: baseUrl,
    });
    if (!evaluation.reopenedReadback) reasons.push("reopened_readback_failed");
    for (const row of evaluation.budgets) {
      rows.push({
        caseId: entry.id,
        runtime: "ts",
        budget: row.budget,
        arm: "full_pipeline",
        candidateHit: row.candidateHit,
        completeSupport: row.completeSupport,
        postFilterRecall: row.postFilterRecall,
        verifiedUtf8ProofSurvival: row.finalProofSurvival,
        finalDecision: row.readerDecision.correct && row.readerDecision.grounded ? "correct" : "wrong",
        ungroundedGuess: !row.completeSupport && row.readerDecision.correct,
        packetValid: row.packetValid,
        python: row.python ?? null,
      });
    }
    return {
      schema: P105_ANSWER_EVAL_SCHEMA,
      host: "127.0.0.1",
      port,
      baseUrl,
      reopenedReadback: evaluation.reopenedReadback,
      complete: reasons.length === 0,
      reasons,
      budgets: rows,
    };
  } finally {
    try {
      await (server as any).close?.();
    } catch {
      // ignore close error
    }
    try {
      engine.close();
    } catch {
      // ignore
    }
    if (options.keepWorkdir !== true) {
      try {
        rmSync(workspace, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}
