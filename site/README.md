# clickview product site

The landing page for clickview, published at https://hartfordfive.github.io/clickview/.
Plain static files: no build step, no framework.

```bash
make site-preview    # http://localhost:8000
make site-publish    # deploy origin/main to GitHub Pages (pushing to main also deploys)
```

Sections: hero, how it works (architecture diagram), features, product tour with screenshots,
a worked example (distributed query → tree), roles & safety, Prometheus metrics, install tabs.
Light and dark themes follow the visitor's system setting, with a toggle in the nav.

See [DEPLOY.md](DEPLOY.md) for the one-time GitHub Pages setup and an optional custom domain.
