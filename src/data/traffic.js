import * as Cesium from 'cesium';
import { deriveFetchCenter, clampBoundsAroundCenter } from './trafficBounds.js';
import { fetchFlowForBounds, getFlowSessionStats, resetFlowTileCache } from './flowTiles.js';
import { matchFlowToRoads } from './flowMatch.js';
import { flowBucket, flowSpeedScale, flowDensityMult } from './trafficFlowStyle.js';
import {
  trafficStyleProfile,
  presetDotRgba,
  presetSizeDelta,
  presetDotOutline,
  trafficBucketTier,
} from './trafficPresetStyle.js';
import { queuePlatoons, locateAlongRoad } from './trafficQueue.js';
import { registerDynamicCredit, TOMTOM_CREDIT } from './dataCredits.js';
import { holdContinuousRender, releaseContinuousRender } from '../renderGovernor.js';

const OVERPASS_URL = '/api/overpass';

const ACTIVATION_ALTITUDE = 8000;

const FAST_FETCH_ALTITUDE = 4500;

const FETCH_DEBOUNCE = 320;

const DOT_HEIGHT_OFFSET = 3.0;

const OVERLAP_THRESHOLD = 0.6;

const MAX_DOTS = 6000;

const MAX_WAYPOINTS_PER_ROAD = 80;

const MIN_CENTER_SHIFT_KM = 0.35;

const MAX_LOOKAT_PULL_KM = 12;

const TRAFFIC_TIMING_ENABLED = import.meta.env?.DEV
  && typeof window !== 'undefined'
  && new URLSearchParams(window.location.search).get('trafficDebug') === '1';

const SPEED_MPS = {
  motorway:     25,
  trunk:        20,
  primary:      14,
  secondary:    11,
  tertiary:     8,
  residential:  5,
  unclassified: 5,
};

const DENSITY_MULT = {
  motorway: 3.0, trunk: 2.5, primary: 2.0, secondary: 1.5,
  tertiary: 1.0, residential: 0.5, unclassified: 0.4,
};

const SIZE_BY_TYPE = {
  motorway: 6, trunk: 6, primary: 5, secondary: 5,
  tertiary: 4, residential: 4, unclassified: 4,
};

const FLOW_BUCKET_COLORS = {
  free: Cesium.Color.fromCssColorString('#2ecc71').withAlpha(0.9),
  slow: Cesium.Color.fromCssColorString('#f0b23e').withAlpha(0.9),
  jam: Cesium.Color.fromCssColorString('#e05252').withAlpha(0.9),
};

const HEAT_LINE_CAP = 400;

const HEAT_LINE_JAM_WIDTH = 9;

const HEAT_LINE_SLOW_WIDTH = 4;

const HEAT_JAM_BASE_ALPHA = 0.55;

const HEAT_JAM_PULSE_ALPHA = 0.2;

const HEAT_JAM_COLOR = Cesium.Color.fromCssColorString('#e05252');

const HEAT_SLOW_COLOR = Cesium.Color.fromCssColorString('#f0b23e').withAlpha(0.2);

const JAM_DOT_DEPTH_PUNCH = 15000;

const JAM_DOT_FAR_SCALE = 0.55;

const CREEP_BURST = 2.2;

const CREEP_MOVE_MS = [1200, 3000];

const CREEP_STOP_MS = [1500, 5000];

let _viewer = null;

let _pointCollection = null;

let _dots = [];

let _roads = [];

let _enabled = false;

let _preRenderRemover = null;

let _cameraRemover = null;

let _fetchTimeout = null;

let _lastBounds = null;

let _fetching = false;

let _count = 0;

let _lastUpdate = null;

let _loadGeneration = 0;

let _activeFetchAbort = null;

let _densityScale = 1.0;

let _speedScale = 1.0;

let _lastViewCenter = null;

let _prevPercentageChanged = null;

let _liveMode = false;

let _flowError = null;

let _flowStatusUnavailable = false;

let _flowPending = 0;

let _bucketCounts = { free: 0, slow: 0, jam: 0, sim: 0 };

let _closedRoads = 0;

let _uncoveredMode = 'sim';

let _jamViz = 'density';

let _heatJamPrim = null;

let _heatSlowPrim = null;

let _heatLineCount = 0;

let _heatSupported = null;

let _lastRenderAltitude = 0;

let _stylePreset = 'normal';

let _presetDots = 'on';

let _styleListenerBound = false;

let _activeBucketColors = { ...FLOW_BUCKET_COLORS };

const STYLED_MIN_BASE_PX = 5;

function presetProfileActive() {
  return _presetDots === 'on' && trafficStyleProfile(_stylePreset) !== 'normal';
}

function activeSizeDelta(bucket) {
  return _presetDots === 'on' ? presetSizeDelta(_stylePreset, bucket) : 0;
}

function baseDotSize(roadType, bucket) {
  const base = SIZE_BY_TYPE[roadType] || 4;
  return (bucket && presetProfileActive()) ? Math.max(base, STYLED_MIN_BASE_PX) : base;
}

function refreshBucketColors() {
  for (const bucket of ['free', 'slow', 'jam']) {
    const rgba = _presetDots === 'on' ? presetDotRgba(_stylePreset, bucket) : null;
    _activeBucketColors[bucket] = rgba
      ? new Cesium.Color(rgba[0] / 255, rgba[1] / 255, rgba[2] / 255, rgba[3])
      : FLOW_BUCKET_COLORS[bucket];
  }
}

function applyOutline(point, bucket) {
  const spec = _presetDots === 'on' ? presetDotOutline(_stylePreset, bucket) : null;
  if (spec) {
    point.outlineColor = new Cesium.Color(
      spec.rgba[0] / 255, spec.rgba[1] / 255, spec.rgba[2] / 255, spec.rgba[3],
    );
    point.outlineWidth = spec.width;
  } else {
    point.outlineWidth = 0;
  }
}

function restyleDotsInPlace() {
  refreshBucketColors();
  if (!_dots.length && !_heatLineCount) return;
  for (const dot of _dots) {
    const bucket = dot.bucket;
    if (!bucket) continue;
    dot.point.color = _activeBucketColors[bucket];
    dot.point.pixelSize = baseDotSize(dot.road?.type, bucket)
      + (bucket === 'jam' ? 1 : 0)
      + activeSizeDelta(bucket);
    applyOutline(dot.point, bucket);
  }
  rebuildHeatLines(visibleRoadsForAltitude(_roads, _lastRenderAltitude));
}

function setStylePreset(name) {
  const next = (typeof name === 'string' && name) ? name : 'normal';
  if (next === _stylePreset) return;
  _stylePreset = next;
  restyleDotsInPlace();
}

const jamDensityOn = () => _jamViz === 'density' || _jamViz === 'both';

const heatlineOn = () => _jamViz === 'heatline' || _jamViz === 'both';

let _fadeScaleFar = 8000;
let _fadeTransFar = 10000;

let _flowStatusPromise = null;

let _enableKickTimer = null;

let _flowCoveragePct = 0;

let _trafficTimingMoveEndRemover = null;

let _trafficTimingPostRenderRemovers = null;

let _trafficTimingCurrentAnchor = null;

let _trafficTimingSequence = 0;

let _trafficTimingTracesCreated = 0;

let _trafficTimingDroppedTraces = 0;

export function getTrafficTimingDiagnostics() {
  return {
    enabled: Boolean(TRAFFIC_TIMING_ENABLED),
    marksInstalled: _trafficTimingMoveEndRemover ? 1 : 0,
    traceObjectsCreated: _trafficTimingTracesCreated,
    uncorrelatedTracesDropped: _trafficTimingDroppedTraces,
  };
}

