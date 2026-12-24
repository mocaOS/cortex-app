/**
 * Self-tests for validate-docs.mjs.
 *
 *   node --test apps/docs/scripts/validate-docs.test.mjs
 *
 * Every case builds a throwaway repo under the OS temp directory. No network,
 * no writes to the real repository.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const VALIDATOR = join(HERE, "validate-docs.mjs");
const TEMP_DIRS = [];

after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

function healthyFixture() {
  return {
    "apps/docs/zudoku.config.tsx": `export default {
  site: { logo: { src: { light: "/favicon.svg" } } },
  navigation: [
    { label: "Introduction", path: "/introduction" },
    { label: "CLI", path: "/guides/cli" },
    { label: "MCP", path: "/guides/mcp-server" },
    { label: "Configuration", path: "/reference/configuration" },
    { label: "API", path: "/api" },
  ],
};
`,
    "apps/docs/apis/openapi.yaml": `openapi: 3.1.0
info:
  title: Fixture
  version: 1.0.0
paths:
  /health:
    get:
      operationId: health
      responses:
        "200":
          description: ok
  /v1/record:
    post:
      operationId: record
      responses:
        "200":
          description: ok
components:
  schemas: {}
`,
    "apps/docs/pages/introduction.mdx": `---
title: Introduction
description: Fixture introduction page.
---

Start with the [CLI](/guides/cli) or the [MCP server](/guides/mcp-server).
`,
    "apps/docs/pages/guides/cli.mdx": `---
title: CLI
description: Fixture CLI page.
---

| Method | Path | Purpose |
| --- | --- | --- |
| \`GET\` | \`/health\` | health |
| \`POST\` | \`/v1/record\` | record |
`,
    "apps/docs/pages/guides/mcp-server.mdx": `---
title: MCP
description: Fixture MCP page.
---

The \`cortex_record\` tool writes evidence; \`cortex_recall\` reads it.
`,
    "apps/docs/pages/reference/configuration.mdx": `---
title: Configuration
description: Fixture configuration page.
---

| Variable | Meaning |
| --- | --- |
| \`CORTEX_API_KEY\` | agent credential |
`,
    "packages/cli/src/server.ts": `function dispatch(path: string, method: string) {
  if (path === "/health") {
    if (method !== "GET") return methodNotAllowed(path, method);
    return jsonResponse({ status: "ok" });
  }
  if (path === "/v1/record") {
    if (method !== "POST") return methodNotAllowed(path, method);
    return jsonResponse({ success: true });
  }
  return jsonResponse({ success: false }, 404);
}
`,
    "packages/cli/src/model-config.ts": `export function load(env: Record<string, string | undefined>) {
  return { apiKey: env.CORTEX_API_KEY };
}
`,
    "packages/mcp/TOOLS.md": `# Cortex MCP tools

## Tool index

| Tool | Description | Contract |
| --- | --- | --- |
| \`cortex_record\` | Record immutable evidence | mutating |
| \`cortex_recall\` | Recall evidence and beliefs | read-only |

## \`cortex_record\`

Body.

## \`cortex_recall\`

Body.
`,
    "docs/v2/00-INDEX.md": "# Index\n",
  };
}

function buildFixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "cortex-docs-fixture-"));
  TEMP_DIRS.push(root);
  const files = { ...healthyFixture(), ...overrides };
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue;
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function runValidator(args, env = {}) {
  const result = spawnSync(process.execPath, [VALIDATOR, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Async spawn so an in-process fixture server can answer the child. */
function runValidatorAsync(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [VALIDATOR, ...args], {
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function assertPass(result) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /PASS:/u);
}

function assertFail(result, pattern) {
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, pattern);
  assert.match(result.stdout, /FAIL:/u);
}

test("healthy fixture passes offline", () => {
  const root = buildFixture();
  assertPass(runValidator(["--root", root]));
});

test("wrong HTTP method is rejected", () => {
  const root = buildFixture({
    "apps/docs/pages/guides/cli.mdx": `---
title: CLI
description: Fixture CLI page.
---

| Method | Path | Purpose |
| --- | --- | --- |
| \`POST\` | \`/health\` | wrong method |
`,
  });
  assertFail(runValidator(["--root", root]), /POST \/health is not in server\.ts/u);
});

