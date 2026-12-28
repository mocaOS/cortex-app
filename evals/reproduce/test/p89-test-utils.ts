import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function tempDir(prefix: string, real = false): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return real ? realpathSync(dir) : dir;
}

export function removeTemp(...dirs: Array<string | undefined>): void {
  for (const dir of dirs) {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

export function withTemp<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = tempDir(prefix);
  try {
    return fn(dir);
  } finally {
    removeTemp(dir);
  }
}

export function writeFixtureFile(
  rootDir: string,
  relativePath: string,
  content: string,
): void {
  const fullPath = join(rootDir, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}