const _tileCache = new Map();

const TILE_CACHE_MAX_ENTRIES = 64;

const _scratchLerp = new Cesium.Cartesian3();

function buildOverpassQuery(south, west, north, east, { majorOnly = false, timeoutSec = 25 } = {}) {

  const regex = majorOnly
    ? '^(motorway|trunk|primary|secondary)$'
    : '^(motorway|trunk|primary|secondary|tertiary|residential|unclassified)$';
  return `[out:json][timeout:${timeoutSec}];(way["highway"~"${regex}"](${south},${west},${north},${east}););out geom qt;`;
}

async function fetchRoads(
  south,
  west,
  north,
  east,
  { majorOnly = false, timeoutSec = 25, signal } = {},
  trace = null,
) {
  const query = buildOverpassQuery(south, west, north, east, { majorOnly, timeoutSec });
  const state = TRAFFIC_TIMING_ENABLED && trace
    ? trafficTimingPass(trace, majorOnly ? 'major' : 'full', 'proxy')
    : null;
  if (state) trace.currentPass = state.pass;
  const fetchStart = state ? trafficTimingMark(state, 'fetch-start') : null;
  if (state) {
    trafficTimingMeasure(
      'last-camera-change-to-fetch-start', state, trace.cameraChangeMark, fetchStart,
    );
  }
  const response = await fetch(OVERPASS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `data=${encodeURIComponent(query)}`,
    signal,
  });

  if (!response.ok) {
    throw new Error(`Overpass API returned ${response.status}`);
  }

  if (!state) return response.json();

  if (state) {
    state.proxyCache = response.headers.get('x-overpass-cache');
    state.proxyUpstream = response.headers.get('x-overpass-upstream');
  }
  const responseStart = state ? trafficTimingMark(state, 'response-json-start', {
    responseStatus: response.status,
  }) : null;
  if (state) {
    trafficTimingMeasure('fetch-to-response', state, fetchStart, responseStart, {
      responseStatus: response.status,
    });
  }
  const data = await response.json();
  if (state) {
    const responseEnd = trafficTimingMark(state, 'response-json-end', {
      responseStatus: response.status,
    });
    trafficTimingMeasure('response-json', state, responseStart, responseEnd, {
      responseStatus: response.status,
    });
  }
  return data;
}

function parseRoads(overpassData) {
  if (!overpassData || !overpassData.elements) return [];

  const roads = [];
  for (const el of overpassData.elements) {
    if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue;

    const rawCoords = el.geometry.map(g => [g.lon, g.lat]);

    const simplifyStep = rawCoords.length > MAX_WAYPOINTS_PER_ROAD
      ? Math.ceil(rawCoords.length / MAX_WAYPOINTS_PER_ROAD)
      : 1;
    const coords = [];
    for (let i = 0; i < rawCoords.length; i += simplifyStep) {
      coords.push(rawCoords[i]);
    }

    const last = rawCoords[rawCoords.length - 1];
    const tail = coords[coords.length - 1];
    if (!tail || tail[0] !== last[0] || tail[1] !== last[1]) {
      coords.push(last);
    }

    if (coords.length < 2) continue;

    const type = el.tags?.highway || 'unclassified';

    const onewayTag = el.tags?.oneway;
    const oneway = (onewayTag === 'yes' || onewayTag === '1' || onewayTag === 'true' || el.tags?.junction === 'roundabout')
      ? 1
      : (onewayTag === '-1' ? -1 : 0);

    let baseHeight = 0;
    const firstCoord = coords[0];
    if (_viewer?.scene?.sampleHeightSupported && firstCoord) {
      const carto = Cesium.Cartographic.fromDegrees(firstCoord[0], firstCoord[1]);
      const sampled = _viewer.scene.sampleHeight(carto);
      if (Number.isFinite(sampled)) baseHeight = sampled;
    }

    const waypoints = coords.map(([lng, lat]) => {
      const h = baseHeight + DOT_HEIGHT_OFFSET;
      return Cesium.Cartesian3.fromDegrees(lng, lat, h);
    });

    const segmentDist = [];
    for (let i = 0; i < waypoints.length - 1; i++) {
      segmentDist.push(Cesium.Cartesian3.distance(waypoints[i], waypoints[i + 1]));
    }

    roads.push({ coords, type, oneway, waypoints, segmentDist });
  }

  return roads;
}

function estimateRoadLengthDeg(coords) {
  let len = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const dx = coords[i + 1][0] - coords[i][0];
    const dy = coords[i + 1][1] - coords[i][1];
    len += Math.sqrt(dx * dx + dy * dy);
  }

  return len * 111000;
}

function computeDotCount(road, altitude) {

  const flow = _liveMode ? road.flow : null;
  if (flow?.closure) return 0;

  if (_liveMode && !flow && _uncoveredMode === 'hide') return 0;

  const lengthM = estimateRoadLengthDeg(road.coords);

  let spacing;
  if (altitude < 1000)      spacing = 30;
  else if (altitude < 3000) spacing = 80;
  else if (altitude < 5000) spacing = 150;
  else                      spacing = 250;

  const mult = (DENSITY_MULT[road.type] || 1)
    * _densityScale
    * (flow ? flowDensityMult(flow.level, { jamBoost: jamDensityOn() }) : 1);
  return Math.max(1, Math.floor((lengthM / spacing) * mult));
}

function allocateRoadDotBudgets(roads, altitude, dotCap) {
  const planned = roads.map((road) => computeDotCount(road, altitude));
  const budgets = new Array(roads.length).fill(0);
  let remaining = Math.max(0, dotCap);

  const firstPassOrder = planned
    .map((count, index) => ({ count, index }))
    .sort((a, b) => b.count - a.count);

  for (const entry of firstPassOrder) {
    if (remaining <= 0) break;
    if (entry.count <= 0) continue;
    budgets[entry.index] = 1;
    remaining -= 1;
  }

  if (remaining <= 0) return budgets;

  let totalRemainder = 0;
  for (let i = 0; i < planned.length; i++) {
    totalRemainder += Math.max(0, planned[i] - budgets[i]);
  }
  if (totalRemainder <= 0) return budgets;

  const residuals = [];
  let assigned = 0;
  for (let i = 0; i < planned.length; i++) {
    const cap = Math.max(0, planned[i] - budgets[i]);
    if (cap <= 0) continue;
    const ideal = (cap / totalRemainder) * remaining;
    const add = Math.min(cap, Math.floor(ideal));
    budgets[i] += add;
    assigned += add;
    residuals.push({ index: i, residual: ideal - add });
  }

  let leftover = remaining - assigned;
  if (leftover > 0 && residuals.length > 0) {
    residuals.sort((a, b) => b.residual - a.residual);
    let cursor = 0;
    while (leftover > 0 && residuals.length > 0) {
      const idx = residuals[cursor % residuals.length].index;
      if (budgets[idx] < planned[idx]) {
        budgets[idx] += 1;
        leftover -= 1;
      }
      cursor += 1;

      if (cursor > residuals.length * 3 && leftover > 0) break;
    }
  }

  return budgets;
}

