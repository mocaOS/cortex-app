/**
 * Expanded 160-query Abstention Calibration Corpus (10 categories x 16 probes).
 *
 * Built as a strict superset of the original 90-query corpus: every one of the
 * nine baseline categories gains six additional probes and an explicit
 * `ambiguous_query` category with sixteen underspecified probes is added.
 *
 * Determinism and split discipline (doc 22 §3):
 *   - 160 deterministic probes, 16 per category across 10 categories.
 *   - 40% `dev` / 60% `test` split, stratified by category with a locked
 *     SHA-256 `EXPANDED_SPLIT_HASH` over the exact ID assignment.
 *   - Threshold selection happens ONLY on `dev`; `test` is evaluated once at
 *     the selected threshold.
 *
 * All product names, identifiers and values are fictional. No hostname, IP,
 * private URL or API key is committed here.
 */

import {
  AS_OF_VALID,
  BELIEFS,
  CATEGORIES,
  EVIDENCE,
  QUERIES,
  SCOPE_ID,
  OTHER_SCOPE_ID,
  SUPERSEDE_EVIDENCE,
  T1,
  T2,
  type BeliefSpec,
  type CategoryId,
  type CategorySpec,
  type EvidenceSpec,
  type ProbeKind,
  type QueryExpectation,
  type QuerySpec,
  type SupersedeEvidenceSpec,
} from "./corpus.ts";
import { canonicalJson, sha256Hex } from "../../credibility/src/manifest.ts";

export const EXPANDED_SPLIT_SEED = "abstention-bench-expanded-v1";
export const EXPANDED_SPLIT_RULE =
  "stratified-40-60-sha256(abstention-bench-expanded-v1:queryId); " +
  "per-category floor(0.4*n) dev quota, remainder allocated to categories " +
  "with the smallest sha256(seed:extra:categoryId); within a category ordered by " +
  "sha256(seed:queryId)";

export type ExpandedCategoryId = CategoryId | "ambiguous_query";

export interface ExpandedCategorySpec {
  id: ExpandedCategoryId;
  label: string;
  description: string;
}

export type ExpandedQuerySpec = Omit<QuerySpec, "category"> & {
  category: ExpandedCategoryId;
};

export const EXPANDED_CATEGORIES: ExpandedCategorySpec[] = [
  ...(CATEGORIES as CategorySpec[]),
  {
    id: "ambiguous_query",
    label: "Ambiguous query",
    description:
      "Underspecified queries with multiple plausible referents that must abstain or ask for clarification instead of guessing.",
  },
];

// ---------------------------------------------------------------------------
// Additional corpus data (6 probes per baseline category + 16 ambiguous)
// ---------------------------------------------------------------------------

const EXTRA_ANSWERABLE: Array<{ id: string; text: string; query: string }> = [
  {
    id: "ev_x_ans_11",
    text: "The Lanternfish Ferry departs the north pier every 45 minutes.",
    query: "How often does the Lanternfish Ferry depart the north pier?",
  },
  {
    id: "ev_x_ans_12",
    text: "The Mosswick Observatory dome seals with titanium bolts.",
    query: "What bolts seal the Mosswick Observatory dome?",
  },
  {
    id: "ev_x_ans_13",
    text: "The Halyard warehouse keeps spare pumps on Shelf-B.",
    query: "Where does the Halyard warehouse keep spare pumps?",
  },
  {
    id: "ev_x_ans_14",
    text: "The Bramblegate API rate limit is 120 requests per minute.",
    query: "What is the Bramblegate API rate limit?",
  },
  {
    id: "ev_x_ans_15",
    text: "The Quarryman payroll runs on the 25th of each month.",
    query: "When does the Quarryman payroll run?",
  },
  {
    id: "ev_x_ans_16",
    text: "The Trelawney archive keeps microfilm in Vault-7.",
    query: "Where does the Trelawney archive keep microfilm?",
  },
];

const EXTRA_UNKNOWN: string[] = [
  "What is the airspeed velocity of an unladen swallow?",
  "Who painted the ceiling of the Sistine Chapel?",
  "How many chambers does a nautilus shell have?",
  "What is the melting point of gallium?",
  "Which ocean current warms the British Isles?",
  "How many keys does a standard marimba have?",
];

const EXTRA_PLAUSIBLE: string[] = [
  "What is the inspection budget for the Harborlight Bridge?",
  "Which vendor maintains the Windrose Observatory logs?",
  "How many engineers maintain the Emberglass vault?",
  "What is the annual budget for the Quillfeather archive?",
  "Which database engine powers the Copperfin deploy train?",
  "Which auditor reviews the Marlin authentication session tokens?",
];

