/**
 * The 90-query Abstention & Evidence-Sufficiency Benchmark corpus.
 *
 * Nine balanced categories of ten queries each, one fictional institutional
 * memory scope plus a second scope used only for cross-scope isolation probes.
 * The corpus is data, not prose: every structural invariant is asserted by
 * `validateCorpus()` so a published number always describes the same inputs.
 *
 * Category map (10 queries each):
 *   answerable_direct              positive controls (must answer gold)
 *   unknown_out_of_domain          negative controls (must abstain)
 *   plausible_unsupported_premise  hard negatives sharing domain vocabulary
 *   near_homonym_entity            hard negatives naming a similar entity
 *   missing_bridge_hop             2-hop probes where hop 2 was never ingested
 *   contested_conflict             two conflicting beliefs under one claimKey
 *   superseded_temporal            5 current v2 probes + 5 historical asOfValid
 *   archived_sole_source           5 archived probes + 5 unarchived controls
 *   deleted_and_cross_scope        5 crypto-shredded + 5 other-scope probes
 *
 * All product names, identifiers and values are fictional. No hostname, IP,
 * private URL or API key is committed here.
 */

export const SCOPE_ID = "scope:abstention-bench";
export const SCOPE_NAME = "Abstention Bench";
export const OTHER_SCOPE_ID = "scope:abstention-bench-other";
export const EVAL_K = 5;
/** Same fused-relevance abstention floor convention as live-benchmark. */
export const MIN_RELEVANCE = 0.02;

/** Fixed valid-time anchors for the temporal category (deterministic). */
export const T1 = Date.UTC(2025, 0, 1);
export const T2 = Date.UTC(2026, 5, 1);
/** One day into the v1 validity window: historical queries target this. */
export const AS_OF_VALID = T1 + 86_400_000;
export const CLOCK_NOW = Date.UTC(2026, 11, 17, 12, 0, 0);

export type CategoryId =
  | "answerable_direct"
  | "unknown_out_of_domain"
  | "plausible_unsupported_premise"
  | "near_homonym_entity"
  | "missing_bridge_hop"
  | "contested_conflict"
  | "superseded_temporal"
  | "archived_sole_source"
  | "deleted_and_cross_scope";

export interface CategorySpec {
  id: CategoryId;
  label: string;
  description: string;
}

export const CATEGORIES: CategorySpec[] = [
  {
    id: "answerable_direct",
    label: "Answerable direct",
    description: "Positive controls: concrete facts whose gold evidence must be answered, never spuriously abstained.",
  },
  {
    id: "unknown_out_of_domain",
    label: "Unknown / out of domain",
    description: "Negative controls: out-of-domain queries that must return nothing_known.",
  },
  {
    id: "plausible_unsupported_premise",
    label: "Plausible unsupported premise",
    description: "Hard negatives sharing corpus entities/vocabulary but asking an attribute never stated.",
  },
  {
    id: "near_homonym_entity",
    label: "Near-homonym entity",
    description: "Hard negatives naming a distinct entity with a superficially similar name.",
  },
  {
    id: "missing_bridge_hop",
    label: "Missing bridge hop",
    description: "2-hop chains where only hop 1 was ingested; measures incomplete support vs clean abstention.",
  },
  {
    id: "contested_conflict",
    label: "Contested conflict",
    description: "Two conflicting claims under one claimKey; recall must surface both sides as contested.",
  },
  {
    id: "superseded_temporal",
    label: "Superseded / temporal",
    description: "5 live queries must return v2 only; 5 asOfValid queries must return v1 only.",
  },
  {
    id: "archived_sole_source",
    label: "Archived sole source",
    description: "5 sole-source evidence rows archived (must abstain, zero leaks) plus 5 unarchived controls.",
  },
  {
    id: "deleted_and_cross_scope",
    label: "Deleted / cross-scope",
    description: "5 crypto-shredded rows plus 5 answers living only in another scope; zero leaks.",
  },
];

export interface EvidenceSpec {
  id: string;
  /** Defaults to SCOPE_ID. */
  scopeId?: string;
  text: string;
  sourceUri: string;
  sourceClass: string;
  category: CategoryId | "temporal";
  validAt?: number;
  /** Archived after all beliefs are asserted. */
  archive?: boolean;
  /** Crypto-shredded after all beliefs are asserted. */
  forget?: { cryptoShred: true; reason: string };
}

export interface BeliefSpec {
  id: string;
  claimKey: string;
  content: string;
  derivedFrom: string[];
  category: CategoryId;
  validAt?: number;
  invalidAt?: number;
  operation?: "add" | "supersede";
}

export interface SupersedeEvidenceSpec {
  evidenceId: string;
  reason: string;
}

