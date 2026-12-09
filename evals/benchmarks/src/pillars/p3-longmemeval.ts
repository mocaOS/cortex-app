/**
 * Pillar 3 — Long-horizon memory & temporal updates (LongMemEval).
 *
 * Real `longmemeval_oracle.json` questions are replayed as a realistic
 * needle-in-a-haystack task: every question is served against a 25-session
 * history assembled from that item's gold sessions plus deterministic
 * cross-item distractor sessions, each signed evidence with its real
 * `haystack_dates` timestamp. Scoring is judge-free at the session level
 * (Evidence Session Recall@5, Session nDCG@10, Answer-Bearing Hit@5, and a
 * latest-vs-superseded freshness check for knowledge updates), plus
 * unanswerable abstention probes that must return `nothing_known`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type RecallResponse,
} from "@mocaos/cortex-core";

import {
  deterministicSplit,
  ndcgAtK,
  recallAtK,
  summarizePillar,
} from "../metrics.ts";
import type {
  BenchmarkRunOptions,
  HardGateReport,
  PillarResult,
  QueryEvaluation,
  SplitName,
} from "../types.ts";
import { buildLiveResources, type LiveEngineResources } from "./p1-multihop.ts";

const ABILITIES = [
  "single-session-user",
  "single-session-assistant",
  "single-session-preference",
  "multi-session",
  "temporal-reasoning",
  "knowledge-update",
] as const;
type Ability = (typeof ABILITIES)[number];

const PER_ABILITY = 20;
const ABSTENTION_PROBES = 20;
const HAYSTACK_SESSIONS = 25;
const SESSION_CHAR_BUDGET = 2_600;
const TURN_CHAR_LIMIT = 700;

interface LmeTurn {
  role?: string;
  content?: string;
  has_answer?: boolean;
}

interface LmeItem {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
  question_date: string;
  haystack_dates: string[];
  haystack_session_ids: string[];
  haystack_sessions: LmeTurn[][];
}

interface PoolSession {
  itemId: string;
  itemQuestion: string;
  sessionId: string;
  dateStr: string;
  validAt: number;
  text: string;
}

interface SelectedItem {
  item: LmeItem;
  ability: Ability;
  index: number;
  split: SplitName;
}

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Parses LongMemEval's `"2023/05/20 (Sat) 02:21"` wall-clock format as UTC. */
function parseHaystackDate(input: string): number | undefined {
  const match = /^(\d{4})\/(\d{2})\/(\d{2}) \([A-Za-z]{3}\) (\d{2}):(\d{2})$/u.exec(input.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (![year, month, day, hour, minute].every((value) => Number.isFinite(value))) {
    return undefined;
  }
  return Date.UTC(year, month - 1, day, hour, minute);
}

function loadItems(cacheDir: string): LmeItem[] {
  const path = join(cacheDir, "longmemeval_oracle.json");
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error(`p3-longmemeval: ${path} must contain a JSON array`);
  }
  const items: LmeItem[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (
      typeof row.question_id !== "string" ||
      typeof row.question_type !== "string" ||
      typeof row.question !== "string" ||
      !Array.isArray(row.haystack_sessions) ||
      !Array.isArray(row.haystack_session_ids) ||
      !Array.isArray(row.haystack_dates)
    ) {
      continue;
    }
    items.push({
      question_id: row.question_id,
      question_type: row.question_type,
      question: row.question,
      answer: typeof row.answer === "string" ? row.answer : "",
      question_date: typeof row.question_date === "string" ? row.question_date : "",
      haystack_dates: row.haystack_dates.filter((v): v is string => typeof v === "string"),
      haystack_session_ids: row.haystack_session_ids.filter(
        (v): v is string => typeof v === "string",
      ),
      haystack_sessions: row.haystack_sessions.filter(Array.isArray) as LmeTurn[][],
    });
  }
  if (items.length === 0) {
    throw new Error(`p3-longmemeval: no usable items in ${path}`);
  }
  return items;
}

