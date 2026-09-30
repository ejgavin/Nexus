# Performance changes — nexus-v76

Deploy the frontend and the updated `bare.js` in somestuffserver. The frontend
remains compatible with older Bare backends: the shared no-store endpoint is
used only after its support header is received. Production config remains Koyeb.

## Changes

- Default Bare-first no longer loads/parses the unused 1.7 MB Wisp runtime.
  Wisp is dynamically loaded when Wisp-first is selected.
- Versioned engine bundles and worker WASM envelopes have a bounded, in-memory,
  single-flight cache. New builds, explicit reloads and failed loads invalidate it.
  Unversioned development requests are not pinned. Website data is never cached here.
- Normal startup no longer downloads the worker twice for a diagnostic probe.
  Probing remains available on registration failure. Configuration acknowledgment
  is observed before engine initialization sends its message, avoiding missed
  acknowledgments and the associated ten-second wait.
- Critical scripts are preloaded and selected transport modules are module-preloaded
  while worker startup proceeds; transport selection order is unchanged.
- Preconnect warms only the configured backend, not the destination site.
- Updated Bare servers offer one no-store endpoint for range/volatile/mutating
  requests, allowing CORS preflight reuse. Cacheable assets keep their legacy keys.
  The backend enforces no-store on the outer response; upstream headers are preserved.
- Oversized Bare request metadata is now actually fragmented rather than falling
  back to the JSON bridge due to the discarded splitHeaders return value.
- Backend JSON bridge compression uses async gzip level 1, skips tiny replies,
  and limits concurrent compression work. WebSocket/base64 encoding avoids copies;
  idle timers are refreshed without reallocation; cancelled downloads are aborted.

## Observed test results

- Real built-in-browser comparison: 30 range requests used 30 OPTIONS requests
  before, 1 after. Both delivered 30,720 identical bytes. Local elapsed time was
  85 ms before and 57 ms after; these are not internet latency estimates.
- Thirty synthetic engine-bundle loads: 186 ms before and 18 ms after, with
  identical transformed bodies and one fetch. Timing depends on machine/load.
- Repetitive text bridge fixture: 341,574 bytes before gzip and 2,856 after.
  This is deliberately compressible test data, not a claim for compressed video.
- A complete Nexus fixture loaded its HTML and all 20 application scripts in
  the built-in browser through Bare. Streaming, POST bodies, cancellation and
  50-way concurrent response isolation have separate backend integration tests.

## Reproduce

Frontend:

```sh
node --test testing/*.test.mjs
node testing/performance-benchmark.mjs
```

In somestuffserver:

```sh
node --test testing/proxy-performance.test.cjs
node testing/browser-performance.cjs /absolute/path/to/nexus
```

The browser harness binds loopback only, prints its test URLs, and expires after
ten minutes. It uses local fixtures, not production load or external websites.

These changes do not bypass upstream rate limits or change request ordering,
cookies, source origins, WebSocket modes, or media response buffering.
