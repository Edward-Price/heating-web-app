const crypto = require('crypto');

const { wsRequest } = require('./wsClient');

const REST_BASE = process.env.PROVIDER_REST_BASE || 'https://app.beanbag.online/api/UserRestAPI';
const WS_URL = process.env.PROVIDER_WS_URL || 'wss://app.beanbag.online/api/TransactionRestAPI/ConnectWebSocket';
const WS_PROTOCOL = process.env.PROVIDER_WS_PROTOCOL || 'BB-BO-01';

function md5Hex(input) {
  return crypto.createHash('md5').update(input).digest('hex').toLowerCase();
}

async function httpJson({ method, url, headers, body, timeoutMs = 10000 }) {
  if (typeof fetch === 'undefined') {
    throw new Error('Global fetch is unavailable. Use Node 20 as required by .nvmrc');
  }

  const response = await fetch(url, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: headers || {},
    body,
  });

  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch (_err) {
    parsed = text;
  }

  return {
    statusCode: response.status,
    body: parsed,
  };
}

async function login(email, password, oi = 1550005) {
  const payload = {
    ULC: {
      OI: oi,
      P: md5Hex(password),
      NT: 'SetLogin',
      UEI: email,
    },
  };

  const response = await httpJson({
    method: 'POST',
    url: `${REST_BASE}/LoginRequest`,
    headers: {
      'Content-Type': 'application/json',
      'Request-id': '1',
    },
    body: JSON.stringify(payload),
  });

  if (response.statusCode !== 200) {
    throw new Error(`Provider login failed: HTTP ${response.statusCode}`);
  }

  const body = response.body;
  if (!body || body.RI !== '1' || !body.D) {
    throw new Error('Provider login failed: invalid response');
  }

  const token = body.D.JT;
  const sessionId = String(body.D.SI || '');
  const systems = (Array.isArray(body.D.GD) ? body.D.GD : [])
    .map((gateway) => {
      const gatewayId = String((gateway && gateway.GMI) || '');
      if (!gatewayId) return null;
      return {
        gatewayId,
        name: gateway.HN || gateway.LI || gateway.DN || null,
        serialNumber: gateway && (gateway.GSN || gateway.SN)
          ? String(gateway.GSN || gateway.SN)
          : null,
        raw: gateway,
      };
    })
    .filter(Boolean);

  if (!token || !sessionId) {
    throw new Error('Provider login failed: missing JT/SI');
  }
  if (systems.length === 0) {
    throw new Error('Provider account has no heating systems available');
  }

  return {
    token,
    sessionId,
    gatewayId: null,
    systems,
    userId: body.D.UI || null,
    raw: body,
  };
}

function selectGateway(providerSession, gatewayId) {
  const requestedId = String(gatewayId || '');
  const system = (providerSession.systems || []).find((item) => item.gatewayId === requestedId);
  if (!system) {
    throw new Error('Heating system is not available for this account');
  }
  providerSession.gatewayId = system.gatewayId;
  return system;
}

function nextMessageId(providerSession, state) {
  const sequence = state.next ? state.next() : ++state.sequence;
  return `${providerSession.sessionId}-${sequence}`;
}

function refreshSession(providerSession) {
  return httpJson({
    method: 'POST',
    url: `${REST_BASE}/SessionRefresh`,
    headers: {
      Authorization: `Bearer ${providerSession.token}`,
      'Session-id': providerSession.sessionId,
      'Request-id': '1',
    },
  });
}

