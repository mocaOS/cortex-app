/**
 * Portable wire-case observer for `cortex/wire-cases@1`.
 *
 * Dispatches a case only by its `family` and raw wire text through existing
 * public validators/renderers. Never reads `expected` or branches on case IDs.
 */
import {
  buildCortexContextBlock,
  validateCortexAnswer,
  validateResolutionTransport,
  type CortexContextSource,
  type ResolutionTransportContext,
} from "@mocaos/cortex-client";
import {
  recallRestrictionReceiptMatches,
  requestedRecallRestrictionFields,
  verifyCanonicalRecallFence,
} from "@mocaos/cortex-core";

export type WireObservationFamily =
  | "answer"
  | "fence"
  | "resolution"
  | "restrictions";

export interface WireObservation {
  ok: boolean;
  code?: string;
  rendered?: string;
  unsupported?: boolean;
}

const FAMILIES: ReadonlySet<string> = new Set([
  "answer",
  "fence",
  "resolution",
  "restrictions",
]);
const OBSERVATION_KEYS: ReadonlySet<string> = new Set([
  "ok",
  "code",
  "rendered",
  "unsupported",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringIssue(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`wire observation: ${label} must be a non-empty string`);
  }
  return value;
}

export function validateWireObservation(value: unknown): WireObservation {
  if (!isRecord(value)) {
    throw new Error("wire observation must be an object");
  }
  for (const key of Object.keys(value)) {
    if (!OBSERVATION_KEYS.has(key)) {
      throw new Error(`wire observation has unexpected field ${JSON.stringify(key)}`);
    }
  }
  const ok = value["ok"];
  if (typeof ok !== "boolean") {
    throw new Error("wire observation: ok must be a boolean");
  }
  const observation: WireObservation = { ok };
  if (Object.prototype.hasOwnProperty.call(value, "code")) {
    observation.code = readStringIssue(value["code"], "code");
  }
  if (Object.prototype.hasOwnProperty.call(value, "rendered")) {
    const rendered = value["rendered"];
    if (typeof rendered !== "string") {
      throw new Error("wire observation: rendered must be a string");
    }
    observation.rendered = rendered;
  }
  if (Object.prototype.hasOwnProperty.call(value, "unsupported")) {
    const unsupported = value["unsupported"];
    if (typeof unsupported !== "boolean") {
      throw new Error("wire observation: unsupported must be a boolean");
    }
    observation.unsupported = unsupported;
  }
  return observation;
}

function readCase(c: unknown): { family: WireObservationFamily; wire: string } {
  if (!isRecord(c)) {
    throw new Error("wire case must be an object");
  }
  const family = c["family"];
  if (typeof family !== "string" || !FAMILIES.has(family)) {
    throw new Error(`wire case family is invalid: ${String(family)}`);
  }
  const wire = c["wire"];
  if (typeof wire !== "string") {
    throw new Error("wire case wire must be a string");
  }
  return { family: family as WireObservationFamily, wire };
}

function parseWire(wire: string): unknown {
  try {
    return JSON.parse(wire);
  } catch (error) {
    throw new Error(
      `wire case is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function readIssues(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} validator returned a non-array result`);
  }
  const issues: string[] = [];
  for (const entry of value) {
    issues.push(readStringIssue(entry, `${label} issue`));
  }
  return issues;
}

function observeAnswer(wire: unknown): WireObservation {
  const raw: unknown = validateCortexAnswer(wire);
  if (!isRecord(raw) || !Array.isArray(raw["errors"])) {
    throw new Error("answer validator returned an ill-formed result");
  }
  const ok = raw["ok"];
  if (typeof ok !== "boolean") {
    throw new Error("answer validator returned an ill-formed result");
  }
  const errors = readIssues(raw["errors"], "answer");
  if (ok) {
    if (errors.length !== 0) {
      throw new Error("answer validator returned ok=true with errors");
    }
    return { ok: true };
  }
  if (errors.length === 0) {
    throw new Error("answer validator returned ok=false without an error code");
  }
  return { ok: false, code: errors[0]! };
}

function observeFence(wire: unknown): WireObservation {
  if (!isRecord(wire) || !Array.isArray(wire["items"])) {
    return { ok: false, code: "items_required" };
  }
  const rendered: unknown = buildCortexContextBlock(
    wire as unknown as CortexContextSource,
  );
  if (typeof rendered !== "string") {
    throw new Error("fence renderer returned a non-string result");
  }
  if (rendered !== "" && !verifyCanonicalRecallFence(rendered).ok) {
    return { ok: false, code: "fence_not_single" };
  }
  return { ok: true, rendered };
}

function observeResolution(wire: unknown): WireObservation {
  let resolution: unknown = wire;
  let context: ResolutionTransportContext = {};
  if (isRecord(wire)) {
    if (Object.prototype.hasOwnProperty.call(wire, "resolution")) {
      resolution = wire["resolution"];
    }
    const rawContext = wire["context"];
    if (isRecord(rawContext)) {
      context = rawContext as unknown as ResolutionTransportContext;
    }
  }
  const issues = readIssues(
    validateResolutionTransport(resolution, context),
    "resolution",
  );
  if (issues.length === 0) return { ok: true };
  return { ok: false, code: issues[0]! };
}

function observeRestrictions(wire: unknown): WireObservation {
  if (!isRecord(wire)) {
    throw new Error("restrictions wire must be an object");
  }
  const request = isRecord(wire["request"]) ? wire["request"] : {};
  const requested = requestedRecallRestrictionFields(
    request as unknown as Parameters<typeof requestedRecallRestrictionFields>[0],
  );
  const matched: unknown = recallRestrictionReceiptMatches(
    requested,
    wire["response"],
  );
  if (typeof matched !== "boolean") {
    throw new Error("restriction receipt helper returned a non-boolean result");
  }
  if (matched) return { ok: true };
  return { ok: false, code: "recall.unsupported" };
}

export function observeWireCase(c: unknown): WireObservation {
  const { family, wire } = readCase(c);
  const parsed = parseWire(wire);
  let observed: WireObservation;
  if (family === "answer") observed = observeAnswer(parsed);
  else if (family === "fence") observed = observeFence(parsed);
  else if (family === "resolution") observed = observeResolution(parsed);
  else observed = observeRestrictions(parsed);
  return validateWireObservation(observed);
}

export default observeWireCase;
