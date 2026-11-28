# Deploying the clickview site to GitHub Pages

**Short version:** the site lives in `site/` in this repo. A GitHub Actions workflow
publishes it to **https://hartfordfive.github.io/clickview/** every time you push a change
under `site/` or `docs/screenshots/` to `main`. `make site-publish` runs it on demand.

```
 your Mac                         GitHub (hartfordfive/clickview)                       visitors
┌──────────────────────┐  push  ┌──────────────────────────────────────────┐  HTTPS  ┌─────────┐
│ clickview/           │ ─────▶ │ main                                     │ ──────▶ │ browser │
│ ├─ site/  ◀── page   │        │  └─ .github/workflows/pages.yml          │         └─────────┘
│ ├─ docs/screenshots/ │        │      1. copy site/ (minus *.md) → _site/ │
│ └─ Makefile          │        │      2. add docs/screenshots/*.png        │
│     make site-preview│        │      3. upload + deploy to Pages          │
│     make site-publish│ ─gh──▶ │  (also: Actions tab → Run workflow)      │
└──────────────────────┘        └──────────────────────────────────────────┘
```

All links in the page are relative (`assets/style.css`, `assets/screens/…`), so the
same files work at `localhost:8000/`, at `/clickview/` and on a custom domain.

---

## Make targets

| Command | What it does |
|---|---|
| `make site` | Copies `docs/screenshots/*.png` into `site/assets/screens/` |
| `make site-preview` | `make site`, then serves `site/` on http://localhost:8000 (`SITE_PORT=9000` to change) |
| `make site-publish` | Runs the Pages workflow on `origin/main` with the GitHub CLI and shows the run. Warns if you have uncommitted or unpushed site changes, since those won't be in it |

`make site-publish` needs the GitHub CLI once: `brew install gh && gh auth login`.

---

## 1. One-time setup (2 minutes)

1. Push the repo with `site/` and `.github/workflows/pages.yml` to GitHub (the repo must be public on a free plan).
2. On GitHub: **hartfordfive/clickview → Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Run it once:

   ```bash
   make site-publish          # or: Actions tab → "Deploy site to Pages" → Run workflow
   gh run watch               # follow it; takes about 30 seconds
   ```

4. Open https://hartfordfive.github.io/clickview/

The first run creates a `github-pages` environment in the repo. That's expected.

## 2. Day to day

```bash
make site-preview                     # edit site/index.html, check it locally
git add site && git commit -m "site: …"
git push                              # deploys on its own
```

New UI screenshots deploy the same way: `make demo`, then `make screenshots` in another
terminal, commit `docs/screenshots/` and push. The workflow always uses the latest
`docs/screenshots/*.png`, so the site never shows older shots than the README.

The four extra images in `site/assets/screens/` (`explore-*.jpg`, `settings-backup.jpg`) are
not produced by `scripts/screenshots.sh`; replace those by hand.

---

## Optional: a custom domain

Example: you want `clickview.example.com` instead of `hartfordfive.github.io/clickview/`.

```
 visitor ──DNS──▶ clickview.example.com  CNAME ─▶ hartfordfive.github.io ──▶ GitHub Pages ──▶ this repo's site
                  (set at your registrar)                                    (Settings → Pages → Custom domain)
```

### 1. DNS records at your registrar

**Subdomain** (recommended), one record:

| Type | Name | Value |
|---|---|---|
| CNAME | `clickview` | `hartfordfive.github.io.` |

**Apex domain** (e.g. `clickview.dev`):

| Type | Name | Value |
|---|---|---|
| A | `@` | `185.199.108.153` |
| A | `@` | `185.199.109.153` |
| A | `@` | `185.199.110.153` |
| A | `@` | `185.199.111.153` |
| AAAA | `@` | `2606:50c0:8000::153` |
| AAAA | `@` | `2606:50c0:8001::153` |
| AAAA | `@` | `2606:50c0:8002::153` |
| AAAA | `@` | `2606:50c0:8003::153` |
| CNAME | `www` | `hartfordfive.github.io.` |

Check it (minutes to a few hours):

```bash
dig +short clickview.example.com      # → hartfordfive.github.io. and 185.199.x.153
```

### 2. Tell GitHub

**Settings → Pages → Custom domain** → `clickview.example.com` → **Save**. With the Actions
source this setting is all you need; no `CNAME` file in `site/`.

### 3. HTTPS

When the DNS check passes, tick **Enforce HTTPS**. The certificate takes 15–60 minutes.

### 4. Verify the domain (prevents takeover)

Your profile → **Settings → Pages → Add a domain** → add the TXT record it shows.
A verified domain can't be claimed by another GitHub account if the site is ever removed.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| Workflow fails at "deploy" with *Get Pages site failed* or 404 | Pages isn't enabled yet: Settings → Pages → Source: **GitHub Actions**. |
| `make site-publish`: *could not find any workflows named pages.yml* | The workflow isn't on `origin/main` yet: commit and `git push` first. |
| Push to main didn't deploy | Only changes under `site/`, `docs/screenshots/` or the workflow trigger it. Use `make site-publish`. |
| Page loads without styling | A 404 on `assets/style.css` in the browser console: check `site/assets/` was committed. |
| "Domain does not resolve to the GitHub Pages server" | DNS not propagated yet, or the CNAME has a path in it (it must be just `hartfordfive.github.io`). |
| Old content after a deploy | Hard-refresh (Cmd+Shift+R); the CDN caches up to 10 minutes. |

---

## What's in `site/`

```
site/
├─ index.html            the page (all sections)
├─ assets/
│  ├─ style.css          design tokens, light + dark themes, responsive layout
│  ├─ site.js            tabs, product tour, lightbox, copy buttons (no dependencies)
│  ├─ logo.svg           favicon
│  └─ screens/           screenshots (PNGs refreshed from docs/screenshots by make site / the workflow)
├─ README.md             (not published)
└─ DEPLOY.md             this guide (not published)
```
