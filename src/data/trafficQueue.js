

const PLATOON_MIN = 4;

const PLATOON_SPREAD = 5;

const GAP_MIN_M = 6;

const GAP_SPREAD_M = 6;

export function queuePlatoons(totalLen, count, rng = Math.random) {
  const platoons = [];
  if (!Number.isFinite(totalLen) || totalLen <= 0 || !(count > 0)) return platoons;

  let placed = 0;
  while (placed < count) {
    const platoonSize = Math.min(
      count - placed,
      PLATOON_MIN + Math.floor(rng() * PLATOON_SPREAD)
    );
    const anchor = rng() * totalLen;
    const platoon = [];
    let trail = 0;
    for (let j = 0; j < platoonSize; j++) {
      if (j > 0) trail += GAP_MIN_M + rng() * GAP_SPREAD_M;
      const s = anchor - trail;
      platoon.push(((s % totalLen) + totalLen) % totalLen);
    }
    platoons.push(platoon);
    placed += platoonSize;
  }
  return platoons;
}

export function queueDistances(totalLen, count, rng = Math.random) {
  return queuePlatoons(totalLen, count, rng).flat();
}

export function locateAlongRoad(segmentDist, s) {
  let remaining = Math.max(0, s);
  const lastIdx = segmentDist.length - 1;
  for (let k = 0; k <= lastIdx; k++) {
    const d = segmentDist[k] || 0;
    if ((d > 0 && remaining <= d) || k === lastIdx) {
      return { segIdx: k, t: d > 0 ? Math.min(1, remaining / d) : 0 };
    }
    remaining -= d;
  }
  return { segIdx: 0, t: 0 };
}
