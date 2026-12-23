/**
 * Tiny original inputs for the two external-bench scoring paths.
 *
 * These values are Cortex-authored fiction, contain no copied benchmark data,
 * carry separate fixture ids, disable network use, and never read evaluator
 * labels or expected scores (`scores.ts` is the scoring side).
 */

import type {
  Originals,
  QaOriginals,
  RankedRetrievalOriginals,
} from "./types.ts";

const header = {
  origin: "cortex_authored",
  canonicalEligible: false,
  network: "none",
} as const;

export const qaOriginals: QaOriginals = {
  ...header,
  suiteId: "fixture_qa_tiny_v1",
  variant: "tiny_qa_v1",
  kind: "fixed_reader_qa",
  cases: [
    {
      id: "qa-01",
      question: "Which kiln holds the cone-6 glaze test pieces?",
      passages: [
        {
          id: "qa-01-p1",
          content:
            "The north kiln shelves hold the cone-6 glaze test pieces through Thursday.",
          source: "studio-handbook#kilns",
        },
        {
          id: "qa-01-p2",
          content:
            "The south kiln is reserved for raku firing on Saturdays.",
          source: "studio-handbook#raku",
        },
      ],
    },
    {
      id: "qa-02",
      question: "How many clay tiles are stacked on the drying rack?",
      passages: [
        {
          id: "qa-02-p1",
          content:
            "The drying rack holds eighteen clay tiles after the morning class.",
          source: "studio-log#tiles",
        },
        {
          id: "qa-02-p2",
          content: "Six glazed bowls sit on the lower drying shelf.",
          source: "studio-log#bowls",
        },
      ],
    },
    {
      id: "qa-03",
      question: "Is the east shelf ready for the next firing?",
      passages: [
        {
          id: "qa-03-p1",
          content:
            "The east shelf is ready; the west shelf still needs a wipe-down.",
          source: "studio-note#shelves",
        },
      ],
    },
    {
      id: "qa-04",
      question: "How many aprons are kept in the locker?",
      passages: [
        {
          id: "qa-04-p1",
          content:
            "The locker holds aprons, but the count was not recorded this week.",
          source: "studio-log#locker",
        },
      ],
    },
    {
      id: "qa-05",
      question: "When does the studio reopen after the holiday?",
      passages: [
        {
          id: "qa-05-p1",
          content: "The holiday reopening date has not been posted yet.",
          source: "studio-note#holiday",
        },
      ],
    },
  ],
};

export const rankedRetrievalOriginals: RankedRetrievalOriginals = {
  ...header,
  suiteId: "fixture_ranked_retrieval_tiny_v1",
  variant: "tiny_retrieval_v1",
  kind: "ranked_retrieval",
  corpus: [
    {
      _id: "rd-1",
      title: "Cedar kiln glaze log",
      text: "Cedar kiln glaze batches are recorded after each cone-6 firing.",
    },
    {
      _id: "rd-2",
      title: "Basalt kiln shelf map",
      text: "Basalt kiln shelf positions and firing slots are mapped weekly.",
    },
    {
      _id: "rd-3",
      title: "Cinder kiln firing schedule",
      text: "Cinder kiln firing slots run every Tuesday and Friday morning.",
    },
    {
      _id: "rd-4",
      title: "Dogwood kiln repair note",
      text: "Dogwood kiln repair replaced the rear hinge before reopening.",
    },
  ],
  queries: [
    { _id: "rq-1", text: "cedar kiln glaze" },
    { _id: "rq-2", text: "basalt shelf firing" },
    { _id: "rq-3", text: "dogwood repair" },
  ],
  rankings: [
    {
      queryId: "rq-1",
      docIds: ["rd-2", "rd-4", "rd-1", "rd-3"],
    },
    {
      queryId: "rq-2",
      docIds: ["rd-4", "rd-2"],
    },
    {
      queryId: "rq-3",
      docIds: ["rd-3", "rd-1", "rd-4"],
    },
  ],
};

export const originals: Originals = {
  qa: qaOriginals,
  retrieval: rankedRetrievalOriginals,
};
