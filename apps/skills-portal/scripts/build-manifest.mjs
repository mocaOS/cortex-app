#!/usr/bin/env node
/**
 * Build the Cortex skills manifest and the portal catalogue.
 *
 * Two coupled outputs, both fully generated so the catalogue can never drift
 * from the folders that are actually served:
 *
 *   public/index.json          machine-readable manifest (manifest_version 2):
 *                              every skill, its status, entry point, and a
 *                              deterministic sha256 + byte count per file.
 *   src/data/skills.generated.ts
 *                              the portal's typed catalogue, derived from the
 *                              same SKILL.md frontmatter.
 *
 * Contract kept from the v1 portal (load-bearing for every installed agent):
 * `cortexskills.org/{skill}/SKILL.md` stays fetchable, `index.json` stays at a
 * stable URL, and regeneration is byte-for-byte idempotent.
 *
 * The v2 catalogue is active-only: the four archived v1-only skills (`apps`,
 * `trainings`, `videogen`, `x402`) were dropped, so `totals.archived` is a
 * constant 0 and no repository path is ever advertised to a visiting agent.
 *
 * Run:   node apps/skills-portal/scripts/build-manifest.mjs
 * Check: node apps/skills-portal/scripts/build-manifest.mjs --check
 *
 * Exit codes: 0 = written / in sync, 1 = validation failure or drift.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const REPO_ROOT = join(ROOT, "..", "..");
const PUBLIC_DIR = join(ROOT, "public");
const INDEX_FILE = join(PUBLIC_DIR, "index.json");
const GENERATED_FILE = join(ROOT, "src", "data", "skills.generated.ts");

const CHECK = process.argv.includes("--check");

/** Directories that are never skills. */
const EXCLUDED_DIRS = new Set(["__pycache__", ".git", "node_modules", "images", "assets"]);

/** Static site assets: served, but not part of a skill payload. */
const EXCLUDED_FILES = new Set([
  "index.json",
  "robots.txt",
  "llms.txt",
  "AGENTS.md",
  "CLAUDE.md",
  "sitemap.xml",
]);

/** Binary assets are not hashed into the manifest (stable, large, low value). */
const EXCLUDED_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".svg",
  ".woff",
  ".woff2",
]);

/** Skills are grouped for the portal; the set is closed on purpose. */
const CATEGORIES = ["core", "features", "harnesses", "ecosystem", "design"];
const STATUSES = ["active"];
const REQUIRED_FIELDS = ["name", "version", "description", "category", "status"];
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

const errors = [];

/**
 * Minimal YAML frontmatter reader: top-level `key: value` scalars only.
 * Quoted values are unquoted; inline `#` comments are stripped from plain
 * scalars. The manifest schema is deliberately flat so this stays boring.
 */
function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};

  const out = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith("#")) continue;
    const entry = rawLine.match(/^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/);
    if (!entry) continue;

    const key = entry[1];
    let value = entry[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1);
      if (entry[2].trim().startsWith('"')) {
        value = value.replace(/\\"/g, '"').replace(/\\n/g, "\n");
      }
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    out[key] = value;
  }
  return out;
}

/** Validate one SKILL.md; a problem is always a hard failure. */
function readSkillMeta(absPath) {
  const markdown = readFileSync(absPath, "utf8");
  const meta = parseFrontmatter(markdown);
  const label = relative(REPO_ROOT, absPath).split(sep).join("/");
  const problems = [];

  for (const field of REQUIRED_FIELDS) {
    if (!meta[field] || !String(meta[field]).trim()) problems.push(`missing \`${field}\``);
  }
  if (meta.version && !SEMVER.test(meta.version)) {
    problems.push(`\`version\` is not semver: "${meta.version}"`);
  }
  if (meta.category && !CATEGORIES.includes(meta.category)) {
    problems.push(`unknown \`category\`: "${meta.category}"`);
  }
  if (meta.status && !STATUSES.includes(meta.status)) {
    problems.push(`unknown \`status\`: "${meta.status}"`);
  }
  if (meta.description && meta.description.trim().length < 20) {
    problems.push("`description` is shorter than 20 characters");
  }

  if (problems.length) {
    errors.push(`${label}: ${problems.join("; ")}`);
  }

  return {
    name: meta.name ?? null,
    version: meta.version ?? null,
    description: meta.description ?? null,
    category: meta.category ?? null,
    status: meta.status ?? "active",
    markdown,
  };
}

function walkFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full));
    else if (!entry.name.endsWith(".pyc")) files.push(full);
  }
  return files;
}

function fileRecord(absPath, baseDir) {
  const data = readFileSync(absPath);
  const rel = relative(baseDir, absPath).split(sep).join("/");
  return {
    path: "/" + rel,
    sha256: createHash("sha256").update(data).digest("hex"),
    bytes: data.length,
  };
}

function isSkillDir(absPath) {
  try {
    return statSync(join(absPath, "SKILL.md")).isFile();
  } catch {
    return false;
  }
}

function hashSkillFiles(dir, baseDir) {
  return walkFiles(dir)
    .filter((f) => !EXCLUDED_EXTENSIONS.has(f.slice(f.lastIndexOf(".")).toLowerCase()))
    .filter((f) => !EXCLUDED_FILES.has(f.split(sep).pop() ?? ""))
    .sort()
    .map((f) => fileRecord(f, baseDir));
}

const activeSkills = [];

