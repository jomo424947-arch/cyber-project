/**
 * Electron LAN Network Manager, Auto-Discovery (UDP Broadcast), Hardware Machine ID,
 * and Automatic Mirror Backup for secondary Client PCs.
 *
 * Uses only Node.js built-ins (dgram, http, fs, path, os, crypto, child_process)
 * for zero external dependencies and minimal binary size.
 */

const dgram = require('dgram');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');

const DISCOVERY_PORT = 41234;
const DISCOVERY_SERVICE = 'ccms-lan-v1';
const BROADCAST_INTERVAL_MS = 2500;
const HOST_STALE_MS = 12000;
const MAX_MIRROR_BACKUPS = 5;
const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';

let _cachedHardwareId = null;

/** Detects whether this packaged build is the dedicated air-gapped Offline LAN Edition. */
function detectOfflineEdition(electronDir) {
  if (process.env.OFFLINE_EDITION === 'true') return true;
  try {
    const editionPath = path.join(electronDir, 'edition.json');
    if (fs.existsSync(editionPath)) {
      const parsed = JSON.parse(fs.readFileSync(editionPath, 'utf8'));
      return Boolean(parsed && parsed.offlineEdition);
    }
  } catch {
    // ignore
  }
  return false;
}

function normalizeMachineId(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/^CCMS[-_]?/, '')
    .replace(/[^A-F0-9]/g, '');
}

function formatMachineId(hex16) {
  const clean = normalizeMachineId(hex16).slice(0, 16).padEnd(16, '0');
  return `CCMS-${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}`;
}

/** Reads Windows HKLM MachineGuid so offline licenses cannot be cloned by copying %APPDATA%. */
function readWindowsMachineGuid() {
  if (process.platform !== 'win32') return null;
  try {
    const output = execSync(
      'reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
      { encoding: 'utf8', timeout: 2500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const match = output.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
    if (match && match[1] && match[1].trim().length >= 8) {
      return match[1].trim();
    }
  } catch {
    // fallback below
  }
  return null;
}

/** Deterministic hardware-bound Machine ID matching server/src/lib/machine-id.ts exactly. */
function getHardwareMachineId() {
  if (process.env.CCMS_MACHINE_ID && process.env.CCMS_MACHINE_ID.trim()) {
    return formatMachineId(process.env.CCMS_MACHINE_ID);
  }
  if (_cachedHardwareId) return _cachedHardwareId;

  const winGuid = readWindowsMachineGuid();
  let seed;
  if (winGuid) {
    seed = `ccms:win-guid:${winGuid}:${os.arch()}`;
  } else {
    const ifaces = os.networkInterfaces();
    const macs = [];
    for (const entries of Object.values(ifaces)) {
      for (const e of entries || []) {
        if (!e.internal && e.mac && e.mac !== '00:00:00:00:00:00') {
          macs.push(e.mac.toLowerCase());
        }
      }
    }
    macs.sort();
    seed = `ccms:host:${os.hostname()}:${os.platform()}:${os.arch()}:${macs[0] || 'nomac'}`;
  }

  const hashHex = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16).toUpperCase();
  _cachedHardwareId = formatMachineId(hashHex);
  return _cachedHardwareId;
}

/** Collects local IPv4 addresses + their subnet broadcast addresses, prioritizing real LAN NICs. */
function getLanInterfaces() {
  const ifaces = os.networkInterfaces();
  const results = [];

  for (const [name, entries] of Object.entries(ifaces)) {
    const lowerName = name.toLowerCase();
    const isVirtual = /vethernet|vmware|virtualbox|vbox|docker|wsl|tailscale|zerotier|hamachi|loopback|bluetooth/i.test(
      lowerName
    );
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const ip = entry.address;
      if (ip.startsWith('169.254.')) continue;

      let priority = 50;
      if (ip.startsWith('192.168.')) priority = 1;
      else if (ip.startsWith('10.')) priority = 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) priority = 3;
      if (isVirtual) priority += 100;

      // Compute subnet broadcast address (ip | ~netmask)
      let broadcast = '255.255.255.255';
      try {
        const ipParts = ip.split('.').map(Number);
        const maskParts = (entry.netmask || '255.255.255.0').split('.').map(Number);
        if (ipParts.length === 4 && maskParts.length === 4) {
          broadcast = ipParts.map((p, idx) => (p | (~maskParts[idx] & 255))).join('.');
        }
      } catch {
        // default global broadcast
      }

      results.push({ name, ip, broadcast, priority, isVirtual });
    }
  }

  results.sort((a, b) => a.priority - b.priority);
  return results;
}

