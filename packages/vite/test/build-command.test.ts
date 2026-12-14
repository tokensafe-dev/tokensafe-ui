import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectBuildCommand } from '../src/build-allowlist.js';

describe('§14.3 project-declared build command', () => {
  let root = '';

  const prevAllowRepo = process.env.TOKENSAFE_OUMV_ALLOW_REPO_BUILD;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-build-command-'));
    delete process.env.TOKENSAFE_OUMV_ALLOW_REPO_BUILD;
  });

  afterEach(() => {
    if (prevAllowRepo === undefined) delete process.env.TOKENSAFE_OUMV_ALLOW_REPO_BUILD;
    else process.env.TOKENSAFE_OUMV_ALLOW_REPO_BUILD = prevAllowRepo;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('runs the declared package.json script through the lockfile manager', () => {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { build: 'tsc -b && vite build' } }));
    fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), '');
    expect(projectBuildCommand(root)).toEqual({ command: 'pnpm run build', source: 'project' });
  });

  it('ignores in-repo .tokensafe/oumv.json unless opted in', () => {
    fs.mkdirSync(path.join(root, '.tokensafe'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.tokensafe', 'oumv.json'),
      JSON.stringify({ commands: { build: ['echo', 'policy-build'] } })
    );
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { build: 'vite build' } }));
    expect(projectBuildCommand(root)).toEqual({ command: 'npm run build', source: 'project' });
  });

  it('lets the workspace policy win when explicitly opted in', () => {
    process.env.TOKENSAFE_OUMV_ALLOW_REPO_BUILD = '1';
    fs.mkdirSync(path.join(root, '.tokensafe'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.tokensafe', 'oumv.json'),
      JSON.stringify({ commands: { build: ['echo', 'policy-build'] } })
    );
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { build: 'vite build' } }));
    expect(projectBuildCommand(root)).toEqual({ command: 'echo policy-build', source: 'policy' });
  });

  it('accepts the legacy build.command string when explicitly opted in', () => {
    process.env.TOKENSAFE_OUMV_ALLOW_REPO_BUILD = '1';
    fs.mkdirSync(path.join(root, '.tokensafe'), { recursive: true });
    fs.writeFileSync(path.join(root, '.tokensafe', 'oumv.json'), JSON.stringify({ build: { command: 'make build' } }));
    expect(projectBuildCommand(root)).toEqual({ command: 'make build', source: 'policy' });
  });

  it('declares nothing when the project has no build script', () => {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    expect(projectBuildCommand(root)).toBeNull();
  });
});
