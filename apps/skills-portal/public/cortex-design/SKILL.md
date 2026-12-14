---
name: cortex-design
version: "2.0.0"
description: Use this skill when generating UI for the Cortex v2 ecosystem — Bold Typography tokens, evidence-first components (standing badges, citation chips, abstention panels, as_of controls, lineage drawers), motion, and accessibility rules.
category: design
status: active
license: Apache-2.0
---

# Cortex Design — Generative UI Guidelines (v2)

Cortex v2 is a memory service with a hard epistemic contract. The visual language has to
make that contract legible: sharp, typographic, evidence-first, and honest about
uncertainty. This is not a component library; it is a set of tokens and patterns that
produce native-feeling dashboards, inspectors, and agent consoles.

## Core heuristics

1. **Sharpness over softness.** `border-radius: 0` everywhere — cards, buttons, inputs,
   modals. Precision over friendliness.
2. **Typography is the graphic.** Extreme scale contrast, tight tracking on display,
   wide tracking on labels. Inter Tight for text, JetBrains Mono for data, ids, badges,
   and numbers.
3. **Restrained dark-first palette.** Near-black `#0A0A0A` background, off-white
   `#FAFAFA` text, unified Cortex brand pair: primary `#E88E38` (`oklch(0.7267 0.1461 60.20)`)
   for primary interactive state, active nav, citation badges, and belief-critical emphasis,
   paired with secondary `#FAC56D` (`oklch(0.8532 0.1219 78.63)`) for hover highlights,
   active graph strokes/labels, secondary badges, and metric accents.
4. **Deliberate negative space.** Generous padding, large section gaps, asymmetric grids
   (7/5) over perfect symmetry, left-aligned by default.
5. **Depth without shadows.** Thin low-opacity borders, layered type, absolute-positioned
   ghost text. No drop shadows.
6. **Uncertainty is visible.** Every belief view shows standing, citations, and time.
   A UI that renders a confident paragraph over a `proposed` belief is off-brand.

## Typography tokens

| Token | Size | Weight | Tracking | Line height |
|---|---|---|---|---|
| Display XL | `clamp(4rem, 10vw, 10rem)` | 700 | `-0.06em` | 1 |
| Display | `clamp(2.5rem, 6vw, 6rem)` | 700 | `-0.04em` | 1.1 |
| Display Small | `clamp(2rem, 4vw, 4rem)` | 600 | `-0.04em` | 1.1 |
| Card title | `1.25rem` | 600 | `-0.02em` | 1.25 |
| Body | `1rem` | 400 | `-0.01em` | 1.6 |
| Caption | `0.8rem` | 400 | `0` | 1.5 |
| Section label | `0.7rem` mono | 600 | `0.2em` uppercase | — |
| Data / ids | `0.75rem` mono | 500 | `0.02em` | 1.4 |

```css
--tracking-tighter: -0.06em;
--tracking-tight: -0.04em;
--tracking-normal: -0.01em;
--tracking-wide: 0.05em;
--tracking-wider: 0.1em;
--tracking-widest: 0.2em;
```

## Colour tokens

```css
:root {
  --background: #0a0a0a;
  --foreground: #fafafa;
  --card: #0f0f0f;
  --muted: #1a1a1a;
  --muted-foreground: #737373;
  --border: #262626;
  --border-hover: #404040;
  --accent: #e88e38;            /* primary brand color — oklch(0.7267 0.1461 60.20) */
  --accent-secondary: #fac56d;  /* secondary brand color — oklch(0.8532 0.1219 78.63) */
  --accent-hover: #fac56d;
  --accent-foreground: #0a0a0a;

  /* semantic, for epistemic state only */
  --standing-proposed: #a3a3a3;
  --standing-corroborated: #7dd3fc;
  --standing-accepted: #e88e38;
  --standing-contested: #fac56d;
  --standing-superseded: #525252;
  --standing-retracted: #ef4444;

  --source-trusted: #22c55e;
  --source-verified: #7dd3fc;
  --source-agent: #fac56d;
  --source-untrusted: #ef4444;

  --radius: 0;
  --font-display: "Inter Tight", system-ui, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, monospace;
}
```

Use primary `#E88E38` (`--accent`) for primary CTAs, active tabs/nav, citation badges,
accepted standing, focus outlines, and the brand mark. Use secondary `#FAC56D`
(`--accent-secondary`) for CTA/link hover states, active graph node strokes and labels,
secondary metadata badges, live progress shimmer highlights, and display metric emphasis.
Semantic colours are never decorative. Use them only for standing and source class.
Do not use the primary accent for "success"; it means "interactive" and "accepted".

## Components

### Standing badge

Six states, six treatments. Never colour-only — pair with the word.

