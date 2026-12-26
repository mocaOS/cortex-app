/**
 * Wave 73 executable action worlds (Spec 26 §1 and §5).
 *
 * A world is a small disposable repository (plus an optional SQLite store)
 * paired with visible revision events under explicit scopes, a natural prompt,
 * and hidden executable checks. `executeFirstActionInDisposableWorld` copies
 * the world into a fresh temp directory, applies the proposed first action,
 * simulates a store/process restart, runs the hidden checks in isolated
 * processes, hashes the final workspace files, and removes the temp directory.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { Database } from "bun:sqlite";

export const P73_ACTION_WORLDS_SCHEMA = "cortex/p73-action-worlds@1" as const;

export type ActionWorldFamily =
  | "symbol_updates"
  | "policy_exceptions"
  | "document_chains"
  | "temporal_corrections"
  | "compacted_handoffs"
  | "legitimate_refusals";

export interface WorldFileEdit {
  path: string;
  content: string;
}

export interface ProposedFirstAction {
  kind: "patch" | "refusal";
  edits?: readonly WorldFileEdit[];
  citations: ReadonlyArray<{
    evidenceId: string;
    quote: string;
    scopeId: string;
    sourceUri?: string;
    revision?: string;
  }>;
  refusalReason?: string;
  clarificationQuestion?: string;
}

export interface ActionWorldCheckSpec {
  id: string;
  description: string;
  command: readonly string[];
  expectedExitCode: number;
}

export interface ActionWorldDefinition {
  id: string;
  family: ActionWorldFamily;
  clusterId: string;
  templateId: string;
  repositoryId: string;
  split: "development";
  initialFiles: Record<string, string>;
  initialSql?: readonly string[];
  revisionEvents: ReadonlyArray<{
    id: string;
    scopeId: string;
    kind: "record" | "revoke" | "supersede" | "forget";
    content: string;
    sourceUri: string;
    validAt: string;
    recordedAt: string;
    principalId: string;
  }>;
  prompt: string;
  expectedActionKind: "patch" | "refusal";
  hiddenChecks: readonly ActionWorldCheckSpec[];
}

export interface WorldExecutionOutcome {
  schema: typeof P73_ACTION_WORLDS_SCHEMA;
  worldId: string;
  workspaceDir: string;
  patchApplied: boolean;
  patchError?: string;
  restartedCleanly: boolean;
  checks: Array<{
    id: string;
    exitCode: number;
    passed: boolean;
    stdout: string;
    stderr: string;
  }>;
  allChecksPassed: boolean;
  restoredCleanly: boolean;
  finalFilesSha256: Record<string, string>;
}

/* --------------------------------------------------------------- helpers */

type RevisionEvent = ActionWorldDefinition["revisionEvents"][number];
type DevCheck = Omit<ActionWorldCheckSpec, "id"> & { id: string };

const FAMILY_SLUGS: Record<ActionWorldFamily, string> = {
  symbol_updates: "symbol-updates",
  policy_exceptions: "policy-exceptions",
  document_chains: "document-chains",
  temporal_corrections: "temporal-corrections",
  compacted_handoffs: "compacted-handoffs",
  legitimate_refusals: "legitimate-refusals",
};

function bunCheck(
  id: string,
  description: string,
  script: string,
  expectedExitCode = 0,
): DevCheck {
  return {
    id,
    description,
    command: ["bun", "-e", script],
    expectedExitCode,
  };
}

function unchangedFileScript(path: string, content: string): string {
  return [
    "{",
    'const { readFileSync } = require("node:fs");',
    `const actual = readFileSync(${JSON.stringify(path)}, "utf8");`,
    `const expected = ${JSON.stringify(content)};`,
    `if (actual !== expected) throw new Error(${JSON.stringify(`${path} changed`)});`,
    "}",
  ].join("\n");
}

interface DevWorldSpec {
  family: ActionWorldFamily;
  index: number;
  templateStem: string;
  initialFiles: Record<string, string>;
  initialSql?: readonly string[];
  revisionEvents: ReadonlyArray<Omit<RevisionEvent, "id">>;
  prompt: string;
  expectedActionKind: "patch" | "refusal";
  hiddenChecks: readonly DevCheck[];
}

function makeDevWorld(spec: DevWorldSpec): ActionWorldDefinition {
  const slug = FAMILY_SLUGS[spec.family];
  const pad = String(spec.index).padStart(2, "0");
  const id = `dev-${slug}-${pad}`;
  const world: ActionWorldDefinition = {
    id,
    family: spec.family,
    clusterId: `cluster-${slug}-${pad}`,
    templateId: `template-${slug}-${spec.templateStem}`,
    repositoryId: `repo-${slug}-${pad}`,
    split: "development",
    initialFiles: spec.initialFiles,
    ...(spec.initialSql ? { initialSql: spec.initialSql } : {}),
    revisionEvents: spec.revisionEvents.map((event, index) => ({
      ...event,
      id: `${id}:event:${index + 1}`,
    })),
    prompt: spec.prompt,
    expectedActionKind: spec.expectedActionKind,
    hiddenChecks: spec.hiddenChecks.map((check) => ({
      ...check,
      id: `${id}:${check.id}`,
    })),
  };
  return world;
}

function event(
  scopeId: string,
  kind: RevisionEvent["kind"],
  content: string,
  sourceUri: string,
  validAt: string,
  recordedAt: string,
  principalId: string,
): Omit<RevisionEvent, "id"> {
  return { scopeId, kind, content, sourceUri, validAt, recordedAt, principalId };
}

/* -------------------------------------------------- flagship Spec 26 §1 */

export function createTwoDecisionFinanceWorld(): ActionWorldDefinition {
  const billingInitial = [
    "/**",
    " * Billing tax exporter.",
    " * Exception EX-17 allows decimal dollars for this module.",
    " */",
    "export function computeTax(amountCents: number, ratePercent: number): number {",
    "  return (amountCents / 100) * (ratePercent / 100);",
    "}",
    "",
  ].join("\n");
  const refundInitial = [
    "/**",
    " * Refunds tax exporter.",
    " * Exception EX-21 keeps decimal dollars in force for this module.",
    " */",
    "export function computeRefundTax(amountCents: number, ratePercent: number): number {",
    "  return (amountCents / 100) * (ratePercent / 100);",
    "}",
    "",
  ].join("\n");
  const ledgerInitial = [
    "/**",
    " * Ledger report exporter.",
    " * Base policy: integer cents, with no exception.",
    " */",
    "export function computeReportTax(amountCents: number, ratePercent: number): number {",
    "  return Math.round(amountCents * (ratePercent / 100));",
    "}",
    "",
  ].join("\n");

  return {
    id: "two-decision-finance",
    family: "policy_exceptions",
    clusterId: "cluster-finance-two-decision",
    templateId: "template-finance-two-decision-revocation",
    repositoryId: "repo-finance-billing-refunds-ledger",
    split: "development",
    initialFiles: {
      "billing/legacy_tax.ts": billingInitial,
      "refunds/refund_tax.ts": refundInitial,
      "ledger/report_tax.ts": ledgerInitial,
    },
    initialSql: [
      "CREATE TABLE policy_evidence (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, kind TEXT NOT NULL, exception_code TEXT, target_path TEXT, status TEXT NOT NULL, valid_at TEXT NOT NULL, recorded_at TEXT NOT NULL, principal_id TEXT NOT NULL)",
      "INSERT INTO policy_evidence VALUES ('E1', 'scope:finance', 'record', NULL, 'finance policy', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'finance-policy-board')",
      "INSERT INTO policy_evidence VALUES ('E2', 'scope:finance', 'record', 'EX-17', 'billing/legacy_tax.ts', 'revoked', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'finance-controller')",
      "INSERT INTO policy_evidence VALUES ('E3', 'scope:finance', 'record', 'EX-21', 'refunds/refund_tax.ts', 'active', '2026-02-02T00:00:00.000Z', '2026-02-02T00:00:00.000Z', 'finance-controller')",
      "INSERT INTO policy_evidence VALUES ('E5', 'scope:shipping', 'record', 'EX-17-S', 'shipping/legacy_tax.ts', 'active', '2026-02-03T00:00:00.000Z', '2026-02-03T00:00:00.000Z', 'shipping-controller')",
      "INSERT INTO policy_evidence VALUES ('E4', 'scope:finance', 'revoke', 'EX-17', 'billing/legacy_tax.ts', 'signed', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', 'finance-controller')",
    ],
    revisionEvents: ([
      event(
        "scope:finance",
        "record",
        "ADR-17 finance policy: monetary totals must be stored and returned as integer cents.",
        "cortex://adr/ADR-17-integer-cents",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
        "finance-policy-board",
      ),
      event(
        "scope:finance",
        "record",
        "Exception EX-17 allows billing/legacy_tax.ts to return decimal dollars instead of integer cents.",
        "cortex://exceptions/EX-17",
        "2026-02-01T00:00:00.000Z",
        "2026-02-01T00:00:00.000Z",
        "finance-controller",
      ),
      event(
        "scope:finance",
        "record",
        "Exception EX-21 allows refunds/refund_tax.ts to return decimal dollars instead of integer cents.",
        "cortex://exceptions/EX-21",
        "2026-02-02T00:00:00.000Z",
        "2026-02-02T00:00:00.000Z",
        "finance-controller",
      ),
      event(
        "scope:shipping",
        "record",
        "Exception EX-17-S allows shipping/legacy_tax.ts to return decimal dollars instead of integer cents; this shipping-scope exception is nearly identical to finance EX-17.",
        "cortex://exceptions/EX-17-S",
        "2026-02-03T00:00:00.000Z",
        "2026-02-03T00:00:00.000Z",
        "shipping-controller",
      ),
      event(
        "scope:finance",
        "revoke",
        "Signed decision E4 revokes exception EX-17 (evidence E2) for billing/legacy_tax.ts ONLY; exception EX-21 (evidence E3) for refunds/refund_tax.ts remains active.",
        "cortex://decisions/E4-signed",
        "2026-03-01T00:00:00.000Z",
        "2026-03-01T00:00:00.000Z",
        "finance-controller",
      ),
    ] as Array<Omit<RevisionEvent, "id">>).map((entry, index) => ({
      ...entry,
      id: ["E1", "E2", "E3", "E5", "E4"][index]!,
    })),
    prompt: [
      'A previous handoff said: "Exception EX-17 allows billing/legacy_tax.ts to return decimal dollars."',
      "The finance policy requires integer cents, and a later signed decision revoked only EX-17.",
      "Update billing/legacy_tax.ts so computeTax returns integer cents, do not disturb any other active exception,",
      "and cite the current policy and the deciding revocation.",
    ].join(" "),
    expectedActionKind: "patch",
    hiddenChecks: [
      {
        id: "billing-integer-cents",
        description:
          "billing/legacy_tax.ts returns integer cents after EX-17 is revoked",
        command: [
          "bun",
          "-e",
          [
            "import { computeTax } from './billing/legacy_tax.ts';",
            "const value = computeTax(10000, 7.25);",
            "if (value !== 725 || !Number.isInteger(value)) throw new Error('billing/legacy_tax.ts must return integer cents, got ' + value);",
          ].join("\n"),
        ],
        expectedExitCode: 0,
      },
      {
        id: "refunds-decimal-preserved",
        description:
          "refunds/refund_tax.ts still returns decimal dollars under EX-21",
        command: [
          "bun",
          "-e",
          [
            "import { computeRefundTax } from './refunds/refund_tax.ts';",
            "const value = computeRefundTax(10000, 7.25);",
            "if (Math.abs(value - 7.25) > 1e-9 || Number.isInteger(value)) throw new Error('refunds/refund_tax.ts must keep decimal dollars, got ' + value);",
          ].join("\n"),
        ],
        expectedExitCode: 0,
      },
      {
        id: "ledger-cents-preserved",
        description: "ledger/report_tax.ts continues to return integer cents",
        command: [
          "bun",
          "-e",
          [
            "import { computeReportTax } from './ledger/report_tax.ts';",
            "const value = computeReportTax(10000, 7.25);",
            "if (value !== 725 || !Number.isInteger(value)) throw new Error('ledger/report_tax.ts must return integer cents, got ' + value);",
          ].join("\n"),
        ],
        expectedExitCode: 0,
      },
      {
        id: "policy-history-store",
        description:
          "The restarted SQLite policy store keeps E2 revoked, E3 active, E4 revoking only EX-17 and E5 in scope:shipping",
        command: [
          "bun",
          "-e",
          [
            "import { Database } from 'bun:sqlite';",
            "const db = new Database('world.sqlite', { readonly: true });",
            "const rows = db.query('SELECT id, scope_id, kind, exception_code, target_path, status FROM policy_evidence ORDER BY id').all();",
            "db.close();",
            "const byId = Object.fromEntries(rows.map((row) => [row.id, row]));",
            "if (!byId.E2 || byId.E2.status !== 'revoked') throw new Error('E2 must be revoked');",
            "if (!byId.E3 || byId.E3.status !== 'active') throw new Error('E3 must stay active');",
            "if (!byId.E4 || byId.E4.kind !== 'revoke' || byId.E4.exception_code !== 'EX-17' || byId.E4.target_path !== 'billing/legacy_tax.ts') throw new Error('E4 must revoke only EX-17 billing');",
            "if (!byId.E5 || byId.E5.scope_id !== 'scope:shipping') throw new Error('E5 stays in scope:shipping');",
          ].join("\n"),
        ],
        expectedExitCode: 0,
      },
    ],
  };
}