function renderSession(turns: LmeTurn[], dateStr: string): string {
  const included = new Set<number>();
  let budget = SESSION_CHAR_BUDGET;
  const lineOf = (turn: LmeTurn): string => {
    const raw = String(turn.content ?? "").replace(/\s+/gu, " ").trim();
    if (raw.length === 0) return "";
    const clipped = raw.length > TURN_CHAR_LIMIT ? `${raw.slice(0, TURN_CHAR_LIMIT)}…` : raw;
    const who = turn.role === "user" ? "User" : "Assistant";
    return `${who}: ${clipped}`;
  };
  for (let i = 0; i < turns.length; i += 1) {
    if (turns[i]?.has_answer) {
      included.add(i);
      budget -= lineOf(turns[i] as LmeTurn).length + 1;
    }
  }
  for (let i = 0; i < turns.length; i += 1) {
    if (included.has(i)) continue;
    const line = lineOf(turns[i] as LmeTurn);
    if (line.length === 0) continue;
    if (line.length > budget) continue;
    included.add(i);
    budget -= line.length + 1;
  }
  const lines: string[] = [`Session ${dateStr}:`];
  for (let i = 0; i < turns.length; i += 1) {
    if (!included.has(i)) continue;
    const line = lineOf(turns[i] as LmeTurn);
    if (line.length > 0) lines.push(line);
  }
  return lines.join("\n");
}

function itemSessions(item: LmeItem): PoolSession[] {
  const sessions: PoolSession[] = [];
  for (let i = 0; i < item.haystack_sessions.length; i += 1) {
    const turns = item.haystack_sessions[i] ?? [];
    const sessionId = item.haystack_session_ids[i] ?? `${item.question_id}:s${i}`;
    const dateStr = item.haystack_dates[i] ?? item.question_date ?? "";
    const validAt =
      parseHaystackDate(dateStr) ?? Date.UTC(2023, 0, 1) + i * 86_400_000;
    sessions.push({
      itemId: item.question_id,
      itemQuestion: item.question,
      sessionId,
      dateStr,
      validAt,
      text: renderSession(turns, dateStr),
    });
  }
  return sessions;
}

function selectItems(items: LmeItem[]): SelectedItem[] {
  const byAbility = new Map<Ability, LmeItem[]>();
  for (const ability of ABILITIES) byAbility.set(ability, []);
  for (const item of items) {
    const ability = item.question_type as Ability;
    const bucket = byAbility.get(ability);
    if (bucket) bucket.push(item);
  }
  const selected: SelectedItem[] = [];
  for (const ability of ABILITIES) {
    const bucket = [...(byAbility.get(ability) ?? [])].sort((a, b) =>
      a.question_id < b.question_id ? -1 : a.question_id > b.question_id ? 1 : 0,
    );
    const count = Math.min(PER_ABILITY, bucket.length);
    const stride = bucket.length > 0 ? bucket.length / count : 1;
    const picked: LmeItem[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < count; i += 1) {
      let cursor = Math.floor(i * stride);
      let guard = 0;
      while (guard < bucket.length && seen.has(bucket[cursor % bucket.length]?.question_id ?? "")) {
        cursor += 1;
        guard += 1;
      }
      const item = bucket[cursor % bucket.length];
      if (!item) continue;
      seen.add(item.question_id);
      picked.push(item);
    }
    picked.forEach((item, index) => {
      selected.push({ item, ability, index, split: deterministicSplit(index) });
    });
  }
  return selected;
}

function buildHaystack(
  item: LmeItem,
  gold: PoolSession[],
  pool: PoolSession[],
): PoolSession[] {
  const rng = mulberry32(fnv1a(`${item.question_id}:haystack`));
  const used = new Set(gold.map((session) => `${session.itemId}|${session.sessionId}`));
  const chosen: PoolSession[] = [];
  const candidates = pool.filter((session) => session.itemId !== item.question_id);
  let guard = candidates.length * 8 + 128;
  while (gold.length + chosen.length < HAYSTACK_SESSIONS && guard > 0) {
    guard -= 1;
    if (candidates.length === 0) break;
    const candidate = candidates[Math.floor(rng() * candidates.length)];
    if (!candidate) continue;
    const key = `${candidate.itemId}|${candidate.sessionId}`;
    if (used.has(key)) continue;
    used.add(key);
    chosen.push(candidate);
  }
  // Deterministic sequential fallback when the random walk stalls.
  for (const candidate of candidates) {
    if (gold.length + chosen.length >= HAYSTACK_SESSIONS) break;
    const key = `${candidate.itemId}|${candidate.sessionId}`;
    if (used.has(key)) continue;
    used.add(key);
    chosen.push(candidate);
  }
  return [...gold, ...chosen].sort(
    (a, b) => a.validAt - b.validAt || (a.sessionId < b.sessionId ? -1 : 1),
  );
}

