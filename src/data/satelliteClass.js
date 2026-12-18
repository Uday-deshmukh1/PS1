

export const SATELLITE_CLASSES = Object.freeze({
  station: Object.freeze({
    label: 'STATION',

    color: '#fff6e5',
    blurb: 'Crewed stations and their visiting vehicles',
  }),
  nav: Object.freeze({
    label: 'NAV',

    color: '#4fd8ff',
    blurb: 'GNSS navigation — GPS, GLONASS, Galileo',
  }),
  geo: Object.freeze({
    label: 'GEO',

    color: '#c89bff',
    blurb: 'Geostationary belt — comms and weather, fixed over the equator',
  }),
  visual: Object.freeze({
    label: 'VISUAL',

    color: '#9fb3c4',
    blurb: 'Brightest naked-eye objects — CelesTrak visual group',
  }),
  comms: Object.freeze({
    label: 'COMMS',

    color: '#54697f',
    blurb: 'Broadband constellation shell — shown only in DENSE mode',
  }),
});

export const SATELLITE_CLASS_ORDER = Object.freeze(['station', 'nav', 'geo', 'visual', 'comms']);

const GROUP_CLASS = Object.freeze({
  stations: Object.freeze({ klass: 'station', subtype: null }),
  visual: Object.freeze({ klass: 'visual', subtype: null }),
  'gps-ops': Object.freeze({ klass: 'nav', subtype: 'GPS' }),
  glonass: Object.freeze({ klass: 'nav', subtype: 'GLONASS' }),
  galileo: Object.freeze({ klass: 'nav', subtype: 'GALILEO' }),
  geo: Object.freeze({ klass: 'geo', subtype: null }),
  dense: Object.freeze({ klass: 'comms', subtype: 'STARLINK' }),
});

const FALLBACK = Object.freeze({ klass: 'visual', subtype: null });

const ISS_CLASS = Object.freeze({ klass: 'station', subtype: 'ISS' });

export function satelliteClassOf(group, { isIss = false } = {}) {
  if (isIss) return ISS_CLASS;
  return GROUP_CLASS[group] || FALLBACK;
}

export function satelliteClassColor(group) {
  return SATELLITE_CLASSES[satelliteClassOf(group).klass].color;
}

export function satelliteClassLabel(group, { isIss = false } = {}) {
  const { klass, subtype } = satelliteClassOf(group, { isIss });
  const base = SATELLITE_CLASSES[klass].label;
  return subtype ? `${base} · ${subtype}` : base;
}

export function tallySatelliteClasses(entries) {
  const counts = Object.create(null);
  for (const entry of entries || []) {
    const descriptor = entry && typeof entry === 'object' ? entry : { group: entry };
    const { klass } = satelliteClassOf(descriptor.group, { isIss: descriptor.isIss });
    counts[klass] = (counts[klass] || 0) + 1;
  }
  return counts;
}

export function satelliteClassLegend(counts) {
  const result = [];
  for (const klass of SATELLITE_CLASS_ORDER) {
    const count = counts?.[klass];
    if (!(count > 0)) continue;
    const spec = SATELLITE_CLASSES[klass];
    result.push({ klass, label: spec.label, color: spec.color, blurb: spec.blurb, count });
  }
  return result;
}