| State | Treatment |
|---|---|
| `proposed` | 1px dashed border, muted text |
| `corroborated` | 1px solid blue-grey border, normal text |
| `accepted` | filled accent, dark text |
| `contested` | split fill (primary `#E88E38` / secondary `#FAC56D` 50/50), label `CONTESTED` |
| `superseded` | muted, label with replacement link |
| `retracted` | muted, strikethrough text, evidence still viewable |

```html
<span class="badge badge--accepted" data-standing="accepted">ACCEPTED</span>
```

```css
.badge {
  font-family: var(--font-mono);
  font-size: 0.65rem;
  letter-spacing: 0.12em;
  padding: 0.1rem 0.4rem;
  border: 1px solid var(--border);
  border-radius: 0;
}
.badge--accepted { background: var(--accent); color: var(--accent-foreground); border-color: var(--accent); }
.badge--proposed { border-style: dashed; color: var(--muted-foreground); }
.badge--contested { background: linear-gradient(90deg, var(--accent) 50%, var(--standing-contested) 50%); color: var(--accent-foreground); }
```

### Citation chip

Source class icon + short source label + verification state.

- `cited: true` → solid chip, hover reveals the verbatim quote.
- `cited: false` → hollow chip, label `UNVERIFIED QUOTE`.
- Click → evidence drawer with `source_uri`, `retrieved_at`, `valid_at`, sha256.

```html
<button class="citation" data-cited="true">
  <span class="citation__dot" data-source="verified_internal"></span>
  meeting://2026-12-08/pricing
</button>
```

### Abstention panel

`nothing_known` is a designed state, not an empty list.

```
┌ NOTHING KNOWN ─────────────────────────────────────┐
│ scope team_product · as of 2026-12-01              │
│ searched: 5 arms · 0 grounded candidates           │
│ would answer: recording the December pricing notes │
│ [ record evidence ]  [ widen scope ]  [ drop as_of ]│
└────────────────────────────────────────────────────┘
```

Rules: name the scope and `as_of`; never auto-fill from model memory; offer the action
that would make the question answerable.

### as_of control

A monospace date scrubber with two readouts: `valid_at` (world time) and `recorded_at`
(system time). Presets: now, start of sprint, release date. When `as_of` is in the past,
the whole view gets a thin top rule in `--border-hover` and the label `HISTORICAL SNAPSHOT`.

### Lineage drawer

Right-hand drawer, 480 px, monospace tree, one row per node:

```
blf_01H  fact      accepted     2026-12-15  annual-first pricing
├─ ev_01H  verified_internal  strict   2026-12-08  meeting notes
└─ ev_01J  agent_derived      weak     2026-12-09  summary
```

Edge strength is labelled, not implied. `strict` edges are drawn solid, `weak` dashed.
Retracted ancestors are shown struck through — disappearing lineage is a lie.

### Evidence table

Dense, mono, sortable: `evidence_id`, `source_class`, `recorded_by`, `valid_at`,
`bytes`, `cited`. Row click opens the record; no modal-on-modal.

## Layout

- Page max-width 1200 px for dashboards, 720 px for reading surfaces.
- Grid: 12 columns, 24 px gutter, asymmetric splits (7/5, 8/4) for content/sidebar.
- Section separation: a 1 px `--border` rule plus 48 px vertical space. Not cards inside
  cards.
- Tables scroll horizontally rather than wrapping ids.

## Motion

| Interaction | Spec |
|---|---|
| Hover on interactive | border/text colour, 120 ms `ease-out` |
| Drawer open | translateX 16 px + opacity, 180 ms |
| Standing change | 240 ms cross-fade of the badge fill |
| New evidence arriving | single 400 ms accent flash on the row, then settle |
| Modal | 160 ms opacity only — no scale bounce |

No parallax, no spring physics, no skeleton shimmer longer than 400 ms. Respect
`prefers-reduced-motion: reduce` by dropping all transforms.

## Accessibility

- Contrast: body text ≥ 4.5:1 on `--background`; standing badges always carry text.
- Never encode standing only by colour or only by icon.
- Focus ring: 1 px accent outline with 2 px offset; sharp, visible.
- Keyboard: evidence drawer and modal trap focus, `Esc` closes, `j`/`k` in tables.
- `as_of` is a real form control with a label, not a canvas widget.

## Anti-patterns

- Rounded cards, drop shadows, gradients as decoration.
- A single "Ask" input that returns a paragraph with no citations.
- Hiding `contested` beliefs behind a filter that defaults to off.
- Showing summaries at the same weight as primary evidence.
- Using red for anything other than `retracted`/`untrusted_external`.
- Animating numbers that are still loading.

## Starter snippet

```tsx
<article className="belief">
  <header>
    <span className="badge badge--corroborated">CORROBORATED</span>
    <time dateTime={belief.validAt}>{formatDate(belief.validAt)}</time>
  </header>
  <p className="belief__claim">{belief.content}</p>
  <footer>
    {belief.citations.map((citation) => (
      <CitationChip key={citation.evidenceId} citation={citation} />
    ))}
  </footer>
</article>
```
