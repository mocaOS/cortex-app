/**
 * Movement-stable multi-language code graph v2.
 *
 * Pins:
 * 1. qualified symbol ids derive only from
 *    `(normalizedRelPath, enclosingNamespaceOrClass, kind, name, overloadOrdinal)`;
 * 2. TS/JS/Python/Go/Rust extraction with aliased/relative/package/use imports;
 * 3. comments and string literals never produce phantom symbols or call edges;
 * 4. resolved CALLS only when uniquely bound (local/class/receiver/import) and
 *    shadowed/dynamic/multi-target calls stay `ambiguous_candidate`;
 * 5. exact verbatim quote spans + 1-based locators on every symbol/import/edge;
 * 6. bounded reverse CALLS/IMPORTS impact neighborhood + governance decisions.
 */

import { describe, expect, test } from "bun:test";

import {
  CODE_GRAPH_V2_SCHEMA,
  computeStableSymbolId,
  computeSymbolImpactNeighborhood,
  extractCodeGraphV2,
  sliceLocator,
  type StableCodeEdge,
  type StableCodeGraphExtraction,
} from "../src/p67-code-graph-v2.ts";

function assertLocators(graph: StableCodeGraphExtraction, source: string): void {
  const normalized = source.replace(/\r\n?/g, "\n");
  for (const symbol of graph.symbols) {
    expect(symbol.quote).toBe(sliceLocator(normalized, symbol.locator));
    expect(symbol.startLine).toBe(symbol.locator.startLine);
    expect(symbol.endLine).toBe(symbol.locator.endLine);
    expect(symbol.startCol).toBe(symbol.locator.startCol);
    expect(symbol.endCol).toBe(symbol.locator.endCol);
    expect(symbol.startLine).toBeGreaterThanOrEqual(1);
    expect(symbol.startCol).toBeGreaterThanOrEqual(1);
    expect(symbol.endCol).toBeGreaterThanOrEqual(1);
    expect(symbol.endLine).toBeGreaterThanOrEqual(symbol.startLine);
  }
  for (const entry of graph.imports) {
    expect(entry.quote).toBe(sliceLocator(normalized, entry.locator));
    expect(entry.startLine).toBe(entry.locator.startLine);
    expect(entry.endLine).toBe(entry.locator.endLine);
    expect(entry.startCol).toBe(entry.locator.startCol);
    expect(entry.endCol).toBe(entry.locator.endCol);
  }
  for (const edge of graph.edges) {
    expect(edge.quote).toBe(sliceLocator(normalized, edge.locator));
    expect(edge.startLine).toBe(edge.locator.startLine);
    expect(edge.endLine).toBe(edge.locator.endLine);
    expect(edge.startCol).toBe(edge.locator.startCol);
    expect(edge.endCol).toBe(edge.locator.endCol);
  }
}

function calls(graph: StableCodeGraphExtraction): StableCodeEdge[] {
  return graph.edges.filter((edge) => edge.predicate === "CALLS");
}

function resolvedCalls(graph: StableCodeGraphExtraction): StableCodeEdge[] {
  return calls(graph).filter((edge) => edge.status === "resolved");
}

function ambiguousCalls(graph: StableCodeGraphExtraction): StableCodeEdge[] {
  return calls(graph).filter((edge) => edge.status === "ambiguous_candidate");
}

const TS_SOURCE = [
  'import { helper, foo as bar } from "./dep";', // 1
  "// bar(); ghost();", // 2
  "/* class Phantom { run() {} } */", // 3
  "export class Service {", // 4
  "  run(value: number): number {", // 5
  "    return this.load(value);", // 6
  "  }", // 7
  "  load(value: number): number {", // 8
  "    return helper(value);", // 9
  "  }", // 10
  "}", // 11
  "export class A {", // 12
  "  run(): number {", // 13
  "    return 1;", // 14
  "  }", // 15
  "}", // 16
  "export class B {", // 17
  "  run(): number {", // 18
  "    return 2;", // 19
  "  }", // 20
  "}", // 21
  "export function compute(input: string): number {", // 22
  '  const text = "bar() ghost()";', // 23
  "  const svc = new Service();", // 24
  "  return bar(svc.run()) + helper(input.length);", // 25
  "}", // 26
  "export function shadow(helper: (x: number) => number): number {", // 27
  "  return helper(1);", // 28
  "}", // 29
  "export function invoke(worker: { run(): number }): number {", // 30
  "  return worker.run();", // 31
  "}", // 32
  "",
].join("\n");

