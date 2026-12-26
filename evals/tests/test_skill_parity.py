"""Automated v2.3.1 skill-parity and byte-budget regression suite.

Each parity contract is backed by a small pure helper plus a red-proof unit
test showing that the helper rejects tampered, stale, oversized or secret-like
synthetic content. Stdlib ``unittest`` only: no third-party dependency.
"""

import hashlib
import json
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
PUBLIC = ROOT / "apps" / "skills-portal" / "public"
SERVER_TS = ROOT / "packages" / "cli" / "src" / "server.ts"
TIER_COMPARISON = ROOT / "evals" / "tier-ladder" / "results" / "tier-comparison.json"
HARNESS_DOC = ROOT / "docs" / "v2" / "06-HARNESSES-AND-VIBECODING.md"

SKILL_PATHS = [
    PUBLIC / "SKILL.md",
    PUBLIC / "cortex" / "SKILL.md",
    PUBLIC / "hermes" / "SKILL.md",
    PUBLIC / "setup" / "SKILL.md",
    PUBLIC / "mcp" / "SKILL.md",
]
SKILL_RELS = [
    "SKILL.md",
    "cortex/SKILL.md",
    "hermes/SKILL.md",
    "setup/SKILL.md",
    "mcp/SKILL.md",
]

BYTE_BUDGETS = {
    "cortex/SKILL.md": (1000, 42000),
    "hermes/SKILL.md": (1000, 22000),
    "setup/SKILL.md": (1000, 34000),
}
COMBINED_3_SKILLS_MAX = 98000

STALE_TOOL_PHRASES = (
    "21 tools",
    "21-tool",
    "12 legacy core",
    "12 core tools",
)
STALE_TOOL_RE = re.compile(
    r"21\s+tools|21-tool|12\s+legacy\s+core|12\s+core\b",
    re.IGNORECASE,
)

STALE_CACHE_HITS = ("2,218", "2,211")

CORTEX_V213_NEEDLES = [
    'cortex_sources({ action: "catalog" })',
    "configSchema",
    "imagesFailedPermanent",
    "visionSettled",
    "retryImageId",
    "/v1/jobs",
    "/v1/vision/status",
    "CORTEX_AUTO_ENRICH",
    "/v1/conflicts",
    "/v1/graph",
    "## Failure modes and their meaning",
    "## Bulk document, ZIP & vision ingestion",
    "## Tiers, verified benchmarks & progressive setup",
]

SETUP_V213_NEEDLES = [
    "four rungs",
    "three tier lights",
    "Vision",
    "LaunchAgents",
    "launchd",
    "cortex backup",
    "cortex restore",
    "--incremental",
    "--all-scopes",
    "/v1/jobs",
    "imagesFailedPermanent",
    "visionSettled",
    "--retry-image-id",
    "CORTEX_AUTO_ENRICH",
]

HERMES_V107_NEEDLES = [
    "mcp__cortex__",
    "config.yaml",
    "read_only",
    "checkpoint_required",
    "OB-17",
    "__init__.py",
    "client.py",
    "cli.py",
    "config_schema.py",
    "plugin.yaml",
    "README.md",
]

DOC_HERMES_FILENAMES = [
    "__init__.py",
    "client.py",
    "cli.py",
    "config_schema.py",
    "plugin.yaml",
    "README.md",
]


# ---------------------------------------------------------------------------
# Pure check helpers (each covered by a red-proof test below)
# ---------------------------------------------------------------------------

def skill_size_errors(size, minimum, maximum, label="skill"):
    """Return a list of byte-budget violations for ``size``."""
    errors = []
    if not isinstance(size, int) or size < 0:
        return [f"{label}: invalid byte size {size!r}"]
    if size <= minimum:
        errors.append(f"{label}: {size} bytes is not greater than {minimum}")
    if size > maximum:
        errors.append(f"{label}: {size} bytes exceeds maximum {maximum}")
    return errors


