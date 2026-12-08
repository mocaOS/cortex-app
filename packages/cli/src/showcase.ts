/**
 * `cortex showcase` seed: a small but genuinely rich institutional swarm.
 *
 * One org scope tells a coherent, multi-hop story (Aurora → PostgreSQL 16 →
 * Frankfurt → GDPR) with bilingual EN+DE runbooks, a contested deploy-freeze
 * claim, a curator queue that needs an off-agent human, watches, intents,
 * handoffs and governed work orders — all signed into the Ed25519 audit chain.
 * Seeding is idempotent: a second run reports the existing graph as `seeded:false`.
 */

import {
  generateKeypair,
  type BeliefRecord,
  type CortexEngine,
  type PrincipalKeypair,
  type ScopeRecord,
} from "@mocaos/cortex-core";

export const SHOWCASE_ORG_SCOPE_ID = "scope:org";

export interface ShowcasePendingCounts {
  proposed: number;
  corroborated: number;
  contested: number;
  total: number;
}

export interface ShowcaseApprovalSample {
  beliefId: string;
  payloadHash: string;
  content: string;
  standing: string;
}

export interface ShowcaseSeedSummary {
  scopeId: string;
  scopeName: string;
  seeded: boolean;
  evidenceCount: number;
  beliefCount: number;
  entityCount: number;
  relationCount: number;
  derivationCount: number;
  contested: number;
  pending: ShowcasePendingCounts;
  watches: number;
  intents: number;
  handoffs: number;
  workOrders: number;
  languages: string[];
  approvalSample?: ShowcaseApprovalSample;
  audit: {
    ok: boolean;
    auditEntries: number;
    evidenceChecked: number;
    beliefChecked: number;
    tombstoneChecked: number;
    headHash: string;
    failures: string[];
  };
}

export interface ShowcaseSeedInput {
  engine: CortexEngine;
  identity: PrincipalKeypair;
  curator: PrincipalKeypair;
}

const EN = "en";
const DE = "de";