async function checkGatewayConnected(providerSession) {
  const url = `${REST_BASE}/IsGatewayConnected?gatewayMacId=${encodeURIComponent(providerSession.gatewayId)}`;
  try {
    const result = await httpJson({
      method: 'GET',
      url,
      timeoutMs: 2500,
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${providerSession.token}`,
        'Session-id': providerSession.sessionId,
        'Request-id': '1',
      },
    });
    console.log(`[api] gateway connectivity status=${result.statusCode}`);
  } catch (err) {
    console.warn('[api] IsGatewayConnected failed ->', err && err.message ? err.message : err);
  }
}

function buildPacket({ providerSession, SI, HI, payload, useStringGmi, omitPayload }) {
  const gmi = useStringGmi ? String(providerSession.gatewayId) : Number(providerSession.gatewayId);
  const header = { GMI: gmi, SI, HI };
  if (omitPayload) {
    return [header];
  }
  return [header, payload];
}

const requestQueues = new Map();

// Renewal rotates the bearer token. Queue it with socket operations, including
// operations from other HTTP requests that restored the same SQLite session.
function queueProviderOperation(providerSession, state, operation, priority = 2) {
  const key = state.queueKey || providerSession;
  let queue = requestQueues.get(key);
  const first = !queue;
  if (first) {
    queue = [];
    requestQueues.set(key, queue);
  }
  // Never interrupt an active operation. Preserve FIFO within each priority.
  async function drain() {
    while (queue.length) {
      const job = queue.shift();
      try { job.resolve(await job.operation()); }
      catch (error) { job.reject(error); }
    }
    requestQueues.delete(key);
  }
  return new Promise((resolve, reject) => {
    queue.push({ operation, priority, resolve, reject });
    queue.sort((a, b) => b.priority - a.priority);
    if (first) void drain();
  });
}

function sendProviderRequest(providerSession, state, options) {
  // Keep the requested gateway, but obtain credentials only when our turn starts.
  const gatewayId = providerSession.gatewayId;
  return queueProviderOperation(providerSession, state, async () => {
    state.beforeRead?.();
    async function send() {
      const current = state.current ? state.current() : providerSession;
      const requestSession = { ...current, gatewayId };
      if (options.keepaliveBeforeRead) {
        const ready = await sendProviderRequestNow(requestSession, state, {
          SI: 103, HI: 2, payload: [Math.floor(Date.now() / 1000)], timeoutMs: 5000,
        });
        if (ready && ready.E) return ready;
      }
      return sendProviderRequestNow(requestSession, state, options);
    }
    try {
      return await send();
    } catch (error) {
      if (error.message?.includes('WS request timeout')) state.onTimeout?.();
      // Beanbag closes sockets using an old token with 4001/856. Recover
      // inside the queue and replay only a read, never a heating command.
      if (!options.readOnly || !state.renew || error.closeCode !== 4001 || error.closeReason !== '856') throw error;
      await state.renew();
      return send();
    }
  }, state.priority ?? 2);
}

async function sendProviderRequestNow(providerSession, state, { SI, HI, payload, timeoutMs = 12000 }) {
  if (!providerSession.gatewayId) {
    throw new Error('No heating system selected');
  }
  const canOmitPayload = Array.isArray(payload) && payload.length === 0;

  const variants = payload === undefined ? [{ useStringGmi: false, omitPayload: true }] : [
    { useStringGmi: false, omitPayload: false },
    { useStringGmi: true, omitPayload: false },
  ];
  if (canOmitPayload) {
    variants.push({ useStringGmi: false, omitPayload: true });
    variants.push({ useStringGmi: true, omitPayload: true });
  }

  let lastErr = null;
  let lastErrorResponse = null;
  // Try alternate packet formats on explicit rejections, with one shared time budget.
  const deadline = Date.now() + timeoutMs;
  for (const variant of variants) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const request = {
      V: '1.0',
      DTS: Math.floor(Date.now() / 1000),
      I: nextMessageId(providerSession, state),
      M: 'Request',
      P: buildPacket({
        providerSession,
        SI,
        HI,
        payload,
        useStringGmi: variant.useStringGmi,
        omitPayload: variant.omitPayload,
      }),
    };

    try {
      const response = await wsRequest({
        wsUrl: WS_URL,
        subprotocol: WS_PROTOCOL,
        headers: {
          Authorization: `Bearer ${providerSession.token}`,
          'Session-id': providerSession.sessionId,
          'Request-id': '1',
        },
        request,
        timeoutMs: remaining,
      });
      if (response && response.E) {
        lastErrorResponse = response;
        continue;
      }
      return response;
    } catch (err) {
      if (err.closeCode === 4001 && err.closeReason === '856') throw err;
      lastErr = err;
      const msg = err && err.message ? err.message : String(err);
      const is708 = msg.includes('reason=708');
      const isTimeout = msg.includes('WS request timeout');
      const isEarlyClose = msg.includes('WS closed before response');
      if (isTimeout || (!is708 && !isEarlyClose)) throw err;
      if (is708 && variant === variants[0]) await checkGatewayConnected(providerSession);
    }
  }

  if (lastErrorResponse) return lastErrorResponse;
  throw lastErr || new Error('Provider request failed');
}

function getDeviceMetadata(providerSession, state, gatewayId) {
  // Metadata is a header-only read. Never change the session's selected gateway.
  return sendProviderRequest({ ...providerSession, gatewayId }, state, {
    readOnly: true, SI: 11, HI: 17, timeoutMs: 3000,
  });
}

async function getDevices(providerSession, state) {
  return sendProviderRequest(providerSession, state, {
    readOnly: true,
    keepaliveBeforeRead: true,
    SI: 11,
    HI: 49,
    payload: [],
  });
}

async function getState(providerSession, state) {
  return sendProviderRequest(providerSession, state, {
    readOnly: true,
    keepaliveBeforeRead: true,
    SI: 1,
    HI: 3,
    payload: [],
  });
}

async function writeZoneTargetTemp(providerSession, state, deviceId, tempC) {
  const scaled = Math.round(Number(tempC) * 10);
  return sendProviderRequest(providerSession, state, {
    SI: 15,
    HI: 2,
    payload: [Number(deviceId), { I: 1, V: scaled, OT: 1, D: 0 }],
  });
}

async function setHotWaterBoost(providerSession, state, deviceId, minutes) {
  const requestedMinutes = Number(minutes);
  const isOff = requestedMinutes === 0;
  const safeMinutes = isOff ? 0 : requestedMinutes;

  return sendProviderRequest(providerSession, state, {
    SI: 16,
    HI: 2,
    payload: [
      Number(deviceId),
      {
        I: 4,
        V: isOff ? 0 : 1,
        OT: isOff ? 0 : 2,
        D: safeMinutes,
      },
    ],
  });
}

async function getZoneSchedule(providerSession, state, zoneIdOrIndex) {
  // A timeout must never substitute a different zone's schedule.
  return sendProviderRequest(providerSession, state, {
    readOnly: true,
    SI: 17,
    HI: 22,
    payload: [Number(zoneIdOrIndex)],
  });
}

async function setZoneSchedule(providerSession, state, schedulePayload) {
  return sendProviderRequest(providerSession, state, {
    SI: 17,
    HI: 21,
    payload: schedulePayload,
    timeoutMs: 20000,
  });
}

async function timeTick(providerSession, state) {
  return sendProviderRequest(providerSession, state, {
    SI: 103,
    HI: 2,
    payload: [Math.floor(Date.now() / 1000)],
  });
}

async function getInstallations(providerSession) {
  return httpJson({
    method: 'GET',
    timeoutMs: 3000,
    url: `${REST_BASE}/GetInstallations`,
    headers: {
      Accept: '*/*',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${providerSession.token}`,
      'Session-id': providerSession.sessionId,
      'Request-id': '1',
    },
  });
}

