'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Game } = require('../src/game');
const { fakeClock } = require('./helpers');

// Every test spells out the settings it relies on, so a change of defaults can't hide a bug.
function setup(settings = {}) {
  const clock = fakeClock(10000);
  const game = new Game({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    settings: {
      answerSeconds: 10, autoPass: true,
      pointsCorrect: 10, pointsSteal: 5, pointsWrong: -5,
      earlyLockoutMs: 250, multiDevice: true,
      ...settings,
    },
  });
  return { clock, game };
}

// Joins a team with one connected phone whose measured round trip is `rtt` ms.
function team(game, name, rtt = 20) {
  const r = game.join({ teamName: name });
  game.setConnected(r.device.id, true);
  game.recordRtt(r.device.id, rtt);
  return r.device.id;
}

const order = (game) => game.hostView().entries.map((e) => e.team);
const status = (game, name) => game.hostView().entries.find((e) => e.team === name).status;
const turnTeam = (game) => { const t = game.hostView().turn; return t ? t.team : null; };
const score = (game, name) => game.hostView().teams.find((t) => t.name === name).score;
const teamId = (game, name) => game.hostView().teams.find((t) => t.name === name).id;

// ---------------------------------------------------------------- joining

test('joining creates a team and gives the phone credentials', () => {
  const { game } = setup();
  const r = game.join({ teamName: '  Quiz   Wizards ' });
  assert.equal(r.team.name, 'Quiz Wizards');
  assert.equal(typeof r.device.id, 'string');
  assert.ok(r.device.secret.length >= 16);
});

test('the same team name joins the same team, ignoring case and spacing', () => {
  const { game } = setup();
  const a = game.join({ teamName: 'Alpha' });
  const b = game.join({ teamName: ' alpha ' });
  assert.equal(b.team.id, a.team.id);
  assert.equal(b.team.name, 'Alpha');
  assert.notEqual(b.device.id, a.device.id);
});

test('a phone rejoining with its id and secret gets its team back', () => {
  const { game } = setup();
  const a = game.join({ teamName: 'Alpha' });
  const again = game.join({ deviceId: a.device.id, secret: a.device.secret });
  assert.equal(again.team.id, a.team.id);
  assert.equal(again.device.id, a.device.id);
});

test('a wrong secret does not take over a phone', () => {
  const { game } = setup();
  const a = game.join({ teamName: 'Alpha' });
  const r = game.join({ deviceId: a.device.id, secret: 'not-the-secret' });
  assert.ok(r.error);
});

test('an empty team name is refused', () => {
  const { game } = setup();
  assert.equal(game.join({ teamName: '   ' }).code, 'name');
});

test('one-phone-per-team mode refuses a second phone but lets a replacement take over', () => {
  const { game } = setup({ multiDevice: false });
  const first = game.join({ teamName: 'Alpha' });
  game.setConnected(first.device.id, true);
  assert.equal(game.join({ teamName: 'Alpha' }).code, 'taken');

  game.setConnected(first.device.id, false); // its battery died
  const replacement = game.join({ teamName: 'Alpha' });
  assert.equal(replacement.team.id, first.team.id);
  assert.ok(game.join({ deviceId: first.device.id, secret: first.device.secret }).error);
});

// ---------------------------------------------------------------- press timing

test('teams are ranked by when they pressed, not when the press arrived', () => {
  const { clock, game } = setup();
  const far = team(game, 'Far', 400);  // slow mobile data
  const near = team(game, 'Near', 10); // fast Wi-Fi
  game.nextQuestion();                 // opens at 10000
  clock.advance(955);
  game.buzz(near, { at: 10950 });      // pressed at 10950, arrived at 10955
  clock.advance(195);
  game.buzz(far, { at: 10900 });       // pressed earlier (10900) but arrived at 11150
  assert.deepEqual(order(game), ['Far', 'Near']);
  assert.equal(turnTeam(game), 'Far');
});

test('a phone cannot claim more lag than its connection has shown', () => {
  const { clock, game } = setup();
  const a = team(game, 'A', 20);
  game.nextQuestion();
  clock.advance(5000);
  game.buzz(a, { at: 10500 });         // claims it was pressed 4.5 s ago
  const entry = game.hostView().entries[0];
  assert.ok(entry.comp > 0 && entry.comp <= 200, `credited ${entry.comp} ms`);
});

test('the measured lag of a slow connection is credited in full', () => {
  const { clock, game } = setup();
  const a = team(game, 'A', 400);
  game.nextQuestion();
  clock.advance(5000);                 // now 15000
  game.buzz(a, { at: 14750 });
  assert.equal(game.hostView().entries[0].comp, 250);
});

