import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, DeterministicMultilingualEmbedder, generateKeypair, type Embedder } from "../src/index.ts";
import { occursInInterval, resolveRequestTime } from "../src/request-time.ts";

const T0 = 1_770_000_000_000;
const T1 = T0 + 86_400_000;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

test("resolveRequestTime precedence and validation", () => {
  const interval = { start: T0, end: T1 };
  expect(resolveRequestTime({ query: "q", referenceTime: T0, asOfValid: T1, timeZone: "America/New_York", eventInterval: interval }, T1 + 9)).toEqual({ referenceTime: T0, timeZone: "America/New_York", eventInterval: interval });
  expect(resolveRequestTime({ query: "q", asOfValid: T0, timeZone: "UTC", eventInterval: interval }, T1).referenceTime).toBe(T0);
  const fallback = resolveRequestTime({ query: "q", timeZone: "Europe/Paris", eventInterval: interval }, T1);
  expect(fallback.referenceTime).toBe(T1);
  expect(fallback.timeZone).toBe("Europe/Paris");
  for (const bad of [
    { query: "q", referenceTime: Number.NaN },
    { query: "q", asOfValid: Number.POSITIVE_INFINITY },
    { query: "q", timeZone: "Mars/Olympus" },
    { query: "q", eventInterval: { start: T1, end: T1 } },
    { query: "q", eventInterval: { start: T1, end: T0 } },
  ]) expect(() => resolveRequestTime(bad, T1)).toThrow();
  expect(() => resolveRequestTime({ query: "q", timeZone: "UTC" }, Number.NaN)).toThrow();
});

test("occursInInterval is half-open and excludes absent events", () => {
  const interval = { start: T0, end: T1 };
  expect(occursInInterval(T0, interval)).toBe(true);
  expect(occursInInterval(T1 - 1, interval)).toBe(true);
  expect(occursInInterval(T0 - 1, interval)).toBe(false);
  expect(occursInInterval(T1, interval)).toBe(false);
  expect(occursInInterval(undefined, interval)).toBe(false);
});

test("eventInterval filters occurrence only and excludes undated rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p93-event-"));
  dirs.push(dir);
  let now = T0;
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now });
  try {
    const human = generateKeypair("human:p93-event", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p93-event", name: "p93-event", kind: "private" }, human);
    const undated = await engine.recordEvidence({ scopeId: scope.id, content: "zebra undated occurrence note" }, human);
    const dated = await engine.recordEvidence({ scopeId: scope.id, content: "zebra dated occurrence note", validAt: T0 }, human);
    const out = await engine.recall({
      scopeId: scope.id,
      query: "zebra occurrence note",
      k: 5,
      evidenceOnly: true,
      eventInterval: { start: T0, end: T0 + 1000 },
    });
    expect(out.items.some((item) => item.id === undated.id)).toBe(false);
    expect(out.items.some((item) => item.id === dated.id)).toBe(true);
  } finally {
    engine.close();
  }
});

