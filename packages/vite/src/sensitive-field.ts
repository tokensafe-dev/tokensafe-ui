/**
 * A DOM field whose value must never reach the agent (snapshot, L1 and traces).
 *
 * Kept in its own module so the bridge generator can inline the exact function
 * with `toString()` and unit tests exercise the same implementation the page
 * actually runs.
 */
export function isSensitiveField(el: any): boolean {
  if (!el || !el.tagName) return false;
  const tag = String(el.tagName).toLowerCase();
  if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return false;
  if (String(el.type || '').toLowerCase() === 'password') return true;
  const autocomplete = String(el.getAttribute('autocomplete') || '').toLowerCase();
  if (/\b(cc-[a-z0-9-]+|new-password|current-password)\b/.test(autocomplete)) return true;
  const name = (String(el.getAttribute('name') || '') + ' ' + String(el.id || '')).toLowerCase();
  return /password|passwd|secret|token|cvv|cvc|card|ssn|api[_-]?key|pin|passcode|otp|totp|mfa|csrf|credential|private[_-]?key|access[_-]?key|client[_-]?secret/.test(name);
}
