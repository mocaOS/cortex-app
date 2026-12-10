/**
 * Gold-chain connectivity & typed-path reachability instrument (Wave 28 L1).
 *
 * Ontology-RAG (`arXiv:2612.05414`) argues that a multi-hop answer is only
 * reachable when the query's ontology seed and *every* required supporting
 * passage live on one path through the graph — and that a path made of
 * automatically extracted co-occurrences is not the same artefact as a path
 * made of curated, explicit edges. This module measures exactly those two
 * things separately so a suite report can say "the gold chain is connected"
 * and "the connected chain is *typed*" as different numbers:
 *
 *   1. `buildAutoEntityConnectivityGraph()` turns a frozen document slice into
 *      a doc↔entity incidence map plus the doc↔doc `auto_entity` bridge graph,
 *      using the same zero-LLM `extractAutoEntities()` the write path uses.
 *   2. `measureGoldChainConnectivity()` answers, per query: are all required
 *      passages in one component, are they reachable from the query's seed
 *      entity within the hop budget, and is that same chain reachable over
 *      typed-only edges (curated relations, explicit/primary mentions,
 *      evidence links)?
 *   3. `extractConnectivityGraphFromEngine()` reads a live `CortexEngine`
 *      scope. The Wave 28 tables (`subject_mentions`, `evidence_links`) are
 *      probed through `sqlite_master`, so the instrument runs unchanged both
 *      before and after the schema/engine wiring lands.
 *
 * Everything here is pure except the engine reader, which only issues reads.
 * No model call, no URL, no clock: the same slice always yields the same
 * report and the same Markdown.
 */

import {
  extractAutoEntities,
  normalizeAutoEntityName,
  type CortexEngine,
} from "@mocaos/cortex-core";

/* ------------------------------------------------------------------ types */

export interface ConnectivityDocument {
  id: string;
  title: string;
  text: string;
}

export interface ConnectivityQuery {
  id: string;
  query: string;
  /** Documents the gold chain must contain, all of them. */
  required: string[];
  /** Hop budget; defaults to `max(1, required.length)`. */
  hopDepth?: number;
}

export type ConnectivityEdgeKind =
  | "auto_entity"
  | "subject_mention"
  | "typed_relation"
  | "evidence_link";

/**
 * One undirected doc↔doc bridge. Endpoints are canonicalised
 * (`srcDocId < dstDocId`) so a graph built in any row order dedupes and renders
 * identically. `bridgeKey` names the entity / predicate / link that justifies
 * the edge; `mentionClasses` keeps the mention taxonomy (`primary`,
 * `explicit`, `incidental`, …) that decides whether the edge counts as typed.
 */
export interface ConnectivityEdge {
  srcDocId: string;
  dstDocId: string;
  bridgeKey: string;
  kind: ConnectivityEdgeKind;
  mentionClasses?: readonly string[];
}

export interface QueryConnectivityOutcome {
  queryId: string;
  hopDepth: number;
  requiredCount: number;
  /** At least one required passage is reachable from the seed entity. */
  seedConnected: boolean;
  /** Every required passage in one component *and* within the hop budget. */
  chainConnected: boolean;
  /** Same test over typed-only edges (no `auto_entity` bridges). */
  typedPathReachable: boolean;
  /** Required passages reachable from the seed set within the hop budget. */
  reachableRequiredCount: number;
  /** No corpus entity name occurs in the query text. */
  missingSeed: boolean;
  /** Longest shortest-path distance over the gold chain, or `null`. */
  shortestSpanHops: number | null;
}

export interface DepthConnectivitySummary {
  hopDepth: number;
  queries: number;
  completeChainRate: number;
  typedPathRate: number;
  missingSeedRate: number;
  meanRequiredCoverage: number;
}

export interface SuiteConnectivityReport {
  suiteId: string;
  totalQueries: number;
  completeChainRate: number;
  typedPathRate: number;
  missingSeedRate: number;
  meanRequiredCoverage: number;
  byDepth: DepthConnectivitySummary[];
  perQuery: QueryConnectivityOutcome[];
}

/** Pure output of `buildAutoEntityConnectivityGraph()`. */
export interface AutoConnectivityGraph {
  /** docId -> normalized entity names mentioned by that document. */
  docEntities: Map<string, Set<string>>;
  /** normalized entity name -> docIds that mention it. */
  entityDocuments: Map<string, Set<string>>;
  /** normalized name -> best surface form seen by the extractor. */
  entityDisplayNames: Map<string, string>;
  /** doc↔doc `auto_entity` bridges derived from shared mentions. */
  edges: ConnectivityEdge[];
}

