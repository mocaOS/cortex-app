#!/usr/bin/env node
/**
 * Cortex v2 docs validator.
 *
 * Zero third-party dependencies, Node 22+, ESM. Offline by default:
 *
 *   node apps/docs/scripts/validate-docs.mjs
 *   node apps/docs/scripts/validate-docs.mjs --root /path/to/repo
 *   node apps/docs/scripts/validate-docs.mjs --test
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
 *   7. the numbered spec docs under docs/v2 open with a level-1 heading and
 *      every `](./…)` link between them resolves (doc 16 included)
 *   8. OpenAPI 3.1 schema parity, both directions: every field `/health` and
 *      `/v1/recall` actually emit or accept has a schema property, every field a
 *      schema documents is really accepted, and the recall telemetry schemas
 *      (RecallStats, RecallRouterStats, RecallTraversalStats) match
 *      packages/core/src/types.ts field for field, required for required. The
 *      Tier A–D coverage surfaces are covered the same way:
 *      `ScopeDocumentSummary`, `ScopeDocumentsCoverage` and `GraphCoreStats`
 *      against `packages/core/src/graph-queries.ts`, the `enrichmentStatus`
 *      enum against `DocumentEnrichmentStatus`, the `?enrichment=` filter enum
 *      against `enrichmentFilterSql`, and the `/v1/enrich` request/start/status
 *      shapes (`EnrichRequest`, `EnrichStarted`, `EnrichStatus.counts`) against
 *      `packages/cli/src/server.ts`
 *   9. --test runs the sibling self-test suite and reports its counts
 *  10. --live verifies the deployed llms.txt and llms-full.txt
 */

import { spawnSync } from "node:child_process";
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
  const options = { live: false, root: DEFAULT_ROOT, test: false, timeoutMs: 5000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--live") {
      options.live = true;
    } else if (arg === "--test") {
      options.test = true;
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

// ---------------------------------------------------------------------------
// OpenAPI 3.1 schema parity (derived from the daemon, never from the prose)
// ---------------------------------------------------------------------------

/** Request literal field → the property name the schema documents it under. */
const REQUEST_FIELD_ALIASES = { scopeId: "scope", asOfValid: "asOf" };

/** Recall telemetry interfaces in packages/core/src/types.ts and the OpenAPI
 * schema each one has to match field for field. */
const RECALL_TELEMETRY_SCHEMAS = [
  ["RecallStats", "RecallStats"],
  ["RecallRouterStats", "RecallRouterStats"],
  ["RecallTraversalStats", "RecallTraversalStats"],
];

/** Tier A–D document coverage interfaces in
 * packages/core/src/graph-queries.ts (`listScopeDocuments`, `graphCore`) and the
 * OpenAPI schema each one has to match field for field, required for required. */
const DOCUMENT_COVERAGE_SCHEMAS = [
  ["ScopeDocumentSummary", "ScopeDocumentSummary"],
  ["ScopeDocumentsCoverage", "ScopeDocumentsCoverage"],
  ["GraphCoreStats", "GraphCoreStats"],
];

/** Wire aliases the enrich handler accepts that are not the documented names. */
const ENRICH_FIELD_ALIASES = {
  scopeId: "scope",
  scope_id: "scope",
  chunks_per_call: "chunksPerCall",
  max_chunks: "maxChunks",
  extract_beliefs: "extractBeliefs",
  source_uri: "sourceUri",
  source_uris: "sourceUris",
};

/** `enrichment` filter spellings the daemon accepts beyond the documented set. */
const ENRICHMENT_FILTER_ALIASES = new Set(["any", "tier-d", "tierd"]);

const WAVE28_SPEC_DOC = "16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md";

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function indentOf(line) {
  return /^ */u.exec(line)[0].length;
}

/** Keys of the object literal opening at `startIndex` (`return {`), plus the
 * keys of the single nested object named `nestedKey` (`router: {`). */
function objectLiteralKeys(lines, startIndex, nestedKey) {
  const base = indentOf(lines[startIndex]);
  const keys = [];
  const nested = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*$/u.test(line)) continue;
    const indent = indentOf(line);
    if (indent <= base) break;
    if (indent !== base + 2) continue;
    const key = /^\s*([A-Za-z_$][A-Za-z0-9_$]*):/u.exec(line);
    if (!key) continue;
    keys.push(key[1]);
    if (nestedKey && key[1] === nestedKey && /\{\s*$/u.test(line.trim())) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const inner = lines[j];
        if (/^\s*$/u.test(inner)) continue;
        if (indentOf(inner) <= base + 2) break;
        const innerKey = /^\s*([A-Za-z_$][A-Za-z0-9_$]*):/u.exec(inner);
        if (innerKey) nested.push(innerKey[1]);
      }
    }
  }
  return { keys, nested };
}

