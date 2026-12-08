/**
 * Single entry point for the portal catalogue.
 *
 * `skills.generated.ts` is written by `scripts/build-manifest.mjs` from the
 * SKILL.md frontmatter that is actually served, so the portal and
 * `public/index.json` can never disagree with the folders on disk.
 */

export type { Skill, SkillCategory, SkillStatus, SkillCategoryMeta } from "./skill-types";
export { categories } from "./skill-types";

export {
  archivedSkills,
  catalogueMeta,
  MANIFEST_VERSION,
  skillCounts,
  skills,
} from "./skills.generated";

import { archivedSkills, skills } from "./skills.generated";
import type { Skill, SkillCategory } from "./skill-types";

/** Active skills for one category, in generated (alphabetical) order. */
export function skillsInCategory(category: SkillCategory): Skill[] {
  return skills.filter((skill) => skill.category === category);
}

/** Look up any skill by slug, active first, then archived. */
export function findSkill(slug: string): Skill | undefined {
  return skills.find((skill) => skill.slug === slug) ?? archivedSkills.find((skill) => skill.slug === slug);
}
