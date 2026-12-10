# Waffle landing site

The static Astro landing page for Waffle runs on Cloudflare Workers at [waffleos.dev](https://waffleos.dev/).

## Run

From this directory, install the pinned dependencies and start the local server:

```sh
bun install --frozen-lockfile
bun run dev --host 127.0.0.1
```

## Build and check

```sh
bun run typecheck
bun run build
bun run preview --host 127.0.0.1 --port 4323
SITE_URL=http://127.0.0.1:4323/ ENGINES=chromium,firefox,webkit bun run smoke
```

`ENGINES=chromium bun run smoke:ci` serves the build on a free port, runs the smoke check against it and stops the server; CI runs it when site files change.

[Provenance](../docs/bun-patches.md#waffle-landing-page) · [Waffle](../README.md)
