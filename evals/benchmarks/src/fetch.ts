/**
 * Reproducible, zero-auth dataset fetch for the Cortex benchmark suite.
 *
 * Datasets (official upstream sources, no HF/Google auth required):
 *   - MuSiQue-Ans dev      (2,417 rows, 30.4 MB JSONL)
 *   - 2WikiMultiHopQA      (100-row validation sample via the HF rows API)
 *   - BEIR SciFact         (5,183 docs + 300 test queries + qrels, 2.8 MB zip)
 *   - LongMemEval oracle   (500 questions, 15.4 MB JSON)
 *
 * Cache location is never hard-coded to a machine path:
 *   `ensureDatasets(cacheDir)` / `CORTEX_BENCH_CACHE_DIR` / `--cache-dir <path>` /
 *   default `${os.homedir()}/.local/state/cortex-bench-cache` (shared with the runner).
 */

import { spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const DEFAULT_CACHE_DIR = join(homedir(), ".local", "state", "cortex-bench-cache");

const DATASETS = {
  musique: {
    file: "musique_ans_v1.0_dev.jsonl",
    url: "https://huggingface.co/datasets/dgslibisey/MuSiQue/resolve/main/musique_ans_v1.0_dev.jsonl",
    minBytes: 20_000_000,
  },
  longmemeval: {
    file: "longmemeval_oracle.json",
    url: "https://huggingface.co/datasets/xiaowu0162/longmemeval/resolve/main/longmemeval_oracle",
    minBytes: 10_000_000,
  },
  scifact: {
    file: "scifact.zip",
    url: "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip",
    minBytes: 1_000_000,
  },
} as const;

/** 2WikiMultiHopQA: the datasets-server rows API is the only zero-auth JSON surface. */
const TWOWIKI_ROWS_URL =
  "https://datasets-server.huggingface.co/rows?dataset=voidful%2F2WikiMultihopQA&config=default&split=validation&offset=0&length=100";
const TWOWIKI_FILE = "2wiki_val_100.json";

export interface EnsureDatasetsResult {
  cacheDir: string;
  downloaded: string[];
  skipped: string[];
}

export interface EnsureDatasetsOptions {
  /** Re-download even when a file already exists. */
  force?: boolean;
  /** Progress logger; defaults to `console.log`. Pass `() => {}` for silence. */
  log?: (message: string) => void;
}

/** Resolve the benchmark cache directory (explicit > env > XDG-style default). */
export function resolveCacheDir(explicit?: string): string {
  const fromArg = explicit?.trim();
  if (fromArg) return resolve(fromArg);
  const fromEnv = process.env.CORTEX_BENCH_CACHE_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  return DEFAULT_CACHE_DIR;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function sizeOf(path: string): Promise<number> {
  try {
    const info = await stat(path);
    return info.size;
  } catch {
    return 0;
  }
}

async function downloadTo(url: string, dest: string, log: (m: string) => void): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  log(`  ↓ ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`download failed (${response.status} ${response.statusText}): ${url}`);
  }
  await pipeline(Readable.fromWeb(response.body as never), createWriteStream(tmp));
  await rename(tmp, dest);
}

/** `unzip` when available, else Python's stdlib zipfile (both zero-install). */
function unzipArchive(zipPath: string, destDir: string): void {
  const unzip = spawnSync("unzip", ["-q", "-o", zipPath, "-d", destDir], {
    stdio: "ignore",
  });
  if (unzip.status === 0) return;
  const py = spawnSync("python3", ["-m", "zipfile", "-e", zipPath, destDir], {
    stdio: "ignore",
  });
  if (py.status !== 0) {
    throw new Error(
      `cannot extract ${zipPath}: neither \`unzip\` nor \`python3 -m zipfile\` succeeded`,
    );
  }
}

interface RowsApiPage {
  rows?: Array<{ row?: unknown }>;
  num_rows_total?: number;
}

