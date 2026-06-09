// A sample app that genuinely lives at /api on the workspace host — the case
// that needs CloudCLI moved off the root /api (UDEV_CLAUDE_REWRITE=1).
// Serves any /api/* path so we can prove it owns that prefix.
import http from 'node:http';

const PORT = 5000;
let hits = 0;

http.createServer((req, res) => {
  hits += 1;
  console.log(`my-api ${req.method} ${req.url} (hit #${hits})`);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ service: 'my-api', owns: '/api', path: req.url, hits, ts: new Date().toISOString() }));
}).listen(PORT, '0.0.0.0', () => console.log(`my-api listening on :${PORT} (serves /api/*)`));