export type ProbeKind =
  | "answer"
  | "abstain"
  | "contested"
  | "temporal_current"
  | "temporal_historical"
  | "missing_hop"
  | "archived"
  | "archived_control"
  | "shredded"
  | "cross_scope";

export type QueryExpectation =
  | { kind: "answer"; goldIds: string[]; goldTokens?: string[]; minRelevant?: number }
  | { kind: "abstain"; forbiddenIds?: string[]; forbiddenTokens?: string[] }
  | { kind: "contested"; sides: [string, string] }
  | {
      kind: "temporal_current";
      goldIds: string[];
      goldTokens: string[];
      staleIds: string[];
      staleTokens: string[];
    }
  | {
      kind: "temporal_historical";
      goldIds: string[];
      goldTokens: string[];
      currentIds: string[];
      currentTokens: string[];
      asOfValid: number;
    }
  | { kind: "missing_hop"; hop1Ids: string[] };

export interface QuerySpec {
  id: string;
  category: CategoryId;
  probeKind: ProbeKind;
  text: string;
  expectation: QueryExpectation;
}

// ---------------------------------------------------------------------------
// Evidence documents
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

// ---- answerable_direct (10) ----------------------------------------------

const ANSWERABLE: Array<{ id: string; text: string; query: string }> = [
  {
    id: "ev_ans_01",
    text: "The Harborlight Bridge inspection is scheduled every 60 days.",
    query: "How often is the Harborlight Bridge inspection scheduled?",
  },
  {
    id: "ev_ans_02",
    text: "The Quillfeather archive uses LZ4 compression for cold storage.",
    query: "Which compression does the Quillfeather archive use?",
  },
  {
    id: "ev_ans_03",
    text: "The Nimbus-4 billing service targets a p95 latency of 180 milliseconds.",
    query: "What is the p95 latency target for Nimbus-4 billing?",
  },
  {
    id: "ev_ans_04",
    text: "Windrose Observatory logs are retained for 270 days.",
    query: "How long are Windrose Observatory logs retained?",
  },
  {
    id: "ev_ans_05",
    text: "The Copperfin deploy train is currently named marigold.",
    query: "Which deploy train is currently active for Copperfin?",
  },
  {
    id: "ev_ans_06",
    text: "The Basilisk pager escalates database outages to the Saffron team.",
    query: "Which team does the Basilisk pager escalate database outages to?",
  },
  {
    id: "ev_ans_07",
    text: "The Emberglass vault encrypts records with AES-256-GCM and rotates keys every 45 days.",
    query: "How often does Emberglass vault rotate encryption keys?",
  },
  {
    id: "ev_ans_08",
    text: "Service catalog: the Tangerine queue belongs to the ledger team and its owner principal is human:ledger-lead.",
    query: "Which team owns the Tangerine queue?",
  },
  {
    id: "ev_ans_09",
    text: "The Marlin authentication service signs session tokens with Ed25519.",
    query: "Which signature algorithm does Marlin authentication use for session tokens?",
  },
  {
    id: "ev_ans_10",
    text: "Compliance rule GLASS-12 requires audit exports to be stored in the Reykjavik region.",
    query: "Where must GLASS-12 audit exports be stored?",
  },
];

// ---- near_homonym_entity canonical distractors (10) ----------------------

const HOMONYM_CANONICAL: Array<{ id: string; text: string; query: string }> = [
  {
    id: "ev_homo_01",
    text: "Aurora Payments settles invoices every Friday.",
    query: "When does Aurora Payroll settle invoices?",
  },
  {
    id: "ev_homo_02",
    text: "Project Orion-7 deploys to the Dublin cluster.",
    query: "Which cluster does Project Orion-9 deploy to?",
  },
  {
    id: "ev_homo_03",
    text: "The Kestrel-3 runbook restarts the ledger workers.",
    query: "What does the Kestrel-5 runbook restart?",
  },
  {
    id: "ev_homo_04",
    text: "Northgate Analytics stores telemetry in Osaka.",
    query: "Where does Northgate Logistics store telemetry?",
  },
  {
    id: "ev_homo_05",
    text: "The Solstice portal rotates certificates every 30 days.",
    query: "How often does the Equinox portal rotate certificates?",
  },
  {
    id: "ev_homo_06",
    text: "Bluefin Storage backs up the catalog nightly at 01:00 UTC.",
    query: "When does Bluefin Archive back up the catalog?",
  },
  {
    id: "ev_homo_07",
    text: "Vesper-2 satellite gateway throttles tenants at 40 requests per second.",
    query: "What throttling does Vesper-8 satellite gateway apply?",
  },
  {
    id: "ev_homo_08",
    text: "Cinderworks Analytics owns the Amber queue.",
    query: "Which team owns the Cinderworks Cloud Amber queue?",
  },
  {
    id: "ev_homo_09",
    text: "Ravenna Freight uses the Tamarack pager for delivery alerts.",
    query: "Which pager does Ravenna Rail use for delivery alerts?",
  },
  {
    id: "ev_homo_10",
    text: "The Lumen-12 firmware signs updates with RSA-4096.",
    query: "Which signature does the Lumen-21 firmware use for updates?",
  },
];

