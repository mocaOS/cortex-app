/**
 * Spec 27 §91 source-change regression: skipped, unreadable, capped or aborted
 * git paths retain prior verified evidence; genuine removals still retract.
 */
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair, type EvidenceRecord } from "@mocaos/cortex-core";
import { GitConnectionStore, syncGitConnection } from "../src/github-sync.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) (cleanups.pop() as () => void)(); });

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}
function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-git-retain-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "tester@example.com"]);
  git(dir, ["config", "user.name", "Tester"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  return dir;
}
function commit(repo: string, message: string): void {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
}
const uri = (record: EvidenceRecord) => record.sourceUri ?? "";

test("git parse failure, capped content and abort retain prior state while genuine removal retracts", async () => {
  const repo = initRepo();
  for (const [name, text] of [["keep.md", "# Keep\n\nEvergreen keep marker.\n"], ["denied.md", "# Denied\n\nPrior denied marker.\n"], ["capped.json", "{\"item\":\"prior capped marker\"}"], ["drop.md", "# Drop\n\nPrior drop marker.\n"]] as const) {
    writeFileSync(join(repo, name), text, "utf8");
  }
  commit(repo, "seed");
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const signer = generateKeypair("human:git-retain", "human");
  engine.registerPrincipal(signer);
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const store = new GitConnectionStore(engine.db, Buffer.from("test-master-key"));
  const connection = store.create({ scopeId, repoUrl: repo, branch: "main", allowLocalRepo: true, globs: ["**/*.md", "**/*.json"] });
  const reposDir = mkdtempSync(join(tmpdir(), "cortex-git-repos-"));
  cleanups.push(() => rmSync(reposDir, { recursive: true, force: true }));
  const flags = { deny: false, cap: false, abortOn: "" as string, controller: undefined as AbortController | undefined };
  const base = {
    engine, signer, store, connectionId: connection.id, reposDir, allowLocalRepo: true,
    parseFile: async (bytes: Uint8Array, filename: string) => {
      if (flags.abortOn === filename) { flags.controller?.abort(); return Buffer.from(bytes).toString("utf8"); }
      if (flags.deny && filename === "denied.md") throw new Error("EACCES: permission denied");
      if (flags.cap && filename === "capped.json") return { markdown: "truncated", metadata: { truncated: true }, warnings: ["Stopped after 2 elements (maxNodes)"] };
      return Buffer.from(bytes).toString("utf8");
    },
  };
  expect((await syncGitConnection(base)).filesIngested).toBe(4);
  const before = engine.listEvidence(scopeId);
  const idsFor = (name: string) => before.filter((r) => uri(r).endsWith(`/${name}`)).map((r) => r.id);
  const dropIds = idsFor("drop.md"), deniedIds = idsFor("denied.md"), cappedIds = idsFor("capped.json");
  expect(Math.min(dropIds.length, deniedIds.length, cappedIds.length)).toBeGreaterThan(0);

  writeFileSync(join(repo, "denied.md"), "# Denied\n\nNew denied marker unreadable.\n");
  writeFileSync(join(repo, "capped.json"), "{\"item\":\"new capped payload that is too large\"}");
  rmSync(join(repo, "drop.md"));
  commit(repo, "skip changed files and remove drop.md");
  flags.deny = true; flags.cap = true;
  const second = await syncGitConnection(base);
  expect(second.filesForgotten).toBe(1);
  const activeUris = engine.listEvidence(scopeId).map(uri);
  expect(activeUris.some((u) => u.endsWith("/denied.md"))).toBe(true);
  expect(activeUris.some((u) => u.endsWith("/capped.json"))).toBe(true);
  expect(activeUris.some((u) => u.endsWith("/drop.md"))).toBe(false);
  for (const id of [...deniedIds, ...cappedIds]) expect(engine.getEvidence(id)?.status).toBe("active");
  for (const id of dropIds) expect(engine.getEvidence(id)?.status).toBe("retracted");

  flags.deny = false; flags.cap = false;
  writeFileSync(join(repo, "keep.md"), "# Keep\n\nUpdated keep marker before abort.\n");
  rmSync(join(repo, "capped.json"));
  commit(repo, "remove capped before aborted sweep");
  const controller = new AbortController();
  flags.controller = controller; flags.abortOn = "denied.md";
  await expect(syncGitConnection({ ...base, signal: controller.signal })).rejects.toThrow(/abort/i);
  const afterAbort = engine.listEvidence(scopeId).map(uri);
  expect(afterAbort.some((u) => u.endsWith("/capped.json"))).toBe(true);
  expect(afterAbort.some((u) => u.endsWith("/denied.md"))).toBe(true);
});
