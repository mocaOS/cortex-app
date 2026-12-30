"""Hermes v1.0.7 runtime & hygiene contract tests for the Cortex memory provider.

Two layers:

1. Packaging / stdlib-only AST contract — runs on *every* Python (bare system
   Python 3.13 and Hermes' Python 3.14) with zero skips. It asserts the six
   distributable files plus the catalog entry exist, that every unconditional
   import in the adapter modules is standard-library or a relative/sibling
   adapter module (only guarded ``try/except ImportError`` blocks may import
   ``agent.*`` or ``plugins.*``), and that Hermes' 8 KB discovery contract
   markers are present in ``__init__.py``.
2. Real Hermes v1.0.7 runtime integration — executed when the Hermes runtime
   (``plugins.memory``, ``agent.*``, ``hermes_cli.*``, ``ruamel.yaml``) is
   importable, and cleanly skipped with an explicit reason on bare system
   Python. Exercises a temp ``HERMES_HOME`` with all six files installed under
   ``plugins/cortex/`` (discovery positive + negative control), the
   ``MemoryManager.describe_recall()`` indicator, ``get_provider_config_schema``,
   the catalog ``entry_from_mapping`` contract (plus the legacy-keys red proof)
   and the zero-warning ``validate_plugin_dir`` gate.

Stdlib ``unittest`` only; no network; temp ``HERMES_HOME`` cleaned up in
``tearDown``.
"""

from __future__ import annotations

import ast
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, List, Tuple

PLUGIN_DIR = Path(__file__).resolve().parents[1]

#: The six distributable files of the Hermes plugin package.
DISTRIBUTABLE_FILES: Tuple[str, ...] = (
    "__init__.py",
    "client.py",
    "cli.py",
    "config_schema.py",
    "plugin.yaml",
    "README.md",
)
CATALOG_ENTRY_FILE = "plugin-catalog-entry.yaml"

#: Modules whose unconditional imports are audited for the stdlib-only contract.
AUDITED_MODULES: Tuple[str, ...] = (
    "__init__.py",
    "client.py",
    "cli.py",
    "config_schema.py",
)

#: Relative/sibling adapter modules an unconditional import may name.
SIBLING_MODULES = frozenset({"client", "config_schema", "cli"})
GUARDABLE_HERMES_ROOTS = frozenset({"agent", "plugins"})


def audit_imports(source: str, filename: str = "<string>") -> List[str]:
    """Return violations of the stdlib-only import contract for *source*.

    A violation is any import outside a guarded ``try`` block (one whose
    handlers catch ``ImportError`` / ``ModuleNotFoundError`` / ``Exception``)
    whose top-level module is not in ``sys.stdlib_module_names`` and is not a
    relative import or a sibling adapter module. Inside a guarded block,
    ``agent.*`` / ``plugins.*`` are allowed; anything else third-party still
    violates the contract.
    """
    tree = ast.parse(source, filename=filename)
    violations: List[str] = []
    stdlib = sys.stdlib_module_names

    def _handler_guards_import(handlers: List[ast.ExceptHandler]) -> bool:
        for handler in handlers:
            exc_type = handler.type
            if exc_type is None:  # bare ``except:``
                return True
            names: set[str] = set()

            def collect(node: ast.AST) -> None:
                if isinstance(node, ast.Name):
                    names.add(node.id)
                elif isinstance(node, ast.Tuple):
                    for elt in node.elts:
                        collect(elt)

            collect(exc_type)
            if names & {"ImportError", "ModuleNotFoundError", "Exception"}:
                return True
        return False

    def _check_import(node: ast.Import | ast.ImportFrom, guarded: bool) -> None:
        entries: List[Tuple[str, int]] = []
        if isinstance(node, ast.Import):
            for alias in node.names:
                entries.append((alias.name, 0))
        else:
            entries.append((node.module or "", int(node.level or 0)))
        for module, level in entries:
            if level > 0:  # relative import: ``from . import client``
                continue
            root = module.split(".", 1)[0]
            if root in stdlib or root in SIBLING_MODULES:
                continue
            if guarded and root in GUARDABLE_HERMES_ROOTS:
                continue
            violations.append(f"{filename}:{node.lineno}: {module}")

    def _visit(node: ast.AST, guarded: bool) -> None:
        if isinstance(node, ast.Try):
            body_guarded = guarded or _handler_guards_import(node.handlers)
            for child in node.body:
                _visit(child, body_guarded)
            for handler in node.handlers:
                for child in handler.body:
                    _visit(child, guarded)
            for child in node.orelse:
                _visit(child, guarded)
            for child in node.finalbody:
                _visit(child, guarded)
            return
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            _check_import(node, guarded)
            return
        for child in ast.iter_child_nodes(node):
            _visit(child, guarded)

    for statement in tree.body:
        _visit(statement, False)
    return violations


