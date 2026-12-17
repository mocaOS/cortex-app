/**
 * Frozen gold sets for the Knowledge Graph Quality Benchmark.
 *
 * Every pair is a labelled `(existing, incoming)` candidate pair evaluated
 * against `resolveEntityCandidates()` with default options. The truth labels
 * are hand-written and frozen with this file: the benchmark runner never
 * derives them from the resolver's output.
 *
 * The sets are deliberately balanced around the failure modes that a naive
 * similarity merge gets wrong:
 *
 * - `TRUE_DUPLICATE_PAIRS` — surface variation of one real-world entity:
 *   typos, legal suffixes, acronyms/aliases, diacritics, cross-script
 *   homoglyphs and shared identity properties (domain, email, ticker, …).
 * - `HARD_NON_DUPLICATE_PAIRS` — lexically close but distinct entities:
 *   look-alike organisations, version numbers, short codes, place/person kind
 *   collisions, regional subsidiaries and numbered variants.
 */

import type { EntityCandidate } from "@mocaos/cortex-core";

export type DuplicateCategory =
  | "typo"
  | "legal_suffix"
  | "acronym_alias"
  | "diacritics"
  | "homoglyph"
  | "identity_property";

export type NonDuplicateCategory =
  | "lexical_near_miss"
  | "short_code"
  | "kind_collision"
  | "scope_variant"
  | "numbered_variant"
  | "entity_vs_subsidiary";

export interface CandidateSpec {
  name: string;
  kind?: string;
  aliases?: readonly string[];
  identityProperties?: Record<string, string>;
}

export interface GoldPair<C extends string = string> {
  id: string;
  category: C;
  existing: CandidateSpec;
  incoming: CandidateSpec;
  note?: string;
}

function dup(
  id: string,
  category: DuplicateCategory,
  existing: CandidateSpec,
  incoming: CandidateSpec,
  note?: string,
): GoldPair<DuplicateCategory> {
  return { id, category, existing, incoming, ...(note ? { note } : {}) };
}

function nondup(
  id: string,
  category: NonDuplicateCategory,
  existing: CandidateSpec,
  incoming: CandidateSpec,
  note?: string,
): GoldPair<NonDuplicateCategory> {
  return { id, category, existing, incoming, ...(note ? { note } : {}) };
}

