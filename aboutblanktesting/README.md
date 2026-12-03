# BlobeBM v2 — Nexus blank-tab launcher

This static page opens the configured Nexus embed in an `about:blank` tab and adds a small console monitor. It is designed to be hosted at the same origin as the Nexus embed:

`https://somestuffnexus.ejgavin11.workers.dev/`

The launcher checks the current origin before opening the new tab. An `about:blank` document inherits the origin of the page that opened it, so run the page or its bookmarklet from the Nexus host. The new tab then embeds:

`https://somestuffnexus.ejgavin11.workers.dev/embed.html?httpbridge=1&httpbridgews=1&longpollws=1&restrict=krillionfree.com&sse=1#krillionfree.com`

## Use

1. Deploy `index.html` as a static asset on the Nexus worker origin.
2. Open the launcher from that origin and allow its popup.
3. Click **Open Nexus tab**, or drag **Drag to bookmarks** to the bookmarks bar and click it while on the Nexus origin.

The monitor forwards console calls, uncaught errors, and unhandled rejections from same-origin frames after those frames load. Browser security prevents reading console output from cross-origin frames and service workers. The browser-native `beforeunload` prompt is enabled on the blank tab; browsers control its generic wording and may suppress it unless the user has interacted with the page.

Only use bookmarklet code and pages you trust. The launcher does not collect or transmit logs; they remain in the open tab unless you choose **Copy**.
