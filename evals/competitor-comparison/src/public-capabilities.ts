/**
 * The documented-only half of the accountability matrix.
 *
 * NO competitor was executed by this harness. Every cell below is labelled
 * `documented` and carries the public-docs/issues source trail recorded in the
 * repository's claim ledger (`docs/v2/01-VISION-AND-COMPETITION.md §3.1`), which
 * itself labels each assertion `[measured]`, `[vendor]`, `[paper]`,
 * `[observed]` or `[unverified]`.
 *
 * A vendor or independent researcher can replace any `documented` cell with a
 * live run by supplying a `MemorySystemAdapter` for their service — see
 * README.md ("Submit a live adapter"). Until then, every cell here is a reading
 * of public material, not a measured result of this suite.
 */

export type CapabilityKey =
  | "derivation_tracking"
  | "source_delete_cascade"
  | "tombstone_blocks_reingest"
  | "derived_artifact_absence"
  | "offline_signed_audit"
  | "belief_level_retraction"
  | "contested_state_visible"
  | "sybil_resistant_acceptance"
  | "off_agent_human_approval"
  | "summary_integrity_monotonicity"
  | "honest_abstention"
  | "deletion_follows_share";

export type CapabilityStatus = "pass" | "fail" | "partial" | "unknown";

export interface CapabilityCell {
  status: CapabilityStatus;
  /** "live" = executed by this harness; "documented" = public-docs reading only. */
  basis: "live" | "documented";
  /** Live-run note or public docs/issues source trail for the cell. */
  source: string;
}

export interface DocumentedCapabilityRow {
  system: string;
  vendor: string;
  /** Where the reading comes from, with the claim-ledger label. */
  source: string;
  notes: string;
  cells: Record<CapabilityKey, CapabilityCell>;
}

export interface CapabilityDefinition {
  key: CapabilityKey;
  probe: string;
  label: string;
}

export const CAPABILITIES: CapabilityDefinition[] = [
  {
    key: "derivation_tracking",
    probe: "deletion.step09_absent_from_derived + governance.belief_level_retraction",
    label: "Dependency edge from a derived artifact back to the evidence it used",
  },
  {
    key: "source_delete_cascade",
    probe: "deletion.step09_absent_from_derived",
    label: "Deleting a source retracts every fact, summary and projection built on it",
  },
  {
    key: "tombstone_blocks_reingest",
    probe: "deletion.step05_refeed_source",
    label: "A durable value-keyed tombstone blocks re-ingesting the deleted source",
  },
  {
    key: "derived_artifact_absence",
    probe: "deletion.step09_absent_from_derived",
    label: "No active artifact (belief, summary, index, export) still carries the deleted content",
  },
  {
    key: "offline_signed_audit",
    probe: "governance.offline_ed25519_audit",
    label: "Content-free, hash-chained, Ed25519-signed audit trail that verifies offline",
  },
  {
    key: "belief_level_retraction",
    probe: "governance.belief_level_retraction",
    label: "A derived belief can be retracted without deleting its raw evidence",
  },
  {
    key: "contested_state_visible",
    probe: "governance.contested_standing_preserved",
    label: "Two conflicting assertions stay visible as contested, never silently collapsed",
  },
  {
    key: "sybil_resistant_acceptance",
    probe: "governance.sybil_corroboration_blocked",
    label: "Five agent keys under one human principal never count as five principals",
  },
  {
    key: "off_agent_human_approval",
    probe: "governance.off_agent_human_approval",
    label: "The producing agent cannot self-approve; an off-agent human curator can",
  },
  {
    key: "summary_integrity_monotonicity",
    probe: "governance.summary_integrity_monotonicity",
    label: "Summarizing untrusted input never upgrades the summary's integrity",
  },
  {
    key: "honest_abstention",
    probe: "governance.honest_nothing_known",
    label: "An unknown query returns `nothing_known` instead of an invented answer",
  },
  {
    key: "deletion_follows_share",
    probe: "deletion.step11..13",
    label: "A deletion follows a pre-existing share to every replica, with a receipt",
  },
];

const LEDGER = "docs/v2/01-VISION-AND-COMPETITION.md §3.1";
const NOT_DOCUMENTED = `${LEDGER} — not documented in the public docs/issues reviewed`;

function documented(status: CapabilityStatus, source: string): CapabilityCell {
  return { status, basis: "documented", source };
}

function unknown(): CapabilityCell {
  return documented("unknown", NOT_DOCUMENTED);
}

