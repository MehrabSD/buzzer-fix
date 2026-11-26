#!/usr/bin/env node
'use strict';
/*
 * Fairness simulation: runs the real server, connects simulated phones over real WebSockets,
 * gives each phone a wrong clock and a different (lopsided, jittery) network, makes them press
 * at known true moments, and checks the order the server ranks them in.
 *
 *   npm run simulate            (or: node scripts/simulate.js --rounds=40)
 *
 * The phones run the same clock-sync code as the browser page (public/js/clocksync.js).
 */
const { performance } = require('perf_hooks');
const WebSocket = require('ws');
const { createBuzzerServer } = require('../server');
const ClockSync = require('../public/js/clocksync.js');

// Small seeded random generator, so runs are repeatable.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A network leg: a fixed floor plus random queueing (exponential, capped), plus optional spikes
// (Wi-Fi power saving holds packets for the phone until it wakes up).
function leg(rand, floor, spread, spike = null) {
  return () => {
    let d = floor + Math.min(spread * 3, -spread * Math.log(1 - rand()));
    if (spike && rand() < spike.p) d += spike.min + rand() * (spike.max - spike.min);
    return d;
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class SimPhone {
  constructor({ name, url, up, down, clockOffset, driftPpm }) {
    Object.assign(this, { name, url, up, down, clockOffset });
    this.drift = driftPpm / 1e6;
    this.t0 = performance.now();
    this.sync = new ClockSync();
    this.pingId = 0;
  }

  // The phone's own clock: wrong by clockOffset, and running slightly fast or slow.
  localNow() {
    const t = performance.now();
    return t + this.clockOffset + (t - this.t0) * this.drift;
  }

  later(delayFn, fn) { setTimeout(fn, delayFn()); }

  send(obj) {
    const data = JSON.stringify(obj);
    this.later(this.up, () => { if (this.ws.readyState === 1) this.ws.send(data); });
  }

  connect() {
    return new Promise((resolve, reject) => {
      // autoPong off: the server's ping/pong round trips must feel our simulated delays too.
      this.ws = new WebSocket(this.url, { autoPong: false, perMessageDeflate: false });
      this.ws.on('ping', (data) => this.later(this.down, () => this.later(this.up, () => {
        if (this.ws.readyState === 1) this.ws.pong(data);
      })));
      this.ws.on('message', (raw) => this.later(this.down, () => {
        const m = JSON.parse(raw);
        if (m.t === 'P') this.sync.add(m.c, m.s, this.localNow());
        else if (m.t === 'welcome') resolve();
        else if (m.t === 'err') reject(new Error(m.msg));
      }));
      this.ws.on('open', () => this.send({ t: 'hello', role: 'team', team: this.name }));
      this.ws.on('error', reject);
    });
  }

  startSync() {
    let n = 0;
    const tick = () => {
      if (this.ws.readyState !== 1) return;
      this.send({ t: 'p', i: ++this.pingId, c: this.localNow() });
      this.timer = setTimeout(tick, n++ < 10 ? 60 : 250); // a quick burst, then steady
    };
    tick();
  }

  press() {
    const truth = performance.now(); // the server's clock, which the phone can't see
    const local = this.localNow();
    this.send({ t: 'buzz', at: this.sync.ready ? this.sync.toServer(local) : null, ago: 0, unc: this.sync.uncertainty });
    return truth;
  }

  close() { clearTimeout(this.timer); this.ws.terminate(); }
}

function defaultProfiles(rand) {
  return [
    { name: 'Wi-Fi, strong signal', up: leg(rand, 3, 3), down: leg(rand, 3, 3) },
    { name: 'Wi-Fi, power-saving', up: leg(rand, 5, 4), down: leg(rand, 5, 4, { p: 0.3, min: 80, max: 250 }) },
    { name: '4G', up: leg(rand, 45, 20), down: leg(rand, 35, 15) },
    { name: 'Weak 4G', up: leg(rand, 150, 60), down: leg(rand, 130, 50) },
    { name: 'Busy Wi-Fi', up: leg(rand, 12, 25), down: leg(rand, 12, 25) },
  ];
}

async function runSimulation({ rounds = 20, minGap = 30, maxGap = 70, seed = 7, warmupMs = 2500, log = () => {} } = {}) {
  const rand = rng(seed);
  const srv = createBuzzerServer({ settings: { answerSeconds: 0, earlyLockoutMs: 0 } });
  const port = await srv.listen(0);
  const url = `ws://127.0.0.1:${port}/ws`;
  const phones = defaultProfiles(rand).map((p) => new SimPhone({
    ...p, url, clockOffset: (rand() - 0.5) * 20000, driftPpm: (rand() - 0.5) * 100,
  }));

  try {
    await Promise.all(phones.map((p) => p.connect()));
    phones.forEach((p) => p.startSync());
    await sleep(warmupMs);

    const errors = new Map(phones.map((p) => [p.name, []]));
    const stats = { rounds: 0, fairRounds: 0, naiveRounds: 0, pairs: 0, fairPairs: 0, naivePairs: 0 };

    for (let r = 0; r < rounds; r++) {
      srv.game.nextQuestion();
      await sleep(150);
      // A random order and spacing; each phone presses at its moment.
      const order = phones.slice().sort(() => rand() - 0.5);
      const truth = new Map();
      let t = 0;
      await Promise.all(order.map((phone) => {
        const at = t;
        t += minGap + rand() * (maxGap - minGap);
        return sleep(at).then(() => { truth.set(phone.name, phone.press()); });
      }));
      // Wait until every press has arrived and the first turn has been given.
      const deadline = performance.now() + 4000;
      while ((srv.game.q.entries.length < phones.length || !srv.game.q.turn) && performance.now() < deadline) await sleep(20);

      const entries = srv.game.q.entries.map((e) => ({ name: srv.game.teamName(e.teamId), at: e.at, recv: e.recv }));
      const trueOrder = [...truth.entries()].sort((a, b) => a[1] - b[1]).map(([name]) => name);
      const appOrder = entries.map((e) => e.name);
      const naiveOrder = entries.slice().sort((a, b) => a.recv - b.recv).map((e) => e.name);
      for (const e of entries) errors.get(e.name).push(e.at - truth.get(e.name));

      stats.rounds++;
      if (appOrder.join() === trueOrder.join()) stats.fairRounds++;
      if (naiveOrder.join() === trueOrder.join()) stats.naiveRounds++;
      // Every pair of teams: did each method put them the right way round?
      for (let i = 0; i < trueOrder.length; i++) {
        for (let j = i + 1; j < trueOrder.length; j++) {
          stats.pairs++;
          const [a, b] = [trueOrder[i], trueOrder[j]];
          if (appOrder.indexOf(a) < appOrder.indexOf(b)) stats.fairPairs++;
          if (naiveOrder.indexOf(a) < naiveOrder.indexOf(b)) stats.naivePairs++;
        }
      }
      log(`round ${r + 1}: true ${trueOrder.join(' > ')} | app ${appOrder.join(' > ')}`);
    }

    const perPhone = phones.map((p) => {
      const errs = errors.get(p.name);
      const abs = errs.map(Math.abs);
      return {
        name: p.name,
        meanErr: abs.reduce((s, x) => s + x, 0) / Math.max(1, abs.length),
        worstErr: Math.max(0, ...abs),
        meanBias: errs.reduce((s, x) => s + x, 0) / Math.max(1, errs.length),
      };
    });
    return { stats, perPhone };
  } finally {
    phones.forEach((p) => p.close());
    await srv.close();
  }
}

module.exports = { runSimulation };

if (require.main === module) {
  const arg = (name, dflt) => {
    const a = process.argv.find((x) => x.startsWith(`--${name}=`));
    return a ? Number(a.split('=')[1]) : dflt;
  };
  const rounds = arg('rounds', 25);
  const minGap = arg('min-gap', 30);
  const maxGap = arg('max-gap', 70);
  console.log(`Fairness simulation: 5 phones with wrong clocks (up to ±10 s) and different networks,`);
  console.log(`${rounds} rounds, presses ${minGap}-${maxGap} ms apart in a random order. Please wait...\n`);
  runSimulation({ rounds, minGap, maxGap, seed: arg('seed', 7) }).then(({ stats, perPhone }) => {
    const pad = (s, n) => String(s).padEnd(n);
    console.log(pad('Phone', 24) + pad('avg error', 12) + pad('worst error', 14) + 'bias');
    for (const p of perPhone) {
      console.log(pad(p.name, 24) + pad(`${p.meanErr.toFixed(1)} ms`, 12) + pad(`${p.worstErr.toFixed(1)} ms`, 14) + `${p.meanBias >= 0 ? '+' : ''}${p.meanBias.toFixed(1)} ms`);
    }
    const pct = (a, b) => `${((100 * a) / b).toFixed(0)}%`;
    console.log('\nRounds where the whole queue was in the true order:');
    console.log(`  this app (press time, lag-compensated):  ${stats.fairRounds}/${stats.rounds}  (${pct(stats.fairRounds, stats.rounds)})`);
    console.log(`  naive (order the presses arrived in):    ${stats.naiveRounds}/${stats.rounds}  (${pct(stats.naiveRounds, stats.rounds)})`);
    console.log('Pairs of teams put the right way round:');
    console.log(`  this app:  ${stats.fairPairs}/${stats.pairs}  (${pct(stats.fairPairs, stats.pairs)})`);
    console.log(`  naive:     ${stats.naivePairs}/${stats.pairs}  (${pct(stats.naivePairs, stats.pairs)})`);
    console.log('\n"error" = recorded press time minus the true press time. The remaining bias comes from');
    console.log('networks that are slower one way than the other, which no clock sync can measure.');
  }).catch((err) => { console.error(err); process.exit(1); });
}