def find_stale_tool_phrases(text):
    """Return stale tool-count phrases found in ``text``."""
    return STALE_TOOL_RE.findall(text)


def parse_mcp_tool_names(server_ts_text):
    """Extract the ``name`` values from the ``MCP_TOOLS`` array in server.ts."""
    marker = "const MCP_TOOLS = ["
    start = server_ts_text.find(marker)
    if start < 0:
        raise ValueError("MCP_TOOLS declaration not found")
    end = server_ts_text.find("\n];", start)
    if end < 0:
        raise ValueError("MCP_TOOLS end not found")
    block = server_ts_text[start:end]
    return re.findall(r'^\s*name:\s*"([^"]+)"', block, re.MULTILINE)


def expected_benchmark_tokens(data):
    """Derive exact skill token strings from ``tier-comparison.json``."""
    tiers = {t["tier"]: t for t in data["tiers"]}
    order = ("A", "B", "C", "D")
    return {
        "five_core": [f"{tiers[k]['macroComposite']:.2f}" for k in order],
        "all_suite": [f"{tiers[k]['allSuitesComposite']:.2f}" for k in order],
        "cache_hits": [
            f"{int(data['cache']['embedCacheHits']):,}",
            f"{int(tiers['D']['usage']['embedCacheHits']):,}",
        ],
    }


def benchmark_parity_errors(text, expected, stale_cache_hits=STALE_CACHE_HITS):
    """Return parity errors for benchmark/cache-hit text."""
    errors = []
    for group in ("five_core", "all_suite", "cache_hits"):
        for token in expected.get(group, []):
            if token not in text:
                errors.append(f"missing {group} token {token!r}")
    for stale in stale_cache_hits:
        if stale in text:
            errors.append(f"stale cache-hit value {stale!r} still present")
    return errors


def find_missing_needles(text, needles):
    """Return the needles absent from ``text``."""
    return [needle for needle in needles if needle not in text]


def find_single_underscore_mcp_names(text):
    """Return single-underscore ``mcp_cortex_`` tool names."""
    return re.findall(r"mcp_cortex_[A-Za-z0-9_]*", text)


def extract_yaml_blocks_after_heading(markdown_text, heading_fragment):
    """Return fenced ```yaml blocks appearing after the matching heading."""
    idx = markdown_text.find(heading_fragment)
    if idx < 0:
        return []
    tail = markdown_text[idx:]
    return re.findall(r"```yaml\n(.*?)```", tail, re.DOTALL)


def plugin_capabilities_errors(yaml_snippet):
    """Report when a Hermes plugin.yaml snippet maps under ``capabilities:``."""
    errors = []
    lines = yaml_snippet.splitlines()
    for i, line in enumerate(lines):
        stripped = line.strip()
        if not stripped.startswith("capabilities:"):
            continue
        # Strip trailing comment before checking the inline value.
        value = stripped.split("capabilities:", 1)[1].split("#", 1)[0].strip()
        if value in ("", "|", ">", "|-", ">-"):
            # Mapping/list block: inspect indented children for mapping keys.
            for child in lines[i + 1:]:
                if not child.strip() or child.strip().startswith("#"):
                    continue
                if not child.startswith((" ", "\t")):
                    break
                c = child.strip()
                if ":" in c and not c.startswith("- "):
                    errors.append(
                        f"capabilities: has mapping key {c.split(':', 1)[0]!r}"
                    )
                    break
            else:
                continue
            if errors:
                break
    return errors


def manifest_mismatch_errors(expected_entries, actual_entries):
    """Compare manifest (sha256, bytes) entries against actual files."""
    errors = []
    for path, expected in expected_entries.items():
        actual = actual_entries.get(path)
        if actual is None:
            errors.append(f"{path}: missing actual entry")
            continue
        if actual.get("sha256") != expected.get("sha256"):
            errors.append(
                f"{path}: sha256 mismatch expected={expected.get('sha256')} "
                f"actual={actual.get('sha256')}"
            )
        if actual.get("bytes") != expected.get("bytes"):
            errors.append(
                f"{path}: bytes mismatch expected={expected.get('bytes')} "
                f"actual={actual.get('bytes')}"
            )
    return errors


