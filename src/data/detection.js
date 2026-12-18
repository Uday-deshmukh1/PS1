import * as Cesium from 'cesium';
import { governorRequestRender } from '../renderGovernor.js';
import {
  DETECTION_ENABLE_FADE_MS,
  countAnimatingRenderEntries,
  detectionNeedsFollowUpFrame,
  detectionPaintSkipDecision,
  scanlineOffsetPx,
} from './detectionRenderDemand.js';
import {
  acquireAlpha,
  appendCornerBracket,
  resolveTier,
  measureTrackLabel,
  nearFarScale,
  rectIntersectsAny,
} from './detectionDraw.js';
import {
  getKeyholeFadeTuning,
  keyholeLabelAlphaFromGeometry,
} from '../celestialRing.js';
import { registerWorldOverlayPaintLane } from '../overlays/worldOverlay.js';
import {
  DETECTION_STYLE,
  DETECTION_THEME_MAP,
  SKY_PLATE_SCALE,
} from '../overlays/worldOverlayTokens.js';
import { skyBackdropFactor } from './iconOrientation.js';
import { paintDetectionCallout } from '../overlays/worldOverlayDraw.js';
import { allocateLayerQuotas, LabelArbiter } from './labelArbiter.js';
import {
  BoundedCohort,
  cohortCapForQuota,
  stableIdentityHash,
} from './detectionCohort.js';
import {
  ALLOCATION_ELASTIC,
  canonicalizeDensity,
  defaultDensityForProfile,
  detectionBracketAlpha,
  detectionHorizontalSector,
  labelBudgetFor,
  normalizeAllocationStrategy,
  normalizeProfile,
  profileForDensity,
  viewScaleForAltitude,
} from './detectionPolicy.js';
import { detectionBracketOpacity } from './detectionPresentation.js';

const MODE_OFF = 0;

const MODE_SPARSE = 1;

const MODE_BALANCED = 2;

const MODE_DENSE = 3;

const MODE_LABELS = ['OFF', 'SPARSE', 'BALANCED', 'DENSE'];

const LEGACY_MODE_ALIAS = {
  SURVEY: 'SPARSE',
  GOD: 'DENSE',
  PANOPTIC: 'DENSE',
  NORMAL: 'BALANCED',
  ON: 'DENSE',
};

const THEME_MAP = DETECTION_THEME_MAP;

const SPARSE_ZONE_FRACTION = 0.5;

const LABEL_SOLVE_INTERVAL_MS = 125;

const BRACKET_ALPHA_STEPS = 4;

const LAYER_CANDIDATE_CAP = 2600;
const LAYER_WEIGHTS = Object.freeze({
  military: 1.4,
  traffic: 1.15,
  cctv: 1.1,
  flights: 1,
  satellites: 1,
  bikeshare: 0.9,
  'ais-live-vessels': 1,
});

const FONT = DETECTION_STYLE.font;

const MICRO_FONT = DETECTION_STYLE.microFont;

const BILL_NEAR = 1000;
const BILL_NEAR_SCALE = 3.0;
const BILL_FAR = 8000000;
const BILL_FAR_SCALE = 0.5;

export function detectionDebugRequested(search) {
  try {
    return new URLSearchParams(String(search ?? '')).get('detectDebug') === '1';
  } catch {
    return false;
  }
}

let _debugBanner = false;

const FADE_MS = DETECTION_ENABLE_FADE_MS;

const GLOW_PX = DETECTION_STYLE.glowPx;

function _nowMs() {
  return globalThis.performance?.now?.() ?? Date.now();
}

export function countFadingRenderEntries(renderEntries) {
  let count = 0;
  for (let i = 0; i < renderEntries.length; i++) {
    if (!renderEntries[i].selected) count++;
  }
  return count;
}

let _viewer = null;

let _mode = MODE_OFF;

let _hostCanvas = null;

let _hostSurface = null;

let _ctx = null;

let _layers = [];

let _frameCount = 0;

let _lastRenderMs = 0;
let _lastPaintMs = 0;
let _lastSolveMs = 0;
let _throttleSkipCount = 0;

let _onModeChange = null;

let _hostLane = null;

let _calloutLane = null;

const _calloutPool = [];
let _calloutCount = 0;

let _platePaint = DETECTION_THEME_MAP._default.calloutPlate;
let _platePaintSpace = DETECTION_THEME_MAP._default.calloutPlateSpace;

let _theme = THEME_MAP._default;

let _themeName = 'normal';

let _densityPct = 50;

let _allocationStrategy = ALLOCATION_ELASTIC;

let _lastNonOffMode = MODE_BALANCED;

const _labelArbiter = new LabelArbiter();
let _lastLabelSolveAt = 0;
let _labelSolveDirty = true;
let _lastDiagnostics = null;
let _lastSolveSnapshot = {
  demandByLayer: {},
  cohortByLayer: {},
  cohortCount: 0,
};
let _hostLayoutRevision = -1;

let _suspended = false;

let _suspendReason = '';

let _enableTime = 0;

let _charWidth = 0;

let _cockpitActive = false;

let _cockpitModeListener = null;

