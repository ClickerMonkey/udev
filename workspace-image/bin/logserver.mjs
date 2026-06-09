#!/usr/bin/env node
// Tiny log search service for a udev workspace.
// Serves a search UI + JSON API over the workspace log directory.
// Mounted behind the nginx gateway at /__logs (UDEV_LOGS_PREFIX) — the search UI
// fetches under that same prefix so it works without rewriting. The /__udev
// capture + nav endpoints are separate. Claude reads the files directly too.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';

const LOG_DIR = process.env.UDEV_LOG_DIR || '/workspace/.udev/logs';
const LP = process.env.UDEV_LOGS_PREFIX || '/__logs';     // log search UI prefix
const CP = process.env.UDEV_CLAUDE_PREFIX || '/__claude'; // for the nav fallback
const COP = process.env.UDEV_CODE_PREFIX || '/__code';
const B = (process.env.UDEV_BASE_PATH || '').replace(/\/+$/, ''); // outer base path (emitted URLs)
const PORT = parseInt(process.env.PORT || '8090', 10);

const app = express();

function listLogs() {
  if (!fs.existsSync(LOG_DIR)) return [];
  return fs
    .readdirSync(LOG_DIR)
    .filter((f) => f.endsWith('.log'))
    .map((f) => {
      const st = fs.statSync(path.join(LOG_DIR, f));
      return { name: f, size: st.size, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

// Guard against path traversal — only files directly in LOG_DIR.
function safeLogPath(name) {
  const p = path.join(LOG_DIR, path.basename(name));
  return p.endsWith('.log') ? p : null;
}

// Truncate logs to empty (safe while supervisord keeps them open in append mode);
// remove rotated .log.N backups. Pass a file to clear just one.
function clearLogs(file) {
  const cleared = [];
  if (file) { const p = safeLogPath(file); if (p && fs.existsSync(p)) { fs.truncateSync(p, 0); cleared.push(path.basename(p)); } return cleared; }
  for (const f of fs.readdirSync(LOG_DIR)) {
    const p = path.join(LOG_DIR, f);
    if (f.endsWith('.log')) { try { fs.truncateSync(p, 0); cleared.push(f); } catch { /* skip */ } }
    else if (/\.log\.\d+$/.test(f)) { try { fs.unlinkSync(p); cleared.push(f); } catch { /* skip */ } }
  }
  return cleared;
}

app.get(`${LP}/api/files`, (_req, res) => res.json(listLogs()));

app.get(`${LP}/api/tail`, (req, res) => {
  const file = safeLogPath(req.query.file || '');
  if (!file || !fs.existsSync(file)) return res.status(404).json({ error: 'not found' });
  const n = Math.min(parseInt(req.query.n || '500', 10), 5000);
  const q = (req.query.q || '').toString();
  let lines = fs.readFileSync(file, 'utf8').split('\n');
  if (q) {
    let re;
    try { re = new RegExp(q, 'i'); } catch { re = null; }
    lines = lines.filter((l) => (re ? re.test(l) : l.toLowerCase().includes(q.toLowerCase())));
  }
  res.type('text/plain').send(lines.slice(-n).join('\n'));
});

// Search across ALL log files at once.
app.get(`${LP}/api/search`, (req, res) => {
  const q = (req.query.q || '').toString();
  if (!q) return res.json([]);
  let re;
  try { re = new RegExp(q, 'i'); } catch { re = null; }
  const out = [];
  for (const { name } of listLogs()) {
    const file = path.join(LOG_DIR, name);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((l, i) => {
      const hit = re ? re.test(l) : l.toLowerCase().includes(q.toLowerCase());
      if (hit) out.push({ file: name, line: i + 1, text: l });
    });
  }
  res.json(out.slice(0, 1000));
});

app.post(`${LP}/api/clear`, (req, res) => res.json({ cleared: clearLogs(req.query.file) }));

app.get(LP, (_req, res) => res.type('html').send(PAGE));
app.get(`${LP}/`, (_req, res) => res.type('html').send(PAGE));

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>udev logs</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 body{font:14px/1.4 ui-monospace,Menlo,Consolas,monospace;margin:0;background:#0d1117;color:#c9d1d9}
 header{padding:10px 14px;background:#161b22;border-bottom:1px solid #30363d;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
 select,input,button{background:#0d1117;color:#c9d1d9;border:1px solid #30363d;border-radius:6px;padding:6px 8px;font:inherit}
 button{cursor:pointer}
 #out{white-space:pre-wrap;padding:12px 14px;margin:0}
 .hit{color:#e3b341}
 .file{color:#58a6ff}
 small{color:#8b949e}
</style></head><body>
<header>
 <strong>udev logs</strong>
 <select id="file"></select>
 <input id="q" placeholder="filter / regex" size="24">
 <button onclick="loadTail()">Tail</button>
 <button onclick="search()">Search all</button>
 <button onclick="clearLogs()" title="Truncate all logs">Clear</button>
 <label><input type="checkbox" id="auto"> auto</label>
 <small id="status"></small>
</header>
<pre id="out"></pre>
<script>
const out=document.getElementById('out'),sel=document.getElementById('file'),q=document.getElementById('q'),st=document.getElementById('status');
async function files(){const r=await fetch('${B}${LP}/api/files');const j=await r.json();
 j.sort((a,b)=>a.name<b.name?-1:1);
 const cur=sel.value;
 sel.innerHTML=j.map(f=>'<option value="'+f.name+'">'+f.name+'</option>').join('');
 if(cur&&j.some(f=>f.name===cur))sel.value=cur;
 st.textContent=j.length+' files';}
async function loadTail(){const r=await fetch('${B}${LP}/api/tail?file='+encodeURIComponent(sel.value)+'&q='+encodeURIComponent(q.value)+'&n=1000');
 out.textContent=await r.text();out.scrollTop=out.scrollHeight;}
async function search(){const r=await fetch('${B}${LP}/api/search?q='+encodeURIComponent(q.value));const j=await r.json();
 out.innerHTML=j.map(h=>'<span class="file">'+h.file+':'+h.line+'</span> '+h.text.replace(/</g,'&lt;')).join('\\n')||'(no matches)';}
async function clearLogs(){if(!confirm('Truncate ALL workspace logs to empty?'))return;
 const r=await fetch('${B}${LP}/api/clear',{method:'POST'});const j=await r.json();
 out.textContent='cleared: '+(j.cleared||[]).join(', ');files();}
document.getElementById('auto').onchange=e=>{window._t&&clearInterval(window._t);if(e.target.checked)window._t=setInterval(loadTail,2000);};
sel.onchange=loadTail;
files();setInterval(files,5000);
</script></body></html>`;

// ---------------------------------------------------------------------------
// Frontend log capture. nginx injects <script src="/__udev/log.js"> into your
// app's HTML; that script wraps console.* and ships batches here, where we
// append them to frontend.log so they show up in /logs (and Claude can read).
// ---------------------------------------------------------------------------
const CLIENT_JS = `(function(){
  if (window.__udevLoggerInstalled) return;
  window.__udevLoggerInstalled = true;
  var ep='${B}/__udev/log', queue=[], timer=null;
  function flush(){
    if(!queue.length) return;
    var body=JSON.stringify(queue.splice(0,queue.length));
    try{
      if(navigator.sendBeacon){ navigator.sendBeacon(ep, body); }
      else{ fetch(ep,{method:'POST',headers:{'content-type':'application/json'},body:body,keepalive:true}); }
    }catch(e){}
  }
  function schedule(){ if(timer) return; timer=setTimeout(function(){timer=null;flush();},500); }
  function ser(a){ try{ if(typeof a==='string') return a; if(a instanceof Error) return a.stack||a.message; return JSON.stringify(a,function(k,v){return v instanceof Error?(v.stack||v.message):v;}); }catch(e){ return String(a); } }
  function emit(level,msg){ try{ queue.push({t:new Date().toISOString(),level:level,msg:msg,url:location.pathname}); if(queue.length>=100) flush(); else schedule(); }catch(e){} }
  function args2(a){ return Array.prototype.slice.call(a).map(ser).join(' '); }
  // Every console method.
  ['log','info','warn','error','debug','trace','dir','dirxml','table','group','groupCollapsed','count','timeEnd'].forEach(function(m){
    var orig=console[m]?console[m].bind(console):function(){};
    console[m]=function(){ try{ emit(m,args2(arguments)); }catch(e){} return orig.apply(console,arguments); };
  });
  if(console.assert){ var oa=console.assert.bind(console); console.assert=function(c){ try{ if(!c) emit('assert','Assertion failed: '+Array.prototype.slice.call(arguments,1).map(ser).join(' ')); }catch(e){} return oa.apply(console,arguments); }; }
  // Uncaught errors AND failed resource loads (img/script/css) — capture phase.
  window.addEventListener('error',function(e){
    try{
      if(e.target&&e.target!==window&&(e.target.src||e.target.href)){
        emit('resource','Failed to load '+((e.target.tagName||'').toLowerCase())+': '+(e.target.src||e.target.href));
      } else {
        emit('uncaught',(e.message||'Error')+(e.error&&e.error.stack?('\\n'+e.error.stack):(e.filename?(' ('+e.filename+':'+e.lineno+':'+e.colno+')'):'')));
      }
    }catch(_){}
  },true);
  // Unhandled promise rejections.
  window.addEventListener('unhandledrejection',function(e){ try{ emit('unhandledrejection',ser(e&&e.reason)); }catch(_){} });
  // CSP / permission violations.
  try{ document.addEventListener('securitypolicyviolation',function(e){ try{ emit('csp','CSP blocked '+e.violatedDirective+' '+(e.blockedURI||'')+(e.sourceFile?(' @'+e.sourceFile+':'+e.lineNumber):'')); }catch(_){} }); }catch(_){}
  // Network errors: fetch (rejections + HTTP 4xx/5xx).
  if(window.fetch){ var of=window.fetch; window.fetch=function(input){ var url=(typeof input==='string')?input:(input&&input.url)||''; var p=of.apply(this,arguments);
    if((''+url).indexOf('/__udev/')===-1){ try{ p.then(function(r){ try{ if(r&&!r.ok) emit('network','HTTP '+r.status+' '+((r&&r.url)||url)); }catch(_){} },function(err){ try{ emit('network','fetch failed '+url+': '+ser(err)); }catch(_){} }); }catch(_){} }
    return p; }; }
  // Network errors: XMLHttpRequest (errors, timeouts, 4xx/5xx).
  if(window.XMLHttpRequest&&XMLHttpRequest.prototype){ var ox=XMLHttpRequest.prototype.open, sx=XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open=function(m,u){ try{ this.__u={m:m,u:u}; }catch(_){} return ox.apply(this,arguments); };
    XMLHttpRequest.prototype.send=function(){ var x=this; try{ if(x.__u&&(''+x.__u.u).indexOf('/__udev/')===-1){
      x.addEventListener('error',function(){ emit('network','XHR error '+x.__u.m+' '+x.__u.u); });
      x.addEventListener('timeout',function(){ emit('network','XHR timeout '+x.__u.m+' '+x.__u.u); });
      x.addEventListener('load',function(){ try{ if(x.status>=400) emit('network','HTTP '+x.status+' '+x.__u.m+' '+x.__u.u); }catch(_){} });
    } }catch(_){} return sx.apply(this,arguments); }; }
  window.addEventListener('beforeunload',flush);
  emit('info','[udev] frontend capture active (console.*, errors, rejections, CSP, network)');
})();`;

app.get('/__udev/log.js', (_req, res) => res.type('application/javascript').send(CLIENT_JS));

// ---------------------------------------------------------------------------
// Tiny workspace nav bar, injected by nginx into served HTML. The link targets
// are written by render.mjs into nav.json (so they reflect the manifest); we
// build the bar via DOM and set hrefs in JS so CloudCLI's src/href rewriting
// can't touch it.
// ---------------------------------------------------------------------------
const NAV_FILE = path.join(LOG_DIR, '..', 'nav.json');
function navItems() {
  try { return JSON.parse(fs.readFileSync(NAV_FILE, 'utf8')); }
  catch { return [{ label: 'App', href: `${B}/` }, { label: 'Claude', href: B + CP }, { label: 'Code', href: `${B}${COP}/` }, { label: 'Logs', href: B + LP }]; }
}
const NAV_BODY = `(function(){
  if(window.__udevNavInstalled) return; window.__udevNavInstalled=true;
  var cur=location.pathname;
  var bar=document.createElement('div');
  bar.style.cssText='position:fixed;top:6px;left:50%;transform:translateX(-50%);z-index:2147483647;display:flex;gap:1px;align-items:center;padding:2px 4px;border-radius:9px;background:rgba(18,20,26,.82);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);border:1px solid rgba(255,255,255,.12);font:11px/1 system-ui,-apple-system,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.35)';
  ITEMS.forEach(function(it){
    var a=document.createElement('a');
    a.textContent=it.label; a.href=it.href;
    var base=it.href.replace(/\\/$/,'')||'/';
    var active=(base==='/')?(cur==='/'):(cur===base||cur.indexOf(base+'/')===0);
    a.style.cssText='color:'+(active?'#fff':'#aeb6c2')+';text-decoration:none;padding:2px 7px;border-radius:6px;white-space:nowrap;'+(active?'background:rgba(88,166,255,.28)':'');
    a.onmouseenter=function(){ if(!active) a.style.background='rgba(255,255,255,.12)'; };
    a.onmouseleave=function(){ if(!active) a.style.background='transparent'; };
    bar.appendChild(a);
  });
  var x=document.createElement('span');
  x.textContent='\\u00d7'; x.title='hide'; x.style.cssText='cursor:pointer;color:#6b7280;padding:0 3px 0 5px;font-size:13px;line-height:1';
  x.onclick=function(){ bar.style.display='none'; var dot=document.createElement('div');
    dot.textContent='\\u2261'; dot.title='udev nav';
    dot.style.cssText='position:fixed;top:4px;left:50%;transform:translateX(-50%);z-index:2147483647;cursor:pointer;font:13px system-ui;color:#8b949e;background:rgba(18,20,26,.7);padding:1px 7px;border-radius:6px;border:1px solid rgba(255,255,255,.1)';
    dot.onclick=function(){ if(dot.parentNode) dot.parentNode.removeChild(dot); bar.style.display='flex'; };
    document.body.appendChild(dot); };
  bar.appendChild(x);
  function mount(){ if(document.body){ document.body.appendChild(bar); } else { setTimeout(mount,50); } }
  mount();
})();`;
app.get('/__udev/nav.js', (_req, res) =>
  res.type('application/javascript').send('var ITEMS=' + JSON.stringify(navItems()) + ';\n' + NAV_BODY));

app.post('/__udev/log', express.text({ type: () => true, limit: '1mb' }), (req, res) => {
  try {
    let entries = JSON.parse(req.body || '[]');
    if (!Array.isArray(entries)) entries = [entries];
    const lines = entries
      .map((e) => `${e.t || new Date().toISOString()} [${e.level || 'log'}] (${e.url || '-'}) ${typeof e.msg === 'string' ? e.msg : JSON.stringify(e.msg)}`)
      .join('\n');
    if (lines) fs.appendFileSync(path.join(LOG_DIR, 'frontend.log'), lines + '\n');
  } catch { /* ignore malformed beacons */ }
  res.status(204).end();
});

app.listen(PORT, '0.0.0.0', () => console.log(`[logserver] listening on :${PORT}, dir=${LOG_DIR}`));
