/**
 * Consent admission for automatic learning writers.
 *
 * A scope learning profile is an operator ceiling, not consent. Every use
 * requires a registered signer, a current continuity grant in the scope,
 * an effective profile permitting the purpose, explicit boolean consent, and
 * no standing explicit session-capture denial. All checks fail closed before
 * any storage, evidence, job or schema write occurs.
 */

import type { CortexEngine } from "./engine.ts";
import type { LearningProfile, LearningPurpose } from "./learning-profile.ts";
import { CortexError, type PrincipalKeypair } from "./types.ts";

type ScopeWithLearning = {
  learningProfile?: LearningProfile;
};

function deny(code: string, message: string): never {
  throw new CortexError(code, message);
}

function hasExplicitCaptureDenial(engine: CortexEngine, scopeId: string): boolean {
  // Probe first so admission stays read-only on stores that never enabled
  // session capture (no schema creation or migration here).
  const table = engine.writeGateway.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_capture_consent'",
    [],
  );
  if (!table) return false;
  const row = engine.writeGateway.get<{ consent_granted: number }>(
    "SELECT consent_granted FROM session_capture_consent WHERE scope_id = ?",
    [scopeId],
  );
  return row !== undefined && row !== null && row.consent_granted !== 1;
}

/**
 * Resolve one purpose against current authority and return the effective
 * learning profile. Rejects with a content-free CortexError on any gap.
 */
export function requireLearningPurpose(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  purpose: LearningPurpose,
  consent: unknown,
): LearningProfile {
  if (
    !signer ||
    typeof signer.principalId !== "string" ||
    signer.principalId.length === 0 ||
    typeof signer.publicKeyPem !== "string"
  ) {
    deny("learning.identity_required", "a registered signer is required");
  }

  const principal = engine.getPrincipal(signer.principalId);
  if (!principal || principal.publicKeyPem !== signer.publicKeyPem) {
    deny("learning.identity_unregistered", "signer is not a registered identity");
  }

  if (typeof scopeId !== "string" || scopeId.length === 0) {
    deny("learning.scope_required", "a scope is required");
  }
  const scope = engine.getScope(scopeId);
  if (!scope) {
    deny("learning.scope_not_found", "scope does not exist");
  }

  if (!engine.hasContinuityGrant(scopeId, signer.principalId)) {
    deny("learning.grant_required", "continuity grant is not current");
  }

  const profile = (scope as unknown as ScopeWithLearning).learningProfile;
  if (
    !profile ||
    !Array.isArray(profile.purposes) ||
    !profile.purposes.includes(purpose) ||
    typeof profile.ttlMs !== "number" ||
    !Number.isFinite(profile.ttlMs) ||
    profile.ttlMs <= 0 ||
    (profile.privacy !== "reject" && profile.privacy !== "minimize")
  ) {
    deny("learning.purpose_denied", "effective profile does not permit purpose");
  }

  if (consent !== true) {
    deny("learning.consent_required", "explicit consent is required");
  }

  if (hasExplicitCaptureDenial(engine, scopeId)) {
    deny("learning.capture_denied", "explicit session-capture denial is in force");
  }

  return {
    purposes: [...profile.purposes],
    ttlMs: profile.ttlMs,
    privacy: profile.privacy,
  };
}
