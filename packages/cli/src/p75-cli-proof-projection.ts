/**
 * CLI/REST proof projection for recall outcomes.
 *
 * Projects a CLI or REST recall response (or transport error) into a stable
 * view that preserves proof fields and keeps an unreachable daemon distinct
 * from an empty scope.
 */

export const P75_CLI_PROOF_SCHEMA = 'cortex/p75-cli-proof@1' as const;

export type CliReachabilityStatus =
  | 'connected'
  | 'daemon_unreachable'
  | 'auth_denied'
  | 'empty_scope';

export interface CliRecallOutcomeView {
  schema: typeof P75_CLI_PROOF_SCHEMA;
  reachability: CliReachabilityStatus;
  recallStatus: 'ok' | 'nothing_known' | 'partial' | 'error';
  itemCount: number;
  verifiedQuoteCount: number;
  clarificationNeeded: Record<string, unknown> | null;
  livingBlocks: Record<string, unknown> | null;
  errorCode?: string;
  recoveryHint?: string;
}

const AUTH_ERROR_CODES = new Set([
  'daemon.auth_required',
  'daemon_auth_required',
  'daemon.auth_failed',
  'daemon_auth_failed',
  'auth_required',
  'auth_denied',
  'unauthorized',
  'invalid_api_key',
  'forbidden',
  'insufficient_role',
  'scope_forbidden',
  'scope_violation',
  'csrf_forbidden',
  'approval.token_required',
]);

const NETWORK_ERROR_CODES = new Set([
  'econnrefused',
  'enotfound',
  'etimedout',
  'econnreset',
  'epipe',
  'ehostunreach',
  'enetunreach',
  'daemon.unreachable',
  'daemon_unreachable',
  'daemon.mismatch',
  'daemon_mismatch',
  'daemon.invalid_response',
  'daemon_invalid_response',
  'daemon.request_failed',
  'daemon_request_failed',
  'daemon_invalid_url',
  'invalid_daemon_url',
  'target_conflict',
  'local_store_unreadable',
  'network_error',
  'fetch_failed',
  'timeout',
  'request_failed',
]);

const AUTH_MESSAGE_PATTERN =
  /requires an api key|invalid api key|unauthorized|forbidden|scope_forbidden|scope_violation|insufficient role|auth_denied|auth_required/i;

const UNREACHABLE_MESSAGE_PATTERN =
  /unreachable|econnrefused|econnreset|enotfound|etimedout|fetch failed|no answer within|timed out|timeout|did not answer|cannot reach daemon|daemon mismatch|http 5/i;

const NETWORK_CODE_PATTERN =
  /unreachable|transport|mismatch|timeout|network|connection|fetch|econn|enotfound|epipe|ehost|enetun|socket/i;

