/**
 * Cgroup-aware daemon memory budgeting, soft RSS cache-shedding guard,
 * daemon-wide concurrency semaphores, and zero-SQL memory telemetry for
 * `cortex serve` and `cortex doctor`.
 *
 * Kept in its own module so CLI/core frozen env-token invariants remain intact
 * and every daemon process gets a concrete `maxVectorSlabBytes` budget by
 * default instead of running `VectorSlabAccountant` uncapped (`null`).
 */

import { readFileSync } from "node:fs";
import { totalmem } from "node:os";

import {
  coldReaderDiagnostics,
  type CortexEngine,
} from "@mocaos/cortex-core";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** Minimum explicit or derived vector-slab cap (64 MiB for derived defaults, 1 MiB explicit). */
export const MIN_EXPLICIT_SLAB_BYTES = 1 * MIB;
export const DEFAULT_MIN_SLAB_BYTES = 64 * MIB;
export const DEFAULT_MAX_SLAB_BYTES = 512 * MIB;
export const DEFAULT_SLAB_FRACTION = 0.15;
export const DEFAULT_SOFT_RSS_FRACTION = 0.8;
export const MIN_SOFT_RSS_THRESHOLD_BYTES = 256 * MIB;
export const DEFAULT_SHED_INTERVAL_MS = 5_000;
export const DEFAULT_SHED_COOLDOWN_MS = 10_000;

/** Kernel cgroup v1 unlimited sentinel is typically PAGE_ALIGN(LONG_MAX) (~9.2e18). */
const CGROUP_UNLIMITED_SENTINEL = 1024 * 1024 * 1024 * 1024 * 1024; // 1 PiB

export type CgroupLimitSource = "cgroup-v2" | "cgroup-v1" | "none";
export type SlabCapSource = "cli" | "env" | "cgroup" | "host";

export interface CgroupMemoryDetection {
  cgroupLimitBytes: number | null;
  source: CgroupLimitSource;
}

export interface DaemonMemoryBudget {
  cgroupLimitBytes: number | null;
  cgroupSource: CgroupLimitSource;
  hostMemoryBytes: number;
  effectiveLimitBytes: number;
  maxVectorSlabBytes: number;
  slabCapSource: SlabCapSource;
  softRssThresholdBytes: number;
}

export interface MemoryPressureState {
  shedCount: number;
  lastShedAt: number | null;
  lastShedRssBeforeBytes: number | null;
  lastShedRssAfterBytes: number | null;
  lastShedSlabBytesFreed: number;
}

export interface MemoryPressureGuard {
  start(): void;
  stop(): void;
  checkNow(overrideRssBytes?: number): boolean;
  stats(): MemoryPressureState;
}

export interface InFlightConcurrencyTelemetry {
  embed: number;
  ingest: number;
  enrich: number;
  vision: number;
  ocr: number;
}

export interface HealthMemoryTelemetry {
  rssBytes: number;
  heapUsedBytes: number;
  cgroupLimitBytes: number | null;
  cgroupCurrentBytes: number | null;
  effectiveBudgetBytes: number;
  slabCapBytes: number | null;
  slabReservedBytes: number;
  slabPeakBytes: number;
  slabRefusals: number;
  replayFallbacks: number;
  replayFullReloads: number;
  shedCount: number;
  inFlight: InFlightConcurrencyTelemetry;
}

export interface ConcurrencySummary {
  embed: number;
  ingest: number;
  vision: number;
  ocr: number;
  autoEnrich: boolean;
}

/** FIFO async semaphore enforcing a strict process-wide concurrency ceiling. */
export class AsyncSemaphore {
  readonly limit: number;
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.limit = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 1));
  }

  get inFlight(): number {
    return this.activeCount;
  }

  get queued(): number {
    return this.waiters.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.activeCount >= this.limit) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.activeCount += 1;
    try {
      return await task();
    } finally {
      this.activeCount -= 1;
      const next = this.waiters.shift();
      if (next !== undefined) next();
    }
  }
}

/**
 * Daemon-wide concurrency pools shared across all scopes and routes so concurrent
 * HTTP requests or background jobs can never multiply worker fan-out past the
 * operator's configured ceilings.
 */
export interface DaemonConcurrencyPools {
  readonly ingest: AsyncSemaphore;
  readonly enrich: AsyncSemaphore;
  readonly vision: AsyncSemaphore;
  wrapLlmClient<T extends object>(client: T): T;
  wrapVisionClient<T extends object>(client: T): T;
  inFlightSnapshot(engine: CortexEngine, ocrActive?: number): InFlightConcurrencyTelemetry;
}

