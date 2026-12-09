"""``hermes cortex`` CLI commands for the Cortex v2 memory provider.

Hermes discovers this file next to ``__init__.py`` and calls
``register_cli(subparser)`` so the provider can add top-level commands. Four
commands are registered, all speaking to Cortex **only** through
:class:`client.CortexClient` (no direct HTTP, no third-party deps):

``hermes cortex status``   local configuration/availability probe (no network)
``hermes cortex verify``   end-to-end health + read-path probe
``hermes cortex recall``   evidence-first recall (fenced items, citations)
``hermes cortex sync``     recall-time deltas since a sequence, or record a note

Every command exits ``0`` on success and ``1`` on failure, and prints JSON with
``--json`` (machine/agent friendly) or short human-readable lines otherwise.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, TextIO

__all__ = ["register_cli", "main"]

PLUGIN_DIR = Path(__file__).resolve().parent
CLI_VERSION = "2.0.0-alpha.1"


def _load_client_module() -> Any:
    """Load ``client.py`` as a package sibling or as a flat plugin file."""
    try:
        from . import client as client_module  # type: ignore

        return client_module
    except Exception:  # pragma: no cover - Hermes flat-module load path
        path = PLUGIN_DIR / "client.py"
        spec = importlib.util.spec_from_file_location("cortex_hermes_cli_client", path)
        if spec is None or spec.loader is None:
            raise ImportError(f"cannot load Cortex client from {path}")
        module = importlib.util.module_from_spec(spec)
        sys.modules.setdefault(spec.name, module)
        spec.loader.exec_module(module)
        return module


_client_module = _load_client_module()
CortexClient = _client_module.CortexClient
CortexError = _client_module.CortexError


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

def _add_parser(container: Any, name: str, **kwargs: Any) -> argparse.ArgumentParser:
    """Accept either a subparsers action or a bare top-level parser."""
    if hasattr(container, "add_parser"):
        return container.add_parser(name, **kwargs)
    return container.add_subparsers(dest=f"{name}_parser").add_parser(name, **kwargs)


def _hermes_home(args: argparse.Namespace) -> str:
    return str(getattr(args, "hermes_home", "") or "").strip()


def _client(args: argparse.Namespace) -> Any:
    return CortexClient.from_env(_hermes_home(args))


def _positive_int(raw: str) -> int:
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise argparse.ArgumentTypeError(f"expected an integer, got {raw!r}")
    if value < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return value


def _non_negative_int(raw: str) -> int:
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise argparse.ArgumentTypeError(f"expected an integer, got {raw!r}")
    if value < 0:
        raise argparse.ArgumentTypeError("expected a non-negative integer")
    return value


def _emit(
    payload: Dict[str, Any],
    *,
    as_json: bool,
    lines: Sequence[str],
    stream: Optional[TextIO] = None,
) -> None:
    out = stream or sys.stdout
    if as_json:
        out.write(json.dumps(payload, indent=2, sort_keys=True) + "\n")
    else:
        for line in lines:
            out.write(line + "\n")


def _failure(exc: BaseException) -> Dict[str, Any]:
    code = getattr(exc, "code", "") or "error"
    payload: Dict[str, Any] = {
        "success": False,
        "error": str(exc),
        "code": code,
    }
    status = getattr(exc, "status", None)
    if status is not None:
        payload["status"] = int(status)
    transport = getattr(exc, "transport", "")
    if transport:
        payload["transport"] = transport
    return payload


def _config_summary(client: Any) -> Dict[str, Any]:
    config = client.config
    return {
        "provider": "cortex",
        "available": bool(client.available()),
        "url": config.url,
        "scope": config.scope,
        "timeout_s": config.timeout_s,
        "cli": config.cli,
        "allow_cli_fallback": bool(config.allow_cli_fallback),
        "transport": "http+cli" if config.cli and config.allow_cli_fallback else "http",
        "version": CLI_VERSION,
    }


def _render_item(item: Dict[str, Any]) -> List[str]:
    label = str(item.get("type") or item.get("kind") or "evidence")
    ident = str(item.get("id") or item.get("evidence_id") or item.get("belief_id") or "?")
    standing = str(item.get("standing") or "")
    head = f"- [{label} {ident}]"
    if standing:
        head = f"- [{label} {ident} standing={standing}]"
    lines = [f'{head} "{item.get("text") or item.get("content") or ""}"']
    citations = item.get("citations") or item.get("derived_from") or []
    if citations:
        lines.append(f"  cites: {', '.join(str(cite) for cite in citations[:6])}")
    return lines


# ---------------------------------------------------------------------------
# commands
# ---------------------------------------------------------------------------

def cmd_status(args: argparse.Namespace) -> int:
    """Local configuration probe — never touches the network."""
    summary = _config_summary(_client(args))
    state = "available" if summary["available"] else "unavailable"
    lines = [
        f"cortex: {state} (url={summary['url']}, scope={summary['scope']}, "
        f"transport={summary['transport']})",
        f"cli: {summary['cli'] or '(none)'}; fallback="
        f"{'on' if summary['allow_cli_fallback'] else 'off'}",
    ]
    _emit(summary, as_json=bool(getattr(args, "json", False)), lines=lines)
    return 0 if summary["available"] else 1


def cmd_verify(args: argparse.Namespace) -> int:
    """Probe /health and the read path; a failure exits 1."""
    client = _client(args)
    query = str(getattr(args, "query", "") or "cortex verify")
    payload: Dict[str, Any] = {"success": False, "ok": False, "provider": "cortex"}
    payload.update({k: v for k, v in _config_summary(client).items() if k != "available"})
    try:
        health = client.health()
        probe = client.recall(query, k=1, max_tokens=64)
        items = probe.get("items") or probe.get("results") or []
        payload.update(
            {
                "success": True,
                "ok": True,
                "health": health,
                "recall_status": str(probe.get("status") or ("ok" if items else "nothing_known")),
                "item_count": len(items),
                "transport": client.last_transport,
            }
        )
    except CortexError as exc:
        payload.update(_failure(exc))
    except Exception as exc:  # defensive: a CLI must always answer with JSON
        payload.update({"success": False, "ok": False, "error": str(exc), "code": "error"})

    lines = [
        (
            f"cortex: verify ok — server {payload.get('health', {}).get('version', '?')} "
            f"at {payload.get('url', '?')} (scope={payload.get('scope', '?')}, "
            f"recall={payload.get('recall_status', '?')}, transport={payload.get('transport', '?')})"
        )
        if payload["ok"]
        else f"cortex: verify FAILED — {payload.get('error', 'unknown error')}"
    ]
    _emit(payload, as_json=bool(getattr(args, "json", False)), lines=lines)
    return 0 if payload["ok"] else 1


def cmd_recall(args: argparse.Namespace) -> int:
    """Evidence-first recall, rendered as fenced-free CLI lines or raw JSON."""
    query = str(getattr(args, "query", "") or "").strip()
    payload: Dict[str, Any] = {"success": False, "provider": "cortex", "query": query}
    if not query:
        payload.update({"error": "query is required", "code": "invalid_request"})
        _emit(payload, as_json=bool(getattr(args, "json", False)),
              lines=["cortex: recall FAILED — query is required"])
        return 1
    client = _client(args)
    try:
        response = client.recall(
            query,
            k=int(getattr(args, "k", 8)),
            max_tokens=int(getattr(args, "max_tokens", 2000)),
            min_standing=str(getattr(args, "min_standing", "proposed")),
        )
    except CortexError as exc:
        payload.update(_failure(exc))
        _emit(payload, as_json=bool(getattr(args, "json", False)),
              lines=[f"cortex: recall FAILED — {payload['error']}"])
        return 1
    items = response.get("items") or response.get("results") or []
    payload.update(
        {
            "success": True,
            "status": str(response.get("status") or ("ok" if items else "nothing_known")),
            "count": len(items),
            "items": items,
        }
    )
    lines: List[str] = [
        f"cortex: recall {payload['status']} ({payload['count']} item(s), "
        f"scope={client.scope})"
    ]
    for item in items:
        if isinstance(item, dict):
            lines.extend(_render_item(item))
    _emit(payload, as_json=bool(getattr(args, "json", False)), lines=lines)
    return 0


def cmd_sync(args: argparse.Namespace) -> int:
    """Show deltas since a sequence, or record a note as durable evidence."""
    client = _client(args)
    content = str(getattr(args, "content", "") or "").strip()
    payload: Dict[str, Any] = {"success": False, "provider": "cortex"}
    try:
        if content:
            response = client.record(
                content,
                source_class="hermes_cli_sync",
                source_uri="hermes://cli/sync",
                recorded_by="hermes-cli",
            )
            payload.update({"success": True, "mode": "record", "response": response})
            lines = [f"cortex: recorded evidence in scope {client.scope}"]
        else:
            since = getattr(args, "since_seq", None)
            response = client.watch(since_seq=since)
            deltas = (
                response.get("deltas")
                or response.get("watchDeltas")
                or response.get("items")
                or []
            )
            payload.update(
                {
                    "success": True,
                    "mode": "watch",
                    "count": len(deltas),
                    "deltas": deltas,
                    "next_seq": response.get("next_seq", response.get("nextSeq")),
                }
            )
            lines = [
                f"cortex: {len(deltas)} delta(s) in scope {client.scope} "
                f"(next_seq={payload['next_seq']})"
            ]
    except CortexError as exc:
        payload.update(_failure(exc))
        lines = [f"cortex: sync FAILED — {payload['error']}"]
        _emit(payload, as_json=bool(getattr(args, "json", False)), lines=lines)
        return 1
    _emit(payload, as_json=bool(getattr(args, "json", False)), lines=lines)
    return 0


# ---------------------------------------------------------------------------
# registration
# ---------------------------------------------------------------------------

def register_cli(subparser: Any) -> argparse.ArgumentParser:
    """Register ``hermes cortex status|verify|recall|sync``.

    ``subparser`` may be the top-level ``argparse`` subparsers action Hermes
    passes in, or a plain parser (used by tests and ``main``).
    """
    cortex = _add_parser(
        subparser,
        "cortex",
        help="Cortex v2 institutional memory (recall, verify, sync)",
        description=(
            "Cortex v2 institutional memory: evidence-first recall with "
            "standing and citations, fail-closed checkpoints and local sync."
        ),
    )
    cortex.add_argument(
        "--hermes-home",
        default=os.environ.get("HERMES_HOME", "").strip(),
        help="Hermes profile home (default: $HERMES_HOME or ~/.hermes)",
    )
    commands = cortex.add_subparsers(
        dest="cortex_command",
        metavar="{status,verify,recall,sync}",
    )

    status = commands.add_parser("status", help="show local configuration/availability")
    status.add_argument("--json", action="store_true", help="machine-readable output")
    status.set_defaults(handler=cmd_status, cortex_command="status")

    verify = commands.add_parser("verify", help="probe server health and the read path")
    verify.add_argument("--query", default="cortex verify", help="recall probe query")
    verify.add_argument("--json", action="store_true", help="machine-readable output")
    verify.set_defaults(handler=cmd_verify, cortex_command="verify")

    recall = commands.add_parser("recall", help="evidence-first recall")
    recall.add_argument("query", help="entity names and concrete keywords")
    recall.add_argument("--k", type=_positive_int, default=8, help="max items (default 8)")
    recall.add_argument(
        "--max-tokens", type=_positive_int, default=2000, help="context budget (default 2000)"
    )
    recall.add_argument(
        "--min-standing",
        choices=["proposed", "corroborated", "accepted"],
        default="proposed",
        help="lowest standing to include",
    )
    recall.add_argument("--json", action="store_true", help="machine-readable output")
    recall.set_defaults(handler=cmd_recall, cortex_command="recall")

    sync = commands.add_parser("sync", help="show deltas since a sequence or record a note")
    sync.add_argument("content", nargs="?", default="", help="note to record as evidence")
    sync.add_argument(
        "--since-seq", type=_non_negative_int, default=None, help="last seen change sequence"
    )
    sync.add_argument("--json", action="store_true", help="machine-readable output")
    sync.set_defaults(handler=cmd_sync, cortex_command="sync")

    cortex.set_defaults(handler=None, cortex_command="")
    return cortex


def _build_parser(prog: str = "hermes") -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog=prog, description="Hermes Agent")
    register_cli(parser)
    return parser


def main(argv: Optional[Sequence[str]] = None, *, prog: str = "hermes") -> int:
    parser = _build_parser(prog=prog)
    args = parser.parse_args(list(argv) if argv is not None else None)
    handler = getattr(args, "handler", None)
    if handler is None:
        parser.print_help()
        return 0
    return int(handler(args) or 0)


if __name__ == "__main__":  # pragma: no cover - manual invocation
    raise SystemExit(main(prog="hermes"))
