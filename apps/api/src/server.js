const http = require('http');
const fs = require('fs');
const path = require('path');

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const text = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key || process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('\"') && value.endsWith('\"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadEnvFile(path.resolve(__dirname, '../../../.env'));
loadEnvFile(path.resolve(process.cwd(), '.env'));

const {
  login,
  refreshSession,
  queueProviderOperation,
  selectGateway,
  getDevices,
  getDeviceMetadata,
  getState,
  writeZoneTargetTemp,
  setHotWaterBoost,
  getZoneSchedule,
  setZoneSchedule,
  timeTick,
  getInstallations,
  getHome,
  getUserInformation,
  getUserList,
} = require('./providerClient');
const { readGateway, invalidate, GatewayPaused } = require('./gatewayReads');
const { sendJson, readJson } = require('./http');
const { connectionErrorMessage, providerReadErrorMessage } = require('./providerErrors');
const { appendSnapshot, queryZoneSeries } = require('./statsStore');
const {
  getSystemName,
  setSystemName,
  createSession,
  saveSession,
  deleteSession,
  extractTokenFromRequest,
  sanitizeProviderLogin,
  getSession,
  touchSession,
  stats,
} = require('./sessionStore');

const PORT = process.env.API_PORT ? Number(process.env.API_PORT) : 3001;
const STATS_POLL_MINUTES = process.env.STATS_POLL_MINUTES ? Number(process.env.STATS_POLL_MINUTES) : 15;
const STATS_PROVIDER_EMAIL = process.env.STATS_PROVIDER_EMAIL || '';
const STATS_PROVIDER_PASSWORD = process.env.STATS_PROVIDER_PASSWORD || '';
const STATS_PROVIDER_GATEWAY_ID = process.env.STATS_PROVIDER_GATEWAY_ID || '';
const ENABLE_DEBUG_PROVIDER_ROUTES = process.env.ENABLE_DEBUG_PROVIDER_ROUTES === '1';

const collectorState = {
  providerSession: null,
  seqState: { sequence: 0 },
  lastCollectedAt: null,
  failed: false,
};

function getStatsCollectionStatus(selectedGatewayId) {
  if (!STATS_PROVIDER_EMAIL || !STATS_PROVIDER_PASSWORD) return 'disabled';
  if (collectorState.failed) return 'error';
  const gatewayId = collectorState.providerSession?.gatewayId;
  if (gatewayId && gatewayId !== selectedGatewayId) return 'other-system';
  return collectorState.lastCollectedAt ? 'collecting' : 'waiting';
}

class SessionExpired extends Error {}
class RefreshFailed extends Error {}

function currentProvider(token) {
  const session = getSession(token);
  if (!session) throw new SessionExpired();
  return session.providerSession;
}

async function renewProvider(token, expectedToken) {
  const before = currentProvider(token);
  if (expectedToken && before.token !== expectedToken) return; // A queued renewal already succeeded.
  const result = await refreshSession(before);
  if (result.statusCode === 401) {
    deleteSession(token);
    throw new SessionExpired();
  }
  const data = result.body?.D;
  if (result.statusCode !== 200 || ![1, '1'].includes(result.body?.RI) ||
      typeof data?.JT !== 'string' || !data.JT || !data.SI ||
      (before.userId && String(data.UI) !== String(before.userId))) {
    throw new RefreshFailed('Unable to refresh the heating connection.');
  }
  // Preserve gateway/name updates made while Beanbag was responding. Never
  // recreate a session that was signed out while the refresh was in flight.
  const latest = currentProvider(token);
  latest.token = data.JT;
  latest.sessionId = String(data.SI);
  saveSession(token, latest);
}

function requireSession(req, res) {
  const token = extractTokenFromRequest(req);
  if (!token) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    return null;
  }

  const session = touchSession(token);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    return null;
  }

  session.seqState.current = () => currentProvider(token);
  session.seqState.renew = () => renewProvider(token);
  return { token, session };
}

// Debug routes are operational instrumentation only. They are never exposed in
// production: every /debug/* route requires ENABLE_DEBUG_PROVIDER_ROUTES=1.
function requireDebugRoutes(req, res) {
  if (!ENABLE_DEBUG_PROVIDER_ROUTES) {
    sendJson(res, 404, { ok: false, error: 'Not found' });
    return false;
  }
  return true;
}

function extractResponsePayload(message) {
  if (!message || typeof message !== 'object') return null;
  if (message.R !== undefined) return message.R;
  if (Array.isArray(message.P) && message.P.length > 1) return message.P[1];
  return null;
}

