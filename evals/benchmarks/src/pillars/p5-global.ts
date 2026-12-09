/**
 * Pillar 5 — Global Corpus Sensemaking (GraphRAG-Bench style).
 *
 * Three rich multi-document corpora (25 interconnected documents each, four
 * theme/community clusters per corpus) are ingested as raw evidence — no
 * pre-cheated summaries. Forty queries are split 16 dev / 24 frozen test:
 *
 *   global_theme_coverage (20): broad cross-document questions whose answer
 *     REQUIRES evidence from several distinct theme clusters. Naive chunk
 *     search clusters its top-10 on one dominant document/theme, so the
 *     `themeCoverage = distinctThemesHit / requiredThemes` signal genuinely
 *     measures community/global sensemaking and diversity.
 *
 *   cross_doc_aggregation (20): multi-document counting/connecting questions
 *     scored by multi-document evidence Recall@10 and nDCG@10.
 *
 * Primary score = 0.5 * themeCoverageOrRecall + 0.5 * nDCG@10.
 *
 * Tier 0 (no `options.live`) uses the deterministic embedder exactly as
 * before; `--live` wires the HTTP embedder + reranker and pre-warms every
 * corpus doc with batched embeddings (identical text embedded once per run).
 */

import { CortexEngine, generateKeypair, type PrincipalKeypair } from "@mocaos/cortex-core";
import { deterministicSplit, ndcgAtK, recallAtK, summarizePillar } from "../metrics.ts";
import type {
  BenchmarkRunOptions,
  HardGateReport,
  PillarResult,
  QueryEvaluation,
} from "../types.ts";
import {
  buildLiveResources,
  cognitiveRecallExtras,
  type LiveEngineResources,
} from "./p1-multihop.ts";

const FIXED_NOW = 1_772_000_000_000;
const TOP_K = 10;
const COVERAGE_PASS = 0.75;
const AGGREGATE_PASS = 0.75;
const DOCS_PER_CORPUS = 25;
const THEMES_PER_CORPUS = 4;

interface DocSpec {
  theme: string;
  title: string;
  body: string;
}

interface CorpusSpec {
  key: string;
  label: string;
  themes: string[];
  docs: DocSpec[];
}

interface SeededDoc {
  id: string;
  theme: string;
  content: string;
}

const CLOUD_THEMES = ["compute", "network", "database", "security"];
const CLINICAL_THEMES = [
  "trial-protocol",
  "adverse-events",
  "dosage-interactions",
  "regulatory-audit",
];
const SUPPLY_THEMES = ["suppliers", "factories", "shipping", "compliance"];

/**
 * Corpus 1 — Cloud infrastructure migration: six services, four regions,
 * cross-document dependencies between compute, network, database and security.
 */
