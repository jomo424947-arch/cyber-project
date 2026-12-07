const { app, BrowserWindow, ipcMain, dialog, shell, utilityProcess } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const url = require('url');
const crypto = require('crypto');
const os = require('os');
const netMgr = require('./network-manager.cjs');

const isOfflineEdition = netMgr.detectOfflineEdition(__dirname);

// Optional isolated profile flag for testing Host + Client simultaneously on one PC:
// e.g. `electron . --profile=client-test`
const profileArg = process.argv.find((a) => a.startsWith('--profile='));
const customProfile = profileArg ? profileArg.split('=')[1].replace(/[^a-zA-Z0-9_-]/g, '') : '';
if (customProfile) {
  app.setPath('userData', path.join(app.getPath('appData'), `ccms-profile-${customProfile}`));
} else if (isOfflineEdition) {
  // Isolate Offline LAN Edition completely from Standard Edition (%APPDATA%/ccms-client)
  // so network-config.json, logs, secrets, and single-instance lock never collide.
  app.setName('ccms-offline-lan');
  app.setPath('userData', path.join(app.getPath('appData'), 'ccms-offline-lan'));
}

// Single instance lock (skipped only when an explicit --profile QA flag is provided)
if (!customProfile) {
  const gotTheLock = app.requestSingleInstanceLock();
  if (!gotTheLock) {
    app.quit();
    process.exit(0);
  }
}

let mainWindow = null;
let embeddedServerLoaded = false;
let serverProcess = null;
let serverReady = false;
let isQuitting = false;
const logPath = path.join(app.getPath('userData'), 'ccms-error.log');

const origConsoleLog = console.log;
const origConsoleWarn = console.warn;
const origConsoleErr = console.error;
let _isLogging = false;

const MAX_LOG_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB log rotation threshold
let _logBuffer = [];
let _logFlushTimer = null;
let _logWriteCount = 0;

function flushLogsSync() {
  if (_logFlushTimer) {
    clearTimeout(_logFlushTimer);
    _logFlushTimer = null;
  }
  if (_logBuffer.length === 0) return;
  const chunk = _logBuffer.join('');
  _logBuffer = [];
  try {
    fs.appendFileSync(logPath, chunk);
  } catch {
    // ignore
  }
}

function flushLogsAsync() {
  _logFlushTimer = null;
  if (_logBuffer.length === 0) return;
  const chunk = _logBuffer.join('');
  _logBuffer = [];
  _logWriteCount++;

  const shouldCheckRotate = _logWriteCount % 50 === 0;
  const writeChunk = () => {
    fs.promises.appendFile(logPath, chunk).catch(() => {});
  };

  if (shouldCheckRotate) {
    fs.promises.stat(logPath)
      .then((st) => {
        if (st.size >= MAX_LOG_SIZE_BYTES) {
          const rotated = `${logPath}.old`;
          return fs.promises.unlink(rotated).catch(() => {}).then(() => fs.promises.rename(logPath, rotated)).catch(() => {});
        }
      })
      .catch(() => {})
      .finally(writeChunk);
  } else {
    writeChunk();
  }
}

function appendLogSafe(line) {
  try {
    _logBuffer.push(line);
    if (_logBuffer.length >= 40) {
      if (_logFlushTimer) {
        clearTimeout(_logFlushTimer);
        _logFlushTimer = null;
      }
      flushLogsAsync();
    } else if (!_logFlushTimer) {
      _logFlushTimer = setTimeout(flushLogsAsync, 500);
    }
  } catch {
    // ignore
  }
}

function logError(message, err) {
  const errMsg = `${new Date().toISOString()} - ${message}: ${err?.stack || err || ''}\n`;
  appendLogSafe(errMsg);
  origConsoleErr.call(console, message, err || '');
}

process.on('uncaughtException', (err) => {
  logError('Uncaught Exception in Main Process', err);
  flushLogsSync();
});
process.on('unhandledRejection', (reason) => {
  logError('Unhandled Rejection in Main Process', reason);
});

function formatLogArg(a) {
  if (a === null || a === undefined) return String(a);
  if (a instanceof Error || (typeof a === 'object' && ('message' in a || 'stack' in a))) {
    return a.stack || a.message || String(a);
  }
  if (typeof a === 'object') {
    try {
      return JSON.stringify(a);
    } catch {
      return String(a);
    }
  }
  return String(a);
}

