

export const BLOOM_SCALE_VERSION = 2;

export const BLOOM_INTENSITY_MAX = 200;

export const BLOOM_INTENSITY_DEFAULT = 0;

const LEGACY_BLOOM_INTENSITY_MAX = 100;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function clampBloomIntensity(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return BLOOM_INTENSITY_DEFAULT;
  return clamp(Math.round(num), 0, BLOOM_INTENSITY_MAX);
}

export function legacyBloomToV2(value) {
  const legacy = clamp(Math.round(Number(value) || 0), 0, LEGACY_BLOOM_INTENSITY_MAX);
  return clampBloomIntensity((LEGACY_BLOOM_INTENSITY_MAX - legacy) * 2);
}

export function decodeBloomIntensity(value, version = 1) {
  const num = Number(value);
  if (!Number.isFinite(num)) return BLOOM_INTENSITY_DEFAULT;

  const normalizedVersion = Number(version);
  if (Number.isFinite(normalizedVersion) && normalizedVersion >= BLOOM_SCALE_VERSION) {
    return clampBloomIntensity(num);
  }

  if (num > LEGACY_BLOOM_INTENSITY_MAX) {
    return clampBloomIntensity(num);
  }

  return legacyBloomToV2(num);
}

export function bloomStrengthFromIntensity(value) {
  return clampBloomIntensity(value) / BLOOM_INTENSITY_MAX;
}
