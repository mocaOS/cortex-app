import { describe, expect, test } from 'bun:test';

import {
  P110_DISTRIBUTION_SCHEMA,
  verifyDistributionEvidence,
  type P110DistributionEvidence,
} from '../src/p110-distribution.ts';

const INSTALLED_ROOT = '/tmp/p110-31-consumer/node_modules/@mocaos';

const FIVE_TARBALLS = [
  { package: '@mocaos/cortex-core', filename: 'mocaos-cortex-core-2.3.6.tgz', sha256: 'a'.repeat(64) },
  { package: '@mocaos/cortex-mcp', filename: 'mocaos-cortex-mcp-2.3.6.tgz', sha256: 'b'.repeat(64) },
  { package: '@mocaos/cortex-client', filename: 'mocaos-cortex-client-2.3.6.tgz', sha256: 'c'.repeat(64) },
  { package: '@mocaos/cortex', filename: 'mocaos-cortex-2.3.6.tgz', sha256: 'd'.repeat(64) },
  { package: '@mocaos/cortex-pi', filename: 'mocaos-cortex-pi-2.3.6.tgz', sha256: 'e'.repeat(64) },
];

function cleanEvidence(): P110DistributionEvidence {
  return {
    tarballs: FIVE_TARBALLS.map((entry) => ({ ...entry })),
    pythonSdk: {
      wheelFilename: 'mocaos_cortex-2.3.6-py3-none-any.whl',
      wheelSha256: 'f'.repeat(64),
      wheelSmokePassed: true,
    },
    consumer: {
      nodeModulesRoot: '/tmp/p110-31-consumer/node_modules',
      packages: [
        { name: '@mocaos/cortex-core', resolvedPath: `${INSTALLED_ROOT}/cortex-core/dist/index.js`, symlink: false, exists: true },
        { name: '@mocaos/cortex-mcp', resolvedPath: `${INSTALLED_ROOT}/cortex-mcp/dist/cortex-mcp.js`, symlink: false, exists: true },
        { name: '@mocaos/cortex-client', resolvedPath: `${INSTALLED_ROOT}/cortex-client/dist/index.js`, symlink: false, exists: true },
        { name: '@mocaos/cortex', resolvedPath: `${INSTALLED_ROOT}/cortex/dist/cortex.js`, symlink: false, exists: true },
        { name: '@mocaos/cortex-pi', resolvedPath: `${INSTALLED_ROOT}/cortex-pi/dist/index.js`, symlink: false, exists: true },
      ],
      plugins: [
        { host: 'opencode', pluginPath: `${INSTALLED_ROOT}/cortex/adapters/opencode/plugin.js`, symlink: false, exists: true, resolved: true },
        { host: 'pi', pluginPath: `${INSTALLED_ROOT}/cortex-pi/dist/index.js`, symlink: false, exists: true, resolved: true },
      ],
      service: {
        runtimePath: '/usr/local/bin/node',
        cliEntrypoint: `${INSTALLED_ROOT}/cortex/dist/cortex.js`,
        exists: true,
      },
    },
  };
}

function expectStrictBlock(
  evidence: P110DistributionEvidence,
  expectedReason: RegExp,
): void {
  const result = verifyDistributionEvidence(evidence);
  expect(result.schema).toBe(P110_DISTRIBUTION_SCHEMA);
  expect(P110_DISTRIBUTION_SCHEMA).toBe('cortex/p110-distribution@1');
  expect(result.ok).toBe(false);
  expect(result.verdict).toBe('BLOCK');
  expect(Array.isArray(result.reasons)).toBe(true);
  expect(result.reasons.length).toBeGreaterThan(0);
  for (const reason of result.reasons) {
    expect(typeof reason).toBe('string');
    expect(reason.trim().length).toBeGreaterThan(0);
  }
  expect(result.reasons.join('\n')).toMatch(expectedReason);
}

