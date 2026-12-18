

import * as Cesium from 'cesium';
import { aircraftIncludedInNearby } from './aircraftNearbyPolicy.js';
import { registerPickOwner, unregisterPickOwner, isOwnedByOtherLayer, resolvePickId } from './pickRegistry.js';
import {
  registerSpriteCollection,
  restoreSpriteOrder,
  restoreSpriteOrderOnEnable,
} from './spriteOrder.js';
import {
  bindTrackingClickGesture,
  isTrackingClickGesture,
  isTrackingSelectionGesture,
} from './trackingClickGesture.js';
import { createTrail } from './trailRenderer.js';
import { isExplicitLayerStateOrigin } from './layerState.js';
import {
  screenProjectedRotation,
  stabilizeScreenRotation,
  horizonOccluder,
  cameraPoseSignature,
} from './iconOrientation.js';
import { stickyText, stickyNumber } from './aircraftMeta.js';
import { classifyAircraft, CLASS_SCALE_2D, CLASS_SCALE_3D, CLASS_MODEL_URL, CLASS_MODEL_REAL } from './aircraftClass.js';
import { modelAnchorWorld, modelVisualAnchor, trailAnchorForModel, trailHeadStart, visualCenterForModel } from './modelVisualAnchor.js';
import { aircraftIcon, TRACKED_ICON_PX } from './aircraftIcons.js';
import {
  isTr3b, tr3bAircraftClass, tr3bConvertedIds, tr3bIconKind, tr3bTypeLabel,
} from './tr3bRegistry.js';
import { cockpitContactDotImage } from './cockpitContactDot.js';
import { nextCockpitNearContacts } from './cockpitAirLod.js';
import {
  applyTrackedCameraFrame,
  trackedModelScaleForPixelCap,
} from './trackedCamera.js';
import {
  courseBetweenCartesians, limitCourseStep, turnRateFromFixHistory, arcOffsetEnu,
  lerpAngleDeg, speedRamp, courseSlewCapDps, displayedKinematics, staleCoastLimitSeconds,
  liftRepeatedGroundFix, synthesizeForwardKinematicsFix, corridorPathLatLon,
  COURSE_HOLD_SPEED_MPS,
} from './motionModel.js';
import { routePlausible } from './routePlausible.js';
import { isMilitaryIcao, isMilitaryLayerActive, refreshMilitaryRegistryIfStale, onMilitaryLayerActiveChange } from './militaryRegistry.js';
import { formatFlightLevel } from './detectionDraw.js';
import { createGroundSnap } from './groundSnap.js';
import { trackedModelZoomActive } from './trackedModelRegime.js';
import { geoidSurfaceLastResortM, pickRenderAltitudeM } from './renderAltitude.js';
import { allocateCorridorCells, cachedGroundFloor, cachedMeshFloor, coarseFloorCoord, corridorFloorCells, displayFloorHeightM, floorAltitudeM, neighborFloorM, stickyFloorCell, warmGroundFloor, resolveGroundFloorCellsBounded, GROUND_FLOOR_LIFT_M } from './groundFloor.js';
import { sampleMeshFloorCells } from './meshFloorSampler.js';
import { ensureGeoidReady, geoidHeight } from './geoid.js';
import {
  advanceFocusEvidenceNowMs,
  advanceProjectedSpriteFocus,
  clearFocusTarget,
  focusNowMs,
  getFocusDeemphasisParams,
  getFocusTarget,
  nearFarScalarValueAtDistance,
  publishFocusTargetFromCachedPosition,
  setFocusEvidenceNowMs,
  setFocusDeemphasisParams,
} from './focusDeemphasis.js';
import {
  applyAircraftBillboardTreatment,
  applyAircraftModelTreatment,
  getAircraftRecessionParams,
  setAircraftRecessionParams,
} from './aircraftRecession.js';
import { refreshTrackedReadout, trackedLabelModelFromText } from './trackedReadout.js';
import {
  clearTrackedSubjectContext,
  refreshTrackedSubjectContext,
  selectTrackedSubjectContext,
} from './contextStore.js';
import { CONTACT_MATCH_TIER, contactMatchWins, rankContactMatch } from './contactMatch.js';
import { holdContinuousRender, releaseContinuousRender } from '../renderGovernor.js';

const FOCUS_EVIDENCE_DEV = import.meta.env?.DEV === true;

const MIL_TINT = Cesium.Color.fromCssColorString('#FFB800');

const GROUND_SCALE = 0.8;

function _fleetBillboardColor(icao24) {
  return isMilitaryIcao(icao24) ? MIL_TINT : Cesium.Color.WHITE;
}

function _fleetBillboardScale(icao24, klass) {
  return (CLASS_SCALE_2D[klass] || 1) * (_flightData.get(icao24)?.onGround ? GROUND_SCALE : 1);
}

function _groundDepthDistance() {
  return Number.POSITIVE_INFINITY;
}

const PLANE_MODEL_URL = '/models/airplane.glb';
const MODEL_ALT_CEIL_M = 800000;
const MODEL_MIN_PX = 24;

const TRACKED_MODEL_MIN_PX = 40;
export const TRACKED_MODEL_MAX_PX = 200;
const MODEL_NATIVE_RADIUS_M = 34.41;
const MODEL_SCALE = 1;

const MODEL_MAX = 150;
const MODEL_MAX_ALL = 350;

const MODEL_PROX_ADD_M  = 150000;
const MODEL_PROX_KEEP_M = 185000;

const COCKPIT_MODEL_MAX = 60;
const MODEL_ALL_ADD_M   = 400000;
const MODEL_ALL_KEEP_M  = 450000;
const MODEL_HEADING_OFFSET_DEG = 180;

const MODEL_COLOR_BLEND_AMOUNT = 0.94;

const MODEL_BELLY_OFFSET_NATIVE = 6.719;

const _specCache = new Map();
function _modelSpec(klass) {
  const cached = _specCache.get(klass);
  if (cached) return cached;
  const real = CLASS_MODEL_REAL[klass];
  let spec;
  if (real) {
    spec = {
      url: real.url,
      scale: 1,
      nativeRadiusM: real.radiusM,
      bellyM: real.bellyM,
      blendAmount: MODEL_COLOR_BLEND_AMOUNT,
      visualCenterNative: visualCenterForModel(real.url),
      trailAnchorNative: trailAnchorForModel(real.url),
    };
  } else {
    const scale = MODEL_SCALE * (CLASS_SCALE_3D[klass] || 1);
    const url = CLASS_MODEL_URL[klass] || PLANE_MODEL_URL;
    spec = {
      url,
      scale,
      nativeRadiusM: MODEL_NATIVE_RADIUS_M,
      bellyM: MODEL_BELLY_OFFSET_NATIVE * scale,
      blendAmount: MODEL_COLOR_BLEND_AMOUNT,
      visualCenterNative: visualCenterForModel(url),
      trailAnchorNative: trailAnchorForModel(url),
    };
  }
  _specCache.set(klass, spec);
  return spec;
}

const _groundSnap = createGroundSnap();
const _scratchGroundCarto = new Cesium.Cartographic();
const _scratchGroundPos = new Cesium.Cartesian3();

let _modelCollection = null;

const _models = new Map();

const _modelPending = new Set();

const _modelGen = new Map();

let _modelEpoch = 0;

let _models3dEnabled = true;
let _models3dMode = 'proximity';
let _lastModelCapWarnMs = 0;

let _planeModelLoaded = false;

let _preloadModel = null;
const CYAN_TRANSPARENT = Cesium.Color.CYAN.withAlpha(0);
const _scratchModelHpr = new Cesium.HeadingPitchRoll(0, 0, 0);
const _scratchModelMtx = new Cesium.Matrix4();
const _scratchModelBS = new Cesium.BoundingSphere(new Cesium.Cartesian3(), 1.0);

const _billboardLimbScale = new WeakMap();

const API_URL = '/api/opensky';
const SOURCE_STALE_MS = 120_000;

const BACKOFF_INTERVAL = 45000;

const ERROR_BACKOFF_INTERVAL = 20000;

const POSITION_HISTORY_LIMIT = 5;

let _billboardCollection = null;

let _billboards = new Map();

let _detectionObjects = new Map();

let _flightData = new Map();

const _focusEvidenceIds = new Set();

let _positionHistory = new Map();

let _geoidReady = false;

const _geoidNCache = new Map();

let _count = 0;

let _lastUpdate = null;

let _backoff = false;

let _retryAt = 0;

let _lastError = null;
const _activeUpdateControllers = new Set();

function _abortActiveUpdates() {
  for (const controller of _activeUpdateControllers) controller.abort();
  _activeUpdateControllers.clear();
}

let _lastStatus = null;

let _lastSource = 'OpenSky Network';

let _lastCoverage = 'worldwide upstream snapshot';

function _flightApiUrl(viewer) {
  const cartographic = viewer?.camera?.positionCartographic;
  if (!cartographic) return API_URL;
  const latitude = Cesium.Math.toDegrees(cartographic.latitude);
  const longitude = Cesium.Math.toDegrees(cartographic.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return API_URL;
  const params = new URLSearchParams({
    lat: latitude.toFixed(4),
    lon: longitude.toFixed(4),
  });
  return `${API_URL}?${params}`;
}

let _trackedIcao = null;
let _pendingTrackingRestore = null;
let _trackingIntentGeneration = 0;
let _trackingRefreshEpoch = 0;
let _lastTrackingRefreshOutcome = {
  epoch: 0,
  status: 'unavailable',
  ids: new Set(),
  source: 'OpenSky Network',
  coverage: null,
};

let _trackedEntity = null;

let _trackedCameraFrameStop = null;

let _trackedModel = null;

let _trackedModelGen = 0;
let _trackedModelLoading = false;

let _clickHandler = null;

let _viewer = null;

let _cockpitContactMode = false;

let _cockpitNearContacts = new Set();

let _cockpitSubjectId = null;

let _cockpitModeListener = null;

function _emitAwarenessEvent(type, detail) {
  if (typeof window === 'undefined' || !window.dispatchEvent || typeof CustomEvent === 'undefined') return;
  window.dispatchEvent(new CustomEvent(type, { detail }));
}

function _publishTrackedSelection(icao24, origin = 'programmatic') {
  const bb = _billboards.get(icao24);
  const info = _flightData.get(icao24);
  if (!bb?.position || !info) return false;
  if (_trackedEntity) _trackedEntity.gevSelectionOrigin = origin;
  _emitAwarenessEvent('gev:awareness-subject-selected', {
    layerId: 'flights',
    id: icao24,

    label: _contactLabel(icao24, info),
    position: Cesium.Cartesian3.clone(bb.position),
    origin,
  });
  selectTrackedSubjectContext(_contextSubjectMetadata(icao24));
  return true;
}

function _contextSubjectMetadata(icao24) {
  const described = _describeFlight(icao24);
  if (!described) return null;
  const altFt = Math.round((described.altitudeM || 0) * 3.28084);
  const route = described.route && _routeIsPlausible(icao24, described.route)
    ? `${described.route.origin.code} → ${described.route.destination.code}`
    : null;
  return {
    id: icao24,
    layerId: 'flights',
    layerName: 'Live Flights',
    source: 'OpenSky Network',
    label: _contactLabel(icao24, _flightData.get(icao24)),
    latitude: described.latitude,
    longitude: described.longitude,

    properties: {
      name: _contactLabel(icao24, _flightData.get(icao24)),
      operator: described.airline || '',
      callsign: described.callsign || '',
      registration: described.registration || '',
      type: described.typeName || described.typeCode || '',
      altitude: described.onGround ? 'on ground' : `${altFt.toLocaleString('en-US')} ft`,
      speed: Number.isFinite(described.velocityMps)
        ? `${Math.round(described.velocityMps * 1.944)} kt`
        : '',
      heading: Number.isFinite(described.track) ? `${Math.round(described.track)}°` : '',
      route: route || '',
      icao24,

      status: described.stale ? 'stale (missed polls)' : 'live',
    },
  };
}

function _isExplicitTrackingOrigin(origin) {
  return origin === 'user' || origin === 'voice' || origin === 'tool';
}

const COCKPIT_CONTACT_SIZE_PX = 6;
const COCKPIT_CIVILIAN_COLOR = Cesium.Color.fromCssColorString('#DCEEFF');
const TRACKED_BILLBOARD_SCALE_BY_DISTANCE = new Cesium.NearFarScalar(
  1000, 3.0, 8000000, 0.5,
);

function _normalBillboardScaleByDistance() {

  return new Cesium.NearFarScalar(1000, 3.0, 8000000, 0.5);
}

function _cockpitBillboardScaleByDistance() {
  return new Cesium.NearFarScalar(1000, 1.15, 8000000, 0.65);
}

const _iconKind = (icao24, klass) => tr3bIconKind(icao24, klass, { hot: _irBoost });

function _applyFleetBillboardPresentation(icao24, bb) {
  if (!bb) return;
  const limbScale = _billboardLimbScale.get(bb) ?? 1;
  const isCockpitContact = _cockpitContactMode && icao24 !== _trackedIcao;
  const isCockpitNear = isCockpitContact && _cockpitNearContacts.has(icao24);
  if (isCockpitContact && !isCockpitNear) {
    const freshnessAlpha = bb.color?.alpha ?? 1;
    bb.image = cockpitContactDotImage();
    bb.width = COCKPIT_CONTACT_SIZE_PX;
    bb.height = COCKPIT_CONTACT_SIZE_PX;
    bb.scale = limbScale;
    bb.scaleByDistance = _cockpitBillboardScaleByDistance();
    bb.color = (isMilitaryIcao(icao24) ? MIL_TINT : COCKPIT_CIVILIAN_COLOR).withAlpha(freshnessAlpha);
    bb.rotation = 0;
    return;
  }

  const meta = _flightData.get(icao24);
  bb.image = aircraftIcon(_iconKind(icao24, meta?.klass), bb._gevIconLarge ? TRACKED_ICON_PX : undefined);
  bb.width = icao24 === _trackedIcao ? 24 : 20;
  bb.height = icao24 === _trackedIcao ? 24 : 20;
  bb.scale = _fleetBillboardScale(icao24, meta?.klass) * limbScale;
  bb.scaleByDistance = _normalBillboardScaleByDistance();
  bb.color = _fleetBillboardColor(icao24).withAlpha(bb.color?.alpha ?? 1);
}

function _refreshCockpitNearContacts() {
  if (!_cockpitContactMode || !_viewer?.camera?.positionWC) {
    if (_cockpitNearContacts.size) _cockpitNearContacts = new Set();
    return;
  }
  const previous = _cockpitNearContacts;
  const distancesSquared = [];
  for (const [icao24, bb] of _billboards) {
    if (icao24 === _trackedIcao || !bb?.position) continue;
    distancesSquared.push([
      icao24,
      Cesium.Cartesian3.distanceSquared(_viewer.camera.positionWC, bb.position),
    ]);
  }
  const next = nextCockpitNearContacts(
    previous,
    distancesSquared,
    _modelAddDistM(),
    _modelKeepDistM(),
  );
  _cockpitNearContacts = next;
  let presentationChanged = false;
  for (const [icao24, bb] of _billboards) {
    if (previous.has(icao24) === next.has(icao24)) continue;
    _applyFleetBillboardPresentation(icao24, bb);
    presentationChanged = true;
  }
  if (presentationChanged) _lastCamPoseSig = '';
}

function _setCockpitContactMode(active) {
  const next = active === true;
  if (_cockpitContactMode === next) return;
  _cockpitContactMode = next;
  if (next) _refreshCockpitNearContacts();
  else _cockpitNearContacts = new Set();

  if (_modelCollection) _modelCollection.show = true;
  _trail?.setVisible(!next);
  if (_trailHeadEntity) _trailHeadEntity.show = !next;
  for (const [icao24, bb] of _billboards) _applyFleetBillboardPresentation(icao24, bb);
  _lastCamPoseSig = '';
  _lastFleetTickMs = 0;
}

function _applyCockpitState(detail = {}) {
  const active = detail?.active === true;
  _cockpitSubjectId = active
    ? String(detail?.subjectId || '').trim().toLowerCase() || null
    : null;
  _setCockpitContactMode(active);
}

const TRAIL_COLOR = '#00d4ff';

const TRAIL_MAX_POINTS = 400;

let _trail = null;

let _trailHeadEntity = null;

let _trailHeadSeq = 0;

let _trailPositions = [];

let _trailBackfillToken = 0;

const RENDER_DELAY_SEC = 30;

const MISSING_POLL_LIMIT = 3;

const LANDED_ALT_MAX_M = 150;

const LANDED_SPEED_MAX_MPS = 23;

const LANDED_MISSING_POLL_LIMIT = 1;

const GROUND_FLOOR_WARM_MAX_ALT_M = 4500;

const GROUND_FLOOR_CLAMP_RADIUS_KM = 150;

let _missingPolls = new Map();

function _approxDistanceKm(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * 111.32;
  const dLon = (lon2 - lon1) * 111.32 * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
  return Math.hypot(dLat, dLon);
}

function _likelyLanded(icao24) {
  const info = _flightData.get(icao24);
  if (!info) return false;

  if (info.wasAirborne !== true) return false;

  if (info.onGround) return true;
  return Number.isFinite(info.altitude) && info.altitude < LANDED_ALT_MAX_M
    && Number.isFinite(info.velocity) && info.velocity < LANDED_SPEED_MAX_MPS;
}

const FLEET_DR_INTERVAL_MS = 80;

const ROTATION_REFRESH_MS = 1000;

let _lastFleetTickMs = 0;

let _lastCamPoseSig = '';

let _lastRotPassMs = 0;

let _lastTrackedRotation = 0;

let _preRenderRemove = null;
let _trackedModelPreUpdateRemove = null;

let _moveEndRemove = null;

let _trackedEntityChangedRemove = null;

let _milActiveChangeUnsub = null;

const _scratchOffset = new Cesium.Cartesian3();
const _scratchCarto = new Cesium.Cartographic();
const _scratchEnu = new Cesium.Matrix4();
const _scratchArc = { east: 0, north: 0, endCourseDeg: 0 };
const _scratchRenderTime = new Cesium.JulianDate();
const _scratchFleetPos = new Cesium.Cartesian3();
const _scratchDrRaw = new Cesium.Cartesian3();
const _scratchWarmupTime = new Cesium.JulianDate();
const _trackedPosHolder = new Cesium.Cartesian3();

let _cachedDRPosition = null;

let _cachedDRFrame = -1;

let _drCourseDeg = null;

let _drSpeedMps = null;
let _drCourseHold = false;

let _drExtrapolating = false;

let _cachedDRCourse = null;

let _cachedDRSpeedMps = null;
let _cachedDRHold = false;

let _trackedCourseMs = 0;

const _displayCourse = new Map();

const COURSE_MAX_DPS = 60;

const COURSE_SLEW_DT_MAX_SEC = 0.25;

const ENRICH_MAX_INFLIGHT = 4;

const ENRICH_DISPATCH_GAP_MS = 200;
let _enrichActive = 0;
let _enrichLastDispatchMs = 0;

let _enrichDripTimer = null;
const _enrichQueue = [];
const _enrichSeen = new Set();

function _enqueueEnrich(key, url, onData, priority = false) {
  if (_enrichSeen.has(key)) return;
  _enrichSeen.add(key);
  const job = { url, onData };

  if (priority) _enrichQueue.unshift(job); else _enrichQueue.push(job);
  _drainEnrich();
}

function _drainEnrich() {
  while (_enrichActive < ENRICH_MAX_INFLIGHT && _enrichQueue.length) {

    const wait = ENRICH_DISPATCH_GAP_MS - (Date.now() - _enrichLastDispatchMs);
    if (wait > 0) {
      if (!_enrichDripTimer) {
        _enrichDripTimer = setTimeout(() => { _enrichDripTimer = null; _drainEnrich(); }, wait);
      }
      return;
    }
    _enrichLastDispatchMs = Date.now();
    const job = _enrichQueue.shift();
    _enrichActive += 1;
    fetch(job.url)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (data && data.found) job.onData(data); })
      .catch(() => {                                        })
      .finally(() => { _enrichActive -= 1; _drainEnrich(); });
  }
}

