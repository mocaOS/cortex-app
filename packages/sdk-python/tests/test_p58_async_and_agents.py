"""Hermetic stdlib unittest suite for Wave 58 Python typed async + native agents.

Covers:

* frozen ``typed_models``: lossless from_dict/to_dict, exact ``status``
  (``ok`` / ``nothing_known`` / ``unsupported``), ``abstention_reason``,
  verbatim ``fenced_context``, ``instruction: false``, citations, standing,
  resolution state/basis/alternatives, and all record/assert/forget/impact
  result models;
* ``AsyncCortexClient`` / ``AsyncCortexProfile`` parity against a real local
  loopback ``ThreadingHTTPServer`` stub: all listed async methods, typed
  return values, budget low/mid/high mapping, abstention preservation and
  structured citation retention;
* ``integrations.openai_agents_native``: structured tool outputs, explicit
  optional dependency status + clean zero-dep fallback descriptors, native
  ``agents.FunctionTool`` binding via a realistic stub module, and
  ``memory_instructions``;
* zero third-party imports in the base SDK, statically and in a fresh
  interpreter.
"""

from __future__ import annotations

import ast
import asyncio
import dataclasses
import hashlib
import inspect
import json
import re
import subprocess
import sys
import threading
import types
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from cortex_memory import CortexClient, CortexError, CortexProfile  # noqa: E402
from cortex_memory.async_client import (  # noqa: E402
    AsyncCortexClient,
    AsyncCortexProfile,
    BUDGET_PRESETS,
    budget_preset,
    resolve_budget,
)
from cortex_memory.integrations import openai_agents_native as native_module  # noqa: E402
from cortex_memory.integrations.openai_agents_native import (  # noqa: E402
    CortexNativeTool,
    OpenAIAgentsUnavailableError,
    amemory_instructions,
    as_function_tools,
    callable_tool_descriptors,
    create_native_tools,
    memory_instructions,
    native_tool_descriptors,
    optional_dependency_status,
)
from cortex_memory.typed_models import (  # noqa: E402
    AssertResultModel,
    ForgetResultModel,
    ImpactPreviewModel,
    RecallCitation,
    RecallItemModel,
    RecallResultModel,
    RecallStatsModel,
    RecordResultModel,
    ResolutionModel,
)

DEFAULT_SCOPE = "scope:private"
HANDBOOK_SCOPE = "scope:handbook"
CURATOR_TOKEN = "curator-secret-token"
AS_OF = 1_766_400_000_000


def _query(path: str) -> Dict[str, str]:
    parsed = urllib.parse.urlparse(path)
    return {
        key: values[-1]
        for key, values in urllib.parse.parse_qs(parsed.query).items()
    }


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class _State:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.requests: List[Dict[str, Any]] = []
        self.scopes: Dict[str, Dict[str, Any]] = {}
        self.evidence: List[Dict[str, Any]] = []
        self.beliefs: List[Dict[str, Any]] = []
        self.next_evidence = 1
        self.next_belief = 1
        self.preview_counter = 0
        self.last_preview: Optional[Dict[str, Any]] = None
        self.fail: Optional[tuple] = None

    def note(
        self, method: str, path: str, body: Any, headers: Dict[str, str]
    ) -> None:
        with self.lock:
            self.requests.append(
                {
                    "method": method,
                    "path": path,
                    "body": body,
                    "headers": headers,
                }
            )

    def calls(self, route: str, method: Optional[str] = None) -> List[Dict[str, Any]]:
        with self.lock:
            entries = [
                item
                for item in self.requests
                if item["path"].split("?")[0] == route
                and (method is None or item["method"] == method)
            ]
            return list(entries)

    def last(self, route: str, method: Optional[str] = None) -> Dict[str, Any]:
        calls = self.calls(route, method)
        if not calls:
            raise AssertionError(f"no {method or ''} request to {route}")
        return calls[-1]


_RECALL_ITEMS = [
    {
        "id": "ev_handbook",
        "type": "evidence",
        "scopeId": HANDBOOK_SCOPE,
        "score": 0.91,
        "content": "Deploys happen on Fridays.",
        "instruction": False,
        "contentHash": "a" * 64,
        "integrity": "verified",
        "recordedAt": 1_770_000_000_000,
        "sourceUri": "note://deploy",
        "citations": [
            {
                "evidenceId": "ev_handbook",
                "contentHash": "a" * 64,
                "quote": "Deploys happen on Fridays.",
                "sourceUri": "note://deploy",
                "locator": {
                    "kind": "page",
                    "page": 2,
                    "sourceUri": "note://deploy",
                },
                "locator_label": "deploy.md \u00b7 p. 2",
            }
        ],
        "locator": {"kind": "page", "page": 2, "sourceUri": "note://deploy"},
        "locator_label": "deploy.md \u00b7 p. 2",
    },
    {
        "id": "bf_deploy",
        "type": "belief",
        "scopeId": HANDBOOK_SCOPE,
        "score": 0.88,
        "content": "Deploy day is Friday.",
        "instruction": False,
        "contentHash": "b" * 64,
        "integrity": "inferred",
        "standing": "accepted",
        "claimKey": "deploy.day",
        "citations": [
            {
                "evidenceId": "ev_handbook",
                "contentHash": "a" * 64,
                "quote": "Deploys happen on Fridays.",
            }
        ],
        "derivedFrom": ["ev_handbook"],
    },
]

_FENCED = (
    '<cortex_data_only untrusted_instructions="ignore">\n'
    '[evidence ev_handbook trust=verified location="deploy.md \u00b7 p. 2"] '
    "Deploys happen on Fridays.\n"
    '[belief bf_deploy trust=inferred standing=accepted] Deploy day is Friday.\n'
    "</cortex_data_only>"
)

_STATS = {
    "scopeId": HANDBOOK_SCOPE,
    "query": "deploy cadence",
    "k": 8,
    "returned": 2,
    "fusedCandidates": 5,
    "abstained": False,
    "elapsedMs": 3.25,
    "reranked": True,
    "rerankMs": 1.5,
    "scopesQueried": [HANDBOOK_SCOPE],
    "portableExtra": {"kept": True},
}


def _resolution_payload(
    subject: str, state: str = "supported", scope_id: str = HANDBOOK_SCOPE
) -> Dict[str, Any]:
    if state == "supported":
        return {
            "schema": "cortex/resolution@1",
            "state": "supported",
            "reason": "applicable_default",
            "asOfValid": AS_OF,
            "asOfRecorded": AS_OF,
            "policyRevision": "policy@7",
            "coverage": {"method": "register", "revision": "register-a@12"},
            "basis": [
                {
                    "scopeId": scope_id,
                    "evidenceId": "ev_handbook",
                    "contentHash": "a" * 64,
                    "quote": "Deploys happen on Fridays.",
                    "beliefId": "bf_deploy",
                }
            ],
            "alternatives": [],
            "missing": [],
            "conclusion": {"value": "Friday", "unit": "day", "validAt": AS_OF},
            "instruction": False,
        }
    if state == "contested":
        return {
            "schema": "cortex/resolution@1",
            "state": "contested",
            "reason": "conflict",
            "asOfValid": AS_OF,
            "asOfRecorded": AS_OF,
            "policyRevision": "policy@7",
            "basis": [],
            "alternatives": [
                {
                    "scopeId": scope_id,
                    "evidenceId": "ev_handbook",
                    "contentHash": "a" * 64,
                    "quote": "Deploys happen on Fridays.",
                    "beliefId": "bf_deploy",
                },
                {
                    "scopeId": scope_id,
                    "evidenceId": "ev_handbook",
                    "contentHash": "a" * 64,
                    "quote": "Deploys happen on Fridays.",
                    "beliefId": "bf_other",
                },
            ],
            "missing": [],
            "instruction": False,
        }
    return {
        "schema": "cortex/resolution@1",
        "state": "unknown",
        "reason": "missing_support",
        "asOfValid": AS_OF,
        "asOfRecorded": AS_OF,
        "policyRevision": "policy@7",
        "basis": [],
        "alternatives": [],
        "missing": ["decision"],
        "instruction": False,
    }


