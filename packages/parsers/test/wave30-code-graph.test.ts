/**
 * Wave 30 Slice H — deterministic zero-LLM code-as-graph extraction.
 *
 * Pins the contracts that make code ingestion structural:
 * 1. exact 1-based symbol lines for TS, Python, Go and Rust;
 * 2. commented-out code never creates phantom symbols;
 * 3. imports and intra-file / imported call edges resolve deterministically;
 * 4. ids are `sha256(filePath:kind:name:startLine)` and replay byte-identical;
 * 5. the loader registry resolves by priority and falls through on failure;
 * 6. rendered Markdown chunks carry `filePath:startLine-endLine` + `route: code`.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  createDefaultLoaderRegistry,
  extractCodeGraph,
  LoaderError,
  LoaderRegistry,
  renderCodeGraphMarkdown,
} from "../src/index.ts";

const TS_SOURCE = [
  'import { readFileSync as readFile } from "node:fs";', // 1
  'import { parseConfig, helper } from "./config";', // 2
  "", // 3
  "// export function ghost(): void { }", // 4
  "/* class Phantom { fake() {} } */", // 5
  "export interface LoaderOptions {", // 6
  "  retries: number;", // 7
  "  label: string;", // 8
  "}", // 9
  "", // 10
  "export type Loader = (path: string) => number;", // 11
  "", // 12
  "export class ConfigLoader {", // 13
  "  constructor(private path: string) {}", // 14
  "  load(): number {", // 15
  "    return parseConfig(readFile(this.path));", // 16
  "  }", // 17
  "}", // 18
  "", // 19
  "export function loadConfig(path: string): number {", // 20
  "  const loader = new ConfigLoader(path);", // 21
  "  return helper(loader.load());", // 22
  "}", // 23
  "", // 24
  'const DEFAULT_PATH = "/etc/config";', // 25
].join("\n");

const PYTHON_SOURCE = [
  "from pathlib import Path", // 1
  "import os", // 2
  "", // 3
  "# def ghost(): return 1", // 4
  "def load(path):", // 5
  "    data = Path(path).read_text()", // 6
  "    return parse(data)", // 7
  "", // 8
  "def parse(text):", // 9
  '    """Docs:', // 10
  "    def fake(): pass", // 11
  '    """', // 12
  "    return text.strip()", // 13
  "", // 14
  "class Loader:", // 15
  "    def __init__(self, path):", // 16
  "        self.path = path", // 17
  "    def load(self):", // 18
  "        return load(self.path)", // 19
].join("\n");

const GO_SOURCE = [
  "package main", // 1
  "", // 2
  "import (", // 3
  '    "fmt"', // 4
  '    cfg "example.com/config"', // 5
  ")", // 6
  "", // 7
  "// func ghost() {}", // 8
  "type Server struct {", // 9
  "    Name string", // 10
  "}", // 11
  "", // 12
  "func NewServer(name string) *Server {", // 13
  "    return &Server{Name: name}", // 14
  "}", // 15
  "", // 16
  "func (s *Server) Start() error {", // 17
  "    fmt.Println(s.Name)", // 18
  "    return cfg.Load(s.Name)", // 19
  "}", // 20
  "", // 21
  "const DefaultPort = 8080", // 22
].join("\n");

const RUST_SOURCE = [
  "use crate::config::{load_config, Settings};", // 1
  "", // 2
  "// fn ghost() {}", // 3
  "pub struct Server {", // 4
  "    name: String,", // 5
  "}", // 6
  "", // 7
  "pub trait Handler {", // 8
  "    fn handle(&self, req: &str) -> bool;", // 9
  "}", // 10
  "", // 11
  "impl Server {", // 12
  "    pub fn new(name: String) -> Self {", // 13
  "        Self { name }", // 14
  "    }", // 15
  "", // 16
  "    fn start(&self) -> bool {", // 17
  "        load_config(&self.name)", // 18
  "    }", // 19
  "}", // 20
  "", // 21
  "pub enum Mode {", // 22
  "    Fast,", // 23
  "    Slow,", // 24
  "}", // 25
  "", // 26
  "pub fn borrow<'a>(input: &'a str) -> &'a str {", // 27
  "    input", // 28
  "}", // 29
  "", // 30
  "pub const DEFAULT_PORT: u16 = 8080;", // 31
  "", // 32
  "pub fn start_server(settings: Settings) -> bool {", // 33
  "    let server = Server::new(settings.name);", // 34
  "    server.start()", // 35
  "}", // 36
].join("\n");

