#!/usr/bin/env node
// Approval broker: a PreToolUse hook calls POST /approve and blocks; the broker
// posts an Approve/Deny message to Slack (Socket Mode) and resolves when you
// click. Slack is optional — without tokens the core still works via POST /decide
// (used for tests and any other approval UI). Listens on loopback only.
import http from 'node:http';

const PORT = parseInt(process.env.UDEV_APPROVAL_PORT || '8095', 10);
const TIMEOUT = parseInt(process.env.UDEV_APPROVAL_TIMEOUT || '300', 10) * 1000;
const DEFAULT = process.env.UDEV_APPROVAL_DEFAULT === 'allow' ? 'allow' : 'deny'; // on timeout
const CHANNEL = process.env.UDEV_APPROVAL_CHANNEL || '#approvals';

const pending = new Map(); // id -> { resolve, tool, summary, ts, timer }

function decide(id, decision) {
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  clearTimeout(p.timer);
  p.resolve(decision === 'approve' ? 'allow' : 'deny');
  return true;
}

// --- optional Slack Socket Mode adapter (lazy; skipped without tokens) ---
let slack = null;
async function initSlack() {
  if (!process.env.SLACK_BOT_TOKEN || !process.env.SLACK_APP_TOKEN) {
    console.log('[approval] Slack not configured (set SLACK_BOT_TOKEN + SLACK_APP_TOKEN); core /decide still works');
    return;
  }
  try {
    const { SocketModeClient } = await import('@slack/socket-mode');
    const { WebClient } = await import('@slack/web-api');
    const web = new WebClient(process.env.SLACK_BOT_TOKEN);
    const socket = new SocketModeClient({ appToken: process.env.SLACK_APP_TOKEN });
    socket.on('interactive', async ({ body, ack }) => {
      await ack();
      const a = body.actions && body.actions[0];
      if (!a) return;
      const [decision, id] = String(a.value).split(':');
      decide(id, decision);
      try { await web.chat.update({ channel: body.channel.id, ts: body.message.ts, text: `Tool ${decision === 'approve' ? '✅ approved' : '⛔ denied'} by <@${body.user.id}>`, blocks: [] }); } catch { /* */ }
    });
    await socket.start();
    slack = {
      post: (id, tool, summary) => web.chat.postMessage({
        channel: CHANNEL,
        text: `Approval needed: ${tool}`,
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `*Approval needed* \`${tool}\`\n${summary}` } },
          { type: 'actions', elements: [
            { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, value: `approve:${id}` },
            { type: 'button', style: 'danger', text: { type: 'plain_text', text: 'Deny' }, value: `deny:${id}` },
          ] },
        ],
      }),
    };
    console.log('[approval] Slack Socket Mode connected');
  } catch (e) { console.error('[approval] Slack init failed:', e.message); }
}

const readBody = (req) => new Promise((res) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => res(d)); });

http.createServer(async (req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  try {
    if (req.method === 'POST' && req.url === '/approve') {
      const { id, tool, summary } = JSON.parse((await readBody(req)) || '{}');
      const decision = await new Promise((resolve) => {
        const timer = setTimeout(() => { pending.delete(id); resolve(DEFAULT); }, TIMEOUT);
        pending.set(id, { resolve, tool, summary, ts: Date.now(), timer });
        if (slack) slack.post(id, tool, summary).catch((e) => console.error('[approval] slack post failed:', e.message));
      });
      return json(200, { id, decision });
    }
    if (req.method === 'POST' && req.url === '/decide') {
      const { id, decision } = JSON.parse((await readBody(req)) || '{}');
      const ok = decide(id, decision);
      return json(ok ? 200 : 404, { ok, id });
    }
    if (req.method === 'GET' && req.url === '/pending') {
      return json(200, [...pending.entries()].map(([id, p]) => ({ id, tool: p.tool, summary: p.summary, ts: p.ts })));
    }
    json(404, { error: 'not found' });
  } catch (e) { json(500, { error: e.message }); }
}).listen(PORT, '127.0.0.1', () => console.log(`[approval] broker on 127.0.0.1:${PORT} (timeout=${TIMEOUT / 1000}s, default=${DEFAULT})`));

initSlack();