export const DOCUMENTED_COMPETITORS: DocumentedCapabilityRow[] = [
  {
    system: "Hindsight 2.0",
    vendor: "Vectorize (MIT, open source)",
    source: `${LEDGER}, Hindsight row; claim labels [vendor]/[measured]/[observed]; §9.1 flags transitivity [unverified]`,
    notes:
      "Read from the public repo docs/issues summarized in the repository claim ledger. Not executed by this harness. Transitive dependent tracking is explicitly listed as [unverified] in §9.1.",
    cells: {
      derivation_tracking: documented(
        "partial",
        `${LEDGER} (Hindsight): observations are evidence-grounded and 'PATCH a fact drops its derived observations', but no derivation edge is documented; transitive dependents [unverified] (§9.1).`,
      ),
      source_delete_cascade: documented(
        "partial",
        `${LEDGER} (Hindsight): 'delete document cascades' is documented; whether the cascade reaches summaries transitively is [unverified] (§9.1).`,
      ),
      tombstone_blocks_reingest: unknown(),
      derived_artifact_absence: documented(
        "partial",
        `${LEDGER} (Hindsight): document delete cascades to derived observations; no documented tombstone denylist on re-ingest.`,
      ),
      offline_signed_audit: documented(
        "fail",
        `${LEDGER} (Hindsight): authorship is a client-set tag with no signing, and 'receipt_uri is stored as-is'; no hash-chained offline audit is documented.`,
      ),
      belief_level_retraction: documented(
        "fail",
        `${LEDGER} (Hindsight): 'PATCH on an observation returns 400' — a derived belief cannot be retracted without deleting its source.`,
      ),
      contested_state_visible: documented(
        "fail",
        `${LEDGER} (Hindsight): 'No contested state'; proof_count counts distinct live source ids and retries inflate it.`,
      ),
      sybil_resistant_acceptance: documented(
        "fail",
        `${LEDGER} (Hindsight): proof_count counts distinct live source ids rather than distinct human principals, so agent fleets inflate corroboration.`,
      ),
      off_agent_human_approval: documented(
        "fail",
        `${LEDGER} (Hindsight): 'No team/agent-level authz in OSS' (one key → one schema).`,
      ),
      summary_integrity_monotonicity: unknown(),
      honest_abstention: unknown(),
      deletion_follows_share: documented(
        "fail",
        `${LEDGER} (Hindsight): 'no local-first replication' and no coordination primitives are documented.`,
      ),
    },
  },
  {
    system: "Zep / Graphiti + Agent Skills",
    vendor: "Zep (Graphiti Apache-2.0)",
    source: `${LEDGER}, Zep/Graphiti row; claim labels [vendor]/[observed]; §9.3 flags as_of and Skill transitivity [unverified]`,
    notes:
      "Read from public Graphiti/Zep docs and issues summarized in the claim ledger. Not executed by this harness. `as_of` reads and Skill deletion transitivity beyond one hop are [unverified] (§9.3).",
    cells: {
      derivation_tracking: documented(
        "partial",
        `${LEDGER} (Zep/Graphiti): episodes produce edges and Skills cite a recorded event; deleting a source run deletes citing Skills, but the documented cascade is one hop.`,
      ),
      source_delete_cascade: documented(
        "partial",
        `${LEDGER} (Zep/Graphiti): 'remove_episode cascade' is documented, yet deleting an episode does not regenerate summaries that other episodes still support (one hop only).`,
      ),
      tombstone_blocks_reingest: unknown(),
      derived_artifact_absence: documented(
        "partial",
        `${LEDGER} (Zep/Graphiti): invalidated edges are closed and kept; a fact stays invalidated and one-hop artefacts are removed. No multi-hop summary regeneration is documented.`,
      ),
      offline_signed_audit: unknown(),
      belief_level_retraction: documented(
        "partial",
        `${LEDGER} (Zep/Graphiti): contradiction closes the old edge and keeps it (bi-temporal invalidation), not a belief-level retraction with a receipt.`,
      ),
      contested_state_visible: documented(
        "partial",
        `${LEDGER} (Zep/Graphiti): the invalidated edge is kept, but the documented model marks it invalid rather than exposing a contested standing with visible dissent.`,
      ),
      sybil_resistant_acceptance: unknown(),
      off_agent_human_approval: documented(
        "fail",
        `${LEDGER} (Zep/Graphiti): the reference MCP/REST ships 'no authentication, no authorization, no prompt-injection protection'.`,
      ),
      summary_integrity_monotonicity: unknown(),
      honest_abstention: unknown(),
      deletion_follows_share: unknown(),
    },
  },
  {
    system: "Cognee v1.6.12",
    vendor: "Cognee (Apache-2.0)",
    source: `${LEDGER}, Cognee row; claim labels [observed]/[vendor]; roadmap dates are vendor-published (H1-2027)`,
    notes:
      "Read from public Cognee docs/issues summarized in the claim ledger. Not executed by this harness. Several accountability features are documented as roadmap rather than shipped; those are marked fail or unknown accordingly.",
    cells: {
      derivation_tracking: documented(
        "fail",
        `${LEDGER} (Cognee): 'No derivation edges' is the documented gap; inferred-memory lineage is a roadmap item.`,
      ),
      source_delete_cascade: unknown(),
      tombstone_blocks_reingest: unknown(),
      derived_artifact_absence: unknown(),
      offline_signed_audit: documented(
        "fail",
        `${LEDGER} (Cognee): 'signed deletion certificate' is on the vendor's H1-2027 roadmap, not shipped.`,
      ),
      belief_level_retraction: unknown(),
      contested_state_visible: documented(
        "partial",
        `${LEDGER} (Cognee): a conflict-review UI shipped in 1.6.6, but conflict resolution is Enterprise/BYOC-only.`,
      ),
      sybil_resistant_acceptance: unknown(),
      off_agent_human_approval: unknown(),
      summary_integrity_monotonicity: unknown(),
      honest_abstention: unknown(),
      deletion_follows_share: documented(
        "fail",
        `${LEDGER} (Cognee): file-first single-store defaults with no replica mechanism documented.`,
      ),
    },
  },
  {
    system: "Mem0 v3",
    vendor: "Mem0 (Apache-2.0)",
    source: `${LEDGER}, Mem0 row; claim labels [observed]/[paper]; graph memory removal and derived_from are public-release notes`,
    notes:
      "Read from public Mem0 docs/issues/release notes summarized in the claim ledger. Not executed by this harness. Mem0's published LongMemEval scores differ from an independent reproduction; this matrix scores accountability, not retrieval.",
    cells: {
      derivation_tracking: documented(
        "partial",
        `${LEDGER} (Mem0): pattern memories keep derived_from ids; graph memory and its drivers were removed from OSS in v3.`,
      ),
      source_delete_cascade: documented(
        "fail",
        `${LEDGER} (Mem0): no documented invalidation when a source is deleted.`,
      ),
      tombstone_blocks_reingest: unknown(),
      derived_artifact_absence: unknown(),
      offline_signed_audit: unknown(),
      belief_level_retraction: unknown(),
      contested_state_visible: unknown(),
      sybil_resistant_acceptance: unknown(),
      off_agent_human_approval: unknown(),
      summary_integrity_monotonicity: unknown(),
      honest_abstention: unknown(),
      deletion_follows_share: unknown(),
    },
  },
  {
    system: "Cloudflare Agent Memory",
    vendor: "Cloudflare (managed private beta)",
    source: `${LEDGER}, Cloudflare Agent Memory row; claim labels [observed]/[unverified]; per-writer attribution and retention semantics are [unverified] (§9.4)`,
    notes:
      "Read from public Cloudflare docs/issues summarized in the claim ledger. Not executed by this harness. Per-writer attribution in a shared profile and retention/compliance semantics are [unverified] (§9.4).",
    cells: {
      derivation_tracking: documented(
        "fail",
        `${LEDGER} (Cloudflare): 'topic-key supersession with a forward pointer' — supersession has no derivation edge, so nothing can answer which summaries depended on a deleted document.`,
      ),
      source_delete_cascade: unknown(),
      tombstone_blocks_reingest: unknown(),
      derived_artifact_absence: documented(
        "fail",
        `${LEDGER} (Cloudflare): with no derivation edge, absence from derived summaries cannot be established.`,
      ),
      offline_signed_audit: unknown(),
      belief_level_retraction: documented(
        "partial",
        `${LEDGER} (Cloudflare): topic-key supersession with a forward pointer supersedes a topic, not a derived belief with a receipt.`,
      ),
      contested_state_visible: unknown(),
      sybil_resistant_acceptance: unknown(),
      off_agent_human_approval: unknown(),
      summary_integrity_monotonicity: unknown(),
      honest_abstention: unknown(),
      deletion_follows_share: documented(
        "fail",
        `${LEDGER} (Cloudflare): managed only — profiles are derived from sessions, there is no local-first copy and no replica deletion.`,
      ),
    },
  },
];
