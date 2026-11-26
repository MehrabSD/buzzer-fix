/* Host screen sound effects, synthesised with WebAudio (no files, works offline).
   Browsers only allow sound after the first click or key press on the page; unlock() is
   called from those. */
(function () {
  'use strict';

  var ctx = null;
  var enabled = true;

  function audio() {
    if (!enabled) return null;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!ctx) ctx = new AC();
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  function voice(type, freq, start, dur, peak, opts) {
    var c = audio();
    if (!c) return;
    opts = opts || {};
    var t0 = c.currentTime + start;
    var osc = c.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (opts.to) osc.frequency.exponentialRampToValueAtTime(opts.to, t0 + dur);
    var gain = c.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.008);
    gain.gain.setValueAtTime(peak, t0 + Math.max(0.01, dur - 0.06));
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    var out = osc;
    if (opts.lowpass) {
      var filter = c.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = opts.lowpass;
      osc.connect(filter);
      out = filter;
    }
    out.connect(gain);
    gain.connect(c.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  window.Sound = {
    unlock: function () { audio(); },
    isEnabled: function () { return enabled; },
    setEnabled: function (on) { enabled = !!on; },
    blocked: function () { return enabled && (!ctx || ctx.state !== 'running'); },
    // a team gets the turn
    buzz: function () {
      voice('sawtooth', 220, 0, 0.42, 0.2, { lowpass: 1800 });
      voice('sawtooth', 233, 0, 0.42, 0.16, { lowpass: 1800 });
    },
    correct: function () {
      voice('triangle', 784, 0, 0.13, 0.25);
      voice('triangle', 1047, 0.11, 0.38, 0.25);
    },
    wrong: function () { voice('square', 196, 0, 0.38, 0.11, { to: 140, lowpass: 1200 }); },
    tick: function () { voice('sine', 1050, 0, 0.05, 0.12); },
    timeUp: function () { voice('square', 165, 0, 0.55, 0.11, { to: 110, lowpass: 900 }); },
  };
})();
