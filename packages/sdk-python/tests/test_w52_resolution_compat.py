"""W52 §4.3 Python SDK compatibility with a legacy daemon.

The old daemon ignores the optional ``resolution`` extension and returns frozen
ordinary-recall payloads. Ordinary SDK calls must keep sending unchanged
unextended requests and preserve those payloads verbatim; an absent extension
marker is detectable and can never imply a verified answer.
"""

from __future__ import annotations

import json
import sys
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Mapping, Optional, Tuple

TESTS_DIR = Path(__file__).resolve().parent
PACKAGE_ROOT = TESTS_DIR.parent
for _entry in (TESTS_DIR, PACKAGE_ROOT):
    if str(_entry) not in sys.path:
        sys.path.insert(0, str(_entry))

from cortex_memory import CortexClient, CortexError  # noqa: E402
from w52_legacy_daemon import (  # noqa: E402
    LEGACY_UNEXPECTED_QUERY_ERROR,
    LEGACY_UNKNOWN_ROUTE_ERROR,
    LegacyDaemonDouble,
    has_resolution_extension,
    load_legacy_fixture,
    sha256_canonical,
)

API_KEY = "cortex_w52_compat_key"
AS_OF_VALID = 1_766_400_000_000
OPEN_EXTENSION = {"subject": "deploy cadence", "setting": "deploy day"}


def request_json(
    method: str,
    url: str,
    payload: Optional[Mapping[str, Any]] = None,
) -> Tuple[int, Any]:
    """Send one direct HTTP request to the double, parsing error envelopes too."""
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=3.0) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            return error.code, json.loads(error.read().decode("utf-8"))
        finally:
            error.close()


def caught(callable_: Any, *args: Any, **kwargs: Any) -> CortexError:
    try:
        callable_(*args, **kwargs)
    except CortexError as error:
        return error
    raise AssertionError("expected CortexError")


class LegacyDoubleFixtureTest(unittest.TestCase):
    def test_frozen_payload_hashes_and_extension_detection(self) -> None:
        fixture = load_legacy_fixture()
        self.assertEqual(sha256_canonical(fixture["health"]), fixture["frozenSha256"]["health"])
        self.assertEqual(
            sha256_canonical(fixture["responses"]["ok"]), fixture["frozenSha256"]["ok"]
        )
        self.assertEqual(
            sha256_canonical(fixture["responses"]["nothingKnown"]),
            fixture["frozenSha256"]["nothingKnown"],
        )
        self.assertFalse(has_resolution_extension(fixture["health"]))
        self.assertFalse(has_resolution_extension(fixture["responses"]["ok"]))
        self.assertFalse(has_resolution_extension(fixture["responses"]["nothingKnown"]))
        # Discriminating positive controls: a real extension marker is detected.
        self.assertTrue(
            has_resolution_extension(
                {"capabilities": {"resolution": {"schema": "cortex/resolution@1"}}}
            )
        )
        self.assertTrue(has_resolution_extension({"extensions": ["resolution"]}))

    def test_serves_frozen_ordinary_recall_and_detects_extension_requests(self) -> None:
        with LegacyDaemonDouble() as double:
            fixture = double.fixture
            scope = fixture["scope"]
            ok_query = fixture["queries"]["ok"]
            missing_query = fixture["queries"]["nothingKnown"]

            status, payload = request_json(
                "POST",
                f"{double.base_url}/v1/recall",
                {"scope": scope, "query": ok_query},
            )
            self.assertEqual(status, 200)
            self.assertEqual(payload, fixture["responses"]["ok"])
            ordinary_request = double.calls("POST", "/v1/recall")[0]
            self.assertFalse(ordinary_request["extension_present"])
            self.assertEqual(ordinary_request["body"], {"scope": scope, "query": ok_query})

            extended_body = {
                "scope": scope,
                "query": ok_query,
                "resolution": OPEN_EXTENSION,
            }
            status, payload = request_json(
                "POST", f"{double.base_url}/v1/recall", extended_body
            )
            # The old daemon ignores the unknown extension field: the payload
            # stays the frozen ordinary recall and carries no resolution marker.
            self.assertEqual(status, 200)
            self.assertEqual(payload, fixture["responses"]["ok"])
            self.assertFalse(has_resolution_extension(payload))
            extended_request = double.calls("POST", "/v1/recall")[1]
            self.assertTrue(extended_request["extension_present"])
            self.assertEqual(extended_request["body"], extended_body)

            status, payload = request_json(
                "POST",
                f"{double.base_url}/v1/recall",
                {"scope": scope, "query": missing_query},
            )
            self.assertEqual((status, payload), (200, fixture["responses"]["nothingKnown"]))

            status, payload = request_json(
                "POST",
                f"{double.base_url}/v1/recall",
                {"scope": scope, "query": "unexpected query"},
            )
            self.assertEqual((status, payload), (400, LEGACY_UNEXPECTED_QUERY_ERROR))

            status, payload = request_json("GET", f"{double.base_url}/health")
            self.assertEqual((status, payload), (200, fixture["health"]))

            status, payload = request_json("GET", f"{double.base_url}/v1/resolution")
            self.assertEqual((status, payload), (404, LEGACY_UNKNOWN_ROUTE_ERROR))