/** Which live tables the engine reader found (Wave 28 tables are optional). */
export interface EngineConnectivityTables {
  autoEntityLinks: boolean;
  entityLinks: boolean;
  relations: boolean;
  subjectMentions: boolean;
  evidenceLinks: boolean;
}

/** Live-scope extraction: all-edge graph plus its typed-only projection. */
export interface EngineConnectivityGraph {
  scopeId: string;
  documentIds: string[];
  /** docId -> normalized names, every source (auto + curated). */
  docEntities: Map<string, Set<string>>;
  /** docId -> normalized names from curated/explicit sources only. */
  typedDocEntities: Map<string, Set<string>>;
  edges: ConnectivityEdge[];
  typedEdges: ConnectivityEdge[];
  tables: EngineConnectivityTables;
}

/* -------------------------------------------------------------- constants */

/**
 * A gold chain of `h` hops still needs a decision horizon of at least four
 * hops: the query seed passage is not itself a supporting passage, so a 2-hop
 * question spans seed → passage → bridge → passage.
 */
const CONNECTIVITY_SPAN_FLOOR = 4;

/** Small entity document sets become a clique; bigger ones a deterministic chain. */
const MAX_CLIQUE_DOCS = 6;

/** Bound on evidence documents paired through one curated relation. */
const MAX_RELATION_DOCS_PER_SIDE = 8;

/** Auto-KG promotion marks its own writes; those never become typed edges. */
const AUTO_GRAPH_CREATED_BY = "system:auto-kg";

const SAFE_COLUMN_NAME = /^[a-z][a-z0-9_]*$/;

/* --------------------------------------------------------------- graph ops */

function addIncidence(
  map: Map<string, Set<string>>,
  docId: string,
  entityName: string,
): void {
  if (docId.length === 0) return;
  const key = normalizeAutoEntityName(entityName);
  if (key.length < 2) return;
  let docs = map.get(docId);
  if (!docs) {
    docs = new Set<string>();
    map.set(docId, docs);
  }
  docs.add(key);
}

function invertIncidence(
  docEntities: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const entityDocuments = new Map<string, Set<string>>();
  for (const [docId, entities] of docEntities) {
    for (const entity of entities) {
      const key = normalizeAutoEntityName(entity);
      if (key.length < 2) continue;
      let docs = entityDocuments.get(key);
      if (!docs) {
        docs = new Set<string>();
        entityDocuments.set(key, docs);
      }
      docs.add(docId);
    }
  }
  return entityDocuments;
}

/** Copies + normalizes a caller-supplied incidence map. */
function copyIncidence(
  docEntities: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const copy = new Map<string, Set<string>>();
  for (const [docId, entities] of docEntities) {
    for (const entity of entities) addIncidence(copy, docId, entity);
  }
  return copy;
}

function sortIncidence(map: Map<string, Set<string>>): void {
  for (const [docId, entities] of map) {
    map.set(docId, new Set([...entities].sort()));
  }
}

/**
 * One undirected edge with canonical endpoints. `mentionClasses` is sorted and
 * de-duplicated so two runs that see the same mention taxonomy render the same.
 */
function makeConnectivityEdge(
  left: string,
  right: string,
  bridgeKey: string,
  kind: ConnectivityEdgeKind,
  mentionClasses?: readonly string[],
): ConnectivityEdge {
  const [srcDocId, dstDocId] = left <= right ? [left, right] : [right, left];
  const edge: ConnectivityEdge = { srcDocId, dstDocId, bridgeKey, kind };
  if (mentionClasses && mentionClasses.length > 0) {
    const classes = [...new Set(mentionClasses.map((value) => value.trim()).filter(Boolean))].sort();
    if (classes.length > 0) edge.mentionClasses = classes;
  }
  return edge;
}

function edgeKey(edge: ConnectivityEdge): string {
  return `${edge.srcDocId}\u0000${edge.dstDocId}\u0000${edge.kind}\u0000${edge.bridgeKey}`;
}

/** Dedupes (unioning mention classes), drops self-loops, sorts deterministically. */
function normalizeEdges(edges: readonly ConnectivityEdge[]): ConnectivityEdge[] {
  const byKey = new Map<string, ConnectivityEdge>();
  for (const edge of edges) {
    if (edge.srcDocId.length === 0 || edge.dstDocId.length === 0) continue;
    if (edge.srcDocId === edge.dstDocId) continue;
    const canonical = makeConnectivityEdge(
      edge.srcDocId,
      edge.dstDocId,
      edge.bridgeKey,
      edge.kind,
      edge.mentionClasses,
    );
    const key = edgeKey(canonical);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, canonical);
      continue;
    }
    const classes = [...(existing.mentionClasses ?? []), ...(canonical.mentionClasses ?? [])];
    if (classes.length > 0) existing.mentionClasses = [...new Set(classes)].sort();
  }
  return [...byKey.values()].sort(
    (a, b) =>
      a.srcDocId.localeCompare(b.srcDocId) ||
      a.dstDocId.localeCompare(b.dstDocId) ||
      a.kind.localeCompare(b.kind) ||
      a.bridgeKey.localeCompare(b.bridgeKey),
  );
}

