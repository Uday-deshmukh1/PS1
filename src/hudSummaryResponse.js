export const HUD_SUMMARY_UNCONFIGURED_CODE = 'OPENAI_NOT_CONFIGURED';

export function keylessHudSummaryResponse(apiKey) {
  if (String(apiKey ?? '').trim()) return null;
  return {
    statusCode: 200,
    payload: {
      configured: false,
      code: HUD_SUMMARY_UNCONFIGURED_CODE,
      error: null,
      summary: null,
    },
  };
}

export function isHudSummaryUnconfigured(status, data) {
  const keys = data !== null && typeof data === 'object' && !Array.isArray(data)
    ? Object.keys(data)
    : [];
  return keys.length === 4
    && status === 200
    && data?.configured === false
    && data?.code === HUD_SUMMARY_UNCONFIGURED_CODE
    && data?.error === null
    && data?.summary === null;
}
