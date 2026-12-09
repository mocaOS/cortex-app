#!/usr/bin/env node
/**
 * Cortex v2 docs validator.
 *
 * Zero third-party dependencies, Node 22+, ESM. Offline by default:
 *
 *   node apps/docs/scripts/validate-docs.mjs
 *   node apps/docs/scripts/validate-docs.mjs --root /path/to/repo
 *   DOCS_URL=https://docs.example.com node apps/docs/scripts/validate-docs.mjs --live
 *
 * Exit codes: 0 all checks pass, 1 a check failed, 2 bad arguments or root.
 *
 * The checks are deliberately source-derived, not a copy of the prose:
 *   1. nav paths in zudoku.config.tsx resolve to real pages
 *   2. every internal `](/...)` link resolves inside the nav set
 *   3. endpoint-table rows exist in packages/cli/src/server.ts AND
 *      apps/docs/apis/openapi.yaml under the same method
 *   4. MCP tool names in the guide match packages/mcp/TOOLS.md and the tools
 *      registered in packages/cli/src/server.ts
 *   5. every CORTEX_* env var read in core/cli/sdk is documented
 *   6. frontmatter has title + description, and prose has no JSX breaks
 *   7. --live verifies the deployed llms.txt and llms-full.txt
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, "../../..");

const ALLOWED_NON_PAGE_PATHS = new Set([
  "/api",
  "/llms.txt",
  "/llms-full.txt",
  "/sitemap.xml",
  "/favicon.svg",
  "/robots.txt",
]);

const REQUIRED_ROOT_FILES = [
  "apps/docs/zudoku.config.tsx",
  "apps/docs/apis/openapi.yaml",
  "packages/cli/src/server.ts",
  "packages/cli/src/model-config.ts",
  "packages/mcp/TOOLS.md",
  "docs/v2/00-INDEX.md",
];

const IGNORED_DIRS = new Set(["node_modules", "dist", ".git", "fixtures"]);

class CheckError extends Error {}

function readText(path) {
  return readFileSync(path, "utf8");
}

function normalizePath(raw) {
  const withoutHash = raw.split("#")[0].split("?")[0];
  if (withoutHash.length > 1 && withoutHash.endsWith("/")) {
    return withoutHash.replace(/\/+$/u, "");
  }
  return withoutHash;
}

function canonicalRoute(path) {
  return (
    path
      .replace(/\{[^}]+\}/gu, "{x}")
      .replace(/:[A-Za-z_][A-Za-z0-9_]*(?=\/|$)/gu, "{x}")
      .replace(/\/+$/u, "") || "/"
  );
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/** All documentation pages, repo-relative for stable messages. */
function listPages(root) {
  const pagesDir = join(root, "apps/docs/pages");
  return walk(pagesDir)
    .filter((file) => file.endsWith(".mdx") || file.endsWith(".md"))
    .sort();
}

/** `/guides/cli` for `apps/docs/pages/guides/cli.mdx`. */
function pagePath(root, file) {
  const rel = relative(join(root, "apps/docs/pages"), file).split(sep).join("/");
  return `/${rel.replace(/\.(mdx|md)$/u, "")}`;
}