/**
 * Doc↔doc edges from an entity incidence map.
 *
 * Small document sets are a clique (two passages sharing a name are one hop
 * apart). A name mentioned by many passages would be quadratic, so those
 * become a deterministic chain in sorted docId order: connectivity is preserved
 * and no single hub name can turn one mention into an all-pairs blow-up.
 */
function edgesFromIncidence(
  entityDocuments: ReadonlyMap<string, ReadonlySet<string>>,
  kind: ConnectivityEdgeKind,
  mentionClasses?: readonly string[] | ((entity: string) => readonly string[] | undefined),
): ConnectivityEdge[] {
  const classesFor = (entity: string): readonly string[] | undefined =>
    typeof mentionClasses === "function" ? mentionClasses(entity) : mentionClasses;
  const edges: ConnectivityEdge[] = [];
  const entities = [...entityDocuments.keys()].sort();
  for (const entity of entities) {
    const docs = [...(entityDocuments.get(entity) ?? [])].sort();
    if (docs.length < 2) continue;
    if (docs.length <= MAX_CLIQUE_DOCS) {
      for (let left = 0; left < docs.length; left += 1) {
        for (let right = left + 1; right < docs.length; right += 1) {
          edges.push(
            makeConnectivityEdge(
              docs[left] as string,
              docs[right] as string,
              entity,
              kind,
              classesFor(entity),
            ),
          );
        }
      }
      continue;
    }
    for (let index = 1; index < docs.length; index += 1) {
      edges.push(
        makeConnectivityEdge(
          docs[index - 1] as string,
          docs[index] as string,
          entity,
          kind,
          classesFor(entity),
        ),
      );
    }
  }
  return edges;
}

function adjacencyFromEdges(edges: readonly ConnectivityEdge[]): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>();
  const link = (from: string, to: string): void => {
    let neighbours = adjacency.get(from);
    if (!neighbours) {
      neighbours = new Set<string>();
      adjacency.set(from, neighbours);
    }
    neighbours.add(to);
  };
  for (const edge of edges) {
    link(edge.srcDocId, edge.dstDocId);
    link(edge.dstDocId, edge.srcDocId);
  }
  return adjacency;
}