const CLOUD_CORPUS: CorpusSpec = {
  key: "cloud",
  label: "Cloud Infrastructure Migration",
  themes: CLOUD_THEMES,
  docs: [
    {
      theme: "compute",
      title: "Migration wave 1 checkout-api to managed Kubernetes",
      body: "Migration wave 1 moves checkout-api from virtual machines to managed Kubernetes in eu-central-1. The service depends on the core-pg primary and the atlas-mq broker. Risk: readiness probes time out during peak traffic and the rollback plan still points at the legacy VM pool.",
    },
    {
      theme: "compute",
      title: "ledger-svc rehost on EKS eu-west-1",
      body: "ledger-svc is rehosted on EKS in eu-west-1. Its synchronous writes require the core-pg primary in eu-central-1, so any cross-region latency directly slows checkout-api settlement. Risk: the node pool lacks headroom for month-end billing-batch spikes.",
    },
    {
      theme: "compute",
      title: "search-api containerisation stalled by atlas-mq offsets",
      body: "search-api containerisation stalled after the atlas-mq consumer group offsets were reset during a rebalance. search-api and notify-worker share the alerts topic, so replay traffic triggers duplicate notifications. Risk: consumer lag grows while the migration wave is paused.",
    },
    {
      theme: "compute",
      title: "billing-batch VM decommission blocked by legacy cron contract",
      body: "Decommissioning the billing-batch virtual machines is blocked by a cron contract with ledger-svc that was never documented. The batch job calls core-pg directly outside the connection pool. Risk: decommission removes the only host allowed by the legacy firewall rule.",
    },
    {
      theme: "compute",
      title: "notify-worker autoscaling us-east-1",
      body: "notify-worker autoscaling in us-east-1 is tuned for atlas-mq topic alerts. During the migration the scaling policy pegs at maximum replicas. Risk: cross-region broker replication lag causes duplicate sends and cost overrun.",
    },
    {
      theme: "compute",
      title: "identity-svc lift-and-shift ap-south-1",
      body: "identity-svc was lift-and-shifted to ap-south-1 without containerisation. Token validation calls checkout-api and ledger-svc, adding round-trip latency. Risk: the region has no warm standby and the security baseline is incomplete.",
    },
    {
      theme: "compute",
      title: "Migration readiness review across six services and four regions",
      body: "Migration readiness review across six services (checkout-api, ledger-svc, search-api, identity-svc, notify-worker, billing-batch), four regions (eu-central-1, eu-west-1, us-east-1, ap-south-1) and exit criteria for compute, network, database and security. Risk: no single owner for cross-region dependencies.",
    },
    {
      theme: "network",
      title: "atlas-mq broker partitions under cross-region replication",
      body: "The atlas-mq message broker partitions under cross-region replication between eu-central-1 and us-east-1. checkout-api and notify-worker consumers fall back to at-least-once delivery. Risk: split-brain between broker leaders leaves ledger-svc and billing-batch events duplicated.",
    },
    {
      theme: "network",
      title: "DNS cutover for checkout-api and identity-svc",
      body: "DNS cutover for checkout-api and identity-svc moves traffic to the new ingress in eu-central-1. TTL was raised to one hour, slowing rollback. Risk: stale records in ap-south-1 point at decommissioned nodes.",
    },
    {
      theme: "network",
      title: "Cross-region latency breaks ledger-svc synchronous writes",
      body: "Cross-region latency from eu-west-1 to ap-south-1 breaks ledger-svc synchronous writes; p99 exceeds the 250 ms budget. identity-svc token validation inherits the delay. Risk: retries amplify load on core-pg.",
    },
    {
      theme: "network",
      title: "Ingress TLS cipher mismatch for search-api",
      body: "The new ingress terminates TLS with a cipher suite that search-api clients reject. The mismatch appears only in us-east-1. Risk: a partial rollout splits search traffic between old and new endpoints.",
    },
    {
      theme: "network",
      title: "Firewall rule drift blocks atlas-mq replication",
      body: "Firewall rule drift between us-east-1 and eu-central-1 blocks atlas-mq replication ports. billing-batch and ledger-svc event delivery stalls. Risk: the drift was introduced by a security hardening change and is not in the migration runbook.",
    },
    {
      theme: "network",
      title: "Network partition incident and atlas-mq split-brain",
      body: "A network partition incident caused atlas-mq split-brain for 40 minutes. billing-batch and ledger-svc reconciled duplicates manually. Risk: the same partition pattern exists on the eu-west-1 path used by checkout-api.",
    },
    {
      theme: "database",
      title: "core-pg major upgrade 15 to 16",
      body: "core-pg major upgrade from 15 to 16 shows replication lag in eu-west-1 during logical decoding. ledger-svc read replicas fall behind. Risk: the upgrade window overlaps the billing-batch month-end run.",
    },
    {
      theme: "database",
      title: "Schema cutover for ledger-svc ledger_entries partition",
      body: "Schema cutover for ledger-svc adds the ledger_entries partition keyed by region. checkout-api writes must include the region or fall back to the legacy table. Risk: dual-write during cutover doubles core-pg write load.",
    },
    {
      theme: "database",
      title: "Read replica promotion drill search-api us-east-1",
      body: "Read replica promotion drill for search-api in us-east-1 promoted a lagging replica. Search results missed recent index updates. Risk: the promotion runbook omits atlas-mq consumer replay.",
    },
    {
      theme: "database",
      title: "Connection pool exhaustion on core-pg at month-end",
      body: "Connection pool exhaustion on core-pg occurs when billing-batch runs month-end alongside checkout-api peak traffic. ledger-svc waits on the pool. Risk: pgbouncer limits were sized for the pre-migration service count.",
    },
    {
      theme: "database",
      title: "Backup restore test fails checksum for core-pg partitions",
      body: "Backup restore test for core-pg in eu-central-1 fails checksum verification for two partitions. Risk: the restore path has never been exercised for the ledger-svc partition layout.",
    },
    {
      theme: "database",
      title: "Cross-region read-only replica for checkout-api",
      body: "checkout-api reads from a core-pg read-only replica in eu-west-1 to cut latency. Replica lag under migration load returns stale cart state. Risk: no fallback to primary when lag exceeds five seconds.",
    },
    {
      theme: "security",
      title: "IAM overpermission finding SEC-118 for ledger-svc",
      body: "Audit finding SEC-118: the ledger-svc IAM role can read the core-pg backup bucket in every region. Risk: credential reuse across eu-west-1 and ap-south-1 widens blast radius.",
    },
    {
      theme: "security",
      title: "Phishing incident compromises notify-worker deploy key",
      body: "A phishing incident compromised the notify-worker deploy key in us-east-1. The attacker pushed a broker config change to atlas-mq. Risk: checkout-api and search-api consumed the tampered topic mapping.",
    },
    {
      theme: "security",
      title: "CVE-2026-1188 in atlas-mq client library",
      body: "CVE-2026-1188 in the atlas-mq client library affects checkout-api and search-api. Patched images exist only for eu-central-1. Risk: us-east-1 and ap-south-1 run the vulnerable client during cutover.",
    },
    {
      theme: "security",
      title: "Encryption at rest gap for core-pg backup bucket ap-south-1",
      body: "Encryption at rest gap for the core-pg backup bucket in ap-south-1. identity-svc tokens are stored in the same account. Risk: the security baseline exemption expires before migration completion.",
    },
    {
      theme: "security",
      title: "Secrets rotation lag for identity-svc and billing-batch",
      body: "Secrets rotation lag affects identity-svc and billing-batch; both still use pre-migration keys in eu-central-1 and us-east-1. Risk: the old keys are also valid on the legacy VM estate.",
    },
    {
      theme: "security",
      title: "Security incident postmortem cross-region credential reuse",
      body: "Security incident postmortem: cross-region credential reuse allowed an attacker to reach core-pg, atlas-mq and the billing-batch host. All four regions and six services were assessed. Risk: no central inventory of which service uses which credential.",
    },
  ],
};

/**
 * Corpus 2 — Clinical trial protocol & pharmacovigilance: four drug cohorts,
 * adverse events, dosage interactions and regulatory audits.
 */
