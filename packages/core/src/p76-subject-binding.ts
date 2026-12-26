/**
 * Subject mention binding within permitted scopes.
 *
 * Candidates are partitioned by permitted scope before matching. Inside scope,
 * exact entity/text matches bind strongest, verified aliases bind next, and
 * near-name variants are rejected rather than borrowed as support.
 */

export const P76_SUBJECT_BINDING_SCHEMA = "cortex/p76-subject-binding@1" as const;

export interface SubjectEvidenceCandidate {
  id: string;
  scopeId: string;
  text: string;
  canonicalEntity?: string;
  verifiedAliases?: readonly string[];
}

export interface SubjectBindingResult {
  schema: typeof P76_SUBJECT_BINDING_SCHEMA;
  bound: boolean;
  matchedCandidateIds: string[];
  rejectedNearNameIds: string[];
  rejectedOutOfScopeIds: string[];
  reason:
    | "bound_exact"
    | "bound_verified_alias"
    | "near_name_mismatch"
    | "scope_denied"
    | "subject_missing";
}

function normalizeText(value: string): string {
  const folded = String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’‘]/gu, "'")
    .replace(/(?:^|[^\p{L}\p{N}])'s\b/gu, "$1")
    .replace(/'s\b/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (folded.length === 0) return "";
  const tokens = folded.split(" ").filter((token) => token.length > 0);
  if (tokens.length > 1) {
    const first = tokens[0]!;
    if (["the", "a", "an", "der", "die", "das"].includes(first)) {
      tokens.shift();
    }
  }
  return tokens.join(" ");
}

function normalizeBoundaryText(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function isIdentifierChar(char: string): boolean {
  return /[\p{L}\p{N}_-]/u.test(char);
}

function containsBoundaryMatch(haystackRaw: string, needleRaw: string): boolean {
  const haystack = normalizeBoundaryText(haystackRaw);
  const needle = normalizeBoundaryText(needleRaw);
  if (needle.length === 0 || haystack.length === 0) return false;

  let fromIndex = 0;
  let index = haystack.indexOf(needle, fromIndex);
  while (index !== -1) {
    const before = index > 0 ? haystack[index - 1]! : "";
    const afterIndex = index + needle.length;
    const after = afterIndex < haystack.length ? haystack[afterIndex]! : "";
    const leftOk = before.length === 0 || !isIdentifierChar(before);
    const rightOk = after.length === 0 || !isIdentifierChar(after);
    if (leftOk && rightOk) return true;
    fromIndex = index + 1;
    index = haystack.indexOf(needle, fromIndex);
  }
  return false;
}

/**
 * Extract maximal capitalized proper-name runs from evidence text. Case and
 * punctuation are not globally lowercased here so a following capitalized
 * qualifier ("Acme Labs" for requested "Acme") stays adjacent.
 */
function properNameRuns(text: string): string[] {
  const source = String(text ?? "")
    .normalize("NFKC")
    .replace(/[’‘]/gu, "'");
  const runs: string[] = [];
  const pattern =
    /\p{Lu}[\p{L}\p{N}'’-]*(?:\s+(?:\p{Lu}[\p{L}\p{N}'’-]*|of|the|and|for|de|van|von|la|le|da|di))*\b/gu;
  let match = pattern.exec(source);
  while (match !== null) {
    const normalized = normalizeText(match[0]);
    if (normalized.length > 0) runs.push(normalized);
    match = pattern.exec(source);
  }
  return runs;
}

function matchesAlias(
  candidate: SubjectEvidenceCandidate,
  normalizedRequested: string,
): boolean {
  if (normalizedRequested.length === 0) return false;
  const aliases = Array.isArray(candidate.verifiedAliases)
    ? candidate.verifiedAliases
    : [];
  for (const alias of aliases) {
    if (typeof alias !== "string") continue;
    if (normalizeText(alias) === normalizedRequested) return true;
  }
  return false;
}

