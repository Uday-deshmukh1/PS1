import * as Cesium from 'cesium';
import { twoline2satrec, propagate, gstime, eciToGeodetic, degreesLong, degreesLat } from 'satellite.js';
import { registerPickOwner, unregisterPickOwner, isOwnedByOtherLayer, resolvePickId } from './pickRegistry.js';
import { findNextIssPass } from './issPass.js';
import {
  advanceSpriteFocus,
  clearFocusTarget,
  focusAlphaNeedsWrite,
  focusNowMs,
  focusPassIsNeeded,
  getFocusTarget,
  nearFarScalarValueAtDistance,
  publishFocusTargetFromCachedPosition,
} from './focusDeemphasis.js';
import { refreshTrackedReadout } from './trackedReadout.js';
import {
  satelliteClassColor,
  satelliteClassLabel,
  satelliteClassLegend,
  tallySatelliteClasses,
} from './satelliteClass.js';
import {
  clearOverlaySource,
  setOverlayEntries,
  setOverlaySourceVisible,
} from '../overlays/worldOverlay.js';
import {
  clearTrackedSubjectContext,
  getContextStore,
  refreshTrackedSubjectContext,
  selectTrackedSubjectContext,
} from './contextStore.js';
import { holdContinuousRender, releaseContinuousRender } from '../renderGovernor.js';
import { isExplicitLayerStateOrigin } from './layerState.js';

const ISS_NORAD = 25544;
export const ISS_OVERLAY_SOURCE_ID = 'satellites-iss';
export const ISS_OVERLAY_SOURCE_OPTIONS = Object.freeze({
  cohortLimit: 1,
  collisionCapacity: 1,
  moving: true,
  solveIntervalMs: 125,
});
const DEFAULT_OVERLAY_HOST = Object.freeze({
  setEntries: setOverlayEntries,
  setVisible: setOverlaySourceVisible,
  clearSource: clearOverlaySource,
});
let _overlayHost = DEFAULT_OVERLAY_HOST;
const ORBIT_PATH_STEPS = 180;
const POSITION_UPDATE_MS = 1000;
const RING_ROTATION_MS = 1000;

const CATALOG_GROUPS = [
  { tag: 'stations', path: 'stations' },
  { tag: 'visual', path: 'visual' },
  { tag: 'gps-ops', path: 'gps-ops' },
  { tag: 'glonass', path: 'glo-ops' },
  { tag: 'galileo', path: 'galileo' },
  { tag: 'geo', path: 'geo' },
];

const DENSE_GROUP_PATH = 'starlink';
const DENSE_REFRESH_FRAMES = 300;
const DENSE_CREATE_CHUNK = 1500;

const TRACK_VIEW_FROM_LEO = new Cesium.Cartesian3(-450000, -450000, 350000);
const HIGH_ORBIT_ALTITUDE_M = 2000000;
const TRACK_VIEW_FROM_HIGH_SCALE = 4;

const POINT_OUTLINE = Cesium.Color.WHITE.withAlpha(0.3);
const _classColor = (group) => Cesium.Color.fromCssColorString(satelliteClassColor(group));

const POINT_STYLES = {

  iss: {
    pixelSize: 12,
    color: Cesium.Color.fromCssColorString('#ff4444'),
    outlineColor: POINT_OUTLINE,
    outlineWidth: 2,
  },
  stations: {
    pixelSize: 8,
    color: _classColor('stations'),
    outlineColor: POINT_OUTLINE,
    outlineWidth: 0,
  },
  visual: {
    pixelSize: 6,
    color: _classColor('visual'),
    outlineColor: POINT_OUTLINE,
    outlineWidth: 0,
  },

  'gps-ops': {
    pixelSize: 6,
    color: _classColor('gps-ops'),
    outlineColor: POINT_OUTLINE,
    outlineWidth: 0,
  },
  glonass: {
    pixelSize: 6,
    color: _classColor('glonass'),
    outlineColor: POINT_OUTLINE,
    outlineWidth: 0,
  },
  galileo: {
    pixelSize: 6,
    color: _classColor('galileo'),
    outlineColor: POINT_OUTLINE,
    outlineWidth: 0,
  },
  geo: {
    pixelSize: 5,
    color: _classColor('geo'),
    outlineColor: POINT_OUTLINE,
    outlineWidth: 0,
  },

  dense: {
    pixelSize: 3,
    color: _classColor('dense').withAlpha(0.9),
    outlineColor: POINT_OUTLINE,
    outlineWidth: 0,
  },
};

function _pointStyleFor(noradId, group) {
  if (noradId === ISS_NORAD) return POINT_STYLES.iss;
  return POINT_STYLES[group] || POINT_STYLES.visual;
}

let _catalog = new Map();
let _pointCollection = null;
let _points = new Map();

let _detectionObjects = new Map();

let _orbitPaths = new Map();
let _count = 0;
let _lastUpdate = null;

let _lastError = null;
const _activeUpdateControllers = new Set();
let _denseLoadController = null;

function _abortActiveUpdates() {
  for (const controller of _activeUpdateControllers) controller.abort();
  _activeUpdateControllers.clear();
  _denseLoadController?.abort();
  _denseLoadController = null;
}
let _viewer = null;
let _preRenderListener = null;
let _lastPropagation = 0;
let _lastRingRotation = 0;
let _lastFocusUpdate = 0;

let _activeFocusCount = 0;
const _scratchFocusScreen = new Cesium.Cartesian2();
let _enabled = false;

let _trackedNorad = null;
let _pendingTrackingRestore = null;
let _trackingIntentGeneration = 0;
let _trackingRefreshEpoch = 0;
let _lastTrackingRefreshOutcome = {
  epoch: 0,
  status: 'unavailable',
  failedGroups: [],
};
let _trackedEntity = null;
let _clickHandler = null;

let _trackedEntityChangedRemove = null;

let _params = { catalog: 'core', showPoints: true, showOrbits: true };
let _denseIds = [];
let _denseCursor = 0;
let _denseLoadToken = 0;
let _denseLoadPromise = null;

let _denseStatus = 'idle';

let _denseError = null;

let _catalogRevision = 0;
let _classTallyCache = { revision: -1, counts: null };

let _rowControlsListener = null;

function _notifyRowControls() {
  try {
    _rowControlsListener?.();
  } catch (error) {
    console.warn('[Data:Satellites] row-controls listener failed:', error);
  }
}

function _classTally() {
  if (_classTallyCache.counts && _classTallyCache.revision === _catalogRevision) {
    return _classTallyCache.counts;
  }
  const entries = [];

  for (const [noradId, sat] of _catalog) {
    entries.push({ group: sat.group, isIss: noradId === ISS_NORAD });
  }
  const counts = tallySatelliteClasses(entries);
  _classTallyCache = { revision: _catalogRevision, counts };
  return counts;
}

export function satelliteVisualsVisible(layerEnabled, requestedVisible) {
  return Boolean(layerEnabled) && Boolean(requestedVisible);
}

export function satelliteCatalogModeChanged(currentCatalog, requestedCatalog) {
  return (requestedCatalog === 'core' || requestedCatalog === 'dense')
    && requestedCatalog !== currentCatalog;
}

export function createIssOverlayEntry(position) {
  return {
    id: String(ISS_NORAD),
    position,
    variant: 'label',
    title: 'ISS',
    accent: '#ff4444',
    priority: 1000,
    collisionGroup: 'ambient-label',
    paintLane: 'ambient-label',
    interactive: false,
    distanceScale: {
      near: 1_000_000,
      nearValue: 1,
      far: 30_000_000,
      farValue: 0.4,
    },
    gapPx: 14,
    verticalOnly: true,
    placement: 'above',
    edgeFade: 'keyhole',
    horizonCull: true,
    terrainOcclusion: false,
  };
}

function _issDisplayCached() {
  return _points.get(ISS_NORAD)?.position || null;
}

const DOCKED_COMPANION_RADIUS_M = 2000;

const DOCKED_SCAN_INTERVAL_MS = 1000;

let _dockedCompanions = new Set();
let _lastDockedScanMs = Number.NEGATIVE_INFINITY;

