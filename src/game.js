'use strict';
/*
 * The rules of the game, with no networking: teams and their phones, questions, the answer
 * queue, turns with a time limit, steals, scoring and undo. Time comes from an injected
 * clock (the server passes performance.now(); tests pass a fake clock).
 *
 * Fairness lives here:
 *  - each press carries the moment the screen was touched, already converted to server time
 *    by the phone (see public/js/clocksync.js). The queue is ordered by that moment, not by
 *    when the message happened to arrive, so a slow connection doesn't cost a team its place;
 *  - a phone is only credited with as much network delay as its connection has actually
 *    shown (round trips measured by the server), so stale or forged timestamps can't jump
 *    the queue;
 *  - the first team only gets its turn once every earlier press that could still be on
 *    its way has had time to arrive.
 */
const crypto = require('crypto');

const DEFAULT_SETTINGS = Object.freeze({
  answerSeconds: 10,   // time limit for each turn; 0 = no limit
  autoPass: true,      // when time runs out, pass the question to the next team automatically
  pointsCorrect: 10,   // the first team to get a turn answers correctly
  pointsSteal: 10,     // a later team in the queue answers correctly
  pointsWrong: 0,      // wrong answer or time up (make it negative for a penalty)
  earlyLockoutMs: 250, // pressing while the buzzers are locked blocks that team this long; 0 = off
  multiDevice: true,   // allow several phones per team
});

const SETTING_RULES = {
  answerSeconds: { type: 'number', min: 0, max: 600 },
  autoPass: { type: 'boolean' },
  pointsCorrect: { type: 'number', min: -1000, max: 1000 },
  pointsSteal: { type: 'number', min: -1000, max: 1000 },
  pointsWrong: { type: 'number', min: -1000, max: 1000 },
  earlyLockoutMs: { type: 'number', min: 0, max: 5000 },
  multiDevice: { type: 'boolean' },
};

// How much network delay a phone may be credited with: its worst recent round trip plus a
// margin, kept within these bounds (ms). A phone we have no round trips for yet gets unknownMs.
const CREDIT = { minMs: 120, maxMs: 1000, marginMs: 60, unknownMs: 500 };
const RTT_SAMPLES = 15;        // round trips remembered per phone
const STALE_DEVICE_MS = 7000;  // a phone silent this long isn't waited for
const MAX_TEAMS = 200;
const MAX_NAME_CHARS = 24;
const UNDO_DEPTH = 20;

function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }
function round1(x) { return Math.round(x * 10) / 10; }
function newId() { return crypto.randomBytes(6).toString('hex'); }
function newSecret() { return crypto.randomBytes(16).toString('hex'); }
function finite(x) { return typeof x === 'number' && Number.isFinite(x); }

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// Control characters and invisible formatting characters, which would make names render oddly.
const INVISIBLE = new RegExp('[' + [[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2064], [0xfeff, 0xfeff]]
  .map(([a, b]) => String.fromCharCode(a) + '-' + String.fromCharCode(b)).join('') + ']', 'g');

function cleanName(name) {
  if (typeof name !== 'string') return '';
  const flat = name.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  return Array.from(flat).slice(0, MAX_NAME_CHARS).join('').trim();
}

function sanitizeSettings(base, patch) {
  const out = { ...base };
  if (!patch || typeof patch !== 'object') return out;
  for (const [key, rule] of Object.entries(SETTING_RULES)) {
    if (!(key in patch)) continue;
    const v = patch[key];
    if (rule.type === 'boolean') {
      if (typeof v === 'boolean') out[key] = v;
    } else {
      const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
      if (finite(n)) out[key] = clamp(Math.round(n), rule.min, rule.max);
    }
  }
  return out;
}

