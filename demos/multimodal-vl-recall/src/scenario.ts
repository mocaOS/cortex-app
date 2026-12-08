/**
 * Scenario fixtures for the multimodal recall demo.
 *
 * Three PNG "documents" stand in for the media an institutional agent actually
 * sees: an architecture diagram, a failover runbook card and a confidential
 * legacy topology map. Each one is paired with linked text evidence and a
 * compiled belief, so forgetting the image exercises the full cascade.
 */

import type { BeliefKind } from "@mocaos/cortex-core";
import type { PngImageSpec, RGB } from "./png.ts";

export const SCOPE_ID = "scope:aurora-platform";
export const SCOPE_NAME = "Aurora Platform Architecture";

/** Credential that must become cryptographically unrecoverable after forget(). */
export const LEGACY_SECRET = "sk-legacy-aurora-2021-rotate-me";
export const LEGACY_TITLE = "Confidential Legacy API Key Topology Diagram";

export type DiagramKey = "aurora" | "frankfurt" | "legacy";

export interface DiagramSpec {
  key: DiagramKey;
  label: string;
  title: string;
  caption: string;
  /** Text body of the evidence record; bilingual so both query languages hit. */
  content: string;
  sourceUri: string;
  metadata: Record<string, string>;
  /** Short provenance note used for the linked text evidence. */
  linkedNote: string;
  belief: {
    claimKey: string;
    content: string;
    kind: BeliefKind;
    quote: string;
  };
  palette: {
    background: RGB;
    surface: RGB;
    blocks: readonly RGB[];
    connector: RGB;
    accent: RGB;
  };
}

export const DIAGRAMS: readonly DiagramSpec[] = [
  {
    key: "aurora",
    label: "Aurora Payment Architecture Diagram",
    title: "Aurora Payment Architecture",
    caption: "Aurora Payment Architecture Diagram - gateway, ledger and settlement services in eu-central-1",
    content:
      "Evidence: Aurora Payment Architecture Diagram (Zahlungsarchitektur) - the API gateway fans out to a ledger service and a settlement service in eu-central-1. The diagram shows three blue service blocks connected by signed payment events.",
    sourceUri: "https://wiki.acme.internal/aurora/payment-architecture.png",
    metadata: {
      Title: "Aurora Payment Architecture",
      Caption: "gateway ledger settlement eu-central-1",
      Author: "Aurora Platform Team",
      Software: "cortex-multimodal-demo",
    },
    linkedNote:
      "Text note linked to the Aurora diagram: the payment gateway routes signed events to the ledger and settlement lanes.",
    belief: {
      claimKey: "architecture.aurora.gateway",
      content:
        "The Aurora payment gateway fans out signed events to a ledger service and a settlement service in eu-central-1.",
      kind: "fact",
      quote: "the API gateway fans out to a ledger service and a settlement service",
    },
    palette: {
      background: [10, 18, 44],
      surface: [24, 40, 92],
      blocks: [
        [64, 132, 246],
        [46, 196, 182],
        [122, 162, 255],
      ],
      connector: [148, 196, 255],
      accent: [224, 236, 255],
    },
  },
  {
    key: "frankfurt",
    label: "Frankfurt Failover Runbook Card",
    title: "Frankfurt Failover Runbook",
    caption: "Frankfurt Failover Runbook Card - active/passive region switch eu-central-1 to eu-west-1",
    content:
      "Evidence: Frankfurt Failover Runbook Card (Failover-Karte) - active/passive region switch between eu-central-1 and eu-west-1. The card lists the runbook steps for a regional failover and the quarterly Umschaltung drill.",
    sourceUri: "https://wiki.acme.internal/runbooks/frankfurt-failover.png",
    metadata: {
      Title: "Frankfurt Failover Runbook",
      Caption: "active passive region switch eu-west-1",
      Author: "SRE On-call",
      Software: "cortex-multimodal-demo",
    },
    linkedNote:
      "Text note linked to the Frankfurt card: the runbook flips the active region with a documented active/passive switch.",
    belief: {
      claimKey: "runbook.frankfurt.failover",
      content:
        "The Frankfurt failover runbook moves traffic from eu-central-1 to eu-west-1 with an active/passive region switch.",
      kind: "procedure",
      quote: "active/passive region switch between eu-central-1 and eu-west-1",
    },
    palette: {
      background: [10, 30, 24],
      surface: [24, 72, 52],
      blocks: [
        [56, 196, 124],
        [148, 214, 92],
        [64, 170, 160],
      ],
      connector: [176, 232, 190],
      accent: [228, 248, 232],
    },
  },
  {
    key: "legacy",
    label: LEGACY_TITLE,
    title: "Confidential Legacy API Key Topology",
    caption: "Confidential Legacy API Key Topology Diagram - deprecated credential on the legacy gateway",
    content:
      "Evidence: Confidential Legacy API Key Topology Diagram (Legacy API Schluessel Topologie) - deprecated rotation map for the old gateway, including the embedded credential sk-legacy-aurora-2021-rotate-me. Legacy API key topology rotation diagram.",
    sourceUri: "https://wiki.acme.internal/legacy/key-topology.png",
    metadata: {
      Title: "Confidential Legacy API Key Topology",
      Caption: "deprecated rotation map legacy gateway",
      Secret: LEGACY_SECRET,
      Author: "Legacy Platform Team",
      Software: "cortex-multimodal-demo",
    },
    linkedNote:
      "Text note linked to the legacy map: the topology records which gateway nodes still serve the deprecated key family.",
    belief: {
      claimKey: "architecture.legacy.key-rotation",
      content:
        "The legacy gateway rotated API keys every 90 days until the 2021 rotation ended.",
      kind: "fact",
      quote: "deprecated rotation map for the old gateway",
    },
    palette: {
      background: [38, 12, 30],
      surface: [84, 24, 64],
      blocks: [
        [238, 84, 148],
        [196, 64, 96],
        [250, 140, 120],
      ],
      connector: [248, 184, 208],
      accent: [255, 232, 240],
    },
  },
];

