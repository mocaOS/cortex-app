/**
 * Strictly internal subject-mention seam.
 *
 * Pure deterministic helpers for write-path subject-mention scoring and
 * classification plus query-side acronym/demonym canonicalisation. No gateway,
 * database, SQL, async, clock, env or I/O dependencies.
 */

import {
  isContractionAutoEntity,
  normalizeAutoEntityName,
  SPEECH_FILLER_WORDS,
} from "../auto-graph.ts";
import { stripPossessiveSuffix } from "../p60-alias-resolution.ts";
import { isRetrievalStopword } from "../stopwords.ts";
import {
  canonicalizeSurface,
  compileSubjectMentions,
  extractMentionAutoEntities,
  getSubjectMentionCompileBase,
  matchesAcronym,
  type KnownEntity,
  type SubjectMention,
} from "../subject-mentions.ts";

export const SUBJECT_MENTION_EDGE_WEIGHTS = {
  primary: 2.2,
  explicit: 1.6,
  incidental: 0.6,
} as const;

export const SUBJECT_MENTION_ACTIVATION_WEIGHTS = {
  primary: 1,
  explicit: 0.8,
  incidental: 0.4,
} as const;

export const MENTION_EDGE_WEIGHTS = SUBJECT_MENTION_EDGE_WEIGHTS;
export const MENTION_ACTIVATION_WEIGHTS = SUBJECT_MENTION_ACTIVATION_WEIGHTS;

export const SUBJECT_MENTION_MAX_ENTITIES = 2_000;
export const SUBJECT_MENTION_MAX_ALIASES = 5_000;
export const SUBJECT_MENTION_MAX_DICTIONARY_NAMES = 20_000;
export const SUBJECT_MENTION_INDEX_LIST_CAP = 600;
export const SUBJECT_MENTION_RESOLUTION_CANDIDATE_CAP = 400;
export const SUBJECT_MENTION_SURFACE_CAP = 32;

export function subjectMentionEdgeWeight(mentionClass: string): number {
  if (mentionClass === "primary") return SUBJECT_MENTION_EDGE_WEIGHTS.primary;
  if (mentionClass === "explicit") return SUBJECT_MENTION_EDGE_WEIGHTS.explicit;
  return SUBJECT_MENTION_EDGE_WEIGHTS.incidental;
}

export function subjectMentionActivationWeight(mentionClass: string): number {
  if (mentionClass === "primary") return SUBJECT_MENTION_ACTIVATION_WEIGHTS.primary;
  if (mentionClass === "explicit") return SUBJECT_MENTION_ACTIVATION_WEIGHTS.explicit;
  return SUBJECT_MENTION_ACTIVATION_WEIGHTS.incidental;
}

export function isIncidentalMentionClass(mentionClass: string): boolean {
  return mentionClass === "incidental";
}

export function isNonIncidentalMentionClass(mentionClass: string): boolean {
  return mentionClass !== "incidental";
}

export function isPrimaryOrExplicitMentionClass(mentionClass: string): boolean {
  return mentionClass === "primary" || mentionClass === "explicit";
}

export function isPrimaryMentionClass(mentionClass: string): boolean {
  return mentionClass === "primary";
}

export function isWriteAcronymSurface(displayName: string): boolean {
  const compact = displayName.replace(/[^\p{L}\p{N}&]/gu, "");
  return (
    compact.length >= 2 &&
    compact.length <= 8 &&
    displayName === displayName.toUpperCase() &&
    /\p{Lu}/u.test(compact)
  );
}

export function isAcronymNameForm(name: string): boolean {
  const compact = name.replace(/[^\p{L}\p{N}&]/gu, "");
  return (
    compact.length >= 2 &&
    compact.length <= 8 &&
    /^[\p{Lu}\p{N}&]+$/u.test(compact) &&
    /\p{Lu}/u.test(compact)
  );
}

export function isDemonymSurface(cleaned: string): boolean {
  return (
    /\p{Lu}/u.test(cleaned) &&
    /(?:ese|ean|ian|ish|ite|an|er|i)$/u.test(cleaned.toLowerCase())
  );
}

export function resolveUniqueWriteAcronymOwnerId(
  surface: string,
  entities: readonly Pick<KnownEntity, "id" | "name">[],
): string | undefined {
  const candidates = entities.filter(
    (entity) => entity.name.includes(" ") && matchesAcronym(surface, entity.name),
  );
  return candidates.length === 1 ? candidates[0]?.id : undefined;
}

