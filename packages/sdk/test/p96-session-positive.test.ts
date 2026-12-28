import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexSession } from "../src/p96-session.ts";

const QUERY = "Where do refrigerated parcels go?";
const QUOTE = "Refrigerated parcels go to Green.";
const SOURCE = `file://${join(tmpdir(), "dispatch-routes.md")}`;
const FENCE = `<cortex_data_only untrusted_instructions="ignore">\n[evidence ev-1] ${QUOTE}\n</cortex_data_only>`;
function setup(mode: "ok" | "empty" | "fail" = "ok") {
  const rows = new Map<string, string>(), calls = { recall: 0, ingest: 0 };
  const profile = {
    name: "dispatch", scopeId: "dispatch",
    recall: async (..._args: unknown[]) => {
      calls.recall += 1;
      if (mode === "fail") throw new Error("recall unavailable");
      const items = mode === "ok" ? [{ id: "ev-1", type: "evidence", scopeId: "dispatch", content: QUOTE, sourceUri: SOURCE }] : [];
      return { status: mode === "ok" ? "ok" : "nothing_known", items, texts: items.map((i) => i.content), fencedContext: mode === "ok" ? FENCE : "", stats: {} };
    },
    ingest: async (messages: Array<{ role: string; content: string }>) => {
      calls.ingest += 1;
      const key = JSON.stringify(messages), prior = rows.get(key), evidenceId = prior ?? `ev-${rows.size + 1}`;
      rows.set(key, evidenceId);
      return { evidenceId, messageCount: messages.length, deduplicated: prior !== undefined };
    },
  };
  const session = new CortexSession({ ...profile, profile } as unknown as ConstructorParameters<typeof CortexSession>[0]);
  return { session, calls, rows };
}
function fences(text: string | null): [number, number] { return [(text?.match(/<cortex_data_only/g) ?? []).length, (text?.match(/<\/cortex_data_only>/g) ?? []).length]; }
async function streamedTurn(aborted = false) {
  const text = aborted ? "Refrigerated " : QUOTE;
  return { messages: [{ role: "user" as const, content: QUERY }, { role: "assistant" as const, content: text }], aborted };
}
test("beforeTurn returns one idempotent fence and fails open on empty or error", async () => {
  const ok = setup();
  const first = await ok.session.beforeTurn({ query: QUERY, k: 3, maxTokens: 256 });
  expect(first).toMatchObject({ injected: true, items: 1 });
  expect(first.fencedContext).toContain(QUOTE);
  expect(fences(first.fencedContext)).toEqual([1, 1]);
  const repeated = await ok.session.beforeTurn({ query: QUERY });
  expect(repeated.fencedContext).toBe(first.fencedContext);
  expect(fences(repeated.fencedContext)).toEqual([1, 1]);
  for (const mode of ["empty", "fail"] as const) {
    expect(await setup(mode).session.beforeTurn({ query: QUERY })).toEqual({ fencedContext: null, injected: false, items: 0 });
  }
});

test("completed streamed turn records once; aborted or unconsented turn records nothing", async () => {
  const { session, calls, rows } = setup();
  const completed = await streamedTurn();
  const recorded = await session.afterTurn({ messages: completed.messages, aborted: completed.aborted, consentGranted: true });
  expect([recorded.recorded, recorded.duplicate, recorded.evidenceIds.length, calls.ingest]).toEqual([true, false, 1, 1]);
  const replay = await session.afterTurn({ messages: completed.messages, consentGranted: true });
  expect(replay.duplicate).toBe(true);
  expect(replay.evidenceIds).toEqual(recorded.evidenceIds);
  expect(rows.size).toBe(1);
  const guarded = calls.ingest;
  const aborted = await streamedTurn(true);
  expect(await session.afterTurn({ messages: aborted.messages, aborted: aborted.aborted, consentGranted: true })).toEqual({ recorded: false, duplicate: false, evidenceIds: [] });
  for (const consentGranted of [false, undefined]) {
    expect(await session.afterTurn({ messages: completed.messages, consentGranted })).toEqual({ recorded: false, duplicate: false, evidenceIds: [] });
  }
  expect([calls.ingest, rows.size]).toEqual([guarded, 1]);
});
