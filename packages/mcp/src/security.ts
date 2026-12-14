import fs from 'node:fs';
import path from 'node:path';

/**
 * The credential set every OUMV runtime refuses to read or write: a `.env`, a
 * private key or a registry credential is never agent-visible source, even
 * inside the workspace (spec §12).
 */
const SENSITIVE_FILE = /(^|[\\/])(\.env(\..*)?|id_rsa|id_ed25519|\.npmrc|\.pypirc|credentials\.json|secrets\.ya?ml)($|[\\/])|(^|[\\/])(\.git|\.tokensafe[\\/]keys)([\\/]|$)|\.(pem|key)$/i;

function realpathSegments(resolved: string, seen: Set<string> = new Set()): string {
  const root = path.parse(resolved).root;
  const segments = path.relative(root, resolved).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    const candidate = path.join(current, segments[i]);
    let info: fs.Stats | undefined;
    try {
      info = fs.lstatSync(candidate, { throwIfNoEntry: false });
    } catch {
      return candidate;
    }
    if (!info) {
      return path.join(candidate, ...segments.slice(i + 1));
    }
    if (!info.isSymbolicLink()) {
      current = candidate;
      continue;
    }
    try {
      current = fs.realpathSync(candidate);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
      if (seen.has(candidate)) {
        throw new Error(`Security Violation: Symlink loop blocked for '${resolved}'.`);
      }
      seen.add(candidate);
      const rawTarget = fs.readlinkSync(candidate);
      const target = path.isAbsolute(rawTarget)
        ? path.normalize(rawTarget)
        : path.resolve(path.dirname(candidate), rawTarget);
      current = realpathSegments(target, seen);
    }
  }
  return path.resolve(current);
}

/**
 * Workspace Boundary Guard with Canonical Symlink Resolution.
 * Ensures all file operations remain strictly confined within the project workspace,
 * blocking directory traversal and symlink escapes (including non-existent targets).
 */
export function validateWorkspacePath(inputPath: string, projectRoot: string): string {
  const canonicalRoot = realpathSegments(path.resolve(projectRoot));
  const rawTarget = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(canonicalRoot, inputPath);
  const resolvedTarget = realpathSegments(rawTarget);

  const rootWithSep = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  if (resolvedTarget !== canonicalRoot && !resolvedTarget.startsWith(rootWithSep)) {
    throw new Error(
      `Security Violation: Path traversal blocked. Target '${inputPath}' escapes workspace root '${projectRoot}'.`
    );
  }

  if (SENSITIVE_FILE.test(resolvedTarget)) {
    throw new Error(
      `SECURITY_VIOLATION: access to a credential file is blocked: '${inputPath}'.`
    );
  }

  return resolvedTarget;
}

/**
 * Secret Leak Interceptor.
 * Prevents writing files containing unmasked credentials or private keys.
 */
export function checkSecretLeak(content: string): { hasLeak: boolean; reason?: string } {
  // Check for private key headers
  if (content.includes('BEGIN PRIVATE KEY') || content.includes('BEGIN RSA PRIVATE KEY')) {
    return {
      hasLeak: true,
      reason: 'Hardcoded private key detected in source payload',
    };
  }

  // Check for common API token prefixes
  const secretPatterns = [
    /ghp_[a-zA-Z0-9]{36}/,        // GitHub personal access token
    /gho_[a-zA-Z0-9]{36}/,        // GitHub OAuth token
    /sk-[a-zA-Z0-9]{32,}/,        // OpenAI / API secret keys
    /xox[baprs]-[0-9a-zA-Z]{10,}/, // Slack tokens
    /AIza[0-9A-Za-z-_]{35}/,      // Google API keys
  ];

  for (const pattern of secretPatterns) {
    if (pattern.test(content)) {
      return {
        hasLeak: true,
        reason: `Potential secret or API token matching pattern '${pattern.source}' detected`,
      };
    }
  }

  return { hasLeak: false };
}