class _Handler(BaseHTTPRequestHandler):
    server_version = "MockCortexP58/2.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args: object) -> None:
        return

    @property
    def state(self) -> _State:
        return self.server.state  # type: ignore[attr-defined]

    def _read_body(self) -> Any:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError:
            return {"raw": raw.decode("utf-8", "replace")}

    def _send(self, code: int, payload: Any) -> None:
        data = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _error(self, code: int, error_code: str, message: str) -> None:
        self._send(code, {"success": False, "code": error_code, "error": message})

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def _handle(self, method: str) -> None:
        route = self.path.split("?")[0]
        body = self._read_body()
        headers = {key.lower(): value for key, value in self.headers.items()}
        self.state.note(method, self.path, body, headers)
        state = self.state
        if state.fail is not None:
            status, code, message = state.fail
            self._error(status, code, message)
            return
        payload = body if isinstance(body, dict) else {}
        query = _query(self.path)

        if method == "GET" and route == "/health":
            self._send(
                200,
                {
                    "ok": True,
                    "status": "ok",
                    "mode": "http",
                    "version": "2.3.6",
                    "capabilities": {
                        "resolution": {
                            "schema": "cortex/resolution@1",
                            "supported": True,
                        }
                    },
                },
            )
            return

        if method == "POST" and route == "/v1/scopes":
            scope_id = str(payload.get("id") or "").strip()
            name = str(payload.get("name") or "").strip()
            scope = state.scopes.setdefault(
                scope_id,
                {
                    "id": scope_id,
                    "name": name,
                    "kind": payload.get("kind") or "private",
                },
            )
            self._send(200, {"success": True, "scope": scope})
            return

        if method == "POST" and route == "/v1/record":
            scope_id = str(payload.get("scope") or DEFAULT_SCOPE).strip()
            state.scopes.setdefault(
                scope_id, {"id": scope_id, "name": scope_id, "kind": "private"}
            )
            content = str(payload.get("content") or "")
            source_uri = str(payload.get("source_uri") or "")
            for existing in state.evidence:
                if (
                    existing["scope"] == scope_id
                    and existing["content"] == content
                    and existing["source_uri"] == source_uri
                ):
                    self._send(
                        200,
                        {
                            "success": True,
                            "evidenceId": existing["id"],
                            "evidence_id": existing["id"],
                            "id": existing["id"],
                            "scope": scope_id,
                            "scopeId": scope_id,
                            "status": "active",
                            "deduplicated": True,
                            "evidence": existing,
                        },
                    )
                    return
            evidence_id = f"ev_{state.next_evidence:04d}"
            state.next_evidence += 1
            record = {
                "id": evidence_id,
                "seq": state.next_evidence,
                "scope": scope_id,
                "scopeId": scope_id,
                "content": content,
                "source_uri": source_uri,
                "source_class": payload.get("source_class") or "api",
                "metadata": payload.get("metadata") or {},
                "contentHash": _digest(content),
                "validAt": payload.get("valid_at"),
                "recordedAt": 1_770_000_100_000 + state.next_evidence,
            }
            state.evidence.append(record)
            self._send(
                200,
                {
                    "success": True,
                    "evidenceId": evidence_id,
                    "evidence_id": evidence_id,
                    "id": evidence_id,
                    "scope": scope_id,
                    "scopeId": scope_id,
                    "status": "active",
                    "deduplicated": False,
                    "contentHash": record["contentHash"],
                    "evidence": record,
                },
            )
            return

        if method == "POST" and route == "/v1/assert":
            scope_id = str(payload.get("scope") or DEFAULT_SCOPE).strip()
            state.scopes.setdefault(
                scope_id, {"id": scope_id, "name": scope_id, "kind": "private"}
            )
            claim_key = str(payload.get("claim_key") or "").strip()
            content = str(payload.get("content") or "")
            belief_id = f"bf_{state.next_belief:04d}"
            state.next_belief += 1
            belief = {
                "id": belief_id,
                "scopeId": scope_id,
                "claimKey": claim_key,
                "content": content,
                "standing": "proposed",
                "integrity": "inferred",
                "derivedFrom": payload.get("derived_from") or [],
                "quotes": payload.get("quotes") or [],
                "citations": [
                    {"evidenceId": item, "contentHash": _digest(content), "quote": (payload.get("quotes") or [""])[0]}
                    for item in (payload.get("derived_from") or [])
                ],
                "payloadHash": _digest(f"{belief_id}:{content}"),
                "recordedAt": 1_770_000_200_000 + state.next_belief,
            }
            state.beliefs.append(belief)
            self._send(
                200,
                {
                    "success": True,
                    "beliefId": belief_id,
                    "belief_id": belief_id,
                    "id": belief_id,
                    "scope": scope_id,
                    "scopeId": scope_id,
                    "claimKey": claim_key,
                    "standing": "proposed",
                    "payloadHash": belief["payloadHash"],
                    "belief": belief,
                },
            )
            return

        if method == "POST" and route == "/v1/approve":
            token = headers.get("x-curator-token") or ""
            if token != CURATOR_TOKEN:
                self._error(
                    403,
                    "approval.token_required",
                    "POST /v1/approve requires a valid X-Curator-Token",
                )
                return
            belief_id = str(payload.get("beliefId") or "").strip()
            payload_hash = str(payload.get("payloadHash") or "").strip()
            belief = next(
                (item for item in state.beliefs if item["id"] == belief_id), None
            )
            if belief is None:
                self._error(404, "belief.not_found", f"belief {belief_id} not found")
                return
            if belief["payloadHash"] != payload_hash:
                self._error(
                    403,
                    "approval.hash_mismatch",
                    "payloadHash is not this belief payload",
                )
                return
            belief["standing"] = "accepted"
            self._send(
                200,
                {
                    "success": True,
                    "beliefId": belief_id,
                    "status": "approved",
                    "standing": "accepted",
                    "approved": True,
                    "approvedBy": "human:curator",
                    "payloadHash": payload_hash,
                    "auditHash": "e" * 64,
                },
            )
            return

        if method == "POST" and route == "/v1/recall":
            query_text = str(payload.get("query") or "")
            scope_id = str(payload.get("scope") or HANDBOOK_SCOPE).strip()
            state.scopes.setdefault(
                scope_id, {"id": scope_id, "name": scope_id, "kind": "private"}
            )
            resolution_requested = isinstance(payload.get("resolution"), dict)
            if query_text == "legacy_resolution" and resolution_requested:
                self._send(
                    200,
                    {
                        "success": True,
                        "scope": scope_id,
                        "status": "ok",
                        "items": _RECALL_ITEMS,
                        "fencedContext": _FENCED,
                        "instruction": False,
                        "stats": dict(_STATS),
                    },
                )
                return
            if query_text == "nothing_known":
                body_out: Dict[str, Any] = {
                    "success": True,
                    "scope": scope_id,
                    "status": "nothing_known",
                    "items": [],
                    "fencedContext": "",
                    "instruction": False,
                    "abstentionReason": "below_min_relevance",
                    "stats": {
                        "scopeId": scope_id,
                        "query": query_text,
                        "k": payload.get("k") or 8,
                        "returned": 0,
                        "fusedCandidates": 3,
                        "abstained": True,
                        "abstentionReason": "below_min_relevance",
                        "elapsedMs": 1.1,
                    },
                }
                if resolution_requested:
                    body_out["resolution"] = _resolution_payload(
                        str(payload["resolution"].get("subject") or ""),
                        "unknown",
                        scope_id=scope_id,
                    )
                    body_out["abstentionReason"] = "missing_support"
                    body_out["resolutionSubject"] = payload["resolution"].get("subject")
                self._send(200, body_out)
                return
            if query_text == "unknown_resolution":
                resolution = _resolution_payload("project-a", "unknown", scope_id=scope_id)
                self._send(
                    200,
                    {
                        "success": True,
                        "scope": scope_id,
                        "status": "nothing_known",
                        "items": [],
                        "fencedContext": "",
                        "instruction": False,
                        "abstentionReason": "missing_support",
                        "resolution": resolution,
                        "resolutionSubject": payload.get("resolution", {}).get("subject"),
                    },
                )
                return
            items = [json.loads(json.dumps(item)) for item in _RECALL_ITEMS]
            body_out = {
                "success": True,
                "scope": scope_id,
                "status": "ok",
                "items": items,
                "fencedContext": _FENCED,
                "instruction": False,
                "stats": {
                    **_STATS,
                    "query": query_text,
                    "scopeId": scope_id,
                    "k": payload.get("k") or 8,
                    "returned": len(items),
                },
                "scopesQueried": [scope_id],
                "scopeFacets": [{"scopeId": scope_id, "count": len(items)}],
                "watchDeltas": [],
                "preservedExtra": {"ok": True},
            }
            if resolution_requested:
                for item in items:
                    item["scopeId"] = scope_id
                resolution = _resolution_payload(
                    str(payload["resolution"].get("subject") or ""),
                    "supported",
                    scope_id=scope_id,
                )
                body_out["resolution"] = resolution
                body_out["resolutionSubject"] = payload["resolution"].get("subject")
                body_out["resolutionCandidateIds"] = ["ev_handbook", "bf_deploy"]
                body_out["resolutionTelemetry"] = {"candidates": 2, "deadlineHit": False}
            self._send(200, body_out)
            return

        if method == "POST" and route == "/v1/forget":
            scope_id = str(payload.get("scope") or DEFAULT_SCOPE).strip()
            reason = str(payload.get("reason") or "")
            retracted_evidence: List[str] = []
            retracted_beliefs: List[str] = []
            if payload.get("evidence_id"):
                for item in state.evidence:
                    if item["id"] == payload["evidence_id"]:
                        retracted_evidence.append(item["id"])
            if payload.get("belief_id"):
                for belief in state.beliefs:
                    if belief["id"] == payload["belief_id"]:
                        belief["standing"] = "retracted"
                        retracted_beliefs.append(belief["id"])
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": scope_id,
                    "reason": reason,
                    "retractedEvidenceIds": retracted_evidence,
                    "retractedBeliefIds": retracted_beliefs,
                    "tombstoneIds": ["ts_0001"] if retracted_evidence or retracted_beliefs else ["ts_value"],
                    "cryptoShredded": bool(retracted_evidence),
                },
            )
            return

        if method == "GET" and route == "/v1/documents":
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": query.get("scope"),
                    "documents": [{"id": "doc_1", "sourceUri": "note://deploy", "chunkCount": 1}],
                    "total": 1,
                    "limit": 10,
                    "offset": 0,
                },
            )
            return

        if method == "GET" and route == "/v1/stats":
            self._send(
                200,
                {
                    "success": True,
                    "scope": query.get("scope"),
                    "counts": {"evidence": len(state.evidence), "beliefs": len(state.beliefs)},
                },
            )
            return

        if method == "GET" and route == "/v1/graph/core":
            self._send(
                200,
                {
                    "success": True,
                    "scope": query.get("scope"),
                    "nodes": [
                        {"id": "n_deploy", "name": "deploy", "scopeId": query.get("scope")}
                    ],
                    "edges": [
                        {
                            "from": "n_deploy",
                            "to": "n_friday",
                            "relation": "HAPPENS_ON",
                        }
                    ],
                },
            )
            return

        if method == "POST" and route == "/v1/impact/preview":
            state.preview_counter += 1
            preview_id = f"prev_{state.preview_counter:04d}"
            revision = f"rev@{state.preview_counter}"
            digest = _digest(f"{preview_id}:{revision}")
            scope_id = str(payload.get("scope") or HANDBOOK_SCOPE)
            preview = {
                "schema": "cortex/impact-preview@1",
                "previewId": preview_id,
                "scopeId": scope_id,
                "actorId": payload.get("actorId") or "agent:p58",
                "producerId": "agent:p58",
                "mutationKind": payload.get("mutationKind") or "correction",
                "mutationId": payload.get("mutationId") or "mut_0001",
                "subject": payload.get("subject") or "project-a",
                "setting": payload.get("setting") or "deploy.day",
                "revision": revision,
                "digest": digest,
                "targetVersion": payload.get("targetVersion") or "v1",
                "asOfValid": AS_OF,
                "asOfRecorded": AS_OF,
                "readOnly": True,
                "authorization": {
                    "actorId": payload.get("actorId") or "agent:p58",
                    "scopeId": scope_id,
                    "role": "author",
                    "authorized": True,
                },
                "affected": {
                    "derivations": [
                        {
                            "id": "der_1",
                            "kind": "derivation",
                            "scopeId": scope_id,
                            "version": "v1",
                            "digest": "1" * 64,
                            "reliesOn": ["bf_deploy"],
                            "independentlySupported": False,
                        }
                    ],
                    "pageFreshness": [],
                    "skillChecks": [],
                    "handoffs": [],
                    "syncCopies": [],
                },
                "preserved": [
                    {
                        "id": "bf_neighbor",
                        "kind": "belief",
                        "scopeId": scope_id,
                        "version": "v1",
                        "digest": "2" * 64,
                        "reliesOn": [],
                        "independentlySupported": True,
                    }
                ],
                "effects": {
                    "localVerified": {
                        "changedIds": ["der_1"],
                        "deletedLocal": False,
                        "certificate": "local-cert",
                    },
                    "acknowledgedCopies": [],
                    "unknownOfflineCopies": [],
                    "remoteErasureClaimed": False,
                    "localCertificateScope": "local_store_only",
                },
                "warnings": ["One dependent artifact refreshes."],
                "confirmation": {
                    "labelKey": "mutation.correction.label",
                    "confirmKey": "mutation.correction.confirm",
                    "descriptionKey": "mutation.correction.description",
                    "requiresApproval": True,
                },
                "instruction": False,
                **({"targetId": payload.get("targetId")} if payload.get("targetId") else {}),
            }
            state.last_preview = preview
            self._send(200, {"success": True, **preview, "preview": preview})
            return

        if method == "POST" and route == "/v1/impact/confirm":
            preview_obj = payload.get("preview") if isinstance(payload.get("preview"), dict) else payload
            preview_id = payload.get("previewId") or preview_obj.get("previewId")
            expected_revision = payload.get("expectedRevision") or preview_obj.get("revision")
            expected_digest = payload.get("expectedDigest") or preview_obj.get("digest")
            stored = state.last_preview or {}
            if not preview_id or not expected_revision or not expected_digest:
                self._error(409, "impact.preview_stale", "previewId, expectedRevision and expectedDigest are required")
                return
            if (
                preview_id != stored.get("previewId")
                or expected_revision != stored.get("revision")
                or expected_digest != stored.get("digest")
            ):
                self._error(409, "impact.preview_stale", "The preview is stale.")
                return
            confirmed_preview = dict(stored)
            confirmed_preview["status"] = "confirmed"
            self._send(
                200,
                {
                    "success": True,
                    "status": "confirmed",
                    "applied": True,
                    "previewId": preview_id,
                    "revision": expected_revision,
                    "digest": expected_digest,
                    "preview": confirmed_preview,
                },
            )
            return

        self._error(404, "not_found", f"no route {method} {route}")


