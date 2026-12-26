#!/usr/bin/env bun
/**
 * `cortex-mcp` entry point.
 *
 *   cortex-mcp --transport stdio                          # default: newline JSON-RPC
 *   cortex-mcp --transport http --port 8787 --db ./cortex.db --scope sc_team
 *
 * `CORTEX_DB` (default `CORTEX_DATA_DIR/cortex.db`, else `$HOME/.cortex/cortex.db`)
 * and `CORTEX_SCOPE` (default `scope:private`) supply the same values as
 * `--db` and `--scope`; flags win.
 */

import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
  type PrincipalRecord,
} from "@mocaos/cortex-core";

import { createMcpEngineFromEnv, type McpRerankDefaultState } from "./startup-models.ts";
import { createMcpHttpHandler, runStdioServer, type ServerContext } from "./protocol.ts";

export interface CliOptions {
  dbPath: string;
  transport: "stdio" | "http";
  port: number;
  host: string;
  scope: string;
  /** Compact tools/list (<= 30 KB) and compact single-copy recall responses. */
  compact: boolean;
  /** True when `--help`/`-h` was passed; `main` prints the usage and exits 0. */
  help: boolean;
}

export const USAGE = [
  "cortex-mcp — accountable knowledge graph over MCP",
  "",
  "  --db <path>             SQLite path (env CORTEX_DB/CORTEX_DB_PATH, default CORTEX_DATA_DIR/cortex.db or $HOME/.cortex/cortex.db)",
  "  --transport stdio|http  transport (default stdio)",
  "  --port <port>           HTTP port (default 8787)",
  "  --host <host>           HTTP bind host (default 127.0.0.1)",
  "  --scope <scopeId>       default scope for tool calls (env CORTEX_SCOPE, default scope:private)",
  "  --compact               compact tools/list and single-copy recall envelopes",
  "  --help, -h              print this help and exit",
  "",
].join("\n");

function expandHome(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(home, trimmed.slice(2));
  return trimmed;
}

/** Default store matches the CLI/daemon: CORTEX_DATA_DIR, else $HOME/.cortex. */
export function resolveDefaultMcpDbPath(
  env: Record<string, string | undefined> = process.env,
): string {
  const homeRaw = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const home = resolve(homeRaw);
  const envDb = env.CORTEX_DB?.trim() || env.CORTEX_DB_PATH?.trim();
  if (envDb) return resolve(home, expandHome(envDb, home));
  const envDir = env.CORTEX_DATA_DIR?.trim();
  if (envDir) return join(resolve(home, expandHome(envDir, home)), "cortex.db");
  return join(home, ".cortex", "cortex.db");
}

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): CliOptions {
  const options: CliOptions = {
    dbPath: env.CORTEX_DB?.trim() || resolveDefaultMcpDbPath(env),
    transport: "stdio",
    port: 8787,
    host: "127.0.0.1",
    scope: env.CORTEX_SCOPE?.trim() || DEFAULT_PRIVATE_SCOPE_ID,
    compact: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`missing value for ${arg}`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--db":
        options.dbPath = value();
        break;
      case "--transport": {
        const transport = value();
        if (transport !== "stdio" && transport !== "http") {
          throw new Error(`unknown transport ${transport}`);
        }
        options.transport = transport;
        break;
      }
      case "--port":
        options.port = Number.parseInt(value(), 10);
        break;
      case "--host":
        options.host = value();
        break;
      case "--scope":
        options.scope = value();
        break;
      case "--compact":
        options.compact = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

function bootstrap(
  engine: CortexEngine,
  scopeId: string,
  rerankDefault?: McpRerankDefaultState,
): ServerContext {
  let principal: PrincipalKeypair | undefined = engine.listPrincipals()[0] as
    | PrincipalRecord
    | undefined;
  if (!principal) {
    principal = generateKeypair("pr_owner", "human");
    engine.registerPrincipal(principal);
  }
  const defaultScopeId = scopeId.length > 0 ? scopeId : DEFAULT_PRIVATE_SCOPE_ID;
  if (defaultScopeId !== DEFAULT_PRIVATE_SCOPE_ID && !engine.getScope(defaultScopeId)) {
    engine.createScope({ id: defaultScopeId, name: defaultScopeId, kind: "private" }, principal);
  }
  return {
    engine,
    signer: principal,
    defaultScopeId,
    ...(rerankDefault !== undefined ? { rerankDefault } : {}),
  };
}

async function serveNode(
  handler: (req: Request) => Promise<Response>,
  port: number,
  host: string,
): Promise<void> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const url = `http://${req.headers.host ?? `${host}:${port}`}${req.url ?? "/"}`;
    const request = new Request(url, {
      method: req.method ?? "POST",
      headers: req.headers as Record<string, string>,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    });
    const response = await handler(request);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    res.writeHead(response.status, headers);
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.startsWith("text/event-stream") && response.body) {
      const reader = response.body.getReader();
      res.on("close", () => {
        void reader.cancel().catch(() => undefined);
      });
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          res.write(Buffer.from(chunk.value));
        }
      } catch {
        // client disconnected mid-stream
      }
      res.end();
      return;
    }
    if (!response.body) {
      res.end();
      return;
    }
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (options.dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(options.dbPath)), { recursive: true });
  }
  const startup = createMcpEngineFromEnv({
    dbPath: options.dbPath,
    scopeId: options.scope,
    env: process.env,
  });
  const engine = startup;
  const ctx = bootstrap(engine, startup.scopeId, startup.rerankDefault);

  if (options.transport === "stdio") {
    await runStdioServer(engine, ctx.signer, {
      input: process.stdin,
      output: process.stdout,
      ...(ctx.defaultScopeId ? { defaultScopeId: ctx.defaultScopeId } : {}),
      ...(ctx.rerankDefault ? { rerankDefault: ctx.rerankDefault } : {}),
      ...(options.compact ? { compact: true } : {}),
    });
    engine.close();
    return;
  }

  const handler = createMcpHttpHandler(engine, ctx.signer, {
    ...(ctx.defaultScopeId ? { defaultScopeId: ctx.defaultScopeId } : {}),
    ...(ctx.rerankDefault ? { rerankDefault: ctx.rerankDefault } : {}),
    ...(options.compact ? { compact: true } : {}),
  });
  const bun = (globalThis as unknown as {
    Bun?: { serve: (options: { port: number; hostname: string; fetch: unknown }) => unknown };
  }).Bun;
  if (bun) {
    bun.serve({ port: options.port, hostname: options.host, fetch: handler });
  } else {
    await serveNode(handler, options.port, options.host);
  }
  process.stderr.write(
    `cortex-mcp listening on http://${options.host}:${options.port} (POST only, db ${options.dbPath})\n`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
