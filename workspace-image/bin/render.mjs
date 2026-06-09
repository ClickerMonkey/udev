#!/usr/bin/env node
// udev manifest renderer.
// Reads the project manifest (YAML) and emits the artifacts the entrypoint needs:
//   env        -> shell `export` lines for manifest.env
//   repo       -> "<repo>\t<branch>" line
//   steps PH   -> one command per line for phase PH (setup|build)
//   mcp             -> writes <workspace>/.mcp.json (Claude MCP servers)
//   supervisor      -> writes the supervisord config (built-in apps + run cmds)
//   nginx           -> writes the nginx gateway config (routes + injections)
//   describe        -> JSON description of the workspace (for the udev MCP)
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

const MANIFEST = process.env.UDEV_MANIFEST || '/etc/udev/project.yaml';
const WORKSPACE = process.env.UDEV_WORKSPACE || '/workspace';
const LOG_DIR = path.join(WORKSPACE, '.udev', 'logs');
const RUN_DIR = process.env.UDEV_RUN_DIR || '/opt/udev/run';

// Host the nginx gateway uses to reach this workspace's services. In a K8s pod
// (nginx as a sidecar) this is 127.0.0.1; in docker-compose (nginx as a separate
// container) it is the workspace service name.
const ROUTE_HOST = process.env.UDEV_ROUTE_HOST || '127.0.0.1';

const APP_PORTS = {
  claude: process.env.UDEV_CLAUDE_PORT || '3001',
  code: process.env.UDEV_CODE_PORT || '8080',
  logs: process.env.UDEV_LOGS_PORT || '8090',
};

function load() {
  if (!fs.existsSync(MANIFEST)) {
    console.error(`[render] manifest not found: ${MANIFEST}`);
    return {};
  }
  return YAML.parse(fs.readFileSync(MANIFEST, 'utf8')) || {};
}

const shEsc = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

// Expand ${VAR} in manifest values from the container/pod environment, so you
// can feed pod env vars into a component's process env (and rename them).
// Only ${VAR} form (explicit) — unset vars become empty.
const expand = (v) => String(v).replace(/\$\{(\w+)\}/g, (_, k) => process.env[k] ?? '');

// Normalize the manifest into components. Top-level repo/env/setup/build/run/
// routes form an implicit "root" component (path "."); `components:` adds more.
// This one model covers monorepos (components are subdirs of one checkout) and
// multi-repo (each component clones its own repo into its path).
function manifestComponents(m) {
  const mk = (c, root) => ({
    name: c.name || (root ? (m.project || 'root') : 'component'),
    path: root ? '.' : (c.path || c.name || '.'),
    repo: c.repo || '', branch: c.branch || '',
    env: c.env || {}, setup: c.setup || [], build: c.build || [],
    run: c.run || [], routes: c.routes || [],
    promote: c.promote ?? false, // promote .mcp.json / CLAUDE.md up to workspace root
    basePathEnv: c.basePathEnv || null,       // env var to receive the app's base path
    basePathRewrite: c.basePathRewrite ?? false, // or sub_filter the app's absolute URLs
  });
  return [mk(m, true), ...(m.components || []).map((c) => mk(c, false))];
}

function cmdEnv() {
  // Global env only — exported into the entrypoint shell and inherited by all
  // processes (incl. Claude/CloudCLI). Per-component env is applied per process.
  const m = load();
  for (const [k, v] of Object.entries(m.env || {})) {
    process.stdout.write(`export ${k}=${shEsc(expand(v))}\n`);
  }
}

function cmdRepo() {
  const m = load();
  process.stdout.write(`${m.repo || ''}\t${m.branch || ''}\n`);
}

// Additional repos to clone (multi-repo): one "path<TAB>repo<TAB>branch" per
// component that declares its own repo. The root (path ".") is handled by `repo`.
function cmdComponentRepos() {
  const m = load();
  for (const c of manifestComponents(m)) {
    if (c.path === '.' || !c.repo) continue;
    process.stdout.write(`${c.path}\t${c.repo}\t${c.branch}\n`);
  }
}

