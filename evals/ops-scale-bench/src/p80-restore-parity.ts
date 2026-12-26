/**
 * Restore parity audit for backup/reopen verification
 * (`cortex/p80-restore-parity@1`).
 *
 * Pure and deterministic: compares store visibility snapshots and
 * recovery-health observations without clock, I/O or network access.
 */

export const P80_RESTORE_PARITY_SCHEMA = "cortex/p80-restore-parity@1" as const;

export interface StoreVisibilitySnapshot {
  auditChainHead: string;
  visibleIdsByScope: Readonly<Record<string, readonly string[]>>;
  recallTopIdsByQuery: Readonly<Record<string, readonly string[]>>;
}

export interface RestoreParityReport {
  schema: typeof P80_RESTORE_PARITY_SCHEMA;
  valid: boolean;
  auditChainMatch: boolean;
  visibilityParityRate: number;
  recallParityRate: number;
  readWritesDetected: boolean;
  orphanProcessesDetected: boolean;
  forgottenResurrectionDetected: boolean;
  reasons: string[];
}

function unionKeys(
  left: Readonly<Record<string, readonly string[]>>,
  right: Readonly<Record<string, readonly string[]>>,
): string[] {
  return Array.from(new Set([...Object.keys(left), ...Object.keys(right)])).sort();
}

function listsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sortedCopy(ids: readonly string[] | undefined): string[] {
  return ids ? [...ids].sort() : [];
}

function orderedCopy(ids: readonly string[] | undefined): string[] {
  return ids ? [...ids] : [];
}

export function verifyBackupRestoreParity(input: {
  before: StoreVisibilitySnapshot;
  after: StoreVisibilitySnapshot;
  readTotalChangesDelta: number;
  orphanProcessesCount: number;
  forgottenValuesPresent: readonly string[];
}): RestoreParityReport {
  const { before, after, readTotalChangesDelta, orphanProcessesCount, forgottenValuesPresent } =
    input;
  const reasons: string[] = [];

  const auditChainMatch =
    before.auditChainHead === after.auditChainHead && Boolean(before.auditChainHead);
  if (!auditChainMatch) {
    reasons.push("audit chain head mismatch or empty");
  }

  const scopeKeys = unionKeys(before.visibleIdsByScope, after.visibleIdsByScope);
  let matchingScopes = 0;
  for (const scope of scopeKeys) {
    const beforeIds = sortedCopy(before.visibleIdsByScope[scope]);
    const afterIds = sortedCopy(after.visibleIdsByScope[scope]);
    if (listsEqual(beforeIds, afterIds)) {
      matchingScopes += 1;
    } else {
      reasons.push(`visibility mismatch for scope ${scope}`);
    }
  }
  const visibilityParityRate = scopeKeys.length === 0 ? 1 : matchingScopes / scopeKeys.length;
  if (visibilityParityRate !== 1) {
    reasons.push(`visibility parity ${visibilityParityRate}`);
  }

  const queryKeys = unionKeys(before.recallTopIdsByQuery, after.recallTopIdsByQuery);
  let matchingQueries = 0;
  for (const query of queryKeys) {
    const beforeIds = orderedCopy(before.recallTopIdsByQuery[query]);
    const afterIds = orderedCopy(after.recallTopIdsByQuery[query]);
    if (listsEqual(beforeIds, afterIds)) {
      matchingQueries += 1;
    } else {
      reasons.push(`recall mismatch for query ${query}`);
    }
  }
  const recallParityRate = queryKeys.length === 0 ? 1 : matchingQueries / queryKeys.length;
  if (recallParityRate !== 1) {
    reasons.push(`recall parity ${recallParityRate}`);
  }

  const readWritesDetected = readTotalChangesDelta > 0;
  if (readWritesDetected) {
    reasons.push(`read wrote to store (total_changes delta ${readTotalChangesDelta})`);
  }

  const orphanProcessesDetected = orphanProcessesCount > 0;
  if (orphanProcessesDetected) {
    reasons.push(`orphan processes detected (${orphanProcessesCount})`);
  }

  const forgottenResurrectionDetected = forgottenValuesPresent.length > 0;
  if (forgottenResurrectionDetected) {
    reasons.push(`forgotten values resurrected (${forgottenValuesPresent.length})`);
  }

  const valid =
    auditChainMatch &&
    visibilityParityRate === 1 &&
    recallParityRate === 1 &&
    !readWritesDetected &&
    !orphanProcessesDetected &&
    !forgottenResurrectionDetected;

  return {
    schema: P80_RESTORE_PARITY_SCHEMA,
    valid,
    auditChainMatch,
    visibilityParityRate,
    recallParityRate,
    readWritesDetected,
    orphanProcessesDetected,
    forgottenResurrectionDetected,
    reasons,
  };
}
