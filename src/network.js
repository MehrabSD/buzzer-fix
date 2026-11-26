'use strict';
// Works out which of this laptop's IP addresses the phones should use to reach it.
const os = require('os');

// Adapters that phones can't reach: virtual machines, containers, VPNs, Bluetooth...
const VIRTUAL = /vEthernet|Hyper-V|VirtualBox|VMware|WSL|Docker|vboxnet|virbr|veth|^br-|utun|^tun|^tap|Tailscale|ZeroTier|Hamachi|Loopback|Bluetooth|isatap|Teredo|npcap/i;
const WINDOWS_HOTSPOT = '192.168.137.1'; // the address Windows gives itself when it hosts a Mobile hotspot

function isPrivate(ip) {
  return /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function label(name, address) {
  if (address === WINDOWS_HOTSPOT) return 'Mobile hotspot (this laptop)';
  if (VIRTUAL.test(name)) return `${name} (virtual)`;
  return name;
}

function score(name, address) {
  let s = 0;
  if (VIRTUAL.test(name)) s -= 50;
  if (address.startsWith('169.254.')) s -= 100;      // no real network behind it
  if (address === WINDOWS_HOTSPOT) s += 30;          // a hotspot the laptop is hosting, most likely for the phones
  if (/wi-?fi|wlan|wireless|^wl/i.test(name)) s += 20;
  if (/^en\d$/.test(name)) s += 15;                  // macOS (en0 is usually Wi-Fi)
  if (/ethernet|^eth|^enp|^eno/i.test(name)) s += 10;
  if (isPrivate(address)) s += 5;
  return s;
}

// IPv4 addresses of this machine, the best guess for "same Wi-Fi as the phones" first.
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.internal || !(a.family === 'IPv4' || a.family === 4)) continue;
      out.push({ name, label: label(name, a.address), address: a.address, score: score(name, a.address) });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}

module.exports = { lanAddresses };
