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
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
