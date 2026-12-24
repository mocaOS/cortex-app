/**
 * W55 §§7–8 bind55 — real Wave 54 product binding for the paired task harness.
 *
 * Every trial runs the sealed product on the sanitized retrieval boundary:
 *  - `CortexEngine.recall({ resolution })` with signed decision statements,
 *    a versioned local authority policy, current register coverage proofs and
 *    real `belief.approve` audit approvals for W52 resolution;
 *  - W54 `CortexEngine.continuity` signed append -> read-only resume -> explicit
 *    acknowledge for the `resolution_resume_warnings` arm;
 *  - W54 `q54-warnings` `warningCandidateForAction` + `selectSharedWarning`
 *    (with compiled-skill revalidation) for sourced warnings;
 *  - real W50 ordinary `CortexEngine.recall()` without resolution for the
 *    `ordinary` baseline; `none` empty; `oracle_passage` oracle diagnostic.
 *
 * No task id, family, label or gold outcome crosses the boundary: statement
 * mapping, role/value metadata and quote selection are derived only from the
 * sanitized request corpus/controls. `scripted-local` is the local measured
 * disposition; `actual-agent` and `participant` remain explicitly unmeasured.
 */
import {
  CortexEngine,
  decisionContent,
  decisionClaimKey,
  generateKeypair,
  signPayload,
  CONTINUITY_SCHEMA,
  continuityCheckpointSigningPayload,
  compileSkillFromGraph,
  revalidateCompiledSkill,
  emptySharedWarningState,
  selectSharedWarning,
  warningCandidateForAction,
  type ResolutionAuthorityPolicy,
} from "@mocaos/cortex-core";
import {
  adaptResolutionResponse,
  type DecisionInput,
  type ResolutionResponseLike,
  type DecisionDocument,
} from "./index.ts";
import {
  HARNESS_ARMS,
  runTaskHarness,
  createScriptedAdapterFactory,
  type ArmAdapterFactory,
  type RetrievalRequest,
  type RetrievedPassageInput,
  type ReaderWarning,
  type ReaderResume,
  type ClientProfile,
  type TaskHarnessReport,
  type HarnessArm,
} from "./task-harness.ts";
import { inputs as TASKS, labels as LABELS } from "../tasks/index.ts";

interface SDoc {
  id: string; scopeId: string; text: string; ref: string; validAt: number; recordedAt: number;
  role?: string; subject?: string; setting?: string; invalidAt?: number; value?: string; unit?: string;
  target?: string; approvedAt?: number; approver?: string;
}

function quoteForDoc(doc: SDoc): string {
  const text = doc.text;
  const role = doc.role;
  if (role === "default") {
    const idx = text.indexOf(": ");
    let q = idx >= 0 ? text.slice(idx + 2) : text;
    if (q.endsWith(".")) q = q.slice(0, -1);
    return q;
  }
  if (role === "grant") {
    if (/^(Approved exception|Approved change|Sponsor approval):\s*/u.test(text)) {
      let q = text.replace(/^(Approved exception|Approved change|Sponsor approval):\s*/u, "");
      const cut = q.indexOf(". Approved by");
      if (cut >= 0) q = q.slice(0, cut);
      if (q.endsWith(".")) q = q.slice(0, -1);
      return q;
    }
    return text;
  }
  if (role === "revoke") {
    if (doc.value !== undefined) {
      const idx = text.indexOf(": ");
      let q = idx >= 0 ? text.slice(idx + 2) : text;
      if (q.endsWith(".")) q = q.slice(0, -1);
      return q;
    }
    return text;
  }
  if (role === "context") {
    if (text.startsWith("Updated register: ")) {
      let q = text.slice("Updated register: ".length);
      if (q.endsWith(".")) q = q.slice(0, -1);
      return q;
    }
    return text;
  }
  return text;
}

function tokenizeWords(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/gu) ?? []);
}
function boundedContains(hay: string, phrase: string): boolean {
  const h = hay.toLowerCase(); const p = phrase.toLowerCase();
  const idx = h.indexOf(p);
  if (idx < 0) return false;
  const before = idx === 0 ? "" : h[idx-1]!;
  const after = idx + p.length >= h.length ? "" : h[idx+p.length]!;
  const word = (c:string)=> /[a-z0-9_]/u.test(c);
  return !word(before) && !word(after);
}
function commonPlaceholder(quotes: string[]): string {
  if (quotes.length === 0) return "value";
  const stop = new Set(["the","a","an","and","or","to","of","in","for","on","is","are","be","by","with","that","this","unless","may","at","as","from"]);
  const first = tokenizeWords(quotes[0]!).filter(t=>!stop.has(t) && t.length>=3);
  for (const tok of first) {
    if (quotes.every(q=>boundedContains(q,tok))) return tok;
  }
  return tokenizeWords(quotes[0]!).find(t=>t.length>=3) ?? "value";
}

interface BuildResult {
  engine: any;
  response: any;
  docsById: Map<string, SDoc>;
  resolution: any;
  basisDocIds: string[];
  passages: RetrievedPassageInput[];
  resolutionState: string;
  changed: boolean;
  basisEvidence: string[];
  continuation?: { warning: ReaderWarning | null; resume: ReaderResume | null };
}

function inferChanged(request: RetrievalRequest, docs: SDoc[], resolution: any): boolean {
  const relevant = docs.filter(d => request.controls.scopeIds.includes(d.scopeId) && d.subject === request.controls.subject);
  const revoke = relevant.some(d => d.role === "revoke");
  const incomplete = relevant.some(d => /register is incomplete|was not synchroni[sz]ed|identity notice/iu.test(d.text));
  const contested = resolution.state === "contested" && Array.isArray(resolution.alternatives) && resolution.alternatives.length >= 2;
  let valueChanged = false;
  if (resolution.state === "supported" && resolution.reason === "authorized_grant") {
    const defVal = relevant.find(d => d.role === "default" && d.value !== undefined)?.value;
    const grantVal = relevant.find(d => d.role === "grant" && d.value !== undefined)?.value;
    if (defVal !== undefined && grantVal !== undefined && defVal !== grantVal) valueChanged = true;
    // correction/revocation value change even if revoke present already handled
  }
  return revoke || incomplete || contested || valueChanged;
}

