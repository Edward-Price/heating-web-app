import { clearDashboardCache, retryDelay, useDashboard } from './lib/useDashboard';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, CalendarDays, House } from 'lucide-react';
import { Button } from './components/ui/button';
import { Card } from './components/ui/card';
import { Input } from './components/ui/input';
import HomeScreen from './screens/HomeScreen';
import StatsScreen from './screens/StatsScreen';
import ScheduleScreen from './screens/ScheduleScreen';
import { zoneState, formatTemperature, mapConnectionStatus } from './lib/deviceUtils';
import { readApiResponse } from './lib/apiResponse';
import {
  createStatsConfig,
  shiftAnchor,
  getStatsDomainBounds,
  buildSeriesPath,
  buildSeriesCoordinates,
  buildSeriesAreaPath,
  formatStatsTimestamp,
  formatStatsAxisLabel,
} from './lib/statsUtils';
import {
  WEEK_DAYS,
  createEmptyWeekSchedule,
  isBinaryScheduleDevice,
} from './lib/scheduleUtils';

const API_BASE = import.meta.env.VITE_API_BASE || '/api';
const STORAGE_KEY = 'heating-web-session-token';
const THEME_STORAGE_KEY = 'heating-web-theme';
const DEBUG_LAYOUT_STORAGE_KEY = 'heating-web-debug-layout';
const EMPTY_SCHEDULE_NOTICE = { kind: 'neutral', text: '', dismissAt: null, zoneId: null, dayIndex: null };

