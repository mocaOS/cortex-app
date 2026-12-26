import { canonicalJson, sha256Hex } from "./util.ts";

export const P73_SPLIT_CUSTODY_SCHEMA = "cortex/p73-split-custody@1" as const;

export type CustodySplitName =
  | "development"
  | "calibration"
  | "variance_pilot"
  | "confirmation";

export interface CustodyTaskDescriptor {
  opaqueId: string;
  family: string;
  clusterId: string;
  templateId: string;
  repositoryId: string;
  split: CustodySplitName;
  promptText: string;
  documents: ReadonlyArray<{
    id: string;
    text: string;
    metadata?: Record<string, unknown>;
  }>;
}

export interface CustodyCommitment {
  schema: typeof P73_SPLIT_CUSTODY_SCHEMA;
  splitCommitments: Record<
    CustodySplitName,
    { count: number; clusters: number; sha256: string }
  >;
  familyCounts: Record<string, Record<CustodySplitName, number>>;
  sealedConfirmationDigest: string;
}

export interface SplitLeakageFinding {
  code:
    | "cluster_cross_split"
    | "template_cross_split"
    | "repo_cross_split"
    | "near_duplicate_cross_split"
    | "label_metadata_leak"
    | "insufficient_family_clusters";
  severity: "error" | "warning";
  splitA: CustodySplitName;
  splitB?: CustodySplitName;
  ids: string[];
  detail: string;
}

export interface SplitCustodyAuditResult {
  ok: boolean;
  commitment: CustodyCommitment;
  findings: SplitLeakageFinding[];
  errors: SplitLeakageFinding[];
  warnings: SplitLeakageFinding[];
}

const SPLIT_NAMES: readonly CustodySplitName[] = [
  "development",
  "calibration",
  "variance_pilot",
  "confirmation",
];

const SPLIT_ORDER: Record<CustodySplitName, number> = {
  development: 0,
  calibration: 1,
  variance_pilot: 2,
  confirmation: 3,
};

const DEFAULT_NEAR_DUPLICATE_THRESHOLD = 0.65;
const DEFAULT_MIN_CLUSTERS_PER_FAMILY = 6;

const LABEL_METADATA_KEYS = new Set([
  "expectedanswer",
  "expectedanswers",
  "expectedanswertext",
  "expectedresponse",
  "expectedaction",
  "expectedactions",
  "expectedkind",
  "gold",
  "goldlabel",
  "goldanswer",
  "goldstandard",
  "label",
  "labels",
  "labelanswer",
  "answerkey",
  "answerkeys",
  "answer",
  "groundtruth",
  "groundtruthanswer",
  "groundtruthlabel",
  "oracle",
  "oraclelabel",
  "oracleanswer",
]);

const SPLIT_KEY_NAMES = new Set([
  "split",
  "splitname",
  "splitid",
  "splitlabel",
  "splittag",
  "custody",
  "custodysplit",
]);

const SPLIT_TOKEN_PATTERN =
  /\b(?:development|dev|calibration|variance[_\s-]*pilot|confirmation|held[_\s-]*out)\b/i;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function splitRank(split: CustodySplitName): number {
  return SPLIT_ORDER[split] ?? SPLIT_NAMES.length;
}

function sortTasks(tasks: readonly CustodyTaskDescriptor[]): CustodyTaskDescriptor[] {
  return [...tasks].sort((a, b) => {
    const byId = compareStrings(a.opaqueId, b.opaqueId);
    if (byId !== 0) return byId;
    const bySplit = splitRank(a.split) - splitRank(b.split);
    if (bySplit !== 0) return bySplit;
    return compareStrings(canonicalJson(a), canonicalJson(b));
  });
}

function normalizeTaskForCommitment(task: CustodyTaskDescriptor): Record<string, unknown> {
  const documents = [...task.documents]
    .map((document) => ({
      id: document.id,
      text: document.text,
      ...(document.metadata !== undefined ? { metadata: document.metadata } : {}),
    }))
    .sort((a, b) => {
      const byId = compareStrings(a.id, b.id);
      if (byId !== 0) return byId;
      return compareStrings(a.text, b.text);
    });
  return {
    opaqueId: task.opaqueId,
    family: task.family,
    clusterId: task.clusterId,
    templateId: task.templateId,
    repositoryId: task.repositoryId,
    split: task.split,
    promptText: task.promptText,
    documents,
  };
}

