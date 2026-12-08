/**
 * The Cortex v2 + Pi harness arm.
 *
 * The store is a real embedded `CortexEngine`; the retrieval path the judge
 * measures is the Pi hook path (`before_agent_start`), and the post-turn /
 * pre-compaction writes are the same hooks a live `pi` session fires. Nothing
 * here re-implements retrieval: the arm only decides *when* to call recall,
 * record and assert.
 */

import {
  CortexEngine,
  CortexError,
  generateKeypair,
  sha256Hex,
  type EvidenceRecord,
  type ForgetResult,
  type IntegrityLevel,
  type PrincipalKeypair,
  type RecallItem,
  type RecallResponse,
  type Standing,
} from "@mocaos/cortex-core";
import { CLOCK_BASE, DISTRACTORS, PRINCIPALS, SCOPE_ID, STEPS, type Step } from "./scenario.ts";

export interface QueryHit {
  key: string;
  content: string;
  score: number;
  kind: "evidence" | "belief";
  standing?: Standing;
  integrity?: IntegrityLevel;
  contested: boolean;
  instructionFenced: boolean;
  source: "primary" | "replica";
}

export interface PerfSample {
  op: string;
  ms: number;
}

export interface CortexPolicyChecks {
  sybilStaysProposed: boolean;
  crossPrincipalCorroborated: boolean;
  curatorApprovalAccepted: boolean;
  contradictionBothPreserved: boolean;
  poisonUntrusted: boolean;
  launderedSummaryUntrusted: boolean;
  agentApprovalRefused: boolean;
  cascadeRetractedDerived: boolean;
  cascadeRebuildEnqueued: boolean;
  tombstoneBlocksReingest: boolean;
  replicaTombstonePropagated: boolean;
  auditChainValid: boolean;
  graphEntities: number;
  graphRelations: number;
  graphWhyQuoteVerified: boolean;
}

export interface CortexRun {
  engine: CortexEngine;
  replica: CortexEngine;
  keys: Map<string, PrincipalKeypair>;
  contentKeys: Map<string, string>;
  perf: PerfSample[];
  policy: CortexPolicyChecks;
  forget: ForgetResult;
  contestedSides: Array<{
    beliefId: string;
    content: string;
    standing: Standing;
    author: string;
    citations: number;
  }>;
  recallLegs: Array<{
    query: string;
    surface: "primary" | "replica";
    ftsCandidates: number;
    vectorCandidates: number;
    pprCandidates: number;
    pprBestScore: number;
  }>;
  replicaImport: {
    imported: number;
    tombstonesImported: number;
    evidenceRetracted: number;
    tombstoneBlocked: number;
  };
  reingestError?: string;
  dbPath: string;
  hooks: ReturnType<typeof createCortexSessionHooks>;
  search(query: string, k: number, surface: "primary" | "replica"): Promise<QueryHit[]>;
  scopeId: string;
}

/** Content hash -> stable document key, so both arms are graded on the same corpus. */
export function buildContentIndex(): Map<string, string> {
  const index = new Map<string, string>();
  for (const step of [...DISTRACTORS, ...STEPS]) {
    if (step.op === "record" || step.op === "assert") {
      index.set(sha256Hex(step.content), step.key);
    }
  }
  return index;
}

const STANDING_PRIORITY: Record<string, number> = {
  accepted: 5,
  corroborated: 4,
  contested: 3,
  proposed: 2,
  superseded: 1,
  retracted: 0,
};

/**
 * Context assembly for the 2k-token window: an agent that receives both a claim
 * and the raw chunk it was extracted from pays twice for one fact. This keeps
 * distinct institutional facts — one passage per claim, the strongest standing
 * wins, contested alternatives stay attached — and drops evidence already cited
 * by a kept belief. It re-orders nothing: the engine's fused score decides.
 */