function _requestTypeEnrichment(icao24, priority = false) {
  if (!/^[0-9a-f]{6}$/i.test(icao24)) return;
  _enqueueEnrich(`t:${icao24}`, `/api/adsbdb/type/${icao24.toLowerCase()}`, (data) => {
    const meta = _flightData.get(icao24);
    if (!meta) return;
    meta.typeCode = data.typeCode || meta.typeCode;
    meta.typeName = data.typeName || meta.typeName;
    meta.registration = data.registration || meta.registration;
    if (meta.typeCode) {
      const klass = classifyAircraft({ typeCode: meta.typeCode, category: meta.category });
      if (klass !== meta.klass) {
        meta.klass = klass;
        const bb = _billboards.get(icao24);
        if (bb) _applyFleetBillboardPresentation(icao24, bb);

        _syncModelToClass(icao24);
      }
    }
    if (icao24 === _trackedIcao && _trackedEntity) _updateTrackedLabelModel(icao24);
  }, priority);
}

function _requestRouteEnrichment(icao24) {
  const cs = String(_flightData.get(icao24)?.callsign || '').trim().toUpperCase();
  if (!/^[A-Z]{3}\d/.test(cs)) return;
  _enqueueEnrich(`r:${cs}`, `/api/adsbdb/route/${encodeURIComponent(cs)}`, (data) => {
    const meta = _flightData.get(icao24);
    if (!meta) return;
    meta.airline = data.airline || meta.airline;
    if (data.origin && data.destination) meta.route = { origin: data.origin, destination: data.destination };
    if (icao24 === _trackedIcao && _trackedEntity) _updateTrackedLabelModel(icao24);
  }, true);
}

const ENRICH_AMBIENT_BUDGET_CEIL = 300;

const ENRICH_AMBIENT_REFILL_TOKENS = 150;

const ENRICH_AMBIENT_REFILL_WINDOW_MS = 5 * 60 * 1000;

const ENRICH_AMBIENT_PER_SWEEP = 150;
let _enrichAmbientBudget = ENRICH_AMBIENT_BUDGET_CEIL;

let _enrichAmbientRefillAnchorMs = 0;

function _ambientBudgetKnobs() {
  const o = (typeof window !== 'undefined' && window.__GEV_ENRICH_AMBIENT_QA) || null;
  return {
    ceil: Number.isFinite(o?.ceil) && o.ceil > 0 ? o.ceil : ENRICH_AMBIENT_BUDGET_CEIL,
    refillTokens: Number.isFinite(o?.refillTokens) && o.refillTokens > 0 ? o.refillTokens : ENRICH_AMBIENT_REFILL_TOKENS,
    windowMs: Number.isFinite(o?.windowMs) && o.windowMs > 0 ? o.windowMs : ENRICH_AMBIENT_REFILL_WINDOW_MS,
  };
}

function _refillAmbientBudget(nowMs) {
  const { ceil, refillTokens, windowMs } = _ambientBudgetKnobs();
  if (!_enrichAmbientRefillAnchorMs) { _enrichAmbientRefillAnchorMs = nowMs; return; }
  const windows = Math.floor((nowMs - _enrichAmbientRefillAnchorMs) / windowMs);
  if (windows <= 0) return;
  _enrichAmbientBudget = Math.min(ceil, _enrichAmbientBudget + windows * refillTokens);
  _enrichAmbientRefillAnchorMs += windows * windowMs;
}

function _sweepAmbientEnrichment() {
  _refillAmbientBudget(Date.now());
  if (_enrichAmbientBudget <= 0 || !_viewer || !_billboardCollection || !_billboardCollection.show) return;
  try {
    const camera = _viewer.camera;
    const camPos = camera.positionWC;
    const occluder = horizonOccluder(camera);
    const cull = camera.frustum.computeCullingVolume(camPos, camera.directionWC, camera.upWC);
    const cand = [];
    for (const [icao24, bb] of _billboards) {
      if (_enrichSeen.has(`t:${icao24}`)) continue;
      if (!/^[0-9a-f]{6}$/i.test(icao24)) continue;
      if (_flightData.get(icao24)?.onGround) continue;
      if (!bb.position || !occluder.isPointVisible(bb.position)) continue;
      Cesium.Cartesian3.clone(bb.position, _scratchModelBS.center);
      if (cull.computeVisibility(_scratchModelBS) === Cesium.Intersect.OUTSIDE) continue;
      cand.push([icao24, Cesium.Cartesian3.distanceSquared(camPos, bb.position)]);
    }
    cand.sort((a, b) => a[1] - b[1]);
    const n = Math.min(cand.length, ENRICH_AMBIENT_PER_SWEEP, _enrichAmbientBudget);
    for (let i = 0; i < n; i++) {
      _enrichAmbientBudget -= 1;
      _requestTypeEnrichment(cand[i][0]);
    }
  } catch {                                                                       }
}

function _refloorStaleGroundedContacts(currentIcaos) {
  for (const [icao24, info] of _flightData) {
    if (!info?.onGround || currentIcaos.has(icao24)) continue;
    if (!Number.isFinite(info.rawLat) || !Number.isFinite(info.rawLon)) continue;
    const floor = cachedGroundFloor(info.rawLat, info.rawLon);
    if (!Number.isFinite(floor)) continue;
    const lifted = floor + GROUND_FLOOR_LIFT_M;
    if (Number.isFinite(info.renderAltitudeM) && info.renderAltitudeM >= floor - 1) continue;
    info.renderAltitudeM = lifted;
    info.cullPosition = null;
    const position = Cesium.Cartesian3.fromDegrees(info.rawLon, info.rawLat, lifted);
    const history = _positionHistory.get(icao24);
    const newest = history?.[history.length - 1];
    if (newest) newest.position = Cesium.Cartesian3.clone(position, newest.position);
    const bb = _billboards.get(icao24);
    if (bb) bb.position = position;
  }
}

const DR_CORRECTION_MS = 900;
const _drCorrection = new Cesium.Cartesian3(0, 0, 0);
let _drCorrectionStartMs = 0;
const _drPrevRaw = new Cesium.Cartesian3();
const _drPrevDisplay = new Cesium.Cartesian3();
let _drPrevMs = 0;
let _drReconcileValid = false;

let _drReconcileIcao = null;

function _toLowerText(value) {
  return String(value || '').trim().toLowerCase();
}

function _toCleanText(value) {
  return String(value || '').trim();
}

function _contactLabel(icao24, info) {
  return _toCleanText(info?.callsign) || _toCleanText(info?.registration) || icao24;
}

function _deriveOpenSkyAuthError({ detail, authMode, authReason }) {
  const reason = _toLowerText(authReason);
  const mode = _toLowerText(authMode);

  if (reason === 'oauth_invalid_or_missing') {
    return 'OpenSky OAuth client missing/invalid';
  }
  if (reason === 'oauth_invalid_credentials') {
    return 'OpenSky OAuth rejected credentials';
  }
  if (reason === 'basic_invalid_credentials') {
    return 'OpenSky username/password rejected';
  }
  if (reason === 'missing_basic_creds' || reason === 'missing_oauth_and_basic_creds') {
    return 'OpenSky auth missing';
  }
  if (reason === 'auth_required') {
    return 'OpenSky auth required';
  }
  if (reason.startsWith('oauth_') || reason.startsWith('basic_')) {
    return 'OpenSky auth invalid';
  }
  if (reason === 'forced_anonymous' || mode === 'anon') {
    return 'OpenSky auth required';
  }
  if (detail) return detail;
  return 'OpenSky auth failed';
}

function _deadReckon(icao24, result) {
  const info = _flightData.get(icao24);
  if (FOCUS_EVIDENCE_DEV && _focusEvidenceIds.has(icao24)) {
    const position = _billboards.get(icao24)?.position;
    _drCourseDeg = info?.true_track || 0;
    _drSpeedMps = info?.velocity || 0;
    _drCourseHold = _drSpeedMps < COURSE_HOLD_SPEED_MPS;
    _drExtrapolating = false;
    return position ? Cesium.Cartesian3.clone(position, result || new Cesium.Cartesian3()) : null;
  }
  const history = _positionHistory.get(icao24);
  if (!history || history.length === 0) {
    _drCourseDeg = null; _drSpeedMps = null; _drCourseHold = false; _drExtrapolating = false;
    return null;
  }

  const out = result || new Cesium.Cartesian3();

  const renderTime = Cesium.JulianDate.addSeconds(
    Cesium.JulianDate.now(), -RENDER_DELAY_SEC, _scratchRenderTime
  );

  for (let i = history.length - 1; i >= 1; i--) {
    const a = history[i - 1];
    const b = history[i];
    if (
      Cesium.JulianDate.lessThanOrEquals(a.time, renderTime) &&
      Cesium.JulianDate.lessThanOrEquals(renderTime, b.time)
    ) {
      const span = Cesium.JulianDate.secondsDifference(b.time, a.time);
      const t = span > 0
        ? Cesium.JulianDate.secondsDifference(renderTime, a.time) / span
        : 1.0;

      const chordLenM = Cesium.Cartesian3.distance(a.position, b.position);
      const segSpeed = span > 0 ? chordLenM / span : ((info && info.velocity) || 0);
      const fallbackTrack = (info && info.true_track) || 0;
      const trackFrom = Number.isFinite(a.track) ? a.track : fallbackTrack;
      const trackTo = Number.isFinite(b.track) ? b.track : trackFrom;
      const trackCourse = lerpAngleDeg(trackFrom, trackTo, t);
      const w = (info && info.klass === 'helicopter') ? 0 : speedRamp(segSpeed);
      const chordCourse = w > 0 ? courseBetweenCartesians(a.position, b.position) : null;
      _drCourseDeg = chordCourse != null ? lerpAngleDeg(trackCourse, chordCourse, w) : trackCourse;
      _drSpeedMps = segSpeed;
      _drCourseHold = segSpeed < COURSE_HOLD_SPEED_MPS;
      _drExtrapolating = false;
      return Cesium.Cartesian3.lerp(a.position, b.position, t, out);
    }
  }

  const newest = history[history.length - 1];
  const elapsedSec = Cesium.JulianDate.secondsDifference(renderTime, newest.time);
  if (elapsedSec <= 0) {

    const oldest = history[0];
    const lookbackSec = Cesium.JulianDate.secondsDifference(oldest.time, renderTime);
    return _extrapolateFix(oldest, info, -Math.min(lookbackSec, 60), out, (info && info.turnRateDps) || 0);
  }

  const coastLimitSec = staleCoastLimitSeconds({

    fixEpochMs: Number.isFinite(newest.epochMs)
      ? newest.epochMs
      : Cesium.JulianDate.toDate(newest.time).getTime(),
    lastContactEpochMs: info?.lastContactEpochMs,

    minimumSec: 60,
    maximumSec: 300,
  });
  return _extrapolateFix(
    newest,
    info,
    Math.min(elapsedSec, coastLimitSec),
    out,
    (info && info.turnRateDps) || 0,
  );
}

function _extrapolateFix(fix, info, dt, out, turnRateDps = 0) {
  const speed = Number.isFinite(fix.velocity) ? fix.velocity : ((info && info.velocity) || 0);
  const heading = Number.isFinite(fix.track) ? fix.track : ((info && info.true_track) || 0);
  _drSpeedMps = speed;
  _drCourseHold = speed < COURSE_HOLD_SPEED_MPS;
  _drExtrapolating = true;
  if (speed === 0 || dt === 0) {
    _drCourseDeg = heading;
    return Cesium.Cartesian3.clone(fix.position, out);
  }

  arcOffsetEnu(speed, heading, turnRateDps, dt, _scratchArc);
  _drCourseDeg = _scratchArc.endCourseDeg;
  Cesium.Cartesian3.fromElements(_scratchArc.east, _scratchArc.north, 0, _scratchOffset);
  const enu = Cesium.Transforms.eastNorthUpToFixedFrame(fix.position, Cesium.Ellipsoid.WGS84, _scratchEnu);
  return Cesium.Matrix4.multiplyByPoint(enu, _scratchOffset, out);
}

function _isTrackWarmingUp() {
  if (!_trackedIcao) return false;
  const history = _positionHistory.get(_trackedIcao);
  if (!history || history.length === 0) return true;
  const renderTime = Cesium.JulianDate.addSeconds(
    Cesium.JulianDate.now(), -RENDER_DELAY_SEC, _scratchWarmupTime
  );
  return Cesium.JulianDate.lessThan(renderTime, history[0].time);
}

