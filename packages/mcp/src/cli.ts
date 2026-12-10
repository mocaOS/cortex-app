#!/usr/bin/env bun
/**
 * `cortex-mcp` entry point.
 *
 *   cortex-mcp --transport stdio                          # default: newline JSON-RPC
 *   cortex-mcp --transport http --port 8787 --db ./cortex.db --scope sc_team
 *
 * `CORTEX_DB` (default `./cortex.db`) and `CORTEX_SCOPE` (default
 * `scope:private`) supply the same values as `--db` and `--scope`; flags win.
 */

import { createServer } from "node:http";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
  type PrincipalRecord,
} from "@mocaos/cortex-core";

import { createMcpHttpHandler, runStdioServer, type ServerContext } from "./protocol.ts";

export interface CliOptions {
  dbPath: string;
  transport: "stdio" | "http";
  port: number;
  host: string;
  scope: string;
  /** True when `--help`/`-h` was passed; `main` prints the usage and exits 0. */
  help: boolean;
}

export const USAGE = [
  "cortex-mcp — accountable knowledge graph over MCP",
  "",
  "  --db <path>             SQLite database path (env CORTEX_DB, default ./cortex.db)",
  "  --transport stdio|http  transport (default stdio)",
  "  --port <port>           HTTP port (default 8787)",
  "  --host <host>           HTTP bind host (default 127.0.0.1)",
  "  --scope <scopeId>       default scope for tool calls (env CORTEX_SCOPE, default scope:private)",
  "  --help, -h              print this help and exit",
  "",
].join("\n");

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    dbPath: process.env.CORTEX_DB ?? "./cortex.db",
    transport: "stdio",
    port: 8787,
    host: "127.0.0.1",
    scope: process.env.CORTEX_SCOPE ?? DEFAULT_PRIVATE_SCOPE_ID,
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

function bootstrap(engine: CortexEngine, scopeId: string): ServerContext {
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
  return { engine, signer: principal, defaultScopeId };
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
  const engine = new CortexEngine({ dbPath: options.dbPath });
  const ctx = bootstrap(engine, options.scope);

  if (options.transport === "stdio") {
    await runStdioServer(engine, ctx.signer, {
      input: process.stdin,
      output: process.stdout,
      ...(ctx.defaultScopeId ? { defaultScopeId: ctx.defaultScopeId } : {}),
    });
    engine.close();
    return;
  }

  const handler = createMcpHttpHandler(engine, ctx.signer, {
    ...(ctx.defaultScopeId ? { defaultScopeId: ctx.defaultScopeId } : {}),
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
