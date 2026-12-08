# `@mocaos/cortex-feeders`

Turn living directories, Markdown/Obsidian vaults and git repositories into
signed Cortex v2 Evidence — incrementally, with automatic retraction when
content disappears.

```ts
import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import { FolderFeeder, GitFeeder } from "@mocaos/cortex-feeders";

const engine = new CortexEngine({ dbPath: "./cortex.db" });
const signer = generateKeypair("service:docs-feeder", "service");
engine.registerPrincipal(signer);

const notes = new FolderFeeder({
  root: "/path/to/vault",
  engine,
  signer,
  scopeId: "team:docs",
  enqueueWorkOrders: true,
});

await notes.sync();          // initial ingest
await notes.sync();          // unchanged files: 0 writes
const watcher = notes.watch(); // debounced live sync

const repo = new GitFeeder({ repoDir: "/path/to/repo", engine, signer, scopeId: "team:docs" });
await repo.sync(); // HEAD, then only `git diff <lastCommit>..HEAD` on later syncs
```

## Design

- **Structural chunking** — Markdown headings and blank-line paragraphs define
  chunks; fenced code blocks are atomic. Chunk ids are deterministic hashes of
  `sourceUri`, heading breadcrumb and content, so syncs can diff chunk sets.
- **Chunk-level deltas** — unchanged chunks keep their evidence id (no writes,
  no re-embeds); only new/changed chunks are signed and embedded.
- **Automatic retraction** — removed chunks, deleted files and rename sources
  call `engine.forget()`, which tombstone the content and cascade through
  derived beliefs.
- **Zero dependencies** — only `@mocaos/cortex-core` and `node:*` builtins.

State (file hashes plus `chunkId -> evidenceId` maps) lives in a small JSON
file: `<root>/.cortex/folder-feeder.json` for folders and
`<git-dir>/cortex-feeders/git-feeder.json` for repositories. Both are
configurable via `statePath`.

## License

Apache-2.0
