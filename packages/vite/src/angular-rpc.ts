import type { ViteDevServer } from 'vite';
import type { BridgeChannel } from './channel.js';
import { createReactOumvController, ANGULAR_RUNTIME_PROFILE } from './react-rpc.js';

export interface AngularRpcOptions {
  rootDir: string;
  sessionToken?: string;
  server?: ViteDevServer;
  /**
   * Transport the controller dispatches over. The Vite plugin lets the
   * controller derive a WS channel from `server`; the Angular CLI builder has no
   * Vite server to attach to and supplies its own HTTP channel instead.
   */
  channel?: BridgeChannel;
  /** §8.5: register only the read methods; mutating methods answer -32601. */
  readOnly?: boolean;
}

/**
 * Angular OUMV controller.
 *
 * The JSON-RPC surface is framework-neutral (observe L0–L4, understand,
 * getSource, applyEdit/previewEdit/index/cancel, verify, sessions), so Angular
 * reuses the frontend controller with its own runtime identity: handshake
 * `runtimeInfo.name = "angular"`, `oumv:angular-*` bridge events, and
 * `tokensafe-ui-angular-vite` evidence. The Angular-specific code is the
 * `window.ng` discovery collector in `angular-bridge.ts` plus the `@Component`
 * scanner in `angular-scan.ts` that supplies file/class ranges.
 */
export function createAngularOumvController(options: AngularRpcOptions) {
  return createReactOumvController({
    ...options,
    profile: ANGULAR_RUNTIME_PROFILE,
  });
}
