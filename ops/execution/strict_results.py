"""Strict campaign join precheck over recorded NodeResults.

``require_results`` verifies that every lease in the expected campaign has a
complete, matching ``<id>.result.json`` receipt under a results directory and
that every declared artifact exists there with the recorded SHA-256 hash.

Standard library only (Python 3.11+). The generic graph runner is unchanged;
its join still accepts ``not_applicable`` where a campaign requires an explicit
success receipt.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any

RESULT_SCHEMA = "cortex/node-result@1"
STATUSES = (
    "succeeded",
    "failed",
    "skipped",
    "not_applicable",
    "timed_out",
    "blocked",
    "no_capability",
)
ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
HEX64_PATTERN = re.compile(r"^[0-9a-f]{64}$")
CHUNK_BYTES = 1 << 20


def _fail(message: str) -> ValueError:
    return ValueError(f"strict results: {message}")


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _validate_activated(value: Any, label: str) -> list[str]:
    if not isinstance(value, list):
        raise _fail(f"{label} must be a list of branch ids")
    activated: list[str] = []
    for index, item in enumerate(value):
        if not _is_text(item):
            raise _fail(f"{label}[{index}] must be a non-empty string")
        activated.append(item)
    if len(set(activated)) != len(activated):
        raise _fail(f"{label} contains duplicate branch ids")
    return activated


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return True


def _validate_lease(node_id: str, lease: Any, seen_dispatches: set[str]) -> dict[str, Any]:
    if not isinstance(node_id, str) or not ID_PATTERN.fullmatch(node_id):
        raise _fail(f"lease id {node_id!r} is not a valid node id")
    if not isinstance(lease, dict):
        raise _fail(f"{node_id}: lease must be an object")
    if "node" in lease and lease["node"] != node_id:
        raise _fail(f"{node_id}: lease names node {lease['node']!r}")
    attempt = lease.get("attempt")
    if not _is_int(attempt) or attempt < 1:
        raise _fail(f"{node_id}: lease attempt must be an integer >= 1")
    parent = lease.get("parent")
    if not isinstance(parent, str) or not HEX64_PATTERN.fullmatch(parent):
        raise _fail(f"{node_id}: lease parent must be 64 lowercase hex characters")
    model = lease.get("model")
    if not _is_text(model):
        raise _fail(f"{node_id}: lease model must be a nonempty string")
    dispatch = lease.get("dispatch")
    if not _is_text(dispatch):
        raise _fail(f"{node_id}: lease dispatch must be a nonempty string")
    if dispatch in seen_dispatches:
        raise _fail(f"{node_id}: duplicate dispatch {dispatch!r}")
    seen_dispatches.add(dispatch)
    normalized: dict[str, Any] = {
        "attempt": attempt,
        "parent": parent,
        "model": model,
        "dispatch": dispatch,
    }
    if "activated" in lease:
        normalized["activated"] = _validate_activated(
            lease["activated"], f"{node_id}: lease activated"
        )
    return normalized


def _sha256_file(path: Path, label: str) -> str:
    digest = hashlib.sha256()
    try:
        with path.open("rb") as handle:
            while True:
                chunk = handle.read(CHUNK_BYTES)
                if not chunk:
                    break
                digest.update(chunk)
    except OSError as exc:
        raise _fail(f"{label}: cannot read artifact: {exc}") from exc
    return digest.hexdigest()


def _reject_constant(value: str) -> Any:
    raise ValueError(f"non-finite JSON number {value}")


def _validate_optional_fields(node_id: str, data: dict[str, Any]) -> None:
    if "findings" in data:
        findings = data["findings"]
        if not isinstance(findings, list):
            raise _fail(f"{node_id}: findings must be a list")
        for index, finding in enumerate(findings):
            if not isinstance(finding, dict):
                raise _fail(f"{node_id}: findings[{index}] must be an object")
            for key in ("target", "verdict"):
                if not isinstance(finding.get(key), str):
                    raise _fail(f"{node_id}: findings[{index}].{key} must be a string")
            for key in ("subject", "summary"):
                if key in finding and not isinstance(finding[key], str):
                    raise _fail(f"{node_id}: findings[{index}].{key} must be a string")
    if "checks" in data:
        checks = data["checks"]
        if not isinstance(checks, list):
            raise _fail(f"{node_id}: checks must be a list")
        for index, check in enumerate(checks):
            if not isinstance(check, dict):
                raise _fail(f"{node_id}: checks[{index}] must be an object")
            argv = check.get("argv")
            if not isinstance(argv, list) or not all(isinstance(item, str) for item in argv):
                raise _fail(f"{node_id}: checks[{index}].argv must be a list of strings")
            if "exit_code" in check and check["exit_code"] is not None and not _is_int(check["exit_code"]):
                raise _fail(f"{node_id}: checks[{index}].exit_code must be an integer or null")
            if "not_run_reason" in check and not isinstance(check["not_run_reason"], str):
                raise _fail(f"{node_id}: checks[{index}].not_run_reason must be a string")
    if "reason" in data and not isinstance(data["reason"], str):
        raise _fail(f"{node_id}: reason must be a string")
    if "budget_used" in data and not isinstance(data["budget_used"], dict):
        raise _fail(f"{node_id}: budget_used must be an object")


def _validate_artifacts(root: Path, node_id: str, artifacts: Any) -> None:
    if not isinstance(artifacts, list) or not artifacts:
        raise _fail(f"{node_id}: artifacts must be a nonempty list")
    for index, artifact in enumerate(artifacts):
        where = f"{node_id}: artifacts[{index}]"
        if not isinstance(artifact, dict):
            raise _fail(f"{where} must be an object")
        raw_path = artifact.get("path")
        if not _is_text(raw_path) or "\x00" in raw_path:
            raise _fail(f"{where}.path must be a nonempty string")
        expected = artifact.get("sha256")
        if not isinstance(expected, str) or not HEX64_PATTERN.fullmatch(expected):
            raise _fail(f"{where}.sha256 must be 64 lowercase hex characters")

        candidate = Path(raw_path)
        if not candidate.is_absolute():
            candidate = root / candidate
        try:
            resolved = candidate.resolve(strict=True)
        except (OSError, RuntimeError) as exc:
            raise _fail(f"{where}: artifact {raw_path!r} is missing or unreadable") from exc
        if not _is_within(resolved, root):
            raise _fail(f"{where}: artifact {raw_path!r} is outside the results directory")
        if not resolved.is_file():
            raise _fail(f"{where}: artifact {raw_path!r} is not a regular file")
        actual = _sha256_file(resolved, f"{where} {raw_path!r}")
        if actual != expected:
            raise _fail(f"{where}: sha256 mismatch for {raw_path!r}")


def _validate_result(
    root: Path,
    node_id: str,
    lease: dict[str, Any],
    seen_result_dispatches: set[str],
) -> None:
    result_path = root / f"{node_id}.result.json"
    if not result_path.is_file():
        raise _fail(f"{node_id}: missing result file {result_path.name}")
    try:
        resolved_result = result_path.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise _fail(f"{node_id}: result file {result_path.name} is unreadable") from exc
    if not _is_within(resolved_result, root):
        raise _fail(f"{node_id}: result file {result_path.name} is outside the results directory")
    try:
        text = resolved_result.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise _fail(f"{node_id}: cannot read result file {result_path.name}: {exc}") from exc
    try:
        data = json.loads(text, parse_constant=_reject_constant)
    except ValueError as exc:
        raise _fail(f"{node_id}: invalid JSON in {result_path.name}: {exc}") from exc
    if not isinstance(data, dict):
        raise _fail(f"{node_id}: result must be a JSON object")

    if data.get("schema") != RESULT_SCHEMA:
        raise _fail(f"{node_id}: schema must be {RESULT_SCHEMA!r}")
    if not isinstance(data.get("node"), str):
        raise _fail(f"{node_id}: node must be a string")
    if data["node"] != node_id:
        raise _fail(f"{node_id}: foreign result for node {data['node']!r}")

    status = data.get("status")
    if not isinstance(status, str) or status not in STATUSES:
        raise _fail(f"{node_id}: status must be one of {', '.join(STATUSES)}")
    if status == "not_applicable":
        raise _fail(f"{node_id}: required result is not_applicable")
    if status != "succeeded":
        raise _fail(f"{node_id}: status is {status!r}, expected 'succeeded'")

    attempt = data.get("attempt")
    if not _is_int(attempt) or attempt < 1:
        raise _fail(f"{node_id}: result attempt must be an integer >= 1")
    if attempt != lease["attempt"]:
        raise _fail(f"{node_id}: attempt {attempt} does not match lease {lease['attempt']}")

    parent = data.get("parent")
    if not isinstance(parent, str) or not HEX64_PATTERN.fullmatch(parent):
        raise _fail(f"{node_id}: result parent must be 64 lowercase hex characters")
    if parent != lease["parent"]:
        raise _fail(f"{node_id}: parent does not match lease parent")

    model = data.get("model")
    if not _is_text(model):
        raise _fail(f"{node_id}: result model must be a nonempty string")
    if model != lease["model"]:
        raise _fail(f"{node_id}: model {model!r} does not match lease {lease['model']!r}")

    dispatch = data.get("dispatch")
    if not _is_text(dispatch):
        raise _fail(f"{node_id}: result dispatch must be a nonempty string")
    if dispatch != lease["dispatch"]:
        raise _fail(f"{node_id}: dispatch does not match lease dispatch")
    if dispatch in seen_result_dispatches:
        raise _fail(f"{node_id}: duplicate dispatch {dispatch!r}")
    seen_result_dispatches.add(dispatch)

    result_activated: list[str] | None = None
    if "activated" in data:
        result_activated = _validate_activated(
            data["activated"], f"{node_id}: activated"
        )
    if "activated" in lease:
        expected_activated = lease["activated"]
        if result_activated is None:
            raise _fail(f"{node_id}: result is missing activated branch ids expected by lease")
        if result_activated != expected_activated:
            missing = [
                branch for branch in expected_activated if branch not in result_activated
            ]
            unexpected = [
                branch for branch in result_activated if branch not in expected_activated
            ]
            if missing and unexpected:
                raise _fail(
                    f"{node_id}: swapped activated branch ids: expected "
                    f"{expected_activated!r}, got {result_activated!r}"
                )
            if missing:
                raise _fail(f"{node_id}: missing activated branch ids {missing!r}")
            if unexpected:
                raise _fail(f"{node_id}: unexpected activated branch ids {unexpected!r}")
            raise _fail(
                f"{node_id}: activated branch order does not match lease {expected_activated!r}"
            )
    elif result_activated:
        raise _fail(
            f"{node_id}: unexpected activated branch ids {result_activated!r} for unactivated lease"
        )

    _validate_optional_fields(node_id, data)
    _validate_artifacts(root, node_id, data.get("artifacts"))


def require_results(directory: Path, leases: dict[str, dict]) -> list[str]:
    """Return sorted accepted node ids after strict receipt verification.

    Raises ``ValueError`` on any missing, malformed, mismatched, duplicate or
    unhashed receipt, on a non-success status (including ``not_applicable``),
    or when an artifact lies outside ``directory`` or fails its SHA-256 check.
    """
    if not isinstance(leases, dict):
        raise _fail("leases must be a mapping of node id to lease object")
    if not isinstance(directory, (str, os.PathLike)):
        raise _fail("directory must be a path")
    root = Path(directory)
    if not root.is_dir():
        raise _fail(f"results directory {root} does not exist or is not a directory")
    root = root.resolve()

    for node_id in leases:
        if not isinstance(node_id, str) or not ID_PATTERN.fullmatch(node_id):
            raise _fail(f"lease id {node_id!r} is not a valid node id")

    normalized: dict[str, dict[str, Any]] = {}
    seen_lease_dispatches: set[str] = set()
    for node_id in sorted(leases):
        normalized[node_id] = _validate_lease(node_id, leases[node_id], seen_lease_dispatches)

    seen_result_dispatches: set[str] = set()
    for node_id in sorted(normalized):
        _validate_result(root, node_id, normalized[node_id], seen_result_dispatches)

    return sorted(normalized)
