import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WriteGateway, type VectorInput } from "../src/gateway.ts";
import { openDatabase } from "../src/sqlite.ts";
import { readScopeEpochTuple } from "../src/scope-epochs.ts";

const NOW = 1_700_000_000_000;
const SCOPE_A = "scope:p106-17-a";
const SCOPE_B = "scope:p106-17-b";

function vector(
  ownerId: string,
  scopeId: string,
  embedderId: string,
  dim: number,
  seed: number,
): VectorInput {
  const binary = new Uint8Array(Math.ceil(dim / 8));
  const int8 = new Uint8Array(dim);
  const float = new Uint8Array(dim * 4);
  const view = new DataView(float.buffer);
  for (let i = 0; i < dim; i += 1) {
    int8[i] = (seed + i) & 0xff;
    view.setFloat32(i * 4, (seed + i) / 10, true);
  }
  binary[0] = seed & 0xff;
  return {
    ownerType: "evidence",
    ownerId,
    scopeId,
    embedderId,
    dim,
    binary,
    int8,
    float,
  };
}

type ColumnInfo = { name: string; type: string };

interface ResolvedColumns {
  all: ColumnInfo[];
  scope: string;
  gen: string;
  seq: string;
  embedder: string;
  dim: string;
  owner: string;
  operation: string;
  ownerType: string | null;
  coverage: string | null;
}

