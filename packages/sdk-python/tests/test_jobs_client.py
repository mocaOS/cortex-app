"""Hermetic ``unittest`` suite for the Python SDK unified jobs client.

Covers ``CortexClient.list_jobs`` (``GET /v1/jobs``) and ``CortexClient.get_job``
(``GET /v1/jobs/:id``): exact query-string projection, path encoding, JSON
payload passthrough, local validation without a request, and structured
``404 not_found`` errors. A real ``ThreadingHTTPServer`` on an ephemeral
loopback port records every request; no third-party package is used.
"""

from __future__ import annotations

import json
import sys
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cortex_memory import CortexClient, CortexError  # noqa: E402

JOB_VIEW = {
    "jobId": "job-a-2",
    "scopeId": "scope:jobs-a",
    "kind": "enrich",
    "status": "failed",
    "lastStatus": "failed",
    "phase": "extract",
    "progress": {"totalChunks": 4, "processedChunks": 2},
    "result": None,
    "error": "provider exploded",
    "createdAt": 2000,
    "startedAt": 2100,
    "heartbeatAt": 2200,
    "finishedAt": 2300,
    "durable": True,
    "live": True,
}

LIST_PAYLOAD = {
    "success": True,
    "jobs": [JOB_VIEW],
    "total": 3,
    "limit": 1,
    "offset": 1,
    "hasMore": True,
}


class _State:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.requests: list = []

    def note(self, method: str, path: str, headers: dict) -> None:
        with self.lock:
            self.requests.append({"method": method, "path": path, "headers": headers})

    def last(self) -> dict:
        with self.lock:
            if not self.requests:
                raise AssertionError("no request recorded")
            return self.requests[-1]


def _query(path: str) -> dict:
    parsed = urllib.parse.urlparse(path)
    return {key: values[-1] for key, values in urllib.parse.parse_qs(parsed.query).items()}


class _Handler(BaseHTTPRequestHandler):
    server_version = "MockCortexJobs/2.1"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args: object) -> None:
        return

    @property
    def state(self) -> _State:
        return self.server.state  # type: ignore[attr-defined]

    def _send(self, code: int, payload: dict) -> None:
        data = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        route = self.path.split("?")[0]
        self.state.note(
            "GET",
            self.path,
            {key.lower(): value for key, value in self.headers.items()},
        )
        if route == "/v1/jobs":
            query = _query(self.path)
            if query.get("kind") == "bogus" or query.get("status") == "bogus":
                self._send(400, {"success": False, "code": "invalid_request", "error": "bad filter"})
                return
            payload = dict(LIST_PAYLOAD)
            payload["echo"] = query
            self._send(200, payload)
            return
        if route.startswith("/v1/jobs/"):
            job_id = urllib.parse.unquote(route[len("/v1/jobs/") :])
            if job_id == "job_missing" or job_id == "job-b-1":
                self._send(
                    404,
                    {
                        "success": False,
                        "code": "not_found",
                        "error": f"unknown job {job_id}",
                    },
                )
                return
            self._send(200, {"success": True, "job": {**JOB_VIEW, "jobId": job_id}})
            return
        self._send(404, {"success": False, "code": "not_found", "error": "no route"})


class JobsClientTest(unittest.TestCase):
    def setUp(self) -> None:
        self.state = _State()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.daemon_threads = True
        self.server.state = self.state  # type: ignore[attr-defined]
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    def client(self, **kwargs: object) -> CortexClient:
        options: dict = {"base_url": self.url, "timeout_s": 3.0}
        options.update(kwargs)
        return CortexClient(**options)  # type: ignore[arg-type]

    def test_list_jobs_default_sends_no_query(self) -> None:
        payload = self.client().list_jobs()
        request = self.state.last()
        self.assertEqual(request["method"], "GET")
        self.assertEqual(request["path"], "/v1/jobs")
        self.assertEqual(payload["total"], 3)
        self.assertTrue(payload["hasMore"])
        self.assertEqual(payload["jobs"][0]["jobId"], "job-a-2")
        self.assertEqual(payload["jobs"][0]["progress"], {"totalChunks": 4, "processedChunks": 2})
        self.assertTrue(payload["jobs"][0]["live"])

    def test_list_jobs_forwards_filters_and_pagination(self) -> None:
        self.client(api_key="cortex_test_key").list_jobs(
            kind="enrich",
            status="failed",
            scope_id="scope:jobs-a",
            limit=1,
            offset=1,
        )
        request = self.state.last()
        self.assertEqual(request["path"].split("?")[0], "/v1/jobs")
        params = _query(request["path"])
        self.assertEqual(params["kind"], "enrich")
        self.assertEqual(params["status"], "failed")
        self.assertEqual(params["scopeId"], "scope:jobs-a")
        self.assertEqual(params["limit"], "1")
        self.assertEqual(params["offset"], "1")
        self.assertEqual(request["headers"].get("x-api-key"), "cortex_test_key")

    def test_list_jobs_omits_blank_and_none_values(self) -> None:
        self.client().list_jobs(kind="  ", status=None, scope_id=None, limit=None, offset=None)
        request = self.state.last()
        self.assertEqual(request["path"], "/v1/jobs")

    def test_list_jobs_rejects_non_integer_pagination_before_request(self) -> None:
        for field in ("limit", "offset"):
            with self.subTest(field=field):
                before = len(self.state.requests)
                with self.assertRaises(CortexError) as ctx:
                    self.client().list_jobs(**{field: "not-a-number"})  # type: ignore[arg-type]
                self.assertEqual(ctx.exception.code, "invalid_request")
                self.assertEqual(len(self.state.requests), before)

    def test_get_job_path_encodes_the_id_and_returns_payload(self) -> None:
        payload = self.client().get_job("job/with space")
        request = self.state.last()
        self.assertEqual(request["method"], "GET")
        self.assertEqual(request["path"], "/v1/jobs/job%2Fwith%20space")
        self.assertTrue(payload["success"])
        self.assertEqual(payload["job"]["jobId"], "job/with space")
        self.assertEqual(payload["job"]["status"], "failed")

    def test_get_job_rejects_empty_id_before_request(self) -> None:
        before = len(self.state.requests)
        with self.assertRaises(CortexError) as ctx:
            self.client().get_job("   ")
        self.assertEqual(ctx.exception.code, "invalid_request")
        self.assertEqual(len(self.state.requests), before)

    def test_get_job_surfaces_structured_404_not_found(self) -> None:
        with self.assertRaises(CortexError) as ctx:
            self.client().get_job("job-b-1")
        error = ctx.exception
        self.assertEqual(error.status, 404)
        self.assertEqual(error.code, "not_found")
        self.assertIn("unknown job job-b-1", str(error))

    def test_list_jobs_surfaces_structured_400_invalid_request(self) -> None:
        with self.assertRaises(CortexError) as ctx:
            self.client().list_jobs(kind="bogus")
        error = ctx.exception
        self.assertEqual(error.status, 400)
        self.assertEqual(error.code, "invalid_request")
        self.assertIn("bad filter", str(error))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