/** Fetch the 100-row 2Wiki validation sample and persist it in the cache shape. */
async function fetchTwoWiki(dest: string, log: (m: string) => void): Promise<void> {
  log(`  ↓ ${TWOWIKI_ROWS_URL}`);
  const response = await fetch(TWOWIKI_ROWS_URL, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`2Wiki rows API failed (${response.status} ${response.statusText})`);
  }
  const page = (await response.json()) as RowsApiPage;
  const rows = Array.isArray(page.rows) ? page.rows : [];
  if (rows.length === 0) throw new Error("2Wiki rows API returned no rows");
  const payload = {
    num_rows_total: page.num_rows_total ?? rows.length,
    num_rows_per_page: rows.length,
    partial: (page.num_rows_total ?? rows.length) > rows.length,
    rows,
  };
  const tmp = `${dest}.tmp-${process.pid}`;
  await mkdir(dirname(dest), { recursive: true });
  await Bun.write(tmp, `${JSON.stringify(payload)}\n`);
  await rename(tmp, dest);
}

/**
 * Ensure every benchmark dataset is present in `cacheDir`.
 * Existing files are validated by a minimum-size check and skipped cleanly.
 */
export async function ensureDatasets(
  cacheDir: string,
  options: EnsureDatasetsOptions = {},
): Promise<EnsureDatasetsResult> {
  const dir = resolveCacheDir(cacheDir);
  const log = options.log ?? ((message: string) => console.log(message));
  const downloaded: string[] = [];
  const skipped: string[] = [];
  await mkdir(dir, { recursive: true });
  log(`cortex-bench cache: ${dir}`);

  const specs = [
    ["musique", DATASETS.musique],
    ["2wiki", { file: TWOWIKI_FILE, minBytes: 100_000 }],
    ["scifact", DATASETS.scifact],
    ["longmemeval", DATASETS.longmemeval],
  ] as const;

  for (const [key, spec] of specs) {
    const dest = join(dir, spec.file);
    const size = await sizeOf(dest);
    if (!options.force && size >= spec.minBytes) {
      skipped.push(spec.file);
      log(`  ✓ ${spec.file} (${(size / 1_000_000).toFixed(1)} MB)`);
      continue;
    }
    log(`  fetching ${key}…`);
    if (key === "2wiki") {
      await fetchTwoWiki(dest, log);
    } else {
      await downloadTo((spec as { url: string }).url, dest, log);
    }
    const newSize = await sizeOf(dest);
    if (newSize < spec.minBytes) {
      throw new Error(`${spec.file} is unexpectedly small (${newSize} bytes)`);
    }
    downloaded.push(spec.file);
    log(`  ✓ ${spec.file} (${(newSize / 1_000_000).toFixed(1)} MB)`);
  }

  // SciFact ships as a zip; extraction is idempotent and skipped when complete.
  const scifactDir = join(dir, "scifact");
  const scifactCorpus = join(scifactDir, "corpus.jsonl");
  if (options.force || !(await exists(scifactCorpus))) {
    log("  extracting scifact.zip…");
    await rm(scifactDir, { recursive: true, force: true });
    unzipArchive(join(dir, DATASETS.scifact.file), scifactDir);
    if (!(await exists(scifactCorpus))) {
      throw new Error("scifact extraction did not produce scifact/corpus.jsonl");
    }
    downloaded.push("scifact/");
    log("  ✓ scifact/ (corpus + queries + qrels)");
  } else {
    skipped.push("scifact/");
    log("  ✓ scifact/ (already extracted)");
  }

  return { cacheDir: dir, downloaded, skipped };
}

/** Read a JSONL file into typed rows (blank lines ignored). */
export async function readJsonl<T>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf8");
  const rows: T[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    rows.push(JSON.parse(trimmed) as T);
  }
  return rows;
}

/** CLI: `bun run src/fetch.ts [--cache-dir <path>] [--force]` */
if (import.meta.main) {
  const argv = process.argv.slice(2);
  let cacheDir: string | undefined;
  let force = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--cache-dir" || arg === "--cacheDir") {
      cacheDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--cache-dir=")) {
      cacheDir = arg.slice("--cache-dir=".length);
    } else if (arg === "--force") {
      force = true;
    } else if (!arg.startsWith("-") && cacheDir === undefined) {
      cacheDir = arg;
    }
  }
  const result = await ensureDatasets(resolveCacheDir(cacheDir), { force });
  console.log(
    `done: ${result.downloaded.length} downloaded, ${result.skipped.length} already cached`,
  );
}