export function initDetection(viewer, layers, onModeChange) {
  if (_cockpitModeListener && typeof window !== 'undefined') {
    window.removeEventListener('gev:cockpit-mode-changed', _cockpitModeListener);
  }
  _hostLane?.unregister?.();
  _calloutLane?.unregister?.();
  _viewer = viewer;
  _layers = layers;
  _onModeChange = onModeChange;
  _debugBanner = detectionDebugRequested(
    typeof window !== 'undefined' ? window.location?.search : '',
  );
  _hostLayoutRevision = -1;
  _calloutCount = 0;
  _hostLane = registerWorldOverlayPaintLane('detection', _paintDetectionLane, {
    id: 'detection',
    active: _mode !== MODE_OFF && !_suspended,
    target: 'detection',
    shouldPaint: _shouldPaintDetectionLane,
  });

  _calloutLane = registerWorldOverlayPaintLane('detection', _paintCalloutLane, {
    id: 'detection-callouts',
    active: _mode !== MODE_OFF && !_suspended,
    target: 'shared',
  });
  _hostSurface = _hostLane.surface;
  _cockpitModeListener = (event) => {
    _cockpitActive = event?.detail?.active === true;
    _hostLane?.requestPaint();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('gev:cockpit-mode-changed', _cockpitModeListener);
  }

  setDetectionStyle('normal');
  _syncSurfaceVisibility();
  console.log('[Detection] Initialized');
}

export function destroyDetection() {
  if (_cockpitModeListener && typeof window !== 'undefined') {
    window.removeEventListener('gev:cockpit-mode-changed', _cockpitModeListener);
  }
  _cockpitModeListener = null;
  _cockpitActive = false;
  _debugBanner = false;
  if (_hostSurface) _hostSurface.style.display = 'none';
  _hostLane?.unregister?.();
  _hostLane = null;
  _calloutLane?.unregister?.();
  _calloutLane = null;
  _calloutCount = 0;
  _viewer = null;
  _layers = [];
  _onModeChange = null;
  _hostCanvas = null;
  _hostSurface = null;
  _ctx = null;
  _mode = MODE_OFF;
  _suspended = false;
  _suspendReason = '';
  _labelArbiter.clear();
  _lastLabelSolveAt = 0;
  _labelSolveDirty = true;
  _lastDiagnostics = null;
  _lastSolveSnapshot = { demandByLayer: {}, cohortByLayer: {}, cohortCount: 0 };
  _hostLayoutRevision = -1;
  _charWidth = 0;
  _frameCount = 0;
  _lastRenderMs = 0;
  _lastPaintMs = 0;
  _lastSolveMs = 0;
  _throttleSkipCount = 0;
}

function _clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function _modeForDensity(densityPct = _densityPct) {
  return MODE_LABELS.indexOf(profileForDensity(densityPct));
}

export function cycleMode() {
  if (_mode === MODE_OFF) {
    _mode = _lastNonOffMode || _modeForDensity();
  } else {
    _lastNonOffMode = _mode;
    _mode = MODE_OFF;
  }
  _applyModeState();
}

export function setMode(modeLabel) {
  if (!modeLabel) return;
  const target = _normalizeModeLabel(modeLabel);
  if (!target) return;
  if (target === 'OFF') {
    if (_mode !== MODE_OFF) _lastNonOffMode = _mode;
    _mode = MODE_OFF;
  } else {
    const requestedDensity = defaultDensityForProfile(target);
    if (profileForDensity(_densityPct) !== target) _densityPct = requestedDensity;
    _mode = _modeForDensity();
    _lastNonOffMode = _mode;
  }
  _labelSolveDirty = true;
  _applyModeState();
}

export function getMode() {
  return MODE_LABELS[_mode];
}

export function suspendDetection(reason = 'transition') {
  _suspended = true;
  _suspendReason = String(reason || 'transition');
  _syncSurfaceVisibility();
  _setLanesActive(false);
}

export function resumeDetection() {
  _suspended = false;
  _suspendReason = '';
  _syncSurfaceVisibility();
  _setLanesActive(_mode !== MODE_OFF);
}

function _setLanesActive(active) {
  const next = active === true;
  _hostLane?.setActive(next);
  _calloutLane?.setActive(next);
  if (!next) _calloutCount = 0;
}

export function isDetectionSuspended() {
  return _suspended;
}

export function setDetectionTuning(options = {}) {
  let modeChanged = false;
  if (typeof options.densityPct === 'number' && Number.isFinite(options.densityPct)) {
    const nextDensity = canonicalizeDensity(options.densityPct);
    if (nextDensity !== _densityPct) {
      _densityPct = nextDensity;
      if (_mode !== MODE_OFF) {
        _mode = _modeForDensity();
        _lastNonOffMode = _mode;
        modeChanged = true;
      } else {
        _lastNonOffMode = _modeForDensity();
      }
      _labelSolveDirty = true;
    }
  }
  if (options.allocationStrategy != null) {
    const nextStrategy = normalizeAllocationStrategy(options.allocationStrategy, _allocationStrategy);
    if (nextStrategy !== _allocationStrategy) {
      _allocationStrategy = nextStrategy;
      _labelSolveDirty = true;
    }
  }
  if (modeChanged && _onModeChange) _onModeChange(MODE_LABELS[_mode]);
  _hostLane?.requestPaint();
}

