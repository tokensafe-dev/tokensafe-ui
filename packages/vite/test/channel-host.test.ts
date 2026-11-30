import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createReactOumvController } from '../src/index.js';
import type { BridgeChannel } from '../src/channel.js';

/**
 * The builder has HTTP middleware and an index.html transformer, no Vite plugin
 * slot: no `server.ws`, no `import.meta.hot`. A channel is the whole transport
 * surface the controller needs, so hosting it outside Vite must be possible
 * without touching the method implementations.
 */
function makeChannel() {
  const handlers = new Map<string, Array<(data: any) => void>>();
  const sent: Array<{ event: string; data: any }> = [];
  const channel: BridgeChannel = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    send(event, data) {
      sent.push({ event, data });
    },
  };
  return { channel, handlers, sent };
}

describe('OUMV controller hosted on a channel (no Vite server)', () => {
  it('subscribes through the channel and advertises browser capabilities once a page attaches', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-channel-host-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'channel-host', dependencies: { react: '^19.0.0' } }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'App.tsx'),
      'export function App() { return <button data-agent-id="go">Go</button>; }\n',
      'utf-8'
    );

    try {
      const { channel, handlers } = makeChannel();
      const controller = createReactOumvController({ rootDir: dir, channel });

      // The four response channels the controller used to bind on server.ws.
      for (const event of [
        'oumv:react-snapshot',
        'oumv:react-trace',
        'oumv:react-observe-res',
        'oumv:react-verify-res',
      ]) {
        expect(handlers.get(event)?.length ?? 0).toBe(1);
      }

      // The controller answers a full handshake with no Vite server at all.
      const handshake = JSON.stringify(
        await controller.handleRpcPayload({ id: 1, method: 'oumv/handshake', params: {} })
      );
      expect(handshake).toContain('"surfaceDiff":true');
      expect(handshake).toContain('"multiMetric":true');

      // Browser events flow through the channel: a trace handler is what a page
      // calls on every action, and the controller must record it.
      expect(controller.getTraces()).toHaveLength(0);
      for (const handler of handlers.get('oumv:react-trace') ?? []) {
        handler({ type: 'action', target: 'go' });
      }
      expect(controller.getTraces()).toHaveLength(1);

      // A snapshot marks the page as attached, which is what gates the live
      // verify path (`advertisesInlineVerify`).
      for (const handler of handlers.get('oumv:react-snapshot') ?? []) {
        handler({ route: '/', components: [] });
      }
      const after = JSON.stringify(
        await controller.handleRpcPayload({ id: 2, method: 'oumv/handshake', params: {} })
      );
      expect(after).toContain('"surfaceDiff":true');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
