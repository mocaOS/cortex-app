/**
 * Verify custody of evaluation splits: every split is non-empty and no world,
 * cluster, template, or content identity crosses split boundaries.
 */

export type SplitName = "dev" | "calibration" | "pilot" | "confirmation";

export interface SplitRecord {
  worldId: string;
  clusterId: string;
  templateId: string;
  contentHash: string;
}

export type SplitCustody = Readonly<Record<SplitName, readonly SplitRecord[]>>;

const SPLIT_NAMES: readonly SplitName[] = [
  "dev",
  "calibration",
  "pilot",
  "confirmation",
];

const IDENTITY_FIELDS: readonly (keyof SplitRecord)[] = [
  "worldId",
  "clusterId",
  "templateId",
  "contentHash",
];

const hasOwn = (target: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(target, key);

export function verifyDisjointSplitCustody(
  splits: SplitCustody,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const owners = new Map<string, Map<string, Set<SplitName>>>();

  for (const field of IDENTITY_FIELDS) {
    owners.set(field, new Map());
  }

  const root: unknown = splits;
  const rootRecord =
    root !== null && typeof root === "object" && !Array.isArray(root)
      ? (root as Record<string, unknown>)
      : null;

  for (const split of SPLIT_NAMES) {
    if (rootRecord === null || !hasOwn(rootRecord, split)) {
      errors.push(`split "${split}" is missing`);
      continue;
    }
    const records = rootRecord[split];
    if (!Array.isArray(records)) {
      errors.push(`split "${split}" is missing`);
      continue;
    }
    if (records.length === 0) {
      errors.push(`split "${split}" is empty`);
      continue;
    }

    for (let index = 0; index < records.length; index += 1) {
      const record: unknown = records[index];
      if (
        record === null ||
        typeof record !== "object" ||
        Array.isArray(record)
      ) {
        errors.push(`split "${split}" record ${index} is invalid`);
        continue;
      }
      const recordObject = record as Record<string, unknown>;
      for (const field of IDENTITY_FIELDS) {
        if (!hasOwn(recordObject, field)) {
          errors.push(
            `split "${split}" record ${index} has inherited or missing ${field}`,
          );
          continue;
        }
        const value = recordObject[field];
        if (typeof value !== "string" || value.trim().length === 0) {
          errors.push(
            `split "${split}" record ${index} has invalid ${field}`,
          );
          continue;
        }
        const identity = value.trim();
        const byValue = owners.get(field)!;
        const previous = byValue.get(identity);
        if (previous !== undefined) {
          for (const owner of SPLIT_NAMES) {
            if (owner !== split && previous.has(owner)) {
              errors.push(
                `split "${split}" overlaps "${owner}" on ${field} "${identity}"`,
              );
            }
          }
          previous.add(split);
        } else {
          byValue.set(identity, new Set<SplitName>([split]));
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