function spawnDotsForRoad(road, altitude, budgetCount = null) {

  const flow = _liveMode ? road.flow : null;
  if (flow?.closure) return;
  if (_liveMode && !flow && _uncoveredMode === 'hide') return;

  const count = Number.isFinite(budgetCount)
    ? Math.max(0, Math.floor(budgetCount))
    : computeDotCount(road, altitude);
  const numSegments = road.waypoints.length - 1;
  if (numSegments < 1 || count <= 0) return;

  const baseMps = SPEED_MPS[road.type] || 5;
  const bucket = flow ? flowBucket(flow.level) : null;

  const pixelSize = baseDotSize(road.type, bucket)
    + (bucket === 'jam' ? 1 : 0)
    + activeSizeDelta(bucket);
  const flowColor = bucket ? _activeBucketColors[bucket] : null;

  const outlineSpec = (bucket && _presetDots === 'on') ? presetDotOutline(_stylePreset, bucket) : null;
  const outlineColor = outlineSpec
    ? new Cesium.Color(outlineSpec.rgba[0] / 255, outlineSpec.rgba[1] / 255, outlineSpec.rgba[2] / 255, outlineSpec.rgba[3])
    : null;
  const flowSpeed = flow ? flowSpeedScale(flow.level) : 1;
  const now = Date.now();

  let placements = null;
  if (bucket === 'jam' && jamDensityOn()) {
    let totalLen = 0;
    for (const d of road.segmentDist) totalLen += d;
    const platoons = queuePlatoons(totalLen, count);
    if (platoons.length) {
      placements = [];
      for (let p = 0; p < platoons.length; p++) {
        const dir = road.oneway ? road.oneway : ((p % 2 === 0) ? 1 : -1);
        for (const s of platoons[p]) {
          const { segIdx, t } = locateAlongRoad(road.segmentDist, s);
          placements.push({ segIdx, t, direction: dir });
        }
      }
    }
  }

  for (let i = 0; i < count; i++) {
    if (_dots.length >= MAX_DOTS) return;

    const segIdx = placements ? placements[i].segIdx : Math.floor(Math.random() * numSegments);
    const t = placements ? placements[i].t : Math.random();

    const noisedMps = baseMps * _speedScale * (0.7 + Math.random() * 0.6);
    const mps = noisedMps * flowSpeed;

    const direction = placements
      ? placements[i].direction
      : (road.oneway ? road.oneway : ((i % 2 === 0) ? 1 : -1));

    Cesium.Cartesian3.lerp(road.waypoints[segIdx], road.waypoints[segIdx + 1], t, _scratchLerp);

    const jamProminent = bucket === 'jam' && jamDensityOn();
    const point = _pointCollection.add({
      position: Cesium.Cartesian3.clone(_scratchLerp),
      pixelSize,

      color: flowColor || Cesium.Color.WHITE.withAlpha(0.85),
      scaleByDistance: new Cesium.NearFarScalar(100, 1.5, _fadeScaleFar, jamProminent ? JAM_DOT_FAR_SCALE : 0.3),
      translucencyByDistance: new Cesium.NearFarScalar(100, 1.0, _fadeTransFar, 0.0),

      disableDepthTestDistance: jamProminent ? JAM_DOT_DEPTH_PUNCH : 2000,

      ...(outlineSpec ? { outlineColor, outlineWidth: outlineSpec.width } : {}),
    });
    _bucketCounts[bucket || 'sim'] += 1;

    _dots.push({
      point,
      road,
      bucket,
      waypoints: road.waypoints,
      segmentDist: road.segmentDist,
      numSegments,
      segIdx,
      t,
      mps,
      baseMps: noisedMps,
      direction,
      stoppedUntil: 0,

      creep: (bucket === 'jam' && jamDensityOn())
        ? { moving: Math.random() < 0.4, until: now + Math.random() * 2000 }
        : null,
    });
  }
}

let _lastAnimTime = 0;

let _animFrame = 0;

function animate() {
  const now = Date.now();

  const dt = _lastAnimTime ? Math.min((now - _lastAnimTime) / 1000, 0.1) : 0.016;
  _lastAnimTime = now;

  for (let i = 0; i < _dots.length; i++) {
    const dot = _dots[i];

    if (now < dot.stoppedUntil) continue;

    let burst = 1;
    if (dot.creep) {
      if (now >= dot.creep.until) {
        dot.creep.moving = !dot.creep.moving;
        const [lo, hi] = dot.creep.moving ? CREEP_MOVE_MS : CREEP_STOP_MS;
        dot.creep.until = now + lo + Math.random() * (hi - lo);
      }
      if (!dot.creep.moving) continue;
      burst = CREEP_BURST;
    }

    const segLen = dot.segmentDist[dot.segIdx] || 1;
    const tDelta = (dot.mps * burst * dt) / segLen;

    dot.t += tDelta * dot.direction;

    if (dot.t >= 1.0) {
      dot.t -= 1.0;
      dot.segIdx++;
      if (dot.segIdx >= dot.numSegments) {

        dot.segIdx = 0;
        dot.t = Math.random() * 0.3;
      }
      maybeStopLight(dot, now);
    } else if (dot.t <= 0.0) {

      dot.t += 1.0;
      dot.segIdx--;
      if (dot.segIdx < 0) {

        dot.segIdx = dot.numSegments - 1;
        dot.t = 1.0 - Math.random() * 0.3;
      }
      maybeStopLight(dot, now);
    }

    const a = dot.waypoints[dot.segIdx];
    const b = dot.waypoints[dot.segIdx + 1];
    Cesium.Cartesian3.lerp(a, b, dot.t, _scratchLerp);
    dot.point.position = _scratchLerp;
  }

  if (_heatJamPrim?.appearance) {
    _heatJamPrim.appearance.material.uniforms.color.alpha =
      HEAT_JAM_BASE_ALPHA + HEAT_JAM_PULSE_ALPHA * Math.sin(now / 260);
  }

  _animFrame++;
}

function maybeStopLight(dot, now) {
  const nearEnd = dot.segIdx <= 1 || dot.segIdx >= dot.numSegments - 2;
  if (nearEnd && Math.random() < 0.008) {

    dot.stoppedUntil = now + 2000 + Math.random() * 4000;
  }
}

function getCameraAltitude() {
  const carto = _viewer.camera.positionCartographic;
  return carto ? carto.height : Infinity;
}

function getViewBounds() {
  const rect = _viewer.camera.computeViewRectangle();
  if (!rect) return null;
  return {
    south: Cesium.Math.toDegrees(rect.south),
    west: Cesium.Math.toDegrees(rect.west),
    north: Cesium.Math.toDegrees(rect.north),
    east: Cesium.Math.toDegrees(rect.east),
  };
}

function getFetchCenter() {
  const carto = _viewer.camera.positionCartographic;
  if (!carto) return null;
  const nadirLat = Cesium.Math.toDegrees(carto.latitude);
  const nadirLon = Cesium.Math.toDegrees(carto.longitude);

  let hitLat;
  let hitLon;
  const canvas = _viewer.scene.canvas;
  const width = canvas.clientWidth || canvas.width;
  const height = canvas.clientHeight || canvas.height;
  if (width > 0 && height > 0) {
    const hit = _viewer.camera.pickEllipsoid(
      new Cesium.Cartesian2(width / 2, height / 2),
      Cesium.Ellipsoid.WGS84
    );
    if (hit) {
      const hitCarto = Cesium.Cartographic.fromCartesian(hit);
      hitLat = Cesium.Math.toDegrees(hitCarto.latitude);
      hitLon = Cesium.Math.toDegrees(hitCarto.longitude);
    }
  }

  return deriveFetchCenter({
    nadirLat, nadirLon, hitLat, hitLon, maxPullKm: MAX_LOOKAT_PULL_KM,
  });
}

function getBoundsCenter(bounds) {
  return {
    lat: (bounds.south + bounds.north) / 2,
    lon: (bounds.west + bounds.east) / 2,
  };
}

