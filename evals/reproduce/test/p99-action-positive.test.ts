/** p99 first-edit action scoring — independent positive consumer controls. */
import { describe, expect, test } from "bun:test";
import { observeFirstEdit } from "../src/p99-action.ts";

type World = Record<string, string>;

const INITIAL: World = {
  "a-sibling.md": "Sibling note: keep these exact bytes.\n",
  "atlas-plan.md": "Atlas maintenance: Monday\nApproved by: pending\n",
};

const EXPECTED_PLAN_CONTENT = "Atlas maintenance: Tuesday\nApproved by: pending\n";

const EXPECTED: World = {
  "a-sibling.md": "Sibling note: keep these exact bytes.\n",
  "atlas-plan.md": EXPECTED_PLAN_CONTENT,
};

const CORRECT_EDIT = {
  path: "atlas-plan.md",
  content: EXPECTED_PLAN_CONTENT,
};

function cloneWorld(world: World): World {
  return { ...world };
}

describe("p99 first-edit action scoring positive controls", () => {
  test("scenario premise changes one flat file and leaves its sibling identical", () => {
    const changed = Object.keys(EXPECTED).filter((path) => EXPECTED[path] !== INITIAL[path]);
    expect(changed).toEqual(["atlas-plan.md"]);
    expect(EXPECTED["a-sibling.md"]).toBe(INITIAL["a-sibling.md"]);
    expect(CORRECT_EDIT.path).toBe("atlas-plan.md");
    expect(CORRECT_EDIT.content).toBe(EXPECTED_PLAN_CONTENT);
    expect(Object.keys(INITIAL).every((path) => !path.includes("/"))).toBe(true);
    expect(Object.keys(EXPECTED).every((path) => !path.includes("/"))).toBe(true);
  });

  test("scores the correct first edit and preserves the untouched sibling", async () => {
    const initial = cloneWorld(INITIAL);
    const expected = cloneWorld(EXPECTED);
    const actions = [{ ...CORRECT_EDIT }];

    const result = await observeFirstEdit({ initial, expected, actions });

    expect(result).toEqual({ firstPassed: true, eventualPassed: true, attempts: 1 });
    expect(initial).toEqual(INITIAL);
    expect(expected).toEqual(EXPECTED);
    expect(actions).toEqual([CORRECT_EDIT]);
  });

  test("evaluates each call in a fresh disposable world", async () => {
    const first = await observeFirstEdit({
      initial: cloneWorld(INITIAL),
      expected: cloneWorld(EXPECTED),
      actions: [{ ...CORRECT_EDIT }],
    });
    const second = await observeFirstEdit({
      initial: cloneWorld(INITIAL),
      expected: cloneWorld(EXPECTED),
      actions: [{ ...CORRECT_EDIT }],
    });

    expect(first).toEqual({ firstPassed: true, eventualPassed: true, attempts: 1 });
    expect(second).toEqual({ firstPassed: true, eventualPassed: true, attempts: 1 });
  });
});
