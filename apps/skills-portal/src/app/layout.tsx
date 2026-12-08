import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Cortex Skills — Institutional Memory Skills for AI Agents",
  description:
    "Markdown skill files that teach AI agents to record, recall, assert, and correct institutional knowledge on Cortex v2. Fetch via HTTP — one skill per harness or capability, with signed evidence, standing, and honest abstention.",
  metadataBase: new URL("https://cortexskills.org"),
  alternates: {
    canonical: "/",
  },
  openGraph: {
    title: "Cortex Skills — Institutional Memory Skills for AI Agents",
    description:
      "Skill files for Cortex v2: accountable memory for agent swarms and human teams. Evidence-first recall, signed records, cascading correction, and exact installs for Pi, Hermes, OpenClaw, OpenCode, and Claude Code.",
    url: "https://cortexskills.org",
    siteName: "Cortex Skills",
    type: "website",
    locale: "en_US",
    images: [
      {
        url: "/og.png",
        width: 1200,
        height: 630,
        alt: "Cortex Skills",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Cortex Skills — Institutional Memory Skills for AI Agents",
    description:
      "Markdown skill files that teach agents to build on Cortex v2 — accountable institutional memory for swarms and teams.",
    images: ["/og.png"],
  },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/favicon.svg", type: "image/svg+xml" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  robots: {
    index: true,
    follow: true,
  },
  keywords: [
    "cortex",
    "institutional knowledge graph",
    "agent memory",
    "AI agents",
    "skill files",
    "MCP",
    "Model Context Protocol",
    "evidence",
    "provenance",
    "agent swarm",
    "knowledge graph",
    "hybrid search",
    "Pi SDK",
    "Hermes",
    "OpenClaw",
    "OpenCode",
    "Claude Code",
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
