

function normalizeDetectionState(state) {
  const densityPct = Number(state?.densityPct);
  return {
    mode: String(state?.mode || 'OFF').toUpperCase(),
    densityPct: Number.isFinite(densityPct) ? densityPct : null,
  };
}

export function contactsDetectionEnterPlan(current, restore) {
  if (restore) return null;
  const state = normalizeDetectionState(current);
  return { restore: state, turnOn: state.mode === 'OFF' };
}

export function contactsDetectionExitPlan(restore, current, styleOwnsDetection = false) {
  if (!restore || styleOwnsDetection) return null;
  const saved = normalizeDetectionState(restore);
  const now = normalizeDetectionState(current);
  if (saved.mode === now.mode && saved.densityPct === now.densityPct) return null;
  return saved;
}

export function applyContactsDetection({
  active,
  restore,
  getState,
  applyPreset,
  restoreState,
  styleOwnsDetection = false,
}) {
  if (active) {
    const plan = contactsDetectionEnterPlan(getState(), restore);
    if (!plan) return { restore, changed: false };
    if (plan.turnOn) applyPreset();
    return { restore: plan.restore, changed: plan.turnOn };
  }
  const plan = contactsDetectionExitPlan(restore, getState(), styleOwnsDetection);
  if (plan) restoreState(plan);
  return { restore: null, changed: Boolean(plan) };
}

export function shareableDetectionState({ owned, liveMode, liveDensityPct }) {
  if (!owned) return { mode: liveMode, densityPct: liveDensityPct };
  return {
    mode: owned.mode ?? liveMode,
    densityPct: Number.isFinite(owned.densityPct) ? owned.densityPct : liveDensityPct,
  };
}

export function shareCacheNeedsHeal({ changed, hadOwnership, hasOwnership }) {
  return Boolean(changed) || Boolean(hadOwnership) !== Boolean(hasOwnership);
}