function SystemCard({ system, disabled, onSelect, onRename }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    try {
      await onRename(draft.trim());
      setEditing(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="grid content-between gap-3">
      <div>
        {editing ? (
          <form onSubmit={save} className="grid gap-2">
            <Input autoFocus required maxLength={60} aria-label="System name" value={draft}
              onChange={(event) => setDraft(event.target.value)} />
            <div className="flex gap-2">
              <Button size="sm" disabled={saving || !draft.trim()}>{saving ? 'Saving…' : 'Save name'}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>Cancel</Button>
            </div>
            {error && <p role="alert" className="text-sm text-rose-600">{error}</p>}
          </form>
        ) : (
          <div className="flex items-center justify-between gap-2">
            {system.name ? <h2 className="break-words text-lg font-semibold text-foreground">{system.name}</h2> : (
              <p className="break-all font-medium">{system.serialNumber ? `Serial ${system.serialNumber}` : `Gateway ${system.gatewayId}`}</p>
            )}
            {system.canRename && (
              <Button variant="outline" size="sm" disabled={disabled}
                onClick={() => { setDraft(system.name || ''); setError(''); setEditing(true); }}>Rename</Button>
            )}
          </div>
        )}
        {system.recordsStats && <p className="mt-1 text-sm font-medium text-accent">Temperature history recorded here</p>}
        {(system.name || editing) && system.serialNumber && <p className="mt-1 text-sm text-muted">Serial {system.serialNumber}</p>}
        {(system.name || system.serialNumber || editing) && <p className="mt-1 break-all text-xs text-muted">Gateway {system.gatewayId}</p>}
      </div>
      <Button disabled={disabled || editing} onClick={onSelect}>Load this system</Button>
    </Card>
  );
}

export default function App() {
  const [debugLayoutEnabled, setDebugLayoutEnabled] = useState(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    const queryValue = params.get('debugLayout');
    if (queryValue === '1') return true;
    if (queryValue === '0') return false;
    return localStorage.getItem(DEBUG_LAYOUT_STORAGE_KEY) === '1';
  });
  const [sessionToken, setSessionToken] = useState(() => localStorage.getItem(STORAGE_KEY) || '');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [status, setStatus] = useState('Please sign in.');
  const [systems, setSystems] = useState([]);
  const [selectedSystemId, setSelectedSystemId] = useState(null);
  const [systemsLoading, setSystemsLoading] = useState(false);
  const [boosts, setBoosts] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('heating-water-boosts') || '{}');
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    } catch { return {}; }
  });
  useEffect(() => {
    try { localStorage.setItem('heating-water-boosts', JSON.stringify(boosts)); } catch { /* Keep tracking in memory if storage is unavailable. */ }
  }, [boosts]);
  const [selectedZoneId, setSelectedZoneId] = useState(null);
  const [targetDraft, setTargetDraft] = useState(20);
  const [menuOpen, setMenuOpen] = useState(false);
  const [theme, setTheme] = useState(() => localStorage.getItem(THEME_STORAGE_KEY) || 'light');
  const [activeTab, setActiveTab] = useState('home');
  const [scheduleZoneId, setScheduleZoneId] = useState(null);
  const [scheduleDayIndex, setScheduleDayIndex] = useState(null);
  const [scheduleByZone, setScheduleByZone] = useState({});
  const [savedScheduleByZone, setSavedScheduleByZone] = useState({});
  const [homeScheduleByZone, setHomeScheduleByZone] = useState({});
  const [scheduleIdByZone, setScheduleIdByZone] = useState({});
  const [scheduleLoadingByZone, setScheduleLoadingByZone] = useState({});
  const [scheduleSavingByZone, setScheduleSavingByZone] = useState({});
  const [scheduleNotice, setScheduleNotice] = useState(EMPTY_SCHEDULE_NOTICE);
  const [statsConfigByZone, setStatsConfigByZone] = useState({});
  const [statsSeriesByZone, setStatsSeriesByZone] = useState({});
  const [statsLoadingByZone, setStatsLoadingByZone] = useState({});
  const [statsHoverByZone, setStatsHoverByZone] = useState({});
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [statsPullDistance, setStatsPullDistance] = useState(0);
  const [isStatsRefreshing, setIsStatsRefreshing] = useState(false);
  const [layoutDebug, setLayoutDebug] = useState(null);
  const [layoutCopyStatus, setLayoutCopyStatus] = useState('');
  const currentToken = useRef(sessionToken);
  const [systemsAttempt, setSystemsAttempt] = useState(0);
  const scheduleReadAt = useRef(new Map());
  const [scheduleRefresh, setScheduleRefresh] = useState(0);
  const [scheduleUnavailable, setScheduleUnavailable] = useState({});
  const dialPointerIdRef = useRef(null);
  const scheduleScrollerRef = useRef(null);
  const contentRef = useRef(null);
  const pullStartYRef = useRef(null);
  const statsContentRef = useRef(null);
  const statsPullStartYRef = useRef(null);

  const clearClientSession = useCallback((message = 'Session expired. Please sign in again.') => {
    currentToken.current = '';
    clearDashboardCache();
    setSessionToken('');
    localStorage.removeItem(STORAGE_KEY);
    setActiveTab('home');
    setSystemsAttempt(0);
    setSelectedZoneId(null);
    setSystems([]);
    setSelectedSystemId(null);
    setSystemsLoading(false);
    setScheduleZoneId(null);
    setScheduleDayIndex(null);
    setMenuOpen(false);
    setScheduleByZone({});
    setSavedScheduleByZone({});
    setHomeScheduleByZone({});
    scheduleReadAt.current.clear();
    setScheduleIdByZone({});
    setScheduleLoadingByZone({});
    setScheduleSavingByZone({});
    setScheduleNotice(EMPTY_SCHEDULE_NOTICE);
    setStatsConfigByZone({});
    setStatsSeriesByZone({});
    setStatsLoadingByZone({});
    setStatsHoverByZone({});
    setStatus(message);
  }, []);

  const authHeaders = useCallback(() => ({
    'X-Session-Token': sessionToken,
    'Content-Type': 'application/json'
  }), [sessionToken]);

  const request = useCallback(async (method, path, body) => {
    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: authHeaders(),
      signal: AbortSignal.timeout(path === '/systems' || path === '/auth/refresh' ? 18000 : 60000),
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
    }).catch((err) => {
      if (err instanceof TypeError || err.name === 'TimeoutError') {
        throw new Error('Cannot reach the home server. Check your network or Tailscale.');
      }
      throw err;
    });
    if (sessionToken !== currentToken.current) throw new Error('Unauthorized');
    return readApiResponse(res, clearClientSession);
  }, [authHeaders, clearClientSession, sessionToken]);

  const apiGet = useCallback((path) => request('GET', path), [request]);
  const apiPost = useCallback((path, body) => request('POST', path, body), [request]);
  const apiPut = useCallback((path, body) => request('PUT', path, body), [request]);

  const { devices, stateByDeviceId, connectionState, notice, lastRefreshedAt, loadDashboard } =
    useDashboard(selectedSystemId, apiGet);

  const loadSystems = useCallback(() => setSystemsAttempt((n) => n + 1), []);
  useEffect(() => {
    if (!sessionToken || systems.length) return;
    let stopped = false;
    let timer;
    setSystemsLoading(true);
    setStatus('Loading heating systems...');
    const start = setTimeout(() => {
      apiGet('/systems').then((result) => {
        if (stopped) return;
        const fetched = result.systems || [];
        if (!fetched.length) throw new Error('No heating systems found.');
        setSystems(fetched);
        setSelectedSystemId(result.selectedGatewayId ? String(result.selectedGatewayId) : null);
        setStatus(result.selectedGatewayId ? '' : 'Choose a heating system.');
      }).catch((err) => {
        if (stopped || err.message === 'Unauthorized') return;
        setStatus(`System load failed. ${err.message} Retrying…`);
        timer = setTimeout(loadSystems, retryDelay(systemsAttempt));
      }).finally(() => {
        if (!stopped) setSystemsLoading(false);
      });
    }, 0);
    return () => {
      stopped = true;
      clearTimeout(start);
      clearTimeout(timer);
    };
  }, [sessionToken, systems.length, systemsAttempt, apiGet, loadSystems]);

  // Resolve labels separately so an offline gateway cannot block the picker.
  const visibleGateways = JSON.stringify(selectedSystemId ? [selectedSystemId] : systems.map((s) => s.gatewayId));
  useEffect(() => {
    if (!sessionToken) return;
    let stopped = false;
    let retry;
    async function refreshNames(ids, attempt = 0) {
      const failed = [];
      for (const id of ids) {
        if (stopped) return;
        try {
          const { name } = await apiGet(`/systems/name?gatewayId=${encodeURIComponent(id)}`);
          if (stopped) return;
          setSystems((prev) => prev.map((s) => s.gatewayId === id ? { ...s, name } : s));
        } catch (err) {
          if (stopped || err.message === 'Unauthorized') return;
          failed.push(id);
        }
      }
      if (!stopped && failed.length && attempt < 3) {
        retry = setTimeout(() => refreshNames(failed, attempt + 1), retryDelay(attempt));
      }
    }
    void refreshNames(JSON.parse(visibleGateways));
    return () => { stopped = true; clearTimeout(retry); };
  }, [apiGet, sessionToken, visibleGateways]);

  const zones = useMemo(() => devices.filter((d) => d.type === 'zone'), [devices]);
  const scheduleDevices = useMemo(() => devices, [devices]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem(DEBUG_LAYOUT_STORAGE_KEY, debugLayoutEnabled ? '1' : '0');
  }, [debugLayoutEnabled]);


  const collectLayoutSnapshot = useCallback(() => {
    if (!debugLayoutEnabled) return null;

    const toRect = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        height: Math.round(rect.height),
      };
    };

    const probe = document.createElement('div');
    probe.style.position = 'fixed';
    probe.style.visibility = 'hidden';
    probe.style.pointerEvents = 'none';
    probe.style.paddingTop = 'env(safe-area-inset-top)';
    probe.style.paddingBottom = 'env(safe-area-inset-bottom)';
    document.body.appendChild(probe);
    const probeStyle = getComputedStyle(probe);
    const safeAreaTop = probeStyle.paddingTop;
    const safeAreaBottom = probeStyle.paddingBottom;
    probe.remove();

    const main = document.querySelector('main');
    const nav = document.querySelector('nav');
    const root = document.getElementById('root');
    const snapshot = {
      timestamp: new Date().toISOString(),
      activeTab,
      standalone: window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true,
      ua: window.navigator.userAgent,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      visualViewportHeight: window.visualViewport?.height ?? null,
      visualViewportOffsetTop: window.visualViewport?.offsetTop ?? null,
      docClientHeight: document.documentElement.clientHeight,
      safeAreaTop,
      safeAreaBottom,
      mainRect: toRect(main),
      navRect: toRect(nav),
      rootRect: toRect(root),
    };
    setLayoutDebug(snapshot);
    return snapshot;
  }, [activeTab, debugLayoutEnabled]);

  useEffect(() => {
    if (!debugLayoutEnabled) return undefined;

    const refresh = () => {
      window.requestAnimationFrame(() => {
        collectLayoutSnapshot();
      });
    };

    refresh();
    window.addEventListener('resize', refresh);
    window.addEventListener('orientationchange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    window.addEventListener('visibilitychange', refresh);
    window.visualViewport?.addEventListener('resize', refresh);

    return () => {
      window.removeEventListener('resize', refresh);
      window.removeEventListener('orientationchange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('visibilitychange', refresh);
      window.visualViewport?.removeEventListener('resize', refresh);
    };
  }, [collectLayoutSnapshot, debugLayoutEnabled]);

  useEffect(() => {
    if (!layoutCopyStatus) return undefined;
    const timeoutId = window.setTimeout(() => setLayoutCopyStatus(''), 1800);
    return () => window.clearTimeout(timeoutId);
  }, [layoutCopyStatus]);

  useEffect(() => {
    if (!Number.isFinite(Number(scheduleNotice.dismissAt))) return undefined;
    const delay = Math.max(0, Number(scheduleNotice.dismissAt) - Date.now());
    const timeoutId = window.setTimeout(() => {
      setScheduleNotice((prev) => {
        if (prev.dismissAt !== scheduleNotice.dismissAt) return prev;
        return EMPTY_SCHEDULE_NOTICE;
      });
    }, delay);
    return () => window.clearTimeout(timeoutId);
  }, [scheduleNotice.dismissAt]);

  useEffect(() => {
    if (!sessionToken) return;
    let lastRefresh = Date.now();
    function renew() {
      if (document.hidden || Date.now() - lastRefresh < 5 * 60000) return;
      lastRefresh = Date.now();
      // Only a confirmed 401 should end the session on a flaky connection.
      apiPost('/auth/refresh').catch(() => {});
    }
    // Do not invalidate a working token on every page load. A rejected
    // read can renew immediately on the server, even after a long absence.
    const interval = setInterval(renew, 10 * 60000);
    document.addEventListener('visibilitychange', renew);
    window.addEventListener('online', renew);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', renew);
      window.removeEventListener('online', renew);
    };
  }, [sessionToken, apiPost]);

  useEffect(() => {
    if (!sessionToken) return;
    let lastResume = 0;
    function resume(event) {
      if (document.hidden || (event.type === 'pageshow' && !event.persisted)) return;
      if (Date.now() - lastResume < 1500) return;
      lastResume = Date.now();
      if (selectedSystemId) {
        void loadDashboard();
        setScheduleRefresh((n) => n + 1);
      } else if (!systems.length) loadSystems();
    }
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', resume);
    };
  }, [sessionToken, selectedSystemId, systems.length, loadSystems, loadDashboard]);

  useEffect(() => {
    if (!zones.length) return;
    setStatsConfigByZone((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const zone of zones) {
        const key = String(zone.id);
        if (!next[key]) {
          next[key] = createStatsConfig('day');
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [zones]);

  const selectedZone = useMemo(
    () => devices.find((d) => d.type === 'zone' && Number(d.id) === Number(selectedZoneId)) || null,
    [devices, selectedZoneId]
  );

  const loggedIn = Boolean(sessionToken);

  async function onLogin(event) {
    event.preventDefault();
    try {
      setStatus('Signing in...');
      const res = await fetch(`${API_BASE}/auth/login`, {
        method: 'POST',
        signal: AbortSignal.timeout(20000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password })
      });
      const data = await readApiResponse(res);
      clearDashboardCache();
      currentToken.current = data.appSessionToken;
      setSessionToken(data.appSessionToken);
      setPassword('');
      localStorage.setItem(STORAGE_KEY, data.appSessionToken);
      setSystems(Array.isArray(data.systems) ? data.systems : []);
      setSelectedSystemId(null);
      setStatus('Choose a heating system.');
    } catch (err) {
      setStatus(`Login failed: ${String(err.message || err)}`);
    }
  }

  async function onLogout() {
    try {
      if (sessionToken) {
        await fetch(`${API_BASE}/auth/logout`, { method: 'POST', headers: authHeaders(), signal: AbortSignal.timeout(5000) });
      }
    } catch (_err) {
      // ignore
    }
    clearClientSession('Logged out.');
  }

  async function onSelectSystem(gatewayId) {
    const system = systems.find((item) => String(item.gatewayId) === String(gatewayId));
    setSystemsLoading(true);
    try {
      setStatus(`Loading ${system?.name || 'heating system'}...`);
      await apiPost('/systems/select', { gatewayId: String(gatewayId) });
      setSelectedSystemId(String(gatewayId));
      setSelectedZoneId(null);
      setScheduleZoneId(null);
      setScheduleDayIndex(null);
      setScheduleByZone({});
      setSavedScheduleByZone({});
      setHomeScheduleByZone({});
      scheduleReadAt.current.clear();
      setScheduleIdByZone({});
      setStatsConfigByZone({});
      setStatsSeriesByZone({});
      setStatsLoadingByZone({});
      setStatsHoverByZone({});
      setActiveTab('home');
      setStatus('');
    } catch (err) {
      setSelectedSystemId(null);
      setStatus(`System selection failed: ${String(err.message || err)}`);
    } finally {
      setSystemsLoading(false);
    }
  }

  function onChangeSystem() {
    setMenuOpen(false);
    setStatsSeriesByZone({});
    setSelectedSystemId(null);
    setSelectedZoneId(null);
    setHomeScheduleByZone({});
    scheduleReadAt.current.clear();
    setActiveTab('home');
    setStatus('Choose a heating system.');
  }

  async function writeTarget(zoneId, temp) {
    try {
      setStatus(`Setting ${temp.toFixed(1)}°C...`);
      await apiPost(`/zones/${zoneId}/target-temp`, { targetTemp: Number(temp) });
      await loadDashboard('afterWrite');
      setStatus(`Target updated to ${temp.toFixed(1)}°C.`);
    } catch (err) {
      setStatus(`Zone write failed: ${String(err.message || err)}`);
    }
  }

  async function writeHotWater(deviceId, minutes) {
    try {
      const label = minutes === 0 ? 'Turning hot water off...' : `Starting hot water boost (${minutes} min)...`;
      setStatus(label);
      const startedAt = Date.now();
      await apiPost(`/hot-water/${deviceId}/boost`, { minutes });
      const key = `${selectedSystemId}:${deviceId}`;
      setBoosts((prev) => {
        const next = { ...prev };
        if (minutes === 0) delete next[key];
        else next[key] = { startedAt, endsAt: startedAt + minutes * 60000 };
        return next;
      });
      await loadDashboard('afterWrite');
      setStatus('');
    } catch (err) {
      setStatus(`Hot water write failed: ${String(err.message || err)}`);
    }
  }


  function toggleTheme() {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }


  function onSelectTab(tab) {
    setActiveTab(tab);
    if (tab === 'home') {
      setStatus('');
    }
  }

  async function fetchZoneStats(zoneId, overrideConfig) {
    const key = String(zoneId);
    const config = overrideConfig || statsConfigByZone[key] || createStatsConfig('day');
    const range = config.range === 'month' ? 'month' : 'day';
    const anchor = config.anchor;

    setStatsLoadingByZone((prev) => ({ ...prev, [key]: true }));
    try {
      const qs = new URLSearchParams({ range, anchor, tzOffset: String(new Date().getTimezoneOffset()) }).toString();
      const res = await apiGet(`/stats/zone/${zoneId}?${qs}`);
      const points = Array.isArray(res.points) ? res.points : [];
      setStatsSeriesByZone((prev) => ({
        ...prev,
        [key]: {
          zoneId: Number(zoneId),
          range,
          anchor,
          points,
          from: res.from || null,
          to: res.to || null,
          collectionStatus: res.collectionStatus || null,
        },
      }));
    } catch (err) {
      setStatsSeriesByZone((prev) => ({
        ...prev,
        [key]: { range, anchor, points: [], error: String(err.message || err) },
      }));
    } finally {
      setStatsLoadingByZone((prev) => ({ ...prev, [key]: false }));
    }
  }

  useEffect(() => {
    if (activeTab !== 'stats' || !zones.length) return;
    for (const zone of zones) {
      const key = String(zone.id);
      if (!statsSeriesByZone[key]) {
        const config = statsConfigByZone[key] || createStatsConfig('day');
        void fetchZoneStats(zone.id, config);
      }
    }
  }, [activeTab, zones, statsSeriesByZone, statsConfigByZone]);

  // Schedules are fetched read-only for the home screen's "next change" card, separately from the
  // schedule editor's draft state so unsaved edits never leak onto the home screen.
  const zoneIds = connectionState === 'connected' ? zones.map((zone) => zone.id).join(',') : '';
  useEffect(() => {
    if (activeTab !== 'home' || !selectedSystemId || !zoneIds) return;
    let stopped = false;
    const timers = new Map();
    async function readSchedule(key, attempt = 0) {
      if (stopped || document.hidden) return;
      if (Date.now() - (scheduleReadAt.current.get(key) || 0) < 30 * 60000) return;
      try {
        const res = await apiGet(`/zones/${key}/schedule`);
        if (stopped) return;
        if (!Array.isArray(res.week) || res.week.length !== 7) throw new Error('Missing schedule');
        const week = normalizeScheduleWeekPayload(res.week);
        scheduleReadAt.current.set(key, res.fetchedAt || Date.now());
        setHomeScheduleByZone((prev) => ({ ...prev, [key]: week }));
        setScheduleUnavailable((prev) => ({ ...prev, [key]: false }));
      } catch (err) {
        if (stopped || err.message === 'Unauthorized') return;
        setScheduleUnavailable((prev) => ({ ...prev, [key]: true }));
        timers.set(key, setTimeout(() => readSchedule(key, attempt + 1), retryDelay(attempt)));
      }
    }
    setScheduleUnavailable({});
    zoneIds.split(',').forEach((key) => readSchedule(key));
    return () => {
      stopped = true;
      timers.forEach(clearTimeout);
    };
  }, [activeTab, selectedSystemId, zoneIds, scheduleRefresh, apiGet]);

  useEffect(() => {
    if (activeTab !== 'schedule' || scheduleZoneId !== null || !scheduleDevices.length) return;
    void openScheduleZone(scheduleDevices[0].id);
  }, [activeTab, scheduleZoneId, scheduleDevices]);

  function setZoneStatsRange(zoneId, range) {
    const key = String(zoneId);
    const nextConfig = createStatsConfig(range);
    setStatsConfigByZone((prev) => ({ ...prev, [key]: nextConfig }));
    void fetchZoneStats(zoneId, nextConfig);
  }

  function shiftZoneStats(zoneId, delta) {
    const key = String(zoneId);
    const currentConfig = statsConfigByZone[key] || createStatsConfig('day');
    const nextConfig = {
      ...currentConfig,
      anchor: shiftAnchor(currentConfig.anchor, currentConfig.range, delta),
    };
    setStatsConfigByZone((prev) => ({ ...prev, [key]: nextConfig }));
    void fetchZoneStats(zoneId, nextConfig);
  }

  function getZoneSchedule(zoneId) {
    return scheduleByZone[String(zoneId)] || createEmptyWeekSchedule();
  }


  function cloneWeekSchedule(week) {
    const sourceWeek = Array.isArray(week) ? week : createEmptyWeekSchedule();
    return sourceWeek.map((day, dayIndex) => ({
      day: day && day.day ? day.day : WEEK_DAYS[dayIndex],
      periods: Array.isArray(day && day.periods) ? day.periods.map((period) => ({ ...period })) : [],
    }));
  }

  function showScheduleNotice(zoneId, dayIndex, kind, text, autoDismissMs = null) {
    setScheduleNotice({
      kind,
      text,
      zoneId: Number(zoneId),
      dayIndex: Number(dayIndex),
      dismissAt: Number.isFinite(Number(autoDismissMs)) ? Date.now() + Number(autoDismissMs) : null,
    });
  }

  function dismissScheduleNotice() {
    setScheduleNotice(EMPTY_SCHEDULE_NOTICE);
  }

  function clearScheduleNoticeForContext(zoneId, dayIndex) {
    setScheduleNotice((prev) => {
      if (Number(prev.zoneId) !== Number(zoneId) || Number(prev.dayIndex) !== Number(dayIndex)) {
        return prev;
      }
      if (prev.kind === 'saving') {
        return prev;
      }
      return EMPTY_SCHEDULE_NOTICE;
    });
  }

  function normalizePeriodsForCompare(periods) {
    return (Array.isArray(periods) ? periods : [])
      .map((period) => ({
        start: Number(period && period.start),
        end: Number(period && period.end),
        temp: Number(period && period.temp),
      }))
      .filter((period) => Number.isFinite(period.start) && Number.isFinite(period.end) && Number.isFinite(period.temp))
      .map((period) => ({
        start: Math.round(period.start * 100) / 100,
        end: Math.round(period.end * 100) / 100,
        temp: Math.round(period.temp * 100) / 100,
      }))
      .sort((a, b) => a.start - b.start);
  }

  function areSchedulePeriodsEqual(leftPeriods, rightPeriods) {
    const left = normalizePeriodsForCompare(leftPeriods);
    const right = normalizePeriodsForCompare(rightPeriods);
    return JSON.stringify(left) === JSON.stringify(right);
  }

  function areScheduleWeeksEqual(leftWeek, rightWeek) {
    const getPeriods = (week, dayIndex) => {
      if (!Array.isArray(week)) return [];
      const day =
        week.find((item) => Number(item && item.dayIndex) === dayIndex)
        || week[dayIndex]
        || null;
      return Array.isArray(day && day.periods) ? day.periods : [];
    };

    for (let dayIndex = 0; dayIndex < 7; dayIndex += 1) {
      if (!areSchedulePeriodsEqual(getPeriods(leftWeek, dayIndex), getPeriods(rightWeek, dayIndex))) {
        return false;
      }
    }
    return true;
  }

  function updateDayPeriods(zoneId, dayIndex, updater) {
    const zoneKey = String(zoneId);
    clearScheduleNoticeForContext(zoneId, dayIndex);
    setScheduleByZone((prev) => {
      const currentWeek = prev[zoneKey] || createEmptyWeekSchedule();
      const nextWeek = currentWeek.map((day, idx) => {
        if (idx !== dayIndex) return day;
        return { ...day, periods: updater(day.periods) };
      });
      return { ...prev, [zoneKey]: nextWeek };
    });
  }


  function setSchedulePeriodValue(zoneId, dayIndex, periodIndex, nextValue) {
    updateDayPeriods(zoneId, dayIndex, (periods) =>
      periods.map((period, idx) => (idx === periodIndex ? { ...period, temp: nextValue } : period))
    );
  }



  // Splits whichever period contains `atHour` so a new change point starts there, inheriting its value.
  function insertSchedulePeriod(zoneId, dayIndex, atHour) {
    updateDayPeriods(zoneId, dayIndex, (periods) => {
      const idx = periods.findIndex((period) => period.start < atHour && atHour < period.end);
      if (idx === -1) return periods;
      const next = periods.map((period) => ({ ...period }));
      const target = next[idx];
      next.splice(idx, 1, { ...target, end: atHour }, { ...target, start: atHour, colorIndex: 0 });
      return next;
    });
  }

  function removeSchedulePeriod(zoneId, dayIndex, periodIndex) {
    updateDayPeriods(zoneId, dayIndex, (periods) => {
      if (periods.length <= 1) return periods;
      const next = periods.map((period) => ({ ...period }));
      const removed = next[periodIndex];
      if (!removed) return periods;

      if (periodIndex === 0) {
        next[1] = { ...next[1], start: removed.start };
      } else if (periodIndex === next.length - 1) {
        next[periodIndex - 1] = { ...next[periodIndex - 1], end: removed.end };
      } else {
        next[periodIndex - 1] = { ...next[periodIndex - 1], end: removed.end };
      }
      next.splice(periodIndex, 1);
      return next;
    });
  }

  function setSchedulePeriodStart(zoneId, dayIndex, periodIndex, nextStart) {
    updateDayPeriods(zoneId, dayIndex, (periods) => {
      const next = periods.map((period) => ({ ...period }));
      if (periodIndex < 0 || periodIndex >= next.length) {
        return periods;
      }
      const current = next[periodIndex];
      if (!current) return periods;
      const previous = next[periodIndex - 1];
      const step = 10 / 60;
      const minStart = previous ? previous.start + step : 0;
      const maxStart = current.end - step;
      const start = Math.max(minStart, Math.min(maxStart, Number(nextStart)));
      if (!Number.isFinite(start)) return periods;

      if (previous) {
        previous.end = start;
      }
      current.start = start;
      return next;
    });
  }


  function selectedScheduleZone() {
    if (!scheduleZoneId) return null;
    return scheduleDevices.find((z) => Number(z.id) === Number(scheduleZoneId)) || null;
  }

  function normalizeScheduleWeekPayload(weekPayload) {
    if (!Array.isArray(weekPayload)) {
      return createEmptyWeekSchedule();
    }

    const STEP_MINUTES = 10;
    const MINUTES_PER_HOUR = 60;
    const DAY_MINUTES = 24 * MINUTES_PER_HOUR;
    const snapHourToStep = (hourValue) => {
      const totalMinutes = Math.round(Number(hourValue) * MINUTES_PER_HOUR);
      if (!Number.isFinite(totalMinutes)) return NaN;
      const snappedMinutes = Math.round(totalMinutes / STEP_MINUTES) * STEP_MINUTES;
      const clampedMinutes = Math.max(0, Math.min(DAY_MINUTES, snappedMinutes));
      return clampedMinutes / MINUTES_PER_HOUR;
    };

    return WEEK_DAYS.map((day, dayIndex) => {
      const source = weekPayload.find((item) => Number(item && item.dayIndex) === dayIndex) || {};
      const periods = Array.isArray(source.periods) ? source.periods : [];
      const normalizedPeriods = periods
        .map((period, idx) => {
          const start = snapHourToStep(period.start);
          const endRaw = snapHourToStep(period.end);
          const end = Number.isFinite(start) && Number.isFinite(endRaw) ? Math.max(start, endRaw) : NaN;
          const temp = Number(period.temp);
          return {
            start: Number.isFinite(start) ? start : 0,
            end: Number.isFinite(end) ? end : 24,
            temp: Number.isFinite(temp) ? temp : 18,
            colorIndex: idx,
          };
        })
        .filter((p) => p.end > p.start);

      return {
        day,
        periods: normalizedPeriods.length ? normalizedPeriods : [{ start: 0, end: 24, temp: 18, colorIndex: 0 }],
      };
    });
  }

  function todayScheduleIndex() {
    return (new Date().getDay() + 6) % 7;
  }

  function isZoneScheduleDirty(zoneId) {
    const zoneKey = String(zoneId);
    if (!scheduleByZone[zoneKey] || !savedScheduleByZone[zoneKey]) return false;
    return !areScheduleWeeksEqual(scheduleByZone[zoneKey], savedScheduleByZone[zoneKey]);
  }

  async function openScheduleZone(zoneId) {
    const zoneKey = String(zoneId);
    setScheduleZoneId(zoneId);
    setScheduleDayIndex((prev) => (prev === null ? todayScheduleIndex() : prev));
    dismissScheduleNotice();
    // Keep unsaved edits when hopping between zones instead of overwriting them with a refetch.
    if (isZoneScheduleDirty(zoneId)) return;
    setScheduleLoadingByZone((prev) => ({ ...prev, [zoneKey]: true }));
    try {
      const res = await apiGet(`/zones/${zoneId}/schedule`);
      const week = normalizeScheduleWeekPayload(res.week);
      setScheduleByZone((prev) => ({ ...prev, [zoneKey]: week }));
      setSavedScheduleByZone((prev) => ({ ...prev, [zoneKey]: week }));
      scheduleReadAt.current.set(zoneKey, res.fetchedAt || Date.now());
      setHomeScheduleByZone((prev) => ({ ...prev, [zoneKey]: week }));
      setScheduleIdByZone((prev) => ({ ...prev, [zoneKey]: Number(res.scheduleId) || null }));
      setStatus('');
    } catch (err) {
      setStatus(`Schedule load failed: ${String(err.message || err)}`);
    } finally {
      setScheduleLoadingByZone((prev) => ({ ...prev, [zoneKey]: false }));
    }
  }

  function openZoneScheduleFromHome(zoneId) {
    setActiveTab('schedule');
    void openScheduleZone(zoneId);
  }

  async function saveScheduleDay(zoneId, dayIndex) {
    if (!Number.isFinite(Number(zoneId)) || !Number.isInteger(Number(dayIndex))) return;
    const zoneKey = String(zoneId);
    const week = getZoneSchedule(zoneId).map((day, idx) => ({
      dayIndex: idx,
      periods: Array.isArray(day.periods) ? day.periods : [],
    }));

    setScheduleSavingByZone((prev) => ({ ...prev, [zoneKey]: true }));
    showScheduleNotice(zoneId, dayIndex, 'saving', 'Saving schedule...');
    try {
      let res;
      try {
        res = await apiPut(`/zones/${zoneId}/schedule/day/${dayIndex}`, {
          scheduleId: scheduleIdByZone[zoneKey],
          week,
        });
      } catch (putErr) {
        const msg = String(putErr && putErr.message ? putErr.message : putErr);
        if (!msg.includes('404')) throw putErr;
        res = await apiPost(`/zones/${zoneId}/schedule/day/${dayIndex}`, {
          scheduleId: scheduleIdByZone[zoneKey],
          week,
        });
      }
      const normalizedWeek = normalizeScheduleWeekPayload(res.week);
      setScheduleByZone((prev) => ({ ...prev, [zoneKey]: normalizedWeek }));
      setSavedScheduleByZone((prev) => ({ ...prev, [zoneKey]: normalizedWeek }));
      scheduleReadAt.current.set(zoneKey, Date.now());
      setHomeScheduleByZone((prev) => ({ ...prev, [zoneKey]: normalizedWeek }));
      setScheduleIdByZone((prev) => ({ ...prev, [zoneKey]: Number(res.scheduleId) || prev[zoneKey] || null }));
      showScheduleNotice(zoneId, dayIndex, 'saved', 'Schedule saved.', 2200);
    } catch (err) {
      showScheduleNotice(zoneId, dayIndex, 'error', `Schedule save failed: ${String(err.message || err)}`);
    } finally {
      setScheduleSavingByZone((prev) => ({ ...prev, [zoneKey]: false }));
    }
  }

  async function saveScheduleWeek(zoneId) {
    const fallbackDayIndex = Number.isInteger(Number(scheduleDayIndex)) ? Number(scheduleDayIndex) : 0;
    await saveScheduleDay(zoneId, fallbackDayIndex);
  }

  function copyScheduleDayPattern(zoneId, sourceDayIndex, targetDayIndexes) {
    const zoneKey = String(zoneId);
    const sourceDay = getZoneSchedule(zoneId)[sourceDayIndex];
    if (!sourceDay || !Array.isArray(sourceDay.periods)) return 0;

    const targetSet = new Set(
      (Array.isArray(targetDayIndexes) ? targetDayIndexes : [])
        .map((idx) => Number(idx))
        .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx <= 6)
    );
    targetSet.delete(Number(sourceDayIndex));
    if (targetSet.size === 0) return 0;

    const copiedPeriods = sourceDay.periods.map((period) => ({ ...period }));
    setScheduleByZone((prev) => {
      const currentWeek = prev[zoneKey] || createEmptyWeekSchedule();
      const nextWeek = currentWeek.map((day, idx) => {
        if (!targetSet.has(idx)) return day;
        return { ...day, periods: copiedPeriods.map((period) => ({ ...period })) };
      });
      return { ...prev, [zoneKey]: nextWeek };
    });
    showScheduleNotice(
      zoneId,
      sourceDayIndex,
      'copied',
      `Copied to ${targetSet.size} ${targetSet.size === 1 ? 'day' : 'days'}.`,
      2200
    );
    return targetSet.size;
  }


  function resetScheduleWeek(zoneId) {
    if (!Number.isFinite(Number(zoneId))) return;
    const zoneKey = String(zoneId);
    setScheduleByZone((prev) => ({
      ...prev,
      [zoneKey]: cloneWeekSchedule(savedScheduleByZone[zoneKey] || createEmptyWeekSchedule()),
    }));
    if (Number.isInteger(Number(scheduleDayIndex))) {
      showScheduleNotice(zoneId, scheduleDayIndex, 'saved', 'Week reset to saved schedule.', 2200);
    } else {
      dismissScheduleNotice();
    }
  }



  function renderBottomNav() {
    const tabs = [
      { key: 'schedule', label: 'Schedule', icon: CalendarDays },
      { key: 'home', label: 'Home', icon: House },
      { key: 'stats', label: 'Stats', icon: BarChart3 },
    ];

    return (
      <nav className="fixed inset-x-0 bottom-0 z-50 overflow-visible border-t border-border/80 bg-white/95 backdrop-blur supports-[backdrop-filter]:bg-white/80 dark:bg-slate-900/95 dark:supports-[backdrop-filter]:bg-slate-900/80">
        <div className="mx-auto grid max-w-5xl grid-cols-3 px-3 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] pt-1">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.key;
            const isHomeTab = tab.key === 'home';
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => onSelectTab(tab.key)}
                className={isHomeTab ? 'relative -mt-5 flex flex-col items-center justify-center gap-1 py-1' : 'flex flex-col items-center justify-center gap-1 py-1'}
                aria-label={tab.label}
                aria-current={selected ? 'page' : undefined}
              >
                {isHomeTab ? (
                  <span
                    className={
                      selected
                        ? 'grid h-14 w-14 place-items-center rounded-full bg-gradient-to-br from-orange-400 to-orange-600 text-white shadow-lg shadow-orange-500/30'
                        : 'grid h-14 w-14 place-items-center rounded-full border border-border bg-white text-slate-500 shadow-md shadow-slate-900/10 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300'
                    }
                  >
                    <Icon className="h-6 w-6" />
                  </span>
                ) : (
                  <Icon className={selected ? 'h-5 w-5 text-orange-500' : 'h-5 w-5 text-slate-400'} />
                )}
                <span className={selected ? 'text-xs font-semibold text-orange-500' : 'text-xs font-medium text-slate-400'}>
                  {tab.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    );
  }

  const runPullRefresh = useCallback(async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    try {
      await loadDashboard('manual');
    } finally {
      setIsRefreshing(false);
    }
  }, [isRefreshing, loadDashboard]);

  const runStatsPullRefresh = useCallback(async () => {
    if (isStatsRefreshing) return;
    setIsStatsRefreshing(true);
    try {
      await loadDashboard('manual');
      await Promise.all(
        zones.map((zone) => {
          const key = String(zone.id);
          const config = statsConfigByZone[key] || createStatsConfig('day');
          return fetchZoneStats(zone.id, config);
        })
      );
    } finally {
      setIsStatsRefreshing(false);
    }
  }, [isStatsRefreshing, loadDashboard, zones, statsConfigByZone, fetchZoneStats]);

  const onContentTouchStart = useCallback((event) => {
    const el = contentRef.current;
    if (!el) return;
    if (el.scrollTop > 0) {
      pullStartYRef.current = null;
      return;
    }
    pullStartYRef.current = event.touches[0]?.clientY ?? null;
  }, []);

  const onContentTouchMove = useCallback((event) => {
    const el = contentRef.current;
    const startY = pullStartYRef.current;
    if (!el || startY === null || el.scrollTop > 0) return;

    const currentY = event.touches[0]?.clientY ?? startY;
    const delta = currentY - startY;
    if (delta <= 0) {
      setPullDistance(0);
      return;
    }

    event.preventDefault();
    setPullDistance(Math.min(84, delta * 0.45));
  }, []);

  const onContentTouchEnd = useCallback(() => {
    const shouldRefresh = pullDistance >= 56;
    pullStartYRef.current = null;
    setPullDistance(0);
    if (shouldRefresh) {
      void runPullRefresh();
    }
  }, [pullDistance, runPullRefresh]);

  const onStatsTouchStart = useCallback((event) => {
    const el = statsContentRef.current;
    if (!el) return;
    if (el.scrollTop > 0) {
      statsPullStartYRef.current = null;
      return;
    }
    statsPullStartYRef.current = event.touches[0]?.clientY ?? null;
  }, []);

  const onStatsTouchMove = useCallback((event) => {
    const el = statsContentRef.current;
    const startY = statsPullStartYRef.current;
    if (!el || startY === null || el.scrollTop > 0) return;

    const currentY = event.touches[0]?.clientY ?? startY;
    const delta = currentY - startY;
    if (delta <= 0) {
      setStatsPullDistance(0);
      return;
    }
    event.preventDefault();
    setStatsPullDistance(Math.min(84, delta * 0.45));
  }, []);

  const onStatsTouchEnd = useCallback(() => {
    const shouldRefresh = statsPullDistance >= 56;
    statsPullStartYRef.current = null;
    setStatsPullDistance(0);
    if (shouldRefresh) {
      void runStatsPullRefresh();
    }
  }, [statsPullDistance, runStatsPullRefresh]);

  const setStatsHoverFromClientX = useCallback((zoneId, points, clientX, bounds, domainStartTs, domainEndTs) => {
    if (!Array.isArray(points) || points.length === 0 || !bounds || bounds.width <= 0) {
      setStatsHoverByZone((prev) => ({ ...prev, [String(zoneId)]: null }));
      return;
    }

    const firstTs = Number.isFinite(Number(domainStartTs)) ? Number(domainStartTs) : Number(points[0].ts);
    const lastTs = Number.isFinite(Number(domainEndTs)) ? Number(domainEndTs) : Number(points[points.length - 1].ts);
    const firstDataTs = Number(points[0].ts);
    const lastDataTs = Number(points[points.length - 1].ts);
    const clampedRatio = Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width));
    const targetTs = firstTs + (lastTs - firstTs) * clampedRatio;
    if (targetTs < firstDataTs || targetTs > lastDataTs) {
      setStatsHoverByZone((prev) => ({ ...prev, [String(zoneId)]: null }));
      return;
    }

    let closestIdx = 0;
    let closestDiff = Infinity;
    for (let idx = 0; idx < points.length; idx += 1) {
      const diff = Math.abs(Number(points[idx].ts) - targetTs);
      if (diff < closestDiff) {
        closestDiff = diff;
        closestIdx = idx;
      }
    }

    setStatsHoverByZone((prev) => ({ ...prev, [String(zoneId)]: closestIdx }));
  }, []);

  const clearStatsHover = useCallback((zoneId) => {
    setStatsHoverByZone((prev) => ({ ...prev, [String(zoneId)]: null }));
  }, []);

  async function copyLayoutSnapshot() {
    const snapshot = collectLayoutSnapshot();
    if (!snapshot) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
      setLayoutCopyStatus('Copied');
    } catch (_error) {
      setLayoutCopyStatus('Copy failed');
    }
  }

  function toggleDebugLayout() {
    setDebugLayoutEnabled((prev) => !prev);
  }

  function renderLayoutDebugOverlay() {
    if (!debugLayoutEnabled) return null;
    const data = layoutDebug;

    return (
      <aside className="fixed right-2 top-2 z-[120] max-h-[40vh] w-[min(92vw,360px)] overflow-auto rounded-lg border border-slate-400/70 bg-white/95 p-2 text-[11px] text-slate-800 shadow-lg dark:border-slate-600 dark:bg-slate-900/95 dark:text-slate-100">
        <div className="mb-2 flex items-center justify-between gap-2">
          <strong className="text-xs">Layout Debug</strong>
          <div className="flex gap-1">
            <button
              type="button"
              onClick={() => {
                void collectLayoutSnapshot();
              }}
              className="rounded border border-slate-300 px-1.5 py-0.5 text-[10px] font-semibold dark:border-slate-600"
            >
              Recalc
            </button>
            <button
              type="button"
              onClick={() => {
                void copyLayoutSnapshot();
              }}
              className="rounded border border-slate-300 px-1.5 py-0.5 text-[10px] font-semibold dark:border-slate-600"
            >
              Copy
            </button>
          </div>
        </div>
        {layoutCopyStatus ? <p className="mb-1 text-[10px] font-semibold">{layoutCopyStatus}</p> : null}
        <pre className="m-0 whitespace-pre-wrap break-all leading-[1.25]">
          {data
            ? JSON.stringify({
                activeTab: data.activeTab,
                standalone: data.standalone,
                inner: `${data.innerWidth}x${data.innerHeight}`,
                vvHeight: data.visualViewportHeight,
                vvTop: data.visualViewportOffsetTop,
                docClientHeight: data.docClientHeight,
                safeTop: data.safeAreaTop,
                safeBottom: data.safeAreaBottom,
                mainRect: data.mainRect,
                navRect: data.navRect,
                rootRect: data.rootRect,
              }, null, 2)
            : 'Collecting...'}
        </pre>
      </aside>
    );
  }

  if (!loggedIn) {
    return (
      <>
        <main className="mx-auto h-[100lvh] max-w-5xl overflow-y-auto px-4 pt-[calc(env(safe-area-inset-top)+1rem)] md:px-8">
          <header className="mb-4 flex items-center justify-between">
            <h1 className="text-2xl font-bold">Heating Web App</h1>
          </header>
          <Card>
            <h2 className="mb-4 text-xl font-semibold">Sign in</h2>
            <form className="grid max-w-md gap-3" onSubmit={onLogin}>
              <label className="grid gap-1 text-sm font-semibold">Email<Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
              <label className="grid gap-1 text-sm font-semibold">Password<Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
              <Button type="submit">Sign in</Button>
            </form>
          </Card>
          <p className="mt-3 text-sm text-muted">{status}</p>
        </main>
        {renderLayoutDebugOverlay()}
      </>
    );
  }

  if (!selectedSystemId) {
    return (
      <>
        <main className="mx-auto h-[100lvh] max-w-5xl overflow-y-auto px-4 pt-[calc(env(safe-area-inset-top)+1rem)] md:px-8">
          <header className="mb-4 flex items-center justify-between gap-3">
            <div>
              <h1 className="text-2xl font-bold">Choose a heating system</h1>
              <p className="mt-1 text-sm text-muted">Select the system you want to view and control.</p>
            </div>
            <Button variant="outline" onClick={onLogout}>Log out</Button>
          </header>

          <section className="grid gap-3 md:grid-cols-2">
            {systems.map((system) => (
              <SystemCard key={system.gatewayId} system={system} disabled={systemsLoading}
                onSelect={() => onSelectSystem(system.gatewayId)}
                onRename={async (name) => {
                  const result = await apiPut('/systems/name', { gatewayId: system.gatewayId, name });
                  setSystems(result.systems);
                }}
              />
            ))}
          </section>

          {systemsLoading ? <p className="mt-4 text-sm text-muted">Loading heating systems…</p> : null}
          {!systemsLoading && systems.length === 0 ? (
            <Button className="mt-4" variant="outline" onClick={() => loadSystems()}>Try again</Button>
          ) : null}
          <p className="mt-3 text-sm text-muted">{status}</p>
        </main>
        {renderLayoutDebugOverlay()}
      </>
    );
  }

  const hotWater = devices.find((d) => d.type === 'hotWater');
  const selectedSystem = systems.find((item) => String(item.gatewayId) === String(selectedSystemId)) || null;
  const homeScheduleWeekByZone = Object.fromEntries(
    zones.map((zone) => {
      const key = String(zone.id);
      return [key, homeScheduleByZone[key] || savedScheduleByZone[key] || null];
    })
  );
  const connection = mapConnectionStatus(connectionState);
  const isErrorStatus = status.toLowerCase().includes('failed') || status.toLowerCase().includes('error');
  const isDashboardLoading = connectionState === 'loading' && devices.length === 0;
  const pullProgress = Math.min(1, pullDistance / 56);
  const ringRadius = 10;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashOffset = ringCircumference * (1 - pullProgress);
  const scheduleZone = selectedScheduleZone();
  const scheduleIsBinary = isBinaryScheduleDevice(scheduleZone);
  const isScheduleZoneLoading = scheduleZoneId !== null && Boolean(scheduleLoadingByZone[String(scheduleZoneId)]);
  const currentWeek = scheduleZoneId !== null ? getZoneSchedule(scheduleZoneId) : [];
  const savedWeek = scheduleZoneId !== null ? (savedScheduleByZone[String(scheduleZoneId)] || createEmptyWeekSchedule()) : [];
  const hasUnsavedWeekChanges =
    scheduleZoneId !== null
      ? !areScheduleWeeksEqual(currentWeek, savedWeek)
      : false;

  if (activeTab === 'stats') {
    return (
      <>
        <StatsScreen
          zones={zones}
          statsPullDistance={statsPullDistance}
          isStatsRefreshing={isStatsRefreshing}
          statsContentRef={statsContentRef}
          onStatsTouchStart={onStatsTouchStart}
          onStatsTouchMove={onStatsTouchMove}
          onStatsTouchEnd={onStatsTouchEnd}
          menuOpen={menuOpen}
          setMenuOpen={setMenuOpen}
          renderBottomNav={renderBottomNav}
          statsConfigByZone={statsConfigByZone}
          createStatsConfig={createStatsConfig}
          statsSeriesByZone={statsSeriesByZone}
          statsLoadingByZone={statsLoadingByZone}
          getStatsDomainBounds={getStatsDomainBounds}
          buildSeriesPath={buildSeriesPath}
          buildSeriesCoordinates={buildSeriesCoordinates}
          buildSeriesAreaPath={buildSeriesAreaPath}
          statsHoverByZone={statsHoverByZone}
          setZoneStatsRange={setZoneStatsRange}
          shiftZoneStats={shiftZoneStats}
          setStatsHoverFromClientX={setStatsHoverFromClientX}
          clearStatsHover={clearStatsHover}
          formatStatsAxisLabel={formatStatsAxisLabel}
          formatStatsTimestamp={formatStatsTimestamp}
          toggleTheme={toggleTheme}
          debugLayoutEnabled={debugLayoutEnabled}
          toggleDebugLayout={toggleDebugLayout}
          theme={theme}
          onLogout={onLogout}
          onChangeSystem={onChangeSystem}
        />
        {renderLayoutDebugOverlay()}
      </>
    );
  }

  if (activeTab === 'schedule') {
    return (
      <>
        <ScheduleScreen
          scheduleDevices={scheduleDevices}
          scheduleZone={scheduleZone}
          scheduleZoneId={scheduleZoneId}
          scheduleIsBinary={scheduleIsBinary}
          isScheduleZoneLoading={isScheduleZoneLoading}
          openScheduleZone={openScheduleZone}
          scheduleDayIndex={scheduleDayIndex}
          setScheduleDayIndex={setScheduleDayIndex}
          scheduleScrollerRef={scheduleScrollerRef}
          getZoneSchedule={getZoneSchedule}
          setSchedulePeriodValue={setSchedulePeriodValue}
          setSchedulePeriodStart={setSchedulePeriodStart}
          removeSchedulePeriod={removeSchedulePeriod}
          insertSchedulePeriod={insertSchedulePeriod}
          copyScheduleDayPattern={copyScheduleDayPattern}
          saveScheduleWeek={saveScheduleWeek}
          resetScheduleWeek={resetScheduleWeek}
          isScheduleSaving={scheduleZoneId !== null && Boolean(scheduleSavingByZone[String(scheduleZoneId)])}
          hasUnsavedWeekChanges={hasUnsavedWeekChanges}
          isZoneScheduleDirty={isZoneScheduleDirty}
          scheduleNotice={scheduleNotice}
          dismissScheduleNotice={dismissScheduleNotice}
          renderBottomNav={renderBottomNav}
          menuOpen={menuOpen}
          setMenuOpen={setMenuOpen}
          toggleTheme={toggleTheme}
          debugLayoutEnabled={debugLayoutEnabled}
          toggleDebugLayout={toggleDebugLayout}
          theme={theme}
          onLogout={onLogout}
          onChangeSystem={onChangeSystem}
        />
        {renderLayoutDebugOverlay()}
      </>
    );
  }

  return (
    <>
      <HomeScreen
        selectedZone={selectedZone}
        systemName={selectedSystem?.name}
        scheduleWeekByZone={homeScheduleWeekByZone}
        zoneState={zoneState}
        stateByDeviceId={stateByDeviceId}
        targetDraft={targetDraft}
        setTargetDraft={setTargetDraft}
        setSelectedZoneId={setSelectedZoneId}
        status={connectionState === 'error' ? notice : status}
        notice={connectionState === 'error' ? '' : notice}
        scheduleUnavailable={scheduleUnavailable}
        writeTarget={writeTarget}
        renderBottomNav={renderBottomNav}
        dialPointerIdRef={dialPointerIdRef}
        connection={connection}
        menuOpen={menuOpen}
        setMenuOpen={setMenuOpen}
        toggleTheme={toggleTheme}
        debugLayoutEnabled={debugLayoutEnabled}
        toggleDebugLayout={toggleDebugLayout}
        theme={theme}
        onLogout={onLogout}
        onChangeSystem={onChangeSystem}
        contentRef={contentRef}
        onContentTouchStart={onContentTouchStart}
        onContentTouchMove={onContentTouchMove}
        onContentTouchEnd={onContentTouchEnd}
        pullDistance={pullDistance}
        isRefreshing={isRefreshing}
        ringRadius={ringRadius}
        ringCircumference={ringCircumference}
        ringDashOffset={ringDashOffset}
        isErrorStatus={isErrorStatus || connectionState === 'error'}
        isDashboardLoading={isDashboardLoading}
        onRetryLoad={() => void loadDashboard('manual')}
        zones={zones}
        formatTemperature={formatTemperature}
        hotWater={hotWater}
        writeHotWater={writeHotWater}
        lastRefreshedAt={lastRefreshedAt}
        hotWaterBoost={hotWater ? boosts[`${selectedSystemId}:${hotWater.id}`] : null}
        onOpenZoneSchedule={openZoneScheduleFromHome}
      />
      {renderLayoutDebugOverlay()}
    </>
  );
}
