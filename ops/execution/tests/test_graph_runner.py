"""Unit tests for ops/execution/graph_runner.py: graph rules, harness plans and join decisions.

Standard library only: run with
``python3 -m unittest discover -s ops/execution/tests -p 'test_graph_runner.py' -v``.
"""

import copy
import io
import json
import re
from contextlib import redirect_stdout
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from ops.execution import graph_runner as runner  # noqa: E402

TEMPLATES = ROOT / "ops" / "execution" / "templates"
SCHEMAS = ROOT / "ops" / "execution" / "schemas"
DIAMOND = json.loads((TEMPLATES / "diamond.graph.json").read_text())
BRANCHES = [{"id": "b1", "required": True}, {"id": "b2", "required": True}, {"id": "b3", "required": False}]


def errors_of(graph):
    return runner.validate_graph(graph)[0]


class TemplatesTest(unittest.TestCase):
    def test_every_template_is_valid(self):
        for path in sorted(TEMPLATES.glob("*.graph.json")):
            with self.subTest(path.name):
                self.assertEqual(errors_of(json.loads(path.read_text())), [])

    def test_baseline_template_needs_no_escalation_reason(self):
        graph = json.loads((TEMPLATES / "baseline-loop.graph.json").read_text())
        self.assertEqual(graph["pattern"], "baseline")
        self.assertFalse(any("escalation_reason" in w for w in runner.validate_graph(graph)[1]))

    def test_the_three_templates_validate_with_exit_code_zero(self):
        templates = sorted(TEMPLATES.glob("*.graph.json"))
        self.assertEqual([p.name for p in templates],
                         ["baseline-loop.graph.json", "diamond.graph.json", "swarm-compile.graph.json"])
        for path in templates:
            with self.subTest(path.name):
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(runner.main(["validate", str(path)]), 0)
                self.assertNotIn("error:", out.getvalue())

    def test_swarm_compile_template_has_the_compilation_shape(self):
        graph = json.loads((TEMPLATES / "swarm-compile.graph.json").read_text())
        self.assertEqual(graph["schema"], "cortex/graph@1")
        self.assertTrue(graph["run_dir"].startswith(".cortex/runs/"))
        self.assertEqual(runner.validate_graph(graph), ([], []))
        by_id = {n["id"]: n for n in graph["nodes"]}
        join = next(n for n in graph["nodes"] if "join" in n)
        self.assertEqual(join["join"]["policy"], "ALL_REQUIRED")
        for branch in join["join"]["over"]:
            self.assertEqual(by_id[branch]["kind"], "llm")
            self.assertNotIn("writes", by_id[branch])
        writer = [d for d in graph["write_domains"] if d.get("writer")]
        self.assertEqual([d["id"] for d in writer], ["beliefs"])
        self.assertIn(by_id[writer[0]["writer"]]["kind"], ("tool", "llm"))


class SchemaNamespaceTest(unittest.TestCase):
    def test_every_schema_id_and_const_is_cortex_namespaced(self):
        for path in sorted(SCHEMAS.glob("*.schema.json")):
            with self.subTest(path.name):
                text = path.read_text()
                schema = json.loads(text)
                self.assertTrue(schema["$id"].startswith("cortex/"), schema["$id"])
                self.assertTrue(schema["properties"]["schema"]["const"].startswith("cortex/"))
                self.assertEqual(schema["$id"], schema["properties"]["schema"]["const"])
                for const in re.findall(r'"const"\s*:\s*"([^"]+)"', text):
                    self.assertTrue(const.startswith("cortex/"), const)

    def test_cortex_namespace_prefix_on_schemas(self):
        for path in sorted(SCHEMAS.glob("*.schema.json")):
            with self.subTest(path.name):
                self.assertTrue(json.loads(path.read_text())["$id"].startswith("cortex/"))
        for path in sorted(TEMPLATES.glob("*.graph.json")):
            with self.subTest(path.name):
                self.assertTrue(json.loads(path.read_text())["schema"].startswith("cortex/"))
        for name in ("GRAPH_SCHEMA", "RESULT_SCHEMA", "RUN_RECORD_SCHEMA", "TIERS_SCHEMA"):
            with self.subTest(name):
                self.assertTrue(getattr(runner, name).startswith("cortex/"))