/** Multi-source BFS hop distance; unreachable nodes are simply absent. */
function bfsDistances(
  sources: Iterable<string>,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, number> {
  const distances = new Map<string, number>();
  const queue: string[] = [];
  for (const source of [...sources].sort()) {
    if (distances.has(source)) continue;
    distances.set(source, 0);
    queue.push(source);
  }
  let head = 0;
  while (head < queue.length) {
    const node = queue[head] as string;
    head += 1;
    const next = (distances.get(node) as number) + 1;
    for (const neighbour of adjacency.get(node) ?? []) {
      if (distances.has(neighbour)) continue;
      distances.set(neighbour, next);
      queue.push(neighbour);
    }
  }
  return distances;
}

/** True when every node lies in one component of the (undirected) graph. */
function allInOneComponent(
  nodes: readonly string[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const unique = [...new Set(nodes)].sort();
  if (unique.length <= 1) return true;
  const start = unique[0] as string;
  const seen = new Set<string>([start]);
  const queue = [start];
  let head = 0;
  while (head < queue.length) {
    const node = queue[head] as string;
    head += 1;
    for (const neighbour of adjacency.get(node) ?? []) {
      if (seen.has(neighbour)) continue;
      seen.add(neighbour);
      queue.push(neighbour);
    }
  }
  return unique.every((node) => seen.has(node));
}

/** Structural edges are typed; incidental-only mentions are not. */
export function isTypedConnectivityEdge(edge: ConnectivityEdge): boolean {
  const classes = edge.mentionClasses ?? [];
  if (classes.some((value) => value === "incidental" || value === "auto" || value === "co_occurs")) {
    return false;
  }
  if (classes.some((value) => value === "primary" || value === "explicit")) return true;
  return edge.kind === "typed_relation" || edge.kind === "evidence_link" || edge.kind === "subject_mention";
}

/* ---------------------------------------------------------- seed matching */

/**
 * The seed half of `buildAutoEntityConnectivityGraph()`: normalized entity
 * names (titles included, because the extractor treats a title as an entity)
 * that occur as a phrase in the query text.
 *
 * Matching is whole-name phrase matching over `normalizeAutoEntityName()` on
 * both sides, so punctuation and case never hide a seed while a substring of a
 * longer word never invents one.
 */
export function matchQuerySeedDocuments(
  queryText: string,
  entityDocuments: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const normalizedQuery = normalizeAutoEntityName(queryText);
  if (normalizedQuery.length === 0) return [];
  const padded = ` ${normalizedQuery} `;
  const seeds = new Set<string>();
  for (const [entity, docs] of entityDocuments) {
    if (entity.length < 2) continue;
    if (!padded.includes(` ${entity} `)) continue;
    for (const docId of docs) seeds.add(docId);
  }
  return [...seeds].sort();
}

/* --------------------------------------------------- auto-entity builder */

/**
 * Builds the doc↔entity incidence map and the `auto_entity` doc↔doc bridge
 * graph for a frozen slice. The text handed to the extractor is
 * `"<title>\n<text>"` so a titled passage keeps its structural title mention —
 * exactly the bridge a multi-hop question needs.
 */
export function buildAutoEntityConnectivityGraph(
  docs: readonly ConnectivityDocument[],
): AutoConnectivityGraph {
  const docEntities = new Map<string, Set<string>>();
  const entityDisplayNames = new Map<string, string>();
  for (const doc of docs) {
    if (doc.id.length === 0) continue;
    const mentions = extractAutoEntities(`${doc.title}\n${doc.text}`);
    for (const mention of mentions) {
      addIncidence(docEntities, doc.id, mention.normalizedName);
      if (!entityDisplayNames.has(mention.normalizedName)) {
        entityDisplayNames.set(mention.normalizedName, mention.displayName);
      }
    }
  }
  sortIncidence(docEntities);
  const entityDocuments = invertIncidence(docEntities);
  return {
    docEntities,
    entityDocuments,
    entityDisplayNames,
    edges: normalizeEdges(edgesFromIncidence(entityDocuments, "auto_entity")),
  };
}

/* ------------------------------------------------------------- measurement */

export interface MeasureGoldChainConnectivityInput {
  suiteId: string;
  docs: readonly ConnectivityDocument[];
  queries: readonly ConnectivityQuery[];
  /** Additional (usually typed) edges discovered outside the document text. */
  extraEdges?: readonly ConnectivityEdge[];
  /**
   * Pre-built docId -> normalized-entity incidence. When supplied the document
   * text is still expected to describe the same corpus, but extraction is
   * skipped so an engine-built graph can be measured verbatim.
   */
  docEntities?: ReadonlyMap<string, ReadonlySet<string>>;
}

function coverageOf(outcome: QueryConnectivityOutcome): number {
  return outcome.requiredCount === 0 ? 1 : outcome.reachableRequiredCount / outcome.requiredCount;
}

function rate(values: readonly boolean[]): number {
  return values.length === 0 ? 0 : values.filter(Boolean).length / values.length;
}

function meanCoverage(outcomes: readonly QueryConnectivityOutcome[]): number {
  if (outcomes.length === 0) return 0;
  return outcomes.reduce((sum, outcome) => sum + coverageOf(outcome), 0) / outcomes.length;
}

function aggregate(outcomes: readonly QueryConnectivityOutcome[]): {
  completeChainRate: number;
  typedPathRate: number;
  missingSeedRate: number;
  meanRequiredCoverage: number;
} {
  return {
    completeChainRate: rate(outcomes.map((outcome) => outcome.chainConnected)),
    typedPathRate: rate(outcomes.map((outcome) => outcome.typedPathReachable)),
    missingSeedRate: rate(outcomes.map((outcome) => outcome.missingSeed)),
    meanRequiredCoverage: meanCoverage(outcomes),
  };
}

/**
 * Measures the gold chain of every query.
 *
 * Per query the outcome is deliberately decomposed, not collapsed:
 *
 * - `missingSeed` — no corpus entity name occurs in the query text, so the
 *   chain can never be entered from the question.
 * - `seedConnected` — the seed set reaches at least one required passage
 *   (any distance).
 * - `chainConnected` — every required passage is in one component **and**
 *   within `max(hopDepth + 1, 4)` hops of the seed set.
 * - `typedPathReachable` — the same component/hop test over typed-only edges
 *   (`typed_relation`, `evidence_link`, `subject_mention`, explicit/primary
 *   mention classes); an `auto_entity` bridge alone never satisfies it.
 * - `shortestSpanHops` — the longest shortest-path distance across the gold
 *   chain, or `null` when a required passage is unreachable.
 */
export function measureGoldChainConnectivity(
  input: MeasureGoldChainConnectivityInput,
): SuiteConnectivityReport {
  const docEntities = input.docEntities
    ? copyIncidence(input.docEntities)
    : buildAutoEntityConnectivityGraph(input.docs).docEntities;
  sortIncidence(docEntities);
  const entityDocuments = invertIncidence(docEntities);
  const edges = normalizeEdges([
    ...edgesFromIncidence(entityDocuments, "auto_entity"),
    ...(input.extraEdges ?? []),
  ]);
  const typedEdges = normalizeEdges(edges.filter(isTypedConnectivityEdge));
  const adjacency = adjacencyFromEdges(edges);
  const typedAdjacency = adjacencyFromEdges(typedEdges);

  const perQuery: QueryConnectivityOutcome[] = [];
  for (const query of input.queries) {
    const required = [...new Set(query.required)];
    const hopDepth = query.hopDepth ?? Math.max(1, required.length);
    const spanLimit = Math.max(hopDepth + 1, CONNECTIVITY_SPAN_FLOOR);
    const seeds = matchQuerySeedDocuments(query.query, entityDocuments);
    const missingSeed = seeds.length === 0;

    const distances = bfsDistances(seeds, adjacency);
    const requiredDistances = required.map(
      (docId) => distances.get(docId) ?? Number.POSITIVE_INFINITY,
    );
    const reachableRequiredCount = requiredDistances.filter(
      (distance) => distance <= spanLimit,
    ).length;
    const seedConnected = !missingSeed && requiredDistances.some((distance) => Number.isFinite(distance));
    const componentConnected = allInOneComponent(required, adjacency);
    const chainConnected =
      !missingSeed &&
      (required.length === 0
        ? componentConnected
        : componentConnected && reachableRequiredCount === required.length);
    const shortestSpanHops = missingSeed
      ? null
      : required.length === 0
        ? 0
        : requiredDistances.every((distance) => Number.isFinite(distance))
          ? Math.max(0, ...requiredDistances)
          : null;

    const typedDistances = bfsDistances(seeds, typedAdjacency);
    const typedRequiredDistances = required.map(
      (docId) => typedDistances.get(docId) ?? Number.POSITIVE_INFINITY,
    );
    const typedComponentConnected = allInOneComponent(required, typedAdjacency);
    const typedPathReachable =
      !missingSeed &&
      (required.length === 0
        ? typedComponentConnected
        : typedComponentConnected &&
          typedRequiredDistances.every((distance) => distance <= spanLimit));

    perQuery.push({
      queryId: query.id,
      hopDepth,
      requiredCount: required.length,
      seedConnected,
      chainConnected,
      typedPathReachable,
      reachableRequiredCount,
      missingSeed,
      shortestSpanHops,
    });
  }

  const byDepth: DepthConnectivitySummary[] = [];
  const depths = [...new Set(perQuery.map((outcome) => outcome.hopDepth))].sort((a, b) => a - b);
  for (const hopDepth of depths) {
    const outcomes = perQuery.filter((outcome) => outcome.hopDepth === hopDepth);
    byDepth.push({
      hopDepth,
      queries: outcomes.length,
      ...aggregate(outcomes),
    });
  }

  return {
    suiteId: input.suiteId,
    totalQueries: perQuery.length,
    ...aggregate(perQuery),
    byDepth,
    perQuery,
  };
}

/* --------------------------------------------------------- engine reader */

function tableExists(engine: CortexEngine, table: string): boolean {
  const row = engine.db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ present: number }>(table);
  return row !== undefined && row !== null;
}

function tableColumns(engine: CortexEngine, table: string): string[] {
  if (!SAFE_COLUMN_NAME.test(table)) return [];
  const rows = engine.db
    .prepare(`PRAGMA table_info(${table})`)
    .all<{ name: string }>();
  return rows.map((row) => String(row.name)).filter((name) => SAFE_COLUMN_NAME.test(name));
}

/** First candidate column present in the table, in caller priority order. */
function pickColumn(columns: readonly string[], candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    if (columns.includes(candidate)) return candidate;
  }
  return undefined;
}

