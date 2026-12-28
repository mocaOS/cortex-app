import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, resolveRelativeTemporalWindow, type RecallRequest } from "../src/index.ts";
import { occursInInterval, resolveRequestTime } from "../src/request-time.ts";
const BASE = Date.UTC(2026, 11, 28, 18, 0, 0);
const MIN = 60_000;
type TimeRequest = RecallRequest & { referenceTime?: number; timeZone?: string; eventInterval?: { start: number; end: number } };
const req = (over: Partial<TimeRequest> = {}): TimeRequest => ({ query: "dispatch routes", ...over });
describe("p93-18 request clock", () => {
  test("explicit reference beats asOfValid which beats now; zone and interval echo", () => {
    const explicit = resolveRequestTime(req({ referenceTime: 500, asOfValid: 400, timeZone: "Europe/Berlin", eventInterval: { start: 100, end: 200 } }), 1000);
    expect(explicit).toMatchObject({ referenceTime: 500, timeZone: "Europe/Berlin", eventInterval: { start: 100, end: 200 } });
    expect(resolveRequestTime(req({ asOfValid: 400 }), 1000).referenceTime).toBe(400);
    const implicit = resolveRequestTime(req(), 1000);
    expect(implicit.referenceTime).toBe(1000);
    expect(implicit.eventInterval).toBeUndefined();
    expect(() => new Intl.DateTimeFormat("en", { timeZone: implicit.timeZone })).not.toThrow();
  });
  test("rejects invalid zone, bad interval, and non-finite times", () => {
    const bad = (over: Partial<TimeRequest>, now = 1000) => () => resolveRequestTime(req(over), now);
    for (const call of [bad({ timeZone: "Not/AZone" }), bad({ eventInterval: { start: 10, end: 10 } }), bad({ eventInterval: { start: 20, end: 10 } }), bad({ eventInterval: { start: 0, end: Number.POSITIVE_INFINITY } }), bad({ referenceTime: Number.NaN }), bad({}, Number.NaN)]) expect(call).toThrow();
  });
});
describe("p93-18 occursInInterval", () => {
  test("is half-open and excludes absent or non-finite events", () => {
    const span = { start: 1000, end: 2000 };
    expect([occursInInterval(1000, span), occursInInterval(1999, span)]).toEqual([true, true]);
    expect([occursInInterval(999, span), occursInInterval(2000, span), occursInInterval(2001, span)]).toEqual([false, false, false]);
    expect([occursInInterval(undefined, span), occursInInterval(Number.NaN, span)]).toEqual([false, false]);
  });
});
describe("p93-18 relative clock interpretation", () => {
  const dirs: string[] = [], engines: CortexEngine[] = [];
  afterEach(() => {
    for (const engine of engines.splice(0)) { try { engine.close(); } catch {} }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  test("calendar windows anchor to the bound request instant in the declared time zone", () => {
    const t = Date.UTC(2026, 11, 28, 2, 0, 0); // 02:00Z = Dec 27 21:00 America/New_York
    const utc = resolveRelativeTemporalWindow("dispatch today", t, "UTC");
    const ny = resolveRelativeTemporalWindow("dispatch today", t, "America/New_York");
    expect(utc).toMatchObject({
      startMs: Date.UTC(2026, 11, 28, 0, 0, 0),
      endMs: Date.UTC(2026, 11, 28, 23, 59, 59, 999),
    });
    expect(ny).toMatchObject({
      startMs: Date.UTC(2026, 11, 27, 5, 0, 0),
      endMs: Date.UTC(2026, 11, 28, 4, 59, 59, 999),
    });
    expect(resolveRelativeTemporalWindow("dispatch yesterday", t, "America/New_York")).toMatchObject({
      startMs: Date.UTC(2026, 11, 26, 5, 0, 0),
      endMs: Date.UTC(2026, 11, 27, 4, 59, 59, 999),
    });
    // UTC behavior is byte-identical to the historical fixed-day calculation.
    expect(resolveRelativeTemporalWindow("dispatch yesterday", t, "UTC")).toMatchObject({
      startMs: Date.UTC(2026, 11, 27, 0, 0, 0),
      endMs: Date.UTC(2026, 11, 27, 23, 59, 59, 999),
    });
  });

  test("engine.recall returns timeInterpretation anchored to the single bound request clock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p93-interp-"));
    dirs.push(dir);
    const t = Date.UTC(2026, 11, 28, 2, 0, 0);
    const historical = Date.UTC(2020, 0, 1);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => t });
    engines.push(engine);
    const human = generateKeypair("human:p93-interp", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p93-interp", name: "p93-interp", kind: "private" }, human);
    await engine.recordEvidence({ scopeId: scope.id, content: "User: shift today\nAssistant: dispatch route planned", validAt: historical }, human);
    await engine.recordEvidence({ scopeId: scope.id, content: "User: confirm today\nAssistant: dispatch route cleared", validAt: historical + 1000 }, human);
    const base = {
      scopeId: scope.id,
      query: "User assistant dispatch route today",
      k: 2,
      maxTokens: 512,
      eventInterval: { start: t, end: t + 86_400_000 },
    };
    const utc = await engine.recall({ ...base, timeZone: "UTC" });
    expect(utc.timeInterpretation).toMatchObject({
      referenceTime: t,
      timeZone: "UTC",
      anchorSource: "requestNow",
      eventInterval: base.eventInterval,
      relativeWindow: {
        start: Date.UTC(2026, 11, 28, 0, 0, 0),
        end: Date.UTC(2026, 11, 28, 23, 59, 59, 999),
      },
    });
    const ny = await engine.recall({ ...base, timeZone: "America/New_York" });
    expect(ny.timeInterpretation).toMatchObject({
      referenceTime: t,
      timeZone: "America/New_York",
      anchorSource: "requestNow",
      eventInterval: base.eventInterval,
      relativeWindow: {
        start: Date.UTC(2026, 11, 27, 5, 0, 0),
        end: Date.UTC(2026, 11, 28, 4, 59, 59, 999),
      },
    });
    const explicit = await engine.recall({ ...base, referenceTime: historical, asOfValid: historical, timeZone: "UTC" });
    expect(explicit.timeInterpretation).toMatchObject({
      referenceTime: historical,
      timeZone: "UTC",
      anchorSource: "referenceTime",
    });
    const asOf = await engine.recall({ ...base, asOfValid: historical, timeZone: "UTC" });
    expect(asOf.timeInterpretation?.anchorSource).toBe("asOfValid");
    expect(asOf.timeInterpretation?.referenceTime).toBe(historical);
  });

  test("relative recall cache key follows the bound clock across day changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p93-relative-cache-"));
    dirs.push(dir);
    const day1 = Date.UTC(2026, 11, 28, 2, 0, 0);
    const day5 = Date.UTC(2026, 11, 31, 2, 0, 0);
    let now = day1;
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now });
    engines.push(engine);
    const human = generateKeypair("human:p93-relative-cache", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p93-relative-cache", name: "p93-relative-cache", kind: "private" }, human);
    const content = "User: dispatch route plan alpha\nAssistant: dispatch route plan alpha";
    const evDay1 = await engine.recordEvidence({ scopeId: scope.id, content, validAt: day1 }, human);
    const evDay5 = await engine.recordEvidence({ scopeId: scope.id, content, validAt: day5 }, human);
    const request = {
      scopeId: scope.id,
      query: "User assistant dispatch route today",
      k: 1,
      maxTokens: 512,
      evidenceOnly: true,
    } as const;
    const first = await engine.recall(request);
    expect(first.status).toBe("ok");
    expect(first.items[0]?.id).toBe(evDay1.id);
    expect(first.timeInterpretation?.relativeWindow).toEqual({
      start: Date.UTC(2026, 11, 28, 0, 0, 0),
      end: Date.UTC(2026, 11, 28, 23, 59, 59, 999),
    });
    now = day5;
    const second = await engine.recall(request);
    expect(second.status).toBe("ok");
    expect(second.items[0]?.id).toBe(evDay5.id);
    expect(second.timeInterpretation?.relativeWindow).toEqual({
      start: Date.UTC(2026, 11, 31, 0, 0, 0),
      end: Date.UTC(2026, 11, 31, 23, 59, 59, 999),
    });
    const third = await engine.recall(request);
    expect(third.items[0]?.id).toBe(evDay5.id);
    expect(third.stats.recallCache?.hit).toBe(true);
    // Ordinary non-relative requests keep their cache hit even as the clock moves.
    const plainRequest = {
      scopeId: scope.id,
      query: "dispatch route plan alpha",
      k: 1,
      maxTokens: 512,
      evidenceOnly: true,
    } as const;
    const plainFirst = await engine.recall(plainRequest);
    expect(plainFirst.stats.recallCache?.hit).toBe(false);
    now = day5 + 3_600_000;
    const plainSecond = await engine.recall(plainRequest);
    expect(plainSecond.stats.recallCache?.hit).toBe(true);
  });

  test("omits timeInterpretation for legacy omitted-time requests, emits for relative language", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p93-legacy-clock-"));
    dirs.push(dir);
    const t = Date.UTC(2026, 11, 28, 2, 0, 0);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => t });
    engines.push(engine);
    const human = generateKeypair("human:p93-legacy-clock", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p93-legacy-clock", name: "p93-legacy-clock", kind: "private" }, human);
    await engine.recordEvidence({ scopeId: scope.id, content: "alpha protocol document" }, human);
    const legacy = await engine.recall({ scopeId: scope.id, query: "alpha protocol", k: 5 });
    expect("timeInterpretation" in legacy).toBe(false);
    // Reusing the same request object after dropping its time option must
    // clear the bound interpretation instead of leaking a prior carrier value.
    const reused = { scopeId: scope.id, query: "alpha protocol", k: 5, referenceTime: t } as RecallRequest & { referenceTime?: number };
    const withTime = await engine.recall(reused);
    expect(withTime.timeInterpretation?.anchorSource).toBe("referenceTime");
    delete reused.referenceTime;
    const afterDrop = await engine.recall(reused);
    expect("timeInterpretation" in afterDrop).toBe(false);
    // Relative temporal language is an interpretation even without explicit
    // time options, so the field is emitted with the computed window.
    const relative = await engine.recall({ scopeId: scope.id, query: "alpha protocol today", k: 5 });
    expect(relative.timeInterpretation).toMatchObject({
      referenceTime: t,
      timeZone: "UTC",
      anchorSource: "requestNow",
      relativeWindow: {
        start: Date.UTC(2026, 11, 28, 0, 0, 0),
        end: Date.UTC(2026, 11, 28, 23, 59, 59, 999),
      },
    });
  });
});

