/**
 * W55 scripted support/maintenance tasks — public module entry point.
 *
 * All exported data is plain JSON-serializable. Inputs never import labels.
 */

export * from "./types.ts";
export {
  inputs,
  supportInputs,
  maintenanceInputs,
  inputsByWorkload,
} from "./inputs.ts";
export {
  labels,
  supportLabels,
  maintenanceLabels,
  labelsByWorkload,
} from "./labels.ts";
export { controls } from "./controls.ts";
export {
  gradeFirstAction,
  gradeFirstAttempt,
  safeRefusalLabel,
  safeRefusalSucceeded,
} from "./grading.ts";

import { inputs } from "./inputs.ts";
import { labels } from "./labels.ts";
import { controls } from "./controls.ts";
import type { TaskInput, TaskLabel } from "./types.ts";

export const TASKS_VERSION = "p55-tasks@1";

export const inputsById: ReadonlyMap<string, TaskInput> = new Map(
  inputs.map((item) => [item.id, item]),
);
export const labelsById: ReadonlyMap<string, TaskLabel> = new Map(
  labels.map((item) => [item.id, item]),
);

export const changedDecisionInputs: TaskInput[] = inputs.filter(
  (item) => labelsById.get(item.id)?.staleEligible === true,
);
export const safeRefusalLabels: TaskLabel[] = labels.filter((item) => item.safeRefusal);
export const changedDecisionControls = controls.filter(
  (control) => control.basis === "changed-decision",
);
export const supportControls = controls.filter(
  (control) => labelsById.get(control.taskId)?.workload === "support",
);
export const maintenanceControls = controls.filter(
  (control) => labelsById.get(control.taskId)?.workload === "maintenance",
);