for (const entry of readdirSync(PUBLIC_DIR, { withFileTypes: true }).sort((a, b) =>
  a.name.localeCompare(b.name),
)) {
  if (!entry.isDirectory() || EXCLUDED_DIRS.has(entry.name)) continue;
  const dir = join(PUBLIC_DIR, entry.name);

  if (!isSkillDir(dir)) {
    errors.push(`public/${entry.name}/: directory has no SKILL.md (catalogue drift)`);
    continue;
  }

  const meta = readSkillMeta(join(dir, "SKILL.md"));
  if (meta.status !== "active") {
    errors.push(`public/${entry.name}/SKILL.md: active public skill must declare \`status: active\``);
  }

  activeSkills.push({
    slug: entry.name,
    name: meta.name,
    description: meta.description,
    version: meta.version,
    category: meta.category,
    status: "active",
    entry: `/${entry.name}/SKILL.md`,
    url: `https://cortexskills.org/${entry.name}/SKILL.md`,
    files: hashSkillFiles(dir, PUBLIC_DIR),
  });
}

const rootSkillPath = join(PUBLIC_DIR, "SKILL.md");
if (!existsSync(rootSkillPath)) {
  errors.push("public/SKILL.md: missing root skill");
}
const rootMeta = existsSync(rootSkillPath)
  ? readSkillMeta(rootSkillPath)
  : { name: null, version: null, description: null, category: null, status: "active" };
const rootFile = existsSync(rootSkillPath) ? fileRecord(rootSkillPath, PUBLIC_DIR) : null;

const allSkills = activeSkills;
const allFiles = [...activeSkills.flatMap((s) => s.files), ...(rootFile ? [rootFile] : [])];

const manifest = {
  $schema: "https://cortexskills.org/index.json",
  manifest_version: 2,
  root: {
    name: rootMeta.name,
    version: rootMeta.version,
    status: "active",
    entry: "/SKILL.md",
    url: "https://cortexskills.org/SKILL.md",
    ...rootFile,
  },
  skills: allSkills,
  totals: {
    active: activeSkills.length,
    // Schema-stable in manifest_version 2; the v2 surface is active-only.
    archived: 0,
    files: allFiles.length,
    bytes: allFiles.reduce((n, f) => n + f.bytes, 0),
  },
};

/** Portal catalogue. Ordering is fixed so regeneration stays byte-identical. */
const categoryRank = (category) => {
  const index = CATEGORIES.indexOf(category);
  return index === -1 ? CATEGORIES.length : index;
};

const portalSkills = [...activeSkills].sort(
  (a, b) => categoryRank(a.category) - categoryRank(b.category) || a.slug.localeCompare(b.slug),
);

const tsValue = (value) => JSON.stringify(value);

const generated = `// AUTO-GENERATED by apps/skills-portal/scripts/build-manifest.mjs — do not edit.
// Source of truth: apps/skills-portal/public/<skill>/SKILL.md frontmatter.
// Regenerate with: npm run manifest   (verify with: npm run check:manifest)

import type { Skill } from "./skill-types";

export const MANIFEST_VERSION = 2;

export const skills: Skill[] = [
${portalSkills
  .map(
    (s) => `  {
    slug: ${tsValue(s.slug)},
    name: ${tsValue(s.name)},
    description: ${tsValue(s.description)},
    version: ${tsValue(s.version)},
    category: ${tsValue(s.category)},
    status: ${tsValue(s.status)},
    entry: ${tsValue(s.entry)},
    url: ${tsValue(s.url)},
  },`,
  )
  .join("\n")}
];

export const catalogueMeta = {
  manifestVersion: MANIFEST_VERSION,
  rootVersion: ${tsValue(rootMeta.version)},
  active: ${manifest.totals.active},
  files: ${manifest.totals.files},
  bytes: ${manifest.totals.bytes},
} as const;

export const skillCounts = {
${CATEGORIES.map(
  (c) => `  ${tsValue(c)}: ${portalSkills.filter((s) => s.category === c).length},`,
).join("\n")}
} as const;
`;

const indexPayload = JSON.stringify(manifest, null, 2) + "\n";

if (errors.length) {
  console.error("Manifest validation failed:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

if (CHECK) {
  const stale = [];
  if (!existsSync(INDEX_FILE) || readFileSync(INDEX_FILE, "utf8") !== indexPayload) {
    stale.push(relative(REPO_ROOT, INDEX_FILE));
  }
  if (!existsSync(GENERATED_FILE) || readFileSync(GENERATED_FILE, "utf8") !== generated) {
    stale.push(relative(REPO_ROOT, GENERATED_FILE));
  }
  if (stale.length) {
    console.error(`Manifest is out of date: ${stale.join(", ")}`);
    console.error("Run: node apps/skills-portal/scripts/build-manifest.mjs");
    process.exit(1);
  }
  console.log(
    `Manifest in sync — ${manifest.totals.active} active, ${manifest.totals.archived} archived, ` +
      `${manifest.totals.files} files hashed.`,
  );
  process.exit(0);
}

writeFileSync(INDEX_FILE, indexPayload);
writeFileSync(GENERATED_FILE, generated);

console.log(
  `Wrote ${relative(REPO_ROOT, INDEX_FILE)} — ${manifest.totals.active} active, ` +
    `${manifest.totals.archived} archived, ${manifest.totals.files} files hashed.`,
);
console.log(`Wrote ${relative(REPO_ROOT, GENERATED_FILE)} — ${portalSkills.length} catalogue entries.`);