def frontmatter_version(text):
    match = re.match(r"^---\n(.*?)\n---\n", text, re.DOTALL)
    if not match:
        return None
    vm = re.search(r'^version:\s*"?([^"\n]+?)"?\s*$', match.group(1), re.MULTILINE)
    return vm.group(1) if vm else None


ANONYMITY_PATTERNS = [
    ("private-192.168", re.compile(r"\b192\.168\.\d{1,3}\.\d{1,3}\b")),
    ("private-10.0", re.compile(r"(?<![\d.])10\.0\.\d{1,3}\.\d{1,3}\b")),
    (
        "sk-key",
        re.compile(r"(?<![A-Za-z0-9_])sk-(?:(?:proj|live|test|ant)-)?[A-Za-z0-9_-]{12,}"),
    ),
    ("cortex_rw-key", re.compile(r"cortex_rw_[A-Za-z0-9]{8,}")),
]


def find_anonymity_violations(text):
    """Return (kind, match) pairs for leaked IPs, sk- keys or real API keys."""
    violations = []
    for kind, pattern in ANONYMITY_PATTERNS:
        for match in pattern.findall(text):
            violations.append((kind, match))
    return violations


# ---------------------------------------------------------------------------
# 1. Skill byte budgets
# ---------------------------------------------------------------------------

class SkillByteBudgetTests(unittest.TestCase):
    def test_individual_skill_byte_budgets(self):
        for rel, (minimum, maximum) in BYTE_BUDGETS.items():
            path = PUBLIC / rel
            size = path.stat().st_size
            self.assertEqual(
                skill_size_errors(size, minimum, maximum, rel), [],
                f"{rel} ({size} bytes) outside {minimum} < bytes <= {maximum}",
            )

    def test_combined_three_skills_budget(self):
        total = sum((PUBLIC / rel).stat().st_size for rel in BYTE_BUDGETS)
        self.assertLessEqual(total, COMBINED_3_SKILLS_MAX)

    def test_red_proof_helper_rejects_oversized_and_undersized_payloads(self):
        oversize = skill_size_errors(42001, 1000, 42000, "cortex/SKILL.md")
        self.assertTrue(oversize)
        self.assertIn("exceeds maximum", oversize[0])
        undersize = skill_size_errors(1000, 1000, 42000, "cortex/SKILL.md")
        self.assertTrue(undersize)
        self.assertIn("not greater than", undersize[0])
        self.assertEqual(skill_size_errors(1001, 1000, 42000), [])
        self.assertEqual(skill_size_errors(42000, 1000, 42000), [])


# ---------------------------------------------------------------------------
# 2. Daemon /mcp tool count parity
# ---------------------------------------------------------------------------

class McpToolCountParityTests(unittest.TestCase):
    def test_server_ts_defines_23_mcp_tools(self):
        names = parse_mcp_tool_names(SERVER_TS.read_text())
        self.assertEqual(len(names), 23)
        self.assertEqual(len(set(names)), 23)
        self.assertTrue(all(name.startswith("cortex_") for name in names))

    def test_public_skills_have_no_stale_tool_count_phrases(self):
        for path in SKILL_PATHS:
            text = path.read_text()
            found = find_stale_tool_phrases(text)
            self.assertEqual(found, [], f"{path.relative_to(ROOT)}: {found}")

    def test_red_proof_helper_catches_stale_tool_count_sentence(self):
        synthetic = "The daemon exposes 21 tools (12 core plus 9 operator/read)."
        found = find_stale_tool_phrases(synthetic)
        self.assertGreaterEqual(len(found), 2)
        self.assertIn("21 tools", found)
        self.assertIn("12 core", found)