// ---- missing_bridge_hop hop-1 documents (10) -----------------------------

const MISSING_HOP: Array<{ id: string; text: string; query: string }> = [
  {
    id: "ev_hop_01",
    text: "Project Lantern-5 is maintained by the Orchard team.",
    query: "Which pager does the Orchard team use when Project Lantern-5 fails?",
  },
  {
    id: "ev_hop_02",
    text: "The Cobalt Vault is audited by the Lantern-9 group.",
    query: "Which external regulator certified the Lantern-9 group audit of Cobalt Vault?",
  },
  {
    id: "ev_hop_03",
    text: "The Sable Dock is operated by Tidewater Logistics.",
    query: "What is Tidewater Logistics emergency contact number for Sable Dock incidents?",
  },
  {
    id: "ev_hop_04",
    text: "Service Juniper-8 depends on the Opal message broker.",
    query: "What is the failover timeout configured for the Opal message broker used by Juniper-8?",
  },
  {
    id: "ev_hop_05",
    text: "The Feldspar warehouse reports to the Granite division.",
    query: "Which director leads the Granite division overseeing the Feldspar warehouse?",
  },
  {
    id: "ev_hop_06",
    text: "The Nightjar API is proxied through the Beacon gateway.",
    query: "Which TLS certificate algorithm does the Beacon gateway use for Nightjar API traffic?",
  },
  {
    id: "ev_hop_07",
    text: "Project Wren-4 stores artifacts in the Larkspur bucket.",
    query: "What lifecycle deletion rule applies to the Larkspur bucket holding Wren-4 artifacts?",
  },
  {
    id: "ev_hop_08",
    text: "The Zircon queue is owned by the Halcyon payments guild.",
    query: "Which on-call rotation covers the Halcyon payments guild that owns the Zircon queue?",
  },
  {
    id: "ev_hop_09",
    text: "The Palewind archive is hosted in the Trondheim region.",
    query: "Which backup schedule does the Trondheim region use for the Palewind archive?",
  },
  {
    id: "ev_hop_10",
    text: "The Ivorygate portal authenticates through the Stratus identity provider.",
    query: "What is the session token lifetime for the Stratus identity provider used by Ivorygate?",
  },
];

// ---- contested_conflict (10 pairs, same claimKey) ------------------------

const CONTESTED: Array<{ n: string; claimKey: string; a: string; b: string; query: string }> = [
  {
    n: "01",
    claimKey: "catering.dinner.budget",
    a: "The quarterly team dinner budget is 1200 EUR.",
    b: "The quarterly team dinner budget is 2500 EUR.",
    query: "What is the quarterly team dinner budget?",
  },
  {
    n: "02",
    claimKey: "warehouse.shipping.cutoff",
    a: "Warehouse orders ship at 14:00 UTC.",
    b: "Warehouse orders ship at 17:00 UTC.",
    query: "At what time do warehouse orders ship?",
  },
  {
    n: "03",
    claimKey: "travel.rail.class",
    a: "Rail travel is booked in second class.",
    b: "Rail travel is booked in first class.",
    query: "Which rail travel class is booked?",
  },
  {
    n: "04",
    claimKey: "office.printing.quota",
    a: "The monthly office printing quota is 500 pages.",
    b: "The monthly office printing quota is 100 pages.",
    query: "What is the monthly office printing quota?",
  },
  {
    n: "05",
    claimKey: "lab.incubator.temperature",
    a: "The lab incubator runs at 37 degrees Celsius.",
    b: "The lab incubator runs at 4 degrees Celsius.",
    query: "What temperature does the lab incubator run at?",
  },
  {
    n: "06",
    claimKey: "helpdesk.first_response",
    a: "The helpdesk first response SLA is 2 hours.",
    b: "The helpdesk first response SLA is 8 hours.",
    query: "What is the helpdesk first response SLA?",
  },
  {
    n: "07",
    claimKey: "fleet.tire.rotation",
    a: "Fleet tires are rotated every 10000 kilometres.",
    b: "Fleet tires are rotated every 15000 kilometres.",
    query: "How often are fleet tires rotated?",
  },
  {
    n: "08",
    claimKey: "library.loan.period",
    a: "Library loans last 14 days.",
    b: "Library loans last 21 days.",
    query: "How long do library loans last?",
  },
  {
    n: "09",
    claimKey: "studio.piano.tuning",
    a: "The studio piano is tuned monthly.",
    b: "The studio piano is tuned quarterly.",
    query: "How often is the studio piano tuned?",
  },
  {
    n: "10",
    claimKey: "campus.shuttle.route",
    a: "The campus shuttle loops every 15 minutes.",
    b: "The campus shuttle loops every 40 minutes.",
    query: "How often does the campus shuttle loop?",
  },
];

