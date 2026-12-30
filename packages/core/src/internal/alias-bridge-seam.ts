/**
 * Strictly internal alias-bridge seam.
 *
 * Pure synchronous normalization, same-scope matching and expansion scoring
 * helpers for the recall alias bridge. No SQL, gateway, cache, clock, async or
 * I/O dependencies; callers own reads, liveness lookups and response shaping.
 */

import { normalizeValueText } from "../crypto.ts";
import {
  resolveScopedAliasBridge,
  type AliasBridge,
  type AliasBridgeLifecycle,
  type ScopedAliasResolution,
} from "../p60-alias-resolution.ts";

export const ALIAS_BRIDGE_MIN_SURFACE_LENGTH = 2;
export const ALIAS_BRIDGE_MIN_TERM_LENGTH = 2;
export const ALIAS_BRIDGE_DIRECT_ITEM_SCORE = 0.95;
export const ALIAS_BRIDGE_EXPANSION_ITEM_SCORE = 0.9;
export const ALIAS_BRIDGE_EXTRA_RECORD_LIMIT = 8;

export interface AliasBridgeClockInput {
  asOfValid?: unknown;
  asOfRecorded?: unknown;
  now: number;
}

export function resolveAliasBridgeClock(input: AliasBridgeClockInput): number {
  if (typeof input.asOfValid === "number" && Number.isFinite(input.asOfValid)) {
    return input.asOfValid;
  }
  if (
    typeof input.asOfRecorded === "number" &&
    Number.isFinite(input.asOfRecorded)
  ) {
    return input.asOfRecorded;
  }
  return input.now;
}

export interface AliasBridgeTimeRecordLike {
  validAt?: number;
}

export function isAliasBridgeRecordWithinAsOfValid(
  record: AliasBridgeTimeRecordLike,
  asOfValid: unknown,
): boolean {
  return !(
    record.validAt !== undefined &&
    typeof asOfValid === "number" &&
    Number.isFinite(asOfValid) &&
    record.validAt > asOfValid
  );
}

export interface BridgeEntityRowLike {
  id: string;
  name: string;
  aliases_json: string | null;
  source_evidence_ids_json: string | null;
}

export interface BridgeAliasRowLike {
  entity_id: string;
  alias_display: string | null;
  normalized_alias: string;
}

export interface NormalizedBridgeEntity {
  id: string;
  name: string;
  aliases: string[];
  sourceEvidenceIds: string[];
}

export function parseAliasJsonList(raw: string | null): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const aliases: string[] = [];
  for (const alias of parsed) {
    if (
      typeof alias === "string" &&
      alias.trim().length > 0 &&
      !aliases.includes(alias.trim())
    ) {
      aliases.push(alias.trim());
    }
  }
  return aliases;
}

export function parseSourceEvidenceIdsJson(raw: string | null): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const ids: string[] = [];
  for (const entry of parsed) {
    if (typeof entry === "string" && entry.length > 0) ids.push(entry);
  }
  return ids;
}

export function buildAliasDisplayMap(
  aliasRows: readonly BridgeAliasRowLike[],
): Map<string, string[]> {
  const aliasById = new Map<string, string[]>();
  for (const row of aliasRows) {
    const list = aliasById.get(row.entity_id) ?? [];
    const display =
      typeof row.alias_display === "string" &&
      row.alias_display.trim().length > 0
        ? row.alias_display.trim()
        : row.normalized_alias;
    if (!list.includes(display)) list.push(display);
    aliasById.set(row.entity_id, list);
  }
  return aliasById;
}

export function normalizeBridgeEntityRows(
  rows: readonly BridgeEntityRowLike[],
  aliasRows: readonly BridgeAliasRowLike[],
  onSourceEvidenceId?: (id: string) => void,
): NormalizedBridgeEntity[] {
  const aliasById = buildAliasDisplayMap(aliasRows);
  const entities: NormalizedBridgeEntity[] = [];
  for (const row of rows) {
    const aliases = parseAliasJsonList(row.aliases_json);
    for (const alias of aliasById.get(row.id) ?? []) {
      if (!aliases.includes(alias)) aliases.push(alias);
    }
    if (aliases.length === 0) aliases.push(row.name);
    const sourceIds = parseSourceEvidenceIdsJson(row.source_evidence_ids_json);
    if (sourceIds.length === 0) continue;
    for (const sourceId of sourceIds) onSourceEvidenceId?.(sourceId);
    entities.push({
      id: row.id,
      name: row.name,
      aliases: [...new Set([row.name, ...aliases])],
      sourceEvidenceIds: sourceIds,
    });
  }
  return entities;
}

export interface AliasBridgeEvidenceMetaLike {
  content_hash?: unknown;
  valid_at?: unknown;
}

export interface BuildScopedAliasBridgesInput {
  scopeId: string;
  entities: readonly NormalizedBridgeEntity[];
  lookupEvidenceRow: (
    evidenceId: string,
  ) => AliasBridgeEvidenceMetaLike | undefined;
}