class Game {
  constructor(opts = {}) {
    this.now = opts.now || (() => performance.now());
    this.setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer || ((h) => clearTimeout(h));
    this.onChange = opts.onChange || (() => {});
    this.settings = sanitizeSettings(DEFAULT_SETTINGS, opts.settings);
    this.teams = new Map();   // id -> { id, name, key, score, lockoutUntil }
    this.devices = new Map(); // id -> { id, secret, teamId, connected, lastSeen, rtts, pressedQ }
    this.undoStack = [];
    this._serial = 0;
    this._turnTimer = null;
    this._settleTimer = null;
    this.q = this._lobby();
  }

  // ------------------------------------------------------------ teams and phones

  join({ deviceId, secret, teamName } = {}) {
    const name = cleanName(teamName);
    let dev = typeof deviceId === 'string' ? this.devices.get(deviceId) : undefined;
    if (dev && !safeEqual(dev.secret, secret)) dev = undefined;

    if (!name) {
      if (dev) return { device: dev, team: this.teams.get(dev.teamId) };
      return { error: 'Please enter a team name.', code: 'name' };
    }

    let team = this._teamByKey(name.toLowerCase());
    if (dev && team && dev.teamId === team.id) return { device: dev, team };

    if (team && !this.settings.multiDevice) {
      const others = this._devicesOf(team.id).filter((d) => d !== dev);
      if (others.some((d) => d.connected)) {
        return { error: `${team.name} already has a buzzer connected.`, code: 'taken' };
      }
      for (const d of others) this.devices.delete(d.id); // hand the team over to this phone
    }

    if (!team) {
      if (this.teams.size >= MAX_TEAMS) return { error: 'This game is full.', code: 'full' };
      team = { id: newId(), name, key: name.toLowerCase(), score: 0, lockoutUntil: 0 };
      this.teams.set(team.id, team);
    }

    if (dev) {
      dev.teamId = team.id;
      dev.pressedQ = null;
    } else {
      dev = {
        id: newId(), secret: newSecret(), teamId: team.id,
        connected: false, lastSeen: this.now(), rtts: [], pressedQ: null,
      };
      this.devices.set(dev.id, dev);
    }
    this._changed();
    return { device: dev, team };
  }

  setConnected(deviceId, connected) {
    const d = this.devices.get(deviceId);
    if (!d) return;
    d.connected = !!connected;
    d.lastSeen = this.now();
    this._changed();
    if (!connected) this._maybeStartTurn(); // no need to wait for a phone that has gone
  }

  // Round trip measured by the server (WebSocket ping/pong), in ms.
  recordRtt(deviceId, ms) {
    const d = this.devices.get(deviceId);
    if (!d || !(ms >= 0) || ms > 30000) return;
    d.rtts.push(ms);
    if (d.rtts.length > RTT_SAMPLES) d.rtts.shift();
    d.lastSeen = this.now();
  }

  seen(deviceId) {
    const d = this.devices.get(deviceId);
    if (d) d.lastSeen = this.now();
  }

  // A phone signs out (its team, and the team's score, stay).
  leave(deviceId) {
    if (!this.devices.delete(deviceId)) return;
    this._maybeStartTurn(); // no need to wait for this phone's presses any more
    this._changed();
  }

  teamNames() {
    return [...this.teams.values()].map((t) => t.name).sort((a, b) => a.localeCompare(b));
  }

  teamName(teamId) {
    return this._teamName(teamId);
  }

  deviceCount(teamId) {
    return this._devicesOf(teamId).length;
  }

  // ------------------------------------------------------------ presses