export function createDaemonConcurrencyPools(limits: {
  ingest: number;
  enrich: number;
  vision: number;
}): DaemonConcurrencyPools {
  const ingest = new AsyncSemaphore(limits.ingest);
  const enrich = new AsyncSemaphore(limits.enrich);
  const vision = new AsyncSemaphore(limits.vision);

  const wrapAsyncMethods = <T extends object>(
    client: T,
    sem: AsyncSemaphore,
    methodNames: ReadonlySet<string | symbol>,
  ): T =>
    new Proxy(client, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value === "function" && methodNames.has(prop)) {
          return (...args: unknown[]) =>
            sem.run(() =>
              Promise.resolve((value as (...a: unknown[]) => unknown).apply(target, args)),
            );
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const LLM_GATED_METHODS = new Set<string | symbol>(["complete", "completeJson", "chat", "generate"]);
  const VISION_GATED_METHODS = new Set<string | symbol>(["captionImage", "caption"]);

  return {
    ingest,
    enrich,
    vision,
    wrapLlmClient<T extends object>(client: T): T {
      return wrapAsyncMethods(client, enrich, LLM_GATED_METHODS);
    },
    wrapVisionClient<T extends object>(client: T): T {
      return wrapAsyncMethods(client, vision, VISION_GATED_METHODS);
    },
    inFlightSnapshot(engine: CortexEngine, ocrActive = 0): InFlightConcurrencyTelemetry {
      return {
        embed: engine.getEmbedConcurrencyStats().inFlight,
        ingest: ingest.inFlight,
        enrich: enrich.inFlight,
        vision: vision.inFlight,
        ocr: Math.max(0, Math.trunc(ocrActive)),
      };
    },
  };
}

/**
 * Parses a byte-size string or number (supports plain integer bytes or suffixes
 * `k`/`kb`/`kib`, `m`/`mb`/`mib`, `g`/`gb`/`gib`, case-insensitive).
 */
export function parseByteSize(
  raw: string | number | undefined | null,
  label = "maxVectorSlabBytes",
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < MIN_EXPLICIT_SLAB_BYTES) {
      throw new Error(
        `${label} must be a finite byte count >= ${MIN_EXPLICIT_SLAB_BYTES} (1 MiB), received ${String(raw)}`,
      );
    }
    return Math.floor(raw);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/iu.exec(trimmed);
  if (!match) {
    throw new Error(
      `${label} must be an integer byte count or size like 256m / 512MiB / 1g, received "${trimmed}"`,
    );
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? "b").toLowerCase();
  const multiplier =
    unit === "b"
      ? 1
      : unit === "k" || unit === "kb" || unit === "kib"
        ? 1024
        : unit === "m" || unit === "mb" || unit === "mib"
          ? MIB
          : GIB;
  const bytes = Math.floor(value * multiplier);
  if (!Number.isFinite(bytes) || bytes < MIN_EXPLICIT_SLAB_BYTES) {
    throw new Error(
      `${label} must be >= ${MIN_EXPLICIT_SLAB_BYTES} bytes (1 MiB), received "${trimmed}"`,
    );
  }
  return bytes;
}

/**
 * Reads the container memory limit from Linux cgroup v2 (`memory.max`) or
 * cgroup v1 (`memory.limit_in_bytes`). Returns `null` when uncapped or on
 * non-Linux hosts.
 */
export function detectCgroupMemoryLimitBytes(options?: {
  readText?: (path: string) => string | undefined;
}): CgroupMemoryDetection {
  const readText =
    options?.readText ??
    ((path: string): string | undefined => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    });

  const v2 = readText("/sys/fs/cgroup/memory.max")?.trim();
  if (v2 && v2 !== "max") {
    const parsed = Number(v2);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < CGROUP_UNLIMITED_SENTINEL) {
      return { cgroupLimitBytes: Math.floor(parsed), source: "cgroup-v2" };
    }
  }

  const v1 = readText("/sys/fs/cgroup/memory/memory.limit_in_bytes")?.trim();
  if (v1) {
    const parsed = Number(v1);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < CGROUP_UNLIMITED_SENTINEL) {
      return { cgroupLimitBytes: Math.floor(parsed), source: "cgroup-v1" };
    }
  }

  return { cgroupLimitBytes: null, source: "none" };
}

/**
 * Reads current cgroup memory usage (`memory.current` on v2, `memory.usage_in_bytes`
 * on v1) when running inside a Linux cgroup. Returns `null` when unavailable.
 */
