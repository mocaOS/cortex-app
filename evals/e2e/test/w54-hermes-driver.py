#!/usr/bin/env python3
"""Real Hermes `packages/adapters/hermes/client.py` subprocess driver (W54).

Reads one JSON payload on stdin::

    {
      "clientPath": "/abs/path/to/packages/adapters/hermes/client.py",
      "url": "http://127.0.0.1:<port>",
      "apiKey": "<scoped api key>",
      "timeoutS": 10.0,
      "ops": [
        {"method": "capabilities"},
        {"method": "append", "request": {...}},
        {"method": "resume", "request": {...}},
        {"method": "acknowledge", "request": {...}},
        {"method": "feedback", "request": {...}},
        {"method": "deleteCapture", "request": {...}}
      ]
    }

Prints one JSON object with the exact camelCase transport outcomes on stdout.
The process performs real HTTP over loopback via the stdlib-only Hermes client.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from typing import Any, Dict, List


def load_client_module(client_path: str) -> Any:
    path = Path(client_path).resolve()
    spec = importlib.util.spec_from_file_location("cortex_hermes_client_w54", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load Hermes client module: {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def run(payload: Dict[str, Any]) -> Dict[str, Any]:
    client_path = str(payload.get("clientPath") or "")
    if not client_path:
        raise ValueError("clientPath is required")
    module = load_client_module(client_path)
    config = module.CortexConfig(
        url=str(payload["url"]),
        api_key=str(payload.get("apiKey") or ""),
        scope=str(payload.get("scope") or "private"),
        allow_cli_fallback=False,
        timeout_s=float(payload.get("timeoutS") or 10.0),
    )
    client = module.CortexClient(config)
    transport = client.continuity_transport()
    outcomes: List[Dict[str, Any]] = []
    for op in payload.get("ops") or []:
        method = str(op["method"])
        if method == "capabilities":
            outcome = transport.capabilities()
        elif method == "deleteCapture" or method == "delete_capture":
            outcome = transport.deleteCapture(op["request"])
        elif method in {"append", "resume", "acknowledge", "feedback"}:
            outcome = getattr(transport, method)(op["request"])
        elif method == "health":
            outcome = client.health()
        else:
            raise ValueError(f"unsupported op method: {method}")
        outcomes.append(outcome)
    return {
        "outcomes": outcomes,
        "lastTransport": getattr(client, "last_transport", None),
    }


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        result = run(payload)
    except Exception as exc:  # pragma: no cover - surfaced to the TS test
        print(json.dumps({"error": str(exc), "type": type(exc).__name__}))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
