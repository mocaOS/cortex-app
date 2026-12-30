/**
 * Grounding verification for `cortex/answer@1`.
 *
 * A quote match establishes provenance, not entailment: every cited span must
 * re-slice the exact parent revision byte-for-byte, and every claim must carry
 * only verified support references before an answer is rendered.
 */

import {
  parseDeclaredQuantities,
  parseRationalValue,
  sha256Hex,
  verifyUtf8ByteSpan,
} from "@mocaos/cortex-core";
import { hasExactTotalClaim } from "./answer-contract.ts";

export type GroundingClaim = { text: string; support: readonly string[] };
export type GroundingAnswer = {
  schema: string;
  instruction: boolean;
  outcome: string;
  stop: string;
  claims: readonly GroundingClaim[];
  sources: readonly {
    ref: string; scopeId: string; evidenceId: string; revision: string; quote: string;
    locator: { unit: "utf8_byte"; start: number; end: number };
    validAt?: string | number; recordedAt?: string | number; sourceUri?: string; contentHash?: string;
  }[];
  missing: readonly string[];
  calls: { recall: number; composition: number };
  clarification?: string;
  alternatives?: readonly GroundingClaim[];
};

export type ParentContent = {
  scopeId: string;
  revision: string;
  content: string;
  evidenceId?: string;
  contentHash?: string;
  byteStart?: number;
  byteEnd?: number;
};