function _trackedFocusSizePx(icao24, position) {
  const camera = _viewer?.camera;
  const scene = _viewer?.scene;
  if (!camera?.positionWC || !position || !scene) return 28;
  const rangeM = Cesium.Cartesian3.distance(camera.positionWC, position);
  if (_modelOwnsVisual(icao24)) {
    const spec = _modelSpec(_flightData.get(icao24)?.klass);
    const scale = trackedModelScaleForPixelCap({
      baseScale: spec.scale,
      nativeRadiusM: spec.nativeRadiusM,
      rangeM,
      viewportHeightPx: scene.canvas.clientHeight,
      fovyRad: camera.frustum.fovy,
      maximumPixelSize: TRACKED_MODEL_MAX_PX,
    });
    const focalLengthPx = scene.canvas.clientHeight / (2 * Math.tan(camera.frustum.fovy / 2));
    const projectedDiameterPx = (2 * spec.nativeRadiusM * scale * focalLengthPx) / rangeM;
    return Math.max(TRACKED_MODEL_MIN_PX, Math.min(TRACKED_MODEL_MAX_PX, projectedDiameterPx));
  }

  const billboard = _trackedEntity?.billboard;
  const time = _viewer.clock.currentTime;
  const width = billboard?.width?.getValue(time) ?? 28;
  const height = billboard?.height?.getValue(time) ?? 28;
  const scale = billboard?.scale?.getValue(time)
    ?? (CLASS_SCALE_2D[_flightData.get(icao24)?.klass] || 1);
  const scaleByDistance = billboard?.scaleByDistance?.getValue(time)
    ?? TRACKED_BILLBOARD_SCALE_BY_DISTANCE;
  const distanceScale = nearFarScalarValueAtDistance(scaleByDistance, rangeM);
  return Math.max(width, height) * scale * distanceScale;
}

function _trackedDisplayPosition(icao24) {
  const frame = _viewer?.scene?.frameState?.frameNumber ?? -1;
  if (frame === _cachedDRFrame && icao24 === _drReconcileIcao) return _cachedDRPosition;

  const sameTrack = _drReconcileValid && _drReconcileIcao === icao24;
  const raw = _deadReckon(icao24, _scratchDrRaw);
  _cachedDRCourse = _drCourseDeg;
  _cachedDRSpeedMps = _drSpeedMps;
  _cachedDRHold = _drCourseHold;
  _cachedDRFrame = frame;
  _drReconcileIcao = icao24;
  if (!raw) {
    _cachedDRPosition = null;
    _drReconcileValid = false;
    clearFocusTarget('flights', icao24);
    return null;
  }

  const nowMs = Date.now();
  const info = _flightData.get(icao24);
  if (sameTrack) {
    const dtSec = Math.max(0.001, (nowMs - _drPrevMs) / 1000);
    const speed = (info && info.velocity) || 0;

    const plausible = speed * dtSec * 4 + 25;
    if (Cesium.Cartesian3.distance(raw, _drPrevRaw) > plausible) {

      Cesium.Cartesian3.subtract(_drPrevDisplay, raw, _drCorrection);
      _drCorrectionStartMs = nowMs;
    }
  } else {
    Cesium.Cartesian3.fromElements(0, 0, 0, _drCorrection);
    _drCorrectionStartMs = nowMs - DR_CORRECTION_MS;
  }

  const elapsed = nowMs - _drCorrectionStartMs;
  const factor = elapsed >= DR_CORRECTION_MS ? 0 : 1 - elapsed / DR_CORRECTION_MS;
  let display = Cesium.Cartesian3.multiplyByScalar(_drCorrection, factor, _trackedPosHolder);
  Cesium.Cartesian3.add(raw, display, display);

  display = _floorGroundedDisplayPosition(icao24, info, display, _modelOwnsVisual(icao24), nowMs);

  Cesium.Cartesian3.clone(raw, _drPrevRaw);
  Cesium.Cartesian3.clone(display, _drPrevDisplay);
  _drPrevMs = nowMs;
  _drReconcileValid = true;
  _cachedDRPosition = display;
  const focusSizePx = _trackedFocusSizePx(icao24, _cachedDRPosition);

  publishFocusTargetFromCachedPosition({
    ownerLayer: 'flights',
    id: icao24,
    scene: _viewer?.scene,
    camera: _viewer?.camera,
    displayPosition: _cachedDRPosition,
    widthPx: focusSizePx,
    heightPx: focusSizePx,
  });
  return display;
}

function _trackedDisplayCached() {
  return (_drReconcileValid && _drReconcileIcao === _trackedIcao) ? _cachedDRPosition : null;
}

const _trackedVisualPos = new Cesium.Cartesian3();
const _trackedTrailPos = new Cesium.Cartesian3();

const _scratchTrailClip = new Cesium.Cartesian3();

const _scratchTrailHead = new Cesium.Cartesian3();

function _trackedVisualCached() {
  if (_trackedIcao && _modelOwnsVisual(_trackedIcao)) {
    const spec = _modelSpec(_flightData.get(_trackedIcao)?.klass);
    return modelVisualAnchor(
      _trackedModel.modelMatrix,
      spec.visualCenterNative,
      Number.isFinite(_trackedModel.computedScale) ? _trackedModel.computedScale : spec.scale,
      _trackedVisualPos,
    );
  }
  return _trackedDisplayCached();
}

function _trackedModelCenterWorld() {
  if (!_trackedIcao || !_trackedModel || !_modelOwnsVisual(_trackedIcao)) return null;
  return Cesium.Matrix4.getTranslation(_trackedModel.modelMatrix, _scratchTrailClip);
}

function _trackedModelEnvelopeM() {
  if (!_trackedIcao || !_trackedModel || !_modelOwnsVisual(_trackedIcao)) return 0;
  const spec = _modelSpec(_flightData.get(_trackedIcao)?.klass);
  const scale = Number.isFinite(_trackedModel.computedScale)
    ? _trackedModel.computedScale
    : spec.scale;
  return spec.nativeRadiusM * scale;
}

function _trackedTrailCached() {
  if (_trackedIcao && _modelOwnsVisual(_trackedIcao)) {
    const spec = _modelSpec(_flightData.get(_trackedIcao)?.klass);

    return modelAnchorWorld(_trackedModel, spec.trailAnchorNative, _trackedTrailPos);
  }
  return _trackedDisplayCached();
}

function _trackedDisplayCourse() {
  const info = _flightData.get(_trackedIcao);
  const fallback = (info && info.true_track) || 0;
  const cacheValid = _drReconcileValid && _drReconcileIcao === _trackedIcao && _cachedDRCourse != null;
  const raw = cacheValid ? _cachedDRCourse : fallback;
  const nowMs = Date.now();
  const dt = _trackedCourseMs
    ? Math.min(COURSE_SLEW_DT_MAX_SEC, (nowMs - _trackedCourseMs) / 1000)
    : 0;
  _trackedCourseMs = nowMs;
  const prev = _displayCourse.get(_trackedIcao);

  if (cacheValid && _cachedDRHold && prev != null) return prev;
  const cap = courseSlewCapDps(cacheValid ? _cachedDRSpeedMps : ((info && info.velocity) ?? NaN), COURSE_MAX_DPS);
  const course = limitCourseStep(prev, raw, cap, dt);
  _displayCourse.set(_trackedIcao, course);
  return course;
}

function _resetTrackedDisplay() {
  _drReconcileValid = false;
  _drReconcileIcao = null;
  _cachedDRFrame = -1;
  _cachedDRPosition = null;
  _cachedDRCourse = null;
  _cachedDRSpeedMps = null;
  _cachedDRHold = false;
  _trackedCourseMs = 0;
}

function _modelColor(icao24) {
  if (icao24 === _trackedIcao) return Cesium.Color.CYAN;
  return isMilitaryIcao(icao24) ? MIL_TINT : Cesium.Color.WHITE;
}

function _modelRegimeActive() {
  if (!_models3dEnabled) return false;
  const h = _viewer?.camera?.positionCartographic?.height ?? Infinity;
  return h < MODEL_ALT_CEIL_M;
}

let _trackedZoomLatched = false;
let _trackedZoomLatchIcao = null;

const TRACKED_MODEL_MAX_LOAD_FAILS = 3;
const TRACKED_MODEL_RETRY_BACKOFF_MS = 1500;
let _trackedModelFailIcao = null;
let _trackedModelFailCount = 0;
let _trackedModelRetryAtMs = 0;

function _resetTrackedSelectionState() {
  _trackedZoomLatched = false;
  _trackedZoomLatchIcao = null;
  _trackedModelFailIcao = null;
  _trackedModelFailCount = 0;
  _trackedModelRetryAtMs = 0;
}

function _trackedModelLoadAllowed(nowMs = Date.now()) {
  if (_trackedModelFailIcao !== _trackedIcao) return true;
  if (_trackedModelFailCount >= TRACKED_MODEL_MAX_LOAD_FAILS) return false;
  return nowMs >= _trackedModelRetryAtMs;
}

function _noteTrackedModelLoadFailure(url, err) {
  if (_trackedModelFailIcao !== _trackedIcao) {
    _trackedModelFailIcao = _trackedIcao;
    _trackedModelFailCount = 0;
  }
  _trackedModelFailCount += 1;
  _trackedModelRetryAtMs = Date.now() + TRACKED_MODEL_RETRY_BACKOFF_MS;
  if (_trackedModelFailCount >= TRACKED_MODEL_MAX_LOAD_FAILS) {
    console.warn(
      `[Data:Flights] tracked 3D model gave up after ${_trackedModelFailCount} failed loads of ${url} — `
      + 'this contact stays 2D until another is selected',
      err,
    );
  }
}

function _trackedModelRegimeActive() {
  if (_trackedZoomLatchIcao !== _trackedIcao) {
    _trackedZoomLatchIcao = _trackedIcao;
    _trackedZoomLatched = false;
  }

  if (!_trackedIcao || _cockpitContactMode || isTr3b(_trackedIcao)) {
    _trackedZoomLatched = false;
    return false;
  }
  _trackedZoomLatched = trackedModelZoomActive(
    _viewer?.camera?.positionCartographic?.height,
    _trackedZoomLatched,
  );
  return _trackedZoomLatched;
}

function _syncTracked2dRotation() {
  if (!_trackedIcao || !_viewer) return;
  const pos = _trackedDisplayCached() || _billboards.get(_trackedIcao)?.position;
  if (!pos) return;
  const projected = screenProjectedRotation(
    _viewer.scene,
    pos,
    _trackedDisplayCourse(),
    _lastTrackedRotation,
  );
  const rotation = stabilizeScreenRotation(_lastTrackedRotation, projected, 0);
  if (rotation !== null) _lastTrackedRotation = rotation;
}

function _modelCap() {
  const mapCap = _models3dMode === 'all' ? MODEL_MAX_ALL : MODEL_MAX;

  return _cockpitContactMode ? Math.min(COCKPIT_MODEL_MAX, mapCap) : mapCap;
}

function _modelAddDistM() {
  return _models3dMode === 'all' ? MODEL_ALL_ADD_M : MODEL_PROX_ADD_M;
}

function _modelKeepDistM() {
  return _models3dMode === 'all' ? MODEL_ALL_KEEP_M : MODEL_PROX_KEEP_M;
}

function _modelMatrix(pos, headingDeg, result = _scratchModelMtx) {
  _scratchModelHpr.heading = Cesium.Math.toRadians((headingDeg || 0) + MODEL_HEADING_OFFSET_DEG);
  _scratchModelHpr.pitch = 0;
  _scratchModelHpr.roll = 0;
  return Cesium.Transforms.headingPitchRollToFixedFrame(
    pos, _scratchModelHpr, Cesium.Ellipsoid.WGS84, undefined, result,
  );
}

function _groundSampleExclusions() {
  const out = [..._billboards.keys()];
  if (_trackedEntity) out.push(_trackedEntity);
  return out;
}

function _modelDisplayPosition(icao24, pos, result) {
  const meta = _flightData.get(icao24);
  if (!meta || !meta.onGround) return pos;
  const h = _groundSnap.heightFor(_viewer, icao24, pos, _groundSampleExclusions);
  if (h == null) return null;
  const carto = Cesium.Cartographic.fromCartesian(pos, Cesium.Ellipsoid.WGS84, _scratchGroundCarto);
  carto.height = h + _modelSpec(meta.klass).bellyM;
  return Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, carto.height, Cesium.Ellipsoid.WGS84, result);
}

function _driveFleetModelHandoff(icao24, model, bb, pos, course, beforeShow) {
  if (!model) {
    bb.show = true;
    return false;
  }
  const displayPos = _modelDisplayPosition(icao24, pos, _scratchGroundPos);
  if (!displayPos) {
    model.show = false;
    bb.show = true;
    return false;
  }

  _modelMatrix(displayPos, course, model.modelMatrix);
  if (!model.ready) {
    model.show = false;
    bb.show = true;
    return false;
  }
  beforeShow?.();
  if (!model.show) model.show = true;
  if (bb.show) bb.show = false;
  return true;
}

function _modelOwnsVisual(icao24) {
  if (icao24 === _trackedIcao) {
    return _trackedModelRegimeActive() && _modelIsRendering(_trackedModel);
  }
  return _modelIsRendering(_models.get(icao24));
}

function _modelIsRendering(model) {
  return !!model && model.ready === true && model.show === true;
}

const _scratchDisplayCarto = new Cesium.Cartographic();

const _displayFloorState = new Map();

const DISPLAY_CORRIDOR_CELL_BUDGET = 64;

const DISPLAY_CORRIDOR_FAIR_SHARE = 4;

const DISPLAY_CORRIDOR_LOOKAHEAD_SEC = RENDER_DELAY_SEC * 2;

let _corridorEpoch = 0;

const DISPLAY_CORRIDOR_RADIUS_KM = 25;

const HELD_FLOOR_MAX_DRIFT_KM = 1;

const NEIGHBOR_FLOOR_PROBE_MS = 500;

const FLOOR_EASE_TAU_MS = 360;

const FLOOR_EASE_MAX_STEP = 0.22;

const FLOOR_EASE_EPSILON_M = 0.02;

function _heldDisplayFloorM(state, cell, nowMs) {
  if (state.heldTier && !(Number.isFinite(state.heldM) && state.heldCell
    && _approxDistanceKm(cell.lat, cell.lon, state.heldCell.lat, state.heldCell.lon)
      <= HELD_FLOOR_MAX_DRIFT_KM)) {

    _dropHeldFloor(state);
  }
  if (state.heldTier === 'own' && !state.seeded) return state.heldM;
  if (state.probeMs != null && nowMs - state.probeMs < NEIGHBOR_FLOOR_PROBE_MS) return state.heldM;
  state.probeMs = nowMs;
  const near = neighborFloorM(cell);
  if (near != null) return _adoptHeldFloorM(state, near, cell, 'neighbor');
  return state.heldM;
}

function _adoptHeldFloorM(state, floorM, cell, tier) {
  state.heldM = floorM;
  state.heldCell = cell;
  state.heldTier = tier;
  state.seeded = false;
  return floorM;
}

function _dropHeldFloor(state) {
  state.heldM = null;
  state.heldCell = null;
  state.heldTier = null;
  state.seeded = false;
}

const FLOOR_SEED_GRACE_MS = 90_000;

function _seedExpired(state, nowMs) {
  return state.retiredMs != null && nowMs - state.retiredMs > FLOOR_SEED_GRACE_MS;
}

function _retireDisplayFloorState(icao24, nowMs) {
  const state = _displayFloorState.get(icao24);
  if (!state) return;
  if (state.retiredMs == null) {
    state.retiredMs = nowMs;
    state.seeded = true;
    state.heldActive = false;
    state.easedM = null;
    state.easeMs = null;
    state.probeMs = null;
    state.out = null;
    state.effectiveM = null;
    Cesium.Cartesian3.clone(Cesium.Cartesian3.ZERO, state.in);
  } else if (_seedExpired(state, nowMs)) {
    _displayFloorState.delete(icao24);
  }
}