function matchesExactEntityOrText(
  candidate: SubjectEvidenceCandidate,
  requestedSubject: string,
): boolean {
  const requestedKey = normalizeText(requestedSubject);
  if (requestedKey.length === 0) return false;
  const canonicalRaw =
    typeof candidate.canonicalEntity === "string"
      ? candidate.canonicalEntity
      : "";
  const canonicalKey = normalizeText(canonicalRaw);
  if (canonicalKey.length > 0) {
    // A declared canonical identity is authoritative: text mentions are never
    // promoted to exact matches when canonical metadata differs.
    return canonicalKey === requestedKey;
  }
  const text = typeof candidate.text === "string" ? candidate.text : "";
  if (text.length === 0) return false;
  // Whole-text normalized equality always binds exact (lowercase fallback).
  if (normalizeText(text) === requestedKey) return true;
  // Otherwise an exact mention must be a maximal capitalized proper-name run:
  // "Acme" inside "Acme Labs" or "Acme Corp Holdings" stays a near-name.
  return properNameRuns(text).includes(requestedKey);
}

function matchesExactOrAlias(
  candidate: SubjectEvidenceCandidate,
  requestedSubject: string,
  normalizedRequested: string,
): "exact" | "alias" | null {
  if (matchesExactEntityOrText(candidate, requestedSubject)) return "exact";
  if (matchesAlias(candidate, normalizedRequested)) return "alias";
  return null;
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  let previous = new Array<number>(shorter.length + 1);
  for (let i = 0; i <= shorter.length; i += 1) previous[i] = i;
  let current = new Array<number>(shorter.length + 1);

  for (let i = 1; i <= longer.length; i += 1) {
    current[0] = i;
    const longerChar = longer[i - 1]!;
    for (let j = 1; j <= shorter.length; j += 1) {
      const cost = longerChar === shorter[j - 1]! ? 0 : 1;
      const deletion = previous[j]! + 1;
      const insertion = current[j - 1]! + 1;
      const substitution = previous[j - 1]! + cost;
      current[j] = Math.min(deletion, insertion, substitution);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[shorter.length]!;
}

function nameTokens(normalized: string): string[] {
  return normalized.split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 0);
}

function isNearNameVariant(rawA: string, rawB: string): boolean {
  const a = normalizeText(rawA);
  const b = normalizeText(rawB);
  if (a.length === 0 || b.length === 0 || a === b) return false;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;

  if (shorter.length >= 2 && longer.startsWith(shorter)) {
    const nextChar = longer[shorter.length]!;
    if (shorter.length >= 3 || /[\s\-_:/.0-9]/u.test(nextChar)) return true;
  }

  if (
    shorter.length >= 4 &&
    longer.length - shorter.length <= 2 &&
    levenshteinDistance(a, b) <= 2
  ) {
    return true;
  }

  const tokensA = nameTokens(a);
  const tokensB = nameTokens(b);
  const setB = new Set(tokensB);
  const sharedSubstantive = tokensA.some(
    (token) => token.length >= 3 && setB.has(token),
  );
  if (sharedSubstantive) return true;

  return false;
}

function nearNameSurfaces(
  candidate: SubjectEvidenceCandidate,
  requestedSubject: string,
): string[] {
  const surfaces: string[] = [];
  const canonical =
    typeof candidate.canonicalEntity === "string"
      ? normalizeText(candidate.canonicalEntity)
      : "";
  if (canonical.length > 0) surfaces.push(canonical);
  const aliases = Array.isArray(candidate.verifiedAliases)
    ? candidate.verifiedAliases
    : [];
  for (const alias of aliases) {
    if (typeof alias !== "string") continue;
    const normalizedAlias = normalizeText(alias);
    if (normalizedAlias.length > 0) surfaces.push(normalizedAlias);
  }

  const text = typeof candidate.text === "string" ? candidate.text : "";
  for (const run of properNameRuns(text)) surfaces.push(run);

  const textTokens = normalizeText(text)
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((token) => token.length > 0);
  const windowSize = Math.max(1, nameTokens(normalizeText(requestedSubject)).length);
  for (let i = 0; i + windowSize <= textTokens.length; i += 1) {
    surfaces.push(textTokens.slice(i, i + windowSize).join(" "));
  }

  return surfaces;
}

function isNearNameMismatchCandidate(
  candidate: SubjectEvidenceCandidate,
  requestedSubject: string,
): boolean {
  if (normalizeText(requestedSubject).length === 0) return false;
  for (const surface of nearNameSurfaces(candidate, requestedSubject)) {
    if (isNearNameVariant(requestedSubject, surface)) return true;
  }
  const text = typeof candidate.text === "string" ? candidate.text : "";
  if (text.length > 0 && containsBoundaryMatch(text, requestedSubject)) {
    return true;
  }
  return false;
}

function pushUnique(ids: string[], seen: Set<string>, id: string): void {
  if (seen.has(id)) return;
  seen.add(id);
  ids.push(id);
}

export function bindSubjectMentionsToScope(input: {
  requestedSubject: string;
  permittedScopes: readonly string[];
  candidates: readonly SubjectEvidenceCandidate[];
}): SubjectBindingResult {
  const rawInput =
    input !== null && typeof input === "object"
      ? (input as {
          requestedSubject?: unknown;
          permittedScopes?: unknown;
          candidates?: unknown;
        })
      : {};
  const requestedSubject =
    typeof rawInput.requestedSubject === "string"
      ? rawInput.requestedSubject
      : "";
  const normalizedRequested = normalizeText(requestedSubject);
  if (normalizedRequested.length === 0) {
    return {
      schema: P76_SUBJECT_BINDING_SCHEMA,
      bound: false,
      matchedCandidateIds: [],
      rejectedNearNameIds: [],
      rejectedOutOfScopeIds: [],
      reason: "subject_missing",
    };
  }

  const permittedScopes = Array.isArray(rawInput.permittedScopes)
    ? rawInput.permittedScopes.filter(
        (scope): scope is string => typeof scope === "string",
      )
    : [];
  const permittedScopeSet = new Set(permittedScopes);
  const wildcardPermitted = permittedScopeSet.has("*");
  const noPermittedScopes = permittedScopes.every(
    (scope) => scope.trim().length === 0,
  );
  const rawCandidates = Array.isArray(rawInput.candidates)
    ? rawInput.candidates
    : [];

  const matchedCandidateIds: string[] = [];
  const rejectedNearNameIds: string[] = [];
  const rejectedOutOfScopeIds: string[] = [];
  const matchedSeen = new Set<string>();
  const nearSeen = new Set<string>();
  const outOfScopeSeen = new Set<string>();
  const seenCandidateIds = new Set<string>();

  let matchedExact = false;
  let matchedAlias = false;

  for (const rawCandidate of rawCandidates) {
    if (rawCandidate === null || typeof rawCandidate !== "object") continue;
    const candidate = rawCandidate as SubjectEvidenceCandidate;
    const id = typeof candidate.id === "string" ? candidate.id : "";
    if (id.trim().length === 0) continue;
    if (seenCandidateIds.has(id)) continue;
    seenCandidateIds.add(id);

    const candidateScope =
      typeof candidate.scopeId === "string" ? candidate.scopeId : "";
    const inScope =
      candidateScope.trim().length > 0 &&
      (wildcardPermitted || permittedScopeSet.has(candidateScope));
    const match = matchesExactOrAlias(
      candidate,
      requestedSubject,
      normalizedRequested,
    );

    if (!inScope) {
      if (
        noPermittedScopes ||
        match !== null ||
        isNearNameMismatchCandidate(candidate, requestedSubject)
      ) {
        pushUnique(rejectedOutOfScopeIds, outOfScopeSeen, id);
      }
      continue;
    }

    if (match === "exact") {
      matchedExact = true;
      pushUnique(matchedCandidateIds, matchedSeen, id);
      continue;
    }
    if (match === "alias") {
      matchedAlias = true;
      pushUnique(matchedCandidateIds, matchedSeen, id);
      continue;
    }
    if (isNearNameMismatchCandidate(candidate, requestedSubject)) {
      pushUnique(rejectedNearNameIds, nearSeen, id);
    }
  }

  const bound = matchedCandidateIds.length > 0;
  let reason: SubjectBindingResult["reason"];
  if (bound) {
    reason = matchedExact ? "bound_exact" : matchedAlias ? "bound_verified_alias" : "subject_missing";
  } else if (rejectedNearNameIds.length > 0) {
    reason = "near_name_mismatch";
  } else if (rejectedOutOfScopeIds.length > 0) {
    reason = "scope_denied";
  } else {
    reason = "subject_missing";
  }

  return {
    schema: P76_SUBJECT_BINDING_SCHEMA,
    bound,
    matchedCandidateIds,
    rejectedNearNameIds,
    rejectedOutOfScopeIds,
    reason,
  };
}
