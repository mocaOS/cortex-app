/**
 * `@mocaos/cortex-connectors` public surface.
 *
 * One tiny plugin contract (`ConnectorPlugin<TConfig>`), one generic SQLite
 * store with AES-256-GCM secrets, one sync orchestrator that writes strictly
 * through `CortexEngine`, and the Paperless-ngx reference connector.
 */

export * from "./types.ts";
export * from "./registry.ts";
export * from "./store.ts";
export * from "./sync.ts";
export * from "./paperless.ts";