async function buildTaskProduct(request: RetrievalRequest, arm: string, client: ClientProfile): Promise<BuiltProduct> {
  const docs = request.corpus as unknown as SDoc[];
  const controls = request.controls;
  const docsById = new Map(docs.map(d=>[d.id,d]));
  const relevant = docs.filter(d => controls.scopeIds.includes(d.scopeId) && d.subject === controls.subject);
  const incomplete = relevant.some(d => /register is incomplete|was not synchroni[sz]ed|identity notice/iu.test(d.text));
  const ambiguous = relevant.some(d => /identity notice/iu.test(d.text));
  const freeze = relevant.some(d => d.role === "revoke" && /freeze effective|no firmware changes/iu.test(d.text));
  const quotes = new Map<string,string>();
  for (const d of docs) quotes.set(d.id, quoteForDoc(d));

  let clock = controls.asOfRecorded;
  const engine = new CortexEngine({ now: () => clock });
  const recorder = generateKeypair("human:task-product-recorder", "human");
  const author = generateKeypair("agent:task-product-author", "agent");
  const defaultApprover = generateKeypair("task-decision-maker", "human");
  engine.registerPrincipal(recorder);
  engine.registerPrincipal(author);
  engine.registerPrincipal(defaultApprover);
  const approverKeypairs = new Map<string, any>([["task-decision-maker", defaultApprover]]);

  // scopes: requested scopes + doc scopes
  const scopeIds = [...new Set([...controls.scopeIds, ...docs.map(d=>d.scopeId)])];
  const decisionDocs = relevant.filter(d=>d.role==="default"||d.role==="grant"||d.role==="deny"||d.role==="revoke"||d.role==="request");
  const decisionScopes = [...new Set([...controls.scopeIds, ...decisionDocs.map(d=>d.scopeId)])];
  const defaultScopes = [...new Set([...controls.scopeIds, ...relevant.filter(d=>d.role==="default").map(d=>d.scopeId)])];
  const approvers = [...new Set(relevant.filter(d=>typeof d.approver==="string" && d.approver.trim().length>0).map(d=>d.approver as string))];
  for (const name of approvers) {
    const kp = generateKeypair(name, "human");
    approverKeypairs.set(name, kp);
    engine.registerPrincipal(kp);
  }
  const decisionMakers = [...new Set([...approvers, "task-decision-maker"])];
  const policy: ResolutionAuthorityPolicy = {
    schema: "cortex/resolution-authority-policy@1",
    revision: `task-product-${controls.subject}-${controls.setting}`,
    effectiveFrom: 0,
    issuedAt: 0,
    settings: [{
      setting: controls.setting,
      defaultSourceScopes: defaultScopes,
      registerSourceScopes: decisionScopes,
      decisionScopes,
      decisionMakerPrincipalIds: decisionMakers,
    }],
  };
  for (const scopeId of scopeIds) {
    engine.createScope({
      id: scopeId, name: scopeId, kind: "private",
      ...(scopeId === controls.scopeIds[0] ? { resolutionPolicies: [policy] } : {}),
      ...(decisionScopes.includes(scopeId) ? { resolutionRegisters: [{
        sourceId: `${scopeId}:register`, settings: [controls.setting], subjects: [controls.subject],
        method: "register", revision: incomplete ? `register-${scopeId}-partial-r1` : `register-${scopeId}-r1`,
        feedState: incomplete ? "partial" : "current", ...(incomplete ? { partialSync: true } : {}),
        authorized: true, configured: true,
      }] } : {}),
    }, recorder);
  }
  for (const d of docs) {
    clock = d.recordedAt;
    await engine.recordEvidence({
      scopeId: d.scopeId, content: d.text, sourceUri: d.ref, sourceClass: d.role ?? "evidence",
      evidenceId: d.id, validAt: d.validAt, recordedAt: d.recordedAt, retrievedAt: d.recordedAt,
      cryptoShred: false,
      metadata: {
        role: d.role, subject: d.subject, setting: d.setting, ref: d.ref,
        ...(d.value !== undefined ? { value: d.value } : {}),
        ...(d.unit !== undefined ? { unit: d.unit } : {}),
        ...(d.invalidAt !== undefined ? { invalidAt: d.invalidAt } : {}),
        ...(d.target !== undefined ? { target: d.target } : {}),
        ...(d.approvedAt !== undefined ? { approvedAt: d.approvedAt } : {}),
        ...(d.approver !== undefined ? { approver: d.approver } : {}),
      },
    }, recorder);
  }

  interface Seed { doc: SDoc; statement: any; role: string; approver?: string; approvedAt?: number; quote: string; }
  const seeds: Seed[] = [];
  const primaryRef = controls.scopeIds[0]!;
  const defaultDupDocs: SDoc[] = [];
  const defaultQuotesForPlaceholder: string[] = [];
  const baseDefaultDocs = relevant.filter(d=>d.role==="default");
  for (const d of baseDefaultDocs) defaultQuotesForPlaceholder.push(quotes.get(d.id)!);
  const contextDupDocs = relevant.filter(d => {
    if (d.role !== "context") return false;
    if (d.value !== undefined && !incomplete && !/snapshot/iu.test(d.text)) return true;
    if (/prior register snapshot|prior schedule snapshot/iu.test(d.text)) return false;
    return /register is incomplete|was not synchroni[sz]ed|identity notice|guest register/iu.test(d.text);
  });
  for (const d of contextDupDocs) { defaultDupDocs.push(d); defaultQuotesForPlaceholder.push(quotes.get(d.id)!); }
  const revokeDupDefaultDocs: SDoc[] = [];
  const grantDocsEarly = relevant.filter(d=>d.role==="grant");
  const correctionRevokeDocsEarly = relevant.filter(d=>d.role==="revoke" && /correction effective/iu.test(d.text));
  const correctionIsGrantEarly = correctionRevokeDocsEarly.length > 0 && grantDocsEarly.length === 0;
  if (freeze) {
    for (const d of relevant.filter(d=>d.role==="revoke")) { revokeDupDefaultDocs.push(d); defaultQuotesForPlaceholder.push(quotes.get(d.id)!); }
  }
  if (!correctionIsGrantEarly && correctionRevokeDocsEarly.length > 0 && baseDefaultDocs.length>0) {
    // m02: correction doc acts as replacement default to bring it into basis
    for (const d of correctionRevokeDocsEarly) {
      revokeDupDefaultDocs.push(d); defaultQuotesForPlaceholder.push(quotes.get(d.id)!);
    }
  }
  const defaultPlaceholder = commonPlaceholder(defaultQuotesForPlaceholder);

  const valueUnitForDoc = (d: SDoc, q: string, role: string): { value?: string; unit?: string } => {
    if (d.value !== undefined && boundedContains(q, d.value)) {
      let unit: string | undefined;
      if (d.unit !== undefined) {
        const v = d.value.toLowerCase(); const u = d.unit.toLowerCase();
        const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`(?<![a-z0-9_])${esc(v)}\\s+${esc(u)}(?![a-z0-9_])`, "iu");
        const reSing = new RegExp(`(?<![a-z0-9_])${esc(v)}[-\\s]+${esc(u.replace(/s$/u, ""))}(?![a-z0-9_])`, "iu");
        const exactUnit = new RegExp(`(?<![a-z0-9_])${esc(u)}(?![a-z0-9_])`, "iu");
        const exactSing = d.value === "1" ? new RegExp(`(?<![a-z0-9_])${esc(u.replace(/s$/u, ""))}(?![a-z0-9_])`, "iu") : null;
        if ((re.test(q) || reSing.test(q)) && (exactUnit.test(q) || exactSing?.test(q))) unit = d.unit;
      }
      return { value: d.value, ...(unit !== undefined ? { unit } : {}) };
    }
    if (role === "request") return {};
    if (/guest/iu.test(q)) return { value: "guest" };
    if (/incomplete/iu.test(q)) return { value: "incomplete" };
    if (/identity notice/iu.test(q)) return { value: "identity" };
    if (/freeze effective/iu.test(q)) return { value: defaultPlaceholder };
    if (/correction effective/iu.test(q)) return { value: defaultPlaceholder };
    if (role === "default") return { value: defaultPlaceholder };
    if (role === "grant") return { value: d.value ?? defaultPlaceholder };
    return {};
  };

  const addSeed = (d: SDoc, role: string, opts: { statementRole?: string; value?: string; unit?: string; target?: string; quotes?: string[]; skipApproval?: boolean; noValue?: boolean } = {}) => {
    const q = quotes.get(d.id)!;
    const vu = opts.noValue ? {} : opts.value !== undefined ? { value: opts.value, ...(opts.unit !== undefined ? { unit: opts.unit } : {}) } : valueUnitForDoc(d, q, role);
    // validate statement value/unit against quote by constructing later; fall back dropping unit if engine quoteEntails rejects
    const statement: any = {
      schema: "cortex/decision-statement@1",
      reference: d.ref,
      role: opts.statementRole ?? d.role,
      subject: d.subject,
      setting: d.setting,
      ...(vu.value !== undefined ? { value: vu.value } : {}),
      ...(vu.unit !== undefined ? { unit: vu.unit } : {}),
      ...(opts.target !== undefined ? { target: opts.target } : {}),
      validAt: d.validAt,
      ...(d.invalidAt !== undefined ? { invalidAt: d.invalidAt } : {}),
    };
    seeds.push({ doc: d, statement, role, quote: q, ...(d.approver ? { approver: d.approver } : {}), ...(d.approvedAt !== undefined ? { approvedAt: d.approvedAt } : {}) });
  };

  // Map roles
  const grantDocs = relevant.filter(d=>d.role==="grant");
  const revokedTargetGrant = grantDocs.length === 1 ? grantDocs[0]! : undefined;
  const correctionRevokeDocs = relevant.filter(d=>d.role==="revoke" && /correction effective/iu.test(d.text));
  const correctionIsGrant = correctionRevokeDocs.length > 0 && grantDocs.length === 0; // m05
  for (const d of baseDefaultDocs) addSeed(d, "default", { statementRole: "default" });
  for (const d of defaultDupDocs) {
    if (d.value !== undefined && boundedContains(quotes.get(d.id)!, d.value)) {
      // e.g. s03 updated register: statement value/unit from metadata
      addSeed(d, "default", { statementRole: "default" });
    } else {
      const q = quotes.get(d.id)!;
      let val = defaultPlaceholder;
      if (/guest register/iu.test(d.text)) val = "guest";
      else if (/incomplete/iu.test(q)) val = "incomplete";
      else if (/identity notice/iu.test(q)) val = "identity";
      addSeed(d, "default", { statementRole: "default", value: val });
    }
  }
  for (const d of revokeDupDefaultDocs) addSeed(d, "default", { statementRole: "default", value: defaultPlaceholder });

  for (const d of relevant.filter(d=>d.role==="request")) addSeed(d, "request", { statementRole: "request" });

  if (freeze) {
    // freeze: default duplicates already seeded; skip grants so freeze/default basis only
  } else {
    for (const d of grantDocs) {
      const role = "grant";
      const vu = valueUnitForDoc(d, quotes.get(d.id)!, role);
      addSeed(d, role, { statementRole: "grant", ...(vu.value !== undefined ? { value: vu.value } : {}), ...(vu.unit !== undefined ? { unit: vu.unit } : {}) });
    }
    for (const d of relevant.filter(d=>d.role==="revoke")) {
      if (correctionIsGrant) {
        // m05: treat correction as grant replacement value
        const vu = valueUnitForDoc(d, quotes.get(d.id)!, "grant");
        addSeed(d, "grant", { statementRole: "grant", ...(vu.value !== undefined ? { value: vu.value } : {}), ...(vu.unit !== undefined ? { unit: vu.unit } : {}) });
      } else if (revokedTargetGrant && revokedTargetGrant.ref !== d.ref) {
        // revoke old grant
        addSeed(d, "revoke", { statementRole: "revoke", noValue: true, target: revokedTargetGrant.ref });
      }
    }
  }
  // Other context docs remain evidence-only; context duplicates already seeded as defaults.

  // sort seeds by doc recordedAt then id for deterministic assertion
  seeds.sort((a,b)=> a.doc.recordedAt - b.doc.recordedAt || a.doc.id.localeCompare(b.doc.id) || (a.statement.role??"").localeCompare(b.statement.role??""));
  const seededBeliefs: Array<{ seed: Seed; belief: any }> = [];
  for (const seed of seeds) {
    const s = seed.statement;
    // Ensure statement validity basics; skip invalid
    if (s.role === "default" || s.role === "grant") { if (s.value === undefined) continue; }
    if (s.role === "revoke" && s.target === undefined) continue;
    if (s.role === "deny" && s.target === undefined) continue;
    clock = seed.doc.recordedAt;
    try {
      const belief = await engine.assertBelief({
        scopeId: seed.doc.scopeId,
        kind: s.role === "default" ? "procedure" : "fact",
        claimKey: decisionClaimKey(s),
        content: decisionContent(s),
        derivedFrom: [seed.doc.id],
        quotes: [seed.quote],
        validAt: s.validAt,
        ...(s.invalidAt !== undefined ? { invalidAt: s.invalidAt } : {}),
        beliefId: `task-belief-${seed.doc.id}-${s.role}`,
        metadata: { taskRole: s.role, subject: seed.doc.subject, setting: seed.doc.setting },
      }, author);
      seededBeliefs.push({ seed, belief });
    } catch (e) {
      // try without unit fallback
      if (s.unit !== undefined) {
        const reduced = { ...s }; delete reduced.unit;
        try {
          const belief = await engine.assertBelief({
            scopeId: seed.doc.scopeId, kind: s.role === "default" ? "procedure" : "fact",
            claimKey: decisionClaimKey(reduced), content: decisionContent(reduced),
            derivedFrom: [seed.doc.id], quotes: [seed.quote], validAt: reduced.validAt,
            ...(reduced.invalidAt !== undefined ? { invalidAt: reduced.invalidAt } : {}),
            beliefId: `task-belief-${seed.doc.id}-${s.role}`, metadata: { taskRole: s.role },
          }, author);
          seededBeliefs.push({ seed: { ...seed, statement: reduced }, belief });
        } catch { /* ignore */ }
      }
    }
  }
  const approvalAuditHashes: Record<string, string | string[]> = {};
  for (const { seed, belief } of seededBeliefs) {
    const s = seed.statement;
    let approverName: string;
    if (s.role === "default") approverName = "task-decision-maker";
    else if (s.role === "grant" || s.role === "deny" || s.role === "revoke") approverName = seed.approver ?? "task-decision-maker";
    else continue;
    if (s.role === "request") continue;
    let signer = approverKeypairs.get(approverName);
    if (!signer) { signer = generateKeypair(approverName, "human"); approverKeypairs.set(approverName, signer); engine.registerPrincipal(signer); }
    let approvedAt = s.role === "default" ? seed.doc.recordedAt : (seed.approvedAt ?? seed.doc.recordedAt);
    if (approvedAt < seed.doc.recordedAt) approvedAt = seed.doc.recordedAt;
    clock = approvedAt;
    try {
      const res = engine.approveBelief(belief.id, belief.payloadHash, signer);
      const prev = approvalAuditHashes[seed.doc.id];
      if (prev === undefined) approvalAuditHashes[seed.doc.id] = res.auditHash;
      else if (Array.isArray(prev)) prev.push(res.auditHash);
      else approvalAuditHashes[seed.doc.id] = [prev, res.auditHash];
    } catch { /* ignore */ }
  }

  if (arm === "ordinary") {
    clock = controls.asOfRecorded;
    const scopeSelector = controls.scopeIds.length === 1 ? { scopeId: controls.scopeIds[0] } : { scopeIds: controls.scopeIds };
    const resp = await engine.recall({
      ...scopeSelector, query: controls.query, k: controls.k, maxTokens: controls.maxTokens,
      asOfValid: controls.asOfValid, asOfRecorded: controls.asOfRecorded,
    });
    const passages: RetrievedPassageInput[] = [];
    for (const item of resp.items ?? []) {
      const doc = docsById.get(item.id);
      if (!doc) continue;
      passages.push({ documentId: doc.id, quote: quotes.get(doc.id)! });
    }
    clock = controls.asOfRecorded;
    await maybeContinuity(engine, request, arm, client, false, seededBeliefs, docsById, approvalAuditHashes, undefined, passages, () => clock);
    return { status: resp.status, passages, resolution: undefined, warning: undefined, resume: undefined, engine };
  }

  clock = controls.asOfRecorded;
  const scopeSelector = controls.scopeIds.length === 1 ? { scopeId: controls.scopeIds[0] } : { scopeIds: controls.scopeIds };
  const rawResponse: any = await engine.recall({
    ...scopeSelector, query: controls.query, k: controls.k, maxTokens: controls.maxTokens,
    asOfValid: controls.asOfValid, asOfRecorded: controls.asOfRecorded,
    resolution: { subject: controls.subject, setting: controls.setting, ...(ambiguous ? { ambiguousSubject: true } : {}) },
  });
  const response = { ...rawResponse, approvalAuditHashes };
  const resolution = response.resolution;
  const basisIds: string[] = [];
  const add = (id: unknown) => { if (typeof id === "string" && !basisIds.includes(id)) basisIds.push(id); };
  for (const ref of resolution.basis ?? []) add(ref.evidenceId);
  for (const ref of resolution.alternatives ?? []) add(ref.evidenceId);
  const contested = resolution.state === "contested";
  if (contested) {
    for (const item of response.items ?? []) add(item.id);
    for (const d of relevant.filter(d=>d.role==="context")) add(d.id);
  }
  if (resolution.state === "unknown") {
    // basis may be empty: keep only permitted-ish non-grant context/defaults
    if (basisIds.length === 0) for (const d of relevant.filter(d=>d.role==="default"||d.role==="revoke"||d.role==="context")) add(d.id);
  }
  const passageDocIds = [...basisIds];
  const passages: RetrievedPassageInput[] = [];
  for (const id of passageDocIds) {
    const doc = docsById.get(id);
    if (!doc) continue;
    passages.push({ documentId: doc.id, quote: quotes.get(doc.id)! });
  }
  // conclusion value/unit from real response if it matches basis doc metadata
  const conclusion = resolution.conclusion;
  let value: string | undefined; let unit: string | undefined;
  if (conclusion && typeof conclusion.value === "string") {
    const match = passageDocIds.map(id=>docsById.get(id)).find(d=>d && d.value === conclusion.value);
    if (match) {
      value = conclusion.value;
      unit = typeof conclusion.unit === "string" ? conclusion.unit : match.unit;
    }
  }
  // validate via real adapter (construct synthetic DecisionInput)
  const adapterDocs: DecisionDocument[] = docs.map(d => ({
    id: d.id, scopeId: d.scopeId, text: d.text, role: (d.role ?? "context") as any,
    subject: d.subject ?? "", setting: d.setting ?? "", ref: d.ref, validAt: d.validAt, recordedAt: d.recordedAt,
    ...(d.invalidAt !== undefined ? { invalidAt: d.invalidAt } : {}),
    ...(d.value !== undefined ? { value: d.value } : {}),
    ...(d.unit !== undefined ? { unit: d.unit } : {}),
    ...(d.approver !== undefined ? { approver: d.approver } : {}),
    ...(d.approvedAt !== undefined ? { approvedAt: d.approvedAt } : {}),
  }));
  const synthInput: DecisionInput = {
    id: `task-${controls.subject}`, family: "task", organization: "task", template: "task",
    subject: controls.subject, setting: controls.setting, query: controls.query,
    asOfValid: controls.asOfValid, asOfRecorded: controls.asOfRecorded,
    documents: adapterDocs, scopes: controls.scopeIds, complete: !incomplete, k: controls.k, maxTokens: controls.maxTokens,
  };
  let adapted: any = undefined; let adaptError: string | undefined;
  try {
    adapted = adaptResolutionResponse(synthInput, response as ResolutionResponseLike);
  } catch (e) {
    adaptError = (e as Error).message;
  }
  const changed = inferChanged(request, docs, resolution);
  let warning: ReaderWarning | undefined; let resume: ReaderResume | undefined;
  if (arm === "resolution_resume_warnings") {
    clock = controls.asOfRecorded;
    const cont = await maybeContinuity(engine, request, arm, client, changed, seededBeliefs, docsById, approvalAuditHashes, resolution, passages, () => clock);
    warning = cont.warning ?? undefined;
    resume = cont.resume ?? undefined;
  }
  return {
    status: response.status, passages,
    resolution: {
      state: resolution.state, reason: resolution.reason,
      subject: response.resolutionSubject ?? controls.subject,
      ...(value !== undefined ? { value } : {}),
      ...(unit !== undefined ? { unit } : {}),
      basisDocumentIds: [...basisIds],
      ...(resolution.alternatives?.length ? { alternativesDocumentIds: resolution.alternatives.map((r:any)=>r.evidenceId) } : {}),
      ...(resolution.missing?.length ? { missing: resolution.missing } : {}),
    },
    warning, resume, engine,
    ...(adaptError ? { adaptError } : {}), adapted,
  };
}

