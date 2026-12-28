/**
 * p94-16 — QA stage audit: per-arm recomputation and label-leak rejection.
 * Pure, deterministic, zero I/O. Support and correctness stay separate;
 * unknown spend stays `null`.
 */

export interface QaStageRow {
  queryId: string;
  arm: "raw" | "packet" | "followup";
  retrievedSupport: boolean;
  visibleSupport: boolean;
  answerCorrect: boolean;
  citationComplete: boolean;
  abstained: boolean;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
  costUsd: number | null;
}

export interface QaArmSummary {
  n: number;
  supportRate: number;
  answerRate: number;
  citationCompleteRate: number;
  abstainRate: number;
  totalCalls: number;
  costUsd: number | null;
}

export interface QaStageAudit {
  ok: boolean;
  errors: string[];
  byArm: Record<string, QaArmSummary>;
}

const ARMS = ["raw", "packet", "followup"] as const;
const BOOL_FIELDS = [
  "retrievedSupport", "visibleSupport", "answerCorrect",
  "citationComplete", "abstained",
] as const;
const NUM_FIELDS = ["latencyMs", "inputTokens", "outputTokens", "calls"] as const;
/**
 * Upstream label-bearing identifiers such as `answer_7`, `gold-3`,
 * `has_answer`, `evidence_id`. Plain prose words ("answer") stay clean.
 */
const LABEL_ID_PATTERN =
  /(?:^|[^A-Za-z0-9])(?:has[_-]?answer(?=$|[^A-Za-z0-9])|(?:answer|gold|label|target|expected|correct|ground[_-]?truth|evidence|distractor|negative|positive)[_-](?:[A-Za-z0-9]+|$|[^A-Za-z0-9]))/i;

const round6 = (v: number): number => {
  const r = Number(v.toFixed(6));
  return r === 0 ? 0 : r;
};
const rate = (c: number, n: number): number => (n === 0 ? 0 : round6(c / n));
const nonNegFinite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

export function auditQaStageRows(
  rows: readonly QaStageRow[],
  renderedTexts?: readonly string[],
): QaStageAudit {
  const errors: string[] = [];
  const seen = new Set<string>();
  const acc = new Map<
    string,
    { n: number; support: number; answer: number; citation: number;
      abstain: number; calls: number; cost: number; costKnown: boolean }
  >();

  if (!Array.isArray(rows)) {
    errors.push("rows: expected array");
  }
  for (let i = 0; Array.isArray(rows) && i < rows.length; i += 1) {
    const row = rows[i] as QaStageRow | undefined;
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      errors.push(`row[${i}]: missing row`);
      continue;
    }
    let bad = false;
    const fail = (msg: string): void => {
      errors.push(`row[${i}]: ${msg}`);
      bad = true;
    };
    const queryId = typeof row.queryId === "string" ? row.queryId.trim() : "";
    if (queryId.length === 0) fail("missing queryId");
    const arm = typeof row.arm === "string" ? row.arm : "";
    if (!(ARMS as readonly string[]).includes(arm)) {
      fail(`invalid arm ${JSON.stringify(row.arm)}`);
    }
    for (const field of BOOL_FIELDS) {
      if (typeof row[field] !== "boolean") fail(`invalid ${field}`);
    }
    for (const field of NUM_FIELDS) {
      if (!nonNegFinite(row[field])) fail(`invalid ${field}`);
    }
    if (row.costUsd !== null && !nonNegFinite(row.costUsd)) {
      fail("invalid costUsd");
    }
    if (queryId.length > 0 && arm.length > 0) {
      const key = `${queryId}\u0000${arm}`;
      if (seen.has(key)) fail(`duplicate (queryId, arm) ${queryId}/${arm}`);
      else seen.add(key);
    }
    if (bad) continue;

    let e = acc.get(arm);
    if (!e) {
      e = { n: 0, support: 0, answer: 0, citation: 0,
        abstain: 0, calls: 0, cost: 0, costKnown: true };
      acc.set(arm, e);
    }
    e.n += 1;
    // Support means visible support; retrievedSupport remains an input receipt.
    if (row.visibleSupport) e.support += 1;
    if (row.answerCorrect) e.answer += 1;
    if (row.citationComplete) e.citation += 1;
    if (row.abstained) e.abstain += 1;
    e.calls += row.calls;
    if (row.costUsd === null) e.costKnown = false;
    else e.cost += row.costUsd;
  }

  if (renderedTexts !== undefined) {
    if (!Array.isArray(renderedTexts)) {
      errors.push("renderedTexts: expected array");
    } else {
      for (let i = 0; i < renderedTexts.length; i += 1) {
        const text = renderedTexts[i];
        if (typeof text !== "string") {
          errors.push(`renderedTexts[${i}]: expected string`);
          continue;
        }
        const match = LABEL_ID_PATTERN.exec(text);
        if (match) {
          const leaked = (match[0] ?? "").replace(/^[^A-Za-z0-9]+/, "");
          errors.push(`renderedTexts[${i}]: label-bearing upstream id leaked (${leaked})`);
        }
      }
    }
  }

  const byArm: Record<string, QaArmSummary> = {};
  for (const [arm, e] of acc) {
    byArm[arm] = {
      n: e.n,
      supportRate: rate(e.support, e.n),
      answerRate: rate(e.answer, e.n),
      citationCompleteRate: rate(e.citation, e.n),
      abstainRate: rate(e.abstain, e.n),
      totalCalls: e.calls,
      costUsd: e.costKnown && e.n > 0 ? round6(e.cost) : null,
    };
  }
  return { ok: errors.length === 0, errors, byArm };
}