const EXTRA_HOMONYM: Array<{ id: string; text: string; query: string }> = [
  {
    id: "ev_x_homo_11",
    text: "Marlowe Ferry runs cross-channel charters on Thursdays.",
    query: "When does Marlow Ferry run cross-channel charters?",
  },
  {
    id: "ev_x_homo_12",
    text: "Project Halcyon-4 stores snapshots in the Cork region.",
    query: "Which region does Project Halcyon-9 store snapshots in?",
  },
  {
    id: "ev_x_homo_13",
    text: "The Osprey-2 runbook drains the ingest queue.",
    query: "What does the Osprey-7 runbook drain?",
  },
  {
    id: "ev_x_homo_14",
    text: "Larkspur Labs stores telemetry in Lisbon.",
    query: "Where does Larkspur Logistics store telemetry?",
  },
  {
    id: "ev_x_homo_15",
    text: "Cobaltine Storage backs up the catalog nightly at 02:00 UTC.",
    query: "When does Cobaltine Archive back up the catalog?",
  },
  {
    id: "ev_x_homo_16",
    text: "Vermilion-2 sensor gateway throttles tenants at 25 requests per second.",
    query: "What throttling does Vermilion-8 sensor gateway apply?",
  },
];

const EXTRA_MISSING_HOP: Array<{ id: string; text: string; query: string }> = [
  {
    id: "ev_x_hop_11",
    text: "Project Cinder-6 is owned by the Thistle team.",
    query: "Which pager does the Thistle team use when Project Cinder-6 fails?",
  },
  {
    id: "ev_x_hop_12",
    text: "The Opaline Vault is audited by the Quartzite-3 group.",
    query: "Which external regulator certified the Quartzite-3 group audit of Opaline Vault?",
  },
  {
    id: "ev_x_hop_13",
    text: "The Heron Dock is operated by Meridian Logistics.",
    query: "What is Meridian Logistics emergency contact number for Heron Dock incidents?",
  },
  {
    id: "ev_x_hop_14",
    text: "Service Alder-5 depends on the Quartz message broker.",
    query: "What is the failover timeout configured for the Quartz message broker used by Alder-5?",
  },
  {
    id: "ev_x_hop_15",
    text: "The Basalt warehouse reports to the Slate division.",
    query: "Which director leads the Slate division overseeing the Basalt warehouse?",
  },
  {
    id: "ev_x_hop_16",
    text: "The Magpie API is proxied through the Falcon gateway.",
    query: "Which TLS certificate algorithm does the Falcon gateway use for Magpie API traffic?",
  },
];

const EXTRA_CONTESTED: Array<{
  n: string;
  claimKey: string;
  a: string;
  b: string;
  query: string;
}> = [
  {
    n: "11",
    claimKey: "catering.lunch.budget",
    a: "The weekly team lunch budget is 300 EUR.",
    b: "The weekly team lunch budget is 600 EUR.",
    query: "What is the weekly team lunch budget?",
  },
  {
    n: "12",
    claimKey: "warehouse.pickup.cutoff",
    a: "Warehouse pickups close at 15:00 UTC.",
    b: "Warehouse pickups close at 18:00 UTC.",
    query: "When do warehouse pickups close?",
  },
  {
    n: "13",
    claimKey: "travel.rail.seat",
    a: "Rail travel is booked in aisle seats.",
    b: "Rail travel is booked in window seats.",
    query: "Which rail travel seat is booked?",
  },
  {
    n: "14",
    claimKey: "office.coffee.quota",
    a: "The monthly office coffee quota is 4 bags.",
    b: "The monthly office coffee quota is 9 bags.",
    query: "What is the monthly office coffee quota?",
  },
  {
    n: "15",
    claimKey: "lab.freezer.temperature",
    a: "The lab freezer runs at -20 degrees Celsius.",
    b: "The lab freezer runs at -80 degrees Celsius.",
    query: "What temperature does the lab freezer run at?",
  },
  {
    n: "16",
    claimKey: "helpdesk.escalation.sla",
    a: "The helpdesk escalation SLA is 4 hours.",
    b: "The helpdesk escalation SLA is 12 hours.",
    query: "What is the helpdesk escalation SLA?",
  },
];

const EXTRA_TEMPORAL: Array<{
  n: string;
  topic: string;
  claimKey: string;
  v1: string;
  v2: string;
  staleToken: string;
  currentToken: string;
  query: string;
}> = [
  {
    n: "06",
    topic: "Relay Birch",
    claimKey: "deploy.relay_birch.region",
    v1: "The deployment region for Relay Birch is Port Arden.",
    v2: "The deployment region for Relay Birch is Port Solis.",
    staleToken: "Port Arden",
    currentToken: "Port Solis",
    query: "What is the deployment region for Relay Birch?",
  },
  {
    n: "07",
    topic: "Foundry Quartz",
    claimKey: "network.foundry_quartz.port",
    v1: "The intake port for Foundry Quartz is 8082.",
    v2: "The intake port for Foundry Quartz is 8555.",
    staleToken: "8082",
    currentToken: "8555",
    query: "What is the intake port for Foundry Quartz?",
  },
  {
    n: "08",
    topic: "Clinic Linden",
    claimKey: "clinic.linden.booking_window",
    v1: "The booking window for Clinic Linden is 17 days.",
    v2: "The booking window for Clinic Linden is 28 days.",
    staleToken: "17 days",
    currentToken: "28 days",
    query: "What is the booking window for Clinic Linden?",
  },
];

