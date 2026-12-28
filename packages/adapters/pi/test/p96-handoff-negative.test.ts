/** Independent negative controls for the proposed p96 cross-host Pi <-> Hermes handoff bridge. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRecipientGrantRequest, derivePortableTaskKey, type RecipientGrant } from "@mocaos/cortex-core";
import { buildCrossHostHandoffPacket, verifyCrossHostHandoffPacket } from "../src/p96-handoff-bridge.ts";
type Fn = (...args: unknown[]) => unknown;
const buildFn = buildCrossHostHandoffPacket as unknown as Fn, verifyFn = verifyCrossHostHandoffPacket as unknown as Fn;
const NOW = 1_800_000_000_000, SCOPE = "scope:handoff-96", OTHER = "scope:handoff-other-96", PI = "pi:agent", HERMES = "hermes:agent";
const REPO = "https://github.com/org/project.git", BRANCH = "task/handoff-96";
const TASK_KEY = derivePortableTaskKey({ repoRootOrRemote: REPO, branchOrTaskSlug: BRANCH, scopeId: SCOPE });
const REFS = [{ scopeId: SCOPE, evidenceId: "ev-handoff-96", contentHash: "a".repeat(64) }];
const ROOT = mkdtempSync(join(tmpdir(), "p96-handoff-"));
const CWD = [join(ROOT, "a"), join(ROOT, "b")] as const;
mkdirSync(CWD[0]); mkdirSync(CWD[1]);
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const makeGrant = (actor: string, recipient: string, scopeId = SCOPE): RecipientGrant => createRecipientGrantRequest({ scopeId, senderPrincipalId: actor, recipientPrincipalId: recipient, taskKey: TASK_KEY, now: NOW, ttlMs: 60_000 });
function input(actor: string, recipient: string, grant: RecipientGrant | null, cwd: string): Record<string, unknown> {
  return { actor, sender: actor, senderPrincipalId: actor, recipient, recipientPrincipalId: recipient, targetPrincipalId: recipient, toPrincipal: recipient,
    scopeId: SCOPE, scope: SCOPE, workingDirectory: cwd, cwd, sourceRefs: REFS, refs: REFS, taskKey: TASK_KEY, repoRootOrRemote: REPO, branchOrTaskSlug: BRANCH,
    sessionId: "session-handoff-96", turnId: "turn-handoff-96", sequence: 1, now: NOW, createdAt: NOW, hostInstalled: true, installedHosts: ["pi", "hermes"], ...(grant !== null ? { grant, recipientGrant: grant } : {}) };
}
async function build(from: "pi" | "hermes", actor: string, recipient: string, grant: RecipientGrant | null, cwd: string): Promise<unknown> {
  const to = from === "pi" ? "hermes" : "pi", base = input(actor, recipient, grant, cwd);
  const hostsList = [{ sourceHost: from, targetHost: to }, { fromHost: from, toHost: to }, { source: from, target: to }, { from, to }];
  for (const hosts of hostsList) for (const call of [() => buildFn({ ...base, ...hosts }), () => buildFn(from, to, { ...base, ...hosts }), () => buildFn(from, { ...base, ...hosts }), () => buildFn({ ...base, ...hosts }, from, to)]) {
    try {
      const out = await Promise.resolve(call());
      if (out !== null && typeof out === "object" && !Array.isArray(out) && (out as Record<string, unknown>).ok !== false && (out as Record<string, unknown>).status !== "rejected") return out;
    } catch {}
  }
  throw new Error("buildCrossHostHandoffPacket rejected the handoff input");
}
function contexts(actor: string, recipient: string, grant: RecipientGrant | null, cwd: string): Array<Record<string, unknown>> {
  const base: Record<string, unknown> = { now: NOW, scopeId: SCOPE, scope: SCOPE, expectedScopeId: SCOPE, actor, sender: actor, senderPrincipalId: actor, recipient, recipientPrincipalId: recipient, targetPrincipalId: recipient, caller: recipient, workingDirectory: cwd, cwd, hostInstalled: true, installed: true, installedHosts: ["pi", "hermes"] };
  return [grant !== null ? { ...base, grant, recipientGrant: grant } : base, grant !== null ? { grant, now: NOW, scopeId: SCOPE, recipient } : { now: NOW, scopeId: SCOPE, recipient }];
}
function decide(out: unknown): boolean | null {
  if (typeof out === "boolean") return out;
  if (out === null || typeof out !== "object") return null;
  const rec = out as Record<string, unknown>;
  for (const key of ["ok", "valid", "allowed", "verified", "accepted"]) if (typeof rec[key] === "boolean") return rec[key] as boolean;
  return typeof rec.status === "string" ? (["ok", "valid", "allowed", "accepted"].includes(rec.status) ? true : ["rejected", "refused", "invalid", "denied"].includes(rec.status) ? false : null) : null;
}
async function accepted(packet: unknown, ctxs: Array<Record<string, unknown>>): Promise<boolean> {
  for (const ctx of ctxs) for (const call of [() => verifyFn(packet, ctx), () => verifyFn(packet, ctx.grant, ctx.now), () => verifyFn(packet, ctx.grant, ctx), () => verifyFn(packet)]) {
    try { if (decide(await Promise.resolve(call())) === true) return true; } catch {}
  }
  return false;
}
function stripGrant(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripGrant);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !/grant/i.test(k)).map(([k, v]) => [k, stripGrant(v)]));
}
describe("p96 cross-host handoff negative controls", () => {
  test("both directions verify matching grants across restart and cwd change", async () => {
    for (const [from, actor, recipient, buildCwd, verifyCwd] of [["pi", PI, HERMES, CWD[0], CWD[1]], ["hermes", HERMES, PI, CWD[1], CWD[0]]] as const) {
      const grant = makeGrant(actor, recipient), packet = await build(from, actor, recipient, grant, buildCwd);
      const json = JSON.stringify(packet);
      expect(json).toContain(actor); expect(json).toContain(recipient);
      const restarted = JSON.parse(json) as unknown;
      expect(await accepted(restarted, contexts(actor, recipient, grant, verifyCwd))).toBe(true);
      expect(await accepted(restarted, contexts(actor, recipient, makeGrant(actor, recipient, OTHER), verifyCwd))).toBe(false);
    }
    expect(PI).not.toBe(HERMES);
  });
  test("missing grant blocks transfer after restart despite installed hosts", async () => {
    const grant = makeGrant(PI, HERMES);
    const restarted = JSON.parse(JSON.stringify(await build("pi", PI, HERMES, grant, CWD[0]))) as unknown;
    expect(await accepted(restarted, contexts(PI, HERMES, grant, CWD[1]))).toBe(true);
    let ungranted: unknown;
    try { ungranted = await build("pi", PI, HERMES, null, CWD[0]); } catch { ungranted = stripGrant(restarted); }
    expect(await accepted(stripGrant(ungranted), contexts(PI, HERMES, null, CWD[1]))).toBe(false);
  });
});
