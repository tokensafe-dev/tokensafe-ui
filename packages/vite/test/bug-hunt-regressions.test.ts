import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createReactOumvController,
  getReactBridgeClientCode,
  isSensitivePath,
  resolveWorkspacePath,
} from '../src/index.js';

const sha = (s: string) => 'sha256:' + crypto.createHash('sha256').update(s, 'utf-8').digest('hex');

describe('bug hunt regressions', () => {
  it('blocks *.env suffix variants while allowing templates', () => {
    expect(isSensitivePath('config/prod.env')).toBe(true);
    expect(isSensitivePath('staging.env')).toBe(true);
    expect(isSensitivePath('prod.env.example')).toBe(false);
    expect(isSensitivePath('.env.template')).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-fe-sens-'));
    try {
      fs.mkdirSync(path.join(tmp, 'config'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'config/prod.env'), 'SECRET=1\n');
      expect(() => resolveWorkspacePath('config/prod.env', tmp)).toThrow(/credential/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves UTF-8 BOM and CRLF across applyEdit mode=patch', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-fe-bom-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      const file = path.join(tmp, 'src/bom.ts');
      const initial = '\uFEFFexport function hello() {\r\n  return 1;\r\n}\r\n';
      fs.writeFileSync(file, initial, 'utf-8');

      const ctrl = createReactOumvController({ rootDir: tmp });
      const hs = await ctrl.handleRpcPayload({
        jsonrpc: '2.0',
        id: 1,
        method: 'oumv/handshake',
        params: { protocolVersion: '1.11.0', clientInfo: { name: 'test', version: '1.0' } },
      });
      const sessionId = (hs.body as any).result.sessionId;
      const edit = await ctrl.handleRpcPayload({
        jsonrpc: '2.0',
        id: 2,
        method: 'oumv/applyEdit',
        params: {
          sessionId,
          filePath: 'src/bom.ts',
          mode: 'patch',
          expectedVersion: sha(initial),
          hunks: [{ target: '  return 1;', replacement: '  return 2;' }],
        },
      });
      expect((edit.body as any).error).toBeUndefined();
      const after = fs.readFileSync(file, 'utf-8');
      expect(after.startsWith('\uFEFF')).toBe(true);
      expect(after.includes('\r\n')).toBe(true);
      expect(after.includes('return 2;')).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves caller-supplied XHR traceparent and uses Web Crypto in bridge code', () => {
    const code = getReactBridgeClientCode();
    expect(code).toContain('getRandomValues');
    expect(code).toContain('XMLHttpRequest.prototype.setRequestHeader');
    expect(code).toContain('meta.traceparent ||');
  });
});
