import type { ViteDevServer } from 'vite';
import { createReactOumvController, SOLID_RUNTIME_PROFILE } from './react-rpc.js';

export interface SolidRpcOptions {
  rootDir: string;
  sessionToken?: string;
  server?: ViteDevServer;
  /** §8.5: register only the read methods; mutating methods answer -32601. */
  readOnly?: boolean;
}

/**
 * Solid OUMV controller.
 *
 * The JSON-RPC surface is framework-neutral (observe L0–L4, understand,
 * getSource, applyEdit/previewEdit/index/cancel, verify, sessions), so Solid
 * reuses the frontend controller with its own runtime identity: handshake
 * `runtimeInfo.name = "solid"`, `oumv:solid-*` bridge events, and
 * `tokensafe-ui-solid-vite` evidence. The only Solid-specific code is the
 * owner-graph collector in `solid-bridge.ts`.
 */
export function createSolidOumvController(options: SolidRpcOptions) {
  return createReactOumvController({
    ...options,
    profile: SOLID_RUNTIME_PROFILE,
  });
}
