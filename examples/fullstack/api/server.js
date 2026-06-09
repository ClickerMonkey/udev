// REST API + WebSocket server (dependency-free, raw RFC6455).
// REST at /api/*, WebSocket at /api/ws (echo + a periodic time push).
import http from 'node:http';
import crypto from 'node:crypto';

const PORT = process.env.PORT || 5000;

const server = http.createServer((req, res) => {
  console.log(`api ${req.method} ${req.url}`);
  if (req.url.startsWith('/api/hello')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ service: 'api', msg: 'hello from REST', time: new Date().toISOString() }));
  }
  if (req.url.startsWith('/api/health')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found', url: req.url }));
});

// --- minimal WebSocket at /api/ws ---
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function send(sock, obj) {
  const p = Buffer.from(JSON.stringify(obj));
  let head;
  if (p.length < 126) head = Buffer.from([0x81, p.length]);
  else { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(p.length, 2); }
  sock.write(Buffer.concat([head, p]));
}
server.on('upgrade', (req, sock) => {
  if (!req.url.startsWith('/api/ws')) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  console.log('api ws: client connected');
  send(sock, { type: 'welcome', msg: 'connected to /api/ws' });
  const timer = setInterval(() => send(sock, { type: 'tick', time: new Date().toISOString() }), 2000);
  const stop = () => clearInterval(timer);
  sock.on('data', (buf) => {
    const op = buf[0] & 0x0f;
    if (op === 0x8) { stop(); sock.end(); return; } // close frame
    let len = buf[1] & 0x7f; let off = 2;
    if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
    const mask = buf.slice(off, off + 4); off += 4;
    const data = Buffer.from(buf.slice(off, off + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    send(sock, { type: 'echo', msg: data.toString() });
  });
  sock.on('close', stop);
  sock.on('error', stop);
});

server.listen(PORT, '0.0.0.0', () => console.log(`api (REST+WS) listening on :${PORT}`));