class TestHermesV107PackagingAndStdlibContract(unittest.TestCase):
    """Packaging and stdlib-only hygiene — runs on every Python, zero skips."""

    def test_six_file_layout_exists(self) -> None:
        for name in DISTRIBUTABLE_FILES:
            path = PLUGIN_DIR / name
            self.assertTrue(path.is_file(), f"missing distributable file: {path}")
            self.assertGreater(path.stat().st_size, 0, f"empty distributable file: {path}")
        catalog = PLUGIN_DIR / CATALOG_ENTRY_FILE
        self.assertTrue(catalog.is_file(), f"missing catalog entry: {catalog}")

    def test_unconditional_imports_are_stdlib_or_sibling(self) -> None:
        for name in AUDITED_MODULES:
            source = (PLUGIN_DIR / name).read_text(encoding="utf-8")
            with self.subTest(module=name):
                violations = audit_imports(source, filename=name)
                self.assertEqual(
                    [],
                    violations,
                    f"{name} imports non-stdlib modules outside a guarded "
                    f"try/except ImportError block: {violations}",
                )

    def test_ast_scanner_flags_third_party_import_red_proof(self) -> None:
        violations = audit_imports("import requests\n", filename="red_proof.py")
        self.assertTrue(
            any("requests" in violation for violation in violations),
            f"scanner failed to flag synthetic `import requests`: {violations}",
        )

    def test_ast_scanner_flags_unconditional_hermes_import_red_proof(self) -> None:
        violations = audit_imports(
            "from agent.memory_provider import MemoryProvider\n",
            filename="red_proof.py",
        )
        self.assertTrue(
            any("agent.memory_provider" in violation for violation in violations),
            f"scanner failed to flag unguarded Hermes import: {violations}",
        )

    def test_discovery_contract_markers_in_first_8kb(self) -> None:
        head = (PLUGIN_DIR / "__init__.py").read_bytes()[:8192]
        self.assertIn(b"MemoryProvider", head)
        self.assertIn(b"register_memory_provider", head)


# -- Guarded Hermes v1.0.7 runtime imports ----------------------------------
# On bare system Python these fail with ModuleNotFoundError and the runtime
# tests skip with an explicit reason; under Hermes' Python 3.14 they load the
# real runtime so the integration tests exercise it.

HERMES_RUNTIME = False
HERMES_SKIP_REASON = "Hermes v1.0.7 runtime not importable in this interpreter"

try:  # pragma: no cover - exercised only under Hermes Python 3.14
    import plugins.memory as _hermes_memory
    from agent.memory_provider import MemoryProvider as _HermesMemoryProvider
    from agent.memory_manager import MemoryManager as _HermesMemoryManager
    from plugins.memory.config_schema import (
        ProviderConfigSchema as _HermesProviderConfigSchema,
        get_provider_config_schema as _get_provider_config_schema,
    )
    from hermes_cli.plugin_catalog import (
        PluginCatalogEntry as _HermesPluginCatalogEntry,
        entry_from_mapping as _entry_from_mapping,
    )
    from hermes_cli.plugin_validate import validate_plugin_dir as _validate_plugin_dir
    from ruamel.yaml import YAML as _RuamelYAML
except Exception as _exc:  # bare system Python: clean skip with explicit reason
    HERMES_RUNTIME = False
    HERMES_SKIP_REASON = (
        f"Hermes v1.0.7 runtime not importable in this interpreter "
        f"({type(_exc).__name__}: {_exc})"
    )
else:
    HERMES_RUNTIME = True
    HERMES_SKIP_REASON = ""