const PY_SOURCE = [
  "from .config import parse as parse_doc", // 1
  "import pathlib as pl", // 2
  "# parse_doc(\"ghost\")", // 3
  "class Loader:", // 4
  "    def load(self, text):", // 5
  '        """parse_doc(text) ghost()"""', // 6
  "        doc = self.clean(text)", // 7
  "        return parse_doc(doc)", // 8
  "    def clean(self, text):", // 9
  "        return text.strip()", // 10
  "", // 11
  "def invoke(worker, parse_doc):", // 12
  "    data = pl.Path(\"x\")", // 13
  "    return worker.run() + parse_doc(data)", // 14
  "",
].join("\n");

const GO_SOURCE = [
  "package main", // 1
  "", // 2
  "import (", // 3
  '    "fmt"', // 4
  '    cfg "example.com/config"', // 5
  ")", // 6
  "", // 7
  "// fmt.Println(\"ghost\")", // 8
  "type Server struct {", // 9
  "    Name string", // 10
  "}", // 11
  "", // 12
  "func NewServer(name string) *Server {", // 13
  "    return &Server{Name: name}", // 14
  "}", // 15
  "", // 16
  "func (s *Server) Start() error {", // 17
  '    raw := `fmt.Println("ghost")`', // 18
  "    fmt.Println(s.Name)", // 19
  "    s.Helper()", // 20
  "    return cfg.Load(s.Name + raw)", // 21
  "}", // 22
  "", // 23
  "func (s *Server) Helper() {}", // 24
  "",
].join("\n");

const RUST_SOURCE = [
  "use crate::config::{load_config, Settings};", // 1
  "use a::b::c;", // 2
  "use a::b::d as dd;", // 3
  "// load_config(\"ghost\");", // 4
  "pub struct Server {", // 5
  "    name: String,", // 6
  "}", // 7
  "pub trait Handler {", // 8
  "    fn handle(&self, req: &str) -> bool;", // 9
  "}", // 10
  "impl Server {", // 11
  "    pub fn new(name: String) -> Self {", // 12
  "        Self { name }", // 13
  "    }", // 14
  "    fn start(&self) -> bool {", // 15
  '        let raw = r#"load_config(ghost())"#;', // 16
  "        let server = Server::new(self.name.clone());", // 17
  "        load_config(&self.name) && c() && dd() && server.start()", // 18
  "    }", // 19
  "}", // 20
  "",
].join("\n");