class GraphRulesTest(unittest.TestCase):
    def test_unbounded_cycle_is_rejected(self):
        graph = copy.deepcopy(DIAMOND)
        graph["edges"].append({"from": "integration-check", "to": "snapshot"})
        self.assertTrue(any("unbounded cycle" in e for e in errors_of(graph)))

    def test_bounded_cycle_needs_stop_conditions(self):
        graph = copy.deepcopy(DIAMOND)
        graph["edges"].append({"from": "integration-check", "to": "snapshot", "loop": {"cap": 1, "stop": []}})
        self.assertTrue(any("loop.stop" in e for e in errors_of(graph)))

    def test_branch_of_join_must_not_write(self):
        graph = copy.deepcopy(DIAMOND)
        graph["write_domains"].append({"id": "notes", "writer": "lens-a", "paths": ["notes/**"]})
        next(n for n in graph["nodes"] if n["id"] == "lens-a")["writes"] = "notes"
        self.assertTrue(any("parallel branch" in e for e in errors_of(graph)))

    def test_single_writer_per_domain(self):
        graph = copy.deepcopy(DIAMOND)
        next(n for n in graph["nodes"] if n["id"] == "verify")["writes"] = "workspace"
        self.assertTrue(any("single writer" in e for e in errors_of(graph)))

    def test_join_needs_deadline_and_edges(self):
        graph = copy.deepcopy(DIAMOND)
        join = next(n for n in graph["nodes"] if n["id"] == "join")
        del join["join"]["deadline_s"]
        graph["edges"] = [e for e in graph["edges"] if not (e["from"] == "lens-c" and e["to"] == "join")]
        errs = errors_of(graph)
        self.assertTrue(any("deadline_s" in e for e in errs))
        self.assertTrue(any("no edge into the join" in e for e in errs))

    def test_first_success_over_required_branches_is_rejected(self):
        graph = copy.deepcopy(DIAMOND)
        next(n for n in graph["nodes"] if n["id"] == "join")["join"]["policy"] = "FIRST_SUCCESS"
        self.assertTrue(any("interchangeable" in e for e in errors_of(graph)))

    def test_quorum_bounds(self):
        graph = copy.deepcopy(DIAMOND)
        join = next(n for n in graph["nodes"] if n["id"] == "join")["join"]
        join["policy"], join["quorum"] = "QUORUM", 4
        self.assertTrue(any("QUORUM" in e for e in errors_of(graph)))

    def test_unknown_capability_and_missing_retry_cap(self):
        graph = copy.deepcopy(DIAMOND)
        lens = next(n for n in graph["nodes"] if n["id"] == "lens-a")
        lens["requires"] = ["teleport"]
        del lens["budget"]["retry_cap"]
        errs = errors_of(graph)
        self.assertTrue(any("unknown capability" in e for e in errs))
        self.assertTrue(any("retry_cap" in e for e in errs))

    def test_task_specific_capabilities_are_allowed(self):
        graph = copy.deepcopy(DIAMOND)
        next(n for n in graph["nodes"] if n["id"] == "lens-a")["requires"] = ["mcp:docs-server", "tool:ripgrep"]
        self.assertEqual(errors_of(graph), [])

    def test_templates_keep_judgment_off_the_cheap_tier_and_have_no_warnings(self):
        for path in sorted(TEMPLATES.glob("*.graph.json")):
            with self.subTest(path.name):
                graph = json.loads(path.read_text())
                self.assertEqual(runner.validate_graph(graph), ([], []))
                self.assertIsInstance(graph["orchestrator"]["context_budget"], int)
        tiers = {n["id"]: n.get("model") for n in DIAMOND["nodes"] if "model" in n}
        self.assertEqual((tiers["lens-a"], tiers["verify"], tiers["integrate"]), ("standard", "standard", "standard"))

    def test_judgment_on_cheap_warns_unless_reasoned(self):
        graph = copy.deepcopy(DIAMOND)
        lens = next(n for n in graph["nodes"] if n["id"] == "lens-a")
        lens["model"] = "cheap"
        self.assertTrue(any("lens-a: judgment" in w for w in runner.validate_graph(graph)[1]))
        lens["model_reason"] = "matched the standard tier on 12 of 12 labeled reviews in this project"
        self.assertFalse(any("lens-a: judgment" in w for w in runner.validate_graph(graph)[1]))

    def test_mechanical_work_on_cheap_does_not_warn(self):
        graph = copy.deepcopy(DIAMOND)
        graph["nodes"].insert(1, {"id": "survey", "kind": "llm", "model": "cheap", "context": "fresh",
                                  "role": "list files touching the API and count call sites",
                                  "outputs": ["paths and counts"], "budget": {"retry_cap": 0, "max_steps": 20}})
        self.assertFalse(any("survey" in w for w in runner.validate_graph(graph)[1]))

    def test_tier_on_shared_context_node_warns(self):
        graph = json.loads((TEMPLATES / "baseline-loop.graph.json").read_text())
        next(n for n in graph["nodes"] if n["id"] == "implement")["model"] = "cheap"
        self.assertTrue(any("shared-context" in w for w in runner.validate_graph(graph)[1]))

    def test_renamed_expensive_tier_warns(self):
        graph = copy.deepcopy(DIAMOND)
        next(n for n in graph["nodes"] if n["id"] == "lens-a")["model"] = "expensive"
        self.assertTrue(any("renamed" in w for w in runner.validate_graph(graph)[1]))

    def test_missing_orchestrator_budget_warns_beyond_the_baseline(self):
        graph = copy.deepcopy(DIAMOND)
        del graph["orchestrator"]
        self.assertTrue(any("context_budget" in w for w in runner.validate_graph(graph)[1]))
        base = json.loads((TEMPLATES / "baseline-loop.graph.json").read_text())
        del base["orchestrator"]
        self.assertFalse(any("context_budget" in w for w in runner.validate_graph(base)[1]))

    def test_orchestrator_block_is_checked(self):
        graph = copy.deepcopy(DIAMOND)
        graph["orchestrator"] = {"context_budget": "lots", "fresh_after": ["nowhere"]}
        errs = errors_of(graph)
        self.assertTrue(any("context_budget must be" in e for e in errs))
        self.assertTrue(any("'nowhere' is not a node" in e for e in errs))

    def test_required_check_beside_model_branches_warns(self):
        graph = copy.deepcopy(DIAMOND)
        graph["nodes"].insert(1, {"id": "tests", "kind": "check", "role": "run the suite", "context": "none",
                                  "run": [["make", "test"]], "budget": {"retry_cap": 1, "deadline_s": 600}})
        graph["edges"] += [{"from": "snapshot", "to": "tests"}, {"from": "tests", "to": "join"}]
        next(n for n in graph["nodes"] if n["id"] == "join")["join"]["over"].append("tests")
        warnings = runner.validate_graph(graph)[1]
        self.assertTrue(any("tests" in w and "preflight" in w for w in warnings), warnings)

    def test_check_that_precedes_the_model_branches_does_not_warn(self):
        graph = copy.deepcopy(DIAMOND)
        graph["nodes"].insert(1, {"id": "preflight", "kind": "check", "role": "run the suite before any lens",
                                  "context": "none", "run": [["<test command>"]],
                                  "budget": {"retry_cap": 0, "deadline_s": 600}})
        graph["edges"] += [{"from": "snapshot", "to": "preflight"},
                           {"from": "preflight", "to": "lens-a"},
                           {"from": "preflight", "to": "lens-b"},
                           {"from": "preflight", "to": "lens-c"},
                           {"from": "preflight", "to": "join"}]
        next(n for n in graph["nodes"] if n["id"] == "join")["join"]["over"].append("preflight")
        self.assertEqual(errors_of(graph), [])
        self.assertFalse(any("preflight" in w for w in runner.validate_graph(graph)[1]))

    def test_escalation_without_reason_warns(self):
        graph = copy.deepcopy(DIAMOND)
        graph["escalation_reason"] = None
        self.assertTrue(any("escalation_reason" in w for w in runner.validate_graph(graph)[1]))

    def test_unknown_pattern_code_warns(self):
        graph = copy.deepcopy(DIAMOND)
        graph["pattern"] = "CG-42"
        self.assertTrue(any("documented code" in w for w in runner.validate_graph(graph)[1]))
        graph["pattern"] = "CG-11"
        self.assertFalse(any("documented code" in w for w in runner.validate_graph(graph)[1]))

    def test_a_fresh_model_node_needs_a_call_cap(self):
        graph = copy.deepcopy(DIAMOND)
        lens = next(n for n in graph["nodes"] if n["id"] == "lens-a")
        lens["budget"] = {"retry_cap": 1, "deadline_s": 600}
        self.assertTrue(any("lens-a" in w and "call cap" in w for w in runner.validate_graph(graph)[1]))
        lens["budget"] = {"retry_cap": 1, "max_steps": 120}
        self.assertFalse(any("lens-a" in w and "call cap" in w for w in runner.validate_graph(graph)[1]))

    def test_a_check_node_needs_no_call_cap(self):
        graph = copy.deepcopy(DIAMOND)
        verify = next(n for n in graph["nodes"] if n["id"] == "verify")
        verify["budget"] = {"retry_cap": 1, "deadline_s": 600}
        self.assertFalse(any("verify" in w and "call cap" in w for w in runner.validate_graph(graph)[1]))


