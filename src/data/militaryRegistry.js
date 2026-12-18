

const MIL_POLL_INTERVAL_MS = 60000;

const _milIcaos = new Set();

let _militaryLayerActive = false;

const _activeChangeListeners = new Set();

let _lastRefreshMs = 0;

let _polling = false;

export function isMilitaryLayerActive() {
  return _militaryLayerActive;
}

export function setMilitaryLayerActive(active) {
  const next = !!active;
  if (next === _militaryLayerActive) return;
  _militaryLayerActive = next;
  for (const listener of _activeChangeListeners) {
    try {
      listener(next);
    } catch {

    }
  }
}

export function onMilitaryLayerActiveChange(listener) {
  if (typeof listener !== 'function') return () => {};
  _activeChangeListeners.add(listener);
  return () => _activeChangeListeners.delete(listener);
}

export function registerMilitaryIcaos(icaos) {
  for (const icao of icaos || []) {
    const hex = String(icao || '').trim().toLowerCase();
    if (hex) _milIcaos.add(hex);
  }
  _lastRefreshMs = Date.now();
}

export function isMilitaryIcao(icao24) {
  return _milIcaos.has(String(icao24 || '').toLowerCase());
}

export function refreshMilitaryRegistryIfStale() {
  if (_militaryLayerActive) return;
  if (_polling || (Date.now() - _lastRefreshMs) < MIL_POLL_INTERVAL_MS) return;
  _polling = true;
  (async () => {
    try {
      const response = await fetch('/api/adsblol/mil', { signal: AbortSignal.timeout(10000) });
      if (!response.ok) return;
      const data = await response.json();
      const aircraft = Array.isArray(data?.ac) ? data.ac : [];
      registerMilitaryIcaos(aircraft.map((entry) => entry?.hex));
    } catch {

    } finally {
      _polling = false;
    }
  })();
}
