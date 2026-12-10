/**
 * Wave 32 Slice 32F-7 — signed push webhooks for Watch deltas & Contested
 * conflicts.
 *
 * Proves: store CRUD + event/scope filtering, AES-256-GCM secret non-leakage,
 * strict SSRF rejection when `allowPrivate` is off, HMAC-SHA256 signature
 * verification with tamper/replay rejection, bounded 5xx retry to success, and
 * end-to-end delivery against a real local `Bun.serve` receiver (loopback, so
 * `allowPrivate: true`).
 */

import { afterEach, describe, expect, test } from "bun:test";

import { openDatabase, type DatabaseHandle } from "@mocaos/cortex-core";

import {
  WEBHOOK_EVENT_TYPES,
  WebhookStore,
  deliverWebhookEvent,
  signWebhookPayload,
  verifyWebhookSignature,
  type WebhookEventType,
} from "../src/watch-webhooks.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    (cleanups.pop() as () => void)();
  }
});

const MASTER_KEY = Buffer.from("webhook-test-master-key");

function setup(): { db: DatabaseHandle; store: WebhookStore } {
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());
  const store = new WebhookStore(db, MASTER_KEY);
  return { db, store };
}

interface CapturedRequest {
  path: string;
  method: string;
  headers: Headers;
  body: string;
}

type Handler = (req: Request, body: string, index: number) => Response | Promise<Response>;

function startServer(handler: Handler = () => new Response("ok", { status: 200 })): {
  captured: CapturedRequest[];
  url: (path?: string) => string;
} {
  const captured: CapturedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.text();
      const index = captured.length;
      captured.push({
        path: new URL(req.url).pathname,
        method: req.method,
        headers: req.headers,
        body,
      });
      return handler(req, body, index);
    },
  });
  cleanups.push(() => {
    server.stop(true);
  });
  return {
    captured,
    url: (path = "/hook") => `http://127.0.0.1:${server.port}${path}`,
  };
}

describe("watch-webhooks store CRUD", () => {
  test("creates, lists, gets, updates and deletes endpoints", () => {
    const { store } = setup();
    const created = store.create({
      scopeId: "scope_a",
      url: "https://example.com/hook",
      name: "Example hook",
      events: ["watch.delta"],
      secret: "whsec_store_secret",
    });

    expect(created.id.startsWith("whk_")).toBe(true);
    expect(created.scopeId).toBe("scope_a");
    expect(created.name).toBe("Example hook");
    expect(created.url).toBe("https://example.com/hook");
    expect(created.events).toEqual(["watch.delta"]);
    expect(created.enabled).toBe(true);
    expect(created.hasSecret).toBe(true);
    expect(created.consecutiveFailures).toBe(0);

    expect(store.list("scope_a").map((row) => row.id)).toEqual([created.id]);
    expect(store.list("scope_b")).toEqual([]);
    expect(store.get(created.id)?.id).toBe(created.id);
    expect(store.decryptSecretFor(created.id)).toBe("whsec_store_secret");

    const updated = store.update(created.id, {
      name: "Renamed",
      events: ["conflict.detected", "sync.failed"],
      enabled: false,
      url: "https://example.com/v2",
    });
    expect(updated?.name).toBe("Renamed");
    expect(updated?.events).toEqual(["conflict.detected", "sync.failed"]);
    expect(updated?.enabled).toBe(false);
    expect(updated?.url).toBe("https://example.com/v2");

    const cleared = store.update(created.id, { secret: null });
    expect(cleared?.hasSecret).toBe(false);
    expect(store.decryptSecretFor(created.id)).toBeUndefined();

    expect(store.delete(created.id)).toBe(true);
    expect(store.get(created.id)).toBeUndefined();
    expect(store.delete(created.id)).toBe(false);
  });

  test("defaults to every supported event type and honours explicit disable", () => {
    const { store } = setup();
    const all = store.create({ scopeId: "scope_a", url: "https://example.com/hook" });
    expect(all.events).toEqual([...WEBHOOK_EVENT_TYPES]);
    expect(all.hasSecret).toBe(false);

    const off = store.create({
      scopeId: "scope_a",
      url: "https://example.com/off",
      enabled: false,
    });
    expect(off.enabled).toBe(false);

    expect(() => store.create({ scopeId: "scope_a", url: "https://example.com/x", events: [] })).toThrow();
    expect(() =>
      store.create({
        scopeId: "scope_a",
        url: "https://example.com/x",
        // @ts-expect-error deliberately unsupported event type
        events: ["deploy.failed"],
      }),
    ).toThrow();
  });
});

