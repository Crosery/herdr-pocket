# Atmamis website

The project's official editorial landing page and product film. A static Vite + TypeScript site built on a warm manga-paper light canvas (`apps/site/src/`), alongside the Remotion film project in `video/`. Both are standalone installs, kept out of the root pnpm workspace so the server install stays light.

Chinese is the source language (in `index.html`); English lives in `src/i18n.ts`. Repository slug, release URLs, and every shell command shown on the page come from one constant: `src/config.ts`. The install commands are templates: the "your relay address" field in the self-hosting section fills `{host}` and `{url}` (remembered in the browser), and until then they show a placeholder.

## Structure

- `index.html`: Chinese source markup and semantic sections (`Hero` + paired desktop and phone layouts, optional scripted scenarios, `02 / Workbench`, `03 / Self-hosting`, `04 / Downloads`, fullscreen `<dialog>` capture reader, and HLS cinema video modal).
- `src/config.ts`: single source of truth for `Atmamis` metadata, release URLs, and self-hosting commands (`atma pair` with `hrp pair` / `herdr-pocket pair` compatibility).
- `src/i18n.ts`: lossless ZH/EN text & accessible-label localization.
- `src/handoff.ts`: optional scripted examples, including the live headline preview.
- `src/mobilePreview.ts`: optional full-resolution gallery; the interactive previews are not screenshots.
- `src/hero.ts`: atmospheric paper-sky parallax + sticky 2-column workbench scrollytelling + Xiaoyang quick-ask dock.
- `src/sections.ts`: 39-tool grid with expandable toggle, 3-step self-hosting deck, platform download shelf with GitHub latest release check, HLS video modal, and mobile chapter drawer.
- `src/styles/`: modular CSS (`tokens.css`, `base.css`, `hero.css`, `sections.css`, `deploy-downloads.css`, `modals.css`).

## Interactive product

The cover and the lower chapter viewer run the actual H5 application. The showcase entry imports the desktop client, with the normal desktop or phone layout and the built-in offline demo. The two cover views mirror demo answers and text through an in-memory MessageChannel. The chapter viewer has its own disposable workspace. Its three quick prompts use the application’s assistant starters and local assistant store; the site does not generate responses. Closing the page discards all three. No relay, account or native app is required.

Build from the monorepo. Serve the generated `product/` directory as public static files with `Access-Control-Allow-Origin: *` (the frames intentionally have an opaque origin). Do not grant same-origin access or point the demo at a live service.

## Develop

```sh
cd apps/site
pnpm --dir ../desktop install --frozen-lockfile
pnpm install
pnpm dev          # http://127.0.0.1:5180
pnpm typecheck
```

## Build

```sh
pnpm build        # -> dist/
pnpm check:product # exercise both layouts and chapter controls in installed Chrome
pnpm preview      # serve dist/ on http://127.0.0.1:5181
```

The build uses a relative base (`./`), so the same `dist/` works at a domain root and under a sub-path. Set `SITE_BASE=/some/path/` to pin an absolute base.

Link previews (Open Graph, X/Twitter cards) need an absolute image URL. Set `SITE_URL` to the address the site is served from, e.g. `SITE_URL=https://pocket.example.com/ pnpm build`; the build then rewrites `og:image` to an absolute URL and adds a canonical link.

## Deploy

Cloudflare Pages: create a Pages project from the repository with root directory `apps/site`, build command `pnpm --dir ../desktop install --frozen-lockfile && pnpm install && pnpm build`, output directory `dist`. Or upload a local build:

```sh
pnpm build && npx wrangler pages deploy dist --project-name atmamis
```

GitHub Pages: publish `apps/site/dist` with the official Pages actions:

```yaml
- uses: pnpm/action-setup@v4
- run: pnpm --dir ../desktop install --frozen-lockfile && pnpm install && pnpm build
  working-directory: apps/site
- uses: actions/upload-pages-artifact@v3
  with: { path: apps/site/dist }
- uses: actions/deploy-pages@v4
```

## Assets & Fonts

- `public/assets/` holds static WebP brand badges, illustrations, 39 vendor stickers, mobile captures, and desktop workbench captures.
- `public/favicon.png` and `public/apple-touch-icon.png` remain byte-identical to `apps/desktop/public/assets/brand/`.
- `src/fonts/` ships Maple Mono WOFF2 subsets (SIL OFL 1.1).

## Intro film

The 40-second stereo master is `video/audio/quiet-handoff.flac`. Keep the progressive MP4 and both HLS variants on the same mix. The film is published as HLS under `public/video/hls/master.m3u8` with poster `public/video/intro-poster.webp` and plays in the page's video modal via native Safari HLS or `hls.js/light`.

## License

AGPL-3.0-only, like the rest of the repository. Under the section 7 additional permission in the root README, the site may use GSAP and the film may use Remotion under their own terms; they do not fall under the AGPL.