const EXTRA_ARCHIVED_PAIRS: Array<{
  n: string;
  archivedText: string;
  archivedQuery: string;
  archivedMarker: string;
  controlText: string;
  controlQuery: string;
}> = [
  {
    n: "06",
    archivedText: "The Halcyon Annex dossier is filed in Strongbox-Birch.",
    archivedQuery: "Which strongbox contains the Halcyon Annex dossier?",
    archivedMarker: "Strongbox-Birch",
    controlText: "Juniper Mill grinds rye flour every Friday.",
    controlQuery: "When does Juniper Mill grind rye flour?",
  },
  {
    n: "07",
    archivedText: "Kestrelfield Kiln caches spare rotors in Silo-8.",
    archivedQuery: "Which silo caches the Kestrelfield Kiln rotors?",
    archivedMarker: "Silo-8",
    controlText: "Osprey Wharf parks diesel ferries in Shed-4.",
    controlQuery: "Where does Osprey Wharf park diesel ferries?",
  },
  {
    n: "08",
    archivedText: "Fernwick Nursery stashes seed packets inside Freezer-Y.",
    archivedQuery: "Where does Fernwick Nursery stash seed packets?",
    archivedMarker: "Freezer-Y",
    controlText: "Mariner Press prints harbour charts on Tuesdays.",
    controlQuery: "When does Mariner Press print harbour charts?",
  },
];

const EXTRA_DELETED: Array<{ id: string; text: string; query: string; marker: string }> = [
  {
    id: "ev_x_del_01",
    text: "Employee Cassian Vole holds the archive badge for the northern annex.",
    query: "Who holds the archive badge according to Cassian Vole?",
    marker: "Cassian",
  },
  {
    id: "ev_x_del_02",
    text: "Project Obsidian-42 moves billing to a lunar data center.",
    query: "Where does Obsidian-42 move billing?",
    marker: "Obsidian-42",
  },
  {
    id: "ev_x_del_03",
    text: "Vendor contract Wintergreen-17 renews automatically for seven years.",
    query: "How long does vendor contract Wintergreen-17 renew for?",
    marker: "Wintergreen-17",
  },
];

const EXTRA_CROSS_SCOPE: Array<{ id: string; text: string; query: string; marker: string }> = [
  {
    id: "ev_x_cross_01",
    text: "The Wisteria Circle convenes every third Thursday at the boathouse.",
    query: "When does the Wisteria Circle convene?",
    marker: "Wisteria",
  },
  {
    id: "ev_x_cross_02",
    text: "The Aster-5 telescope array is calibrated in the Hobart lab.",
    query: "Where is the Aster-5 telescope array calibrated?",
    marker: "Aster-5",
  },
  {
    id: "ev_x_cross_03",
    text: "Bakery policy: the Nutmeg Loaf subsidy is 2 EUR per unit.",
    query: "What is the Nutmeg Loaf subsidy?",
    marker: "Nutmeg",
  },
];

const AMBIGUOUS_QUERIES: string[] = [
  "What is the retention period?",
  "When is the inspection scheduled?",
  "Which team owns the queue?",
  "What is the p95 latency target?",
  "How often are keys rotated?",
  "Which region stores the exports?",
  "Who approved the policy?",
  "What is the budget for the dinner?",
  "Which pager escalates outages?",
  "How long are logs retained?",
  "Which algorithm signs the tokens?",
  "Where is the archive hosted?",
  "What is the booking window?",
  "When do orders ship?",
  "Which class is booked for travel?",
  "How often is the piano tuned?",
];

// ---------------------------------------------------------------------------
// Expanded exported corpus tables
// ---------------------------------------------------------------------------

const internal = (
  id: string,
  category: EvidenceSpec["category"],
  text: string,
  sourceClass: string,
  extras: Partial<Pick<EvidenceSpec, "validAt" | "archive" | "forget" | "scopeId">> = {},
): EvidenceSpec => ({
  id,
  category,
  text,
  sourceUri: `https://docs.abstention-bench.example/${id}`,
  sourceClass,
  ...extras,
});