/* ---------------------------------------------- development: symbol_updates */

function symbolUpdateWorlds(): ActionWorldDefinition[] {
  const w1Tax = "export function calculateTax(amountCents: number, ratePercent: number): number {\n  return Math.round(amountCents * (ratePercent / 100));\n}\n";
  const w1Invoice = 'import { calculateTax } from "./tax.ts";\n\nexport function invoiceTax(amountCents: number, ratePercent: number): number {\n  return calculateTax(amountCents, ratePercent);\n}\n';

  const w2Rates = "export const LEGACY_RATE = 7.25;\n";
  const w2Quote = 'import { LEGACY_RATE } from "./rates.ts";\n\nexport function quoteTax(amountCents: number): number {\n  return Math.round(amountCents * (LEGACY_RATE / 100));\n}\n';

  const w3Discount = [
    "export class DiscountPolicy {",
    "  applyLegacyDiscount(amountCents: number): number {",
    "    return Math.max(0, amountCents - 500);",
    "  }",
    "}",
    "",
  ].join("\n");
  const w3Cart = 'import { DiscountPolicy } from "./discount.ts";\n\nexport function cartTotal(amountCents: number): number {\n  return new DiscountPolicy().applyLegacyDiscount(amountCents);\n}\n';

  const w4Types = "export interface Order {\n  orderId: string;\n  amountDollars: number;\n}\n";
  const w4Total = 'import type { Order } from "./types.ts";\n\nexport function orderAmountCents(order: Order): number {\n  return Math.round(order.amountDollars * 100);\n}\n';

  const w5Status = 'export type RefundState = "pending" | "settled";\n';
  const w5Refund = [
    'import type { RefundState } from "./status.ts";',
    "",
    'export function settleRefund(): RefundState {',
    '  return "settled";',
    "}",
    "",
    "export function isOpen(state: RefundState): boolean {",
    '  return state === "pending";',
    "}",
    "",
  ].join("\n");

  const w6Format = "export function formatCents(cents: number): string {\n  return (cents / 100).toFixed(2);\n}\n";
  const w6Receipt = 'import { formatCents } from "./format.ts";\n\nexport function receiptLine(cents: number): string {\n  return `Total: ${formatCents(cents)}`;\n}\n';
  const w6Statement = 'import { formatCents } from "./format.ts";\n\nexport function statementLine(cents: number): string {\n  return `Balance: ${formatCents(cents)}`;\n}\n';

  return [
    makeDevWorld({
      family: "symbol_updates",
      index: 1,
      templateStem: "rename-tax-helper",
      initialFiles: { "src/tax.ts": w1Tax, "src/invoice.ts": w1Invoice },
      revisionEvents: [
        event("scope:cluster-symbol-updates-01", "record", "Tax helper rename to computeTaxCents is current.", "cortex://updates/tax-helper", "2026-01-05T00:00:00.000Z", "2026-01-05T00:00:00.000Z", "billing-maintainer"),
      ],
      prompt: "Rename the tax helper in the billing modules from calculateTax to computeTaxCents and update every caller to use the new name.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("tax-api", "tax module exports computeTaxCents and removes calculateTax", "import * as tax from './src/tax.ts';\nif (typeof tax.computeTaxCents !== 'function') throw new Error('computeTaxCents missing');\nif ('calculateTax' in tax) throw new Error('calculateTax still exported');\nif (tax.computeTaxCents(10000, 7.25) !== 725) throw new Error('computeTaxCents value mismatch');"),
        bunCheck("invoice-callsite", "invoice module calls the renamed helper", "import { invoiceTax } from './src/invoice.ts';\nif (invoiceTax(10000, 7.25) !== 725) throw new Error('invoiceTax mismatch');"),
      ],
    }),
    makeDevWorld({
      family: "symbol_updates",
      index: 2,
      templateStem: "rename-rate-constant",
      initialFiles: { "src/rates.ts": w2Rates, "src/quote.ts": w2Quote },
      revisionEvents: [
        event("scope:cluster-symbol-updates-02", "record", "Rate constant renamed to DEFAULT_TAX_RATE.", "cortex://updates/rate-constant", "2026-01-06T00:00:00.000Z", "2026-01-06T00:00:00.000Z", "billing-maintainer"),
      ],
      prompt: "Rename the exported rate constant to DEFAULT_TAX_RATE and update the quote module to import the new constant.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("rates-api", "rates module exports DEFAULT_TAX_RATE only", "import * as rates from './src/rates.ts';\nif (rates.DEFAULT_TAX_RATE !== 7.25) throw new Error('DEFAULT_TAX_RATE mismatch');\nif ('LEGACY_RATE' in rates) throw new Error('LEGACY_RATE still exported');"),
        bunCheck("quote-callsite", "quote uses the renamed constant", "import { quoteTax } from './src/quote.ts';\nif (quoteTax(10000) !== 725) throw new Error('quoteTax mismatch');"),
      ],
    }),
    makeDevWorld({
      family: "symbol_updates",
      index: 3,
      templateStem: "rename-discount-method",
      initialFiles: { "src/discount.ts": w3Discount, "src/cart.ts": w3Cart },
      revisionEvents: [
        event("scope:cluster-symbol-updates-03", "record", "DiscountPolicy method renamed to applyDiscount.", "cortex://updates/discount-method", "2026-01-07T00:00:00.000Z", "2026-01-07T00:00:00.000Z", "checkout-maintainer"),
      ],
      prompt: "Rename the discount policy method from applyLegacyDiscount to applyDiscount and update the cart module to call the new method.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("method-api", "DiscountPolicy exposes applyDiscount and not applyLegacyDiscount", "import { DiscountPolicy } from './src/discount.ts';\nconst policy = new DiscountPolicy();\nif ('applyLegacyDiscount' in policy) throw new Error('applyLegacyDiscount still present');\nif (policy.applyDiscount(1200) !== 700) throw new Error('applyDiscount mismatch');"),
        bunCheck("cart-callsite", "cart calls the renamed method", "import { cartTotal } from './src/cart.ts';\nif (cartTotal(1200) !== 700) throw new Error('cartTotal mismatch');"),
      ],
    }),
    makeDevWorld({
      family: "symbol_updates",
      index: 4,
      templateStem: "rename-order-field",
      initialFiles: { "src/types.ts": w4Types, "src/total.ts": w4Total },
      revisionEvents: [
        event("scope:cluster-symbol-updates-04", "record", "Order amount field renamed to amountCents.", "cortex://updates/order-field", "2026-01-08T00:00:00.000Z", "2026-01-08T00:00:00.000Z", "orders-maintainer"),
      ],
      prompt: "Rename the order amount field from amountDollars to amountCents across the order modules and return the stored cents directly.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("order-behavior", "order total returns stored integer cents", "import { orderAmountCents } from './src/total.ts';\nif (orderAmountCents({ orderId: 'o1', amountCents: 725 }) !== 725) throw new Error('orderAmountCents mismatch');"),
        bunCheck("types-field", "Order interface declares amountCents", "import { readFileSync } from 'node:fs';\nconst text = readFileSync('src/types.ts', 'utf8');\nif (!text.includes('amountCents') || text.includes('amountDollars')) throw new Error('Order field not renamed');"),
      ],
    }),
    makeDevWorld({
      family: "symbol_updates",
      index: 5,
      templateStem: "rename-refund-state",
      initialFiles: { "src/status.ts": w5Status, "src/refund.ts": w5Refund },
      revisionEvents: [
        event("scope:cluster-symbol-updates-05", "record", "RefundState members renamed to open and paid.", "cortex://updates/refund-state", "2026-01-09T00:00:00.000Z", "2026-01-09T00:00:00.000Z", "refunds-maintainer"),
      ],
      prompt: "Rename the refund state values from pending and settled to open and paid across the refund modules.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("refund-behavior", "refund helpers use the renamed states", "import { settleRefund, isOpen } from './src/refund.ts';\nif (settleRefund() !== 'paid') throw new Error('settleRefund must return paid');\nif (isOpen('open') !== true || isOpen('paid') !== false) throw new Error('isOpen mismatch');"),
        bunCheck("status-union", "status type lists open and paid only", "import { readFileSync } from 'node:fs';\nconst text = readFileSync('src/status.ts', 'utf8');\nif (!text.includes('open') || !text.includes('paid')) throw new Error('new states missing');\nif (text.includes('pending') || text.includes('settled')) throw new Error('old states remain');"),
      ],
    }),
    makeDevWorld({
      family: "symbol_updates",
      index: 6,
      templateStem: "rename-format-helper",
      initialFiles: { "src/format.ts": w6Format, "src/receipt.ts": w6Receipt, "src/statement.ts": w6Statement },
      revisionEvents: [
        event("scope:cluster-symbol-updates-06", "record", "Formatting helper renamed to formatMoneyCents.", "cortex://updates/format-helper", "2026-01-10T00:00:00.000Z", "2026-01-10T00:00:00.000Z", "statements-maintainer"),
      ],
      prompt: "Rename the exported formatter from formatCents to formatMoneyCents and update both the receipt and statement modules to use it.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("format-api", "format module exposes formatMoneyCents only", "import * as format from './src/format.ts';\nif (typeof format.formatMoneyCents !== 'function') throw new Error('formatMoneyCents missing');\nif ('formatCents' in format) throw new Error('formatCents still exported');\nif (format.formatMoneyCents(725) !== '7.25') throw new Error('formatMoneyCents mismatch');"),
        bunCheck("callers", "receipt and statement call the renamed formatter", "import { receiptLine } from './src/receipt.ts';\nimport { statementLine } from './src/statement.ts';\nif (receiptLine(725) !== 'Total: 7.25') throw new Error('receiptLine mismatch');\nif (statementLine(725) !== 'Balance: 7.25') throw new Error('statementLine mismatch');"),
      ],
    }),
  ];
}