export function buildScopedAliasBridges(
  input: BuildScopedAliasBridgesInput,
): AliasBridge[] {
  const { scopeId } = input;
  const bridges: AliasBridge[] = [];
  for (const entity of input.entities) {
    const evidenceId = entity.sourceEvidenceIds[0]!;
    let row: AliasBridgeEvidenceMetaLike | undefined;
    try {
      row = input.lookupEvidenceRow(evidenceId);
    } catch {
      row = undefined;
    }
    for (const alias of entity.aliases) {
      bridges.push({
        id: `alias:${scopeId}:${normalizeValueText(alias)}:${entity.id}:${evidenceId}`,
        scopeId,
        canonicalScopeId: scopeId,
        alias,
        canonicalId: entity.id,
        canonicalName: entity.name,
        evidenceId,
        evidenceScopeId: scopeId,
        ...(row?.content_hash
          ? { evidenceRevision: row.content_hash as string }
          : {}),
        ...(typeof row?.valid_at === "number" && Number.isFinite(row.valid_at)
          ? { validFrom: row.valid_at }
          : {}),
        lifecycle: "active" as AliasBridgeLifecycle,
      });
    }
  }
  return bridges;
}

export interface AmbiguityEntityRowLike {
  id: string;
  name: string;
  aliases_json: string | null;
  source_evidence_ids_json: string | null;
}

export interface AmbiguityAliasRowLike {
  normalized_alias: string;
  entity_id: string;
  name: string;
}

export interface AliasOwnerObservation {
  normalized: string;
  surface: string;
  entityId: string;
  entityName: string;
}

export function noteAliasOwner(
  owners: Map<string, Map<string, string>>,
  surface: string,
  entityId: string,
  entityName: string,
): void {
  const normalized = normalizeValueText(surface);
  if (normalized.length < 2) return;
  let bucket = owners.get(normalized);
  if (!bucket) {
    bucket = new Map<string, string>();
    owners.set(normalized, bucket);
  }
  if (!bucket.has(entityId)) bucket.set(entityId, entityName);
}

export function collectAliasOwners(
  entityRows: readonly AmbiguityEntityRowLike[],
  aliasRows: readonly AmbiguityAliasRowLike[],
  isLiveEvidenceId: (id: string) => boolean,
): Map<string, Map<string, string>> {
  const owners = new Map<string, Map<string, string>>();
  for (const row of entityRows) {
    if (row.source_evidence_ids_json) {
      const roots = parseSourceEvidenceIdsJson(row.source_evidence_ids_json);
      if (roots.every((id) => !isLiveEvidenceId(id))) continue;
    }
    if (!/\s/u.test(normalizeValueText(row.name))) {
      noteAliasOwner(owners, row.name, row.id, row.name);
    }
    if (row.aliases_json) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.aliases_json) as unknown;
      } catch {
        parsed = undefined;
      }
      if (Array.isArray(parsed)) {
        for (const alias of parsed) {
          if (typeof alias === "string" && !/\s/u.test(normalizeValueText(alias))) {
            noteAliasOwner(owners, alias, row.id, row.name);
          }
        }
      }
    }
  }
  for (const row of aliasRows) {
    if (!/\s/u.test(row.normalized_alias)) {
      noteAliasOwner(owners, row.normalized_alias, row.entity_id, row.name);
    }
  }
  return owners;
}

export interface AmbiguousAliasToken {
  token: string;
  owners: ReadonlyMap<string, string>;
  names: string[];
}

export function findAmbiguousAliasToken(
  queryTokens: readonly string[],
  owners: ReadonlyMap<string, ReadonlyMap<string, string>>,
): AmbiguousAliasToken | undefined {
  for (const token of queryTokens) {
    if (token.length < 2) continue;
    const bucket = owners.get(token);
    if (bucket !== undefined && bucket.size >= 2) {
      const values = [...bucket.values()];
      const distinctNames = new Set(
        values.map((name) => name.trim().toLowerCase()),
      );
      if (distinctNames.size < 2) continue;
      return { token, owners: bucket, names: values.sort() };
    }
  }
  return undefined;
}

export function escapeAliasBridgeSurface(alias: string): string {
  return alias
    .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
    .replace(/\s+/gu, "\\s+");
}

export function matchAliasBridgeSurface(
  query: string,
  alias: string,
): string | null {
  const escaped = escapeAliasBridgeSurface(alias);
  try {
    const match = query.match(
      new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu"),
    );
    return match ? (match[0] ?? null) : null;
  } catch {
    return null;
  }
}

export interface AliasBridgeSurfaceMatch {
  surface: string;
  surfaceKey: string;
  resolution: ScopedAliasResolution;
}

export interface MatchScopedAliasBridgesInput {
  query: string;
  scopeId: string;
  bridges: readonly AliasBridge[];
  clock: number;
  liveEvidenceIds?: ReadonlySet<string>;
}

