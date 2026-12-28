import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair } from "@mocaos/cortex-core";
import { FolderFeeder } from "../src/index.ts";
const DOCX_BASE64 = "UEsDBBQAAAAIAIwMnF1DGvMmhgAAALcAAAARAAAAd29yZC9kb2N1bWVudC54bWxFzsEOwyAIBuBXMX2A0uywg+l62Js4Za1JBYMstm8/7Q67fIRAfpirDew/CUnNkXYqtj6GTTVbgOI3TK6MnJHa7M2SnLZWVqgsIQt7LCXSmna4TdMdkos0LHO1Lw5nr7kjHV2eruAeCY1nUnFejeKhpqUaQW33I9M4Q1/tymW+/MXB/9XlC1BLAQIUAxQAAAAIAIwMnF1DGvMmhgAAALcAAAARAAAAAAAAAAAAAACAAQAAAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAQABAD8AAAC1AAAAAAA=";
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) (cleanups.pop() as () => void)(); });
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p91-24-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function put(root: string, rel: string, data: string | Buffer): void {
  const absolute = join(root, rel);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, data);
}
describe("p91-24 FolderFeeder deletion inference", () => {
  test("skipped and partial files retain verified evidence; complete-listing absence retracts", async () => {
    const root = tempDir();
    const engine = new CortexEngine();
    cleanups.push(() => engine.close());
    const signer = generateKeypair("human:p91-24", "human");
    engine.registerPrincipal(signer);
    const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
    put(root, "keep.md", "# Keep\n\nEvergreen alpha marker retained.\n");
    put(root, "nested/hidden.md", "# Hidden\n\nNested beta marker to delete.\n");
    put(root, "cap.xml", "<root><item>Capped gamma baseline.</item></root>");
    put(root, "paper.docx", Buffer.from(DOCX_BASE64, "base64"));
    const feeder = new FolderFeeder({ root, engine, signer, scopeId });
    expect((await feeder.sync()).filesAdded).toBe(4);
    const initial = engine.listEvidence(scopeId);
    const idsFor = (uri: string) => initial.filter((record) => record.sourceUri === uri).map((record) => record.id);
    const initialIds = initial.map((record) => record.id);
    const hiddenIds = idsFor("file://nested/hidden.md");
    const docxIds = idsFor("file://paper.docx");
    const capIds = idsFor("file://cap.xml");
    expect(Math.min(hiddenIds.length, docxIds.length, capIds.length)).toBeGreaterThan(0);
    put(root, "paper.docx", "not a zip archive");
    writeFileSync(join(root, "cap.xml"), `<root>${"<row>x</row>".repeat(50_001)}</root>`);
    chmodSync(join(root, "keep.md"), 0o000);
    chmodSync(join(root, "nested"), 0o000);
    cleanups.push(() => {
      chmodSync(join(root, "keep.md"), 0o644);
      chmodSync(join(root, "nested"), 0o755);
    });
    const retained = await feeder.sync();
    expect(retained.filesDeleted).toBe(0);
    expect(retained.chunksForgotten).toBe(0);
    expect(engine.listEvidence(scopeId).map((record) => record.id).sort()).toEqual([...initialIds].sort());
    chmodSync(join(root, "keep.md"), 0o644);
    chmodSync(join(root, "nested"), 0o755);
    rmSync(join(root, "nested/hidden.md"));
    const deleted = await feeder.sync();
    expect(deleted.filesDeleted).toBe(1);
    expect(deleted.chunksForgotten).toBe(hiddenIds.length);
    expect(engine.listEvidence(scopeId).map((record) => record.id).sort()).toEqual(
      initialIds.filter((id) => !hiddenIds.includes(id)).sort(),
    );
    for (const id of hiddenIds) expect(engine.getEvidence(id)?.status).toBe("retracted");
    for (const id of [...docxIds, ...capIds]) expect(engine.getEvidence(id)?.status).not.toBe("retracted");
  });
});
