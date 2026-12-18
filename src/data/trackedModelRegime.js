

export const FLEET_MODEL_ALT_CEIL_M = 800_000;

export const TRACKED_MODEL_ENTER_ALT_M = 150_000;

export const TRACKED_MODEL_EXIT_RATIO = 1.15;

export const TRACKED_MODEL_EXIT_ALT_M =
  TRACKED_MODEL_ENTER_ALT_M * TRACKED_MODEL_EXIT_RATIO;

export function trackedModelZoomActive(cameraHeightM, wasActive = false) {
  if (!Number.isFinite(cameraHeightM)) return false;
  return cameraHeightM < (wasActive ? TRACKED_MODEL_EXIT_ALT_M : TRACKED_MODEL_ENTER_ALT_M);
}
