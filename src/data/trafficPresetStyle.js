

const PROFILE_BY_STYLE = {
  surveillance: 'mono',
  thermal: 'mono',
  noir: 'mono',
  retro: 'crt',
};

const DOT_STYLE = {
  mono: {
    jam: { rgba: [255, 255, 255, 0.95], sizeDelta: 3, outline: { rgba: [0, 0, 0, 0.9], width: 2 } },
    slow: { rgba: [255, 255, 255, 0.9], sizeDelta: 1, outline: { rgba: [0, 0, 0, 0.85], width: 1 } },
    free: { rgba: [255, 255, 255, 0.85], sizeDelta: 0, outline: { rgba: [0, 0, 0, 0.8], width: 1 } },
  },
  crt: {
    jam: { rgba: [255, 59, 48, 0.95], sizeDelta: 3, outline: { rgba: [0, 0, 0, 0.9], width: 2 } },
    slow: { rgba: [255, 179, 0, 0.92], sizeDelta: 2, outline: { rgba: [0, 0, 0, 0.85], width: 1 } },
    free: { rgba: [0, 255, 102, 0.9], sizeDelta: 1, outline: null },
  },
};

export function trafficStyleProfile(styleName) {
  return PROFILE_BY_STYLE[styleName] || 'normal';
}

export function presetDotRgba(styleName, bucket) {
  const entry = DOT_STYLE[trafficStyleProfile(styleName)]?.[bucket];
  return entry ? entry.rgba : null;
}

export function presetSizeDelta(styleName, bucket) {
  const entry = DOT_STYLE[trafficStyleProfile(styleName)]?.[bucket];
  return entry ? entry.sizeDelta : 0;
}

export function presetDotOutline(styleName, bucket) {
  const entry = DOT_STYLE[trafficStyleProfile(styleName)]?.[bucket];
  return entry?.outline || null;
}

export function trafficBucketTier(bucket) {
  if (bucket === 'free' || bucket === 'slow' || bucket === 'jam') return `veh_${bucket}`;
  if (bucket === 'sim') return 'veh_nodata';
  return null;
}