function _refreshDockedCompanions(nowMs) {
  const trackedPosition = _trackedNorad === null ? null : _trackedDisplayCached();
  if (!trackedPosition) {
    if (_dockedCompanions.size === 0) return false;
    _dockedCompanions = new Set();
    return true;
  }
  if (nowMs - _lastDockedScanMs < DOCKED_SCAN_INTERVAL_MS) return false;
  _lastDockedScanMs = nowMs;
  const radiusSq = DOCKED_COMPANION_RADIUS_M * DOCKED_COMPANION_RADIUS_M;
  let changed = false;
  let found = 0;
  const next = new Set();
  for (const [noradId, point] of _points) {
    if (noradId === _trackedNorad || !point?.position) continue;
    const dx = point.position.x - trackedPosition.x;
    const dy = point.position.y - trackedPosition.y;
    const dz = point.position.z - trackedPosition.z;
    if (dx * dx + dy * dy + dz * dz > radiusSq) continue;
    next.add(noradId);
    found++;
    if (!_dockedCompanions.has(noradId)) changed = true;
  }
  if (found !== _dockedCompanions.size) changed = true;
  if (changed) _dockedCompanions = next;
  return changed;
}

function _dockedCompanionNames() {
  const names = [];
  for (const noradId of _dockedCompanions) {
    names.push(_catalog.get(noradId)?.name?.trim() || `SAT-${noradId}`);
  }
  return names.sort();
}

function _syncIssOverlay() {

  const visible = _enabled && _params.showOrbits && _trackedNorad !== ISS_NORAD
    && !_dockedCompanions.has(ISS_NORAD)
    && _catalog.has(ISS_NORAD) && _issDisplayCached();
  if (!visible) {
    _overlayHost.clearSource(ISS_OVERLAY_SOURCE_ID);
    _overlayHost.setVisible(ISS_OVERLAY_SOURCE_ID, false);
    return;
  }
  _overlayHost.setEntries(
    ISS_OVERLAY_SOURCE_ID,
    [createIssOverlayEntry(_issDisplayCached)],
    ISS_OVERLAY_SOURCE_OPTIONS,
  );
  _overlayHost.setVisible(ISS_OVERLAY_SOURCE_ID, true);
}

let _trackedFrameNumber = -1;
let _trackedFrameGeo = null;
const _trackedFrameCartesian = new Cesium.Cartesian3();

let _trackedFrameNowForTest = null;

const _scratchCartesian = new Cesium.Cartesian3();
const _scratchRingRotation = new Cesium.Matrix3();

export function orbitFrameModelMatrix(
  gmstAtBake,
  nowDate,
  result = new Cesium.Matrix4(),
) {
  const deltaGmst = gstime(nowDate) - gmstAtBake;
  const rotation = Cesium.Matrix3.fromRotationZ(-deltaGmst, _scratchRingRotation);
  return Cesium.Matrix4.fromRotationTranslation(
    rotation,
    Cesium.Cartesian3.ZERO,
    result,
  );
}

function parseTLE(text) {
  const lines = text.trim().split('\n').map(l => l.trim()).filter(l => l.length > 0);
  const result = [];
  for (let i = 0; i < lines.length - 2; i += 3) {
    const name = lines[i];
    const line1 = lines[i + 1];
    const line2 = lines[i + 2];
    if (line1.startsWith('1 ') && line2.startsWith('2 ')) {
      result.push({ name, line1, line2 });
    }
  }
  return result;
}

function propagatePosition(satrec, date) {
  try {
    const posVel = propagate(satrec, date);
    if (!posVel.position || typeof posVel.position === 'boolean') return null;

    const gmst = gstime(date);
    const geo = eciToGeodetic(posVel.position, gmst);
    const velocity = posVel.velocity && typeof posVel.velocity !== 'boolean'
      ? posVel.velocity
      : null;
    const speedMps = velocity
      ? Math.hypot(velocity.x, velocity.y, velocity.z) * 1000
      : null;

    return {
      longitude: degreesLong(geo.longitude),
      latitude: degreesLat(geo.latitude),
      altitude: geo.height * 1000,
      speedMps: Number.isFinite(speedMps) ? speedMps : null,
    };
  } catch {
    return null;
  }
}

function orbitalPeriodSeconds(satrec) {
  const meanMotion = satrec.no * (1440 / (2 * Math.PI));
  return 86400 / Math.max(meanMotion, 0.1);
}

function computeOrbitPath(satrec, referenceDate) {
  const periodSec = orbitalPeriodSeconds(satrec);
  const stepSec = periodSec / ORBIT_PATH_STEPS;

  const positions = [];
  const baseTime = referenceDate.getTime();

  const fixedGmst = gstime(referenceDate);

  for (let i = 0; i <= ORBIT_PATH_STEPS; i++) {
    const t = new Date(baseTime + i * stepSec * 1000);
    try {
      const posVel = propagate(satrec, t);
      if (!posVel.position || typeof posVel.position === 'boolean') continue;
      const geo = eciToGeodetic(posVel.position, fixedGmst);
      positions.push(Cesium.Cartesian3.fromDegrees(
        degreesLong(geo.longitude),
        degreesLat(geo.latitude),
        geo.height * 1000
      ));
    } catch { continue; }
  }

  return positions;
}

function _showOrbitPath(noradId, color) {
  if (_orbitPaths.has(noradId)) return;

  const sat = _catalog.get(noradId);
  if (!sat || !_viewer) return;

  const bakeDate = new Date();
  const basePositions = computeOrbitPath(sat.satrec, bakeDate);
  if (basePositions.length < 2) return;

  const pathColor = color || Cesium.Color.CYAN;

  const primitive = new Cesium.Primitive({
    geometryInstances: new Cesium.GeometryInstance({
      geometry: new Cesium.PolylineGeometry({
        positions: basePositions,
        width: noradId === ISS_NORAD ? 2.5 : 2.0,
        vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT,
      }),
      attributes: {
        color: Cesium.ColorGeometryInstanceAttribute.fromColor(pathColor.withAlpha(0.6)),
        depthFailColor: Cesium.ColorGeometryInstanceAttribute.fromColor(pathColor.withAlpha(0.35)),
      },
    }),
    appearance: new Cesium.PolylineColorAppearance({ translucent: true }),
    depthFailAppearance: new Cesium.PolylineColorAppearance({ translucent: true }),
    asynchronous: false,
    allowPicking: false,
  });
  _viewer.scene.primitives.add(primitive);

  _orbitPaths.set(noradId, {
    primitive,

    gmstAtBake: gstime(bakeDate),
  });
}

function _updateOrbitPathRotations(nowDate) {
  if (_orbitPaths.size === 0) return;

  for (const path of _orbitPaths.values()) {
    if (!path.primitive) continue;
    orbitFrameModelMatrix(path.gmstAtBake, nowDate, path.primitive.modelMatrix);
  }
}

function _hideOrbitPath(noradId) {
  const path = _orbitPaths.get(noradId);
  if (path) {
    if (_viewer) _viewer.scene.primitives.remove(path.primitive);
    _orbitPaths.delete(noradId);
  }
}

function _normalizeTrackedNorad(candidate) {
  const numeric = Number(candidate);
  if (!Number.isFinite(numeric)) return null;
  const rounded = Math.trunc(numeric);
  return rounded > 0 ? rounded : null;
}

function _emitAwarenessEvent(type, detail) {
  if (typeof window === 'undefined' || !window.dispatchEvent || typeof CustomEvent === 'undefined') return;
  window.dispatchEvent(new CustomEvent(type, { detail }));
}

function _applyPendingTrackingRestore() {
  const pending = _pendingTrackingRestore;
  if (!pending || pending.generation !== _trackingIntentGeneration || !_enabled) return false;
  if (!_viewer || !_catalog.has(pending.id) || !_points.has(pending.id)) return false;
  _pendingTrackingRestore = null;
  _trackSatellite(pending.id, { origin: pending.origin });
  return _trackedNorad === pending.id;
}

function _cancelPendingTrackingRestore() {
  _trackingIntentGeneration += 1;
  _pendingTrackingRestore = null;
}

