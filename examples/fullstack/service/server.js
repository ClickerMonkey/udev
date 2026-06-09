// A "normal" HTTP service (dependency-free): serves HTML at its root and JSON
// under /api — i.e. whatever an app serves over plain HTTP. Exposed at /service.
import http from 'node:http';

const PORT = process.env.PORT || 6000;

http.createServer((req, res) => {
  console.log(`service ${req.method} ${req.url}`);
  if (req.url.startsWith('/api')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ service: 'service', path: req.url, time: new Date().toISOString() }));
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><head><title>Service</title></head>'
    + '<body style="font-family:system-ui;background:#0d1117;color:#e6edf3;padding:24px">'
    + '<h1>Normal HTTP service</h1><p>Serves HTML here and JSON at <code>/service/api</code>.</p></body></html>');
}).listen(PORT, '0.0.0.0', () => console.log(`service listening on :${PORT}`));
