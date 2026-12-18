const CONTEXT_DEPENDENCIES = Object.freeze({
  flights: new Set(['military-awareness', 'flights', 'military', 'ais-live-vessels', 'military-installations']),
  'space-missions': new Set(['rocket-launches', 'satellites']),
});
const CONTEXT_COMPANIONS = new Set(['radio']);

export function isExplicitUserIntentOrigin(origin, layerId = null) {
  return origin === 'user' || origin === 'voice';
}

export function recordContextRestoreExplicitChange({ restoreState, change }) {
  if (
    !restoreState?.enabledLayerIds
    || change?.type !== 'visibility'
    || !isExplicitUserIntentOrigin(change.origin, change.layerId)
  ) return false;
  if (!restoreState.explicitLayerStates) restoreState.explicitLayerStates = new Map();
  restoreState.explicitLayerStates.set(change.layerId, Boolean(change.enabled));
  if (change.enabled) restoreState.enabledLayerIds.add(change.layerId);
  else restoreState.enabledLayerIds.delete(change.layerId);
  return true;
}

export async function settleContextIntentReplay({ restoreState, setEnabled, notificationToken = null }) {
  if (restoreState?.cancelled) return null;
  const entries = [...(restoreState?.explicitLayerStates || [])];
  const results = await Promise.allSettled(entries.map(([layerId, enabled]) => (
    setEnabled(layerId, enabled, {
      origin: 'context-intent-replay',
      ...(notificationToken ? { notificationToken } : {}),
    })
  )));
  const failedIndexes = results.flatMap((result, index) => (
    result.status === 'rejected' || result.value === false ? [index] : []
  ));
  if (failedIndexes.length === 0) return null;
  const failedLayerIds = failedIndexes.map((index) => entries[index][0]);
  const rejected = failedIndexes
    .map((index) => results[index])
    .find((result) => result.status === 'rejected');
  const error = rejected?.reason instanceof Error
    ? rejected.reason
    : new Error(`Context intent replay failed for ${failedLayerIds.map((layerId) => `"${layerId}"`).join(', ')}`);
  error.failedLayerIds = [...new Set([
    ...(Array.isArray(error.failedLayerIds) ? error.failedLayerIds : []),
    ...failedLayerIds,
  ])];
  return error;
}

export function mergeContextTransitionErrors(primaryError, secondaryError) {
  if (!primaryError) return secondaryError || null;
  if (!secondaryError) return primaryError;
  primaryError.failedLayerIds = [...new Set([
    ...(Array.isArray(primaryError.failedLayerIds) ? primaryError.failedLayerIds : []),
    ...(Array.isArray(secondaryError.failedLayerIds) ? secondaryError.failedLayerIds : []),
  ])];
  return primaryError;
}

export async function settleUserFacingContextAction({ operation, onFailure, falseIsFailure = true }) {
  try {
    const result = await operation();
    if (falseIsFailure && result === false) throw new Error('Context transition did not complete');
    return result;
  } catch (error) {
    try {
      onFailure?.(error);
    } catch {

    }
    return false;
  }
}

export const CONTEXT_ENTRY_LAYER_IDS = Object.freeze(['military-awareness', 'rocket-launches']);

export function settleContextModeChange(owner, changing = false) {
  if (!owner) return;
  const wasChanging = Boolean(owner._contextModeChanging);
  owner._contextModeChanging = Boolean(changing);
  if (wasChanging && !owner._contextModeChanging) owner._syncContextModeButtons?.();
}

export async function runWithContextModeChanging(owner, operation) {
  const wasChanging = Boolean(owner?._contextModeChanging);
  owner._contextModeChanging = true;
  try {
    return await operation();
  } finally {
    settleContextModeChange(owner, wasChanging);
  }
}

export function shouldExitContextForLayerChange({ contextMode, globalContextEnabled, change }) {
  if (
    change?.type !== 'visibility'
    || !isExplicitUserIntentOrigin(change.origin, change.layerId)
    || change.layerId === 'military-awareness'
    || CONTEXT_COMPANIONS.has(change.layerId)
  ) {
    return false;
  }
  const active = Boolean(globalContextEnabled || contextMode);
  if (!active) return false;

  const dependencies = CONTEXT_DEPENDENCIES[contextMode] || new Set(['military-awareness']);
  if (change.enabled) return false;
  return Boolean(contextMode && dependencies.has(change.layerId));
}

