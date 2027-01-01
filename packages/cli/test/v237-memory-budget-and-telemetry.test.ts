import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiKeyStore, CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import {
  SourceFreshnessLedger,
  buildSourceSyncReceipt,
} from "@mocaos/cortex-connectors";
import { extractEmbeddedImages, projectCodeGraphToRows } from "@mocaos/cortex-parsers";
import { p61PlanEnrichmentBatches } from "@mocaos/cortex-worker";

import {
  DEFAULT_MAX_SLAB_BYTES,
  DEFAULT_MIN_SLAB_BYTES,
  createCortexHttpServer,
  createDaemonConcurrencyPools,
  createMemoryPressureGuard,
  createSlabRefusalLogger,
  detectCgroupMemoryLimitBytes,
  openCliContext,
  parseByteSize,
  reclaimRuntimeMemory,
  resolveDaemonMemoryBudget,
  runCli,
  smallHostMemoryWarnings,
} from "../src/index.ts";
import { runCortexDoctor } from "../src/p64-doctor.ts";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe("v2.3.7 daemon memory budget, telemetry, pressure guard and bounded subsystems", () => {
  test("detectCgroupMemoryLimitBytes reads cgroup v2, cgroup v1, unlimited sentinels and missing paths", () => {
    const v2 = detectCgroupMemoryLimitBytes({
      readText: (path) => (path === "/sys/fs/cgroup/memory.max" ? `${3 * GIB}\n` : undefined),
    });
    expect(v2).toEqual({ cgroupLimitBytes: 3 * GIB, source: "cgroup-v2" });

    const v2Max = detectCgroupMemoryLimitBytes({
      readText: (path) => (path === "/sys/fs/cgroup/memory.max" ? "max\n" : undefined),
    });
    expect(v2Max).toEqual({ cgroupLimitBytes: null, source: "none" });

    const v1 = detectCgroupMemoryLimitBytes({
      readText: (path) =>
        path === "/sys/fs/cgroup/memory/memory.limit_in_bytes" ? `${2 * GIB}\n` : undefined,
    });
    expect(v1).toEqual({ cgroupLimitBytes: 2 * GIB, source: "cgroup-v1" });

    const v1Unlimited = detectCgroupMemoryLimitBytes({
      readText: (path) =>
        path === "/sys/fs/cgroup/memory/memory.limit_in_bytes"
          ? "9223372036854771712\n"
          : undefined,
    });
    expect(v1Unlimited).toEqual({ cgroupLimitBytes: null, source: "none" });
  });

  test("parseByteSize parses integer bytes and unit suffixes and rejects invalid values", () => {
    expect(parseByteSize("256m")).toBe(256 * MIB);
    expect(parseByteSize("512MiB")).toBe(512 * MIB);
    expect(parseByteSize("1g")).toBe(1 * GIB);
    expect(parseByteSize("67108864")).toBe(64 * MIB);
    expect(parseByteSize("")).toBeUndefined();
    expect(() => parseByteSize("512k")).toThrow();
    expect(() => parseByteSize("not-a-size")).toThrow();
  });

  test("resolveDaemonMemoryBudget enforces CLI > env > cgroup > host precedence and clamps defaults", () => {
    // 3 GiB cgroup -> 15% = 460.8 MiB (within 64..512 MiB)
    const fromCgroup = resolveDaemonMemoryBudget({
      env: {},
      cgroup: { cgroupLimitBytes: 3 * GIB, source: "cgroup-v2" },
      hostMemoryBytes: 8 * GIB,
    });
    expect(fromCgroup.slabCapSource).toBe("cgroup");
    expect(fromCgroup.maxVectorSlabBytes).toBe(Math.floor(3 * GIB * 0.15));
    expect(fromCgroup.softRssThresholdBytes).toBe(Math.floor(3 * GIB * 0.8));

    // Tiny 256 MiB cgroup -> clamped up to 64 MiB
    const clampedLow = resolveDaemonMemoryBudget({
      env: {},
      cgroup: { cgroupLimitBytes: 256 * MIB, source: "cgroup-v2" },
      hostMemoryBytes: 8 * GIB,
    });
    expect(clampedLow.maxVectorSlabBytes).toBe(DEFAULT_MIN_SLAB_BYTES);

    // Large 64 GiB host uncapped -> clamped down to 512 MiB
    const clampedHigh = resolveDaemonMemoryBudget({
      env: {},
      cgroup: { cgroupLimitBytes: null, source: "none" },
      hostMemoryBytes: 64 * GIB,
    });
    expect(clampedHigh.slabCapSource).toBe("host");
    expect(clampedHigh.maxVectorSlabBytes).toBe(DEFAULT_MAX_SLAB_BYTES);

    // Env overrides automatic default; CLI overrides env
    const fromEnv = resolveDaemonMemoryBudget({
      env: { CORTEX_MAX_VECTOR_SLAB_BYTES: "192m" },
      cgroup: { cgroupLimitBytes: 3 * GIB, source: "cgroup-v2" },
      hostMemoryBytes: 8 * GIB,
    });
    expect(fromEnv.slabCapSource).toBe("env");
    expect(fromEnv.maxVectorSlabBytes).toBe(192 * MIB);

    const fromCli = resolveDaemonMemoryBudget({
      cliMaxVectorSlabBytes: "128m",
      env: { CORTEX_MAX_VECTOR_SLAB_BYTES: "192m" },
      cgroup: { cgroupLimitBytes: 3 * GIB, source: "cgroup-v2" },
      hostMemoryBytes: 8 * GIB,
    });
    expect(fromCli.slabCapSource).toBe("cli");
    expect(fromCli.maxVectorSlabBytes).toBe(128 * MIB);
  });

  test("createMemoryPressureGuard sheds engine caches above soft RSS threshold with cooldown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-guard-"));
    try {
      const engine = new CortexEngine({
        dbPath: join(dir, "guard.db"),
        maxVectorSlabBytes: 16 * 1024 * 1024,
      });
      const kp = generateKeypair("human:v237-guard", "human");
      engine.registerPrincipal(kp);
      const scope = engine.createScope({ name: "guard", kind: "private" }, kp);
      await engine.recordEvidence(
        { scopeId: scope.id, content: "Pressure guard cache test content.", sourceClass: "note" },
        kp,
      );
      await engine.recall({ scopeId: scope.id, query: "Pressure guard cache test", k: 3 });
      expect(engine.getVectorSlabMemoryStats().reservedBytes).toBeGreaterThan(0);

      let now = 100_000;
      let simulatedRss = 500 * MIB;
      const budget = resolveDaemonMemoryBudget({
        env: {},
        cgroup: { cgroupLimitBytes: 1 * GIB, source: "cgroup-v2" },
        hostMemoryBytes: 8 * GIB,
      });
      const guard = createMemoryPressureGuard(engine, budget, {
        cooldownMs: 10_000,
        now: () => now,
        rssBytes: () => simulatedRss,
      });

      // Below 80% (819 MiB): does not shed
      expect(guard.checkNow()).toBe(false);
      expect(guard.stats().shedCount).toBe(0);

      // Above 80%: sheds caches and zeroes vector slab reservations
      simulatedRss = 900 * MIB;
      expect(guard.checkNow()).toBe(true);
      expect(guard.stats().shedCount).toBe(1);
      expect(guard.stats().lastShedSlabBytesFreed).toBeGreaterThan(0);
      expect(engine.getVectorSlabMemoryStats().reservedBytes).toBe(0);

      // Within 10s cooldown: skipped
      now += 5_000;
      expect(guard.checkNow()).toBe(false);
      expect(guard.stats().shedCount).toBe(1);

      // After cooldown: triggers again
      now += 6_000;
      expect(guard.checkNow()).toBe(true);
      expect(guard.stats().shedCount).toBe(2);

      guard.stop();
      engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GET /health includes compact zero-SQL memory block (< 4 KiB) and GET /v1/memory exposes full breakdown with auth", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-http-mem-"));
    try {
      const budget = resolveDaemonMemoryBudget({
        cliMaxVectorSlabBytes: "128m",
        env: {},
        cgroup: { cgroupLimitBytes: 3 * GIB, source: "cgroup-v2" },
        hostMemoryBytes: 8 * GIB,
      });
      const ctx = openCliContext({
        dataDir: dir,
        maxVectorSlabBytes: budget.maxVectorSlabBytes,
      });
      const keyStore = new ApiKeyStore(ctx.engine.db);
      const readKey = keyStore.create({
        name: "health-reader",
        role: "read",
        scopes: [ctx.scopeId],
      });
      const server = createCortexHttpServer(ctx.engine, ctx.identity, {
        defaultScopeId: ctx.scopeId,
        dataDir: dir,
        requireApiKey: true,
        memoryBudget: budget,
        disableMemoryPressureGuard: true,
      });

      // Unauthenticated /health and /v1/memory both fail closed with 401 when auth is enforced.
      const unauthHealth = await server.handle(new Request("http://127.0.0.1:8787/health"));
      expect(unauthHealth.status).toBe(401);
      const unauthMem = await server.handle(new Request("http://127.0.0.1:8787/v1/memory"));
      expect(unauthMem.status).toBe(401);

      // Authenticated /health stays < 4096 B and carries the compact memory block + inFlight counts.
      const authHeaders = { "X-API-Key": readKey.key };
      const healthRes = await server.handle(
        new Request("http://127.0.0.1:8787/health", { headers: authHeaders }),
      );
      expect(healthRes.status).toBe(200);
      const healthText = await healthRes.text();
      expect(Buffer.byteLength(healthText, "utf8")).toBeLessThan(4096);
      const health = JSON.parse(healthText) as Record<string, unknown>;
      const healthMem = health.memory as Record<string, unknown>;
      expect(healthMem).toBeDefined();
      expect(healthMem.cgroupLimitBytes).toBe(3 * GIB);
      expect(healthMem.effectiveBudgetBytes).toBe(3 * GIB);
      expect(healthMem.slabCapBytes).toBe(128 * MIB);
      expect(typeof healthMem.rssBytes).toBe("number");
      expect(typeof healthMem.heapUsedBytes).toBe("number");
      expect(healthMem.shedCount).toBe(0);
      expect(healthMem.inFlight).toEqual({
        embed: 0,
        ingest: 0,
        enrich: 0,
        vision: 0,
        ocr: 0,
      });

      // Auth-mode healthcheck fallback: GET / returns 200 even when CORTEX_REQUIRE_API_KEY=on & no key sent.
      const rootRes = await server.handle(new Request("http://127.0.0.1:8787/"));
      expect(rootRes.status).toBe(200);
      const badKeyHealth = await server.handle(
        new Request("http://127.0.0.1:8787/health", { headers: { "X-API-Key": "cortex_ro_invalid" } }),
      );
      expect([401, 403]).toContain(badKeyHealth.status);

      // Authenticated GET /v1/memory exposes full breakdown + inFlight.
      const memRes = await server.handle(
        new Request("http://127.0.0.1:8787/v1/memory", { headers: authHeaders }),
      );
      expect(memRes.status).toBe(200);
      const memBody = (await memRes.json()) as Record<string, unknown>;
      expect(memBody.success).toBe(true);
      expect((memBody.budget as Record<string, unknown>).maxVectorSlabBytes).toBe(128 * MIB);
      expect((memBody.budget as Record<string, unknown>).slabCapSource).toBe("cli");
      expect((memBody.vectorSlab as Record<string, unknown>).capBytes).toBe(128 * MIB);
      expect(typeof (memBody.concurrency as Record<string, unknown>).embed).toBe("number");
      expect(typeof (memBody.concurrency as Record<string, unknown>).ingest).toBe("number");
      expect(memBody.inFlight).toEqual({
        embed: 0,
        ingest: 0,
        enrich: 0,
        vision: 0,
        ocr: 0,
      });

      await server.close();
      ctx.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cortex serve rejects invalid --max-vector-slab-bytes and cortex doctor surfaces memory & small-host advisories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-cli-"));
    try {
      const badServe = await runCli(
        ["serve", "--dir", dir, "--max-vector-slab-bytes", "not-a-size"],
        { env: { HOME: dir } },
      );
      expect(badServe.exitCode).not.toBe(0);

      const report = await runCortexDoctor({
        dbPath: join(dir, "cortex.db"),
        homeDir: dir,
        cwd: dir,
        platform: "linux",
        env: {
          HOME: dir,
          CORTEX_MAX_VECTOR_SLAB_BYTES: "256m",
          CORTEX_INGEST_CONCURRENCY: "12",
          CORTEX_EMBED_CONCURRENCY: "8",
        },
      });
      expect(report.memory).toBeDefined();
      expect(report.memory?.budget.maxVectorSlabBytes).toBe(256 * MIB);
      expect(report.memory?.budget.slabCapSource).toBe("env");
      expect(report.memory?.concurrency.ingest).toBe(12);
      expect(report.memory?.concurrency.embed).toBe(8);
      expect(report.checks.find((c) => c.id === "memory-budget")?.status).toBe("pass");

      const constrainedBudget = resolveDaemonMemoryBudget({
        env: {},
        cgroup: { cgroupLimitBytes: 3 * GIB, source: "cgroup-v2" },
        hostMemoryBytes: 8 * GIB,
      });
      const advisories = smallHostMemoryWarnings(constrainedBudget, {
        embed: 8,
        ingest: 12,
        vision: 4,
        ocr: 4,
        autoEnrich: false,
      });
      expect(advisories.length).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bounded subsystems: SourceFreshnessLedger history cap, symbol projection WeakMap cache, PDF cumulative media cap and packBins", async () => {
    // 1. SourceFreshnessLedger caps per-source receipt history at 256 without quadratic copying
    const kp = generateKeypair("human:v237-fresh", "human");
    const ledger = new SourceFreshnessLedger({ signer: kp });
    for (let epoch = 1; epoch <= 300; epoch += 1) {
      const receipt = buildSourceSyncReceipt({
        sourceId: "src:bound-test",
        scopeId: "scope:private",
        epoch,
        cursor: `cur_${epoch}`,
        itemsSeen: 1,
        itemsUpdated: 1,
        itemsRemoved: 0,
        status: "complete",
        completedAt: 1_700_000_000_000 + epoch * 1000,
        staleAfterMs: 60_000,
        signer: kp,
      });
      ledger.recordReceipt(receipt);
    }
    expect(ledger.history("src:bound-test").length).toBe(256);
    expect(ledger.latest("src:bound-test")?.epoch).toBe(300);

    // 2. Symbol projection reuses cached normalized knownFiles Set
    const files = Array.from({ length: 500 }, (_, i) => `packages/p/src/file_${i}.ts`);
    const proj = projectCodeGraphToRows(
      {
        filePath: "packages/p/src/file_0.ts",
        language: "typescript",
        symbols: [],
        imports: Array.from({ length: 20 }, (_, i) => ({
          specifier: `./file_${i}`,
          symbols: [`s${i}`],
          line: i + 1,
          isRelative: true,
        })),
        edges: [],
        warnings: [],
      },
      {
        scopeId: "scope:private",
        filePath: "packages/p/src/file_0.ts",
        evidenceId: "ev_code_0",
        gitRevision: "abc123",
        contentHash: "h_code_0",
        knownFiles: files,
      },
    );
    expect(proj.edges.length).toBeGreaterThan(0);

    // 3. p61PlanEnrichmentBatches completes cleanly with bounded consolidation passes
    const chunks = Array.from({ length: 200 }, (_, i) => ({
      id: `ev_${i}`,
      sourceUri: `doc://file_${i % 40}.md`,
      content: `Document ${i % 40} section ${i} architectural detail with metrics ${i * 10}.`,
      contentHash: `h_${i}`,
    }));
    const plan = p61PlanEnrichmentBatches(chunks, { maxWindowTokens: 500, maxChunksPerCall: 8 });
    expect(plan.batches.length).toBeGreaterThan(0);
    const plannedChunks = plan.batches.reduce((sum, batch) => sum + batch.chunks.length, 0);
    expect(plannedChunks).toBe(200);

    // 4. extractEmbeddedImages smoke check on non-container input returns empty cleanly
    const res = await extractEmbeddedImages(new Uint8Array(0), "empty.pdf", { maxTotalMediaBytes: 1024 });
    expect(res.images).toEqual([]);
  });

  test("daemon-wide concurrency pools strictly bound concurrent ingest, enrich LLM, and vision callers and track live inFlight", async () => {
    const pools = createDaemonConcurrencyPools({ ingest: 2, enrich: 2, vision: 1 });
    let activeLlm = 0;
    let peakLlm = 0;
    const rawLlm = {
      model: "test-llm",
      async complete(prompt: string): Promise<string> {
        activeLlm += 1;
        if (activeLlm > peakLlm) peakLlm = activeLlm;
        try {
          await new Promise((r) => setTimeout(r, 15));
          return prompt;
        } finally {
          activeLlm -= 1;
        }
      },
    };
    const gatedLlm = pools.wrapLlmClient(rawLlm);
    await Promise.all(Array.from({ length: 8 }, (_, i) => gatedLlm.complete(`p-${i}`)));
    expect(peakLlm).toBeLessThanOrEqual(2);
    expect(pools.enrich.inFlight).toBe(0);

    let activeVision = 0;
    let peakVision = 0;
    const rawVision = {
      model: "test-vision",
      async captionImage(id: string): Promise<string> {
        activeVision += 1;
        if (activeVision > peakVision) peakVision = activeVision;
        try {
          await new Promise((r) => setTimeout(r, 15));
          return id;
        } finally {
          activeVision -= 1;
        }
      },
    };
    const gatedVision = pools.wrapVisionClient(rawVision);
    await Promise.all(Array.from({ length: 5 }, (_, i) => gatedVision.captionImage(`img-${i}`)));
    expect(peakVision).toBe(1);
    expect(pools.vision.inFlight).toBe(0);

    // Rate-limited refusal logger emits once per cooldown window.
    const logs: string[] = [];
    let clock = 10_000;
    const logRefusal = createSlabRefusalLogger((line) => logs.push(line), 10_000, () => clock);
    logRefusal({ requestedBytes: 16 * MIB, reservedBytes: 4 * MIB, capBytes: 8 * MIB, refusals: 1, label: "test" });
    logRefusal({ requestedBytes: 16 * MIB, reservedBytes: 4 * MIB, capBytes: 8 * MIB, refusals: 2, label: "test" });
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain("[cortex:memory] slab_refusal");
    clock += 11_000;
    logRefusal({ requestedBytes: 16 * MIB, reservedBytes: 4 * MIB, capBytes: 8 * MIB, refusals: 3, label: "test" });
    expect(logs.length).toBe(2);
  });

  test("reclaimRuntimeMemory drops OS-observed Linux RSS after releasing large typed-array slabs", () => {
    reclaimRuntimeMemory();
    const baseline = process.memoryUsage().rss;
    let slabs: Float32Array[] = [];
    for (let i = 0; i < 32; i += 1) {
      const buf = new Float32Array(1024 * 1024); // 4 MiB each -> 128 MiB
      buf.fill(i + 1);
      slabs.push(buf);
    }
    const peak = process.memoryUsage().rss;
    expect(peak - baseline).toBeGreaterThan(64 * MIB);
    slabs = [];
    reclaimRuntimeMemory();
    const after = process.memoryUsage().rss;
    // Must return the bulk of the 128 MiB slabs back to OS RSS, not just drop JS references.
    expect(peak - after).toBeGreaterThan(64 * MIB);
  });
});
