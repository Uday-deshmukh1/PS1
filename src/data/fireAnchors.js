

import { cachedGroundFloor, resolveGroundFloorCells } from './groundFloor.js';

export const FIRE_ANCHOR_LIFT_M = 5;

export function fireAnchorHeight(lat, lon) {
  const floor = cachedGroundFloor(lat, lon);
  return floor != null ? floor + FIRE_ANCHOR_LIFT_M : 0;
}

let _chain = null;

export function warmFireAnchorFloors(points) {
  const cold = collectCold(points);
  if (!cold.length) return Promise.resolve(false);
  const prev = _chain;
  const run = prev ? prev.then(() => resolveBatch(cold)) : resolveBatch(cold);
  _chain = run.then(() => true, () => false);
  return run;
}

function collectCold(points) {
  if (!Array.isArray(points)) return [];
  const cold = [];
  for (const p of points) {
    if (!Number.isFinite(p?.lat) || !Number.isFinite(p?.lon)) continue;
    if (cachedGroundFloor(p.lat, p.lon) != null) continue;
    cold.push({ lat: p.lat, lon: p.lon });
  }
  return cold;
}

async function resolveBatch(points) {
  const cold = points.filter((p) => cachedGroundFloor(p.lat, p.lon) == null);
  if (!cold.length) return false;
  try {
    await resolveGroundFloorCells(cold);
  } catch {                                                                 }
  return cold.some((p) => cachedGroundFloor(p.lat, p.lon) != null);
}

export function _resetFireAnchorsForTest() {
  _chain = null;
}
