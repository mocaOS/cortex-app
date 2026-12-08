/**
 * OKF v0.2 Markdown projection (Obsidian-compatible).
 * Front matter is intentionally plain YAML with scalar/array fields only.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BeliefRecord, EvidenceRecord, ScopeRecord } from "./types.ts";

function iso(value: number | undefined): string {
  return new Date(value ?? 0).toISOString();
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function yamlArray(values: Array<string | number>): string {
  return `[${values.map((value) => (typeof value === "number" ? String(value) : quoted(value))).join(", ")}]`;
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/gu, "_");
}

export function renderEvidenceMarkdown(evidence: EvidenceRecord, scope: ScopeRecord): string {
  const front = [
    "---",
    'okf_version: "0.2"',
    `id: ${quoted(evidence.id)}`,
    'type: "evidence"',
    `scope: ${quoted(evidence.scopeId)}`,
    `scope_kind: ${quoted(scope.kind)}`,
    `content_hash: ${quoted(evidence.contentHash)}`,
    `trust_tier: ${quoted(evidence.integrity)}`,
    `status: ${quoted(evidence.status)}`,
    `sources: ${yamlArray(evidence.sourceUri ? [evidence.sourceUri] : [evidence.sourceClass])}`,
    `source_class: ${quoted(evidence.sourceClass)}`,
    `generated: ${quoted(iso(evidence.recordedAt))}`,
    `retrieved_at: ${quoted(iso(evidence.retrievedAt))}`,
    `valid_from: ${quoted(evidence.validAt ? iso(evidence.validAt) : iso(evidence.recordedAt))}`,
    `valid_until: ${quoted(evidence.expiredAt ? iso(evidence.expiredAt) : "")}`,
    `recorded_by: ${quoted(evidence.recordedBy)}`,
    `asserted_by: ${quoted(evidence.assertedBy)}`,
    `derived_from: []`,
    `standing: "accepted"`,
    `signature: ${quoted(evidence.signature)}`,
    "---",
    "",
    `# Evidence ${evidence.id}`,
    "",
    evidence.content ?? "_crypto-shredded_",
    "",
  ];
  return front.join("\n");
}

export function renderBeliefMarkdown(
  belief: BeliefRecord,
  derivedFrom: string[],
  scope: ScopeRecord,
): string {
  const front = [
    "---",
    'okf_version: "0.2"',
    `id: ${quoted(belief.id)}`,
    `type: "belief"`,
    `kind: ${quoted(belief.kind)}`,
    `scope: ${quoted(belief.scopeId)}`,
    `scope_kind: ${quoted(scope.kind)}`,
    `claim_key: ${quoted(belief.claimKey)}`,
    `status: ${quoted(belief.standing)}`,
    `standing: ${quoted(belief.standing)}`,
    `trust_tier: ${quoted(belief.integrity)}`,
    `content_hash: ${quoted(belief.contentHash)}`,
    `payload_hash: ${quoted(belief.payloadHash)}`,
    `sources: ${yamlArray([])}`,
    `generated: ${quoted(iso(belief.recordedAt))}`,
    `verified: ${quoted(iso(belief.recordedAt))}`,
    `valid_from: ${quoted(belief.validAt ? iso(belief.validAt) : iso(belief.recordedAt))}`,
    `valid_until: ${quoted(belief.invalidAt ? iso(belief.invalidAt) : "")}`,
    `derived_from: ${yamlArray(derivedFrom)}`,
    `author: ${quoted(belief.authorPrincipalId)}`,
    `builder_model: ${quoted(belief.builderModel ?? "")}`,
    `builder_endpoint: ${quoted(belief.builderEndpoint ?? "")}`,
    `signature: ${quoted(belief.signature)}`,
    "---",
    "",
    `# ${belief.claimKey}`,
    "",
    belief.content,
    "",
  ];
  return front.join("\n");
}

export function writeMarkdownFile(outDir: string, relativePath: string, content: string): string {
  const parts = relativePath.split("/");
  const dir = parts.length > 1 ? join(outDir, ...parts.slice(0, -1)) : outDir;
  mkdirSync(dir, { recursive: true });
  const full = join(outDir, relativePath);
  writeFileSync(full, content, "utf8");
  return full;
}

export function evidenceFileName(id: string): string {
  return `evidence/${safeName(id)}.md`;
}

export function beliefFileName(id: string): string {
  return `beliefs/${safeName(id)}.md`;
}
