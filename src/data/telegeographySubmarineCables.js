import * as Cesium from 'cesium';
import {
  clearOverlaySource,
  setOverlayEntries,
  setOverlaySourceVisible,
} from '../overlays/worldOverlay.js';

// NOT covered by this project's MIT license — see DATA_SOURCES.md. Commercial
// users must remove this dataset or obtain a license from TeleGeography.
const cableUrl = new URL(
  './local_data/telegeography_submarine_cables/cable-geo.json',
  import.meta.url,
).href;
const landingPointUrl = new URL(
  './local_data/telegeography_submarine_cables/landing-point-geo.json',
  import.meta.url,
).href;

const BASE_CABLE_COLOR = '#39d5ff';
const BASE_LANDING_COLOR = '#8fffd2';
const STEM_TARGET_PX = 66;
const CABLE_REFERENCE_LABEL_MAX_DISTANCE_M = 9000000;

export const CABLE_REFERENCE_LABEL_WINNER_CAP = 160;

export const CABLE_OVERLAY_SOURCE_ID = 'telegeography-submarine-cables';

export const CABLE_OVERLAY_COLLISION_CAPACITY = 96;

export const CABLE_STEM_TIP_EPSILON_M = 0.5;
const CABLE_STEM_TIP_EPSILON_SQ = CABLE_STEM_TIP_EPSILON_M ** 2;

export const CABLE_SWEEP_MOTION_PROBE_INTERVAL_MS = 2000;

export const CABLE_SWEEP_MOTION_EPSILON_M = 250;

export const CABLE_LABEL_DEPTH_DECISION = Object.freeze({
  option: 2,
  decidedAt: '2026-08-18',
  supersedes: '2026-08-02',
  depthTested: false,
});

const DEFAULT_OVERLAY_HOST = Object.freeze({
  clearSource: clearOverlaySource,
  setEntries: setOverlayEntries,
  setVisible: setOverlaySourceVisible,
});

export default createTeleGeographySubmarineCableLayer();

export function selectCableReferenceLabelWinners(
  records,
  limit = CABLE_REFERENCE_LABEL_WINNER_CAP,
) {
  const cap = Math.max(0, Math.min(
    CABLE_REFERENCE_LABEL_WINNER_CAP,
    Math.floor(Number(limit) || 0),
  ));
  if (!Array.isArray(records) || cap === 0) return [];
  return records
    .filter((record) => record?.visible === true
      && record.label
      && Number.isFinite(record.distanceM)
      && record.distanceM <= CABLE_REFERENCE_LABEL_MAX_DISTANCE_M)
    .sort((a, b) => a.distanceM - b.distanceM
      || String(a.entity?.id || '').localeCompare(String(b.entity?.id || '')))
    .slice(0, cap);
}

export function cableReferencePriority(distanceM) {
  const distance = Number.isFinite(distanceM) ? Math.max(0, distanceM) : CABLE_REFERENCE_LABEL_MAX_DISTANCE_M;
  return 1000 - Math.round(distance / 50000);
}

export function createCableOverlayEntry(record) {
  const kind = record?.kind === 'landing-point' ? 'landing-point' : 'cable';
  return {
    id: String(record?.id || ''),
    position: record?.tip,
    variant: 'label',
    title: String(record?.label || ''),
    accent: kind === 'cable' ? BASE_CABLE_COLOR : BASE_LANDING_COLOR,
    priority: cableReferencePriority(record?.distanceM),
    collisionGroup: 'ambient-label',
    paintLane: 'ambient-label',
    interactive: false,
    minDistance: 0,
    maxDistance: CABLE_REFERENCE_LABEL_MAX_DISTANCE_M,
    distanceFadeStartRatio: 0.7,

    distanceScale: {
      near: 250000,
      nearValue: 1,
      far: 9000000,
      farValue: 0.62,
    },
    edgeFade: 'keyhole',
    horizonCull: true,
    terrainOcclusion: false,
    gapPx: 14,
    verticalOnly: true,
    placement: 'above',
  };
}

