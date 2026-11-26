'use strict';
/*
 * Optional "internet mode": runs a free Cloudflare quick tunnel (no account needed) so phones
 * can join over mobile data or any Wi-Fi, even when they can't reach the laptop directly
 * (for example on college Wi-Fi that isolates devices from each other).
 * Needs the cloudflared program: `winget install --id Cloudflare.cloudflared`.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// Quick-tunnel hostnames look like https://word-word-word.trycloudflare.com (never api.*).
const URL_PATTERN = /https:\/\/(?!api\.)[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/i;

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// Looks in this folder, on the PATH, and where installers usually put it.
function findCloudflared(baseDir, env = process.env, platform = process.platform) {
  const exe = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const candidates = [];
  if (env.CLOUDFLARED) candidates.push(env.CLOUDFLARED);
  candidates.push(path.join(baseDir, exe));
  for (const dir of (env.PATH || env.Path || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir.replace(/^"|"$/g, ''), exe));
  }
  if (platform === 'win32') {
    for (const root of [env['ProgramFiles(x86)'], env.ProgramFiles]) {
      if (root) candidates.push(path.join(root, 'cloudflared', exe));
    }
    if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', exe));
  } else if (platform === 'darwin' || platform === 'linux') {
    candidates.push('/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared');
  }
  return candidates.find(isFile) || null;
}

const INSTALL_HELP = [
  'Internet mode needs the free "cloudflared" program, which was not found.',
  '  Windows:  winget install --id Cloudflare.cloudflared   (then run this again)',
  '  macOS:    brew install cloudflared',
  '  Or download it from https://github.com/cloudflare/cloudflared/releases and put',
  '  cloudflared(.exe) in this folder.',
].join('\n');

// onStatus receives { state: 'missing' | 'starting' | 'up' | 'down' | 'error', url?, message? }.
function startTunnel(port, { baseDir, onStatus = () => {}, log = console.log } = {}) {
  const bin = findCloudflared(baseDir || process.cwd());
  if (!bin) {
    log(INSTALL_HELP);
    onStatus({ state: 'missing' });
    return null;
  }
  onStatus({ state: 'starting' });
  const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let url = null;
  let up = false;
  let tail = '';
  const onData = (chunk) => {
    tail = (tail + chunk.toString()).slice(-6000);
    if (!url) {
      const m = tail.match(URL_PATTERN);
      if (m) {
        url = m[0];
        onStatus({ state: 'starting', url });
      }
    }
    if (url && !up && /Registered tunnel connection/i.test(tail)) {
      up = true;
      onStatus({ state: 'up', url });
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (err) => onStatus({ state: 'error', message: err.message }));
  child.on('exit', (code) => onStatus({ state: 'down', url, message: `cloudflared exited (${code})` }));
  const stop = () => { try { child.kill(); } catch { /* already gone */ } };
  process.once('exit', stop);
  return { child, stop };
}

module.exports = { startTunnel, findCloudflared, URL_PATTERN };