function symbolId(filePath: string, kind: string, name: string, startLine: number): string {
  return createHash("sha256").update(`${filePath}:${kind}:${name}:${startLine}`).digest("hex");
}

function outline(source: string, filePath: string): string[] {
  return extractCodeGraph(source, filePath).symbols.map(
    (symbol) => `${symbol.kind}:${symbol.name}:${symbol.startLine}-${symbol.endLine}`,
  );
}

describe("extractCodeGraph TypeScript", () => {
  const extraction = extractCodeGraph(TS_SOURCE, "src/a.ts");

  test("extracts symbols with exact 1-based lines", () => {
    expect(extraction.language).toBe("typescript");
    expect(outline(TS_SOURCE, "src/a.ts")).toEqual([
      "interface:LoaderOptions:6-9",
      "type:Loader:11-11",
      "class:ConfigLoader:13-18",
      "method:constructor:14-14",
      "method:load:15-17",
      "function:loadConfig:20-23",
      "const:DEFAULT_PATH:25-25",
    ]);
    const loadConfig = extraction.symbols.find((symbol) => symbol.name === "loadConfig");
    expect(loadConfig).toBeDefined();
    expect(loadConfig!.exported).toBe(true);
    expect(loadConfig!.signature).toBe("export function loadConfig(path: string): number {");
    const constant = extraction.symbols.find((symbol) => symbol.name === "DEFAULT_PATH");
    expect(constant!.exported).toBe(false);
  });

  test("commented-out code never creates phantom symbols", () => {
    const names = extraction.symbols.map((symbol) => symbol.name);
    expect(names).not.toContain("ghost");
    expect(names).not.toContain("Phantom");
    expect(names).not.toContain("fake");
  });

  test("extracts imports with local names and relative flags", () => {
    expect(extraction.imports).toEqual([
      { specifier: "node:fs", symbols: ["readFile"], line: 1, isRelative: false },
      { specifier: "./config", symbols: ["parseConfig", "helper"], line: 2, isRelative: true },
    ]);
  });

  test("resolves intra-file and imported call edges without phantom self-calls", () => {
    const loadConfig = extraction.symbols.find((symbol) => symbol.name === "loadConfig")!;
    const loadMethod = extraction.symbols.find(
      (symbol) => symbol.name === "load" && symbol.kind === "method",
    )!;
    const loaderClass = extraction.symbols.find((symbol) => symbol.name === "ConfigLoader")!;

    const calls = extraction.edges.filter((edge) => edge.predicate === "CALLS");
    expect(calls).toContainEqual({
      fromSymbol: loadMethod.id,
      toSymbol: "./config#parseConfig",
      predicate: "CALLS",
      filePath: "src/a.ts",
      line: 16,
    });
    expect(calls).toContainEqual({
      fromSymbol: loadMethod.id,
      toSymbol: "node:fs#readFile",
      predicate: "CALLS",
      filePath: "src/a.ts",
      line: 16,
    });
    expect(calls).toContainEqual({
      fromSymbol: loadConfig.id,
      toSymbol: "./config#helper",
      predicate: "CALLS",
      filePath: "src/a.ts",
      line: 22,
    });
    expect(
      calls.some((edge) => edge.fromSymbol === loadConfig.id && edge.toSymbol === loaderClass.id && edge.line === 21),
    ).toBe(true);
    expect(
      calls.some((edge) => edge.fromSymbol === loadConfig.id && edge.toSymbol === loadMethod.id && edge.line === 22),
    ).toBe(true);
    for (const edge of calls) expect(edge.fromSymbol).not.toBe(edge.toSymbol);
    expect(calls.some((edge) => edge.line === 20 || edge.line === 14 || edge.line === 15)).toBe(false);
  });

  test("method DEFINES edges point at the owning class", () => {
    const loaderClass = extraction.symbols.find((symbol) => symbol.name === "ConfigLoader")!;
    const loadMethod = extraction.symbols.find(
      (symbol) => symbol.name === "load" && symbol.kind === "method",
    )!;
    expect(extraction.edges).toContainEqual({
      fromSymbol: loaderClass.id,
      toSymbol: loadMethod.id,
      predicate: "DEFINES",
      filePath: "src/a.ts",
      line: 15,
    });
    expect(extraction.edges).toContainEqual({
      fromSymbol: "file:src/a.ts",
      toSymbol: loaderClass.id,
      predicate: "DEFINES",
      filePath: "src/a.ts",
      line: 13,
    });
  });

  test("ids are sha256(filePath:kind:name:startLine) and replay is byte-identical", () => {
    const replay = extractCodeGraph(TS_SOURCE, "src/a.ts");
    expect(replay).toEqual(extraction);
    for (const symbol of extraction.symbols) {
      expect(symbol.id).toMatch(/^[0-9a-f]{64}$/);
      expect(symbol.id).toBe(symbolId("src/a.ts", symbol.kind, symbol.name, symbol.startLine));
    }
    expect(outline(TS_SOURCE, "src/a.ts")).toEqual(outline(TS_SOURCE, "src/a.ts"));
  });
});

