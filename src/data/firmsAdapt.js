

export function adaptFirmsRecords(records) {
  const fires = [];
  if (!Array.isArray(records)) return fires;
  const acqCache = new Map();
  for (const record of records) {
    const lat = Number(record?.lat);
    const lon = Number(record?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    fires.push({
      index: fires.length,
      lat,
      lon,
      frp: finiteNumber(record.frp),
      confidence: normalizeConfidence(record.confidence),
      brightness: finiteNumber(record.brightness),
      night: record.daynight === 'N',
      acqMs: parseAcquisitionMs(record.acqDate, record.acqTime, acqCache),
      sensor: normalizeSensor(record.instrument),
      satellite: typeof record.satellite === 'string' ? record.satellite : '',
      contextEntity: null,
      position: null,
    });
  }
  return fires;
}

export function normalizeConfidence(value) {
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'low' || text === 'l') return 0.3;
    if (text === 'nominal' || text === 'n') return 0.6;
    if (text === 'high' || text === 'h') return 0.9;
    const numeric = Number(text);
    return Number.isFinite(numeric) ? clamp01(numeric / 100) : 0;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? clamp01(numeric / 100) : 0;
}

export function parseAcquisitionMs(date, time, cache = new Map()) {
  if (typeof date !== 'string' || date.length < 10) return 0;
  const key = `${date}:${time ?? ''}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const hhmm = String(time ?? '0000').padStart(4, '0');
  const hours = Number(hhmm.slice(0, 2));
  const minutes = Number(hhmm.slice(2, 4));
  const valid = Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)
    && Number.isFinite(hours) && Number.isFinite(minutes);
  const ms = valid ? Date.UTC(year, month - 1, day, hours, minutes) : 0;
  cache.set(key, ms);
  return ms;
}

export function normalizeSensor(value) {
  const text = String(value || '').toUpperCase();
  if (text.includes('VIIRS')) return 'VIIRS';
  if (text.includes('MODIS')) return 'MODIS';
  return text ? text.slice(0, 12) : '';
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}
