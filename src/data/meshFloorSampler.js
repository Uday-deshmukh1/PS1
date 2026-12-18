

import * as Cesium from 'cesium';
import {
  coarseFloorCoord, cachedMeshFloor, reportValidatedMeshFloorCell,
  setMeshFloorPreferred, meshFloorPreferred, cachedGroundFloor,
} from './groundFloor.js';

const MAX_SAMPLES_PER_CALL = 40;

const MAX_SAMPLE_DIST_KM = 15;

const MAX_CAMERA_HEIGHT_M = 25_000;

const _scratchProbe = new Cesium.Cartographic();

if (typeof window !== 'undefined') {
  window.addEventListener('gev:map-stack-changed', (event) => {
    const activeId = event?.detail?.activeId;
    if (activeId) setMeshFloorPreferred(activeId === 'photoreal');
  });
}

function _visibleTilesetLoaded(scene) {
  try {
    const prims = scene.primitives;
    for (let i = 0; i < prims.length; i++) {
      const p = prims.get(i);
      if (p instanceof Cesium.Cesium3DTileset && p.show) {
        return !!p.tilesLoaded;
      }
    }
  } catch {                    }
  return false;
}

function _approxKm(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * 111.32;
  const dLon = (lon2 - lon1) * 111.32 * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
  return Math.hypot(dLat, dLon);
}

export function sampleMeshFloorCells(scene, points, { excludeObjects = [], viewerLat, viewerLon } = {}) {
  if (!meshFloorPreferred()) return;
  if (!scene || typeof scene.sampleHeight !== 'function') return;
  if (!Array.isArray(points) || !points.length) return;

  const camH = scene.camera?.positionCartographic?.height;
  if (!Number.isFinite(camH) || camH > MAX_CAMERA_HEIGHT_M) return;
  if (!_visibleTilesetLoaded(scene)) return;
  let sampled = 0;
  const attempted = new Set();
  for (const p of points) {
    if (sampled >= MAX_SAMPLES_PER_CALL) break;
    if (!Number.isFinite(p?.lat) || !Number.isFinite(p?.lon)) continue;
    const cell = coarseFloorCoord(p.lat, p.lon);
    const key = `${cell.lat},${cell.lon}`;
    if (attempted.has(key)) continue;
    attempted.add(key);
    if (cachedMeshFloor(cell.lat, cell.lon) != null) continue;
    if (Number.isFinite(viewerLat) && Number.isFinite(viewerLon) &&
        _approxKm(viewerLat, viewerLon, cell.lat, cell.lon) > MAX_SAMPLE_DIST_KM) {
      continue;
    }
    let height;
    try {
      const carto = Cesium.Cartographic.fromDegrees(cell.lon, cell.lat, 0, _scratchProbe);
      height = scene.sampleHeight(carto, excludeObjects);
      sampled += 1;
    } catch {
      continue;
    }
    if (!Number.isFinite(height)) continue;

    reportValidatedMeshFloorCell(cell.lat, cell.lon, height);
  }
}

export { cachedGroundFloor };
