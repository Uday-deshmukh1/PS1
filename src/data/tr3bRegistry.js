

const _converted = new Set();

export const TR3B_TYPE_LABEL = 'TR-3B';

export const TR3B_CLASS = 'tr3b';

function key(id) {
  return String(id ?? '').trim().toLowerCase();
}

export function isTr3b(id) {
  const k = key(id);
  return k ? _converted.has(k) : false;
}

export function setTr3b(id, on) {
  const k = key(id);
  if (!k) return false;
  if (on === true) _converted.add(k);
  else _converted.delete(k);
  return _converted.has(k);
}

export function toggleTr3b(id) {
  return setTr3b(id, !isTr3b(id));
}

export function tr3bConvertedIds() {
  return [..._converted];
}

export function tr3bCount() {
  return _converted.size;
}

export function clearTr3bRegistry() {
  _converted.clear();
}

export function tr3bIconKind(id, klass, { hot = false } = {}) {
  if (!isTr3b(id)) return klass;
  return hot === true ? 'tr3bHot' : 'tr3b';
}

export function tr3bTypeLabel(id, fallback = null) {
  return isTr3b(id) ? TR3B_TYPE_LABEL : fallback;
}

export function tr3bAircraftClass(id, fallback = null) {
  return isTr3b(id) ? TR3B_CLASS : fallback;
}
