"""Positive consumer tests for ops/execution/strict_results.py.

Standard library only: run with
``python3 -m unittest discover -s ops/execution/tests -p 'test_strict_results_positive.py' -v``.
"""

import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from ops.execution.strict_results import require_results  # noqa: E402

PARENT = "885e9ebbd5af27efcc230aed23257b77b080df3458bdac8127b1d5f4fce08946"
MODEL = "litellm/ds41-flash-local"


def write_artifact(directory, relative_path, payload):
    """Write bytes under the run directory and return the independently computed SHA-256."""
    target = directory / relative_path
    target.parent.mkdir(parents=True, exist_ok=True)
    data = payload.encode("utf-8") if isinstance(payload, str) else payload
    target.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def write_result(directory, node, result):
    """Write one node-result receipt in the run directory."""
    (directory / f"{node}.result.json").write_text(
        json.dumps(result, sort_keys=True) + "\n", encoding="utf-8"
    )


def lease(node, attempt=1, dispatch=None, parent=PARENT, model=MODEL, activated=None):
    payload = {
        "attempt": attempt,
        "parent": parent,
        "model": model,
        "dispatch": dispatch or f"dispatch-{node}",
    }
    if activated is not None:
        payload["activated"] = list(activated)
    return payload


class StrictResultsPositiveTest(unittest.TestCase):
    def test_admits_complete_matching_results_sorted_by_node_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp)
            nodes = ["gamma", "alpha", "beta"]
            leases = {}
            for node in nodes:
                digest = write_artifact(run_dir, f"artifacts/{node}.txt", f"payload for {node}\n")
                leases[node] = lease(node)
                write_result(
                    run_dir,
                    node,
                    {
                        "schema": "cortex/node-result@1",
                        "node": node,
                        "status": "succeeded",
                        "attempt": 1,
                        "parent": PARENT,
                        "model": MODEL,
                        "dispatch": leases[node]["dispatch"],
                        "artifacts": [
                            {"path": f"artifacts/{node}.txt", "sha256": digest}
                        ],
                    },
                )

            accepted = require_results(run_dir, leases)

            self.assertIsInstance(accepted, list)
            self.assertEqual(accepted, ["alpha", "beta", "gamma"])

    def test_admits_multiple_artifacts_and_exact_attempt_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp)
            first = write_artifact(run_dir, "nested/dir/report.txt", "complete report\n")
            second = write_artifact(run_dir, "root.bin", b"\x00\x01\xffreceipt\n")
            leases = {
                "review-z": lease("review-z", attempt=2, dispatch="dispatch-review-z"),
                "review-a": lease("review-a", attempt=1, dispatch="dispatch-review-a"),
            }
            write_result(
                run_dir,
                "review-z",
                {
                    "schema": "cortex/node-result@1",
                    "node": "review-z",
                    "status": "succeeded",
                    "attempt": 2,
                    "parent": PARENT,
                    "model": MODEL,
                    "dispatch": "dispatch-review-z",
                    "artifacts": [
                        {"path": "nested/dir/report.txt", "sha256": first},
                        {"path": "root.bin", "sha256": second},
                    ],
                },
            )
            write_result(
                run_dir,
                "review-a",
                {
                    "schema": "cortex/node-result@1",
                    "node": "review-a",
                    "status": "succeeded",
                    "attempt": 1,
                    "parent": PARENT,
                    "model": MODEL,
                    "dispatch": "dispatch-review-a",
                    "artifacts": [{"path": "nested/dir/report.txt", "sha256": first}],
                },
            )

            accepted = require_results(run_dir, leases)

            self.assertEqual(accepted, ["review-a", "review-z"])

    def test_admits_router_receipt_matching_trusted_activated_branches(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp)
            digest = write_artifact(run_dir, "route.json", "router decision\n")
            leases = {
                "route": lease("route", activated=["lens-a", "lens-b"]),
                "lens-a": lease("lens-a"),
            }
            for node in ("route", "lens-a"):
                result = {
                    "schema": "cortex/node-result@1",
                    "node": node,
                    "status": "succeeded",
                    "attempt": 1,
                    "parent": PARENT,
                    "model": MODEL,
                    "dispatch": leases[node]["dispatch"],
                    "artifacts": [{"path": "route.json", "sha256": digest}],
                }
                if node == "route":
                    result["activated"] = ["lens-a", "lens-b"]
                write_result(run_dir, node, result)

            self.assertEqual(require_results(run_dir, leases), ["lens-a", "route"])


if __name__ == "__main__":
    unittest.main()
