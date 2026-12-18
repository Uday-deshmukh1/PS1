#!/usr/bin/env node

import {
  neighborFloorM, reportMeshFloorCell, setMeshFloorPreferred, _clearMeshFloorCellsForTest,
} from '../src/data/groundFloor.js';

const CONTACTS = 200;
const TICK_MS = 80;
const THROTTLE_MS = 500;

setMeshFloorPreferred(true);
for (const [label, warm] of [
  ['all cold (every neighbour a miss — the outage case)', false],
  ['all warm (all eight neighbours resolved)', true],
]) {
  _clearMeshFloorCellsForTest();
  const cells = [];
  for (let i = 0; i < CONTACTS; i += 1) {
    const cell = { lat: +(30 + i * 0.003).toFixed(3), lon: -97.66 };
    cells.push(cell);
    if (warm) {
      for (let dLat = -1; dLat <= 1; dLat += 1) {
        for (let dLon = -1; dLon <= 1; dLon += 1) {
          if (dLat === 0 && dLon === 0) continue;
          reportMeshFloorCell(cell.lat + dLat * 0.001, cell.lon + dLon * 0.001, 100 + i);
        }
      }
    }
  }
  for (let w = 0; w < 200; w += 1) for (const c of cells) neighborFloorM(c);
  const runs = [];
  for (let r = 0; r < 60; r += 1) {
    const t0 = process.hrtime.bigint();
    for (const c of cells) neighborFloorM(c);
    runs.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  runs.sort((a, b) => a - b);
  const median = runs[Math.floor(runs.length / 2)];
  const worst = runs[runs.length - 1];
  console.log(`\n${label}`);
  console.log(`  ${CONTACTS} contacts x 8 cells on ONE tick : median ${median.toFixed(3)} ms, worst ${worst.toFixed(3)} ms`);
  console.log(`  share of one ${TICK_MS} ms fleet tick        : ${(worst / TICK_MS * 100).toFixed(2)}%`);
  console.log(`  sustained under the ${THROTTLE_MS} ms throttle   : ${(median * 1000 / THROTTLE_MS).toFixed(2)} ms per second`);
}
console.log('\nA global scheduler over this protects single-digit milliseconds.\n');
