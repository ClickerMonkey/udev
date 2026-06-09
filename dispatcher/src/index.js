// udev dispatcher — control plane.
// Turns a prompt or a GitHub / GitLab / JIRA event into a running workspace on
// K8s, and hands back a URL. Each workspace gets its own hostname + Claude UI.
import express from 'express';
import * as k8s from '@kubernetes/client-node';
import { buildWorkspace } from './render.js';

const NAMESPACE = process.env.UDEV_NAMESPACE || 'udev';
const DOMAIN = process.env.UDEV_DOMAIN || 'udev.example.com';
const IMAGE = process.env.UDEV_IMAGE || 'udev/workspace:dev';
const PORT = parseInt(process.env.PORT || '8077', 10);

// ---- K8s client -----------------------------------------------------------
const kc = new k8s.KubeConfig();
try { kc.loadFromDefault(); } catch (e) { console.warn('[dispatcher] no kubeconfig:', e.message); }
const objectApi = k8s.KubernetesObjectApi.makeApiClient(kc);
const appsApi = kc.makeApiClient(k8s.AppsV1Api);

// Server-side apply — idempotent create-or-update.
async function apply(obj) {
  return objectApi.patch(
    obj,
    undefined, undefined,
    'udev-dispatcher', // fieldManager
    true,              // force
    { headers: { 'Content-Type': 'application/apply-patch+yaml' } },
  );
}

async function ensureNamespace() {
  await apply({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: NAMESPACE } }).catch(() => {});
}

// ---- helpers --------------------------------------------------------------
function slug(...parts) {
  return parts.join('-').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'ws';
}

// Bootstrap manifest: just enough to clone. Build/run/routes/mcp come from the
// repo's own udev.yaml after checkout.
function bootstrap(repo, branch, os = 'linux') {
  return { project: slug(repo), os, repo, branch: branch || '', env: {}, setup: [], build: [], run: [], mcp: [], routes: [] };
}

async function launch({ id, manifest, prompt, secretName }) {
  await ensureNamespace();
  const built = buildWorkspace(id, manifest, { namespace: NAMESPACE, domain: DOMAIN, image: IMAGE, prompt, secretName });
  for (const obj of built.objects) await apply(obj);
  console.log(`[dispatcher] launched ${id} -> ${built.url}`);
  return { id, url: built.url, host: built.host };
}

// ---- HTTP -----------------------------------------------------------------
const app = express();
app.use(express.json({ limit: '2mb' }));

app.get('/health', (_req, res) => res.json({ ok: true, namespace: NAMESPACE, domain: DOMAIN }));

// Generic launch. body: { id?, repo?, branch?, prompt?, manifest?, secretName? }
app.post('/launch', async (req, res) => {
  try {
    const body = req.body || {};
    const { repo, branch, prompt, secretName } = body;
    const manifest = body.manifest || bootstrap(repo || '', branch);
    const id = body.id || slug(manifest.project || repo || 'ws', Math.abs(hash(JSON.stringify(body))).toString(36).slice(0, 6));
    const out = await launch({ id, manifest, prompt, secretName });
    res.json(out);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/workspaces', async (_req, res) => {
  try {
    const r = await appsApi.listNamespacedDeployment(NAMESPACE, undefined, undefined, undefined, undefined, 'app.kubernetes.io/part-of=udev');
    res.json(r.body.items.map((d) => ({
      id: d.metadata.labels['udev/workspace'],
      url: `http://${d.metadata.labels['udev/workspace']}.${DOMAIN}/`,
      ready: (d.status?.readyReplicas || 0) > 0,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/workspaces/:id', async (req, res) => {
  const id = req.params.id;
  const results = [];
  for (const [kind, name] of [['Deployment', `udev-${id}`], ['Service', `udev-${id}`], ['Ingress', `udev-${id}`], ['ConfigMap', `udev-manifest-${id}`]]) {
    try {
      await objectApi.delete({ apiVersion: kindApiVersion(kind), kind, metadata: { name, namespace: NAMESPACE } });
      results.push(`${kind}/${name} deleted`);
    } catch (e) { results.push(`${kind}/${name}: ${e.body?.message || e.message}`); }
  }
  res.json({ id, results });
});

// ---- webhooks -------------------------------------------------------------
// Trigger phrase in an issue/PR/MR comment: "/udev <prompt>"
const TRIGGER = /\/udev\s+([\s\S]+)/i;

app.post('/webhooks/github', async (req, res) => {
  const b = req.body || {};
  const body = b.comment?.body || b.issue?.body || '';
  const m = TRIGGER.exec(body);
  if (!m) return res.json({ skipped: 'no /udev trigger' });
  const repo = b.repository?.ssh_url || b.repository?.clone_url;
  const branch = b.repository?.default_branch;
  const id = slug('gh', b.repository?.name, String(b.issue?.number || b.pull_request?.number || ''));
  try { res.json(await launch({ id, manifest: bootstrap(repo, branch), prompt: m[1].trim() })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/webhooks/gitlab', async (req, res) => {
  const b = req.body || {};
  const body = b.object_attributes?.note || b.object_attributes?.description || '';
  const m = TRIGGER.exec(body);
  if (!m) return res.json({ skipped: 'no /udev trigger' });
  const repo = b.project?.git_ssh_url || b.project?.git_http_url;
  const branch = b.project?.default_branch;
  const id = slug('gl', b.project?.path, String(b.issue?.iid || b.merge_request?.iid || ''));
  try { res.json(await launch({ id, manifest: bootstrap(repo, branch), prompt: m[1].trim() })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// JIRA has no repo — map project key -> repo via UDEV_JIRA_REPOS="PROJ=git@...,OTHER=git@..."
const JIRA_REPOS = Object.fromEntries((process.env.UDEV_JIRA_REPOS || '').split(',').filter(Boolean).map((p) => p.split('=')));
app.post('/webhooks/jira', async (req, res) => {
  const b = req.body || {};
  const issue = b.issue || {};
  const key = issue.key || '';
  const projectKey = issue.fields?.project?.key || key.split('-')[0];
  const prompt = b.comment?.body || issue.fields?.summary || '';
  const repo = JIRA_REPOS[projectKey];
  if (!repo) return res.status(400).json({ error: `no repo mapping for JIRA project ${projectKey}` });
  const id = slug('jira', key);
  try { res.json(await launch({ id, manifest: bootstrap(repo), prompt })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- utils ----------------------------------------------------------------
function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) { h = (h << 5) - h + s.charCodeAt(i); h |= 0; } return h; }
function kindApiVersion(kind) {
  return { Deployment: 'apps/v1', Service: 'v1', Ingress: 'networking.k8s.io/v1', ConfigMap: 'v1' }[kind];
}

app.listen(PORT, () => console.log(`[dispatcher] listening on :${PORT} (ns=${NAMESPACE}, domain=${DOMAIN})`));