function _clearTracking(skipViewerUntrack = false, { origin = 'programmatic' } = {}) {

  _dockedCompanions = new Set();
  _lastDockedScanMs = Number.NEGATIVE_INFINITY;
  if (!_trackedNorad) {
    clearFocusTarget('satellites');
    _syncIssOverlay();
    return;
  }
  const clearedNorad = _trackedNorad;
  clearFocusTarget('satellites', _trackedNorad);

  const lastPos = _points.get(_trackedNorad);

  if (lastPos) {
    const style = _pointStyleFor(_trackedNorad, _catalog.get(_trackedNorad)?.group);
    lastPos.show = true;
    lastPos.pixelSize = style.pixelSize;
    lastPos.color = style.color;
    lastPos.outlineColor = style.outlineColor;
    lastPos.outlineWidth = style.outlineWidth;
    lastPos.disableDepthTestDistance = 0;
  }

  _trackedFrameNumber = -1;
  _trackedFrameGeo = null;

  if (_trackedNorad !== ISS_NORAD) {
    _hideOrbitPath(_trackedNorad);
  }
  if (_viewer && !skipViewerUntrack) _viewer.trackedEntity = undefined;
  if (_trackedEntity) {
    _viewer.entities.remove(_trackedEntity);
    _trackedEntity = null;
  }
  _trackedNorad = null;
  _syncIssOverlay();
  clearTrackedSubjectContext('satellites');
  _contextRefreshedAtMs = 0;
  _emitAwarenessEvent('gev:awareness-subject-cleared', {
    layerId: 'satellites', id: clearedNorad, origin,
  });
}

function _getTrackedFramePosition() {
  if (_trackedNorad === null) return null;
  const sat = _catalog.get(_trackedNorad);
  if (!sat) return null;

  const frameNumber = _viewer?.scene?.frameState?.frameNumber ?? -1;
  if (frameNumber === -1 || frameNumber !== _trackedFrameNumber || _trackedFrameGeo === null) {
    const pos = propagatePosition(
      sat.satrec,
      _trackedFrameNowForTest ? new Date(_trackedFrameNowForTest()) : new Date(),
    );
    if (!pos) return _trackedFrameGeo;
    _trackedFrameGeo = pos;
    Cesium.Cartesian3.fromDegrees(pos.longitude, pos.latitude, pos.altitude, undefined, _trackedFrameCartesian);
    _trackedFrameNumber = frameNumber;

    const clusterChanged = _refreshDockedCompanions(
      _trackedFrameNowForTest ? _trackedFrameNowForTest() : Date.now(),
    );
    _updateTrackedSatelliteLabelModel();

    _refreshTrackedSubjectContext();
    if (clusterChanged) _syncIssOverlay();
    const name = sat.name?.trim() || `SAT-${_trackedNorad}`;
    const altitudeText = `${Math.round(pos.altitude / 1000)} km · NORAD ${_trackedNorad}`;
    const labelWidthPx = Math.max(name.length, altitudeText.length) * 7.8 + 20;
    const labelHeightPx = 2 * 13 + 12;
    const trackedPointDiameterPx = 14 + 4;

    publishFocusTargetFromCachedPosition({
      ownerLayer: 'satellites',
      id: _trackedNorad,
      scene: _viewer?.scene,
      camera: _viewer?.camera,
      displayPosition: _trackedFrameCartesian,
      widthPx: Math.max(trackedPointDiameterPx, Math.min(260, labelWidthPx)),

      heightPx: trackedPointDiameterPx + 18 + labelHeightPx,
    });
  }
  return _trackedFrameGeo;
}

function _trackedDisplayCached() {
  return _trackedFrameGeo ? _trackedFrameCartesian : null;
}

let _contextRefreshedAtMs = 0;

const CONTEXT_REFRESH_INTERVAL_MS = 1000;

function _contextSubjectMetadata(noradId, position = null) {
  const sat = _catalog.get(noradId);
  if (!sat) return null;
  const pos = position || _getTrackedFramePosition();
  if (!pos) return null;
  const name = sat.name?.trim() || `SAT-${noradId}`;
  const altitudeKm = Number.isFinite(pos.altitude) ? Math.round(pos.altitude / 1000) : null;
  return {
    id: String(noradId),
    layerId: 'satellites',
    layerName: 'Satellites',
    source: 'CelesTrak',
    label: name,
    latitude: pos.latitude,
    longitude: pos.longitude,

    properties: {
      name,
      operator: '',
      noradId: String(noradId),
      class: satelliteClassLabel(sat.group, { isIss: noradId === ISS_NORAD }),
      altitude: altitudeKm === null ? '' : `${altitudeKm.toLocaleString('en-US')} km`,
    },
  };
}

async function _reconcileTrackedSubjectContext() {
  const subjectAtStart = _trackedNorad;
  if (subjectAtStart === null) return;

  const denseSettlement = _params.catalog === 'dense' ? _denseLoadPromise : null;
  if (denseSettlement) {
    try {
      await denseSettlement;
    } catch {

    }
  }

  if (_trackedNorad !== subjectAtStart) return;

  const metadata = _contextSubjectMetadata(subjectAtStart);
  if (metadata) {
    const store = getContextStore();
    const key = String(subjectAtStart);
    if (store.entities.has(key)) {
      refreshTrackedSubjectContext(metadata);
    } else if (!store.selectedEntityId) {

      selectTrackedSubjectContext(metadata);
    }
    _contextRefreshedAtMs = Date.now();
    return;
  }

  if (_catalog.size === 0) return;
  if (_lastTrackingRefreshOutcome?.status !== 'accepted') return;

  if (denseSettlement && _denseStatus !== 'ready') return;
  clearTrackedSubjectContext('satellites');
  _contextRefreshedAtMs = 0;
}

function _refreshTrackedSubjectContext() {
  if (_trackedNorad === null) return;
  const now = Date.now();
  if (now - _contextRefreshedAtMs < CONTEXT_REFRESH_INTERVAL_MS) return;
  _contextRefreshedAtMs = now;
  refreshTrackedSubjectContext(_contextSubjectMetadata(_trackedNorad));
}

function _updateTrackedSatelliteLabelModel(fallbackAltitudeM = null) {
  if (!_trackedEntity || _trackedNorad === null) return;
  const sat = _catalog.get(_trackedNorad);
  const title = sat?.name?.trim() || `SAT-${_trackedNorad}`;
  const altitudeM = _trackedFrameGeo?.altitude ?? fallbackAltitudeM;
  const detail = `${Number.isFinite(altitudeM) ? Math.round(altitudeM / 1000) : '?'} km · NORAD ${_trackedNorad}`;

  const details = [satelliteClassLabel(sat?.group, { isIss: _trackedNorad === ISS_NORAD }), detail];

  const companions = _dockedCompanionNames();
  if (companions.length > 0) {
    const extra = companions.length - 1;
    details.push(`DOCKED · ${companions[0]}${extra > 0 ? ` · +${extra}` : ''}`);
  }
  const current = _trackedEntity.gevLabelModel;

  const unchanged = current?.title === title
    && current?.details?.length === details.length
    && details.every((line, index) => current.details[index] === line);
  if (unchanged) return;
  _trackedEntity.gevLabelModel = { title, details, accent: '#ffd84d' };
  refreshTrackedReadout(_trackedEntity);
}

