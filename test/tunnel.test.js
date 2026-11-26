'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { URL_PATTERN, findCloudflared } = require('../src/tunnel');

test('picks the quick-tunnel link out of cloudflared output, not the API address', () => {
  const log = [
    '2026-11-27T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...',
    '2026-11-27T10:00:01Z ERR failed to reach https://api.trycloudflare.com/tunnel, retrying',
    '2026-11-27T10:00:02Z INF |  https://seasonal-deck-organisms-sf.trycloudflare.com                  |',
  ].join('\n');
  assert.equal(log.match(URL_PATTERN)[0], 'https://seasonal-deck-organisms-sf.trycloudflare.com');
});

test('finds cloudflared on the PATH, and reports none when it is missing', (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzer-empty-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzer-bin-'));
  t.after(() => { fs.rmSync(empty, { recursive: true, force: true }); fs.rmSync(bin, { recursive: true, force: true }); });
  // 'other' = a platform with no usual install folders, so only this folder and PATH are searched.
  assert.equal(findCloudflared(empty, { PATH: empty }, 'other'), null);
  fs.writeFileSync(path.join(bin, 'cloudflared'), '');
  const found = findCloudflared(empty, { PATH: [empty, bin].join(path.delimiter) }, 'other');
  assert.equal(found, path.join(bin, 'cloudflared'));
});