export function createCableOverlayPublisher({
  sourceId = CABLE_OVERLAY_SOURCE_ID,
  host = DEFAULT_OVERLAY_HOST,
} = {}) {
  let visible = false;
  let published = false;
  const sourceOptions = {
    cohortLimit: CABLE_REFERENCE_LABEL_WINNER_CAP,
    collisionCapacity: CABLE_OVERLAY_COLLISION_CAPACITY,
    moving: false,
  };

  return {
    show() {
      if (visible) return;
      visible = true;
      host.setVisible(sourceId, true);
    },
    publish(entries) {
      if (!visible) return;
      host.setEntries(sourceId, entries, sourceOptions);
      published = entries.length > 0;
    },
    hide() {
      if (published) host.clearSource(sourceId);
      if (visible) host.setVisible(sourceId, false);
      visible = false;
      published = false;
    },
  };
}

const CABLE_GLOBE_STACK_IDS = Object.freeze(
  new Set(['bing-aerial', 'bing-labels', 'esri-imagery', 'osm']),
);

export function cableClassificationTypeForStack(activeId) {
  if (activeId === 'photoreal') return Cesium.ClassificationType.CESIUM_3D_TILE;
  if (CABLE_GLOBE_STACK_IDS.has(activeId)) return Cesium.ClassificationType.TERRAIN;
  return Cesium.ClassificationType.BOTH;
}

export function cableClassificationTypeForScene(scene) {
  if (!scene?.globe) return Cesium.ClassificationType.BOTH;
  return scene.globe.show === false
    ? Cesium.ClassificationType.CESIUM_3D_TILE
    : Cesium.ClassificationType.TERRAIN;
}

const MARKER_COLLECTION_EXPECTATIONS = Object.freeze([
  Object.freeze({ key: '_billboardCollection', type: Cesium.BillboardCollection }),
  Object.freeze({ key: '_pointCollection', type: Cesium.PointPrimitiveCollection }),
]);

function probeTranslucentMarkerBlend(dataSource) {
  const cluster = dataSource?.clustering;
  if (!cluster) return { ready: [], pending: 0, invariantFailed: true };
  const ready = [];
  let pending = 0;
  let invariantFailed = false;
  for (const { key, type } of MARKER_COLLECTION_EXPECTATIONS) {
    if (!(key in cluster)) {
      invariantFailed = true;
      continue;
    }
    const collection = cluster[key];
    if (collection === undefined || collection === null) {
      pending++;
      continue;
    }
    if (!(collection instanceof type) || !('blendOption' in collection)) {
      invariantFailed = true;
      continue;
    }
    ready.push(collection);
  }

  if (invariantFailed) return { ready: [], pending: 0, invariantFailed: true };
  return { ready, pending, invariantFailed: false };
}

function commitTranslucentMarkerBlend(probe) {
  for (const collection of probe.ready) {
    if (collection.blendOption !== Cesium.BlendOption.TRANSLUCENT) {
      collection.blendOption = Cesium.BlendOption.TRANSLUCENT;
    }
  }
  return { applied: probe.ready.length, pending: probe.pending, invariantFailed: false };
}

export function applyTranslucentMarkerBlend(dataSource) {
  const probe = probeTranslucentMarkerBlend(dataSource);
  if (probe.invariantFailed) return { applied: 0, pending: 0, invariantFailed: true };
  return commitTranslucentMarkerBlend(probe);
}

