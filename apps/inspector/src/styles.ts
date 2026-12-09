/** Cortex Inspector stylesheet — sharp, dark-first, zero external dependencies. */

export const INSPECTOR_CSS = `
:root {
  --bg: #0a0a0b;
  --panel: #0f0f11;
  --panel-2: #141417;
  --ink: #f5f5f4;
  --ink-dim: #b9b9bf;
  --muted: #8a8a90;
  --line: #232327;
  --line-strong: #35353c;
  --accent: #f97316;
  --accent-hot: #ff6b00;
  --accent-ink: #0a0a0b;
  --ok: #22c55e;
  --sky: #38bdf8;
  --amber: #fbbf24;
  --danger: #ef4444;
  --mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --sans: "Inter Tight", Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
  --radius: 0;
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html { background: var(--bg); }
body {
  margin: 0;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 16px;
  line-height: 1.5;
  letter-spacing: -0.01em;
  -webkit-font-smoothing: antialiased;
}
a { color: var(--accent); text-decoration: none; }
a:hover, a:focus-visible { text-decoration: underline; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.skip-link {
  position: absolute; left: 16px; top: -60px; z-index: 60;
  background: var(--accent); color: var(--accent-ink);
  padding: 8px 14px; font-family: var(--mono); font-size: 0.72rem;
  letter-spacing: 0.12em; text-transform: uppercase;
}
.skip-link:focus { top: 16px; }
.topbar {
  display: flex; flex-wrap: wrap; gap: 20px 32px; align-items: flex-end;
  justify-content: space-between;
  padding: 22px clamp(16px, 3vw, 40px) 18px;
  border-bottom: 1px solid var(--line);
  background: linear-gradient(180deg, #0d0d0f 0%, var(--bg) 100%);
}
.brand { display: flex; gap: 16px; align-items: flex-end; min-width: 0; }
.brand__mark {
  width: 14px; height: 48px; flex: none;
  background: linear-gradient(180deg, var(--accent) 0%, var(--accent-hot) 55%, transparent 55%);
  border: 1px solid var(--accent);
}
.brand__title {
  margin: 0; font-size: clamp(2rem, 4vw, 3.2rem); font-weight: 700;
  letter-spacing: -0.05em; line-height: 0.95;
}
.brand__title span { color: var(--accent); }
.eyebrow {
  margin: 0 0 6px; font-family: var(--mono); font-size: 0.66rem; font-weight: 600;
  letter-spacing: 0.22em; text-transform: uppercase; color: var(--muted);
}
.topbar__controls { display: flex; flex-wrap: wrap; gap: 14px; align-items: flex-end; }
.field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.field__label {
  font-family: var(--mono); font-size: 0.62rem; font-weight: 600;
  letter-spacing: 0.18em; text-transform: uppercase; color: var(--muted);
}
.input {
  appearance: none; border: 1px solid var(--line-strong); border-radius: var(--radius);
  background: var(--panel); color: var(--ink);
  font-family: var(--sans); font-size: 0.9rem; padding: 9px 11px; min-width: 0;
}
.input:hover { border-color: #4a4a52; }
.input:focus { border-color: var(--accent); outline: 1px solid var(--accent); outline-offset: 0; }
.input--mono { font-family: var(--mono); font-size: 0.78rem; letter-spacing: 0.02em; }
.input--scope { width: clamp(160px, 20vw, 240px); }
.input--token { width: clamp(140px, 16vw, 200px); }
textarea.input { resize: vertical; line-height: 1.5; }
.status {
  display: inline-flex; align-items: center; gap: 8px; height: 38px;
  padding: 0 12px; border: 1px solid var(--line-strong);
  font-family: var(--mono); font-size: 0.64rem; letter-spacing: 0.14em;
  text-transform: uppercase; color: var(--muted); white-space: nowrap;
}
.status__dot { width: 7px; height: 7px; background: var(--muted); flex: none; }
.tier-badge {
  display: inline-flex; align-items: center; gap: 8px; height: 38px;
  padding: 0 12px; border: 1px solid var(--line-strong);
  font-family: var(--mono); font-size: 0.62rem; letter-spacing: 0.12em;
  text-transform: uppercase; color: var(--muted); white-space: nowrap;
}
.tier-badge__dot { width: 7px; height: 7px; background: var(--muted); flex: none; }
.tier-badge[data-tier="local"] { color: var(--ok); border-color: rgba(34,197,94,0.45); }
.tier-badge[data-tier="local"] .tier-badge__dot { background: var(--ok); }
.tier-badge[data-tier="hybrid"] { color: var(--sky); border-color: rgba(56,189,248,0.45); }
.tier-badge[data-tier="hybrid"] .tier-badge__dot { background: var(--sky); }
.tier-badge[data-tier="stack"] { color: var(--accent); border-color: rgba(249,115,22,0.5); }
.tier-badge[data-tier="stack"] .tier-badge__dot { background: var(--accent); }
.toggle {
  display: inline-flex; align-items: center; gap: 9px; height: 38px;
  border: 1px dashed var(--line-strong); padding: 0 12px; cursor: pointer;
  font-family: var(--mono); font-size: 0.62rem; letter-spacing: 0.1em;
  text-transform: uppercase; color: var(--muted);
}
.toggle:hover { border-color: var(--accent); color: var(--ink-dim); }
.toggle input { accent-color: var(--accent); width: 14px; height: 14px; margin: 0; }
.toggle:has(input:checked) { border-style: solid; border-color: var(--accent); color: var(--accent); }
.status[data-state="online"] { color: var(--ok); border-color: rgba(34,197,94,0.45); }
.status[data-state="online"] .status__dot { background: var(--ok); }
.status[data-state="offline"] { color: var(--danger); border-color: rgba(239,68,68,0.5); }
.status[data-state="offline"] .status__dot { background: var(--danger); }
.status[data-state="busy"] .status__dot { background: var(--accent); animation: pulse 1s infinite; }
.tabs {
  display: flex; flex-wrap: wrap; gap: 0; border-bottom: 1px solid var(--line);
  padding: 0 clamp(16px, 3vw, 40px); background: var(--bg);
  position: sticky; top: 0; z-index: 20;
}
.tab {
  appearance: none; background: transparent; color: var(--muted); border: 0;
  border-bottom: 2px solid transparent; border-radius: 0; cursor: pointer;
  font-family: var(--sans); font-size: 0.92rem; font-weight: 500; letter-spacing: -0.01em;
  padding: 16px 20px 14px; display: inline-flex; gap: 10px; align-items: baseline;
}
.tab__index { font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.16em; color: #5a5a62; }
.tab:hover { color: var(--ink-dim); background: #101013; }
.tab[aria-selected="true"] { color: var(--ink); border-bottom-color: var(--accent); }
.tab[aria-selected="true"] .tab__index { color: var(--accent); }
.main { flex: 1; width: 100%; padding: clamp(18px, 3vw, 36px) clamp(16px, 3vw, 40px) 48px; }
.view { display: flex; flex-direction: column; gap: 24px; max-width: 1680px; margin: 0 auto; }
.view.is-active { display: flex; }
.view__head { display: flex; flex-wrap: wrap; gap: 16px 28px; align-items: flex-end; justify-content: space-between; }
.view__title { margin: 0; font-size: clamp(1.5rem, 2.6vw, 2.3rem); font-weight: 600; letter-spacing: -0.04em; line-height: 1.02; }
.view__sub { margin: 8px 0 0; color: var(--muted); font-size: 0.92rem; max-width: 70ch; }
.toolbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; }
.btn {
  appearance: none; border: 1px solid var(--line-strong); border-radius: var(--radius);
  background: var(--panel-2); color: var(--ink); cursor: pointer;
  font-family: var(--mono); font-size: 0.68rem; font-weight: 600;
  letter-spacing: 0.12em; text-transform: uppercase; padding: 10px 14px;
  display: inline-flex; align-items: center; gap: 8px;
}
.btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.btn:disabled { opacity: 0.4; cursor: not-allowed; }
.btn--accent { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.btn--accent:hover:not(:disabled) { background: var(--accent-hot); border-color: var(--accent-hot); color: var(--accent-ink); }
.btn--danger { border-color: rgba(239,68,68,0.55); color: #fca5a5; }
.btn--danger:hover:not(:disabled) { border-color: var(--danger); color: var(--danger); }
.btn--small { padding: 6px 9px; font-size: 0.6rem; }
.panel { border: 1px solid var(--line); background: var(--panel); border-radius: var(--radius); }
.panel__head {
  display: flex; flex-wrap: wrap; gap: 8px 16px; justify-content: space-between; align-items: center;
  padding: 12px 16px; border-bottom: 1px solid var(--line); background: #0d0d0f;
}
.panel__title { margin: 0; font-family: var(--mono); font-size: 0.66rem; font-weight: 600; letter-spacing: 0.18em; text-transform: uppercase; color: var(--ink-dim); }
.panel__body { padding: 16px; }
.mono { font-family: var(--mono); font-size: 0.74rem; letter-spacing: 0.02em; }
.muted { color: var(--muted); }
.small { font-size: 0.72rem; }
.graph-shell {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(320px, 400px);
  gap: 1px; background: var(--line); border: 1px solid var(--line);
  min-height: min(66vh, 760px);
}
.canvas-wrap { position: relative; background: radial-gradient(circle at 50% 40%, #131317 0%, #0b0b0d 70%); min-height: 480px; overflow: hidden; }
#graph-canvas { display: block; width: 100%; height: 100%; cursor: grab; touch-action: none; }
#graph-canvas:active { cursor: grabbing; }
.graph-hint {
  position: absolute; left: 14px; bottom: 14px; z-index: 4;
  font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.12em;
  color: var(--muted); background: rgba(10,10,11,0.85); border: 1px solid var(--line);
  padding: 7px 10px; pointer-events: none; max-width: 80%;
}
.graph-zoom { position: absolute; right: 14px; bottom: 14px; z-index: 5; display: flex; gap: 4px; }
.graph-zoom .btn { padding: 6px 9px; }
.legend { display: flex; flex-wrap: wrap; gap: 8px 18px; align-items: center; }
.legend__item { display: inline-flex; gap: 7px; align-items: center; font-family: var(--mono); font-size: 0.62rem; letter-spacing: 0.08em; color: var(--muted); text-transform: uppercase; }
.legend__shape { width: 12px; height: 12px; flex: none; display: inline-block; }
.shape--evidence { background: #e5e5e5; }
.shape--entity { background: #52525b; border-radius: 50%; }
.shape--belief { background: transparent; border: 2px solid var(--accent); transform: rotate(45deg); width: 10px; height: 10px; }
.stats-strip { display: flex; flex-wrap: wrap; gap: 1px; background: var(--line); border: 1px solid var(--line); }
.stat { flex: 1 1 120px; background: var(--panel); padding: 12px 14px; min-width: 0; }
.stat__label { font-family: var(--mono); font-size: 0.58rem; letter-spacing: 0.16em; text-transform: uppercase; color: var(--muted); }
.stat__value { font-family: var(--mono); font-size: 1.5rem; font-weight: 600; letter-spacing: -0.02em; margin-top: 4px; }
.inspector { display: flex; flex-direction: column; background: var(--panel); min-height: 0; max-height: min(66vh, 760px); }
.inspector__head { padding: 14px 16px; border-bottom: 1px solid var(--line); background: #0d0d0f; display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center; }
.inspector__body { padding: 16px; overflow: auto; display: flex; flex-direction: column; gap: 16px; }
.cluster-panel { border-bottom: 1px solid var(--line); background: #0c0c0e; padding: 12px 16px; max-height: 42%; overflow: auto; }
.cluster-panel__head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.cluster-panel__head .section-label { margin: 0; }
.cluster-list { display: flex; flex-direction: column; gap: 1px; background: var(--line); border: 1px solid var(--line); }
.cluster-row { display: flex; align-items: center; gap: 10px; background: var(--panel); padding: 9px 11px; min-width: 0; }
.cluster-swatch { width: 9px; height: 24px; flex: none; background: var(--muted); }
.cluster-row__body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.cluster-row__title { font-family: var(--mono); font-size: 0.68rem; color: var(--ink); letter-spacing: 0.03em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cluster-row__meta { font-family: var(--mono); font-size: 0.56rem; color: var(--muted); letter-spacing: 0.08em; text-transform: uppercase; }
.cluster-row .btn { padding: 4px 7px; font-size: 0.56rem; }
.sync-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 20px; align-items: start; }
.panel-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 20px; align-items: start; }
.dropzone {
  border: 1px dashed var(--line-strong); background: #0c0c0e; padding: 26px 18px;
  display: flex; flex-direction: column; gap: 10px; align-items: center; text-align: center;
  cursor: pointer; transition: border-color 120ms ease, background 120ms ease;
}
.dropzone:hover, .dropzone.is-over { border-color: var(--accent); background: rgba(249,115,22,0.06); }
.dropzone:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.dropzone__title {
  margin: 0; font-family: var(--mono); font-size: 0.72rem; font-weight: 600;
  letter-spacing: 0.18em; color: var(--ink);
}
.dropzone__summary {
  margin: 12px 0 0; font-family: var(--mono); font-size: 0.62rem; letter-spacing: 0.12em;
  text-transform: uppercase; color: var(--muted);
}
.progress {
  position: relative; height: 10px; background: var(--panel-2);
  border: 1px solid var(--line-strong); overflow: hidden;
}
.progress__bar { display: block; height: 100%; width: 0%; background: var(--accent); transition: width 240ms ease; }
.ingest-error { border-left: 2px solid var(--danger); padding: 6px 10px; display: flex; flex-direction: column; gap: 4px; }
.ingest-error .small { margin: 0; }
.sync-col { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.sync-col .toolbar { gap: 10px; }
.sync-result:empty { display: none; }
.sync-result { border-top: 1px solid var(--line); padding-top: 10px; }
.sync-counts { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 1px; background: var(--line); border: 1px solid var(--line); margin-bottom: 10px; }
.inspector__empty { margin: auto; padding: 32px 20px; text-align: center; color: var(--muted); font-family: var(--mono); font-size: 0.68rem; letter-spacing: 0.12em; line-height: 1.9; }
.badge {
  display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--line-strong);
  font-family: var(--mono); font-size: 0.6rem; font-weight: 600;
  letter-spacing: 0.12em; text-transform: uppercase; padding: 3px 7px;
  color: var(--ink-dim); background: transparent; white-space: nowrap;
}
.badge[data-standing="accepted"] { color: #052e16; background: var(--ok); border-color: var(--ok); }
.badge[data-standing="corroborated"] { color: var(--sky); border-color: rgba(56,189,248,0.55); }
.badge[data-standing="proposed"] { color: var(--amber); border-color: rgba(251,191,36,0.5); border-style: dashed; }
.badge[data-standing="contested"] { color: #fed7aa; border-color: var(--accent); background: rgba(249,115,22,0.16); }
.badge[data-standing="superseded"] { color: var(--muted); }
.badge[data-standing="retracted"] { color: #fca5a5; border-color: rgba(239,68,68,0.5); text-decoration: line-through; }
.badge--type { color: var(--muted); border-style: dotted; }
.section-label { font-family: var(--mono); font-size: 0.58rem; letter-spacing: 0.18em; text-transform: uppercase; color: var(--muted); margin: 0 0 8px; }
.kv { display: grid; grid-template-columns: minmax(90px, 34%) minmax(0, 1fr); gap: 6px 12px; margin: 0; }
.kv dt { font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); padding-top: 2px; }
.kv dd { margin: 0; font-family: var(--mono); font-size: 0.7rem; word-break: break-word; color: var(--ink-dim); }
.chain { border-left: 1px solid var(--line-strong); padding: 2px 0 2px 14px; display: flex; flex-direction: column; gap: 8px; }
.chain__head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.chain__claim { margin: 0; font-size: 0.86rem; color: var(--ink); }
.chain__edge { border: 1px solid var(--line); background: #0c0c0e; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
.chain__edge.is-inactive { opacity: 0.55; border-style: dashed; }
.chain__edge-label { font-family: var(--mono); font-size: 0.58rem; letter-spacing: 0.08em; color: var(--muted); text-transform: uppercase; }
.quote { margin: 0; border-left: 2px solid var(--accent); background: rgba(249,115,22,0.06); padding: 8px 11px; font-size: 0.84rem; color: var(--ink-dim); }
.quote cite { display: block; margin-top: 6px; font-family: var(--mono); font-style: normal; font-size: 0.58rem; color: var(--muted); word-break: break-all; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
.group { border: 1px solid var(--line); background: var(--panel); }
.group__head { display: flex; flex-wrap: wrap; gap: 8px 18px; justify-content: space-between; align-items: center; padding: 12px 16px; border-bottom: 1px solid var(--line); background: #0d0d0f; }
.group__claims { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1px; background: var(--line); }
.claim-card { background: var(--panel); padding: 16px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.claim-card__top { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
.claim-card__content { margin: 0; font-size: 0.95rem; letter-spacing: -0.01em; }
.claim-card__citations { display: flex; flex-direction: column; gap: 6px; }
.recall-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 20px; align-items: start; }
.result-card { border: 1px solid var(--line); background: var(--panel); padding: 14px; display: flex; flex-direction: column; gap: 9px; }
.result-card + .result-card { margin-top: 10px; }
.result-card__top { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
.result-card__content { margin: 0; font-size: 0.9rem; }
.result-card__meta { font-family: var(--mono); font-size: 0.62rem; color: var(--muted); word-break: break-all; }
.empty { border: 1px dashed var(--line-strong); padding: 26px 18px; text-align: center; font-family: var(--mono); font-size: 0.68rem; letter-spacing: 0.1em; color: var(--muted); text-transform: uppercase; }
.abstain { border: 1px solid var(--amber); background: rgba(251,191,36,0.05); padding: 22px; }
.abstain__title { margin: 0 0 6px; font-family: var(--mono); font-size: 0.8rem; letter-spacing: 0.2em; color: var(--amber); }
.fence { margin: 0; border: 1px solid var(--line); background: #08080a; padding: 14px; overflow: auto; max-height: 360px; font-family: var(--mono); font-size: 0.7rem; line-height: 1.6; color: #c9c9cf; white-space: pre-wrap; word-break: break-word; }
.timing { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 0.68rem; }
.timing th, .timing td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--line); }
.timing th { color: var(--muted); font-weight: 500; letter-spacing: 0.1em; text-transform: uppercase; font-size: 0.58rem; }
.timing td:last-child, .timing th:last-child { text-align: right; }
.data-table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 0.66rem; }
.data-table th, .data-table td { text-align: left; padding: 7px 9px; border-bottom: 1px solid var(--line); vertical-align: top; }
.data-table th { color: var(--muted); font-weight: 500; letter-spacing: 0.1em; text-transform: uppercase; font-size: 0.56rem; }
.data-table td { color: var(--ink-dim); word-break: break-word; }
.card-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 20px; align-items: start; }
.audit-hero { border: 1px solid var(--line); padding: 24px; display: flex; flex-wrap: wrap; gap: 18px; align-items: center; justify-content: space-between; background: var(--panel); }
.audit-hero--ok { border-color: rgba(34,197,94,0.5); background: rgba(34,197,94,0.05); }
.audit-hero--fail { border-color: rgba(239,68,68,0.55); background: rgba(239,68,68,0.05); }
.audit-hero__title { margin: 0; font-size: clamp(1.4rem, 2.4vw, 2rem); letter-spacing: -0.04em; }
.audit-hero__title--ok { color: var(--ok); }
.audit-hero__title--fail { color: var(--danger); }
.toast {
  position: fixed; right: 20px; bottom: 20px; z-index: 80; max-width: min(420px, calc(100vw - 40px));
  border: 1px solid var(--line-strong); border-left: 3px solid var(--accent);
  background: #101013; color: var(--ink); padding: 12px 16px;
  font-family: var(--mono); font-size: 0.7rem; line-height: 1.6;
  box-shadow: 0 12px 40px rgba(0,0,0,0.5);
  opacity: 0; transform: translateY(8px); transition: opacity 160ms ease, transform 160ms ease;
  pointer-events: none;
}
.toast.is-visible { opacity: 1; transform: translateY(0); }
.toast[data-kind="error"] { border-left-color: var(--danger); }
.toast[data-kind="ok"] { border-left-color: var(--ok); }
.dialog {
  border: 1px solid var(--line-strong); background: var(--panel); color: var(--ink);
  padding: 0; width: min(560px, calc(100vw - 32px)); max-height: 86vh;
}
.dialog::backdrop { background: rgba(0,0,0,0.7); }
.dialog__form { padding: 22px; display: flex; flex-direction: column; gap: 16px; }
.dialog__title { margin: 0; font-size: 1.35rem; letter-spacing: -0.03em; }
.dialog__body { display: flex; flex-direction: column; gap: 8px; font-size: 0.88rem; color: var(--ink-dim); }
.dialog__body p { margin: 0; }
.dialog__actions { display: flex; justify-content: flex-end; gap: 10px; }
.loading { display: flex; align-items: center; gap: 10px; font-family: var(--mono); font-size: 0.66rem; letter-spacing: 0.14em; text-transform: uppercase; color: var(--muted); }
.spinner { width: 12px; height: 12px; border: 2px solid var(--line-strong); border-top-color: var(--accent); animation: spin 700ms linear infinite; }
.footer {
  border-top: 1px solid var(--line); padding: 16px clamp(16px, 3vw, 40px);
  display: flex; flex-wrap: wrap; gap: 8px 24px; justify-content: space-between;
  font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.1em;
  text-transform: uppercase; color: #5a5a62;
}
.visually-hidden {
  position: absolute !important; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
.time-travel {
  display: flex; flex-direction: column; gap: 7px; min-width: 0;
  border: 1px dashed var(--line-strong); background: #0c0c0e; padding: 9px 11px;
}
.time-travel:hover { border-color: #4a4a52; }
.time-travel__row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.pill-row { display: inline-flex; gap: 4px; }
.pill {
  appearance: none; border: 1px solid var(--line-strong); background: var(--panel-2);
  color: var(--muted); cursor: pointer; font-family: var(--mono); font-size: 0.58rem;
  font-weight: 600; letter-spacing: 0.1em; padding: 5px 8px; text-transform: uppercase;
}
.pill:hover { border-color: var(--accent); color: var(--ink-dim); }
.pill.is-active { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.input--date { width: 10.5rem; }
.toggle--compact { height: 32px; padding: 0 9px; font-size: 0.56rem; }
.toggle--compact input { width: 12px; height: 12px; }
.asof-badge {
  margin: 0; font-family: var(--mono); font-size: 0.56rem; letter-spacing: 0.12em;
  text-transform: uppercase; color: var(--muted);
}
.asof-badge[data-state="history"] { color: var(--amber); }
.asof-results {
  display: flex; flex-direction: column; gap: 10px;
  border-left: 3px solid var(--amber); padding-left: 12px;
}
.asof-results[hidden] { display: none !important; }
.asof-results .eyebrow { color: var(--amber); }
.asof-results .result-card__content { font-size: 0.86rem; }
.media {
  border: 1px solid var(--line); background: #0c0c0e; padding: 10px;
  display: flex; flex-direction: column; gap: 8px;
}
.media__head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
.media__head .section-label { margin: 0; }
.media__frame { margin: 0; border: 1px solid var(--line-strong); background: #08080a; padding: 6px; }
.media__thumb { display: block; width: 100%; max-height: 280px; object-fit: contain; }
.media__erased {
  border: 1px dashed rgba(239,68,68,0.55); padding: 14px; text-align: center;
  font-family: var(--mono); font-size: 0.68rem; letter-spacing: 0.14em; color: var(--danger);
}
.media__blocked {
  border: 1px dashed var(--amber); padding: 12px; text-align: center;
  font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.1em; color: var(--amber);
}
.badge--hash { font-size: 0.52rem; letter-spacing: 0.06em; }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
@media (max-width: 1180px) {
  .graph-shell { grid-template-columns: minmax(0, 1fr); }
  .inspector { max-height: none; border-top: 1px solid var(--line); }
  .canvas-wrap { min-height: 58vh; }
}
@media (max-width: 720px) {
  .topbar { align-items: flex-start; }
  .topbar__controls { width: 100%; }
  .field, .input--scope, .input--token { width: 100%; }
  .tab { padding: 13px 12px; font-size: 0.82rem; }
  .tab__index { display: none; }
  .view__head { align-items: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .spinner, .status__dot { animation: none; }
  .toast { transition: none; }
}
`;
