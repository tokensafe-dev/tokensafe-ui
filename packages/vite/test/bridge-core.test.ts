import { describe, expect, it } from 'vitest';
import { NEXT_BRIDGE_ENDPOINT } from '../src/bridge-core.js';
import { getReactBridgeClientCode } from '../src/react-bridge.js';
import { getVueBridgeClientCode } from '../src/vue-bridge.js';
import { getNextReactBridgeClientCode, NEXT_BRIDGE_CLIENT_PATH } from '../src/next-bridge.js';

const SHARED_MARKERS = [
  'collectInteractiveSurface',
  'surfaceDiff',
  'scheduleSnapshot',
  'registerContract',
  'pushTrace',
  'requestAnimationFrame',
  'collectVerifyTelemetry',
  'browserTelemetry',
];

describe('shared bridge core', () => {
  it('keeps the Vite React bridge on the HMR transport with the same event namespace', () => {
    const code = getReactBridgeClientCode();
    expect(code).toContain('__OUMV_REACT_BRIDGE_INSTALLED__');
    expect(code).toContain('__OUMV_REACT__');
    expect(code).toContain('import.meta.hot');
    expect(code).toContain('oumv:react');
    expect(code).toContain('findNearestComponentName');
    expect(code).toContain('__reactContainer$');
    expect(code).not.toContain('EventSource');
    for (const marker of SHARED_MARKERS) expect(code).toContain(marker);
  });

  it('keeps the Vite Vue bridge on the HMR transport with the Vue collector', () => {
    const code = getVueBridgeClientCode();
    expect(code).toContain('__OUMV_VUE_BRIDGE_INSTALLED__');
    expect(code).toContain('__OUMV_VUE__');
    expect(code).toContain('import.meta.hot');
    expect(code).toContain('oumv:vue');
    expect(code).toContain('__vue_app__');
    expect(code).toContain('getComponentState');
    expect(code).not.toContain('EventSource');
    for (const marker of SHARED_MARKERS) expect(code).toContain(marker);
  });

  it('generates a Next client that needs no HMR and parses as plain JavaScript', () => {
    const code = getNextReactBridgeClientCode();
    expect(code).toContain('__OUMV_REACT_BRIDGE_INSTALLED__');
    expect(code).toContain(NEXT_BRIDGE_ENDPOINT);
    expect(code).toContain('EventSource');
    expect(code).toContain("addEventListener('command'");
    expect(code).toContain('register');
    expect(code).not.toContain('import.meta');
    for (const marker of SHARED_MARKERS) expect(code).toContain(marker);
    // The instrumentation client is executed outside a module graph, so the
    // generated body must be valid plain script.
    expect(() => new Function(code)).not.toThrow();
  });

  it('serves the Next client from the bridge route itself', () => {
    expect(NEXT_BRIDGE_CLIENT_PATH).toBe(NEXT_BRIDGE_ENDPOINT + '?client=1');
  });
});