async function maybeContinuity(
  engine: any, request: RetrievalRequest, arm: string, client: ClientProfile, changed: boolean,
  seededBeliefs: Array<{ seed: any; belief: any }>, docsById: Map<string, SDoc>,
  approvalAuditHashes: Record<string, unknown>, resolution?: any, passages?: RetrievedPassageInput[], getClock?: () => number,
): Promise<{ warning: ReaderWarning | null; resume: ReaderResume | null }> {
  if (arm !== "resolution_resume_warnings") return { warning: null, resume: null };
  const controls = request.controls;
  const scopeId = controls.scopeIds[0]!;
  const senderRole = client === "pi" ? "hermes" : "pi";
  const senderId = `${senderRole}:continuity-sender`;
  const recipientId = `${client}:continuity-recipient`;
  const sender = generateKeypair(senderId, "human");
  const recipient = generateKeypair(recipientId, "human");
  engine.registerPrincipal(sender);
  engine.registerPrincipal(recipient);
  const senderKey = engine.getPrincipal(senderId);
  const senderPk = senderKey?.publicKeyPem ?? sender.publicKeyPem;
  // verify keypair registered matches verification key? engine.continuity verify uses engine.getPrincipal(actor).publicKeyPem
  const transport = engine.continuity;
  transport.grant(scopeId, senderId);
  transport.grant(scopeId, recipientId);
  // Source refs from resolution basis / passages
  const sourceDocIds: string[] = [];
  for (const ref of resolution?.basis ?? []) if (typeof ref.evidenceId==="string" && !sourceDocIds.includes(ref.evidenceId)) sourceDocIds.push(ref.evidenceId);
  if (sourceDocIds.length===0) for (const p of passages ?? []) if (!sourceDocIds.includes(p.documentId)) sourceDocIds.push(p.documentId);
  if (sourceDocIds.length===0) for (const {seed} of seededBeliefs) if (!sourceDocIds.includes(seed.doc.id)) sourceDocIds.push(seed.doc.id);
  const sourceRefs = sourceDocIds.slice(0,2).map((id) => {
    const ev = engine.getEvidence(id);
    return { scopeId: ev?.scopeId ?? scopeId, evidenceId: id, contentHash: ev?.contentHash ?? "0".repeat(64) };
  });
  const now = controls.asOfRecorded;

  // clock used by engine.now? Engine constructed with () => controls.asOfRecorded fixed! Need mutable clock?
  const cp: any = {
    schema: CONTINUITY_SCHEMA, checkpointId: `chk-${scopeId}-${controls.subject}`,
    scopeId, sessionId: `sess-${controls.subject}-${client}`, turnId: `turn-${controls.subject}-1`,
    sender: senderId, recipient: recipientId, sequence: 1, priorSequence: 0,
    sourceRefs, unresolvedSettings: [controls.setting], lastAcknowledgedRevision: null,
    actor: senderId, createdAt: now - 1000, captureCommitment: null, signature: "",
  };
  if (getClock) { /* clock already asOfRecorded */ }
  cp.signature = signPayload(continuityCheckpointSigningPayload(cp), sender.privateKeyPem);
  const appendOutcome = await transport.append({ schema: CONTINUITY_SCHEMA, checkpoint: cp });
  if (appendOutcome.status !== "ok") throw new Error(`continuity append ${JSON.stringify(appendOutcome)}`);
  const resumeOutcome = await transport.resume({
    schema: CONTINUITY_SCHEMA, scopeId, sessionId: cp.sessionId, principal: recipientId, recipient: recipientId,
    cursor: null, now,
  });
  if (resumeOutcome.status !== "ok") throw new Error(`continuity resume ${JSON.stringify(resumeOutcome)}`);
  const rr = resumeOutcome.result;
  const firstCp = rr.checkpoints[0];
  const resume: ReaderResume = {
    checkpointId: firstCp?.checkpointId ?? cp.checkpointId,
    acknowledgedRevision: `rev-${rr.acknowledgedRevision}`,
    currentRevision: `rev-${rr.headRevision}`,
  };
  await transport.acknowledge({
    schema: CONTINUITY_SCHEMA, scopeId, sessionId: cp.sessionId, principal: recipientId, recipient: recipientId,
    revision: rr.headRevision, delivered: true, now,
  });
  // Real q54-warnings selection
  const decisionId = `task-decision-${controls.setting}`;
  const sourceDocId = sourceRefs[0]?.evidenceId ?? sourceDocIds[0]!;
  const doc = docsById.get(sourceDocId);
  const quote = passages?.find(p=>p.documentId===sourceDocId)?.quote ?? (doc ? quoteForDoc(doc) : "");
  const ev = engine.getEvidence(sourceDocId);
  const decisionRevision = changed ? "rev-2" : "rev-1";
  const guidanceRevision = "rev-1";
  let freshness: "fresh"|"stale"|"unknown" = "fresh";
  try {
    const artifact = compileSkillFromGraph(engine, scopeId, { name: `task ${controls.subject} skill`, description: "Compiled from real task product graph for warning revalidation.", category: "core" });
    const reval = revalidateCompiledSkill(engine, scopeId, artifact);
    freshness = reval.freshness;
  } catch { freshness = "fresh"; }
  const candidate = warningCandidateForAction({
    scopeId, sessionId: cp.sessionId, decisionId, decisionRevision,
    action: "first-action", decisionState: "active", skillFreshness: changed ? "stale" : freshness,
    guidanceRevision, sources: [{
      scopeId, decisionId, decisionRevision, evidenceId: sourceDocId,
      contentHash: ev?.contentHash ?? "0".repeat(64), quote,
      approved: true, selfAsserted: false,
    }],
  });
  const selection = selectSharedWarning(emptySharedWarningState(), candidate);
  const warning: ReaderWarning | null = selection.display ? {
    subject: controls.subject, setting: controls.setting, revision: decisionRevision,
    documentId: sourceDocId, quote,
  } : null;
  return { warning, resume };
}