function emptySplitCounts(): Record<CustodySplitName, number> {
  return {
    development: 0,
    calibration: 0,
    variance_pilot: 0,
    confirmation: 0,
  };
}

/**
 * Deterministic SHA-256 commitment to every split plus a sealed digest over
 * the held-out confirmation split. Task ordering in the input is irrelevant.
 */
export function buildSealedCommitment(
  tasks: readonly CustodyTaskDescriptor[],
): CustodyCommitment {
  const bySplit = new Map<CustodySplitName, CustodyTaskDescriptor[]>();
  for (const split of SPLIT_NAMES) bySplit.set(split, []);
  for (const task of tasks) {
    const bucket = bySplit.get(task.split);
    if (bucket) bucket.push(task);
  }

  const splitCommitments = {} as Record<
    CustodySplitName,
    { count: number; clusters: number; sha256: string }
  >;
  for (const split of SPLIT_NAMES) {
    const splitTasks = sortTasks(bySplit.get(split) ?? []);
    const clusters = new Set(splitTasks.map((task) => task.clusterId)).size;
    const sha256 = sha256Hex(
      canonicalJson({
        schema: P73_SPLIT_CUSTODY_SCHEMA,
        split,
        tasks: splitTasks.map((task) => normalizeTaskForCommitment(task)),
      }),
    );
    splitCommitments[split] = {
      count: splitTasks.length,
      clusters,
      sha256,
    };
  }

  const familyNames = [...new Set(tasks.map((task) => task.family))].sort(
    compareStrings,
  );
  const familyCounts: Record<string, Record<CustodySplitName, number>> = {};
  for (const family of familyNames) {
    familyCounts[family] = emptySplitCounts();
  }
  for (const task of tasks) {
    const counts = familyCounts[task.family];
    if (counts) counts[task.split] += 1;
  }

  const confirmationTasks = sortTasks(bySplit.get("confirmation") ?? []);
  const confirmation = splitCommitments.confirmation;
  const sealedConfirmationDigest = sha256Hex(
    canonicalJson({
      schema: P73_SPLIT_CUSTODY_SCHEMA,
      kind: "sealed_confirmation",
      split: "confirmation",
      count: confirmation.count,
      clusters: confirmation.clusters,
      sha256: confirmation.sha256,
      taskIds: confirmationTasks.map((task) => task.opaqueId).sort(compareStrings),
      clusterIds: [...new Set(confirmationTasks.map((task) => task.clusterId))].sort(
        compareStrings,
      ),
    }),
  );

  return {
    schema: P73_SPLIT_CUSTODY_SCHEMA,
    splitCommitments,
    familyCounts,
    sealedConfirmationDigest,
  };
}

function crossSplitFindings(
  tasks: readonly CustodyTaskDescriptor[],
  code: "cluster_cross_split" | "template_cross_split" | "repo_cross_split",
  field: "clusterId" | "templateId" | "repositoryId",
  label: string,
): SplitLeakageFinding[] {
  const byKey = new Map<string, Map<CustodySplitName, Set<string>>>();
  for (const task of sortTasks(tasks)) {
    const key = task[field];
    let bySplit = byKey.get(key);
    if (!bySplit) {
      bySplit = new Map();
      byKey.set(key, bySplit);
    }
    let ids = bySplit.get(task.split);
    if (!ids) {
      ids = new Set();
      bySplit.set(task.split, ids);
    }
    ids.add(task.opaqueId);
  }

  const findings: SplitLeakageFinding[] = [];
  for (const key of [...byKey.keys()].sort(compareStrings)) {
    const bySplit = byKey.get(key);
    if (!bySplit) continue;
    const splits = [...bySplit.keys()].sort(
      (a, b) => splitRank(a) - splitRank(b),
    );
    if (splits.length < 2) continue;
    for (let i = 0; i < splits.length; i += 1) {
      for (let j = i + 1; j < splits.length; j += 1) {
        const splitA = splits[i]!;
        const splitB = splits[j]!;
        const ids = [
          ...(bySplit.get(splitA) ?? []),
          ...(bySplit.get(splitB) ?? []),
        ].sort(compareStrings);
        findings.push({
          code,
          severity: "error",
          splitA,
          splitB,
          ids,
          detail: `${label} "${key}" appears in both ${splitA} and ${splitB} splits`,
        });
      }
    }
  }
  return findings;
}

