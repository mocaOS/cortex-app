"""Hermes dashboard configuration panel descriptor for the Cortex v2 provider.

Hermes loads this file next to ``__init__.py`` to render the memory-provider
settings panel. It is standard-library only, has no import-time side effects
and never touches the network.

Storage contract (matches :class:`client.CortexConfig` and the provider's
``save_config``):

* Non-secret values live in the provider-owned sidecar
  ``$HERMES_HOME/cortex.json`` (mode ``0600``, atomic replace).
* Secrets (``CORTEX_API_KEY``) live in ``$HERMES_HOME/.env`` and are read
  through Hermes' secret scope. **No secret is ever written to the sidecar.**
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Dict, Mapping

__all__ = [
    "CONFIG_SCHEMA",
    "SECRET_KEYS",
    "CONFIG_KEYS",
    "DEFAULT_URL",
    "DEFAULT_SCOPE",
    "DEFAULT_TIMEOUT_S",
    "DEFAULT_READ_ONLY",
    "DEFAULT_SYNC_TURNS",
    "config_path",
    "load_config",
    "save_config",
]

DEFAULT_URL = "http://127.0.0.1:8787"
DEFAULT_SCOPE = "private"
DEFAULT_TIMEOUT_S = 5
DEFAULT_READ_ONLY = False
DEFAULT_SYNC_TURNS = True

#: Panel descriptor. Field vocabulary is the one Hermes documents for
#: ``get_config_schema()``: key, description, secret, required, env_var, url,
#: default, choices, type, minimum/maximum/step.
CONFIG_SCHEMA = [
    {
        "key": "url",
        "description": "Local Cortex v2 server URL",
        "type": "string",
        "default": DEFAULT_URL,
        "required": True,
        "url": True,
    },
    {
        "key": "scope",
        "description": "Default scope id for recall and writes",
        "type": "string",
        "default": DEFAULT_SCOPE,
        "required": True,
        "choices": ["private", "team", "org"],
    },
    {
        "key": "cli",
        "description": (
            "Optional cortex CLI path used when the server is unreachable "
            "(loopback URLs only unless CORTEX_ALLOW_CLI=1 forces it)"
        ),
        "type": "string",
        "default": "",
        "required": False,
    },
    {
        "key": "timeout_s",
        "description": (
            "Per-request timeout in seconds; when set explicitly it applies to "
            "every operation (otherwise per-operation defaults apply)"
        ),
        "type": "number",
        "default": DEFAULT_TIMEOUT_S,
        "required": False,
        "minimum": 1,
        "maximum": 120,
        "step": 1,
    },
    {
        "key": "read_only",
        "description": (
            "The Cortex role is read-only: skip automatic transcript capture "
            "(explicit cortex_record/cortex_assert/cortex_forget still try and "
            "surface the server's insufficient_role envelope)"
        ),
        "type": "boolean",
        "default": DEFAULT_READ_ONLY,
        "required": False,
    },
    {
        "key": "sync_turns",
        "description": (
            "Record each primary turn automatically as hermes_turn evidence "
            "(turn off to keep recall without per-turn writes)"
        ),
        "type": "boolean",
        "default": DEFAULT_SYNC_TURNS,
        "required": False,
    },
    {
        "key": "api_key",
        "description": "Cortex API key (written to .env by Hermes, never to cortex.json)",
        "type": "string",
        "secret": True,
        "required": False,
        "env_var": "CORTEX_API_KEY",
        "default": "",
    },
]

#: Field names that must never be serialized into ``cortex.json``.
SECRET_KEYS = frozenset({"api_key", "token", "secret", "password"})

#: Non-secret keys the sidecar may hold (everything the panel can persist).
CONFIG_KEYS = frozenset(
    field["key"] for field in CONFIG_SCHEMA if field["key"] not in SECRET_KEYS
)

#: Keys stored as JSON booleans, coerced so a panel string never lands raw.
BOOLEAN_KEYS = frozenset(
    field["key"] for field in CONFIG_SCHEMA if field.get("type") == "boolean"
)

_TRUE_WORDS = frozenset({"1", "true", "yes", "on"})
_FALSE_WORDS = frozenset({"0", "false", "no", "off"})


def _is_blank(value: Any) -> bool:
    """True for an empty/whitespace panel string (means "use the default")."""
    return isinstance(value, str) and not value.strip()


def _coerce_value(name: str, value: Any) -> Any:
    """Normalize a panel value for one sidecar key (booleans stay booleans).

    A blank string never becomes ``False``: ``save_config`` drops the stored
    key so the field falls back to its default, matching
    ``client._sidecar_bool("", default)``.
    """
    if name not in BOOLEAN_KEYS:
        return value
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if _is_blank(value):
        return value
    raw = str(value).strip().lower()
    if raw in _TRUE_WORDS:
        return True
    if raw in _FALSE_WORDS:
        return False
    return bool(raw)


def _home(hermes_home: str = "") -> Path:
    home = str(hermes_home or "").strip() or os.environ.get("HERMES_HOME", "").strip()
    return Path(home).expanduser() if home else Path.home() / ".hermes"


def config_path(hermes_home: str = "") -> Path:
    """Return ``$HERMES_HOME/cortex.json`` for the given (or active) profile."""
    return _home(hermes_home) / "cortex.json"


def load_config(hermes_home: str = "") -> Dict[str, Any]:
    """Read persisted non-secret settings; missing/unreadable file yields ``{}``.

    Secret and unknown keys are filtered out so a panel re-render can never
    echo credentials back into the UI or a log line.
    """
    try:
        raw = config_path(hermes_home).read_text(encoding="utf-8")
    except OSError:
        return {}
    try:
        data = json.loads(raw)
    except ValueError:
        return {}
    if not isinstance(data, Mapping):
        return {}
    return {
        str(key): value
        for key, value in data.items()
        if str(key) in CONFIG_KEYS and str(key) not in SECRET_KEYS
    }


def save_config(values: Mapping[str, Any], hermes_home: str = "") -> Path:
    """Merge non-secret ``values`` into ``cortex.json`` atomically with mode 0600.

    Secret keys (and ``None`` values) are skipped without touching them; the
    existing file is preserved for keys the panel did not send. A blank string
    for a boolean key means "use the default", so any stored override of that
    key is dropped instead of being persisted as ``False``.
    """
    path = config_path(hermes_home)
    existing: Dict[str, Any] = dict(load_config(hermes_home))
    for key, value in (values or {}).items():
        name = str(key)
        if name in SECRET_KEYS or name not in CONFIG_KEYS or value is None:
            continue
        if name in BOOLEAN_KEYS and _is_blank(value):
            existing.pop(name, None)
            continue
        existing[name] = _coerce_value(name, value)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(existing, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:  # pragma: no cover - exotic filesystems
        pass
    return path
