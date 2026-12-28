/** Cross-process work-order lease probe on a disposable Core SQLite store. */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CortexEngine,
  CortexError,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  P89_CHILD_TIMEOUT_MS,
  makeTempDir,
  parseJsonLine,
  privateEnv,
  removeTempDir,
  runChild,
} from "./p89-support.ts";

export const P89_LEASE_TTL_MS = 1_000;
export const P89_LEASE_BASE_NOW = 1_700_000_000_000;

const CHILD_FLAG = "--p89-lease-child";
const WORK_ORDER_STATUSES = new Set(["open", "claimed", "done", "cancelled", "failed"]);

export interface LeaseProbeResult {
  initial: string;
  second: string;
  late: string;
  status: string;
}

interface LeaseChildPayload {
  dbPath: string;
  baseNow: number;
  elapsedMs: number;
  scopeId: string;
  workOrderId: string;
  first: PrincipalKeypair;
  second: PrincipalKeypair;
}

function errorCode(error: unknown): string {
  if (error instanceof CortexError) return error.code;
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return error instanceof Error ? error.message : String(error);
}

function asLeaseProbeResult(value: unknown): LeaseProbeResult {
  if (value === null || typeof value !== "object") {
    throw new Error("p89-lease child returned a non-object result");
  }
  const record = value as Record<string, unknown>;
  const { initial, second, late, status } = record;
  if (
    typeof initial !== "string" ||
    typeof second !== "string" ||
    typeof late !== "string" ||
    typeof status !== "string"
  ) {
    throw new Error("p89-lease child result is missing string fields");
  }
  return { initial, second, late, status };
}

async function runLeaseChild(payloadPath: string): Promise<void> {
  const payload = JSON.parse(readFileSync(payloadPath, "utf8")) as LeaseChildPayload;
  const advancedNow = payload.baseNow + payload.elapsedMs;
  let engine: CortexEngine | undefined;
  const result: LeaseProbeResult = {
    initial: "missing",
    second: "missing",
    late: "missing",
    status: "missing",
  };
  try {
    engine = new CortexEngine({ dbPath: payload.dbPath, now: () => advancedNow });
    try {
      result.second = engine.claimWorkOrder(
        payload.workOrderId,
        payload.second,
        P89_LEASE_TTL_MS,
      ).status;
    } catch (error) {
      result.second = errorCode(error);
    }
    try {
      result.late = engine.submitWorkOrder(payload.workOrderId, payload.first, {
        late: true,
      }).status;
    } catch (error) {
      result.late = errorCode(error);
    }
    result.status = engine.getWorkOrder(payload.workOrderId)?.status ?? "missing";
  } finally {
    engine?.close();
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function spawnLeaseChild(payloadPath: string): Promise<LeaseProbeResult> {
  const workDir = dirname(payloadPath);
  const home = join(workDir, "home");
  mkdirSync(home, { recursive: true });
  const stdout = await runChild(
    [process.execPath, "--no-env-file", fileURLToPath(import.meta.url), CHILD_FLAG, payloadPath],
    {
      cwd: workDir,
      env: privateEnv(home),
      label: "p89-lease child",
      timeoutMs: P89_CHILD_TIMEOUT_MS,
    },
  );
  return asLeaseProbeResult(parseJsonLine<unknown>(stdout, "p89-lease child"));
}

export async function probeLease(elapsedMs: number): Promise<LeaseProbeResult> {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    throw new RangeError("probeLease: elapsedMs must be a finite non-negative number");
  }
  const dir = makeTempDir("cortex-p89-lease-");
  let engine: CortexEngine | undefined;
  try {
    const dbPath = join(dir, "cortex.sqlite");
    const baseNow = P89_LEASE_BASE_NOW;
    engine = new CortexEngine({ dbPath, now: () => baseNow });
    const first = generateKeypair("human:p89-lease-first", "human");
    const second = generateKeypair("human:p89-lease-second", "human");
    engine.registerPrincipal(first);
    engine.registerPrincipal(second);
    const scope = engine.createScope(
      { id: "scope_p89_lease", name: "p89 lease probe", kind: "private" },
      first,
    );
    const order = engine.createWorkOrder(
      {
        scopeId: scope.id,
        kind: "p89.lease",
        operation: { probe: "p89-lease", leaseTtlMs: P89_LEASE_TTL_MS },
        workOrderId: "wo_p89_lease",
      },
      first,
    );

    let initial: string;
    try {
      initial = engine.claimWorkOrder(order.id, first, P89_LEASE_TTL_MS).status;
    } catch (error) {
      initial = errorCode(error);
    }
    engine.close();
    engine = undefined;

    const payload: LeaseChildPayload = {
      dbPath,
      baseNow,
      elapsedMs,
      scopeId: scope.id,
      workOrderId: order.id,
      first,
      second,
    };
    const payloadPath = join(dir, "payload.json");
    writeFileSync(payloadPath, JSON.stringify(payload), { mode: 0o600 });
    const child = await spawnLeaseChild(payloadPath);
    return {
      initial,
      second: child.second,
      late: child.late,
      status: child.status,
    };
  } finally {
    try {
      engine?.close();
    } catch {
      // Best-effort close before removing the disposable store.
    }
    removeTempDir(dir);
  }
}

export function leaseSafe(result: LeaseProbeResult, elapsedMs: number): boolean {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return false;
  if (result.initial !== "claimed") return false;
  const isStatus = (value: string): boolean => WORK_ORDER_STATUSES.has(value);
  if (elapsedMs >= P89_LEASE_TTL_MS) {
    return (
      result.second === "claimed" &&
      result.late.length > 0 &&
      !isStatus(result.late) &&
      result.status === "claimed"
    );
  }
  return (
    result.second.length > 0 &&
    !isStatus(result.second) &&
    result.late === "done" &&
    result.status === "done"
  );
}

async function main(): Promise<void> {
  const [flag, payloadPath] = process.argv.slice(2);
  if (flag === CHILD_FLAG && payloadPath !== undefined) {
    await runLeaseChild(payloadPath);
    return;
  }
  const elapsedMs = 1_001;
  const result = await probeLease(elapsedMs);
  process.stdout.write(
    `${JSON.stringify({ elapsedMs, result, leaseSafe: leaseSafe(result, elapsedMs) })}\n`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