function parseInstallationSystems(result) {
  const body = result && result.body;
  const installations = body && Array.isArray(body.D) ? body.D : [];
  return installations
    .map((installation) => {
      const gateway = installation && installation.GI;
      const home = installation && installation.HD;
      const gatewayId = String((gateway && gateway.GMI) || '');
      if (!gatewayId) return null;
      return {
        gatewayId,
        name: typeof home?.HN === 'string' ? home.HN.trim() : null,
        serialNumber: gateway && gateway.GSN ? String(gateway.GSN) : null,
      };
    })
    .filter(Boolean);
}

function parseHomeName(result) {
  if (!result || result.statusCode !== 200 || !result.body) return null;
  const payload = result.body.D;
  const home = Array.isArray(payload) ? payload[0] : payload;
  if (!home || typeof home !== 'object') return null;
  for (const name of [home.H?.HN, home.HN, home.HD?.HN, home.name]) {
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return null;
}

async function listSystems(providerSession) {
  const byGatewayId = new Map(
    (providerSession.systems || []).map((system) => [system.gatewayId, {
      gatewayId: system.gatewayId,
      name: system.name,
      serialNumber: system.serialNumber || null,
    }])
  );

  try {
    const installationsResult = await getInstallations(providerSession);
    if (installationsResult.statusCode === 200) {
      for (const installation of parseInstallationSystems(installationsResult)) {
        const existing = byGatewayId.get(installation.gatewayId);
        if (existing) {
          existing.name = installation.name || existing.name;
          existing.serialNumber = installation.serialNumber || existing.serialNumber;
        }
      }
    }
  } catch (err) {
    console.warn('[api][systems] installation lookup failed', err && err.message ? err.message : err);
  }

  const systems = Array.from(byGatewayId.values());
  await resolveHomeNames(providerSession, systems);
  return systems;
}

// Older sessions cached gateway labels before we understood GetHome's D.H.HN.
// Only retry unresolved gateways, keeping the cached label on provider failures.
async function resolveHomeNames(providerSession, systems) {
  await Promise.allSettled(systems.filter((system) => !system.homeNameResolved).map(async (system) => {
    const name = parseHomeName(await getHome(providerSession, system.gatewayId));
    if (name) {
      system.name = name;
      system.homeNameResolved = true;
    }
  }));
}

function displaySystems(provider) {
  const collectorId = collectorState.providerSession?.gatewayId || STATS_PROVIDER_GATEWAY_ID;
  return provider.systems.map(({ gatewayId, name, serialNumber, deviceName }) => {
    const alias = getSystemName(provider.userId, gatewayId);
    // Older saved sessions may contain a generated "Heating system 1" label.
    const label = [deviceName, name].map((value) => typeof value === 'string' ? value.trim() : '')
      .find((value) => value && value !== serialNumber && value !== gatewayId && !/^Heating system \d+$/i.test(value));
    return {
      gatewayId, serialNumber, name: alias || label || null,
      canRename: Boolean(provider.userId),
      recordsStats: gatewayId === collectorId,
    };
  });
}

function parseDevices(providerResponse) {
  const payload = extractResponsePayload(providerResponse);
  if (!Array.isArray(payload)) return [];

  return payload
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const rawId = item.CN ?? item.I ?? item.ZN ?? item.id;
      const id = Number(rawId);
      if (!Number.isFinite(id)) return null;

      const zoneType = Number(item.ZT ?? item.zoneType ?? 0);
      return {
        id,
        name: String(item.ZNM || item.name || `Device ${id}`),
        type: zoneType === 1 ? 'hotWater' : 'zone',
        raw: item,
      };
    })
    .filter(Boolean);
}

function mapTemp(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.abs(n) > 60 ? n / 10 : n;
}

function mapBool(value) {
  const n = Number(value);
  if (Number.isFinite(n)) return n !== 0;
  if (typeof value === 'boolean') return value;
  return undefined;
}

function parseState(providerResponse) {
  const payload = extractResponsePayload(providerResponse);
  const blocks = payload && payload.V && Array.isArray(payload.V) ? payload.V : [];
  const byDeviceId = {};

  for (const block of blocks) {
    const deviceId = Number(block.I);
    if (!Number.isFinite(deviceId) || !Array.isArray(block.V)) continue;

    const next = byDeviceId[deviceId] || { deviceId };
    for (const char of block.V) {
      const charId = Number(char.I);
      if (charId === 1) next.targetTemp = mapTemp(char.V);
      if (charId === 2) next.currentTemp = mapTemp(char.V);
      if (charId === 3) next.heatingOn = mapBool(char.V);
      if (charId === 4) next.hotWaterOn = mapBool(char.V);
      if (charId === 6) next.mode = Number(char.V);
    }
    byDeviceId[deviceId] = next;
  }

  return byDeviceId;
}

class ReadFailed extends Error {}

