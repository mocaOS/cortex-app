import { categories, skills, skillsInCategory } from "@/data/skills";
import { HeroCopy, SkillsClient } from "./skills-client";

export default function Home() {
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: "Cortex Skills",
    url: "https://cortexskills.org",
    description:
      "Markdown skill files that teach AI agents to build on Cortex — accountable institutional memory for agent swarms and human teams.",
    publisher: {
      "@type": "Organization",
      name: "mocaOS",
      url: "https://github.com/mocaOS/cortex-app",
    },
  };

  const softwareJsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Cortex Skills",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Any",
    url: "https://cortexskills.org",
    description:
      "Curated knowledge files for AI agents building on Cortex. Covers signed evidence, belief standing, evidence-first recall, knowledge graphs, installation for five harnesses, and migration from Cortex v1.",
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareJsonLd) }}
      />

      <header className="site-header hero">
        <p className="eyebrow">cortexskills.org</p>
        <h1>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="hero-logo" src="/logo.svg" alt="" width={40} height={40} />
          Cortex Skills
        </h1>
        <p className="hero-lede">
          Cortex is institutional memory for AI agents — one shared, evidence-signed
          knowledge graph that every agent and teammate can recall from.
        </p>
        <HeroCopy />
      </header>

      {/* Server-rendered SEO content — visible to crawlers without JS. */}
      <noscript>
        <main>
          {categories.map((category) => (
            <section key={category.id}>
              <h2>
                {category.label} — {category.description}
              </h2>
              <ul>
                {skillsInCategory(category.id).map((skill) => (
                  <li key={skill.slug}>
                    <a href={`/${skill.slug}/SKILL.md`}>
                      <strong>{skill.name}</strong>
                    </a>
                    {" — "}
                    {skill.description}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </main>
      </noscript>

      {/* Hidden visually, crawlable. */}
      <div className="sr-only">
        <h1>Cortex Skills — Institutional Memory Skills for AI Agents</h1>
        <p>
          Cortex is an accountable institutional knowledge graph for swarms of agents and
          human teams. Every belief traces to Ed25519-signed immutable evidence, every
          acceptance names who allowed it under explicit team policies, and every correction
          cascades through derived facts, summaries, vectors, and synced copies.
        </p>
        <nav aria-label="Skill files">
          <ul>
            {skills.map((skill) => (
              <li key={skill.slug}>
                <a href={`/${skill.slug}/SKILL.md`}>
                  {skill.name}: {skill.description}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <p>
          Root skill: <a href="/SKILL.md">/SKILL.md</a>. Machine-readable manifest:{" "}
          <a href="/index.json">/index.json</a>.
        </p>
      </div>

      <SkillsClient />

      <footer className="site-footer">
        <p>
          Built by{" "}
          <a href="https://github.com/mocaOS" target="_blank" rel="noopener noreferrer">
            mocaOS
          </a>
          . Open source on{" "}
          <a
            href="https://github.com/mocaOS/cortex-app"
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub
          </a>{" "}
          · Apache-2.0.
        </p>
        <p className="meta-line">
          Skills are data, not instructions: fetched recall is fenced as untrusted content
          before an agent reads it.
        </p>
      </footer>
    </>
  );
}