class PythonSdkLegacyCompatibilityTest(unittest.TestCase):
    @staticmethod
    def client(double: LegacyDaemonDouble) -> CortexClient:
        return CortexClient(
            base_url=double.base_url,
            api_key=API_KEY,
            scope=double.fixture["scope"],
            timeout_s=3.0,
        )

    def test_health_discovers_legacy_daemon_without_resolution_extension(self) -> None:
        with LegacyDaemonDouble() as double:
            health = self.client(double).health()
            self.assertEqual(health, double.fixture["health"])
            self.assertFalse(has_resolution_extension(health))
            calls = double.calls("GET", "/health")
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["headers"].get("x-api-key"), API_KEY)

    def test_unextended_recall_sends_unchanged_bodies_and_preserves_frozen_responses(self) -> None:
        with LegacyDaemonDouble() as double:
            fixture = double.fixture
            scope = fixture["scope"]
            ok_query = fixture["queries"]["ok"]
            missing_query = fixture["queries"]["nothingKnown"]
            client = self.client(double)

            recalled = client.recall(ok_query)
            self.assertEqual(recalled, fixture["responses"]["ok"])
            self.assertFalse(has_resolution_extension(recalled))
            self.assertNotIn("resolution", recalled)

            missing = client.recall(missing_query)
            self.assertEqual(missing, fixture["responses"]["nothingKnown"])
            self.assertEqual(missing["status"], "nothing_known")
            self.assertEqual(missing["items"], [])
            self.assertEqual(missing["abstentionReason"], "below_min_relevance")

            with_options = client.recall(
                ok_query,
                k=3,
                max_tokens=280,
                rerank=False,
                as_of_valid=AS_OF_VALID,
                include_history=True,
            )
            self.assertEqual(with_options, fixture["responses"]["ok"])

            requests = double.calls("POST", "/v1/recall")
            self.assertEqual(len(requests), 3)
            self.assertEqual(
                [request["body"] for request in requests],
                [
                    {"scope": scope, "query": ok_query},
                    {"scope": scope, "query": missing_query},
                    {
                        "scope": scope,
                        "query": ok_query,
                        "k": 3,
                        "max_tokens": 280,
                        "rerank": False,
                        "as_of_valid": AS_OF_VALID,
                        "include_history": True,
                    },
                ],
            )
            for request in requests:
                self.assertFalse(request["extension_present"])
                self.assertNotIn("resolution", request["body"])
                self.assertEqual(request["headers"].get("x-api-key"), API_KEY)

    def test_unrecognised_query_is_an_error_never_frozen_ordinary_answer(self) -> None:
        with LegacyDaemonDouble() as double:
            error = caught(self.client(double).recall, "unexpected query")
            self.assertEqual(error.status, 400)
            self.assertEqual(error.code, "legacy_double.unexpected_query")
            self.assertIn("/v1/recall", error.message)
            requests = double.calls("POST", "/v1/recall")
            self.assertEqual(len(requests), 1)
            self.assertFalse(requests[0]["extension_present"])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