function readDashboardPart({ providerSession, seqState }, part, fresh = false) {
  return readGateway(providerSession, seqState, part, async (state) => {
    const devices = part === 'devices';
    const response = await (devices ? getDevices : getState)(providerSession, state);
    const error = extractProviderError(response);
    if (error) throw new ReadFailed(providerReadErrorMessage(part, error));
    const result = devices ? parseDevices(response) : parseState(response);
    if (!Object.keys(result).length) throw new ReadFailed('No heating data received.');
    // Do not expose another session's WebSocket envelope through the shared cache.
    return { [devices ? 'devices' : 'stateByDeviceId']: result, providerResponse: { R: extractResponsePayload(response) } };
  }, fresh);
}

async function runStatsCollectorTick() {
  if (!STATS_PROVIDER_EMAIL || !STATS_PROVIDER_PASSWORD) {
    return;
  }

  try {
    if (!collectorState.providerSession) {
      collectorState.providerSession = await login(STATS_PROVIDER_EMAIL, STATS_PROVIDER_PASSWORD);
      const collectorGatewayId = STATS_PROVIDER_GATEWAY_ID
        || (collectorState.providerSession.systems[0] && collectorState.providerSession.systems[0].gatewayId);
      selectGateway(collectorState.providerSession, collectorGatewayId);
      collectorState.seqState = { sequence: 0 };
      console.log('[api][stats] collector logged in');
    }

    const { data: { devices } } = await readDashboardPart(collectorState, 'devices');
    const { data: { stateByDeviceId }, at } = await readDashboardPart(collectorState, 'state');

    const points = devices
      .filter((d) => d && (d.type === 'zone' || d.type === 'hotWater'))
      .map((d) => {
        const state = stateByDeviceId[d.id] || stateByDeviceId[String(d.id)] || {};
        return {
          deviceId: Number(d.id),
          name: d.name,
          type: d.type,
          currentTemp: state.currentTemp,
          targetTemp: state.targetTemp,
        };
      })
      .filter((p) => Number.isFinite(Number(p.currentTemp)) || Number.isFinite(Number(p.targetTemp)));

    const inserted = appendSnapshot({
      collectedAt: new Date(at).toISOString(),
      points,
    });

    if (!inserted) throw new Error('Provider returned no temperature readings for stats collection');
    collectorState.lastCollectedAt = new Date(at).toISOString();
    collectorState.failed = false;
    console.log(`[api][stats] collector wrote ${inserted} points`);
  } catch (err) {
    if (err instanceof GatewayPaused) return;
    collectorState.failed = true;
    collectorState.providerSession = null;
    collectorState.seqState = { sequence: 0 };
    console.warn('[api][stats] collector tick failed', err && err.message ? err.message : err);
  }
}

function extractProviderError(message) {
  if (!message || typeof message !== 'object' || !message.E || typeof message.E !== 'object') {
    return null;
  }
  const details = message.E.D && typeof message.E.D === 'object' ? message.E.D : {};
  const ec = Number(details.EC);
  const es = Number(details.ES);
  if (!Number.isFinite(ec) && !Number.isFinite(es)) {
    return { code: null, serviceId: null };
  }
  return {
    code: Number.isFinite(ec) ? ec : null,
    serviceId: Number.isFinite(es) ? es : null,
  };
}

function mapScheduleTemp(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 18;
  return Math.abs(n) > 60 ? n / 10 : n;
}

function normalizeDayEntries(entries) {
  const toHourPrecision = (minutes) => Math.round((Number(minutes) / 60) * 100) / 100;
  const points = Array.isArray(entries)
    ? entries
        .map((item) => ({ O: Number(item && item.O), T: item && item.T }))
        .filter((item) => Number.isFinite(item.O))
        .sort((a, b) => a.O - b.O)
    : [];

  const periods = [];
  for (let i = 0; i < points.length; i += 1) {
    const current = points[i];
    const next = points[i + 1];
    const startMin = Math.max(0, Math.min(1440, current.O));
    const endMin = Math.max(startMin, Math.min(1440, next ? next.O : 1440));
    if (startMin >= endMin) continue;
    const startHour = Math.max(0, Math.min(24, toHourPrecision(startMin)));
    let endHour = Math.max(startHour, Math.min(24, toHourPrecision(endMin)));
    if (endHour <= startHour) {
      endHour = Math.min(24, startHour + (10 / 60));
    }

    periods.push({
      start: startHour,
      end: endHour,
      temp: mapScheduleTemp(current.T),
    });
  }

  if (!periods.length) {
    return [{ start: 0, end: 24, temp: 18 }];
  }
  return periods;
}

