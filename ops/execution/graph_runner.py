#!/usr/bin/env python3
"""Check, plan and join Cortex execution graphs (standard library only, Python 3.11+).

Commands:
  validate <graph.json> [--run <run-dir>]        structural rules from
                                                 docs/engineering/EXECUTION-GRAPHS.md#contract; with --run,
                                                 also warns when the run record shows leaf work in the
                                                 orchestrator's own context with no recorded reason
  plan <graph.json> --harness <profile> [--tiers <tiers.json>]
                                                 capability resolution with typed degradation, the
                                                 orchestrator's session cap and the model per node
  join <graph.json> <join-id> --results <dir>    deterministic join over recorded NodeResults
  checkpoint-hint [--runs <dir> ...]             print the open run checkpoint to continue from, for a
                                                 session-start or post-compaction hook (always exit 0)
  profiles                                       list harness profiles and their evidence basis

Exit codes: 0 ok / join may proceed, 1 problems / join does not proceed, 2 usage error.
Add --json for machine-readable output. Nothing here dispatches agents or touches the
project; it reads graph, tier-binding, checkpoint and NodeResult files only.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

GRAPH_SCHEMA = "cortex/graph@1"
RESULT_SCHEMA = "cortex/node-result@1"
RUN_RECORD_SCHEMA = "cortex/run-record@1"
RUN_RECORD_NAME = "run.json"
TIERS_SCHEMA = "cortex/tiers@1"
KINDS = ("code", "tool", "llm", "check", "human", "store")
CONTEXTS = ("fresh", "shared", "none")
POLICIES = ("ALL_REQUIRED", "COLLECT_ALL", "QUORUM", "FIRST_SUCCESS")
STATUSES = ("succeeded", "failed", "skipped", "not_applicable", "timed_out", "blocked", "no_capability")
STOP_CONDITIONS = ("dry_round", "max_iterations", "budget", "no_progress", "human")
CAPABILITIES = (
    "spawn-subagent", "parallel", "write-isolation", "permission-enforcement",
    "structured-output", "session-resume", "cancellation", "subprocess",
)
CAPABILITY_PATTERN = re.compile(r"^(mcp|tool):[a-z0-9][a-z0-9._-]*$")
ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
# Tier names (docs/engineering/EXECUTION-GRAPHS.md#cost). A node's `model` is a tier name or a
# concrete model id; the project binds tiers to models per harness. "orchestrator" means the
# session's own model.
TIERS = ("cheap", "standard", "strong", "orchestrator")
BINDABLE_TIERS = ("cheap", "standard", "strong")
JUDGMENT = re.compile(r"review|verif|judg|adjudicat|finding|verdict|violation", re.IGNORECASE)
# Work that belongs to a cheaper tier when one exists: implementation, tooling, bulk reading
# (docs/engineering/EXECUTION-GRAPHS.md#cost).
LEAF_WORK = re.compile(r"\b(implement\w*|coding|code|edit\w*|writ\w*|script\w*|tool\w*|migrat\w*|codemod|bulk|"
                       r"read\w*|survey\w*|inventor\w*|transcri\w*|format\w*)\b", re.IGNORECASE)

# Cortex engineering document that carries the prose contract for every rule below.
DOC = "docs/engineering/EXECUTION-GRAPHS.md"
ANCHORS = {
    "CG-01": f"{DOC}#cg-01-gated-pipeline",
    "CG-02": f"{DOC}#cg-02-diamond",
    "CG-03": f"{DOC}#cg-03-router",
    "CG-04": f"{DOC}#cg-04-orchestrator-workers",
    "CG-05": f"{DOC}#cg-05-staged-diamonds",
    "CG-06": f"{DOC}#cg-06-generate-check-repair",
    "CG-07": f"{DOC}#cg-07-plan-execute-replan",
    "CG-08": f"{DOC}#cg-08-durable-wait-resume",
    "CG-09": f"{DOC}#cg-09-handoff-vs-supervisor",
    "CG-10": f"{DOC}#cg-10-ensemble-quorum",
    "CG-11": f"{DOC}#cg-11-parallel-guardrail",
}
PATTERN_CODES = tuple(ANCHORS)
CONTRACT_ANCHOR = f"{DOC}#contract"
RUN_RECORDS_ANCHOR = f"{DOC}#run-records"
COST_ANCHOR = f"{DOC}#cost"
HARNESSES_ANCHOR = f"{DOC}#harnesses"
DEFAULT_RUNS_DIR = Path(".cortex/runs")
DEFAULT_TIERS_FILE = Path(".cortex/tiers.json")

# Documentation evidence only (official docs retrieved 2026-10-20, session caps and model binding
# 2026-10-21; see docs/engineering/EXECUTION-GRAPHS.md#harnesses).
# Classes: core = documented product behavior; extension = documented extension/example/SDK path;
# experimental = opt-in; absent = documented absence; unverified = not established by fetched docs.
# "mcp" and "tool" cover the mechanism only; whether a given server or tool is configured is
# always probed in the project.
# "session" and "models" describe how the orchestrator's context is capped and how a child gets
# its model (docs/engineering/EXECUTION-GRAPHS.md#cost); each entry is (class, text).
# "models.delegate" names the harness primitive that hands a node to a cheaper tier.
PROFILES = {
    "generic": {
        "label": "Unknown harness (assume nothing beyond reading files and running commands the user allows)",
        "caps": {c: "unverified" for c in CAPABILITIES} | {"mcp": "unverified", "tool": "unverified"},
        "session": {
            "cap": ("unverified", "set the harness's automatic-compaction threshold to the budget if it has one"),
            "fresh": ("unverified", "end the session after the checkpoint is written; a new session resumes "
                                    "from the run directory"),
            "reinject": ("unverified", "not established: the new or compacted session must be told to read "
                                       "checkpoint.md"),
        },
        "models": {
            "bind": ("unverified", "the harness's per-agent model setting, if it has one"),
            "unpinned": ("unverified", "assume an unpinned child runs on the orchestrator's model"),
            "child_cap": ("unverified", "not established"),
            "delegate": ("unverified", "a child process on the cheap model in the harness's print or run mode, or "
                                       "record that the orchestrator ran the node itself"),
        },
    },
    "pi": {
        "label": "pi coding agent (docs retrieved 2026-10-20/21)",
        "caps": {
            "spawn-subagent": "extension", "parallel": "extension", "write-isolation": "extension",
            "permission-enforcement": "extension", "structured-output": "core", "session-resume": "core",
            "cancellation": "core", "subprocess": "core", "mcp": "core", "tool": "core",
        },
        "session": {
            "cap": ("core", "settings compaction.reserveTokens = context window - {budget} (compaction starts "
                            "when context tokens exceed window - reserveTokens)"),
            "fresh": ("core", "/new starts a new session; /resume or --continue reopens one"),
            "reinject": ("extension", "extensions receive session_before_compact and session_compact events"),
        },
        "models": {
            "bind": ("extension", "subagent extension: `model` in the agent file; any configured provider, "
                                  "local endpoints through models.json"),
            "unpinned": ("extension", "an agent file without `model` inherits the dispatching session's model "
                                      "and thinking level"),
            "child_cap": ("unverified", "no per-child context limit in the fetched docs"),
            "delegate": ("extension", "the subagent extension; without it a child process on the cheap model in "
                                      "print mode, or record that the orchestrator ran the node itself"),
        },
    },
    "opencode": {
        "label": "OpenCode V2 (docs retrieved 2026-10-20/21; V1 config keys noted where they differ)",
        "caps": {
            "spawn-subagent": "core", "parallel": "core", "write-isolation": "core",
            "permission-enforcement": "core", "structured-output": "core", "session-resume": "unverified",
            "cancellation": "core", "subprocess": "core", "mcp": "core", "tool": "core",
        },
        "session": {
            "cap": ("core", "V2: compaction.buffer = model limit - {budget} (tokens kept free; a larger buffer "
                            "compacts earlier). V1 documents compaction.reserved only as a buffer: probe"),
            "fresh": ("core", "start a new session (V2 TUI: Ctrl+X, then N); manual compaction via the API"),
            "reinject": ("core", "V2: instruction files become the baseline after compaction; plugins can "
                                 "follow session.compaction events"),
        },
        "models": {
            "bind": ("core", "agent `model` as provider/model (V2 adds #variant); any configured provider, "
                             "including local OpenAI-compatible endpoints"),
            "unpinned": ("core", "a subagent without `model` uses the model of the agent that invoked it"),
            "child_cap": ("core", "agent `steps` caps model steps; on the last step the agent must summarize"),
            "delegate": ("core", "the `subagent` tool with `agent` and `background: true`; resume a child by "
                                 "passing its session id back as `sessionID` (field observation, 2026-10-22)"),
        },
    },
    "claude-code": {
        "label": "Claude Code v2.1.x (docs retrieved 2026-10-20/21; several fields version-gated)",
        "caps": {
            "spawn-subagent": "core", "parallel": "core", "write-isolation": "core",
            "permission-enforcement": "core", "structured-output": "core", "session-resume": "core",
            "cancellation": "extension", "subprocess": "core", "mcp": "core", "tool": "core",
        },
        "session": {
            "cap": ("core", "autoCompactWindow: {budget} in settings, /autocompact, --autocompact or "
                            "CLAUDE_CODE_AUTO_COMPACT_WINDOW (100k-1M tokens, capped at the model's window)"),
            "fresh": ("core", "/clear by the user, or one headless `claude -p` per stage that resumes the run"),
            "reinject": ("core", "a SessionStart hook with matcher clear or compact adds its plain-text stdout "
                                 "to the context: print the path of checkpoint.md"),
        },
        "models": {
            "bind": ("core", "subagent `model` frontmatter or the per-invocation model (alias or Claude model id)"),
            "unpinned": ("core", "CLAUDE_CODE_SUBAGENT_MODEL if set, else the main conversation's model; the "
                                 "built-in Explore runs on the main model unless a user or project agent named "
                                 "Explore pins one"),
            "child_cap": ("core", "subagent frontmatter autoCompactWindow (v2.1.296+) and maxTurns"),
            "delegate": ("core", "the Task tool or a subagent; one headless `claude -p` per stage when a stage "
                                 "must be its own child process"),
        },
    },
}


class UsageError(Exception):
    pass


def load_json(path: Path) -> object:
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except OSError as error:
        raise UsageError(f"cannot read {path}: {error}") from error
    except json.JSONDecodeError as error:
        raise UsageError(f"{path} is not valid JSON: {error}") from error


def capability_key(cap: str) -> str | None:
    if cap in CAPABILITIES:
        return cap
    match = CAPABILITY_PATTERN.match(cap)
    return match.group(1) if match else None


# ---------------------------------------------------------------------------
# validate
# ---------------------------------------------------------------------------

def _cycles_bounded(node_ids: list[str], edges: list[dict]) -> list[str]:
    """Every cycle must pass through at least one edge carrying a loop cap."""
    unbounded = [e for e in edges if not (isinstance(e.get("loop"), dict) and isinstance(e["loop"].get("cap"), int))]
    graph: dict[str, list[str]] = {n: [] for n in node_ids}
    for edge in unbounded:
        if edge.get("from") in graph and edge.get("to") in graph:
            graph[edge["from"]].append(edge["to"])
    state: dict[str, int] = {}
    problems: list[str] = []

    def visit(node: str, stack: list[str]) -> None:
        state[node] = 1
        stack.append(node)
        for nxt in graph[node]:
            if state.get(nxt) == 1:
                cycle = stack[stack.index(nxt):] + [nxt]
                problems.append("unbounded cycle (add loop.cap and loop.stop to one edge): " + " -> ".join(cycle))
            elif nxt not in state:
                visit(nxt, stack)
        stack.pop()
        state[node] = 2

    for node in node_ids:
        if node not in state:
            visit(node, [])
    return problems


def validate_graph(graph: object) -> tuple[list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []
    if not isinstance(graph, dict):
        return ["graph must be a JSON object"], warnings
    if graph.get("schema") != GRAPH_SCHEMA:
        errors.append(f"schema must be {GRAPH_SCHEMA!r}")
    for field in ("id", "outcome", "finish_condition"):
        if not isinstance(graph.get(field), str) or not graph.get(field, "").strip():
            errors.append(f"missing {field}")
    pattern = graph.get("pattern", "baseline")
    if pattern != "baseline" and not graph.get("escalation_reason"):
        warnings.append("pattern is not the baseline but escalation_reason is empty: record the measured need")
    if pattern not in ("baseline",) + PATTERN_CODES:
        warnings.append(f"pattern {pattern!r} is neither baseline nor a documented code "
                        f"({', '.join(PATTERN_CODES)}); see {DOC}#patterns")
    orchestrator = graph.get("orchestrator")
    if orchestrator is not None:
        errors.extend(_validate_orchestrator(orchestrator))
    nodes = graph.get("nodes")
    edges = graph.get("edges", [])
    if not isinstance(nodes, list) or not nodes:
        return errors + ["nodes must be a non-empty list"], warnings
    if not isinstance(edges, list):
        return errors + ["edges must be a list"], warnings
    by_id: dict[str, dict] = {}
    for node in nodes:
        if not isinstance(node, dict) or not isinstance(node.get("id"), str) or not ID_PATTERN.match(node["id"]):
            errors.append(f"node needs an id matching {ID_PATTERN.pattern}: {node!r}"[:200])
            continue
        if node["id"] in by_id:
            errors.append(f"duplicate node id: {node['id']}")
        by_id[node["id"]] = node
    domains = graph.get("write_domains", [])
    domain_ids = {}
    if not isinstance(domains, list):
        errors.append("write_domains must be a list")
        domains = []
    for domain in domains:
        if not isinstance(domain, dict) or not isinstance(domain.get("id"), str):
            errors.append("write domain needs an id")
            continue
        if domain["id"] in domain_ids:
            errors.append(f"duplicate write domain: {domain['id']}")
        domain_ids[domain["id"]] = domain
        if domain.get("writer") is not None and domain.get("writer") not in by_id:
            errors.append(f"write domain {domain['id']}: writer {domain.get('writer')!r} is not a node")
        if not domain.get("paths"):
            errors.append(f"write domain {domain['id']}: paths must name what it covers")
    for nid, node in by_id.items():
        kind = node.get("kind")
        if kind not in KINDS:
            errors.append(f"{nid}: kind must be one of {', '.join(KINDS)}")
        if not node.get("role") and "join" not in node:
            errors.append(f"{nid}: role is required (what job the node does)")
        context = node.get("context", "none" if kind == "code" else "shared")
        if context not in CONTEXTS:
            errors.append(f"{nid}: context must be one of {', '.join(CONTEXTS)}")
        if context == "fresh" and kind in ("code", "store"):
            warnings.append(f"{nid}: fresh context on a {kind} node has no effect")
        for key in ("requires", "prefers"):
            caps = node.get(key, [])
            if not isinstance(caps, list):
                errors.append(f"{nid}: {key} must be a list")
                continue
            for cap in caps:
                if not isinstance(cap, str) or capability_key(cap) is None:
                    errors.append(f"{nid}: unknown capability {cap!r} in {key}")
        writes = node.get("writes")
        if writes is not None:
            if writes not in domain_ids:
                errors.append(f"{nid}: writes {writes!r} is not a declared write domain")
            elif domain_ids[writes].get("writer") != nid:
                errors.append(f"{nid}: writes {writes!r} but that domain's single writer is "
                              f"{domain_ids[writes].get('writer')!r}")
        if kind in ("llm", "tool", "check") and "join" not in node:
            budget = node.get("budget")
            if not isinstance(budget, dict) or not isinstance(budget.get("retry_cap"), int) or budget["retry_cap"] < 0:
                errors.append(f"{nid}: budget.retry_cap (integer >= 0) is required")
            elif not any(isinstance(budget.get(k), (int, float)) for k in ("deadline_s", "max_steps", "max_tokens")):
                warnings.append(f"{nid}: no deadline_s, max_steps or max_tokens: the node is unbounded in time or cost")
            elif kind == "llm" and context == "fresh" and not isinstance(budget.get("max_steps"), int):
                warnings.append(f"{nid}: no call cap (max_steps) on a fresh model node: a session's tokens grow with "
                                "the square of its calls, so cap the calls as well as the context; past the cap the "
                                f"node stops with a handoff ({COST_ANCHOR})")
        if kind == "check" and not node.get("run") and not node.get("criteria"):
            warnings.append(f"{nid}: check node has neither run (deterministic command) nor criteria")
        model = node.get("model")
        if model is not None:
            if not isinstance(model, str) or not model.strip():
                errors.append(f"{nid}: model must be a tier name ({', '.join(TIERS)}) or a model id")
            elif kind not in ("llm", "check"):
                warnings.append(f"{nid}: model on a {kind} node has no effect (no model runs it)")
            else:
                if model == "expensive":
                    warnings.append(f"{nid}: tier 'expensive' was renamed: use strong, or orchestrator for "
                                    "the session's own model")
                elif model not in TIERS and "/" not in model and "-" not in model:
                    warnings.append(f"{nid}: model {model!r} is neither a tier ({', '.join(TIERS)}) nor "
                                    "a model id; bind it in the project's tier file")
                if context == "shared" and model != "orchestrator":
                    warnings.append(f"{nid}: model {model!r} on a shared-context node: a shared-context step "
                                    "runs on the orchestrator's model; dispatch it as a fresh child to change "
                                    "the model, or set model to orchestrator")
                judged = " ".join([node.get("role", "")] + [str(o) for o in node.get("outputs", [])])
                if model == "cheap" and JUDGMENT.search(judged) and not node.get("model_reason"):
                    warnings.append(f"{nid}: judgment (review, verification, findings) on the cheap tier: "
                                    "cheapen mechanics, not judgment; use standard or stronger, or record "
                                    "model_reason with the evidence that cheap holds for this node")
        run = node.get("run")
        if run is not None:
            if not isinstance(run, list) or not all(isinstance(c, list) and c and all(isinstance(a, str) for a in c) for c in run):
                errors.append(f"{nid}: run must be a list of argv arrays")
        if "join" in node:
            errors.extend(_validate_join(nid, node["join"], by_id, edges))
    if isinstance(orchestrator, dict) and isinstance(orchestrator.get("fresh_after"), list):
        for nid in orchestrator["fresh_after"]:
            if isinstance(nid, str) and nid not in by_id:
                errors.append(f"orchestrator.fresh_after: {nid!r} is not a node")
    for domain in domain_ids.values():
        if domain.get("writer") is None and not domain.get("read_only", False):
            warnings.append(f"write domain {domain['id']} has no writer: mark read_only true if nothing may write it")
    for edge in edges:
        if not isinstance(edge, dict):
            errors.append("edge must be an object")
            continue
        for end in ("from", "to"):
            if edge.get(end) not in by_id:
                errors.append(f"edge {edge.get('from')!r} -> {edge.get('to')!r}: unknown node {edge.get(end)!r}")
        loop = edge.get("loop")
        if loop is not None:
            if not isinstance(loop, dict) or not isinstance(loop.get("cap"), int) or loop["cap"] < 1:
                errors.append(f"edge {edge.get('from')} -> {edge.get('to')}: loop.cap must be an integer >= 1")
            elif not loop.get("stop") or any(s not in STOP_CONDITIONS for s in loop["stop"]):
                errors.append(f"edge {edge.get('from')} -> {edge.get('to')}: loop.stop needs conditions from "
                              f"{', '.join(STOP_CONDITIONS)}")
    if not any(e for e in errors if "unknown node" in e):
        errors.extend(_cycles_bounded(list(by_id), [e for e in edges if isinstance(e, dict)]))
    writers_in_parallel = _parallel_writers(by_id, edges)
    errors.extend(writers_in_parallel)
    warnings.extend(_checks_beside_model_branches(by_id, [e for e in edges if isinstance(e, dict)]))
    model_nodes = [n for n in by_id.values() if n.get("kind") == "llm"]
    if orchestrator is None and (pattern != "baseline" or len(model_nodes) > 2):
        warnings.append("no orchestrator.context_budget: the orchestrator's context is unbounded and every turn "
                        f"re-sends it; set a budget and checkpoint at node boundaries ({COST_ANCHOR})")
    return errors, warnings


def _validate_orchestrator(orchestrator: object) -> list[str]:
    """The orchestrator's own context is a budget like any node's (docs/engineering/EXECUTION-GRAPHS.md#cost)."""
    if not isinstance(orchestrator, dict):
        return ["orchestrator must be an object"]
    errors = []
    budget = orchestrator.get("context_budget")
    if not isinstance(budget, int) or isinstance(budget, bool) or budget < 1000:
        errors.append("orchestrator.context_budget must be an integer token count (>= 1000)")
    fresh = orchestrator.get("fresh_after", [])
    if not isinstance(fresh, list) or not all(isinstance(i, str) for i in fresh):
        errors.append("orchestrator.fresh_after must be a list of node ids")
    model = orchestrator.get("model")
    if model is not None and (not isinstance(model, str) or not model.strip()):
        errors.append("orchestrator.model must be a tier name or a model id")
    return errors


def _checks_beside_model_branches(by_id: dict, edges: list[dict]) -> list[str]:
    """A required deterministic check that joins beside model branches, without running before them,
    can block the join for an environmental reason only after the model work is spent."""
    after: dict[str, set[str]] = {}
    for e in edges:
        after.setdefault(e.get("from"), set()).add(e.get("to"))

    def reaches(start: str, goal: str) -> bool:
        seen, todo = set(), [start]
        while todo:
            cur = todo.pop()
            for nxt in after.get(cur, ()):
                if nxt == goal:
                    return True
                if nxt not in seen:
                    seen.add(nxt)
                    todo.append(nxt)
        return False

    warnings = []
    for nid, node in by_id.items():
        join = node.get("join")
        if not isinstance(join, dict) or not isinstance(join.get("over"), list):
            continue
        over = [b for b in join["over"] if b in by_id]
        models = [b for b in over if by_id[b].get("kind") == "llm"]
        for b in over:
            check = by_id[b]
            if check.get("kind") != "check" or not check.get("run") or not check.get("required", True):
                continue
            beside = [m for m in models if not reaches(b, m)]
            if beside:
                warnings.append(f"{nid}: required check {b} runs beside model branches {', '.join(beside)}: run cheap, "
                                "environment-sensitive checks as a preflight before dispatch, so a blocked check "
                                "stops the run before model work is spent")
    return warnings


def _validate_join(nid: str, join: object, by_id: dict, edges: list) -> list[str]:
    errors = []
    if not isinstance(join, dict):
        return [f"{nid}: join must be an object"]
    policy = join.get("policy")
    if policy not in POLICIES:
        errors.append(f"{nid}: join.policy must be one of {', '.join(POLICIES)}")
    over = join.get("over")
    if not isinstance(over, list) or not over:
        return errors + [f"{nid}: join.over must list the branch node ids"]
    for branch in over:
        if branch not in by_id:
            errors.append(f"{nid}: join over unknown node {branch!r}")
        elif not any(isinstance(e, dict) and e.get("from") == branch and e.get("to") == nid for e in edges):
            errors.append(f"{nid}: branch {branch!r} has no edge into the join")
    if not isinstance(join.get("deadline_s"), (int, float)):
        errors.append(f"{nid}: join.deadline_s is required (all-settled must not wait forever)")
    if policy == "QUORUM":
        k = join.get("quorum")
        if not isinstance(k, int) or not 1 <= k <= len(over):
            errors.append(f"{nid}: QUORUM needs quorum k with 1 <= k <= {len(over)}")
    if policy == "FIRST_SUCCESS":
        required = [b for b in over if by_id.get(b, {}).get("required", True)]
        if len(required) > 0 and len(over) > 1:
            errors.append(f"{nid}: FIRST_SUCCESS cancels the others, so its branches must be interchangeable "
                          f"and marked required: false ({', '.join(required)} are required)")
    router = join.get("activated_by")
    if router is not None and router not in by_id:
        errors.append(f"{nid}: activated_by {router!r} is not a node")
    return errors


def _parallel_writers(by_id: dict, edges: list) -> list[str]:
    """Branches of the same join must not write anything: the single writer acts after the join."""
    errors = []
    for nid, node in by_id.items():
        join = node.get("join")
        if not isinstance(join, dict) or not isinstance(join.get("over"), list):
            continue
        for branch in join["over"]:
            if by_id.get(branch, {}).get("writes"):
                errors.append(f"{branch}: parallel branch of {nid} writes {by_id[branch]['writes']!r}; "
                              "branches are read-only, the writer acts after the join")
    return errors


# ---------------------------------------------------------------------------
# run record
# ---------------------------------------------------------------------------

def model_binding_warnings(graph: dict, record: dict, by_id: dict) -> list[str]:
    """A dispatch that named a model is not proof the child ran on it. Compares the model each node's ledger
    entry reports with the project's binding and with the tier the graph declared, and warns when the run
    cannot tell (docs/engineering/EXECUTION-GRAPHS.md#cost and #harnesses). Field cause: a ten-node fan-out
    meant for a zero-cost local tier ran on a hosted expensive model, because the harness's agent profile
    carried its own model; only one node returned and the allowance was gone."""
    warnings: list[str] = []
    tiers = record.get("tiers") if isinstance(record.get("tiers"), dict) else {}
    orchestrator = tiers.get("orchestrator")
    ledger = [e for e in (record.get("nodes") or []) if isinstance(e, dict) and e.get("node")]
    fresh = [n for n in graph.get("nodes", []) if isinstance(n, dict)
             and n.get("kind") in ("llm", "check") and n.get("context", "fresh") == "fresh"]
    if fresh and not tiers and record:
        warnings.append("the run record names no tiers: record which concrete model each tier ran on "
                        f"(run.json tiers), or a fan-out cannot be told from a paid one ({COST_ANCHOR})")
    unbound = 0
    for entry in ledger:
        nid, ran = entry.get("node"), entry.get("model")
        if not ran:
            unbound += 1
            continue
        if orchestrator and ran == orchestrator:
            continue
        if ran not in tiers.values():
            warnings.append(f"{nid}: ran on {ran!r}, which no tier in the run record binds; the harness "
                            "resolved a model the graph did not ask for — re-probe the binding before the next "
                            f"fan-out ({COST_ANCHOR} Rule 3)")
            continue
        declared = (by_id.get(nid) or {}).get("model")
        if isinstance(declared, str) and declared in BINDABLE_TIERS and ran != tiers.get(declared):
            warnings.append(f"{nid}: the graph asked for tier {declared} ({tiers.get(declared)!r}) but the "
                            f"node ran on {ran!r}; the dispatch's model did not reach the child")
    if unbound:
        warnings.append(f"{unbound} node entr{'y has' if unbound == 1 else 'ies have'} no model: a node's "
                        "cost tier is evidence, not a detail — record the model the harness reports "
                        f"({COST_ANCHOR} Rule 3)")
    used = {entry.get("model") for entry in ledger if entry.get("model")}
    bound_tiers = {name: b for name, b in tiers.items() if name != "orchestrator" and isinstance(b, dict)}
    if len(fresh) >= 4 and used and not any(
            isinstance(b.get("cost"), str) and b["cost"] for b in bound_tiers.values() if b.get("model") in used):
        warnings.append(f"{len(fresh)} fresh nodes and no used tier carries a cost note: name each tier's "
                        "per-node cost (or 'local, no per-token cost') before a fan-out multiplies it "
                        f"({COST_ANCHOR} Rule 3)")
    return warnings


def run_record_warnings(graph: dict, run_dir: Path) -> list[str]:
    """Delegation is the default where a cheaper capable tier exists; leaf work in the orchestrator's own
    context is the exception and carries a recorded reason (docs/engineering/EXECUTION-GRAPHS.md#cost).
    Warnings only: the run record stays readable, and a harness without a delegation primitive is a
    reason, not a defect."""
    if not run_dir.is_dir():
        raise UsageError(f"{run_dir} is not a run directory")
    by_id = {n.get("id"): n for n in graph.get("nodes", []) if isinstance(n, dict)}
    warnings: list[str] = []
    record: dict = {}
    record_path = run_dir / RUN_RECORD_NAME
    if record_path.is_file():
        loaded = load_json(record_path)
        if not isinstance(loaded, dict):
            raise UsageError(f"{record_path}: the run record must be a JSON object")
        record = loaded
        if record.get("schema") != RUN_RECORD_SCHEMA:
            warnings.append(f"{record_path.name}: schema should be {RUN_RECORD_SCHEMA!r}; this file is read as a "
                            f"run record ({RUN_RECORDS_ANCHOR})")
    share = record.get("orchestratorShare")
    share = share if isinstance(share, dict) else {}
    if isinstance(share.get("tool_calls"), dict) and not isinstance(share.get("tokens"), dict) \
            and not isinstance(share.get("cost"), dict):
        warnings.append("orchestratorShare counts tool calls but no tokens: every call re-sends the session's "
                        "context, so calls hide the multiplier; record the share in tokens where the harness "
                        f"exposes them ({COST_ANCHOR})")
    ledger = record.get("nodes")
    if ledger is not None and not isinstance(ledger, list):
        warnings.append("nodes must be a list of per-node ledger entries {node, calls, input_tokens, "
                        "cache_read_tokens, output_tokens} (" + RUN_RECORDS_ANCHOR + ")")
        ledger = None
    for index, entry in enumerate(ledger or []):
        if not isinstance(entry, dict) or not entry.get("node"):
            warnings.append(f"nodes[{index}]: a ledger entry needs the node id")
        elif not entry.get("calls") and not any(entry.get(k) for k in
                                               ("input_tokens", "cache_read_tokens", "output_tokens")):
            warnings.append(f"nodes[{index}] ({entry.get('node')}): the ledger entry has neither calls nor token "
                            "figures; record what the node cost so the next wave can compare "
                            f"({COST_ANCHOR})")
    warnings.extend(model_binding_warnings(graph, record, by_id))
    reasoned: set[str | None] = set()
    leaf_work = share.get("leaf_work") or []
    if not isinstance(leaf_work, list):
        warnings.append("orchestratorShare.leaf_work must be a list of {node, work, reason} entries")
        leaf_work = []
    for index, entry in enumerate(leaf_work):
        if not isinstance(entry, dict):
            warnings.append(f"orchestratorShare.leaf_work[{index}] is not an object")
        elif entry.get("reason"):
            reasoned.add(entry.get("node"))
        else:
            warnings.append(f"orchestratorShare.leaf_work[{index}] ({entry.get('node')}): leaf work on the "
                            "orchestrator with no reason; escalating work up to the expensive tier needs one "
                            f"({COST_ANCHOR})")
    if share.get("reason"):
        return warnings
    for path in sorted(run_dir.glob("*.result.json")):
        result = load_json(path)
        if not isinstance(result, dict) or result.get("dispatch") != "current context":
            continue
        nid = result.get("node") or path.name.split(".")[0]
        node = by_id.get(nid) or {}
        if node.get("kind") not in ("llm", "check") or nid in reasoned:
            continue
        judged = " ".join([str(node.get("role", ""))] + [str(o) for o in node.get("outputs", [])])
        if not LEAF_WORK.search(judged):
            continue  # decomposition, briefs, rulings and integration are the orchestrator's own job
        warnings.append(f"{nid}: leaf work ran in the orchestrator's own context without a recorded reason; "
                        "dispatch it as a fresh child on the cheapest capable tier, or record the reason in "
                        "run.json (orchestratorShare.leaf_work, or one reason for the run)")
    return warnings


# ---------------------------------------------------------------------------
# plan
# ---------------------------------------------------------------------------

def load_tiers(path: Path) -> dict:
    """Project tier binding (cortex/tiers@1): which concrete model each tier name means in this project."""
    data = load_json(path)
    if not isinstance(data, dict) or data.get("schema") != TIERS_SCHEMA:
        raise UsageError(f"{path}: schema must be {TIERS_SCHEMA!r}")
    tiers = data.get("tiers")
    if not isinstance(tiers, dict) or not tiers:
        raise UsageError(f"{path}: tiers must map tier names to bindings")
    for name, binding in tiers.items():
        if name not in BINDABLE_TIERS:
            raise UsageError(f"{path}: unknown tier {name!r} (use {', '.join(BINDABLE_TIERS)})")
        if not isinstance(binding, dict) or not isinstance(binding.get("model"), str) or not binding["model"]:
            raise UsageError(f"{path}: tier {name} needs a model")
    orchestrator = data.get("orchestrator")
    if orchestrator is not None and not (isinstance(orchestrator, dict) and isinstance(orchestrator.get("model"), str)):
        raise UsageError(f"{path}: orchestrator must be an object with a model")
    return data


def _binding_text(name: str, binding: dict) -> str:
    extras = [f"agent {binding['agent']}"] if binding.get("agent") else []
    if binding.get("cost"):
        extras.append(f"cost {binding['cost']}")
    if binding.get("context_window"):
        extras.append(f"window {binding['context_window']}")
    return f"{name} -> {binding['model']}" + (f" ({', '.join(extras)})" if extras else "")


def _resolve_model(node: dict, context: str, harness: str, tiers: dict | None) -> tuple[str | None, list[str], list[str]]:
    """Which model runs this node, as far as the graph, the tier file and the profile tell. Returns
    (text, notes, probes); text is None for nodes no model runs."""
    nid, kind, declared = node["id"], node.get("kind"), node.get("model")
    if kind not in ("llm", "check") or (kind == "check" and context != "fresh"):
        return None, [], []
    models = PROFILES[harness]["models"]
    notes: list[str] = []
    probes: list[str] = []
    if context != "fresh":
        text = "the orchestrator's model (shared context)"
        if declared not in (None, "orchestrator"):
            notes.append(f"declared {declared!r}, but a shared-context step runs on the orchestrator's model")
        return text, notes, probes
    bound = (tiers or {}).get("tiers", {})
    if declared is None:
        text = "unpinned: " + models["unpinned"][1]
        notes.append("pin a tier; an unpinned child usually costs the orchestrator's price")
        resolved = None
    elif declared == "orchestrator":
        text, resolved = "the orchestrator's model", None
    elif declared in BINDABLE_TIERS:
        if declared in bound:
            text, resolved = _binding_text(declared, bound[declared]), bound[declared]["model"]
        else:
            text, resolved = f"tier {declared} is unbound", None
            probes.append(f"{nid}: bind tier {declared!r} in the project's tier file ({TIERS_SCHEMA})")
    else:
        text, resolved = declared, declared
    if resolved:
        text += f"; bind via {models['bind'][1]}"
        if harness == "claude-code" and "/" in resolved:
            notes.append("Claude Code documents aliases and Claude model ids per subagent; another vendor's or "
                         "a local model needs a gateway for the whole session, or another harness")
        if harness == "opencode" and "/" not in resolved:
            notes.append("OpenCode expects provider/model")
        if models["bind"][0] != "core":
            probes.append(f"{nid}: per-child model binding is {models['bind'][0]} in this profile; probe it")
    return text, notes, probes


def _session_plan(graph: dict, harness: str, tiers: dict | None) -> dict:
    session = PROFILES[harness]["session"]
    orchestrator = graph.get("orchestrator")
    if not isinstance(orchestrator, dict) or not isinstance(orchestrator.get("context_budget"), int):
        return {"context_budget": None,
                "note": f"no orchestrator.context_budget: the orchestrator's context is unbounded ({COST_ANCHOR})"}
    budget = orchestrator["context_budget"]
    out = {
        "context_budget": budget,
        "fresh_after": orchestrator.get("fresh_after", []),
        "rule": "write checkpoint.md at every node boundary; past the budget, continue after the current node "
                "with fresh context from the checkpoint, not from the conversation",
        "cap": f"{session['cap'][0]}: " + session["cap"][1].format(budget=budget),
        "fresh": f"{session['fresh'][0]}: " + session["fresh"][1],
        "reinject": f"{session['reinject'][0]}: " + session["reinject"][1],
        "notes": [],
    }
    window = ((tiers or {}).get("orchestrator") or {}).get("context_window")
    if isinstance(window, int):
        if budget >= window:
            out["notes"].append(f"budget {budget} >= the orchestrator's window {window}: the harness compacts "
                                "at its default; lower the budget")
        elif harness == "pi":
            out["notes"].append(f"computed: compaction.reserveTokens = {window - budget}")
        elif harness == "opencode":
            out["notes"].append(f"computed: compaction.buffer = {window - budget} (V2)")
    if harness == "claude-code" and budget < 100_000:
        out["notes"].append("Claude Code accepts auto-compact windows from 100000; rely on fresh sessions below that")
    return out


def plan_graph(graph: dict, harness: str, tiers: dict | None = None) -> dict:
    profile = PROFILES[harness]
    caps = profile["caps"]
    by_id = {n["id"]: n for n in graph["nodes"]}
    downstream_checks = {e["from"] for e in graph.get("edges", []) if by_id.get(e.get("to"), {}).get("kind") == "check"}
    steps = []
    probes: list[str] = []
    for node in graph["nodes"]:
        nid = node["id"]
        kind = node.get("kind")
        context = node.get("context", "none" if kind == "code" else "shared")
        entry = {"id": nid, "kind": kind, "role": node.get("role", "join"), "requires": [], "prefers": [],
                 "degradations": []}
        if context == "fresh":
            cls = caps["spawn-subagent"]
            if cls == "core":
                entry["dispatch"] = "fresh-context child (subagent / child session)"
            elif cls == "extension":
                entry["dispatch"] = "fresh-context child via an installed extension; otherwise sequential-shared-context"
                probes.append(f"{nid}: confirm the subagent extension is installed before claiming fresh context")
            else:
                entry["dispatch"] = "sequential-shared-context"
                entry["degradations"].append("fresh context not available: independence is NOT provided; "
                                             "label findings as same-context review")
        elif kind in ("code", "store") or "join" in node or (kind == "check" and node.get("run")):
            entry["dispatch"] = "deterministic step (command or file operation)"
        elif kind == "human":
            entry["dispatch"] = "human gate: stop, record the question, resume on answer"
        else:
            entry["dispatch"] = "current context"
        for key in ("requires", "prefers"):
            for cap in node.get(key, []):
                base = capability_key(cap)
                cls = caps.get(base, "unverified")
                if base in ("mcp", "tool"):
                    resolution = f"{cap}: harness mechanism {cls}; probe that it is configured in this project"
                    probes.append(f"{nid}: {cap} configured?")
                elif cls == "core":
                    resolution = f"{cap}: documented core"
                elif cls == "extension":
                    resolution = f"{cap}: only via extension/SDK; probe before use"
                    probes.append(f"{nid}: {cap} via extension present?")
                else:
                    resolution = f"{cap}: {cls} in this profile"
                    probes.append(f"{nid}: {cap} ({cls})")
                if key == "requires" and cls not in ("core",) and base not in ("mcp", "tool"):
                    resolution += " -> if the probe fails, emit no_capability and stop before mutation"
                elif key == "requires" and base in ("mcp", "tool"):
                    resolution += " -> if missing, emit no_capability for this node and stop before mutation"
                elif key == "prefers" and cls != "core":
                    resolution += " -> degrade: " + DEGRADE.get(base, "run without it and record the degradation")
                entry[key].append(resolution)
        if node.get("writes"):
            mediated = caps["permission-enforcement"] == "core"
            entry["assurance"] = ("mediated if write rules are configured for this domain; otherwise guided"
                                  if mediated else "guided (no documented core tool mediation)")
            if nid in downstream_checks:
                entry["assurance"] += "; validated by the following check"
        model_text, model_notes, model_probes = _resolve_model(node, context, harness, tiers)
        if model_text is not None:
            entry["model"] = model_text
            entry["degradations"].extend(model_notes)
            probes.extend(model_probes)
        steps.append(entry)
    parallel = caps["parallel"]
    joins = [n["id"] for n in graph["nodes"] if "join" in n]
    fan_out = ("concurrent branches" if parallel == "core" else
               "concurrent via extension if installed, else sequential with the same join" if parallel == "extension"
               else "sequential branches with the same join (wall-clock = sum of branches)")
    return {
        "graph": graph.get("id"), "harness": harness, "profile": profile["label"],
        "evidence": "documentation classes, not probe results; verify the running version",
        "profile_note": "the profile is the caller's choice and nothing here detects the running harness; "
                        "confirm it is the harness this session runs in before relying on any cell",
        "fan_out": fan_out if joins else "no joins",
        "delegation": f"{profile['models']['delegate'][0]}: " + profile["models"]["delegate"][1],
        "durable_state": "run directory written by this tool (harness sessions are not graph replay)",
        "session": _session_plan(graph, harness, tiers),
        "tiers": "bound by the project's tier file" if tiers else "no tier file: tier names stay unbound",
        "steps": steps, "probes": sorted(set(probes)),
    }


DEGRADE = {
    "spawn-subagent": "sequential-shared-context; independence not provided",
    "parallel": "sequential dispatch, same join",
    "write-isolation": "single writer in the main tree after all gates; no parallel writers",
    "permission-enforcement": "assurance guided/validated; never claim sandboxed",
    "session-resume": "resume from the run directory, not from the session",
    "cancellation": "stop at the next node boundary manually",
    "structured-output": "parse a fenced JSON block and validate it against the schema",
}


# ---------------------------------------------------------------------------
# join
# ---------------------------------------------------------------------------

def read_results(results_dir: Path, ids: list[str]) -> dict[str, dict]:
    results = {}
    for nid in ids:
        path = results_dir / f"{nid}.result.json"
        if path.is_file():
            data = load_json(path)
            if not isinstance(data, dict) or data.get("status") not in STATUSES:
                raise UsageError(f"{path}: status must be one of {', '.join(STATUSES)}")
            results[nid] = data
    return results


def find_conflicts(results: dict[str, dict]) -> list[dict]:
    """Findings are compared by `subject` (the rule, promise or issue they are about) when they name one,
    otherwise by `target`: one issue cited at two locations with different verdicts is still a conflict."""
    seen: dict[str, tuple[str, str]] = {}
    conflicts = []
    for nid, result in results.items():
        for finding in result.get("findings", []) or []:
            key, verdict = finding.get("subject") or finding.get("target"), finding.get("verdict")
            if not key or not verdict:
                continue
            if key in seen and seen[key][1] != verdict and seen[key][0] != nid:
                conflicts.append({"target": key, "a": seen[key][0], "b": nid,
                                  "verdicts": [seen[key][1], verdict]})
            seen.setdefault(key, (nid, verdict))
    return conflicts


def evaluate_join(branches: list[dict], states: dict[str, str], policy: str, quorum: int | None = None,
                  conflicts: list[dict] | None = None) -> dict:
    """Pure decision over branch states. branches: [{id, required}]; states: id -> status or 'not_activated'."""
    active = [b for b in branches if states.get(b["id"]) != "not_activated"]
    st = {b["id"]: states.get(b["id"], "blocked") for b in active}
    succeeded = [b["id"] for b in active if st[b["id"]] == "succeeded"]
    ok = ("succeeded", "not_applicable")
    required_open = [b["id"] for b in active if b.get("required", True) and st[b["id"]] not in ok]
    optional_gaps = [b["id"] for b in active if not b.get("required", True) and st[b["id"]] not in ok]
    gaps = [b["id"] for b in active if st[b["id"]] not in ok]
    lines: list[str] = []

    def out(decision: str, proceed: bool) -> dict:
        return {"decision": decision, "proceed": proceed, "policy": policy, "activated": [b["id"] for b in active],
                "succeeded": succeeded, "gaps": gaps, "statuses": st, "lines": lines}

    if conflicts:
        for c in conflicts:
            lines.append(f"conflict on {c['target']}: {c['a']} says {c['verdicts'][0]}, {c['b']} says "
                         f"{c['verdicts'][1]} -> route to the owner of the target; never average")
        return out("CONFLICT", False)
    if policy in ("ALL_REQUIRED", "QUORUM") and required_open:
        for nid in required_open:
            why = {"skipped": "a skipped check is recorded, never counted as passed",
                   "timed_out": "deadline exceeded; retry only this branch within its cap, then re-join",
                   "no_capability": "the harness lacks a required capability; do not improvise it",
                   "blocked": "blocked or no result recorded"}.get(st[nid], "required branch did not succeed")
            lines.append(f"required branch {nid} is {st[nid]}: {why}")
        if policy == "QUORUM":
            lines.append("quorum never overrides required branches")
        lines.append("stop before any writer acts; checkpoint the reason")
        return out("BLOCKED", False)
    if policy == "ALL_REQUIRED":
        if optional_gaps:
            for nid in optional_gaps:
                lines.append(f"optional branch {nid} is {st[nid]}: proceed with the gap recorded in the output")
            return out("DEGRADED", True)
        lines.append("every activated required branch succeeded or is not_applicable")
        return out("SATISFIED", True)
    if policy == "COLLECT_ALL":
        if gaps:
            lines.append(f"partial: {len(active) - len(gaps)} of {len(active)} activated branches usable; "
                         f"gaps {', '.join(gaps)} are reported, never presented as complete")
            return out("PARTIAL", True)
        lines.append("all activated branches returned usable outcomes")
        return out("COMPLETE", True)
    if policy == "QUORUM":
        k = quorum or 1
        if len(succeeded) >= k:
            lines.append(f"{len(succeeded)} of {len(active)} activated branches succeeded (k = {k}); "
                         "value agreement among them is the aggregator's rule, not the join's")
            if gaps:
                lines.append(f"coverage gaps: {', '.join(gaps)}")
            return out("QUORUM_MET", True)
        lines.append(f"only {len(succeeded)} succeeded, need {k}: escalate or drop; never auto-approve")
        return out("BELOW_QUORUM", False)
    if policy == "FIRST_SUCCESS":
        if succeeded:
            others = [b["id"] for b in active if b["id"] != succeeded[0]]
            lines.append(f"{succeeded[0]} succeeded first; cancel {', '.join(others) or 'nothing'} at node "
                         "boundaries (no rollback of completed side effects)")
            return out("FIRST_SUCCESS", True)
        lines.append("no branch succeeded before the deadline: escalate")
        return out("ALL_FAILED", False)
    raise UsageError(f"unknown policy {policy!r}")


def join_from_graph(graph: dict, join_id: str, results_dir: Path) -> dict:
    by_id = {n["id"]: n for n in graph["nodes"]}
    node = by_id.get(join_id)
    if not node or "join" not in node:
        raise UsageError(f"{join_id!r} is not a join node")
    join = node["join"]
    over = join["over"]
    results = read_results(results_dir, over + ([join["activated_by"]] if join.get("activated_by") else []))
    activated = set(over)
    if join.get("activated_by"):
        router = results.get(join["activated_by"])
        if router is None or router.get("status") != "succeeded":
            return {"decision": "BLOCKED", "proceed": False, "policy": join["policy"], "activated": [],
                    "succeeded": [], "gaps": over, "statuses": {},
                    "lines": [f"router {join['activated_by']} has no succeeded result: activation unknown"]}
        activated = set(router.get("activated", []))
        unknown = activated - set(over)
        if unknown:
            raise UsageError(f"router activated branches the join does not know: {sorted(unknown)}")
    states = {}
    for branch in over:
        if branch not in activated:
            states[branch] = "not_activated"
        else:
            states[branch] = results.get(branch, {}).get("status", "blocked")
    branches = [{"id": b, "required": by_id[b].get("required", True)} for b in over]
    conflicts = find_conflicts({b: r for b, r in results.items() if b in activated})
    return evaluate_join(branches, states, join["policy"], join.get("quorum"), conflicts)


# ---------------------------------------------------------------------------
# checkpoint-hint
# ---------------------------------------------------------------------------

NEXT_ACTION = re.compile(r"^#{1,6}\s*Next action\s*$", re.IGNORECASE | re.MULTILINE)


def _next_action(text: str) -> str | None:
    match = NEXT_ACTION.search(text)
    if not match:
        return None
    for line in text[match.end():].splitlines():
        if line.lstrip().startswith("#"):
            break
        if line.strip():
            return line.strip()
    return None


CHECKPOINT_NAMES = ("checkpoint.md", "progress.md")  # progress.md: a companion workflow's ledger


def _checkpoint_in(directory: Path) -> Path | None:
    for name in CHECKPOINT_NAMES:
        if (directory / name).is_file():
            return directory / name
    return None


def open_checkpoints(dirs: list[Path]) -> list[dict]:
    """Run checkpoints whose next action is not `closed`, newest first. A directory may be one run
    (it holds checkpoint.md, or a companion ledger progress.md) or a parent of runs. A file without a
    `Next action` heading is not a checkpoint this tool can read and is skipped."""
    found = []
    for directory in dirs:
        if not directory.is_dir():
            continue
        own = _checkpoint_in(directory)
        candidates = [own] if own else [p for p in (_checkpoint_in(d) for d in sorted(directory.iterdir())
                                                    if d.is_dir()) if p]
        for path in candidates:
            try:
                text = path.read_text(encoding="utf-8")
            except OSError:
                continue
            action = _next_action(text)
            if action is None and path.name != "checkpoint.md":
                continue
            if action and action.lower().rstrip(".").startswith("closed"):
                continue
            found.append({"checkpoint": str(path), "next_action": action or "not recorded",
                          "mtime": path.stat().st_mtime})
    return sorted(found, key=lambda item: item["mtime"], reverse=True)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    sub = parser.add_subparsers(dest="command", required=True)
    p_val = sub.add_parser("validate")
    p_val.add_argument("graph", type=Path)
    p_val.add_argument("--run", type=Path,
                       help="run directory: check run.json and the NodeResults for orchestrator leaf work "
                            "without a recorded reason (warnings only)")
    p_plan = sub.add_parser("plan")
    p_plan.add_argument("graph", type=Path)
    p_plan.add_argument("--harness", choices=sorted(PROFILES), default="generic")
    p_plan.add_argument("--tiers", type=Path,
                        help=f"project tier binding ({TIERS_SCHEMA}); read {DEFAULT_TIERS_FILE} when it exists")
    p_join = sub.add_parser("join")
    p_join.add_argument("graph", type=Path)
    p_join.add_argument("join_id")
    p_join.add_argument("--results", type=Path, required=True, help="directory with <node-id>.result.json files")
    sub.add_parser("profiles")
    p_hint = sub.add_parser("checkpoint-hint", help="name the open run checkpoint to continue from (always exit 0)")
    p_hint.add_argument("--runs", type=Path, nargs="+", default=[DEFAULT_RUNS_DIR],
                        help=f"run directories or parents of run directories (default {DEFAULT_RUNS_DIR})")
    for p in (p_val, p_plan, p_join, p_hint):
        p.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
    try:
        args = parser.parse_args(argv)
    except SystemExit as exit_:
        return 2 if exit_.code else 0
    as_json = getattr(args, "json", False)
    try:
        if args.command == "profiles":
            data = {k: {"label": v["label"], "capabilities": v["caps"],
                        "session": {f: {"class": c, "text": t} for f, (c, t) in v["session"].items()},
                        "models": {f: {"class": c, "text": t} for f, (c, t) in v["models"].items()}}
                    for k, v in PROFILES.items()}
            print(json.dumps(data, indent=2) if as_json else "\n".join(f"{k}: {v['label']}" for k, v in PROFILES.items()))
            return 0
        if args.command == "checkpoint-hint":
            runs = open_checkpoints(args.runs)
            if as_json:
                print(json.dumps({"open": runs}, indent=2))
            elif runs:
                newest = runs[0]
                print(f"Open execution-graph run: read {newest['checkpoint']} before continuing "
                      f"(next action: {newest['next_action']}). Continue from the checkpoint and the "
                      "NodeResults beside it, not from memory of earlier sessions.")
                for other in runs[1:]:
                    print(f"Also open: {other['checkpoint']} (next action: {other['next_action']})")
            return 0
        graph = load_json(args.graph)
        errors, warnings = validate_graph(graph)
        if getattr(args, "run", None):
            warnings.extend(run_record_warnings(graph, args.run))
        if args.command == "validate":
            if as_json:
                print(json.dumps({"ok": not errors, "errors": errors, "warnings": warnings}, indent=2))
            else:
                for e in errors:
                    print(f"error: {e}")
                for w in warnings:
                    print(f"warning: {w}")
                print("valid" if not errors else f"{len(errors)} error(s)")
            return 1 if errors else 0
        if errors:
            print("graph is invalid; run validate first:\n" + "\n".join(errors), file=sys.stderr)
            return 1
        if args.command == "plan":
            tiers_path = args.tiers if args.tiers is not None else DEFAULT_TIERS_FILE
            tiers = load_tiers(tiers_path) if Path(tiers_path).is_file() else None
            plan = plan_graph(graph, args.harness, tiers)
            if as_json:
                print(json.dumps(plan, indent=2))
            else:
                print(f"{plan['graph']} on {plan['profile']}\n  evidence: {plan['evidence']}\n"
                      f"  profile: {plan['profile_note']}\n  fan-out: {plan['fan_out']}\n  tiers: {plan['tiers']}\n"
                      f"  delegation: {plan['delegation']}")
                session = plan["session"]
                if session["context_budget"] is None:
                    print(f"  session: {session['note']}")
                else:
                    print(f"  session: budget {session['context_budget']} tokens; {session['rule']}")
                    if session["fresh_after"]:
                        print(f"    fresh session after: {', '.join(session['fresh_after'])}")
                    for key in ("cap", "fresh", "reinject"):
                        print(f"    {key}: {session[key]}")
                    for note in session["notes"]:
                        print(f"    {note}")
                for step in plan["steps"]:
                    print(f"- {step['id']} ({step['kind']}): {step['dispatch']}")
                    if step.get("model"):
                        print(f"    model: {step['model']}")
                    for line in step["requires"] + step["prefers"] + step["degradations"]:
                        print(f"    {line}")
                    if step.get("assurance"):
                        print(f"    assurance: {step['assurance']}")
                if plan["probes"]:
                    print("probe before running:\n" + "\n".join(f"  - {p}" for p in plan["probes"]))
            return 0
        if args.command == "join":
            if not args.results.is_dir():
                raise UsageError(f"results directory not found: {args.results}")
            decision = join_from_graph(graph, args.join_id, args.results)
            if as_json:
                print(json.dumps(decision, indent=2))
            else:
                print(f"{args.join_id}: {decision['decision']} ({decision['policy']}) -> "
                      f"{'proceed' if decision['proceed'] else 'do not proceed'}")
                for line in decision["lines"]:
                    print(f"  {line}")
            return 0 if decision["proceed"] else 1
    except UsageError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    return 2


if __name__ == "__main__":
    sys.exit(main())
