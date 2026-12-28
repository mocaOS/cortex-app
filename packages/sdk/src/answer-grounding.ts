/**
 * Grounding verification for `cortex/answer@1`.
 *
 * A quote match establishes provenance, not entailment: every cited span must
 * re-slice the exact parent revision byte-for-byte, and every claim must carry
 * only verified support references before an answer is rendered.
 */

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
      let parent = parentContents.get(scopedKey);
      if (parent === undefined) parent = parentContents.get(source["evidenceId"]);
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
        } else if (locatorValid && typeof quote === "string" && quote.length > 0) {
          const parentBytes = UTF8.encode(parent["content"]);
          const locator = source["locator"] as { unit: string; start: number; end: number };
          const start = locator.start;
          const end = locator.end;
          if (start > parentBytes.length || end > parentBytes.length) {
            errors.push(
              `${label}: locator out of range [${start}, ${end}) for ${parentBytes.length} bytes`,
            );
          } else {
            const sliced = parentBytes.subarray(start, end);
            let decoded: string | undefined;
            try {
              decoded = UTF8_DECODER.decode(sliced);
            } catch {
              errors.push(`${label}: locator splits an invalid UTF-8 sequence`);
            }
            const quoteBytes = UTF8.encode(quote);
            if (decoded !== undefined && (!sameBytes(sliced, quoteBytes) || decoded !== quote)) {
              errors.push(`${label}: quote does not match parent bytes at locator`);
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