export function readCgroupMemoryCurrentBytes(options?: {
  readText?: (path: string) => string | undefined;
}): number | null {
  const readText =
    options?.readText ??
    ((path: string): string | undefined => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    });
  for (const path of [
    "/sys/fs/cgroup/memory.current",
    "/sys/fs/cgroup/memory/memory.usage_in_bytes",
  ]) {
    const raw = readText(path)?.trim();
    if (!raw) continue;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed < CGROUP_UNLIMITED_SENTINEL) {
      return Math.floor(parsed);
    }
  }
  return null;
}

/**
 * Resolves the daemon's vector-slab ceiling and soft RSS shedding threshold.
 * Precedence: explicit CLI option > `CORTEX_MAX_VECTOR_SLAB_BYTES` env >
 * automatic 15% fraction of the cgroup (or host) memory limit, clamped to
 * `[64 MiB, 512 MiB]`.
 */
export function resolveDaemonMemoryBudget(options?: {
  cliMaxVectorSlabBytes?: string | number;
  env?: Record<string, string | undefined>;
  cgroup?: CgroupMemoryDetection;
  hostMemoryBytes?: number;
}): DaemonMemoryBudget {
  const env = options?.env ?? process.env;
  const cgroup = options?.cgroup ?? detectCgroupMemoryLimitBytes();
  const hostMemoryBytes = Math.max(
    DEFAULT_MIN_SLAB_BYTES,
    Math.floor(options?.hostMemoryBytes ?? totalmem()),
  );
  const effectiveLimitBytes =
    cgroup.cgroupLimitBytes !== null
      ? Math.min(cgroup.cgroupLimitBytes, hostMemoryBytes)
      : hostMemoryBytes;

  const cliBytes = parseByteSize(options?.cliMaxVectorSlabBytes, "--max-vector-slab-bytes");
  const envBytes =
    cliBytes === undefined
      ? parseByteSize(env.CORTEX_MAX_VECTOR_SLAB_BYTES, "CORTEX_MAX_VECTOR_SLAB_BYTES")
      : undefined;

  let maxVectorSlabBytes: number;
  let slabCapSource: SlabCapSource;
  if (cliBytes !== undefined) {
    maxVectorSlabBytes = cliBytes;
    slabCapSource = "cli";
  } else if (envBytes !== undefined) {
    maxVectorSlabBytes = envBytes;
    slabCapSource = "env";
  } else {
    const derived = Math.floor(effectiveLimitBytes * DEFAULT_SLAB_FRACTION);
    maxVectorSlabBytes = Math.max(
      DEFAULT_MIN_SLAB_BYTES,
      Math.min(DEFAULT_MAX_SLAB_BYTES, derived),
    );
    slabCapSource = cgroup.cgroupLimitBytes !== null ? "cgroup" : "host";
  }

  const rawSoftThreshold = Math.floor(effectiveLimitBytes * DEFAULT_SOFT_RSS_FRACTION);
  const softRssThresholdBytes = Math.max(
    Math.min(MIN_SOFT_RSS_THRESHOLD_BYTES, Math.max(64 * MIB, effectiveLimitBytes - 64 * MIB)),
    rawSoftThreshold,
  );

  return {
    cgroupLimitBytes: cgroup.cgroupLimitBytes,
    cgroupSource: cgroup.source,
    hostMemoryBytes,
    effectiveLimitBytes,
    maxVectorSlabBytes,
    slabCapSource,
    softRssThresholdBytes,
  };
}

/** Triggers synchronous GC + allocator shrink on Bun so freed cache pages return to OS RSS. */
export function reclaimRuntimeMemory(): void {
  const bunGlobal = globalThis as {
    Bun?: {
      gc?: (sync?: boolean) => void;
      shrink?: () => void;
    };
  };
  try {
    bunGlobal.Bun?.gc?.(true);
    bunGlobal.Bun?.shrink?.();
  } catch {
    /* optional runtime GC/shrink hint */
  }
}

/**
 * Periodic & cooperative soft RSS guard: when process RSS reaches
 * `budget.softRssThresholdBytes`, sheds all regenerable caches on `engine`
 * (at most once per cooldown interval), runs synchronous GC + allocator shrink
 * so Linux OS RSS drops promptly, and optionally emits a structured log line.
 */