export function getDetectionTuning() {
  return { densityPct: _densityPct, allocationStrategy: _allocationStrategy };
}

export function markDetectionSourcesChanged(reason = 'sources-changed') {
  if (_mode === MODE_OFF) return;
  _labelSolveDirty = true;
  if (_lastDiagnostics) _lastDiagnostics.lastSourceChangeReason = reason;
}

export function getDetectionDiagnostics() {
  return _lastDiagnostics ? JSON.parse(JSON.stringify(_lastDiagnostics)) : null;
}

function _publishDiagnostics() {
  if (!_hostCanvas?.dataset || !_lastDiagnostics) return;
  const dataset = _hostCanvas.dataset;
  dataset.profile = _lastDiagnostics.profile || 'OFF';
  dataset.densityPct = String(_lastDiagnostics.densityPct ?? _densityPct);
  dataset.allocationStrategy = _lastDiagnostics.allocationStrategy || _allocationStrategy;
  dataset.solveRevision = String(_lastDiagnostics.solveRevision ?? 0);
  dataset.collectiveLabelBudget = String(_lastDiagnostics.collectiveLabelBudget ?? 0);
  dataset.labelsByLayer = JSON.stringify(_lastDiagnostics.labelsByLayer || {});
  dataset.entitlementByLayer = JSON.stringify(_lastDiagnostics.entitlementByLayer || {});
  dataset.labeledKeys = JSON.stringify(_lastDiagnostics.labeledKeys || []);
  dataset.labelAlphaByKey = JSON.stringify(_lastDiagnostics.labelAlphaByKey || {});
  dataset.bracketOpacityCounts = JSON.stringify(_lastDiagnostics.bracketOpacityCounts || {});
  dataset.keyholeRadius = String(_lastDiagnostics.keyholeRadius ?? 0);
  dataset.keyholeFeatherPx = String(_lastDiagnostics.keyholeFeatherPx ?? 0);
  dataset.demandByLayer = JSON.stringify(_lastDiagnostics.demandByLayer || {});
  dataset.cohortByLayer = JSON.stringify(_lastDiagnostics.cohortByLayer || {});
  dataset.placementBuildCount = String(_lastDiagnostics.placementBuildCount ?? 0);
  dataset.observationCount = String(_lastDiagnostics.observationCount ?? 0);
  dataset.selectedCount = String(_lastDiagnostics.selectedCount ?? 0);
  dataset.fadingCount = String(_lastDiagnostics.fadingCount ?? 0);
  dataset.paintMs = String(_lastDiagnostics.paintMs ?? 0);
  dataset.solveMs = String(_lastDiagnostics.solveMs ?? 0);
  dataset.frameTotalMs = String(_lastDiagnostics.frameTotalMs ?? 0);
  dataset.throttleSkipCount = String(_lastDiagnostics.throttleSkipCount ?? 0);
}

export function setDetectionStyle(styleName) {
  _themeName = styleName || 'normal';
  _theme = THEME_MAP[_themeName] || THEME_MAP._default;

  _platePaint = _theme.calloutPlate || THEME_MAP._default.calloutPlate;
  _platePaintSpace = _theme.calloutPlateSpace || _platePaint;
  _applySurfaceTheme();

  _hostLane?.requestPaint();
}

function _applySurfaceTheme() {
  if (!_hostSurface) return;
  _hostSurface.style.mixBlendMode = _theme.blend;

  _hostSurface.style.filter = `${_theme.filter} drop-shadow(0 0 ${GLOW_PX}px ${_theme.glow})`;
}

function _syncSurfaceVisibility() {

  governorRequestRender('detection-visibility');
  if (!_hostSurface) return;
  _hostSurface.style.display = _mode === MODE_OFF ? 'none' : 'block';
  _hostSurface.style.opacity = _suspended ? '0' : '1';
}

export function getDetectionTheme() {
  return {
    label: _theme.label,
    line: _theme.line,
    dim: _theme.dim || _theme.label,
    glow: _theme.glow,
    labelBg: _theme.labelBg,
  };
}

function _normalizeModeLabel(label) {
  const upper = String(label).toUpperCase();
  if (LEGACY_MODE_ALIAS[upper]) return LEGACY_MODE_ALIAS[upper];
  if (MODE_LABELS.includes(upper)) return upper;
  return null;
}

function _applyModeState() {
  const label = MODE_LABELS[_mode];
  if (_mode === MODE_OFF) {
    _syncSurfaceVisibility();
    _setLanesActive(false);
    _labelArbiter.clear();
    _lastLabelSolveAt = 0;
    _labelSolveDirty = true;
    _lastSolveSnapshot = { demandByLayer: {}, cohortByLayer: {}, cohortCount: 0 };
  } else {
    _enableTime = _nowMs();
    _syncSurfaceVisibility();
    _setLanesActive(!_suspended);
    _labelSolveDirty = true;
  }

  if (_onModeChange) _onModeChange(label);
  console.log(`[Detection] Mode: ${label}`);
}

