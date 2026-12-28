import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRecipientGrantRequest, type RecipientGrant } from "@mocaos/cortex-core";
import { buildCrossHostHandoffPacket, verifyCrossHostHandoffPacket } from "../src/p96-handoff-bridge.ts";
const NOW = 1_800_000_000_000, SCOPE = "scope:p96-handoff";
const PI_ACTOR = "principal:pi-actor", HERMES_ACTOR = "principal:hermes-recipient";
const REFS = [{ scopeId: SCOPE, evidenceId: "ev_p96_cited_edit", contentHash: "a".repeat(64) }];
const root = mkdtempSync(join(tmpdir(), "cortex-p96-handoff-"));
const repo = join(root, "repo"), piCwd = join(root, "pi-work"), hermesCwd = join(root, "hermes-work");
for (const dir of [repo, piCwd, hermesCwd]) mkdirSync(dir, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));
type Host = "pi" | "hermes";
type BuildInput = Parameters<typeof buildCrossHostHandoffPacket>[0];
type VerifyContext = Parameters<typeof verifyCrossHostHandoffPacket>[1];
const grantFor = (actor: string, recipient: string): RecipientGrant =>
  createRecipientGrantRequest({
    scopeId: SCOPE, senderPrincipalId: actor, recipientPrincipalId: recipient, now: NOW, ttlMs: 60_000,
  });
const build = (fromHost: Host, toHost: Host, actor: string, recipient: string, cwd: string, grant: RecipientGrant) =>
  buildCrossHostHandoffPacket({
    fromHost, toHost, actorPrincipalId: actor, recipientPrincipalId: recipient, scopeId: SCOPE,
    repoRoot: repo, repoRootOrRemote: repo, workingDirectory: cwd, cwd, grantId: grant.grantId,
    sourceRefs: REFS, now: NOW,
  } as unknown as BuildInput);
const context = (grant: RecipientGrant, cwd: string) =>
  ({
    now: NOW + 1_000, workingDirectory: cwd, cwd, grant, grants: [grant],
    expectedScopeId: SCOPE, scopeId: SCOPE, expectedRecipientPrincipalId: grant.recipientPrincipalId,
  }) as unknown as VerifyContext;
const accepted = (result: unknown): boolean =>
  typeof result === "boolean" ? result
    : typeof result === "object" && result !== null && (result as { ok?: boolean }).ok === true;
const rejects = (call: () => unknown): boolean => {
  try { return !accepted(call()); } catch { return true; }
};
test("Pi -> Hermes completes a grant-bound cited edit after restart", () => {
  const grant = grantFor(PI_ACTOR, HERMES_ACTOR);
  const packet = build("pi", "hermes", PI_ACTOR, HERMES_ACTOR, piCwd, grant);
  const saved = join(root, "pi-to-hermes.json");
  writeFileSync(saved, JSON.stringify({ packet, grant }));
  const restored = JSON.parse(readFileSync(saved, "utf8")) as { packet: ReturnType<typeof build>; grant: RecipientGrant };
  expect(accepted(verifyCrossHostHandoffPacket(restored.packet, context(restored.grant, hermesCwd)))).toBe(true);
  expect(JSON.stringify(packet)).not.toContain(piCwd);
});
test("Hermes -> Pi completes a grant-bound cited edit across working directories", () => {
  const grant = grantFor(HERMES_ACTOR, PI_ACTOR);
  const first = build("hermes", "pi", HERMES_ACTOR, PI_ACTOR, hermesCwd, grant);
  const second = build("hermes", "pi", HERMES_ACTOR, PI_ACTOR, piCwd, grant);
  expect(accepted(verifyCrossHostHandoffPacket(first, context(grant, piCwd)))).toBe(true);
  expect(accepted(verifyCrossHostHandoffPacket(second, context(grant, hermesCwd)))).toBe(true);
  expect(JSON.stringify(first)).not.toContain(hermesCwd);
  expect(JSON.stringify(second)).not.toContain(piCwd);
});
test("packet scope binding rejects tampering", () => {
  const grant = grantFor(PI_ACTOR, HERMES_ACTOR);
  const packet = build("pi", "hermes", PI_ACTOR, HERMES_ACTOR, piCwd, grant) as Record<string, unknown>;
  const tampered = { ...packet, scopeId: "scope:p96-other" };
  expect(rejects(() => verifyCrossHostHandoffPacket(tampered as never, context(grant, hermesCwd)))).toBe(true);
});
test("missing grant fails closed even when both hosts are installed", () => {
  const grant = grantFor(PI_ACTOR, HERMES_ACTOR);
  const packet = build("pi", "hermes", PI_ACTOR, HERMES_ACTOR, piCwd, grant);
  const missing = {
    now: NOW + 1_000, workingDirectory: hermesCwd, cwd: hermesCwd,
    grant: null, grants: [], expectedScopeId: SCOPE, scopeId: SCOPE, installedHosts: ["pi", "hermes"],
  };
  expect(rejects(() => verifyCrossHostHandoffPacket(packet, missing as never))).toBe(true);
});
