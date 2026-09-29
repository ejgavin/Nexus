// Loopback-only fixture for actual browser event propagation using the product handler.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const helper = source.slice(source.indexOf('  function newTabGuardHandler('), source.indexOf('  function popupSubmitHandler('));
const html = `<!doctype html><html><head><title>Hidden link router regression test</title></head><body>
<h1>Hidden link router test</h1><p id="state">Home — session preserved</p>
<a id="router" tabindex="0" data-nexus-destination="https://site.test/settings">Settings</a>
<a id="plain" tabindex="0" data-nexus-destination="https://site.test/ordinary">Ordinary link</a>
<p id="counts">Router: 0; full navigations: 0</p>
<script>
let routerCount=0, fullCount=0;
function update(){document.getElementById('counts').textContent='Router: '+routerCount+'; full navigations: '+fullCount;}
const frame={url:{href:'https://site.test/'},go(url){fullCount++;update();}};
const engine={encodeUrl(url){return '/math/'+encodeURIComponent(url);}};
const SJ_CONFIG={prefix:'/math/'};
function popupLinkFromTarget(target){return target.closest('a');}
function popupEventWasHandled(){return false;}
function hiddenLinkDestination(link){return link && link.getAttribute('data-nexus-destination');}
function resolveLinkDestination(){return '';}
function isRestrictionActive(){return false;}
function isUrlAllowed(){return true;}
function effectivePopupTarget(){return '';}
function popupTargetIsNewContext(){return false;}
function isEarlyPopupActivation(event){return event.type!=='click';}
function markPopupEventHandled(){}
function log(){} function err(error){console.error(error);} function reportPopupBlocked(){}
const destinationDispatchLinks=new WeakSet();
function hideLinkDestination(link){if(!destinationDispatchLinks.has(link) && link.hasAttribute('href'))link.removeAttribute('href');}
new MutationObserver(records=>{for(const r of records)hideLinkDestination(r.target);})
 .observe(document.body,{subtree:true,attributes:true,attributeFilter:['href']});
${helper}
document.addEventListener('click',newTabGuardHandler,true);
document.addEventListener('pointerdown',newTabGuardHandler,true);
document.addEventListener('click',function(event){
 const link=event.target.closest('a');
 if(!link || link.id!=='router' || event.defaultPrevented || !link.hasAttribute('href'))return;
 event.preventDefault(); routerCount++; history.pushState({},'', '/settings');
 document.getElementById('state').textContent='Settings — session preserved';update();
});
</script></body></html>`;
const server = createServer((req,res) => {res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});res.end(html);});
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:'+server.address().port+'/'));
setTimeout(() => server.close(), 300000).unref();