function _shouldPaintDetectionLane(frame) {
  if (_mode === MODE_OFF || _suspended) return false;
  const layoutChanged = frame.layoutRevision !== _hostLayoutRevision;
  _frameCount++;

  const decision = detectionPaintSkipDecision({
    layoutChanged,
    lastPaintMs: _lastPaintMs,
    frameCount: _frameCount,
  });
  if (decision.skip) {
    _throttleSkipCount++;
    if (_lastDiagnostics) _lastDiagnostics.throttleSkipCount = _throttleSkipCount;
    if (decision.requestFollowUp) governorRequestRender('detection-paint-skipped');
    return false;
  }
  return true;
}

function _paintDetectionLane(frame) {
  if (_mode === MODE_OFF || _suspended) return;
  _ctx = frame.ctx;
  _hostCanvas = frame.canvas;
  if (_hostSurface !== frame.surface) {
    _hostSurface = frame.surface;
    _applySurfaceTheme();
    _syncSurfaceVisibility();
  }
  if (frame.layoutRevision !== _hostLayoutRevision) {
    _hostLayoutRevision = frame.layoutRevision;
    _labelSolveDirty = true;
  }
  const start = performance.now();
  const result = _drawOverlay(frame)
    || { didSolve: false, solveMs: 0, fadingCount: 0, animatingCount: 0, solvePending: false };
  _lastRenderMs = performance.now() - start;
  _lastSolveMs = result.solveMs || 0;
  _lastPaintMs = Math.max(0, _lastRenderMs - _lastSolveMs);
  if (_lastDiagnostics) {
    _lastDiagnostics.frameTotalMs = _lastRenderMs;
    _lastDiagnostics.paintMs = _lastPaintMs;
    _lastDiagnostics.solveMs = _lastSolveMs;
    _lastDiagnostics.throttleSkipCount = _throttleSkipCount;
  }
  if (result.didSolve) _publishDiagnostics();

  if (detectionNeedsFollowUpFrame({
    active: _mode !== MODE_OFF && !_suspended,

    nowMs: Number.isFinite(frame.timestamp) ? frame.timestamp : _nowMs(),
    enabledAtMs: _enableTime,
    fadeMs: FADE_MS,
    animatingLabelCount: result.animatingCount || 0,
    solvePending: result.solvePending === true,
  })) {
    governorRequestRender('detection-animation');
  }
}

function _collectDetectableObjects() {
  const label = MODE_LABELS[_mode];
  const objects = [];

  for (let i = 0; i < _layers.length; i++) {
    const layer = _layers[i];
    if (typeof layer.getDetectableObjects !== 'function') continue;
    try {
      const maxCount = ['flights', 'military'].includes(layer.id)
        ? Number.POSITIVE_INFINITY
        : LAYER_CANDIDATE_CAP;
      const items = layer.getDetectableObjects({
        mode: label,
        maxCount,
        seed: 0,
      });
      if (items && items.length > 0) {
        for (const item of items) {
          item._layerId = layer.id;
          objects.push(item);
        }
      }
    } catch {

    }
  }

  return objects;
}

function _drawScanlines(width, height, nowMs) {
  if (!_theme.scanline || !_ctx) return;
  _ctx.save();
  _ctx.globalAlpha = _theme.scanline;
  _ctx.fillStyle = _theme.labelBg;
  for (let y = scanlineOffsetPx(nowMs); y < height; y += 4) {
    _ctx.fillRect(0, y, width, 1);
  }
  _ctx.restore();
}

function _drawModeBanner(visibleCount, sampledCount) {
  if (!_debugBanner) return;
  const mode = MODE_LABELS[_mode];
  const paused = _suspended ? `  PAUSED:${_suspendReason || 'transition'}` : '';
  const allocation = _allocationStrategy === ALLOCATION_ELASTIC ? 'ELASTIC' : 'WEIGHTED';
  const text = `${mode}  VIS:${visibleCount}  SRC:${sampledCount}  DENS:${_densityPct}%  ${allocation}  ${_lastRenderMs.toFixed(1)}ms${paused}`;
  _ctx.fillStyle = _theme.labelBg;
  _ctx.fillRect(12, 12, Math.max(180, _ctx.measureText(text).width + 12), 16);
  _ctx.fillStyle = _theme.label;
  _ctx.fillText(text, 18, 23);
}

function _drawSparseFocusRing(width, height) {
  if (_mode !== MODE_SPARSE) return;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const r = Math.min(width, height) * SPARSE_ZONE_FRACTION;
  _ctx.save();
  _ctx.strokeStyle = _theme.glow;
  _ctx.globalAlpha = 0.35;
  _ctx.lineWidth = 1;
  _ctx.beginPath();
  _ctx.arc(cx, cy, r, 0, Math.PI * 2);
  _ctx.stroke();
  _ctx.restore();
}

function _detectionKey(layerId, sourceId) {
  return `${layerId || 'unknown'}:${String(sourceId)}`;
}