// Emit a bash script running PHASE (setup|build) for every component, each in
// its own path with its own env.
function cmdSteps(phase) {
  const m = load();
  const lines = ['#!/usr/bin/env bash', 'set -o pipefail'];
  for (const c of manifestComponents(m)) {
    const steps = c[phase] || [];
    if (!steps.length) continue;
    const dir = c.path === '.' ? WORKSPACE : path.join(WORKSPACE, c.path);
    const exportsStr = Object.entries(c.env).map(([k, v]) => `export ${k}=${shEsc(expand(v))}`).join('; ');
    for (const s of steps) {
      const label = `${phase}:${c.name}`;
      lines.push(`echo "[udev] ${label}> ${String(s).replace(/"/g, '\\"')}"`);
      lines.push(`( cd ${shEsc(dir)}${exportsStr ? '; ' + exportsStr : ''}; ${s} ) || echo "[udev] WARN: ${label} failed"`);
    }
  }
  process.stdout.write(lines.join('\n') + '\n');
}

function cmdMcp() {
  const m = load();
  const servers = m.mcp || [];
  if (!servers.length) { console.error('[render] no project MCP servers declared'); return; }
  // Merge into any .mcp.json the repo already ships rather than clobbering it.
  const out = path.join(WORKSPACE, '.mcp.json');
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* none */ }
  const mcpServers = { ...(existing.mcpServers || {}) };
  for (const s of servers) {
    mcpServers[s.name] = {
      command: s.command,
      ...(s.args ? { args: s.args } : {}),
      ...(s.env ? { env: s.env } : {}),
      ...(s.type ? { type: s.type } : {}),
      ...(s.url ? { url: s.url } : {}),
    };
  }
  fs.writeFileSync(out, JSON.stringify({ ...existing, mcpServers }, null, 2));
  console.error(`[render] merged ${servers.length} project MCP servers into ${out}`);
}

// Per-component opt-in: merge a component's own .mcp.json servers and CLAUDE.md
// up into the workspace root, so a monorepo/multi-repo app can surface its Claude
// config workspace-wide. Component declares `promote: true` (both) or
// `promote: { mcp: true, claudeMd: true }`.
function cmdPromote() {
  const m = load();
  const out = path.join(WORKSPACE, '.mcp.json');
  let root = {};
  try { root = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* none */ }
  root.mcpServers = root.mcpServers || {};
  let mcpAdded = 0;
  const imports = [];
  for (const c of manifestComponents(m)) {
    if (c.path === '.' || !c.promote) continue;
    const prom = c.promote === true ? { mcp: true, claudeMd: true } : c.promote;
    const dir = path.join(WORKSPACE, c.path);
    if (prom.mcp) {
      try {
        const cm = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
        for (const [name, def] of Object.entries(cm.mcpServers || {})) {
          const key = root.mcpServers[name] ? `${c.name}_${name}` : name; // namespace only on clash
          root.mcpServers[key] = def; mcpAdded++;
        }
      } catch { /* no component .mcp.json */ }
    }
    if (prom.claudeMd && fs.existsSync(path.join(dir, 'CLAUDE.md'))) imports.push(`@${c.path}/CLAUDE.md`);
  }
  if (mcpAdded) { fs.writeFileSync(out, JSON.stringify(root, null, 2)); console.error(`[render] promoted ${mcpAdded} component MCP server(s)`); }

  // CLAUDE.md @imports — idempotent marked block at the workspace-root CLAUDE.md.
  const cmPath = path.join(WORKSPACE, 'CLAUDE.md');
  let existing = ''; try { existing = fs.readFileSync(cmPath, 'utf8'); } catch { /* none */ }
  existing = existing.replace(/\n?<!-- udev:imports:start -->[\s\S]*?<!-- udev:imports:end -->\n?/g, '');
  if (imports.length) {
    fs.writeFileSync(cmPath, `${existing}\n<!-- udev:imports:start -->\n${imports.join('\n')}\n<!-- udev:imports:end -->\n`);
    console.error(`[render] promoted ${imports.length} component CLAUDE.md import(s)`);
  } else if (existing && fs.existsSync(cmPath)) {
    fs.writeFileSync(cmPath, existing);
  }
}