function _floorGroundedDisplayPosition(icao24, info, pos, modelOwnsVisual, nowMs = Date.now()) {
  if (!pos || !info?.onGround || modelOwnsVisual) {
    _retireDisplayFloorState(icao24, nowMs);
    return pos;
  }
  const state = _displayFloorState.get(icao24);
  const carto = Cesium.Cartographic.fromCartesian(pos, Cesium.Ellipsoid.WGS84, _scratchDisplayCarto);

  const cell = stickyFloorCell(
    Cesium.Math.toDegrees(carto.latitude), Cesium.Math.toDegrees(carto.longitude), state?.cell,
  );
  const floor = cachedGroundFloor(cell.lat, cell.lon);
  const next = state || {
    cell, in: new Cesium.Cartesian3(), out: null, effectiveM: null,
    heldM: null, heldCell: null, heldTier: null, heldActive: false, seeded: false,
    probeMs: null, easedM: null, easeMs: null, retiredMs: null,
  };

  if (_seedExpired(next, nowMs)) _dropHeldFloor(next);

  next.retiredMs = null;

  const wasHeld = next.heldActive;
  const stoodOnM = next.heldM;
  let effective = floor;
  if (Number.isFinite(effective)) {
    _adoptHeldFloorM(next, effective, cell, 'own');
    next.heldActive = false;
  } else {
    effective = _heldDisplayFloorM(next, cell, nowMs);
    next.heldActive = Number.isFinite(effective);
  }

  if (next.easedM == null && wasHeld && Number.isFinite(stoodOnM)
    && Number.isFinite(effective) && effective < stoodOnM) {
    next.easedM = stoodOnM;
    next.easeMs = nowMs;
  }
  if (next.easedM != null) {
    if (!Number.isFinite(effective) || effective >= next.easedM) {

      next.easedM = null;
      next.easeMs = null;
    } else {

      const dtMs = Math.max(0, nowMs - next.easeMs);
      next.easeMs = nowMs;
      const closed = Math.min(FLOOR_EASE_MAX_STEP, 1 - Math.exp(-dtMs / FLOOR_EASE_TAU_MS));
      let value = next.easedM + (effective - next.easedM) * closed;
      if (Math.abs(value - effective) <= FLOOR_EASE_EPSILON_M) {
        value = effective;
        next.easedM = null;
        next.easeMs = null;
      } else {
        next.easedM = value;
      }
      effective = value;
    }
  }

  if (state && state.effectiveM === effective && Cesium.Cartesian3.equals(pos, state.in)) {
    return state.out || pos;
  }
  const lifted = displayFloorHeightM(carto.height, effective);
  next.cell = cell;
  next.effectiveM = effective;
  Cesium.Cartesian3.clone(pos, next.in);
  if (lifted == null) {
    next.out = null;
  } else {

    next.out = Cesium.Cartesian3.fromRadians(
      carto.longitude, carto.latitude, lifted, Cesium.Ellipsoid.WGS84,
      next.out || new Cesium.Cartesian3(),
    );
  }
  if (!state) _displayFloorState.set(icao24, next);
  return next.out || pos;
}

const _scratchCorridorCarto = new Cesium.Cartographic();

const _scratchCorridorPos = new Cesium.Cartesian3();

function _collectDisplayCorridorCells(out, viewerLat, viewerLon) {
  if (viewerLat == null || viewerLon == null) return;

  const seen = new Set();
  for (const p of out) {
    const c = coarseFloorCoord(p.lat, p.lon);
    seen.add(`${c.lat},${c.lon}`);
  }

  const candidates = [];
  for (const [icao24, info] of _flightData) {
    if (!info?.onGround) continue;

    if (_modelOwnsVisual(icao24)) continue;
    if (!Number.isFinite(info.rawLat) || !Number.isFinite(info.rawLon)) continue;
    if (_approxDistanceKm(viewerLat, viewerLon, info.rawLat, info.rawLon) > DISPLAY_CORRIDOR_RADIUS_KM) continue;
    const dr = _deadReckon(icao24, _scratchCorridorPos);
    if (!dr) continue;

    const extrapolating = _drExtrapolating;
    const speedMps = Number.isFinite(_drSpeedMps) ? _drSpeedMps : (info.velocity || 0);
    const courseDeg = _drCourseDeg != null ? _drCourseDeg : (info.true_track || 0);
    const c = Cesium.Cartographic.fromCartesian(dr, Cesium.Ellipsoid.WGS84, _scratchCorridorCarto);
    const lat = Cesium.Math.toDegrees(c.latitude);
    const lon = Cesium.Math.toDegrees(c.longitude);
    const cells = corridorFloorCells(corridorPathLatLon({
      extrapolating,
      displayLat: lat,
      displayLon: lon,
      courseDeg,
      speedMps,

      turnRateDps: info.turnRateDps || 0,
      fixLat: info.rawLat,
      fixLon: info.rawLon,
      lookaheadSec: DISPLAY_CORRIDOR_LOOKAHEAD_SEC,
    }));
    let cold = 0;
    for (const cell of cells) {
      if (cachedGroundFloor(cell.lat, cell.lon) == null) cold += 1;
    }
    candidates.push({ cells, cold, speedMps });
  }
  _corridorEpoch += 1;
  for (const cell of allocateCorridorCells(
    candidates, seen, DISPLAY_CORRIDOR_CELL_BUDGET, DISPLAY_CORRIDOR_FAIR_SHARE, _corridorEpoch,
  )) {
    out.push(cell);
  }
}

export function _floorGroundedDisplayPositionForTest(
  info, pos, modelOwnsVisual, icao24 = '__test__', nowMs = Date.now(),
) {
  return _floorGroundedDisplayPosition(icao24, info, pos, modelOwnsVisual, nowMs);
}

export function _clearDisplayFloorStateForTest() {
  _displayFloorState.clear();
}

const _specKeyFor = (klass) => {
  const spec = _modelSpec(klass);
  return `${spec.url}@${spec.scale}`;
};

function _syncModelToClass(icao24) {
  const key = _specKeyFor(_flightData.get(icao24)?.klass);
  const current = _models.get(icao24);
  if ((current && current._gevSpecKey !== key) || (!current && _modelPending.has(icao24))) {
    const bb = _billboards.get(icao24);
    if (bb && icao24 !== _trackedIcao) bb.show = true;
    _releaseModel(icao24);
  }
  if (icao24 === _trackedIcao && _trackedModel && _trackedModel._gevSpecKey !== key) {
    _releaseTrackedModel();
  }
}

let _irBoost = false;

const _IR_UNLIT_SHADER = new Cesium.CustomShader({ lightingModel: Cesium.LightingModel.UNLIT });

const IR_RELOAD_BATCH = 40;
let _irReloadQueue = null;
function _reloadModelsForIrBoost() {
  _irReloadQueue = [..._models.keys()];
  for (const icao of _modelPending) {
    if (!_models.has(icao)) _modelGen.set(icao, (_modelGen.get(icao) || 0) + 1);
  }
  _releaseTrackedModel();
}
function _drainIrReloadQueue() {
  if (!_irReloadQueue) return;
  const batch = _irReloadQueue.splice(0, IR_RELOAD_BATCH);
  for (const icao of batch) {
    const model = _models.get(icao);
    if (!model || model._gevIrBoost === _irBoost) continue;
    const bb = _billboards.get(icao);
    if (bb && icao !== _trackedIcao) bb.show = true;
    _releaseModel(icao);
  }
  if (_irReloadQueue.length === 0) _irReloadQueue = null;
}

async function _ensureModel(icao24) {

  if (icao24 === _trackedIcao) return;
  _requestTypeEnrichment(icao24, true);
  if (_models.has(icao24) || _modelPending.has(icao24)) return;

  if ((_models.size + _modelPending.size) >= _modelCap()) return;
  const epoch = _modelEpoch;
  const gen = _modelGen.get(icao24) || 0;
  _modelPending.add(icao24);
  let model = null;

  const specKey = _specKeyFor(_flightData.get(icao24)?.klass);
  const loadIrBoost = _irBoost;
  try {
    const spec = _modelSpec(_flightData.get(icao24)?.klass);
    model = await Cesium.Model.fromGltfAsync({
      url: spec.url,
      asynchronous: false,
      minimumPixelSize: MODEL_MIN_PX,
      scale: spec.scale,
      color: _irBoost ? Cesium.Color.WHITE : _modelColor(icao24),
      colorBlendMode: Cesium.ColorBlendMode.MIX,

      colorBlendAmount: _irBoost ? 1.0 : spec.blendAmount,
      customShader: _irBoost ? _IR_UNLIT_SHADER : undefined,
      id: icao24,
    });
  } catch {

    if (epoch === _modelEpoch) { _modelPending.delete(icao24); _cleanupModelGen(icao24); }
    return;
  }

  if (epoch !== _modelEpoch) { try { model.destroy(); } catch {            } return; }
  _modelPending.delete(icao24);

  const stale = (_modelGen.get(icao24) || 0) !== gen
    || !_modelRegimeActive() || !_modelCollection || _modelCollection.isDestroyed()
    || !_flightData.has(icao24) || icao24 === _trackedIcao
    || _models.has(icao24) || _models.size >= _modelCap()

    || _specKeyFor(_flightData.get(icao24)?.klass) !== specKey

    || _irBoost !== loadIrBoost;
  if (stale) {
    try { model.destroy(); } catch {                    }
    _cleanupModelGen(icao24);
    return;
  }

  model.id = icao24;
  model._gevSpecKey = specKey;
  model._gevIrBoost = loadIrBoost;

  model.show = false;
  _modelCollection.add(model);
  _models.set(icao24, model);
  _planeModelLoaded = true;
}

function _releaseModel(icao24) {
  const m = _models.get(icao24);
  const pending = _modelPending.has(icao24);

  if (m || pending) {
    _modelGen.set(icao24, (_modelGen.get(icao24) || 0) + 1);
  }
  if (m) {
    if (_modelCollection && !_modelCollection.isDestroyed()) { try { _modelCollection.remove(m); } catch {            } }
    _models.delete(icao24);
  }

  _cleanupModelGen(icao24);
}

function _cleanupModelGen(icao24) {
  if (!_modelPending.has(icao24) && !_models.has(icao24)) _modelGen.delete(icao24);
}

function _releaseModels() {
  _irReloadQueue = null;

  for (const icao of _modelPending) _modelGen.set(icao, (_modelGen.get(icao) || 0) + 1);
  if (_modelCollection && !_modelCollection.isDestroyed()) {
    for (const m of _models.values()) { try { _modelCollection.remove(m); } catch {            } }
  }
  _models.clear();
}

function _releaseTrackedModel() {
  _trackedModelGen++;
  _trackedModelLoading = false;
  if (_trackedModel) {
    if (_modelCollection && !_modelCollection.isDestroyed()) { try { _modelCollection.remove(_trackedModel); } catch {            } }
    _trackedModel = null;
  }
}

function _updateTrackedModel() {
  const active = _trackedIcao && _trackedModelRegimeActive()
    && _modelCollection && !_modelCollection.isDestroyed();
  if (!active) { if (_trackedModel) _trackedModel.show = false; return; }

  const pos = _trackedDisplayPosition(_trackedIcao) || _billboards.get(_trackedIcao)?.position;
  if (!pos) { if (_trackedModel) _trackedModel.show = false; return; }
  if (!_trackedModel && !_trackedModelLoading && _trackedModelLoadAllowed()) {
    _trackedModelLoading = true;
    const gen = _trackedModelGen;
    const trackedSpec = _modelSpec(_flightData.get(_trackedIcao)?.klass);
    const trackedKey = _specKeyFor(_flightData.get(_trackedIcao)?.klass);
    const trackedIrBoost = _irBoost;
    Cesium.Model.fromGltfAsync({
      url: trackedSpec.url,
      asynchronous: false,
      minimumPixelSize: TRACKED_MODEL_MIN_PX,
      scale: trackedSpec.scale,
      color: _irBoost ? Cesium.Color.WHITE : Cesium.Color.CYAN,
      colorBlendMode: Cesium.ColorBlendMode.MIX,

      colorBlendAmount: _irBoost ? 1.0 : trackedSpec.blendAmount,
      customShader: _irBoost ? _IR_UNLIT_SHADER : undefined,

      id: _trackedIcao,
    }).then((m) => {

      if (gen !== _trackedModelGen || !_modelCollection || _modelCollection.isDestroyed()) { try { m.destroy(); } catch {            } return; }

      if (_specKeyFor(_flightData.get(_trackedIcao)?.klass) !== trackedKey || _irBoost !== trackedIrBoost) {
        try { m.destroy(); } catch {            }
        _trackedModelLoading = false;
        return;
      }

      m.id = _trackedIcao;
      m._gevSpecKey = trackedKey;
      m.show = false;

      const currentPos = _trackedDisplayCached()
        || _billboards.get(_trackedIcao)?.position;
      if (currentPos) {
        const displayPos = _modelDisplayPosition(_trackedIcao, currentPos, _scratchGroundPos);
        if (displayPos) _modelMatrix(displayPos, _trackedDisplayCourse(), m.modelMatrix);
      }
      _trackedModel = m;
      _trackedModelLoading = false;

      _trackedModelFailIcao = null;
      _trackedModelFailCount = 0;
      _trackedModelRetryAtMs = 0;
      _modelCollection.add(m);
      _planeModelLoaded = true;
    }).catch((err) => {
      if (gen !== _trackedModelGen) return;
      _trackedModelLoading = false;
      _noteTrackedModelLoadFailure(trackedSpec.url, err);
    });
    return;
  }
  if (_trackedModel) {

    const displayPos = _modelDisplayPosition(_trackedIcao, pos, _scratchGroundPos);
    if (!displayPos) {
      _trackedModel.show = false;
      return;
    }
    _modelMatrix(displayPos, _trackedDisplayCourse(), _trackedModel.modelMatrix);
    if (!_trackedModel.ready) return;
    const spec = _modelSpec(_flightData.get(_trackedIcao)?.klass);
    _trackedModel.scale = trackedModelScaleForPixelCap({
      baseScale: spec.scale,
      nativeRadiusM: spec.nativeRadiusM,
      rangeM: Cesium.Cartesian3.distance(_viewer.camera.positionWC, displayPos),
      viewportHeightPx: _viewer.scene.canvas.clientHeight,
      fovyRad: _viewer.camera.frustum.fovy,
      maximumPixelSize: TRACKED_MODEL_MAX_PX,
    });
    _trackedModel.show = true;
  }
}