  // claim: { at: press time in server ms (null if the phone isn't synced yet),
  //          ago: ms between the press and sending it, unc: phone's sync uncertainty }
  buzz(deviceId, claim, recv = this.now()) {
    const dev = this.devices.get(deviceId);
    const team = dev && this.teams.get(dev.teamId);
    if (!team) return { s: 'unknown' };
    claim = claim && typeof claim === 'object' ? claim : {};
    dev.lastSeen = recv;
    const q = this.q;

    // When was the screen touched, in server time?
    const credit = this._maxCredit(dev);
    let at;
    let method;
    if (finite(claim.at)) {
      at = claim.at;
      method = 'sync';
    } else {
      const ago = finite(claim.ago) ? clamp(claim.ago, 0, 60000) : 0;
      at = recv - ago - this._oneWay(dev);
      method = 'estimate';
    }
    if (at > recv) at = recv;
    if (at < recv - credit) {
      at = recv - credit;
      method += '-capped';
    }

    if (at < q.startedAt) return { s: 'stale' }; // belongs to an earlier question

    const unc = finite(claim.unc) ? round1(claim.unc) : null;
    const entry = q.entries.find((e) => e.teamId === team.id);
    const settledReply = () => {
      dev.pressedQ = q.serial;
      this._maybeStartTurn(); // this phone has pressed, so it is no longer worth waiting for
      const active = entry.status === 'waiting' || entry.status === 'answering';
      return { s: active ? 'dup' : 'out', pos: this._queuePos(team.id) };
    };

    // Pressed while the buzzers were locked: an early press, whoever it is. (A team already in
    // this question's queue just isn't told off for it.)
    if (!this._isOpenAt(at)) {
      const early = this._early(team, at, recv);
      return entry && !q.done ? settledReply() : early;
    }

    if (entry) {
      // A teammate's earlier press that arrived later moves the team up.
      if (entry.status === 'waiting' && at < entry.at && at >= team.lockoutUntil) {
        dev.pressedQ = q.serial;
        Object.assign(entry, { at, recv, comp: recv - at, unc, method, deviceId: dev.id });
        this._sort();
        this._maybeStartTurn();
        this._changed();
        return { s: 'ok', pos: this._queuePos(team.id) };
      }
      return settledReply();
    }

    if (q.done) return { s: 'closed' }; // pressed in time, but the question ended before it arrived
    if (at < team.lockoutUntil) {
      return { s: 'lockout', lockMs: Math.max(0, Math.round(team.lockoutUntil - recv)) };
    }

    q.entries.push({
      teamId: team.id, deviceId: dev.id, at, recv, comp: recv - at, unc, method,
      status: 'waiting', turnNo: null, points: null,
    });
    dev.pressedQ = q.serial;
    this._sort();
    this._maybeStartTurn();
    this._changed();
    return { s: 'ok', pos: this._queuePos(team.id) };
  }

  _early(team, at, recv) {
    const ms = this.settings.earlyLockoutMs;
    if (ms <= 0) return { s: 'locked' };
    team.lockoutUntil = Math.max(team.lockoutUntil, at + ms);
    return { s: 'early', lockMs: Math.max(0, Math.round(team.lockoutUntil - recv)) };
  }

  _maxCredit(dev) {
    if (!dev.rtts.length) return CREDIT.unknownMs;
    return clamp(Math.max(...dev.rtts) + CREDIT.marginMs, CREDIT.minMs, CREDIT.maxMs);
  }

  _oneWay(dev) {
    return dev.rtts.length ? median(dev.rtts) / 2 : 0;
  }

  // ------------------------------------------------------------ the queue and turns

  // Turns go to teams in the order they were given; waiting teams follow, earliest press first.
  _sort() {
    this.q.entries.sort((a, b) => {
      if (a.turnNo !== null || b.turnNo !== null) {
        if (a.turnNo === null) return 1;
        if (b.turnNo === null) return -1;
        return a.turnNo - b.turnNo;
      }
      return a.at - b.at || a.recv - b.recv || (a.teamId < b.teamId ? -1 : a.teamId > b.teamId ? 1 : 0);
    });
  }

  _maybeStartTurn() {
    const q = this.q;
    if (q.done || q.turn) { this._clearSettle(); return; }
    const next = q.entries.find((e) => e.status === 'waiting');
    if (!next) { this._clearSettle(); this._closeIfEveryoneTried(); return; }
    const readyAt = next.at + this._inFlightWindow(next.teamId);
    const now = this.now();
    if (now >= readyAt) {
      this._clearSettle();
      this._startTurn(next);
    } else {
      this._clearSettle();
      this._settleTimer = this.setTimer(() => {
        this._settleTimer = null;
        this._maybeStartTurn();
      }, Math.ceil(readyAt - now));
    }
  }

