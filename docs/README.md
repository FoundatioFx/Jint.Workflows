# Jint.Workflows Documentation

VitePress source for the Jint.Workflows documentation site.

## Run locally

```bash
cd docs
npm install
npm run dev
```

Available at `http://localhost:5173/`.

## Build

```bash
npm run build
```

Output: `docs/.vitepress/dist`.

## Structure

- `index.md` — home hero and FAQ
- `guide/*.md` — guide pages
- `examples/*.md` — one page per playground example; scripts are imported from `../playground/examples/`
- `.vitepress/config.ts` — navigation, theme, search, llms.txt generation
- `.vitepress/theme/` — Mermaid diagrams and the "Copy page" button

`npm run playground:build` builds the playground into `public/playground/` (git-ignored), served at `/playground/`.

Deployed via `.github/workflows/docs.yml` on tag push.
