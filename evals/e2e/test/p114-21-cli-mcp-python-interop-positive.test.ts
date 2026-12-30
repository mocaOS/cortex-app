/**
 * Wave 114 Lane 5 p114-21 — independent positive control for CLI + MCP + Python
 * SDK interop against ONE real `cortex serve` daemon process.
 *
 * The test boots a fresh daemon on 127.0.0.1:0 under a disposable HOME/data dir,
 * drives the CLI subprocess (auto-proxying through daemon.json), the daemon's
 * canonical MCP server at /mcp, and a fresh `python3 -B` process importing the
 * repo Python SDK via PYTHONPATH with PYTHONDONTWRITEBYTECODE=1. It records
 * evidence over the CLI, asserts a verbatim-quoted belief over MCP, proves the
 * verified quote is recalled by CLI, MCP and Python, forgets the evidence over
 * Python (tombstone + cascade), proves zero stale hits across all three
 * surfaces, and verifies the audit chain through both CLI and Python.
 */
import { expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

type Json = Record<string, any>;

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..');
const CLI_BIN = join(REPO_ROOT, 'packages', 'cli', 'src', 'bin.ts');
const PYTHON_SDK = join(REPO_ROOT, 'packages', 'sdk-python');
const SCOPE = 'scope:private';
const EVIDENCE_CONTENT =
  'The Heliotrope Archive ledger records that the p11421 lantern tariff is forty-seven bronze crescents per dusk.';
const QUOTE = 'the p11421 lantern tariff is forty-seven bronze crescents per dusk';
const CLAIM_CONTENT =
  'The p11421 lantern tariff is forty-seven bronze crescents per dusk.';
const QUERY = 'Heliotrope Archive p11421 lantern tariff bronze crescents';
const SOURCE_URI = 'repo://p114-21/heliotrope-archive-ledger.md';
const CLAIM_KEY = 'heliotrope_archive#lantern_tariff';
const FORGET_REASON = 'p114-21 interop deletion proof';
const PY_DRIVER = `
import json, sys
from cortex_memory import CortexClient
mode, url, scope = sys.argv[1], sys.argv[2], sys.argv[3]
client = CortexClient(url, scope_id=scope)
if mode == 'recall':
    out = client.recall(sys.argv[4], k=8)
elif mode == 'forget':
    out = client.forget(evidence_id=sys.argv[4], reason=sys.argv[5])
elif mode == 'verify':
    out = client.verify()
elif mode == 'health':
    out = client.health()
else:
    raise SystemExit('unknown mode: ' + mode)
print(json.dumps(out))
`;

interface DaemonHandle {
  child: ChildProcess;
  url: string;
  pid: number;
}

function isolatedEnv(root: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    HOME: join(root, 'home'),
    TMPDIR: join(root, 'tmp'),
    XDG_CACHE_HOME: join(root, 'cache'),
    LANG: process.env.LANG ?? 'C.UTF-8',
    TZ: 'UTC',
    NO_COLOR: '1',
    ...extra,
  };
}

function startDaemon(root: string, env: Record<string, string>): Promise<DaemonHandle> {
  const dataDir = join(root, 'data');
  const child = spawn(
    process.execPath,
    [
      '--no-env-file',
      CLI_BIN,
      'serve',
      '--dir',
      dataDir,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--json',
      '--quiet',
    ],
    { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  child.stdin?.end();
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolveReady, rejectReady) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      fn();
    };
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish(() =>
        rejectReady(
          new Error(`cortex serve did not become ready: stdout=${stdout} stderr=${stderr}`),
        ),
      );
    }, 30_000);
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      if (settled) return;
      for (const rawLine of stdout.split(String.fromCharCode(10))) {
        const line = rawLine.trim();
        if (!line.startsWith('{')) continue;
        let parsed: Json;
        try {
          parsed = JSON.parse(line) as Json;
        } catch {
          continue;
        }
        if (parsed.command === 'serve' && typeof parsed.url === 'string') {
          finish(() =>
            resolveReady({ child, url: parsed.url as string, pid: child.pid ?? -1 }),
          );
          return;
        }
      }
    });
    child.once('error', (error) => finish(() => rejectReady(error)));
    child.once('exit', (code, signal) => {
      if (settled) return;
      finish(() =>
        rejectReady(
          new Error(
            `cortex serve exited before ready (code=${String(code)} signal=${String(signal)}): stdout=${stdout} stderr=${stderr}`,
          ),
        ),
      );
    });
  });
}

