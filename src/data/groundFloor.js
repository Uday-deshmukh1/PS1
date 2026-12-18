

import { cachedRealEllipsoidalGround, resolveEllipsoidalGround } from './terrainHeights.js';

export const GROUND_FLOOR_LIFT_M = 1.5;

export const MESH_FLOOR_BELOW_PRIOR_M = 15;
export const MESH_FLOOR_ABOVE_PRIOR_M = 80;

export function coarseFloorCoord(lat, lon) {
  return { lat: Number(lat.toFixed(3)), lon: Number(lon.toFixed(3)) };
}

export function floorAltitudeM(altM, groundM, liftM = GROUND_FLOOR_LIFT_M) {
  const hasAlt = Number.isFinite(altM);
  const hasGround = Number.isFinite(groundM);
  if (hasAlt && hasGround) return Math.max(altM, groundM + liftM);
  if (hasAlt) return altM;
  if (hasGround) return groundM + liftM;
  return null;
}

export function displayFloorHeightM(displayHeightM, floorM, liftM = GROUND_FLOOR_LIFT_M) {
  if (!Number.isFinite(displayHeightM) || !Number.isFinite(floorM)) return null;
  const lifted = floorM + liftM;
  return displayHeightM < lifted ? lifted : null;
}

export const FLOOR_CELL_DEG = 0.001;

export const NEIGHBOR_FLOOR_MIN_SAMPLES = 2;

export function neighborFloorM(cell) {
  if (!Number.isFinite(cell?.lat) || !Number.isFinite(cell?.lon)) return null;
  let lowest = null;
  let resolved = 0;
  for (let dLat = -1; dLat <= 1; dLat += 1) {
    for (let dLon = -1; dLon <= 1; dLon += 1) {
      if (dLat === 0 && dLon === 0) continue;
      const h = cachedGroundFloor(cell.lat + dLat * FLOOR_CELL_DEG, cell.lon + dLon * FLOOR_CELL_DEG);
      if (h == null) continue;
      resolved += 1;
      if (lowest == null || h < lowest) lowest = h;
    }
  }
  return resolved >= NEIGHBOR_FLOOR_MIN_SAMPLES ? lowest : null;
}

export const CORRIDOR_MAX_CELLS = 12;

export const CORRIDOR_WALK_STEP_DEG = 0.000125;

export const CELL_HYSTERESIS_DEG = 0.0002;

export function stickyFloorCell(lat, lon, previousCell) {
  if (previousCell
    && Math.abs(lat - previousCell.lat) <= 0.0005 + CELL_HYSTERESIS_DEG
    && Math.abs(lon - previousCell.lon) <= 0.0005 + CELL_HYSTERESIS_DEG) {
    return previousCell;
  }
  return coarseFloorCoord(lat, lon);
}

export function corridorFloorCells(points) {
  if (!Array.isArray(points) || !points.length) return [];
  const first = points[0];
  if (!Number.isFinite(first?.lat) || !Number.isFinite(first?.lon)) return [];
  const start = coarseFloorCoord(first.lat, first.lon);
  const out = [start];
  const seen = new Set([`${start.lat},${start.lon}`]);
  let destination = null;
  for (let i = points.length - 1; i >= 1; i--) {
    if (Number.isFinite(points[i]?.lat) && Number.isFinite(points[i]?.lon)) {
      destination = coarseFloorCoord(points[i].lat, points[i].lon);
      break;
    }
  }
  if (!destination) return out;
  const destKey = `${destination.lat},${destination.lon}`;

  const prefixLimit = CORRIDOR_MAX_CELLS - 1;
  walk:
  for (let s = 0; s < points.length - 1; s++) {
    const a = points[s];
    const b = points[s + 1];
    if (![a?.lat, a?.lon, b?.lat, b?.lon].every(Number.isFinite)) continue;
    const steps = Math.ceil(
      Math.max(Math.abs(b.lat - a.lat), Math.abs(b.lon - a.lon)) / CORRIDOR_WALK_STEP_DEG,
    );
    for (let i = 1; i <= steps; i++) {
      if (out.length >= prefixLimit) break walk;
      const t = i / steps;
      const cell = coarseFloorCoord(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t);
      const key = `${cell.lat},${cell.lon}`;
      if (seen.has(key) || key === destKey) continue;
      seen.add(key);
      out.push(cell);
    }
  }
  if (!seen.has(destKey)) out.push(destination);
  return out;
}