describe("watch-webhooks secret handling (AES-256-GCM)", () => {
  test("never leaks the plaintext secret or ciphertext through a record", () => {
    const { db, store } = setup();
    const secret = "whsec_SUPER_SECRET_do_not_leak_0123456789";
    const record = store.create({
      scopeId: "scope_a",
      url: "https://example.com/hook",
      events: ["watch.delta"],
      secret,
    });

    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("secret_ciphertext");
    expect(serialized).not.toContain("ciphertext");
    expect(serialized).not.toContain("secret_iv");
    expect(serialized).not.toContain("secret_tag");
    expect(record.hasSecret).toBe(true);

    const row = db
      .prepare(
        "SELECT secret_ciphertext, secret_iv, secret_tag FROM webhook_endpoints WHERE id = ?",
      )
      .get<{ secret_ciphertext: string; secret_iv: string; secret_tag: string }>(record.id);
    expect(row).toBeDefined();
    expect(row!.secret_ciphertext).not.toBe(secret);
    expect(row!.secret_ciphertext).not.toContain(secret);
    expect(row!.secret_ciphertext.length).toBeGreaterThan(0);
    expect(row!.secret_iv.length).toBeGreaterThan(0);
    expect(row!.secret_tag.length).toBeGreaterThan(0);

    expect(store.decryptSecretFor(record.id)).toBe(secret);

    // A store opened with a different master key must fail closed.
    const wrongKey = new WebhookStore(db, Buffer.from("a-different-master-key"));
    expect(() => wrongKey.decryptSecretFor(record.id)).toThrow();
  });
});

describe("watch-webhooks SSRF guard", () => {
  test("rejects private, credentialed and non-http(s) URLs by default", () => {
    const { store } = setup();
    const scopeId = "scope_a";

    // Loopback / RFC1918 / link-local are rejected unless allowPrivate.
    expect(() =>
      store.create({ scopeId, url: "http://127.0.0.1:9/hook", allowPrivate: false }),
    ).toThrow();
    expect(() => store.create({ scopeId, url: "http://127.0.0.1:9/hook" })).toThrow();
    expect(() => store.create({ scopeId, url: "http://10.0.0.5/hook" })).toThrow();
    expect(() => store.create({ scopeId, url: "http://192.168.1.2/hook" })).toThrow();
    expect(() => store.create({ scopeId, url: "http://localhost/hook" })).toThrow();
    expect(() => store.create({ scopeId, url: "http://[::1]/hook" })).toThrow();
    expect(() => store.create({ scopeId, url: "http://169.254.169.254/latest" })).toThrow();
    // Cloud metadata hostnames and the RFC 6598 CGNAT block (100.64.0.0/10).
    expect(() =>
      store.create({ scopeId, url: "http://metadata.google.internal/computeMetadata/v1/" }),
    ).toThrow();
    expect(() => store.create({ scopeId, url: "http://metadata/hook" })).toThrow();
    expect(() => store.create({ scopeId, url: "http://100.64.0.1/hook" })).toThrow();
    expect(() => store.create({ scopeId, url: "http://100.127.255.254/hook" })).toThrow();

    // Credentials in the URL are always rejected.
    expect(() =>
      store.create({ scopeId, url: "https://user:pass@example.com/hook" }),
    ).toThrow();
    expect(() => store.create({ scopeId, url: "https://user@example.com/hook" })).toThrow();

    // Non-http(s) schemes are rejected.
    expect(() => store.create({ scopeId, url: "ftp://example.com/hook" })).toThrow();
    expect(() => store.create({ scopeId, url: "javascript:alert(1)" })).toThrow();
    expect(() => store.create({ scopeId, url: "file:///etc/passwd" })).toThrow();

    // Public https passes; explicit LAN opt-in accepts loopback.
    expect(store.create({ scopeId, url: "https://example.com/hook" }).url).toBe(
      "https://example.com/hook",
    );
    const lan = store.create({ scopeId, url: "http://127.0.0.1:9/hook", allowPrivate: true });
    expect(lan.url).toBe("http://127.0.0.1:9/hook");
    // Explicit LAN opt-in also accepts the CGNAT block.
    expect(store.create({ scopeId, url: "http://100.64.0.1/hook", allowPrivate: true }).url).toBe(
      "http://100.64.0.1/hook",
    );
  });

  test("update re-validates a changed URL under the same guard", () => {
    const { store } = setup();
    const created = store.create({ scopeId: "scope_a", url: "https://example.com/hook" });
    expect(() => store.update(created.id, { url: "http://127.0.0.1:9/hook" })).toThrow();
    expect(() =>
      store.update(created.id, { url: "https://user:pass@example.com/hook" }),
    ).toThrow();
    // allowPrivate override lets a LAN endpoint be set explicitly.
    expect(
      store.update(created.id, { url: "http://127.0.0.1:9/hook", allowPrivate: true })?.url,
    ).toBe("http://127.0.0.1:9/hook");
  });
});

