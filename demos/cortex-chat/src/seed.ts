/**
 * Pre-seeded institutional Cortex v2 graph for the demo.
 *
 * Two scopes, eight signed evidence items, six compiled beliefs covering
 * `accepted`, `corroborated`, `proposed` and `contested` standings, plus the
 * legacy 90-day token policy that powers the `forget()` money-shot.
 *
 * Everything is recorded through the real engine: Ed25519 signatures, verbatim
 * quote verification, standing computed from distinct principals and evidence
 * roots, and cascade semantics on forget. No fixture bypasses the gateway.
 */

import {
  CortexEngine,
  generateKeypair,
  type BeliefRecord,
  type EvidenceRecord,
  type IntegrityLevel,
  type PrincipalKeypair,
  type ScopeKind,
} from "@mocaos/cortex-core";

export const TEAM_SCOPE = "scope:acme-eng";
export const EXEC_SCOPE = "scope:acme-exec";


const AT = (month: number, day: number, hour = 9): number =>
  Date.UTC(2026, month - 1, day, hour, 0, 0);

export interface DemoPrincipal {
  principal: PrincipalKeypair;
  name: string;
  role: string;
}

export interface SeedEvidence {
  id: string;
  scopeId: string;
  title: string;
  sourceUri: string;
  integrity: IntegrityLevel;
  recordedBy: string;
}

export interface SeedBelief {
  id: string;
  scopeId: string;
  claimKey: string;
  standing: string;
  content: string;
}

export interface SeedScopeSummary {
  id: string;
  name: string;
  kind: ScopeKind;
  policyHint: string;
  evidenceIds: string[];
  beliefIds: string[];
  contestedBeliefIds: string[];
}

export interface SeedHandles {
  /** Evidence + derived belief that the ForgetButton crypto-shreds. */
  legacyToken: { evidenceId: string; beliefId: string };
  /** Contradictory deploy-freeze memos, both `contested`. */
  deployFreeze: { engBeliefId: string; platformBeliefId: string };
  /** Accepted multi-hop belief whose why() tree is >= 2 levels deep. */
  aurora: { beliefId: string };
  /** Corroborated org-level belief built from contract + untrusted vendor claim. */
  contractSla: { beliefId: string };
  /** German + English failover runbook belief, still `proposed`. */
  failover: { beliefId: string };
}

export interface ChatSeed {
  scopes: SeedScopeSummary[];
  teamScope: SeedScopeSummary;
  execScope: SeedScopeSummary;
  principals: Array<{ id: string; name: string; role: string }>;
  evidence: SeedEvidence[];
  beliefs: SeedBelief[];
  handles: SeedHandles;
  sessionPrincipalId: string;
  /** Ids that a change to a scope's blast radius can be demonstrated with. */
  blastRadius: { teamOnlyEvidenceId: string; execOnlyEvidenceId: string };
}

// ---------------------------------------------------------------------------
// Company characters
// ---------------------------------------------------------------------------

export const DEMO_PRINCIPALS = [
  { id: "human:maya", name: "Maya Chen", role: "Principal engineer, payments" },
  { id: "human:jonas", name: "Jonas Weber", role: "SRE, EU failover on-call" },
  { id: "human:sam", name: "Sam Okafor", role: "Security incident commander" },
  { id: "human:grace", name: "Grace Lindqvist", role: "Compliance & contracts" },
  { id: "human:linus", name: "Linus Park", role: "Platform lead" },
] as const;

// ---------------------------------------------------------------------------
// Documents (verbatim quote targets are marked in the tests via exact slices)
// ---------------------------------------------------------------------------

const ARCH_DECISION = `Aurora Payment Architecture Decision (ADR-014)

Status: accepted by the Architecture Review Board on 2026-09-14.
Owner: Maya Chen (payments).

Aurora is the single payment gateway for EU checkout. The gateway owns idempotency keys, retry
semantics and settlement reconciliation; downstream services must never generate their own
idempotency keys. Every capture, refund and partial settlement is written to the Aurora ledger
before the order state machine advances.

The decision replaces the legacy split of Adyen (cards) plus an in-house wallet ledger. The
migration is gated on a dual-write window of four weeks and a signed reconciliation report.
Failover behaviour is defined by the EU failover runbook, not by this document.

Consequences: finance reporting reads only the Aurora ledger; the reconciliation job is the
single source of truth for settlement disputes. A refund that is not present in Aurora is
treated as not having happened.`;