test('a press stamped in the future counts as its arrival time', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  game.nextQuestion();                 // opens at 10000
  clock.advance(5000);
  game.buzz(a, { at: 15500 });
  const entry = game.hostView().entries[0];
  assert.equal(entry.comp, 0);
  assert.equal(entry.react, 5000);     // pressed 5 s after the buzzers opened
});

test('presses made before the current question started are ignored', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  game.nextQuestion();
  clock.advance(2000);
  game.nextQuestion();                 // question 2 starts at 12000
  clock.advance(50);
  assert.equal(game.buzz(a, { at: 11990 }).s, 'stale');
  assert.equal(game.hostView().entries.length, 0);
});

test('without a synced clock the press time is estimated from its arrival', () => {
  const { clock, game } = setup();
  const a = team(game, 'A', 40);       // one way is about 20 ms
  game.nextQuestion();
  clock.advance(5000);
  game.buzz(a, { at: null, ago: 30 }); // waited 30 ms on the phone before sending
  assert.equal(game.hostView().entries[0].comp, 50);
});

test('a second press from the same team adds nothing', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10100 });
  clock.advance(10);
  assert.equal(game.buzz(a, { at: 10110 }).s, 'dup');
  assert.equal(game.hostView().entries.length, 1);
});

test("a teammate's earlier press that arrives later moves the team up", () => {
  const { clock, game } = setup();
  const r1 = game.join({ teamName: 'A' });
  const r2 = game.join({ teamName: 'A' });
  for (const [r, rtt] of [[r1, 20], [r2, 400]]) {
    game.setConnected(r.device.id, true);
    game.recordRtt(r.device.id, rtt);
  }
  const b = team(game, 'B', 20);
  game.nextQuestion();
  clock.advance(1000);
  game.buzz(b, { at: 10990 });         // B pressed at 10990
  clock.advance(10);
  game.buzz(r1.device.id, { at: 11005 }); // A's fast phone pressed after B
  clock.advance(190);
  game.buzz(r2.device.id, { at: 10980 }); // A's slow phone had pressed before B
  assert.deepEqual(order(game), ['A', 'B']);
  assert.equal(turnTeam(game), 'A');
});

// ---------------------------------------------------------------- locks and early presses

test('pressing while the buzzers are locked earns a short lockout', () => {
  const { clock, game } = setup({ earlyLockoutMs: 250 });
  const a = team(game, 'A');
  clock.advance(100);
  assert.equal(game.buzz(a, { at: 10100 }).s, 'early'); // nothing is open yet
  game.nextQuestion();                                    // opens at 10100
  clock.advance(100);
  assert.equal(game.buzz(a, { at: 10200 }).s, 'lockout'); // locked out until 10350
  clock.advance(200);
  assert.equal(game.buzz(a, { at: 10400 }).s, 'ok');
});

test('a team that played the last question is also locked out for pressing early', () => {
  const { clock, game } = setup({ earlyLockoutMs: 250 });
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  game.judge('correct');               // question 1 is over; the next one is being read out
  clock.advance(1000);                 // 11100
  assert.equal(game.buzz(a, { at: 11100 }).s, 'early');
  game.nextQuestion();                 // opens at 11100, while A is locked out until 11350
  clock.advance(100);
  assert.equal(game.buzz(a, { at: 11200 }).s, 'lockout');
});

test('with the early lockout off, pressing while locked has no penalty', () => {
  const { clock, game } = setup({ earlyLockoutMs: 0 });
  const a = team(game, 'A');
  clock.advance(100);
  assert.equal(game.buzz(a, { at: 10100 }).s, 'locked');
  game.nextQuestion();
  clock.advance(10);
  assert.equal(game.buzz(a, { at: 10110 }).s, 'ok');
});

test('a press made just before the host locked still counts', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  game.nextQuestion();
  clock.advance(500);
  game.setLocked(true);                // locked at 10500
  clock.advance(20);
  assert.equal(game.buzz(a, { at: 10490 }).s, 'ok');
});

// ---------------------------------------------------------------- the answer queue

test('the first turn waits briefly for slower presses, then starts', () => {
  const { clock, game } = setup();
  const fast = team(game, 'Fast', 10);
  team(game, 'Slow', 400);             // connected but never presses
  game.nextQuestion();
  clock.advance(505);
  game.buzz(fast, { at: 10500 });
  assert.equal(turnTeam(game), null);  // a slower, earlier press could still be on its way
  clock.advance(1000);
  assert.equal(turnTeam(game), 'Fast');
});

test('when every team has pressed the turn starts at once', () => {
  const { clock, game } = setup();
  const a = team(game, 'A', 400);
  const b = team(game, 'B', 400);
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  assert.equal(turnTeam(game), 'A');
});