function getDefaultNetworkConfig(isOfflineEdition) {
  return {
    mode: 'host', // 'host' | 'client'
    lanEnabled: Boolean(isOfflineEdition),
    cloudSyncEnabled: !isOfflineEdition,
    port: 5000,
    hostUrl: '',
    hostMachineId: '',
    hostName: '',
    setupCompleted: !isOfflineEdition, // Only prompt Host/Client setup on first launch of Offline Edition
    mirrorBackupEnabled: true,
    lastMirrorAt: null,
    lastMirrorFile: null,
  };
}

function getConfigPath(userDataDir) {
  return path.join(userDataDir, 'network-config.json');
}

function loadNetworkConfig(userDataDir, isOfflineEdition) {
  const defaults = getDefaultNetworkConfig(isOfflineEdition);
  // Standard Cloud Edition always runs in default Host + Cloud Sync mode so stale
  // Offline LAN config files on the same machine can never disable cloud sync or force LAN.
  if (!isOfflineEdition) {
    return defaults;
  }
  const cfgPath = getConfigPath(userDataDir);
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const merged = { ...defaults, ...parsed };
      // In dedicated Offline Edition, cloud sync is always locked OFF
      merged.cloudSyncEnabled = false;
      return merged;
    }
  } catch {
    // fallback to defaults
  }
  return defaults;
}

function saveNetworkConfig(userDataDir, isOfflineEdition, patch) {
  const current = loadNetworkConfig(userDataDir, isOfflineEdition);
  const next = { ...current, ...patch };
  if (isOfflineEdition) {
    next.cloudSyncEnabled = false;
  }
  if (next.hostUrl && typeof next.hostUrl === 'string') {
    next.hostUrl = next.hostUrl.trim().replace(/\/+$/, '');
  }
  const cfgPath = getConfigPath(userDataDir);
  const tmpPath = `${cfgPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmpPath, cfgPath);
  return next;
}

function getEffectiveServerUrl(config) {
  if (config.mode === 'client' && config.hostUrl) {
    return config.hostUrl.trim().replace(/\/+$/, '');
  }
  const port = Number(config.port) || 5000;
  return `http://localhost:${port}`;
}

/** Probes a candidate LAN Host URL via HTTP GET /api/network/ping. */
function probeHostUrl(rawUrl, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const cleanUrl = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(cleanUrl)) {
      resolve({ ok: false, error: 'Invalid URL (must start with http://)' });
      return;
    }

    try {
      const target = `${cleanUrl}/api/network/ping`;
      const req = http.get(target, (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            const data = JSON.parse(raw);
            if (res.statusCode === 200 && data && data.ok && data.service === 'ccms-lan') {
              resolve({ ok: true, url: cleanUrl, ...data });
            } else {
              resolve({ ok: false, error: `Unexpected server response (${res.statusCode})` });
            }
          } catch {
            resolve({ ok: false, error: 'Invalid response from host' });
          }
        });
      });

      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.setTimeout(timeoutMs, () => {
        req.destroy();
        resolve({ ok: false, error: 'Connection timed out' });
      });
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

// ─── UDP Broadcast (Host) & Listener (Client) ─────────────────────────────────

let _broadcastSocket = null;
let _broadcastTimer = null;
let _listenerSocket = null;
const _discoveredHosts = new Map(); // machineId -> { machineId, hostname, ips, url, port, offlineEdition, lastSeen }

