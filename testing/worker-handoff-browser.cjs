// Disposable Chromium lifecycle check, only accessible on loopback.
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, '1k123.js'), 'utf8');
const lifecycle = source.slice(0, source.indexOf("// Scramjet's service-worker constructor"));
const legacy = require('node:child_process').execFileSync('git', ['show', 'f9801a44bba0d9503007ad6b0c37c80bbec72879:1k123.js'], { cwd: root, encoding: 'utf8' });
const probe = `self.addEventListener('fetch',e=>{if(new URL(e.request.url).pathname==='/handoff-probe')e.respondWith(new Response(JSON.stringify({build:new URL(self.location.href).searchParams.get('build')}),{headers:{'Content-Type':'application/json'}}));});`;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('Cache-Control', 'no-store');
  if (url.pathname === '/1k123.js' && url.searchParams.get('build') === 'nexus-v81') {
    res.setHeader('Content-Type', 'text/javascript'); return res.end(legacy);
  }
  if (url.pathname === '/1k123.js' && (url.searchParams.get('build') || '').startsWith('fixture-')) {
    res.setHeader('Content-Type', 'text/javascript');
    if (url.searchParams.get('build') === 'fixture-old') {
      return res.end(`self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));` + probe);
    }
    if (url.searchParams.get('build') === 'fixture-math-stuck') {
      // Recreate the user's exact split: a healthy embed, but /math/'s old
      // worker stays active and its replacement cannot activate at all.
      const blocked = `self.skipWaiting=()=>Promise.resolve();self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));`;
      if (new URL(req.url, 'http://localhost').searchParams.get('testscope') === 'blocked') return res.end(blocked + probe);
    }
    // Force the exact waiting-worker condition: install's first skipWaiting
    // succeeds without activating, so only the new handoff can unblock it.
    return res.end(`const realSkip=self.skipWaiting.bind(self);let first=true;self.skipWaiting=()=>{if(first){first=false;return Promise.resolve();}return realSkip();};\n` + lifecycle + probe);
  }
  if (url.pathname === '/handoff-hold' || url.pathname === '/assets/handoff-current-stream') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.write('held-open'); return;
  }
  if (url.pathname === '/assets/handoff-pending') {
    return setTimeout(() => { if (!res.destroyed) res.end('pending request finished'); }, 3000);
  }
  const embedPath = ['/embed', '/embed/', '/embed.html'].includes(url.pathname);
  const pathname = embedPath && url.searchParams.has('handofffixture') ? '/testing/worker-handoff-browser.html' : embedPath ? '/embed.html' : url.pathname;
  if (url.pathname === '/math/fixture-client' || (url.pathname.startsWith('/math/_fixture-') && url.pathname.endsWith('/probe'))) {
    res.setHeader('Content-Type', 'text/html');
    return res.end(`<script>parent.postMessage({type:'route-probe',build:new URL(navigator.serviceWorker.controller.scriptURL).searchParams.get('build')},location.origin)</script>Current route controlled.`);
  }
  const filename = path.resolve(root, '.' + pathname);
  if (!filename.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(filename, (error, data) => {
    if (error) { res.writeHead(404); return res.end(); }
    res.setHeader('Content-Type', /\.(mjs|js)$/.test(filename) ? 'text/javascript' : filename.endsWith('.wasm') ? 'application/wasm' : 'text/html');
    res.end(data);
  });
});
server.listen(Number(process.env.NEXUS_HANDOFF_PORT) || 0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/testing/worker-handoff-browser.html`));
process.on('SIGINT', () => { server.closeAllConnections(); server.close(); });
