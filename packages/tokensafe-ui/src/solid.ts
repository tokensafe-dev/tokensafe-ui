/**
 * Solid + Vite OUMV adapter.
 *
 * `tokensafeSolid()` is the one-line plugin; `createSolidOumvController` is the
 * server-side JSON-RPC controller (same surface as React/Vue); the bridge
 * generator is exported for the certification harness and custom dev servers.
 */
export {
  tokensafeSolid,
  createSolidOumvController,
  getSolidBridgeClientCode,
  SOLID_BRIDGE_PUBLIC_PATH,
  SOLID_BRIDGE_VIRTUAL_ID,
  SOLID_RUNTIME_PROFILE,
  type SolidRpcOptions,
  type FrontendRuntimeProfile,
} from '@tokensafe-ui/vite';
