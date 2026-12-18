

const FREE_THRESHOLD = 0.85;

const SLOW_THRESHOLD = 0.55;

export const FLOW_BUCKET_RGBA = {
  free: [46, 204, 113, 0.9],
  slow: [240, 178, 62, 0.9],
  jam: [224, 82, 82, 0.9],
};

export function flowBucket(level) {
  if (!Number.isFinite(level)) return 'free';
  if (level >= FREE_THRESHOLD) return 'free';
  if (level >= SLOW_THRESHOLD) return 'slow';
  return 'jam';
}

export function flowColor(level) {
  return FLOW_BUCKET_RGBA[flowBucket(level)];
}

export function flowSpeedScale(level) {
  if (!Number.isFinite(level)) return 1;
  return Math.min(1, Math.max(0.15, level));
}

export function flowDensityMult(level, { jamBoost = false } = {}) {
  if (!Number.isFinite(level)) return 1;
  if (jamBoost) return Math.min(4, 1 / Math.max(level, 0.25));
  return Math.min(2.5, 1 / Math.max(level, 0.4));
}
