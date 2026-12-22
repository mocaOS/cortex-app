import { describe, expect, test } from "bun:test";

import {
  DEFAULT_OCR_CONCURRENCY,
  DEFAULT_OCR_DPI,
  DEFAULT_OCR_ENDPOINT_MAX_PAGES,
  DEFAULT_OCR_REQUEST_TIMEOUT_MS,
  GENERIC_MARKDOWN_OCR_PROMPT,
  MAX_OCR_CONCURRENCY,
  MAX_OCR_DPI,
  MAX_OCR_ENDPOINT_PAGES,
  MAX_OCR_REQUEST_TIMEOUT_MS,
  MIN_OCR_DPI,
  MIN_OCR_REQUEST_TIMEOUT_MS,
  NEMOTRON_PARSE_PROMPT,
  defaultPromptForOcrProfile,
  detectOcrProfile,
  ocrCapabilityStatus,
  ocrOriginOf,
  resolveOcrConfig,
  type OcrEnv,
  type OcrRoleConfig,
} from "../src/ocr-config.ts";

const BASE: OcrEnv = {
  CORTEX_OCR_MODEL: "Nemotron-3.5-Parse",
  CORTEX_OCR_BASE_URL: "http://ocr.local:8000/v1/",
  CORTEX_OCR_API_KEY: "secret-key",
};

