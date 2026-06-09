#!/usr/bin/env node
// Builds the K8s objects for one udev workspace from a (bootstrap) project
// manifest. Pure + side-effect free so it can be unit-tested and also used by
// the dispatcher to apply to a cluster.
import YAML from 'yaml';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

const DEFAULTS = {
  namespace: 'udev',
  image: 'udev/workspace:dev',
  domain: 'udev.example.com',
  ingressClass: 'nginx',
};

const labels = (id) => ({ 'app.kubernetes.io/part-of': 'udev', 'udev/workspace': id });

// id: short workspace id (DNS-safe). manifest: project manifest object.
// opts: { namespace, image, domain, ingressClass, secretName, prompt }
export function buildWorkspace(id, manifest, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(id)) {
    throw new Error(`invalid workspace id '${id}' (must be DNS-1123 label)`);
  }
  const host = `${id}.${o.domain}`;
  const os = manifest.os === 'windows' ? 'windows' : 'linux';

  const env = [{ name: 'UDEV_MANIFEST', value: '/etc/udev/project.yaml' }];
  if (opts.prompt) env.push({ name: 'UDEV_PROMPT', value: opts.prompt });
  // Feature flags from the manifest (frontend logs + nav default ON; the rest opt-in).
  const f = manifest.features || {};
  if (f.claudeRewrite) env.push({ name: 'UDEV_CLAUDE_REWRITE', value: '1' });
  if (f.navInCode) env.push({ name: 'UDEV_NAV_IN_CODE', value: '1' });
  if (f.frontendLogs === false) env.push({ name: 'UDEV_FRONTEND_LOGS', value: '0' });
  if (f.nav === false) env.push({ name: 'UDEV_NAV', value: '0' });

  const configMap = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: `udev-manifest-${id}`, namespace: o.namespace, labels: labels(id) },
    data: { 'project.yaml': YAML.stringify(manifest) },
  };

  const deployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: `udev-${id}`, namespace: o.namespace, labels: labels(id) },
    spec: {
      replicas: 1,
      selector: { matchLabels: { 'udev/workspace': id } },
      template: {
        metadata: { labels: labels(id) },
        spec: {
          nodeSelector: { 'kubernetes.io/os': os },
          // Workspace runs as uid 1000 (image USER); fsGroup makes the shared
          // emptyDir volumes group-writable. nginx sidecar stays root (:80).
          securityContext: { fsGroup: 1000 },
          containers: [
            {
              name: 'workspace',
              image: o.image,
              imagePullPolicy: 'IfNotPresent',
              env,
              envFrom: [{ secretRef: { name: opts.secretName || `udev-secrets-${id}`, optional: true } }],
              ports: [
                { name: 'claude', containerPort: 3001 },
                { name: 'code', containerPort: 8080 },
                { name: 'logs', containerPort: 8090 },
              ],
              volumeMounts: [
                { name: 'workspace', mountPath: '/workspace' },
                { name: 'manifest', mountPath: '/etc/udev' },
                { name: 'gateway-conf', mountPath: '/etc/nginx/dynamic' },
              ],
              readinessProbe: { httpGet: { path: '/', port: 3001 }, initialDelaySeconds: 10, periodSeconds: 5 },
            },
            {
              name: 'gateway',
              image: 'nginx:1.27-alpine',
              // Wait for the workspace to render nginx.conf, then serve it.
              command: ['sh', '-c', `until [ -f /etc/nginx/dynamic/nginx.conf ]; do sleep 0.5; done; { while true; do sleep 2; h=$(md5sum /etc/nginx/dynamic/nginx.conf 2>/dev/null | cut -d' ' -f1); [ "$h" != "$p" ] && nginx -s reload 2>/dev/null; p=$h; done; } & exec nginx -c /etc/nginx/dynamic/nginx.conf -g 'daemon off;'`],
              ports: [{ name: 'web', containerPort: 80 }],
              volumeMounts: [{ name: 'gateway-conf', mountPath: '/etc/nginx/dynamic', readOnly: true }],
            },
          ],
          volumes: [
            { name: 'workspace', emptyDir: {} },
            { name: 'manifest', configMap: { name: `udev-manifest-${id}` } },
            { name: 'gateway-conf', emptyDir: {} },
          ],
        },
      },
    },
  };

  const service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: `udev-${id}`, namespace: o.namespace, labels: labels(id) },
    spec: { selector: { 'udev/workspace': id }, ports: [{ name: 'web', port: 80, targetPort: 80 }] },
  };

  const ingress = {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: {
      name: `udev-${id}`,
      namespace: o.namespace,
      labels: labels(id),
      annotations: { 'nginx.ingress.kubernetes.io/proxy-read-timeout': '3600' },
    },
    spec: {
      ingressClassName: o.ingressClass,
      rules: [{
        host,
        http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: `udev-${id}`, port: { number: 80 } } } }] },
      }],
    },
  };

  return { host, url: `http://${host}/`, objects: [configMap, deployment, service, ingress] };
}

// CLI: node src/render.js <id> [manifest.yaml] [--prompt "..."] [--domain d]
const isMain = process.argv[1] && (() => {
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isMain) {
  const fs = await import('node:fs');
  const args = process.argv.slice(2);
  const id = args[0] || 'demo';
  const file = args.find((a) => a.endsWith('.yaml') || a.endsWith('.yml'));
  const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const manifest = file
    ? YAML.parse(fs.readFileSync(file, 'utf8'))
    : { project: id, os: 'linux', repo: '', run: [{ name: 'web', cmd: 'python3 -m http.server 3000' }], routes: [{ match: '/sample', port: 3000, stripPrefix: true }] };
  const { url, objects } = buildWorkspace(id, manifest, { prompt: get('--prompt'), domain: get('--domain') });
  process.stderr.write(`# workspace ${id} -> ${url}\n`);
  process.stdout.write(objects.map((o) => YAML.stringify(o)).join('---\n'));
}
