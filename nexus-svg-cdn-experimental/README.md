# Nexus SVG entry points

The SVG files are thin, full-screen launchers for the normal Nexus app—not a stale second copy of the proxy. `index.svg` and `live.svg` open the current Nexus home page; `embed.svg` opens the current embedded browser. They forward ordinary query settings and URL hashes to the app. Use `app=` to point at a self-hosted Nexus deployment at the host root; by default, the launchers use `https://sparkly-bunny-a6142a.netlify.app/`.

The actual app runs in a regular iframe on its own origin, so its current UI, service worker, BareMux, Scramjet, settings, and transports stay intact. The SVG can be hosted on SomestuffV2, another static host, or jsDelivr without trying to register a service worker on the CDN origin.

The old copied HTML/worker files in this experimental folder are legacy artifacts; these SVG entry points do not load them.

## URLs

```text
https://sparkly-bunny-a6142a.netlify.app/nexus-svg-cdn-experimental/live.svg
https://sparkly-bunny-a6142a.netlify.app/nexus-svg-cdn-experimental/embed.svg
```

To select another app deployment, add `?app=https%3A%2F%2Fyour-host.example%2F`. For example, `?app=http%3A%2F%2Flocalhost%3A8138%2F` uses a local Nexus server. Other Nexus query settings and a `#target-url` fragment pass through to the app.

## Update behavior

Use the Netlify production URLs above when you want the launcher itself to follow the latest published Nexus deploy without waiting for jsDelivr's branch cache. Nexus scripts, workers, wasm, settings, and transports load from the configured app origin. When the Netlify site is connected to Git, pushes to its production branch typically trigger a production deploy, which replaces the version served at the production URL. See [Netlify production deploys](https://docs.netlify.com/deploy/deploy-types/production-deploy/).

The jsDelivr `@main` URLs remain usable as optional mirrors, but branch aliases can stay cached for up to 12 hours. Commit-pinned URLs are immutable. See [jsDelivr's caching notes](https://www.jsdelivr.com/documentation).

For local testing, serve the Nexus folder over HTTP and open `index.svg?app=http%3A%2F%2Flocalhost%3A8138%2F` (replace the port with the local server port). The main Nexus app currently expects to be hosted at the origin root, not under a subdirectory.