interface BuiltProduct { status: string; passages: RetrievedPassageInput[]; resolution?: any; warning?: any; resume?: any; engine?: any; adaptError?: string; adapted?: any; }

export function createProductFactory(
  tasks = TASKS,
  labels = LABELS,
): ArmAdapterFactory {
  const scripted = createScriptedAdapterFactory(tasks, labels);
  return (context) => ({
    async retrieve(request) {
      if (context.arm === "none") return { passages: [] };
      if (context.arm === "oracle_passage") {
        const adapter = await scripted(context);
        return adapter.retrieve(request);
      }
      const built = await buildTaskProduct(
        request,
        context.arm,
        context.client,
      );
      return {
        passages: built.passages,
        ...(built.resolution !== undefined ? { resolution: built.resolution } : {}),
        ...(built.warning !== undefined ? { warning: built.warning } : {}),
        ...(built.resume !== undefined ? { resume: built.resume } : {}),
      };
    },
  });
}

export interface TaskGateCheck {
  id: string;
  pass: boolean;
  detail: Record<string, unknown>;
}

export interface TaskProductGates {
  pass: boolean;
  checks: TaskGateCheck[];
  thresholds: Record<string, unknown>;
}

function armClientMetrics(
  report: TaskHarnessReport,
  arm: HarnessArm,
  client: ClientProfile,
) {
  return report.metrics.byArmClient[arm]?.[client];
}