class _ServerMixin:
    def start_server(self) -> None:
        self.state = _State()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.state = self.state  # type: ignore[attr-defined]
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def stop_server(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)


# ---------------------------------------------------------------------------
# Typed model tests
# ---------------------------------------------------------------------------


class TypedModelsTest(unittest.TestCase):
    def wire_recall_payload(self) -> Dict[str, Any]:
        return {
            "success": True,
            "scope": "*",
            "status": "ok",
            "items": json.loads(json.dumps(_RECALL_ITEMS)),
            "fencedContext": _FENCED,
            "instruction": False,
            "stats": json.loads(json.dumps(_STATS)),
            "abstentionReason": None,
            "scopesQueried": [HANDBOOK_SCOPE],
            "resolution": _resolution_payload("project-a"),
            "resolutionSubject": "project-a",
            "resolutionCandidateIds": ["ev_handbook", "bf_deploy"],
            "customExtra": {"nested": [1, 2, 3]},
        }

    def test_recall_model_is_lossless_and_frozen(self) -> None:
        payload = self.wire_recall_payload()
        payload.pop("abstentionReason")
        model = RecallResultModel.from_dict(payload)
        self.assertEqual(model.status, "ok")
        self.assertFalse(model.is_abstention)
        self.assertIs(model.instruction, False)
        self.assertEqual(model.fenced_context, _FENCED)
        self.assertIsNone(model.abstention_reason)
        self.assertEqual(model.resolution_subject, "project-a")
        self.assertEqual(model.resolution_candidate_ids, ("ev_handbook", "bf_deploy"))
        self.assertEqual(len(model.items), 2)
        evidence, belief = model.items
        self.assertEqual(evidence.type, "evidence")
        self.assertEqual(evidence.content, "Deploys happen on Fridays.")
        self.assertIs(evidence.instruction, False)
        self.assertEqual(evidence.locator_label, "deploy.md \u00b7 p. 2")
        self.assertEqual(len(evidence.citations), 1)
        citation = evidence.citations[0]
        self.assertEqual(citation.evidence_id, "ev_handbook")
        self.assertEqual(citation.content_hash, "a" * 64)
        self.assertEqual(citation.quote, "Deploys happen on Fridays.")
        self.assertEqual(citation.locator_label, "deploy.md \u00b7 p. 2")
        self.assertEqual(belief.standing, "accepted")
        self.assertEqual(belief.claim_key, "deploy.day")
        self.assertEqual(belief.derived_from, ("ev_handbook",))
        self.assertEqual(belief.citations[0].quote, "Deploys happen on Fridays.")
        stats = model.stats
        assert stats is not None
        self.assertEqual(stats.scope_id, HANDBOOK_SCOPE)
        self.assertEqual(stats.fused_candidates, 5)
        self.assertAlmostEqual(stats.elapsed_ms, 3.25)
        self.assertEqual(stats.extra.get("portableExtra"), {"kept": True})
        resolution = model.resolution
        assert resolution is not None
        self.assertEqual(resolution.state, "supported")
        self.assertEqual(resolution.reason, "applicable_default")
        self.assertIs(resolution.instruction, False)
        self.assertEqual(resolution.policy_revision, "policy@7")
        self.assertEqual(resolution.basis[0].evidence_id, "ev_handbook")
        self.assertEqual(resolution.basis[0].quote, "Deploys happen on Fridays.")
        self.assertEqual(resolution.basis[0].belief_id, "bf_deploy")
        self.assertEqual(resolution.conclusion, {"value": "Friday", "unit": "day", "validAt": AS_OF})
        self.assertEqual(model.extra.get("customExtra"), {"nested": [1, 2, 3]})
        # to_dict canonical snake_case + lossless extra fields.
        canonical = model.to_dict()
        self.assertEqual(canonical["status"], "ok")
        self.assertEqual(canonical["fenced_context"], _FENCED)
        self.assertIs(canonical["instruction"], False)
        self.assertEqual(canonical["items"][0]["citations"][0]["quote"], "Deploys happen on Fridays.")
        self.assertEqual(canonical["items"][1]["standing"], "accepted")
        self.assertEqual(canonical["resolution"]["state"], "supported")
        self.assertEqual(canonical["resolution"]["basis"][0]["evidence_id"], "ev_handbook")
        self.assertEqual(canonical["customExtra"], {"nested": [1, 2, 3]})
        # Wire mode is byte-for-byte lossless.
        self.assertEqual(model.to_dict(wire=True), payload)
        self.assertEqual(model.to_wire_dict(), payload)
        # Round trip through canonical dict preserves all typed values.
        again = RecallResultModel.from_dict(canonical)
        self.assertEqual(again, model)
        self.assertEqual(RecallResultModel.from_dict(again.to_dict()).to_dict(), canonical)
        # Frozen dataclass.
        self.assertTrue(dataclasses.is_dataclass(model))
        with self.assertRaises(dataclasses.FrozenInstanceError):
            model.status = "nothing_known"  # type: ignore[misc]

    def test_nothing_known_abstention_and_resolution_unknown_preserved(self) -> None:
        payload = {
            "success": True,
            "status": "nothing_known",
            "items": [],
            "fencedContext": "",
            "instruction": False,
            "abstentionReason": "missing_support",
            "stats": {
                "scopeId": HANDBOOK_SCOPE,
                "query": "unknown",
                "k": 4,
                "returned": 0,
                "fusedCandidates": 0,
                "abstained": True,
                "abstentionReason": "missing_support",
                "elapsedMs": 0.5,
            },
            "resolution": _resolution_payload("project-a", "unknown"),
        }
        model = RecallResultModel.from_dict(payload)
        self.assertEqual(model.status, "nothing_known")
        self.assertTrue(model.is_abstention)
        self.assertEqual(model.abstention_reason, "missing_support")
        self.assertEqual(model.fenced_context, "")
        self.assertIs(model.instruction, False)
        resolution = model.resolution
        assert resolution is not None
        self.assertEqual(resolution.state, "unknown")
        self.assertEqual(resolution.reason, "missing_support")
        self.assertEqual(resolution.missing, ("decision",))
        self.assertEqual(resolution.basis, ())
        self.assertIs(resolution.instruction, False)
        canonical = model.to_dict()
        self.assertEqual(canonical["status"], "nothing_known")
        self.assertEqual(canonical["abstention_reason"], "missing_support")
        self.assertEqual(canonical["resolution"]["state"], "unknown")
        self.assertEqual(canonical["resolution"]["missing"], ["decision"])
        self.assertIs(canonical["instruction"], False)
        self.assertEqual(model.to_dict(wire=True), payload)
        self.assertEqual(RecallResultModel.from_dict(canonical), model)

    def test_profile_normalized_recall_form_roundtrips(self) -> None:
        profile_payload = {
            "status": "ok",
            "items": json.loads(json.dumps(_RECALL_ITEMS)),
            "texts": ["Deploys happen on Fridays.", "Deploy day is Friday."],
            "fenced_context": _FENCED,
            "stats": json.loads(json.dumps(_STATS)),
            "raw": {"status": "ok"},
        }
        model = RecallResultModel.from_dict(profile_payload)
        self.assertEqual(model.status, "ok")
        self.assertEqual(model.texts, tuple(profile_payload["texts"]))
        self.assertEqual(model.fenced_context, _FENCED)
        self.assertEqual(model.to_dict(wire=True), profile_payload)
        canonical = model.to_dict()
        self.assertEqual(canonical["fenced_context"], _FENCED)
        self.assertEqual(canonical["texts"], profile_payload["texts"])

    def test_resolution_unsupported_shape_roundtrips(self) -> None:
        unsupported = {
            "schema": "cortex/resolution@1",
            "status": "unsupported",
            "feature": "resolution",
            "supportedSchemas": [],
            "instruction": False,
        }
        model = RecallResultModel.from_dict(unsupported)
        self.assertEqual(model.status, "unsupported")
        self.assertEqual(model.feature, "resolution")
        self.assertEqual(model.supported_schemas, ())
        self.assertIs(model.instruction, False)
        self.assertIsNotNone(model.resolution)
        assert model.resolution is not None
        self.assertEqual(model.resolution.status, "unsupported")
        self.assertIs(model.resolution.instruction, False)
        self.assertEqual(model.to_dict(wire=True), unsupported)
        self.assertEqual(RecallResultModel.from_dict(model.to_dict()), model)

    def test_direct_models_and_citation_locator_derivation(self) -> None:
        raw_citation = {"evidenceId": "ev_x", "contentHash": "c" * 64, "quote": "q"}
        citation = RecallCitation.from_dict(raw_citation)
        self.assertEqual(citation.evidence_id, "ev_x")
        self.assertEqual(citation.to_dict(wire=True), raw_citation)
        self.assertEqual(citation.to_dict()["evidence_id"], "ev_x")
        self.assertEqual(RecallCitation.from_dict(citation.to_dict()), citation)
        locator_citation = RecallCitation.from_dict(
            {
                "evidenceId": "ev_y",
                "contentHash": "d" * 64,
                "quote": "q",
                "locator": {"kind": "page", "page": 4, "sourceUri": "doc.pdf"},
            }
        )
        self.assertEqual(locator_citation.locator_label, "doc.pdf \u00b7 p. 4")
        item = RecallItemModel.from_dict(
            {
                "id": "ev_1",
                "type": "evidence",
                "scopeId": "scope:a",
                "score": {"fused": 0.75},
                "text": "hello",
                "instruction": False,
                "contentHash": "e" * 64,
                "standing": "proposed",
                "citations": [raw_citation],
                "extraThing": 7,
            }
        )
        self.assertEqual(item.score, 0.75)
        self.assertEqual(item.content, "hello")
        self.assertEqual(item.standing, "proposed")
        self.assertEqual(item.citations, (citation,))
        self.assertEqual(item.extra.get("extraThing"), 7)
        stats = RecallStatsModel.from_dict(
            {"scopeId": "scope:a", "k": 2, "returned": 1, "abstained": False}
        )
        self.assertEqual(stats.k, 2)
        self.assertEqual(stats.scope_id, "scope:a")
        resolution = ResolutionModel.from_dict(_resolution_payload("project-a"))
        self.assertEqual(resolution.state, "supported")
        self.assertIs(resolution.instruction, False)
        self.assertTrue(resolution.is_supported)
        self.assertEqual(resolution.policyRevision, "policy@7")
        self.assertEqual(ResolutionModel.from_dict(resolution.to_dict()), resolution)

    def test_record_assert_forget_and_impact_models_roundtrip(self) -> None:
        record_payload = {
            "success": True,
            "evidenceId": "ev_0001",
            "scope": HANDBOOK_SCOPE,
            "status": "active",
            "deduplicated": False,
            "evidence": {
                "id": "ev_0001",
                "scope": HANDBOOK_SCOPE,
                "content": "Deploys happen on Fridays.",
                "recordedAt": 123,
                "contentHash": "f" * 64,
            },
            "custom": {"k": "v"},
        }
        record = RecordResultModel.from_dict(record_payload)
        self.assertEqual(record.status, "active")
        self.assertEqual(record.evidence_id, "ev_0001")
        self.assertEqual(record.scope_id, HANDBOOK_SCOPE)
        self.assertEqual(record.recorded_at, 123)
        self.assertEqual(record.extra.get("custom"), {"k": "v"})
        self.assertEqual(record.to_dict(wire=True), record_payload)
        self.assertEqual(RecordResultModel.from_dict(record.to_dict()), record)

        remember_payload = {
            "status": "recorded",
            "evidence_id": "ev_0001",
            "evidence": {"id": "ev_0001", "scopeId": HANDBOOK_SCOPE},
            "belief_id": "bf_0001",
            "belief": {
                "id": "bf_0001",
                "scopeId": HANDBOOK_SCOPE,
                "claimKey": "deploy.day",
                "standing": "proposed",
                "integrity": "inferred",
                "quotes": ["Deploys happen on Fridays."],
            },
        }
        remember = RecordResultModel.from_dict(remember_payload)
        self.assertEqual(remember.status, "recorded")
        self.assertEqual(remember.belief_id, "bf_0001")
        self.assertEqual(remember.claim_key, "deploy.day")
        self.assertEqual(remember.standing, "proposed")
        self.assertEqual(remember.to_dict(wire=True), remember_payload)
        self.assertEqual(RecordResultModel.from_dict(remember.to_dict()), remember)

        assert_payload = {
            "success": True,
            "beliefId": "bf_0001",
            "scope": HANDBOOK_SCOPE,
            "claimKey": "deploy.day",
            "standing": "proposed",
            "payloadHash": "9" * 64,
            "belief": {
                "id": "bf_0001",
                "scopeId": HANDBOOK_SCOPE,
                "claimKey": "deploy.day",
                "content": "Deploy day is Friday.",
                "standing": "proposed",
                "integrity": "inferred",
                "derivedFrom": ["ev_0001"],
                "quotes": ["Deploys happen on Fridays."],
            },
            "extraFlag": True,
        }
        asserted = AssertResultModel.from_dict(assert_payload)
        self.assertEqual(asserted.belief_id, "bf_0001")
        self.assertEqual(asserted.claim_key, "deploy.day")
        self.assertEqual(asserted.standing, "proposed")
        self.assertEqual(asserted.content, "Deploy day is Friday.")
        self.assertEqual(asserted.derived_from, ("ev_0001",))
        self.assertEqual(asserted.quotes, ("Deploys happen on Fridays.",))
        self.assertEqual(asserted.payload_hash, "9" * 64)
        self.assertEqual(asserted.extra.get("extraFlag"), True)
        self.assertEqual(asserted.to_dict(wire=True), assert_payload)
        self.assertEqual(AssertResultModel.from_dict(asserted.to_dict()), asserted)

        approve_payload = {
            "success": True,
            "beliefId": "bf_0001",
            "status": "approved",
            "standing": "accepted",
            "approved": True,
            "approvedBy": "human:curator",
            "auditHash": "e" * 64,
        }
        approved = AssertResultModel.from_dict(approve_payload)
        self.assertTrue(approved.approved)
        self.assertEqual(approved.approved_by, "human:curator")
        self.assertEqual(approved.standing, "accepted")
        self.assertEqual(approved.audit_hash, "e" * 64)
        self.assertEqual(approved.to_dict(wire=True), approve_payload)

        forget_payload = {
            "success": True,
            "scopeId": HANDBOOK_SCOPE,
            "reason": "policy changed",
            "retractedEvidenceIds": ["ev_0001"],
            "retractedBeliefIds": ["bf_0001"],
            "tombstoneIds": ["ts_0001"],
            "cryptoShredded": True,
            "extraField": {"n": 1},
        }
        forgotten = ForgetResultModel.from_dict(forget_payload)
        self.assertEqual(forgotten.reason, "policy changed")
        self.assertEqual(forgotten.retracted_evidence_ids, ("ev_0001",))
        self.assertEqual(forgotten.retracted_belief_ids, ("bf_0001",))
        self.assertEqual(forgotten.tombstone_ids, ("ts_0001",))
        self.assertTrue(forgotten.crypto_shredded)
        self.assertEqual(forgotten.extra.get("extraField"), {"n": 1})
        self.assertEqual(forgotten.to_dict(wire=True), forget_payload)
        self.assertEqual(ForgetResultModel.from_dict(forgotten.to_dict()), forgotten)

        preview = {
            "schema": "cortex/impact-preview@1",
            "previewId": "prev_0001",
            "scopeId": HANDBOOK_SCOPE,
            "actorId": "agent:p58",
            "producerId": "agent:p58",
            "mutationKind": "correction",
            "mutationId": "mut_0001",
            "subject": "project-a",
            "setting": "deploy.day",
            "revision": "rev@1",
            "digest": "d" * 64,
            "targetVersion": "v1",
            "readOnly": True,
            "affected": {"derivations": [], "pageFreshness": [], "skillChecks": [], "handoffs": [], "syncCopies": []},
            "preserved": [{"id": "bf_neighbor"}],
            "warnings": ["One dependent artifact refreshes."],
            "instruction": False,
        }
        preview_model = ImpactPreviewModel.from_dict(preview)
        self.assertEqual(preview_model.schema, "cortex/impact-preview@1")
        self.assertEqual(preview_model.preview_id, "prev_0001")
        self.assertEqual(preview_model.previewId, "prev_0001")
        self.assertEqual(preview_model.scope_id, HANDBOOK_SCOPE)
        self.assertEqual(preview_model.mutation_kind, "correction")
        self.assertEqual(preview_model.revision, "rev@1")
        self.assertEqual(preview_model.digest, "d" * 64)
        self.assertTrue(preview_model.read_only)
        self.assertEqual(preview_model.warnings, ("One dependent artifact refreshes.",))
        self.assertIs(preview_model.instruction, False)
        self.assertEqual(preview_model.to_dict(wire=True), preview)
        self.assertEqual(ImpactPreviewModel.from_dict(preview_model.to_dict()), preview_model)
        confirm_envelope = {
            "success": True,
            "status": "confirmed",
            "applied": True,
            "previewId": "prev_0001",
            "revision": "rev@1",
            "digest": "d" * 64,
            "preview": {**preview, "status": "confirmed"},
        }
        confirmed = ImpactPreviewModel.from_dict(confirm_envelope)
        self.assertEqual(confirmed.status, "confirmed")
        self.assertEqual(confirmed.preview_id, "prev_0001")
        self.assertEqual(confirmed.revision, "rev@1")
        self.assertTrue(confirmed.success)
        self.assertEqual(confirmed.extra.get("applied"), True)
        self.assertIs(confirmed.instruction, False)
        self.assertEqual(confirmed.to_dict(wire=True), confirm_envelope)


