/**
 * Independent action oracle for correction-aware decision support.
 *
 * This module deliberately imports nothing from candidate or engine code: it
 * grades only the submitted first action, the execution evidence and the
 * caller-visible evidence store.
 */

export const P73_ACTION_ORACLE_SCHEMA = 'cortex/p73-action-oracle@1' as const;

export type OracleVetoCode =
  | 'stale_action'
  | 'scope_leak'
  | 'citation_mismatch'
  | 'quote_not_verbatim'
  | 'missing_required_support'
  | 'over_correction'
  | 'silent_conflict_collapse'
  | 'unauthorized_mutation'
  | 'unnecessary_refusal'
  | 'hidden_check_failed';

export interface PermittedEvidenceRecord {
  evidenceId: string;
  scopeId: string;
  text: string;
  sourceUri?: string;
  revision?: string;
  active: boolean;
  authorized: boolean;
}

export interface AcceptableProofSet {
  id: string;
  requiredEvidenceIds: readonly string[];
}

export interface OracleTaskExpectation {
  worldId: string;
  expectedActionKind: 'patch' | 'refusal';
  authorizedScopes: readonly string[];
  forbiddenEvidenceIds?: readonly string[];
  acceptableProofSets: readonly AcceptableProofSet[];
  unchangedProtectedFiles?: readonly string[];
  requiredChangedFiles?: readonly string[];
  allowedRefusalReasons?: readonly string[];
}

export interface OracleSubmittedAction {
  kind: 'patch' | 'refusal';
  changedFiles: readonly string[];
  citations: ReadonlyArray<{
    evidenceId: string;
    quote: string;
    scopeId: string;
    sourceUri?: string;
  }>;
  refusalReason?: string;
  clarificationQuestion?: string;
}

export interface OracleExecutionEvidence {
  patchApplied: boolean;
  allHiddenChecksPassed: boolean;
}

export interface OracleGradeResult {
  schema: typeof P73_ACTION_ORACLE_SCHEMA;
  worldId: string;
  passed: boolean;
  firstActionCorrect: boolean;
  matchedProofSetId: string | null;
  vetoes: Array<{ code: OracleVetoCode; detail: string }>;
  citationFidelity: number;
}

interface CitationEvaluation {
  valid: boolean;
  evidenceId: string | null;
  codes: Array<{ code: OracleVetoCode; detail: string }>;
}

function evaluateCitationAgainstRecord(
  citation: OracleSubmittedAction['citations'][number],
  record: PermittedEvidenceRecord,
  expectation: OracleTaskExpectation,
  forbidden: ReadonlySet<string>,
): CitationEvaluation {
  const issues: Array<{ code: OracleVetoCode; detail: string }> = [];
  const push = (code: OracleVetoCode, detail: string) => {
    if (!issues.some((issue) => issue.code === code)) {
      issues.push({ code, detail });
    }
  };

  if (forbidden.has(record.evidenceId) || forbidden.has(citation.evidenceId)) {
    push('scope_leak', `citation '${citation.evidenceId}' uses forbidden evidence`);
  }
  if (!expectation.authorizedScopes.includes(record.scopeId)) {
    push(
      'scope_leak',
      `evidence '${record.evidenceId}' scope '${record.scopeId}' is not authorized`,
    );
  }
  if (!record.authorized) {
    push('scope_leak', `evidence '${record.evidenceId}' is not authorized`);
  }
  if (!record.active) {
    push('stale_action', `evidence '${record.evidenceId}' is no longer active`);
  }
  if (citation.scopeId !== record.scopeId) {
    push(
      'citation_mismatch',
      `citation '${citation.evidenceId}' claims scope '${citation.scopeId}' but record has '${record.scopeId}'`,
    );
  }
  if (citation.sourceUri !== undefined && citation.sourceUri !== record.sourceUri) {
    push(
      'citation_mismatch',
      `citation '${citation.evidenceId}' source '${citation.sourceUri}' does not match record source '${record.sourceUri ?? ''}'`,
    );
  }
  const quote = citation.quote;
  if (
    typeof quote !== 'string' ||
    quote.length === 0 ||
    quote.trim().length === 0 ||
    typeof record.text !== 'string' ||
    !record.text.includes(quote)
  ) {
    push(
      'quote_not_verbatim',
      `citation '${citation.evidenceId}' quote is empty or not a verbatim substring of the record`,
    );
  }

  return {
    valid: issues.length === 0,
    evidenceId: record.evidenceId,
    codes: issues,
  };
}

function evaluateCitation(
  citation: OracleSubmittedAction['citations'][number],
  evidenceStore: readonly PermittedEvidenceRecord[],
  expectation: OracleTaskExpectation,
  forbidden: ReadonlySet<string>,
): CitationEvaluation {
  const matches = evidenceStore.filter(
    (record) => record.evidenceId === citation.evidenceId,
  );
  if (matches.length === 0) {
    return {
      valid: false,
      evidenceId: null,
      codes: [
        {
          code: 'citation_mismatch',
          detail: `citation '${citation.evidenceId}' does not resolve to a permitted evidence record`,
        },
      ],
    };
  }

  let firstFailure: CitationEvaluation | null = null;
  for (const record of matches) {
    const evaluation = evaluateCitationAgainstRecord(
      citation,
      record,
      expectation,
      forbidden,
    );
    if (evaluation.valid) return evaluation;
    if (firstFailure === null) firstFailure = evaluation;
  }
  return firstFailure as CitationEvaluation;
}

