/**
 * Wave 57 §4 — clean CLI authoring for decision rules, registers and grants.
 *
 * Subcommands (all flags, zero hand-authored canonical JSON):
 *
 *   cortex decision-author policy set   --scope <id> --setting <key>
 *                                       --revision <rev> --effective-from <when>
 *                                       [--effective-to <when>] [--issued-at <when>]
 *                                       [--default-scope <scope>]…
 *                                       [--register-scope <scope>]…
 *                                       [--decision-scope <scope>]…
 *                                       [--decision-maker <principal>]…
 *                                       [--general-default-subject <subject>]…
 *                                       [--subject-alias <alias=canonical>]…
 *                                       [--json]
 *   cortex decision-author register set --scope <id> --revision <rev>
 *                                       [--method register|snapshot]
 *                                       [--source-id <id>] [--setting <key>]…
 *                                       [--subject <subject>]…
 *                                       [--covered-from <when> --covered-to <when>]
 *                                       [--signed|--unsigned] [--stale] [--partial-sync]
 *                                       [--truncated] [--overflowed] [--feed-state <s>]
 *                                       [--json]
 *   cortex decision-author rule add     --scope <id> --setting <key>
 *                                       [--role default|request|deny]
 *                                       [--subject <subject>] [--value <v>] [--unit <u>]
 *                                       --evidence <evidenceId> --quote <verbatim>
 *                                       --valid-from <when> [--valid-until <when>]
 *                                       [--target <reference>] [--reference <ref>]
 *                                       [--approve] [--json]
 *   cortex decision-author grant add    --scope <id> --subject <s> --setting <key>
 *                                       --value <v> [--unit <u>]
 *                                       --evidence <evidenceId> --quote <verbatim>
 *                                       --valid-from <when> [--valid-until <when>]
 *                                       [--target <replacedGrantRef>] [--reference <ref>]
 *                                       [--approve] [--json]
 *   cortex decision-author revoke add   --scope <id> --target <grantRef>
 *                                       [--subject <s>] [--setting <key>]
 *                                       --evidence <evidenceId> --quote <verbatim>
 *                                       --valid-from <when> [--valid-until <when>]
 *                                       [--reference <ref>] [--approve] [--json]
 *
 * `--approve` uses the distinct human/curator principal in `ctx.approver`
 * (or `ctx.signer` when no separate approver is configured); the author can
 * never self-approve. Every write goes through `CortexEngine` via the typed
 * core helpers in `packages/core/src/decision-author.ts`.
 */

import {
  DECISION_ROLES,
  approveDecisionBelief,
  authorDecisionBelief,
  authorPolicyInput,
  authorRegisterInput,
  persistScopeResolutionConfig,
  revokeDecisionGrant,
  type ApprovedDecisionBelief,
  type AuthoredDecisionBelief,
  type AuthorDecisionBeliefInput,
  type AuthorPolicyInput,
  type AuthorRegisterInput,
  type CortexEngine,
  type DecisionRole,
  type PersistScopeResolutionConfigInput,
  type PrincipalKeypair,
  type ResolutionAuthorityPolicy,
  type ResolutionRegisterConfig,
  type RevokeDecisionGrantInput,
} from "@mocaos/cortex-core";
import { UsageError } from "./errors.ts";

// ---------------------------------------------------------------------------
// Context, flags and outcome
// ---------------------------------------------------------------------------

export interface DecisionAuthorCliContext {
  engine: CortexEngine;
  /** Authoring principal for belief writes (also default policy/register signer). */
  signer?: PrincipalKeypair;
  /** Alias for `signer`, matching the CLI's `CliContext.identity`. */
  identity?: PrincipalKeypair;
  /** Default scope when `--scope` is omitted. */
  scopeId?: string;
  /**
   * Optional separate signer for policy/register changes ("authorize policy
   * changes separately"). Defaults to the authoring signer.
   */
  policySigner?: PrincipalKeypair;
  /**
   * Optional distinct human/curator principal used by `--approve`. Defaults
   * to the signing principal (which then rejects self-approval).
   */
  approver?: PrincipalKeypair;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export interface DecisionAuthorCommandOutcome {
  data: Record<string, unknown>;
  text: string;
  exitCode?: number;
  json?: boolean;
}

interface ParsedAuthorArgs {
  positionals: string[];
  values: Map<string, string[]>;
  booleans: Map<string, boolean>;
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "approve",
  "help",
  "authorized",
  "configured",
  "signed",
  "unsigned",
  "consistent",
  "exhaustive",
  "stale",
  "partial-sync",
  "missing-feeds",
  "unresolved-gaps",
  "truncated",
  "overflowed",
  "scope-restricted",
  "filtered-required-records",
  "changed-since",
]);