function env(overrides: Record<string, string | undefined> = {}): OcrEnv {
  const merged: OcrEnv = { ...BASE };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

describe("resolveOcrConfig — activation", () => {
  test("returns undefined when model is unset", () => {
    expect(resolveOcrConfig({}, undefined)).toBeUndefined();
    expect(
      resolveOcrConfig(
        {
          CORTEX_OCR_BASE_URL: "http://ocr.local:8000/v1",
          CORTEX_LLM_BASE_URL: "http://llm.local:9000/v1",
        },
        {},
      ),
    ).toBeUndefined();
  });

  test("whitespace-only model counts as unset even with base URL set", () => {
    expect(
      resolveOcrConfig(
        {
          CORTEX_OCR_MODEL: "   ",
          CORTEX_OCR_BASE_URL: "http://ocr.local:8000/v1",
          CORTEX_LLM_BASE_URL: "http://llm.local:9000/v1",
        },
        {},
      ),
    ).toBeUndefined();
  });

  test("option: false forces undefined even when env is fully configured", () => {
    expect(resolveOcrConfig(BASE, false)).toBeUndefined();
  });

  test("option fields win over env; whitespace-only strings count as unset", () => {
    const resolved = resolveOcrConfig(env({ CORTEX_OCR_MODEL: "   " }), {
      model: "custom-ocr",
      baseUrl: "http://override.local:8100/v1//",
    });
    expect(resolved?.model).toBe("custom-ocr");
    expect(resolved?.baseUrl).toBe("http://override.local:8100/v1");
    // Blank option.apiKey falls through to env.
    expect(resolved?.apiKey).toBe("secret-key");
  });

  test("whitespace-only option.model falls through to env model", () => {
    const resolved = resolveOcrConfig(BASE, { model: "  " });
    expect(resolved?.model).toBe("Nemotron-3.5-Parse");
  });
});

describe("resolveOcrConfig — dedicated endpoint and credentials", () => {
  test("throws when dedicated base URL is missing even if CORTEX_LLM_BASE_URL is present", () => {
    expect(() =>
      resolveOcrConfig(
        {
          CORTEX_OCR_MODEL: "custom-ocr",
          CORTEX_LLM_BASE_URL: "http://llm.local:9000/v1",
        },
        {},
      ),
    ).toThrow("ocr: CORTEX_OCR_BASE_URL is required alongside CORTEX_OCR_MODEL");
  });

  test("never inherits CORTEX_LLM_API_KEY", () => {
    const resolved = resolveOcrConfig({
      CORTEX_OCR_MODEL: "custom-ocr",
      CORTEX_OCR_BASE_URL: "http://ocr.local:8000/v1",
      CORTEX_LLM_API_KEY: "llm-secret",
    });
    expect(resolved).toBeDefined();
    expect(resolved?.apiKey).toBeUndefined();
    expect("apiKey" in (resolved as OcrRoleConfig)).toBe(false);
  });

  test("blank CORTEX_OCR_API_KEY is omitted from the object", () => {
    const resolved = resolveOcrConfig(
      env({ CORTEX_OCR_API_KEY: "   " }),
    );
    expect(resolved).toBeDefined();
    expect("apiKey" in (resolved as OcrRoleConfig)).toBe(false);
  });

  test("base URL keeps path and strips trailing slashes", () => {
    const resolved = resolveOcrConfig(
      env({ CORTEX_OCR_BASE_URL: "http://ocr.local:8000/v1///" }),
    );
    expect(resolved?.baseUrl).toBe("http://ocr.local:8000/v1");
    expect(resolved?.endpointLabel).toBe("http://ocr.local:8000");
  });
});

describe("resolveOcrConfig — profiles and prompts", () => {
  test("auto-detects nemotron-parse from model name", () => {
    expect(detectOcrProfile("Nemotron-3.5-Parse")).toBe("nemotron-parse");
    expect(detectOcrProfile("nvidia/nemotron-parse")).toBe("nemotron-parse");
    const resolved = resolveOcrConfig(env());
    expect(resolved?.profile).toBe("nemotron-parse");
    expect(resolved?.prompt).toBe(NEMOTRON_PARSE_PROMPT);
  });

  test("auto-detects generic-markdown for other models", () => {
    expect(detectOcrProfile("PaddleOCR-VL")).toBe("generic-markdown");
    expect(detectOcrProfile("custom-ocr")).toBe("generic-markdown");
    const resolved = resolveOcrConfig(env({ CORTEX_OCR_MODEL: "PaddleOCR-VL" }));
    expect(resolved?.profile).toBe("generic-markdown");
    expect(resolved?.prompt).toBe(GENERIC_MARKDOWN_OCR_PROMPT);
  });

  test("explicit CORTEX_OCR_PROFILE overrides detection (case-insensitive, trimmed)", () => {
    const resolved = resolveOcrConfig(
      env({
        CORTEX_OCR_MODEL: "custom-alias-ocr",
        CORTEX_OCR_PROFILE: "  Nemotron-Parse  ",
      }),
    );
    expect(resolved?.profile).toBe("nemotron-parse");
    expect(resolved?.prompt).toBe(NEMOTRON_PARSE_PROMPT);

    const generic = resolveOcrConfig(
      env({
        CORTEX_OCR_MODEL: "Nemotron-3.5-Parse",
        CORTEX_OCR_PROFILE: "GENERIC-MARKDOWN",
      }),
    );
    expect(generic?.profile).toBe("generic-markdown");
    expect(generic?.prompt).toBe(GENERIC_MARKDOWN_OCR_PROMPT);
  });

  test("option.profile wins over CORTEX_OCR_PROFILE", () => {
    const resolved = resolveOcrConfig(
      env({ CORTEX_OCR_PROFILE: "nemotron-parse" }),
      { profile: "generic-markdown" },
    );
    expect(resolved?.profile).toBe("generic-markdown");
  });

  test("throws clear error on unknown profile", () => {
    expect(() =>
      resolveOcrConfig(env({ CORTEX_OCR_PROFILE: "magic-ocr" })),
    ).toThrow(/CORTEX_OCR_PROFILE.*nemotron-parse.*generic-markdown/);
    expect(() =>
      resolveOcrConfig(env(), {
        profile: "bogus" as unknown as "generic-markdown",
      }),
    ).toThrow(/option\.profile.*nemotron-parse.*generic-markdown/);
  });

  test("custom CORTEX_OCR_PROMPT overrides default and preserves exact tags", () => {
    const custom = "  </s><s><predict_bbox><output_markdown>  ";
    const resolved = resolveOcrConfig(env({ CORTEX_OCR_PROMPT: custom }));
    expect(resolved?.prompt).toBe("</s><s><predict_bbox><output_markdown>");

    const fromOption = resolveOcrConfig(env(), { prompt: "Read this page." });
    expect(fromOption?.prompt).toBe("Read this page.");
  });

  test("whitespace-only prompt falls back to profile default", () => {
    const resolved = resolveOcrConfig(env({ CORTEX_OCR_PROMPT: "   " }));
    expect(resolved?.prompt).toBe(NEMOTRON_PARSE_PROMPT);
    expect(defaultPromptForOcrProfile("generic-markdown")).toBe(GENERIC_MARKDOWN_OCR_PROMPT);
  });
});

describe("resolveOcrConfig — numeric controls", () => {
  test("defaults when unset", () => {
    const resolved = resolveOcrConfig(env());
    expect(resolved?.concurrency).toBe(DEFAULT_OCR_CONCURRENCY);
    expect(resolved?.dpi).toBe(DEFAULT_OCR_DPI);
    expect(resolved?.maxPages).toBe(DEFAULT_OCR_ENDPOINT_MAX_PAGES);
    expect(resolved?.timeoutMs).toBe(DEFAULT_OCR_REQUEST_TIMEOUT_MS);
  });

  test("parses env integers and clamps to documented bounds", () => {
    const high = resolveOcrConfig(
      env({
        CORTEX_OCR_CONCURRENCY: "999",
        CORTEX_OCR_DPI: "999",
        CORTEX_OCR_MAX_PAGES: "99999",
        CORTEX_OCR_TIMEOUT_MS: "9999999",
      }),
    );
    expect(high?.concurrency).toBe(MAX_OCR_CONCURRENCY);
    expect(high?.dpi).toBe(MAX_OCR_DPI);
    expect(high?.maxPages).toBe(MAX_OCR_ENDPOINT_PAGES);
    expect(high?.timeoutMs).toBe(MAX_OCR_REQUEST_TIMEOUT_MS);

    const low = resolveOcrConfig(
      env({
        CORTEX_OCR_CONCURRENCY: "1",
        CORTEX_OCR_DPI: "1",
        CORTEX_OCR_MAX_PAGES: "1",
        CORTEX_OCR_TIMEOUT_MS: "1",
      }),
    );
    expect(low?.dpi).toBe(MIN_OCR_DPI);
    expect(low?.maxPages).toBe(1);
    expect(low?.timeoutMs).toBe(MIN_OCR_REQUEST_TIMEOUT_MS);
  });

  test("numeric options override env and clamp", () => {
    const resolved = resolveOcrConfig(
      env({
        CORTEX_OCR_CONCURRENCY: "8",
        CORTEX_OCR_DPI: "200",
        CORTEX_OCR_MAX_PAGES: "50",
        CORTEX_OCR_TIMEOUT_MS: "30000",
      }),
      { concurrency: 100, dpi: 10, maxPages: 5000, timeoutMs: 500 },
    );
    expect(resolved?.concurrency).toBe(MAX_OCR_CONCURRENCY);
    expect(resolved?.dpi).toBe(MIN_OCR_DPI);
    expect(resolved?.maxPages).toBe(MAX_OCR_ENDPOINT_PAGES);
    expect(resolved?.timeoutMs).toBe(MIN_OCR_REQUEST_TIMEOUT_MS);
  });

  test("invalid env integers throw naming the env var", () => {
    for (const name of [
      "CORTEX_OCR_CONCURRENCY",
      "CORTEX_OCR_DPI",
      "CORTEX_OCR_MAX_PAGES",
      "CORTEX_OCR_TIMEOUT_MS",
    ]) {
      expect(() => resolveOcrConfig(env({ [name]: "abc" }))).toThrow(name);
      expect(() => resolveOcrConfig(env({ [name]: "1.5" }))).toThrow(name);
      expect(() => resolveOcrConfig(env({ [name]: "0" }))).toThrow(name);
      expect(() => resolveOcrConfig(env({ [name]: "-4" }))).toThrow(name);
    }
  });

  test("invalid numeric options throw naming the option", () => {
    const cases: Array<[string, Record<string, number>]> = [
      ["option.concurrency", { concurrency: 0 }],
      ["option.dpi", { dpi: -1 }],
      ["option.maxPages", { maxPages: 2.5 }],
      ["option.timeoutMs", { timeoutMs: Number.NaN }],
    ];
    for (const [name, option] of cases) {
      expect(() => resolveOcrConfig(env(), option)).toThrow(name);
    }
  });
});

describe("ocrOriginOf", () => {
  test("strips path, query, fragment and userinfo", () => {
    expect(ocrOriginOf("http://user:secret@host:8000/v1?key=123")).toBe("http://host:8000");
    expect(ocrOriginOf("https://user:pass@ocr.example.com/v1/models#frag")).toBe(
      "https://ocr.example.com",
    );
  });

  test("handles scheme-less host:port and broken URLs safely", () => {
    expect(ocrOriginOf("ocr.local:8000/v1")).toBe("http://ocr.local:8000");
    expect(ocrOriginOf("http://user:secret@")).not.toContain("secret");
    expect(ocrOriginOf("")).toBe("[invalid-endpoint]");
  });

  test("malformed URLs strip credentials, query, fragment and path without leaking tokens", () => {
    expect(ocrOriginOf("bad url?token=secret#frag")).toBe("[invalid-endpoint]");
    expect(ocrOriginOf("?token=secret")).toBe("[invalid-endpoint]");
    expect(ocrOriginOf("user:pass@?token=secret")).toBe("[invalid-endpoint]");
    expect(ocrOriginOf("::bad?token=secret/path#frag")).toBe("[invalid-endpoint]");
    expect(ocrOriginOf("http://bad host/v1?token=secret")).toBe("[invalid-endpoint]");

    for (const input of [
      "bad url?token=secret#frag",
      "?token=secret",
      "user:pass@?token=secret",
      "::bad?token=secret/path#frag",
      "http://bad host/v1?token=secret",
      "user:pass@bad host/path?token=secret",
    ]) {
      const origin = ocrOriginOf(input);
      expect(origin).not.toContain("secret");
      expect(origin).not.toContain("token");
      expect(origin).not.toContain("pass");
      expect(origin).not.toContain("frag");
      expect(origin).not.toContain("/");
    }
  });
});

describe("ocrCapabilityStatus", () => {
  const config = resolveOcrConfig(env()) as OcrRoleConfig;

  test("configured status reports controls and no endpoint/secret/prompt", () => {
    const status = ocrCapabilityStatus(config);
    expect(status).toEqual({
      configured: true,
      model: "Nemotron-3.5-Parse",
      profile: "nemotron-parse",
      concurrency: DEFAULT_OCR_CONCURRENCY,
      dpi: DEFAULT_OCR_DPI,
      maxPages: DEFAULT_OCR_ENDPOINT_MAX_PAGES,
    });
    expect(Object.keys(status).sort()).toEqual([
      "concurrency",
      "configured",
      "dpi",
      "maxPages",
      "model",
      "profile",
    ]);
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("ocr.local");
    expect(serialized).not.toContain("secret-key");
    expect(serialized).not.toContain("predict_bbox");
    expect(serialized).not.toContain("baseUrl");
    expect(serialized).not.toContain("endpointLabel");
    expect(serialized).not.toContain("prompt");
  });

  test("unconfigured status defaults and optional reason", () => {
    expect(ocrCapabilityStatus()).toEqual({
      configured: false,
      model: null,
      profile: null,
      concurrency: 0,
      dpi: DEFAULT_OCR_DPI,
      maxPages: DEFAULT_OCR_ENDPOINT_MAX_PAGES,
    });
    expect(ocrCapabilityStatus(undefined, "ocr_unconfigured")).toEqual({
      configured: false,
      model: null,
      profile: null,
      concurrency: 0,
      dpi: DEFAULT_OCR_DPI,
      maxPages: DEFAULT_OCR_ENDPOINT_MAX_PAGES,
      reason: "ocr_unconfigured",
    });
  });

  test("config error and unavailable reasons mark not configured", () => {
    const configError = ocrCapabilityStatus(undefined, "ocr_config_error");
    expect(configError).toEqual({
      configured: false,
      model: null,
      profile: null,
      concurrency: 0,
      dpi: DEFAULT_OCR_DPI,
      maxPages: DEFAULT_OCR_ENDPOINT_MAX_PAGES,
      reason: "ocr_config_error",
    });

    const unavailable = ocrCapabilityStatus(config, "ocr_unavailable");
    expect(unavailable.configured).toBe(false);
    expect(unavailable.model).toBe(config.model);
    expect(unavailable.reason).toBe("ocr_unavailable");
    expect(JSON.stringify(unavailable)).not.toContain("ocr.local");
  });

  test("configured role with null/undefined reason stays configured", () => {
    expect(ocrCapabilityStatus(config, null).configured).toBe(true);
    expect(ocrCapabilityStatus(config).configured).toBe(true);
  });
});
