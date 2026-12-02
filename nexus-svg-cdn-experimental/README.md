# Nexus SVG entry points

The SVG files are thin, full-screen launchers for the normal Nexus app—not a stale second copy of the proxy. `index.svg` and `live.svg` open the current Nexus home page; `embed.svg` opens the current embedded browser. They forward ordinary query settings and URL hashes to the app. Use `app=` to point at a self-hosted Nexus deployment at the host root; by default, the launchers use `https://sparkly-bunny-a6142a.netlify.app/`.

The actual app runs in a regular iframe on its own origin, so its current UI, service worker, BareMux, Scramjet, settings, and transports stay intact. The SVG can be hosted on SomestuffV2, another static host, or jsDelivr without trying to register a service worker on the CDN origin.

The old copied HTML/worker files in this experimental folder are legacy artifacts; these SVG entry points do not load them.

## URLs

```text
https://cdn.jsdelivr.net/gh/ejgavin/Nexus@main/nexus-svg-cdn-experimental/live.svg
https://cdn.jsdelivr.net/gh/ejgavin/Nexus@main/nexus-svg-cdn-experimental/embed.svg
```

To select another app deployment, add `?app=https%3A%2F%2Fyour-host.example%2F`. For example, `?app=http%3A%2F%2Flocalhost%3A8138%2F` uses a local Nexus server. Other Nexus query settings and a `#target-url` fragment pass through to the app.

## Update behavior

The CDN only serves the small SVG launcher. Nexus scripts, workers, wasm, settings, and transports load from the configured app origin. Deploying a Nexus app update there therefore does not wait for jsDelivr's branch cache to expire. `live.svg` is a fresh CDN path rather than the old experimental `index.svg` path. If the launcher itself changes later, use a new filename or an exact commit-pinned jsDelivr URL; exact commit paths are immutable, while branch aliases have their own cache lifetime. See [jsDelivr's caching notes](https://github.com/jsdelivr/jsdelivr#caching).

For local testing, serve the Nexus folder over HTTP and open `index.svg?app=http%3A%2F%2Flocalhost%3A8138%2F` (replace the port with the local server port). The main Nexus app currently expects to be hosted at the origin root, not under a subdirectory.
