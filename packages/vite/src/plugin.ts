import type { Plugin, ResolvedConfig, ViteDevServer } from 'vite';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const PLUGIN_VERSION: string = (() => {
  try {
    const baseDir =
      typeof __dirname === 'string' && __dirname
        ? __dirname
        : path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(baseDir, '../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    return typeof pkg?.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/** Resolve the target app's Vite version lazily so global installs never fail ESM import. */
function resolveInstalledViteVersion(rootDir: string): string {
  if (process.env.TOKENSAFE_UI_VITE_VERSION) return process.env.TOKENSAFE_UI_VITE_VERSION;
  try {
    const anchorPkg = path.join(path.resolve(rootDir), 'package.json');
    if (fs.existsSync(anchorPkg)) {
      const pkg = createRequire(anchorPkg)('vite/package.json');
      if (pkg && typeof pkg.version === 'string') return pkg.version;
    }
  } catch {}
  return '';
}
import crypto from 'node:crypto';
import { transformAgentDomJsx } from './transformer.js';
import type { ComponentPatch } from '@tokensafe-ui/patcher';
import {
  checkSecretLeak,
  computeContentVersion,
  resolveWorkspacePath,
  withFileLock,
  writeFileAtomic,
} from './oumv-contract.js';

// The native SolidJS runtime is loaded lazily and only by the native bridge.
// A React/Vue app must never evaluate solid-js just because it imports this plugin.
const loadNativeCore = () => import('@tokensafe-ui/core');
const loadNativePatcher = () => import('@tokensafe-ui/patcher');

/** Major of a semver string; 0 when it cannot be parsed. */
export function viteMajorOf(version: string): number {
  const major = Number(String(version || '').split('.')[0]);
  return Number.isFinite(major) ? major : 0;
}

/** The peer range is ^5.0.0 || ^6.0.0 || ^7.0.0; anything else is untested. */
export function viteMajorSupported(version: string): boolean {
  const major = viteMajorOf(version);
  return major >= 5 && major <= 7;
}

/** Asks the page for a fresh snapshot build; falls back to the cached one. */
export function createFreshSnapshotRequester(
  server: { ws: { on(event: string, handler: (data: any) => void): void; send(message: any): void } },
  getCached: () => string,
  hasEmitted: () => boolean,
  tabId: () => string | undefined,
  timeoutMs = 150,
): () => Promise<string> {
  const pending = new Map<string, (snapshot: string) => void>();
  let seq = 0;
  const resolve = (data: any) => {
    if (!data || typeof data.requestId !== 'string') return;
    const done = pending.get(data.requestId);
    if (!done) return;
    pending.delete(data.requestId);
    if (typeof data.snapshot === 'string') done(data.snapshot);
  };
  server.ws.on('tokensafe-ui:observe-res', resolve);
  server.ws.on('agent-dom:observe-res', resolve);

  return () => {
    if (!hasEmitted()) return Promise.resolve(getCached());
    const requestId = `snap-${++seq}`;
    return new Promise<string>((done) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        done(getCached());
      }, timeoutMs);
      pending.set(requestId, (snapshot) => {
        clearTimeout(timer);
        done(snapshot);
      });
      const data: any = { kind: 'observe', requestId };
      const target = tabId();
      if (target) data.tabId = target;
      for (const event of ['agent-dom:observe', 'tokensafe-ui:observe']) {
        try {
          server.ws.send({ type: 'custom', event, data });
        } catch {}
      }
    });
  };
}

/** Warn once when the host runs a Vite major the plugin was never certified against. */
export function warnUnsupportedVite(version: string, config?: { logger?: { warn?: (msg: string) => void } }): boolean {
  if (viteMajorSupported(version)) return false;
  const message = `[tokensafe-ui] Vite ${version} is outside the tested range (5.x–7.x). ` +
    'The plugin still loads, but dev-server hooks may differ; pin vite ^5 || ^6 || ^7 if anything misbehaves.';
  const logger = config && config.logger;
  if (logger && typeof logger.warn === 'function') logger.warn(message);
  else console.warn(message);
  return true;
}
import {
  REACT_BRIDGE_PUBLIC_PATH,
  REACT_BRIDGE_VIRTUAL_ID,
  getReactBridgeClientCode,
} from './react-bridge.js';
import { createReactOumvController } from './react-rpc.js';
import {
  SOLID_BRIDGE_PUBLIC_PATH,
  SOLID_BRIDGE_VIRTUAL_ID,
  SOLID_PACKAGE_NAME,
  getSolidBridgeClientCode,
} from './solid-bridge.js';
import { createSolidOumvController } from './solid-rpc.js';
import {
  ANGULAR_BRIDGE_PUBLIC_PATH,
  ANGULAR_BRIDGE_VIRTUAL_ID,
  getAngularBridgeClientCode,
} from './angular-bridge.js';
import { createAngularOumvController } from './angular-rpc.js';

// §2.2 body ceiling: a larger body is refused with HTTP 413 before parsing.
const MAX_BODY_BYTES = 8 * 1024 * 1024;
import {
  VUE_BRIDGE_PUBLIC_PATH,
  VUE_BRIDGE_VIRTUAL_ID,
  getVueBridgeClientCode,
} from './vue-bridge.js';
import { createVueOumvController } from './vue-rpc.js';
import { attachStreamTransports } from './streams.js';
import { oumvTokensMatch, presentedOumvSessionToken, resolveOumvSessionToken } from './session-token.js';
import { isReadOnlyAbsentMethod } from './read-only.js';
import {
  clearWorkspaceRuntimeDescriptor,
  writeWorkspaceRuntimeDescriptor,
} from './runtime-store.js';
import {
  OUMV_CORS_ALLOW_HEADERS,
  createOumvRequestGuard,
  rejectOumvHttp,
  type OumvRequestGuard,
} from './request-guard.js';

const SERVER_ATTACHED_SYM = Symbol.for('tokensafe.oumv.attached');

/**
 * Origin/Host gate for an OUMV HTTP endpoint. Answers a refused request (403,
 * no CORS headers) and an OPTIONS preflight itself; returns true when the
 * handler should continue. Accepted cross-origin requests get their origin
 * reflected (never `*`).
 */
function admitOumvHttp(guard: OumvRequestGuard, req: any, res: any): boolean {
  const decision = guard.check(req);
  if (!decision.allowed) {
    rejectOumvHttp(res, decision);
    return false;
  }
  for (const [name, value] of Object.entries(guard.corsHeaders(decision))) {
    res.setHeader(name, value);
  }
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', OUMV_CORS_ALLOW_HEADERS);
    res.end();
    return false;
  }
  return true;
}