export function createMemoryPressureGuard(
  engine: CortexEngine,
  budget: DaemonMemoryBudget,
  options?: {
    intervalMs?: number;
    cooldownMs?: number;
    now?: () => number;
    rssBytes?: () => number;
    onLog?: (line: string) => void;
    onShed?: (event: {
      rssBeforeBytes: number;
      rssAfterBytes: number;
      slabBytesFreed: number;
      cachesCleared: number;
    }) => void;
  },
): MemoryPressureGuard {
  const intervalMs = Math.max(250, options?.intervalMs ?? DEFAULT_SHED_INTERVAL_MS);
  const cooldownMs = Math.max(0, options?.cooldownMs ?? DEFAULT_SHED_COOLDOWN_MS);
  const now = options?.now ?? (() => Date.now());
  const readRss = options?.rssBytes ?? (() => process.memoryUsage().rss);

  let timer: ReturnType<typeof setInterval> | undefined;
  let shedCount = 0;
  let lastShedAt: number | null = null;
  let lastShedRssBeforeBytes: number | null = null;
  let lastShedRssAfterBytes: number | null = null;
  let lastShedSlabBytesFreed = 0;

  const checkNow = (overrideRssBytes?: number): boolean => {
    const rssBeforeBytes = overrideRssBytes ?? readRss();
    if (rssBeforeBytes < budget.softRssThresholdBytes) return false;
    const ts = now();
    if (lastShedAt !== null && ts - lastShedAt < cooldownMs) return false;

    const shed = engine.shedMemoryCaches();
    reclaimRuntimeMemory();
    const rssAfterBytes = overrideRssBytes !== undefined ? readRss() : process.memoryUsage().rss;
    shedCount += 1;
    lastShedAt = ts;
    lastShedRssBeforeBytes = rssBeforeBytes;
    lastShedRssAfterBytes = rssAfterBytes;
    lastShedSlabBytesFreed = shed.slabBytesFreed;
    const event = {
      rssBeforeBytes,
      rssAfterBytes,
      slabBytesFreed: shed.slabBytesFreed,
      cachesCleared: shed.cachesCleared,
    };
    options?.onShed?.(event);
    options?.onLog?.(
      `[cortex:memory] shed count=${shedCount} rssBeforeMiB=${(rssBeforeBytes / MIB).toFixed(1)} ` +
        `rssAfterMiB=${(rssAfterBytes / MIB).toFixed(1)} thresholdMiB=${(budget.softRssThresholdBytes / MIB).toFixed(1)} ` +
        `slabFreedBytes=${shed.slabBytesFreed} cachesCleared=${shed.cachesCleared}`,
    );
    return true;
  };

  return {
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        try {
          checkNow();
        } catch {
          /* pressure check must never crash daemon */
        }
      }, intervalMs);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
    },
    stop() {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
    },
    checkNow,
    stats(): MemoryPressureState {
      return {
        shedCount,
        lastShedAt,
        lastShedRssBeforeBytes,
        lastShedRssAfterBytes,
        lastShedSlabBytesFreed,
      };
    },
  };
}

/** Rate-limited structured log handler for vector-slab refusals. */
export function createSlabRefusalLogger(
  onLog: (line: string) => void,
  cooldownMs = DEFAULT_SHED_COOLDOWN_MS,
  now: () => number = () => Date.now(),
): (info: {
  requestedBytes: number;
  reservedBytes: number;
  capBytes: number;
  refusals: number;
  label?: string;
  scopeId?: string | null;
}) => void {
  let lastLoggedAt = -Infinity;
  return (info) => {
    const ts = now();
    if (ts - lastLoggedAt < cooldownMs) return;
    lastLoggedAt = ts;
    onLog(
      `[cortex:memory] slab_refusal refusals=${info.refusals} requestedMiB=${(info.requestedBytes / MIB).toFixed(1)} ` +
        `reservedMiB=${(info.reservedBytes / MIB).toFixed(1)} capMiB=${(info.capBytes / MIB).toFixed(1)}` +
        (info.label ? ` label=${info.label}` : ""),
    );
  };
}