const FALSY_FLAG_VALUES = new Set(["false", "0", "no", "off"]);

function normalizeFlagName(name: string): string {
  return name
    .replace(/^--/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .toLowerCase();
}

function parseDecisionAuthorArgv(argv: readonly string[]): ParsedAuthorArgs {
  const positionals: string[] = [];
  const values = new Map<string, string[]>();
  const booleans = new Map<string, boolean>();
  const pushValue = (name: string, value: string): void => {
    const existing = values.get(name) ?? [];
    existing.push(value);
    values.set(name, existing);
  };
  let stopParsing = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (stopParsing) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      stopParsing = true;
      continue;
    }
    if (token === "-h") {
      booleans.set("help", true);
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      const rawName = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
      const name = normalizeFlagName(rawName);
      if (name.startsWith("no-")) {
        const base = name.slice(3);
        if (BOOLEAN_FLAGS.has(base)) {
          if (inlineValue !== undefined) {
            throw new UsageError(`option --${rawName} does not take a value`);
          }
          booleans.set(base, false);
          continue;
        }
      }
      if (BOOLEAN_FLAGS.has(name)) {
        if (inlineValue !== undefined) {
          booleans.set(name, !FALSY_FLAG_VALUES.has(inlineValue.trim().toLowerCase()));
        } else {
          booleans.set(name, true);
        }
        continue;
      }
      if (inlineValue !== undefined) {
        pushValue(name, inlineValue);
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`option --${name} requires a value`);
      }
      pushValue(name, next);
      index += 1;
      continue;
    }
    if (token.startsWith("-") && token.length > 1 && !/^-\d/u.test(token)) {
      throw new UsageError(`unknown option ${token}`);
    }
    positionals.push(token);
  }
  if (positionals[0] === "decision-author") positionals.shift();
  return { positionals, values, booleans };
}

function flagValue(args: ParsedAuthorArgs, ...names: string[]): string | undefined {
  for (const name of names) {
    const list = args.values.get(normalizeFlagName(name));
    const last = list?.[list.length - 1];
    if (last !== undefined) return last;
  }
  return undefined;
}

function flagValues(args: ParsedAuthorArgs, ...names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    const list = args.values.get(normalizeFlagName(name));
    if (list) out.push(...list);
  }
  return out;
}

function listFlag(args: ParsedAuthorArgs, ...names: string[]): string[] {
  const out: string[] = [];
  for (const raw of flagValues(args, ...names)) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out;
}