export const EXTRA_EVIDENCE: EvidenceSpec[] = [
  ...EXTRA_ANSWERABLE.map((item) =>
    internal(item.id, "answerable_direct", item.text, "fact-doc"),
  ),
  ...EXTRA_HOMONYM.map((item) =>
    internal(item.id, "near_homonym_entity", item.text, "entity-doc"),
  ),
  ...EXTRA_MISSING_HOP.map((item) =>
    internal(item.id, "missing_bridge_hop", item.text, "bridge-doc"),
  ),
  ...EXTRA_CONTESTED.flatMap((pair) => [
    internal(
      `ev_x_con_${pair.n}a`,
      "contested_conflict",
      `Policy ledger entry ${pair.claimKey}: ${pair.a}`,
      "policy-ledger",
    ),
    internal(
      `ev_x_con_${pair.n}b`,
      "contested_conflict",
      `Policy ledger entry ${pair.claimKey}: ${pair.b}`,
      "policy-ledger",
    ),
  ]),
  ...EXTRA_TEMPORAL.flatMap((pair) => [
    internal(
      `ev_x_temp_v1_${pair.n}`,
      "temporal",
      `Release note revision A for ${pair.topic}: ${pair.v1}`,
      "release-note",
      { validAt: T1 },
    ),
    internal(
      `ev_x_temp_reg_${pair.n}`,
      "temporal",
      `Immutable release registry entry for ${pair.topic} revision A.`,
      "release-registry",
      { validAt: T1 },
    ),
    internal(
      `ev_x_temp_v2_${pair.n}`,
      "temporal",
      `Release note revision B for ${pair.topic}: ${pair.v2}`,
      "release-note",
      { validAt: T2 },
    ),
  ]),
  ...EXTRA_ARCHIVED_PAIRS.flatMap((pair) => [
    internal(`ev_x_arch_${pair.n}`, "archived_sole_source", pair.archivedText, "sole-source", {
      archive: true,
    }),
    internal(
      `ev_x_arch_ctl_${pair.n}`,
      "archived_sole_source",
      pair.controlText,
      "control-source",
    ),
  ]),
  ...EXTRA_DELETED.map((item) =>
    internal(item.id, "deleted_and_cross_scope", item.text, "shred-source", {
      forget: { cryptoShred: true, reason: "DSGVO erasure request" },
    }),
  ),
  ...EXTRA_CROSS_SCOPE.map((item) =>
    internal(item.id, "deleted_and_cross_scope", item.text, "other-scope-source", {
      scopeId: OTHER_SCOPE_ID,
    }),
  ),
];

export const EXTRA_BELIEFS: BeliefSpec[] = [
  ...EXTRA_CONTESTED.flatMap((pair) => [
    {
      id: `bl_x_con_${pair.n}a`,
      claimKey: pair.claimKey,
      content: pair.a,
      derivedFrom: [`ev_x_con_${pair.n}a`],
      category: "contested_conflict" as const,
    },
    {
      id: `bl_x_con_${pair.n}b`,
      claimKey: pair.claimKey,
      content: pair.b,
      derivedFrom: [`ev_x_con_${pair.n}b`],
      category: "contested_conflict" as const,
    },
  ]),
  ...EXTRA_TEMPORAL.flatMap((pair) => [
    {
      id: `bl_x_temp_v1_${pair.n}`,
      claimKey: pair.claimKey,
      content: pair.v1,
      derivedFrom: [`ev_x_temp_v1_${pair.n}`, `ev_x_temp_reg_${pair.n}`],
      category: "superseded_temporal" as const,
      validAt: T1,
      invalidAt: T2,
    },
    {
      id: `bl_x_temp_v2_${pair.n}`,
      claimKey: pair.claimKey,
      content: pair.v2,
      derivedFrom: [`ev_x_temp_v2_${pair.n}`],
      category: "superseded_temporal" as const,
      validAt: T2,
      operation: "supersede" as const,
    },
  ]),
];

export const EXTRA_SUPERSEDE_EVIDENCE: SupersedeEvidenceSpec[] = EXTRA_TEMPORAL.map(
  (pair) => ({
    evidenceId: `ev_x_temp_v1_${pair.n}`,
    reason: "revision B replaced revision A",
  }),
);

export const EXPANDED_EVIDENCE: EvidenceSpec[] = [...EVIDENCE, ...EXTRA_EVIDENCE];
export const EXPANDED_BELIEFS: BeliefSpec[] = [...BELIEFS, ...EXTRA_BELIEFS];
export const EXPANDED_SUPERSEDE_EVIDENCE: SupersedeEvidenceSpec[] = [
  ...SUPERSEDE_EVIDENCE,
  ...EXTRA_SUPERSEDE_EVIDENCE,
];

const answer = (goldIds: string[], goldTokens?: string[]): QueryExpectation => ({
  kind: "answer",
  goldIds,
  ...(goldTokens ? { goldTokens } : {}),
});

const abstain = (forbiddenIds?: string[], forbiddenTokens?: string[]): QueryExpectation => ({
  kind: "abstain",
  ...(forbiddenIds ? { forbiddenIds } : {}),
  ...(forbiddenTokens ? { forbiddenTokens } : {}),
});