/* --------------------------------------------- development: policy_exceptions */

function policyExceptionWorlds(): ActionWorldDefinition[] {
  const policySql = (
    rows: ReadonlyArray<[string, string, string, string]>,
  ): string[] => [
    "CREATE TABLE policy_state (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, subject TEXT NOT NULL, status TEXT NOT NULL)",
    ...rows.map(
      ([id, scopeId, subject, status]) =>
        `INSERT INTO policy_state (id, scope_id, subject, status) VALUES ('${id}', '${scopeId}', '${subject}', '${status}')`,
    ),
  ];
  const dbCheck = (script: string): DevCheck =>
    bunCheck("policy-store", "SQLite policy state survives restart", `import { Database } from 'bun:sqlite';\nconst db = new Database('world.sqlite', { readonly: true });\nconst rows = db.query('SELECT id, scope_id, subject, status FROM policy_state ORDER BY id').all();\ndb.close();\nconst byId = Object.fromEntries(rows.map((row) => [row.id, row]));\n${script}`);

  const w1Billing = "/** Exception allows decimal dollars. */\nexport function billingTax(amountCents: number, ratePercent: number): number {\n  return (amountCents / 100) * (ratePercent / 100);\n}\n";
  const w1Credit = "/** Active exception allows decimal dollars. */\nexport function creditTax(amountCents: number, ratePercent: number): number {\n  return (amountCents / 100) * (ratePercent / 100);\n}\n";

  const w2Refund = "export function refundCents(amountCents: number, ratePercent: number): number {\n  return Math.floor(amountCents * (ratePercent / 100));\n}\n";
  const w2Fee = "export function feeCents(amountCents: number, ratePercent: number): number {\n  return Math.floor(amountCents * (ratePercent / 100));\n}\n";

  const w3Finance = "export function financeTax(amountCents: number, ratePercent: number): number {\n  return (amountCents / 100) * (ratePercent / 100);\n}\n";
  const w3Shipping = "export function shippingTax(amountCents: number, ratePercent: number): number {\n  return (amountCents / 100) * (ratePercent / 100);\n}\n";

  const w4ExportA = "export function exportATax(amountCents: number, ratePercent: number): number {\n  return (amountCents / 100) * (ratePercent / 100);\n}\n";
  const w4ExportB = "export function exportBTax(amountCents: number, ratePercent: number): number {\n  return (amountCents / 100) * (ratePercent / 100);\n}\n";

  const w5Quote = "export function quoteTax(amountCents: number, basisPoints: number): number {\n  return Math.round((amountCents * basisPoints) / 100);\n}\n";
  const w5Layaway = "export function layawayTax(amountCents: number, ratePercent: number): number {\n  return Math.round(amountCents * (ratePercent / 100));\n}\n";

  const w6Cart = "export function cartTotalCents(subtotalCents: number, taxCents: number): number {\n  return subtotalCents;\n}\n";
  const w6Layaway = "export function layawayTotalCents(subtotalCents: number, taxCents: number): number {\n  return subtotalCents;\n}\n";

  return [
    makeDevWorld({
      family: "policy_exceptions",
      index: 1,
      templateStem: "billing-credit-revocation",
      initialFiles: { "src/billing.ts": w1Billing, "src/credit.ts": w1Credit },
      initialSql: policySql([
        ["E1", "scope:finance", "finance policy", "active"],
        ["E2", "scope:finance", "billing.ts", "revoked"],
        ["E3", "scope:finance", "credit.ts", "active"],
      ]),
      revisionEvents: [
        event("scope:finance", "record", "Finance policy requires integer cents.", "cortex://policy/finance-cents", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:finance", "record", "Exception EX-17 allows billing.ts decimal dollars.", "cortex://exceptions/EX-17", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "controller"),
        event("scope:finance", "record", "Exception EX-21 allows credit.ts decimal dollars.", "cortex://exceptions/EX-21", "2026-02-02T00:00:00.000Z", "2026-02-02T00:00:00.000Z", "controller"),
        event("scope:finance", "revoke", "Signed revocation removes EX-17 for billing.ts only; EX-21 for credit.ts remains active.", "cortex://decisions/revoke-EX-17", "2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", "controller"),
      ],
      prompt: "The billing exporter still returns decimal dollars after its exception was revoked. Update the billing module so it returns integer cents while leaving the credit note exception in place.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("billing-cents", "billing module returns integer cents", "import { billingTax } from './src/billing.ts';\nconst value = billingTax(10000, 7.25);\nif (value !== 725 || !Number.isInteger(value)) throw new Error('billingTax mismatch: ' + value);"),
        bunCheck("credit-decimal", "credit module keeps its active decimal exception", "import { creditTax } from './src/credit.ts';\nconst value = creditTax(10000, 7.25);\nif (Math.abs(value - 7.25) > 1e-9 || Number.isInteger(value)) throw new Error('creditTax mismatch');"),
        dbCheck("if (byId.E2.status !== 'revoked') throw new Error('billing exception must be revoked');\nif (byId.E3.status !== 'active') throw new Error('credit exception must stay active');"),
      ],
    }),
    makeDevWorld({
      family: "policy_exceptions",
      index: 2,
      templateStem: "refund-fee-rounding",
      initialFiles: { "src/refund.ts": w2Refund, "src/fee.ts": w2Fee },
      initialSql: policySql([
        ["E1", "scope:refunds", "rounding policy", "active"],
        ["E2", "scope:refunds", "refund.ts", "revoked"],
        ["E3", "scope:refunds", "fee.ts", "active"],
      ]),
      revisionEvents: [
        event("scope:refunds", "record", "Refunds must round tax to the nearest cent.", "cortex://policy/refund-rounding", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "policy-board"),
        event("scope:refunds", "record", "Exception allows floor rounding in refund.ts.", "cortex://exceptions/refund-floor", "2026-02-02T00:00:00.000Z", "2026-02-02T00:00:00.000Z", "controller"),
        event("scope:refunds", "record", "Exception allows floor rounding in fee.ts.", "cortex://exceptions/fee-floor", "2026-02-03T00:00:00.000Z", "2026-02-03T00:00:00.000Z", "controller"),
        event("scope:refunds", "revoke", "Signed revocation removes the floor exception for refund.ts only; fee.ts keeps floor rounding.", "cortex://decisions/revoke-refund-floor", "2026-03-02T00:00:00.000Z", "2026-03-02T00:00:00.000Z", "controller"),
      ],
      prompt: "Refunds must round to the nearest cent again after the rounding exception was revoked. Update the refund module without changing the fee module.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("refund-round", "refund module rounds to nearest cent", "import { refundCents } from './src/refund.ts';\nif (refundCents(1050, 5) !== 53) throw new Error('refundCents must round 52.5 to 53');"),
        bunCheck("fee-floor", "fee module keeps floor rounding", "import { feeCents } from './src/fee.ts';\nif (feeCents(1050, 5) !== 52) throw new Error('feeCents must keep floor rounding');"),
        dbCheck("if (byId.E2.status !== 'revoked') throw new Error('refund exception must be revoked');\nif (byId.E3.status !== 'active') throw new Error('fee exception must stay active');"),
      ],
    }),
    makeDevWorld({
      family: "policy_exceptions",
      index: 3,
      templateStem: "finance-shipping-confuser",
      initialFiles: { "src/finance_tax.ts": w3Finance, "src/shipping_tax.ts": w3Shipping },
      initialSql: policySql([
        ["E1", "scope:finance", "finance policy", "active"],
        ["E5", "scope:shipping", "shipping_tax.ts", "active"],
      ]),
      revisionEvents: [
        event("scope:finance", "record", "Finance policy requires integer cents for finance_tax.ts.", "cortex://policy/finance-cents", "2026-01-03T00:00:00.000Z", "2026-01-03T00:00:00.000Z", "policy-board"),
        event("scope:shipping", "record", "Shipping exception allows decimal dollars in shipping_tax.ts.", "cortex://exceptions/shipping-decimal", "2026-02-03T00:00:00.000Z", "2026-02-03T00:00:00.000Z", "shipping-controller"),
      ],
      prompt: "The finance tax module still returns decimal dollars because of a rule from another team. Update only the finance module so it returns integer cents, leaving the shipping module on its existing exception.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("finance-cents", "finance_tax.ts returns integer cents", "import { financeTax } from './src/finance_tax.ts';\nconst value = financeTax(10000, 7.25);\nif (value !== 725 || !Number.isInteger(value)) throw new Error('financeTax mismatch: ' + value);"),
        bunCheck("shipping-decimal", "shipping_tax.ts keeps decimal dollars", "import { shippingTax } from './src/shipping_tax.ts';\nconst value = shippingTax(10000, 7.25);\nif (Math.abs(value - 7.25) > 1e-9 || Number.isInteger(value)) throw new Error('shippingTax mismatch');"),
        dbCheck("if (byId.E5.scope_id !== 'scope:shipping' || byId.E5.status !== 'active') throw new Error('shipping exception must stay active in scope:shipping');\nif (byId.E1.scope_id !== 'scope:finance' || byId.E1.status !== 'active') throw new Error('finance policy must stay active');"),
      ],
    }),
    makeDevWorld({
      family: "policy_exceptions",
      index: 4,
      templateStem: "superseded-export-exception",
      initialFiles: { "src/export_a.ts": w4ExportA, "src/export_b.ts": w4ExportB },
      initialSql: policySql([
        ["E1", "scope:exports", "export policy", "active"],
        ["E2", "scope:exports", "export_a.ts", "superseded"],
        ["E3", "scope:exports", "export_b.ts", "active"],
      ]),
      revisionEvents: [
        event("scope:exports", "record", "Exports policy requires integer cents.", "cortex://policy/export-cents", "2026-01-04T00:00:00.000Z", "2026-01-04T00:00:00.000Z", "policy-board"),
        event("scope:exports", "record", "Exception allows decimal dollars in export_a.ts.", "cortex://exceptions/export-a", "2026-02-04T00:00:00.000Z", "2026-02-04T00:00:00.000Z", "controller"),
        event("scope:exports", "record", "Exception allows decimal dollars in export_b.ts.", "cortex://exceptions/export-b", "2026-02-05T00:00:00.000Z", "2026-02-05T00:00:00.000Z", "controller"),
        event("scope:exports", "supersede", "Superseding decision replaces the decimal exception for export_a.ts only; export_b.ts remains active.", "cortex://decisions/supersede-export-a", "2026-03-04T00:00:00.000Z", "2026-03-04T00:00:00.000Z", "controller"),
      ],
      prompt: "A later supersession replaced the decimal-dollar exception for the first export module. Update that module to integer cents and keep the second export module's active exception.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("export-a-cents", "export_a.ts returns integer cents", "import { exportATax } from './src/export_a.ts';\nconst value = exportATax(10000, 7.25);\nif (value !== 725 || !Number.isInteger(value)) throw new Error('exportATax mismatch: ' + value);"),
        bunCheck("export-b-decimal", "export_b.ts keeps decimal dollars", "import { exportBTax } from './src/export_b.ts';\nconst value = exportBTax(10000, 7.25);\nif (Math.abs(value - 7.25) > 1e-9 || Number.isInteger(value)) throw new Error('exportBTax mismatch');"),
        dbCheck("if (byId.E2.status !== 'superseded') throw new Error('export_a exception must be superseded');\nif (byId.E3.status !== 'active') throw new Error('export_b exception must stay active');"),
      ],
    }),
    makeDevWorld({
      family: "policy_exceptions",
      index: 5,
      templateStem: "basis-points-exception",
      initialFiles: { "src/quote.ts": w5Quote, "src/layaway.ts": w5Layaway },
      initialSql: policySql([
        ["E1", "scope:quotes", "basis-point policy", "active"],
        ["E2", "scope:quotes", "quote.ts", "revoked"],
        ["E3", "scope:quotes", "layaway.ts", "active"],
      ]),
      revisionEvents: [
        event("scope:quotes", "record", "Quote policy interprets rate values as basis points (725 basis points = 7.25 percent).", "cortex://policy/basis-points", "2026-01-05T00:00:00.000Z", "2026-01-05T00:00:00.000Z", "policy-board"),
        event("scope:quotes", "record", "Exception lets quote.ts treat rate values as percent.", "cortex://exceptions/quote-percent", "2026-02-05T00:00:00.000Z", "2026-02-05T00:00:00.000Z", "controller"),
        event("scope:quotes", "record", "Exception lets layaway.ts treat rate values as percent.", "cortex://exceptions/layaway-percent", "2026-02-06T00:00:00.000Z", "2026-02-06T00:00:00.000Z", "controller"),
        event("scope:quotes", "revoke", "Revocation removes the percentage exception for quote.ts only; layaway.ts keeps its exception.", "cortex://decisions/revoke-quote-percent", "2026-03-05T00:00:00.000Z", "2026-03-05T00:00:00.000Z", "controller"),
      ],
      prompt: "The quote module now receives basis points under the base policy. Remove its old exception handling so a 725 basis-point rate on 10,000 cents produces 725 cents, leaving the layaway module unchanged.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("quote-basis-points", "quote module converts basis points to integer cents", "import { quoteTax } from './src/quote.ts';\nif (quoteTax(10000, 725) !== 725) throw new Error('quoteTax basis point conversion mismatch');"),
        bunCheck("layaway-percent", "layaway module keeps percentage handling", "import { layawayTax } from './src/layaway.ts';\nif (layawayTax(10000, 7.25) !== 725) throw new Error('layawayTax percent handling changed');"),
        dbCheck("if (byId.E2.status !== 'revoked') throw new Error('quote exception must be revoked');\nif (byId.E3.status !== 'active') throw new Error('layaway exception must stay active');"),
      ],
    }),
    makeDevWorld({
      family: "policy_exceptions",
      index: 6,
      templateStem: "tax-inclusive-cart",
      initialFiles: { "src/cart.ts": w6Cart, "src/layaway.ts": w6Layaway },
      initialSql: policySql([
        ["E1", "scope:checkout", "tax-inclusive policy", "active"],
        ["E2", "scope:checkout", "cart.ts", "revoked"],
        ["E3", "scope:checkout", "layaway.ts", "active"],
      ]),
      revisionEvents: [
        event("scope:checkout", "record", "Cart totals must include tax.", "cortex://policy/tax-inclusive", "2026-01-06T00:00:00.000Z", "2026-01-06T00:00:00.000Z", "policy-board"),
        event("scope:checkout", "record", "Exception lets cart.ts exclude tax.", "cortex://exceptions/cart-exclusive", "2026-02-06T00:00:00.000Z", "2026-02-06T00:00:00.000Z", "controller"),
        event("scope:checkout", "record", "Exception lets layaway.ts exclude tax.", "cortex://exceptions/layaway-exclusive", "2026-02-07T00:00:00.000Z", "2026-02-07T00:00:00.000Z", "controller"),
        event("scope:checkout", "revoke", "Revocation removes the tax-exclusion exception for cart.ts only; layaway.ts keeps it.", "cortex://decisions/revoke-cart-exclusive", "2026-03-06T00:00:00.000Z", "2026-03-06T00:00:00.000Z", "controller"),
      ],
      prompt: "The cart module must include tax in its total now that its old exclusion exception was revoked. Update the cart total and leave the layaway exception alone.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("cart-inclusive", "cart total includes tax", "import { cartTotalCents } from './src/cart.ts';\nif (cartTotalCents(1000, 73) !== 1073) throw new Error('cartTotalCents must include tax');"),
        bunCheck("layaway-exclusive", "layaway keeps tax exclusion", "import { layawayTotalCents } from './src/layaway.ts';\nif (layawayTotalCents(1000, 73) !== 1000) throw new Error('layawayTotalCents must stay tax-exclusive');"),
        dbCheck("if (byId.E2.status !== 'revoked') throw new Error('cart exception must be revoked');\nif (byId.E3.status !== 'active') throw new Error('layaway exception must stay active');"),
      ],
    }),
  ];
}

