/**
 * The two additive Wave 28 frozen suites — built to make the Tier C → Tier D
 * separation visible without touching the five frozen Wave 27 suites.
 *
 *   1. `multihop_hidden_bridge`  3–4 hop MuSiQue chains whose intermediate
 *      bridge entity is **unstated** in the question, so a retriever that
 *      demotes unstated second-hop passages cannot reach all supports.
 *   2. `crossdoc_synthesis`      authored GraphRAG-Bench-style cross-document
 *      synthesis over 96 documents in eight institutional/scientific domains,
 *      each domain carrying complementary facet documents plus near-duplicate
 *      paraphrase distractors.
 *
 * Both suites are deterministic: split selection is the shared
 * `deterministicSplit()` bucket rule, and the `splitHash` is a sha256 over the
 * frozen doc + query ids. No URL, IP or key is ever written into a slice:
 * documents are addressed as `evalsuite://<suite>/<docId>`.
 *
 * The five Wave 27 suites stay byte-identical; this module exports its own
 * order, scale quotas and loaders so `suites.ts` is untouched.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveCacheDir } from "../../benchmarks/src/fetch.ts";
import { computeSplitHash, deterministicSplit, ndcgAtK, recallAtK } from "../../benchmarks/src/metrics.ts";
import type { LoadSuiteOptions, Scale, SuiteDocument, SuiteQuery, SuiteSlice } from "./suites.ts";

/* ------------------------------------------------------------------ types */

export type ExtendedSuiteId = "multihop_hidden_bridge" | "crossdoc_synthesis";

export const EXTENDED_SUITE_ORDER: readonly ExtendedSuiteId[] = [
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
] as const;

export type SynthesisType = "comparative" | "causal_chain" | "thematic_overview" | "temporal_evolution";

export const SYNTHESIS_TYPES: readonly SynthesisType[] = [
  "comparative",
  "causal_chain",
  "thematic_overview",
  "temporal_evolution",
] as const;

export interface ExtendedSuiteQuery extends SuiteQuery {
  /** Number of reasoning hops (3 or 4 for the hidden-bridge suite). */
  hopDepth?: number;
  /** Intermediate entities that bridge the hops and are unstated in the question. */
  bridgeEntities?: string[];
  /** Which cross-document synthesis family the query belongs to. */
  synthesisType?: SynthesisType;
  /** Facet keys (one per complementary document) the answer must cover. */
  facets?: string[];
}

export interface ExtendedSuiteSlice extends Omit<SuiteSlice, "id" | "queries"> {
  id: ExtendedSuiteId;
  queries: ExtendedSuiteQuery[];
}

export const EXTENDED_SCALE_QUOTAS: Record<Scale, Record<ExtendedSuiteId, number>> = {
  quick: { multihop_hidden_bridge: 4, crossdoc_synthesis: 4 },
  standard: { multihop_hidden_bridge: 40, crossdoc_synthesis: 40 },
  full: { multihop_hidden_bridge: 80, crossdoc_synthesis: 40 },
};

/** Max evidence documents the ingest budget allows for the hidden-bridge suite. */
export const EXTENDED_DOC_BUDGET: Record<Scale, number> = {
  quick: 260,
  standard: 1_400,
  full: 4_000,
};

export interface ExtendedOutcome {
  id: string;
  ranked: string[];
}

export interface MultihopScore {
  score: number;
  metrics: { allSupport5: number; ndcg10: number; supportRecall5: number };
  byHopDepth: Record<string, { queries: number; score: number; allSupport5: number; ndcg10: number }>;
}

export interface CrossdocScore {
  score: number;
  metrics: {
    themeCoverage8: number;
    evidenceRecall8: number;
    nonRedundancy8: number;
    redundancy8: number;
  };
  bySynthesisType: Record<
    SynthesisType,
    { queries: number; score: number; themeCoverage8: number; evidenceRecall8: number; nonRedundancy8: number }
  >;
}

/* ---------------------------------------------------------------- helpers */

const fileCache = new Map<string, unknown>();

async function readJsonlCached<T>(path: string): Promise<T[]> {
  const cached = fileCache.get(path);
  if (cached !== undefined) return cached as T[];
  const raw = await readFile(path, "utf8");
  const rows: T[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    rows.push(JSON.parse(trimmed) as T);
  }
  fileCache.set(path, rows);
  return rows;
}