describe("extractCodeGraph Python", () => {
  const extraction = extractCodeGraph(PYTHON_SOURCE, "src/a.py");

  test("extracts functions, class, methods and module constants", () => {
    expect(extraction.language).toBe("python");
    expect(outline(PYTHON_SOURCE, "src/a.py")).toEqual([
      "function:load:5-7",
      "function:parse:9-13",
      "class:Loader:15-19",
      "method:__init__:16-17",
      "method:load:18-19",
    ]);
    const loaderClass = extraction.symbols.find((symbol) => symbol.name === "Loader")!;
    expect(loaderClass.exported).toBe(true);
    expect(extraction.symbols.map((symbol) => symbol.name)).not.toContain("ghost");
    expect(extraction.symbols.map((symbol) => symbol.name)).not.toContain("fake");
  });

  test("extracts imports and relative flags", () => {
    expect(extraction.imports).toEqual([
      { specifier: "pathlib", symbols: ["Path"], line: 1, isRelative: false },
      { specifier: "os", symbols: [], line: 2, isRelative: false },
    ]);
  });

  test("resolves calls to functions and imported names", () => {
    const load = extraction.symbols.find((symbol) => symbol.name === "load" && symbol.kind === "function")!;
    const parse = extraction.symbols.find((symbol) => symbol.name === "parse")!;
    const loadMethod = extraction.symbols.find(
      (symbol) => symbol.name === "load" && symbol.kind === "method",
    )!;
    const calls = extraction.edges.filter((edge) => edge.predicate === "CALLS");
    expect(calls).toContainEqual({
      fromSymbol: load.id,
      toSymbol: "pathlib#Path",
      predicate: "CALLS",
      filePath: "src/a.py",
      line: 6,
    });
    expect(calls).toContainEqual({
      fromSymbol: load.id,
      toSymbol: parse.id,
      predicate: "CALLS",
      filePath: "src/a.py",
      line: 7,
    });
    expect(calls).toContainEqual({
      fromSymbol: loadMethod.id,
      toSymbol: load.id,
      predicate: "CALLS",
      filePath: "src/a.py",
      line: 19,
    });
    expect(calls.some((edge) => edge.line === 18)).toBe(false);
  });
});

describe("extractCodeGraph Go", () => {
  const extraction = extractCodeGraph(GO_SOURCE, "src/a.go");

  test("extracts struct, function, receiver method and const", () => {
    expect(extraction.language).toBe("go");
    expect(outline(GO_SOURCE, "src/a.go")).toEqual([
      "struct:Server:9-11",
      "function:NewServer:13-15",
      "method:Start:17-20",
      "const:DefaultPort:22-22",
    ]);
    for (const symbol of extraction.symbols) expect(symbol.exported).toBe(true);
    expect(extraction.symbols.map((symbol) => symbol.name)).not.toContain("ghost");
  });

  test("extracts block imports with aliases", () => {
    expect(extraction.imports).toEqual([
      { specifier: "fmt", symbols: ["fmt"], line: 4, isRelative: false },
      { specifier: "example.com/config", symbols: ["cfg"], line: 5, isRelative: false },
    ]);
  });

  test("resolves package-selector calls and method ownership", () => {
    const server = extraction.symbols.find((symbol) => symbol.name === "Server")!;
    const start = extraction.symbols.find((symbol) => symbol.name === "Start")!;
    const calls = extraction.edges.filter((edge) => edge.predicate === "CALLS");
    expect(calls).toContainEqual({
      fromSymbol: start.id,
      toSymbol: "fmt#Println",
      predicate: "CALLS",
      filePath: "src/a.go",
      line: 18,
    });
    expect(calls).toContainEqual({
      fromSymbol: start.id,
      toSymbol: "example.com/config#Load",
      predicate: "CALLS",
      filePath: "src/a.go",
      line: 19,
    });
    expect(extraction.edges).toContainEqual({
      fromSymbol: server.id,
      toSymbol: start.id,
      predicate: "DEFINES",
      filePath: "src/a.go",
      line: 17,
    });
  });
});