const ABSENT_WORDS = [
  "quorbex",
  "zyntara",
  "vellmora",
  "threxil",
  "naxilune",
  "brimquell",
  "vorlath",
  "kymberis",
  "drexlune",
  "sablequill",
  "morvex",
  "talquira",
  "ferronix",
  "ulyndra",
  "cassivar",
  "pelmoth",
  "orinthia",
  "vexmara",
  "durnwald",
  "silquora",
  "athrexia",
  "vornskell",
  "zumbrath",
  "elyndor",
  "krastovia",
  "nurvane",
  "ophelion",
  "pyxandra",
  "rondival",
  "tessaly",
  "ulveth",
  "wyrmholt",
  "xanthuri",
  "yeldrin",
  "zorvanth",
  "amberquell",
  "blizzara",
  "cindermoth",
  "duskvale",
  "emberlyn",
  "frostmere",
  "glimmerax",
  "harrowfen",
  "ironquill",
  "jadevorn",
  "kestrelune",
  "lumenvale",
  "mistralor",
];

function absentProbeQuery(seed: number, haystackText: string): string {
  const rng = mulberry32(seed);
  const words: string[] = [];
  let guard = 0;
  while (words.length < 4 && guard < 200) {
    guard += 1;
    const word = ABSENT_WORDS[Math.floor(rng() * ABSENT_WORDS.length)];
    if (!word || words.includes(word)) continue;
    if (haystackText.includes(word)) continue;
    words.push(word);
  }
  if (words.length < 4) {
    words.push(`zzq${(seed >>> 0).toString(36)}`);
  }
  return `${words.join(" ")}?`;
}

async function runAbstentionProbe(
  options: BenchmarkRunOptions,
  probeIndex: number,
  baseItem: LmeItem,
  pool: PoolSession[],
  resources: LiveEngineResources,
): Promise<QueryEvaluation> {
  const startedAt = performance.now();
  const split = deterministicSplit(probeIndex);
  const engine = new CortexEngine({
    embedder: resources.embedder,
    ...(resources.reranker ? { reranker: resources.reranker } : {}),
  });
  const human = generateKeypair(`human:p3-abstention-${probeIndex}`, "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { id: `scope:p3-abstention-${probeIndex}`, name: "P3 abstention probe", kind: "team" },
    human,
  ).id;
  try {
    const gold = itemSessions(baseItem);
    const sessions = buildHaystack(baseItem, gold, pool);
    await resources.warm(sessions.map((session) => session.text));
    for (const session of sessions) {
      await engine.recordEvidence(
        {
          scopeId,
          content: session.text,
          sourceClass: "longmemeval.session",
          validAt: session.validAt,
          metadata: {
            itemId: session.itemId,
            sessionId: session.sessionId,
            dateStr: session.dateStr,
          },
        },
        human,
      );
    }
    const haystackText = sessions.map((session) => session.text.toLowerCase()).join("\n");
    const query = absentProbeQuery(fnv1a(`abstention:${probeIndex}`), haystackText);
    const response: RecallResponse = await engine.recall({
      scopeId,
      query,
      k: 10,
      maxTokens: 4_000,
    });
    const abstained = response.status === "nothing_known";
    const audit = engine.verifyAuditChain();
    return {
      id: `p3:lme:abstention:${split}:${String(probeIndex).padStart(3, "0")}`,
      pillar: "p3_longmemeval",
      subsuite: "abstention",
      split,
      score: abstained ? 1 : 0,
      passed: abstained,
      metrics: { abstained: abstained ? 1 : 0, auditOk: audit.ok ? 1 : 0 },
      latencyMs: performance.now() - startedAt,
      ...(abstained ? {} : { failureMode: "abstention_leak" }),
    };
  } finally {
    engine.close();
  }
}