export type TokensafeFrameworkMode = 'auto' | 'tokensafe-ui' | 'react' | 'vue' | 'solid' | 'angular';

export interface TokensafeUiPluginOptions {
  enableRpc?: boolean;
  /**
   * OUMV §12 session token. Defaults to `TOKENSAFE_OUMV_AUTH_TOKEN` (then
   * `OUMV_TOKEN`), which is how TokenSafe hands it over; without either a random
   * token is generated and published only in the local (0600) runtime descriptor.
   */
  sessionToken?: string;
  framework?: TokensafeFrameworkMode;
  /**
   * Refuse OUMV requests that do not carry the session token (401, -32007).
   * Defaults to true in every case, generated token included: the token is in
   * the local descriptor an agent reads, never downloadable from the dev server.
   * The page itself talks over HMR and never needs it. An explicit false wins.
   */
  requireAuth?: boolean;
  /**
   * Cross-origin pages allowed to call the OUMV endpoints, matched exactly
   * (`https://app.example.com`). Loopback origins and the dev server's own
   * origin are always accepted. Also read from `OUMV_ALLOWED_ORIGINS`
   * (comma-separated).
   */
  allowedOrigins?: string[];
  /**
   * Non-loopback Host names the OUMV endpoints answer when no token is
   * required (DNS-rebinding guard); `.example.com` covers subdomains. Vite's
   * `server.allowedHosts` array is honoured too. Also read from
   * `OUMV_ALLOWED_HOSTS` (comma-separated).
   */
  allowedHosts?: string[];
  /**
   * OUMV §8.5 read-only deployment: the mutating methods (`applyEdit`,
   * `previewEdit`, `verify`, `build`, `mutate`) are not registered and answer
   * -32601 METHOD_NOT_FOUND. The default profile stays read-write.
   */
  readOnly?: boolean;
}

export function resolveFrameworkMode(
  rootDir: string,
  requested: TokensafeFrameworkMode = 'auto'
): 'tokensafe-ui' | 'react' | 'vue' | 'solid' | 'angular' {
  if (
    requested === 'react' ||
    requested === 'tokensafe-ui' ||
    requested === 'vue' ||
    requested === 'solid' ||
    requested === 'angular'
  ) {
    return requested;
  }
  try {
    const pkgPath = path.join(rootDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      const deps = pkg.dependencies || {};
      const allDeps = { ...deps, ...(pkg.devDependencies || {}) };
      // The framework wins even when tokensafe-ui is installed: a React app that
      // adds this plugin must NOT be JSX-rewritten into tokensafe-ui's own h().
      if (allDeps.react || allDeps['react-dom'] || allDeps.next) {
        return 'react';
      }
      // solid-js first: a Solid Start app never depends on Vue, but a mixed
      // monorepo package could list both and Solid's JSX must win over Vue.
      if (allDeps[SOLID_PACKAGE_NAME]) {
        return 'solid';
      }
      if (allDeps.vue || allDeps.nuxt) {
        return 'vue';
      }
      // Angular is only served through a Vite dev server (Angular + Analog); an
      // Angular CLI project has no vite.config for this plugin to attach to, but
      // depending on @angular/core wins over the tokensafe-ui fallback.
      if (allDeps['@angular/core']) {
        return 'angular';
      }
    }
  } catch {}
  return 'tokensafe-ui';
}

function writeRuntimeDescriptor(
  rootDir: string,
  frontendEntry: Record<string, unknown>
): void {
  writeWorkspaceRuntimeDescriptor(rootDir, 'frontend', frontendEntry);
}

const PRODUCTION_ENV_VALUES = new Set(['production', 'prod', 'staging']);

function isProductionDeployment(env: Record<string, string | undefined> = process.env): boolean {
  for (const key of ['NODE_ENV', 'APP_ENV', 'ENVIRONMENT']) {
    const val = String(env[key] ?? '').trim().toLowerCase();
    if (PRODUCTION_ENV_VALUES.has(val)) return true;
  }
  return false;
}

function isNonLoopbackBindHost(hostOption: unknown): boolean {
  if (hostOption === true) return true;
  if (typeof hostOption !== 'string') return false;
  const trimmed = hostOption.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === '0.0.0.0' || trimmed === '::' || trimmed === '[::]') return true;
  return !['localhost', '127.0.0.1', '::1', '[::1]'].includes(trimmed);
}

