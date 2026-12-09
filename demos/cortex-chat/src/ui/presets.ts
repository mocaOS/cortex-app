/**
 * Demo content: assistant presets and the suggested questions that showcase
 * multi-hop recall, bilingual evidence, contested claims and forget().
 *
 * Presets are UI-only (they map to a Pi system-prompt flavour); they are never
 * database rows. Copy is deliberately English, with German where the evidence
 * itself is German, so a fork can translate in one place.
 */

export interface Preset {
  id: string;
  name: string;
  description: string;
  starters: string[];
}

export const PRESETS: Preset[] = [
  {
    id: "cortex",
    name: "Cortex",
    description:
      "Answers from the institution's signed graph, with standing, citations and why() lineage.",
    starters: [
      "Which architecture decisions depend on the Aurora payment gateway?",
      "What is our legacy 90-day API token rotation policy?",
    ],
  },
  {
    id: "research-analyst",
    name: "Research Analyst",
    description:
      "Multi-hop synthesis across documents, beliefs and derivation chains, with explicit dissent.",
    starters: [
      "Trace the why() chain behind the Aurora architecture belief.",
      "Compare the contract SLA with the failover runbook in German and English.",
    ],
  },
  {
    id: "sre-ops",
    name: "SRE / Ops",
    description: "Runbooks, failover SLAs and incidents. Bilingual by default for the EU rotation.",
    starters: [
      "Wie lange dauert das Failover auf Aurora EU-West und was ist das RTO?",
      "What did INC-2291 change about webhook secret rotation?",
    ],
  },
  {
    id: "compliance-auditor",
    name: "Compliance Auditor",
    description:
      "Contracted terms, service credits and policy lineage — including claims Cortex still marks contested.",
    starters: [
      "What does the Aurora contract say about availability and service credits?",
      "Is there a company-wide deploy freeze in December?",
    ],
  },
];

export interface SuggestedQuestion {
  id: string;
  label: string;
  question: string;
  eyebrow: string;
}

export const SUGGESTED_QUESTIONS: SuggestedQuestion[] = [
  {
    id: "multi-hop",
    eyebrow: "MULTI-HOP",
    label: "Architecture → runbook → incident",
    question:
      "Which architecture decisions depend on the Aurora payment gateway, and how deep is the why() chain?",
  },
  {
    id: "bilingual",
    eyebrow: "DE + EN",
    label: "Failover-SLA auf Deutsch und Englisch",
    question: "Wie lange dauert das Failover auf Aurora EU-West und was ist das RTO?",
  },
  {
    id: "contested",
    eyebrow: "CONTESTED",
    label: "Two memos disagree about the deploy freeze",
    question: "Is there a company-wide deploy freeze in December?",
  },
  {
    id: "forget",
    eyebrow: "FORGET FLOW",
    label: "The legacy 90-day API token policy",
    question: "What is our legacy 90-day API token rotation policy?",
  },
];
