

export function pickRenderAltitudeM({ geoAltM, baroAltM, onGround, surfaceM, geoidN }) {
  if (onGround && Number.isFinite(surfaceM)) {
    return surfaceM;
  }
  if (Number.isFinite(geoAltM)) {
    return geoAltM;
  }
  if (Number.isFinite(baroAltM)) {
    return baroAltM + (Number.isFinite(geoidN) ? geoidN : 0);
  }
  return null;
}

export function reuseGroundedSurfaceM(currentM, previousM) {
  if (Number.isFinite(currentM)) return currentM;
  if (Number.isFinite(previousM)) return previousM;
  return null;
}

export function geoidSurfaceLastResortM({ geoAltM, baroAltM, priorRenderM, geoidN }) {
  if (Number.isFinite(geoAltM) || Number.isFinite(baroAltM)) return null;
  if (Number.isFinite(priorRenderM)) return null;
  return Number.isFinite(geoidN) ? geoidN : null;
}
