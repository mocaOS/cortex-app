/**
 * Propagate a source or revision withdrawal through commit-time derived state.
 *
 * A derived section survives only while at least one independent support group
 * remains live. A support group is live when it is non-empty and none of its
 * source/revision dependencies has been revoked. Revoked sources also
 * invalidate their cached entries and block retries of already-revoked imports.
 */

export const P77_WITHDRAWAL_CASCADE_SCHEMA =
  "cortex/p77-withdrawal-cascade@1" as const;

export interface DerivedSectionDependency {
  sectionId: string;
  scopeId: string;
  supportGroups: readonly (readonly { sourceId: string; revisionHash: string }[])[];
}

export interface WithdrawalCascadeResult {
  schema: typeof P77_WITHDRAWAL_CASCADE_SCHEMA;
  invalidatedSectionIds: string[];
  retainedSectionIds: string[];
  invalidatedCacheKeys: string[];
  revokedRetryBlocked: boolean;
}

export function propagateSourceWithdrawalAtCommit(input: {
  revokedSourceIds: readonly string[];
  revokedRevisionHashes?: readonly string[];
  sections: readonly DerivedSectionDependency[];
  cacheKeysBySource?: Readonly<Record<string, readonly string[]>>;
  attemptedRetrySourceIds?: readonly string[];
}): WithdrawalCascadeResult {
  const revokedSources = new Set(input.revokedSourceIds);
  const revokedRevs = new Set(input.revokedRevisionHashes ?? []);

  const invalidatedSectionIds: string[] = [];
  const retainedSectionIds: string[] = [];

  for (const section of input.sections) {
    const supportGroups = section.supportGroups ?? [];
    const hasLiveSupportGroup = supportGroups.some((group) => {
      if (group.length === 0) return false;
      return !group.some(
        (dep) => revokedSources.has(dep.sourceId) || revokedRevs.has(dep.revisionHash),
      );
    });

    if (hasLiveSupportGroup) {
      retainedSectionIds.push(section.sectionId);
    } else {
      invalidatedSectionIds.push(section.sectionId);
    }
  }

  const cacheKeySet = new Set<string>();
  for (const sourceId of revokedSources) {
    const keys = input.cacheKeysBySource?.[sourceId] ?? [];
    for (const key of keys) cacheKeySet.add(key);
  }
  const invalidatedCacheKeys = [...cacheKeySet].sort();

  const revokedRetryBlocked = (input.attemptedRetrySourceIds ?? []).some((id) =>
    revokedSources.has(id),
  );

  return {
    schema: P77_WITHDRAWAL_CASCADE_SCHEMA,
    invalidatedSectionIds: [...new Set(invalidatedSectionIds)].sort(),
    retainedSectionIds: [...new Set(retainedSectionIds)].sort(),
    invalidatedCacheKeys,
    revokedRetryBlocked,
  };
}