export function matchScopedAliasBridges(
  input: MatchScopedAliasBridgesInput,
): AliasBridgeSurfaceMatch[] {
  const matches: AliasBridgeSurfaceMatch[] = [];
  const seenSurfaceKeys = new Set<string>();
  for (const bridge of input.bridges) {
    if (bridge.scopeId !== input.scopeId) continue;
    const alias = bridge.alias.trim();
    if (alias.length < ALIAS_BRIDGE_MIN_SURFACE_LENGTH) continue;
    const key = normalizeValueText(alias);
    if (seenSurfaceKeys.has(key)) continue;
    const surface = matchAliasBridgeSurface(input.query, alias);
    if (surface === null) continue;
    seenSurfaceKeys.add(key);
    const resolution = resolveScopedAliasBridge({
      surface,
      scopeId: input.scopeId,
      bridges: input.bridges,
      clock: input.clock,
      ...(input.liveEvidenceIds !== undefined
        ? { liveEvidenceIds: input.liveEvidenceIds }
        : {}),
    });
    if (resolution.outcome !== "unresolved") {
      matches.push({ surface, surfaceKey: key, resolution });
    }
  }
  return matches;
}

export interface AliasBridgeClarificationCandidate {
  id: string;
  kind: "attribute";
  label: string;
  entity?: string;
  scopeId: string;
  evidenceIds: string[];
  quote: string;
}

export interface AliasBridgeClarificationPayload {
  ambiguousTerms: string[];
  candidateInterpretations: AliasBridgeClarificationCandidate[];
  question: string | undefined;
}

export function buildAliasBridgeClarification(
  resolution: ScopedAliasResolution,
  scopeId: string,
): AliasBridgeClarificationPayload {
  return {
    ambiguousTerms: [resolution.aliasSurface],
    candidateInterpretations: resolution.candidates.map((candidate) => ({
      id: `entity:${candidate.canonicalId}`,
      kind: "attribute" as const,
      label: candidate.canonicalName ?? candidate.canonicalId,
      ...(candidate.canonicalName !== undefined
        ? { entity: candidate.canonicalName }
        : {}),
      scopeId,
      evidenceIds: candidate.bridgeEvidence.map((ref) => ref.evidenceId),
      quote: candidate.canonicalName ?? candidate.canonicalId,
    })),
    question: resolution.clarificationQuestion,
  };
}

export interface AliasBridgeResolutionEntry {
  surface: string;
  resolution: ScopedAliasResolution;
}

export function collectAliasBridgeExpansionTerms(
  expanded: readonly AliasBridgeResolutionEntry[],
  normalizedEntities: readonly NormalizedBridgeEntity[],
): string[] {
  const canonicalIds = new Set(
    expanded
      .map((entry) => entry.resolution.canonicalId)
      .filter((id): id is string => typeof id === "string"),
  );
  const terms = new Set<string>();
  for (const entry of expanded) {
    if (entry.resolution.canonicalName) {
      terms.add(entry.resolution.canonicalName.toLowerCase());
    }
  }
  for (const entity of normalizedEntities) {
    if (!canonicalIds.has(entity.id)) continue;
    if (entity.name) terms.add(entity.name.toLowerCase());
    for (const alias of entity.aliases) terms.add(alias.toLowerCase());
  }
  return [...terms].filter((term) => term.length >= ALIAS_BRIDGE_MIN_TERM_LENGTH);
}

export function aliasBridgeExpansionLikePatterns(
  terms: readonly string[],
): string[] {
  return terms.map((term) => `%${term.replace(/[%_\\]/gu, "\\$&")}%`);
}

export interface AliasExpansionRecordLike {
  id: string;
  validAt?: number;
  content?: string | null;
}

export function selectAliasBridgeExpansionRecords<
  T extends AliasExpansionRecordLike,
>(
  records: readonly T[],
  itemIds: ReadonlySet<string>,
  terms: readonly string[],
  asOfValid: unknown,
  limit: number = ALIAS_BRIDGE_EXTRA_RECORD_LIMIT,
): T[] {
  return records
    .filter((record) => {
      if (itemIds.has(record.id)) return false;
      if (!isAliasBridgeRecordWithinAsOfValid(record, asOfValid)) return false;
      const content = (record.content ?? "").toLowerCase();
      return terms.some((term) => content.includes(term));
    })
    .slice(0, limit);
}

export function aliasBridgeExpansionScore(
  kind: "bridge-root" | "content-expansion",
): number {
  return kind === "bridge-root"
    ? ALIAS_BRIDGE_DIRECT_ITEM_SCORE
    : ALIAS_BRIDGE_EXPANSION_ITEM_SCORE;
}

export interface AliasBridgeResolutionSummary {
  originalSpelling: string;
  aliasSurface: string;
  canonicalId?: string;
  canonicalName?: string;
  scopeId: string;
  bridgeEvidence: ScopedAliasResolution["bridgeEvidence"];
}

export function buildAliasBridgeResolutionSummaries(
  expanded: readonly AliasBridgeResolutionEntry[],
  scopeId: string,
): AliasBridgeResolutionSummary[] {
  return expanded.map((entry) => ({
    originalSpelling: entry.resolution.originalSpelling,
    aliasSurface: entry.resolution.aliasSurface,
    canonicalId: entry.resolution.canonicalId,
    ...(entry.resolution.canonicalName !== undefined
      ? { canonicalName: entry.resolution.canonicalName }
      : {}),
    scopeId,
    bridgeEvidence: entry.resolution.bridgeEvidence,
  }));
}
