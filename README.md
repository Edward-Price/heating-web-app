# Heating Web App

Runnable monorepo starter for migrating Secure Controls app to web + Node backend.

## Run

From project root:

- `npm run dev:web` -> web app on http://localhost:5173
- `npm run dev:api` -> api on http://localhost:3001

Web frontend in dev uses `/api` proxy to `http://localhost:3001`.

## Docker (Local Server)

From project root:

1. Build and start:
   - `docker compose up --build -d`
2. Open:
   - `http://localhost:8080`
3. Stop:
   - `docker compose down`

Services:

- `web` (nginx + built React app) on port `8080`
- `api` (Node backend) internal port `3001` (proxied by `web` via `/api`)

## Structure

- `apps/web` - browser UI starter
- `apps/api` - Node API starter (+ built-in stats collector polling)
- `packages/shared` - shared constants/types starter
- `docs` - copied protocol and migration docs

## Provider API documentation

- [`docs/beanbag-live-swagger.md`](docs/beanbag-live-swagger.md) records the provider's
  live Swagger/OpenAPI endpoint, system-discovery flow, important DTOs, and safe
  inspection commands.
- [`docs/securemtr-openapi.yaml`](docs/securemtr-openapi.yaml) contains confirmed REST
  behavior.
- [`docs/securemtr_asyncapi.yaml`](docs/securemtr_asyncapi.yaml) and
  [`docs/securemtr_ws_catalog.md`](docs/securemtr_ws_catalog.md) document the WebSocket
  protocol used after selecting a gateway.

Next step: replace stubs with real API/WS + DB implementation from `docs/migration-checklist.md`.

## GitHub Action: Tailscale -> Portainer deploy

Workflow file: `.github/workflows/deploy-portainer-tailscale.yml`

Pushes to `main` and manual runs on `main` use GitHub OIDC to join Tailscale.
Each run gets short-lived credentials. No reusable Tailscale auth key is needed.

1. In the Tailscale policy, define `tag:heating-deploy` with admin ownership.
   Limit the tag to TCP port 9000 on the home server (100.104.198.91).
   Check existing broad grants too, since grants are additive.
2. Under [Trust credentials](https://console.tailscale.com/admin/settings/trust-credentials),
   create an OpenID Connect credential with the GitHub Actions issuer, the
   subject `repo:Edward-Price/heating-web-app:ref:refs/heads/main`, and write
   access to Auth Keys scoped to `tag:heating-deploy`.
3. Set GitHub Actions repository variables `TS_OAUTH_CLIENT_ID` and `TS_AUDIENCE`
   from the generated Client ID and Audience. Keep the existing
   `PORTAINER_WEBHOOK_URL` repository secret.
4. Verify a run reaches Portainer and the new build is running before removing
   the obsolete `TAILSCALE_AUTHKEY` secret.

## Web Caching Policy (No PWA / No Service Worker)

This project is intentionally **not** a PWA.

- No service worker is registered.
- Do not add `vite-plugin-pwa`, Workbox, or any `navigator.serviceWorker.register(...)` logic.
- Keep updates server-driven so new deploys are picked up on reload.

If a browser ever serves stale files after deploy:

1. Hard refresh (`Cmd+Shift+R` on macOS, `Ctrl+F5` on Windows)
2. Clear site data for the app origin
3. In DevTools Console, run:
   - `caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k))))`
   - `navigator.serviceWorker?.getRegistrations().then(r => r.forEach(x => x.unregister()))`