function optionalFlag(args: ParsedAuthorArgs, ...names: string[]): string | undefined {
  const raw = flagValue(args, ...names);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requiredFlag(
  args: ParsedAuthorArgs,
  command: string,
  flag: string,
  placeholder: string,
  ...names: string[]
): string {
  const raw = optionalFlag(args, ...names);
  if (raw === undefined) {
    throw new UsageError(`${command} requires --${flag} <${placeholder}>`);
  }
  return raw;
}

function optionalBoolean(args: ParsedAuthorArgs, name: string): boolean | undefined {
  return args.booleans.get(normalizeFlagName(name));
}

function wantsJson(args: ParsedAuthorArgs): boolean {
  return optionalBoolean(args, "json") === true;
}

function contextSigner(ctx: DecisionAuthorCliContext): PrincipalKeypair {
  const signer = ctx.signer ?? ctx.identity;
  if (!signer) {
    throw new UsageError("decision-author requires an authoring signer principal");
  }
  return signer;
}

function resolveScope(args: ParsedAuthorArgs, ctx: DecisionAuthorCliContext): string {
  const explicit = optionalFlag(args, "scope", "scope-id");
  if (explicit !== undefined) return explicit;
  const fallback = ctx.scopeId?.trim();
  if (fallback && fallback.length > 0) return fallback;
  throw new UsageError("decision-author requires --scope <scopeId>");
}

function responseOutcome(
  args: ParsedAuthorArgs,
  data: Record<string, unknown>,
  text: string,
): DecisionAuthorCommandOutcome {
  const payload = { success: true, ...data };
  const json = wantsJson(args);
  return {
    data: payload,
    text: json ? JSON.stringify(payload) : text,
    exitCode: 0,
    json,
  };
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

export const DECISION_AUTHOR_HELP = `Usage: cortex decision-author <action> <verb> [options]

Actions:
  policy set     Author and persist a versioned local authority policy
  register set   Author and persist a register/snapshot coverage config
  rule add       Author a default rule or request from a live evidence quote
  grant add      Author an exception grant (authoring is separate from approval)
  revoke add     Author a revocation targeting an existing grant reference
  deny add       Author a denial targeting an existing request reference

Common options:
  --scope <id>          Owning scope (defaults to the session scope)
  --setting <key>       Decision setting key
  --subject <subject>   Decision subject (default "*" for default rules)
  --value <value>       Decision value (required for default rules and grants)
  --unit <unit>         Optional unit (requires a value)
  --evidence <id>       Live parent evidence id
  --quote <text>        Verbatim quote from that parent evidence
  --valid-from <when>   Inclusive start instant (epoch ms or ISO timestamp)
  --valid-until <when>  Exclusive end instant (must be later than --valid-from)
  --target <ref>        Target reference (grant replacement, deny request, revoke grant)
  --reference <ref>     Optional stable decision reference
  --approve             Approve after authoring with the distinct ctx.approver principal
  --json                Machine-readable JSON output

Policy options: --revision, --effective-from, --effective-to, --issued-at,
  --default-scope, --register-scope, --decision-scope, --decision-maker,
  --general-default-subject, --subject-alias <alias=canonical>
Register options: --revision, --method register|snapshot, --source-id,
  --covered-from, --covered-to, --signed/--unsigned, --authorized/--configured,
  --feed-state, and coverage failure flags (--stale, --partial-sync, …)
`;

// ---------------------------------------------------------------------------
// Policy / register persistence
// ---------------------------------------------------------------------------

function runPolicySet(args: ParsedAuthorArgs, ctx: DecisionAuthorCliContext): DecisionAuthorCommandOutcome {
  const command = "policy set";
  const scopeId = resolveScope(args, ctx);
  const settingList = listFlag(args, "setting");
  if (settingList.length === 0) {
    throw new UsageError("policy set requires --setting <key>");
  }
  if (settingList.length > 1) {
    throw new UsageError("policy set accepts one --setting per invocation (quote and re-run for more)");
  }
  const revision = requiredFlag(args, command, "revision", "rev", "revision", "policy-revision");
  const effectiveFrom = requiredFlag(
    args,
    command,
    "effective-from",
    "when",
    "effective-from",
  );
  const effectiveTo = optionalFlag(args, "effective-to");
  const issuedAt = optionalFlag(args, "issued-at");
  const aliases: Record<string, string> = {};
  for (const entry of flagValues(args, "subject-alias")) {
    const eq = entry.indexOf("=");
    if (eq <= 0 || eq === entry.length - 1) {
      throw new UsageError("--subject-alias must be alias=canonicalSubject");
    }
    aliases[entry.slice(0, eq).trim()] = entry.slice(eq + 1).trim();
  }

  const settingInput = {
    setting: settingList[0] as string,
    defaultSourceScopes: listFlag(args, "default-scope", "default-scopes", "default-source-scope", "default-source-scopes"),
    registerSourceScopes: listFlag(args, "register-scope", "register-scopes", "register-source-scope", "register-source-scopes"),
    decisionScopes: listFlag(args, "decision-scope", "decision-scopes"),
    decisionMakerPrincipalIds: listFlag(args, "decision-maker", "decision-makers"),
    generalDefaultSubjects: listFlag(args, "general-default-subject", "general-default-subjects"),
    ...(Object.keys(aliases).length > 0 ? { subjectAliases: aliases } : {}),
  };
  const policyInput: AuthorPolicyInput = {
    revision,
    effectiveFrom,
    ...(effectiveTo !== undefined ? { effectiveTo } : {}),
    ...(issuedAt !== undefined ? { issuedAt } : {}),
    settings: [settingInput],
  };
  const persisted = persistScopeResolutionConfig(ctx.engine, {
    scopeId,
    policy: policyInput,
    signer: ctx.policySigner ?? contextSigner(ctx),
  });
  const policy = persisted.policy as ResolutionAuthorityPolicy;
  const data = {
    command: "decision-author policy set",
    scopeId,
    revision: policy.revision,
    policy,
    scope: persisted.scope,
  };
  const text = [
    `Saved resolution policy ${policy.revision} for ${policy.settings.map((entry) => entry.setting).join(", ")} in scope ${scopeId}.`,
    `effective [${policy.effectiveFrom}${policy.effectiveTo !== undefined ? `, ${policy.effectiveTo}` : ""}); decision makers: ${
      policy.settings.flatMap((entry) => entry.decisionMakerPrincipalIds).join(", ") || "(none)"
    }.`,
  ].join("\n");
  return responseOutcome(args, data, text);
}

function runRegisterSet(args: ParsedAuthorArgs, ctx: DecisionAuthorCliContext): DecisionAuthorCommandOutcome {
  const command = "register set";
  const scopeId = resolveScope(args, ctx);
  const revision = requiredFlag(args, command, "revision", "rev", "revision");
  const rawMethod = optionalFlag(args, "method");
  if (rawMethod !== undefined && rawMethod !== "register" && rawMethod !== "snapshot") {
    throw new UsageError("--method must be register or snapshot");
  }
  const signedFlag = optionalBoolean(args, "signed");
  const unsignedFlag = optionalBoolean(args, "unsigned");
  if (signedFlag === true && unsignedFlag === true) {
    throw new UsageError("use either --signed or --unsigned, not both");
  }
  const signed =
    unsignedFlag === true ? false : signedFlag !== undefined ? signedFlag : undefined;
  const feedState = optionalFlag(args, "feed-state");
  if (
    feedState !== undefined &&
    !["current", "partial", "missing", "interrupted"].includes(feedState)
  ) {
    throw new UsageError("--feed-state must be current, partial, missing or interrupted");
  }
  const registerSettings = listFlag(args, "setting", "settings");
  const registerSubjects = listFlag(args, "subject", "subjects");
  const registerInput: AuthorRegisterInput = {
    sourceId: optionalFlag(args, "source-id") ?? scopeId,
    ...(registerSettings.length > 0 ? { settings: registerSettings } : {}),
    ...(registerSubjects.length > 0 ? { subjects: registerSubjects } : {}),
    ...(rawMethod !== undefined ? { method: rawMethod as "register" | "snapshot" } : {}),
    revision,
    ...(optionalFlag(args, "covered-from") !== undefined
      ? { coveredFrom: optionalFlag(args, "covered-from") }
      : {}),
    ...(optionalFlag(args, "covered-to") !== undefined
      ? { coveredTo: optionalFlag(args, "covered-to") }
      : {}),
    ...(signed !== undefined ? { signed } : {}),
    ...(optionalBoolean(args, "authorized") !== undefined
      ? { authorized: optionalBoolean(args, "authorized") }
      : {}),
    ...(optionalBoolean(args, "configured") !== undefined
      ? { configured: optionalBoolean(args, "configured") }
      : {}),
    ...(feedState !== undefined
      ? { feedState: feedState as "current" | "partial" | "missing" | "interrupted" }
      : {}),
    ...(optionalBoolean(args, "consistent") !== undefined
      ? { consistent: optionalBoolean(args, "consistent") }
      : {}),
    ...(optionalBoolean(args, "exhaustive") !== undefined
      ? { exhaustive: optionalBoolean(args, "exhaustive") }
      : {}),
    ...(optionalBoolean(args, "truncated") !== undefined
      ? { truncated: optionalBoolean(args, "truncated") }
      : {}),
    ...(optionalBoolean(args, "overflowed") !== undefined
      ? { overflowed: optionalBoolean(args, "overflowed") }
      : {}),
    ...(optionalBoolean(args, "partial-sync") !== undefined
      ? { partialSync: optionalBoolean(args, "partial-sync") }
      : {}),
    ...(optionalBoolean(args, "stale") !== undefined
      ? { stale: optionalBoolean(args, "stale") }
      : {}),
    ...(optionalBoolean(args, "missing-feeds") !== undefined
      ? { missingFeeds: optionalBoolean(args, "missing-feeds") }
      : {}),
    ...(optionalBoolean(args, "unresolved-gaps") !== undefined
      ? { unresolvedGaps: optionalBoolean(args, "unresolved-gaps") }
      : {}),
    ...(optionalBoolean(args, "scope-restricted") !== undefined
      ? { scopeRestricted: optionalBoolean(args, "scope-restricted") }
      : {}),
    ...(optionalBoolean(args, "filtered-required-records") !== undefined
      ? { filteredRequiredRecords: optionalBoolean(args, "filtered-required-records") }
      : {}),
    ...(optionalBoolean(args, "changed-since") !== undefined
      ? { changedSince: optionalBoolean(args, "changed-since") }
      : {}),
  };
  const persisted = persistScopeResolutionConfig(ctx.engine, {
    scopeId,
    register: registerInput,
    signer: ctx.policySigner ?? contextSigner(ctx),
  });
  const register = persisted.register as ResolutionRegisterConfig;
  const data = {
    command: "decision-author register set",
    scopeId,
    revision: register.revision,
    register,
    scope: persisted.scope,
  };
  const text = [
    `Saved ${register.method ?? "register"} coverage ${register.revision} for scope ${scopeId} (source ${register.sourceId ?? scopeId}).`,
    `authorized: ${String(register.authorized ?? true)}; configured: ${String(register.configured ?? true)}${
      register.method === "snapshot"
        ? `; covered [${String(register.coveredFrom)}, ${String(register.coveredTo)})`
        : ""
    }.`,
  ].join("\n");
  return responseOutcome(args, data, text);
}

// ---------------------------------------------------------------------------
// Decision authoring commands
// ---------------------------------------------------------------------------

function resolveKindFlag(args: ParsedAuthorArgs, command: string): "fact" | "procedure" | undefined {
  const raw = optionalFlag(args, "kind");
  if (raw === undefined) return undefined;
  if (raw !== "fact" && raw !== "procedure") {
    throw new UsageError(`${command} --kind must be fact or procedure`);
  }
  return raw;
}

function commonAuthorFields(
  args: ParsedAuthorArgs,
  command: string,
): Pick<
  AuthorDecisionBeliefInput,
  | "evidenceId"
  | "quote"
  | "validFrom"
  | "validUntil"
  | "reference"
  | "beliefId"
  | "kind"
> {
  const evidenceId = requiredFlag(args, command, "evidence", "evidenceId", "evidence", "evidence-id");
  const quote = requiredFlag(args, command, "quote", "verbatim text", "quote");
  const validFrom = requiredFlag(args, command, "valid-from", "when", "valid-from", "from");
  const validUntil = optionalFlag(args, "valid-until", "until", "valid-to");
  const reference = optionalFlag(args, "reference", "ref");
  const beliefId = optionalFlag(args, "belief-id", "belief");
  const kind = resolveKindFlag(args, command);
  return {
    evidenceId,
    quote,
    validFrom,
    ...(validUntil !== undefined ? { validUntil } : {}),
    ...(reference !== undefined ? { reference } : {}),
    ...(beliefId !== undefined ? { beliefId } : {}),
    ...(kind !== undefined ? { kind } : {}),
  };
}

function decisionSummary(authored: AuthoredDecisionBelief, approval?: ApprovedDecisionBelief): string {
  const statement = authored.statement;
  const value =
    statement.value !== undefined
      ? ` = ${statement.value}${statement.unit !== undefined ? ` ${statement.unit}` : ""}`
      : "";
  const target = statement.target !== undefined ? ` targeting ${statement.target}` : "";
  const head = `Authored ${authored.role} ${authored.belief.id} for ${authored.claimKey}${value}${target} (reference ${authored.reference}) from ${authored.evidence.id}.`;
  const quote = `Quote: "${authored.quote}"`;
  if (approval) {
    return `${head}\nApproved by ${approval.approvedBy} (audit ${approval.approvalAuditHash}).\n${quote}`;
  }
  if (authored.requiresApproval) {
    return `${head}\nApproval pending: a distinct human or curator must approve payloadHash ${authored.belief.payloadHash}.\n${quote}`;
  }
  return `${head}\n${quote}`;
}

function authoredData(
  authored: AuthoredDecisionBelief,
  approval?: ApprovedDecisionBelief,
): Record<string, unknown> {
  const finalBelief = approval?.belief ?? authored.belief;
  return {
    scopeId: authored.evidence.scopeId,
    beliefId: authored.belief.id,
    belief: finalBelief,
    statement: authored.statement,
    role: authored.role,
    reference: authored.reference,
    subject: authored.subject,
    setting: authored.setting,
    claimKey: authored.claimKey,
    content: authored.content,
    payloadHash: authored.belief.payloadHash,
    evidenceId: authored.evidence.id,
    quote: authored.quote,
    requiresApproval: authored.requiresApproval,
    approved: approval !== undefined,
    approvalPending: authored.approvalPending && approval === undefined,
    standing: finalBelief.standing,
    ...(approval !== undefined
      ? {
          approval: {
            approvedBy: approval.approvedBy,
            auditHash: approval.approvalAuditHash,
            payloadHash: approval.payloadHash,
          },
        }
      : {}),
  };
}

function maybeApprove(
  args: ParsedAuthorArgs,
  ctx: DecisionAuthorCliContext,
  authored: AuthoredDecisionBelief,
): ApprovedDecisionBelief | undefined {
  if (optionalBoolean(args, "approve") !== true) return undefined;
  const approver = ctx.approver ?? contextSigner(ctx);
  return approveDecisionBelief(ctx.engine, {
    beliefId: authored.belief.id,
    payloadHash: authored.belief.payloadHash,
    approver,
  });
}

async function runRuleAdd(args: ParsedAuthorArgs, ctx: DecisionAuthorCliContext): Promise<DecisionAuthorCommandOutcome> {
  const command = "rule add";
  const scopeId = resolveScope(args, ctx);
  const rawRole = optionalFlag(args, "role") ?? "default";
  if (!(DECISION_ROLES as readonly string[]).includes(rawRole)) {
    throw new UsageError(`rule add --role must be one of ${DECISION_ROLES.join(", ")}`);
  }
  const role = rawRole as DecisionRole;
  const setting = requiredFlag(args, command, "setting", "key", "setting");
  const subject = optionalFlag(args, "subject");
  if (role !== "default" && subject === undefined) {
    throw new UsageError(`rule add with --role ${role} requires --subject <subject>`);
  }
  const target = optionalFlag(args, "target", "target-reference");
  if ((role === "deny" || role === "revoke") && target === undefined) {
    throw new UsageError(`rule add with --role ${role} requires --target <reference>`);
  }
  const common = commonAuthorFields(args, command);
  const authored = await authorDecisionBelief(
    ctx.engine,
    {
      ...common,
      scopeId,
      role,
      ...(subject !== undefined ? { subject } : {}),
      setting,
      ...(optionalFlag(args, "value") !== undefined ? { value: optionalFlag(args, "value") } : {}),
      ...(optionalFlag(args, "unit") !== undefined ? { unit: optionalFlag(args, "unit") } : {}),
      ...(target !== undefined ? { targetReference: target } : {}),
    },
    contextSigner(ctx),
  );
  const approval = maybeApprove(args, ctx, authored);
  return responseOutcome(
    args,
    { command: "decision-author rule add", ...authoredData(authored, approval) },
    decisionSummary(authored, approval),
  );
}

async function runGrantAdd(args: ParsedAuthorArgs, ctx: DecisionAuthorCliContext): Promise<DecisionAuthorCommandOutcome> {
  const command = "grant add";
  const scopeId = resolveScope(args, ctx);
  const subject = requiredFlag(args, command, "subject", "subject", "subject");
  const setting = requiredFlag(args, command, "setting", "key", "setting");
  const value = requiredFlag(args, command, "value", "value", "value");
  const unit = optionalFlag(args, "unit");
  const target = optionalFlag(args, "target", "target-reference");
  const common = commonAuthorFields(args, command);
  const authored = await authorDecisionBelief(
    ctx.engine,
    {
      ...common,
      scopeId,
      role: "grant",
      subject,
      setting,
      value,
      ...(unit !== undefined ? { unit } : {}),
      ...(target !== undefined ? { targetReference: target } : {}),
    },
    contextSigner(ctx),
  );
  const approval = maybeApprove(args, ctx, authored);
  return responseOutcome(
    args,
    { command: "decision-author grant add", ...authoredData(authored, approval) },
    decisionSummary(authored, approval),
  );
}

async function runRevokeAdd(args: ParsedAuthorArgs, ctx: DecisionAuthorCliContext): Promise<DecisionAuthorCommandOutcome> {
  const command = "revoke add";
  const scopeId = resolveScope(args, ctx);
  const target = requiredFlag(args, command, "target", "grantReference", "target", "target-reference", "grant");
  const subject = optionalFlag(args, "subject");
  const setting = optionalFlag(args, "setting");
  const common = commonAuthorFields(args, command);
  const input: RevokeDecisionGrantInput = {
    ...common,
    scopeId,
    targetReference: target,
    ...(subject !== undefined ? { subject } : {}),
    ...(setting !== undefined ? { setting } : {}),
  };
  const authored = await revokeDecisionGrant(ctx.engine, input, contextSigner(ctx));
  const approval = maybeApprove(args, ctx, authored);
  return responseOutcome(
    args,
    {
      command: "decision-author revoke add",
      ...authoredData(authored, approval),
      targetReference: authored.targetReference,
      targetGrantId: authored.targetGrant.id,
    },
    decisionSummary(authored, approval),
  );
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export async function runDecisionAuthorCommand(
  argv: readonly string[],
  ctx: DecisionAuthorCliContext,
): Promise<DecisionAuthorCommandOutcome>;
export async function runDecisionAuthorCommand(
  ctx: DecisionAuthorCliContext,
  argv: readonly string[],
): Promise<DecisionAuthorCommandOutcome>;
export async function runDecisionAuthorCommand(
  first: readonly string[] | DecisionAuthorCliContext,
  second: readonly string[] | DecisionAuthorCliContext,
): Promise<DecisionAuthorCommandOutcome> {
  const argv = (Array.isArray(first) ? first : second) as readonly string[];
  const ctx = (Array.isArray(first) ? second : first) as DecisionAuthorCliContext;
  if (!ctx || typeof ctx !== "object" || !ctx.engine) {
    throw new UsageError("decision-author requires a CortexEngine context");
  }
  const args = parseDecisionAuthorArgv(argv);
  if (optionalBoolean(args, "help") === true || args.positionals.length === 0) {
    const payload = {
      success: true,
      command: "decision-author",
      usage: DECISION_AUTHOR_HELP,
    };
    return {
      data: payload,
      text: wantsJson(args) ? JSON.stringify(payload) : DECISION_AUTHOR_HELP,
      exitCode: 0,
      json: wantsJson(args),
    };
  }
  const action = args.positionals[0] as string;
  const verb = args.positionals[1] as string | undefined;
  if (
    (action === "policy" && verb === "set") || action === "policy-set"
  ) return runPolicySet(args, ctx);
  if (
    (action === "register" && verb === "set") || action === "register-set"
  ) return runRegisterSet(args, ctx);
  if ((action === "rule" && verb === "add") || action === "rule-add") {
    return runRuleAdd(args, ctx);
  }
  if ((action === "grant" && verb === "add") || action === "grant-add") {
    return runGrantAdd(args, ctx);
  }
  if ((action === "revoke" && verb === "add") || action === "revoke-add") {
    return runRevokeAdd(args, ctx);
  }
  if ((action === "deny" && verb === "add") || action === "deny-add") {
    const scopeId = resolveScope(args, ctx);
    const command = "deny add";
    const subject = requiredFlag(args, command, "subject", "subject", "subject");
    const setting = requiredFlag(args, command, "setting", "key", "setting");
    const target = requiredFlag(args, command, "target", "requestReference", "target", "target-reference");
    const common = commonAuthorFields(args, command);
    const authored = await authorDecisionBelief(
      ctx.engine,
      {
        ...common,
        scopeId,
        role: "deny",
        subject,
        setting,
        targetReference: target,
        ...(optionalFlag(args, "value") !== undefined ? { value: optionalFlag(args, "value") } : {}),
        ...(optionalFlag(args, "unit") !== undefined ? { unit: optionalFlag(args, "unit") } : {}),
      },
      contextSigner(ctx),
    );
    const approval = maybeApprove(args, ctx, authored);
    return responseOutcome(
      args,
      { command: "decision-author deny add", ...authoredData(authored, approval) },
      decisionSummary(authored, approval),
    );
  }
  throw new UsageError(
    `unknown decision-author subcommand "${args.positionals.slice(0, 2).join(" ")}" (expected policy set, register set, rule add, grant add, revoke add, deny add)`,
  );
}

export type { AuthorPolicyInput, AuthorRegisterInput, PersistScopeResolutionConfigInput };