const HINTS = {
  daemonUnreachable: 'Start cortex serve, fix CORTEX_URL/--daemon, or pass --local.',
  daemonMismatch:
    'Pass --daemon <url> for that store/principal, stop the other daemon, or pass --local.',
  daemonTargetConfig:
    'Fix --daemon/CORTEX_URL (http:// or https://) or pass --local.',
  authMissingKey: 'Pass --api-key or set CORTEX_API_KEY, or pass --local.',
  authScopeOrRole:
    "Use an API key granted the requested scope, or omit --scope to clip to the key's scopes.",
  connectedError: 'Fix the request or target error and retry.',
  missingResponse:
    'No recall response or error was produced; check the target/daemon and retry.',
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCode(code: unknown): string {
  return typeof code === 'string' ? code.trim().toLowerCase() : '';
}

function matchesCode(code: string, set: ReadonlySet<string>): boolean {
  if (!code) return false;
  if (set.has(code)) return true;
  const tail = code.split('.').pop() ?? code;
  return set.has(tail);
}

function numericStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

interface CliRecallError {
  code?: unknown;
  status?: unknown;
  message?: unknown;
}

type ErrorKind = 'auth' | 'unreachable' | 'connected';

function classifyErrorKind(error: CliRecallError): ErrorKind {
  const rawCode = typeof error.code === 'string' ? error.code.trim() : '';
  const code = normalizeCode(rawCode);
  const status = numericStatus(error.status);
  const message = typeof error.message === 'string' ? error.message : '';

  if (code && matchesCode(code, AUTH_ERROR_CODES)) return 'auth';
  if (status === 401 || status === 403) return 'auth';
  if (code && (matchesCode(code, NETWORK_ERROR_CODES) || NETWORK_CODE_PATTERN.test(code))) {
    return 'unreachable';
  }
  if (status === 0 || (status !== undefined && status > 500)) return 'unreachable';
  if (AUTH_MESSAGE_PATTERN.test(message)) return 'auth';
  if (UNREACHABLE_MESSAGE_PATTERN.test(message)) return 'unreachable';
  if (!code && status === undefined) return 'unreachable';
  return 'connected';
}

function recoveryHintForError(error: CliRecallError, kind: ErrorKind): string {
  const code = normalizeCode(error.code);
  const message = typeof error.message === 'string' ? error.message : '';
  if (kind === 'auth') {
    if (
      matchesCode(code, new Set(['daemon.auth_required', 'daemon_auth_required', 'auth_required'])) ||
      /requires an api key|invalid api key/i.test(message)
    ) {
      return HINTS.authMissingKey;
    }
    return HINTS.authScopeOrRole;
  }
  if (kind === 'unreachable') {
    if (matchesCode(code, new Set(['daemon.mismatch', 'daemon_mismatch'])) || /daemon mismatch/i.test(message)) {
      return HINTS.daemonMismatch;
    }
    if (
      matchesCode(
        code,
        new Set(['daemon_invalid_url', 'invalid_daemon_url', 'target_conflict']),
      )
    ) {
      return HINTS.daemonTargetConfig;
    }
    return HINTS.daemonUnreachable;
  }
  return HINTS.connectedError;
}

function classifyError(error: CliRecallError): CliRecallOutcomeView {
  const rawCode = typeof error.code === 'string' ? error.code.trim() : '';
  const kind = classifyErrorKind(error);
  const errorCode =
    rawCode.length > 0
      ? rawCode
      : kind === 'auth'
        ? 'auth_denied'
        : kind === 'unreachable'
          ? 'daemon_unreachable'
          : 'connected_error';
  return {
    schema: P75_CLI_PROOF_SCHEMA,
    reachability:
      kind === 'auth'
        ? 'auth_denied'
        : kind === 'unreachable'
          ? 'daemon_unreachable'
          : 'connected',
    recallStatus: 'error',
    itemCount: 0,
    verifiedQuoteCount: 0,
    clarificationNeeded: null,
    livingBlocks: null,
    errorCode,
    recoveryHint: recoveryHintForError(error, kind),
  };
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function countVerifiedQuotes(items: readonly unknown[]): number {
  let count = 0;
  for (const item of items) {
    if (!isRecord(item)) continue;
    const citations = item.citations;
    if (!Array.isArray(citations)) continue;
    for (const citation of citations) {
      if (!isRecord(citation)) continue;
      const evidenceId = nonEmptyString(
        citation.evidenceId ?? citation.evidence_id,
      );
      if (evidenceId === null) continue;
      const quote = citation.quote;
      if (typeof quote !== 'string' || quote.trim().length === 0) continue;
      const rawVerified =
        citation.verifiedAt !== undefined && citation.verifiedAt !== null
          ? citation.verifiedAt
          : citation.verified_at;
      let verified = false;
      if (typeof rawVerified === 'string') {
        const normalized = rawVerified.trim().toLowerCase();
        verified = normalized.length > 0 && normalized !== 'null';
      } else if (typeof rawVerified === 'number') {
        verified = Number.isFinite(rawVerified);
      }
      if (!verified) continue;
      const status =
        citation.status !== undefined ? citation.status : citation.quoteStatus;
      if (status !== undefined && status !== null && status !== 'verified') continue;
      count += 1;
    }
  }
  return count;
}

function asRecordOrNull(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function firstNonNil(values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value !== null && value !== undefined) return value;
  }
  return undefined;
}

function classifyResponse(response: Record<string, unknown>): CliRecallOutcomeView {
  const rawItems = response.items;
  const items: unknown[] = Array.isArray(rawItems) ? rawItems : [];
  const verifiedQuoteCount = countVerifiedQuotes(items);

  const explanation = isRecord(response.explanation) ? response.explanation : null;
  const stats = isRecord(response.stats) ? response.stats : null;
  const clarificationNeeded = asRecordOrNull(
    firstNonNil([
      response.clarificationNeeded,
      response.clarification_needed,
      explanation?.clarificationNeeded,
      explanation?.clarification_needed,
      stats?.clarificationNeeded,
      stats?.clarification_needed,
    ]),
  );
  const livingBlocks = asRecordOrNull(
    firstNonNil([response.livingBlocks, response.living_blocks]),
  );

  const rawStatus =
    typeof response.status === 'string' ? response.status.trim() : '';
  const itemCount = items.length;
  let recallStatus: CliRecallOutcomeView['recallStatus'];
  if (rawStatus === 'partial') {
    recallStatus = itemCount === 0 ? 'nothing_known' : 'partial';
  } else if (rawStatus === 'ok') {
    recallStatus = itemCount > 0 ? 'ok' : 'nothing_known';
  } else if (rawStatus === 'nothing_known') {
    recallStatus = 'nothing_known';
  } else {
    recallStatus = itemCount > 0 ? 'ok' : 'nothing_known';
  }
  const reachability: CliReachabilityStatus =
    recallStatus === 'nothing_known' && itemCount === 0
      ? 'empty_scope'
      : 'connected';

  return {
    schema: P75_CLI_PROOF_SCHEMA,
    reachability,
    recallStatus,
    itemCount,
    verifiedQuoteCount,
    clarificationNeeded,
    livingBlocks,
  };
}

export function classifyCliRecallOutcome(input: {
  response?: Record<string, unknown> | null;
  error?: { code?: string; status?: number; message?: string } | null;
}): CliRecallOutcomeView {
  const inputRecord = isRecord(input) ? input : {};
  const rawError = inputRecord.error;
  if (isRecord(rawError)) return classifyError(rawError as CliRecallError);

  const rawResponse = inputRecord.response;
  const response = isRecord(rawResponse) ? rawResponse : null;
  if (!response) {
    return {
      schema: P75_CLI_PROOF_SCHEMA,
      reachability: 'daemon_unreachable',
      recallStatus: 'error',
      itemCount: 0,
      verifiedQuoteCount: 0,
      clarificationNeeded: null,
      livingBlocks: null,
      errorCode: 'empty_response',
      recoveryHint: HINTS.missingResponse,
    };
  }

  if (response.success === false || response.status === 'error') {
    return classifyError({
      code: response.code,
      status:
        typeof response.status === 'number'
          ? response.status
          : (response.statusValue ?? response.httpStatus ?? response.http_status),
      message:
        typeof response.error === 'string'
          ? response.error
          : typeof response.message === 'string'
            ? response.message
            : undefined,
    });
  }

  return classifyResponse(response);
}