export const TRUE_DUPLICATE_PAIRS: readonly GoldPair<DuplicateCategory>[] = [
  // ---- Typos / plural variants -------------------------------------------
  dup("typo-plural-arts", "typo", { name: "Museum of Crypto Arts" }, { name: "Museum of Crypto Art" }),
  dup("typo-analytics", "typo", { name: "Cortex Analytcs" }, { name: "Cortex Analytics" }),
  dup("typo-kubernetes", "typo", { name: "Kubernets Cluster" }, { name: "Kubernetes Cluster" }),
  dup("typo-treasury", "typo", { name: "Zephyr Treasury" }, { name: "Zephyr Tressury" }),
  dup("typo-logistics", "typo", { name: "Acme Logistcs" }, { name: "Acme Logistics" }),
  dup("typo-hospital", "typo", { name: "Brightline Hospitl" }, { name: "Brightline Hospital" }),
  dup("typo-traders", "typo", { name: "Northwind Tradrs" }, { name: "Northwind Traders" }),
  dup("typo-storage", "typo", { name: "Helios Storge" }, { name: "Helios Storage" }),

  // ---- Legal suffixes -----------------------------------------------------
  dup(
    "legal-gmbh-alias",
    "legal_suffix",
    { name: "Acme GmbH", aliases: ["Acme"], kind: "organization" },
    { name: "Acme", kind: "organization" },
  ),
  dup(
    "legal-inc-alias",
    "legal_suffix",
    { name: "Northwind Inc.", aliases: ["Northwind"] },
    { name: "Northwind" },
  ),
  dup(
    "legal-ltd-alias",
    "legal_suffix",
    { name: "Brightline Ltd", aliases: ["Brightline"] },
    { name: "Brightline" },
  ),
  dup(
    "legal-gmbh-domain",
    "legal_suffix",
    {
      name: "Südwest Holdings GmbH",
      kind: "organization",
      identityProperties: { domain: "sudwest-holdings.example" },
    },
    {
      name: "Sudwest Holdings",
      kind: "organization",
      identityProperties: { domain: "https://www.sudwest-holdings.example/" },
    },
  ),
  dup(
    "legal-llc-domain",
    "legal_suffix",
    {
      name: "Riverbend Partners LLC",
      kind: "organization",
      identityProperties: { domain: "riverbend-partners.example" },
    },
    {
      name: "Riverbend Partners",
      kind: "organization",
      identityProperties: { domain: "riverbend-partners.example" },
    },
  ),
  dup(
    "legal-corpgmbh-identity",
    "legal_suffix",
    {
      name: "Alpenlicht AG",
      kind: "organization",
      identityProperties: { ticker: "ALPN" },
    },
    {
      name: "Alpenlicht Aktiengesellschaft",
      kind: "organization",
      identityProperties: { ticker: "alpn" },
    },
  ),

  // ---- Acronyms and aliases ----------------------------------------------
  dup(
    "alias-mit",
    "acronym_alias",
    { name: "Massachusetts Institute of Technology", aliases: ["MIT"], kind: "organization" },
    { name: "MIT", kind: "organization" },
  ),
  dup(
    "alias-who",
    "acronym_alias",
    { name: "World Health Organization", aliases: ["WHO"], kind: "organization" },
    { name: "WHO", kind: "organization" },
  ),
  dup(
    "alias-ibm",
    "acronym_alias",
    { name: "IBM", kind: "organization" },
    { name: "International Business Machines", aliases: ["IBM"], kind: "organization" },
  ),
  dup(
    "alias-ckg",
    "acronym_alias",
    { name: "Cortex Knowledge Graph", aliases: ["CKG"], kind: "project" },
    { name: "CKG", kind: "project" },
  ),
  dup(
    "alias-esa",
    "acronym_alias",
    { name: "European Space Agency", aliases: ["ESA"], kind: "organization" },
    { name: "ESA", kind: "organization" },
  ),

  // ---- Diacritics ---------------------------------------------------------
  dup("diacritic-mueller", "diacritics", { name: "Müller Logistics" }, { name: "Muller Logistics" }),
  dup("diacritic-suedwest", "diacritics", { name: "Südwest Bank" }, { name: "Sudwest Bank" }),
  dup("diacritic-cafe", "diacritics", { name: "Café Lumière" }, { name: "Cafe Lumiere" }),
  dup("diacritic-goedel", "diacritics", { name: "Gödel Institute" }, { name: "Godel Institute" }),
  dup("diacritic-zuerich", "diacritics", { name: "Zürich Operations" }, { name: "Zurich Operations" }),

  // ---- Cross-script homoglyphs -------------------------------------------
  dup(
    "homoglyph-cyrillic-acme",
    "homoglyph",
    // Cyrillic А (U+0410) reads as Latin A.
    { name: "Аcme Analytics" },
    { name: "Acme Analytics" },
  ),
  dup(
    "homoglyph-cyrillic-muller",
    "homoglyph",
    // Cyrillic М (U+041C) reads as Latin M.
    { name: "Мuller Group" },
    { name: "Muller Group" },
  ),
  dup(
    "homoglyph-cyrillic-security",
    "homoglyph",
    // Cyrillic Ѕ (U+0405) reads as Latin S.
    { name: "Ѕecurity Vault" },
    { name: "Security Vault" },
  ),
  dup(
    "homoglyph-cyrillic-core",
    "homoglyph",
    // All-Cyrillic "Соre" folds to Latin "core".
    { name: "Соre Platform" },
    { name: "Core Platform" },
  ),
  dup(
    "homoglyph-cyrillic-hyphen-org",
    "homoglyph",
    // Cyrillic о/р/е inside an organisation name.
    { name: "Nоrthwind Trading" },
    { name: "Northwind Trading" },
  ),

  // ---- Identity-property matches -----------------------------------------
  dup(
    "identity-email",
    "identity_property",
    {
      name: "Alice Johnson",
      kind: "person",
      identityProperties: { email: "alice.johnson@example.org" },
    },
    {
      name: "A. Johnson",
      kind: "person",
      identityProperties: { email: "Alice.Johnson@Example.org" },
    },
  ),
  dup(
    "identity-domain-acme",
    "identity_property",
    {
      name: "Acme Corporation",
      kind: "organization",
      identityProperties: { domain: "acme.example" },
    },
    {
      name: "Acme",
      kind: "organization",
      identityProperties: { domain: "https://www.acme.example/" },
    },
  ),
  dup(
    "identity-ticker",
    "identity_property",
    {
      name: "Northwind Traders",
      kind: "organization",
      identityProperties: { ticker: "NWTR" },
    },
    {
      name: "Northwind Trading Co",
      kind: "organization",
      identityProperties: { ticker: "nwtr" },
    },
  ),
  dup(
    "identity-github",
    "identity_property",
    {
      name: "Cortex Core Repository",
      kind: "repository",
      identityProperties: { github: "github.com/mocaos/cortex-core" },
    },
    {
      name: "cortex-core",
      kind: "repository",
      identityProperties: { github: "https://www.github.com/mocaos/cortex-core/" },
    },
  ),
  dup(
    "identity-orcid",
    "identity_property",
    {
      name: "Dr. Maria Weber",
      kind: "person",
      identityProperties: { orcid: "0000-0002-1825-0097" },
    },
    {
      name: "M. Weber",
      kind: "person",
      identityProperties: { orcid: "0000000218250097" },
    },
  ),
  dup(
    "identity-doi",
    "identity_property",
    {
      name: "Attention Is All You Need",
      kind: "artifact",
      identityProperties: { doi: "10.48550/arXiv.1706.03762" },
    },
    {
      name: "Attention is all you need (2017)",
      kind: "artifact",
      identityProperties: { doi: "10.48550/arxiv.1706.03762" },
    },
  ),
  dup(
    "identity-slug",
    "identity_property",
    {
      name: "Quarterly Compliance Pack",
      kind: "document",
      identityProperties: { slug: "compliance-pack-2026-q1" },
    },
    {
      name: "Compliance Pack Q1 2026",
      kind: "document",
      identityProperties: { slug: "Compliance-Pack-2026-Q1/" },
    },
  ),
];