  // The longest an earlier press could still be travelling: the most delay we would credit
  // any connected phone that hasn't pressed yet (the leading team's own phones aside).
  _inFlightWindow(leaderTeamId) {
    const q = this.q;
    const now = this.now();
    const settled = new Set(q.entries.filter((e) => e.status !== 'waiting').map((e) => e.teamId));
    let w = 0;
    for (const d of this.devices.values()) {
      if (!d.connected || d.pressedQ === q.serial || d.teamId === leaderTeamId || settled.has(d.teamId)) continue;
      if (now - d.lastSeen > STALE_DEVICE_MS) continue;
      w = Math.max(w, this._maxCredit(d));
    }
    return w;
  }

  _startTurn(entry) {
    const q = this.q;
    const now = this.now();
    q.turns += 1;
    entry.status = 'answering';
    entry.turnNo = q.turns;
    const durationMs = this.settings.answerSeconds * 1000;
    q.turn = {
      teamId: entry.teamId, no: q.turns, startedAt: now, durationMs,
      endsAt: durationMs > 0 ? now + durationMs : null, pausedRemaining: null, expired: false,
    };
    this._sort();
    this._armTurnTimer();
    this._changed();
  }

  _armTurnTimer() {
    this._clearTurnTimer();
    const t = this.q.turn;
    if (!t || t.endsAt === null || t.pausedRemaining !== null || t.expired) return;
    this._turnTimer = this.setTimer(() => this._onTimeUp(), Math.max(0, Math.ceil(t.endsAt - this.now())));
  }

  _onTimeUp() {
    this._turnTimer = null;
    const t = this.q.turn;
    if (!t || t.endsAt === null || t.pausedRemaining !== null || t.expired) return;
    if (this.now() < t.endsAt) { this._armTurnTimer(); return; }
    if (this.settings.autoPass) {
      this._pushUndo('time up');
      this._finishTurn('timeout');
    } else {
      t.expired = true;
      this._changed();
    }
  }

  _finishTurn(outcome) {
    const q = this.q;
    const t = q.turn;
    this._clearTurnTimer();
    q.turn = null;
    const points = outcome === 'correct'
      ? (t.no === 1 ? this.settings.pointsCorrect : this.settings.pointsSteal)
      : this.settings.pointsWrong;
    const team = this.teams.get(t.teamId);
    if (team) team.score += points;
    const entry = q.entries.find((e) => e.teamId === t.teamId && e.status === 'answering');
    if (entry) {
      entry.status = outcome;
      entry.points = points;
    }
    if (outcome === 'correct') this._closeQuestion({ type: 'correct', teamId: t.teamId, points });
    else this._maybeStartTurn();
    this._changed();
  }

  _closeIfEveryoneTried() {
    const q = this.q;
    if (q.done || q.turn || q.turns === 0) return;
    const tried = new Set(q.entries.map((e) => e.teamId));
    for (const t of this.teams.values()) {
      if (!tried.has(t.id) && this._devicesOf(t.id).length > 0) return; // they could still buzz
    }
    this._closeQuestion({ type: 'none' });
  }

  _closeQuestion(result) {
    const q = this.q;
    this._clearTurnTimer();
    this._clearSettle();
    q.done = true;
    q.result = result;
    this._closeBuzzers();
  }

  // ------------------------------------------------------------ host controls

  nextQuestion() {
    this._clearTurnTimer();
    this._clearSettle();
    this.q = this._question(this.q.n + 1, true);
    this.undoStack = [];
    this._changed();
    return { ok: true };
  }

  setLocked(locked) {
    if (this.q.done) return { error: 'This question is over. Start the next one.' };
    if (locked) this._closeBuzzers();
    else this._openBuzzers();
    this._changed();
    return { ok: true };
  }

