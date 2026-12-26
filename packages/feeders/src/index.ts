/**
 * `@mocaos/cortex-feeders` public surface.
 *
 * Structural chunking plus incremental, retraction-aware feeders that turn
 * directories, Markdown/Obsidian vaults and git repositories into signed
 * Cortex v2 Evidence.
 */

export * from "./chunker.ts";
export * from "./code-projection.ts";
export * from "./glob.ts";
export * from "./ingest.ts";
export * from "./folder-feeder.ts";
export * from "./git-feeder.ts";
export * from "./git-layout.ts";
export * from "./github-sync.ts";
export * from "./git-providers/index.ts";
export * from "./watch-webhooks.ts";
