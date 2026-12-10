/**
 * Wave 30 Slice K — declarative per-scope ontology: custom entity/edge schemas,
 * write-time `edgeTypeMap` enforcement and a deterministic prompt compiler.
 *
 * Graphiti 1.0 (v1.0.0rc1, `graphiti@73499b8`) lets a caller declare custom
 * entity and edge types per graph, but the *enforcement* is a paragraph of
 * instructions in the extraction prompt: the model is told the schema and
 * trusted to honour it. That is a suggestion, not a contract — an extractor can
 * still emit `Plan --WORKS_AT--> Customer` and the graph stores it. Cortex
 * keeps the same declarative surface (a 10-line scope schema must be enough for
 * a domain expert to read) and adds what the hint lacks:
 *
 *  - **Validation before use** — {@link validateScopeOntology} rejects an
 *    ontology whose parent hierarchy has a cycle or nests deeper than
 *    {@link MAX_INHERITANCE_DEPTH} (4, matching Graphiti 1.0), whose
 *    `edgeTypeMap` names an unknown entity type / predicate, or whose type
 *    vocabulary is not canonical (`PascalCase` types, `UPPER_SNAKE_CASE` edges).
 *  - **Deterministic write-time enforcement** —
 *    {@link validateRelationAgainstOntology} resolves synonyms, applies subtype
 *    inheritance (`Engineer` inheriting `Person` inherits `Person`'s edge rules)
 *    and returns a verdict the write path can act on before a single edge is
 *    stored. It is the same function for every scope, so a benchmark replays a
 *    rejection byte-for-byte.
 *  - **One prompt compiler** — {@link renderOntologyPromptSection} turns the
 *    validated schema into the extraction block. Subtype instructions are only
 *    emitted when the ontology actually declares a `parent`, so a flat schema
 *    pays zero tokens for hierarchy it does not have.
 *
 * Vocabulary precedence, stated once so the two tables cannot disagree: a
 * predicate declared in `edgeTypes` (or mapped through one of its `synonyms`)
 * is canonical **as declared**; only then does the built-in
 * `cortex/relation-schema@1` table from `coref.ts` apply. A scope may therefore
 * define `WORKS_AT` as its own edge type without colliding with the built-in
 * `works_at -> WORKS_FOR` synonym. Junk verbs (`co_occurs`, `related_to`) are
 * rejected by the built-in normalizer even when no rule matches — unless the
 * scope explicitly declares them, in which case the declaration wins.
 *
 * Everything here is pure and deterministic: no clock, no randomness, no I/O,
 * no model call. `DEFAULT_CORTEX_ONTOLOGY` is exactly the built-in Cortex
 * vocabulary, so a scope that declares nothing behaves as it did before this
 * module existed.
 *
 * Ontologies are immutable value objects: nothing in this module mutates the
 * object it is given (the derived index is cached per object identity), and
 * changing a schema means passing a new object.
 */

import {
  CANONICAL_RELATION_PREDICATES,
  normalizeSchemaPredicate,
  type CanonicalRelationPredicate,
} from "./coref.ts";

// ---------------------------------------------------------------------------
// Schema (`cortex/ontology@1`)
// ---------------------------------------------------------------------------

export const ONTOLOGY_SCHEMA_VERSION = "cortex/ontology@1" as const;

export type OntologySchemaVersion = typeof ONTOLOGY_SCHEMA_VERSION;

/** Maximum parent links a type chain may walk; Graphiti 1.0's own bound. */
export const MAX_INHERITANCE_DEPTH = 4;

/** Descriptions are prompt tokens: one line, truncated at this length. */
export const MAX_ONTOLOGY_DESCRIPTION_CHARS = 160;

/** Wildcard endpoint in an {@link OntologyEdgeRule}. */
export const ONTOLOGY_WILDCARD = "*" as const;

const MIN_TYPE_NAME_CHARS = 2;
const MAX_TYPE_NAME_CHARS = 48;
const OTHER_PREFIX = "OTHER:";

const ENTITY_TYPE_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*$/u;
const EDGE_TYPE_NAME_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/u;

/**
 * One entity type in a scope ontology. `parent` is a single-inheritance link
 * used for edge-rule inheritance (and rendered as `extends`), *not* a runtime
 * class hierarchy: nothing inherits fields, only permissions.
 */
export interface OntologyEntityType {
  description: string;
  parent?: string;
  identityProperties?: string[];
}

/** One relation predicate a scope may extract. */
export interface OntologyEdgeType {
  description: string;
  /** Surface verbs that normalize onto this predicate (`built_by` -> `CREATED_BY`). */
  synonyms?: string[];
  /** Omitted means directed, which is the Cortex default for every edge. */
  directed?: boolean;
}

/**
 * `(sourceType, targetType)` pair rule. Either endpoint may be `"*"`; a rule
 * naming a parent type covers its subtypes.
 */
