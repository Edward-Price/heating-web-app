// Only share successful reads between authenticated sessions for the same
// account and gateway. A provider without a user ID stays session-scoped.
const ttl = { devices: 86400000, name: 86400000, state: 60000, schedule: 1800000 };
const gateways = new Map();

function gateway(provider) {
  const key = JSON.stringify([provider.userId ? 'user' : 'session',
    String(provider.userId || provider.sessionId), provider.gatewayId]);
  if (!gateways.has(key)) {
    if (gateways.size >= 256) gateways.delete(gateways.keys().next().value);
    gateways.set(key, { entries: new Map(), failures: 0, retryAt: 0 });
  }
  return gateways.get(key);
}

class GatewayPaused extends Error {}

function invalidate(provider, key) {
  gateway(provider).entries.delete(key);
}

function readGateway(provider, state, key, load, force = false) {
  const group = gateway(provider);
  const entries = group.entries;
  const entry = entries.get(key);
  if (entry?.pending) {
    if (force) entry.force = true;
    return entry.pending;
  }
  if (!force && entry && Date.now() - entry.at < ttl[key.split(':')[0]]) {
    return Promise.resolve(entry);
  }

  // Check again when a queued read reaches the front. Another request may
  // have timed out since this one was submitted.
  function beforeRead() {
    if (!slot.force && Date.now() < group.retryAt) throw new GatewayPaused('Waiting for the heating gateway to recover.');
  }
  const queuedState = Object.create(state);
  queuedState.beforeRead = beforeRead;
  queuedState.next = () => state.next ? state.next() : ++state.sequence;
  queuedState.priority = force ? 1 : 0;
  queuedState.onTimeout = () => {
    group.failedKey = key;
    group.retryAt = Date.now() + Math.min(15000 * 2 ** group.failures++, 120000);
  };

  const slot = { force };
  const pending = Promise.resolve().then(() => {
    beforeRead();
    return load(queuedState);
  }).then((data) => {
    const result = { data, at: Date.now() };
    if (key === 'state' || group.failedKey === key) {
      group.failures = 0;
      group.retryAt = 0;
    }
    if (entries.get(key) === slot) {
      if (data === undefined) entries.delete(key);
      else entries.set(key, result);
    }
    return result;
  }).catch((err) => {
    if (entries.get(key) === slot) {
      if (entry) entries.set(key, entry);
      else entries.delete(key);
    }
    throw err;
  });
  slot.pending = pending;
  entries.set(key, slot);
  return pending;
}

module.exports = { readGateway, invalidate, GatewayPaused };