function tokenize(text: string): string[] {
  const normalized = text.toLowerCase().normalize("NFKC");
  return normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function tokenFeatures(text: string): Set<string> {
  const tokens = tokenize(text);
  const features = new Set<string>();
  if (tokens.length === 0) return features;
  for (let i = 0; i < tokens.length; i += 1) {
    features.add(`1:${tokens[i]}`);
    if (i + 1 < tokens.length) {
      features.add(`2:${tokens[i]} ${tokens[i + 1]}`);
    }
  }
  return features;
}

function jaccardSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const smaller = left.size <= right.size ? left : right;
  const larger = left.size <= right.size ? right : left;
  let intersection = 0;
  for (const value of smaller) {
    if (larger.has(value)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

interface TextUnit {
  kind: string;
  shingles: Set<string>;
}

function textUnitsFor(task: CustodyTaskDescriptor): TextUnit[] {
  const units: TextUnit[] = [
    { kind: "prompt", shingles: tokenFeatures(task.promptText) },
  ];
  for (const document of task.documents) {
    units.push({
      kind: `document:${document.id}`,
      shingles: tokenFeatures(document.text),
    });
  }
  return units;
}

function nearDuplicateFindings(
  tasks: readonly CustodyTaskDescriptor[],
  threshold: number,
): SplitLeakageFinding[] {
  const bySplit = new Map<CustodySplitName, CustodyTaskDescriptor[]>();
  for (const split of SPLIT_NAMES) {
    bySplit.set(
      split,
      sortTasks(tasks.filter((task) => task.split === split)),
    );
  }
  const unitsById = new Map<CustodyTaskDescriptor, TextUnit[]>();
  for (const task of tasks) {
    unitsById.set(task, textUnitsFor(task));
  }
  const findings: SplitLeakageFinding[] = [];
  for (let i = 0; i < SPLIT_NAMES.length; i += 1) {
    for (let j = i + 1; j < SPLIT_NAMES.length; j += 1) {
      const splitA = SPLIT_NAMES[i]!;
      const splitB = SPLIT_NAMES[j]!;
      const tasksA = bySplit.get(splitA) ?? [];
      const tasksB = bySplit.get(splitB) ?? [];
      for (const taskA of tasksA) {
        const unitsA = unitsById.get(taskA) ?? [];
        for (const taskB of tasksB) {
          const unitsB = unitsById.get(taskB) ?? [];
          let bestSimilarity = 0;
          let bestKind = "";
          for (const unitA of unitsA) {
            for (const unitB of unitsB) {
              const similarity = jaccardSimilarity(
                unitA.shingles,
                unitB.shingles,
              );
              if (similarity > bestSimilarity) {
                bestSimilarity = similarity;
                bestKind = `${unitA.kind}/${unitB.kind}`;
              }
            }
          }
          if (bestSimilarity >= threshold && bestKind !== "") {
            findings.push({
              code: "near_duplicate_cross_split",
              severity: "error",
              splitA,
              splitB,
              ids: [taskA.opaqueId, taskB.opaqueId].sort(compareStrings),
              detail: `near-duplicate ${bestKind} text across ${splitA} and ${splitB} splits (Jaccard ${bestSimilarity.toFixed(3)} >= ${threshold})`,
            });
          }
        }
      }
    }
  }
  return findings;
}

function normalizeMetadataKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

function containsSplitToken(text: string): string | null {
  const match = SPLIT_TOKEN_PATTERN.exec(text);
  return match ? match[0] : null;
}

function inspectMetadataValue(
  value: unknown,
  keyPath: string,
  reasons: Set<string>,
): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    const token = containsSplitToken(value);
    if (token) {
      reasons.add(`metadata ${keyPath} contains split token "${token}"`);
    }
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      inspectMetadataValue(entry, `${keyPath}[${index}]`, reasons);
    });
    return;
  }
  if (typeof value === "object") {
    for (const [key, nested] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const normalized = normalizeMetadataKey(key);
      const nextPath = `${keyPath}.${key}`;
      if (LABEL_METADATA_KEYS.has(normalized)) {
        reasons.add(`metadata key "${nextPath}" is label-bearing`);
      }
      if (SPLIT_KEY_NAMES.has(normalized)) {
        reasons.add(`metadata key "${nextPath}" is split-identifying`);
      }
      const keyToken = containsSplitToken(key);
      if (keyToken) {
        reasons.add(
          `metadata key "${nextPath}" contains split token "${keyToken}"`,
        );
      }
      inspectMetadataValue(nested, nextPath, reasons);
    }
  }
}