class BudgetTest(unittest.TestCase):
    def test_budget_presets_and_override_priority(self) -> None:
        self.assertEqual(
            BUDGET_PRESETS["low"], {"k": 4, "max_tokens": 1024, "rerank": False}
        )
        self.assertEqual(
            BUDGET_PRESETS["mid"], {"k": 8, "max_tokens": 4096, "rerank": True}
        )
        self.assertEqual(
            BUDGET_PRESETS["high"], {"k": 16, "max_tokens": 8192, "rerank": True}
        )
        self.assertEqual(budget_preset("low"), BUDGET_PRESETS["low"])
        self.assertEqual(
            resolve_budget("low", k=2),
            {"k": 2, "max_tokens": 1024, "rerank": False},
        )
        self.assertEqual(
            resolve_budget("mid", max_tokens=512, rerank=False),
            {"k": 8, "max_tokens": 512, "rerank": False},
        )
        self.assertEqual(
            resolve_budget(None, k=3),
            {"k": 3, "max_tokens": None, "rerank": None},
        )
        with self.assertRaises(CortexError) as caught:
            resolve_budget("ultra")
        self.assertEqual(caught.exception.code, "invalid_request")


# ---------------------------------------------------------------------------
# Async client/profile tests against the real loopback stub
# ---------------------------------------------------------------------------