@unittest.skipUnless(HERMES_RUNTIME, HERMES_SKIP_REASON)
class TestHermesV107RuntimeIntegration(unittest.TestCase):
    """Real Hermes v1.0.7 runtime contracts against an isolated HERMES_HOME."""

    def setUp(self) -> None:
        self._old_hermes_home = os.environ.get("HERMES_HOME")
        self.home = Path(tempfile.mkdtemp(prefix="cortex-hermes-v107-"))
        self.plugin_dir = self.home / "plugins" / "cortex"
        self.plugin_dir.mkdir(parents=True)
        for name in DISTRIBUTABLE_FILES:
            shutil.copy2(PLUGIN_DIR / name, self.plugin_dir / name)
        os.environ["HERMES_HOME"] = str(self.home)

    def tearDown(self) -> None:
        if self._old_hermes_home is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = self._old_hermes_home
        shutil.rmtree(self.home, ignore_errors=True)

    def _load_provider(self) -> Any:
        provider = _hermes_memory.load_memory_provider("cortex")
        self.assertIsNotNone(provider, "load_memory_provider('cortex') returned None")
        return provider

    def test_discovery_positive_plugins_cortex(self) -> None:
        self.assertEqual(
            self.plugin_dir.resolve(),
            (_hermes_memory.find_provider_dir("cortex") or Path("/nonexistent")).resolve(),
        )
        discovered = _hermes_memory.discover_memory_providers()
        cortex_rows = [row for row in discovered if row[0] == "cortex"]
        self.assertEqual(
            1,
            len(cortex_rows),
            f"expected exactly one cortex entry, got {cortex_rows!r}",
        )
        name, description, available = cortex_rows[0]
        self.assertEqual("cortex", name)
        self.assertTrue(description.strip(), "cortex discovery description is empty")
        self.assertTrue(available, "cortex provider was discovered but reported unavailable")

        provider = self._load_provider()
        try:
            mro_names = {(base.__module__, base.__name__) for base in type(provider).__mro__}
            self.assertIn(("agent.memory_provider", "MemoryProvider"), mro_names)
            self.assertIsInstance(provider, _HermesMemoryProvider)
            self.assertEqual(2, provider.pre_compress_checkpoint_api_version)
        finally:
            provider.shutdown()

    def test_discovery_negative_memory_subdir_not_cortex(self) -> None:
        nested = self.home / "plugins" / "memory" / "cortex"
        nested.parent.mkdir(parents=True)
        shutil.move(str(self.plugin_dir), str(nested))

        self.assertIsNone(
            _hermes_memory.find_provider_dir("cortex"),
            "plugins/memory/cortex/ must not resolve as the user provider 'cortex'",
        )
        discovered = _hermes_memory.discover_memory_providers()
        self.assertNotIn(
            "cortex",
            [name for name, _description, _available in discovered],
            f"plugins/memory/cortex/ was wrongly discovered: {discovered!r}",
        )
        self.assertIsNone(_hermes_memory.load_memory_provider("cortex"))

    def test_memory_manager_describe_recall_compatibility(self) -> None:
        provider = self._load_provider()
        manager = _HermesMemoryManager()
        try:
            provider._mark_recall("ok", 3)
            status = provider.recall_status()
            self.assertIsNotNone(status)
            # Direct attribute access is the v1.0.7 contract that used to raise
            # AttributeError against dict-only recall statuses.
            self.assertEqual("cortex", status.provider_label)
            self.assertEqual(3, status.count)
            self.assertEqual("🧠", status.glyph)

            manager.add_provider(provider)
            line = manager.describe_recall()
            self.assertEqual("🧠 cortex — recalled 3 memories", line)
            self.assertTrue(line.startswith("🧠 cortex — "))
        finally:
            manager.shutdown_all()

    def test_get_provider_config_schema_compatibility(self) -> None:
        schema = _get_provider_config_schema("cortex")
        self.assertIsNotNone(schema, "Hermes could not load config_schema.py for cortex")
        self.assertIsInstance(schema, _HermesProviderConfigSchema)
        self.assertEqual("provider", schema.storage)
        self.assertEqual(10, len(schema.fields))
        self.assertEqual(
            [
                "url",
                "scope",
                "cli",
                "timeout_s",
                "read_only",
                "sync_turns",
                "prompt_note",
                "recall_tool_note",
                "api_key",
            ],
            [field.key for field in schema.fields],
        )

    def test_plugin_catalog_entry_from_mapping_compatibility(self) -> None:
        yaml = _RuamelYAML(typ="safe")
        data = yaml.load((PLUGIN_DIR / CATALOG_ENTRY_FILE).read_text(encoding="utf-8"))
        self.assertIsInstance(data, dict)
        entry = _entry_from_mapping(data, CATALOG_ENTRY_FILE)
        self.assertIsNotNone(entry, "entry_from_mapping rejected plugin-catalog-entry.yaml")
        self.assertIsInstance(entry, _HermesPluginCatalogEntry)
        self.assertEqual("cortex", entry.name)
        self.assertEqual("memory", entry.category)
        self.assertEqual("community", entry.tier)
        self.assertEqual(
            [
                "cortex_recall",
                "cortex_record",
                "cortex_assert",
                "cortex_forget",
                "cortex_watch",
            ],
            list(entry.capabilities.provides_tools),
        )
        self.assertEqual([], list(entry.capabilities.provides_hooks))

        # Red proof: the legacy catalog keys are not recognized at all.
        legacy = _entry_from_mapping(
            {
                "repository": "https://github.com/mocaOS/cortex-app",
                "commit": "65db001d6e0bb495f3e811de151b04a19a3f6791",
            },
            "legacy-cortex.yaml",
        )
        self.assertIsNone(legacy)

    def test_validate_plugin_dir_zero_warnings(self) -> None:
        report = _validate_plugin_dir(PLUGIN_DIR)
        self.assertTrue(report.ok, f"validate_plugin_dir failed: {report.failures}")
        self.assertEqual(0, report.exit_code)
        self.assertEqual([], report.failures)
        self.assertEqual([], report.warnings, f"validate_plugin_dir warnings: {report.warnings}")
        passed_checks = {name for name, ok, _detail in report.checks if ok}
        self.assertIn("capability probe", passed_checks)
        self.assertIn("security scan", passed_checks)


if __name__ == "__main__":
    unittest.main()
