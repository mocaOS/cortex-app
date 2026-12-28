"""Negative consumer tests for ops/execution/strict_results.py.

Discriminating counterexamples: a schema-valid receipt that names a foreign
node id, and a schema-valid receipt whose status is ``not_applicable``. Both
are paired with a matched recovery control built from the same fixture and
minimally corrected.

The generic runner treats ``not_applicable`` as met at joins
(ops/execution/graph_runner.py:842-874); strict_results.require_results must
reject it, as well as a foreign node id, with ValueError.

Run with:
``python3 -m unittest ops.execution.tests.test_strict_results_negative -v``.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from ops.execution import strict_results  # noqa: E402

PARENT = "885e9ebbd5af27efcc230aed23257b77b080df3458bdac8127b1d5f4fce08946"
MODEL = "litellm/ds41-flash-local"


def lease(attempt=1, model=MODEL, dispatch="dispatch-alpha", activated=None):
    payload = {
        "attempt": attempt,
        "parent": PARENT,
        "model": model,
        "dispatch": dispatch,
    }
    if activated is not None:
        payload["activated"] = list(activated)
    return payload


class StrictResultsNegativeTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="strict-results-neg-")
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.artifact = self.dir / "out.txt"
        self.artifact.write_text("verified artifact\n", encoding="utf-8")

    def receipt(self, node, *, attempt=1, model=MODEL, dispatch="dispatch-alpha",
                status="succeeded"):
        payload = {
            "schema": "cortex/node-result@1",
            "node": node,
            "status": status,
            "attempt": attempt,
            "parent": PARENT,
            "model": model,
            "dispatch": dispatch,
            "artifacts": [
                {
                    "path": "out.txt",
                    "sha256": hashlib.sha256(self.artifact.read_bytes()).hexdigest(),
                }
            ],
        }
        if status != "succeeded":
            payload["reason"] = "not required for this task"
        return payload

    def write_result(self, key, payload):
        (self.dir / f"{key}.result.json").write_text(
            json.dumps(payload), encoding="utf-8"
        )

    def test_matched_control_complete_matching_results_sorted(self):
        leases = {
            "zeta": lease(dispatch="dispatch-zeta"),
            "alpha": lease(dispatch="dispatch-alpha"),
        }
        for key in ("zeta", "alpha"):
            self.write_result(key, self.receipt(key, dispatch=leases[key]["dispatch"]))
        self.assertEqual(
            strict_results.require_results(self.dir, leases), ["alpha", "zeta"]
        )

    def test_foreign_node_id_is_rejected(self):
        leases = {"alpha": lease()}
        # A schema-valid receipt whose node field names a different node.
        self.write_result("alpha", self.receipt("beta"))
        with self.assertRaises(ValueError):
            strict_results.require_results(self.dir, leases)

    def test_foreign_node_id_matched_recovery_control(self):
        leases = {"alpha": lease()}
        self.write_result("alpha", self.receipt("alpha"))
        self.assertEqual(strict_results.require_results(self.dir, leases), ["alpha"])

    def test_required_not_applicable_is_rejected(self):
        leases = {"alpha": lease()}
        # Every other field matches; only the terminal status is not_applicable.
        self.write_result("alpha", self.receipt("alpha", status="not_applicable"))
        with self.assertRaises(ValueError):
            strict_results.require_results(self.dir, leases)

    def test_required_not_applicable_matched_recovery_control(self):
        leases = {"alpha": lease()}
        self.write_result("alpha", self.receipt("alpha", status="succeeded"))
        self.assertEqual(strict_results.require_results(self.dir, leases), ["alpha"])

    def test_router_activated_branch_mismatches_rejected_with_recovery(self):
        leases = {"route": lease(dispatch="dispatch-route", activated=["lens-a"])}
        payload = self.receipt("route", dispatch="dispatch-route")
        payload["activated"] = ["lens-a"]
        self.write_result("route", payload)
        self.assertEqual(strict_results.require_results(self.dir, leases), ["route"])

        for bad_activated in (
            ["lens-b"],              # swapped branch id
            ["lens-a", "lens-a"],    # duplicate activation
            ["lens-a", "lens-b"],    # unexpected extra branch id
            None,                    # missing activation
            ["lens-a", "lens-b"][::-1],  # order mismatch
        ):
            receipt = dict(payload)
            if bad_activated is None:
                receipt.pop("activated")
            else:
                receipt["activated"] = bad_activated
            self.write_result("route", receipt)
            with self.assertRaises(ValueError):
                strict_results.require_results(self.dir, leases)

        payload["activated"] = ["lens-a"]
        self.write_result("route", payload)
        self.assertEqual(strict_results.require_results(self.dir, leases), ["route"])

    def test_unexpected_activated_branch_ids_for_unactivated_lease_rejected(self):
        leases = {"alpha": lease()}
        payload = self.receipt("alpha")
        payload["activated"] = ["lens-a"]
        self.write_result("alpha", payload)
        with self.assertRaises(ValueError):
            strict_results.require_results(self.dir, leases)
        payload.pop("activated")
        self.write_result("alpha", payload)
        self.assertEqual(strict_results.require_results(self.dir, leases), ["alpha"])

    def test_swapped_receipt_filenames_rejected_with_restored_control(self):
        leases = {
            "alpha": lease(dispatch="dispatch-alpha"),
            "beta": lease(dispatch="dispatch-beta", activated=["lens-a"]),
        }
        alpha_payload = self.receipt("alpha", dispatch="dispatch-alpha")
        beta_payload = self.receipt("beta", dispatch="dispatch-beta")
        beta_payload["activated"] = ["lens-a"]
        self.write_result("alpha", alpha_payload)
        self.write_result("beta", beta_payload)
        self.assertEqual(strict_results.require_results(self.dir, leases), ["alpha", "beta"])

        alpha_path = self.dir / "alpha.result.json"
        beta_path = self.dir / "beta.result.json"
        alpha_bytes = alpha_path.read_bytes()
        beta_bytes = beta_path.read_bytes()
        alpha_path.write_bytes(beta_bytes)
        beta_path.write_bytes(alpha_bytes)
        with self.assertRaises(ValueError):
            strict_results.require_results(self.dir, leases)
        alpha_path.write_bytes(alpha_bytes)
        beta_path.write_bytes(beta_bytes)
        self.assertEqual(strict_results.require_results(self.dir, leases), ["alpha", "beta"])


if __name__ == "__main__":
    unittest.main()
