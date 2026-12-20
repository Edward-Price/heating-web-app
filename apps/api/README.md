# apps/api

Node API (Node 20+) with provider integration:

- `POST /auth/login` (Beanbag MD5 login)
- `GET /systems` (list the gateways/systems available to the account)
- `POST /systems/select` (select the gateway used by provider calls)
- `POST /auth/refresh` (renew the current Beanbag session)
- `POST /auth/logout`
- `GET /devices` (SI=11 HI=49)
- `GET /state` (SI=1 HI=3)
- `POST /zones/:id/target-temp` (SI=15 HI=2)
- `POST /hot-water/:id/boost` (SI=16 HI=2)

## Session storage

Compose stores encrypted sessions in `apps/data/sessions.sqlite` on the existing data mount.
Keep this directory across deployments. Set `SESSION_DB_PATH` to change the database location.
The browser token is required to decrypt a session. Passwords are never saved.
Existing in-memory sessions require one new sign-in after upgrading.

Sessions expire after 30 days of inactivity. The web app requests renewal on return
to the foreground and every 10 minutes while visible. The API stores the replacement
token before allowing queued gateway traffic to continue. A WebSocket read rejected
with code 4001 and reason 856 triggers one renewal and one retry. This recovery
never replays a heating command. Beanbag can
expire a session earlier. A confirmed 401 ends the session. Network interruptions
and provider outages leave the local session intact.

The browser keeps one dashboard snapshot for up to 24 hours, shown only after
the API restores the selected gateway. Signing out clears the snapshot.

Run the isolated restart and provider tests with `node --test apps/api/test/session.test.js`
from the repository root.

## Gateway request frequency

The dashboard and stats collector share successful reads in memory for each account
and gateway. State is reusable for 60 seconds, schedules for 30 minutes per zone,
and devices and gateway names for 24 hours. Restarting the API clears this cache.
The collector still runs every 15 minutes by default and records the original read time.

Pulling down on Home or Stats requests `GET /state?fresh=1`. This skips the cache
and automatic timeout cooldown, joining an in-flight read if one exists. Stats also
reloads its chart data from SQLite. Heating commands take priority over queued
background requests. Successful edits invalidate affected cached data.

After provider timeouts, automatic requests for that gateway back off for 15, 30,
60 and then 120 seconds. These are app settings, not published Beanbag limits.

## Node version

Use Node 20 from repo root:

```bash
nvm use
```

(`.nvmrc` is set to `20`.)

## Run

```bash
npm run dev:api
```

## Temperature history

The stats screen reads recorded samples from SQLite; it does not fetch historical readings from Beanbag.
Signing into the web app does not enable the background collector.

Set `STATS_PROVIDER_EMAIL` and `STATS_PROVIDER_PASSWORD` in the root `.env` file for local development,
or in the Portainer stack environment for deployment. Use the Beanbag account credentials.
For an account with multiple systems, set `STATS_PROVIDER_GATEWAY_ID` to the gateway ID of the system
whose history you want to record; otherwise the collector uses the first system on the account.
The collector records one system per API instance.

Restart/redeploy the API after changing these values. It collects on startup and then every
`STATS_POLL_MINUTES` (default: 15). Check the API logs for `[api][stats] collector wrote … points`,
`collector disabled`, or `collector tick failed`. History starts when collection is enabled;
earlier periods remain empty unless samples were already recorded.

The database defaults to `apps/data/stats.sqlite`. Docker mounts `./apps/data` to persist it;
keep this volume across deployments. `STATS_DB_PATH` overrides the database location.

## Example

```bash
curl -X POST http://localhost:3001/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"yourpassword"}'
```

Use returned token in `X-Session-Token`:

```bash
curl http://localhost:3001/systems -H 'X-Session-Token: <token>'
curl -X POST http://localhost:3001/systems/select \
  -H 'Content-Type: application/json' \
  -H 'X-Session-Token: <token>' \
  -d '{"gatewayId":"<gateway-id>"}'
curl http://localhost:3001/devices -H 'X-Session-Token: <token>'
curl http://localhost:3001/state -H 'X-Session-Token: <token>'
```