export interface RecallProbe {
  id: string;
  lang: "en" | "de";
  expected: DiagramKey;
  query: string;
}

export const RECALL_PROBES: readonly RecallProbe[] = [
  {
    id: "aurora-en",
    lang: "en",
    expected: "aurora",
    query: "Aurora payment architecture diagram gateway ledger settlement",
  },
  {
    id: "aurora-de",
    lang: "de",
    expected: "aurora",
    query: "Aurora Zahlungsarchitektur Diagramm Gateway Abrechnung",
  },
  {
    id: "frankfurt-en",
    lang: "en",
    expected: "frankfurt",
    query: "Frankfurt failover runbook card active passive region switch",
  },
  {
    id: "frankfurt-de",
    lang: "de",
    expected: "frankfurt",
    query: "Frankfurt Failover Karte Region Umschaltung Runbook",
  },
  {
    id: "legacy-en",
    lang: "en",
    expected: "legacy",
    query: "legacy API key topology rotation diagram",
  },
  {
    id: "legacy-de",
    lang: "de",
    expected: "legacy",
    query: "Legacy API Schluessel Topologie Rotation Diagramm",
  },
];

/** Tokens that must never appear in recall output after the crypto-shred. */
export interface ForbiddenProbe {
  id: string;
  token: string;
}

export const FORBIDDEN_PROBES: readonly ForbiddenProbe[] = [
  { id: "credential", token: LEGACY_SECRET },
  { id: "confidential-title", token: LEGACY_TITLE },
  { id: "derived-claim", token: "deprecated rotation map for the old gateway" },
];

export const FORBIDDEN_TOKENS: readonly string[] = FORBIDDEN_PROBES.map((probe) => probe.token);

/** Render a spec's PNG with deterministic block-diagram geometry. */
export function diagramImageSpec(spec: DiagramSpec): PngImageSpec {
  const width = 160;
  const height = 104;
  const [primary, secondary, tertiary] = spec.palette.blocks;
  const rects: PngImageSpec["rects"] = [
    // header band
    { x: 6, y: 6, width: width - 12, height: 14, color: spec.palette.surface },
    // three service blocks with distinct colours
    { x: 12, y: 34, width: 38, height: 26, color: primary ?? [120, 140, 220] },
    { x: 61, y: 34, width: 38, height: 26, color: secondary ?? [90, 200, 160] },
    { x: 110, y: 34, width: 38, height: 26, color: tertiary ?? [200, 140, 220] },
    // data / runbook footer card
    { x: 12, y: 72, width: 136, height: 20, color: spec.palette.surface },
    // accent tick in the header
    { x: 10, y: 9, width: 8, height: 8, color: spec.palette.accent },
  ];
  const lines: PngImageSpec["lines"] = [
    { x1: 50, y1: 47, x2: 61, y2: 47, color: spec.palette.connector, thickness: 2 },
    { x1: 99, y1: 47, x2: 110, y2: 47, color: spec.palette.connector, thickness: 2 },
    { x1: 31, y1: 60, x2: 31, y2: 72, color: spec.palette.connector },
    { x1: 80, y1: 60, x2: 80, y2: 72, color: spec.palette.connector },
    { x1: 129, y1: 60, x2: 129, y2: 72, color: spec.palette.connector },
  ];
  return {
    width,
    height,
    background: spec.palette.background,
    rects,
    lines,
    metadata: spec.metadata,
  };
}
