'use strict';
// The phone-side clock estimator (public/js/clocksync.js) is shared with the browser,
// so these tests exercise exactly the code that runs on players' phones.
const test = require('node:test');
const assert = require('node:assert/strict');
const ClockSync = require('../public/js/clocksync.js');

// Server clock = phone clock + 5000 ms in all of these fixtures.
// sample(c0, upMs, downMs): the ping leaves the phone at c0, takes upMs to reach the
// server and downMs to come back, so the server stamps s = c0 + upMs + 5000.
function sample(c0, upMs, downMs) {
  return [c0, c0 + upMs + 5000, c0 + upMs + downMs];
}

test('offset comes from the fastest round trips, not the average', () => {
  const sync = new ClockSync();
  // Slow, lopsided samples (a 100 ms delay on the way back) would each be off by about 49 ms.
  sync.add(...sample(100, 2, 100));
  sync.add(...sample(300, 2, 120));
  sync.add(...sample(500, 3, 90));
  // Fast, symmetric samples are exact.
  sync.add(...sample(700, 5, 5));
  sync.add(...sample(900, 4, 4));
  assert.ok(Math.abs(sync.offset - 5000) <= 1, `offset ${sync.offset} should be within 1 ms of 5000`);
  assert.equal(sync.rtt, 8);
});

test('delays that are lopsided in different directions cancel out', () => {
  const sync = new ClockSync();
  sync.add(...sample(100, 2, 40));  // slow on the way back: alone it says 4981
  sync.add(...sample(200, 30, 2));  // slow on the way out (and the faster trip): alone it says 5014
  assert.ok(Math.abs(sync.offset - 5000) <= 0.1, `offset ${sync.offset}`);
  assert.ok(sync.uncertainty <= 2.1, `uncertainty ${sync.uncertainty}`);
});

test('samples that contradict each other fall back to the fastest round trip', () => {
  const sync = new ClockSync();
  sync.add(0, 4000 + 1, 2);           // says 4000 +/- 1 (as if the phone clock then jumped)
  sync.add(...sample(100, 5, 5));     // says 5000 +/- 5
  assert.equal(sync.offset, 4000);
});

test('impossible samples are ignored', () => {
  const sync = new ClockSync();
  assert.equal(sync.add(100, 5100, 90), false); // pong "arrived" before the ping left
  assert.equal(sync.add(NaN, 5100, 110), false);
  assert.equal(sync.offset, null);
  assert.equal(sync.ready, false);
});

test('becomes ready after three good samples', () => {
  const sync = new ClockSync();
  sync.add(...sample(0, 5, 5));
  sync.add(...sample(100, 5, 5));
  assert.equal(sync.ready, false);
  sync.add(...sample(200, 5, 5));
  assert.equal(sync.ready, true);
});

test('samples older than maxAge are forgotten', () => {
  const sync = new ClockSync({ maxAge: 10000 });
  // A very fast sample from before the phone clock jumped by +1000 ms...
  sync.add(0, 4000 + 1, 2);            // offset 4000, rtt 2
  // ...then normal samples long after.
  sync.add(...sample(20000, 10, 10));  // offset 5000, rtt 20
  sync.add(...sample(20100, 10, 10));
  assert.equal(sync.offset, 5000);
});

test('converts between phone time and server time', () => {
  const sync = new ClockSync();
  sync.add(...sample(0, 5, 5));
  assert.equal(sync.toServer(100), 5100);
  assert.equal(sync.toLocal(5100), 100);
});

test('uncertainty is how far off the offset could still be', () => {
  const sync = new ClockSync();
  sync.add(...sample(0, 10, 10));
  sync.add(...sample(100, 3, 3));
  assert.equal(sync.uncertainty, 3);
});

test('reset forgets everything', () => {
  const sync = new ClockSync();
  sync.add(...sample(0, 5, 5));
  sync.add(...sample(100, 5, 5));
  sync.add(...sample(200, 5, 5));
  sync.reset();
  assert.equal(sync.offset, null);
  assert.equal(sync.ready, false);
  assert.equal(sync.samples.length, 0);
});