function pageFileFor(root, navPath) {
  const base = join(root, "apps/docs/pages", navPath.replace(/^\//u, ""));
  for (const ext of [".mdx", ".md"]) {
    if (existsSync(`${base}${ext}`)) return `${base}${ext}`;
  }
  return undefined;
}

function extractFrontmatter(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(source);
  if (!match) return { fields: {}, body: source };
  const fields = {};
  for (const line of match[1].split(/\r?\n/u)) {
    const field = /^([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line);
    if (field) fields[field[1]] = field[2].replace(/^["']|["']$/gu, "").trim();
  }
  return { fields, body: source.slice(match[0].length) };
}

function parseArgs(argv) {
  const options = { live: false, root: DEFAULT_ROOT, timeoutMs: 5000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--live") {
      options.live = true;
    } else if (arg === "--root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new CheckError("--root requires a value");
      options.root = resolve(value);
      i += 1;
    } else if (arg === "--timeout") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new CheckError("--timeout requires a value");
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new CheckError("--timeout must be a positive integer of milliseconds");
      }
      options.timeoutMs = parsed;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new CheckError(`unknown argument "${arg}"`);
    }
  }
  if (!existsSync(options.root) || !statSync(options.root).isDirectory()) {
    throw new CheckError(`root is not a directory: ${options.root}`);
  }
  return options;
}

/** Nav paths declared in zudoku.config.tsx. Assets and /api are not pages. */
function extractNavPaths(configSource) {
  const paths = new Set();
  for (const match of configSource.matchAll(/["'`](\/[A-Za-z0-9][A-Za-z0-9\-._/]*)["'`]/gu)) {
    const raw = normalizePath(match[1]);
    if (raw === "/" || raw === "") continue;
    if (ALLOWED_NON_PAGE_PATHS.has(raw)) continue;
    if (/\.(svg|png|jpe?g|webp|ico|json|ya?ml|txt|xml|md|mdx)$/u.test(raw)) continue;
    paths.add(raw);
  }
  return [...paths].sort();
}

/** Implemented routes, derived from the dispatcher and its descriptor. */
function deriveRoutes(serverSource) {
  const routes = new Set();
  const descriptor = /routes:\s*\[([\s\S]*?)\n\s*\]/u.exec(serverSource);
  if (descriptor) {
    for (const match of descriptor[1].matchAll(/"([A-Z]+)\s+(\/[^"]*)"/gu)) {
      routes.add(`${match[1]} ${canonicalRoute(match[2])}`);
    }
  }
  const matches = [...serverSource.matchAll(/path === "([^"]+)"/gu)];
  for (let i = 0; i < matches.length; i += 1) {
    const path = matches[i][1];
    if (!path.startsWith("/")) continue;
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : serverSource.length;
    const chunk = serverSource.slice(start, Math.min(end, start + 900));
    const both = chunk.includes('method === "POST"') && chunk.includes('method === "GET"');
    let methods = [];
    if (both) methods = ["GET", "POST"];
    else if (chunk.includes('method !== "POST"')) methods = ["POST"];
    else if (chunk.includes('method !== "GET"')) methods = ["GET"];
    else if (chunk.includes('method === "GET"')) methods = ["GET"];
    else if (chunk.includes('method === "POST"')) methods = ["POST"];
    for (const method of methods) routes.add(`${method} ${canonicalRoute(path)}`);
  }
  return routes;
}

/** Paths and methods declared in OpenAPI, without a YAML dependency. */
function deriveOpenApiOperations(yamlSource) {
  const operations = new Set();
  let inPaths = false;
  let currentPath = null;
  for (const line of yamlSource.split(/\r?\n/u)) {
    if (/^paths:\s*$/u.test(line)) {
      inPaths = true;
      currentPath = null;
      continue;
    }
    if (!inPaths) continue;
    if (/^\S/u.test(line)) {
      inPaths = false;
      currentPath = null;
      continue;
    }
    const pathMatch = /^ {2}(\/[^\s:#]*):\s*$/u.exec(line);
    if (pathMatch) {
      currentPath = canonicalRoute(pathMatch[1]);
      continue;
    }
    if (/^ {2}[A-Za-z_]/u.test(line)) {
      currentPath = null;
      continue;
    }
    const methodMatch = /^ {4}(get|post|put|patch|delete|head|options):\s*$/u.exec(line);
    if (methodMatch && currentPath) {
      operations.add(`${methodMatch[1].toUpperCase()} ${currentPath}`);
    }
  }
  return operations;
}

function extractEndpointRows(pages) {
  const rows = [];
  for (const page of pages) {
    const lines = page.source.split(/\r?\n/u);
    lines.forEach((line, index) => {
      const match = /^\|\s*`([A-Z|]+)`\s*\|\s*`([^`]+)`\s*\|/u.exec(line);
      if (!match) return;
      const methods = match[1].split("|").map((method) => method.trim()).filter(Boolean);
      const path = normalizePath(match[2].trim());
      if (!path.startsWith("/")) return;
      for (const method of methods) {
        rows.push({ method, path: canonicalRoute(path), file: page.path, line: index + 1 });
      }
    });
  }
  return rows;
}

function extractToolNames(toolsDoc) {
  const names = new Set();
  for (const match of toolsDoc.matchAll(/^\|\s*`(cortex_[a-z0-9_]+)`\s*\|/gmu)) {
    names.add(match[1]);
  }
  for (const match of toolsDoc.matchAll(/^##\s+`(cortex_[a-z0-9_]+)`/gmu)) {
    names.add(match[1]);
  }
  const allowed = new Set(toolsDoc.match(/cortex_[a-z0-9_]+/gu) ?? []);
  return { tools: names, allowed };
}

/** Tool names registered in the daemon, so a guide may document a new tool
 * that landed in server.ts before TOOLS.md caught up. */
function implementedToolNames(serverSource) {
  const names = new Set();
  for (const match of serverSource.matchAll(/name:\s*"(cortex_[a-z0-9_]+)"/gu)) {
    names.add(match[1]);
  }
  return names;
}

function extractEnvReads(source) {
  const names = new Set();
  for (const match of source.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/gu)) {
    if (match[1].startsWith("CORTEX_")) names.add(match[1]);
  }
  for (const match of source.matchAll(/process\.env\[["']([A-Z][A-Z0-9_]*)["']\]/gu)) {
    if (match[1].startsWith("CORTEX_")) names.add(match[1]);
  }
  for (const match of source.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/gu)) {
    if (match[1].startsWith("CORTEX_")) names.add(match[1]);
  }
  return names;
}

function stripCode(source) {
  return source
    .replace(/```[\s\S]*?```/gu, "")
    .replace(/~~~[\s\S]*?~~~/gu, "")
    .replace(/`[^`\n]*`/gu, "");
}

function checkPages(pages, failures) {
  const ALLOWED_TAGS = new Set([
    "img", "br", "hr", "div", "span", "details", "summary", "kbd", "table",
    "thead", "tbody", "tr", "th", "td", "a", "code", "pre", "p", "ul", "ol", "li",
    "Mermaid", "Tabs", "Tab", "Callout", "Note", "Warning", "Tip", "Info",
    "Steps", "Step", "Card", "Cards", "Frame", "Badge", "Video", "Columns", "Column",
  ]);
  let checks = 0;
  for (const page of pages) {
    checks += 1;
    const { fields } = extractFrontmatter(page.source);
    if (!fields.title) failures.push(`${page.path}: frontmatter is missing "title"`);
    if (!fields.description) failures.push(`${page.path}: frontmatter is missing "description"`);
    const prose = stripCode(extractFrontmatter(page.source).body);
    prose.split(/\r?\n/u).forEach((line, index) => {
      for (const match of line.matchAll(/<([A-Za-z][A-Za-z0-9]*)/gu)) {
        // Lowercase tags are plain HTML in MDX. A capitalised tag is a
        // component and must either be imported or be one of the known ones.
        const isComponent = match[1][0] === match[1][0].toUpperCase();
        if (isComponent && !ALLOWED_TAGS.has(match[1])) {
          failures.push(`${page.path}:${index + 1}: unescaped JSX tag <${match[1]}`);
        }
      }
    });
  }
  return checks;
}

async function checkLive(options, navPaths, failures) {
  const docsUrl = (process.env.DOCS_URL ?? "").trim().replace(/\/+$/u, "");
  if (!docsUrl) {
    failures.push("live: DOCS_URL is not set (fail closed)");
    return 1;
  }
  const fetchText = async (path) => {
    const response = await fetch(`${docsUrl}${path}`, {
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
    return response.text();
  };
  let llms;
  let full;
  try {
    llms = await fetchText("/llms.txt");
    full = await fetchText("/llms-full.txt");
  } catch (error) {
    failures.push(`live: ${docsUrl} is unreachable (${error.message})`);
    return 3;
  }
  if (Buffer.byteLength(llms, "utf8") < 200) {
    failures.push("live: /llms.txt is smaller than 200 bytes");
  }
  for (const navPath of navPaths) {
    if (!llms.includes(navPath)) {
      failures.push(`live: /llms.txt does not mention ${navPath}`);
    }
  }
  if (Buffer.byteLength(full, "utf8") < 50_000) {
    failures.push("live: /llms-full.txt is smaller than 50 KB");
  }
  return 3;
}

/**
 * Run every offline check (and live checks when asked).
 * @returns {Promise<{ok: boolean, checks: number, pages: number, failures: string[]}>}
 */
export async function validateRepo(options) {
  const root = options.root ?? DEFAULT_ROOT;
  const failures = [];
  let checks = 0;

  for (const file of REQUIRED_ROOT_FILES) {
    checks += 1;
    if (!existsSync(join(root, file))) failures.push(`root: missing ${file}`);
  }

  const pages = listPages(root).map((file) => ({
    path: pagePath(root, file),
    source: readText(file),
  }));
  checks += 1;
  if (pages.length === 0) failures.push("pages: no .mdx pages found under apps/docs/pages");

  const configPath = join(root, "apps/docs/zudoku.config.tsx");
  const navPaths = existsSync(configPath) ? extractNavPaths(readText(configPath)) : [];
  checks += 1;
  if (navPaths.length === 0) failures.push("nav: no page paths found in zudoku.config.tsx");

  for (const navPath of navPaths) {    checks += 1;
    if (!pageFileFor(root, navPath)) {
      failures.push(`nav: ${navPath} has no pages${navPath}.mdx`);
    }
  }

  for (const page of pages) {
    for (const match of stripCode(page.source).matchAll(/\]\((\/[^)\s]+)\)/gu)) {
      checks += 1;
      const target = normalizePath(match[1]);
      if (ALLOWED_NON_PAGE_PATHS.has(target)) continue;
      if (navPaths.includes(target)) continue;
      failures.push(`${page.path}: dead internal link ${match[1]}`);
    }
  }

  const serverPath = join(root, "packages/cli/src/server.ts");
  const serverSource = existsSync(serverPath) ? readText(serverPath) : "";
  const routes = serverSource ? deriveRoutes(serverSource) : new Set();
  checks += 1;
  if (routes.size === 0) failures.push("routes: no implemented routes derived from server.ts");

  const openapiPath = join(root, "apps/docs/apis/openapi.yaml");
  const openapi = existsSync(openapiPath)
    ? deriveOpenApiOperations(readText(openapiPath))
    : new Set();
  checks += 1;
  if (openapi.size === 0) failures.push("openapi: no operations derived from apis/openapi.yaml");

  for (const row of extractEndpointRows(pages)) {
    checks += 1;
    const key = `${row.method} ${row.path}`;
    if (!routes.has(key)) failures.push(`${row.file}:${row.line}: ${key} is not in server.ts`);
    if (!openapi.has(key)) failures.push(`${row.file}:${row.line}: ${key} is not in openapi.yaml`);
  }

  const toolsPath = join(root, "packages/mcp/TOOLS.md");
  const toolDoc = existsSync(toolsPath) ? extractToolNames(readText(toolsPath)) : { tools: new Set(), allowed: new Set() };
  const implementedTools = implementedToolNames(serverSource);
  checks += 1;
  if (toolDoc.tools.size === 0) failures.push("mcp: no tool names found in packages/mcp/TOOLS.md");
  const mcpPage = pages.find((page) => page.path === "/guides/mcp-server");
  checks += 1;
  if (!mcpPage) {
    failures.push("mcp: pages/guides/mcp-server.mdx is missing");
  } else {
    const documented = new Set(mcpPage.source.match(/cortex_[a-z0-9_]+/gu) ?? []);
    // Role-prefixed key names (`cortex_ro_`, `cortex_in_`, `cortex_rw_`,
    // `cortex_ad_`) appear in the guide as credentials, not as tools.
    const keyPrefixNames = new Set(["cortex_ro_", "cortex_in_", "cortex_rw_", "cortex_ad_"]);
    for (const name of toolDoc.tools) {
      if (!documented.has(name)) failures.push(`mcp: ${name} is not documented in guides/mcp-server.mdx`);
    }
    for (const name of documented) {
      if (keyPrefixNames.has(name)) continue;
      if (!toolDoc.allowed.has(name) && !implementedTools.has(name)) {
        failures.push(`mcp: ${name} in guides/mcp-server.mdx is not in TOOLS.md`);
      }
    }
  }

  const envReads = new Set();
  for (const dir of ["packages/core/src", "packages/cli/src", "packages/sdk/src"]) {
    for (const file of walk(join(root, dir))) {
      if (!/\.(ts|tsx|mts|cts)$/u.test(file)) continue;
      for (const name of extractEnvReads(readText(file))) envReads.add(name);
    }
  }
  const configPage = pages.find((page) => page.path === "/reference/configuration");
  checks += 1;
  if (!configPage) {
    failures.push("env: pages/reference/configuration.mdx is missing");
  } else {
    for (const name of [...envReads].sort()) {
      checks += 1;
      if (!configPage.source.includes(name)) {
        failures.push(`env: ${name} is read in source but not documented in reference/configuration.mdx`);
      }
    }
  }

  checks += checkPages(pages, failures);

  if (options.live) {
    checks += await checkLive(options, navPaths, failures);
  }

  return { ok: failures.length === 0, checks, pages: pages.length, failures };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`validate-docs: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(
      "usage: validate-docs.mjs [--live] [--root <repo>] [--timeout <ms>]\n" +
        "offline by default; --live verifies $DOCS_URL/llms.txt and /llms-full.txt\n",
    );
    return;
  }
  let result;
  try {
    result = await validateRepo(options);
  } catch (error) {
    process.stderr.write(`validate-docs: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  const rootLabel = relative(process.cwd(), options.root) || ".";
  process.stdout.write(`validate-docs: root=${rootLabel} mode=${options.live ? "live" : "offline"}\n`);
  for (const failure of result.failures) process.stdout.write(`FAIL ${failure}\n`);
  process.stdout.write(
    `${result.ok ? "PASS" : "FAIL"}: ${result.checks} checks, ${result.pages} pages, ` +
      `${result.failures.length} failure(s)\n`,
  );
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
