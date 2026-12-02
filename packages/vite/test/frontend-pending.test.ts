// @vitest-environment node
/**
 * Frontend pending items: Vite major diagnostics and the one-commit-late React
 * snapshot. An observe must ask the page for a fresh tree instead of serving
 * the last debounced broadcast.
 */
import { describe, expect, it } from 'vitest';
import {
  createFreshSnapshotRequester,
  viteMajorOf,
  viteMajorSupported,
  warnUnsupportedVite,
} from '../src/plugin.js';

describe('Vite major diagnostics', () => {
  it('parses and bounds the supported range', () => {
    expect(viteMajorOf('6.4.6')).toBe(6);
    expect(viteMajorOf('7.1.0-beta.1')).toBe(7);
    expect(viteMajorOf('nonsense')).toBe(0);
    expect(viteMajorSupported('5.4.0')).toBe(true);
    expect(viteMajorSupported('6.0.0')).toBe(true);
    expect(viteMajorSupported('4.5.0')).toBe(false);
    expect(viteMajorSupported('7.0.0')).toBe(false);
  });

  it('warns through the Vite logger for an untested major', () => {
    const warnings: string[] = [];
    expect(warnUnsupportedVite('7.0.0', { logger: { warn: (m) => warnings.push(m) } })).toBe(true);
    expect(warnings[0]).toContain('outside the tested range');
    expect(warnUnsupportedVite('6.4.6', { logger: { warn: (m) => warnings.push(m) } })).toBe(false);
    expect(warnings).toHaveLength(1);
  });
});

describe('snapshot freshness', () => {
  it('asks the page for a fresh snapshot and targets the tab that answered last', async () => {
    const handlers = new Map<string, (data: any) => void>();
    const sent: any[] = [];
    const ws = {
      on: (event: string, handler: (data: any) => void) => handlers.set(event, handler),
      send: (message: any) => {
        sent.push(message);
        if (message.event === 'agent-dom:observe') {
          const answer = handlers.get('agent-dom:observe-res');
          if (answer) {
            setImmediate(() => answer({ requestId: message.data.requestId, snapshot: 'view: after-commit' }));
          }
        }
      },
    };
    const request = createFreshSnapshotRequester(
      { ws },
      () => 'view: before-commit',
      () => true,
      () => 'tab-9',
    );

    await expect(request()).resolves.toBe('view: after-commit');
    const command = sent.find((message) => message.event === 'agent-dom:observe');
    expect(command).toBeTruthy();
    expect(command.data.kind).toBe('observe');
    expect(command.data.tabId).toBe('tab-9');
  });

  it('falls back to the cached snapshot when no page has emitted yet', async () => {
    const request = createFreshSnapshotRequester(
      { ws: { on() {}, send() {} } },
      () => 'view: cached',
      () => false,
      () => undefined,
    );
    await expect(request()).resolves.toBe('view: cached');
  });
});