export function contextAllowedLayerIds(contextMode) {
  return new Set([
    ...(CONTEXT_DEPENDENCIES[contextMode] || ['military-awareness']),
    ...CONTEXT_COMPANIONS,
  ]);
}

export function shouldCaptureContextSession(change) {
  return Boolean(
    ['visibility-requested', 'visibility-will-change'].includes(change?.type)
    && isExplicitUserIntentOrigin(change.origin, change.layerId)
    && change.enabled
    && CONTEXT_ENTRY_LAYER_IDS.includes(change.layerId)
  );
}

export function shouldDeferContextEntryDuringClear({ change, clearInFlight }) {
  return Boolean(
    clearInFlight
    && change?.type === 'visibility-requested'
    && change.layerId === 'rocket-launches'
    && change.enabled === true
    && isExplicitUserIntentOrigin(change.origin, change.layerId)
    && Number.isInteger(change.intentEpoch)
  );
}

export function recordContextSessionUserChange({ snapshot, change, effectiveContextMode = null }) {
  if (
    !snapshot?.userAdded
    || change?.type !== 'visibility'
    || !isExplicitUserIntentOrigin(change.origin, change.layerId)
  ) {
    return false;
  }
  const isCompanion = CONTEXT_COMPANIONS.has(change.layerId);
  if (change.enabled) {
    if (CONTEXT_ENTRY_LAYER_IDS.includes(change.layerId)) return false;
    if (change.adoptedFromSelection) {
      snapshot.userAdded.add(change.layerId);
      return true;
    }
    if (contextAllowedLayerIds(effectiveContextMode).has(change.layerId) && !isCompanion) return false;
    snapshot.userAdded.add(change.layerId);
    if (isCompanion) snapshot.userRemoved?.delete(change.layerId);
    return true;
  }
  const removedAddition = snapshot.userAdded.delete(change.layerId);
  if (isCompanion && snapshot.userRemoved) {
    const wasRemoved = snapshot.userRemoved.has(change.layerId);
    snapshot.userRemoved.add(change.layerId);
    return removedAddition || !wasRemoved;
  }
  return removedAddition;
}

export function contextSnapshotLayerIds(
  currentEnabledLayerIds,
  restoringLayerIds = null,
  excludeLayerIds = [],
) {
  const snapshot = new Set(restoringLayerIds || currentEnabledLayerIds || []);
  for (const layerId of excludeLayerIds || []) snapshot.delete(layerId);
  return snapshot;
}

export function contextLayerEnableBlockReason({ contextMode, change, layerName = null }) {
  if (
    contextMode !== 'space-missions'
    || change?.enabled !== true
    || contextAllowedLayerIds('space-missions').has(change.layerId)
  ) {
    return null;
  }
  const label = String(layerName || change.layerId || 'that layer');
  return `Space Missions isolates replay data. Exit the mode to enable ${label}.`;
}

export function spaceMissionEntryCancellationDisposition({
  change,
}) {
  if (
    change?.type !== 'visibility-cancelled'
    || change.layerId !== 'rocket-launches'
    || change.enabled !== true
  ) return 'ignore';
  if (
    change.cancellationReason === 'superseded'
    && Number.isInteger(change.successorIntentEpoch)
    && change.successorIntentEpoch > change.intentEpoch
    && change.successorEnabled === true
  ) return 'replacement';
  return 'restore';
}

export function contextRestoreLayerIds(snapshot = {}) {
  const restored = new Set([
    ...(snapshot.enabledLayerIds || []),
    ...(snapshot.userAdded || []),
  ]);
  for (const layerId of snapshot.userRemoved || []) restored.delete(layerId);
  return restored;
}

export function cockpitEntryAllowed({
  contextMode,
  contextModeChanging,
  flightsEnabled,
  militaryEnabled,
}) {
  return contextMode === 'flights'
    && !contextModeChanging
    && Boolean(flightsEnabled)
    && Boolean(militaryEnabled);
}

export const CONTEXT_MODE_VOICE_NAMES = Object.freeze({
  flights: 'contacts',
  'space-missions': 'space-missions',
});

export function contextModeWord(internalMode, { emptyAs = 'off' } = {}) {
  if (!internalMode) return emptyAs;
  return CONTEXT_MODE_VOICE_NAMES[internalMode] || internalMode;
}
