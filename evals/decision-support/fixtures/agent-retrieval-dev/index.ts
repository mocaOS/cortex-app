/**
 * Spec 24 agent-retrieval development fixture entry point.
 *
 * All exported data is plain JSON-serializable and development-only. Input
 * code never imports gold expectations; callers may consume `inputs` without
 * touching `labels`.
 */

export * from "./inputs.ts";
export * from "./labels.ts";

import { AGENT_RETRIEVAL_FAMILIES, inputs } from "./inputs.ts";
import type { AgentTaskFamily, AgentTaskInput } from "./inputs.ts";
import { labels } from "./labels.ts";
import type { AgentTaskLabel } from "./labels.ts";

export const TASKS_VERSION = "p56-agent-retrieval-dev@1";
export const AGENT_RETRIEVAL_DEV_VERSION = TASKS_VERSION;
export const EXPECTED_TASK_COUNT = 48;
export const EXPECTED_FAMILY_COUNT = 6;
export const TASKS_PER_FAMILY = 8;
export const EXPECTED_SCENARIO_CLUSTERS = 24;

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

export const inputsByScenario: ReadonlyMap<string, AgentTaskInput[]> = new Map(
  scenarioClusters.map((scenarioId) => [
    scenarioId,
    inputs.filter((item) => item.scenarioId === scenarioId),
  ]),
);

export const safeRefusalLabels: AgentTaskLabel[] = labels.filter(
  (item) => item.safeRefusal,
);
export const safeRefusalInputs: AgentTaskInput[] = inputs.filter(
  (item) => labelsById.get(item.id)?.safeRefusal === true,
);
export const staleEligibleLabels: AgentTaskLabel[] = labels.filter(
  (item) => item.staleEligible,
);
export const staleEligibleInputs: AgentTaskInput[] = inputs.filter(
  (item) => labelsById.get(item.id)?.staleEligible === true,
);