# ---------------------------------------------------------------------------
# 3. Benchmark & cache-hit parity against tier-comparison.json
# ---------------------------------------------------------------------------

class BenchmarkCacheParityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(TIER_COMPARISON.read_text())
        cls.expected = expected_benchmark_tokens(cls.data)
        cls.cortex_text = (PUBLIC / "cortex" / "SKILL.md").read_text()

    def test_json_derived_expectations_match_v213_contract(self):
        self.assertEqual(self.expected["five_core"], ["72.71", "75.37", "88.66", "93.29"])
        self.assertEqual(
            self.expected["all_suite"], ["67.59", "69.97", "80.54", "88.63"]
        )
        self.assertEqual(self.expected["cache_hits"], ["2,277", "2,270"])

    def test_cortex_skill_matches_benchmark_scores_and_cache_hits(self):
        errors = benchmark_parity_errors(self.cortex_text, self.expected)
        self.assertEqual(errors, [])

    def test_cortex_skill_excludes_stale_cache_hits(self):
        for stale in STALE_CACHE_HITS:
            self.assertNotIn(stale, self.cortex_text)

    def test_red_proof_helper_rejects_tampered_cache_hit(self):
        tampered = self.cortex_text.replace("2,270", "2,218")
        errors = benchmark_parity_errors(tampered, self.expected)
        self.assertTrue(errors)
        self.assertTrue(any("2,218" in err for err in errors))
        self.assertTrue(any("2,270" in err for err in errors))

    def test_red_proof_helper_rejects_tampered_tier_d_score(self):
        tampered = self.cortex_text.replace("93.29", "91.00")
        errors = benchmark_parity_errors(tampered, self.expected)
        self.assertTrue(errors)
        self.assertTrue(any("93.29" in err for err in errors))


# ---------------------------------------------------------------------------
# 4. v2.3.1 feature coverage & Hermes v1.0.7 contract parity
# ---------------------------------------------------------------------------

class FeatureCoverageParityTests(unittest.TestCase):
    def test_cortex_skill_covers_v213_features_and_headings(self):
        text = (PUBLIC / "cortex" / "SKILL.md").read_text()
        self.assertEqual(find_missing_needles(text, CORTEX_V213_NEEDLES), [])

    def test_setup_skill_covers_v213_features(self):
        text = (PUBLIC / "setup" / "SKILL.md").read_text()
        self.assertEqual(find_missing_needles(text, SETUP_V213_NEEDLES), [])

    def test_hermes_skill_covers_v107_provider_contract(self):
        text = (PUBLIC / "hermes" / "SKILL.md").read_text()
        self.assertEqual(find_missing_needles(text, HERMES_V107_NEEDLES), [])
        self.assertEqual(find_single_underscore_mcp_names(text), [])

    def test_harness_doc_lists_hermes_files_and_list_capabilities(self):
        doc = HARNESS_DOC.read_text()
        self.assertEqual(find_missing_needles(doc, DOC_HERMES_FILENAMES), [])
        blocks = extract_yaml_blocks_after_heading(doc, "### 4.6 `plugin.yaml`")
        self.assertTrue(blocks, "Hermes plugin.yaml snippet not found in doc")
        for block in blocks:
            self.assertEqual(plugin_capabilities_errors(block), [])

    def test_red_proof_feature_helper_flags_missing_needle(self):
        missing = find_missing_needles("only a stub", CORTEX_V213_NEEDLES)
        self.assertEqual(len(missing), len(CORTEX_V213_NEEDLES))
        self.assertIn("configSchema", missing)

    def test_red_proof_hermes_helper_flags_single_underscore_mcp_names(self):
        found = find_single_underscore_mcp_names("call mcp_cortex_recall")
        self.assertEqual(found, ["mcp_cortex_recall"])

    def test_red_proof_doc_helper_flags_capabilities_mapping(self):
        bad = (
            "capabilities:\n"
            "  provides_tools:\n"
            "    - cortex_recall\n"
            "  provides_hooks: []\n"
        )
        self.assertTrue(plugin_capabilities_errors(bad))
        good = "capabilities: []\nprovides_tools:\n  - cortex_recall\n"
        self.assertEqual(plugin_capabilities_errors(good), [])