/** Compact zero-SQL memory block emitted on `GET /health` (keeps `/health` < 4 KiB). */
export function buildHealthMemoryTelemetry(
  engine: CortexEngine,
  budget?: DaemonMemoryBudget,
  guard?: MemoryPressureGuard,
  inFlight?: InFlightConcurrencyTelemetry,
): HealthMemoryTelemetry {
  const mem = process.memoryUsage();
  const slab = engine.getVectorSlabMemoryStats();
  const replay = engine.getVectorReplayStats();
  const effectiveBudgetBytes = budget?.effectiveLimitBytes ?? totalmem();
  return {
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    cgroupLimitBytes: budget?.cgroupLimitBytes ?? null,
    cgroupCurrentBytes: budget?.cgroupLimitBytes !== null ? readCgroupMemoryCurrentBytes() : null,
    effectiveBudgetBytes,
    slabCapBytes: slab.capBytes,
    slabReservedBytes: slab.reservedBytes,
    slabPeakBytes: slab.peakReservedBytes,
    slabRefusals: slab.refusals,
    replayFallbacks: replay.fallbackRebuilds,
    replayFullReloads: replay.fullReloads,
    shedCount: guard?.stats().shedCount ?? 0,
    inFlight: inFlight ?? {
      embed: engine.getEmbedConcurrencyStats().inFlight,
      ingest: 0,
      enrich: 0,
      vision: 0,
      ocr: 0,
    },
  };
}

/** Full zero-SQL memory & concurrency breakdown served by `GET /v1/memory`. */
export function buildDetailedMemoryTelemetry(
  engine: CortexEngine,
  budget: DaemonMemoryBudget,
  guard: MemoryPressureGuard | undefined,
  concurrency: ConcurrencySummary,
  inFlight?: InFlightConcurrencyTelemetry,
): Record<string, unknown> {
  const mem = process.memoryUsage();
  const embedStats = engine.getEmbedConcurrencyStats();
  return {
    process: {
      rssBytes: mem.rss,
      heapTotalBytes: mem.heapTotal,
      heapUsedBytes: mem.heapUsed,
      externalBytes: mem.external,
      arrayBuffersBytes: mem.arrayBuffers,
      cgroupCurrentBytes: budget.cgroupLimitBytes !== null ? readCgroupMemoryCurrentBytes() : null,
    },
    budget: {
      cgroupLimitBytes: budget.cgroupLimitBytes,
      cgroupSource: budget.cgroupSource,
      hostMemoryBytes: budget.hostMemoryBytes,
      effectiveLimitBytes: budget.effectiveLimitBytes,
      maxVectorSlabBytes: budget.maxVectorSlabBytes,
      slabCapSource: budget.slabCapSource,
      softRssThresholdBytes: budget.softRssThresholdBytes,
    },
    vectorSlab: engine.getVectorSlabMemoryStats(),
    vectorReplay: engine.getVectorReplayStats(),
    pressure: guard?.stats() ?? {
      shedCount: 0,
      lastShedAt: null,
      lastShedRssBeforeBytes: null,
      lastShedRssAfterBytes: null,
      lastShedSlabBytesFreed: 0,
    },
    coldReader: coldReaderDiagnostics(engine.db),
    concurrency,
    inFlight: inFlight ?? {
      embed: embedStats.inFlight,
      ingest: 0,
      enrich: 0,
      vision: 0,
      ocr: 0,
    },
  };
}

/** Advisory concurrency/container warnings surfaced in `cortex doctor`. */
export function smallHostMemoryWarnings(
  budget: DaemonMemoryBudget,
  concurrency: ConcurrencySummary,
): string[] {
  const warnings: string[] = [];
  const constrained = budget.effectiveLimitBytes <= 4 * GIB;
  if (budget.cgroupLimitBytes === null && budget.hostMemoryBytes <= 10 * GIB) {
    warnings.push(
      `No container cgroup memory limit detected on a ${Math.round(budget.hostMemoryBytes / MIB)} MiB host; set mem_limit (e.g. 3g) so the runtime heap cannot exhaust host RAM.`,
    );
  }
  if (constrained && concurrency.ingest > 4) {
    warnings.push(
      `Ingest/enrich concurrency (${concurrency.ingest}) is high for a ${Math.round(budget.effectiveLimitBytes / MIB)} MiB budget; consider 1–2 on constrained hosts.`,
    );
  }
  if (constrained && concurrency.embed > 4) {
    warnings.push(
      `Embedding concurrency (${concurrency.embed}) is high for a ${Math.round(budget.effectiveLimitBytes / MIB)} MiB budget; consider 2 on constrained hosts.`,
    );
  }
  if (constrained && concurrency.vision > 2) {
    warnings.push(
      `Vision concurrency (${concurrency.vision}) is high for a ${Math.round(budget.effectiveLimitBytes / MIB)} MiB budget; consider 1 on constrained hosts.`,
    );
  }
  if (constrained && concurrency.ocr > 2) {
    warnings.push(
      `OCR concurrency (${concurrency.ocr}) is high for a ${Math.round(budget.effectiveLimitBytes / MIB)} MiB budget; consider 1 on constrained hosts.`,
    );
  }
  return warnings;
}