// Install the PreToolUse approval hook into ~/.claude/settings.json (only when a
// gate list is configured). The matcher targets just the gated tools; the hook
// itself filters by the substring patterns and blocks on the Slack broker.
function cmdApproval() {
  const gate = (process.env.UDEV_APPROVAL_GATE || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!gate.length) { console.error('[render] approval disabled (no UDEV_APPROVAL_GATE)'); return; }
  const tools = [...new Set(gate.map((g) => (g.includes(':') ? g.slice(0, g.indexOf(':')) : g)))];
  const matcher = tools.includes('*') ? '' : tools.join('|');
  const settingsPath = path.join(process.env.HOME || '/home/node', '.claude', 'settings.json');
  let s = {};
  try { s = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { /* none */ }
  s.hooks = s.hooks || {};
  const list = (s.hooks.PreToolUse || []).filter((h) => !(h.hooks || []).some((x) => (x.command || '').includes('approval-hook.mjs')));
  list.push({ matcher, hooks: [{ type: 'command', command: 'node /opt/udev/approval-hook.mjs' }] });
  s.hooks.PreToolUse = list;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(s, null, 2));
  console.error(`[render] installed approval hook (gate: ${gate.join(', ')}) -> ${settingsPath}`);
}

function programBlock(name, command, opts = {}) {
  const log = path.join(LOG_DIR, `${name}.log`);
  const lines = [
    `[program:${name}]`,
    `command=${command}`,
    `directory=${opts.directory || WORKSPACE}`,
    `autostart=true`,
    `autorestart=${opts.autorestart ?? 'true'}`,
    `startsecs=${opts.startsecs ?? 2}`,
    `stopasgroup=true`,
    `killasgroup=true`,
    `stdout_logfile=${log}`,
    `stdout_logfile_maxbytes=10MB`,
    `stdout_logfile_backups=2`,
    `redirect_stderr=true`,
  ];
  if (opts.environment) lines.push(`environment=${opts.environment}`);
  return lines.join('\n') + '\n';
}

