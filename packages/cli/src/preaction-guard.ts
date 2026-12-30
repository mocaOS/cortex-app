/**
 * Wave 108 read-only pre-action envelope loader and live check bridge.
 * No storage writes, no registry, no network.
 */
import { existsSync, readFileSync } from "node:fs";
import type {
  CortexEngine,
  HandoffActionEnvelope,
  PreActionRevalidationResult,
} from "@mocaos/cortex-core";

export const PREACTION_CHECK_SCHEMA = "cortex/preaction-check@1" as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function loadPreActionEnvelope(
  path: string,
): HandoffActionEnvelope | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `preaction envelope is not valid JSON: ${(error as Error).message}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new Error("preaction envelope must be a JSON object");
  }
  if (
    !isNonEmptyString(parsed.handoffId) ||
    !isNonEmptyString(parsed.taskKey) ||
    !isNonEmptyString(parsed.scopeId) ||
    !isNonEmptyString(parsed.recipientPrincipalId) ||
    !Array.isArray(parsed.dependencies)
  ) {
    throw new Error(
      "preaction envelope requires handoffId, taskKey, scopeId, recipientPrincipalId and dependencies[]",
    );
  }
  const dependencies = parsed.dependencies.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`preaction envelope dependencies[${index}] must be an object`);
    }
    if (
      !isNonEmptyString(entry.decisionId) ||
      !isNonEmptyString(entry.scopeId) ||
      !Array.isArray(entry.evidenceIds) ||
      !Array.isArray(entry.beliefIds) ||
      typeof entry.seenRevision !== "string"
    ) {
      throw new Error(
        `preaction envelope dependencies[${index}] requires decisionId, scopeId, evidenceIds[], beliefIds[], seenRevision`,
      );
    }
    return {
      decisionId: entry.decisionId,
      scopeId: entry.scopeId,
      evidenceIds: entry.evidenceIds.filter((id): id is string => typeof id === "string"),
      beliefIds: entry.beliefIds.filter((id): id is string => typeof id === "string"),
      seenRevision: entry.seenRevision,
    };
  });
  return {
    handoffId: parsed.handoffId,
    taskKey: parsed.taskKey,
    scopeId: parsed.scopeId,
    recipientPrincipalId: parsed.recipientPrincipalId,
    dependencies,
  };
}

export function checkLoadedPreActionEnvelope(
  engine: CortexEngine,
  callerPrincipalId: string,
  envelope: HandoffActionEnvelope,
): PreActionRevalidationResult {
  return engine.revalidateHandoffBeforeAction(envelope, callerPrincipalId);
}
