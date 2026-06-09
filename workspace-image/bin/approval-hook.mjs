#!/usr/bin/env node
// Claude Code PreToolUse hook: gate selected tools behind the approval broker
// (Slack). Reads the hook event on stdin; for a gated tool it blocks on the
// broker and emits an allow/deny permissionDecision. Non-gated tools fall
// through to the normal permission flow (no output, exit 0).
//
// Gate list: UDEV_APPROVAL_GATE, comma-separated. Each entry is "Tool" (gate all
// uses of that tool) or "Tool:substring" (gate only when the tool input contains
// the substring), e.g. "Write,Bash:git push,Bash:deploy".
import http from 'node:http';

const PORT = process.env.UDEV_APPROVAL_PORT || '8095';
const GATE = (process.env.UDEV_APPROVAL_GATE || '').split(',').map((s) => s.trim()).filter(Boolean);

function gated(tool, input) {
  const hay = JSON.stringify(input || {});
  for (const g of GATE) {
    const i = g.indexOf(':');
    const t = i === -1 ? g : g.slice(0, i);
    const pat = i === -1 ? '' : g.slice(i + 1);
    if (t !== tool && t !== '*') continue;
    if (!pat || hay.includes(pat)) return true;
  }
  return false;
}

function summarize(input) {
  if (input && input.command) return '```' + String(input.command).slice(0, 400) + '```';
  if (input && input.file_path) return String(input.file_path);
  return '```' + JSON.stringify(input || {}).slice(0, 300) + '```';
}

function emit(decision, reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason || '' } }));
  process.exit(0);
}

let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  let ev = {}; try { ev = JSON.parse(raw); } catch { /* */ }
  const tool = ev.tool_name || '';
  const input = ev.tool_input || {};
  if (!GATE.length || !gated(tool, input)) process.exit(0); // not gated -> normal flow

  const id = ev.tool_use_id || `${tool}-${Date.now()}-${Math.round(Math.random() * 1e6)}`;
  const payload = JSON.stringify({ id, tool, summary: summarize(input) });
  const req = http.request(
    { host: '127.0.0.1', port: PORT, path: '/approve', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } },
    (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { let decision = 'deny'; try { decision = JSON.parse(d).decision; } catch { /* */ } emit(decision === 'allow' ? 'allow' : 'deny', decision === 'allow' ? 'Approved via Slack' : 'Denied or timed out'); }); },
  );
  req.on('error', () => emit('deny', 'Approval broker unreachable'));
  req.write(payload); req.end();
});
