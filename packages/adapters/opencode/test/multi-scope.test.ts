/**
 * Multi-scope parity for the OpenCode adapter (`cortex/multi-scope@1`, R1–R5).
 *
 * Every test is a pair: the negative control proves the narrow behaviour still
 * holds (a pinned scope never leaks, a forbidden scope never returns data),
 * and the positive control proves the wider behaviour is actually reachable.
 * The real `CortexEngine` runs in memory; only the signing principal and the
 * plugin options are injected.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  ALL_SCOPES_WILDCARD,
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  buildOpenCodeConfig,
  buildOpenCodeInstallCommands,
  createOpenCodeCortexPlugin,
  serializeOpenCodeConfig,
  type OpenCodeCortexPlugin,
  type OpenCodeCortexPluginOptions,
  type OpenCodeLocalServer,
} from "../src/index.ts";

const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) {
    const engine = engines.pop();
    try {
      engine?.close();
    } catch {
      // already closed
    }
  }
});

interface Harness {
  engine: CortexEngine;
  principal: PrincipalKeypair;
  plugin: OpenCodeCortexPlugin;
}

function makeHarness(overrides: Partial<OpenCodeCortexPluginOptions> = {}): Harness {
  const engine = overrides.engine ?? new CortexEngine({ dbPath: ":memory:" });
  if (!overrides.engine) engines.push(engine);
  const principal = overrides.principal ?? generateKeypair("opencode:multi-agent", "agent");
  const plugin = createOpenCodeCortexPlugin({
    engine,
    principal,
    logger: () => {},
    ...overrides,
  });
  return { engine, principal, plugin };
}

async function seedScope(
  engine: CortexEngine,
  principal: PrincipalKeypair,
  scopeId: string,
  contents: string[],
): Promise<void> {
  if (!engine.getPrincipal(principal.principalId)) {
    engine.registerPrincipal(principal);
  }
  if (!engine.getScope(scopeId)) {
    engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, principal);
  }
  for (const content of contents) {
    await engine.recordEvidence(
      { scopeId, content, sourceClass: "multi_scope_note" },
      principal,
    );
  }
}

const QUERY = "orion release train cutover checklist";

async function seedTwoScopes(): Promise<Harness> {
  const harness = makeHarness();
  await seedScope(harness.engine, harness.principal, "scope:alpha", [
    "Orion release train alpha cutover checklist",
  ]);
  await seedScope(harness.engine, harness.principal, "scope:beta", [
    "Orion release train beta cutover checklist",
  ]);
  return harness;
}

function scopeIdsOf(items: ReadonlyArray<{ scopeId: string }>): string[] {
  return [...new Set(items.map((item) => item.scopeId))].sort();
}

async function expectCortexError(
  run: () => Promise<unknown>,
  code: string,
): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CortexError);
  expect((caught as CortexError).code).toBe(code);
}

describe("multi-scope recall defaults (R1/R3)", () => {
  test("unpinned default recalls every scope while a pinned scope never leaks", async () => {
    const harness = await seedTwoScopes();

    // Positive control: no pinned scope and no per-call scope → full recall.
    const unpinned = makeHarness({ engine: harness.engine, principal: harness.principal });
    const both = await unpinned.plugin.prompt({ prompt: QUERY });
    expect(both).toBeDefined();
    expect(scopeIdsOf(both?.items ?? [])).toEqual(["scope:alpha", "scope:beta"]);
    expect(both?.scopeId).toBe(ALL_SCOPES_WILDCARD);
    // The bound write scope exists too, so it is honestly part of the search.
    expect([...(both?.scopesQueried ?? [])].sort()).toEqual([
      "scope:alpha",
      "scope:beta",
      "scope:private",
    ]);
    expect((both?.scopeFacets ?? []).map((facet) => facet.scopeId)).toEqual([
      "scope:alpha",
      "scope:beta",
    ]);
    expect((both?.scopeFacets ?? []).map((facet) => facet.count)).toEqual([1, 1]);

    // Negative control: a pinned plugin stays byte-identically single-scope.
    const pinned = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      scopeId: "scope:alpha",
    });
    const alphaOnly = await pinned.plugin.prompt({ prompt: QUERY });
    expect(alphaOnly).toBeDefined();
    expect(scopeIdsOf(alphaOnly?.items ?? [])).toEqual(["scope:alpha"]);
    expect(alphaOnly?.scopeId).toBe("scope:alpha");
    expect(alphaOnly?.items.every((item) => item.scopeId === "scope:alpha")).toBe(true);

    // R5: the wide read never widens writes — turns stay in the write scope.
    await unpinned.plugin.turnEnd({
      sessionID: "ses_multi",
      turnIndex: 0,
      prompt: "record this turn",
      message: "turn recorded",
    });
    const turn = (scopeId: string) =>
      unpinned.engine
        .listEvidence(scopeId)
        .filter((entry) => entry.sourceClass === "opencode_turn");
    expect(turn(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(1);
    expect(turn("scope:alpha")).toHaveLength(0);
    expect(turn("scope:beta")).toHaveLength(0);
  });

  test("a concrete recallScopeIds list is the default without widening writes", async () => {
    const harness = await seedTwoScopes();

    // Positive control: the configured list is the default read target.
    const subset = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      scopeId: "scope:alpha",
      recallScopeIds: ["scope:alpha", "scope:beta"],
    });
    const spanned = await subset.plugin.prompt({ prompt: QUERY });
    expect(scopeIdsOf(spanned?.items ?? [])).toEqual(["scope:alpha", "scope:beta"]);
    expect([...(spanned?.scopesQueried ?? [])].sort()).toEqual([
      "scope:alpha",
      "scope:beta",
    ]);

    // Negative control: the write scope stays the pinned singular `scopeId`.
    const checkpoint = await subset.plugin.compaction({
      sessionID: "ses_recall_config",
      messages: ["configured recall must not move the checkpoint"],
    });
    expect(checkpoint?.checkpoint?.scopeId).toBe("scope:alpha");
    expect(
      harness.engine
        .listEvidence("scope:beta")
        .filter((entry) => entry.sourceClass === "opencode_compaction_checkpoint"),
    ).toHaveLength(0);
  });

  test("per-prompt scopeIds narrow and '*' widens over the pinned default", async () => {
    const harness = await seedTwoScopes();
    const pinned = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      scopeId: "scope:alpha",
    });

    // Negative control: the pinned default stays alpha for every turn.
    const defaulted = await pinned.plugin.prompt({ prompt: QUERY });
    expect(scopeIdsOf(defaulted?.items ?? [])).toEqual(["scope:alpha"]);

    // Explicit subset, singular or plural, only searches what was asked for.
    const single = await pinned.plugin.prompt({ prompt: QUERY, scopeId: "scope:beta" });
    expect(scopeIdsOf(single?.items ?? [])).toEqual(["scope:beta"]);
    expect(single?.scopeId).toBe("scope:beta");

    const subset = await pinned.plugin.prompt({
      prompt: QUERY,
      scopeIds: ["scope:alpha", "scope:beta"],
    });
    expect(scopeIdsOf(subset?.items ?? [])).toEqual(["scope:alpha", "scope:beta"]);

    // Positive control: the "*" override widens a pinned plugin per call only.
    const widened = await pinned.plugin.prompt({ prompt: QUERY, scopeId: ALL_SCOPES_WILDCARD });
    expect(scopeIdsOf(widened?.items ?? [])).toEqual(["scope:alpha", "scope:beta"]);
    expect(widened?.scopeId).toBe(ALL_SCOPES_WILDCARD);
    const afterWiden = await pinned.plugin.prompt({ prompt: QUERY });
    expect(scopeIdsOf(afterWiden?.items ?? [])).toEqual(["scope:alpha"]);
  });
});

describe("allowedScopes is fail-closed (R2/R3)", () => {
  test("wildcard recall is clipped to the allowlist and explicit scopes fail closed", async () => {
    const harness = await seedTwoScopes();
    const clipped = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["scope:alpha"],
    });

    // Positive control: clipped open-default returns only authorized scopes.
    const result = await clipped.plugin.prompt({ prompt: QUERY });
    expect(scopeIdsOf(result?.items ?? [])).toEqual(["scope:alpha"]);
    expect(result?.scopesQueried).toEqual(["scope:alpha"]);

    // Explicit forbidden scopes throw before any existence check.
    await expectCortexError(
      () => clipped.plugin.prompt({ prompt: QUERY, scopeId: "scope:beta" }),
      "scope_forbidden",
    );
    await expectCortexError(
      () =>
        clipped.plugin.prompt({
          prompt: QUERY,
          scopeIds: ["scope:alpha", "scope:beta"],
        }),
      "scope_forbidden",
    );
    // A forbidden scope that does not exist still reports `scope_forbidden`,
    // so the allowlist never leaks scope existence.
    await expectCortexError(
      () => clipped.plugin.prompt({ prompt: QUERY, scopeId: "scope:ghost" }),
      "scope_forbidden",
    );

    // Negative control for R2: an authorized explicit scope still works.
    const authorized = await clipped.plugin.prompt({ prompt: QUERY, scopeId: "scope:alpha" });
    expect(scopeIdsOf(authorized?.items ?? [])).toEqual(["scope:alpha"]);

    // Positive control: a wider allowlist (or "*") returns both scopes.
    const wide = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["scope:alpha", "scope:beta"],
    });
    expect(scopeIdsOf((await wide.plugin.prompt({ prompt: QUERY }))?.items ?? [])).toEqual([
      "scope:alpha",
      "scope:beta",
    ]);
    const wildcardAllowlist = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: [ALL_SCOPES_WILDCARD],
    });
    expect(
      scopeIdsOf((await wildcardAllowlist.plugin.prompt({ prompt: QUERY }))?.items ?? []),
    ).toEqual(["scope:alpha", "scope:beta"]);
  });

  test("an empty authorized set answers honestly with scope_empty", async () => {
    const harness = await seedTwoScopes();

    // Positive control: the same store with an open allowlist finds items.
    const open = makeHarness({ engine: harness.engine, principal: harness.principal });
    const openResult = await open.plugin.prompt({ prompt: QUERY });
    expect(scopeIdsOf(openResult?.items ?? [])).toEqual(["scope:alpha", "scope:beta"]);

    // Negative control: no authorized scope → honest empty, never a fallback.
    const none = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: [],
    });
    const empty = await none.plugin.prompt({ prompt: QUERY });
    expect(empty).toBeDefined();
    expect(empty?.status).toBe("nothing_known");
    expect(empty?.abstentionReason).toBe("scope_empty");
    expect(empty?.items).toEqual([]);
    expect(empty?.context).toBe("");
    expect(empty?.scopesQueried).toEqual([]);
    expect(empty?.scopeFacets).toEqual([]);

    // An allowlist whose scopes do not exist in the store is equally empty.
    const ghost = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["scope:ghost"],
    });
    expect((await ghost.plugin.prompt({ prompt: QUERY }))?.abstentionReason).toBe(
      "scope_empty",
    );
  });
});

describe("scope request validation (R1)", () => {
  test("rejects conflicting, empty and mixed scope lists and accepts each valid shape", async () => {
    const harness = await seedTwoScopes();
    const { plugin } = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
    });

    // Negative controls: every ambiguous shape fails closed before recall.
    await expectCortexError(
      () => plugin.prompt({ prompt: QUERY, scopeId: "scope:alpha", scopeIds: ["scope:alpha"] }),
      "invalid_request",
    );
    await expectCortexError(
      () => plugin.prompt({ prompt: QUERY, scopeId: ALL_SCOPES_WILDCARD, scopeIds: ALL_SCOPES_WILDCARD }),
      "invalid_request",
    );
    await expectCortexError(() => plugin.prompt({ prompt: QUERY, scopeIds: [] }), "invalid_request");
    await expectCortexError(
      () => plugin.prompt({ prompt: QUERY, scopeIds: [ALL_SCOPES_WILDCARD, "scope:alpha"] }),
      "invalid_request",
    );
    await expectCortexError(() => plugin.prompt({ prompt: QUERY, scopeId: "  " }), "invalid_request");

    // Positive controls: one singular, one plural list, and one wildcard all work.
    expect(scopeIdsOf((await plugin.prompt({ prompt: QUERY, scopeId: "scope:alpha" }))?.items ?? [])).toEqual([
      "scope:alpha",
    ]);
    expect(
      scopeIdsOf((await plugin.prompt({ prompt: QUERY, scopeIds: ["scope:alpha"] }))?.items ?? []),
    ).toEqual(["scope:alpha"]);
    expect(scopeIdsOf((await plugin.prompt({ prompt: QUERY, scopeIds: ALL_SCOPES_WILDCARD }))?.items ?? [])).toEqual([
      "scope:alpha",
      "scope:beta",
    ]);
  });

  test("an explicit unknown scope inside the allowlist reports scope_unknown", async () => {
    const harness = await seedTwoScopes();
    const { plugin } = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
    });
    await expectCortexError(
      () => plugin.prompt({ prompt: QUERY, scopeId: "scope:ghost" }),
      "scope_unknown",
    );
  });
});

describe("writes and checkpoints stay single-scope (R5)", () => {
  test("compaction targets one concrete scope and rejects the wildcard", async () => {
    const harness = await seedTwoScopes();
    const { plugin, engine } = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
    });
    const checkpoints = (scopeId: string) =>
      engine
        .listEvidence(scopeId)
        .filter((entry) => entry.sourceClass === "opencode_compaction_checkpoint");

    // Positive control: the omitted scope keeps the single-scope default.
    const defaulted = await plugin.compaction({
      sessionID: "ses_default",
      messages: ["default checkpoint transcript"],
    });
    expect(defaulted?.durable).toBe(true);
    expect(defaulted?.checkpoint?.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(checkpoints(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(1);

    // A concrete per-call scope writes there and nowhere else.
    const scoped = await plugin.compaction({
      sessionID: "ses_alpha",
      messages: ["alpha checkpoint transcript"],
      scopeId: "scope:alpha",
    });
    expect(scoped?.checkpoint?.scopeId).toBe("scope:alpha");
    expect(checkpoints("scope:alpha")).toHaveLength(1);
    expect(checkpoints("scope:beta")).toHaveLength(0);
    expect(checkpoints(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(1);

    // Negative controls: "*" and any plural list are never write targets.
    await expectCortexError(
      () => plugin.compaction({ messages: ["wildcard"], scopeId: ALL_SCOPES_WILDCARD }),
      "invalid_request",
    );
    await expectCortexError(
      () => plugin.compaction({ messages: ["plural"], scopeIds: ["scope:alpha"] }),
      "invalid_request",
    );
    await expectCortexError(
      () => plugin.compaction({ messages: ["plural wildcard"], scopeIds: ALL_SCOPES_WILDCARD }),
      "invalid_request",
    );
    await expectCortexError(
      () => plugin.compaction({ messages: ["blank"], scopeId: "  " }),
      "invalid_request",
    );
    // None of the rejected calls wrote a checkpoint anywhere.
    expect(checkpoints("scope:alpha")).toHaveLength(1);
    expect(checkpoints("scope:beta")).toHaveLength(0);
    expect(checkpoints(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(1);
  });

  test("turn ingestion never writes outside allowedScopes", async () => {
    const harness = await seedTwoScopes();
    const turns = (scopeId: string) =>
      harness.engine
        .listEvidence(scopeId)
        .filter((entry) => entry.sourceClass === "opencode_turn");
    const turn = {
      sessionID: "ses_turn_allowlist",
      turnIndex: 0,
      prompt: "record this turn",
      message: "turn recorded",
    };

    // Negative control: the default write scope is outside the allowlist, so
    // the turn is dropped instead of leaking into `scope:private`.
    const outside = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["scope:alpha"],
    });
    await outside.plugin.turnEnd(turn);
    expect(turns(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(0);
    expect(turns("scope:alpha")).toHaveLength(0);

    // Positive control: pinning the write target inside the allowlist writes.
    const inside = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["scope:alpha"],
      scopeId: "scope:alpha",
    });
    await inside.plugin.turnEnd(turn);
    expect(turns("scope:alpha")).toHaveLength(1);
    expect(turns(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(0);
  });

  test("a wildcard plugin-level scopeId is rejected at creation", async () => {
    const harness = await seedTwoScopes();
    expect(() =>
      makeHarness({
        engine: harness.engine,
        principal: harness.principal,
        scopeId: ALL_SCOPES_WILDCARD,
      }),
    ).toThrow(CortexError);
    try {
      makeHarness({
        engine: harness.engine,
        principal: harness.principal,
        scopeId: ALL_SCOPES_WILDCARD,
      });
    } catch (error) {
      expect((error as CortexError).code).toBe("invalid_request");
    }
  });
});

describe("scope aliases mirror resolveScopeId/resolveScopeAlias (R1/R2)", () => {
  test("bare and canonical forms match in both directions without widening", async () => {
    const harness = await seedTwoScopes();

    // allowedScopes written bare authorizes the canonical stored id.
    const bareAllowlist = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["alpha"],
    });
    const canonicalRequest = await bareAllowlist.plugin.prompt({
      prompt: QUERY,
      scopeId: "scope:alpha",
    });
    expect(scopeIdsOf(canonicalRequest?.items ?? [])).toEqual(["scope:alpha"]);

    // allowedScopes written canonical authorizes the bare request id.
    const canonicalAllowlist = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["scope:alpha"],
    });
    const bareRequest = await canonicalAllowlist.plugin.prompt({
      prompt: QUERY,
      scopeId: "alpha",
    });
    expect(scopeIdsOf(bareRequest?.items ?? [])).toEqual(["scope:alpha"]);

    // Wildcard/default clipping honors the alias form too.
    const clipped = await bareAllowlist.plugin.prompt({ prompt: QUERY });
    expect(scopeIdsOf(clipped?.items ?? [])).toEqual(["scope:alpha"]);
    expect(clipped?.scopesQueried).toEqual(["scope:alpha"]);

    // Negative controls: an alias grants exactly one scope, never a neighbor.
    await expectCortexError(
      () => canonicalAllowlist.plugin.prompt({ prompt: QUERY, scopeId: "beta" }),
      "scope_forbidden",
    );
    // A forbidden alias of an unknown scope still fails 403, not 404.
    await expectCortexError(
      () => canonicalAllowlist.plugin.prompt({ prompt: QUERY, scopeId: "ghost" }),
      "scope_forbidden",
    );
  });

  test("alias forms never equate two distinct existing scopes", async () => {
    const harness = await seedTwoScopes();
    // A second, literally named `alpha` scope beside `scope:alpha`.
    await seedScope(harness.engine, harness.principal, "alpha", [
      "Orion release train bare alpha cutover checklist",
    ]);

    // Allowlisting bare `alpha` must not also grant the distinct `scope:alpha`.
    const bareAllowlist = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["alpha"],
    });
    await expectCortexError(
      () => bareAllowlist.plugin.prompt({ prompt: QUERY, scopeId: "scope:alpha" }),
      "scope_forbidden",
    );

    // Positive control: allowlisting the canonical id grants it.
    const canonicalAllowlist = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["scope:alpha"],
    });
    const allowed = await canonicalAllowlist.plugin.prompt({
      prompt: QUERY,
      scopeId: "scope:alpha",
    });
    expect(scopeIdsOf(allowed?.items ?? [])).toEqual(["scope:alpha"]);
  });

  test("the plugin-level write scope binds to the canonical alias", async () => {
    const harness = await seedTwoScopes();
    const aliased = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      scopeId: "alpha", // bare alias of the stored `scope:alpha`
    });

    const recalled = await aliased.plugin.prompt({ prompt: QUERY });
    expect(scopeIdsOf(recalled?.items ?? [])).toEqual(["scope:alpha"]);
    await aliased.plugin.turnEnd({
      sessionID: "ses_alias_bind",
      turnIndex: 0,
      prompt: "record this turn",
      message: "turn recorded",
    });

    // No duplicate bare `alpha` scope was created; the write landed canonically.
    expect(harness.engine.getScope("alpha")).toBeUndefined();
    expect(
      harness.engine
        .listEvidence("scope:alpha")
        .filter((entry) => entry.sourceClass === "opencode_turn"),
    ).toHaveLength(1);
  });

  test("scope validation runs before the empty-prompt short-circuit", async () => {
    const harness = await seedTwoScopes();
    const { plugin } = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
    });

    await expectCortexError(
      () => plugin.prompt({ prompt: "", scopeIds: [] }),
      "invalid_request",
    );
    await expectCortexError(
      () =>
        plugin.prompt({
          prompt: "",
          scopeId: "scope:alpha",
          scopeIds: ["scope:alpha"],
        }),
      "invalid_request",
    );

    // Positive control: a valid scope with empty prompt stays a no-op.
    expect(await plugin.prompt({ prompt: "", scopeId: "scope:alpha" })).toBeUndefined();
  });
});

describe("compaction alias + allowlist enforcement (R2/R5)", () => {
  const isCheckpoint = (entry: { sourceClass: string }) =>
    entry.sourceClass === "opencode_compaction_checkpoint";

  test("compaction resolves aliases and fails closed outside allowedScopes", async () => {
    const harness = await seedTwoScopes();
    const checkpoints = (scopeId: string) =>
      harness.engine.listEvidence(scopeId).filter(isCheckpoint);

    const restricted = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["scope:alpha"],
    });

    // Positive controls: canonical and alias targets under the allowlist.
    const canonical = await restricted.plugin.compaction({
      sessionID: "ses_alias_canonical",
      messages: ["canonical alpha checkpoint transcript"],
      scopeId: "scope:alpha",
    });
    expect(canonical?.checkpoint?.scopeId).toBe("scope:alpha");
    const aliased = await restricted.plugin.compaction({
      sessionID: "ses_alias_bare",
      messages: ["bare alpha checkpoint transcript"],
      scopeId: "alpha",
    });
    expect(aliased?.checkpoint?.scopeId).toBe("scope:alpha");
    expect(checkpoints("scope:alpha")).toHaveLength(2);

    // Negative controls: a forbidden write fails closed, canonical or alias.
    const before = checkpoints("scope:beta").length;
    await expectCortexError(
      () =>
        restricted.plugin.compaction({
          messages: ["forbidden beta checkpoint"],
          scopeId: "scope:beta",
        }),
      "scope_forbidden",
    );
    await expectCortexError(
      () =>
        restricted.plugin.compaction({
          messages: ["forbidden beta alias checkpoint"],
          scopeId: "beta",
        }),
      "scope_forbidden",
    );
    expect(checkpoints("scope:beta")).toHaveLength(before);
    expect(checkpoints(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(0);
  });

  test("a bare allowlist entry authorizes the canonical checkpoint target", async () => {
    const harness = await seedTwoScopes();
    const checkpoints = (scopeId: string) =>
      harness.engine.listEvidence(scopeId).filter(isCheckpoint);

    const restricted = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
      allowedScopes: ["alpha"],
    });
    const checkpoint = await restricted.plugin.compaction({
      sessionID: "ses_alias_allow_bare",
      messages: ["bare allowlist checkpoint transcript"],
      scopeId: "scope:alpha",
    });
    expect(checkpoint?.durable).toBe(true);
    expect(checkpoint?.checkpoint?.scopeId).toBe("scope:alpha");
    expect(checkpoints("scope:alpha")).toHaveLength(1);

    await expectCortexError(
      () => restricted.plugin.compaction({ messages: ["ghost"], scopeId: "ghost" }),
      "scope_forbidden",
    );
  });

  test("a per-call \"private\" alias writes the canonical scope:private", async () => {
    const harness = await seedTwoScopes();
    const { plugin, engine } = makeHarness({
      engine: harness.engine,
      principal: harness.principal,
    });

    const checkpoint = await plugin.compaction({
      sessionID: "ses_alias_private",
      messages: ["private alias checkpoint transcript"],
      scopeId: "private",
    });
    expect(checkpoint?.durable).toBe(true);
    expect(checkpoint?.checkpoint?.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    const written = engine.listEvidence(DEFAULT_PRIVATE_SCOPE_ID).filter(isCheckpoint);
    expect(written).toHaveLength(1);
    expect(written[0]?.sourceClass).toBe("opencode_compaction_checkpoint");
    // No duplicate literal `private` scope was created or written to.
    expect(engine.getScope("private")).toBeUndefined();
    expect(engine.listEvidence("private")).toHaveLength(0);
  });

  test("request errors throw regardless of failClosedOnCompaction", async () => {
    const harness = await seedTwoScopes();

    for (const failClosedOnCompaction of [true, false]) {
      const { plugin, engine } = makeHarness({
        engine: harness.engine,
        principal: harness.principal,
        failClosedOnCompaction,
      });
      const beforePrivate = engine
        .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
        .filter(isCheckpoint).length;
      const beforeAlpha = engine.listEvidence("scope:alpha").filter(isCheckpoint).length;

      // Unknown concrete scope → deterministic `scope_unknown` throw, not a
      // silent `{ durable: false, cancel: true }`.
      await expectCortexError(
        () =>
          plugin.compaction({
            messages: ["unknown scope checkpoint"],
            scopeId: "scope:ghost",
          }),
        "scope_unknown",
      );
      // Invalid shape and forbidden targets keep throwing as well.
      await expectCortexError(
        () => plugin.compaction({ messages: ["wildcard"], scopeId: ALL_SCOPES_WILDCARD }),
        "invalid_request",
      );

      expect(
        engine.listEvidence(DEFAULT_PRIVATE_SCOPE_ID).filter(isCheckpoint),
      ).toHaveLength(beforePrivate);
      expect(engine.listEvidence("scope:alpha").filter(isCheckpoint)).toHaveLength(
        beforeAlpha,
      );
    }
  });
});

describe("generated opencode.json stays multi-scope clean", () => {
  const CORTEX_ENV_PATTERN = /CORTEX_[A-Z0-9_]+/g;

  function localServer(scopeId: string | undefined): OpenCodeLocalServer {
    const config = buildOpenCodeConfig({ transport: "stdio", ...(scopeId ? { scopeId } : {}) });
    const server = config.mcp.servers["cortex-local"];
    if (!server || server.type !== "local") throw new Error("missing cortex-local server");
    return server;
  }

  test("the read wildcard is never written as a literal write target", () => {
    // Negative control: "*" stays an env reference, not a scope pin.
    const wildcard = localServer(ALL_SCOPES_WILDCARD);
    expect(wildcard.environment?.CORTEX_SCOPE).toBe("{env:CORTEX_SCOPE}");
    expect(JSON.stringify(wildcard)).not.toContain('"*"');

    // Positive control: a concrete scope is pinned verbatim.
    const pinned = localServer("scope:alpha");
    expect(pinned.environment?.CORTEX_SCOPE).toBe("scope:alpha");

    const commands = buildOpenCodeInstallCommands({ scopeId: ALL_SCOPES_WILDCARD });
    expect(commands.localAdd).toContain("--env CORTEX_SCOPE={env:CORTEX_SCOPE}");
    expect(commands.localAdd).not.toContain("CORTEX_SCOPE=*");
  });

  test("emits exactly the three documented CORTEX_* variables", () => {
    const serialized = serializeOpenCodeConfig({ scopeId: ALL_SCOPES_WILDCARD });
    const used = new Set(serialized.match(CORTEX_ENV_PATTERN) ?? []);
    expect([...used].sort()).toEqual(["CORTEX_API_KEY", "CORTEX_SCOPE", "CORTEX_URL"]);
  });
});
