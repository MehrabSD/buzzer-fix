'use strict';
// The server's contract with the pages: routes, host password, joining, clock-sync pings, presses.
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createBuzzerServer } = require('../server');

async function start(opts = {}) {
  const srv = createBuzzerServer({ hostKey: 'secret-key', ...opts });
  const port = await srv.listen(0);
  return { srv, port, base: `http://127.0.0.1:${port}` };
}

// Opens a socket and collects messages; next(type) waits for the next message of that type.
function client(port, headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.type === m.t);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
    else inbox.push(m);
  });
  return {
    ws,
    open: () => new Promise((r) => ws.once('open', r)),
    send: (obj) => ws.send(JSON.stringify(obj)),
    next(type, ms = 2000) {
      const i = inbox.findIndex((m) => m.t === type);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        waiters.push({ type, resolve });
        setTimeout(() => reject(new Error(`no "${type}" message within ${ms} ms`)), ms).unref();
      });
    },
  };
}

test('serves the phone page, the host page and a QR code', async (t) => {
  const { srv, base } = await start();
  t.after(() => srv.close());
  const phone = await fetch(`${base}/`);
  assert.equal(phone.status, 200);
  assert.match(await phone.text(), /<html/i);
  const host = await fetch(`${base}/host`);
  assert.equal(host.status, 200);
  const qr = await fetch(`${base}/qr.svg?text=${encodeURIComponent('http://192.168.1.5:3000/')}`);
  assert.equal(qr.headers.get('content-type'), 'image/svg+xml');
  assert.match(await qr.text(), /^<svg/);
  assert.equal((await fetch(`${base}/../server.js`)).status, 404);
  assert.equal((await fetch(`${base}/%2e%2e/server.js`)).status, 404);
});

test('a host on this laptop is trusted without the password', async (t) => {
  const { srv, port } = await start();
  t.after(() => srv.close());
  const h = client(port);
  await h.open();
  h.send({ t: 'hello', role: 'host' });
  assert.equal((await h.next('welcome')).role, 'host');
  const info = await h.next('info');
  assert.equal(info.hostKey, 'secret-key');
  h.ws.close();
});

test('a host coming through a tunnel or proxy needs the password', async (t) => {
  const { srv, port } = await start();
  t.after(() => srv.close());
  const bad = client(port, { 'X-Forwarded-For': '203.0.113.9' });
  await bad.open();
  bad.send({ t: 'hello', role: 'host', key: 'guess' });
  assert.equal((await bad.next('err')).code, 'key');
  const good = client(port, { 'X-Forwarded-For': '203.0.113.9' });
  await good.open();
  good.send({ t: 'hello', role: 'host', key: 'secret-key' });
  assert.equal((await good.next('welcome')).role, 'host');
  bad.ws.close();
  good.ws.close();
});

test('a phone joins a team, syncs its clock and gets a reply to its press', async (t) => {
  const { srv, port } = await start({ settings: { earlyLockoutMs: 0 } });
  t.after(() => srv.close());
  const p = client(port);
  await p.open();
  const hi = await p.next('hi');
  assert.equal(typeof hi.boot, 'string');

  p.send({ t: 'hello', role: 'team', team: 'Alpha' });
  const welcome = await p.next('welcome');
  assert.equal(welcome.team.name, 'Alpha');
  assert.ok(welcome.device.id && welcome.device.secret);

  p.send({ t: 'p', i: 1, c: 123.5 });
  const pong = await p.next('P');
  assert.deepEqual([pong.i, pong.c, typeof pong.s], [1, 123.5, 'number']);

  p.send({ t: 'buzz', at: null, ago: 0 });
  assert.equal((await p.next('ack')).s, 'locked'); // no question is open yet

  srv.game.nextQuestion();
  await new Promise((r) => setTimeout(r, 30)); // press clearly after the question opened
  p.send({ t: 'buzz', at: null, ago: 0 });
  assert.deepEqual([(await p.next('ack')).s, srv.game.q.entries.length], ['ok', 1]);
  p.ws.close();
});

test('a phone reconnecting with its saved id gets its team back', async (t) => {
  const { srv, port } = await start();
  t.after(() => srv.close());
  const first = client(port);
  await first.open();
  first.send({ t: 'hello', role: 'team', team: 'Alpha' });
  const { device } = await first.next('welcome');
  first.ws.close();

  const again = client(port);
  await again.open();
  again.send({ t: 'hello', role: 'team', device });
  assert.equal((await again.next('welcome')).team.name, 'Alpha');
  again.ws.close();
});

test('the host removing a team sends its phones back to the join screen', async (t) => {
  const { srv, port } = await start();
  t.after(() => srv.close());
  const p = client(port);
  await p.open();
  p.send({ t: 'hello', role: 'team', team: 'Alpha' });
  const { team } = await p.next('welcome');
  const h = client(port);
  await h.open();
  h.send({ t: 'hello', role: 'host' });
  await h.next('welcome');
  h.send({ t: 'cmd', cmd: 'removeTeam', teamId: team.id });
  assert.equal((await p.next('bye')).reason, 'removed');
  assert.equal(srv.game.teams.size, 0);
  p.ws.close();
  h.ws.close();
});

test('players cannot run host commands', async (t) => {
  const { srv, port } = await start();
  t.after(() => srv.close());
  const p = client(port);
  await p.open();
  p.send({ t: 'hello', role: 'team', team: 'Alpha' });
  await p.next('welcome');
  p.send({ t: 'cmd', cmd: 'next' });
  p.send({ t: 'p', i: 2, c: 1 });
  await p.next('P'); // the command, sent before the ping, has been handled by now
  assert.equal(srv.game.q.n, 0);
  p.ws.close();
});
