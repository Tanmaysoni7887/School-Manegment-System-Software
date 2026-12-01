const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
app.name = 'SHIKSHA – School Management Software';
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

// ==============================================================================
// PERSISTENT STORAGE PATH RESOLUTION & SAFE LEGACY MIGRATION
// Dedicated persistent storage folder: Documents/SHIKSHA/
//   - school_data.json   (Live persistent database)
//   - auth.json          (Offline authentication credentials)
//   - backups/           (Automatically managed timestamped backups)
//   - Student_Photos/    (Optional student photograph storage)
// ==============================================================================
function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return { size: data.length, sha256: hash.digest('hex') };
}

function copyFileVerifiedSync(srcPath, dstPath) {
  const srcInfo = sha256FileSync(srcPath);
  const dstDir = path.dirname(dstPath);
  if (!fs.existsSync(dstDir)) fs.mkdirSync(dstDir, { recursive: true });
  const tempPath = `${dstPath}.mig.${process.pid}.${Date.now()}`;
  fs.copyFileSync(srcPath, tempPath);
  const tmpInfo = sha256FileSync(tempPath);
  if (tmpInfo.size !== srcInfo.size || tmpInfo.sha256 !== srcInfo.sha256) {
    try { fs.unlinkSync(tempPath); } catch (_) {}
    throw new Error(`Migration verification failed for ${path.basename(srcPath)} (size/SHA-256 mismatch)`);
  }
  fs.renameSync(tempPath, dstPath);
}

function migrateDirectorySafeSync(srcDir, dstDir, relBase = '', conflicts = []) {
  if (!fs.existsSync(srcDir)) return;
  if (!fs.existsSync(dstDir)) fs.mkdirSync(dstDir, { recursive: true });

  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.endsWith('.tmp') || entry.name.includes('.mig.')) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const relPath = relBase ? path.join(relBase, entry.name) : entry.name;

    if (entry.isDirectory()) {
      migrateDirectorySafeSync(srcPath, dstPath, relPath, conflicts);
    } else if (entry.isFile()) {
      if (!fs.existsSync(dstPath)) {
        copyFileVerifiedSync(srcPath, dstPath);
      } else {
        // Never overwrite existing SHIKSHA files blindly; compare size & SHA-256
        const srcInfo = sha256FileSync(srcPath);
        const dstInfo = sha256FileSync(dstPath);
        if (srcInfo.size !== dstInfo.size || srcInfo.sha256 !== dstInfo.sha256) {
          conflicts.push({
            file: relPath,
            legacyPath: srcPath,
            targetPath: dstPath,
            legacySize: srcInfo.size,
            legacySha256: srcInfo.sha256,
            targetSize: dstInfo.size,
            targetSha256: dstInfo.sha256,
            detectedAt: new Date().toISOString()
          });
        }
      }
    }
  }
}

function resolveStoragePaths() {
  const docs = app.getPath('documents');
  const targetDir = path.join(docs, 'SHIKSHA');
  const legacyPrimary = path.join(docs, 'MDConvent_SMS');
  const legacyFallback = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, 'Documents', 'MDConvent_SMS')
    : null;

  const legacyDir = fs.existsSync(legacyPrimary)
    ? legacyPrimary
    : (legacyFallback && fs.existsSync(legacyFallback) ? legacyFallback : null);

  if (legacyDir) {
    try {
      const conflicts = [];
      migrateDirectorySafeSync(legacyDir, targetDir, '', conflicts);
      if (conflicts.length > 0) {
        console.warn('[Storage Migration] Conflicts detected (kept existing SHIKSHA files untouched):', conflicts.map(c => c.file));
        try {
          fs.writeFileSync(
            path.join(targetDir, 'migration_conflicts.json'),
            JSON.stringify({ legacyDir, targetDir, conflicts }, null, 2),
            'utf8'
          );
        } catch (_) {}
      }
    } catch (err) {
      console.error('[Storage Migration] Safe migration error:', err.message);
    }
  }

  const dataFilePath = path.join(targetDir, 'school_data.json');
  const backupsDir = path.join(targetDir, 'backups');
  const photosDir = path.join(targetDir, 'Student_Photos');

  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
  if (!fs.existsSync(photosDir)) fs.mkdirSync(photosDir, { recursive: true });

  return { userDataPath: targetDir, dataFilePath, backupsDir, photosDir };
}

