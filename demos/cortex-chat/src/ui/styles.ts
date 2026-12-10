/**
 * Cortex Chat design language — lifted from the audited shell.
 *
 * OKLCh only, one chromatic accent, a monochrome elevation ramp that is never
 * invented, mono-caps eyebrows at 10.5px, and `--ui-scale: 1.125` on the body.
 * Dark is primary; light is a documented fallback on `html[data-theme=light]`.
 */

export const CHAT_CSS = String.raw`
:root {
  color-scheme: dark;
  /* Monochrome elevation ladder — dark. Never invent greys. */
  --bg: oklch(0.1448 0 0);
  --fg: oklch(0.9851 0 0);
  --fg1: oklch(0.9851 0 0);
  --fg2: oklch(0.7090 0 0);
  --fg3: oklch(0.5555 0 0);
  --card: oklch(0.2134 0 0);
  --popover: oklch(0.2686 0 0);
  --muted: oklch(0.2686 0 0);
  --muted-fg: oklch(0.7090 0 0);
  --border: oklch(0.3407 0 0);
  --input: oklch(0.3407 0 0);
  --sidebar: oklch(0.1500 0 0);
  --primary: oklch(0.9851 0 0);
  --primary-fg: oklch(0.1448 0 0);
  --secondary: oklch(0.2686 0 0);
  --primary-fg-muted: oklch(0.5555 0 0);

  /* The single chromatic accent. Runtime-overridable via html style. */
  --accent: oklch(0.79 0.18 70.67);
  --accent-fg: oklch(0.1448 0 0);
  --destructive: oklch(0.64 0.20 24);
  --success: oklch(0.74 0.15 152);
  --warning: oklch(0.82 0.14 84);
  --info: oklch(0.73 0.11 238);
  --ring: color-mix(in oklch, var(--accent) 55%, transparent);

  --radius: 0.5rem;
  --radius-xl: 1rem;
  --ui-scale: 1.125;
  --dur-micro: 150ms;
  --dur-fast: 200ms;
  --dur-std: 300ms;
  --ease: cubic-bezier(.4, 0, .2, 1);
  --shadow-xl: 0 24px 60px oklch(0 0 0 / .55), 0 2px 8px oklch(0 0 0 / .35);
  --shadow-md: 0 10px 30px oklch(0 0 0 / .35);
  --pwa-vh: 100dvh;
  --glass: oklch(0.21 0 0 / .55);
  --glass-rail: oklch(0.15 0 0 / .65);
  --glass-composer: oklch(0.15 0 0 / .75);
  --font-sans: "Inter", "Inter Variable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --mark-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M12 2 3 7v10l9 5 9-5V7l-9-5Zm0 3.2 5.8 3.2v6.4L12 18l-5.8-3.2V8.4L12 5.2Z'/%3E%3Ccircle cx='12' cy='12' r='2.4' fill='black'/%3E%3C/svg%3E");
}

html[data-theme="light"] {
  color-scheme: light;
  --bg: oklch(0.9851 0 0);
  --fg: oklch(0.1850 0 0);
  --fg1: oklch(0.1850 0 0);
  --fg2: oklch(0.3950 0 0);
  --fg3: oklch(0.5250 0 0);
  --card: oklch(0.9690 0 0);
  --popover: oklch(1 0 0);
  --muted: oklch(0.9350 0 0);
  --muted-fg: oklch(0.3950 0 0);
  --border: oklch(0.8950 0 0);
  --input: oklch(0.8950 0 0);
  --sidebar: oklch(0.9650 0 0);
  --primary: oklch(0.1850 0 0);
  --primary-fg: oklch(0.9851 0 0);
  --secondary: oklch(0.9350 0 0);
  --primary-fg-muted: oklch(0.6400 0 0);
  --accent: oklch(0.72 0.17 70.67);
  --accent-fg: oklch(0.1448 0 0);
  --destructive: oklch(0.55 0.20 24);
  --success: oklch(0.55 0.14 152);
  --warning: oklch(0.62 0.13 84);
  --info: oklch(0.55 0.11 238);
  --glass: oklch(1 0 0 / .62);
  --glass-rail: oklch(0.9851 0 0 / .72);
  --glass-composer: oklch(1 0 0 / .80);
  --shadow-xl: 0 24px 60px oklch(0.18 0 0 / .18), 0 2px 8px oklch(0.18 0 0 / .10);
  --shadow-md: 0 10px 30px oklch(0.18 0 0 / .12);
}

*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { height: 100%; }
body {
  margin: 0;
  zoom: var(--ui-scale);
  background: var(--bg);
  color: var(--fg1);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  font-feature-settings: "ss01", "cv11";
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  overflow: hidden;
}
::selection { background: var(--accent); color: var(--accent-fg); }
button, input, textarea, select { font: inherit; color: inherit; }
button { cursor: pointer; }
a { color: var(--accent); text-decoration: underline dotted; text-underline-offset: 3px; }
:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-thumb { background: var(--muted); border-radius: 8px; }
::-webkit-scrollbar-track { background: transparent; }

.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
.skip-link {
  position: fixed; top: 8px; left: 8px; z-index: 200;
  transform: translateY(-200%); background: var(--popover); color: var(--fg1);
  padding: 8px 12px; border-radius: var(--radius); border: 1px solid var(--border);
}
.skip-link:focus { transform: none; }

/* ---------- type signature ---------- */
.eyebrow, .mono-caps {
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1.4;
  letter-spacing: .08em;
  text-transform: uppercase;
  color: var(--fg2);
  font-weight: 500;
}
.mono { font-family: var(--font-mono); }
.muted { color: var(--fg2); }
.dim { color: var(--fg3); }

/* ---------- shell ---------- */
.app {
  display: flex; flex-direction: column;
  height: calc(100dvh / var(--ui-scale));
  max-height: calc(100dvh / var(--ui-scale));
  overflow: hidden;
  position: relative;
}
.glass {
  background: var(--glass);
  backdrop-filter: blur(24px) saturate(120%);
  -webkit-backdrop-filter: blur(24px) saturate(120%);
}

/* ---------- header ---------- */
.header {
  height: 56px; flex: 0 0 56px;
  display: flex; align-items: center; gap: 12px;
  padding: 0 14px;
  border-bottom: 1px solid var(--border);
  background: var(--glass-rail);
  backdrop-filter: blur(24px) saturate(120%);
  position: relative; z-index: 20;
}
.icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 34px; height: 34px; border-radius: var(--radius);
  background: transparent; border: 1px solid transparent; color: var(--fg2);
  transition: background var(--dur-micro) var(--ease), color var(--dur-micro) var(--ease), border-color var(--dur-micro) var(--ease);
}
.icon-btn:hover { background: var(--muted); color: var(--fg1); border-color: var(--border); }
.brand { display: flex; align-items: center; gap: 9px; min-width: 0; }
.brand__logo { height: 24px; width: auto; display: block; flex: 0 0 auto; }
.brand__mark, .mark {
  width: 22px; height: 22px; flex: 0 0 auto;
  background: var(--accent);
  -webkit-mask: var(--mark-mask) center / contain no-repeat;
  mask: var(--mark-mask) center / contain no-repeat;
  --mark-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M12 2 3 7v10l9 5 9-5V7l-9-5Zm0 3.2 5.8 3.2v6.4L12 18l-5.8-3.2V8.4L12 5.2Z'/%3E%3Ccircle cx='12' cy='12' r='2.4' fill='black'/%3E%3C/svg%3E");
}
.brand__title { font-size: 14px; font-weight: 700; letter-spacing: -0.01em; white-space: nowrap; }
.brand__sub { display: none; }
.header__spacer { flex: 1; }
.header__cluster { display: flex; align-items: center; gap: 8px; min-width: 0; }

.pill {
  display: inline-flex; align-items: center; gap: 6px;
  height: 28px; padding: 0 10px; border-radius: 999px;
  border: 1px solid var(--border); background: var(--card);
  font-family: var(--font-mono); font-size: 10.5px; letter-spacing: .06em;
  text-transform: uppercase; color: var(--fg2); white-space: nowrap;
  max-width: 210px; overflow: hidden; text-overflow: ellipsis;
}
.pill--scope { max-width: 190px; }
.pill__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); flex: 0 0 auto; }
.pill--mode { border-color: color-mix(in oklch, var(--accent) 45%, var(--border)); color: var(--fg1); }
.pill--mode[data-mode="live-pi-sdk"] { border-color: color-mix(in oklch, var(--success) 50%, var(--border)); }
.pill--button { cursor: pointer; }
.pill--button:hover { border-color: var(--ring); color: var(--fg1); }

/* ---------- sidebar ---------- */
.sidebar {
  position: fixed; inset: 0 auto 0 0; width: 288px; z-index: 40;
  display: flex; flex-direction: column;
  background: var(--glass-rail);
  backdrop-filter: blur(24px) saturate(120%);
  border-right: 1px solid var(--border);
  transform: translateX(-102%);
  transition: transform var(--dur-fast) var(--ease);
  box-shadow: var(--shadow-xl);
}
.sidebar[data-open="true"] { transform: none; }
.sidebar__head { display: flex; align-items: center; justify-content: space-between; padding: 12px 12px 6px; }
.sidebar__body { flex: 1; overflow-y: auto; padding: 4px 12px 12px; }
.sidebar__foot { border-top: 1px solid var(--border); padding: 10px 12px; display: grid; gap: 8px; }
.sidebar__close { display: inline-flex; }
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  min-height: 34px; padding: 0 12px; border-radius: var(--radius);
  border: 1px solid var(--border); background: var(--card); color: var(--fg1);
  font-size: 13px; font-weight: 500;
  transition: background var(--dur-micro) var(--ease), border-color var(--dur-micro) var(--ease), transform var(--dur-micro) var(--ease);
}
.btn:hover { background: var(--muted); border-color: var(--ring); }
.btn:active { transform: scale(.98); }
.btn--full { width: 100%; }
.btn--primary { background: var(--primary); color: var(--primary-fg); border-color: transparent; }
.btn--accent { background: var(--accent); color: var(--accent-fg); border-color: transparent; }
.btn--danger { background: color-mix(in oklch, var(--destructive) 18%, var(--card)); color: var(--destructive); border-color: color-mix(in oklch, var(--destructive) 45%, var(--border)); }
.btn:disabled { opacity: .35; cursor: not-allowed; }
.btn--small { min-height: 26px; padding: 0 8px; font-size: 11.5px; }

.search {
  width: 100%; height: 30px; margin: 8px 0 10px; padding: 0 10px;
  border-radius: var(--radius); border: 1px solid var(--border);
  background: var(--card); color: var(--fg1);
  font-family: var(--font-mono); font-size: 11.5px;
}
.sidebar__section { margin-top: 14px; }
.sidebar__label { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.scope-list, .session-list { display: grid; gap: 4px; }
.scope-item {
  display: grid; gap: 2px; text-align: left; width: 100%;
  padding: 8px 9px; border-radius: var(--radius);
  border: 1px solid transparent; background: transparent; color: var(--fg1);
}
.scope-item:hover { background: var(--muted); border-color: var(--border); }
.scope-item[aria-pressed="true"] { background: var(--card); border-color: var(--ring); }
.scope-item__name { font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
.scope-item__meta { font-family: var(--font-mono); font-size: 10px; letter-spacing: .04em; color: var(--fg3); text-transform: uppercase; }
.scope-item__hint { font-size: 11.5px; color: var(--fg2); line-height: 1.35; }
.session-item {
  display: flex; align-items: center; gap: 6px; width: 100%;
  padding: 7px 8px; border-radius: var(--radius); border: 1px solid transparent;
  background: transparent; color: var(--fg2); text-align: left; font-size: 12.5px;
}
.session-item:hover { background: var(--muted); color: var(--fg1); }
.session-item[aria-current="true"] { background: var(--card); color: var(--fg1); border-color: var(--border); }
.session-item__title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-item__del { opacity: 0; color: var(--fg3); border: 0; background: transparent; }
.session-item:hover .session-item__del, .session-item:focus-within .session-item__del { opacity: 1; }

.backdrop {
  position: fixed; inset: 0; z-index: 35; background: oklch(0 0 0 / .5);
  backdrop-filter: blur(2px); border: 0; padding: 0;
}
.backdrop[hidden] { display: none; }

/* ---------- main ---------- */
.main { flex: 1 1 auto; overflow-y: auto; position: relative; }
.thread { width: min(768px, 100%); margin: 0 auto; padding: 22px 18px 8px; display: grid; gap: 18px; }
.thread:empty { display: none; }

/* ---------- empty state ---------- */
.empty {
  width: min(768px, 100%); margin: 0 auto; padding: clamp(18px, 5vh, 54px) 18px 24px;
  display: grid; gap: 18px; justify-items: center; text-align: center;
}
.empty__mark { width: 56px; height: 56px; background: var(--accent); -webkit-mask: var(--mark-mask) center / contain no-repeat; mask: var(--mark-mask) center / contain no-repeat; }
.empty__title { margin: 0; font-size: 22px; line-height: 1.2; font-weight: 700; letter-spacing: -0.015em; }
.empty__desc { margin: 0; max-width: 52ch; color: var(--fg2); font-size: 13.5px; line-height: 1.55; }
.presets { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; }
.preset {
  display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 0 11px;
  border-radius: 999px; border: 1px solid var(--border); background: var(--card);
  color: var(--fg2); font-size: 12px; font-weight: 500;
}
.preset:hover { border-color: var(--ring); color: var(--fg1); }
.preset[aria-pressed="true"] { background: color-mix(in oklch, var(--accent) 18%, var(--card)); border-color: var(--ring); color: var(--fg1); }
.preset__spark { color: var(--accent); }
.suggestions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; width: 100%; }
.suggestion {
  display: grid; gap: 3px; text-align: left; padding: 10px 11px; border-radius: var(--radius);
  background: var(--card); border: 1px solid var(--border); color: var(--fg1);
}
.suggestion:hover { border-color: var(--ring); background: color-mix(in oklch, var(--accent) 6%, var(--card)); }
.suggestion__label { font-size: 12.5px; font-weight: 600; line-height: 1.35; }

/* ---------- messages ---------- */
.msg { display: grid; gap: 8px; }
.msg--user { justify-items: end; }
.bubble-user {
  max-width: min(640px, 92%); padding: 10px 14px;
  border-radius: var(--radius-xl) var(--radius-xl) 4px var(--radius-xl);
  background: var(--primary); color: var(--primary-fg);
  font-size: 14px; line-height: 1.5; overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.msg__actions { display: flex; gap: 4px; opacity: 0; transition: opacity var(--dur-micro) var(--ease); }
.msg:hover .msg__actions, .msg:focus-within .msg__actions { opacity: 1; }
.action {
  border: 1px solid transparent; background: transparent; color: var(--fg3);
  font-family: var(--font-mono); font-size: 10px; letter-spacing: .05em;
  text-transform: uppercase; padding: 3px 6px; border-radius: 5px;
}
.action:hover { color: var(--fg1); background: var(--muted); border-color: var(--border); }
.assistant { display: grid; gap: 8px; width: 100%; }
.system-note {
  justify-self: start; max-width: min(640px, 92%);
  padding: 6px 10px; border-left: 2px solid var(--accent);
  font-family: var(--font-mono); font-size: 11px; line-height: 1.5;
  color: var(--fg2); background: color-mix(in oklch, var(--accent) 5%, var(--card));
  border-radius: 0 var(--radius) var(--radius) 0;
}
.assistant__head { display: flex; align-items: center; gap: 8px; }
.assistant__name { font-size: 12px; font-weight: 600; }
.assistant__meta { font-family: var(--font-mono); font-size: 10px; color: var(--fg3); text-transform: uppercase; letter-spacing: .06em; }

/* ---------- thinking card ---------- */
.thinking {
  border: 1px solid var(--border); border-radius: var(--radius); background: var(--card);
  overflow: hidden;
}
.thinking__head {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 8px 10px; background: transparent; border: 0; color: var(--fg2);
  font-family: var(--font-mono); font-size: 10.5px; letter-spacing: .08em; text-transform: uppercase;
  text-align: left;
}
.thinking__head:hover { color: var(--fg1); }
.thinking__spark { color: var(--accent); display: inline-flex; }
.thinking__title { flex: 1; }
.thinking__chev { color: var(--fg3); transition: transform var(--dur-micro) var(--ease); }
.thinking[data-open="true"] .thinking__chev { transform: rotate(180deg); }
.thinking__body { max-height: 0; overflow: hidden; transition: max-height var(--dur-fast) var(--ease); position: relative; }
.thinking[data-open="true"] .thinking__body { max-height: 200px; overflow-y: auto; }
.thinking__body::after {
  content: ""; position: sticky; bottom: 0; display: block; height: 18px;
  background: linear-gradient(transparent, var(--card));
}
.thinking__steps { margin: 0; padding: 2px 10px 10px; list-style: none; display: grid; gap: 6px; counter-reset: step; }
.thinking__step { display: grid; grid-template-columns: 22px 1fr; gap: 8px; align-items: start; font-size: 12px; color: var(--fg2); }
.thinking__step::before {
  counter-increment: step; content: counter(step);
  font-family: var(--font-mono); font-size: 10px; color: var(--fg3); text-align: right; padding-top: 1px;
}
.thinking__step[data-failed="true"] { color: var(--destructive); }
.thinking__step[data-failed="true"]::before { content: "!"; }
.thinking__step code { font-family: var(--font-mono); font-size: 11px; color: var(--accent); }

/* ---------- live dot / pre-token ---------- */
.live {
  display: flex; align-items: center; gap: 9px; padding: 10px 12px;
  border: 1px solid var(--border); border-radius: var(--radius); background: var(--card);
  color: var(--fg2); font-size: 12.5px;
}
.live-dot { position: relative; width: 8px; height: 8px; flex: 0 0 auto; }
.live-dot::before { content: ""; position: absolute; inset: 0; border-radius: 50%; background: var(--accent); }
.live-dot::after { content: ""; position: absolute; inset: 0; border-radius: 50%; background: var(--accent); animation: ping 1.5s var(--ease) infinite; }
@keyframes ping { 0% { transform: scale(1); opacity: .55; } 80%, 100% { transform: scale(2.6); opacity: 0; } }
.live__label { flex: 1; }
.live__elapsed { font-family: var(--font-mono); font-size: 10.5px; color: var(--fg3); }
.live__still { font-family: var(--font-mono); font-size: 10.5px; color: var(--fg3); }

/* ---------- answer card ---------- */
.answer { border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); padding: 12px 14px; }
.answer__head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.answer__head .mark { width: 16px; height: 16px; }
.markdown-content { font-size: 14.5px; line-height: 1.65; overflow-wrap: anywhere; }
.markdown-content > :first-child { margin-top: 0; }
.markdown-content > :last-child { margin-bottom: 0; }
.markdown-content p { margin: 0 0 10px; }
.markdown-content h1, .markdown-content h2, .markdown-content h3, .markdown-content h4 {
  margin: 16px 0 6px; font-weight: 600; letter-spacing: -0.01em; line-height: 1.3;
}
.markdown-content h1 { font-size: 18px; }
.markdown-content h2 { font-size: 15.5px; }
.markdown-content h3 { font-size: 14px; color: var(--fg2); }
.markdown-content ul, .markdown-content ol { margin: 0 0 10px; padding-left: 20px; }
.markdown-content li { margin: 3px 0; }
.markdown-content strong { font-weight: 650; }
.markdown-content code { font-family: var(--font-mono); font-size: .88em; background: var(--muted); padding: 1px 4px; border-radius: 4px; }
.markdown-content pre { background: var(--muted); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px; overflow-x: auto; }
.markdown-content pre code { background: none; padding: 0; }
.markdown-content blockquote { margin: 10px 0; padding: 2px 0 2px 12px; border-left: 2px solid var(--accent); color: var(--fg2); }
.markdown-content table { display: block; width: 100%; overflow-x: auto; border-collapse: collapse; margin: 0 0 10px; font-size: 13px; }
.markdown-content th, .markdown-content td { border: 1px solid var(--border); padding: 5px 8px; text-align: left; }
.markdown-content th { background: var(--muted); font-weight: 600; }
.markdown-content hr { border: 0; border-top: 1px solid var(--border); margin: 14px 0; }
.markdown-content a { overflow-wrap: anywhere; }

/* ---------- citations ---------- */
.cite {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 1.35em; height: 1.35em; padding: 0 .14em; margin: 0 .1em;
  border-radius: 999px; border: 0; vertical-align: super;
  background: var(--accent); color: var(--accent-fg);
  font-family: var(--font-mono); font-size: .7em; font-weight: 700; line-height: 1;
  text-decoration: none; cursor: pointer;
  transition: transform var(--dur-micro) var(--ease), filter var(--dur-micro) var(--ease);
}
.cite:hover { transform: scale(1.15); filter: brightness(1.05); }

/* ---------- sources strip ---------- */
.sources { border-top: 1px solid var(--border); margin-top: 11px; padding-top: 9px; display: grid; gap: 7px; }
.sources__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sources__list { display: flex; flex-wrap: wrap; gap: 5px; }
.source-chip {
  display: inline-flex; align-items: center; gap: 6px; max-width: 240px;
  min-height: 24px; padding: 2px 8px 2px 6px; border-radius: 6px;
  border: 1px solid var(--border); background: var(--bg); color: var(--fg2);
  font-size: 11.5px; text-align: left; cursor: pointer;
  transition: border-color var(--dur-micro) var(--ease), color var(--dur-micro) var(--ease), box-shadow var(--dur-micro) var(--ease);
}
.source-chip:hover, .source-chip:focus-visible {
  border-color: var(--accent); color: var(--fg1);
  box-shadow: 0 0 0 2px color-mix(in oklch, var(--accent) 22%, transparent);
}
.source-chip__index { font-family: var(--font-mono); font-size: 10px; color: var(--fg3); }
.source-chip__title { max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.badge {
  display: inline-flex; align-items: center; gap: 4px;
  height: 17px; padding: 0 6px; border-radius: 999px;
  font-family: var(--font-mono); font-size: 9.5px; letter-spacing: .06em;
  text-transform: uppercase; font-weight: 600; white-space: nowrap;
}
.badge[data-standing="proposed"] { background: var(--muted); color: var(--fg2); }
.badge[data-standing="corroborated"] { background: color-mix(in oklch, var(--info) 16%, var(--muted)); color: var(--info); }
.badge[data-standing="accepted"] { background: color-mix(in oklch, var(--success) 16%, var(--muted)); color: var(--success); }
.badge[data-standing="contested"] { background: color-mix(in oklch, var(--warning) 18%, var(--muted)); color: var(--warning); }
.badge[data-standing="superseded"], .badge[data-standing="retracted"] { background: var(--muted); color: var(--fg3); }
.badge--integrity { background: transparent; border: 1px solid var(--border); color: var(--fg3); }

.trace {
  display: flex; flex-wrap: wrap; align-items: center; gap: 5px 10px;
  font-family: var(--font-mono); font-size: 10.5px; color: var(--fg3);
  border-top: 1px solid var(--border); margin-top: 9px; padding-top: 7px;
}
.trace__sep { color: var(--border); }
.trace__dot { width: 5px; height: 5px; border-radius: 50%; background: var(--warning); display: inline-block; }
.answer__actions { display: flex; gap: 4px; justify-content: flex-end; margin-top: 6px; opacity: 0; transition: opacity var(--dur-micro) var(--ease); }
.answer:hover .answer__actions, .answer:focus-within .answer__actions { opacity: 1; }

/* ---------- composer ---------- */
.composer-wrap {
  flex: 0 0 auto; padding: 8px 14px calc(10px + env(safe-area-inset-bottom));
  background: linear-gradient(transparent, var(--bg) 26%);
  position: relative; z-index: 15;
}
.composer { width: min(768px, 100%); margin: 0 auto; display: grid; gap: 6px; }
.composer__modes { display: flex; gap: 5px; justify-content: center; }
.mode-pill {
  height: 22px; padding: 0 9px; border-radius: 999px; border: 1px solid var(--border);
  background: transparent; color: var(--fg3); font-family: var(--font-mono);
  font-size: 9.5px; letter-spacing: .08em; text-transform: uppercase;
}
.mode-pill[aria-pressed="true"] { background: var(--accent); color: var(--accent-fg); border-color: transparent; }
.composer__bar {
  display: flex; align-items: center; gap: 8px; min-height: 46px; padding: 5px 6px 5px 12px;
  border-radius: var(--radius-xl); border: 1px solid var(--border);
  background: var(--glass-composer);
  backdrop-filter: blur(24px) saturate(120%);
  box-shadow: var(--shadow-xl);
}
.composer__input {
  flex: 1; min-width: 0; height: 32px; border: 0; background: transparent;
  color: var(--fg1); font-size: 14px; outline: none;
}
.composer__input::placeholder { color: var(--fg3); }
.composer__scope {
  display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 8px;
  border-radius: 999px; border: 1px solid var(--border); background: var(--card);
  color: var(--fg2); font-family: var(--font-mono); font-size: 10px; letter-spacing: .04em;
  max-width: 160px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
}
.composer__scope::before { content: ""; width: 5px; height: 5px; border-radius: 50%; background: var(--accent); flex: 0 0 auto; }
.send {
  width: 34px; height: 34px; flex: 0 0 auto; border-radius: 999px; border: 0;
  background: color-mix(in oklch, var(--accent) 30%, var(--muted)); color: var(--fg3);
  display: inline-flex; align-items: center; justify-content: center;
  transition: background var(--dur-micro) var(--ease), box-shadow var(--dur-micro) var(--ease), transform var(--dur-micro) var(--ease);
}
.send:not(:disabled) { background: var(--accent); color: var(--accent-fg); box-shadow: 0 0 20px color-mix(in oklch, var(--accent) 35%, transparent); }
.send:not(:disabled):active { transform: scale(.96); }
.send:disabled { cursor: default; }
.stop {
  height: 30px; padding: 0 10px; border-radius: 999px; border: 1px solid color-mix(in oklch, var(--destructive) 45%, var(--border));
  background: color-mix(in oklch, var(--destructive) 18%, var(--card)); color: var(--destructive);
  font-family: var(--font-mono); font-size: 10px; letter-spacing: .06em; text-transform: uppercase;
}
.composer__caption { display: flex; align-items: center; justify-content: center; gap: 5px; font-family: var(--font-mono); font-size: 10.5px; color: var(--fg3); }
.composer__caption strong { color: var(--fg2); font-weight: 500; }

/* ---------- modal / drawer ---------- */
.modal {
  position: fixed; inset: 0; z-index: 60; display: grid; place-items: center;
  background: oklch(0 0 0 / .60); backdrop-filter: blur(3px);
  padding: 14px;
}
.modal[hidden] { display: none; }
.modal__panel {
  width: min(780px, 100%); max-width: 780px;
  max-height: calc(.85 * var(--pwa-vh) / var(--ui-scale));
  display: flex; flex-direction: column; overflow: hidden;
  border-radius: var(--radius-xl); border: 1px solid var(--border);
  background: var(--popover); box-shadow: var(--shadow-xl); padding: 16px 18px 0;
}
.modal__head, .modal__subbar { flex: 0 0 auto; }
.modal__body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 12px 0 16px; }
.modal__head { display: flex; align-items: flex-start; gap: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
.modal__glyph {
  width: 36px; height: 36px; flex: 0 0 auto; border-radius: 9px;
  background: color-mix(in oklch, var(--accent) 20%, var(--card));
  color: var(--accent); display: grid; place-items: center;
  font-family: var(--font-mono); font-size: 15px; font-weight: 700;
}
.modal__titles { flex: 1; min-width: 0; display: grid; gap: 2px; }
.modal__title { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: -0.01em; line-height: 1.3; overflow-wrap: anywhere; }
.modal__sub { font-family: var(--font-mono); font-size: 10.5px; color: var(--fg3); text-transform: uppercase; letter-spacing: .05em; overflow-wrap: anywhere; }

/* ---------- full-source document view ---------- */
.modal__subbar {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  padding: 8px 0; border-bottom: 1px solid var(--border);
}
.modal__subbar[hidden] { display: none; }
.modal__subbar-count {
  font-family: var(--font-mono); font-size: 10.5px; letter-spacing: .05em;
  text-transform: uppercase; color: var(--fg3);
}
.modal__subbar-spacer { flex: 1 1 auto; }
.inspector-tabs { display: flex; gap: 4px; margin-top: 12px; }
.inspector-tab {
  height: 24px; padding: 0 10px; border-radius: 999px; border: 1px solid var(--border);
  background: transparent; color: var(--fg3); cursor: pointer;
  font-family: var(--font-mono); font-size: 9.5px; letter-spacing: .08em; text-transform: uppercase;
}
.inspector-tab:hover { border-color: var(--ring); color: var(--fg1); }
.inspector-tab[aria-pressed="true"] { background: var(--accent); border-color: transparent; color: var(--accent-fg); }
.inspector-pane { margin-top: 10px; }
.source-doc { display: grid; gap: 10px; }
.source-doc__chunk {
  border-radius: var(--radius); border: 1px solid transparent; padding: 10px 12px;
  transition: opacity var(--dur-micro) var(--ease), background var(--dur-micro) var(--ease);
}
.source-doc__context { opacity: .6; border-color: var(--border); background: var(--bg); }
.source-doc__context:hover, .source-doc__context:focus-within { opacity: .9; }
.source-doc__highlight {
  opacity: 1;
  border: 1px solid color-mix(in oklch, var(--accent) 30%, var(--border));
  border-left: 3px solid var(--accent);
  background: color-mix(in oklch, var(--accent) 9%, transparent);
}
.source-doc__highlight .markdown-content, .source-doc__highlight { color: var(--fg1); }
.source-doc__mark {
  background: color-mix(in oklch, var(--accent) 26%, transparent);
  color: var(--fg1); padding: 0 2px; border-radius: 2px;
}
.modal__section { margin-top: 14px; display: grid; gap: 6px; }
.modal__section > .eyebrow { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.quote-box {
  border: 1px solid var(--border); border-left: 2px solid var(--accent);
  border-radius: var(--radius); background: var(--bg); padding: 10px 12px;
  font-size: 13.5px; line-height: 1.6; color: var(--fg2); max-height: 260px; overflow-y: auto;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.quote-box mark { background: color-mix(in oklch, var(--accent) 24%, transparent); color: var(--fg1); padding: 0 1px; border-radius: 2px; }
.quote-box .before, .quote-box .after { opacity: .55; }
.verified {
  display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 7px;
  border-radius: 999px; font-family: var(--font-mono); font-size: 9.5px;
  letter-spacing: .07em; text-transform: uppercase; font-weight: 600;
  background: color-mix(in oklch, var(--success) 16%, var(--muted)); color: var(--success);
}
.verified[data-ok="false"] { background: var(--muted); color: var(--fg3); }

.why-tree { display: grid; gap: 2px; font-size: 12.5px; }
.why-node { display: grid; gap: 3px; }
.why-row {
  display: flex; align-items: center; gap: 6px; width: 100%; text-align: left;
  padding: 4px 6px; border-radius: 5px; border: 1px solid transparent;
  background: transparent; color: var(--fg2);
}
button.why-row:hover { background: var(--muted); border-color: var(--border); color: var(--fg1); }
.why-row__id { font-family: var(--font-mono); font-size: 10px; color: var(--fg3); }
.why-row__label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.why-row__edge { font-family: var(--font-mono); font-size: 9px; text-transform: uppercase; letter-spacing: .06em; color: var(--fg3); }
.why-row[data-edge="weak"] { text-decoration: line-through; opacity: .7; }
.why-row[data-active="false"] { text-decoration: line-through; opacity: .5; }
.why-children { margin-left: 14px; padding-left: 10px; border-left: 1px solid var(--border); display: grid; gap: 2px; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--fg3); flex: 0 0 auto; }
.dot[data-standing="accepted"] { background: var(--success); }
.dot[data-standing="corroborated"] { background: var(--info); }
.dot[data-standing="contested"] { background: var(--warning); }
.dot[data-standing="proposed"] { background: var(--fg3); }
.dot[data-standing="retracted"], .dot[data-standing="superseded"] { background: var(--destructive); }

.contested-panel { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.claim {
  border: 1px solid color-mix(in oklch, var(--warning) 35%, var(--border));
  border-radius: var(--radius); background: color-mix(in oklch, var(--warning) 6%, var(--bg));
  padding: 9px 10px; display: grid; gap: 5px; font-size: 12.5px; line-height: 1.5;
}
.claim__author { font-family: var(--font-mono); font-size: 10px; color: var(--fg3); }
.claim__head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.belief-panel { border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg); padding: 10px 12px; display: grid; gap: 6px; }
.belief-panel__content { font-size: 13.5px; line-height: 1.55; }
.belief-panel__meta { display: flex; flex-wrap: wrap; gap: 5px 10px; font-family: var(--font-mono); font-size: 10px; color: var(--fg3); text-transform: uppercase; letter-spacing: .04em; }
.modal__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--border); }

.drawer {
  position: fixed; inset: 0 0 0 auto; width: min(440px, 100%); z-index: 70;
  background: var(--popover); border-left: 1px solid var(--border);
  box-shadow: var(--shadow-xl); transform: translateX(102%);
  transition: transform var(--dur-fast) var(--ease);
  display: flex; flex-direction: column;
}
.drawer[data-open="true"] { transform: none; }
.drawer__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 14px; border-bottom: 1px solid var(--border); }
.drawer__body { flex: 1; overflow-y: auto; padding: 14px; display: grid; gap: 12px; align-content: start; }
.field { display: grid; gap: 4px; }
.field > span { font-family: var(--font-mono); font-size: 10px; letter-spacing: .07em; text-transform: uppercase; color: var(--fg3); }
.input, .textarea {
  width: 100%; border-radius: var(--radius); border: 1px solid var(--input);
  background: var(--bg); color: var(--fg1); padding: 7px 9px; font-size: 13px;
}
.textarea { min-height: 120px; resize: vertical; font-family: var(--font-mono); font-size: 12px; line-height: 1.5; }
.input:focus, .textarea:focus { outline: 2px solid var(--ring); outline-offset: 1px; }
.recorded { border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); padding: 8px 10px; display: grid; gap: 3px; font-size: 12px; }
.recorded__id { font-family: var(--font-mono); font-size: 10.5px; color: var(--fg2); overflow-wrap: anywhere; }
.hint { font-size: 11.5px; color: var(--fg3); line-height: 1.5; }

.dialog {
  position: fixed; inset: 0; z-index: 80; display: grid; place-items: center;
  background: oklch(0 0 0 / .6); backdrop-filter: blur(3px); padding: 14px;
}
.dialog[hidden] { display: none; }
.dialog__panel { width: min(460px, 100%); background: var(--popover); border: 1px solid var(--border); border-radius: var(--radius-xl); box-shadow: var(--shadow-xl); padding: 16px; display: grid; gap: 10px; }
.dialog__title { margin: 0; font-size: 16px; font-weight: 650; }
.dialog__body { font-size: 13px; color: var(--fg2); line-height: 1.55; }
.dialog__body ul { margin: 6px 0; padding-left: 18px; }
.dialog__actions { display: flex; justify-content: flex-end; gap: 6px; }
.receipt { border: 1px solid color-mix(in oklch, var(--success) 35%, var(--border)); background: color-mix(in oklch, var(--success) 7%, var(--bg)); border-radius: var(--radius); padding: 10px; display: grid; gap: 4px; font-size: 12px; }
.receipt__line { font-family: var(--font-mono); font-size: 10.5px; color: var(--fg2); overflow-wrap: anywhere; }

.toast {
  position: fixed; left: 50%; bottom: 22px; transform: translate(-50%, 20px);
  z-index: 90; background: var(--popover); border: 1px solid var(--border);
  border-radius: var(--radius); box-shadow: var(--shadow-xl); padding: 8px 12px;
  font-size: 12.5px; color: var(--fg1); opacity: 0; pointer-events: none;
  transition: opacity var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
  max-width: min(480px, calc(100% - 28px));
}
.toast[data-show="true"] { opacity: 1; transform: translate(-50%, 0); }

.notice {
  display: flex; align-items: flex-start; gap: 7px; margin-top: 8px;
  font-size: 11.5px; color: var(--fg3); font-family: var(--font-mono);
  text-transform: uppercase; letter-spacing: .05em;
}
.notice--warn { color: var(--warning); }
.notice--error { color: var(--destructive); }

.spinner {
  width: 12px; height: 12px; border-radius: 50%; flex: 0 0 auto;
  border: 1.5px solid color-mix(in oklch, var(--accent) 30%, transparent);
  border-top-color: var(--accent); animation: spin .8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* ---------- bi-temporal as-of chip ---------- */
.composer { position: relative; }
.composer__asof {
  display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 8px;
  border-radius: 999px; border: 1px dashed var(--border); background: transparent;
  color: var(--fg3); font-family: var(--font-mono); font-size: 10px; letter-spacing: .04em;
  white-space: nowrap; flex: 0 0 auto;
}
.composer__asof:hover { border-color: var(--ring); color: var(--fg1); }
.composer__asof[data-active="true"] {
  border-style: solid; border-color: var(--ring); color: var(--accent);
  background: color-mix(in oklch, var(--accent) 10%, var(--card));
}
.composer__asof-key { color: var(--fg3); }
.composer__asof[data-active="true"] .composer__asof-key { color: var(--accent); }
.asof-pop {
  position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 25;
  width: min(290px, 100%); display: grid; gap: 8px;
  padding: 12px; border-radius: var(--radius); border: 1px solid var(--border);
  background: var(--popover); box-shadow: var(--shadow-xl);
}
.asof-pop[hidden] { display: none !important; }
.asof-pop__actions { display: flex; justify-content: flex-end; gap: 6px; }
.asof-badge {
  margin-left: auto; display: inline-flex; align-items: center; height: 17px; padding: 0 7px;
  border-radius: 999px; border: 1px solid color-mix(in oklch, var(--accent) 45%, var(--border));
  color: var(--accent); font-family: var(--font-mono); font-size: 9.5px;
  letter-spacing: .06em; text-transform: uppercase; font-weight: 600;
}

/* ---------- graph drawer ---------- */
.drawer--graph { z-index: 65; width: min(460px, 100%); }
.graph-audit {
  border: 1px solid color-mix(in oklch, var(--success) 32%, var(--border));
  border-radius: var(--radius); background: color-mix(in oklch, var(--success) 6%, var(--bg));
  padding: 9px 11px; display: grid; gap: 3px;
}
.graph-audit__meta { font-family: var(--font-mono); font-size: 10px; color: var(--fg3); letter-spacing: .03em; }
.graph-stats { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 5px; margin-top: 12px; }
.graph-stat {
  border: 1px solid var(--border); border-radius: var(--radius); background: var(--card);
  padding: 7px 4px; text-align: center;
}
.graph-stat__value { font-size: 15px; font-weight: 700; line-height: 1.1; }
.graph-stat__label { font-family: var(--font-mono); font-size: 8.5px; text-transform: uppercase; letter-spacing: .05em; color: var(--fg3); }
.graph-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.graph-chip {
  display: inline-flex; align-items: center; gap: 5px; min-height: 22px; padding: 1px 7px;
  border-radius: 6px; border: 1px solid var(--border); background: var(--bg);
  color: var(--fg2); font-size: 11.5px;
}
.graph-chip__kind { font-family: var(--font-mono); font-size: 8.5px; text-transform: uppercase; letter-spacing: .04em; color: var(--fg3); }
.graph-communities { display: grid; gap: 6px; }
.graph-community { border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); padding: 8px 10px; display: grid; gap: 3px; }
.graph-community__head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.graph-community__label { font-size: 12.5px; font-weight: 600; flex: 1; min-width: 0; }
.graph-community__entities { font-size: 11.5px; color: var(--fg2); line-height: 1.4; }
.graph-claim {
  display: grid; gap: 4px; width: 100%; text-align: left;
  border: 1px solid color-mix(in oklch, var(--warning) 32%, var(--border));
  border-radius: var(--radius); background: color-mix(in oklch, var(--warning) 5%, var(--bg));
  padding: 8px 10px; color: var(--fg1);
}
.graph-claim:hover { border-color: var(--ring); }
.graph-claim__content { font-size: 12px; line-height: 1.45; color: var(--fg2); }

/* ---------- image evidence ---------- */
.media-preview { display: grid; gap: 6px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg); padding: 8px; }
.media-preview[hidden] { display: none !important; }
.evidence-media { margin: 0; display: grid; gap: 5px; }
.evidence-thumb {
  max-width: 100%; max-height: 320px; border-radius: var(--radius);
  border: 1px solid var(--border); background: var(--bg); object-fit: contain;
}
.evidence-thumb--small { max-height: 150px; }
.evidence-media__caption { font-size: 11.5px; color: var(--fg2); line-height: 1.4; }
.media-hash {
  font-family: var(--font-mono); font-size: 9.5px; color: var(--fg3);
  letter-spacing: .03em; overflow-wrap: anywhere;
}

/* ---------- responsive ---------- */
@media (min-width: 900px) {
  .brand__sub { display: block; font-family: var(--font-mono); font-size: 9.5px; letter-spacing: .08em; text-transform: uppercase; color: var(--fg3); }
  .header { padding: 0 18px; }
  .thread { padding-top: 28px; }
}
@media (max-width: 720px) {
  .suggestions { grid-template-columns: 1fr; }
  .contested-panel { grid-template-columns: 1fr; }
  .header__cluster .pill--mode { display: none; }
  .composer__scope { max-width: 110px; }
  .bubble-user { max-width: 100%; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .001ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; scroll-behavior: auto !important; }
  .live-dot::after { display: none; }
}
`;
