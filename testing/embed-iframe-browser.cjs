// Full browser startup fixture: real Nexus/Scramjet, encrypted Bare protocol,
// deterministic destination responses, and a parent on a different site.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createSecureTransport } = require(path.resolve(process.env.NEXUS_BACKEND_PATH || '../somestuffserver-backend', 'secure-transport.js'));
const secure = createSecureTransport();
const root = path.resolve(__dirname, '..');
let origin;
const requests = [];
const destination = '<!doctype html><html><head><title>Iframe destination loaded</title>' +
  (process.env.NEXUS_PROGRESS_TEST ? '<script src="/progress-a.js"></script><script src="/progress-b.js"></script>' : '') +
  '</head><body><h1 id="destination">Proxy page loaded</h1><a href="/next">Next page</a></body></html>';
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture.test');
  if (url.pathname !== '/fixture-requests') requests.push({ request: req.url, method: req.method });
  if (url.pathname === '/fixture-trace') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push({ trace: Buffer.concat(chunks).toString() }); res.end(); return;
  }
  if (url.pathname.startsWith('/math/')) requests.push({ staticFallback: req.url });
  if (url.pathname === '/fixture-parent') {
    const entry = url.searchParams.get('entry') || '/embed.html';
    const src = origin + entry + '?httpbridge=1&httpbridgews=1&longpollws=1&proxyobfuscate=0&scramjetlogs=' + (process.env.NEXUS_LIVE_TARGET ? '0' : '1') + '#' + (process.env.NEXUS_LIVE_TARGET || 'https://example.com/');
    res.setHeader('Content-Type', 'text/html');
    return res.end('<!doctype html><title>Cross-site embed fixture</title><h1>Cross-site embed fixture</h1><iframe style="width:95vw;height:65vh" src="' + src.replace(/&/g, '&amp;') + '"></iframe><pre id="events"></pre><script>const events=[];addEventListener("message",e=>{events.push(e.data);document.querySelector("#events").textContent=events.slice(-8).map(x=>JSON.stringify({event:x.event||x.type,phase:x.details?.phase,url:x.url||x.details?.url,status:x.details?.status,title:x.title||x.details?.title})).join("\\n")})</script>');
  }
  if (url.pathname === '/fixture-requests') {
    res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(requests));
  }
  if (url.pathname.startsWith('/api/nexus-secure/')) {
    try {
      await secure.handle(req, res, async (inner, output) => {
        const target = inner.headers['x-bare-url'];
        const headers = JSON.parse(inner.headers['x-bare-headers'] || '{}');
        requests.push({ target, userAgent: headers['User-Agent'] || headers['user-agent'], path: inner.url });
        const script = /\/progress-[ab]\.js$/.test(target || '');
        if (script) await new Promise(resolve => setTimeout(resolve, Number(process.env.NEXUS_PROGRESS_DELAY_MS) || 4000));
        const body = script ? '/* progress fixture */' : target === 'https://publicsuffix.org/list/public_suffix_list.dat' ? 'com\norg\nnet\n' : destination;
        output.setHeader('X-Bare-Status', '200'); output.setHeader('X-Bare-Status-Text', 'OK');
        output.setHeader('X-Bare-Headers', JSON.stringify({ 'content-type': script ? 'text/javascript' : target?.includes('public_suffix_list') ? 'text/plain' : 'text/html' }));
        output.end(body);
      });
    } catch (error) { res.destroy(error); }
    return;
  }
  const pathname = ['/', '/index.html'].includes(url.pathname) ? '/index.html' : ['/embed', '/embed/', '/embed.html'].includes(url.pathname) ? '/embed.html' : url.pathname;
  const file = path.resolve(root, '.' + pathname);
  if (!file.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (error, data) => {
    if (error) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end('<title>Hosting 404</title>Missing static file'); }
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css', '.woff': 'font/woff', '.woff2': 'font/woff2' };
    res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    if (pathname === '/config.js' && !process.env.NEXUS_LIVE_TARGET) data = data.toString().replace('https://somestuffserver.koyeb.app', origin);
    if (pathname === '/1k123.js' && process.env.NEXUS_IFRAME_TRACE) {
      const trace = 'function fixtureTrace(stage, extra) { fetch("/fixture-trace", {method:"POST",body:JSON.stringify({stage,scope:self.registration.scope,...extra})}).catch(()=>{}); }\n';
      data = trace + data.toString()
        .replace('async function handleRequest(event) {', 'async function handleRequest(event) { fixtureTrace("handle", {url:event.request.url});')
        .replace('var ready = await ensureConfig();', 'fixtureTrace("before-config"); var ready = await ensureConfig(); fixtureTrace("after-config", {ready,prefix:_engine.config?.prefix});')
        .replace('var upstreamResponse = await _engine.fetch(event);', 'fixtureTrace("before-engine"); var upstreamResponse = await _engine.fetch(event); fixtureTrace("after-engine", {status:upstreamResponse.status});');
    }
    res.end(data);
  });
});
server.listen(Number(process.env.NEXUS_IFRAME_PORT) || 0, '127.0.0.1', () => {
  origin = 'http://127.0.0.1:' + server.address().port;
  console.log('http://localhost:' + server.address().port + '/fixture-parent');
});
process.on('SIGINT', () => { server.closeAllConnections(); server.close(); });
