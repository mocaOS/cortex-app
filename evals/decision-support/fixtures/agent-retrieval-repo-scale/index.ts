/**
 * Spec 24 companion fixture entry point: distractor-scaled repository agent track.
 *
 * All exported data is plain JSON-serializable and development-only. Input code
 * never imports gold expectations; callers may consume inputs without labels.
 */

export * from "./inputs.ts";
export * from "./labels.ts";
export { AGENT_RETRIEVAL_FAMILIES } from "../agent-retrieval-dev/inputs.ts";

import { AGENT_RETRIEVAL_FAMILIES } from "../agent-retrieval-dev/inputs.ts";
import { inputs } from "./inputs.ts";
import type { AgentTaskFamily, AgentTaskInput } from "../agent-retrieval-dev/inputs.ts";
import { labels } from "./labels.ts";
import type { AgentTaskLabel } from "./labels.ts";

export const REPO_SCALE_VERSION = "p56-agent-retrieval-repo-scale@1";
export const EXPECTED_TASK_COUNT = 36;
export const EXPECTED_FAMILY_COUNT = 6;
export const TASKS_PER_FAMILY = 6;
export const EXPECTED_SCENARIO_CLUSTERS = 18;
export const EXPECTED_REPOSITORY_DOCUMENTS_MIN = 20;
export const EXPECTED_REPOSITORY_DOCUMENTS_MAX = 30;
export const EXPECTED_REPOSITORY_TOKENS_MIN = 6000;
export const EXPECTED_REPOSITORY_TOKENS_MAX = 12000;

export const inputsById: ReadonlyMap<string, AgentTaskInput> = new Map(
  inputs.map((item) => [item.id, item]),
);
export const labelsById: ReadonlyMap<string, AgentTaskLabel> = new Map(
  labels.map((item) => [item.id, item]),
);

export const inputsByFamily: Record<AgentTaskFamily, AgentTaskInput[]> =
  Object.fromEntries(
    AGENT_RETRIEVAL_FAMILIES.map((family) => [
      family,
      inputs.filter((item) => item.family === family),
    ]),
  ) as Record<AgentTaskFamily, AgentTaskInput[]>;

export const labelsByFamily: Record<AgentTaskFamily, AgentTaskLabel[]> =
  Object.fromEntries(
    AGENT_RETRIEVAL_FAMILIES.map((family) => [
      family,
      labels.filter((item) => item.family === family),
    ]),
  ) as Record<AgentTaskFamily, AgentTaskLabel[]>;

export const scenarioClusters: string[] = [
  ...new Set(inputs.map((item) => item.scenarioId)),
].sort();

export const repositories: string[] = [
  ...new Set(inputs.map((item) => item.repository)),
].sort();

export const inputsByScenario: ReadonlyMap<string, AgentTaskInput[]> = new Map(
  scenarioClusters.map((scenarioId) => [
    scenarioId,
    inputs.filter((item) => item.scenarioId === scenarioId),
  ]),
);

export const inputsByRepository: ReadonlyMap<string, AgentTaskInput[]> = new Map(
  repositories.map((repository) => [
    repository,
    inputs.filter((item) => item.repository === repository),
  ]),
);

export function rawTokensForDocuments(documents: readonly { text: string }[]): number {
  return documents.reduce(
    (sum, document) => sum + Math.ceil(Buffer.byteLength(document.text, "utf8") / 4),
    0,
  );
}