function defaultSweepClock() {
  return (typeof performance === 'object' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

export function createCableReferenceSweepGate({
  now = defaultSweepClock,
  probeIntervalMs = CABLE_SWEEP_MOTION_PROBE_INTERVAL_MS,
  motionEpsilonM = CABLE_SWEEP_MOTION_EPSILON_M,
} = {}) {
  const motionEpsilonSq = motionEpsilonM ** 2;

  const lastSweptPosition = new Cesium.Cartesian3();
  let hasSweptPosition = false;
  let dirty = true;
  let lastProbeAt = -Infinity;

  function accept(camera, time) {
    lastProbeAt = time;
    const position = camera?.positionWC;
    hasSweptPosition = Boolean(position);
    if (position) Cesium.Cartesian3.clone(position, lastSweptPosition);
    return true;
  }

  return {
    markDirty() { dirty = true; },

    shouldRun(camera) {
      if (dirty) {
        dirty = false;
        return accept(camera, now());
      }
      if (!camera) return false;

      const time = now();
      if (time - lastProbeAt < probeIntervalMs) return false;
      lastProbeAt = time;
      const position = camera.positionWC;
      if (!position) return false;
      if (hasSweptPosition
        && Cesium.Cartesian3.distanceSquared(position, lastSweptPosition) <= motionEpsilonSq) {
        return false;
      }
      return accept(camera, time);
    },
    reset() {
      dirty = true;
      lastProbeAt = -Infinity;
      hasSweptPosition = false;
    },
  };
}

export function updateCableReferenceStem(record, cameraPositionWC, canvasHeight, fov) {
  const distance = Cesium.Cartesian3.distance(cameraPositionWC, record.base);
  const effectiveDistance = Math.max(distance, 5000);
  const height = canvasHeight || 1080;
  const fieldOfView = fov || (Math.PI / 3);
  const metersPerPixelFactor = 2 * Math.tan(fieldOfView / 2) / height;
  const tipHeight = Math.max(
    700,
    Math.min(85000, effectiveDistance * metersPerPixelFactor * STEM_TARGET_PX),
  );
  Cesium.Cartesian3.fromDegrees(
    record.reference.lon,
    record.reference.lat,
    tipHeight,
    Cesium.Ellipsoid.WGS84,
    record.nextTip,
  );
  if (Cesium.Cartesian3.distanceSquared(record.tip, record.nextTip) <= CABLE_STEM_TIP_EPSILON_SQ) {
    return false;
  }
  Cesium.Cartesian3.clone(record.nextTip, record.tip);
  record.stemPositionBufferIndex = 1 - record.stemPositionBufferIndex;
  const stemPositions = record.stemPositionBuffers[record.stemPositionBufferIndex];
  stemPositions[0] = record.base;
  stemPositions[1] = record.tip;
  record.entity.position.setValue(record.tip);
  record.entity.polyline.positions.setValue(stemPositions);
  return true;
}

export function createTeleGeographySubmarineCableLayer({
  overlayHost = DEFAULT_OVERLAY_HOST,
  screenSpaceEventHandlerFactory = (canvas) => new Cesium.ScreenSpaceEventHandler(canvas),
  mapStackEventTarget = typeof window !== 'undefined' ? window : null,

  sweepClock = defaultSweepClock,
} = {}) {
  let _viewer = null;
  let _enabled = false;
  let _loading = false;
  let _loaded = false;
  let _count = 0;
  let _error = null;
  let _lastUpdate = null;
  let _loadingLabel = '';
  let _abort = null;

  let _loadGeneration = 0;
  let _cableDataSource = null;
  let _landingDataSource = null;
  let _referenceDataSource = null;
  let _referenceRecords = [];
  let _surfaceRecords = [];
  let _clickHandler = null;
  let _preRenderRemover = null;
  let _moveEndRemover = null;
  let _mapStackListener = null;

  let _classificationType = Cesium.ClassificationType.BOTH;

  let _markerBlendDone = false;
  let _markerBlendInvariantWarned = false;
  let _pickByEntity = new WeakMap();
  let _referenceLabelCount = 0;
  const _referenceSweepGate = createCableReferenceSweepGate({ now: sweepClock });
  const _overlayPublisher = createCableOverlayPublisher({ host: overlayHost });

  const _publishScratch = [];

  const _lastPublishedIds = [];
  const _lastPublishedPriorities = [];
  let _lastPublishedCount = -1;

  function resetPublishSignature() {
    _lastPublishedIds.length = 0;
    _lastPublishedPriorities.length = 0;
    _lastPublishedCount = -1;
  }

  const cableColor = Cesium.Color.fromCssColorString(BASE_CABLE_COLOR);
  const cableOutline = Cesium.Color.BLACK.withAlpha(0.45);
  const landingColor = Cesium.Color.fromCssColorString(BASE_LANDING_COLOR);

  async function load(viewer) {
    if (_loading || _loaded) return;

    _loading = true;
    _error = null;
    _loadingLabel = 'loading...';

    const generation = ++_loadGeneration;
    const abort = new AbortController();
    _abort = abort;
    const owns = () => generation === _loadGeneration && !abort.signal.aborted;

    try {
      const [cableJson, landingJson] = await Promise.all([
        fetchJson(cableUrl, abort.signal),
        fetchJson(landingPointUrl, abort.signal),
      ]);
      if (!owns()) return;

      const cableFeatures = normalizeFeatures(cableJson, 'cable');
      const landingFeatures = normalizeFeatures(landingJson, 'landing');

      const cableDataSource = await Cesium.GeoJsonDataSource.load(
        { type: 'FeatureCollection', features: cableFeatures },
        {
          clampToGround: true,
          stroke: cableColor.withAlpha(0.95),
          fill: cableColor.withAlpha(0.18),
          strokeWidth: 2,
          markerColor: cableColor,
          markerSize: 6,
        }
      );
      if (!owns()) return;
      const landingDataSource = await Cesium.GeoJsonDataSource.load(
        { type: 'FeatureCollection', features: landingFeatures },
        {
          clampToGround: true,
          stroke: landingColor.withAlpha(0.9),
          fill: landingColor.withAlpha(0.35),
          strokeWidth: 2,
          markerColor: landingColor,
          markerSize: 6,
        }
      );
      if (!owns()) return;

      cableDataSource.name = 'TeleGeography Submarine Cables';
      landingDataSource.name = 'TeleGeography Landing Points';
      const referenceDataSource = new Cesium.CustomDataSource('TeleGeography Cable References');
      const addedSources = [cableDataSource, landingDataSource, referenceDataSource];

      const addResults = await Promise.allSettled([
        viewer.dataSources.add(cableDataSource),
        viewer.dataSources.add(landingDataSource),
        viewer.dataSources.add(referenceDataSource),
      ]);
      const rejectedAdd = addResults.find((result) => result.status === 'rejected');
      if (!owns() || rejectedAdd) {

        for (const source of addedSources) {
          try { viewer.dataSources.remove(source, true); } catch {                       }
        }
        if (owns() && rejectedAdd) throw rejectedAdd.reason;
        return;
      }

      _cableDataSource = cableDataSource;
      _landingDataSource = landingDataSource;
      _referenceDataSource = referenceDataSource;

      const cableEntities = _cableDataSource.entities.values;
      const landingEntities = _landingDataSource.entities.values;
      _pickByEntity = new WeakMap();
      _referenceRecords = [];
      _surfaceRecords = [];

      cableEntities.forEach((entity, index) => {
        const feature = cableFeatures[index];
        const reference = featureReference(feature);
        if (!reference) return;

        styleCableEntity(entity, feature);
        registerPickEntity(entity, {
          kind: 'cable',
          reference,
          label: featureLabel(feature),
        });
        _surfaceRecords.push({
          entity,
          base: Cesium.Cartesian3.fromDegrees(reference.lon, reference.lat, 0),
        });
        addReferenceStem({
          reference,
          label: featureLabel(feature),
          kind: 'cable',
          color: cableColor,
          feature,
        });
      });

      landingEntities.forEach((entity, index) => {
        const feature = landingFeatures[index];
        const reference = featureReference(feature);
        if (!reference) return;

        styleLandingEntity(entity, feature);
        registerPickEntity(entity, {
          kind: 'landing-point',
          reference,
          label: featureLabel(feature),
        });
        _surfaceRecords.push({
          entity,
          base: Cesium.Cartesian3.fromDegrees(reference.lon, reference.lat, 0),
        });
        addReferenceStem({
          reference,
          label: featureLabel(feature),
          kind: 'landing-point',
          color: landingColor,
          feature,
        });
      });

      _count = cableFeatures.length + landingFeatures.length;
      _loaded = true;
      _lastUpdate = Date.now();
      _loadingLabel = '';
      updateVisibility();
      _referenceSweepGate.markDirty();
      viewer.scene.requestRender?.();
    } catch (error) {

      if (owns() && error?.name !== 'AbortError') {
        _error = error?.message || 'TeleGeography load failed';
        console.warn('[Data:telegeography-submarine-cables]', _error, error);
      }
    } finally {

      if (generation === _loadGeneration) {
        _loading = false;
        if (_abort === abort) _abort = null;
      }
    }
  }

  function updateVisibility() {
    if (_cableDataSource) _cableDataSource.show = _enabled;
    if (_landingDataSource) _landingDataSource.show = _enabled;
    if (_referenceDataSource) _referenceDataSource.show = _enabled;
  }

  function registerPickEntity(entity, info) {
    entity.__gevTeleGeography = info;
    _pickByEntity.set(entity, info);
  }

  function styleCableEntity(entity, feature) {
    if (!entity?.polyline) return;
    const color = feature?.properties?.color
      ? Cesium.Color.fromCssColorString(String(feature.properties.color))
      : cableColor;
    entity.polyline.material = color.withAlpha(0.92);
    entity.polyline.width = 2.5;
    entity.polyline.clampToGround = true;
    entity.polyline.classificationType = _classificationType;
    entity.show = true;
  }

  function applyMarkerBlendOnce() {
    const landing = probeTranslucentMarkerBlend(_landingDataSource);
    const reference = probeTranslucentMarkerBlend(_referenceDataSource);
    if (landing.invariantFailed || reference.invariantFailed) {
      _markerBlendDone = true;
      if (!_markerBlendInvariantWarned && import.meta.env?.DEV === true) {
        _markerBlendInvariantWarned = true;
        console.error(
          '[Data:telegeography-submarine-cables] EntityCluster marker-collection '
          + 'shape changed — single-pass translucent blend skipped; markers fall '
          + 'back to Cesium\'s default two-pass blend.',
        );
      }
      return;
    }
    const landingBlend = commitTranslucentMarkerBlend(landing);
    const referenceBlend = commitTranslucentMarkerBlend(reference);
    if (landingBlend.applied > 0 && referenceBlend.applied > 0) _markerBlendDone = true;
  }

  function applyCableClassification(next) {
    if (next === undefined || next === _classificationType) return;
    _classificationType = next;
    if (!_cableDataSource) return;
    const entities = _cableDataSource.entities.values;
    for (let i = 0; i < entities.length; i++) {
      const polyline = entities[i].polyline;
      if (polyline) polyline.classificationType = next;
    }
    _viewer?.scene?.requestRender?.();
  }

  function styleLandingEntity(entity, feature) {
    if (!entity?.point) return;
    entity.point.color = landingColor.withAlpha(0.92);
    entity.point.pixelSize = feature?.properties?.is_tbd ? 6 : 7;
    entity.point.outlineColor = cableOutline;
    entity.point.outlineWidth = 1;
    entity.point.disableDepthTestDistance = 0;
    entity.show = true;
  }

  function addReferenceStem({ reference, label, kind, color, feature }) {
    if (!_referenceDataSource || !reference) return;

    const base = Cesium.Cartesian3.fromDegrees(reference.lon, reference.lat, 0);
    const tip = Cesium.Cartesian3.fromDegrees(reference.lon, reference.lat, 2500);
    const info = {
      kind,
      reference,
      label,
      featureId: feature?.id || feature?.properties?.id || null,
    };
    const pointColor = color.withAlpha(kind === 'cable' ? 0.84 : 0.94);
    const stemColor = color.withAlpha(kind === 'cable' ? 0.58 : 0.68);

    const stemPositionBuffers = [[base, tip], [base, tip]];

    const entity = _referenceDataSource.entities.add({
      id: `${kind}-reference-${_referenceRecords.length}-${info.featureId || 'feature'}`,
      position: tip,
      polyline: {
        positions: stemPositionBuffers[0],
        width: kind === 'cable' ? 2 : 2.4,
        material: new Cesium.ColorMaterialProperty(stemColor),
      },
      point: {
        pixelSize: kind === 'cable' ? 7 : 8,
        color: pointColor,
        outlineColor: Cesium.Color.BLACK.withAlpha(0.65),
        outlineWidth: 1,
        disableDepthTestDistance: 0,
      },
    });

    entity.__gevTeleGeography = info;
    _pickByEntity.set(entity, info);
    const record = {
      id: entity.id,
      entity,
      base,
      tip,
      nextTip: Cesium.Cartesian3.clone(tip),
      stemPositionBuffers,
      stemPositionBufferIndex: 0,
      reference,
      kind,
      label: clampLabel(label),
      visible: false,
      distanceM: Infinity,
      entry: null,
    };
    record.entry = createCableOverlayEntry(record);
    _referenceRecords.push(record);
  }

  function updateReferenceVisibility() {
    if (!_enabled || !_viewer?.camera) return;
    const cameraPos = _viewer.camera.positionWC;
    if (!cameraPos) return;

    const canvasHeight = _viewer.scene?.canvas?.clientHeight || 1080;
    const fov = _viewer.camera.frustum?.fov || (Math.PI / 3);
    const occluder = new Cesium.EllipsoidalOccluder(Cesium.Ellipsoid.WGS84, cameraPos);
    for (const record of _referenceRecords) {
      const visible = occluder.isPointVisible(record.base);
      record.visible = visible;
      record.distanceM = Cesium.Cartesian3.distance(cameraPos, record.base);
      if (record.entity.show !== visible) {
        record.entity.show = visible;
      }

      if (visible) updateCableReferenceStem(record, cameraPos, canvasHeight, fov);
    }
    for (const record of _surfaceRecords) {
      const visible = occluder.isPointVisible(record.base);
      if (record.entity.show !== visible) {
        record.entity.show = visible;
      }
    }
    const winners = selectCableReferenceLabelWinners(_referenceRecords);
    let changed = winners.length !== _lastPublishedCount;
    for (let i = 0; i < winners.length; i++) {
      const record = winners[i];
      const priority = cableReferencePriority(record.distanceM);
      record.entry.priority = priority;
      _publishScratch[i] = record.entry;
      if (!changed
        && (_lastPublishedIds[i] !== record.entry.id
          || _lastPublishedPriorities[i] !== priority)) {
        changed = true;
      }
    }
    _publishScratch.length = winners.length;
    _referenceLabelCount = winners.length;

    if (!_markerBlendDone) applyMarkerBlendOnce();
    if (!changed) return;
    _overlayPublisher.publish(_publishScratch);
    _lastPublishedCount = winners.length;
    for (let i = 0; i < winners.length; i++) {
      _lastPublishedIds[i] = _publishScratch[i].id;
      _lastPublishedPriorities[i] = _publishScratch[i].priority;
    }
    _lastPublishedIds.length = winners.length;
    _lastPublishedPriorities.length = winners.length;
  }

  function beginInteraction(viewer) {
    if (_clickHandler) return;
    _clickHandler = screenSpaceEventHandlerFactory(viewer.scene.canvas);
    _clickHandler.setInputAction((click) => {
      if (!_enabled) return;
      const picked = viewer.scene.pick(click.position);
      const record = resolvePickRecord(picked);
      if (!record?.reference) return;
      flyToReference(viewer, record.reference);
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  }

  function resolvePickRecord(picked) {
    if (!picked) return null;
    const primitive = picked.primitive;
    if (primitive) {
      const primitiveInfo = _pickByEntity.get(primitive);
      if (primitiveInfo) return primitiveInfo;
      if (primitive.__gevTeleGeography) return primitive.__gevTeleGeography;
      if (primitive.id && typeof primitive.id === 'object' && primitive.id.reference) {
        return primitive.id;
      }
    }

    const entity = picked.id;
    if (entity) {
      const entityInfo = _pickByEntity.get(entity);
      if (entityInfo) return entityInfo;
      if (entity.__gevTeleGeography) return entity.__gevTeleGeography;
      if (entity.id && typeof entity.id === 'object' && entity.id.reference) {
        return entity.id;
      }
    }

    return null;
  }

  function flyToReference(viewer, reference) {
    if (!viewer || !reference) return;
    const destination = Cesium.Cartesian3.fromDegrees(reference.lon, reference.lat, 6500);
    viewer.camera.cancelFlight();
    viewer.camera.flyTo({
      destination,
      orientation: {
        heading: viewer.camera.heading || 0,
        pitch: Cesium.Math.toRadians(-52),
        roll: 0,
      },
      duration: 1.35,
      easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
    });
  }

  function featureReference(feature) {
    const geometry = feature?.geometry;
    if (!geometry) return null;

    const props = feature?.properties || {};
    const propertyCoords = coordsFromProperty(props.coordinates);
    if (propertyCoords) {
      return {
        lon: propertyCoords[0],
        lat: propertyCoords[1],
      };
    }

    if (geometry.type === 'Point') {
      const coords = coordsFromPoint(geometry.coordinates);
      if (!coords) return null;
      return { lon: coords[0], lat: coords[1] };
    }

    const coords = [];
    collectLonLat(geometry.coordinates, coords);
    if (!coords.length) return null;

    let lonSum = 0;
    let latSum = 0;
    for (const [lon, lat] of coords) {
      lonSum += lon;
      latSum += lat;
    }
    return {
      lon: lonSum / coords.length,
      lat: latSum / coords.length,
    };
  }

  function coordsFromProperty(value) {
    if (!Array.isArray(value) || value.length < 2) return null;
    const lon = Number(value[0]);
    const lat = Number(value[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
    return [lon, lat];
  }

  function coordsFromPoint(value) {
    if (!Array.isArray(value) || value.length < 2) return null;
    const lon = Number(value[0]);
    const lat = Number(value[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
    return [lon, lat];
  }

  function collectLonLat(value, out) {
    if (!Array.isArray(value)) return;
    if (typeof value[0] === 'number' && typeof value[1] === 'number') {
      const lon = Number(value[0]);
      const lat = Number(value[1]);
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        out.push([lon, lat]);
      }
      return;
    }
    for (const child of value) collectLonLat(child, out);
  }

  function featureLabel(feature) {
    const props = feature?.properties || {};
    return String(props.name || props.id || feature?.id || '').trim();
  }

  function normalizeFeatures(json, kind) {
    const features = Array.isArray(json?.features) ? json.features : [];
    return features.map((feature, index) => {
      const id = feature?.properties?.id || feature?.id || `${kind}-${index}`;
      return {
        ...feature,
        id: String(id),
      };
    });
  }

  async function fetchJson(url, signal) {
    const response = await fetch(url, { signal, cache: 'force-cache' });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${url}`);
    }
    return response.json();
  }

  return {
    id: 'telegeography-submarine-cables',
    name: 'Submarine Cables',
    icon: '≋',
    source: 'TeleGeography',
    updateInterval: 0,
    statsRefreshInterval: 500,

    init(viewer) {
      _viewer = viewer;
      _classificationType = cableClassificationTypeForScene(viewer?.scene);
      if (!_mapStackListener && mapStackEventTarget?.addEventListener) {
        _mapStackListener = (event) => {
          applyCableClassification(event?.detail?.activeId
            ? cableClassificationTypeForStack(event.detail.activeId)
            : cableClassificationTypeForScene(_viewer?.scene));
        };
        mapStackEventTarget.addEventListener('gev:map-stack-changed', _mapStackListener);
      }
      beginInteraction(viewer);
      if (!_preRenderRemover) {
        _preRenderRemover = viewer.scene.preRender.addEventListener(() => {

          if (!_enabled || !_loaded
            || !_referenceSweepGate.shouldRun(viewer.camera)) return;
          updateReferenceVisibility();
        });
      }
      if (!_moveEndRemover) {
        _moveEndRemover = viewer.camera.moveEnd.addEventListener(() => {
          if (!_enabled) return;
          _referenceSweepGate.markDirty();
          viewer.scene.requestRender?.();
        });
      }
    },

    enable(viewer) {
      _enabled = true;
      updateVisibility();
      _overlayPublisher.show();

      resetPublishSignature();
      _referenceSweepGate.markDirty();

      (viewer || _viewer)?.scene?.requestRender?.();
      void load(viewer || _viewer);
    },

    disable() {
      _enabled = false;
      updateVisibility();
      _overlayPublisher.hide();
      resetPublishSignature();
      if (_loading && _abort) {
        _abort.abort();
        _loading = false;
        _loadingLabel = '';
      }
    },

    update(viewer) {
      return load(viewer || _viewer);
    },

    destroy(viewer) {
      if (_abort) _abort.abort();
      if (_cableDataSource && viewer) viewer.dataSources.remove(_cableDataSource, true);
      if (_landingDataSource && viewer) viewer.dataSources.remove(_landingDataSource, true);
      if (_referenceDataSource && viewer) viewer.dataSources.remove(_referenceDataSource, true);

      _overlayPublisher.hide();
      if (_clickHandler) {
        _clickHandler.destroy();
        _clickHandler = null;
      }
      if (_preRenderRemover) {
        _preRenderRemover();
        _preRenderRemover = null;
      }
      if (_moveEndRemover) {
        _moveEndRemover();
        _moveEndRemover = null;
      }
      if (_mapStackListener && mapStackEventTarget?.removeEventListener) {
        mapStackEventTarget.removeEventListener('gev:map-stack-changed', _mapStackListener);
        _mapStackListener = null;
      }
      _viewer = null;
      _enabled = false;
      _loading = false;
      _loaded = false;
      _count = 0;
      _error = null;
      _lastUpdate = null;
      _loadingLabel = '';
      _cableDataSource = null;
      _landingDataSource = null;
      _referenceDataSource = null;
      _referenceRecords = [];
      _surfaceRecords = [];
      _pickByEntity = new WeakMap();
      _referenceLabelCount = 0;
      _publishScratch.length = 0;
      _markerBlendDone = false;
      _markerBlendInvariantWarned = false;
      resetPublishSignature();
      _referenceSweepGate.reset();
    },

    getStats() {
      return {
        count: _count,
        lastUpdate: _lastUpdate,
        loading: _loading,
        loadingLabel: _loadingLabel,
        error: _error,
        referenceLabelCount: _referenceLabelCount,
      };
    },
  };
}

function clampLabel(value, maxLength = 34) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(1, maxLength - 3))}...`;
}
