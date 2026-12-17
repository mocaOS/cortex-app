/**
 * Cortex Inspector stylesheet — calm monochrome with Cortex brand colors
 * (primary #E88E38, secondary #FAC56D).
 *
 * No external dependencies: the Google Fonts link is optional progressive
 * enhancement and every stack falls back to a system font first.
 */

export const INSPECTOR_CSS = `
:root {
  --bg: #0c0c0d;
  --surface: #131315;
  --surface-2: #19191c;
  --ink: #f4f4f5;
  --ink-dim: #a1a1aa;
  --muted: #71717a;
  --line: #232327;
  --line-strong: #323238;
  --accent: #e88e38;
  --accent-secondary: #fac56d;
  --accent-hover: #fac56d;
  --accent-ink: #09090b;
  --danger: #ef4444;
  --radius: 10px;
  --radius-sm: 6px;
  --topbar-h: 58px;
  --shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
  --sans: Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html { background: var(--bg); color-scheme: dark; }
body {
  margin: 0;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 15px;
  line-height: 1.55;
  letter-spacing: -0.005em;
  -webkit-font-smoothing: antialiased;
}
a { color: var(--accent); text-decoration: none; transition: color 140ms ease; }
a:hover, a:focus-visible { color: var(--accent-secondary); text-decoration: underline; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.skip-link {
  position: absolute; left: 16px; top: -60px; z-index: 60;
  background: var(--accent); color: var(--accent-ink);
  padding: 8px 14px; border-radius: var(--radius-sm);
  font-size: 13px; font-weight: 600;
}
.skip-link:focus { top: 14px; }

/* ---------- header ---------- */
/* One flex row: brand, nav, compact counters, side controls. Everything is
   nowrap and shrink-proof so the bar never stacks into narrow columns. */
.topbar {
  position: sticky; top: 0; z-index: 30;
  display: flex; flex-wrap: wrap; align-items: center;
  gap: 6px 10px; min-height: var(--topbar-h);
  padding: 6px clamp(14px, 2vw, 24px);
  border-bottom: 1px solid var(--line);
  background: rgba(12, 12, 13, 0.88);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
}
.brand { display: flex; align-items: center; flex: 0 0 auto; min-width: 0; }
.brand__logo { display: block; height: 24px; width: auto; max-width: 100%; }
.nav {
  flex: 0 0 auto;
  display: flex; align-items: center; gap: 2px;
  padding: 3px; border: 1px solid var(--line);
  border-radius: 9999px; background: var(--surface);
  max-width: 100%; overflow-x: auto; white-space: nowrap;
}
.nav__item {
  appearance: none; border: 0; background: transparent;
  color: var(--ink-dim); font: 500 13px/1 var(--sans);
  padding: 7px 12px; border-radius: 9999px; cursor: pointer;
  white-space: nowrap;
  transition: color 140ms ease, background 140ms ease;
}
.nav__item:hover { color: var(--ink); background: var(--surface-2); }
.nav__item[aria-selected="true"] { background: var(--accent); color: var(--accent-ink); }
.nav__advanced {
  appearance: none; background: transparent; border: 1px solid var(--line);
  color: var(--ink-dim); font: 500 12px/1 var(--sans);
  padding: 6px 10px; border-radius: 9999px; cursor: pointer;
  white-space: nowrap; transition: color 140ms ease, border-color 140ms ease;
}
.nav__advanced:hover { color: var(--ink); border-color: var(--line-strong); }
.nav__advanced[aria-selected="true"] { color: var(--ink); border-color: var(--line-strong); background: var(--surface-2); }
.topbar__side {
  display: flex; flex-wrap: nowrap; align-items: center;
  gap: 8px; margin-left: auto; min-width: 0;
  white-space: nowrap; justify-content: flex-end;
}

/* ---------- compact topbar graph stats + More popover ---------- */
.topbar-stats {
  position: relative; flex: 0 0 auto;
  display: flex; flex-wrap: nowrap; flex-shrink: 0;
  align-items: center; gap: 6px; min-width: 0;
  white-space: nowrap;
}
.stat-compact {
  display: inline-flex; align-items: baseline; gap: 4px;
  padding: 4px 8px; border: 1px solid var(--line);
  border-radius: 9999px; background: var(--surface);
  white-space: nowrap; min-width: 0; font-size: 11.5px;
}
.stat-compact .stat__label {
  font-size: 9.5px; font-weight: 500; letter-spacing: 0.05em;
  text-transform: uppercase; color: var(--muted);
}
.stat-compact .stat__value {
  margin: 0; font-size: 11.5px; font-weight: 600; letter-spacing: -0.01em;
  color: var(--ink); font-variant-numeric: tabular-nums;
}
.stats-more {
  appearance: none; border: 1px solid var(--line); background: var(--surface);
  color: var(--ink-dim); cursor: pointer; white-space: nowrap;
  font: 500 11px/1 var(--sans); padding: 5px 9px; border-radius: 9999px;
  transition: color 140ms ease, border-color 140ms ease;
}
.stats-more:hover { color: var(--ink); border-color: var(--line-strong); }
.stats-more[aria-expanded="true"] { color: var(--ink); border-color: var(--line-strong); background: var(--surface-2); }
.stats-popover {
  position: absolute; top: calc(100% + 8px); left: 0; z-index: 45;
  width: min(430px, calc(100vw - 32px));
  display: flex; flex-direction: column; gap: 12px;
  padding: 14px; border: 1px solid var(--line-strong);
  border-radius: var(--radius); background: var(--surface);
  box-shadow: var(--shadow);
}
.stats-popover__grid {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1px; background: var(--line);
  border: 1px solid var(--line); border-radius: var(--radius-sm); overflow: hidden;
}
.stats-popover .stat { background: var(--surface); padding: 9px 11px; }
.stats-popover .stat__label { font-size: 10px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }
.stats-popover .stat__value {
  margin-top: 2px; font-size: 15px; font-weight: 600; letter-spacing: -0.015em;
  color: var(--ink); font-variant-numeric: tabular-nums; word-break: break-word;
}
.stats-popover__tier { display: flex; flex-direction: column; gap: 4px; border-top: 1px solid var(--line); padding-top: 12px; }
.stats-popover__tier .eyebrow { margin: 0; }
.stats-popover__tier p { margin: 0; }
.stats-popover__tier .btn { align-self: flex-start; margin-top: 6px; }
.scope-select {
  appearance: none; max-width: 180px; min-width: 118px;
  border: 1px solid var(--line-strong); border-radius: var(--radius-sm);
  background: var(--surface-2); color: var(--ink);
  font: 500 12px/1.2 var(--sans); padding: 7px 24px 7px 9px;
  background-image: linear-gradient(45deg, transparent 50%, var(--muted) 50%),
    linear-gradient(135deg, var(--muted) 50%, transparent 50%);
  background-position: calc(100% - 13px) 52%, calc(100% - 9px) 52%;
  background-size: 4px 4px, 4px 4px;
  background-repeat: no-repeat;
}
.scope-select:hover { border-color: var(--muted); }
.status {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 10px; border: 1px solid var(--line);
  border-radius: 9999px; background: var(--surface);
  font-size: 11.5px; font-weight: 500; color: var(--muted);
  white-space: nowrap; flex: 0 1 auto; min-width: 0;
  max-width: 100%; overflow: hidden; text-overflow: ellipsis;
}
/* A long "CONNECTED · version · driver" label must compress instead of
   pushing the topbar onto a second row. */
#status-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.status__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); flex: none; }
.status[data-state="online"] { color: var(--ink-dim); border-color: var(--line-strong); }
.status[data-state="online"] .status__dot { background: var(--ink-dim); }
.status[data-state="offline"] { color: #fca5a5; border-color: rgba(239, 68, 68, 0.4); }
.status[data-state="offline"] .status__dot { background: var(--danger); }
.status[data-state="busy"] .status__dot { background: var(--accent); animation: pulse 1s infinite; }
.status[data-state="busy"] { color: var(--ink-dim); }

/* ---------- stack lights + enrichment drawer ---------- */
.stack-lights {
  appearance: none; display: inline-flex; align-items: center; gap: 8px;
  padding: 5px 9px; border: 1px solid var(--line); border-radius: 9999px;
  background: var(--surface); color: var(--muted); cursor: pointer;
  font: 500 10.5px/1 var(--sans); white-space: nowrap;
  transition: border-color 140ms ease, color 140ms ease;
}
.stack-lights:hover { border-color: var(--line-strong); color: var(--ink-dim); }
.stack-lights[aria-expanded="true"] { border-color: var(--line-strong); color: var(--ink-dim); background: var(--surface-2); }
.light { display: inline-flex; align-items: center; gap: 5px; color: var(--muted); }
.light__dot {
  width: 6px; height: 6px; border-radius: 50%; flex: none;
  background: #52525b; transition: background 160ms ease;
}
.light[data-active="true"] { color: var(--ink-dim); }
.light[data-active="true"] .light__dot { background: #22c55e; }
.light__label { letter-spacing: 0.01em; }
.light__tag {
  font-family: var(--mono); font-size: 10px; letter-spacing: 0.02em;
  text-transform: uppercase; color: var(--muted);
}
/* The vision row carries a model id or an off-reason: keep it one short line. */
.light__tag--vision { max-width: 18ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stack-drawer {
  width: 100%; max-width: 1440px; margin: 0 auto;
  padding: 12px clamp(16px, 3vw, 32px) 0;
}
.stack-drawer__inner {
  display: flex; flex-wrap: wrap; gap: 10px 20px;
  align-items: center; justify-content: space-between;
  padding: 12px 16px; border: 1px solid var(--line);
  border-radius: var(--radius); background: var(--surface);
}
.stack-drawer__head { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.stack-drawer__head .eyebrow { margin: 0; }
.stack-drawer__title { margin: 0; font-size: 13px; font-weight: 500; color: var(--ink); }
.stack-drawer__actions { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; }
.stack-drawer__models {
  margin: 0; min-width: 0; flex: 1 1 260px;
  font-family: var(--mono); font-size: 11.5px; color: var(--muted);
  word-break: break-word;
}
.stack-action { display: inline-flex; align-items: center; gap: 6px; }
.stack-action__label { font-size: 11.5px; color: var(--muted); letter-spacing: 0.02em; }
.input--concurrency { width: 62px; padding: 6px 8px; font-size: 12px; text-align: center; }
.stack-drawer__status { margin: 0; flex: 1 1 100%; min-height: 1em; }

/* ---------- buttons ---------- */
.btn {
  appearance: none;
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  border: 1px solid var(--line-strong); border-radius: var(--radius-sm);
  background: var(--surface-2); color: var(--ink);
  font: 500 13px/1.1 var(--sans); padding: 9px 14px;
  cursor: pointer; white-space: nowrap;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
}
.btn:hover:not(:disabled) { border-color: var(--muted); background: #1f1f23; }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn--accent { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
.btn--accent:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn--danger { background: transparent; border-color: rgba(239, 68, 68, 0.45); color: #fca5a5; }
.btn--danger:hover:not(:disabled) { background: rgba(239, 68, 68, 0.12); border-color: var(--danger); color: #fecaca; }
.btn--ghost { background: transparent; border-color: var(--line); color: var(--ink-dim); }
.btn--ghost:hover:not(:disabled) { background: var(--surface-2); color: var(--ink); }
.btn--small { padding: 6px 10px; font-size: 12px; }
.btn--sm { padding: 5px 9px; font-size: 11.5px; }

/* ---------- form controls ---------- */
.field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.field__label { font-size: 11.5px; font-weight: 500; color: var(--muted); letter-spacing: 0.02em; }
.field--inline { flex-direction: row; align-items: center; gap: 8px; }
.input {
  appearance: none; min-width: 0; width: 100%;
  border: 1px solid var(--line-strong); border-radius: var(--radius-sm);
  background: var(--surface-2); color: var(--ink);
  font-family: var(--sans); font-size: 14px; padding: 9px 11px;
  transition: border-color 140ms ease;
}
.input::placeholder { color: var(--muted); }
.input:hover { border-color: var(--muted); }
.input:focus { border-color: var(--accent); outline: 1px solid var(--accent); outline-offset: 0; }
.input--mono { font-family: var(--mono); font-size: 12.5px; letter-spacing: 0; }
textarea.input { resize: vertical; min-height: 84px; line-height: 1.5; }
select.input {
  appearance: none; cursor: pointer;
  padding-right: 28px;
  background-image: linear-gradient(45deg, transparent 50%, var(--muted) 50%),
    linear-gradient(135deg, var(--muted) 50%, transparent 50%);
  background-position: calc(100% - 15px) 52%, calc(100% - 11px) 52%;
  background-size: 4px 4px, 4px 4px;
  background-repeat: no-repeat;
}
.input--date { width: 11rem; }
.input--scope { width: clamp(160px, 18vw, 220px); }
.input--token { width: clamp(150px, 16vw, 210px); }

.switch {
  display: inline-flex; align-items: center; gap: 9px;
  font-size: 13px; color: var(--ink-dim); cursor: pointer;
  user-select: none; white-space: nowrap;
}
.switch input { position: absolute; opacity: 0; width: 0; height: 0; }
.switch__track {
  position: relative; width: 34px; height: 20px; flex: none;
  border-radius: 9999px; border: 1px solid var(--line-strong);
  background: var(--surface-2);
  transition: background 160ms ease, border-color 160ms ease;
}
.switch__track::after {
  content: ""; position: absolute; top: 2px; left: 2px;
  width: 14px; height: 14px; border-radius: 50%;
  background: var(--muted);
  transition: transform 160ms ease, background 160ms ease;
}
.switch input:checked + .switch__track { background: var(--accent); border-color: var(--accent); }
.switch input:checked + .switch__track::after { transform: translateX(14px); background: var(--accent-ink); }
.switch input:focus-visible + .switch__track { outline: 2px solid var(--accent); outline-offset: 2px; }
.switch input:disabled + .switch__track { opacity: 0.5; }
.switch--sm { font-size: 12.5px; }

/* ---------- layout ---------- */
.main {
  flex: 1; width: 100%; max-width: 1440px; margin: 0 auto;
  padding: 26px clamp(16px, 3vw, 32px) 56px;
}
.view { display: none; flex-direction: column; gap: 20px; }
.view.is-active { display: flex; animation: fade-in 180ms ease; }
.view__head { display: flex; flex-wrap: wrap; gap: 14px 24px; align-items: flex-end; justify-content: space-between; }
.view__title { margin: 0; font-size: clamp(1.35rem, 2.2vw, 1.75rem); font-weight: 600; letter-spacing: -0.025em; line-height: 1.15; }
.view__sub { margin: 6px 0 0; color: var(--ink-dim); font-size: 14px; max-width: 72ch; }
.toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; min-width: 0; }
.toolbar--center { align-items: center; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

/* ---------- panels ---------- */
.panel {
  border: 1px solid var(--line); border-radius: var(--radius);
  background: var(--surface); overflow: hidden;
}
.panel__head {
  display: flex; flex-wrap: wrap; gap: 8px 14px;
  align-items: center; justify-content: space-between;
  padding: 14px 18px; border-bottom: 1px solid var(--line);
}
.panel__title { margin: 0; font-size: 14.5px; font-weight: 600; letter-spacing: -0.01em; color: var(--ink); }
.panel__body { padding: 18px; }
.panel__foot { padding: 14px 18px; border-top: 1px solid var(--line); }
.panel-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 18px; align-items: start; }
.card-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 18px; align-items: start; }

/* ---------- documents ---------- */
.docs-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; align-items: start; }
.docs-grid .panel { height: 100%; display: flex; flex-direction: column; }
.docs-grid .panel__body { display: flex; flex-direction: column; gap: 14px; flex: 1; }

/* Library-first Documents view: the add-source forms live behind one compact
   strip + a collapsible tabbed panel so the document table owns the fold. */
.docs-sources-strip { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.source-chip {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 12px; border-radius: 9999px;
  border: 1px solid var(--line-strong); background: var(--surface);
  color: var(--ink-dim); font: 500 12px/1 var(--sans); cursor: pointer;
  transition: color 140ms ease, border-color 140ms ease, background 140ms ease;
}
.source-chip:hover, .source-chip:focus-visible {
  color: var(--ink); border-color: var(--accent); background: rgba(232, 142, 56, 0.08);
}
.source-chip span { color: var(--ink); font-variant-numeric: tabular-nums; }
.docs-sources-panel { display: flex; flex-direction: column; overflow: hidden; }
.docs-sources-panel[hidden] { display: none; }
.docs-sources-panel__head {
  display: flex; flex-wrap: wrap; gap: 8px 12px;
  align-items: center; justify-content: space-between;
  padding: 6px 12px 0; border-bottom: 1px solid var(--line);
}
.docs-source-tabs { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.docs-source-tab {
  appearance: none; border: 0; background: transparent;
  padding: 9px 12px; margin-bottom: -1px;
  border-bottom: 2px solid transparent;
  color: var(--muted); font: 500 12.5px/1 var(--sans); cursor: pointer;
  transition: color 140ms ease, border-color 140ms ease;
}
.docs-source-tab:hover { color: var(--ink); }
.docs-source-tab[aria-selected="true"] { color: var(--ink); border-bottom-color: var(--accent); }
.docs-source-pane[hidden] { display: none; }
.docs-source-pane > .panel { border: 0; border-radius: 0; background: transparent; }
.dropzone {
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 28px 18px; text-align: center;
  border: 1.5px dashed var(--line-strong); border-radius: var(--radius);
  background: var(--bg); cursor: pointer;
  transition: border-color 140ms ease, background 140ms ease;
}
.dropzone:hover, .dropzone.is-over { border-color: var(--accent); background: rgba(232, 142, 56, 0.06); }
.dropzone:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.dropzone__title { margin: 0; font-size: 14px; font-weight: 600; color: var(--ink); }
.dropzone__summary { margin: 0; font-size: 12.5px; color: var(--muted); }
.progress {
  position: relative; height: 8px; width: 100%;
  border: 1px solid var(--line); border-radius: 9999px;
  background: var(--surface-2); overflow: hidden;
}
.progress__bar { display: block; height: 100%; width: 0; background: var(--accent); border-radius: 9999px; transition: width 240ms ease; }
.details { border-top: 1px solid var(--line); padding-top: 14px; margin-top: 2px; }
.details summary {
  display: flex; align-items: center; gap: 7px;
  cursor: pointer; list-style: none;
  font-size: 13px; font-weight: 500; color: var(--ink-dim);
}
.details summary::-webkit-details-marker { display: none; }
.details summary::before { content: "+"; display: inline-block; width: 14px; color: var(--muted); font-family: var(--mono); }
.details[open] summary::before { content: "−"; }
.details summary:hover { color: var(--ink); }
.details__body { display: flex; flex-direction: column; gap: 10px; padding-top: 12px; }
.gh-list { display: flex; flex-direction: column; gap: 8px; margin-top: 4px; }
.gh-row {
  display: flex; flex-wrap: wrap; gap: 8px 12px;
  align-items: center; justify-content: space-between;
  border: 1px solid var(--line); border-radius: var(--radius-sm);
  padding: 10px 12px; background: var(--surface-2); min-width: 0;
}
.gh-row__body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 200px; }
.gh-row__name { font-size: 13px; font-weight: 500; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gh-row__meta { font-size: 11.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gh-row__tags { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.gh-row .btn[data-active="true"] { border-color: var(--accent); color: var(--accent-hover); }
.badge--vendor, .badge--wiki { border-color: var(--line-strong); font-family: var(--mono); font-size: 10.5px; letter-spacing: 0.04em; }
.badge--vendor[data-vendor="github"] { color: var(--ink-dim); }
.badge--vendor[data-vendor="gitlab"] { color: var(--accent-secondary); border-color: rgba(232, 142, 56, 0.4); }
.badge--vendor[data-vendor="gitea"] { color: var(--ink-dim); border-style: dashed; }
.badge--wiki { color: var(--accent-hover); border-color: rgba(232, 142, 56, 0.45); background: rgba(232, 142, 56, 0.08); }
.scope-hint {
  margin: 0; padding: 9px 12px;
  border: 1px dashed var(--line-strong); border-radius: var(--radius-sm);
  background: var(--bg); color: var(--muted);
  font-size: 11.5px; line-height: 1.5;
}
.gh-browse-list { display: flex; flex-direction: column; gap: 6px; }
.gh-browse-list:empty { display: none; }
.gh-repo-option {
  display: flex; flex-wrap: wrap; gap: 6px 10px;
  align-items: center; justify-content: space-between;
  width: 100%; text-align: left; cursor: pointer;
  padding: 9px 12px; border: 1px solid var(--line);
  border-radius: var(--radius-sm); background: var(--surface-2);
  color: var(--ink-dim); font: 500 12.5px/1.3 var(--mono);
  transition: border-color 140ms ease, color 140ms ease;
}
.gh-repo-option:hover, .gh-repo-option:focus-visible { border-color: var(--accent); color: var(--ink); }
.notice {
  display: flex; flex-direction: column; gap: 5px;
  padding: 10px 12px; border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm); background: var(--surface-2);
  font-size: 12.5px; color: var(--ink-dim);
}
.notice[data-state="ok"] { border-color: rgba(34, 197, 94, 0.4); }
.notice[data-state="ok"] .notice__title { color: #86efac; }
.notice[data-state="pending"] { border-color: rgba(232, 142, 56, 0.45); color: var(--muted); }
.notice[data-state="error"], .notice--error { border-color: rgba(239, 68, 68, 0.4); }
.notice[data-state="error"] .notice__title, .notice__title { color: var(--ink); font-weight: 600; }
.notice--error .notice__title { color: #fca5a5; }
.notice__fix { margin: 0; color: var(--ink-dim); }
.notice__raw { border-top: 1px solid var(--line); padding-top: 8px; margin-top: 2px; }
.notice__pre {
  margin: 0; padding: 8px 10px; max-height: 220px; overflow: auto;
  border: 1px solid var(--line); border-radius: var(--radius-sm);
  background: var(--bg); color: var(--muted);
  font: 400 11px/1.5 var(--mono); white-space: pre-wrap; word-break: break-word;
}
.connectors-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 18px; align-items: start; }
.connector-form { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.connector-list { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.conn-fields { display: flex; flex-direction: column; gap: 12px; }
.coverage-banner {
  display: flex; flex-direction: column; gap: 10px;
  padding: 14px 16px; border: 1px solid var(--line);
  border-radius: var(--radius); background: var(--surface-2);
}
.coverage-banner[data-state="complete"] { border-color: rgba(34, 197, 94, 0.35); }
.coverage-banner[data-state="gaps"] { border-color: rgba(232, 142, 56, 0.4); }
.coverage-banner[data-state="running"] { border-color: rgba(232, 142, 56, 0.55); }
.coverage-banner__head {
  display: flex; flex-wrap: wrap; gap: 8px 14px;
  align-items: flex-start; justify-content: space-between;
}
.coverage-banner__head .eyebrow { margin: 0; }
.coverage-banner__title { margin: 2px 0 0; font-size: 13.5px; font-weight: 600; color: var(--ink); }
.coverage-banner__note { margin: 0; max-width: 84ch; }
.coverage-banner__percent {
  font-family: var(--mono); font-size: 12px; font-variant-numeric: tabular-nums;
  color: var(--muted); white-space: nowrap;
}
.coverage-banner__percent[data-state="complete"] { color: #86efac; }
.coverage-banner__percent[data-state="gaps"] { color: var(--accent-secondary); }
.coverage-banner__percent[data-state="running"] { color: var(--accent-hover); }
.coverage-banner__bar { height: 8px; }
.coverage-banner[data-state="complete"] .progress__bar { background: #22c55e; }
/* A running job is visibly alive from chunk 1: an orange shimmer on the fill
   even when the honest percentage is only 0.2%. */
.coverage-banner[data-state="running"] .progress__bar {
  background: linear-gradient(90deg, var(--accent), var(--accent-hover), var(--accent));
  background-size: 200% 100%;
  box-shadow: 0 0 8px rgba(232, 142, 56, 0.45);
  animation: progress-shimmer 1600ms linear infinite;
}
.coverage-banner__actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.coverage-banner__actions .small { min-height: 1em; }
/* Slim pipeline strip: 1–2 lines of status, live bar, contextual actions. */
.coverage-banner { padding: 12px 14px; gap: 8px; }
.coverage-banner__title { font-size: 13px; }
.coverage-banner__note {
  font-size: 11.5px; line-height: 1.5;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  overflow: hidden;
}
.coverage-banner__bar { height: 6px; }

/* ---------- tables & pills ---------- */
.table-wrap, #docs-table-host, #keys-list { overflow-x: auto; }
.data-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.data-table th {
  text-align: left; font-weight: 500; color: var(--muted);
  font-size: 11px; letter-spacing: 0.05em; text-transform: uppercase;
  padding: 10px 12px; border-bottom: 1px solid var(--line); white-space: nowrap;
}
.data-table td {
  padding: 11px 12px; border-bottom: 1px solid var(--line);
  color: var(--ink-dim); vertical-align: middle;
}
.data-table tr:last-child td { border-bottom: 0; }
.data-table tbody tr:hover { background: var(--surface-2); }
.doc-name { color: var(--ink); font-weight: 500; word-break: break-word; }
.badge {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 8px; border-radius: 9999px;
  border: 1px solid var(--line-strong); background: var(--surface-2);
  color: var(--ink-dim); font-size: 11px; font-weight: 500;
  white-space: nowrap;
}
.badge--source, .badge--status { color: var(--muted); }
.badge--type { background: transparent; border-style: dashed; color: var(--muted); }
.badge--hash { font-family: var(--mono); font-size: 10.5px; letter-spacing: 0; }
.badge[data-standing="accepted"] { color: var(--ink); border-color: var(--muted); }
.badge[data-standing="corroborated"] { color: var(--ink-dim); border-color: var(--line-strong); }
.badge[data-standing="proposed"] { border-style: dashed; }
.badge[data-standing="contested"] { color: var(--accent-secondary); border-color: rgba(232, 142, 56, 0.45); background: rgba(232, 142, 56, 0.1); }
.badge[data-standing="superseded"] { color: var(--muted); }
.badge[data-standing="retracted"] { color: #fca5a5; border-color: rgba(239, 68, 68, 0.4); text-decoration: line-through; }
.badge--tier { border-color: var(--line-strong); font-family: var(--mono); font-size: 10.5px; letter-spacing: 0.04em; }
.badge--tier[data-tier="tier_d"] { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
.badge--tier[data-tier="partial"] { color: var(--accent-secondary); border-color: rgba(232, 142, 56, 0.45); border-style: dashed; background: rgba(232, 142, 56, 0.1); }
.badge--tier[data-tier="embedded"] { color: var(--ink-dim); border-color: var(--line-strong); background: var(--surface-2); }
.badge--tier[data-tier="basic"] { color: var(--muted); border-style: dashed; background: transparent; }
.badge--tier[data-tier="unknown"] { color: var(--muted); border-style: dashed; background: transparent; }
/* Per-document image coverage: distinct from the tier pill on purpose. */
.badge--vision { font-family: var(--mono); font-size: 10.5px; letter-spacing: 0.04em; border-style: dashed; color: var(--muted); }
.badge--vision[data-vision="complete"] { color: var(--ink-dim); border-style: solid; border-color: var(--line-strong); }
.badge--vision[data-vision="pending"] { color: var(--accent-secondary); border-color: rgba(232, 142, 56, 0.45); background: rgba(232, 142, 56, 0.08); }

/* ---------- graph ---------- */
.stats-strip {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 1px; background: var(--line);
  border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden;
}
.stat { background: var(--surface); padding: 14px 16px; min-width: 0; }
.stat__label { font-size: 11px; font-weight: 500; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }
.stat__value { margin-top: 3px; font-size: 23px; font-weight: 600; letter-spacing: -0.02em; color: var(--ink); word-break: break-word; }
.search-wrap { position: relative; flex: 1 1 260px; max-width: 380px; min-width: 180px; }
.search-wrap .input { width: 100%; }
.search-dropdown {
  position: absolute; top: calc(100% + 6px); left: 0; right: 0; z-index: 25;
  padding: 4px; background: var(--surface);
  border: 1px solid var(--line-strong); border-radius: var(--radius);
  box-shadow: var(--shadow); max-height: 320px; overflow: auto;
}
.search-dropdown:empty { display: none; }
.search-item, .search-result, .search-hit {
  display: block; width: 100%; text-align: left;
  padding: 9px 10px; border: 0; border-radius: var(--radius-sm);
  background: transparent; color: var(--ink-dim);
  font: 400 13px/1.4 var(--sans); cursor: pointer;
}
.search-item:hover, .search-result:hover, .search-hit:hover,
.search-item.is-active, .search-result.is-active, .search-hit.is-active { background: var(--surface-2); color: var(--ink); }
.graph-shell {
  display: grid; grid-template-columns: minmax(0, 1fr) 340px;
  gap: 14px; min-height: min(64vh, 720px);
}
.canvas-wrap {
  position: relative; min-height: 460px; overflow: hidden;
  border: 1px solid var(--line); border-radius: var(--radius);
  background: radial-gradient(circle at 50% 45%, #121214 0%, var(--bg) 72%);
}
#graph-canvas { display: block; width: 100%; height: 100%; cursor: grab; touch-action: none; }

/* Floating graph HUD: the graph flows edge-to-edge underneath. */
.graph-hud {
  position: absolute; top: 14px; left: 16px; right: 16px; z-index: 10;
  display: flex; flex-wrap: wrap; gap: 8px 12px;
  align-items: flex-start; justify-content: space-between;
  pointer-events: none;
}
.graph-hud__group {
  display: flex; flex-wrap: wrap; gap: 8px 10px; align-items: center;
  pointer-events: auto; padding: 8px 10px;
  border: 1px solid var(--line-strong); border-radius: 9999px;
  background: rgba(12, 12, 13, 0.82);
  backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
  min-width: 0;
}
.graph-hud__group--main { border-radius: var(--radius); }
.graph-hud__group--tier { border-radius: 9999px; padding: 6px 10px; }
.graph-hud .search-wrap { flex: 1 1 200px; max-width: 320px; min-width: 150px; }
.graph-hud .field--inline .field__label { font-size: 10.5px; }
.graph-hud .btn { padding: 7px 11px; font-size: 12px; }
.tier-pill {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 9px; border-radius: 9999px;
  border: 1px solid var(--line); background: var(--surface);
  color: var(--muted); font: 500 11px/1 var(--sans); white-space: nowrap;
}
.tier-pill::before {
  content: ""; width: 6px; height: 6px; border-radius: 50%;
  background: #52525b; flex: none;
}
.tier-pill[data-state="complete"] { color: var(--ink-dim); border-color: rgba(34, 197, 94, 0.4); }
.tier-pill[data-state="complete"]::before { background: #22c55e; }
.tier-pill[data-state="gaps"] { color: var(--accent-secondary); border-color: rgba(232, 142, 56, 0.45); background: rgba(232, 142, 56, 0.1); }
.tier-pill[data-state="gaps"]::before { background: var(--accent); }

/* Live activity strip under the HUD: a rebuild is never silent again. The
   track is determinate (real %) for reembed/enrich and indeterminate for the
   variable-length graph rebuild. */
.graph-activity {
  position: absolute; top: 64px; left: 16px; right: 16px; z-index: 9;
  display: flex; align-items: center; gap: 10px;
  padding: 7px 12px; border-radius: 9999px;
  border: 1px solid rgba(232, 142, 56, 0.4);
  background: rgba(12, 12, 13, 0.9);
  backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
  color: var(--ink-dim); font-size: 12px; pointer-events: none;
}
.graph-activity[hidden] { display: none; }
.graph-activity__spinner {
  flex: none; width: 13px; height: 13px; border-radius: 50%;
  border: 2px solid rgba(232, 142, 56, 0.25); border-top-color: var(--accent);
  animation: spin 780ms linear infinite;
}
.graph-activity__label {
  flex: 1 1 auto; min-width: 0; color: var(--ink);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.graph-activity__track {
  flex: 0 0 clamp(80px, 20vw, 220px); height: 5px;
  border: 1px solid var(--line); border-radius: 9999px;
  background: var(--surface-2); overflow: hidden;
}
/* The strip is pointer-transparent so it never steals canvas drags; the Stop
   control re-enables pointer events for itself only. */
.graph-activity__stop { flex: none; pointer-events: auto; }
.graph-activity__fill {
  display: block; height: 100%; width: 0; border-radius: 9999px;
  background: var(--accent); transition: width 240ms ease;
}
.graph-activity[data-mode="indeterminate"] .graph-activity__fill {
  width: 40%; animation: graph-activity-sweep 1200ms ease-in-out infinite;
}
.graph-activity[data-state="running"] .graph-activity__fill {
  background: linear-gradient(90deg, var(--accent), var(--accent-hover), var(--accent));
  background-size: 200% 100%;
  box-shadow: 0 0 6px rgba(232, 142, 56, 0.5);
  animation: progress-shimmer 1600ms linear infinite;
}
@keyframes progress-shimmer {
  from { background-position: 0% 50%; }
  to { background-position: 200% 50%; }
}
@keyframes graph-activity-sweep {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(260%); }
}

/* Prominent empty-graph call to action. */
.graph-empty-cta {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
  z-index: 8; width: min(460px, calc(100vw - 48px));
  display: flex; flex-direction: column; gap: 10px; align-items: flex-start;
  padding: 22px; border: 1px solid var(--line-strong);
  border-radius: var(--radius); background: rgba(19, 19, 21, 0.95);
  box-shadow: var(--shadow);
}
.graph-empty-cta__title { margin: 0; font-size: 1.05rem; font-weight: 600; letter-spacing: -0.015em; }
.graph-empty-cta__text { margin: 0; font-size: 13px; line-height: 1.6; color: var(--ink-dim); }
.graph-empty-cta .actions { width: 100%; }

/* Full-screen Graph: the canvas owns the whole viewport edge-to-edge. The
   viewport is a flex column so #view-graph always gets exactly the space the
   topbar leaves over — no hardcoded topbar height anywhere. */
html.is-graph-view, body.is-graph-view { height: 100dvh; overflow: hidden; }
body.is-graph-view { display: flex; flex-direction: column; }
body.is-graph-view .topbar { flex: 0 0 auto; }
body.is-graph-view .main {
  flex: 1 1 0%; min-height: 0; height: auto;
  max-width: none; width: 100%; margin: 0; padding: 0; overflow: hidden;
}
body.is-graph-view .footer { display: none; }
body.is-graph-view #view-graph.is-active {
  position: relative; width: 100%; height: 100%;
  padding: 0; gap: 0; min-height: 0; overflow: hidden;
}
body.is-graph-view #view-graph .view__head { display: none; }
body.is-graph-view .graph-shell {
  position: relative; width: 100%; height: 100%;
  display: block; flex: 1 1 auto;
  min-height: 0; gap: 0; overflow: hidden;
}
body.is-graph-view .canvas-wrap {
  position: absolute; inset: 0; width: 100%; height: 100%;
  min-height: 0; border: 0; border-radius: 0; overflow: hidden;
}
body.is-graph-view #graph-canvas {
  position: absolute; inset: 0; width: 100%; height: 100%;
  display: block; cursor: grab; touch-action: none;
}
body.is-graph-view .inspector {
  position: absolute; top: 72px; right: 16px; bottom: 16px;
  width: 350px; max-width: calc(100vw - 32px); max-height: none;
  z-index: 12; border: 1px solid var(--line-strong);
  border-radius: var(--radius); background: rgba(19, 19, 21, 0.97);
  backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
  box-shadow: var(--shadow);
}
body.is-graph-view .inspector[data-open="false"] { display: none; }
.inspector__close {
  appearance: none; margin-left: auto; border: 1px solid var(--line);
  background: var(--surface-2); color: var(--ink-dim); cursor: pointer;
  width: 26px; height: 26px; border-radius: 9999px;
  font: 500 14px/1 var(--sans); display: inline-flex;
  align-items: center; justify-content: center; padding: 0;
  transition: color 140ms ease, border-color 140ms ease;
}
.inspector__close:hover { color: var(--ink); border-color: var(--line-strong); }

.graph-hint {
  position: absolute; left: 12px; bottom: 12px; z-index: 4;
  max-width: 78%; padding: 6px 10px;
  border: 1px solid var(--line); border-radius: 9999px;
  background: rgba(12, 12, 13, 0.85); color: var(--muted);
  font-size: 11.5px; pointer-events: none;
}
.graph-zoom {
  position: absolute; right: 12px; bottom: 12px; z-index: 6;
  display: flex; gap: 4px; padding: 4px;
  border: 1px solid var(--line); border-radius: 9999px;
  background: rgba(12, 12, 13, 0.85);
  transition: right 160ms ease, bottom 160ms ease;
}
.graph-zoom .btn { padding: 6px 10px; border-radius: 9999px; background: transparent; border-color: transparent; color: var(--ink-dim); font-size: 12px; }
.graph-zoom .btn:hover { background: var(--surface-2); color: var(--ink); }
/* The entity drawer must never cover the zoom controls: shift them left of the
   open drawer. The :has() selector is the declarative rule; graphSetInspectorOpen
   also toggles .has-inspector-open so browsers without :has() get the same. */
body.is-graph-view .graph-shell:has(.inspector[data-open="true"]) .graph-zoom,
body.is-graph-view .graph-shell.has-inspector-open .graph-zoom {
  right: 382px;
}
.inspector {
  display: flex; flex-direction: column; min-height: 0;
  max-height: min(64vh, 720px); overflow: hidden;
  border: 1px solid var(--line); border-radius: var(--radius);
  background: var(--surface);
}
.inspector__head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; padding: 14px 16px; border-bottom: 1px solid var(--line); }
.inspector__body { flex: 1 1 auto; min-height: 0; padding: 16px; overflow: auto; display: flex; flex-direction: column; gap: 14px; }
.inspector .view__title { font-size: 1.05rem; letter-spacing: -0.01em; }
.inspector__empty { margin: auto; padding: 28px 18px; text-align: center; color: var(--muted); font-size: 13px; line-height: 1.8; }
.inspector__description {
  margin: 0; font-size: 13.5px; line-height: 1.65; color: var(--ink-dim);
  padding-left: 11px; border-left: 2px solid var(--line-strong);
}
.inspector__aliases { margin: 0; font-size: 12px; }
.provenance-section {
  display: flex; flex-direction: column; min-height: 0;
  flex: 0 0 auto; max-height: min(320px, 42vh); overflow: hidden;
  border-top: 1px solid var(--line); background: var(--bg);
}
.provenance-section__summary {
  display: flex; align-items: center; gap: 8px; flex: none;
  padding: 10px 16px; cursor: pointer; list-style: none;
  font-size: 11px; font-weight: 600; letter-spacing: 0.08em;
  text-transform: uppercase; color: var(--muted);
  transition: color 140ms ease;
}
.provenance-section__summary::-webkit-details-marker { display: none; }
.provenance-section__summary::before {
  content: "+"; display: inline-block; width: 12px;
  font-family: var(--mono); color: var(--muted);
}
.provenance-section[open] > .provenance-section__summary::before { content: "−"; }
.provenance-section__summary:hover, .provenance-section[open] > .provenance-section__summary { color: var(--ink-dim); }
.provenance-section__body {
  display: flex; flex-direction: column; gap: 12px; min-height: 0;
  max-height: min(260px, 34vh);
  padding: 0 16px 16px; overflow: auto;
}
.provenance-section__body:empty { display: none; }
.badge--kind { border-color: var(--line-strong); background: var(--surface-2); color: var(--ink-dim); }
.legend { display: flex; flex-wrap: wrap; gap: 6px 16px; align-items: center; }
.legend__item { display: inline-flex; gap: 7px; align-items: center; font-size: 12px; color: var(--muted); }
.legend__shape { width: 10px; height: 10px; flex: none; display: inline-block; border-radius: 50%; }
.shape--evidence { background: #e5e5e5; }
.shape--entity { background: #52525b; }
.shape--belief { background: transparent; border: 2px solid var(--accent); }
.cluster-panel { border-bottom: 1px solid var(--line); padding: 12px 16px; max-height: 42%; overflow: auto; }
.cluster-panel__head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.cluster-list { display: flex; flex-direction: column; gap: 6px; }
.cluster-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); min-width: 0; }
.cluster-swatch { width: 8px; height: 22px; flex: none; border-radius: 9999px; background: var(--muted); }
.cluster-row__body { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
.cluster-row__title { font-size: 12.5px; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cluster-row__meta { font-size: 11px; color: var(--muted); }

/* ---------- api keys ---------- */
.keys-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; align-items: start; }
.key-reveal {
  display: flex; flex-wrap: wrap; gap: 12px 20px;
  align-items: center; justify-content: space-between;
  padding: 16px 18px; border-radius: var(--radius);
  border: 1px solid rgba(232, 142, 56, 0.4);
  background: rgba(232, 142, 56, 0.08);
}
.key-reveal__value { display: block; margin-top: 6px; font-family: var(--mono); font-size: 13px; color: var(--ink); word-break: break-all; }
.snippet__code {
  margin: 0; padding: 14px; max-height: 320px; overflow: auto;
  border: 1px solid var(--line); border-radius: var(--radius-sm);
  background: var(--bg); color: #d4d4d8;
  font-family: var(--mono); font-size: 12px; line-height: 1.6;
  white-space: pre-wrap; word-break: break-word;
}
#snippet-tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.tab-pill, .snippet__tab {
  appearance: none; border: 1px solid var(--line); border-radius: 9999px;
  background: transparent; color: var(--ink-dim); cursor: pointer;
  font: 500 12px/1 var(--sans); padding: 7px 13px;
  transition: color 140ms ease, background 140ms ease, border-color 140ms ease;
}
.tab-pill:hover, .snippet__tab:hover { color: var(--ink); background: var(--surface-2); border-color: var(--line-strong); }
.tab-pill.active, .tab-pill.is-active, .tab-pill[aria-selected="true"],
.snippet__tab.active, .snippet__tab.is-active, .snippet__tab[aria-selected="true"] {
  background: var(--surface-2); border-color: var(--line-strong); color: var(--ink);
}
.tab-pill:disabled, .snippet__tab:disabled { opacity: 0.45; cursor: not-allowed; }
#snippet-tabs .btn { border-radius: 9999px; }
#snippet-tabs .btn.is-active { background: var(--surface-2); border-color: var(--line-strong); color: var(--ink); }
#snippet-tabs .snippet-tab, .snippet-tab {
  appearance: none; border: 1px solid var(--line); border-radius: 9999px;
  background: transparent; color: var(--ink-dim); cursor: pointer;
  font: 500 12px/1 var(--sans); padding: 7px 11px;
}
#snippet-tabs .snippet-tab.is-active, .snippet-tab.is-active { background: var(--surface-2); border-color: var(--line-strong); color: var(--ink); }

/* ---------- advanced ---------- */
.auth-bar {
  display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: flex-end;
  padding: 14px 16px; border: 1px solid var(--line);
  border-radius: var(--radius); background: var(--surface);
}
.auth-bar .field { flex: 0 1 230px; }
.tier-badge {
  display: inline-flex; align-items: center; gap: 7px;
  padding: 7px 11px; border-radius: 9999px;
  border: 1px solid var(--line-strong); background: var(--surface-2);
  font-size: 12px; font-weight: 500; color: var(--ink-dim); white-space: nowrap;
}
.tier-badge__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); flex: none; }
.tier-badge[data-tier="stack"] .tier-badge__dot { background: var(--accent); }
.subtabs {
  display: inline-flex; flex-wrap: wrap; gap: 2px; align-self: flex-start;
  padding: 4px; border: 1px solid var(--line); border-radius: 9999px;
  background: var(--surface);
}
.subtabs__item {
  appearance: none; border: 0; background: transparent;
  color: var(--ink-dim); font: 500 13px/1 var(--sans);
  padding: 8px 14px; border-radius: 9999px; cursor: pointer;
  white-space: nowrap; transition: color 140ms ease, background 140ms ease;
}
.subtabs__item:hover { color: var(--ink); background: var(--surface-2); }
.subtabs__item.is-active { background: var(--surface-2); color: var(--ink); }
.subview { display: none; flex-direction: column; gap: 18px; }
.subview.is-active { display: flex; }
.time-travel {
  display: flex; flex-direction: column; gap: 7px; min-width: 0;
  padding: 10px 12px; border: 1px solid var(--line);
  border-radius: var(--radius-sm); background: var(--surface-2);
}
.time-travel__row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.pill-row { display: inline-flex; gap: 4px; }
.pill {
  appearance: none; border: 1px solid var(--line-strong);
  border-radius: 9999px; background: transparent; color: var(--muted);
  font: 500 11.5px/1 var(--sans); padding: 6px 9px; cursor: pointer;
  text-transform: uppercase; letter-spacing: 0.04em;
}
.pill:hover { color: var(--ink-dim); border-color: var(--muted); }
.pill.is-active { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }

/* ---------- multi-scope explorer: All scopes indicator, chips & facets ---------- */
.scope-indicator {
  flex: 0 0 auto; display: inline-flex; align-items: center;
  padding: 4px 9px; border: 1px solid var(--line-strong);
  border-radius: 9999px; background: var(--surface);
  color: var(--ink-dim); font: 500 10.5px/1 var(--sans);
  letter-spacing: 0.05em; text-transform: uppercase;
  white-space: nowrap;
}
.scope-indicator::before {
  content: ""; width: 6px; height: 6px; margin-right: 6px;
  border-radius: 9999px; background: var(--accent);
}
.badge--scope {
  font-family: var(--mono); font-size: 10.5px; letter-spacing: 0;
  color: var(--ink-dim); border-color: var(--line-strong);
  background: transparent; white-space: nowrap;
}
.recall-scope-chips {
  display: flex; flex-wrap: wrap; align-items: center;
  gap: 6px; margin-bottom: 12px; min-width: 0;
}
.recall-scope-chip {
  appearance: none; border: 1px solid var(--line-strong);
  border-radius: 9999px; background: transparent; color: var(--muted);
  font: 500 11px/1 var(--sans); padding: 5px 10px; cursor: pointer;
  white-space: nowrap; transition: color 140ms ease, border-color 140ms ease, background 140ms ease;
}
.recall-scope-chip:hover { color: var(--ink-dim); border-color: var(--muted); }
.recall-scope-chip.is-active {
  color: var(--accent-secondary); border-color: var(--accent);
  background: rgba(232, 142, 56, 0.08);
}
.recall-scope-chip[data-scope="*"].is-active {
  background: var(--accent); border-color: var(--accent); color: var(--accent-ink);
}
.scope-facets {
  display: flex; flex-direction: column; gap: 6px; min-width: 0;
  padding: 10px 14px; border: 1px solid var(--line);
  border-radius: var(--radius-sm); background: var(--surface);
}
.scope-facets .eyebrow { margin: 0; }
.scope-facets__row { display: flex; flex-wrap: wrap; gap: 6px; }
.scope-facets__chip {
  display: inline-flex; align-items: center;
  padding: 3px 8px; border: 1px solid var(--line-strong);
  border-radius: 9999px; background: var(--surface-2);
  color: var(--ink-dim); font-size: 11px; white-space: nowrap;
}
.docs-target-scope { flex: 0 1 210px; }
.gh-scope-target { align-items: flex-end; }
.asof-badge { margin: 0; font-size: 11.5px; color: var(--muted); }
.asof-badge[data-state="history"] { color: var(--ink-dim); }
.asof-results { display: flex; flex-direction: column; gap: 10px; padding-left: 12px; border-left: 2px solid var(--accent); }
.asof-results[hidden] { display: none !important; }
.router-summary {
  display: flex; flex-direction: column; gap: 10px; min-width: 0;
  padding: 12px 14px; border: 1px solid var(--line);
  border-left: 2px solid var(--accent); border-radius: var(--radius-sm);
  background: var(--surface); color: var(--ink-dim);
  font-size: 11.5px; letter-spacing: 0.01em;
}
.router-summary > * { min-width: 0; margin: 0; }
.router-summary > .stats-strip { display: grid; width: 100%; }
.router-summary .eyebrow { margin: 0; }
.router-summary .mono { color: var(--ink); font-size: 11.5px; word-break: break-word; }
.router-summary .muted { color: var(--muted); }
.badge-fast, .badge-escalated {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 8px; border-radius: 9999px; border: 1px solid transparent;
  font-size: 11px; font-weight: 500; letter-spacing: 0.02em; white-space: nowrap;
}
.badge-fast::before, .badge-escalated::before {
  content: ""; width: 5px; height: 5px; border-radius: 50%;
  background: currentColor; flex: none; opacity: 0.85;
}
.badge-fast { color: var(--ink-dim); border-color: var(--line-strong); background: var(--surface-2); }
.badge-escalated { color: var(--accent-secondary); border-color: rgba(232, 142, 56, 0.45); background: rgba(232, 142, 56, 0.1); }

/* ---------- shared content ---------- */
.eyebrow { margin: 0 0 4px; font-size: 11.5px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
.section-label { margin: 0 0 8px; font-size: 11px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
.mono { font-family: var(--mono); font-size: 0.92em; letter-spacing: 0; }
.muted { color: var(--muted); }
.small { font-size: 12.5px; }
.empty { padding: 26px 18px; text-align: center; color: var(--muted); font-size: 13px; border: 1px dashed var(--line-strong); border-radius: var(--radius); }
.loading { display: flex; align-items: center; gap: 9px; padding: 10px 0; font-size: 12.5px; color: var(--muted); }
.spinner { width: 12px; height: 12px; flex: none; border: 2px solid var(--line-strong); border-top-color: var(--accent); border-radius: 50%; animation: spin 700ms linear infinite; }
.kv { display: grid; grid-template-columns: minmax(90px, 34%) minmax(0, 1fr); gap: 7px 12px; margin: 0; }
.kv dt { font-size: 11.5px; font-weight: 500; color: var(--muted); padding-top: 1px; }
.kv dd { margin: 0; font-family: var(--mono); font-size: 12px; color: var(--ink-dim); word-break: break-word; }
.kv-grid {
  display: flex; flex-direction: column; gap: 10px; min-width: 0;
}
.kv-grid > * { min-width: 0; }
.kv-grid > div:not(.stats-strip) {
  display: flex; flex-direction: column; gap: 3px;
  padding: 10px 12px; border: 1px solid var(--line);
  border-radius: var(--radius-sm); background: var(--surface-2);
}
.kv-grid > div:not(.stats-strip) > :first-child {
  font-size: 10.5px; font-weight: 600; letter-spacing: 0.07em;
  text-transform: uppercase; color: var(--muted);
}
.kv-grid > div:not(.stats-strip) > :last-child {
  font-family: var(--mono); font-size: 12.5px; color: var(--ink);
  word-break: break-word;
}
.kv-grid > .stats-strip { display: grid; width: 100%; }
.kv-grid > .kv { display: grid; grid-template-columns: minmax(90px, 34%) minmax(0, 1fr); gap: 7px 12px; margin: 0; }
.kv-grid > p { margin: 0; }
.kv-grid:empty::before {
  content: "No retrieval telemetry yet — run a recall or the audit.";
  display: block;
  padding: 14px; border: 1px dashed var(--line-strong); border-radius: var(--radius-sm);
  color: var(--muted); font-size: 12.5px; text-align: center;
}
#wave28-telemetry-card .panel__body { display: flex; flex-direction: column; gap: 12px; }
#wave28-telemetry-card .panel__body > p { margin: 0; }
/* Confidence router status chip. It lives in the Advanced Evidence Engineering
   head, not the topbar: it is a zero-oracle retrieval setting, not a control. */
#wave28-telemetry-card .panel__head .panel__title { margin-right: auto; }
#stack-router-badge {
  display: inline-flex; align-items: center; gap: 6px;
  cursor: default; text-transform: none; letter-spacing: 0;
  font-family: var(--mono); font-size: 10.5px; padding: 5px 9px;
  color: var(--muted); background: var(--surface); border-color: var(--line);
  transition: color 140ms ease, border-color 140ms ease;
}
#stack-router-badge::before {
  content: ""; display: inline-block; width: 6px; height: 6px;
  flex: none; border-radius: 50%; background: #52525b;
  transition: background 160ms ease, box-shadow 160ms ease;
}
#stack-router-badge[data-active="true"]::before,
#stack-router-badge[data-state="on"]::before {
  background: var(--accent); box-shadow: 0 0 0 2px rgba(232, 142, 56, 0.18);
}
#stack-router-badge[data-active="true"],
#stack-router-badge[data-state="on"] { color: var(--ink-dim); border-color: var(--line-strong); }
#stack-router-badge[data-active="false"],
#stack-router-badge[data-state="off"] { color: var(--muted); }
#stack-router-badge:hover { color: var(--ink-dim); border-color: var(--line-strong); }
.fence {
  margin: 0; padding: 14px; max-height: 360px; overflow: auto;
  border: 1px solid var(--line); border-radius: var(--radius-sm);
  background: var(--bg); color: #d4d4d8;
  font-family: var(--mono); font-size: 12px; line-height: 1.6;
  white-space: pre-wrap; word-break: break-word;
}
.timing { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.timing th, .timing td { text-align: left; padding: 8px 9px; border-bottom: 1px solid var(--line); }
.timing th { color: var(--muted); font-weight: 500; font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase; }
.timing td { color: var(--ink-dim); }
.timing td:last-child, .timing th:last-child { text-align: right; }
.result-card {
  display: flex; flex-direction: column; gap: 9px;
  padding: 14px; border: 1px solid var(--line);
  border-radius: var(--radius-sm); background: var(--surface-2);
  min-width: 0;
}
.result-card + .result-card { margin-top: 10px; }
.result-card__top { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
.result-card__content { margin: 0; font-size: 13.5px; color: var(--ink); }
.result-card__meta { margin: 0; font-family: var(--mono); font-size: 11.5px; color: var(--muted); word-break: break-all; }
.recall-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 18px; align-items: start; }
.group { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); overflow: hidden; }
.group__head { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: space-between; padding: 13px 16px; border-bottom: 1px solid var(--line); }
.group__claims { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1px; background: var(--line); }
.claim-card { display: flex; flex-direction: column; gap: 12px; padding: 16px; background: var(--surface); min-width: 0; }
.claim-card__top, .claim-card__head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
.claim-card__content { margin: 0; font-size: 14px; color: var(--ink); }
.claim-card__citations { display: flex; flex-direction: column; gap: 6px; }
.claim-card__actions { display: flex; flex-wrap: wrap; gap: 8px; }
.quote { margin: 0; padding: 8px 11px; border-left: 2px solid var(--accent); border-radius: 0 var(--radius-sm) var(--radius-sm) 0; background: rgba(232, 142, 56, 0.06); font-size: 13px; color: var(--ink-dim); }
.quote cite { display: block; margin-top: 5px; font-family: var(--mono); font-style: normal; font-size: 11px; color: var(--muted); word-break: break-all; }
.chain { display: flex; flex-direction: column; gap: 8px; padding-left: 14px; border-left: 1px solid var(--line-strong); }
.chain__head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.chain__claim { margin: 0; font-size: 13.5px; color: var(--ink); }
.chain__edge { display: flex; flex-direction: column; gap: 6px; padding: 10px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); }
.chain__edge.is-inactive { opacity: 0.55; border-style: dashed; }
.chain__edge-label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.abstain { padding: 20px; border: 1px solid var(--line-strong); border-radius: var(--radius); background: var(--surface-2); }
.abstain__title { margin: 0 0 6px; font-size: 14px; font-weight: 600; color: var(--ink); }
.audit-hero {
  display: flex; flex-wrap: wrap; gap: 16px;
  align-items: center; justify-content: space-between;
  padding: 22px; border: 1px solid var(--line);
  border-radius: var(--radius); background: var(--surface);
}
.audit-hero--ok { border-color: rgba(232, 142, 56, 0.35); }
.audit-hero--fail { border-color: rgba(239, 68, 68, 0.45); background: rgba(239, 68, 68, 0.04); }
.audit-hero__title { margin: 0; font-size: clamp(1.2rem, 2vw, 1.5rem); letter-spacing: -0.02em; }
.audit-hero__title--ok { color: var(--ink); }
.audit-hero__title--fail { color: #fca5a5; }
.sync-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 18px; align-items: start; }
.sync-col { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.sync-result { border-top: 1px solid var(--line); padding-top: 10px; margin-top: 10px; }
.sync-result:empty { display: none; }
.sync-counts { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 1px; background: var(--line); border: 1px solid var(--line); border-radius: var(--radius-sm); overflow: hidden; margin-bottom: 10px; }
.media { display: flex; flex-direction: column; gap: 8px; padding: 10px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); }
.media__head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
.media__frame { margin: 0; padding: 6px; border: 1px solid var(--line-strong); border-radius: var(--radius-sm); background: var(--bg); }
.media__thumb { display: block; width: 100%; max-height: 280px; object-fit: contain; }
.media__erased { padding: 14px; text-align: center; border: 1px dashed rgba(239, 68, 68, 0.45); border-radius: var(--radius-sm); color: #fca5a5; font-size: 12px; }
.media__blocked { padding: 12px; text-align: center; border: 1px dashed var(--line-strong); border-radius: var(--radius-sm); color: var(--muted); font-size: 12px; }
.ingest-error { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border-left: 2px solid var(--danger); }
.pagination, .pager { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
summary.panel__head { cursor: pointer; list-style: none; }
summary.panel__head::-webkit-details-marker { display: none; }

/* ---------- toast & dialog ---------- */
.toast {
  position: fixed; right: 20px; bottom: 20px; z-index: 80;
  max-width: min(420px, calc(100vw - 40px));
  padding: 12px 16px; border: 1px solid var(--line-strong);
  border-left: 3px solid var(--accent); border-radius: var(--radius-sm);
  background: var(--surface-2); color: var(--ink);
  font-size: 13px; line-height: 1.55; box-shadow: var(--shadow);
  opacity: 0; transform: translateY(8px);
  transition: opacity 160ms ease, transform 160ms ease;
  pointer-events: none;
}
.toast.is-visible { opacity: 1; transform: translateY(0); }
.toast[data-kind="error"] { border-left-color: var(--danger); }
.toast[data-kind="ok"] { border-left-color: var(--ink-dim); }
.dialog {
  width: min(540px, calc(100vw - 32px)); max-height: 86vh;
  padding: 0; border: 1px solid var(--line-strong);
  border-radius: var(--radius); background: var(--surface); color: var(--ink);
  box-shadow: var(--shadow);
}
.dialog::backdrop { background: rgba(0, 0, 0, 0.7); backdrop-filter: blur(3px); }
.dialog__form { display: flex; flex-direction: column; gap: 14px; padding: 22px; }
.dialog__title { margin: 0; font-size: 1.2rem; letter-spacing: -0.02em; }
.dialog__body { display: flex; flex-direction: column; gap: 8px; font-size: 13.5px; color: var(--ink-dim); }
.dialog__body p { margin: 0; }
.dialog__actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }

/* ---------- top-bar dock: one global job bar + offline strip ---------- */
.topbar-dock { position: sticky; top: var(--topbar-h); z-index: 29; }
.topbar-dock:empty { display: none; }
.global-job-bar {
  display: flex; align-items: center; gap: 10px;
  width: 100%; padding: 6px clamp(14px, 2vw, 24px);
  border-bottom: 1px solid var(--line);
  background: rgba(19, 19, 21, 0.94);
  backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
  font-size: 12px; color: var(--ink-dim);
  min-height: 34px;
}
.global-job-bar[hidden] { display: none !important; }
.global-job-bar__spinner {
  flex: none; width: 11px; height: 11px; border-radius: 50%;
  border: 2px solid rgba(232, 142, 56, 0.25); border-top-color: var(--accent);
  animation: spin 780ms linear infinite;
}
.global-job-bar__label { color: var(--ink); font-weight: 500; white-space: nowrap; }
.global-job-bar__sep { color: var(--muted); }
.global-job-bar__percent {
  font-family: var(--mono); font-size: 11.5px; color: var(--ink);
  font-variant-numeric: tabular-nums; white-space: nowrap; min-width: 3ch;
}
.global-job-bar__track {
  flex: 1 1 auto; min-width: 60px; height: 4px;
  border: 1px solid var(--line); border-radius: 9999px;
  background: var(--surface-2); overflow: hidden;
}
.global-job-bar__fill {
  display: block; height: 100%; width: 0; border-radius: 9999px;
  background: var(--accent); transition: width 240ms ease;
}
.global-job-bar[data-mode="indeterminate"] .global-job-bar__fill {
  width: 40%; animation: graph-activity-sweep 1200ms ease-in-out infinite;
}
.global-job-bar[data-state="running"] .global-job-bar__fill {
  background: linear-gradient(90deg, var(--accent), var(--accent-hover), var(--accent));
  background-size: 200% 100%;
  animation: progress-shimmer 1600ms linear infinite;
}
.global-job-bar__stop { flex: none; }
.global-job-bar__details-toggle { flex: none; color: var(--ink-dim); }
.global-job-details {
  padding: 8px clamp(14px, 2vw, 24px) 10px;
  border-bottom: 1px solid var(--line);
  background: rgba(12, 12, 13, 0.96);
}
.global-job-details[hidden] { display: none !important; }
.global-job-details__grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 4px 18px; margin: 0;
}
.global-job-details__row { display: flex; gap: 8px; align-items: baseline; min-width: 0; }
.global-job-details__row dt {
  margin: 0; font-size: 10.5px; letter-spacing: 0.06em; text-transform: uppercase;
  color: var(--muted); white-space: nowrap;
}
.global-jobs {
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid var(--line);
}
.global-jobs__head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  flex-wrap: wrap;
}
.global-jobs__head .eyebrow { margin: 0; }
.job-history__row {
  display: block;
  width: 100%;
  text-align: left;
  font: inherit;
  color: var(--ink-dim);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 5px 7px;
  margin-bottom: 4px;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.job-history__row:hover,
.job-history__row:focus-visible {
  border-color: var(--line);
  color: var(--ink);
}
.job-history__row[data-status="failed"],
.job-history__row[data-status="interrupted"] { color: var(--danger, #c2564a); }
.global-job-detail {
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface, transparent);
}
.global-job-detail[hidden] { display: none !important; }
.global-job-details__row dd {
  margin: 0; font-family: var(--mono); font-size: 11.5px; color: var(--ink-dim);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.offline-banner {
  display: flex; align-items: center; gap: 10px;
  padding: 6px clamp(14px, 2vw, 24px);
  border-bottom: 1px solid rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.08);
  font-size: 12px; color: #fca5a5;
}
.offline-banner[hidden] { display: none !important; }
.offline-banner__dot {
  flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--danger);
}
.offline-banner__text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.offline-banner .btn { flex: none; }

/* Slim, single-row corpus coverage strip (running % lives in the job bar). */
.coverage-banner__status { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.coverage-banner__meta { margin: 0; font-size: 11.5px; }
.coverage-banner__meta:empty { display: none; }
.coverage-banner { gap: 8px; padding: 11px 14px; }
.coverage-banner .coverage-banner__title { font-size: 13px; }
.coverage-banner__actions { gap: 8px; align-items: center; }
.auth-bar__status { flex: 0 0 auto; }
@media (max-width: 1240px) {
  /* The topbar wraps to two rows below this width: pin the dock statically
     instead of guessing an offset. */
  .topbar-dock { position: static; }
}
@media (max-width: 640px) {
  .global-job-bar { gap: 7px; padding: 5px 10px; }
  .global-job-bar__track { min-width: 40px; }
  .global-job-details { padding: 7px 10px 9px; }
}

/* ---------- governance: capability, conflicts, timeline, certificates ---------- */
.capability-note {
  margin: 0; flex: 1 1 100%;
  padding: 8px 11px; border-radius: var(--radius-sm);
  border: 1px dashed rgba(232, 142, 56, 0.45);
  background: rgba(232, 142, 56, 0.07);
  color: var(--ink-dim); font-size: 12px; line-height: 1.55;
}
.capability-note[hidden] { display: none; }
.action-error {
  display: flex; flex-direction: column; gap: 6px;
  padding: 12px 14px; border-radius: var(--radius-sm);
  border: 1px solid rgba(239, 68, 68, 0.4); background: rgba(239, 68, 68, 0.05);
}
.action-error__title { margin: 0; font-size: 12px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; color: #fca5a5; }
.action-error__text { margin: 0; font-size: 13px; color: var(--ink-dim); }
.action-error__details { font-size: 12px; color: var(--muted); }
.action-error__details summary { cursor: pointer; color: var(--ink-dim); }
.action-error__raw {
  margin: 8px 0 0; padding: 10px; max-height: 220px; overflow: auto;
  border: 1px solid var(--line); border-radius: var(--radius-sm);
  background: var(--bg); color: var(--ink-dim);
  font-family: var(--mono); font-size: 11.5px; line-height: 1.6;
  white-space: pre-wrap; word-break: break-word;
}
.conflict-pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1px; background: var(--line); }
.conflict-side { display: flex; flex-direction: column; gap: 10px; padding: 14px; background: var(--surface); min-width: 0; }
.claim-card--conflict { padding: 0; background: transparent; }
.group--conflict { margin-bottom: 14px; }
.conflict-receipts { display: flex; flex-direction: column; gap: 10px; margin-bottom: 14px; }
.result-card--receipt { border-color: rgba(232, 142, 56, 0.35); background: rgba(232, 142, 56, 0.05); }
.badge--pass { color: #86efac; border-color: rgba(34, 197, 94, 0.45); background: rgba(34, 197, 94, 0.08); }
.badge--fail { color: #fca5a5; border-color: rgba(239, 68, 68, 0.45); background: rgba(239, 68, 68, 0.08); }
.webhook-reveal { margin-bottom: 14px; }
.webhook-outcome:empty { display: none; }
.webhook-outcome { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
.event-grid { display: flex; flex-wrap: wrap; gap: 10px 18px; margin-top: 6px; }
.prune-warning {
  margin: 12px 0; padding: 11px 14px; border-radius: var(--radius-sm);
  border: 1px solid rgba(239, 68, 68, 0.45); background: rgba(239, 68, 68, 0.08);
  color: var(--ink); font-size: 12.5px; line-height: 1.6;
}
.prune-warning[hidden] { display: none; }
.inspector__tabs { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 16px 0; border-bottom: 1px solid var(--line); }
.inspector__tab {
  appearance: none; border: 1px solid transparent; border-bottom: 2px solid transparent;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0;
  background: transparent; color: var(--muted); cursor: pointer;
  font: 500 12px/1 var(--sans); padding: 8px 12px;
}
.inspector__tab:hover { color: var(--ink-dim); }
.inspector__tab.is-active { color: var(--ink); border-bottom-color: var(--accent); }
.inspector__tab[aria-selected="true"] { color: var(--ink); border-bottom-color: var(--accent); }
.inspector__body--timeline {
  display: flex; flex-direction: column; gap: 14px;
  flex: 1 1 auto; min-height: 0; padding: 16px; overflow: auto;
}
.inspector__body--timeline[hidden] { display: none; }
.timeline__head { display: flex; flex-direction: column; gap: 4px; }
.timeline__head .view__title { font-size: 1.05rem; letter-spacing: -0.01em; }
.timeline-track {
  position: relative; display: flex; flex-direction: column; gap: 8px;
  padding: 12px 10px 8px; border: 1px solid var(--line);
  border-radius: var(--radius-sm); background: var(--surface-2);
}
.timeline-markers { position: relative; height: 16px; }
.timeline-marker {
  position: absolute; top: 0; transform: translateX(-50%);
  width: 9px; height: 9px; padding: 0; border-radius: 50%;
  border: 1px solid var(--accent); background: var(--surface);
  cursor: pointer;
}
.timeline-marker[data-kind="evidence"] { border-color: var(--ink-dim); }
.timeline-marker[data-kind="belief"] { border-color: var(--accent); background: var(--accent); }
.timeline-marker[data-kind="relation"] { border-color: var(--muted); border-style: dashed; }
.timeline-marker:hover, .timeline-marker:focus-visible { background: var(--accent-hover); }
.timeline-rail { position: relative; height: 1px; background: var(--line-strong); }
.timeline-bars { position: relative; display: block; height: 26px; }
.timeline-bar {
  position: absolute; top: 6px; height: 14px; min-width: 3px; padding: 0;
  border: 1px solid var(--line-strong); border-radius: 9999px;
  background: rgba(229, 229, 229, 0.16); color: transparent;
  cursor: pointer; overflow: hidden;
}
.timeline-bar[data-kind="belief"] { border-color: rgba(232, 142, 56, 0.55); background: rgba(232, 142, 56, 0.22); }
.timeline-bar[data-kind="evidence"] { background: rgba(229, 229, 229, 0.22); }
.timeline-bar[data-kind="relation"] { border-style: dashed; background: transparent; }
.timeline-bar:hover, .timeline-bar:focus-visible { border-color: var(--accent); background: rgba(232, 142, 56, 0.35); }
.timeline-axis { display: flex; justify-content: space-between; }
.timeline-axis__label { font-family: var(--mono); font-size: 10.5px; color: var(--muted); }
.timeline-legend { margin: 0; font-size: 11px; }
.timeline-events { display: flex; flex-direction: column; gap: 10px; }
.timeline-event {
  display: flex; flex-direction: column; gap: 7px;
  padding: 12px; border: 1px solid var(--line);
  border-left: 2px solid var(--line-strong);
  border-radius: var(--radius-sm); background: var(--surface-2);
  cursor: pointer; min-width: 0;
}
.timeline-event[data-kind="belief"] { border-left-color: var(--accent); }
.timeline-event:hover { border-color: var(--line-strong); }
.timeline-event__top { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
.timeline-event__title { margin: 0; font-size: 13px; font-weight: 600; color: var(--ink); }
.timeline-event__summary { margin: 0; font-size: 12.5px; color: var(--ink-dim); line-height: 1.55; }
@media (max-width: 980px) {
  .conflict-pair { grid-template-columns: minmax(0, 1fr); }
}

/* ---------- footer ---------- */
.footer {
  display: flex; flex-wrap: wrap; gap: 8px 24px; justify-content: space-between;
  padding: 16px clamp(16px, 3vw, 32px);
  border-top: 1px solid var(--line);
  font-size: 11.5px; color: var(--muted);
}
.visually-hidden {
  position: absolute !important; width: 1px; height: 1px;
  padding: 0; margin: -1px; overflow: hidden;
  clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}

@keyframes spin { to { transform: rotate(360deg); } }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
@keyframes fade-in { from { opacity: 0; transform: translateY(2px); } to { opacity: 1; transform: none; } }

@media (max-width: 1600px) {
  /* Laptops and 1440/1600 screens: shave the chrome so brand + nav + counters
     + side stay on one row. */
  .topbar { gap: 6px 8px; padding: 6px clamp(12px, 1.4vw, 18px); }
  .nav__item { padding: 6px 10px; font-size: 12.5px; }
  .topbar__side { gap: 5px; }
  .scope-select { min-width: 104px; max-width: 148px; }
  .light__label { font-size: 10px; }
  .stat-compact { padding: 3px 7px; }
}
@media (max-width: 1400px) {
  /* The lights collapse to dot + mode tag; the counters lose a few pixels. */
  .light__label { display: none; }
  .stack-lights { gap: 6px; padding: 3px 7px; }
  .stat-compact { padding: 3px 6px; }
  .topbar-stats { gap: 4px; }
}
@media (max-width: 1240px) {
  /* Medium: tighter labels and gaps, and the counters drop onto their own
     full-width strip so nothing can ever collide with the scope picker. */
  .topbar { gap: 6px 8px; }
  .topbar__side { gap: 4px; }
  .stat-compact { padding: 3px 5px; gap: 3px; }
  .status { font-size: 10.5px; padding: 5px 7px; }
  .scope-select { min-width: 96px; max-width: 122px; }
  .stat-compact .stat__label { font-size: 9px; }
  .nav__item { padding: 5px 9px; }
  .topbar-stats {
    order: 4; flex: 0 0 100%; flex-basis: 100%;
    justify-content: flex-start; gap: 6px;
    border-top: 1px solid var(--line); padding-top: 6px;
  }
}
@media (max-width: 1120px) {
  /* Narrow (1024 px laptops): the same neat strip, tightened a little more. */
  .topbar { gap: 6px; padding: 6px 12px; }
  .nav__item { padding: 5px 8px; font-size: 12px; }
  .topbar-stats { gap: 4px; padding-top: 5px; }
  .stat-compact { padding: 3px 5px; }
}
@media (max-width: 1100px) {
  .graph-shell { grid-template-columns: minmax(0, 1fr); }
  .inspector { max-height: none; }
  .canvas-wrap { min-height: 54vh; }
}
@media (max-width: 980px) {
  .docs-grid, .keys-grid, .connectors-grid { grid-template-columns: minmax(0, 1fr); }
  .topbar__side { flex-wrap: wrap; gap: 6px; }
  body.is-graph-view .inspector {
    top: auto; left: 12px; right: 12px; bottom: 12px;
    width: auto; max-width: none; max-height: 48vh;
  }
  /* Keep the zoom controls clickable above the mobile bottom sheet. */
  body.is-graph-view .graph-shell.has-inspector-open .graph-zoom,
  body.is-graph-view .graph-shell:has(.inspector[data-open="true"]) .graph-zoom {
    right: 12px; bottom: calc(48vh + 20px); z-index: 13;
  }
  body.is-graph-view .graph-hud__group--main { border-radius: var(--radius); }
}
@media (max-width: 640px) {
  body { font-size: 14.5px; }
  .main { padding-top: 20px; }
  .topbar { gap: 10px 12px; }
  .nav__item { padding: 8px 12px; font-size: 12.5px; }
  .topbar__side { gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
  .status { display: none; }
  .stack-lights { gap: 7px; padding: 5px 8px; }
  .light__label { font-size: 10.5px; }
  .stats-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat-compact { padding: 4px 7px; gap: 4px; }
  .stat-compact .stat__label { font-size: 9.5px; }
  .stat-compact .stat__value { font-size: 11.5px; }
  .panel__head, .panel__body { padding-left: 14px; padding-right: 14px; }
  .view__head { align-items: flex-start; }
  .toolbar { width: 100%; }
  .search-wrap { max-width: none; }
  body.is-graph-view .graph-hud { left: 8px; right: 8px; top: 8px; }
  body.is-graph-view .graph-hud__group { flex-wrap: wrap; }
  .graph-activity { top: 92px; left: 8px; right: 8px; gap: 8px; padding: 6px 10px; }
  .graph-activity__track { flex-basis: 72px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.001ms !important; transition-duration: 0.001ms !important; }
  .graph-activity[data-mode="indeterminate"] .graph-activity__fill {
    animation: none !important; transform: none; width: 100%; opacity: 0.45;
  }
}
`;