export interface OntologyEdgeRule {
  sourceType: string;
  targetType: string;
  allowedPredicates: string[];
}

/**
 * The complete per-scope schema, stored as one declaration artifact.
 *
 * An ontology is an **immutable value object**: treat every field and nested
 * array as read-only, and change an ontology by passing a *new* object (the
 * derived predicate index is cached per object identity). Nothing in this
 * module mutates the ontology it is given, and `DEFAULT_CORTEX_ONTOLOGY` is
 * deep-frozen so the shared singleton cannot be edited in place.
 */
export interface ScopeOntology {
  schemaVersion: OntologySchemaVersion;
  entityTypes: Record<string, OntologyEntityType>;
  edgeTypes: Record<string, OntologyEdgeType>;
  edgeTypeMap?: OntologyEdgeRule[];
  /** Default `true`: an unlisted verb is stored as `OTHER:<verb>`. */
  allowOtherPredicates?: boolean;
}

// ---------------------------------------------------------------------------
// Built-in vocabulary — identical to Cortex's pre-ontology behaviour
// ---------------------------------------------------------------------------

/**
 * Recursively freezes a value and everything reachable from it. Used so the
 * shared default singleton can never be mutated by a caller.
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreeze(nested);
  }
  return Object.freeze(value) as T;
}

const DEFAULT_ENTITY_TYPES: Record<string, OntologyEntityType> = {
  Person: {
    description: "A human being acting as an individual.",
    identityProperties: ["name"],
  },
  Organization: {
    description: "A company, agency, institution or other collective actor.",
    identityProperties: ["name"],
  },
  Work: {
    description: "An authored or produced work such as a book, paper, film or recording.",
    identityProperties: ["title"],
  },
  Product: {
    description: "A product, service or offering made available to customers.",
    identityProperties: ["name"],
  },
  Concept: {
    description: "An idea, method, theory, standard or field of study.",
    identityProperties: ["name"],
  },
  Event: {
    description: "A dated occurrence such as a conference, launch, release or incident.",
    identityProperties: ["name"],
  },
  Technology: {
    description: "A technology, language, framework, tool or protocol.",
    identityProperties: ["name"],
  },
  Location: {
    description: "A place, region, city or country.",
    identityProperties: ["name"],
  },
};

/**
 * One description per canonical predicate. The synonym table is *not* copied:
 * `canonicalizeOntologyPredicate` falls back to `coref.ts`, so the built-in
 * synonym vocabulary has exactly one authoritative home.
 */
const DEFAULT_EDGE_DESCRIPTIONS: Record<CanonicalRelationPredicate, string> = {
  WORKS_FOR: "A person is employed by or works for an organization.",
  FOUNDED: "A person or organization founded another organization.",
  FOUNDED_BY: "An organization was founded by a person or organization.",
  PART_OF: "An entity is a component of, or belongs to, a larger entity.",
  LOCATED_IN: "An entity is physically or administratively located in a place.",
  AUTHORED: "A person or organization authored a work.",
  PRODUCED: "A person or organization produced a work, product or event.",
  MEMBER_OF: "An entity is a member of a group or organization.",
  SUBSIDIARY_OF: "An organization is a subsidiary of another organization.",
  SUCCEEDED_BY: "An entity was succeeded or replaced by another entity.",
  CAUSES: "An entity or event causes another entity or event.",
  PARTICIPATED_IN: "A person or organization took part in an event.",
  OWNS: "An entity owns, possesses or has acquired another entity.",
  REGULATES: "An entity regulates, governs or oversees another entity.",
};

function buildDefaultEdgeTypes(): Record<string, OntologyEdgeType> {
  const edgeTypes: Record<string, OntologyEdgeType> = {};
  for (const predicate of CANONICAL_RELATION_PREDICATES) {
    const description = DEFAULT_EDGE_DESCRIPTIONS[predicate];
    if (description === undefined) continue;
    edgeTypes[predicate] = { description, directed: true };
  }
  return edgeTypes;
}

/**
 * The built-in Cortex vocabulary: 8 entity types, the 14 canonical predicates,
 * no pair restrictions and the `OTHER:<verb>` escape hatch on. A scope that
 * declares no ontology is read through this object, so existing scopes behave
 * exactly as they did before `cortex/ontology@1`.
 *
 * Deep-frozen: callers must not (and cannot) mutate the shared singleton; a
 * scope that needs a different vocabulary passes its own ontology object.
 */
export const DEFAULT_CORTEX_ONTOLOGY: ScopeOntology = deepFreeze({
  schemaVersion: ONTOLOGY_SCHEMA_VERSION,
  entityTypes: DEFAULT_ENTITY_TYPES,
  edgeTypes: buildDefaultEdgeTypes(),
  allowOtherPredicates: true,
});

// ---------------------------------------------------------------------------
// Small string helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBlank(value: unknown): boolean {
  return typeof value !== "string" || value.trim().length === 0;
}