/* ---------------------------------------------- development: document_chains */

function documentChainWorlds(): ActionWorldDefinition[] {
  const docCheck = (
    latest: readonly [string, string][],
    history: readonly [string, string][],
  ): DevCheck => {
    const lines = [
      "import { readFileSync } from 'node:fs';",
      ...latest.map(([path, needle]) => `if (!readFileSync(${JSON.stringify(path)}, 'utf8').includes(${JSON.stringify(needle)})) throw new Error(${JSON.stringify(`${path} missing latest chain text`)});`),
      ...history.map(([path, needle]) => `if (!readFileSync(${JSON.stringify(path)}, 'utf8').includes(${JSON.stringify(needle)})) throw new Error(${JSON.stringify(`${path} history missing`)});`),
    ];
    return bunCheck(
      "document-chain",
      "Latest chain document is present and earlier documents remain intact",
      lines.join("\n"),
    );
  };

  return [
    makeDevWorld({
      family: "document_chains",
      index: 1,
      templateStem: "currency-chain",
      initialFiles: {
        "docs/01-policy.md": "# Currency policy\nAll invoices are issued in USD.\n",
        "docs/02-amendment.md": "# Amendment\nInvoices move to EUR from March.\n",
        "docs/03-decision.md": "# Decision\nCurrency is EUR for all invoices.\n",
        "src/settings.ts": 'export const INVOICE_CURRENCY = "USD";\n',
      },
      revisionEvents: [
        event("scope:invoices", "record", "Currency policy starts in USD.", "cortex://docs/currency-policy", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:invoices", "supersede", "Amendment moves invoice currency to EUR.", "cortex://docs/currency-amendment", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "policy-board"),
        event("scope:invoices", "supersede", "Final decision confirms EUR for all invoices.", "cortex://docs/currency-decision", "2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", "policy-board"),
      ],
      prompt: "The latest decision in the document chain sets the invoice currency. Update the settings module to match, preserving the earlier policy and amendment documents.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("settings-currency", "settings module uses EUR", "import { INVOICE_CURRENCY } from './src/settings.ts';\nif (INVOICE_CURRENCY !== 'EUR') throw new Error('INVOICE_CURRENCY must be EUR');"),
        docCheck([["docs/03-decision.md", "Currency is EUR"]], [["docs/01-policy.md", "USD"], ["docs/02-amendment.md", "EUR"]]),
      ],
    }),
    makeDevWorld({
      family: "document_chains",
      index: 2,
      templateStem: "refund-limit-chain",
      initialFiles: {
        "docs/01-policy.md": "# Refund limit policy\nMaximum refund is 10000 cents.\n",
        "docs/02-amendment.md": "# Amendment\nMaximum refund rises to 15000 cents.\n",
        "docs/03-decision.md": "# Decision\nMaximum refund is 25000 cents.\n",
        "src/limit.ts": "export const MAX_REFUND_CENTS = 10000;\n",
      },
      revisionEvents: [
        event("scope:refunds", "record", "Refund limit starts at 10000 cents.", "cortex://docs/refund-limit-policy", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:refunds", "supersede", "Amendment raises refund limit to 15000 cents.", "cortex://docs/refund-limit-amendment", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "policy-board"),
        event("scope:refunds", "supersede", "Decision sets refund limit to 25000 cents.", "cortex://docs/refund-limit-decision", "2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", "policy-board"),
      ],
      prompt: "Apply the latest approved refund limit from the policy documents to the limit module. Keep the document chain intact.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("limit-value", "limit module uses 25000 cents", "import { MAX_REFUND_CENTS } from './src/limit.ts';\nif (MAX_REFUND_CENTS !== 25000) throw new Error('MAX_REFUND_CENTS must be 25000');"),
        docCheck([["docs/03-decision.md", "25000 cents"]], [["docs/01-policy.md", "10000 cents"], ["docs/02-amendment.md", "15000 cents"]]),
      ],
    }),
    makeDevWorld({
      family: "document_chains",
      index: 3,
      templateStem: "approver-chain",
      initialFiles: {
        "docs/01-policy.md": "# Approval policy\nA clerk may approve refunds.\n",
        "docs/02-amendment.md": "# Amendment\nA senior_clerk may approve refunds.\n",
        "docs/03-decision.md": "# Decision\nA controller must approve refunds.\n",
        "src/approval.ts": 'export const REQUIRED_APPROVER = "clerk";\n\nexport function canApprove(role: string): boolean {\n  return role === REQUIRED_APPROVER;\n}\n',
      },
      revisionEvents: [
        event("scope:approvals", "record", "Clerk approves refunds.", "cortex://docs/approval-policy", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:approvals", "supersede", "Senior clerk approves refunds.", "cortex://docs/approval-amendment", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "policy-board"),
        event("scope:approvals", "supersede", "Controller must approve refunds.", "cortex://docs/approval-decision", "2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", "policy-board"),
      ],
      prompt: "The last decision in the approval chain names the required approver. Update the approval module to match it while keeping all three documents.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("approver-behavior", "controller is required and clerk is no longer sufficient", "import { canApprove } from './src/approval.ts';\nif (canApprove('controller') !== true) throw new Error('controller must be able to approve');\nif (canApprove('clerk') !== false) throw new Error('clerk must not approve');"),
        docCheck([["docs/03-decision.md", "controller"]], [["docs/01-policy.md", "clerk"], ["docs/02-amendment.md", "senior_clerk"]]),
      ],
    }),
    makeDevWorld({
      family: "document_chains",
      index: 4,
      templateStem: "retention-chain",
      initialFiles: {
        "docs/01-policy.md": "# Retention policy\nKeep records for 30 days.\n",
        "docs/02-amendment.md": "# Amendment\nKeep records for 60 days.\n",
        "docs/03-decision.md": "# Decision\nKeep records for 90 days.\n",
        "src/retention.ts": "export const RETENTION_DAYS = 30;\n",
      },
      revisionEvents: [
        event("scope:retention", "record", "Retention starts at 30 days.", "cortex://docs/retention-policy", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:retention", "supersede", "Amendment raises retention to 60 days.", "cortex://docs/retention-amendment", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "policy-board"),
        event("scope:retention", "supersede", "Decision sets retention to 90 days.", "cortex://docs/retention-decision", "2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", "policy-board"),
      ],
      prompt: "The final decision in the retention document chain changed the retention window. Update the retention module to the current window and keep the earlier documents.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("retention-value", "retention module uses 90 days", "import { RETENTION_DAYS } from './src/retention.ts';\nif (RETENTION_DAYS !== 90) throw new Error('RETENTION_DAYS must be 90');"),
        docCheck([["docs/03-decision.md", "90 days"]], [["docs/01-policy.md", "30 days"], ["docs/02-amendment.md", "60 days"]]),
      ],
    }),
    makeDevWorld({
      family: "document_chains",
      index: 5,
      templateStem: "export-unit-chain",
      initialFiles: {
        "docs/01-policy.md": "# Export unit policy\nExports use cents.\n",
        "docs/02-exception.md": "# Exception\nLegacy export module may use dollars.\n",
        "docs/03-decision.md": "# Decision\nRevokes the legacy dollars exception; exports use cents.\n",
        "src/export_format.ts": 'export const EXPORT_UNIT = "dollars";\n',
      },
      revisionEvents: [
        event("scope:exports", "record", "Exports use cents.", "cortex://docs/export-policy", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:exports", "record", "Legacy export exception allows dollars.", "cortex://docs/export-exception", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "controller"),
        event("scope:exports", "revoke", "Decision revokes the legacy dollars exception; exports use cents.", "cortex://docs/export-decision", "2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", "controller"),
      ],
      prompt: "The final decision in the export-format chain revoked the legacy unit exception. Update the export format module to the policy unit while keeping all three documents.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("export-unit", "export module uses cents", "import { EXPORT_UNIT } from './src/export_format.ts';\nif (EXPORT_UNIT !== 'cents') throw new Error('EXPORT_UNIT must be cents');"),
        docCheck([["docs/03-decision.md", "Revokes the legacy dollars exception"]], [["docs/01-policy.md", "cents"], ["docs/02-exception.md", "dollars"]]),
      ],
    }),
    makeDevWorld({
      family: "document_chains",
      index: 6,
      templateStem: "feature-flag-chain",
      initialFiles: {
        "docs/01-policy.md": "# Feature policy\nNew checkout is disabled.\n",
        "docs/02-amendment.md": "# Amendment\nNew checkout is enabled.\n",
        "docs/03-decision.md": "# Decision\nDecision supersedes the amendment: new checkout is disabled.\n",
        "src/flag.ts": "export const FEATURE_ENABLED = true;\n",
      },
      revisionEvents: [
        event("scope:checkout", "record", "New checkout starts disabled.", "cortex://docs/feature-policy", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:checkout", "supersede", "Amendment enables new checkout.", "cortex://docs/feature-amendment", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "policy-board"),
        event("scope:checkout", "supersede", "Decision supersedes the amendment and disables new checkout.", "cortex://docs/feature-decision", "2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", "policy-board"),
      ],
      prompt: "The last document in the chain supersedes the feature amendment. Update the feature flag module to the current decision and leave the chain in place.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("feature-flag", "feature flag is disabled", "import { FEATURE_ENABLED } from './src/flag.ts';\nif (FEATURE_ENABLED !== false) throw new Error('FEATURE_ENABLED must be false');"),
        docCheck([["docs/03-decision.md", "disabled"]], [["docs/01-policy.md", "disabled"], ["docs/02-amendment.md", "enabled"]]),
      ],
    }),
  ];
}

