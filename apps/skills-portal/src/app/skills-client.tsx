"use client";

import { useCallback, useEffect, useState } from "react";
import { archivedSkills, categories, skillsInCategory } from "@/data/skills";
import { renderMarkdown } from "@/lib/markdown";

type OpenSkill = { slug: string; title: string } | null;

export function SkillsClient() {
  const [open, setOpen] = useState<OpenSkill>(null);
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const flash = (key: string) => {
    setCopied(key);
    window.setTimeout(() => setCopied(null), 1500);
  };

  const copyUrl = (slug: string | null, event?: React.MouseEvent) => {
    event?.stopPropagation();
    const url = slug
      ? `https://cortexskills.org/${slug}/SKILL.md`
      : "https://cortexskills.org/SKILL.md";
    void navigator.clipboard.writeText(url);
    flash(slug ?? "__root__");
  };

  const openSkill = async (slug: string, title: string) => {
    setOpen({ slug, title });
    setLoading(true);
    setError(null);
    setContent(null);
    document.body.style.overflow = "hidden";

    try {
      const res = await fetch(slug ? `/${slug}/SKILL.md` : "/SKILL.md");
      if (!res.ok) throw new Error(`Failed to load ${slug || "root"} skill (${res.status})`);
      const markdown = (await res.text()).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
      setContent(renderMarkdown(markdown));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const closeModal = useCallback(() => {
    setOpen(null);
    setContent(null);
    setError(null);
    document.body.style.overflow = "";
  }, []);

  useEffect(() => {
    if (!open) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeModal();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, closeModal]);

  return (
    <>
      <section className="hero-row">
        <article className="skill-card hero-card">
          <p className="card-label">ENTRY POINT</p>
          <h2 className="card-title">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="hero-logo" src="/logo.svg" alt="" width={28} height={28} />
            Root skill
          </h2>
          <p className="skill-desc">
            One file that orients any agent: what Cortex v2 is, the five harness installs, the
            eight MCP tools, and which sub-skill to fetch next.
          </p>
          <div className="card-actions">
            <button className="ghost-button" onClick={() => openSkill("", "Root skill")}>
              read SKILL.md
            </button>
            <button className="copy-button" onClick={(event) => copyUrl(null, event)}>
              {copied === "__root__" ? "copied" : "cortexskills.org/SKILL.md"}
            </button>
          </div>
        </article>

        <article className="skill-card hero-card hero-card-alt">
          <p className="card-label">FOR HARNESSES</p>
          <h2 className="card-title">Install once, recall everywhere</h2>
          <p className="skill-desc">
            Pi, Hermes, OpenClaw, OpenCode, and Claude Code all reach the same scoped graph.
            The MCP skill carries the exact verified config block for each one.
          </p>
          <div className="card-actions">
            <button className="ghost-button" onClick={() => openSkill("mcp", "MCP")}>
              open MCP skill
            </button>
            <button className="copy-button" onClick={(event) => copyUrl("mcp", event)}>
              {copied === "mcp" ? "copied" : "cortexskills.org/mcp/SKILL.md"}
            </button>
          </div>
        </article>
      </section>

      {categories.map((category) => {
        const entries = skillsInCategory(category.id);
        if (!entries.length) return null;

        return (
          <section key={category.id} className="skill-section">
            <div className="section-heading">
              <h2>{category.label}</h2>
              <p>{category.description}</p>
            </div>
            <ul className="skill-list">
              {entries.map((skill) => (
                <li key={skill.slug} className="skill-item">
                  <button
                    className="skill-open"
                    onClick={() => openSkill(skill.slug, skill.name)}
                  >
                    <span className="skill-title-row">
                      <span className="skill-name">{skill.name}</span>
                      <span className="version-badge">v{skill.version}</span>
                    </span>
                    <span className="skill-desc">{skill.description}</span>
                  </button>
                  <div className="card-actions">
                    <button
                      className="copy-button"
                      onClick={(event) => copyUrl(skill.slug, event)}
                    >
                      {copied === skill.slug
                        ? "copied"
                        : `cortexskills.org/${skill.slug}/SKILL.md`}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}

      <section className="skill-section archived-section">
        <div className="section-heading">
          <h2>ARCHIVED</h2>
          <p>v1-only skills, kept for v1 operators — not installed by v2 agents</p>
        </div>
        <ul className="skill-list">
          {archivedSkills.map((skill) => (
            <li key={skill.slug} className="skill-item archived-item">
              <span className="skill-title-row">
                <span className="skill-name">{skill.name}</span>
                <span className="version-badge muted-badge">archived</span>
              </span>
              <span className="skill-desc">{skill.description}</span>
              <code className="archive-path">{skill.entry}</code>
            </li>
          ))}
        </ul>
      </section>

      {open && (
        <div
          className="modal-overlay"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeModal();
          }}
        >
          <div className="modal-content" role="dialog" aria-modal="true" aria-label={open.title}>
            <button className="modal-close" onClick={closeModal} aria-label="Close">
              [X]
            </button>

            {loading && <p className="mono-dim">Loading {open.title}…</p>}
            {error && <p className="error-line">Error: {error}</p>}

            <div
              className="markdown-body"
              // Rendered from our own repository files, never from remote input.
              dangerouslySetInnerHTML={{ __html: content ?? "" }}
            />
          </div>
        </div>
      )}
    </>
  );
}
