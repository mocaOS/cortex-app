/**
 * Build identity reconciliation (`cortex/p82-build-identity@1`).
 *
 * Pure and offline: reconciles the five reference digests (B0, B1, S72, S0,
 * CANDIDATE) against expected tree hashes, verifies every entry is
 * origin-isolated and resolves inside its expected root, and checks that a
 * patch replay is deterministic and lands on the expected target tree.
 */

export const P82_BUILD_IDENTITY_SCHEMA = 'cortex/p82-build-identity@1' as const;

export type ReferenceId = 'B0' | 'B1' | 'S72' | 'S0' | 'CANDIDATE';

export interface ReferenceDigestEntry {
  ref: ReferenceId;
  commit: string;
  tree: string;
  originIsolated: boolean;
  resolvedEntryPath: string;
  expectedRoot: string;
}

export interface BuildIdentityAudit {
  schema: typeof P82_BUILD_IDENTITY_SCHEMA;
  valid: boolean;
  reconciledCount: number;
  crossRootLeakDetected: boolean;
  digestMismatchDetected: boolean;
  reasons: string[];
}

const REQUIRED_REFS: readonly ReferenceId[] = [
  'B0',
  'B1',
  'S72',
  'S0',
  'CANDIDATE',
];

export function reconcileFiveReferenceDigests(
  entries: readonly ReferenceDigestEntry[],
  expectedTrees: Readonly<Record<string, string>>,
): BuildIdentityAudit {
  const reasons: string[] = [];
  let crossRootLeakDetected = false;
  let digestMismatchDetected = false;

  const entriesByRef = new Map<string, ReferenceDigestEntry[]>();

  for (const entry of entries) {
    const existing = entriesByRef.get(entry.ref);
    if (existing) {
      existing.push(entry);
    } else {
      entriesByRef.set(entry.ref, [entry]);
    }

    if (!REQUIRED_REFS.includes(entry.ref)) {
      reasons.push(`unexpected reference: ${String(entry.ref)}`);
    }

    if (entry.originIsolated !== true) {
      crossRootLeakDetected = true;
      reasons.push(`reference ${entry.ref} is not origin-isolated`);
    }

    const { expectedRoot, resolvedEntryPath } = entry;
    if (
      expectedRoot.length === 0 ||
      resolvedEntryPath.length === 0 ||
      !resolvedEntryPath.startsWith(expectedRoot)
    ) {
      crossRootLeakDetected = true;
      reasons.push(
        `reference ${entry.ref} resolved entry path "${resolvedEntryPath}" escapes expected root "${expectedRoot}"`,
      );
    }

    const expectedTree = expectedTrees[entry.ref];
    if (expectedTree === undefined || entry.tree !== expectedTree) {
      digestMismatchDetected = true;
      reasons.push(
        `reference ${entry.ref} tree digest mismatch: observed "${entry.tree}" expected "${expectedTree ?? '<missing>'}"`,
      );
    }
  }

  let reconciledCount = 0;

  for (const ref of REQUIRED_REFS) {
    const forRef = entriesByRef.get(ref) ?? [];
    if (forRef.length === 0) {
      reasons.push(`missing required reference: ${ref}`);
      continue;
    }
    if (forRef.length > 1) {
      reasons.push(`duplicate reference entries for: ${ref}`);
      continue;
    }

    const entry = forRef[0];
    if (entry === undefined) {
      reasons.push(`missing required reference: ${ref}`);
      continue;
    }

    const isolatedOk = entry.originIsolated === true;
    const rootOk =
      entry.expectedRoot.length > 0 &&
      entry.resolvedEntryPath.length > 0 &&
      entry.resolvedEntryPath.startsWith(entry.expectedRoot);
    const expectedTree = expectedTrees[ref];
    const digestOk =
      expectedTree !== undefined && entry.tree === expectedTree;

    if (isolatedOk && rootOk && digestOk) {
      reconciledCount += 1;
    }
  }

  const valid =
    reconciledCount === 5 &&
    !crossRootLeakDetected &&
    !digestMismatchDetected &&
    reasons.length === 0;

  return {
    schema: P82_BUILD_IDENTITY_SCHEMA,
    valid,
    reconciledCount,
    crossRootLeakDetected,
    digestMismatchDetected,
    reasons,
  };
}

export function verifyDeterministicPatchReplay(input: {
  baseTree: string;
  replayTreeRun1: string;
  replayTreeRun2: string;
  expectedTargetTree: string;
}): { deterministic: boolean; matchesTarget: boolean; reasons: string[] } {
  const { baseTree, replayTreeRun1, replayTreeRun2, expectedTargetTree } = input;
  const reasons: string[] = [];

  if (baseTree.length === 0) {
    reasons.push('base tree is missing');
  }

  const deterministic =
    Boolean(replayTreeRun1) && replayTreeRun1 === replayTreeRun2;

  if (!replayTreeRun1) {
    reasons.push('replay tree run 1 is missing');
  } else if (replayTreeRun1 !== replayTreeRun2) {
    reasons.push(
      `non-deterministic replay: run 1 tree "${replayTreeRun1}" differs from run 2 tree "${replayTreeRun2}"`,
    );
  }

  const matchesTarget =
    deterministic && replayTreeRun1 === expectedTargetTree;

  if (deterministic && !matchesTarget) {
    reasons.push(
      `replayed tree "${replayTreeRun1}" does not match expected target tree "${expectedTargetTree}"`,
    );
  }

  return { deterministic, matchesTarget, reasons };
}