const hasOwn = (record: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const UTF8 = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function verifyAnswerGrounding(
  answer: GroundingAnswer,
  parentContents: ReadonlyMap<string, ParentContent>,
): { ok: boolean; errors: string[] } {
  if (!isRecord(answer)) return { ok: false, errors: ["answer must be an object"] };
  if (!parentContents || typeof parentContents.get !== "function") {
    return { ok: false, errors: ["parentContents must be a map"] };
  }
  const errors: string[] = [];
  const verifiedRefs = new Set<string>();
  const seenRefs = new Set<string>();

  if (!Array.isArray(answer.sources)) {
    return { ok: false, errors: ["answer sources must be an array"] };
  }
  if (hasOwn(answer, "schema") && answer.schema !== "cortex/answer@1") {
    errors.push("answer schema must be cortex/answer@1");
  }
  if (hasOwn(answer, "instruction") && answer.instruction !== false) {
    errors.push("instruction must be false");
  }

  for (let index = 0; index < answer.sources.length; index += 1) {
    const source = answer.sources[index];
    if (!isRecord(source)) {
      errors.push(`source ${index}: missing source record`);
      continue;
    }
    const before = errors.length;
    const ref = typeof source["ref"] === "string" && source["ref"].length > 0
      ? source["ref"]
      : `#${index}`;
    const label = `source ${ref}`;

    if (!nonEmpty(source["ref"])) errors.push(`${label}: invalid ref`);
    else if (seenRefs.has(source["ref"])) errors.push(`${label}: duplicate ref`);
    else seenRefs.add(source["ref"]);

    if (!nonEmpty(source["scopeId"])) errors.push(`${label}: invalid scopeId`);
    if (!nonEmpty(source["revision"])) errors.push(`${label}: invalid revision`);
    if (!nonEmpty(source["evidenceId"])) errors.push(`${label}: invalid evidenceId`);
    const quote = source["quote"];
    if (typeof quote !== "string" || quote.trim().length === 0) errors.push(`${label}: invalid quote`);

    const locator = source["locator"];
    let locatorValid = true;
    if (!isRecord(locator) || !hasOwn(locator, "unit") || locator["unit"] !== "utf8_byte") {
      errors.push(`${label}: locator unit must be utf8_byte`);
      locatorValid = false;
    } else {
      const start = hasOwn(locator, "start") ? locator["start"] : undefined;
      const end = hasOwn(locator, "end") ? locator["end"] : undefined;
      if (
        typeof start !== "number" || typeof end !== "number" ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || end <= start
      ) {
        errors.push(`${label}: invalid locator offsets`);
        locatorValid = false;
      }
    }

    if (nonEmpty(source["scopeId"]) && nonEmpty(source["evidenceId"])) {
      const scopedKey = `${source["scopeId"]}::${source["evidenceId"]}`;
      const revisionKey = `${scopedKey}::${source["revision"]}`;
      let parent = parentContents.get(revisionKey);
      if (parent === undefined) parent = parentContents.get(scopedKey);
      if (parent === undefined) {
        errors.push(`${label}: missing parent content for ${scopedKey}`);
      } else if (!isRecord(parent)) {
        errors.push(`${label}: invalid parent content for ${scopedKey}`);
      } else {
        if (parent["scopeId"] !== source["scopeId"]) {
          errors.push(`${label}: parent scope mismatch (wrong parent)`);
        }
        if (parent["revision"] !== source["revision"]) {
          errors.push(
            `${label}: stale revision (expected ${String(source["revision"])}, parent has ${String(parent["revision"])})`,
          );
        }
        if (
          hasOwn(parent, "evidenceId") &&
          parent["evidenceId"] !== undefined &&
          parent["evidenceId"] !== source["evidenceId"]
        ) {
          errors.push(`${label}: parent evidenceId mismatch (wrong parent)`);
        }
        if (typeof parent["content"] !== "string") {
          errors.push(`${label}: parent content must be a string`);
        } else {
          const parentText = parent["content"];
          const sourceHash = typeof source["contentHash"] === "string" ? source["contentHash"] : undefined;
          const parentHash = typeof parent["contentHash"] === "string" ? parent["contentHash"] : undefined;
          const revisionText = typeof source["revision"] === "string" ? source["revision"] : "";
          const digestPattern = /^[0-9a-f]{64}$/i;
          if (sourceHash !== undefined && parentHash !== undefined && sourceHash !== parentHash) {
            errors.push(`${label}: contentHash mismatch (wrong parent)`);
          }
          const effectiveHash = sourceHash ?? parentHash;
          if (effectiveHash !== undefined && digestPattern.test(effectiveHash)) {
            const actual = sha256Hex(parentText).toLowerCase();
            if (actual !== effectiveHash.toLowerCase()) {
              errors.push(`${label}: contentHash mismatch (parent digest does not match content)`);
            }
          }
          if (
            digestPattern.test(revisionText) &&
            (sourceHash !== undefined || digestPattern.test(String(parent["revision"] ?? "")))
          ) {
            const actual = sha256Hex(parentText).toLowerCase();
            if (actual !== revisionText.toLowerCase()) {
              errors.push(`${label}: stale revision (parent digest does not match revision)`);
            }
          }
          if (locatorValid && typeof quote === "string" && quote.length > 0) {
            const locator = source["locator"] as { unit: string; start: number; end: number };
            const verification = verifyUtf8ByteSpan(
              parentText,
              { unit: "utf8_byte", start: locator.start, end: locator.end },
              quote,
            );
            if (!verification.ok) {
              if (verification.reason === "out_of_range") {
                errors.push(
                  `${label}: locator out of range [${locator.start}, ${locator.end}) for ${UTF8.encode(parentText).length} bytes`,
                );
              } else if (
                verification.reason === "split_code_point" ||
                verification.reason === "invalid_utf8"
              ) {
                errors.push(
                  `${label}: locator splits an invalid UTF-8 sequence (split code point)`,
                );
              } else if (verification.reason === "invalid_offsets") {
                errors.push(`${label}: invalid locator offsets`);
              } else if (verification.reason === "invalid_unit") {
                errors.push(`${label}: locator unit must be utf8_byte`);
              } else {
                errors.push(`${label}: quote does not match parent bytes at locator`);
              }
            }
          }
        }
      }
    }

    if (nonEmpty(source["ref"]) && errors.length === before) verifiedRefs.add(source["ref"]);
  }

  const checkClaims = (claims: readonly GroundingClaim[] | undefined, kind: string): void => {
    if (claims === undefined) return;
    if (!Array.isArray(claims)) {
      errors.push(`${kind}s must be an array`);
      return;
    }
    for (let index = 0; index < claims.length; index += 1) {
      const claim = claims[index];
      const label = `${kind} ${index}`;
      if (!isRecord(claim)) {
        errors.push(`${label}: missing claim`);
        continue;
      }
      if (!nonEmpty(claim["text"])) errors.push(`${label}: invalid text`);
      const support = claim["support"];
      if (!Array.isArray(support) || support.length === 0) {
        errors.push(`${label}: no support refs`);
        continue;
      }
      for (const ref of support) {
        if (typeof ref !== "string" || !nonEmpty(ref) || !verifiedRefs.has(ref)) {
          errors.push(`${label}: support ref ${String(ref)} is not verified`);
        }
      }
    }
  };

  if (hasOwn(answer, "claims") && !Array.isArray(answer.claims)) {
    errors.push("claims must be an array");
  } else if (answer.claims !== undefined) {
    checkClaims(answer.claims, "claim");
  }
  if (hasOwn(answer, "alternatives") && answer.alternatives !== undefined) {
    checkClaims(answer.alternatives, "alternative");
  }

  return { ok: errors.length === 0, errors };
}

export type CompositionGroundingOptions = {
  registerClosed: boolean;
  baseMissing: readonly string[];
};

const COMPOSITION_ALLOWLIST: ReadonlySet<string> = new Set([
  "the", "a", "an", "and", "or", "of", "in", "on", "at", "for", "to", "from",
  "by", "with", "is", "are", "was", "were", "be", "been", "being", "it", "its",
  "this", "that", "these", "those", "has", "have", "had", "do", "does", "did",
  "as", "per", "about", "there", "here", "all", "only", "exactly", "just",
  "total", "also", "source", "sources", "evidence", "document", "documents",
  "policy", "policies", "rule", "rules", "states", "state", "says", "say",
  "reports", "report", "according", "laut", "quelle", "regel", "gilt",
  "applies", "apply", "effective", "date", "time", "value", "values", "status",
  "fact", "facts", "record", "records", "note", "notes", "summary", "answer",
  "claim", "claims", "result", "known", "may", "might", "can", "could", "will",
  "would", "should", "must", "than", "then", "not", "no", "never", "without",
  "none", "nor", "true", "false", "yes", "all", "any", "some", "each", "every",
]);

const GROUNDING_DENY_WORDS: ReadonlySet<string> = new Set([
  "not", "no", "never", "without", "none", "nor", "denied", "deny", "disallowed",
  "forbidden", "revoked", "invalid", "rejected", "false", "disabled", "closed",
  "except", "unless", "prohibited", "unapproved", "nicht", "kein", "keine",
  "ohne", "verboten",
]);

const GROUNDING_AFFIRM_WORDS: ReadonlySet<string> = new Set([
  "approved", "allowed", "permitted", "valid", "true", "enabled", "accepted",
  "authorized", "required", "must", "yes", "gultig", "erlaubt",
]);

function groundingStem(token: string): string {
  let value = token.normalize("NFKC").toLowerCase();
  if (value.length <= 3) return value;
  if (value.endsWith("ies") && value.length > 4) return `${value.slice(0, -3)}y`;
  for (const suffix of ["ing", "ers", "er", "ed", "es", "s", "ive", "ion", "ity", "ness", "ment"]) {
    if (value.endsWith(suffix) && value.length - suffix.length >= 3) {
      value = value.slice(0, -suffix.length);
      break;
    }
  }
  return value;
}

function groundingTokens(text: string): string[] {
  return (
    String(text ?? "")
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function groundingNumberValues(text: string): Array<{ raw: string; value: { num: bigint; den: bigint } }> {
  const out: Array<{ raw: string; value: { num: bigint; den: bigint } }> = [];
  const source = String(text ?? "");
  const regex =
    /(?<![\p{L}\p{N}])(?:\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d+)?)(?![\p{L}\p{N}])/gu;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source)) !== null) {
    const parsed = parseRationalValue(match[0] ?? "");
    if (parsed !== null) out.push({ raw: match[0]!, value: parsed });
  }
  return out;
}

