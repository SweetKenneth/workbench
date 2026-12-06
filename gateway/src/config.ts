/**
 * Gateway configuration, read once from the environment (and an optional
 * `workbench.env` file next to the data folder). Unsafe combinations stop the
 * process instead of starting with a warning.
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

function loadEnvFile(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match || line.trim().startsWith('#')) continue;
    const [, key, raw] = match;
    if (process.env[key] !== undefined) continue;
    process.env[key] = raw.replace(/^['"]|['"]$/g, '');
  }
}

// dist/src/config.js -> repository root (gateway/..)
const repoRoot = (() => {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i += 1) {
    if (fs.existsSync(path.join(dir, 'gateway')) && fs.existsSync(path.join(dir, 'engine'))) return dir;
    dir = path.dirname(dir);
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
})();
loadEnvFile(process.env.WORKBENCH_ENV_FILE || path.join(repoRoot, 'workbench.env'));

function int(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function list(name: string, fallback: string[]): string[] {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw.split(',').map((item) => item.trim()).filter(Boolean);
}

function isPrivateBind(host: string): boolean {
  if (host === '127.0.0.1' || host === '::1' || host === 'localhost') return true;
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    // Tailscale's CGNAT range 100.64.0.0/10
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (net.isIPv6(host) && host.toLowerCase().startsWith('fd7a:115c:a1e0')) return true;
  return false;
}

const dataDir = path.resolve(process.env.WORKBENCH_DATA_DIR || path.join(repoRoot, 'data', 'gateway'));
const bindHost = process.env.WORKBENCH_BIND_HOST || '127.0.0.1';
const allowPublicBind = process.env.WORKBENCH_ALLOW_PUBLIC_BIND === 'yes-i-understand-the-risk';

export const config = {
  repoRoot,
  dataDir,
  bindHost,
  port: int('WORKBENCH_PORT', 8787),
  /** Ports the authenticated preview proxy may listen on, one per running preview */
  previewProxyPorts: (() => {
    const [start, end] = (process.env.WORKBENCH_PREVIEW_PROXY_PORTS || '8790-8799').split('-').map(Number);
    return { start, end: end || start };
  })(),
  /** Public origin the browser uses, when TLS is terminated in front (tailscale serve) */
  publicOrigin: process.env.WORKBENCH_PUBLIC_ORIGIN || '',
  /** Preview origin template for TLS setups, e.g. https://box.tailnet.ts.net:{port} */
  previewOriginTemplate: process.env.WORKBENCH_PREVIEW_ORIGIN || '',
  /** Cloudflare API base for the Image Studio. Overridden only by tests. */
  cloudflareApi: (process.env.WORKBENCH_CLOUDFLARE_API || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, ''),
  trustProxy: process.env.WORKBENCH_TRUST_PROXY === '1',
  /** Where repositories are cloned from. Default GitHub; tests point this at local bare repositories. */
  gitHost: (process.env.WORKBENCH_GIT_HOST || 'https://github.com').replace(/\/+$/, ''),
  engineUrl: (process.env.WORKBENCH_ENGINE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
  engineDir: path.resolve(process.env.WORKBENCH_ENGINE_DIR || path.join(repoRoot, 'engine', 'claudable')),
  requiredPatchLevel: 'workbench-6',
  webDist: path.resolve(process.env.WORKBENCH_WEB_DIST || path.join(repoRoot, 'web', 'dist')),
  sessionDays: int('WORKBENCH_SESSION_DAYS', 14),
  runMaxMinutes: int('WORKBENCH_RUN_MAX_MINUTES', 45),
  autoRepairDefault: Math.min(int('WORKBENCH_AUTO_REPAIR', 1), 2),
  workingBranchPrefix: process.env.WORKBENCH_BRANCH_PREFIX || 'wb/',
  protectedBranches: list('WORKBENCH_PROTECTED_BRANCHES', ['main', 'master', 'production', 'prod', 'release', 'live', 'gh-pages']),
  gitAuthorName: process.env.WORKBENCH_GIT_NAME || '',
  gitAuthorEmail: process.env.WORKBENCH_GIT_EMAIL || '',
  maxUploadBytes: int('WORKBENCH_MAX_UPLOAD_MB', 20480) * 1024 * 1024,
  restoreMaxMinutes: int('WORKBENCH_RESTORE_MAX_MINUTES', 360),
  governance: {
    provider: process.env.WORKBENCH_GOVERNANCE || 'off',
    shpblUrl: process.env.WORKBENCH_SHPBL_URL || '',
  },
  apiTokenHash: process.env.WORKBENCH_API_TOKEN_SHA256 || '',
  secretKey: process.env.WORKBENCH_SECRET_KEY || '',
  devInsecureCookies: process.env.WORKBENCH_INSECURE_COOKIES === '1',
};

export type Config = typeof config;

export function assertSafeConfig(): void {
  if (!isPrivateBind(config.bindHost) && !allowPublicBind) {
    throw new Error(
      `Refusing to listen on ${config.bindHost}. Bind to 127.0.0.1 or your Tailscale address (100.x.y.z). ` +
        'The coding engine can run commands, so it must never face the public internet.',
    );
  }
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(config.engineUrl)) {
    throw new Error(`WORKBENCH_ENGINE_URL must point at loopback, got ${config.engineUrl}`);
  }
  if (!config.secretKey || Buffer.from(config.secretKey, 'base64').length !== 32) {
    throw new Error('WORKBENCH_SECRET_KEY must be 32 random bytes in base64. Run scripts/setup.sh or `openssl rand -base64 32`.');
  }
  const { start, end } = config.previewProxyPorts;
  if (!(start > 1024 && end >= start && end - start < 100)) {
    throw new Error('WORKBENCH_PREVIEW_PROXY_PORTS must be a small range such as 8790-8799');
  }
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
}
