/**
 * Opt-in bounded single-flight learning supervisor for the local daemon.
 *
 * One supervisor belongs to one `CortexHttpServer` instance. It starts only
 * when that server begins listening and stops with `close()`. Each tick takes
 * a bounded, rotated keyset page of scopes that Core reports as having due
 * supported learning work, then drains at most one bounded job page per scope
 * through `engine.drainLearningIntents(scopeId, limit, signer, signal)`.
 * Scopes without eligible work never reach the drain path, so an idle worker
 * writes nothing, and an empty tick backs off up to a bounded ceiling. Core
 * owns SQL selection and every claim/transition; this module owns only
 * lifetime, pacing and aborting in-flight publication on close.
 */
import {
  enqueueDueQuestions,
  listDueQuestionScopeIds,
  listLearningWorkOrderScopeIds,
  type CortexEngine,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

export const LEARNING_SUPERVISOR_JOB_PAGE_LIMIT = 25;
export const LEARNING_SUPERVISOR_QUESTION_SWEEP_LIMIT = 32;
export const LEARNING_SUPERVISOR_SCOPE_PAGE_LIMIT = 16;
export const LEARNING_SUPERVISOR_ACTIVE_DELAY_MS = 25;
export const LEARNING_SUPERVISOR_IDLE_INITIAL_DELAY_MS = 200;
export const LEARNING_SUPERVISOR_IDLE_MAX_DELAY_MS = 1_000;
export const LEARNING_SUPERVISOR_CLOSE_WAIT_MS = 2_000;

const MAX_JOB_PAGE_LIMIT = 100;
const MAX_SCOPE_PAGE_LIMIT = 100;

export interface LearningSupervisorOptions {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  /** Per-scope job page bound, clamped to 1..100 (default 25). */
  jobPageLimit?: number;
  /** Per-tick scope page bound, clamped to 1..100 (default 16). */
  scopePageLimit?: number;
  /** Delay after a tick that drained work (default 25 ms). */
  activeDelayMs?: number;
  /** First delay after an idle tick (default 200 ms). */
  idleInitialDelayMs?: number;
  /** Maximum idle backoff delay (default 1000 ms). */
  idleMaxDelayMs?: number;
  /** Upper bound awaited for an in-flight tick during close (default 2000 ms). */
  closeWaitMs?: number;
}

export interface LearningSupervisor {
  /** Idempotent; schedules the first tick without blocking the caller. */
  start(): void;
  /**
   * Abort any in-flight tick, stop scheduling immediately, then await the
   * current tick for at most the configured bound. Idempotent.
   */
  close(): Promise<void>;
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function nonNegative(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

export function createLearningSupervisor(options: LearningSupervisorOptions): LearningSupervisor {
  const { engine, signer } = options;
  const jobPageLimit = clampInteger(
    options.jobPageLimit,
    LEARNING_SUPERVISOR_JOB_PAGE_LIMIT,
    1,
    MAX_JOB_PAGE_LIMIT,
  );
  const scopePageLimit = clampInteger(
    options.scopePageLimit,
    LEARNING_SUPERVISOR_SCOPE_PAGE_LIMIT,
    1,
    MAX_SCOPE_PAGE_LIMIT,
  );
  const activeDelayMs = nonNegative(
    options.activeDelayMs,
    LEARNING_SUPERVISOR_ACTIVE_DELAY_MS,
  );
  const idleInitialDelayMs = Math.max(
    1,
    nonNegative(options.idleInitialDelayMs, LEARNING_SUPERVISOR_IDLE_INITIAL_DELAY_MS),
  );
  const idleMaxDelayMs = Math.max(
    idleInitialDelayMs,
    nonNegative(options.idleMaxDelayMs, LEARNING_SUPERVISOR_IDLE_MAX_DELAY_MS),
  );
  const closeWaitMs = Math.max(
    0,
    nonNegative(options.closeWaitMs, LEARNING_SUPERVISOR_CLOSE_WAIT_MS),
  );

  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let activeAbort: AbortController | undefined;
  let closePromise: Promise<void> | undefined;
  let scopeCursor: string | undefined;
  let dueQuestionScopeCursor: string | undefined;
  let idleScans = 0;

  const idleDelayFor = (scanCount: number): number => {
    const exponent = Math.max(0, Math.min(scanCount - 1, 20));
    return Math.min(idleMaxDelayMs, idleInitialDelayMs * 2 ** exponent);
  };

  const readScopePage = (
    cursor: string | undefined,
    limit: number,
  ): { scopeIds: string[]; nextCursor: string | undefined } => {
    if (cursor === undefined) {
      const page = listLearningWorkOrderScopeIds(engine, { limit });
      return { scopeIds: page.scopeIds, nextCursor: page.nextCursor };
    }
    const tail = listLearningWorkOrderScopeIds(engine, { after: cursor, limit });
    const scopeIds = [...tail.scopeIds];
    if (scopeIds.length < limit) {
      const seen = new Set(scopeIds);
      const head = listLearningWorkOrderScopeIds(engine, { limit });
      for (const scopeId of head.scopeIds) {
        if (scopeIds.length >= limit) break;
        if (!seen.has(scopeId)) {
          seen.add(scopeId);
          scopeIds.push(scopeId);
        }
      }
    }
    return {
      scopeIds,
      nextCursor: scopeIds.length > 0 ? scopeIds[scopeIds.length - 1] : cursor,
    };
  };

  const readDueQuestionScopePage = (
    cursor: string | undefined,
    limit: number,
  ): { scopeIds: string[]; nextCursor: string | undefined } => {
    if (cursor === undefined) {
      const page = listDueQuestionScopeIds(engine, { limit });
      return { scopeIds: page.scopeIds, nextCursor: page.nextCursor };
    }
    const tail = listDueQuestionScopeIds(engine, { after: cursor, limit });
    const scopeIds = [...tail.scopeIds];
    if (scopeIds.length < limit) {
      const seen = new Set(scopeIds);
      const head = listDueQuestionScopeIds(engine, { limit });
      for (const scopeId of head.scopeIds) {
        if (scopeIds.length >= limit) break;
        if (!seen.has(scopeId)) {
          seen.add(scopeId);
          scopeIds.push(scopeId);
        }
      }
    }
    return {
      scopeIds,
      nextCursor: scopeIds.length > 0 ? scopeIds[scopeIds.length - 1] : cursor,
    };
  };

  const executeTick = async (signal: AbortSignal): Promise<boolean> => {
    if (stopped || signal.aborted) return false;
    let active = false;
    const dueQuestionPage = readDueQuestionScopePage(
      dueQuestionScopeCursor,
      scopePageLimit,
    );
    dueQuestionScopeCursor = dueQuestionPage.nextCursor;
    for (const scopeId of dueQuestionPage.scopeIds) {
      if (stopped || signal.aborted) break;
      try {
        const enqueued = enqueueDueQuestions(
          engine,
          scopeId,
          signer,
          LEARNING_SUPERVISOR_QUESTION_SWEEP_LIMIT,
        );
        if (enqueued > 0) active = true;
      } catch {
        // A scope that disappears between selection and sweep, or a transient
        // store error, must not stop the daemon or starve other scopes.
      }
    }
    if (stopped || signal.aborted) return active;
    const page = readScopePage(scopeCursor, scopePageLimit);
    scopeCursor = page.nextCursor;
    for (const scopeId of page.scopeIds) {
      if (stopped || signal.aborted) break;
      try {
        const result = await engine.drainLearningIntents(scopeId, jobPageLimit, signer, signal);
        if (stopped || signal.aborted) break;
        if (
          result.processed > 0 ||
          result.completed.length > 0 ||
          result.skipped > 0 ||
          result.refreshed.length > 0 ||
          result.proposed > 0 ||
          result.failed.length > 0
        ) {
          active = true;
        }
      } catch {
        // A scope that disappears between selection and drain, or a transient
        // store error, must not stop the daemon or starve other scopes.
      }
    }
    return active;
  };

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      launchTick();
    }, Math.max(0, delayMs));
    timer.unref?.();
  };

  const launchTick = (): void => {
    if (stopped) return;
    if (inFlight !== undefined) {
      schedule(activeDelayMs);
      return;
    }
    const abort = new AbortController();
    activeAbort = abort;
    let nextDelay = idleInitialDelayMs;
    const tick = executeTick(abort.signal)
      .then((active) => {
        if (active) {
          idleScans = 0;
          nextDelay = activeDelayMs;
        } else {
          idleScans = Math.min(idleScans + 1, 30);
          nextDelay = idleDelayFor(idleScans);
        }
      })
      .catch(() => {
        idleScans = Math.min(idleScans + 1, 30);
        nextDelay = idleDelayFor(idleScans);
      })
      .finally(() => {
        if (activeAbort === abort) activeAbort = undefined;
        if (inFlight === tick) inFlight = undefined;
        if (!stopped) schedule(nextDelay);
      });
    inFlight = tick;
  };

  const start = (): void => {
    if (started && !stopped) return;
    if (stopped) {
      stopped = false;
      closePromise = undefined;
      idleScans = 0;
    }
    started = true;
    schedule(0);
  };

  const close = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    activeAbort?.abort();
    const pending = inFlight;
    closePromise = (async () => {
      if (pending === undefined) return;
      await new Promise<void>((resolve) => {
        let settled = false;
        let bound: ReturnType<typeof setTimeout> | undefined;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (bound !== undefined) clearTimeout(bound);
          resolve();
        };
        bound = setTimeout(finish, closeWaitMs);
        pending.then(finish, finish);
      });
    })();
    return closePromise;
  };

  return { start, close };
}