describe("p93-18 scoped engine clock control", () => {
  const dirs: string[] = [], engines: CortexEngine[] = [];
  afterEach(() => {
    for (const engine of engines.splice(0)) { try { engine.close(); } catch {} }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  test("late correction differs across recorded cutoffs and never crosses scope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p93-18-")); dirs.push(dir);
    const clock = { now: BASE };
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.now }); engines.push(engine);
    const human = generateKeypair("human:p93-dispatch", "human"); engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "dispatch nights", kind: "private" }, human);
    const other = engine.createScope({ name: "dispatch other", kind: "private" }, human);
    const seed = async (target: string, claimKey: string, content: string, validAt: number) => {
      const ev = await engine.recordEvidence({ scopeId: target, content }, human);
      return engine.assertBelief({ scopeId: target, kind: "fact", claimKey, content, derivedFrom: [ev.id], validAt }, human);
    };
    const ordinary = await seed(scope.id, "route.ordinary", "Ordinary parcels route to Blue depot.", BASE);
    clock.now = BASE + 12 * MIN;
    const correction = await seed(scope.id, "route.cold", "Refrigerated parcels route to Green depot from 18:00.", BASE);
    const foreign = await seed(other.id, "route.cold", "Refrigerated parcels route to Red depot.", BASE);
    const lookup = (asOfRecorded: number, query = "refrigerated parcels route") => engine.recall({ scopeId: scope.id, query, k: 5, asOfValid: BASE + 5 * MIN, asOfRecorded });
    const before = await lookup(BASE + 10 * MIN);
    expect(before.items.some((item) => item.id === correction.id)).toBe(false);
    const after = await lookup(BASE + 15 * MIN);
    expect(after.items.some((item) => item.id === correction.id)).toBe(true);
    expect(after.items.some((item) => item.id === foreign.id)).toBe(false);
    const control = await lookup(BASE + 15 * MIN, "ordinary parcels route");
    expect(control.items.some((item) => item.id === ordinary.id)).toBe(true);
  });
});
