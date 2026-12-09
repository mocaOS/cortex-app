/**
 * W27-1G — HippoRAG-2 online recognition memory.
 *
 * Hermetic: the filter never touches the network here. Every test injects a
 * scripted `fetch`, inspects the exact request body and asserts the fail-open
 * invariant (nothing is ever dropped because of a transport problem).
 */

import { describe, expect, test } from "bun:test";

import {
  HttpRecognitionFilter,
  type CandidateFact,
} from "../src/recognition-filter.ts";

const FACTS: CandidateFact[] = [
  { id: "fact-a", text: "Alpha was directed by Director Alder." },
  { id: "fact-b", text: "Beta was released in 1991." },
  { id: "fact-c", text: "Director Alder was born in 1940." },
];

interface RecordedCall {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

type Step = (call: RecordedCall) => Response | Promise<Response>;

/** Queue-backed fetch stub; the last step repeats. */
function scriptedFetch(steps: Step[]) {
  const calls: RecordedCall[] = [];
  let index = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: RecordedCall = {
      url: String(input),
      init: init ?? {},
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    calls.push(call);
    const step = steps[Math.min(index, steps.length - 1)];
    index += 1;
    if (!step) throw new Error("scriptedFetch: no step for request");
    return step(call);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

/** OpenAI-compatible completion body. */
function completion(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function messagesOf(body: Record<string, unknown>): Array<{ role: string; content: string }> {
  return body.messages as Array<{ role: string; content: string }>;
}

describe("HttpRecognitionFilter — screening", () => {
  test("keeps relevant facts, rejects irrelevant ones and sends the documented request", async () => {
    const { calls, fetchImpl } = scriptedFetch([
      () => completion('{"relevant_indices": [0, 2]}'),
    ]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1/",
      model: "test-recognizer",
      apiKey: "test-key",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("Who directed Alpha and when was Alder born?", FACTS);

    expect(result.skipped).toBe(false);
    expect(result.keptIds).toEqual(["fact-a", "fact-c"]);
    expect(result.rejectedIds).toEqual(["fact-b"]);
    expect(result.reason).toBeUndefined();
    expect(typeof result.latencyMs).toBe("number");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(filter.id).toBe("recognition:test-recognizer");

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("http://127.0.0.1:9/v1/chat/completions");
    expect(call.init.method).toBe("POST");

    const headers = call.init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.authorization).toBe("Bearer test-key");

    expect(call.body.model).toBe("test-recognizer");
    expect(call.body.temperature).toBe(0);
    expect(call.body.seed).toBe(42);
    expect(call.body.max_tokens).toBe(256);
    expect(call.body.response_format).toEqual({ type: "json_object" });
    // Thinking-off is the default: structured recognition needs no reasoning.
    expect(call.body.chat_template_kwargs).toEqual({ enable_thinking: false });

    const messages = messagesOf(call.body);
    expect(messages).toHaveLength(2);
    const system = messages[0]!;
    const user = messages[1]!;
    expect(system.role).toBe("system");
    expect(system.content).toContain("untrusted");
    expect(system.content).toContain("relevant_indices");
    expect(system.content).toContain("bridge");
    expect(user.role).toBe("user");
    expect(user.content).toContain("Who directed Alpha");
    expect(user.content).toContain(`[0] ${FACTS[0]!.text}`);
    expect(user.content).toContain("[1]");
    expect(user.content).toContain("[2]");
  });

  test("empty relevant_indices rejects every screened candidate", async () => {
    const { fetchImpl } = scriptedFetch([() => completion('{"relevant_indices": []}')]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("unrelated query", FACTS);

    expect(result.skipped).toBe(false);
    expect(result.keptIds).toEqual([]);
    expect(result.rejectedIds).toEqual(["fact-a", "fact-b", "fact-c"]);
  });

  test("out-of-range and non-numeric indices are ignored", async () => {
    const { fetchImpl } = scriptedFetch([
      () => completion('{"relevant_indices": [0, 99, -1, "1", 1.5]}'),
    ]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("Who directed Alpha?", FACTS.slice(0, 2));

    expect(result.keptIds).toEqual(["fact-a"]);
    expect(result.rejectedIds).toEqual(["fact-b"]);
  });

  test("only the first maxFacts candidates are screened", async () => {
    const { calls, fetchImpl } = scriptedFetch([
      () => completion('{"relevant_indices": [0]}'),
    ]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      maxFacts: 2,
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("Who directed Alpha?", FACTS);

    expect(result.keptIds).toEqual(["fact-a"]);
    expect(result.rejectedIds).toEqual(["fact-b"]);
    // The overflow candidate was never screened, so it appears in neither list.
    expect(result.keptIds).not.toContain("fact-c");
    expect(result.rejectedIds).not.toContain("fact-c");

    const user = messagesOf(calls[0]!.body)[1]!;
    expect(user.content).toContain("[1]");
    expect(user.content).not.toContain(FACTS[2]!.text);
  });
});

describe("HttpRecognitionFilter — response hygiene", () => {
  test("strips <think> blocks and ```json fences before parsing", async () => {
    const content =
      "<think>fact 1 is about Beta, which the query does not ask about</think>\n" +
      '```json\n{"relevant_indices": [1]}\n```';
    const { fetchImpl } = scriptedFetch([() => completion(content)]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("When was Beta released?", FACTS);

    expect(result.skipped).toBe(false);
    expect(result.keptIds).toEqual(["fact-b"]);
    expect(result.rejectedIds).toEqual(["fact-a", "fact-c"]);
  });

  test("tolerates one sentence of prose around the JSON object", async () => {
    const content = 'Sure, here you go: {"relevant_indices": [2]} — hope that helps.';
    const { fetchImpl } = scriptedFetch([() => completion(content)]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("When was Alder born?", FACTS);

    expect(result.keptIds).toEqual(["fact-c"]);
    expect(result.rejectedIds).toEqual(["fact-a", "fact-b"]);
  });
});

describe("HttpRecognitionFilter — thinking knob", () => {
  test("retries once without chat_template_kwargs and remembers the rejection", async () => {
    const { calls, fetchImpl } = scriptedFetch([
      () =>
        new Response(JSON.stringify({ error: { message: "unknown field chat_template_kwargs" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      () => completion('{"relevant_indices": [0]}'),
    ]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const first = await filter.filterFacts("Who directed Alpha?", FACTS);

    expect(first.skipped).toBe(false);
    expect(first.keptIds).toEqual(["fact-a"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect("chat_template_kwargs" in calls[1]!.body).toBe(false);

    // Second pass: the filter already knows the knob is unsupported, so it
    // sends exactly one request and never repeats the doomed parameter.
    const second = await filter.filterFacts("Who directed Alpha?", FACTS);
    expect(second.keptIds).toEqual(["fact-a"]);
    expect(calls).toHaveLength(3);
    expect("chat_template_kwargs" in calls[2]!.body).toBe(false);
  });

  test("retries on 422 extra_forbidden as well", async () => {
    const { calls, fetchImpl } = scriptedFetch([
      () => new Response('{"detail":"extra_forbidden: enable_thinking"}', { status: 422 }),
      () => completion('{"relevant_indices": [1]}'),
    ]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("When was Beta released?", FACTS);

    expect(result.keptIds).toEqual(["fact-b"]);
    expect(calls).toHaveLength(2);
    expect("chat_template_kwargs" in calls[1]!.body).toBe(false);
  });

  test("does not retry a 400 that is not about the thinking knob", async () => {
    const { calls, fetchImpl } = scriptedFetch([
      () => new Response('{"error":"model not found"}', { status: 400 }),
    ]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("Who directed Alpha?", FACTS);

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("http_error");
    expect(calls).toHaveLength(1);
  });
});

describe("HttpRecognitionFilter — fail-open", () => {
  function assertFailOpen(
    result: { keptIds: string[]; rejectedIds: string[]; skipped: boolean; reason?: string },
    reason: string,
  ) {
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe(reason);
    expect(result.keptIds).toEqual(FACTS.map((fact) => fact.id));
    expect(result.rejectedIds).toEqual([]);
  }

  test("500 from the endpoint keeps every fact", async () => {
    const { calls, fetchImpl } = scriptedFetch([
      () => new Response("upstream exploded", { status: 500 }),
    ]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("Who directed Alpha?", FACTS);

    assertFailOpen(result, "http_error");
    expect(typeof result.latencyMs).toBe("number");
    expect(calls).toHaveLength(1);
  });

  test("malformed model answer keeps every fact", async () => {
    const { fetchImpl } = scriptedFetch([() => completion("Sorry, no JSON for you.")]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    assertFailOpen(await filter.filterFacts("Who directed Alpha?", FACTS), "invalid_json");
  });

  test("missing relevant_indices key keeps every fact", async () => {
    const { fetchImpl } = scriptedFetch([() => completion('{"facts": [0, 1]}')]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    assertFailOpen(
      await filter.filterFacts("Who directed Alpha?", FACTS),
      "malformed_response",
    );
  });

  test("relevant_indices that is not an array keeps every fact", async () => {
    const { fetchImpl } = scriptedFetch([() => completion('{"relevant_indices": 0}')]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    assertFailOpen(
      await filter.filterFacts("Who directed Alpha?", FACTS),
      "malformed_response",
    );
  });

  test("non-JSON HTTP payload keeps every fact", async () => {
    const { fetchImpl } = scriptedFetch([
      () => new Response("<html>bad gateway</html>", { status: 200 }),
    ]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    assertFailOpen(await filter.filterFacts("Who directed Alpha?", FACTS), "invalid_json");
  });

  test("a timed-out request aborts and keeps every fact", async () => {
    const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal instanceof AbortSignal) {
          signal.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }
      });
    }) as unknown as typeof fetch;
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      timeoutMs: 10,
      fetch: hangingFetch,
    });

    assertFailOpen(await filter.filterFacts("Who directed Alpha?", FACTS), "timeout");
  });

  test("network error keeps every fact", async () => {
    const throwingFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: throwingFetch,
    });

    assertFailOpen(
      await filter.filterFacts("Who directed Alpha?", FACTS),
      "network_error",
    );
  });
});

describe("HttpRecognitionFilter — short circuit", () => {
  test("empty query skips without a request", async () => {
    const { calls, fetchImpl } = scriptedFetch([() => completion('{"relevant_indices": [0]}')]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("   \n\t ", FACTS);

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("insufficient_candidates");
    expect(result.keptIds).toEqual(["fact-a", "fact-b", "fact-c"]);
    expect(result.rejectedIds).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test("zero or one candidate skips without a request", async () => {
    const { calls, fetchImpl } = scriptedFetch([() => completion('{"relevant_indices": []}')]);
    const filter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-recognizer",
      fetch: fetchImpl,
    });

    const none = await filter.filterFacts("Who directed Alpha?", []);
    expect(none.skipped).toBe(true);
    expect(none.reason).toBe("insufficient_candidates");
    expect(none.keptIds).toEqual([]);

    const single = await filter.filterFacts("Who directed Alpha?", [FACTS[0]!]);
    expect(single.skipped).toBe(true);
    expect(single.keptIds).toEqual(["fact-a"]);
    expect(single.rejectedIds).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe("HttpRecognitionFilter — construction", () => {
  test("requires baseUrl and model", () => {
    expect(
      () => new HttpRecognitionFilter({ baseUrl: "", model: "m", fetch: (async () => new Response()) as unknown as typeof fetch }),
    ).toThrow(/baseUrl/);
    expect(
      () => new HttpRecognitionFilter({ baseUrl: "http://127.0.0.1:9/v1", model: "  ", fetch: (async () => new Response()) as unknown as typeof fetch }),
    ).toThrow(/model/);
  });

  test("id defaults to recognition:<model> and can be overridden", () => {
    const fetchImpl = (async () => new Response()) as unknown as typeof fetch;
    const fallback = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "qwen3-4b",
      fetch: fetchImpl,
    });
    expect(fallback.id).toBe("recognition:qwen3-4b");

    const named = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "qwen3-4b",
      id: "recognition:bench",
      fetch: fetchImpl,
    });
    expect(named.id).toBe("recognition:bench");
  });
});