export const HARD_NON_DUPLICATE_PAIRS: readonly GoldPair<NonDuplicateCategory>[] = [
  // ---- Lexically close organisations -------------------------------------
  nondup(
    "near-apple-records",
    "lexical_near_miss",
    { name: "Apple Inc.", kind: "organization" },
    { name: "Apple Records", kind: "organization" },
  ),
  nondup(
    "near-berkshire-energy",
    "entity_vs_subsidiary",
    { name: "Berkshire Hathaway", kind: "organization" },
    { name: "Berkshire Hathaway Energy", kind: "organization" },
  ),
  nondup(
    "near-bank-merrill",
    "entity_vs_subsidiary",
    { name: "Bank of America", kind: "organization" },
    { name: "Bank of America Merrill Lynch", kind: "organization" },
  ),
  nondup(
    "near-winterfell-castle",
    "entity_vs_subsidiary",
    { name: "Winterfell", kind: "place" },
    { name: "Winterfell Castle", kind: "place" },
  ),
  nondup(
    "near-alpha-bank-uk",
    "entity_vs_subsidiary",
    { name: "Alpha Bank", kind: "organization" },
    { name: "Alpha Bank UK", kind: "organization" },
  ),
  nondup(
    "near-northwind-southwind",
    "lexical_near_miss",
    { name: "Northwind Traders", kind: "organization" },
    { name: "Southwind Traders", kind: "organization" },
  ),
  nondup(
    "near-google-googol",
    "lexical_near_miss",
    { name: "Google", kind: "organization" },
    { name: "Googol", kind: "concept" },
  ),
  nondup(
    "near-amazon-river",
    "lexical_near_miss",
    { name: "Amazon River", kind: "place" },
    { name: "Amazon Inc", kind: "organization" },
  ),
  nondup(
    "near-new-york-city",
    "entity_vs_subsidiary",
    { name: "New York", kind: "place" },
    { name: "New York City", kind: "place" },
  ),
  nondup(
    "near-cafe-lumiere-berlin",
    "lexical_near_miss",
    { name: "Café Lumière", kind: "organization" },
    { name: "Café Lumière Berlin", kind: "place" },
  ),

  // ---- Versioned / numbered variants -------------------------------------
  nondup("version-v1-v2", "short_code", { name: "v1" }, { name: "v2" }),
  nondup("version-v1-v10", "short_code", { name: "v1" }, { name: "v10" }),
  nondup("version-a1-b1", "short_code", { name: "A1" }, { name: "B1" }),
  nondup("version-cortex-v1-v2", "numbered_variant", { name: "Cortex v1" }, { name: "Cortex v2" }),
  nondup("version-iphone-15-16", "numbered_variant", { name: "iPhone 15" }, { name: "iPhone 16" }),
  nondup("version-model-s-x", "numbered_variant", { name: "Model S" }, { name: "Model X" }),
  nondup("version-region-1-2", "numbered_variant", { name: "Region 1" }, { name: "Region 2" }),
  nondup("version-phase-i-ii", "numbered_variant", { name: "Phase I" }, { name: "Phase II" }),
  nondup("version-tier-1-2", "numbered_variant", { name: "Tier 1" }, { name: "Tier 2" }),
  nondup("version-release-2025-2026", "numbered_variant", { name: "Release 2025" }, { name: "Release 2026" }),

  // ---- Short codes --------------------------------------------------------
  nondup("code-aa-ab", "short_code", { name: "AA" }, { name: "AB" }),
  nondup("code-aa-aaa", "short_code", { name: "AA" }, { name: "AAA" }),
  nondup("code-q1-q2", "short_code", { name: "Q1" }, { name: "Q2" }),
  nondup("code-111111-111112", "short_code", { name: "111111" }, { name: "111112" }),
  nondup("code-x9-y9", "short_code", { name: "X9" }, { name: "Y9" }),

  // ---- Regional / scope variants -----------------------------------------
  nondup(
    "scope-acme-us-eu",
    "scope_variant",
    { name: "Acme US", kind: "organization" },
    { name: "Acme EU", kind: "organization" },
  ),
  nondup(
    "scope-project-alpha-beta",
    "scope_variant",
    { name: "Project Alpha", kind: "project" },
    { name: "Project Beta", kind: "project" },
  ),
  nondup(
    "scope-region-us-eu",
    "scope_variant",
    { name: "Region US", kind: "place" },
    { name: "Region EU", kind: "place" },
  ),
  nondup(
    "scope-team-a-b",
    "scope_variant",
    { name: "Team A", kind: "team" },
    { name: "Team B", kind: "team" },
  ),
  nondup(
    "scope-john-jane-smith",
    "scope_variant",
    { name: "John Smith", kind: "person" },
    { name: "Jane Smith", kind: "person" },
  ),

  // ---- Kind collisions (same surface, different kind) ---------------------
  nondup(
    "kind-jordan-person-country",
    "kind_collision",
    { name: "Jordan", kind: "person" },
    { name: "Jordan", kind: "country" },
  ),
  nondup(
    "kind-mercury-planet-person",
    "kind_collision",
    { name: "Mercury", kind: "planet" },
    { name: "Mercury", kind: "person" },
  ),
  nondup(
    "kind-apple-company-fruit",
    "kind_collision",
    { name: "Apple", kind: "organization" },
    { name: "Apple", kind: "concept" },
  ),
  nondup(
    "kind-washington-person-place",
    "kind_collision",
    { name: "Washington", kind: "person" },
    { name: "Washington", kind: "place" },
  ),
  nondup(
    "kind-orion-constellation-company",
    "kind_collision",
    { name: "Orion", kind: "place" },
    { name: "Orion", kind: "organization" },
  ),
  nondup(
    "kind-amelia-person-place",
    "kind_collision",
    { name: "Amelia", kind: "person" },
    { name: "Amelia", kind: "place" },
  ),
];

/** Convert one gold-set spec into a resolver candidate with a stable id. */
export function candidateFromSpec(
  spec: CandidateSpec,
  id: string,
): EntityCandidate {
  return {
    id,
    name: spec.name,
    ...(spec.kind ? { kind: spec.kind } : {}),
    ...(spec.aliases ? { aliases: [...spec.aliases] } : {}),
    ...(spec.identityProperties
      ? { identityProperties: { ...spec.identityProperties } }
      : {}),
  };
}