const CLINICAL_CORPUS: CorpusSpec = {
  key: "clinical",
  label: "Clinical Trial Protocol & Pharmacovigilance",
  themes: CLINICAL_THEMES,
  docs: [
    {
      theme: "trial-protocol",
      title: "TRIDENT-1 protocol amendment 3 eligibility change",
      body: "TRIDENT-1 protocol amendment 3 changes Cohort A eligibility to ECOG performance status 1 or better for the ZX-441 arm. Sites must re-consent already screened participants. Risk: enrolment slows while the Berlin and Lisbon sites resubmit ethics paperwork.",
    },
    {
      theme: "trial-protocol",
      title: "HELIOS-2 randomisation ratio and stratification",
      body: "HELIOS-2 randomises Cohort B participants 2:1 to RM-77 versus placebo, stratified by HbA1c. The interactive response system was updated late. Risk: stratified allocation tables drift between the Toronto and Singapore sites.",
    },
    {
      theme: "trial-protocol",
      title: "ORION-3 blinded endpoint adjudication charter",
      body: "ORION-3 Cohort C uses a blinded endpoint adjudication committee for neurological events on NV-22. Charter version 2 adds a second reviewer. Risk: adjudication backlog delays database lock.",
    },
    {
      theme: "trial-protocol",
      title: "VEGA-4 sample size re-estimation after interim analysis",
      body: "VEGA-4 Cohort D will run an unblinded sample size re-estimation after the interim analysis of PL-9 infusion reactions. Risk: the re-estimation could change Cohort D enrolment targets at all four sites.",
    },
    {
      theme: "trial-protocol",
      title: "Site activation delays in Singapore and Lisbon",
      body: "TRIDENT-1 and HELIOS-2 site activation in Singapore and Lisbon is delayed by contracts and import licences for ZX-441 and RM-77. Risk: Cohort A and Cohort B enrolment falls behind the CRO timeline.",
    },
    {
      theme: "trial-protocol",
      title: "Cross-cohort protocol deviations missed visit windows",
      body: "Protocol deviations for missed visit windows were reported at the Berlin site across TRIDENT-1 and ORION-3. Risk: repeated deviations weaken the per-protocol analysis and surface during GCP inspection.",
    },
    {
      theme: "trial-protocol",
      title: "DSMB charter and stopping rules across all four cohorts",
      body: "The DSMB charter covers all four cohorts with stopping rules for hepatic, cardiovascular, neurological and immunological signals. Risk: stopping rules were written before the Cross-cohort MedDRA coding change and may not map cleanly.",
    },
    {
      theme: "adverse-events",
      title: "Cohort A hepatic enzyme elevation on ZX-441",
      body: "Cohort A reports Grade 3 hepatic enzyme elevation in 4 of 38 participants on ZX-441. Two participants interrupted dosing. Risk: the hepatic signal shares a metabolite pathway with the Cohort C NV-22 signal and may be drug-class related.",
    },
    {
      theme: "adverse-events",
      title: "Cohort B hypotension after RM-77 dose escalation",
      body: "Cohort B reports hypotension events on RM-77 after dose escalation, mostly at the Toronto site. Risk: the events cluster after the new escalation schedule and require DSMB review.",
    },
    {
      theme: "adverse-events",
      title: "Cohort C seizure-like events on NV-22",
      body: "Cohort C reports seizure-like events on NV-22, two of them serious. The ORION-3 adjudication committee is reviewing causality. Risk: NV-22 interacts with CYP3A4 inhibitors, which several participants take.",
    },
    {
      theme: "adverse-events",
      title: "Cohort D infusion reactions on PL-9 in Toronto",
      body: "Cohort D reports infusion reactions on PL-9 at the Toronto site, all within 24 hours of administration. Risk: the weight-based dosing table in the pharmacy manual may be outdated.",
    },
    {
      theme: "adverse-events",
      title: "Cross-cohort adverse event coding inconsistency MedDRA v27",
      body: "Cross-cohort adverse event coding is inconsistent after the MedDRA v27 upgrade; hepatic and neurological terms were re-mapped differently by the Berlin and Singapore sites. Risk: aggregate safety tables undercount the ZX-441 and NV-22 signals.",
    },
    {
      theme: "adverse-events",
      title: "SAE reporting latency above 24 hours in Lisbon and Singapore",
      body: "Serious adverse event reporting latency exceeds 24 hours in Lisbon and Singapore for Cohort A and Cohort B. Risk: late SAE submissions appear in the next regulatory audit.",
    },
    {
      theme: "adverse-events",
      title: "Hepatic signal across Cohort A and Cohort C shared metabolite",
      body: "The hepatic signal spans Cohort A ZX-441 and Cohort C NV-22 through a shared metabolite pathway. Risk: a cross-cohort safety review is required before any dose escalation in either arm.",
    },
    {
      theme: "dosage-interactions",
      title: "ZX-441 dose escalation exceeds exposure cap with azole antifungals",
      body: "ZX-441 dose escalation from 40 mg to 80 mg exceeds the exposure cap when participants take azole antifungals. Cohort A protocol section 6.2 needs a prohibited-medication list. Risk: hepatic enzyme elevation rises with exposure.",
    },
    {
      theme: "dosage-interactions",
      title: "RM-77 renal dosing adjustment below eGFR 45",
      body: "RM-77 requires a renal dosing adjustment when eGFR falls below 45. Cohort B pharmacy manual version 2 has the table, but Singapore still uses version 1. Risk: overdosing in renally impaired participants.",
    },
    {
      theme: "dosage-interactions",
      title: "NV-22 interaction with CYP3A4 inhibitors",
      body: "NV-22 plasma levels rise sharply with CYP3A4 inhibitors. Cohort C participants on antifungals need dose reduction. Risk: seizure-like events may be exposure-driven rather than disease-driven.",
    },
    {
      theme: "dosage-interactions",
      title: "PL-9 weight-based dosing mismatch between protocol v2 and pharmacy manual",
      body: "PL-9 weight-based dosing in protocol v2 does not match the pharmacy manual used at Toronto. Cohort D infusion reactions may follow from the mismatch. Risk: systematic under- or overdosing at one site.",
    },
    {
      theme: "dosage-interactions",
      title: "Cross-cohort concomitant medication screening gaps for anticoagulants",
      body: "Concomitant medication screening misses anticoagulants across Cohort A and Cohort D. Risk: bleeding events could be misattributed to ZX-441 or PL-9 instead of the interaction.",
    },
    {
      theme: "dosage-interactions",
      title: "Dose-limiting toxicity definition harmonisation across cohorts A-D",
      body: "The dose-limiting toxicity definition differs between the ZX-441, RM-77, NV-22 and PL-9 cohorts. Risk: the DSMB cannot compare stopping rules across arms without a harmonised definition.",
    },
    {
      theme: "regulatory-audit",
      title: "EMA GCP inspection findings source data verification Berlin",
      body: "EMA GCP inspection findings include source data verification gaps at the Berlin site for TRIDENT-1 and ORION-3. Risk: hepatic and neurological adverse events lack source documentation.",
    },
    {
      theme: "regulatory-audit",
      title: "Meridian CRO monitoring visit backlog across all sites",
      body: "Meridian CRO monitoring visit backlog spans Berlin, Lisbon, Toronto and Singapore. Risk: protocol deviations and dosing errors accumulate before the next monitoring window.",
    },
    {
      theme: "regulatory-audit",
      title: "Informed consent version control issue in Lisbon",
      body: "Informed consent version control failed in Lisbon: three Cohort A participants signed the pre-amendment form. Risk: the consent finding compounds the SAE reporting delay at the same site.",
    },
    {
      theme: "regulatory-audit",
      title: "ePRO audit trail discrepancies in Singapore and Toronto",
      body: "ePRO audit trail discrepancies were found in Singapore and Toronto for Cohort B and Cohort D. Risk: data integrity findings could trigger a re-inspection and delay database lock.",
    },
    {
      theme: "regulatory-audit",
      title: "Regulatory audit readiness review across four cohorts and sites",
      body: "Regulatory audit readiness review covering all four cohorts, the ZX-441 and NV-22 safety signals and the Berlin, Lisbon, Toronto and Singapore sites. Risk: consent, SAE latency and audit trail findings overlap and are owned by different teams.",
    },
  ],
};