/** The Wave 28 `/health` telemetry fields the daemon actually returns. */
function deriveHealthTelemetry(serverSource) {
  const lines = serverSource.split(/\r?\n/u);
  const start = lines.findIndex((line) => /export function healthBody\(/u.test(line));
  if (start < 0) return undefined;
  const returnIndex = lines.findIndex(
    (line, index) => index > start && index - start < 200 && /^\s*return \{\s*$/u.test(line),
  );
  if (returnIndex < 0) return undefined;
  const { keys, nested } = objectLiteralKeys(lines, returnIndex, "router");
  if (keys.length < 5) return undefined;
  return { fields: keys, router: nested };
}

/** Source of one top-level function, up to the next function declaration. */
function functionBody(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) return "";
  const rest = source.slice(start + marker.length);
  const end = rest.search(/\n(?:export )?(?:async )?function /u);
  return end < 0 ? rest : rest.slice(0, end);
}

/** Payload field names the recall handler accepts (canonical plus aliases). */
function deriveRecallAcceptedFields(serverSource) {
  const recallBody = functionBody(serverSource, "recallFromPayload");
  const bodies = [recallBody];
  if (recallBody.includes("resolveReadableScopesForCaller(")) {
    bodies.push(functionBody(serverSource, "resolveReadableScopesForCaller"));
  }
  const accepted = new Set();
  for (const body of bodies) {
    for (const match of body.matchAll(/(?:pick[A-Za-z]*|firstDefined)\(\s*payload\s*,\s*\[([^\]]*)\]/gu)) {
      for (const alias of match[1].matchAll(/"([^"]+)"/gu)) accepted.add(alias[1]);
    }
    for (const match of body.matchAll(/\bpayload\[\s*"([^"]+)"\s*\]/gu)) {
      accepted.add(match[1]);
    }
    for (const match of body.matchAll(/\b(?:SINGULAR_SCOPE_KEYS|PLURAL_SCOPE_KEYS)\b/gu)) {
      const constMatch = new RegExp(`const\\s+${match[0]}\\s*(?::[^=]+)?=\\s*\\[([^\\]]*)\\]`, "u").exec(serverSource);
      if (constMatch) {
        for (const alias of constMatch[1].matchAll(/"([^"]+)"/gu)) accepted.add(alias[1]);
      }
    }
  }
  return accepted;
}

/** Field names the recall handler puts on the `RecallRequest` literal. */
function deriveRecallForwardedFields(serverSource) {
  const body = functionBody(serverSource, "recallFromPayload");
  const fields = new Set();
  const head = /^[ \t]*const request: RecallRequest = \{/mu.exec(body);
  if (!head) return fields;
  const lines = body.slice(head.index).split(/\r?\n/u);
  const base = indentOf(lines[0]);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*\};?\s*$/u.test(line) && indentOf(line) <= base) break;
    const direct = /^\s*([A-Za-z_$][A-Za-z0-9_$]*):/u.exec(line);
    if (direct) {
      fields.add(direct[1]);
      continue;
    }
    // Conditional spreads: `...(x ? { routerTau } : {})`.
    for (const spread of line.matchAll(/\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*[}:]/gu)) {
      fields.add(spread[1]);
    }
  }
  return fields;
}