test('disconnected teams do not hold up the first turn', () => {
  const { clock, game } = setup();
  const fast = team(game, 'Fast', 10);
  const slow = team(game, 'Slow', 400);
  game.setConnected(slow, false);
  game.nextQuestion();
  clock.advance(100);
  game.buzz(fast, { at: 10095 });
  assert.equal(turnTeam(game), 'Fast');
});

test('a correct answer scores, ends the question and locks the buzzers', () => {
  const { clock, game } = setup({ pointsCorrect: 10 });
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10095 });
  clock.advance(300);
  assert.equal(turnTeam(game), 'A');
  game.judge('correct');
  const view = game.hostView();
  assert.equal(score(game, 'A'), 10);
  assert.equal(view.q.done, true);
  assert.deepEqual([view.q.result.type, view.q.result.team], ['correct', 'A']);
  assert.equal(view.q.open, false);
  clock.advance(10);
  assert.equal(game.buzz(b, { at: game.hostView().now }).s, 'early');
});

test('a wrong answer passes the question down the queue, and the next team can steal it', () => {
  const { clock, game } = setup({ pointsCorrect: 10, pointsSteal: 5, pointsWrong: -5 });
  const a = team(game, 'A');
  const b = team(game, 'B');
  team(game, 'C');                     // never presses
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  clock.advance(300);
  assert.equal(turnTeam(game), 'A');
  game.judge('wrong');
  assert.equal(score(game, 'A'), -5);
  assert.equal(status(game, 'A'), 'wrong');
  assert.equal(turnTeam(game), 'B');
  game.judge('correct');
  assert.equal(score(game, 'B'), 5);
  assert.equal(game.hostView().q.done, true);
});

test('running out of time passes the turn on automatically', () => {
  const { clock, game } = setup({ answerSeconds: 10, autoPass: true, pointsWrong: -5 });
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  assert.equal(turnTeam(game), 'A');
  clock.advance(9999);
  assert.equal(turnTeam(game), 'A');
  clock.advance(1);
  assert.equal(status(game, 'A'), 'timeout');
  assert.equal(score(game, 'A'), -5);
  assert.equal(turnTeam(game), 'B');
});

test('with auto-pass off, time up waits for the host', () => {
  const { clock, game } = setup({ answerSeconds: 10, autoPass: false });
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  clock.advance(15000);
  assert.equal(turnTeam(game), 'A');
  assert.equal(game.hostView().turn.expired, true);
  game.judge('wrong');
  assert.equal(turnTeam(game), 'B');
});

test('pausing stops the countdown and resuming continues where it stopped', () => {
  const { clock, game } = setup({ answerSeconds: 10 });
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  clock.advance(3000);
  game.pause();
  assert.equal(game.hostView().turn.remaining, 7000);
  clock.advance(30000);
  assert.equal(turnTeam(game), 'A');
  game.resume();
  clock.advance(6999);
  assert.equal(turnTeam(game), 'A');
  clock.advance(1);
  assert.equal(turnTeam(game), 'B');
});

test('an answer time of 0 means no time limit', () => {
  const { clock, game } = setup({ answerSeconds: 0 });
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  clock.advance(600000);
  assert.equal(turnTeam(game), 'A');
});

test('when the queue runs out the question stays open and the next team to press gets a turn', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  team(game, 'B');
  const c = team(game, 'C');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  clock.advance(300);
  game.judge('wrong');
  assert.equal(turnTeam(game), null);
  assert.equal(game.hostView().q.done, false);
  assert.equal(game.hostView().q.open, true);
  clock.advance(2000);
  game.buzz(c, { at: game.hostView().now - 5 });
  clock.advance(300);
  assert.equal(turnTeam(game), 'C');
});

test('the question closes when every team has tried and failed', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  game.judge('wrong');
  game.judge('wrong');
  const q = game.hostView().q;
  assert.equal(q.done, true);
  assert.equal(q.result.type, 'none');
});

test('ending the question stops the turn without scoring', () => {
  const { clock, game } = setup({ pointsWrong: -5 });
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  game.endQuestion();
  const view = game.hostView();
  assert.equal(view.turn, null);
  assert.equal(view.q.done, true);
  assert.equal(view.q.result.type, 'none');
  assert.equal(score(game, 'A'), 0);
});

test('the next question clears the queue and opens the buzzers', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  clock.advance(300);
  game.judge('correct');
  game.nextQuestion();
  const view = game.hostView();
  assert.equal(view.q.n, 2);
  assert.equal(view.q.open, true);
  assert.equal(view.q.done, false);
  assert.equal(view.entries.length, 0);
});

// ---------------------------------------------------------------- host corrections

