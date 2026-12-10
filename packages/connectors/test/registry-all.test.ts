/**
 * Default connector registry: all thirteen built-in connectors, one catalogue.
 *
 * The registry is the single source of truth for the operator UI (`/ui`), the
 * HTTP surface (`GET /v1/connectors`) and the MCP tools. If a built-in plugin
 * silently disappears from `createDefaultConnectorRegistry()`, an operator can
 * no longer configure it anywhere — so this suite pins the catalogue shape
 * rather than a single plugin.
 */

import { describe, expect, test } from "bun:test";

import { createDefaultConnectorRegistry } from "../src/index.ts";

/** The complete built-in catalogue, in `id` order as `list()` must return it. */
const EXPECTED_PLUGIN_IDS = [
  "dropbox",
  "gdrive",
  "linear",
  "nextcloud",
  "notion",
  "onedrive",
  "paperless-ngx",
  "s3",
  "sharepoint",
  "slack",
  "web-crawl",
  "webdav",
  "youtube",
] as const;

describe("createDefaultConnectorRegistry", () => {
  test("lists all thirteen built-in connectors sorted by id", () => {
    const descriptors = createDefaultConnectorRegistry().list();

    expect(descriptors).toHaveLength(EXPECTED_PLUGIN_IDS.length);
    expect(descriptors.map((descriptor) => descriptor.id)).toEqual([...EXPECTED_PLUGIN_IDS]);

    for (let index = 1; index < descriptors.length; index += 1) {
      const previous = descriptors[index - 1]?.id ?? "";
      const current = descriptors[index]?.id ?? "";
      expect(previous.localeCompare(current)).toBeLessThan(0);
    }
  });

  test("never registers the same plugin id twice", () => {
    const descriptors = createDefaultConnectorRegistry().list();
    const ids = descriptors.map((descriptor) => descriptor.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("every built-in plugin exposes a complete descriptor and plugin surface", () => {
    const registry = createDefaultConnectorRegistry();

    for (const descriptor of registry.list()) {
      expect(descriptor.id.trim().length).toBeGreaterThan(0);
      expect(descriptor.label.trim().length).toBeGreaterThan(0);
      expect(descriptor.description.trim().length).toBeGreaterThan(0);
      expect(Array.isArray(descriptor.configSchema)).toBe(true);
      expect(descriptor.configSchema.length).toBeGreaterThan(0);
      for (const field of descriptor.configSchema) {
        expect(field.key.trim().length).toBeGreaterThan(0);
      }

      const plugin = registry.get(descriptor.id);
      expect(plugin).toBeDefined();
      expect(plugin?.id).toBe(descriptor.id);
      expect(plugin?.label).toBe(descriptor.label);
      expect(plugin?.description).toBe(descriptor.description);
      expect(plugin?.configSchema).toBe(descriptor.configSchema);
      expect(typeof plugin?.validateConfig).toBe("function");
      expect(typeof plugin?.verify).toBe("function");
      expect(typeof plugin?.fetchDelta).toBe("function");
    }
  });

  test("accepts an injected fetch implementation without changing the catalogue", () => {
    const fetchImpl: typeof fetch = Object.assign(
      async () => new Response("{}", { status: 200 }),
      { preconnect: () => {} },
    );
    const registry = createDefaultConnectorRegistry({ fetchImpl });
    expect(registry.list().map((descriptor) => descriptor.id)).toEqual([...EXPECTED_PLUGIN_IDS]);
  });
});