function _trackSatellite(noradId, { origin = 'programmatic' } = {}) {
  _clearTracking(false, { origin });

  const point = _points.get(noradId);
  const sat = _catalog.get(noradId);
  if (!point || !sat) return;

  _trackedNorad = noradId;
  _trackedFrameNumber = -1;
  _trackedFrameGeo = null;
  _syncIssOverlay();

  point.show = false;

  _showOrbitPath(noradId, Cesium.Color.YELLOW);

  const positionProperty = new Cesium.CallbackProperty(() => {
    const pos = _getTrackedFramePosition();
    return pos ? _trackedFrameCartesian : point.position;
  }, false);

  const name = sat.name.trim();

  const initialPos = propagatePosition(sat.satrec, new Date());
  const viewScale = initialPos && initialPos.altitude > HIGH_ORBIT_ALTITUDE_M
    ? TRACK_VIEW_FROM_HIGH_SCALE
    : 1;
  const viewFrom = Cesium.Cartesian3.multiplyByScalar(
    TRACK_VIEW_FROM_LEO, viewScale, new Cesium.Cartesian3()
  );

  _trackedEntity = _viewer.entities.add({
    position: positionProperty,
    viewFrom,
    point: {
      pixelSize: 14,
      color: Cesium.Color.YELLOW,
      outlineColor: Cesium.Color.WHITE,
      outlineWidth: 2,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });
  _trackedEntity.gevSelectionOrigin = origin;
  _trackedEntity.gevTrackedId = `satellites:${noradId}`;
  _trackedEntity.gevDisplayPosition = _trackedDisplayCached;
  _updateTrackedSatelliteLabelModel(initialPos?.altitude ?? null);

  _emitAwarenessEvent('gev:awareness-subject-selected', {
    layerId: 'satellites',
    id: noradId,
    label: name,
    position: Cesium.Cartesian3.clone(point.position),
    origin,
  });
  selectTrackedSubjectContext(_contextSubjectMetadata(noradId, initialPos));
  _contextRefreshedAtMs = Date.now();

  _viewer.trackedEntity = _trackedEntity;
  console.log(`[Data:Satellites] Tracking ${name} (NORAD ${noradId})`);
}

function _propagateAll() {
  const now = new Date();
  let updated = 0;

  for (const [noradId, sat] of _catalog) {
    if (sat.group === 'dense') continue;
    const pos = propagatePosition(sat.satrec, now);
    if (!pos) continue;

    const cartesian = Cesium.Cartesian3.fromDegrees(pos.longitude, pos.latitude, pos.altitude);
    const point = _points.get(noradId);
    if (point) {
      point.position = cartesian;
      updated++;
    }
  }

  return updated;
}

function _propagateDenseChunk() {
  if (_denseIds.length === 0) return;
  const perFrame = Math.max(1, Math.ceil(_denseIds.length / DENSE_REFRESH_FRAMES));
  const now = new Date();
  for (let i = 0; i < perFrame; i++) {
    if (_denseCursor >= _denseIds.length) _denseCursor = 0;
    const noradId = _denseIds[_denseCursor++];
    if (noradId === _trackedNorad) continue;
    const sat = _catalog.get(noradId);
    const point = _points.get(noradId);
    if (!sat || !point) continue;
    const pos = propagatePosition(sat.satrec, now);
    if (pos) {
      point.position = Cesium.Cartesian3.fromDegrees(pos.longitude, pos.latitude, pos.altitude);
    }
  }
}

async function _loadDenseCatalog({ signal = null } = {}) {
  if (!_viewer || !_pointCollection) return { status: 'source-unavailable', reason: 'layer-unavailable' };
  _denseLoadController?.abort();
  const resourceController = new AbortController();
  _denseLoadController = resourceController;
  const loadSignal = signal
    ? AbortSignal.any([signal, resourceController.signal])
    : resourceController.signal;
  const token = ++_denseLoadToken;
  _denseStatus = 'loading';
  _denseError = null;
  _notifyRowControls();
  try {
    loadSignal.throwIfAborted();
    const res = await fetch(`/api/celestrak/${DENSE_GROUP_PATH}`, { signal: loadSignal });
    if (!res.ok) {
      console.warn(`[Data:Satellites] Dense group '${DENSE_GROUP_PATH}' fetch failed (${res.status})`);
      _denseLoadFailed(token, `feed unavailable (${res.status})`);
      return { status: 'source-unavailable', reason: `feed unavailable (${res.status})` };
    }
    const text = await res.text();
    loadSignal.throwIfAborted();
    if (token !== _denseLoadToken || _params.catalog !== 'dense') {
      return { status: 'superseded', reason: 'dense-load-superseded' };
    }

    const entries = parseTLE(text);
    const style = POINT_STYLES.dense;
    const now = new Date();
    let added = 0;

    for (let start = 0; start < entries.length; start += DENSE_CREATE_CHUNK) {
      loadSignal.throwIfAborted();
      if (token !== _denseLoadToken || _params.catalog !== 'dense' || !_pointCollection) {
        return { status: 'superseded', reason: 'dense-load-superseded' };
      }
      const end = Math.min(start + DENSE_CREATE_CHUNK, entries.length);
      for (let i = start; i < end; i++) {
        const entry = entries[i];
        const satrec = twoline2satrec(entry.line1, entry.line2);
        if (!satrec || satrec.error !== 0) continue;
        const noradId = Number(satrec.satnum);
        if (_catalog.has(noradId)) continue;
        const pos = propagatePosition(satrec, now);
        if (!pos) continue;

        _catalog.set(noradId, { name: entry.name, satrec, group: 'dense' });
        const point = _pointCollection.add({
          position: Cesium.Cartesian3.fromDegrees(pos.longitude, pos.latitude, pos.altitude),
          pixelSize: style.pixelSize,
          color: style.color,
          outlineColor: style.outlineColor,
          outlineWidth: style.outlineWidth,
          scaleByDistance: new Cesium.NearFarScalar(1e6, 1.5, 2e7, 0.6),
          id: noradId,
        });
        _points.set(noradId, point);
        _denseIds.push(noradId);
        added++;
      }

      await new Promise(resolve => setTimeout(resolve, 0));
      loadSignal.throwIfAborted();
    }

    if (added === 0) {
      console.warn(`[Data:Satellites] Dense group '${DENSE_GROUP_PATH}' returned no usable satellites`);
      _denseLoadFailed(token, 'feed returned no satellites');
      return { status: 'source-unavailable', reason: 'feed returned no satellites' };
    }

    _count = _points.size;
    _catalogRevision++;
    _denseStatus = 'ready';
    console.log(`[Data:Satellites] Dense catalog: +${added} ${DENSE_GROUP_PATH} (points only)`);

    _notifyRowControls();
    _applyPendingTrackingRestore();
    return { status: 'ready', added };
  } catch (e) {
    if (loadSignal.aborted || e?.name === 'AbortError') {
      return { status: 'cancelled', reason: String(loadSignal.reason || 'aborted') };
    }
    console.warn('[Data:Satellites] Dense catalog load failed:', e);
    _denseLoadFailed(token, 'feed unreachable');
    return { status: 'source-unavailable', reason: 'feed unreachable' };
  } finally {
    if (_denseLoadController === resourceController) _denseLoadController = null;
  }
}

function _denseLoadFailed(token, reason) {

  if (token !== _denseLoadToken) return;
  _params.catalog = 'core';
  _removeDenseCatalog();
  _denseStatus = 'failed';
  _denseError = reason;
  _notifyRowControls();
}

function _removeDenseCatalog() {
  _denseLoadController?.abort();
  _denseLoadController = null;
  _denseLoadToken++;
  if (_trackedNorad !== null && _catalog.get(_trackedNorad)?.group === 'dense') {
    _clearTracking();
  }
  for (const noradId of _denseIds) {
    const point = _points.get(noradId);
    if (point && _pointCollection) _pointCollection.remove(point);
    _points.delete(noradId);
    _catalog.delete(noradId);
  }
  _denseIds = [];
  _denseCursor = 0;
  _count = _points.size;
  _catalogRevision++;
}

function _preRenderTick() {
  if (!_enabled) return;
  const now = focusNowMs(Date.now());

  const interval = _trackedNorad ? 200 : POSITION_UPDATE_MS;

  if (_params.showPoints && now - _lastPropagation >= interval) {
    _propagateAll();
    _lastPropagation = now;
  }

  if (_params.showPoints) _propagateDenseChunk();

  if (_trackedNorad !== null) {
    const pos = _getTrackedFramePosition();
    const point = _points.get(_trackedNorad);
    if (pos && point) {
      point.position = _trackedFrameCartesian;
    }
  }

  _updatePointFocus(now);

  if (_params.showOrbits && now - _lastRingRotation >= RING_ROTATION_MS) {
    _updateOrbitPathRotations(new Date(now));
    _lastRingRotation = now;
  }
}

export function _setTrackedSatelliteRefreshStateForTest({
  noradId,
  name,
  satrec,
  entity,
  point,
  viewer,
  now,

  neighbours = [],
}) {
  _viewer = viewer;
  _catalog = new Map([[noradId, { name, satrec, group: 'stations' }]]);
  _points = new Map([[noradId, point]]);
  for (const neighbour of neighbours) {
    _catalog.set(neighbour.noradId, {
      name: neighbour.name,
      satrec: neighbour.satrec || satrec,
      group: neighbour.group || 'stations',
    });
    _points.set(neighbour.noradId, neighbour.point);
  }
  _dockedCompanions = new Set();
  _lastDockedScanMs = Number.NEGATIVE_INFINITY;
  _trackedNorad = noradId;
  _trackedEntity = entity;
  _trackedFrameNumber = -1;
  _trackedFrameGeo = null;
  _trackedFrameNowForTest = now;
  _params = { catalog: 'core', showPoints: false, showOrbits: false };
  _enabled = true;
}

export function _setSatelliteTrackingRefreshOutcomeForTest({
  status = 'accepted',
  failedGroups = [],
  catalog = 'core',
  densePromise = null,
} = {}) {
  const epoch = ++_trackingRefreshEpoch;
  _lastTrackingRefreshOutcome = { epoch, status, failedGroups: [...failedGroups] };
  _params.catalog = catalog;
  _denseLoadPromise = densePromise || Promise.resolve({ status: 'not-requested' });
}

export function _trackedFrameCartesianForTest() {
  return _trackedFrameCartesian;
}

export function _runSatellitePreRenderForTest() {
  _preRenderTick();
}

export function _setDenseCatalogStateForTest({ catalog = 'core', showPoints = true } = {}) {
  _viewer = { scene: { primitives: { add: (p) => p, remove() {} } } };

  _overlayHost = { setEntries() {}, setVisible() {}, clearSource() {} };
  _pointCollection = {
    show: true,
    add: (opts) => ({ ...opts }),
    remove() {},
    removeAll() {},
  };
  _catalog = new Map();
  _points = new Map();
  _detectionObjects = new Map();
  _orbitPaths = new Map();
  _denseIds = [];
  _denseCursor = 0;
  _denseLoadToken++;
  _denseStatus = 'idle';
  _denseError = null;
  _catalogRevision++;
  _trackedNorad = null;
  _cancelPendingTrackingRestore();
  _params = { catalog, showPoints, showOrbits: false };
  _enabled = true;
}

export function _clearDenseCatalogStateForTest() {
  _rowControlsListener = null;
  _overlayHost = DEFAULT_OVERLAY_HOST;
  _orbitPaths = new Map();
  _viewer = null;
  _pointCollection = null;
  _catalog = new Map();
  _points = new Map();
  _denseIds = [];
  _denseLoadToken++;
  _denseStatus = 'idle';
  _denseError = null;
  _params = { catalog: 'core', showPoints: true, showOrbits: true };
  _cancelPendingTrackingRestore();
  _enabled = false;
}

export function _catalogGroupForTest(noradId) {
  return _catalog.get(Number(noradId))?.group;
}

export function _setSatelliteLabelLifecycleStateForTest({
  viewer,
  satrec,
  point,
  overlayHost,
  preservePending = false,
}) {
  _viewer = viewer;
  _catalog = new Map([[ISS_NORAD, { name: 'ISS (ZARYA)', satrec, group: 'stations' }]]);
  _points = new Map([[ISS_NORAD, point]]);
  _orbitPaths = new Map([[
    ISS_NORAD,
    { primitive: { show: true, modelMatrix: new Cesium.Matrix4() }, gmstAtBake: 0 },
  ]]);
  _trackedNorad = null;
  _trackedEntity = null;
  if (!preservePending) _cancelPendingTrackingRestore();
  _trackedFrameNumber = -1;
  _trackedFrameGeo = null;
  _enabled = true;
  _params = { catalog: 'core', showPoints: true, showOrbits: true };
  _overlayHost = overlayHost || DEFAULT_OVERLAY_HOST;
  _syncIssOverlay();
}

export function _trackIssForTest() {
  _trackSatellite(ISS_NORAD);
  return _trackedEntity;
}

export function _pendingSatelliteTrackingRestoreForTest() {
  return _pendingTrackingRestore?.id ?? null;
}

export function _applyPendingSatelliteTrackingRestoreForTest() {
  return _applyPendingTrackingRestore();
}

export function _removeSatelliteTrackingCandidateForTest(noradId) {
  const id = Number(noradId);
  _catalog.delete(id);
  _points.delete(id);
}

export function _clearSatelliteLabelLifecycleForTest() {
  _clearTracking();
  _enabled = false;
  _overlayHost.clearSource(ISS_OVERLAY_SOURCE_ID);
  _overlayHost.setVisible(ISS_OVERLAY_SOURCE_ID, false);
  _overlayHost = DEFAULT_OVERLAY_HOST;
}

function _updatePointFocus(nowMs) {
  const target = getFocusTarget();
  if (!_params.showPoints || !focusPassIsNeeded(target, _activeFocusCount)) return;
  if (nowMs - _lastFocusUpdate < 80) return;
  _lastFocusUpdate = nowMs;
  const scene = _viewer.scene;
  const camera = _viewer.camera;
  const result = applySatellitePointFocusDeemphasis({
    points: _points,
    trackedId: _trackedNorad,
    target,
    previousActiveCount: _activeFocusCount,
    nowMs,
    screenPositionFor: (position) => (
      Cesium.SceneTransforms.worldToWindowCoordinates(scene, position, _scratchFocusScreen)
    ),
    cameraDistanceFor: (position) => Cesium.Cartesian3.distance(camera.positionWC, position),
    baseColorFor: (noradId) => _pointStyleFor(noradId, _catalog.get(noradId)?.group).color,
  });
  _activeFocusCount = result.activeCount;
}

export function applySatellitePointFocusDeemphasis({
  points,
  trackedId,
  target,
  previousActiveCount = 0,
  nowMs,
  screenPositionFor,
  cameraDistanceFor,
  baseColorFor,
  params,
}) {
  if (!focusPassIsNeeded(target, previousActiveCount)) {
    return { writes: 0, transitioning: false, activeCount: 0, ran: false };
  }
  let writes = 0;
  let transitioning = false;
  let activeCount = 0;
  for (const [noradId, point] of points || []) {
    if (noradId === trackedId || !point?.position) continue;
    const cameraDistance = cameraDistanceFor(point.position);
    const distanceScale = nearFarScalarValueAtDistance(point.scaleByDistance, cameraDistance);
    const halfExtentPx = (point.pixelSize || 5) * distanceScale * 0.5;
    const focus = advanceSpriteFocus(point, {

      screenPosition: point.show === false ? null : screenPositionFor(point.position),
      cameraDistance,
      nowMs,
      target,
      params,
      spriteHalfWidthPx: halfExtentPx,
      spriteHalfHeightPx: halfExtentPx,
    });
    transitioning ||= focus.transitioning;
    if (focus.active) activeCount += 1;
    const base = baseColorFor(noradId);
    const alpha = base.alpha * focus.factor;
    if (focusAlphaNeedsWrite(point.color?.alpha, alpha, params)) {

      point.color = base.withAlpha(alpha);
      writes += 1;
    }
  }
  return { writes, transitioning, activeCount, ran: true };
}

const satellitesLayer = {
  id: 'satellites',
  name: 'Satellites',
  icon: '🛰️',
  source: 'CelesTrak',
  updateInterval: 0,
  refreshInterval: 5 * 60 * 1000,

  async init(viewer) {
    _abortActiveUpdates();
    clearFocusTarget('satellites');
    _viewer = viewer;
    _catalog = new Map();
    _points = new Map();
    _detectionObjects = new Map();
    _orbitPaths = new Map();
    _count = 0;
    _lastUpdate = null;
    _trackedNorad = null;
    _cancelPendingTrackingRestore();
    _trackedEntity = null;
    _trackedFrameNumber = -1;
    _trackedFrameGeo = null;
    _trackedFrameNowForTest = null;
    _lastFocusUpdate = 0;
    _activeFocusCount = 0;
    _enabled = false;
    _overlayHost.clearSource(ISS_OVERLAY_SOURCE_ID);
    _overlayHost.setVisible(ISS_OVERLAY_SOURCE_ID, false);

    _denseIds = [];
    _denseCursor = 0;
    _denseLoadPromise = null;
    _denseLoadToken++;
    _denseStatus = 'idle';
    _denseError = null;
    _catalogRevision++;

    _pointCollection = new Cesium.PointPrimitiveCollection();
    viewer.scene.primitives.add(_pointCollection);

    _installClickHandler(viewer);

    _preRenderListener = viewer.scene.preRender.addEventListener(_preRenderTick);

    console.log('[Data:Satellites] Initialized');
  },

  enable(viewer) {
    _enabled = true;
    holdContinuousRender('satellites');
    if (_pointCollection) _pointCollection.show = satelliteVisualsVisible(_enabled, _params.showPoints);

    for (const path of _orbitPaths.values()) path.primitive.show = satelliteVisualsVisible(_enabled, _params.showOrbits);
    _syncIssOverlay();

    _installClickHandler(viewer);

    registerPickOwner('satellites', (pickedId) => {
      const norad = Number(pickedId);
      return Number.isFinite(norad) && _points.has(norad);
    });
    if (!_preRenderListener && viewer) {
      _preRenderListener = viewer.scene.preRender.addEventListener(_preRenderTick);
    }
    _applyPendingTrackingRestore();
  },

  disable(viewer) {
    _abortActiveUpdates();
    _cancelPendingTrackingRestore();
    _enabled = false;
    releaseContinuousRender('satellites');
    if (_pointCollection) _pointCollection.show = false;
    for (const path of _orbitPaths.values()) path.primitive.show = false;
    _clearTracking();
    _syncIssOverlay();

    if (_clickHandler) {
      _clickHandler.destroy();
      _clickHandler = null;
    }
    if (_trackedEntityChangedRemove) {
      _trackedEntityChangedRemove();
      _trackedEntityChangedRemove = null;
    }
    document.removeEventListener('keydown', _onKeyDown);
    unregisterPickOwner('satellites');
    if (_preRenderListener) {
      _preRenderListener();
      _preRenderListener = null;
    }
  },

  async update(viewer, { signal = null } = {}) {
    const trackingRefreshEpoch = ++_trackingRefreshEpoch;
    _lastTrackingRefreshOutcome = {
      epoch: trackingRefreshEpoch,
      status: 'source-unavailable',
      failedGroups: [],
    };
    const resourceController = new AbortController();
    _activeUpdateControllers.add(resourceController);
    const updateSignal = signal
      ? AbortSignal.any([signal, resourceController.signal])
      : resourceController.signal;
    try {
      updateSignal.throwIfAborted();

      const results = await Promise.all(CATALOG_GROUPS.map(async (groupDef) => {
        try {
          const res = await fetch(`/api/celestrak/${groupDef.path}`, { signal: updateSignal });
          if (!res.ok) return { ...groupDef, entries: [], ok: false };
          const entries = parseTLE(await res.text());
          updateSignal.throwIfAborted();
          return { ...groupDef, entries, ok: entries.length > 0 };
        } catch (error) {
          if (updateSignal.aborted || error?.name === 'AbortError') throw error;
          return { ...groupDef, entries: [], ok: false };
        }
      }));
      updateSignal.throwIfAborted();

      const failed = results.filter(r => !r.ok).map(r => r.path);
      if (failed.length > 0) {
        console.warn(`[Data:Satellites] Groups failed or empty: ${failed.join(', ')}`);
      }
      console.log(`[Data:Satellites] Loaded ${results.map(r => `${r.tag}:${r.entries.length}`).join(' ')}`);

      if (results.every(r => !r.ok)) {
        _lastError = 'CelesTrak unreachable';
        console.warn('[Data:Satellites] All CelesTrak groups failed — keeping existing catalog, surfacing outage');

        return;
      }

      _lastError = failed.length
        ? `${failed.length} CelesTrak group${failed.length === 1 ? '' : 's'} unavailable`
        : null;

      _pointCollection.removeAll();
      _points.clear();
      for (const path of _orbitPaths.values()) viewer.scene.primitives.remove(path.primitive);
      _orbitPaths.clear();
      _catalog.clear();

      _detectionObjects.clear();
      _denseIds = [];
      _denseCursor = 0;
      _denseLoadController?.abort();
      _denseLoadController = null;
      _denseLoadToken++;
      _syncIssOverlay();

      const now = new Date();

      const allEntries = [];
      for (const r of results) {
        for (const e of r.entries) allEntries.push({ ...e, group: r.tag });
      }

      const seen = new Set();

      for (const entry of allEntries) {
        const satrec = twoline2satrec(entry.line1, entry.line2);
        if (!satrec || satrec.error !== 0) continue;

        const noradId = Number(satrec.satnum);
        if (seen.has(noradId)) continue;
        seen.add(noradId);

        _catalog.set(noradId, {
          name: entry.name,
          satrec,
          group: entry.group,
        });

        const pos = propagatePosition(satrec, now);
        if (!pos) continue;

        const cartesian = Cesium.Cartesian3.fromDegrees(pos.longitude, pos.latitude, pos.altitude);

        const style = _pointStyleFor(noradId, entry.group);
        const point = _pointCollection.add({
          position: cartesian,
          pixelSize: style.pixelSize,
          color: style.color,
          outlineColor: style.outlineColor,
          outlineWidth: style.outlineWidth,
          scaleByDistance: new Cesium.NearFarScalar(1e6, 1.5, 2e7, 0.6),
          id: noradId,
        });

        _points.set(noradId, point);
      }

      if (_catalog.has(ISS_NORAD)) {
        _showOrbitPath(ISS_NORAD, POINT_STYLES.iss.color);
        const issPath = _orbitPaths.get(ISS_NORAD);
        if (issPath) issPath.primitive.show = _params.showOrbits;

        _syncIssOverlay();
      }

      _count = _points.size;
      _catalogRevision++;
      _lastUpdate = Date.now();
      _lastPropagation = Date.now();
      _lastTrackingRefreshOutcome = {
        epoch: trackingRefreshEpoch,
        status: failed.length ? 'partial' : 'accepted',
        failedGroups: [...failed],
      };
      console.log(`[Data:Satellites] ${_count} satellites active, ISS path shown`);

      _denseLoadPromise = _params.catalog === 'dense'
        ? _loadDenseCatalog({ signal: updateSignal })
        : Promise.resolve({ status: 'not-requested' });

      void _reconcileTrackedSubjectContext();
      _applyPendingTrackingRestore();

    } catch (e) {
      if (updateSignal.aborted || e?.name === 'AbortError') {
        throw new DOMException('Satellite update aborted', 'AbortError');
      }
      console.warn('[Data:Satellites] Fetch error:', e);
    } finally {
      _activeUpdateControllers.delete(resourceController);
    }
  },

  destroy(viewer) {
    _abortActiveUpdates();
    releaseContinuousRender('satellites');
    _enabled = false;
    _clearTracking();
    _cancelPendingTrackingRestore();
    if (_clickHandler) {
      _clickHandler.destroy();
      _clickHandler = null;
    }
    if (_trackedEntityChangedRemove) {
      _trackedEntityChangedRemove();
      _trackedEntityChangedRemove = null;
    }
    document.removeEventListener('keydown', _onKeyDown);
    unregisterPickOwner('satellites');
    if (_preRenderListener) {
      _preRenderListener();
      _preRenderListener = null;
    }
    _overlayHost.clearSource(ISS_OVERLAY_SOURCE_ID);
    _overlayHost.setVisible(ISS_OVERLAY_SOURCE_ID, false);
    if (_pointCollection) {
      viewer.scene.primitives.remove(_pointCollection);
      _pointCollection = null;
    }

    for (const path of _orbitPaths.values()) {
      viewer.scene.primitives.remove(path.primitive);
    }
    _points.clear();
    _detectionObjects.clear();
    _orbitPaths.clear();
    _catalog.clear();
    _denseIds = [];
    _denseCursor = 0;
    _denseLoadToken++;
    _denseStatus = 'idle';
    _denseError = null;
    _catalogRevision++;
    _rowControlsListener = null;
    _count = 0;
    _lastUpdate = null;
    _lastError = null;
    _lastFocusUpdate = 0;
    _activeFocusCount = 0;
    _trackingRefreshEpoch += 1;
    _lastTrackingRefreshOutcome = {
      epoch: _trackingRefreshEpoch,
      status: 'destroyed',
      failedGroups: [],
    };
    _viewer = null;
  },

  getDetectableObjects(options = {}) {
    if (!_pointCollection || !_pointCollection.show) return [];

    const eligibleCount = Math.max(1, _points.size - _denseIds.length);
    const maxCount = Number.isFinite(options.maxCount)
      ? Math.max(1, Math.floor(options.maxCount))
      : eligibleCount;
    const seed = Number.isFinite(options.seed) ? Math.floor(options.seed) : 0;
    const stride = Math.max(1, Math.ceil(eligibleCount / maxCount));
    const start = seed % stride;

    const result = [];
    let idx = 0;
    for (const [noradId, point] of _points) {
      if (_denseIds.length > 0 && _catalog.get(noradId)?.group === 'dense') continue;
      const shouldTake = ((idx - start) % stride) === 0;
      idx++;
      if (!shouldTake) continue;
      if (!point.position) continue;
      const isTracked = noradId === _trackedNorad;

      if (!isTracked && _dockedCompanions.has(noradId)) continue;
      const cat = _catalog.get(noradId);
      let object = _detectionObjects.get(noradId);
      if (!object) {
        object = {
          sourceId: noradId,
          id: cat?.name || `SAT-${noradId}`,
          type: 'SAT',

          klass: satelliteClassLabel(cat?.group, { isIss: noradId === ISS_NORAD }),
        };
        _detectionObjects.set(noradId, object);
      }
      object.position = point.position;
      object.skipLabel = isTracked;
      result.push(object);
      if (result.length >= maxCount) break;
    }
    return result;
  },

  findByQuery(query) {
    if (query === null || query === undefined || !_catalog || _catalog.size === 0) return null;
    const q = String(query).trim();
    if (!q) return null;

    let noradId = null;
    if (/^\d+$/.test(q) && _catalog.has(Number(q))) {
      noradId = Number(q);
    } else {
      const lower = q.toLowerCase();
      for (const [id, sat] of _catalog) {
        if (sat.name.toLowerCase().includes(lower)) {
          noradId = id;
          break;
        }
      }
    }
    if (noradId === null) return null;

    const sat = _catalog.get(noradId);
    const pos = propagatePosition(sat.satrec, new Date());
    if (!pos) return null;

    return {
      noradId,
      name: sat.name.trim(),
      position: Cesium.Cartesian3.fromDegrees(pos.longitude, pos.latitude, pos.altitude),
      latitude: pos.latitude,
      longitude: pos.longitude,
      altitudeM: pos.altitude,
    };
  },

  getAllPositions(maxCount = 300) {
    const result = [];
    if (!_points || _points.size === 0) return result;
    const cap = Number.isFinite(maxCount) && maxCount > 0 ? Math.floor(maxCount) : 300;

    for (const [noradId, point] of _points) {
      if (result.length >= cap) break;
      if (!point.position) continue;

      if (_denseIds.length > 0 && _catalog.get(noradId)?.group === 'dense') continue;
      const carto = Cesium.Cartographic.fromCartesian(point.position);
      if (!carto) continue;
      const sat = _catalog.get(noradId);
      result.push({
        id: noradId,
        label: sat ? sat.name.trim() : String(noradId),
        position: point.position,
        latitude: Cesium.Math.toDegrees(carto.latitude),
        longitude: Cesium.Math.toDegrees(carto.longitude),
        altitudeM: carto.height,
      });
    }
    return result;
  },

  trackById(noradId, { origin = 'programmatic' } = {}) {
    const id = Number(noradId);
    if (!Number.isFinite(id) || !_viewer || !_catalog.has(id) || !_points.has(id)) return false;
    _cancelPendingTrackingRestore();
    _trackSatellite(id, { origin });
    return _trackedNorad === id;
  },

  async resolveTrackingRestoreTarget(noradId, {
    signal = null,
    origin = 'share-restore',
  } = {}) {
    if (signal?.aborted) return { status: 'cancelled', reason: String(signal.reason || 'aborted') };
    const id = _normalizeTrackedNorad(noradId);
    if (id === null) return { status: 'missing', reason: 'invalid-target' };
    const outcome = _lastTrackingRefreshOutcome;
    const found = () => _catalog.has(id) && _points.has(id);
    const follow = () => {
      if (signal?.aborted) return { status: 'cancelled', reason: String(signal.reason || 'aborted') };
      return this.trackById(id, { origin })
        ? { status: 'found', refreshEpoch: outcome.epoch }
        : { status: 'source-unavailable', reason: 'target-not-renderable', refreshEpoch: outcome.epoch };
    };

    if (found()) return follow();
    if (outcome.status !== 'accepted' && outcome.status !== 'partial') {
      return {
        status: 'source-unavailable',
        reason: 'CelesTrak catalog unavailable',
        refreshEpoch: outcome.epoch,
      };
    }

    if (_params.catalog === 'dense') {
      const dense = await (_denseLoadPromise || Promise.resolve({ status: 'source-unavailable' }));
      if (signal?.aborted) return { status: 'cancelled', reason: String(signal.reason || 'aborted') };
      if (_lastTrackingRefreshOutcome.epoch !== outcome.epoch) {
        return { status: 'superseded', reason: 'newer-catalog-refresh' };
      }
      if (found()) return follow();
      if (dense?.status !== 'ready') {
        return {
          status: 'source-unavailable',
          reason: dense?.reason || 'dense catalog unavailable',
          refreshEpoch: outcome.epoch,
        };
      }
    }

    if (outcome.status === 'partial') {
      return {
        status: 'source-unavailable',
        reason: 'partial CelesTrak catalog cannot prove absence',
        refreshEpoch: outcome.epoch,
        failedGroups: [...outcome.failedGroups],
      };
    }
    return {
      status: 'missing',
      reason: 'target-absent-from-catalog',
      refreshEpoch: outcome.epoch,
    };
  },

  stopTracking({ origin = 'programmatic' } = {}) {
    _cancelPendingTrackingRestore();
    _clearTracking(false, { origin });
    return true;
  },

  cancelPendingTrackingRestore() {
    _cancelPendingTrackingRestore();
  },

  getTrackedInfo() {
    if (_trackedNorad === null || !_catalog.has(_trackedNorad)) return null;
    const sat = _catalog.get(_trackedNorad);

    const pos = _getTrackedFramePosition();
    if (!pos) return null;
    return {
      noradId: _trackedNorad,
      name: sat.name.trim(),
      latitude: pos.latitude,
      longitude: pos.longitude,
      altitudeM: pos.altitude,
    };
  },

  setParams(params = {}, { origin = 'programmatic' } = {}) {
    if (isExplicitLayerStateOrigin(origin)
        && !Object.hasOwn(params, 'selectedSatTrackingId')) {
      _cancelPendingTrackingRestore();
    }
    const catalog = params.catalog;
    if (catalog !== undefined && catalog !== 'core' && catalog !== 'dense') return false;
    const catalogChanged = satelliteCatalogModeChanged(_params.catalog, catalog);
    if (catalogChanged) {
      _params.catalog = catalog;
    }
    if (params.showPoints !== undefined) {
      _params.showPoints = params.showPoints !== false;
      if (_pointCollection) _pointCollection.show = satelliteVisualsVisible(_enabled, _params.showPoints);
    }
    if (params.showOrbits !== undefined) {
      _params.showOrbits = params.showOrbits !== false;
      for (const path of _orbitPaths.values()) path.primitive.show = satelliteVisualsVisible(_enabled, _params.showOrbits);
      _syncIssOverlay();
    }
    if (catalogChanged && catalog === 'dense') {
      _denseLoadPromise = _loadDenseCatalog();
    } else if (catalog === 'core') {
      if (catalogChanged) _removeDenseCatalog();

      _denseStatus = 'idle';
      _denseError = null;
    }
    if (catalogChanged) console.log(`[Data:Satellites] Catalog mode: ${catalog}`);
    if (Object.hasOwn(params, 'selectedSatTrackingId')) {
      const requested = _normalizeTrackedNorad(params.selectedSatTrackingId);
      if (requested === _trackedNorad) {
        _pendingTrackingRestore = null;
      } else if (requested === null) {
        _cancelPendingTrackingRestore();
        if (_trackedNorad !== null) _clearTracking(false, { origin });
      } else {
        const generation = ++_trackingIntentGeneration;
        _pendingTrackingRestore = { id: requested, generation, origin };
        if (_trackedNorad !== null) _clearTracking(false, { origin });
        _applyPendingTrackingRestore();
      }
    }
    return true;
  },

  getParams() {
    return {
      catalog: _params.catalog,
      showPoints: _params.showPoints,
      showOrbits: _params.showOrbits,
      selectedSatTrackingId: _trackedNorad,
    };
  },

  getRowControls() {

    if (!_params.showPoints) return { chips: [], legend: [] };

    const loading = _denseStatus === 'loading';
    const failed = _denseStatus === 'failed';
    const active = _params.catalog === 'dense' && _denseStatus === 'ready';
    let title = 'Add the full Starlink broadband shell (thousands of extra points)';
    if (loading) title = 'Loading the Starlink shell…';
    else if (failed) title = `Starlink ${_denseError || 'load failed'} — click to retry`;
    else if (active) title = 'Showing the full Starlink shell — click for the core catalog only';
    return {
      chips: [{
        id: 'catalog',
        label: loading ? 'DENSE ···' : (failed ? 'DENSE ✕' : 'DENSE'),
        active,
        busy: loading,
        disabled: loading,
        state: loading ? 'loading' : (failed ? 'error' : (active ? 'active' : 'idle')),
        title,
        params: { catalog: active ? 'core' : 'dense' },
      }],
      legend: satelliteClassLegend(_classTally()),
    };
  },

  setRowControlsListener(listener) {
    _rowControlsListener = typeof listener === 'function' ? listener : null;
  },

  getStats() {
    return {
      count: _count,
      lastUpdate: _lastUpdate,
      stale: false,
      status: _lastError === 'CelesTrak unreachable'
        ? 'unavailable'
        : (_lastError ? 'degraded' : 'nominal'),
      error: _lastError,
    };
  },
};

function _onKeyDown(e) {
  if (_enabled && e.key === 'Escape' && _trackedNorad) {
    _cancelPendingTrackingRestore();
    _clearTracking(false, { origin: 'user' });
  }
}

function _installClickHandler(viewer) {
  if (_clickHandler) return;

  if (!_trackedEntityChangedRemove) {
    _trackedEntityChangedRemove = viewer.trackedEntityChanged.addEventListener(() => {
      if (!_enabled) return;
      if (_trackedNorad && _viewer && _viewer.trackedEntity && _viewer.trackedEntity !== _trackedEntity) {
        _clearTracking(true, {
          origin: _viewer.trackedEntity?.gevSelectionOrigin || 'programmatic',
        });
      }
    });
  }

  _clickHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  _clickHandler.setInputAction((click) => {
    if (!_enabled) return;
    const picked = viewer.scene.pick(click.position);

    if (picked) {

      if (picked.id === _trackedEntity) return;

      const prim = picked.primitive;
      if (prim && prim.id != null) {
        const noradId = Number(prim.id);
        if (!isNaN(noradId) && _catalog.has(noradId)) {
          _cancelPendingTrackingRestore();
          _trackSatellite(noradId, { origin: 'user' });
          return;
        }
      }
    }

    if (picked) {
      const pickedId = resolvePickId(picked);
      if (pickedId && isOwnedByOtherLayer('satellites', pickedId)) return;
    }

    if (_trackedNorad) {
      _cancelPendingTrackingRestore();
      _clearTracking(false, { origin: 'user' });
    }
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  document.addEventListener('keydown', _onKeyDown);
}

export function getNextIssPass({ latDeg, lonDeg, minElevDeg = 10 }) {
  const sat = _catalog.get(ISS_NORAD);
  if (!sat || !sat.satrec) return { status: 'no-tle' };
  const pass = findNextIssPass({
    satrec: sat.satrec, latDeg, lonDeg, fromMs: Date.now(), minElevDeg,
  });
  return pass ? { status: 'ok', pass } : { status: 'none' };
}

export function scoreSatelliteNameMatch(query, catalogName) {
  const q = String(query || '').trim().toLowerCase();
  const name = String(catalogName || '').trim().toLowerCase();
  if (!q || !name) return 0;
  const qCompact = q.replace(/[^a-z0-9]/g, '');
  const nameCompact = name.replace(/[^a-z0-9]/g, '');
  if (qCompact === nameCompact) return 1000;
  let score = 0;
  if (
    Math.min(qCompact.length, nameCompact.length) >= 5
    && (qCompact.includes(nameCompact) || nameCompact.includes(qCompact))
  ) {
    score += 200 + Math.min(qCompact.length, nameCompact.length);
  }
  const ignored = new Set(['group', 'block', 'mission', 'launch', 'falcon', 'rocket']);
  const tokens = q.split(/[^a-z0-9]+/).filter((token) => token.length >= 4 && !ignored.has(token));
  score += tokens.reduce((total, token) => total + (name.includes(token) ? token.length : 0), 0);
  return score;
}

function internationalDesignatorYear(satrec) {
  const match = String(satrec?.intldesg || '').match(/^(\d{2})/);
  if (!match) return null;
  const shortYear = Number(match[1]);
  return shortYear >= 57 ? 1900 + shortYear : 2000 + shortYear;
}

let _lookupTleText = null;
let _lookupTleEntries = [];

function lookupTleEntries(tleText) {
  if (tleText !== _lookupTleText) {
    _lookupTleText = tleText;
    _lookupTleEntries = parseTLE(tleText);
  }
  return _lookupTleEntries;
}

function tleLineLaunchYear(line1) {
  const shortYear = Number(String(line1 || '').slice(9, 11));
  if (!Number.isFinite(shortYear)) return null;
  return shortYear >= 57 ? 1900 + shortYear : 2000 + shortYear;
}

function orbitTrackFromRecord(name, satrec) {
  const referenceDate = new Date();
  const current = propagatePosition(satrec, referenceDate);
  if (!current) return null;
  return {
    noradId: Number(satrec.satnum),
    name: String(name || '').trim(),
    current,
    periodSec: orbitalPeriodSeconds(satrec),
    orbitPath: computeOrbitPath(satrec, referenceDate),
    gmstAtBake: gstime(referenceDate),
    positionAt: (date) => propagatePosition(satrec, date),
  };
}

export function findSatelliteOrbitTrackInTle(tleText, query, options = {}) {
  const launchYear = Number.isFinite(Date.parse(options.launchTime))
    ? new Date(options.launchTime).getUTCFullYear()
    : null;
  let bestEntry = null;
  let bestScore = 0;
  const catalogText = String(tleText || '');
  for (const entry of lookupTleEntries(catalogText)) {
    const designatorYear = tleLineLaunchYear(entry.line1);
    if (launchYear !== null && designatorYear !== null && designatorYear !== launchYear) continue;
    const score = scoreSatelliteNameMatch(query, entry.name);
    if (score > bestScore) {
      bestEntry = entry;
      bestScore = score;
    }
  }
  if (!bestEntry || bestScore < 12) return null;
  const satrec = twoline2satrec(bestEntry.line1, bestEntry.line2);
  if (!satrec || satrec.error !== 0) return null;
  return orbitTrackFromRecord(bestEntry.name, satrec);
}

export function getSatelliteOrbitTrack(query, options = {}) {
  if (query === null || query === undefined || !_catalog?.size) return null;
  const q = String(query).trim().toLowerCase();
  let noradId = /^\d+$/.test(q) ? Number(q) : null;
  if (noradId === null || !_catalog.has(noradId)) {
    noradId = null;
    const launchYear = Number.isFinite(Date.parse(options.launchTime))
      ? new Date(options.launchTime).getUTCFullYear()
      : null;
    let bestScore = 0;
    for (const [id, sat] of _catalog) {
      const designatorYear = internationalDesignatorYear(sat.satrec);
      if (launchYear !== null && designatorYear !== null && designatorYear !== launchYear) continue;
      const score = scoreSatelliteNameMatch(q, sat.name);
      if (score > bestScore) { bestScore = score; noradId = id; }
    }
    if (bestScore < 12) noradId = null;
  }
  if (noradId === null) return null;
  const sat = _catalog.get(noradId);
  return orbitTrackFromRecord(sat.name, sat.satrec);
}

export default satellitesLayer;