function distanceKm(a, b) {
  const dLat = (a.lat - b.lat) * 111;
  const avgLat = ((a.lat + b.lat) / 2) * (Math.PI / 180);
  const dLon = (a.lon - b.lon) * 111 * Math.cos(avgLat);
  return Math.sqrt((dLat * dLat) + (dLon * dLon));
}

function boundsOverlap(a, b, threshold) {

  const overlapS = Math.max(a.south, b.south);
  const overlapN = Math.min(a.north, b.north);
  const overlapW = Math.max(a.west, b.west);
  const overlapE = Math.min(a.east, b.east);

  if (overlapN <= overlapS || overlapE <= overlapW) return false;

  const overlapArea = (overlapN - overlapS) * (overlapE - overlapW);
  const aArea = (a.north - a.south) * (a.east - a.west);

  return aArea > 0 && (overlapArea / aArea) >= threshold;
}

function clampBounds(bounds) {
  return clampBoundsAroundCenter(bounds, getBoundsCenter(bounds));
}

function onCameraChanged() {
  if (!_enabled) return;

  const alt = getCameraAltitude();

  if (alt > ACTIVATION_ALTITUDE) {
    clearDots();
    _lastBounds = null;
    _lastViewCenter = null;
    return;
  }

  const bounds = getViewBounds();
  if (!bounds) return;

  const fetchCenter = getFetchCenter();
  const clamped = fetchCenter
    ? clampBoundsAroundCenter(bounds, fetchCenter)
    : clampBounds(bounds);
  const center = getBoundsCenter(clamped);

  if (
    _lastBounds
    && _lastViewCenter
    && boundsOverlap(clamped, _lastBounds, OVERLAP_THRESHOLD)
    && distanceKm(center, _lastViewCenter) < MIN_CENTER_SHIFT_KM
  ) {
    return;
  }

  const interactionAnchor = TRAFFIC_TIMING_ENABLED ? markTrafficTimingCameraChange() : null;
  clearTimeout(_fetchTimeout);
  _fetchTimeout = setTimeout(
    () => _loadRoadsForBounds(clamped, alt, interactionAnchor),
    FETCH_DEBOUNCE,
  );
}

function cancelActiveFetch() {
  if (_activeFetchAbort) {
    _activeFetchAbort.abort();
    _activeFetchAbort = null;
  }
}

export function deriveTrafficFlowError(error) {
  if (!error || error.name === 'AbortError') return null;
  const message = String(error.message || error);
  const status = Number(message.match(/HTTP (\d{3})/)?.[1]);
  if (status === 503) return 'TomTom key unavailable';
  if (status === 429) return 'TomTom daily budget reached';
  if (status === 502 || status === 504) return 'TomTom upstream unreachable';
  if (Number.isFinite(status)) return `TomTom flow error (HTTP ${status})`;
  return 'TomTom flow unavailable';
}

export function trafficFeedPresentation({
  liveMode = false,
  fetching = false,
  flowError = null,
  coveragePct = 0,
  statusUnavailable = false,
} = {}) {

  const mode = liveMode ? 'live' : 'sim';
  if (liveMode && flowError) {

    const degraded = `SIMULATED — ${flowError}`;
    return { mode, error: degraded, loadingLabel: degraded };
  }
  if (liveMode) {
    return {
      mode,
      error: null,
      loadingLabel: fetching
        ? 'syncing LIVE traffic flow'
        : `LIVE · TomTom flow · ${coveragePct}% cov`,
    };
  }

  return {
    mode,
    error: null,
    loadingLabel: statusUnavailable
      ? 'SIMULATED — traffic service unreachable'
      : 'SIMULATED — add TomTom key for live',
  };
}

function ensureFlowStatus() {
  if (!_flowStatusPromise) {
    _flowStatusPromise = fetch('/api/tomtom/status')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((status) => {
        _liveMode = Boolean(status?.hasKey);
        _flowStatusUnavailable = false;
        if (_liveMode) {
          console.log('[Data:Traffic] TomTom key present — live flow mode');
          registerDynamicCredit(_viewer, TOMTOM_CREDIT);
        }
      })
      .catch((e) => {

        _liveMode = false;
        _flowStatusUnavailable = true;
        console.warn('[Data:Traffic] TomTom status unreachable — simulated traffic:', e?.message || e);
      });
  }
  return _flowStatusPromise;
}

async function applyFlowToRoads(roads, clamped, generation) {

  _flowPending += 1;
  try {
    if (!_flowStatusPromise) return;
    await _flowStatusPromise;
    if (!_liveMode || !_enabled) return;
    if (generation !== _loadGeneration) return;
    if (!Array.isArray(roads) || roads.length === 0) return;
    try {

      if (!_activeFetchAbort) _activeFetchAbort = new AbortController();
      const segments = await fetchFlowForBounds(clamped, { signal: _activeFetchAbort.signal });
      if (generation !== _loadGeneration) return;
      const { matches, matchedCount, candidateCount } = matchFlowToRoads(roads, segments);
      for (let i = 0; i < roads.length; i++) {
        roads[i].flow = matches[i];
      }
      _flowCoveragePct = candidateCount > 0
        ? Math.round((matchedCount / candidateCount) * 100)
        : 0;
      _flowError = null;
    } catch (e) {
      if (e?.name === 'AbortError') return;

      if (generation !== _loadGeneration || !_enabled) return;

      _flowError = deriveTrafficFlowError(e);
      _flowCoveragePct = 0;
      console.warn('[Data:Traffic] Flow fetch failed (sim colors remain):', e?.message || e);
    }
  } finally {
    _flowPending -= 1;
  }
}

const FLOW_RENDER_RACE_MS = 250;

async function applyFlowThenRender(roads, clamped, generation, altitude, label, trace = null) {
  const state = TRAFFIC_TIMING_ENABLED && trace
    ? trafficTimingRenderState(trace, label)
    : null;
  const flowRaceStart = state ? trafficTimingMark(state, 'flow-render-race-start', {
    deadlineMs: FLOW_RENDER_RACE_MS,
  }) : null;
  const flowJob = applyFlowToRoads(roads, clamped, generation);
  const outcome = await Promise.race([
    flowJob.then(() => 'flow'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), FLOW_RENDER_RACE_MS)),
  ]);
  if (state) {
    const flowRaceEnd = trafficTimingMark(state, 'flow-render-race-end', {
      deadlineMs: FLOW_RENDER_RACE_MS,
      outcome,
    });
    trafficTimingMeasure('flow-render-race', state, flowRaceStart, flowRaceEnd, {
      deadlineMs: FLOW_RENDER_RACE_MS,
      outcome,
    });
  }
  if (generation !== _loadGeneration) return false;
  renderRoadsForAltitude(roads, altitude, label, trace);
  if (outcome === 'timeout') {
    flowJob.then(() => {
      if (generation !== _loadGeneration) return;
      recolorDotsInPlace(label);
    }).catch(() => {                                                 });
  }
  return true;
}