function cmdSupervisor() {
  const m = load();
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });

  let conf = '';
  conf += [
    '[supervisord]',
    'nodaemon=true',
    `logfile=${path.join(LOG_DIR, 'supervisord.log')}`,
    'logfile_maxbytes=10MB',
    'pidfile=/tmp/supervisord.pid',
    '',
    '[unix_http_server]',
    'file=/tmp/supervisor.sock',
    '',
    '[rpcinterface:supervisor]',
    'supervisor.rpcinterface_factory=supervisor.rpcinterface:make_main_rpcinterface',
    '',
    '[supervisorctl]',
    'serverurl=unix:///tmp/supervisor.sock',
    '',
  ].join('\n');

  // Built-in apps. Each pins its own PORT/bind so the project's (often PORT=3000)
  // manifest env — inherited so Claude & run-commands see it — can't hijack them.
  conf += programBlock(
    'code-server',
    `code-server --bind-addr 0.0.0.0:${APP_PORTS.code} --auth none ${WORKSPACE}`,
    { environment: `PORT="${APP_PORTS.code}"` },
  );
  conf += programBlock(
    'claude-ui',
    `cloudcli start --port ${APP_PORTS.claude}`,
    { environment: `HOST="0.0.0.0",CLAUDE_CLI_PATH="${process.env.CLAUDE_CLI_PATH || 'claude'}",SERVER_PORT="${APP_PORTS.claude}",PORT="${APP_PORTS.claude}"` },
  );
  conf += programBlock(
    'logserver',
    `node /opt/udev/logserver.mjs`,
    { environment: `PORT="${APP_PORTS.logs}",UDEV_LOG_DIR="${LOG_DIR}"`, directory: '/opt/udev' },
  );
  // Slack approval broker — only when a gate list is configured.
  if (process.env.UDEV_APPROVAL_GATE) {
    conf += programBlock('approval-broker', 'node /opt/udev/approval-broker.mjs', { directory: '/opt/udev' });
  }

  // Optional seed: kick off a headless Claude run from a prompt so a workspace
  // launched by the dispatcher starts working immediately. The session lands in
  // ~/.claude/projects and shows up in the CloudCLI UI. Runs once (no restart).
  const prompt = process.env.UDEV_PROMPT;
  if (prompt) {
    const seed = path.join(RUN_DIR, 'seed.sh');
    fs.writeFileSync(seed, [
      '#!/usr/bin/env bash',
      'set -o pipefail',
      'cd "${UDEV_WORKSPACE:-/workspace}"',
      '# Wait briefly so the UI is up before the session appears.',
      'sleep 5',
      'exec claude -p "$UDEV_PROMPT" --output-format stream-json --verbose --permission-mode acceptEdits',
    ].join('\n') + '\n');
    fs.chmodSync(seed, 0o755);
    conf += programBlock('seed', `/bin/bash ${seed}`, { autorestart: 'false', startsecs: 0 });
  }

  // Long-running processes from every component. cwd = component path (or the
  // run entry's cwd relative to it); environment = component + per-process env
  // (layered on top of the inherited globals).
  for (const c of manifestComponents(m)) {
    const base = c.path === '.' ? WORKSPACE : path.join(WORKSPACE, c.path);
    for (const r of c.run || []) {
      const name = c.path === '.' ? `run-${r.name}` : `run-${c.name}-${r.name}`;
      const scriptPath = path.join(RUN_DIR, `${name}.sh`);
      fs.writeFileSync(scriptPath, `#!/usr/bin/env bash\nset -o pipefail\n${r.cmd}\n`);
      fs.chmodSync(scriptPath, 0o755);
      const directory = r.cwd ? path.resolve(base, r.cwd) : base;
      const envObj = { ...c.env, ...(r.env || {}) };
      // Tell the app its public base path (B + its route prefix) via the env var
      // it names, so it emits correctly-prefixed URLs under an outer /udev/123.
      if (c.basePathEnv) {
        const primary = (c.routes[0] && c.routes[0].match) || '/';
        envObj[c.basePathEnv] = (process.env.UDEV_BASE_PATH || '').replace(/\/+$/, '') + (primary === '/' ? '' : primary);
      }
      const environment = Object.entries(envObj).map(([k, v]) => `${k}="${String(expand(v)).replace(/"/g, '\\"')}"`).join(',');
      conf += programBlock(name, `/bin/bash ${scriptPath}`, { directory, ...(environment ? { environment } : {}) });
    }
  }

  const out = path.join(RUN_DIR, 'supervisord.conf');
  fs.writeFileSync(out, conf);
  console.error(`[render] wrote ${out}`);
}

