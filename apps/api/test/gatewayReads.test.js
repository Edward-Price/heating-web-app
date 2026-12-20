const test = require('node:test');
const assert = require('node:assert/strict');
const { readGateway, invalidate, GatewayPaused } = require('../src/gatewayReads');
const { queueProviderOperation } = require('../src/providerClient');

test('dashboard and collector share recent values only for one account and gateway', async (t) => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const provider = { gatewayId: 'A', userId: 1, sessionId: 'web' };
  let calls = 0;
  const read = (key, options = {}) => readGateway({ ...provider, ...options }, {}, key, () => ++calls);
  for (const [key, lifetime] of [['state', 60000], ['name', 86400000], ['devices', 86400000], ['schedule:1', 1800000]]) {
    const first = await read(key);
    now += lifetime - 1;
    assert.equal(await read(key, { sessionId: 'collector' }), first);
    now++;
    assert.notEqual(await read(key), first);
    assert.notEqual(await read(key, { userId: 2 }), await read(key));
    assert.notEqual(await read(key, { gatewayId: 'B' }), await read(key));
  }
});

test('manual refresh bypasses cached readings and combines simultaneous reads', async () => {
  let calls = 0;
  const p = { gatewayId: 'C', userId: 1 };
  const read = (force) => readGateway(p, {}, 'state', () => ++calls, force);
  await read();
  const [a, b] = await Promise.all([read(true), read(true)]);
  assert.equal(a, b);
  assert.equal(calls, 2);
  invalidate(p, 'state');
  assert.equal((await read()).data, 3);
});

test('an old read cannot repopulate a cache invalidated after a write', async () => {
  const p = { gatewayId: 'D', userId: 1 };
  const old = readGateway(p, {}, 'state', () => 18);
  invalidate(p, 'state');
  await old;
  assert.equal((await readGateway(p, {}, 'state', () => 20)).data, 20);
});

test('timeouts pause queued and new background reads but manual refresh still works', async () => {
  const p = { gatewayId: 'E', userId: 1 };
  let queued;
  const previous = readGateway(p, {}, 'devices', (state) => {
    queued = state;
    return [];
  });
  await previous;
  await assert.rejects(readGateway(p, {}, 'state', (state) => {
    state.onTimeout();
    throw Error('timeout');
  }), /timeout/);
  assert.throws(() => queued.beforeRead(), GatewayPaused);
  await assert.rejects(readGateway(p, {}, 'schedule:1', () => 1), GatewayPaused);
  await readGateway(p, {}, 'state', () => 20, true);
  assert.equal((await readGateway(p, {}, 'schedule:1', () => 1)).data, 1);
});

test('queued heating commands precede manual and background reads', async () => {
  const calls = [];
  const session = {};
  const job = (id, priority) => queueProviderOperation(session, {}, () => calls.push(id), priority);
  await Promise.all([job('active', 0), job('schedule', 0), job('manual', 1), job('write'), job('write2')]);
  assert.deepEqual(calls, ['active', 'write', 'write2', 'manual', 'schedule']);
});
