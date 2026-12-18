

const MAX_PRIMARY = 18;

const MAX_SECONDARY = 26;

const M_TO_FT = 3.28084;

export function formatFlightLevel(altitudeMeters) {
  if (!Number.isFinite(altitudeMeters) || altitudeMeters <= 0) return '';
  const fl = Math.round((altitudeMeters * M_TO_FT) / 100);
  return 'FL' + String(fl).padStart(3, '0');
}

export function formatKnots(knots) {
  if (!Number.isFinite(knots) || knots <= 0) return '';
  return Math.round(knots) + ' kn';
}

export function monoTextWidth(text, charWidth) {
  if (!text) return 0;
  return text.length * charWidth;
}

export function composeLabel(obj) {
  const src = obj || {};
  const primary = String(src.id || '').slice(0, MAX_PRIMARY);
  const parts = [src.klass, src.metric]
    .map((s) => (s == null ? '' : String(s).trim()))
    .filter((s) => s.length > 0);
  const secondary = parts.join(' · ').slice(0, MAX_SECONDARY);
  return { primary, secondary };
}

export function acquireAlpha(firstSeenMs, nowMs, fadeMs) {
  if (!Number.isFinite(firstSeenMs) || !(fadeMs > 0)) return 1;
  const elapsed = nowMs - firstSeenMs;
  if (elapsed <= 0) return 0;
  if (elapsed >= fadeMs) return 1;
  return elapsed / fadeMs;
}

export function appendCornerBracket(sink, sx, sy, halfW, halfH) {
  const x0 = sx - halfW;
  const y0 = sy - halfH;
  const x1 = sx + halfW;
  const y1 = sy + halfH;
  const seg = Math.max(4, Math.floor(Math.min(halfW, halfH) * 0.55));

  sink.moveTo(x0, y0 + seg);
  sink.lineTo(x0, y0);
  sink.lineTo(x0 + seg, y0);

  sink.moveTo(x1 - seg, y0);
  sink.lineTo(x1, y0);
  sink.lineTo(x1, y0 + seg);

  sink.moveTo(x1, y1 - seg);
  sink.lineTo(x1, y1);
  sink.lineTo(x1 - seg, y1);

  sink.moveTo(x0 + seg, y1);
  sink.lineTo(x0, y1);
  sink.lineTo(x0, y1 - seg);
}

export function resolveTier(obj) {
  if (obj && obj.tier) return obj.tier;
  const t = obj && obj.type;
  if (t === 'SEA') return 'sea';
  if (t === 'SAT') return 'space';
  if (t === 'VEH') return 'vehicle';
  return 'civil';
}

export function measureLabelCard(primary, secondary, charWidth) {
  const padX = 6;
  const padY = 4;
  const lineH = 11;
  const ASC = 8;
  const DESC = 3;
  const accentW = 3;
  const accentGap = 4;
  const hasSec = !!(secondary && secondary.length);
  const wId = monoTextWidth(primary, charWidth);
  const wSub = hasSec ? monoTextWidth(secondary, charWidth) : 0;
  const textW = Math.max(wId, wSub);
  const w = Math.ceil(accentW + accentGap + textW + padX);
  const idBase = padY + ASC;
  const subBase = hasSec ? idBase + lineH : 0;
  const lastBase = hasSec ? subBase : idBase;
  const h = lastBase + DESC + padY;
  const textX = accentW + accentGap;
  return { w, h, idBase, subBase, textX, hasSec };
}

export function measureTrackLabel(primary, micro, charWidth) {
  const padX = 6;
  const padY = 4;
  const ASC = 8;
  const DESC = 3;
  const tickW = 3;
  const tickGap = 4;
  const microGap = 6;
  const MICRO_SCALE = 0.9;
  const hasMicro = !!(micro && micro.length);
  const wPrimary = monoTextWidth(primary, charWidth);
  const wMicro = hasMicro ? monoTextWidth(micro, charWidth * MICRO_SCALE) : 0;
  const textW = wPrimary + (hasMicro ? microGap + wMicro : 0);
  const w = Math.ceil(tickW + tickGap + textW + padX);
  const baseline = padY + ASC;
  const h = baseline + DESC + padY;
  const primaryX = tickW + tickGap;
  const microX = primaryX + wPrimary + microGap;
  return { w, h, baseline, primaryX, microX, hasMicro };
}

export function rectIntersectsAny(rect, obstacles, padding = 0) {
  if (!rect || !Array.isArray(obstacles)) return false;
  return obstacles.some((obstacle) => obstacle
    && rect.x < obstacle.x + obstacle.w + padding
    && rect.x + rect.w + padding > obstacle.x
    && rect.y < obstacle.y + obstacle.h + padding
    && rect.y + rect.h + padding > obstacle.y);
}

export function nearFarScale(distance, near, nearValue, far, farValue) {
  if (!(far > near)) return nearValue;
  if (distance <= near) return nearValue;
  if (distance >= far) return farValue;
  const t = (distance - near) / (far - near);
  return nearValue + t * (farValue - nearValue);
}
