import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { validateWorkspacePath, checkSecretLeak } from '../src/index.js';

describe('MCP Security Guard', () => {
  const root = '/Users/test/project';

  it('allows paths strictly within project root', () => {
    const valid = validateWorkspacePath('src/App.tsx', root);
    expect(valid).toBe('/Users/test/project/src/App.tsx');
  });

  it('blocks path traversal attacks (escapes workspace)', () => {
    expect(() => {
      validateWorkspacePath('../../etc/shadow', root);
    }).toThrow('SECURITY_VIOLATION: path traversal blocked');
  });

  it('blocks sibling directory traversal with prefix match (/project-evil vs /project)', () => {
    expect(() => {
      validateWorkspacePath('/Users/test/project-evil/file.ts', root);
    }).toThrow('SECURITY_VIOLATION: path traversal blocked');

    expect(() => {
      validateWorkspacePath('../project-sibling/file.ts', root);
    }).toThrow('SECURITY_VIOLATION: path traversal blocked');
  });

  it('refuses credential files even inside the workspace (§12)', () => {
    for (const name of ['.env', '.env.local', '.git/config', 'id_rsa', 'id_ed25519', '.npmrc', '.pypirc', 'credentials.json', 'secrets.yaml']) {
      expect(() => validateWorkspacePath(name, root), name).toThrow(/access to (?:a credential file|VCS internals) is blocked/);
    }
  });

  it('detects and intercepts hardcoded private keys', () => {
    const code = ['const key = "', '-----BEGIN PRIVATE KEY-----', '\\nMII...'].join('');
    const check = checkSecretLeak(code);
    expect(check.hasLeak).toBe(true);
    expect(check.reason).toContain('private key detected');
  });

  it('detects and intercepts unmasked API tokens', () => {
    const prefix = 'ghp_';
    const fakeToken = prefix + '1234567890abcdef1234567890abcdef1234';
    const code = `const token = "${fakeToken}";`;
    const check = checkSecretLeak(code);
    expect(check.hasLeak).toBe(true);
    expect(check.reason).toContain('secret or API token');
  });

  it('passes clean source code', () => {
    const code = `export const UserCard = defineComponent({ id: 'user-card' });`;
    const check = checkSecretLeak(code);
    expect(check.hasLeak).toBe(false);
  });

  it('blocks symlink escapes even when target path does not yet exist', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tokensafe-mcp-sym-'));
    const ws = path.join(tmp, 'workspace');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(ws, 'escape-link'), 'dir');
    try {
      expect(() => validateWorkspacePath('escape-link/new-subdir/evil.ts', ws)).toThrow(
        'SECURITY_VIOLATION: path traversal blocked',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
