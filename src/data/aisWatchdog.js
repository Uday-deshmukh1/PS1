

export const AIS_WATCHDOG_DEFAULTS = Object.freeze({

  staleMs: 120_000,

  recycleAfterMs: 300_000,

  backoffMs: Object.freeze([5_000, 15_000, 60_000, 300_000]),

  downRetryMs: 900_000,

  authProbeMs: 3_600_000,
});

export const AIS_WATCHDOG_STATUSES = Object.freeze([
  'idle',
  'missing-key',
  'unsupported',
  'connecting',
  'live',
  'stale',
  'reconnecting',
  'down',
  'auth-failed',
]);

export const AIS_FAILURE_KINDS = Object.freeze(['transport', 'auth', 'rate-limit']);

const QUIET_TERMINAL = new Set(['down', 'auth-failed']);

export function isLiveAisStatus(status) {
  return status === 'live';
}

export function parseSilenceTimeoutEnv(raw, warn) {
  if (raw === undefined || raw === null) return { kind: 'default' };
  const text = String(raw).trim();
  if (!text) return { kind: 'default' };
  if (!/^\d+(\.\d+)?$/.test(text)) {
    warn?.(
      `[AISStream] Ignoring AISSTREAM_SILENCE_TIMEOUT_MS="${raw}" (not a non-negative number); `
      + `using the ${AIS_WATCHDOG_DEFAULTS.staleMs}ms default.`,
    );
    return { kind: 'default' };
  }
  const value = Number(text);
  if (!Number.isFinite(value)) return { kind: 'default' };
  if (value === 0) return { kind: 'off' };
  return { kind: 'timeout', value };
}

const DEFAULT_CLOCK = Object.freeze({
  wall: () => Date.now(),
  mono: () => performance.now(),
});