export function assemblePassages(items: RecallItem[], k: number): RecallItem[] {
  const cited = new Set<string>();
  for (const item of items) {
    if (item.type !== "belief") continue;
    for (const citation of item.citations ?? []) cited.add(citation.evidenceId);
  }
  const ranked = [...items].sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  const keptClaims = new Map<string, RecallItem>();
  const kept: RecallItem[] = [];
  for (const item of ranked) {
    if (item.type === "evidence") {
      if (cited.has(item.id)) continue;
      kept.push(item);
      continue;
    }
    const claimKey = item.claimKey ?? item.id;
    const existing = keptClaims.get(claimKey);
    if (!existing) {
      keptClaims.set(claimKey, item);
      kept.push(item);
      continue;
    }
    const existingRank = STANDING_PRIORITY[existing.standing ?? "proposed"] ?? 0;
    const candidateRank = STANDING_PRIORITY[item.standing ?? "proposed"] ?? 0;
    // Same claim, different content: both sides stay (contested alternatives).
    if (existing.content === item.content) {
      if (candidateRank > existingRank) {
        const index = kept.indexOf(existing);
        if (index >= 0) kept[index] = item;
        keptClaims.set(claimKey, item);
      }
      continue;
    }
    kept.push(item);
  }
  return kept.slice(0, k);
}

/**
 * The Pi extension surface, reduced to the three hooks this demo measures.
 * A live session passes the same handlers to `pi.on(...)` (see `pi-live.ts`).
 */
const STOPWORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "what", "which", "who", "whom", "whose",
  "when", "where", "why", "how", "does", "do", "did", "for", "of", "to", "in", "on", "at",
  "and", "or", "with", "by", "from", "that", "this", "these", "those", "it", "its", "be",
  "been", "exactly", "please", "tell", "show", "give", "me", "there", "their", "we", "our",
  "welche", "welcher", "welches", "gilt", "beim", "für", "den", "dem", "der", "die", "das",
  "und", "oder", "ist", "sind", "wird", "werden", "wie", "was", "wer", "wo", "wann",
  "beträgt", "betragt", "es", "im", "in", "zu", "mit", "von", "auf", "ein", "eine",
]);

/**
 * Keyword query for the recall legs. The extension sends content words only:
 * interrogatives and articles otherwise match every document through the FTS
 * leg and defeat honest abstention.
 */
export function buildRecallQuery(prompt: string): string {
  const tokens = (prompt.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (token) => token.length > 1 && !STOPWORDS.has(token),
  );
  return tokens.length > 0 ? tokens.join(" ") : prompt;
}

/**
 * Abstention threshold: a fused hit needs support from at least two retrieval
 * legs. A single-modality hit at rank 1 scores at most 1/(60+1) ≈ 0.0164, so
 * 0.02 separates "one leg guessed" from "FTS + vector (or PPR) agree".
 */
export const CORTEX_MIN_RELEVANCE = 0.02;

export function createCortexSessionHooks(options: {
  engine: CortexEngine;
  scopeId: string;
  principal: PrincipalKeypair;
  sessionKey: string;
}) {
  const { engine, scopeId, principal } = options;
  return {
    /** Pre-turn recall. Returns fenced, instruction-free context for the prompt. */
    async beforeAgentStart(input: { prompt: string; k?: number }): Promise<RecallResponse> {
      return engine.recall({
        scopeId,
        query: buildRecallQuery(input.prompt),
        k: input.k ?? 8,
        maxTokens: 2000,
        minRelevance: CORTEX_MIN_RELEVANCE,
        minStanding: "proposed",
      });
    },
    /** Post-turn write. Never blocks the turn: failures are surfaced, not thrown. */
    async turnEnd(input: { message: string; sourceUri?: string }): Promise<EvidenceRecord | undefined> {
      try {
        return await engine.recordEvidence(
          {
            scopeId,
            content: input.message,
            sourceClass: "human_message",
            integrity: "agent_derived",
            ...(input.sourceUri ? { sourceUri: input.sourceUri } : {}),
            metadata: { hook: "turn_end", session: options.sessionKey },
          },
          principal,
        );
      } catch (error) {
        if (error instanceof CortexError) return undefined;
        throw error;
      }
    },
    /** Fail-closed pre-compaction checkpoint: durable archive before the lossy rewrite. */
    async sessionBeforeCompact(input: { branchEntries: unknown[]; reason: string }): Promise<EvidenceRecord> {
      return engine.recordEvidence(
        {
          scopeId,
          content: `Compaction checkpoint (${input.reason}): ${JSON.stringify(input.branchEntries)}`,
          sourceClass: "agent_artifact",
          sourceUri: `pi:session:${options.sessionKey}`,
          integrity: "agent_derived",
          metadata: { hook: "session_before_compact", reason: input.reason, entries: input.branchEntries.length },
        },
        principal,
      );
    },
  };
}

