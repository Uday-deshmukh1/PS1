

import { contextLayerEnableBlockReason } from '../contextModePolicy.js';

export const SCENE_TRACKING_PARAM_KEYS = Object.freeze([
  'selectedFlightsTrackingId',
  'selectedMilitaryTrackingId',
  'selectedSatTrackingId',
]);

export const SCENE_KEPT_SELECTION_PARAM_KEYS = Object.freeze([
  'selectedCameraId',
]);

export const SCENE_SELECTION_PARAM_PATTERN =
  /^(?:selected|tracked)[A-Z0-9]|TrackingId$|(?:Mmsi|Norad|Icao|Callsign)$/;

export function stripSceneTrackingParams(params) {
  if (!params || typeof params !== 'object') return undefined;
  if (!SCENE_TRACKING_PARAM_KEYS.some((key) => Object.hasOwn(params, key))) return params;

  const kept = {};
  for (const [key, value] of Object.entries(params)) {
    if (SCENE_TRACKING_PARAM_KEYS.includes(key)) continue;
    kept[key] = value;
  }
  return Object.keys(kept).length ? kept : undefined;
}

export const SCENE_EXCLUSIVITY_PROBE_LAYER_ID = '__scene-exclusivity-probe__';

export function sceneRequiresContextModeExit(contextMode) {
  if (!contextMode) return false;
  return contextLayerEnableBlockReason({
    contextMode,
    change: { layerId: SCENE_EXCLUSIVITY_PROBE_LAYER_ID, enabled: true },
  }) !== null;
}

export function sceneLayerPlan(targetStates, registeredIds) {
  const known = registeredIds instanceof Set
    ? registeredIds
    : (registeredIds ? new Set(registeredIds) : null);

  const plan = [];
  for (const [id, target] of Object.entries(targetStates || {})) {
    if (known && !known.has(id)) continue;
    plan.push({
      id,
      enabled: !!(target && target.enabled),
      params: target && target.params ? stripSceneTrackingParams(target.params) : undefined,
    });
  }
  return plan;
}
