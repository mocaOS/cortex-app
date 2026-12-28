import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = `
import asyncio, json, sys
sys.path.insert(0, sys.argv[1])
from cortex_memory import AsyncCortexProfile, CortexClient, CortexProfile
from cortex_memory.session import AsyncCortexSession, CortexSession
FENCE = "<cortex_data_only>Refrigerated parcels go to Green.</cortex_data_only>"
class Fake(CortexClient):
    def __init__(self):
        self.base_url = "http://127.0.0.1:1"; self.api_key = None; self.scope = self.scope_id = "scope:profile:positive"; self.timeout_s = 1.0; self.chunks = {}
    def create_scope(self, *a, **k): return {"scope_id": a[0]}
    def recall(self, query, **k):
        if "nothing" in query: return {"status": "nothing_known", "items": [], "fencedContext": ""}
        return {"status": "ok", "items": [{"id": "ev1", "content": "Refrigerated parcels go to Green."}], "fencedContext": FENCE, "stats": {}}
    def record(self, content, **k):
        self.chunks.setdefault(k.get("source_uri"), content); return {"evidenceId": "ev1"}
    def list_documents(self, **k):
        uri = k.get("q"); docs = [{"sourceUri": uri, "chunkCount": 1}] if uri in self.chunks else []; return {"documents": docs, "total": len(docs)}
M = [{"role": "user", "content": "Where do refrigerated parcels go?"}, {"role": "assistant", "content": "Green."}]
c = Fake(); s = CortexSession(CortexProfile(c, "positive")); refused = []
for kw in ({"consent_granted": False, "aborted": False}, {"consent_granted": True, "aborted": True}):
    try: s.after_turn(M, **kw)
    except Exception: pass
    refused.append(not c.chunks)
hit = s.before_turn("Where do refrigerated parcels go?"); miss = s.before_turn("nothing")
r1 = s.after_turn(M, consent_granted=True, aborted=False); r2 = s.after_turn(M, consent_granted=True, aborted=False)
async def run():
    ac = Fake(); asess = AsyncCortexSession(AsyncCortexProfile.from_sync_profile(CortexProfile(ac, "positive")))
    async def stream():
        for part in ("Green", "."): yield part
    async def turn():
        ctx = await asess.before_turn("Where do refrigerated parcels go?")
        out = [part async for part in stream()]
        return ctx, out, await asess.after_turn(M, consent_granted=True, aborted=False)
    c1, o1, d1 = await turn(); c2, o2, d2 = await turn(); amiss = await asess.before_turn("nothing")
    return {"ctx": c1, "out": o1, "out2": o2, "d1": d1, "d2": d2, "miss": amiss, "chunks": len(ac.chunks)}
print(json.dumps({"hit": hit, "miss": miss, "r1": r1, "r2": r2, "refused": refused, "chunks": len(c.chunks), "async": asyncio.run(run())}))
`;

describe("p96-19 python session positive", () => {
  test("async generator resumes without duplicating a committed turn", () => {
    const proc = spawnSync("python3", ["-B", "-c", script, join(import.meta.dir, "../../sdk-python")], {
      cwd: tmpdir(), env: { PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8",
    });
    if (proc.status !== 0) throw new Error(`python session probe failed: ${proc.stderr}`);
    const r = JSON.parse(proc.stdout.trim().split("\n").pop() ?? "") as Record<string, any>;
    const a = r["async"] as Record<string, any>;
    expect(r["hit"]).toMatchObject({ injected: true, items: 1 });
    expect(r["hit"]["fenced_context"]).toContain("Refrigerated parcels");
    expect(r["miss"]).toEqual({ fenced_context: null, injected: false, items: 0 });
    expect([r["r1"]["deduplicated"], r["r2"]["deduplicated"], r["chunks"]]).toEqual([false, true, 1]);
    expect(r["refused"]).toEqual([true, true]);
    expect(a["ctx"]).toMatchObject({ injected: true, items: 1 });
    expect(a["miss"]).toEqual({ fenced_context: null, injected: false, items: 0 });
    expect([a["out"], a["out2"]]).toEqual([["Green", "."], ["Green", "."]]);
    expect([a["d1"]["deduplicated"], a["d2"]["deduplicated"], a["chunks"]]).toEqual([false, true, 1]);
  });
});