function _semanticPriority(obj) {
  if (obj.skipLabel) return 1000;
  if (obj.tier === 'military') return 120;
  if (obj.type === 'CAM') return 50;
  if (obj.type === 'VEH') return 35;
  if (obj.type === 'AIR') return 30;
  if (obj.type === 'SAT') return 25;
  if (obj.type === 'SEA') return 25;
  return 10;
}

function _buildLabelPlacements(
  sx,
  sy,
  halfW,
  halfH,
  card,
  width,
  height,
  keyhole,
  occlusionRects = [],
) {
  const gapX = 8;
  const gapY = 12;
  const margin = 4;
  const raw = [
    {
      corner: 'NE',
      cardX: sx + halfW + gapX,
      cardY: sy - halfH - gapY - card.h,
      leadFromX: sx + halfW,
      leadFromY: sy - halfH,
      leadToSide: 'SW',
    },
    {
      corner: 'NW',
      cardX: sx - halfW - gapX - card.w,
      cardY: sy - halfH - gapY - card.h,
      leadFromX: sx - halfW,
      leadFromY: sy - halfH,
      leadToSide: 'SE',
    },
    {
      corner: 'SE',
      cardX: sx + halfW + gapX,
      cardY: sy + halfH + gapY,
      leadFromX: sx + halfW,
      leadFromY: sy + halfH,
      leadToSide: 'NW',
    },
    {
      corner: 'SW',
      cardX: sx - halfW - gapX - card.w,
      cardY: sy + halfH + gapY,
      leadFromX: sx - halfW,
      leadFromY: sy + halfH,
      leadToSide: 'NE',
    },
  ];

  const placements = [];
  for (const placement of raw) {
    const { cardX, cardY } = placement;
    if (cardX < margin || cardY < margin || cardX + card.w > width - margin || cardY + card.h > height - margin) {
      continue;
    }
    const cardRect = { x: cardX, y: cardY, w: card.w, h: card.h };
    if (rectIntersectsAny(cardRect, occlusionRects)) continue;
    const leadToX = placement.leadToSide.endsWith('E') ? cardX + card.w : cardX;
    const leadToY = placement.leadToSide.startsWith('S') ? cardY + card.h : cardY;
    const centerX = cardX + card.w * 0.5;
    const centerY = cardY + card.h * 0.5;
    const radialAlpha = keyholeLabelAlphaFromGeometry(centerX, centerY, keyhole);
    if (radialAlpha <= 0) continue;
    placements.push({
      ...placement,
      leadToX,
      leadToY,
      centerX,
      centerY,
      keyholeAlpha: radialAlpha,
      rect: cardRect,
      primaryX: cardX + card.primaryX,
      microX: cardX + card.microX,
      baseline: cardY + card.baseline,
    });
  }
  return placements;
}

function _stashCallout(entry, acquireFade, keyhole) {
  const { candidate, placement, temporalAlpha } = entry;
  const radialAlpha = keyholeLabelAlphaFromGeometry(placement.centerX, placement.centerY, keyhole);
  const alpha = acquireFade * temporalAlpha * radialAlpha;
  if (alpha <= 0.001) return;

  let row = _calloutPool[_calloutCount];
  if (!row) {
    row = {
      x: 0, y: 0, w: 0, h: 0,
      primaryX: 0, microX: 0, baseline: 0,
      leadFromX: 0, leadFromY: 0, leadToX: 0, leadToY: 0,
      plate: '', plateScale: 1, accent: '', label: '', primary: '', micro: '',
      font: FONT, microFont: MICRO_FONT, alpha: 1,
    };
    _calloutPool[_calloutCount] = row;
  }
  row.x = placement.cardX;
  row.y = placement.cardY;
  row.w = placement.rect.w;
  row.h = placement.rect.h;
  row.primaryX = placement.primaryX;
  row.microX = placement.microX;
  row.baseline = placement.baseline;
  row.leadFromX = placement.leadFromX;
  row.leadFromY = placement.leadFromY;
  row.leadToX = placement.leadToX;
  row.leadToY = placement.leadToY;

  row.plate = candidate.type === 'SAT' ? _platePaintSpace : _platePaint;

  row.plateScale = candidate.plateScale ?? 1;
  row.accent = candidate.color;
  row.label = _theme.label;
  row.primary = candidate.primary;
  row.micro = candidate.hasMicro ? candidate.micro : '';
  row.font = FONT;
  row.microFont = MICRO_FONT;
  row.alpha = alpha;
  _calloutCount++;
}

function _paintCalloutLane(frame) {
  if (_mode === MODE_OFF || _suspended || _calloutCount === 0) return;
  const ctx = frame.ctx;
  if (!ctx) return;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  for (let i = 0; i < _calloutCount; i++) {
    const row = _calloutPool[i];
    paintDetectionCallout(ctx, row, row.alpha);
  }
  ctx.globalAlpha = 1;
}

function _plateScaleForBackdrop(skyFactor) {
  return 1 + (SKY_PLATE_SCALE - 1) * skyFactor;
}

