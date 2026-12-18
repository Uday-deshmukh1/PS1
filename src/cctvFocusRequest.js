export const CCTV_FOCUS_REQUEST_EVENT = 'gev:cctv-request-focus';
export const CCTV_WORLD_CLICK_FOCUS_DURATION_SEC = 1.9;
export const CCTV_ACTIVATION_RESULT = Object.freeze({
  ACTIVATED: 'activated',
  UNCHANGED: 'unchanged',
  NOT_FOUND: 'not-found',
});

export function activateCctvCameraFromWorldClick(
  cameraId,
  activate,
  eventTarget = window,
) {
  if (!cameraId || typeof activate !== 'function') return false;
  if (activate(cameraId) !== CCTV_ACTIVATION_RESULT.ACTIVATED) return false;
  eventTarget.dispatchEvent(new CustomEvent(CCTV_FOCUS_REQUEST_EVENT, {
    detail: { cameraId },
  }));
  return true;
}

export function registerCctvFocusRequestListener(eventTarget, listener) {
  if (!eventTarget?.addEventListener || !eventTarget?.removeEventListener
    || typeof listener !== 'function') return () => {};
  eventTarget.addEventListener(CCTV_FOCUS_REQUEST_EVENT, listener);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    eventTarget.removeEventListener(CCTV_FOCUS_REQUEST_EVENT, listener);
  };
}

export function routeCctvFocusRequest(event, runExplicitFocus, focusCamera) {
  const cameraId = event?.detail?.cameraId;
  if (typeof cameraId !== 'string' || !cameraId || typeof runExplicitFocus !== 'function') {
    return false;
  }
  return runExplicitFocus(
    () => cameraId,
    (selectedId) => focusCamera(selectedId, CCTV_WORLD_CLICK_FOCUS_DURATION_SEC),
  );
}
