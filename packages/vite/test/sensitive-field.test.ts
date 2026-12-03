import { describe, expect, it } from 'vitest';
import { isSensitiveField } from '../src/sensitive-field.js';

function field(attrs: Record<string, string | null>, extra: Record<string, unknown> = {}) {
  return {
    tagName: 'INPUT',
    type: 'text',
    id: '',
    getAttribute: (name: string) => attrs[name] ?? null,
    ...extra,
  };
}

describe('isSensitiveField (autocomplete cc-*, names, textarea/select)', () => {
  it('redacts password inputs and autocomplete hints', () => {
    expect(isSensitiveField(field({}, { type: 'password' }))).toBe(true);
    for (const hint of ['cc-number', 'cc-exp', 'cc-csc', 'new-password', 'current-password']) {
      expect(isSensitiveField(field({ autocomplete: hint })), hint).toBe(true);
    }
  });

  it('redacts sensitive names/ids on input, textarea and select', () => {
    expect(isSensitiveField(field({ name: 'card_number' }))).toBe(true);
    expect(isSensitiveField(field({}, { id: 'api_key' }))).toBe(true);
    expect(isSensitiveField(field({ name: 'user_token' }))).toBe(true);
    expect(isSensitiveField(field({ name: 'cvv' }))).toBe(true);
    expect(isSensitiveField(field({ name: 'secret' }, { tagName: 'TEXTAREA' }))).toBe(true);
    expect(isSensitiveField(field({ name: 'token' }, { tagName: 'SELECT' }))).toBe(true);
  });

  it('leaves ordinary fields alone', () => {
    expect(isSensitiveField(field({ name: 'email', autocomplete: 'email' }))).toBe(false);
    expect(isSensitiveField(field({ name: 'search' }))).toBe(false);
    expect(isSensitiveField(field({}, { tagName: 'DIV' }))).toBe(false);
    expect(isSensitiveField(null)).toBe(false);
  });
});