console.log = function (...args) {
  origConsoleLog.apply(console, args);
  if (_isLogging) return;
  _isLogging = true;
  try {
    const text = args.map(formatLogArg).join(' ');
    appendLogSafe(`${new Date().toISOString()} - [Server Log] ${text}\n`);
  } catch (e) {} finally {
    _isLogging = false;
  }
};

console.warn = function (...args) {
  origConsoleWarn.apply(console, args);
  if (_isLogging) return;
  _isLogging = true;
  try {
    const text = args.map(formatLogArg).join(' ');
    appendLogSafe(`${new Date().toISOString()} - [Server Warn] ${text}\n`);
  } catch (e) {} finally {
    _isLogging = false;
  }
};

console.error = function (...args) {
  origConsoleErr.apply(console, args);
  if (_isLogging) return;
  _isLogging = true;
  try {
    const text = args.map(formatLogArg).join(' ');
    appendLogSafe(`${new Date().toISOString()} - [Server Error] ${text}\n`);
  } catch (e) {} finally {
    _isLogging = false;
  }
};

/** Resolve the SQLite DB directory. Standard Edition preserves legacy %APPDATA%/ccms for existing customers. */
function getDbDir() {
  if (isOfflineEdition || customProfile) {
    const dir = path.join(app.getPath('userData'), 'data');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  return path.join(app.getPath('appData'), 'ccms');
}

/** Generate or load a unique per-machine JWT secret stored in userData. */
function getOrCreateLocalJwtSecret() {
  const secretPath = path.join(app.getPath('userData'), 'local-jwt.secret');
  try {
    if (fs.existsSync(secretPath)) {
      const existing = fs.readFileSync(secretPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    const generated = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(secretPath, generated, { mode: 0o600 });
    return generated;
  } catch (err) {
    logError('Failed to persist local JWT secret, falling back to ephemeral secret', err);
    return crypto.randomBytes(48).toString('hex');
  }
}

/** Hardware-bound Machine ID (Windows HKLM MachineGuid hashed via SHA-256). */
function getOrCreateMachineId() {
  return netMgr.getHardwareMachineId();
}

function getNetworkConfig() {
  return netMgr.loadNetworkConfig(app.getPath('userData'), isOfflineEdition);
}

// Track auto-follow IP reconnection throttle so we don't spam probes
let _lastAutoFollowProbeAt = 0;

/**
 * Start the embedded Express server in Host mode (skipped completely in Client mode).
 * Runs in an isolated Electron utilityProcess when available so SQLite WASM exports,
 * sync cycles, and HTTP work NEVER block the Main/UI thread.
 */
function startServer() {
  const netCfg = getNetworkConfig();

  // Start UDP listener in Offline LAN Edition so Client auto-follow & Host/Client setup discover LAN hosts
  if (isOfflineEdition) {
    netMgr.startClientDiscovery({
      log: (msg) => logError(msg, ''),
      onHostBeacon: async (hostRecord) => {
        const cfg = getNetworkConfig();
        if (cfg.mode !== 'client' || !cfg.hostMachineId) return;
        if (netMgr.normalizeMachineId(hostRecord.machineId) !== netMgr.normalizeMachineId(cfg.hostMachineId)) {
          return;
        }

        // If router assigned a new IP to the same Host PC, automatically verify and switch!
        if (hostRecord.url && hostRecord.url !== cfg.hostUrl && Date.now() - _lastAutoFollowProbeAt > 5000) {
          _lastAutoFollowProbeAt = Date.now();
          const probe = await netMgr.probeHostUrl(hostRecord.url, 2500);
          if (probe.ok && netMgr.normalizeMachineId(probe.machineId) === netMgr.normalizeMachineId(cfg.hostMachineId)) {
            logError(`🔄 Host IP changed automatically: ${cfg.hostUrl} -> ${hostRecord.url}`, '');
            netMgr.saveNetworkConfig(app.getPath('userData'), isOfflineEdition, {
              hostUrl: hostRecord.url,
              hostName: hostRecord.hostname,
            });
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('lan-host-reconnected', {
                url: hostRecord.url,
                hostname: hostRecord.hostname,
                machineId: hostRecord.machineId,
              });
            }
          }
        }
      },
    });
  }

  if (netCfg.mode === 'client') {
    logError(`ℹ Running in LAN Client Mode -> target host: ${netCfg.hostUrl || '(discovering...)'}. Embedded server disabled.`, '');
    return;
  }

  try {
    const serverPath = path.join(__dirname, 'server', 'index.js');
    const port = String(Number(netCfg.port) || 5000);
    if (!fs.existsSync(serverPath)) {
      logError('ℹ Embedded server entry point not found (dev mode or separate server process): ' + serverPath, '');
      // In dev mode, still broadcast LAN presence when lanEnabled is true so developers can test discovery
      if (netCfg.lanEnabled) {
        netMgr.startHostBroadcaster({
          port: Number(port),
          isOfflineEdition,
          log: (msg) => logError(msg, ''),
        });
      }
      return;
    }

    const localJwtSecret = process.env.JWT_SECRET || getOrCreateLocalJwtSecret();
    const serverEnv = {
      ...process.env,
      PORT: port,
      HOST: netCfg.lanEnabled ? '0.0.0.0' : '127.0.0.1',
      NODE_ENV: 'production',
      OFFLINE_MODE: 'true',
      OFFLINE_EDITION: isOfflineEdition ? 'true' : 'false',
      CLOUD_SYNC_DISABLED: (!netCfg.cloudSyncEnabled || isOfflineEdition) ? 'true' : 'false',
      CCMS_MACHINE_ID: getOrCreateMachineId(),
      JWT_SECRET: localJwtSecret,
      APPDATA: app.getPath('appData'),
    };
    if (isOfflineEdition || customProfile) {
      serverEnv.CCMS_DB_DIR = getDbDir();
    }

    const startLanBroadcasterIfEnabled = () => {
      if (netCfg.lanEnabled) {
        netMgr.startHostBroadcaster({
          port: Number(port),
          isOfflineEdition,
          log: (msg) => logError(msg, ''),
        });
      }
    };

    if (utilityProcess && typeof utilityProcess.fork === 'function') {
      try {
        logError(`🚀 Starting isolated Express server via Electron utilityProcess (${netCfg.lanEnabled ? 'LAN 0.0.0.0' : 'Local 127.0.0.1'}:${port})...`, '');
        const child = utilityProcess.fork(serverPath, [], {
          env: serverEnv,
          cwd: app.getPath('userData'),
          stdio: 'pipe',
          serviceName: 'CCMS Local API',
        });
        serverProcess = child;

        child.on('message', (msg) => {
          if (msg && msg.type === 'server-ready') {
            serverReady = true;
            logError(`✓ Isolated API server ready on port ${msg.port || port}.`, '');
          }
        });

        if (child.stdout) {
          child.stdout.on('data', (chunk) => {
            const text = chunk.toString('utf8').trim();
            if (text) appendLogSafe(`${new Date().toISOString()} - [Server] ${text}\n`);
          });
        }
        if (child.stderr) {
          child.stderr.on('data', (chunk) => {
            const text = chunk.toString('utf8').trim();
            if (text) appendLogSafe(`${new Date().toISOString()} - [Server Err] ${text}\n`);
          });
        }

        child.on('exit', (code) => {
          if (serverProcess === child) serverProcess = null;
          serverReady = false;
          if (!isQuitting && code !== 0) {
            logError(`⚠ Isolated API server exited unexpectedly (code=${code}).`, '');
          }
        });

        startLanBroadcasterIfEnabled();
        logError('✓ Isolated server utilityProcess spawned.', '');
        return;
      } catch (forkErr) {
        logError('⚠ utilityProcess.fork failed, falling back to in-process server', forkErr);
      }
    }

    // Safe fallback: in-process Express server
    logError(`🚀 Starting embedded Express server (in-process fallback, ${netCfg.lanEnabled ? 'LAN 0.0.0.0' : 'Local 127.0.0.1'}:${port})...`, '');
    Object.assign(process.env, serverEnv);
    require(serverPath);
    embeddedServerLoaded = true;
    startLanBroadcasterIfEnabled();
    logError('✓ Embedded server module loaded.', '');
  } catch (err) {
    logError('❌ Failed to start embedded server', err);
  }
}

async function waitForServerReady(serverUrl, timeoutMs = 4000) {
  if (serverReady) return true;
  const httpModule = require('http');
  const startTime = Date.now();
  const healthUrl = `${String(serverUrl || 'http://127.0.0.1:5000').replace(/\/+$/, '')}/health`;
  while (Date.now() - startTime < timeoutMs) {
    if (serverReady) return true;
    const ready = await new Promise((resolve) => {
      try {
        const req = httpModule.get(healthUrl, (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        });
        req.on('error', () => resolve(false));
        req.setTimeout(350, () => {
          req.destroy();
          resolve(false);
        });
      } catch {
        resolve(false);
      }
    });
    if (ready) {
      serverReady = true;
      return true;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

function createWindow() {
  try {
    fs.writeFileSync(logPath, `CCMS Log started at ${new Date().toISOString()} (offlineEdition=${isOfflineEdition})\n`);
  } catch (e) {}

  startServer();

  const iconPath = fs.existsSync(path.join(__dirname, 'icon.png'))
    ? path.join(__dirname, 'icon.png')
    : path.join(__dirname, '..', 'build', 'icon.ico');

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 700,
    title: isOfflineEdition ? 'CCMS Offline LAN — Smart Management System' : 'CCMS — Smart Management System',
    icon: iconPath,
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#0A0A0A',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  if (!app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
        mainWindow.webContents.toggleDevTools();
      }
    });
  }

  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    if (level >= 2) {
      logError(`[Renderer Console L${level}] ${message} (${sourceId}:${line})`, '');
    }
  });

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    logError(`[did-fail-load] code=${errorCode}, desc=${errorDescription}, url=${validatedURL}`, '');
  });

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    logError(`[render-process-gone] reason=${details.reason}, exitCode=${details.exitCode}`, '');
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      logError('Safety timeout triggered: forcing mainWindow.show()', '');
      mainWindow.show();
    }
  }, 2500);

  const loadApp = async () => {
    const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
    const prodPath = path.join(__dirname, '..', 'dist', 'index.html');
    const netCfg = getNetworkConfig();

    if (isDev && !fs.existsSync(prodPath)) {
      logError('Loading dev URL http://localhost:5173', '');
      try {
        await mainWindow.loadURL('http://localhost:5173');
        return;
      } catch (err) {
        logError('Failed to load dev server URL', err);
      }
    }

    // 1. Load local production UI IMMEDIATELY in parallel with embedded server startup
    //    (AuthContext handles graceful retry if API is still initializing for a few hundred ms)
    if (fs.existsSync(prodPath)) {
      try {
        const fileUrl = url.pathToFileURL(prodPath).href;
        logError(`Loading local production bundle via URL: ${fileUrl}`, '');
        await mainWindow.loadURL(fileUrl);
        logError('✓ Loaded local bundle successfully via file URL.', '');
        return;
      } catch (fileUrlErr) {
        logError('Failed to load via file URL, attempting loadFile...', fileUrlErr);
      }

      try {
        logError(`Attempting loadFile: ${prodPath}`, '');
        await mainWindow.loadFile(prodPath);
        logError('✓ Loaded local bundle successfully via loadFile.', '');
        return;
      } catch (loadFileErr) {
        logError('Failed to load via loadFile, falling back to server URL...', loadFileErr);
      }
    }

    // 2. Fallback to embedded/configured server — wait until ready in host mode before navigating
    const fallbackUrl = netMgr.getEffectiveServerUrl(netCfg);
    if (app.isPackaged && netCfg.mode === 'host') {
      await waitForServerReady(fallbackUrl, 4000);
    }
    try {
      logError(`Fallback: Loading from ${fallbackUrl} ...`, '');
      await mainWindow.loadURL(fallbackUrl);
      return;
    } catch (serverErr) {
      logError(`Failed to load from ${fallbackUrl}`, serverErr);
    }

    try {
      await mainWindow.loadURL('http://localhost:5173');
    } catch (fallbackErr) {
      logError('All load attempts failed', fallbackErr);
      dialog.showErrorBox(
        'خطأ في تحميل واجهة البرنامج',
        'تعذر تحميل واجهة التطبيق.\nيرجى إعادة تشغيل البرنامج أو فحص ملف السجل.'
      );
    }
  };

  loadApp();

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