function _fleetTick() {
  if (!_viewer || !_billboardCollection || !_billboardCollection.show) return;
  const scene = _viewer.scene;
  const camera = _viewer.camera;
  const nowMs = focusNowMs(Date.now());

  if ((nowMs - _lastFleetTickMs) < FLEET_DR_INTERVAL_MS) return;
  const tickDtSec = _lastFleetTickMs
    ? Math.min(COURSE_SLEW_DT_MAX_SEC, (nowMs - _lastFleetTickMs) / 1000)
    : 0.08;
  _lastFleetTickMs = nowMs;

  _drainIrReloadQueue();
  if (_cockpitContactMode) _refreshCockpitNearContacts();
  const poseSig = cameraPoseSignature(camera);

  const doRotations = (poseSig !== _lastCamPoseSig || (nowMs - _lastRotPassMs) >= ROTATION_REFRESH_MS);
  if (doRotations) {
    _lastCamPoseSig = poseSig;
    _lastRotPassMs = nowMs;
  }

  const occluder = horizonOccluder(camera);
  const focusTarget = getFocusTarget();

  const useModels = _modelRegimeActive();

  if (!useModels && (_models.size || _modelPending.size)) _releaseModels();

  let modelEligible = null;
  if (useModels) {
    const cap = _modelCap();
    const camPos = camera.positionWC;
    const addM = _modelAddDistM();
    const addDistSq = addM * addM;
    const keepM = _modelKeepDistM();
    const keepDistSq = keepM * keepM;
    const cull = camera.frustum.computeCullingVolume(camPos, camera.directionWC, camera.upWC);

    const cand = [];
    for (const [icao, bb] of _billboards) {
      if (icao === _trackedIcao) continue;

      if (isTr3b(icao)) continue;

      const d2 = Cesium.Cartesian3.distanceSquared(camPos, bb.position);
      if (d2 > keepDistSq) continue;
      Cesium.Cartesian3.clone(bb.position, _scratchModelBS.center);
      cand.push([icao, d2, cull.computeVisibility(_scratchModelBS) !== Cesium.Intersect.OUTSIDE]);
    }
    cand.sort((a, b) => a[1] - b[1]);
    if (cand.length > cap && (nowMs - _lastModelCapWarnMs) > 5000) {
      console.warn(`[Data:Flights] ${cand.length} planes in 3D range; capped at ${cap} (${_models3dMode}). On-screen planes are prioritized.`);
      _lastModelCapWarnMs = nowMs;
    }
    modelEligible = new Set();

    for (const [icao, , inF] of cand) { if (modelEligible.size >= cap) break; if (inF && _models.has(icao)) modelEligible.add(icao); }

    for (const [icao, d2, inF] of cand) { if (modelEligible.size >= cap) break; if (inF && d2 <= addDistSq && !modelEligible.has(icao)) modelEligible.add(icao); }

    for (const [icao, , inF] of cand) { if (modelEligible.size >= cap) break; if (!inF && _models.has(icao)) modelEligible.add(icao); }

    for (const [icao, d2, inF] of cand) { if (modelEligible.size >= cap) break; if (!inF && d2 <= addDistSq && !modelEligible.has(icao)) modelEligible.add(icao); }
    const toRelease = [];
    for (const icao of _models.keys()) {
      if (icao !== _trackedIcao && !modelEligible.has(icao)) toRelease.push(icao);
    }
    for (const icao of toRelease) _releaseModel(icao);
  }

  for (const [icao24, bb] of _billboards) {
    if (icao24 === _trackedIcao) continue;

    const info = _flightData.get(icao24);

    const dr = _deadReckon(icao24, _scratchFleetPos);

    const display = _floorGroundedDisplayPosition(icao24, info, dr, _modelOwnsVisual(icao24), nowMs);

    if (display && Cesium.Cartesian3.distanceSquared(display, bb.position) > 1.0) {
      bb.position = display;
    }

    const beyondHorizon = !occluder.isPointVisible(info?.cullPosition || bb.position);

    const revealed = !beyondHorizon && !bb.show;
    if (bb.show === beyondHorizon) bb.show = !beyondHorizon;
    if (beyondHorizon) {

      const m = _models.get(icao24);
      if (m && m.show) m.show = false;
      continue;
    }

    const cameraDistanceM = Cesium.Cartesian3.distance(camera.positionWC, bb.position);
    const distanceScale = nearFarScalarValueAtDistance(bb.scaleByDistance, cameraDistanceM);
    const focus = advanceProjectedSpriteFocus(
      bb,
      bb.position,
      scene,
      camera,
      nowMs,
      focusTarget,
      undefined,
      (bb.width || 20) * (bb.scale || 1) * distanceScale * 0.5,
      (bb.height || 20) * (bb.scale || 1) * distanceScale * 0.5,
    );
    const isCockpitNear = _cockpitContactMode && _cockpitNearContacts.has(icao24);
    const baseColor = _cockpitContactMode && !isCockpitNear
      ? (isMilitaryIcao(icao24) ? MIL_TINT : COCKPIT_CIVILIAN_COLOR)
      : _fleetBillboardColor(icao24);
    const treatment = applyAircraftBillboardTreatment({
      billboard: bb,
      baseScale: _cockpitContactMode && !isCockpitNear ? 1 : _fleetBillboardScale(icao24, info?.klass),
      baseAlpha: _missingPolls.get(icao24) ? 0.45 : 1,
      baseColor,
      focusFactor: focus.factor,
      cameraDistanceM,
      cameraHeightM: camera.positionCartographic?.height,
    });
    _billboardLimbScale.set(bb, treatment.factors.scale);

    if (!_cockpitContactMode || isCockpitNear) {
      const glyphDevPx = (bb.width || 20) * (bb.scale || 1)
        * distanceScale * (globalThis.devicePixelRatio || 1);
      const wantLarge = bb._gevIconLarge ? glyphDevPx > 56 : glyphDevPx > 76;
      if (wantLarge !== !!bb._gevIconLarge) {
        bb._gevIconLarge = wantLarge;
        bb.image = aircraftIcon(_iconKind(icao24, info?.klass), wantLarge ? TRACKED_ICON_PX : undefined);
      }
    }

    const rawCourse = _drCourseDeg != null ? _drCourseDeg : ((info && info.true_track) || 0);
    const prevCourse = _displayCourse.get(icao24);
    const course = (_drCourseHold && prevCourse != null)
      ? prevCourse
      : limitCourseStep(
        prevCourse, rawCourse,
        courseSlewCapDps(_drSpeedMps != null ? _drSpeedMps : ((info && info.velocity) ?? NaN), COURSE_MAX_DPS),
        tickDtSec,
      );
    _displayCourse.set(icao24, course);

    if (useModels && dr && modelEligible.has(icao24) && !isTr3b(icao24)) {
      _ensureModel(icao24);
      const model = _models.get(icao24);
      const ownsVisual = _driveFleetModelHandoff(
        icao24,
        model,
        bb,
        dr,
        course,
        () => {
          applyAircraftModelTreatment({
            model,

            baseColor: _irBoost ? Cesium.Color.WHITE : _modelColor(icao24),
            alpha: _irBoost ? 1 : treatment.alpha,
          });
        },
      );
      if (ownsVisual) continue;
    }

    if ((!_cockpitContactMode || isCockpitNear) && (doRotations || revealed)) {
      const rot = screenProjectedRotation(scene, bb.position, course, bb.rotation);
      if (rot !== null && Math.abs(rot - bb.rotation) > 0.002) {
        bb.rotation = rot;
      }
    }
  }
}

function _describeFlight(icao24) {

  const info = _flightData.get(icao24);
  const bb = _billboards.get(icao24);
  const basePos = _deadReckon(icao24) || (bb ? bb.position : null);
  if (!basePos) return null;
  const displayed = displayedKinematics({
    derivedSpeedMps: _drSpeedMps,
    derivedTrackDeg: _drCourseDeg,
    reportedSpeedMps: info?.velocity,
    reportedTrackDeg: info?.true_track,
  });
  const carto = Cesium.Cartographic.fromCartesian(basePos, Cesium.Ellipsoid.WGS84, _scratchCarto);
  if (!carto) return null;
  return {
    icao24,
    callsign: String(info?.callsign || '').trim() || null,
    position: Cesium.Cartesian3.clone(basePos),
    latitude: Cesium.Math.toDegrees(carto.latitude),
    longitude: Cesium.Math.toDegrees(carto.longitude),

    altitudeM: Number.isFinite(info?.altitude) ? info.altitude : carto.height,
    renderAltitudeM: Number.isFinite(info?.renderAltitudeM) ? info.renderAltitudeM : carto.height,
    onGround: info?.onGround === true,
    velocityMps: displayed.speedMps,
    track: displayed.trackDeg,
    stale: Boolean(_missingPolls.get(icao24) || _backoff),
    airline: info?.airline ?? null,

    typeName: tr3bTypeLabel(icao24, info?.typeName ?? null),
    typeCode: tr3bTypeLabel(icao24, info?.typeCode ?? null),

    registration: _toCleanText(info?.registration) || null,
    origin: info?.route && _routeIsPlausible(icao24, info.route) ? info.route.origin.code : null,
    destination: info?.route && _routeIsPlausible(icao24, info.route) ? info.route.destination.code : null,
    route: info?.route && _routeIsPlausible(icao24, info.route) ? {
      origin: { ...info.route.origin },
      destination: { ...info.route.destination },
    } : null,
  };
}

function _appendTrailFix(position) {
  _trailPositions.push(position);
  if (_trailPositions.length > TRAIL_MAX_POINTS) _trailPositions.shift();
  _refreshTrailDisplay();
}

function _refreshTrailDisplay() {

  if (!_trail) return;
  _trail.setPositions(_trailPositions.length > 1 ? _trailPositions.slice(0, -1) : _trailPositions);
}

function _startTrail(icao24) {
  _trailBackfillToken += 1;
  _trailPositions = [];
  const history = _positionHistory.get(icao24) || [];

  const seedRenderTime = Cesium.JulianDate.addSeconds(
    Cesium.JulianDate.now(), -RENDER_DELAY_SEC, _scratchWarmupTime
  );
  for (const fix of history) {
    if (Cesium.JulianDate.lessThanOrEquals(fix.time, seedRenderTime)) {
      _trailPositions.push(Cesium.Cartesian3.clone(fix.position));
    }
  }
  if (!_trail && _viewer) {
    _trail = createTrail(_viewer, { color: TRAIL_COLOR, width: 2.5 });
  }
  _trail?.setVisible(!_cockpitContactMode);

  if (!_trailHeadEntity && _viewer) {
    _trailHeadEntity = _viewer.entities.add({

      id: `gev-trail:fl-head-${++_trailHeadSeq}`,
      show: !_cockpitContactMode,
      polyline: {
        positions: new Cesium.CallbackProperty(() => {

          if (!_trackedIcao || _trailPositions.length < 2 || _isTrackWarmingUp()) return [];
          const head = _trackedTrailCached() || _trackedDisplayPosition(_trackedIcao);
          if (!head) return [];

          const start = _trailPositions[_trailPositions.length - 2];

          const from = trailHeadStart(
            start, head, _trackedModelCenterWorld(), _trackedModelEnvelopeM(), _scratchTrailHead,
          );
          if (!from) return [];
          return [from, Cesium.Cartesian3.clone(head)];
        }, false),
        width: 2.5,
        material: Cesium.Color.fromCssColorString(TRAIL_COLOR).withAlpha(0.9),

        depthFailMaterial: Cesium.Color.fromCssColorString(TRAIL_COLOR).withAlpha(0.45),
        arcType: Cesium.ArcType.GEODESIC,
      },
    });
  }
  _refreshTrailDisplay();

  const oldestFixEpochSec = history.length
    ? Cesium.JulianDate.toDate(history[0].time).getTime() / 1000
    : Infinity;
  _backfillTrail(icao24, _trailBackfillToken, oldestFixEpochSec);
}

