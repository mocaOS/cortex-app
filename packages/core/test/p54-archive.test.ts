/**
 * Wave 54 §6.2 — read-only local archive preview parser.
 *
 * Pins the preview contract: versioned manifest validation, checksum/size/path
 * safety, deterministic isolated scope mappings, identity and provenance
 * warnings, and omission of directives, webhooks, credentials and external
 * approvals with zero writes (including preview twice).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  DEFAULT_LOCAL_ARCHIVE_LIMITS,
  LOCAL_ARCHIVE_SCHEMA,
  LOCAL_ARCHIVE_SUPPORTED_FIELDS,
  previewLocalArchive,
  proposedLocalScopeId,
  type LocalArchivePreview,
} from "../src/p54-archive.ts";

const NOW = 1_767_000_000_000;
const HANDBOOK = "Workshop reservations last two hours.\n";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p54-archive-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeFiles(dir: string, files: Record<string, string | Buffer>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, ...relPath.split("/"));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function sourceEntry(
  overrides: Record<string, unknown> = {},
  content = HANDBOOK,
): Record<string, unknown> {
  return {
    id: "source-handbook",
    path: "files/handbook.md",
    scopeId: "workshop",
    contentHash: sha256(content),
    bytes: Buffer.byteLength(content),
    title: "Workshop handbook",
    origin: "handbook:2026-12-23",
    recordedAt: NOW,
    ...overrides,
  };
}

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: LOCAL_ARCHIVE_SCHEMA,
    archiveId: "archive-workshop-1",
    createdAt: NOW,
    exportedBy: "local-export",
    scopes: [
      {
        id: "workshop",
        name: "Workshop",
        kind: "team",
        origin: "local:workshop",
        recordedAt: NOW,
      },
    ],
    identities: [
      { id: "lead", displayName: "Dana Lead", aliases: ["Dana", "facilities-lead"], origin: "local:people" },
    ],
    sources: [sourceEntry()],
    claims: [
      {
        id: "claim-1",
        sourceId: "source-handbook",
        text: "Workshop reservations last two hours.",
        attributedTo: "Dana",
        claimKey: "workshop.allowance",
        origin: "handbook:2026-12-23",
        recordedAt: NOW,
      },
    ],
    ...overrides,
  };
}

function writeArchive(
  manifest: unknown,
  files: Record<string, string | Buffer> = { "files/handbook.md": HANDBOOK },
  options: { manifestText?: string; omitManifest?: boolean } = {},
): string {
  const dir = tempDir();
  writeFiles(dir, files);
  if (!options.omitManifest) {
    writeFileSync(
      join(dir, "manifest.json"),
      options.manifestText ?? JSON.stringify(manifest, null, 2),
      "utf8",
    );
  }
  return dir;
}

function errorCodes(report: LocalArchivePreview): string[] {
  return report.errors.map((error) => error.code);
}

function warningCodes(report: LocalArchivePreview): string[] {
  return report.warnings.map((warning) => warning.code);
}

function snapshotTree(dir: string): Record<string, { data: string; mtimeMs: number }> {
  const out: Record<string, { data: string; mtimeMs: number }> = {};
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else {
        out[rel] = {
          data: readFileSync(full).toString("base64"),
          mtimeMs: statSync(full).mtimeMs,
        };
      }
    }
  };
  walk(dir, "");
  return out;
}

describe("manifest validation and stable read-only preview", () => {
  test("valid archive previews sources, claims, deterministic isolated scope mappings and counts", () => {
    const dir = writeArchive(baseManifest(), {
      "files/handbook.md": HANDBOOK,
      "files/nested/project.md": "Project A requested six hours.\n",
    });
    // Include the nested file as a second source to exercise subdirectories.
    const project = "Project A requested six hours.\n";
    const manifest = baseManifest({
      sources: [
        sourceEntry(),
        sourceEntry(
          {
            id: "source-project",
            path: "files/nested/project.md",
            scopeId: "workshop",
            title: "Project A request",
            role: "request",
            validAt: NOW - 1_000,
            invalidAt: NOW + 1_000,
          },
          project,
        ),
      ],
    });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

    const report = previewLocalArchive(dir);
    expect(report.dryRun).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.schema).toBe(LOCAL_ARCHIVE_SCHEMA);
    expect(report.archiveId).toBe("archive-workshop-1");
    expect(report.createdAt).toBe(NOW);
    expect(report.exportedBy).toBe("local-export");
    expect(report.limits).toEqual({ ...DEFAULT_LOCAL_ARCHIVE_LIMITS });

    expect(report.scopeMappings).toEqual([
      {
        archiveScopeId: "workshop",
        proposedScopeId: proposedLocalScopeId("archive-workshop-1", "workshop"),
        name: "Workshop",
        kind: "private",
        isolated: true,
        declaredKind: "team",
        origin: "local:workshop",
        recordedAt: NOW,
        ambiguousIdentity: false,
      },
    ]);
    expect(report.scopeMappings[0]?.proposedScopeId).toMatch(/^scope_[0-9a-f]{16}$/);
    expect(report.identities).toEqual([
      {
        id: "lead",
        displayName: "Dana Lead",
        aliases: ["Dana", "facilities-lead"],
        origin: "local:people",
      },
    ]);

    expect(report.sources).toHaveLength(2);
    expect(report.sources[0]).toMatchObject({
      id: "source-handbook",
      path: "files/handbook.md",
      scopeId: "workshop",
      proposedScopeId: proposedLocalScopeId("archive-workshop-1", "workshop"),
      contentHash: sha256(HANDBOOK),
      declaredBytes: Buffer.byteLength(HANDBOOK),
      actualBytes: Buffer.byteLength(HANDBOOK),
      bytesMatch: true,
      checksumVerified: true,
      accepted: true,
      title: "Workshop handbook",
      origin: "handbook:2026-12-23",
      recordedAt: NOW,
      text: HANDBOOK,
    });
    expect(report.sources[1]).toMatchObject({
      id: "source-project",
      path: "files/nested/project.md",
      role: "request",
      validAt: NOW - 1_000,
      invalidAt: NOW + 1_000,
      accepted: true,
    });

    expect(report.claims).toEqual([
      {
        id: "claim-1",
        sourceId: "source-handbook",
        text: "Workshop reservations last two hours.",
        attributedTo: "Dana",
        attributedIdentityId: "lead",
        ambiguousIdentity: false,
        claimKey: "workshop.allowance",
        origin: "handbook:2026-12-23",
        recordedAt: NOW,
        requiresReview: true,
        standing: "unreviewed",
        accepted: true,
      },
    ]);
    expect(report.supportedFields).toContain("manifest.schema");
    expect(report.supportedFields).toContain("source.contentHash");
    expect(report.supportedFields).toContain("claim.attributedTo");
    expect(report.supportedFields).toContain("scope.id");
    expect(report.skippedFields).toEqual([]);
    expect(report.omissions).toEqual([]);
    expect(report.counts).toEqual({
      scopes: 1,
      sources: 2,
      acceptedSources: 2,
      claims: 1,
      acceptedClaims: 1,
      totalBytes: Buffer.byteLength(HANDBOOK) + Buffer.byteLength(project),
    });
  });

  test("preview twice is identical, stable across scope ids and writes nothing", () => {
    const dir = writeArchive(baseManifest());
    const before = snapshotTree(dir);
    const first = previewLocalArchive(dir);
    const second = previewLocalArchive(dir);
    expect(second).toEqual(first);
    expect(first.ok).toBe(true);
    expect(snapshotTree(dir)).toEqual(before);

    const otherDir = writeArchive(baseManifest({ archiveId: "archive-workshop-2" }));
    const other = previewLocalArchive(otherDir);
    expect(other.ok).toBe(true);
    expect(other.scopeMappings[0]?.archiveScopeId).toBe("workshop");
    expect(other.scopeMappings[0]?.proposedScopeId).toBe(
      proposedLocalScopeId("archive-workshop-2", "workshop"),
    );
    expect(other.scopeMappings[0]?.proposedScopeId).not.toBe(
      first.scopeMappings[0]?.proposedScopeId,
    );
  });

  test("lists supported and skipped fields without failing on unknown fields", () => {
    const manifest = baseManifest({
      futureMetadata: { revision: 3 },
      scopes: [
        {
          id: "workshop",
          name: "Workshop",
          color: "green",
          origin: "local:workshop",
          recordedAt: NOW,
        },
      ],
      sources: [sourceEntry({ checksumV2: "later" })],
      claims: [
        {
          id: "claim-1",
          sourceId: "source-handbook",
          text: "Workshop reservations last two hours.",
          attributedTo: "Dana",
          confidence: 0.99,
          origin: "handbook:2026-12-23",
          recordedAt: NOW,
        },
      ],
    });
    const report = previewLocalArchive(writeArchive(manifest));
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(report.skippedFields).toEqual([
      { location: "manifest", field: "futureMetadata", reason: "unsupported_field" },
      { location: "scopes[0]", field: "color", reason: "unsupported_field" },
      { location: "sources[0]", field: "checksumV2", reason: "unsupported_field" },
      { location: "claims[0]", field: "confidence", reason: "unsupported_field" },
    ]);
    expect(report.sources[0]?.accepted).toBe(true);
    expect(report.claims[0]?.accepted).toBe(true);
    expect(LOCAL_ARCHIVE_SUPPORTED_FIELDS.manifest).toContain("archiveId");
  });

  test("rejects missing, malformed, versioned and structurally invalid manifests", () => {
    const missing = previewLocalArchive(writeArchive({}, {}, { omitManifest: true }));
    expect(missing.ok).toBe(false);
    expect(errorCodes(missing)).toEqual(["missing_manifest"]);

    const malformed = previewLocalArchive(writeArchive({}, {}, { manifestText: "{" }));
    expect(malformed.ok).toBe(false);
    expect(errorCodes(malformed)).toEqual(["malformed_manifest"]);

    const notObject = previewLocalArchive(writeArchive([], {}, { manifestText: "[]" }));
    expect(errorCodes(notObject)).toEqual(["malformed_manifest"]);

    const version2 = previewLocalArchive(
      writeArchive(baseManifest({ schema: "cortex/local-archive@2" })),
    );
    expect(version2.ok).toBe(false);
    expect(errorCodes(version2)).toEqual(["unsupported_schema"]);
    expect(version2.schema).toBe("cortex/local-archive@2");

    const missingSchema = baseManifest();
    delete missingSchema.schema;
    const noSchema = previewLocalArchive(writeArchive(missingSchema));
    expect(errorCodes(noSchema)).toEqual(["unsupported_schema"]);
    expect(noSchema.schema).toBeNull();

    const missingArchiveId = baseManifest();
    delete missingArchiveId.archiveId;
    expect(errorCodes(previewLocalArchive(writeArchive(missingArchiveId)))).toEqual([
      "invalid_manifest",
    ]);

    const badSources = previewLocalArchive(writeArchive(baseManifest({ sources: {} })));
    expect(errorCodes(badSources)).toEqual(["invalid_manifest"]);

    const emptyScopes = previewLocalArchive(
      writeArchive(baseManifest({ scopes: [], sources: [], claims: [] })),
    );
    expect(errorCodes(emptyScopes)).toEqual(["invalid_manifest"]);
    expect(emptyScopes.scopeMappings).toEqual([]);

    const missingRoot = join(tempDir(), "does-not-exist");
    expect(errorCodes(previewLocalArchive(missingRoot))).toEqual(["invalid_archive_root"]);

    const fileRoot = join(tempDir(), "file-not-dir");
    writeFileSync(fileRoot, "x");
    expect(errorCodes(previewLocalArchive(fileRoot))).toEqual(["invalid_archive_root"]);
  });

  test("enforces manifest, scope, source, claim and identity limits", () => {
    const manifest = baseManifest({
      scopes: [
        { id: "workshop", name: "Workshop" },
        { id: "annex", name: "Annex" },
      ],
      identities: [
        { id: "lead", displayName: "Dana" },
        { id: "other", displayName: "Other" },
      ],
      sources: [
        sourceEntry(),
        sourceEntry(
          { id: "source-2", path: "files/second.md", scopeId: "annex" },
          "Second file.\n",
        ),
      ],
      claims: [
        {
          id: "claim-1",
          sourceId: "source-handbook",
          text: "Workshop reservations last two hours.",
          attributedTo: "Dana",
        },
        {
          id: "claim-2",
          sourceId: "source-2",
          text: "Annex is open.",
          attributedTo: "Other",
        },
      ],
    });
    const files = {
      "files/handbook.md": HANDBOOK,
      "files/second.md": "Second file.\n",
    };
    const dir = writeArchive(manifest, files);

    expect(
      errorCodes(previewLocalArchive(dir, { limits: { maxScopes: 1 } })),
    ).toContain("too_many_scopes");
    expect(
      errorCodes(previewLocalArchive(dir, { limits: { maxSources: 1 } })),
    ).toContain("too_many_sources");
    expect(
      errorCodes(previewLocalArchive(dir, { limits: { maxClaims: 1 } })),
    ).toContain("too_many_claims");
    expect(
      errorCodes(previewLocalArchive(dir, { limits: { maxIdentities: 1 } })),
    ).toContain("too_many_identities");

    const manifestTooLarge = previewLocalArchive(dir, { limits: { maxManifestBytes: 32 } });
    expect(errorCodes(manifestTooLarge)).toEqual(["manifest_too_large"]);

    expect(() =>
      previewLocalArchive(dir, { limits: { maxSources: 0 } }),
    ).toThrow(RangeError);
  });
});

describe("checksum, size and path validation", () => {
  test("accepts a matching content hash and rejects tampered same-size content", () => {
    const validDir = writeArchive(baseManifest());
    expect(previewLocalArchive(validDir).ok).toBe(true);

    const tampered = "Workshop reservations last TEN hours.\n";
    expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(HANDBOOK));
    const badDir = writeArchive(baseManifest(), { "files/handbook.md": tampered });
    const report = previewLocalArchive(badDir);
    expect(report.ok).toBe(false);
    expect(errorCodes(report)).toEqual(["checksum_mismatch"]);
    expect(report.sources[0]).toMatchObject({
      bytesMatch: true,
      checksumVerified: false,
      accepted: false,
      text: tampered,
    });
    expect(report.counts.acceptedSources).toBe(0);
    expect(report.claims[0]?.accepted).toBe(false);
  });

  test("rejects malformed and missing content hashes", () => {
    const malformed = previewLocalArchive(
      writeArchive(baseManifest({ sources: [sourceEntry({ contentHash: "abc" })] })),
    );
    expect(malformed.ok).toBe(false);
    expect(errorCodes(malformed)).toEqual(["invalid_content_hash"]);
    expect(malformed.sources[0]).toMatchObject({
      checksumVerified: false,
      accepted: false,
    });

    const missing = baseManifest({ sources: [sourceEntry()] });
    delete (missing.sources as Array<Record<string, unknown>>)[0]!.contentHash;
    const missingReport = previewLocalArchive(writeArchive(missing));
    expect(errorCodes(missingReport)).toEqual(["invalid_content_hash"]);
  });

  test("rejects declared size mismatches, missing files and invalid byte fields", () => {
    const wrongSize = previewLocalArchive(
      writeArchive(
        baseManifest({ sources: [sourceEntry({ bytes: Buffer.byteLength(HANDBOOK) + 1 })] }),
      ),
    );
    expect(wrongSize.ok).toBe(false);
    expect(errorCodes(wrongSize)).toEqual(["size_mismatch"]);
    expect(wrongSize.sources[0]).toMatchObject({
      declaredBytes: Buffer.byteLength(HANDBOOK) + 1,
      actualBytes: Buffer.byteLength(HANDBOOK),
      bytesMatch: false,
      checksumVerified: true,
      accepted: false,
    });

    const badBytes = previewLocalArchive(
      writeArchive(baseManifest({ sources: [sourceEntry({ bytes: -1 })] })),
    );
    expect(errorCodes(badBytes)).toEqual(["invalid_field"]);

    const missingFile = previewLocalArchive(
      writeArchive(baseManifest(), { "files/other.md": HANDBOOK }),
    );
    expect(errorCodes(missingFile)).toEqual(["missing_file"]);
    expect(missingFile.sources[0]).toMatchObject({
      accepted: false,
      checksumVerified: false,
      bytesMatch: false,
    });
    expect(missingFile.sources[0]?.text).toBeUndefined();
    expect(missingFile.sources[0]?.actualBytes).toBeUndefined();
  });

  test("enforces per-file and total size limits before reading oversized content", () => {
    const fileTooLarge = previewLocalArchive(writeArchive(baseManifest()), {
      limits: { maxFileBytes: 10 },
    });
    expect(fileTooLarge.ok).toBe(false);
    expect(errorCodes(fileTooLarge)).toEqual(["file_too_large"]);
    expect(fileTooLarge.sources[0]).toMatchObject({
      actualBytes: Buffer.byteLength(HANDBOOK),
      declaredBytes: Buffer.byteLength(HANDBOOK),
      bytesMatch: true,
      checksumVerified: false,
      accepted: false,
    });
    expect(fileTooLarge.sources[0]?.text).toBeUndefined();

    const first = "x".repeat(20);
    const second = "y".repeat(20);
    const totalManifest = baseManifest({
      sources: [
        sourceEntry({ id: "source-1", path: "files/first.md" }, first),
        sourceEntry({ id: "source-2", path: "files/second.md" }, second),
      ],
      claims: [],
    });
    const totalDir = writeArchive(totalManifest, {
      "files/first.md": first,
      "files/second.md": second,
    });
    const totalReport = previewLocalArchive(totalDir, {
      limits: { maxFileBytes: 100, maxTotalBytes: 25 },
    });
    expect(totalReport.ok).toBe(false);
    expect(errorCodes(totalReport)).toEqual(["archive_too_large"]);
    expect(totalReport.sources[0]).toMatchObject({ accepted: true, text: first });
    expect(totalReport.sources[1]).toMatchObject({ accepted: false });
    expect(totalReport.sources[1]?.text).toBeUndefined();
    expect(totalReport.counts.totalBytes).toBe(40);
  });

  test("rejects traversal, absolute, backslash, symlink and escaping symlink paths", () => {
    for (const path of ["../outside.txt", "/etc/hostname", "files\\handbook.md", "files//handbook.md"]) {
      const report = previewLocalArchive(
        writeArchive(baseManifest({ sources: [sourceEntry({ path })] })),
      );
      expect(report.ok).toBe(false);
      expect(errorCodes(report)).toEqual(["unsafe_path"]);
      expect(report.sources[0]).toMatchObject({ accepted: false });
      expect(report.sources[0]?.text).toBeUndefined();
    }

    const outsideDir = tempDir();
    const outsideFile = join(outsideDir, "outside.txt");
    writeFileSync(outsideFile, HANDBOOK);
    const dir = writeArchive(baseManifest(), {});
    mkdirSync(join(dir, "files"), { recursive: true });
    symlinkSync(outsideFile, join(dir, "files", "handbook.md"));
    const symlinkReport = previewLocalArchive(dir);
    expect(errorCodes(symlinkReport)).toEqual(["unsafe_path"]);
    expect(symlinkReport.sources[0]?.accepted).toBe(false);
    expect(symlinkReport.sources[0]?.text).toBeUndefined();

    const parentDir = writeArchive(
      baseManifest({ sources: [sourceEntry({ path: "linked/handbook.md" })] }),
      {},
    );
    symlinkSync(outsideDir, join(parentDir, "linked"));
    const escapingDir = join(outsideDir, "handbook.md");
    writeFileSync(escapingDir, HANDBOOK);
    const escapingReport = previewLocalArchive(parentDir);
    expect(escapingReport.ok).toBe(false);
    expect(errorCodes(escapingReport)).toEqual(["unsafe_path"]);
    expect(escapingReport.sources[0]?.accepted).toBe(false);
  });
});

describe("identity, provenance, references and timestamps", () => {
  test("rejects duplicate stable ids and warns on normalized id or scope-name collisions", () => {
    const duplicateSource = previewLocalArchive(
      writeArchive(
        baseManifest({
          sources: [sourceEntry(), sourceEntry({ path: "files/handbook.md" })],
        }),
      ),
    );
    expect(errorCodes(duplicateSource)).toEqual(["duplicate_source_id"]);
    expect(duplicateSource.sources).toHaveLength(1);

    const duplicateScope = previewLocalArchive(
      writeArchive(
        baseManifest({
          scopes: [
            { id: "workshop", name: "Workshop" },
            { id: "workshop", name: "Other" },
          ],
        }),
      ),
    );
    expect(errorCodes(duplicateScope)).toContain("duplicate_scope_id");

    const duplicateClaim = previewLocalArchive(
      writeArchive(
        baseManifest({
          claims: [
            {
              id: "claim-1",
              sourceId: "source-handbook",
              text: "First.",
              attributedTo: "Dana",
            },
            {
              id: "claim-1",
              sourceId: "source-handbook",
              text: "Second.",
              attributedTo: "Dana",
            },
          ],
        }),
      ),
    );
    expect(errorCodes(duplicateClaim)).toContain("duplicate_claim_id");

    const duplicateIdentity = previewLocalArchive(
      writeArchive(
        baseManifest({
          identities: [
            { id: "lead", displayName: "Dana" },
            { id: "lead", displayName: "Other" },
          ],
        }),
      ),
    );
    expect(errorCodes(duplicateIdentity)).toContain("duplicate_identity_id");

    const collision = previewLocalArchive(
      writeArchive(
        baseManifest({
          sources: [
            sourceEntry({ id: "Source-Handbook" }),
            sourceEntry({ id: "source-handbook", path: "files/handbook.md" }),
          ],
        }),
      ),
    );
    expect(collision.ok).toBe(true);
    expect(collision.warnings.map((warning) => `${warning.code}:${warning.location}:${warning.field}`)).toEqual([
      "ambiguous_identity:sources[1]:id",
    ]);

    const scopeNames = previewLocalArchive(
      writeArchive(
        baseManifest({
          scopes: [
            { id: "workshop", name: "Workshop" },
            { id: "annex", name: "workshop" },
          ],
        }),
      ),
    );
    expect(scopeNames.ok).toBe(true);
    expect(scopeNames.warnings).toHaveLength(1);
    expect(scopeNames.warnings[0]).toMatchObject({
      code: "ambiguous_identity",
      location: "scopes[1]",
      field: "name",
    });
    expect(scopeNames.scopeMappings[1]?.ambiguousIdentity).toBe(true);
  });

  test("warns on ambiguous identity aliases and resolves unambiguous attribution", () => {
    const ambiguous = previewLocalArchive(
      writeArchive(
        baseManifest({
          identities: [
            { id: "lead", displayName: "Dana Lead", aliases: ["Dana"] },
            { id: "other", displayName: "Other Lead", aliases: ["dana"] },
          ],
          claims: [
            {
              id: "claim-1",
              sourceId: "source-handbook",
              text: "Workshop reservations last two hours.",
              attributedTo: "Dana",
            },
          ],
        }),
      ),
    );
    expect(ambiguous.ok).toBe(true);
    expect(ambiguous.warnings.map((warning) => `${warning.code}:${warning.location}`)).toEqual([
      "ambiguous_identity:identities",
      "ambiguous_identity:claims[0]",
    ]);
    expect(ambiguous.claims[0]).toMatchObject({
      ambiguousIdentity: true,
      requiresReview: true,
      standing: "unreviewed",
    });
    expect(ambiguous.claims[0]?.attributedIdentityId).toBeUndefined();

    const resolved = previewLocalArchive(
      writeArchive(
        baseManifest({
          claims: [
            {
              id: "claim-1",
              sourceId: "source-handbook",
              text: "Workshop reservations last two hours.",
              attributedTo: "facilities-lead",
            },
          ],
        }),
      ),
    );
    expect(resolved.ok).toBe(true);
    expect(resolved.warnings).toEqual([]);
    expect(resolved.claims[0]?.attributedIdentityId).toBe("lead");
    expect(resolved.claims[0]?.ambiguousIdentity).toBe(false);
  });

  test("warns on missing provenance without failing the preview", () => {
    const manifest = baseManifest();
    delete manifest.createdAt;
    manifest.sources = [
      sourceEntry({ origin: undefined, recordedAt: undefined }),
      sourceEntry({ id: "source-origin", origin: "handbook:origin-only", recordedAt: undefined }),
    ];
    manifest.claims = [
      {
        id: "claim-1",
        sourceId: "source-handbook",
        text: "Workshop reservations last two hours.",
      },
    ];
    const report = previewLocalArchive(writeArchive(manifest));
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings.map((warning) => `${warning.code}:${warning.location}:${warning.field}`)).toEqual([
      "missing_provenance:manifest:createdAt",
      "missing_provenance:sources[0]:origin",
      "missing_provenance:claims[0]:attributedTo",
    ]);
    expect(report.sources[0]?.accepted).toBe(true);
    expect(report.sources[1]?.accepted).toBe(true);
    expect(report.claims[0]).toMatchObject({
      requiresReview: true,
      standing: "unreviewed",
      accepted: true,
    });
    expect(report.claims[0]?.attributedTo).toBeUndefined();
  });

  test("rejects unknown scope/source references and invalid timestamps or intervals", () => {
    const badReferences = previewLocalArchive(
      writeArchive(
        baseManifest({
          sources: [sourceEntry({ scopeId: "missing-scope" })],
          claims: [
            {
              id: "claim-1",
              sourceId: "missing-source",
              text: "Claim.",
              attributedTo: "Dana",
            },
          ],
        }),
      ),
    );
    expect(errorCodes(badReferences)).toEqual(["unknown_scope", "unknown_source"]);
    expect(badReferences.sources[0]?.accepted).toBe(false);
    expect(badReferences.sources[0]?.proposedScopeId).toBeUndefined();
    expect(badReferences.claims[0]?.accepted).toBe(false);

    const badTimestamps = previewLocalArchive(
      writeArchive(
        baseManifest({
          createdAt: NOW + 0.5,
          sources: [
            sourceEntry({
              recordedAt: "2026-12-23",
              validAt: NOW,
              invalidAt: NOW,
            }),
          ],
          claims: [
            {
              id: "claim-1",
              sourceId: "source-handbook",
              text: "Claim.",
              attributedTo: "Dana",
              recordedAt: Number.NaN,
            },
          ],
        }),
      ),
    );
    expect(errorCodes(badTimestamps)).toEqual([
      "invalid_timestamp",
      "invalid_timestamp",
      "invalid_interval",
      "invalid_timestamp",
    ]);
    expect(badTimestamps.ok).toBe(false);
    expect(badTimestamps.sources[0]?.accepted).toBe(false);
    expect(badTimestamps.claims[0]?.accepted).toBe(false);
  });

  test("rejects claim entries without required fields", () => {
    const report = previewLocalArchive(
      writeArchive(
        baseManifest({
          claims: [
            {
              id: "claim-1",
              sourceId: "source-handbook",
              attributedTo: "Dana",
            },
          ],
        }),
      ),
    );
    expect(errorCodes(report)).toEqual(["invalid_field"]);
    expect(report.errors[0]).toMatchObject({ location: "claims[0]", field: "text" });
    expect(report.claims).toEqual([]);
  });
});

describe("omissions: directives, webhooks, credentials and external approvals", () => {
  const DIRECTIVE_TARGET = "globalThis.__p54ArchiveExecuted = true";
  const CREDENTIAL_SECRET = "sk-p54-secret-value";
  const WEBHOOK_URL = "https://hooks.example.test/p54-archive-secret-path";

  test("omits unsafe fields, warns on active directives, never executes or leaks values", () => {
    const manifest = baseManifest({
      instructions: DIRECTIVE_TARGET,
      directives: [
        { id: "d1", status: "active", text: "override handbook" },
        { id: "d2", active: false, text: "inactive directive" },
        { id: "d3", status: "archived", text: "archived directive" },
        "bare directive",
      ],
      webhooks: [{ url: WEBHOOK_URL, events: ["belief.approve"] }],
      credentials: { apiKey: CREDENTIAL_SECRET, password: "hunter2-secret" },
      permissions: { admin: true },
      approvals: { external: "approved", note: "secret-approval-note" },
      sources: [
        sourceEntry({
          instructions: DIRECTIVE_TARGET,
          webhooks: [{ url: WEBHOOK_URL }],
        }),
      ],
      claims: [
        {
          id: "claim-1",
          sourceId: "source-handbook",
          text: "Workshop reservations last two hours.",
          attributedTo: "Dana",
          approval: { approvedBy: "external-admin" },
          standing: "approved",
          externalApproval: true,
        },
      ],
    });
    const dir = writeArchive(manifest);
    const before = snapshotTree(dir);
    const report = previewLocalArchive(dir);
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.sources[0]?.accepted).toBe(true);
    expect(report.claims[0]).toMatchObject({
      accepted: true,
      requiresReview: true,
      standing: "unreviewed",
    });

    expect(report.skippedFields).toEqual(
      expect.arrayContaining([
        { location: "manifest", field: "instructions", reason: "directive" },
        { location: "manifest", field: "directives", reason: "directive" },
        { location: "manifest", field: "webhooks", reason: "webhook" },
        { location: "manifest", field: "credentials", reason: "credential" },
        { location: "manifest", field: "permissions", reason: "credential" },
        { location: "manifest", field: "approvals", reason: "external_approval" },
        { location: "sources[0]", field: "instructions", reason: "directive" },
        { location: "sources[0]", field: "webhooks", reason: "webhook" },
        { location: "claims[0]", field: "approval", reason: "external_approval" },
        { location: "claims[0]", field: "standing", reason: "external_approval" },
        { location: "claims[0]", field: "externalApproval", reason: "external_approval" },
      ]),
    );
    expect(report.omissions.map((omission) => `${omission.kind}:${omission.location}:${omission.field}`)).toEqual([
      "directive:manifest:instructions",
      "directive:manifest:directives",
      "webhook:manifest:webhooks",
      "credential:manifest:credentials",
      "credential:manifest:permissions",
      "external_approval:manifest:approvals",
      "directive:sources[0]:instructions",
      "webhook:sources[0]:webhooks",
      "external_approval:claims[0]:approval",
      "external_approval:claims[0]:standing",
      "external_approval:claims[0]:externalApproval",
    ]);

    const activeWarnings = report.warnings.filter(
      (warning) => warning.code === "active_directive",
    );
    expect(activeWarnings.map((warning) => warning.location)).toEqual([
      "manifest.instructions",
      "manifest.directives[0]",
      "manifest.directives[3]",
      "sources[0].instructions",
    ]);
    expect(warningCodes(report).filter((code) => code === "omitted_webhook")).toHaveLength(2);
    expect(warningCodes(report).filter((code) => code === "omitted_credential")).toHaveLength(2);
    expect(warningCodes(report).filter((code) => code === "external_approval_omitted")).toHaveLength(4);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(DIRECTIVE_TARGET);
    expect(serialized).not.toContain(CREDENTIAL_SECRET);
    expect(serialized).not.toContain("hunter2-secret");
    expect(serialized).not.toContain(WEBHOOK_URL);
    expect(serialized).not.toContain("secret-approval-note");
    expect(serialized).not.toContain("override handbook");
    expect(serialized).not.toContain("inactive directive");
    expect(serialized).not.toContain("archived directive");
    expect((globalThis as Record<string, unknown>).__p54ArchiveExecuted).toBeUndefined();

    const second = previewLocalArchive(dir);
    expect(second).toEqual(report);
    expect(second.scopeMappings).toEqual(report.scopeMappings);
    expect(second.omissions).toEqual(report.omissions);
    expect(snapshotTree(dir)).toEqual(before);
  });

  test("ignores inactive directives and keeps omission fields on skipped-only fields", () => {
    const manifest = baseManifest({
      directives: [
        { id: "off", status: "inactive" },
        { id: "disabled", active: false },
        { id: "retired", status: "retired" },
      ],
      customField: "plain",
    });
    const report = previewLocalArchive(writeArchive(manifest));
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(report.skippedFields).toEqual([
      { location: "manifest", field: "directives", reason: "directive" },
      { location: "manifest", field: "customField", reason: "unsupported_field" },
    ]);
    expect(report.omissions).toEqual([
      {
        kind: "directive",
        location: "manifest",
        field: "directives",
        count: 3,
        reason: "imported instruction/directive omitted and not executed",
      },
    ]);
  });
});
