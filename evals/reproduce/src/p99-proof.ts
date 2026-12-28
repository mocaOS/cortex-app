/**
 * P99 Answers — independent labeled proof oracle and UTF-8 byte re-slice driver.
 *
 * Assesses a `cortex/answer@1` packet labeled `supported` against frozen parent
 * revisions and independently declared required facts. Every required claim
 * must appear under its exact label with a linked quote whose evidence ID
 * matches; every cited quote is re-sliced from the real parent content with a
 * half-open UTF-8 byte locator and checked against scope and revision.
 *
 * Deliberately independent of the production SDK validators: no production
 * module is imported. Empty proofs, unsupported extra claims/sources, wrong
 * support and duplicated alternatives are rejected.
 */

export interface ProofParent {
  scopeId: string;
  evidenceId: string;
  revision: string;
  content: string;
}

export interface RequiredProofFact {
  claim: string;
  quote: string;
  evidenceId: string;
}

export interface ProofAssessment {
  ok: boolean;
  missing: string[];
}

const ANSWER_SCHEMA = "cortex/answer@1";
const STOP_REASONS: ReadonlySet<string> = new Set([
  "covered",
  "repeated_support",
  "missing_authority",
  "contested",
  "no_gain",
  "deadline",
  "cancelled",
  "budget_exhausted",
  "unsupported_capability",
  "invalid_generation",
]);
const MAX_RECALL_CALLS = 3;
const MAX_COMPOSITION_CALLS = 1;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function validClock(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function alternativeKey(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const text = value["text"];
  if (!nonEmptyString(text)) return null;
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

interface ParsedSource {
  ref: string;
  scopeId: string;
  evidenceId: string;
  revision: string;
  quote: string;
  start: number;
  end: number;
  valid: boolean;
}

interface ParsedClaim {
  text: string;
  support: string[];
}

export function assessProof(
  packet: unknown,
  parents: readonly ProofParent[],
  required: readonly RequiredProofFact[],
): ProofAssessment {
  const missing: string[] = [];
  const push = (message: string): void => {
    if (!missing.includes(message)) missing.push(message);
  };

  const parentList: ProofParent[] = [];
  if (!Array.isArray(parents)) {
    push("parents: parent table is not an array");
  } else {
    for (let index = 0; index < parents.length; index += 1) {
      const rawParent: unknown = parents[index];
      if (!isRecord(rawParent)) {
        push(`parents: entry ${index} is not an object`);
        continue;
      }
      const scopeId = rawParent["scopeId"];
      const evidenceId = rawParent["evidenceId"];
      const revision = rawParent["revision"];
      const content = rawParent["content"];
      if (!nonEmptyString(scopeId)) {
        push(`parents: entry ${index} has invalid scopeId`);
        continue;
      }
      if (!nonEmptyString(evidenceId)) {
        push(`parents: entry ${index} has invalid evidenceId`);
        continue;
      }
      if (!nonEmptyString(revision)) {
        push(`parents: entry ${index} has invalid revision`);
        continue;
      }
      if (typeof content !== "string") {
        push(`parents: entry ${index} has invalid content`);
        continue;
      }
      parentList.push({ scopeId, evidenceId, revision, content });
    }
  }

  const requiredList: RequiredProofFact[] = [];
  if (!Array.isArray(required)) {
    push("required: required fact list is not an array");
  } else {
    for (let index = 0; index < required.length; index += 1) {
      const rawRequired: unknown = required[index];
      if (!isRecord(rawRequired)) {
        push(`required: entry ${index} is not an object`);
        continue;
      }
      const claim = rawRequired["claim"];
      const quote = rawRequired["quote"];
      const evidenceId = rawRequired["evidenceId"];
      if (!nonEmptyString(claim)) {
        push(`required: entry ${index} has invalid claim`);
        continue;
      }
      if (!nonEmptyString(quote)) {
        push(`required: entry ${index} has invalid quote`);
        continue;
      }
      if (!nonEmptyString(evidenceId)) {
        push(`required: entry ${index} has invalid evidenceId`);
        continue;
      }
      requiredList.push({ claim, quote, evidenceId });
    }
  }

  if (!isRecord(packet)) {
    push("packet: answer packet is not an object");
    return { ok: false, missing };
  }

  if (packet["schema"] !== ANSWER_SCHEMA) {
    push(`packet: schema must be ${ANSWER_SCHEMA}`);
  }
  if (packet["instruction"] !== false) {
    push("packet: instruction must be false");
  }
  if (packet["outcome"] !== "supported") {
    push("packet: outcome must be supported");
  }
  const stop = packet["stop"];
  if (typeof stop !== "string" || !STOP_REASONS.has(stop)) {
    push("packet: stop reason is invalid");
  }

  const declaredMissing = packet["missing"];
  if (!hasOwn(packet, "missing")) {
    push("packet: missing array is required");
  } else if (!Array.isArray(declaredMissing)) {
    push("packet: missing must be an array");
  } else {
    for (let index = 0; index < declaredMissing.length; index += 1) {
      const entry: unknown = declaredMissing[index];
      if (!nonEmptyString(entry)) {
        push("packet: missing entries must be non-empty strings");
      } else {
        push(`declared missing facet: ${entry}`);
      }
    }
    if (declaredMissing.length > 0) {
      push("packet: supported answer must not declare missing facets");
    }
  }

  const calls = packet["calls"];
  if (!isRecord(calls)) {
    push("packet: calls must be an object");
  } else {
    const recall = calls["recall"];
    const composition = calls["composition"];
    if (!nonNegativeSafeInteger(recall) || recall > MAX_RECALL_CALLS) {
      push("packet: calls.recall must be an integer between 0 and 3");
    }
    if (!nonNegativeSafeInteger(composition) || composition > MAX_COMPOSITION_CALLS) {
      push("packet: calls.composition must be an integer between 0 and 1");
    }
  }

  if (hasOwn(packet, "clarification") && packet["clarification"] !== undefined) {
    if (!nonEmptyString(packet["clarification"])) {
      push("packet: clarification must be a non-empty string");
    }
  }

  if (hasOwn(packet, "alternatives") && packet["alternatives"] !== undefined) {
    const alternatives = packet["alternatives"];
    if (!Array.isArray(alternatives)) {
      push("packet: alternatives must be an array");
    } else {
      if (alternatives.length > 0) {
        push("packet: supported answer must not carry alternatives");
      }
      const seenAlternatives = new Set<string>();
      for (let index = 0; index < alternatives.length; index += 1) {
        const candidate: unknown = alternatives[index];
        const key = alternativeKey(candidate);
        if (key === null) {
          push(`packet: alternative ${index} is malformed`);
          continue;
        }
        if (seenAlternatives.has(key)) {
          push(`duplicate alternatives: alternative ${index} repeats the same claim`);
        }
        seenAlternatives.add(key);
      }
    }
  }

  const parsedSources = new Map<string, ParsedSource>();
  const rawSources = packet["sources"];
  if (!Array.isArray(rawSources)) {
    push("packet: sources must be an array");
  } else if (rawSources.length === 0) {
    push("empty proof: answer has no sources");
  } else {
    for (let index = 0; index < rawSources.length; index += 1) {
      const rawSource: unknown = rawSources[index];
      const label = `source ${index}`;
      if (!isRecord(rawSource)) {
        push(`${label}: entry is not an object`);
        continue;
      }
      const ref = rawSource["ref"];
      if (!nonEmptyString(ref)) {
        push(`${label}: invalid ref`);
        continue;
      }
      const scopeId = rawSource["scopeId"];
      const evidenceId = rawSource["evidenceId"];
      const revision = rawSource["revision"];
      const quote = rawSource["quote"];
      const locator = rawSource["locator"];
      let valid = true;

      let safeScope = "";
      if (nonEmptyString(scopeId)) safeScope = scopeId;
      else {
        push(`source ${ref}: invalid scopeId`);
        valid = false;
      }
      let safeEvidence = "";
      if (nonEmptyString(evidenceId)) safeEvidence = evidenceId;
      else {
        push(`source ${ref}: invalid evidenceId`);
        valid = false;
      }
      let safeRevision = "";
      if (nonEmptyString(revision)) safeRevision = revision;
      else {
        push(`source ${ref}: invalid revision`);
        valid = false;
      }
      let safeQuote = "";
      if (nonEmptyString(quote)) safeQuote = quote;
      else {
        push(`source ${ref}: invalid quote`);
        valid = false;
      }

      let start = 0;
      let end = 0;
      if (!isRecord(locator)) {
        push(`source ${ref}: locator must be an object`);
        valid = false;
      } else {
        if (locator["unit"] !== "utf8_byte") {
          push(`source ${ref}: locator unit must be utf8_byte`);
          valid = false;
        }
        const rawStart = locator["start"];
        const rawEnd = locator["end"];
        if (!nonNegativeSafeInteger(rawStart)) {
          push(`source ${ref}: locator start must be a non-negative safe integer`);
          valid = false;
        } else if (!nonNegativeSafeInteger(rawEnd)) {
          push(`source ${ref}: locator end must be a non-negative safe integer`);
          valid = false;
        } else if (rawEnd <= rawStart) {
          push(`source ${ref}: locator must satisfy start < end`);
          valid = false;
        } else {
          start = rawStart;
          end = rawEnd;
        }
      }

      for (const clock of ["validAt", "recordedAt"] as const) {
        if (hasOwn(rawSource, clock) && !validClock(rawSource[clock])) {
          push(`source ${ref}: invalid ${clock}`);
          valid = false;
        }
      }

      const existing = parsedSources.get(ref);
      if (existing !== undefined) {
        push(`source ${ref}: duplicate source ref`);
        existing.valid = false;
        continue;
      }
      const entry: ParsedSource = {
        ref,
        scopeId: safeScope,
        evidenceId: safeEvidence,
        revision: safeRevision,
        quote: safeQuote,
        start,
        end,
        valid,
      };
      parsedSources.set(ref, entry);

      if (!entry.valid) continue;

      const matches = parentList.filter(
        (parent) =>
          parent.scopeId === entry.scopeId &&
          parent.evidenceId === entry.evidenceId &&
          parent.revision === entry.revision,
      );
      let parent: ProofParent | undefined;
      if (matches.length > 0) {
        const first = matches[0];
        if (first !== undefined && matches.every((match) => match.content === first.content)) {
          parent = first;
        } else {
          push(
            `source ${ref}: ambiguous parent records for ${entry.scopeId}::${entry.evidenceId} at revision ${entry.revision}`,
          );
        }
      } else {
        const sameScopeEvidence = parentList.some(
          (candidate) =>
            candidate.scopeId === entry.scopeId && candidate.evidenceId === entry.evidenceId,
        );
        const sameEvidence = parentList.some(
          (candidate) => candidate.evidenceId === entry.evidenceId,
        );
        if (sameScopeEvidence) {
          push(
            `source ${ref}: wrong revision ${entry.revision} for ${entry.scopeId}::${entry.evidenceId}`,
          );
        } else if (sameEvidence) {
          push(`source ${ref}: wrong scope ${entry.scopeId} for evidence ${entry.evidenceId}`);
        } else {
          push(`source ${ref}: missing parent ${entry.scopeId}::${entry.evidenceId}`);
        }
      }

      if (parent === undefined) {
        entry.valid = false;
        continue;
      }

      const parentBytes = UTF8_ENCODER.encode(parent.content);
      if (entry.start > parentBytes.byteLength || entry.end > parentBytes.byteLength) {
        push(
          `source ${ref}: locator [${entry.start},${entry.end}) exceeds ${parentBytes.byteLength} bytes`,
        );
        entry.valid = false;
        continue;
      }
      const sliced = parentBytes.subarray(entry.start, entry.end);
      let decoded: string | undefined;
      try {
        decoded = UTF8_DECODER.decode(sliced);
      } catch {
        push(`source ${ref}: locator splits a UTF-8 sequence`);
        entry.valid = false;
        continue;
      }
      const quoteBytes = UTF8_ENCODER.encode(entry.quote);
      if (decoded !== entry.quote || !sameBytes(sliced, quoteBytes)) {
        push(
          `source ${ref}: quote does not match parent UTF-8 byte slice [${entry.start},${entry.end})`,
        );
        entry.valid = false;
      }
    }
  }

  const parsedClaims: ParsedClaim[] = [];
  const referencedRefs = new Set<string>();
  const rawClaims = packet["claims"];
  if (!Array.isArray(rawClaims)) {
    push("packet: claims must be an array");
  } else if (rawClaims.length === 0) {
    push("empty proof: answer has no claims");
  } else {
    for (let index = 0; index < rawClaims.length; index += 1) {
      const rawClaim: unknown = rawClaims[index];
      if (!isRecord(rawClaim)) {
        push(`claim ${index}: entry is not an object`);
        continue;
      }
      const text = rawClaim["text"];
      if (!nonEmptyString(text)) {
        push(`claim ${index}: text must be a non-empty string`);
        continue;
      }
      const support = rawClaim["support"];
      if (!Array.isArray(support) || support.length === 0) {
        push(`claim ${index}: support must be a non-empty array of source refs`);
        continue;
      }
      const refs: string[] = [];
      const seenRefs = new Set<string>();
      for (let supportIndex = 0; supportIndex < support.length; supportIndex += 1) {
        const ref: unknown = support[supportIndex];
        if (!nonEmptyString(ref)) {
          push(`claim ${index}: support ref must be a non-empty string`);
          continue;
        }
        if (seenRefs.has(ref)) {
          push(`claim ${index}: duplicate support ref ${ref}`);
          continue;
        }
        seenRefs.add(ref);
        refs.push(ref);
        referencedRefs.add(ref);
        const source = parsedSources.get(ref);
        if (source === undefined) {
          push(`claim ${index}: unknown support ref ${ref}`);
        } else if (!source.valid) {
          push(`claim ${index}: support ref ${ref} is not byte-verified against a real parent`);
        }
      }
      parsedClaims.push({ text, support: refs });
    }
  }

  const claimTextCounts = new Map<string, number>();
  for (const claim of parsedClaims) {
    claimTextCounts.set(claim.text, (claimTextCounts.get(claim.text) ?? 0) + 1);
  }
  for (const [text, count] of claimTextCounts) {
    if (count > 1) push(`duplicate claim text: ${text}`);
  }

  for (const ref of parsedSources.keys()) {
    if (!referencedRefs.has(ref)) {
      push(`unsupported extra source: ${ref} is not linked to any claim`);
    }
  }

  const requiredByClaim = new Map<string, RequiredProofFact[]>();
  for (const fact of requiredList) {
    const existing = requiredByClaim.get(fact.claim);
    if (existing === undefined) requiredByClaim.set(fact.claim, [fact]);
    else existing.push(fact);
  }

  for (const claim of parsedClaims) {
    if (!requiredByClaim.has(claim.text)) {
      push(`unsupported extra claim: ${claim.text}`);
    }
  }

  for (const claim of parsedClaims) {
    const allowedFacts = requiredByClaim.get(claim.text);
    if (allowedFacts === undefined) continue;
    for (const ref of claim.support) {
      const source = parsedSources.get(ref);
      if (source === undefined || !source.valid) continue;
      const matchesRequired = allowedFacts.some(
        (fact) => fact.evidenceId === source.evidenceId && fact.quote === source.quote,
      );
      if (!matchesRequired) {
        push(`unsupported extra support for claim: ${claim.text} (source ${ref})`);
      }
    }
  }

  for (const fact of requiredList) {
    const matchingClaims = parsedClaims.filter((claim) => claim.text === fact.claim);
    if (matchingClaims.length === 0) {
      push(`missing required claim: ${fact.claim}`);
      continue;
    }
    let linked = false;
    for (const claim of matchingClaims) {
      for (const ref of claim.support) {
        const source = parsedSources.get(ref);
        if (
          source !== undefined &&
          source.valid &&
          source.evidenceId === fact.evidenceId &&
          source.quote === fact.quote
        ) {
          linked = true;
        }
      }
    }
    if (!linked) {
      push(`missing linked quote for required claim: ${fact.claim}`);
    }
  }

  return { ok: missing.length === 0, missing };
}
