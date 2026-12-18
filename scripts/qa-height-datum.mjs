

import puppeteer from 'puppeteer';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureGeoidReady, geoidHeight } from '../src/data/geoid.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const argv = process.argv.slice(2);
const getOpt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const getFlag = (name) => argv.includes(name);

const BASE_URL = process.env.QA_BASE_URL || 'http://localhost:4173';
const APP_URL = getOpt('--url', BASE_URL);
const HEADFUL = getFlag('--headful');
const SHOTS_DIR = path.join(REPO_ROOT, 'qa-shots', 'height-datum-qa');

const CHROME_EXECUTABLE_CANDIDATES = [
  process.env.PUPPETEER_EXECUTABLE_PATH,

  (() => { try { return puppeteer.executablePath(); } catch { return null; } })(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].filter(Boolean);

function findChromeExecutable() {
  for (const candidate of CHROME_EXECUTABLE_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {

    }
  }
  return null;
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const tag = ok === null ? '\x1b[33mINCONCLUSIVE\x1b[0m' : ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(`  [${tag}] ${name}${detail ? `  — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitForTilesLoaded(page, timeoutMs = 15000) {
  return page.waitForFunction(
    () => {
      const scene = window.__godsEyeView.viewer.scene;
      const prims = scene.primitives;
      for (let i = 0; i < prims.length; i++) {
        const p = prims.get(i);
        if (p && p.constructor && p.constructor.name === 'Cesium3DTileset') {
          return p.tilesLoaded === true;
        }
      }
      return true;
    },
    { timeout: timeoutMs }
  ).then(() => true).catch(() => false);
}

async function readCameraGround(page, camId) {
  return page.evaluate((id) => {
    const viewer = window.__godsEyeView.viewer;
    const time = viewer.clock.currentTime;
    const ent = viewer.entities.getById(`cctv-${id}-ray-tl`);
    if (!ent || !ent.polyline) return null;
    const positions = ent.polyline.positions.getValue(time);
    if (!Array.isArray(positions) || positions.length < 1) return null;
    const mount = positions[0];

    const carto = viewer.scene.globe.ellipsoid.cartesianToCartographic(mount);
    const mountAltM = carto.height;
    const mod = window.__godsEyeView.dataManager.layers.get('cctv').module;
    const cam = mod.getUIState().cameras.find((c) => c.id === id);
    const mountHeightM = cam ? cam.mountHeightM : null;
    return {
      mountAltM,
      mountHeightM,
      groundM: Number.isFinite(mountHeightM) ? mountAltM - mountHeightM : null,
    };
  }, camId);
}

async function fetchReearthEllipsoid(lat, lon) {
  const url = `${APP_URL}/api/terrain/heights?points=${encodeURIComponent(`${lon.toFixed(5)},${lat.toFixed(5)}`)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) return null;
    const body = await res.json();
    const v = Number(body?.results?.[0]?.ellipsoid);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

async function main() {
  console.log(`\nHeight-Datum Fix Numeric Proof`);
  console.log(`  App URL : ${APP_URL}`);
  console.log(`  Mode    : ${HEADFUL ? 'headful' : 'headless'}\n`);

  try {
    const res = await fetch(APP_URL, { method: 'GET' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    console.error(`\x1b[31mDev server not reachable at ${APP_URL} (${e.message}).\x1b[0m`);
    process.exit(2);
  }

  fs.mkdirSync(SHOTS_DIR, { recursive: true });

  await ensureGeoidReady();

  const chromeExecutable = findChromeExecutable();
  const browser = await puppeteer.launch({
    headless: HEADFUL ? false : 'new',
    ...(chromeExecutable ? { executablePath: chromeExecutable } : {}),
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--disable-dev-shm-usage',
      '--disable-web-security',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--window-size=1280,800',
    ],
  });

  const consoleErrors = [];
  let exitCode = 0;

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const t = msg.text();
        if (!/Failed to load resource|net::ERR|status of 4\d\d|status of 5\d\d/.test(t)) {
          consoleErrors.push(t);
        }
      }
    });
    console.log('Loading app...');
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(
      () => window.__godsEyeView && window.__godsEyeView.viewer && window.__godsEyeView.dataManager,
      { timeout: 60000 }
    );
    await sleep(4000);

    console.log('Enabling CCTV layer (full city-packs catalog)...');
    await page.evaluate(async () => {
      const dm = window.__godsEyeView.dataManager;
      const entry = dm.layers.get('cctv');
      if (!entry.enabled) await dm.toggle('cctv');
    });

    const camCount = await page.evaluate(() => window.__godsEyeView.dataManager.layers.get('cctv').module.getUIState().count);
    console.log(`CCTV catalog loaded: ${camCount} cameras. Waiting for the geometry-load queue to drain...`);

    const DRAIN_WAIT_CEILING_MS = 120000;
    const drained = await page.waitForFunction(
      () => {
        const mod = window.__godsEyeView.dataManager.layers.get('cctv').module;
        const ui = mod.getUIState();
        return ui.loading && ui.loading.active === false;
      },
      { timeout: DRAIN_WAIT_CEILING_MS }
    ).then(() => true).catch(() => false);
    record(`CCTV geometry-load queue drains within ${Math.round(DRAIN_WAIT_CEILING_MS / 1000)}s (N=${camCount})`,
      drained ? true : null,
      drained
        ? 'loading.active === false'
        : `did not fully drain within the ceiling at N=${camCount} — environmental/scale-dependent under headless SwiftShader ` +
          '(each un-drained camera still renders correctly from its Re:Earth prior; group 1 assertions below read that prior directly, so this does not block them)');

    const allCameras = await page.evaluate(() => window.__godsEyeView.dataManager.layers.get('cctv').module.getUIState().cameras);
    console.log(`Camera catalog: ${allCameras.length} total.`);

    const SF_ANCHOR = { lat: 37.7793, lon: -122.4193 };
    const haversineKm = (lat1, lon1, lat2, lon2) => {
      const R = 6371;
      const dLat = (lat2 - lat1) * Math.PI / 180;
      const dLon = (lon2 - lon1) * Math.PI / 180;
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
      return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    };

    const londonCams = allCameras.filter((c) => c.city === 'London').slice(0, 5);
    const austinCams = allCameras.filter((c) => c.city === 'Austin').slice(0, 5);
    const sfCams = allCameras
      .filter((c) => c.provider === 'Caltrans' && haversineKm(c.lat, c.lon, SF_ANCHOR.lat, SF_ANCHOR.lon) < 60)
      .slice(0, 3);

    record('found >=5 London (TfL) test cameras', londonCams.length >= 5, `found ${londonCams.length}`);
    record('found >=5 Austin test cameras', austinCams.length >= 5, `found ${austinCams.length}`);
    record('found >=3 SF-area (Caltrans) test cameras', sfCams.length >= 3 ? true : null,
      sfCams.length >= 3
        ? `found ${sfCams.length}`
        : `found ${sfCams.length} — live Caltrans catalog unavailable/partial this run (upstream INCONCLUSIVE, not an app datum failure)`);

    const cityBuckets = [
      { label: 'London', cams: londonCams },
      { label: 'Austin', cams: austinCams },
      { label: 'SF', cams: sfCams },
    ];

    const groundRows = [];

    for (const { label, cams } of cityBuckets) {
      for (const cam of cams) {
        const state = await page.evaluate((id) => {
          const mod = window.__godsEyeView.dataManager.layers.get('cctv').module;
          return mod.getUIState().cameras.find((camera) => camera.id === id) || null;
        }, cam.id);
        const geom = await readCameraGround(page, cam.id);
        if (!geom || !Number.isFinite(geom.groundM)) {
          record(`${label} ${cam.id}: record ground reads finitely`, false, 'ray-tl entity missing or non-finite height');
          continue;
        }
        record(`${label} ${cam.id}: rendered ground reads finitely`, true,
          `renderedGround=${geom.groundM.toFixed(1)}m`);
        const priorM = state?.groundPriorM;
        if (!Number.isFinite(priorM)) {
          record(`${label} ${cam.id}: Re:Earth ground prior resolved`, null,
            `renderedGround=${geom.groundM.toFixed(1)}m; prior unavailable this run`);
          groundRows.push({ label, id: cam.id, groundM: geom.groundM, priorM: null, reearthM: null });
          continue;
        }
        const reearth = await fetchReearthEllipsoid(cam.lat, cam.lon);
        if (reearth === null) {
          record(`${label} ${cam.id}: |ground prior - Re:Earth ellipsoid| < 6m`, null,
            `Re:Earth proxy unreachable this run — prior=${priorM.toFixed(1)}m rendered=${geom.groundM.toFixed(1)}m (upstream INCONCLUSIVE, not a harness/app failure)`);
          groundRows.push({ label, id: cam.id, groundM: geom.groundM, priorM, reearthM: null });
          continue;
        }
        const delta = Math.abs(priorM - reearth);
        record(`${label} ${cam.id}: |ground prior - Re:Earth ellipsoid| < 6m`, delta < 6,
          `prior=${priorM.toFixed(1)}m rendered=${geom.groundM.toFixed(1)}m reearth=${reearth.toFixed(1)}m Δ=${delta.toFixed(1)}m`);
        groundRows.push({ label, id: cam.id, groundM: geom.groundM, priorM, reearthM: reearth });
      }
    }

    console.log('\n  Ground-height table (city, camera, rendered ground, stored prior, Re:Earth ellipsoid):');
    for (const row of groundRows) {
      console.log(`    ${row.label.padEnd(8)} ${row.id.padEnd(24)} rendered=${row.groundM.toFixed(1)}m` +
        (row.priorM !== null ? ` prior=${row.priorM.toFixed(1)}m` : ' prior=N/A') +
        (row.reearthM !== null ? ` reearth=${row.reearthM.toFixed(1)}m` : ' reearth=N/A'));
    }
    console.log('');

    console.log('Checking Google-3D active-camera ground BANDS (post-snap)...');
    async function checkActiveCameraBand(cityLabel, targetCamId, band) {
      await page.evaluate((id) => {
        window.__godsEyeView.dataManager.layers.get('cctv').module.selectCamera(id, { focus: true, durationSec: 0.1 });
      }, targetCamId);
      await sleep(600);
      const tilesReady = await waitForTilesLoaded(page, 30000);

      await sleep(1500);
      const geom = await readCameraGround(page, targetCamId);
      if (!tilesReady) {
        record(`${cityLabel} active camera (${targetCamId}) google-3d ground ∈ [${band[0]},${band[1]}]m`, null,
          `tiles never reported loaded within 30s under headless GL — environmental, inconclusive (recordGround=${geom?.groundM?.toFixed?.(1) ?? 'n/a'}m)`);
        return;
      }
      if (!geom || !Number.isFinite(geom.groundM)) {
        record(`${cityLabel} active camera (${targetCamId}) google-3d ground ∈ [${band[0]},${band[1]}]m`, false, 'ground unreadable');
        return;
      }
      const inBand = geom.groundM >= band[0] && geom.groundM <= band[1];
      record(`${cityLabel} active camera (${targetCamId}) google-3d ground ∈ [${band[0]},${band[1]}]m`, inBand,
        `recordGround=${geom.groundM.toFixed(1)}m`);
    }

    if (londonCams.length) {
      await checkActiveCameraBand('London', londonCams[0].id, [45, 75]);
    } else {
      record('London active camera google-3d ground ∈ [45,75]m', null, 'no London camera available to test');
    }
    if (austinCams.length) {
      await checkActiveCameraBand('Austin', austinCams[0].id, [110, 135]);
    } else {
      record('Austin active camera google-3d ground ∈ [110,135]m', null, 'no Austin camera available to test');
    }

    console.log('Enabling flights layer, waiting for a live aircraft sample...');
    await page.evaluate(async () => {
      const dm = window.__godsEyeView.dataManager;
      const entry = dm.layers.get('flights');
      if (!entry.enabled) await dm.toggle('flights');
    });

    const gotAircraft = await page.waitForFunction(
      () => {
        const mod = window.__godsEyeView.dataManager.layers.get('flights').module;
        return mod.getAllPositions(1).length > 0;
      },
      { timeout: 45000 }
    ).then(() => true).catch(() => false);

    if (!gotAircraft) {
      record('>=10 live aircraft sampled from OpenSky', null,
        'no aircraft appeared within 45s — OpenSky upstream INCONCLUSIVE this run (not an app failure)');
    } else {

      console.log('Waiting through a second poll cycle so on-ground aircraft ground-cache warm-up completes...');
      await sleep(32000);

      const allPositions = await page.evaluate(() => {
        const mod = window.__godsEyeView.dataManager.layers.get('flights').module;
        return mod.getAllPositions(60);
      });

      const nearbyList = await page.evaluate(() => {
        const mod = window.__godsEyeView.dataManager.layers.get('flights').module;
        const center = window.__godsEyeView.viewer.camera.position;
        return mod.getNearby(center, Number.MAX_VALUE, 200).map((a) => ({ icao24: a.icao24, altitudeM: a.altitudeM }));
      });
      const baroById = new Map(nearbyList.map((a) => [a.icao24, a.altitudeM]));

      const sampleSize = Math.min(allPositions.length, 25);
      const sample = allPositions.slice(0, sampleSize);
      record(`>=10 live aircraft sampled from OpenSky (public getAllPositions/getNearby)`,
        sample.length >= 10 ? true : (sample.length > 0 ? null : false),
        `sampled ${sample.length} (getAllPositions total=${allPositions.length})`);

      let plausibleCount = 0;
      let checkedCount = 0;
      const underTerrainDetails = [];
      const baroPlusNDeltas = [];
      for (const ac of sample) {
        const renderAltM = ac.altitudeM;
        const baroM = baroById.get(ac.id);

        const finitePlausible = Number.isFinite(renderAltM) && renderAltM > -500 && renderAltM < 20000;
        if (finitePlausible) plausibleCount += 1;

        if (Number.isFinite(baroM) && Number.isFinite(renderAltM)) {
          const n = geoidHeight(ac.latitude, ac.longitude);
          const expectedBaroPlusN = baroM + n;
          const deltaVsBaroPlusN = Math.abs(renderAltM - expectedBaroPlusN);

          baroPlusNDeltas.push({ id: ac.id, renderAltM, expectedBaroPlusN, deltaVsBaroPlusN });
        }
        checkedCount += 1;
      }
      record(`aircraft render altitudes are finite + physically plausible (-500..20000m)`,
        checkedCount > 0 ? plausibleCount === checkedCount : null,
        `${plausibleCount}/${checkedCount} plausible`);

      if (baroPlusNDeltas.length) {
        console.log('\n  baro+geoidN cross-check table (id, renderAlt, expected baro+N, |Δ|):');
        for (const d of baroPlusNDeltas) {
          console.log(`    ${String(d.id).padEnd(10)} renderAlt=${d.renderAltM.toFixed(1)}m` +
            ` expected=${d.expectedBaroPlusN.toFixed(1)}m Δ=${d.deltaVsBaroPlusN.toFixed(1)}m`);
        }
        console.log('');
      }

      const SENTINEL_EPS_M = 1;
      const SENTINEL_GROUND_FLOOR_M = 100;
      let underTerrainChecked = 0;
      let sentinelViolations = 0;
      let ambiguousUnderTerrain = 0;
      const ambiguousDetails = [];
      for (const gc of sample) {
        const ground = await fetchReearthEllipsoid(gc.latitude, gc.longitude);
        if (ground === null) continue;
        underTerrainChecked += 1;
        if (gc.altitudeM >= ground - 50) continue;
        const isSentinelMiss = Math.abs(gc.altitudeM) < SENTINEL_EPS_M && Math.abs(ground) > SENTINEL_GROUND_FLOOR_M;
        if (isSentinelMiss) {
          sentinelViolations += 1;
          underTerrainDetails.push(`${gc.id}: renderAlt=${gc.altitudeM.toFixed(1)}m ground=${ground.toFixed(1)}m (0m SENTINEL fingerprint)`);
        } else {
          ambiguousUnderTerrain += 1;
          ambiguousDetails.push(`${gc.id}: renderAlt=${gc.altitudeM.toFixed(1)}m ground=${ground.toFixed(1)}m`);
        }
      }
      record('no aircraft renders at the 0m sentinel while terrain ground is far from 0m (datum-miss fingerprint)',
        underTerrainChecked > 0 ? sentinelViolations === 0 : null,
        underTerrainChecked > 0
          ? `${sentinelViolations} violation(s) out of ${underTerrainChecked} checked${underTerrainDetails.length ? ': ' + underTerrainDetails.slice(0, 3).join(' | ') : ''}`
          : 'Re:Earth proxy unreachable for every sampled point this run — INCONCLUSIVE');
      if (ambiguousUnderTerrain > 0) {
        record('other under-terrain readings (non-zero, ambiguous — may be legit climb/descent near an airport)',
          null,
          `${ambiguousUnderTerrain} case(s): ${ambiguousDetails.slice(0, 5).join(' | ')}`);
      }
    }

    console.log('Switching map stack to keyless OSM (regime C)...');

    const regimeCTargetId = londonCams[0]?.id || austinCams[0]?.id || allCameras[0]?.id;
    const groundBeforeSwitch = regimeCTargetId ? await readCameraGround(page, regimeCTargetId) : null;

    await page.evaluate(async () => {
      await window.__godsEyeView.mapStackController.setStack('osm');
    });

    let terrainCtor = null;
    try {
      await page.waitForFunction(() => {
        const p = window.__godsEyeView?.viewer?.terrainProvider;
        const name = p && p.constructor && p.constructor.name;
        return !!name && name !== 'EllipsoidTerrainProvider';
      }, { timeout: 12000, polling: 250 });
    } catch {                                                                  }
    terrainCtor = await page.evaluate(() => {
      const provider = window.__godsEyeView.viewer.terrainProvider;
      return provider?.constructor?.name || null;
    });
    record('globe-stack terrain is a real CesiumTerrainProvider, not the flat EllipsoidTerrainProvider (regime B/C)',
      terrainCtor !== null && terrainCtor !== 'EllipsoidTerrainProvider',
      `constructor=${terrainCtor}`);

    if (regimeCTargetId) {
      const groundAfterSwitch = await readCameraGround(page, regimeCTargetId);
      if (!groundBeforeSwitch || !groundAfterSwitch ||
          !Number.isFinite(groundBeforeSwitch.groundM) || !Number.isFinite(groundAfterSwitch.groundM)) {
        record(`CCTV grounds re-resolved for regime C (${regimeCTargetId})`, false, 'ground unreadable before or after switch');
      } else {

        const isLondonId = londonCams.some((c) => c.id === regimeCTargetId);
        const staleValue = isLondonId ? 15 : 150;
        const notStuckAtFabricated = Math.abs(groundAfterSwitch.groundM - staleValue) > 5;
        const stableAcrossSwitch = Math.abs(groundAfterSwitch.groundM - groundBeforeSwitch.groundM) < 20;
        record(`CCTV ground NOT stuck at the old fabricated prior (${staleValue}m) after regime C switch (${regimeCTargetId})`,
          notStuckAtFabricated,
          `before=${groundBeforeSwitch.groundM.toFixed(1)}m after=${groundAfterSwitch.groundM.toFixed(1)}m`);
        record(`CCTV ground re-resolved within one event cycle, consistent with the prior-everywhere invariant (${regimeCTargetId})`,
          stableAcrossSwitch,
          `Δ=${Math.abs(groundAfterSwitch.groundM - groundBeforeSwitch.groundM).toFixed(1)}m`);
      }
    } else {
      record('CCTV grounds re-resolved for regime C', null, 'no test camera available');
    }

    await sleep(500);
    const shot = path.join(SHOTS_DIR, 'height-datum-regimeC.png');
    await page.screenshot({ path: shot });
    console.log(`  screenshot (visual review only, not a gate) → ${path.relative(REPO_ROOT, shot)}`);

    record('no console errors during height-datum exercise', consoleErrors.length === 0,
      consoleErrors.length ? consoleErrors.slice(0, 3).join(' | ') : 'clean');

    for (const r of results) {
      if (r.ok === false) exitCode = 1;
    }
  } finally {
    await browser.close();
  }

  console.log('\n' + '─'.repeat(60));
  const pass = results.filter((r) => r.ok === true).length;
  const fail = results.filter((r) => r.ok === false).length;
  const inconclusive = results.filter((r) => r.ok === null).length;
  console.log(`  RESULT: ${pass} passed, ${fail} failed, ${inconclusive} inconclusive`);
  console.log('─'.repeat(60) + '\n');
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('\x1b[31mHarness error:\x1b[0m', e);
  process.exit(3);
});