function cmdNginx() {
  const m = load();
  const NGINX_CONF = process.env.UDEV_NGINX_CONF || '/etc/nginx/dynamic/nginx.conf';
  const up = (port) => `http://${ROUTE_HOST}:${port}`;
  // Built-in surfaces are namespaced under /__ so they don't collide with your
  // app's routes (your services may freely use /code, /logs, /claude, etc.).
  // Env-overridable if you want different prefixes.
  const C = process.env.UDEV_CLAUDE_PREFIX || '/__claude';
  const CO = process.env.UDEV_CODE_PREFIX || '/__code';
  const LO = process.env.UDEV_LOGS_PREFIX || '/__logs';
  // Optional outer base path (e.g. /udev/123). The gateway EMITS URLs prefixed
  // with B, assuming your outer proxy strips B before forwarding here (so the
  // location matchers below stay at root). Empty by default => no-op.
  const B = (process.env.UDEV_BASE_PATH || '').replace(/\/+$/, '');
  // Rewrite mode: sub_filter CloudCLI's JS so it calls /claude/api, /claude/ws,
  // /claude/shell instead of root — freeing /api,/ws,/shell,/health for your own
  // app on the same host:port. Toggle with UDEV_CLAUDE_REWRITE=1.
  const rewrite = process.env.UDEV_CLAUDE_REWRITE === '1';
  // Routes from every component (root + monorepo/multi-repo components).
  const routes = manifestComponents(m).flatMap((c) => (c.routes || []).map((r) => ({ ...r, _comp: c })));
  const rootRoute = routes.find((r) => r.match === '/' || r.root === true);
  const userRoutes = routes.filter((r) => r !== rootRoute);
  // For an app that can't take a base-path env, sub_filter its absolute URLs.
  const basePathFilter = (r) => (B && r._comp && r._comp.basePathRewrite)
    ? `\n      proxy_set_header Accept-Encoding "";\n      sub_filter_once off;\n      sub_filter 'href="/' 'href="${B}/';\n      sub_filter 'src="/' 'src="${B}/';`
    : '';
  // Rewrite mode moves all of CloudCLI's root calls (/api,/ws,/shell,/health)
  // under /__claude, so only the gateway's own /__ prefixes are reserved.
  const reserved = rewrite
    ? [C, CO, LO, '/__udev']
    : [C, CO, LO, '/__udev', '/api', '/ws', '/shell', '/health'];
  // Frontend log capture: inject a console-forwarding script into app HTML.
  const frontendLogs = process.env.UDEV_FRONTEND_LOGS !== '0';

  const COMMON = [
    '      proxy_http_version 1.1;',
    // $http_host keeps the original host:port — code-server's WebSocket origin
    // check 403s if the forwarded Host drops the port (1006 in the browser).
    '      proxy_set_header Host $http_host;',
    '      proxy_set_header X-Real-IP $remote_addr;',
    '      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '      proxy_set_header X-Forwarded-Proto $scheme;',
    '      proxy_set_header Upgrade $http_upgrade;',
    '      proxy_set_header Connection $connection_upgrade;',
    '      proxy_read_timeout 3600s;',
    '      proxy_send_timeout 3600s;',
  ].join('\n');

  // Tiny workspace nav bar (center-top) injected into served HTML.
  const navEnabled = process.env.UDEV_NAV !== '0';
  const navInCode = process.env.UDEV_NAV_IN_CODE === '1'; // opt-in: forces code-server uncompressed
  // HTML injection directives for a location: a console-forwarding logger (in
  // <head>) and/or the nav bar (before </body>). Accept-Encoding is cleared once
  // so nginx can rewrite the uncompressed HTML. The nav <script> uses an
  // unquoted src so CloudCLI's src="/ rewrite can't prepend /claude to it.
  const htmlInject = ({ log = false, nav = false } = {}) => {
    if (!log && !nav) return '';
    let s = `\n      proxy_set_header Accept-Encoding "";\n      sub_filter_once off;`;
    if (log) s += `\n      sub_filter '<head>' '<head><script src="${B}/__udev/log.js"></script>';`;
    if (nav) s += `\n      sub_filter '</body>' '<script src=${B}/__udev/nav.js defer></script></body>';`;
    return s;
  };
  // /claude and /code already (or optionally) run sub_filter with Accept-Encoding
  // cleared, so they only need the extra nav line appended.
  const navLine = navEnabled ? `\n      sub_filter '</body>' '<script src=${B}/__udev/nav.js defer></script></body>';` : '';
  const codeNav = navInCode ? `\n      proxy_set_header Accept-Encoding "";\n      sub_filter_once off;${navLine}` : '';
  const udevLoc = (frontendLogs || navEnabled) ? `
    # ---- frontend log capture + nav assets (served by the logserver) ----
    location ^~ /__udev/ {
      proxy_pass ${up(APP_PORTS.logs)};
${COMMON}
    }` : '';

  let userLoc = '';
  for (const r of userRoutes) {
    if (reserved.some((p) => r.match === p || r.match.startsWith(p + '/'))) {
      console.error(`[render] WARN: route '${r.match}' is reserved by CloudCLI and will be ignored at runtime`);
    }
    const target = r.target || up(r.port);
    userLoc +=
      `\n    location ^~ ${r.match} {\n` +
      (r.stripPrefix ? `      rewrite ^${r.match}(/.*)$ $1 break;\n` : '') +
      `      proxy_pass ${target};\n${COMMON}${htmlInject({ log: frontendLogs && r.frontendLogs, nav: navEnabled && r.nav !== false })}${basePathFilter(r)}\n    }\n`;
  }

  const rootLoc = rootRoute
    ? `\n    location / {\n      proxy_pass ${rootRoute.target || up(rootRoute.port)};\n${COMMON}${htmlInject({ log: frontendLogs, nav: navEnabled })}${basePathFilter(rootRoute)}\n    }`
    : `\n    location / { return 302 ${B}${C}/; }`;

  // Extra sub_filters (rewrite mode) that move CloudCLI's backend calls under
  // /claude in the served JS. Covers double/single-quote and template-literal
  // forms of /api/, and the /ws,/shell WebSocket URLs (with and without ?token=).
  // Move every CloudCLI root-relative call under /claude. /api covers all three
  // quote forms; /ws,/shell use the bundle's exact `${host}/ws?token=` form;
  // /health is fetch("/health"). Verified against the served bundle.
  const apiRewriteFilters = rewrite ? `
      sub_filter '"/api/' '"${B}${C}/api/';
      sub_filter "'/api/" "'${B}${C}/api/";
      sub_filter '\`/api/' '\`${B}${C}/api/';
      sub_filter '/ws?token=' '${B}${C}/ws?token=';
      sub_filter '/shell?token=' '${B}${C}/shell?token=';
      sub_filter '"/health"' '"${B}${C}/health"';` : '';

  // CloudCLI backend: under /claude (rewrite mode) so root /api is free, or at
  // the root (default) where the stock frontend expects it.
  const claudeBackend = rewrite ? `
    # ---- rewrite mode: ALL of CloudCLI's root-relative calls (/api,/ws,/shell,
    # /health) move under ${C}, so the entire root belongs to your app. ----
    location ^~ ${C}/api/ {
      rewrite ^${C}(/.*)$ $1 break;
      proxy_pass ${up(APP_PORTS.claude)};
${COMMON}
      proxy_set_header X-Forwarded-Prefix ${B}${C};
    }
    location ^~ ${C}/ws {
      rewrite ^${C}(/.*)$ $1 break;
      proxy_pass ${up(APP_PORTS.claude)};
${COMMON}
    }
    location ^~ ${C}/shell {
      rewrite ^${C}(/.*)$ $1 break;
      proxy_pass ${up(APP_PORTS.claude)};
${COMMON}
    }
    location = ${C}/health {
      rewrite ^${C}(/.*)$ $1 break;
      proxy_pass ${up(APP_PORTS.claude)};
${COMMON}
    }` : `
    # ---- CloudCLI root-relative endpoints (stock frontend hardcodes these) ----
    location ^~ /api/ {
      proxy_pass ${up(APP_PORTS.claude)};
${COMMON}
      proxy_set_header X-Forwarded-Prefix ${B}${C};
    }
    location /ws {
      proxy_pass ${up(APP_PORTS.claude)};
${COMMON}
    }
    location /shell {
      proxy_pass ${up(APP_PORTS.claude)};
${COMMON}
    }
    location = /health {
      proxy_pass ${up(APP_PORTS.claude)};
${COMMON}
    }`;

  const conf = `# generated by udev render.mjs — do not edit
worker_processes 1;
events { worker_connections 1024; }
http {
  map $http_upgrade $connection_upgrade { default upgrade; '' close; }
  server {
    listen 80 default_server;
    server_name _;
    client_max_body_size 100m;
    # Keep redirects relative so the public host:port (e.g. :8000, or the phone's
    # LAN IP) is preserved instead of being rewritten to :80.
    absolute_redirect off;

    # ---- Claude UI (CloudCLI) under ${C} (body-rewritten subpath) ----
    location = ${C} { return 301 ${B}${C}/; }
    location ^~ ${C}/ {
      rewrite ^${C}(/.*)$ $1 break;
      proxy_pass ${up(APP_PORTS.claude)};
${COMMON}
      proxy_set_header X-Forwarded-Prefix ${B}${C};
      proxy_set_header Accept-Encoding "";
      sub_filter_once off;
      sub_filter_types application/json application/manifest+json application/javascript text/javascript;
      sub_filter 'href="/' 'href="${B}${C}/';
      sub_filter 'src="/' 'src="${B}${C}/';
      sub_filter "register('/sw.js')" "register('${B}${C}/sw.js')";
      sub_filter 'register("/sw.js")' 'register("${B}${C}/sw.js")';
      sub_filter '"start_url": "/"' '"start_url": "${B}${C}/"';
      sub_filter '"scope": "/"' '"scope": "${B}${C}/"';
      sub_filter '"src": "/' '"src": "${B}${C}/';
      sub_filter "'/manifest.json'" "'${B}${C}/manifest.json'";
      sub_filter '"/manifest.json"' '"${B}${C}/manifest.json"';${apiRewriteFilters}${navLine}
    }
${claudeBackend}

    # ---- code-server under ${CO} ----
    location = ${CO} { return 301 ${B}${CO}/; }
    location ^~ ${CO}/ {
      rewrite ^${CO}(/.*)$ $1 break;
      proxy_pass ${up(APP_PORTS.code)};
${COMMON}
      proxy_set_header X-Forwarded-Prefix ${B}${CO};${codeNav}
    }

    # ---- log search ----
    location ^~ ${LO} {
      proxy_pass ${up(APP_PORTS.logs)};
${COMMON}
    }
${udevLoc}
${userLoc}${rootLoc}
  }
}
`;
  // Nav bar targets (read by the logserver's /__udev/nav.js).
  if (navEnabled) {
    const nav = [];
    if (rootRoute) nav.push({ label: rootRoute.label || 'App', href: `${B}/` });
    nav.push({ label: 'Claude', href: `${B}${C}` }, { label: 'Code', href: `${B}${CO}/` }, { label: 'Logs', href: `${B}${LO}` });
    for (const r of userRoutes) if (r.nav !== false) nav.push({ label: r.label || r.match, href: `${B}${r.match}` });
    const navFile = path.join(WORKSPACE, '.udev', 'nav.json');
    fs.mkdirSync(path.dirname(navFile), { recursive: true });
    fs.writeFileSync(navFile, JSON.stringify(nav));
  }

  fs.mkdirSync(path.dirname(NGINX_CONF), { recursive: true });
  fs.writeFileSync(NGINX_CONF, conf);
  console.error(`[render] wrote ${NGINX_CONF} (root=${rootRoute ? rootRoute.match || '/' : 'redirect->/claude'}, ${userRoutes.length} user routes, claude-rewrite=${rewrite}, nav=${navEnabled})`);
}