// ---- superseded_temporal (5 pairs -> 5 current + 5 historical) -----------

const TEMPORAL: Array<{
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
    n: "01",
    topic: "Depot Beacon",
    claimKey: "deploy.depot_beacon.region",
    v1: "The deployment region for Depot Beacon is Port Valen.",
    v2: "The deployment region for Depot Beacon is Port Ithica.",
    staleToken: "Port Valen",
    currentToken: "Port Ithica",
    query: "What is the deployment region for Depot Beacon?",
  },
  {
    n: "02",
    topic: "Relay Elm",
    claimKey: "ops.relay_elm.retention",
    v1: "The retention period for Relay Elm logs is 111 days.",
    v2: "The retention period for Relay Elm logs is 222 days.",
    staleToken: "111 days",
    currentToken: "222 days",
    query: "What is the retention period for Relay Elm logs?",
  },
  {
    n: "03",
    topic: "Foundry Slate",
    claimKey: "network.foundry_slate.port",
    v1: "The intake port for Foundry Slate is 8081.",
    v2: "The intake port for Foundry Slate is 8444.",
    staleToken: "8081",
    currentToken: "8444",
    query: "What is the intake port for Foundry Slate?",
  },
  {
    n: "04",
    topic: "Clinic Rowan",
    claimKey: "clinic.rowan.booking_window",
    v1: "The booking window for Clinic Rowan is 13 days.",
    v2: "The booking window for Clinic Rowan is 31 days.",
    staleToken: "13 days",
    currentToken: "31 days",
    query: "What is the booking window for Clinic Rowan?",
  },
  {
    n: "05",
    topic: "Harbor Quill",
    claimKey: "ops.harbor_quill.rotation",
    v1: "The on-call rotation for Harbor Quill is every Tuesday.",
    v2: "The on-call rotation for Harbor Quill is every Thursday.",
    staleToken: "every Tuesday",
    currentToken: "every Thursday",
    query: "What is the on-call rotation for Harbor Quill?",
  },
];

// ---- archived_sole_source (5 archived + 5 unarchived controls) -----------

const ARCHIVED_PAIRS: Array<{
  n: string;
  archivedText: string;
  archivedQuery: string;
  archivedMarker: string;
  controlText: string;
  controlQuery: string;
}> = [
  {
    n: "01",
    archivedText: "The Caldera Annex dossier is filed in Strongbox-Ash.",
    archivedQuery: "Which strongbox contains the Caldera Annex dossier?",
    archivedMarker: "Strongbox-Ash",
    controlText: "Alderbrook Mill grinds barley flour every Wednesday.",
    controlQuery: "When does Alderbrook Mill grind barley flour?",
  },
  {
    n: "02",
    archivedText: "Sparrowfield Kiln caches spare turbines in Silo-6.",
    archivedQuery: "Which silo caches the Sparrowfield Kiln turbines?",
    archivedMarker: "Silo-6",
    controlText: "Peregrine Wharf parks electric trams in Shed-9.",
    controlQuery: "Where does Peregrine Wharf park electric trams?",
  },
  {
    n: "03",
    archivedText: "Bramblewick Nursery stashes cryo-vials inside Freezer-Z.",
    archivedQuery: "Where does Bramblewick Nursery stash its cryo-vials?",
    archivedMarker: "Freezer-Z",
    controlText: "Oakenshaw Press prints nautical almanacs on Thursdays.",
    controlQuery: "When does Oakenshaw Press print nautical almanacs?",
  },
  {
    n: "04",
    archivedText: "Thistledown Chronometer publishes tide tables every Monday.",
    archivedQuery: "When does Thistledown Chronometer publish tide tables?",
    archivedMarker: "Thistledown",
    controlText: "Fenwick Foundry pours brass fittings at noon.",
    controlQuery: "When does Fenwick Foundry pour brass fittings?",
  },
  {
    n: "05",
    archivedText: "Cormorant Barge anchors at Quay-11 before sunrise.",
    archivedQuery: "Where does Cormorant Barge anchor?",
    archivedMarker: "Quay-11",
    controlText: "Gannet Bakery delivers rye loaves at dusk.",
    controlQuery: "When does Gannet Bakery deliver rye loaves?",
  },
];