export function allocateCorridorCells(
  candidates, seen, budget, fairShare, epoch = 0,
  isWarm = (cell) => cachedGroundFloor(cell.lat, cell.lon) != null,
) {
  const out = [];
  if (!Array.isArray(candidates) || !candidates.length || !(budget > 0)) return out;
  const ranked = [...candidates].sort((a, b) => (b.cold - a.cold) || (b.speedMps - a.speedMps));
  if (Number.isFinite(epoch) && epoch !== 0) {
    for (let i = 0; i < ranked.length;) {
      let j = i + 1;
      while (j < ranked.length
        && ranked[j].cold === ranked[i].cold
        && ranked[j].speedMps === ranked[i].speedMps) j += 1;
      const runLength = j - i;
      if (runLength > 1) {
        const shift = ((epoch % runLength) + runLength) % runLength;
        const run = ranked.slice(i, j);
        for (let m = 0; m < runLength; m += 1) ranked[i + m] = run[(m + shift) % runLength];
      }
      i = j;
    }
  }

  const cursor = new Array(ranked.length).fill(0);
  let left = budget;
  const round = (limit) => {
    for (let i = 0; i < ranked.length; i++) {
      const cells = ranked[i].cells || [];
      while (cursor[i] < cells.length && cursor[i] < limit) {
        const cell = cells[cursor[i]];
        const key = `${cell.lat},${cell.lon}`;
        if (seen.has(key)) { cursor[i] += 1; continue; }
        if (isWarm(cell)) {

          cursor[i] += 1;
          seen.add(key);
          out.push(cell);
          continue;
        }
        if (left <= 0) return;
        cursor[i] += 1;
        seen.add(key);
        out.push(cell);
        left -= 1;
      }
    }
  };
  round(1);
  round(fairShare);
  round(CORRIDOR_MAX_CELLS);
  return out;
}

const _meshCells = new Map();

let _meshPreferred = true;

export function setMeshFloorPreferred(preferred) {
  _meshPreferred = !!preferred;
}

export function meshFloorPreferred() {
  return _meshPreferred;
}

export function reportMeshFloorCell(lat, lon, heightM) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(heightM)) return;
  const c = coarseFloorCoord(lat, lon);
  const key = `${c.lat},${c.lon}`;
  if (!_meshCells.has(key)) _meshCells.set(key, heightM);
}

export function meshFloorSampleWithinPrior(heightM, priorM) {
  return Number.isFinite(heightM)
    && Number.isFinite(priorM)
    && heightM >= priorM - MESH_FLOOR_BELOW_PRIOR_M
    && heightM <= priorM + MESH_FLOOR_ABOVE_PRIOR_M;
}

export function reportValidatedMeshFloorCell(lat, lon, heightM) {
  if (![lat, lon, heightM].every(Number.isFinite)) return false;
  const cell = coarseFloorCoord(lat, lon);
  const prior = cachedRealEllipsoidalGround(cell.lat, cell.lon);
  if (!meshFloorSampleWithinPrior(heightM, prior)) return false;
  reportMeshFloorCell(cell.lat, cell.lon, heightM);
  return true;
}

export function cachedMeshFloor(lat, lon) {
  if (!_meshPreferred) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const c = coarseFloorCoord(lat, lon);
  const h = _meshCells.get(`${c.lat},${c.lon}`);
  return h != null ? h : null;
}

export function _clearMeshFloorCellsForTest() {
  _meshCells.clear();
}

export function cachedGroundFloor(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const mesh = cachedMeshFloor(lat, lon);
  if (mesh != null) return mesh;
  const c = coarseFloorCoord(lat, lon);
  return cachedRealEllipsoidalGround(c.lat, c.lon);
}

export const FLOOR_RESOLVE_DEADLINE_MS = 1200;

export function resolveGroundFloorCellsBounded(points) {
  return Promise.race([
    resolveGroundFloorCells(points),
    new Promise((resolve) => setTimeout(resolve, FLOOR_RESOLVE_DEADLINE_MS)),
  ]);
}

export async function resolveGroundFloorCells(points) {
  if (!Array.isArray(points) || !points.length) return;
  const cells = new Map();
  for (const p of points) {
    if (!Number.isFinite(p?.lat) || !Number.isFinite(p?.lon)) continue;
    const c = coarseFloorCoord(p.lat, p.lon);
    const key = `${c.lat},${c.lon}`;
    if (cells.has(key)) continue;
    if (cachedRealEllipsoidalGround(c.lat, c.lon) != null) continue;
    cells.set(key, c);
  }
  if (!cells.size) return;
  try {
    await resolveEllipsoidalGround([...cells.values()]);
  } catch {                                                         }
}

let _floorBatchInFlight = false;

const _pendingFloorCells = new Map();

function _resolveFloorCells(cells) {
  _floorBatchInFlight = true;
  resolveEllipsoidalGround([...cells.values()])
    .catch(() => {                                                            })
    .finally(() => {
      _floorBatchInFlight = false;
      if (_pendingFloorCells.size) {
        const next = new Map(_pendingFloorCells);
        _pendingFloorCells.clear();
        _resolveFloorCells(next);
      }
    });
}

export function warmGroundFloor(points) {
  if (!Array.isArray(points) || !points.length) return;
  const cells = new Map();
  for (const p of points) {
    if (!Number.isFinite(p?.lat) || !Number.isFinite(p?.lon)) continue;
    const c = coarseFloorCoord(p.lat, p.lon);
    const key = `${c.lat},${c.lon}`;
    if (cells.has(key) || _pendingFloorCells.has(key)) continue;
    if (cachedRealEllipsoidalGround(c.lat, c.lon) != null) continue;
    cells.set(key, c);
  }
  if (!cells.size) return;
  if (_floorBatchInFlight) {
    for (const [key, c] of cells) _pendingFloorCells.set(key, c);
    return;
  }
  _resolveFloorCells(cells);
}
