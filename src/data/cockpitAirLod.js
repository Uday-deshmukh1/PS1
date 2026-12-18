

export function nextCockpitNearContacts(
  previousIds,
  distancesSquared,
  addDistanceM,
  keepDistanceM,
) {
  const previous = previousIds instanceof Set ? previousIds : new Set();
  const addSq = Math.max(0, Number(addDistanceM) || 0) ** 2;
  const keepSq = Math.max(addSq, (Math.max(0, Number(keepDistanceM) || 0) ** 2));
  const next = new Set();

  for (const [id, distanceSq] of distancesSquared || []) {
    if (!id || !Number.isFinite(distanceSq) || distanceSq < 0) continue;
    const limitSq = previous.has(id) ? keepSq : addSq;
    if (distanceSq <= limitSq) next.add(id);
  }

  return next;
}
