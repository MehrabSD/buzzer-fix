/*
 * The host screen. Everything here is display and controls: the server decides who pressed
 * first and runs the timers, so this tab can sit in the background (behind slides, say)
 * without affecting the game.
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var els = {};
  ['qNumber', 'qPill', 'btnUndo', 'btnSound', 'btnPresent', 'btnSettings', 'stage', 'stageKicker',
    'stageName', 'stageClock', 'stageBarWrap', 'stageBar', 'stageSub', 'btnCorrect', 'btnWrong',
    'btnPause', 'btnLock', 'btnEnd', 'btnNext', 'queue', 'joinQr', 'joinUrl', 'joinNote', 'joinPickWrap',
    'joinPick', 'btnBigQr', 'teamCount', 'teamList', 'teamsEmpty', 'scoreStrip', 'toast', 'soundHint',
    'bigQr', 'bigQrImg', 'bigQrUrl', 'bigQrCount', 'btnCloseQr', 'lockScreen', 'lockForm', 'lockInput',
    'lockError', 'settings', 'setAnswer', 'setAutoPass', 'setEarly', 'setPtsCorrect', 'setPtsSteal',
    'setPtsWrong', 'setMulti', 'setLight', 'setDetails', 'btnCohost', 'cohost', 'cohostQr', 'cohostUrl',
    'btnResetScores', 'btnNewGame'].forEach(function (id) { els[id] = $(id); });

  var store = {
    get: function (k) {
      try { var v = localStorage.getItem('buzzer.host.' + k); return v === null ? null : JSON.parse(v); } catch (e) { return null; }
    },
    set: function (k, v) {
      try { localStorage.setItem('buzzer.host.' + k, JSON.stringify(v)); } catch (e) { /* blocked */ }
    },
  };

  // The host password can arrive in the link (#key=...); keep it, and take it out of the address bar.
  // A link pasted into an open host tab only changes the #part, so watch for that too.
  var key = store.get('key');
  function takeKeyFromLink() {
    var m = /(?:^|[#&])key=([^&]+)/.exec(location.hash);
    if (!m) return false;
    key = decodeURIComponent(m[1]);
    store.set('key', key);
    history.replaceState(null, '', location.pathname + location.search);
    return true;
  }
  takeKeyFromLink();
  window.addEventListener('hashchange', function () {
    if (takeKeyFromLink()) conn.sendHello();
  });

  var prefs = {
    light: store.get('light') === true,
    details: store.get('details') === true,
    sound: store.get('sound') !== false,
    joinUrl: store.get('joinUrl'),
  };
  Sound.setEnabled(prefs.sound);

  var hv = null;      // latest host view from the server
  var info = null;    // addresses, internet link, host password
  var raf = 0;
  var stageTimer = 0;
  var lastTick = null;
  var toastTimer = null;
  var confirming = {};

  var conn = new window.Connection({
    hello: function () { return { t: 'hello', role: 'host', key: key || undefined }; },
    onMessage: onMessage,
    onStatus: function (status) { renderTop(status); },
  });

  // ------------------------------------------------------------ messages

  function onMessage(m) {
    switch (m.t) {
      case 'welcome':
        els.lockScreen.hidden = true;
        break;
      case 'info':
        info = m;
        renderJoin();
        break;
      case 'host': {
        var before = hv;
        hv = m.v;
        playSounds(before, hv);
        render();
        break;
      }
      case 'notice':
        toast(m.msg);
        break;
      case 'err':
        if (m.code === 'key') {
          els.lockError.hidden = !key;
          els.lockScreen.hidden = false;
          els.lockInput.focus();
        }
        break;
      default:
    }
  }

  els.lockForm.addEventListener('submit', function (e) {
    e.preventDefault();
    key = els.lockInput.value.trim();
    if (!key) return;
    store.set('key', key);
    conn.sendHello();
  });

  function send(cmd, extra) {
    var msg = { t: 'cmd', cmd: cmd };
    if (extra) for (var k in extra) msg[k] = extra[k];
    if (!conn.send(msg)) toast('Not connected to the server right now.');
  }

  // ------------------------------------------------------------ actions

  function inProgress() {
    return hv && hv.q.n > 0 && !hv.q.done && (hv.turn || hv.entries.length > 0);
  }

  // Asks for a second press before doing something that can't be undone.
  function confirmThen(name, button, label, message, fn) {
    if (confirming[name]) {
      clearTimeout(confirming[name].timer);
      confirming[name].restore();
      delete confirming[name];
      fn();
      return;
    }
    var original = button ? button.innerHTML : null;
    if (button) {
      button.classList.add('is-confirming');
      button.textContent = label;
    }
    if (message) toast(message);
    confirming[name] = {
      restore: function () {
        if (button) { button.classList.remove('is-confirming'); button.innerHTML = original; }
      },
      timer: setTimeout(function () {
        if (confirming[name]) { confirming[name].restore(); delete confirming[name]; }
      }, 3000),
    };
  }

  function nextQuestion() {
    if (inProgress()) {
      confirmThen('next', els.btnNext, 'Press again to skip', 'This question is still running. Press Space again to move on.', function () { send('next'); });
    } else {
      send('next');
    }
  }

  function togglePause() {
    if (!hv || !hv.turn) return;
    send(hv.turn.paused ? 'resume' : 'pause');
  }

  function toggleLock() {
    if (!hv || hv.q.done) return;
    send(hv.q.open ? 'lock' : 'unlock');
  }

  function judge(verdict) {
    if (hv && hv.turn) send(verdict);
  }

  els.btnNext.addEventListener('click', nextQuestion);
  els.btnCorrect.addEventListener('click', function () { judge('correct'); });
  els.btnWrong.addEventListener('click', function () { judge('wrong'); });
  els.btnPause.addEventListener('click', togglePause);
  els.btnLock.addEventListener('click', toggleLock);
  els.btnEnd.addEventListener('click', function () { send('end'); });
  els.btnUndo.addEventListener('click', function () { send('undo'); });

  document.addEventListener('keydown', function (e) {
    Sound.unlock();
    els.soundHint.hidden = true;
    if (e.defaultPrevented || e.altKey || e.metaKey || e.repeat) return;
    var tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || els.settings.open) return;
    if (!els.lockScreen.hidden) return;
    if (e.ctrlKey) {
      if (e.key === 'z' || e.key === 'Z') { e.preventDefault(); send('undo'); }
      return;
    }
    if (e.key === 'Escape') { closeBigQr(); return; }
    var k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    var handled = true;
    switch (k) {
      case ' ': nextQuestion(); break;
      case 'c': judge('correct'); break;
      case 'w': judge('wrong'); break;
      case 'p': togglePause(); break;
      case 'l': toggleLock(); break;
      case 'e': send('end'); break;
      case 'z': send('undo'); break;
      case 'f': togglePresent(); break;
      case 'q': toggleBigQr(); break;
      default: handled = false;
    }
    if (handled) e.preventDefault();
  });
  // Space must not also "click" whichever button has focus.
  document.addEventListener('keyup', function (e) {
    if (e.key === ' ' && e.target && e.target.tagName === 'BUTTON') e.preventDefault();
  });
  document.addEventListener('pointerdown', function () {
    Sound.unlock();
    els.soundHint.hidden = true;
  });

  // ------------------------------------------------------------ screen options

  function applyPrefs() {
    document.body.classList.toggle('theme-light', prefs.light);
    els.btnSound.textContent = prefs.sound ? 'Sound on' : 'Sound off';
    els.btnSound.setAttribute('aria-pressed', String(prefs.sound));
  }
  applyPrefs();

  els.btnSound.addEventListener('click', function () {
    prefs.sound = !prefs.sound;
    store.set('sound', prefs.sound);
    Sound.setEnabled(prefs.sound);
    if (prefs.sound) { Sound.unlock(); Sound.tick(); }
    applyPrefs();
  });

  function togglePresent() {
    var on = !document.body.classList.contains('present');
    document.body.classList.toggle('present', on);
    els.btnPresent.innerHTML = on ? 'Exit present <kbd>F</kbd>' : 'Present <kbd>F</kbd>';
    var d = document;
    if (on && d.documentElement.requestFullscreen && !d.fullscreenElement) {
      d.documentElement.requestFullscreen().catch(function () {});
    } else if (!on && d.fullscreenElement && d.exitFullscreen) {
      d.exitFullscreen().catch(function () {});
    }
  }
  els.btnPresent.addEventListener('click', togglePresent);
  document.addEventListener('fullscreenchange', function () {
    if (!document.fullscreenElement && document.body.classList.contains('present')) togglePresent();
  });

  function toggleBigQr() {
    if (els.bigQr.hidden) { els.bigQr.hidden = false; renderJoin(); } else closeBigQr();
  }
  function closeBigQr() { els.bigQr.hidden = true; }
  els.btnBigQr.addEventListener('click', toggleBigQr);
  els.btnCloseQr.addEventListener('click', closeBigQr);

  function toast(text) {
    els.toast.textContent = text;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.hidden = true; }, 3000);
  }

  // ------------------------------------------------------------ settings

  els.btnSettings.addEventListener('click', function () {
    fillSettings(true);
    els.cohost.hidden = true;
    els.btnCohost.hidden = false;
    els.settings.showModal();
  });

  function fillSettings(force) {
    if (!hv) return;
    var s = hv.settings;
    var set = function (el, prop, value) {
      if (force || document.activeElement !== el) el[prop] = value;
    };
    set(els.setAnswer, 'value', s.answerSeconds);
    set(els.setAutoPass, 'checked', s.autoPass);
    set(els.setEarly, 'value', String(nearestEarly(s.earlyLockoutMs)));
    set(els.setPtsCorrect, 'value', s.pointsCorrect);
    set(els.setPtsSteal, 'value', s.pointsSteal);
    set(els.setPtsWrong, 'value', s.pointsWrong);
    set(els.setMulti, 'checked', s.multiDevice);
    els.setLight.checked = prefs.light;
    els.setDetails.checked = prefs.details;
  }

  function nearestEarly(ms) {
    var options = [0, 250, 500, 1000];
    return options.reduce(function (best, x) { return Math.abs(x - ms) < Math.abs(best - ms) ? x : best; }, 0);
  }

  function sendSettings(patch) { send('settings', { settings: patch }); }
  function numberFrom(el) {
    var n = Number(el.value);
    return el.value.trim() === '' || !isFinite(n) ? null : n;
  }
  [['setAnswer', 'answerSeconds'], ['setPtsCorrect', 'pointsCorrect'], ['setPtsSteal', 'pointsSteal'], ['setPtsWrong', 'pointsWrong']]
    .forEach(function (pair) {
      els[pair[0]].addEventListener('change', function () {
        var n = numberFrom(els[pair[0]]);
        if (n === null) { fillSettings(true); return; }
        var patch = {};
        patch[pair[1]] = n;
        sendSettings(patch);
      });
    });
  els.setAutoPass.addEventListener('change', function () { sendSettings({ autoPass: els.setAutoPass.checked }); });
  els.setMulti.addEventListener('change', function () { sendSettings({ multiDevice: els.setMulti.checked }); });
  els.setEarly.addEventListener('change', function () { sendSettings({ earlyLockoutMs: Number(els.setEarly.value) }); });
  els.setLight.addEventListener('change', function () {
    prefs.light = els.setLight.checked;
    store.set('light', prefs.light);
    applyPrefs();
  });
  els.setDetails.addEventListener('change', function () {
    prefs.details = els.setDetails.checked;
    store.set('details', prefs.details);
    render();
  });
  els.btnCohost.addEventListener('click', function () {
    var url = cohostUrl();
    if (!url) { toast('The co-host link isn’t available yet.'); return; }
    els.cohostUrl.textContent = url;
    els.cohostQr.src = '/qr.svg?text=' + encodeURIComponent(url);
    els.cohost.hidden = false;
    els.btnCohost.hidden = true;
  });
  els.btnResetScores.addEventListener('click', function () {
    confirmThen('reset', els.btnResetScores, 'Click again to reset', null, function () { send('resetScores'); toast('Scores reset to 0.'); });
  });
  els.btnNewGame.addEventListener('click', function () {
    confirmThen('newgame', els.btnNewGame, 'Click again to remove all teams', null, function () { send('newGame'); toast('New game started. Teams can join again.'); });
  });

  // ------------------------------------------------------------ joining info

  function isLocalHost(h) { return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'; }

  function joinOptions() {
    var out = [];
    var seen = {};
    var add = function (url, label, kind) {
      if (!url || seen[url]) return;
      seen[url] = true;
      out.push({ url: url, label: label, kind: kind });
    };
    if (info && info.publicUrl) add(info.publicUrl.replace(/\/?$/, '/'), 'Internet link (any network)', 'public');
    if (!isLocalHost(location.hostname)) add(location.origin + '/', 'This page’s address', 'origin');
    (info ? info.lan : []).forEach(function (a) { add(a.url, a.label + ' (' + a.address + ')', 'lan'); });
    return out;
  }

  function chosenJoin() {
    var opts = joinOptions();
    for (var i = 0; i < opts.length; i++) if (opts[i].url === prefs.joinUrl) return opts[i];
    return opts[0] || null;
  }

  function cohostUrl() {
    var j = chosenJoin();
    if (!j || !info || !info.hostKey) return null;
    return j.url.replace(/\/$/, '') + '/host#key=' + encodeURIComponent(info.hostKey);
  }

  function renderJoin() {
    var opts = joinOptions();
    var j = chosenJoin();
    els.joinPick.textContent = '';
    opts.forEach(function (o) {
      var opt = document.createElement('option');
      opt.value = o.url;
      opt.textContent = o.label;
      opt.selected = j && o.url === j.url;
      els.joinPick.appendChild(opt);
    });
    els.joinPickWrap.hidden = opts.length < 2;
    var display = j ? j.url.replace(/\/$/, '') : '';
    els.joinUrl.textContent = display || 'Looking for this laptop’s address…';
    if (j) {
      var src = '/qr.svg?text=' + encodeURIComponent(j.url);
      if (els.joinQr.getAttribute('src') !== src) els.joinQr.src = src;
      if (els.bigQrImg.getAttribute('src') !== src) els.bigQrImg.src = src;
    }
    els.joinQr.hidden = !j;
    els.bigQrImg.hidden = !j;
    els.bigQrUrl.textContent = display;

    var note = '';
    var tunnel = info && info.tunnel;
    if (tunnel && tunnel.state === 'starting') note = 'Starting the internet link…';
    else if (tunnel && tunnel.state === 'missing') note = 'The internet link needs cloudflared, which isn’t installed. See the README.';
    else if (tunnel && (tunnel.state === 'down' || tunnel.state === 'error')) note = 'The internet link stopped. Restart the server to try again.';
    else if (j && j.kind === 'lan') note = 'Phones must be on the same Wi-Fi as this laptop.';
    else if (j && j.kind === 'public') note = 'Works on mobile data or any Wi-Fi.';
    if (!opts.length) note = 'No network found. Connect this laptop to Wi-Fi, or start its mobile hotspot.';
    els.joinNote.textContent = note;
  }

  els.joinPick.addEventListener('change', function () {
    prefs.joinUrl = els.joinPick.value;
    store.set('joinUrl', prefs.joinUrl);
    renderJoin();
  });

  // ------------------------------------------------------------ drawing

  function serverNow() { return conn.serverNow(); }

  function remaining(turn) {
    if (turn.paused || turn.endsAt === null) return turn.remaining;
    var now = serverNow();
    return now === null ? turn.remaining : Math.max(0, turn.endsAt - now);
  }

  function signed(n) { return (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n); }
  function secs(ms) { return (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + ' s'; }

  function stageModel(v) {
    var q = v.q;
    var t = v.turn;
    if (q.n === 0) {
      return { mode: 'lobby', kicker: '', name: 'Ready when you are', sub: 'When the teams have joined, press Space to open the buzzers for question 1.' };
    }
    if (t) {
      var left = remaining(t);
      var timed = t.endsAt !== null || t.paused;
      var next = null;
      for (var i = 0; i < v.entries.length; i++) if (v.entries[i].status === 'waiting') { next = v.entries[i]; break; }
      var sub = t.expired ? 'Time is up. Mark the answer, or press Z to undo.'
        : t.paused ? 'Timer paused. Press P to carry on.'
        : next ? 'Next in the queue: ' + next.team : 'No other team has buzzed yet.';
      return {
        mode: t.expired ? 'expired' : t.paused ? 'paused' : 'answering',
        kicker: t.steal ? 'Steal attempt' : 'Answering now',
        name: t.team,
        clock: timed ? String(Math.ceil(left / 1000)) : '',
        bar: timed && t.durationMs ? left / t.durationMs : null,
        sub: sub,
        urgent: timed && !t.paused && left <= 3000,
        ticking: timed && !t.paused && !t.expired,
        left: left,
      };
    }
    if (q.done) {
      if (q.result && q.result.type === 'correct') {
        return { mode: 'correct', kicker: 'Correct', name: q.result.team, clock: signed(q.result.points), sub: 'Press Space for the next question.' };
      }
      return { mode: 'over', kicker: 'Question ' + q.n, name: 'No one got it', sub: 'Press Space for the next question.' };
    }
    var waiting = v.entries.some(function (e) { return e.status === 'waiting'; });
    if (waiting) return { mode: 'open', kicker: 'Question ' + q.n, name: 'Buzz!', sub: 'Checking who was first…' };
    if (q.open) {
      var now = serverNow();
      var openFor = now !== null && q.openSince !== null ? Math.max(0, Math.floor((now - q.openSince) / 1000)) : null;
      return {
        mode: 'open',
        kicker: 'Question ' + q.n,
        name: 'Buzzers are open',
        sub: (q.turns ? 'Waiting for another team to buzz' : 'Waiting for the first buzz') + (openFor !== null ? ', open for ' + openFor + ' s' : ''),
        ticking: true,
      };
    }
    return { mode: 'locked', kicker: 'Question ' + q.n, name: 'Buzzers are locked', sub: 'Press L to open them again, or Space for the next question.' };
  }

  function setText(el, text) { if (el.textContent !== text) el.textContent = text; }

  function renderStage() {
    cancelAnimationFrame(raf);
    clearTimeout(stageTimer);
    if (!hv) return;
    var s = stageModel(hv);
    if (els.stage.dataset.mode !== s.mode) els.stage.dataset.mode = s.mode;
    els.stage.classList.toggle('is-urgent', !!s.urgent);
    setText(els.stageKicker, s.kicker || '');
    setText(els.stageName, s.name);
    setText(els.stageClock, s.clock || '');
    setText(els.stageSub, s.sub || '');
    els.stageBarWrap.hidden = s.bar === null || s.bar === undefined;
    if (!els.stageBarWrap.hidden) els.stageBar.style.width = (Math.max(0, Math.min(1, s.bar)) * 100).toFixed(2) + '%';

    // Count down the last three seconds out loud.
    if (s.ticking && typeof s.left === 'number') {
      var sec = Math.ceil(s.left / 1000);
      var turnKey = hv.q.n + ':' + hv.turn.no;
      if (lastTick && lastTick.key === turnKey && sec < lastTick.sec && sec >= 1 && sec <= 3 && prefs.sound) Sound.tick();
      lastTick = { key: turnKey, sec: sec };
    }
    // A turn's countdown animates smoothly; the "open for N s" timer only needs a few updates a second.
    if (s.ticking) {
      if (s.left !== undefined) raf = requestAnimationFrame(renderStage);
      else stageTimer = setTimeout(renderStage, 250);
    }
  }

  function renderTop(status) {
    status = status || (conn ? conn.status : 'connecting');
    var state = 'idle';
    var text = 'Connecting…';
    if (status === 'offline') { state = 'offline'; text = 'Reconnecting to the server…'; }
    else if (status === 'connecting') { state = hv ? 'offline' : 'idle'; text = hv ? 'Reconnecting to the server…' : 'Connecting…'; }
    else if (hv) {
      var q = hv.q;
      if (q.n === 0) text = 'Not started';
      else if (hv.turn) { state = 'answering'; text = hv.turn.steal ? 'Steal attempt' : 'Team answering'; }
      else if (q.done) { state = q.result && q.result.type === 'correct' ? 'correct' : 'idle'; text = 'Question over'; }
      else if (q.open) { state = 'open'; text = 'Buzzers open'; }
      else text = 'Buzzers locked';
    }
    els.qPill.dataset.state = state;
    setText(els.qPill, text);
    setText(els.qNumber, hv && hv.q.n > 0 ? 'Question ' + hv.q.n : 'Quiz buzzer');
  }

  function renderControls() {
    var v = hv;
    var q = v.q;
    var t = v.turn;
    var timed = t && (t.endsAt !== null || t.paused);
    els.btnCorrect.disabled = !t;
    els.btnWrong.disabled = !t;
    els.btnPause.disabled = !timed || (t && t.expired);
    els.btnPause.innerHTML = t && t.paused ? 'Resume <kbd>P</kbd>' : 'Pause <kbd>P</kbd>';
    els.btnLock.disabled = q.n === 0 || q.done;
    els.btnLock.innerHTML = q.open || q.done || q.n === 0 ? 'Lock buzzers <kbd>L</kbd>' : 'Unlock buzzers <kbd>L</kbd>';
    els.btnEnd.disabled = q.n === 0 || q.done;
    if (!confirming.next) els.btnNext.innerHTML = (q.n === 0 ? 'Start question 1' : 'Next question') + ' <kbd>Space</kbd>';
    els.btnUndo.hidden = !v.undo;
    if (v.undo) els.btnUndo.innerHTML = 'Undo ' + escapeHtml(v.undo) + ' <kbd>Z</kbd>';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }

  var STATUS_TEXT = {
    answering: 'answering', waiting: 'waiting', wrong: 'wrong', timeout: 'time ran out',
    correct: 'correct', stopped: 'question ended',
  };

  function renderQueue() {
    var v = hv;
    els.queue.textContent = '';
    var firstWaiting = true;
    v.entries.forEach(function (e, i) {
      var li = document.createElement('li');
      li.className = 'q-row is-' + e.status;
      var pos = document.createElement('span');
      pos.className = 'q-pos';
      pos.textContent = String(i + 1);
      var body = document.createElement('div');
      var name = document.createElement('p');
      name.className = 'q-name';
      name.textContent = e.team;
      var status = document.createElement('p');
      status.className = 'q-status';
      var text = STATUS_TEXT[e.status] || e.status;
      if (e.status === 'waiting' && firstWaiting && v.turn) text = 'next';
      if (e.status === 'waiting') firstWaiting = false;
      if (e.points !== null && e.points !== undefined && e.points !== 0) text += ', ' + signed(e.points);
      status.textContent = text;
      body.appendChild(name);
      body.appendChild(status);
      var time = document.createElement('span');
      time.className = 'q-time';
      time.textContent = i === 0 && e.gap === 0 ? secs(e.react) : '+' + (e.gap / 1000).toFixed(e.gap < 10000 ? 3 : 1) + ' s';
      time.title = i === 0 && e.gap === 0 ? 'Time from the buzzers opening to this press' : 'Pressed this long after the first press';
      li.appendChild(pos);
      li.appendChild(body);
      li.appendChild(time);
      if (prefs.details) {
        var d = document.createElement('p');
        d.className = 'q-details';
        var parts = ['pressed ' + secs(e.react) + ' after opening', 'network delay ' + Math.round(e.comp) + ' ms'];
        if (e.unc !== null && e.unc !== undefined) parts.push('clock sync within ' + Math.max(1, Math.round(e.unc)) + ' ms');
        if (e.method !== 'sync') parts.push(e.method === 'estimate' ? 'press time estimated (phone not synced yet)' : 'credited delay capped');
        d.textContent = parts.join(', ');
        li.appendChild(d);
      }
      els.queue.appendChild(li);
    });
  }

  // Team rows are kept and updated in place (the list refreshes every couple of seconds with
  // new ping times), so a click on a button is never lost to a redraw.
  var teamRows = {};
  var pointStep = 10;

  function teamRow(id) {
    if (teamRows[id]) return teamRows[id];
    var r = { li: document.createElement('li') };
    r.li.className = 'team-row';
    r.dot = document.createElement('span');
    r.name = document.createElement('strong');
    r.meta = document.createElement('span');
    r.meta.className = 'team-meta';
    r.score = document.createElement('span');
    r.score.className = 'team-score';
    var label = document.createElement('span');
    label.className = 'team-label';
    label.appendChild(r.name);
    label.appendChild(r.meta);
    r.minus = iconButton('−', '', function () { send('score', { teamId: id, delta: -pointStep }); });
    r.plus = iconButton('+', '', function () { send('score', { teamId: id, delta: pointStep }); });
    r.remove = iconButton('×', '', null);
    r.remove.addEventListener('click', function () {
      confirmThen('remove:' + id, r.remove, 'Remove?', null, function () { send('removeTeam', { teamId: id }); });
    });
    var actions = document.createElement('span');
    actions.className = 'team-actions';
    actions.appendChild(r.minus);
    actions.appendChild(r.score);
    actions.appendChild(r.plus);
    actions.appendChild(r.remove);
    r.li.appendChild(r.dot);
    r.li.appendChild(label);
    r.li.appendChild(actions);
    teamRows[id] = r;
    return r;
  }

  function setLabel(button, text) {
    if (button.title !== text) { button.title = text; button.setAttribute('aria-label', text); }
  }

  function renderTeams() {
    var v = hv;
    pointStep = Math.max(1, Math.abs(v.settings.pointsCorrect) || 1);
    els.teamCount.textContent = v.teams.length ? String(v.teams.length) : '';
    els.teamsEmpty.hidden = v.teams.length > 0;
    var keep = {};
    v.teams.forEach(function (t, i) {
      keep[t.id] = true;
      var r = teamRow(t.id);
      r.dot.className = 'dot' + (t.online ? '' : ' is-off');
      r.dot.title = t.online ? 'Connected' : 'Not connected';
      setText(r.name, t.name);
      var bits = [];
      if (!t.online) bits.push(t.devices ? 'not connected' : 'no phone');
      else {
        if (t.online > 1) bits.push(t.online + ' phones');
        if (t.rtt !== null) bits.push('ping ' + t.rtt + ' ms');
      }
      setText(r.meta, bits.join(', '));
      setText(r.score, String(t.score));
      setLabel(r.minus, 'Take ' + pointStep + ' points from ' + t.name);
      setLabel(r.plus, 'Give ' + t.name + ' ' + pointStep + ' points');
      setLabel(r.remove, 'Remove ' + t.name);
      if (els.teamList.children[i] !== r.li) els.teamList.insertBefore(r.li, els.teamList.children[i] || null);
    });
    Object.keys(teamRows).forEach(function (id) {
      if (!keep[id]) { teamRows[id].li.remove(); delete teamRows[id]; }
    });

    els.scoreStrip.textContent = '';
    v.teams.slice(0, 12).forEach(function (t) {
      var li = document.createElement('li');
      var n = document.createElement('span');
      n.className = 's-name';
      n.textContent = t.name;
      var s = document.createElement('span');
      s.className = 's-score';
      s.textContent = String(t.score);
      li.appendChild(n);
      li.appendChild(s);
      els.scoreStrip.appendChild(li);
    });
    els.bigQrCount.textContent = v.teams.length === 1 ? '1 team has joined' : v.teams.length + ' teams have joined';
  }

  function iconButton(text, title, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-btn';
    b.textContent = text;
    b.title = title;
    b.setAttribute('aria-label', title);
    if (onClick) b.addEventListener('click', onClick);
    return b;
  }

  function render() {
    renderTop();
    if (!hv) return;
    renderControls();
    renderStage();
    renderQueue();
    renderTeams();
    if (els.settings.open) fillSettings(false);
    if (prefs.sound && Sound.blocked()) els.soundHint.hidden = false;
  }

  // ------------------------------------------------------------ sounds

  function playSounds(a, b) {
    if (!a || !b || !prefs.sound || a.q.n !== b.q.n) return;
    var before = {};
    a.entries.forEach(function (e) { before[e.teamId] = e.status; });
    var outcome = false;
    b.entries.forEach(function (e) {
      if (before[e.teamId] === e.status) return;
      if (e.status === 'correct') { Sound.correct(); outcome = true; }
      else if (e.status === 'wrong') { Sound.wrong(); outcome = true; }
      else if (e.status === 'timeout') { Sound.timeUp(); outcome = true; }
    });
    if (b.turn && (!a.turn || a.turn.no !== b.turn.no)) {
      if (outcome) setTimeout(Sound.buzz, 450); else Sound.buzz();
    }
  }
})();
