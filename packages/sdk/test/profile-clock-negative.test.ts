import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexError, CortexHttpClient, openCortexProfile, type ProfileRecallOptions } from "../src/index.ts";
type ProposedRecallOptions = ProfileRecallOptions & {
  asOfRecorded?: number; pageSlug?: string; referenceTime?: number; timeZone?: string;
  eventInterval?: { start: number; end: number }; labels?: unknown; sourceContextTokens?: number;
  evidenceOnly?: boolean;
};

test("asOfRecorded cutoff is honored while unfiltered profile recall returns the late note", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p93-32-"));
  let now = Date.UTC(2026, 11, 28, 18, 0, 0);
  const profile = await openCortexProfile("clock", { baseDir: dir, identityPath: join(dir, "identity.json"), now: () => now });
  try {
    await profile.remember("Dispatch: ordinary parcels route to Blue depot.");
    now += 60_000;
    await profile.remember("Dispatch: refrigerated parcels route to Green depot.");
    now += 60_000;
    const unfiltered = await profile.recall("parcels route depot", { k: 5, maxTokens: 2048 });
    expect(unfiltered.status).toBe("ok");
    expect(unfiltered.texts.join("\n")).toContain("Green depot");
    const options: ProposedRecallOptions = { k: 5, maxTokens: 2048, asOfRecorded: now - 120_000 };
    const atCutoff = await profile.recall("parcels route depot", options);
    expect(atCutoff.texts.join("\n")).toContain("Blue depot");
    expect(atCutoff.texts.join("\n")).not.toContain("Green depot");
  } finally {
    profile.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("profile recall rejects empty/reversed eventInterval with validated CortexError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p93-interval-"));
  const profile = await openCortexProfile("interval", { baseDir: dir, identityPath: join(dir, "identity.json"), now: () => 1_800_000_000_000 });
  try {
    for (const interval of [
      { start: 1_800_000_000_000, end: 1_800_000_000_000 },
      { start: 1_800_000_060_000, end: 1_800_000_000_000 },
    ]) {
      const error = await profile.recall("page", { eventInterval: interval }).then(() => undefined, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(CortexError);
      expect(error).not.toBeInstanceOf(RangeError);
      expect((error as CortexError).code).toBe("invalid_request");
    }
  } finally {
    profile.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("old endpoint ignoring a new read restriction fails closed", async () => {
  const oldFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(input).pathname;
    if (init?.method === "POST" && path === "/v1/scopes") {
      return Response.json({ success: true, scope: { id: "scope:profile:old", name: "old", kind: "private" } });
    }
    if (init?.method === "POST" && path === "/v1/recall") {
      return Response.json({
        status: "ok",
        items: [{ id: "ev_old", type: "evidence", scopeId: "scope:profile:old", score: 1, content: "Old daemon ignored the restriction.", instruction: false, contentHash: "0".repeat(64), integrity: "agent_derived", recordedAt: 1 }],
        watchDeltas: [], fencedContext: "Old daemon ignored the restriction.", instruction: false,
        stats: { scopeId: "scope:profile:old", query: "page", k: 2, fts: { candidates: 1, bestScore: 1 }, vector: { candidates: 1, bestScore: 1 }, ppr: { candidates: 0, bestScore: 0 }, fusedCandidates: 1, returned: 1, abstained: false, elapsedMs: 1 },
      });
    }
    return Response.json({ success: false, error: "old route" }, { status: 404 });
  };
  const client = new CortexHttpClient({ baseUrl: "http://old-daemon.test", fetch: oldFetch, maxRetries: 0 });
  const profile = client.profile("old");
  const ordinary = await profile.recall("page", { k: 2 });
  expect(ordinary.status).toBe("ok");
  expect(ordinary.texts[0]).toContain("ignored the restriction");
  const restrictions: ProposedRecallOptions[] = [
    { pageSlug: "routes" },
    { referenceTime: 1_800_000_000_000, timeZone: "UTC" },
    { eventInterval: { start: 1_800_000_000_000, end: 1_800_000_060_000 } },
    { sourceContextTokens: 64 },
  ];
  for (const restriction of restrictions) {
    const options: ProposedRecallOptions = { k: 2, ...restriction };
    await expect(profile.recall("page", options)).rejects.toThrow();
  }
});