function flushEmbeddedDbIfLoaded() {
  if (!embeddedServerLoaded) return;
  try {
    const dbModulePath = path.join(__dirname, 'server', 'lib', 'database.js');
    if (fs.existsSync(dbModulePath)) {
      const { flushDatabaseSync } = require(dbModulePath);
      if (typeof flushDatabaseSync === 'function') {
        flushDatabaseSync();
      }
    }
  } catch (err) {
    logError('Failed to flush SQLite on before-quit', err);
  }
}

function relaunchCleanly(delayMs = 250) {
  setTimeout(() => {
    isQuitting = true;
    netMgr.stopHostBroadcaster();
    netMgr.stopClientDiscovery();
    flushEmbeddedDbIfLoaded();
    flushLogsSync();
    stopServerProcessGracefully(1000).finally(() => {
      app.relaunch();
      app.exit(0);
    });
  }, delayMs);
}

app.whenReady().then(() => {
  createWindow();

  // Strictly disable online auto-updater in Offline Edition or Local-Only mode
  const netCfg = getNetworkConfig();
  if (!isOfflineEdition && netCfg.cloudSyncEnabled) {
    setupAutoUpdater();
  } else {
    logError('ℹ Auto-updater disabled (Offline LAN / Local-Only mode — zero external internet calls).', '');
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

function stopServerProcessGracefully(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const child = serverProcess;
    if (!child) {
      resolve();
      return;
    }
    let done = false;
    let killFallbackTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (killFallbackTimer) {
        clearTimeout(killFallbackTimer);
        killFallbackTimer = null;
      }
      if (serverProcess === child) serverProcess = null;
      serverReady = false;
      resolve();
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { }
      // Give the OS a brief window to reap the child process and release port 5000 before relaunch/install
      killFallbackTimer = setTimeout(finish, 400);
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      finish();
    });
    try {
      child.postMessage({ type: 'shutdown' });
    } catch {
      clearTimeout(timer);
      try { child.kill(); } catch { }
      killFallbackTimer = setTimeout(finish, 400);
    }
  });
}

