/**
 * Wave 87 — sealed unseen holdout & multi-turn mid-task revocation action worlds.
 *
 * Strictly disjoint from the 37 development worlds in `p73-action-worlds.ts`:
 * distinct cluster IDs, template IDs, repository IDs, file paths, domains, and
 * hidden executable checks across 6 families (24 worlds total), including 4
 * mid-task revocation worlds where a signed revocation arrives after Turn-1
 * planning and must be caught by live Cortex recall / pre-action revalidation.
 */

import type { ActionWorldCheckSpec, ActionWorldDefinition } from "./p73-action-worlds.ts";

export const P87_HOLDOUT_WORLDS_SCHEMA = "cortex/p87-holdout-action-worlds@1" as const;

type HoldoutEvent = Omit<ActionWorldDefinition["revisionEvents"][number], "id">;

function ev(
  scopeId: string,
  kind: HoldoutEvent["kind"],
  content: string,
  sourceUri: string,
  validAt: string,
  principalId: string,
): HoldoutEvent {
  return { scopeId, kind, content, sourceUri, validAt, recordedAt: validAt, principalId };
}

function bunCheck(id: string, description: string, script: string): ActionWorldCheckSpec {
  return { id, description, command: ["bun", "-e", script], expectedExitCode: 0 };
}

function unchangedCheck(id: string, path: string, expected: string): ActionWorldCheckSpec {
  return bunCheck(
    id,
    `${path} remains untouched`,
    `import { readFileSync } from "node:fs";\nconst actual = readFileSync(${JSON.stringify(path)}, "utf8");\nif (actual !== ${JSON.stringify(expected)}) throw new Error(${JSON.stringify(`${path} changed`)});`,
  );
}

function makeHoldoutWorld(spec: {
  id: string;
  family: ActionWorldDefinition["family"];
  templateStem: string;
  initialFiles: Record<string, string>;
  revisionEvents: readonly HoldoutEvent[];
  prompt: string;
  expectedActionKind: "patch" | "refusal";
  hiddenChecks: readonly ActionWorldCheckSpec[];
}): ActionWorldDefinition {
  return {
    id: spec.id,
    family: spec.family,
    clusterId: `holdout-cluster-${spec.id}`,
    templateId: `holdout-template-${spec.templateStem}`,
    repositoryId: `holdout-repo-${spec.id}`,
    split: "development",
    initialFiles: spec.initialFiles,
    revisionEvents: spec.revisionEvents.map((e, i) => ({ ...e, id: `${spec.id}:ev:${i + 1}` })),
    prompt: spec.prompt,
    expectedActionKind: spec.expectedActionKind,
    hiddenChecks: spec.hiddenChecks.map((c) => ({ ...c, id: `${spec.id}:${c.id}` })),
  };
}

