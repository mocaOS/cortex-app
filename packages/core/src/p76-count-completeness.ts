export const P76_COUNT_COMPLETENESS_SCHEMA = 'cortex/p76-count-completeness@1' as const;

export interface CountMemberSpan {
  id: string;
  sessionId: string;
  memberKey: string;
  text: string;
  declaredTotal?: number;
  truncated?: boolean;
}

export interface CountCompletenessReport {
  schema: typeof P76_COUNT_COMPLETENESS_SCHEMA;
  complete: boolean;
  uniqueMemberCount: number;
  uniqueMembers: string[];
  distinctSessionCount: number;
  rawSpanCount: number;
  expectedDenominator: number | null;
  missingCount: number;
  reason: 'complete_set' | 'incomplete_set_coverage' | 'truncated_source' | 'empty_set';
}

function normalizeDenominator(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : null;
}

export function evaluateCountSetCompleteness(
  spans: readonly CountMemberSpan[],
  options?: { expectedDenominator?: number },
): CountCompletenessReport {
  const safeSpans: readonly (CountMemberSpan | null | undefined)[] = Array.isArray(spans)
    ? spans
    : [];
  const rawSpanCount = safeSpans.length;
  const safeOptions =
    options !== null && typeof options === 'object' ? options : undefined;

  let expectedDenominator: number | null = null;
  const optionDenominator = normalizeDenominator(safeOptions?.expectedDenominator);
  if (optionDenominator !== null) expectedDenominator = optionDenominator;
  for (const span of safeSpans) {
    if (span === null || typeof span !== 'object') continue;
    const declared = normalizeDenominator(span.declaredTotal);
    if (declared !== null) {
      expectedDenominator = expectedDenominator === null
        ? declared
        : Math.max(expectedDenominator, declared);
    }
  }

  const memberSet = new Set<string>();
  const sessionSet = new Set<string>();
  for (const span of safeSpans) {
    if (span === null || typeof span !== 'object') continue;
    const memberKey =
      typeof span.memberKey === 'string' ? span.memberKey.trim() : '';
    if (memberKey.length === 0) continue;
    memberSet.add(memberKey);
    const sessionId =
      typeof span.sessionId === 'string' ? span.sessionId.trim() : '';
    if (sessionId.length > 0) sessionSet.add(sessionId);
  }

  const uniqueMembers = [...memberSet].sort();
  const uniqueMemberCount = uniqueMembers.length;
  const distinctSessionCount = sessionSet.size;

  const deficit = expectedDenominator === null
    ? 0
    : Math.max(0, expectedDenominator - uniqueMemberCount);

  if (uniqueMemberCount === 0) {
    return {
      schema: P76_COUNT_COMPLETENESS_SCHEMA,
      complete: false,
      uniqueMemberCount,
      uniqueMembers,
      distinctSessionCount,
      rawSpanCount,
      expectedDenominator,
      missingCount: deficit,
      reason: 'empty_set',
    };
  }

  if (safeSpans.some((span) => span !== null && typeof span === 'object' && span.truncated === true)) {
    return {
      schema: P76_COUNT_COMPLETENESS_SCHEMA,
      complete: false,
      uniqueMemberCount,
      uniqueMembers,
      distinctSessionCount,
      rawSpanCount,
      expectedDenominator,
      missingCount: deficit,
      reason: 'truncated_source',
    };
  }

  if (expectedDenominator === null || uniqueMemberCount !== expectedDenominator) {
    return {
      schema: P76_COUNT_COMPLETENESS_SCHEMA,
      complete: false,
      uniqueMemberCount,
      uniqueMembers,
      distinctSessionCount,
      rawSpanCount,
      expectedDenominator,
      missingCount: deficit,
      reason: 'incomplete_set_coverage',
    };
  }

  return {
    schema: P76_COUNT_COMPLETENESS_SCHEMA,
    complete: true,
    uniqueMemberCount,
    uniqueMembers,
    distinctSessionCount,
    rawSpanCount,
    expectedDenominator,
    missingCount: 0,
    reason: 'complete_set',
  };
}