/**
 * Corpus 3 — Supply chain & European compliance: suppliers, factories,
 * shipping corridors and NIS2 / DSGVO / Data Act dependencies.
 */
const SUPPLY_CORPUS: CorpusSpec = {
  key: "supply",
  label: "Supply Chain & European Compliance",
  themes: SUPPLY_THEMES,
  docs: [
    {
      theme: "suppliers",
      title: "Nordstahl GmbH sole-source steel for Wrocław, Brno and Lyon plants",
      body: "Nordstahl GmbH is the sole-source steel supplier for the Wrocław, Brno and Lyon assembly plants. The contract has no dual-source clause. Risk: a single furnace outage stops three of the four European plants.",
    },
    {
      theme: "suppliers",
      title: "Vanguard Semiconductors allocation shortfall",
      body: "Vanguard Semiconductors cut the allocation for controller chips used at the Lyon and Gdańsk assembly plants. Risk: line stoppage within six weeks unless the Helios Components dual-source qualification completes.",
    },
    {
      theme: "suppliers",
      title: "Baltica Polymers price index clause triggers renegotiation",
      body: "Baltica Polymers invoked the price index clause, forcing renegotiation of resin supply for the Gdańsk and Brno plants. Risk: the quality escape traced to a Baltica batch may be linked to the cheaper resin blend.",
    },
    {
      theme: "suppliers",
      title: "Helios Components dual-sourcing qualification delayed",
      body: "Helios Components dual-sourcing qualification slipped by two quarters. It was meant to cover the Vanguard Semiconductors shortfall for Lyon and Gdańsk. Risk: no qualified alternative controller supplier.",
    },
    {
      theme: "suppliers",
      title: "Südzucker Logistik cold-chain subcontractor audit gap",
      body: "Südzucker Logistik uses an unapproved cold-chain subcontractor for the Lyon deliveries. Risk: the temperature excursion on the corridor exposes both the supplier audit and the DSGVO processing agreement gap.",
    },
    {
      theme: "suppliers",
      title: "Tier-2 supplier concentration map for all four plants",
      body: "The Tier-2 supplier concentration map shows Nordstahl steel, Vanguard Semiconductors, Baltica Polymers and Helios Components feeding Wrocław, Brno, Lyon and Gdańsk. Risk: three of the four plants depend on a supplier with no qualified second source.",
    },
    {
      theme: "suppliers",
      title: "Supplier risk review single points of failure across corridors",
      body: "Supplier risk review identifies single points of failure across the Hamburg–Gdańsk rail, Rotterdam–Lyon road and Trieste–Brno rail corridors. Risk: supplier and shipping risk compound instead of diversifying.",
    },
    {
      theme: "factories",
      title: "Wrocław assembly line 2 downtime from late steel delivery",
      body: "Wrocław assembly line 2 stopped for three shifts after late steel delivery from Nordstahl. Risk: the same delivery pattern feeds Brno and Lyon, so the downtime is not plant-specific.",
    },
    {
      theme: "factories",
      title: "Brno assembly capacity constrained by component kitting",
      body: "Brno assembly capacity is constrained by component kitting; Baltica Polymers resin and Nordstahl steel arrive on different schedules. Risk: kitting buffers hide the supplier concentration until both inputs are late.",
    },
    {
      theme: "factories",
      title: "Lyon assembly overtime to absorb semiconductor shortfall",
      body: "Lyon assembly runs overtime to absorb the Vanguard Semiconductors shortfall while waiting for Helios Components qualification. Risk: overtime cost masks the fact that the plant also depends on Nordstahl steel deliveries.",
    },
    {
      theme: "factories",
      title: "Gdańsk assembly quality escape traced to Baltica Polymers batch",
      body: "A Gdańsk assembly quality escape was traced to a Baltica Polymers resin batch. Risk: the cheap resin blend may have reached Brno as well, and shipping holds could hide further affected units.",
    },
    {
      theme: "factories",
      title: "Plant maintenance backlog across all four assembly plants",
      body: "Plant maintenance backlog affects Wrocław, Brno, Lyon and Gdańsk. Risk: deferred maintenance makes the plants less able to absorb supplier and shipping disruptions.",
    },
    {
      theme: "factories",
      title: "Cross-plant production planning relies on shared ERP in Frankfurt",
      body: "Cross-plant production planning relies on a shared ERP hosted in Frankfurt. The ERP is also the NIS2 incident reporting subject and the Data Act telemetry source. Risk: one provider outage stops planning at all four plants.",
    },
    {
      theme: "shipping",
      title: "Hamburg–Gdańsk rail disruption after bridge inspection",
      body: "The Hamburg–Gdańsk rail corridor is disrupted after a bridge inspection. Steel and resin shipments reroute by road. Risk: the detour adds four days and affects Nordstahl and Baltica Polymers inbound to Gdańsk.",
    },
    {
      theme: "shipping",
      title: "Rotterdam–Lyon corridor congestion adds four days",
      body: "The Rotterdam–Lyon road corridor is congested and adds four days to inbound components. Risk: Lyon assembly overtime cannot compensate for semiconductor and steel delays at the same time.",
    },
    {
      theme: "shipping",
      title: "Trieste–Brno route customs delays under EU CBAM checks",
      body: "The Trieste–Brno rail route sees customs delays under the new EU CBAM carbon checks. Steel imports from Nordstahl are held. Risk: Brno and Wrocław production planning assumes a two-day corridor that no longer exists.",
    },
    {
      theme: "shipping",
      title: "Cold-chain temperature excursion on Südzucker shipment to Lyon",
      body: "A cold-chain temperature excursion affected a Südzucker Logistik shipment to Lyon. Risk: the unapproved subcontractor and the missing DSGVO processing agreement make the incident hard to audit.",
    },
    {
      theme: "shipping",
      title: "Shipping corridor risk register rail road sea",
      body: "The shipping corridor risk register covers Hamburg–Gdańsk rail, Rotterdam–Lyon road, Trieste–Brno rail and sea freight through Rotterdam. Risk: corridor risk is tracked separately from supplier risk, so combined exposure is invisible.",
    },
    {
      theme: "shipping",
      title: "Container shortage affects Vanguard Semiconductors inbound to Gdańsk",
      body: "A container shortage delays Vanguard Semiconductors inbound to Gdańsk. Risk: the Lyon allocation shortfall worsens because both plants draw on the same inbound booking.",
    },
    {
      theme: "compliance",
      title: "NIS2 incident reporting obligation for the shared ERP provider",
      body: "NIS2 incident reporting applies to the shared ERP provider in Frankfurt and to all four plants that depend on it. Risk: the reporting clock starts before plant incident owners are identified.",
    },
    {
      theme: "compliance",
      title: "DSGVO processing agreement missing for Baltic logistics subcontractor",
      body: "A DSGVO data processing agreement is missing for the Baltic logistics subcontractor used by Südzucker Logistik. Risk: the cold-chain excursion involved personal delivery data that was never covered by a contract.",
    },
    {
      theme: "compliance",
      title: "EU Data Act portability clause for supplier telemetry",
      body: "The EU Data Act portability clause covers supplier telemetry generated by machines at Wrocław, Brno, Lyon and Gdańsk. Risk: telemetry portability obligations conflict with supplier contracts and the shared ERP export format.",
    },
    {
      theme: "compliance",
      title: "CBAM carbon reporting gap for Nordstahl steel imports",
      body: "CBAM carbon reporting has a gap for Nordstahl steel imports entering through Trieste and Hamburg. Risk: missing embedded-emission data delays customs clearance and hides the carbon cost of the sole-source contract.",
    },
    {
      theme: "compliance",
      title: "Supplier audit evidence retention conflicts with NIS2 logs",
      body: "Supplier audit evidence retention under DSGVO conflicts with NIS2 log retention for the shared ERP and logistics subcontractors. Risk: audit evidence is deleted before the next supplier review.",
    },
    {
      theme: "compliance",
      title: "European compliance dependency map across suppliers plants corridors",
      body: "European compliance dependency map links NIS2, DSGVO, the EU Data Act and CBAM to Nordstahl, Baltica Polymers, Südzucker Logistik, the shared ERP and the Hamburg–Gdańsk, Rotterdam–Lyon and Trieste–Brno corridors. Risk: no single owner sees the combined obligation.",
    },
  ],
};