describe("watch-webhooks HMAC-SHA256 signatures", () => {
  test("signs, verifies, and rejects tampering or expiry", () => {
    const secret = "whsec_signing_secret";
    const body = JSON.stringify({ type: "watch.delta", scopeId: "scope_a", data: { n: 1 } });
    const ts = Math.floor(Date.now() / 1000);

    const header = signWebhookPayload(body, secret, ts);
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(body, secret, header)).toBe(true);

    // Tampered body.
    expect(verifyWebhookSignature(`${body} `, secret, header)).toBe(false);

    // Tampered digest.
    const tampered = header.replace(/v1=(.)/, (_match, first: string) =>
      `v1=${first === "0" ? "1" : "0"}`,
    );
    expect(verifyWebhookSignature(body, secret, tampered)).toBe(false);

    // Wrong secret.
    expect(verifyWebhookSignature(body, "wrong-secret", header)).toBe(false);

    // Empty secret fails closed.
    expect(verifyWebhookSignature(body, "", header)).toBe(false);

    // Malformed / missing headers.
    expect(verifyWebhookSignature(body, secret, "garbage")).toBe(false);
    expect(verifyWebhookSignature(body, secret, "")).toBe(false);
    expect(verifyWebhookSignature(body, secret, `t=${ts}`)).toBe(false);
    expect(verifyWebhookSignature(body, secret, `t=${ts},v1=nothex`)).toBe(false);

    // Expired timestamp rejected by default, accepted with a wide tolerance.
    const staleHeader = signWebhookPayload(body, secret, ts - 10_000);
    expect(verifyWebhookSignature(body, secret, staleHeader)).toBe(false);
    expect(verifyWebhookSignature(body, secret, staleHeader, 20_000)).toBe(true);
  });
});

