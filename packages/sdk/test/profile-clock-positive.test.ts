import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asCortexProfile, CortexError, createLocalCortex, openCortexProfile, type CortexClientInterface, type CortexProfile, type ProfileRecallOptions } from "../src/index.ts";
const dirs: string[] = [];
const profiles: CortexProfile[] = [];
afterEach(() => {
  profiles.splice(0).forEach((p) => p.close());
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});
function wrap(base: ReturnType<typeof createLocalCortex>, recall: (r: Record<string, unknown>) => Promise<unknown>) {
  return {
    createScope: (i: Parameters<typeof base.createScope>[0]) => base.createScope(i),
    record: (i: Parameters<typeof base.record>[0]) => base.record(i),
    recall: (r: Record<string, unknown>) => recall(r),
  } as unknown as CortexClientInterface;
}

test("profile recall honors asOfRecorded cutoff while unfiltered includes later evidence", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "cortex-p93-"));
  dirs.push(baseDir);
  let clock = 1_800_000_000_000;
  const profile = await openCortexProfile("clock", { baseDir, identityPath: join(baseDir, "identity.json"), now: () => clock });
  profiles.push(profile);
  await profile.remember("Depot routing: ordinary parcels go to Blue.");
  const cutoff = clock;
  clock += 60_000;
  await profile.remember("Depot routing: refrigerated parcels go to Green.");
  const atCutoff = await profile.recall("Depot routing parcels", { k: 10, asOfRecorded: cutoff });
  const atText = atCutoff.texts.join("\n");
  expect([atCutoff.status, atText.includes("ordinary parcels"), atText.includes("refrigerated parcels")]).toEqual(["ok", true, false]);
  const unfiltered = await profile.recall("Depot routing parcels", { k: 10 });
  const allText = unfiltered.texts.join("\n");
  expect([unfiltered.status, allText.includes("ordinary parcels"), allText.includes("refrigerated parcels")]).toEqual(["ok", true, true]);
});
test("profile recall preserves bound time interpretation through the SDK facade", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "cortex-p93-interp-"));
  dirs.push(baseDir);
  const now = Date.UTC(2026, 11, 28, 2, 0, 0);
  const profile = await openCortexProfile("interp", { baseDir, identityPath: join(baseDir, "identity.json"), now: () => now });
  profiles.push(profile);
  await profile.remember("Dispatch: today refrigerated parcels route to Green.");
  const result = await profile.recall("dispatch today", {
    k: 3,
    maxTokens: 512,
    referenceTime: now,
    timeZone: "America/New_York",
    eventInterval: { start: now - 1000, end: now + 1000 },
    sourceContextTokens: 64,
  });
  expect(result.timeInterpretation).toMatchObject({
    referenceTime: now,
    timeZone: "America/New_York",
    anchorSource: "referenceTime",
    eventInterval: { start: now - 1000, end: now + 1000 },
    relativeWindow: {
      start: Date.UTC(2026, 11, 27, 5, 0, 0),
      end: Date.UTC(2026, 11, 28, 4, 59, 59, 999),
    },
  });
});

test("profile recall forwards read restrictions and fails closed when unsupported", async () => {
  const base = createLocalCortex({ dbPath: ":memory:", identityPath: false });
  try {
    let seen: Record<string, unknown> | undefined;
    let reject = false;
    const profile = asCortexProfile(wrap(base, async (request) => {
      if (reject && request.pageSlug !== undefined) throw new CortexError("unsupported", "restriction unsupported");
      seen = request;
      return base.recall(request as never);
    }), { scopeId: "scope:profile:wire" });
    const labels = { all: [{ key: "route", value: "cold" }] } as unknown as NonNullable<ProfileRecallOptions["labels"]>;
    const options = {
      asOfValid: 1_800_000_000_000, asOfRecorded: 1_799_999_000_000, pageSlug: "routes", referenceTime: 1_800_000_060_000,
      timeZone: "UTC", eventInterval: { start: 1_800_000_000_000, end: 1_800_000_060_000 },
      labels, sourceContextTokens: 64, evidenceOnly: true, k: 3, maxTokens: 256,
    } as ProfileRecallOptions & { evidenceOnly?: boolean };
    await profile.recall("Depot routing parcels", options);
    expect(seen).toMatchObject({
      scopeId: "scope:profile:wire", query: "Depot routing parcels", asOfValid: 1_800_000_000_000, asOfRecorded: 1_799_999_000_000,
      pageSlug: "routes", referenceTime: 1_800_000_060_000, timeZone: "UTC", eventInterval: options.eventInterval,
      sourceContextTokens: 64, evidenceOnly: true, k: 3, maxTokens: 256,
    });
    expect(seen?.labels).toEqual(labels);
    reject = true;
    const error = await profile.recall("Depot routing parcels", { pageSlug: "routes" }).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("unsupported");
  } finally { base.close(); }
});
