

export function shouldHideCollapsedRightPanels({ hudVariant, hasExpandedPanel }) {
  return hudVariant === 'tactical' && Boolean(hasExpandedPanel);
}

const GLOBAL_CONTEXT_EXPLICIT_ACTIONS = new Set([
  'contacts',
  'space-missions',
  'cockpit',
]);

export function shouldExpandGlobalContextPanel({
  action,
  explicitUserAction,
  succeeded,
  restoring = false,
}) {
  return Boolean(
    GLOBAL_CONTEXT_EXPLICIT_ACTIONS.has(action)
    && explicitUserAction
    && succeeded
    && !restoring
  );
}
