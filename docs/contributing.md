# Contributing to the docs

These docs are built with [Docusaurus](https://docusaurus.io/). The markdown pages and the site tooling both live in this `docs/` folder.

## Running locally
From the repo root:

```bash
npm run docs         # dev server: this checkout's docs live-reload at http://localhost:3000/roku-deploy/, and every other version builds in the background
npm run build-docs   # the full site with every version, into docs/build
```

Both commands run `npm install` in `docs/` first, so there's no separate install step. To preview the full build like production, run `npm run serve` in `docs/` after `build-docs`.

Search is indexed from the built pages. `npm run docs` builds that index in the background (about 30 seconds), at startup and again a few seconds after you stop editing, and reloads the page each time it's ready. Each version searches its own pages.

Other versions are built from their branches (`origin/v4`, ...), so run `git fetch` first if you want them to be current.

## Writing docs
- Add or edit a `.md` file in this folder. Regular GitHub-flavored markdown works, and the first `# heading` becomes the page title.
- Link to other pages with relative links like `[options](reference/options.md)`, same as on GitHub.
- GitHub alerts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`) render as callout boxes on the site.
- Code blocks are highlighted at build time by [Shiki](https://shiki.style) with VS Code's Light+/Dark+ themes. BrightScript blocks use the same TextMate grammar as the VS Code extension. The latest copy of [the extension's grammar](https://github.com/rokucommunity/vscode-brightscript-language/blob/master/syntaxes/brightscript.tmLanguage.json) is downloaded on every `npm run docs` / `npm run build-docs`, with a committed copy in `grammars/` as the fallback if that fails.
- Code blocks support the same options as Docusaurus: `title="rokudeploy.json"`, line ranges like `{2,4-6}`, and `showLineNumbers`.
- [`sidebar.json`](https://github.com/rokucommunity/roku-deploy/blob/master/docs/sidebar.json) controls the sidebar, which is also the order of the **Previous** / **Next** buttons. Its entries are pages or categories of pages, and each page's `file` is its path within `docs/`. A page shows its own `# heading` in the sidebar unless you give it a `label`. The home page is `readme.md`. `npm run docs` and `npm run build-docs` add new pages to it with a best guess for where they belong (move them if the guess is wrong). CI fails if a page is missing from it, or if anything is still under "Uncategorized".
- The site tooling shares this folder, so these folders are never read as pages: `node_modules`, `build`, `scripts`, `src`, `static`, `grammars` and the generated `.versions`, `.docusaurus` and `.grammars`.

## Versions
Every docs version (v3, v4, ...) is its own independent site, built by that version's own checkout of the repo. The mainline build puts them side by side.

[`doc-versions.json`](https://github.com/rokucommunity/roku-deploy/blob/master/docs/doc-versions.json) (on mainline) lists every version on the site:
- Each version lives at its own permanent URL, like `/roku-deploy/v3/` or `/roku-deploy/v4/`.
- The site root redirects to the version marked `"current": true`. To promote v4, move the flag. No URLs change.
- `/roku-deploy/latest/<page>` redirects to that page in the current version, for links that should always show the newest docs.
- `branch` is where that version is developed. The site builds that version from it, and the "Edit this page" links point to it.

**The contract between the host and each version.** This is the only thing the host knows about a version. From the version's repo root, this builds only that one version:

```bash
npm ci
npm run build-docs -- --base-url /roku-deploy/v4/ --out-dir <path> [--edit-branch v4]
```

| Flag | Meaning |
|---|---|
| `--base-url` | the url the site is served at |
| `--out-dir` | where to write the built site. Relative paths resolve from where you ran the command |
| `--edit-branch` | (optional) branch for "Edit this page" links |

If a version's branch doesn't have the docs site yet (no `build-docs` script), the host builds that branch's `docs/` markdown with its own tooling instead, and broken links only warn. Any version that still can't be built (no branch, or no `docs/` folder) fails the build.

To add a version (for example `v4`), add it to `doc-versions.json` on mainline. Its branch needs a `docs/` folder.

## Deploying
[`.github/workflows/docs.yml`](https://github.com/rokucommunity/roku-deploy/blob/master/.github/workflows/docs.yml) builds every version and deploys the site to GitHub Pages on every push to `master` or to any version's branch (`v4`, ...). It always runs from `master`: a push to another version's branch just starts the workflow on `master`.
