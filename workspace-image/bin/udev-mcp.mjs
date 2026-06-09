#!/usr/bin/env node
// The `udev` MCP server — gives Claude tools to understand and operate the
// workspace: inspect config, control processes (start/stop/restart), run
// build/setup per component, and read/search/clear logs. Registered at user
// scope by the entrypoint so any Claude session in the workspace can use it.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE = process.env.UDEV_WORKSPACE || '/workspace';
const LOG_DIR = process.env.UDEV_LOG_DIR || path.join(WORKSPACE, '.udev', 'logs');
const SUPERVISOR_CONF = process.env.UDEV_SUPERVISOR_CONF || '/opt/udev/run/supervisord.conf';
const NGINX_CONF = process.env.UDEV_NGINX_CONF || '/etc/nginx/dynamic/nginx.conf';
const MANIFEST = process.env.UDEV_MANIFEST || '/etc/udev/project.yaml';
const RENDER = '/opt/udev/render.mjs';

// ---- logs --------------------------------------------------------------
function listLogs() {
  try {
    return fs.readdirSync(LOG_DIR).filter((f) => f.endsWith('.log'))
      .map((f) => { const s = fs.statSync(path.join(LOG_DIR, f)); return { name: f, bytes: s.size, mtime: new Date(s.mtimeMs).toISOString() }; })
      .sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  } catch { return []; }
}
const safe = (n) => { const p = path.join(LOG_DIR, path.basename(String(n))); return p.endsWith('.log') ? p : null; };
function tail(n, lines) { const p = safe(n); if (!p || !fs.existsSync(p)) return `not found: ${n}`; return fs.readFileSync(p, 'utf8').split('\n').slice(-Math.min(lines || 200, 5000)).join('\n'); }
function search(q, max) {
  let re; try { re = new RegExp(q, 'i'); } catch { re = null; }
  const out = [];
  for (const { name } of listLogs()) { fs.readFileSync(path.join(LOG_DIR, name), 'utf8').split('\n').forEach((l, i) => { if (re ? re.test(l) : l.toLowerCase().includes(String(q).toLowerCase())) out.push(`${name}:${i + 1}: ${l}`); }); }
  return out.slice(0, max || 200).join('\n') || '(no matches)';
}
function clearLogs(file) {
  const cleared = [];
  try {
    if (file) { const p = safe(file); if (p && fs.existsSync(p)) { fs.truncateSync(p, 0); cleared.push(path.basename(p)); } return cleared; }
    for (const f of fs.readdirSync(LOG_DIR)) { const p = path.join(LOG_DIR, f); if (f.endsWith('.log')) { try { fs.truncateSync(p, 0); cleared.push(f); } catch { /* */ } } else if (/\.log\.\d+$/.test(f)) { try { fs.unlinkSync(p); cleared.push(f); } catch { /* */ } } }
  } catch { /* */ }
  return cleared;
}

// ---- processes / config / build ---------------------------------------
function supervisor(...args) {
  try { return execFileSync('supervisorctl', ['-c', SUPERVISOR_CONF, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 }) || '(ok)'; }
  catch (e) { return `${e.stdout || ''}${e.stderr || ''}${e.code === 'ETIMEDOUT' ? '\n[timed out after 20s]' : `\n[exit ${e.status}]`}`; }
}
const describe = () => JSON.parse(execFileSync('node', [RENDER, 'describe'], { encoding: 'utf8', timeout: 20000 }));
function runPhase(phase, component) {
  let desc; try { desc = describe(); } catch (e) { return `describe failed: ${e.message}`; }
  const comps = component ? desc.components.filter((c) => c.name === component) : desc.components;
  if (!comps.length) return `no component named '${component}'`;
  let out = '';
  for (const c of comps) for (const cmd of (c[phase] || [])) {
    out += `\n$ [${c.name}] ${cmd}\n`;
    try { out += execSync(cmd, { cwd: c.dir, encoding: 'utf8', env: process.env, timeout: 300000 }); }
    catch (e) { out += `${e.stdout || ''}${e.stderr || ''}${e.code === 'ETIMEDOUT' ? '\n[timed out after 300s]' : `\n[exit ${e.status}]`}`; }
  }
  return out.trim() || `(no ${phase} steps)`;
}

// ---- process state + per-app status -----------------------------------
function procStates() {
  const out = {};
  for (const line of supervisor('status').split('\n')) {
    const m = line.match(/^(\S+)\s+(\w+)\s*(.*)$/);
    if (m) out[m[1]] = { state: m[2], detail: m[3].trim() };
  }
  return out;
}
const mapState = (s) => ({ RUNNING: 'running', STARTING: 'starting', STOPPING: 'stopping', STOPPED: 'stopped', FATAL: 'errored', BACKOFF: 'errored', EXITED: 'errored' }[s] || (s ? s.toLowerCase() : 'not-running'));

// Per-app view: each component's processes with a normalized state, port, routes
// and log file — so Claude can see what's running/stopped/errored and act.
function appStatus() {
  let desc; try { desc = describe(); } catch (e) { return { error: `describe failed: ${e.message}` }; }
  const st = procStates();
  const apps = [];
  for (const c of desc.components) {
    for (const r of c.run) {
      const p = st[r.program] || {};
      apps.push({
        component: c.name, program: r.program,
        state: mapState(p.state), supervisor: p.state || 'NOT_LOADED', detail: p.detail || '',
        port: c.env?.PORT || (c.routes[0] && c.routes[0].port) || null,
        routes: c.routes.map((x) => x.match),
        cmd: r.cmd, dir: r.cwd, logFile: `${r.program}.log`,
      });
    }
  }
  const builtins = ['claude-ui', 'code-server', 'logserver'].map((n) => ({ name: n, state: mapState(st[n]?.state), detail: st[n]?.detail || '' }));
  return { logDir: desc.logDir, apps, builtins };
}