async function getUserInformation(providerSession) {
  return httpJson({
    method: 'GET',
    url: `${REST_BASE}/GetUserInformation`,
    headers: {
      Accept: '*/*',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${providerSession.token}`,
      'Session-id': providerSession.sessionId,
      'Request-id': '1',
    },
  });
}

async function getHome(providerSession, gatewayId) {
  return httpJson({
    method: 'GET',
    timeoutMs: 3000,
    url: `${REST_BASE}/GetHome?GatewayMACID=${encodeURIComponent(gatewayId)}`,
    headers: {
      Accept: '*/*',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${providerSession.token}`,
      'Session-id': providerSession.sessionId,
      'Request-id': '1',
    },
  });
}

async function getUserList(providerSession) {
  return httpJson({
    method: 'GET',
    url: `${REST_BASE}/GetUserList`,
    headers: {
      Accept: '*/*',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${providerSession.token}`,
      'Session-id': providerSession.sessionId,
      'Request-id': '1',
    },
  });
}

module.exports = {
  login,
  refreshSession,
  queueProviderOperation,
  selectGateway,
  getDevices,
  getDeviceMetadata,
  getState,
  writeZoneTargetTemp,
  setHotWaterBoost,
  getUserInformation,
  getHome,
  getUserList,
  timeTick,
  getInstallations,
  getZoneSchedule,
  setZoneSchedule,
};