export function tokensafeUi(options: TokensafeUiPluginOptions = {}): Plugin {
  const allowProd = String(process.env.TOKENSAFE_OUMV_ALLOW_PROD ?? '').trim().toLowerCase();
  const prodBlocked = isProductionDeployment() && allowProd !== '1' && allowProd !== 'true';
  const enableRpc = options.enableRpc !== false && !prodBlocked;
  const configuredToken = resolveOumvSessionToken(options.sessionToken);
  const sessionToken = configuredToken || crypto.randomBytes(16).toString('hex');
  // Enforced by default even for the generated token: an unauthenticated OUMV
  // surface on a dev server is exactly what a rebinding page is looking for.
  const requireAuth = options.requireAuth ?? true;
  const readOnly = options.readOnly === true;
  let latestLiveSnapshot = 'view: empty\nelements: []';
  let latestSnapshotTabId: string | undefined;
  let snapshotSeen = false;
  let resolvedMode: 'tokensafe-ui' | 'react' | 'vue' | 'solid' | 'angular' = resolveFrameworkMode(process.cwd(), options.framework);
  let isServeCommand = true;

  return {
    name: 'tokensafe-ui',
    enforce: 'pre',

    /**
     * The runtime descriptor can carry the OUMV session token and lives under
     * `<root>/.tokensafe/runtime.json` when the directory exists or is ignored.
     * Vite serves dot-files under the root by default, which handed the token to
     * any LAN/browser caller — exactly the auth surface requireAuth protects.
     * Deny the directory (and keep Vite's own sensitive defaults).
     */
    config() {
      return {
        server: {
          fs: {
            deny: [
              '.env',
              '.env.*',
              '.npmrc',
              '.pypirc',
              '.netrc',
              'credentials.json',
              'service_account.json',
              'secrets.{json,yaml,yml}',
              'id_{rsa,dsa,ecdsa,ed25519}*',
              '*.{crt,pem,key,p12,pfx,jks,keystore}',
              '**/.git/**',
              '.tokensafe/**',
              '**/.tokensafe/**',
            ],
          },
        },
      };
    },

    configResolved(config: ResolvedConfig) {
      isServeCommand = config.command === 'serve';
      resolvedMode = resolveFrameworkMode(config.root || process.cwd(), options.framework);
      if (isServeCommand) {
        const resolvedViteVersion = resolveInstalledViteVersion(config.root || process.cwd());
        if (resolvedViteVersion) {
          warnUnsupportedVite(resolvedViteVersion, config as any);
        }
      }
    },

    resolveId(id: string) {
      if (!isServeCommand) return null;
      if (resolvedMode === 'react' && id === REACT_BRIDGE_PUBLIC_PATH) return REACT_BRIDGE_VIRTUAL_ID;
      if (resolvedMode === 'vue' && id === VUE_BRIDGE_PUBLIC_PATH) return VUE_BRIDGE_VIRTUAL_ID;
      if (resolvedMode === 'solid' && id === SOLID_BRIDGE_PUBLIC_PATH) return SOLID_BRIDGE_VIRTUAL_ID;
      if (resolvedMode === 'angular' && id === ANGULAR_BRIDGE_PUBLIC_PATH) return ANGULAR_BRIDGE_VIRTUAL_ID;
      return null;
    },

    load(id: string) {
      if (!isServeCommand) return null;
      if (resolvedMode === 'react' && id === REACT_BRIDGE_VIRTUAL_ID) return getReactBridgeClientCode();
      if (resolvedMode === 'vue' && id === VUE_BRIDGE_VIRTUAL_ID) return getVueBridgeClientCode();
      if (resolvedMode === 'solid' && id === SOLID_BRIDGE_VIRTUAL_ID) return getSolidBridgeClientCode();
      if (resolvedMode === 'angular' && id === ANGULAR_BRIDGE_VIRTUAL_ID) return getAngularBridgeClientCode();
      return null;
    },

    transformIndexHtml(html: string) {
      if (!isServeCommand || !enableRpc) {
        return html;
      }
      const bridgePath =
        resolvedMode === 'react'
          ? REACT_BRIDGE_PUBLIC_PATH
          : resolvedMode === 'vue'
            ? VUE_BRIDGE_PUBLIC_PATH
            : resolvedMode === 'solid'
              ? SOLID_BRIDGE_PUBLIC_PATH
              : resolvedMode === 'angular'
                ? ANGULAR_BRIDGE_PUBLIC_PATH
                : null;
      if (!bridgePath || html.includes(bridgePath)) {
        return html;
      }
      // Solid's collector installs a dev-build owner hook and Angular's bridge
      // must exist on `window` before bootstrapApplication runs, so both load in
      // head-prepend: module scripts run in document order, ahead of the app.
      const injectTo =
        resolvedMode === 'solid' || resolvedMode === 'angular'
          ? ('head-prepend' as const)
          : ('body' as const);
      return {
        html,
        tags: [
          {
            tag: 'script',
            attrs: { type: 'module', src: bridgePath },
            injectTo,
          },
        ],
      };
    },

    transform(code: string, id: string) {
      // Only a native tokensafe-ui app gets its JSX rewritten into h(); React and
      // Vue apps keep their own JSX runtime untouched.
      if (resolvedMode !== 'tokensafe-ui') {
        return null;
      }
      if (id.endsWith('.tsx') || id.endsWith('.jsx')) {
        try {
          const res = transformAgentDomJsx(code, id);
          return {
            code: res.code,
            map: res.map,
          };
        } catch (err: any) {
          this.error(`tokensafe-ui JSX transformation error in ${id}: ${err.message}`);
        }
      }
      return null;
    },

    configureServer(server: ViteDevServer) {
      if (!enableRpc) return;
      if ((server as any)[SERVER_ATTACHED_SYM]) return;
      (server as any)[SERVER_ATTACHED_SYM] = true;

      const rootDir = server.config?.root || process.cwd();
      resolvedMode = resolveFrameworkMode(rootDir, options.framework);

      // Cross-site guard: Origin always, Host unless the token is enforced.
      const viteAllowedHosts = (server.config?.server as any)?.allowedHosts;
      const guardAllowedHosts = [
        ...(options.allowedHosts ?? []),
        ...(Array.isArray(viteAllowedHosts) ? viteAllowedHosts.map(String) : []),
      ];
      const createGuard = (enforced: boolean) =>
        createOumvRequestGuard({
          allowedOrigins: options.allowedOrigins,
          allowedHosts: guardAllowedHosts,
          requireAuth: enforced,
        });

      // A wrong token is always refused; a missing one only when auth is required.
      const isAuthorized = (req: any): boolean => {
        const providedToken = presentedOumvSessionToken(req);
        const tokenMatches = oumvTokensMatch(providedToken, sessionToken);
        return !(
          (requireAuth && !tokenMatches) ||
          (Boolean(providedToken) && !tokenMatches)
        );
      };
      const denyUnauthorized = (res: any): void => {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32007, message: 'PERMISSION_DENIED: invalid OUMV session token' },
          })
        );
      };

      if (
        resolvedMode === 'react' ||
        resolvedMode === 'vue' ||
        resolvedMode === 'solid' ||
        resolvedMode === 'angular'
      ) {
        const controller =
          resolvedMode === 'react'
            ? createReactOumvController({ rootDir, sessionToken, server, readOnly })
            : resolvedMode === 'vue'
              ? createVueOumvController({ rootDir, sessionToken, server, readOnly })
              : resolvedMode === 'solid'
                ? createSolidOumvController({ rootDir, sessionToken, server, readOnly })
                : createAngularOumvController({ rootDir, sessionToken, server, readOnly });
        const runtimeVersion =
          resolvedMode === 'react'
            ? (controller as any).reactVersion
            : resolvedMode === 'vue'
              ? (controller as any).vueVersion
              : resolvedMode === 'solid'
                ? (controller as any).solidVersion
                : (controller as any).angularVersion;

        // §2.6 (wire 1.6.0): compile errors the dev server already observes —
        // including HMR reloads — flow on the push transports instead of only
        // lighting the browser overlay. transformRequest is invoked for every
        // module load, so this captures build and HMR failures at one seam.
        const recordDevDiagnostic = (err: any, url: string): void => {
          const diagnostic: Record<string, unknown> = {
            severity: 'error',
            source: 'build',
            message: String(err?.message ?? err ?? 'transform failed').slice(0, 500),
            tool: 'vite',
            ts: Date.now(),
          };
          const file = typeof url === 'string' ? url.replace(/^\//, '').split(/[?#]/)[0] : '';
          if (file) diagnostic.file = file;
          (controller as any).recordDiagnostic?.(diagnostic);
        };
        const transformRequest = typeof server.transformRequest === 'function' ? server.transformRequest.bind(server) : null;
        if (transformRequest) {
          (server as any).transformRequest = async (url: string, options?: any) => {
            try {
              return await transformRequest(url, options);
            } catch (err: any) {
              recordDevDiagnostic(err, url);
              throw err;
            }
          };
        }

        const guard = createGuard(requireAuth);

        const configuredHost = server.config?.server?.host;
        const nonLoopbackWithoutAuth = isNonLoopbackBindHost(configuredHost) && !requireAuth;

        const handleReactRpc = async (req: any, res: any) => {
          if (nonLoopbackWithoutAuth) {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'application/json');
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32007,
                  message: 'PERMISSION_DENIED: non-loopback OUMV binding requires auth',
                  data: { reason: 'token_required_non_loopback' },
                },
              })
            );
            return;
          }
          if (!admitOumvHttp(guard, req, res)) return;
          if (!readOnly && !isAuthorized(req)) {
            denyUnauthorized(res);
            return;
          }
          if (req.method !== 'POST') {
            res.statusCode = 405;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Method not allowed' }));
            return;
          }

          const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
          if (contentType !== 'application/json') {
            res.statusCode = 415;
            res.setHeader('Content-Type', 'application/json');
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32600, message: 'INVALID_REQUEST: application/json required' },
              })
            );
            return;
          }

          const chunks: Buffer[] = [];
          let byteLen = 0;
          let tooLarge = false;
          req.on('data', (chunk: any) => {
            if (tooLarge) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            byteLen += buf.length;
            // §2.2: maxBodyBytes is a transport failure, checked before parsing.
            if (byteLen > MAX_BODY_BYTES) {
              tooLarge = true;
              chunks.length = 0;
              res.statusCode = 413;
              res.end();
              if (typeof req.destroy === 'function') req.destroy();
              return;
            }
            chunks.push(buf);
          });

          req.on('end', async () => {
            if (tooLarge) return;
            const body = Buffer.concat(chunks).toString('utf-8');
            res.setHeader('Content-Type', 'application/json');
            let payload: any;
            try {
              payload = JSON.parse(body || '{}');
            } catch (err: any) {
              // A parse error is a JSON-RPC error: HTTP stays 200 (§2.2).
              res.statusCode = 200;
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: null,
                  error: { code: -32700, message: `Parse error: ${err.message}` },
                })
              );
              return;
            }
            if (Array.isArray(payload) && payload.length === 0) {
              res.statusCode = 200;
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: null,
                  error: { code: -32600, message: 'INVALID_REQUEST: empty batch' },
                })
              );
              return;
            }

            // §8.5: the registry check runs before the session-token check, so a
            // stale token cannot turn an absent mutating method into -32007.
            if (readOnly) {
              if (Array.isArray(payload)) {
                const authed = isAuthorized(req);
                const anyAbsent = payload.some((item) => isReadOnlyAbsentMethod(item?.method));
                if (anyAbsent && (!authed || payload.every((item) => isReadOnlyAbsentMethod(item?.method)))) {
                  res.statusCode = 200;
                  res.end(
                    JSON.stringify(
                      payload.map((item) =>
                        isReadOnlyAbsentMethod(item?.method)
                          ? {
                              jsonrpc: '2.0',
                              id: item?.id ?? null,
                              error: { code: -32601, message: `Method not found: ${item?.method}` },
                            }
                          : {
                              jsonrpc: '2.0',
                              id: item?.id ?? null,
                              error: { code: -32007, message: 'PERMISSION_DENIED: invalid OUMV session token' },
                            }
                      )
                    )
                  );
                  return;
                }
              } else if (isReadOnlyAbsentMethod(payload?.method)) {
                res.statusCode = 200;
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: payload?.id ?? null,
                    error: { code: -32601, message: `Method not found: ${payload?.method}` },
                  })
                );
                return;
              }
            }

            if (!isAuthorized(req)) {
              denyUnauthorized(res);
              return;
            }

            // §2.2 / HTTP precondition: reject If-Match when it contradicts expectedVersion.
            const ifMatchRaw = String(req.headers['if-match'] ?? '').trim();
            if (ifMatchRaw && !Array.isArray(payload) && (payload?.method === 'oumv/applyEdit' || payload?.method === 'oumv/mutate')) {
              const normalizedIfMatch = ifMatchRaw.replace(/^W\//i, '').replace(/^"|"$/g, '').trim();
              const expectedVer = typeof payload?.params?.expectedVersion === 'string' ? payload.params.expectedVersion.trim() : '';
              if (expectedVer && normalizedIfMatch && normalizedIfMatch !== '*' && normalizedIfMatch !== expectedVer) {
                res.statusCode = 200;
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: payload?.id ?? null,
                    error: {
                      code: -32602,
                      message: 'INVALID_PARAMS: If-Match header conflicts with params.expectedVersion',
                      data: { reason: 'if_match_conflicts_with_expected_version', ifMatch: normalizedIfMatch, expectedVersion: expectedVer },
                    },
                  })
                );
                return;
              }
            }

            try {
              const out = await controller.handleRpcPayload(payload);
              res.statusCode = out.statusCode;
              res.end(JSON.stringify(out.body));
            } catch (err: any) {
              res.statusCode = 200;
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: Array.isArray(payload) ? null : (payload?.id ?? null),
                  error: { code: -32603, message: `INTERNAL_ERROR: ${err?.message ?? err}` },
                })
              );
            }
          });
        };

        server.middlewares.use('/__oumv/rpc', handleReactRpc);
        server.middlewares.use('/__tokensafe_ui/rpc', handleReactRpc);
        server.middlewares.use('/__agent_dom/rpc', handleReactRpc);

        const detachStreams = attachStreamTransports({
          middlewares: server.middlewares,
          httpServer: server.httpServer,
          ssePaths: ['/__oumv/events', '/__tokensafe_ui/events', '/__agent_dom/events'],
          wsPaths: ['/__oumv/rpc', '/__tokensafe_ui/rpc', '/__agent_dom/rpc'],
          authorize: isAuthorized,
          nonLoopbackWithoutAuth,
          guard,
          getTracesSince: (seq: number) => controller.getTracesSince(seq) as any,
          getEventsSince: (controller as any).getEventsSince,
          handleRpcPayload: controller.handleRpcPayload,
        });
        if (server.httpServer) {
          server.httpServer.once('close', detachStreams);
        }

        const emitDescriptor = () => {
          const addr = server.httpServer?.address();
          const boundPort =
            addr && typeof addr === 'object' && addr.port
              ? addr.port
              : server.config?.server?.port || 5173;
          const rawHost = addr && typeof addr === 'object' && typeof addr.address === 'string' ? addr.address : '';
          const boundHost =
            rawHost === '127.0.0.1' ? '127.0.0.1'
              : rawHost === '::1' ? '[::1]'
              : rawHost && rawHost !== '0.0.0.0' && rawHost !== '::' ? rawHost
              : 'localhost';
          // An HTTPS dev server is a different origin scheme; advertising http://
          // sent agents to a port that only speaks TLS (audit Low).
          const secure = Boolean(server.config?.server?.https);
          const scheme = secure ? 'https' : 'http';
          writeRuntimeDescriptor(rootDir, {
            type: 'frontend',
            name: resolvedMode,
            version: runtimeVersion,
            url: `${scheme}://${boundHost}:${boundPort}/__oumv/rpc`,
            sseUrl: `${scheme}://${boundHost}:${boundPort}/__oumv/events`,
            wsUrl: `${secure ? 'wss' : 'ws'}://${boundHost}:${boundPort}/__oumv/rpc`,
            authToken: sessionToken,
            sessionToken,
            capabilities: {
              observeLevels: ['L0', 'L1', 'L2', 'L3', 'L4'],
              transports: ['http', 'sse', 'ws'],
              causality: true,
              // §8.5: a read-only runtime never advertises mutation or verify.
              ...(readOnly ? { readOnly: true } : { occ: true, verify: true }),
            },
          });
        };

        if (server.httpServer) {
          server.httpServer.once('listening', emitDescriptor);
          server.httpServer.once('close', () => clearWorkspaceRuntimeDescriptor(rootDir, 'frontend'));
        } else {
          emitDescriptor();
        }
        return;
      }

      // The native tokensafe-ui runtime owns this branch; React, Vue and Solid
      // are handled above, so a framework app never evaluates the SolidJS core.

      // Handle custom client snapshot events from browser HMR
      const handleSnapshot = (data: any) => {
        if (data && typeof data.snapshot === 'string') {
          latestLiveSnapshot = data.snapshot;
          if (typeof data.tabId === 'string' && data.tabId) latestSnapshotTabId = data.tabId;
          snapshotSeen = true;
        }
      };
      server.ws.on('tokensafe-ui:snapshot', handleSnapshot);
      server.ws.on('agent-dom:snapshot', handleSnapshot);

      // A debounced snapshot is up to 150 ms old; an observe must not answer with
      // the tree from before the last commit. Ask the page for a fresh build and
      // fall back to the cached one if no tab answers quickly.
      const requestFreshSnapshot = createFreshSnapshotRequester(
        server,
        () => latestLiveSnapshot,
        () => snapshotSeen,
        () => latestSnapshotTabId,
      );

      // The in-page native bridge talks over Vite's HMR socket, never this
      // endpoint, so the Host check always applies here; agent calls still need
      // the session token when it is enforced.
      const nativeGuard = createGuard(false);

      // JSON-RPC / HTTP Bridge endpoint for AI agents
      const configuredHost = server.config?.server?.host;
      const nativeNonLoopbackWithoutAuth = isNonLoopbackBindHost(configuredHost) && !requireAuth;
      const handleRpc = async (req: any, res: any) => {
        if (nativeNonLoopbackWithoutAuth) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32007,
                message: 'PERMISSION_DENIED: non-loopback OUMV binding requires auth',
                data: { reason: 'token_required_non_loopback' },
              },
            })
          );
          return;
        }
        if (!admitOumvHttp(nativeGuard, req, res)) return;
        if (req.method === 'POST' && !isAuthorized(req)) {
          denyUnauthorized(res);
          return;
        }
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 415;
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: `Invalid Request: unsupported content-type ${contentType || 'none'}` },
            })
          );
          return;
        }

        // The native endpoint accepts small JSON-RPC frames only; 1 MiB is two
        // orders of magnitude above a patch and keeps a hostile page from
        // buffering arbitrary data in the dev server.
        const NATIVE_MAX_BODY_BYTES = 1024 * 1024;
        const chunks: Buffer[] = [];
        let byteLen = 0;
        let tooLarge = false;
        req.on('data', (chunk: any) => {
          if (tooLarge) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          byteLen += buf.length;
          if (byteLen > NATIVE_MAX_BODY_BYTES) {
            tooLarge = true;
            chunks.length = 0;
            res.statusCode = 413;
            res.end();
            if (typeof req.destroy === 'function') req.destroy();
            return;
          }
          chunks.push(buf);
        });

        req.on('end', async () => {
          if (tooLarge) return;
          const body = Buffer.concat(chunks).toString('utf-8');
          res.setHeader('Content-Type', 'application/json');

          try {
            const payload = JSON.parse(body || '{}');
            const { method, params } = payload;

            // §8.5: read-only deployments do not register the mutating methods.
            if (readOnly && isReadOnlyAbsentMethod(method)) {
              res.statusCode = 200;
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: payload.id ?? null,
                  error: { code: -32601, message: `Method not found: ${method}` },
                })
              );
              return;
            }

            // Defer loading native runtime packages until HTTP, JSON, and readOnly guards pass.
            const [core, patcher] = await Promise.all([loadNativeCore(), loadNativePatcher()]);

            // Native branch only: every path the client names is confined to the
            // project root (an absolute filePath used to be loaded and patched as-is),
            // and VCS internals or credential files are never readable.
            let projectRoot: string;
            try {
              projectRoot = fs.realpathSync(server.config.root);
            } catch {
              projectRoot = path.resolve(server.config.root);
            }
            const resolveProjectFile = (candidate: string): string | null => {
              if (!candidate) return null;
              try {
                return resolveWorkspacePath(candidate, projectRoot);
              } catch {
                return null;
              }
            };

            switch (method) {
              case 'oumv/handshake':
              case 'handshake': {
                const requestedVersion = String(params?.protocolVersion ?? '').trim();
                if (requestedVersion) {
                  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(requestedVersion);
                  const major = match ? Number(match[1]) : Number.NaN;
                  const minor = match ? Number(match[2]) : Number.NaN;
                  if (!match || !Number.isInteger(major) || !Number.isInteger(minor) || major !== 1 || minor < 0 || minor > 5) {
                    res.end(
                      JSON.stringify({
                        jsonrpc: '2.0',
                        id: payload.id ?? null,
                        error: {
                          code: -32006,
                          message: `UNSUPPORTED_CAPABILITY: protocol version ${requestedVersion} (this runtime serves 1.5.0)`,
                        },
                      })
                    );
                    break;
                  }
                }
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: payload.id ?? 1,
                    result: {
                      protocolVersion: '1.5.0',
                      negotiatedVersion: requestedVersion || '1.5.0',
                      profile: 'frontend',
                      runtimeInfo: {
                        name: 'tokensafe-ui',
                        version: PLUGIN_VERSION,
                        framework: 'SolidJS + TokenSafe',
                        workspaceRoot: server.config.root,
                      },
                      // Honest capability set: the native bridge serves L0-L2 from
                      // registered instances. It does not read source or trace
                      // requests, so L3/L4 are not advertised.
                      capabilities: {
                        // §8.5: read-only drops the mutating methods entirely.
                        ...(readOnly ? { readOnly: true } : {}),
                        observe: { levels: ['L0', 'L1', 'L2'], formats: ['yaml', 'json'] },
                        understand: { causality: true, signalsGraph: true, impactAnalysis: true },
                        ...(readOnly
                          ? {}
                          : {
                              mutate: { occ: true, syntaxGuard: false, ephemeralDispatch: true },
                              verify: { multiMetric: true, surfaceDiff: true },
                            }),
                      },
                    },
                  })
                );
                break;
              }

              case 'oumv/observe': {
                const level = String(params?.level || 'L0').toUpperCase();
                const resultData: any = {
                  pulse: 'healthy',
                  runtime: 'tokensafe-ui',
                  version: PLUGIN_VERSION,
                  activeComponentsCount: core.activeInstances.size,
                };

                // A snapshot read must reflect the last commit, not the last
                // debounced broadcast: ask the page for a fresh build.
                const liveSnapshot = await requestFreshSnapshot();

                if (level === 'L0') {
                  resultData.summary = `tokensafe-ui active (${core.activeInstances.size} components registered)`;
                  resultData.componentIds = Array.from(core.activeInstances.keys());
                } else if (level === 'L1') {
                  resultData.snapshot = liveSnapshot;
                  resultData.components = Array.from(core.activeInstances.entries()).map(([id, inst]) => ({
                    id,
                    state: inst.state,
                    signals: Object.keys(inst.signals || {}),
                  }));
                } else {
                  resultData.snapshot = liveSnapshot;
                  resultData.components = Array.from(core.activeInstances.entries()).map(([id, inst]) => ({
                    id,
                    state: inst.state,
                    signals: inst.signals,
                    vnode: inst.vnode,
                  }));
                }

                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: payload.id ?? 1,
                    result: resultData,
                  })
                );
                break;
              }

              case 'oumv/understand': {
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: payload.id ?? 1,
                    result: {
                      query: params?.query || 'causality',
                      target: params?.target || null,
                      activeComponents: Array.from(core.activeInstances.keys()),
                      snapshot: latestLiveSnapshot,
                      causalityTrace: 'Reactive dependency graph tracked by SolidJS + TokenSafe signals',
                    },
                  })
                );
                break;
              }

              case 'oumv/verify': {
                const targetId = params?.target || params?.componentId;
                const actionName = params?.action;
                const actionPayload = params?.payload;
                try {
                  const expected = params?.expect && typeof params.expect === 'object' ? params.expect : {};
                  const testResult: any = await core.testAction(targetId, actionName, actionPayload, { expect: expected.state });
                  if (Object.keys(expected).length > 0) {
                    const mismatch = testResult.assertionMismatch;
                    // An in-memory action has state and no response: only `expect.state` can be evaluated.
                    const evaluated = testResult.status === 'passed' && Object.keys(expected).every((key) => key === 'state');
                    testResult.assertionStatus = mismatch ? 'failed' : evaluated ? 'passed' : 'not_checked';
                    if (mismatch) {
                      const { key, ...detail } = mismatch;
                      testResult.assertionMismatches = [{ path: `state.${key}`, op: 'eq', ...detail }];
                    }
                  }
                  res.end(
                    JSON.stringify({
                      jsonrpc: '2.0',
                      id: payload.id ?? 1,
                      result: testResult,
                    })
                  );
                } catch (err: any) {
                  res.statusCode = 500;
                  res.end(
                    JSON.stringify({
                      jsonrpc: '2.0',
                      id: payload.id ?? null,
                      error: { code: -32603, message: err.message },
                    })
                  );
                }
                break;
              }

              case 'oumv/mutate': {
                const filePath = params?.path || params?.filePath;
                const patch = params?.patch;
                const expectedVersion = typeof params?.expectedVersion === 'string' ? params.expectedVersion : '';
                if (!filePath || !patch) {
                  res.statusCode = 400;
                  res.end(
                    JSON.stringify({
                      jsonrpc: '2.0',
                      id: payload.id ?? null,
                      error: { code: -32602, message: 'Missing filePath or patch in mutate' },
                    })
                  );
                  break;
                }
                // Every native write goes through the same jail: an absolute
                // path used to bypass the project root entirely here.
                const resolvedPath = resolveProjectFile(String(filePath));
                if (!resolvedPath) {
                  res.statusCode = 403;
                  res.end(
                    JSON.stringify({
                      jsonrpc: '2.0',
                      id: payload.id ?? null,
                      error: { code: -32003, message: 'path is outside the project root' },
                    })
                  );
                  break;
                }
                const mutateOutcome = await withFileLock(resolvedPath, () => {
                  if (!fs.existsSync(resolvedPath)) {
                    return { status: 404, error: { code: -32009, message: `File not found: ${resolvedPath}` } };
                  }
                  const stat = fs.statSync(resolvedPath);
                  if (!stat.isFile()) {
                    return { status: 400, error: { code: -32011, message: 'target is not a regular file' } };
                  }
                  const currentBytes = fs.readFileSync(resolvedPath);
                  const source = currentBytes.toString('utf-8');
                  const version = computeContentVersion(currentBytes);
                  if (!expectedVersion) {
                    return { status: 409, error: { code: -32001, message: 'expectedVersion is required for existing files', data: { version } } };
                  }
                  if (expectedVersion !== version) {
                    return { status: 409, error: { code: -32001, message: 'stale version: the file changed since it was read', data: { version } } };
                  }
                  const patchResult = patcher.applyPatch(source, patch);
                  if (!patchResult.success) {
                    return { status: 400, error: { code: -32011, message: patchResult.error } };
                  }
                  const leak = checkSecretLeak(patchResult.code);
                  if (leak.hasLeak) {
                    return { status: 403, error: { code: -32003, message: `SECURITY_VIOLATION: ${leak.reason}` } };
                  }
                  writeFileAtomic(resolvedPath, patchResult.code, stat.mode & 0o777);
                  return { status: 200, ok: true };
                });
                if (!mutateOutcome.ok) {
                  res.statusCode = mutateOutcome.status;
                  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, error: mutateOutcome.error }));
                  break;
                }
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: payload.id ?? 1,
                    result: { success: true, filePath: resolvedPath },
                  })
                );
                break;
              }

              case 'get_status': {
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: payload.id ?? 1,
                    result: { status: 'ready', version: PLUGIN_VERSION },
                  })
                );
                break;
              }

              case 'get_snapshot':
              case 'observe': {
                const snapshot = await requestFreshSnapshot();
                res.end(
                  JSON.stringify({
                    result: { snapshot: snapshot, payload: snapshot },
                  })
                );
                break;
              }

              case 'test_action': {
                const { componentId, action, payload: actionPayload, filePath, expect, assert } = (params || {}) as any;
                try {
                  if (readOnly) {
                    res.statusCode = 403;
                    res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32601, message: 'read-only deployment: test_action is disabled' } }));
                    return;
                  }
                  if (!core.activeInstances.has(componentId)) {
                    const candidates = [
                      filePath,
                      path.join(server.config.root, 'src', `${componentId}.tsx`),
                      path.join(server.config.root, 'src', 'App.tsx'),
                      path.join(server.config.root, 'src', 'main.ts'),
                    ].filter(Boolean);

                    for (const cand of candidates) {
                      const resolvedCand = resolveProjectFile(String(cand));
                      if (resolvedCand && /\.(tsx?|jsx?)$/.test(resolvedCand) && fs.existsSync(resolvedCand)) {
                        try {
                          const mod = await server.ssrLoadModule(resolvedCand);
                          const candidateExport = mod?.[componentId] ?? mod?.default;
                          if (typeof candidateExport === 'function' && candidateExport.length === 0 && !core.activeInstances.has(componentId)) {
                            try {
                              candidateExport();
                            } catch {}
                          }
                        } catch {}
                        if (core.activeInstances.has(componentId)) break;
                      }
                    }
                  }

                  const testResult = await core.testAction(componentId, action, actionPayload, { expect, assert });
                  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, result: testResult }));
                } catch (err: any) {
                  res.statusCode = 500;
                  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32603, message: err.message } }));
                }
                break;
              }

              case 'test_effect': {
                if (readOnly) {
                  res.statusCode = 403;
                  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32601, message: 'read-only deployment: test_effect is disabled' } }));
                  return;
                }
                const { componentId, effect, payload: effectPayload, filePath, timeoutMs, expectDispatched, expect } = (params || {}) as any;
                try {
                  if (!core.activeInstances.has(componentId)) {
                    const candidates = [
                      filePath,
                      path.join(server.config.root, 'src', `${componentId}.tsx`),
                      path.join(server.config.root, 'src', 'App.tsx'),
                      path.join(server.config.root, 'src', 'main.ts'),
                    ].filter(Boolean);

                    for (const cand of candidates) {
                      const resolvedCand = resolveProjectFile(String(cand));
                      if (resolvedCand && /\.(tsx?|jsx?)$/.test(resolvedCand) && fs.existsSync(resolvedCand)) {
                        try {
                          const mod = await server.ssrLoadModule(resolvedCand);
                          const candidateExport = mod?.[componentId] ?? mod?.default;
                          if (typeof candidateExport === 'function' && candidateExport.length === 0 && !core.activeInstances.has(componentId)) {
                            try {
                              candidateExport();
                            } catch {}
                          }
                        } catch {}
                        if (core.activeInstances.has(componentId)) break;
                      }
                    }
                  }

                  const effectResult = await core.testEffect(componentId, effect, {
                    payload: effectPayload,
                    timeoutMs,
                    expectDispatched,
                    expect,
                  });
                  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, result: effectResult }));
                } catch (err: any) {
                  res.statusCode = 500;
                  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32603, message: err.message } }));
                }
                break;
              }

              case 'reload_module': {
                if (readOnly) {
                  res.statusCode = 403;
                  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32601, message: 'read-only deployment: reload_module is disabled' } }));
                  return;
                }
                const { filePath, componentId } = (params || {}) as any;
                if (filePath) {
                  const resolvedPath = resolveProjectFile(String(filePath));
                  if (!resolvedPath) {
                    res.statusCode = 403;
                    res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32003, message: 'path is outside the project root' } }));
                    return;
                  }
                  const mod = server.moduleGraph.getModuleById(resolvedPath);
                  if (mod) {
                    server.moduleGraph.invalidateModule(mod);
                    server.reloadModule(mod);
                  }
                  if (componentId) {
                    try {
                      const freshMod = await server.ssrLoadModule(resolvedPath);
                      const targetFn = freshMod?.[componentId] ?? freshMod?.default;
                      if (typeof targetFn === 'function') {
                        core.hotReloadComponent(componentId, targetFn as any);
                      }
                    } catch {}
                  }
                }
                res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, result: { success: true } }));
                break;
              }

              case 'apply_patch': {
                if (readOnly) {
                  res.statusCode = 403;
                  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32601, message: 'read-only deployment: apply_patch is disabled' } }));
                  return;
                }
                const { filePath, patch } = params as {
                  filePath: string;
                  patch: ComponentPatch;
                  expectedVersion?: string;
                };
                const expectedVersion = typeof (params as any)?.expectedVersion === 'string'
                  ? String((params as any).expectedVersion)
                  : '';

                const resolvedPath = resolveProjectFile(String(filePath));
                if (!resolvedPath) {
                  res.statusCode = 403;
                  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32003, message: 'path is outside the project root' } }));
                  return;
                }

                const patchOutcome = await withFileLock(resolvedPath, () => {
                  if (!fs.existsSync(resolvedPath)) {
                    return { status: 404, body: { jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32009, message: `File not found: ${resolvedPath}` } } };
                  }
                  const stat = fs.statSync(resolvedPath);
                  if (!stat.isFile()) {
                    return { status: 400, body: { jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32011, message: 'target is not a regular file' } } };
                  }
                  const currentBytes = fs.readFileSync(resolvedPath);
                  const source = currentBytes.toString('utf-8');
                  const version = computeContentVersion(currentBytes);
                  if (!expectedVersion) {
                    return { status: 409, body: { jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32001, message: 'expectedVersion is required for existing files', data: { version } } } };
                  }
                  if (expectedVersion !== version) {
                    return { status: 409, body: { jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32001, message: 'stale version: the file changed since it was read', data: { version } } } };
                  }
                  const patchResult = patcher.applyPatch(source, patch);
                  if (!patchResult.success) {
                    return { status: 400, body: { jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32011, message: patchResult.error } } };
                  }
                  const leak = checkSecretLeak(patchResult.code);
                  if (leak.hasLeak) {
                    return { status: 403, body: { jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32003, message: `SECURITY_VIOLATION: ${leak.reason}` } } };
                  }
                  writeFileAtomic(resolvedPath, patchResult.code, stat.mode & 0o777);
                  return { status: 200, ok: true };
                });
                if (!patchOutcome.ok) {
                  res.statusCode = patchOutcome.status;
                  res.end(JSON.stringify(patchOutcome.body));
                  return;
                }

                // Trigger Vite HMR & SSR reload
                const mod = server.moduleGraph.getModuleById(resolvedPath);
                if (mod) {
                  server.moduleGraph.invalidateModule(mod);
                  server.reloadModule(mod);
                }
                try {
                  const freshMod = await server.ssrLoadModule(resolvedPath);
                  const cid = (patch as any).componentId;
                  const targetFn = (cid && freshMod?.[cid]) || freshMod?.default;
                  if (typeof targetFn === 'function') {
                    try {
                      if (cid) {
                        core.hotReloadComponent(cid, targetFn as any);
                      } else if (targetFn.length === 0) {
                        const inst = (targetFn as any)();
                        if (inst && inst.id) core.hotReloadComponent(inst.id, targetFn as any);
                      }
                    } catch {}
                  }
                } catch {}

                res.end(
                  JSON.stringify({
                    result: { success: true, filePath: resolvedPath },
                  })
                );
                break;
              }

              default: {
                res.statusCode = 400;
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: payload.id ?? null,
                    error: { code: -32601, message: `Unknown method: ${method}` },
                  })
                );
              }
            }
          } catch (err: any) {
            res.statusCode = 500;
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32603, message: err.message },
              })
            );
          }
        });
      };

      server.middlewares.use('/__oumv/rpc', handleRpc);
      server.middlewares.use('/__tokensafe_ui/rpc', handleRpc);
      server.middlewares.use('/__agent_dom/rpc', handleRpc);

      const writeDescriptor = () => {
        const addr = server.httpServer?.address();
        const port =
          addr && typeof addr === 'object' && addr.port
            ? addr.port
            : server.config?.server?.port || 5173;
        const rawHost = addr && typeof addr === 'object' && typeof addr.address === 'string' ? addr.address : '';
        const boundHost =
          rawHost === '127.0.0.1' ? '127.0.0.1'
            : rawHost === '::1' ? '[::1]'
            : rawHost && rawHost !== '0.0.0.0' && rawHost !== '::' ? rawHost
            : 'localhost';
        const scheme = server.config?.server?.https ? 'https' : 'http';
        writeRuntimeDescriptor(rootDir, {
          name: 'tokensafe-ui',
          version: PLUGIN_VERSION,
          url: `${scheme}://${boundHost}:${port}/__oumv/rpc`,
          sessionToken,
          // Canonical name (wire 1.11.0); the legacy field stays for one MINOR.
          authToken: sessionToken,
          capabilities: {
            observeLevels: ['L0', 'L1', 'L2'],
            causality: true,
            ...(readOnly ? { readOnly: true } : { occ: true }),
          },
        });
      };

      if (server.httpServer) {
        server.httpServer.once('listening', writeDescriptor);
        server.httpServer.once('close', () => clearWorkspaceRuntimeDescriptor(rootDir, 'frontend'));
      } else {
        writeDescriptor();
      }
    },
  };
}

export function tokensafeReact(options: Omit<TokensafeUiPluginOptions, 'framework'> = {}): Plugin {
  return tokensafeUi({ ...options, framework: 'react' });
}

export function tokensafeSolid(options: Omit<TokensafeUiPluginOptions, 'framework'> = {}): Plugin {
  return tokensafeUi({ ...options, framework: 'solid' });
}

export const agentDom = tokensafeUi;
