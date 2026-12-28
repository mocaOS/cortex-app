import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "p96-27-"));
const sdkPython = resolve(import.meta.dir, "../../sdk-python");
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const script = String.raw`
import asyncio, inspect
from cortex_memory import CortexClient, CortexError, CortexProfile
from cortex_memory.async_client import AsyncCortexProfile
from cortex_memory.session import AsyncCortexSession, CortexSession
W = []
class C(CortexClient):
    def __init__(self, dead):
        super().__init__("http://127.0.0.1:1"); self.dead = dead
    def _request(self, method, path, body=None, **kw):
        if self.dead: raise CortexError("offline", code="transport")
        if path == "/v1/scopes": return {"id": "scope:profile:neg"}
        if path == "/v1/documents": return {"documents": []}
        if path == "/v1/recall": return {"status": "ok", "items": [{"content": "x"}], "fencedContext": "<cortex_data_only>x</cortex_data_only>"}
        if path in ("/v1/record", "/v1/assert"):
            W.append((path, body)); return {"evidenceId": "ev-1", "evidence_id": "ev-1", "beliefId": "b-1"}
        return {}
def call(s, msgs, result, **kw):
    p = inspect.signature(s.after_turn).parameters
    n = next((x for x in ("result", "return_value", "output", "value") if x in p), None)
    opts = {"aborted": False, "consent_granted": True}; opts.update(kw)
    if n: opts[n] = result
    return s.after_turn(msgs, **opts)
M = [{"role": "user", "content": "deploy cadence?"}, {"role": "assistant", "content": "Fridays"}]
S = {"kept": [1, 2, 3]}
BAD = ({"aborted": True}, {"consent_granted": False}, {"consent_granted": None}, {"consent_granted": "true"}, {"consent_granted": 1})
async def res(v): return await v if inspect.isawaitable(v) else v
async def check(sess, pcls, dead):
    prof = pcls(C(dead)) if pcls is AsyncCortexProfile else pcls(C(dead), "neg")
    s = sess(prof)
    o = await res(s.before_turn("deploy cadence?"))
    assert set(o) >= {"fenced_context", "injected", "items"}, o
    if dead: assert o["fenced_context"] is None and o["injected"] is False and o["items"] == 0, o
    assert await res(call(s, M, S)) is S, "transport error lost caller result"
    if dead: return
    for kw in BAD:
        n = len(W)
        try: await res(call(s, M, S, **kw))
        except Exception: pass
        assert len(W) == n, kw
    await res(call(s, M, S)); n = len(W)
    assert n >= 1, W
    await res(call(s, M, S)); assert len(W) == n, "replay wrote again"
async def main():
    for sess, pcls in ((CortexSession, CortexProfile), (AsyncCortexSession, AsyncCortexProfile)):
        for dead in (True, False): await check(sess, pcls, dead)
asyncio.run(main()); print("ok")
`;
test("python session transport failure preserves caller output", () => {
  const run = spawnSync("python3", ["-"], {
    cwd: tmp, input: script, encoding: "utf8", timeout: 15000,
    env: { ...process.env, PYTHONPATH: sdkPython, PYTHONDONTWRITEBYTECODE: "1" },
  });
  expect(run.stderr).toBe(""); expect(run.status).toBe(0);
});