function _materializeCandidate(obj, width, height, keyhole, occlusionRects, cameraPosition) {
  const primary = obj._candidatePrimary;
  const micro = obj._candidateMicro;
  const card = measureTrackLabel(primary, micro, _charWidth);
  const placements = _buildLabelPlacements(
    obj._candidateScreenX,
    obj._candidateScreenY,
    obj._candidateHalfW,
    obj._candidateHalfH,
    card,
    width,
    height,
    keyhole,
    occlusionRects,
  );
  if (placements.length === 0) return null;
  let centerDistance = Number.POSITIVE_INFINITY;
  let keyholeAlpha = 0;
  for (const placement of placements) {
    centerDistance = Math.min(
      centerDistance,
      Math.hypot(placement.centerX - keyhole.centerX, placement.centerY - keyhole.centerY),
    );
    keyholeAlpha = Math.max(keyholeAlpha, placement.keyholeAlpha);
  }
  const layerId = obj._layerId || 'unknown';
  const sourceId = obj._cohortSourceId;
  return {
    key: _detectionKey(layerId, sourceId),
    layerId,
    sourceId,
    type: obj.type || 'UNK',
    priority: obj._cohortPriority,
    screenX: obj._candidateScreenX,
    screenY: obj._candidateScreenY,
    centerDistance,
    keyholeAlpha,
    placements,
    color: obj._candidateColor,

    plateScale: _plateScaleForBackdrop(skyBackdropFactor(cameraPosition, obj.position)),
    primary,
    micro,
    hasMicro: card.hasMicro,
  };
}

