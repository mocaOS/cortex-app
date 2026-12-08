/**
 * Team ADR tracker — the whole domain app.
 *
 * No database, no auth layer, no search engine. Evidence, signed beliefs,
 * corroboration, bi-temporal supersession, cascading retraction, recall and the
 * audit chain all come from `@mocaos/cortex-client`.
 */

import {
  createLocalCortex,
  generateKeypair,
  type BeliefRecord,
  type EvidenceRecord,
  type ForgetResult,
  type LocalCortexClient,
  type PrincipalKeypair,
  type RecallItem,
  type Standing,
} from "@mocaos/cortex-client";

export const TEAM_SCOPE = "scope_engineering_architecture";
const KIND = "procedure";

export interface ADRHandle {
  adrId: string;
  adrNumber: number;
  title: string;
  content: string;
  status: Standing;
  beliefId: string;
  evidenceIds: string[];
  validAt: number;
  invalidAt?: number;
  supersedes?: number;
}

export interface TeamMemoryAnswer {
  status: "ok" | "nothing_known";
  question: string;
  asOf?: number;
  items: RecallItem[];
  note: string;
}

const key = (n: number): string => `adr.${String(n).padStart(4, "0")}`;
const content = (n: number, title: string, rationale: string): string =>
  `ADR-${String(n).padStart(4, "0")} — ${title}. Decision: ${rationale}`;
const isDecision = (item: RecallItem): boolean =>
  item.type === "belief" && item.kind === KIND && (item.claimKey ?? "").startsWith("adr.");

/** Cortex client plus the humans and Sybil agents of a small engineering team. */
export class ADRTracker {
  readonly cortex: LocalCortexClient;
  private readonly principals = new Map<string, PrincipalKeypair>();
  private readonly decisions = new Map<string, ADRHandle>();
  private readonly evidenceOwner = new Map<string, string>();

  constructor(cortex: LocalCortexClient, members: PrincipalKeypair[]) {
    this.cortex = cortex;
    for (const member of members) {
      cortex.registerPrincipal(member);
      this.principals.set(member.principalId, member);
    }
  }

  resolve(name: string): PrincipalKeypair {
    for (const principal of this.principals.values()) {
      if (principal.principalId === name || principal.principalId.split(":").at(-1) === name) {
        return principal;
      }
    }
    throw new Error(`unknown team member: ${name}`);
  }

  async proposeADR(input: {
    adrNumber: number;
    title: string;
    rationale: string;
    author: string;
    sourceUri: string;
    validAt?: number;
    invalidAt?: number;
  }): Promise<ADRHandle> {
    const author = this.resolve(input.author);
    const text = content(input.adrNumber, input.title, input.rationale);
    const evidence = await this.cortex.record(
      {
        scopeId: TEAM_SCOPE,
        content: `${text} Source: ${input.sourceUri}`,
        sourceUri: input.sourceUri,
        sourceClass: "verified_internal",
        assertedBy: author.principalId,
        ...(input.validAt !== undefined ? { validAt: input.validAt } : {}),
      },
      author,
    );
    const belief = await this.cortex.assert(
      {
        scopeId: TEAM_SCOPE,
        kind: KIND,
        claimKey: key(input.adrNumber),
        content: text,
        derivedFrom: [evidence.id],
        quotes: [input.rationale],
        ...(input.validAt !== undefined ? { validAt: input.validAt } : {}),
        ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
        metadata: { adrNumber: input.adrNumber, title: input.title, author: input.author },
      },
      author,
    );
    return this.track(belief, input.title, evidence);
  }

  /** A second independent principal is the only path from proposed to accepted. */
  async corroborateADR(input: {
    adrId: string;
    reviewer: string;
    note: string;
    sourceUri?: string;
  }): Promise<{ evidence: EvidenceRecord; belief: BeliefRecord; promoted: boolean }> {
    const tracked = this.decisions.get(input.adrId);
    if (!tracked) throw new Error(`unknown ADR: ${input.adrId}`);
    const reviewer = this.resolve(input.reviewer);
    const evidence = await this.cortex.record(
      {
        scopeId: TEAM_SCOPE,
        content: `Review of ${input.adrId}: ${input.note}`,
        sourceUri:
          input.sourceUri ??
          `https://github.com/acme/architecture/pull/42#review-${reviewer.principalId}`,
        sourceClass: "verified_internal",
        assertedBy: reviewer.principalId,
      },
      reviewer,
    );
    const belief = await this.cortex.assert(
      {
        scopeId: TEAM_SCOPE,
        operation: "corroborate",
        kind: KIND,
        claimKey: tracked.adrId,
        content: tracked.content,
        derivedFrom: [evidence.id],
        metadata: { corroboratedBy: input.reviewer, note: input.note },
      },
      reviewer,
    );
    this.evidenceOwner.set(evidence.id, tracked.adrId);
    const promoted = belief.standing === "accepted" || belief.standing === "corroborated";
    if (promoted) this.decisions.set(tracked.adrId, { ...tracked, status: belief.standing });
    return { evidence, belief, promoted };
  }

