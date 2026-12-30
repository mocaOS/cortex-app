/**
 * Opt-in explicit mutation-grant validation for Pi tools.
 *
 * Default `requireGrant` is false (100% backward compatible). When true, every
 * mutating tool must present a real `cortex/recipient-grant@1` envelope bound
 * to the target write scope and bound recipient principal.
 */
import { validateRecipientGrant } from "@mocaos/cortex-core";

export interface MutationGrantRequest {
  grant: unknown;
  revoked?: boolean;
  revokedAt?: number;
  revokedGrantIds?: readonly string[];
  revokedPrincipalIds?: readonly string[];
}

export interface MutationGrantContext {
  now: number;
  scopeId: string;
  recipientPrincipalId: string;
  taskKey?: string;
}

export type MutationGrantDecision =
  | { ok: true; grantId: string }
  | {
      ok: false;
      code: "insufficient_grant";
      reason: string;
      field?: string;
      message: string;
    };

export function extractMutationGrantRequest(
  params: Record<string, unknown>,
): MutationGrantRequest {
  const request: MutationGrantRequest = { grant: params.grant };
  if (params.revoked === true) request.revoked = true;
  if (typeof params.revokedAt === "number" && Number.isFinite(params.revokedAt)) {
    request.revokedAt = params.revokedAt;
  }
  if (Array.isArray(params.revokedGrantIds)) {
    request.revokedGrantIds = params.revokedGrantIds.filter(
      (value): value is string => typeof value === "string",
    );
  }
  if (Array.isArray(params.revokedPrincipalIds)) {
    request.revokedPrincipalIds = params.revokedPrincipalIds.filter(
      (value): value is string => typeof value === "string",
    );
  }
  return request;
}

export function validateMutationGrant(
  grantInput: unknown,
  context: MutationGrantContext,
  revocation: Partial<MutationGrantRequest> = {},
): MutationGrantDecision {
  if (grantInput === undefined || grantInput === null) {
    return {
      ok: false,
      code: "insufficient_grant",
      reason: "missing_grant",
      field: "grant",
      message: "a valid explicit grant object is required",
    };
  }
  const result = validateRecipientGrant(grantInput, {
    now: context.now,
    scopeId: context.scopeId,
    recipientPrincipalId: context.recipientPrincipalId,
    ...(context.taskKey !== undefined ? { taskKey: context.taskKey } : {}),
    ...(revocation.revoked === true ? { revoked: true } : {}),
    ...(revocation.revokedAt !== undefined ? { revokedAt: revocation.revokedAt } : {}),
    ...(revocation.revokedGrantIds !== undefined
      ? { revokedGrantIds: revocation.revokedGrantIds }
      : {}),
    ...(revocation.revokedPrincipalIds !== undefined
      ? { revokedPrincipalIds: revocation.revokedPrincipalIds }
      : {}),
  });
  if (!result.ok) {
    return {
      ok: false,
      code: "insufficient_grant",
      reason: result.reason,
      ...(result.field !== undefined ? { field: result.field } : {}),
      message: result.message,
    };
  }
  return { ok: true, grantId: result.grant.grantId };
}