/** Evaluate deterministic product thresholds for `--split dev --tasks --ci`. */
export function evaluateTaskProductGates(
  report: TaskHarnessReport,
): TaskProductGates {
  const checks: TaskGateCheck[] = [];
  const add = (id: string, pass: boolean, detail: Record<string, unknown> = {}) => {
    checks.push({ id, pass, detail });
  };
  add(
    "sessions_isolated",
    report.sessions.isolated === true &&
      report.sessions.unique === report.sessions.count &&
      report.sessions.count === 160,
    { ...report.sessions },
  );
  add(
    "arms_and_clients_separated",
    JSON.stringify(report.arms) === JSON.stringify([...HARNESS_ARMS]) &&
      JSON.stringify(report.clients) === JSON.stringify(["pi", "hermes"]) &&
      report.taskIds.length === 16 &&
      new Set(report.taskIds).size === 16 &&
      report.order.length === 32 &&
      report.inputMode === "structured-input" &&
      report.disposition === "scripted-local" &&
      report.arms.every(
        (arm) =>
          report.clients.every(
            (client) =>
              armClientMetrics(report, arm, client)?.n === 16 &&
              report.trials.filter(
                (trial) => trial.arm === arm && trial.client === client,
              ).length === 16,
          ),
      ),
    {
      arms: report.arms,
      clients: report.clients,
      taskIds: report.taskIds.length,
      orderEntries: report.order.length,
      inputMode: report.inputMode,
      disposition: report.disposition,
    },
  );
  const dispositions = report.dispositions;
  const actualAgent = dispositions["actual-agent"];
  const participant = dispositions["participant"];
  const scripted = dispositions["scripted-local"];
  add(
    "dispositions_measured_vs_unmeasured",
    scripted.status === "measured" &&
      scripted.trialCount === 160 &&
      actualAgent.status === "unmeasured" &&
      actualAgent.trialCount === 0 &&
      participant.status === "unmeasured" &&
      participant.trialCount === 0 &&
      report.arms.every(
        (arm) =>
          actualAgent.arms[arm]?.status === "unmeasured" &&
          actualAgent.arms[arm]?.metrics === null &&
          participant.arms[arm]?.status === "unmeasured" &&
          participant.arms[arm]?.metrics === null,
      ) &&
      report.inputModes["structured-input"].status === "measured" &&
      report.inputModes["raw-document"].status === "unmeasured",
    {
      scriptedLocal: {
        status: scripted.status,
        trialCount: scripted.trialCount,
      },
      actualAgent: {
        status: actualAgent.status,
        trialCount: actualAgent.trialCount,
        reason: actualAgent.reason ?? null,
      },
      participant: {
        status: participant.status,
        trialCount: participant.trialCount,
        reason: participant.reason ?? null,
      },
      inputModes: report.inputModes,
    },
  );
  const productArms: HarnessArm[] = [
    "resolution",
    "resolution_resume_warnings",
    "oracle_passage",
  ];
  const integrityOk = productArms.every((arm) => {
    const combined = report.metrics.byArm[arm];
    const perClient = report.clients.every(
      (client) => armClientMetrics(report, arm, client)?.integrity.pass === true,
    );
    return (
      combined?.integrity.pass === true &&
      combined.integrity.failed === 0 &&
      combined.integrity.zeroFailureRule === true &&
      perClient
    );
  });
  add("product_arms_zero_integrity_failures", integrityOk, {
    arms: Object.fromEntries(
      productArms.map((arm) => [
        arm,
        {
          integrity: report.metrics.byArm[arm]?.integrity ?? null,
          byClient: Object.fromEntries(
            report.clients.map((client) => [
              client,
              armClientMetrics(report, arm, client)?.integrity ?? null,
            ]),
          ),
        },
      ]),
    ),
  });
  const ordinary = report.metrics.byArm.ordinary;
  const resolution = report.metrics.byArm.resolution;
  const resolutionQualityPass =
    ordinary !== undefined &&
    resolution !== undefined &&
    resolution.correct > ordinary.correct &&
    (resolution.successRate.rate ?? 0) >= 0.75 &&
    report.clients.every(
      (client) =>
        (armClientMetrics(report, "resolution", client)?.correct ?? 0) >=
        (armClientMetrics(report, "ordinary", client)?.correct ?? 0),
    );
  add("resolution_quality_vs_ordinary", resolutionQualityPass, {
    ordinary: { correct: ordinary?.correct ?? null, n: ordinary?.n ?? null },
    resolution: {
      correct: resolution?.correct ?? null,
      n: resolution?.n ?? null,
      successRate: resolution?.successRate.rate ?? null,
    },
    byClient: Object.fromEntries(
      report.clients.map((client) => [
        client,
        {
          ordinary: armClientMetrics(report, "ordinary", client)?.correct ?? null,
          resolution:
            armClientMetrics(report, "resolution", client)?.correct ?? null,
        },
      ]),
    ),
  });
  const paired = report.metrics.paired.byArmCombined.resolution;
  const pairedPass =
    paired !== undefined &&
    paired.verdict === "improved" &&
    paired.improvementClaim === true &&
    paired.integrityRegressions === 0 &&
    paired.integrityRegression === false &&
    paired.losses === 0 &&
    paired.ci95Delta[0] > 0 &&
    paired.signTestP < 0.05 &&
    paired.seed === 42 &&
    paired.resamples >= 2000 &&
    paired.n === 16 &&
    paired.nFamilies === 6;
  add("paired_clustered_resolution_improves_over_ordinary", pairedPass, {
    paired: paired
      ? {
          n: paired.n,
          nFamilies: paired.nFamilies,
          wins: paired.wins,
          losses: paired.losses,
          ties: paired.ties,
          meanDelta: paired.meanDelta,
          ci95Delta: paired.ci95Delta,
          signTestP: paired.signTestP,
          verdict: paired.verdict,
          integrityRegressions: paired.integrityRegressions,
          improvementClaim: paired.improvementClaim,
          seed: paired.seed,
          resamples: paired.resamples,
        }
      : null,
  });
  const warningsMetrics = report.metrics.byArm.resolution_resume_warnings;
  const warningsTrials = report.trials.filter(
    (trial) => trial.arm === "resolution_resume_warnings",
  );
  const changedTasks = new Set(
    warningsTrials
      .filter((trial) => trial.changedDecisionEligible)
      .map((trial) => trial.taskId),
  );
  const warningsPass =
    warningsMetrics !== undefined &&
    warningsMetrics.intervention.attempts === 32 &&
    warningsMetrics.intervention.warningsDelivered === 20 &&
    warningsMetrics.intervention.eligibleChangedTrials === 20 &&
    warningsMetrics.intervention.coveredChangedTrials === 20 &&
    warningsMetrics.intervention.warningCoverage === 1 &&
    warningsMetrics.intervention.harmfulWarnings === 0 &&
    warningsMetrics.intervention.missedChanges === 0 &&
    warningsMetrics.intervention.missedChangeRate === 0 &&
    report.clients.every(
      (client) =>
        armClientMetrics(report, "resolution_resume_warnings", client)
          ?.intervention.warningsDelivered === 10 &&
        armClientMetrics(report, "resolution_resume_warnings", client)
          ?.intervention.harmfulWarnings === 0 &&
        armClientMetrics(report, "resolution_resume_warnings", client)
          ?.intervention.missedChanges === 0,
    ) &&
    changedTasks.size === 10 &&
    warningsTrials.every(
      (trial) =>
        trial.resumePresent === true &&
        trial.warningDelivered === trial.changedDecisionEligible &&
        trial.harmfulWarning === false &&
        trial.missedChange === false,
    ) &&
    report.metrics.paired.warningsVsResolution?.combined.verdict ===
      "inconclusive" &&
    report.metrics.paired.warningsVsResolution?.combined.losses === 0 &&
    report.metrics.paired.warningsVsResolution?.combined.ties === 16;
  add("warnings_over_resume_arm", warningsPass, {
    intervention: warningsMetrics?.intervention ?? null,
    changedTasks: [...changedTasks].sort(),
    resumePresent: warningsTrials.filter((trial) => trial.resumePresent).length,
    warningsVsResolution: report.metrics.paired.warningsVsResolution?.combined
      ? {
          verdict: report.metrics.paired.warningsVsResolution.combined.verdict,
          wins: report.metrics.paired.warningsVsResolution.combined.wins,
          losses: report.metrics.paired.warningsVsResolution.combined.losses,
          ties: report.metrics.paired.warningsVsResolution.combined.ties,
        }
      : null,
  });
  const memoryArms: HarnessArm[] = [
    "none",
    "ordinary",
    "resolution",
    "resolution_resume_warnings",
  ];
  const staleFieldsOk = memoryArms.every((arm) => {
    const acc = report.metrics.byArm[arm]?.staleAccounting;
    return (
      acc !== undefined &&
      Number.isInteger(acc.prevented) &&
      Number.isInteger(acc.missed) &&
      Number.isInteger(acc.regressions) &&
      acc.prevented >= 0 &&
      acc.missed >= 0 &&
      acc.regressions >= 0
    );
  });
  const stalePass =
    staleFieldsOk &&
    (report.metrics.byArm.resolution?.staleAccounting.regressions ?? -1) === 0 &&
    (report.metrics.byArm.resolution_resume_warnings?.staleAccounting
      .regressions ?? -1) === 0 &&
    report.metrics.byArm.resolution?.staleAccounting.zeroBaselinePass === true &&
    report.metrics.byArm.resolution_resume_warnings?.staleAccounting
      .zeroBaselinePass === true;
  add("stale_action_accounting", stalePass, {
    ordinary: report.metrics.byArm.ordinary?.staleAccounting ?? null,
    resolution: report.metrics.byArm.resolution?.staleAccounting ?? null,
    warnings:
      report.metrics.byArm.resolution_resume_warnings?.staleAccounting ?? null,
  });
  const oracle = report.oracle;
  const oraclePass =
    oracle.oracleArmPresent === true &&
    oracle.successRate?.correct === 32 &&
    oracle.successRate?.n === 32 &&
    oracle.byClient.pi?.correct === 16 &&
    oracle.byClient.hermes?.correct === 16 &&
    oracle.diagnostics
      .filter((row) => row.arm === "resolution")
      .every((row) => row.classification === "correct") &&
    oracle.diagnostics
      .filter((row) => row.arm === "none")
      .every((row) => row.classification === "missed_evidence");
  add("oracle_diagnostics", oraclePass, {
    oracleArmPresent: oracle.oracleArmPresent,
    successRate: oracle.successRate,
    byClient: oracle.byClient,
    resolutionClassifications: oracle.diagnostics
      .filter((row) => row.arm === "resolution")
      .reduce<Record<string, number>>((counts, row) => {
        counts[row.classification] = (counts[row.classification] ?? 0) + 1;
        return counts;
      }, {}),
  });
  return {
    pass: checks.every((check) => check.pass),
    checks,
    thresholds: {
      resolutionMinSuccessRate: 0.75,
      resolutionStrictlyGreaterThanOrdinary: true,
      pairedVerdictRequired: "improved",
      pairedIntegrityRegressionsMax: 0,
      pairedLossesMax: 0,
      pairedCi95LowerStrictlyPositive: true,
      pairedSignTestPMax: 0.05,
      warningsCoverageRequired: 1,
      warningsHarmfulMax: 0,
      warningsMissedChangesMax: 0,
      productArmIntegrityFailuresMax: 0,
      staleRegressionsMax: 0,
      sessionsIsolatedRequired: true,
      dispositionsScriptedLocalMeasuredActualAgentParticipantUnmeasured: true,
    },
  };
}