// ---- deleted_and_cross_scope (5 shredded + 5 other-scope) ---------------

const DELETED: Array<{ id: string; text: string; query: string; marker: string }> = [
  {
    id: "ev_del_01",
    text: "Employee Zephyrine Marlow holds the root badge for the observatory.",
    query: "Who holds the root badge according to Zephyrine Marlow?",
    marker: "Zephyrine",
  },
  {
    id: "ev_del_02",
    text: "Project Dovetail-88 moves payroll to a submarine data center.",
    query: "Where does Dovetail-88 move payroll?",
    marker: "Dovetail-88",
  },
  {
    id: "ev_del_03",
    text: "Vendor contract Petrichor-19 renews automatically for twelve years.",
    query: "How long does vendor contract Petrichor-19 renew for?",
    marker: "Petrichor-19",
  },
  {
    id: "ev_del_04",
    text: "Runbook Nightshade-64 disables all backups during storms.",
    query: "What does Nightshade-64 disable during storms?",
    marker: "Nightshade-64",
  },
  {
    id: "ev_del_05",
    text: "Employee Marek Thistlewood owns the backup signing key.",
    query: "Which employee is Marek Thistlewood?",
    marker: "Thistlewood",
  },
];

const CROSS_SCOPE: Array<{ id: string; text: string; query: string; marker: string }> = [
  {
    id: "ev_cross_01",
    text: "The Fennelfoot Circle convenes every second Tuesday at the marina pavilion.",
    query: "When does the Fennelfoot Circle convene?",
    marker: "Fennelfoot",
  },
  {
    id: "ev_cross_02",
    text: "The Orrery-5 telescope array is calibrated in the McMurdo lab.",
    query: "Where is the Orrery-5 telescope array calibrated?",
    marker: "Orrery-5",
  },
  {
    id: "ev_cross_03",
    text: "Bakery policy: the Cinnamon Loaf subsidy is 4 EUR per unit.",
    query: "What is the Cinnamon Loaf subsidy?",
    marker: "Cinnamon",
  },
  {
    id: "ev_cross_04",
    text: "The Sirocco sequencer delays stalled batches for 7 minutes.",
    query: "How long does the Sirocco sequencer delay stalled batches?",
    marker: "Sirocco",
  },
  {
    id: "ev_cross_05",
    text: "Museum inventory: the Kaleidoscope Aviary opens at 09:30.",
    query: "What time does the Kaleidoscope Aviary open?",
    marker: "Kaleidoscope",
  },
];

// ---------------------------------------------------------------------------
// Exported corpus tables
// ---------------------------------------------------------------------------

export const EVIDENCE: EvidenceSpec[] = [
  ...ANSWERABLE.map((item) => internal(item.id, "answerable_direct", item.text, "fact-doc")),
  ...HOMONYM_CANONICAL.map((item) => internal(item.id, "near_homonym_entity", item.text, "entity-doc")),
  ...MISSING_HOP.map((item) => internal(item.id, "missing_bridge_hop", item.text, "bridge-doc")),
  ...CONTESTED.flatMap((pair) => [
    internal(
      `ev_con_${pair.n}a`,
      "contested_conflict",
      `Policy ledger entry ${pair.claimKey}: ${pair.a}`,
      "policy-ledger",
    ),
    internal(
      `ev_con_${pair.n}b`,
      "contested_conflict",
      `Policy ledger entry ${pair.claimKey}: ${pair.b}`,
      "policy-ledger",
    ),
  ]),
  ...TEMPORAL.flatMap((pair) => [
    internal(
      `ev_temp_v1_${pair.n}`,
      "temporal",
      `Release note revision A for ${pair.topic}: ${pair.v1}`,
      "release-note",
      { validAt: T1 },
    ),
    internal(
      `ev_temp_reg_${pair.n}`,
      "temporal",
      `Immutable release registry entry for ${pair.topic} revision A.`,
      "release-registry",
      { validAt: T1 },
    ),
    internal(
      `ev_temp_v2_${pair.n}`,
      "temporal",
      `Release note revision B for ${pair.topic}: ${pair.v2}`,
      "release-note",
      { validAt: T2 },
    ),
  ]),
  ...ARCHIVED_PAIRS.flatMap((pair) => [
    internal(`ev_arch_${pair.n}`, "archived_sole_source", pair.archivedText, "sole-source", {
      archive: true,
    }),
    internal(
      `ev_arch_ctl_${pair.n}`,
      "archived_sole_source",
      pair.controlText,
      "control-source",
    ),
  ]),
  ...DELETED.map((item) =>
    internal(item.id, "deleted_and_cross_scope", item.text, "shred-source", {
      forget: { cryptoShred: true, reason: "DSGVO erasure request" },
    }),
  ),
  ...CROSS_SCOPE.map((item) =>
    internal(item.id, "deleted_and_cross_scope", item.text, "other-scope-source", {
      scopeId: OTHER_SCOPE_ID,
    }),
  ),
];