const CORPORA: CorpusSpec[] = [CLOUD_CORPUS, CLINICAL_CORPUS, SUPPLY_CORPUS];

interface CoverageSpec {
  kind: "coverage";
  corpus: string;
  question: string;
  themes: string[];
}

interface AggregateSpec {
  kind: "aggregate";
  corpus: string;
  question: string;
  relevant: Array<{ doc: number; grade: number }>;
}

type QuerySpec = CoverageSpec | AggregateSpec;

/** 20 broad sensemaking queries that require 3–4 distinct theme clusters. */
const COVERAGE_QUERIES: CoverageSpec[] = [
  {
    kind: "coverage",
    corpus: "cloud",
    question:
      "What are all the systemic reliability risks across the infrastructure migration spanning compute waves, network cutover, database replication and security incidents?",
    themes: CLOUD_THEMES,
  },
  {
    kind: "coverage",
    corpus: "cloud",
    question:
      "Which network, database and security dependencies could break the migration cutover in any region?",
    themes: ["network", "database", "security"],
  },
  {
    kind: "coverage",
    corpus: "cloud",
    question:
      "How do compute migration waves depend on database cutovers and network readiness across the six services?",
    themes: ["compute", "database", "network"],
  },
  {
    kind: "coverage",
    corpus: "cloud",
    question:
      "Which security incidents and network changes affect service migration and compute decommissioning?",
    themes: ["security", "network", "compute"],
  },
  {
    kind: "coverage",
    corpus: "cloud",
    question:
      "Summarize database, compute and security risks reported per region across the migration programme.",
    themes: ["database", "compute", "security"],
  },
  {
    kind: "coverage",
    corpus: "cloud",
    question:
      "Which cross-region broker, credential and core-pg replication issues threaten availability of the migrated services?",
    themes: ["network", "security", "database"],
  },
  {
    kind: "coverage",
    corpus: "cloud",
    question:
      "Give the complete cross-document risk picture of the cloud migration across compute, network, database and security.",
    themes: CLOUD_THEMES,
  },
  {
    kind: "coverage",
    corpus: "clinical",
    question:
      "Summarize every cross-cohort adverse event and its protocol, dosage and regulatory audit implications.",
    themes: CLINICAL_THEMES,
  },
  {
    kind: "coverage",
    corpus: "clinical",
    question:
      "Which adverse events and dosage interactions are visible to regulators across all trial arms?",
    themes: ["adverse-events", "dosage-interactions", "regulatory-audit"],
  },
  {
    kind: "coverage",
    corpus: "clinical",
    question:
      "How do protocol amendments, adverse events and dosing rules interact across the four cohorts?",
    themes: ["trial-protocol", "adverse-events", "dosage-interactions"],
  },
  {
    kind: "coverage",
    corpus: "clinical",
    question:
      "Which audit findings concern protocol conduct and adverse event reporting at the trial sites?",
    themes: ["regulatory-audit", "trial-protocol", "adverse-events"],
  },
  {
    kind: "coverage",
    corpus: "clinical",
    question:
      "Which dosage adjustments and audit findings depend on the same cohort safety signals?",
    themes: ["dosage-interactions", "regulatory-audit", "trial-protocol"],
  },
  {
    kind: "coverage",
    corpus: "clinical",
    question:
      "Give the full pharmacovigilance risk picture across all trial arms, cohorts and sites.",
    themes: CLINICAL_THEMES,
  },
  {
    kind: "coverage",
    corpus: "clinical",
    question:
      "Which adverse event, dosage and regulatory findings recur across Cohort A and Cohort C?",
    themes: ["adverse-events", "dosage-interactions", "regulatory-audit"],
  },
  {
    kind: "coverage",
    corpus: "supply",
    question:
      "What are all the systemic supply chain risks across suppliers, factories, shipping corridors and European compliance?",
    themes: SUPPLY_THEMES,
  },
  {
    kind: "coverage",
    corpus: "supply",
    question:
      "Which supplier and shipping dependencies determine whether the four assembly plants keep running?",
    themes: ["suppliers", "factories", "shipping"],
  },
  {
    kind: "coverage",
    corpus: "supply",
    question:
      "Which factory, shipping and NIS2 or DSGVO compliance risks combine in the European supply chain?",
    themes: ["factories", "shipping", "compliance"],
  },
  {
    kind: "coverage",
    corpus: "supply",
    question:
      "How do supplier contracts, plant dependencies and compliance obligations overlap for Nordstahl and the shared ERP?",
    themes: ["suppliers", "compliance", "factories"],
  },
  {
    kind: "coverage",
    corpus: "supply",
    question:
      "Which corridor, compliance and plant risks appear together for cold-chain and CBAM shipments?",
    themes: ["shipping", "compliance", "factories"],
  },
  {
    kind: "coverage",
    corpus: "supply",
    question:
      "Give the complete cross-document risk picture of suppliers, plants, corridors and European compliance.",
    themes: SUPPLY_THEMES,
  },
];

