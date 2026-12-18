import * as Cesium from 'cesium';
import { governorRequestRender } from '../renderGovernor.js';
import {
  registerSpriteCollection,
  restoreSpriteOrder,
  restoreSpriteOrderOnEnable,
} from './spriteOrder.js';
import {
  clearSelectedEntityContextForLayer,
  getContextStore,
  registerEntityContext,
  selectEntityContext,
} from './contextStore.js';
import {
  isOwnedByOtherLayer,
  registerPickOwner,
  resolvePickId,
  unregisterPickOwner,
} from './pickRegistry.js';
import { adaptFirmsRecords } from './firmsAdapt.js';
import { fireAnchorHeight, warmFireAnchorFloors } from './fireAnchors.js';
import { horizonOccluder } from './iconOrientation.js';
import {
  accentForSeverity,
  fireDetectionKey,
  FIRMS_AMBIENT_COHORT_LIMIT,
  FIRMS_OVERLAY_SOURCE_ID,
  satelliteShortName,
} from './firmsLabels.js';
import {
  clearOverlaySource,
  hitTestWorldOverlay,
  setOverlayEntries,
  setOverlaySourceVisible,
} from '../overlays/worldOverlay.js';
import { requestWorldFocus } from '../worldFocus.js';

const FIRMS_API_URL = '/api/firms';

const REFRESH_INTERVAL_MS = 600_000;

const LOD_LEVELS = [
  { id: 'global', minHeight: 9000000, mode: 'cells', gridDegrees: 2.0, maxCells: 1800, labelDistance: 12000000 },
  { id: 'regional', minHeight: 3000000, mode: 'cells', gridDegrees: 1.0, maxCells: 3600, labelDistance: 8500000 },
  { id: 'local', minHeight: 750000, mode: 'detections', maxDetections: 2500, labelDistance: 4500000 },
  { id: 'close', minHeight: 0, mode: 'detections', maxDetections: 3000, labelDistance: 1800000 },
];
const LOD_CHECK_MS = 650;

const LOD_HYSTERESIS = 0.1;

const VIEW_PADDING = 0.3;

const CONTEXT_TOP_N = 50;

const MAX_AMBIENT_LABELS = FIRMS_AMBIENT_COHORT_LIMIT;

const LABEL_MIN_SEP_PX = 150;

const LABEL_VIEW_MARGIN_PX = 16;

const CULL_LIFT_THRESHOLD_M = 10;

const CULL_LIFT_M = 12;

const DETECTION_COLOR_STOPS = [
  { name: 'red', color: Cesium.Color.RED },
  { name: 'orange', color: Cesium.Color.ORANGE },
  { name: 'yellow', color: Cesium.Color.YELLOW },
];

const glowSpriteCache = new Map();

const scratchViewRect = new Cesium.Rectangle();
const scratchCenterA = new Cesium.Cartographic();
const scratchCenterB = new Cesium.Cartographic();
const scratchWindowCoord = new Cesium.Cartesian2();

export function mapAnalystRecord(fire) {
  const num = (v) => (Number.isFinite(v) ? v : null);
  const text = (v) => { const t = String(v ?? '').trim(); return t || null; };
  return {
    id: `FIRE-${String(fire?.index ?? 0).padStart(5, '0')}`,
    lat: num(fire?.lat),
    lon: num(fire?.lon),
    frp: num(fire?.frp),
    confidence: num(fire?.confidence),
    satellite: text(fire?.satellite) || text(fire?.sensor),
    acqTime: Number.isFinite(fire?.acqMs) && fire.acqMs > 0 ? fire.acqMs : null,
  };
}