export function createAisWatchdog(options = {}) {
  const staleMs = positiveOr(options.staleMs, AIS_WATCHDOG_DEFAULTS.staleMs);
  const recycleAfterMs = Math.max(
    staleMs,
    positiveOr(options.recycleAfterMs, AIS_WATCHDOG_DEFAULTS.recycleAfterMs),
  );
  const backoffMs = Array.isArray(options.backoffMs) && options.backoffMs.length
    ? options.backoffMs.map((ms) => positiveOr(ms, 5_000))
    : [...AIS_WATCHDOG_DEFAULTS.backoffMs];
  const downRetryMs = positiveOr(options.downRetryMs, AIS_WATCHDOG_DEFAULTS.downRetryMs);
  const authProbeMs = positiveOr(options.authProbeMs, AIS_WATCHDOG_DEFAULTS.authProbeMs);
  const clock = options.clock || DEFAULT_CLOCK;

  let status = 'idle';

  let generation = Math.max(0, Number(options.startGeneration) || 0);

  let owned = null;

  let silenceSinceMono = 0;

  let lastMessageWall = 0;

  let reconnectAttempt = 0;

  let nextAttemptMono = 0;
  let error = null;

  let silenceWatchArmed = true;

  let keyFingerprint = null;

  function release() {
    owned = null;
  }

  function isExhausted() {
    return reconnectAttempt > backoffMs.length;
  }

  function scheduleRetry(kind, retryAfterMs) {
    const monoNow = clock.mono();

    const effective = status === 'auth-failed' && kind !== 'auth' ? 'auth' : kind;
    reconnectAttempt += 1;

    if (effective === 'auth') {

      status = 'auth-failed';
      nextAttemptMono = monoNow + authProbeMs;
      return;
    }

    if (effective === 'rate-limit') {

      reconnectAttempt = Math.max(reconnectAttempt, backoffMs.length);
      const wait = positiveOr(retryAfterMs, backoffMs[backoffMs.length - 1]);
      status = isExhausted() ? 'down' : 'reconnecting';
      nextAttemptMono = monoNow + (isExhausted() ? Math.max(wait, downRetryMs) : wait);
      return;
    }

    if (isExhausted()) {
      status = 'down';
      nextAttemptMono = monoNow + downRetryMs;
      return;
    }
    status = 'reconnecting';
    nextAttemptMono = monoNow + backoffMs[reconnectAttempt - 1];
  }

  function terminateOwned(reason) {
    if (owned === null) return [];
    const generationToKill = owned;
    release();
    return [{ type: 'terminate', generation: generationToKill, reason }];
  }

  function configure(env) {
    silenceWatchArmed = env.silenceWatch !== false;

    if (!env.hasKey) {
      const actions = terminateOwned('key-absent');
      status = 'missing-key';
      error = 'AISSTREAM_API_KEY is not set';
      reconnectAttempt = 0;
      keyFingerprint = null;
      return actions;
    }
    if (env.hasTransport === false) {
      const actions = terminateOwned('no-transport');
      status = 'unsupported';
      error = 'Node WebSocket transport is unavailable';
      return actions;
    }

    const nextFingerprint = env.keyFingerprint ?? null;
    const credentialChanged = keyFingerprint !== null && nextFingerprint !== keyFingerprint;
    keyFingerprint = nextFingerprint;
    if (credentialChanged) {

      const actions = terminateOwned('key-rotated');
      status = 'idle';
      error = null;
      reconnectAttempt = 0;
      nextAttemptMono = clock.mono();
      return actions;
    }

    if (status === 'missing-key' || status === 'unsupported') {
      status = 'idle';
      error = null;
      reconnectAttempt = 0;
      nextAttemptMono = clock.mono();
    }
    return [];
  }

  function tick() {
    if (status === 'missing-key' || status === 'unsupported') return [];
    const monoNow = clock.mono();

    if (owned !== null) {

      if (status === 'auth-failed') {

        if (monoNow - silenceSinceMono >= authProbeMs) {
          const actions = terminateOwned('auth-probe-expired');
          scheduleRetry('auth');
          return actions;
        }
        return [];
      }

      if (!silenceWatchArmed) return [];
      const silentFor = monoNow - silenceSinceMono;
      if (silentFor >= recycleAfterMs) {
        error = `AISStream delivered no data for ${Math.round(silentFor / 1000)}s`;
        const actions = terminateOwned('silent');
        scheduleRetry('transport');
        return actions;
      }
      if (silentFor >= staleMs) status = 'stale';
      return [];
    }

    if (monoNow < nextAttemptMono) return [];
    generation += 1;
    owned = generation;

    silenceSinceMono = monoNow;

    if (!QUIET_TERMINAL.has(status)) status = 'connecting';
    return [{ type: 'connect', generation }];
  }

  function ownsGeneration(eventGeneration) {
    return owned !== null && eventGeneration === owned;
  }

  function onOpen(eventGeneration) {
    if (!ownsGeneration(eventGeneration)) {
      return [{ type: 'terminate', generation: eventGeneration, reason: 'orphan' }];
    }
    if (!QUIET_TERMINAL.has(status) && status !== 'stale') status = 'connecting';
    return [];
  }

  function onMessage(eventGeneration) {
    if (!ownsGeneration(eventGeneration)) {
      return [{ type: 'terminate', generation: eventGeneration, reason: 'orphan' }];
    }
    const monoNow = clock.mono();
    silenceSinceMono = monoNow;
    lastMessageWall = clock.wall();
    reconnectAttempt = 0;
    error = null;
    status = 'live';
    return [];
  }

  function onClose(eventGeneration) {
    if (!ownsGeneration(eventGeneration)) return [];
    release();
    if (!error) error = 'AISStream websocket closed';
    scheduleRetry('transport');
    return [];
  }

  function onFailure(eventGeneration, detail = {}) {
    if (!ownsGeneration(eventGeneration)) return [];
    const kind = AIS_FAILURE_KINDS.includes(detail.kind) ? detail.kind : 'transport';

    if (!(status === 'auth-failed' && kind !== 'auth')) {
      error = detail.message || defaultFailureMessage(kind);
    }
    const actions = terminateOwned(kind);
    scheduleRetry(kind, detail.retryAfterMs);
    return actions;
  }

  function dispose() {
    const actions = terminateOwned('dispose');
    status = 'idle';
    reconnectAttempt = 0;
    nextAttemptMono = 0;
    silenceSinceMono = 0;
    lastMessageWall = 0;
    error = null;
    keyFingerprint = null;

    return actions;
  }

  function highWaterGeneration() {
    return generation;
  }

  function snapshot() {
    const monoNow = clock.mono();
    const wallNow = clock.wall();
    const silentForMs = owned !== null ? Math.max(0, monoNow - silenceSinceMono) : null;
    const waitingMs = Math.max(0, nextAttemptMono - monoNow);
    return {
      status,
      error,
      lastMessageAt: lastMessageWall || null,
      silentForMs,
      reconnectAttempt,

      nextAttemptAt: (status === 'reconnecting' || status === 'down' || status === 'auth-failed')
        ? wallNow + waitingMs
        : null,
      watchdog: silenceWatchArmed ? 'armed' : 'custom-subscription-off',
      staleAfterMs: staleMs,
    };
  }

  function debugState() {
    return { status, owned, generation, reconnectAttempt, lastMessageAt: lastMessageWall };
  }

  return {
    configure,
    tick,
    onOpen,
    onMessage,
    onClose,
    onFailure,
    dispose,
    snapshot,
    debugState,
    highWaterGeneration,
  };
}

function defaultFailureMessage(kind) {
  if (kind === 'auth') return 'AISStream rejected the API key';
  if (kind === 'rate-limit') return 'AISStream rate-limited this key';
  return 'AISStream websocket error';
}

function positiveOr(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