function recolorDotsInPlace(label) {
  if (!_liveMode || !_dots.length) return;
  _bucketCounts = { free: 0, slow: 0, jam: 0, sim: 0 };
  let closedDots = 0;
  const now = Date.now();
  for (const dot of _dots) {
    const flow = dot.road ? dot.road.flow : null;
    if (flow?.closure) {
      dot.point.show = false;
      closedDots += 1;
      continue;
    }
    const bucket = flow ? flowBucket(flow.level) : null;
    dot.bucket = bucket;
    dot.point.color = bucket ? _activeBucketColors[bucket] : Cesium.Color.WHITE.withAlpha(0.85);
    if (bucket === 'jam') {
      dot.point.pixelSize = baseDotSize(dot.road?.type, bucket) + 1 + activeSizeDelta('jam');
    } else if (bucket && presetProfileActive()) {

      dot.point.pixelSize = baseDotSize(dot.road?.type, bucket) + activeSizeDelta(bucket);
    }

    if (presetProfileActive()) applyOutline(dot.point, bucket);
    dot.mps = dot.baseMps * (flow ? flowSpeedScale(flow.level) : 1);

    if (bucket === 'jam' && jamDensityOn()) {
      if (!dot.creep) dot.creep = { moving: Math.random() < 0.4, until: now + Math.random() * 2000 };
      dot.point.scaleByDistance = new Cesium.NearFarScalar(100, 1.5, _fadeScaleFar, JAM_DOT_FAR_SCALE);
      dot.point.disableDepthTestDistance = JAM_DOT_DEPTH_PUNCH;
    } else {
      dot.creep = null;
    }
    _bucketCounts[bucket || 'sim'] += 1;
  }
  _closedRoads = _roads.reduce((n, r) => n + (r.flow?.closure ? 1 : 0), 0);
  rebuildHeatLines(visibleRoadsForAltitude(_roads, _lastRenderAltitude));
  console.log(`[Data:Traffic] Flow recolor (${label}): ${_dots.length} dots, closedDots=${closedDots}`);
}

function visibleRoadsForAltitude(roads, altitude) {
  return altitude > 5000
    ? roads.filter(r => r.type === 'motorway' || r.type === 'trunk' || r.type === 'primary')
    : roads;
}

function removeHeatLines() {
  if (_heatJamPrim) {
    _viewer?.scene.groundPrimitives.remove(_heatJamPrim);
    _heatJamPrim = null;
  }
  if (_heatSlowPrim) {
    _viewer?.scene.groundPrimitives.remove(_heatSlowPrim);
    _heatSlowPrim = null;
  }
  _heatLineCount = 0;
}

function rebuildHeatLines(roads) {
  removeHeatLines();
  if (!_viewer || !_liveMode || !heatlineOn()) return;
  if (_heatSupported === null) {
    _heatSupported = Cesium.GroundPolylinePrimitive.isSupported(_viewer.scene);
    if (!_heatSupported) console.warn('[Data:Traffic] GroundPolylinePrimitive unsupported — heat-lines disabled');
  }
  if (!_heatSupported) return;

  const candidates = [];
  for (const road of roads) {
    const flow = road.flow;
    if (!flow || flow.closure) continue;
    const bucket = flowBucket(flow.level);
    if (bucket === 'free') continue;
    let len = 0;
    for (const d of road.segmentDist) len += d;
    candidates.push({ road, bucket, len });
  }
  candidates.sort((a, b) => (a.bucket === b.bucket
    ? b.len - a.len
    : (a.bucket === 'jam' ? -1 : 1)));
  const kept = candidates.slice(0, HEAT_LINE_CAP);

  const instancesFor = (bucket, width) => kept
    .filter((c) => c.bucket === bucket)
    .map((c) => new Cesium.GeometryInstance({
      geometry: new Cesium.GroundPolylineGeometry({ positions: c.road.waypoints, width }),
    }));

  const monoHeat = _presetDots === 'on' && trafficStyleProfile(_stylePreset) === 'mono';
  const jamLineColor = monoHeat ? Cesium.Color.WHITE : HEAT_JAM_COLOR;
  const slowLineColor = monoHeat
    ? new Cesium.Color(0.7, 0.7, 0.7, HEAT_SLOW_COLOR.alpha)
    : HEAT_SLOW_COLOR;

  const jamInstances = instancesFor('jam', HEAT_LINE_JAM_WIDTH);
  if (jamInstances.length) {
    _heatJamPrim = _viewer.scene.groundPrimitives.add(new Cesium.GroundPolylinePrimitive({
      geometryInstances: jamInstances,
      classificationType: Cesium.ClassificationType.CESIUM_3D_TILE,
      appearance: new Cesium.PolylineMaterialAppearance({
        material: Cesium.Material.fromType('PolylineGlow', {
          color: jamLineColor.withAlpha(HEAT_JAM_BASE_ALPHA),
          glowPower: 0.25,
        }),
      }),
    }));
  }
  const slowInstances = instancesFor('slow', HEAT_LINE_SLOW_WIDTH);
  if (slowInstances.length) {
    _heatSlowPrim = _viewer.scene.groundPrimitives.add(new Cesium.GroundPolylinePrimitive({
      geometryInstances: slowInstances,
      classificationType: Cesium.ClassificationType.CESIUM_3D_TILE,
      appearance: new Cesium.PolylineMaterialAppearance({
        material: Cesium.Material.fromType('Color', { color: slowLineColor }),
      }),
    }));
  }

  _heatLineCount = kept.length;
  if (candidates.length > kept.length) {
    console.log(`[Data:Traffic] Heat-lines capped at ${HEAT_LINE_CAP} (${candidates.length} congested roads in view)`);
  }
}

function renderRoadsForAltitude(roads, altitude, label, trace = null) {
  const state = TRAFFIC_TIMING_ENABLED && trace
    ? trafficTimingRenderState(trace, label)
    : null;
  const renderId = state ? ++trace.renderSequence : null;
  clearDots();
  _roads = roads;
  _lastRenderAltitude = altitude;

  const filteredRoads = visibleRoadsForAltitude(roads, altitude);

  _closedRoads = _liveMode
    ? filteredRoads.reduce((n, r) => n + (r.flow?.closure ? 1 : 0), 0)
    : 0;

  let areaDist = altitude;
  if (_viewer && filteredRoads.length) {
    const probes = [
      filteredRoads[0],
      filteredRoads[Math.floor(filteredRoads.length / 2)],
      filteredRoads[filteredRoads.length - 1],
    ];
    for (const probe of probes) {
      const wp = probe?.waypoints?.[0];
      if (wp) areaDist = Math.max(areaDist, Cesium.Cartesian3.distance(_viewer.camera.positionWC, wp));
    }
  }
  _fadeScaleFar = Math.max(8000, areaDist * 1.5);
  _fadeTransFar = Math.max(10000, areaDist * 1.8);

  const dotStart = state ? trafficTimingMark(state, 'dot-construction-start', {
    renderId,
    renderLabel: label,
    roadCount: roads.length,
    visibleRoadCount: filteredRoads.length,
  }) : null;
  const roadBudgets = allocateRoadDotBudgets(filteredRoads, altitude, MAX_DOTS);
  for (let i = 0; i < filteredRoads.length; i++) {
    const road = filteredRoads[i];
    const budget = roadBudgets[i] || 0;
    if (budget <= 0) continue;
    spawnDotsForRoad(road, altitude, budget);
    if (_dots.length >= MAX_DOTS) break;
  }

  const renderMetrics = state ? {
    renderId,
    renderLabel: label,
    roadCount: roads.length,
    visibleRoadCount: filteredRoads.length,
    dotCount: _dots.length,
  } : null;
  if (state) {
    const dotEnd = trafficTimingMark(state, 'dot-construction-end', renderMetrics);
    trafficTimingMeasure('dot-construction', state, dotStart, dotEnd, renderMetrics);
  }

  const heatStart = state ? trafficTimingMark(state, 'rebuild-heat-lines-start', renderMetrics) : null;
  rebuildHeatLines(filteredRoads);
  if (state) {
    const heatEnd = trafficTimingMark(state, 'rebuild-heat-lines-end', {
      ...renderMetrics,
      heatLineCount: _heatLineCount,
    });
    trafficTimingMeasure('rebuild-heat-lines', state, heatStart, heatEnd, {
      ...renderMetrics,
      heatLineCount: _heatLineCount,
    });
  }

  _count = _dots.length;
  _lastUpdate = Date.now();
  console.log(`[Data:Traffic] ${label}: ${_count} dots (roads=${roads.length}, alt=${Math.round(altitude)}m)`);
  if (state) {
    const renderEnd = trafficTimingMark(state, 'render-return', renderMetrics);
    scheduleTrafficTimingPostRender(state, renderEnd, renderId, renderMetrics);
  }
}