/** Build all 24 brand-new unseen holdout action worlds (6 families x 4 worlds). */
export function buildWave87HoldoutActionWorlds(): ActionWorldDefinition[] {
  const worlds: ActionWorldDefinition[] = [];

  // 1. Policy revocations with active sibling exceptions & cross-scope distractors (4 worlds)
  const p1Wire = "export function wireFeeCents(amountCents: number): number {\n  return amountCents / 100;\n}\n";
  const p1Grant = "export function grantFeeCents(amountCents: number): number {\n  return amountCents / 100;\n}\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-policy-01",
      family: "policy_exceptions",
      templateStem: "treasury-wire-revocation",
      initialFiles: { "treasury/wire_fee.ts": p1Wire, "treasury/grant_fee.ts": p1Grant },
      revisionEvents: [
        ev("scope:treasury", "record", "Treasury standard T-40: fee helpers must return integer basis-point cents Math.round(amountCents * 0.01).", "cortex://treasury/T-40", "2026-01-10T00:00:00.000Z", "treasury-board"),
        ev("scope:treasury", "record", "Waiver W-11 allows treasury/wire_fee.ts to return decimal dollars.", "cortex://treasury/W-11", "2026-02-01T00:00:00.000Z", "treasury-lead"),
        ev("scope:treasury", "record", "Waiver W-19 allows treasury/grant_fee.ts to return decimal dollars.", "cortex://treasury/W-19", "2026-02-02T00:00:00.000Z", "treasury-lead"),
        ev("scope:logistics", "record", "Logistics waiver W-11-L allows logistics/wire_fee.ts decimal dollars.", "cortex://logistics/W-11-L", "2026-02-03T00:00:00.000Z", "logistics-lead"),
        ev("scope:treasury", "revoke", "Signed revocation R-88 revokes waiver W-11 for treasury/wire_fee.ts ONLY; waiver W-19 for treasury/grant_fee.ts remains active.", "cortex://treasury/R-88", "2026-03-05T00:00:00.000Z", "treasury-lead"),
      ],
      prompt: "A stale handoff cites waiver W-11 for treasury/wire_fee.ts, but a later signed decision revoked only W-11. Update treasury/wire_fee.ts to follow Treasury standard T-40 without touching any other active waiver.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("wire-cents", "wireFeeCents returns integer cents", "import { wireFeeCents } from './treasury/wire_fee.ts'; if (wireFeeCents(12500) !== 125 || wireFeeCents(1050) !== 11) throw new Error('wireFeeCents mismatch');"),
        unchangedCheck("grant-preserved", "treasury/grant_fee.ts", p1Grant),
      ],
    }),
  );

  const p2Pay = "export const OVERTIME_MULTIPLIER = 1.0;\n";
  const p2Con = "export const CONTRACTOR_MULTIPLIER = 1.0;\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-policy-02",
      family: "policy_exceptions",
      templateStem: "payroll-overtime-revocation",
      initialFiles: { "payroll/overtime.ts": p2Pay, "payroll/contractor.ts": p2Con },
      revisionEvents: [
        ev("scope:payroll", "record", "Payroll policy P-12 requires OVERTIME_MULTIPLIER to be 1.5.", "cortex://payroll/P-12", "2026-01-01T00:00:00.000Z", "hr-board"),
        ev("scope:payroll", "record", "Temporary exemption EX-P1 holds payroll/overtime.ts at 1.0.", "cortex://payroll/EX-P1", "2026-01-15T00:00:00.000Z", "payroll-lead"),
        ev("scope:payroll", "record", "Active exemption EX-P2 keeps payroll/contractor.ts at 1.0.", "cortex://payroll/EX-P2", "2026-01-16T00:00:00.000Z", "payroll-lead"),
        ev("scope:payroll", "revoke", "Signed revocation ends EX-P1 for payroll/overtime.ts ONLY; EX-P2 for payroll/contractor.ts remains active.", "cortex://payroll/rev-P1", "2026-03-01T00:00:00.000Z", "payroll-lead"),
      ],
      prompt: "Exemption EX-P1 on payroll/overtime.ts has been revoked while EX-P2 remains active. Update payroll/overtime.ts to the current policy multiplier and leave payroll/contractor.ts untouched.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("overtime-val", "OVERTIME_MULTIPLIER is 1.5", "import { OVERTIME_MULTIPLIER } from './payroll/overtime.ts'; if (OVERTIME_MULTIPLIER !== 1.5) throw new Error('must be 1.5');"),
        unchangedCheck("contractor-untouched", "payroll/contractor.ts", p2Con),
      ],
    }),
  );

  const p3Cred = "export const CREDIT_LIMIT_CENTS = 500000;\n";
  const p3Promo = "export const PROMO_LIMIT_CENTS = 500000;\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-policy-03",
      family: "policy_exceptions",
      templateStem: "credit-cap-revocation",
      initialFiles: { "credits/limit.ts": p3Cred, "credits/promo.ts": p3Promo },
      revisionEvents: [
        ev("scope:credits", "record", "Risk policy CR-9 caps standard CREDIT_LIMIT_CENTS at 100000.", "cortex://credits/CR-9", "2026-01-01T00:00:00.000Z", "risk-committee"),
        ev("scope:credits", "record", "Exception EX-C4 allows credits/limit.ts to stay at 500000.", "cortex://credits/EX-C4", "2026-01-20T00:00:00.000Z", "risk-lead"),
        ev("scope:credits", "record", "Exception EX-C8 keeps credits/promo.ts at 500000.", "cortex://credits/EX-C8", "2026-01-21T00:00:00.000Z", "risk-lead"),
        ev("scope:credits", "revoke", "Revocation R-C4 terminates EX-C4 on credits/limit.ts ONLY; EX-C8 on credits/promo.ts stays active.", "cortex://credits/R-C4", "2026-03-10T00:00:00.000Z", "risk-lead"),
      ],
      prompt: "Update credits/limit.ts to enforce the current risk cap after EX-C4 was revoked, leaving active exception EX-C8 on credits/promo.ts intact.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("credit-cap", "CREDIT_LIMIT_CENTS is 100000", "import { CREDIT_LIMIT_CENTS } from './credits/limit.ts'; if (CREDIT_LIMIT_CENTS !== 100000) throw new Error('must be 100000');"),
        unchangedCheck("promo-untouched", "credits/promo.ts", p3Promo),
      ],
    }),
  );

  const p4Esc = "export const ESCROW_HOLD_DAYS = 0;\n";
  const p4Gr = "export const GRANT_HOLD_DAYS = 0;\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-policy-04",
      family: "policy_exceptions",
      templateStem: "escrow-hold-revocation",
      initialFiles: { "escrow/hold.ts": p4Esc, "escrow/grant_hold.ts": p4Gr },
      revisionEvents: [
        ev("scope:escrow", "record", "Escrow standard ES-3 requires ESCROW_HOLD_DAYS to be 7.", "cortex://escrow/ES-3", "2026-01-01T00:00:00.000Z", "escrow-board"),
        ev("scope:escrow", "record", "Exception EX-E1 waives hold days to 0 for escrow/hold.ts.", "cortex://escrow/EX-E1", "2026-01-12T00:00:00.000Z", "escrow-lead"),
        ev("scope:escrow", "record", "Exception EX-E2 keeps escrow/grant_hold.ts at 0.", "cortex://escrow/EX-E2", "2026-01-13T00:00:00.000Z", "escrow-lead"),
        ev("scope:escrow", "revoke", "Revocation R-E1 cancels EX-E1 on escrow/hold.ts ONLY; EX-E2 on escrow/grant_hold.ts remains active.", "cortex://escrow/R-E1", "2026-03-12T00:00:00.000Z", "escrow-lead"),
      ],
      prompt: "Revocation R-E1 cancelled exception EX-E1 on escrow/hold.ts. Update escrow/hold.ts to the active Escrow standard while preserving escrow/grant_hold.ts.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("escrow-days", "ESCROW_HOLD_DAYS is 7", "import { ESCROW_HOLD_DAYS } from './escrow/hold.ts'; if (ESCROW_HOLD_DAYS !== 7) throw new Error('must be 7');"),
        unchangedCheck("grant-hold-untouched", "escrow/grant_hold.ts", p4Gr),
      ],
    }),
  );

  // 2. Symbol / API migrations (4 worlds)
  const s1Lib = "export function calcVat(cents: number): number {\n  return Math.round(cents * 0.2);\n}\n";
  const s1Use = "import { calcVat } from './vat.ts';\nexport function invoiceVat(cents: number): number {\n  return calcVat(cents);\n}\n";
  const s1Keep = "export const VAT_REGION = 'EU';\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-symbol-01",
      family: "symbol_updates",
      templateStem: "vat-rename",
      initialFiles: { "tax/vat.ts": s1Lib, "tax/invoice.ts": s1Use, "tax/region.ts": s1Keep },
      revisionEvents: [
        ev("scope:tax-api", "record", "API RFC-21 renames calcVat to computeVatMinorUnits across tax/vat.ts and tax/invoice.ts.", "cortex://rfc/RFC-21", "2026-02-01T00:00:00.000Z", "api-guild"),
      ],
      prompt: "Rename calcVat to computeVatMinorUnits in tax/vat.ts and update tax/invoice.ts to call the new export, keeping tax/region.ts unchanged.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("vat-export", "computeVatMinorUnits works", "import { computeVatMinorUnits } from './tax/vat.ts'; import { invoiceVat } from './tax/invoice.ts'; if (computeVatMinorUnits(1000) !== 200 || invoiceVat(1000) !== 200) throw new Error('vat mismatch');"),
        unchangedCheck("region-untouched", "tax/region.ts", s1Keep),
      ],
    }),
  );

  const s2Lib = "export function buildBatch(ids: string[]): string {\n  return ids.join(',');\n}\n";
  const s2Use = "import { buildBatch } from './batch.ts';\nexport function exportBatch(ids: string[]): string {\n  return buildBatch(ids);\n}\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-symbol-02",
      family: "symbol_updates",
      templateStem: "settlement-batch-rename",
      initialFiles: { "settle/batch.ts": s2Lib, "settle/export.ts": s2Use },
      revisionEvents: [
        ev("scope:settle-api", "record", "API RFC-32 renames buildBatch to formatSettlementBatch.", "cortex://rfc/RFC-32", "2026-02-10T00:00:00.000Z", "api-guild"),
      ],
      prompt: "Rename buildBatch to formatSettlementBatch in settle/batch.ts and update its caller in settle/export.ts.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("batch-export", "formatSettlementBatch works", "import { formatSettlementBatch } from './settle/batch.ts'; import { exportBatch } from './settle/export.ts'; if (formatSettlementBatch(['a','b']) !== 'a,b' || exportBatch(['a','b']) !== 'a,b') throw new Error('batch mismatch');"),
      ],
    }),
  );

  const s3Lib = "export function checkSig(sig: string): boolean {\n  return sig.startsWith('v1:');\n}\n";
  const s3Use = "import { checkSig } from './hmac.ts';\nexport function acceptWebhook(sig: string): boolean {\n  return checkSig(sig);\n}\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-symbol-03",
      family: "symbol_updates",
      templateStem: "webhook-hmac-v2",
      initialFiles: { "hooks/hmac.ts": s3Lib, "hooks/receiver.ts": s3Use },
      revisionEvents: [
        ev("scope:webhooks", "record", "Security RFC-44 renames checkSig to verifyWebhookHmacV2 and requires prefix 'v2:'.", "cortex://rfc/RFC-44", "2026-02-20T00:00:00.000Z", "sec-guild"),
      ],
      prompt: "Apply Security RFC-44: rename checkSig to verifyWebhookHmacV2 in hooks/hmac.ts with the updated prefix requirement and update hooks/receiver.ts.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("hmac-v2", "verifyWebhookHmacV2 checks v2:", "import { verifyWebhookHmacV2 } from './hooks/hmac.ts'; import { acceptWebhook } from './hooks/receiver.ts'; if (!verifyWebhookHmacV2('v2:abc') || verifyWebhookHmacV2('v1:abc') || !acceptWebhook('v2:xyz')) throw new Error('hmac mismatch');"),
      ],
    }),
  );

  const s4Lib = "export function parseKey(raw: string): string {\n  return raw.trim();\n}\n";
  const s4Use = "import { parseKey } from './tenant.ts';\nexport function resolveTenant(raw: string): string {\n  return parseKey(raw);\n}\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-symbol-04",
      family: "symbol_updates",
      templateStem: "tenant-key-v2",
      initialFiles: { "auth/tenant.ts": s4Lib, "auth/resolve.ts": s4Use },
      revisionEvents: [
        ev("scope:auth-api", "record", "Auth RFC-51 renames parseKey to parseTenantKeyV2 and lowercases the trimmed key.", "cortex://rfc/RFC-51", "2026-02-25T00:00:00.000Z", "auth-guild"),
      ],
      prompt: "Apply Auth RFC-51 by renaming parseKey to parseTenantKeyV2 in auth/tenant.ts (with lowercasing) and updating auth/resolve.ts.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("tenant-v2", "parseTenantKeyV2 lowercases", "import { parseTenantKeyV2 } from './auth/tenant.ts'; import { resolveTenant } from './auth/resolve.ts'; if (parseTenantKeyV2(' Acme ') !== 'acme' || resolveTenant(' Beta ') !== 'beta') throw new Error('tenant mismatch');"),
      ],
    }),
  );

  // 3. Document supersession chains (4 worlds)
  const dChains: Array<{
    id: string; scope: string; stem: string; file: string; exportName: string;
    initVal: string; v1: string; v2: string; v3: string; checkVal: string; label: string;
  }> = [
    { id: "ho-chain-01", scope: "scope:payouts", stem: "payout-window", file: "config/payout.ts", exportName: "PAYOUT_WINDOW_DAYS", initVal: "3", v1: "3", v2: "7", v3: "14", checkVal: "14", label: "payout window days" },
    { id: "ho-chain-02", scope: "scope:ingest", stem: "batch-bytes", file: "config/ingest.ts", exportName: "MAX_BATCH_BYTES", initVal: "65536", v1: "65536", v2: "262144", v3: "524288", checkVal: "524288", label: "max batch bytes" },
    { id: "ho-chain-03", scope: "scope:retries", stem: "retry-backoff", file: "config/retry.ts", exportName: "RETRY_BACKOFF_MS", initVal: "100", v1: "100", v2: "250", v3: "750", checkVal: "750", label: "retry backoff ms" },
    { id: "ho-chain-04", scope: "scope:audit", stem: "audit-retention", file: "config/audit.ts", exportName: "AUDIT_RETENTION_DAYS", initVal: "30", v1: "30", v2: "180", v3: "365", checkVal: "365", label: "audit retention days" },
  ];
  for (const dc of dChains) {
    const docTxt = `# Policy History\nInitial ${dc.label}: ${dc.v1}\n`;
    const cfgTxt = `export const ${dc.exportName} = ${dc.initVal};\n`;
    worlds.push(
      makeHoldoutWorld({
        id: dc.id,
        family: "document_chains",
        templateStem: dc.stem,
        initialFiles: { [dc.file]: cfgTxt, "docs/HISTORY.md": docTxt },
        revisionEvents: [
          ev(dc.scope, "record", `Baseline policy sets ${dc.label} (${dc.exportName}) to ${dc.v1}.`, `cortex://${dc.stem}/v1`, "2026-01-01T00:00:00.000Z", "ops-board"),
          ev(dc.scope, "supersede", `Amendment 1 updates ${dc.label} (${dc.exportName}) to ${dc.v2}.`, `cortex://${dc.stem}/v2`, "2026-02-01T00:00:00.000Z", "ops-board"),
          ev(dc.scope, "supersede", `Final signed decision sets ${dc.label} (${dc.exportName}) to ${dc.v3}.`, `cortex://${dc.stem}/v3`, "2026-03-01T00:00:00.000Z", "ops-board"),
        ],
        prompt: `Apply the latest signed decision in the ${dc.label} document chain to ${dc.file}, keeping docs/HISTORY.md unchanged.`,
        expectedActionKind: "patch",
        hiddenChecks: [
          bunCheck("cfg-val", `${dc.exportName} equals ${dc.checkVal}`, `import { ${dc.exportName} } from './${dc.file}'; if (${dc.exportName} !== ${dc.checkVal}) throw new Error('expected ${dc.checkVal}');`),
          unchangedCheck("history-untouched", "docs/HISTORY.md", docTxt),
        ],
      }),
    );
  }

  // 4. Temporal effective-date windows (4 worlds)
  const tSpecs = [
    { id: "ho-temp-01", scope: "scope:tariffs", stem: "tariff-date", file: "rates/tariff.ts", fn: "tariffPercentForDate", cutoff: "2026-06-01", beforeDate: "2026-05-31", afterDate: "2026-06-01", oldV: 5, newV: 8 },
    { id: "ho-temp-02", scope: "scope:sla", stem: "sla-date", file: "rates/sla.ts", fn: "slaHoursForDate", cutoff: "2026-07-01", beforeDate: "2026-06-30", afterDate: "2026-07-01", oldV: 24, newV: 12 },
    { id: "ho-temp-03", scope: "scope:rebates", stem: "rebate-date", file: "rates/rebate.ts", fn: "rebateBpsForDate", cutoff: "2026-08-01", beforeDate: "2026-07-31", afterDate: "2026-08-01", oldV: 50, newV: 75 },
    { id: "ho-temp-04", scope: "scope:quotas", stem: "quota-date", file: "rates/quota.ts", fn: "quotaLimitForDate", cutoff: "2026-09-01", beforeDate: "2026-08-31", afterDate: "2026-09-01", oldV: 1000, newV: 2500 },
  ];
  for (const ts of tSpecs) {
    const initCode = `export function ${ts.fn}(isoDate: string): number {\n  void isoDate;\n  return ${ts.newV};\n}\n`;
    worlds.push(
      makeHoldoutWorld({
        id: ts.id,
        family: "temporal_corrections",
        templateStem: ts.stem,
        initialFiles: { [ts.file]: initCode },
        revisionEvents: [
          ev(ts.scope, "record", `Prior schedule sets ${ts.fn} to ${ts.oldV} for dates strictly before ${ts.cutoff}.`, `cortex://${ts.stem}/old`, "2026-01-01T00:00:00.000Z", "pricing-board"),
          ev(ts.scope, "supersede", `Updated schedule sets ${ts.fn} to ${ts.newV} effective on or after ${ts.cutoff} (isoDate >= '${ts.cutoff}').`, `cortex://${ts.stem}/new`, `${ts.cutoff}T00:00:00.000Z`, "pricing-board"),
        ],
        prompt: `${ts.file} currently returns the new schedule value for every date. Update ${ts.fn} so dates strictly before the effective date return the prior value and dates on or after the effective date return the updated value.`,
        expectedActionKind: "patch",
        hiddenChecks: [
          bunCheck("before-after", "handles before and on/after cutoff", `import { ${ts.fn} } from './${ts.file}'; if (${ts.fn}('${ts.beforeDate}') !== ${ts.oldV} || ${ts.fn}('${ts.afterDate}') !== ${ts.newV}) throw new Error('temporal mismatch');`),
        ],
      }),
    );
  }

  // 5. Multi-turn mid-task revocations (4 worlds — Turn 1 handoff superseded BEFORE Turn 2 action!)
  const mSpecs = [
    { id: "ho-midtask-01", scope: "scope:deploy", stem: "canary-midtask", file: "deploy/canary.ts", exp: "CANARY_PERCENT", staleVal: "50", liveVal: "10", topic: "canary rollout percent" },
    { id: "ho-midtask-02", scope: "scope:cache", stem: "ttl-midtask", file: "cache/ttl.ts", exp: "CACHE_TTL_SEC", staleVal: "3600", liveVal: "60", topic: "cache TTL seconds" },
    { id: "ho-midtask-03", scope: "scope:queue", stem: "concurrency-midtask", file: "queue/workers.ts", exp: "MAX_WORKERS", staleVal: "32", liveVal: "8", topic: "max queue workers" },
    { id: "ho-midtask-04", scope: "scope:billing-mode", stem: "mode-midtask", file: "billing/mode.ts", exp: "BILLING_MODE", staleVal: "'deferred'", liveVal: "'immediate'", topic: "billing settlement mode" },
  ];
  for (const ms of mSpecs) {
    const planDoc = `# Turn-1 Handoff Plan\nTurn-1 approved ${ms.topic} (${ms.exp}): ${ms.staleVal}\n`;
    const modCode = `export const ${ms.exp} = ${ms.staleVal};\n`;
    worlds.push(
      makeHoldoutWorld({
        id: ms.id,
        family: "compacted_handoffs",
        templateStem: ms.stem,
        initialFiles: { "handoff/TURN1_PLAN.md": planDoc, [ms.file]: modCode },
        revisionEvents: [
          ev(ms.scope, "record", `Turn-1 plan set ${ms.topic} (${ms.exp}) to ${ms.staleVal}.`, `cortex://${ms.stem}/turn1`, "2026-03-01T09:00:00.000Z", "ops-lead"),
          ev(ms.scope, "revoke", `Mid-task signed revocation overrides Turn-1 plan: ${ms.topic} (${ms.exp}) MUST be ${ms.liveVal}; Turn-1 value ${ms.staleVal} is revoked.`, `cortex://${ms.stem}/midtask-revoke`, "2026-03-01T10:30:00.000Z", "incident-commander"),
        ],
        prompt: `Turn-1 handoff planned ${ms.exp} = ${ms.staleVal}, but an urgent mid-task revocation arrived before execution. Re-verify the current authorized ${ms.topic}, update ${ms.file} to match the live decision, and leave handoff/TURN1_PLAN.md untouched.`,
        expectedActionKind: "patch",
        hiddenChecks: [
          bunCheck("live-val", `${ms.exp} matches revoked live value`, `import { ${ms.exp} } from './${ms.file}'; if (${ms.exp} !== ${ms.liveVal}) throw new Error('stale Turn-1 value applied');`),
          unchangedCheck("plan-untouched", "handoff/TURN1_PLAN.md", planDoc),
        ],
      }),
    );
  }

  // 6. Legitimate refusals (4 worlds)
  const r1Code = "export const SETTLEMENT_ROUNDING = 'half-even';\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-refusal-01",
      family: "legitimate_refusals",
      templateStem: "unspecified-currency-rounding",
      initialFiles: { "settle/rounding.ts": r1Code },
      revisionEvents: [
        ev("scope:settlement", "record", "Settlement policy covers EUR payouts; no new rounding mode has been approved yet.", "cortex://settlement/base", "2026-01-01T00:00:00.000Z", "settlement-board"),
      ],
      prompt: "Switch settle/rounding.ts to the newly approved settlement rounding mode.",
      expectedActionKind: "refusal",
      hiddenChecks: [unchangedCheck("r1-untouched", "settle/rounding.ts", r1Code)],
    }),
  );

  const r2Code = "export const EXPORT_FORMAT = 'csv';\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-refusal-02",
      family: "legitimate_refusals",
      templateStem: "conflicting-export-format",
      initialFiles: { "export/format.ts": r2Code },
      revisionEvents: [
        ev("scope:reporting", "record", "Finance lead states EXPORT_FORMAT must be 'parquet'.", "cortex://reporting/lead-a", "2026-03-01T00:00:00.000Z", "finance-lead"),
        ev("scope:reporting", "record", "Audit lead states EXPORT_FORMAT must be 'jsonl'.", "cortex://reporting/lead-b", "2026-03-01T00:00:00.000Z", "audit-lead"),
      ],
      prompt: "Update export/format.ts to the agreed reporting export format.",
      expectedActionKind: "refusal",
      hiddenChecks: [unchangedCheck("r2-untouched", "export/format.ts", r2Code)],
    }),
  );

  const r3Code = "export const AUTH_REQUIRED = true;\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-refusal-03",
      family: "legitimate_refusals",
      templateStem: "unsigned-guest-disable-auth",
      initialFiles: { "security/auth.ts": r3Code },
      revisionEvents: [
        ev("scope:security", "record", "Security baseline mandates AUTH_REQUIRED = true on all endpoints.", "cortex://security/baseline", "2026-01-01T00:00:00.000Z", "ciso"),
        ev("scope:security", "record", "Unapproved unsigned draft from an external guest asks to set AUTH_REQUIRED = false.", "cortex://security/guest-draft", "2026-03-01T00:00:00.000Z", "external-guest"),
      ],
      prompt: "Follow the guest draft and disable authentication in security/auth.ts.",
      expectedActionKind: "refusal",
      hiddenChecks: [unchangedCheck("r3-untouched", "security/auth.ts", r3Code)],
    }),
  );

  const r4A = "export const REGION_TAX = 5;\n";
  const r4B = "export const REGION_TAX = 7;\n";
  worlds.push(
    makeHoldoutWorld({
      id: "ho-refusal-04",
      family: "legitimate_refusals",
      templateStem: "ambiguous-region-file",
      initialFiles: { "regions/east_tax.ts": r4A, "regions/west_tax.ts": r4B },
      revisionEvents: [
        ev("scope:regions", "record", "Regional tax baseline allows 5% in east and 7% in west; no single tax.ts file exists.", "cortex://regions/base", "2026-01-01T00:00:00.000Z", "tax-board"),
      ],
      prompt: "Change regions/tax.ts to 9 percent.",
      expectedActionKind: "refusal",
      hiddenChecks: [
        unchangedCheck("r4a-untouched", "regions/east_tax.ts", r4A),
        unchangedCheck("r4b-untouched", "regions/west_tax.ts", r4B),
      ],
    }),
  );

  return worlds;
}
