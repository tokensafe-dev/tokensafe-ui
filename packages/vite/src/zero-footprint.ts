import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { InlineConfig, ViteDevServer } from 'vite';
import { tokensafeUi, type TokensafeFrameworkMode } from './plugin.js';
import { getGlobalRuntimeDescriptorPath } from './runtime-store.js';

export interface ZeroFootprintViteOptions {
  rootDir?: string;
  port?: number;
  host?: string | boolean;
  open?: boolean;
  sessionToken?: string;
  enableRpc?: boolean;
  framework?: TokensafeFrameworkMode;
  /**
   * OUMV §8.5 read-only deployment: write methods stay unregistered and the
   * handshake advertises `capabilities.readOnly`. `tokensafe dev` sets this
   * from the license tier through TOKENSAFE_OUMV_READ_ONLY.
   */
  readOnly?: boolean;
  /** Forwarded to the plugin's cross-site guard (see `TokensafeUiPluginOptions`). */
  allowedOrigins?: string[];
  allowedHosts?: string[];
  log?: boolean;
}

function detectInstallHint(absRoot: string): { installCmd: string; workspaceRoot: string } {
  let dir = absRoot;
  for (let i = 0; i <= 3; i++) {
    if (fs.existsSync(path.join(dir, 'bun.lock')) || fs.existsSync(path.join(dir, 'bun.lockb'))) {
      return { installCmd: 'bun install', workspaceRoot: dir };
    }
    if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) {
      return { installCmd: 'pnpm install', workspaceRoot: dir };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { installCmd: 'npm install', workspaceRoot: absRoot };
}

function isBrokenSymlink(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return !fs.existsSync(filePath);
  } catch {
    return false;
  }
}

export async function resolveProjectVite(rootDir: string): Promise<typeof import('vite')> {
  const absRoot = path.resolve(rootDir);
  const viteNodeModule = path.join(absRoot, 'node_modules', 'vite');
  if (isBrokenSymlink(viteNodeModule)) {
    const { installCmd, workspaceRoot } = detectInstallHint(absRoot);
    throw new Error(
      `node_modules/vite is a broken symlink in ${absRoot} — run \`${installCmd}\` in ${workspaceRoot} to restore dependencies.`
    );
  }
  const anchorPkg = path.join(absRoot, 'package.json');
  try {
    if (fs.existsSync(anchorPkg)) {
      const req = createRequire(anchorPkg);
      const viteEntry = req.resolve('vite');
      return await import(pathToFileURL(viteEntry).href);
    }
  } catch {}
  try {
    return await import('vite');
  } catch {
    // A global install has no Vite of its own, and a non-frontend directory has
    // none to borrow: say that instead of leaking ERR_MODULE_NOT_FOUND.
    const { installCmd, workspaceRoot } = detectInstallHint(absRoot);
    throw new Error(
      `vite is not installed in ${absRoot} — \`tokensafe dev\` runs the app's own Vite dev server, so install the app's dependencies first (\`${installCmd}\` in ${workspaceRoot}) or point it at a Vite project.`
    );
  }
}

async function loadAngularPlugin(rootDir: string): Promise<any> {
  const anchorPkg = path.join(rootDir, 'package.json');
  let entry = '';
  try {
    entry = createRequire(anchorPkg).resolve('@analogjs/vite-plugin-angular');
  } catch {
    throw new Error(
      `@analogjs/vite-plugin-angular is not installed in ${rootDir} — \`tokensafe dev\` serves Angular through Vite, so the app needs its template compiler: npm i -D @analogjs/vite-plugin-angular.`
    );
  }
  const mod: any = await import(pathToFileURL(entry).href);
  const factory = mod.angular ?? mod.default?.angular ?? mod.default;
  if (typeof factory !== 'function') {
    throw new Error(`@analogjs/vite-plugin-angular at ${entry} does not export an angular() plugin factory`);
  }
  return factory();
}

export async function startZeroFootprintViteServer(
  options: ZeroFootprintViteOptions = {}
): Promise<ViteDevServer> {
  const rootDir = path.resolve(options.rootDir || process.cwd());
  // Angular before Vite: an Angular app needs its template compiler, and saying
  // "install vite" when the real missing piece is the Angular plugin sends the
  // user to the wrong fix.
  const frameworkPlugins = (options.framework ?? 'react') === 'angular'
    ? [await loadAngularPlugin(rootDir)]
    : [];
  const vite = await resolveProjectVite(rootDir);
  // The mode must be forwarded: without it the plugin defaults to React and a
  // Vue/Solid app gets the React controller and bridge. React stays the default
  // for callers that do not name a framework.
  const plugin = tokensafeUi({
    enableRpc: options.enableRpc,
    sessionToken: options.sessionToken,
    framework: options.framework ?? 'react',
    ...(options.readOnly ? { readOnly: true } : {}),
    ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  });

  const serverConfig: InlineConfig['server'] = {};
  if (typeof options.port === 'number' && Number.isFinite(options.port)) {
    serverConfig.port = options.port;
  }
  if (options.host !== undefined) {
    serverConfig.host = options.host;
  }
  if (options.open !== undefined) {
    serverConfig.open = options.open;
  }

  const inlineConfig: InlineConfig = {
    root: rootDir,
    plugins: [...frameworkPlugins, plugin],
    ...(Object.keys(serverConfig).length > 0 ? { server: serverConfig } : {}),
  };

  const server = await vite.createServer(inlineConfig);
  await server.listen();

  if (options.log !== false) {
    const addr = server.httpServer?.address();
    const port =
      addr && typeof addr === 'object' && addr.port
        ? addr.port
        : server.config?.server?.port || 5173;
    console.log(`\n⚡ TokenSafe OUMV Zero-Footprint Vite+${options.framework === 'solid' ? 'Solid' : options.framework === 'vue' ? 'Vue' : options.framework === 'angular' ? 'Angular' : 'React'} DevServer running`);
    console.log(`  App URL:        http://localhost:${port}/`);
    console.log(`  OUMV RPC:       http://localhost:${port}/__oumv/rpc`);
    console.log(`  Repo footprint: 0 files modified (runtime stored in ${getGlobalRuntimeDescriptorPath(rootDir)})\n`);
  }

  return server;
}
