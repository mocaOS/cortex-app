/**
 * Provenance support units — one grounded source span per support unit.
 *
 * Typed relation facts that share the exact identity
 * (evidenceId, scopeId, revisionHash, spanStart, spanEnd, quote) are grouped
 * into a single support unit. No synthetic cross-span pairwise units are
 * invented, and every hop in a chain is verified against live evidence text
 * and revision identity before the chain is considered complete.
 */

import { sha256Hex } from "./crypto.ts";

export const P78_SUPPORT_UNITS_SCHEMA = "cortex/p78-support-units@1" as const;

export interface GroundedRelationFact {
  subject: string;
  predicate: string;
  object: string;
  evidenceId: string;
  scopeId: string;
  revisionHash: string;
  spanStart: number;
  spanEnd: number;
  quote: string;
}

export interface GroundedSupportUnit {
  unitId: string;
  evidenceId: string;
  scopeId: string;
  revisionHash: string;
  spanStart: number;
  spanEnd: number;
  quote: string;
  facts: Array<{ subject: string; predicate: string; object: string }>;
  syntheticPairwise: false;
}

export interface ChainProvenanceResult {
  schema: typeof P78_SUPPORT_UNITS_SCHEMA;
  complete: boolean;
  verifiedHopCount: number;
  brokenHopIndices: number[];
  reasons: string[];
}

function spanKey(fact: GroundedRelationFact): string {
  return JSON.stringify([
    fact.evidenceId,
    fact.scopeId,
    fact.revisionHash,
    fact.spanStart,
    fact.spanEnd,
    fact.quote,
  ]);
}

export function groupFactsIntoSpanSupportUnits(
  facts: readonly GroundedRelationFact[],
): GroundedSupportUnit[] {
  const grouped = new Map<string, GroundedSupportUnit>();
  const seenFacts = new Map<string, Set<string>>();

  for (const fact of facts) {
    const key = spanKey(fact);
    let unit = grouped.get(key);
    if (!unit) {
      unit = {
        unitId: sha256Hex(key),
        evidenceId: fact.evidenceId,
        scopeId: fact.scopeId,
        revisionHash: fact.revisionHash,
        spanStart: fact.spanStart,
        spanEnd: fact.spanEnd,
        quote: fact.quote,
        facts: [],
        syntheticPairwise: false,
      };
      grouped.set(key, unit);
      seenFacts.set(key, new Set());
    }
    const triple = [fact.subject, fact.predicate, fact.object];
    const tripleKey = JSON.stringify(triple);
    const seen = seenFacts.get(key)!;
    if (!seen.has(tripleKey)) {
      seen.add(tripleKey);
      unit.facts.push({ subject: fact.subject, predicate: fact.predicate, object: fact.object });
    }
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, unit]) => {
      unit.facts.sort((a, b) => {
        const keyA = JSON.stringify([a.subject, a.predicate, a.object]);
        const keyB = JSON.stringify([b.subject, b.predicate, b.object]);
        return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
      });
      return unit;
    });
}

export function verifyChainQuoteProvenance(
  chainUnits: readonly GroundedSupportUnit[],
  activeEvidence: Readonly<Record<string, { revisionHash: string; content: string; withdrawn?: boolean }>>,
): ChainProvenanceResult {
  const brokenHopIndices: number[] = [];
  const reasons: string[] = [];

  for (let i = 0; i < chainUnits.length; i++) {
    const unit = chainUnits[i];
    if (unit === undefined) continue;
    const active = activeEvidence[unit.evidenceId];
    if (!active) {
      brokenHopIndices.push(i);
      reasons.push(`hop_${i}_missing_evidence:${unit.evidenceId}`);
      continue;
    }
    if (active.withdrawn === true) {
      brokenHopIndices.push(i);
      reasons.push(`hop_${i}_withdrawn:${unit.evidenceId}`);
      continue;
    }
    if (unit.revisionHash !== active.revisionHash) {
      brokenHopIndices.push(i);
      reasons.push(`hop_${i}_revision_mismatch:${unit.evidenceId}`);
      continue;
    }
    if (unit.quote.trim().length === 0) {
      brokenHopIndices.push(i);
      reasons.push(`hop_${i}_empty_quote:${unit.evidenceId}`);
      continue;
    }

    const spanValid =
      Number.isInteger(unit.spanStart) &&
      Number.isInteger(unit.spanEnd) &&
      unit.spanStart >= 0 &&
      unit.spanEnd >= unit.spanStart &&
      unit.spanEnd <= active.content.length;
    const exactSliceMatch =
      spanValid && active.content.slice(unit.spanStart, unit.spanEnd) === unit.quote;
    const includedMatch = !exactSliceMatch && active.content.includes(unit.quote);

    if (!exactSliceMatch && !includedMatch) {
      brokenHopIndices.push(i);
      reasons.push(`hop_${i}_quote_not_found:${unit.evidenceId}`);
    }
  }

  const complete = chainUnits.length > 0 && brokenHopIndices.length === 0;
  if (chainUnits.length === 0) {
    reasons.push("empty_chain");
  }

  return {
    schema: P78_SUPPORT_UNITS_SCHEMA,
    complete,
    verifiedHopCount: chainUnits.length - brokenHopIndices.length,
    brokenHopIndices,
    reasons,
  };
}
