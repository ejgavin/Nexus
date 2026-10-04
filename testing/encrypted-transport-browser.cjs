// Disposable loopback-only browser check. Production backend never runs here.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
if (!process.env.NEXUS_BACKEND_PATH) throw new Error('Set NEXUS_BACKEND_PATH to the backend checkout');
const { createSecureTransport } = require(path.join(process.env.NEXUS_BACKEND_PATH, 'secure-transport.js'));
const transport = createSecureTransport();
const root = path.resolve(__dirname, '..');
const secureRequest = (req, res) => {
  transport.handle(req, res, async (inner, output) => {
    const chunks = [];
    for await (const chunk of inner) chunks.push(chunk);
    output.setHeader('Content-Type', 'application/json');
    output.setHeader('X-Bare-Status', '200');
    output.setHeader('X-Bare-Headers', '{}');
    output.end(JSON.stringify({ method: inner.method, url: inner.headers['x-bare-url'], body: Buffer.concat(chunks).toString('base64') }));
  }).catch(() => res.destroy());
};
const gateway = http.createServer(secureRequest);
const frontend = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname.startsWith('/api/nexus-secure/')) return secureRequest(req, res);
  const filename = path.resolve(root, '.' + pathname);
  if (!filename.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(filename, (error, data) => {
    if (error) { res.writeHead(404); return res.end(); }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', filename.endsWith('.mjs') ? 'text/javascript' : 'text/html');
    res.end(data);
  });
});
gateway.listen(0, '127.0.0.1', () => frontend.listen(0, '127.0.0.1', () => {
  console.log(`http://127.0.0.1:${frontend.address().port}/testing/encrypted-transport-browser.html?backend=http://127.0.0.1:${gateway.address().port}`);
}));
process.on('SIGINT', () => { gateway.closeAllConnections(); frontend.closeAllConnections(); gateway.close(); frontend.close(); });
