#!/usr/bin/env node
'use strict';
/*
 * Quiz Buzzer server.
 *   /      the buzzer page for phones
 *   /host  the host screen (laptop / projector)
 *   /ws    the game, over WebSockets
 *
 * Run: `npm start` (or double-click start-windows.bat). Flags:
 *   --open     open the host screen in the browser
 *   --tunnel   also make an internet link with cloudflared (phones on mobile data)
 *   --fresh    ignore the saved teams and scores
 *   --port=N   listen on port N (default 3000, or $PORT)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { performance } = require('perf_hooks');
const { WebSocketServer } = require('ws');
const qrcode = require('qrcode-generator');
const { Game } = require('./src/game');
const { lanAddresses } = require('./src/network');
const { startTunnel } = require('./src/tunnel');

const PUBLIC_DIR = path.join(__dirname, 'public');
const STATE_FILE = path.join(__dirname, 'data', 'game-state.json');
const RESTORE_WITHIN_MS = 6 * 60 * 60 * 1000; // after a crash or restart, bring back teams saved in the last 6 h
const PING_EVERY_MS = 2000;
const DEAD_AFTER_MS = 10000;

const now = () => performance.now(); // the server's clock: monotonic, sub-millisecond
const BOOT = crypto.randomBytes(4).toString('hex'); // changes every start, so phones know to re-sync

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};
const ROUTES = { '/': 'index.html', '/host': 'host.html' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; " +
    "style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

// A request is "local" when it comes from this laptop itself, not through a tunnel or proxy.
function isLocalRequest(req) {
  const a = req.socket.remoteAddress || '';
  const loopback = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  const proxied = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'cf-ray']
    .some((h) => h in req.headers);
  return loopback && !proxied;
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function createBuzzerServer(opts = {}) {
  const log = opts.log || (() => {});
  const statePath = opts.statePath || null;
  const conns = new Set();
  const info = { port: null, publicUrl: opts.publicUrl || null, tunnel: null };
  let pending = false;
  let lastLobby = '';
  let saveTimer = null;

  const game = new Game({
    now,
    settings: opts.settings,
    onChange: () => { scheduleBroadcast(); saveSoon(); },
  });

  // Bring back teams, scores and phones from the last run (e.g. after the laptop restarted).
  let hostKey = opts.hostKey || null;
  let restored = null;
  if (statePath && !opts.fresh) {
    const saved = readState(statePath);
    if (saved && saved.game && Date.now() - saved.savedAt < RESTORE_WITHIN_MS) {
      game.importState(saved.game);
      if (!hostKey && typeof saved.hostKey === 'string') hostKey = saved.hostKey;
      restored = { teams: game.teams.size, ageMs: Date.now() - saved.savedAt };
    }
  }
  if (!hostKey) hostKey = crypto.randomBytes(6).toString('base64url');

  // ------------------------------------------------------------------ HTTP

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); res.end(); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, SECURITY_HEADERS); res.end(); return; }
    if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
    if (url.pathname === '/qr.svg') { serveQr(url, res); return; }
    const rel = ROUTES[url.pathname] || url.pathname.replace(/^\/+/, '');
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { notFound(res); return; }
    fs.readFile(file, (err, data) => {
      if (err) { notFound(res); return; }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  });

  function notFound(res) {
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }

  function serveQr(url, res) {
    const text = url.searchParams.get('text') || '';
    if (!text || text.length > 500) { res.writeHead(400); res.end(); return; }
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
    res.end(qr.createSvgTag({ cellSize: 8, margin: 16, scalable: true }));
  }

  // ------------------------------------------------------------------ WebSockets

  // Compression off: it would add delay to tiny messages. ws turns Nagle off (TCP_NODELAY) itself.
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024, perMessageDeflate: false });

  wss.on('connection', (ws, req) => {
    const conn = {
      ws, role: null, deviceId: null, local: isLocalRequest(req),
      pingAt: null, rtts: [], windowStart: now(), count: 0,
    };
    conns.add(conn);
    send(conn, { t: 'hi', boot: BOOT, teams: game.teamNames() });
    ping(conn);
    ws.on('message', (data, isBinary) => onMessage(conn, data, isBinary));
    ws.on('pong', () => onPong(conn));
    ws.on('close', () => onClose(conn));
    ws.on('error', () => { /* 'close' follows */ });
  });

  function send(conn, msg) {
    if (conn.ws.readyState === 1) conn.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }

  function onMessage(conn, data, isBinary) {
    const recv = now(); // read the clock before anything else
    if (isBinary) return;
    if (recv - conn.windowStart > 1000) { conn.windowStart = recv; conn.count = 0; }
    if (++conn.count > 50) { if (conn.count > 300) conn.ws.terminate(); return; } // flood guard
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
    if (conn.deviceId) game.seen(conn.deviceId);
    switch (m.t) {
      case 'p': // clock-sync ping: answer at once with the time it arrived
        if (num(m.c) !== null) send(conn, { t: 'P', i: num(m.i), c: m.c, s: recv });
        return;
      case 'hello': onHello(conn, m); return;
      case 'buzz': onBuzz(conn, m, recv); return;
      case 'leave': onLeave(conn); return;
      case 'cmd': onCommand(conn, m); return;
      default:
    }
  }

  function onHello(conn, m) {
    if (m.role === 'host') {
      if (!conn.local && !safeEqual(m.key, hostKey)) {
        send(conn, { t: 'err', code: 'key', msg: 'Wrong host password.' });
        return;
      }
      detachDevice(conn);
      conn.role = 'host';
      send(conn, { t: 'welcome', role: 'host', boot: BOOT });
      send(conn, hostInfo());
      send(conn, { t: 'host', v: game.hostView() });
      return;
    }
    const d = m.device && typeof m.device === 'object' ? m.device : {};
    const r = game.join({ deviceId: d.id, secret: d.secret, teamName: m.team });
    if (r.error) { send(conn, { t: 'err', code: r.code, msg: r.error }); return; }
    // One live connection per phone: a newer tab replaces an older one.
    for (const other of conns) {
      if (other !== conn && other.deviceId === r.device.id) {
        other.deviceId = null;
        other.role = null;
        send(other, { t: 'bye', reason: 'elsewhere' });
        other.ws.close(4001, 'opened elsewhere');
      }
    }
    if (conn.deviceId && conn.deviceId !== r.device.id) detachDevice(conn);
    conn.role = 'team';
    conn.deviceId = r.device.id;
    for (const rtt of conn.rtts) game.recordRtt(conn.deviceId, rtt); // measured before hello
    game.setConnected(conn.deviceId, true);
    send(conn, {
      t: 'welcome', role: 'team', boot: BOOT,
      device: { id: r.device.id, secret: r.device.secret },
      team: { id: r.team.id, name: r.team.name },
    });
    send(conn, { t: 'team', v: game.teamView(conn.deviceId) });
    log(`+ ${r.team.name} joined (${game.deviceCount(r.team.id)} phone(s))`);
  }

  function detachDevice(conn) {
    if (!conn.deviceId) return;
    const id = conn.deviceId;
    conn.deviceId = null;
    if (![...conns].some((c) => c.deviceId === id)) game.setConnected(id, false);
  }

  function onBuzz(conn, m, recv) {
    if (conn.role !== 'team' || !conn.deviceId) return;
    const r = game.buzz(conn.deviceId, { at: num(m.at), ago: num(m.ago), unc: num(m.unc) }, recv);
    send(conn, { t: 'ack', s: r.s, pos: r.pos ?? null, lockMs: r.lockMs ?? null });
    if (r.s === 'ok') {
      const e = game.q.entries.find((x) => x.deviceId === conn.deviceId);
      if (e) log(`  Q${game.q.n} press: ${game.teamName(e.teamId)}  (network delay credited ${Math.round(e.comp)} ms, ${e.method})`);
    }
  }

  // The phone signs out but keeps its connection, so it can join another team straight away.
  function onLeave(conn) {
    if (conn.role !== 'team' || !conn.deviceId) return;
    const id = conn.deviceId;
    conn.deviceId = null;
    conn.role = null;
    game.leave(id);
    send(conn, { t: 'bye', reason: 'left', teams: game.teamNames() });
  }

  const COMMANDS = {
    next: () => game.nextQuestion(),
    correct: () => game.judge('correct'),
    wrong: () => game.judge('wrong'),
    pause: () => game.pause(),
    resume: () => game.resume(),
    lock: () => game.setLocked(true),
    unlock: () => game.setLocked(false),
    end: () => game.endQuestion(),
    undo: () => game.undo(),
    score: (m) => game.adjustScore(m.teamId, m.delta),
    resetScores: () => game.resetScores(),
    removeTeam: (m) => { kick(game.removeTeam(m.teamId).devices, 'removed'); return { ok: true }; },
    newGame: () => { kick(game.newGame().devices, 'newgame'); return { ok: true }; },
    settings: (m) => { game.updateSettings(m.settings); return { ok: true }; },
  };

  function onCommand(conn, m) {
    if (conn.role !== 'host') return;
    const fn = Object.prototype.hasOwnProperty.call(COMMANDS, m.cmd) ? COMMANDS[m.cmd] : null;
    if (!fn) return;
    const r = fn(m) || {};
    if (r.error) send(conn, { t: 'notice', msg: r.error });
    else if (m.cmd === 'next') log(`Question ${game.q.n} is open`);
    else if (m.cmd === 'correct' || m.cmd === 'wrong') log(`  marked ${m.cmd}`);
  }

  // Removed phones keep their connection and go back to the join screen.
  function kick(deviceIds, reason) {
    const ids = new Set(deviceIds);
    const teams = game.teamNames();
    for (const c of conns) {
      if (c.deviceId && ids.has(c.deviceId)) {
        c.deviceId = null;
        c.role = null;
        send(c, { t: 'bye', reason, teams });
      }
    }
  }

  // Server-side round trips (protocol-level ping/pong, answered by the phone's browser itself).
  // They bound how much network delay a phone may be credited with, and spot dead connections.
  function ping(conn) {
    conn.pingAt = now();
    try { conn.ws.ping(); } catch { /* closing */ }
  }

  function onPong(conn) {
    if (conn.pingAt === null) return;
    const rtt = now() - conn.pingAt;
    conn.pingAt = null;
    if (conn.deviceId) game.recordRtt(conn.deviceId, rtt);
    else {
      conn.rtts.push(rtt);
      if (conn.rtts.length > 15) conn.rtts.shift();
    }
  }

  function onClose(conn) {
    conns.delete(conn);
    detachDevice(conn);
  }

  const heartbeat = setInterval(() => {
    const t = now();
    for (const conn of conns) {
      if (conn.pingAt !== null) {
        if (t - conn.pingAt > DEAD_AFTER_MS) conn.ws.terminate();
      } else ping(conn);
    }
    if ([...conns].some((c) => c.role === 'host')) scheduleBroadcast(); // fresh ping times on the host screen
  }, PING_EVERY_MS);
  heartbeat.unref();

  // ------------------------------------------------------------------ broadcasting

  function scheduleBroadcast() {
    if (pending) return;
    pending = true;
    setImmediate(flush);
  }

  function flush() {
    pending = false;
    const hostMsg = JSON.stringify({ t: 'host', v: game.hostView() });
    const names = game.teamNames();
    const lobby = JSON.stringify({ t: 'lobby', teams: names });
    const lobbyChanged = lobby !== lastLobby;
    lastLobby = lobby;
    for (const conn of conns) {
      if (conn.role === 'host') send(conn, hostMsg);
      else if (conn.role === 'team') {
        const v = game.teamView(conn.deviceId);
        if (v) send(conn, { t: 'team', v });
      } else if (lobbyChanged) send(conn, lobby);
    }
  }

  function hostInfo() {
    return {
      t: 'info',
      port: info.port,
      lan: lanAddresses().map((a) => ({ label: a.label, address: a.address, url: `http://${a.address}:${info.port}/` })),
      publicUrl: info.publicUrl,
      tunnel: info.tunnel,
      hostKey,
    };
  }

  function sendInfoToHosts() {
    const msg = JSON.stringify(hostInfo());
    for (const c of conns) if (c.role === 'host') send(c, msg);
  }

  // ------------------------------------------------------------------ saving

  function saveSoon() {
    if (!statePath || saveTimer) return;
    saveTimer = setTimeout(saveNow, 1000);
    saveTimer.unref();
  }

  function saveNow() {
    saveTimer = null;
    if (!statePath) return;
    const body = JSON.stringify({ savedAt: Date.now(), hostKey, game: game.exportState() });
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.tmp`;
      fs.writeFileSync(tmp, body);
      try { fs.renameSync(tmp, statePath); } catch { fs.writeFileSync(statePath, body); }
    } catch (err) {
      log(`(could not save the game: ${err.message})`);
    }
  }

  // ------------------------------------------------------------------ lifecycle

  function listen(port, { tryNext = false } = {}) {
    return new Promise((resolve, reject) => {
      const attempt = (p, left) => {
        const onError = (err) => {
          server.off('listening', onListening);
          if (err.code === 'EADDRINUSE' && left > 0) attempt(p + 1, left - 1);
          else reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          info.port = server.address().port;
          resolve(info.port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(p);
      };
      attempt(port, tryNext ? 10 : 0);
    });
  }

  function close() {
    clearInterval(heartbeat);
    if (saveTimer) { clearTimeout(saveTimer); saveNow(); }
    for (const c of conns) c.ws.terminate();
    return new Promise((resolve) => wss.close(() => server.close(() => resolve())));
  }

  return {
    server, game, hostKey, restored, info, listen, close, saveNow,
    setPublicUrl(url) { info.publicUrl = url; sendInfoToHosts(); },
    setTunnel(status) { info.tunnel = status; sendInfoToHosts(); },
  };
}

// ------------------------------------------------------------------ command line

function parseArgs(argv) {
  const args = { open: false, tunnel: false, fresh: false, port: null };
  for (const a of argv) {
    if (a === '--open') args.open = true;
    else if (a === '--tunnel') args.tunnel = true;
    else if (a === '--fresh') args.fresh = true;
    else if (a.startsWith('--port=')) args.port = Number(a.slice(7)) || null;
  }
  return args;
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* no browser available; the URL is printed anyway */ }
}

async function main() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    console.error(`Quiz Buzzer needs Node.js 18 or newer (this is ${process.version}). Get it from https://nodejs.org`);
    process.exit(1);
  }
  const args = parseArgs(process.argv.slice(2));
  const envPort = Number(process.env.PORT) || null;
  const time = () => new Date().toLocaleTimeString();
  const srv = createBuzzerServer({
    statePath: STATE_FILE,
    fresh: args.fresh,
    hostKey: process.env.HOST_KEY || null,
    publicUrl: process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || null,
    log: (line) => console.log(`[${time()}] ${line}`),
  });

  let port;
  try {
    port = await srv.listen(args.port || envPort || 3000, { tryNext: !args.port && !envPort });
  } catch (err) {
    console.error(`Could not start the server: ${err.message}`);
    process.exit(1);
  }

  const lan = lanAddresses().filter((a) => !/virtual/.test(a.label));
  const lines = [
    '',
    '  QUIZ BUZZER is running',
    '',
    `  Host screen (this laptop):   http://localhost:${port}/host`,
  ];
  if (lan.length) {
    lines.push(`  Phones join at:              http://${lan[0].address}:${port}   (${lan[0].label}; phones on the same Wi-Fi)`);
    for (const a of lan.slice(1)) lines.push(`                               http://${a.address}:${port}   (${a.label})`);
    lines.push(`  Another host laptop:         http://${lan[0].address}:${port}/host#key=${srv.hostKey}`);
  }
  lines.push(`  Host password:               ${srv.hostKey}`);
  if (srv.restored) {
    const mins = Math.round(srv.restored.ageMs / 60000);
    lines.push('', `  Restored ${srv.restored.teams} team(s) and their scores from ${mins} min ago.`,
      '  (Start with --fresh, or use "New game" on the host screen, to start from scratch.)');
  }
  lines.push('', '  The host screen shows a QR code for the phones. Press Ctrl+C to stop.', '');
  console.log(lines.join('\n'));

  if (args.open && !process.env.BUZZER_NO_OPEN) openBrowser(`http://localhost:${port}/host`);

  if (args.tunnel) {
    startTunnel(port, {
      baseDir: __dirname,
      log: (line) => console.log(line),
      onStatus: (s) => {
        srv.setTunnel(s);
        if (s.url) srv.setPublicUrl(s.url);
        if (s.state === 'up') console.log(`[${time()}] Internet link ready: ${s.url}  (phones can use mobile data)`);
        if (s.state === 'down' || s.state === 'error') console.log(`[${time()}] Internet link stopped: ${s.message || ''}`);
      },
    });
  }

  const shutdown = () => {
    srv.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) main();

module.exports = { createBuzzerServer };