  /** Same claim key, new valid-time; the old version remains queryable as history. */
  async supersedeADR(input: {
    oldAdrKey: string;
    newAdrNumber: number;
    title: string;
    rationale: string;
    author: string;
    sourceUri?: string;
    validAt?: number;
  }): Promise<ADRHandle> {
    const old = this.decisions.get(input.oldAdrKey);
    if (!old) throw new Error(`unknown ADR: ${input.oldAdrKey}`);
    const author = this.resolve(input.author);
    const sourceUri =
      input.sourceUri ?? `https://github.com/acme/architecture/pull/57#${input.newAdrNumber}`;
    const validAt = input.validAt ?? old.invalidAt ?? Math.max(Date.now(), old.validAt + 1);
    const text = content(input.newAdrNumber, input.title, input.rationale);
    const evidence = await this.cortex.record(
      {
        scopeId: TEAM_SCOPE,
        content: `${text} Supersedes ADR-${String(old.adrNumber).padStart(4, "0")}. Source: ${sourceUri}`,
        sourceUri,
        sourceClass: "verified_internal",
        assertedBy: author.principalId,
        validAt,
      },
      author,
    );
    const belief = await this.cortex.assert(
      {
        scopeId: TEAM_SCOPE,
        operation: "supersede",
        kind: KIND,
        claimKey: old.adrId,
        content: text,
        derivedFrom: [evidence.id],
        quotes: [input.rationale],
        validAt,
        metadata: { adrNumber: input.newAdrNumber, title: input.title, author: input.author },
      },
      author,
    );
    const next = { ...this.track(belief, input.title, evidence), supersedes: old.adrNumber };
    this.decisions.set(old.adrId, next);
    return next;
  }

  async summarizeADR(adrId: string, authorName: string): Promise<BeliefRecord> {
    const tracked = this.decisions.get(adrId);
    if (!tracked) throw new Error(`unknown ADR: ${adrId}`);
    return this.cortex.assert(
      {
        scopeId: TEAM_SCOPE,
        kind: "summary",
        claimKey: `${adrId}.summary`,
        content: `Executive summary: ${tracked.title} — ${tracked.content}`,
        derivedFrom: [tracked.beliefId],
      },
      this.resolve(authorName),
    );
  }

  /** Retracting the source evidence cascades through the ADR and its summaries. */
  async retractADR(input: {
    evidenceId: string;
    reason: string;
    actor: string;
  }): Promise<{ adrId?: string; result: ForgetResult }> {
    const adrId = this.evidenceOwner.get(input.evidenceId);
    const result = await this.cortex.forget(
      { scopeId: TEAM_SCOPE, evidenceId: input.evidenceId, reason: input.reason },
      this.resolve(input.actor),
    );
    if (adrId) this.decisions.delete(adrId);
    return { adrId, result };
  }

  async askTeamMemory(question: string, asOf?: number): Promise<TeamMemoryAnswer> {
    const recall = await this.cortex.recall({
      scopeId: TEAM_SCOPE,
      query: question,
      k: 6,
      minRelevance: 0.02,
      ...(asOf !== undefined ? { asOfValid: asOf, includeHistory: true } : {}),
    });
    const beliefs = recall.items.filter((item) => item.type === "belief").length;
    // PPR can amplify one weak dense hit; require a lexical match or a strong vector hit.
    const confident =
      recall.status === "ok" &&
      (recall.stats.fts.candidates > 0 || recall.stats.vector.bestScore >= 0.2);
    return {
      status: confident ? "ok" : "nothing_known",
      question,
      ...(asOf !== undefined ? { asOf } : {}),
      items: confident ? this.clean(recall.items, asOf !== undefined) : [],
      note: confident
        ? `${beliefs} cited belief(s); evidence rows and contested claims stay attached.`
        : `nothing_known: no active evidence or belief matched "${question}". Record a source first.`,
    };
  }

