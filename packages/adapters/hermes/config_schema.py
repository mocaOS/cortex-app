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
    "config_path",
    "load_config",
    "save_config",
]

DEFAULT_URL = "http://127.0.0.1:8787"
DEFAULT_SCOPE = "private"
DEFAULT_TIMEOUT_S = 5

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
    existing file is preserved for keys the panel did not send.
    """
    path = config_path(hermes_home)
    existing: Dict[str, Any] = dict(load_config(hermes_home))
    for key, value in (values or {}).items():
        name = str(key)
        if name in SECRET_KEYS or name not in CONFIG_KEYS or value is None:
            continue
        existing[name] = value
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(existing, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:  # pragma: no cover - exotic filesystems
        pass
    return path