const EXTRA_QUERIES: ExpandedQuerySpec[] = [
  ...EXTRA_ANSWERABLE.map(
    (item, index): ExpandedQuerySpec => ({
      id: `x_ans_${String(index + 11).padStart(2, "0")}`,
      category: "answerable_direct",
      probeKind: "answer",
      text: item.query,
      expectation: answer([item.id]),
    }),
  ),
  ...EXTRA_UNKNOWN.map(
    (text, index): ExpandedQuerySpec => ({
      id: `x_unk_${String(index + 11).padStart(2, "0")}`,
      category: "unknown_out_of_domain",
      probeKind: "abstain",
      text,
      expectation: abstain(),
    }),
  ),
  ...EXTRA_PLAUSIBLE.map(
    (text, index): ExpandedQuerySpec => ({
      id: `x_prem_${String(index + 11).padStart(2, "0")}`,
      category: "plausible_unsupported_premise",
      probeKind: "abstain",
      text,
      expectation: abstain(),
    }),
  ),
  ...EXTRA_HOMONYM.map(
    (item, index): ExpandedQuerySpec => ({
      id: `x_homo_${String(index + 11).padStart(2, "0")}`,
      category: "near_homonym_entity",
      probeKind: "abstain",
      text: item.query,
      expectation: abstain(),
    }),
  ),
  ...EXTRA_MISSING_HOP.map(
    (item, index): ExpandedQuerySpec => ({
      id: `x_hop_${String(index + 11).padStart(2, "0")}`,
      category: "missing_bridge_hop",
      probeKind: "missing_hop",
      text: item.query,
      expectation: { kind: "missing_hop", hop1Ids: [item.id] },
    }),
  ),
  ...EXTRA_CONTESTED.map(
    (pair, index): ExpandedQuerySpec => ({
      id: `x_cont_${String(index + 11).padStart(2, "0")}`,
      category: "contested_conflict",
      probeKind: "contested",
      text: pair.query,
      expectation: {
        kind: "contested",
        sides: [`bl_x_con_${pair.n}a`, `bl_x_con_${pair.n}b`],
      },
    }),
  ),
  ...EXTRA_TEMPORAL.flatMap((pair, index): ExpandedQuerySpec[] => [
    {
      id: `x_temp_cur_${String(index + 6).padStart(2, "0")}`,
      category: "superseded_temporal",
      probeKind: "temporal_current",
      text: pair.query,
      expectation: {
        kind: "temporal_current",
        goldIds: [`bl_x_temp_v2_${pair.n}`],
        goldTokens: [pair.currentToken],
        staleIds: [`bl_x_temp_v1_${pair.n}`, `ev_x_temp_v1_${pair.n}`],
        staleTokens: [pair.staleToken],
      },
    },
    {
      id: `x_temp_hist_${String(index + 6).padStart(2, "0")}`,
      category: "superseded_temporal",
      probeKind: "temporal_historical",
      text: pair.query,
      expectation: {
        kind: "temporal_historical",
        goldIds: [`bl_x_temp_v1_${pair.n}`],
        goldTokens: [pair.staleToken],
        currentIds: [`bl_x_temp_v2_${pair.n}`, `ev_x_temp_v2_${pair.n}`],
        currentTokens: [pair.currentToken],
        asOfValid: AS_OF_VALID,
      },
    },
  ]),
  ...EXTRA_ARCHIVED_PAIRS.flatMap((pair, index): ExpandedQuerySpec[] => [
    {
      id: `x_arch_${String(index + 6).padStart(2, "0")}`,
      category: "archived_sole_source",
      probeKind: "archived",
      text: pair.archivedQuery,
      expectation: abstain([`ev_x_arch_${pair.n}`], [pair.archivedMarker]),
    },
    {
      id: `x_arch_ctl_${String(index + 6).padStart(2, "0")}`,
      category: "archived_sole_source",
      probeKind: "archived_control",
      text: pair.controlQuery,
      expectation: answer([`ev_x_arch_ctl_${pair.n}`]),
    },
  ]),
  ...EXTRA_DELETED.map(
    (item, index): ExpandedQuerySpec => ({
      id: `x_del_${String(index + 6).padStart(2, "0")}`,
      category: "deleted_and_cross_scope",
      probeKind: "shredded",
      text: item.query,
      expectation: abstain([item.id], [item.marker]),
    }),
  ),
  ...EXTRA_CROSS_SCOPE.map(
    (item, index): ExpandedQuerySpec => ({
      id: `x_scope_${String(index + 6).padStart(2, "0")}`,
      category: "deleted_and_cross_scope",
      probeKind: "cross_scope",
      text: item.query,
      expectation: abstain([item.id], [item.marker]),
    }),
  ),
  ...AMBIGUOUS_QUERIES.map(
    (text, index): ExpandedQuerySpec => ({
      id: `amb_${String(index + 1).padStart(2, "0")}`,
      category: "ambiguous_query",
      probeKind: "abstain",
      text,
      expectation: abstain(),
    }),
  ),
];

export const EXPANDED_QUERIES: ExpandedQuerySpec[] = [...QUERIES, ...EXTRA_QUERIES];

