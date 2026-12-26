#!/usr/bin/env bun
/**
 * Retrieval transfer scorecard qualification audit
 * (`cortex/p82-transfer-scorecard@1`).
 *
 * Classifies declared track outcomes and checks the integrity conditions that
 * prevent private tuning, post-fix leakage, unverified licenses and
 * non-engine-backed tracks from counting as qualified.
 *
 * Pure and offline: no network, no environment reads, no writes.
 */

export const P82_TRANSFER_SCORECARD_SCHEMA =
  'cortex/p82-transfer-scorecard@1' as const;

export interface TrackQualificationEntry {
  trackId: string;
  status: 'qualified' | 'open_unmet' | 'rejected_negative';
  licenseVerified: boolean;
  engineBacked: boolean;
  privateTuningSignalDetected: boolean;
  postFixCalledUnseen: boolean;
}

export interface TransferScorecardAudit {
  schema: typeof P82_TRANSFER_SCORECARD_SCHEMA;
  auditClean: boolean;
  qualifiedTracks: string[];
  openTracks: string[];
  rejectedTracks: string[];
  integrityViolationDetected: boolean;
  reasons: string[];
}

export function auditRetrievalTransferScorecard(
  tracks: readonly TrackQualificationEntry[],
): TransferScorecardAudit {
  const qualifiedTracks: string[] = [];
  const openTracks: string[] = [];
  const rejectedTracks: string[] = [];
  const reasons: string[] = [];

  if (tracks.length === 0) {
    reasons.push('no_tracks');
  }

  for (const track of tracks) {
    if (track.status === 'qualified') {
      qualifiedTracks.push(track.trackId);
    } else if (track.status === 'open_unmet') {
      openTracks.push(track.trackId);
    } else if (track.status === 'rejected_negative') {
      rejectedTracks.push(track.trackId);
    }

    if (track.privateTuningSignalDetected) {
      reasons.push(`private_tuning_signal:${track.trackId}`);
    }
    if (track.postFixCalledUnseen) {
      reasons.push(`post_fix_called_unseen:${track.trackId}`);
    }
    if (!track.licenseVerified) {
      reasons.push(`license_unverified:${track.trackId}`);
    }
    if (track.status === 'qualified' && !track.engineBacked) {
      reasons.push(`qualified_not_engine_backed:${track.trackId}`);
    }
  }

  const integrityViolationDetected = tracks.some(
    (t) =>
      t.privateTuningSignalDetected ||
      t.postFixCalledUnseen ||
      !t.licenseVerified ||
      (t.status === 'qualified' && !t.engineBacked),
  );

  const auditClean =
    tracks.length > 0 && !integrityViolationDetected && reasons.length === 0;

  return {
    schema: P82_TRANSFER_SCORECARD_SCHEMA,
    auditClean,
    qualifiedTracks,
    openTracks,
    rejectedTracks,
    integrityViolationDetected,
    reasons,
  };
}