function selectList(columns: readonly string[]): string {
  const safe = columns.filter((column) => SAFE_COLUMN_NAME.test(column));
  const unique = [...new Set(safe)];
  return unique.length > 0 ? unique.join(", ") : "rowid";
}

function asString(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(asString).filter(Boolean);
  if (typeof value === "string" && value.length > 0) {
    const trimmed = value.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map(asString).filter(Boolean);
      } catch {
        // A non-JSON mention class is still a class.
      }
    }
    return [trimmed];
  }
  return [];
}

interface EntityMetaRow {
  id: string;
  name: string;
  normalized_name: string;
  kind: string | null;
  created_by: string;
}

interface AutoLinkRow {
  normalized_name: string;
  display_name: string;
  owner_id: string;
}

interface EntityLinkRow {
  subject_id: string;
  entity_id: string;
}

interface RelationRow {
  from_entity_id: string;
  to_entity_id: string;
  predicate: string;
}

function isAutoEntity(meta: EntityMetaRow | undefined): boolean {
  if (!meta) return false;
  return meta.kind === "auto" || meta.created_by === AUTO_GRAPH_CREATED_BY;
}

/**
 * Reads one live scope into a connectivity graph.
 *
 * - `auto_entity_links` → the derived doc↔entity layer, `auto_entity` edges.
 * - `entity_links` → curated subject mentions; entities the Auto-KG promoter
 *   created stay on the auto layer, curated entities become `subject_mention`
 *   edges with an `explicit` class.
 * - `relations` → entity↔entity predicates; a curated relation is projected
 *   onto the evidence documents that mention both endpoints as
 *   `typed_relation`. `co_occurs` relations and relations touching an
 *   Auto-KG entity stay auto (promotion must not manufacture typed paths).
 * - `subject_mentions` / `evidence_links` (Wave 28, optional) → read through
 *   `sqlite_master` and column introspection; absent tables are simply
 *   reported as `false` in `tables`.
 */