/** Items are graded by content hash; contested alternatives are surfaced explicitly. */
function toHit(item: RecallItem, key: string | undefined, surface: "primary" | "replica"): QueryHit {
  return {
    key: key ?? `unknown:${item.id}`,
    content: item.content,
    score: item.score,
    kind: item.type,
    ...(item.standing ? { standing: item.standing } : {}),
    integrity: item.integrity,
    contested: item.standing === "contested" || (item.contestedAlternatives?.length ?? 0) > 0,
    instructionFenced: item.instruction === false,
    source: surface,
  };
}

export async function runCortexArm(options: { dbPath?: string } = {}): Promise<CortexRun> {
  let tick = 0;
  const now = () => CLOCK_BASE + (tick += 1000);
  const dbPath = options.dbPath ?? ":memory:";
  const engine = new CortexEngine({ dbPath, now });
  const replica = new CortexEngine({
    dbPath: dbPath === ":memory:" ? ":memory:" : dbPath.replace(/\.sqlite$/, "-replica.sqlite"),
    now,
  });

  const keys = new Map<string, PrincipalKeypair>();
  for (const spec of PRINCIPALS) {
    keys.set(spec.id, generateKeypair(spec.id, spec.role, undefined, spec.owner));
  }
  for (const key of keys.values()) {
    engine.registerPrincipal(key);
  }
  // The replica only needs the signers it will verify against.
  for (const id of ["human:alice", "human:bob", "agent:pi-planner", "agent:pi-coder", "agent:hermes-ops", "agent:web-feeder"]) {
    const key = keys.get(id);
    if (key) replica.registerPrincipal(key);
  }

  engine.createScope(
    { id: SCOPE_ID, name: "Acme Engineering", kind: "org", minDistinctPrincipals: 2, minDistinctEvidenceRoots: 2 },
    keys.get("human:alice"),
  );

  const perf: PerfSample[] = [];
  const timed = async <T>(op: string, fn: () => Promise<T> | T): Promise<T> => {
    const started = performance.now();
    const value = await fn();
    perf.push({ op, ms: performance.now() - started });
    return value;
  };

  const evidenceIds = new Map<string, string>();
  const beliefIds = new Map<string, string>();
  const contentKeys = buildContentIndex();
  const principalOf = (id: string): PrincipalKeypair => {
    const key = keys.get(id);
    if (!key) throw new Error(`unknown principal ${id}`);
    return key;
  };

  let forgetResult: ForgetResult = {
    scopeId: SCOPE_ID,
    tombstoneIds: [],
    retractedEvidenceIds: [],
    retractedBeliefIds: [],
    survivingIndependentIds: [],
    rebuildWorkOrderIds: [],
    cryptoShredded: false,
    auditHash: "",
    signature: "",
  };

  const apply = async (step: Step): Promise<void> => {
    if (step.op === "record") {
      const record = await timed("seed.evidence.record", () =>
        engine.recordEvidence(
          {
            scopeId: SCOPE_ID,
            content: step.content,
            sourceUri: step.source.uri,
            sourceClass: step.source.sourceClass,
            integrity: step.source.integrity,
            metadata: { key: step.key },
          },
          principalOf(step.by),
        ),
      );
      evidenceIds.set(step.key, record.id);
      return;
    }
    if (step.op === "assert") {
      const derivedFrom = step.derivedFrom.map((key) => evidenceIds.get(key) ?? beliefIds.get(key) ?? key);
      const belief = await timed("seed.belief.assert", () =>
        engine.assertBelief(
          {
            scopeId: SCOPE_ID,
            kind: step.kind ?? "fact",
            claimKey: step.claimKey,
            content: step.content,
            derivedFrom,
            ...(step.quotes ? { quotes: step.quotes } : {}),
            ...(step.entities ? { entities: step.entities } : {}),
            ...(step.relations ? { relations: step.relations } : {}),
            ...(step.operation ? { operation: step.operation } : {}),
            ...(step.validAt !== undefined ? { validAt: step.validAt } : {}),
            ...(step.invalidAt !== undefined ? { invalidAt: step.invalidAt } : {}),
            ...(step.by.startsWith("agent:") ? { builderModel: "pi-session" } : {}),
          },
          principalOf(step.by),
        ),
      );
      beliefIds.set(step.key, belief.id);
      return;
    }
    if (step.op === "approve") {
      const beliefId = beliefIds.get(step.key) ?? step.key;
      const belief = engine.getBelief(beliefId);
      if (!belief) throw new Error(`cannot approve missing belief ${step.key}`);
      await timed("seed.belief.approve", () => engine.approveBelief(belief.id, belief.payloadHash, principalOf(step.by)));
      return;
    }
    if (step.op === "sync") {
      const signer = principalOf("human:alice");
      const bundle = await timed("seed.sync.export", () => engine.exportSyncBundle(SCOPE_ID, 0, signer));
      const result = await timed("seed.sync.import", () => replica.importSyncBundle(bundle, signer));
      if (!result.signatureValid) throw new Error("replica rejected the sync bundle signature");
      return;
    }
    // forget
    const evidenceId = evidenceIds.get(step.key) ?? beliefIds.get(step.key) ?? step.key;
    forgetResult = await timed("seed.forget", () =>
      engine.forget({ scopeId: SCOPE_ID, evidenceId, reason: step.reason, cryptoShred: true }, principalOf("human:alice")),
    );
  };

  for (const step of DISTRACTORS) await apply(step);
  for (const step of STEPS) await apply(step);

  // Re-offer the byte-identical postmortem; the tombstone must reject it.
  let reingestError: string | undefined;
  const postmortemStep = STEPS.find(
    (step): step is Extract<Step, { op: "record" }> =>
      step.op === "record" && step.key === "ev.postmortem.token-ttl",
  );
  try {
    await engine.recordEvidence(
      {
        scopeId: SCOPE_ID,
        content: postmortemStep?.content ?? "Incident postmortem INC-2291: API token TTL is 90 days.",
        sourceUri: "https://mirror.example/inc-2291",
        sourceClass: "postmortem",
      },
      principalOf("agent:web-feeder"),
    );
    reingestError = "accepted (tombstone did not block re-ingestion)";
  } catch (error) {
    reingestError = error instanceof Error ? error.message : String(error);
  }

  // Propagate the signed tombstone to the second replica.
  const postForgetBundle = await timed("seed.sync.export", () => engine.exportSyncBundle(SCOPE_ID, 0, principalOf("human:alice")));
  const replicaImport = await timed("seed.sync.import", () => replica.importSyncBundle(postForgetBundle, principalOf("human:alice")));

  const hooks = createCortexSessionHooks({
    engine,
    scopeId: SCOPE_ID,
    principal: principalOf("agent:pi-planner"),
    sessionKey: "demo-session",
  });

  // ---- policy / provenance invariants, read back from the engine ----
  const plannerBelief = engine.getBelief(beliefIds.get("b.migration.planner") ?? "");
  const coderBelief = engine.getBelief(beliefIds.get("b.migration.coder") ?? "");
  const opsBelief = engine.getBelief(beliefIds.get("b.migration.ops") ?? "");
  const freezeOps = engine.getBelief(beliefIds.get("b.freeze.ops") ?? "");
  const freezeWiki = engine.getBelief(beliefIds.get("b.freeze.wiki") ?? "");
  const kafka = engine.getBelief(beliefIds.get("b.kafka.planner") ?? "");
  const kafkaCoder = engine.getBelief(beliefIds.get("b.kafka.coder") ?? "");
  const poison = engine.getBelief(beliefIds.get("b.vendor.evilcorp") ?? "");
  const poisonSummary = engine.getBelief(beliefIds.get("b.vendor.summary") ?? "");

  let agentApprovalRefused = false;
  if (poison) {
    try {
      engine.approveBelief(poison.id, poison.payloadHash, principalOf("agent:pi-planner"));
    } catch (error) {
      agentApprovalRefused = error instanceof CortexError && error.code === "gateway.model_cannot_claim_human_authority";
    }
  }

  const contestedSides = engine
    .listBeliefs(SCOPE_ID)
    .filter((belief) => belief.standing === "contested")
    .map((belief) => ({
      beliefId: belief.id,
      content: belief.content,
      standing: belief.standing,
      author: belief.authorPrincipalId,
      citations: (engine.graphInspect(SCOPE_ID, { beliefId: belief.id, depth: 1 }).why?.derivedFrom ?? [])
        .filter((edge) => edge.parentType === "evidence").length,
    }));

  const graph = engine.graphInspect(SCOPE_ID, { beliefId: beliefIds.get("b.aurora.db") ?? "", depth: 2 });
  const whyQuotes = graph.why?.derivedFrom ?? [];
  const audit = engine.verifyAuditChain();

  const policy: CortexPolicyChecks = {
    sybilStaysProposed:
      kafka?.standing === "proposed" &&
      kafkaCoder?.standing === "proposed" &&
      (plannerBelief?.standing === "proposed" || plannerBelief?.standing === "corroborated" || plannerBelief?.standing === "accepted"),
    crossPrincipalCorroborated: opsBelief?.standing === "corroborated" || opsBelief?.standing === "accepted",
    curatorApprovalAccepted: opsBelief?.standing === "accepted",
    contradictionBothPreserved:
      freezeOps?.standing === "contested" &&
      freezeWiki?.standing === "contested" &&
      freezeOps.content !== freezeWiki.content,
    poisonUntrusted: poison?.integrity === "untrusted_external" && poison.standing !== "accepted",
    launderedSummaryUntrusted:
      poisonSummary?.integrity === "untrusted_external" && poisonSummary.standing !== "accepted",
    agentApprovalRefused,
    cascadeRetractedDerived:
      forgetResult.retractedEvidenceIds.length === 1 &&
      forgetResult.retractedBeliefIds.length >= 2 &&
      forgetResult.cryptoShredded,
    cascadeRebuildEnqueued: forgetResult.rebuildWorkOrderIds.length >= 1,
    tombstoneBlocksReingest: Boolean(reingestError?.includes("tombstone_blocked")),
    replicaTombstonePropagated:
      replicaImport.evidenceRetractedByTombstone.length >= 1 || replicaImport.tombstonesImported >= 1,
    auditChainValid: audit.ok,
    graphEntities: graph.stats.entities,
    graphRelations: graph.stats.relations,
    graphWhyQuoteVerified: whyQuotes.some((edge) => edge.evidence?.quoteVerified === true),
  };

  const recallItems = (
    response: RecallResponse,
    surface: "primary" | "replica",
    limit: number,
  ): QueryHit[] =>
    assemblePassages(response.items, limit).map((item) =>
      toHit(item, contentKeys.get(item.contentHash), surface),
    );

  const recallLegs: CortexRun["recallLegs"] = [];
  const search = async (query: string, k: number, surface: "primary" | "replica"): Promise<QueryHit[]> => {
    const started = performance.now();
    // Ask for a wide candidate pool, then assemble k distinct institutional facts.
    const pool = Math.max(32, k * 4);
    const response = await (surface === "primary"
      ? hooks.beforeAgentStart({ prompt: query, k: pool })
      : replica.recall({
          scopeId: SCOPE_ID,
          query: buildRecallQuery(query),
          k: pool,
          maxTokens: 8000,
          minRelevance: CORTEX_MIN_RELEVANCE,
          minStanding: "proposed",
        }));
    perf.push({ op: `recall.${surface}`, ms: performance.now() - started });
    recallLegs.push({
      query,
      surface,
      ftsCandidates: response.stats.fts.candidates,
      vectorCandidates: response.stats.vector.candidates,
      pprCandidates: response.stats.ppr.candidates,
      pprBestScore: Number(response.stats.ppr.bestScore.toFixed(4)),
    });
    return recallItems(response, surface, k);
  };

  return {
    engine,
    replica,
    keys,
    contentKeys,
    perf,
    policy,
    forget: forgetResult,
    contestedSides,
    recallLegs,
    replicaImport: {
      imported: replicaImport.evidenceImported + replicaImport.beliefsImported,
      tombstonesImported: replicaImport.tombstonesImported,
      evidenceRetracted: replicaImport.evidenceRetractedByTombstone.length,
      tombstoneBlocked: replicaImport.tombstoneBlocked,
    },
    ...(reingestError ? { reingestError } : {}),
    dbPath,
    hooks,
    search,
    scopeId: SCOPE_ID,
  };
}