async function _backfillTrail(icao24, token, oldestFixEpochSec) {
  let path = null;
  try {
    const response = await fetch('/api/opensky-track?icao24=' + encodeURIComponent(icao24), {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return;
    const data = await response.json();
    path = Array.isArray(data?.path) ? data.path : null;
  } catch {
    return;
  }
  if (!path || token !== _trailBackfillToken || icao24 !== _trackedIcao) return;

  await ensureGeoidReady();
  const parsed = [];
  for (const waypoint of path) {
    if (!Array.isArray(waypoint)) continue;
    const [time, lat, lon, baroAlt] = waypoint;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (!Number.isFinite(time) || time >= oldestFixEpochSec) continue;
    parsed.push({ lat, lon, baroAlt });
  }
  if (!parsed.length) return;

  await resolveGroundFloorCellsBounded(parsed);

  if (token !== _trailBackfillToken || icao24 !== _trackedIcao) return;

  const older = [];
  let lastAltM = null;
  for (const { lat, lon, baroAlt } of parsed) {
    const baroM = Number.isFinite(baroAlt) ? baroAlt + geoidHeight(lat, lon) : null;
    let altM = floorAltitudeM(baroM, cachedGroundFloor(lat, lon));

    if (altM == null) altM = lastAltM != null ? lastAltM : 10000;
    lastAltM = altM;
    older.push(Cesium.Cartesian3.fromDegrees(lon, lat, altM));
  }

  _trailPositions = older.concat(_trailPositions);
  if (_trailPositions.length > TRAIL_MAX_POINTS) {
    _trailPositions = _trailPositions.slice(_trailPositions.length - TRAIL_MAX_POINTS);
  }
  _refreshTrailDisplay();
}

function _clearTrail() {
  _trailBackfillToken += 1;
  _trailPositions = [];
  if (_trail) _trail.clear();
  if (_trailHeadEntity && _viewer && !_viewer.isDestroyed()) {
    try { _viewer.entities.remove(_trailHeadEntity); } catch {                    }
  }
  _trailHeadEntity = null;
}

function _destroyTrail() {
  _clearTrail();
  if (_trail) {
    _trail.destroy();
    _trail = null;
  }
}

function _clearTracking(skipViewerUntrack = false, {
  evicted = false,
  origin = 'programmatic',
} = {}) {
  _trackedCameraFrameStop?.();
  _trackedCameraFrameStop = null;
  if (!_trackedIcao) {
    clearFocusTarget('flights');
    return;
  }
  const clearedIcao = _trackedIcao;
  clearFocusTarget('flights', clearedIcao);

  if (_billboards.has(_trackedIcao)) {
    const bb = _billboards.get(_trackedIcao);
    bb.show = true;
    bb.width = 20;
    bb.height = 20;

    bb.color = _fleetBillboardColor(_trackedIcao);
    bb.scale = _fleetBillboardScale(_trackedIcao, _flightData.get(_trackedIcao)?.klass);
    bb.rotation = _lastTrackedRotation;
  }
  _lastCamPoseSig = '';

  if (_viewer && !skipViewerUntrack) {
    _viewer.trackedEntity = undefined;
  }
  if (_trackedEntity) {
    _viewer.entities.remove(_trackedEntity);
    _trackedEntity = null;
  }
  _releaseTrackedModel();
  _resetTrackedSelectionState();
  _trackedIcao = null;
  _applyFleetBillboardPresentation(clearedIcao, _billboards.get(clearedIcao));
  clearTrackedSubjectContext('flights');
  _emitAwarenessEvent('gev:awareness-subject-cleared', {
    layerId: 'flights',
    id: clearedIcao,
    origin,
    reason: evicted ? 'evicted' : 'deliberate',
  });

  _resetTrackedDisplay();
  _clearTrail();
}

function _normalizeTrackedIcao(candidate) {
  const normalized = String(candidate ?? '').trim().toLowerCase();
  return normalized || null;
}

function _isUsableOpenSkyState(state) {
  if (!Array.isArray(state) || typeof state[0] !== 'string' || !_normalizeTrackedIcao(state[0])) {
    return false;
  }
  return Number.isFinite(state[5]) && Number.isFinite(state[6]);
}

function _militaryLayerSuppresses(icao24) {
  if (!isMilitaryLayerActive()) return false;
  if (icao24 === _trackedIcao) return false;
  if (icao24 === _pendingTrackingRestore?.id) return false;
  return true;
}

function _applyPendingTrackingRestore() {
  const pending = _pendingTrackingRestore;
  if (!pending || pending.generation !== _trackingIntentGeneration) return false;
  if (!_billboardCollection?.show || !_billboards.has(pending.id)) return false;
  _pendingTrackingRestore = null;
  _trackFlight(pending.id, { origin: pending.origin });
  return true;
}

function _cancelPendingTrackingRestore() {
  _trackingIntentGeneration += 1;
  _pendingTrackingRestore = null;
}

function _trackedLabelText(icao24) {
  const info = _flightData.get(icao24);
  if (!info) return icao24;

  const cs = _contactLabel(icao24, info);
  const altFt = Math.round((info.altitude || 0) * 3.28084);
  const fl = altFt >= 18000 ? `FL${Math.round(altFt / 100)}` : `${altFt} ft`;
  const spd = info.velocity ? `${Math.round(info.velocity * 1.944)} kts` : '';
  const stale = (_missingPolls.get(icao24) || _backoff) ? 'STALE' : '';
  const lines = [[cs, fl, spd, stale].filter(Boolean).join(' · ')];

  const ident = isTr3b(icao24)
    ? tr3bTypeLabel(icao24)
    : [info.airline, info.typeName || info.typeCode].filter(Boolean).join(' · ');
  if (ident) lines.push(ident);
  if (info.route && _routeIsPlausible(icao24, info.route)) {
    lines.push(`${info.route.origin.code} → ${info.route.destination.code}`);
  }
  return lines.join('\n');
}

function _updateTrackedLabelModel(icao24) {
  if (!_trackedEntity || icao24 !== _trackedIcao) return;
  _trackedEntity.gevLabelModel = trackedLabelModelFromText(
    _trackedLabelText(icao24),
    '#39d0ff',
  );
  refreshTrackedReadout(_trackedEntity);

  refreshTrackedSubjectContext(_contextSubjectMetadata(icao24));
}

function _syncTrackedBillboardImage() {
  if (!_trackedIcao || !_trackedEntity?.billboard) return;
  _trackedEntity.billboard.image = aircraftIcon(
    _iconKind(_trackedIcao, _flightData.get(_trackedIcao)?.klass),
    TRACKED_ICON_PX,
  );
}

function _refreshTr3bContact(icao24) {
  const id = String(icao24 || '').trim().toLowerCase();
  if (!id) return false;
  if (isTr3b(id)) {

    if (_models.has(id) || _modelPending.has(id)) _releaseModel(id);
    const bb = _billboards.get(id);
    if (bb && id !== _trackedIcao) bb.show = true;
    if (id === _trackedIcao) {
      _releaseTrackedModel();
      _syncTracked2dRotation();
    }
  }
  const bb = _billboards.get(id);
  if (bb) _applyFleetBillboardPresentation(id, bb);
  if (id === _trackedIcao) {
    _syncTrackedBillboardImage();
    _updateTrackedLabelModel(id);
  }
  _viewer?.scene?.requestRender?.();
  return _billboards.has(id) || id === _trackedIcao;
}

function _refreshTr3bForStyle() {
  for (const id of tr3bConvertedIds()) {
    if (_billboards.has(id) || id === _trackedIcao) _refreshTr3bContact(id);
  }
}

export function _setTrackedFlightRefreshStateForTest({
  icao24,
  entity,
  meta,
  billboard,
  billboardCollection,
  viewer,
  history = [],
  tracked = true,
  models = [],
  modelCollection = null,
}) {
  _viewer = viewer;
  _modelCollection = modelCollection;
  _billboardCollection = billboardCollection;
  _billboards = new Map([[icao24, billboard]]);
  _models.clear();
  for (const [key, model] of models) _models.set(key, model);
  _detectionObjects = new Map();
  _flightData = new Map([[icao24, meta]]);
  _positionHistory = new Map([[icao24, history]]);
  _missingPolls = new Map();
  _displayCourse.clear();
  _geoidNCache.clear();
  _trackedIcao = tracked ? icao24 : null;
  _trackedEntity = tracked ? entity : null;
  _trackedModel = null;
  _cancelPendingTrackingRestore();
  _trackedModelLoading = false;

  _backoff = false;
  _retryAt = 0;
}

export function _setFlightTrackingRefreshOutcomeForTest({
  status = 'accepted',
  ids = [],
  source = 'OpenSky Network',
  coverage = 'test',
} = {}) {
  const epoch = ++_trackingRefreshEpoch;
  _lastTrackingRefreshOutcome = {
    epoch,
    status,
    ids: new Set(ids.map((id) => String(id).trim().toLowerCase())),
    source,
    coverage,
  };
}

export function _addFlightTrackingCandidateForTest({ icao24, meta, billboard, history = [] }) {
  _billboards.set(icao24, billboard);
  _flightData.set(icao24, meta);
  _positionHistory.set(icao24, history);
}

export function _militaryLayerSuppressesForTest(icao24) {
  return _militaryLayerSuppresses(icao24);
}

export function _armFlightTrackingRestoreForTest(id, origin = 'share-restore') {
  _pendingTrackingRestore = id === null
    ? null
    : { id, generation: _trackingIntentGeneration, origin };
}

export function _pendingFlightTrackingRestoreForTest() {
  return _pendingTrackingRestore?.id ?? null;
}

export function _applyPendingFlightTrackingRestoreForTest() {
  return _applyPendingTrackingRestore();
}

export function _setCockpitDetectionSubjectForTest(active, subjectId = null) {
  _applyCockpitState({ active, subjectId });
}

export function _trackedModelRegimeActiveForTest() {
  return _trackedModelRegimeActive();
}

export function _updateTrackedModelForTest() {
  return _updateTrackedModel();
}

export function _trackedBillboardColorForTest() {
  return _modelOwnsVisual(_trackedIcao) ? CYAN_TRANSPARENT : Cesium.Color.CYAN;
}

export function _driveFleetModelHandoffForTest({ icao24, position, course = 0 }) {
  return _driveFleetModelHandoff(
    icao24,
    _models.get(icao24),
    _billboards.get(icao24),
    position,
    course,
  );
}

export async function _ensureFleetModelForTest(icao24) {
  await _ensureModel(icao24);
  return _models.get(icao24) || null;
}

function _routeIsPlausible(icao24, route) {
  const info = _flightData.get(icao24);
  const bb = _billboards.get(icao24);
  if (!info || !bb || !bb.position) return true;
  const carto = Cesium.Cartographic.fromCartesian(bb.position, Cesium.Ellipsoid.WGS84, _scratchCarto);
  if (!carto) return true;
  return routePlausible({
    latDeg: Cesium.Math.toDegrees(carto.latitude),
    lonDeg: Cesium.Math.toDegrees(carto.longitude),
    altitudeM: info.altitude ?? null,
    verticalRateMps: info.verticalRate ?? null,
    origin: route.origin,
    destination: route.destination,
  });
}

function _trackFlight(icao24, { origin = 'programmatic' } = {}) {
  _clearTracking(false, { origin });

  const bb = _billboards.get(icao24);
  const info = _flightData.get(icao24);
  if (!bb || !info) return;

  _trackedIcao = icao24;
  _resetTrackedSelectionState();
  _cachedDRFrame = -1;
  _lastTrackedRotation = bb.rotation || 0;

  _releaseModel(icao24);

  bb.show = false;

  const getTrackedPosition = () => _trackedDisplayPosition(icao24) || bb.position;

  const positionProperty = new Cesium.CallbackProperty(() => {
    return getTrackedPosition();
  }, false);

  // Keep Cesium's generated entity ID: re-init without destroy can temporarily

  _trackedEntity = _viewer.entities.add({
    position: positionProperty,

    trackingReferenceFrame: Cesium.TrackingReferenceFrame.ENU,
    billboard: {
      image: aircraftIcon(_iconKind(_trackedIcao, _flightData.get(_trackedIcao)?.klass), TRACKED_ICON_PX),
      width: 28,
      height: 28,
      scale: CLASS_SCALE_2D[_flightData.get(_trackedIcao)?.klass] || 1,

      color: new Cesium.CallbackProperty(() => (
        _modelOwnsVisual(_trackedIcao) ? CYAN_TRANSPARENT : Cesium.Color.CYAN
      ), false),
      sizeInMeters: false,
      scaleByDistance: new Cesium.NearFarScalar(1000, 3.0, 8000000, 0.5),
      alignedAxis: Cesium.Cartesian3.ZERO,

      disableDepthTestDistance: Number.POSITIVE_INFINITY,

      rotation: new Cesium.CallbackProperty(() => {
        const tracked = _flightData.get(_trackedIcao);
        const pos = getTrackedPosition();
        if (!tracked || !pos || !_viewer) return _lastTrackedRotation;
        const projected = screenProjectedRotation(
          _viewer.scene,
          pos,
          _trackedDisplayCourse(),
          _lastTrackedRotation,
        );
        const rot = stabilizeScreenRotation(_lastTrackedRotation, projected);
        if (rot !== null) _lastTrackedRotation = rot;
        return _lastTrackedRotation;
      }, false),
    },
  });
  _trackedEntity.gevSelectionOrigin = origin;
  _trackedEntity.gevTrackedId = `flights:${icao24}`;
  _trackedEntity.gevLabelModel = trackedLabelModelFromText(_trackedLabelText(icao24), '#39d0ff');

  const followRange = Math.min(Math.max((info.altitude || 1500) * 1.1 + 2500, 3000), 30000);
  _trackedEntity.viewFrom = new Cesium.Cartesian3(0, -followRange * 0.8, followRange * 0.55);

  _trackedEntity.gevDisplayPosition = _trackedDisplayCached;

  _trackedEntity.gevVisualPosition = _trackedVisualCached;
  refreshTrackedReadout(_trackedEntity);
  _viewer.camera.cancelFlight();

  _viewer.trackedEntity = _trackedEntity;
  _trackedCameraFrameStop = applyTrackedCameraFrame(
    _viewer,
    _trackedEntity,
    _trackedEntity.viewFrom,
  ) || null;

  _requestTypeEnrichment(icao24, true);
  _requestRouteEnrichment(icao24);

  _startTrail(icao24);

  _publishTrackedSelection(icao24, origin);

  console.log(`[Data:Flights] Tracking ${_contactLabel(icao24, info)} (${icao24})`);
}

function _onMilitaryActiveChange(active) {
  if (!_viewer || !_billboardCollection) return;
  if (active) {
    for (const [icao24, bb] of _billboards) {
      if (!isMilitaryIcao(icao24) || icao24 === _trackedIcao) continue;
      _billboardCollection.remove(bb);
      _billboards.delete(icao24);
      _releaseModel(icao24);
      _flightData.delete(icao24);
      _positionHistory.delete(icao24);
      _displayCourse.delete(icao24);
      _groundSnap.forget(icao24);
      _missingPolls.delete(icao24);
    }
    _count = _billboards.size;
  } else if (_billboardCollection.show) {

    void flightsLayer.update(_viewer);
  }
}

export function mapAnalystRecord(icao24, info, { military = false, routeOk = false } = {}) {
  const num = (v) => (Number.isFinite(v) ? v : null);
  const text = (v) => { const t = String(v ?? '').trim(); return t || null; };
  const callsign = text(info?.callsign);
  return {

    id: callsign || text(info?.registration) || icao24,
    icao24,
    callsign,
    lat: num(info?.rawLat),
    lon: num(info?.rawLon),
    altitudeM: num(info?.altitude),
    speedMps: num(info?.velocity),
    heading: num(info?.true_track),
    verticalRateMps: num(info?.verticalRate),
    onGround: info?.onGround === true,
    military,

    aircraftClass: tr3bAircraftClass(icao24, text(info?.klass)),
    originCountry: text(info?.originCountry),
    operator: text(info?.airline),
    routeOrigin: routeOk ? text(info?.route?.origin?.code) : null,
    routeDestination: routeOk ? text(info?.route?.destination?.code) : null,
  };
}

function _focusEvidencePosition(record) {
  const cartesian = record?.cartesian;
  if (Array.isArray(cartesian) && cartesian.length >= 3
    && cartesian.slice(0, 3).every(Number.isFinite)) {
    return Cesium.Cartesian3.fromElements(cartesian[0], cartesian[1], cartesian[2]);
  }
  if (!Number.isFinite(record?.longitude) || !Number.isFinite(record?.latitude)) return null;
  return Cesium.Cartesian3.fromDegrees(
    record.longitude,
    record.latitude,
    Number.isFinite(record.altitudeM) ? record.altitudeM : 3_000,
  );
}

function _setFocusEvidenceAircraft(records = []) {
  if (!FOCUS_EVIDENCE_DEV || !_billboardCollection || !_viewer) return { ok: false, count: 0 };
  if (_trackedIcao) _clearTracking();
  _releaseModels();
  for (const bb of _billboards.values()) _billboardCollection.remove(bb);
  _billboards.clear();
  _flightData.clear();
  _positionHistory.clear();
  _displayCourse.clear();
  _missingPolls.clear();
  _focusEvidenceIds.clear();

  for (const record of Array.isArray(records) ? records : []) {
    const id = String(record?.id || '').trim().toLowerCase();
    const position = _focusEvidencePosition(record);
    if (!id || !position) continue;
    const klass = record.klass || 'airliner';
    const altitudeM = Number.isFinite(record.altitudeM)
      ? record.altitudeM
      : (Cesium.Cartographic.fromCartesian(position)?.height || 3_000);
    const meta = {
      callsign: String(record.callsign || id).toUpperCase(),
      altitude: altitudeM,
      renderAltitudeM: altitudeM,
      velocity: Number.isFinite(record.velocityMps) ? record.velocityMps : 0,
      true_track: Number.isFinite(record.trackDeg) ? record.trackDeg : 90,
      klass,
      onGround: false,
      wasAirborne: true,
      turnRateDps: 0,
      lastContactEpochMs: Date.now(),
      rawLat: record.latitude ?? null,
      rawLon: record.longitude ?? null,
      cullPosition: null,
    };
    _flightData.set(id, meta);
    _focusEvidenceIds.add(id);
    const bb = _billboardCollection.add({
      position,
      image: aircraftIcon(_iconKind(id, klass)),
      width: 20,
      height: 20,
      scale: _fleetBillboardScale(id, klass),
      rotation: 0,
      alignedAxis: Cesium.Cartesian3.ZERO,
      color: _fleetBillboardColor(id),
      sizeInMeters: false,
      scaleByDistance: _normalBillboardScaleByDistance(),
      disableDepthTestDistance: _groundDepthDistance(),
      id,
      show: true,
    });
    _billboards.set(id, bb);
  }
  _count = _billboards.size;
  _lastFleetTickMs = 0;
  _viewer.scene.requestRender?.();
  return { ok: true, count: _count };
}

function _moveFocusEvidenceAircraft(records = []) {
  if (!FOCUS_EVIDENCE_DEV) return { ok: false, moved: 0 };
  let moved = 0;
  for (const record of Array.isArray(records) ? records : []) {
    const id = String(record?.id || '').trim().toLowerCase();
    if (!_focusEvidenceIds.has(id)) continue;
    const position = _focusEvidencePosition(record);
    const bb = _billboards.get(id);
    if (!position || !bb) continue;
    bb.position = position;
    const meta = _flightData.get(id);
    if (meta) {
      if (Number.isFinite(record.trackDeg)) meta.true_track = record.trackDeg;
      if (Number.isFinite(record.velocityMps)) meta.velocity = record.velocityMps;
    }
    moved += 1;
  }
  _lastFleetTickMs = 0;
  _viewer?.scene?.requestRender?.();
  return { ok: true, moved };
}

function _focusEvidenceSnapshot() {
  if (!FOCUS_EVIDENCE_DEV || !_viewer) return [];
  return [..._focusEvidenceIds].map((id) => {
    const bb = _billboards.get(id);
    const screen = bb?.position
      ? Cesium.SceneTransforms.worldToWindowCoordinates(_viewer.scene, bb.position)
      : null;
    return {
      id,
      show: bb?.show === true,
      scale: bb?.scale ?? null,
      alpha: bb?.color?.alpha ?? null,
      x: screen?.x ?? null,
      y: screen?.y ?? null,
      cameraDistanceM: bb?.position
        ? Cesium.Cartesian3.distance(_viewer.camera.positionWC, bb.position)
        : null,
    };
  });
}

const flightsLayer = {
  id: 'flights',
  name: 'Live Flights',
  icon: '✈️',
  source: 'OpenSky Network',

  _clearDisplayFloorStateForTest,

  updateInterval: 30000,

  init(viewer) {
    clearFocusTarget('flights');
    _focusEvidenceIds.clear();
    _viewer = viewer;
    _billboardCollection = new Cesium.BillboardCollection();
    viewer.scene.primitives.add(_billboardCollection);
    registerSpriteCollection('flights', _billboardCollection);
    _modelCollection = new Cesium.PrimitiveCollection();
    viewer.scene.primitives.add(_modelCollection);

    if (!_preloadModel) {
      const epoch = _modelEpoch;
      Cesium.Model.fromGltfAsync({ url: PLANE_MODEL_URL, asynchronous: false })
        .then((m) => {
          if (epoch === _modelEpoch) { _preloadModel = m; _planeModelLoaded = true; }
          else { try { m.destroy(); } catch {            } }
        })
        .catch(() => {                                                          });
    }
    _billboards = new Map();
    _detectionObjects = new Map();
    _flightData = new Map();
    _positionHistory = new Map();
    _displayCourse.clear();
    _groundSnap.clear();
    _count = 0;
    _lastUpdate = null;
    _backoff = false;
    _retryAt = 0;
    _lastError = null;
    _lastStatus = null;
    _lastSource = 'OpenSky Network';
    _lastCoverage = 'worldwide upstream snapshot';
    _trackedIcao = null;
    _resetTrackedSelectionState();
    _trackedEntity = null;
    _cockpitSubjectId = null;
    _cockpitContactMode = document.body.classList.contains('cockpit-mode');
    _cockpitNearContacts = new Set();
    if (!_cockpitModeListener) {
      _cockpitModeListener = (event) => _applyCockpitState(event?.detail);
      window.addEventListener('gev:cockpit-mode-changed', _cockpitModeListener);
    }

    _enrichAmbientBudget = _ambientBudgetKnobs().ceil;
    _enrichAmbientRefillAnchorMs = 0;

    _installClickHandler(viewer);

    if (!_milActiveChangeUnsub) {
      _milActiveChangeUnsub = onMilitaryLayerActiveChange(_onMilitaryActiveChange);
    }

    restoreSpriteOrder(viewer);

    console.log('[Data:Flights] Initialized with billboard icons');
  },

  enable(viewer) {
    if (_billboardCollection) _billboardCollection.show = true;
    holdContinuousRender('flights');
    if (_modelCollection) _modelCollection.show = true;
    _setCockpitContactMode(document.body.classList.contains('cockpit-mode'));

    if (!_geoidReady) {
      ensureGeoidReady()
        .then(() => { _geoidReady = true; })
        .catch(() => {                                                                                    });
    }
    _installClickHandler(viewer);
    registerPickOwner('flights', (pickedId) => _billboards.has(pickedId));

    _lastCamPoseSig = '';
    if (!_preRenderRemove && viewer?.scene) {
      _preRenderRemove = viewer.scene.preRender.addEventListener(_fleetTick);
    }
    if (!_trackedModelPreUpdateRemove && viewer?.scene) {
      _trackedModelPreUpdateRemove = viewer.scene.preUpdate.addEventListener(_updateTrackedModel);
    }
    if (!_moveEndRemove && viewer?.camera) {

      _moveEndRemove = viewer.camera.moveEnd.addEventListener(() => {
        _lastCamPoseSig = '';
        _lastFleetTickMs = 0;
      });
    }
    restoreSpriteOrderOnEnable('flights', viewer);
  },

  disable(viewer) {
    _abortActiveUpdates();
    _cancelPendingTrackingRestore();
    if (_billboardCollection) _billboardCollection.show = false;
    releaseContinuousRender('flights');
    _releaseModels();
    if (_modelCollection) _modelCollection.show = false;
    _clearTracking();
    _destroyTrail();

    if (_clickHandler) {
      _clickHandler.destroy();
      _clickHandler = null;
    }
    if (_trackedEntityChangedRemove) {
      _trackedEntityChangedRemove();
      _trackedEntityChangedRemove = null;
    }
    document.removeEventListener('keydown', _onKeyDown);
    unregisterPickOwner('flights');
    if (_preRenderRemove) {
      _preRenderRemove();
      _preRenderRemove = null;
    }
    if (_trackedModelPreUpdateRemove) {
      _trackedModelPreUpdateRemove();
      _trackedModelPreUpdateRemove = null;
    }
    if (_moveEndRemove) {
      _moveEndRemove();
      _moveEndRemove = null;
    }
  },

  async update(viewer, { signal = null } = {}) {
    const nowMs = Date.now();
    const trackingRefreshEpoch = ++_trackingRefreshEpoch;
    _lastTrackingRefreshOutcome = {
      epoch: trackingRefreshEpoch,
      status: 'source-unavailable',
      ids: new Set(),
      source: _lastSource,
      coverage: _lastCoverage,
    };
    if (_retryAt && nowMs < _retryAt) {
      _backoff = true;
      return;
    }

    const resourceController = new AbortController();
    _activeUpdateControllers.add(resourceController);
    const updateSignal = signal
      ? AbortSignal.any([signal, resourceController.signal])
      : resourceController.signal;
    try {
      updateSignal.throwIfAborted();
      const response = await fetch(_flightApiUrl(viewer || _viewer), { signal: updateSignal });
      _lastStatus = response.status;
      const responseSource = response.headers.get('x-flight-source');
      const responseCoverage = response.headers.get('x-flight-coverage');
      const authMode = _toLowerText(
        response.headers.get('x-opensky-auth-mode-used') || response.headers.get('x-opensky-auth')
      );
      const authReason = _toLowerText(response.headers.get('x-opensky-auth-reason'));

      if (response.status === 429) {
        console.warn('[Data:Flights] Rate limited, backing off to 30s');
        _backoff = true;
        _retryAt = nowMs + BACKOFF_INTERVAL;
        _lastError = authMode && authMode !== 'anon'
          ? 'OpenSky rate limited'
          : 'OpenSky rate limited (anonymous)';
        return;
      }

      if (response.status === 401 || response.status === 403) {
        console.warn(`[Data:Flights] OpenSky unavailable (${response.status}), backing off`);
        _backoff = true;
        _retryAt = nowMs + BACKOFF_INTERVAL;
        let detail = '';
        try {
          const body = await response.json();
          updateSignal.throwIfAborted();
          detail = typeof body?.error === 'string' ? body.error.trim() : '';
        } catch {
          detail = '';
        }
        _lastError = _deriveOpenSkyAuthError({
          detail,
          authMode,
          authReason,
        });
        return;
      }

      if (!response.ok) {
        console.warn(`[Data:Flights] API returned ${response.status}`);
        _backoff = true;
        _retryAt = nowMs + ERROR_BACKOFF_INTERVAL;
        let detail = '';
        try {
          const body = await response.json();
          updateSignal.throwIfAborted();
          detail = typeof body?.error === 'string' ? body.error.trim() : '';
        } catch {
          detail = '';
        }
        _lastError = detail || `OpenSky HTTP ${response.status}`;
        return;
      }

      const data = await response.json();
      updateSignal.throwIfAborted();
      if (!data || !Array.isArray(data.states)) {
        _backoff = true;
        _retryAt = nowMs + ERROR_BACKOFF_INTERVAL;
        _lastError = 'Malformed OpenSky response';
        return;
      }

      const usableStates = data.states.filter(_isUsableOpenSkyState);
      if (data.states.length > 0 && usableStates.length === 0) {
        _backoff = true;
        _retryAt = nowMs + ERROR_BACKOFF_INTERVAL;
        _lastError = 'Malformed OpenSky aircraft rows';
        return;
      }

      const sourceEpochMs = Number.isFinite(Number(data.time)) && Number(data.time) > 0
        ? Number(data.time) * 1000
        : null;
      const sourceAgeMs = sourceEpochMs == null ? 0 : Math.max(0, Date.now() - sourceEpochMs);
      const sourceStale = sourceAgeMs > SOURCE_STALE_MS;
      _backoff = sourceStale;
      _retryAt = 0;
      _lastError = sourceStale
        ? `Source snapshot ${Math.max(2, Math.round(sourceAgeMs / 60_000))} min old`
        : null;
      _lastSource = responseSource || 'OpenSky Network';
      _lastCoverage = responseCoverage || 'worldwide upstream snapshot';
      const currentIcaos = new Set();
      const acceptedSnapshotIcaos = new Set();
      const now = Cesium.JulianDate.now();

      const viewerCarto = (viewer || _viewer)?.camera?.positionCartographic || null;
      const viewerLatDeg = viewerCarto ? Cesium.Math.toDegrees(viewerCarto.latitude) : null;
      const viewerLonDeg = viewerCarto ? Cesium.Math.toDegrees(viewerCarto.longitude) : null;
      const floorWarmPoints = [];

      refreshMilitaryRegistryIfStale();

      for (const state of usableStates) {
        const [rawIcao24, callsign, origin_country, time_position, last_contact, lon, lat, baro_alt, on_ground, velocity, true_track, , , geo_alt] = state;
        const icao24 = _normalizeTrackedIcao(rawIcao24);
        const category = Number.isFinite(state[17]) ? state[17] : null;
        const vertical_rate = Number.isFinite(state[11]) ? state[11] : null;
        acceptedSnapshotIcaos.add(icao24);
        const onGround = on_ground === true;

        const isMil = isMilitaryIcao(icao24);
        if (isMil && _militaryLayerSuppresses(icao24)) {
          const dupe = _billboards.get(icao24);
          if (dupe) {
            _billboardCollection.remove(dupe);
            _billboards.delete(icao24);
            _releaseModel(icao24);
            _flightData.delete(icao24);
            _positionHistory.delete(icao24);
            _displayCourse.delete(icao24);
            _groundSnap.forget(icao24);
            _missingPolls.delete(icao24);
            _geoidNCache.delete(icao24);
          }
          continue;
        }

        currentIcaos.add(icao24);
        _missingPolls.delete(icao24);

        const prevMeta = _flightData.get(icao24);

        const alt = stickyNumber(baro_alt, prevMeta?.altitude, onGround ? 0 : 10000);

        let geoidN = _geoidNCache.get(icao24);
        if (geoidN === undefined && _geoidReady) {
          geoidN = geoidHeight(lat, lon);
          _geoidNCache.set(icao24, geoidN);
        }

        let surfaceM = null;
        if (onGround) {
          surfaceM = cachedGroundFloor(lat, lon);

          if (surfaceM == null && Number.isFinite(prevMeta?.rawLat) && Number.isFinite(prevMeta?.rawLon)) {
            surfaceM = cachedGroundFloor(prevMeta.rawLat, prevMeta.rawLon);
          }

          if (viewerLatDeg != null &&
              _approxDistanceKm(viewerLatDeg, viewerLonDeg, lat, lon) <= GROUND_FLOOR_CLAMP_RADIUS_KM) {
            floorWarmPoints.push({ lat, lon });
          }

          if (surfaceM == null) {
            surfaceM = geoidSurfaceLastResortM({
              geoAltM: geo_alt,
              baroAltM: baro_alt,
              priorRenderM: prevMeta?.renderAltitudeM,
              geoidN,
            });
          }
        }

        const geoAltitudeM = Number.isFinite(geo_alt) ? geo_alt : null;
        const pickedAltM = pickRenderAltitudeM({
          geoAltM: geoAltitudeM,
          baroAltM: Number.isFinite(baro_alt) ? baro_alt : null,
          onGround,
          surfaceM,
          geoidN,
        });

        let renderAltitudeM;
        if (pickedAltM != null) {
          renderAltitudeM = pickedAltM;
        } else if (Number.isFinite(prevMeta?.renderAltitudeM)) {
          renderAltitudeM = prevMeta.renderAltitudeM;
        } else {
          renderAltitudeM = alt;
        }

        if (!onGround && renderAltitudeM < GROUND_FLOOR_WARM_MAX_ALT_M &&
            (icao24 === _trackedIcao ||
              (viewerLatDeg != null &&
                _approxDistanceKm(viewerLatDeg, viewerLonDeg, lat, lon) <= GROUND_FLOOR_CLAMP_RADIUS_KM))) {
          renderAltitudeM = floorAltitudeM(renderAltitudeM, cachedGroundFloor(lat, lon));
          floorWarmPoints.push({ lat, lon });
        }

        const position = Cesium.Cartesian3.fromDegrees(lon, lat, renderAltitudeM);

        const groundFlipped = !!prevMeta && (prevMeta.onGround === true) !== onGround;

        if (groundFlipped) _groundSnap.forget(icao24);

        const cat = stickyNumber(category, prevMeta?.category, null);
        const meta = {
          callsign: stickyText(callsign, prevMeta?.callsign),
          altitude: alt,

          geoAltitudeM,
          renderAltitudeM,
          onGround,

          wasAirborne: prevMeta?.wasAirborne === true || !onGround,

          cullPosition: renderAltitudeM < 10 ? Cesium.Cartesian3.fromDegrees(lon, lat, 12) : null,
          velocity: stickyNumber(velocity, prevMeta?.velocity, 0),
          true_track: stickyNumber(true_track, prevMeta?.true_track, 0),
          category: cat,

          klass: classifyAircraft({ typeCode: prevMeta?.typeCode ?? null, category: cat }),
          turnRateDps: prevMeta?.turnRateDps || 0,
          verticalRate: stickyNumber(vertical_rate, prevMeta?.verticalRate, null),

          originCountry: stickyText(origin_country, prevMeta?.originCountry) || null,

          lastContactEpochMs: stickyNumber(
            Number.isFinite(last_contact) ? last_contact * 1000 : null,
            prevMeta?.lastContactEpochMs,
            null,
          ),

          typeCode: prevMeta?.typeCode ?? null,
          typeName: prevMeta?.typeName ?? null,
          registration: prevMeta?.registration ?? null,
          airline: prevMeta?.airline ?? null,
          route: prevMeta?.route ?? null,

          rawLat: lat,
          rawLon: lon,
        };
        _flightData.set(icao24, meta);

        const isTracked = icao24 === _trackedIcao;

        const fixEpochMs = Number.isFinite(time_position) && time_position > 0
          ? time_position * 1000
          : Date.now();
        const fixTime = Cesium.JulianDate.fromDate(new Date(fixEpochMs));
        if (!_positionHistory.has(icao24)) {
          _positionHistory.set(icao24, []);
        }
        const history = _positionHistory.get(icao24);
        const newest = history[history.length - 1];
        if (!newest || Cesium.JulianDate.greaterThan(fixTime, newest.time)) {

          history.push({
            time: fixTime,
            epochMs: fixEpochMs,
            position: position.clone(),
            velocity: meta.velocity,
            track: meta.true_track,
          });
          if (history.length > POSITION_HISTORY_LIMIT) {
            history.shift();
          }

          meta.turnRateDps = turnRateFromFixHistory(history);

          if (isTracked) _appendTrailFix(position.clone());
        } else {
          const modelOwnsGroundVisual = _modelOwnsVisual(icao24);
          if (!modelOwnsGroundVisual) {
            liftRepeatedGroundFix(newest, position, meta.onGround);
          }

          const kinematicsChanged = newest.velocity !== meta.velocity
            || newest.track !== meta.true_track;
          if (kinematicsChanged) {
            const synthetic = synthesizeForwardKinematicsFix(newest, {
              epochMs: Date.now(),
              velocity: meta.velocity,
              track: meta.true_track,
              turnRateDps: meta.turnRateDps,
            });
            if (synthetic) {
              history.push(synthetic);
              if (history.length > POSITION_HISTORY_LIMIT) history.shift();
              meta.turnRateDps = turnRateFromFixHistory(history);
              if (isTracked) _appendTrailFix(synthetic.position.clone());
            }
          }
        }

        if (_billboards.has(icao24)) {
          const bb = _billboards.get(icao24);

          if (!isTracked) {

            bb.color = _fleetBillboardColor(icao24).withAlpha(bb.color?.alpha ?? 1);
          }
          if (prevMeta?.klass !== meta.klass || groundFlipped || _cockpitContactMode) {
            _applyFleetBillboardPresentation(icao24, bb);
          }

          if (prevMeta?.klass !== meta.klass) _syncModelToClass(icao24);
        } else {
          const bb = _billboardCollection.add({
            position,
            image: aircraftIcon(_iconKind(icao24, meta.klass)),
            width: isTracked ? 24 : 20,
            height: isTracked ? 24 : 20,
            scale: _fleetBillboardScale(icao24, meta.klass),

            rotation: 0,
            alignedAxis: Cesium.Cartesian3.ZERO,
            color: isTracked ? Cesium.Color.CYAN : _fleetBillboardColor(icao24),
            sizeInMeters: false,
            scaleByDistance: _normalBillboardScaleByDistance(),

            disableDepthTestDistance: _groundDepthDistance(),
            id: icao24,
            show: !isTracked,
          });
          _billboards.set(icao24, bb);
          _applyFleetBillboardPresentation(icao24, bb);
        }

        if (isTracked && groundFlipped && !meta.onGround) _startTrail(icao24);

        if (isTracked && _trackedEntity) {
          _updateTrackedLabelModel(icao24);
        }
      }

      for (const [icao24, bb] of _billboards) {
        if (currentIcaos.has(icao24)) continue;
        const misses = (_missingPolls.get(icao24) || 0) + 1;
        const limit = _likelyLanded(icao24) ? LANDED_MISSING_POLL_LIMIT : MISSING_POLL_LIMIT;
        if (misses < limit) {
          _missingPolls.set(icao24, misses);
          if (icao24 === _trackedIcao && _trackedEntity) {

            _updateTrackedLabelModel(icao24);
          }
          continue;
        }
        _missingPolls.delete(icao24);

        if (icao24 === _trackedIcao) {
          _clearTracking(false, { evicted: true });
        }

        _billboardCollection.remove(bb);
        _billboards.delete(icao24);
        _releaseModel(icao24);
        _flightData.delete(icao24);
        _positionHistory.delete(icao24);
        _displayCourse.delete(icao24);
        _groundSnap.forget(icao24);
        _geoidNCache.delete(icao24);
        _displayFloorState.delete(icao24);
      }

      _lastCamPoseSig = '';

      _sweepAmbientEnrichment();

      _collectDisplayCorridorCells(floorWarmPoints, viewerLatDeg, viewerLonDeg);

      warmGroundFloor(floorWarmPoints);

      sampleMeshFloorCells(_viewer?.scene, floorWarmPoints, {
        excludeObjects: [..._billboards.values(), ..._models.values(), _trackedModel].filter(Boolean),
        viewerLat: viewerLatDeg,
        viewerLon: viewerLonDeg,
      });

      _refloorStaleGroundedContacts(currentIcaos);

      _count = _billboards.size;

      _lastUpdate = sourceEpochMs ?? Date.now();
      _lastTrackingRefreshOutcome = {
        epoch: trackingRefreshEpoch,
        status: 'accepted',
        ids: acceptedSnapshotIcaos,
        source: _lastSource,
        coverage: _lastCoverage,
      };
      console.log(`[Data:Flights] Updated: ${_count} aircraft`);
      _applyPendingTrackingRestore();

    } catch (e) {
      if (updateSignal.aborted || e?.name === 'AbortError') {
        throw new DOMException('Flights update aborted', 'AbortError');
      }
      console.warn('[Data:Flights] Fetch error:', e);
      _backoff = true;
      _retryAt = Date.now() + ERROR_BACKOFF_INTERVAL;
      _lastError = 'OpenSky network error';
    } finally {
      _activeUpdateControllers.delete(resourceController);
    }
  },

  destroy(viewer) {
    _abortActiveUpdates();
    releaseContinuousRender('flights');
    _clearTracking();
    _destroyTrail();
    _cancelPendingTrackingRestore();
    if (_clickHandler) {
      _clickHandler.destroy();
      _clickHandler = null;
    }
    if (_trackedEntityChangedRemove) {
      _trackedEntityChangedRemove();
      _trackedEntityChangedRemove = null;
    }
    if (_milActiveChangeUnsub) {
      _milActiveChangeUnsub();
      _milActiveChangeUnsub = null;
    }
    document.removeEventListener('keydown', _onKeyDown);
    if (_cockpitModeListener) {
      window.removeEventListener('gev:cockpit-mode-changed', _cockpitModeListener);
      _cockpitModeListener = null;
    }
    unregisterPickOwner('flights');
    if (_preRenderRemove) {
      _preRenderRemove();
      _preRenderRemove = null;
    }
    if (_trackedModelPreUpdateRemove) {
      _trackedModelPreUpdateRemove();
      _trackedModelPreUpdateRemove = null;
    }
    if (_moveEndRemove) {
      _moveEndRemove();
      _moveEndRemove = null;
    }
    _releaseModels();
    if (_billboardCollection) {
      viewer.scene.primitives.remove(_billboardCollection);
      _billboardCollection = null;
    }
    if (_modelCollection) {
      viewer.scene.primitives.remove(_modelCollection);
      _modelCollection = null;
    }
    _modelEpoch += 1;
    _modelPending.clear();
    _modelGen.clear();
    if (_preloadModel) { try { _preloadModel.destroy(); } catch {            } _preloadModel = null; }
    _planeModelLoaded = false;
    _billboards.clear();
    _detectionObjects.clear();
    _flightData.clear();
    _positionHistory.clear();
    _displayCourse.clear();
    _groundSnap.clear();
    _displayFloorState.clear();
    _enrichQueue.length = 0;
    _enrichSeen.clear();
    if (_enrichDripTimer) { clearTimeout(_enrichDripTimer); _enrichDripTimer = null; }
    _missingPolls.clear();
    _focusEvidenceIds.clear();
    _count = 0;
    _lastUpdate = null;
    _cockpitContactMode = false;
    _cockpitNearContacts = new Set();
    _cockpitSubjectId = null;
    _trackingRefreshEpoch += 1;
    _lastTrackingRefreshOutcome = {
      epoch: _trackingRefreshEpoch,
      status: 'destroyed',
      ids: new Set(),
      source: _lastSource,
      coverage: _lastCoverage,
    };
    _resetTrackedSelectionState();
    _viewer = null;
  },

  setParams(params = {}, { origin = 'programmatic' } = {}) {
    if (isExplicitLayerStateOrigin(origin)
        && !Object.hasOwn(params, 'selectedFlightsTrackingId')) {
      _cancelPendingTrackingRestore();
    }
    if (typeof params.models3d === 'boolean' && params.models3d !== _models3dEnabled) {
      _models3dEnabled = params.models3d;
      if (!_models3dEnabled) {
        _releaseModels();
        _syncTracked2dRotation();

        if (_billboardCollection) for (const [icao, bb] of _billboards) { if (icao !== _trackedIcao) bb.show = true; }
      }
    }
    if ((params.models3dMode === 'proximity' || params.models3dMode === 'all') && params.models3dMode !== _models3dMode) {

      _models3dMode = params.models3dMode;
      if (_cockpitContactMode) {
        _refreshCockpitNearContacts();
        _lastFleetTickMs = 0;
      }
    }
    if (typeof params.irBoost === 'boolean' && params.irBoost !== _irBoost) {
      _irBoost = params.irBoost;
      _reloadModelsForIrBoost();

      _refreshTr3bForStyle();
    }
    if (Object.hasOwn(params, 'selectedFlightsTrackingId')) {
      const requested = _normalizeTrackedIcao(params.selectedFlightsTrackingId);
      if (requested === _trackedIcao) {
        _pendingTrackingRestore = null;
      } else if (requested === null) {
        _cancelPendingTrackingRestore();
        if (_trackedIcao) _clearTracking(false, { origin });
      } else {
        const generation = ++_trackingIntentGeneration;
        _pendingTrackingRestore = { id: requested, generation, origin };
        if (_trackedIcao) _clearTracking(false, { origin });
        _applyPendingTrackingRestore();
      }
    }
    return true;
  },
  getParams() {
    return {
      models3d: _models3dEnabled,
      models3dMode: _models3dMode,
      irBoost: _irBoost,
      selectedFlightsTrackingId: _trackedIcao,
    };
  },

  refreshTr3b(icao24) { return _refreshTr3bContact(icao24); },

  getDetectableObjects(options = {}) {
    if (!_billboardCollection || !_billboardCollection.show) return [];

    const maxCount = Number.isFinite(options.maxCount)
      ? Math.max(1, Math.floor(options.maxCount))
      : _billboards.size;
    const seed = Number.isFinite(options.seed) ? Math.floor(options.seed) : 0;
    const stride = Math.max(1, Math.ceil(_billboards.size / maxCount));
    const start = seed % stride;

    const result = [];
    let idx = 0;
    for (const [icao24, bb] of _billboards) {
      const shouldTake = ((idx - start) % stride) === 0;
      idx++;
      if (!shouldTake) continue;
      if (_cockpitContactMode && icao24.toLowerCase() === _cockpitSubjectId) continue;
      const isTracked = icao24 === _trackedIcao;

      const model = _models.get(icao24);
      const modelOwnsVisual = _modelOwnsVisual(icao24);
      if (!isTracked && !bb.show && !modelOwnsVisual) continue;
      const info = _flightData.get(icao24);
      let object = _detectionObjects.get(icao24);
      if (!object) {
        object = { sourceId: icao24, type: 'AIR', _weldPos: new Cesium.Cartesian3() };
        _detectionObjects.set(icao24, object);
      }

      const spec = modelOwnsVisual ? _modelSpec(info?.klass) : null;
      const pos = isTracked
        ? (_trackedVisualCached() || bb.position)
        : (modelOwnsVisual
          ? modelVisualAnchor(
            model.modelMatrix,
            spec.visualCenterNative,
            Number.isFinite(model.computedScale) ? model.computedScale : spec.scale,
            object._weldPos || (object._weldPos = new Cesium.Cartesian3()),
          )
          : bb.position);
      if (!pos) continue;
      object.position = pos;
      object.skipLabel = isTracked;

      const id = _contactLabel(icao24, info);
      if (object.id !== id) object.id = id;
      const altitude = info?.altitude;
      if (object._altitude !== altitude) {
        object._altitude = altitude;
        object.metric = formatFlightLevel(altitude);
      }
      result.push(object);
      if (result.length >= maxCount) break;
    }
    if (_detectionObjects.size > _billboards.size + 512) {
      for (const icao24 of _detectionObjects.keys()) {
        if (!_billboards.has(icao24)) _detectionObjects.delete(icao24);
      }
    }
    return result;
  },

  findByQuery(query) {
    if (!_flightData || _flightData.size === 0) return null;
    const q = String(query || '').trim().toLowerCase();
    if (!q) return null;

    let best = null;
    for (const [icao24, info] of _flightData) {
      const candidate = {
        tier: rankContactMatch({
          query: q,
          hex: icao24,
          callsign: info?.callsign,
          registration: info?.registration,
        }),
        id: icao24,
      };
      if (!contactMatchWins(candidate, best)) continue;
      best = candidate;
      if (candidate.tier === CONTACT_MATCH_TIER.HEX_EXACT) break;
    }
    return best ? _describeFlight(best.id) : null;
  },

  getNearby(center, range, maxCount = 50, { includeHidden = false } = {}) {
    if (!center || !_billboardCollection || !_billboardCollection.show) return [];

    const limit = Number.isFinite(maxCount)
      ? Math.max(1, Math.floor(maxCount))
      : 50;
    const maxRange = Number.isFinite(range) && range > 0 ? range : Number.POSITIVE_INFINITY;

    const now = Cesium.JulianDate.now();
    const nearby = [];

    for (const [icao24, bb] of _billboards) {
      const isTracked = icao24 === _trackedIcao;

      if (!aircraftIncludedInNearby({
        isTracked,
        billboardShown: bb.show,
        modelRendering: _modelOwnsVisual(icao24),
        includeHidden,
      })) continue;

      const trackedPos = isTracked ? _trackedDisplayCached() : null;
      const pos = trackedPos || bb.position;
      if (!pos) continue;

      const distance = Cesium.Cartesian3.distance(center, pos);
      if (distance > maxRange) continue;

      const info = _flightData.get(icao24);
      const callsign = info?.callsign?.trim() || null;
      nearby.push({

        id: _contactLabel(icao24, info),
        icao24,
        callsign,
        position: pos,
        distance,

        aircraftClass: tr3bAircraftClass(icao24, String(info?.klass || '').trim().toLowerCase() || null),
        altitudeM: info?.altitude ?? null,
        velocityMps: info?.velocity ?? null,
        track: info?.true_track ?? null,
      });
    }

    nearby.sort((a, b) => a.distance - b.distance);
    return nearby.slice(0, limit);
  },

  hasContact(icao24) {
    if (!_billboardCollection || !_billboardCollection.show || _billboards.size === 0) return null;
    if (!icao24) return false;
    const id = String(icao24).trim();
    return _billboards.has(id) || _billboards.has(id.toLowerCase());
  },

  getAllPositions(maxCount = 500) {
    if (!_billboardCollection || _billboards.size === 0) return [];
    const limit = Number.isFinite(maxCount) ? Math.max(1, Math.floor(maxCount)) : 500;

    const result = [];
    for (const [icao24, bb] of _billboards) {
      const pos = bb.position;
      if (!pos) continue;
      const carto = Cesium.Cartographic.fromCartesian(pos, Cesium.Ellipsoid.WGS84, _scratchCarto);
      if (!carto) continue;
      const info = _flightData.get(icao24);
      result.push({
        id: icao24,
        label: _contactLabel(icao24, info),
        position: pos,
        latitude: Cesium.Math.toDegrees(carto.latitude),
        longitude: Cesium.Math.toDegrees(carto.longitude),
        altitudeM: carto.height,
        airline: info?.airline ?? null,
        typeName: info?.typeName ?? null,
        typeCode: info?.typeCode ?? null,
        registration: info?.registration ?? null,
        origin: info?.route && _routeIsPlausible(icao24, info.route) ? info.route.origin.code : null,
        destination: info?.route && _routeIsPlausible(icao24, info.route) ? info.route.destination.code : null,
      });
      if (result.length >= limit) break;
    }
    return result;
  },

  getAnalystRecords(maxCount = 2000) {
    if (!_billboardCollection || !_billboardCollection.show || _flightData.size === 0) return [];
    const limit = Number.isFinite(maxCount) ? Math.max(1, Math.floor(maxCount)) : 2000;
    const result = [];
    for (const [icao24, info] of _flightData) {
      const routeOk = !!info?.route && _routeIsPlausible(icao24, info.route);
      result.push(mapAnalystRecord(icao24, info, { military: isMilitaryIcao(icao24), routeOk }));
      if (result.length >= limit) break;
    }
    return result;
  },

  trackById(icao24, { origin = 'programmatic' } = {}) {
    if (!icao24) return false;
    let id = String(icao24).trim();
    if (!_billboards.has(id)) id = id.toLowerCase();
    if (!_billboards.has(id)) return false;
    if (_isExplicitTrackingOrigin(origin)) _cancelPendingTrackingRestore();
    if (_trackedIcao === id) return _publishTrackedSelection(id, origin);
    _trackFlight(id, { origin });
    return true;
  },

  async resolveTrackingRestoreTarget(icao24, { signal = null, origin = 'share-restore' } = {}) {
    if (signal?.aborted) return { status: 'cancelled', reason: String(signal.reason || 'aborted') };
    const id = _normalizeTrackedIcao(icao24);
    if (!id) return { status: 'missing', reason: 'invalid-target' };
    const outcome = _lastTrackingRefreshOutcome;
    if (outcome.status !== 'accepted') {
      return {
        status: 'source-unavailable',
        reason: 'OpenSky snapshot unavailable',
        refreshEpoch: outcome.epoch,
        source: outcome.source,
        coverage: outcome.coverage,
      };
    }
    if (!outcome.ids.has(id)) {
      return {
        status: 'missing',
        reason: 'target-absent-from-snapshot',
        refreshEpoch: outcome.epoch,
        source: outcome.source,
        coverage: outcome.coverage,
      };
    }
    if (signal?.aborted) return { status: 'cancelled', reason: String(signal.reason || 'aborted') };
    const followed = this.trackById(id, { origin });
    return followed
      ? {
          status: 'found',
          refreshEpoch: outcome.epoch,
          source: outcome.source,
          coverage: outcome.coverage,
        }
      : { status: 'source-unavailable', reason: 'target-not-renderable', refreshEpoch: outcome.epoch };
  },

  refocusTrackedById(icao24, { origin = 'programmatic' } = {}) {
    if (!icao24 || _cockpitContactMode || !_viewer || !_trackedEntity) return false;
    let id = String(icao24).trim();
    if (!_billboards.has(id)) id = id.toLowerCase();
    if (
      id !== _trackedIcao
      || !_viewer.entities?.contains?.(_trackedEntity)
      || _viewer.trackedEntity !== _trackedEntity
    ) return false;
    _trackedCameraFrameStop?.();
    _viewer.camera.cancelFlight();
    _viewer.trackedEntity = _trackedEntity;
    _trackedCameraFrameStop = applyTrackedCameraFrame(
      _viewer,
      _trackedEntity,
      _trackedEntity.viewFrom,
    ) || null;
    _publishTrackedSelection(id, origin);
    return true;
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
    if (!_trackedIcao) return null;
    const described = _describeFlight(_trackedIcao);
    if (!described) return null;
    const { position, ...rest } = described;
    return rest;
  },

  getTrackedSubject() {
    if (!_trackedIcao) return null;
    const described = _describeFlight(_trackedIcao);
    if (!described?.position) return null;
    return {
      layerId: 'flights',
      id: described.icao24,

      label: described.callsign
        || _toCleanText(described.registration)
        || described.icao24,
      position: Cesium.Cartesian3.clone(described.position),
    };
  },

  ...(FOCUS_EVIDENCE_DEV ? {
    __focusEvidence: Object.freeze({
      setAircraft: _setFocusEvidenceAircraft,
      moveAircraft: _moveFocusEvidenceAircraft,
      snapshot: _focusEvidenceSnapshot,
      setTuning({ focus = {}, horizon = {} } = {}) {
        return {
          focus: setFocusDeemphasisParams(focus),
          horizon: setAircraftRecessionParams(horizon),
        };
      },
      getTuning() {
        return {
          focus: { ...getFocusDeemphasisParams() },
          horizon: { ...getAircraftRecessionParams() },
        };
      },
      takeFrameClock(startMs = 1_000_000_000) {
        if (!_viewer || !Number.isFinite(startMs)) return { ok: false, nowMs: null };
        _viewer.useDefaultRenderLoop = false;
        setFocusEvidenceNowMs(startMs);
        _lastFleetTickMs = startMs - FLEET_DR_INTERVAL_MS;

        return new Promise((resolve) => setTimeout(() => {
          if (_viewer?._cesiumWidget) _viewer._cesiumWidget._renderLoopRunning = false;
          resolve({ ok: true, nowMs: startMs });
        }, 0));
      },
      advanceFrameClock(deltaMs = FLEET_DR_INTERVAL_MS) {
        return advanceFocusEvidenceNowMs(deltaMs);
      },
      releaseFrameClock() {
        setFocusEvidenceNowMs(null);
        if (_viewer) _viewer.useDefaultRenderLoop = true;
      },
    }),
  } : {}),

  getStats() {
    const retryInSec = _retryAt ? Math.max(0, Math.ceil((_retryAt - Date.now()) / 1000)) : 0;
    return {
      count: _count,
      lastUpdate: _lastUpdate,
      stale: _backoff,
      error: _lastError,
      status: _lastStatus,
      retryInSec,
      source: _lastSource,
      coverage: _lastCoverage,
    };
  },
};

function _onKeyDown(e) {
  if (e.key === 'Escape' && _trackedIcao) {
    _cancelPendingTrackingRestore();
    _clearTracking(false, { origin: 'user' });
  }
}

function _installClickHandler(viewer) {
  if (_clickHandler) return;

  if (!_trackedEntityChangedRemove) {
    _trackedEntityChangedRemove = viewer.trackedEntityChanged.addEventListener(() => {
      if (_trackedIcao && _viewer && _viewer.trackedEntity && _viewer.trackedEntity !== _trackedEntity) {
        _clearTracking(true, {
          origin: _viewer.trackedEntity?.gevSelectionOrigin || 'programmatic',
        });
      }
    });
  }

  _clickHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  bindTrackingClickGesture(_clickHandler, (click, gesture) => {

    if (!isTrackingSelectionGesture(gesture)) return;

    if (document.body.classList.contains('cockpit-mode')) return;
    const picked = viewer.scene.pick(click.position);

    if (picked) {

      if (picked.id === _trackedEntity) return;

      if (_trackedIcao) {
        const rawPick = typeof picked.id === 'string' ? picked.id : picked.primitive?.id;
        if (picked.primitive === _trackedModel || rawPick === _trackedIcao) return;
      }

      const billboard = picked.primitive;
      if (billboard && billboard.id && _billboards.has(billboard.id)) {
        _cancelPendingTrackingRestore();
        _trackFlight(billboard.id, { origin: 'user' });
        return;
      }

      if (picked.id && typeof picked.id === 'string' && _billboards.has(picked.id)) {
        _cancelPendingTrackingRestore();
        _trackFlight(picked.id, { origin: 'user' });
        return;
      }
    }

    if (picked) {
      const pickedId = resolvePickId(picked);
      if (pickedId && isOwnedByOtherLayer('flights', pickedId)) return;
    }

    if (!isTrackingClickGesture(gesture)) return;
    if (_trackedIcao) {
      _cancelPendingTrackingRestore();
      _clearTracking(false, { origin: 'user' });
    }
  });

  document.addEventListener('keydown', _onKeyDown);
}

export default flightsLayer;