export function extractConnectivityGraphFromEngine(
  engine: CortexEngine,
  scopeId: string,
): EngineConnectivityGraph {
  const tables: EngineConnectivityTables = {
    autoEntityLinks: tableExists(engine, "auto_entity_links"),
    entityLinks: tableExists(engine, "entity_links"),
    relations: tableExists(engine, "relations"),
    subjectMentions: tableExists(engine, "subject_mentions"),
    evidenceLinks: tableExists(engine, "evidence_links"),
  };

  const entityMeta = new Map<string, EntityMetaRow>();
  if (tableExists(engine, "entities")) {
    const rows = engine.db
      .prepare(
        `SELECT id, name, normalized_name, kind, created_by
           FROM entities WHERE scope_id = ?`,
      )
      .all<EntityMetaRow>(scopeId);
    for (const row of rows) entityMeta.set(String(row.id), row);
  }

  /** Auto-derived incidence: auto_entity_links + Auto-KG promoted mentions. */
  const derivedDocEntities = new Map<string, Set<string>>();
  /** Every source, including curated mentions (the all-edge graph). */
  const autoDocEntities = new Map<string, Set<string>>();
  /** Curated/explicit incidence: curated entity_links + Wave 28 mentions. */
  const typedDocEntities = new Map<string, Set<string>>();
  /** Incidence restricted to recorded evidence (the passages a chain is made of). */
  const evidenceDocEntities = new Map<string, Set<string>>();
  /** Mention classes observed per curated entity name (absent = explicit). */
  const mentionClassesByEntity = new Map<string, Set<string>>();
  const edges: ConnectivityEdge[] = [];

  const evidenceIds = new Set<string>();
  if (tableExists(engine, "evidence")) {
    const rows = engine.db
      .prepare(`SELECT id FROM evidence WHERE scope_id = ? AND status = 'active'`)
      .all<{ id: string }>(scopeId);
    for (const row of rows) evidenceIds.add(String(row.id));
  }
  const addEvidenceIncidence = (docId: string, entityName: string): void => {
    if (evidenceIds.has(docId)) addIncidence(evidenceDocEntities, docId, entityName);
  };

  if (tables.autoEntityLinks) {
    const rows = engine.db
      .prepare(
        `SELECT normalized_name, display_name, owner_id
           FROM auto_entity_links WHERE scope_id = ?`,
      )
      .all<AutoLinkRow>(scopeId);
    for (const row of rows) {
      addIncidence(derivedDocEntities, String(row.owner_id), String(row.normalized_name));
      addIncidence(autoDocEntities, String(row.owner_id), String(row.normalized_name));
      addEvidenceIncidence(String(row.owner_id), String(row.normalized_name));
    }
  }

  if (tables.entityLinks) {
    const rows = engine.db
      .prepare(
        `SELECT subject_id, entity_id FROM entity_links WHERE scope_id = ?`,
      )
      .all<EntityLinkRow>(scopeId);
    for (const row of rows) {
      const meta = entityMeta.get(String(row.entity_id));
      const name = meta?.name ?? String(row.entity_id);
      addIncidence(autoDocEntities, String(row.subject_id), meta?.normalized_name ?? name);
      addEvidenceIncidence(
        String(row.subject_id),
        meta?.normalized_name ?? name,
      );
      if (isAutoEntity(meta)) {
        addIncidence(derivedDocEntities, String(row.subject_id), meta?.normalized_name ?? name);
      } else {
        addIncidence(typedDocEntities, String(row.subject_id), meta?.normalized_name ?? name);
      }
    }
  }

  if (tables.subjectMentions) {
    const columns = tableColumns(engine, "subject_mentions");
    const docColumn = pickColumn(columns, [
      "subject_id",
      "evidence_id",
      "doc_id",
      "owner_id",
      "subject",
    ]);
    const nameColumn = pickColumn(columns, ["normalized_name", "entity_name", "entity", "name"]);
    const entityColumn = columns.includes("entity_id") ? "entity_id" : undefined;
    const classColumn = pickColumn(columns, ["mention_class", "mention_type", "class", "kind"]);
    if (
      columns.includes("scope_id") &&
      docColumn !== undefined &&
      (nameColumn !== undefined || entityColumn !== undefined)
    ) {
      const projection = selectList(
        [docColumn, nameColumn ?? entityColumn ?? "", classColumn ?? ""].filter(Boolean),
      );
      const rows = engine.db
        .prepare(`SELECT ${projection} FROM subject_mentions WHERE scope_id = ?`)
        .all<Record<string, unknown>>(scopeId);
      for (const row of rows) {
        const docId = asString(row[docColumn]);
        if (docId.length === 0) continue;
        const meta = entityColumn ? entityMeta.get(asString(row[entityColumn])) : undefined;
        const rawName = meta?.normalized_name ??
          (nameColumn !== undefined ? asString(row[nameColumn]) : "");
        const name = normalizeAutoEntityName(rawName);
        if (name.length < 2) continue;
        const classes = classColumn !== undefined ? asStringArray(row[classColumn]) : [];
        const mentionClasses = classes.length > 0 ? classes : ["explicit"];
        // Every mention is an all-graph bridge; only non-incidental classes
        // reach the typed projection.
        addIncidence(autoDocEntities, docId, name);
        addEvidenceIncidence(docId, name);
        const incidental = mentionClasses.some(
          (value) => value === "incidental" || value === "auto" || value === "co_occurs",
        );
        if (incidental) continue;
        addIncidence(typedDocEntities, docId, name);
        const existing = mentionClassesByEntity.get(name) ?? new Set<string>();
        for (const value of mentionClasses) existing.add(value);
        mentionClassesByEntity.set(name, existing);
      }
    }
  }

  if (tables.relations) {
    const rows = engine.db
      .prepare(
        `SELECT from_entity_id, to_entity_id, predicate
           FROM relations WHERE scope_id = ?`,
      )
      .all<RelationRow>(scopeId);
    // Relations are entity↔entity; the gold chain lives on passages, so project
    // each relation onto the evidence documents that mention both endpoints.
    const relationIncidence = invertIncidence(
      evidenceDocEntities.size > 0 ? evidenceDocEntities : autoDocEntities,
    );
    for (const row of rows) {
      const fromMeta = entityMeta.get(String(row.from_entity_id));
      const toMeta = entityMeta.get(String(row.to_entity_id));
      if (!fromMeta || !toMeta) continue;
      const predicate = String(row.predicate);
      // Promotion writes `co_occurs` edges between Auto-KG entities: derived
      // structure, never a typed path.
      if (predicate === "co_occurs" || isAutoEntity(fromMeta) || isAutoEntity(toMeta)) continue;
      const fromDocs = [
        ...(relationIncidence.get(normalizeAutoEntityName(fromMeta.name)) ?? []),
      ].sort();
      const toDocs = [
        ...(relationIncidence.get(normalizeAutoEntityName(toMeta.name)) ?? []),
      ].sort();
      for (const fromDoc of fromDocs.slice(0, MAX_RELATION_DOCS_PER_SIDE)) {
        for (const toDoc of toDocs.slice(0, MAX_RELATION_DOCS_PER_SIDE)) {
          if (fromDoc === toDoc) continue;
          edges.push(
            makeConnectivityEdge(fromDoc, toDoc, predicate, "typed_relation"),
          );
        }
      }
    }
  }

  if (tables.evidenceLinks) {
    const columns = tableColumns(engine, "evidence_links");
    const fromColumn = pickColumn(columns, [
      "from_evidence_id",
      "src_evidence_id",
      "source_evidence_id",
      "from_doc_id",
      "from_id",
    ]);
    const toColumn = pickColumn(columns, [
      "to_evidence_id",
      "dst_evidence_id",
      "target_evidence_id",
      "to_doc_id",
      "to_id",
    ]);
    const bridgeColumn = pickColumn(columns, [
      "bridge_key",
      "predicate",
      "relation",
      "normalized_name",
    ]);
    if (columns.includes("scope_id") && fromColumn !== undefined && toColumn !== undefined) {
      const projection = selectList(
        [fromColumn, toColumn, bridgeColumn ?? ""].filter(Boolean),
      );
      const rows = engine.db
        .prepare(`SELECT ${projection} FROM evidence_links WHERE scope_id = ?`)
        .all<Record<string, unknown>>(scopeId);
      for (const row of rows) {
        const fromDoc = asString(row[fromColumn]);
        const toDoc = asString(row[toColumn]);
        if (fromDoc.length === 0 || toDoc.length === 0 || fromDoc === toDoc) continue;
        const bridgeKey =
          bridgeColumn !== undefined && asString(row[bridgeColumn]).length > 0
            ? asString(row[bridgeColumn])
            : "evidence_link";
        edges.push(makeConnectivityEdge(fromDoc, toDoc, bridgeKey, "evidence_link"));
      }
    }
  }

  // The derived co-occurrence layer: always present in the all-edge graph,
  // never in the typed projection.
  edges.push(
    ...edgesFromIncidence(invertIncidence(derivedDocEntities), "auto_entity"),
  );

  // Denormalized projection of the curated layer: shared explicit mentions
  // become `subject_mention` bridges. The class callback keeps a `primary`
  // mention labeled as such and defaults curated entity links to `explicit`.
  const typedEntityDocuments = invertIncidence(typedDocEntities);
  edges.push(
    ...edgesFromIncidence(
      typedEntityDocuments,
      "subject_mention",
      (entity) => [...(mentionClassesByEntity.get(entity) ?? ["explicit"])],
    ),
  );

  const documentIds = new Set<string>(evidenceIds);
  const allDocEntities = new Map<string, Set<string>>();
  for (const [docId, entities] of autoDocEntities) {
    for (const entity of entities) addIncidence(allDocEntities, docId, entity);
  }
  for (const [docId, entities] of typedDocEntities) {
    for (const entity of entities) addIncidence(allDocEntities, docId, entity);
  }
  for (const docId of allDocEntities.keys()) documentIds.add(docId);
  for (const edge of edges) {
    documentIds.add(edge.srcDocId);
    documentIds.add(edge.dstDocId);
  }
  sortIncidence(allDocEntities);
  sortIncidence(typedDocEntities);

  const normalizedEdges = normalizeEdges(edges);
  return {
    scopeId,
    documentIds: [...documentIds].sort(),
    docEntities: allDocEntities,
    typedDocEntities,
    edges: normalizedEdges,
    typedEdges: normalizeEdges(normalizedEdges.filter(isTypedConnectivityEdge)),
    tables,
  };
}