describe("extractCodeGraph Rust", () => {
  const extraction = extractCodeGraph(RUST_SOURCE, "src/a.rs");

  test("extracts struct, trait, enum, impl methods, fn and const", () => {
    expect(extraction.language).toBe("rust");
    expect(outline(RUST_SOURCE, "src/a.rs")).toEqual([
      "struct:Server:4-6",
      "trait:Handler:8-10",
      "method:handle:9-9",
      "method:new:13-15",
      "method:start:17-19",
      "enum:Mode:22-25",
      "function:borrow:27-29",
      "const:DEFAULT_PORT:31-31",
      "function:start_server:33-36",
    ]);
    const server = extraction.symbols.find((symbol) => symbol.name === "Server")!;
    expect(server.exported).toBe(true);
    expect(extraction.symbols.find((symbol) => symbol.name === "new")!.exported).toBe(true);
    expect(extraction.symbols.find((symbol) => symbol.name === "start")!.exported).toBe(false);
    expect(extraction.symbols.map((symbol) => symbol.name)).not.toContain("ghost");
  });

  test("lifetimes do not break masking or symbol detection", () => {
    const borrow = extraction.symbols.find((symbol) => symbol.name === "borrow");
    expect(borrow).toBeDefined();
    expect(borrow!.signature).toContain("<'a>");
  });

  test("extracts use imports with local names", () => {
    expect(extraction.imports).toEqual([
      {
        specifier: "crate::config",
        symbols: ["load_config", "Settings"],
        line: 1,
        isRelative: true,
      },
    ]);
  });

  test("resolves imported calls and impl selector calls", () => {
    const start = extraction.symbols.find((symbol) => symbol.name === "start")!;
    const server = extraction.symbols.find((symbol) => symbol.name === "Server")!;
    const startServer = extraction.symbols.find((symbol) => symbol.name === "start_server")!;
    const calls = extraction.edges.filter((edge) => edge.predicate === "CALLS");
    expect(calls).toContainEqual({
      fromSymbol: start.id,
      toSymbol: "crate::config#load_config",
      predicate: "CALLS",
      filePath: "src/a.rs",
      line: 18,
    });
    expect(calls).toContainEqual({
      fromSymbol: startServer.id,
      toSymbol: server.id,
      predicate: "CALLS",
      filePath: "src/a.rs",
      line: 34,
    });
    expect(extraction.edges).toContainEqual({
      fromSymbol: server.id,
      toSymbol: start.id,
      predicate: "DEFINES",
      filePath: "src/a.rs",
      line: 17,
    });
  });
});

describe("extractCodeGraph unsupported languages", () => {
  test("returns an empty extraction with a warning", () => {
    const extraction = extractCodeGraph("SELECT 1;", "scripts/query.sql");
    expect(extraction.language).toBe("unknown");
    expect(extraction.symbols).toEqual([]);
    expect(extraction.imports).toEqual([]);
    expect(extraction.edges).toEqual([]);
    expect(extraction.warnings[0]).toContain("Unsupported code language");
  });
});

describe("renderCodeGraphMarkdown", () => {
  const extraction = extractCodeGraph(TS_SOURCE, "src/a.ts");
  const rendered = renderCodeGraphMarkdown(extraction);

  test("annotates chunks with filePath:startLine-endLine and route code", () => {
    expect(rendered.metadata.route).toBe("code");
    expect(rendered.title).toContain("src/a.ts");
    expect(rendered.markdown).toContain("route: code");
    expect(rendered.chunks.length).toBe(extraction.symbols.length + 2);
    for (const chunk of rendered.chunks) {
      expect(chunk.metadata.route).toBe("code");
      expect(chunk.metadata.filePath).toBe("src/a.ts");
      expect(chunk.metadata.startLine).toBeLessThanOrEqual(chunk.metadata.endLine);
      expect(chunk.markdown).toContain(
        `src/a.ts:${chunk.metadata.startLine}-${chunk.metadata.endLine}`,
      );
    }
    const symbolChunk = rendered.chunks.find(
      (chunk) => chunk.metadata.kind === "symbol" && chunk.metadata.symbolName === "loadConfig",
    );
    expect(symbolChunk).toBeDefined();
    expect(symbolChunk!.markdown).toContain("src/a.ts:20-23");
    expect(symbolChunk!.markdown).toContain("export function loadConfig");
    expect(symbolChunk!.markdown).toContain("./config#helper");
    const importsChunk = rendered.chunks.find((chunk) => chunk.metadata.kind === "imports");
    expect(importsChunk!.markdown).toContain("node:fs");
    expect(importsChunk!.markdown).toContain("line 1");
  });

  test("rendering is byte-identical on replay", () => {
    const replay = renderCodeGraphMarkdown(extractCodeGraph(TS_SOURCE, "src/a.ts"));
    expect(replay).toEqual(rendered);
  });
});

