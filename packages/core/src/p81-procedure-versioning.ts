export const P81_VERSIONING_SCHEMA = 'cortex/p81-procedure-versioning@1' as const;

export interface ProcedureRevisionRecord {
  procedureId: string;
  version: number;
  contentDigest: string;
  parentVersion: number | null;
  supportBasisIds: readonly string[];
}

export interface ProcedureExposureBinding {
  schema: typeof P81_VERSIONING_SCHEMA;
  exposureId: string;
  procedureId: string;
  version: number;
  contentDigest: string;
  supportBasisIds: string[];
  outcome: 'success' | 'failure' | 'harm';
}

export interface VersionLineageAudit {
  schema: typeof P81_VERSIONING_SCHEMA;
  procedureId: string;
  targetVersion: number;
  currentVersionExposureCount: number;
  obsoleteExposureCount: number;
  inheritedFromObsoleteBlocked: boolean;
  currentSuccessRate: number | null;
}

export function bindExposureToProcedureVersion(input: {
  exposureId: string;
  revision: ProcedureRevisionRecord;
  outcome: 'success' | 'failure' | 'harm';
}): ProcedureExposureBinding {
  const { exposureId, revision, outcome } = input;
  return {
    schema: P81_VERSIONING_SCHEMA,
    exposureId,
    procedureId: revision.procedureId,
    version: revision.version,
    contentDigest: revision.contentDigest,
    supportBasisIds: [...revision.supportBasisIds],
    outcome,
  };
}

export function auditSuccessorEfficacyInheritance(
  exposures: readonly ProcedureExposureBinding[],
  currentRevision: ProcedureRevisionRecord,
): VersionLineageAudit {
  let currentVersionExposureCount = 0;
  let currentVersionSuccessCount = 0;
  let obsoleteExposureCount = 0;

  for (const exposure of exposures) {
    if (exposure.procedureId !== currentRevision.procedureId) continue;

    const matchesVersion = exposure.version === currentRevision.version;
    const matchesDigest = exposure.contentDigest === currentRevision.contentDigest;

    if (matchesVersion && matchesDigest) {
      currentVersionExposureCount += 1;
      if (exposure.outcome === 'success') {
        currentVersionSuccessCount += 1;
      }
    } else {
      obsoleteExposureCount += 1;
    }
  }

  return {
    schema: P81_VERSIONING_SCHEMA,
    procedureId: currentRevision.procedureId,
    targetVersion: currentRevision.version,
    currentVersionExposureCount,
    obsoleteExposureCount,
    inheritedFromObsoleteBlocked: obsoleteExposureCount > 0,
    currentSuccessRate:
      currentVersionExposureCount === 0
        ? null
        : currentVersionSuccessCount / currentVersionExposureCount,
  };
}
