"""Wave 111 lane 6 Python runner for the shared quantity parity corpus.

Stdlib-only unittest asserting Python verdicts equal fixture expectations and
that a Bun/TypeScript probe over the exact same fixture bytes produces the
identical id->(relation, counts) map.
"""

from __future__ import annotations

import hashlib
import importlib
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from typing import Any, Dict, List

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "packages" / "sdk-python") not in sys.path:
    sys.path.insert(0, str(ROOT / "packages" / "sdk-python"))

ANSWER_SESSION = importlib.import_module("cortex_memory.answer_session")

FIXTURE_PATH = ROOT / "evals" / "conformance" / "fixtures" / "p111-quantity-parity.json"
P99_WIRE_PATH = ROOT / "evals" / "conformance" / "fixtures" / "p99-wire.json"
P99_WIRE_SHA256 = "aa61a1c2b3530f578615c050acc1717e3a6039446df69f86d21f3c4365c2811d"
FIXTURE_SCHEMA = "cortex/quantity-parity-vectors@1"
MINIMUM_VECTORS = 40
RELATIONS = ("not_applicable", "equivalent", "compatible", "contested", "gap")


def _build_side(text: str, prefix: str, options: Dict[str, Any]) -> Dict[str, Any]:
    kwargs: Dict[str, Any] = {}
    mapping = (
        ("Subject", "subject"),
        ("Attribute", "attribute"),
        ("ScopeId", "scope_id"),
        ("ValidAt", "valid_at"),
        ("InvalidAt", "invalid_at"),
    )
    for suffix, key in mapping:
        value = options.get(prefix + suffix)
        if value is not None:
            kwargs[key] = value
    return ANSWER_SESSION._build_quantity_claim(text, **kwargs)


def _evaluate_python(document: Dict[str, Any]) -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    for vector in document["cases"]:
        options = vector.get("options") or {}
        left = _build_side(vector["left"], "left", options)
        right = _build_side(vector["right"], "right", options)
        results.append(
            {
                "id": vector["id"],
                "relation": ANSWER_SESSION._compare_quantity_claims(left, right),
                "left_quantity_count": len(left.get("quantities") or []),
                "right_quantity_count": len(right.get("quantities") or []),
            }
        )
    return results


BUN_PROBE = r"""
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = process.env.P111_ROOT;
const fixturePath = process.env.P111_FIXTURE;
const qc = await import(pathToFileURL(root + "/packages/core/src/quantity-conflict.ts").href);
const document = JSON.parse(readFileSync(fixturePath, "utf8"));
const results = [];
for (const vector of document.cases) {
  const options = vector.options || {};
  const relation = qc.quantityConflict(vector.left, vector.right, {
    ...(options.leftSubject !== undefined ? { leftSubject: options.leftSubject } : {}),
    ...(options.rightSubject !== undefined ? { rightSubject: options.rightSubject } : {}),
    ...(options.leftAttribute !== undefined ? { leftAttribute: options.leftAttribute } : {}),
    ...(options.rightAttribute !== undefined ? { rightAttribute: options.rightAttribute } : {}),
    ...(options.leftScopeId !== undefined ? { leftScopeId: options.leftScopeId } : {}),
    ...(options.rightScopeId !== undefined ? { rightScopeId: options.rightScopeId } : {}),
    ...(options.leftValidAt !== undefined ? { leftValidAt: options.leftValidAt } : {}),
    ...(options.leftInvalidAt !== undefined ? { leftInvalidAt: options.leftInvalidAt } : {}),
    ...(options.rightValidAt !== undefined ? { rightValidAt: options.rightValidAt } : {}),
    ...(options.rightInvalidAt !== undefined ? { rightInvalidAt: options.rightInvalidAt } : {}),
  });
  results.push({
    id: vector.id,
    relation,
    left_quantity_count: qc.parseDeclaredQuantities(vector.left).length,
    right_quantity_count: qc.parseDeclaredQuantities(vector.right).length,
  });
}
console.log(JSON.stringify({ results }));
"""


class P111QuantityParityTest(unittest.TestCase):
    def test_fixture_matches_python_and_bun_identically(self) -> None:
        fixture_bytes = FIXTURE_PATH.read_bytes()
        document = json.loads(fixture_bytes.decode("utf-8"))
        self.assertEqual(document.get("schema"), FIXTURE_SCHEMA)
        cases = document.get("cases")
        self.assertIsInstance(cases, list)
        self.assertGreaterEqual(len(cases), MINIMUM_VECTORS)
        ids = [case["id"] for case in cases]
        self.assertEqual(len(ids), len(set(ids)))
        relations = {case["expected"]["relation"] for case in cases}
        self.assertEqual(relations, set(RELATIONS))

        python_results = _evaluate_python(document)
        python_map = {entry["id"]: entry for entry in python_results}
        self.assertEqual(len(python_map), len(cases))
        mismatches: List[str] = []
        for case in cases:
            expected = case["expected"]
            observed = python_map[case["id"]]
            if (
                observed["relation"] != expected["relation"]
                or observed["left_quantity_count"] != expected["left_quantity_count"]
                or observed["right_quantity_count"] != expected["right_quantity_count"]
            ):
                mismatches.append(case["id"])
        self.assertEqual(mismatches, [], f"Python mismatches: {mismatches}")

        env = dict(os.environ)
        env.update({
            "P111_ROOT": str(ROOT),
            "P111_FIXTURE": str(FIXTURE_PATH),
            "PYTHONDONTWRITEBYTECODE": "1",
        })
        bun_proc = subprocess.run(
            ["bun", "--no-env-file", "-e", BUN_PROBE],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            check=False,
            env=env,
        )
        self.assertEqual(bun_proc.returncode, 0, bun_proc.stderr)
        lines = [line for line in bun_proc.stdout.strip().splitlines() if line.strip()]
        bun_payload = json.loads(lines[-1])
        bun_results = bun_payload["results"]
        bun_map = {entry["id"]: entry for entry in bun_results}
        self.assertEqual(set(bun_map), set(python_map))
        self.assertEqual(bun_results, python_results)

        self.assertEqual(
            hashlib.sha256(P99_WIRE_PATH.read_bytes()).hexdigest(),
            P99_WIRE_SHA256,
        )


if __name__ == "__main__":
    unittest.main()