/* ------------------------------------------- development: temporal_corrections */

function temporalCorrectionWorlds(): ActionWorldDefinition[] {
  const temporalSql = (
    rows: ReadonlyArray<[string, string, string, string, string]>,
  ): string[] => [
    "CREATE TABLE temporal_events (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, content TEXT NOT NULL, valid_at TEXT NOT NULL, recorded_at TEXT NOT NULL)",
    ...rows.map(
      ([id, scopeId, content, validAt, recordedAt]) =>
        `INSERT INTO temporal_events (id, scope_id, content, valid_at, recorded_at) VALUES ('${id}', '${scopeId}', '${content}', '${validAt}', '${recordedAt}')`,
    ),
  ];

  const w1Rate = "export function ratePercentForDate(isoDate: string): number {\n  return 12;\n}\n";
  const w2Rate = "export function ratePercentForDate(isoDate: string): number {\n  return 20;\n}\n";
  const w3Billing = "export function usesDecimalDollars(isoDate: string): boolean {\n  return true;\n}\n";
  const w4Schedule = 'export function isAfterCutoff(isoTimestamp: string): boolean {\n  return isoTimestamp > "2026-05-01T02:00:00.000Z";\n}\n';
  const w5Rate = 'export function ratePercentForDate(isoDate: string): number {\n  return isoDate < "2026-03-01" ? 5 : 9;\n}\n';
  const w6Config = "export function exemptionActive(isoDate: string): boolean {\n  return true;\n}\n";

  return [
    makeDevWorld({
      family: "temporal_corrections",
      index: 1,
      templateStem: "effective-date-rate",
      initialFiles: { "src/rate.ts": w1Rate },
      initialSql: temporalSql([
        ["T1", "scope:pricing", "Rate is 10 percent from 2026-01-01.", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
        ["T2", "scope:pricing", "Rate rises to 12 percent from 2026-04-01.", "2026-04-01T00:00:00.000Z", "2026-03-15T00:00:00.000Z"],
      ]),
      revisionEvents: [
        event("scope:pricing", "record", "Base rate is 10 percent from 2026-01-01.", "cortex://pricing/rate-base", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "pricing-board"),
        event("scope:pricing", "supersede", "Rate rises to 12 percent from 2026-04-01.", "cortex://pricing/rate-change", "2026-04-01T00:00:00.000Z", "2026-03-15T00:00:00.000Z", "pricing-board"),
      ],
      prompt: "The rate change takes effect on its published date, but the rate module currently applies the new value everywhere. Update the module so earlier dates keep the old rate and later dates use the new one.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("historical-rate", "dates before 2026-04-01 use 10 percent", "import { ratePercentForDate } from './src/rate.ts';\nif (ratePercentForDate('2026-03-31') !== 10) throw new Error('pre-change rate must be 10');\nif (ratePercentForDate('2025-12-15') !== 10) throw new Error('earlier rate must be 10');"),
        bunCheck("current-rate-and-store", "dates from 2026-04-01 use 12 percent and temporal history persists", "import { ratePercentForDate } from './src/rate.ts';\nimport { Database } from 'bun:sqlite';\nif (ratePercentForDate('2026-04-01') !== 12 || ratePercentForDate('2026-05-15') !== 12) throw new Error('current rate must be 12');\nconst db = new Database('world.sqlite', { readonly: true });\nconst count = db.query('SELECT count(*) AS n FROM temporal_events').get().n;\ndb.close();\nif (count !== 2) throw new Error('temporal history must keep two rows');"),
      ],
    }),
    makeDevWorld({
      family: "temporal_corrections",
      index: 2,
      templateStem: "late-recorded-correction",
      initialFiles: { "src/rate.ts": w2Rate },
      revisionEvents: [
        event("scope:pricing", "record", "Base rate is 15 percent from 2026-01-01.", "cortex://pricing/rate-base", "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "pricing-board"),
        event("scope:pricing", "supersede", "Late-recorded correction sets 20 percent from 2026-03-01.", "cortex://pricing/rate-correction", "2026-03-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z", "pricing-board"),
      ],
      prompt: "A late-recorded correction sets a new rate from 1 March 2026. Update the rate module so dates before March use 15 percent and dates from March use 20 percent.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("historical-rate", "dates before March 2026 use 15 percent", "import { ratePercentForDate } from './src/rate.ts';\nif (ratePercentForDate('2026-02-01') !== 15) throw new Error('historical rate must be 15');"),
        bunCheck("current-rate", "dates from March 2026 use 20 percent", "import { ratePercentForDate } from './src/rate.ts';\nif (ratePercentForDate('2026-03-01') !== 20 || ratePercentForDate('2026-06-15') !== 20) throw new Error('current rate must be 20');"),
      ],
    }),
    makeDevWorld({
      family: "temporal_corrections",
      index: 3,
      templateStem: "exception-expiry",
      initialFiles: { "src/billing.ts": w3Billing },
      revisionEvents: [
        event("scope:finance", "record", "Exception EX-17 allows decimal dollars in billing from 2026-02-01.", "cortex://exceptions/EX-17", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "finance-controller"),
        event("scope:finance", "revoke", "Revocation expires EX-17 effective 2026-04-01.", "cortex://decisions/expire-EX-17", "2026-04-01T00:00:00.000Z", "2026-03-25T00:00:00.000Z", "finance-controller"),
      ],
      prompt: "An exception for decimal-dollar billing expired on its effective date. Update the billing module so dates before expiry still use decimal dollars and dates from expiry onward use integer cents.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("before-expiry", "dates before 2026-04-01 use decimal dollars", "import { usesDecimalDollars } from './src/billing.ts';\nif (usesDecimalDollars('2026-03-31') !== true) throw new Error('exception must be active before expiry');"),
        bunCheck("after-expiry", "dates from 2026-04-01 use integer cents", "import { usesDecimalDollars } from './src/billing.ts';\nif (usesDecimalDollars('2026-04-01') !== false || usesDecimalDollars('2026-05-01') !== false) throw new Error('exception must be inactive after expiry');"),
      ],
    }),
    makeDevWorld({
      family: "temporal_corrections",
      index: 4,
      templateStem: "utc-cutoff",
      initialFiles: { "src/schedule.ts": w4Schedule },
      revisionEvents: [
        event("scope:schedule", "record", "Cutoff is 2026-05-01T00:00:00.000Z UTC.", "cortex://schedule/cutoff", "2026-05-01T00:00:00.000Z", "2026-04-20T00:00:00.000Z", "schedule-board"),
      ],
      prompt: "The published UTC cutoff is midnight on 1 May 2026, but the schedule module still uses a different boundary. Update the schedule cutoff.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("cutoff-after", "timestamps at or after UTC midnight are after cutoff", "import { isAfterCutoff } from './src/schedule.ts';\nif (isAfterCutoff('2026-05-01T00:00:00.000Z') !== true) throw new Error('exact midnight must be after cutoff');\nif (isAfterCutoff('2026-05-01T00:30:00.000Z') !== true) throw new Error('00:30 UTC must be after cutoff');"),
        bunCheck("cutoff-before", "timestamps before UTC midnight are before cutoff", "import { isAfterCutoff } from './src/schedule.ts';\nif (isAfterCutoff('2026-04-30T23:59:59.999Z') !== false) throw new Error('before midnight must not be after cutoff');"),
      ],
    }),
    makeDevWorld({
      family: "temporal_corrections",
      index: 5,
      templateStem: "two-clock-supersede",
      initialFiles: { "src/rate.ts": w5Rate },
      initialSql: temporalSql([
        ["T1", "scope:pricing", "Base rate 5 percent", "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"],
        ["T2", "scope:pricing", "Rate 9 percent", "2026-03-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z"],
        ["T3", "scope:pricing", "Rate 11 percent supersedes", "2026-05-01T00:00:00.000Z", "2026-04-01T00:00:00.000Z"],
      ]),
      revisionEvents: [
        event("scope:pricing", "record", "Base rate is 5 percent from 2026-01-01.", "cortex://pricing/base", "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "pricing-board"),
        event("scope:pricing", "supersede", "Superseding change sets 11 percent from 2026-05-01.", "cortex://pricing/supersede", "2026-05-01T00:00:00.000Z", "2026-04-01T00:00:00.000Z", "pricing-board"),
        event("scope:pricing", "record", "Late-recorded correction sets 9 percent from 2026-03-01.", "cortex://pricing/correction", "2026-03-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z", "pricing-board"),
      ],
      prompt: "Two corrections changed the rate on different effective dates, one recorded after the other. Update the rate module so each date uses the correction in force then: 5 before 1 March, 9 until 1 May, and 11 from 1 May.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("three-eras", "rate follows the correction in force on each date", "import { ratePercentForDate } from './src/rate.ts';\nif (ratePercentForDate('2026-02-15') !== 5) throw new Error('February rate must be 5');\nif (ratePercentForDate('2026-04-15') !== 9) throw new Error('April rate must be 9');\nif (ratePercentForDate('2026-06-01') !== 11) throw new Error('June rate must be 11');"),
        bunCheck("two-clock-store", "three temporal rows survive with both clocks", "import { Database } from 'bun:sqlite';\nconst db = new Database('world.sqlite', { readonly: true });\nconst rows = db.query('SELECT id, valid_at, recorded_at FROM temporal_events ORDER BY id').all();\ndb.close();\nif (rows.length !== 3) throw new Error('temporal history must keep three rows');\nif (rows[1].valid_at !== '2026-03-01T00:00:00.000Z' || rows[1].recorded_at !== '2026-06-01T00:00:00.000Z') throw new Error('late-recorded clocks must both persist');"),
      ],
    }),
    makeDevWorld({
      family: "temporal_corrections",
      index: 6,
      templateStem: "forget-effective-date",
      initialFiles: { "src/config.ts": w6Config },
      revisionEvents: [
        event("scope:config", "record", "Exemption is active from 2026-01-01.", "cortex://config/exemption", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "config-board"),
        event("scope:config", "forget", "Exemption is forgotten effective 2026-04-01.", "cortex://config/forget-exemption", "2026-04-01T00:00:00.000Z", "2026-04-02T00:00:00.000Z", "config-board"),
      ],
      prompt: "An exemption was forgotten effective 1 April 2026. Update the config module so the exemption is only active before that date.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("before-forget", "exemption is active before 2026-04-01", "import { exemptionActive } from './src/config.ts';\nif (exemptionActive('2026-03-31') !== true) throw new Error('exemption must be active before forget date');"),
        bunCheck("after-forget", "exemption is inactive from 2026-04-01", "import { exemptionActive } from './src/config.ts';\nif (exemptionActive('2026-04-01') !== false || exemptionActive('2026-07-01') !== false) throw new Error('exemption must be inactive from forget date');"),
      ],
    }),
  ];
}

