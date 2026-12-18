const STORE_KEY = '__gevContextStore';

function createStore() {
  return {
    entities: new Map(),
    selectedEntityId: null,
    selectedAt: null,
  };
}

export function getContextStore() {
  if (!window[STORE_KEY]) {
    window[STORE_KEY] = createStore();
  }
  return window[STORE_KEY];
}

function hasContextHost() {
  return typeof window !== 'undefined' && Boolean(window);
}

export function registerEntityContext(entity, metadata) {
  if (!entity || !metadata?.id) return null;
  const store = getContextStore();
  const record = {
    ...metadata,
    entity,
    updatedAt: Date.now(),
  };
  entity.__gevContextId = metadata.id;
  store.entities.set(metadata.id, record);
  return record;
}

export function selectEntityContext(entity) {
  const store = getContextStore();
  const contextId = entity?.__gevContextId;
  if (!contextId || !store.entities.has(contextId)) return null;
  store.selectedEntityId = contextId;
  store.selectedAt = Date.now();
  const record = store.entities.get(contextId);
  window.dispatchEvent(new CustomEvent('gev:entity-selected', { detail: record }));
  return record;
}

export function selectTrackedSubjectContext(metadata) {
  if (!hasContextHost() || !metadata?.id || !metadata?.layerId) return null;
  const store = getContextStore();
  const id = String(metadata.id);
  for (const [key, record] of store.entities) {
    if (record?.layerId === metadata.layerId && key !== id) store.entities.delete(key);
  }

  const carrier = store.entities.get(id)?.entity || { __gevContextId: id };
  const record = registerEntityContext(carrier, { ...metadata, id });
  if (!record) return null;
  store.selectedEntityId = id;
  store.selectedAt = Date.now();
  return record;
}

export function refreshTrackedSubjectContext(metadata) {
  if (!hasContextHost() || !metadata?.id || !metadata?.layerId) return null;
  const store = getContextStore();
  const id = String(metadata.id);
  const existing = store.entities.get(id);
  if (!existing || existing.layerId !== metadata.layerId) return null;
  return registerEntityContext(existing.entity, { ...metadata, id });
}

export function clearTrackedSubjectContext(layerId) {
  if (!hasContextHost() || !layerId) return;
  const store = getContextStore();
  for (const [key, record] of store.entities) {
    if (record?.layerId === layerId) store.entities.delete(key);
  }
  if (store.selectedEntityId && !store.entities.has(store.selectedEntityId)) {
    store.selectedEntityId = null;
    store.selectedAt = null;
  }
}

export function getSelectedEntityContext({ dataManager = null } = {}) {
  const store = getContextStore();
  if (!store.selectedEntityId) return null;
  const record = store.entities.get(store.selectedEntityId);
  if (!record || !isContextRecordActive(record, dataManager)) {
    store.selectedEntityId = null;
    store.selectedAt = null;
    return null;
  }
  return record;
}

export function clearSelectedEntityContextForLayer(layerId, { evicted = false } = {}) {
  const store = getContextStore();
  if (!store.selectedEntityId) return;
  const record = store.entities.get(store.selectedEntityId);
  if (record?.layerId === layerId) {
    store.selectedEntityId = null;
    store.selectedAt = null;
    window.dispatchEvent(new CustomEvent('gev:entity-selection-cleared', {
      detail: { layerId, reason: evicted ? 'evicted' : 'deliberate' },
    }));
  }
}

export function removeEntityContextsForLayer(layerId) {
  const store = getContextStore();
  for (const [id, record] of store.entities) {
    if (record?.layerId === layerId) store.entities.delete(id);
  }
  if (store.selectedEntityId && !store.entities.has(store.selectedEntityId)) {
    store.selectedEntityId = null;
    store.selectedAt = null;

    window.dispatchEvent(new CustomEvent('gev:entity-selection-cleared', {
      detail: { layerId, reason: 'evicted' },
    }));
  }
}

export function isContextRecordActive(record, dataManager = null) {
  if (!record) return false;
  if (record.entity?.show === false) return false;
  if (record.dataSource && record.dataSource.show === false) return false;
  if (dataManager && record.layerId && !dataManager.isEnabled(record.layerId)) return false;
  return true;
}