describe("p67 code graph v2 — movement-stable symbol ids", () => {
  test("computeStableSymbolId uses qualified tuple only and normalizes paths", () => {
    const base = {
      normalizedRelPath: "./src//app.ts",
      enclosingNamespaceOrClass: "Service",
      symbolKind: "method" as const,
      symbolName: "run",
      overloadOrdinal: 0,
    };
    const id = computeStableSymbolId(base);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(computeStableSymbolId({ ...base, normalizedRelPath: "src/app.ts" })).toBe(id);
    expect(computeStableSymbolId("src\\app.ts", "Service", "method", "run", 0)).toBe(id);
    expect(computeStableSymbolId({ ...base, enclosingNamespaceOrClass: "Worker" })).not.toBe(id);
    expect(computeStableSymbolId({ ...base, symbolKind: "function" })).not.toBe(id);
    expect(computeStableSymbolId({ ...base, symbolName: "load" })).not.toBe(id);
    expect(computeStableSymbolId({ ...base, overloadOrdinal: 1 })).not.toBe(id);
  });

  test("blank lines, comments and moving declarations preserve ids byte-for-byte", () => {
    const before = [
      "export function alpha(): number {",
      "  return beta();",
      "}",
      "export function beta(): number {",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    const after = [
      "// new header comment",
      "",
      "export function beta(): number {",
      "  return 1;",
      "}",
      "",
      "/* moved below */",
      "export function alpha(): number {",
      "",
      "  return beta();",
      "}",
      "",
    ].join("\n");
    const left = extractCodeGraphV2(before, "./src/stable.ts");
    const right = extractCodeGraphV2(after, "src//stable.ts");
    expect(left.symbols).toHaveLength(2);
    for (const symbol of left.symbols) {
      const moved = right.symbols.find((candidate) => candidate.qualifiedName === symbol.qualifiedName);
      expect(moved?.id).toBe(symbol.id);
      expect(moved?.startLine).not.toBe(symbol.startLine);
    }
    expect(left.edges.filter((edge) => edge.predicate === "CALLS")[0]!.toSymbol).toBe(
      left.symbols.find((symbol) => symbol.name === "beta")!.id,
    );
    expect(right.edges.filter((edge) => edge.predicate === "CALLS")[0]!.toSymbol).toBe(
      right.symbols.find((symbol) => symbol.name === "beta")!.id,
    );
  });

  test("duplicate names in one scope get distinct overload ordinals and ids", () => {
    const source = [
      "export function parse(x: string): string;",
      "export function parse(x: number): number;",
      "export function parse(x: string | number): string | number {",
      "  return x;",
      "}",
      "export function call(): unknown { return parse(1); }",
      "",
    ].join("\n");
    const graph = extractCodeGraphV2(source, "src/overload.ts");
    const overloads = graph.symbols.filter((symbol) => symbol.name === "parse");
    expect(overloads.map((symbol) => symbol.overloadOrdinal)).toEqual([0, 1, 2]);
    expect(new Set(overloads.map((symbol) => symbol.id)).size).toBe(3);
    const edge = calls(graph).find((entry) => entry.quote === "parse(1)")!;
    expect(edge.status).toBe("ambiguous_candidate");
    expect(edge.resolutionReason).toBe("multi_target");
  });
});

describe("p67 code graph v2 — TypeScript / JavaScript", () => {
  test("resolves aliased/relative imports, class receivers and shadows", () => {
    const graph = extractCodeGraphV2(TS_SOURCE, "./src/app.ts");
    expect(graph.schema).toBe(CODE_GRAPH_V2_SCHEMA);
    expect(graph.normalizedRelPath).toBe("src/app.ts");
    expect(graph.symbols.map((symbol) => `${symbol.kind}:${symbol.qualifiedName}`)).toContain(
      "method:Service.run",
    );
    expect(graph.symbols.some((symbol) => symbol.name === "ghost" || symbol.name === "Phantom")).toBe(false);

    expect(graph.imports).toHaveLength(1);
    expect(graph.imports[0]!.specifier).toBe("./dep");
    expect(graph.imports[0]!.moduleKey).toBe("src/dep.ts");
    expect(graph.imports[0]!.isRelative).toBe(true);
    expect(graph.imports[0]!.bindings).toEqual([
      { importedName: "helper", localName: "helper" },
      { importedName: "foo", localName: "bar" },
    ]);
    const imports = graph.edges.filter((edge) => edge.predicate === "IMPORTS");
    expect(imports.map((edge) => edge.toSymbol).sort()).toEqual([
      "import:src/dep.ts#foo",
      "import:src/dep.ts#helper",
    ]);

    const resolved = resolvedCalls(graph);
    const byQuote = new Map(resolved.map((edge) => [edge.quote, edge]));
    expect(byQuote.get("this.load(value)")?.toSymbol).toBe(
      graph.symbols.find((symbol) => symbol.qualifiedName === "Service.load")!.id,
    );
    expect(byQuote.get("this.load(value)")?.resolutionReason).toBe("class_scope");
    expect(byQuote.get("helper(value)")?.toSymbol).toBe("import:src/dep.ts#helper");
    expect(byQuote.get("bar(svc.run())")?.toSymbol).toBe("import:src/dep.ts#foo");
    expect(byQuote.get("bar(svc.run())")?.resolutionReason).toBe("aliased_import");
    expect(byQuote.get("svc.run()")?.toSymbol).toBe(
      graph.symbols.find((symbol) => symbol.qualifiedName === "Service.run")!.id,
    );
    expect(byQuote.get("svc.run()")?.resolutionReason).toBe("receiver_scope");
    expect(byQuote.get("Service()")?.toSymbol).toBe(
      graph.symbols.find((symbol) => symbol.qualifiedName === "Service")!.id,
    );
    expect(byQuote.get("helper(input.length)")?.toSymbol).toBe("import:src/dep.ts#helper");
    expect(resolved.some((edge) => edge.quote.includes("ghost"))).toBe(false);
    expect(calls(graph).some((edge) => edge.quote.includes("ghost"))).toBe(false);

    const shadowed = calls(graph).find((edge) => edge.quote === "helper(1)")!;
    expect(shadowed.status).toBe("ambiguous_candidate");
    expect(shadowed.resolutionReason).toBe("shadowed_local");
    expect(shadowed.candidateIds).toContain("import:src/dep.ts#helper");

    const dynamic = calls(graph).find((edge) => edge.quote === "worker.run()")!;
    expect(dynamic.status).toBe("ambiguous_candidate");
    expect(dynamic.resolutionReason).toBe("dynamic_receiver");
    expect(dynamic.candidateIds).toContain(
      graph.symbols.find((symbol) => symbol.qualifiedName === "A.run")!.id,
    );
    expect(dynamic.candidateIds).toContain(
      graph.symbols.find((symbol) => symbol.qualifiedName === "B.run")!.id,
    );

    const goldResolved = new Set([
      "this.load(value)",
      "helper(value)",
      "bar(svc.run())",
      "Service()",
      "svc.run()",
      "helper(input.length)",
    ]);
    expect(
      resolved.filter((edge) => goldResolved.has(edge.quote)).length / resolved.length,
    ).toBeGreaterThanOrEqual(0.95);
    assertLocators(graph, TS_SOURCE);
  });

  test("JavaScript extension resolves relative modules and JS aliases", () => {
    const source = [
      'import { ping as pong } from "../lib/net";',
      "export function caller() {",
      "  return pong();",
      "}",
      "",
    ].join("\n");
    const graph = extractCodeGraphV2(source, "web/src/app.js");
    expect(graph.language).toBe("javascript");
    expect(graph.imports[0]!.moduleKey).toBe("web/lib/net.js");
    const call = resolvedCalls(graph)[0]!;
    expect(call.resolutionReason).toBe("aliased_import");
    expect(call.toSymbol).toBe("import:web/lib/net.js#ping");
    assertLocators(graph, source);
  });

  test("same local name imported from two modules stays ambiguous", () => {
    const source = [
      'import { parse } from "./a";',
      'import { parse } from "./b";',
      "export function go(): unknown { return parse(); }",
      "",
    ].join("\n");
    const graph = extractCodeGraphV2(source, "src/dual.ts");
    const call = ambiguousCalls(graph).find((edge) => edge.quote === "parse()")!;
    expect(call.resolutionReason).toBe("multi_target");
    expect(call.candidateIds).toEqual(["import:src/a.ts#parse", "import:src/b.ts#parse"]);
    expect(resolvedCalls(graph).some((edge) => edge.quote === "parse()")).toBe(false);
  });
});

describe("p67 code graph v2 — Python, Go and Rust", () => {
  test("Python aliases, relative imports, self receivers, docstrings and shadowing", () => {
    const graph = extractCodeGraphV2(PY_SOURCE, "src/app.py");
    expect(graph.imports.map((entry) => [entry.specifier, entry.moduleKey, entry.isRelative])).toEqual([
      [".config", "src/config.py", true],
      ["pathlib", "pathlib", false],
    ]);
    expect(graph.imports[0]!.bindings).toEqual([{ importedName: "parse", localName: "parse_doc" }]);
    const resolved = resolvedCalls(graph);
    const selfCall = resolved.find((edge) => edge.quote === "self.clean(text)")!;
    expect(selfCall.status).toBe("resolved");
    expect(selfCall.resolutionReason).toBe("class_scope");
    expect(selfCall.toSymbol).toBe(graph.symbols.find((symbol) => symbol.qualifiedName === "Loader.clean")!.id);
    const parsed = resolved.find((edge) => edge.quote === "parse_doc(doc)")!;
    expect(parsed.resolutionReason).toBe("aliased_import");
    expect(parsed.toSymbol).toBe("import:src/config.py#parse");
    const path = resolved.find((edge) => edge.quote === 'pl.Path("x")')!;
    expect(path.resolutionReason).toBe("imported_namespace_member");
    expect(path.toSymbol).toBe("import:pathlib#Path");
    expect(resolved.some((edge) => edge.quote.includes("ghost"))).toBe(false);
    expect(calls(graph).some((edge) => edge.quote.includes("ghost"))).toBe(false);

    const shadowed = calls(graph).find((edge) => edge.quote.includes('parse_doc("y")') || edge.quote.startsWith("parse_doc(data)"))!;
    expect(shadowed.status).toBe("ambiguous_candidate");
    expect(shadowed.resolutionReason).toBe("shadowed_local");
    expect(shadowed.candidateIds).toContain("import:src/config.py#parse");

    const dynamic = calls(graph).find((edge) => edge.quote === "worker.run()")!;
    expect(dynamic.status).toBe("ambiguous_candidate");
    expect(dynamic.resolutionReason).toBe("dynamic_receiver");
    assertLocators(graph, PY_SOURCE);
  });

  test("Python parent-relative import resolution", () => {
    const source = "from ..pkg import util as u\n\ndef go():\n    return u()\n";
    const graph = extractCodeGraphV2(source, "src/sub/app.py");
    expect(graph.imports[0]!.moduleKey).toBe("src/pkg.py");
    expect(resolvedCalls(graph)[0]!.toSymbol).toBe("import:src/pkg.py#util");
  });

  test("Go package imports, receiver methods and raw string masking", () => {
    const graph = extractCodeGraphV2(GO_SOURCE, "service/main.go");
    expect(graph.imports.map((entry) => [entry.specifier, entry.moduleKey])).toEqual([
      ["fmt", "fmt"],
      ["example.com/config", "example.com/config"],
    ]);
    expect(graph.imports[1]!.bindings).toEqual([
      { importedName: "*", localName: "cfg", isNamespace: true },
    ]);
    const resolved = resolvedCalls(graph);
    expect(resolved.find((edge) => edge.quote === "fmt.Println(s.Name)")?.toSymbol).toBe("import:fmt#Println");
    expect(resolved.find((edge) => edge.quote === "s.Helper()")?.resolutionReason).toBe("receiver_scope");
    expect(resolved.find((edge) => edge.quote === "s.Helper()")?.toSymbol).toBe(
      graph.symbols.find((symbol) => symbol.qualifiedName === "Server.Helper")!.id,
    );
    expect(resolved.find((edge) => edge.quote.startsWith("cfg.Load("))?.toSymbol).toBe(
      "import:example.com/config#Load",
    );
    expect(calls(graph).some((edge) => edge.quote.includes("ghost"))).toBe(false);
    expect(graph.symbols.find((symbol) => symbol.name === "Start")?.kind).toBe("method");
    expect(graph.symbols.find((symbol) => symbol.name === "Start")?.enclosingNamespaceOrClass).toBe("Server");
    assertLocators(graph, GO_SOURCE);
  });

  test("Rust use aliases/groups, impl receivers and raw string masking", () => {
    const graph = extractCodeGraphV2(RUST_SOURCE, "src/lib.rs");
    expect(graph.imports.map((entry) => [entry.moduleKey, entry.isRelative])).toEqual([
      ["src/config.rs", true],
      ["a::b", false],
      ["a::b", false],
    ]);
    const resolved = resolvedCalls(graph);
    expect(resolved.find((edge) => edge.quote === "load_config(&self.name)")?.toSymbol).toBe(
      "import:src/config.rs#load_config",
    );
    expect(resolved.find((edge) => edge.quote === "c()")?.toSymbol).toBe("import:a::b#c");
    expect(resolved.find((edge) => edge.quote === "dd()")?.resolutionReason).toBe("aliased_import");
    expect(resolved.find((edge) => edge.quote === "dd()")?.toSymbol).toBe("import:a::b#d");
    expect(resolved.find((edge) => edge.quote.startsWith("Server::new("))?.resolutionReason).toBe("class_scope");
    expect(resolved.find((edge) => edge.quote.startsWith("Server::new("))?.toSymbol).toBe(
      graph.symbols.find((symbol) => symbol.qualifiedName === "Server.new")!.id,
    );
    expect(resolved.find((edge) => edge.quote === "server.start()")?.resolutionReason).toBe("receiver_scope");
    expect(resolved.find((edge) => edge.quote === "server.start()")?.toSymbol).toBe(
      graph.symbols.find((symbol) => symbol.qualifiedName === "Server.start")!.id,
    );
    expect(calls(graph).some((edge) => edge.quote.includes("ghost"))).toBe(false);
    expect(graph.symbols.find((symbol) => symbol.qualifiedName === "Server.start")?.kind).toBe("method");
    assertLocators(graph, RUST_SOURCE);
  });
});

describe("p67 code graph v2 — symbol impact neighborhood", () => {
  const lib = [
    "export function helper(x: number): number {",
    "  return x + 1;",
    "}",
    "export function compute(x: number): number {",
    "  return helper(x);",
    "}",
    "export function unused(): number { return 0; }",
    "",
  ].join("\n");
  const app = [
    'import { compute as calc } from "./lib";',
    "export function run(x: number): number {",
    "  return calc(x);",
    "}",
    "export function dynamic(worker: { compute(x: number): number }): number {",
    "  return worker.compute(1);",
    "}",
    "",
  ].join("\n");
  const main = [
    'import { run } from "./app";',
    "export function main(): number {",
    "  return run(1);",
    "}",
    "",
  ].join("\n");

  test("reverse CALLS and IMPORTS traverse bounded hops and join explicit decisions", () => {
    const gl = extractCodeGraphV2(lib, "src/lib.ts");
    const ga = extractCodeGraphV2(app, "src/app.ts");
    const gm = extractCodeGraphV2(main, "src/main.ts");
    const helper = gl.symbols.find((symbol) => symbol.name === "helper")!;
    const compute = gl.symbols.find((symbol) => symbol.name === "compute")!;
    const run = ga.symbols.find((symbol) => symbol.name === "run")!;
    const dynamic = ga.symbols.find((symbol) => symbol.name === "dynamic")!;
    const unused = gl.symbols.find((symbol) => symbol.name === "unused")!;

    const neighborhood = computeSymbolImpactNeighborhood({
      symbolId: helper.id,
      graphs: [gl, ga, gm],
      maxHops: 3,
      decisions: [
        { decisionId: "dec-helper", symbolId: `code:symbol:${helper.id}`, predicate: "governed_by" },
        { decisionId: "dec-compute", symbolId: compute.id, predicate: "governed_by" },
        { decisionId: "dec-run", symbolId: run.id },
        { decisionId: "dec-unused", symbolId: unused.id },
      ],
    });

    expect(neighborhood.rootSymbolId).toBe(helper.id);
    expect(neighborhood.maxHops).toBe(3);
    expect(neighborhood.hopsReached).toBe(3);
    const impactedNames = neighborhood.impactedSymbolIds.map(
      (id) => [gl, ga, gm].flatMap((graph) => graph.symbols).find((symbol) => symbol.id === id)?.qualifiedName,
    );
    expect(impactedNames).toContain("compute");
    expect(impactedNames).toContain("run");
    expect(impactedNames).toContain("main");
    expect(neighborhood.impactedSymbolIds).not.toContain(dynamic.id);
    expect(neighborhood.files).toEqual(["src/app.ts", "src/lib.ts", "src/main.ts"]);
    expect(neighborhood.decisions.map((entry) => entry.decisionId)).toEqual([
      "dec-helper",
      "dec-compute",
      "dec-run",
    ]);
    expect(neighborhood.decisions.find((entry) => entry.decisionId === "dec-run")?.hop).toBe(2);
    expect(neighborhood.edges.some((edge) => edge.predicate === "CALLS")).toBe(true);
    expect(neighborhood.edges.some((edge) => edge.predicate === "IMPORTS")).toBe(true);

    const oneHop = computeSymbolImpactNeighborhood(helper.id, [gl, ga, gm], [], 1);
    expect(oneHop.maxHops).toBe(1);
    expect(
      oneHop.impactedSymbolIds.map(
        (id) => [gl, ga, gm].flatMap((graph) => graph.symbols).find((symbol) => symbol.id === id)?.qualifiedName,
      ),
    ).toEqual(["compute"]);
    expect(oneHop.decisions).toHaveLength(0);

    const zeroHop = computeSymbolImpactNeighborhood({
      symbolId: helper.id,
      graphs: [gl, ga, gm],
      maxHops: 0,
      decisions: [{ decisionId: "dec-helper", symbolId: helper.id }],
    });
    expect(zeroHop.hopsReached).toBe(0);
    expect(zeroHop.impactedSymbolIds).toEqual([]);
    expect(zeroHop.decisions.map((entry) => entry.decisionId)).toEqual(["dec-helper"]);
    expect(computeSymbolImpactNeighborhood({
      symbolId: helper.id,
      graphs: [gl, ga, gm],
      maxHops: 3,
    })).toEqual(computeSymbolImpactNeighborhood({
      symbolId: helper.id,
      graphs: [gl, ga, gm],
      maxHops: 3,
    }));
  });
});