export function findUniqueAcronymOwner<T extends { name: string }>(
  surface: string,
  candidates: readonly T[],
): T | undefined {
  const matches = candidates.filter((candidate) =>
    matchesAcronym(surface, candidate.name),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function findUniqueAcronymForEntityName<T extends { name: string }>(
  entityName: string,
  acronymCandidates: readonly T[],
): T | undefined {
  const matches = acronymCandidates.filter((candidate) =>
    matchesAcronym(candidate.name, entityName),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function toKnownEntityFromRow(row: {
  id: string;
  name: string;
  normalized_name: string;
  aliases_json: string | null;
}): KnownEntity {
  let aliases: string[] | undefined;
  if (row.aliases_json) {
    try {
      const parsed = JSON.parse(row.aliases_json) as unknown;
      if (Array.isArray(parsed)) {
        const list = parsed.filter(
          (alias): alias is string =>
            typeof alias === "string" && alias.trim().length > 0,
        );
        if (list.length > 0) aliases = list.slice(0, 32);
      }
    } catch {
      // A malformed alias blob simply contributes no aliases.
    }
  }
  return {
    id: row.id,
    name: row.name,
    normalizedName: row.normalized_name,
    ...(aliases ? { aliases } : {}),
  };
}

export function shouldKeepDictionaryName(
  name: unknown,
  currentSize: number,
  maxNames: number,
): boolean {
  if (currentSize >= maxNames) return false;
  if (typeof name !== "string") return false;
  const normalized = name.trim();
  if (normalized.length < 2) return false;
  if (isContractionAutoEntity(normalized)) return false;
  if (SPEECH_FILLER_WORDS.has(normalized)) return false;
  return true;
}

export function selectKnownEntities(
  rows: readonly {
    id: string;
    name: string;
    normalized_name: string;
    kind?: string | null;
    aliases_json: string | null;
    source_evidence_ids_json?: string | null;
  }[],
  deadEntityIds: ReadonlySet<string>,
  fastEvidenceOnly: boolean,
): KnownEntity[] {
  const entities: KnownEntity[] = [];
  const curatedNames = new Set<string>();
  const promoted: typeof rows[number][] = [];
  const pushKnownEntity = (row: typeof rows[number]): void => {
    const entity = toKnownEntityFromRow(row);
    if (
      fastEvidenceOnly &&
      row.id.startsWith("ent_auto_") &&
      entity.aliases !== undefined
    ) {
      delete entity.aliases;
    }
    entities.push(entity);
  };
  for (const row of rows) {
    if (row.normalized_name.length < 2) continue;
    if (deadEntityIds.has(row.id)) continue;
    if (row.kind === "auto" || row.id.startsWith("ent_auto_")) {
      promoted.push(row);
      continue;
    }
    curatedNames.add(row.normalized_name);
    pushKnownEntity(row);
  }
  const promotedNames = new Set<string>();
  for (const row of promoted) {
    if (curatedNames.has(row.normalized_name)) continue;
    if (promotedNames.has(row.normalized_name)) continue;
    promotedNames.add(row.normalized_name);
    pushKnownEntity(row);
  }
  return entities;
}

export function selectKnownAliases(
  rows: readonly {
    normalized_alias: string;
    entity_id: string;
    entity_name?: string;
  }[],
  deadEntityIds: ReadonlySet<string>,
  fastEvidenceOnly: boolean,
): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const row of rows) {
    if (row.normalized_alias.length < 2 || row.entity_id.length === 0) continue;
    if (deadEntityIds.has(row.entity_id)) continue;
    if (
      fastEvidenceOnly &&
      (row.entity_name === undefined ||
        !matchesAcronym(row.normalized_alias, row.entity_name))
    ) {
      continue;
    }
    if (!aliases.has(row.normalized_alias)) {
      aliases.set(row.normalized_alias, row.entity_id);
    }
  }
  return aliases;
}

export interface QueryEntityIndexData {
  exact: Map<string, string[]>;
  multiWord: KnownEntity[];
  singleWord: KnownEntity[];
  acronyms: KnownEntity[];
  byId: Map<string, KnownEntity>;
  known?: {
    entities: readonly KnownEntity[];
    aliases: ReadonlyMap<string, string>;
  };
}

export function buildQueryEntityIndex(known: {
  entities: readonly KnownEntity[];
  aliases: ReadonlyMap<string, string>;
}): QueryEntityIndexData {
  const exact = new Map<string, string[]>();
  const multiWord: KnownEntity[] = [];
  const singleWord: KnownEntity[] = [];
  const acronyms: KnownEntity[] = [];
  const addForm = (form: string, id: string): void => {
    if (form.length < 2) return;
    const list = exact.get(form);
    if (list === undefined) exact.set(form, [id]);
    else if (!list.includes(id)) list.push(id);
  };
  for (const entity of known.entities) {
    addForm(entity.normalizedName, entity.id);
    addForm(normalizeAutoEntityName(entity.name), entity.id);
    for (const alias of entity.aliases ?? []) {
      addForm(normalizeAutoEntityName(alias), entity.id);
    }
    const tokens = entity.name
      .split(/[^\p{L}\p{N}]+/u)
      .filter((token) => token.length > 0);
    if (tokens.length >= 2) multiWord.push(entity);
    else {
      singleWord.push(entity);
      const compact = entity.name.replace(/[^\p{L}\p{N}&]/gu, "");
      if (
        compact.length >= 2 &&
        compact.length <= 8 &&
        /^[\p{Lu}\p{N}&]+$/u.test(compact) &&
        /\p{Lu}/u.test(compact)
      ) {
        acronyms.push(entity);
      }
    }
  }
  for (const [alias, id] of known.aliases) addForm(alias, id);
  return {
    exact,
    multiWord: multiWord.slice(0, 600),
    singleWord: singleWord.slice(0, 600),
    acronyms: acronyms.slice(0, 600),
    byId: new Map(known.entities.map((entity) => [entity.id, entity])),
    known: { entities: known.entities, aliases: known.aliases },
  };
}

const NAME_CONNECTORS = new Set([
  "of", "the", "and", "for", "de", "der", "die", "das", "von", "van", "la",
  "le", "du", "di", "da", "el", "al", "und", "zu", "zum", "zur", "im", "am",
  "on", "at", "to", "&", "y", "e", "des", "del",
]);

export function queryAnchorSurfaces(query: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (surface: string): void => {
    const trimmed = stripPossessiveSuffix(surface.trim());
    const key = trimmed.toLowerCase();
    if (trimmed.length < 2 || seen.has(key) || out.length >= 32) return;
    seen.add(key);
    out.push(trimmed);
  };
  const tokens: Array<{
    text: string;
    start: number;
    end: number;
    upper: boolean;
  }> = [];
  const pattern = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;
  for (const match of query.matchAll(pattern)) {
    const text = match[0];
    const start = match.index ?? 0;
    tokens.push({
      text,
      start,
      end: start + text.length,
      upper: /\p{Lu}/u.test(text[0] ?? ""),
    });
  }
  for (const token of tokens) {
    if (!isRetrievalStopword(token.text.toLowerCase())) push(token.text);
  }
  for (let start = 0; start < tokens.length; start += 1) {
    const first = tokens[start];
    if (!first?.upper) continue;
    for (let end = start + 1; end < tokens.length && end <= start + 4; end += 1) {
      const token = tokens[end];
      if (!token) break;
      if (token.upper) {
        push(query.slice(first.start, token.end));
        continue;
      }
      if (NAME_CONNECTORS.has(token.text.toLowerCase())) continue;
      break;
    }
  }
  return out;
}

export interface QueryIndexViewLike {
  exact: ReadonlyMap<string, readonly string[]>;
  multiWord: readonly KnownEntity[];
  singleWord: readonly KnownEntity[];
  known?: { aliases: ReadonlyMap<string, string> };
}

const EMPTY_ALIASES: ReadonlyMap<string, string> = new Map();

export function resolveQuerySurface(
  index: QueryIndexViewLike,
  surface: string,
): { entityId: string | null; candidateCount: number; spelledOutEntityId?: string } {
  const aliases = index.known?.aliases ?? EMPTY_ALIASES;
  const normalized = normalizeAutoEntityName(stripPossessiveSuffix(surface));
  if (normalized.length < 2) return { entityId: null, candidateCount: 0 };
  const cleaned = stripPossessiveSuffix(surface.trim());
  const compact = cleaned.replace(/[^\p{L}\p{N}&]/gu, "");
  const looksAcronym =
    compact.length >= 2 &&
    compact.length <= 8 &&
    /^[\p{Lu}\p{N}&]+$/u.test(compact) &&
    /\p{Lu}/u.test(compact);
  const looksDemonym = isDemonymSurface(cleaned);
  const spelledOut = (): string | undefined => {
    if (!looksAcronym || index.multiWord.length === 0) return undefined;
    const resolution = canonicalizeSurface(
      cleaned,
      index.multiWord.slice(0, 400),
      aliases,
    );
    return resolution.entityId !== null &&
      (resolution.candidateIds?.length ?? 1) === 1
      ? resolution.entityId
      : undefined;
  };
  const exact = index.exact.get(normalized);
  if (exact && exact.length === 1) {
    const entityId = exact[0] as string;
    if (entityId.startsWith("auto:")) {
      const spelled = spelledOut();
      if (spelled !== undefined && spelled !== entityId) {
        return {
          entityId,
          candidateCount: 1,
          spelledOutEntityId: spelled,
        };
      }
    }
    return { entityId, candidateCount: 1 };
  }
  if (exact && exact.length > 1) {
    const aliasTarget = aliases.get(normalized);
    if (aliasTarget !== undefined && exact.includes(aliasTarget)) {
      return { entityId: aliasTarget, candidateCount: 1 };
    }
    return { entityId: null, candidateCount: exact.length };
  }
  if (!looksAcronym && !looksDemonym) {
    return { entityId: null, candidateCount: 0 };
  }
  if (looksAcronym) {
    const spelled = spelledOut();
    if (spelled !== undefined) {
      return { entityId: spelled, candidateCount: 1 };
    }
  }
  const candidates = (looksAcronym
    ? index.multiWord
    : index.singleWord
  ).slice(0, 400);
  if (candidates.length === 0) return { entityId: null, candidateCount: 0 };
  const resolution = canonicalizeSurface(cleaned, candidates, aliases);
  if (resolution.entityId !== null) {
    return { entityId: resolution.entityId, candidateCount: 1 };
  }
  return {
    entityId: null,
    candidateCount: resolution.candidateIds?.length ?? 0,
  };
}

export interface CompileDocumentSubjectMentionsInput {
  text: string;
  evidenceId: string;
  known: readonly KnownEntity[];
  aliases: ReadonlyMap<string, string>;
  dictionary: ReadonlySet<string>;
  hasProvidedKnownEntities: boolean;
}

export function compileDocumentSubjectMentionsFromInputs(
  input: CompileDocumentSubjectMentionsInput,
): SubjectMention[] | null {
  const text = input.text;
  const known = input.known;
  const dictionary = input.dictionary;
  const documentNorm = normalizeAutoEntityName(text);
  const compileBase = input.hasProvidedKnownEntities
    ? getSubjectMentionCompileBase(known as KnownEntity[])
    : undefined;
  const entities: KnownEntity[] = compileBase
    ? compileBase.cleanedEntities.slice()
    : [];
  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const localSeenIds = new Set<string>();
  const localSeenNames = new Set<string>();
  const hasSeenId = (id: string): boolean =>
    compileBase !== undefined
      ? compileBase.seenIds.has(id) || localSeenIds.has(id)
      : seen.has(id);
  const hasSeenName = (name: string): boolean =>
    compileBase !== undefined
      ? compileBase.seenNames.has(name) || localSeenNames.has(name)
      : seenNames.has(name);
  const markSeenId = (id: string): void => {
    if (compileBase !== undefined) localSeenIds.add(id);
    else seen.add(id);
  };
  const markSeenName = (name: string): void => {
    if (compileBase !== undefined) localSeenNames.add(name);
    else seenNames.add(name);
  };
  if (compileBase === undefined) {
    for (const entity of known) {
      if (typeof entity.id !== "string" || entity.id.length === 0) continue;
      if (entity.normalizedName.length < 2) continue;
      if (seen.has(entity.id)) continue;
      seen.add(entity.id);
      seenNames.add(entity.normalizedName);
      seenNames.add(normalizeAutoEntityName(entity.name));
      entities.push(entity);
    }
  }
  const autoEntities = extractMentionAutoEntities(text, {
    scopeDictionary: dictionary,
  }).filter(
    (mention) =>
      mention.normalizedName.length >= 2 &&
      mention.normalizedName !== documentNorm,
  );
  const orderedAutoEntities = [
    ...autoEntities.filter((mention) => mention.normalizedName.includes(" ")),
    ...autoEntities.filter((mention) => !mention.normalizedName.includes(" ")),
  ];
  const acronymAliases = new Map<string, string>(input.aliases);
  for (const mention of orderedAutoEntities) {
    if (hasSeenName(mention.normalizedName)) continue;
    const surface = mention.displayName.trim();
    if (isWriteAcronymSurface(surface)) {
      const ownerId = resolveUniqueWriteAcronymOwnerId(surface, entities);
      if (ownerId !== undefined) {
        acronymAliases.set(mention.normalizedName, ownerId);
        markSeenName(mention.normalizedName);
        continue;
      }
    }
    const id = `auto:${mention.normalizedName}`;
    if (hasSeenId(id)) continue;
    markSeenId(id);
    markSeenName(mention.normalizedName);
    entities.push({
      id,
      name: mention.displayName,
      normalizedName: mention.normalizedName,
    });
    if (entities.length >= SUBJECT_MENTION_MAX_ENTITIES) break;
  }
  if (entities.length === 0) return null;
  return compileSubjectMentions({
    text,
    evidenceId: input.evidenceId,
    entities,
    ...(acronymAliases.size > 0 ? { aliases: acronymAliases } : {}),
    ...(compileBase !== undefined ? { compileBase } : {}),
  });
}
