/*
 * Shared by the phone page and the host screen: a WebSocket that reconnects by itself and keeps
 * this device's clock in sync with the server (ClockSync, see clocksync.js).
 *
 * Sync pings go out as a quick burst whenever we connect or come back to the page, then every
 * two seconds. Regular traffic also keeps phone Wi-Fi from dozing off between questions.
 */
(function () {
  'use strict';

  var BURST = 8;
  var BURST_GAP_MS = 70;
  var STEADY_GAP_MS = 2000;

  function Connection(opts) {
    this.onMessage = opts.onMessage || function () {};
    this.onStatus = opts.onStatus || function () {};
    this.hello = opts.hello || function () { return null; };
    this.sync = new window.ClockSync();
    this.syncEpoch = 0;     // bumps whenever the sync starts over, so stale press times are dropped
    this.rough = null;      // server time minus local time, from state messages (before sync is ready)
    this.boot = null;
    this.ws = null;
    this.status = 'connecting';
    this.ready = false;     // the server has welcomed us
    this.queue = [];        // functions producing messages, sent once we're ready again
    this.attempt = 0;
    this.pingId = 0;
    this.pingTimer = null;
    this.retryTimer = null;
    this.hiddenAt = null;
    this.stopped = false;

    var self = this;
    document.addEventListener('visibilitychange', function () { self._onVisibility(); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) self.wake(true); });
    window.addEventListener('online', function () { self.wake(false); });
    // Connect on the next tick, so callbacks never run before the caller has this object.
    setTimeout(function () { self.connect(); }, 0);
  }

  Connection.prototype.url = function () {
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  };

  Connection.prototype._setStatus = function (s) {
    this.status = s;
    this.onStatus(s);
  };

  Connection.prototype.connect = function () {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    var self = this;
    var ws;
    try { ws = new WebSocket(this.url()); } catch (e) { this._retry(); return; }
    this.ws = ws;
    this._setStatus('connecting');

    ws.onopen = function () {
      if (ws !== self.ws) return;
      self.attempt = 0;
      self._setStatus('open');
      self._startPings();
      self.sendHello();
    };

    ws.onmessage = function (ev) {
      var arrived = performance.now(); // read the clock first
      if (ws !== self.ws) return;
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === 'P') {
        if (self.sync.add(m.c, m.s, arrived)) self.onStatus(self.status);
        return;
      }
      if (m.v && typeof m.v.now === 'number') self.rough = m.v.now - arrived;
      if (m.t === 'hi') {
        if (self.boot && m.boot !== self.boot) self.resetSync(); // the server restarted: new clock
        self.boot = m.boot;
      } else if (m.t === 'welcome') {
        self.ready = true;
        self._setStatus('ready');
        self._flush();
      }
      self.onMessage(m);
    };

    ws.onclose = function () {
      if (ws !== self.ws) return;
      self.ready = false;
      clearTimeout(self.pingTimer);
      if (self.stopped) { self._setStatus('stopped'); return; }
      self._setStatus('offline');
      self._retry();
    };

    ws.onerror = function () { /* onclose follows */ };
  };

  Connection.prototype._retry = function () {
    var self = this;
    var delay = Math.min(3000, 250 * Math.pow(2, this.attempt)) + Math.random() * 250;
    this.attempt += 1;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(function () { self.connect(); }, delay);
  };

  Connection.prototype.isOpen = function () {
    return !!this.ws && this.ws.readyState === 1;
  };

  Connection.prototype.sendRaw = function (msg) {
    if (!this.isOpen()) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  };

  Connection.prototype.sendHello = function () {
    var h = this.hello();
    if (h) this.sendRaw(h);
  };

  // Sends now if we're welcomed; otherwise keeps it until we are (if queue is true).
  Connection.prototype.send = function (msg, queue) {
    if (this.ready && this.sendRaw(msg)) return true;
    if (queue) this.queue.push(function () { return msg; });
    return false;
  };

  // A press: `local` is when the screen was touched (performance.now() time base).
  // The message is built at the moment it is sent, so a press that had to wait for a
  // reconnect says how long it waited, and drops its press time if the sync started over.
  Connection.prototype.sendBuzz = function (local) {
    var sync = this.sync;
    var epoch = this.syncEpoch;
    var at = sync.ready ? sync.toServer(local) : null;
    var unc = sync.uncertainty;
    var self = this;
    var make = function () {
      return { t: 'buzz', at: self.syncEpoch === epoch ? at : null, ago: performance.now() - local, unc: unc };
    };
    if (this.ready && this.sendRaw(make())) return true;
    this.queue.push(make);
    return false;
  };

  Connection.prototype._flush = function () {
    var q = this.queue;
    this.queue = [];
    for (var i = 0; i < q.length; i++) this.sendRaw(q[i]());
  };

  Connection.prototype._startPings = function () {
    clearTimeout(this.pingTimer);
    var self = this;
    var n = 0;
    var tick = function () {
      if (!self.isOpen()) return;
      self.ws.send(JSON.stringify({ t: 'p', i: ++self.pingId, c: performance.now() }));
      n += 1;
      self.pingTimer = setTimeout(tick, n < BURST ? BURST_GAP_MS : STEADY_GAP_MS);
    };
    tick();
  };

  Connection.prototype.resetSync = function () {
    this.sync.reset();
    this.syncEpoch += 1;
  };

  // Coming back to the page (or the network coming back): reconnect at once and re-sync.
  Connection.prototype.wake = function (resetSync) {
    if (resetSync) this.resetSync();
    if (this.stopped) return;
    if (!this.ws || this.ws.readyState > 1) { this.attempt = 0; this.connect(); }
    else if (this.isOpen()) this._startPings();
  };

  Connection.prototype._onVisibility = function () {
    if (document.visibilityState === 'hidden') {
      this.hiddenAt = performance.now();
      return;
    }
    // A sleeping phone may pause its clock, so after a real absence the sync starts over.
    var away = this.hiddenAt === null ? 0 : performance.now() - this.hiddenAt;
    this.hiddenAt = null;
    this.wake(away > 3000);
  };

  // Best guess at the server's clock right now.
  Connection.prototype.serverNow = function () {
    if (this.sync.ready) return this.sync.toServer(performance.now());
    if (this.rough !== null) return performance.now() + this.rough;
    return null;
  };

  Connection.prototype.stop = function () {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.pingTimer);
    if (this.ws) this.ws.close();
  };

  Connection.prototype.restart = function () {
    this.stopped = false;
    this.attempt = 0;
    this.connect();
  };

  window.Connection = Connection;
})();
