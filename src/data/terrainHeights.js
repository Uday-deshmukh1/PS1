

import { ensureGeoidReady, geoidHeight } from './geoid.js';

const CHUNK_SIZE = 200;

const GEOID_FALLBACK_COOLDOWN_MS = 60_000;

const cache = new Map();

function cacheKey(lat, lon) {
  return `${lat.toFixed(5)},${lon.toFixed(5)}`;
}

export function cachedEllipsoidalGround(lat, lon) {
  const entry = cache.get(cacheKey(lat, lon));
  return entry ? entry.ellipsoid : null;
}

export function cachedRealEllipsoidalGround(lat, lon) {
  const entry = cache.get(cacheKey(lat, lon));
  return entry && entry.source === 'reearth' ? entry.ellipsoid : null;
}

async function fetchChunk(chunk) {

  const pointsParam = chunk.map(({ lat, lon }) => `${lon.toFixed(5)},${lat.toFixed(5)}`).join(';');
  const url = `/api/terrain/heights?points=${encodeURIComponent(pointsParam)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`terrain heights proxy HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body?.results)) throw new Error('malformed terrain heights response (no results array)');
  if (body.results.length !== chunk.length) {
    throw new Error(
      `terrain heights response length mismatch (expected ${chunk.length}, got ${body.results.length})`
    );
  }
  const out = new Map();

  for (let i = 0; i < chunk.length; i += 1) {
    const ellipsoid = Number(body.results[i]?.ellipsoid);
    if (!Number.isFinite(ellipsoid)) throw new Error(`non-finite ellipsoid height at index ${i}`);
    out.set(chunk[i].key, ellipsoid);
  }
  return out;
}

function geoidFallback(lat, lon, sourceOrthometricM) {
  const n = geoidHeight(lat, lon);
  return Number.isFinite(sourceOrthometricM) ? sourceOrthometricM + n : n;
}

export async function resolveEllipsoidalGround(coords) {
  if (!Array.isArray(coords) || coords.length === 0) return [];

  const work = coords.map((c, index) => ({
    index,
    lat: c.lat,
    lon: c.lon,
    sourceOrthometricM: c.sourceOrthometricM,
    key: cacheKey(c.lat, c.lon),
  }));

  const uncached = [];
  const seenKeys = new Set();
  const now = Date.now();
  for (const item of work) {
    const entry = cache.get(item.key);
    const fallbackCooling = entry?.source === 'geoid-fallback'
      && Number.isFinite(entry.retryAt)
      && now < entry.retryAt;
    if ((entry && entry.source === 'reearth') || fallbackCooling || seenKeys.has(item.key)) continue;
    seenKeys.add(item.key);
    uncached.push(item);
  }

  for (let i = 0; i < uncached.length; i += CHUNK_SIZE) {
    const chunk = uncached.slice(i, i + CHUNK_SIZE);
    try {
      const resolved = await fetchChunk(chunk);
      for (const item of chunk) {
        const ellipsoid = resolved.get(item.key);

        if (Number.isFinite(ellipsoid)) {
          cache.set(item.key, { ellipsoid, source: 'reearth' });
        }
      }
    } catch {

      await ensureGeoidReady();
      for (const item of chunk) {
        const ellipsoid = geoidFallback(item.lat, item.lon, item.sourceOrthometricM);
        cache.set(item.key, {
          ellipsoid,
          source: 'geoid-fallback',
          retryAt: Date.now() + GEOID_FALLBACK_COOLDOWN_MS,
        });
      }
    }
  }

  return work.map((item) => {
    const entry = cache.get(item.key);
    return entry
      ? { ellipsoid: entry.ellipsoid, source: entry.source }
      : { ellipsoid: null, source: 'unresolved' };
  });
}
