

import * as Cesium from 'cesium';
import { SCENE_RECIPES } from './recipes.js';
import { sceneLayerPlan, sceneRequiresContextModeExit } from './scenePolicy.js';
import {
  BLOOM_INTENSITY_DEFAULT,
  BLOOM_SCALE_VERSION,
  decodeBloomIntensity,
} from '../bloom.js';

const ESCAPE_KEY = 'Escape';

const STORAGE_KEY = 'godsEyeView.sceneProject.v2';

const PROJECT_VERSION = 3;

const DEFAULT_SHOT_DURATION_SEC = 4;

const DEFAULT_HOLD_SEC = 0.9;

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function uid(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeLayerEntry(entry) {
  if (entry && typeof entry === 'object') {
    return {
      enabled: !!entry.enabled,
      params: entry.params && typeof entry.params === 'object' ? deepClone(entry.params) : undefined,
    };
  }
  return { enabled: !!entry };
}

function normalizeBloomState(rawBloom = {}, { projectVersion = PROJECT_VERSION, fallbackIntensity = 50 } = {}) {

  const explicitVersion = Number(rawBloom.version);
  const bloomVersion = Number.isFinite(explicitVersion)
    ? explicitVersion
    : (projectVersion >= PROJECT_VERSION ? BLOOM_SCALE_VERSION : 1);

  const rawIntensity = Number.isFinite(Number(rawBloom.intensity))
    ? Number(rawBloom.intensity)
    : fallbackIntensity;

  return {
    enabled: !!rawBloom.enabled,
    intensity: decodeBloomIntensity(rawIntensity, bloomVersion),
    version: BLOOM_SCALE_VERSION,
  };
}

function recipeToScene(recipe) {
  const post = recipe.post || {};
  const ui = recipe.ui || {};
  const styleParams = post.styleParams && typeof post.styleParams === 'object'
    ? deepClone(post.styleParams)
    : {};

  const layers = {};
  for (const [layerId, target] of Object.entries(recipe.layers || {})) {
    layers[layerId] = normalizeLayerEntry(target);
  }

  const hudMode = ui.hudMode || 'minimal';
  const hudVisible = hudMode !== 'off';
  const hudVariant = hudMode === 'minimal' ? 'minimal' : 'tactical';

  const path = recipe.cameraPath || [];
  const shots = path.map((keyframe, idx) => ({
    id: uid('shot'),
    title: `Shot ${idx + 1}`,
    durationSec: Math.max(0.2, keyframe.duration || DEFAULT_SHOT_DURATION_SEC),
    holdSec: Math.max(0, keyframe.hold || 0),
    camera: {
      lat: keyframe.lat,
      lon: keyframe.lon,
      alt: keyframe.alt,
      heading: keyframe.heading || 0,
      pitch: keyframe.pitch || -40,
      roll: keyframe.roll || 0,
    },
    visual: {
      style: recipe.style || 'normal',
      bloom: {
        enabled: typeof post.bloom === 'number' ? post.bloom > 0 : !!post.bloom,
        intensity: typeof post.bloom === 'number'
          ? decodeBloomIntensity(post.bloom, 1)
          : BLOOM_INTENSITY_DEFAULT,
        version: BLOOM_SCALE_VERSION,
      },
      sharpen: {
        enabled: typeof post.sharpen === 'boolean' ? post.sharpen : !!post.sharpen,
        intensity: 65,
      },
      hud: {
        visible: hudVisible,
        variant: hudVariant,
      },
      detection: {
        mode: post.detectionMode || 'OFF',
        density: 35,
      },
      styleParams,
    },
    layers: deepClone(layers),
  }));

  return {
    id: recipe.id || uid('scene'),
    title: recipe.title || 'Untitled Scene',
    shots,
  };
}

function createDefaultProject() {
  return {
    version: PROJECT_VERSION,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    scenes: SCENE_RECIPES.map(recipeToScene),
  };
}

function normalizeShot(rawShot, index = 0, { projectVersion = PROJECT_VERSION } = {}) {
  const camera = rawShot?.camera || {};
  const visual = rawShot?.visual || {};
  const bloom = visual.bloom || {};
  const sharpen = visual.sharpen || {};
  const hud = visual.hud || {};
  const detection = visual.detection || {};

  return {
    id: rawShot?.id || uid('shot'),
    title: rawShot?.title || `Shot ${index + 1}`,
    durationSec: Math.max(0.2, Number(rawShot?.durationSec) || DEFAULT_SHOT_DURATION_SEC),
    holdSec: Math.max(0, Number(rawShot?.holdSec) || 0),
    camera: {
      lat: Number(camera.lat) || 0,
      lon: Number(camera.lon) || 0,
      alt: Math.max(100, Number(camera.alt) || 800),
      heading: Number(camera.heading) || 0,
      pitch: Number(camera.pitch) || -35,
      roll: Number(camera.roll) || 0,
    },
    visual: {
      style: visual.style || 'normal',
      bloom: normalizeBloomState(bloom, { projectVersion, fallbackIntensity: 50 }),
      sharpen: {
        enabled: !!sharpen.enabled,
        intensity: Math.max(0, Math.min(100, Number.isFinite(Number(sharpen.intensity)) ? Number(sharpen.intensity) : 65)),
      },
      hud: {
        visible: typeof hud.visible === 'boolean' ? hud.visible : true,
        variant: typeof hud.variant === 'string' ? hud.variant : 'tactical',
      },
      detection: {
        mode: typeof detection.mode === 'string' ? detection.mode : 'OFF',
        density: Math.max(0, Math.min(100, Number.isFinite(Number(detection.density)) ? Number(detection.density) : 35)),
      },
      styleParams: visual.styleParams && typeof visual.styleParams === 'object' ? deepClone(visual.styleParams) : {},
    },
    layers: Object.fromEntries(
      Object.entries(rawShot?.layers || {}).map(([layerId, value]) => [layerId, normalizeLayerEntry(value)])
    ),
  };
}

function normalizeProject(rawProject) {
  if (!rawProject || typeof rawProject !== 'object') return createDefaultProject();
  const projectVersion = Number.isFinite(Number(rawProject.version))
    ? Number(rawProject.version)
    : 1;

  const scenesRaw = Array.isArray(rawProject.scenes) ? rawProject.scenes : [];
  const scenes = scenesRaw
    .map((scene, sceneIdx) => {
      const shotsRaw = Array.isArray(scene?.shots) ? scene.shots : [];
      const shots = shotsRaw.map((shot, shotIdx) => normalizeShot(shot, shotIdx, { projectVersion }));
      return {
        id: scene?.id || uid('scene'),
        title: scene?.title || `Scene ${sceneIdx + 1}`,
        shots,
      };
    })

    .filter((scene) => scene.shots.length > 0 || scene.title);

  if (!scenes.length) {
    return createDefaultProject();
  }

  return {
    version: PROJECT_VERSION,
    createdAt: rawProject.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    scenes,
  };
}

export class SceneDirector {

  constructor(viewer, styleManager, dataManager) {
    this.viewer = viewer;
    this.styleManager = styleManager;
    this.dataManager = dataManager;

    this._running = false;

    this._runToken = null;

    this._loadGeneration = 0;

    this._runAbort = null;

    this._loadAbort = null;

    this._progressTimer = null;

    this._activeRun = null;

    this._lastRun = null;

    this._lastRunJson = '';
    this._onKeyDown = this._onKeyDown.bind(this);

    this._project = this._loadProject();
    this._selectedSceneId = this._project.scenes[0]?.id || null;
    this._selectedShotId = this._project.scenes[0]?.shots[0]?.id || null;

    this._scenePanel = document.getElementById('scene-panel');
    this._sceneSelect = document.getElementById('scene-select');
    this._sceneNewBtn = document.getElementById('scene-new-btn');
    this._sceneDeleteBtn = document.getElementById('scene-delete-btn');
    this._sceneCaptureBtn = document.getElementById('scene-capture-btn');
    this._sceneUpdateShotBtn = document.getElementById('scene-update-shot-btn');
    this._sceneShotList = document.getElementById('scene-shot-list');
    this._sceneStartBtn = document.getElementById('scene-start-btn');
    this._sceneStopBtn = document.getElementById('scene-stop-btn');
    this._sceneNextBtn = document.getElementById('scene-next-btn');
    this._sceneExportBtn = document.getElementById('scene-export-btn');
    this._sceneImportBtn = document.getElementById('scene-import-btn');
    this._sceneImportFile = document.getElementById('scene-import-file');
    this._sceneDownloadBtn = document.getElementById('scene-download-btn');
    this._sceneStatus = document.getElementById('scene-status');
    this._sceneProgressFill = document.getElementById('scene-progress-fill');
    this._sceneRuntime = document.getElementById('scene-runtime');

    this._initUI();
  }

  _loadProject() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return createDefaultProject();
      return normalizeProject(JSON.parse(raw));
    } catch {
      return createDefaultProject();
    }
  }

  _saveProject() {
    this._project.updatedAt = new Date().toISOString();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this._project));
    } catch (e) {

      console.warn('[Scenes] Could not persist project (storage unavailable):', e);
      this._toastStorageError();
    }
  }

  _toastStorageError() {
    const message = 'Scene not saved — browser storage unavailable';
    this._updateStatus(message);
    try {
      const toast = document.getElementById('toast');
      if (toast) {
        toast.textContent = message;
        toast.classList.add('visible');
        clearTimeout(this._storageToastTimer);
        this._storageToastTimer = setTimeout(() => {
          toast.classList.remove('visible');
        }, 2600);
      }
    } catch {                            }
  }

  _initUI() {
    if (!this._sceneSelect) return;

    this._renderSceneSelect();
    this._renderShotList();

    this._sceneSelect.addEventListener('change', () => {
      this._selectedSceneId = this._sceneSelect.value;
      const scene = this._getSelectedScene();
      this._selectedShotId = scene?.shots[0]?.id || null;
      this._renderShotList();
    });

    this._sceneNewBtn?.addEventListener('click', () => this._createScene());
    this._sceneDeleteBtn?.addEventListener('click', () => this._deleteSelectedScene());
    this._sceneCaptureBtn?.addEventListener('click', () => this.captureShot());
    this._sceneUpdateShotBtn?.addEventListener('click', () => this.updateSelectedShot());

    this._sceneStartBtn?.addEventListener('click', () => {
      this.startScene(this._selectedSceneId);
    });

    this._sceneStopBtn?.addEventListener('click', () => {
      this.stopScene('Stopped');
    });

    this._sceneNextBtn?.addEventListener('click', () => {
      this.runNextScene();
    });

    this._sceneExportBtn?.addEventListener('click', () => {
      this.exportProject();
    });

    this._sceneImportBtn?.addEventListener('click', () => {
      this._sceneImportFile?.click();
    });

    this._sceneImportFile?.addEventListener('change', async () => {
      const file = this._sceneImportFile?.files?.[0];
      if (!file) return;
      await this.importProjectFile(file);
      this._sceneImportFile.value = '';
    });

    this._sceneDownloadBtn?.addEventListener('click', () => {
      this.downloadLastRunMetadata();
    });

    this._updateStatus('Ready');
    this._setProgress(0);
    this._setButtons(false);
  }

  _renderSceneSelect() {
    if (!this._sceneSelect) return;

    this._sceneSelect.innerHTML = '';
    for (const scene of this._project.scenes) {
      const option = document.createElement('option');
      option.value = scene.id;
      option.textContent = scene.title;
      this._sceneSelect.appendChild(option);
    }

    if (!this._project.scenes.some((scene) => scene.id === this._selectedSceneId)) {
      this._selectedSceneId = this._project.scenes[0]?.id || null;
    }

    if (this._selectedSceneId) {
      this._sceneSelect.value = this._selectedSceneId;
    }
  }

  _renderShotList() {
    if (!this._sceneShotList) return;

    const scene = this._getSelectedScene();
    this._sceneShotList.innerHTML = '';

    if (!scene || scene.shots.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'scene-shot-empty';
      empty.textContent = 'No shots yet. Use CAPTURE SHOT to save current look.';
      this._sceneShotList.appendChild(empty);
      return;
    }

    if (!scene.shots.some((shot) => shot.id === this._selectedShotId)) {
      this._selectedShotId = scene.shots[0].id;
    }

    for (const shot of scene.shots) {
      const row = document.createElement('div');
      row.className = 'scene-shot-row';
      row.classList.toggle('active', shot.id === this._selectedShotId);

      const top = document.createElement('div');
      top.className = 'scene-shot-top';

      const label = document.createElement('div');
      label.className = 'scene-shot-label';
      label.textContent = shot.title;
      label.addEventListener('click', () => {
        this._selectedShotId = shot.id;
        this._renderShotList();
      });
      label.addEventListener('dblclick', () => {
        const nextTitle = window.prompt('Shot title', shot.title);
        if (!nextTitle) return;
        shot.title = nextTitle.trim() || shot.title;
        this._saveProject();
        this._renderShotList();
      });

      const actions = document.createElement('div');
      actions.className = 'scene-shot-actions';

      const loadBtn = document.createElement('button');
      loadBtn.className = 'scene-shot-btn';
      loadBtn.textContent = 'LOAD';
      loadBtn.addEventListener('click', () => {
        this.loadShot(scene.id, shot.id);
      });

      const deleteBtn = document.createElement('button');
      deleteBtn.className = 'scene-shot-btn scene-shot-danger';
      deleteBtn.textContent = 'DEL';
      deleteBtn.addEventListener('click', () => {
        this.deleteShot(scene.id, shot.id);
      });

      actions.appendChild(loadBtn);
      actions.appendChild(deleteBtn);
      top.appendChild(label);
      top.appendChild(actions);

      const meta = document.createElement('div');
      meta.className = 'scene-shot-meta';
      const mode = shot.visual?.detection?.mode || 'OFF';
      const style = shot.visual?.style || 'normal';
      meta.textContent = `${style.toUpperCase()} · ${mode} · ${shot.durationSec.toFixed(1)}s + ${shot.holdSec.toFixed(1)}s`;

      row.appendChild(top);
      row.appendChild(meta);
      this._sceneShotList.appendChild(row);
    }
  }

  _getSelectedScene() {
    return this._project.scenes.find((scene) => scene.id === this._selectedSceneId) || null;
  }

  _getShot(sceneId, shotId) {
    const scene = this._project.scenes.find((item) => item.id === sceneId);
    const shot = scene?.shots.find((item) => item.id === shotId);
    return { scene, shot };
  }

  _createScene() {
    const sceneName = window.prompt('New scene name', `Scene ${this._project.scenes.length + 1}`);
    if (!sceneName) return;

    const scene = {
      id: uid('scene'),
      title: sceneName.trim() || `Scene ${this._project.scenes.length + 1}`,
      shots: [],
    };

    this._project.scenes.push(scene);
    this._selectedSceneId = scene.id;
    this._selectedShotId = null;
    this._saveProject();
    this._renderSceneSelect();
    this._renderShotList();
  }

  _deleteSelectedScene() {
    const scene = this._getSelectedScene();
    if (!scene) return;

    const ok = window.confirm(`Delete scene "${scene.title}" and all shots?`);
    if (!ok) return;

    this._project.scenes = this._project.scenes.filter((item) => item.id !== scene.id);

    if (!this._project.scenes.length) {
      this._project = createDefaultProject();
    }

    this._selectedSceneId = this._project.scenes[0]?.id || null;
    this._selectedShotId = this._project.scenes[0]?.shots[0]?.id || null;
    this._saveProject();
    this._renderSceneSelect();
    this._renderShotList();
  }

  _captureLayerStates() {
    const layers = {};
    for (const layer of this.dataManager.getAll()) {
      const params = this.dataManager.getLayerParams(layer.id);
      layers[layer.id] = {
        enabled: !!layer.enabled,
        ...(params ? { params } : {}),
      };
    }
    return layers;
  }

  captureShot() {
    const scene = this._getSelectedScene();
    if (!scene) return;

    const camera = this.styleManager.getCameraState();
    if (!camera) {
      this._updateStatus('Cannot capture shot: camera not ready');
      return;
    }

    const shot = normalizeShot({
      id: uid('shot'),
      title: `Shot ${scene.shots.length + 1}`,
      durationSec: DEFAULT_SHOT_DURATION_SEC,
      holdSec: DEFAULT_HOLD_SEC,
      camera,
      visual: this.styleManager.getVisualState(),
      layers: this._captureLayerStates(),
    }, scene.shots.length);

    scene.shots.push(shot);
    this._selectedShotId = shot.id;
    this._saveProject();
    this._renderShotList();
    this._updateStatus(`Captured: ${scene.title} / ${shot.title}`);
  }

  updateSelectedShot() {
    const scene = this._getSelectedScene();
    if (!scene) return;

    const shot = scene.shots.find((item) => item.id === this._selectedShotId);
    if (!shot) {
      this._updateStatus('Select a shot first');
      return;
    }

    const camera = this.styleManager.getCameraState();
    if (!camera) return;

    shot.camera = camera;
    shot.visual = this.styleManager.getVisualState();
    shot.layers = this._captureLayerStates();

    this._saveProject();
    this._renderShotList();
    this._updateStatus(`Updated: ${scene.title} / ${shot.title}`);
  }

  deleteShot(sceneId, shotId) {
    const { scene, shot } = this._getShot(sceneId, shotId);
    if (!scene || !shot) return;

    const ok = window.confirm(`Delete shot "${shot.title}"?`);
    if (!ok) return;

    scene.shots = scene.shots.filter((item) => item.id !== shot.id);
    this._selectedShotId = scene.shots[0]?.id || null;
    this._saveProject();
    this._renderShotList();
  }

  async loadShot(sceneId, shotId, { flyDuration = 2.2 } = {}) {
    if (this._running) return;
    const { scene, shot } = this._getShot(sceneId, shotId);
    if (!scene || !shot) return;

    if (!this._claimCameraOwnership()) return;

    this._loadAbort?.abort();
    const controller = new AbortController();
    this._loadAbort = controller;
    const token = this._loadToken(++this._loadGeneration, controller.signal);

    this._selectedSceneId = scene.id;
    this._selectedShotId = shot.id;
    this._renderSceneSelect();
    this._renderShotList();

    await this.styleManager.applyVisualState(shot.visual, { isCurrent: () => !token.cancelled });
    if (token.cancelled) return;
    await this._applyLayerStates(shot.layers || {}, token);
    if (token.cancelled) return;
    await this._flyCamera(shot.camera, flyDuration, token);
    if (token.cancelled) return;

    if (this._loadAbort === controller) this._loadAbort = null;
    this._updateStatus(`Loaded: ${scene.title} / ${shot.title}`);
    this._updateRuntime('');
  }

  _loadToken(generation, signal = undefined) {
    const director = this;
    return {
      signal,
      get cancelled() {
        return director._loadGeneration !== generation;
      },
    };
  }

  _claimCameraOwnership() {

    if (typeof this.styleManager?.runImmediateNavigation !== 'function') return true;
    const claimed = this.styleManager.runImmediateNavigation('scene', () => true);
    if (claimed === false) {
      this._updateStatus('Camera unavailable — exit cockpit first');
      return false;
    }
    return true;
  }

  _buildPlaybackQueue(startSceneId, { single = false } = {}) {
    if (!this._project.scenes.length) return [];

    const startIdx = Math.max(0, this._project.scenes.findIndex((scene) => scene.id === startSceneId));
    const ordered = single
      ? this._project.scenes.slice(startIdx, startIdx + 1)
      : [
        ...this._project.scenes.slice(startIdx),
        ...this._project.scenes.slice(0, startIdx),
      ];

    const queue = [];
    for (const scene of ordered) {
      for (const shot of scene.shots) {
        queue.push({ scene, shot });
      }
    }
    return queue;
  }

  listScenes() {
    return this._project.scenes.map((scene) => ({
      id: scene.id,
      title: scene.title,
      shots: scene.shots.length,
    }));
  }

  findSceneByQuery(query) {
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return null;
    const scene = this._project.scenes.find((item) => item.id === query)
      || this._project.scenes.find((item) => item.title.toLowerCase() === q)
      || this._project.scenes.find((item) => item.title.toLowerCase().includes(q));
    return scene ? { id: scene.id, title: scene.title, shots: scene.shots.length } : null;
  }

  getPlaybackStatus() {
    return {
      running: this._running,
      selectedSceneId: this._selectedSceneId,
      sceneCount: this._project.scenes.length,
    };
  }

  get running() {
    return this._running;
  }

  async startScene(sceneId, { single = false } = {}) {
    if (this._running) return { started: false, reason: 'already-running' };

    const queue = this._buildPlaybackQueue(sceneId || this._selectedSceneId || this._project.scenes[0]?.id, { single });
    if (!queue.length) {
      this._updateStatus('No shots to run');
      return { started: false, reason: 'no-shots' };
    }

    if (!this._claimCameraOwnership()) {
      return { started: false, reason: 'camera-unavailable' };
    }

    this._loadAbort?.abort();
    this._loadAbort = null;
    this._loadGeneration++;

    this._running = true;
    document.body.classList.add('scene-playback-mode');
    this._setButtons(true);
    this._setProgress(0);

    this._runAbort = new AbortController();
    this._runToken = { cancelled: false, signal: this._runAbort.signal };
    const token = this._runToken;
    this.styleManager.setRecordingMode(true, {
      hidePanels: true,
      hudMode: 'full',
      safeFrame: '16:9',
    });

    const estimatedDurationSec = queue.reduce((sum, item) => {
      return sum + (item.shot.durationSec || 0) + (item.shot.holdSec || 0);
    }, 0);

    this._activeRun = {
      recipeId: `project-${PROJECT_VERSION}`,
      title: 'Editable Scene Run',
      startedAt: new Date().toISOString(),
      estimatedDurationSec,
      scenesRun: queue.length,
      events: [],
    };

    this._startProgressTicker(estimatedDurationSec || 1);
    this._logEvent('scene_run_start', { count: queue.length });
    document.addEventListener('keydown', this._onKeyDown);

    try {

      for (let idx = 0; idx < queue.length; idx++) {
        if (token.cancelled) break;
        const { scene, shot } = queue[idx];

        this._selectedSceneId = scene.id;
        this._selectedShotId = shot.id;
        this._renderSceneSelect();
        this._renderShotList();

        this._updateStatus(`Running ${idx + 1}/${queue.length}: ${scene.title} / ${shot.title}`);
        this._updateRuntime(`${scene.title} · ${shot.title}`);

        this._logEvent('shot_start', {
          sceneId: scene.id,
          shotId: shot.id,
          title: shot.title,
          index: idx,
        });

        await this.styleManager.applyVisualState(shot.visual || {}, {
          isCurrent: () => !token.cancelled,
        });
        if (token.cancelled) break;
        await this._applyLayerStates(shot.layers || {}, token);
        if (token.cancelled) break;
        await this._flyCamera(shot.camera, shot.durationSec || DEFAULT_SHOT_DURATION_SEC, token);
        if (token.cancelled) break;

        await this._sleep((shot.holdSec || 0) * 1000, token);
        if (token.cancelled) break;

        this._logEvent('shot_end', {
          sceneId: scene.id,
          shotId: shot.id,
          index: idx,
        });
      }

      if (!token.cancelled) {
        this._setProgress(1);
        this._updateStatus('Scene run complete');
        this._logEvent('scene_run_complete', {});
      }
    } catch (error) {
      this._updateStatus(`Error: ${error.message || 'run failed'}`);
      this._logEvent('scene_run_error', { message: error.message || 'unknown error' });
    } finally {
      this._finishRun();
    }
  }

  async runNextScene() {
    if (this._running) return;

    const queue = this._buildPlaybackQueue(this._selectedSceneId || this._project.scenes[0]?.id);
    if (!queue.length) return;

    let next = queue[0];
    if (this._selectedShotId) {
      const idx = queue.findIndex((item) => item.shot.id === this._selectedShotId);
      if (idx >= 0) next = queue[(idx + 1) % queue.length];
    }

    await this.loadShot(next.scene.id, next.shot.id);
  }

  stopScene(reason = 'Stopped') {
    if (!this._running || !this._runToken) return;
    this._runToken.cancelled = true;
    this._runAbort?.abort();
    this.viewer.camera.cancelFlight();
    this._updateStatus(reason);
    this._logEvent('scene_stopped', { reason });
  }

  exportProject() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `scene-presets-${stamp}.json`;
    const payload = JSON.stringify(this._project, null, 2);

    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async importProjectFile(file) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      this._project = normalizeProject(parsed);
      this._selectedSceneId = this._project.scenes[0]?.id || null;
      this._selectedShotId = this._project.scenes[0]?.shots[0]?.id || null;
      this._saveProject();
      this._renderSceneSelect();
      this._renderShotList();
      this._updateStatus(`Imported ${file.name}`);
    } catch {
      this._updateStatus('Import failed (invalid JSON)');
    }
  }

  downloadLastRunMetadata() {
    if (!this._lastRunJson) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `scene-run-${stamp}.json`;
    const blob = new Blob([this._lastRunJson], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async _applyLayerStates(targetStates, token = null) {
    const applied = [];
    const refused = [];
    const abort = () => ({ applied, refused, cancelled: true });
    if (token?.cancelled) return abort();

    await this._exitIsolatingContextMode();
    if (token?.cancelled) return abort();

    const signal = token?.signal;
    const registered = new Set(this.dataManager.getAll().map((layer) => layer.id));
    for (const { id, enabled, params } of sceneLayerPlan(targetStates, registered)) {
      const settled = await this.dataManager.setEnabled(id, enabled, signal ? { signal } : undefined);
      if (token?.cancelled) return abort();
      if (settled === false) {
        refused.push(id);
        console.warn(`[Scenes] Layer refused: ${id} → ${enabled ? 'on' : 'off'}`);
        continue;
      }
      applied.push(id);
      if (params) {
        this.dataManager.setLayerParams(id, params);
      }
    }

    if (refused.length) {
      this._updateStatus(`Layers refused: ${refused.join(', ')}`);
      this._logEvent('shot_layers_refused', { layerIds: [...refused] });
    }
    return { applied, refused, cancelled: false };
  }

  async _exitIsolatingContextMode() {

    if (typeof this.styleManager?.getContextModeState !== 'function') return false;
    if (typeof this.styleManager?.setContextMode !== 'function') return false;

    const state = this.styleManager.getContextModeState() || {};

    const mode = state.entering || state.mode || null;
    if (!sceneRequiresContextModeExit(mode)) return false;

    const result = await this.styleManager.setContextMode('off');
    if (result && result.ok === false) {
      console.warn(`[Scenes] Could not exit ${mode}:`, result.error || 'unknown reason');
      this._updateStatus(`Could not exit ${mode} — scene layers may be refused`);
      this._logEvent('context_mode_exit_failed', { mode, error: result.error || null });
      return false;
    }
    this._logEvent('context_mode_exited', { mode });
    return true;
  }

  async _flyCamera(cameraState, durationSec, token) {
    if (!cameraState || token.cancelled) return;

    this.styleManager?.clearSearchedLocation?.();

    const duration = Math.max(0.2, Number(durationSec) || DEFAULT_SHOT_DURATION_SEC);
    const destination = Cesium.Cartesian3.fromDegrees(
      cameraState.lon,
      cameraState.lat,
      cameraState.alt
    );

    await new Promise((resolve) => {

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };

      this.viewer.camera.flyTo({
        destination,
        orientation: {
          heading: Cesium.Math.toRadians(cameraState.heading || 0),
          pitch: Cesium.Math.toRadians(cameraState.pitch || -35),
          roll: Cesium.Math.toRadians(cameraState.roll || 0),
        },
        duration,
        easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
        complete: finish,
        cancel: finish,
      });

      setTimeout(finish, (duration + 0.6) * 1000);
    });
  }

  async _sleep(ms, token) {
    if (ms <= 0 || token.cancelled) return;
    const endAt = Date.now() + ms;
    while (Date.now() < endAt) {
      if (token.cancelled) return;
      await new Promise((resolve) => setTimeout(resolve, 70));
    }
  }

  _startProgressTicker(totalSec) {
    clearInterval(this._progressTimer);
    const startMs = Date.now();
    const totalMs = Math.max(1000, totalSec * 1000);
    this._progressTimer = setInterval(() => {
      if (!this._running) return;
      const elapsedMs = Date.now() - startMs;
      this._setProgress(elapsedMs / totalMs);
    }, 100);
  }

  _finishRun() {
    clearInterval(this._progressTimer);
    this._progressTimer = null;
    document.removeEventListener('keydown', this._onKeyDown);

    this._runAbort?.abort();
    this._runAbort = null;

    this.styleManager.setRecordingMode(false);
    document.body.classList.remove('scene-playback-mode');
    this._updateRuntime('');
    this._running = false;

    if (this._activeRun) {
      this._activeRun.endedAt = new Date().toISOString();
      this._activeRun.wasCancelled = this._runToken?.cancelled || false;
      this._lastRun = this._activeRun;
      this._lastRunJson = JSON.stringify(this._activeRun, null, 2);
      this._activeRun = null;
    }

    this._runToken = null;
    this._setButtons(false);
  }

  _setButtons(isRunning) {
    if (this._sceneStartBtn) this._sceneStartBtn.disabled = isRunning;
    if (this._sceneNextBtn) this._sceneNextBtn.disabled = isRunning;
    if (this._sceneSelect) this._sceneSelect.disabled = isRunning;

    if (this._sceneNewBtn) this._sceneNewBtn.disabled = isRunning;
    if (this._sceneDeleteBtn) this._sceneDeleteBtn.disabled = isRunning;
    if (this._sceneCaptureBtn) this._sceneCaptureBtn.disabled = isRunning;
    if (this._sceneUpdateShotBtn) this._sceneUpdateShotBtn.disabled = isRunning;
    if (this._sceneExportBtn) this._sceneExportBtn.disabled = isRunning;
    if (this._sceneImportBtn) this._sceneImportBtn.disabled = isRunning;

    if (this._sceneStopBtn) this._sceneStopBtn.disabled = !isRunning;
    if (this._sceneDownloadBtn) this._sceneDownloadBtn.disabled = !this._lastRunJson;
    if (this._scenePanel) this._scenePanel.classList.toggle('running', isRunning);
  }

  _setProgress(progress) {
    if (!this._sceneProgressFill) return;
    const pct = Math.round(clamp01(progress) * 100);
    this._sceneProgressFill.style.width = `${pct}%`;
    this._sceneProgressFill.textContent = `${pct}%`;
  }

  _updateStatus(text) {
    if (this._sceneStatus) this._sceneStatus.textContent = text;
  }

  _updateRuntime(text) {
    if (!this._sceneRuntime) return;
    this._sceneRuntime.textContent = text;
    this._sceneRuntime.classList.toggle('active', !!text);
  }

  _logEvent(type, payload) {
    if (!this._activeRun) return;
    this._activeRun.events.push({
      t: new Date().toISOString(),
      type,
      payload: payload || null,
    });
  }

  _onKeyDown(event) {
    if (event.key === ESCAPE_KEY && this._running) {
      this.stopScene('Stopped (Esc)');
    }
  }
}