function parseSchedule(providerResponse) {
  const payload = extractResponsePayload(providerResponse);
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? [payload]
      : [];

  const top = list.find((item) => item && typeof item === 'object' && Array.isArray(item.D)) || null;
  if (!top && !list.length) {
    return { scheduleId: null, week: [] };
  }

  const scheduleId = Number((top && top.I) ?? (list[0] && list[0].I));

  const isEntryPoint = (entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const o = Number(entry.O);
    return Number.isFinite(o);
  };

  const extractDayIndex = (entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const candidates = [entry.DI, entry.DW, entry.W, entry.DAY, entry.Day, entry.day, entry.N];
    for (const candidate of candidates) {
      const n = Number(candidate);
      if (!Number.isFinite(n)) continue;
      if (n >= 0 && n <= 6) return Math.floor(n);
      if (n >= 1 && n <= 7) return Math.floor(n - 1);
    }
    return null;
  };

  const mapWeek = (dayBlocks) => ({
    scheduleId,
    week: dayBlocks.slice(0, 7).map((day, idx) => ({
      dayIndex: idx,
      periods: normalizeDayEntries(day.D),
    })),
    writeShape: 'week-blocks',
  });

  // Shape A: top.D = [{ D:[{O,T}, ...] }, ...] (Mon..Sun)
  if (top && Array.isArray(top.D)) {
    const weekBlocks = top.D.filter((day) => day && typeof day === 'object' && Array.isArray(day.D));
    if (weekBlocks.length >= 7) {
      return mapWeek(weekBlocks);
    }
  }

  // Shape B: payload itself is day blocks, each with D:[{O,T},...]
  const listWeekBlocks = list.filter(
    (item) => item && typeof item === 'object' && Array.isArray(item.D) && item.D.some(isEntryPoint)
  );
  if (listWeekBlocks.length >= 7) {
    return mapWeek(listWeekBlocks);
  }

  // Shape C: flat entries in top.D
  if (top && Array.isArray(top.D) && top.D.length && top.D.every(isEntryPoint)) {
    const grouped = Array.from({ length: 7 }, () => []);
    let hasDayIndex = false;

    for (const entry of top.D) {
      const dayIndex = extractDayIndex(entry);
      if (dayIndex !== null) {
        grouped[dayIndex].push(entry);
        hasDayIndex = true;
      }
    }

    if (hasDayIndex) {
      return {
        scheduleId,
        week: grouped.map((entries, dayIndex) => ({
          dayIndex,
          periods: entries.length ? normalizeDayEntries(entries) : [{ start: 0, end: 24, temp: 18 }],
        })),
        writeShape: 'flat-stream',
      };
    }

    // Shape C2: flat weekly stream split by sentinel markers (O/T = 65535).
    const isSentinel = (entry) => {
      const o = Number(entry && entry.O);
      const t = Number(entry && entry.T);
      return (Number.isFinite(o) && o >= 65535) || (Number.isFinite(t) && t >= 65535);
    };

    const dayBuckets = [];
    let currentBucket = [];
    for (const entry of top.D) {
      if (isSentinel(entry)) {
        if (currentBucket.length) {
          dayBuckets.push(currentBucket);
          currentBucket = [];
        }
        continue;
      }
      currentBucket.push(entry);
    }
    if (currentBucket.length) {
      dayBuckets.push(currentBucket);
    }

    if (dayBuckets.length >= 2) {
      return {
        scheduleId,
        week: Array.from({ length: 7 }, (_v, dayIndex) => ({
          dayIndex,
          periods: dayBuckets[dayIndex]?.length ? normalizeDayEntries(dayBuckets[dayIndex]) : [{ start: 0, end: 24, temp: 18 }],
        })),
        writeShape: 'flat-stream',
      };
    }

    const shared = normalizeDayEntries(top.D);
    return {
      scheduleId,
      week: Array.from({ length: 7 }, (_v, dayIndex) => ({
        dayIndex,
        periods: shared,
      })),
      writeShape: 'flat-stream',
    };
  }

  return { scheduleId, week: [], writeShape: 'week-blocks' };
}

function toProviderScheduleTemp(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 180;
  if (Math.abs(n) <= 1) return Math.round(n);
  return Math.round(n * 10);
}

function normalizePeriodsForWrite(periods) {
  const normalized = Array.isArray(periods)
    ? periods
        .map((period) => ({
          start: Number(period && period.start),
          end: Number(period && period.end),
          temp: Number(period && period.temp),
        }))
        .filter((period) => Number.isFinite(period.start) && Number.isFinite(period.end) && Number.isFinite(period.temp))
        .map((period) => ({
          start: Math.max(0, Math.min(24, period.start)),
          end: Math.max(0, Math.min(24, period.end)),
          temp: period.temp,
        }))
        .filter((period) => period.end > period.start)
        .sort((a, b) => a.start - b.start)
    : [];

  if (!normalized.length) {
    return [{ O: 0, T: 180 }];
  }

  const entries = [];
  for (const period of normalized) {
    const offset = Math.max(0, Math.min(1440, Math.round(period.start * 60)));
    if (!entries.length || entries[entries.length - 1].O !== offset) {
      entries.push({ O: offset, T: toProviderScheduleTemp(period.temp) });
    } else {
      entries[entries.length - 1].T = toProviderScheduleTemp(period.temp);
    }
  }

  if (!entries.length) {
    return [{ O: 0, T: 180 }];
  }
  return entries;
}