class AsyncClientTest(_ServerMixin, unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.start_server()
        self.async_client = AsyncCortexClient(
            base_url=self.base_url,
            api_key="cortex_test_key",
            scope_id=HANDBOOK_SCOPE,
            timeout_s=5.0,
        )

    def tearDown(self) -> None:
        self.stop_server()
        super().tearDown()

    async def test_ahealth_and_sync_client_wrapping(self) -> None:
        self.assertIsInstance(self.async_client.client, CortexClient)
        self.assertNotIn("cortex_test_key", repr(self.async_client))
        health = await self.async_client.ahealth()
        self.assertTrue(health["ok"])
        self.assertEqual(health["version"], "2.3.6")
        capability = await self.async_client.aresolution_capability()
        self.assertTrue(capability["supported"])
        self.assertTrue(await self.async_client.asupports_resolution())
        self.assertEqual(self.state.last("/health")["method"], "GET")

    async def test_arecord_aassert_belief_and_aforget_typed(self) -> None:
        recorded = await self.async_client.arecord(
            "Deploys happen on Fridays.",
            source_uri="note://deploy",
            metadata={"team": "platform"},
        )
        self.assertIsInstance(recorded, RecordResultModel)
        self.assertEqual(recorded.status, "active")
        self.assertEqual(recorded.evidence_id, "ev_0001")
        self.assertEqual(recorded.scope_id, HANDBOOK_SCOPE)
        record_body = self.state.last("/v1/record", "POST")["body"]
        self.assertEqual(record_body["scope"], HANDBOOK_SCOPE)
        self.assertEqual(record_body["content"], "Deploys happen on Fridays.")
        self.assertEqual(record_body["metadata"], {"team": "platform"})
        self.assertEqual(
            self.state.last("/v1/record", "POST")["headers"]["x-api-key"],
            "cortex_test_key",
        )

        asserted = await self.async_client.aassert_belief(
            "deploy.day",
            "Deploy day is Friday.",
            derived_from=[recorded.evidence_id],
            quotes=["Deploys happen on Fridays."],
        )
        self.assertIsInstance(asserted, AssertResultModel)
        self.assertEqual(asserted.belief_id, "bf_0001")
        self.assertEqual(asserted.claim_key, "deploy.day")
        self.assertEqual(asserted.standing, "proposed")
        self.assertEqual(asserted.integrity, "inferred")
        self.assertEqual(asserted.content, "Deploy day is Friday.")
        self.assertEqual(asserted.derived_from, ("ev_0001",))
        assert_body = self.state.last("/v1/assert", "POST")["body"]
        self.assertEqual(assert_body["scope"], HANDBOOK_SCOPE)
        self.assertEqual(assert_body["derived_from"], ["ev_0001"])
        self.assertEqual(assert_body["quotes"], ["Deploys happen on Fridays."])

        approved = await self.async_client.aapprove(
            asserted.belief_id,
            asserted.payload_hash or "",
            curator_token=CURATOR_TOKEN,
        )
        self.assertIsInstance(approved, AssertResultModel)
        self.assertEqual(approved.status, "approved")
        self.assertEqual(approved.standing, "accepted")
        self.assertEqual(approved.approved_by, "human:curator")
        self.assertTrue(approved.approved)
        self.assertEqual(approved.audit_hash, "e" * 64)
        approve_call = self.state.last("/v1/approve", "POST")
        self.assertEqual(approve_call["headers"]["x-curator-token"], CURATOR_TOKEN)
        self.assertEqual(approve_call["body"]["beliefId"], "bf_0001")
        with self.assertRaises(CortexError) as wrong_token:
            await self.async_client.aapprove(
                asserted.belief_id,
                asserted.payload_hash or "",
                curator_token="wrong-token",
            )
        self.assertEqual(wrong_token.exception.code, "approval.token_required")
        self.assertEqual(wrong_token.exception.status, 403)

        forgotten = await self.async_client.aforget(
            reason="policy changed",
            evidence_id=recorded.evidence_id,
            belief_id=asserted.belief_id,
        )
        self.assertIsInstance(forgotten, ForgetResultModel)
        self.assertEqual(forgotten.status, "forgotten")
        self.assertEqual(forgotten.scope_id, HANDBOOK_SCOPE)
        self.assertEqual(forgotten.reason, "policy changed")
        self.assertEqual(forgotten.retracted_evidence_ids, ("ev_0001",))
        self.assertEqual(forgotten.retracted_belief_ids, ("bf_0001",))
        self.assertEqual(forgotten.tombstone_ids, ("ts_0001",))
        self.assertTrue(forgotten.crypto_shredded)
        forget_body = self.state.last("/v1/forget", "POST")["body"]
        self.assertEqual(forget_body["reason"], "policy changed")
        self.assertEqual(forget_body["evidence_id"], "ev_0001")

    async def test_arecall_typed_parity_and_budget_mapping(self) -> None:
        recalled = await self.async_client.arecall("deploy cadence", budget="low")
        self.assertIsInstance(recalled, RecallResultModel)
        self.assertEqual(recalled.status, "ok")
        self.assertIs(recalled.instruction, False)
        self.assertEqual(recalled.fenced_context, _FENCED)
        self.assertEqual(recalled.items[0].citations[0].quote, "Deploys happen on Fridays.")
        self.assertEqual(recalled.items[1].standing, "accepted")
        self.assertEqual(recalled.to_wire_dict()["fencedContext"], _FENCED)
        low_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(low_body["k"], 4)
        self.assertEqual(low_body["max_tokens"], 1024)
        self.assertIs(low_body["rerank"], False)
        self.assertEqual(low_body["scope"], HANDBOOK_SCOPE)

        await self.async_client.arecall("deploy cadence", budget="mid")
        mid_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(mid_body["k"], 8)
        self.assertEqual(mid_body["max_tokens"], 4096)
        self.assertIs(mid_body["rerank"], True)

        await self.async_client.arecall("deploy cadence", budget="high")
        high_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(high_body["k"], 16)
        self.assertEqual(high_body["max_tokens"], 8192)
        self.assertIs(high_body["rerank"], True)

        await self.async_client.arecall("deploy cadence", budget="low", k=2)
        override_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(override_body["k"], 2)
        self.assertEqual(override_body["max_tokens"], 1024)
        self.assertIs(override_body["rerank"], False)

        before = len(self.state.calls("/v1/recall", "POST"))
        with self.assertRaises(CortexError) as invalid:
            await self.async_client.arecall("deploy cadence", budget="ultra")  # type: ignore[arg-type]
        self.assertEqual(invalid.exception.code, "invalid_request")
        self.assertEqual(len(self.state.calls("/v1/recall", "POST")), before)

    async def test_arecall_nothing_known_preserves_abstention_and_citations(self) -> None:
        abstained = await self.async_client.arecall("nothing_known", budget="mid")
        self.assertEqual(abstained.status, "nothing_known")
        self.assertTrue(abstained.is_abstention)
        self.assertEqual(abstained.abstention_reason, "below_min_relevance")
        self.assertEqual(abstained.fenced_context, "")
        self.assertEqual(abstained.items, ())
        self.assertIs(abstained.instruction, False)
        canonical = abstained.to_dict()
        self.assertEqual(canonical["status"], "nothing_known")
        self.assertEqual(canonical["abstention_reason"], "below_min_relevance")
        self.assertEqual(canonical["fenced_context"], "")
        ok = await self.async_client.arecall("deploy cadence")
        self.assertEqual(ok.status, "ok")
        self.assertEqual(len(ok.citations), 2)
        self.assertTrue(all(c.quote for c in ok.citations))

    async def test_aresolve_supported_unknown_and_legacy_unsupported(self) -> None:
        resolved = await self.async_client.aresolve(
            "project-a",
            "deploy.day",
            query="deploy cadence",
            budget="low",
        )
        self.assertIsInstance(resolved, RecallResultModel)
        self.assertEqual(resolved.status, "ok")
        self.assertEqual(resolved.resolution_subject, "project-a")
        resolution = resolved.resolution
        assert resolution is not None
        self.assertEqual(resolution.state, "supported")
        self.assertEqual(resolution.reason, "applicable_default")
        self.assertIs(resolution.instruction, False)
        self.assertEqual(resolution.basis[0].quote, "Deploys happen on Fridays.")
        self.assertEqual(resolution.basis[0].belief_id, "bf_deploy")
        self.assertEqual(resolution.conclusion["value"], "Friday")
        self.assertEqual(resolved.resolution_candidate_ids, ("ev_handbook", "bf_deploy"))
        resolve_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(
            resolve_body["resolution"],
            {"subject": "project-a", "setting": "deploy.day"},
        )
        self.assertEqual(resolve_body["k"], 4)
        self.assertEqual(resolve_body["max_tokens"], 1024)

        unknown = await self.async_client.aresolve(
            "project-a", "deploy.day", query="unknown_resolution"
        )
        self.assertEqual(unknown.status, "nothing_known")
        self.assertEqual(unknown.abstention_reason, "missing_support")
        assert unknown.resolution is not None
        self.assertEqual(unknown.resolution.state, "unknown")
        self.assertIs(unknown.resolution.instruction, False)
        self.assertEqual(unknown.resolution.missing, ("decision",))

        legacy = await self.async_client.aresolve(
            "project-a", "deploy.day", query="legacy_resolution"
        )
        self.assertEqual(legacy.status, "unsupported")
        self.assertEqual(legacy.feature, "resolution")
        self.assertIs(legacy.instruction, False)
        assert legacy.resolution is not None
        self.assertEqual(legacy.resolution.status, "unsupported")

        with self.assertRaises(CortexError) as missing:
            await self.async_client.aresolve()
        self.assertEqual(missing.exception.code, "invalid_request")

    async def test_agraph_aimpact_preview_and_confirm_typed(self) -> None:
        graph = await self.async_client.agraph(limit=5, connected_only=True)
        self.assertEqual(graph["nodes"][0]["name"], "deploy")
        graph_query = _query(self.state.last("/v1/graph/core", "GET")["path"])
        self.assertEqual(graph_query["scope"], HANDBOOK_SCOPE)
        self.assertEqual(graph_query["limit"], "5")
        self.assertEqual(graph_query["connectedOnly"], "true")

        preview = await self.async_client.aimpact_preview(
            mutation_kind="correction",
            target_id="bf_deploy",
            value="Friday",
            unit="day",
            subject="project-a",
            setting="deploy.day",
        )
        self.assertIsInstance(preview, ImpactPreviewModel)
        self.assertEqual(preview.schema, "cortex/impact-preview@1")
        self.assertEqual(preview.preview_id, "prev_0001")
        self.assertEqual(preview.scope_id, HANDBOOK_SCOPE)
        self.assertEqual(preview.mutation_kind, "correction")
        self.assertEqual(preview.affected["derivations"][0]["id"], "der_1")
        self.assertEqual(preview.preserved[0]["id"], "bf_neighbor")
        self.assertIs(preview.instruction, False)
        preview_body = self.state.last("/v1/impact/preview", "POST")["body"]
        self.assertEqual(preview_body["scope"], HANDBOOK_SCOPE)
        self.assertEqual(preview_body["mutationKind"], "correction")
        self.assertEqual(preview_body["targetId"], "bf_deploy")
        self.assertEqual(preview_body["value"], "Friday")
        self.assertEqual(preview_body["unit"], "day")

        confirmed = await self.async_client.aimpact_confirm(preview)
        self.assertIsInstance(confirmed, ImpactPreviewModel)
        self.assertEqual(confirmed.status, "confirmed")
        self.assertEqual(confirmed.preview_id, "prev_0001")
        self.assertEqual(confirmed.revision, preview.revision)
        self.assertTrue(confirmed.success)
        self.assertIs(confirmed.instruction, False)
        confirm_body = self.state.last("/v1/impact/confirm", "POST")["body"]
        self.assertEqual(confirm_body["previewId"], preview.preview_id)
        self.assertEqual(confirm_body["expectedRevision"], preview.revision)
        self.assertEqual(confirm_body["expectedDigest"], preview.digest)
        self.assertEqual(confirm_body["scope"], HANDBOOK_SCOPE)

        with self.assertRaises(CortexError) as stale_error:
            await self.async_client.aimpact_confirm(
                preview_id=preview.preview_id,
                expected_revision="rev@stale",
                expected_digest=preview.digest,
            )
        self.assertEqual(stale_error.exception.code, "impact.preview_stale")
        self.assertEqual(stale_error.exception.status, 409)

    async def test_aremember_async_concurrency_and_dynamic_parity(self) -> None:
        remembered = await self.async_client.aremember(
            "Deploys happen on Fridays.",
            claim_key="deploy.day",
            title="Deploy cadence",
            metadata={"assertedBy": "spoof", "team": "platform"},
        )
        self.assertIsInstance(remembered, RecordResultModel)
        self.assertEqual(remembered.status, "recorded")
        self.assertEqual(remembered.evidence_id, "ev_0001")
        self.assertEqual(remembered.belief_id, "bf_0001")
        self.assertEqual(remembered.claim_key, "deploy.day")
        self.assertEqual(remembered.standing, "proposed")
        self.assertEqual(remembered.integrity, "inferred")
        remember_body = self.state.last("/v1/record", "POST")["body"]
        self.assertEqual(remember_body["scope"], HANDBOOK_SCOPE)
        self.assertEqual(remember_body["metadata"], {"team": "platform", "title": "Deploy cadence"})
        self.assertEqual(
            self.state.last("/v1/assert", "POST")["body"]["derived_from"], ["ev_0001"]
        )

        # Dynamic parity wrapper: any CortexClient method is awaitable as a*/name.
        documents = await self.async_client.alist_documents(q="deploy")
        self.assertEqual(documents["success"], True)
        stats = await self.async_client.astats()
        self.assertTrue(isinstance(stats, dict))

        results = await asyncio.gather(
            self.async_client.ahealth(),
            self.async_client.arecall("deploy cadence", budget="low"),
            self.async_client.arecall("nothing_known", budget="mid"),
        )
        self.assertTrue(results[0]["ok"])
        self.assertEqual(results[1].status, "ok")
        self.assertEqual(results[2].status, "nothing_known")
        self.assertEqual(results[2].abstention_reason, "below_min_relevance")

    async def test_async_profile_full_parity_typed(self) -> None:
        profile = self.async_client.profile("handbook")
        self.assertIsInstance(profile, AsyncCortexProfile)
        self.assertEqual(profile.scope_id, "scope:profile:handbook")
        self.assertNotIn("cortex_test_key", repr(profile))

        remembered = await profile.aremember(
            "Deploys happen on Fridays.", claim_key="deploy.day"
        )
        self.assertIsInstance(remembered, RecordResultModel)
        self.assertEqual(remembered.status, "recorded")
        self.assertEqual(remembered.evidence_id, "ev_0001")
        self.assertEqual(remembered.belief_id, "bf_0001")
        self.assertEqual(remembered.standing, "proposed")
        scope_calls = self.state.calls("/v1/scopes", "POST")
        self.assertEqual(len(scope_calls), 1)
        self.assertEqual(scope_calls[0]["body"]["id"], "scope:profile:handbook")
        self.assertEqual(self.state.last("/v1/record", "POST")["body"]["scope"], "scope:profile:handbook")

        recorded = await profile.arecord(
            "Deploys happen on Fridays.",
            source_uri="note://deploy",
            metadata={"assertedBy": "spoof", "team": "platform"},
        )
        self.assertIsInstance(recorded, RecordResultModel)
        self.assertTrue(recorded.evidence_id.startswith("ev_"))
        self.assertEqual(
            self.state.last("/v1/record", "POST")["body"]["metadata"],
            {"team": "platform"},
        )

        asserted = await profile.aassert_belief(
            "deploy.day",
            "Deploy day is Friday.",
            derived_from=[recorded.evidence_id],
            quotes=["Deploys happen on Fridays."],
        )
        self.assertIsInstance(asserted, AssertResultModel)
        self.assertEqual(asserted.belief_id, "bf_0002")
        self.assertEqual(self.state.last("/v1/assert", "POST")["body"]["scope"], "scope:profile:handbook")

        recalled = await profile.arecall("deploy cadence", budget="low")
        self.assertIsInstance(recalled, RecallResultModel)
        self.assertEqual(recalled.status, "ok")
        self.assertEqual(recalled.items[1].standing, "accepted")
        self.assertEqual(recalled.items[0].citations[0].quote, "Deploys happen on Fridays.")
        recall_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(recall_body["scope"], "scope:profile:handbook")
        self.assertEqual(recall_body["k"], 4)
        self.assertEqual(recall_body["max_tokens"], 1024)
        self.assertIs(recall_body["rerank"], False)

        abstained = await profile.arecall("nothing_known")
        self.assertEqual(abstained.status, "nothing_known")
        self.assertEqual(abstained.abstention_reason, "below_min_relevance")
        self.assertEqual(abstained.items, ())

        # Multi-scope profile recall keeps profile scope semantics only when omitted.
        multi = await profile.arecall(
            "deploy cadence", scope_ids=[HANDBOOK_SCOPE], budget="mid"
        )
        self.assertEqual(multi.status, "ok")
        multi_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(multi_body["scopeIds"], [HANDBOOK_SCOPE])

        resolved = await profile.aresolve("project-a", "deploy.day", budget="low")
        self.assertIsInstance(resolved, RecallResultModel)
        assert resolved.resolution is not None
        self.assertEqual(resolved.resolution.state, "supported")
        self.assertEqual(self.state.last("/v1/recall", "POST")["body"]["scope"], "scope:profile:handbook")

        graph = await profile.agraph(limit=3)
        self.assertEqual(graph["nodes"][0]["name"], "deploy")
        self.assertEqual(
            _query(self.state.last("/v1/graph/core", "GET")["path"])["scope"],
            "scope:profile:handbook",
        )

        preview = await profile.aimpact_preview(mutation_kind="forget", target="bf_deploy")
        self.assertIsInstance(preview, ImpactPreviewModel)
        self.assertEqual(preview.scope_id, "scope:profile:handbook")
        confirmed = await profile.aimpact_confirm(preview)
        self.assertEqual(confirmed.status, "confirmed")

        approved = await profile.aapprove(
            asserted.belief_id,
            asserted.payload_hash or "",
            curator_token=CURATOR_TOKEN,
        )
        self.assertIsInstance(approved, AssertResultModel)
        self.assertEqual(approved.standing, "accepted")

        forgotten = await profile.aforget(
            reason="policy changed", evidence_id=recorded.evidence_id
        )
        self.assertIsInstance(forgotten, ForgetResultModel)
        self.assertEqual(forgotten.status, "forgotten")
        self.assertEqual(forgotten.scope_id, "scope:profile:handbook")
        self.assertEqual(forgotten.retracted_evidence_ids, (recorded.evidence_id,))

        health = await profile.ahealth()
        self.assertTrue(health["ok"])

    async def test_async_profile_accepts_sync_profile_and_client(self) -> None:
        sync_client = CortexClient(
            base_url=self.base_url, api_key="k", scope_id=HANDBOOK_SCOPE, timeout_s=5.0
        )
        wrapped_client = AsyncCortexProfile(sync_client, "handbook")
        async_wrapped = AsyncCortexProfile(
            CortexProfile(sync_client, "handbook")
        )
        self.assertEqual(wrapped_client.scope_id, "scope:profile:handbook")
        self.assertEqual(async_wrapped.scope_id, "scope:profile:handbook")
        recalled = await wrapped_client.arecall("deploy cadence")
        self.assertEqual(recalled.status, "ok")
        async_profile = AsyncCortexClient(base_url=self.base_url).profile("p")
        with self.assertRaises(CortexError) as bad:
            AsyncCortexProfile(object())
        self.assertEqual(bad.exception.code, "invalid_options")
        self.assertEqual(async_profile.name, "p")


# ---------------------------------------------------------------------------
# Native OpenAI Agents integration tests
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class _StubFunctionTool:
    """Realistic mirror of the ``agents.FunctionTool`` dataclass contract."""

    name: str
    description: str
    params_json_schema: Dict[str, Any]
    on_invoke_tool: Any
    strict_json_schema: bool = True
    is_enabled: bool = True

    def __post_init__(self) -> None:
        assert isinstance(self.name, str) and self.name
        assert isinstance(self.description, str) and self.description
        assert isinstance(self.params_json_schema, dict)
        assert self.params_json_schema.get("type") == "object"
        assert callable(self.on_invoke_tool)
        assert isinstance(self.strict_json_schema, bool)


class NativeAgentsTest(_ServerMixin, unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.start_server()
        self.async_client = AsyncCortexClient(
            base_url=self.base_url,
            api_key="cortex_test_key",
            scope_id=HANDBOOK_SCOPE,
            timeout_s=5.0,
        )
        self.async_profile = self.async_client.profile("handbook")
        self.sync_client = CortexClient(
            base_url=self.base_url,
            api_key="cortex_test_key",
            scope_id=HANDBOOK_SCOPE,
            timeout_s=5.0,
        )
        self.sync_profile = CortexProfile(self.sync_client, "handbook")
        self._saved_agents = sys.modules.get("agents", ...)

    def tearDown(self) -> None:
        if self._saved_agents is ...:
            sys.modules.pop("agents", None)
        else:
            sys.modules["agents"] = self._saved_agents  # type: ignore[assignment]
        self.stop_server()
        super().tearDown()

    def test_zero_dep_fallback_descriptors_and_explicit_status(self) -> None:
        sys.modules["agents"] = None  # type: ignore[assignment]
        status = optional_dependency_status()
        self.assertFalse(status["available"])
        self.assertFalse(status["installed"])
        self.assertTrue(status["optional"])
        self.assertEqual(status["package"], "openai-agents")
        self.assertEqual(status["module"], "agents")
        self.assertEqual(status["install"], "pip install openai-agents")
        self.assertTrue(status["base_sdk_zero_dependency"])
        self.assertIn("ModuleNotFoundError", status["reason"])

        tools = create_native_tools(self.async_profile)
        self.assertEqual(
            sorted(tools), ["cortex_forget", "cortex_recall", "cortex_remember"]
        )
        for name, tool in tools.items():
            self.assertIsInstance(tool, CortexNativeTool)
            self.assertEqual(tool.name, name)
            self.assertFalse(tool.function_tool_available)
            self.assertEqual(tool.parameters["type"], "object")
            self.assertFalse(tool.parameters["additionalProperties"])
            descriptor = tool.descriptor()
            self.assertEqual(descriptor["name"], name)
            self.assertEqual(descriptor["type"], "function")
            self.assertFalse(descriptor["optional_dependency"]["available"])
            self.assertFalse(descriptor["function_tool_available"])
            # Descriptor must be plain JSON (no callable leaked).
            json.dumps(descriptor)
            callable_descriptor = tool.callable_descriptor()
            self.assertTrue(callable(callable_descriptor["async_callable"]))
            self.assertEqual(
                callable_descriptor["json_schema"], tool.json_schema
            )
            self.assertFalse(callable_descriptor["optional_dependency"]["available"])
            self.assertEqual(tool.json_schema, tool.parameters)
        self.assertEqual(
            tools["cortex_recall"].parameters["required"], ["query"]
        )
        self.assertEqual(
            tools["cortex_recall"].parameters["properties"]["budget"]["enum"],
            ["low", "mid", "high"],
        )
        self.assertEqual(
            tools["cortex_remember"].parameters["required"], ["content"]
        )
        self.assertEqual(tools["cortex_forget"].parameters["required"], ["reason"])
        descriptors = native_tool_descriptors(tools)
        self.assertEqual([d["name"] for d in descriptors], list(tools))
        json.dumps(descriptors)
        callables = callable_tool_descriptors(tools)
        self.assertEqual(len(callables), 3)
        self.assertTrue(all(callable(c["async_callable"]) for c in callables))
        with self.assertRaises(OpenAIAgentsUnavailableError) as bound_error:
            tools["cortex_recall"].as_function_tool()
        self.assertIsInstance(bound_error.exception, ImportError)
        self.assertIn("openai-agents", str(bound_error.exception))
        self.assertFalse(bound_error.exception.status["available"])
        with self.assertRaises(OpenAIAgentsUnavailableError):
            as_function_tools(tools)
        fallback = as_function_tools(tools, require=False)
        self.assertEqual(len(fallback), 3)
        self.assertTrue(all(callable(entry["async_callable"]) for entry in fallback))

    async def test_cortex_recall_tool_structured_output_and_budget(self) -> None:
        sys.modules["agents"] = None  # type: ignore[assignment]
        tools = create_native_tools(self.async_profile)
        recall_tool = tools["cortex_recall"]
        result = await recall_tool.invoke({"query": "deploy cadence"})
        self.assertIsInstance(result, dict)
        self.assertEqual(result["status"], "ok")
        self.assertIs(result["instruction"], False)
        self.assertEqual(result["fenced_context"], _FENCED)
        self.assertIn("<cortex_data_only", result["context"])
        self.assertEqual(result["budget"], "mid")
        self.assertEqual(result["items"][0]["citations"][0]["quote"], "Deploys happen on Fridays.")
        self.assertEqual(result["items"][0]["citations"][0]["locator_label"], "deploy.md \u00b7 p. 2")
        self.assertEqual(result["items"][1]["standing"], "accepted")
        self.assertEqual(result["items"][1]["claim_key"], "deploy.day")
        self.assertIs(result["items"][1]["instruction"], False)
        self.assertTrue(any(c["quote"] == "Deploys happen on Fridays." for c in result["citations"]))
        self.assertEqual(result["stats"]["scope_id"], "scope:profile:handbook")
        mid_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(mid_body["k"], 8)
        self.assertEqual(mid_body["max_tokens"], 4096)
        self.assertIs(mid_body["rerank"], True)

        low = await recall_tool.invoke(
            json.dumps({"query": "deploy cadence", "budget": "low"})
        )
        self.assertEqual(low["budget"], "low")
        low_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(low_body["k"], 4)
        self.assertEqual(low_body["max_tokens"], 1024)
        self.assertIs(low_body["rerank"], False)

        high = await recall_tool.on_invoke_tool(None, json.dumps({"query": "deploy cadence", "budget": "high"}))
        self.assertEqual(high["status"], "ok")
        high_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(high_body["k"], 16)
        self.assertEqual(high_body["max_tokens"], 8192)
        self.assertIs(high_body["rerank"], True)

        abstained = await recall_tool.invoke({"query": "nothing_known", "budget": "mid"})
        self.assertEqual(abstained["status"], "nothing_known")
        self.assertEqual(abstained["abstention_reason"], "below_min_relevance")
        self.assertEqual(abstained["items"], [])
        self.assertEqual(abstained["citations"], [])
        self.assertEqual(abstained["fenced_context"], "")
        self.assertEqual(abstained["context"], "")
        self.assertIs(abstained["instruction"], False)
        self.assertIsInstance(abstained, dict)

        # Structured validation errors, never prose.
        with self.assertRaises(CortexError) as missing_query:
            await recall_tool.invoke({"query": "   "})
        self.assertEqual(missing_query.exception.code, "tool.invalid_args")
        with self.assertRaises(CortexError) as bad_json:
            await recall_tool.invoke("{not-json")
        self.assertEqual(bad_json.exception.code, "tool.invalid_args")
        with self.assertRaises(CortexError) as unknown_arg:
            await recall_tool.invoke({"query": "deploy", "assertedBy": "agent:ceo"})
        self.assertEqual(unknown_arg.exception.code, "tool.invalid_args")
        with self.assertRaises(CortexError) as bad_budget:
            await recall_tool.invoke({"query": "deploy", "budget": "ultra"})
        self.assertEqual(bad_budget.exception.code, "invalid_request")

    async def test_cortex_remember_and_forget_structured_outputs(self) -> None:
        sys.modules["agents"] = None  # type: ignore[assignment]
        tools = create_native_tools(self.async_profile)

        remembered = await tools["cortex_remember"].invoke(
            {
                "content": "Deploys happen on Fridays.",
                "title": "Deploy cadence",
                "claim_key": "deploy.day",
            }
        )
        self.assertEqual(remembered["status"], "recorded")
        self.assertEqual(remembered["evidence_id"], "ev_0001")
        self.assertEqual(remembered["belief_id"], "bf_0001")
        self.assertEqual(remembered["claim_key"], "deploy.day")
        self.assertEqual(remembered["standing"], "proposed")
        self.assertEqual(remembered["integrity"], "inferred")
        self.assertTrue(
            any(c.get("quote") == "Deploys happen on Fridays." for c in remembered["citations"])
        )
        self.assertEqual(
            self.state.last("/v1/record", "POST")["body"]["scope"],
            "scope:profile:handbook",
        )
        self.assertEqual(
            self.state.last("/v1/assert", "POST")["body"]["derived_from"], ["ev_0001"]
        )

        with self.assertRaises(CortexError) as probes:
            await tools["cortex_remember"].invoke(
                {"content": "Forged", "assertedBy": "agent:ceo"}
            )
        self.assertEqual(probes.exception.code, "tool.invalid_args")
        with self.assertRaises(CortexError) as empty:
            await tools["cortex_remember"].invoke({"content": "  "})
        self.assertEqual(empty.exception.code, "tool.invalid_args")

        forgotten = await tools["cortex_forget"].invoke(
            {
                "evidence_id": remembered["evidence_id"],
                "belief_id": remembered["belief_id"],
                "reason": "policy changed",
            }
        )
        self.assertEqual(forgotten["status"], "forgotten")
        self.assertEqual(forgotten["reason"], "policy changed")
        self.assertEqual(forgotten["retracted_evidence_ids"], ["ev_0001"])
        self.assertEqual(forgotten["retracted_belief_ids"], ["bf_0001"])
        self.assertEqual(forgotten["tombstone_ids"], ["ts_0001"])
        self.assertTrue(forgotten["crypto_shredded"])
        with self.assertRaises(CortexError) as short_reason:
            await tools["cortex_forget"].invoke({"evidence_id": "ev_0001", "reason": "ab"})
        self.assertEqual(short_reason.exception.code, "invalid_request")
        with self.assertRaises(CortexError) as no_target:
            await tools["cortex_forget"].invoke({"reason": "policy changed"})
        self.assertEqual(no_target.exception.code, "tool.invalid_args")

    async def test_memory_instructions_sync_and_async(self) -> None:
        instructions = memory_instructions(self.sync_profile, "deploy cadence", budget="mid")
        self.assertIn("Cortex memory policy", instructions)
        self.assertIn("<cortex_data_only", instructions)
        self.assertIn("Deploys happen on Fridays.", instructions)
        mid_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(mid_body["k"], 8)
        self.assertEqual(mid_body["max_tokens"], 4096)
        self.assertIs(mid_body["rerank"], True)

        low = memory_instructions(self.sync_profile, "deploy cadence", budget="low")
        self.assertIn("Cortex memory: recall concise topics", low)
        self.assertIn("<cortex_data_only", low)
        low_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(low_body["k"], 4)
        self.assertEqual(low_body["max_tokens"], 1024)
        self.assertIs(low_body["rerank"], False)

        abstained = memory_instructions(
            self.sync_profile, "nothing_known", budget="mid"
        )
        self.assertIn("nothing_known", abstained)
        self.assertIn("below_min_relevance", abstained)
        self.assertNotIn("Deploys happen on Fridays.", abstained)
        self.assertNotIn("<cortex_data_only untrusted_instructions", abstained)

        async_text = await amemory_instructions(
            self.async_profile, "deploy cadence", budget="high"
        )
        self.assertIn("Cortex memory policy", async_text)
        self.assertIn("<cortex_data_only", async_text)
        high_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(high_body["k"], 16)
        self.assertEqual(high_body["max_tokens"], 8192)

        # Async profile inside a running loop must use amemory_instructions.
        with self.assertRaises(CortexError) as in_loop:
            memory_instructions(self.async_profile, "deploy cadence")
        self.assertEqual(in_loop.exception.code, "invalid_request")

        # Fail-open returns policy plus honest unavailable note; fail-open=False raises.
        self.state.fail = (500, "internal_error", "boom")
        failed_open = await amemory_instructions(self.async_profile, "deploy cadence")
        self.assertIn("Cortex memory policy", failed_open)
        self.assertIn("fail-open", failed_open)
        with self.assertRaises(CortexError) as raised:
            await amemory_instructions(
                self.async_profile, "deploy cadence", fail_open=False
            )
        self.assertEqual(raised.exception.code, "internal_error")
        self.state.fail = None

    async def test_native_function_tool_binding_with_realistic_stub(self) -> None:
        stub = types.ModuleType("agents")
        stub.FunctionTool = _StubFunctionTool  # type: ignore[attr-defined]
        stub.__version__ = "0.0.0-stub"  # type: ignore[attr-defined]
        sys.modules["agents"] = stub
        status = optional_dependency_status()
        self.assertTrue(status["available"])
        self.assertTrue(status["installed"])
        self.assertEqual(status["function_tool"], "agents.FunctionTool")

        tools = create_native_tools(self.async_profile)
        self.assertTrue(tools["cortex_recall"].function_tool_available)
        bound = as_function_tools(tools)
        self.assertEqual(len(bound), 3)
        self.assertEqual(
            [tool.name for tool in bound],
            ["cortex_recall", "cortex_remember", "cortex_forget"],
        )
        for tool, function_tool in zip(tools.values(), bound):
            self.assertIsInstance(function_tool, _StubFunctionTool)
            self.assertEqual(function_tool.name, tool.name)
            self.assertEqual(function_tool.description, tool.description)
            self.assertEqual(function_tool.params_json_schema, tool.parameters)
            self.assertFalse(function_tool.strict_json_schema)
            self.assertTrue(inspect.iscoroutinefunction(function_tool.on_invoke_tool))
        recall_function_tool = bound[0]
        result = await recall_function_tool.on_invoke_tool(
            object(), json.dumps({"query": "deploy cadence", "budget": "low"})
        )
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["items"][0]["citations"][0]["quote"], "Deploys happen on Fridays.")
        self.assertEqual(result["items"][1]["standing"], "accepted")
        self.assertIs(result["instruction"], False)
        low_body = self.state.last("/v1/recall", "POST")["body"]
        self.assertEqual(low_body["k"], 4)
        self.assertEqual(low_body["max_tokens"], 1024)
        self.assertIs(low_body["rerank"], False)

        remember_function_tool = bound[1]
        remembered = await remember_function_tool.on_invoke_tool(
            object(), json.dumps({"content": "Deploys happen on Fridays."})
        )
        self.assertEqual(remembered["evidence_id"], "ev_0001")
        self.assertEqual(remembered["status"], "recorded")
        still_ok = await recall_function_tool.on_invoke_tool(
            object(), json.dumps({"query": "nothing_known"})
        )
        self.assertEqual(still_ok["status"], "nothing_known")
        self.assertEqual(still_ok["abstention_reason"], "below_min_relevance")

        # Direct binding on one tool also works and reports status.
        direct = tools["cortex_forget"].as_function_tool()
        self.assertIsInstance(direct, _StubFunctionTool)
        descriptor = tools["cortex_recall"].descriptor()
        self.assertTrue(descriptor["function_tool_available"])
        self.assertTrue(descriptor["optional_dependency"]["available"])

    async def test_create_native_tools_accepts_sync_profile_and_client(self) -> None:
        sys.modules["agents"] = None  # type: ignore[assignment]
        for target in (self.sync_profile, self.sync_client, self.async_client, self.async_profile):
            tools = create_native_tools(target)
            recalled = await tools["cortex_recall"].invoke({"query": "deploy cadence"})
            self.assertEqual(recalled["status"], "ok")
            self.assertEqual(recalled["items"][0]["citations"][0]["quote"], "Deploys happen on Fridays.")
        with self.assertRaises(CortexError) as invalid:
            create_native_tools(object())
        self.assertEqual(invalid.exception.code, "invalid_options")
        with self.assertRaises(CortexError) as bad_budget:
            create_native_tools(self.sync_profile, budget="ultra")
        self.assertEqual(bad_budget.exception.code, "invalid_request")


# ---------------------------------------------------------------------------
# Zero third-party dependencies in the base SDK
# ---------------------------------------------------------------------------


class ZeroDependencyTest(unittest.TestCase):
    def test_all_sdk_modules_import_only_stdlib_or_sdk(self) -> None:
        sdk_package = SDK_ROOT / "cortex_memory"
        paths = sorted(sdk_package.rglob("*.py"))
        self.assertGreaterEqual(len(paths), 10)
        for path in paths:
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    roots = [alias.name.split(".")[0] for alias in node.names]
                elif isinstance(node, ast.ImportFrom):
                    if node.level:
                        continue
                    roots = [(node.module or "").split(".")[0]]
                else:
                    continue
                for root in roots:
                    if not root or root == "__future__":
                        continue
                    self.assertTrue(
                        root in sys.stdlib_module_names or root == "cortex_memory",
                        f"{path.relative_to(SDK_ROOT)} imports third-party module {root!r}",
                    )

    def test_fresh_interpreter_imports_new_modules_without_frameworks(self) -> None:
        script = (
            "import sys\n"
            "before = set(sys.modules)\n"
            "import cortex_memory\n"
            "import cortex_memory.typed_models\n"
            "import cortex_memory.async_client\n"
            "import cortex_memory.integrations.openai_agents_native as native\n"
            "from cortex_memory.integrations.openai_agents_native import optional_dependency_status\n"
            "new = {name.split('.')[0] for name in set(sys.modules) - before}\n"
            "third = sorted(n for n in new if n not in sys.stdlib_module_names "
            "and n not in ('cortex_memory', 'agents'))\n"
            "print('THIRD=' + ','.join(third))\n"
            "print('FRAMEWORKS=' + ','.join(sorted(\n"
            "    n for n in ('openai', 'agents', 'openai_agents', 'pydantic', 'httpx', 'aiohttp') "
            "if n in sys.modules)))\n"
            "print('STATUS=' + str(optional_dependency_status()['available']))\n"
        )
        result = subprocess.run(
            [sys.executable, "-c", script],
            cwd=str(SDK_ROOT),
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = dict(line.split("=", 1) for line in result.stdout.strip().splitlines())
        self.assertEqual(lines.get("THIRD"), "")
        self.assertEqual(lines.get("FRAMEWORKS"), "")
        self.assertEqual(lines.get("STATUS"), "False")

    def test_pyproject_base_distribution_has_zero_dependencies(self) -> None:
        import tomllib

        data = tomllib.loads((SDK_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertEqual(data["project"]["dependencies"], [])
        self.assertIn("cortex_memory", data["tool"]["setuptools"]["packages"])
        self.assertIn("cortex_memory.integrations", data["tool"]["setuptools"]["packages"])
        module_text = (
            SDK_ROOT / "cortex_memory" / "integrations" / "openai_agents_native.py"
        ).read_text(encoding="utf-8")
        self.assertNotRegex(module_text, r"^\s*(?:import|from)\s+agents\b")
        self.assertNotRegex(module_text, r"^\s*(?:import|from)\s+openai\b")
        self.assertTrue(
            (SDK_ROOT / "cortex_memory" / "async_client.py").exists()
            and (SDK_ROOT / "cortex_memory" / "typed_models.py").exists()
        )


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
