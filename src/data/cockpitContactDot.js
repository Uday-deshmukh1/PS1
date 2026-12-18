

export function cockpitContactDotImage() {
  if (cockpitContactDotImage._dataUrl) return cockpitContactDotImage._dataUrl;

  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, 16, 16);

  ctx.save();
  ctx.shadowBlur = 2.5;
  ctx.shadowColor = 'rgba(255, 255, 255, 0.55)';
  ctx.beginPath();
  ctx.arc(8, 8, 4.25, 0, Math.PI * 2);
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.82)';
  ctx.stroke();
  ctx.shadowBlur = 1.5;
  ctx.beginPath();
  ctx.arc(8, 8, 1.55, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.98)';
  ctx.fill();
  ctx.restore();

  cockpitContactDotImage._dataUrl = canvas.toDataURL('image/png');
  return cockpitContactDotImage._dataUrl;
}

cockpitContactDotImage._dataUrl = null;
