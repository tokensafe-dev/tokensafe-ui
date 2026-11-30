/**
 * `tokensafe-ui/angular-builder` — the Angular CLI (`ng serve`) adapter, shipped
 * inside the already-published `tokensafe-ui` package.
 *
 * Angular exposes no third-party Vite plugin slot, but its dev-server builder
 * accepts extensions. The adapter source lives in `packages/angular-builder`;
 * this entry re-exports it so the package that users install is the same one
 * that carries the bridge controller and the client code.
 */
export * from './angular-builder/index.js';
