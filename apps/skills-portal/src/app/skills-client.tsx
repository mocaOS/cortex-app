"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { categories, catalogueMeta, skillsInCategory } from "@/data/skills";
import {
  AGENT_SETUP_CONFIRMATION,
  AGENT_SETUP_COPY_ERROR,
  AGENT_SETUP_HINT,
  AGENT_SETUP_PROMPT,
  copyTextToClipboard,
} from "@/lib/agent-prompt";
import { renderMarkdown } from "@/lib/markdown";

type OpenSkill = { slug: string; title: string } | null;
type CopyStatus = "idle" | "copied" | "error";

const CONFIRMATION_MS = 4_000;
const ERROR_MS = 10_000;
const URL_FLASH_MS = 1_600;

/**
 * The single above-the-fold action: copy the ready-to-paste setup prompt.
 *
 * Nothing else competes with it — the whole catalogue lives behind the
 * "Browse skill files" disclosure further down the page.
 */
export function HeroCopy() {
  const [status, setStatus] = useState<CopyStatus>("idle");
  const resetTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    };
  }, []);

  const copyPrompt = async () => {
    const copied = await copyTextToClipboard(AGENT_SETUP_PROMPT);
    setStatus(copied ? "copied" : "error");

    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(
      () => setStatus("idle"),
      copied ? CONFIRMATION_MS : ERROR_MS,
    );
  };

  return (
    <div className="hero-actions">
      <button
        type="button"
        className="hero-cta"
        data-state={status}
        onClick={() => {
          void copyPrompt();
        }}
      >
        {status === "copied" ? (
          <>
            <span className="hero-cta-check" aria-hidden="true">
              ✓
            </span>
            Copied to clipboard
          </>
        ) : (
          "Copy agent setup prompt"
        )}
      </button>

      <p className="hero-status" role="status" aria-live="polite" data-state={status}>
        {status === "copied"
          ? AGENT_SETUP_CONFIRMATION
          : status === "error"
            ? AGENT_SETUP_COPY_ERROR
            : AGENT_SETUP_HINT}
      </p>

      {status === "error" && <code className="hero-fallback-prompt">{AGENT_SETUP_PROMPT}</code>}
    </div>
  );
}

/** The skill-file catalogue, collapsed so a human only sees the hero first. */
export function SkillsClient() {
  const [open, setOpen] = useState<OpenSkill>(null);
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const flash = (key: string) => {
    setCopied(key);
    window.setTimeout(() => setCopied(null), URL_FLASH_MS);
  };

  const copyUrl = async (slug: string | null, event?: React.MouseEvent) => {
    event?.stopPropagation();
    const url = slug
      ? `https://cortexskills.org/${slug}/SKILL.md`
      : "https://cortexskills.org/SKILL.md";
    const copiedOk = await copyTextToClipboard(url);
    flash(copiedOk ? (slug ?? "__root__") : `__failed__:${slug ?? "__root__"}`);
  };

  const copyLabel = (slug: string | null, url: string) => {
    const key = slug ?? "__root__";
    if (copied === key) return "copied";
    if (copied === `__failed__:${key}`) return "copy failed";
    return url;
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
      <details className="catalogue">
        <summary className="catalogue-summary">
          <span className="catalogue-title">
            <span className="catalogue-marker" aria-hidden="true">
              +
            </span>
            Browse skill files
          </span>
          <span className="catalogue-meta">
            ({catalogueMeta.active} active · /SKILL.md · /index.json)
          </span>
        </summary>

        <div className="catalogue-body">
          <div className="catalogue-entry">
            <button className="ghost-button" onClick={() => openSkill("", "Root skill")}>
              read /SKILL.md
            </button>
            <button className="copy-button" onClick={(event) => copyUrl(null, event)}>
              {copyLabel(null, "copy /SKILL.md URL")}
            </button>
            <a
              className="catalogue-link"
              href="/index.json"
              target="_blank"
              rel="noopener noreferrer"
            >
              /index.json
            </a>
          </div>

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
                          {copyLabel(
                            skill.slug,
                            `cortexskills.org/${skill.slug}/SKILL.md`,
                          )}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      </details>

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