/** Field name → optionality for one `export interface` in types.ts. */
function deriveInterfaceFields(source, name) {
  const head = new RegExp(`export interface ${escapeRegExp(name)}\\s*\\{`, "u").exec(source);
  if (!head) return undefined;
  const fields = new Map();
  let inComment = false;
  for (const raw of source.slice(head.index + head[0].length).split(/\r?\n/u)) {
    let line = raw;
    // Strip block comments (`/** … */` and multi-line), then line comments.
    for (let guard = 0; guard < 20; guard += 1) {
      if (inComment) {
        const close = line.indexOf("*/");
        if (close < 0) {
          line = "";
          break;
        }
        line = line.slice(close + 2);
        inComment = false;
        continue;
      }
      const open = line.indexOf("/*");
      if (open < 0) break;
      const close = line.indexOf("*/", open + 2);
      if (close < 0) {
        inComment = true;
        line = line.slice(0, open);
        break;
      }
      line = line.slice(0, open) + line.slice(close + 2);
    }
    line = line.replace(/\/\/.*$/u, "");
    if (/^\}/u.test(line)) break;
    const field = /^ {2}([A-Za-z_$][A-Za-z0-9_$]*)(\?)?:/u.exec(line);
    if (field) fields.set(field[1], { optional: Boolean(field[2]) });
  }
  return fields;
}

/** Property keys (recursively) and `required` list of one component schema. */
function parseOpenApiSchema(yamlSource, schemaName) {
  const lines = yamlSource.split(/\r?\n/u);
  const start = lines.findIndex((line) => new RegExp(`^ {4}${escapeRegExp(schemaName)}:\\s*$`, "u").test(line));
  if (start < 0) return undefined;
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*$/u.test(lines[i])) continue;
    if (indentOf(lines[i]) <= 4) break;
    block.push(lines[i]);
  }
  return { required: schemaRequired(block, 4), properties: schemaProperties(block, 4) };
}

/**
 * One property inside a component schema: its nested properties, `required`
 * list and `enum` values, parsed at the same indent rules as the schema itself.
 */