function trafficTimingPass(trace, pass, source) {
  if (!trace) return null;
  let state = trace.passes.get(pass);
  if (!state) {
    state = {
      trace,
      pass,
      source: source || 'unknown',
      proxyCache: null,
      proxyUpstream: null,
    };
    trace.passes.set(pass, state);
  } else if (source) {
    state.source = source;
  }
  return state;
}

function trafficTimingDetail(state, segment, extra = {}) {
  return {
    trafficTiming: true,
    segment,
    traceId: state?.trace?.id ?? null,
    interactionId: state?.trace?.interactionId ?? null,
    cameraChangeTimestamp: state?.trace?.cameraChangeTimestamp ?? null,
    generation: state?.trace?.generation ?? null,
    cacheKey: state?.trace?.cacheKey ?? null,
    pass: state?.pass || 'load',
    source: state?.source || 'unknown',
    proxyCache: state?.proxyCache || null,
    proxyUpstream: state?.proxyUpstream || null,
    ...extra,
  };
}

function trafficTimingMark(state, phase, extra = {}, startTime) {
  const traceId = state?.trace?.id ?? 'interaction';
  const pass = state?.pass || 'load';
  const name = `traffic:${traceId}:${pass}:${phase}:${++_trafficTimingSequence}`;
  const options = { detail: trafficTimingDetail(state, phase, extra) };
  if (Number.isFinite(startTime)) options.startTime = startTime;
  performance.mark(name, options);
  return name;
}

function trafficTimingMeasure(segment, state, start, end, extra = {}) {
  performance.measure(`traffic:${segment}:${state?.pass || 'load'}`, {
    start,
    end,
    detail: trafficTimingDetail(state, segment, extra),
  });
}

function trafficTimingAggregate(segment, state, anchorTime, duration, extra = {}) {
  const start = trafficTimingMark(state, `${segment}-aggregate-start`, extra, anchorTime);
  const end = trafficTimingMark(state, `${segment}-aggregate-end`, extra, anchorTime + duration);
  trafficTimingMeasure(segment, state, start, end, { aggregate: true, ...extra });
}

function clearTrafficTimingEntries() {
  const markNames = new Set(
    performance.getEntriesByType('mark')
      .filter((entry) => entry.name.startsWith('traffic:'))
      .map((entry) => entry.name),
  );
  const measureNames = new Set(
    performance.getEntriesByType('measure')
      .filter((entry) => entry.name.startsWith('traffic:'))
      .map((entry) => entry.name),
  );
  for (const name of markNames) performance.clearMarks(name);
  for (const name of measureNames) performance.clearMeasures(name);
}

function trafficTimingCameraChangeMarkName(interactionId) {
  return `traffic:interaction:${interactionId}:last-camera-change`;
}

function markTrafficTimingCameraChange() {
  const interactionId = ++_trafficTimingSequence;
  const timestamp = performance.now();
  const anchor = { interactionId, timestamp };
  _trafficTimingCurrentAnchor = anchor;
  performance.mark(trafficTimingCameraChangeMarkName(interactionId), {
    startTime: timestamp,
    detail: {
      trafficTiming: true,
      segment: 'last-camera-change',
      interactionId,
      timestamp,
    },
  });
  return anchor;
}

function markTrafficTimingMoveEnd() {
  const diagnosticId = ++_trafficTimingSequence;
  const timestamp = performance.now();
  const name = `traffic:diagnostic:${diagnosticId}:camera-move-end`;
  performance.mark(name, {
    startTime: timestamp,
    detail: {
      trafficTiming: true,
      segment: 'camera-move-end',
      diagnosticOnly: true,
      cameraEventWaitTimeMs: 500,
      fetchWaitsForMoveEnd: false,
      timestamp,
    },
  });
}

function parseRoadsTimed(overpassData, trace) {

  const _trafficTimingState = trafficTimingPass(trace, trace?.currentPass || 'full');
  const _trafficTimingParseStartTime = performance.now();
  const _trafficTimingParseStart = trafficTimingMark(
    _trafficTimingState, 'road-parse-start', {}, _trafficTimingParseStartTime
  );

  if (!overpassData || !overpassData.elements) {

    const _trafficTimingParseEnd = trafficTimingMark(
      _trafficTimingState, 'road-parse-end', { roadCount: 0 }
    );
    trafficTimingMeasure(
      'road-parse-total', _trafficTimingState,
      _trafficTimingParseStart, _trafficTimingParseEnd, { roadCount: 0 }
    );
    trafficTimingAggregate('sample-height-total', _trafficTimingState, _trafficTimingParseStartTime, 0, {
      sampleHeightCalls: 0,
      sampleHeightMeanMs: 0,
      distinctCells: 0,
      roadCount: 0,
    });
    trafficTimingAggregate(
      'waypoint-materialization', _trafficTimingState, _trafficTimingParseStartTime, 0,
      { roadCount: 0 }
    );

    return [];
  }

  const roads = [];

  const _trafficTimingSampledCells = new Set();
  let _trafficTimingSampleHeightCalls = 0;
  let _trafficTimingSampleHeightMs = 0;
  let _trafficTimingWaypointMaterializationMs = 0;

  for (const el of overpassData.elements) {
    if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue;

    const rawCoords = el.geometry.map(g => [g.lon, g.lat]);
    const simplifyStep = rawCoords.length > MAX_WAYPOINTS_PER_ROAD
      ? Math.ceil(rawCoords.length / MAX_WAYPOINTS_PER_ROAD)
      : 1;
    const coords = [];
    for (let i = 0; i < rawCoords.length; i += simplifyStep) {
      coords.push(rawCoords[i]);
    }

    const last = rawCoords[rawCoords.length - 1];
    const tail = coords[coords.length - 1];
    if (!tail || tail[0] !== last[0] || tail[1] !== last[1]) {
      coords.push(last);
    }
    if (coords.length < 2) continue;

    const type = el.tags?.highway || 'unclassified';
    const onewayTag = el.tags?.oneway;
    const oneway = (onewayTag === 'yes' || onewayTag === '1' || onewayTag === 'true' || el.tags?.junction === 'roundabout')
      ? 1
      : (onewayTag === '-1' ? -1 : 0);

    let baseHeight = 0;
    const firstCoord = coords[0];
    if (_viewer?.scene?.sampleHeightSupported && firstCoord) {

      _trafficTimingSampleHeightCalls += 1;
      _trafficTimingSampledCells.add(`${firstCoord[1].toFixed(3)},${firstCoord[0].toFixed(3)}`);

      const carto = Cesium.Cartographic.fromDegrees(firstCoord[0], firstCoord[1]);

      const _trafficTimingSampleStart = performance.now();

      const sampled = _viewer.scene.sampleHeight(carto);

      _trafficTimingSampleHeightMs += performance.now() - _trafficTimingSampleStart;

      if (Number.isFinite(sampled)) baseHeight = sampled;
    }

    const _trafficTimingMaterializeStart = performance.now();

    const waypoints = coords.map(([lng, lat]) => {
      const h = baseHeight + DOT_HEIGHT_OFFSET;
      return Cesium.Cartesian3.fromDegrees(lng, lat, h);
    });
    const segmentDist = [];
    for (let i = 0; i < waypoints.length - 1; i++) {
      segmentDist.push(Cesium.Cartesian3.distance(waypoints[i], waypoints[i + 1]));
    }

    _trafficTimingWaypointMaterializationMs += performance.now() - _trafficTimingMaterializeStart;

    roads.push({ coords, type, oneway, waypoints, segmentDist });
  }

  const _trafficTimingMetrics = {
    roadCount: roads.length,
    sampleHeightCalls: _trafficTimingSampleHeightCalls,
    sampleHeightMeanMs: _trafficTimingSampleHeightCalls
      ? _trafficTimingSampleHeightMs / _trafficTimingSampleHeightCalls
      : 0,
    distinctCells: _trafficTimingSampledCells.size,
  };
  trafficTimingAggregate(
    'sample-height-total', _trafficTimingState, _trafficTimingParseStartTime,
    _trafficTimingSampleHeightMs, _trafficTimingMetrics
  );
  trafficTimingAggregate(
    'waypoint-materialization', _trafficTimingState, _trafficTimingParseStartTime,
    _trafficTimingWaypointMaterializationMs, _trafficTimingMetrics
  );
  const _trafficTimingParseEnd = trafficTimingMark(
    _trafficTimingState, 'road-parse-end', _trafficTimingMetrics
  );
  trafficTimingMeasure(
    'road-parse-total', _trafficTimingState,
    _trafficTimingParseStart, _trafficTimingParseEnd, _trafficTimingMetrics
  );

  return roads;
}

