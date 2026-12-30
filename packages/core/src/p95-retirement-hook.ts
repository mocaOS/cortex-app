/**
 * Wave 95 §95 — persist version-specific procedure retirement triggers.
 * The frozen RetirementTriggerEvent has no version field, so durable event ids
 * bind the retired version. Replays stay idempotent, a successor version gets
 * a distinct event, and existing restart checks suppress only the retired
 * procedure while untouched siblings stay active.
 */
import type { CortexEngine } from "./engine.ts";
import type { PrincipalKeypair } from "./types.ts";
import type {
  RetirementTriggerEvent,
  RetirementTriggerKind,
} from "./p81-procedure-retirement.ts";

export type ProcedureRetirementChangeReason =
  | "harm"
  | "source_withdrawn"
  | "precondition_changed"
  | "unresolved_conflict";

export interface ProcedureRetirementChangeInput {
  scopeId: string;
  sourceId?: string;
  procedureId?: string;
  /** Explicit version binding (Wave 108); undefined keeps latest-version legacy selection. */
  version?: number;
  reason: ProcedureRetirementChangeReason;
  triggeredAt: number;
}

export interface ProcedureRetirementChangeResult {
  retiredIds: string[];
  retainedIds: string[];
}

const KIND_BY_REASON: Record<ProcedureRetirementChangeReason, RetirementTriggerKind> = {
  harm: "harm",
  source_withdrawn: "source_removed",
  precondition_changed: "precondition_changed",
  unresolved_conflict: "contested",
};

interface ScopeProcedureOutcome {
  procedureId: string;
  version: number;
  record: Record<string, unknown> | undefined;
}

function readScopeProcedures(engine: CortexEngine, scopeId: string): ScopeProcedureOutcome[] {
  try {
    const rows = engine.writeGateway.all<{
      procedure_id?: unknown;
      version?: unknown;
      record_json?: unknown;
    }>(
      `SELECT procedure_id, version, record_json FROM p81_procedure_outcomes
       WHERE scope_id = ? ORDER BY recorded_at ASC, procedure_id ASC`,
      [scopeId],
    );
    const out: ScopeProcedureOutcome[] = [];
    for (const row of rows) {
      if (typeof row.procedure_id === "string" && typeof row.version === "number") {
        let record: Record<string, unknown> | undefined;
        if (typeof row.record_json === "string") {
          try {
            const parsed = JSON.parse(row.record_json) as unknown;
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
              record = parsed as Record<string, unknown>;
            }
          } catch {
            record = undefined;
          }
        }
        out.push({ procedureId: row.procedure_id, version: row.version, record });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function recordReferencesSource(
  value: unknown,
  sources: ReadonlySet<string>,
): boolean {
  if (typeof value === "string") return sources.has(value);
  if (Array.isArray(value)) {
    return value.some((entry) => recordReferencesSource(entry, sources));
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, entry] of entries) {
      if (sources.has(key)) return true;
      if (recordReferencesSource(entry, sources)) return true;
    }
  }
  return false;
}

/**
 * Resolve procedure ids in one scope whose outcome records are bound to any of
 * the supplied source ids. Direct procedure-id equality is also treated as a
 * dependency so callers using opaque procedure ids can still withdraw them.
 */
export function proceduresDependingOnSource(
  engine: CortexEngine,
  scopeId: string,
  sourceIds: readonly string[],
): string[] {
  const sources = new Set(sourceIds.filter((id) => typeof id === "string" && id.length > 0));
  if (sources.size === 0) return [];
  const out: string[] = [];
  for (const row of readScopeProcedures(engine, scopeId)) {
    const direct = sources.has(row.procedureId);
    const bound = row.record !== undefined && recordReferencesSource(row.record, sources);
    if ((direct || bound) && !out.includes(row.procedureId)) {
      out.push(row.procedureId);
    }
  }
  return out;
}

function distinctProcedureIds(rows: readonly ScopeProcedureOutcome[]): string[] {
  const ids: string[] = [];
  for (const row of rows) if (!ids.includes(row.procedureId)) ids.push(row.procedureId);
  return ids;
}

function latestVersionFor(
  rows: readonly ScopeProcedureOutcome[],
  procedureId: string,
): number | undefined {
  let latest: number | undefined;
  for (const row of rows) {
    if (row.procedureId !== procedureId) continue;
    if (latest === undefined || row.version > latest) latest = row.version;
  }
  return latest;
}

function retirementEventId(
  input: ProcedureRetirementChangeInput,
  procedureId: string,
  version: number,
): string {
  const source = input.sourceId === undefined ? "" : `:src=${input.sourceId}`;
  return `p95-retirement:${input.scopeId}:${procedureId}:v${version}:${input.reason}${source}`;
}

/** Record a durable version-bound retirement trigger for affected procedures. */
export function triggerProcedureRetirementOnChange(
  engine: CortexEngine,
  input: ProcedureRetirementChangeInput,
  signer: PrincipalKeypair,
): ProcedureRetirementChangeResult {
  const kind = KIND_BY_REASON[input.reason];
  if (!kind) {
    throw new TypeError(`Unknown procedure retirement reason: ${String(input.reason)}`);
  }
  if (
    input.version !== undefined &&
    (!Number.isInteger(input.version) || input.version < 1)
  ) {
    throw new TypeError(`Invalid procedure retirement version: ${String(input.version)}`);
  }
  const rows = readScopeProcedures(engine, input.scopeId);
  const knownIds = distinctProcedureIds(rows);
  const activeIds = knownIds.filter(
    (id) =>
      engine.getProcedureRestartPersistence(id, undefined, input.scopeId)
        .activeAfterRestart,
  );
  let targets: string[];
  if (input.procedureId !== undefined) {
    targets = [input.procedureId];
  } else if (input.sourceId !== undefined) {
    const affected = new Set(proceduresDependingOnSource(engine, input.scopeId, [input.sourceId]));
    targets = activeIds.filter((id) => affected.has(id));
  } else {
    targets = [];
  }
  const retiredIds: string[] = [];
  for (const procedureId of targets) {
    if (retiredIds.includes(procedureId)) continue;
    const version = input.version ?? latestVersionFor(rows, procedureId) ?? 0;
    const event: RetirementTriggerEvent = {
      eventId: retirementEventId(input, procedureId, version),
      procedureId,
      scopeId: input.scopeId,
      kind,
      recordedAtMs: input.triggeredAt,
      ...(input.version !== undefined || version >= 1 ? { version } : {}),
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
    };
    engine.recordProcedureRetirementEvent(event, signer, input.scopeId);
    retiredIds.push(procedureId);
  }
  if (targets.length === 0 && input.procedureId === undefined && input.sourceId !== undefined) {
    engine.recordProcedureRetirementEvent(
      {
        eventId: `p95-retirement:${input.scopeId}:scope:${input.reason}:src=${input.sourceId}`,
        scopeId: input.scopeId,
        sourceId: input.sourceId,
        kind,
        recordedAtMs: input.triggeredAt,
      },
      signer,
      input.scopeId,
    );
  }
  const retainedIds = knownIds.filter(
    (id) =>
      !retiredIds.includes(id) &&
      engine.getProcedureRestartPersistence(id, undefined, input.scopeId)
        .activeAfterRestart,
  );
  return { retiredIds, retainedIds };
}