/* ----------------------------------------------------------- markdown */

function fixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) return "—";
  const rounded = Number(value.toFixed(digits));
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(digits);
}

const REPORT_HEADER = [
  "Suite",
  "Queries",
  "Complete chain",
  "Typed path",
  "Missing seed",
  "Required coverage",
];
const REPORT_DIVIDER = ["---", "---:", "---:", "---:", "---:", "---:"];
const DEPTH_HEADER = ["Suite", "Hop depth", ...REPORT_HEADER.slice(1)];
const DEPTH_DIVIDER = ["---", "---:", ...REPORT_DIVIDER.slice(1)];

/**
 * Renders the connectivity report as GitHub-flavored Markdown: one overall row
 * per suite, then the per-hop-depth breakdown in ascending hop order. Rates are
 * fixed at three decimals and timings do not exist here, so the same report
 * always renders byte-identically.
 */
export function formatConnectivityReport(
  reports: readonly SuiteConnectivityReport[],
): string {
  const lines: string[] = ["### Gold-chain connectivity", ""];
  if (reports.length === 0) {
    lines.push("_No connectivity reports._");
    return lines.join("\n");
  }

  lines.push(`| ${REPORT_HEADER.join(" | ")} |`);
  lines.push(`| ${REPORT_DIVIDER.join(" | ")} |`);
  for (const report of reports) {
    lines.push(
      `| ${[
        report.suiteId,
        String(report.totalQueries),
        fixed(report.completeChainRate, 3),
        fixed(report.typedPathRate, 3),
        fixed(report.missingSeedRate, 3),
        fixed(report.meanRequiredCoverage, 3),
      ].join(" | ")} |`,
    );
  }

  const depthRows = reports.flatMap((report) =>
    report.byDepth.map((depth) => ({ suiteId: report.suiteId, depth })),
  );
  if (depthRows.length > 0) {
    lines.push("");
    lines.push("#### By hop depth");
    lines.push("");
    lines.push(`| ${DEPTH_HEADER.join(" | ")} |`);
    lines.push(`| ${DEPTH_DIVIDER.join(" | ")} |`);
    for (const { suiteId, depth } of depthRows) {
      lines.push(
        `| ${[
          suiteId,
          String(depth.hopDepth),
          String(depth.queries),
          fixed(depth.completeChainRate, 3),
          fixed(depth.typedPathRate, 3),
          fixed(depth.missingSeedRate, 3),
          fixed(depth.meanRequiredCoverage, 3),
        ].join(" | ")} |`,
      );
    }
  }

  return lines.join("\n");
}