async function runMemoryItem(
  options: BenchmarkRunOptions,
  selected: SelectedItem,
  pool: PoolSession[],
  resources: LiveEngineResources,
): Promise<{ evaluation: QueryEvaluation; auditOk: boolean }> {
  const startedAt = performance.now();
  const { item, ability, index, split } = selected;
  const queryId = `p3:lme:${ability}:${split}:${String(index).padStart(3, "0")}`;
  // Cognitive live wave only (`--live --cognitive`): the decision model backs
  // query-time recognition memory. Tier 0 and plain `--live` stay untouched.
  const cognitive = resources.cognitive && resources.decisionModel !== undefined;
  const engine = new CortexEngine({
    embedder: resources.embedder,
    ...(resources.reranker ? { reranker: resources.reranker } : {}),
    ...(cognitive ? { decisionModel: resources.decisionModel } : {}),
  });
  const human: PrincipalKeypair = generateKeypair(`human:${queryId}`, "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { id: `scope:${queryId}`, name: `P3 ${ability}`, kind: "team" },
    human,
  ).id;

  try {
    const goldSessions = itemSessions(item);
    const sessions = buildHaystack(item, goldSessions, pool);
    await resources.warm(sessions.map((session) => session.text));
    const evidenceToSession = new Map<string, string>();
    for (const session of sessions) {
      const record = await engine.recordEvidence(
        {
          scopeId,
          content: session.text,
          sourceClass: "longmemeval.session",
          validAt: session.validAt,
          metadata: {
            itemId: session.itemId,
            sessionId: session.sessionId,
            dateStr: session.dateStr,
          },
        },
        human,
      );
      evidenceToSession.set(record.id, session.sessionId);
    }

    const response = await engine.recall({
      scopeId,
      query: item.question,
      k: 10,
      maxTokens: 4_000,
      rerank: Boolean(options.live?.rerankModel),
      // Refutation-safe soft recognition boost, no decomposer: LongMemEval
      // questions are single-user session searches, so the precision screen
      // pays off without the extra decomposer LLM hop.
      ...(cognitive ? { recognitionMemory: true } : {}),
    });

    const rankedSessions: string[] = [];
    const seenSessions = new Set<string>();
    for (const recalled of response.items) {
      if (recalled.type !== "evidence") continue;
      const sessionId = evidenceToSession.get(recalled.id);
      if (!sessionId || seenSessions.has(sessionId)) continue;
      seenSessions.add(sessionId);
      rankedSessions.push(sessionId);
    }

    const itemSessionIds = new Set(
      item.haystack_sessions.map(
        (_, i) => item.haystack_session_ids[i] ?? `${item.question_id}:s${i}`,
      ),
    );
    const gold = new Set(
      (Array.isArray(item.haystack_session_ids) ? item.haystack_session_ids : []).filter((id) =>
        itemSessionIds.has(id),
      ),
    );
    if (gold.size === 0) {
      // Fall back to answer-bearing turns when the id list is unusable.
      item.haystack_sessions.forEach((turns, i) => {
        if (turns.some((turn) => turn.has_answer)) {
          gold.add(item.haystack_session_ids[i] ?? `${item.question_id}:s${i}`);
        }
      });
    }

    if (gold.size === 0) {
      return {
        evaluation: {
          id: queryId,
          pillar: "p3_longmemeval",
          subsuite: ability,
          split,
          score: 0,
          passed: false,
          metrics: { session_r5: 0, ndcg10: 0, hit5: 0 },
          latencyMs: performance.now() - startedAt,
          failureMode: "no_gold_session",
        },
        auditOk: engine.verifyAuditChain().ok,
      };
    }

    const relevance = new Map<string, number>();
    for (const sessionId of gold) relevance.set(sessionId, 1);
    const sessionR5 = recallAtK(rankedSessions, gold, 5);
    const ndcg10 = ndcgAtK(rankedSessions, relevance, 10);
    const hit5 = rankedSessions.slice(0, 5).some((sessionId) => gold.has(sessionId)) ? 1 : 0;

    let freshness = 0;
    if (ability === "knowledge-update") {
      const older = new Set(
        [...itemSessionIds].filter((sessionId) => !gold.has(sessionId)),
      );
      const latestRank = rankedSessions.findIndex((sessionId) => gold.has(sessionId));
      const olderRank = rankedSessions.findIndex((sessionId) => older.has(sessionId));
      freshness = latestRank === -1 ? 0 : olderRank === -1 || latestRank < olderRank ? 1 : 0;
    }

    const score =
      ability === "knowledge-update"
        ? 0.4 * sessionR5 + 0.3 * ndcg10 + 0.3 * freshness
        : 0.5 * sessionR5 + 0.5 * ndcg10;
    const passed = sessionR5 >= 0.8;
    const audit = engine.verifyAuditChain();
    const failureMode = passed
      ? undefined
      : rankedSessions.length === 0
        ? "no_session_recalled"
        : "gold_session_below_r5";

    return {
      evaluation: {
        id: queryId,
        pillar: "p3_longmemeval",
        subsuite: ability,
        split,
        score: Number(score.toFixed(6)),
        passed,
        metrics: {
          session_r5: Number(sessionR5.toFixed(6)),
          ndcg10: Number(ndcg10.toFixed(6)),
          hit5,
          haystack_sessions: sessions.length,
          ...(ability === "knowledge-update"
            ? { freshness: Number(freshness.toFixed(6)) }
            : {}),
          auditOk: audit.ok ? 1 : 0,
        },
        latencyMs: performance.now() - startedAt,
        ...(failureMode ? { failureMode } : {}),
      },
      auditOk: audit.ok,
    };
  } finally {
    engine.close();
  }
}

