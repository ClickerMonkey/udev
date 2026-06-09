// Minimal sample project to exercise the udev workspace: an HTTP server that
// logs each request (so logs show up in the log search UI) and is reachable
// through the manifest route /api.
import http from 'node:http';

const PORT = parseInt(process.env.PORT || '3000', 10);
let hits = 0;

const server = http.createServer((req, res) => {
  hits += 1;
  const line = `${new Date().toISOString()} ${req.method} ${req.url} (hit #${hits})`;
  console.log(line);
  if (req.url.startsWith('/api/health')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, hits }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end(`hello from sample-app — ${line}\n`);
});

server.listen(PORT, '0.0.0.0', () => console.log(`sample-app listening on :${PORT}`));
