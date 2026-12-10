import type { ZudokuConfig } from "zudoku";

// Get docs URL from environment variable (defaults to localhost for dev).
// Set DOCS_URL=https://docs.cortex.eco at build time so the llms.txt links are absolute.
const docsUrl = process.env.DOCS_URL ?? "http://localhost:3000";

const config: ZudokuConfig = {
  site: {
    logo: {
      src: { light: "/cortex-logo-light.svg", dark: "/cortex-logo-dark.svg" },
      alt: "Cortex",
      width: "130px",
    },
    sidebar: { collapsible: true },
    footer: {
      copyright: "Cortex · Apache-2.0",
      social: [{ icon: "github", href: "https://github.com/mocaos/cortex-app" }],
    },
  },
  metadata: {
    title: "Cortex v2 Docs",
    description: "Accountable institutional knowledge graph for agent swarms",
    favicon: "/favicon.svg",
    keywords: ["cortex", "MCP", "knowledge graph", "provenance", "agents"],
  },
  theme: {
    light: {
      primary: "#ff9500",
      accent: "#fff7ed",
      radius: "0.5rem",
    },
    dark: {
      primary: "#ff9500",
      background: "#0a0a0a",
      card: "#0f0f0f",
      border: "#262626",
      accent: "#2e1b0c",
      radius: "0.5rem",
    },
    fonts: {
      sans: "Geist",
      mono: "Geist Mono",
    },
  },
  // Pagefind is indexed during `zudoku build`; no postbuild `npx pagefind` step.
  search: {
    type: "pagefind",
    maxSubResults: 3,
    ranking: {
      termFrequency: 0.8,
      pageLength: 0.6,
      termSimilarity: 1.2,
      termSaturation: 1.2,
    },
  },
  docs: {
    files: "pages/**/*.{md,mdx}",
    publishMarkdown: true,
    llms: {
      llmsTxt: true,
      llmsTxtFull: true,
      includeProtected: false,
      title: "Cortex v2",
      description: "Accountable institutional knowledge graph",
    },
  },
  navigation: [
    {
      type: "category",
      label: "Getting started",
      icon: "sparkles",
      items: [
        "/introduction",
        "/why-cortex-v2",
        "/v1-vs-v2",
        "/quickstart",
        "/installation",
        "/harness-wiring",
      ],
    },
    {
      type: "category",
      label: "Concepts",
      icon: "box",
      items: [
        "/concepts/record-model",
        "/concepts/retrieval",
        "/concepts/provenance-graph",
        "/concepts/approval-and-standing",
        "/concepts/sync-and-replicas",
        "/concepts/security-and-erasure",
      ],
    },
    {
      type: "category",
      label: "Guides",
      icon: "book-open",
      items: [
        "/guides/cli",
        "/guides/mcp-server",
        "/guides/rest-api",
        "/guides/sdk",
        "/guides/migrating-from-v1",
        "/guides/models-and-tiers",
        "/guides/deployment",
      ],
    },
    {
      type: "category",
      label: "Examples",
      icon: "code",
      items: [
        "/examples/curl",
        "/examples/typescript-sdk",
        "/examples/mcp-client",
        "/examples/git-and-folder-feeding",
      ],
    },
    {
      type: "category",
      label: "Reference",
      icon: "file-text",
      items: [
        "/reference/configuration",
        "/reference/errors",
        "/reference/specifications",
      ],
    },
    {
      type: "category",
      label: "Resources",
      collapsible: false,
      icon: "link",
      items: [
        {
          type: "link",
          icon: "link",
          label: "GitHub",
          to: "https://github.com/mocaos/cortex-app",
        },
        {
          type: "link",
          icon: "sparkles",
          label: "Cortex Skills",
          to: "https://cortexskills.org",
        },
        {
          type: "link",
          icon: "file-text",
          label: "llms.txt",
          to: `${docsUrl}/llms.txt`,
          target: "_blank",
        },
        {
          type: "link",
          icon: "file-text",
          label: "llms-full.txt",
          to: `${docsUrl}/llms-full.txt`,
          target: "_blank",
        },
      ],
    },
    {
      type: "link",
      to: "/api",
      label: "API Reference",
    },
  ],
  apis: [
    {
      type: "file",
      input: "./apis/openapi.yaml",
      path: "/api",
      options: {
        expandAllTags: false,
        showInfoPage: true,
        // Zudoku appends the source extension, so the base name must have none:
        // the download lands at /api/cortex-openapi.yaml.
        schemaDownload: { enabled: true, fileName: "cortex-openapi" },
      },
    },
  ],
  redirects: [{ from: "/", to: "/introduction" }],
  sitemap: {
    siteUrl: "https://docs.cortex.eco",
    changefreq: "weekly",
    priority: 0.7,
    autoLastmod: true,
  },
};

export default config;