const FAILOVER_RUNBOOK = `Failover-SLA Runbook — Aurora payments (DE/EN)

Bei einem Ausfall von Aurora Primary erfolgt das Failover auf Aurora EU-West innerhalb von
90 Sekunden. Das RPO beträgt 5 Minuten, das RTO 15 Minuten. Der On-Call-Engineer löst das
Failover über den Runbook-Schalter "eu-west-promote" aus und bestätigt es im Incident-Kanal.

If Aurora Primary fails, traffic fails over to Aurora EU-West within 90 seconds. The RPO is
5 minutes and the RTO is 15 minutes. The on-call engineer triggers "eu-west-promote" and
confirms in the incident channel. A failover without a confirmation is rolled back after
10 minutes.

The runbook covers card authorisation and settlement traffic. Wallet top-ups are drained, not
failed over, because the wallet ledger is region-local. The quarterly game day exercises both
the German and the English wording so the on-call rotation cannot hide behind translation.`;

const CONTRACT_TERMS = `Master Services Agreement — Aurora Payments, section 7 (Availability)

Section 7.2 Availability. Aurora will make the payment gateway available 99.95% of the time
in each calendar month, measured at the EU ingress. Planned maintenance announced 72 hours in
advance does not count against availability, except during the December retail freeze.

Section 7.3 Service credits. Below 99.95% the customer receives 10% of the monthly fee; below
99.5% the credit rises to 25%; below 99.0% the customer may terminate for cause with 30 days
notice. Credits are the sole remedy and must be claimed within 45 days of the affected month.

Section 7.4 Failover. The supplier's regional failover target is an RTO of 15 minutes and an
RPO of 5 minutes. The contract does not warrant a specific failover trigger time; the
supplier's published runbook is incorporated by reference.

Section 12.1 Audit. The customer may audit the supplier once per contract year with 14 days
notice, limited to the availability and settlement records relevant to section 7.`;

const INCIDENT_POSTMORTEM = `Security Incident Postmortem — INC-2291 (Aurora webhook replay)

Severity: SEV-2. Incident commander: Sam Okafor. Window: 2026-10-03 21:14–23:02 UTC.

Aurora webhook signing secrets were rotated without a dual-secret overlap window. For 108
minutes, replayed webhook deliveries from the previous secret were accepted as fresh payment
captures, producing 41 duplicate settlement rows in the ledger. No customer was charged twice;
the ledger was reconciled from the Aurora settlement export at 23:40 UTC.

Root cause: the secret rotation runbook assumed a five-minute overlap that the gateway does not
provide for outbound webhooks. The gateway only signs with the newest secret, so the receiver
must keep the previous secret for at least 24 hours.

Remediation: (1) keep two secrets active for 72 hours during rotation, (2) add replay-window
assertions to the webhook receiver, (3) add an alert when duplicate settlement rows exceed two
in an hour. The incident did not affect availability and did not breach the contract SLA.

Lesson recorded for the graph: a vendor's "zero downtime rotation" claim is not evidence that
the receiver can verify signatures during the overlap.`;

const DEPLOY_FREEZE_ENG = `Engineering memo — Company-wide deploy freeze, 20 December to 2 January

From: Maya Chen, engineering. Valid for all product and platform services.

No production deploys between 20 December and 2 January inclusive. This is a company-wide
freeze: the change calendar is empty for every service, including payments, search and the
customer portal. Hotfixes require a VP waiver and an incident ticket. The freeze protects the
retail peak and the on-call rotation, which is already at minimum staffing.

Exception process: open CHG-freeze-<service>, attach the VP waiver and the rollback plan, and
page the release manager. The freeze lifts on 3 January at 09:00 CET.`;

const DEPLOY_FREEZE_PLATFORM = `Platform change calendar — December retail window (no company-wide freeze)

From: Linus Park, platform. Applies to all platform-owned services.

There is no company-wide deploy freeze this December. Only the payment service is frozen,
from 24 December to 26 December inclusive, because Aurora settlement reconciliation must run
undisturbed. Search, the customer portal and internal tooling deploy normally, subject to the
usual Friday-after-14:00 no-deploy rule.

The engineering memo that claims a 20 December to 2 January company-wide freeze is outdated:
it was drafted before the platform calendar was reconciled with the retail plan. Teams that
need a code freeze should scope it to their own service and register it on the change calendar.`;