// Structured description of the whole workspace — components, their dirs, the
// supervisor program names, ports/routes, build/setup commands, and flags.
// Consumed by the udev MCP server so Claude understands the config to debug it.
function cmdDescribe() {
  const m = load();
  const comps = manifestComponents(m).map((c) => {
    const base = c.path === '.' ? WORKSPACE : path.join(WORKSPACE, c.path);
    return {
      name: c.name, path: c.path, dir: base, repo: c.repo || null,
      env: c.env, setup: c.setup, build: c.build,
      run: (c.run || []).map((r) => ({
        program: c.path === '.' ? `run-${r.name}` : `run-${c.name}-${r.name}`,
        cmd: r.cmd,
        cwd: r.cwd ? path.resolve(base, r.cwd) : base,
      })),
      routes: c.routes,
    };
  });
  process.stdout.write(JSON.stringify({
    project: m.project || null,
    workspace: WORKSPACE,
    logDir: LOG_DIR,
    apps: { claude: +APP_PORTS.claude, code: +APP_PORTS.code, logs: +APP_PORTS.logs },
    features: {
      claudeRewrite: process.env.UDEV_CLAUDE_REWRITE === '1',
      frontendLogs: process.env.UDEV_FRONTEND_LOGS !== '0',
      nav: process.env.UDEV_NAV !== '0',
    },
    components: comps,
  }, null, 2) + '\n');
}

const [, , cmd, arg] = process.argv;
switch (cmd) {
  case 'env': cmdEnv(); break;
  case 'repo': cmdRepo(); break;
  case 'component-repos': cmdComponentRepos(); break;
  case 'describe': cmdDescribe(); break;
  case 'steps': cmdSteps(arg); break;
  case 'mcp': cmdMcp(); break;
  case 'promote': cmdPromote(); break;
  case 'approval': cmdApproval(); break;
  case 'supervisor': cmdSupervisor(); break;
  case 'nginx': cmdNginx(); break;
  default:
    console.error('usage: render.mjs <env|repo|component-repos|describe|steps PHASE|mcp|promote|approval|supervisor|nginx>');
    process.exit(2);
}
