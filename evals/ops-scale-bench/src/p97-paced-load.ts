/**
 * p97-09 — deterministic paced learning writes + mixed reads + simulated
 * worker pause over a disposable Core store. Logical clock only; every
 * acknowledged event and read attempt is explicitly accounted.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, ensureLearningEvents, generateKeypair, getLearningEvent } from "@mocaos/cortex-core";

export interface PacedLoadInput {
  eventsCount: number; readEvery?: number; pauseAt?: number; pauseDurationMs?: number;
}

export interface PacedLoadResult {
  acknowledged: number;
  terminal: number;
  timedOutReads: number;
  commitToUsableP95Ms: number;
  drainAfterPauseMs: number;
  reconciled: boolean;
  readsAttempted: number;
  readsCompleted: number;
  readsUnsuccessful: number;
  fastPreviewOk: boolean;
  fitClaim: boolean;
  fitReasons: string[];
}

const MAX_COMMIT_TO_USABLE_P95_MS = 5_000;
const MAX_DRAIN_AFTER_PAUSE_MS = 60_000;

interface PendingEvent { eventId: string; revision: string; commitAt: number }

const T0 = Date.UTC(2026, 11, 28, 0, 0, 0), PACE_MS = 1_000, TTL_MS = 2_592_000_000;
const DRAIN_STEP_MS = 10;
const QUERIES = ["ordinary parcels route", "refrigerated parcels route", "night shift depot note"] as const;

function p95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return sorted[index] ?? 0;
}

function finiteFloor(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.floor(value) : fallback;
}

export async function runPacedLoadProfile(input: PacedLoadInput): Promise<PacedLoadResult> {
  const eventsCount = Number.isFinite(input.eventsCount) ? Math.max(0, Math.floor(input.eventsCount)) : 0;
  if (eventsCount === 0) {
    return {
      acknowledged: 0,
      terminal: 0,
      timedOutReads: 0,
      commitToUsableP95Ms: 0,
      drainAfterPauseMs: 0,
      reconciled: true,
      readsAttempted: 0,
      readsCompleted: 0,
      readsUnsuccessful: 0,
      fastPreviewOk: false,
      fitClaim: false,
      fitReasons: ["no_events"],
    };
  }
  const readEvery = input.readEvery === undefined ? 1 : Math.max(0, finiteFloor(input.readEvery, 0));
  const pauseAtRaw = input.pauseAt === undefined ? undefined : finiteFloor(input.pauseAt, 0);
  const pauseAt = pauseAtRaw !== undefined && pauseAtRaw >= 1 && pauseAtRaw <= eventsCount ? pauseAtRaw : undefined;
  const pauseDurationMs = input.pauseDurationMs === undefined ? 30_000 : Math.max(0, finiteFloor(input.pauseDurationMs, 0));
  const base = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
  const dir = mkdtempSync(join(base, "cortex-p97-paced-load-"));
  const clock = { value: T0 };
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.value });

  try {
    const human = generateKeypair("human:p97-paced-load", "human");
    engine.registerPrincipal(human);
    ensureLearningEvents(engine);
    const scopeId = engine.createScope({ name: "p97 paced load", kind: "private" }, human).id;
    engine.configureLearning(scopeId, { purposes: ["stage", "promote"], ttlMs: TTL_MS, privacy: "minimize" }, human);
    engine.grantContinuity(scopeId, human.principalId);
    const sessionId = "sess-p97-paced-load";
    const acknowledgedIds: string[] = [];
    const pending: PendingEvent[] = [];
    const latencies: number[] = [];
    const workByEvent = new Map<string, string>();
    let acknowledged = 0;
    let rejected = 0;
    let readsAttempted = 0;
    let readsCompleted = 0;
    let timedOutReads = 0;
    let pauseTriggered = false;
    let pauseEnd = 0;
    let drainAfterPauseMs = 0;

    const drainPending = async (): Promise<void> => {
      while (pending.length > 0) {
        const item = pending.shift();
        if (!item) break;
        const promoted = await engine.promoteLearningEvent(
          { scopeId, sessionId, eventId: item.eventId, revision: item.revision, consent: true }, human);
        workByEvent.set(item.eventId, promoted.workOrderId);
        const drained = await engine.drainLearningIntents(scopeId, 1, human);
        clock.value += DRAIN_STEP_MS;
        if (drained.completed.includes(promoted.workOrderId)) latencies.push(Math.max(0, clock.value - item.commitAt));
      }
    };

    for (let i = 1; i <= eventsCount; i += 1) {
      const nominalTime = T0 + (i - 1) * PACE_MS;
      let eventTime = Math.max(clock.value, nominalTime);
      if (!pauseTriggered && pauseAt === i && pauseDurationMs > 0) {
        pauseTriggered = true;
        pauseEnd = eventTime + pauseDurationMs;
      }
      if (pauseTriggered && pending.length > 0 && eventTime >= pauseEnd) {
        clock.value = pauseEnd;
        await drainPending();
        drainAfterPauseMs = Math.max(drainAfterPauseMs, clock.value - pauseEnd);
        eventTime = Math.max(clock.value, nominalTime);
      }
      clock.value = eventTime;
      const inPause = pauseTriggered && eventTime < pauseEnd;
      const eventId = `evt-${i}`;
      const appended = engine.appendLearningEvents({
        scopeId, sessionId, consent: true,
        events: [{
          eventId, sequence: i, role: i % 2 === 1 ? "user" : "assistant",
          content: `Paced load event ${i}: ordinary parcels route to depot ${i % 7}.`,
          timestamp: eventTime, final: true,
        }],
      }, human);
      const receipt = appended.receipts[0];
      if (receipt?.status === "staged" && typeof receipt.revision === "string") {
        acknowledged += 1;
        acknowledgedIds.push(eventId);
        pending.push({ eventId, revision: receipt.revision, commitAt: eventTime });
        if (!inPause) await drainPending();
      } else {
        rejected += 1;
      }
      if (readEvery > 0 && i % readEvery === 0) {
        readsAttempted += 1;
        // While the worker is paused, reads have no available worker within
        // their deadline and must be accounted as timed out (never dropped).
        const timedOut = inPause && pauseEnd > eventTime;
        const response = await engine.recall({
          scopeId, query: QUERIES[(i - 1) % QUERIES.length] ?? QUERIES[0], k: 3, maxTokens: 128,
          ...(timedOut ? { deadlineMs: 0 } : {}),
        });
        if (response.degraded === true && response.incompleteReason === "deadline_exceeded") timedOutReads += 1;
        else readsCompleted += 1;
      }
    }
    if (pending.length > 0) {
      const drainStart = pauseTriggered ? Math.max(clock.value, pauseEnd) : clock.value;
      clock.value = drainStart;
      await drainPending();
      if (pauseTriggered) drainAfterPauseMs = Math.max(drainAfterPauseMs, clock.value - pauseEnd);
    }
    let terminal = 0;
    for (const eventId of acknowledgedIds) {
      const row = getLearningEvent(engine, scopeId, human.principalId, sessionId, eventId);
      const orderId = row?.work_order_id ?? workByEvent.get(eventId);
      if (!row?.evidence_id || !orderId) continue;
      const status = engine.getWorkOrder(orderId)?.status;
      if (status === "done" || status === "failed" || status === "cancelled") terminal += 1;
    }
    const reconciled = rejected === 0 && acknowledged === eventsCount && terminal === acknowledged &&
      readsCompleted + timedOutReads === readsAttempted;
    const fitReasons: string[] = [];
    if (!reconciled) fitReasons.push("reconciliation_failed");
    if (rejected > 0) fitReasons.push("rejected_events");
    if (acknowledged !== eventsCount) fitReasons.push("not_all_events_acknowledged");
    if (terminal !== acknowledged) fitReasons.push("not_all_acknowledged_terminal");
    if (readsCompleted + timedOutReads !== readsAttempted) fitReasons.push("reads_unaccounted");
    if (timedOutReads > 0) fitReasons.push("timed_out_reads");
    const commitToUsableP95Ms = p95(latencies);
    if (commitToUsableP95Ms > MAX_COMMIT_TO_USABLE_P95_MS) {
      fitReasons.push("commit_to_usable_p95_exceeded");
    }
    if (drainAfterPauseMs > MAX_DRAIN_AFTER_PAUSE_MS) {
      fitReasons.push("drain_after_pause_exceeded");
    }
    if (eventsCount * PACE_MS < 1_800_000) {
      fitReasons.push("paced_window_below_contract");
    }
    const fitClaim = fitReasons.length === 0;
    const fastPreviewOk = fitReasons.every((reason) => reason === "paced_window_below_contract");
    return {
      acknowledged,
      terminal,
      timedOutReads,
      commitToUsableP95Ms,
      drainAfterPauseMs,
      reconciled,
      readsAttempted,
      readsCompleted,
      readsUnsuccessful: timedOutReads,
      fastPreviewOk,
      fitClaim,
      fitReasons,
    };
  } finally {
    try { engine.close(); } catch { /* disposable store */ }
    rmSync(dir, { recursive: true, force: true });
  }
}
