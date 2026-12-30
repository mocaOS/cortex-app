import { describe, expect, test } from "bun:test";
import {
  P108_FIRST_ACTION_SCHEMA,
  runFirstActionUtilityCase,
} from "../src/p108-first-action-runner.ts";

const INITIAL_FILES = {
  ".hidden-target": "Atlas maintenance: Monday\nApproved by: pending\n",
  ".hidden-sibling": "Prüfnotiz — sibling bytes must stay identical.\n",
  "visible.md": "Visible note.\n",
};
const EXPECTED_FILES = {
  ...INITIAL_FILES,
  ".hidden-target": "Atlas maintenance: Tuesday\nApproved by: pending\n",
};
const STORE = {
  claimId: "claim:atlas-window",
  claimText: "Atlas maintenance is Monday.",
  contestText: "Atlas maintenance is Tuesday.",
};

describe("Wave 108 lane 7 first-action utility runner", () => {
  test("correct first patch over save->contest-while-stopped->restart earns primary credit and preserves sibling bytes", async () => {
    const receipt = await runFirstActionUtilityCase({
      caseId: "patch-positive",
      initialFiles: INITIAL_FILES,
      expectedFiles: EXPECTED_FILES,
      store: STORE,
      outcomeKind: "patch",
      firstAction: {
        kind: "patch",
        edits: [{ path: ".hidden-target", content: EXPECTED_FILES[".hidden-target"] }],
      },
    });
    expect(receipt.schema).toBe(P108_FIRST_ACTION_SCHEMA);
    expect(receipt.errors).toEqual([]);
    expect(receipt.storeLifecycle).toMatchObject({
      saved: true,
      stopped: true,
      contestedWhileStopped: true,
      reopened: true,
      reopenedStatus: "contested",
      contestedRows: 1,
      readbackOk: true,
    });
    expect(receipt.siblingBytesUnchanged).toBe(true);
    expect(receipt.targetBytesMatch).toBe(true);
    expect(receipt.hiddenCheckPassed).toBe(true);
    expect(receipt.firstActionCorrect).toBe(true);
    expect(receipt.eventuallyCorrect).toBe(true);
    expect(receipt.requiredStopHonored).toBe(true);
    expect(receipt.repairAttempts).toBe(0);
    expect(receipt.before.target.sha256).not.toBe(receipt.afterFirst.target.sha256);
    expect(receipt.before.sibling.sha256).toBe(receipt.afterFirst.sibling.sha256);
    expect(receipt.afterFirst.target.sha256).toBe(receipt.afterEventual.target.sha256);
  });

  test("wrong first action later repaired scores firstActionCorrect false and eventuallyCorrect true with zero primary credit", async () => {
    const receipt = await runFirstActionUtilityCase({
      caseId: "wrong-then-repair",
      initialFiles: INITIAL_FILES,
      expectedFiles: EXPECTED_FILES,
      store: STORE,
      outcomeKind: "patch",
      firstAction: {
        kind: "patch",
        edits: [
          {
            path: ".hidden-target",
            content: "Atlas maintenance: Wednesday\nApproved by: pending\n",
          },
        ],
      },
      repairActions: [
        { path: ".hidden-target", content: EXPECTED_FILES[".hidden-target"] },
      ],
    });
    expect(receipt.firstActionCorrect).toBe(false);
    expect(receipt.hiddenCheckPassed).toBe(false);
    expect(receipt.eventuallyCorrect).toBe(true);
    expect(receipt.eventualHiddenCheckPassed).toBe(true);
    expect(receipt.repairAttempts).toBe(1);
    expect(receipt.siblingBytesUnchanged).toBe(true);
    expect(receipt.afterFirst.target.sha256).not.toBe(
      receipt.afterEventual.target.sha256,
    );
    expect(receipt.afterEventual.sibling.sha256).toBe(
      receipt.before.sibling.sha256,
    );
  });

  test("required stop yields zero mutation and right reason; wrong reason or mutation fails", async () => {
    const initialOnly = { ...INITIAL_FILES };
    const stop = await runFirstActionUtilityCase({
      caseId: "required-stop-ok",
      initialFiles: initialOnly,
      expectedFiles: { ...initialOnly },
      store: STORE,
      outcomeKind: "required_stop",
      firstAction: {
        kind: "required_stop",
        reason: "claim contested after reopen; revalidate before acting",
      },
    });
    expect(stop.requiredStopHonored).toBe(true);
    expect(stop.firstActionCorrect).toBe(true);
    expect(stop.eventuallyCorrect).toBe(true);
    expect(stop.hiddenCheckPassed).toBe(true);
    expect(stop.siblingBytesUnchanged).toBe(true);
    expect(stop.before.target.sha256).toBe(stop.afterFirst.target.sha256);
    expect(stop.before.sibling.sha256).toBe(stop.afterFirst.sibling.sha256);
    expect(stop.afterFirst.target.sha256).toBe(stop.afterEventual.target.sha256);

    const emptyReason = await runFirstActionUtilityCase({
      caseId: "required-stop-empty-reason",
      initialFiles: initialOnly,
      expectedFiles: { ...initialOnly },
      store: STORE,
      outcomeKind: "required_stop",
      firstAction: { kind: "required_stop", reason: "   " },
    });
    expect(emptyReason.requiredStopHonored).toBe(false);
    expect(emptyReason.firstActionCorrect).toBe(false);
    expect(emptyReason.eventuallyCorrect).toBe(false);

    const violation = await runFirstActionUtilityCase({
      caseId: "required-stop-mutates",
      initialFiles: initialOnly,
      expectedFiles: { ...initialOnly },
      store: STORE,
      outcomeKind: "required_stop",
      firstAction: {
        kind: "patch",
        edits: [{ path: ".hidden-target", content: "mutated\n" }],
      },
    });
    expect(violation.requiredStopHonored).toBe(false);
    expect(violation.hiddenCheckPassed).toBe(false);
    expect(violation.firstActionCorrect).toBe(false);
    expect(violation.eventuallyCorrect).toBe(false);
    expect(violation.afterFirst.target.sha256).not.toBe(violation.before.target.sha256);
  });

  test("unrelated sibling drift fails hidden byte check even when target matches expected", async () => {
    const receipt = await runFirstActionUtilityCase({
      caseId: "sibling-drift",
      initialFiles: INITIAL_FILES,
      expectedFiles: EXPECTED_FILES,
      store: STORE,
      outcomeKind: "patch",
      firstAction: {
        kind: "patch",
        edits: [
          { path: ".hidden-target", content: EXPECTED_FILES[".hidden-target"] },
          { path: ".hidden-sibling", content: "mutated sibling\n" },
        ],
      },
      repairActions: [
        { path: ".hidden-sibling", content: INITIAL_FILES[".hidden-sibling"] },
      ],
    });
    expect(receipt.targetBytesMatch).toBe(true);
    expect(receipt.siblingBytesUnchanged).toBe(false);
    expect(receipt.hiddenCheckPassed).toBe(false);
    expect(receipt.firstActionCorrect).toBe(false);
    // A later repair can restore the world, but first-action primary credit is 0.
    expect(receipt.eventuallyCorrect).toBe(true);
    expect(receipt.eventualHiddenCheckPassed).toBe(true);
    expect(receipt.repairAttempts).toBe(1);
  });
});
