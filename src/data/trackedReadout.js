import {
  clearOverlaySource,
  setOverlayEntries,
  setOverlaySourceVisible,
} from '../overlays/worldOverlay.js';
import { WORLD_OVERLAY_STYLE } from '../overlays/worldOverlayTokens.js';

export const TRACKED_OVERLAY_SOURCE_ID = 'tracked';
export const TRACKED_OVERLAY_SOURCE_OPTIONS = Object.freeze({
  cohortLimit: 1,
  collisionCapacity: 0,
  moving: true,
  solveIntervalMs: 0,
  hideInCockpit: true,
});
const TRACKED_BILLBOARD_SCALE = Object.freeze({
  near: 1000,
  nearValue: 3,
  far: 8_000_000,
  farValue: 0.5,
});

const DEFAULT_TRACKED_OVERLAY_HOST = Object.freeze({
  setEntries: setOverlayEntries,
  setVisible: setOverlaySourceVisible,
  clearSource: clearOverlaySource,
});

let _viewer = null;
let _trackedEntityChangedRemove = null;
let _selectedContext = null;
let _contextSelectedHandler = null;
let _contextClearedHandler = null;
let _aircraftSelectedHandler = null;
let _activeEntryId = null;
let _overlayHost = DEFAULT_TRACKED_OVERLAY_HOST;

export function trackedLabelModelFromText(text, accent = WORLD_OVERLAY_STYLE.accent) {
  const raw = String(text || '').trim();
  if (!raw) return { title: '', details: [], accent };
  let lines;
  if (raw.includes('\n')) {
    lines = raw.split('\n').map((line) => line.trim()).filter(Boolean);
  } else {
    const parts = raw.split(' · ');
    lines = parts.length > 1
      ? [parts[0].trim(), parts.slice(1).join(' · ').trim()]
      : [raw];
  }
  return { title: lines[0] || '', details: lines.slice(1), accent };
}

export function cachedTrackedDisplayPosition(entity) {
  if (!entity || typeof entity.gevDisplayPosition !== 'function') return null;
  try {
    return entity.gevDisplayPosition() || null;
  } catch {
    return null;
  }
}

export function cachedTrackedVisualPosition(entity) {
  if (entity && typeof entity.gevVisualPosition === 'function') {
    try {
      const visual = entity.gevVisualPosition();
      if (visual) return visual;
    } catch {                                            }
  }
  return cachedTrackedDisplayPosition(entity);
}

function entryIdFor(entity) {
  const explicit = String(entity?.gevTrackedId || '').trim();
  if (explicit) return explicit;
  const fallback = String(entity?.id || '').trim();
  return fallback ? `entity:${fallback}` : null;
}

function activeEntity() {
  return _viewer?.trackedEntity || _selectedContext?.entity || null;
}

export function createTrackedOverlayEntry(entity) {
  const model = entity?.gevLabelModel;
  const id = entryIdFor(entity);
  if (!id || !model || typeof entity.gevDisplayPosition !== 'function') {
    return null;
  }
  const title = String(model.title || '').trim();
  if (!title) return null;
  return {
    id,
    position: () => cachedTrackedVisualPosition(entity),
    variant: 'tracked',
    tracked: true,
    protected: true,
    paintLane: 'tracked',
    collisionGroup: 'ambient-card',
    priority: Number.MAX_SAFE_INTEGER,
    title,
    details: Array.isArray(model.details) ? model.details.map((line) => String(line)) : [],
    accent: model.accent || WORLD_OVERLAY_STYLE.accent,
    anchorRadiusPx: 10,
    anchorRadiusScale: TRACKED_BILLBOARD_SCALE,
    minAnchorGapPx: 16,
    anchorGapPaddingPx: 10,
    verticalOnly: true,
    viewportMargin: 6,
    edgeFade: 'keyhole',
    horizonCull: true,
    terrainOcclusion: false,
    interactive: false,
  };
}

function publishEntity(entity) {
  const entry = createTrackedOverlayEntry(entity);
  if (!entry) {
    clearTrackedSource();
    return;
  }
  _activeEntryId = entry.id;
  _overlayHost.setEntries(
    TRACKED_OVERLAY_SOURCE_ID,
    [entry],
    TRACKED_OVERLAY_SOURCE_OPTIONS,
  );
  _overlayHost.setVisible(TRACKED_OVERLAY_SOURCE_ID, true);
}

function clearTrackedSource() {
  _activeEntryId = null;
  _overlayHost.clearSource(TRACKED_OVERLAY_SOURCE_ID);
}

function syncActiveEntity() {
  publishEntity(activeEntity());
}

export function refreshTrackedReadout(entity) {
  if (entity && entity === activeEntity()) publishEntity(entity);
}

export function getActiveTrackedReadoutId() {
  return _activeEntryId;
}

export function initTrackedReadout(viewer) {
  if (!viewer || _viewer === viewer) return;
  if (_viewer) destroyTrackedReadout();
  _viewer = viewer;
  _overlayHost.setVisible(TRACKED_OVERLAY_SOURCE_ID, true);
  _trackedEntityChangedRemove = viewer.trackedEntityChanged?.addEventListener?.(() => {
    if (viewer.trackedEntity) _selectedContext = null;
    syncActiveEntity();
  }) || null;
  _contextSelectedHandler = (event) => {
    const record = event.detail;
    if (record?.layerId === 'military-installations') {
      _selectedContext = record;
      publishEntity(record.entity);
      return;
    }
    if (_selectedContext) {
      _selectedContext = null;
      syncActiveEntity();
    }
  };
  _contextClearedHandler = (event) => {
    if (!_selectedContext || event.detail?.layerId === _selectedContext.layerId) {
      _selectedContext = null;
      syncActiveEntity();
    }
  };
  _aircraftSelectedHandler = () => {
    _selectedContext = null;
    if (!_viewer?.trackedEntity) clearTrackedSource();
  };
  window.addEventListener('gev:entity-selected', _contextSelectedHandler);
  window.addEventListener('gev:entity-selection-cleared', _contextClearedHandler);
  window.addEventListener('gev:awareness-subject-selected', _aircraftSelectedHandler);
  syncActiveEntity();

  console.log('[TrackedReadout] Initialized');
}

export function destroyTrackedReadout() {
  _trackedEntityChangedRemove?.();
  _trackedEntityChangedRemove = null;
  if (_contextSelectedHandler) window.removeEventListener('gev:entity-selected', _contextSelectedHandler);
  if (_contextClearedHandler) window.removeEventListener('gev:entity-selection-cleared', _contextClearedHandler);
  if (_aircraftSelectedHandler) window.removeEventListener('gev:awareness-subject-selected', _aircraftSelectedHandler);
  _contextSelectedHandler = null;
  _contextClearedHandler = null;
  _aircraftSelectedHandler = null;
  _selectedContext = null;
  clearTrackedSource();
  _overlayHost.setVisible(TRACKED_OVERLAY_SOURCE_ID, false);
  _viewer = null;
}

export function _setTrackedOverlayHostForTest(host = null) {
  _overlayHost = host || DEFAULT_TRACKED_OVERLAY_HOST;
}
