"""JSON/JSONL input helpers for the Cortex evaluation toolkit.

Every loader in this module is stdlib-only and cwd-portable: callers pass an
explicit `pathlib.Path`, so a run behaves the same from any working directory.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

__all__ = ["EvalStatsError", "load_json_or_jsonl"]


class EvalStatsError(ValueError):
    """Domain or input validation error raised by the evaluation toolkit."""


def load_json_or_jsonl(path: Path) -> Any:
    """Load a JSON document or a JSONL stream from `path`.

    A `.jsonl` suffix always means one JSON value per non-empty line. Otherwise
    the file is parsed as a single JSON document, falling back to JSONL when the
    document holds one JSON object per line.
    """
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise EvalStatsError(f"cannot read {path}: {exc}") from exc
    stripped = raw.strip()
    if not stripped:
        raise EvalStatsError(f"input file is empty: {path}")
    if path.suffix.lower() == ".jsonl":
        items = []
        for lineno, line in enumerate(raw.splitlines(), start=1):
            line = line.strip()
            if not line:
                continue
            try:
                items.append(json.loads(line))
            except json.JSONDecodeError as exc:
                raise EvalStatsError(f"{path}:{lineno}: invalid JSONL: {exc}") from exc
        return items
    try:
        return json.loads(stripped)
    except json.JSONDecodeError as exc:
        # Fallback to JSONL when the file holds one object per line.
        lines = [line.strip() for line in raw.splitlines() if line.strip()]
        if len(lines) > 1:
            try:
                return [json.loads(line) for line in lines]
            except json.JSONDecodeError:
                pass
        raise EvalStatsError(f"{path}: invalid JSON: {exc}") from exc
