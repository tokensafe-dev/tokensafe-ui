import { PathJailError, isSensitivePath, realpathSegments, resolveWorkspacePath } from './oumv-contract.js';

export { isSensitivePath, realpathSegments, resolveWorkspacePath, PathJailError };

/**
 * Workspace Boundary Guard with Canonical Symlink Resolution.
 * Ensures all file operations remain strictly confined within the project workspace,
 * blocking directory traversal and symlink escapes (including non-existent targets).
 */
export function validateWorkspacePath(inputPath: string, projectRoot: string): string {
  return resolveWorkspacePath(inputPath, projectRoot);
}

/**
 * Secret Leak Interceptor.
 * Prevents writing files containing unmasked credentials or private keys.
 */
export function checkSecretLeak(content: string): { hasLeak: boolean; reason?: string } {
  // Check for private key headers
  if (/BEGIN (?:RSA |OPENSSH |EC |PGP |DSA )?PRIVATE KEY/.test(content)) {
    return {
      hasLeak: true,
      reason: 'Hardcoded private key detected in source payload',
    };
  }

  // Check for common API token prefixes
  const secretPatterns = [
    /ghp_[a-zA-Z0-9]{36}/,          // GitHub personal access token
    /gho_[a-zA-Z0-9]{36}/,          // GitHub OAuth token
    /ghu_[a-zA-Z0-9]{36}/,          // GitHub user-to-server token
    /ghs_[a-zA-Z0-9]{36}/,          // GitHub server-to-server token
    /github_pat_[a-zA-Z0-9_]{22,}/, // GitHub fine-grained personal access token
    /glpat-[a-zA-Z0-9_-]{20,}/,     // GitLab personal access token
    /AKIA[0-9A-Z]{16}/,             // AWS access key ID
    /sk_live_[0-9a-zA-Z]{24,}/,     // Stripe live secret key
    /sk_test_[0-9a-zA-Z]{24,}/,     // Stripe test secret key
    /sk-[a-zA-Z0-9]{32,}/,          // OpenAI / API secret keys
    /xox[baprs]-[0-9a-zA-Z]{10,}/,  // Slack tokens
    /AIza[0-9A-Za-z-_]{35}/,        // Google API keys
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