function startHostBroadcaster({ port = 5000, isOfflineEdition = false, log = console.log } = {}) {
  stopHostBroadcaster();
  const machineId = getHardwareMachineId();
  const hostname = os.hostname();

  try {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (err) => {
      log(`[LAN Discovery] Broadcaster socket error: ${err.message}`);
    });
    sock.bind(() => {
      try {
        sock.setBroadcast(true);
      } catch {
        // ignore
      }

      const sendBeacon = () => {
        const ifaces = getLanInterfaces();
        const ips = Array.from(new Set(ifaces.map((i) => i.ip)));
        if (ips.length === 0) return;

        const payload = Buffer.from(
          JSON.stringify({
            service: DISCOVERY_SERVICE,
            machineId,
            hostname,
            ips,
            port,
            offlineEdition: Boolean(isOfflineEdition),
            ts: Date.now(),
          })
        );

        const targets = new Set(['255.255.255.255']);
        for (const iface of ifaces) {
          if (iface.broadcast) targets.add(iface.broadcast);
        }

        for (const target of targets) {
          try {
            sock.send(payload, 0, payload.length, DISCOVERY_PORT, target);
          } catch {
            // ignore unreachable virtual adapter broadcast
          }
        }
      };

      sendBeacon();
      _broadcastTimer = setInterval(sendBeacon, BROADCAST_INTERVAL_MS);
      _broadcastTimer.unref?.();
      log(`[LAN Discovery] Host broadcaster active on UDP:${DISCOVERY_PORT} (Host: ${hostname}, Machine: ${machineId})`);
    });
    _broadcastSocket = sock;
  } catch (err) {
    log(`[LAN Discovery] Failed to start broadcaster: ${err.message}`);
  }
}

function stopHostBroadcaster() {
  if (_broadcastTimer) {
    clearInterval(_broadcastTimer);
    _broadcastTimer = null;
  }
  if (_broadcastSocket) {
    try {
      _broadcastSocket.close();
    } catch {
      // ignore
    }
    _broadcastSocket = null;
  }
}

function startClientDiscovery({ onHostBeacon, log = console.log } = {}) {
  if (_listenerSocket) return;
  try {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (err) => {
      log(`[LAN Discovery] Listener error: ${err.message}`);
    });
    sock.on('message', (msg, rinfo) => {
      try {
        const data = JSON.parse(msg.toString('utf8'));
        if (!data || data.service !== DISCOVERY_SERVICE || !data.machineId) return;

        const port = Number(data.port) || 5000;
        const senderIp = rinfo && rinfo.address && !rinfo.address.startsWith('127.') ? rinfo.address : null;
        const ips = Array.from(new Set([senderIp, ...(Array.isArray(data.ips) ? data.ips : [])].filter(Boolean)));
        if (ips.length === 0) return;

        const hostRecord = {
          machineId: formatMachineId(data.machineId),
          hostname: String(data.hostname || ips[0]),
          ips,
          port,
          url: `http://${ips[0]}:${port}`,
          offlineEdition: Boolean(data.offlineEdition),
          lastSeen: Date.now(),
        };

        _discoveredHosts.set(hostRecord.machineId, hostRecord);
        if (typeof onHostBeacon === 'function') {
          onHostBeacon(hostRecord);
        }
      } catch {
        // ignore malformed packets
      }
    });

    sock.bind(DISCOVERY_PORT, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // ignore
      }
      log(`[LAN Discovery] Client listener active on UDP:${DISCOVERY_PORT}`);
    });
    _listenerSocket = sock;
  } catch (err) {
    log(`[LAN Discovery] Failed to start listener: ${err.message}`);
  }
}

function stopClientDiscovery() {
  if (_listenerSocket) {
    try {
      _listenerSocket.close();
    } catch {
      // ignore
    }
    _listenerSocket = null;
  }
}

function getDiscoveredHosts() {
  const now = Date.now();
  const active = [];
  for (const [id, host] of _discoveredHosts.entries()) {
    if (now - host.lastSeen <= HOST_STALE_MS) {
      active.push(host);
    } else {
      _discoveredHosts.delete(id);
    }
  }
  return active.sort((a, b) => b.lastSeen - a.lastSeen);
}

// ─── Auto LAN Mirror Backup (Secondary PCs) ───────────────────────────────────

