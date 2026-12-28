import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair } from "@mocaos/cortex-core";
import { FolderFeeder, GitConnectionStore, syncGitConnection } from "../src/index.ts";
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) (cleanups.pop() as () => void)(); });
function setup() {
  const root = mkdtempSync(join(tmpdir(), "cortex-feeder-retain-"));
  const engine = new CortexEngine();
  const signer = generateKeypair("human:feeder", "human");
  engine.registerPrincipal(signer);
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const feeder = new FolderFeeder({ root, engine, signer, scopeId });
  const ids = () => engine.listEvidence(scopeId).map((record) => record.id).sort();
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => engine.close());
  return { root, engine, scopeId, feeder, ids };
}
test("parse failure, capped content and unreadable content retain verified state", async () => {
  const { root, engine, scopeId, feeder, ids } = setup();
  const jsonPath = join(root, "broken.json");
  const xmlPath = join(root, "catalog.xml");
  const notePath = join(root, "note.md");
  writeFileSync(jsonPath, JSON.stringify({ title: "Verified", body: "retained value" }));
  writeFileSync(xmlPath, "<catalog><item>verified contents</item></catalog>");
  writeFileSync(notePath, "# Note\n\nverified note content");
  expect((await feeder.sync()).filesAdded).toBe(3);
  const before = ids();
  expect(before.length).toBeGreaterThan(0);
  writeFileSync(jsonPath, "{not valid json", "utf8");
  writeFileSync(xmlPath, "<a>".repeat(70), "utf8");
  chmodSync(notePath, 0o000);
  const skipped = await feeder.sync();
  expect(skipped.filesDeleted).toBe(0);
  expect(skipped.chunksForgotten).toBe(0);
  expect(ids()).toEqual(before);
  for (const id of before) expect(engine.getEvidence(id)?.status).toBe("active");
  expect(engine.listEvidence(scopeId).some((r) => r.content?.includes("verified contents"))).toBe(true);
  expect(Object.keys(feeder.loadState().files).sort()).toEqual(["broken.json", "catalog.xml", "note.md"]);
  chmodSync(notePath, 0o644);
  for (const path of [jsonPath, xmlPath, notePath]) rmSync(path);
  const deleted = await feeder.sync();
  expect(deleted.filesDeleted).toBe(3);
  expect(deleted.chunksForgotten).toBe(before.length);
  expect(ids()).toEqual([]);
  for (const id of before) expect(engine.getEvidence(id)?.status).toBe("retracted");
});
test("incomplete listing retains unseen files while complete absence retracts", async () => {
  const { root, engine, scopeId, feeder, ids } = setup();
  const nested = join(root, "vault");
  const hidden = join(nested, "hidden.md");
  const gone = join(root, "gone.md");
  mkdirSync(nested);
  writeFileSync(hidden, "# Hidden\n\npartial listing evidence");
  writeFileSync(gone, "# Gone\n\ndeletion evidence");
  expect((await feeder.sync()).filesAdded).toBe(2);
  const before = ids();
  chmodSync(nested, 0o000);
  try {
    const partial = await feeder.sync();
    expect(partial.filesDeleted).toBe(0);
    expect(partial.chunksForgotten).toBe(0);
    expect(ids()).toEqual(before);
    expect(feeder.loadState().files["vault/hidden.md"]).toBeDefined();
  } finally {
    chmodSync(nested, 0o755);
  }
  rmSync(gone);
  const complete = await feeder.sync();
  expect(complete.filesDeleted).toBe(1);
  expect(complete.chunksForgotten).toBeGreaterThan(0);
  const active = engine.listEvidence(scopeId);
  expect(active.length).toBe(1);
  expect(active[0]?.sourceUri).toBe("file://vault/hidden.md");
});