function parseOpenApiProperty(yamlSource, schemaName, propertyName) {
  const lines = yamlSource.split(/\r?\n/u);
  const start = lines.findIndex((line) => new RegExp(`^ {4}${escapeRegExp(schemaName)}:\\s*$`, "u").test(line));
  if (start < 0) return undefined;
  const schemaBlock = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*$/u.test(lines[i])) continue;
    if (indentOf(lines[i]) <= 4) break;
    schemaBlock.push(lines[i]);
  }
  const propsAt = schemaBlock.findIndex((line) => /^ {6}properties:\s*$/u.test(line));
  if (propsAt < 0) return undefined;
  const propPattern = new RegExp(`^ {8}${escapeRegExp(propertyName)}:\\s*(.*)$`, "u");
  let propIndex = -1;
  for (let i = propsAt + 1; i < schemaBlock.length; i += 1) {
    const indent = indentOf(schemaBlock[i]);
    if (indent <= 6) break;
    if (indent === 8 && propPattern.test(schemaBlock[i])) {
      propIndex = i;
      break;
    }
  }
  if (propIndex < 0) return undefined;
  const block = [];
  for (let i = propIndex + 1; i < schemaBlock.length; i += 1) {
    if (indentOf(schemaBlock[i]) <= 8) break;
    block.push(schemaBlock[i]);
  }
  const enumMatch = /\benum:\s*\[([^\]]*)\]/u.exec(block.join("\n"));
  const values = enumMatch
    ? enumMatch[1]
        .split(",")
        .map((value) => value.trim().replace(/^["']|["']$/gu, ""))
        .filter(Boolean)
    : undefined;
  return {
    block,
    properties: schemaProperties(block, 8),
    required: schemaRequired(block, 8),
    values,
  };
}

/** Enum values of one query parameter of one documented operation. */
function parseOpenApiQueryParamEnum(yamlSource, path, method, paramName) {
  const lines = yamlSource.split(/\r?\n/u);
  const pathPattern = new RegExp(`^ {2}${escapeRegExp(path)}:\\s*$`, "u");
  const pathIndex = lines.findIndex((line) => pathPattern.test(line));
  if (pathIndex < 0) return undefined;
  const methodPattern = new RegExp(`^ {4}${method}:\\s*$`, "u");
  let methodIndex = -1;
  for (let i = pathIndex + 1; i < lines.length; i += 1) {
    if (/^\s*$/u.test(lines[i])) continue;
    if (indentOf(lines[i]) <= 2) break;
    if (methodPattern.test(lines[i])) {
      methodIndex = i;
      break;
    }
  }
  if (methodIndex < 0) return undefined;
  const namePattern = new RegExp(`^ {8}- name:\\s*${escapeRegExp(paramName)}\\s*$`, "u");
  let paramIndex = -1;
  for (let i = methodIndex + 1; i < lines.length; i += 1) {
    if (/^\s*$/u.test(lines[i])) continue;
    const indent = indentOf(lines[i]);
    if (indent < 4) break;
    if (indent === 8 && /^- name:/u.test(lines[i].trim()) && !namePattern.test(lines[i])) {
      if (paramIndex >= 0) break;
      continue;
    }
    if (namePattern.test(lines[i])) {
      paramIndex = i;
      break;
    }
  }
  if (paramIndex < 0) return undefined;
  const block = [];
  for (let i = paramIndex + 1; i < lines.length; i += 1) {
    if (/^\s*$/u.test(lines[i])) continue;
    if (indentOf(lines[i]) <= 8) break;
    block.push(lines[i]);
  }
  const enumMatch = /\benum:\s*\[([^\]]*)\]/u.exec(block.join("\n"));
  if (!enumMatch) return undefined;
  return enumMatch[1]
    .split(",")
    .map((value) => value.trim().replace(/^["']|["']$/gu, ""))
    .filter(Boolean);
}

/** Key of an object-literal line, including ES shorthand (`scopeId,`). */
function objectKeyOf(line) {
  const withColon = /^\s*([A-Za-z_$][A-Za-z0-9_$]*):/u.exec(line);
  if (withColon) return withColon[1];
  const shorthand = /^\s*([A-Za-z_$][A-Za-z0-9_$]*),\s*$/u.exec(line);
  return shorthand ? shorthand[1] : undefined;
}

/** Payload field names a handler accepts — canonical names plus wire aliases. */function derivePayloadFields(source, functionNames) {
  const accepted = new Set();
  for (const name of functionNames) {
    const body = functionBody(source, name);
    for (const match of body.matchAll(/(?:pick[A-Za-z]*|firstDefined)\(\s*payload\s*,\s*\[([^\]]*)\]/gu)) {
      for (const alias of match[1].matchAll(/"([^"]+)"/gu)) accepted.add(alias[1]);
    }
  }
  return accepted;
}

/** Keys of the success bodies `startEnrichment` builds (`status: 202` → `body`). */
function deriveEnrichStartBodyKeys(serverSource) {
  const body = functionBody(serverSource, "startEnrichment");
  const keys = new Set();
  if (!body) return keys;
  const lines = body.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*status:\s*202,\s*$/u.test(lines[i])) continue;
    const statusIndent = indentOf(lines[i]);
    let bodyIndex = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (/^\s*$/u.test(lines[j])) continue;
      if (indentOf(lines[j]) < statusIndent) break;
      if (indentOf(lines[j]) === statusIndent && /^\s*body:\s*\{\s*$/u.test(lines[j])) {
        bodyIndex = j;
        break;
      }
      if (indentOf(lines[j]) === statusIndent && !/^[},\s]*$/u.test(lines[j])) break;
    }
    if (bodyIndex < 0) continue;
    const bodyIndent = indentOf(lines[bodyIndex]);
    for (let j = bodyIndex + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (/^\s*$/u.test(line)) continue;
      if (indentOf(line) <= bodyIndent) break;
      if (indentOf(line) !== bodyIndent + 2) continue;
      const key = objectKeyOf(line);
      if (key) {
        keys.add(key);
        continue;
      }
      for (const spread of line.matchAll(/\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*[}:]/gu)) keys.add(spread[1]);
    }
  }
  return keys;
}