export function createFirmsHeatmapLayer({
  id,
  name,
  icon = '▲',
  source = 'NASA FIRMS',
  overlayHost = {
    setEntries: setOverlayEntries,
    setVisible: setOverlaySourceVisible,
    clearSource: clearOverlaySource,
    hitTest: hitTestWorldOverlay,
  },
  screenSpaceEventHandlerFactory = (viewer) => (
    new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas)
  ),
}) {
  let _viewer = null;
  let _dataSource = null;
  let _billboards = null;
  let _enabled = false;
  let _destroyed = false;
  let _loading = false;

  let _keyRequired = false;

  let _stale = false;

  let _error = null;
  let _fires = [];
  let _firesByFrp = [];
  let _count = 0;
  let _cellCount = 0;
  let _lastUpdate = null;
  let _currentLodId = null;
  let _currentLodIndex = -1;
  let _lastViewRect = null;
  let _preRenderRemover = null;
  let _moveEndSettleRemover = null;
  let _lastLodCheck = 0;
  let _contextIds = new Set();
  let _clickHandler = null;
  let _moveEndRemover = null;
  let _selectedFire = null;

  let _labelCandidates = [];
  let _labelLodDistance = 0;

  const _pickIndexById = new Map();

  const _fireByCardId = new Map();

  const _cullPositions = [];

  const _cellCacheByGrid = new Map();

  let _camSnapValid = false;
  const _camPos = new Cesium.Cartesian3();
  const _camDir = new Cesium.Cartesian3();

  return {
    id,
    name,
    icon,
    source,

    updateInterval: REFRESH_INTERVAL_MS,

    init(viewer) {
      if (_destroyed) return;
      _viewer = viewer;
      _dataSource = new Cesium.CustomDataSource(id);
      _dataSource.show = false;
      viewer.dataSources.add(_dataSource);
    },

    async enable(viewer) {
      if (_destroyed) return;
      _enabled = true;
      _viewer = viewer;
      if (!_dataSource) this.init(viewer);
      if (_dataSource) _dataSource.show = true;
      if (_billboards) {

        refreshHorizonCulling();
        _billboards.show = true;
      }
      overlayHost.setVisible(FIRMS_OVERLAY_SOURCE_ID, true);
      installLodWatcher();
      installMoveEndWatcher();
      installClickHandler();
      registerPickOwner(id, (pickedId) => _pickIndexById.has(pickedId));
      if (!_fires.length && !_loading) await loadHeatmap();
      restoreSpriteOrderOnEnable('firms', viewer);
    },

    disable() {
      _enabled = false;
      clearFireSelection();
      if (_dataSource) _dataSource.show = false;
      if (_billboards) _billboards.show = false;
      overlayHost.clearSource(FIRMS_OVERLAY_SOURCE_ID);
      overlayHost.setVisible(FIRMS_OVERLAY_SOURCE_ID, false);
      clearSelectedEntityContextForLayer(id);
      removeClickHandler();
      removeMoveEndWatcher();
      unregisterPickOwner(id);
      removeLodWatcher();
    },

    async update() {
      if (_destroyed || !_enabled || _loading) return;

      await loadHeatmap();
    },

    destroy(viewer) {
      if (_destroyed) return;
      _destroyed = true;
      _enabled = false;
      removeLodWatcher();
      removeMoveEndWatcher();
      removeClickHandler();
      unregisterPickOwner(id);
      if (_dataSource && viewer) {
        viewer.dataSources.remove(_dataSource, true);
      }
      _dataSource = null;
      removeDetectionCollections(viewer);
      clearContextRegistrations();
      clearSelectedEntityContextForLayer(id);
      _fires = [];
      _firesByFrp = [];
      _cellCacheByGrid.clear();
      _count = 0;
      _cellCount = 0;
      _lastUpdate = null;
      _keyRequired = false;
      _stale = false;
      _error = null;
      _currentLodId = null;
      overlayHost.clearSource(FIRMS_OVERLAY_SOURCE_ID);
      overlayHost.setVisible(FIRMS_OVERLAY_SOURCE_ID, false);
      _currentLodIndex = -1;
      _lastViewRect = null;
      _selectedFire = null;
      _labelCandidates = [];
      _labelLodDistance = 0;
      _pickIndexById.clear();
      _fireByCardId.clear();
      _cullPositions.length = 0;
      _camSnapValid = false;
    },

    getStats() {
      const now = Date.now();
      const staleText = _lastUpdate ? `STALE · cached ${formatAge(now - _lastUpdate) || '<1h'}` : 'STALE';
      let loadingLabel = '';
      if (_loading) {
        loadingLabel = _fires.length ? 'refreshing...' : 'loading...';
      } else if (_keyRequired) {
        loadingLabel = 'KEY REQUIRED';
      } else if (_stale) {
        loadingLabel = staleText;
      } else if (_error) {
        loadingLabel = _error;
      } else if (_lastUpdate) {
        loadingLabel = `LIVE · updated ${formatAgoMinutes(now - _lastUpdate)}`;
      }
      return {
        count: _count,
        cells: _cellCount,
        lastUpdate: _lastUpdate,
        loading: _loading,
        stale: _stale,
        error: _keyRequired ? 'KEY REQUIRED' : (_stale ? staleText : _error),
        loadingLabel,
      };
    },

    getStrongestFire() {
      const strongest = _firesByFrp.length ? _firesByFrp[0] : null;
      if (!strongest) return null;
      return {
        latitude: strongest.lat,
        longitude: strongest.lon,
        frp: strongest.frp,
        label: `Fire · FRP ${formatFrp(strongest.frp)} MW`,
      };
    },

    getDetectableObjects(options = {}) {
      if (!_enabled || !_firesByFrp.length) return [];
      const maxCount = Number.isFinite(options.maxCount)
        ? Math.max(1, Math.floor(options.maxCount))
        : 250;
      const result = [];
      for (const fire of _firesByFrp) {
        result.push({
          position: firePosition(fire),
          id: `FIRE-${String(fire.index).padStart(5, '0')}`,
          type: 'FIRE',
        });
        if (result.length >= maxCount) break;
      }
      return result;
    },

    getAnalystRecords(maxCount = 2000) {
      if (!_enabled || !_firesByFrp.length) return [];
      const limit = Number.isFinite(maxCount) ? Math.max(1, Math.floor(maxCount)) : 2000;
      const result = [];
      for (const fire of _firesByFrp) {
        result.push(mapAnalystRecord(fire));
        if (result.length >= limit) break;
      }
      return result;
    },

    _bindInteractionForTest(viewer, fires = []) {
      _viewer = viewer;
      _enabled = true;
      _fires = fires;
      _firesByFrp = [...fires];
      _pickIndexById.clear();
      _labelLodDistance = 1e7;
      _labelCandidates = fires.map((fire) => {
        _pickIndexById.set(`firms-${fire.index}`, fire);
        return { fire, position: firePosition(fire) };
      });
      rebuildAmbientLabels();
      installClickHandler();
      return _clickHandler;
    },
  };

  async function loadHeatmap() {
    if (!_dataSource) return;
    _loading = true;

    try {
      const response = await fetch(FIRMS_API_URL, { cache: 'no-store' });
      if (!response.ok) {
        let payload = null;
        try {
          payload = await response.json();
        } catch {                                                               }
        if (response.status === 503 && payload?.error === 'no_key') {
          _keyRequired = true;
          _error = null;
          _stale = false;
          return;
        }
        throw new Error(`FIRMS HTTP ${response.status}`);
      }

      const payload = await response.json();
      _keyRequired = false;
      _error = null;
      _stale = Boolean(payload?.stale);
      const previousSelection = _selectedFire;
      _selectedFire = null;
      _fires = adaptFirmsRecords(payload?.fires);
      _cellCacheByGrid.clear();
      _firesByFrp = [..._fires].sort((a, b) => b.frp - a.frp);
      _count = _fires.length;

      _lastUpdate = Number.isFinite(payload?.fetchedAt) ? payload.fetchedAt : Date.now();

      const reselected = findMatchingFire(previousSelection);
      if (!reselected && previousSelection) {

        clearSelectedEntityContextForLayer(id, { evicted: true });
      }
      renderCurrentLod(true);
      if (reselected) selectFire(reselected);
    } catch (error) {
      console.warn(`[Data:${id}] FIRMS live load failed:`, error);
      _error = 'live feed unavailable';
    } finally {
      _loading = false;
    }
  }

  /**
   * Find the record in the freshly-loaded set matching a previous selection.
   * Identity is the detection itself (lat/lon/acquisition time) — indices
   * are regenerated every fetch, so object/index identity cannot be used.
   * @param {?Object} previous - Previously selected fire record.
   * @returns {?Object} Matching new record.
   */
  function findMatchingFire(previous) {
    if (!previous) return null;
    const key = fireDetectionKey(previous);
    return _fires.find((fire) => fireDetectionKey(fire) === key) || null;
  }

  function renderCurrentLod(force = false) {
    if (!_dataSource || !_fires.length || !_viewer) return false;
    const lodIndex = selectLodIndex(cameraHeight());
    const lod = LOD_LEVELS[lodIndex];
    const viewRect = computeViewRect();
    if (!force && lodIndex === _currentLodIndex && !viewChangedEnough(viewRect)) return false;
    _currentLodIndex = lodIndex;
    _currentLodId = lod.id;
    _lastViewRect = viewRect ? Cesium.Rectangle.clone(viewRect) : null;
    const bounds = viewRect ? paddedDegreeBounds(viewRect) : null;

    if (lod.mode === 'detections') {
      renderDetections(lod, bounds);
    } else {
      renderCells(aggregateFires(lod, bounds), lod, bounds);
    }
    return true;
  }

  function aggregateFires(lod, bounds) {
    const gridDegrees = lod.gridDegrees;

    let sorted = _cellCacheByGrid.get(gridDegrees);
    if (!sorted) {
      const cells = new Map();
      for (const fire of _fires) {
        const latCell = Math.floor(fire.lat / gridDegrees) * gridDegrees;
        const lonCell = Math.floor(fire.lon / gridDegrees) * gridDegrees;
        const key = `${latCell.toFixed(3)}:${lonCell.toFixed(3)}`;

        const intensity = Math.max(1, fire.frp * 0.18 + fire.confidence * 4 + fire.brightness * 0.01);
        const existing = cells.get(key) || {
          latCell,
          lonCell,
          count: 0,
          intensity: 0,
          maxFrp: 0,
          night: 0,
          newestAcqMs: 0,
        };
        existing.count += 1;
        existing.intensity += intensity;
        existing.maxFrp = Math.max(existing.maxFrp, fire.frp);
        existing.newestAcqMs = Math.max(existing.newestAcqMs, fire.acqMs);
        if (fire.night) existing.night += 1;
        cells.set(key, existing);
      }

      sorted = [...cells.values()].sort((a, b) => heatScore(b) - heatScore(a));
      _cellCacheByGrid.set(gridDegrees, sorted);
    }

    if (!bounds) return sorted.slice(0, lod.maxCells);
    const clipped = [];
    for (const cell of sorted) {
      if (!cellIntersectsBounds(cell, gridDegrees, bounds)) continue;
      clipped.push(cell);
      if (clipped.length >= lod.maxCells) break;
    }
    return clipped;
  }

  function renderCells(cells, lod, bounds) {
    ensureDetectionCollections();
    _dataSource.entities.removeAll();
    if (_billboards) _billboards.removeAll();
    _pickIndexById.clear();
    _cullPositions.length = 0;
    _cellCount = cells.length;
    const maxScore = Math.max(1, ...cells.map(heatScore));

    _labelCandidates = [];
    _labelLodDistance = lod.labelDistance;

    for (const cell of cells) {
      const score = heatScore(cell);
      const normalized = Math.min(1, Math.sqrt(score / maxScore));
      const alpha = 0.16 + normalized * 0.5;
      const color = heatColor(normalized, alpha);
      const centerLon = cell.lonCell + lod.gridDegrees / 2;
      const centerLat = cell.latCell + lod.gridDegrees / 2;
      const position = Cesium.Cartesian3.fromDegrees(centerLon, centerLat, 0);

      _dataSource.entities.add({
        rectangle: {
          coordinates: Cesium.Rectangle.fromDegrees(
            cell.lonCell,
            cell.latCell,
            cell.lonCell + lod.gridDegrees,
            cell.latCell + lod.gridDegrees
          ),
          material: new Cesium.ColorMaterialProperty(color),
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        },
        position,
        properties: {
          count: cell.count,
          intensity: score,
          maxFrp: cell.maxFrp,
          night: cell.night,
        },
      });

      _labelCandidates.push({
        position,
        cullPosition: cellCullPosition(centerLon, centerLat),
        fire: null,
        cell,
        accent: cellAccent(normalized),
      });
    }

    rebuildAmbientLabels();
    refreshContextRegistrations(topFiresWithinBounds(bounds));
  }

  function renderDetections(lod, bounds) {
    ensureDetectionCollections();
    _dataSource.entities.removeAll();
    if (!_billboards) return;
    _billboards.removeAll();
    _pickIndexById.clear();
    _cullPositions.length = 0;

    let candidates;
    if (bounds) {

      candidates = [];
      for (const fire of _firesByFrp) {
        if (!boundsContainPoint(bounds, fire.lat, fire.lon)) continue;
        candidates.push(fire);
        if (candidates.length >= lod.maxDetections) break;
      }
    } else {

      candidates = _firesByFrp.slice(0, lod.maxDetections);
    }

    _cellCount = candidates.length;
    _labelCandidates = [];
    _labelLodDistance = lod.labelDistance;

    for (const fire of candidates) {
      const coreSize = frpPixelSize(fire.frp);
      const position = firePosition(fire);
      const cullPosition = fireCullPosition(fire);
      const pickId = `firms-${fire.index}`;
      _pickIndexById.set(pickId, fire);
      _cullPositions.push(cullPosition);
      _billboards.add({
        id: pickId,
        position,
        image: glowSprite(detectionColorStop(fire), sizeBucket(coreSize)),
        verticalOrigin: Cesium.VerticalOrigin.CENTER,
        horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });

      _labelCandidates.push({ position, cullPosition, fire, cell: null });
    }

    refreshHorizonCulling();
    rebuildAmbientLabels();
    refreshContextRegistrations(candidates.slice(0, CONTEXT_TOP_N));

    if (lod.id === 'close') {

      warmFireAnchorFloors(candidates).then((warmed) => {
        if (!warmed || !_enabled || !_viewer) return;
        const currentLod = LOD_LEVELS[_currentLodIndex];
        if (!currentLod || currentLod.mode !== 'detections') return;
        renderCurrentLod(true);
      });
    }
  }

  function rebuildAmbientLabels() {
    if (!_viewer) return;
    const scene = _viewer.scene;
    const now = Date.now();
    const entries = [];

    const accepted = [];

    const occluder = fireHorizonOccluder();
    const beyondHorizon = (position) => (
      occluder ? occluder.isPointVisible(position) !== true : false
    );
    _fireByCardId.clear();

    if (_selectedFire) {
      const selectedCard = buildSelectedFireCard(_selectedFire, now);
      _fireByCardId.set(selectedCard.id, _selectedFire);
      entries.push(selectedCard);
      const screen = Cesium.SceneTransforms.worldToWindowCoordinates(
        scene,
        firePosition(_selectedFire),
        scratchWindowCoord
      );

      if (screen && !beyondHorizon(fireCullPosition(_selectedFire))) {
        accepted.push({ x: screen.x, y: screen.y });
      }
    }

    const width = scene.canvas.clientWidth;
    const height = scene.canvas.clientHeight;
    let ambientCount = 0;

    for (const candidate of _labelCandidates) {
      if (ambientCount >= MAX_AMBIENT_LABELS) break;
      if (candidate.fire && candidate.fire === _selectedFire) continue;

      if (beyondHorizon(candidate.cullPosition || candidate.position)) continue;
      const screen = Cesium.SceneTransforms.worldToWindowCoordinates(
        scene,
        candidate.position,
        scratchWindowCoord
      );
      if (!screen) continue;
      if (screen.x < -LABEL_VIEW_MARGIN_PX || screen.x > width + LABEL_VIEW_MARGIN_PX
        || screen.y < -LABEL_VIEW_MARGIN_PX || screen.y > height + LABEL_VIEW_MARGIN_PX) continue;
      if (!screenSeparated(accepted, screen)) continue;
      accepted.push({ x: screen.x, y: screen.y });
      ambientCount += 1;
      const card = candidate.fire
        ? buildFireCard(candidate, now)
        : buildCellCard(candidate, now);
      if (candidate.fire) _fireByCardId.set(card.id, candidate.fire);
      entries.push(card);
    }

    overlayHost.setEntries(
      FIRMS_OVERLAY_SOURCE_ID,
      entries.map((entry) => {
        const card = applyFirmsOverlayPolicy(entry, _labelLodDistance);
        if (!card.interactive) return card;
        return {
          ...card,
          accessibilityLabel: `Focus fire detection ${card.title}, ${card.details.join(', ')}`,
          activate: () => {
            const fire = _fireByCardId.get(card.id);
            if (!fire) return false;
            selectAndFocusFire(fire);
            return true;
          },
        };
      }),
      {
        cohortLimit: FIRMS_AMBIENT_COHORT_LIMIT,
        collisionCapacity: FIRMS_AMBIENT_COHORT_LIMIT,
        moving: false,
      },
    );
  }

  function installClickHandler() {
    if (_clickHandler || !_viewer) return;
    _clickHandler = screenSpaceEventHandlerFactory(_viewer);
    _clickHandler.setInputAction((click) => {
      const picked = _viewer.scene.pick(click.position);
      const fire = pickedFire(picked);
      if (fire) {
        selectAndFocusFire(fire);
        return;
      }

      if (picked) {
        const pickedId = resolvePickId(picked);
        if (pickedId && isOwnedByOtherLayer(id, pickedId)) return;
      }
      const cardHit = overlayHost.hitTest?.(click.position?.x, click.position?.y, {
        sourceId: FIRMS_OVERLAY_SOURCE_ID,
      });
      if (cardHit) {
        const carded = _fireByCardId.get(cardHit.entryId);
        if (carded) selectAndFocusFire(carded);
        return;
      }
      clearFireSelection();
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  }

  function removeClickHandler() {
    if (_clickHandler) {
      _clickHandler.destroy();
      _clickHandler = null;
    }
  }

  function selectAndFocusFire(fire) {
    selectFire(fire);
    requestWorldFocus({
      kind: 'fire',
      id: fireDetectionKey(fire),
      label: 'FIRE',
      position: firePosition(fire),
    });
  }

  function pickedFire(picked) {
    if (!picked) return null;
    const primitiveId = picked.primitive?.id;
    if (typeof primitiveId === 'string' && _pickIndexById.has(primitiveId)) {
      return _pickIndexById.get(primitiveId);
    }
    if (typeof picked.id === 'string' && _pickIndexById.has(picked.id)) {
      return _pickIndexById.get(picked.id);
    }
    return null;
  }

  function selectFire(fire) {
    _selectedFire = fire;
    try {
      registerFireContext(fire);
      _contextIds.add(fireDetectionKey(fire));
      selectEntityContext(fire.contextEntity);
    } catch {

    }
    rebuildAmbientLabels();
  }

  function clearFireSelection() {
    if (!_selectedFire) return;
    _selectedFire = null;
    clearSelectedEntityContextForLayer(id);
    rebuildAmbientLabels();
  }

  function installMoveEndWatcher() {
    if (_moveEndRemover || !_viewer) return;
    _moveEndRemover = _viewer.camera.moveEnd.addEventListener(() => {
      if (!_enabled) return;

      refreshHorizonCulling();
      if (_loading) return;
      rebuildAmbientLabels();
    });
  }

  function removeMoveEndWatcher() {
    if (_moveEndRemover) {
      _moveEndRemover();
      _moveEndRemover = null;
    }
  }

  function refreshContextRegistrations(fires) {
    let store = null;
    try {
      store = getContextStore();
    } catch {
      return;
    }

    const nextIds = new Set();
    for (const fire of fires) {
      nextIds.add(registerFireContext(fire));
    }

    if (_selectedFire) {
      nextIds.add(registerFireContext(_selectedFire));
    }

    for (const staleId of _contextIds) {
      if (!nextIds.has(staleId)) store.entities.delete(staleId);
    }
    _contextIds = nextIds;
  }

  function registerFireContext(fire) {
    const recordId = fireDetectionKey(fire);
    if (!fire.contextEntity) {
      fire.contextEntity = {
        show: true,
      };
    }

    fire.contextEntity.__localBaseCartesian = firePosition(fire);
    registerEntityContext(fire.contextEntity, {
      id: recordId,
      layerId: id,
      layerName: name,
      source: 'NASA FIRMS',
      dataSource: _dataSource,
      label: `Fire · FRP ${formatFrp(fire.frp)} MW`,
      latitude: fire.lat,
      longitude: fire.lon,
      properties: {
        frp: fire.frp,
        confidence: confidenceBucket(fire.confidence),
        age: fire.acqMs > 0 ? formatAge(Date.now() - fire.acqMs) : 'unknown',
        sensor: fire.sensor || 'unknown',
      },
    });
    return recordId;
  }

  function clearContextRegistrations() {
    if (!_contextIds.size) return;
    try {
      const store = getContextStore();
      for (const recordId of _contextIds) store.entities.delete(recordId);
    } catch {

    }
    _contextIds = new Set();
  }

  function topFiresWithinBounds(bounds, limit = CONTEXT_TOP_N) {
    if (!bounds) return _firesByFrp.slice(0, limit);
    const top = [];
    for (const fire of _firesByFrp) {
      if (!boundsContainPoint(bounds, fire.lat, fire.lon)) continue;
      top.push(fire);
      if (top.length >= limit) break;
    }
    return top;
  }

  function ensureDetectionCollections() {
    if (!_viewer || _billboards) return;
    _billboards = new Cesium.BillboardCollection({
      scene: _viewer.scene,
      blendOption: Cesium.BlendOption.TRANSLUCENT,
    });
    _billboards.show = _enabled;
    _viewer.scene.primitives.add(_billboards);
    registerSpriteCollection('firms', _billboards);
    restoreSpriteOrder(_viewer);
    overlayHost.setVisible(FIRMS_OVERLAY_SOURCE_ID, _enabled);
  }

  function removeDetectionCollections(viewer) {
    const scene = viewer?.scene || _viewer?.scene;
    if (scene && !scene.isDestroyed?.()) {
      try {
        if (_billboards) scene.primitives.remove(_billboards);
      } catch {                         }
    }
    _billboards = null;
    overlayHost.clearSource(FIRMS_OVERLAY_SOURCE_ID);
    overlayHost.setVisible(FIRMS_OVERLAY_SOURCE_ID, false);
  }

  function fireHorizonOccluder() {
    const camera = _viewer?.camera?.positionWC ? _viewer.camera : _viewer?.scene?.camera;
    if (!camera?.positionWC) return null;
    return horizonOccluder(camera);
  }

  function refreshHorizonCulling() {
    if (!_billboards || !_billboards.length) return;
    applyHorizonCull(_billboards, fireHorizonOccluder(), _cullPositions);
  }

  function cameraHeight() {
    return _viewer?.camera?.positionCartographic?.height ?? Number.POSITIVE_INFINITY;
  }

  function rawLodIndex(height) {
    const index = LOD_LEVELS.findIndex((level) => height >= level.minHeight);
    return index === -1 ? LOD_LEVELS.length - 1 : index;
  }

  function selectLodIndex(height) {
    const raw = rawLodIndex(height);
    if (_currentLodIndex < 0 || raw === _currentLodIndex) return raw;
    let index = _currentLodIndex;

    while (index > raw && height >= LOD_LEVELS[index - 1].minHeight * (1 + LOD_HYSTERESIS)) index -= 1;

    while (index < raw && height <= LOD_LEVELS[index].minHeight * (1 - LOD_HYSTERESIS)) index += 1;
    return index;
  }

  function computeViewRect() {
    try {
      const rect = _viewer?.camera?.computeViewRectangle(
        _viewer?.scene?.globe?.ellipsoid,
        scratchViewRect
      );
      return rect || null;
    } catch {
      return null;
    }
  }

  function viewChangedEnough(viewRect) {
    if (!viewRect) return false;
    if (!_lastViewRect) return true;
    const lastWidth = Cesium.Rectangle.computeWidth(_lastViewRect);
    const lastHeight = Cesium.Rectangle.computeHeight(_lastViewRect);
    const width = Cesium.Rectangle.computeWidth(viewRect);
    const height = Cesium.Rectangle.computeHeight(viewRect);
    if (width > lastWidth * 1.3 || width < lastWidth * 0.75) return true;
    if (height > lastHeight * 1.3 || height < lastHeight * 0.75) return true;
    const lastCenter = Cesium.Rectangle.center(_lastViewRect, scratchCenterA);
    const center = Cesium.Rectangle.center(viewRect, scratchCenterB);
    const latShift = Math.abs(center.latitude - lastCenter.latitude);
    let lonShift = Math.abs(center.longitude - lastCenter.longitude);
    if (lonShift > Math.PI) lonShift = Cesium.Math.TWO_PI - lonShift;
    return latShift > lastHeight * VIEW_PADDING * 0.6 || lonShift > lastWidth * VIEW_PADDING * 0.6;
  }

  function installLodWatcher() {
    if (_preRenderRemover || !_viewer) return;

    if (!_moveEndSettleRemover) {
      _moveEndSettleRemover = _viewer.camera.moveEnd.addEventListener(() => {
        if (!_enabled) return;
        setTimeout(() => governorRequestRender('firms-lod-settle'), LOD_CHECK_MS + 40);
      });
    }
    _preRenderRemover = _viewer.scene.preRender.addEventListener(() => {

      if (!_enabled) return;
      const now = performance.now();
      if (now - _lastLodCheck < LOD_CHECK_MS) return;
      _lastLodCheck = now;

      const camera = _viewer.camera;
      if (_camSnapValid
        && Cesium.Cartesian3.equalsEpsilon(camera.positionWC, _camPos, 0, 0.5)
        && Cesium.Cartesian3.equalsEpsilon(camera.directionWC, _camDir, 0, 1e-7)) {
        return;
      }
      Cesium.Cartesian3.clone(camera.positionWC, _camPos);
      Cesium.Cartesian3.clone(camera.directionWC, _camDir);
      _camSnapValid = true;

      const rebuilt = (_fires.length && !_loading) ? renderCurrentLod(false) : false;
      if (!rebuilt) refreshHorizonCulling();
    });
  }

  function removeLodWatcher() {
    if (_preRenderRemover) {
      _preRenderRemover();
      _preRenderRemover = null;
    }
    if (_moveEndSettleRemover) {
      _moveEndSettleRemover();
      _moveEndSettleRemover = null;
    }
  }
}

function paddedDegreeBounds(rect) {
  const width = Cesium.Rectangle.computeWidth(rect);
  const height = Cesium.Rectangle.computeHeight(rect);
  if (width >= Math.PI * 1.85) return null;
  const padLon = width * VIEW_PADDING;
  const padLat = height * VIEW_PADDING;
  const south = Math.max(-Cesium.Math.PI_OVER_TWO, rect.south - padLat);
  const north = Math.min(Cesium.Math.PI_OVER_TWO, rect.north + padLat);
  let west = rect.west - padLon;
  let east = rect.east + padLon;
  let wraps;
  if (width + padLon * 2 >= Cesium.Math.TWO_PI) {
    west = -Math.PI;
    east = Math.PI;
    wraps = false;
  } else {
    west = Cesium.Math.negativePiToPi(west);
    east = Cesium.Math.negativePiToPi(east);
    wraps = west > east;
  }
  return {
    west: Cesium.Math.toDegrees(west),
    south: Cesium.Math.toDegrees(south),
    east: Cesium.Math.toDegrees(east),
    north: Cesium.Math.toDegrees(north),
    wraps,
  };
}

function boundsContainPoint(bounds, lat, lon) {
  if (lat < bounds.south || lat > bounds.north) return false;
  if (bounds.wraps) return lon >= bounds.west || lon <= bounds.east;
  return lon >= bounds.west && lon <= bounds.east;
}

function cellIntersectsBounds(cell, gridDegrees, bounds) {
  if (cell.latCell + gridDegrees < bounds.south || cell.latCell > bounds.north) return false;
  const west = cell.lonCell;
  const east = cell.lonCell + gridDegrees;
  if (bounds.wraps) return east >= bounds.west || west <= bounds.east;
  return east >= bounds.west && west <= bounds.east;
}

function heatScore(cell) {
  return cell.intensity + cell.count * 0.8 + cell.night * 0.6 + cell.maxFrp * 0.12;
}

function heatColor(value, alpha) {
  if (value > 0.72) return Cesium.Color.RED.withAlpha(alpha);
  if (value > 0.42) return Cesium.Color.ORANGE.withAlpha(alpha);
  return Cesium.Color.YELLOW.withAlpha(alpha);
}

function detectionColorStop(fire) {
  const heat = Math.min(1, Math.sqrt(Math.max(0, fire.frp) / 150) * 0.85 + fire.confidence * 0.15);
  if (heat > 0.72) return DETECTION_COLOR_STOPS[0];
  if (heat > 0.42) return DETECTION_COLOR_STOPS[1];
  return DETECTION_COLOR_STOPS[2];
}

function frpPixelSize(frp) {
  return Math.max(8, Math.min(28, Math.round(8 + Math.sqrt(Math.max(0, frp)) * 2)));
}

function sizeBucket(coreSize) {
  return Math.max(8, Math.min(28, Math.round(coreSize / 2) * 2));
}

function glowSprite(stop, corePx) {
  const key = `${stop.name}:${corePx}`;
  const cached = glowSpriteCache.get(key);
  if (cached) return cached;

  const dimension = corePx * 2;
  const canvas = document.createElement('canvas');
  canvas.width = dimension;
  canvas.height = dimension;
  const context = canvas.getContext('2d');
  if (!context) return '';
  const radius = dimension / 2;
  const rgb = [
    Math.round(stop.color.red * 255),
    Math.round(stop.color.green * 255),
    Math.round(stop.color.blue * 255),
  ].join(',');
  const gradient = context.createRadialGradient(radius, radius, 0, radius, radius, radius);
  gradient.addColorStop(0, 'rgba(255,255,235,0.95)');
  gradient.addColorStop(0.25, `rgba(${rgb},0.9)`);
  gradient.addColorStop(0.55, `rgba(${rgb},0.35)`);
  gradient.addColorStop(1, `rgba(${rgb},0)`);
  context.fillStyle = gradient;
  context.fillRect(0, 0, dimension, dimension);

  const dataUrl = canvas.toDataURL('image/png');
  glowSpriteCache.set(key, dataUrl);
  return dataUrl;
}

function firePosition(fire) {
  const height = fireAnchorHeight(fire.lat, fire.lon);
  if (!fire.position || fire.positionHeight !== height) {
    fire.position = Cesium.Cartesian3.fromDegrees(fire.lon, fire.lat, height);
    fire.positionHeight = height;
  }
  return fire.position;
}

export function fireCullPosition(fire) {
  const position = firePosition(fire);
  if (fire.positionHeight >= CULL_LIFT_THRESHOLD_M) return position;
  if (!fire.cullPosition) {
    fire.cullPosition = Cesium.Cartesian3.fromDegrees(fire.lon, fire.lat, CULL_LIFT_M);
  }
  return fire.cullPosition;
}

function cellCullPosition(lon, lat) {
  return Cesium.Cartesian3.fromDegrees(lon, lat, CULL_LIFT_M);
}

export function applyHorizonCull(billboards, occluder, cullPositions = null) {
  if (!billboards || typeof billboards.get !== 'function') return 0;
  if (typeof occluder?.isPointVisible !== 'function') return 0;
  const total = Number(billboards.length) || 0;
  let visibleCount = 0;
  for (let i = 0; i < total; i += 1) {
    const billboard = billboards.get(i);
    if (!billboard) continue;
    const point = (cullPositions && cullPositions[i]) || billboard.position;
    const visible = occluder.isPointVisible(point) === true;
    if (billboard.show !== visible) billboard.show = visible;
    if (visible) visibleCount += 1;
  }
  return visibleCount;
}

function screenSeparated(accepted, screen) {
  const minSq = LABEL_MIN_SEP_PX * LABEL_MIN_SEP_PX;
  for (let i = 0; i < accepted.length; i += 1) {
    const dx = screen.x - accepted[i].x;
    const dy = screen.y - accepted[i].y;
    if (dx * dx + dy * dy < minSq) return false;
  }
  return true;
}

export function buildSelectedFireCard(fire, nowMs) {
  const meta = [`${confidenceBucket(fire.confidence)} conf`];
  if (fire.acqMs > 0) {
    const age = formatAge(nowMs - fire.acqMs);
    if (age) meta.push(`${age} ago`);
  }
  const sat = satelliteShortName(fire.satellite);
  meta.push(sat ? `${fire.sensor || 'VIIRS'} ${sat}` : (fire.sensor || 'sensor n/a'));
  return {
    id: `selected-fire:${fireDetectionKey(fire)}`,
    actionable: true,
    position: firePosition(fire),

    cullPosition: fireCullPosition(fire),
    gapPx: frpPixelSize(fire.frp),
    accent: accentForSeverity(detectionColorStop(fire).name),
    title: `FIRE · ${formatFrp(fire.frp)} MW`,
    details: [
      meta.join(' · '),
      formatLatLon(fire.lat, fire.lon) + (fire.night ? ' · NIGHT' : ''),
    ],
    selected: true,
    priority: Number.MAX_SAFE_INTEGER,
  };
}

export function buildFireCard(candidate, nowMs) {
  const fire = candidate.fire;
  const meta = [confidenceBucket(fire.confidence)];
  if (fire.acqMs > 0) {
    const age = formatAge(nowMs - fire.acqMs);
    if (age) meta.push(age);
  }
  const sat = satelliteShortName(fire.satellite) || fire.sensor;
  if (sat) meta.push(sat);
  return {
    id: `fire:${fireDetectionKey(fire)}`,
    actionable: true,
    position: candidate.position,
    cullPosition: candidate.cullPosition || candidate.position,
    gapPx: frpPixelSize(fire.frp),
    accent: accentForSeverity(detectionColorStop(fire).name),
    title: `▲ ${formatFrp(fire.frp)} MW`,
    details: [meta.join(' · ')],
    selected: false,
    priority: Number(fire.frp) || 0,
  };
}

export function buildCellCard(candidate, nowMs) {
  const cell = candidate.cell;
  const noun = cell.count === 1 ? 'FIRE' : 'FIRES';
  const parts = [`max ${formatFrp(cell.maxFrp)} MW`];
  if (cell.newestAcqMs > 0) {
    const age = formatAge(nowMs - cell.newestAcqMs);
    if (age) parts.push(`new ${age}`);
  }
  return {
    id: `cell:${cell.latCell ?? 'x'}:${cell.lonCell ?? 'x'}`,
    position: candidate.position,
    cullPosition: candidate.cullPosition || candidate.position,
    gapPx: 10,
    accent: candidate.accent || accentForSeverity('yellow'),
    title: `${cell.count} ${noun}`,
    details: [parts.join(' · ')],
    selected: false,
    priority: Number(cell.maxFrp) || 0,
  };
}

export function applyFirmsOverlayPolicy(card, fadeDistance) {
  const selected = card?.selected === true;
  const rawGap = Number(card?.gapPx) || 10;
  const gapPx = Math.max(12, rawGap + 8);
  return {
    ...card,
    variant: selected ? 'selected' : 'card',
    protected: selected,
    collisionGroup: 'ambient-card',
    cardStyle: 'tactical',
    gapPx,
    leaderOffsetPx: Math.max(2, gapPx - 6),
    verticalOnly: true,
    viewportMargin: 4,
    maxDistance: selected ? Number.POSITIVE_INFINITY : fadeDistance,
    distanceFadeStartRatio: 0.7,
    edgeFade: 'keyhole',
    horizonCull: true,
    terrainOcclusion: false,

    interactive: card?.actionable === true,
  };
}

function cellAccent(normalized) {
  if (normalized > 0.72) return accentForSeverity('red');
  if (normalized > 0.42) return accentForSeverity('orange');
  return accentForSeverity('yellow');
}

function formatLatLon(lat, lon) {
  const latPart = `${Math.abs(lat).toFixed(3)}°${lat >= 0 ? 'N' : 'S'}`;
  const lonPart = `${Math.abs(lon).toFixed(3)}°${lon >= 0 ? 'E' : 'W'}`;
  return `${latPart} ${lonPart}`;
}

function formatFrp(frp) {
  return frp >= 10 ? frp.toFixed(0) : frp.toFixed(1);
}

function formatAge(deltaMs) {
  if (!Number.isFinite(deltaMs) || deltaMs < 0) return '';
  const hours = deltaMs / 3600000;
  if (hours < 1) return '<1h';
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

function formatAgoMinutes(deltaMs) {
  if (!Number.isFinite(deltaMs) || deltaMs < 0) return 'just now';
  const minutes = Math.floor(deltaMs / 60000);
  if (minutes < 1) return '<1m ago';
  if (minutes < 90) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

function confidenceBucket(confidence) {
  if (confidence >= 0.75) return 'high';
  if (confidence >= 0.45) return 'nominal';
  return 'low';
}
