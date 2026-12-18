

export const DETECTION_ENABLE_FADE_MS = 220;

export const SCANLINE_STEP_MS = 1000 / 60;

export const SCANLINE_PERIOD_PX = 4;

export function scanlineOffsetPx(nowMs) {
  if (!Number.isFinite(nowMs)) return 0;
  return (Math.floor(nowMs / SCANLINE_STEP_MS) * 2) % SCANLINE_PERIOD_PX;
}

export function detectionNeedsFollowUpFrame({
  active,
  nowMs,
  enabledAtMs,
  fadeMs = DETECTION_ENABLE_FADE_MS,
  animatingLabelCount = 0,
  solvePending = false,
} = {}) {
  if (!active) return false;
  if (Number(animatingLabelCount) > 0) return true;
  if (solvePending === true) return true;
  if (!Number.isFinite(nowMs) || !Number.isFinite(enabledAtMs)) return false;
  const age = nowMs - enabledAtMs;

  return age >= 0 && age < fadeMs;
}

export const DETECTION_PAINT_SKIP_THRESHOLD_MS = 22;

export function detectionPaintSkipDecision({
  layoutChanged,
  lastPaintMs,
  frameCount,
  thresholdMs = DETECTION_PAINT_SKIP_THRESHOLD_MS,
} = {}) {
  const skip = !layoutChanged
    && Number(lastPaintMs) > thresholdMs
    && Number(frameCount) % 2 !== 0;
  return { skip, requestFollowUp: skip };
}

export function renderEntryIsAnimating(entry) {
  if (!entry) return false;
  if (!entry.selected) return true;
  return Number(entry.temporalAlpha) < 1;
}

export function countAnimatingRenderEntries(renderEntries) {
  let count = 0;
  for (let i = 0; i < renderEntries.length; i++) {
    if (renderEntryIsAnimating(renderEntries[i])) count++;
  }
  return count;
}