function groundingHasDenyCue(tokens: readonly string[]): boolean {
  return tokens.some((token) => GROUNDING_DENY_WORDS.has(token));
}

function groundingAffirmCues(tokens: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const token of tokens) {
    const stem = groundingStem(token);
    if (GROUNDING_AFFIRM_WORDS.has(token) || GROUNDING_AFFIRM_WORDS.has(stem)) {
      out.add(stem);
    }
  }
  return out;
}

function groundingUnclosedRegister(sourceText: string): boolean {
  return /\bnot\s+all\b[^.]*\bknown\b|\bincomplete\b|\bnot\s+exhaustive\b|\bpartial\s+list\b|\bregister\s+is\s+open\b|\bmay\s+be\s+incomplete\b/iu.test(
    sourceText,
  );
}

function groundingExtractQuoted(text: string): string[] {
  const out: string[] = [];
  const regex = /"([^"\n]{2,})"|\u201c([^\u201d\n]{2,})\u201d|\u00ab([^\u00bb\n]{2,})\u00bb|`([^`\n]{2,})`/gu;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const value = match[1] ?? match[2] ?? match[3] ?? match[4] ?? "";
    if (value.trim().length > 0) out.push(value);
  }
  return out;
}

function collapseWhitespace(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function verifyCompositionGrounding(
  answer: GroundingAnswer,
  parentContents: ReadonlyMap<string, ParentContent>,
  options: CompositionGroundingOptions,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(answer)) return { ok: false, errors: ["answer must be an object"] };
  if (!parentContents || typeof parentContents.get !== "function") {
    return { ok: false, errors: ["parentContents must be a map"] };
  }
  if (answer.outcome === "supported" && Array.isArray(answer.missing) && answer.missing.length > 0) {
    errors.push("supported_missing_not_empty");
  }
  const sourcesByRef = new Map(
    (answer.sources ?? [])
      .filter((source) => isRecord(source) && nonEmpty(source.ref))
      .map((source) => [source.ref, source] as const),
  );

  const resolveCitedSource = (
    ref: string,
  ): { text: string; source: (typeof answer.sources)[number]; parentText: string } | null => {
    const source = sourcesByRef.get(ref);
    if (!source) return null;
    if (!nonEmpty(source.scopeId) || !nonEmpty(source.evidenceId) || !nonEmpty(source.revision)) {
      return null;
    }
    const scopedKey = `${source.scopeId}::${source.evidenceId}`;
    const revisionKey = `${scopedKey}::${source.revision}`;
    const parent = parentContents.get(revisionKey) ?? parentContents.get(scopedKey);
    if (!parent || typeof parent.content !== "string" || typeof source.quote !== "string") {
      return null;
    }
    const verification = verifyUtf8ByteSpan(
      parent.content,
      {
        unit: "utf8_byte",
        start: source.locator.start,
        end: source.locator.end,
      },
      source.quote,
    );
    if (!verification.ok) return null;
    return { text: source.quote, source, parentText: parent.content };
  };

  const checkClaim = (
    claim: GroundingClaim,
    kind: "claim" | "alternative",
    index: number,
  ): void => {
    const prefix = `${kind}_${index}`;
    const text = typeof claim.text === "string" ? claim.text : "";
    if (text.trim().length === 0) {
      errors.push(`${prefix}_empty_text`);
      return;
    }
    const support = Array.isArray(claim.support) ? claim.support : [];
    if (support.length === 0) {
      errors.push(`${prefix}_no_support`);
      return;
    }
    const cited: Array<{ text: string; source: (typeof answer.sources)[number] }> = [];
    for (const ref of support) {
      const resolved = typeof ref === "string" ? resolveCitedSource(ref) : null;
      if (resolved === null) {
        errors.push(`${prefix}_unsupported_ref`);
        continue;
      }
      cited.push({ text: resolved.text, source: resolved.source });
    }
    if (cited.length === 0) return;
    const citedText = cited.map((entry) => entry.text).join("\n");
    const citedNormalized = collapseWhitespace(citedText).toLowerCase();
    const claimTokens = groundingTokens(text);
    const sourceTokens = groundingTokens(citedText);
    const sourceTokenStems = new Set(sourceTokens.map(groundingStem));

    // (1) Numbers and units must be present in the cited source bytes.
    const sourceNumbers = groundingNumberValues(citedText);
    for (const claimNumber of groundingNumberValues(text)) {
      const found = sourceNumbers.some(
        (sourceNumber) =>
          sourceNumber.value.num === claimNumber.value.num &&
          sourceNumber.value.den === claimNumber.value.den,
      );
      if (!found) {
        errors.push(`${prefix}_unsupported_number`);
        break;
      }
    }
    const claimQuantities = parseDeclaredQuantities(text);
    const sourceQuantities = parseDeclaredQuantities(citedText);
    for (const claimQuantity of claimQuantities) {
      const matched = sourceQuantities.some((sourceQuantity) => {
        if (sourceQuantity.dimension !== claimQuantity.dimension) return false;
        if (
          claimQuantity.dimension === "currency" &&
          sourceQuantity.unitLabel.toUpperCase() !== claimQuantity.unitLabel.toUpperCase()
        ) {
          return false;
        }
        if (
          claimQuantity.dimension === "count" &&
          sourceQuantity.unitLabel !== claimQuantity.unitLabel
        ) {
          return false;
        }
        if (claimQuantity.low === null || sourceQuantity.low === null) return false;
        return (
          claimQuantity.low.num * sourceQuantity.low.den ===
            sourceQuantity.low.num * claimQuantity.low.den &&
          (claimQuantity.high === null || sourceQuantity.high === null
            ? claimQuantity.high === sourceQuantity.high
            : claimQuantity.high.num * sourceQuantity.high.den ===
              sourceQuantity.high.num * claimQuantity.high.den)
        );
      });
      if (!matched) {
        errors.push(`${prefix}_unsupported_unit`);
        break;
      }
    }

    // (2) Polarity / negation / status cues must not be introduced or flipped.
    const claimDeny = groundingHasDenyCue(claimTokens);
    const sourceDeny = groundingHasDenyCue(sourceTokens);
    if (claimDeny && !sourceDeny) {
      errors.push(`${prefix}_polarity_flip`);
    }
    const claimAffirm = groundingAffirmCues(claimTokens);
    const sourceAffirm = groundingAffirmCues(sourceTokens);
    for (const cue of claimAffirm) {
      if (!sourceAffirm.has(cue) || (sourceDeny && !claimDeny)) {
        errors.push(`${prefix}_polarity_flip`);
        break;
      }
    }

    // (3) Exact totals require a closed register with no unclosed marker.
    if (hasExactTotalClaim(text)) {
      const unclosed = cited.some((entry) => groundingUnclosedRegister(entry.text));
      if (!options.registerClosed || unclosed || (options.baseMissing ?? []).length > 0) {
        errors.push(`${prefix}_exact_total_without_closed_register`);
      }
    }

    // (4) Quoted spans must be verbatim (whitespace-collapsed) in cited source.
    for (const quoted of groundingExtractQuoted(text)) {
      const normalizedQuote = collapseWhitespace(quoted).toLowerCase();
      if (normalizedQuote.length >= 2 && !citedNormalized.includes(normalizedQuote)) {
        errors.push(`${prefix}_unverified_quote`);
        break;
      }
    }

    // (5) Salient content terms must be supported by cited source tokens.
    for (const token of claimTokens) {
      if (/^\d+$/u.test(token)) continue; // numbers handled above
      if (COMPOSITION_ALLOWLIST.has(token)) continue;
      if (
        GROUNDING_DENY_WORDS.has(token) ||
        GROUNDING_AFFIRM_WORDS.has(token)
      ) {
        continue;
      }
      const stem = groundingStem(token);
      if (COMPOSITION_ALLOWLIST.has(stem)) continue;
      if (GROUNDING_DENY_WORDS.has(stem) || GROUNDING_AFFIRM_WORDS.has(stem)) continue;
      if (!sourceTokenStems.has(stem)) {
        errors.push(`${prefix}_ungrounded_term:${token}`);
        break;
      }
    }

    // (6) A claim may not name another visible source's applicability id.
    for (const source of sourcesByRef.values()) {
      if (support.includes(source.ref)) continue;
      for (const identifier of [source.evidenceId, source.scopeId, source.revision]) {
        if (
          typeof identifier === "string" &&
          identifier.trim().length >= 4 &&
          text.includes(identifier)
        ) {
          errors.push(`${prefix}_wrong_applicability`);
          break;
        }
      }
    }

    // (7) Claims must not restate a missing field.
    const normalizedClaim = collapseWhitespace(text).toLowerCase();
    for (const missingEntry of options.baseMissing ?? []) {
      const normalizedMissing = collapseWhitespace(String(missingEntry ?? "")).toLowerCase();
      if (normalizedMissing.length > 0 && normalizedClaim.includes(normalizedMissing)) {
        errors.push(`${prefix}_restates_missing`);
        break;
      }
    }
  };

  if (Array.isArray(answer.claims)) {
    answer.claims.forEach((claim, index) => checkClaim(claim, "claim", index));
  }
  if (Array.isArray(answer.alternatives)) {
    answer.alternatives.forEach((claim, index) => checkClaim(claim, "alternative", index));
  }
  return { ok: errors.length === 0, errors };
}