class JoinTest(unittest.TestCase):
    def decide(self, states, policy="ALL_REQUIRED", quorum=None, conflicts=None):
        return runner.evaluate_join(BRANCHES, states, policy, quorum, conflicts)

    def test_complete_is_satisfied(self):
        d = self.decide({"b1": "succeeded", "b2": "succeeded", "b3": "succeeded"})
        self.assertEqual((d["decision"], d["proceed"]), ("SATISFIED", True))

    def test_skipped_required_blocks_under_every_obligation_policy(self):
        states = {"b1": "skipped", "b2": "succeeded", "b3": "succeeded"}
        for policy, quorum in (("ALL_REQUIRED", None), ("QUORUM", 2)):
            with self.subTest(policy):
                d = self.decide(states, policy, quorum)
                self.assertEqual((d["decision"], d["proceed"]), ("BLOCKED", False))

    def test_optional_failure_degrades_with_gap(self):
        d = self.decide({"b1": "succeeded", "b2": "succeeded", "b3": "failed"})
        self.assertEqual((d["decision"], d["proceed"], d["gaps"]), ("DEGRADED", True, ["b3"]))

    def test_timeout_and_no_capability_block(self):
        for status in ("timed_out", "no_capability", "blocked", "failed"):
            with self.subTest(status):
                self.assertFalse(self.decide({"b1": "succeeded", "b2": status, "b3": "succeeded"})["proceed"])

    def test_not_applicable_counts_as_met(self):
        d = self.decide({"b1": "succeeded", "b2": "not_applicable", "b3": "succeeded"})
        self.assertEqual(d["decision"], "SATISFIED")

    def test_not_activated_branches_are_excluded(self):
        d = self.decide({"b1": "succeeded", "b2": "not_activated", "b3": "not_activated"})
        self.assertEqual((d["decision"], d["activated"]), ("SATISFIED", ["b1"]))

    def test_missing_result_is_blocked_not_passed(self):
        d = self.decide({"b1": "succeeded", "b3": "succeeded"})
        self.assertEqual(d["statuses"]["b2"], "blocked")
        self.assertFalse(d["proceed"])

    def test_collect_all_reports_partial(self):
        d = self.decide({"b1": "succeeded", "b2": "timed_out", "b3": "succeeded"}, "COLLECT_ALL")
        self.assertEqual((d["decision"], d["proceed"], d["gaps"]), ("PARTIAL", True, ["b2"]))

    def test_quorum_counts_successes(self):
        branches = [{"id": i, "required": False} for i in ("j1", "j2", "j3")]
        met = runner.evaluate_join(branches, {"j1": "succeeded", "j2": "succeeded", "j3": "failed"}, "QUORUM", 2)
        below = runner.evaluate_join(branches, {"j1": "succeeded", "j2": "failed", "j3": "failed"}, "QUORUM", 2)
        self.assertEqual((met["decision"], below["decision"]), ("QUORUM_MET", "BELOW_QUORUM"))
        self.assertFalse(below["proceed"])

    def test_first_success(self):
        branches = [{"id": i, "required": False} for i in ("m1", "m2")]
        won = runner.evaluate_join(branches, {"m1": "failed", "m2": "succeeded"}, "FIRST_SUCCESS")
        lost = runner.evaluate_join(branches, {"m1": "failed", "m2": "timed_out"}, "FIRST_SUCCESS")
        self.assertEqual((won["decision"], lost["decision"]), ("FIRST_SUCCESS", "ALL_FAILED"))

    def test_conflict_overrides_policy(self):
        conflict = [{"target": "a.css", "a": "b1", "b": "b3", "verdicts": ["violation", "ok"]}]
        for policy in runner.POLICIES:
            with self.subTest(policy):
                d = self.decide({"b1": "succeeded", "b2": "succeeded", "b3": "succeeded"}, policy, 2, conflict)
                self.assertEqual((d["decision"], d["proceed"]), ("CONFLICT", False))


class JoinFromFilesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, node, status, **extra):
        data = {"schema": runner.RESULT_SCHEMA, "node": node, "status": status, **extra}
        (self.dir / f"{node}.result.json").write_text(json.dumps(data))

    def test_conflicting_findings_stop_the_join(self):
        self.write("lens-a", "succeeded", findings=[{"target": "x.py", "verdict": "violation"}])
        self.write("lens-b", "succeeded", findings=[{"target": "x.py", "verdict": "ok"}])
        self.write("lens-c", "succeeded")
        self.assertEqual(runner.join_from_graph(DIAMOND, "join", self.dir)["decision"], "CONFLICT")

    def test_same_subject_at_different_targets_conflicts(self):
        self.write("lens-a", "succeeded", findings=[{"target": "api.yaml:120", "subject": "rule-7", "verdict": "drift"}])
        self.write("lens-b", "succeeded", findings=[{"target": "api.yaml:140", "subject": "rule-7", "verdict": "risk"}])
        self.write("lens-c", "succeeded")
        decision = runner.join_from_graph(DIAMOND, "join", self.dir)
        self.assertEqual(decision["decision"], "CONFLICT")
        self.assertTrue(any("rule-7" in line for line in decision["lines"]))

    def test_different_subjects_on_one_target_do_not_conflict(self):
        self.write("lens-a", "succeeded", findings=[{"target": "x.py:3", "subject": "rule-1", "verdict": "violation"}])
        self.write("lens-b", "succeeded", findings=[{"target": "x.py:3", "subject": "rule-2", "verdict": "ok"}])
        self.write("lens-c", "succeeded")
        self.assertEqual(runner.join_from_graph(DIAMOND, "join", self.dir)["decision"], "SATISFIED")

    def test_router_activation(self):
        graph = copy.deepcopy(DIAMOND)
        graph["nodes"].insert(1, {"id": "route", "kind": "llm", "role": "pick lenses", "budget": {"retry_cap": 0, "max_steps": 5}})
        next(n for n in graph["nodes"] if n["id"] == "join")["join"]["activated_by"] = "route"
        self.write("route", "succeeded", activated=["lens-a"])
        self.write("lens-a", "succeeded")
        decision = runner.join_from_graph(graph, "join", self.dir)
        self.assertEqual((decision["decision"], decision["activated"]), ("SATISFIED", ["lens-a"]))

    def test_invalid_status_is_a_usage_error(self):
        self.write("lens-a", "passed")
        with self.assertRaises(runner.UsageError):
            runner.join_from_graph(DIAMOND, "join", self.dir)