function countRows(engine: CortexEngine, table: string, scopeId: string): number {
  return (
    engine.db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ?`)
      .get<{ n: number }>(scopeId)?.n ?? 0
  );
}

function countPending(beliefs: BeliefRecord[]): ShowcasePendingCounts {
  const pending: ShowcasePendingCounts = {
    proposed: 0,
    corroborated: 0,
    contested: 0,
    total: 0,
  };
  for (const belief of beliefs) {
    if (belief.standing === "retracted" || belief.standing === "superseded") continue;
    if (belief.standing === "proposed") pending.proposed += 1;
    else if (belief.standing === "corroborated") pending.corroborated += 1;
    else if (belief.standing === "contested") pending.contested += 1;
  }
  pending.total = pending.proposed + pending.corroborated + pending.contested;
  return pending;
}

/**
 * Build the summary from whatever is in SQLite right now, so the same code
 * reports both a fresh seed and an idempotent re-run truthfully.
 */
function summarize(
  engine: CortexEngine,
  scope: ScopeRecord,
  seeded: boolean,
): ShowcaseSeedSummary {
  const beliefs = engine.listBeliefs(scope.id, true).filter(
    (belief) => belief.standing !== "retracted" && belief.standing !== "superseded",
  );
  const pending = countPending(beliefs);
  const audit = engine.verifyAuditChain();
  const contested = beliefs.filter((belief) => belief.standing === "contested");
  const approval = contested[0] ?? beliefs.find((belief) => belief.standing === "proposed");

  return {
    scopeId: scope.id,
    scopeName: scope.name,
    seeded,
    evidenceCount: countRows(engine, "evidence", scope.id),
    beliefCount: beliefs.length,
    entityCount: countRows(engine, "entities", scope.id),
    relationCount: countRows(engine, "relations", scope.id),
    derivationCount: countRows(engine, "derivations", scope.id),
    contested: contested.length,
    pending,
    watches: engine.listWatches(scope.id).length,
    intents: engine.listIntents(scope.id).length,
    handoffs: engine.listHandoffs(scope.id).length,
    workOrders: engine.listWorkOrders(scope.id).length,
    languages: [EN, DE],
    ...(approval
      ? {
          approvalSample: {
            beliefId: approval.id,
            payloadHash: approval.payloadHash,
            content: approval.content,
            standing: approval.standing,
          },
        }
      : {}),
    audit: {
      ok: audit.ok,
      auditEntries: audit.auditEntries,
      evidenceChecked: audit.evidenceChecked,
      beliefChecked: audit.beliefChecked,
      tombstoneChecked: audit.tombstoneChecked,
      headHash: audit.headHash,
      failures: audit.failures,
    },
  };
}

interface SeedContext {
  engine: CortexEngine;
  identity: PrincipalKeypair;
  researcher: PrincipalKeypair;
  scopeId: string;
  evidence: Map<string, string>;
}

async function seedEvidence(
  context: SeedContext,
  key: string,
  content: string,
  options: {
    sourceUri: string;
    sourceClass: string;
    language?: string;
    assertedBy?: string;
    title?: string;
  },
): Promise<string> {
  const record = await context.engine.recordEvidence(
    {
      scopeId: context.scopeId,
      content,
      sourceUri: options.sourceUri,
      sourceClass: options.sourceClass,
      assertedBy: options.assertedBy ?? context.identity.principalId,
      integrity: "verified_internal",
      metadata: {
        ...(options.language ? { language: options.language } : {}),
        ...(options.title ? { title: options.title } : {}),
        showcase: "aurora-institutional-swarm",
      },
    },
    context.identity,
  );
  context.evidence.set(key, record.id);
  return record.id;
}

function evidenceId(context: SeedContext, key: string): string {
  const id = context.evidence.get(key);
  if (!id) throw new Error(`showcase seed is missing evidence "${key}"`);
  return id;
}

/**
 * Idempotently seed the showcase org scope. Returns the live summary.
 */
export async function seedShowcase(input: ShowcaseSeedInput): Promise<ShowcaseSeedSummary> {
  const { engine, identity, curator } = input;

  engine.registerPrincipal(identity);
  engine.registerPrincipal(curator);

  const existingScope = engine.getScope(SHOWCASE_ORG_SCOPE_ID);
  if (existingScope && engine.listBeliefs(existingScope.id, true).length > 0) {
    return summarize(engine, existingScope, false);
  }

  const scope =
    existingScope ??
    engine.createScope(
      {
        id: SHOWCASE_ORG_SCOPE_ID,
        name: "Aurora Institutional Swarm",
        kind: "org",
      },
      identity,
    );

  // A second, non-human principal so the graph has real corroboration and
  // multi-principal provenance rather than one voice talking to itself.
  const researcher = generateKeypair(
    "agent:aurora-researcher",
    "agent",
    "showcase-node",
    identity.principalId,
  );
  engine.registerPrincipal(researcher);

  const context: SeedContext = {
    engine,
    identity,
    researcher,
    scopeId: scope.id,
    evidence: new Map<string, string>(),
  };

  // ---- bilingual runbooks (EN + DE) -------------------------------------
  await seedEvidence(
    context,
    "runbook.en",
    "Runbook (EN): Aurora primary failover. Detect the failure, promote the " +
      "Frankfurt replica (eu-central-1), repoint the writer endpoint, then verify " +
      "replica lag is under 250 ms. Target RTO: 4 minutes. Owner: platform SRE.",
    {
      sourceUri: "docs://runbooks/aurora-failover.en.md",
      sourceClass: "runbook",
      language: EN,
      title: "Aurora failover runbook (EN)",
    },
  );
  await seedEvidence(
    context,
    "runbook.de",
    "Runbook (DE): Aurora-Primär-Failover. Ausfall erkennen, Frankfurter Replikat " +
      "(eu-central-1) befördern, Writer-Endpunkt umstellen und die Replikationsverzögerung " +
      "unter 250 ms prüfen. Ziel-RTO: 4 Minuten. Verantwortlich: Platform-SRE.",
    {
      sourceUri: "docs://runbooks/aurora-failover.de.md",
      sourceClass: "runbook",
      language: DE,
      title: "Aurora-Failover-Runbook (DE)",
    },
  );

  // ---- infrastructure facts --------------------------------------------
  await seedEvidence(
    context,
    "infra.aurora",
    "The production Aurora cluster aurora-prod-primary runs the managed " +
      "PostgreSQL 16.3 engine and is the system of record for billing.",
    {
      sourceUri: "docs://infra/aurora-prod.md",
      sourceClass: "doc",
      language: EN,
      title: "Aurora production inventory",
    },
  );
  await seedEvidence(
    context,
    "infra.postgres",
    "All Aurora production clusters are pinned to PostgreSQL 16.3; in-place " +
      "major upgrades require a blue/green cutover.",
    {
      sourceUri: "docs://infra/postgres-version.md",
      sourceClass: "doc",
      language: EN,
      title: "Managed PostgreSQL version policy",
      assertedBy: researcher.principalId,
    },
  );
  await seedEvidence(
    context,
    "infra.frankfurt",
    "The Frankfurt region (eu-central-1) hosts every GDPR-relevant production " +
      "dataset, including the Aurora billing cluster.",
    {
      sourceUri: "docs://infra/frankfurt-region.md",
      sourceClass: "doc",
      language: EN,
      title: "Frankfurt region residency",
      assertedBy: researcher.principalId,
    },
  );
  await seedEvidence(
    context,
    "compliance.gdpr",
    "GDPR Article 32 requires encryption at rest and in transit plus an " +
      "auditable access trail for personal data.",
    {
      sourceUri: "docs://compliance/gdpr-art-32.md",
      sourceClass: "policy",
      language: EN,
      title: "GDPR Article 32 controls",
    },
  );

  // ---- contested change-freeze claims -----------------------------------
  await seedEvidence(
    context,
    "ops.freeze.en",
    "Change freeze: no production deploys between 2026-12-20 and 2027-01-05 " +
      "while the finance close runs.",
    {
      sourceUri: "docs://ops/change-freeze.en.md",
      sourceClass: "policy",
      language: EN,
      title: "Change freeze window (EN)",
    },
  );
  await seedEvidence(
    context,
    "ops.freeze.de",
    "Change-Freeze: keine Produktions-Deployments vom 20.12.2026 bis 05.01.2027 " +
      "während des Finanzabschlusses.",
    {
      sourceUri: "docs://ops/change-freeze.de.md",
      sourceClass: "policy",
      language: DE,
      title: "Change-Freeze-Fenster (DE)",
    },
  );
  await seedEvidence(
    context,
    "ops.freeze.exception",
    "Exception policy: Sev-1 hotfixes may deploy during the change freeze with " +
      "an incident commander's approval.",
    {
      sourceUri: "docs://ops/change-freeze-exceptions.md",
      sourceClass: "policy",
      language: EN,
      title: "Change freeze exceptions",
    },
  );

  // ---- derived beliefs: the multi-hop graph ----------------------------
  const engineBelief = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "infra.aurora.engine",
      content: "Aurora production runs PostgreSQL 16.3.",
      derivedFrom: [evidenceId(context, "infra.aurora"), evidenceId(context, "infra.postgres")],
      quotes: ["PostgreSQL 16.3"],
      entities: ["Aurora", "PostgreSQL 16"],
      relations: [{ from: "Aurora", predicate: "runs_engine", to: "PostgreSQL 16" }],
    },
    identity,
  );

  const regionBelief = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "infra.aurora.region",
      content: "Aurora production data is hosted in Frankfurt (eu-central-1).",
      derivedFrom: [evidenceId(context, "infra.frankfurt"), evidenceId(context, "infra.aurora")],
      entities: ["Aurora", "Frankfurt"],
      relations: [{ from: "PostgreSQL 16", predicate: "hosted_in", to: "Frankfurt" }],
    },
    identity,
  );

  const gdprBelief = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "compliance.gdpr.residency",
      content:
        "Frankfurt-hosted Aurora data is subject to GDPR Article 32 encryption and audit controls.",
      derivedFrom: [evidenceId(context, "compliance.gdpr"), evidenceId(context, "infra.frankfurt")],
      quotes: ["encryption at rest and in transit"],
      entities: ["Frankfurt", "GDPR"],
      relations: [{ from: "Frankfurt", predicate: "subject_to", to: "GDPR" }],
    },
    identity,
  );

  await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "infra.aurora.owner",
      content: "Aurora production is owned and operated by the Platform SRE team.",
      derivedFrom: [evidenceId(context, "infra.aurora")],
      entities: ["Aurora", "Platform SRE"],
      relations: [{ from: "Aurora", predicate: "owned_by", to: "Platform SRE" }],
    },
    identity,
  );

  await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "infra.aurora.billing",
      content: "Aurora is the system of record that serves the Billing Service.",
      derivedFrom: [evidenceId(context, "infra.aurora")],
      entities: ["Aurora", "Billing Service"],
      relations: [{ from: "Aurora", predicate: "serves", to: "Billing Service" }],
    },
    identity,
  );

  await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "procedure",
      claimKey: "runbook.aurora.failover.en",
      content:
        "Aurora failover runbook (EN): promote the Frankfurt replica, repoint the writer, " +
        "verify lag under 250 ms, target RTO 4 minutes.",
      derivedFrom: [evidenceId(context, "runbook.en")],
      quotes: ["promote the Frankfurt replica"],
      entities: ["Aurora"],
      metadata: { language: EN },
    },
    identity,
  );

  await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "procedure",
      claimKey: "runbook.aurora.failover.de",
      content:
        "Aurora-Failover-Runbook (DE): Frankfurter Replikat befördern, Writer umstellen, " +
        "Verzögerung unter 250 ms prüfen, Ziel-RTO 4 Minuten.",
      derivedFrom: [evidenceId(context, "runbook.de")],
      quotes: ["Frankfurter Replikat"],
      entities: ["Aurora"],
      metadata: { language: DE },
    },
    identity,
  );

  // Two conflicting statements under one claim key become `contested` (and
  // both sides stay visible) — the curator, not the writer, resolves them.
  const freezeA = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "deploy.freeze.window",
      content: "No production deploys between 2026-12-20 and 2027-01-05.",
      derivedFrom: [evidenceId(context, "ops.freeze.en")],
      entities: ["Change Freeze", "Billing Service"],
      relations: [{ from: "Change Freeze", predicate: "restricts", to: "Billing Service" }],
      metadata: { language: EN },
    },
    identity,
  );
  const freezeB = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "deploy.freeze.window",
      content: "Production deploys are allowed throughout December 2026.",
      derivedFrom: [evidenceId(context, "ops.freeze.de")],
      metadata: { language: DE },
    },
    identity,
  );
  await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "deploy.freeze.exception",
      content: "Sev-1 hotfixes are exempt from the deploy freeze with incident-commander approval.",
      derivedFrom: [evidenceId(context, "ops.freeze.exception"), evidenceId(context, "ops.freeze.en")],
      entities: ["Incident Commander", "Change Freeze"],
      relations: [{ from: "Incident Commander", predicate: "may_waive", to: "Change Freeze" }],
      metadata: { language: EN },
    },
    identity,
  );

  const summary = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "summary",
      claimKey: "aurora.stack.summary",
      content:
        "Aurora runs PostgreSQL 16 in Frankfurt under GDPR Article 32; the failover " +
        "runbook exists in English and German and the deploy-freeze window is contested.",
      derivedFrom: [engineBelief.id, regionBelief.id, gdprBelief.id, freezeA.id, freezeB.id],
      entities: ["Aurora", "Change Freeze"],
      metadata: { language: "en+de" },
    },
    identity,
  );

  // ---- coordination surface --------------------------------------------
  engine.createWatch({ scopeId: scope.id, query: "deploy freeze" }, identity);
  engine.createWatch({ scopeId: scope.id, query: "Aurora failover runbook" }, identity);
  engine.createIntent(
    {
      scopeId: scope.id,
      subject: "aurora-failover-drill",
      content:
        "Schedule the next Aurora failover drill in Frankfurt and confirm the EN+DE runbooks.",
      ttlMs: 7 * 24 * 60 * 60 * 1000,
    },
    identity,
  );
  engine.createHandoff(
    {
      scopeId: scope.id,
      toPrincipal: curator.principalId,
      beliefIds: [summary.id, freezeA.id, freezeB.id],
      note: "Curator: resolve the contested deploy-freeze window before 2026-12-20.",
    },
    identity,
  );
  engine.createWorkOrder(
    {
      scopeId: scope.id,
      kind: "curator_review",
      operation: {
        reason: "contested deploy-freeze window",
        beliefIds: [freezeA.id, freezeB.id],
      },
    },
    identity,
  );
  engine.createWorkOrder(
    {
      scopeId: scope.id,
      kind: "translate_runbook",
      operation: { sourceLanguage: EN, targetLanguage: DE, claimKey: "runbook.aurora.failover" },
    },
    identity,
  );

  return summarize(engine, scope, true);
}