function _drawOverlay(frame) {
  const { width, height } = frame;
  if (!_ctx || width <= 0 || height <= 0) {
    return { didSolve: false, solveMs: 0, fadingCount: 0, animatingCount: 0, solvePending: false };
  }

  const now = Number.isFinite(frame.timestamp) ? frame.timestamp : _nowMs();
  const bracketPresentationOpacity = detectionBracketOpacity(_cockpitActive);
  const shouldSolve = _labelSolveDirty || now - _lastLabelSolveAt >= LABEL_SOLVE_INTERVAL_MS;
  const calloutOcclusionRects = frame.uiRects;
  const selectedIdentities = shouldSolve
    ? _labelArbiter.liveIdentities({ includeFading: false, now })
    : null;
  const renderIdentities = _labelArbiter.liveIdentities({ includeFading: true, now });
  const objects = _collectDetectableObjects();
  const sampledCount = objects.length;
  if (objects.length === 0) {

    _calloutCount = 0;
    _ctx.font = FONT;
    _drawScanlines(width, height, now);
    _drawSparseFocusRing(width, height);
    _drawModeBanner(0, 0);
    _lastDiagnostics = {
      profile: MODE_LABELS[_mode],
      densityPct: _densityPct,
      allocationStrategy: _allocationStrategy,
      viewScale: viewScaleForAltitude(_viewer?.camera?.positionCartographic?.height),
      candidateCount: 0,
      observationCount: 0,
      visibleCount: 0,
      bracketPresentationOpacity,
      labelBudget: 0,
      labelsByLayer: {},
      labeledKeys: [],
      solveRevision: _labelArbiter.solveRevision,
      demandByLayer: {},
      cohortByLayer: {},
      cohortCount: 0,
      placementBuildCount: 0,
      selectedCount: 0,
      fadingCount: 0,
      didSolve: false,
    };

    _lastLabelSolveAt = now;
    _labelSolveDirty = false;
    return { didSolve: false, solveMs: 0, fadingCount: 0, animatingCount: 0, solvePending: false };
  }

  const occluder = frame.occluder;
  const camPos = frame.cameraPosition;
  const keyhole = frame.keyhole;

  const keyholeOutsideOpacity = getKeyholeFadeTuning().outsideOpacity;
  const viewProjection = frame.viewProjectionMatrix;
  const vp0 = viewProjection[0];
  const vp1 = viewProjection[1];
  const vp3 = viewProjection[3];
  const vp4 = viewProjection[4];
  const vp5 = viewProjection[5];
  const vp7 = viewProjection[7];
  const vp8 = viewProjection[8];
  const vp9 = viewProjection[9];
  const vp11 = viewProjection[11];
  const vp12 = viewProjection[12];
  const vp13 = viewProjection[13];
  const vp15 = viewProjection[15];

  _ctx.font = FONT;
  if (!_charWidth) _charWidth = _ctx.measureText('0000000000').width / 10 || 6;
  const tiers = _theme.tiers || null;
  const colorFor = (key) => (tiers && tiers[key]) || _theme.line;
  const bracketPaths = new Map();
  const pathFor = (map, color, alpha) => {
    const band = Math.max(1, Math.min(BRACKET_ALPHA_STEPS, Math.ceil(alpha * BRACKET_ALPHA_STEPS)));
    let bands = map.get(color);
    if (!bands) {
      bands = new Array(BRACKET_ALPHA_STEPS + 1);
      map.set(color, bands);
    }
    let entry = bands[band];
    if (!entry) {
      entry = { color, alpha: band / BRACKET_ALPHA_STEPS, path: new Path2D() };
      bands[band] = entry;
    }
    return entry.path;
  };

  let visibleCount = 0;
  const bracketOpacityCounts = { full: 0, partial: 0, hidden: 0 };
  const aircraftBracketSectors = { left: 0, front: 0, right: 0 };
  let protectedVisibleCount = 0;
  const candidateMap = new Map();
  const cohortBuilders = shouldSolve ? new Map() : null;
  const demandByLayer = shouldSolve ? new Map() : null;
  let placementBuildCount = 0;
  for (let i = 0; i < objects.length; i++) {
    const obj = objects[i];
    if (!obj.position) continue;

    if (!occluder.isPointVisible(obj.position)) continue;

    const px = obj.position.x;
    const py = obj.position.y;
    const pz = obj.position.z;
    const clipW = vp3 * px + vp7 * py + vp11 * pz + vp15;
    if (clipW <= 0) continue;
    const invW = 1 / clipW;
    const sx = ((vp0 * px + vp4 * py + vp8 * pz + vp12) * invW * 0.5 + 0.5) * width;
    const sy = (0.5 - (vp1 * px + vp5 * py + vp9 * pz + vp13) * invW * 0.5) * height;

    const isTracked = obj.skipLabel;
    let halfW;
    let halfH;
    if (obj.type === 'AIR') {
      const bscale = nearFarScale(
        Cesium.Cartesian3.distance(camPos, obj.position),
        BILL_NEAR, BILL_NEAR_SCALE, BILL_FAR, BILL_FAR_SCALE,
      );
      halfW = _clamp((isTracked ? 14 : 9) * bscale, 7, 48);
      halfH = _clamp((isTracked ? 11 : 7) * bscale, 5, 38);
    } else {
      halfW = _mode === MODE_DENSE ? (isTracked ? 28 : 11) : 16;
      halfH = _mode === MODE_DENSE ? (isTracked ? 22 : 7) : 10;
    }

    if (sx < -halfW || sx > width + halfW || sy < -halfH || sy > height + halfH) continue;

    const color = colorFor(resolveTier(obj));
    const keyholeAlpha = keyholeLabelAlphaFromGeometry(sx, sy, keyhole);
    const bracketAlpha = detectionBracketAlpha(obj.type, keyholeAlpha, keyholeOutsideOpacity);
    if (bracketAlpha > 0) {
      appendCornerBracket(pathFor(bracketPaths, color, bracketAlpha), sx, sy, halfW, halfH);
      visibleCount++;
      if (obj.type === 'AIR') aircraftBracketSectors[detectionHorizontalSector(sx, width)]++;
      if (bracketAlpha >= 1) bracketOpacityCounts.full++;
      else bracketOpacityCounts.partial++;
    } else {
      bracketOpacityCounts.hidden++;
    }

    if (obj.skipLabel) {
      if (bracketAlpha > 0) protectedVisibleCount++;
      continue;
    }

    const primary = String(obj.id || '');
    const micro = String(obj.metric || '');
    if (!primary && !micro) continue;
    const layerId = obj._layerId || 'unknown';
    const sourceId = obj.sourceId ?? obj.id ?? i;
    const liveForRender = renderIdentities.get(layerId)?.has(sourceId) || false;
    if (!shouldSolve && !liveForRender) continue;

    obj._cohortSourceId = sourceId;
    obj._cohortPriority = _semanticPriority(obj);
    obj._cohortBand = bracketAlpha >= 0.999 ? 8 : Math.floor(bracketAlpha * 8);
    obj._cohortHash = stableIdentityHash(layerId, sourceId);
    obj._candidateScreenX = sx;
    obj._candidateScreenY = sy;
    obj._candidateHalfW = halfW;
    obj._candidateHalfH = halfH;
    obj._candidateColor = color;
    obj._candidatePrimary = primary;
    obj._candidateMicro = micro;

    if (shouldSolve && keyholeAlpha > 0) {
      demandByLayer.set(layerId, (demandByLayer.get(layerId) || 0) + 1);
      if (!cohortBuilders.has(layerId)) cohortBuilders.set(layerId, new BoundedCohort(256));
      const incumbent = selectedIdentities?.get(layerId)?.has(sourceId) || false;
      cohortBuilders.get(layerId).consider(obj, incumbent);
    }

    if (liveForRender) {
      placementBuildCount++;
      const candidate = _materializeCandidate(
        obj,
        width,
        height,
        keyhole,
        calloutOcclusionRects,
        camPos,
      );
      if (candidate && !candidateMap.has(candidate.key)) candidateMap.set(candidate.key, candidate);
    }
  }

  const altitude = _viewer?.camera?.positionCartographic?.height ?? 1e9;
  const collectiveBudget = labelBudgetFor(altitude, _densityPct);
  const ambientBudget = Math.max(0, collectiveBudget - Math.min(collectiveBudget, protectedVisibleCount));
  let didSolve = false;
  let solveMs = 0;
  if (shouldSolve) {
    const quotas = allocateLayerQuotas(
      demandByLayer,
      ambientBudget,
      _allocationStrategy,
      LAYER_WEIGHTS,
    );
    const solveCandidates = [];
    const cohortByLayer = {};
    for (const [layerId, builder] of cohortBuilders) {
      const cohort = builder.values(cohortCapForQuota(quotas.get(layerId) || 0));
      for (const obj of cohort) {
        const key = _detectionKey(layerId, obj._cohortSourceId);
        let candidate = candidateMap.get(key);
        if (!candidate) {
          placementBuildCount++;
          candidate = _materializeCandidate(
            obj,
            width,
            height,
            keyhole,
            calloutOcclusionRects,
            camPos,
          );
          if (candidate) candidateMap.set(candidate.key, candidate);
        }
        if (candidate) solveCandidates.push(candidate);
      }
      cohortByLayer[layerId] = solveCandidates.filter((candidate) => candidate.layerId === layerId).length;
    }
    const solveStarted = performance.now();
    _labelArbiter.solve(solveCandidates, {
      capacity: ambientBudget,
      strategy: _allocationStrategy,
      layerWeights: LAYER_WEIGHTS,
      demandByLayer,
      now,

      preserveIncumbents: true,
    });
    solveMs = performance.now() - solveStarted;
    _lastLabelSolveAt = now;
    _labelSolveDirty = false;
    _lastSolveSnapshot = {
      demandByLayer: Object.fromEntries(demandByLayer),
      cohortByLayer,
      cohortCount: solveCandidates.length,
    };
    didSolve = true;
  }

  const fade = acquireAlpha(_enableTime, now, FADE_MS);
  const bracketWidth = _mode === MODE_DENSE ? 1 : 1.25;

  _ctx.lineWidth = bracketWidth;
  for (const bands of bracketPaths.values()) {
    for (const entry of bands) {
      if (!entry) continue;
      _ctx.globalAlpha = fade * entry.alpha * bracketPresentationOpacity;
      _ctx.strokeStyle = entry.color;
      _ctx.stroke(entry.path);
    }
  }

  const renderEntries = _labelArbiter.renderEntries(candidateMap, now);
  const fadingCount = countFadingRenderEntries(renderEntries);

  const animatingCount = countAnimatingRenderEntries(renderEntries);
  _calloutCount = 0;
  for (const entry of renderEntries) _stashCallout(entry, fade, keyhole);
  _ctx.font = FONT;
  _ctx.globalAlpha = 1;

  if (didSolve || !_lastDiagnostics) {
    const arbiterDiagnostics = _labelArbiter.diagnostics() || {};
    const selectedCount = _labelArbiter.selectedKeys.size;
    _lastDiagnostics = {
      profile: MODE_LABELS[_mode],
      densityPct: _densityPct,
      allocationStrategy: _allocationStrategy,
      viewScale: viewScaleForAltitude(altitude),
      candidateCount: _lastSolveSnapshot.cohortCount,
      observationCount: sampledCount,
      candidatesByLayer: _lastSolveSnapshot.cohortByLayer,
      demandByLayer: _lastSolveSnapshot.demandByLayer,
      cohortByLayer: _lastSolveSnapshot.cohortByLayer,
      cohortCount: _lastSolveSnapshot.cohortCount,
      placementBuildCount,
      selectedCount,
      fadingCount,
      didSolve,
      visibleCount,
      bracketOpacityCounts,
      aircraftBracketSectors,
      bracketPresentationOpacity,
      protectedVisibleCount,
      collectiveLabelBudget: collectiveBudget,
      ambientLabelBudget: ambientBudget,
      labelsByLayer: arbiterDiagnostics.labelsByLayer || {},
      entitlementByLayer: arbiterDiagnostics.quotas || {},
      labeledKeys: Array.from(_labelArbiter.selectedKeys),
      labelAlphaByKey: Object.fromEntries(renderEntries.map((entry) => [
        entry.candidate.key,
        entry.temporalAlpha * keyholeLabelAlphaFromGeometry(
          entry.placement.centerX,
          entry.placement.centerY,
          keyhole,
        ),
      ])),
      solveRevision: _labelArbiter.solveRevision,
      keyholeRadius: keyhole.radius,
      keyholeFeatherPx: keyhole.featherPx,
      calloutOcclusionCount: calloutOcclusionRects.length,
    };
  } else {
    const selectedCount = _labelArbiter.selectedKeys.size;
    _lastDiagnostics.placementBuildCount = placementBuildCount;
    _lastDiagnostics.observationCount = sampledCount;
    _lastDiagnostics.selectedCount = selectedCount;
    _lastDiagnostics.fadingCount = fadingCount;
    _lastDiagnostics.didSolve = false;
    _lastDiagnostics.visibleCount = visibleCount;
    _lastDiagnostics.bracketOpacityCounts = bracketOpacityCounts;
    _lastDiagnostics.aircraftBracketSectors = aircraftBracketSectors;
    _lastDiagnostics.bracketPresentationOpacity = bracketPresentationOpacity;
    _lastDiagnostics.protectedVisibleCount = protectedVisibleCount;
  }

  _drawScanlines(width, height, now);
  _drawSparseFocusRing(width, height);
  _drawModeBanner(visibleCount, sampledCount);

  return { didSolve, solveMs, fadingCount, animatingCount, solvePending: _labelSolveDirty };
}
