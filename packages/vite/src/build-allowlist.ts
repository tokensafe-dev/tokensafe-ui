import fs from 'node:fs';
import path from 'node:path';

/**
 * §14.3 build allowlist shared by the browser runtimes.
 *
 * A client-supplied `oumv/build` command runs only when the host allowlists it;
 * otherwise the runtime answers -32003 `build_command_not_allowed`. Inert
 * `true`/`false` are always allowed because the conformance suite uses them.
 */
const DEFAULT_BUILD_ALLOWLIST = ['true', 'false'];

export function buildAllowlist(rootDir: string): string[] {
  const entries = [...DEFAULT_BUILD_ALLOWLIST];
  entries.push(...String(process.env.TOKENSAFE_OUMV_BUILD_ALLOWLIST ?? '').split(','));
  try {
    const raw = fs.readFileSync(path.join(rootDir, '.tokensafe', 'oumv.json'), 'utf-8');
    const policy = JSON.parse(raw) as { build?: { allowlist?: unknown } };
    if (Array.isArray(policy?.build?.allowlist)) {
      entries.push(...policy.build.allowlist.map((entry) => String(entry)));
    }
  } catch {
    // No policy file (or an unreadable one): only the baseline and env entries apply.
  }
  return [...new Set(entries.map((entry) => entry.trim()).filter(Boolean))];
}

export function buildCommandAllowed(rootDir: string, command: string): boolean {
  return buildAllowlist(rootDir).includes(String(command ?? '').trim());
}

export interface ProjectBuildCommand {
  command: string;
  source: 'policy' | 'project';
}

function shellJoin(argv: string[]): string {
  return argv
    .map((arg) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`))
    .join(' ');
}

function packageManager(rootDir: string): string {
  for (const [marker, manager] of [
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
  ] as const) {
    if (fs.existsSync(path.join(rootDir, marker))) return manager;
  }
  return 'npm';
}

/**
 * §14.3 default when the caller passes no command: what THIS project declared.
 *
 * Policy `commands.build` wins; otherwise `package.json` `scripts.build` is run
 * through the lockfile's package manager, so `tsc -b && vite build` keeps its
 * type-check. Nothing is invented: no script means `null` and an honest skip.
 */
export function projectBuildCommand(rootDir: string): ProjectBuildCommand | null {
  try {
    const raw = fs.readFileSync(path.join(rootDir, '.tokensafe', 'oumv.json'), 'utf-8');
    const policy = JSON.parse(raw) as {
      commands?: { build?: unknown };
      build?: { command?: unknown };
    };
    const declared = policy?.commands?.build ?? policy?.build?.command;
    if (Array.isArray(declared)) {
      const argv = declared.map(String).filter((item) => item.trim());
      if (argv.length) return { command: shellJoin(argv), source: 'policy' };
    }
    if (typeof declared === 'string' && declared.trim()) {
      return { command: declared.trim(), source: 'policy' };
    }
  } catch {
    // No policy file: fall through to the project's package.json.
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8')) as {
      scripts?: Record<string, unknown>;
    };
    const script = pkg?.scripts?.build;
    if (typeof script === 'string' && script.trim()) {
      return { command: shellJoin([packageManager(rootDir), 'run', 'build']), source: 'project' };
    }
  } catch {
    // No package.json: nothing declared.
  }
  return null;
}