class PlanAndCliTest(unittest.TestCase):
    def test_generic_profile_degrades_fresh_context(self):
        plan = runner.plan_graph(DIAMOND, "generic")
        lens = next(s for s in plan["steps"] if s["id"] == "lens-a")
        self.assertEqual(lens["dispatch"], "sequential-shared-context")
        self.assertTrue(any("independence is NOT provided" in d for d in lens["degradations"]))
        self.assertIn("sequential", plan["fan_out"])

    def test_core_profiles_dispatch_fresh_children(self):
        for harness in ("opencode", "claude-code"):
            with self.subTest(harness):
                lens = next(s for s in runner.plan_graph(DIAMOND, harness)["steps"] if s["id"] == "lens-a")
                self.assertIn("fresh-context child", lens["dispatch"])

    def test_plan_says_the_profile_is_the_callers_choice(self):
        for harness in runner.PROFILES:
            with self.subTest(harness):
                self.assertIn("confirm", runner.plan_graph(DIAMOND, harness)["profile_note"])

    def test_pi_needs_extension_probe(self):
        plan = runner.plan_graph(DIAMOND, "pi")
        self.assertTrue(any("extension" in p for p in plan["probes"]))

    def test_mcp_requirement_is_always_probed(self):
        graph = copy.deepcopy(DIAMOND)
        next(n for n in graph["nodes"] if n["id"] == "lens-a")["requires"] = ["mcp:docs-server"]
        for harness in runner.PROFILES:
            with self.subTest(harness):
                self.assertIn("lens-a: mcp:docs-server configured?", runner.plan_graph(graph, harness)["probes"])

    def test_writer_assurance_is_never_claimed_without_mediation(self):
        writer = next(s for s in runner.plan_graph(DIAMOND, "pi")["steps"] if s["id"] == "integrate")
        self.assertTrue(writer["assurance"].startswith("guided"))

    def test_session_plan_names_the_harness_setting(self):
        expected = {"claude-code": "autoCompactWindow: 400000", "pi": "reserveTokens", "opencode": "compaction.buffer",
                    "generic": "unverified"}
        for harness, text in expected.items():
            with self.subTest(harness):
                session = runner.plan_graph(DIAMOND, harness)["session"]
                self.assertEqual(session["context_budget"], 400000)
                self.assertIn(text, session["cap"])

    def test_session_plan_computes_from_the_orchestrator_window(self):
        tiers = {"schema": runner.TIERS_SCHEMA, "orchestrator": {"model": "p/strong", "context_window": 1_000_000},
                 "tiers": {"standard": {"model": "p/standard"}}}
        self.assertIn("computed: compaction.reserveTokens = 600000", runner.plan_graph(DIAMOND, "pi", tiers)["session"]["notes"])
        self.assertIn("computed: compaction.buffer = 600000 (V2)", runner.plan_graph(DIAMOND, "opencode", tiers)["session"]["notes"])
        tiers["orchestrator"]["context_window"] = 200_000
        self.assertTrue(any("lower the budget" in n for n in runner.plan_graph(DIAMOND, "pi", tiers)["session"]["notes"]))

    def test_plan_without_budget_says_unbounded(self):
        graph = copy.deepcopy(DIAMOND)
        del graph["orchestrator"]
        self.assertIsNone(runner.plan_graph(graph, "opencode")["session"]["context_budget"])

    def test_plan_binds_tiers_and_flags_unbound_or_unpinned(self):
        graph = copy.deepcopy(DIAMOND)
        lens_c = next(n for n in graph["nodes"] if n["id"] == "lens-c")
        del lens_c["model"]
        tiers = {"schema": runner.TIERS_SCHEMA, "tiers": {"standard": {"model": "local/coder", "agent": "general",
                                                                       "cost": "local, no per-token cost"}}}
        plan = runner.plan_graph(graph, "opencode", tiers)
        steps = {s["id"]: s for s in plan["steps"]}
        self.assertIn("standard -> local/coder (agent general, cost local, no per-token cost)", steps["lens-a"]["model"])
        self.assertTrue(steps["lens-c"]["model"].startswith("unpinned"))
        self.assertTrue(any("pin a tier" in d for d in steps["lens-c"]["degradations"]))
        self.assertNotIn("model", steps["join"])
        unbound = runner.plan_graph(graph, "opencode")
        self.assertIn("lens-a: bind tier 'standard' in the project's tier file (cortex/tiers@1)", unbound["probes"])

    def test_claude_code_flags_non_claude_child_models(self):
        tiers = {"schema": runner.TIERS_SCHEMA, "tiers": {"standard": {"model": "local/coder"}}}
        lens = next(s for s in runner.plan_graph(DIAMOND, "claude-code", tiers)["steps"] if s["id"] == "lens-a")
        self.assertTrue(any("gateway" in d for d in lens["degradations"]))

    def test_shared_context_steps_run_on_the_orchestrator_model(self):
        graph = json.loads((TEMPLATES / "baseline-loop.graph.json").read_text())
        implement = next(s for s in runner.plan_graph(graph, "opencode")["steps"] if s["id"] == "implement")
        self.assertIn("orchestrator's model", implement["model"])

    def test_tier_file_is_validated(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "tiers.json"
            path.write_text(json.dumps({"schema": runner.TIERS_SCHEMA, "tiers": {"premium": {"model": "x"}}}))
            with self.assertRaises(runner.UsageError):
                runner.load_tiers(path)
            path.write_text(json.dumps({"schema": runner.TIERS_SCHEMA, "tiers": {"cheap": {"model": "local/coder"}}}))
            self.assertEqual(runner.load_tiers(path)["tiers"]["cheap"]["model"], "local/coder")

    def test_profiles_carry_session_and_model_rows(self):
        for harness, profile in runner.PROFILES.items():
            with self.subTest(harness):
                self.assertEqual(set(profile["session"]), {"cap", "fresh", "reinject"})
                self.assertEqual(set(profile["models"]), {"bind", "unpinned", "child_cap", "delegate"})

    def test_plan_names_the_delegation_primitive(self):
        for harness, expected in (("opencode", "subagent"), ("claude-code", "Task"), ("pi", "subagent"),
                                  ("generic", "child process")):
            with self.subTest(harness):
                plan = runner.plan_graph(DIAMOND, harness)
                self.assertIn(expected, plan["delegation"])
                self.assertIn(plan["delegation"].split(":")[0],
                              ("core", "extension", "unverified"))

    def test_cli_exit_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            graph = copy.deepcopy(DIAMOND)
            graph["id"] = "skipped-branch"
            graph_path = work / "graph.json"
            graph_path.write_text(json.dumps(graph))
            run = work / "run"
            run.mkdir()
            (run / "lens-a.result.json").write_text(json.dumps(
                {"schema": runner.RESULT_SCHEMA, "node": "lens-a", "status": "skipped",
                 "reason": "the lens brief was missing, so the analysis did not run"}))
            (run / "lens-b.result.json").write_text(json.dumps(
                {"schema": runner.RESULT_SCHEMA, "node": "lens-b", "status": "succeeded"}))
            with redirect_stdout(io.StringIO()):
                self.assertEqual(runner.main(["validate", str(TEMPLATES / "diamond.graph.json")]), 0)
                self.assertEqual(runner.main(["join", str(graph_path), "join", "--results", str(run)]), 1)
                self.assertEqual(runner.main(["plan", str(TEMPLATES / "diamond.graph.json"), "--harness", "nope"]), 2)
            out = io.StringIO()
            with redirect_stdout(out):
                runner.main(["--json", "join", str(graph_path), "join", "--results", str(run)])
            self.assertEqual(json.loads(out.getvalue())["decision"], "BLOCKED")

    def test_profiles_and_checkpoint_hint_exit_zero(self):
        with redirect_stdout(io.StringIO()):
            self.assertEqual(runner.main(["profiles"]), 0)
            self.assertEqual(runner.main(["checkpoint-hint", "--runs", str(Path(tempfile.gettempdir()) / "absent")]), 0)


DELEGATION_GRAPH = {
    "schema": "cortex/graph@1",
    "id": "delegation-run",
    "pattern": "CG-01",
    "outcome": "Add the missing behavior with a test, keeping the orchestrator's own reading small.",
    "finish_condition": "The test gate passes and the record is written.",
    "escalation_reason": "The records must be digested before the change is specified.",
    "orchestrator": {"context_budget": 400000},
    "nodes": [
        {"id": "survey", "kind": "llm", "model": "cheap", "context": "fresh",
         "role": "read the records and return a digest of at most 40 lines", "budget": {"retry_cap": 0, "max_steps": 20}},
        {"id": "implement", "kind": "llm", "model": "standard", "context": "fresh",
         "role": "implement the change from the brief", "budget": {"retry_cap": 0, "max_steps": 60}},
        {"id": "decide", "kind": "llm", "model": "orchestrator", "context": "shared",
         "role": "rule on the two conflicting findings and record the decision", "budget": {"retry_cap": 0, "max_steps": 5}},
    ],
    "edges": [{"from": "survey", "to": "implement"}, {"from": "implement", "to": "decide"}],
}


class RunRecordTest(unittest.TestCase):
    """Leaf work in the orchestrator's own context is the exception; the run record carries the reason."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.run = Path(self.tmp.name)
        self.graph = copy.deepcopy(DELEGATION_GRAPH)

    def tearDown(self):
        self.tmp.cleanup()

    def result(self, node, dispatch, status="succeeded"):
        (self.run / f"{node}.result.json").write_text(json.dumps(
            {"schema": runner.RESULT_SCHEMA, "node": node, "status": status, "dispatch": dispatch}))

    def record(self, ledger=None, **share):
        record = {
            "schema": runner.RUN_RECORD_SCHEMA, "run": "r-1", "graph": "delegation-run",
            "tiers": {"cheap": "local/scout", "standard": "provider/mid"},
            "orchestratorShare": share}
        if ledger is not None:
            record["nodes"] = ledger
        (self.run / "run.json").write_text(json.dumps(record))

    def warnings(self):
        return runner.run_record_warnings(self.graph, self.run)

    def test_leaf_work_in_the_orchestrator_warns(self):
        self.result("implement", "current context")
        self.record(tool_calls={"orchestrator": 61, "children": 4})
        found = self.warnings()
        self.assertTrue(any("implement" in w and "leaf work" in w for w in found), found)

    def test_a_recorded_reason_silences_the_warning(self):
        self.result("implement", "current context")
        self.record(leaf_work=[{"node": "implement", "work": "implementation",
                                "reason": "the harness has no delegation primitive"}])
        self.assertFalse(any("leaf work" in w for w in self.warnings()))

    def test_one_run_level_reason_covers_its_leaf_work(self):
        self.result("implement", "current context")
        self.record(reason="harness without a delegation primitive; the plan records the degradation")
        self.assertFalse(any("leaf work" in w for w in self.warnings()))

    def test_a_leaf_work_entry_without_a_reason_warns(self):
        self.record(leaf_work=[{"node": "implement", "work": "implementation"}])
        self.assertTrue(any("no reason" in w for w in self.warnings()), self.warnings())

    def test_dispatched_children_do_not_warn(self):
        self.result("survey", "fresh-context child")
        self.result("implement", "fresh-context child")
        self.record(tool_calls={"orchestrator": 9, "children": 40},
                    tokens={"orchestrator": 180000, "children": 640000})
        self.assertEqual(self.warnings(), [])

    def test_judgment_in_the_orchestrator_does_not_warn(self):
        self.result("decide", "current context")
        self.record()
        self.assertEqual(self.warnings(), [])

    def test_a_run_without_leaf_work_or_record_is_silent(self):
        self.result("survey", "fresh-context child")
        self.assertEqual(self.warnings(), [])
        with self.assertRaises(runner.UsageError):
            runner.run_record_warnings(self.graph, self.run / "absent")

    def test_the_record_schema_is_named_when_it_is_not_the_run_record(self):
        (self.run / "run.json").write_text(json.dumps({"schema": runner.GRAPH_SCHEMA}))
        self.assertTrue(any("cortex/run-record@1" in w for w in self.warnings()), self.warnings())

    def test_a_share_counted_only_in_calls_warns(self):
        self.result("implement", "fresh-context child")
        self.record(tool_calls={"orchestrator": 31, "children": 88})
        self.assertTrue(any("share" in w and "tokens" in w for w in self.warnings()), self.warnings())
        self.record(tool_calls={"orchestrator": 31, "children": 88},
                    tokens={"orchestrator": 180000, "children": 640000})
        self.assertFalse(any("share" in w for w in self.warnings()), self.warnings())

    def test_a_node_ledger_entry_without_figures_warns(self):
        self.record(ledger=[{"node": "implement"}],
                    tokens={"orchestrator": 180000, "children": 640000})
        self.assertTrue(any("implement" in w and "ledger" in w for w in self.warnings()), self.warnings())
        self.record(ledger=[{"node": "implement", "calls": 120, "input_tokens": 24000,
                             "cache_read_tokens": 100000, "output_tokens": 9000}],
                    tokens={"orchestrator": 180000, "children": 640000})
        self.assertFalse(any("ledger" in w for w in self.warnings()), self.warnings())

    def test_a_node_ledger_must_be_a_list(self):
        self.record(ledger={"implement": {"calls": 120}},
                    tokens={"orchestrator": 180000, "children": 640000})
        self.assertTrue(any("nodes" in w and "list" in w for w in self.warnings()), self.warnings())

    def test_a_node_that_ran_on_an_unbound_model_warns(self):
        """A ten-node fan-out meant for a free local tier ran on a hosted expensive model: the agent profile
        carried its own model, the dispatch's choice never reached the child."""
        self.record(ledger=[{"node": "survey", "model": "local/scout", "calls": 40,
                             "input_tokens": 12000, "output_tokens": 900},
                            {"node": "implement", "model": "hosted/expensive", "calls": 90,
                             "input_tokens": 40000, "output_tokens": 9000}],
                    tokens={"orchestrator": 180000, "children": 640000})
        found = self.warnings()
        self.assertTrue(any("implement" in w and "hosted/expensive" in w for w in found), found)

    def test_a_node_that_ran_on_a_model_other_than_its_tier_warns(self):
        self.graph["tiers"] = None
        self.record(ledger=[{"node": "survey", "model": "provider/mid", "calls": 40,
                             "input_tokens": 12000, "output_tokens": 900}],
                    tokens={"orchestrator": 180000, "children": 640000})
        found = self.warnings()
        self.assertTrue(any("survey" in w and "tier cheap" in w for w in found), found)

    def test_a_matched_binding_is_silent(self):
        self.record(ledger=[{"node": "survey", "model": "local/scout", "calls": 40,
                             "input_tokens": 12000, "output_tokens": 900},
                            {"node": "implement", "model": "provider/mid", "calls": 90,
                             "input_tokens": 40000, "output_tokens": 9000}],
                    tokens={"orchestrator": 180000, "children": 640000})
        self.assertEqual(self.warnings(), [])

    def test_a_ledger_without_models_warns(self):
        self.record(ledger=[{"node": "survey", "calls": 40, "input_tokens": 12000}],
                    tokens={"orchestrator": 180000, "children": 640000})
        self.assertTrue(any("no model" in w for w in self.warnings()), self.warnings())

    def test_a_fan_out_without_cost_notes_warns(self):
        graph = copy.deepcopy(DELEGATION_GRAPH)
        graph["nodes"] = [{"id": f"n{i}", "kind": "llm", "model": "standard", "context": "fresh",
                           "role": f"author {i}", "budget": {"retry_cap": 0, "max_steps": 20}}
                          for i in range(4)]
        graph["edges"] = []
        ledger = [{"node": f"n{i}", "model": "provider/mid", "calls": 10, "input_tokens": 1000}
                  for i in range(4)]
        self.record(ledger=ledger, tokens={"orchestrator": 1, "children": 1})
        self.assertTrue(any("cost note" in w for w in runner.run_record_warnings(graph, self.run)))
        record = json.loads((self.run / "run.json").read_text())
        record["tiers"]["standard"] = {"model": "provider/mid", "cost": "hosted, metered per token"}
        (self.run / "run.json").write_text(json.dumps(record))
        self.assertFalse(any("cost note" in w for w in runner.run_record_warnings(graph, self.run)))

    def test_the_warning_is_not_an_error_in_the_cli(self):
        self.result("implement", "current context")
        self.record()
        graph_path = self.run / "graph.json"
        graph_path.write_text(json.dumps(self.graph))
        out = io.StringIO()
        with redirect_stdout(out):
            code = runner.main(["validate", str(graph_path), "--run", str(self.run)])
        self.assertEqual(code, 0)
        self.assertIn("warning:", out.getvalue())
        self.assertIn("leaf work", out.getvalue())
        with redirect_stdout(io.StringIO()):
            self.assertEqual(runner.main(["validate", str(graph_path), "--run", str(self.run / "absent")]), 2)


class CheckpointHintTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.runs = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def checkpoint(self, run_id, next_action):
        run = self.runs / run_id
        run.mkdir()
        (run / "checkpoint.md").write_text(f"# Run checkpoint: {run_id}\n\n## Next action\n\n{next_action}\n")

    def hint(self, *dirs):
        out = io.StringIO()
        with redirect_stdout(out):
            code = runner.main(["checkpoint-hint", "--runs", *map(str, dirs)])
        return code, out.getvalue()

    def test_open_run_is_named_and_closed_runs_are_not(self):
        self.checkpoint("r1", "closed")
        self.checkpoint("r2", "dispatch lens-b after the preflight passed")
        code, text = self.hint(self.runs)
        self.assertEqual(code, 0)
        self.assertIn("r2/checkpoint.md", text)
        self.assertIn("dispatch lens-b", text)
        self.assertNotIn("r1/checkpoint.md", text)

    def test_single_run_directory_is_accepted(self):
        self.checkpoint("r3", "run integration-check")
        self.assertIn("r3/checkpoint.md", self.hint(self.runs / "r3")[1])

    def test_companion_ledger_counts_only_with_a_next_action(self):
        ledger = self.runs / "plan-a"
        ledger.mkdir()
        (ledger / "progress.md").write_text("# ledger\n\nTask 1: complete\n")
        self.assertEqual(self.hint(self.runs), (0, ""))
        (ledger / "progress.md").write_text("# ledger\n\nTask 1: complete\n\n## Next action\n\nDispatch Task 2\n")
        self.assertIn("plan-a/progress.md", self.hint(self.runs)[1])

    def test_open_runs_are_found_through_a_parent_and_a_nested_run(self):
        nested = self.runs / "runs" / "r-0412"
        nested.mkdir(parents=True)
        (nested / "checkpoint.md").write_text(
            "# Run checkpoint: r-0412\n\n## Next action\n\nRe-dispatch implement, then run test-gate.\n")
        self.assertIn("r-0412/checkpoint.md", self.hint(self.runs / "runs")[1])
        self.assertEqual(self.hint(self.runs)[1], "")

    def test_nothing_open_or_missing_directory_prints_nothing_and_exits_zero(self):
        self.checkpoint("r1", "Closed.")
        self.assertEqual(self.hint(self.runs), (0, ""))
        self.assertEqual(self.hint(self.runs / "absent"), (0, ""))


if __name__ == "__main__":
    unittest.main()
