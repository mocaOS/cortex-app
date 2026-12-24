import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  STUDY_PROTOCOL,
  renderAccessProtocolMarkdown,
  renderInputMatrixCsv,
  renderTimingSheetCsv,
  validateProtocol,
} from "./study.ts";

const outDir = fileURLToPath(new URL(".", import.meta.url));
const check = process.argv.includes("--check");

const findings = validateProtocol(STUDY_PROTOCOL);
if (findings.length > 0) {
  for (const finding of findings) console.error(`${finding.code}: ${finding.path}: ${finding.message}`);
  process.exit(1);
}

const artifacts: Array<[string, string]> = [
  ["access-protocol.md", renderAccessProtocolMarkdown(STUDY_PROTOCOL)],
  ["timing-sheet.csv", renderTimingSheetCsv(STUDY_PROTOCOL)],
  ["accessible-input-matrix.csv", renderInputMatrixCsv(STUDY_PROTOCOL)],
];

for (const [name, expected] of artifacts) {
  const path = `${outDir}${name}`;
  if (check) {
    const actual = readFileSync(path, "utf8");
    if (actual !== expected) {
      console.error(`${name} is out of date; run bun run evals/decision-support/study/render.ts`);
      process.exit(1);
    }
  } else {
    writeFileSync(path, expected);
  }
  console.log(`${check ? "ok" : "wrote"} ${name}`);
}
