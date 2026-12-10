/**
 * Connector plugin registry.
 *
 * The registry is a tiny in-memory `Map` of plugins. Built-in plugins (today:
 * Paperless-ngx) are registered eagerly by `createDefaultConnectorRegistry`;
 * third-party connectors are opt-in and cost nothing until an operator
 * actually loads them — `loadDynamic()` is the only place an extra module is
 * imported, so an unused plugin consumes zero bytes of RAM and zero startup ms.
 */

import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { CortexError } from "@mocaos/cortex-core";

import { createPaperlessNgxPlugin } from "./paperless.ts";
import type {
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorPluginDescriptor,
} from "./types.ts";

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

/** Structural check used for both `register()` and dynamic imports. */
function assertPlugin(plugin: unknown): ConnectorPlugin<Record<string, unknown>> {
  if (plugin === null || typeof plugin !== "object") {
    throw invalid("connector plugin must be an object");
  }
  const candidate = plugin as Partial<ConnectorPlugin<Record<string, unknown>>>;
  if (typeof candidate.id !== "string" || candidate.id.trim().length === 0) {
    throw invalid("connector plugin id is required");
  }
  if (typeof candidate.label !== "string" || candidate.label.trim().length === 0) {
    throw invalid(`connector plugin ${candidate.id} label is required`);
  }
  if (typeof candidate.description !== "string") {
    throw invalid(`connector plugin ${candidate.id} description is required`);
  }
  if (!Array.isArray(candidate.configSchema)) {
    throw invalid(`connector plugin ${candidate.id} configSchema must be an array`);
  }
  for (const field of candidate.configSchema as ConnectorFieldSpec[]) {
    if (typeof field?.key !== "string" || field.key.length === 0) {
      throw invalid(`connector plugin ${candidate.id} has a field without a key`);
    }
  }
  if (typeof candidate.validateConfig !== "function") {
    throw invalid(`connector plugin ${candidate.id} validateConfig must be a function`);
  }
  if (typeof candidate.verify !== "function") {
    throw invalid(`connector plugin ${candidate.id} verify must be a function`);
  }
  if (typeof candidate.fetchDelta !== "function") {
    throw invalid(`connector plugin ${candidate.id} fetchDelta must be a function`);
  }
  return candidate as ConnectorPlugin<Record<string, unknown>>;
}

export class ConnectorRegistry {
  private readonly plugins = new Map<string, ConnectorPlugin<Record<string, unknown>>>();

  /** Register (or replace) a plugin. Chainable. */
  register(plugin: ConnectorPlugin<any>): this {
    const checked = assertPlugin(plugin);
    this.plugins.set(checked.id, checked);
    return this;
  }

  /** Remove a plugin by id. Returns whether it was registered. */
  unregister(pluginId: string): boolean {
    return this.plugins.delete(pluginId);
  }

  get(pluginId: string): ConnectorPlugin<Record<string, unknown>> | undefined {
    return this.plugins.get(pluginId);
  }

  has(pluginId: string): boolean {
    return this.plugins.has(pluginId);
  }

  /** Plugin descriptors (id, label, description, config schema) in id order. */
  list(): ConnectorPluginDescriptor[] {
    return [...this.plugins.values()]
      .map((plugin) => ({
        id: plugin.id,
        label: plugin.label,
        description: plugin.description,
        configSchema: plugin.configSchema,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Load a third-party connector on demand.
   *
   * Accepts a package specifier (`@acme/cortex-connector-notion`), an absolute
   * or relative filesystem path, or a `file://` URL. The module must export
   * the plugin as `default`, as `plugin`, or as the module namespace itself.
   * The plugin is validated, registered and returned.
   */
  async loadDynamic(specifierOrPath: string): Promise<ConnectorPlugin<Record<string, unknown>>> {
    const specifier = String(specifierOrPath ?? "").trim();
    if (specifier.length === 0) throw invalid("plugin specifier is required");

    const isPathLike =
      specifier.startsWith("./") ||
      specifier.startsWith("../") ||
      specifier.startsWith("/") ||
      specifier.startsWith("file:");
    const href = isPathLike
      ? specifier.startsWith("file:")
        ? specifier
        : pathToFileURL(isAbsolute(specifier) ? specifier : resolve(process.cwd(), specifier)).href
      : specifier;

    let module: unknown;
    try {
      module = await import(href);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CortexError("invalid_request", `connector plugin ${specifier} could not be loaded: ${detail}`);
    }

    const namespace = module as {
      default?: unknown;
      plugin?: unknown;
    };
    const candidate = namespace.default ?? namespace.plugin ?? namespace;
    const plugin = assertPlugin(candidate);
    this.plugins.set(plugin.id, plugin);
    return plugin;
  }
}

/**
 * Build the default registry.
 *
 * `options.fetchImpl` is forwarded to built-in network plugins so hermetic tests
 * can inject a mock without touching globals.
 */
export function createDefaultConnectorRegistry(options: {
  fetchImpl?: typeof fetch;
} = {}): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  registry.register(
    createPaperlessNgxPlugin(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  );
  return registry;
}
