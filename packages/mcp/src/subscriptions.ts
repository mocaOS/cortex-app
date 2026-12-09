/**
 * Live subscription feed for the mutating knowledge verbs.
 *
 * `subscriptions/listen` opens one subscription per connection. Whenever
 * `cortex_record`, `cortex_assert` or `cortex_forget` changes a scope, the hub
 * fans a lightweight `notifications/resources/updated` event out to every live
 * subscriber, tagged with the `io.modelcontextprotocol/subscriptionId` `_meta`
 * key the Streamable HTTP revision expects. The payload is a URI, never data:
 * the subscriber re-reads the resource and pays for the bytes it actually needs.
 */

import { digest } from "./wire.ts";

export const SUBSCRIPTION_ID_META_KEY = "io.modelcontextprotocol/subscriptionId";

export type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
};

export interface ScopeMutation {
  /** Scope that changed; every event stays inside it. */
  scopeId: string;
  /** Verb that caused the change (`cortex_record`, `cortex_assert`, `cortex_forget`). */
  tool: string;
  /** Resource URIs that are now stale for this scope. */
  uris: string[];
}

/** URIs a scope mutation invalidates, in a stable order. */
export function mutationResourceUris(scopeId: string): string[] {
  return [
    `cortex://scope/${scopeId}/graph`,
    `cortex://scope/${scopeId}/communities`,
    `cortex://scope/${scopeId}/contested`,
  ];
}

export function buildResourceUpdated(
  subscriptionId: string,
  mutation: ScopeMutation,
): JsonRpcNotification {
  return {
    jsonrpc: "2.0",
    method: "notifications/resources/updated",
    params: {
      uri: mutation.uris[0],
      _meta: {
        [SUBSCRIPTION_ID_META_KEY]: subscriptionId,
        "io.modelcontextprotocol/mutationTool": mutation.tool,
        "io.modelcontextprotocol/scopeId": mutation.scopeId,
        "io.modelcontextprotocol/uris": mutation.uris,
      },
    },
  };
}

export function buildListChanged(
  subscriptionId: string,
  kind: "tools" | "resources" | "prompts",
): JsonRpcNotification {
  return {
    jsonrpc: "2.0",
    method: `notifications/${kind}/list_changed`,
    params: { _meta: { [SUBSCRIPTION_ID_META_KEY]: subscriptionId } },
  };
}

export type SubscriptionListener = (notification: JsonRpcNotification) => void;

/**
 * In-process pub/sub keyed by subscription id. One hub per server instance, so
 * the stateless HTTP path never leaks a listener across requests.
 */
export class SubscriptionHub {
  private readonly listeners = new Map<string, Set<SubscriptionListener>>();
  private readonly mutations = new Map<string, ScopeMutation>();

  /** Register an empty subscription so later publishes have a destination. */
  open(subscriptionId: string): void {
    if (!this.listeners.has(subscriptionId)) this.listeners.set(subscriptionId, new Set());
  }

  subscribe(subscriptionId: string, listener: SubscriptionListener): () => void {
    this.open(subscriptionId);
    const set = this.listeners.get(subscriptionId) as Set<SubscriptionListener>;
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        this.listeners.delete(subscriptionId);
        this.mutations.delete(subscriptionId);
      }
    };
  }

  /**
   * Publish one scope mutation. With a `subscriptionId` only that subscriber is
   * notified (the stateless HTTP fast path); without one every live subscriber
   * is, each stamped with its own id.
   */
  publish(mutation: ScopeMutation, subscriptionId?: string): number {
    let delivered = 0;
    const targets: Array<[string, Set<SubscriptionListener>]> = [];
    if (subscriptionId !== undefined) {
      const listeners = this.listeners.get(subscriptionId);
      if (listeners) targets.push([subscriptionId, listeners]);
    } else {
      targets.push(...this.listeners.entries());
    }
    for (const [id, listeners] of targets) {
      this.mutations.set(id, mutation);
      const notification = buildResourceUpdated(id, mutation);
      for (const listener of listeners) {
        listener(notification);
        delivered += 1;
      }
    }
    return delivered;
  }

  /** Last mutation seen by a subscription, for honest replay on reconnect. */
  lastMutation(subscriptionId: string): ScopeMutation | undefined {
    return this.mutations.get(subscriptionId);
  }

  get size(): number {
    return this.listeners.size;
  }
}

let subscriptionCounter = 0;

export function newSubscriptionId(principalId: string): string {
  subscriptionCounter += 1;
  return `sub_${digest({ principal: principalId, at: Date.now(), n: subscriptionCounter }).slice(0, 16)}`;
}
