import { useCallback, useEffect, useRef, useState } from 'react';

const CACHE = 'heating-dashboard-v1';
const EMPTY = { devices: [], stateByDeviceId: {}, connectionState: 'disconnected', notice: '' };

export function clearDashboardCache() {
  try {
    localStorage.removeItem(CACHE);
  } catch {
    // A blocked storage area should not prevent sign-out.
  }
}

function readSnapshot(gatewayId) {
  try {
    const data = JSON.parse(localStorage.getItem(CACHE));
    if (data?.gatewayId === gatewayId && Array.isArray(data.devices) && data.stateByDeviceId &&
        Date.now() - data.savedAt < 86400000) return data;
  } catch {
    clearDashboardCache();
  }
  return null;
}

function complete(devices, state) {
  return devices.length > 0 && devices.every(({ id, type }) => {
    const reading = state[id];
    return type === 'hotWater' ? typeof reading?.hotWaterOn === 'boolean'
      : Number.isFinite(reading?.currentTemp) && Number.isFinite(reading?.targetTemp);
  });
}

export function useDashboard(gatewayId, apiGet) {
  const [view, setView] = useState(EMPTY);
  const refresh = useRef(null);
  const loadDashboard = useCallback(() => refresh.current?.(), []);

  useEffect(() => {
    if (!gatewayId) {
      setView(EMPTY);
      return;
    }
    const snapshot = readSnapshot(gatewayId);
    let devices = snapshot?.devices || [];
    let stateByDeviceId = snapshot?.stateByDeviceId || {};
    let savedAt = snapshot?.savedAt;
    let stopped = false;
    let retryTimer;
    let running;
    let failures = 0;
    let failure = '';
    let needDevices = true;
    let needState = true;

    function publish(connectionState) {
      if (stopped) return;
      let notice = '';
      if (connectionState !== 'connected') {
        if (savedAt && needState) {
          notice = `Readings may be stale. Last updated ${new Date(savedAt).toLocaleString()}.`;
        }
        if (connectionState === 'error') notice += ' ' + (failure || 'Some data is unavailable.') + ' Retrying…';
      }
      setView({ gatewayId, devices, stateByDeviceId, connectionState, lastRefreshedAt: savedAt, notice: notice.trim() });
    }

    async function read() {
      clearTimeout(retryTimer);
      publish('loading');
      const results = await Promise.allSettled([
        needDevices && apiGet('/devices').then((data) => {
          if (stopped || !data.devices?.length) return;
          devices = data.devices.map(({ id, name, type }) => ({ id, name, type }));
          needDevices = false;
          publish('loading');
        }),
        needState && apiGet('/state').then((data) => {
          if (stopped || !Object.keys(data.stateByDeviceId || {}).length) return;
          stateByDeviceId = data.stateByDeviceId;
          needState = false;
          publish('loading');
        }),
      ]);
      if (stopped || results.some((r) => r.reason?.message === 'Unauthorized')) return;
      if (!needDevices && !complete(devices, stateByDeviceId)) needState = true;
      if (needDevices || needState) {
        failure = results.find((r) => r.status === 'rejected')?.reason?.message;
        publish('error');
        retryTimer = setTimeout(() => {
          if (!document.hidden) run();
        }, Math.min(3000 * 2 ** failures++, 60000));
        return;
      }
      failures = 0;
      savedAt = Date.now();
      publish('connected');
      try {
        localStorage.setItem(CACHE, JSON.stringify({ gatewayId, devices, stateByDeviceId, savedAt }));
      } catch {
        // Storage quota must not affect live readings.
      }
    }

    function run() {
      running = read().finally(() => { running = null; });
      return running;
    }

    refresh.current = async () => {
      // A write during startup needs a read after the in-flight request.
      if (running) await running;
      if (stopped || running) return running;
      needDevices = needState = true;
      failures = 0;
      return run();
    };
    run();
    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      refresh.current = null;
    };
  }, [gatewayId, apiGet]);

  return { ...(view.gatewayId === gatewayId ? view : EMPTY), loadDashboard };
}
