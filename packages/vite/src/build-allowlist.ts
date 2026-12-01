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