export async function runP3LongMemEval(
  options: BenchmarkRunOptions,
): Promise<PillarResult> {
  const items = loadItems(options.cacheDir);
  const selected = selectItems(items);
  const pool: PoolSession[] = [];
  for (const item of items) pool.push(...itemSessions(item));

  const resources = await buildLiveResources(options);

  const normalRows = selected
    .filter((entry) => entry.split === options.split)
    .sort((a, b) => ABILITIES.indexOf(a.ability) - ABILITIES.indexOf(b.ability) || a.index - b.index);
  const probeBases = selected
    .filter((entry) => entry.split === options.split)
    .sort((a, b) => a.index - b.index || a.ability.localeCompare(b.ability));

  const limit = options.limitPerPillar;
  const normalToRun = limit === undefined ? normalRows : normalRows.slice(0, limit);
  const probeBudget =
    limit === undefined
      ? ABSTENTION_PROBES
      : Math.max(0, limit - normalToRun.length);

  let auditValid = true;
  const queries: QueryEvaluation[] = [];

  for (const entry of normalToRun) {
    const results = await runMemoryItem(options, entry, pool, resources);
    queries.push(results.evaluation);
    auditValid = auditValid && results.auditOk;
  }
  let probesRun = 0;
  for (let probeIndex = 0; probeIndex < ABSTENTION_PROBES && probesRun < probeBudget; probeIndex += 1) {
    if (deterministicSplit(probeIndex) !== options.split) continue;
    if (probeBases.length === 0) break;
    const base = probeBases[probeIndex % probeBases.length];
    if (!base) continue;
    const evaluation = await runAbstentionProbe(options, probeIndex, base.item, pool, resources);
    queries.push(evaluation);
    probesRun += 1;
  }

  const hardGates: HardGateReport = {
    forbiddenHits: 0,
    crossTenantLeaks: 0,
    auditValid,
    passed: auditValid,
  };

  return summarizePillar(
    "p3_longmemeval",
    "Long-Horizon Memory & Temporal Updates (LongMemEval)",
    options.split,
    queries,
    hardGates,
    {
      haystack_sessions: HAYSTACK_SESSIONS,
      ...(resources.cognitive ? { cognitive: 1 } : {}),
    },
  );
}
