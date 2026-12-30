// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { createVueAdapter } from '../src/vue.js';
import { createReactAdapter } from '../src/react.js';

describe('adapter handshake semver and sessionId hardening', () => {
  it('vue adapter accepts 1.5.0 and rejects unsupported or malformed versions', async () => {
    const vue = createVueAdapter();
    const ok = await vue.handshake({ protocolVersion: '1.5.0' });
    expect(ok.protocolVersion).toBe('1.5.0');
    expect(ok.sessionId).toMatch(/^sess-[0-9a-f]{16}$/);

    for (const bad of ['1.6.0', '1.2', '1.-1.0', '2.0.0', 'abc']) {
      await expect(vue.handshake({ protocolVersion: bad }), bad).rejects.toMatchObject({ code: -32006 });
    }
  });

  it('react adapter validates exact semver and uses crypto random sessionId', async () => {
    const react = createReactAdapter();
    const ok = await react.handshake({ protocolVersion: '1.5.0' });
    expect(ok.protocolVersion).toBe('1.5.0');
    expect(ok.sessionId).toMatch(/^sess-react-[0-9a-f]{16}$/);

    for (const bad of ['1.6.0', '1.2', '1.-1.0', '2.0.0', 'abc']) {
      await expect(react.handshake({ protocolVersion: bad }), bad).rejects.toMatchObject({ code: -32006 });
    }
  });
});
