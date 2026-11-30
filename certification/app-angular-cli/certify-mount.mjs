#!/usr/bin/env node
/**
 * Certifies the TokenSafe mount on a real `ng serve`.
 *
 * What this proves (and what it does not):
 *   - the builder is loaded by the Angular CLI through `architect.serve.builder`;
 *   - the dev server's `indexHtmlTransformer` injected the bridge module head-prepend;
 *   - the module is served by our middleware;
 *   - `oumv/handshake` is answered by the controller hosted on HTTP, advertising the
 *     frontend capabilities (protocol version, runtimeInfo, surfaceDiff/ephemeralDispatch).
 *
 * It does NOT prove a live browser path (`verify.surfaceDiff` needs a tab answering the
 * SSE command): that is the browser certification run, which needs headless Chrome.
 *
 * Usage: node certify-mount.mjs [--port 4300]
 * Requires Node >= 24.15 (the Angular CLI refuses older majors).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const port = Number(process.argv[process.argv.indexOf('--port') + 1]) || 4300;
const base = `http://localhost:${port}`;
const appRoot = path.dirname(new URL(import.meta.url).pathname);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(url, timeoutMs = 120000) {
  const started = Date.now();
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(1000);
  }
  throw new Error(`${url} did not answer within ${timeoutMs}ms (${lastError})`);
}

const child = spawn('npx', ['ng', 'serve', '--port', String(port)], {
  cwd: appRoot,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: process.env,
});
let serverLog = '';
child.stdout.on('data', (chunk) => (serverLog += chunk.toString()));
child.stderr.on('data', (chunk) => (serverLog += chunk.toString()));

const failures = [];
const check = (label, condition, detail = '') => {
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
};

try {
  console.log(`Starting ng serve on ${base} …`);
  const index = await waitFor(`${base}/`);
  const html = await index.text();
  check('index.html carries the bridge module', html.includes('src="/@oumv/angular-bridge.js"'));
  check(
    'the bridge module is injected head-prepend',
    /<script type="module" src="\/@oumv\/angular-bridge\.js"><\/script><\/head>/.test(html)
  );

  const script = await fetch(`${base}/@oumv/angular-bridge.js`);
  const scriptBody = await script.text();
  check('the bridge module is served', script.ok);
  check('the module speaks the HTTP transport', scriptBody.includes('EventSource') && scriptBody.includes('/__oumv/rpc'));

  const handshake = await fetch(`${base}/__oumv/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'oumv/handshake', params: {} }),
  });
  const payload = await handshake.json();
  const result = payload.result || {};
  check('the handshake is answered by the hosted controller', handshake.ok && Boolean(result.protocolVersion));
  check('runtimeInfo names Angular', String(result.runtimeInfo?.framework || '').toLowerCase().includes('angular'));
  check('the frontend capabilities are advertised', Boolean(result.capabilities?.mutate?.ephemeralDispatch) && Boolean(result.capabilities?.verify?.surfaceDiff));
  check('observe advertises L0-L4', Array.isArray(result.capabilities?.observe?.levels) && result.capabilities.observe.levels.length === 5);
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
  console.log(`  ✗ mount failed — ${error instanceof Error ? error.message : error}`);
} finally {
  child.kill('SIGTERM');
  await sleep(500);
  if (!child.killed) child.kill('SIGKILL');
}

if (failures.length) {
  console.log(`\nng serve log tail:\n${serverLog.split('\n').slice(-15).join('\n')}`);
  console.error(`\n❌ Angular CLI mount certification failed (${failures.length} check(s))`);
  process.exit(1);
}
console.log('\n✅ Angular CLI mount certified: builder, index.html transformer, HTTP bridge and handshake');