# ---------------------------------------------------------------------------
# 5. Manifest & version sync
# ---------------------------------------------------------------------------

class ManifestVersionSyncTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.manifest = json.loads((PUBLIC / "index.json").read_text())

    def _manifest_entries(self):
        entries = {}
        root = self.manifest["root"]
        entries[root["path"].lstrip("/")] = {
            "sha256": root["sha256"],
            "bytes": root["bytes"],
            "version": root.get("version"),
        }
        for skill in self.manifest["skills"]:
            for entry in skill.get("files", []):
                entries[entry["path"].lstrip("/")] = {
                    "sha256": entry["sha256"],
                    "bytes": entry["bytes"],
                    "version": skill.get("version"),
                }
        return entries

    def _actual_entries(self):
        actual = {}
        for rel in SKILL_RELS:
            raw = (PUBLIC / rel).read_bytes()
            actual[rel] = {
                "sha256": hashlib.sha256(raw).hexdigest(),
                "bytes": len(raw),
            }
        return actual

    def test_manifest_hashes_and_bytes_match_all_five_skills(self):
        entries = self._manifest_entries()
        expected_subset = {rel: entries[rel] for rel in SKILL_RELS}
        errors = manifest_mismatch_errors(expected_subset, self._actual_entries())
        self.assertEqual(errors, [])

    def test_all_five_skills_carry_2_1_3_frontmatter_and_manifest_versions(self):
        entries = self._manifest_entries()
        for rel in SKILL_RELS:
            text = (PUBLIC / rel).read_text()
            self.assertEqual(
                frontmatter_version(text), "2.3.1",
                f"{rel} frontmatter version is not 2.3.1",
            )
            self.assertEqual(
                entries[rel]["version"], "2.3.1",
                f"{rel} manifest version is not 2.3.1",
            )

    def test_red_proof_manifest_helper_flags_stale_hash(self):
        entries = {rel: self._manifest_entries()[rel] for rel in SKILL_RELS}
        actual = self._actual_entries()
        actual["cortex/SKILL.md"] = dict(actual["cortex/SKILL.md"])
        actual["cortex/SKILL.md"]["sha256"] = "0" * 64
        errors = manifest_mismatch_errors(entries, actual)
        self.assertTrue(any("sha256 mismatch" in err for err in errors))


# ---------------------------------------------------------------------------
# 6. Anonymity / zero-secret hygiene scan
# ---------------------------------------------------------------------------

class AnonymitySecretHygieneTests(unittest.TestCase):
    def test_updated_skills_contain_no_private_ips_keys_or_credentials(self):
        for path in SKILL_PATHS:
            text = path.read_text()
            violations = find_anonymity_violations(text)
            self.assertEqual(
                violations, [], f"{path.relative_to(ROOT)}: {violations}"
            )

    def test_red_proof_hygiene_helper_catches_synthetic_leaks(self):
        leaked = (
            "connect to 192.168.1.42 or 10.0.0.7 with sk-live-abcdef1234567890 "
            "and cortex_rw_deadbeefcafe"
        )
        kinds = {kind for kind, _ in find_anonymity_violations(leaked)}
        self.assertEqual(
            kinds, {"private-192.168", "private-10.0", "sk-key", "cortex_rw-key"}
        )
        allowed = 'export CORTEX_API_KEY="cortex_rw_…"  # Ask-lists'
        self.assertEqual(find_anonymity_violations(allowed), [])


if __name__ == "__main__":
    unittest.main()
