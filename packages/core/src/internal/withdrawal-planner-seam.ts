/**
 * Strictly internal pure withdrawal planner seam.
 *
 * Computes counterfactual evidence/belief survival and the shared ancillary
 * scrub plan from narrow read views. No gateway, engine, DB, cache, listener,
 * clock or randomness dependencies; WriteGateway retains exclusive
 * transaction/audit/rollback execution ownership.
 */

export interface PlannerEvidenceView {
  id: string;
  seq: number;
  scopeId: string;
  alive: boolean;
  metadataJson: string | null;
}

export interface PlannerBeliefView {
  id: string;
  seq: number;
  scopeId: string;
  kind: string;
  standing: string;
  expiredAt: number | null;
}

export interface PlannerDerivationEdge {
  childId: string;
  parentType: string;
  parentId: string;
}

export interface WithdrawalReadView {
  evidence(id: string): PlannerEvidenceView | undefined;
  belief(id: string): PlannerBeliefView | undefined;
  derivations(): readonly PlannerDerivationEdge[];
  scopeBeliefsBySeq(): readonly PlannerBeliefView[];
}

export interface AncillaryScrubTables {
  hasSessionCaptureTurnsTable: boolean;
  hasLearningEventsTable: boolean;
}

export type AncillaryWriteStep =
  | {
      kind: "scrub-capture-turn";
      scopeId: string;
      evidenceId: string;
      droppedAt: number;
      dropReason: "forgotten";
    }
  | { kind: "clear-learning-speaker"; scopeId: string; evidenceId: string }
  | { kind: "scrub-evidence-learning-metadata"; evidenceId: string; metadataJson: string };

export interface EvidenceCascadePlan {
  derivedEvidenceIds: string[];
}

export interface BeliefSurvivalCascadePlan {
  candidateBeliefIds: string[];
  retractedBeliefIds: string[];
  survivingIndependentIds: string[];
}

export interface AncillaryScrubPlanEntry {
  evidenceId: string;
  steps: AncillaryWriteStep[];
}

export interface WithdrawalPlan {
  scopeId: string;
  mode: "descendant" | "scope";
  derivedEvidenceIds: string[];
  evidenceWithdrawalOrder: string[];
  beliefCascade: BeliefSurvivalCascadePlan;
  ancillaryScrubByEvidence: AncillaryScrubPlanEntry[];
  ancillaryScrubSteps: AncillaryWriteStep[];
}

export function planEvidenceDerivationCascade(
  read: WithdrawalReadView,
  scopeId: string,
  seeds: readonly string[],
): EvidenceCascadePlan {
  if (seeds.length === 0) return { derivedEvidenceIds: [] };
  const edges = read
    .derivations()
    .filter((edge) => edge.parentType === "evidence");
  if (edges.length === 0) return { derivedEvidenceIds: [] };
  const edgesByParent = new Map<string, PlannerDerivationEdge[]>();
  const edgesByChild = new Map<string, PlannerDerivationEdge[]>();
  for (const edge of edges) {
    const byParent = edgesByParent.get(edge.parentId);
    if (byParent) byParent.push(edge);
    else edgesByParent.set(edge.parentId, [edge]);
    const byChild = edgesByChild.get(edge.childId);
    if (byChild) byChild.push(edge);
    else edgesByChild.set(edge.childId, [edge]);
  }
  const candidates: string[] = [];
  const reached = new Set<string>(seeds);
  const frontier = [...seeds];
  while (frontier.length > 0) {
    const parentId = frontier.shift() as string;
    for (const edge of edgesByParent.get(parentId) ?? []) {
      if (reached.has(edge.childId)) continue;
      const childRow = read.evidence(edge.childId);
      if (!childRow || childRow.scopeId !== scopeId) continue;
      reached.add(edge.childId);
      candidates.push(edge.childId);
      frontier.push(edge.childId);
    }
  }
  if (candidates.length === 0) return { derivedEvidenceIds: [] };
  const withdrawn = new Set<string>(seeds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const childId of candidates) {
      if (withdrawn.has(childId)) continue;
      const parents = edgesByChild.get(childId) ?? [];
      if (parents.length === 0) continue;
      const liveParent = parents.some((edge) => {
        if (withdrawn.has(edge.parentId)) return false;
        return Boolean(read.evidence(edge.parentId)?.alive);
      });
      if (liveParent) continue;
      withdrawn.add(childId);
      changed = true;
    }
  }
  const derived: Array<{ id: string; seq: number }> = [];
  for (const childId of candidates) {
    if (!withdrawn.has(childId)) continue;
    const row = read.evidence(childId);
    if (row && row.scopeId === scopeId && row.alive) {
      derived.push({ id: childId, seq: row.seq });
    }
  }
  derived.sort((a, b) => a.seq - b.seq);
  return { derivedEvidenceIds: derived.map((row) => row.id) };
}