/** 20 multi-document counting/connecting queries with graded relevant docs. */
const AGGREGATE_QUERIES: AggregateSpec[] = [
  {
    kind: "aggregate",
    corpus: "cloud",
    question: "Which services share the failing atlas-mq message broker across regions?",
    relevant: [
      { doc: 8, grade: 2 },
      { doc: 3, grade: 1 },
      { doc: 5, grade: 1 },
      { doc: 7, grade: 1 },
      { doc: 13, grade: 1 },
      { doc: 21, grade: 1 },
      { doc: 25, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "cloud",
    question:
      "Which services are blocked by cross-region latency between eu-west-1 and ap-south-1?",
    relevant: [
      { doc: 10, grade: 2 },
      { doc: 6, grade: 1 },
      { doc: 2, grade: 1 },
      { doc: 7, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "cloud",
    question: "Which services depend on the core-pg primary or a read replica during cutover?",
    relevant: [
      { doc: 2, grade: 2 },
      { doc: 15, grade: 2 },
      { doc: 19, grade: 2 },
      { doc: 7, grade: 1 },
      { doc: 14, grade: 1 },
      { doc: 17, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "cloud",
    question: "Which security findings expose core-pg, atlas-mq and billing-batch credentials?",
    relevant: [
      { doc: 25, grade: 2 },
      { doc: 20, grade: 2 },
      { doc: 21, grade: 2 },
      { doc: 22, grade: 1 },
      { doc: 24, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "cloud",
    question:
      "Which documents connect the billing-batch month-end run to database and network risk?",
    relevant: [
      { doc: 17, grade: 2 },
      { doc: 4, grade: 2 },
      { doc: 12, grade: 1 },
      { doc: 13, grade: 1 },
      { doc: 7, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "cloud",
    question: "Which regions appear in both latency and encryption or backup problems?",
    relevant: [
      { doc: 10, grade: 2 },
      { doc: 23, grade: 2 },
      { doc: 18, grade: 1 },
      { doc: 6, grade: 1 },
      { doc: 7, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "cloud",
    question: "Which services were containerised or blocked in the compute migration waves?",
    relevant: [
      { doc: 1, grade: 2 },
      { doc: 3, grade: 2 },
      { doc: 4, grade: 2 },
      { doc: 5, grade: 1 },
      { doc: 2, grade: 1 },
      { doc: 6, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "clinical",
    question: "Which cohorts and sites report hepatic adverse events on ZX-441 or NV-22?",
    relevant: [
      { doc: 8, grade: 2 },
      { doc: 14, grade: 2 },
      { doc: 15, grade: 1 },
      { doc: 10, grade: 1 },
      { doc: 20, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "clinical",
    question:
      "Which sites have both SAE reporting delays and informed consent or audit trail findings?",
    relevant: [
      { doc: 13, grade: 2 },
      { doc: 23, grade: 2 },
      { doc: 21, grade: 1 },
      { doc: 24, grade: 1 },
      { doc: 22, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "clinical",
    question: "Which dosage documents depend on renal function or CYP3A4 interactions?",
    relevant: [
      { doc: 16, grade: 2 },
      { doc: 17, grade: 2 },
      { doc: 15, grade: 1 },
      { doc: 18, grade: 1 },
      { doc: 19, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "clinical",
    question: "Which documents link the DSMB stopping rules to adverse event signals across arms?",
    relevant: [
      { doc: 7, grade: 2 },
      { doc: 8, grade: 1 },
      { doc: 10, grade: 1 },
      { doc: 11, grade: 1 },
      { doc: 14, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "clinical",
    question:
      "Which protocol amendments are affected by CRO monitoring backlog and site activation delays?",
    relevant: [
      { doc: 22, grade: 2 },
      { doc: 5, grade: 1 },
      { doc: 6, grade: 1 },
      { doc: 18, grade: 1 },
      { doc: 7, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "clinical",
    question: "Which cohorts share concomitant medication or dose-limiting toxicity definitions?",
    relevant: [
      { doc: 20, grade: 2 },
      { doc: 19, grade: 2 },
      { doc: 15, grade: 1 },
      { doc: 16, grade: 1 },
      { doc: 17, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "clinical",
    question: "Which audit findings span the Berlin, Lisbon, Singapore and Toronto sites?",
    relevant: [
      { doc: 21, grade: 2 },
      { doc: 23, grade: 2 },
      { doc: 24, grade: 2 },
      { doc: 13, grade: 1 },
      { doc: 5, grade: 1 },
      { doc: 11, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "supply",
    question: "Which suppliers affect more than two European assembly plants?",
    relevant: [
      { doc: 1, grade: 2 },
      { doc: 6, grade: 2 },
      { doc: 7, grade: 1 },
      { doc: 8, grade: 1 },
      { doc: 9, grade: 1 },
      { doc: 10, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "supply",
    question: "Which plants are affected by both steel delays and semiconductor allocation?",
    relevant: [
      { doc: 10, grade: 2 },
      { doc: 2, grade: 1 },
      { doc: 8, grade: 1 },
      { doc: 9, grade: 1 },
      { doc: 12, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "supply",
    question: "Which shipping corridors carry cold-chain, customs or container risks?",
    relevant: [
      { doc: 16, grade: 2 },
      { doc: 17, grade: 2 },
      { doc: 19, grade: 1 },
      { doc: 15, grade: 1 },
      { doc: 18, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "supply",
    question: "Which compliance obligations touch the shared ERP and supplier telemetry?",
    relevant: [
      { doc: 25, grade: 2 },
      { doc: 20, grade: 2 },
      { doc: 22, grade: 1 },
      { doc: 13, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "supply",
    question:
      "Which suppliers have subcontractor or audit gaps that also appear in shipping documents?",
    relevant: [
      { doc: 5, grade: 2 },
      { doc: 21, grade: 2 },
      { doc: 24, grade: 1 },
      { doc: 17, grade: 1 },
    ],
  },
  {
    kind: "aggregate",
    corpus: "supply",
    question: "Which documents link CBAM carbon reporting to Nordstahl imports and plant production?",
    relevant: [
      { doc: 23, grade: 2 },
      { doc: 1, grade: 1 },
      { doc: 8, grade: 1 },
      { doc: 25, grade: 1 },
    ],
  },
];

/** Interleaves both subsuites so the deterministic split stratifies them. */
function buildSpecs(): QuerySpec[] {
  const specs: QuerySpec[] = [];
  for (let i = 0; i < Math.max(COVERAGE_QUERIES.length, AGGREGATE_QUERIES.length); i += 1) {
    const coverage = COVERAGE_QUERIES[i];
    const aggregate = AGGREGATE_QUERIES[i];
    if (coverage) specs.push(coverage);
    if (aggregate) specs.push(aggregate);
  }
  return specs;
}

function docId(corpus: string, index: number): string {
  return `p5:${corpus}:d${String(index + 1).padStart(2, "0")}`;
}

function assertCorpusShape(corpus: CorpusSpec): void {
  if (corpus.docs.length !== DOCS_PER_CORPUS) {
    throw new Error(
      `p5:${corpus.key} must have ${DOCS_PER_CORPUS} documents, found ${corpus.docs.length}`,
    );
  }
  if (new Set(corpus.themes).size !== THEMES_PER_CORPUS) {
    throw new Error(`p5:${corpus.key} must declare ${THEMES_PER_CORPUS} distinct themes`);
  }
  for (const doc of corpus.docs) {
    if (!corpus.themes.includes(doc.theme)) {
      throw new Error(`p5:${corpus.key} document "${doc.title}" uses unknown theme ${doc.theme}`);
    }
  }
}

interface LoadedCorpus {
  engine: CortexEngine;
  scopeId: string;
  docs: SeededDoc[];
  byId: Map<string, SeededDoc>;
  auditOk: boolean;
}

async function loadCorpus(
  corpus: CorpusSpec,
  principal: PrincipalKeypair,
  resources: LiveEngineResources,
): Promise<LoadedCorpus> {
  assertCorpusShape(corpus);
  const engine = new CortexEngine({
    dbPath: ":memory:",
    now: () => FIXED_NOW,
    embedder: resources.embedder,
    ...(resources.reranker ? { reranker: resources.reranker } : {}),
    ...(resources.queryDecomposer ? { queryDecomposer: resources.queryDecomposer } : {}),
    ...(resources.cognitive && resources.decisionModel
      ? { decisionModel: resources.decisionModel }
      : {}),
  });
  const scopeId = `scope:p5:${corpus.key}`;
  engine.createScope({ id: scopeId, name: `P5 ${corpus.label}`, kind: "team" });
  engine.registerPrincipal(principal);
  const docs: SeededDoc[] = [];
  const contents = corpus.docs.map((spec) => `${spec.title}. ${spec.body}`);
  // One batched HTTP request per 32 documents instead of one per write.
  await resources.warm(contents);
  for (const [index, spec] of corpus.docs.entries()) {
    const id = docId(corpus.key, index);
    const content = contents[index] ?? `${spec.title}. ${spec.body}`;
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: id,
        content,
        sourceUri: `https://${corpus.key}.example.org/docs/${id}`,
        sourceClass: "internal_document",
        metadata: { corpus: corpus.key, theme: spec.theme },
      },
      principal,
    );
    docs.push({ id, theme: spec.theme, content });
  }
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  return { engine, scopeId, docs, byId, auditOk: true };
}

function corpusById(key: string): CorpusSpec {
  const corpus = CORPORA.find((entry) => entry.key === key);
  if (!corpus) throw new Error(`p5: unknown corpus ${key}`);
  return corpus;
}

async function runCoverage(
  loaded: LoadedCorpus,
  spec: CoverageSpec,
  rerank: boolean,
  cognitive: boolean,
): Promise<Omit<QueryEvaluation, "id" | "split">> {
  const started = performance.now();
  const response = await loaded.engine.recall({
    scopeId: loaded.scopeId,
    query: spec.question,
    k: TOP_K,
    ...(rerank ? { rerank: true } : {}),
    ...cognitiveRecallExtras(cognitive),
  });
  const latencyMs = Math.max(0, performance.now() - started);
  const rankedIds = response.items.map((item) => item.id);
  const requiredThemes = spec.themes;
  const hitThemes = new Set<string>();
  for (const id of rankedIds) {
    const doc = loaded.byId.get(id);
    if (doc && requiredThemes.includes(doc.theme)) hitThemes.add(doc.theme);
  }
  const themeCoverage = requiredThemes.length === 0 ? 0 : hitThemes.size / requiredThemes.length;
  const relevance = new Map<string, number>();
  for (const doc of loaded.docs) {
    if (requiredThemes.includes(doc.theme)) relevance.set(doc.id, 1);
  }
  const ndcg10 = ndcgAtK(rankedIds, relevance, TOP_K);
  const score = 0.5 * themeCoverage + 0.5 * ndcg10;
  const passed = themeCoverage >= COVERAGE_PASS;
  return {
    pillar: "p5_global",
    subsuite: "global_theme_coverage",
    score: Number(score.toFixed(6)),
    passed,
    hard: false,
    metrics: {
      themeCoverage: Number(themeCoverage.toFixed(6)),
      themesHit: hitThemes.size,
      themesRequired: requiredThemes.length,
      ndcg10: Number(ndcg10.toFixed(6)),
      returned: rankedIds.length,
    },
    latencyMs: Number(latencyMs.toFixed(2)),
    ...(passed
      ? {}
      : {
          failureMode: `theme_coverage_low (${hitThemes.size}/${requiredThemes.length} themes in top-${TOP_K})`,
        }),
  };
}

async function runAggregate(
  loaded: LoadedCorpus,
  spec: AggregateSpec,
  rerank: boolean,
  cognitive: boolean,
): Promise<Omit<QueryEvaluation, "id" | "split">> {
  const started = performance.now();
  const response = await loaded.engine.recall({
    scopeId: loaded.scopeId,
    query: spec.question,
    k: TOP_K,
    ...(rerank ? { rerank: true } : {}),
    ...cognitiveRecallExtras(cognitive),
  });
  const latencyMs = Math.max(0, performance.now() - started);
  const rankedIds = response.items.map((item) => item.id);
  const relevance = new Map<string, number>();
  for (const entry of spec.relevant) {
    relevance.set(docId(spec.corpus, entry.doc - 1), entry.grade);
  }
  const relevant = new Set(relevance.keys());
  const recall10 = recallAtK(rankedIds, relevant, TOP_K);
  const ndcg10 = ndcgAtK(rankedIds, relevance, TOP_K);
  const score = 0.5 * recall10 + 0.5 * ndcg10;
  const passed = recall10 >= AGGREGATE_PASS;
  return {
    pillar: "p5_global",
    subsuite: "cross_doc_aggregation",
    score: Number(score.toFixed(6)),
    passed,
    hard: false,
    metrics: {
      recall10: Number(recall10.toFixed(6)),
      ndcg10: Number(ndcg10.toFixed(6)),
      relevantDocs: relevant.size,
      returned: rankedIds.length,
    },
    latencyMs: Number(latencyMs.toFixed(2)),
    ...(passed
      ? {}
      : {
          failureMode: `cross_doc_recall_low (${Math.round(recall10 * relevant.size)}/${relevant.size} docs in top-${TOP_K})`,
        }),
  };
}

export async function runP5Global(options: BenchmarkRunOptions): Promise<PillarResult> {
  const specs = buildSpecs();
  const selected = specs
    .map((spec, index) => ({ spec, index }))
    .filter(({ index }) => deterministicSplit(index) === options.split)
    .slice(0, options.limitPerPillar ?? Number.POSITIVE_INFINITY);
  const neededCorpora = new Set(selected.map(({ spec }) => spec.corpus));

  const principal = generateKeypair("human:p5:corpus-curator", "human");
  const resources = await buildLiveResources(options);
  const rerank = Boolean(options.live?.rerankModel);
  const cognitive = resources.cognitive;
  const loaded = new Map<string, LoadedCorpus>();
  try {
    for (const key of neededCorpora) {
      loaded.set(key, await loadCorpus(corpusById(key), principal, resources));
    }

    const evaluations: QueryEvaluation[] = [];
    for (const { spec, index } of selected) {
      const corpus = loaded.get(spec.corpus);
      if (!corpus) throw new Error(`p5: corpus ${spec.corpus} was not loaded`);
      const id = `p5:${spec.kind === "coverage" ? "coverage" : "aggregate"}:${options.split}:${String(index).padStart(3, "0")}`;
      const base =
        spec.kind === "coverage"
          ? await runCoverage(corpus, spec, rerank, cognitive)
          : await runAggregate(corpus, spec, rerank, cognitive);
      evaluations.push({ ...base, id, split: options.split });
    }

    let auditValid = true;
    for (const corpus of loaded.values()) {
      auditValid = auditValid && corpus.engine.verifyAuditChain().ok;
      corpus.auditOk = auditValid;
    }

    const hardGates: HardGateReport = {
      forbiddenHits: 0,
      crossTenantLeaks: evaluations.reduce(
        (acc, query) => acc + Number(query.metrics.crossTenantLeaks ?? 0),
        0,
      ),
      auditValid,
      passed: auditValid,
    };
    hardGates.passed = hardGates.auditValid && hardGates.forbiddenHits === 0;

    return summarizePillar(
      "p5_global",
      "Global Corpus Sensemaking (GraphRAG-Bench Style)",
      options.split,
      evaluations,
      hardGates,
      {
        corpora: loaded.size,
        documents: [...loaded.values()].reduce((acc, corpus) => acc + corpus.docs.length, 0),
        queriesPlanned: specs.filter((_, index) => deterministicSplit(index) === options.split).length,
        cognitive: cognitive ? 1 : 0,
      },
    );
  } finally {
    for (const corpus of loaded.values()) corpus.engine.close();
  }
}