test("wiki sweep retains prior pages on truncated, errored or incomplete listings", async () => {
  const repo = mkdtempSync(join(tmpdir(), "cortex-feeder-wiki-repo-"));
  const engine = new CortexEngine();
  const signer = generateKeypair("human:wiki-sweep", "human");
  engine.registerPrincipal(signer);
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const reposDir = mkdtempSync(join(tmpdir(), "cortex-feeder-wiki-repos-"));
  cleanups.push(() => rmSync(repo, { recursive: true, force: true }), () => rmSync(reposDir, { recursive: true, force: true }), () => engine.close());
  const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  git(["init", "-q", "-b", "main"]); git(["config", "user.email", "t@example.test"]); git(["config", "user.name", "T"]);
  writeFileSync(join(repo, "README.md"), "# Readme\n\nmain tree note.\n", "utf8");
  git(["add", "-A"]); git(["commit", "-q", "-m", "seed"]);
  const store = new GitConnectionStore(engine.db, Buffer.from("test-master-key"));
  const connection = store.create({ scopeId, repoUrl: "https://gitea.example.org/owner/repo.git", baseUrl: "https://gitea.example.org", token: "gto_wiki_secret_1234", wikiEnabled: true });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  let mode: "seed" | "cap" | "error" = "seed";
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/wiki/pages")) {
      if (mode === "error") return json({ message: "wiki page list failed" }, 500);
      if (mode === "cap") return json(Array.from({ length: 50 }, (_, i) => ({ title: `Cap ${i + 1}` })));
      return json([{ title: "Home" }, { title: "Setup" }]);
    }
    if (mode === "cap") return json({ title: "Cap", content_base64: "" });
    const title = decodeURIComponent((url.match(/\/wiki\/page\/([^?]+)/)?.[1]) ?? "");
    const content = title === "Home" ? "# Home\n\nwiki home retained.\n" : "# Setup\n\nwiki setup retained.\n";
    return json({ title, sub_url: title, content_base64: Buffer.from(content, "utf8").toString("base64") });
  }) as typeof fetch;
  const base = { engine, signer, store, connectionId: connection.id, reposDir, allowLocalRepo: true, repoUrlOverride: repo, fetchImpl };
  expect((await syncGitConnection(base)).wikiPagesIngested).toBe(2);
  const uris = () => engine.listEvidence(scopeId).map((record) => record.sourceUri ?? "");
  expect(uris().some((url) => url.endsWith("/wiki/Home.md"))).toBe(true);
  expect(uris().some((url) => url.endsWith("/wiki/Setup.md"))).toBe(true);
  mode = "cap";
  await syncGitConnection(base);
  expect(uris().some((url) => url.endsWith("/wiki/Home.md"))).toBe(true);
  expect(uris().some((url) => url.endsWith("/wiki/Setup.md"))).toBe(true);
  mode = "error";
  await syncGitConnection(base);
  expect(uris().some((url) => url.endsWith("/wiki/Home.md"))).toBe(true);
  expect(uris().some((url) => url.endsWith("/wiki/Setup.md"))).toBe(true);
});

test("GitHub wiki incomplete directory listing preserves unread nested pages", async () => {
  const mainRepo = mkdtempSync(join(tmpdir(), "cortex-feeder-ghwiki-main-"));
  const wikiRepo = mkdtempSync(join(tmpdir(), "cortex-feeder-ghwiki-wiki-"));
  const engine = new CortexEngine();
  const signer = generateKeypair("human:ghwiki-sweep", "human");
  engine.registerPrincipal(signer);
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const reposDir = mkdtempSync(join(tmpdir(), "cortex-feeder-ghwiki-repos-"));
  cleanups.push(
    () => rmSync(mainRepo, { recursive: true, force: true }), () => rmSync(wikiRepo, { recursive: true, force: true }),
    () => { try { chmodSync(join(reposDir, `${connection.id}-wiki`, "Guides"), 0o755); } catch {} rmSync(reposDir, { recursive: true, force: true }); },
    () => engine.close());
  const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  for (const dir of [mainRepo, wikiRepo]) {
    git(dir, ["init", "-q", "-b", "main"]); git(dir, ["config", "user.email", "t@example.test"]); git(dir, ["config", "user.name", "T"]);
  }
  writeFileSync(join(mainRepo, "README.md"), "# Readme\n\nmain tree note.\n", "utf8");
  writeFileSync(join(wikiRepo, "Home.md"), "# Home\n\nwiki home retained.\n", "utf8");
  mkdirSync(join(wikiRepo, "Guides")); writeFileSync(join(wikiRepo, "Guides/Setup.md"), "# Setup\n\nwiki setup retained.\n", "utf8");
  git(mainRepo, ["add", "-A"]); git(mainRepo, ["commit", "-q", "-m", "seed"]);
  git(wikiRepo, ["add", "-A"]); git(wikiRepo, ["commit", "-q", "-m", "seed"]);
  const store = new GitConnectionStore(engine.db, Buffer.from("test-master-key"));
  const connection = store.create({ scopeId, repoUrl: "https://github.com/owner/repo.git", wikiEnabled: true });
  const base = { engine, signer, store, connectionId: connection.id, reposDir, allowLocalRepo: true, repoUrlOverride: mainRepo, wikiRepoUrlOverride: wikiRepo };
  expect((await syncGitConnection(base)).wikiPagesIngested).toBe(2);
  chmodSync(join(reposDir, `${connection.id}-wiki`, "Guides"), 0o000);
  rmSync(join(wikiRepo, "Guides/Setup.md"));
  git(wikiRepo, ["add", "-A"]); git(wikiRepo, ["commit", "-q", "-m", "drop setup"]);
  await syncGitConnection(base);
  const uris = engine.listEvidence(scopeId).map((record) => record.sourceUri ?? "");
  expect(uris.some((url) => url.endsWith("/wiki/Home.md"))).toBe(true);
  expect(uris.some((url) => url.endsWith("/wiki/Guides/Setup.md"))).toBe(true);
});
