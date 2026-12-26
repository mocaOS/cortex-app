"""``hermes cortex`` CLI commands for the Cortex v2 memory provider.

Hermes discovers this file next to ``__init__.py`` and calls
``register_cli(subparser)`` so the provider can add top-level commands. Hermes
v0.19 builds the ``cortex`` parser itself (``subparsers.add_parser("cortex")``,
``prog`` ending in ``cortex``) and dispatches through
``getattr(cli_module, "cortex_command")``; older hosts pass the raw subparsers
action; standalone callers (tests, :func:`main`) pass a plain argument parser.
All three shapes are supported — the ``cortex`` parser is never nested twice.

Four commands are registered, all speaking to Cortex **only** through
:class:`client.CortexClient` (no direct HTTP, no third-party deps):

``hermes cortex status``   local configuration/availability probe (no network;
                          ``--advice`` adds one live ``/health`` tier-advice probe)
``hermes cortex verify``   end-to-end health + read-path probe + tier advice
``hermes cortex recall``   evidence-first recall (fenced items, citations) over
                          one scope (`--scope`), a subset (`--scopes a,b`) or
                          every authorized scope (`--all-scopes`, which also
                          overrides a pinned scope); with no flag the client
                          default applies (pin, else all authorized scopes)
``hermes cortex sync``     recall-time deltas since a sequence, or record a note

``status``/``verify`` also render :func:`client.format_tier_advice`: the live
3 tier lights plus the optional additive 4th Vision light, what already works
and which environment edit buys the next tier (no benchmark numbers, URLs or
keys are baked in).

Every command exits ``0`` on success and ``1`` on failure, and prints JSON with
``--json`` (machine/agent friendly) or short human-readable lines otherwise.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
import urllib.parse
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, TextIO

__all__ = ["register_cli", "main", "cortex_command"]

PLUGIN_DIR = Path(__file__).resolve().parent
CLI_VERSION = "2.3.3"

CORTEX_USAGE = (
    "usage: hermes cortex {status,verify,recall,sync} ...\n"
    "\n"
    "Cortex v2 institutional memory (evidence-first recall, fail-closed\n"
    "checkpoints, local sync).\n"
    "\n"
    "commands:\n"
    "  status   show local configuration/availability (--advice: one /health probe)\n"
    "  verify   probe server health and the read path\n"
    "  recall   evidence-first recall with standing and citations\n"
    "           (pinned scope or all authorized scopes by default; --scope,\n"
    "           --scopes, --all-scopes)\n"
    "  sync     show deltas since a sequence, or record a note as evidence\n"
)

_CORTEX_DESCRIPTION = (
    "Cortex v2 institutional memory: evidence-first recall with "
    "standing and citations, fail-closed checkpoints and local sync."
)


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
format_tier_advice = _client_module.format_tier_advice
ALL_SCOPES_WILDCARD = getattr(_client_module, "ALL_SCOPES_WILDCARD", "*")


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

def _is_cortex_parser(candidate: Any) -> bool:
    """True when ``candidate`` already *is* the ``cortex`` command parser.

    Hermes v0.19 does ``plugin_parser = subparsers.add_parser("cortex", ...)``
    and hands that parser (``prog`` like ``"hermes cortex"``) straight to
    ``register_cli``. Nesting a second ``cortex`` level there is what made
    ``hermes cortex status`` fail with ``invalid choice: 'status'``.
    """
    if not isinstance(candidate, argparse.ArgumentParser):
        return False
    prog = str(getattr(candidate, "prog", "") or "")
    return prog.strip().split()[-1:] == ["cortex"]


def _cortex_parser(container: Any) -> argparse.ArgumentParser:
    """Return the parser that owns the ``status|verify|recall|sync`` commands.

    * a subparsers action (older Hermes) → ``add_parser("cortex")``;
    * a parser whose ``prog`` already ends in ``cortex`` (Hermes v0.19) → used
      as-is, never nested again;
    * anything else (standalone tests, :func:`main`) → a nested ``cortex``
      subparser, exactly as before.
    """
    if hasattr(container, "add_parser"):
        return container.add_parser(
            "cortex",
            help="Cortex v2 institutional memory (recall, verify, sync)",
            description=_CORTEX_DESCRIPTION,
        )
    if _is_cortex_parser(container):
        return container
    return container.add_subparsers(dest="cortex_parser").add_parser(
        "cortex",
        help="Cortex v2 institutional memory (recall, verify, sync)",
        description=_CORTEX_DESCRIPTION,
    )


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


def _redact_error_text(text: str, client: Any = None) -> str:
    api_key = ""
    if client is not None:
        try:
            api_key = str(getattr(getattr(client, "config", None), "api_key", "") or "")
        except Exception:
            api_key = ""
    redactor = getattr(_client_module, "redact_secrets", None)
    if callable(redactor):
        return str(redactor(text, api_key))
    return text


def _failure(exc: BaseException, client: Any = None) -> Dict[str, Any]:
    code = getattr(exc, "code", "") or "error"
    payload: Dict[str, Any] = {
        "success": False,
        "error": _redact_error_text(str(exc), client),
        "code": code,
    }
    status = getattr(exc, "status", None)
    if status is not None:
        payload["status"] = int(status)
    transport = getattr(exc, "transport", "")
    if transport:
        payload["transport"] = transport
    retry_after = getattr(exc, "retry_after_s", None)
    if retry_after is not None:
        payload["retry_after_s"] = retry_after
    is_timeout = bool(getattr(exc, "timeout", False))
    if not is_timeout:
        lowered = payload["error"].lower()
        if "timed out" in lowered or "no answer within" in lowered or "daemon busy" in lowered:
            is_timeout = True
    if is_timeout:
        payload["busy"] = True
    return payload


def _circuit_summary(client: Any) -> Dict[str, Any]:
    """Runtime transport/circuit fields (local only — never touches the network)."""
    try:
        status = client.circuit_status()
    except Exception:  # pragma: no cover - defensive
        status = {}
    summary: Dict[str, Any] = {
        "transport": status.get("transport", "none"),
        "daemon_reachable": status.get("daemon_reachable"),
        "circuit_state": status.get("circuit_state", "closed"),
        "circuit_open_until": status.get("circuit_open_until", ""),
        "circuit_retry_in_s": status.get("circuit_retry_in_s", 0),
        "last_error": status.get("last_error", ""),
        "last_error_code": status.get("last_error_code", ""),
    }
    if status.get("retry_after_s") is not None:
        summary["retry_after_s"] = status.get("retry_after_s")
    return summary


_SECRET_QUERY_HINTS = (
    "key",
    "token",
    "secret",
    "password",
    "passwd",
    "sig",
    "auth",
    "credential",
)


def _sanitize_url(url: str) -> str:
    """Strip userinfo and secret-looking query parameters from a URL.

    Uses ``client.sanitize_url`` when the client exports one; otherwise an
    inline ``urlsplit`` fallback keeps credentials out of ``status``/``verify``
    human output and ``--json`` payloads (or a ``.env``-fed URL leaking into a
    log line).
    """
    sanitizer = getattr(_client_module, "sanitize_url", None)
    if callable(sanitizer):
        try:
            return str(sanitizer(url))
        except Exception:
            pass
    raw = str(url or "")
    if not raw:
        return raw
    try:
        parts = urllib.parse.urlsplit(raw)
        host = parts.hostname or ""
        port = parts.port
    except Exception:
        # Unparseable URL: blindly scrub anything that looks like userinfo.
        return str(raw).replace("@", "%40")
    if not parts.scheme and not parts.netloc:
        return raw
    if host and ":" in host and not host.startswith("["):
        host = f"[{host}]"
    netloc = f"{host}:{port}" if (host and port is not None) else host
    query = ""
    if parts.query:
        kept: List[tuple] = []
        for key, value in urllib.parse.parse_qsl(parts.query, keep_blank_values=True):
            lowered = key.lower()
            if any(hint in lowered for hint in _SECRET_QUERY_HINTS):
                continue
            kept.append((key, value))
        query = urllib.parse.urlencode(kept)
    return urllib.parse.urlunsplit((parts.scheme, netloc, parts.path, query, parts.fragment))


def _config_summary(client: Any) -> Dict[str, Any]:
    config = client.config
    permitted = bool(config.cli_fallback_permitted())
    summary: Dict[str, Any] = {
        "provider": "cortex",
        "available": bool(client.available()),
        "url": _sanitize_url(config.url),
        "scope": config.scope,
        "scope_pinned": bool(config.scope_pinned),
        "timeout_s": config.timeout_s,
        "timeout_explicit": bool(config.timeout_explicit),
        "cli": config.cli,
        "allow_cli_fallback": bool(config.allow_cli_fallback),
        "cli_fallback_forced": bool(config.allow_cli_forced),
        "cli_fallback_permitted": permitted,
        "read_only": bool(config.read_only),
        "sync_turns": bool(config.sync_turns),
        "url_is_loopback": bool(config.loopback),
        "configured_transport": "http+cli" if permitted else "http",
        "version": CLI_VERSION,
    }
    summary.update(_circuit_summary(client))
    return summary


_sibling_helpers_cache: Optional[tuple] = None


def _sibling_helpers() -> tuple:
    """Load ``__init__._format_citation`` / ``_format_locator`` when available.

    Shared rendering keeps the CLI human output byte-for-byte aligned with the
    fenced recall context. Loaded lazily, cached once, and every failure falls
    back to the inline stdlib-only formatters below.
    """
    global _sibling_helpers_cache
    if _sibling_helpers_cache is not None:
        return _sibling_helpers_cache
    module = None
    try:
        from . import __init__ as module  # type: ignore
    except Exception:
        module = None
    if module is None:
        target = PLUGIN_DIR / "__init__.py"
        for candidate in list(sys.modules.values()):
            path = getattr(candidate, "__file__", "") or ""
            if not path:
                continue
            try:
                if Path(path).resolve() == target:
                    module = candidate
                    break
            except Exception:
                continue
    if module is None:
        path = PLUGIN_DIR / "__init__.py"
        if path.is_file():
            try:
                spec = importlib.util.spec_from_file_location(
                    "cortex_hermes_plugin_sibling", path
                )
                if spec is not None and spec.loader is not None:
                    loaded = importlib.util.module_from_spec(spec)
                    sys.modules.setdefault(spec.name, loaded)
                    spec.loader.exec_module(loaded)
                    module = loaded
            except Exception:
                module = None
    fmt_cite = getattr(module, "_format_citation", None) if module is not None else None
    fmt_loc = getattr(module, "_format_locator", None) if module is not None else None
    _sibling_helpers_cache = (
        fmt_cite if callable(fmt_cite) else None,
        fmt_loc if callable(fmt_loc) else None,
    )
    return _sibling_helpers_cache


def _format_citation(cite: Any) -> str:
    """Render one citation cleanly; never leak a Python dict repr."""
    if isinstance(cite, Mapping):
        fmt = _sibling_helpers()[0]
        if fmt is not None:
            try:
                rendered = str(fmt(cite)).strip()
                if rendered and not rendered.startswith("{"):
                    return rendered
            except Exception:
                pass
        evidence_id = str(
            cite.get("evidenceId")
            or cite.get("evidence_id")
            or cite.get("id")
            or ""
        ).strip()
        source_uri = str(
            cite.get("sourceUri")
            or cite.get("source_uri")
            or cite.get("uri")
            or ""
        ).strip()
        if source_uri and evidence_id:
            return f"{source_uri} ({evidence_id})"
        if evidence_id:
            return evidence_id
        if source_uri:
            return source_uri
        try:
            return json.dumps(dict(cite), sort_keys=True, default=str)
        except Exception:
            return "citation"
    return str(cite)


def _citation_items(raw: Any) -> List[Any]:
    """Normalize a citations value (list, single dict, string, or junk)."""
    if raw is None:
        return []
    if isinstance(raw, Mapping):
        return [raw]
    if isinstance(raw, str):
        return [raw] if raw.strip() else []
    if isinstance(raw, (list, tuple)):
        return list(raw)
    try:
        return list(raw)
    except TypeError:
        return [raw]


def _locator_sanitize(value: Any) -> str:
    return " ".join(str(value if value is not None else "").split())


def _normalize_locator(locator: Mapping[str, Any]) -> Dict[str, Any]:
    """Accept snake_case locator keys alongside the v2 camelCase contract."""
    out: Dict[str, Any] = dict(locator)
    aliases = {
        "source_uri": "sourceUri",
        "parent_source_uri": "parentSourceUri",
        "heading_path": "headingPath",
        "page_end": "pageEnd",
        "derived_caption": "derivedCaption",
        "cell_range": "cellRange",
        "xml_path": "xmlPath",
        "start_line": "startLine",
        "end_line": "endLine",
    }
    for snake, camel in aliases.items():
        if camel not in out and snake in out:
            out[camel] = out[snake]
    return out


def _format_locator_fallback(locator: Mapping[str, Any]) -> str:
    """Clean inline locator label used when the sibling formatter is absent."""
    parts: List[str] = []
    source = (
        locator.get("parentSourceUri")
        if str(locator.get("kind") or "") == "image"
        else None
    ) or locator.get("sourceUri") or ""
    if isinstance(source, str) and source.strip():
        clean = source.strip().split("?", 1)[0].split("#", 1)[0].rstrip("/")
        last = clean.rsplit("/", 1)[-1]
        if last:
            parts.append(_locator_sanitize(last))
    page = locator.get("page")
    page_end = locator.get("pageEnd")
    if page not in (None, ""):
        if page_end not in (None, "") and page_end != page:
            parts.append(f"pp. {page}-{page_end}")
        else:
            parts.append(f"p. {page}")
    heading = locator.get("headingPath") or locator.get("section")
    if isinstance(heading, list):
        segments = [_locator_sanitize(seg) for seg in heading if isinstance(seg, str)]
        heading = " > ".join(seg for seg in segments if seg)
    if isinstance(heading, str) and heading.strip():
        parts.append(_locator_sanitize(heading))
    sheet = locator.get("sheet")
    if isinstance(sheet, str) and sheet.strip():
        parts.append(_locator_sanitize(sheet))
    cell = locator.get("cellRange") or ""
    if not cell and locator.get("row") not in (None, ""):
        column = str(locator.get("column") or "").strip()
        cell = f"{column.upper() if column else ''}{locator.get('row')}"
    if isinstance(cell, str) and cell.strip():
        parts.append(_locator_sanitize(cell).upper())
    xml_path = locator.get("xmlPath")
    if isinstance(xml_path, str) and xml_path.strip():
        parts.append(_locator_sanitize(xml_path))
    start = locator.get("startLine")
    end = locator.get("endLine")
    if start not in (None, ""):
        parts.append(
            f"L{start}" if end in (None, "", start) else f"L{start}-L{end}"
        )
    elif end not in (None, ""):
        parts.append(f"L{end}")
    return " · ".join(parts) if parts else "document"


def _locator_label(item: Mapping[str, Any]) -> str:
    raw_label = item.get("locator_label")
    if not isinstance(raw_label, str) or not raw_label.strip():
        raw_label = item.get("locatorLabel")
    if isinstance(raw_label, str) and raw_label.strip():
        return _locator_sanitize(raw_label)
    raw_locator = item.get("locator")
    if isinstance(raw_locator, Mapping) and raw_locator:
        locator = _normalize_locator(raw_locator)
        fmt_loc = _sibling_helpers()[1]
        if fmt_loc is not None:
            try:
                rendered = str(fmt_loc(locator)).strip()
                if rendered:
                    return rendered
            except Exception:
                pass
        return _format_locator_fallback(locator)
    return ""


def _contested_alternatives(item: Mapping[str, Any]) -> List[Any]:
    raw = item.get("contestedAlternatives")
    if raw is None:
        raw = item.get("contested_alternatives")
    if raw is None:
        return []
    if isinstance(raw, Mapping):
        return [raw]
    if isinstance(raw, str):
        return [raw] if raw.strip() else []
    if isinstance(raw, (list, tuple)):
        return list(raw)
    return []


def _render_item(item: Dict[str, Any]) -> List[str]:
    label = str(item.get("type") or item.get("kind") or "evidence")
    ident = str(item.get("id") or item.get("evidence_id") or item.get("belief_id") or "?")
    standing = str(item.get("standing") or "")
    scope_id = str(
        item.get("scopeId") or item.get("scope_id") or item.get("scope") or ""
    ).strip()
    head_parts = [label, ident]
    if standing:
        head_parts.append(f"standing={standing}")
    if scope_id:
        head_parts.append(f"scope={scope_id}")
    head = f"- [{' '.join(head_parts)}]"
    lines = [f'{head} "{item.get("text") or item.get("content") or ""}"']
    source_uri = str(item.get("sourceUri") or item.get("source_uri") or "").strip()
    if source_uri:
        lines.append(f"  source: {source_uri}")
    location = _locator_label(item)
    if location:
        lines.append(f"  location: {location}")
    raw_citations = item.get("citations")
    if raw_citations is None:
        raw_citations = item.get("derived_from")
    if raw_citations is None:
        raw_citations = item.get("derivedFrom")
    formatted = [
        formatted_cite
        for formatted_cite in (_format_citation(cite) for cite in _citation_items(raw_citations))
        if formatted_cite
    ]
    if formatted:
        lines.append(f"  cites: {', '.join(formatted[:6])}")
    valid_at = str(item.get("valid_at") or item.get("validAt") or "").strip()
    if valid_at:
        lines.append(f"  valid_at: {valid_at}")
    for alternative in _contested_alternatives(item):
        suffix = ""
        if isinstance(alternative, Mapping):
            text = str(
                alternative.get("content") or alternative.get("text") or ""
            ).strip()
            belief_id = str(
                alternative.get("beliefId")
                or alternative.get("belief_id")
                or alternative.get("id")
                or ""
            ).strip()
            alt_standing = str(alternative.get("standing") or "").strip()
            meta = []
            if belief_id:
                meta.append(f"belief_id={belief_id}")
            if alt_standing:
                meta.append(f"standing={alt_standing}")
            if meta:
                suffix = f" ({', '.join(meta)})"
        else:
            text = str(alternative or "").strip()
        if text:
            lines.append(f'  contested alternative: "{text[:240]}"{suffix}')
    return lines


# ---------------------------------------------------------------------------
# commands
# ---------------------------------------------------------------------------

def _fallback_line(summary: Dict[str, Any]) -> str:
    """One human line explaining the CLI-fallback policy in force."""
    if summary["cli_fallback_permitted"]:
        note = ""
    elif not summary["cli"]:
        note = ""
    elif not summary["allow_cli_fallback"]:
        note = " (disabled by CORTEX_ALLOW_CLI=0)"
    elif not summary["url_is_loopback"]:
        note = " (remote url; CORTEX_ALLOW_CLI=1 forces it)"
    else:
        note = ""
    state = "permitted" if summary["cli_fallback_permitted"] else "off"
    return f"cli: {summary['cli'] or '(none)'}; fallback={state}{note}"


def _transport_line(summary: Dict[str, Any]) -> str:
    """One human line for transport truth.

    ``transport`` is the *runtime* value from ``circuit_status()`` (``"none"``
    before any request in this process), so a config-only ``status`` must not
    render a bare ``transport: none`` — an operator with a healthy daemon reads
    that as "no transport configured". Until a probe runs, the configured
    transport is the honest answer.
    """
    runtime = summary.get("transport")
    configured = str(summary.get("configured_transport") or "http")
    if runtime in (None, "", "none"):
        return f"transport: {configured} (not probed; config-only)"
    return f"transport: {runtime}"


def _circuit_line(summary: Dict[str, Any]) -> str:
    """One human line for the per-instance HTTP circuit breaker."""
    reachable = summary.get("daemon_reachable")
    if reachable is None:
        reachable_text = "not probed (run 'hermes cortex verify' to probe)"
    else:
        reachable_text = "yes" if reachable else "no"
    line = (
        f"circuit: {summary.get('circuit_state', 'closed')} "
        f"(daemon_reachable={reachable_text}"
    )
    if summary.get("circuit_retry_in_s"):
        line += f", retry_in_s={int(summary['circuit_retry_in_s'])}"
    if summary.get("circuit_open_until"):
        line += f", open_until={summary['circuit_open_until']}"
    if summary.get("last_error_code"):
        line += f", last_error_code={summary['last_error_code']}"
    return line + ")"


def cmd_status(args: argparse.Namespace) -> int:
    """Local configuration probe — never touches the network unless ``--advice``.

    ``--advice`` opts into one ``/health`` probe so the operator sees the live
    tier, the three tier lights plus the optional 4th Vision light, what already
    works and which environment edit buys the next tier. Plain ``status`` stays
    offline and therefore stays safe in a panel.
    Both modes report the per-instance circuit breaker state (doc 21 §3).

    Config-only mode has not probed anything, so it says so: the human lines
    render ``transport: <configured_transport> (not probed; config-only)`` and
    ``daemon_reachable=not probed (run 'hermes cortex verify' to probe)``
    instead of a misleading ``transport: none`` / ``daemon_reachable=unknown``.
    JSON stays machine-stable: ``transport: "none"`` and
    ``daemon_reachable: null`` before a probe, plus ``reachability_probed``.
    """
    client = _client(args)
    summary = _config_summary(client)
    failed = False
    if bool(getattr(args, "advice", False)):
        try:
            advice = format_tier_advice(client.health())
        except CortexError as exc:
            failed = True
            summary["tier_advice"] = {"ok": False, "error": _redact_error_text(str(exc), client),
                                      "code": exc.code}
            advice = None
        else:
            summary["tier_advice"] = advice
    else:
        advice = None
    # Refresh after any probe so transport/daemon_reachable are truthful.
    summary.update(_circuit_summary(client))
    summary["reachability_probed"] = summary["daemon_reachable"] is not None
    state = "available" if summary["available"] else "unavailable"
    lines = [
        f"cortex: {state} (url={summary['url']}, scope={summary['scope']})",
        _transport_line(summary),
        _fallback_line(summary),
        _circuit_line(summary),
    ]
    if bool(getattr(args, "advice", False)):
        if failed:
            lines.append(f"tier advice FAILED — {summary['tier_advice']['error']}")
        else:
            lines.extend((advice or {}).get("lines") or [])
    _emit(summary, as_json=bool(getattr(args, "json", False)), lines=lines)
    return 0 if summary["available"] and not failed else 1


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
        advice = format_tier_advice(health)
        payload.update(
            {
                "success": True,
                "ok": True,
                "health": health,
                "recall_status": str(probe.get("status") or ("ok" if items else "nothing_known")),
                "item_count": len(items),
                "transport": client.last_transport,
                "tier_advice": advice,
            }
        )
    except CortexError as exc:
        payload.update(_failure(exc, client))
    except Exception as exc:  # defensive: a CLI must always answer with JSON
        payload.update({"success": False, "ok": False, "error": _redact_error_text(str(exc), client), "code": "error"})

    lines = [
        (
            f"cortex: verify ok — server {payload.get('health', {}).get('version', '?')} "
            f"at {payload.get('url', '?')} (scope={payload.get('scope', '?')}, "
            f"recall={payload.get('recall_status', '?')}, transport={payload.get('transport', '?')})"
        )
        if payload["ok"]
        else (
            f"cortex: verify FAILED (daemon busy / timed out) — {payload.get('error', 'unknown error')}"
            if payload.get("busy")
            else f"cortex: verify FAILED — {payload.get('error', 'unknown error')}"
        )
    ]
    advice = payload.get("tier_advice") if isinstance(payload.get("tier_advice"), dict) else {}
    if advice.get("ok"):
        lines.extend(advice.get("lines") or [])
    _emit(payload, as_json=bool(getattr(args, "json", False)), lines=lines)
    return 0 if payload["ok"] else 1


def _recall_scope_selection(args: argparse.Namespace) -> tuple:
    """Map ``--scope`` / ``--scopes`` / ``--all-scopes`` to recall kwargs.

    Returns ``(kwargs, label)``. With no scope flag at all nothing is returned
    (``({}, "")``) so the *client* applies its own default: an unpinned profile
    sends no scope field (the server searches every authorized scope) while an
    explicitly pinned ``CORTEX_SCOPE`` is honoured. ``--all-scopes`` is the
    explicit override that sends ``"*"`` even on a pinned profile.
    ``--scope`` and ``--scopes`` are mutually exclusive (doc 20 §2 R1); the
    parser enforces that before this runs.
    """
    raw_scopes = getattr(args, "scopes", None)
    scope_id = str(getattr(args, "scope", "") or "").strip()
    if bool(getattr(args, "all_scopes", False)):
        return {"scope_ids": ALL_SCOPES_WILDCARD}, ALL_SCOPES_WILDCARD
    if raw_scopes is not None:
        parts = str(raw_scopes).split(",")
        if any(not part.strip() for part in parts):
            raise ValueError(
                "--scopes must be a comma-separated list of non-empty scope ids "
                "(empty items like 'a,,b' or a trailing comma are rejected)"
            )
        names = [part.strip() for part in parts]
        if ALL_SCOPES_WILDCARD in names:
            if len(names) > 1:
                raise ValueError("--scopes '*' cannot be combined with concrete scope ids")
            return {"scope_ids": ALL_SCOPES_WILDCARD}, ALL_SCOPES_WILDCARD
        return {"scope_ids": names}, ",".join(names)
    if scope_id:
        return {"scope": scope_id}, scope_id
    # No explicit selection: let the client decide (pin or full authorized scope).
    return {}, ""


def cmd_recall(args: argparse.Namespace) -> int:
    """Evidence-first recall across one scope, a subset, or all authorized ones."""
    query = str(getattr(args, "query", "") or "").strip()
    payload: Dict[str, Any] = {"success": False, "provider": "cortex", "query": query}
    if not query:
        payload.update({"error": "query is required", "code": "invalid_request"})
        _emit(payload, as_json=bool(getattr(args, "json", False)),
              lines=["cortex: recall FAILED — query is required"])
        return 1
    try:
        scope_kwargs, scope_label = _recall_scope_selection(args)
    except ValueError as exc:
        payload.update({"error": str(exc), "code": "invalid_request"})
        _emit(payload, as_json=bool(getattr(args, "json", False)),
              lines=[f"cortex: recall FAILED — {payload['error']}"])
        return 1
    try:
        client = _client(args)
        if not scope_label:
            # No explicit selection: report the effective scope the client applies
            # (the pinned profile scope, or "*" for every authorized scope).
            scope_label = client.scope if client.scope_pinned else ALL_SCOPES_WILDCARD
        response = client.recall(
            query,
            k=int(getattr(args, "k", 8)),
            max_tokens=int(getattr(args, "max_tokens", 2000)),
            min_standing=str(getattr(args, "min_standing", "proposed")),
            **scope_kwargs,
        )
    except CortexError as exc:
        payload.update(_failure(exc, client))
        _emit(payload, as_json=bool(getattr(args, "json", False)),
              lines=[f"cortex: recall FAILED — {payload['error']}"])
        return 1
    except Exception as exc:
        payload.update(
            {
                "error": _redact_error_text(str(exc) or exc.__class__.__name__, client),
                "code": "error",
            }
        )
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
            "scope": scope_label,
        }
    )
    scopes_queried = response.get("scopesQueried")
    if scopes_queried is None:
        scopes_queried = response.get("scopes_queried")
    if scopes_queried is not None:
        payload["scopes_queried"] = list(scopes_queried)
    scope_facets = response.get("scopeFacets")
    if scope_facets is None:
        scope_facets = response.get("scope_facets")
    if scope_facets is not None:
        payload["scope_facets"] = (
            list(scope_facets) if isinstance(scope_facets, (list, tuple)) else scope_facets
        )
    abstention_reason = response.get("abstentionReason")
    if abstention_reason is None:
        abstention_reason = response.get("abstention_reason")
    if abstention_reason is not None:
        payload["abstention_reason"] = abstention_reason
    lines: List[str] = [
        f"cortex: recall {payload['status']} ({payload['count']} item(s), "
        f"scope={scope_label})"
    ]
    for item in items:
        if isinstance(item, dict):
            lines.extend(_render_item(item))
    _emit(payload, as_json=bool(getattr(args, "json", False)), lines=lines)
    return 0


def _effective_write_scope(client: Any, response: Any = None) -> str:
    """The concrete single scope a write actually landed in (never ``"*"``)."""
    if isinstance(response, Mapping):
        scope = response.get("scope")
        if isinstance(scope, str) and scope.strip():
            return scope.strip()
    getter = getattr(client, "effective_write_scope", None)
    if callable(getter):
        try:
            value = getter()
            if isinstance(value, str) and value.strip():
                return value.strip()
        except Exception:
            pass
    scope = str(getattr(client, "scope", "") or "").strip()
    if not scope or scope == ALL_SCOPES_WILDCARD:
        return "private"
    return scope


def cmd_sync(args: argparse.Namespace) -> int:
    """Show deltas since a sequence, or record a note as durable evidence."""
    content = str(getattr(args, "content", "") or "").strip()
    since = getattr(args, "since_seq", None)
    payload: Dict[str, Any] = {"success": False, "provider": "cortex"}
    if content and since is not None:
        payload.update(
            {
                "error": "pass either a note to record or --since-seq, not both",
                "code": "invalid_request",
            }
        )
        _emit(
            payload,
            as_json=bool(getattr(args, "json", False)),
            lines=[f"cortex: sync FAILED — {payload['error']}"],
        )
        return 1
    try:
        client = _client(args)
        if content:
            response = client.record(
                content,
                source_class="hermes_cli_sync",
                source_uri="hermes://cli/sync",
                recorded_by="hermes-cli",
            )
            scope = _effective_write_scope(client, response)
            payload.update(
                {"success": True, "mode": "record", "scope": scope, "response": response}
            )
            lines = [f"cortex: recorded evidence in scope {scope}"]
        else:
            response = client.watch(since_seq=since)
            deltas = (
                response.get("deltas")
                or response.get("watchDeltas")
                or response.get("items")
                or []
            )
            scope = _effective_write_scope(client)
            payload.update(
                {
                    "success": True,
                    "mode": "watch",
                    "scope": scope,
                    "count": len(deltas),
                    "deltas": deltas,
                    "next_seq": response.get("next_seq", response.get("nextSeq")),
                }
            )
            lines = [
                f"cortex: {len(deltas)} delta(s) in scope {scope} "
                f"(next_seq={payload['next_seq']})"
            ]
    except CortexError as exc:
        payload.update(_failure(exc, client))
        lines = [f"cortex: sync FAILED — {payload['error']}"]
        _emit(payload, as_json=bool(getattr(args, "json", False)), lines=lines)
        return 1
    except Exception as exc:
        payload.update(
            {
                "error": _redact_error_text(str(exc) or exc.__class__.__name__, client),
                "code": "error",
            }
        )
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

    ``subparser`` may be the ``cortex`` parser Hermes v0.19 creates itself, the
    top-level ``argparse`` subparsers action older hosts pass in, or a plain
    parser (used by tests and ``main``). The ``cortex`` parser is used directly
    whenever the host already made one, so ``hermes cortex status`` never turns
    into a nested ``hermes cortex cortex status``.
    """
    cortex = _cortex_parser(subparser)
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
    status.add_argument(
        "--hermes-home",
        default=argparse.SUPPRESS,
        help="Hermes profile home (default: $HERMES_HOME or ~/.hermes; overrides the parent flag)",
    )
    status.add_argument("--json", action="store_true", help="machine-readable output")
    status.add_argument(
        "--advice",
        action="store_true",
        help="probe /health once and print live tier advice (network)",
    )
    status.set_defaults(handler=cmd_status, func=cmd_status, cortex_command="status")

    verify = commands.add_parser("verify", help="probe server health and the read path")
    verify.add_argument("--query", default="cortex verify", help="recall probe query")
    verify.add_argument(
        "--hermes-home",
        default=argparse.SUPPRESS,
        help="Hermes profile home (default: $HERMES_HOME or ~/.hermes; overrides the parent flag)",
    )
    verify.add_argument("--json", action="store_true", help="machine-readable output")
    verify.set_defaults(handler=cmd_verify, func=cmd_verify, cortex_command="verify")

    recall = commands.add_parser(
        "recall",
        help="evidence-first recall (all authorized scopes unless a scope is pinned)",
    )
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
    scope_group = recall.add_mutually_exclusive_group()
    scope_group.add_argument(
        "--scope",
        default=None,
        metavar="ID",
        help="search exactly one scope id ('*' = all authorized scopes)",
    )
    scope_group.add_argument(
        "--scopes",
        default=None,
        metavar="A,B",
        help="search a subset of scopes (comma-separated scope ids)",
    )
    scope_group.add_argument(
        "--all-scopes",
        action="store_true",
        help=(
            "search every authorized scope, overriding a pinned scope "
            "(the default when no scope flag is given and nothing is pinned)"
        ),
    )
    recall.add_argument(
        "--hermes-home",
        default=argparse.SUPPRESS,
        help="Hermes profile home (default: $HERMES_HOME or ~/.hermes; overrides the parent flag)",
    )
    recall.add_argument("--json", action="store_true", help="machine-readable output")
    recall.set_defaults(handler=cmd_recall, func=cmd_recall, cortex_command="recall")

    sync = commands.add_parser("sync", help="show deltas since a sequence or record a note")
    sync.add_argument("content", nargs="?", default="", help="note to record as evidence")
    sync.add_argument(
        "--since-seq", type=_non_negative_int, default=None, help="last seen change sequence"
    )
    sync.add_argument(
        "--hermes-home",
        default=argparse.SUPPRESS,
        help="Hermes profile home (default: $HERMES_HOME or ~/.hermes; overrides the parent flag)",
    )
    sync.add_argument("--json", action="store_true", help="machine-readable output")
    sync.set_defaults(handler=cmd_sync, func=cmd_sync, cortex_command="sync")

    # A bare `hermes cortex` prints help; the host dispatches `args.func(args)`
    # (Hermes v0.19) while `main`/older hosts read `args.handler`.
    cortex.set_defaults(handler=None, func=cortex_command, cortex_command="")
    return cortex


def cortex_command(args: argparse.Namespace) -> int:
    """Hermes v0.19 dispatch point: run the selected ``cortex`` subcommand.

    Hermes looks this function up by name (``getattr(cli_mod,
    "cortex_command")``), binds it as ``func`` and calls ``args.func(args)``.
    With no subcommand selected it prints the command summary and succeeds so
    a bare ``hermes cortex`` is never an error.
    """
    handler = getattr(args, "handler", None)
    if not callable(handler):
        handler = getattr(args, "func", None)
    if callable(handler) and handler is not cortex_command:
        return int(handler(args) or 0)
    sys.stdout.write(CORTEX_USAGE)
    return 0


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
