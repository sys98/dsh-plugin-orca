# dsh-plugin-orca-host — Repository Guidelines

## Purpose
DSH dual-face plugin (`dsh-plugin-orca-host`) that hosts headless `orcad` (auto-discovered from local `Orca.app` or custom build directory) and embeds the full Orca Web UI inside a DSH main panel (`sidebar.panellist` + `main`), with HTTP + WebSocket reverse proxy, automatic runtime pairing, and mobile QR pairing.

## Runtime & Build Environment
- Node: `v24.x` (supports native `--experimental-strip-types` and `node --test`).
- Bundler: `bun` (`~/.bun/bin/bun` or `bun` in `PATH`) used by `scripts/build.mjs` to bundle:
  - `src/index.ts` -> `lib/index.js` (ESM for Node, keeping `@deepseek-ai/*` external)
  - `src/client/index.tsx` -> `lib/client.js` (DSH lazy CJS module wrapped in `window.__ModuleLoader__.load({ id: "dsh-plugin-orca-host", factory: (require) => { ... } })`, keeping `react`, `react/jsx-runtime`, `react-dom`, `@deepseek-ai/*` external)
- DSH type declarations are provided by your local `@deepseek-ai/*` installation (optional peer packages at runtime).
- Do NOT add external npm dependencies; use Node built-ins (`node:http`, `node:net`, `node:child_process`, `node:fs`, `node:path`, `node:os`, `node:url`, `node:crypto`) and DSH host/client peer packages only.

## Verification Commands
- `npm run typecheck` (or `node scripts/typecheck.mjs`)
- `npm run build` (or `node scripts/build.mjs`)
- `npm run test` (or `node --test tests/*.test.ts`)
- Full gate: `npm run verify`

## Architecture & Module Contracts
1. `src/contracts.ts`: shared TypeScript types & route constants (`/orca-host`, `/orca-host/api/status`, `/orca-host/api/mobile-pair`, `/orca-host/api/restart`, `/orca-host/ws`).
2. `src/runtime-resolver.ts`: resolves `orcad.js`, pinned Node executable, `web-client-root`, `orca` CLI binary, and `mobile-web` root across `runtimeSource: 'auto' | 'custom' | 'app'`.
3. `src/orcad-manager.ts`: spawns headless `orcad` with scrubbed `ORCA_*` env and isolated `ORCA_USER_DATA`, parses `orca_server_ready` JSON, manages restart/backoff/dispose, and supports `mobile-pairing` via `orca pair --mobile --json`.
4. `src/web-proxy.ts`: attaches HTTP prefix routes (`/orca-host`) and WebSocket upgrade route (`/orca-host/ws`) to DSH `ctx.webServer`, enforces `ctx.connection.authorizeIndex` / `requestRejection` when available, serves JSON control APIs (`/orca-host/api/*`), proxies static/API traffic to `orcad`, and rewrites `WebPairingOffer.endpoint` to the same-origin proxy WebSocket URL so desktop and remote browsers connect seamlessly.
5. `src/index.ts`: Cordis Host plugin entry (`name`, `inject`, `Config`, `apply(ctx, config)`), wires `OrcadManager`, `registerOrcaWebProxy`, and optional `ctx.tools` agent tools (`orca_status`, `orca_mobile_pair`).
6. `src/client/index.tsx` + `src/client/OrcaWorkbenchPage.tsx` + `src/client/MobilePairModal.tsx` + `src/client/OrcaNavIcon.tsx`: Cordis Client plugin registering `sidebar.panellist` + `main` (`key: 'orca-workbench'`), showing a compact status bar (status dot, mobile QR button, restart, open in browser) and a 100%-height iframe loading the auto-paired Orca Web UI.

## Safety & Isolation Rules
- ALWAYS strip inherited `ORCA_*` environment variables before spawning `orcad` or `orca pair`, then explicitly set `ORCA_USER_DATA` to the configured isolated directory (default `~/.dsh/plugin-data/orca-host`) so we never collide with a running Orca desktop app.
- NEVER hardcode secrets, tokens, or pairing codes in source or tests.
- Keep `src/contracts.ts` immutable during parallel wave execution.
- Commit cleanly with descriptive messages; do not push or modify other branches.
