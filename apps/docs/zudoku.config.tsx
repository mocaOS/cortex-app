import type { ZudokuConfig } from "zudoku";
import { Button } from "zudoku/ui/Button.js";

// GitHub mark (16×16 octicon). Inline so the docs site keeps zero icon
// dependencies and the header link renders identically light and dark; the
// Button wrapper supplies the same ghost/icon sizing the theme switch uses.
const GitHubIcon = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
  </svg>
);

// One component, two placements, never both visible at once. Below `lg` it
// renders in `head-navigation-start`, i.e. inside the top `<header>` row next
// to the search trigger (and left of the mobile menu button); from `lg` up the
// same control sits in `head-navigation-end` beside search and the theme
// switch. It deliberately stays out of `mobile-top-bar-end`: that sticky
// sub-bar is the Menu row where MdxPage appends the "On this page" popover, so
// a GitHub icon there crowds the table-of-contents trigger on a phone.
const GitHubLink = () => (
  <Button variant="ghost" size="icon" asChild>
    <a
      href="https://github.com/mocaOS/cortex-app"
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Cortex on GitHub"
      title="Cortex on GitHub"
    >
      <GitHubIcon />
    </a>
  </Button>
);

const config: ZudokuConfig = {
  site: {
    logo: {
      src: { light: "/cortex-logo-light.svg", dark: "/cortex-logo-dark.svg" },
      alt: "Cortex",
      width: "130px",
    },
    sidebar: { collapsible: true },
    // No `footer`: Zudoku renders <Footer/> unconditionally in its layout but
    // returns null when `site.footer` is absent, so the page ends at the
    // content. The two header slots below are the only GitHub affordances.
  },
  slots: {
    // Mobile (< lg): Zudoku's Header renders this slot in the first column of
    // the top row, directly after the logo and immediately before the search
    // trigger. `lg:hidden` removes it at the desktop breakpoint, where the
    // `head-navigation-end` copy below takes over, so exactly one GitHub icon
    // is visible at every viewport.
    "head-navigation-start": (
      <span className="flex lg:hidden">
        <GitHubLink />
      </span>
    ),
    // Desktop (>= lg): rendered by Zudoku's Header immediately before the theme
    // switch in the top-right group, next to search.
    "head-navigation-end": <GitHubLink />,
  },
  metadata: {
    title: "Cortex Docs",
    description: "Accountable institutional knowledge graph for agent swarms",
    favicon: "/favicon.svg",
    keywords: ["cortex", "MCP", "knowledge graph", "provenance", "agents"],
  },
  theme: {
    light: {
      primary: "#e88e38",
      primaryForeground: "#0a0a0a",
      accent: "#fdf6ea",
      accentForeground: "#0a0a0a",
      ring: "#e88e38",
      radius: "0.5rem",
    },
    dark: {
      primary: "#e88e38",
      primaryForeground: "#0a0a0a",
      background: "#0a0a0a",
      card: "#0f0f0f",
      border: "#262626",
      accent: "#291c0d",
      accentForeground: "#fac56d",
      ring: "#e88e38",
      radius: "0.5rem",
    },
    fonts: {
      sans: "Geist",
      mono: "Geist Mono",
    },
    // Below `md` Zudoku's header search trigger still reserves `pr-14` (56px) for
    // the ⌘K/CTRL+K hint, but that hint is `hidden md:flex`, so on a phone the
    // gutter is dead space. Reclaiming it is what lets the mobile row fit the
    // logo, the GitHub icon, the search trigger and the menu button on one line
    // at 375px without the icon box touching the search border. From `md` up the
    // hint is back, so the reserved padding stays.
    customCss: `
:root {
  --cortex-primary: #e88e38;
  --cortex-secondary: #fac56d;
}
.dark .prose a:hover,
.dark main a:hover {
  color: var(--cortex-secondary);
}
.dark .prose :not(pre) > code {
  color: var(--cortex-secondary);
}
.dark ::selection {
  background: var(--cortex-primary);
  color: #0a0a0a;
}
@media (max-width: 767px) {
  header button[class*="pr-14"] {
    padding-right: 0.75rem;
  }
}
`,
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
      title: "Cortex",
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
        "/why-cortex",
        "/quickstart",
        "/installation",
        "/harness-wiring",
        "/v1-vs-v2",
      ],
    },
    {
      type: "link",
      to: "/changelog",
      label: "Changelog",
      icon: "history",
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
      label: "Benchmarks",
      icon: "bar-chart-3",
      items: [
        "/benchmarks/overview",
        "/benchmarks/external",
        "/benchmarks/authored",
        "/benchmarks/accountability",
        "/benchmarks/operations",
        "/benchmarks/release-comparisons",
        "/benchmarks/known-limitations",
        "/benchmarks/reproduce",
        "/benchmarks/independent-reproductions",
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
