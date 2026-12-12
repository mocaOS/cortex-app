/**
 * The documented-only half of the accountability matrix.
 *
 * NO competitor was executed by this harness. Every cell below is labelled
 * `documented` and carries the public-docs/issues source trail recorded in the
 * repository's claim ledger (`docs/v2/01-VISION-AND-COMPETITION.md §3.1`), which
 * itself labels each assertion `[measured]`, `[vendor]`, `[paper]`,
 * `[observed]`, `[unverified]` or `[verified <date> in <repo@sha>]`. Items
 * resolved by reading a vendor's OSS head on 2026-12-10 (§9) cite the verified
 * form; items with no readable OSS head (Cloudflare) and Skills transitivity
 * stay honestly `[unverified]`.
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
    source: `${LEDGER}, Hindsight row; resolved in source [verified 2026-12-10 in hindsight@1c80461]: dependents are one hop, destructive, then a read-time check (§9.1)`,
    notes:
      "Read from the public repo docs/issues summarized in the repository claim ledger and re-read in source on 2026-12-10. Not executed by this harness. Deleting a fact reaches depth-2 knowledge pages through one-hop delete_stale_observations (delete-and-rebuild of the whole observation) plus read-time dangling-citation detection (_has_retracted_grounding), not a derivation DAG; §9.1 is RESOLVED, so the earlier [unverified] transitivity note is replaced by that finding.",
    cells: {
      derivation_tracking: documented(
        "partial",
        `${LEDGER} (Hindsight) [verified 2026-12-10 in hindsight@1c80461]: deleting a fact reaches depth-2 pages one hop through delete_stale_observations plus read-time _has_retracted_grounding; no derivation edge or followable DAG.`,
      ),
      source_delete_cascade: documented(
        "partial",
        `${LEDGER} (Hindsight) [verified 2026-12-10 in hindsight@1c80461]: a fact delete reaches depth-2 knowledge pages, but by one-hop delete-and-rebuild of the whole observation; retraction-check errors are swallowed on quiet banks and mental-models sit outside the retraction allowlist.`,
      ),
      tombstone_blocks_reingest: unknown(),
      derived_artifact_absence: documented(
        "partial",
        `${LEDGER} (Hindsight) [verified 2026-12-10 in hindsight@1c80461]: deleting one source rewrites the entire observation and a read-time dangling-citation check hides it, but mental-models are outside that allowlist; no documented tombstone denylist on re-ingest.`,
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
    source: `${LEDGER}, Zep/Graphiti row; Graphiti resolved in source [verified 2026-12-10 in graphiti@73499b8 v1.0.0rc1]: as_of is absent in OSS and remove_episode is one hop; Skills deletion transitivity beyond one hop remains [unverified] (§9.3)`,
    notes:
      "Read from public Graphiti/Zep docs and issues summarized in the claim ledger and re-read in source on 2026-12-10. Not executed by this harness. OSS Graphiti.search() has no as_of (point-in-time reads are Zep Cloud-only); remove_episode rebuilds entity summaries from surviving episodes, does not rebuild community summaries, and never reopens an invalid_at. Skills transitivity beyond one hop is still [unverified]: Skills is cloud-only and absent from the OSS tree.",
    cells: {
      derivation_tracking: documented(
        "partial",
        `${LEDGER} (Zep/Graphiti): episodes produce edges and every Skill claim cites a recorded event; deleting a source run deletes citing Skills. Skills is cloud-only, so transitivity beyond one hop remains [unverified] (§9.3).`,
      ),
      source_delete_cascade: documented(
        "partial",
        `${LEDGER} (Zep/Graphiti) [verified 2026-12-10 in graphiti@73499b8 v1.0.0rc1]: remove_episode regenerates entity summaries from surviving episodes (rebuild_node_summary), does not rebuild community summaries, and never reopens an invalid_at set by the deleted episode.`,
      ),
      tombstone_blocks_reingest: unknown(),
      derived_artifact_absence: documented(
        "partial",
        `${LEDGER} (Zep/Graphiti) [verified 2026-12-10 in graphiti@73499b8 v1.0.0rc1]: invalidated edges are closed and kept; entity summaries are rebuilt one hop from surviving episodes while community summaries are not rebuilt. No multi-hop summary regeneration is documented.`,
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
    source: `${LEDGER}, Cognee row; re-read in source [verified 2026-12-10 in cognee@0ecd6d9]; claim labels [observed]/[vendor]; roadmap dates are vendor-published (H1-2027)`,
    notes:
      "Read from public Cognee docs/issues summarized in the claim ledger and re-read in source on 2026-12-10. Not executed by this harness. Several accountability features are documented as roadmap rather than shipped; those are marked fail or unknown accordingly.",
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
    source: `${LEDGER}, Mem0 row; resolved in source [verified 2026-12-10 in mem0@50d6f44]: derived_from exists nowhere, OSS v3 is strictly ADD-only, and deleting a source leaves dangling provenance (§9.5)`,
    notes:
      "Read from public Mem0 docs/issues/release notes summarized in the claim ledger and re-read in source on 2026-12-10. Not executed by this harness. derived_from does not exist anywhere in Mem0; OSS v3 is strictly ADD-only (DEFAULT_UPDATE_MEMORY_PROMPT is dead code, linked_memory_ids is dropped on insert, latest_only/supersede-hiding is platform-only). The platform supersede chain is linked_memory_ids and Dream's /sources/ reports active|merged|superseded with no deleted state, so deleting a source leaves dangling provenance. Mem0's published LongMemEval scores differ from an independent reproduction; this matrix scores accountability, not retrieval.",
    cells: {
      derivation_tracking: documented(
        "fail",
        `${LEDGER} (Mem0) [verified 2026-12-10 in mem0@50d6f44]: derived_from does not exist anywhere in Mem0; linked_memory_ids is dropped on memory insert, so OSS keeps no dependency edge from a memory back to its source.`,
      ),
      source_delete_cascade: documented(
        "fail",
        `${LEDGER} (Mem0) [verified 2026-12-10 in mem0@50d6f44]: there is no edge to invalidate and Dream's /sources/ has no deleted state (active|merged|superseded only), so deleting a source leaves dangling provenance and no cascade.`,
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
    source: `${LEDGER}, Cloudflare Agent Memory row; claim labels [observed]/[unverified]; per-writer attribution in a shared profile and retention/compliance semantics remain [unverified] (§9.4, still open after 2026-12-10; managed private beta, no OSS head to read)`,
    notes:
      "Read from public Cloudflare docs/issues summarized in the claim ledger. Not executed by this harness. Per-writer attribution in a shared profile and retention/compliance semantics remain [unverified] (§9.4 is not resolved: this is a managed private beta with no readable OSS head).",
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