function trafficTimingRenderState(trace, label) {
  const pass = label.toLowerCase().includes('major') ? 'major' : 'full';
  const source = label.startsWith('Cache') ? 'client-cache' : 'proxy';
  return trafficTimingPass(trace, pass, source);
}

function scheduleTrafficTimingPostRender(state, renderEnd, renderId, renderMetrics) {
  if (!_viewer?.scene) return;
  let remove = null;
  remove = _viewer.scene.postRender.addEventListener(() => {
    remove?.();
    _trafficTimingPostRenderRemovers?.delete(remove);
    const visibleTime = performance.now();
    const postRender = trafficTimingMark(state, 'next-post-render', {
      renderId,
      ...renderMetrics,
    }, visibleTime);
    const firstVisible = trafficTimingMark(state, 'first-visible-pixel', {
      renderId,
      visibleBoundary: 'next-postRender',
      ...renderMetrics,
    }, visibleTime);
    trafficTimingMeasure('render-to-post-render', state, renderEnd, postRender, {
      renderId,
      visibleBoundary: 'next-postRender',
      ...renderMetrics,
    });
    trafficTimingMeasure(
      'last-camera-change-to-first-visible', state, state.trace.cameraChangeMark, firstVisible,
      { renderId, visibleBoundary: 'next-postRender', ...renderMetrics }
    );
  });
  _trafficTimingPostRenderRemovers?.add(remove);
}

async function loadRoadsForBoundsTimed(bounds, altitude, expectedAnchor) {
  const generation = _loadGeneration + 1;
  if (!expectedAnchor || expectedAnchor !== _trafficTimingCurrentAnchor) {
    _trafficTimingDroppedTraces += 1;
    await loadRoadsForBounds(bounds, altitude);
    return;
  }
  _trafficTimingCurrentAnchor = null;
  const clamped = clampBounds(bounds);
  const trace = {
    id: ++_trafficTimingSequence,
    interactionId: expectedAnchor.interactionId,
    cameraChangeTimestamp: expectedAnchor.timestamp,
    cameraChangeMark: trafficTimingCameraChangeMarkName(expectedAnchor.interactionId),
    generation,
    cacheKey: `${clamped.south.toFixed(4)},${clamped.west.toFixed(4)},${clamped.north.toFixed(4)},${clamped.east.toFixed(4)}`,
    currentPass: null,
    renderSequence: 0,
    passes: new Map(),
  };
  _trafficTimingTracesCreated += 1;
  await loadRoadsForBounds(bounds, altitude, trace);
}

const _parseRoads = TRAFFIC_TIMING_ENABLED
  ? (data, trace) => (trace ? parseRoadsTimed(data, trace) : parseRoads(data))
  : parseRoads;
const _loadRoadsForBounds = TRAFFIC_TIMING_ENABLED
  ? loadRoadsForBoundsTimed
  : loadRoadsForBounds;

async function loadRoadsForBounds(bounds, altitude, trace = null) {

  const generation = ++_loadGeneration;
  cancelActiveFetch();
  const clamped = clampBounds(bounds);

  const cacheKey = `${clamped.south.toFixed(4)},${clamped.west.toFixed(4)},${clamped.north.toFixed(4)},${clamped.east.toFixed(4)}`;

  ensureFlowStatus().then(() => {
    if (_liveMode && _enabled && generation === _loadGeneration) {
      fetchFlowForBounds(clamped, {}).catch(() => {                    });
    }
  });

  _fetching = true;

  const prevBounds = _lastBounds;
  const prevViewCenter = _lastViewCenter;
  _lastBounds = clamped;
  _lastViewCenter = getBoundsCenter(clamped);
  let renderedSomething = false;

  try {
    let cache = _tileCache.get(cacheKey);
    if (!cache) {

      if (_tileCache.size >= TILE_CACHE_MAX_ENTRIES) {
        const oldest = _tileCache.keys().next().value;
        _tileCache.delete(oldest);
      }
      cache = { major: null, full: null };
      _tileCache.set(cacheKey, cache);
    }

    if (cache.full) {
      renderedSomething = await applyFlowThenRender(
        cache.full, clamped, generation, altitude, 'Cache full', trace
      );
      return;
    }

    if (cache.major) {
      if (!await applyFlowThenRender(
        cache.major, clamped, generation, altitude, 'Cache major', trace
      )) return;
      renderedSomething = true;
    } else {

      _activeFetchAbort = new AbortController();
      console.log(`[Data:Traffic] Fast fetch major roads [${cacheKey}]`);
      const majorData = await fetchRoads(
        clamped.south, clamped.west, clamped.north, clamped.east,
        { majorOnly: true, timeoutSec: 12, signal: _activeFetchAbort.signal },
        trace,
      );

      if (generation !== _loadGeneration) return;
      cache.major = _parseRoads(majorData, trace);
      if (!await applyFlowThenRender(
        cache.major, clamped, generation, altitude, 'Loaded major', trace
      )) return;
      renderedSomething = true;
    }

    if (altitude > FAST_FETCH_ALTITUDE) return;

    _activeFetchAbort = new AbortController();
    console.log(`[Data:Traffic] Full fetch local roads [${cacheKey}]`);
    const fullData = await fetchRoads(
      clamped.south, clamped.west, clamped.north, clamped.east,
      { majorOnly: false, timeoutSec: 20, signal: _activeFetchAbort.signal },
      trace,
    );
    if (generation !== _loadGeneration) return;

    cache.full = _parseRoads(fullData, trace);
    if (!await applyFlowThenRender(
      cache.full, clamped, generation, altitude, 'Loaded full', trace
    )) return;
    renderedSomething = true;

  } catch (e) {
    if (e?.name === 'AbortError') return;
    console.warn('[Data:Traffic] Fetch error:', e);
  } finally {
    if (generation === _loadGeneration) {
      _fetching = false;

      if (!renderedSomething) {
        _lastBounds = prevBounds;
        _lastViewCenter = prevViewCenter;
      }
    }
    _activeFetchAbort = null;
  }
}