test("eventInterval excludes 205 higher-ranked out-of-window distractors before k", async () => {
  class OrthoEmbedder implements Embedder {
    id = "p93-time-ortho@3";
    dim = 3;
    minCosine = 0.5;
    async embed(_text: string): Promise<Float32Array> { return Float32Array.from([0, 1, 0]); }
    async embedBatch(texts: string[]): Promise<Float32Array[]> { return texts.map(() => Float32Array.from([0, 1, 0])); }
    async embedQuery(_query: string): Promise<Float32Array> { return Float32Array.from([1, 0, 0]); }
  }
  const dir = mkdtempSync(join(tmpdir(), "cortex-p93-event-cap-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), embedder: new OrthoEmbedder(), now: () => T0 });
  try {
    const human = generateKeypair("human:p93-event-cap", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p93-event-cap", name: "p93-event-cap", kind: "private" }, human);
    const query = "amber quartz policy route";
    for (let i = 0; i < 205; i += 1) {
      await engine.recordEvidence({
        scopeId: scope.id,
        evidenceId: `ev-out-${String(i).padStart(3, "0")}`,
        content: `${query} ${query} old occurrence`,
        validAt: T0,
      }, human);
    }
    const inside = await engine.recordEvidence({
      scopeId: scope.id,
      evidenceId: "ev-in-window",
      content: `${query} plus padding words padding words`,
      validAt: T1,
    }, human);
    const out = await engine.recall({
      scopeId: scope.id,
      query,
      k: 1,
      evidenceOnly: true,
      eventInterval: { start: T1, end: T1 + 1000 },
    });
    expect(out.status).toBe("ok");
    expect(out.items.map((item) => item.id)).toEqual([inside.id]);
  } finally {
    engine.close();
  }
});

test("includeNeighbors sibling chunks respect eventInterval occurrence eligibility", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p93-neighbor-event-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 });
  try {
    const human = generateKeypair("human:p93-neighbor-event", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p93-neighbor-event", name: "p93-neighbor-event", kind: "private" }, human);
    for (const [token, siblingValidAt] of [
      ["old", T0 - 5_000_000],
      ["undated", undefined],
    ] as const) {
      const sourceUri = `doc://p93/neighbor/${token}`;
      const parent = await engine.recordEvidence({
        scopeId: scope.id,
        evidenceId: `ev-neighbor-${token}-parent`,
        sourceUri,
        content: `approved deployment policy ${token}`,
        validAt: T0,
        metadata: { chunkIndex: 0, labels: { team: "ops" } },
      }, human);
      await engine.recordEvidence({
        scopeId: scope.id,
        evidenceId: `ev-neighbor-${token}-sib`,
        sourceUri,
        content: `SECRET ${token.toUpperCase()} sibling content delta`,
        ...(siblingValidAt !== undefined ? { validAt: siblingValidAt } : {}),
        metadata: { chunkIndex: 1, labels: { team: "ops" } },
      }, human);
      const baseline = await engine.recall({
        scopeId: scope.id,
        query: `approved deployment policy ${token}`,
        k: 1,
        evidenceOnly: true,
        includeNeighbors: true,
      });
      expect(baseline.status).toBe("ok");
      expect(baseline.items[0]?.id).toBe(parent.id);
      expect(JSON.stringify(baseline.items[0]?.neighbors ?? [])).toContain(`SECRET ${token.toUpperCase()}`);
      const filtered = await engine.recall({
        scopeId: scope.id,
        query: `approved deployment policy ${token}`,
        k: 1,
        evidenceOnly: true,
        includeNeighbors: true,
        eventInterval: { start: T0 - 1000, end: T0 + 1000 },
      });
      expect(filtered.status).toBe("ok");
      expect(filtered.items.map((item) => item.id)).toEqual([parent.id]);
      expect(JSON.stringify(filtered.items[0]?.neighbors ?? [])).not.toContain("SECRET");
      expect(JSON.stringify(filtered.fencedContext)).not.toContain("SECRET");
    }
  } finally {
    engine.close();
  }
});

test("future corroboration cannot affect old score", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p93-26-"));
  dirs.push(dir);
  let now = T0;
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now, embedder: new DeterministicMultilingualEmbedder(256) });
  try {
    const human = generateKeypair("human:p93-26", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p93-26", name: "p93-26", kind: "private" }, human);
    const e1 = await engine.recordEvidence({ scopeId: scope.id, content: "Ordinary parcels route to Blue depot.", validAt: T0 }, human);
    const request = { scopeId: scope.id, query: "ordinary parcels route blue", k: 5, maxTokens: 512, referenceTime: T0, asOfValid: T0, timeZone: "UTC", evidenceOnly: true } as const;
    const before = await engine.recall(request);
    expect(before.items.map((item) => item.id)).toEqual([e1.id]);
    now = T1;
    const e2 = await engine.recordEvidence({ scopeId: scope.id, content: "Ordinary parcels route to Blue depot corroborated.", validAt: T1 }, human);
    const after = await engine.recall(request);
    expect(after.items.map((item) => item.id)).toEqual([e1.id]);
    expect(after.items[0]?.score).toBe(before.items[0]?.score);
    const later = await engine.recall({ ...request, referenceTime: T1, asOfValid: T1 });
    expect(later.items.some((item) => item.id === e2.id)).toBe(true);
  } finally { engine.close(); }
});