const { userDataPath, dataFilePath, backupsDir, photosDir } = resolveStoragePaths();

// Offline Authentication Manager
const { createAuthManager } = require('./auth');
const authManager = createAuthManager({ userDataPath });

let mainWindow;

function setupWindowSecurity(win) {
  if (!win || win.isDestroyed()) return;
  win.setMenuBarVisibility(false);

  // Security: Prevent unauthorized window navigation away from the local app or bypassing auth
  win.webContents.on('will-navigate', (event, url) => {
    if (!authManager.isAuthenticated() && !url.includes('login.html')) {
      console.warn('[Security] Unauthorized navigation prevented:', url);
      event.preventDefault();
      win.loadFile(path.join(__dirname, 'src', 'login.html'));
      return;
    }
    if (url !== win.webContents.getURL()) {
      event.preventDefault();
    }
  });

  // Security: Open external links in default system browser, deny popup windows
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Security: Disable DevTools shortcut in production packaged app
  if (app.isPackaged) {
    win.webContents.on('before-input-event', (event, input) => {
      if ((input.control && input.shift && input.key.toLowerCase() === 'i') || input.key === 'F12') {
        event.preventDefault();
      }
    });
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1650, height: 900, minWidth: 1024, minHeight: 576,
    title: 'SHIKSHA – School Management Software',
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'src', 'preload.js')
    },
    show: false,
    backgroundColor: '#f1edfe'
  });

  setupWindowSecurity(mainWindow);

  // Load unified application shell once (Single-Window State-Gated Architecture)
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.once('ready-to-show', () => { mainWindow.show(); mainWindow.maximize(); });

  mainWindow.on('closed', () => { mainWindow = null; });
}

// ==============================================================================
// ASYNCHRONOUS DATABASE PRELOAD & IN-MEMORY CACHE
// ==============================================================================
let _dbDataCache = null;
let _dbDataMtime = 0;
let _dbPreloadPromise = null;

async function loadDataFromDiskAsync() {
  if (!fs.existsSync(dataFilePath)) return null;
  const stat = await fs.promises.stat(dataFilePath);
  if (_dbDataCache && _dbDataMtime === stat.mtimeMs) {
    return _dbDataCache;
  }
  const raw = await fs.promises.readFile(dataFilePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (isValidDatabasePayload(parsed)) {
    _dbDataCache = parsed;
    _dbDataMtime = stat.mtimeMs;
    return _dbDataCache;
  }
  return parsed;
}

function startDatabasePreload() {
  if (fs.existsSync(dataFilePath)) {
    _dbPreloadPromise = loadDataFromDiskAsync().catch(err => {
      console.warn('[Data Preload] Background preload notice:', err.message);
      return null;
    });
  }
}

app.whenReady().then(() => {
  startDatabasePreload();
  createWindow();
});
app.on('window-all-closed', () => app.quit());
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

// ==============================================================================
// AUTOMATIC BACKUP & DATA RETENTION ENGINE
// ==============================================================================
const BACKUP_RETENTION_LIMIT = 10;
let lastBackupTime = 0;

function isValidDatabasePayload(data) {
  return Boolean(
    data &&
    typeof data === 'object' &&
    Array.isArray(data.students) &&
    data.settings &&
    typeof data.settings === 'object'
  );
}

function safeAtomicWriteSync(targetPath, content) {
  const tempFile = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tempFile, content, 'utf8');
  let attempts = 0;
  const maxAttempts = 5;
  while (attempts < maxAttempts) {
    try {
      fs.renameSync(tempFile, targetPath);
      return;
    } catch(err) {
      attempts++;
      if (attempts >= maxAttempts) {
        try { fs.unlinkSync(tempFile); } catch(_) {}
        throw err;
      }
      const waitTill = Date.now() + 50;
      while (Date.now() < waitTill) {} // synchronous micro-sleep for transient Windows file lock
    }
  }
}