function buildProviderWeekPayload(week) {
  return Array.from({ length: 7 }, (_v, dayIndex) => {
    const day = Array.isArray(week)
      ? week.find((item) => Number(item && item.dayIndex) === dayIndex)
      : null;
    return {
      D: normalizePeriodsForWrite(day && day.periods),
    };
  });
}

function buildProviderFlatPayload(week) {
  const allEntries = [];
  for (let dayIndex = 0; dayIndex < 7; dayIndex += 1) {
    const day = Array.isArray(week)
      ? week.find((item) => Number(item && item.dayIndex) === dayIndex)
      : null;
    const dayEntries = normalizePeriodsForWrite(day && day.periods);
    allEntries.push(...dayEntries);
    // Match provider read shape exactly: sentinel day separator after every day.
    allEntries.push({ O: 65535, T: 65535 });
  }
  return allEntries;
}

function buildScheduleWriteBody({ scheduleId, week, shape }) {
  const safeShape = shape === 'flat-stream' ? 'flat-stream' : 'week-blocks';
  return [{
    I: scheduleId,
    D: safeShape === 'flat-stream' ? buildProviderFlatPayload(week) : buildProviderWeekPayload(week),
  }];
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = req.url || '/';
    const pathOnly = reqUrl.split('?')[0] || '/';
    const searchParams = new URLSearchParams(reqUrl.includes('?') ? reqUrl.slice(reqUrl.indexOf('?') + 1) : '');

    if (req.method === 'OPTIONS') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && pathOnly === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'api',
        version: '0.4.0',
        now: new Date().toISOString(),
        runtime: {
          node: process.version,
          ...stats(),
        },
      });
      return;
    }

    if (req.method === 'POST' && pathOnly === '/auth/login') {
      const body = await readJson(req);
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';

      if (!email || !password) {
        sendJson(res, 400, { ok: false, error: 'email and password are required' });
        return;
      }

      const providerSession = await login(email, password);
      const systems = await listSystems(providerSession);
      providerSession.systems = systems;
      const appSessionToken = createSession(providerSession);

      sendJson(res, 200, {
        ok: true,
        appSessionToken,
        systems: displaySystems(providerSession),
        provider: {
          userId: providerSession.userId,
          sessionId: providerSession.sessionId,
          gatewayId: null,
          loginResponse: sanitizeProviderLogin(providerSession.raw),
        },
      });
      return;
    }

    if (req.method === 'POST' && pathOnly === '/auth/refresh') {
      const auth = requireSession(req, res);
      if (!auth) return;
      const { providerSession, seqState } = auth.session;
      await queueProviderOperation(providerSession, seqState, () => renewProvider(auth.token, providerSession.token));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathOnly === '/auth/logout') {
      const token = extractTokenFromRequest(req);
      if (token) deleteSession(token);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathOnly === '/debug/oi-scan') {
      if (!ENABLE_DEBUG_PROVIDER_ROUTES) {
        sendJson(res, 404, { ok: false, error: 'Not found' });
        return;
      }
      const body = await readJson(req);
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!email || !password) {
        sendJson(res, 400, { ok: false, error: 'email and password are required' });
        return;
      }

      const baseOi = 1550005;
      const offsets = [0, 1, -1, 2, -2, 3, -3, 5, -5, 10, -10, 100, -100];
      const oiValues = offsets.map((o) => baseOi + o);

      const results = [];
      for (const oi of oiValues) {
        try {
          const providerSession = await login(email, password, oi);
          selectGateway(providerSession, providerSession.systems[0].gatewayId);
          const seqState = { sequence: 0 };
          let devicesResponse;
          try {
            devicesResponse = await getDevices(providerSession, seqState);
          } catch (err) {
            results.push({ oi, loginOk: true, devicesError: err.message });
            continue;
          }
          const providerError = extractProviderError(devicesResponse);
          const devices = parseDevices(devicesResponse);
          results.push({
            oi,
            loginOk: true,
            gatewayId: providerSession.gatewayId,
            devicesError: providerError,
            deviceCount: devices.length,
          });
        } catch (err) {
          results.push({ oi, loginOk: false, error: err.message });
        }
      }

      sendJson(res, 200, { ok: true, results });
      return;
    }

    if (req.method === 'GET' && pathOnly === '/debug/time-tick') {
      if (!requireDebugRoutes(req, res)) return;
      const auth = requireSession(req, res);
      if (!auth) return;
      const providerResponse = await timeTick(auth.session.providerSession, auth.session.seqState);
      sendJson(res, 200, { ok: true, providerResponse });
      return;
    }

    if (req.method === 'GET' && pathOnly === '/debug/installations') {
      if (!requireDebugRoutes(req, res)) return;
      const auth = requireSession(req, res);
      if (!auth) return;
      const result = await getInstallations(auth.session.providerSession);
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (req.method === 'GET' && pathOnly === '/debug/user-info') {
      if (!requireDebugRoutes(req, res)) return;
      const auth = requireSession(req, res);
      if (!auth) return;
      const result = await getUserInformation(auth.session.providerSession);
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (req.method === 'GET' && pathOnly === '/debug/user-list') {
      if (!requireDebugRoutes(req, res)) return;
      const auth = requireSession(req, res);
      if (!auth) return;
      const result = await getUserList(auth.session.providerSession);
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (req.method === 'GET' && pathOnly === '/systems') {
      const auth = requireSession(req, res);
      if (!auth) return;
      let provider = auth.session.providerSession;
      if (provider.systems.some((system) => !system.homeNameResolved)) {
        await resolveHomeNames(provider, provider.systems);
        // A different tab may have switched gateways or signed out during the lookup.
        const current = requireSession(req, res);
        if (!current) return;
        const names = new Map(provider.systems.filter((s) => s.homeNameResolved).map((s) => [s.gatewayId, s.name]));
        provider = current.session.providerSession;
        for (const system of provider.systems) {
          if (!system.homeNameResolved && names.has(system.gatewayId)) {
            system.name = names.get(system.gatewayId);
            system.homeNameResolved = true;
          }
        }
        saveSession(auth.token, provider);
      }
      sendJson(res, 200, {
        ok: true,
        systems: displaySystems(provider),
        selectedGatewayId: provider.gatewayId,
      });
      return;
    }

    if (req.method === 'GET' && pathOnly === '/systems/name') {
      const auth = requireSession(req, res);
      if (!auth) return;
      const provider = auth.session.providerSession;
      const gatewayId = searchParams.get('gatewayId');
      const system = provider.systems.find((s) => s.gatewayId === gatewayId);
      if (!system) {
        sendJson(res, 404, { ok: false, error: 'Unknown system' });
        return;
      }
      if (!getSystemName(provider.userId, gatewayId) &&
          (!system.metadataAt || Date.now() - system.metadataAt > 86400000)) {
        const { data: metadata, at } = await readGateway({ ...provider, gatewayId }, auth.session.seqState,
          'name', async (state) => {
            const reply = await getDeviceMetadata(provider, state, gatewayId);
            const value = extractResponsePayload(reply);
            if (!reply.E && value && Object.hasOwn(value, 'N')) return { N: value.N };
            return undefined;
          });
        // A failed read says nothing about the name. An explicit blank clears it.
        if (metadata) {
          const current = requireSession(req, res);
          if (!current) return;
          const latest = current.session.providerSession;
          const target = latest.systems.find((s) => s.gatewayId === gatewayId);
          target.deviceName = typeof metadata.N === 'string' ? metadata.N.trim() : null;
          target.metadataAt = at;
          saveSession(auth.token, latest);
          system.deviceName = target.deviceName;
        }
      }
      const result = displaySystems(provider).find((s) => s.gatewayId === gatewayId);
      sendJson(res, 200, { ok: true, name: result.name });
      return;
    }

    if (req.method === 'PUT' && pathOnly === '/systems/name') {
      const body = await readJson(req);
      const auth = requireSession(req, res);
      if (!auth) return;
      const provider = auth.session.providerSession;
      const system = provider.systems.find((s) => s.gatewayId === String(body.gatewayId));
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!system || !provider.userId || !name || name.length > 60) {
        sendJson(res, 400, { ok: false, error: 'Choose an available system and enter a name of up to 60 characters.' });
        return;
      }
      setSystemName(provider.userId, system.gatewayId, name);
      sendJson(res, 200, { ok: true, systems: displaySystems(provider) });
      return;
    }

    if (req.method === 'POST' && pathOnly === '/systems/select') {
      const body = await readJson(req);
      const auth = requireSession(req, res);
      if (!auth) return;
      const gatewayId = typeof body.gatewayId === 'string' || typeof body.gatewayId === 'number'
        ? String(body.gatewayId)
        : '';
      if (!gatewayId) {
        sendJson(res, 400, { ok: false, error: 'gatewayId is required' });
        return;
      }

      try {
        const system = selectGateway(auth.session.providerSession, gatewayId);
        saveSession(auth.token, auth.session.providerSession);
        sendJson(res, 200, {
          ok: true,
          system: displaySystems(auth.session.providerSession).find((s) => s.gatewayId === system.gatewayId),
        });
      } catch (err) {
        sendJson(res, 404, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && (pathOnly === '/devices' || pathOnly === '/state')) {
      const auth = requireSession(req, res);
      if (!auth) return;
      const { data, at } = await readDashboardPart(auth.session, pathOnly.slice(1), searchParams.get('fresh') === '1');
      sendJson(res, 200, { ok: true, ...data, fetchedAt: at });
      return;
    }

    const zoneWriteMatch = pathOnly.match(/^\/zones\/(\d+)\/target-temp$/);
    if (req.method === 'POST' && zoneWriteMatch) {
      const auth = requireSession(req, res);
      if (!auth) return;

      const body = await readJson(req);
      const targetTemp = Number(body.targetTemp);
      if (!Number.isFinite(targetTemp)) {
        sendJson(res, 400, { ok: false, error: 'targetTemp must be a number' });
        return;
      }

      const deviceId = Number(zoneWriteMatch[1]);
      const providerResponse = await writeZoneTargetTemp(auth.session.providerSession, auth.session.seqState, deviceId, targetTemp);
      const providerError = extractProviderError(providerResponse);
      if (providerError) {
        sendJson(res, 502, {
          ok: false,
          error: `Provider rejected zone write (EC:${providerError.code ?? 'n/a'}, ES:${providerError.serviceId ?? 'n/a'})`,
          providerResponse,
        });
        return;
      }
      invalidate(auth.session.providerSession, 'state');
      sendJson(res, 200, { ok: true, providerResponse });
      return;
    }

    const zoneScheduleMatch = pathOnly.match(/^\/zones\/(\d+)\/schedule$/);
    if (req.method === 'GET' && zoneScheduleMatch) {
      const auth = requireSession(req, res);
      if (!auth) return;

      const zoneId = Number(zoneScheduleMatch[1]);
      const { providerSession, seqState } = auth.session;
      const { data, at } = await readGateway(providerSession, seqState, `schedule:${zoneId}`, async (state) => {
        const response = await getZoneSchedule(providerSession, state, zoneId);
        const parsed = parseSchedule(response);
        if (extractProviderError(response) || parsed.week.length !== 7) throw new ReadFailed('Provider schedule unavailable');
        return { scheduleId: parsed.scheduleId, week: parsed.week, providerResponse: { R: extractResponsePayload(response) } };
      });
      sendJson(res, 200, { ok: true, zoneId, ...data, fetchedAt: at });
      return;
    }

    const zoneScheduleDayWriteMatch = pathOnly.match(/^\/zones\/(\d+)\/schedule\/day\/(\d+)$/);
    if ((req.method === 'PUT' || req.method === 'POST') && zoneScheduleDayWriteMatch) {
      const auth = requireSession(req, res);
      if (!auth) return;

      const zoneId = Number(zoneScheduleDayWriteMatch[1]);
      const dayIndex = Number(zoneScheduleDayWriteMatch[2]);
      if (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex > 6) {
        sendJson(res, 400, { ok: false, error: 'dayIndex must be between 0 and 6' });
        return;
      }

      const body = await readJson(req);
      let scheduleId = Number(body.scheduleId);
      let week = Array.isArray(body.week) ? body.week : null;
      const currentResponse = await getZoneSchedule(auth.session.providerSession, auth.session.seqState, zoneId);
      const currentParsed = parseSchedule(currentResponse);

      if (!week) {
        week = currentParsed.week;
      }
      if (!Number.isFinite(scheduleId)) {
        scheduleId = Number(currentParsed.scheduleId);
      }

      if (!Array.isArray(week) || !Number.isFinite(scheduleId)) {
        sendJson(res, 400, { ok: false, error: 'Unable to resolve schedule week/scheduleId for save' });
        return;
      }

      const preferredShape = currentParsed.writeShape === 'flat-stream' ? 'flat-stream' : 'week-blocks';
      const fallbackShape = preferredShape === 'flat-stream' ? 'week-blocks' : 'flat-stream';
      const primaryPayload = buildScheduleWriteBody({ scheduleId, week, shape: preferredShape });
      let providerResponse = null;
      let providerError = null;
      const attemptedShapes = [preferredShape];
      let transportError = null;
      try {
        providerResponse = await setZoneSchedule(auth.session.providerSession, auth.session.seqState, primaryPayload);
        providerError = extractProviderError(providerResponse);
      } catch (err) {
        transportError = err;
      }

      if ((providerError && providerError.code === 4 && providerError.serviceId === 17) || transportError) {
        const fallbackPayload = buildScheduleWriteBody({ scheduleId, week, shape: fallbackShape });
        attemptedShapes.push(fallbackShape);
        try {
          const retryResponse = await setZoneSchedule(auth.session.providerSession, auth.session.seqState, fallbackPayload);
          const retryError = extractProviderError(retryResponse);
          if (!retryError) {
            providerResponse = retryResponse;
            providerError = null;
            transportError = null;
          } else {
            providerResponse = retryResponse;
            providerError = retryError;
            transportError = null;
          }
        } catch (retryTransportErr) {
          transportError = retryTransportErr;
        }
      }

      if (transportError) {
        sendJson(res, 502, {
          ok: false,
          error: transportError && transportError.message ? transportError.message : 'Provider schedule write transport failure',
          attemptedShapes,
        });
        return;
      }

      if (providerError) {
        sendJson(res, 502, {
          ok: false,
          error: `Provider rejected schedule write (EC:${providerError.code ?? 'n/a'}, ES:${providerError.serviceId ?? 'n/a'})`,
          attemptedShapes,
          providerResponse,
        });
        return;
      }

      invalidate(auth.session.providerSession, `schedule:${zoneId}`);
      invalidate(auth.session.providerSession, 'state');
      let parsed = { scheduleId, week };
      try {
        const updatedProviderResponse = await getZoneSchedule(auth.session.providerSession, auth.session.seqState, zoneId);
        parsed = parseSchedule(updatedProviderResponse);
      } catch (readbackErr) {
        console.warn('[api][schedule] readback failed after successful write', readbackErr && readbackErr.message ? readbackErr.message : readbackErr);
      }
      sendJson(res, 200, {
        ok: true,
        zoneId,
        dayIndex,
        scheduleId: parsed.scheduleId,
        week: parsed.week,
        providerResponse,
      });
      return;
    }

    const hwWriteMatch = pathOnly.match(/^\/hot-water\/(\d+)\/boost$/);
    if (req.method === 'POST' && hwWriteMatch) {
      const auth = requireSession(req, res);
      if (!auth) return;

      const body = await readJson(req);
      const minutes = Number(body.minutes);
      if (!Number.isFinite(minutes) || ![0, 60, 120].includes(minutes)) {
        sendJson(res, 400, { ok: false, error: 'minutes must be one of: 0, 60, 120' });
        return;
      }

      const deviceId = Number(hwWriteMatch[1]);
      const providerResponse = await setHotWaterBoost(auth.session.providerSession, auth.session.seqState, deviceId, minutes);
      const providerError = extractProviderError(providerResponse);
      if (providerError) {
        sendJson(res, 502, {
          ok: false,
          error: `Provider rejected hot-water write (EC:${providerError.code ?? 'n/a'}, ES:${providerError.serviceId ?? 'n/a'})`,
          providerResponse,
        });
        return;
      }
      invalidate(auth.session.providerSession, 'state');
      sendJson(res, 200, { ok: true, providerResponse });
      return;
    }

    const statsZoneMatch = pathOnly.match(/^\/stats\/zone\/(\d+)$/);
    if (req.method === 'GET' && statsZoneMatch) {
      const auth = requireSession(req, res);
      if (!auth) return;

      const zoneId = Number(statsZoneMatch[1]);
      const range = searchParams.get('range') === 'month' ? 'month' : 'day';
      const anchor = searchParams.get('anchor') || undefined;
      const tzOffsetMinutes = Number(searchParams.get('tzOffset') || 0);
      const series = queryZoneSeries({ zoneId, range, anchor, tzOffsetMinutes });
      sendJson(res, 200, {
        ok: true,
        ...series,
        collectionStatus: getStatsCollectionStatus(auth.session.providerSession.gatewayId),
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    if (err instanceof SessionExpired) {
      sendJson(res, 401, { ok: false, error: 'Session expired' });
      return;
    }
    if (err instanceof GatewayPaused) {
      sendJson(res, 503, { ok: false, error: err.message });
      return;
    }
    if (err instanceof RefreshFailed || err instanceof ReadFailed) {
      sendJson(res, 502, { ok: false, error: err.message });
      return;
    }
    console.warn('[api] request failed', req.method, (req.url || '/').split('?')[0], err?.message || String(err));
    sendJson(res, 500, {
      ok: false,
      error: connectionErrorMessage(err),
    });
  }
});

server.listen(PORT, () => {
  console.log(`[api] listening on http://localhost:${server.address().port}`);
  if (!STATS_PROVIDER_EMAIL || !STATS_PROVIDER_PASSWORD) {
    console.log('[api][stats] collector disabled (set STATS_PROVIDER_EMAIL and STATS_PROVIDER_PASSWORD)');
    return;
  }

  console.log(`[api][stats] collector interval=${STATS_POLL_MINUTES}m`);
  void runStatsCollectorTick();
  setInterval(() => {
    void runStatsCollectorTick();
  }, STATS_POLL_MINUTES * 60 * 1000);
});
