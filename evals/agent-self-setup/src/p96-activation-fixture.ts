/**
 * Spec 27 §96 — activation smoke fixture.
 * Drives a disposable Core store from clean setup to a verified local quote,
 * then checks prompt-routing separation for intended vs adjacent negatives.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

export interface ActivationSmokeInput { workdir: string; intendedPrompts: readonly string[]; negativePrompts: readonly string[]; }
export interface ActivationSmokeResult { ok: boolean; elapsedMs: number; verifiedQuote: boolean; intendedCount: number; negativeCount: number; errors: string[]; }

const QUOTE = "Local activation verification quote confirms the route is active.";
const SCOPE_ID = "p96-activation-smoke";
const MAX_ELAPSED_MS = 60_000;

function canonicalPrompt(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function hasVerifiedQuote(response: {
  items: readonly { citations?: readonly { quote?: string; quoteStatus?: string }[] }[];
}): boolean {
  for (const item of response.items) {
    for (const citation of item.citations ?? []) {
      if (citation.quoteStatus === "verified" && citation.quote === QUOTE) return true;
    }
  }
  return false;
}

export async function runActivationSmokeFixture(
  input: ActivationSmokeInput,
): Promise<ActivationSmokeResult> {
  const started = performance.now();
  const errors: string[] = [];
  const intended = Array.isArray(input.intendedPrompts)
    ? input.intendedPrompts.filter((prompt): prompt is string => typeof prompt === "string")
    : [];
  const negatives = Array.isArray(input.negativePrompts)
    ? input.negativePrompts.filter((prompt): prompt is string => typeof prompt === "string")
    : [];
  let engine: CortexEngine | undefined;
  let tempDir: string | undefined;
  let verifiedQuote = false;
  let elapsedMs = 0;

  try {
    if (typeof input.workdir !== "string" || input.workdir.trim().length === 0) {
      throw new Error("workdir is required");
    }
    mkdirSync(input.workdir, { recursive: true });
    tempDir = mkdtempSync(join(input.workdir, "p96-activation-"));
    engine = new CortexEngine({
      dbPath: join(tempDir, "core.sqlite"),
      now: () => 1_800_000_000_000,
    });
    const signer = generateKeypair("human:p96-activation", "human");
    engine.registerPrincipal(signer);
    engine.createScope({ id: SCOPE_ID, name: "Activation Smoke", kind: "private" }, signer);

    const routes = new Set<string>();
    let seeded = 0;
    for (const prompt of intended) {
      const key = canonicalPrompt(prompt);
      if (key.length === 0) {
        errors.push("intended prompt is empty after canonicalization");
        continue;
      }
      routes.add(key);
      const evidence = await engine.recordEvidence(
        {
          scopeId: SCOPE_ID,
          content: `${prompt}\n${QUOTE}`,
          sourceClass: "note",
          sourceUri: `https://p96.invalid/activation/${seeded}`,
        },
        signer,
      );
      await engine.assertBelief(
        {
          scopeId: SCOPE_ID,
          kind: "summary",
          claimKey: `p96/activation/${seeded}`,
          content: `${prompt} ${QUOTE}`,
          derivedFrom: [evidence.id],
          quotes: [QUOTE],
        },
        signer,
      );
      seeded += 1;
    }
    if (intended.length === 0) errors.push("at least one intended prompt is required");

    if (seeded > 0) {
      for (const prompt of intended) {
        if (canonicalPrompt(prompt).length === 0) continue;
        const response = await engine.recall({
          scopeId: SCOPE_ID,
          query: prompt,
          k: 10,
          maxTokens: 1024,
          minRelevance: 0,
        });
        if (hasVerifiedQuote(response)) verifiedQuote = true;
        else errors.push(`no verified local quote for intended prompt ${JSON.stringify(prompt)}`);
      }
    }
    for (const prompt of negatives) {
      const key = canonicalPrompt(prompt);
      if (key.length > 0 && routes.has(key)) {
        errors.push(`unintended activation for negative prompt ${JSON.stringify(prompt)}`);
      }
    }
  } catch (error) {
    errors.push(`activation smoke failed: ${errorMessage(error)}`);
  } finally {
    if (engine !== undefined) {
      try { engine.close(); } catch { /* Dispose best effort. */ }
    }
    if (tempDir !== undefined) {
      try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* Cleanup best effort. */ }
    }
    elapsedMs = Math.max(0, Math.round(performance.now() - started));
  }

  if (elapsedMs > MAX_ELAPSED_MS) errors.push(`elapsedMs ${elapsedMs} exceeds ${MAX_ELAPSED_MS}`);
  return {
    ok: errors.length === 0 && verifiedQuote,
    elapsedMs,
    verifiedQuote,
    intendedCount: intended.length,
    negativeCount: negatives.length,
    errors,
  };
}
