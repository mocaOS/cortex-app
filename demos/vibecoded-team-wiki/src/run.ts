/**
 * Five-minute vibecoded ADR tracker.
 *
 * `bun run demos/vibecoded-team-wiki/src/run.ts` — offline, hermetic, no keys.
 */

import { createDemoTracker, type ADRHandle, type TeamMemoryAnswer } from "./adr-tracker.ts";

export interface DemoResult {
  proposed: ADRHandle;
  sybilStanding: string;
  sybilPromoted: boolean;
  sybil: TeamMemoryAnswer;
  corroborated: TeamMemoryAnswer;
  supersededNow: TeamMemoryAnswer;
  supersededThen: TeamMemoryAnswer;
  retraction: TeamMemoryAnswer;
  unknown: TeamMemoryAnswer;
  brief: string;
}

function show(answer: TeamMemoryAnswer): string {
  if (answer.status === "nothing_known") return `nothing_known — ${answer.note}`;
  return answer.items
    .map((item) => {
      const standing = item.standing ? ` [${item.standing}]` : "";
      const citations = (item.citations ?? [])
        .map((citation) => citation.sourceUri ?? citation.evidenceId)
        .join(", ");
      return `${item.type}${standing} ${item.score.toFixed(3)}: ${item.content}${citations ? ` (cite: ${citations})` : ""}`;
    })
    .join("\n  ");
}

export async function runDemo(): Promise<DemoResult> {
  const { tracker, close } = createDemoTracker();
  try {
    console.log("1. Propose ADR-0001 (one principal, one source)");
    const proposed = await tracker.proposeADR({
      adrNumber: 1,
      title: "Adopt PostgreSQL 17 as the primary datastore",
      rationale:
        "PostgreSQL 17 gives us logical replication and a managed failover path the current team can operate.",
      author: "human:ada",
      sourceUri: "https://github.com/acme/architecture/pull/42",
    });
    console.log(`   -> ${proposed.adrId} standing=${proposed.status}\n`);

    console.log("2. Sybil test: two agents owned by Ada review the same GitHub PR");
    const sybilReviewA = await tracker.corroborateADR({
      adrId: proposed.adrId,
      reviewer: "agent:ada-reviewer",
      note: "LGTM, ship it.",
    });
    const sybilReviewB = await tracker.corroborateADR({
      adrId: proposed.adrId,
      reviewer: "agent:ada-scribe",
      note: "Also LGTM from the scribe agent.",
    });
    const sybil = await tracker.askTeamMemory("primary datastore PostgreSQL");
    console.log(
      `   -> promoted=${sybilReviewA.promoted || sybilReviewB.promoted} standing=${sybilReviewB.belief.standing}`,
    );
    console.log(`   -> ${show(sybil)}\n`);

    console.log("3. Independent human reviewer Grace corroborates");
    const review = await tracker.corroborateADR({
      adrId: proposed.adrId,
      reviewer: "human:grace",
      note: "Independent review: logical replication and failover were exercised in staging.",
    });
    const corroborated = await tracker.askTeamMemory("primary datastore PostgreSQL");
    console.log(
      `   -> promoted=${review.promoted} standing=${review.belief.standing}\n   -> ${show(corroborated)}\n`,
    );

    console.log("4. Supersede the deploy-tool ADR; history survives");
    const deployWindowStart = Date.now() - 2_000;
    const deployWindowEnd = Date.now() - 1_000;
    const deploy = await tracker.proposeADR({
      adrNumber: 2,
      title: "Route all service deploys through Argo CD",
      rationale: "Argo CD gives the platform team one declarative deployment control plane.",
      author: "human:linus",
      sourceUri: "https://github.com/acme/architecture/pull/51",
      validAt: deployWindowStart,
      invalidAt: deployWindowEnd,
    });
    const replacement = await tracker.supersedeADR({
      oldAdrKey: deploy.adrId,
      newAdrNumber: 3,
      title: "Route all service deploys through Flux CD",
      rationale: "Flux CD removes the Argo control plane and reconciles every service from git.",
      author: "human:linus",
      validAt: deploy.invalidAt ?? deployWindowEnd,
    });
    const supersededNow = await tracker.askTeamMemory("service deploys control plane");
    const supersededThen = await tracker.askTeamMemory("service deploys control plane", deploy.validAt);
    console.log(`   -> now: ${show(supersededNow)}\n   -> then: ${show(supersededThen)}\n`);

    console.log("5. Retract a stale ADR source; the summary cascades away");
    const billing = await tracker.proposeADR({
      adrNumber: 4,
      title: "Retire the legacy billing cron",
      rationale: "The nightly billing cron is replaced by the event-driven invoicing worker.",
      author: "human:linus",
      sourceUri: "https://github.com/acme/architecture/pull/64",
    });
    await tracker.summarizeADR(billing.adrId, "human:linus");
    const sourceEvidence = billing.evidenceIds[0];
    if (!sourceEvidence) throw new Error("billing ADR has no source evidence");
    const retracted = await tracker.retractADR({
      evidenceId: sourceEvidence,
      reason: "The cron was never retired; the worker launch slipped a quarter.",
      actor: "human:grace",
    });
    const retraction = await tracker.askTeamMemory("legacy billing cron");
    console.log(
      `   -> retracted evidence=${retracted.result.retractedEvidenceIds.length} beliefs=${retracted.result.retractedBeliefIds.length} rebuilds=${retracted.result.rebuildWorkOrderIds.length}`,
    );
    console.log(`   -> ${show(retraction)}\n`);

    console.log("6. Honest abstention on an unknown topic");
    const unknown = await tracker.askTeamMemory("quantum compiler budget");
    console.log(`   -> ${show(unknown)}\n`);

    console.log("7. Markdown brief rendered from the live graph");
    const brief = await tracker.renderMarkdownBrief();
    console.log(brief);
    return {
      proposed,
      sybilStanding: sybilReviewB.belief.standing,
      sybilPromoted: sybilReviewA.promoted || sybilReviewB.promoted,
      sybil,
      corroborated,
      supersededThen,
      supersededNow,
      retraction,
      unknown,
      brief,
    };
  } finally {
    close();
  }
}

if (import.meta.main) await runDemo();
