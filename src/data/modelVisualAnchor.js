import * as Cesium from 'cesium';

const CENTERED_MODEL = Object.freeze([0, 0, 0]);

export const MODEL_VISUAL_CENTER_NATIVE = Object.freeze({
  '/models/airplane.glb': CENTERED_MODEL,
  '/models/jet.glb': CENTERED_MODEL,
});

export const MODEL_TRAIL_ANCHOR_NATIVE = Object.freeze({
  '/models/airplane.glb': Object.freeze([24.0879, -2.2163, 0]),
  '/models/jet.glb': Object.freeze([18.9103, 0.1266, 0]),
  '/models/bell206.glb': Object.freeze([5.2077, -0.0005, 0]),
  '/models/c172.glb': Object.freeze([3.6816, -0.2425, 0]),
  '/models/citation2.glb': Object.freeze([6.8804, -0.6136, 0]),
  '/models/mq9.glb': Object.freeze([5.1951, -1.1516, 0]),
  '/models/b789.glb': Object.freeze([30.1007, -3.4814, 0]),
  '/models/atr72.glb': Object.freeze([12.9785, -1.2935, 0]),
});

const AXIS_CORRECTION = Cesium.Matrix4.multiplyTransformation(
  Cesium.Axis.Y_UP_TO_Z_UP, Cesium.Axis.Z_UP_TO_X_UP, new Cesium.Matrix4(),
);
const _anchorScratch = new Cesium.Cartesian3();
const _chainScratch = new Cesium.Matrix4();

export function modelAnchorWorld(model, nativeAnchor, result) {
  if (!model || !model.modelMatrix || !nativeAnchor || !result) return null;
  const scale = Number.isFinite(model.computedScale) ? model.computedScale : 1;
  _anchorScratch.x = (nativeAnchor[0] || 0) * scale;
  _anchorScratch.y = (nativeAnchor[1] || 0) * scale;
  _anchorScratch.z = (nativeAnchor[2] || 0) * scale;

  const components = model?.sceneGraph?.components?.transform;
  Cesium.Matrix4.multiplyTransformation(
    model.modelMatrix,
    components || Cesium.Matrix4.IDENTITY,
    _chainScratch,
  );
  Cesium.Matrix4.multiplyTransformation(_chainScratch, AXIS_CORRECTION, _chainScratch);
  return Cesium.Matrix4.multiplyByPoint(_chainScratch, _anchorScratch, result);
}

export function visualCenterForModel(url) {
  return MODEL_VISUAL_CENTER_NATIVE[url] || CENTERED_MODEL;
}

export function trailAnchorForModel(url) {
  return MODEL_TRAIL_ANCHOR_NATIVE[url] || visualCenterForModel(url);
}

export function trailHeadStart(start, anchor, center, radiusM, result) {
  if (!start) return null;

  if (!anchor || !center || !result) return start;
  if (!Number.isFinite(radiusM) || radiusM <= 0) return start;
  const startD = Math.hypot(start.x - center.x, start.y - center.y, start.z - center.z);
  if (startD >= radiusM) return start;
  const anchorD = Math.hypot(anchor.x - center.x, anchor.y - center.y, anchor.z - center.z);

  if (!(radiusM > anchorD)) return null;
  const revealed = (startD - anchorD) / (radiusM - anchorD);
  if (revealed <= 0) return null;
  result.x = anchor.x + (start.x - anchor.x) * revealed;
  result.y = anchor.y + (start.y - anchor.y) * revealed;
  result.z = anchor.z + (start.z - anchor.z) * revealed;
  return result;
}

export function modelVisualAnchor(modelMatrix, nativeCenter, scale, result) {
  if (!modelMatrix || !result) return null;
  const safeScale = Number.isFinite(scale) ? scale : 1;
  const x = (nativeCenter?.[0] || 0) * safeScale;
  const y = (nativeCenter?.[1] || 0) * safeScale;
  const z = (nativeCenter?.[2] || 0) * safeScale;
  result.x = modelMatrix[0] * x + modelMatrix[4] * y + modelMatrix[8] * z + modelMatrix[12];
  result.y = modelMatrix[1] * x + modelMatrix[5] * y + modelMatrix[9] * z + modelMatrix[13];
  result.z = modelMatrix[2] * x + modelMatrix[6] * y + modelMatrix[10] * z + modelMatrix[14];
  return result;
}
