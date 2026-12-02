const { app, BrowserWindow, ipcMain, dialog, utilityProcess } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const url = require('url');
const crypto = require('crypto');
const os = require('os');

// Single instance lock to prevent multiple conflicting processes
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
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

// Log errors to a local file safely without recursive loops
function logError(message, err) {
  const errMsg = `${new Date().toISOString()} - ${message}: ${err?.stack || err || ''}\n`;
  appendLogSafe(errMsg);
  origConsoleErr.call(console, message, err || '');
}

// Global exception loggers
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

// Capture server console messages to logPath safely without recursion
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

/** Generate or load a persistent non-PII machine fingerprint for desktop installs. */
function getOrCreateMachineId() {
  const idPath = path.join(app.getPath('userData'), 'machine-id');
  try {
    if (fs.existsSync(idPath)) {
      const existing = fs.readFileSync(idPath, 'utf8').trim();
      if (existing.length >= 16) return existing;
    }
    const raw = `${crypto.randomUUID()}:${os.platform()}:${os.arch()}`;
    const hashed = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
    fs.writeFileSync(idPath, hashed, { mode: 0o600 });
    return hashed;
  } catch (err) {
    logError('Failed to persist machine ID, falling back to deterministic host hash', err);
    return crypto.createHash('sha256').update(`${os.hostname()}:${os.platform()}:${os.arch()}`).digest('hex').slice(0, 32);
  }
}

// Start the embedded Express server in an isolated Electron utilityProcess
// so SQLite WASM exports, sync cycles, and HTTP work NEVER block the Main/UI thread.
function startServer() {
  try {
    const serverPath = path.join(__dirname, 'server', 'index.js');
    if (!fs.existsSync(serverPath)) {
      logError('ℹ Embedded server entry point not found (dev mode or separate server process): ' + serverPath, '');
      return;
    }

    const localJwtSecret = process.env.JWT_SECRET || getOrCreateLocalJwtSecret();
    const serverEnv = {
      ...process.env,
      PORT: '5000',
      HOST: process.env.HOST || '127.0.0.1',
      NODE_ENV: 'production',
      OFFLINE_MODE: 'true',
      JWT_SECRET: localJwtSecret,
      APPDATA: app.getPath('appData'),
    };

    if (utilityProcess && typeof utilityProcess.fork === 'function') {
      try {
        logError('🚀 Starting isolated Express server via Electron utilityProcess...', '');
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
            logError(`✓ Isolated API server ready on port ${msg.port || 5000}.`, '');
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

        logError('✓ Isolated server utilityProcess spawned.', '');
        return;
      } catch (forkErr) {
        logError('⚠ utilityProcess.fork failed, falling back to in-process server', forkErr);
      }
    }

    // Safe fallback: in-process Express server
    logError('🚀 Starting embedded Express server (in-process fallback)...', '');
    Object.assign(process.env, serverEnv);
    require(serverPath);
    logError('✓ Embedded server module loaded.', '');
  } catch (err) {
    logError('❌ Failed to start embedded server', err);
  }
}

