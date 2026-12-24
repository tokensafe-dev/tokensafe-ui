# TokenSafe UI — OUMV Frontend Adapters

**Bring the OUMV protocol to the frontend stack you already use.**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![npm version](https://img.shields.io/npm/v/tokensafe-ui.svg)](https://www.npmjs.com/package/tokensafe-ui)
[![Protocol: OUMV wire 1.11.0 · fixtures v33](https://img.shields.io/badge/protocol-OUMV%20wire%201.11.0%20%C2%B7%20fixtures%20v33-brightgreen.svg)](https://github.com/tokensafe-dev/oumv)
[![Certified: Level 3](https://img.shields.io/badge/certified-Level%203%20%C2%B7%2087%2F87-brightgreen.svg)](#conformance-and-measured-results)

TokenSafe UI connects **existing frontend applications** to **OUMV (Observe · Understand · Mutate · Verify)** — the open Universal Agent-Runtime Protocol — so AI coding agents can work with a running application through a structured interface instead of raw DOM dumps, selector guessing, or source-only reasoning.

It implements the **OUMV Frontend Profile** as framework-specific adapters and dev-server bridges for **React 18/19, Vue 3, Solid and Angular 20+**. Your framework stays; TokenSafe UI only adds the protocol surface in development.

Part of the TokenSafe ecosystem: the protocol is specified in **[tokensafe-dev/oumv](https://github.com/tokensafe-dev/oumv)**, the backend half lives in **[tokensafe-dev/tokensafe-backend](https://github.com/tokensafe-dev/tokensafe-backend)**, and the product that consumes them is **[TokenSafe](https://github.com/tokensafe-dev/tokensafe)**.

**Contents:** [Why adapters](#why-frontend-adapters-are-needed) · [What it provides](#what-tokensafe-ui-provides) · [Architecture](#architecture) · [Frameworks](#supported-frameworks) · [Quick start](#quick-start) · [Operation examples](#oumv-operation-examples) · [Conformance & results](#conformance-and-measured-results) · [Runtime internals](#advanced-runtime-internals) · [Docs & status](#documentation-and-status) · [License](#license)

---

## Why frontend adapters are needed

An AI coding agent working on a frontend application today reaches the running app through a mix of partial channels:

- **Source-code inspection** — accurate about what was written, blind to what is actually rendered, reachable, or enabled at runtime.
- **Browser automation** — can click and type, but needs a harness, selectors and timing, and answers "it did not throw" rather than "what changed".
- **DOM snapshots** — contain the answer, buried in structure the agent must reconstruct on every turn.
- **Framework-specific devtools or custom scripts** — each answers one question for one project.
- **Hand-built test and verification loops** — slow to set up, rarely structured, hard to attribute.

None of these channels is standardised, and none returns a **structured contract** for the running application. The missing layer is a protocol for the frontend itself: a stable way to observe the interactive surface and component contracts, ask how components depend on each other, apply guarded source mutations, and verify that behaviour changed as intended.

That layer is **OUMV**. TokenSafe UI supplies the frontend half of it: adapters that retrofit the protocol onto React, Vue, Solid and Angular applications in development, without replacing the framework, the bundler, or the application architecture.

---

## What TokenSafe UI provides

The adapters implement OUMV's four pillars against a frontend runtime. What each pillar means for the Frontend Profile:

### Observe — `oumv/observe`

- **L0 — pulse.** Route, mounted components, runtime errors, browser-connection state.
- **L1 — interactive surface.** The elements an agent can act on (`id`, label, role, disabled state, current value), discovered from the live DOM (or the framework's component tree for component-level targets).
- **L2 — component contract.** The contract of one component or target: its declared state, props, actions and effects — from runtime registration or the static component index, depending on the framework.
- **L3 — source.** The component's source as the agent may edit it, together with an **OCC version token** (the SHA-256 of the file's raw bytes).
- **L4 — runtime traces.** Recorded browser activity: the requests, store actions and errors the bridge observed, including W3C `traceparent` capture on `fetch`/`XMLHttpRequest` calls for cross-stack backend correlation.

Levels are progressive, paginated, and may be versioned with `ifVersion` so a repeated call pays nothing when the workspace has not changed.

### Understand — `oumv/understand`

The retrofit adapters expose three honest queries:

- **`impact`** — which files and components import the target, directly and indirectly, and which contracts are declared for it. Derived from the static import graph: the response carries `observed`, `evidence.provenance: "static"` and `confidence: "probable"`.
- **`dependencies`** — the importers graph for the workspace.
- **`causality` / `why_state`** — why an element is in its current state, from the traces the browser bridge actually recorded. Without a connected page, or without an observed event for the target, the answer says `observed: false`, `rootCause: "unknown"`, `confidence: "unknown"` — it does not invent an explanation.

> The adapters advertise `understand.signalsGraph: false`. The runtime **reactive dependency graph** and its native causality engine belong to the native runtime (see [Advanced runtime internals](#advanced-runtime-internals)); the retrofit adapters do not claim them.

### Mutate — `oumv/getSource`, `oumv/applyEdit`, `oumv/previewEdit`

- **Read with a version.** `getSource` returns the whole file or a line window with its `version` token.
- **Guarded edits.** `applyEdit` supports `replace`, `create`, `symbol` (replace one named function/method/class range), `patch` (literal hunks, with relocation of a uniquely matching hunk), `delete`, `rename`, and the atomic multi-file `edits` batch (1–16 items).
- **Optimistic concurrency.** Every edit of an existing file requires `expectedVersion`; a stale token is `-32001 CONFLICT_DETECTED`, never a silent overwrite.
- **Safeguards.** Syntax pre-flight before writing (Babel JSX/TS parse for React, Solid and Angular sources; SFC block validation for Vue), a workspace path jail that refuses credential files, atomic writes, backups and idempotency keys.
- **Dry run.** `previewEdit` runs the same guard order and returns the diff without writing.
- **Read-only profile.** With `readOnly: true` the mutating methods are not registered at all and the handshake advertises `capabilities.readOnly`; this is certified separately.

### Verify — `oumv/verify`

- **Structured action execution.** Run a registered store action, or dispatch a real synthetic DOM event (click, submit, input, key) against an element, then return the outcome.
- **State and surface diffs.** A `diff` of state before/after and a `surfaceDiff` of accessibility-relevant changes (visibility, label, `disabled`, …).
- **Multi-metric timings.** `timings.t_total_ms` plus the per-phase breakdown the runtime measured.
- **Multi-step scenarios.** `steps` run in order against one application instance.
- **Honest scope.** Results carry `scope` (what was executed and what was not); a browser-dependent verify without a connected tab answers `-32008 RUNTIME_UNAVAILABLE`, and `-32006` is returned for options the adapter did not advertise.
- **Inline verify.** When a browser tab is connected, `applyEdit` may carry a `verify` request and returns its result next to the edit.

### Protocol capabilities vs adapter capabilities

The Frontend Profile defines what *can* be served; each adapter declares what it *does* serve, and every declared capability is backed by a passed conformance case in that adapter's own certificate (checked in CI). All four Vite integrations currently advertise the same 22-capability set and pass the same 87 cases — but that does not mean the implementations are identical. Discovery, source resolution, transport and dispatch differ by framework, as the next two sections show. A capability that is not advertised is not registered: the method answers `-32601`, and a request parameter that depends on it answers `-32006`.

---

## Architecture

```text
AI coding agent  (MCP client, CLI agent, custom harness)
        │
        │  JSON-RPC 2.0  —  POST /__oumv/rpc  (+ optional SSE / WebSocket)
        ▼
OUMV Core Protocol  (wire 1.11.0 · fixtures v33)
  handshake · observe · understand · getSource · applyEdit · previewEdit · verify · cancel · disconnect
        │
        ▼
OUMV Frontend Profile  (component / route / action / state / effect resources, levels L0–L4)
        │
        ▼
TokenSafe UI adapters & runtime bridges
  ├─ Vite dev-server plugin        tokensafeUi()            React · Vue 3 · Solid · Angular (Vite/Analog)
  ├─ Angular CLI builder           tokensafe-ui:dev-server  ng serve, Angular 20–22
  ├─ Next.js App Router bridge     tokensafe-ui/next        client bridge + tokensafe-backend-node/next Route Handler
  └─ In-app registration APIs      registerReactStore · defineOUMVComponent · createReactAdapter · createVueAdapter
        │
        ▼
Existing frontend application  (React 18/19 · Vue 3 · Solid · Angular 20+ — dev build, dev server)
```

### Integration mechanisms

**1. Vite dev-server plugin — `tokensafeUi()` from `tokensafe-ui/vite`.**
The primary integration for React, Vue 3, Solid and Angular (Vite/Analog). One plugin line in `vite.config.*`; in `serve` mode the plugin mounts `POST /__oumv/rpc` (plus SSE `/__oumv/events` and a WebSocket upgrade on the same path), injects a framework-specific bridge module into the page as a virtual module, and publishes a runtime descriptor outside the repository. Nothing in `src/` has to import TokenSafe UI. `framework` may be `'react' | 'vue' | 'solid' | 'angular' | 'tokensafe-ui'`; the default `'auto'` reads `package.json` dependencies. `tokensafeReact()` and `tokensafeSolid()` are thin aliases that fix the framework.

*What discovery reads differs per framework:* React walks the React fiber tree behind DOM nodes (`__reactFiber$` / `__reactContainer$`) and uses `fiber._debugSource` where the dev build provides it; Vue reads the `__vue_app__` instance Vue's dev build leaves on the mount element and component `__file` paths; Solid has no DOM-attached instance list, so the bridge installs the Solid dev build's `DEV.hooks.afterCreateOwner` before the app boots and walks the owner tree; Angular uses the dev build's `window.ng` debug API (`getComponent`/`getOwningComponent`) and resolves source ranges through a static `@Component` scanner, because Angular exposes no runtime source location.

**2. Angular CLI builder — `tokensafe-ui:dev-server`.**
Angular CLI projects (`ng serve`) have no Vite plugin slot. The `tokensafe-ui` package therefore ships an Angular dev-server builder (in `builders.json`) that `angular.json` can select instead of `@angular/build:dev-server`:

```json
{ "projects": { "app": { "architect": { "serve": { "builder": "tokensafe-ui:dev-server" } } } } }
```

The builder uses Angular's dev-server extension points (index-HTML transform + middleware) to inject the same bridge module and host the same OUMV controller; the page↔server transport is a Server-Sent Events stream plus POSTs instead of Vite's HMR channel. This is a **configuration change** in `angular.json`, not a zero-config drop-in. Supported Angular majors: 20, 21, 22.

**3. Next.js App Router bridge — `tokensafe-ui/next`.**
For Next.js client components, `tokensafe-ui/next` exports the browser bridge module generator (`NEXT_BRIDGE_CLIENT_PATH`, `NEXT_BRIDGE_ENDPOINT`), and the OUMV endpoint itself is a Bridge Route Handler from `tokensafe-backend-node/next` in the [tokensafe-backend](https://github.com/tokensafe-dev/tokensafe-backend) repository. The bridge registers for a short-lived token, receives commands over `EventSource` and posts snapshots, traces and results back to the same route — it never touches `import.meta.hot`. This integration is not certified by the certificates in this repository; the OUMV adapter manifest for it is `backend/next` in the protocol repository.

**4. In-app registration APIs — optional, for verification and contracts.**
The bridges work without any application import. Two optional in-app APIs add information the runtime cannot infer:

- **Store registration.** `registerReactStore(id, getState, actions)` from `tokensafe-ui/react-client` (a safe no-op outside the dev bridge) registers a store so `oumv/verify` can dispatch real actions and diff state. Vue, Solid and Angular apps use the same contract through the bridge object the page exposes (`window.__OUMV_VUE__` / `__OUMV_SOLID__` / `__OUMV_ANGULAR__` `.registerStore(id, getState, actions)`); the certification apps show each. For non-React apps this means a few lines in a dev-only block.
- **Semantic contracts.** `defineOUMVComponent(Component, { description, actions, constraints })` from `tokensafe-ui/react-client` / `tokensafe-ui/contracts` attaches a level-3 meaning ("what this component does", invariants) to a React or Vue component without changing it. Contracts are merged into `observe` L2 and `understand impact`.

**The React adapter API (`createReactAdapter`, `connectZustand`, `connectRedux`, `connectReducer`, `connectContext` in `tokensafe-ui/react`)** is the in-process connector layer for a native browser adapter object. It is a different thing from the Vite bridge: the Vite bridge is the mounted OUMV endpoint; the connector API wraps existing stores/hooks into component descriptors an in-page adapter can expose. Use the connectors when you want an adapter object in the page; use store registration when you only need `oumv/verify` to drive a store through the Vite bridge.

---

## Supported frameworks

| Framework | Integration (entry point) | Mounting | Runtime discovery | Verification | Certification (this repo) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **React 18/19** | Vite bridge — `tokensafeUi({ framework: 'react' })` or `tokensafeReact()` from `tokensafe-ui/vite` | One plugin line in `vite.config.*`; optional `registerReactStore` in a dev block | React fiber tree on DOM nodes; `fiber._debugSource` for source | Registered store action and/or synthetic DOM event; `surfaceDiff` | `react-vite-browser.json` — Level 3, 87/87 · read-only 46/46 |
| **Vue 3** | Vite bridge — `tokensafeUi({ framework: 'vue' })` from `tokensafe-ui/vite` | One plugin line (after `@vitejs/plugin-vue`) | `__vue_app__` instance from Vue's dev build; component `__file` | Dispatches to the registered Vue store and/or a synthetic DOM event | `vue-vite-browser.json` — Level 3, 87/87 · read-only 46/46 |
| **Solid** | Vite bridge — `tokensafeUi({ framework: 'solid' })` or `tokensafeSolid()` from `tokensafe-ui/solid` | One plugin line (after `vite-plugin-solid`) | Solid dev-build owner tree via `DEV.hooks.afterCreateOwner` | Registered store action and/or synthetic DOM event | `solid-vite-browser.json` — Level 3, 87/87 · read-only 46/46 |
| **Angular 20+ (Vite / Analog)** | Vite bridge — `tokensafeUi({ framework: 'angular' })` from `tokensafe-ui/vite` | One plugin line after `@analogjs/vite-plugin-angular` | `window.ng` dev-mode debug API; static `@Component` scan for file/class ranges | Registered store action and/or synthetic DOM event | `angular-vite-browser.json` — Level 3, 87/87 · read-only 46/46 |
| **Angular 20–22 (Angular CLI, `ng serve`)** | Builder — `tokensafe-ui:dev-server` | **`angular.json`** `architect.serve.builder` change; needs `@angular/build` | `window.ng` dev-mode debug API; static `@Component` scan | Registered store action and/or synthetic DOM event over SSE + POST | `angular-cli-browser.json` — Level 3, 87/87 · no read-only certificate committed |
| **Next.js App Router (React)** | Bridge module — `tokensafe-ui/next` + Route Handler from `tokensafe-backend-node/next` | `instrumentation-client.ts` loads the bridge module in development | React fiber tree (client components) | Browser-side verify through the Route Handler | No certificate in this repository |

Notes:

- **React adapter API vs. Vite bridge.** `tokensafe-ui/react` exports the connector API described above and `registerReactStore` lives in `tokensafe-ui/react-client`. Neither is required to mount the Vite bridge.
- **Angular is two integrations, not one.** Vite/Analog is a plugin line and runs in headless Chrome with Angular 22.3.0 (zoneless) and `@analogjs/vite-plugin-angular` 3.0.0. `ng serve` is a builder selected in `angular.json`, exposes the same L0–L4 surface through a different transport, and is certified separately. Neither supports Angular's webpack builder.
- **Solid and Angular discovery need the framework's development build.** Production builds do not expose the hooks the bridges read; that is also why the OUMV surface is disabled in production deployments unless explicitly allowed.
- **"Zero-footprint" means no application-source import to mount the bridge.** Vite integrations need no change in `src/`; store registration for verify is an opt-in few lines, and the Angular CLI builder needs an `angular.json` change. The plugin handles Vite 5–7 (a warning is logged outside that range).

---

## Quick Start

### 1. Prerequisites

- Node.js `>= 22.13` for this repository's tooling; for your application any Node version your bundler supports.
- A Vite dev server (Vite 5, 6 or 7) for the bridge integrations, **or** Angular CLI 20–22 with `@angular/build` for the builder integration.
- Your framework's **development build** running in a **browser tab**: L4 traces, causality and `oumv/verify` need a connected page. Without one the server still mounts and `oumv/observe` answers for static data, while browser-only operations return `-32008` honestly.
- Angular via Vite additionally needs `@analogjs/vite-plugin-angular`.

### 2. Install

```bash
npm install -D tokensafe-ui
# or: pnpm add -D tokensafe-ui / bun add -d tokensafe-ui / yarn add -D tokensafe-ui
```

`tokensafe-ui` is the published package (current version on the badge above); its subpath exports cover every integration: `tokensafe-ui/vite`, `/solid`, `/next`, `/angular-builder`, `/react`, `/react-client`, `/vue`, `/contracts`, `/observer`, `/oumv`, `/patcher`, `/testing`, `/mcp`. `@tokensafe-ui/*` are internal workspace names in this monorepo, bundled into `tokensafe-ui` — they are not separately published. `create-tokensafe-ui` is a separate MIT-licensed scaffolding CLI (see the end of this section).

### 3. Minimal framework integration

**React (Vite)** — `vite.config.ts`:

```ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { tokensafeUi } from 'tokensafe-ui/vite';

export default defineConfig({
  plugins: [react(), tokensafeUi({ framework: 'react' })],
});
```

**Vue 3 (Vite)** — `vite.config.ts`:

```ts
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { tokensafeUi } from 'tokensafe-ui/vite';

export default defineConfig({
  plugins: [vue(), tokensafeUi({ framework: 'vue' })],
});
```

**Solid (Vite)** — `vite.config.ts`:

```ts
import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';
import { tokensafeSolid } from 'tokensafe-ui/solid';   // or tokensafeUi({ framework: 'solid' })

export default defineConfig({
  plugins: [solid(), tokensafeSolid()],
});
```

**Angular via Vite/Analog** — the Angular plugin must come first; `tokensafeUi` is `enforce: 'pre'` so its bridge injection still runs ahead of the app transform:

```ts
import { defineConfig } from 'vite';
import angular from '@analogjs/vite-plugin-angular';
import { tokensafeUi } from 'tokensafe-ui/vite';

export default defineConfig({
  resolve: { mainFields: ['module'] },
  plugins: [angular(), tokensafeUi({ framework: 'angular' })],
});
```

**Angular CLI** — `angular.json`, then `ng serve`:

```json
{ "projects": { "app": { "architect": { "serve": {
  "builder": "tokensafe-ui:dev-server",
  "options": { "buildTarget": "app:build", "port": 4300 }
} } } } }
```

Optional, to make a store verifiable (`src/main.*`, dev only — it is a no-op when the bridge is absent). React:

```ts
import { registerReactStore } from 'tokensafe-ui/react-client';

registerReactStore(
  'cart',
  () => useCartStore.getState(),
  { clear: () => useCartStore.getState().clear() },
);
```

Vue, Solid and Angular register through the bridge object the injected module exposes (`window.__OUMV_VUE__`, `__OUMV_SOLID__`, `__OUMV_ANGULAR__` — `.registerStore(id, getState, actions)`); the certification apps (`certification/app-vue`, `app-solid`, `app-angular`, `app-angular-cli`) carry the exact few lines.

### 4. How the OUMV endpoint is exposed

Running the dev server (`npm run dev`, `ng serve`, or `npx tokensafe-ui dev --framework=react|vue|solid|angular` to serve the app's own Vite with the plugin added) exposes:

- `POST /__oumv/rpc` — JSON-RPC 2.0 (single requests and batches). Also: SSE `GET /__oumv/events` and a WebSocket upgrade on the RPC path.
- **Authentication is on by default.** The plugin generates a session token (or takes `sessionToken` / `TOKENSAFE_OUMV_AUTH_TOKEN` / `OUMV_TOKEN`), requires `X-OUMV-Auth-Token: <token>` on every request, and publishes it only in the local runtime descriptor under `~/.tokensafe/runtimes/<workspace-id>.json` (mode `0600`, outside the repository, `frontend.sessionToken`). The runtime descriptor records the transports that were mounted (`transports: ["http","sse","ws"]`), and the handshake advertises the capability set the runtime actually serves.
- **Options.** `enableRpc`, `sessionToken`, `framework`, `requireAuth` (default `true`), `allowedOrigins`, `allowedHosts`, `readOnly`. A production-deployment environment (`NODE_ENV=production`) disables the RPC unless `TOKENSAFE_OUMV_ALLOW_PROD=1` is set; `readOnly: true` removes the mutating methods and advertises `capabilities.readOnly`.

### 5. How an agent connects

```jsonc
// POST http://localhost:5173/__oumv/rpc
// Headers: Content-Type: application/json
//          X-OUMV-Auth-Token: <frontend.sessionToken from the runtime descriptor>
{ "jsonrpc": "2.0", "id": 1, "method": "oumv/handshake",
  "params": { "protocolVersion": "1.11.0", "clientInfo": { "name": "my-agent", "version": "1.0" } } }
```

The handshake result names its `protocolVersion: "1.11.0"`, `negotiatedVersion`, `profile: "frontend"`, `sessionId`, `ttlSeconds`, `runtimeInfo { name, version, framework, workspaceRoot }` and `capabilities`. Subsequent metered calls carry `sessionId`.

### 6. One practical Observe call

```jsonc
// → observe the interactive surface (L1) as JSON
{ "jsonrpc": "2.0", "id": 2, "method": "oumv/observe",
  "params": { "level": "L1", "format": "json", "sessionId": "sess-…" } }
```

The `result.data` lists the interactive elements the page currently exposes — element `id` (from `data-agent-id`), role, label, disabled state, current value — the mounted components and whether a browser tab is connected. From there the agent can narrow to one target at L2 (contract) or L3 (source with the OCC `version`).

### Alternative for new projects

```bash
npm create tokensafe-ui@latest my-app     # or: pnpm create tokensafe-ui my-app
```

`create-tokensafe-ui` scaffolds a **new** project built on TokenSafe UI's own `defineComponent` runtime with the Vite plugin pre-wired. It is not an adapter path for existing React/Vue/Solid/Angular applications; for those, use the integration above.

---

## OUMV operation examples

All examples assume the dev server is running with a connected browser tab and the `sessionId` from the handshake. They use the target shapes the certification apps use.

### Observe a frontend surface

```jsonc
{ "jsonrpc": "2.0", "id": 3, "method": "oumv/observe",
  "params": { "level": "L1", "format": "json", "sessionId": "sess-…" } }
// → result.data.elements: [{ id: "probe-btn", label: "Probe 0", … }], browserConnected: true
```

L2 takes a component target (`"target": "App"` for React/Vue/Solid; `"AppComponent"` for Angular). L3 takes a file (`"target": "src/EditTarget.jsx"`) and returns `data.source` with `data.version: "sha256:…"`. **L1–L3 work without a browser tab for file-side data; live elements, L4 traces and `browserConnected: true` need one.**

### Understand a component or state relationship

```jsonc
// Static: who imports this component, and what is declared about it
{ "jsonrpc": "2.0", "id": 4, "method": "oumv/understand",
  "params": { "query": "impact", "target": "App", "sessionId": "sess-…" } }
// → impact.directlyAffected, impact.indirectlyAffected, impact.contracts,
//   impact.observed, evidence: { provenance: "static", confidence: "probable" }

// Runtime: why is this target in its current state?
{ "jsonrpc": "2.0", "id": 5, "method": "oumv/understand",
  "params": { "query": "causality", "target": "certificationProbe", "sessionId": "sess-…" } }
// → causality.observed: true | false, rootCause, traceChain, lastTrace, disabledElement
```

`impact` and `dependencies` are computed from the workspace import graph and **do not need a browser tab**. `causality`/`why_state` summarises **observed** browser traces and answers `observed: false` when nothing was recorded for the target — no inference is reported as fact.

### Mutate a supported resource

```jsonc
// 1. read the file and its OCC version
{ "jsonrpc": "2.0", "id": 6, "method": "oumv/getSource",
  "params": { "path": "src/EditTarget.jsx", "sessionId": "sess-…" } }
// → source, version: "sha256:<current>"  (or startLine/endLine for a window)

// 2. apply a guarded literal patch (alternatives: replace, create, symbol, delete, rename, edits batch)
{ "jsonrpc": "2.0", "id": 7, "method": "oumv/applyEdit",
  "params": { "path": "src/EditTarget.jsx", "mode": "patch", "expectedVersion": "sha256:<current>",
              "hunks": [ { "target": "export const value = 42;\n", "replacement": "export const value = 43;\n" } ],
              "sessionId": "sess-…" } }
// → { status: "APPLIED", path, newVersion, hunksApplied: 1 }   — or -32001 CONFLICT_DETECTED
```

A stale `expectedVersion` is rejected (`-32001`); a broken replacement fails the syntax pre-flight (`-32002`); a path outside the workspace or a credential file is refused (`-32003`). With `readOnly: true` these methods answer `-32601`. `previewEdit` takes the same parameters and returns the diff without writing.

### Verify a state transition

```jsonc
// Registered store action (the store was registered in-app, see Quick Start)
{ "jsonrpc": "2.0", "id": 8, "method": "oumv/verify",
  "params": { "target": "certificationProbe", "action": "conformance-probe", "sessionId": "sess-…" } }
// → { status: "passed", diff, surfaceDiff, timings: { t_total_ms: … }, scope: { … } }

// Synthetic DOM event on a live element (needs a browser tab)
{ "jsonrpc": "2.0", "id": 9, "method": "oumv/verify",
  "params": { "target": "probe-btn", "action": "click", "sessionId": "sess-…" } }
```

Store-action verify needs the in-app store registration; the DOM action needs a connected page. Without a page, `oumv/verify` answers `-32008 RUNTIME_UNAVAILABLE`. `steps: [ {…}, {…} ]` runs a multi-step scenario in order.

---

## Conformance and measured results

Three different kinds of evidence are kept apart below: protocol conformance, adapter behaviour, and agent-level task benchmarks.

### 1. Protocol conformance

Every certificate here was produced by `oumv-certify` from the OUMV conformance fixtures (`fixtureVersion 33`, `specVersion 1.11.0`) against the real integration in headless Chrome (system Chrome via `playwright-core`). Read-only certificates are separate runs with `OUMV_CERT_READ_ONLY=1`, which prove the §8.5 read-only shape (writing methods absent, `capabilities.readOnly`).

| Framework | Integration | Level | Cases | Read-only | Environment (from the report) | Report |
| :--- | :--- | :---: | :---: | :---: | :--- | :--- |
| React | Vite bridge | 3 | 87/87 | 46/46 | Chrome headless · react 19.3.1 · vite 7.3.8 | [`react-vite-browser.json`](certification/react-vite-browser.json) · [`…-readonly`](certification/react-vite-readonly-browser.json) |
| Vue 3 | Vite bridge | 3 | 87/87 | 46/46 | Chrome headless · vite via `createServer` | [`vue-vite-browser.json`](certification/vue-vite-browser.json) · [`…-readonly`](certification/vue-vite-readonly-browser.json) |
| Solid | Vite bridge | 3 | 87/87 | 46/46 | Chrome headless · vite via `createServer` | [`solid-vite-browser.json`](certification/solid-vite-browser.json) · [`…-readonly`](certification/solid-vite-readonly-browser.json) |
| Angular (Vite/Analog) | Vite bridge | 3 | 87/87 | 46/46 | Chrome headless · angular 22.3.0 zoneless · node v22.16.0 | [`angular-vite-browser.json`](certification/angular-vite-browser.json) · [`…-readonly`](certification/angular-vite-readonly-browser.json) |
| Angular (CLI) | `ng serve` builder | 3 | 87/87 | — (not committed) | Chrome headless · node v22.23.5 · `tokensafe-ui:dev-server` | [`angular-cli-browser.json`](certification/angular-cli-browser.json) |

All nine committed reports were generated on 2026-12-15. Two points about what they are and are not:

- **Certified in a real browser means a real tab.** For a browser run the harness opens the app in headless Chrome (`packages/vite/scripts/certify-{react,vue,solid,angular}-browser.mjs`; the Angular CLI run uses `certification/app-angular-cli/certify-browser.mjs`), waits for the bridge, and then runs the certifier against `POST /__oumv/rpc`. `oumv/verify` dispatches real synthetic events and L4 traces are the ones the bridge recorded. The in-memory paths the certifier can run without a browser are not what these certificates measure.
- **The fixtures are the ceiling, not the claim.** `fixtureVersion 33` is 47 ordered cases plus 14 gated families in the protocol repository; families whose precondition is absent from a run are reported as `n/a`, not as passes. CI’s certification job (`.github/workflows/ci.yml`) re-runs all nine browser certificates and requires the fresh run to reproduce each committed report’s level, counts, per-case status and `specVersion`/`fixtureVersion`, then cross-checks every adapter-manifest capability against the certificates.

To reproduce one locally (the protocol repository provides the certifier and fixtures):

```bash
node packages/vite/scripts/certify-react-browser.mjs \
  --root certification/app \
  --certify ../oumv/packages/conformance/dist/cli/certify.js \
  --fixtures ../oumv/fixtures/conformance-cases.json \
  --report /tmp/react-vite-browser.json     # OUMV_CERT_READ_ONLY=1 for the read-only run
```

### 2. Adapter behaviour and timing

There is **no committed adapter-latency benchmark artifact in this repository**. Earlier versions of this README quoted millisecond figures for `getSource`/`applyEdit`/`observe` on one machine; those numbers are not reproducible from anything checked in and have been removed. What each call actually returns is its own timing breakdown (`oumv/verify` → `timings.t_total_ms` and per-phase fields), so measure on your machine:

The repository's unit and bridge tests (`pnpm test`, 69 files at v0.5.32) cover the controllers and bridges; for per-call latency, read `timings` from a `oumv/verify` response on your own machine and workload.

### 3. Agent-level benchmark (measured)

[`benchmarks/REACT_AGENT_MATRIX.md`](benchmarks/REACT_AGENT_MATRIX.md) (data: [`REACT_AGENT_MATRIX.json`](benchmarks/REACT_AGENT_MATRIX.json)) is the current measured benchmark. It is **one** report from one model on one small React sandbox:

- **Setup.** `deepseek-chat`, temperature 0, 5 runs per task per arm (45 sessions, $0.1132 spent, generated 2026-12-17). Three tasks (`search-filter`, `optimistic-rollback`, `saving-indicator`), each starting from a throwaway copy of the benchmark React sandbox with one deliberate regression; the 12-assertion TaskManager oracle is re-run after every agent step. Token and cost figures are the provider's `usage` payload against a pinned price snapshot.
- **Arms.** `baseline` (file/command tools only), `tokensafe` (the TokenSafe product's MCP server — not this repository's adapters), and `oumv` (this repository's shipped frontend OUMV controller over stdio, wire 1.11.0: `oumv/observe` + `oumv/applyEdit mode=patch`).

| Arm | Runs | Solved | Mean steps (min–max) | Mean input tokens | Mean output tokens | Cost / run |
| :--- | ---: | :---: | :---: | ---: | ---: | ---: |
| `baseline` | 15 | 15/15 | 5.1 (4–6) | 21,259 | 1,611 | $0.0038 |
| `tokensafe` | 15 | 15/15 | 4.9 (4–6) | 15,558 | 654 | $0.0023 |
| `oumv` | 15 | 15/15 | 3.9 (3–8) | 9,240 | 561 | $0.0015 |

Against `baseline`, the `oumv` arm’s means moved by −56.5% input tokens, −65.2% output tokens, −23.4% steps and −60.8% cost per run. The report itself lists the limits that bound these numbers: one model alias (which can change under the same name), one vendor, three tasks, a 141-line store sandbox (so discovery cost is a floor, not a ceiling), the `oumv` arm running **headless over stdio with no browser tab** (its verify probe is not advertised; the oracle confirms each fix), and the arms not declaring the same number of tools — that difference is part of what is measured. Compare arms inside the report, not across reports, and do not read a three-task sandbox as a general claim about agent productivity.

Two older pieces are kept for the record and are **not** measurements of the adapter:

- [`docs/benchmarks/agent-usability-benchmark.md`](docs/benchmarks/agent-usability-benchmark.md) — the AUB/AER scorecard (7.62× / 21.0×). Its numbers were computed from **replay traces**, not from measured agent runs; the replay harness (`pnpm aub:replay`) is a regression check, not a productivity claim.
- [`docs/case-studies/2026-11-23-autonomous-mcp-agent-debugging.md`](docs/case-studies/2026-11-23-autonomous-mcp-agent-debugging.md) — a single-run case study from v0.2.0 on the native runtime with the MCP tools (`tokensafe_test_action`, `tokensafe_patch_component`, …), written before the adapter-first direction. Its timings (0.59 ms, 31.47 ms, 0.33 ms) are that run’s observations, not a benchmark.

---

## Advanced runtime internals

`tokensafe-ui` also contains a native component runtime and reactive substrate. It is **optional**: no adapter depends on it at runtime (the Vite plugin loads it lazily and only for the native `tokensafe-ui` framework mode, so a React or Vue app never evaluates it), and existing applications do not need to adopt it.

**Status:** reference implementation and substrate for the `defineComponent` programming model, the observer/patcher tooling and the MCP server. It is the recommended path only for a *new* project scaffolded with `create-tokensafe-ui`, or when you explicitly want the native contract model (`state` / `actions` / `effects` / `render`). For React, Vue, Solid and Angular applications, the adapters above are the integration path.

### Reactive primitives (`tokensafe-ui` root export, from `@tokensafe-ui/core`)

Built on SolidJS fine-grained reactive primitives, with SolidJS interop re-exported:

- `signal`, `computed`, `effect`, plus `createSignal` / `createMemo` / `createEffect` / `createRenderEffect` / `onMount` / `batch` / `getOwner` / `runWithOwner` from Solid.
- Scopes and ownership: `createRoot`, `createScope`, `getActiveScope`, `onCleanup`, `untrack`.
- `signal()` also keeps `id`, `name`, `level`, `peek()`, `subscribe()` and subscriber introspection — what the observer graph reads.

### Component model

- `defineComponent({ id, state, actions, effects, render, ... })` — `state` is a Zod schema, `actions` are pure synchronous reducers `(state, payload) => newState`, `effects` are async handlers with a concurrency policy (`latest-wins`, `take-leading`, `queue`, `parallel`), `render` is a pure projection receiving `{ state, emit }`.
- Control-flow primitives `Show`, `For`, `ErrorBoundary`; DOM primitives `h`, `Fragment`, `mount`, `unmount`, two-way form binding `bind`, SSR `renderToString` and `hydrate`.
- Storage: `renderToString` / `hydrate`, `Router` / `Link` / `navigate`, `createQuery` / `invalidateQueries`, component hooks (`useState`, `useRef`, `useMemo`, `useCallback`, `useEffect`), and `ReactBridge` / `createUseSignal` for hosting native signals inside React.
- Patcher: AST-level symbol edits (`@tokensafe-ui/patcher`, re-exported as `tokensafe-ui/patcher`).

### Observer, testing and the signals graph

- `tokensafe-ui/observer`: `getSemanticSnapshot`, `observe` (L0–L4 over the native runtime), `observeDiff`, and `buildDependencyGraph` — the runtime dependency graph (`signal → computed → effect → DOM binding`) and impact/causality analysis that the native runtime can answer because it owns the reactivity.
- `tokensafe-ui/testing`: `testAction`, `testEffect` — in-process action/effect verification with `StateDiff`, `SurfaceDiffItem` and `VerificationTimings`.
- `tokensafe-ui/oumv`: the adapter surface (`createAgentDomAdapter`, `createReactAdapter` and connectors, `createVueAdapter`, `defineOUMVComponent`, static discovery).
- `tokensafe-ui/mcp`: an MCP server (`tokensafe-mcp` binary, 13 tools: `tokensafe_observe`, `tokensafe_understand`, `tokensafe_get_component_source`, `tokensafe_apply_source_edit`, `tokensafe_test_action`, `tokensafe_test_effect`, `tokensafe_patch_component`, `tokensafe_apply_patch`, `tokensafe_batch_mutate_verify`, `tokensafe_observe_diff`, `tokensafe_run_oracle`, `tokensafe_diagnose_causality`, `tokensafe_get_errors`). MCP is one way an agent can reach these tools; OUMV over `/__oumv/rpc` does not require it.

The native runtime is what makes `understand.signalsGraph` meaningful; the retrofit adapters advertise it as `false` because React, Vue, Solid and Angular own their own reactivity, and TokenSafe UI does not pretend to see inside it.

---

## Documentation and status

### Documentation

| Document | What it covers |
| :--- | :--- |
| [OUMV specification](https://github.com/tokensafe-dev/oumv) | The protocol itself: transports, session & capability negotiation, payloads, guard order, error registry, profiles, conformance, versioning, security |
| [`docs/plans/2026-11-22-agent-ui-protocol-manifesto.md`](docs/plans/2026-11-22-agent-ui-protocol-manifesto.md) | Original OUMV architecture manifesto (v0.3 specification era) |
| [`docs/plans/2026-11-22-agent-dom-framework-design.md`](docs/plans/2026-11-22-agent-dom-framework-design.md) · [`…implementation-plan.md`](docs/plans/2026-11-22-agent-dom-implementation-plan.md) | Design and implementation plan of the native `defineComponent` runtime (historical; the adapter-first direction supersedes them for existing applications) |
| [`certification/`](certification/) | Committed conformance reports for the five certified integrations, and the small apps (`app`, `app-vue`, `app-solid`, `app-angular`, `app-angular-cli`) they are produced from |
| [`benchmarks/REACT_AGENT_MATRIX.md`](benchmarks/REACT_AGENT_MATRIX.md) | How the agent benchmark was run, per-task and per-run data, and its limits |
| [`docs/benchmarks/agent-usability-benchmark.md`](docs/benchmarks/agent-usability-benchmark.md) | The AUB/AER scorecard and its methodology (replay-derived; retained for the record) |
| [`docs/case-studies/2026-11-23-autonomous-mcp-agent-debugging.md`](docs/case-studies/2026-11-23-autonomous-mcp-agent-debugging.md) | A single-run debugging walkthrough on the v0.2.0 native runtime |
| [`skills/tokensafe-ui/SKILL.md`](skills/tokensafe-ui/SKILL.md) | Agent skill describing the native runtime and MCP workflow |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`DCO`](DCO) | How to contribute: DCO sign-off, Apache-2.0, build/test before a PR |

### Repository layout

```text
packages/tokensafe-ui   published package "tokensafe-ui" (CLI, MCP bin, Angular builder, all subpath exports)
packages/vite           @tokensafe-ui/vite — the Vite plugin, bridges, OUMV controllers (bundled into tokensafe-ui)
packages/oumv           @tokensafe-ui/oumv — React/Vue adapters, OUMV contracts, static discovery
packages/core           @tokensafe-ui/core — native reactive substrate and defineComponent runtime
packages/observer       @tokensafe-ui/observer — semantic snapshot, observe L0–L4, diff, dependency graph
packages/patcher        @tokensafe-ui/patcher — AST symbol patcher
packages/mcp            @tokensafe-ui/mcp — MCP server tools
packages/benchmark      @tokensafe/benchmark — agent benchmark harness (aub)
packages/create-tokensafe-ui   MIT scaffolding CLI for new native projects
certification/          nine committed conformance reports and the apps that produce them
benchmarks/             measured agent benchmark report and JSON data
docs/                   plans, benchmark write-up, case study
skills/                 agent skill file
```

Only `tokensafe-ui` and `create-tokensafe-ui` are published to npm; the `@tokensafe-ui/*` packages are development sources bundled into `tokensafe-ui`.

### Current status

Shipped and certified in this repository (release `v0.5.33`, 2026-12):

- Vite dev-server bridge with OUMV `1.11.0` (HTTP + SSE + WebSocket), session tokens and the discovery descriptor, for React 18/19, Vue 3, Solid and Angular via Vite/Analog — each Level 3, 87/87, read-only 46/46.
- Angular CLI `tokensafe-ui:dev-server` builder — Level 3, 87/87 on `ng serve`.
- Next.js App Router bridge module (`tokensafe-ui/next`) paired with the `tokensafe-backend-node/next` Route Handler (not certified here).
- Guarded mutation engine shared by all frontends: OCC, six modes plus atomic batch, syntax pre-flight, path jail, atomic writes, preview, idempotency, cancellation, read-only profile.
- In-app store registration and `defineOUMVComponent` contracts.
- Native `defineComponent` runtime, observer, patcher, testing utilities, MCP server, scaffolding CLI.

### Known gaps (documented, not commitments)

- `certification/react-vite.json` (an offline stdio run mentioned in older docs) is not in the repository; `CONTRIBUTING.md` still names it. The committed evidence is the nine browser certificates.
- The Angular CLI integration has no committed read-only certificate.
- The Next.js integration has no certificate in this repository.
- The adapter manifest `install` hints in the OUMV protocol repository (`adapters/*.json`) name `@tokensafe-ui/vite`, which is not published; the published package is `tokensafe-ui` with a `tokensafe-ui/vite` subpath.
- The committed agent benchmark covers one model, one small React sandbox, and the `oumv` arm runs headless (no browser verify probe); there is no committed adapter-latency benchmark.
- The `tokensafe-ui` CLI subcommands (`test-action`, `observe`, `patch`, …) still address legacy RPC paths (`/__tokensafe_ui/rpc`, `/__agent_dom/rpc`) rather than `/__oumv/rpc`; `tokensafe-ui dev` is the subcommand that mounts the OUMV endpoint.
- `create-tokensafe-ui`’s template pins an old `tokensafe-ui` range and `zod` v3.
- `docs/plans/` and `skills/tokensafe-ui/SKILL.md` describe the native runtime and MCP workflow, not the adapter-first path.

### Contributing

```bash
pnpm install && pnpm build && pnpm test      # 70 test files, 336 tests + 3 skipped at v0.5.33
```

Sign every commit with `git commit -s` (DCO 1.1). Adapter changes re-run the browser certification and commit the refreshed reports; the CI certification job reproduces them. `README.md` and `packages/tokensafe-ui/README.md` must stay identical (CI checks the diff).

---

## License

[Apache-2.0](LICENSE) © 2026 TokenSafe & Contributors

`packages/create-tokensafe-ui` remains MIT: that grant was issued before the repository moved to Apache-2.0 and cannot be revoked. "OUMV Certified" and the certification badge are marks and are not licensed by either grant.