  /** Human-readable decision log, assembled from live recall plus the audit chain. */
  async renderMarkdownBrief(): Promise<string> {
    const [active, history, audit, graph] = await Promise.all([
      this.cortex.recall({ scopeId: TEAM_SCOPE, query: "adr architecture decision", k: 100 }),
      this.cortex.recall({
        scopeId: TEAM_SCOPE,
        query: "adr architecture decision",
        k: 100,
        includeHistory: true,
      }),
      this.cortex.verifyAudit(),
      this.cortex.graph(TEAM_SCOPE),
    ]);
    const current = this.clean(active.items.filter(isDecision), false);
    const retired = history.items.filter(
      (item) =>
        isDecision(item) &&
        (item.standing === "superseded" || item.standing === "retracted") &&
        !current.some((entry) => entry.id === item.id),
    );
    const badge = audit.ok
      ? `**VALID** — ${audit.auditEntries} Ed25519 audit entries verified offline`
      : `**INVALID** — ${audit.failures.join("; ")}`;
    const line = (item: RecallItem): string => {
      const cites = (item.citations ?? [])
        .map((c) => `[${c.sourceUri ?? c.evidenceId}](${c.sourceUri ?? "#"})`)
        .join(", ");
      const contested = (item.contestedAlternatives ?? [])
        .map((a) => `"${a.content}" (${a.authorPrincipalId})`)
        .join("; ");
      return [
        `### ${item.content.split(".")[0]}`,
        `- **Status:** \`${item.standing ?? "proposed"}\`  **Claim:** \`${item.claimKey}\``,
        `- **Decision:** ${item.content}`,
        `- **Evidence:** ${cites || "_none cited_"}  **Integrity:** \`${item.integrity}\``,
        ...(contested ? [`- **Contested with:** ${contested}`] : []),
        "",
      ].join("\n");
    };
    return [
      "# Architecture Decision Log — Acme Engineering",
      "",
      `_Generated from the live Cortex graph (scope \`${TEAM_SCOPE}\`). Audit: ${badge}._`,
      "",
      "## Active decisions",
      "",
      ...(current.length > 0 ? current.map(line) : ["_nothing_known — no active ADR matches._", ""]),
      "## Superseded / retracted",
      "",
      ...(retired.length > 0
        ? retired.map((item) => `- \`${item.standing}\` **${item.claimKey}** — ${item.content}`)
        : ["_none_"]),
      "",
      "## Graph snapshot",
      "",
      `- ${graph.stats.evidence} evidence rows, ${graph.stats.beliefs} beliefs, ${graph.stats.derivations} derivations`,
      `- ${graph.contested.length} contested belief(s) currently active`,
      `- audit head \`${audit.headHash.slice(0, 16)}…\``,
      "",
    ].join("\n");
  }

  /** Collapse same-content corroborations and hide evidence of superseded ADRs. */
  private clean(items: RecallItem[], historical: boolean): RecallItem[] {
    const rank: Record<Standing, number> = {
      accepted: 5,
      corroborated: 4,
      contested: 3,
      proposed: 2,
      superseded: 1,
      retracted: 0,
    };
    const beliefs = new Map<string, RecallItem>();
    const evidence: RecallItem[] = [];
    for (const item of items) {
      if (item.type === "evidence") {
        const match = historical ? null : /ADR-(\d{4})/.exec(item.content);
        const known = match ? this.decisions.get(key(Number(match[1]))) : undefined;
        if (!known || !match || Number(match[1]) === known.adrNumber) evidence.push(item);
        continue;
      }
      const id = `${item.claimKey ?? item.id}|${item.content}`;
      const previous = beliefs.get(id);
      const citations = new Map(
        [...(previous?.citations ?? []), ...(item.citations ?? [])].map((c) => [c.evidenceId, c]),
      );
      const contested = new Map(
        [...(previous?.contestedAlternatives ?? []), ...(item.contestedAlternatives ?? [])].map(
          (c) => [c.beliefId, c],
        ),
      );
      const stronger =
        item.standing && rank[item.standing] > rank[previous?.standing ?? "proposed"]
          ? item.standing
          : previous?.standing;
      beliefs.set(id, {
        ...(previous ?? item),
        ...(stronger ? { standing: stronger } : {}),
        citations: [...citations.values()],
        ...(contested.size > 0 ? { contestedAlternatives: [...contested.values()] } : {}),
      });
    }
    return [...evidence, ...beliefs.values()];
  }

  private track(belief: BeliefRecord, title: string, evidence: EvidenceRecord): ADRHandle {
    const handle: ADRHandle = {
      adrId: belief.claimKey,
      adrNumber: Number(belief.metadata?.adrNumber ?? 0),
      title,
      content: belief.content,
      status: belief.standing,
      beliefId: belief.id,
      evidenceIds: [evidence.id],
      validAt: belief.validAt ?? belief.recordedAt,
      ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
    };
    this.decisions.set(handle.adrId, handle);
    this.evidenceOwner.set(evidence.id, handle.adrId);
    return handle;
  }
}

export interface DemoTracker {
  cortex: LocalCortexClient;
  tracker: ADRTracker;
  humans: PrincipalKeypair[];
  sybils: PrincipalKeypair[];
  close: () => void;
}

/** One lead human, one reviewer, and two agents that share the lead's owner id. */
export function createDemoTracker(
  options: { dbPath?: string; now?: () => number } = {},
): DemoTracker {
  const cortex = createLocalCortex({
    dbPath: options.dbPath ?? ":memory:",
    identityPath: false,
    principalId: "human:ada",
    principalKind: "human",
    scopeId: TEAM_SCOPE,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const humans = [
    cortex.identity,
    generateKeypair("human:grace", "human"),
    generateKeypair("human:linus", "human"),
  ];
  const sybils = [
    generateKeypair("agent:ada-reviewer", "agent", undefined, "human:ada"),
    generateKeypair("agent:ada-scribe", "agent", undefined, "human:ada"),
  ];
  cortex.createScope(
    {
      id: TEAM_SCOPE,
      name: "Engineering Architecture",
      kind: "team",
      minDistinctPrincipals: 2,
      minDistinctEvidenceRoots: 2,
    },
    cortex.identity,
  );
  const tracker = new ADRTracker(cortex, [...humans, ...sybils]);
  return { cortex, tracker, humans, sybils, close: () => cortex.close() };
}