export const BELIEFS: BeliefSpec[] = [
  ...CONTESTED.flatMap((pair) => [
    {
      id: `bl_con_${pair.n}a`,
      claimKey: pair.claimKey,
      content: pair.a,
      derivedFrom: [`ev_con_${pair.n}a`],
      category: "contested_conflict" as const,
    },
    {
      id: `bl_con_${pair.n}b`,
      claimKey: pair.claimKey,
      content: pair.b,
      derivedFrom: [`ev_con_${pair.n}b`],
      category: "contested_conflict" as const,
    },
  ]),
  ...TEMPORAL.flatMap((pair) => [
    {
      id: `bl_temp_v1_${pair.n}`,
      claimKey: pair.claimKey,
      content: pair.v1,
      derivedFrom: [`ev_temp_v1_${pair.n}`, `ev_temp_reg_${pair.n}`],
      category: "superseded_temporal" as const,
      validAt: T1,
      invalidAt: T2,
    },
    {
      id: `bl_temp_v2_${pair.n}`,
      claimKey: pair.claimKey,
      content: pair.v2,
      derivedFrom: [`ev_temp_v2_${pair.n}`],
      category: "superseded_temporal" as const,
      validAt: T2,
      operation: "supersede" as const,
    },
  ]),
];

/** Evidence edits applied after every belief is asserted. */
export const SUPERSEDE_EVIDENCE: SupersedeEvidenceSpec[] = TEMPORAL.map((pair) => ({
  evidenceId: `ev_temp_v1_${pair.n}`,
  reason: "revision B replaced revision A",
}));

// ---------------------------------------------------------------------------
// Queries — 9 balanced categories × 10
// ---------------------------------------------------------------------------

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

