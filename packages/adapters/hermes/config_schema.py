"""Hermes dashboard configuration panel descriptor for the Cortex v2 provider.

Hermes loads this file next to ``__init__.py`` to render the memory-provider
settings panel. It is standard-library only, has no import-time side effects
and never touches the network.

Hermes ``v1.0.7`` declares provider panels as a frozen
:class:`ProviderConfigSchema` (from ``plugins.memory.config_schema``) so the
plugin host can encode it as a record across the isolation boundary. The same
``CONFIG_SCHEMA`` also stays iterable/indexable as the legacy panel descriptor
list (one dict per field) for direct consumers and existing tests.

Storage contract (matches :class:`client.CortexConfig` and the provider's
``save_config``):

* Non-secret values live in the provider-owned sidecar
  ``$HERMES_HOME/cortex.json`` (mode ``0600``, atomic replace).
* Secrets (``CORTEX_API_KEY``) live in ``$HERMES_HOME/.env`` and are read
  through Hermes' secret scope. **No secret is ever written to the sidecar.**
"""

import json
import math
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Mapping

__all__ = [
    "PANEL_SCHEMA",
    "CONFIG_SCHEMA",
    "SECRET_KEYS",
    "CONFIG_KEYS",
    "BOOLEAN_KEYS",
    "DEFAULT_URL",
    "DEFAULT_SCOPE",
    "DEFAULT_TIMEOUT_S",
    "DEFAULT_READ_ONLY",
    "DEFAULT_SYNC_TURNS",
    "DEFAULT_REQUIRE_GRANT",
    "resolve_hermes_home",
    "coerce_value",
    "config_path",
    "load_config",
    "save_config",
]

DEFAULT_URL = "http://127.0.0.1:8787"
DEFAULT_SCOPE = "private"
DEFAULT_TIMEOUT_S = 5
DEFAULT_READ_ONLY = False
DEFAULT_SYNC_TURNS = True
DEFAULT_REQUIRE_GRANT = False
DEFAULT_PROMPT_NOTE = ""
DEFAULT_RECALL_TOOL_NOTE = ""
PROMPT_NOTE_MAX_CHARS = 600