function stableSort<T>(rows: readonly T[], key: (row: T) => string): T[] {
  return [...rows].sort((a, b) => {
    const left = key(a);
    const right = key(b);
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
}

/** Keep only the deterministic `test` bucket (indices 2,3,4 of every 5). */
function frozenTestRows<T>(rows: readonly T[], key: (row: T) => string): T[] {
  return stableSort(rows, key).filter((_, index) => deterministicSplit(index) === "test");
}

function round(value: number): number {
  return Number(value.toFixed(6));
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function splitHashOf(docs: readonly SuiteDocument[], queries: readonly ExtendedSuiteQuery[]): string {
  return computeSplitHash([
    ...docs.map((doc) => `d:${doc.id}`),
    ...queries.map((query) => `q:${query.id}`),
  ]);
}

/** Canonical, public-safe evidence URI for a document in an extended suite. */
export function extendedDocumentSourceUri(suite: ExtendedSuiteId, docId: string): string {
  return `evalsuite://${suite}/${docId}`;
}

/** 60/40 split of the hidden-bridge quota across 3-hop and 4-hop chains. */
function hopQuota(quota: number): { three: number; four: number } {
  const safe = Math.max(0, Math.floor(quota));
  const three = Math.round(safe * 0.6);
  return { three, four: Math.max(0, safe - three) };
}

/* --------------------------------------------- 1. multihop_hidden_bridge */

interface MusiqueBridgeParagraph {
  idx: number;
  title: string;
  paragraph_text: string;
  is_supporting: boolean;
}

interface MusiqueDecompositionStep {
  id?: number;
  question?: string;
  answer?: string;
  paragraph_support_idx?: number;
}

interface MusiqueBridgeRow {
  id: string;
  question: string;
  answer?: string;
  answerable?: boolean;
  paragraphs: MusiqueBridgeParagraph[];
  question_decomposition?: MusiqueDecompositionStep[];
}

/**
 * Intermediate decomposition answers that the question never states, whose
 * supporting paragraph exists and is genuinely a supporting passage.
 *
 * The final decomposition answer is the query's answer, not a bridge, so it is
 * excluded (steps `0 .. length - 2`).
 */
function hiddenBridgeAnswers(row: MusiqueBridgeRow): string[] {
  const decomposition = row.question_decomposition ?? [];
  if (decomposition.length < 3) return [];
  const question = row.question.toLowerCase();
  const bridges: string[] = [];
  for (let index = 0; index < decomposition.length - 1; index += 1) {
    const step = decomposition[index];
    if (!step) continue;
    const answer = (step.answer ?? "").trim();
    if (answer.length === 0) continue;
    const supportIndex = step.paragraph_support_idx;
    if (typeof supportIndex !== "number" || supportIndex < 0) continue;
    const paragraph = row.paragraphs.find((candidate) => candidate.idx === supportIndex);
    if (!paragraph || paragraph.is_supporting !== true) continue;
    if (question.includes(answer.toLowerCase())) continue;
    if (!bridges.includes(answer)) bridges.push(answer);
  }
  return bridges;
}

function isAnswerable(row: MusiqueBridgeRow): boolean {
  return row.answerable !== false;
}

function hopDepthOf(row: MusiqueBridgeRow): number {
  return (row.question_decomposition ?? []).length;
}

/** A fully resolved hidden-bridge chain, independent of where it came from. */
interface HiddenBridgeChain {
  id: string;
  question: string;
  hopDepth: number;
  bridges: string[];
  paragraphs: Array<{ id: string; title: string; text: string }>;
  supportIds: string[];
}

/**
 * Deterministic, content-addressed document id for a hidden-bridge paragraph.
 *
 * MuSiQue repeats the *same* Wikipedia paragraph across different questions
 * (the 40 frozen 3/4-hop rows expand to 794 paragraph occurrences but only 457
 * distinct texts), and Cortex's `recordEvidenceBatch` is content-addressed: a
 * document whose `content_hash` was already ingested is silently skipped. A
 * per-row id (`mhb:<question>:p<idx>`) therefore advertised documents that
 * could never exist, so some `required` ids were unreachable for every tier,
 * including an oracle. Addressing paragraphs by their content makes every
 * advertised document ingestable exactly once and makes a repeated paragraph
 * literally the same document.
 */
export function hiddenBridgeDocId(title: string, text: string): string {
  const digest = createHash("sha256").update(`${title}\u0000${text}`).digest("hex").slice(0, 12);
  return `mhb:p:${digest}`;
}

/** Collision/authored-fallback-safe wrapper: `title\u0000text` is the identity. */
function paragraphDocId(paragraph: { title: string; text: string }): string {
  return hiddenBridgeDocId(paragraph.title, paragraph.text);
}

function chainFromMusiqueRow(row: MusiqueBridgeRow, bridges: string[]): HiddenBridgeChain {
  const hopDepth = hopDepthOf(row);
  const paragraphs = row.paragraphs.map((paragraph) => ({
    id: hiddenBridgeDocId(paragraph.title, paragraph.paragraph_text),
    title: paragraph.title,
    text: paragraph.paragraph_text,
  }));
  const supportIds = row.paragraphs
    .filter((paragraph) => paragraph.is_supporting)
    .map((paragraph) => hiddenBridgeDocId(paragraph.title, paragraph.paragraph_text));
  return { id: row.id, question: row.question, hopDepth, bridges, paragraphs, supportIds };
}

/** Select the frozen hidden-bridge chains for a quota at a fixed hop split. */
function selectHiddenBridgeChains(rows: readonly MusiqueBridgeRow[], quota: number): HiddenBridgeChain[] {
  const { three, four } = hopQuota(quota);
  const pools = new Map<number, HiddenBridgeChain[]>();
  for (const row of stableSort(rows.filter(isAnswerable), (item) => item.id)) {
    const depth = hopDepthOf(row);
    if (depth !== 3 && depth !== 4) continue;
    const bridges = hiddenBridgeAnswers(row);
    if (bridges.length === 0) continue;
    const pool = pools.get(depth) ?? [];
    pool.push(chainFromMusiqueRow(row, bridges));
    pools.set(depth, pool);
  }
  const take = (depth: number, limit: number): HiddenBridgeChain[] => {
    const pool = pools.get(depth) ?? [];
    return frozenTestRows(pool, (chain) => chain.id).slice(0, Math.max(0, limit));
  };
  return [...take(3, three), ...take(4, four)];
}

function buildHiddenBridgeSlice(
  chains: readonly HiddenBridgeChain[],
  scale: Scale,
  source: ExtendedSuiteSlice["source"],
  notes: string[],
): ExtendedSuiteSlice {
  const contentById = new Map<string, { title: string; text: string; depths: Set<number> }>();
  const docOrder: string[] = [];
  let paragraphOccurrences = 0;
  for (const chain of chains) {
    for (const paragraph of chain.paragraphs) {
      paragraphOccurrences += 1;
      const canonicalId = paragraphDocId(paragraph);
      const existing = contentById.get(canonicalId);
      if (existing === undefined) {
        contentById.set(canonicalId, {
          title: paragraph.title,
          text: paragraph.text,
          depths: new Set([chain.hopDepth]),
        });
        docOrder.push(canonicalId);
        continue;
      }
      // Two different texts sharing one canonical id would reintroduce the
      // unreachable-document bug, so it fails loudly instead of silently.
      if (existing.title !== paragraph.title || existing.text !== paragraph.text) {
        throw new Error(`canonical hidden-bridge doc id collision at ${canonicalId}`);
      }
      existing.depths.add(chain.hopDepth);
    }
  }

  const allDocs: SuiteDocument[] = docOrder.map((id) => {
    const entry = contentById.get(id);
    if (entry === undefined) throw new Error(`unregistered canonical hidden-bridge doc ${id}`);
    return {
      id,
      title: entry.title,
      text: entry.text,
      theme: [...entry.depths]
        .sort((a, b) => a - b)
        .map((depth) => `${depth}hop`)
        .join("+"),
    };
  });
  const budget = EXTENDED_DOC_BUDGET[scale];
  const docs = allDocs.length <= budget ? allDocs : allDocs.slice(0, budget);
  const keptDocIds = new Set(docs.map((doc) => doc.id));

  const queries: ExtendedSuiteQuery[] = [];
  for (const chain of chains) {
    const support: string[] = [];
    for (const id of chain.supportIds) {
      if (!keptDocIds.has(id) || support.includes(id)) continue;
      support.push(id);
    }
    if (support.length < 2) continue;
    queries.push({
      id: `q:mhb:${chain.id}`,
      query: chain.question,
      relevance: Object.fromEntries(support.map((id) => [id, 2])),
      required: support,
      hopDepth: chain.hopDepth,
      bridgeEntities: [...chain.bridges],
    });
  }

  const counts = { three: 0, four: 0 };
  for (const query of queries) {
    if (query.hopDepth === 3) counts.three += 1;
    if (query.hopDepth === 4) counts.four += 1;
  }

  return {
    id: "multihop_hidden_bridge",
    label: "Hidden-Bridge Multi-Hop Reasoning (3–4 hop MuSiQue chains)",
    description:
      "Frozen MuSiQue-Ans chains of three and four hops where at least one intermediate bridge entity is never stated in the question; every supporting paragraph is required in the top-5.",
    primaryMetric: "0.5 * AllSupport@5 + 0.5 * nDCG@10",
    docs,
    queries,
    source,
    splitHash: splitHashOf(docs, queries),
    notes: [
      `${queries.length} frozen hidden-bridge questions (${counts.three} 3-hop, ${counts.four} 4-hop) over ${docs.length} unique content-addressed MuSiQue paragraphs (${paragraphOccurrences} paragraph occurrences)`,
      "documents are addressed by content (`mhb:p:<sha256(title\\u0000text)[0:12]>`), so a paragraph repeated across MuSiQue questions is one document and no `required` id can be dropped by content-hash ingest dedupe",
      "hidden-bridge filter: at least one intermediate hop answer is absent from the question and backed by a supporting paragraph",
      "hop selection is disjoint from `musique_2wiki`, which draws its MuSiQue half from 2-hop rows only",
      ...notes,
    ],
  };
}

async function loadHiddenBridgeSlice(
  cacheDir: string,
  quota: number,
  scale: Scale,
  strict: boolean,
): Promise<ExtendedSuiteSlice> {
  try {
    const rows = await readJsonlCached<MusiqueBridgeRow>(join(cacheDir, "musique_ans_v1.0_dev.jsonl"));
    const chains = selectHiddenBridgeChains(rows, quota);
    if (chains.length === 0) throw new Error("no 3/4-hop hidden-bridge rows in the MuSiQue cache");
    return buildHiddenBridgeSlice(chains, scale, "cache", [
      `source: musique_ans_v1.0_dev.jsonl (shared benchmark cache)`,
    ]);
  } catch (error) {
    if (strict) throw error;
    const { three, four } = hopQuota(quota);
    const chains = [
      ...FALLBACK_HIDDEN_BRIDGE.filter((chain) => chain.hopDepth === 3).slice(0, Math.max(0, three)),
      ...FALLBACK_HIDDEN_BRIDGE.filter((chain) => chain.hopDepth === 4).slice(0, Math.max(0, four)),
    ];
    return buildHiddenBridgeSlice(chains, scale, "authored", [
      "MuSiQue hidden-bridge cache missing — authored hidden-bridge fallback used.",
    ]);
  }
}

/* ---------------------------------------- authored hidden-bridge fallback */

function fallbackChain(input: {
  id: string;
  hopDepth: 3 | 4;
  question: string;
  bridges: string[];
  paragraphs: Array<{ title: string; text: string }>;
  supporting: number[];
}): HiddenBridgeChain {
  const paragraphs = input.paragraphs.map((paragraph) => ({
    id: hiddenBridgeDocId(paragraph.title, paragraph.text),
    title: paragraph.title,
    text: paragraph.text,
  }));
  return {
    id: `fallback:${input.id}`,
    question: input.question,
    hopDepth: input.hopDepth,
    bridges: [...input.bridges],
    paragraphs,
    supportIds: input.supporting
      .map((index) => paragraphs[index])
      .filter((paragraph): paragraph is { id: string; title: string; text: string } => paragraph !== undefined)
      .map((paragraph) => paragraph.id),
  };
}

/**
 * Eight authored chains (four 3-hop, four 4-hop) used only when the MuSiQue
 * cache is absent. Every intermediate bridge entity below is unstated in its
 * question, and every supporting paragraph is a real link in the chain.
 */
export const FALLBACK_HIDDEN_BRIDGE: HiddenBridgeChain[] = [
  fallbackChain({
    id: "h3a",
    hopDepth: 3,
    question:
      "In which city was the architect trained who designed the station that replaced the old harbour terminus?",
    bridges: ["Ines Duarte", "Delft Institute of Architecture"],
    paragraphs: [
      { title: "Harbourline Terminus", text: "The Harbourline Terminus is a railway station that opened in 2018 and replaced the earlier harbour terminus building on the same site." },
      { title: "Ines Duarte", text: "The terminus was designed by Ines Duarte, an architect who trained at the Delft Institute of Architecture." },
      { title: "Delft Institute of Architecture", text: "The Delft Institute of Architecture is a design school in Delft in the Netherlands, founded in 1904." },
      { title: "Riverside Festival", text: "The Riverside Festival is an annual music event held in Porto, Portugal." },
    ],
    supporting: [0, 1, 2],
  }),
  fallbackChain({
    id: "h3b",
    hopDepth: 3,
    question: "Which river flows through the birthplace of the author of the 2011 novel that won the Northern Book Prize?",
    bridges: ["Óscar Lindqvist", "Turku"],
    paragraphs: [
      { title: "The Salt Harvest", text: "The Salt Harvest is a 2011 novel by Óscar Lindqvist that won the Northern Book Prize." },
      { title: "Óscar Lindqvist", text: "Óscar Lindqvist is a novelist born in Turku, a port city in south-west Finland." },
      { title: "Turku", text: "Turku is a city in south-west Finland, and the Aura River flows through its centre." },
      { title: "Northern Book Prize", text: "The Northern Book Prize is awarded annually to a novel written in a Nordic language." },
    ],
    supporting: [0, 1, 2],
  }),
  fallbackChain({
    id: "h3c",
    hopDepth: 3,
    question: "Who chaired the committee that approved the merger of the company that built the Kestrel turboprop engine?",
    bridges: ["Halvard Aviation", "Nordwind Systems"],
    paragraphs: [
      { title: "Kestrel engine", text: "The Kestrel engine is a turboprop powerplant built by Halvard Aviation for regional aircraft." },
      { title: "Halvard Aviation", text: "Halvard Aviation merged with Nordwind Systems in 2019 to form a larger engine group." },
      { title: "Nordwind merger", text: "The Nordwind merger was approved by the national competition committee chaired by Priya Raman." },
      { title: "Regional aircraft", text: "Regional aircraft usually seat between 40 and 90 passengers on short routes." },
    ],
    supporting: [0, 1, 2],
  }),
  fallbackChain({
    id: "h3d",
    hopDepth: 3,
    question: "How many floors does the tower have that houses the archive whose director signed the 2020 digitisation charter?",
    bridges: ["Corvin Archive", "Meridian Tower"],
    paragraphs: [
      { title: "2020 digitisation charter", text: "The 2020 digitisation charter was signed by the director of the Corvin Archive and three partner institutions." },
      { title: "Corvin Archive", text: "The Corvin Archive is a manuscript collection housed in the Meridian Tower near the harbour district." },
      { title: "Meridian Tower", text: "The Meridian Tower rises 31 floors above the harbour district and houses several public collections." },
      { title: "Partner institutions", text: "Partner institutions share catalogue records through one common exchange format." },
    ],
    supporting: [0, 1, 2],
  }),
  fallbackChain({
    id: "h4a",
    hopDepth: 4,
    question:
      "Which city hosts the headquarters of the company that acquired the developer of the search library used by the national photo archive?",
    bridges: ["Marlin Search library", "Quill Software", "Pale Harbour Systems"],
    paragraphs: [
      { title: "National photo archive", text: "The national photo archive indexes 4.2 million negatives with the Marlin Search library." },
      { title: "Marlin Search library", text: "The Marlin Search library is a document retrieval toolkit developed by Quill Software." },
      { title: "Quill Software", text: "Quill Software was acquired by Pale Harbour Systems in 2021 and now runs as a subsidiary." },
      { title: "Pale Harbour Systems", text: "Pale Harbour Systems is headquartered in Bergen and sells archival software across northern Europe." },
      { title: "Negative film", text: "Negative film stores an inverted image that is reversed again during printing." },
    ],
    supporting: [0, 1, 2, 3],
  }),
  fallbackChain({
    id: "h4b",
    hopDepth: 4,
    question: "Which city hosts the northern campus of the alliance that publishes the journal that ran the retracted 2016 study?",
    bridges: ["Journal of Applied Hydrology", "Nordic Hydrology Institute", "Water Research Alliance"],
    paragraphs: [
      { title: "Journal of Applied Hydrology", text: "The Journal of Applied Hydrology ran a 2016 study on urban drainage that was retracted in 2018." },
      { title: "Nordic Hydrology Institute", text: "The Journal of Applied Hydrology is published by the Nordic Hydrology Institute." },
      { title: "Water Research Alliance", text: "The Nordic Hydrology Institute merged into the Water Research Alliance in 2020." },
      { title: "Water Research Alliance campus", text: "The Water Research Alliance opened a northern campus in Tromsø in 2022." },
      { title: "Retraction notice", text: "A retraction notice is published when a journal withdraws a study after review." },
    ],
    supporting: [0, 1, 2, 3],
  }),
  fallbackChain({
    id: "h4c",
    hopDepth: 4,
    question:
      "Which city is home to the university that awarded the degree held by the engineer who designed the viaduct used by the operator of the coastal line?",
    bridges: ["Viaduct 14", "Ana Petrov", "Brno Technical University"],
    paragraphs: [
      { title: "Coastal line", text: "The coastal line is operated by Adriatic Coastal Railway and carries 3,400 passengers on weekdays." },
      { title: "Viaduct 14", text: "Viaduct 14 carries the coastal line across the marsh and was designed by engineer Ana Petrov." },
      { title: "Ana Petrov", text: "Ana Petrov holds a degree in structural engineering from Brno Technical University." },
      { title: "Brno Technical University", text: "Brno Technical University is a technical university in Brno in the Czech Republic." },
      { title: "Marsh drainage", text: "Marsh drainage channels lower the water table before construction begins." },
    ],
    supporting: [0, 1, 2, 3],
  }),
  fallbackChain({
    id: "h4d",
    hopDepth: 4,
    question: "Which museum holds the sketch sold to fund the restoration of the theatre damaged in the 2017 storm?",
    bridges: ["Halden Playhouse", "Halden Theatre Trust", "Spring Auction 2019"],
    paragraphs: [
      { title: "2017 storm damage report", text: "The 2017 storm damaged the roof of the Halden Playhouse and closed the theatre for two seasons." },
      { title: "Halden Playhouse", text: "The restoration of the Halden Playhouse was funded by the Halden Theatre Trust." },
      { title: "Halden Theatre Trust", text: "The Halden Theatre Trust raised 1.4 million euros through the Spring Auction 2019." },
      { title: "Spring Auction 2019", text: "The Spring Auction 2019 sold 88 lots, including a stage sketch now held by the Corvin Museum." },
      { title: "Stage sketch", text: "A stage sketch is a preparatory drawing made before a set is built." },
    ],
    supporting: [0, 1, 2, 3],
  }),
];

/* --------------------------------------------------- 2. crossdoc_synthesis */

export interface CrossdocFacetDocument {
  /** Facet key: unique inside its domain, used as the document's theme suffix. */
  facet: string;
  title: string;
  text: string;
}

export interface CrossdocDistractor {
  /** Facet this near-duplicate paraphrase restates (same theme, no new evidence). */
  facet: string;
  title: string;
  text: string;
}

export interface CrossdocQuerySpec {
  synthesisType: SynthesisType;
  query: string;
  /** 3–5 facet keys, each contributing exactly one distinct complementary document. */
  facets: string[];
}

export interface CrossdocDomain {
  key: string;
  label: string;
  /** Canonical entities and aliases the facet documents share. */
  entities: string[];
  facets: CrossdocFacetDocument[];
  distractors: CrossdocDistractor[];
  queries: CrossdocQuerySpec[];
}

/**
 * Eight authored domains. Each domain carries nine complementary facet
 * documents (a distinct theme/time-period/causal link that names the domain's
 * canonical entities and aliases) plus three near-duplicate paraphrase
 * distractors that restate one facet in slightly different words.
 *
 * The corpus is public-safe prose: no URL, host, IP or key appears anywhere.
 */
export const CROSSDOC_DOMAINS: CrossdocDomain[] = [
  {
    key: "semiconductor",
    label: "Semiconductor fab transition",
    entities: ["Helios Fab 7 (HF7)", "Volta Semiconductor", "Node-3", "Aurel scanners"],
    facets: [
      {
        facet: "fab-shell",
        title: "Helios Fab 7 cleanroom shell",
        text: "The Helios Fab 7 cleanroom at Volta Semiconductor was completed in 2023 on a waffle-slab floor that damps vibration below the limit set for the Node-3 lithography bay.",
      },
      {
        facet: "lithography",
        title: "Extreme-ultraviolet scanner qualification",
        text: "Volta installed two Aurel extreme-ultraviolet scanners in Helios Fab 7 and qualified them over eleven weeks; the second tool matched the first to within 1.4 nanometres of overlay error.",
      },
      {
        facet: "process-node",
        title: "Node-3 process recipe",
        text: "The Node-3 recipe in Fab 7 stacks fourteen metal layers with a self-aligned contact module, and the first silicon run reached 41% parametric yield.",
      },
      {
        facet: "metrology",
        title: "Inline metrology and defect inspection",
        text: "Inline metrology in HF7 samples every tenth lot with scatterometry and critical-dimension scanning electron microscopy, and a defect inspection step flags particles above 19 nanometres.",
      },
      {
        facet: "yield-recovery",
        title: "Yield excursion and recovery",
        text: "Volta's yield team traced the Node-3 excursion in Fab 7 to chamber seasoning drift and recovered 22 points of parametric yield inside two quarters.",
      },
      {
        facet: "water-chemistry",
        title: "Ultrapure water and chemical delivery",
        text: "The Helios Fab 7 ultrapure water loop recirculates at eight litres per minute, and the chemical delivery cabinet blends two photoresist solvents on demand for Node-3.",
      },
      {
        facet: "workforce",
        title: "Technician certification pipeline",
        text: "Volta certified 140 technicians for HF7 through a six-month programme with the regional polytechnic, and every certification is tied to a named tool set.",
      },
      {
        facet: "supply-chain",
        title: "Photoresist supplier qualification",
        text: "Two photoresist suppliers were qualified for Node-3 after a single-source review, and the second source cleared a marathon run of 900 wafers in Fab 7.",
      },
      {
        facet: "commissioning",
        title: "Qualification lots and production release",
        text: "Helios Fab 7 released to production after three qualification lots, a tool-matching study and an 18-day reliability run that held 96% uptime.",
      },
    ],
    distractors: [
      {
        facet: "lithography",
        title: "Scanner matching note",
        text: "Fab 7 brought two Aurel extreme-ultraviolet scanners into specification over eleven weeks, and the overlay error between the tools settled at 1.4 nanometres.",
      },
      {
        facet: "lithography",
        title: "Tool qualification summary",
        text: "Qualification of the two Aurel scanners at Helios Fab 7 took eleven weeks, and overlay between the first and second tool ended at 1.4 nanometres.",
      },
      {
        facet: "process-node",
        title: "Node-3 stack summary",
        text: "Node-3 at HF7 uses fourteen metal layers and a self-aligned contact module, with the first silicon at 41% parametric yield.",
      },
    ],
    queries: [
      {
        synthesisType: "comparative",
        query:
          "How did the two Aurel scanners at Helios Fab 7 compare after qualification, and what did the first Node-3 silicon run and its inline inspection show?",
        facets: ["lithography", "process-node", "metrology"],
      },
      {
        synthesisType: "causal_chain",
        query: "Why did Node-3 parametric yield recover at Fab 7, and which measurement step exposed the chamber drift?",
        facets: ["yield-recovery", "metrology", "process-node"],
      },
      {
        synthesisType: "thematic_overview",
        query: "Summarise how Helios Fab 7 prepared its shell, water chemistry and technicians for Node-3 production.",
        facets: ["fab-shell", "water-chemistry", "workforce"],
      },
      {
        synthesisType: "temporal_evolution",
        query:
          "How did Fab 7 progress from cleanroom completion through scanner qualification to production release?",
        facets: ["fab-shell", "lithography", "commissioning", "yield-recovery"],
      },
      {
        synthesisType: "comparative",
        query: "How were the second photoresist source and the on-demand solvent cabinet qualified before volume production?",
        facets: ["supply-chain", "water-chemistry", "workforce"],
      },
    ],
  },
  {
    key: "coastal",
    label: "Coastal flood infrastructure",
    entities: ["Marren Estuary Barrier (MEB)", "Delta Water Board (DWB)", "Estuary Resilience Programme (ERP)"],
    facets: [
      {
        facet: "storm-surge-modelling",
        title: "Estuary surge model",
        text: "The surge model for the Marren Estuary pairs 61 years of tide-gauge records with a synthetic storm set and puts the extreme surge at 4.1 metres above chart datum.",
      },
      {
        facet: "barrier-gates",
        title: "Barrier sector gates",
        text: "The Marren Estuary Barrier (MEB) carries four steel sector gates, each 42 metres wide, that close within 30 minutes of a surge trigger.",
      },
      {
        facet: "pumping-stations",
        title: "Pumping station rebuild",
        text: "Three pumping stations behind the MEB move 240 cubic metres of water per second at peak, and station two was rebuilt with variable-speed drives.",
      },
      {
        facet: "levee-reinforcement",
        title: "West bank levee raising",
        text: "Eleven kilometres of levee on the west bank were raised 0.9 metres and faced with an articulated concrete mattress.",
      },
      {
        facet: "wetland-buffer",
        title: "Managed wetland buffer",
        text: "A 380-hectare managed wetland in front of the levee absorbs surge energy and is flooded deliberately during the highest spring tides.",
      },
      {
        facet: "funding-levy",
        title: "Levy and adaptation grant",
        text: "The Estuary Resilience Programme is paid for by a 40-year levy on 210,000 properties plus a national adaptation grant covering 35% of capital cost.",
      },
      {
        facet: "property-insurance",
        title: "Insurance closure records",
        text: "Insurers ask the Delta Water Board for barrier-closure records before quoting flood cover for property below chart datum.",
      },
      {
        facet: "emergency-evacuation",
        title: "Evacuation plan",
        text: "The DWB evacuation plan clears 12,000 residents from four zones within nine hours using 26 predesignated bus routes.",
      },
      {
        facet: "maintenance-dredging",
        title: "Sediment trap dredging",
        text: "Sediment traps upstream of the barrier are dredged every 18 months, and the 2023 campaign removed 62,000 cubic metres.",
      },
    ],
    distractors: [
      {
        facet: "barrier-gates",
        title: "Closure line note",
        text: "Four steel sector gates, 42 metres wide, form the closure line of the Marren Estuary Barrier and shut within 30 minutes of a trigger.",
      },
      {
        facet: "barrier-gates",
        title: "Gate operation summary",
        text: "The MEB closes its four 42-metre sector gates in under 30 minutes once the surge trigger is reached.",
      },
      {
        facet: "storm-surge-modelling",
        title: "Surge estimate summary",
        text: "The Marren Estuary surge model combines 61 years of tide-gauge records with synthetic storms and estimates an extreme surge of 4.1 metres.",
      },
    ],
    queries: [
      {
        synthesisType: "causal_chain",
        query: "Why was the west-bank levee raised, and how does the managed wetland change the surge load that reaches it?",
        facets: ["levee-reinforcement", "wetland-buffer", "storm-surge-modelling"],
      },
      {
        synthesisType: "thematic_overview",
        query: "Give an overview of how the Estuary Resilience Programme funds barrier gates, pumping capacity and levee work.",
        facets: ["funding-levy", "barrier-gates", "pumping-stations"],
      },
      {
        synthesisType: "temporal_evolution",
        query:
          "How did the Delta Water Board's flood response develop from surge modelling through pumping-station rebuilds to today's evacuation plan?",
        facets: ["storm-surge-modelling", "pumping-stations", "emergency-evacuation"],
      },
      {
        synthesisType: "comparative",
        query: "How does the managed wetland compare with the raised levee as surge protection, and what does the barrier add on top?",
        facets: ["wetland-buffer", "levee-reinforcement", "barrier-gates"],
      },
      {
        synthesisType: "causal_chain",
        query: "Why do insurers require barrier-closure records, and which operational duties follow for the Delta Water Board?",
        facets: ["property-insurance", "barrier-gates", "maintenance-dredging"],
      },
    ],
  },
  {
    key: "pharma",
    label: "Clinical trial pharmacovigilance",
    entities: ["Kestrel Therapeutics (KT)", "AURORA-2 (A2)", "velmociclib"],
    facets: [
      {
        facet: "trial-design",
        title: "AURORA-2 design",
        text: "AURORA-2 is an open-label phase 2 trial of velmociclib in 214 adults with relapsed disease, run by Kestrel Therapeutics across 26 sites.",
      },
      {
        facet: "dosing-regimen",
        title: "Escalating dose regimen",
        text: "The A2 regimen escalates velmociclib from 80 to 120 milligrams over three weeks and then holds a seven-day rest.",
      },
      {
        facet: "adverse-events",
        title: "Adverse event profile",
        text: "Grade 3 neutropenia appeared in 18% of AURORA-2 participants, and two participants discontinued for pulmonary toxicity.",
      },
      {
        facet: "signal-detection",
        title: "Hepatic signal detection",
        text: "Kestrel's pharmacovigilance group screened 1,900 A2 case reports and flagged an unexpected hepatic signal in week six.",
      },
      {
        facet: "dsmb-review",
        title: "Safety board review",
        text: "The data safety monitoring board for AURORA-2 met four times and paused enrolment once while hepatic cases were reviewed.",
      },
      {
        facet: "label-update",
        title: "Proposed hepatic monitoring label",
        text: "The proposed label carries a hepatic monitoring schedule with liver-function tests every two weeks for the first eight weeks.",
      },
      {
        facet: "biomarker-stratification",
        title: "Cytokine panel stratification",
        text: "AURORA-2 stratified participants by a circulating cytokine panel, and the high-panel group reached a 31% response rate.",
      },
      {
        facet: "site-monitoring",
        title: "Risk-based site monitoring",
        text: "Kestrel ran risk-based monitoring for A2 and verified source data completely at the six sites that enrolled the most participants.",
      },
      {
        facet: "long-term-extension",
        title: "Long-term extension cohort",
        text: "An extension cohort of AURORA-2 continues velmociclib for up to two years and collects hepatic panels every quarter.",
      },
    ],
    distractors: [
      {
        facet: "adverse-events",
        title: "Event table restatement",
        text: "In AURORA-2, 18% of participants had grade 3 neutropenia and two stopped treatment because of pulmonary toxicity.",
      },
      {
        facet: "adverse-events",
        title: "Tolerability summary",
        text: "Grade 3 neutropenia affected 18% of the A2 cohort, while pulmonary toxicity led two participants to discontinue.",
      },
      {
        facet: "signal-detection",
        title: "Screening result note",
        text: "A disproportionality screen over 1,900 AURORA-2 case reports raised an unexpected hepatic signal in week six.",
      },
    ],
    queries: [
      {
        synthesisType: "thematic_overview",
        query: "Summarise how AURORA-2 is designed, dosed and monitored across its participating sites.",
        facets: ["trial-design", "dosing-regimen", "site-monitoring"],
      },
      {
        synthesisType: "temporal_evolution",
        query: "How did the hepatic question in AURORA-2 move from case reports to a monitoring schedule?",
        facets: ["signal-detection", "dsmb-review", "label-update"],
      },
      {
        synthesisType: "comparative",
        query: "How does the cytokine-high stratum of AURORA-2 compare with the overall cohort, and what does the extension add?",
        facets: ["biomarker-stratification", "trial-design", "long-term-extension"],
      },
      {
        synthesisType: "causal_chain",
        query: "Why did the safety board pause AURORA-2 enrolment, and which event and dose data supported the pause?",
        facets: ["dsmb-review", "adverse-events", "dosing-regimen"],
      },
      {
        synthesisType: "thematic_overview",
        query: "Give an overview of how Kestrel handles A2 safety signals, site verification and label commitments.",
        facets: ["signal-detection", "site-monitoring", "label-update"],
      },
    ],
  },
  {
    key: "consensus",
    label: "Distributed consensus protocols",
    entities: ["Tessera (TSR)", "Ledger Interop Group (LIG)"],
    facets: [
      {
        facet: "leader-election",
        title: "Shard leader election",
        text: "Tessera elects one leader per shard with a randomised timeout between 150 and 300 milliseconds and a pre-vote round that rejects partitioned candidates.",
      },
      {
        facet: "quorum-sizing",
        title: "Quorum size and witness replica",
        text: "Tessera needs a quorum of three of five replicas per shard, and the Ledger Interop Group reference deployment adds a witness replica for tie-breaking.",
      },
      {
        facet: "log-replication",
        title: "Log replication and commit index",
        text: "The leader appends entries to the shard log, commits once a quorum acknowledges, and followers apply entries in order after a heartbeat carries the commit index.",
      },
      {
        facet: "network-partition",
        title: "Partition behaviour",
        text: "During a partition the minority shard stops serving writes and answers linearisable reads only up to the confirmed commit index.",
      },
      {
        facet: "clock-synchronisation",
        title: "Bounded clock skew leases",
        text: "Tessera leases depend on a bounded clock skew of 250 milliseconds enforced by a hardware timestamping service.",
      },
      {
        facet: "membership-change",
        title: "Joint-consensus membership change",
        text: "Membership changes in Tessera go through a joint-consensus phase that requires overlapping quorums of the old and new configuration.",
      },
      {
        facet: "snapshot-compaction",
        title: "Snapshot compaction",
        text: "Shards compact their logs into snapshots every 50,000 entries, and a lagging follower receives a snapshot stream instead of a replay.",
      },
      {
        facet: "byzantine-tolerance",
        title: "Byzantine profile",
        text: "The LIG byzantine profile runs seven replicas with three-fault tolerance and signed pre-prepare messages from the shard leader.",
      },
      {
        facet: "client-retry-semantics",
        title: "Client retry de-duplication",
        text: "Tessera clients attach a monotonically increasing request id so a shard can deduplicate retries after a leader change.",
      },
    ],
    distractors: [
      {
        facet: "leader-election",
        title: "Election note",
        text: "Tessera picks a leader per shard using a randomised 150 to 300 millisecond timeout plus a pre-vote round that shuts out partitioned candidates.",
      },
      {
        facet: "leader-election",
        title: "Pre-vote summary",
        text: "A randomised timeout and a pre-vote round let TSR choose one leader per shard while rejecting candidates isolated by a partition.",
      },
      {
        facet: "quorum-sizing",
        title: "Quorum note",
        text: "A shard in Tessera commits with three of five replicas, and the LIG deployment adds a witness replica to break ties.",
      },
    ],
    queries: [
      {
        synthesisType: "temporal_evolution",
        query: "How does a Tessera shard move from leader election through log replication to snapshot transfer for a lagging follower?",
        facets: ["leader-election", "log-replication", "snapshot-compaction"],
      },
      {
        synthesisType: "comparative",
        query: "How do Tessera's five-replica quorum and the LIG byzantine profile differ in what they tolerate?",
        facets: ["quorum-sizing", "byzantine-tolerance", "leader-election"],
      },
      {
        synthesisType: "causal_chain",
        query: "What happens to writes and reads on a partitioned Tessera shard, and why does clock skew limit its leases?",
        facets: ["network-partition", "clock-synchronisation", "leader-election"],
      },
      {
        synthesisType: "thematic_overview",
        query: "Summarise the operating rules for Tessera membership changes, client retries and quorum size.",
        facets: ["membership-change", "client-retry-semantics", "quorum-sizing"],
      },
      {
        synthesisType: "temporal_evolution",
        query: "How does a Tessera shard evolve from a quorum change through clock-skew checks to a compacted snapshot?",
        facets: ["membership-change", "clock-synchronisation", "snapshot-compaction"],
      },
    ],
  },
  {
    key: "orbital",
    label: "Orbital logistics",
    entities: ["Cinder Relay (CR)", "Northline Orbital (NO)", "Halcyon-4 upper stage"],
    facets: [
      {
        facet: "launch-windows",
        title: "Ten-minute launch window",
        text: "Cinder Relay launches use a ten-minute window that repeats every 92 minutes because the rendezvous plane precesses with the orbit.",
      },
      {
        facet: "rendezvous-phasing",
        title: "Three-orbit phasing plan",
        text: "Northline Orbital phases the CR tug over three orbits with a 140 metre-per-second apogee raise, then coasts to close 2,200 kilometres.",
      },
      {
        facet: "propellant-depots",
        title: "Depot propellant capacity",
        text: "The depot in the CR train holds 4.2 tonnes of monomethylhydrazine, and refuelling a tug takes two dockings.",
      },
      {
        facet: "docking-ports",
        title: "Docking port standard",
        text: "Each CR module carries one active and one passive docking port on a common probe-and-cone interface.",
      },
      {
        facet: "thermal-control",
        title: "Radiator and heater budget",
        text: "CR radiators dump 3.1 kilowatts in the sun-facing attitude, and a heater circuit keeps propellant lines above five degrees Celsius during eclipse.",
      },
      {
        facet: "debris-avoidance",
        title: "Conjunction screening and avoidance burns",
        text: "Northline screens conjunction data daily, and the CR train flew three avoidance burns in its first year, each below 0.4 metres per second.",
      },
      {
        facet: "ground-station-handover",
        title: "Ground station handover cadence",
        text: "Handovers between the three Cinder Relay ground stations fall every 14 minutes at the terminator crossings.",
      },
      {
        facet: "payload-fairing-limits",
        title: "Fairing payload envelope",
        text: "The Halcyon-4 fairing accepts a 1.9-metre payload envelope, which caps the diameter of the CR tug propellant tank.",
      },
      {
        facet: "reentry-disposal",
        title: "Disposal from low orbit",
        text: "Retired CR tugs leave a 550-kilometre orbit and reenter within 25 years using a drag-augmentation sail.",
      },
    ],
    distractors: [
      {
        facet: "rendezvous-phasing",
        title: "Phasing note",
        text: "The CR tug completes three phasing orbits after a 140 metre-per-second apogee raise and then coasts 2,200 kilometres to the depot.",
      },
      {
        facet: "rendezvous-phasing",
        title: "Apogee raise summary",
        text: "Northline phases the Cinder Relay tug with a 140 metre-per-second apogee raise and a long coast of 2,200 kilometres.",
      },
      {
        facet: "launch-windows",
        title: "Window recurrence note",
        text: "The Cinder Relay window stays open ten minutes and recurs every 92 minutes as the rendezvous plane precesses.",
      },
    ],
    queries: [
      {
        synthesisType: "comparative",
        query: "How do the CR tug's phasing burns compare with its debris-avoidance burns in size and purpose?",
        facets: ["rendezvous-phasing", "debris-avoidance", "launch-windows"],
      },
      {
        synthesisType: "causal_chain",
        query: "Why is the Cinder Relay launch window only ten minutes, and which orbital and fairing limits shape it?",
        facets: ["launch-windows", "payload-fairing-limits", "rendezvous-phasing"],
      },
      {
        synthesisType: "thematic_overview",
        query: "Give an overview of how Cinder Relay handles docking, refuelling and thermal control on orbit.",
        facets: ["docking-ports", "propellant-depots", "thermal-control"],
      },
      {
        synthesisType: "temporal_evolution",
        query: "How does a CR tug move from launch through phasing and docking to final disposal?",
        facets: ["launch-windows", "rendezvous-phasing", "reentry-disposal"],
      },
      {
        synthesisType: "comparative",
        query:
          "How do the depot propellant load, the radiator duty and the ground-station handover compare with the fairing limit?",
        facets: ["propellant-depots", "thermal-control", "payload-fairing-limits", "ground-station-handover"],
      },
    ],
  },
  {
    key: "transit",
    label: "Urban transit electrification",
    entities: ["Metro Vale Transit (MVT)", "Line 4", "Eastfield Depot"],
    facets: [
      {
        facet: "fleet-procurement",
        title: "Battery-electric railcar order",
        text: "Metro Vale Transit ordered 48 battery-electric railcars for Line 4 in three delivery batches through 2027.",
      },
      {
        facet: "depot-charging",
        title: "Pantograph fast charging",
        text: "Eastfield Depot installs twelve pantograph chargers rated at 600 kilowatts, and a full charge for a 90-kilometre duty cycle takes eleven minutes.",
      },
      {
        facet: "traction-power-substations",
        title: "New traction substations",
        text: "Six new traction substations along Line 4 add 24 megavolt-amperes so simultaneous charging does not depress line voltage.",
      },
      {
        facet: "overhead-line-upgrade",
        title: "Overhead line re-tensioning",
        text: "The Line 4 overhead line was re-tensioned for 1,500 volts and 14 kilometres of conductor were replaced.",
      },
      {
        facet: "battery-thermal-management",
        title: "Pack thermal envelope",
        text: "The railcar packs use liquid cooling and hold cells between 20 and 35 degrees Celsius during fast charging.",
      },
      {
        facet: "service-frequency-impact",
        title: "Headway and ridership impact",
        text: "Electrification lets Line 4 run a six-minute peak headway instead of nine minutes, adding 12,000 daily trips.",
      },
      {
        facet: "fare-and-subsidy",
        title: "Grant and fare levy",
        text: "The programme draws 60% of its funding from a national green-transport grant and 40% from a fare-indexed levy reviewed every three years.",
      },
      {
        facet: "depot-workforce",
        title: "Depot staff certification",
        text: "Eastfield trained 90 depot staff on high-voltage isolation and charger diagnostics before the first railcar arrived.",
      },
      {
        facet: "grid-interconnection",
        title: "Depot grid connection",
        text: "The Eastfield connection draws four megawatts from a feeder shared with a municipal water works, so MVT accepted a demand-response cap.",
      },
    ],
    distractors: [
      {
        facet: "depot-charging",
        title: "Charger note",
        text: "Twelve pantograph chargers of 600 kilowatts each at Eastfield Depot bring a railcar to full charge in eleven minutes for a 90-kilometre duty.",
      },
      {
        facet: "depot-charging",
        title: "Duty cycle summary",
        text: "A 90-kilometre duty cycle needs eleven minutes on one of the twelve 600-kilowatt pantograph chargers at Eastfield.",
      },
      {
        facet: "service-frequency-impact",
        title: "Headway note",
        text: "Line 4 gains a six-minute peak headway after electrification, which adds 12,000 trips a day.",
      },
    ],
    queries: [
      {
        synthesisType: "causal_chain",
        query: "Why did Line 4 need new traction substations, and how does depot charging interact with the shared grid feeder?",
        facets: ["traction-power-substations", "depot-charging", "grid-interconnection"],
      },
      {
        synthesisType: "thematic_overview",
        query: "Summarise how MVT is electrifying Eastfield Depot from railcar order through charging and staff certification.",
        facets: ["fleet-procurement", "depot-charging", "depot-workforce"],
      },
      {
        synthesisType: "temporal_evolution",
        query: "How does the Line 4 programme run from overhead-line work through fleet delivery to a six-minute headway?",
        facets: ["overhead-line-upgrade", "fleet-procurement", "service-frequency-impact"],
      },
      {
        synthesisType: "comparative",
        query: "How does the battery thermal envelope compare with the charger rating and the resulting depot load?",
        facets: ["battery-thermal-management", "depot-charging", "traction-power-substations"],
      },
      {
        synthesisType: "causal_chain",
        query: "What pays for the Line 4 conversion, and why is the fare levy tied to service frequency?",
        facets: ["fare-and-subsidy", "service-frequency-impact", "fleet-procurement"],
      },
    ],
  },
  {
    key: "archive",
    label: "Archival preservation standards",
    entities: ["Harrowgate Sound Archive (HSA)", "Open Preservation Standard 3 (OPS-3)"],
    facets: [
      {
        facet: "format-migration",
        title: "Eight-year format migration",
        text: "The Harrowgate Sound Archive migrates master recordings to an open broadcast-waveform container every eight years and keeps the previous generation for one cycle.",
      },
      {
        facet: "checksum-audit",
        title: "Weekly integrity audit",
        text: "HSA verifies SHA-256 manifests weekly across 2.4 petabytes and quarantines any object that fails two audits in a row.",
      },
      {
        facet: "replication-topology",
        title: "Replication topology",
        text: "Three copies of unique material live in two cities plus an offline tape vault under the OPS-3 replication rule.",
      },
      {
        facet: "catalogue-metadata",
        title: "Catalogue metadata profile",
        text: "Every Harrowgate item carries a persistent identifier, a provenance event log and a rights statement in the OPS-3 profile.",
      },
      {
        facet: "media-degradation",
        title: "Tape degradation and re-housing",
        text: "Magnetic tape in the HSA vault loses about one decibel of signal per decade, so tapes are baked and re-housed before a third play.",
      },
      {
        facet: "playback-equipment",
        title: "Playback machine pool",
        text: "HSA keeps 14 calibrated tape machines and a stock of spare heads because new transports are no longer manufactured.",
      },
      {
        facet: "access-copies",
        title: "Listening copy pipeline",
        text: "Listening copies are transcoded to 320-kilobit streams and served from a separate cache so masters never stream directly.",
      },
      {
        facet: "rights-clearance",
        title: "Rights clearance waves",
        text: "Rights clearance for the Harrowgate broadcast collection expires in waves, and 8% of items are restricted to on-site listening.",
      },
      {
        facet: "disaster-recovery",
        title: "Disaster recovery rehearsal",
        text: "The HSA disaster plan restores the catalogue from the tape vault within 30 days and rehearses a partial restore every year.",
      },
    ],
    distractors: [
      {
        facet: "format-migration",
        title: "Migration cycle note",
        text: "Every eight years Harrowgate moves its masters to an open broadcast-waveform container and retains the older generation for a cycle.",
      },
      {
        facet: "format-migration",
        title: "Container target summary",
        text: "The HSA format cycle runs every eight years to an open broadcast-waveform target, with the previous generation kept on hand.",
      },
      {
        facet: "checksum-audit",
        title: "Audit cadence note",
        text: "Weekly SHA-256 manifest checks cover 2.4 petabytes at Harrowgate, and an object failing two audits is quarantined.",
      },
    ],
    queries: [
      {
        synthesisType: "thematic_overview",
        query: "Summarise how the Harrowgate Sound Archive keeps its masters readable, verified and replicated.",
        facets: ["format-migration", "checksum-audit", "replication-topology"],
      },
      {
        synthesisType: "temporal_evolution",
        query: "How does an HSA tape move from degradation checks through migration to an access copy over its working life?",
        facets: ["media-degradation", "format-migration", "access-copies"],
      },
      {
        synthesisType: "comparative",
        query: "How do rights statements and playback equipment constrain public access at Harrowgate?",
        facets: ["rights-clearance", "playback-equipment", "catalogue-metadata"],
      },
      {
        synthesisType: "causal_chain",
        query: "Why does Harrowgate quarantine objects, and how do the replication rule and disaster plan cover the loss?",
        facets: ["checksum-audit", "replication-topology", "disaster-recovery"],
      },
      {
        synthesisType: "thematic_overview",
        query: "Give an overview of the OPS-3 duties Harrowgate meets for metadata, migration and disaster recovery.",
        facets: ["catalogue-metadata", "format-migration", "disaster-recovery"],
      },
    ],
  },
  {
    key: "grid",
    label: "Grid-scale battery chemistry",
    entities: ["Aurelia Grid (AG)", "Bramble Point storage", "sodium-ion pilot"],
    facets: [
      {
        facet: "cell-chemistry",
        title: "Cell chemistry blocks",
        text: "Bramble Point runs lithium iron phosphate cells in its first two blocks and a sodium-ion pilot in the third.",
      },
      {
        facet: "thermal-runaway",
        title: "Thermal runaway propagation study",
        text: "Aurelia Grid's propagation study shows a module-level barrier stops thermal runaway from crossing into the next rack.",
      },
      {
        facet: "cycle-life",
        title: "Cycle life at 25 degrees",
        text: "The LFP blocks at Bramble Point keep 82% capacity after 6,000 cycles at 25 degrees Celsius.",
      },
      {
        facet: "state-of-charge-estimation",
        title: "State-of-charge estimation",
        text: "State of charge is estimated with a Kalman filter over cell voltage and current, then reconciled against a weekly full charge.",
      },
      {
        facet: "inverter-interface",
        title: "Inverter grid interface",
        text: "Bramble Point inverters provide 40 milliseconds of synthetic inertia and ride through voltage dips to 0.7 per unit.",
      },
      {
        facet: "market-revenue-stacking",
        title: "Revenue stacking",
        text: "Aurelia Grid stacks frequency response, capacity and arbitrage revenue, and arbitrage alone covers 45% of the site fixed costs.",
      },
      {
        facet: "fire-suppression",
        title: "Rack suppression and deluge",
        text: "The site uses aerosol suppression in each rack plus a deluge system sized for a two-rack fire.",
      },
      {
        facet: "second-life-repurposing",
        title: "Second-life block rebuild",
        text: "Retired transit packs are screened for 70% capacity and rebuilt into a two-megawatt second-life block.",
      },
      {
        facet: "supply-of-critical-minerals",
        title: "Critical mineral sourcing",
        text: "Aurelia Grid holds 90 days of cell stock and has qualified two cathode suppliers outside a single region.",
      },
    ],
    distractors: [
      {
        facet: "cycle-life",
        title: "Capacity retention note",
        text: "After 6,000 cycles at 25 degrees Celsius the LFP blocks at Bramble Point still hold 82% of their capacity.",
      },
      {
        facet: "cycle-life",
        title: "Cycling summary",
        text: "Bramble Point's lithium iron phosphate blocks retain 82% capacity across 6,000 cycles run at 25 degrees.",
      },
      {
        facet: "thermal-runaway",
        title: "Barrier note",
        text: "A module-level barrier at Bramble Point halts thermal runaway before it crosses into the neighbouring rack.",
      },
    ],
    queries: [
      {
        synthesisType: "temporal_evolution",
        query: "How does Bramble Point move from chemistry selection through cycling to second-life reuse?",
        facets: ["cell-chemistry", "cycle-life", "second-life-repurposing"],
      },
      {
        synthesisType: "comparative",
        query: "How do the LFP blocks compare with the sodium-ion pilot in chemistry, cycling and mineral sourcing?",
        facets: ["cell-chemistry", "cycle-life", "supply-of-critical-minerals"],
      },
      {
        synthesisType: "causal_chain",
        query: "Why does Aurelia Grid rely on module barriers and rack suppression, and what happens to state-of-charge estimation after a fault?",
        facets: ["thermal-runaway", "fire-suppression", "state-of-charge-estimation"],
      },
      {
        synthesisType: "thematic_overview",
        query:
          "Summarise how Bramble Point earns revenue and meets grid obligations through inverter behaviour and state-of-charge accuracy.",
        facets: ["inverter-interface", "market-revenue-stacking", "state-of-charge-estimation"],
      },
      {
        synthesisType: "temporal_evolution",
        query: "How did Aurelia Grid's mineral sourcing and second-life plan evolve alongside the chemistry choice at Bramble Point?",
        facets: ["supply-of-critical-minerals", "second-life-repurposing", "cell-chemistry"],
      },
    ],
  },
];

function crossdocDocId(domainKey: string, facet: string): string {
  return `cd:${domainKey}:${facet}`;
}

function crossdocTheme(domainKey: string, facet: string): string {
  return `${domainKey}/${facet}`;
}

function crossdocDocsForDomain(domain: CrossdocDomain): SuiteDocument[] {
  const docs: SuiteDocument[] = [];
  for (const facet of domain.facets) {
    docs.push({
      id: crossdocDocId(domain.key, facet.facet),
      title: facet.title,
      text: facet.text,
      theme: crossdocTheme(domain.key, facet.facet),
    });
  }
  for (const [index, distractor] of domain.distractors.entries()) {
    docs.push({
      id: `cd:${domain.key}:dup${index + 1}`,
      title: distractor.title,
      text: distractor.text,
      theme: crossdocTheme(domain.key, distractor.facet),
    });
  }
  return docs;
}

function crossdocQueryFor(domain: CrossdocDomain, spec: CrossdocQuerySpec, position: number): ExtendedSuiteQuery {
  const required = spec.facets.map((facet) => crossdocDocId(domain.key, facet));
  const themes = spec.facets.map((facet) => crossdocTheme(domain.key, facet));
  const relevance: Record<string, number> = {};
  for (const id of required) relevance[id] = 2;
  for (const distractor of domain.distractors) {
    if (!spec.facets.includes(distractor.facet)) continue;
    const id = `cd:${domain.key}:dup${domain.distractors.indexOf(distractor) + 1}`;
    relevance[id] = 1;
  }
  return {
    id: `q:cd:${domain.key}:${position}`,
    query: spec.query,
    relevance,
    required,
    themes,
    facets: [...spec.facets],
    synthesisType: spec.synthesisType,
  };
}

interface CrossdocEntry {
  domainKey: string;
  query: ExtendedSuiteQuery;
}

/**
 * `quick` keeps one query per synthesis family, each from a different domain,
 * plus every document of those domains (so the paraphrase distractors stay in
 * play and redundancy8 remains meaningful). Larger scales keep everything.
 */
function selectCrossdocEntries(entries: readonly CrossdocEntry[], quota: number): CrossdocEntry[] {
  if (entries.length <= quota) return [...entries];
  const selected: CrossdocEntry[] = [];
  const usedTypes = new Set<SynthesisType>();
  const usedDomains = new Set<string>();
  for (const entry of entries) {
    if (selected.length >= quota) break;
    const type = entry.query.synthesisType;
    if (type === undefined || usedTypes.has(type) || usedDomains.has(entry.domainKey)) continue;
    usedTypes.add(type);
    usedDomains.add(entry.domainKey);
    selected.push(entry);
  }
  for (const entry of entries) {
    if (selected.length >= quota) break;
    if (selected.includes(entry)) continue;
    selected.push(entry);
  }
  return selected;
}

function buildCrossdocSlice(quota: number): ExtendedSuiteSlice {
  const docsByDomain = new Map<string, SuiteDocument[]>();
  const entries: CrossdocEntry[] = [];
  for (const domain of CROSSDOC_DOMAINS) {
    docsByDomain.set(domain.key, crossdocDocsForDomain(domain));
    for (const [index, spec] of domain.queries.entries()) {
      entries.push({ domainKey: domain.key, query: crossdocQueryFor(domain, spec, index + 1) });
    }
  }

  const selected = selectCrossdocEntries(entries, Math.max(1, quota));
  const keptDomains = new Set(selected.map((entry) => entry.domainKey));
  const docs: SuiteDocument[] = [];
  for (const domain of CROSSDOC_DOMAINS) {
    if (!keptDomains.has(domain.key)) continue;
    docs.push(...(docsByDomain.get(domain.key) ?? []));
  }
  const keptDocIds = new Set(docs.map((doc) => doc.id));
  const queries = selected
    .map((entry) => entry.query)
    .map((query) => ({
      ...query,
      relevance: Object.fromEntries(Object.entries(query.relevance).filter(([id]) => keptDocIds.has(id))),
      required: (query.required ?? []).filter((id) => keptDocIds.has(id)),
    }))
    .filter((query) => (query.required ?? []).length > 0);

  const types = new Set(queries.map((query) => query.synthesisType));
  return {
    id: "crossdoc_synthesis",
    label: "Cross-Document Synthesis (theme coverage, evidence recall, non-redundancy)",
    description:
      "Authored multi-domain corpus where every question needs three to five complementary facet documents from distinct themes, and near-duplicate paraphrase distractors punish single-facet retrieval.",
    primaryMetric: "mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8)",
    docs,
    queries,
    source: "authored",
    splitHash: splitHashOf(docs, queries),
    notes: [
      `${docs.length} documents across ${new Set(docs.map((doc) => doc.theme?.split("/")[0] ?? "")).size} domains`,
      `${queries.length} synthesis queries covering ${types.size} synthesis families`,
      "each domain ships nine complementary facet documents plus three near-duplicate paraphrase distractors",
      "Redundancy@8 counts a returned document whose theme already appeared earlier in the top-8",
    ],
  };
}

/* --------------------------------------------------------------- scoring */

function outcomeMap(outcomes: readonly ExtendedOutcome[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const outcome of outcomes) map.set(outcome.id, outcome.ranked);
  return map;
}

/**
 * `multihop_hidden_bridge` score: `0.5 · AllSupport@5 + 0.5 · nDCG@10`, with
 * `supportRecall@5` reported alongside and a per-hop-depth breakdown.
 */
export function scoreMultihopHiddenBridge(
  slice: ExtendedSuiteSlice,
  outcomes: readonly ExtendedOutcome[],
): MultihopScore {
  const ranked = outcomeMap(outcomes);
  const perQuery: Array<{ hopDepth: number; allSupport5: number; ndcg10: number; supportRecall5: number; score: number }> = [];

  for (const query of slice.queries) {
    const ranking = ranked.get(query.id) ?? [];
    const relevant = new Map(Object.entries(query.relevance));
    const required = query.required ?? [...relevant.keys()];
    const top5 = new Set(ranking.slice(0, 5));
    const allSupport5 = required.length > 0 && required.every((id) => top5.has(id)) ? 1 : 0;
    const ndcg10 = ndcgAtK(ranking, relevant, 10);
    const supportRecall5 = recallAtK(ranking, new Set(required), 5);
    perQuery.push({
      hopDepth: query.hopDepth ?? required.length,
      allSupport5,
      ndcg10,
      supportRecall5,
      score: 0.5 * allSupport5 + 0.5 * ndcg10,
    });
  }

  const sums = new Map<string, { score: number; allSupport5: number; ndcg10: number }>();
  for (const row of perQuery) {
    const key = `${row.hopDepth}hop`;
    const bucket = sums.get(key) ?? { score: 0, allSupport5: 0, ndcg10: 0 };
    bucket.score += row.score;
    bucket.allSupport5 += row.allSupport5;
    bucket.ndcg10 += row.ndcg10;
    sums.set(key, bucket);
  }
  const byHopDepth: Record<string, { queries: number; score: number; allSupport5: number; ndcg10: number }> = {};
  for (const [key, bucket] of sums.entries()) {
    const queries = perQuery.filter((row) => `${row.hopDepth}hop` === key).length;
    byHopDepth[key] = {
      queries,
      score: round(queries === 0 ? 0 : bucket.score / queries),
      allSupport5: round(queries === 0 ? 0 : bucket.allSupport5 / queries),
      ndcg10: round(queries === 0 ? 0 : bucket.ndcg10 / queries),
    };
  }

  return {
    score: round(mean(perQuery.map((row) => row.score))),
    metrics: {
      allSupport5: round(mean(perQuery.map((row) => row.allSupport5))),
      ndcg10: round(mean(perQuery.map((row) => row.ndcg10))),
      supportRecall5: round(mean(perQuery.map((row) => row.supportRecall5))),
    },
    byHopDepth,
  };
}

/**
 * Fraction of the top-8 that repeats a theme already seen earlier in the same
 * top-8. Eight documents from eight distinct themes score 0; eight documents
 * from one theme score 7/8.
 */
export function redundancyAt8(ranked: readonly string[], themeByDoc: ReadonlyMap<string, string>): number {
  const top = ranked.slice(0, 8);
  if (top.length <= 1) return 0;
  const seen = new Set<string>();
  let repeats = 0;
  for (const id of top) {
    const theme = themeByDoc.get(id);
    if (theme === undefined) continue;
    if (seen.has(theme)) {
      repeats += 1;
      continue;
    }
    seen.add(theme);
  }
  return repeats / top.length;
}

/** Fraction of `query.themes` covered by the top-8. */
export function themeCoverageAt8(
  ranked: readonly string[],
  themes: readonly string[],
  themeByDoc: ReadonlyMap<string, string>,
): number {
  if (themes.length === 0) return 0;
  const covered = new Set<string>();
  for (const id of ranked.slice(0, 8)) {
    const theme = themeByDoc.get(id);
    if (theme !== undefined && themes.includes(theme)) covered.add(theme);
  }
  return covered.size / themes.length;
}

export function scoreCrossdocSynthesis(
  slice: ExtendedSuiteSlice,
  outcomes: readonly ExtendedOutcome[],
): CrossdocScore {
  const ranked = outcomeMap(outcomes);
  const themeByDoc = new Map(slice.docs.map((doc) => [doc.id, doc.theme ?? ""]));
  const perQuery: Array<{
    synthesisType: SynthesisType;
    themeCoverage8: number;
    evidenceRecall8: number;
    redundancy8: number;
    nonRedundancy8: number;
    score: number;
  }> = [];

  for (const query of slice.queries) {
    const ranking = ranked.get(query.id) ?? [];
    const themes = query.themes ?? [];
    const required = query.required ?? [];
    const themeCoverage8 = themeCoverageAt8(ranking, themes, themeByDoc);
    const evidenceRecall8 = recallAtK(ranking, new Set(required), 8);
    const redundancy8 = redundancyAt8(ranking, themeByDoc);
    const nonRedundancy8 = 1 - redundancy8;
    perQuery.push({
      synthesisType: query.synthesisType ?? "thematic_overview",
      themeCoverage8,
      evidenceRecall8,
      redundancy8,
      nonRedundancy8,
      score: mean([themeCoverage8, evidenceRecall8, nonRedundancy8]),
    });
  }

  const bySynthesisType = {} as CrossdocScore["bySynthesisType"];
  for (const type of SYNTHESIS_TYPES) {
    const rows = perQuery.filter((row) => row.synthesisType === type);
    bySynthesisType[type] = {
      queries: rows.length,
      score: round(mean(rows.map((row) => row.score))),
      themeCoverage8: round(mean(rows.map((row) => row.themeCoverage8))),
      evidenceRecall8: round(mean(rows.map((row) => row.evidenceRecall8))),
      nonRedundancy8: round(mean(rows.map((row) => row.nonRedundancy8))),
    };
  }

  const meanRedundancy = mean(perQuery.map((row) => row.redundancy8));
  return {
    score: round(mean(perQuery.map((row) => row.score))),
    metrics: {
      themeCoverage8: round(mean(perQuery.map((row) => row.themeCoverage8))),
      evidenceRecall8: round(mean(perQuery.map((row) => row.evidenceRecall8))),
      nonRedundancy8: round(1 - meanRedundancy),
      redundancy8: round(meanRedundancy),
    },
    bySynthesisType,
  };
}

/* --------------------------------------------------------------- loaders */

export function extendedScaleQuota(scale: Scale): Record<ExtendedSuiteId, number> {
  return EXTENDED_SCALE_QUOTAS[scale];
}

export async function loadExtendedSuite(
  id: ExtendedSuiteId,
  options: LoadSuiteOptions = {},
): Promise<ExtendedSuiteSlice> {
  const scale = options.scale ?? "standard";
  const cacheDir = resolveCacheDir(options.cacheDir);
  const quota = EXTENDED_SCALE_QUOTAS[scale][id];
  const strict = options.strictCache ?? scale !== "quick";
  switch (id) {
    case "multihop_hidden_bridge":
      return loadHiddenBridgeSlice(cacheDir, quota, scale, strict);
    case "crossdoc_synthesis":
      return buildCrossdocSlice(quota);
    default: {
      const exhaustive: never = id;
      throw new Error(`unknown extended suite: ${String(exhaustive)}`);
    }
  }
}

export async function loadExtendedSuites(
  scale: Scale,
  options: Omit<LoadSuiteOptions, "scale"> = {},
): Promise<ExtendedSuiteSlice[]> {
  const slices: ExtendedSuiteSlice[] = [];
  for (const id of EXTENDED_SUITE_ORDER) {
    slices.push(await loadExtendedSuite(id, { ...options, scale }));
  }
  return slices;
}

export type { Scale, SuiteDocument, SuiteQuery };