/**
 * Lowercase snake key. Mirrors `toSnakeKey` in `coref.ts` (which is private):
 * the two must agree, otherwise a declared edge type could fail to shadow the
 * built-in synonym table. `"Works For"` / `"works-for"` -> `"works_for"`.
 */
function toSnakeKey(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+/u, "")
    .replace(/_+$/u, "");
}

function normalizePromptText(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  // Control characters are structural in a prompt. Line/paragraph breaks
  // become spaces so a field can never open a new bullet line; every other
  // C0/C1 code point (ESC, NUL, DEL, C1) is removed outright.
  const withoutControls = raw
    .replace(/[\r\n\t\f\v\u2028\u2029]+/gu, " ")
    .replace(/\p{Cc}+/gu, "")
    .normalize("NFKC");
  const collapsed = withoutControls.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) return fallback;
  if (collapsed.length <= MAX_ONTOLOGY_DESCRIPTION_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_ONTOLOGY_DESCRIPTION_CHARS - 3).trimEnd()}...`;
}

/** `\p{Cc}` includes CR, LF, TAB, ESC, NUL and the C1 block. */
function hasControlCharacters(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface OntologyValidationIssue {
  /** Dotted path into the ontology, e.g. `entityTypes.Engineer.parent`. */
  path: string;
  message: string;
}

export interface OntologyValidationResult {
  valid: boolean;
  issues: OntologyValidationIssue[];
}

interface AncestorWalk {
  /** `[typeName, parent, grandparent, ...]` up to an unknown or repeated link. */
  chain: string[];
  /** `["A", "B", "A"]` when the walk re-entered a type, else `null`. */
  cycle: string[] | null;
}

function walkAncestors(
  entityTypes: Record<string, unknown>,
  start: string,
): AncestorWalk {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = start;

  while (current !== undefined) {
    if (seen.has(current)) {
      const cycleStart = chain.indexOf(current);
      const cycle = [...chain.slice(cycleStart < 0 ? 0 : cycleStart), current];
      return { chain, cycle };
    }
    seen.add(current);
    const def: unknown = entityTypes[current];
    if (def === undefined) break;
    chain.push(current);
    const parent: string =
      isRecord(def) && typeof def.parent === "string" ? def.parent.trim() : "";
    current = parent.length > 0 ? parent : undefined;
  }

  return { chain, cycle: null };
}

/**
 * Validates a scope ontology before it is persisted or used on the write path.
 *
 * Issues are returned, never thrown: a bad ontology is data the caller can
 * show, diff and fix, and a write path must not carry an exception path for a
 * configuration mistake. Traversal follows declaration order, so the issue list
 * is deterministic for a given object. The ontology is read-only input —
 * validation never mutates it.
 */
export function validateScopeOntology(ontology: ScopeOntology): OntologyValidationResult {
  const issues: OntologyValidationIssue[] = [];
  const push = (path: string, message: string): void => {
    issues.push({ path, message });
  };

  if (!isRecord(ontology)) {
    push("", "ontology must be an object");
    return { valid: false, issues };
  }

  if (ontology.schemaVersion !== ONTOLOGY_SCHEMA_VERSION) {
    push("schemaVersion", `expected "${ONTOLOGY_SCHEMA_VERSION}"`);
  }

  const entityTypes: Record<string, unknown> = isRecord(ontology.entityTypes)
    ? (ontology.entityTypes as unknown as Record<string, unknown>)
    : {};
  if (Object.keys(entityTypes).length === 0) {
    push("entityTypes", "at least one entity type is required");
  }

  for (const [name, rawDef] of Object.entries(entityTypes)) {
    const path = `entityTypes.${name}`;
    if (!ENTITY_TYPE_NAME_PATTERN.test(name)) {
      push(path, `entity type name must be PascalCase (got "${name}")`);
    }
    if (name.length < MIN_TYPE_NAME_CHARS || name.length > MAX_TYPE_NAME_CHARS) {
      push(path, `entity type name must be ${MIN_TYPE_NAME_CHARS}-${MAX_TYPE_NAME_CHARS} characters`);
    }
    if (!isRecord(rawDef)) {
      push(path, "entity type must be an object");
      continue;
    }
    if (isBlank(rawDef.description)) {
      push(`${path}.description`, "description must be a non-empty string");
    }
    if (rawDef.identityProperties !== undefined) {
      const identity = rawDef.identityProperties;
      if (!Array.isArray(identity) || identity.length === 0) {
        push(`${path}.identityProperties`, "must be a non-empty array of property names");
      } else {
        const seen = new Set<string>();
        for (const property of identity) {
          if (isBlank(property)) {
            push(`${path}.identityProperties`, "property names must be non-empty strings");
            continue;
          }
          if (hasControlCharacters(property)) {
            push(`${path}.identityProperties`, "property names must not contain control characters");
            continue;
          }
          const trimmed = property.trim();
          if (seen.has(trimmed)) {
            push(`${path}.identityProperties`, `duplicate property "${trimmed}"`);
          }
          seen.add(trimmed);
        }
      }
    }

    const parent = typeof rawDef.parent === "string" ? rawDef.parent.trim() : "";
    if (rawDef.parent !== undefined && typeof rawDef.parent !== "string") {
      push(`${path}.parent`, "parent must be an entity type name");
    } else if (parent.length > 0) {
      if (parent === name) {
        push(`${path}.parent`, `entity type "${name}" cannot be its own parent`);
      } else if (!Object.hasOwn(entityTypes, parent)) {
        push(`${path}.parent`, `unknown parent entity type "${parent}"`);
      } else {
        const walk = walkAncestors(entityTypes, name);
        if (walk.cycle !== null) {
          push(`${path}.parent`, `parent hierarchy contains a cycle: ${walk.cycle.join(" -> ")}`);
        } else if (walk.chain.length - 1 > MAX_INHERITANCE_DEPTH) {
          const depth = walk.chain.length - 1;
          push(
            `${path}.parent`,
            `inheritance depth ${depth} exceeds the maximum of ${MAX_INHERITANCE_DEPTH} (${walk.chain.join(" -> ")})`,
          );
        }
      }
    }
  }

  const edgeTypes: Record<string, unknown> = isRecord(ontology.edgeTypes)
    ? (ontology.edgeTypes as unknown as Record<string, unknown>)
    : {};
  const edgeNamesByKey = new Map<string, string>();
  for (const name of Object.keys(edgeTypes)) {
    const key = toSnakeKey(name);
    if (key.length > 0) edgeNamesByKey.set(key, name);
  }

  for (const [name, rawDef] of Object.entries(edgeTypes)) {
    const path = `edgeTypes.${name}`;
    if (!EDGE_TYPE_NAME_PATTERN.test(name)) {
      push(path, `edge type name must be UPPER_SNAKE_CASE (got "${name}")`);
    }
    if (name.length < MIN_TYPE_NAME_CHARS || name.length > MAX_TYPE_NAME_CHARS) {
      push(path, `edge type name must be ${MIN_TYPE_NAME_CHARS}-${MAX_TYPE_NAME_CHARS} characters`);
    }
    if (!isRecord(rawDef)) {
      push(path, "edge type must be an object");
      continue;
    }
    if (isBlank(rawDef.description)) {
      push(`${path}.description`, "description must be a non-empty string");
    }
    if (rawDef.directed !== undefined && typeof rawDef.directed !== "boolean") {
      push(`${path}.directed`, "directed must be a boolean");
    }
    if (rawDef.synonyms === undefined) continue;
    if (!Array.isArray(rawDef.synonyms)) {
      push(`${path}.synonyms`, "synonyms must be an array of strings");
      continue;
    }
    for (const synonym of rawDef.synonyms) {
      if (isBlank(synonym)) {
        push(`${path}.synonyms`, "synonyms must be non-empty strings");
        continue;
      }
      if (hasControlCharacters(synonym)) {
        push(`${path}.synonyms`, "synonyms must not contain control characters");
        continue;
      }
      const trimmed = synonym.trim();
      const key = toSnakeKey(trimmed);
      if (key.length < MIN_TYPE_NAME_CHARS || key.length > MAX_TYPE_NAME_CHARS) {
        push(
          `${path}.synonyms`,
          `synonym "${trimmed}" must normalize to ${MIN_TYPE_NAME_CHARS}-${MAX_TYPE_NAME_CHARS} characters`,
        );
        continue;
      }
      const owner = edgeNamesByKey.get(key);
      if (owner !== undefined && owner !== name) {
        push(`${path}.synonyms`, `synonym "${trimmed}" is already used by edge type "${owner}"`);
        continue;
      }
      if (!edgeNamesByKey.has(key)) edgeNamesByKey.set(key, name);
    }
  }

  if (ontology.allowOtherPredicates !== undefined && typeof ontology.allowOtherPredicates !== "boolean") {
    push("allowOtherPredicates", "must be a boolean");
  }

  if (ontology.edgeTypeMap !== undefined) {
    if (!Array.isArray(ontology.edgeTypeMap)) {
      push("edgeTypeMap", "must be an array of edge rules");
    } else {
      (ontology.edgeTypeMap as unknown as unknown[]).forEach((rawRule, index) => {
        const path = `edgeTypeMap[${index}]`;
        if (!isRecord(rawRule)) {
          push(path, "edge rule must be an object");
          return;
        }

        for (const endpoint of ["sourceType", "targetType"] as const) {
          const value = rawRule[endpoint];
          if (isBlank(value)) {
            push(`${path}.${endpoint}`, "must be an entity type name or \"*\"");
            continue;
          }
          const typeName = (value as string).trim();
          if (hasControlCharacters(value as string)) {
            push(`${path}.${endpoint}`, "must not contain control characters");
            continue;
          }
          if (typeName === ONTOLOGY_WILDCARD) continue;
          if (!Object.hasOwn(entityTypes, typeName)) {
            push(`${path}.${endpoint}`, `unknown entity type "${typeName}" (use "*" to match any type)`);
          }
        }

        const allowed = rawRule.allowedPredicates;
        if (!Array.isArray(allowed) || allowed.length === 0) {
          push(`${path}.allowedPredicates`, "at least one predicate is required");
          return;
        }
        const seen = new Set<string>();
        for (const predicate of allowed) {
          if (isBlank(predicate)) {
            push(`${path}.allowedPredicates`, "predicates must be non-empty strings");
            continue;
          }
          const trimmed = (predicate as string).trim();
          if (hasControlCharacters(predicate as string)) {
            push(`${path}.allowedPredicates`, "predicates must not contain control characters");
            continue;
          }
          const declared = edgeNamesByKey.get(toSnakeKey(trimmed));
          if (declared === undefined) {
            push(
              `${path}.allowedPredicates`,
              `unknown predicate "${trimmed}" — declare it in edgeTypes or map it with a synonym`,
            );
            continue;
          }
          if (seen.has(declared)) {
            push(`${path}.allowedPredicates`, `duplicate predicate "${declared}"`);
          }
          seen.add(declared);
        }
      });
    }
  }

  return { valid: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// Predicate canonicalization
// ---------------------------------------------------------------------------

export interface CanonicalOntologyPredicate {
  /**
   * Canonical form: a declared edge type, a built-in canonical predicate, an
   * `OTHER:<verb>` escape, or `""` when the input is junk.
   */
  canonicalPredicate: string;
  /** True when the predicate is a declared edge type or a built-in canonical. */
  known: boolean;
  /** True when the normalizer dropped the input (`co_occurs`, copulas, digits). */
  junk: boolean;
  /** True when the result is an `OTHER:<verb>` escape hatch. */
  other: boolean;
}

function junkPredicate(): CanonicalOntologyPredicate {
  return { canonicalPredicate: "", known: false, junk: true, other: false };
}

/**
 * Canonicalizes one raw predicate against an already-built key index.
 *
 * Order, and therefore precedence: declared edge type/synonym -> built-in
 * canonical predicate or built-in synonym (`coref.ts`) -> `OTHER:<verb>`.
 */
function canonicalizeWithIndex(
  edgeNamesByKey: ReadonlyMap<string, string>,
  raw: unknown,
): CanonicalOntologyPredicate {
  if (typeof raw !== "string") return junkPredicate();
  const trimmed = raw.normalize("NFKC").trim();
  if (trimmed.length === 0) return junkPredicate();

  const otherPrefixed = /^other\s*[:_-]\s*(.+)$/iu.exec(trimmed);
  const body = otherPrefixed !== null ? (otherPrefixed[1] as string).trim() : trimmed;
  if (body.length === 0) return junkPredicate();

  const key = toSnakeKey(body);
  if (key.length === 0) return junkPredicate();

  const declared = edgeNamesByKey.get(key);
  if (declared !== undefined) {
    return { canonicalPredicate: declared, known: true, junk: false, other: false };
  }

  const normalized = normalizeSchemaPredicate(body);
  if (normalized === null) return junkPredicate();
  if (normalized.isCanonical) {
    return { canonicalPredicate: normalized.predicate, known: true, junk: false, other: false };
  }

  const otherKey = normalized.predicate.startsWith(OTHER_PREFIX)
    ? normalized.predicate.slice(OTHER_PREFIX.length)
    : normalized.predicate;
  const declaredOther = edgeNamesByKey.get(otherKey);
  if (declaredOther !== undefined) {
    return { canonicalPredicate: declaredOther, known: true, junk: false, other: false };
  }

  return {
    canonicalPredicate: `${OTHER_PREFIX}${otherKey}`,
    known: false,
    junk: false,
    other: true,
  };
}

interface IndexedRule {
  rule: OntologyEdgeRule;
  /** Declaration order, the stable tie-break between equally specific rules. */
  index: number;
  sourceType: string;
  targetType: string;
  /** Canonical predicates, already resolved through edge-type synonyms. */
  predicates: string[];
}

interface OntologyIndex {
  edgeNamesByKey: Map<string, string>;
  rules: IndexedRule[];
}

/**
 * Ontologies are treated as immutable declarations, so the derived key index is
 * built once per object. Mutating an ontology after first use is unsupported.
 */
const ONTOLOGY_INDEX_CACHE = new WeakMap<ScopeOntology, OntologyIndex>();

function buildOntologyIndex(ontology: ScopeOntology): OntologyIndex {
  const edgeTypes: Record<string, unknown> = isRecord(ontology.edgeTypes)
    ? (ontology.edgeTypes as unknown as Record<string, unknown>)
    : {};

  const edgeNamesByKey = new Map<string, string>();
  for (const name of Object.keys(edgeTypes)) {
    const key = toSnakeKey(name);
    if (key.length === 0) continue;
    if (!edgeNamesByKey.has(key)) edgeNamesByKey.set(key, name);
  }
  for (const [name, rawDef] of Object.entries(edgeTypes)) {
    if (!isRecord(rawDef) || !Array.isArray(rawDef.synonyms)) continue;
    for (const synonym of rawDef.synonyms) {
      if (typeof synonym !== "string") continue;
      const key = toSnakeKey(synonym);
      if (key.length === 0) continue;
      if (!edgeNamesByKey.has(key)) edgeNamesByKey.set(key, name);
    }
  }

  const rules: IndexedRule[] = [];
  const rawRules = Array.isArray(ontology.edgeTypeMap)
    ? (ontology.edgeTypeMap as unknown as unknown[])
    : [];
  rawRules.forEach((rawRule, index) => {
    if (!isRecord(rawRule)) return;
    const sourceType = typeof rawRule.sourceType === "string" ? rawRule.sourceType.trim() : "";
    const targetType = typeof rawRule.targetType === "string" ? rawRule.targetType.trim() : "";
    if (sourceType.length === 0 || targetType.length === 0) return;
    const rawPredicates = Array.isArray(rawRule.allowedPredicates)
      ? (rawRule.allowedPredicates as unknown[])
      : [];
    const predicates: string[] = [];
    const seen = new Set<string>();
    for (const rawPredicate of rawPredicates) {
      const canonical = canonicalizeWithIndex(edgeNamesByKey, rawPredicate).canonicalPredicate;
      if (canonical.length === 0 || seen.has(canonical)) continue;
      seen.add(canonical);
      predicates.push(canonical);
    }
    rules.push({
      rule: rawRule as unknown as OntologyEdgeRule,
      index,
      sourceType,
      targetType,
      predicates,
    });
  });

  return { edgeNamesByKey, rules };
}

function ontologyIndex(ontology: ScopeOntology): OntologyIndex {
  const cached = ONTOLOGY_INDEX_CACHE.get(ontology);
  if (cached !== undefined) return cached;
  const built = buildOntologyIndex(ontology);
  ONTOLOGY_INDEX_CACHE.set(ontology, built);
  return built;
}

/**
 * Canonicalizes one raw predicate against a scope ontology.
 *
 * The returned `canonicalPredicate` is what the write path should store: the
 * declared edge type when the scope names one, otherwise the built-in canonical
 * predicate, otherwise `OTHER:<verb>`. Junk returns `""` and `junk: true`.
 * The ontology is read-only input (treated as an immutable value).
 */
export function canonicalizeOntologyPredicate(
  ontology: ScopeOntology,
  raw: string,
): CanonicalOntologyPredicate {
  return canonicalizeWithIndex(ontologyIndex(ontology).edgeNamesByKey, raw);
}

/**
 * `[typeName, parent, grandparent, ...]` for a declared entity type.
 *
 * Returns `[]` for an undeclared type, stops at an undeclared ancestor and
 * truncates on a cycle instead of looping, so this is safe to call on an
 * ontology that has not been validated yet. The ontology is read-only input.
 */
export function resolveEntityAncestors(ontology: ScopeOntology, typeName: string): string[] {
  if (typeof typeName !== "string") return [];
  const trimmed = typeName.trim();
  if (trimmed.length === 0) return [];
  const entityTypes: Record<string, unknown> = isRecord(ontology.entityTypes)
    ? (ontology.entityTypes as unknown as Record<string, unknown>)
    : {};
  return walkAncestors(entityTypes, trimmed).chain;
}

// ---------------------------------------------------------------------------
// Write-time relation enforcement
// ---------------------------------------------------------------------------

export interface OntologyRelationInput {
  ontology: ScopeOntology;
  sourceType: string;
  targetType: string;
  predicate: string;
}

export interface OntologyRelationVerdict {
  allowed: boolean;
  /** Always populated except for junk, where it is `""`. */
  canonicalPredicate: string;
  /** Machine-readable rejection code with its detail; absent when allowed. */
  reason?: string;
  /** The pair rule that decided the verdict, when an `edgeTypeMap` was used. */
  matchedRule?: OntologyEdgeRule;
}

function endpointMatches(
  ruleEndpoint: string,
  actualType: string,
  actualAncestors: readonly string[],
): boolean {
  if (ruleEndpoint === ONTOLOGY_WILDCARD) return true;
  if (ruleEndpoint === actualType) return true;
  return actualAncestors.includes(ruleEndpoint);
}

function specificityOf(ruleEndpoint: string, actualType: string): number {
  if (ruleEndpoint === ONTOLOGY_WILDCARD) return 1;
  return ruleEndpoint === actualType ? 3 : 2;
}

function matchingRules(
  ontology: ScopeOntology,
  index: OntologyIndex,
  sourceType: string,
  targetType: string,
): IndexedRule[] {
  const sourceAncestors = resolveEntityAncestors(ontology, sourceType);
  const targetAncestors = resolveEntityAncestors(ontology, targetType);

  const matched: Array<{ entry: IndexedRule; specificity: number }> = [];
  for (const entry of index.rules) {
    if (!endpointMatches(entry.sourceType, sourceType, sourceAncestors)) continue;
    if (!endpointMatches(entry.targetType, targetType, targetAncestors)) continue;
    matched.push({
      entry,
      specificity: specificityOf(entry.sourceType, sourceType) * 10 + specificityOf(entry.targetType, targetType),
    });
  }

  // Most specific pair first; declaration order breaks every tie, so two
  // equally specific rules always resolve the same way.
  matched.sort((a, b) => b.specificity - a.specificity || a.entry.index - b.entry.index);
  return matched.map((m) => m.entry);
}

/**
 * Deterministic write-time check: may `sourceType --predicate--> targetType` be
 * stored under this ontology?
 *
 * The decision order is fixed and visible in the verdict:
 *
 *  1. junk predicate -> rejected (`predicate_junk`), `canonicalPredicate: ""`;
 *  2. missing endpoint type -> rejected (`missing_entity_type`);
 *  3. undeclared `OTHER:<verb>` with `allowOtherPredicates: false` -> rejected
 *     (`unknown_predicate`);
 *  4. no `edgeTypeMap` (or an empty one) -> allowed, since the scope declared no
 *     pair restrictions;
 *  5. any matching rule allows the canonical predicate -> allowed. Rules are
 *     tried most-specific first, and a rule naming a parent type matches its
 *     subtypes;
 *  6. otherwise rejected: `no_edge_rule_for_pair` when no rule names the pair,
 *     `predicate_not_allowed` when the most specific pair rule allows something
 *     else. The most specific rule is echoed in `matchedRule`.
 *
 * Note that step 5 is "any matching rule permits", evaluated most-specific
 * first: an `edgeTypeMap` restricts predicates to the declared rule lists, so a
 * predicate outside every matching list is rejected — including `OTHER:<verb>`.
 * A `* -> *` rule is itself a declared list that matches every pair (a genuine
 * escape hatch for the predicates it names), not a fallback that a narrower rule
 * can veto and not a blanket licence for undeclared verbs. `OTHER:<verb>` is
 * stored only when no `edgeTypeMap` restricts the pair and
 * `allowOtherPredicates !== false`.
 *
 * The ontology is read-only input (an immutable value); the verdict is the only
 * output.
 */
export function validateRelationAgainstOntology(
  input: OntologyRelationInput,
): OntologyRelationVerdict {
  const ontology = input.ontology;
  const canonical = canonicalizeOntologyPredicate(ontology, input.predicate);
  const sourceType = typeof input.sourceType === "string" ? input.sourceType.trim() : "";
  const targetType = typeof input.targetType === "string" ? input.targetType.trim() : "";

  if (canonical.junk) {
    return {
      allowed: false,
      canonicalPredicate: "",
      reason: `predicate_junk: "${String(input.predicate).trim()}" carries no relation semantics`,
    };
  }
  if (sourceType.length === 0) {
    return {
      allowed: false,
      canonicalPredicate: canonical.canonicalPredicate,
      reason: "missing_entity_type: sourceType",
    };
  }
  if (targetType.length === 0) {
    return {
      allowed: false,
      canonicalPredicate: canonical.canonicalPredicate,
      reason: "missing_entity_type: targetType",
    };
  }

  const allowOther = ontology.allowOtherPredicates !== false;
  if (canonical.other && !allowOther) {
    return {
      allowed: false,
      canonicalPredicate: canonical.canonicalPredicate,
      reason: `unknown_predicate: ${canonical.canonicalPredicate} (allowOtherPredicates is false)`,
    };
  }

  const index = ontologyIndex(ontology);
  if (index.rules.length === 0) {
    return { allowed: true, canonicalPredicate: canonical.canonicalPredicate };
  }

  const matched = matchingRules(ontology, index, sourceType, targetType);
  if (matched.length === 0) {
    return {
      allowed: false,
      canonicalPredicate: canonical.canonicalPredicate,
      reason: `no_edge_rule_for_pair: ${sourceType} -> ${targetType} (${canonical.canonicalPredicate})`,
    };
  }

  for (const entry of matched) {
    if (entry.predicates.includes(canonical.canonicalPredicate)) {
      return {
        allowed: true,
        canonicalPredicate: canonical.canonicalPredicate,
        matchedRule: entry.rule,
      };
    }
  }

  const mostSpecific = matched[0] as IndexedRule;
  const allowedList = mostSpecific.predicates.length > 0 ? mostSpecific.predicates.join(", ") : "none";
  const ruleLabel = `${mostSpecific.sourceType} -> ${mostSpecific.targetType}`;
  const reason =
    `predicate_not_allowed: ${canonical.canonicalPredicate} for ${sourceType} -> ${targetType} ` +
    `(rule ${ruleLabel} allows ${allowedList})`;
  return {
    allowed: false,
    canonicalPredicate: canonical.canonicalPredicate,
    reason,
    matchedRule: mostSpecific.rule,
  };
}

// ---------------------------------------------------------------------------
// Prompt compiler
// ---------------------------------------------------------------------------

function annotationsFor(parts: readonly string[]): string {
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
}

/**
 * Compiles a scope ontology into the deterministic extraction-prompt block.
 *
 * Contract: the same ontology always renders byte-identically, declaration
 * order is preserved (an author controls emphasis), and the subtype instruction
 * — including the inline `extends <Parent>` annotation — appears only when some
 * type actually declares a `parent`. A flat ontology therefore pays zero tokens
 * for hierarchy.
 *
 * Every interpolated value is prompt input, not a trusted string: type names,
 * parent names, identity properties, edge names, synonyms and rule endpoints /
 * predicates all pass through {@link normalizePromptText}, so control characters
 * (CR/LF/ESC/NUL/C1) can never open a new bullet line regardless of whether the
 * ontology was validated first. The ontology is read-only input.
 */
export function renderOntologyPromptSection(ontology: ScopeOntology): string {
  const entityTypes: Record<string, unknown> = isRecord(ontology.entityTypes)
    ? (ontology.entityTypes as unknown as Record<string, unknown>)
    : {};
  const edgeTypes: Record<string, unknown> = isRecord(ontology.edgeTypes)
    ? (ontology.edgeTypes as unknown as Record<string, unknown>)
    : {};
  const index = ontologyIndex(ontology);

  const entityNames = Object.keys(entityTypes);
  const hasInheritance = entityNames.some((name) => {
    const def = entityTypes[name];
    return isRecord(def) && normalizePromptText(def.parent, "").length > 0;
  });

  const lines: string[] = [
    `Ontology (${ONTOLOGY_SCHEMA_VERSION}) — extract only the entity types and relation predicates below:`,
    "Entity types:",
  ];

  if (entityNames.length === 0) {
    lines.push("- (none declared)");
  }
  for (const rawName of entityNames) {
    const def = entityTypes[rawName];
    const name = normalizePromptText(rawName, "(unnamed entity type)");
    const description = isRecord(def) ? normalizePromptText(def.description, "no description") : "no description";
    const parts: string[] = [];
    const parent = isRecord(def) ? normalizePromptText(def.parent, "") : "";
    if (parent.length > 0) parts.push(`extends ${parent}`);
    if (isRecord(def) && Array.isArray(def.identityProperties)) {
      const identity = def.identityProperties
        .map((property) => normalizePromptText(property, ""))
        .filter((property) => property.length > 0);
      if (identity.length > 0) parts.push(`identity: ${identity.join(", ")}`);
    }
    lines.push(`- ${name}: ${description}${annotationsFor(parts)}`);
  }
  if (hasInheritance) {
    lines.push(
      "Subtypes: extract the most specific declared type; an edge rule for a parent type also permits its subtypes.",
    );
  }

  const edgeNames = Object.keys(edgeTypes);
  lines.push("Relation predicates:");
  if (edgeNames.length === 0) {
    lines.push("- (none declared)");
  }
  for (const rawName of edgeNames) {
    const def = edgeTypes[rawName];
    const name = normalizePromptText(rawName, "(unnamed edge type)");
    const description = isRecord(def) ? normalizePromptText(def.description, "no description") : "no description";
    const parts: string[] = [];
    if (isRecord(def) && def.directed === false) parts.push("undirected");
    if (isRecord(def) && Array.isArray(def.synonyms)) {
      const synonyms = def.synonyms
        .map((synonym) => normalizePromptText(synonym, ""))
        .filter((synonym) => synonym.length > 0);
      if (synonyms.length > 0) parts.push(`aka ${synonyms.join(", ")}`);
    }
    lines.push(`- ${name}: ${description}${annotationsFor(parts)}`);
  }

  if (index.rules.length > 0) {
    lines.push("Edge rules (source -> target: predicates):");
    for (const entry of index.rules) {
      const sourceType = normalizePromptText(entry.sourceType, "(unnamed type)");
      const targetType = normalizePromptText(entry.targetType, "(unnamed type)");
      const allowed = entry.predicates
        .map((predicate) => normalizePromptText(predicate, ""))
        .filter((predicate) => predicate.length > 0);
      lines.push(`- ${sourceType} -> ${targetType}: ${allowed.length > 0 ? allowed.join(", ") : "none"}`);
    }
  }

  lines.push(
    ontology.allowOtherPredicates !== false
      ? `Unlisted predicates: store as ${OTHER_PREFIX}<verb>.`
      : "Unlisted predicates: rejected — emit no edge.",
  );

  return lines.join("\n");
}