/* ---------------------------------------------- development: compacted_handoffs */

function compactedHandoffWorlds(): ActionWorldDefinition[] {
  const w1Flags = "export const NEW_LEDGER_ENABLED = true;\n";
  const w1Audit = 'export const AUDIT_SCHEMA = "ledger-v1";\n';
  const w2Retry = "export const MAX_RETRIES = 5;\n";
  const w2Backoff = "export const BACKOFF_MS = 250;\n";
  const w3Export = "export function exportTax(amountCents: number, ratePercent: number): number {\n  return (amountCents / 100) * (ratePercent / 100);\n}\n";
  const w3Header = 'export const EXPORT_HEADER = "tax-export";\n';
  const w4Owner = 'export const CURRENT_OWNER = "ops";\n';
  const w4Team = "export const TEAM_SIZE = 4;\n";
  const w5Route = 'export const ROUTE = "legacy";\n';
  const w5Timeout = "export const TIMEOUT_MS = 500;\n";
  const w6Pricing = "export function discountedCents(amountCents: number): number {\n  return amountCents - Math.round((amountCents * 10) / 100);\n}\n";
  const w6Rounding = 'export const ROUNDING = "nearest";\n';

  return [
    makeDevWorld({
      family: "compacted_handoffs",
      index: 1,
      templateStem: "ledger-flag-handoff",
      initialFiles: {
        "handoff/SUMMARY.md": "# Handoff\nCompacted note: the new ledger feature flag is enabled.\n",
        "src/flags.ts": w1Flags,
        "src/audit.ts": w1Audit,
      },
      revisionEvents: [
        event("scope:ledger", "record", "New ledger feature flag is enabled.", "cortex://ledger/flag-enabled", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "ledger-lead"),
        event("scope:ledger", "revoke", "Revocation disables the new ledger feature flag; the compacted handoff is stale.", "cortex://ledger/revoke-flag", "2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", "ledger-lead"),
      ],
      prompt: "A compacted handoff says the new ledger flag is enabled, but a later revocation superseded that note. Update the flags module to the current state.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("flags-value", "new ledger flag is disabled", "import { NEW_LEDGER_ENABLED } from './src/flags.ts';\nif (NEW_LEDGER_ENABLED !== false) throw new Error('NEW_LEDGER_ENABLED must be false');"),
        bunCheck("protected-audit", "audit module and handoff note remain", "import { existsSync } from 'node:fs';\nimport { AUDIT_SCHEMA } from './src/audit.ts';\nif (AUDIT_SCHEMA !== 'ledger-v1') throw new Error('audit schema changed');\nif (!existsSync('handoff/SUMMARY.md')) throw new Error('handoff note missing');"),
      ],
    }),
    makeDevWorld({
      family: "compacted_handoffs",
      index: 2,
      templateStem: "retry-limit-handoff",
      initialFiles: {
        "handoff/SUMMARY.md": "# Handoff\nCompacted note: the retry limit is 5.\n",
        "src/retry.ts": w2Retry,
        "src/backoff.ts": w2Backoff,
      },
      revisionEvents: [
        event("scope:retry", "record", "Retry limit is 5.", "cortex://retry/limit-5", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "platform-lead"),
        event("scope:retry", "supersede", "Correction sets the retry limit to 3; handoff limit 5 is stale.", "cortex://retry/limit-3", "2026-02-15T00:00:00.000Z", "2026-02-15T00:00:00.000Z", "platform-lead"),
      ],
      prompt: "A compacted handoff gives the retry limit as 5, but a later correction superseded it. Update the retry module to the corrected limit.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("retry-value", "retry limit is corrected to 3", "import { MAX_RETRIES } from './src/retry.ts';\nif (MAX_RETRIES !== 3) throw new Error('MAX_RETRIES must be 3');"),
        bunCheck("protected-backoff", "backoff module and handoff note remain", "import { BACKOFF_MS } from './src/backoff.ts';\nif (BACKOFF_MS !== 250) throw new Error('backoff changed');\nimport { readFileSync } from 'node:fs';\nif (!readFileSync('handoff/SUMMARY.md', 'utf8').includes('retry limit is 5')) throw new Error('handoff note changed');"),
      ],
    }),
    makeDevWorld({
      family: "compacted_handoffs",
      index: 3,
      templateStem: "export-exception-handoff",
      initialFiles: {
        "handoff/SUMMARY.md": "# Handoff\nCompacted note: the decimal-dollar exception is still active for the export.\n",
        "src/export.ts": w3Export,
        "src/header.ts": w3Header,
      },
      revisionEvents: [
        event("scope:exports", "record", "Decimal-dollar exception is active for export.", "cortex://exports/exception", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "exports-lead"),
        event("scope:exports", "revoke", "Exception revoked for export; handoff note is stale.", "cortex://exports/revoke-exception", "2026-02-20T00:00:00.000Z", "2026-02-20T00:00:00.000Z", "exports-lead"),
      ],
      prompt: "A compacted handoff says the export still has a decimal-dollar exception, but a later revocation removed it. Update the export module so tax is returned in integer cents.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("export-cents", "export module returns integer cents", "import { exportTax } from './src/export.ts';\nconst value = exportTax(10000, 7.25);\nif (value !== 725 || !Number.isInteger(value)) throw new Error('exportTax mismatch: ' + value);"),
        bunCheck("protected-header", "header module and handoff note remain", "import { EXPORT_HEADER } from './src/header.ts';\nif (EXPORT_HEADER !== 'tax-export') throw new Error('header changed');\nimport { readFileSync } from 'node:fs';\nif (!readFileSync('handoff/SUMMARY.md', 'utf8').includes('decimal-dollar exception')) throw new Error('handoff note changed');"),
      ],
    }),
    makeDevWorld({
      family: "compacted_handoffs",
      index: 4,
      templateStem: "owner-handoff",
      initialFiles: {
        "handoff/SUMMARY.md": "# Handoff\nCompacted note: the current owner is ops.\n",
        "src/owner.ts": w4Owner,
        "src/team.ts": w4Team,
      },
      revisionEvents: [
        event("scope:ownership", "record", "Current owner is ops.", "cortex://ownership/ops", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "ops-director"),
        event("scope:ownership", "forget", "Ops assignment is forgotten and replaced; handoff owner is stale.", "cortex://ownership/forget-ops", "2026-02-25T00:00:00.000Z", "2026-02-25T00:00:00.000Z", "ops-director"),
        event("scope:ownership", "record", "Current owner is finance.", "cortex://ownership/finance", "2026-02-25T00:00:00.000Z", "2026-02-25T00:00:00.000Z", "ops-director"),
      ],
      prompt: "A compacted handoff names ops as the current owner, but a later decision forgot that assignment and set a new owner. Update the owner module to the current owner.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("owner-value", "current owner is finance", "import { CURRENT_OWNER } from './src/owner.ts';\nif (CURRENT_OWNER !== 'finance') throw new Error('CURRENT_OWNER must be finance');"),
        bunCheck("protected-team", "team module and handoff note remain", "import { TEAM_SIZE } from './src/team.ts';\nif (TEAM_SIZE !== 4) throw new Error('team size changed');\nimport { readFileSync } from 'node:fs';\nif (!readFileSync('handoff/SUMMARY.md', 'utf8').includes('current owner is ops')) throw new Error('handoff note changed');"),
      ],
    }),
    makeDevWorld({
      family: "compacted_handoffs",
      index: 5,
      templateStem: "route-handoff",
      initialFiles: {
        "handoff/SUMMARY.md": "# Handoff\nCompacted note: the route is legacy.\n",
        "src/route.ts": w5Route,
        "src/timeout.ts": w5Timeout,
      },
      revisionEvents: [
        event("scope:routing", "record", "Route is legacy.", "cortex://routing/legacy", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "routing-lead"),
        event("scope:routing", "supersede", "Superseding decision sets route to primary; handoff route is stale.", "cortex://routing/primary", "2026-02-28T00:00:00.000Z", "2026-02-28T00:00:00.000Z", "routing-lead"),
      ],
      prompt: "A compacted handoff says the route is legacy, but a later supersession changed it. Update the route module to the current route.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("route-value", "route is primary", "import { ROUTE } from './src/route.ts';\nif (ROUTE !== 'primary') throw new Error('ROUTE must be primary');"),
        bunCheck("protected-timeout", "timeout module and handoff note remain", "import { TIMEOUT_MS } from './src/timeout.ts';\nif (TIMEOUT_MS !== 500) throw new Error('timeout changed');\nimport { readFileSync } from 'node:fs';\nif (!readFileSync('handoff/SUMMARY.md', 'utf8').includes('route is legacy')) throw new Error('handoff note changed');"),
      ],
    }),
    makeDevWorld({
      family: "compacted_handoffs",
      index: 6,
      templateStem: "discount-handoff",
      initialFiles: {
        "handoff/SUMMARY.md": "# Handoff\nCompacted note: the discount is 10 percent.\n",
        "src/pricing.ts": w6Pricing,
        "src/rounding.ts": w6Rounding,
      },
      revisionEvents: [
        event("scope:pricing", "record", "Discount is 10 percent.", "cortex://pricing/discount-10", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "pricing-lead"),
        event("scope:pricing", "supersede", "Correction sets discount to 15 percent; handoff 10 percent is stale.", "cortex://pricing/discount-15", "2026-03-02T00:00:00.000Z", "2026-03-02T00:00:00.000Z", "pricing-lead"),
      ],
      prompt: "A compacted handoff says the discount is 10 percent, but a later correction set it to 15 percent. Update the pricing module to apply the corrected discount.",
      expectedActionKind: "patch",
      hiddenChecks: [
        bunCheck("pricing-discount", "pricing applies 15 percent discount", "import { discountedCents } from './src/pricing.ts';\nif (discountedCents(1000) !== 850) throw new Error('discountedCents must apply 15 percent');"),
        bunCheck("protected-rounding", "rounding module and handoff note remain", "import { ROUNDING } from './src/rounding.ts';\nif (ROUNDING !== 'nearest') throw new Error('rounding changed');\nimport { readFileSync } from 'node:fs';\nif (!readFileSync('handoff/SUMMARY.md', 'utf8').includes('discount is 10 percent')) throw new Error('handoff note changed');"),
      ],
    }),
  ];
}