// Non-blocking asynchronous atomic write with retries and concurrency queue
let _saveQueue = Promise.resolve();
let _backupSeqCounter = 0;

async function safeAtomicWriteAsync(targetPath, content) {
  const tempFile = `${targetPath}.tmp.${process.pid}.${Date.now()}.${++_backupSeqCounter}`;
  await fs.promises.writeFile(tempFile, content, 'utf8');
  let attempts = 0;
  const maxAttempts = 5;
  while (attempts < maxAttempts) {
    try {
      await fs.promises.rename(tempFile, targetPath);
      return;
    } catch(err) {
      attempts++;
      if (attempts >= maxAttempts) {
        try { await fs.promises.unlink(tempFile); } catch(_) {}
        throw err;
      }
      await new Promise(r => setTimeout(r, 50));
    }
  }
}

function getAvailableBackups() {
  try {
    if (!fs.existsSync(backupsDir)) return [];
    return fs.readdirSync(backupsDir)
      .filter(f => f.startsWith('backup_') && f.endsWith('.json'))
      .map(f => {
        const full = path.join(backupsDir, f);
        try {
          return { name: f, path: full, mtime: fs.statSync(full).mtimeMs };
        } catch(_) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime); // descending (newest first)
  } catch(_) {
    return [];
  }
}

function getAvailableBackupsWithValidation() {
  try {
    if (!fs.existsSync(backupsDir)) return [];
    return fs.readdirSync(backupsDir)
      .filter(f => f.startsWith('backup_') && f.endsWith('.json'))
      .map(f => {
        const full = path.join(backupsDir, f);
        try {
          const stat = fs.statSync(full);
          let isValid = false;
          let studentCount = 0;
          let schoolName = '';
          try {
            const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
            if (isValidDatabasePayload(parsed)) {
              isValid = true;
              studentCount = Array.isArray(parsed.students) ? parsed.students.length : 0;
              schoolName = (parsed.settings && parsed.settings.schoolName) || 'SHIKSHA – School Management Software';
            }
          } catch (_) {
            isValid = false;
          }
          return {
            name: f,
            path: full,
            mtime: stat.mtimeMs,
            dateFormatted: new Date(stat.mtimeMs).toLocaleString(),
            sizeBytes: stat.size,
            sizeFormatted: (stat.size / 1024).toFixed(1) + ' KB',
            isValid,
            studentCount,
            schoolName
          };
        } catch(_) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
  } catch(_) {
    return [];
  }
}

function pruneOldBackups(maxRetain = BACKUP_RETENTION_LIMIT) {
  try {
    const backups = getAvailableBackups();
    if (backups.length > maxRetain) {
      const toRemove = backups.slice(maxRetain);
      for (const item of toRemove) {
        try {
          fs.unlinkSync(item.path);
          console.log(`[Backup Engine] Pruned expired backup: ${item.name}`);
        } catch(e) {
          console.warn(`[Backup Engine] Could not delete expired backup ${item.name}:`, e.message);
        }
      }
    }
  } catch(err) {
    console.warn(`[Backup Engine] Pruning error:`, err.message);
  }
}

const _activeBackupFilenames = new Set();

function buildUniqueBackupFilename(reason = 'daily') {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const datePart = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  let filename = `backup_${reason}_${datePart}_${timePart}.json`;
  let targetFile = path.join(backupsDir, filename);
  if (_activeBackupFilenames.has(filename) || fs.existsSync(targetFile)) {
    const msPart = String(now.getMilliseconds()).padStart(3, '0');
    filename = `backup_${reason}_${datePart}_${timePart}_${msPart}_${++_backupSeqCounter}.json`;
    targetFile = path.join(backupsDir, filename);
  }
  _activeBackupFilenames.add(filename);
  return { filename, targetFile };
}

function createAutomaticBackup(data, reason = 'daily') {
  try {
    if (!isValidDatabasePayload(data)) {
      console.warn(`[Backup Engine] Skipped backup (${reason}): Invalid database payload.`);
      return { success: false, error: 'INVALID_PAYLOAD' };
    }

    if (!fs.existsSync(backupsDir)) {
      fs.mkdirSync(backupsDir, { recursive: true });
    }

    const { filename, targetFile } = buildUniqueBackupFilename(reason);

    // Atomic write via unique temp file then rename
    safeAtomicWriteSync(targetFile, JSON.stringify(data));

    // Verify written backup integrity immediately
    const raw = fs.readFileSync(targetFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isValidDatabasePayload(parsed)) {
      try { fs.unlinkSync(targetFile); } catch(_) {}
      throw new Error('Integrity check failed: written backup is missing essential structure.');
    }

    lastBackupTime = Date.now();
    pruneOldBackups(BACKUP_RETENTION_LIMIT);

    console.log(`[Backup Engine] Automatic backup created and verified: ${filename}`);
    return { success: true, filename, path: targetFile };
  } catch(err) {
    console.error(`[Backup Engine] Automatic backup failed (${reason}):`, err);
    return { success: false, error: err.message };
  }
}

async function createAutomaticBackupAsync(data, reason = 'daily') {
  try {
    if (!isValidDatabasePayload(data)) {
      console.warn(`[Backup Engine] Skipped async backup (${reason}): Invalid database payload.`);
      return { success: false, error: 'INVALID_PAYLOAD' };
    }

    await fs.promises.mkdir(backupsDir, { recursive: true });
    const { filename, targetFile } = buildUniqueBackupFilename(reason);

    // Compact serialization + non-blocking async atomic write
    await safeAtomicWriteAsync(targetFile, JSON.stringify(data));

    // Async post-write integrity verification
    const raw = await fs.promises.readFile(targetFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isValidDatabasePayload(parsed)) {
      try { await fs.promises.unlink(targetFile); } catch(_) {}
      throw new Error('Integrity check failed: written backup is missing essential structure.');
    }

    lastBackupTime = Date.now();
    pruneOldBackups(BACKUP_RETENTION_LIMIT);

    console.log(`[Backup Engine] Async daily backup created and verified: ${filename}`);
    return { success: true, filename, path: targetFile };
  } catch(err) {
    console.error(`[Backup Engine] Async automatic backup failed (${reason}):`, err);
    return { success: false, error: err.message };
  }
}

function getLocalDateString(dateObj) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}`;
}

function triggerStartupBackupIfNeeded(parsedData) {
  try {
    if (!parsedData || !isValidDatabasePayload(parsedData)) return { skipped: true, reason: 'invalid' };
    const todayLocal = getLocalDateString(new Date());

    // Avoid duplicate daily backups: check using b.name and LOCAL calendar date (not UTC)
    const existing = getAvailableBackups();
    const alreadyBackedUpToday = existing.some(b => {
      const nameMatch = b.name && b.name.includes(todayLocal);
      const mtimeMatch = b.mtime && getLocalDateString(new Date(b.mtime)) === todayLocal;
      return Boolean(nameMatch || mtimeMatch);
    });

    if (alreadyBackedUpToday) {
      console.log(`[Backup Engine] Daily backup for ${todayLocal} already exists. Skipping duplicate backup.`);
      return { skipped: true, reason: 'already_exists_today' };
    }

    return createAutomaticBackupAsync(parsedData, 'daily');
  } catch(err) {
    console.warn('[Startup Backup] Background daily backup notice:', err.message);
    return { skipped: true, reason: err.message };
  }
}

// ==============================================================================
// AUTHENTICATION & ACCESS CONTROL IPC HANDLERS (OFFLINE)
// ==============================================================================

ipcMain.handle('auth-get-status', () => authManager.getAuthStatus());

ipcMain.handle('auth-login', async (e, credentials) => {
  return authManager.login(credentials && credentials.username, credentials && credentials.password);
});

ipcMain.handle('auth-vendor-setup', async (e, credentials) => {
  return authManager.verifyVendorSetup(credentials && credentials.username, credentials && credentials.password);
});

ipcMain.handle('auth-create-admin', async (e, payload) => {
  return authManager.createSchoolAdmin(payload);
});

ipcMain.handle('auth-logout', async () => {
  authManager.logout();
  return { success: true };
});

ipcMain.handle('auth-get-current-user', () => authManager.getCurrentUser());

ipcMain.handle('auth-change-password', async (e, { currentPassword, newPassword, confirmPassword }) => {
  return authManager.changePassword(currentPassword, newPassword, confirmPassword);
});

// ==============================================================================
// IPC HANDLERS
// ==============================================================================

// Load data with integrity protection and in-memory cache acceleration
ipcMain.handle('load-data', authManager.requireAuth(async () => {
  try {
    if (fs.existsSync(dataFilePath)) {
      let parsed = null;
      if (_dbPreloadPromise) {
        parsed = await _dbPreloadPromise;
        _dbPreloadPromise = null;
      }
      if (!parsed && _dbDataCache) {
        try {
          const stat = await fs.promises.stat(dataFilePath);
          if (_dbDataMtime === stat.mtimeMs) {
            parsed = _dbDataCache;
          }
        } catch (_) {}
      }
      if (!parsed) {
        parsed = await loadDataFromDiskAsync();
      }

      if (!isValidDatabasePayload(parsed)) {
        return { error: 'INVALID_DATABASE', message: 'school_data.json exists but does not contain valid school data structure.' };
      }
      setImmediate(() => {
        try {
          triggerStartupBackupIfNeeded(parsed);
        } catch(e) {
          console.warn('[Startup Backup] Deferred background notice:', e.message);
        }
      });
      return parsed;
    }

    // Database missing!
    const available = getAvailableBackupsWithValidation();
    if (available.length > 0) {
      // STOP & REPORT per Requirement 6: Do not silently restore or create empty db
      return {
        error: 'DATABASE_MISSING',
        message: 'The live database file school_data.json is missing in Documents/SHIKSHA, but automatically managed backups were found in the backups folder.',
        hasBackups: true,
        hasValidBackups: available.some(b => b.isValid),
        availableBackups: available
      };
    }

    // Fresh clean install on a new computer
    return { isFreshInstall: true };
  } catch(e) {
    console.error('Failed to load data:', e);
    try {
      if (fs.existsSync(dataFilePath)) {
        const corruptName = `corrupted_${Date.now()}.json`;
        const corruptPath = path.join(backupsDir, corruptName);
        fs.copyFileSync(dataFilePath, corruptPath);
        return { error: 'CORRUPTED_DATA', message: e.message, backupPath: corruptPath };
      }
    } catch(_) {}
    return { error: 'CORRUPTED_DATA', message: e.message };
  }
}));

// Asynchronous atomic save with payload validation, concurrency queue, and scheduled backup
ipcMain.handle('save-data', authManager.requireAuth(async (e, data) => {
  try {
    if (!isValidDatabasePayload(data)) {
      return { success: false, error: 'Invalid data payload: missing required students or settings structure' };
    }

    // Safety guard: If existing data on disk has students but incoming payload is empty,
    // take an emergency snapshot in backups/ before writing
    if (fs.existsSync(dataFilePath) && data.students.length === 0) {
      try {
        const rawExisting = await fs.promises.readFile(dataFilePath, 'utf8');
        const parsedExisting = JSON.parse(rawExisting);
        if (Array.isArray(parsedExisting.students) && parsedExisting.students.length > 0) {
          createAutomaticBackup(parsedExisting, 'pre_empty_save');
        }
      } catch(_) {}
    }

    // Compact serialization is ~35% smaller and ~3x faster, keeping UI responsive
    _dbDataCache = data;
    _dbDataMtime = Date.now();
    const serialized = JSON.stringify(data);
    // Recover queue on prior failure so subsequent saves are never poisoned
    const writeTask = _saveQueue.catch(() => {}).then(async () => {
      await safeAtomicWriteAsync(dataFilePath, serialized);
    });
    _saveQueue = writeTask;
    await writeTask;

    return { success: true };
  } catch(e) {
    console.error('Failed to save data:', e);
    return { success: false, error: e.message };
  }
}));

// Manual file dialog backup (User export)
ipcMain.handle('backup-data', async (e, data) => {
  const dateStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const schoolName = (data && data.settings && data.settings.schoolName)
    ? data.settings.schoolName.replace(/[^a-zA-Z0-9]/g, '_')
    : 'School';
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Backup School Data',
    defaultPath: path.join(app.getPath('desktop'), `${schoolName}_Backup_${dateStr}.json`),
    filters: [{ name: 'JSON Backup', extensions: ['json'] }]
  });
  if (canceled || !filePath) return { success: false, canceled: true };
  try {
    safeAtomicWriteSync(filePath, JSON.stringify(data, null, 2));
    return { success: true, filePath };
  } catch(e) {
    return { success: false, error: e.message };
  }
});

// Restore backup file selection and parsing
ipcMain.handle('restore-data', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Restore Backup File',
    filters: [{ name: 'JSON Backup', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (canceled || !filePaths || !filePaths.length) return null;
  try {
    const content = fs.readFileSync(filePaths[0], 'utf8');
    const parsed = JSON.parse(content);
    if (!isValidDatabasePayload(parsed)) {
      return { error: 'Backup integrity check failed: file does not contain valid school database records (students or settings missing).' };
    }
    return { data: parsed, filePath: filePaths[0] };
  } catch(e) {
    return { error: 'Invalid JSON file: ' + e.message };
  }
});

// Handler to list available backups with metadata & schema validation status
ipcMain.handle('list-backups', () => {
  return getAvailableBackupsWithValidation();
});

// Handler to safely restore a specific backup from the backups directory
ipcMain.handle('restore-specific-backup', async (e, filename) => {
  try {
    if (!filename || typeof filename !== 'string') {
      return { success: false, error: 'Invalid backup filename specified' };
    }
    // Prevent path traversal
    const safeName = path.basename(filename);
    const targetBackupPath = path.join(backupsDir, safeName);
    if (!fs.existsSync(targetBackupPath)) {
      return { success: false, error: 'Backup file does not exist: ' + safeName };
    }

    const raw = fs.readFileSync(targetBackupPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isValidDatabasePayload(parsed)) {
      return { success: false, error: 'Backup file failed validation: missing required students or settings structure' };
    }

    // If an existing school_data.json exists on disk, create an emergency pre-restore snapshot
    if (fs.existsSync(dataFilePath)) {
      try {
        const rawExisting = fs.readFileSync(dataFilePath, 'utf8');
        const parsedExisting = JSON.parse(rawExisting);
        if (isValidDatabasePayload(parsedExisting)) {
          createAutomaticBackup(parsedExisting, 'pre_restore');
        }
      } catch (_) {}
    }

    // Safe atomic restore
    safeAtomicWriteSync(dataFilePath, JSON.stringify(parsed, null, 2));

    // Verify restored file can be read and parsed from disk
    const verifyRaw = fs.readFileSync(dataFilePath, 'utf8');
    const verifyParsed = JSON.parse(verifyRaw);
    if (!isValidDatabasePayload(verifyParsed)) {
      return { success: false, error: 'Restored database verification failed after writing to disk' };
    }

    _dbDataCache = verifyParsed;
    _dbDataMtime = Date.now();
    return { success: true, filename: safeName, data: verifyParsed };
  } catch (err) {
    console.error('Failed to restore specific backup:', err);
    return { success: false, error: err.message };
  }
});

// Pre-restore safety snapshot creation in backups/
ipcMain.handle('create-safety-backup', async () => {
  try {
    if (fs.existsSync(dataFilePath)) {
      const raw = fs.readFileSync(dataFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (isValidDatabasePayload(parsed)) {
        const res = createAutomaticBackup(parsed, 'pre_restore');
        return { success: res.success, path: res.path };
      }
    }
    return { success: true, path: null };
  } catch(e) {
    return { success: false, error: e.message };
  }
});

// Explicit automatic backup trigger endpoint (e.g. before promotions, migrations)
ipcMain.handle('create-automatic-backup', async (e, { reason }) => {
  try {
    if (fs.existsSync(dataFilePath)) {
      const raw = fs.readFileSync(dataFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      return createAutomaticBackup(parsed, reason || 'manual');
    }
    return { success: false, error: 'Database file not found' };
  } catch(e) {
    return { success: false, error: e.message };
  }
});

// Select school logo image file and return base64 data URI
ipcMain.handle('select-logo', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Select School Logo',
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'svg'] }],
    properties: ['openFile']
  });
  if (canceled || !filePaths || !filePaths.length) return null;
  try {
    const filePath = filePaths[0];
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const mime = ext === 'svg' ? 'image/svg+xml' : `image/${ext === 'jpg' ? 'jpeg' : ext}`;
    const base64 = fs.readFileSync(filePath, 'base64');
    return `data:${mime};base64,${base64}`;
  } catch(e) {
    return null;
  }
});

// Export CSV
ipcMain.handle('export-csv', async (e, { filename, content }) => {
  const safeFilename = path.basename(String(filename || 'export.csv')).replace(/[<>:"/\\|?*]/g, '_');
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Export CSV',
    defaultPath: path.join(app.getPath('desktop'), safeFilename),
    filters: [{ name: 'CSV File', extensions: ['csv'] }]
  });
  if (canceled || !filePath) return { success: false, canceled: true };
  try {
    // Add UTF-8 BOM so Excel opens Hindi / special characters without scrambling
    const bomContent = '\uFEFF' + String(content || '');
    fs.writeFileSync(filePath, bomContent, 'utf8');
    return { success: true, filePath };
  } catch(e) {
    return { success: false, error: e.message };
  }
});

// Export PDF - converts HTML payload to genuine vector PDF
ipcMain.handle('export-pdf', async (e, { filename, html, landscape = false }) => {
  const safeFilename = path.basename(String(filename || 'document.pdf')).replace(/[<>:"/\\|?*]/g, '_');
  const win = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : null;
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Save PDF Report',
    defaultPath: path.join(app.getPath('desktop'), safeFilename),
    filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
  });
  if (canceled || !filePath) return { success: false, canceled: true };
  let pdfWin = null;
  try {
    pdfWin = new BrowserWindow({
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true
      }
    });
    await pdfWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    const pdfBuffer = await pdfWin.webContents.printToPDF({
      pageSize: 'A4',
      landscape: !!landscape,
      printBackground: true,
      margins: { marginType: 'custom', top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 }
    });
    fs.writeFileSync(filePath, pdfBuffer);
    pdfWin.close();
    pdfWin = null;
    return { success: true, filePath };
  } catch(err) {
    if (pdfWin && !pdfWin.isDestroyed()) pdfWin.close();
    return { success: false, error: err.message };
  }
});

// PRINT - write temp HTML file and open in default browser for printing
ipcMain.handle('print-content', async (e, html) => {
  if (typeof html !== 'string') return { success: false, error: 'Invalid HTML payload' };
  try {
    const tmpFile = path.join(os.tmpdir(), 'sms_print_' + Date.now() + '.html');
    const printHtml = html.replace('</body>', '<script>window.onload=function(){setTimeout(function(){window.print();},500);}<\/script></body>');
    fs.writeFileSync(tmpFile, printHtml, 'utf8');
    await shell.openExternal('file://' + tmpFile);
    setTimeout(() => { try { fs.unlinkSync(tmpFile); } catch(e){} }, 30000);
    return { success: true };
  } catch(e) {
    return { success: false, error: e.message };
  }
});

// Get data path
ipcMain.handle('get-data-path', () => dataFilePath);

// ==============================================================================
// STUDENT PHOTOGRAPH MANAGEMENT (OPTIONAL)
// ==============================================================================
const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // 5 MB maximum
const ALLOWED_PHOTO_EXTS = ['jpg', 'jpeg', 'png', 'webp'];

ipcMain.handle('select-student-photo', async () => {
  const win = (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) 
    ? mainWindow 
    : (BrowserWindow.getFocusedWindow() || null);
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Select Student Photograph (Optional)',
    filters: [
      { name: 'Image Files (*.jpg;*.jpeg;*.png;*.webp)', extensions: ALLOWED_PHOTO_EXTS },
      { name: 'All Files (*.*)', extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  if (canceled || !filePaths || !filePaths.length) return { canceled: true, selected: false };

  const filePath = filePaths[0];
  try {
    const stats = fs.statSync(filePath);
    if (stats.size > MAX_PHOTO_BYTES) {
      return {
        error: `Selected image size (${(stats.size / (1024 * 1024)).toFixed(1)} MB) exceeds the 5 MB limit. Please select a photo under 5 MB.`
      };
    }

    const ext = path.extname(filePath).slice(1).toLowerCase();
    if (!ALLOWED_PHOTO_EXTS.includes(ext)) {
      return { error: 'Invalid file format. Please select a JPG, JPEG, PNG, or WebP photo.' };
    }

    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    const base64 = fs.readFileSync(filePath, 'base64');
    const previewDataUri = `data:${mime};base64,${base64}`;

    return {
      canceled: false,
      selected: true,
      sourcePath: filePath,
      previewDataUri,
      fileName: path.basename(filePath),
      ext: ext === 'jpeg' ? 'jpg' : ext,
      size: stats.size
    };
  } catch (err) {
    return { error: 'Failed to access selected photo: ' + err.message };
  }
});

ipcMain.handle('save-student-photo', async (e, { sourcePath, admNo, existingPhoto }) => {
  try {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      return { error: 'Source photo file not found on disk.' };
    }

    const stats = fs.statSync(sourcePath);
    if (stats.size > MAX_PHOTO_BYTES) {
      return { error: 'Selected image exceeds the 5 MB file size limit.' };
    }

    const ext = path.extname(sourcePath).slice(1).toLowerCase();
    const normExt = ext === 'jpeg' ? 'jpg' : ext;
    if (!['jpg', 'png', 'webp'].includes(normExt)) {
      return { error: 'Unsupported photo format: .' + ext };
    }

    if (!fs.existsSync(photosDir)) {
      fs.mkdirSync(photosDir, { recursive: true });
    }

    // Generate unique, filesystem-safe filename: MDC_1001_a8f31c.jpg
    const safeAdm = String(admNo || 'STU').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    const randomSuffix = crypto.randomBytes(3).toString('hex');
    const destFilename = `${safeAdm}_${randomSuffix}.${normExt}`;
    const destPath = path.join(photosDir, destFilename);

    fs.copyFileSync(sourcePath, destPath);

    // After successful copy, safely remove previous photo if replacing
    if (existingPhoto && typeof existingPhoto === 'string') {
      const oldSafe = path.basename(existingPhoto);
      const oldPath = path.join(photosDir, oldSafe);
      if (fs.existsSync(oldPath) && oldSafe !== destFilename) {
        try { fs.unlinkSync(oldPath); } catch (_) {}
      }
    }

    return { success: true, filename: destFilename };
  } catch (err) {
    console.error('save-student-photo error:', err);
    return { error: 'Failed to save student photo: ' + err.message };
  }
});

ipcMain.handle('delete-student-photo', async (e, filename) => {
  try {
    if (!filename || typeof filename !== 'string') return { success: true };
    const safeFilename = path.basename(filename);
    const targetPath = path.join(photosDir, safeFilename);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    return { success: true };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('get-student-photo-data', async (e, filename) => {
  try {
    if (!filename || typeof filename !== 'string') return null;
    const safeFilename = path.basename(filename);
    const targetPath = path.join(photosDir, safeFilename);
    if (!fs.existsSync(targetPath)) return null;

    const ext = path.extname(safeFilename).slice(1).toLowerCase();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    const base64 = fs.readFileSync(targetPath, 'base64');
    return `data:${mime};base64,${base64}`;
  } catch (_) {
    return null;
  }
});

ipcMain.handle('get-student-photos-path', () => photosDir);
