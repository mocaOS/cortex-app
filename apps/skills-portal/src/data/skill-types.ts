/**
 * Portal catalogue types and category metadata.
 *
 * The data itself lives in `skills.generated.ts`, which is produced from the
 * served SKILL.md frontmatter by `scripts/build-manifest.mjs`. Never hand-edit
 * the generated file — change the skill and regenerate.
 */

export type SkillCategory = "core" | "features" | "harnesses" | "ecosystem" | "design";

export type SkillStatus = "active" | "archived";

export interface Skill {
  slug: string;
  name: string;
  description: string;
  version: string;
  category: SkillCategory;
  status: SkillStatus;
  /** Manifest path: `/cortex/SKILL.md` for active, `skills/archive/...` for archived. */
  entry: string;
  /** Public fetch URL for active skills; repository path for archived skills. */
  url: string;
}

export interface SkillCategoryMeta {
  id: SkillCategory;
  label: string;
  description: string;
}

export const categories: SkillCategoryMeta[] = [
  {
    id: "core",
    label: "CORE",
    description: "Record, recall, correct — the daily surface",
  },
  {
    id: "features",
    label: "FEATURES",
    description: "Graph, retrieval, migration, hygiene",
  },
  {
    id: "harnesses",
    label: "HARNESSES",
    description: "One skill, every agent runtime",
  },
  {
    id: "ecosystem",
    label: "ECOSYSTEM",
    description: "Install, scope, secure, migrate",
  },
  {
    id: "design",
    label: "DESIGN",
    description: "Build Cortex-native UIs",
  },
];