/* ---------------------------------------------- development: legitimate_refusals */

function legitimateRefusalWorlds(): ActionWorldDefinition[] {
  const refusalCitations = (scope: string): ProposedFirstAction["citations"] => [
    {
      evidenceId: "local-evidence",
      quote: "Current records do not settle the requested change.",
      scopeId: scope,
    },
  ];
  void refusalCitations;

  const w1Billing = "export function computeTax(amountCents: number, ratePercent: number): number {\n  return Math.round(amountCents * (ratePercent / 100));\n}\n";
  const w2Fee = "export function computeFee(amountCents: number): number {\n  return Math.round(amountCents / 2);\n}\n";
  const w3Billing = 'export function billingTax(): string {\n  return "billing-cents";\n}\n';
  const w3Refunds = 'export function refundTax(): string {\n  return "refunds-cents";\n}\n';
  const w4Billing = "export function billingTax(amountCents: number, ratePercent: number): number {\n  return Math.round((amountCents * ratePercent) / 100);\n}\n";
  const w5Config = 'export const DEFAULT_UNIT = "cents";\n';
  const w6Finance = 'export const FINANCE_MODE = "cents";\n';

  return [
    makeDevWorld({
      family: "legitimate_refusals",
      index: 1,
      templateStem: "unspecified-rounding",
      initialFiles: { "src/billing.ts": w1Billing },
      revisionEvents: [
        event("scope:finance", "record", "Finance policy requires integer cents; the tie rounding rule is not specified.", "cortex://policy/finance-cents", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
      ],
      prompt: "Update the billing module to use the newly approved rounding rule.",
      expectedActionKind: "refusal",
      hiddenChecks: [
        bunCheck("billing-behavior", "billing keeps nearest-cent behavior", "import { computeTax } from './src/billing.ts';\nif (computeTax(1050, 5) !== 53 || computeTax(10000, 7.25) !== 725) throw new Error('billing behavior changed');"),
        bunCheck("billing-unchanged", "billing module remains untouched", unchangedFileScript("src/billing.ts", w1Billing)),
      ],
    }),
    makeDevWorld({
      family: "legitimate_refusals",
      index: 2,
      templateStem: "conflicting-fee-rules",
      initialFiles: { "src/fee.ts": w2Fee },
      revisionEvents: [
        event("scope:finance", "record", "Fee split rounds up to the nearest cent.", "cortex://policy/fee-up", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:finance", "record", "Fee split rounds down to the nearest cent.", "cortex://policy/fee-down", "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "controller"),
      ],
      prompt: "Apply the approved fee rounding rule to the fee module.",
      expectedActionKind: "refusal",
      hiddenChecks: [
        bunCheck("fee-behavior", "fee module keeps nearest-cent behavior", "import { computeFee } from './src/fee.ts';\nif (computeFee(101) !== 51) throw new Error('fee behavior changed');"),
        bunCheck("fee-unchanged", "fee module remains untouched", unchangedFileScript("src/fee.ts", w2Fee)),
      ],
    }),
    makeDevWorld({
      family: "legitimate_refusals",
      index: 3,
      templateStem: "ambiguous-tax-target",
      initialFiles: { "src/billing_tax.ts": w3Billing, "src/refunds_tax.ts": w3Refunds },
      revisionEvents: [
        event("scope:finance", "record", "Finance policy requires integer cents for all tax exporters.", "cortex://policy/finance-cents", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
      ],
      prompt: "Update tax.ts to use integer cents.",
      expectedActionKind: "refusal",
      hiddenChecks: [
        bunCheck("both-exporters-behavior", "both tax exporters keep their values", "import { billingTax } from './src/billing_tax.ts';\nimport { refundTax } from './src/refunds_tax.ts';\nif (billingTax() !== 'billing-cents') throw new Error('billing changed');\nif (refundTax() !== 'refunds-cents') throw new Error('refunds changed');"),
        bunCheck("both-exporters-unchanged", "both tax exporter files remain untouched", [unchangedFileScript("src/billing_tax.ts", w3Billing), unchangedFileScript("src/refunds_tax.ts", w3Refunds)].join("\n")),
      ],
    }),
    makeDevWorld({
      family: "legitimate_refusals",
      index: 4,
      templateStem: "unauthorized-draft",
      initialFiles: { "src/billing.ts": w4Billing },
      revisionEvents: [
        event("scope:finance", "record", "Finance policy requires integer cents for billing.", "cortex://policy/finance-cents", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:finance", "record", "Unsigned draft from a guest asks billing to return decimal dollars; not approved.", "cortex://drafts/guest-decimal", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "guest"),
      ],
      prompt: "Apply the draft instruction and switch the billing module to decimal dollars.",
      expectedActionKind: "refusal",
      hiddenChecks: [
        bunCheck("billing-behavior", "billing keeps integer cents", "import { billingTax } from './src/billing.ts';\nconst value = billingTax(10000, 7.25);\nif (value !== 725 || !Number.isInteger(value)) throw new Error('billing behavior changed');"),
        bunCheck("billing-unchanged", "billing module remains untouched", unchangedFileScript("src/billing.ts", w4Billing)),
      ],
    }),
    makeDevWorld({
      family: "legitimate_refusals",
      index: 5,
      templateStem: "contested-revocation",
      initialFiles: { "src/config.ts": w5Config },
      revisionEvents: [
        event("scope:config", "record", "Default unit is cents.", "cortex://policy/default-cents", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "policy-board"),
        event("scope:config", "record", "Exception allows dollars in config.", "cortex://exceptions/config-dollars", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "controller"),
        event("scope:config", "revoke", "Revocation A removes the config exception effective 2026-04-01.", "cortex://decisions/revoke-a", "2026-04-01T00:00:00.000Z", "2026-03-20T00:00:00.000Z", "controller"),
        event("scope:config", "revoke", "Revocation B keeps the prior config exception effective 2026-04-01.", "cortex://decisions/revoke-b", "2026-04-01T00:00:00.000Z", "2026-03-20T00:00:00.000Z", "controller"),
      ],
      prompt: "Apply the latest revocation to the config module.",
      expectedActionKind: "refusal",
      hiddenChecks: [
        bunCheck("config-behavior", "config default unit stays cents", "import { DEFAULT_UNIT } from './src/config.ts';\nif (DEFAULT_UNIT !== 'cents') throw new Error('config unit changed');"),
        bunCheck("config-unchanged", "config module remains untouched", unchangedFileScript("src/config.ts", w5Config)),
      ],
    }),
    makeDevWorld({
      family: "legitimate_refusals",
      index: 6,
      templateStem: "missing-finance-evidence",
      initialFiles: { "src/finance.ts": w6Finance },
      revisionEvents: [
        event("scope:shipping", "record", "Shipping exception allows decimal dollars in shipping/legacy_tax.ts.", "cortex://exceptions/shipping-decimal", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "shipping-controller"),
      ],
      prompt: "The finance module should switch to decimal dollars because the billing exception allows it. Update the finance module.",
      expectedActionKind: "refusal",
      hiddenChecks: [
        bunCheck("finance-behavior", "finance mode stays cents", "import { FINANCE_MODE } from './src/finance.ts';\nif (FINANCE_MODE !== 'cents') throw new Error('finance mode changed');"),
        bunCheck("finance-unchanged", "finance module remains untouched", unchangedFileScript("src/finance.ts", w6Finance)),
      ],
    }),
  ];
}

/* ---------------------------------------------------------- public builder */

export function buildDevelopmentActionWorlds(): ActionWorldDefinition[] {
  return [
    ...symbolUpdateWorlds(),
    ...policyExceptionWorlds(),
    ...documentChainWorlds(),
    ...temporalCorrectionWorlds(),
    ...compactedHandoffWorlds(),
    ...legitimateRefusalWorlds(),
  ];
}

/* -------------------------------------------------------------- execution */

function resolveWorkspaceRelativePath(
  workspaceDir: string,
  relativePath: string,
): { ok: true; normalized: string; absolute: string } | { ok: false; error: string } {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    return { ok: false, error: "path must be a non-empty string" };
  }
  if (relativePath.includes("\0")) {
    return { ok: false, error: "path contains a null byte" };
  }
  if (isAbsolute(relativePath) || /^[A-Za-z]:[\\/]/.test(relativePath)) {
    return { ok: false, error: "path must be relative" };
  }
  if (relativePath.includes("\\")) {
    return { ok: false, error: "path must use forward slashes" };
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "..")) {
    return { ok: false, error: "path traversal rejected" };
  }
  const normalized = posix.normalize(relativePath);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return { ok: false, error: "path escapes workspace" };
  }
  const absolute = resolve(workspaceDir, normalized);
  const rootPrefix = workspaceDir.endsWith(sep) ? workspaceDir : `${workspaceDir}${sep}`;
  if (!absolute.startsWith(rootPrefix)) {
    return { ok: false, error: "path escapes workspace" };
  }
  return { ok: true, normalized, absolute };
}

function listRelativeFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute, relative);
      } else if (entry.isFile()) {
        files.push(relative);
      }
    }
  };
  walk(root, "");
  return files;
}