const VENDOR_CLAIM = `Aurora Payments — press release: "Zero-downtime migration, unlimited throughput"

Aurora Payments today announced that its migration programme delivers zero-downtime cutovers
and unlimited throughput for enterprise customers. According to the vendor, regional failover
is instantaneous and the settlement ledger is globally consistent at all times.

The release does not publish an RTO, an RPO or a failover trigger time. It is a marketing
claim from an external party; it has not been verified against the contract, the runbook or
any incident record. Treat it as an assertion to check, never as institutional evidence.`;

const LEGACY_TOKEN_POLICY = `Legacy API Token Policy — 90-day rotation (superseded in practice, never formally retired)

Every human-issued API token must be rotated every 90 days. Tokens older than 90 days are
revoked automatically by the legacy identity service at 02:00 UTC on the 91st day. The policy
was written for the 2024 identity service, which had no scoped tokens and no per-service
credentials.

The policy names a "legacy" rotation calendar that is still referenced by two internal
dashboards. It is the only document in the graph that defines the 90-day rotation window, so
questions about the 90-day API token policy resolve to this memo and nothing else.

Retirement note: the replacement scoped-token policy has not been written. Until it is, the
90-day rule is the standing written policy even though platform teams mostly ignore it.`;

// ---------------------------------------------------------------------------
// Seed
// ---------------------------------------------------------------------------

export interface SeedOptions {
  /** Deterministic clock override for tests. */
  now?: () => number;
}

function keypair(
  principalId: string,
  kind: "human" | "agent" | "curator" | "service",
  owner?: string,
): PrincipalKeypair {
  return generateKeypair(principalId, kind, undefined, owner);
}

/**
 * Reset helper: returns a fresh engine with the demo graph installed.
 * The caller owns the engine and must `close()` it.
 */
export async function createSeededEngine(
  options: SeedOptions & { engine?: CortexEngine } = {},
): Promise<{ engine: CortexEngine; seed: ChatSeed }> {
  const engine =
    options.engine ??
    new CortexEngine({
      dbPath: ":memory:",
      ...(options.now ? { now: options.now } : {}),
    });
  const seed = await seedInstitutionalGraph(engine);
  return { engine, seed };
}