  judge(verdict) {
    if (verdict !== 'correct' && verdict !== 'wrong') return { error: 'Unknown verdict.' };
    if (!this.q.turn) return { error: 'No team is answering right now.' };
    this._pushUndo(verdict);
    this._finishTurn(verdict);
    return { ok: true };
  }

  pause() {
    const t = this.q.turn;
    if (!t || t.endsAt === null || t.pausedRemaining !== null || t.expired) return { error: 'Nothing to pause.' };
    t.pausedRemaining = Math.max(0, t.endsAt - this.now());
    this._clearTurnTimer();
    this._changed();
    return { ok: true };
  }

  resume() {
    const t = this.q.turn;
    if (!t || t.pausedRemaining === null) return { error: 'Nothing to resume.' };
    t.endsAt = this.now() + t.pausedRemaining;
    t.pausedRemaining = null;
    this._armTurnTimer();
    this._changed();
    return { ok: true };
  }

  endQuestion() {
    const q = this.q;
    if (q.done) return { error: 'This question is already over.' };
    this._pushUndo('end question');
    if (q.turn) {
      const entry = q.entries.find((e) => e.teamId === q.turn.teamId && e.status === 'answering');
      if (entry) entry.status = 'stopped';
      q.turn = null;
    }
    this._closeQuestion({ type: 'none' });
    this._changed();
    return { ok: true };
  }

  undo() {
    const snap = this.undoStack.pop();
    if (!snap) return { error: 'Nothing to undo.' };
    this._clearTurnTimer();
    this._clearSettle();
    const current = this.q;
    const q = snap.q;
    // Presses that arrived after the snapshot stay in the queue; removed teams stay removed.
    for (const e of current.entries) {
      if (!q.entries.some((x) => x.teamId === e.teamId)) {
        q.entries.push({ ...e, status: 'waiting', turnNo: null, points: null });
      }
    }
    q.entries = q.entries.filter((e) => this.teams.has(e.teamId));
    // Keep the true record of when the buzzers were open; reopen them if the undone action closed them.
    q.open = current.open.map((iv) => iv.slice());
    if (snap.wasOpen && !this._isOpenNow(q)) q.open.push([this.now(), null]);
    for (const [id, s] of snap.scores) {
      const team = this.teams.get(id);
      if (team) team.score = s;
    }
    if (q.turn && !this.teams.has(q.turn.teamId)) q.turn = null;
    if (q.turn) {
      q.turn.expired = false;
      if (q.turn.endsAt !== null) q.turn.pausedRemaining = snap.remaining; // the host resumes or judges
    }
    this.q = q;
    this._sort();
    if (!q.turn) this._maybeStartTurn();
    this._changed();
    return { ok: true, label: snap.label };
  }

  _pushUndo(label) {
    const q = this.q;
    const t = q.turn;
    let remaining = null;
    if (t && t.endsAt !== null) remaining = t.pausedRemaining !== null ? t.pausedRemaining : Math.max(0, t.endsAt - this.now());
    this.undoStack.push({
      label,
      q: structuredClone(q),
      scores: [...this.teams.values()].map((x) => [x.id, x.score]),
      remaining,
      wasOpen: this._isOpenNow(q),
    });
    if (this.undoStack.length > UNDO_DEPTH) this.undoStack.shift();
  }

  adjustScore(teamId, delta) {
    const team = this.teams.get(teamId);
    const d = Number(delta);
    if (!team || !Number.isFinite(d)) return { error: 'Unknown team.' };
    team.score += Math.round(d);
    this._changed();
    return { ok: true };
  }

  resetScores() {
    for (const t of this.teams.values()) t.score = 0;
    this._changed();
    return { ok: true };
  }

