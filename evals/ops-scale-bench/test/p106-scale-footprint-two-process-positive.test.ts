/**
 * Wave 106 Lane 8 independent positive control — footprint sweep & two-process
 * scale.
 *
 * Part 1 drives `runFootprintBoundarySweep` with an exact slab cap boundary and
 * with tiny caps. Every point must report cold and warm measured peak RSS in
 * separate fields from reserved slab bytes and WAL bytes, all snapshot points
 * must stay strictly inside the declared slab cap (including the exact cap and
 * cap - 1 boundary), and the sweep must report zero cap exceptions.
 *
 * Part 2 keeps one real CortexEngine process warm on a disposable store, spawns
 * a second real Bun process that adds one evidence row and forgets another, and
 * spawns a third fresh process as the contemporaneous cold reference. Both the
 * warm process and the second writer/recall process must match the cold
 * reference's exact eligible id order and scores within 1e-6, with zero lost
 * writes and zero stale hits.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CortexEngine,
  generateKeypair,
  scopedVectorSlabBytes,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { runFootprintBoundarySweep } from "../src/p97-footprint-sweep.ts";

const CHILD_FLAG = "--p106-24-child";
const RESULT_PREFIX = "P106_24_CHILD:";
const DIM = 256;
const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const SCOPE = "scope:p106-24-scale";
const QUERY = "zebrafinch quarry parcel route depot manifest";
const BASE_IDS = [
  "ev-p106-base-alpha",
  "ev-p106-base-beta",
  "ev-p106-base-gamma",
] as const;
const FORGET_ID = "ev-p106-obsolete-delta";
const WRITE_ID = "ev-p106-second-process-add";
const BASE_SEEDS: ReadonlyArray<{ id: string; content: string }> = [
  {
    id: BASE_IDS[0],
    content:
      "zebrafinch quarry parcel route depot manifest north ridge forklift loading bay alpha.",
  },
  {
    id: BASE_IDS[1],
    content:
      "zebrafinch quarry parcel route depot manifest cold chain refrigerated vaccine crate beta.",
  },
  {
    id: BASE_IDS[2],
    content:
      "zebrafinch quarry parcel route depot manifest overnight accounting ledger gamma.",
  },
  {
    id: FORGET_ID,
    content:
      "zebrafinch quarry parcel route depot manifest obsolete waterfront crane delta.",
  },
];
const WRITE_CONTENT =
  "zebrafinch quarry parcel route depot manifest river barge customs clearance epsilon.";

type UnknownRecord = Record<string, unknown>;
interface ChildItem { id: string; score: number; content: string | null }
interface ChildResult {
  pid: number;
  role: string;
  status: string;
  writtenId?: string;
  retracted: string[];
  items: ChildItem[];
}
interface ChildConfig {
  role: "write-recall" | "cold-recall";
  dbPath: string;
  scopeId: string;
  principal: PrincipalKeypair;
  now: number;
  query: string;
  k: number;
  maxTokens: number;
  writeId?: string;
  writeContent?: string;
  forgetId?: string;
}

const COLD_RSS_KEYS = [
  "coldPeakRssBytes",
  "coldRssBytes",
  "coldPeakRss",
  "coldRssPeakBytes",
  "peakRssColdBytes",
] as const;
const WARM_RSS_KEYS = [
  "warmPeakRssBytes",
  "warmRssBytes",
  "warmPeakRss",
  "warmRssPeakBytes",
  "peakRssWarmBytes",
] as const;
const SLAB_KEYS = [
  "reservedSlabBytes",
  "reservedVectorSlabBytes",
  "slabBytes",
  "reservedBytes",
  "vectorSlabBytes",
  "reservedSlabReservationBytes",
] as const;
const WAL_KEYS = ["walBytes", "walBytesActual", "sqliteWalBytes"] as const;

function numericField(
  record: UnknownRecord,
  keys: readonly string[],
  label: string,
): { key: string; value: number } {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number") {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      return { key, value };
    }
  }
  throw new Error(`missing ${label}; expected one of ${keys.join(", ")}`);
}

function assertZeroCapExceptions(
  result: UnknownRecord,
  points: readonly UnknownRecord[],
  capBytes: number,
): void {
  for (const key of [
    "capExceptions",
    "capExceededCount",
    "capViolationCount",
    "capViolations",
    "overCapCount",
    "capBreachCount",
  ]) {
    const raw = result[key];
    if (raw !== undefined) {
      const count = typeof raw === "number" ? raw : Array.isArray(raw) ? raw.length : NaN;
      expect(Number.isFinite(count)).toBe(true);
      expect(count).toBe(0);
    }
  }
  for (const key of ["capExceeded", "overCap", "capException", "exceededCap"]) {
    if (typeof result[key] === "boolean") expect(result[key]).toBe(false);
  }
  for (const point of points) {
    for (const key of ["capExceeded", "overCap", "capException", "exceededCap"]) {
      if (typeof point[key] === "boolean") expect(point[key]).toBe(false);
    }
    if (typeof point["withinCap"] === "boolean") expect(point["withinCap"]).toBe(true);
    const slab = numericField(point, SLAB_KEYS, "reserved slab bytes");
    if (point["usedSnapshot"] === true) {
      expect(slab.value).toBeLessThanOrEqual(capBytes);
    }
  }
}

function byRows(points: readonly UnknownRecord[]): Map<number, UnknownRecord> {
  const map = new Map<number, UnknownRecord>();
  for (const point of points) map.set(Number(point["rows"]), point);
  return map;
}

async function runChildMain(): Promise<void> {
  const flagIndex = process.argv.indexOf(CHILD_FLAG);
  const configPath = flagIndex >= 0 ? process.argv[flagIndex + 1] : undefined;
  if (configPath === undefined) throw new Error("missing p106-24 child config path");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as ChildConfig;
  const engine = new CortexEngine({ dbPath: config.dbPath, now: () => config.now });
  try {
    let writtenId: string | undefined;
    let retracted: string[] = [];
    if (config.role === "write-recall") {
      if (
        typeof config.writeId !== "string" ||
        typeof config.writeContent !== "string" ||
        typeof config.forgetId !== "string"
      ) {
        throw new Error("write-recall child missing write/forget fields");
      }
      const written = await engine.recordEvidence(
        {
          scopeId: config.scopeId,
          evidenceId: config.writeId,
          content: config.writeContent,
          sourceClass: "note",
          sourceUri: `p106-24://${config.writeId}`,
          recordedAt: config.now,
          retrievedAt: config.now,
        },
        config.principal,
      );
      writtenId = written.id;
      const forgotten = engine.forget(
        {
          scopeId: config.scopeId,
          evidenceId: config.forgetId,
          reason: "p106-24 second-process add and replace",
        },
        config.principal,
      );
      retracted = [...forgotten.retractedEvidenceIds];
    }
    const response = await engine.recall({
      scopeId: config.scopeId,
      query: config.query,
      k: config.k,
      maxTokens: config.maxTokens,
      fullContent: true,
    });
    console.log(
      `${RESULT_PREFIX}${JSON.stringify({
        pid: process.pid,
        role: config.role,
        status: response.status,
        writtenId,
        retracted,
        items: response.items.map((item) => ({
          id: item.id,
          score: item.score,
          content: item.content ?? null,
        })),
      })}`,
    );
  } finally {
    engine.close();
  }
}

function runChild<T>(config: ChildConfig, cwd: string): T {
  const configPath = join(cwd, `${config.role}.json`);
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const result = spawnSync(
    process.execPath,
    ["--no-env-file", fileURLToPath(import.meta.url), CHILD_FLAG, configPath],
    {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        HOME: cwd,
        TMPDIR: cwd,
        TEMP: cwd,
      },
    },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${config.role} child exited ${String(result.status)}: ${result.stderr.slice(-1200)} ${result.stdout.slice(-400)}`,
    );
  }
  const line = result.stdout
    .split(/\r?\n/u)
    .find((entry) => entry.startsWith(RESULT_PREFIX));
  if (line === undefined) {
    throw new Error(`${config.role} child produced no result line: ${result.stderr.slice(-800)}`);
  }
  return JSON.parse(line.slice(RESULT_PREFIX.length)) as T;
}

if (process.argv.includes(CHILD_FLAG)) {
  await runChildMain();
} else {
  describe("Wave 106 Lane 8 — footprint sweep and two-process scale positive control", () => {
    test("measures cold and warm actual peak RSS separately from reserved slab bytes and WAL", async () => {
      const rows = [4095, 4096] as const;
      const selectivities = [0.1, 0.5, 1] as const;
      const cap = 64 * 1024 * 1024;
      const result = (await runFootprintBoundarySweep({
        rowCounts: rows,
        selectivities,
        maxSlabBytes: cap,
      })) as unknown as UnknownRecord;
      expect(result["ok"]).toBe(true);
      expect(Array.isArray(result["points"])).toBe(true);
      const points = result["points"] as UnknownRecord[];
      expect(points).toHaveLength(rows.length * selectivities.length);

      for (const point of points) {
        expect(point["exactParity"]).toBe(true);
        expect(point["usedSnapshot"]).toBe(true);
        const cold = numericField(point, COLD_RSS_KEYS, "cold peak RSS bytes");
        const warm = numericField(point, WARM_RSS_KEYS, "warm peak RSS bytes");
        const slab = numericField(point, SLAB_KEYS, "reserved slab bytes");
        const wal = numericField(point, WAL_KEYS, "WAL bytes");

        expect(new Set([cold.key, warm.key, slab.key, wal.key]).size).toBe(4);
        expect(cold.value).toBeGreaterThan(1024 * 1024);
        expect(warm.value).toBeGreaterThan(1024 * 1024);
        const expectedSlab = scopedVectorSlabBytes(DIM, Number(point["rows"]));
        expect(slab.value).toBeGreaterThan(0);
        expect(slab.value).toBeGreaterThanOrEqual(expectedSlab);
        expect(cold.value).toBeGreaterThanOrEqual(slab.value);
        expect(warm.value).toBeGreaterThanOrEqual(slab.value);
      }
      assertZeroCapExceptions(result, points, cap);
    });

    test("enforces the slab cap strictly at exact, ±1 byte and tiny caps with zero cap exceptions", async () => {
      const exactCap = scopedVectorSlabBytes(DIM, 4096);
      const underCap = exactCap - 1;

      const under = (await runFootprintBoundarySweep({
        rowCounts: [4095, 4096, 4097],
        selectivities: [0.5],
        maxSlabBytes: underCap,
      })) as unknown as UnknownRecord;
      expect(under["ok"]).toBe(true);
      const underPoints = under["points"] as UnknownRecord[];
      expect(underPoints).toHaveLength(3);
      expect(underPoints.every((point) => point["exactParity"] === true)).toBe(true);
      const underByRows = byRows(underPoints);
      expect(underByRows.get(4095)?.["usedSnapshot"]).toBe(true);
      expect(underByRows.get(4096)?.["usedSnapshot"]).toBe(false);
      expect(underByRows.get(4097)?.["usedSnapshot"]).toBe(false);
      assertZeroCapExceptions(under, underPoints, underCap);

      const exact = (await runFootprintBoundarySweep({
        rowCounts: [4095, 4096, 4097],
        selectivities: [0.5],
        maxSlabBytes: exactCap,
      })) as unknown as UnknownRecord;
      expect(exact["ok"]).toBe(true);
      const exactPoints = exact["points"] as UnknownRecord[];
      expect(exactPoints).toHaveLength(3);
      expect(exactPoints.every((point) => point["exactParity"] === true)).toBe(true);
      const exactByRows = byRows(exactPoints);
      expect(exactByRows.get(4095)?.["usedSnapshot"]).toBe(true);
      expect(exactByRows.get(4096)?.["usedSnapshot"]).toBe(true);
      expect(exactByRows.get(4097)?.["usedSnapshot"]).toBe(false);
      assertZeroCapExceptions(exact, exactPoints, exactCap);

      for (const tinyCap of [1024, 0]) {
        const tiny = (await runFootprintBoundarySweep({
          rowCounts: [4096, 4097],
          selectivities: [0.5, 1],
          maxSlabBytes: tinyCap,
        })) as unknown as UnknownRecord;
        expect(tiny["ok"]).toBe(true);
        const tinyPoints = tiny["points"] as UnknownRecord[];
        expect(tinyPoints).toHaveLength(4);
        expect(tinyPoints.every((point) => point["exactParity"] === true)).toBe(true);
        expect(tinyPoints.every((point) => point["usedSnapshot"] === false)).toBe(true);
        assertZeroCapExceptions(tiny, tinyPoints, tinyCap);
      }
    });

    test("two real processes add/forget and recall with exact cold-reference parity, score delta <= 1e-6 and zero lost/stale hits", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cortex-p106-24-scale-"));
      const dbPath = join(dir, "scale.db");
      const principal = generateKeypair("human:p106-24-scale", "human");
      const engine = new CortexEngine({ dbPath, now: () => NOW });
      try {
        engine.registerPrincipal(principal);
        engine.createScope({ id: SCOPE, name: "p106-24 scale", kind: "private" }, principal);
        for (const seed of BASE_SEEDS) {
          await engine.recordEvidence(
            {
              scopeId: SCOPE,
              evidenceId: seed.id,
              content: seed.content,
              sourceClass: "note",
              sourceUri: `p106-24://${seed.id}`,
              recordedAt: NOW,
              retrievedAt: NOW,
            },
            principal,
          );
        }
        const queryInput = {
          scopeId: SCOPE,
          query: QUERY,
          k: 12,
          maxTokens: 4096,
          fullContent: true,
        };
        await engine.recall(queryInput);
        await engine.recall(queryInput);
        const before = await engine.recall(queryInput);
        expect(before.status).toBe("ok");
        const beforeIds = before.items.map((item) => item.id);
        expect(beforeIds).toContain(FORGET_ID);
        expect(beforeIds).not.toContain(WRITE_ID);

        const writeChild = runChild<ChildResult>(
          {
            role: "write-recall",
            dbPath,
            scopeId: SCOPE,
            principal,
            now: NOW,
            query: QUERY,
            k: 12,
            maxTokens: 4096,
            writeId: WRITE_ID,
            writeContent: WRITE_CONTENT,
            forgetId: FORGET_ID,
          },
          dir,
        );
        expect(writeChild.pid).not.toBe(process.pid);
        expect(writeChild.writtenId).toBe(WRITE_ID);
        expect(writeChild.retracted).toContain(FORGET_ID);

        const cold = runChild<ChildResult>(
          {
            role: "cold-recall",
            dbPath,
            scopeId: SCOPE,
            principal,
            now: NOW,
            query: QUERY,
            k: 12,
            maxTokens: 4096,
          },
          dir,
        );
        expect(cold.pid).not.toBe(process.pid);
        expect(cold.pid).not.toBe(writeChild.pid);

        const warm = await engine.recall(queryInput);
        expect(warm.status).toBe("ok");
        expect(writeChild.status).toBe("ok");
        expect(cold.status).toBe("ok");

        const warmItems = warm.items.map((item) => ({ id: item.id, score: item.score }));
        const childItems = writeChild.items.map((item) => ({ id: item.id, score: item.score }));
        const coldItems = cold.items.map((item) => ({ id: item.id, score: item.score }));
        const warmIds = warmItems.map((item) => item.id);
        const childIds = childItems.map((item) => item.id);
        const coldIds = coldItems.map((item) => item.id);

        expect(coldIds.length).toBeGreaterThan(0);
        expect(warmIds).toEqual(coldIds);
        expect(childIds).toEqual(coldIds);

        let maxScoreDelta = 0;
        for (let index = 0; index < coldItems.length; index += 1) {
          const coldItem = coldItems[index];
          const warmItem = warmItems[index];
          const childItem = childItems[index];
          if (coldItem === undefined || warmItem === undefined || childItem === undefined) {
            throw new Error("indexed recall items missing after ordering parity check");
          }
          maxScoreDelta = Math.max(
            maxScoreDelta,
            Math.abs(warmItem.score - coldItem.score),
            Math.abs(childItem.score - coldItem.score),
          );
        }

        const expectedSurviving = [WRITE_ID, ...BASE_IDS];
        const lostInWarm = expectedSurviving.filter((id) => !warmIds.includes(id));
        const lostInChild = expectedSurviving.filter((id) => !childIds.includes(id));
        const lostWrites = new Set([...lostInWarm, ...lostInChild]).size;
        const staleHits = [FORGET_ID].filter(
          (id) => warmIds.includes(id) || childIds.includes(id) || coldIds.includes(id),
        ).length;

        const report = {
          coldReferenceOrderingParity:
            JSON.stringify(warmIds) === JSON.stringify(coldIds) &&
            JSON.stringify(childIds) === JSON.stringify(coldIds),
          maxScoreDelta,
          lostWrites,
          staleHits,
        };
        expect(report.coldReferenceOrderingParity).toBe(true);
        expect(report.maxScoreDelta).toBeLessThanOrEqual(1e-6);
        expect(report.lostWrites).toBe(0);
        expect(report.staleHits).toBe(0);
        expect(warmIds).toContain(WRITE_ID);
        expect(warmIds).not.toContain(FORGET_ID);
        expect(childIds).toContain(WRITE_ID);
        expect(childIds).not.toContain(FORGET_ID);
        expect(coldIds).not.toContain(FORGET_ID);
      } finally {
        engine.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