function clearDots() {
  if (_pointCollection) _pointCollection.removeAll();
  removeHeatLines();
  _dots = [];
  _roads = [];
  _count = 0;
  _bucketCounts = { free: 0, slow: 0, jam: 0, sim: 0 };
  _closedRoads = 0;
}

const trafficLayer = {
  id: 'traffic',
  name: 'Street Traffic',
  icon: '🚗',
  source: 'OpenStreetMap',

  updateInterval: 0,

  init(viewer) {
    _viewer = viewer;
    _pointCollection = new Cesium.PointPrimitiveCollection({
      blendOption: Cesium.BlendOption.TRANSLUCENT,
    });

    viewer.scene.primitives.add(_pointCollection);
    _pointCollection.show = false;
    _dots = [];
    _roads = [];
    _count = 0;
    _lastUpdate = null;
    _lastBounds = null;
    _fetching = false;
    _loadGeneration = 0;
    _densityScale = 1.0;
    _speedScale = 1.0;
    _lastViewCenter = null;
    _flowCoveragePct = 0;
    _flowError = null;
    if (TRAFFIC_TIMING_ENABLED) {
      _trafficTimingCurrentAnchor = null;
      _trafficTimingSequence = 0;
      _trafficTimingTracesCreated = 0;
      _trafficTimingDroppedTraces = 0;
    }

    if (typeof window !== 'undefined') {
      _stylePreset = document?.documentElement?.dataset?.gevStyle || 'normal';
      if (!_styleListenerBound) {
        window.addEventListener('gev:style-change', (e) => setStylePreset(e?.detail?.style));
        _styleListenerBound = true;
      }
    }
    refreshBucketColors();
    console.log('[Data:Traffic] Initialized');
  },

  enable(viewer) {
    _enabled = true;
    holdContinuousRender('traffic');
    _lastAnimTime = 0;
    _pointCollection.show = true;

    ensureFlowStatus();

    _preRenderRemover = viewer.scene.preRender.addEventListener(animate);
    if (TRAFFIC_TIMING_ENABLED) {
      clearTrafficTimingEntries();
      _trafficTimingCurrentAnchor = null;
      _trafficTimingPostRenderRemovers = new Set();
      _trafficTimingMoveEndRemover = viewer.camera.moveEnd.addEventListener(markTrafficTimingMoveEnd);
    }

    viewer.camera.changed.addEventListener(onCameraChanged);
    _prevPercentageChanged = viewer.camera.percentageChanged;
    viewer.camera.percentageChanged = 0.05;

    onCameraChanged();

    clearInterval(_enableKickTimer);
    _enableKickTimer = setInterval(() => {
      if (!_enabled || _lastUpdate) {
        clearInterval(_enableKickTimer);
        _enableKickTimer = null;
        return;
      }
      if (!_fetching) onCameraChanged();
    }, 1500);
  },

  disable(viewer) {
    _enabled = false;
    releaseContinuousRender('traffic');
    clearTimeout(_fetchTimeout);
    clearInterval(_enableKickTimer);
    _enableKickTimer = null;
    cancelActiveFetch();
    _loadGeneration++;
    clearDots();
    _lastViewCenter = null;

    _flowError = null;

    if (_preRenderRemover) {
      _preRenderRemover();
      _preRenderRemover = null;
    }
    if (TRAFFIC_TIMING_ENABLED) {
      _trafficTimingMoveEndRemover?.();
      _trafficTimingMoveEndRemover = null;
      for (const remove of _trafficTimingPostRenderRemovers || []) remove();
      _trafficTimingPostRenderRemovers = null;
      _trafficTimingCurrentAnchor = null;
    }

    viewer.camera.changed.removeEventListener(onCameraChanged);

    if (_prevPercentageChanged != null) {
      viewer.camera.percentageChanged = _prevPercentageChanged;
      _prevPercentageChanged = null;
    }
    _pointCollection.show = false;
  },

  async update() {

  },

  setParams(params = {}) {
    if (typeof params.densityScale === 'number') {
      _densityScale = Math.max(0.2, Math.min(2.5, params.densityScale));
    }
    if (typeof params.speedScale === 'number') {
      _speedScale = Math.max(0.3, Math.min(3.0, params.speedScale));
    }

    if (params.uncoveredRoads === 'sim' || params.uncoveredRoads === 'hide') {
      _uncoveredMode = params.uncoveredRoads;
    }

    if (['none', 'density', 'heatline', 'both'].includes(params.jamViz)) {
      _jamViz = params.jamViz;
    }

    if (params.presetDots === 'on' || params.presetDots === 'off') {
      if (params.presetDots !== _presetDots) {
        _presetDots = params.presetDots;
        restyleDotsInPlace();
      }
    }
  },

  getParams() {
    return {
      densityScale: _densityScale,
      speedScale: _speedScale,
      uncoveredRoads: _uncoveredMode,
      jamViz: _jamViz,
      presetDots: _presetDots,
    };
  },

  getDetectableObjects(options = {}) {
    if (!_enabled || _dots.length === 0) return [];
    const maxCount = Number.isFinite(options.maxCount)
      ? Math.max(1, Math.floor(options.maxCount))
      : _dots.length;
    const seed = Number.isFinite(options.seed) ? Math.floor(options.seed) : 0;

    const stride = Math.max(1, Math.ceil(_dots.length / maxCount));
    const start = seed % stride;

    const result = [];
    for (let i = start; i < _dots.length; i += stride) {
      const pos = _dots[i].point.position;
      if (!pos) continue;
      const entry = {
        position: pos,
        id: `VEH-${String(i).padStart(4, '0')}`,
        type: 'VEH',
      };

      if (_liveMode) {
        const tier = trafficBucketTier(_dots[i].bucket || 'sim');
        if (tier) entry.tier = tier;
      }
      result.push(entry);
      if (result.length >= maxCount) break;
    }
    return result;
  },

  destroy(viewer) {
    this.disable(viewer);
    if (_pointCollection) {
      viewer.scene.primitives.remove(_pointCollection);
      _pointCollection = null;
    }
    removeHeatLines();
    _tileCache.clear();
    resetFlowTileCache();
    _count = 0;
    _lastUpdate = null;
  },

  getStats() {

    const loading = _fetching || _flowPending > 0;
    const feed = trafficFeedPresentation({
      liveMode: _liveMode,
      fetching: loading,
      flowError: _flowError,
      coveragePct: _flowCoveragePct,
      statusUnavailable: _flowStatusUnavailable,
    });
    return {
      count: _count,
      lastUpdate: _lastUpdate,
      loading,
      mode: feed.mode,
      error: feed.error,
      flowCoveragePct: _flowCoveragePct,
      tilesFetched: getFlowSessionStats().tilesFetched,
      ...(TRAFFIC_TIMING_ENABLED ? { trafficTiming: getTrafficTimingDiagnostics() } : {}),

      flowBuckets: { ..._bucketCounts },
      closedRoads: _closedRoads,

      heatLines: _heatLineCount,
      jamViz: _jamViz,

      stylePreset: _stylePreset,
      styleProfile: _presetDots === 'on' ? trafficStyleProfile(_stylePreset) : 'normal',

      loadingLabel: feed.loadingLabel,
    };
  },
};

export default trafficLayer;
