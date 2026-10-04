# Service-worker upgrades (v82)

Nexus sends activation/claim messages and checks the actual controlling worker,
not merely the presence of a registration. Lifecycle handlers run before
Scramjet imports or IndexedDB startup.

Chrome can keep an old worker alive while an intercepted response is streaming.
New workers can cooperatively release their response streams when a verified
replacement is waiting for the same registration. Normal response bodies remain
streamed with backpressure; they are not collected into memory. An upgrade may
end an old in-progress response, but it does not clear cookies or storage.

Legacy workers cannot understand that retirement message. If one remains
stream-held, Nexus automatically registers dedicated `/embed.html` and `/math/`
workers. Those scopes isolate the working proxy from the stuck root worker;
they are reused on later loads. This requires no hosting-specific redirects,
browser settings, unregistration, or local backend.

Gateway requests to the configured Bare/bridge/encrypted transport endpoints
now use native HTTP, without a second service-worker response stream. This does
not allow destination-site requests to escape Scramjet rewriting.

Checks:

- `node --test testing/*.test.mjs`
- `node testing/worker-handoff-browser.cjs` prints a loopback-only test URL.
- The browser harness verifies a forced waiting worker, the full worker, the
  actual v81 source from commit `f9801a44bba0d9503007ad6b0c37c80bbec72879`, and
  future cooperative stream retirement. It deliberately keeps clients and
  streams open while upgrading on the same origin.

Deploy the Nexus frontend as v82. No additional backend change is needed for
this worker fix.