/** Records the demo graph into an already-open engine and returns its handles. */
export async function seedInstitutionalGraph(engine: CortexEngine): Promise<ChatSeed> {
  const people = new Map<string, DemoPrincipal>();
  for (const entry of DEMO_PRINCIPALS) {
    const principal = keypair(entry.id, "human");
    engine.registerPrincipal(principal);
    people.set(entry.id, { principal, name: entry.name, role: entry.role });
  }
  // The demo's write session runs as Maya; every document still carries its own author.
  const sessionPrincipal = people.get("human:maya")?.principal;
  if (!sessionPrincipal) throw new Error("seed: session principal missing");

  const team = engine.createScope(
    {
      id: TEAM_SCOPE,
      name: "Acme Engineering",
      kind: "team",
      // Two independent humans corroborate; three (or two independent evidence
      // roots) accept. This is what makes standing visible in the demo.
      minDistinctPrincipals: 3,
      minDistinctEvidenceRoots: 2,
      requireHumanApproval: false,
    },
    sessionPrincipal,
  );
  const exec = engine.createScope(
    {
      id: EXEC_SCOPE,
      name: "Acme Executive / Contracts",
      kind: "org",
      minDistinctPrincipals: 2,
      minDistinctEvidenceRoots: 2,
      requireHumanApproval: true,
    },
    sessionPrincipal,
  );

  const evidenceList: Array<EvidenceRecord & { title: string }> = [];
  const record = async (
    author: string,
    input: {
      title: string;
      scopeId: string;
      content: string;
      sourceUri: string;
      integrity?: IntegrityLevel;
      sourceClass?: string;
      recordedAt: number;
      validAt?: number;
      assertedBy?: string;
    },
  ): Promise<EvidenceRecord & { title: string }> => {
    const principal = people.get(author)?.principal;
    if (!principal) throw new Error(`seed: unknown author ${author}`);
    const created = await engine.recordEvidence(
      {
        scopeId: input.scopeId,
        content: input.content,
        sourceUri: input.sourceUri,
        sourceClass: input.sourceClass ?? "verified_internal",
        assertedBy: input.assertedBy ?? principal.principalId,
        integrity: input.integrity ?? "verified_internal",
        recordedAt: input.recordedAt,
        validAt: input.validAt ?? input.recordedAt,
        cryptoShred: true,
        metadata: { title: input.title, demo: "cortex-chat" },
      },
      principal,
    );
    evidenceList.push({ ...created, title: input.title });
    return { ...created, title: input.title };
  };

  const evArch = await record("human:maya", {
    title: "ADR-014 — Aurora payment architecture",
    scopeId: TEAM_SCOPE,
    content: ARCH_DECISION,
    sourceUri: "https://wiki.acme.internal/engineering/adr-014-aurora",
    recordedAt: AT(9, 14, 10),
  });
  const evRunbook = await record("human:jonas", {
    title: "Failover-SLA runbook (DE/EN)",
    scopeId: TEAM_SCOPE,
    content: FAILOVER_RUNBOOK,
    sourceUri: "https://runbooks.acme.internal/payments/failover-sla",
    recordedAt: AT(10, 2, 8),
  });
  const evIncident = await record("human:sam", {
    title: "INC-2291 — Aurora webhook replay postmortem",
    scopeId: TEAM_SCOPE,
    content: INCIDENT_POSTMORTEM,
    sourceUri: "https://postmortems.acme.internal/inc-2291",
    recordedAt: AT(10, 4, 12),
  });
  const evFreezeEng = await record("human:maya", {
    title: "Engineering memo — company-wide deploy freeze",
    scopeId: TEAM_SCOPE,
    content: DEPLOY_FREEZE_ENG,
    sourceUri: "https://wiki.acme.internal/engineering/deploy-freeze-2026",
    recordedAt: AT(11, 18, 16),
    validAt: AT(12, 20, 0),
  });
  const evFreezePlatform = await record("human:linus", {
    title: "Platform change calendar — no company-wide freeze",
    scopeId: TEAM_SCOPE,
    content: DEPLOY_FREEZE_PLATFORM,
    sourceUri: "https://wiki.acme.internal/platform/change-calendar-2026",
    recordedAt: AT(11, 24, 11),
    validAt: AT(12, 19, 0),
  });
  const evToken = await record("human:grace", {
    title: "Legacy API token policy — 90-day rotation",
    scopeId: TEAM_SCOPE,
    content: LEGACY_TOKEN_POLICY,
    sourceUri: "https://wiki.acme.internal/security/api-token-policy-2024",
    recordedAt: AT(6, 3, 9),
    validAt: AT(1, 15, 0),
  });
  const evContract = await record("human:grace", {
    title: "Aurora MSA — availability and service credits",
    scopeId: EXEC_SCOPE,
    content: CONTRACT_TERMS,
    sourceUri: "https://contracts.acme.internal/aurora/msa-2026.pdf",
    sourceClass: "document",
    recordedAt: AT(8, 21, 14),
    validAt: AT(9, 1, 0),
  });
  const evVendor = await record("human:linus", {
    title: "Aurora press release — zero-downtime claim",
    scopeId: EXEC_SCOPE,
    content: VENDOR_CLAIM,
    sourceUri: "https://vendor.aurorapay.example/press/2026-zero-downtime",
    sourceClass: "external",
    integrity: "untrusted_external",
    recordedAt: AT(11, 5, 10),
  });

  // -- beliefs ------------------------------------------------------------

  const failover = await engine.assertBelief(
    {
      scopeId: TEAM_SCOPE,
      kind: "procedure",
      claimKey: "payments.failover.sla",
      content:
        "If Aurora Primary fails, EU traffic fails over to Aurora EU-West within 90 seconds, with an RPO of 5 minutes and an RTO of 15 minutes; the on-call engineer promotes EU-West explicitly.",
      derivedFrom: [evRunbook.id],
      quotes: ["traffic fails over to Aurora EU-West within 90 seconds"],
      validAt: AT(10, 2, 8),
      metadata: {
        title: "EU failover SLA",
        languages: ["de", "en"],
        exercises: "bilingual runbook drill",
      },
      entities: [
        { name: "Aurora Primary", kind: "system" },
        { name: "Aurora EU-West", kind: "region" },
        { name: "On-call engineer", kind: "role" },
      ],
      relations: [
        { from: "Aurora Primary", predicate: "fails_over_to", to: "Aurora EU-West" },
      ],
    },
    people.get("human:jonas")!.principal,
  );

  // Multi-hop: the architecture belief rests on a document, a runbook belief
  // and an incident postmortem, so why() is a real tree, not a flat list.
  const aurora = await engine.assertBelief(
    {
      scopeId: TEAM_SCOPE,
      kind: "fact",
      claimKey: "payments.aurora.architecture",
      content:
        "Aurora is the single EU payment gateway and owns idempotency keys, retries and settlement reconciliation; downstream services must never mint their own idempotency keys.",
      derivedFrom: [evArch.id, failover.id, evIncident.id],
      quotes: ["Aurora is the single payment gateway for EU checkout"],
      validAt: AT(9, 14, 10),
      metadata: {
        title: "Aurora is the single EU payment gateway",
        adr: "ADR-014",
        "derivation-depth": 2,
      },
      entities: [
        { name: "Aurora Payments", kind: "vendor" },
        { name: "EU checkout", kind: "domain" },
        { name: "Payment team", kind: "team" },
      ],
      relations: [
        { from: "Payment team", predicate: "operates", to: "Aurora Payments" },
        { from: "Aurora Payments", predicate: "serves", to: "EU checkout" },
      ],
    },
    people.get("human:maya")!.principal,
  );

  const contractSla = await engine.assertBelief(
    {
      scopeId: EXEC_SCOPE,
      kind: "fact",
      claimKey: "contracts.aurora.availability",
      content:
        "Aurora's contracted availability is 99.95% per calendar month at the EU ingress, with service credits from 10% to 25% and a regional failover target of RTO 15 minutes / RPO 5 minutes.",
      derivedFrom: [evContract.id, evVendor.id],
      quotes: ["Aurora will make the payment gateway available 99.95% of the time"],
      validAt: AT(9, 1, 0),
      metadata: {
        title: "Contracted availability and credits",
        note: "corroborated by an untrusted vendor claim, so integrity is untrusted_external by design",
      },
      entities: [
        { name: "Aurora Payments", kind: "vendor" },
        { name: "Service credits", kind: "contract-term" },
      ],
    },
    people.get("human:grace")!.principal,
  );

  const freezeEng = await engine.assertBelief(
    {
      scopeId: TEAM_SCOPE,
      kind: "procedure",
      claimKey: "deploy.freeze.december",
      content:
        "A company-wide production deploy freeze applies from 20 December to 2 January inclusive, covering every product and platform service; hotfixes need a VP waiver.",
      derivedFrom: [evFreezeEng.id],
      quotes: ["No production deploys between 20 December and 2 January inclusive"],
      validAt: AT(12, 20, 0),
      metadata: { title: "Company-wide deploy freeze", author: "human:maya" },
      entities: [{ name: "Deploy freeze", kind: "policy" }],
    },
    people.get("human:maya")!.principal,
  );

  const freezePlatform = await engine.assertBelief(
    {
      scopeId: TEAM_SCOPE,
      kind: "procedure",
      claimKey: "deploy.freeze.december",
      content:
        "There is no company-wide deploy freeze in December; only the payment service is frozen from 24 to 26 December, and every other service deploys under the normal change calendar.",
      derivedFrom: [evFreezePlatform.id],
      quotes: ["There is no company-wide deploy freeze this December"],
      validAt: AT(12, 19, 0),
      metadata: {
        title: "No company-wide freeze",
        author: "human:linus",
        contradicts: "engineering memo dated 2026-11-18",
      },
      entities: [{ name: "Deploy freeze", kind: "policy" }],
    },
    people.get("human:linus")!.principal,
  );

  const legacyToken = await engine.assertBelief(
    {
      scopeId: TEAM_SCOPE,
      kind: "procedure",
      claimKey: "security.api_token.rotation",
      content:
        "Human-issued API tokens must be rotated every 90 days; the legacy identity service revokes tokens at 02:00 UTC on day 91, and no replacement policy has been written.",
      derivedFrom: [evToken.id],
      quotes: ["Every human-issued API token must be rotated every 90 days"],
      validAt: AT(1, 15, 0),
      metadata: {
        title: "Legacy 90-day API token rotation policy",
        retirement: "replacement policy not written",
      },
      entities: [
        { name: "Legacy identity service", kind: "system" },
        { name: "API tokens", kind: "credential" },
      ],
    },
    people.get("human:grace")!.principal,
  );

  const evidenceById = new Map(evidenceList.map((item) => [item.id, item]));
  const describeEvidence = (id: string): SeedEvidence => {
    const item = evidenceById.get(id);
    if (!item) throw new Error(`seed: missing evidence ${id}`);
    return {
      id: item.id,
      scopeId: item.scopeId,
      title: item.title,
      sourceUri: item.sourceUri ?? "",
      integrity: item.integrity,
      recordedBy: item.recordedBy,
    };
  };
  const describeBelief = (belief: BeliefRecord): SeedBelief => ({
    id: belief.id,
    scopeId: belief.scopeId,
    claimKey: belief.claimKey,
    standing: belief.standing,
    content: belief.content,
  });
  const beliefIds = [
    aurora.id,
    contractSla.id,
    failover.id,
    freezeEng.id,
    freezePlatform.id,
    legacyToken.id,
  ];
  // Re-read every belief: contesting a claim rewrites the standings of the
  // whole claim group, so the records returned at assert time can be stale.
  const beliefs = beliefIds
    .map((id) => engine.getBelief(id))
    .filter((belief): belief is BeliefRecord => Boolean(belief));

  const summarize = (scopeId: string): SeedScopeSummary => {
    const scope = scopeId === TEAM_SCOPE ? team : exec;
    const scopeEvidence = evidenceList.filter((item) => item.scopeId === scopeId);
    const scopeBeliefs = beliefs.filter((belief) => belief.scopeId === scopeId);
    return {
      id: scope.id,
      name: scope.name,
      kind: scope.kind,
      policyHint:
        scopeId === TEAM_SCOPE
          ? "Team scope · 3 distinct principals or 2 evidence roots to accept"
          : "Org scope · human approval required · every belief surfaces corroborated at most",
      evidenceIds: scopeEvidence.map((item) => item.id),
      beliefIds: scopeBeliefs.map((belief) => belief.id),
      contestedBeliefIds: scopeBeliefs
        .filter((belief) => belief.standing === "contested")
        .map((belief) => belief.id),
    };
  };

  const teamSummary = summarize(TEAM_SCOPE);
  const execSummary = summarize(EXEC_SCOPE);

  return {
    scopes: [teamSummary, execSummary],
    teamScope: teamSummary,
    execScope: execSummary,
    principals: DEMO_PRINCIPALS.map((entry) => ({ ...entry })),
    evidence: evidenceList.map((item) => describeEvidence(item.id)),
    beliefs: beliefs.map(describeBelief),
    handles: {
      legacyToken: { evidenceId: evToken.id, beliefId: legacyToken.id },
      deployFreeze: { engBeliefId: freezeEng.id, platformBeliefId: freezePlatform.id },
      aurora: { beliefId: aurora.id },
      contractSla: { beliefId: contractSla.id },
      failover: { beliefId: failover.id },
    },
    sessionPrincipalId: sessionPrincipal.principalId,
    blastRadius: {
      teamOnlyEvidenceId: evArch.id,
      execOnlyEvidenceId: evContract.id,
    },
  };
}

/** Convenience for scripts: `bun run src/seed.ts` prints the seeded handles. */
if (import.meta.main) {
  const { engine, seed } = await createSeededEngine();
  try {
    console.log(JSON.stringify({ scopes: seed.scopes, handles: seed.handles }, null, 2));
    console.log(`recorded ${seed.evidence.length} evidence items, ${seed.beliefs.length} beliefs`);
    console.log(
      `standings: ${seed.beliefs.map((belief) => `${belief.claimKey}=${belief.standing}`).join(", ")}`,
    );
  } finally {
    engine.close();
  }
}
