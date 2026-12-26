/**
 * Consented capture promotion with scoped consent revocation, replay identity
 * and distinct owner accounting.
 */

import { sha256Hex } from "./crypto.ts";

export const P74_CONSENTED_CAPTURE_SCHEMA = 'cortex/p74-consented-capture@1' as const;

export interface ConsentedCaptureRequest {
  scopeId: string;
  sessionId: string;
  turnIndex: number;
  content: string;
  sourceUri: string;
  ownerPrincipalId: string;
  agentPrincipalId: string;
  idempotencyKey: string;
  consentGranted: boolean;
  consentRevokedAt?: number | null;
}

export interface ConsentedCaptureOutcome {
  schema: typeof P74_CONSENTED_CAPTURE_SCHEMA;
  accepted: boolean;
  inserted: boolean;
  evidenceId: string | null;
  reason:
    | 'promoted'
    | 'replayed_existing'
    | 'consent_missing'
    | 'consent_revoked'
    | 'empty_content';
  distinctOwnerCount: number;
}

export interface ConsentedCaptureLedger {
  promote(
    req: ConsentedCaptureRequest,
    recordEvidenceFn: (input: {
      scopeId: string;
      content: string;
      sourceUri: string;
      idempotencyKey: string;
    }) => { evidenceId: string; inserted: boolean },
  ): ConsentedCaptureOutcome;
  revokeScopeConsent(scopeId: string, atMs: number): void;
  isConsentActive(scopeId: string): boolean;
  promotedCount(scopeId: string): number;
}

function effectiveIdempotencyKey(req: ConsentedCaptureRequest): string {
  const explicit = typeof req.idempotencyKey === 'string' ? req.idempotencyKey : '';
  if (explicit.trim().length > 0) return explicit;
  const scopeId = typeof req.scopeId === 'string' ? req.scopeId : '';
  const sessionId = typeof req.sessionId === 'string' ? req.sessionId : '';
  const turnIndex =
    typeof req.turnIndex === 'number' && Number.isFinite(req.turnIndex)
      ? req.turnIndex
      : 0;
  const content = typeof req.content === 'string' ? req.content : '';
  return sha256Hex(`${scopeId}\u0000${sessionId}\u0000${turnIndex}\u0000${content}`);
}

function accountableOwner(req: ConsentedCaptureRequest): string | null {
  const owner = typeof req.ownerPrincipalId === 'string' ? req.ownerPrincipalId.trim() : '';
  if (owner.length > 0) return owner;
  const agent = typeof req.agentPrincipalId === 'string' ? req.agentPrincipalId.trim() : '';
  return agent.length > 0 ? agent : null;
}

export function createConsentedCaptureLedger(): ConsentedCaptureLedger {
  const revokedAtByScope = new Map<string, number>();
  const promotedByScope = new Map<string, Map<string, string>>();
  const ownersByScope = new Map<string, Set<string>>();

  function ownersFor(scopeId: string): Set<string> {
    let owners = ownersByScope.get(scopeId);
    if (!owners) {
      owners = new Set<string>();
      ownersByScope.set(scopeId, owners);
    }
    return owners;
  }

  function promotedFor(scopeId: string): Map<string, string> {
    let promoted = promotedByScope.get(scopeId);
    if (!promoted) {
      promoted = new Map<string, string>();
      promotedByScope.set(scopeId, promoted);
    }
    return promoted;
  }

  function isConsentActive(scopeId: string): boolean {
    return !revokedAtByScope.has(scopeId);
  }

  function rejected(
    reason: 'consent_missing' | 'consent_revoked' | 'empty_content',
    scopeId: string,
  ): ConsentedCaptureOutcome {
    return {
      schema: P74_CONSENTED_CAPTURE_SCHEMA,
      accepted: false,
      inserted: false,
      evidenceId: null,
      reason,
      distinctOwnerCount: ownersByScope.get(scopeId)?.size ?? 0,
    };
  }

  return {
    promote(req, recordEvidenceFn) {
      const scopeId = typeof req.scopeId === 'string' ? req.scopeId : '';
      const requestRevokedAt = req.consentRevokedAt;
      const requestRevoked =
        typeof requestRevokedAt === 'number' && Number.isFinite(requestRevokedAt);
      if (requestRevoked) {
        const existing = revokedAtByScope.get(scopeId);
        if (existing === undefined || requestRevokedAt < existing) {
          revokedAtByScope.set(scopeId, requestRevokedAt);
        }
      }

      if (!isConsentActive(scopeId) || requestRevoked) {
        return rejected('consent_revoked', scopeId);
      }

      if (req.consentGranted !== true) {
        return rejected('consent_missing', scopeId);
      }

      if (typeof req.content !== 'string' || req.content.trim().length === 0) {
        return rejected('empty_content', scopeId);
      }

      const idempotencyKey = effectiveIdempotencyKey(req);
      const promoted = promotedFor(scopeId);
      const existingEvidenceId = promoted.get(idempotencyKey);
      if (existingEvidenceId !== undefined) {
        return {
          schema: P74_CONSENTED_CAPTURE_SCHEMA,
          accepted: true,
          inserted: false,
          evidenceId: existingEvidenceId,
          reason: 'replayed_existing',
          distinctOwnerCount: ownersFor(scopeId).size,
        };
      }

      const out = recordEvidenceFn({
        scopeId,
        content: req.content,
        sourceUri: req.sourceUri,
        idempotencyKey,
      });

      promoted.set(idempotencyKey, out.evidenceId);
      const owners = ownersFor(scopeId);
      const owner = accountableOwner(req);
      if (owner !== null) owners.add(owner);

      return {
        schema: P74_CONSENTED_CAPTURE_SCHEMA,
        accepted: true,
        inserted: out.inserted,
        evidenceId: out.evidenceId,
        reason: out.inserted ? 'promoted' : 'replayed_existing',
        distinctOwnerCount: owners.size,
      };
    },

    revokeScopeConsent(scopeId, atMs) {
      const existing = revokedAtByScope.get(scopeId);
      if (existing === undefined || atMs < existing) {
        revokedAtByScope.set(scopeId, atMs);
      }
    },

    isConsentActive,

    promotedCount(scopeId) {
      return promotedByScope.get(scopeId)?.size ?? 0;
    },
  };
}
