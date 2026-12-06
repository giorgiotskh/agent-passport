# Deploying the public site (Cloudflare Pages, free tier)

The site is plain static files in this folder (`index.html`, `style.css`, `site.js`, `img/`, `demo/index.html` (the offline in-browser simulation, also embedded on the landing page), `_headers`). There is no build step.

## Preview locally

```bash
npx --yes serve site -l 5173        # then open http://localhost:5173  (add ?lang=en for English)
```

## Option A: direct upload with Wrangler (from the repo root)

```bash
npx wrangler login                                               # opens the browser once
npx wrangler pages project create agent-passport --production-branch main
npx wrangler pages deploy site --project-name agent-passport --branch main
```

The site will be at `https://agent-passport.pages.dev` (or the name Cloudflare assigns if that one is taken).

## Option B: connect the GitHub repo (auto-deploy on push)

In the Cloudflare dashboard: *Workers & Pages → Create → Pages → Connect to Git* → choose `giorgiotskh/agent-passport`, then:

- Framework preset: **None**
- Build command: *(empty)*
- Build output directory: **`site`**

## Before deploying

- Paste the 2-minute video embed into the `<div class="video">` in `index.html` (YouTube via `https://www.youtube-nocookie.com/embed/<id>` or Loom). Both hosts are already allowed in `_headers` (CSP `frame-src`).
- `demo/index.html` is a copy of the repo-root `demo/index.html`; re-copy it if that file changes. `_headers` allows inline script/style only under `/demo/*`.
- If you change the screenshots in `docs/screenshots/`, copy them to `site/img/` again.
- Live deployment: https://agent-passport-76j.pages.dev (Cloudflare Pages project `agent-passport`). Redeploy with the `wrangler pages deploy` command above.