describe("watch-webhooks delivery", () => {
  test("retries a 5xx and succeeds against a real local receiver", async () => {
    const { store } = setup();
    const secret = "whsec_retry_secret";
    let calls = 0;
    const server = startServer((_req, _body, index) => {
      calls += 1;
      if (index < 2) return new Response("boom", { status: 500 });
      return new Response("ok", { status: 200 });
    });
    const endpoint = store.create({
      scopeId: "scope_a",
      url: server.url(),
      events: ["watch.delta"],
      secret,
      allowPrivate: true,
    });

    const summary = await deliverWebhookEvent(
      store,
      { type: "watch.delta", scopeId: "scope_a", id: "evt_1", data: { changed: 3 } },
      { maxRetries: 3, retryDelayMs: 1, timeoutMs: 2000 },
    );

    expect(summary.deliveries).toHaveLength(1);
    const delivery = summary.deliveries[0]!;
    expect(delivery.webhookId).toBe(endpoint.id);
    expect(delivery.ok).toBe(true);
    expect(delivery.attempts).toBe(3);
    expect(calls).toBe(3);

    // Headers + body of the successful request.
    const last = server.captured.at(-1)!;
    expect(last.method).toBe("POST");
    expect(last.headers.get("content-type")).toBe("application/json");
    expect(last.headers.get("x-cortex-event")).toBe("watch.delta");
    expect(last.headers.get("x-cortex-delivery")).toBe(delivery.deliveryId);
    const signature = last.headers.get("x-cortex-signature-256");
    expect(signature).not.toBeNull();
    expect(verifyWebhookSignature(last.body, secret, signature!)).toBe(true);
    const payload = JSON.parse(last.body) as Record<string, unknown>;
    expect(payload.type).toBe("watch.delta");
    expect(payload.id).toBe("evt_1");
    expect(payload.data).toEqual({ changed: 3 });

    const record = store.get(endpoint.id)!;
    expect(record.lastStatus).toBe("ok");
    expect(record.consecutiveFailures).toBe(0);
    expect(record.lastDeliveredAt).toBeGreaterThan(0);
    expect(record.lastError).toBeUndefined();
  });

  test("records a permanent failure, scrubbing the secret from the error", async () => {
    const { store } = setup();
    const secret = "whsec_failure_secret_should_never_leak";
    const server = startServer(
      () => new Response(`upstream rejected ${secret}`, { status: 500 }),
    );
    const endpoint = store.create({
      scopeId: "scope_a",
      url: server.url(),
      events: ["conflict.detected"],
      secret,
      allowPrivate: true,
    });

    const summary = await deliverWebhookEvent(
      store,
      { type: "conflict.detected", scopeId: "scope_a", data: { contested: true } },
      { maxRetries: 2, retryDelayMs: 1, timeoutMs: 2000 },
    );

    const delivery = summary.deliveries[0]!;
    expect(delivery.ok).toBe(false);
    // maxRetries 2 -> up to 3 attempts, all fail on 500.
    expect(delivery.attempts).toBe(3);
    expect(delivery.statusCode).toBe(500);
    expect(delivery.error).not.toContain(secret);

    const record = store.get(endpoint.id)!;
    expect(record.lastStatus).toBe("error");
    expect(record.consecutiveFailures).toBe(1);
    expect(record.lastError).toBeDefined();
    expect(record.lastError).not.toContain(secret);

    // A later success resets the streak.
    const success = startServer();
    store.update(endpoint.id, { url: success.url(), allowPrivate: true });
    await deliverWebhookEvent(
      store,
      { type: "conflict.detected", scopeId: "scope_a" },
      { maxRetries: 0, retryDelayMs: 1, timeoutMs: 2000 },
    );
    const reset = store.get(endpoint.id)!;
    expect(reset.lastStatus).toBe("ok");
    expect(reset.consecutiveFailures).toBe(0);
  });

  test("rejects receiver redirects instead of following them", async () => {
    const { store } = setup();
    const target = startServer();
    const redirector = startServer(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: target.url("/steal") },
        }),
    );
    const endpoint = store.create({
      scopeId: "scope_a",
      url: redirector.url(),
      events: ["watch.delta"],
      allowPrivate: true,
    });

    const summary = await deliverWebhookEvent(
      store,
      { type: "watch.delta", scopeId: "scope_a" },
      { maxRetries: 0, retryDelayMs: 1, timeoutMs: 2000 },
    );

    const delivery = summary.deliveries[0]!;
    expect(delivery.ok).toBe(false);
    expect(delivery.attempts).toBe(1);
    // The 302 was rejected, never followed to the redirect target.
    expect(redirector.captured).toHaveLength(1);
    expect(target.captured).toHaveLength(0);
    expect(store.get(endpoint.id)?.lastStatus).toBe("error");
  });

  test("fails closed when a secret cannot be decrypted (never unsigned)", async () => {
    const { db, store } = setup();
    const server = startServer();
    const endpoint = store.create({
      scopeId: "scope_a",
      url: server.url(),
      events: ["watch.delta"],
      secret: "whsec_key_mismatch",
      allowPrivate: true,
    });

    // Same DB, different master key: decrypt must throw and delivery must fail
    // closed rather than silently sending an unsigned request.
    const wrongKeyStore = new WebhookStore(db, Buffer.from("wrong-master-key"));
    const summary = await deliverWebhookEvent(
      wrongKeyStore,
      { type: "watch.delta", scopeId: "scope_a" },
      { maxRetries: 3, retryDelayMs: 1, timeoutMs: 2000 },
    );

    const delivery = summary.deliveries[0]!;
    expect(delivery.ok).toBe(false);
    expect(delivery.attempts).toBe(0);
    expect(delivery.error).toContain("decrypt");
    expect(server.captured).toHaveLength(0);

    const record = wrongKeyStore.get(endpoint.id)!;
    expect(record.hasSecret).toBe(true);
    expect(record.lastStatus).toBe("error");
    expect(record.lastError).toContain("decrypt");
  });

  test("does not retry a 4xx client error", async () => {
    const { store } = setup();
    const server = startServer(() => new Response("bad request", { status: 400 }));
    const endpoint = store.create({
      scopeId: "scope_a",
      url: server.url(),
      events: ["watch.delta"],
      allowPrivate: true,
    });

    const summary = await deliverWebhookEvent(
      store,
      { type: "watch.delta", scopeId: "scope_a" },
      { maxRetries: 4, retryDelayMs: 1, timeoutMs: 2000 },
    );

    const delivery = summary.deliveries[0]!;
    expect(delivery.ok).toBe(false);
    expect(delivery.attempts).toBe(1);
    expect(delivery.statusCode).toBe(400);
    expect(server.captured).toHaveLength(1);
    expect(store.get(endpoint.id)?.lastStatus).toBe("error");
  });

  test("clamps retry bounds to 0..5 retries", async () => {
    const { store } = setup();
    const server = startServer(() => new Response("boom", { status: 503 }));
    store.create({
      scopeId: "scope_a",
      url: server.url(),
      events: ["watch.delta"],
      allowPrivate: true,
    });

    const summary = await deliverWebhookEvent(
      store,
      { type: "watch.delta", scopeId: "scope_a" },
      { maxRetries: 99, retryDelayMs: 0, timeoutMs: 2000 },
    );

    // 99 is clamped to 5 retries -> 6 attempts.
    expect(summary.deliveries[0]!.attempts).toBe(6);
    expect(server.captured).toHaveLength(6);
  });

  test("delivers only to enabled endpoints in the scope subscribing to the event", async () => {
    const { store } = setup();
    const server = startServer();
    const base = { allowPrivate: true } as const;

    const watchA = store.create({
      scopeId: "scope_a",
      url: server.url("/a"),
      events: ["watch.delta"],
      ...base,
    });
    const conflictA = store.create({
      scopeId: "scope_a",
      url: server.url("/b"),
      events: ["conflict.detected"],
      ...base,
    });
    const watchB = store.create({
      scopeId: "scope_b",
      url: server.url("/c"),
      events: ["watch.delta"],
      ...base,
    });
    store.create({
      scopeId: "scope_a",
      url: server.url("/d"),
      events: ["watch.delta"],
      enabled: false,
      ...base,
    });

    const paths = () => server.captured.map((entry) => entry.path);

    await deliverWebhookEvent(store, { type: "watch.delta", scopeId: "scope_a" });
    expect(paths()).toEqual(["/a"]);

    await deliverWebhookEvent(store, { type: "conflict.detected", scopeId: "scope_a" });
    expect(paths()).toEqual(["/a", "/b"]);

    await deliverWebhookEvent(store, { type: "watch.delta", scopeId: "scope_b" });
    expect(paths()).toEqual(["/a", "/b", "/c"]);

    // A type nobody subscribes to in this scope delivers nothing.
    await deliverWebhookEvent(store, { type: "sync.failed", scopeId: "scope_a" });
    expect(paths()).toEqual(["/a", "/b", "/c"]);

    // Endpoints without a secret carry no signature header.
    const noSignature = server.captured.find((entry) => entry.path === "/a")!;
    expect(noSignature.headers.get("x-cortex-signature-256")).toBeNull();
    expect(store.get(watchA.id)?.lastStatus).toBe("ok");
    expect(store.get(conflictA.id)?.lastStatus).toBe("ok");
    expect(store.get(watchB.id)?.lastStatus).toBe("ok");
  });

  test("rejects invalid event types and empty scope", async () => {
    const { store } = setup();
    await expect(
      deliverWebhookEvent(store, {
        type: "deploy.failed" as WebhookEventType,
        scopeId: "scope_a",
      }),
    ).rejects.toThrow();
    await expect(
      deliverWebhookEvent(store, { type: "sync.completed", scopeId: "" }),
    ).rejects.toThrow();
  });
});