async function waitForServerReady(timeoutMs = 4000) {
  if (serverReady) return true;
  const httpModule = require('http');
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    if (serverReady) return true;
    const ready = await new Promise((resolve) => {
      const req = httpModule.get('http://127.0.0.1:5000/health', (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.setTimeout(300, () => {
        req.destroy();
        resolve(false);
      });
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
  // Clear old logs on start
  try {
    fs.writeFileSync(logPath, `CCMS Log started at ${new Date().toISOString()}\n`);
  } catch (e) {}

  // Start background API server
  startServer();

  const iconPath = fs.existsSync(path.join(__dirname, 'icon.png'))
    ? path.join(__dirname, 'icon.png')
    : path.join(__dirname, '..', 'build', 'icon.ico');

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 700,
    title: 'CCMS — Smart Management System',
    icon: iconPath,
    autoHideMenuBar: true,
    show: false, // Don't show until content is ready
    backgroundColor: '#0A0A0A', // Match app dark background to prevent white flash
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false, // Prevent timer throttling when app is minimized/in background
    },
  });

  // Enable F12 / Ctrl+Shift+I only in development builds (disabled in packaged production builds)
  if (!app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
        mainWindow.webContents.toggleDevTools();
      }
    });
  }

  // Log renderer console messages to diagnostic log
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    if (level >= 2) { // warnings and errors
      logError(`[Renderer Console L${level}] ${message} (${sourceId}:${line})`, '');
    }
  });

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    logError(`[did-fail-load] code=${errorCode}, desc=${errorDescription}, url=${validatedURL}`, '');
  });

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    logError(`[render-process-gone] reason=${details.reason}, exitCode=${details.exitCode}`, '');
  });

  // Show window once content is ready (prevents white flash)
  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  // Safety fallback: Ensure window is shown after 2.5s even if ready-to-show was delayed or missed
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      logError('Safety timeout triggered: forcing mainWindow.show()', '');
      mainWindow.show();
    }
  }, 2500);

  const loadApp = async () => {
    const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
    const prodPath = path.join(__dirname, '..', 'dist', 'index.html');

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
        logError('Failed to load via loadFile, falling back to embedded server...', loadFileErr);
      }
    }

    // 2. Fallback to embedded Express server — wait until ready before navigating to localhost:5000
    if (app.isPackaged) {
      await waitForServerReady(4000);
    }
    try {
      logError('Fallback: Loading from embedded server http://localhost:5000 ...', '');
      await mainWindow.loadURL('http://localhost:5000');
      logError('✓ Loaded from embedded server http://localhost:5000 successfully.', '');
      return;
    } catch (serverErr) {
      logError('Failed to load from embedded server http://localhost:5000', serverErr);
    }

    // 3. Fallback: dev server URL
    try {
      logError('Fallback: Loading http://localhost:5173', '');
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

app.whenReady().then(() => {
  createWindow();
  setupAutoUpdater();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

function stopServerProcessGracefully(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const child = serverProcess;
    if (!child) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { }
      finish();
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
      finish();
    }
  });
}

app.on('before-quit', (event) => {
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

// IPC communication handlers for desktop-specific native APIs
ipcMain.handle('get-app-version', () => app.getVersion());
ipcMain.handle('is-packaged', () => app.isPackaged);
ipcMain.handle('get-machine-id', () => getOrCreateMachineId());

// Auto-updater configuration and IPC handlers
function setupAutoUpdater() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.logger = {
    info: (msg) => logError(`[AutoUpdater INFO] ${msg}`, ''),
    warn: (msg) => logError(`[AutoUpdater WARN] ${msg}`, ''),
    error: (msg) => logError(`[AutoUpdater ERROR] ${msg}`, '')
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

    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'تحديث جديد متوفر — CCMS',
      message: `تم تنزيل التحديث الجديد (v${info.version}) بنجاح!\n\nهل تريد إعادة تشغيل التطبيق وتثبيت التحديث الآن؟`,
      buttons: ['إعادة التشغيل والتحديث الآن', 'لاحقاً عند إغلاق البرنامج'],
      defaultId: 0,
      cancelId: 1
    }).then((res) => {
      if (res.response === 0) {
        isQuitting = true;
        flushLogsSync();
        stopServerProcessGracefully(1200).finally(() => {
          autoUpdater.quitAndInstall();
        });
      }
    }).catch(() => {});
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
  if (!app.isPackaged) {
    return {
      status: 'dev-mode',
      message: 'التحديث التلقائي يعمل في النسخة المثبتة المجمعة فقط (Production Build)'
    };
  }
  try {
    const checkResult = await autoUpdater.checkForUpdates();
    return {
      status: 'success',
      updateInfo: checkResult?.updateInfo
    };
  } catch (err) {
    logError('Manual check for updates failed', err);
    return { status: 'error', error: err?.message || 'فشل فحص التحديثات' };
  }
});

ipcMain.handle('quit-and-install', async () => {
  isQuitting = true;
  flushLogsSync();
  await stopServerProcessGracefully(1200);
  autoUpdater.quitAndInstall();
});

