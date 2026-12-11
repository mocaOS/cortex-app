# Cortex Skills Portal (`apps/skills-portal`)

`cortexskills.org` — the skill portal and the machine-readable manifest for Cortex v2.
Absorbed from the former `cortex-skills` repository; that repo does not survive.

## Serving contract (load-bearing — do not break)

| URL | Behaviour |
|---|---|
| `/SKILL.md` | Root skill, Markdown |
| `/{skill}/SKILL.md` | Sub-skill, Markdown (`text/markdown; charset=utf-8`, CORS `*`) |
| `/{skill}` | Rewrite to `/{skill}/SKILL.md` (see `vercel.json`) |
| `/index.json` | Manifest, CORS `*`, `Cache-Control: public, max-age=300` |
| `/llms.txt`, `/robots.txt` | Static, served as-is |

Every installed agent fetches these URLs directly. Changing a path, dropping CORS, or
changing the Markdown content type breaks installs silently.

## One source of truth

```
public/<skill>/SKILL.md   ──build-manifest.mjs──▶  public/index.json
                          └──────────────────────▶  src/data/skills.generated.ts
```

- `scripts/build-manifest.mjs` parses SKILL.md frontmatter (`name`, `version`,
  `description`, `category`, `status`) and fails non-zero if an active skill is missing a
  required field, declares an unknown category/status, or a `public/` directory has no
  `SKILL.md`.
- It hashes every distributable file (sha256 + bytes) and emits `manifest_version: 2`.
  The catalogue is active-only: every `public/<skill>/` folder is a served skill, and
  `totals.archived` stays `0`.
- It writes the portal catalogue. `src/data/skills.ts` only re-exports it — never
  hand-maintain a second catalogue.

```bash
node scripts/build-manifest.mjs           # write both artifacts
node scripts/build-manifest.mjs --check   # exit 1 if the tree is stale
```

Regeneration is byte-identical. CI regenerates, re-hashes, and fails if the committed
artifacts differ.

## Scripts

| Script | Purpose |
|---|---|
| `npm run manifest` | Regenerate `public/index.json` + `src/data/skills.generated.ts` |
| `npm run check:manifest` | Verify committed artifacts are current |
| `npm run dev` | Next dev server |
| `npm run build` | Manifest, then production build |
| `npm run lint` | ESLint |

## Adding or changing a skill

1. Create/edit `public/<slug>/SKILL.md` with complete frontmatter:

   ```yaml
   ---
   name: <slug>
   version: "2.0.0"
   description: <one line, >= 20 chars>
   category: core | features | harnesses | ecosystem | design
   status: active
   ---
   ```

2. Add it to the routing table in `public/SKILL.md` and to `public/llms.txt`.
3. Run `npm run manifest` and commit the two generated artifacts with the skill.
4. `npm run check:manifest` must exit 0.

Every skill under `public/<slug>/SKILL.md` declares `status: active`; the portal lists
exactly those folders, so a removed skill disappears from the UI and from `index.json`.

## Dependencies

The portal is a workspace member (`apps/*`). Its Next/React dependencies must be present
in the root lockfile; after adding any dependency, run `bun install` at the repository
root and commit the updated `bun.lock` — CI installs with `--frozen-lockfile`.
