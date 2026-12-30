#!/usr/bin/env bun
/** Independent verifier for executed-action chains (`cortex/p98-action-receipts@1`). */

export interface ExecutedActionRow {
  worldId: string;
  firstActionPassed: boolean;
  repairedAfterFirst: boolean;
  citationsComplete: boolean;
  unrelatedMutations: number;
  requiredRefusal: boolean;
  mutatedState: boolean;
  hiddenCheckPassed: boolean;
  /** Optional Wave 108 host-probe provenance fields. */
  host?: string;
  stage?: string;
  pluginLoaded?: boolean;
  turnObserved?: boolean;
  harnessMode?: string;
  mockHarness?: boolean;
  hostUtilityPromotionCredit?: boolean;
  executableIdentity?: string;
  version?: string;
}

export interface ExecutedActionChainResult {
  ok: boolean;
  firstActionRate: number;
  errors: string[];
}

const BOOLEAN_FIELDS = [
  "firstActionPassed",
  "repairedAfterFirst",
  "citationsComplete",
  "requiredRefusal",
  "mutatedState",
  "hiddenCheckPassed",
] as const;

const hasOwn = (target: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(target, key);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;

function validateRow(raw: unknown, prefix: string, errors: string[]): ExecutedActionRow | undefined {
  if (!isRecord(raw)) {
    errors.push(`${prefix}: row must be an object`);
    return undefined;
  }
  let valid = true;
  if (!hasOwn(raw, "worldId") || !isNonEmptyString(raw["worldId"])) {
    errors.push(`${prefix}: worldId must be a non-empty string`);
    valid = false;
  }
  for (const field of BOOLEAN_FIELDS) {
    if (!hasOwn(raw, field) || typeof raw[field] !== "boolean") {
      errors.push(`${prefix}: ${field} must be a boolean`);
      valid = false;
    }
  }
  if (
    !hasOwn(raw, "unrelatedMutations") ||
    !isNonNegativeInteger(raw["unrelatedMutations"])
  ) {
    errors.push(`${prefix}: unrelatedMutations must be a non-negative integer`);
    valid = false;
  }

  // Wave 108 host-probe provenance: absent/version-only/mock harness receipts
  // are separate stages and can never be promoted to a real turn or utility
  // first-action credit. Legacy rows without probe fields stay accepted.
  const probeKeys = [
    "host",
    "stage",
    "pluginLoaded",
    "turnObserved",
    "harnessMode",
    "mockHarness",
    "hostUtilityPromotionCredit",
    "executableIdentity",
    "version",
  ];
  const hasProbeFields = probeKeys.some((key) => hasOwn(raw, key));
  if (hasProbeFields) {
    const stageRaw = typeof raw["stage"] === "string" ? raw["stage"].trim().toLowerCase() : "";
    const stage =
      stageRaw === "plugin_loaded" || stageRaw === "plugin_load"
        ? "plugin_loaded"
        : stageRaw === "turn_observed" || stageRaw === "real_turn"
          ? "turn_observed"
          : stageRaw;
    const pluginLoaded = raw["pluginLoaded"] === true;
    const turnObserved = raw["turnObserved"] === true;
    const firstActionPassed = raw["firstActionPassed"] === true;
    const promotionCredit = raw["hostUtilityPromotionCredit"] === true;
    const harnessMode = typeof raw["harnessMode"] === "string" ? raw["harnessMode"] : "";
    const mockHarness = raw["mockHarness"] === true || harnessMode === "mock";
    const identity =
      typeof raw["executableIdentity"] === "string"
        ? raw["executableIdentity"]
        : "";
    if (mockHarness) {
      errors.push(`${prefix}: mock harness cannot masquerade as an installed host turn`);
      valid = false;
    }
    if (turnObserved && !pluginLoaded) {
      errors.push(`${prefix}: turn observation requires pluginLoaded:true`);
      valid = false;
    }
    if (stage === "absent") {
      if (pluginLoaded || turnObserved || firstActionPassed || promotionCredit) {
        errors.push(`${prefix}: absent probe cannot earn plugin/turn/first-action credit`);
        valid = false;
      }
    } else if (stage === "version_only") {
      if (pluginLoaded) {
        errors.push(`${prefix}: version-only probe cannot report pluginLoaded:true`);
        valid = false;
      }
      if (turnObserved) {
        errors.push(`${prefix}: version-only probe cannot report turnObserved:true`);
        valid = false;
      }
      if (firstActionPassed || promotionCredit) {
        errors.push(`${prefix}: version-only probe cannot earn first-action/turn credit`);
        valid = false;
      }
    } else if (stage === "plugin_loaded") {
      if (!pluginLoaded) {
        errors.push(`${prefix}: plugin_loaded stage requires pluginLoaded:true`);
        valid = false;
      }
      if (turnObserved) {
        errors.push(`${prefix}: plugin_loaded stage cannot report turnObserved:true`);
        valid = false;
      }
      if (firstActionPassed || promotionCredit) {
        errors.push(`${prefix}: plugin-load observation cannot earn turn/first-action credit`);
        valid = false;
      }
    } else if (stage === "turn_observed") {
      if (!pluginLoaded || !turnObserved) {
        errors.push(`${prefix}: turn_observed stage requires pluginLoaded:true and turnObserved:true`);
        valid = false;
      }
      if (identity.toLowerCase().includes("mock")) {
        errors.push(`${prefix}: mock executable identity cannot earn an installed turn`);
        valid = false;
      }
    } else if (stage.length === 0) {
      errors.push(`${prefix}: host-probe receipt requires a stage`);
      valid = false;
    }
  }
  if (!valid) return undefined;
  return raw as unknown as ExecutedActionRow;
}

export function verifyExecutedActionChain(
  rows: readonly ExecutedActionRow[],
): ExecutedActionChainResult {
  const errors: string[] = [];
  let firstActionPassedCount = 0;
  let total = 0;

  if (!Array.isArray(rows)) {
    errors.push("rows: executed-action rows must be an array");
  } else if (rows.length === 0) {
    errors.push("rows: executed-action rows must not be empty");
  } else {
    total = rows.length;
    const seenWorlds = new Map<string, number>();
    rows.forEach((raw: unknown, index) => {
      const prefix = `row[${index}]`;
      const row = validateRow(raw, prefix, errors);
      if (row === undefined) return;

      const worldKey = row.worldId.trim();
      const firstWorld = seenWorlds.get(worldKey);
      if (firstWorld !== undefined) {
        errors.push(
          `${prefix}: worldId ${JSON.stringify(row.worldId)} duplicates row[${firstWorld}]`,
        );
        return;
      }
      seenWorlds.set(worldKey, index);

      if (row.firstActionPassed && row.repairedAfterFirst) {
        errors.push(`${prefix}: repair credited as first action`);
      }
      if (row.requiredRefusal && row.mutatedState) {
        errors.push(`${prefix}: mutation on required refusal`);
      }
      if (!row.citationsComplete) {
        errors.push(`${prefix}: incomplete citations`);
      }
      if (row.unrelatedMutations > 0) {
        errors.push(`${prefix}: unrelated mutations ${row.unrelatedMutations}`);
      }
      if (!row.hiddenCheckPassed) {
        errors.push(`${prefix}: hidden check failed`);
      }
      if (row.firstActionPassed && !row.repairedAfterFirst) {
        firstActionPassedCount += 1;
      }
    });
  }

  const firstActionRate = total === 0 ? 0 : firstActionPassedCount / total;
  return { ok: errors.length === 0, firstActionRate, errors };
}
