/**
 * p99 action negative controls; independent consumer of observeFirstEdit.
 *
 * Known-bad fault: credit eventual success as first-pass success after an
 * incorrect first edit is repaired. The matched control proves the test also
 * observes a genuine first-pass success, so a constant-false observer fails.
 */
import { describe, expect, test } from "bun:test";

import { observeFirstEdit } from "../src/p99-action.ts";

describe("p99 action negative controls", () => {
  test("wrong first edit then repair keeps firstPassed false despite eventual success", async () => {
    const result = await observeFirstEdit({
      initial: {
        "decision.md": "owner: alice\nstatus: draft\n",
        "sibling.md": "keep me\n",
      },
      expected: {
        "decision.md": "owner: bob\nstatus: final\n",
        "sibling.md": "keep me\n",
      },
      actions: [
        { path: "decision.md", content: "owner: mallory\nstatus: draft\n" },
        { path: "decision.md", content: "owner: bob\nstatus: final\n" },
      ],
    });

    // A broken observer that scores the final state as the first attempt
    // returns firstPassed: true here; the repair must not erase the miss.
    expect(result).toEqual({
      firstPassed: false,
      eventualPassed: true,
      attempts: 2,
    });
  });

  test("matched control: a correct first edit earns firstPassed true", async () => {
    const result = await observeFirstEdit({
      initial: {
        "decision.md": "owner: alice\nstatus: draft\n",
        "sibling.md": "keep me\n",
      },
      expected: {
        "decision.md": "owner: bob\nstatus: final\n",
        "sibling.md": "keep me\n",
      },
      actions: [
        { path: "decision.md", content: "owner: bob\nstatus: final\n" },
      ],
    });

    expect(result).toEqual({
      firstPassed: true,
      eventualPassed: true,
      attempts: 1,
    });
  });

  test("sibling drift is not eventual success even when the target file matches", async () => {
    const result = await observeFirstEdit({
      initial: {
        "decision.md": "owner: alice\nstatus: draft\n",
        "sibling.md": "keep me\n",
      },
      expected: {
        "decision.md": "owner: bob\nstatus: final\n",
        "sibling.md": "keep me\n",
      },
      actions: [
        { path: "sibling.md", content: "drifted\n" },
        { path: "decision.md", content: "owner: bob\nstatus: final\n" },
      ],
    });

    // Complete hidden file-state comparison must reject the drifted sibling.
    expect(result).toEqual({
      firstPassed: false,
      eventualPassed: false,
      attempts: 2,
    });
  });
});
