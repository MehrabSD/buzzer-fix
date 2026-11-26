/*
 * The phone page. A press is recorded at the moment the screen is touched (the browser's own
 * event timestamp, not when this code gets to run), converted to server time with the synced
 * clock, and sent before anything on the page is redrawn.
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    join: $('join'), joinForm: $('joinForm'), teamInput: $('teamInput'), joinButton: $('joinButton'),
    joinError: $('joinError'), joinTeams: $('joinTeams'), teamChips: $('teamChips'), joinConn: $('joinConn'),
    play: $('play'), teamName: $('teamName'), teamScore: $('teamScore'), housing: $('housing'),
    dome: $('dome'), domeLabel: $('domeLabel'), statusMain: $('statusMain'), statusSub: $('statusSub'),
    syncInfo: $('syncInfo'), leave: $('leaveButton'), tip: $('screenTip'), offline: $('offline'),
    notice: $('notice'), noticeText: $('noticeText'), noticeButton: $('noticeButton'),
  };

  // Storage that keeps working (in memory) when the browser blocks it.
  var store = (function () {
    var mem = {};
    return {
      get: function (k) {
        try {
          var v = localStorage.getItem('buzzer.' + k);
          if (v !== null) return JSON.parse(v);
        } catch (e) { /* blocked */ }
        return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null;
      },
      set: function (k, v) {
        mem[k] = v;
        try {
          if (v === null) localStorage.removeItem('buzzer.' + k);
          else localStorage.setItem('buzzer.' + k, JSON.stringify(v));
        } catch (e) { /* blocked */ }
      },
    };
  })();

  var device = store.get('device'); // { id, secret }, handed out by the server
  var teamName = store.get('team') || '';
  var joining = null;               // the team name being joined, until the server says welcome
  var rejoinTried = false;
  var joined = false;
  var view = null;                  // what the server last told us
  var flash = null;                 // short feedback after a press: { kind, until }
  var pendingPress = false;
  var lastTap = -Infinity;
  var downAt = 0;
  var lastTurnKey = null;
  var ticking = 0;
  var shown = {};

  var conn = new window.Connection({
    hello: function () {
      if (joining) return { t: 'hello', role: 'team', device: device, team: joining };
      if (device) return { t: 'hello', role: 'team', device: device };
      return null;
    },
    onMessage: onMessage,
    onStatus: renderConn,
  });

  // ------------------------------------------------------------ messages

  function onMessage(m) {
    switch (m.t) {
      case 'hi':
      case 'lobby':
        showChips(m.teams || []);
        if (m.t === 'hi' && !device && !joining) showJoin(null);
        break;
      case 'welcome':
        if (m.role !== 'team') break;
        device = m.device;
        store.set('device', device);
        teamName = m.team.name;
        store.set('team', teamName);
        joining = null;
        rejoinTried = false;
        joined = true;
        showPlay();
        break;
      case 'team':
        view = m.v;
        render();
        break;
      case 'ack':
        onAck(m);
        break;
      case 'err':
        onError(m);
        break;
      case 'bye':
        onBye(m);
        break;
      default:
    }
  }

  function onError(m) {
    joined = false;
    if (m.code === 'name' && device && !joining) {
      // The server no longer knows this phone (it was restarted from scratch): rejoin by name.
      device = null;
      store.set('device', null);
      if (teamName && !rejoinTried) {
        rejoinTried = true;
        joining = teamName;
        conn.sendHello();
        return;
      }
      showJoin('Join again to keep playing.');
      return;
    }
    joining = null;
    showJoin(m.msg || 'Could not join.');
  }

  function onBye(m) {
    joined = false;
    view = null;
    if (m.reason === 'elsewhere') {
      conn.stop();
      showNotice('This buzzer is open in another tab or on another phone.', 'Use it here', function () {
        els.notice.hidden = true;
        conn.restart();
      });
      return;
    }
    device = null;
    store.set('device', null);
    showChips(m.teams || []);
    var msg = null;
    if (m.reason === 'removed') msg = 'The host removed your team.';
    else if (m.reason === 'newgame') msg = 'The host started a new game. Join again to play.';
    else if (m.reason === 'left') { teamName = ''; store.set('team', null); }
    showJoin(msg);
  }

  function onAck(m) {
    pendingPress = false;
    var t = performance.now();
    var lock = typeof m.lockMs === 'number' ? m.lockMs : 0;
    if (m.s === 'early') flash = { kind: 'early', until: t + Math.max(700, lock) };
    else if (m.s === 'lockout') flash = { kind: 'lockout', until: t + Math.max(500, lock) };
    else if (m.s === 'locked') flash = { kind: 'locked', until: t + 1200 };
    else if (m.s === 'closed') flash = { kind: 'closed', until: t + 1500 };
    else flash = null;
    render();
    if (flash) setTimeout(render, flash.until - t + 30);
  }

  // ------------------------------------------------------------ pressing

  // The moment the finger touched the glass, on the same clock as performance.now().
  function pressTime(e) {
    var now = performance.now();
    var ts = e && e.timeStamp;
    return typeof ts === 'number' && ts > 0 && ts <= now + 1 && now - ts < 1000 ? ts : now;
  }

  function press(local) {
    if (!joined || local - lastTap < 150) return;
    lastTap = local;
    conn.sendBuzz(local); // first; everything else can wait
    pendingPress = !(view && view.me && view.me.status);
    els.dome.classList.add('is-down');
    vibrate(30);
    render();
  }

  function release() {
    var wait = Math.max(0, 90 - (performance.now() - downAt));
    setTimeout(function () { els.dome.classList.remove('is-down'); }, wait);
  }

  if (window.PointerEvent) {
    els.housing.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      downAt = performance.now();
      press(pressTime(e));
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (type) {
      els.housing.addEventListener(type, release);
    });
  } else {
    els.housing.addEventListener('touchstart', function (e) {
      e.preventDefault();
      downAt = performance.now();
      press(pressTime(e));
    }, { passive: false });
    els.housing.addEventListener('touchend', release);
    els.housing.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      downAt = performance.now();
      press(pressTime(e));
    });
    els.housing.addEventListener('mouseup', release);
  }
  els.dome.addEventListener('keydown', function (e) {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
      e.preventDefault();
      downAt = performance.now();
      press(pressTime(e));
    }
  });
  els.dome.addEventListener('keyup', function (e) {
    if (e.key === ' ' || e.key === 'Enter') release();
  });
  els.dome.addEventListener('click', function (e) { e.preventDefault(); }); // handled on press, not release
  els.housing.addEventListener('contextmenu', function (e) { e.preventDefault(); });

  function vibrate(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* not allowed */ }
  }

  // ------------------------------------------------------------ joining

  els.joinForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var name = els.teamInput.value.replace(/\s+/g, ' ').trim();
    if (!name) {
      showJoinError('Type your team name first.');
      els.teamInput.focus();
      return;
    }
    joining = name;
    rejoinTried = true;
    els.joinError.hidden = true;
    els.joinButton.disabled = true;
    els.joinButton.textContent = 'Joining…';
    keepAwake();
    if (conn.isOpen()) conn.sendHello(); // otherwise it goes out as soon as we connect
  });

  els.leave.addEventListener('click', function () {
    if (!conn.send({ t: 'leave' })) {
      device = null;
      store.set('device', null);
      joined = false;
      showJoin(null);
    }
  });

  function showChips(names) {
    els.teamChips.textContent = '';
    names.forEach(function (name) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = name;
      b.addEventListener('click', function () {
        els.teamInput.value = name;
        els.joinButton.focus();
      });
      els.teamChips.appendChild(b);
    });
    els.joinTeams.hidden = names.length === 0;
  }

  function showJoin(message) {
    document.body.className = 'screen-join';
    els.play.hidden = true;
    els.notice.hidden = true;
    els.join.hidden = false;
    if (!els.teamInput.value) els.teamInput.value = teamName;
    els.joinButton.disabled = false;
    els.joinButton.textContent = 'Join';
    if (message) showJoinError(message);
    else els.joinError.hidden = true;
    renderConn(conn ? conn.status : 'connecting');
  }

  function showJoinError(message) {
    els.joinError.textContent = message;
    els.joinError.hidden = false;
  }

  function showPlay() {
    els.join.hidden = true;
    els.notice.hidden = true;
    els.play.hidden = false;
    shown = {};
    render();
    keepAwake();
  }

  function showNotice(text, buttonText, onClick) {
    els.join.hidden = true;
    els.play.hidden = true;
    els.noticeText.textContent = text;
    els.noticeButton.textContent = buttonText;
    els.noticeButton.onclick = onClick;
    els.notice.hidden = false;
  }

  // Keep the screen from sleeping (only allowed on https or localhost).
  var wakeLock = null;
  function keepAwake() {
    if (!('wakeLock' in navigator)) { els.tip.hidden = false; return; }
    if (wakeLock || document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then(function (lock) {
      wakeLock = lock;
      lock.addEventListener('release', function () { wakeLock = null; });
    }).catch(function () { els.tip.hidden = false; });
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && joined) keepAwake();
  });

  // ------------------------------------------------------------ drawing

  function ordinal(n) {
    var s = ['th', 'st', 'nd', 'rd'];
    var v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  function points(n) {
    return (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n);
  }

  function remainingMs(turn) {
    if (turn.paused || turn.endsAt === null) return turn.remaining;
    var now = conn.serverNow();
    return now === null ? turn.remaining : Math.max(0, turn.endsAt - now);
  }

  function seconds(ms) {
    return Math.ceil(ms / 1000);
  }

  // What the screen should say, from the latest state.
  function describe(v, now) {
    var q = v.q;
    var me = v.me;
    var turn = v.turn;
    var other = turn && !turn.mine ? turn : null;
    var otherLeft = other && other.endsAt !== null ? ' (' + seconds(remainingMs(other)) + ' s left)' : '';

    if (turn && turn.mine) {
      var left = remainingMs(turn);
      var timed = turn.endsAt !== null || turn.paused;
      return {
        state: 'turn',
        dome: timed ? String(seconds(left)) : 'Go',
        number: timed,
        main: turn.steal ? 'Steal it!' : 'Your turn',
        sub: turn.expired ? 'Time is up' : turn.paused ? 'Timer paused' : 'Answer now',
        progress: timed && turn.durationMs ? left / turn.durationMs : 1,
        ticking: timed && !turn.paused && !turn.expired,
      };
    }
    if (flash && now < flash.until) {
      if (flash.kind === 'early') return { state: 'early', dome: 'Wait', main: 'Too early', sub: 'The buzzers weren’t open yet. Wait a moment, then try again.' };
      if (flash.kind === 'lockout') return { state: 'early', dome: 'Wait', main: 'Hold on', sub: 'Pressing early locks you out for a moment.' };
      if (flash.kind === 'locked') return { state: 'locked', dome: 'Locked', main: 'Buzzers are locked', sub: 'Wait for the host to open them.' };
      if (flash.kind === 'closed') return { state: 'over', dome: 'Done', main: 'Too late', sub: 'This question is over.' };
    }
    if (q.done) {
      var r = q.result;
      if (q.n === 0) return { state: 'lobby', dome: 'Wait', main: 'Get ready', sub: 'The host hasn’t started the quiz yet.' };
      if (r && r.type === 'correct' && r.mine) return { state: 'correct', dome: points(r.points), main: 'Correct!', sub: 'Get ready for the next question.' };
      if (r && r.type === 'correct') return { state: 'over', dome: 'Done', main: r.team + ' got it', sub: 'Get ready for the next question.' };
      return { state: 'over', dome: 'Done', main: 'Question over', sub: 'Get ready for the next question.' };
    }
    if (me.status === 'wrong' || me.status === 'timeout') {
      return {
        state: 'out',
        dome: 'Out',
        main: me.status === 'wrong' ? 'Not quite' : 'Time ran out',
        sub: other ? other.team + ' is trying to steal it' + otherLeft : 'Your chance has passed for this question.',
        ticking: !!otherLeft,
      };
    }
    if (me.status === 'waiting') {
      if (!turn && me.pos === 1) return { state: 'pending', dome: 'Buzzed', main: 'Buzzed', sub: 'Checking who was first…' };
      var answering = other ? other.team + ' is answering' + otherLeft + '.' : '';
      if (me.pos === 1) {
        return { state: 'waiting', dome: 'Next', main: 'You’re next', sub: answering || 'Hang on…', ticking: !!otherLeft };
      }
      var ahead = me.pos - 1;
      return {
        state: 'waiting',
        dome: ordinal(me.pos),
        main: ordinal(me.pos) + ' in line',
        sub: (ahead === 1 ? '1 team is' : ahead + ' teams are') + ' ahead of you. ' + answering,
        ticking: !!otherLeft,
      };
    }
    if (pendingPress) return { state: 'pending', dome: 'Buzzed', main: 'Buzzed', sub: 'Sending…' };
    if (q.open) {
      return other
        ? { state: 'open', dome: 'Buzz', main: 'Join the queue', sub: other.team + ' is answering' + otherLeft + '. Buzz to go next.', ticking: !!otherLeft }
        : { state: 'open', dome: 'Buzz', main: 'Buzzers are open', sub: 'Press the button as soon as you know the answer.' };
    }
    return { state: 'locked', dome: 'Locked', main: 'Buzzers are locked', sub: 'Wait for the host to open them.' };
  }

  function put(el, key, text) {
    if (shown[key] !== text) { el.textContent = text; shown[key] = text; }
  }

  function render() {
    cancelAnimationFrame(ticking);
    if (!joined || !view) return;
    var v = view;
    var s = describe(v, performance.now());
    var cls = 'screen-play st-' + s.state;
    if (shown.cls !== cls) { document.body.className = cls; shown.cls = cls; }
    put(els.domeLabel, 'dome', s.dome);
    els.domeLabel.classList.toggle('is-number', !!s.number);
    put(els.statusMain, 'main', s.main);
    put(els.statusSub, 'sub', s.sub || '');
    put(els.teamName, 'team', v.team.name);
    put(els.teamScore, 'score', (v.team.score < 0 ? '−' + Math.abs(v.team.score) : String(v.team.score)) + ' pts');
    els.housing.style.setProperty('--p', s.state === 'turn' ? String(Math.max(0, Math.min(1, s.progress))) : '0');

    var turnKey = v.turn && v.turn.mine ? v.q.n + ':' + v.turn.no : null;
    if (turnKey && turnKey !== lastTurnKey) vibrate([90, 60, 90]);
    lastTurnKey = turnKey;

    if (s.ticking) ticking = requestAnimationFrame(render);
  }

  function renderConn(status) {
    var up = status === 'open' || status === 'ready';
    els.offline.hidden = up || !joined;
    if (!joined) {
      var text = '';
      if (!up) {
        text = conn && conn.attempt > 3
          ? 'Can’t reach the host. Make sure this phone is on the same Wi-Fi as the host laptop, then reload.'
          : 'Connecting to the host…';
      } else if (device && teamName && !joining) {
        text = 'Rejoining ' + teamName + '…';
      }
      els.joinConn.textContent = text;
    }
    var sync = conn ? conn.sync : null;
    var info = !up ? 'Offline' : sync && sync.ready
      ? 'Clock synced to ±' + Math.max(1, Math.round(sync.uncertainty)) + ' ms'
      : 'Syncing clock…';
    if (shown.sync !== info) { els.syncInfo.textContent = info; shown.sync = info; }
  }

  // First paint is the join screen; a phone that already joined moves on once the server welcomes it.
  showJoin(null);
})();