function resolveColumns(db: ReturnType<typeof openDatabase>): ResolvedColumns {
  const info = db
    .prepare("PRAGMA table_info(vector_change_log)")
    .all<ColumnInfo>()
    .filter((column) => column.name.length > 0);
  if (info.length === 0) {
    throw new Error("vector_change_log table is missing after WriteGateway.initSchema()");
  }
  const names = new Map(info.map((column) => [column.name.toLowerCase(), column.name]));
  const pick = (label: string, candidates: string[]): string => {
    for (const candidate of candidates) {
      const hit = names.get(candidate.toLowerCase());
      if (hit) return hit;
    }
    throw new Error(
      `vector_change_log is missing required ${label} column; found: ${[...names.values()].join(", ")}`,
    );
  };
  return {
    all: info,
    scope: pick("scope", ["scope_id", "scope"]),
    gen: pick("generation", ["gen", "generation", "index_generation", "generation_id"]),
    seq: pick("sequence", ["seq", "sequence", "log_seq"]),
    embedder: pick("embedder", ["embedder_id", "embedder"]),
    dim: pick("dimension", ["dim", "dimension", "vector_dim"]),
    owner: pick("owner", ["owner_id", "owner"]),
    operation: pick("operation", ["operation", "op", "kind", "action"]),
    ownerType: names.get("owner_type") ?? null,
    coverage: names.get("coverage") ?? names.get("covered") ?? names.get("coverage_seq") ?? null,
  };
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function tableCounts(db: ReturnType<typeof openDatabase>): Record<string, number> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all<{ name: string }>();
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table.name)}`)
      .get<{ n: number }>();
    counts[table.name] = Number(row?.n ?? 0);
  }
  return counts;
}

function readPragmaNumber(db: ReturnType<typeof openDatabase>, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get<Record<string, unknown>>();
  if (!row) return 0;
  const direct = row[pragma];
  if (direct !== undefined) return Number(direct);
  const first = Object.values(row)[0];
  return Number(first ?? 0);
}

function rowSignature(rows: Record<string, unknown>[]): string {
  return JSON.stringify(
    rows.map((row) =>
      Object.fromEntries(
        Object.keys(row)
          .sort()
          .map((key) => {
            const value = row[key];
            return [key, typeof value === "bigint" ? `${value.toString()}n` : value];
          }),
      ),
    ),
  );
}

function classifyOperation(value: unknown): "upsert" | "delete" | "other" {
  if (typeof value !== "string") return "other";
  const text = value.toLowerCase();
  if (/(upsert|insert|put|replace|write|add)/u.test(text)) return "upsert";
  if (/(delete|remove|del|evict)/u.test(text)) return "delete";
  return "other";
}

describe("p106-17 vector change log positive control", () => {
  test("second connection observes only committed contiguous reference-only rows while readers write zero rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p106-17-positive-"));
    const dbPath = join(dir, "cortex.db");
    let db1: ReturnType<typeof openDatabase> | undefined;
    let db2: ReturnType<typeof openDatabase> | undefined;
    try {
      db1 = openDatabase(dbPath);
      const gateway = new WriteGateway({ db: db1, now: () => NOW });
      gateway.initSchema();
      const scopePolicy = {
        minDistinctPrincipals: 1,
        minDistinctEvidenceRoots: 1,
        requireHumanApproval: false,
      };
      gateway.insertScope({
        id: SCOPE_A,
        name: "p106-17 scope A",
        kind: "private",
        ...scopePolicy,
        createdAt: NOW,
        createdBy: "human:p106-17",
      });
      gateway.insertScope({
        id: SCOPE_B,
        name: "p106-17 scope B",
        kind: "private",
        ...scopePolicy,
        createdAt: NOW,
        createdBy: "human:p106-17",
      });

      // Open the independent second SQLite connection before any vector write.
      db2 = openDatabase(dbPath);
      const table = db2
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vector_change_log'")
        .get<{ name: string }>();
      expect(table?.name).toBe("vector_change_log");

      const cols = resolveColumns(db2);
      const countLog = () =>
        Number(
          db2!
            .prepare("SELECT COUNT(*) AS n FROM vector_change_log")
            .get<{ n: number }>()?.n ?? 0,
        );

      // Reference-only schema: no payload/BLOB columns may exist.
      for (const column of cols.all) {
        expect(column.type.toUpperCase()).not.toContain("BLOB");
        expect(column.name.toLowerCase()).not.toMatch(
          /^(binary|int8|float|float32|embedding|payload|vector_bytes|binary_blob|int8_blob|float_blob)$/u,
        );
      }
      expect(countLog()).toBe(0);

      // 1) A governed upsert commits inside connection 1; connection 2 sees nothing
      //    while the transaction is open and exactly one row after commit.
      gateway.transaction(() => {
        gateway.insertVector(vector("ev_alpha", SCOPE_A, "det-embed-a", 8, 1));
        expect(countLog()).toBe(0);
      });
      expect(countLog()).toBe(1);

      // 2) A governed delete appends a reference-only row carrying the deleted
      //    vector's preserved scope/embedder/dim stamps.
      gateway.deleteVector("ev_alpha");
      expect(countLog()).toBe(2);

      // 3) A committed outer transaction with a nested rolled-back savepoint
      //    exposes only the outer beta write in the other scope.
      gateway.transaction(() => {
        gateway.insertVector(vector("ev_beta", SCOPE_B, "det-embed-b", 16, 5));
        expect(() =>
          gateway.transaction(() => {
            gateway.insertVector(vector("ev_gamma_rolled_back", SCOPE_B, "det-embed-b", 16, 9));
            throw new Error("nested savepoint rollback");
          }),
        ).toThrow("nested savepoint rollback");
      });
      expect(countLog()).toBe(3);

      // 4) A fully rolled-back governed write leaves no visible delta.
      expect(() =>
        gateway.transaction(() => {
          gateway.insertVector(vector("ev_delta_rolled_back", SCOPE_A, "det-embed-a", 8, 13));
          throw new Error("transaction rollback");
        }),
      ).toThrow("transaction rollback");
      expect(countLog()).toBe(3);

      // 5) Finish with a delete in scope B and an upsert in scope A.
      gateway.deleteVector("ev_beta");
      gateway.insertVector(vector("ev_epsilon", SCOPE_A, "det-embed-a", 8, 17));
      expect(countLog()).toBe(5);

      const rawRows = db2
        .prepare("SELECT * FROM vector_change_log")
        .all<Record<string, unknown>>();
      expect(rawRows).toHaveLength(5);

      // Every stored value must be reference-only metadata, never payload bytes.
      for (const row of rawRows) {
        for (const value of Object.values(row)) {
          expect(value instanceof Uint8Array).toBe(false);
          expect(value instanceof ArrayBuffer).toBe(false);
          expect(
            typeof value === "string" ||
              typeof value === "number" ||
              typeof value === "bigint" ||
              value === null,
          ).toBe(true);
        }
      }

      interface ObservedRow {
        scope: string;
        gen: unknown;
        seq: number;
        owner: string;
        operation: "upsert" | "delete" | "other";
        embedder: string;
        dim: number;
        ownerType: unknown;
        coverage: unknown;
      }
      const observed: ObservedRow[] = rawRows.map((row) => ({
        scope: String(row[cols.scope]),
        gen: row[cols.gen],
        seq: Number(row[cols.seq]),
        owner: String(row[cols.owner]),
        operation: classifyOperation(row[cols.operation]),
        embedder: String(row[cols.embedder]),
        dim: Number(row[cols.dim]),
        ownerType: cols.ownerType ? row[cols.ownerType] : null,
        coverage: cols.coverage ? row[cols.coverage] : null,
      }));

      const expected = [
        { scope: SCOPE_A, seq: 1, owner: "ev_alpha", operation: "upsert", embedder: "det-embed-a", dim: 8 },
        { scope: SCOPE_A, seq: 2, owner: "ev_alpha", operation: "delete", embedder: "det-embed-a", dim: 8 },
        { scope: SCOPE_A, seq: 3, owner: "ev_epsilon", operation: "upsert", embedder: "det-embed-a", dim: 8 },
        { scope: SCOPE_B, seq: 1, owner: "ev_beta", operation: "upsert", embedder: "det-embed-b", dim: 16 },
        { scope: SCOPE_B, seq: 2, owner: "ev_beta", operation: "delete", embedder: "det-embed-b", dim: 16 },
      ];

      // Valid scope/gen/seq/embedder/dim stamps and contiguous per-scope sequences.
      for (const [scopeId, expectedScopeRows] of [
        [SCOPE_A, expected.filter((row) => row.scope === SCOPE_A)],
        [SCOPE_B, expected.filter((row) => row.scope === SCOPE_B)],
      ] as const) {
        const rows = observed.filter((row) => row.scope === scopeId);
        rows.sort((a, b) => a.seq - b.seq);
        expect(rows.map((row) => row.seq)).toEqual(
          expectedScopeRows.map((_, index) => index + 1),
        );
        expect(rows.map((row) => row.owner)).toEqual(expectedScopeRows.map((row) => row.owner));
        expect(rows.map((row) => row.operation)).toEqual(
          expectedScopeRows.map((row) => row.operation) as Array<
            "other" | "delete" | "upsert"
          >,
        );
        expect(rows.map((row) => row.embedder)).toEqual(
          expectedScopeRows.map((row) => row.embedder),
        );
        expect(rows.map((row) => row.dim)).toEqual(expectedScopeRows.map((row) => row.dim));

        const generations = new Set(rows.map((row) => String(row.gen)));
        expect(generations.size).toBe(1);
        const gen = rows[0]?.gen;
        if (typeof gen === "number") {
          expect(Number.isInteger(gen) && gen >= 0).toBe(true);
        } else {
          expect(typeof gen).toBe("string");
          expect(String(gen).length).toBeGreaterThan(0);
        }
        for (const row of rows) {
          if (row.ownerType !== null) expect(String(row.ownerType)).toBe("evidence");
          if (row.coverage !== null && row.coverage !== undefined) {
            const validCoverage =
              (typeof row.coverage === "number" &&
                Number.isInteger(row.coverage) &&
                row.coverage >= 0) ||
              (typeof row.coverage === "string" && row.coverage.length > 0);
            expect(validCoverage).toBe(true);
          }
        }
      }

      // Reader path on connection 2: repeated reads must write zero rows and
      // occupy no durable cursor anywhere in the database.
      const beforeRows = db2
        .prepare("SELECT * FROM vector_change_log")
        .all<Record<string, unknown>>();
      const beforeCounts = tableCounts(db2);
      const beforeDataVersion = readPragmaNumber(db2, "data_version");

      const readerGateway = new WriteGateway({ db: db2, now: () => NOW });
      const logRead1 = readerGateway.all<Record<string, unknown>>(
        "SELECT * FROM vector_change_log",
      );
      const logRead2 = db2
        .prepare("SELECT * FROM vector_change_log ORDER BY rowid")
        .all<Record<string, unknown>>();
      const vectorRead = readerGateway.all<{ owner_id: string }>(
        "SELECT owner_id FROM vectors WHERE scope_id = ? ORDER BY owner_id",
        [SCOPE_A],
      );
      const epochTuple = readScopeEpochTuple(db2, SCOPE_A, ["vectors"]);

      expect(logRead1).toHaveLength(5);
      expect(logRead2).toHaveLength(5);
      expect(vectorRead.map((row) => row.owner_id)).toEqual(["ev_epsilon"]);
      expect(typeof epochTuple === "string" || epochTuple === null).toBe(true);

      const afterRows = db2
        .prepare("SELECT * FROM vector_change_log")
        .all<Record<string, unknown>>();
      expect(rowSignature(afterRows)).toBe(rowSignature(beforeRows));
      expect(tableCounts(db2)).toEqual(beforeCounts);
      expect(readPragmaNumber(db2, "data_version")).toBe(beforeDataVersion);
    } finally {
      try {
        db2?.close();
      } finally {
        try {
          db1?.close();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  });
});
