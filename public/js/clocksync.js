/*
 * ClockSync: estimates how far this device's clock is from the server's clock.
 *
 * NTP-style: the phone sends a ping stamped with its own time c0, the server replies with
 * its time s, and the phone notes when the reply arrived (c1). If the trip was symmetric,
 * the server read its clock at the phone's (c0 + c1) / 2, so
 *     offset = s - (c0 + c1) / 2        (server time = phone time + offset)
 * Because neither direction can take negative time, each sample also proves the true offset
 * lies within offset +/- rtt/2. We intersect those ranges over the last minute of samples
 * (widened slightly for clock drift) and take the middle: random queueing delays cancel out
 * even if no single ping was fast both ways, leaving only the difference between the
 * network's fastest uplink and downlink, which no clock sync can see. If the samples ever
 * contradict each other (a clock jump), we fall back to the fastest few round trips.
 *
 * Shared by the browser (window.ClockSync) and by Node (require) for tests and the simulation.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClockSync = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function ClockSync(options) {
    options = options || {};
    this.maxAge = options.maxAge || 60000;   // forget samples older than this (ms)
    this.maxSamples = options.maxSamples || 40;
    this.best = options.best || 5;           // fallback: combine at most this many of the fastest samples
    this.minSamples = options.minSamples || 3;
    this.drift = options.drift || 1e-4;      // allow clocks to drift apart by up to 100 ppm
    this.reset();
  }

  ClockSync.prototype.reset = function () {
    this.samples = [];
    this.offset = null;
    this.rtt = null;
    this.uncertainty = null;
    this.ready = false;
  };

  // c0: phone time the ping was sent, s: server time in the reply, c1: phone time it arrived.
  ClockSync.prototype.add = function (c0, s, c1) {
    var rtt = c1 - c0;
    if (!isFinite(c0) || !isFinite(s) || !isFinite(c1) || !(rtt >= 0) || rtt > 10000) return false;
    this.samples.push({ rtt: rtt, off: s - (c0 + c1) / 2, t: c1 });

    var cutoff = c1 - this.maxAge;
    var kept = [];
    for (var i = 0; i < this.samples.length; i++) {
      if (this.samples[i].t >= cutoff) kept.push(this.samples[i]);
    }
    this.samples = kept.slice(-this.maxSamples);
    this._estimate();
    return true;
  };

  ClockSync.prototype._estimate = function () {
    var samples = this.samples;
    var newest = samples[samples.length - 1].t;
    var lo = -Infinity;
    var hi = Infinity;
    var bestRtt = Infinity;
    for (var i = 0; i < samples.length; i++) {
      var x = samples[i];
      var slack = (newest - x.t) * this.drift;
      lo = Math.max(lo, x.off - x.rtt / 2 - slack);
      hi = Math.min(hi, x.off + x.rtt / 2 + slack);
      bestRtt = Math.min(bestRtt, x.rtt);
    }
    this.rtt = bestRtt;
    this.ready = samples.length >= this.minSamples;
    if (lo <= hi) {
      this.offset = (lo + hi) / 2;
      this.uncertainty = (hi - lo) / 2; // a hard bound on the error
      return;
    }
    // Contradictory samples: trust the median of the fastest few round trips.
    var sorted = samples.slice().sort(function (a, b) { return a.rtt - b.rtt; });
    var k = Math.max(1, Math.min(this.best, Math.ceil(sorted.length / 4)));
    var offsets = [];
    for (var j = 0; j < k; j++) offsets.push(sorted[j].off);
    offsets.sort(function (a, b) { return a - b; });
    var mid = Math.floor(offsets.length / 2);
    this.offset = offsets.length % 2 ? offsets[mid] : (offsets[mid - 1] + offsets[mid]) / 2;
    this.uncertainty = bestRtt / 2;
  };

  ClockSync.prototype.toServer = function (local) { return local + this.offset; };
  ClockSync.prototype.toLocal = function (server) { return server - this.offset; };

  return ClockSync;
});