function getMirrorBackupsDir(userDataDir) {
  const dir = path.join(userDataDir, 'mirror-backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function listMirrorBackups(userDataDir) {
  try {
    const dir = getMirrorBackupsDir(userDataDir);
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.db'))
      .map((filename) => {
        const st = fs.statSync(path.join(dir, filename));
        return {
          filename,
          fullPath: path.join(dir, filename),
          sizeBytes: st.size,
          modifiedAt: st.mtime.toISOString(),
        };
      })
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  } catch {
    return [];
  }
}

/** Downloads an authenticated SQLite backup snapshot from the Host PC and rotates last 5 mirrors. */
function pullMirrorBackupFromHost(hostUrl, authToken, userDataDir) {
  return new Promise((resolve) => {
    const cleanUrl = String(hostUrl || '').trim().replace(/\/+$/, '');
    if (!cleanUrl || !authToken) {
      resolve({ ok: false, error: 'Missing host URL or admin auth token' });
      return;
    }

    try {
      const target = `${cleanUrl}/api/network/backup`;
      const req = http.get(
        target,
        {
          headers: {
            Authorization: `Bearer ${authToken}`,
          },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            resolve({ ok: false, statusCode: res.statusCode, error: `Backup HTTP ${res.statusCode}` });
            return;
          }

          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            try {
              const buffer = Buffer.concat(chunks);
              if (buffer.length < 100 || buffer.subarray(0, 16).toString('utf8') !== SQLITE_HEADER_MAGIC) {
                resolve({ ok: false, error: 'Invalid SQLite backup received from host' });
                return;
              }

              const dir = getMirrorBackupsDir(userDataDir);
              const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
              const filename = `ccms-mirror-${stamp}.db`;
              const targetPath = path.join(dir, filename);
              const tmpPath = `${targetPath}.tmp`;
              fs.writeFileSync(tmpPath, buffer);
              fs.renameSync(tmpPath, targetPath);

              // Prune older mirrors beyond MAX_MIRROR_BACKUPS
              const all = listMirrorBackups(userDataDir);
              for (const stale of all.slice(MAX_MIRROR_BACKUPS)) {
                try {
                  fs.unlinkSync(stale.fullPath);
                } catch {
                  // ignore
                }
              }

              resolve({
                ok: true,
                filename,
                sizeBytes: buffer.length,
                savedAt: new Date().toISOString(),
              });
            } catch (writeErr) {
              resolve({ ok: false, error: writeErr.message });
            }
          });
        }
      );

      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.setTimeout(20000, () => {
        req.destroy();
        resolve({ ok: false, error: 'Mirror backup timed out' });
      });
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

/**
 * Disaster recovery: copies the newest local mirror backup into the active Host DB path
 * and switches this machine into Host LAN mode.
 */
function promoteMirrorToHost(userDataDir, targetDbDir, isOfflineEdition) {
  const mirrors = listMirrorBackups(userDataDir);
  if (mirrors.length === 0) {
    return { ok: false, error: 'لا توجد نسخة احتياطية محفوظة على هذا الجهاز للترقية.' };
  }

  const latest = mirrors[0];
  const buf = fs.readFileSync(latest.fullPath);
  if (buf.length < 100 || buf.subarray(0, 16).toString('utf8') !== SQLITE_HEADER_MAGIC) {
    return { ok: false, error: 'النسخة الاحتياطية غير صالحة.' };
  }

  if (!fs.existsSync(targetDbDir)) {
    fs.mkdirSync(targetDbDir, { recursive: true });
  }

  const destDb = path.join(targetDbDir, 'ccms.db');
  if (fs.existsSync(destDb)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    try {
      fs.copyFileSync(destDb, path.join(targetDbDir, `ccms-before-promote-${stamp}.db`));
    } catch {
      // non-fatal
    }
  }

  const tmpDest = `${destDb}.promote.tmp`;
  fs.writeFileSync(tmpDest, buf);
  fs.renameSync(tmpDest, destDb);

  const nextCfg = saveNetworkConfig(userDataDir, isOfflineEdition, {
    mode: 'host',
    lanEnabled: true,
    hostUrl: '',
    setupCompleted: true,
  });

  return { ok: true, restoredFrom: latest.filename, config: nextCfg };
}

module.exports = {
  DISCOVERY_PORT,
  detectOfflineEdition,
  getHardwareMachineId,
  normalizeMachineId,
  formatMachineId,
  getLanInterfaces,
  loadNetworkConfig,
  saveNetworkConfig,
  getEffectiveServerUrl,
  probeHostUrl,
  startHostBroadcaster,
  stopHostBroadcaster,
  startClientDiscovery,
  stopClientDiscovery,
  getDiscoveredHosts,
  getMirrorBackupsDir,
  listMirrorBackups,
  pullMirrorBackupFromHost,
  promoteMirrorToHost,
};
