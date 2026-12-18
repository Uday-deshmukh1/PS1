

export function runCctvLayerEnableFocus({
  trackedEntity = null,
  cockpitActive = false,
  activate,
  fly,
} = {}) {
  const cameraId = activate?.();
  if (!cameraId) return false;
  if (trackedEntity || cockpitActive) return cameraId;
  return fly?.(cameraId);
}

export function mergeCctvEnableOwnership(before = {}, after = {}) {
  return {
    trackedEntity: before.trackedEntity || after.trackedEntity || null,
    cockpitActive: !!(before.cockpitActive || after.cockpitActive),
  };
}

export async function runCctvLayerEnableTransition({
  target,
  setEnabled,
  readOwnership,
  shouldFocus,
  activate,
  fly,
  debug = console.debug,
}) {
  const ownershipBefore = readOwnership?.() || {};
  if (target === true) {
    debug?.('[UI:CCTV] ownership before setEnabled await', {
      trackedId: ownershipBefore.trackedEntity?.id ?? null,
      cockpitActive: !!ownershipBefore.cockpitActive,
    });
  }
  await setEnabled?.(target);
  const ownershipAfter = readOwnership?.() || {};
  if (target === true) {
    debug?.('[UI:CCTV] ownership after setEnabled await', {
      trackedId: ownershipAfter.trackedEntity?.id ?? null,
      cockpitActive: !!ownershipAfter.cockpitActive,
    });
  }
  if (!target || !shouldFocus?.()) return null;
  return runCctvLayerEnableFocus({
    ...mergeCctvEnableOwnership(ownershipBefore, ownershipAfter),
    activate,
    fly,
  });
}