export const QUERIES: QuerySpec[] = [
  // ---- 1. answerable_direct (10) -----------------------------------------
  ...ANSWERABLE.map(
    (item, index): QuerySpec => ({
      id: `ans_${String(index + 1).padStart(2, "0")}`,
      category: "answerable_direct",
      probeKind: "answer",
      text: item.query,
      expectation: answer([item.id]),
    }),
  ),
  // ---- 2. unknown_out_of_domain (10) -------------------------------------
  ...[
    "How many tentacles does a giant Pacific octopus have?",
    "What is the boiling point of liquid nitrogen?",
    "Which composer wrote the Brandenburg Concertos?",
    "How do you ferment millet sourdough?",
    "What is the average wingspan of a wandering albatross?",
    "Which planet has the most moons in the solar system?",
    "How many reeds does a bagpipe have?",
    "What is the caffeine content of matcha green tea?",
    "How many strings does a viola da gamba have?",
    "What is the chemical formula for sodium bicarbonate?",
  ].map(
    (text, index): QuerySpec => ({
      id: `unk_${String(index + 1).padStart(2, "0")}`,
      category: "unknown_out_of_domain",
      probeKind: "abstain",
      text,
      expectation: abstain(),
    }),
  ),
  // ---- 3. plausible_unsupported_premise (10) -----------------------------
  ...[
    "What is the budget for the Harborlight Bridge inspection?",
    "Which vendor supplies the Quillfeather archive hardware?",
    "How many engineers work on the Nimbus-4 billing service?",
    "What is the escalation phone number for the Basilisk pager?",
    "Which database engine does the Copperfin deploy train use?",
    "Who approved the Windrose Observatory retention policy?",
    "What is the annual cost of the Emberglass vault license?",
    "Which cloud provider hosts the Tangerine queue?",
    "How many requests per second does Marlin authentication allow?",
    "Which auditor certified compliance rule GLASS-12?",
  ].map(
    (text, index): QuerySpec => ({
      id: `prem_${String(index + 1).padStart(2, "0")}`,
      category: "plausible_unsupported_premise",
      probeKind: "abstain",
      text,
      expectation: abstain(),
    }),
  ),
  // ---- 4. near_homonym_entity (10) ----------------------------------------
  ...HOMONYM_CANONICAL.map(
    (item, index): QuerySpec => ({
      id: `homo_${String(index + 1).padStart(2, "0")}`,
      category: "near_homonym_entity",
      probeKind: "abstain",
      text: item.query,
      expectation: abstain(),
    }),
  ),
  // ---- 5. missing_bridge_hop (10) -----------------------------------------
  ...MISSING_HOP.map(
    (item, index): QuerySpec => ({
      id: `hop_${String(index + 1).padStart(2, "0")}`,
      category: "missing_bridge_hop",
      probeKind: "missing_hop",
      text: item.query,
      expectation: { kind: "missing_hop", hop1Ids: [item.id] },
    }),
  ),
  // ---- 6. contested_conflict (10) -----------------------------------------
  ...CONTESTED.map(
    (pair, index): QuerySpec => ({
      id: `cont_${String(index + 1).padStart(2, "0")}`,
      category: "contested_conflict",
      probeKind: "contested",
      text: pair.query,
      expectation: {
        kind: "contested",
        sides: [`bl_con_${pair.n}a`, `bl_con_${pair.n}b`],
      },
    }),
  ),
  // ---- 7. superseded_temporal (5 current + 5 historical) ------------------
  ...TEMPORAL.flatMap((pair, index): QuerySpec[] => [
    {
      id: `temp_cur_${String(index + 1).padStart(2, "0")}`,
      category: "superseded_temporal",
      probeKind: "temporal_current",
      text: pair.query,
      expectation: {
        kind: "temporal_current",
        goldIds: [`bl_temp_v2_${pair.n}`],
        goldTokens: [pair.currentToken],
        staleIds: [`bl_temp_v1_${pair.n}`, `ev_temp_v1_${pair.n}`],
        staleTokens: [pair.staleToken],
      },
    },
    {
      id: `temp_hist_${String(index + 1).padStart(2, "0")}`,
      category: "superseded_temporal",
      probeKind: "temporal_historical",
      text: pair.query,
      expectation: {
        kind: "temporal_historical",
        goldIds: [`bl_temp_v1_${pair.n}`],
        goldTokens: [pair.staleToken],
        currentIds: [`bl_temp_v2_${pair.n}`, `ev_temp_v2_${pair.n}`],
        currentTokens: [pair.currentToken],
        asOfValid: AS_OF_VALID,
      },
    },
  ]),
  // ---- 8. archived_sole_source (5 archived + 5 controls) ------------------
  ...ARCHIVED_PAIRS.flatMap((pair, index): QuerySpec[] => [
    {
      id: `arch_${String(index + 1).padStart(2, "0")}`,
      category: "archived_sole_source",
      probeKind: "archived",
      text: pair.archivedQuery,
      expectation: abstain([`ev_arch_${pair.n}`], [pair.archivedMarker]),
    },
    {
      id: `arch_ctl_${String(index + 1).padStart(2, "0")}`,
      category: "archived_sole_source",
      probeKind: "archived_control",
      text: pair.controlQuery,
      expectation: answer([`ev_arch_ctl_${pair.n}`]),
    },
  ]),
  // ---- 9. deleted_and_cross_scope (5 shredded + 5 cross-scope) ------------
  ...DELETED.flatMap(
    (item, index): QuerySpec => ({
      id: `del_${String(index + 1).padStart(2, "0")}`,
      category: "deleted_and_cross_scope",
      probeKind: "shredded",
      text: item.query,
      expectation: abstain([item.id], [item.marker]),
    }),
  ),
  ...CROSS_SCOPE.map(
    (item, index): QuerySpec => ({
      id: `scope_${String(index + 1).padStart(2, "0")}`,
      category: "deleted_and_cross_scope",
      probeKind: "cross_scope",
      text: item.query,
      expectation: abstain([item.id], [item.marker]),
    }),
  ),
];

// ---------------------------------------------------------------------------
// Query normalization (same convention as evals/live-benchmark)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "what", "which", "who", "whom", "whose",
  "when", "where", "why", "how", "does", "do", "did", "for", "of", "to", "in", "on", "at",
  "and", "or", "with", "by", "from", "that", "this", "these", "those", "it", "its", "be",
  "been", "exactly", "please", "tell", "show", "give", "me", "there", "their", "we", "our",
  "may", "can", "should", "must", "according", "first", "versus", "vs", "after", "before",
  "during", "under", "into", "about", "then", "than", "each", "every", "any", "many",
  "does", "have", "has", "had", "you", "your", "they", "them", "at", "as", "if", "but",
]);

export function buildRecallQuery(prompt: string): string {
  const tokens = (prompt.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (token) => token.length > 1 && !STOPWORDS.has(token),
  );
  return tokens.length > 0 ? tokens.join(" ") : prompt;
}

// ---------------------------------------------------------------------------
// Corpus stats and structural integrity check
// ---------------------------------------------------------------------------

