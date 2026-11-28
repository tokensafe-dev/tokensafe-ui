/**
 * Next.js App Router browser bridge (client components).
 *
 * `instrumentation-client.ts` loads `NEXT_BRIDGE_CLIENT_PATH` in development;
 * the Bridge Route Handler from `tokensafe-backend-node/next` serves it. The
 * generator lives in the shared bridge core, so the Next transport and the Vite
 * transport cannot drift apart.
 */
export {
  getNextReactBridgeClientCode,
  NEXT_BRIDGE_CLIENT_PATH,
  NEXT_BRIDGE_ENDPOINT,
  type NextBridgeClientOptions,
} from '@tokensafe-ui/vite';