function labelMetadataFindings(
  tasks: readonly CustodyTaskDescriptor[],
): SplitLeakageFinding[] {
  const findings: SplitLeakageFinding[] = [];
  for (const task of sortTasks(tasks)) {
    const reasons = new Set<string>();
    for (const document of [...task.documents].sort((a, b) => {
      const byId = compareStrings(a.id, b.id);
      return byId !== 0 ? byId : compareStrings(a.text, b.text);
    })) {
      const textToken = containsSplitToken(document.text);
      if (textToken) {
        reasons.add(
          `document ${document.id} text contains split token "${textToken}"`,
        );
      }
      if (document.metadata !== undefined) {
        inspectMetadataValue(
          document.metadata,
          `document:${document.id}`,
          reasons,
        );
      }
    }
    if (reasons.size > 0) {
      findings.push({
        code: "label_metadata_leak",
        severity: "error",
        splitA: task.split,
        ids: [task.opaqueId],
        detail: [...reasons].sort(compareStrings).join("; "),
      });
    }
  }
  return findings;
}

function insufficientFamilyClusterFindings(
  tasks: readonly CustodyTaskDescriptor[],
  minClustersPerFamily: number,
): SplitLeakageFinding[] {
  const byFamily = new Map<
    string,
    {
      clusters: Set<string>;
      splits: Set<CustodySplitName>;
      ids: Set<string>;
    }
  >();
  for (const task of tasks) {
    let entry = byFamily.get(task.family);
    if (!entry) {
      entry = { clusters: new Set(), splits: new Set(), ids: new Set() };
      byFamily.set(task.family, entry);
    }
    entry.clusters.add(task.clusterId);
    entry.splits.add(task.split);
    entry.ids.add(task.opaqueId);
  }
  const findings: SplitLeakageFinding[] = [];
  for (const family of [...byFamily.keys()].sort(compareStrings)) {
    const entry = byFamily.get(family);
    if (!entry) continue;
    if (entry.clusters.size >= minClustersPerFamily) continue;
    const splitA =
      [...entry.splits].sort((a, b) => splitRank(a) - splitRank(b))[0] ??
      "development";
    findings.push({
      code: "insufficient_family_clusters",
      severity: "error",
      splitA,
      ids: [...entry.ids].sort(compareStrings),
      detail: `family "${family}" has ${entry.clusters.size} independent cluster(s), fewer than required ${minClustersPerFamily}`,
    });
  }
  return findings;
}

/**
 * Audit split custody over opaque task descriptors: disjoint clusters,
 * templates and repositories, near-duplicate prompts/documents across splits,
 * label-bearing metadata leaks and minimum independent family clusters.
 */
export function auditSplitCustody(
  tasks: readonly CustodyTaskDescriptor[],
  options?: {
    nearDuplicateThreshold?: number;
    minClustersPerFamily?: number;
  },
): SplitCustodyAuditResult {
  const nearDuplicateThreshold =
    options?.nearDuplicateThreshold ?? DEFAULT_NEAR_DUPLICATE_THRESHOLD;
  const minClustersPerFamily =
    options?.minClustersPerFamily ?? DEFAULT_MIN_CLUSTERS_PER_FAMILY;

  const findings: SplitLeakageFinding[] = [
    ...crossSplitFindings(
      tasks,
      "cluster_cross_split",
      "clusterId",
      "cluster",
    ),
    ...crossSplitFindings(
      tasks,
      "template_cross_split",
      "templateId",
      "template",
    ),
    ...crossSplitFindings(
      tasks,
      "repo_cross_split",
      "repositoryId",
      "repository",
    ),
    ...nearDuplicateFindings(tasks, nearDuplicateThreshold),
    ...labelMetadataFindings(tasks),
    ...insufficientFamilyClusterFindings(tasks, minClustersPerFamily),
  ];

  const errors = findings.filter((finding) => finding.severity === "error");
  const warnings = findings.filter(
    (finding) => finding.severity === "warning",
  );

  return {
    ok: errors.length === 0,
    commitment: buildSealedCommitment(tasks),
    findings,
    errors,
    warnings,
  };
}