test('undo restores the previous turn, paused, puts the score back and keeps newer presses', () => {
  const { clock, game } = setup({ answerSeconds: 10, pointsWrong: -5 });
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  assert.equal(turnTeam(game), 'A');   // every team is in, so A's turn starts at 10100
  clock.advance(4000);
  game.judge('wrong');                 // a mis-click at 14100, with 6 s left
  const c = team(game, 'C');           // a team that joins and presses afterwards
  clock.advance(500);
  game.buzz(c, { at: 14595 });
  game.undo();
  const view = game.hostView();
  assert.equal(turnTeam(game), 'A');
  assert.equal(view.turn.paused, true);
  assert.equal(view.turn.remaining, 6000);
  assert.equal(score(game, 'A'), 0);
  assert.deepEqual(order(game), ['A', 'B', 'C']);
  assert.equal(status(game, 'B'), 'waiting');
});

test('undoing a correct answer reopens the question', () => {
  const { clock, game } = setup({ pointsCorrect: 10 });
  const a = team(game, 'A');
  team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  clock.advance(300);
  game.judge('correct');
  game.undo();
  const view = game.hostView();
  assert.equal(view.q.done, false);
  assert.equal(view.q.open, true);
  assert.equal(turnTeam(game), 'A');
  assert.equal(score(game, 'A'), 0);
});

test('removing the team that is answering passes the turn on', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10090 });
  game.buzz(b, { at: 10095 });
  const removed = game.removeTeam(teamId(game, 'A'));
  assert.deepEqual(removed.devices, [a]);
  assert.equal(turnTeam(game), 'B');
  assert.deepEqual(game.hostView().teams.map((t) => t.name), ['B']);
});

test('a phone that leaves stops holding up the first turn', () => {
  const { clock, game } = setup();
  const fast = team(game, 'Fast', 10);
  const slow = team(game, 'Slow', 400);
  game.nextQuestion();
  clock.advance(100);
  game.buzz(fast, { at: 10095 });
  assert.equal(turnTeam(game), null);
  game.leave(slow);
  assert.equal(turnTeam(game), 'Fast');
});

test('a team keeps its score when its last phone leaves', () => {
  const { game } = setup();
  const a = team(game, 'A');
  game.adjustScore(teamId(game, 'A'), 20);
  game.leave(a);
  const row = game.hostView().teams.find((t) => t.name === 'A');
  assert.deepEqual([row.score, row.devices], [20, 0]);
});

test('scores can be adjusted by hand and reset', () => {
  const { game } = setup();
  team(game, 'A');
  game.adjustScore(teamId(game, 'A'), 3);
  game.adjustScore(teamId(game, 'A'), -1);
  assert.equal(score(game, 'A'), 2);
  game.resetScores();
  assert.equal(score(game, 'A'), 0);
});

test('settings are clamped to sensible ranges and junk is ignored', () => {
  const { game } = setup({ answerSeconds: 10, pointsCorrect: 10, earlyLockoutMs: 250, autoPass: false });
  const s = game.updateSettings({ answerSeconds: -5, pointsCorrect: 'abc', earlyLockoutMs: 99999, autoPass: 'yes' });
  assert.equal(s.answerSeconds, 0);
  assert.equal(s.pointsCorrect, 10);
  assert.equal(s.earlyLockoutMs, 5000);
  assert.equal(s.autoPass, false);
});

test('saved state brings back teams, scores, phones and settings', () => {
  const { game } = setup({ answerSeconds: 20 });
  const r = game.join({ teamName: 'Alpha' });
  game.adjustScore(r.team.id, 30);
  const saved = JSON.parse(JSON.stringify(game.exportState()));

  const { game: restored } = setup({ answerSeconds: 10 });
  restored.importState(saved);
  const again = restored.join({ deviceId: r.device.id, secret: r.device.secret });
  assert.equal(again.team.name, 'Alpha');
  assert.equal(restored.hostView().teams[0].score, 30);
  assert.equal(restored.settings.answerSeconds, 20);
});

// ---------------------------------------------------------------- what screens see

test('each phone sees its place in the queue and whose turn it is', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  const b = team(game, 'B');
  const c = team(game, 'C');
  game.nextQuestion();
  clock.advance(100);
  game.buzz(a, { at: 10080 });
  game.buzz(b, { at: 10085 });
  game.buzz(c, { at: 10090 });
  assert.equal(game.teamView(a).turn.mine, true);
  const bView = game.teamView(b);
  assert.equal(bView.turn.mine, false);
  assert.equal(bView.turn.team, 'A');
  assert.deepEqual([bView.me.status, bView.me.pos], ['waiting', 1]);
  assert.equal(game.teamView(c).me.pos, 2);
});

test('the host sees each press relative to the first one', () => {
  const { clock, game } = setup();
  const a = team(game, 'A');
  const b = team(game, 'B');
  game.nextQuestion();
  clock.advance(200);
  game.buzz(a, { at: 10100 });
  game.buzz(b, { at: 10150 });
  assert.deepEqual(game.hostView().entries.map((e) => e.gap), [0, 50]);
});