describe("LoaderRegistry", () => {
  test("orders by descending priority, then registration order", () => {
    const registry = new LoaderRegistry<string>();
    registry.register({ name: "alpha", extensions: [".md"], priority: 10, parse: () => "alpha" });
    registry.register({ name: "beta", extensions: ["md"], priority: 50, parse: () => "beta" });
    registry.register({ name: "gamma", extensions: [], canHandle: () => true, parse: () => "gamma" });
    registry.register({ name: "delta", extensions: ["md"], priority: 10, parse: () => "delta" });

    expect(registry.list().map((loader) => loader.name)).toEqual(["beta", "alpha", "delta", "gamma"]);
    expect(registry.resolve("notes.md").map((loader) => loader.name)).toEqual([
      "beta",
      "alpha",
      "delta",
      "gamma",
    ]);
    expect(registry.resolve("notes.bin").map((loader) => loader.name)).toEqual(["gamma"]);
    expect(registry.resolve("notes.unknown", "text/markdown").map((loader) => loader.name)).toEqual([
      "gamma",
    ]);
  });

  test("falls through declined and throwing loaders to the next candidate", async () => {
    const registry = new LoaderRegistry<string>();
    const seen: string[] = [];
    registry.register({
      name: "declines",
      extensions: ["txt"],
      priority: 30,
      canHandle: (request) => {
        seen.push(`decline:${request.filename}`);
        return false;
      },
      parse: () => "declines",
    });
    registry.register({
      name: "explodes",
      extensions: ["txt"],
      priority: 20,
      parse: () => {
        throw new Error("boom");
      },
    });
    registry.register({ name: "wins", extensions: ["txt"], priority: 10, parse: () => "wins" });

    const result = await registry.parse({ input: "hello", filename: "a.txt" });
    expect(result).toBe("wins");
    expect(seen).toEqual(["decline:a.txt"]);
  });

  test("surfaces a LoaderError with the attempt trail when everything fails", async () => {
    const registry = new LoaderRegistry<string>();
    registry.register({
      name: "first",
      extensions: ["txt"],
      priority: 20,
      parse: () => {
        throw new Error("kaboom");
      },
    });
    registry.register({
      name: "second",
      extensions: ["txt"],
      priority: 10,
      canHandle: () => false,
      parse: () => "second",
    });

    let caught: unknown;
    try {
      await registry.parse({ input: "", filename: "a.txt" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LoaderError);
    const error = caught as LoaderError;
    expect(error.attempts).toEqual(["first", "second"]);
    expect(error.failures[0]).toContain("kaboom");
    expect(error.failures[1]).toContain("declined");
  });

  test("rejects duplicate names and loaders with no match criteria", () => {
    const registry = new LoaderRegistry<string>();
    registry.register({ name: "one", extensions: ["md"], parse: () => "one" });
    expect(() => registry.register({ name: "one", extensions: ["txt"], parse: () => "two" })).toThrow(
      /already registered/,
    );
    expect(() => registry.register({ name: "empty", extensions: [], parse: () => "empty" })).toThrow(
      /must declare extensions/,
    );
  });
});

describe("createDefaultLoaderRegistry", () => {
  const registry = createDefaultLoaderRegistry();

  test("routes code files to the code loader and documents to their parsers", () => {
    expect(registry.resolve("src/main.ts").map((loader) => loader.name)).toEqual([
      "code",
      "fallback-text",
    ]);
    expect(registry.resolve("notes.md")[0]?.name).toBe("markdown");
    expect(registry.resolve("report.pdf")[0]?.name).toBe("pdf");
    expect(registry.resolve("table.csv")[0]?.name).toBe("delimited");
    expect(registry.resolve("config.yaml")[0]?.name).toBe("structured");
  });

  test("parses a TypeScript file into route=code Markdown", async () => {
    const page = await registry.parse({ input: TS_SOURCE, filename: "src/a.ts" });
    expect(page.format).toBe("markdown");
    expect(page.metadata.route).toBe("code");
    expect(page.metadata.language).toBe("typescript");
    expect(page.metadata.chunks).toBe(9);
    expect(page.markdown).toContain("src/a.ts:20-23");
    expect(page.warnings).toEqual([]);
  });

  test("preserves parseDocument behaviour through the fallback loader", async () => {
    const page = await registry.parse({ input: "# Handbook\n\nHello.\n", filename: "handbook.md" });
    expect(page.format).toBe("markdown");
    expect(page.markdown).toContain("Hello.");
    expect(page.title).toBe("Handbook");
  });
});

// ---------------------------------------------------------------------------
// Review regressions: header parsing, multi-line signatures and imports.
// ---------------------------------------------------------------------------

const TS_HEADER_SOURCE = [
  "interface Options { retries: number; label: string }", // 1
  "function helper(a: number, b: string) { return a; }", // 2
  "export function configure({ retries, label }: Options) {", // 3
  "  return helper(retries, label);", // 4
  "}", // 5
  "export function make(): { ok: boolean } {", // 6
  "  const result = compute();", // 7
  "  return { ok: result };", // 8
  "}", // 9
  "function compute() { return true; }", // 10
  "export class Box<T = { a: 1 }> {", // 11
  "  m() {", // 12
  '    return helper(1, "x");', // 13
  "  }", // 14
  "}", // 15
].join("\n");

describe("findBodyOpen header regressions", () => {
  test("destructured params, object return types and generic defaults resolve the real body", () => {
    expect(outline(TS_HEADER_SOURCE, "src/header.ts")).toEqual([
      "interface:Options:1-1",
      "function:helper:2-2",
      "function:configure:3-5",
      "function:make:6-9",
      "function:compute:10-10",
      "class:Box:11-15",
      "method:m:12-14",
    ]);
    const configure = extractCodeGraph(TS_HEADER_SOURCE, "src/header.ts").symbols.find(
      (symbol) => symbol.name === "configure",
    )!;
    const make = extractCodeGraph(TS_HEADER_SOURCE, "src/header.ts").symbols.find(
      (symbol) => symbol.name === "make",
    )!;
    const box = extractCodeGraph(TS_HEADER_SOURCE, "src/header.ts").symbols.find(
      (symbol) => symbol.name === "Box",
    )!;
    expect(configure.endLine).toBe(5);
    expect(make.endLine).toBe(9);
    expect(box.endLine).toBe(15);
  });

  test("calls inside those bodies are attributed to the declaring symbol", () => {
    const extraction = extractCodeGraph(TS_HEADER_SOURCE, "src/header.ts");
    const byName = new Map(extraction.symbols.map((symbol) => [symbol.name, symbol]));
    const configure = byName.get("configure")!;
    const make = byName.get("make")!;
    const helper = byName.get("helper")!;
    const compute = byName.get("compute")!;
    const method = byName.get("m")!;
    const calls = extraction.edges.filter((edge) => edge.predicate === "CALLS");
    expect(calls).toContainEqual({
      fromSymbol: configure.id,
      toSymbol: helper.id,
      predicate: "CALLS",
      filePath: "src/header.ts",
      line: 4,
    });
    expect(calls).toContainEqual({
      fromSymbol: make.id,
      toSymbol: compute.id,
      predicate: "CALLS",
      filePath: "src/header.ts",
      line: 7,
    });
    expect(calls).toContainEqual({
      fromSymbol: method.id,
      toSymbol: helper.id,
      predicate: "CALLS",
      filePath: "src/header.ts",
      line: 13,
    });
    expect(extraction.edges).toContainEqual({
      fromSymbol: byName.get("Box")!.id,
      toSymbol: method.id,
      predicate: "DEFINES",
      filePath: "src/header.ts",
      line: 12,
    });
  });

  test("Go struct-typed params do not swallow the function body", () => {
    const source = [
      "package main", // 1
      "", // 2
      "func handle(x struct{ A int }) int {", // 3
      "    return helper(x.A)", // 4
      "}", // 5
      "", // 6
      "func helper(v int) int {", // 7
      "    return v", // 8
      "}", // 9
    ].join("\n");
    const extraction = extractCodeGraph(source, "src/handler.go");
    expect(outline(source, "src/handler.go")).toEqual([
      "function:handle:3-5",
      "function:helper:7-9",
    ]);
    const handle = extraction.symbols.find((symbol) => symbol.name === "handle")!;
    const helper = extraction.symbols.find((symbol) => symbol.name === "helper")!;
    expect(extraction.edges).toContainEqual({
      fromSymbol: handle.id,
      toSymbol: helper.id,
      predicate: "CALLS",
      filePath: "src/handler.go",
      line: 4,
    });
  });
});

describe("Python multi-line signatures", () => {
  const source = [
    "def wide(", // 1
    "    a,", // 2
    "    b,", // 3
    "):", // 4
    "    return helper()", // 5
    "", // 6
    "def helper():", // 7
    "    return 1", // 8
  ].join("\n");

  test("dedent starts after the closing signature line, not on line 1", () => {
    const extraction = extractCodeGraph(source, "src/wide.py");
    expect(outline(source, "src/wide.py")).toEqual(["function:wide:1-5", "function:helper:7-8"]);
    const wide = extraction.symbols.find((symbol) => symbol.name === "wide")!;
    expect(wide.endLine).toBe(5);
  });

  test("calls in a multi-line-signature body are attributed to that function", () => {
    const extraction = extractCodeGraph(source, "src/wide.py");
    const wide = extraction.symbols.find((symbol) => symbol.name === "wide")!;
    const helper = extraction.symbols.find((symbol) => symbol.name === "helper")!;
    expect(extraction.edges).toContainEqual({
      fromSymbol: wide.id,
      toSymbol: helper.id,
      predicate: "CALLS",
      filePath: "src/wide.py",
      line: 5,
    });
  });
});

describe("multi-line imports", () => {
  test("TypeScript named imports spanning lines", () => {
    const source = [
      "import {", // 1
      "  alpha,", // 2
      "  beta as gamma,", // 3
      '} from "./mod";', // 4
      "", // 5
      "export function run() {", // 6
      "  return alpha();", // 7
      "}", // 8
    ].join("\n");
    const extraction = extractCodeGraph(source, "src/multi.ts");
    expect(extraction.imports).toEqual([
      { specifier: "./mod", symbols: ["alpha", "gamma"], line: 1, isRelative: true },
    ]);
    const run = extraction.symbols.find((symbol) => symbol.name === "run")!;
    expect(extraction.edges).toContainEqual({
      fromSymbol: run.id,
      toSymbol: "./mod#alpha",
      predicate: "CALLS",
      filePath: "src/multi.ts",
      line: 7,
    });
  });

  test("Python parenthesised imports spanning lines", () => {
    const source = [
      "from module import (", // 1
      "    alpha,", // 2
      "    beta as gamma,", // 3
      ")", // 4
      "", // 5
      "def run():", // 6
      "    return alpha()", // 7
    ].join("\n");
    const extraction = extractCodeGraph(source, "src/multi.py");
    expect(extraction.imports).toEqual([
      { specifier: "module", symbols: ["alpha", "gamma"], line: 1, isRelative: false },
    ]);
  });

  test("Rust braced use statements spanning lines", () => {
    const source = [
      "use crate::mod::{", // 1
      "    alpha,", // 2
      "    beta as gamma,", // 3
      "};", // 4
      "", // 5
      "pub fn run() -> bool {", // 6
      "    alpha()", // 7
      "}", // 8
    ].join("\n");
    const extraction = extractCodeGraph(source, "src/multi.rs");
    expect(extraction.imports).toEqual([
      { specifier: "crate::mod", symbols: ["alpha", "gamma"], line: 1, isRelative: true },
    ]);
    const run = extraction.symbols.find((symbol) => symbol.name === "run")!;
    expect(extraction.edges).toContainEqual({
      fromSymbol: run.id,
      toSymbol: "crate::mod#alpha",
      predicate: "CALLS",
      filePath: "src/multi.rs",
      line: 7,
    });
  });
});

describe("LoaderRegistry review regressions", () => {
  test("trims loader names once and rejects padded duplicates", () => {
    const registry = new LoaderRegistry<string>();
    registry.register({ name: "  spaced  ", extensions: ["md"], parse: () => "spaced" });
    expect(registry.list().map((loader) => loader.name)).toEqual(["spaced"]);
    expect(() =>
      registry.register({ name: "spaced", extensions: ["txt"], parse: () => "other" }),
    ).toThrow(/already registered/);
  });

  test("declines Makefile with text/plain and supports MIME-only code files", async () => {
    const registry = createDefaultLoaderRegistry();
    const plain = registry.resolve("Makefile", "text/plain").map((loader) => loader.name);
    expect(plain).toEqual(["markdown", "fallback-text"]);
    expect(plain).not.toContain("code");
    expect(registry.resolve("Makefile").map((loader) => loader.name)).toEqual(["fallback-text"]);
    expect(registry.resolve("script", "text/typescript").map((loader) => loader.name)).toEqual([
      "code",
      "fallback-text",
    ]);
    const page = await registry.parse({
      input: "export function handler() { return 1; }\n",
      filename: "script",
      mimeType: "text/typescript",
    });
    expect(page.metadata.route).toBe("code");
    expect(page.metadata.language).toBe("typescript");
  });

  test("enforces options.maxBytes for code inputs", async () => {
    const registry = createDefaultLoaderRegistry();
    const page = await registry.parse({
      input: TS_SOURCE,
      filename: "src/a.ts",
      options: { maxBytes: 16 },
    });
    expect(page.byteLength).toBe(new TextEncoder().encode(TS_SOURCE).byteLength);
    expect(page.warnings[0]).toContain("Input truncated from");
    expect(page.warnings[0]).toContain("16 bytes");
  });
});

const TS_UNION_RETURN_SOURCE = [
  "function helper(n: number) { return n; }", // 1
  "export function pipe(): { a: number } | null {", // 2
  "  return helper(1) as { a: number } | null;", // 3
  "}", // 4
  "export function list(): { a: number }[] {", // 5
  "  return [helper(2)] as { a: number }[];", // 6
  "}", // 7
  "export function merge(): { a: number } & Extra {", // 8
  "  return helper(3) as { a: number } & Extra;", // 9
  "}", // 10
].join("\n");

describe("findBodyOpen TypeScript return-type continuations", () => {
  test("union, array and intersection return types locate the real body", () => {
    expect(outline(TS_UNION_RETURN_SOURCE, "src/returns.ts")).toEqual([
      "function:helper:1-1",
      "function:pipe:2-4",
      "function:list:5-7",
      "function:merge:8-10",
    ]);
    const extraction = extractCodeGraph(TS_UNION_RETURN_SOURCE, "src/returns.ts");
    const byName = new Map(extraction.symbols.map((symbol) => [symbol.name, symbol]));
    expect(byName.get("pipe")!.endLine).toBe(4);
    expect(byName.get("list")!.endLine).toBe(7);
    expect(byName.get("merge")!.endLine).toBe(10);
  });

  test("calls inside union/array/intersection bodies are attributed correctly", () => {
    const extraction = extractCodeGraph(TS_UNION_RETURN_SOURCE, "src/returns.ts");
    const byName = new Map(extraction.symbols.map((symbol) => [symbol.name, symbol]));
    const helper = byName.get("helper")!;
    const calls = extraction.edges.filter((edge) => edge.predicate === "CALLS");
    for (const [name, line] of [
      ["pipe", 3],
      ["list", 6],
      ["merge", 9],
    ] as const) {
      expect(calls).toContainEqual({
        fromSymbol: byName.get(name)!.id,
        toSymbol: helper.id,
        predicate: "CALLS",
        filePath: "src/returns.ts",
        line,
      });
    }
    // Each function owns exactly its own call.
    expect(calls.filter((edge) => edge.toSymbol === helper.id).map((edge) => edge.line)).toEqual([3, 6, 9]);
  });

  test("multi-declarator const function expression preserves exact endLine and call attribution", () => {
    const src = [
      "function helper(): number { return 1; }",
      "const a = function () {",
      "  return helper();",
      "}, b = 2;",
    ].join("\n");
    const extraction = extractCodeGraph(src, "src/multi.ts");
    const byName = new Map(extraction.symbols.map((symbol) => [symbol.name, symbol]));
    expect(byName.get("a")!.startLine).toBe(2);
    expect(byName.get("a")!.endLine).toBe(4);
    expect(extraction.edges).toContainEqual({
      fromSymbol: byName.get("a")!.id,
      toSymbol: byName.get("helper")!.id,
      predicate: "CALLS",
      filePath: "src/multi.ts",
      line: 3,
    });
  });
});