export function planBeliefSurvivalCascade(
  read: WithdrawalReadView,
  request: {
    mode: "descendant" | "scope";
    scopeId: string;
    evidenceSeeds: readonly string[];
    beliefSeeds: readonly string[];
  },
): BeliefSurvivalCascadePlan {
  const edges = read.derivations();
  const childrenByParent = new Map<string, string[]>();
  const edgesByChild = new Map<string, PlannerDerivationEdge[]>();
  for (const edge of edges) {
    const children = childrenByParent.get(edge.parentId);
    if (children) children.push(edge.childId);
    else childrenByParent.set(edge.parentId, [edge.childId]);
    const byChild = edgesByChild.get(edge.childId);
    if (byChild) byChild.push(edge);
    else edgesByChild.set(edge.childId, [edge]);
  }
  const retractedEvidenceSeeds = new Set<string>(request.evidenceSeeds);
  const retractedBeliefSeeds = new Set<string>(request.beliefSeeds);

  let candidates: string[];
  if (request.mode === "descendant") {
    candidates = [];
    const seen = new Set<string>();
    const queue: string[] = [...request.evidenceSeeds, ...request.beliefSeeds];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      for (const childId of childrenByParent.get(current) ?? []) {
        if (seen.has(childId)) continue;
        seen.add(childId);
        candidates.push(childId);
        queue.push(childId);
      }
    }
  } else {
    candidates = [];
    for (const row of read.scopeBeliefsBySeq()) {
      if (row.scopeId !== request.scopeId) continue;
      if (row.standing === "retracted" || row.standing === "superseded") continue;
      if (row.expiredAt !== null) continue;
      if (retractedBeliefSeeds.has(row.id)) continue;
      candidates.push(row.id);
    }
  }

  const retract = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const beliefId of candidates) {
      if (retract.has(beliefId)) continue;
      const row = read.belief(beliefId);
      if (request.mode === "descendant" && !row) continue;
      const parents = edgesByChild.get(beliefId) ?? [];
      const activeParents = parents.filter((edge) => {
        if (edge.parentType === "evidence") {
          if (retractedEvidenceSeeds.has(edge.parentId)) return false;
          return Boolean(read.evidence(edge.parentId)?.alive);
        }
        if (retractedBeliefSeeds.has(edge.parentId)) return false;
        if (retract.has(edge.parentId)) return false;
        const parent = read.belief(edge.parentId);
        return Boolean(
          parent &&
            parent.standing !== "retracted" &&
            parent.standing !== "superseded" &&
            parent.expiredAt === null,
        );
      });
      const anyInvalidParent = activeParents.length !== parents.length;
      const mustWithdrawSummary =
        row !== undefined &&
        (row.kind === "summary" || row.kind === "community") &&
        anyInvalidParent;
      if (request.mode === "descendant") {
        if (parents.length === 0 || activeParents.length === 0 || mustWithdrawSummary) {
          retract.add(beliefId);
          changed = true;
        }
      } else {
        if (parents.length === 0) continue;
        if (activeParents.length === 0 || mustWithdrawSummary) {
          retract.add(beliefId);
          changed = true;
        }
      }
    }
  }

  if (request.mode === "descendant") {
    const retractedBeliefIds: string[] = [];
    const survivingIndependentIds: string[] = [];
    for (const beliefId of candidates) {
      if (!retract.has(beliefId)) {
        survivingIndependentIds.push(beliefId);
        continue;
      }
      if (read.belief(beliefId) === undefined) continue;
      retractedBeliefIds.push(beliefId);
    }
    return {
      candidateBeliefIds: candidates,
      retractedBeliefIds,
      survivingIndependentIds,
    };
  }
  return {
    candidateBeliefIds: candidates,
    retractedBeliefIds: [...retract],
    survivingIndependentIds: [],
  };
}