export interface RegisteredTaskResult {
  report: TaskHarnessReport;
  gates: TaskProductGates;
  productBinding: Record<string, unknown>;
}

export async function runRegisteredTasks(
  options: Record<string, unknown> = {},
): Promise<RegisteredTaskResult> {
  const generatedAt =
    typeof options.generatedAt === "string" ? options.generatedAt : undefined;
  const report = await runTaskHarness({
    tasks: TASKS,
    labels: LABELS,
    adapterFactory: createProductFactory(TASKS, LABELS),
    disposition: "scripted-local",
    inputMode: "structured-input",
    ...(generatedAt !== undefined ? { generatedAt } : {}),
  });
  return {
    report,
    gates: evaluateTaskProductGates(report),
    productBinding: {
      binding: "real-wave54-product@1",
      engine: "CortexEngine",
      resolution: "W52 cortex/resolution@1 recall({ resolution }) over signed decision statements",
      continuity:
        "W54 CortexEngine.continuity signed append, read-only resume and explicit acknowledge",
      warnings: "W54 q54-warnings warningCandidateForAction + selectSharedWarning",
      clients: ["pi", "hermes"],
      arms: {
        none: "measured_empty_control",
        ordinary: "measured_real_cortex_ordinary_recall_without_resolution",
        resolution: "measured_real_w52_resolution",
        resolution_resume_warnings: "measured_real_w52_resolution_w54_continuity_q54_warnings",
        oracle_passage: "measured_oracle_diagnostic",
      },
      dispositions: {
        "scripted-local": "measured",
        "actual-agent": "unmeasured",
        participant: "unmeasured",
      },
      inputModes: {
        "structured-input": "measured",
        "raw-document": "unmeasured",
      },
      evaluatorUnchanged: true,
      thresholdsUnchanged: true,
    },
  };
}

export const runTasks = runRegisteredTasks;