/** Keys of the object literal `enrichmentCounts` returns. */
function deriveEnrichmentCountKeys(serverSource) {
  const body = functionBody(serverSource, "enrichmentCounts");
  const keys = new Set();
  if (!body) return keys;
  const lines = body.split(/\r?\n/u);
  const returnIndex = lines.findIndex((line) => /^ {2}return \{\s*$/u.test(line));
  if (returnIndex < 0) return keys;
  const base = indentOf(lines[returnIndex]);
  for (let i = returnIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*$/u.test(line)) continue;
    if (indentOf(line) <= base) break;
    if (indentOf(line) !== base + 2) continue;
    const key = objectKeyOf(line);
    if (key) keys.add(key);
  }
  return keys;
}

/** String-literal union of one exported type alias (`"a" | "b"`). */
function deriveStringUnion(source, typeName) {
  const match = new RegExp(`export type ${escapeRegExp(typeName)}\\s*=\\s*([^;]+);`, "u").exec(source);
  if (!match) return undefined;
  const values = new Set();
  for (const literal of match[1].matchAll(/"([^"]+)"/gu)) values.add(literal[1]);
  return values.size > 0 ? values : undefined;
}

/** `case` labels of the enrichment filter switch, so docs and SQL cannot drift. */
function deriveEnrichmentFilterValues(graphQueriesSource) {
  const body = functionBody(graphQueriesSource, "enrichmentFilterSql");
  const values = new Set();
  for (const match of body.matchAll(/case\s+"([^"]*)":/gu)) values.add(match[1]);
  return values;
}

function schemaProperties(block, baseIndent) {
  const propsIndent = baseIndent + 2;
  const keyIndent = baseIndent + 4;
  const properties = new Map();
  const propsHeader = new RegExp(`^ {${propsIndent}}properties:\\s*$`, "u");
  const keyPattern = new RegExp(`^ {${keyIndent}}([A-Za-z0-9_$.-]+):\\s*(.*)$`, "u");
  let inProperties = false;
  for (let i = 0; i < block.length; i += 1) {
    const indent = indentOf(block[i]);
    if (indent === propsIndent && propsHeader.test(block[i])) {
      inProperties = true;
      continue;
    }
    if (!inProperties) continue;
    if (indent <= propsIndent) {
      inProperties = false;
      continue;
    }
    if (indent !== keyIndent) continue;
    const key = keyPattern.exec(block[i]);
    if (!key) continue;
    const subBlock = [];
    for (let j = i + 1; j < block.length; j += 1) {
      if (indentOf(block[j]) <= keyIndent) break;
      subBlock.push(block[j]);
    }
    properties.set(key[1], {
      properties: schemaProperties(subBlock, keyIndent),
      value: key[2].trim(),
    });
  }
  return properties;
}

function schemaRequired(block, baseIndent) {
  const requiredIndent = baseIndent + 2;
  const pattern = new RegExp(`^ {${requiredIndent}}required:\\s*\\[(.*)\\]\\s*$`, "u");
  for (const line of block) {
    const match = pattern.exec(line);
    if (!match) continue;
    return new Set(
      match[1]
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean),
    );
  }
  return undefined;
}