#: Single authoritative panel descriptor. Field vocabulary is the one Hermes
#: documents for ``get_config_schema()``: key, description, secret, required,
#: env_var, url, default, choices, type, minimum/maximum/step.
PANEL_SCHEMA: List[Dict[str, Any]] = [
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
        "key": "require_grant",
        "description": (
            "Require an explicit cortex/recipient-grant@1 grant object for every "
            "memory mutation (default false; alias requireGrant accepted on read)"
        ),
        "type": "boolean",
        "default": DEFAULT_REQUIRE_GRANT,
        "required": False,
    },
    {
        "key": "prompt_note",
        "description": (
            "Optional static operator note appended after SYSTEM_PROMPT_BLOCK "
            "(<= 600 chars; survives upgrades without editing __init__.py)"
        ),
        "type": "string",
        "default": DEFAULT_PROMPT_NOTE,
        "required": False,
        "max_length": PROMPT_NOTE_MAX_CHARS,
    },
    {
        "key": "recall_tool_note",
        "description": (
            "Optional static operator note appended to the cortex_recall tool "
            "description (<= 600 chars; survives upgrades without editing __init__.py)"
        ),
        "type": "string",
        "default": DEFAULT_RECALL_TOOL_NOTE,
        "required": False,
        "max_length": PROMPT_NOTE_MAX_CHARS,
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

# -- Hermes v1.0.7 ProviderConfigSchema compatibility -------------------------

try:
    from plugins.memory.config_schema import (  # type: ignore[import-not-found]
        KIND_BOOL,
        KIND_NUMBER,
        KIND_SECRET,
        KIND_SELECT,
        KIND_TEXT,
        STORAGE_PROVIDER,
        ProviderConfigSchema,
        ProviderField,
        ProviderFieldOption,
    )
except ImportError:  # standalone / non-Hermes install: same pure-data shapes
    STORAGE_PROVIDER = "provider"
    KIND_TEXT = "text"
    KIND_SELECT = "select"
    KIND_SECRET = "secret"
    KIND_BOOL = "bool"
    KIND_NUMBER = "number"

    @dataclass(frozen=True)
    class ProviderFieldOption:  # type: ignore[no-redef]
        """A single choice for a ``select`` field."""

        value: str
        label: str
        description: str = ""

    @dataclass(frozen=True)
    class ProviderField:  # type: ignore[no-redef]
        """One configurable field (mirror of Hermes' pure-data class)."""

        key: str
        label: str
        kind: str = KIND_TEXT
        default: str = ""
        description: str = ""
        placeholder: str = ""
        options: tuple = ()
        env_key: Any = None
        aliases: tuple = ()
        env_fallbacks: tuple = ()
        inline: bool = False
        group: str = ""
        info: str = ""
        scope: str = "host"

        @property
        def is_secret(self) -> bool:
            return self.kind == KIND_SECRET

        def allowed_values(self) -> set:
            return {opt.value for opt in self.options}

    @dataclass(frozen=True)
    class ProviderConfigSchema:  # type: ignore[no-redef]
        """A provider plugin's declared config surface (Hermes-compatible)."""

        name: str
        label: str
        storage: str = STORAGE_PROVIDER
        docs_url: str = ""
        fields: tuple = ()

        def inline_fields(self) -> tuple:
            return tuple(f for f in self.fields if f.inline)


_FIELD_KINDS = {
    "url": KIND_TEXT,
    "scope": KIND_SELECT,
    "cli": KIND_TEXT,
    "timeout_s": KIND_NUMBER,
    "read_only": KIND_BOOL,
    "sync_turns": KIND_BOOL,
    "require_grant": KIND_BOOL,
    "prompt_note": KIND_TEXT,
    "recall_tool_note": KIND_TEXT,
    "api_key": KIND_SECRET,
}

_FIELD_LABELS = {
    "url": "Cortex server URL",
    "scope": "Default scope",
    "cli": "Cortex CLI path",
    "timeout_s": "Timeout (seconds)",
    "read_only": "Read-only role",
    "sync_turns": "Sync turns",
    "require_grant": "Require explicit grant",
    "prompt_note": "Operator prompt note",
    "recall_tool_note": "Recall tool note",
    "api_key": "API key",
}

_INLINE_KEYS = frozenset({"url", "scope", "read_only", "api_key"})


def _default_as_text(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return ""
    return str(value)


def _build_provider_fields() -> tuple:
    fields = []
    for panel_field in PANEL_SCHEMA:
        key = str(panel_field["key"])
        options = ()
        choices = panel_field.get("choices")
        if choices:
            options = tuple(
                ProviderFieldOption(value=str(choice), label=str(choice).capitalize())
                for choice in choices
            )
        fields.append(
            ProviderField(
                key=key,
                label=_FIELD_LABELS.get(key, key.replace("_", " ").title()),
                kind=_FIELD_KINDS.get(key, KIND_TEXT),
                default=_default_as_text(panel_field.get("default", "")),
                description=str(panel_field.get("description", "")),
                options=options,
                env_key=panel_field.get("env_var") or None,
                inline=key in _INLINE_KEYS,
            )
        )
    return tuple(fields)


@dataclass(frozen=True)
class CortexProviderConfigSchema(ProviderConfigSchema):
    """``ProviderConfigSchema`` record that still iterates like the panel list.

    ``dataclasses.is_dataclass(CONFIG_SCHEMA)`` is ``True`` so Hermes' plugin
    host wire codec encodes it as a ``ProviderConfigSchema`` record, while
    ``for field in CONFIG_SCHEMA: field["key"]`` and
    ``[f["key"] for f in CONFIG_SCHEMA]`` keep working exactly like the
    original list-of-dicts descriptor.
    """

    def __iter__(self):
        return iter(PANEL_SCHEMA)

    def __len__(self) -> int:
        return len(PANEL_SCHEMA)

    def __getitem__(self, index: Any) -> Any:
        if isinstance(index, str):
            for field in PANEL_SCHEMA:
                if field.get("key") == index:
                    return field
            raise KeyError(index)
        return PANEL_SCHEMA[index]

    def __contains__(self, item: Any) -> bool:
        if isinstance(item, str):
            return any(field.get("key") == item for field in PANEL_SCHEMA)
        return item in PANEL_SCHEMA


CONFIG_SCHEMA = CortexProviderConfigSchema(
    name="cortex",
    label="Cortex v2",
    storage=STORAGE_PROVIDER,
    docs_url="https://cortexskills.org/hermes/SKILL.md",
    fields=_build_provider_fields(),
)

#: Field names that must never be serialized into ``cortex.json``.
SECRET_KEYS = frozenset(
    {"api_key", "token", "secret", "password", "authorization", "bearer"}
)

#: Non-secret keys the sidecar may hold (everything the panel can persist).
CONFIG_KEYS = frozenset(
    field["key"] for field in PANEL_SCHEMA if field["key"] not in SECRET_KEYS
)

#: Keys stored as JSON booleans, coerced so a panel string never lands raw.
BOOLEAN_KEYS = frozenset(
    field["key"] for field in PANEL_SCHEMA if field.get("type") == "boolean"
)

#: Numeric keys validated/coerced on save (e.g. timeout_s bounds).
_NUMERIC_FIELDS = {
    field["key"]: field for field in PANEL_SCHEMA if field.get("type") == "number"
}

#: Bounded string note keys validated on save (blank drops the override).
_NOTE_FIELDS = {
    field["key"]: field for field in PANEL_SCHEMA if isinstance(field.get("max_length"), int)
}

#: Non-secret sidecar-only keys preserved across panel saves (never secrets or unknown keys).
_PRESERVED_SIDECAR_KEYS = frozenset(
    {
        "tool_notes",
        "requireGrant",
        "continuity_enabled",
        "continuity_task_key",
        "continuity_recipient",
        "continuity_cursor_path",
    }
)

_TRUE_WORDS = frozenset({"1", "true", "yes", "on"})
_FALSE_WORDS = frozenset({"0", "false", "no", "off"})


def _is_blank(value: Any) -> bool:
    """True for an empty/whitespace panel string (means "use the default")."""
    return isinstance(value, str) and not value.strip()


def coerce_value(name: str, value: Any) -> Any:
    """Normalize a panel value for one sidecar key.

    Booleans stay booleans; ``timeout_s`` is validated as a finite number
    within its declared ``[1, 120]`` bounds (raising ``ValueError`` on
    non-numeric or out-of-range input). A blank string never becomes ``False``
    (or ``0``): ``save_config`` drops the stored key so the field falls back to
    its default, matching ``client._sidecar_bool("", default)``.
    """
    key = str(name)
    if key in BOOLEAN_KEYS:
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
    field = _NUMERIC_FIELDS.get(key)
    if field is not None:
        if _is_blank(value):
            return value
        minimum = field.get("minimum", 1)
        maximum = field.get("maximum", 120)
        message = f"Invalid value for '{key}': expected a number between {minimum} and {maximum}"
        if isinstance(value, bool):
            raise ValueError(message)
        if isinstance(value, (int, float)):
            number = float(value)
        elif isinstance(value, str):
            try:
                number = float(value.strip())
            except (TypeError, ValueError) as exc:
                raise ValueError(message) from exc
        else:
            raise ValueError(message)
        if not math.isfinite(number) or number < minimum or number > maximum:
            raise ValueError(message)
        return int(number) if number.is_integer() else number
    note_field = _NOTE_FIELDS.get(key)
    if note_field is not None:
        if _is_blank(value):
            return ""
        if not isinstance(value, str):
            raise ValueError(f"Invalid value for '{key}': expected a string")
        cleaned = value.replace("\r\n", "\n").replace("\r", "\n").strip()
        max_len = int(note_field.get("max_length", PROMPT_NOTE_MAX_CHARS))
        if len(cleaned) > max_len:
            raise ValueError(
                f"Invalid value for '{key}': maximum length is {max_len} characters"
            )
        return cleaned
    return value


# Backward-compatible private aliases.
_coerce_value = coerce_value


def resolve_hermes_home(hermes_home: str = "") -> Path:
    """Resolve the active Hermes home directory.

    Honors an explicit ``hermes_home`` first, then ``$HERMES_HOME``, else
    ``~/.hermes``. Always applies ``~`` expansion.
    """
    explicit = str(hermes_home or "").strip()
    env = os.environ.get("HERMES_HOME", "").strip()
    raw = explicit or env
    if raw:
        return Path(raw).expanduser()
    return (Path.home() / ".hermes").expanduser()


# Backward-compatible private alias.
_home = resolve_hermes_home


def config_path(hermes_home: str = "") -> Path:
    """Return ``$HERMES_HOME/cortex.json`` for the given (or active) profile."""
    return resolve_hermes_home(hermes_home) / "cortex.json"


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


def save_config(
    values: Mapping[str, Any],
    hermes_home: str = "",
    *,
    clear_none: bool = False,
) -> Path:
    """Merge non-secret ``values`` into ``cortex.json`` atomically with mode 0600.

    Secret keys and unknown keys in ``values`` are skipped. When
    ``clear_none=True`` (used by Hermes v1.0.7 ``write_config_fields``),
    ``None`` values remove the stored key; otherwise ``None`` values are skipped.
    Because the existing file is re-read through :func:`load_config` (which
    filters to known non-secret keys), any pre-existing secret or unknown keys
    in the sidecar are **stripped** when the file is rewritten; known
    non-secret keys the panel did not send are preserved. A blank string for a
    boolean or numeric key means "use the default", so any stored override of
    that key is dropped instead of being persisted as ``False``/``0``.

    The write goes to a unique ``mkstemp`` file in the same directory, chmodded
    ``0600`` before any content is written, fsynced, then atomically replaced;
    the temp file is cleaned up on any failure (no fixed ``.json.tmp`` race and
    no world-readable umask window).
    """
    path = config_path(hermes_home)
    existing: Dict[str, Any] = {
        key: value
        for key, value in load_config(hermes_home).items()
        if key in CONFIG_KEYS and key not in SECRET_KEYS
    }
    try:
        raw_existing = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw_existing, Mapping):
            for key in _PRESERVED_SIDECAR_KEYS:
                if key in raw_existing and key not in SECRET_KEYS:
                    existing[key] = raw_existing[key]
    except (OSError, ValueError):
        pass
    for key, value in (values or {}).items():
        name = str(key)
        if name in SECRET_KEYS or name not in CONFIG_KEYS:
            continue
        if value is None:
            if clear_none:
                existing.pop(name, None)
            continue
        if (name in BOOLEAN_KEYS or name in _NUMERIC_FIELDS or name in _NOTE_FIELDS) and _is_blank(
            value
        ):
            existing.pop(name, None)
            continue
        existing[name] = coerce_value(name, value)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(existing, indent=2, sort_keys=True) + "\n"
    fd, tmp_name = tempfile.mkstemp(
        prefix=".cortex.json.", suffix=".tmp", dir=str(path.parent)
    )
    tmp_path = Path(tmp_name)
    fd_owned_by_handle = False
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            fd_owned_by_handle = True
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        if not fd_owned_by_handle:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise
    return path