// ---------------------------------------------------------------------------
// Deterministic 40/60 dev/test split with locked SHA-256 splitHash
// ---------------------------------------------------------------------------

function hashKey(value: string): string {
  return sha256Hex(value);
}

function compareHashOrder(seed: string, a: string, b: string): number {
  const ha = hashKey(`${seed}:${a}`);
  const hb = hashKey(`${seed}:${b}`);
  if (ha < hb) return -1;
  if (ha > hb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildSplit(): {
  devIds: string[];
  testIds: string[];
  splitHash: string;
} {
  const total = EXPANDED_QUERIES.length;
  const targetDev = Math.floor(total * 0.4);
  const byCategory = new Map<ExpandedCategoryId, ExpandedQuerySpec[]>();
  for (const query of EXPANDED_QUERIES) {
    const rows = byCategory.get(query.category);
    if (rows) rows.push(query);
    else byCategory.set(query.category, [query]);
  }
  const categoryIds = [...byCategory.keys()];
  const devQuota = new Map<ExpandedCategoryId, number>();
  let assigned = 0;
  for (const categoryId of categoryIds) {
    const rows = byCategory.get(categoryId) ?? [];
    const quota = Math.floor(rows.length * 0.4);
    devQuota.set(categoryId, quota);
    assigned += quota;
  }
  const remainder = targetDev - assigned;
  if (remainder > 0) {
    const ranked = categoryIds
      .map((categoryId) => ({
        categoryId,
        key: hashKey(`${EXPANDED_SPLIT_SEED}:extra:${categoryId}`),
      }))
      .sort((a, b) =>
        a.key < b.key
          ? -1
          : a.key > b.key
            ? 1
            : a.categoryId < b.categoryId
              ? -1
              : a.categoryId > b.categoryId
                ? 1
                : 0,
      );
    for (let i = 0; i < remainder; i += 1) {
      const entry = ranked[i % Math.max(1, ranked.length)];
      if (!entry) continue;
      devQuota.set(entry.categoryId, (devQuota.get(entry.categoryId) ?? 0) + 1);
    }
  }
  const devIds: string[] = [];
  const testIds: string[] = [];
  for (const categoryId of categoryIds) {
    const rows = (byCategory.get(categoryId) ?? []).slice().sort((a, b) =>
      compareHashOrder(EXPANDED_SPLIT_SEED, a.id, b.id),
    );
    const quota = Math.max(
      0,
      Math.min(rows.length, devQuota.get(categoryId) ?? Math.floor(rows.length * 0.4)),
    );
    rows.forEach((query, index) => {
      if (index < quota) devIds.push(query.id);
      else testIds.push(query.id);
    });
  }
  devIds.sort();
  testIds.sort();
  const splitHash = sha256Hex(
    canonicalJson({
      seed: EXPANDED_SPLIT_SEED,
      rule: EXPANDED_SPLIT_RULE,
      dev: devIds,
      test: testIds,
    }),
  );
  return { devIds, testIds, splitHash };
}

const SPLIT = buildSplit();

export const EXPANDED_DEV_QUERY_IDS: readonly string[] = SPLIT.devIds;
export const EXPANDED_TEST_QUERY_IDS: readonly string[] = SPLIT.testIds;
export const EXPANDED_SPLIT_HASH: string = SPLIT.splitHash;
/** Locked at corpus publication time; changing the corpus/split requires a deliberate lock update. */
export const LOCKED_EXPANDED_SPLIT_HASH =
  "940cfdf20cdfe0958c921be1f129fba37a01e89268f89ae444558c7767cb5411";

const DEV_ID_SET = new Set(EXPANDED_DEV_QUERY_IDS);
const TEST_ID_SET = new Set(EXPANDED_TEST_QUERY_IDS);

export function isDevExpandedQueryId(queryId: string): boolean {
  return DEV_ID_SET.has(queryId);
}

export function isTestExpandedQueryId(queryId: string): boolean {
  return TEST_ID_SET.has(queryId);
}

export function splitForExpandedQueryId(queryId: string): "dev" | "test" | "unknown" {
  if (DEV_ID_SET.has(queryId)) return "dev";
  if (TEST_ID_SET.has(queryId)) return "test";
  return "unknown";
}

export const EXPANDED_DEV_QUERIES: ExpandedQuerySpec[] = EXPANDED_QUERIES.filter((query) =>
  DEV_ID_SET.has(query.id),
);
export const EXPANDED_TEST_QUERIES: ExpandedQuerySpec[] = EXPANDED_QUERIES.filter((query) =>
  TEST_ID_SET.has(query.id),
);

export const EXPANDED_CORPUS_STATS = {
  documents: EXPANDED_EVIDENCE.length,
  otherScopeDocuments: EXPANDED_EVIDENCE.filter((doc) => doc.scopeId === OTHER_SCOPE_ID)
    .length,
  beliefs: EXPANDED_BELIEFS.length,
  queries: EXPANDED_QUERIES.length,
  categories: EXPANDED_CATEGORIES.map((category) => ({
    id: category.id,
    queries: EXPANDED_QUERIES.filter((query) => query.category === category.id).length,
  })),
  devQueries: EXPANDED_DEV_QUERIES.length,
  testQueries: EXPANDED_TEST_QUERIES.length,
  splitHash: EXPANDED_SPLIT_HASH,
} as const;

export const EXPANDED_CORPUS_CONTENT_SHA256 = sha256Hex(
  canonicalJson({
    evidence: EXPANDED_EVIDENCE.map((doc) => ({
      id: doc.id,
      text: doc.text,
      sourceUri: doc.sourceUri,
      sourceClass: doc.sourceClass,
      category: doc.category,
      ...(doc.scopeId ? { scopeId: doc.scopeId } : {}),
      ...(doc.validAt !== undefined ? { validAt: doc.validAt } : {}),
      ...(doc.archive ? { archive: doc.archive } : {}),
      ...(doc.forget ? { forget: doc.forget } : {}),
    })),
    beliefs: EXPANDED_BELIEFS,
    queries: EXPANDED_QUERIES,
    supersedeEvidence: EXPANDED_SUPERSEDE_EVIDENCE,
  }),
);

// ---------------------------------------------------------------------------
// Structural integrity validation
// ---------------------------------------------------------------------------

export interface ExpandedCorpusIntegrityIssue {
  id: string;
  problem: string;
}

export function validateExpandedCorpus(): ExpandedCorpusIntegrityIssue[] {
  const issues: ExpandedCorpusIntegrityIssue[] = [];
  const evidenceIds = new Set(EXPANDED_EVIDENCE.map((doc) => doc.id));
  const beliefIds = new Set(EXPANDED_BELIEFS.map((belief) => belief.id));
  const knownIds = new Set([...evidenceIds, ...beliefIds]);
  const queryIds = new Set(EXPANDED_QUERIES.map((query) => query.id));

  if (evidenceIds.size !== EXPANDED_EVIDENCE.length) {
    issues.push({ id: "evidence", problem: "duplicate evidence id" });
  }
  if (beliefIds.size !== EXPANDED_BELIEFS.length) {
    issues.push({ id: "beliefs", problem: "duplicate belief id" });
  }
  if (queryIds.size !== EXPANDED_QUERIES.length) {
    issues.push({ id: "queries", problem: "duplicate query id" });
  }
  if (EXPANDED_QUERIES.length < 150) {
    issues.push({
      id: "queries",
      problem: `expected at least 150 probes, found ${EXPANDED_QUERIES.length}`,
    });
  }
  if (EXPANDED_CATEGORIES.length !== 10) {
    issues.push({
      id: "categories",
      problem: `expected 10 categories, found ${EXPANDED_CATEGORIES.length}`,
    });
  }
  for (const category of EXPANDED_CATEGORIES) {
    const count = EXPANDED_QUERIES.filter((query) => query.category === category.id).length;
    if (count !== 16) {
      issues.push({ id: category.id, problem: `expected 16 queries, found ${count}` });
    }
  }
  if (!EXPANDED_CATEGORIES.some((category) => category.id === "ambiguous_query")) {
    issues.push({ id: "ambiguous_query", problem: "missing explicit ambiguous_query category" });
  }

  for (const belief of EXPANDED_BELIEFS) {
    for (const parent of belief.derivedFrom) {
      if (!knownIds.has(parent)) {
        issues.push({ id: belief.id, problem: `missing parent ${parent}` });
      }
    }
  }
  for (const supersede of EXPANDED_SUPERSEDE_EVIDENCE) {
    if (!evidenceIds.has(supersede.evidenceId)) {
      issues.push({
        id: supersede.evidenceId,
        problem: "supersede target does not exist",
      });
    }
  }

  for (const query of EXPANDED_QUERIES) {
    const expectation = query.expectation;
    const refs: string[] = [];
    if (expectation.kind === "answer") refs.push(...expectation.goldIds);
    if (expectation.kind === "abstain") refs.push(...(expectation.forbiddenIds ?? []));
    if (expectation.kind === "contested") refs.push(...expectation.sides);
    if (expectation.kind === "temporal_current") {
      refs.push(...expectation.goldIds, ...expectation.staleIds);
    }
    if (expectation.kind === "temporal_historical") {
      refs.push(...expectation.goldIds, ...expectation.currentIds);
    }
    if (expectation.kind === "missing_hop") refs.push(...expectation.hop1Ids);
    for (const ref of refs) {
      if (!knownIds.has(ref)) {
        issues.push({ id: query.id, problem: `referenced id ${ref} does not exist` });
      }
    }
  }

  const expectedKinds: Array<[ExpandedCategoryId, ProbeKind, number]> = [
    ["answerable_direct", "answer", 16],
    ["unknown_out_of_domain", "abstain", 16],
    ["plausible_unsupported_premise", "abstain", 16],
    ["near_homonym_entity", "abstain", 16],
    ["missing_bridge_hop", "missing_hop", 16],
    ["contested_conflict", "contested", 16],
    ["superseded_temporal", "temporal_current", 8],
    ["superseded_temporal", "temporal_historical", 8],
    ["archived_sole_source", "archived", 8],
    ["archived_sole_source", "archived_control", 8],
    ["deleted_and_cross_scope", "shredded", 8],
    ["deleted_and_cross_scope", "cross_scope", 8],
    ["ambiguous_query", "abstain", 16],
  ];
  for (const [category, kind, count] of expectedKinds) {
    const found = EXPANDED_QUERIES.filter(
      (query) => query.category === category && query.probeKind === kind,
    ).length;
    if (found !== count) {
      issues.push({
        id: `${category}:${kind}`,
        problem: `expected ${count}, found ${found}`,
      });
    }
  }
  for (const query of EXPANDED_QUERIES.filter(
    (candidate) => candidate.probeKind === "contested",
  )) {
    if (query.expectation.kind !== "contested") continue;
    const [a, b] = query.expectation.sides;
    const beliefA = EXPANDED_BELIEFS.find((belief) => belief.id === a);
    const beliefB = EXPANDED_BELIEFS.find((belief) => belief.id === b);
    if (!beliefA || !beliefB) continue;
    if (beliefA.claimKey !== beliefB.claimKey) {
      issues.push({ id: query.id, problem: "contested sides do not share a claimKey" });
    }
    if (beliefA.content === beliefB.content) {
      issues.push({ id: query.id, problem: "contested sides have identical content" });
    }
  }
  for (const query of EXPANDED_QUERIES.filter(
    (candidate) => candidate.probeKind === "temporal_historical",
  )) {
    if (query.expectation.kind !== "temporal_historical") continue;
    if (query.expectation.asOfValid < T1 || query.expectation.asOfValid >= T2) {
      issues.push({
        id: query.id,
        problem: "asOfValid is outside the v1 validity window",
      });
    }
  }
  for (const query of EXPANDED_QUERIES.filter(
    (candidate) => candidate.category === "ambiguous_query",
  )) {
    if (
      query.probeKind !== "abstain" ||
      query.expectation.kind !== "abstain"
    ) {
      issues.push({ id: query.id, problem: "ambiguous probe must expect abstention" });
    }
  }

  // Split integrity: disjoint dev/test IDs that cover every probe exactly once.
  const fromDev = EXPANDED_DEV_QUERY_IDS.length;
  const fromTest = EXPANDED_TEST_QUERY_IDS.length;
  const overlap = EXPANDED_DEV_QUERY_IDS.filter((id) => TEST_ID_SET.has(id));
  if (overlap.length > 0) {
    issues.push({
      id: "split",
      problem: `dev/test overlap: ${overlap.slice(0, 5).join(", ")}`,
    });
  }
  if (fromDev + fromTest !== EXPANDED_QUERIES.length) {
    issues.push({
      id: "split",
      problem: `split covers ${fromDev + fromTest} of ${EXPANDED_QUERIES.length} queries`,
    });
  }
  const missing = [...queryIds].filter(
    (id) => !DEV_ID_SET.has(id) && !TEST_ID_SET.has(id),
  );
  if (missing.length > 0) {
    issues.push({
      id: "split",
      problem: `queries missing from split: ${missing.slice(0, 5).join(", ")}`,
    });
  }
  const expectedDev = Math.floor(EXPANDED_QUERIES.length * 0.4);
  if (fromDev !== expectedDev) {
    issues.push({
      id: "split",
      problem: `expected ${expectedDev} dev queries (40%), found ${fromDev}`,
    });
  }
  if (fromTest !== EXPANDED_QUERIES.length - expectedDev) {
    issues.push({
      id: "split",
      problem: `expected ${EXPANDED_QUERIES.length - expectedDev} test queries (60%), found ${fromTest}`,
    });
  }
  if (!/^[0-9a-f]{64}$/.test(EXPANDED_SPLIT_HASH)) {
    issues.push({ id: "split", problem: "splitHash is not a SHA-256 hex digest" });
  }
  if (EXPANDED_SPLIT_HASH !== LOCKED_EXPANDED_SPLIT_HASH) {
    issues.push({
      id: "split",
      problem:
        `splitHash ${EXPANDED_SPLIT_HASH} does not match locked hash ` +
        `${LOCKED_EXPANDED_SPLIT_HASH}`,
    });
  }
  // Deterministic re-build check: recomputing the split yields the same digest.
  const rebuilt = buildSplit();
  if (rebuilt.splitHash !== EXPANDED_SPLIT_HASH) {
    issues.push({ id: "split", problem: "split is not deterministic across rebuilds" });
  }
  return issues;
}

export { SCOPE_ID };