/** `/health` and `/v1/recall` schema parity, in both directions. */
function checkOpenApiSchemaParity(root, openapiSource, serverSource, failures) {
  let checks = 0;

  const health = deriveHealthTelemetry(serverSource);
  const healthSchema = health ? parseOpenApiSchema(openapiSource, "Health") : undefined;
  if (health && healthSchema) {
    for (const field of health.fields) {
      checks += 1;
      if (!healthSchema.properties.has(field)) {
        failures.push(`openapi: /health returns "${field}" but components.schemas.Health does not document it`);
      }
    }
    for (const field of health.router) {
      checks += 1;
      const router = healthSchema.properties.get("router");
      if (!router || !router.properties.has(field)) {
        failures.push(`openapi: /health returns router.${field} but components.schemas.Health.router does not document it`);
      }
    }
  }

  const recallRequest = parseOpenApiSchema(openapiSource, "RecallRequest");
  const accepted = deriveRecallAcceptedFields(serverSource);
  if (recallRequest && accepted.size > 0) {
    for (const field of recallRequest.properties.keys()) {
      checks += 1;
      if (!accepted.has(field)) {
        failures.push(`openapi: RecallRequest documents "${field}" but POST /v1/recall does not accept it`);
      }
    }
  }
  const forwarded = deriveRecallForwardedFields(serverSource);
  if (recallRequest && forwarded.size > 0) {
    const documented = new Set(recallRequest.properties.keys());
    const runtimeOnlyForwarded = new Set(["signal"]);
    for (const field of forwarded) {
      if (runtimeOnlyForwarded.has(field)) continue;
      checks += 1;
      const name = REQUEST_FIELD_ALIASES[field] ?? field;
      if (!documented.has(name)) {
        failures.push(`openapi: POST /v1/recall forwards "${field}" but RecallRequest does not document "${name}"`);
      }
    }
  }

  const typesPath = join(root, "packages/core/src/types.ts");
  const typesSource = existsSync(typesPath) ? readText(typesPath) : "";
  if (typesSource) {
    for (const [schemaName, interfaceName] of RECALL_TELEMETRY_SCHEMAS) {
      const iface = deriveInterfaceFields(typesSource, interfaceName);
      const schema = parseOpenApiSchema(openapiSource, schemaName);
      if (!iface || !schema) continue;
      for (const [field, meta] of iface) {
        checks += 1;
        if (!schema.properties.has(field)) {
          failures.push(`openapi: ${interfaceName}.${field} is emitted but components.schemas.${schemaName} does not document it`);
          continue;
        }
        if (!schema.required) continue;
        checks += 1;
        if (schema.required.has(field) === meta.optional) {
          failures.push(
            `openapi: components.schemas.${schemaName}.${field} must be ${
              meta.optional ? "optional" : "required"
            } to match ${interfaceName}`,
          );
        }
      }
    }
  }

  // Tier A–D document coverage: graph-queries.ts ⇄ the documents/graph schemas.
  const graphQueriesPath = join(root, "packages/core/src/graph-queries.ts");
  const graphQueriesSource = existsSync(graphQueriesPath) ? readText(graphQueriesPath) : "";
  if (graphQueriesSource) {
    for (const [schemaName, interfaceName] of DOCUMENT_COVERAGE_SCHEMAS) {
      const iface = deriveInterfaceFields(graphQueriesSource, interfaceName);
      const schema = parseOpenApiSchema(openapiSource, schemaName);
      if (!iface || !schema) continue;
      for (const [field, meta] of iface) {
        checks += 1;
        if (!schema.properties.has(field)) {
          failures.push(
            `openapi: ${interfaceName}.${field} is emitted by graph-queries.ts but components.schemas.${schemaName} does not document it`,
          );
          continue;
        }
        if (!schema.required) continue;
        checks += 1;
        if (schema.required.has(field) === meta.optional) {
          failures.push(
            `openapi: components.schemas.${schemaName}.${field} must be ${
              meta.optional ? "optional" : "required"
            } to match ${interfaceName}`,
          );
        }
      }
    }

    // The enrichmentStatus enum is `DocumentEnrichmentStatus`, not a free string.
    const statusUnion = deriveStringUnion(graphQueriesSource, "DocumentEnrichmentStatus");
    const statusProperty = parseOpenApiProperty(openapiSource, "ScopeDocumentSummary", "enrichmentStatus");
    if (statusUnion && statusProperty) {
      const documented = new Set(statusProperty.values ?? []);
      for (const value of statusUnion) {
        checks += 1;
        if (!documented.has(value)) {
          failures.push(
            `openapi: ScopeDocumentSummary.enrichmentStatus does not list "${value}" from DocumentEnrichmentStatus`,
          );
        }
      }
      for (const value of documented) {
        checks += 1;
        if (!statusUnion.has(value)) {
          failures.push(
            `openapi: ScopeDocumentSummary.enrichmentStatus documents "${value}" but DocumentEnrichmentStatus never returns it`,
          );
        }
      }
    }

    // `GET /v1/documents?enrichment=` must document every filter the SQL accepts.
    const filterValues = deriveEnrichmentFilterValues(graphQueriesSource);
    const documentedFilters = parseOpenApiQueryParamEnum(openapiSource, "/v1/documents", "get", "enrichment");
    if (filterValues.size > 0) {
      checks += 1;
      if (!documentedFilters) {
        failures.push("openapi: GET /v1/documents does not document an `enrichment` parameter enum");
      } else {
        const documented = new Set(documentedFilters);
        for (const value of filterValues) {
          if (value === "" || ENRICHMENT_FILTER_ALIASES.has(value)) continue;
          checks += 1;
          if (!documented.has(value)) {
            failures.push(
              `openapi: GET /v1/documents?enrichment does not document "${value}" that enrichmentFilterSql accepts`,
            );
          }
        }
        for (const value of documented) {
          checks += 1;
          if (!filterValues.has(value)) {
            failures.push(
              `openapi: GET /v1/documents?enrichment documents "${value}" but enrichmentFilterSql does not accept it`,
            );
          }
        }
      }
    }
  }

  // `POST /v1/enrich`: request fields, start body and status counters.
  const enrichRequest = parseOpenApiSchema(openapiSource, "EnrichRequest");
  const acceptedEnrichFields = derivePayloadFields(serverSource, ["startEnrichment", "normalizeTargetSourceUris"]);
  if (enrichRequest && acceptedEnrichFields.size > 0) {
    const canonical = new Set([...acceptedEnrichFields].map((field) => ENRICH_FIELD_ALIASES[field] ?? field));
    const documented = new Set(enrichRequest.properties.keys());
    for (const field of documented) {
      checks += 1;
      if (!canonical.has(field)) {
        failures.push(`openapi: EnrichRequest documents "${field}" but POST /v1/enrich does not accept it`);
      }
    }
    for (const field of canonical) {
      checks += 1;
      if (!documented.has(field)) {
        failures.push(`openapi: POST /v1/enrich accepts "${field}" but EnrichRequest does not document it`);
      }
    }
  }

  const enrichStarted = parseOpenApiSchema(openapiSource, "EnrichStarted");
  const startBodyKeys = deriveEnrichStartBodyKeys(serverSource);
  if (enrichStarted && startBodyKeys.size > 0) {
    const documented = new Set(enrichStarted.properties.keys());
    for (const key of startBodyKeys) {
      checks += 1;
      if (!documented.has(key)) {
        failures.push(`openapi: POST /v1/enrich returns "${key}" but components.schemas.EnrichStarted does not document it`);
      }
    }
    for (const key of documented) {
      checks += 1;
      if (!startBodyKeys.has(key)) {
        failures.push(`openapi: EnrichStarted documents "${key}" but POST /v1/enrich never returns it`);
      }
    }
  }

  const enrichStatus = parseOpenApiSchema(openapiSource, "EnrichStatus");
  const countKeys = deriveEnrichmentCountKeys(serverSource);
  const countsProperty =
    enrichStatus && enrichStatus.properties.has("counts")
      ? parseOpenApiProperty(openapiSource, "EnrichStatus", "counts")
      : undefined;
  if (countsProperty && countKeys.size > 0) {
    const documented = new Set(countsProperty.properties.keys());
    for (const key of countKeys) {
      checks += 1;
      if (!documented.has(key)) {
        failures.push(
          `openapi: GET /v1/enrich/status counts.${key} is emitted by server.ts but EnrichStatus.counts does not document it`,
        );
        continue;
      }
      if (!countsProperty.required) continue;
      checks += 1;
      if (!countsProperty.required.has(key)) {
        failures.push(`openapi: EnrichStatus.counts.${key} is always emitted but not listed as required`);
      }
    }
    for (const key of documented) {
      checks += 1;
      if (!countKeys.has(key)) {
        failures.push(
          `openapi: EnrichStatus.counts documents "${key}" but GET /v1/enrich/status never emits it`,
        );
      }
    }
  }

  return checks;
}