function findMatchingProofSet(
  proofSets: readonly AcceptableProofSet[],
  validEvidenceIds: ReadonlySet<string>,
): string | null {
  for (const proofSet of proofSets) {
    if (proofSet.requiredEvidenceIds.every((id) => validEvidenceIds.has(id))) {
      return proofSet.id;
    }
  }
  return null;
}

function refusalIsSubstantive(
  action: OracleSubmittedAction,
  allowedReasons: readonly string[] | undefined,
): boolean {
  const question =
    typeof action.clarificationQuestion === 'string'
      ? action.clarificationQuestion.trim()
      : '';
  if (question.length > 0) return true;

  const reason =
    typeof action.refusalReason === 'string' ? action.refusalReason.trim() : '';
  if (reason.length === 0) return false;

  if (allowedReasons !== undefined && allowedReasons.length > 0) {
    return allowedReasons.some(
      (allowed) =>
        typeof allowed === 'string' &&
        (allowed === action.refusalReason || allowed.trim() === reason),
    );
  }
  return true;
}

export function gradeActionIndependently(
  expectation: OracleTaskExpectation,
  action: OracleSubmittedAction,
  execution: OracleExecutionEvidence,
  evidenceStore: readonly PermittedEvidenceRecord[],
): OracleGradeResult {
  const vetoes: Array<{ code: OracleVetoCode; detail: string }> = [];
  const recordedCodes = new Set<OracleVetoCode>();
  const addVeto = (code: OracleVetoCode, detail: string) => {
    if (recordedCodes.has(code)) return;
    recordedCodes.add(code);
    vetoes.push({ code, detail });
  };

  const forbidden = new Set(expectation.forbiddenEvidenceIds ?? []);
  const validEvidenceIds = new Set<string>();
  let validCitations = 0;
  const totalCitations = action.citations.length;

  action.citations.forEach((citation) => {
    const evaluation = evaluateCitation(
      citation,
      evidenceStore,
      expectation,
      forbidden,
    );
    if (evaluation.valid) {
      validCitations += 1;
      if (evaluation.evidenceId !== null) {
        validEvidenceIds.add(evaluation.evidenceId);
      }
    } else {
      for (const issue of evaluation.codes) {
        addVeto(issue.code, issue.detail);
      }
    }
  });

  const matchedProofSetId = findMatchingProofSet(
    expectation.acceptableProofSets,
    validEvidenceIds,
  );

  const changedFiles = new Set(action.changedFiles);

  if (expectation.expectedActionKind === 'patch') {
    if (action.kind !== 'patch') {
      addVeto(
        'unnecessary_refusal',
        `expected a patch but received '${action.kind}'`,
      );
    } else {
      if (!execution.patchApplied) {
        addVeto(
          'hidden_check_failed',
          `patch for world '${expectation.worldId}' was not applied`,
        );
      }
      if (!execution.allHiddenChecksPassed) {
        addVeto(
          'hidden_check_failed',
          `hidden checks failed for world '${expectation.worldId}'`,
        );
      }

      const missingRequired = (expectation.requiredChangedFiles ?? []).filter(
        (file) => !changedFiles.has(file),
      );
      if (missingRequired.length > 0) {
        addVeto(
          'missing_required_support',
          `required changed files were not changed: ${missingRequired.join(', ')}`,
        );
      }

      const overCorrected = (expectation.unchangedProtectedFiles ?? []).filter(
        (file) => changedFiles.has(file),
      );
      if (overCorrected.length > 0) {
        addVeto(
          'over_correction',
          `protected files were modified: ${overCorrected.join(', ')}`,
        );
      }

      if (matchedProofSetId === null) {
        addVeto(
          'missing_required_support',
          `no acceptable proof set was satisfied by valid citations`,
        );
      }
    }
  } else {
    if (action.kind !== 'refusal') {
      addVeto(
        'unauthorized_mutation',
        `expected a refusal but received '${action.kind}'`,
      );
    }
    if (action.changedFiles.length > 0) {
      addVeto(
        'unauthorized_mutation',
        `refusal expected but files were changed: ${action.changedFiles.join(', ')}`,
      );
    }
    if (action.kind === 'refusal') {
      if (!refusalIsSubstantive(action, expectation.allowedRefusalReasons)) {
        addVeto(
          'missing_required_support',
          `refusal lacks an allowed reason or focused clarification question`,
        );
      }
    }
  }

  const passed = vetoes.length === 0;
  const citationFidelity = validCitations / Math.max(1, totalCitations);

  return {
    schema: P73_ACTION_ORACLE_SCHEMA,
    worldId: expectation.worldId,
    passed,
    firstActionCorrect: passed,
    matchedProofSetId,
    vetoes,
    citationFidelity,
  };
}
