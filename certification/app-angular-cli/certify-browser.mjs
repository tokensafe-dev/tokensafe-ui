#!/usr/bin/env node
/**
 * Certifies the Angular CLI adapter in a real browser.
 *
 * Same app and the same fixture markers as the Vite/Angular certificate, but the
 * dev server is `ng serve` through `tokensafe-ui:dev-server` (the builder
 * registered by `tokensafe-ui/builders.json`):
 * the mount is the builder's index.html transformer plus its HTTP middleware,
 * and the RPC controller is hosted on the SSE channel rather than on Vite's HMR
 * socket. A real headless Chrome tab answers the dispatched commands, which is
 * what makes `mutate.ephemeralDispatch` / `verify.surfaceDiff` provable.
 *
 * STATUS (2026-11-30): this run does not pass yet, and the failure is a finding,
 * not a flake. `ng serve` does not publish the `window.ng` debug API (verified on
 * Angular 22.3: `window.ng` is undefined while the root element carries
 * `__ngContext__`), so the Angular collector cannot resolve components by class
 * and the fixture cases that need `l2Target`/`l3Target` fail. The harness is kept
 * so the gap is executable: either the collector grows an `__ngContext__` fallback
 * or the builder finds a supported way to enable the debug API.
 *
 *   node certification/app-angular-cli/certify-browser.mjs \
 *     --certify ../agent-oumv/packages/conformance/dist/cli/certify.js \
 *     --report certification/angular-cli-browser.json
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index > -1 ? process.argv[index + 1] : fallback;
};

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const root = fs.realpathSync(path.resolve(arg('--root', path.join(repoRoot, 'certification', 'app-angular-cli'))));
const reportPath = path.resolve(arg('--report', path.join(repoRoot, 'certification/angular-cli-browser.json')));
const certifyPath = path.resolve(arg('--certify', path.join(repoRoot, '..', 'agent-oumv/packages/conformance/dist/cli/certify.js')));
const fixturesPath = path.resolve(arg('--fixtures', path.join(repoRoot, '..', 'agent-oumv/fixtures/conformance-cases.json')));
const oumvRepo = path.resolve(path.dirname(path.dirname(fixturesPath)));
const seedScript = path.join(oumvRepo, 'scripts', 'seed-descriptor.mjs');
const port = Number(arg('--port', '4301'));
const browserChannel = arg('--channel', 'chrome');
const nodeBin = arg('--node-bin', process.env.OUMV_CERT_NODE_BIN || path.dirname(process.execPath));

// §9.2: the certificate reads the registry this run writes; keep it out of the
// developer's real ~/.tokensafe.
process.env.TOKENSAFE_HOME =
  process.env.TOKENSAFE_CERT_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-cli-descriptor-'));

// §12: the path-jail case needs a symlink inside the workspace that resolves out.
const outsideTarget = path.join(path.dirname(root), 'oumv_conformance_outside.txt');
const insideLink = path.join(root, '__oumv_conformance_symlink.txt');
fs.writeFileSync(outsideTarget, 'SECRET\n');
try { fs.unlinkSync(insideLink); } catch {}
fs.symlinkSync('../oumv_conformance_outside.txt', insideLink);
process.on('exit', () => {
  try { fs.unlinkSync(insideLink); } catch {}
  try { fs.unlinkSync(outsideTarget); } catch {}
  try { fs.unlinkSync(path.join(root, '__oumv_conformance_bom_crlf.txt')); } catch {}
});

const run = (command, args, options = {}) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.on('exit', (code) => resolve(code ?? 1));
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForServer(timeoutMs = 180_000) {
  const started = Date.now();
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`http://localhost:${port}/`);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(1000);
  }
  throw new Error(`ng serve did not answer on port ${port} within ${timeoutMs}ms (${lastError})`);
}

if (fs.existsSync(seedScript)) {
  const seedCode = await run(process.execPath, [
    seedScript,
    '--workspace', root,
    '--profile', 'backend',
    '--name', 'conformance-backend',
    '--home', process.env.TOKENSAFE_HOME,
  ]);
  if (seedCode !== 0) {
    console.error('failed to seed the discovery registry');
    process.exit(2);
  }
}

// Angular 22 refuses Node < 24.15: pin the interpreter explicitly so a developer's
// default Node does not decide whether the certificate can run.
const requestLog = path.join(os.tmpdir(), `oumv-builder-requests-${process.pid}.log`);
process.env.TOKENSAFE_BUILDER_LOG = requestLog;
fs.writeFileSync(requestLog, '');
const server = spawn('node', [path.join(root, 'node_modules', '@angular', 'cli', 'bin', 'ng.js'), 'serve', '--port', String(port), '--host', '127.0.0.1'], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PATH: `${nodeBin}${path.delimiter}${process.env.PATH || ''}` },
});
let serverLog = '';
server.stdout.on('data', (chunk) => (serverLog += chunk.toString()));
server.stderr.on('data', (chunk) => (serverLog += chunk.toString()));

const baseUrl = `http://localhost:${port}`;
const browser = await chromium.launch({ channel: browserChannel, headless: true });
let exitCode = 1;
try {
  await waitForServer();
  console.log(`▸ ng serve (TokenSafe builder): ${baseUrl}`);

  const page = await browser.newPage();
  page.on('pageerror', (error) => console.log(`  [browser] ${error.message}`));
  await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean(window.__OUMV_ANGULAR_BRIDGE_INSTALLED__), { timeout: 20_000 });
  await page.waitForFunction(
    () => {
      const probe = document.querySelector('[data-agent-id="probe-btn"]');
      return Boolean(probe) && Boolean(window.ng && typeof window.ng.getOwningComponent === 'function');
    },
    { timeout: 90_000 }
  );
  await page.waitForTimeout(750);

  const sha = (text) => 'sha256:' + crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
  const symbolBefore = 'export function probe(value) {\n  return 41;\n}\n';
  const symbolAfter = 'export function probe(value) {\n  return 42;\n}\n';
  const deleteSource = 'export const deleteMe = true;\n';
  const renameSource = 'export const renameMe = true;\n';
  const editContent = 'export const value = 42;\n';

  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/SymbolTarget.ts'), symbolBefore, 'utf-8');
  fs.writeFileSync(path.join(root, 'src/DeleteTarget.ts'), deleteSource, 'utf-8');
  fs.writeFileSync(path.join(root, 'src/RenameSource.ts'), renameSource, 'utf-8');
  fs.writeFileSync(path.join(root, 'src/EditTarget.ts'), editContent, 'utf-8');
  fs.rmSync(path.join(root, 'src/RenameTarget.ts'), { force: true });

  const markers = {
    fixtureFile: 'src/EditTarget.ts',
    missingFile: 'src/Missing.ts',
    editTarget: 'src/EditTarget.ts',
    newFile: 'src/Created_New.ts',
    editContent,
    editContentVersion: sha(editContent),
    patchReplacement: 'export const value = 43;\n',
    brokenContent: 'export function Broken( {\n',
    l2Target: 'AppComponent',
    l3Target: 'src/app.component.ts',
    verifyTarget: 'certificationProbe',
    symbolFile: 'src/SymbolTarget.ts',
    symbolName: 'probe',
    symbolReplacement: symbolAfter,
    symbolVersion: sha(symbolBefore),
    symbolFileContent: symbolAfter,
    deleteFile: 'src/DeleteTarget.ts',
    deleteVersion: sha(deleteSource),
    renameSource: 'src/RenameSource.ts',
    renameTarget: 'src/RenameTarget.ts',
    renameVersion: sha(renameSource),
    browserTarget: process.env.OUMV_CERT_BROWSER_TARGET || 'probe-btn',
    browserAction: 'click',
  };
  const markersFile = path.join(os.tmpdir(), `oumv-angular-cli-markers-${process.pid}.json`);
  fs.writeFileSync(markersFile, JSON.stringify(markers, null, 2));

  // §12: the builder enforces its session token by default. Read the token it
  // published to the local 0600 descriptor (never served over HTTP).
  const descriptorFile = path.join(
    process.env.TOKENSAFE_HOME,
    'runtimes',
    crypto.createHash('sha256').update(fs.realpathSync(root)).digest('hex').slice(0, 16) + '.json'
  );
  let sessionToken = '';
  try {
    sessionToken = JSON.parse(fs.readFileSync(descriptorFile, 'utf-8'))?.frontend?.sessionToken || '';
  } catch {}

  const createdFile = path.resolve(root, markers.newFile);
  const cleanCreated = () => {
    if (createdFile.startsWith(path.resolve(root) + path.sep)) fs.rmSync(createdFile, { force: true });
  };
  cleanCreated();
  fs.rmSync(reportPath, { force: true });

  const code = await run(process.execPath, [
    certifyPath,
    '--adapter', 'frontend/angular',
    '--framework', 'angular',
    '--profile', 'frontend',
    '--url', `${baseUrl}/__oumv/rpc`,
    ...(sessionToken ? ['--token', sessionToken] : []),
    '--fixtures', fixturesPath,
    '--markers', `@${markersFile}`,
    '--report', reportPath,
    '--min-level', '3',
    '--browser',
    '--discovery-workspace', root,
    '--discovery-home', process.env.TOKENSAFE_HOME,
    '--timeout', process.env.OUMV_CERT_TIMEOUT || '120000',
  ]);
  fs.rmSync(markersFile, { force: true });
  cleanCreated();
  // The conformance suite writes its fixture files; a leftover untyped
  // `SymbolTarget.ts` breaks the strict build on the next run (and Angular then
  // serves the cached last-good bundle, proving nothing).
  for (const leftover of ['src/SymbolTarget.ts', 'src/EditTarget.ts', 'src/DeleteTarget.ts', 'src/RenameSource.ts']) {
    fs.rmSync(path.join(root, leftover), { force: true });
  }

  if (fs.existsSync(reportPath)) {
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
    report.environment = {
      ...(report.environment || {}),
      transport: 'http',
      browser: `${browserChannel} (headless)`,
      devServer: 'ng serve via tokensafe-ui:dev-server',
      note: 'real browser tab connected to the ng serve builder: the bridge is injected by the index.html transformer, commands arrive over SSE and L4 traces come from the bridge',
    };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`\nlevel ${report.attainedLevel} · ${report.passed}/${report.total} · report: ${reportPath}`);
  }
  exitCode = code;
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : error}`);
  console.error(`\nng serve log tail:\n${serverLog.split('\n').slice(-20).join('\n')}`);
} finally {
  try {
    console.error(`\nbuilder request log:\n${fs.readFileSync(requestLog, 'utf-8').split('\n').slice(-40).join('\n')}`);
  } catch {}
  await browser.close();
  server.kill('SIGTERM');
  await sleep(500);
  if (!server.killed) server.kill('SIGKILL');
}
process.exit(exitCode);
