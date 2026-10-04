# Encrypted Nexus transport requests — v81

Deploy the updated `somestuffserver` backend **before** deploying Nexus v81.
The frontend defaults to encrypted transport requests in browser/worker realms
and will not silently fall back to plaintext if the backend is missing support.

## What is protected

Bare HTTP and all fetch-based HTTP bridge operations (request, open, send,
close, SSE events, heartbeat streams, long polling, SSE replacement) go to the
single `/api/nexus-secure/request` endpoint as encrypted POSTs. Their actual
method, path/query, destination URL, request headers and body are encrypted.
Copied network requests contain ciphertext instead of this metadata.

Each request uses a fresh AES-256 key and 96-bit IV. AES-GCM authenticates the
payload with a 128-bit tag. RSA-OAEP with SHA-256 and a minimum 3072-bit backend
key encrypts that AES key. Browser Web Crypto and Node's cryptographic APIs do
the cryptographic operations; this is not the nx1 URL-obfuscation codec.
Keys are fetched over authenticated HTTPS, never from an insecure remote host.
Only loopback HTTP is permitted for development.

Payloads include their frontend origin, time and a random request nonce.
The backend rejects modified, expired, mismatched-origin and already-seen
requests before forwarding them. Replay records are bounded and process-local
(not a distributed or persistent anti-replay database). Request bodies are
limited to 2 MiB; encrypted envelope uploads, decrypt concurrency and rate
limits are bounded. The timestamp window is 60 seconds. Public-key loading is
coalesced and cached for one minute. Only a stale-key rejection may trigger a
single retry, because it happened before an upstream operation.

Returned headers/status/bodies remain compatible with existing transports.
Media, SSE and heartbeat response bodies stream directly without new buffering.
Outer encrypted responses use `no-store` to prevent accidental cross-request
cache reuse. AES padding rounds request sizes up to 1 KiB; timings and
approximate size are still visible. Encryption and no-store POSTs add CPU and
can reduce HTTP-cache efficiency; they are not speed optimizations.

## Backend configuration

`secure-transport.js` is loaded by `server.js` before any JSON/body parsers.
No extra npm package is needed. It decrypts into the existing Bare and bridge
handlers, keeping their upstream security checks and header behavior.

For a single backend instance, no new configuration is required: an ephemeral
RSA private key is generated in that process and never sent to the frontend.
Clients refresh safely if the key changes after a restart.

For a stable key or multiple replicas, set **`NEXUS_REQUEST_PRIVATE_KEY`** as a
Koyeb secret/environment variable containing a PKCS#8 RSA private-key PEM with
at least 3072 bits. Every replica must receive the same secret. Generate it
outside the repository using a password manager's secure storage or a secure
temporary file, then put the PEM into Koyeb's secret UI. Do not commit it,
place it in frontend configuration, paste it into diagnostics, or log it.
Rotate by replacing the secret and restarting the instances. Complete an
all-replica rotation together; mixed old/new keys can exhaust the single retry.
Existing bridge sessions still require consistent instance routing as before.

Approved web origins by default:

- `https://sparkly-bunny-a6142a.netlify.app`
- `https://transporttesting.netlify.app`
- Loopback development origins (`localhost`, `127.0.0.1`, `[::1]`)

Other hosting domains can be added as exact, comma-separated origins in
**`NEXUS_ENCRYPTED_ALLOWED_ORIGINS`**. `file://` (`Origin: null`) is rejected;
serve the frontend over HTTPS or a loopback web server instead.

## Important limits

- HTTPS remains mandatory in production, and authenticates the public key.
  This extra layer does not replace TLS or defeat someone controlling the
  frontend, browser, installed extensions, TLS trust store or backend.
- Client-side code, diagnostics, site URLs in the address bar and optional
  WebSocket payload logs can still contain plaintext. Network panel *request
  payloads* are encrypted; the browser still knows what it is requesting.
- Responses use HTTPS encryption only and are readable in DevTools. Backend
  hostname, transport use, timings and approximate sizes are not concealed.
- Native Wisp/Bare WebSocket tunnels use their existing WSS encryption, not
  this HTTP envelope. Backend-to-destination traffic retains the destination's
  chosen HTTP/HTTPS/WSS protocol. HTTP upstreams are not made HTTPS by this.
- Public-key encryption and CORS are **not user authentication**. Anyone can
  encrypt a new request to a public key. Original endpoints remain available
  for legacy clients; this change does not grant access to private upstreams.
- This custom request-envelope protocol has automated tests but has not had
  an independent security audit. RSA request encryption itself is not forward
  secret against later compromise of a reused private key; TLS still supplies
  its own protections. Do not promise protection against endpoint compromise.

## Verification

Run `node --test testing/*.test.mjs` from Nexus. To include real-backend
integration tests, set `NEXUS_BACKEND_PATH` to the backend checkout directory.
Integration tests cover real Bare uploads/ranges/cancelled streaming and
WebSocket bridge polling/heartbeat/binary echo, with an exact test-only local
upstream exception; production private-IP protection remains unchanged.

After deployment, Network should show `/api/nexus-secure/key` (public key only)
and encrypted POSTs to `/api/nexus-secure/request`, with no destination URL or
X-Bare metadata in those outer requests. Successful replies include
`X-Nexus-Sealed: 1`. Do not deploy the frontend first: a missing key endpoint
is an explicit transport error, not a plaintext downgrade.

For the disposable browser/CORS/worker test, run
`node testing/encrypted-transport-browser.cjs` with `NEXUS_BACKEND_PATH` set,
open the loopback URL it prints, and click **Run check**. It does not run the
production server or forward requests to destination websites. Stop it with
Ctrl+C afterward.