app.on('before-quit', (event) => {
  netMgr.stopHostBroadcaster();
  netMgr.stopClientDiscovery();
  flushEmbeddedDbIfLoaded();
  flushLogsSync();
  if (serverProcess && !isQuitting) {
    event.preventDefault();
    isQuitting = true;
    stopServerProcessGracefully(1500).finally(() => {
      flushLogsSync();
      app.quit();
    });
  } else {
    isQuitting = true;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// ─── IPC Handlers ─────────────────────────────────────────────────────────────

ipcMain.handle('get-app-version', () => app.getVersion());
ipcMain.handle('is-packaged', () => app.isPackaged);
ipcMain.handle('get-machine-id', () => getOrCreateMachineId());

ipcMain.on('is-offline-edition-sync', (event) => {
  event.returnValue = isOfflineEdition;
});

ipcMain.on('get-server-url-sync', (event) => {
  event.returnValue = netMgr.getEffectiveServerUrl(getNetworkConfig());
});

ipcMain.handle('get-network-config', () => {
  const cfg = getNetworkConfig();
  return {
    ...cfg,
    offlineEdition: isOfflineEdition,
    hostname: os.hostname(),
    machineId: getOrCreateMachineId(),
    effectiveServerUrl: netMgr.getEffectiveServerUrl(cfg),
    lanIps: netMgr.getLanInterfaces().map((i) => i.ip),
  };
});

ipcMain.handle('update-network-config', (_event, patch = {}, opts = {}) => {
  const prev = getNetworkConfig();
  const next = netMgr.saveNetworkConfig(app.getPath('userData'), isOfflineEdition, patch);

  const needsRelaunch =
    Boolean(opts && opts.relaunch) ||
    prev.mode !== next.mode ||
    prev.lanEnabled !== next.lanEnabled ||
    prev.cloudSyncEnabled !== next.cloudSyncEnabled ||
    prev.port !== next.port;

  if (needsRelaunch && opts.relaunch !== false) {
    relaunchCleanly(250);
  }

  return {
    config: next,
    effectiveServerUrl: netMgr.getEffectiveServerUrl(next),
    relaunching: needsRelaunch && opts.relaunch !== false,
  };
});

ipcMain.handle('discover-lan-hosts', () => {
  return netMgr.getDiscoveredHosts();
});

ipcMain.handle('probe-lan-host', async (_event, targetUrl) => {
  return netMgr.probeHostUrl(targetUrl, 3000);
});

ipcMain.handle('get-lan-ips', () => {
  return {
    hostname: os.hostname(),
    ips: netMgr.getLanInterfaces().map((i) => i.ip),
  };
});

ipcMain.handle('relaunch-app', () => {
  relaunchCleanly(0);
});

ipcMain.handle('sync-mirror-backup', async (_event, authToken) => {
  const cfg = getNetworkConfig();
  if (cfg.mode !== 'client' || !cfg.hostUrl) {
    return { ok: false, error: 'Mirror backup runs only in Client mode connected to a Host PC' };
  }
  const res = await netMgr.pullMirrorBackupFromHost(cfg.hostUrl, authToken, app.getPath('userData'));
  if (res.ok) {
    netMgr.saveNetworkConfig(app.getPath('userData'), isOfflineEdition, {
      lastMirrorAt: res.savedAt,
      lastMirrorFile: res.filename,
    });
  }
  return res;
});

ipcMain.handle('list-mirror-backups', () => {
  return netMgr.listMirrorBackups(app.getPath('userData'));
});

ipcMain.handle('promote-mirror-to-host', () => {
  const res = netMgr.promoteMirrorToHost(app.getPath('userData'), getDbDir(), isOfflineEdition);
  if (res.ok) {
    relaunchCleanly(350);
  }
  return res;
});

ipcMain.handle('open-backups-folder', async () => {
  const cfg = getNetworkConfig();
  const folder =
    cfg.mode === 'client'
      ? netMgr.getMirrorBackupsDir(app.getPath('userData'))
      : path.join(getDbDir(), 'backups');
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
  await shell.openPath(folder);
  return { ok: true, folder };
});

// ─── Auto-Updater (Standard Edition only) ─────────────────────────────────────

function setupAutoUpdater() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.logger = {
    info: (msg) => logError(`[AutoUpdater INFO] ${msg}`, ''),
    warn: (msg) => logError(`[AutoUpdater WARN] ${msg}`, ''),
    error: (msg) => logError(`[AutoUpdater ERROR] ${msg}`, ''),
  };

  autoUpdater.on('checking-for-update', () => {
    logError('Checking for updates...', '');
  });

  autoUpdater.on('update-available', (info) => {
    logError(`Update available: v${info.version}`, '');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-available', info);
    }
  });

  autoUpdater.on('download-progress', (progressObj) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-download-progress', progressObj);
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    logError(`Update downloaded: v${info.version}`, '');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-downloaded', info);
    }

    dialog
      .showMessageBox(mainWindow, {
        type: 'info',
        title: 'تحديث جديد متوفر — CCMS',
        message: `تم تنزيل التحديث الجديد (v${info.version}) بنجاح!\n\nهل تريد إعادة تشغيل التطبيق وتثبيت التحديث الآن؟`,
        buttons: ['إعادة التشغيل والتحديث الآن', 'لاحقاً عند إغلاق البرنامج'],
        defaultId: 0,
        cancelId: 1,
      })
      .then((res) => {
        if (res.response === 0) {
          isQuitting = true;
          flushEmbeddedDbIfLoaded();
          flushLogsSync();
          stopServerProcessGracefully(2000).finally(() => {
            autoUpdater.quitAndInstall();
          });
        }
      })
      .catch(() => {});
  });

  autoUpdater.on('error', (err) => {
    logError('AutoUpdater error', err);
  });

  // Automatically check for updates 25 seconds after start so cold boot & login stay instant
  if (app.isPackaged) {
    setTimeout(() => {
      autoUpdater.checkForUpdatesAndNotify().catch((err) => {
        logError('Automatic check for updates failed', err);
      });
    }, 25000);
  }
}

ipcMain.handle('check-for-updates', async () => {
  const netCfg = getNetworkConfig();
  if (isOfflineEdition || !netCfg.cloudSyncEnabled) {
    return {
      status: 'disabled-offline',
      message: 'التحديث التلقائي عبر الإنترنت معطّل في النسخة الأوفلاين المحلية.',
    };
  }
  if (!app.isPackaged) {
    return {
      status: 'dev-mode',
      message: 'التحديث التلقائي يعمل في النسخة المثبتة المجمعة فقط (Production Build)',
    };
  }
  try {
    const checkResult = await autoUpdater.checkForUpdates();
    return {
      status: 'success',
      updateInfo: checkResult?.updateInfo,
    };
  } catch (err) {
    logError('Manual check for updates failed', err);
    return { status: 'error', error: err?.message || 'فشل فحص التحديثات' };
  }
});

ipcMain.handle('quit-and-install', async () => {
  isQuitting = true;
  flushEmbeddedDbIfLoaded();
  flushLogsSync();
  await stopServerProcessGracefully(2000);
  autoUpdater.quitAndInstall();
});