// ---- git ---------------------------------------------------------------
function git(args, component) {
  let cwd = WORKSPACE;
  if (component) { try { const c = describe().components.find((x) => x.name === component); if (c) cwd = c.dir; } catch { /* */ } }
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }) || '(ok)'; }
  catch (e) { return `${e.stdout || ''}${e.stderr || ''}${e.code === 'ETIMEDOUT' ? '\n[timed out after 60s]' : `\n[exit ${e.status}]`}`; }
}

// ---- server ------------------------------------------------------------
const server = new Server({ name: 'udev', version: '0.2.0' }, { capabilities: { tools: {} } });
const T = (text) => ({ content: [{ type: 'text', text: String(text) }] });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'describe_workspace', description: 'Full workspace config: components (paths, dirs, repos), their run program names, ports, routes, build/setup commands, app ports, and feature flags. Start here to understand what runs and how it is wired.', inputSchema: { type: 'object', properties: {} } },
    { name: 'get_manifest', description: 'Return the raw project manifest (project.yaml / udev.yaml).', inputSchema: { type: 'object', properties: {} } },
    { name: 'get_gateway_config', description: 'Return the rendered nginx gateway config (all routing).', inputSchema: { type: 'object', properties: {} } },
    { name: 'list_processes', description: 'Status of every supervised process (claude-ui, code-server, logserver, and each component run-*).', inputSchema: { type: 'object', properties: {} } },
    { name: 'app_status', description: 'Per-app view: each component process with a normalized state (running | stopped | errored | starting | not-running), its port, routes, and log file. Use to see what is up/down and why.', inputSchema: { type: 'object', properties: {} } },
    { name: 'start_process', description: 'Start a supervised process by program name (from describe_workspace or list_processes).', inputSchema: { type: 'object', properties: { program: { type: 'string' } }, required: ['program'] } },
    { name: 'stop_process', description: 'Stop a supervised process by program name.', inputSchema: { type: 'object', properties: { program: { type: 'string' } }, required: ['program'] } },
    { name: 'restart_process', description: 'Restart a supervised process by program name (e.g. after a rebuild).', inputSchema: { type: 'object', properties: { program: { type: 'string' } }, required: ['program'] } },
    { name: 'build', description: "Run a component's build steps in its own dir/env (or all components if omitted). Returns combined output.", inputSchema: { type: 'object', properties: { component: { type: 'string' } } } },
    { name: 'setup', description: "Run a component's setup steps (or all). Returns combined output.", inputSchema: { type: 'object', properties: { component: { type: 'string' } } } },
    { name: 'list_logs', description: 'List all log files (each process + captured browser frontend.log).', inputSchema: { type: 'object', properties: {} } },
    { name: 'tail_log', description: 'Last N lines of one log file.', inputSchema: { type: 'object', properties: { file: { type: 'string' }, lines: { type: 'number' } }, required: ['file'] } },
    { name: 'search_logs', description: 'Regex/substring search across ALL logs (process + frontend).', inputSchema: { type: 'object', properties: { query: { type: 'string' }, max: { type: 'number' } }, required: ['query'] } },
    { name: 'clear_logs', description: 'Truncate logs to empty for a clean slate between runs (optionally one file).', inputSchema: { type: 'object', properties: { file: { type: 'string' } } } },
    { name: 'git_status', description: 'git status (short + branch) in the workspace, or a component\'s repo dir.', inputSchema: { type: 'object', properties: { component: { type: 'string' } } } },
    { name: 'git_push', description: 'git push (optionally remote/branch) from the workspace or a component dir. Credentials are already injected.', inputSchema: { type: 'object', properties: { component: { type: 'string' }, remote: { type: 'string' }, branch: { type: 'string' } } } },
    { name: 'git_pull', description: 'git pull in the workspace or a component dir.', inputSchema: { type: 'object', properties: { component: { type: 'string' } } } },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: a = {} } = req.params;
  try {
    switch (name) {
      case 'describe_workspace': return T(execFileSync('node', [RENDER, 'describe'], { encoding: 'utf8' }));
      case 'get_manifest': return T(fs.readFileSync(MANIFEST, 'utf8'));
      case 'get_gateway_config': return T(fs.existsSync(NGINX_CONF) ? fs.readFileSync(NGINX_CONF, 'utf8') : '(no gateway config)');
      case 'list_processes': return T(supervisor('status'));
      case 'app_status': return T(JSON.stringify(appStatus(), null, 2));
      case 'start_process': return T(supervisor('start', a.program));
      case 'stop_process': return T(supervisor('stop', a.program));
      case 'restart_process': return T(supervisor('restart', a.program));
      case 'build': return T(runPhase('build', a.component));
      case 'setup': return T(runPhase('setup', a.component));
      case 'list_logs': return T(JSON.stringify(listLogs(), null, 2));
      case 'tail_log': return T(tail(a.file, a.lines));
      case 'search_logs': return T(search(a.query, a.max));
      case 'clear_logs': { const c = clearLogs(a.file); return T(c.length ? `Cleared ${c.length}: ${c.join(', ')}` : 'No logs to clear'); }
      case 'git_status': return T(git(['status', '--short', '--branch'], a.component));
      case 'git_push': return T(git(['push', ...(a.remote ? [a.remote] : []), ...(a.branch ? [a.branch] : [])], a.component));
      case 'git_pull': return T(git(['pull'], a.component));
      default: return T(`unknown tool: ${name}`);
    }
  } catch (e) { return T(`error: ${e.message}`); }
});

await server.connect(new StdioServerTransport());