export function planWithdrawnEvidenceAncillaryScrub(input: {
  scopeId: string;
  evidenceId: string;
  now: number;
  metadataJson: string | null;
  tables: AncillaryScrubTables;
}): AncillaryScrubPlanEntry {
  const steps: AncillaryWriteStep[] = [];
  if (input.tables.hasSessionCaptureTurnsTable) {
    steps.push({
      kind: "scrub-capture-turn",
      scopeId: input.scopeId,
      evidenceId: input.evidenceId,
      droppedAt: input.now,
      dropReason: "forgotten",
    });
  }
  if (input.tables.hasLearningEventsTable) {
    steps.push({
      kind: "clear-learning-speaker",
      scopeId: input.scopeId,
      evidenceId: input.evidenceId,
    });
  }
  if (input.metadataJson) {
    try {
      const parsedMetadata = JSON.parse(input.metadataJson) as unknown;
      if (
        parsedMetadata !== null &&
        typeof parsedMetadata === "object" &&
        !Array.isArray(parsedMetadata)
      ) {
        const meta = parsedMetadata as Record<string, unknown>;
        const learning = meta["learning"];
        if (learning !== null && typeof learning === "object" && !Array.isArray(learning)) {
          const learningRecord = learning as Record<string, unknown>;
          if (Object.prototype.hasOwnProperty.call(learningRecord, "speakerId")) {
            const scrubbedLearning = { ...learningRecord };
            delete scrubbedLearning["speakerId"];
            const scrubbedMetadata = { ...meta, learning: scrubbedLearning };
            steps.push({
              kind: "scrub-evidence-learning-metadata",
              evidenceId: input.evidenceId,
              metadataJson: JSON.stringify(scrubbedMetadata),
            });
          }
        }
      }
    } catch {
      // malformed legacy metadata needs no learning scrub
    }
  }
  return { evidenceId: input.evidenceId, steps };
}

export function planWithdrawal(input: {
  mode: "descendant" | "scope";
  scopeId: string;
  now: number;
  evidenceSeeds: readonly string[];
  beliefSeeds: readonly string[];
  read: WithdrawalReadView;
  tables: AncillaryScrubTables;
}): WithdrawalPlan {
  const evidenceCascade = planEvidenceDerivationCascade(
    input.read,
    input.scopeId,
    input.evidenceSeeds,
  );
  const order: string[] = [];
  const seen = new Set<string>();
  for (const id of input.evidenceSeeds) {
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
  }
  for (const id of evidenceCascade.derivedEvidenceIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
  }
  const beliefCascade = planBeliefSurvivalCascade(input.read, {
    mode: input.mode,
    scopeId: input.scopeId,
    evidenceSeeds: order,
    beliefSeeds: input.beliefSeeds,
  });
  const ancillaryScrubByEvidence: AncillaryScrubPlanEntry[] = [];
  const ancillaryScrubSteps: AncillaryWriteStep[] = [];
  for (const evidenceId of order) {
    const entry = planWithdrawnEvidenceAncillaryScrub({
      scopeId: input.scopeId,
      evidenceId,
      now: input.now,
      metadataJson: input.read.evidence(evidenceId)?.metadataJson ?? null,
      tables: input.tables,
    });
    ancillaryScrubByEvidence.push(entry);
    for (const step of entry.steps) ancillaryScrubSteps.push(step);
  }
  return {
    scopeId: input.scopeId,
    mode: input.mode,
    derivedEvidenceIds: evidenceCascade.derivedEvidenceIds,
    evidenceWithdrawalOrder: order,
    beliefCascade,
    ancillaryScrubByEvidence,
    ancillaryScrubSteps,
  };
}
