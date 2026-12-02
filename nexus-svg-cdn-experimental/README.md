# Nexus CDN SVG embed

`embed.svg` is a same-ref launcher for the current Nexus embed page. It opens the repository-root `embed.html` from the same jsDelivr ref, so the frontend does not redirect to or frame the Netlify site. The current page loads its scripts, styles, workers, and Scramjet assets from that repository path.

Example:

```text
https://cdn.jsdelivr.net/gh/ejgavin/Nexus@latest/nexus-svg-cdn-experimental/embed.svg?httpbridge=1&httpbridgews=1&longpollws=1&restrict=skribbl.io&sseproxy=1#skribbl.io
```

Query options and the hash target are forwarded to `embed.html`. An `app=` override is deliberately ignored so the SVG cannot send its app frame to another host.

The proxy transport still talks to the configured Nexus backend (`somestuffserver.koyeb.app` by default in `config.js`). jsDelivr hosts the frontend files; it is not a replacement for the backend that performs proxy requests.

`@latest` follows the repository's `latest` ref, but jsDelivr may cache that ref at its edge. For deterministic immediate updates, use a commit-pinned ref in the URL; published frontend/backend compatibility still needs to be kept in sync.
