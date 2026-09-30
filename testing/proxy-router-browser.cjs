// Real Scramjet/Bare browser fixture. Servers bind loopback only; upstream is
// loopback by default, or live Monochrome/Koyeb with --hosted-backend.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const bare = require('/Users/eligavin/Library/Mobile Documents/com~apple~CloudDocs/Stuff/somestuffserver/bare.js');
const frontend = path.resolve(__dirname, '..');
const page = `<!doctype html><meta charset="utf-8"><title>Real proxy router test</title>
<h1>Proxy router fixture</h1><nav><a href="/settings">Settings</a> <a href="/unreleased">Unreleased</a> <a href="/">Home</a></nav>
<p id="result">Home; router updates: 0; document loads: 1</p>
<script>
let updates=0;
window.addEventListener('click',function(event){
 const link=event.target.closest('a[href]'); if(!link || event.defaultPrevented)return;
 const url=new URL(link.href); if(url.origin!==location.origin)return;
 event.preventDefault(); history.pushState({},'',url.href); updates++;
 document.getElementById('result').textContent=url.pathname+'; router updates: '+updates+'; document loads: 1';
});
</script>`;
(async () => {
 const upstream=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(page);});
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const target='http://127.0.0.1:'+upstream.address().port;
 bare.getBare().options.filterRemote=url=>{if(url.hostname!=='127.0.0.1')throw Error('fixture only');};
 const proxy=http.createServer((req,res)=>{Promise.resolve(bare(req,res)).catch(error=>{res.statusCode=500;res.end(error.message);});});
 proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
 const hosted=process.argv.includes('--hosted-backend');
 const base=hosted?'https://somestuffserver.koyeb.app':'http://127.0.0.1:'+proxy.address().port;
 const app=http.createServer((req,res)=>{
  const pathname=new URL(req.url,'http://fixture.test').pathname;
  const file=path.resolve(frontend,'.'+(pathname==='/'?'/index.html':pathname));
  if(!file.startsWith(frontend+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.statusCode=404;return res.end('Not found');}
  const types={'.html':'text/html; charset=utf-8','.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.json':'application/json','.wasm':'application/wasm','.woff':'font/woff','.woff2':'font/woff2'};
  res.setHeader('Content-Type',types[path.extname(file)]||'application/octet-stream');res.setHeader('Cache-Control','no-cache');
  if(pathname==='/config.js')return res.end(fs.readFileSync(file,'utf8').replace('https://somestuffserver.koyeb.app',base));
  if(pathname==='/embed.html' && process.argv.includes('--trace-links'))return res.end(fs.readFileSync(file,'utf8')
   .replace('destinationDispatchLinks.add(link);', "console.info('router-test restore',targetUrl); destinationDispatchLinks.add(link);")
   .replace('function afterSiteHandlers(currentEvent) {', "function afterSiteHandlers(currentEvent) { console.info('router-test bubble', currentEvent.type, event.type, currentEvent.target===event.target, currentEvent.timeStamp===event.timeStamp, currentEvent.defaultPrevented, event.defaultPrevented);")
   .replace('if (event.defaultPrevented) return;\n    var doc = link.ownerDocument;', "console.info('router-test dispatch', event.defaultPrevented); if (event.defaultPrevented) return;\n    var doc = link.ownerDocument;"));
  fs.createReadStream(file).pipe(res);
 });
 app.listen(0,'127.0.0.1');await once(app,'listening');
 console.log('http://127.0.0.1:'+app.address().port+'/embed.html?proxyobfuscate=0&scramjetlogs=1#'+(hosted?'https://monochrome.st/':target+'/'));
 const stop=()=>{bare.getBare().close();for(const server of [app,proxy,upstream]){server.closeAllConnections();server.close();}};
 process.once('SIGINT',stop);process.once('SIGTERM',stop);setTimeout(stop,300000).unref();
})();
