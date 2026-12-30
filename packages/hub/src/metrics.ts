/**
 * Zero-dependency Prometheus text exposition for the Team Hub.
 *
 * Every metric named in the wave-10 contract is present:
 * `cortex_hub_requests_total`, `cortex_hub_recall_latency_ms`,
 * `cortex_hub_evidence_total`, `cortex_hub_beliefs_total`,
 * `cortex_hub_tombstones_total`, `cortex_hub_audit_valid` and
 * `cortex_hub_sync_receipts_total`.
 *
 * Format follows the Prometheus text exposition format 0.0.4: `# HELP`,
 * `# TYPE`, then one sample per line. Label values are escaped, so a scope id
 * containing a quote can never break a scrape.
 */

import type { CortexEngine } from "@mocaos/cortex-core";

const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** Quantiles reported by the recall-latency summary. */
const LATENCY_QUANTILES = [0.5, 0.9, 0.99] as const;
const MAX_RETAINED_OBSERVATIONS = 2048;

function escapeLabel(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/\n/gu, "\\n");
}

function labels(pairs: Record<string, string>): string {
  const entries = Object.entries(pairs).filter(([, value]) => value.length > 0);
  if (entries.length === 0) return "";
  return `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",")}}`;
}

function countByScope(
  engine: CortexEngine,
  table: "evidence" | "beliefs" | "tombstones",
): Array<{ scope: string; count: number }> {
  const where =
    table === "evidence"
      ? "WHERE status = 'active'"
      : table === "beliefs"
        ? "WHERE standing NOT IN ('retracted','superseded')"
        : "";
  return engine.db
    .prepare(`SELECT scope_id, COUNT(*) AS n FROM ${table} ${where} GROUP BY scope_id ORDER BY scope_id`)
    .all<{ scope_id: string; n: number }>()
    .map((row) => ({ scope: row.scope_id, count: row.n }));
}

export interface MetricsRenderOptions {
  /** Receipts currently held by this hub (verified on read). */
  syncReceipts?: number;
  /** Optional scope allowlist for tenant-clipped admin scrapes. */
  allowedScopes?: readonly string[];
  scopeMatches?: (allowed: readonly string[], scopeId: string) => boolean;
}

export class HubMetrics {
  private readonly requests = new Map<string, number>();
  private readonly recallObservations: number[] = [];
  private recallCount = 0;
  private recallSum = 0;
  private syncReceipts = 0;

  /** Count one routed request by route template, method and final status. */
  observeRequest(route: string, method: string, status: number): void {
    const key = `${route}\u0000${method.toUpperCase()}\u0000${status}`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
  }

  /** Record one recall latency observation in milliseconds. */
  observeRecall(elapsedMs: number): void {
    const value = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
    this.recallCount += 1;
    this.recallSum += value;
    this.recallObservations.push(value);
    if (this.recallObservations.length > MAX_RETAINED_OBSERVATIONS) {
      this.recallObservations.shift();
    }
  }

  private quantile(q: number): number {
    if (this.recallObservations.length === 0) return 0;
    const sorted = [...this.recallObservations].sort((left, right) => left - right);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[index] as number;
  }

  /** Track the number of verified deletion receipts currently stored. */
  setSyncReceipts(count: number): void {
    this.syncReceipts = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  }

  /** Render the complete scrape body for an admin caller. */
  render(engine: CortexEngine, options: MetricsRenderOptions = {}): string {
    const audit = engine.verifyAuditChain();
    const receipts = options.syncReceipts ?? this.syncReceipts;
    const lines: string[] = [];

    lines.push("# HELP cortex_hub_requests_total HTTP requests handled by the hub.");
    lines.push("# TYPE cortex_hub_requests_total counter");
    const requestKeys = [...this.requests.keys()].sort();
    for (const key of requestKeys) {
      const [route, method, status] = key.split("\u0000") as [string, string, string];
      lines.push(
        `cortex_hub_requests_total${labels({ route, method, status })} ${this.requests.get(key) ?? 0}`,
      );
    }

    lines.push("# HELP cortex_hub_recall_latency_ms Recall latency in milliseconds.");
    lines.push("# TYPE cortex_hub_recall_latency_ms summary");
    for (const quantile of LATENCY_QUANTILES) {
      lines.push(
        `cortex_hub_recall_latency_ms${labels({ quantile: String(quantile) })} ${this.quantile(quantile)}`,
      );
    }
    lines.push(`cortex_hub_recall_latency_ms_count ${this.recallCount}`);
    lines.push(`cortex_hub_recall_latency_ms_sum ${this.recallSum}`);

    const allowed = options.allowedScopes;
    const scopeVisible =
      !allowed || allowed.includes("*")
        ? (_scopeId: string): boolean => true
        : (scopeId: string): boolean =>
            typeof options.scopeMatches === "function"
              ? options.scopeMatches(allowed, scopeId)
              : allowed.includes(scopeId);
    lines.push("# HELP cortex_hub_evidence_total Active evidence records per scope.");
    lines.push("# TYPE cortex_hub_evidence_total gauge");
    for (const row of countByScope(engine, "evidence").filter((entry) => scopeVisible(entry.scope))) {
      lines.push(`cortex_hub_evidence_total${labels({ scope: row.scope })} ${row.count}`);
    }

    lines.push("# HELP cortex_hub_beliefs_total Live belief records per scope.");
    lines.push("# TYPE cortex_hub_beliefs_total gauge");
    for (const row of countByScope(engine, "beliefs").filter((entry) => scopeVisible(entry.scope))) {
      lines.push(`cortex_hub_beliefs_total${labels({ scope: row.scope })} ${row.count}`);
    }

    lines.push("# HELP cortex_hub_tombstones_total Tombstones per scope.");
    lines.push("# TYPE cortex_hub_tombstones_total gauge");
    for (const row of countByScope(engine, "tombstones").filter((entry) => scopeVisible(entry.scope))) {
      lines.push(`cortex_hub_tombstones_total${labels({ scope: row.scope })} ${row.count}`);
    }

    lines.push("# HELP cortex_hub_audit_valid 1 when the audit hash chain verifies offline.");
    lines.push("# TYPE cortex_hub_audit_valid gauge");
    lines.push(`cortex_hub_audit_valid ${audit.ok ? 1 : 0}`);

    lines.push("# HELP cortex_hub_sync_receipts_total Verified deletion receipts held by the hub.");
    lines.push("# TYPE cortex_hub_sync_receipts_total gauge");
    lines.push(`cortex_hub_sync_receipts_total ${receipts}`);

    return `${lines.join("\n")}\n`;
  }
}

export const PROMETHEUS_CONTENT_TYPE = CONTENT_TYPE;

/** Parse a Prometheus text body into `name{labels} -> value` pairs (test helper). */
export function parsePrometheus(text: string): Map<string, number> {
  const samples = new Map<string, number>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*(?:\{[^}]*\})?)\s+(-?(?:NaN|[+-]?Inf|[0-9.eE+-]+))$/u.exec(
      line,
    );
    if (!match) continue;
    const value = Number(match[2]);
    if (Number.isFinite(value)) samples.set(match[1] as string, value);
  }
  return samples;
}