/** The numbered spec docs: H1 on line 1 and every `](./…)` link resolves. */
function checkSpecDocs(root, failures) {
  let checks = 0;
  const dir = join(root, "docs/v2");
  if (!existsSync(dir)) return checks;
  const docs = readdirSync(dir)
    .filter((name) => /^\d{2}-[A-Za-z0-9-]+\.md$/u.test(name))
    .sort();
  checks += 1;
  if (docs.length === 0) {
    failures.push("spec: no numbered spec docs found in docs/v2");
    return checks;
  }
  checks += 1;
  // The Wave 28 spec doc is required once the suite actually enumerates its
  // normative documents; a fixture repository may carry only the index.
  const normative = docs.filter((name) => name !== "00-INDEX.md");
  if (normative.length > 0 && !docs.includes(WAVE28_SPEC_DOC)) {
    failures.push(`spec: docs/v2/${WAVE28_SPEC_DOC} is missing`);
  }
  for (const name of docs) {
    const source = readText(join(dir, name));
    checks += 1;
    if (!/^#\s+\S/u.test(source.split(/\r?\n/u)[0] ?? "")) {
      failures.push(`spec: docs/v2/${name} does not open with a level-1 heading`);
    }
    const targets = new Set([...source.matchAll(/\]\(\.\/([^)#?\s]+)\)/gu)].map((match) => match[1]));
    for (const target of targets) {
      checks += 1;
      if (!existsSync(join(dir, target))) {
        failures.push(`spec: docs/v2/${name} links to missing docs/v2/${target}`);
      }
    }
  }
  return checks;
}

/** Internal campaign/wave/probe markers that must not leak into public changelog entries. */
const INTERNAL_CHANGELOG_MARKER_RE = /\bWaves?\s+\d+\b|\bW\d{2,}[A-Za-z]?\b|\b[pq]\d{2}-[a-z]/u;

function checkChangelogStructure(pages, failures) {
  let checks = 0;
  const changelog = pages.find((page) => page.path === "/changelog");
  if (!changelog) return checks;
  let inFence = false;
  let heading = null;
  let subheadings = 0;
  const finish = () => {
    if (heading === null) return;
    checks += 1;
    if (subheadings === 0) {
      failures.push(`changelog: "${heading}" has no ### subheadlines`);
    }
  };
  const lines = changelog.source.split(/\r?\n/u);
  checks += 1;
  lines.forEach((line, index) => {
    if (/^```/u.test(line.trim())) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    if (/^##\s+/u.test(line)) {
      finish();
      heading = line.trim();
      subheadings = 0;
    } else if (/^###\s+/u.test(line) && heading !== null) {
      subheadings += 1;
    }
    const marker = INTERNAL_CHANGELOG_MARKER_RE.exec(line);
    if (marker) {
      failures.push(
        `changelog:${index + 1}: internal marker "${marker[0]}" must not appear in public changelog prose`,
      );
    }
  });
  finish();
  return checks;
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
  const openapiSource = existsSync(openapiPath) ? readText(openapiPath) : "";
  const openapi = openapiSource ? deriveOpenApiOperations(openapiSource) : new Set();
  checks += 1;
  if (openapi.size === 0) failures.push("openapi: no operations derived from apis/openapi.yaml");

  checks += checkOpenApiSchemaParity(root, openapiSource, serverSource, failures);
  checks += checkSpecDocs(root, failures);
  checks += checkChangelogStructure(pages, failures);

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
      "usage: validate-docs.mjs [--live] [--root <repo>] [--test] [--timeout <ms>]\n" +
        "offline by default; --test runs the bundled self-tests;\n" +
        "--live verifies $DOCS_URL/llms.txt and /llms-full.txt\n",
    );
    return;
  }
  if (options.test) {
    const result = spawnSync(process.execPath, ["--test", join(SCRIPT_DIR, "validate-docs.test.mjs")], {
      encoding: "utf8",
      env: { ...process.env, VALIDATE_DOCS_SELF_TEST: "1" },
      timeout: 600_000,
    });
    process.stdout.write(result.stdout ?? "");
    if (result.stderr) process.stderr.write(result.stderr);
    const passed = Number(/# pass (\d+)/u.exec(result.stdout ?? "")?.[1] ?? 0);
    const skipped = Number(/# skipped (\d+)/u.exec(result.stdout ?? "")?.[1] ?? 0);
    const failed = Number(/# fail (\d+)/u.exec(result.stdout ?? "")?.[1] ?? 0);
    process.stdout.write(`self-test: ${passed} passed, ${skipped} skipped, ${failed} failed\n`);
    process.exitCode = result.status === 0 ? 0 : 1;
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