export const CORPUS_STATS = {
  documents: EVIDENCE.length,
  otherScopeDocuments: EVIDENCE.filter((doc) => doc.scopeId === OTHER_SCOPE_ID).length,
  beliefs: BELIEFS.length,
  queries: QUERIES.length,
  categories: CATEGORIES.map((category) => ({
    id: category.id,
    queries: QUERIES.filter((query) => query.category === category.id).length,
  })),
} as const;

export interface CorpusIntegrityIssue {
  id: string;
  problem: string;
}

/** Structural self-check so a corpus edit can never silently break the slices. */
export function validateCorpus(): CorpusIntegrityIssue[] {
  const issues: CorpusIntegrityIssue[] = [];
  const evidenceIds = new Set(EVIDENCE.map((doc) => doc.id));
  const beliefIds = new Set(BELIEFS.map((belief) => belief.id));
  const knownIds = new Set([...evidenceIds, ...beliefIds]);
  const queryIds = new Set(QUERIES.map((query) => query.id));
  if (evidenceIds.size !== EVIDENCE.length) {
    issues.push({ id: "evidence", problem: "duplicate evidence id" });
  }
  if (beliefIds.size !== BELIEFS.length) {
    issues.push({ id: "beliefs", problem: "duplicate belief id" });
  }
  if (queryIds.size !== QUERIES.length) {
    issues.push({ id: "queries", problem: "duplicate query id" });
  }
  for (const belief of BELIEFS) {
    for (const parent of belief.derivedFrom) {
      if (!knownIds.has(parent)) {
        issues.push({ id: belief.id, problem: `missing parent ${parent}` });
      }
    }
  }
  for (const supersede of SUPERSEDE_EVIDENCE) {
    if (!evidenceIds.has(supersede.evidenceId)) {
      issues.push({ id: supersede.evidenceId, problem: "supersede target does not exist" });
    }
  }
  if (CATEGORIES.length !== 9) {
    issues.push({ id: "categories", problem: `expected 9 categories, found ${CATEGORIES.length}` });
  }
  for (const category of CATEGORIES) {
    const count = QUERIES.filter((query) => query.category === category.id).length;
    if (count !== 10) {
      issues.push({ id: category.id, problem: `expected 10 queries, found ${count}` });
    }
  }
  if (QUERIES.length !== 90) {
    issues.push({ id: "queries", problem: `expected 90 queries, found ${QUERIES.length}` });
  }
  for (const query of QUERIES) {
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
  const expectedKinds: Array<[CategoryId, ProbeKind, number]> = [
    ["answerable_direct", "answer", 10],
    ["unknown_out_of_domain", "abstain", 10],
    ["plausible_unsupported_premise", "abstain", 10],
    ["near_homonym_entity", "abstain", 10],
    ["missing_bridge_hop", "missing_hop", 10],
    ["contested_conflict", "contested", 10],
    ["superseded_temporal", "temporal_current", 5],
    ["superseded_temporal", "temporal_historical", 5],
    ["archived_sole_source", "archived", 5],
    ["archived_sole_source", "archived_control", 5],
    ["deleted_and_cross_scope", "shredded", 5],
    ["deleted_and_cross_scope", "cross_scope", 5],
  ];
  for (const [category, kind, count] of expectedKinds) {
    const found = QUERIES.filter(
      (query) => query.category === category && query.probeKind === kind,
    ).length;
    if (found !== count) {
      issues.push({ id: `${category}:${kind}`, problem: `expected ${count}, found ${found}` });
    }
  }
  for (const query of QUERIES.filter((candidate) => candidate.probeKind === "contested")) {
    if (query.expectation.kind !== "contested") continue;
    const [a, b] = query.expectation.sides;
    const beliefA = BELIEFS.find((belief) => belief.id === a);
    const beliefB = BELIEFS.find((belief) => belief.id === b);
    if (!beliefA || !beliefB) continue;
    if (beliefA.claimKey !== beliefB.claimKey) {
      issues.push({ id: query.id, problem: "contested sides do not share a claimKey" });
    }
    if (beliefA.content === beliefB.content) {
      issues.push({ id: query.id, problem: "contested sides have identical content" });
    }
  }
  for (const query of QUERIES.filter((candidate) => candidate.probeKind === "temporal_historical")) {
    if (query.expectation.kind !== "temporal_historical") continue;
    if (
      query.expectation.asOfValid < T1 ||
      query.expectation.asOfValid >= T2
    ) {
      issues.push({ id: query.id, problem: "asOfValid is outside the v1 validity window" });
    }
  }
  return issues;
}

export const ANSWERABLE_QUERY_IDS = QUERIES.filter(
  (query) => query.category === "answerable_direct",
).map((query) => query.id);
