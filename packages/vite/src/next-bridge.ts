import { buildBridgeClientCode, NEXT_BRIDGE_ENDPOINT } from './bridge-core.js';
import { REACT_COLLECTOR } from './react-bridge.js';

/**
 * Public URL the Next.js Bridge Route Handler serves the browser module on.
 * `instrumentation-client.ts` loads exactly this URL in development.
 */
export const NEXT_BRIDGE_CLIENT_PATH = NEXT_BRIDGE_ENDPOINT + '?client=1';

export interface NextBridgeClientOptions {
  /** Override when the Bridge Route Handler is mounted elsewhere. */
  endpoint?: string;
}

/**
 * Generates the browser module for Next.js App Router client components.
 *
 * Same snapshot / surface / trace / verify body as the Vite React bridge, but
 * the transport is the app's own HTTP surface: it registers for a short-lived
 * session token, receives commands over an `EventSource`, and posts snapshots,
 * traces and results back to the same Route Handler. It never touches
 * `import.meta.hot`, so it works in any bundled Next client.
 */
export function getNextReactBridgeClientCode(options: NextBridgeClientOptions = {}): string {
  return buildBridgeClientCode({
    framework: 'react',
    globalName: '__OUMV_REACT__',
    installFlag: '__OUMV_REACT_BRIDGE_INSTALLED__',
    eventPrefix: 'oumv:next',
    rootExpression: "document.getElementById('root') || document.getElementById('__next') || document.body",
    collectComponents: REACT_COLLECTOR,
    surfaceComponentExpression: 'findNearestComponentName(el)',
    transport: 'next',
    endpoint: options.endpoint,
  });
}