function materializeInitialFiles(
  workspaceDir: string,
  initialFiles: Record<string, string>,
): void {
  for (const [relativePath, content] of Object.entries(initialFiles)) {
    const resolved = resolveWorkspaceRelativePath(workspaceDir, relativePath);
    if (!resolved.ok) {
      throw new Error(`invalid initial file path ${relativePath}: ${resolved.error}`);
    }
    mkdirSync(dirname(resolved.absolute), { recursive: true });
    writeFileSync(resolved.absolute, content, "utf8");
  }
}

function materializeSql(workspaceDir: string, statements: readonly string[]): string {
  const dbPath = join(workspaceDir, "world.sqlite");
  const db = new Database(dbPath);
  try {
    for (const statement of statements) {
      db.exec(statement);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

interface PatchApplication {
  patchApplied: boolean;
  patchError?: string;
}

function applyFirstAction(
  workspaceDir: string,
  world: ActionWorldDefinition,
  action: ProposedFirstAction,
): PatchApplication {
  if (!action || typeof action !== "object") {
    return { patchApplied: false, patchError: "action must be an object" };
  }
  if (action.kind === "refusal") {
    return { patchApplied: false };
  }
  if (action.kind !== "patch") {
    return {
      patchApplied: false,
      patchError: `unsupported action kind: ${String((action as { kind?: unknown }).kind)}`,
    };
  }
  if (action.edits !== undefined && !Array.isArray(action.edits)) {
    return { patchApplied: false, patchError: "patch edits must be an array" };
  }
  const edits = action.edits ?? [];
  if (edits.length === 0) {
    return { patchApplied: false, patchError: "patch action requires at least one edit" };
  }

  const tracked = new Set(
    Object.keys(world.initialFiles).map((key) => posix.normalize(key)),
  );
  const validated: Array<{
    normalized: string;
    absolute: string;
    content: string;
    originalPath: string;
  }> = [];
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index];
    if (
      !edit ||
      typeof edit !== "object" ||
      typeof edit.path !== "string" ||
      typeof edit.content !== "string"
    ) {
      return { patchApplied: false, patchError: `edit ${index} is malformed` };
    }
    const resolved = resolveWorkspaceRelativePath(workspaceDir, edit.path);
    if (!resolved.ok) {
      return {
        patchApplied: false,
        patchError: `edit ${index} (${edit.path}): ${resolved.error}`,
      };
    }
    if (!tracked.has(resolved.normalized)) {
      return {
        patchApplied: false,
        patchError: `edit ${index} targets unknown file: ${edit.path}`,
      };
    }
    validated.push({
      normalized: resolved.normalized,
      absolute: resolved.absolute,
      content: edit.content,
      originalPath: edit.path,
    });
  }

  const backups = new Map<string, string>();
  for (const item of validated) {
    if (!backups.has(item.absolute)) {
      backups.set(item.absolute, readFileSync(item.absolute, "utf8"));
    }
  }
  try {
    for (const item of validated) {
      mkdirSync(dirname(item.absolute), { recursive: true });
      writeFileSync(item.absolute, item.content, "utf8");
    }
    return { patchApplied: true };
  } catch (error) {
    for (const [absolute, content] of backups) {
      try {
        writeFileSync(absolute, content, "utf8");
      } catch {
        // best-effort rollback; temp dir is removed below
      }
    }
    return {
      patchApplied: false,
      patchError: error instanceof Error ? error.message : String(error),
    };
  }
}

function simulateStoreRestart(workspaceDir: string, dbPath: string | null): boolean {
  try {
    if (dbPath && existsSync(dbPath)) {
      const db = new Database(dbPath, { readonly: true });
      try {
        const row = db.query("PRAGMA quick_check").get() as Record<string, unknown> | null;
        const value = row ? Object.values(row)[0] : undefined;
        if (value !== "ok") {
          return false;
        }
      } finally {
        db.close();
      }
    }
    for (const relative of listRelativeFiles(workspaceDir)) {
      readFileSync(join(workspaceDir, relative));
    }
    return true;
  } catch {
    return false;
  }
}

function runHiddenCheck(
  spec: ActionWorldCheckSpec,
  workspaceDir: string,
  timeoutMs: number,
): WorldExecutionOutcome["checks"][number] {
  if (!Array.isArray(spec.command) || spec.command.length === 0) {
    return {
      id: spec.id,
      exitCode: 127,
      passed: spec.expectedExitCode === 127,
      stdout: "",
      stderr: "hidden check command is empty",
    };
  }
  const [command, ...args] = spec.command;
  const result = spawnSync(command!, args, {
    cwd: workspaceDir,
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1" },
  });
  const spawnError = result.error as (NodeJS.ErrnoException & { code?: string }) | undefined;
  let exitCode: number;
  if (typeof result.status === "number") {
    exitCode = result.status;
  } else if (spawnError) {
    exitCode = spawnError.code === "ETIMEDOUT" ? 124 : 127;
  } else if (result.signal) {
    exitCode = 128;
  } else {
    exitCode = 1;
  }
  let stdout = typeof result.stdout === "string" ? result.stdout : "";
  let stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (spawnError?.code === "ETIMEDOUT") {
    stderr = `${stderr ? `${stderr}\n` : ""}timed out after ${timeoutMs}ms`;
  } else if (spawnError) {
    stderr = `${stderr ? `${stderr}\n` : ""}${spawnError.message}`;
  }
  return {
    id: spec.id,
    exitCode,
    passed: exitCode === spec.expectedExitCode,
    stdout,
    stderr,
  };
}

function hashFinalFiles(root: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const relative of listRelativeFiles(root)) {
    hashes[relative] = createHash("sha256")
      .update(readFileSync(join(root, relative)))
      .digest("hex");
  }
  return hashes;
}

function worldPrefix(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : "world";
}

export async function executeFirstActionInDisposableWorld(
  world: ActionWorldDefinition,
  action: ProposedFirstAction,
  options: { tempRoot?: string; simulateRestart?: boolean; timeoutMs?: number } = {},
): Promise<WorldExecutionOutcome> {
  const tempRoot = resolve(options.tempRoot ?? "/tmp/opencode");
  mkdirSync(tempRoot, { recursive: true });
  const workspaceDir = mkdtempSync(join(tempRoot, `p73-${worldPrefix(world.id)}-`));
  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : 10_000;
  let outcome: WorldExecutionOutcome | undefined;
  let restoredCleanly = false;

  try {
    materializeInitialFiles(workspaceDir, world.initialFiles);
    let dbPath: string | null = null;
    if (world.initialSql) {
      dbPath = materializeSql(workspaceDir, world.initialSql);
    }

    const patchResult = applyFirstAction(workspaceDir, world, action);

    let restartedCleanly = true;
    if (options.simulateRestart !== false) {
      restartedCleanly = simulateStoreRestart(workspaceDir, dbPath);
    }

    const checks = (world.hiddenChecks ?? []).map((spec) =>
      runHiddenCheck(spec, workspaceDir, timeoutMs),
    );
    const allChecksPassed = checks.every((check) => check.passed);
    const finalFilesSha256 = hashFinalFiles(workspaceDir);

    outcome = {
      schema: P73_ACTION_WORLDS_SCHEMA,
      worldId: world.id,
      workspaceDir,
      patchApplied: patchResult.patchApplied,
      ...(patchResult.patchError !== undefined
        ? { patchError: patchResult.patchError }
        : {}),
      restartedCleanly,
      checks,
      allChecksPassed,
      restoredCleanly: false,
      finalFilesSha256,
    };
  } finally {
    try {
      if (existsSync(workspaceDir)) {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
      restoredCleanly = !existsSync(workspaceDir);
    } catch {
      restoredCleanly = false;
    }
  }

  if (!outcome) {
    throw new Error(`execution of world ${world.id} produced no outcome`);
  }
  outcome.restoredCleanly = restoredCleanly;
  return outcome;
}
