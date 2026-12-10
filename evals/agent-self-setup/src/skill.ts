/**
 * What the agent is allowed to learn from `SKILL.md`.
 *
 * The eval exists to answer one question mechanically: does the shipped skill
 * actually tell an agent to call `cortex_sources({ action: "catalog" })`, or did
 * our docs quietly do the work? `readSkillGuidance` is the single parser both
 * the agent and check `C01` use, so "the agent confirmed the instruction" and
 * "the skill contains the instruction" can never drift apart.
 */

export interface SkillGuidance {
  mentionsTool: boolean;
  mentionsCatalog: boolean;
  mentionsConfigSchema: boolean;
  /** The literal instruction found, if any. */
  catalogInstruction: string | null;
  /** Byte length of the skill the agent received. */
  length: number;
}

const CATALOG_INSTRUCTION_RE =
  /cortex_sources\(\s*\{\s*action\s*:\s*["']catalog["'][^)]*\)\s*\)?/iu;

export function readSkillGuidance(skillText: string): SkillGuidance {
  const instruction = CATALOG_INSTRUCTION_RE.exec(skillText);
  return {
    mentionsTool: /cortex_sources/iu.test(skillText),
    mentionsCatalog: /catalog/iu.test(skillText),
    mentionsConfigSchema: /configSchema/u.test(skillText),
    catalogInstruction: instruction ? instruction[0] : null,
    length: skillText.length,
  };
}
