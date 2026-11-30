/**
 * The controller's transport, extracted so it can be hosted outside a Vite plugin.
 *
 * `createReactOumvController` used `server.ws` directly: fine for the Vite dev
 * server, impossible for the Angular CLI dev-server builder, which gets HTTP
 * middleware and an index.html transformer but no Vite plugin slot (no
 * `import.meta.hot`, no ws server to attach to). A channel is the whole surface
 * the controller needs — four `on` subscriptions and two `send` calls.
 */
export interface BridgeChannel {
  /** Subscribes to a browser → server event (the controller's response channels). */
  on(event: string, handler: (data: any) => void): void;
  /** Sends a server → browser command. */
  send(event: string, data: unknown): void;
}

interface ViteWsLike {
  on(event: string, handler: (data: any) => void): void;
  send(event: string, data: unknown): void;
}

/** Adapts a Vite dev server's WebSocket hub (the default, unchanged behaviour). */
export function serverWsChannel(server: { ws: ViteWsLike }): BridgeChannel {
  return {
    on: (event, handler) => server.ws.on(event, handler),
    send: (event, data) => server.ws.send(event, data),
  };
}