test("endpoint missing from openapi is rejected", () => {
  const root = buildFixture({
    "apps/docs/apis/openapi.yaml": `openapi: 3.1.0
info:
  title: Fixture
  version: 1.0.0
paths:
  /health:
    get:
      operationId: health
components: {}
`,
  });
  assertFail(runValidator(["--root", root]), /POST \/v1\/record is not in openapi\.yaml/u);
});

test("undocumented CORTEX_* env var is rejected", () => {
  const root = buildFixture({
    "packages/cli/src/model-config.ts": `export function load(env: Record<string, string | undefined>) {
  return { apiKey: env.CORTEX_API_KEY, secret: env.CORTEX_UNDOCUMENTED_SECRET };
}
`,
  });
  assertFail(runValidator(["--root", root]), /CORTEX_UNDOCUMENTED_SECRET is read in source/u);
});

test("dated changelog entries must include ### subheadlines", () => {
  const root = buildFixture({
    "apps/docs/pages/changelog.mdx": `---
title: Changelog
description: Fixture changelog page.
---

## December 18, 2026

- Flat bullet without subsections.
`,
  });
  assertFail(runValidator(["--root", root]), /"## December 18, 2026" has no ### subheadlines/u);
});

test("dated changelog entries with ### subheadlines pass", () => {
  const root = buildFixture({
    "apps/docs/pages/changelog.mdx": `---
title: Changelog
description: Fixture changelog page.
---

## December 18, 2026

### Feature group

- A bulleted change.
`,
  });
  assertPass(runValidator(["--root", root]));
});

test("changelog rejects internal wave and probe markers", () => {
  for (const snippet of [
    "### Wave 51 — Honest recall",
    "- Packaging the complete Waves 45–49 campaign.",
    "- Added W51 tokenization caching.",
    "- Shared `q54-warnings` emit warnings.",
  ]) {
    const root = buildFixture({
      "apps/docs/pages/changelog.mdx": `---
title: Changelog
description: Fixture changelog page.
---

## December 24, 2026 (v2.2.0)

### Feature group

${snippet}
`,
    });
    assertFail(runValidator(["--root", root]), /internal marker .* must not appear in public changelog prose/u);
  }
});

test("changelog allows plain-English wave and retrieval terminology", () => {
  const root = buildFixture({
    "apps/docs/pages/changelog.mdx": `---
title: Changelog
description: Fixture changelog page.
---

## December 17, 2026 (v2.0.1)

### Multi-scope retrieval

- Confidence-triggered wave-2 widening skips crisp wave-1 winners, and the first wave of sync apps ships.
`,
  });
  assertPass(runValidator(["--root", root]));
});

test("nav path without a page is rejected", () => {
  const root = buildFixture({
    "apps/docs/pages/guides/cli.mdx": null,
  });
  assertFail(runValidator(["--root", root]), /\/guides\/cli has no pages/u);
});

test("missing description is rejected", () => {
  const root = buildFixture({
    "apps/docs/pages/introduction.mdx": `---
title: Introduction
---

No description here.
`,
  });
  assertFail(runValidator(["--root", root]), /missing "description"/u);
});

test("extra MCP tool is rejected", () => {
  const root = buildFixture({
    "apps/docs/pages/guides/mcp-server.mdx": `---
title: MCP
description: Fixture MCP page.
---

The \`cortex_record\` tool writes evidence; \`cortex_recall\` reads it;
\`cortex_extra\` does not exist.
`,
  });
  assertFail(runValidator(["--root", root]), /cortex_extra .* is not in TOOLS\.md/u);
});

test("missing MCP tool is rejected", () => {
  const root = buildFixture({
    "apps/docs/pages/guides/mcp-server.mdx": `---
title: MCP
description: Fixture MCP page.
---

Only \`cortex_record\` is documented.
`,
  });
  assertFail(runValidator(["--root", root]), /cortex_recall is not documented/u);
});

test("dead internal link is rejected", () => {
  const root = buildFixture({
    "apps/docs/pages/introduction.mdx": `---
title: Introduction
description: Fixture introduction page.
---

A dead [link](/guides/missing).
`,
  });
  assertFail(runValidator(["--root", root]), /dead internal link \/guides\/missing/u);
});

test("unescaped JSX tag in prose is rejected", () => {
  const root = buildFixture({
    "apps/docs/pages/introduction.mdx": `---
title: Introduction
description: Fixture introduction page.
---

An unimported <UnknownWidget> breaks the build.
`,
  });
  assertFail(runValidator(["--root", root]), /unescaped JSX tag <UnknownWidget/u);
});

test("a plain comparison in prose is not a JSX break", () => {
  const root = buildFixture({
    "apps/docs/pages/introduction.mdx": `---
title: Introduction
description: Fixture introduction page.
---

A gain of < 0.3 percentage points stops the wave.
`,
  });
  assertPass(runValidator(["--root", root]));
});

// ---------------------------------------------------------------------------
// OpenAPI 3.1 schema parity and the spec-doc set
// ---------------------------------------------------------------------------

const FIXTURE_HEALTH_SERVER = `export function healthBody(ctx: unknown) {
  return {
    status: "ok",
    version: "2.2.0",
    evidenceCount: 3,
    gainEdges: 3,
    router: {
      enabled: false,
      defaultTau: 0.55,
    },
  };
}

function dispatch(path: string, method: string) {
  if (path === "/health") {
    if (method !== "GET") return methodNotAllowed(path, method);
    return jsonResponse({ status: "ok" });
  }
  if (path === "/v1/record") {
    if (method !== "POST") return methodNotAllowed(path, method);
    return jsonResponse({ success: true });
  }
  return jsonResponse({ success: false }, 404);
}
`;

const FIXTURE_OPENAPI_PATHS = `openapi: 3.1.0
info:
  title: Fixture
  version: 1.0.0
paths:
  /health:
    get:
      operationId: health
      responses:
        "200":
          description: ok
  /v1/record:
    post:
      operationId: record
      responses:
        "200":
          description: ok
`;

test("Wave 28 health telemetry the daemon returns must be in the Health schema", () => {
  const root = buildFixture({
    "packages/cli/src/server.ts": FIXTURE_HEALTH_SERVER,
    "apps/docs/apis/openapi.yaml": `${FIXTURE_OPENAPI_PATHS}components:
  schemas:
    Health:
      type: object
      required: [status]
      properties:
        status:
          type: string
        version:
          type: string
        evidenceCount:
          type: integer
        router:
          type: object
          properties:
            enabled:
              type: boolean
`,
  });
  const result = runValidator(["--root", root]);
  assertFail(result, /\/health returns "gainEdges" but components\.schemas\.Health does not document it/u);
  assertFail(result, /\/health returns router\.defaultTau/u);
});

test("a recall body field the daemon does not accept is rejected", () => {
  const root = buildFixture({
    "packages/cli/src/server.ts": `export async function recallFromPayload(payload: Record<string, unknown>) {
  const query = pickString(payload, ["query", "q"]) ?? "";
  const request: RecallRequest = {
    query,
  };
  return { success: true, ...(await engineRecall(request)) };
}

function dispatch(path: string, method: string) {
  if (path === "/health") {
    if (method !== "GET") return methodNotAllowed(path, method);
    return jsonResponse({ status: "ok" });
  }
  if (path === "/v1/record") {
    if (method !== "POST") return methodNotAllowed(path, method);
    return jsonResponse({ success: true });
  }
  return jsonResponse({ success: false }, 404);
}
`,
    "apps/docs/apis/openapi.yaml": `${FIXTURE_OPENAPI_PATHS}components:
  schemas:
    RecallRequest:
      type: object
      required: [query]
      properties:
        query:
          type: string
        recordTrace:
          type: boolean
`,
  });
  assertFail(
    runValidator(["--root", root]),
    /RecallRequest documents "recordTrace" but POST \/v1\/recall does not accept it/u,
  );
});

test("recall telemetry in types.ts must appear in the stats schema", () => {
  const root = buildFixture({
    "packages/core/src/types.ts": `export interface RecallTraversalStats {
  maxDepth: number;
  /** Facets the evidence set covered, when conformal sizing ran. */
  facetsCovered?: number;
}
`,
    "apps/docs/apis/openapi.yaml": `${FIXTURE_OPENAPI_PATHS}components:
  schemas:
    RecallTraversalStats:
      type: object
      required: [maxDepth]
      properties:
        maxDepth:
          type: integer
`,
  });
  assertFail(
    runValidator(["--root", root]),
    /RecallTraversalStats\.facetsCovered is emitted but components\.schemas\.RecallTraversalStats does not document it/u,
  );
});

test("an optional telemetry field marked required is rejected", () => {
  const root = buildFixture({
    "packages/core/src/types.ts": `export interface RecallTraversalStats {
  maxDepth: number;
  facetsCovered?: number;
}
`,
    "apps/docs/apis/openapi.yaml": `${FIXTURE_OPENAPI_PATHS}components:
  schemas:
    RecallTraversalStats:
      type: object
      required: [maxDepth, facetsCovered]
      properties:
        maxDepth:
          type: integer
        facetsCovered:
          type: integer
`,
  });
  assertFail(
    runValidator(["--root", root]),
    /components\.schemas\.RecallTraversalStats\.facetsCovered must be optional to match RecallTraversalStats/u,
  );
});

test("a coverage field graph-queries.ts emits must be in the documents schema", () => {
  const root = buildFixture({
    "packages/core/src/graph-queries.ts": `export interface ScopeDocumentSummary {
  sourceUri: string;
  coveragePercent: number;
}

function enrichmentFilterSql(filter: string | undefined): string | undefined {
  switch (filter) {
    case "all":
      return undefined;
    default:
      return undefined;
  }
}
`,
    "apps/docs/apis/openapi.yaml": `${FIXTURE_OPENAPI_PATHS}components:
  schemas:
    ScopeDocumentSummary:
      type: object
      required: [sourceUri]
      properties:
        sourceUri:
          type: string
`,
  });
  assertFail(
    runValidator(["--root", root]),
    /ScopeDocumentSummary\.coveragePercent is emitted by graph-queries\.ts but components\.schemas\.ScopeDocumentSummary does not document it/u,
  );
});

test("a new enrichment filter value the SQL accepts must be documented", () => {
  const root = buildFixture({
    "packages/core/src/graph-queries.ts": `function enrichmentFilterSql(filter: string | undefined): string | undefined {
  switch (filter) {
    case "all":
      return undefined;
    case "backfilled":
      return "(1)";
    default:
      return undefined;
  }
}
`,
    "apps/docs/apis/openapi.yaml": `openapi: 3.1.0
info:
  title: Fixture
  version: 1.0.0
paths:
  /health:
    get:
      operationId: health
  /v1/record:
    post:
      operationId: record
  /v1/documents:
    get:
      operationId: listDocuments
      parameters:
        - name: enrichment
          in: query
          schema:
            type: string
            enum: [all]
      responses:
        "200":
          description: ok
`,
  });
  assertFail(
    runValidator(["--root", root]),
    /GET \/v1\/documents\?enrichment does not document "backfilled"/u,
  );
});

test("an enrich request field the daemon accepts must be documented", () => {
  const root = buildFixture({
    "packages/cli/src/server.ts": `export function startEnrichment(payload: JsonObject) {
  const scopeId = firstDefined(payload, ["scope", "scopeId"]);
  const dryRun = pickBoolean(payload, ["dryRun"]);
  return { status: 202, body: { success: true, jobId: "enrich_1", scopeId } };
}

function dispatch(path: string, method: string) {
  if (path === "/health") {
    if (method !== "GET") return methodNotAllowed(path, method);
    return jsonResponse({ status: "ok" });
  }
  if (path === "/v1/record") {
    if (method !== "POST") return methodNotAllowed(path, method);
    return jsonResponse({ success: true });
  }
  return jsonResponse({ success: false }, 404);
}
`,
    "apps/docs/apis/openapi.yaml": `${FIXTURE_OPENAPI_PATHS}components:
  schemas:
    EnrichRequest:
      type: object
      properties:
        scope:
          type: string
`,
  });
  assertFail(
    runValidator(["--root", root]),
    /POST \/v1\/enrich accepts "dryRun" but EnrichRequest does not document it/u,
  );
});

test("an enrichment counter the daemon emits must be in EnrichStatus.counts", () => {
  const root = buildFixture({
    "packages/cli/src/server.ts": `function enrichmentCounts(engine: CortexEngine, scopeId: string): JsonObject {
  return {
    entities: 0,
    newCounter: 1,
  };
}

function dispatch(path: string, method: string) {
  if (path === "/health") {
    if (method !== "GET") return methodNotAllowed(path, method);
    return jsonResponse({ status: "ok" });
  }
  if (path === "/v1/record") {
    if (method !== "POST") return methodNotAllowed(path, method);
    return jsonResponse({ success: true });
  }
  return jsonResponse({ success: false }, 404);
}
`,
    "apps/docs/apis/openapi.yaml": `${FIXTURE_OPENAPI_PATHS}components:
  schemas:
    EnrichStatus:
      type: object
      properties:
        counts:
          type: object
          required: [entities]
          properties:
            entities:
              type: integer
`,
  });
  assertFail(
    runValidator(["--root", root]),
    /GET \/v1\/enrich\/status counts\.newCounter is emitted by server\.ts but EnrichStatus\.counts does not document it/u,
  );
});

test("a spec doc linking to a missing sibling is rejected", () => {
  const root = buildFixture({
    "docs/v2/16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md": `# 16 — Fixture wave doc

See [15](./15-Fixture.md).
`,
    "docs/v2/15-Fixture.md": `# 15 — Fixture

See [gone](./99-MISSING.md).
`,
  });
  assertFail(
    runValidator(["--root", root]),
    /spec: docs\/v2\/15-Fixture\.md links to missing docs\/v2\/99-MISSING\.md/u,
  );
});

test("a spec doc without a level-1 heading is rejected", () => {
  const root = buildFixture({
    "docs/v2/16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md": `# 16 — Fixture wave doc

Body.
`,
    "docs/v2/15-Fixture.md": `## 15 — Not a level-1 heading
`,
  });
  assertFail(runValidator(["--root", root]), /15-Fixture\.md does not open with a level-1 heading/u);
});

test("the spec suite must carry the Wave 28 doc once it enumerates docs", () => {
  const root = buildFixture({
    "docs/v2/15-Fixture.md": `# 15 — Fixture

Body.
`,
    "docs/v2/16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md": null,
  });
  assertFail(
    runValidator(["--root", root]),
    /spec: docs\/v2\/16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH\.md is missing/u,
  );
});

test("--test runs the bundled self-tests and reports the counts", {
  skip: process.env.VALIDATE_DOCS_SELF_TEST === "1" ? "recursion guard" : false,
}, () => {
  const result = runValidator(["--test"]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /self-test: \d+ passed, \d+ skipped, 0 failed/u);
});

test("bad root is an argument error", () => {
  const result = runValidator(["--root", join(tmpdir(), "cortex-definitely-missing-root")]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /root is not a directory/u);
});

test("unknown argument is an argument error", () => {
  const result = runValidator(["--nope"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown argument/u);
});

test("--root without a value is an argument error", () => {
  const result = runValidator(["--root"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--root requires a value/u);
});

function startDocsServer({ fullBytes, includeNav = true }) {
  const navPaths = ["/introduction", "/guides/cli", "/guides/mcp-server", "/reference/configuration"];
  const llms = `${includeNav ? navPaths.join("\n") : ""}\n${"# Cortex v2\n".repeat(40)}`;
  const body = { "/llms.txt": llms, "/llms-full.txt": "x".repeat(fullBytes) };
  const server = createServer((request, response) => {
    const payload = body[request.url];
    if (payload === undefined) {
      response.writeHead(404).end("missing");
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" }).end(payload);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("live mode passes on a healthy deployment", async () => {
  const root = buildFixture();
  const docs = await startDocsServer({ fullBytes: 60_000 });
  try {
    assertPass(
      await runValidatorAsync(["--root", root, "--live", "--timeout", "3000"], {
        DOCS_URL: docs.url,
      }),
    );
  } finally {
    await docs.close();
  }
});

test("live mode fails when llms-full is too small", async () => {
  const root = buildFixture();
  const docs = await startDocsServer({ fullBytes: 1_000 });
  try {
    const result = await runValidatorAsync(["--root", root, "--live", "--timeout", "3000"], {
      DOCS_URL: docs.url,
    });
    assertFail(result, /llms-full\.txt is smaller than 50 KB/u);
  } finally {
    await docs.close();
  }
});

test("live mode fails closed when the deployment is unreachable", async () => {
  const root = buildFixture();
  const docs = await startDocsServer({ fullBytes: 60_000 });
  const url = docs.url;
  await docs.close();
  const result = await runValidatorAsync(["--root", root, "--live", "--timeout", "1000"], {
    DOCS_URL: url,
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /FAIL:/u);
});

test("live mode fails closed without DOCS_URL", () => {
  const root = buildFixture();
  const env = { ...process.env, DOCS_URL: "" };
  const result = spawnSync(process.execPath, [VALIDATOR, "--root", root, "--live"], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /DOCS_URL is not set/u);
});

test("validator is executable through the documented CLI shape", () => {
  const root = buildFixture();
  const stdout = execFileSync(process.execPath, [VALIDATOR, "--root", root], {
    encoding: "utf8",
  });
  assert.match(stdout, /PASS:/u);
});

// The two cases below read the real docs sources instead of a fixture. They pin
// the two rules that regressed before: the GitHub icon must live in the top
// header on every viewport (never in the sticky `mobile-top-bar-end` row that
// also carries "On this page"), and the tier ladder caveat must quote the
// committed `evals/tier-ladder/results/tier-comparison.json` receipt.

const DOCS_ROOT = join(HERE, "..");

function grepFile(path, pattern) {
  const text = readFileSync(join(DOCS_ROOT, path), "utf8");
  return { text, matches: text.match(pattern) ?? [] };
}

test("GitHub icon is placed once per viewport and never in the mobile sub-bar", () => {
  const { text } = grepFile("zudoku.config.tsx", /slots:/u);
  const slots = text.slice(text.indexOf("slots: {"), text.indexOf("metadata:"));

  // `mobile-top-bar-end` is the Menu row; MdxPage appends the "On this page"
  // popover there, so a second icon crowds it on a phone.
  assert.doesNotMatch(slots, /"mobile-top-bar-end"/u);

  // Mobile placement: first column of the top header, hidden from `lg` up.
  assert.match(
    slots,
    /"head-navigation-start":\s*\(\s*<span className="flex lg:hidden">\s*<GitHubLink \/>\s*<\/span>\s*\)/u,
  );
  // Desktop placement: top-right group, already `hidden lg:flex` in Zudoku.
  assert.match(slots, /"head-navigation-end":\s*<GitHubLink \/>/u);

  // Exactly one icon per breakpoint — the two placements are disjoint.
  assert.equal(slots.match(/<GitHubLink \/>/gu)?.length, 2);
});

test("tier ladder caveat quotes the committed receipt, not the stale run", () => {
  const { text } = grepFile("pages/guides/models-and-tiers.mdx", /L1 hits/u);

  assert.match(text, /`2,277` in-run\s+cache hits \(`7` in Tier C, `2,270` in Tier D\)/u);
  assert.match(text, /none resumed from a saved snapshot/u);
  assert.match(text, /`454\.6` ms p50 against matched Tier C `439\.4` ms/u);
  assert.match(text, /`1\.035×`/u);

  // The superseded numbers must not survive anywhere in the page.
  assert.doesNotMatch(text, /1,764/u);
  assert.doesNotMatch(text, /2,218/u);
  assert.doesNotMatch(text, /0\.964×/u);
  assert.doesNotMatch(text, /1\.016×/u);
  assert.doesNotMatch(text, /upper bound/u);
});
