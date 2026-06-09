// The "root app" served at / on the workspace host — your product's home page.
// Listens on a fixed port (4000) so it doesn't collide with the other sample
// (PORT=3000). With features.claudeRewrite the app owns the whole root (incl.
// /api,/ws,/shell,/health); without it, those belong to CloudCLI.
import http from 'node:http';

const PORT = 4000;
let hits = 0;

const page = () => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>My App — udev workspace</title>
<style>
 body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#0d1117;color:#e6edf3;
   display:flex;min-height:100vh;align-items:center;justify-content:center}
 .card{max-width:640px;padding:32px}
 h1{margin:0 0 4px} .sub{color:#8b949e;margin-bottom:24px}
 a{display:block;padding:14px 18px;margin:10px 0;border:1px solid #30363d;border-radius:10px;
   color:#e6edf3;text-decoration:none;background:#161b22}
 a:hover{border-color:#58a6ff} .tag{color:#58a6ff;font-weight:600}
 code{color:#e3b341}
</style></head><body><div class="card">
 <h1>🚀 My App</h1>
 <div class="sub">This is your project, served at the workspace root (hit #${++hits}).</div>
 <a href="/__claude"><span class="tag">/__claude</span> — code with Claude (CloudCLI UI)</a>
 <a href="/__code/"><span class="tag">/__code/</span> — edit files (code-server)</a>
 <a href="/__logs"><span class="tag">/__logs</span> — search process logs</a>
 <a href="/sample"><span class="tag">/sample</span> — the other sample service</a>
 <p class="sub">Gateway paths (not yours): <code>/__claude /__code /__logs /__udev</code></p>
</div>
<script>
 // These browser logs are captured by the injected udev logger and shipped to
 // .udev/logs/frontend.log — open /__logs and pick frontend.log (or search).
 console.log('[my-app] page loaded at', location.pathname);
 console.info('[my-app] info line', { hits: ${hits} });
 console.warn('[my-app] sample warning from the frontend');
 console.error('[my-app] sample error from the frontend');
</script>
</body></html>`;

http.createServer((req, res) => {
  console.log(`${new Date().toISOString()} ${req.method} ${req.url}`);
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(page());
}).listen(PORT, '0.0.0.0', () => console.log(`home (root app) listening on :${PORT}`));