async function stopDaemon(handle: DaemonHandle): Promise<void> {
  const child = handle.child;
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      resolveExit();
    };
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish();
    }, 5_000);
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
    }
  });
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolveExit) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        resolveExit();
      };
      timer = setTimeout(finish, 2_000);
      child.once('exit', finish);
      try {
        child.kill('SIGKILL');
      } catch {
        finish();
      }
    });
  }
}

function runCli(args: readonly string[], env: Record<string, string>, cwd: string): Json {
  const fullArgs = args.includes('--json') ? [...args] : [...args, '--json'];
  const proc = spawnSync(process.execPath, ['--no-env-file', CLI_BIN, ...fullArgs], {
    cwd,
    env,
    input: '',
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (proc.error) throw new Error(`cortex ${args[0] ?? ''} spawn failed: ${proc.error.message}`);
  if (proc.status !== 0) {
    throw new Error(
      `cortex ${args[0] ?? ''} exited ${String(proc.status)}: stdout=${proc.stdout} stderr=${proc.stderr}`,
    );
  }
  const stdout = typeof proc.stdout === 'string' ? proc.stdout : String(proc.stdout ?? '');
  const line =
    stdout
      .trim()
      .split(String.fromCharCode(10))
      .filter((entry) => entry.trim().length > 0)
      .pop() ?? '';
  try {
    return JSON.parse(line) as Json;
  } catch {
    throw new Error(
      `cortex ${args[0] ?? ''} emitted invalid JSON: stdout=${stdout} stderr=${proc.stderr}`,
    );
  }
}

let mcpSequence = 0;

async function callMcpTool(daemonUrl: string, name: string, args: Json): Promise<Json> {
  mcpSequence += 1;
  const response = await fetch(`${daemonUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `p114-21-${mcpSequence}`,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      },
    }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`mcp ${name} HTTP ${response.status}: ${text}`);
  let body: Json;
  try {
    body = JSON.parse(text) as Json;
  } catch {
    throw new Error(`mcp ${name} returned non-JSON: ${text}`);
  }
  if (body.error !== undefined) {
    throw new Error(`mcp ${name} JSON-RPC error: ${JSON.stringify(body.error)}`);
  }
  const result = body.result as Json | undefined;
  if (!result) throw new Error(`mcp ${name} missing result: ${text}`);
  if (result.isError === true) throw new Error(`mcp ${name} tool error: ${text}`);
  const structured = result.structuredContent;
  if (structured !== null && typeof structured === 'object') return structured as Json;
  const content = Array.isArray(result.content) ? (result.content as Json[]) : [];
  const first = content[0];
  if (first && typeof first.text === 'string') {
    try {
      return JSON.parse(first.text) as Json;
    } catch {
      return { text: first.text };
    }
  }
  return result;
}

function runPython(env: Record<string, string>, cwd: string, args: readonly string[]): Json {
  const proc = spawnSync('python3', ['-B', '-c', PY_DRIVER, ...args], {
    cwd,
    env: {
      ...env,
      PYTHONPATH: PYTHON_SDK,
      PYTHONDONTWRITEBYTECODE: '1',
    },
    input: '',
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (proc.error) {
    throw new Error(`python ${args[0] ?? ''} spawn failed: ${proc.error.message}`);
  }
  if (proc.status !== 0) {
    throw new Error(
      `python ${args[0] ?? ''} exited ${String(proc.status)}: stdout=${proc.stdout} stderr=${proc.stderr}`,
    );
  }
  const stdout = typeof proc.stdout === 'string' ? proc.stdout : String(proc.stdout ?? '');
  const line =
    stdout
      .trim()
      .split(String.fromCharCode(10))
      .filter((entry) => entry.trim().length > 0)
      .pop() ?? '';
  try {
    return JSON.parse(line) as Json;
  } catch {
    throw new Error(
      `python ${args[0] ?? ''} emitted invalid JSON: stdout=${stdout} stderr=${proc.stderr}`,
    );
  }
}

function assertVerifiedQuote(
  payload: Json,
  label: string,
  snake: boolean,
  evidenceId: string,
  beliefId: string,
): void {
  const items = Array.isArray(payload.items) ? (payload.items as Json[]) : [];
  expect(items.length, `${label}: recall returned items`).toBeGreaterThan(0);
  const belief = items.find((item) => item.id === beliefId);
  expect(belief, `${label}: belief item present`).toBeDefined();
  expect(belief?.type, `${label}: belief item type`).toBe('belief');
  const citations = items.flatMap((item) =>
    Array.isArray(item.citations) ? (item.citations as Json[]) : [],
  );
  const match = citations.find((citation) => {
    const quote = citation.quote;
    const evidence = snake ? citation.evidence_id : citation.evidenceId;
    const verified = snake ? citation.verified_at : citation.verifiedAt;
    return (
      quote === QUOTE &&
      evidence === evidenceId &&
      typeof verified === 'string' &&
      verified.length > 0
    );
  });
  expect(match, `${label}: verified quote citation for ${evidenceId}`).toBeDefined();
  const digest = snake ? match?.quote_digest : match?.quoteDigest;
  expect(String(digest ?? ''), `${label}: quote digest`).toMatch(/^[0-9a-f]{64}$/u);
}

function assertNoStaleHits(
  payload: Json,
  label: string,
  evidenceId: string,
  beliefId: string,
): void {
  const items = Array.isArray(payload.items) ? (payload.items as Json[]) : [];
  expect(items.length, `${label}: zero items after forget`).toBe(0);
  const serialized = JSON.stringify(payload);
  expect(serialized, `${label}: no stale quote`).not.toContain(QUOTE);
  expect(serialized, `${label}: no stale evidence id`).not.toContain(evidenceId);
  expect(serialized, `${label}: no stale belief id`).not.toContain(beliefId);
  expect(serialized, `${label}: no stale claim content`).not.toContain(CLAIM_CONTENT);
  if (typeof payload.status === 'string') {
    expect(payload.status, `${label}: recall status after forget`).toBe('nothing_known');
  }
}

test(
  'one real daemon: CLI record -> MCP assert -> verified quote across CLI/MCP/Python -> Python forget -> zero stale across all 3 -> valid audit chain',
  async () => {
    const baseRoot = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();
    const root = mkdtempSync(join(baseRoot, 'cortex-p114-21-'));
    for (const dir of ['home', 'tmp', 'cache', 'data']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    const env = isolatedEnv(root);
    const dataDir = join(root, 'data');
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await startDaemon(root, env);
      expect(daemon.pid, 'daemon pid').toBeGreaterThan(0);
      expect(daemon.url.startsWith('http://127.0.0.1:'), 'daemon loopback url').toBe(true);

      const healthResponse = await fetch(`${daemon.url}/health`);
      expect(healthResponse.status, 'daemon /health').toBe(200);
      const health = (await healthResponse.json()) as Json;
      expect(health.status, 'health status').toBe('ok');

      // 1. CLI record through the running daemon's auto-proxy (daemon.json).
      const recorded = runCli(
        [
          'record',
          EVIDENCE_CONTENT,
          '--source-uri',
          SOURCE_URI,
          '--source-class',
          'human_document',
          '--scope',
          SCOPE,
          '--dir',
          dataDir,
        ],
        env,
        root,
      );
      expect(recorded.success, 'CLI record success').toBe(true);
      expect(recorded.command, 'CLI record command').toBe('record');
      expect(recorded.scopeId, 'CLI record scope').toBe(SCOPE);
      expect(recorded.deduplicated, 'CLI record deduplicated').toBe(false);
      const evidenceId = String(recorded.evidenceId ?? '');
      expect(evidenceId, 'evidence id').toMatch(/^ev_[0-9a-f]{24}$/u);
      expect(String(recorded.contentHash ?? ''), 'evidence content hash').toMatch(
        /^[0-9a-f]{64}$/u,
      );

      // 2. MCP assert with a verbatim evidence-pinned quote.
      const asserted = await callMcpTool(daemon.url, 'cortex_assert', {
        scope_id: SCOPE,
        operation: 'add',
        kind: 'fact',
        claim_key: CLAIM_KEY,
        content: CLAIM_CONTENT,
        derived_from: [evidenceId],
        quotes: [{ evidence_id: evidenceId, quote: QUOTE }],
      });
      const beliefId = String(asserted.belief_id ?? '');
      expect(beliefId, 'belief id').toMatch(/^bl_[0-9a-f]{24}$/u);
      expect(asserted.standing, 'belief standing').toBe('accepted');
      expect(asserted.verifier?.passed, 'assert verifier passed').toBe(true);

      // 3. Verified-quote recall across all three surfaces.
      const cliRecall = runCli(
        ['recall', QUERY, '--scope', SCOPE, '--dir', dataDir],
        env,
        root,
      );
      expect(cliRecall.success, 'CLI recall success').toBe(true);
      expect(cliRecall.status, 'CLI recall status').toBe('ok');
      expect(cliRecall.verifiedQuoteCount, 'CLI verifiedQuoteCount').toBeGreaterThanOrEqual(1);
      assertVerifiedQuote(cliRecall, 'CLI', false, evidenceId, beliefId);

      const mcpRecall = await callMcpTool(daemon.url, 'cortex_recall', {
        query: QUERY,
        scope_id: SCOPE,
        k: 8,
      });
      expect(mcpRecall.status, 'MCP recall status').toBe('ok');
      assertVerifiedQuote(mcpRecall, 'MCP', true, evidenceId, beliefId);

      const pyRecall = runPython(env, root, ['recall', daemon.url, SCOPE, QUERY]);
      expect(pyRecall.status, 'Python recall status').toBe('ok');
      assertVerifiedQuote(pyRecall, 'Python', false, evidenceId, beliefId);

      // 4. Python SDK forget: tombstone + descendant cascade.
      const forgotten = runPython(env, root, [
        'forget',
        daemon.url,
        SCOPE,
        evidenceId,
        FORGET_REASON,
      ]);
      expect(forgotten.success, 'forget success').toBe(true);
      expect(forgotten.scopeId, 'forget scope').toBe(SCOPE);
      expect(Array.isArray(forgotten.retractedEvidenceIds), 'retractedEvidenceIds array').toBe(true);
      expect(
        forgotten.retractedEvidenceIds as string[],
        'retracted evidence id',
      ).toContain(evidenceId);
      expect(Array.isArray(forgotten.retractedBeliefIds), 'retractedBeliefIds array').toBe(true);
      expect(
        forgotten.retractedBeliefIds as string[],
        'retracted belief id',
      ).toContain(beliefId);
      expect(Array.isArray(forgotten.tombstoneIds), 'tombstoneIds array').toBe(true);
      const tombstoneIds = Array.isArray(forgotten.tombstoneIds)
        ? (forgotten.tombstoneIds as string[])
        : [];
      expect(tombstoneIds.length, 'tombstones created').toBeGreaterThanOrEqual(1);
      expect(String(forgotten.tombstone_id ?? ''), 'tombstone id').toMatch(
        /^ts_[0-9a-f]{24}$/u,
      );

      // 5. Zero stale hits across CLI, MCP and Python after forget.
      const cliAfter = runCli(
        ['recall', QUERY, '--scope', SCOPE, '--dir', dataDir],
        env,
        root,
      );
      assertNoStaleHits(cliAfter, 'CLI', evidenceId, beliefId);

      const mcpAfter = await callMcpTool(daemon.url, 'cortex_recall', {
        query: QUERY,
        scope_id: SCOPE,
        k: 8,
      });
      assertNoStaleHits(mcpAfter, 'MCP', evidenceId, beliefId);

      const pyAfter = runPython(env, root, ['recall', daemon.url, SCOPE, QUERY]);
      assertNoStaleHits(pyAfter, 'Python', evidenceId, beliefId);

      // 6. Valid audit chain through both CLI and Python.
      const cliVerify = runCli(['verify', '--dir', dataDir], env, root);
      expect(cliVerify.success, 'CLI verify success flag').toBe(true);
      expect(cliVerify.ok, 'CLI verify ok').toBe(true);
      expect(cliVerify.verificationStatus, 'CLI verify status').toBe('verified');
      expect(cliVerify.failures, 'CLI verify failures').toEqual([]);
      expect(String(cliVerify.headHash ?? ''), 'CLI verify head hash').toMatch(
        /^[0-9a-f]{64}$/u,
      );
      expect(Number(cliVerify.auditEntries), 'audit entries').toBeGreaterThanOrEqual(3);
      expect(Number(cliVerify.evidenceChecked), 'evidence checked').toBeGreaterThanOrEqual(1);
      expect(Number(cliVerify.beliefChecked), 'beliefs checked').toBeGreaterThanOrEqual(1);
      expect(Number(cliVerify.tombstoneChecked), 'tombstones checked').toBeGreaterThanOrEqual(1);

      const pyVerify = runPython(env, root, ['verify', daemon.url, SCOPE]);
      expect(pyVerify.success, 'Python verify success flag').toBe(true);
      expect(pyVerify.ok, 'Python verify ok').toBe(true);
      expect(pyVerify.verificationStatus, 'Python verify status').toBe('verified');
      expect(pyVerify.failures, 'Python verify failures').toEqual([]);
      expect(pyVerify.headHash, 'Python verify head hash matches CLI').toBe(
        cliVerify.headHash,
      );
    } finally {
      if (daemon !== undefined) await stopDaemon(daemon);
      rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);