describe('p110-31 distribution negative controls', () => {
  test('matched clean control: complete installed five-package and Python wheel evidence PASSES', () => {
    const result = verifyDistributionEvidence(cleanEvidence());
    expect(result.schema).toBe(P110_DISTRIBUTION_SCHEMA);
    expect(P110_DISTRIBUTION_SCHEMA).toBe('cortex/p110-distribution@1');
    expect(result.ok).toBe(true);
    expect(result.verdict).toBe('PASS');
    expect(result.reasons).toEqual([]);
  });

  test('counterexample 1: unresolved opencode plugin path strict-blocks', () => {
    const evidence = cleanEvidence();
    evidence.consumer.plugins[0] = {
      host: 'opencode',
      pluginPath: `${INSTALLED_ROOT}/cortex/adapters/opencode/missing.js`,
      symlink: false,
      exists: false,
      resolved: false,
    };
    expectStrictBlock(evidence, /plugin|unresolved|missing/i);
  });

  test('counterexample 2: unresolved consumer package path strict-blocks', () => {
    const evidence = cleanEvidence();
    evidence.consumer.packages[0] = {
      name: '@mocaos/cortex-core',
      resolvedPath: `${INSTALLED_ROOT}/cortex-core/dist/missing.js`,
      symlink: false,
      exists: false,
    };
    expectStrictBlock(evidence, /package|unresolved|missing/i);
  });

  test('counterexample 3: workspace symlink in consumer resolution strict-blocks', () => {
    const evidence = cleanEvidence();
    evidence.consumer.packages[3] = {
      name: '@mocaos/cortex',
      resolvedPath: '/workspace/cortex-app/packages/cli/src/index.ts',
      symlink: true,
      exists: true,
    };
    expectStrictBlock(evidence, /symlink|workspace/i);
  });

  test('counterexample 4: source-only service path packages/cli/src/... strict-blocks', () => {
    const evidence = cleanEvidence();
    evidence.consumer.service = {
      runtimePath: '/usr/local/bin/node',
      cliEntrypoint: '/workspace/cortex-app/packages/cli/src/service.ts',
      exists: true,
    };
    expectStrictBlock(evidence, /source|packages\/cli\/src|node_modules\/@mocaos/i);
  });

  test('counterexample 5: missing 1 of the 5 npm tarballs strict-blocks', () => {
    const evidence = cleanEvidence();
    evidence.tarballs = evidence.tarballs.filter((entry) => entry.package !== '@mocaos/cortex-pi');
    expect(evidence.tarballs.length).toBe(4);
    expectStrictBlock(evidence, /tarball|cortex-pi|five|5/i);
  });

  test('counterexample 6: missing Python SDK wheel smoke strict-blocks', () => {
    const evidence = cleanEvidence();
    evidence.pythonSdk.wheelSmokePassed = false;
    expectStrictBlock(evidence, /wheel|python|sdk|smoke/i);
  });

  test('matched recovery control: every mutation blocks and restored clean evidence PASSES', () => {
    const mutations: Array<(evidence: P110DistributionEvidence) => void> = [
      (evidence) => {
        evidence.consumer.plugins[0] = {
          host: 'opencode',
          pluginPath: `${INSTALLED_ROOT}/cortex/adapters/opencode/missing.js`,
          symlink: false,
          exists: false,
          resolved: false,
        };
      },
      (evidence) => {
        evidence.consumer.packages[0] = {
          name: '@mocaos/cortex-core',
          resolvedPath: `${INSTALLED_ROOT}/cortex-core/dist/missing.js`,
          symlink: false,
          exists: false,
        };
      },
      (evidence) => {
        evidence.consumer.packages[3] = {
          name: '@mocaos/cortex',
          resolvedPath: '/workspace/cortex-app/packages/cli/src/index.ts',
          symlink: true,
          exists: true,
        };
      },
      (evidence) => {
        evidence.consumer.service = {
          runtimePath: '/usr/local/bin/node',
          cliEntrypoint: '/workspace/cortex-app/packages/cli/src/service.ts',
          exists: true,
        };
      },
      (evidence) => {
        evidence.tarballs = evidence.tarballs.filter((entry) => entry.package !== '@mocaos/cortex-pi');
      },
      (evidence) => {
        evidence.pythonSdk.wheelSmokePassed = false;
      },
    ];

    for (const mutate of mutations) {
      const dirty = cleanEvidence();
      mutate(dirty);
      const blocked = verifyDistributionEvidence(dirty);
      expect(blocked.ok).toBe(false);
      expect(blocked.verdict).toBe('BLOCK');
      expect(blocked.reasons.length).toBeGreaterThan(0);

      const recovered = verifyDistributionEvidence(cleanEvidence());
      expect(recovered.ok).toBe(true);
      expect(recovered.verdict).toBe('PASS');
      expect(recovered.reasons).toEqual([]);
    }
  });
});
