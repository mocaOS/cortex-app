import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttentionBudgetTracker } from "../src/index.ts";

type Req = { scopeId: string; taskKey: string; claimKey: string; revision: number; mandatory?: boolean; kind?: string };
type AnyTracker = Record<string, any>;
const scratch = mkdtempSync(join(tmpdir(), "p95-attention-budget-positive-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const shown = (r: unknown): boolean => typeof r === "boolean" ? r :
  Boolean((r as any)?.show ?? (r as any)?.deliver ?? (r as any)?.allowed ??
    (r as any)?.admit ?? (r as any)?.shown ?? (r as any)?.emit);
function call(tracker: AnyTracker, names: string[], req: Req): unknown {
  for (const name of names) {
    const fn = tracker[name];
    if (typeof fn !== "function") continue;
    try { return fn.call(tracker, req); } catch {}
    try { return fn.call(tracker, req.scopeId, req.taskKey, req.claimKey, req.revision, req); } catch {}
  }
  throw new Error(`missing tracker method: ${names.join("/")}`);
}
const poll = (t: AnyTracker, req: Req): boolean => shown(
  call(t, ["poll", "requestNotice", "evaluate", "consider", "request", "check"], req));
const dismiss = (t: AnyTracker, req: Req): void =>
  void call(t, ["dismiss", "dismissNotice", "markDismissed", "mute"], req);
function snapshot(t: AnyTracker): unknown {
  for (const name of ["snapshot", "toJSON", "serialize", "exportState"]) {
    const fn = t[name];
    if (typeof fn === "function") return fn.call(t);
  }
  throw new Error("missing snapshot method");
}
function restore(state: unknown): AnyTracker {
  const ctor = AttentionBudgetTracker as any;
  if (typeof ctor.fromSnapshot === "function") return ctor.fromSnapshot(state);
  if (typeof ctor.restore === "function") return ctor.restore(state);
  return new ctor(state) as AnyTracker;
}
const scope = { scopeId: "scope:p95", taskKey: "task:route" };
describe("p95-18 attention budget positive", () => {
  test("allows one discretionary notice per task revision and resets on a new revision", () => {
    const t = new AttentionBudgetTracker() as AnyTracker;
    const d = { ...scope, kind: "discretionary" };
    expect(poll(t, { ...d, claimKey: "claim:a", revision: 1 })).toBe(true);
    expect(poll(t, { ...d, claimKey: "claim:a", revision: 1 })).toBe(false);
    expect(poll(t, { ...d, claimKey: "claim:b", revision: 1 })).toBe(false);
    expect(poll(t, { ...d, claimKey: "claim:a", revision: 2 })).toBe(true);
    expect(poll(t, { ...d, claimKey: "claim:a", revision: 2 })).toBe(false);
  });
  test("mandatory safety survives dismissal and snapshot restores budget and dismissal state", () => {
    const t = new AttentionBudgetTracker() as AnyTracker;
    const d = { ...scope, kind: "discretionary" }, m = { ...scope, mandatory: true, kind: "mandatory_safety" };
    expect(poll(t, { ...m, claimKey: "claim:s", revision: 5 })).toBe(true);
    expect(poll(t, { ...d, claimKey: "claim:a", revision: 5 })).toBe(true);
    dismiss(t, { ...d, claimKey: "claim:a", revision: 6 });
    expect(poll(t, { ...d, claimKey: "claim:a", revision: 6 })).toBe(false);
    expect(poll(t, { ...m, claimKey: "claim:a", revision: 6 })).toBe(true);
    expect(poll(t, { ...d, claimKey: "claim:c", revision: 8 })).toBe(true);
    const path = join(scratch, "attention-state.json");
    writeFileSync(path, JSON.stringify(snapshot(t)));
    const restored = restore(JSON.parse(readFileSync(path, "utf8")));
    expect(poll(restored, { ...d, claimKey: "claim:c", revision: 8 })).toBe(false);
    expect(poll(restored, { ...d, claimKey: "claim:c", revision: 9 })).toBe(true);
  });
});