  // Returns the ids of the phones that were removed, so the server can tell them.
  removeTeam(teamId) {
    if (!this.teams.has(teamId)) return { devices: [] };
    const devices = this._devicesOf(teamId).map((d) => d.id);
    for (const id of devices) this.devices.delete(id);
    this.teams.delete(teamId);
    const q = this.q;
    q.entries = q.entries.filter((e) => e.teamId !== teamId);
    if (q.turn && q.turn.teamId === teamId) {
      this._clearTurnTimer();
      q.turn = null;
    }
    this._sort();
    this._maybeStartTurn();
    this._changed();
    return { devices };
  }

  newGame() {
    const devices = [...this.devices.keys()];
    this._clearTurnTimer();
    this._clearSettle();
    this.teams.clear();
    this.devices.clear();
    this.q = this._lobby();
    this.undoStack = [];
    this._changed();
    return { devices };
  }

  updateSettings(patch) {
    this.settings = sanitizeSettings(this.settings, patch);
    this._changed();
    return { ...this.settings };
  }

  // ------------------------------------------------------------ what the screens see

  hostView() {
    const q = this.q;
    const now = this.now();
    const first = q.entries.length ? Math.min(...q.entries.map((e) => e.at)) : 0;
    return {
      now,
      q: {
        n: q.n,
        open: this._isOpenNow(),
        openSince: this._isOpenNow() ? q.open[q.open.length - 1][0] : null,
        done: q.done,
        result: this._resultView(q.result),
        turns: q.turns,
      },
      turn: this._turnView(q.turn, now),
      entries: q.entries.map((e) => ({
        teamId: e.teamId,
        team: this._teamName(e.teamId),
        status: e.status,
        points: e.points,
        gap: round1(e.at - first),
        react: round1(e.at - this._openStartFor(e.at)),
        comp: round1(e.comp),
        unc: e.unc,
        method: e.method,
      })),
      teams: [...this.teams.values()].map((t) => {
        const devs = this._devicesOf(t.id);
        const online = devs.filter((d) => d.connected);
        const rtts = online.filter((d) => d.rtts.length).map((d) => median(d.rtts));
        return {
          id: t.id, name: t.name, score: t.score,
          devices: devs.length, online: online.length,
          rtt: rtts.length ? Math.round(Math.min(...rtts)) : null,
        };
      }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
      settings: { ...this.settings },
      undo: this.undoStack.length ? this.undoStack[this.undoStack.length - 1].label : null,
    };
  }

  teamView(deviceId) {
    const dev = this.devices.get(deviceId);
    const team = dev && this.teams.get(dev.teamId);
    if (!team) return null;
    const q = this.q;
    const now = this.now();
    const entry = q.entries.find((e) => e.teamId === team.id);
    const first = q.entries.length ? Math.min(...q.entries.map((e) => e.at)) : 0;
    const turn = this._turnView(q.turn, now);
    const result = this._resultView(q.result);
    return {
      now,
      q: {
        n: q.n,
        open: this._isOpenNow(),
        done: q.done,
        result: result && { type: result.type, team: result.team, points: result.points, mine: result.teamId === team.id },
      },
      turn: turn && {
        no: turn.no, team: turn.team, mine: turn.teamId === team.id, steal: turn.steal,
        durationMs: turn.durationMs, endsAt: turn.endsAt, paused: turn.paused,
        remaining: turn.remaining, expired: turn.expired,
      },
      me: {
        status: entry ? entry.status : null,
        pos: this._queuePos(team.id),
        gap: entry ? round1(entry.at - first) : null,
        points: entry ? entry.points : null,
      },
      waiting: q.entries.filter((e) => e.status === 'waiting').length,
      team: { id: team.id, name: team.name, score: team.score, devices: this._devicesOf(team.id).length },
      lockoutUntil: team.lockoutUntil,
    };
  }

  // ------------------------------------------------------------ saving and loading

  exportState() {
    return {
      version: 1,
      settings: { ...this.settings },
      teams: [...this.teams.values()].map(({ id, name, key, score }) => ({ id, name, key, score })),
      devices: [...this.devices.values()].map(({ id, secret, teamId }) => ({ id, secret, teamId })),
    };
  }

  importState(state) {
    if (!state || typeof state !== 'object') return false;
    this.settings = sanitizeSettings(this.settings, state.settings);
    for (const t of Array.isArray(state.teams) ? state.teams : []) {
      const name = cleanName(t && t.name);
      if (!name || typeof t.id !== 'string' || this.teams.size >= MAX_TEAMS) continue;
      this.teams.set(t.id, { id: t.id, name, key: name.toLowerCase(), score: finite(t.score) ? t.score : 0, lockoutUntil: 0 });
    }
    for (const d of Array.isArray(state.devices) ? state.devices : []) {
      if (!d || typeof d.id !== 'string' || typeof d.secret !== 'string' || !this.teams.has(d.teamId)) continue;
      this.devices.set(d.id, {
        id: d.id, secret: d.secret, teamId: d.teamId,
        connected: false, lastSeen: this.now(), rtts: [], pressedQ: null,
      });
    }
    this._changed();
    return true;
  }

  // ------------------------------------------------------------ helpers

  _lobby() {
    const q = this._question(0, false);
    q.done = true; // nothing is open until the host starts the first question
    return q;
  }

  _question(n, open) {
    const now = this.now();
    return {
      serial: ++this._serial, n, startedAt: now, open: open ? [[now, null]] : [],
      done: false, result: null, entries: [], turn: null, turns: 0,
    };
  }

  _isOpenAt(t, q = this.q) {
    return q.open.some(([a, b]) => t >= a && (b === null || t < b));
  }

  _isOpenNow(q = this.q) {
    const last = q.open[q.open.length - 1];
    return !!last && last[1] === null;
  }

  _openStartFor(t, q = this.q) {
    for (const [a, b] of q.open) if (t >= a && (b === null || t < b)) return a;
    return q.open.length ? q.open[0][0] : q.startedAt;
  }

  _closeBuzzers(q = this.q) {
    const last = q.open[q.open.length - 1];
    if (last && last[1] === null) last[1] = this.now();
  }

  _openBuzzers(q = this.q) {
    if (!this._isOpenNow(q)) q.open.push([this.now(), null]);
  }

  _queuePos(teamId) {
    const waiting = this.q.entries.filter((e) => e.status === 'waiting');
    const i = waiting.findIndex((e) => e.teamId === teamId);
    return i === -1 ? null : i + 1;
  }

  _turnView(t, now) {
    if (!t) return null;
    return {
      teamId: t.teamId,
      team: this._teamName(t.teamId),
      no: t.no,
      steal: t.no > 1,
      durationMs: t.durationMs,
      endsAt: t.endsAt,
      paused: t.pausedRemaining !== null,
      remaining: t.endsAt === null ? null : (t.pausedRemaining !== null ? t.pausedRemaining : Math.max(0, t.endsAt - now)),
      expired: t.expired,
    };
  }

  _resultView(r) {
    if (!r) return null;
    return {
      type: r.type,
      teamId: r.teamId || null,
      team: r.teamId ? this._teamName(r.teamId) : null,
      points: finite(r.points) ? r.points : null,
    };
  }

  _teamName(id) {
    const t = this.teams.get(id);
    return t ? t.name : 'A removed team';
  }

  _teamByKey(key) {
    for (const t of this.teams.values()) if (t.key === key) return t;
    return null;
  }

  _devicesOf(teamId) {
    return [...this.devices.values()].filter((d) => d.teamId === teamId);
  }

  _clearTurnTimer() {
    if (this._turnTimer !== null) { this.clearTimer(this._turnTimer); this._turnTimer = null; }
  }

  _clearSettle() {
    if (this._settleTimer !== null) { this.clearTimer(this._settleTimer); this._settleTimer = null; }
  }

  _changed() {
    this.onChange();
  }
}

module.exports = { Game, DEFAULT_SETTINGS, cleanName };
