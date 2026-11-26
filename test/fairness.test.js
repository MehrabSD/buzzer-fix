'use strict';
// End to end: real server, real WebSockets, phones with wrong clocks and uneven networks.
const test = require('node:test');
const assert = require('node:assert/strict');
const { runSimulation } = require('../scripts/simulate');

test('presses 30+ ms apart are ranked in true order despite clock skew and network delay', { timeout: 60000 }, async () => {
  const { stats, perPhone } = await runSimulation({ rounds: 8, minGap: 30, maxGap: 70, seed: 11, warmupMs: 2000 });
  assert.equal(stats.fairPairs, stats.pairs, `app ranked ${stats.fairPairs}/${stats.pairs} pairs correctly`);
  // The networks really are uneven enough to scramble a naive arrival-order ranking.
  assert.ok(stats.naivePairs < stats.pairs, 'scenario should defeat arrival-order ranking');
  for (const p of perPhone) {
    assert.ok(p.worstErr < 30, `${p.name}: worst timing error ${p.worstErr.toFixed(1)} ms`);
  }
});
