

const EMPTY = Object.freeze({ city: '📍 Location: --', poi: 'Landmark: --' });

export function addressSegments(label) {
  return String(label ?? '')
    .split(',')
    .map((segment) => segment.trim())
    .filter(Boolean);
}

export function locationMiniStatus({
  city = null,
  currentPoi = null,
  searchedLabel = '',
} = {}) {
  if (city?.name) {
    const fallbackPoi = city.pois?.[0] || null;
    return {
      city: `📍 ${city.name}`,
      poi: currentPoi?.name || fallbackPoi?.name || '--',
    };
  }

  const segments = addressSegments(searchedLabel);
  if (segments.length) {
    return {
      city: `📍 ${segments[0]}`,

      poi: segments.length > 1 ? segments.slice(1).join(', ') : 'Searched location',
    };
  }

  return { ...EMPTY };
}

export default locationMiniStatus;
