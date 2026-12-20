const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WebSocketServer } = require('ws');

test('session survives restart, uses unique request IDs and handles provider expiry', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'heating-session-'));
  const db = path.join(dir, 'sessions.sqlite');
  const routes = [];
  const ids = [];
  let refreshStatus = 200;
  let bearer = 'mock-provider-secret';
  let rotations = 0;
  let rejectSocket = false;
  let invalidSockets = 0;
  const provider = http.createServer((req, res) => {
    routes.push(req.url);
    if (req.url === '/SessionRefresh') {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, 'Bearer ' + bearer);
      assert.equal(req.headers['session-id'], '42');
      res.statusCode = refreshStatus;
      if (refreshStatus === 200) {
        bearer = 'rotated-' + ++rotations;
        setTimeout(() => res.end(JSON.stringify({ RI: '1', D: { UI: 100, SI: 42, JT: bearer } })), 40);
        return;
      }
    }
    if (req.url === '/GetInstallations') {
      res.end(JSON.stringify({ D: [{ GI: { GMI: 123, GSN: 'serial' }, HD: {} }] }));
      return;
    }
    if (req.url.startsWith('/GetHome?')) {
      const first = req.url.endsWith('=123') && routes.filter((route) => route === req.url).length === 1;
      const HN = req.url.endsWith('=123') ? '  Cottage  ' : 'H0002975';
      res.end(JSON.stringify({ D: first ? {} : { H: { HN, HA1: 'private address' } } }));
      return;
    }
    res.end(JSON.stringify(req.url === '/LoginRequest'
      ? { RI: '1', D: { JT: 'mock-provider-secret', SI: 42, UI: 100, GD: [{ GMI: 123, LI: 'Original label' }, { GMI: 456, SN: 'H0002975' }] } }
      : { D: true }));
  });
  const ws = new WebSocketServer({ server: provider });
  ws.on('connection', (socket, req) => socket.on('message', (message) => {
    if (rejectSocket || req.headers.authorization !== 'Bearer ' + bearer) {
      rejectSocket = false;
      invalidSockets++;
      socket.close(4001, '856');
      return;
    }
    const { I, P } = JSON.parse(message);
    if (P[0].HI === 17) {
      assert.equal(P.length, 1);
      assert.equal(P[0].SI, 11);
      ids.push(I);
      socket.send(JSON.stringify(P[0].GMI === 123 ? { I, R: { N: ' New home ' } } : { I, E: { D: { EC: 2 } } }));
      return;
    }
    ids.push(I);
    assert.equal(P[0].GMI, 123);
    const R = P[0].HI === 49 ? [{ CN: 1, ZNM: 'Kitchen' }] : { V: [{ I: 1, V: [{ I: 2, V: 195 }] }] };
    socket.send(JSON.stringify({ I, R }));
  }));
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const host = '127.0.0.1:' + provider.address().port;
  let child;
  let base;
  async function start() {
    child = spawn(process.execPath, [require.resolve('../src/server')], {
      env: {
        ...process.env, API_PORT: '0', SESSION_DB_PATH: db, STATS_DB_PATH: path.join(dir, 'stats.sqlite'),
        STATS_PROVIDER_EMAIL: '', STATS_PROVIDER_PASSWORD: '',
        PROVIDER_REST_BASE: 'http://' + host, PROVIDER_WS_URL: 'ws://' + host,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
    base = 'http://127.0.0.1:' + line.toString().match(/localhost:(\d+)/)[1];
  }
  async function stop() {
    if (child && child.exitCode === null && !child.killed) {
      child.kill();
      await once(child, 'exit');
    }
  }
  t.after(async () => {
    await stop();
    ws.close();
    provider.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let token = '';
  async function request(route, body, method = body ? 'POST' : 'GET') {
    const res = await fetch(base + route, {
      headers: { 'X-Session-Token': token, 'Content-Type': 'application/json' },
      method, body: JSON.stringify(body),
    });
    return { status: res.status, ...await res.json() };
  }
  await start();
  const credentials = { email: 'test@example.org', password: 'test-only' };
  const login = await request('/auth/login', credentials);
  token = login.appSessionToken;
  assert.deepEqual(login.systems.map((s) => s.name), ['Original label', null]);
  assert.equal(login.systems[0].serialNumber, 'serial');
  assert.ok(token);
  assert.equal((await request('/systems/select', { gatewayId: '123' })).ok, true);
  assert.equal((await request('/devices')).devices[0].name, 'Kitchen');
  await stop();
  const bytes = readFileSync(db);
  assert.equal(bytes.includes(token), false);
  assert.equal(bytes.includes('mock-provider-secret'), false);
  await start();
  const restored = await request('/systems');
  assert.equal(restored.selectedGatewayId, '123');
  assert.deepEqual(restored.systems.map((s) => s.name), ['Cottage', null]);
  assert.equal(JSON.stringify(restored).includes('private address'), false);
  assert.deepEqual(await request('/systems'), restored);
  const [, state] = await Promise.all([request('/devices'), request('/state')]);
  assert.equal(state.stateByDeviceId[1].currentTemp, 19.5);
  assert.deepEqual(ids.sort(), ['42-1', '42-2', '42-3', '42-4', '42-5', '42-6']);
  assert.deepEqual(routes, ['/LoginRequest', '/GetInstallations', '/GetHome?GatewayMACID=123', '/GetHome?GatewayMACID=456', '/GetHome?GatewayMACID=123']);
  const nameFor = (id) => request('/systems/name?gatewayId=' + id);
  assert.equal((await nameFor(999)).status, 404);
  assert.equal((await nameFor(123)).name, 'New home');
  assert.equal((await nameFor(456)).name, null);
  assert.equal((await nameFor(123)).name, 'New home');
  assert.equal(ids.length, 8);
  await stop();
  await start();
  const cached = await request('/systems');
  assert.equal(cached.selectedGatewayId, '123');
  assert.deepEqual(cached.systems.map((s) => s.name), ['New home', null]);
  const refresh = request('/auth/refresh', {});
  await once(provider, 'request');
  const [renewed, devices, readings] = await Promise.all([refresh, request('/devices'), request('/state')]);
  assert.equal(renewed.status, 200);
  assert.equal(devices.devices[0].name, 'Kitchen');
  assert.equal(readings.stateByDeviceId[1].currentTemp, 19.5);
  assert.equal(invalidSockets, 0);
  await stop();
  await start();
  assert.equal((await request('/devices')).status, 200);
  assert.equal(rotations, 1);
  rejectSocket = true;
  assert.equal((await nameFor(456)).status, 200);
  assert.equal(invalidSockets, 1);
  assert.equal(rotations, 2);
  const initialRead = await request('/state');
  assert.equal(initialRead.status, 200);
  const count = ids.length;
  assert.equal((await request('/state')).fetchedAt, initialRead.fetchedAt);
  assert.equal((await request('/devices')).status, 200);
  assert.equal(ids.length, count, 'automatic reopen uses cached state and devices');
  assert.equal((await request('/state?fresh=1')).status, 200);
  assert.equal(ids.length, count + 2, 'manual pull sends a keepalive and a state read');
  assert.equal((await request('/zones/1/target-temp', { targetTemp: 20 })).status, 200);
  assert.equal((await request('/state')).status, 200);
  assert.equal(ids.length, count + 5, 'write invalidates the state cache');
  assert.equal((await request('/systems/name', { gatewayId: '999', name: 'Invalid' }, 'PUT')).status, 400);
  const renamed = await request('/systems/name', { gatewayId: '123', name: '  My home  ' }, 'PUT');
  assert.deepEqual(renamed.systems.map((s) => s.name), ['My home', null]);
  assert.equal((await nameFor(123)).name, 'My home');
  assert.equal((await request('/systems')).selectedGatewayId, '123');
  refreshStatus = 503;
  assert.equal((await request('/auth/refresh', {})).status, 502);
  assert.equal((await request('/systems')).status, 200);
  refreshStatus = 401;
  assert.equal((await request('/auth/refresh', {})).status, 401);
  assert.equal((await request('/systems')).status, 401);
  token = (await request('/auth/login', credentials)).appSessionToken;
  assert.equal((await request('/systems')).systems[0].name, 'My home');
  assert.equal((await request('/auth/logout', {})).status, 200);
  assert.equal((await request('/systems')).status, 401);
});
