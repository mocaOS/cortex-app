/**
 * `@mocaos/cortex-client` — one small client for accountable agent memory.
 *
 * Embedded (zero server):
 *   const cortex = createLocalCortex();
 *   await cortex.record({ content: "Deploys happen on Fridays." });
 *
 * Remote (local daemon or team hub):
 *   const cortex = new CortexHttpClient({ baseUrl, apiKey });
 */

export {
  createLocalCortex,
  LocalCortexClient,
} from "./local.ts";
export { CortexHttpClient, CortexHttpError } from "./http.ts";
export * from "./types.ts";
