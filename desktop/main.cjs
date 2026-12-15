'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, protocol, safeStorage, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createDeviceServices } = require('./device-services.cjs');

const title = 'Перелёт';
const origin = 'contactdesk://app';
const startPage = origin + '/renderer/index.html';
const maxFileSize = 256 * 1024 * 1024;
const maxStateSize = 192 * 1024 * 1024;
const mime = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
]);
const supportUrls = new Map([
  ['android-adb', 'https://developer.android.com/tools/releases/platform-tools'],
  ['apple-devices', 'https://support.apple.com/guide/devices-windows/welcome/windows'],
  ['apple-password', 'https://account.apple.com/'],
  ['icloud-contacts', 'https://support.apple.com/ru-ru/guide/icloud/mm2e5b1c6686/icloud'],
  ['telegram-api', 'https://core.telegram.org/api/obtaining_api_id'],
  ['icloud', 'https://www.icloud.com/contacts/'],
]);
const toolNames = new Map([
  ['adb', 'adb.exe'],
]);

let mainWindow;
let sessionQueue = Promise.resolve();
let historyQueue = Promise.resolve();
let pathsQueue = Promise.resolve();
let toolPaths = {};
let usbWritePending = false;
let finishingStateWrites = false;
let stateWritesFinished = false;

// Keep the Windows encryption keys and saved comparisons from version 1.2.
const profile = path.join(app.getPath('appData'), 'Перенос контактов');
require('node:fs').mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setName(title);
app.setAppUserModelId('work.contacts.transfer');
protocol.registerSchemesAsPrivileged([
  { scheme: 'contactdesk', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

function isAppPage(value) {
  return value.split('#')[0] === startPage;
}

async function serveAsset(request) {
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  const url = new URL(request.url);
  if (url.hostname !== 'app' || url.username || url.password || url.port) return new Response(null, { status: 404 });
  const file = url.pathname;
  const allowed = file === '/formats.mjs' || file === '/matching.mjs'
    || /^\/renderer\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+$/.test(file);
  const type = mime.get(path.extname(file));
  if (!allowed || !type) return new Response(null, { status: 404 });
  try {
    const bytes = await fs.readFile(path.join(__dirname, file.slice(1)));
    return new Response(bytes, { headers: {
      'Content-Type': type,
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    } });
  } catch {
    return new Response(null, { status: 404 });
  }
}

function createWindow() {
  const window = new BrowserWindow({
    title,
    width: 1280,
    height: 900,
    minWidth: 850,
    minHeight: 640,
    show: false,
    backgroundColor: '#0c1423',
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  mainWindow = window;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!isAppPage(url)) event.preventDefault();
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  let startupFailed = false;
  let pageReady = false;
  const startupError = async () => {
    if (startupFailed || pageReady || window.isDestroyed()) return;
    startupFailed = true;
    const choice = dialog.showMessageBoxSync({
      type: 'error', title, message: 'Не удалось запустить окно «Перелёта».',
      detail: 'Проверьте, что архив распакован целиком. В браузере можно сравнить VCF и JSON и сохранить новые контакты. Подключение по USB и запись в iCloud там недоступны.',
      buttons: ['Открыть версию для файлов', 'Закрыть'], defaultId: 0, cancelId: 1,
    });
    if (choice === 0) {
      const error = await shell.openPath(path.join(path.dirname(process.execPath), 'Perelet.html')).catch(() => true);
      if (error) dialog.showErrorBox(title, 'Откройте Perelet.html из папки приложения в браузере.');
    }
    app.quit();
  };
  window.once('ready-to-show', () => {
    if (!startupFailed) window.show();
  });
  window.webContents.once('did-finish-load', () => { pageReady = true; });
  window.webContents.on('render-process-gone', () => {
    if (!pageReady) return void startupError();
    if (window.isDestroyed() || finishingStateWrites) return;
    if (!usbWritePending) {
      dialog.showErrorBox(title, 'Работа окна прервалась. После перезапуска сравните списки заново.');
      app.quit();
    }
  });
  window.on('close', (event) => {
    if (!usbWritePending) return;
    event.preventDefault();
    dialog.showMessageBoxSync(window, {
      type: 'info', title, buttons: ['Хорошо'],
      message: 'Дождитесь окончания записи и проверки контактов.',
    });
  });
  window.once('closed', () => { mainWindow = null; });
  window.loadURL(startPage).catch(startupError);
}

async function chooseFiles(kind) {
  const types = {
    json: { name: 'Telegram JSON', extensions: ['json'] },
    vcf: { name: 'Контакты vCard', extensions: ['vcf', 'vcard'] },
  };
  if (!Object.hasOwn(types, kind)) throw new Error('Выберите VCF или JSON.');
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Выбрать файлы контактов',
    filters: [types[kind]],
    properties: ['openFile', 'multiSelections'],
  });
  if (picked.canceled) return [];
  const names = picked.filePaths;
  const sizes = await Promise.all(names.map(async (file) => {
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error('Выберите обычный файл контактов.');
    return stat.size;
  }));
  if (sizes.reduce((total, size) => total + size, 0) > maxFileSize) {
    throw new Error('Выбрано больше 256 МБ. Загрузите файлы меньшими порциями.');
  }
  const files = [];
  for (const file of names) {
    files.push({ name: path.basename(file), bytes: new Uint8Array(await fs.readFile(file)) });
  }
  return files;
}

function vcardText(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxFileSize
      || !/^BEGIN:VCARD\r?\n/i.test(value) || !/\r?\nEND:VCARD\r?\n?$/i.test(value)) {
    throw new Error('VCF пуст, повреждён или слишком велик.');
  }
  return value;
}

async function saveVcf(name, text) {
  const filtered = typeof name === 'string' ? name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100) : '';
  const filename = filtered.toLowerCase().endsWith('.vcf') ? filtered : (filtered || 'contacts') + '.vcf';
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Сохранить контакты',
    defaultPath: path.join(app.getPath('downloads'), filename),
    filters: [{ name: 'Контакты vCard', extensions: ['vcf'] }],
  });
  if (result.canceled || !result.filePath) return { saved: false };
  const contents = vcardText(text);
  const tempFile = path.join(path.dirname(result.filePath), '.perelet-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(tempFile, contents, { encoding: 'utf8', flag: 'wx', flush: true });
    await fs.rename(tempFile, result.filePath);
  } catch {
    await fs.unlink(tempFile).catch(() => {});
    throw new Error('Не удалось сохранить VCF. Проверьте свободное место и права на папку.');
  }
  return { saved: true, name: path.basename(result.filePath) };
}

function dataPath(filename) {
  return path.join(app.getPath('userData'), filename);
}

async function readState(filename, fallback) {
  let encrypted;
  try {
    encrypted = await fs.readFile(dataPath(filename));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error('Не удалось прочитать данные приложения.');
  }
  try {
    const { result } = await safeStorage.decryptStringAsync(encrypted);
    return JSON.parse(result);
  } catch {
    throw new Error('Windows не смогла открыть сохранённые данные для этой учётной записи.');
  }
}

async function writeState(filename, data) {
  const serialized = JSON.stringify(data);
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > maxStateSize) {
    throw new Error('Сеанс слишком велик для сохранения.');
  }
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('Шифрование Windows недоступно. Сохраните контакты в VCF.');
  }
  const directory = app.getPath('userData');
  await fs.mkdir(directory, { recursive: true });
  const destination = dataPath(filename);
  const tempFile = path.join(directory, filename + '.' + randomUUID() + '.tmp');
  const encrypted = await safeStorage.encryptStringAsync(serialized);
  try {
    await fs.writeFile(tempFile, encrypted, { flag: 'wx' });
    await fs.rename(tempFile, destination);
  } finally {
    await fs.unlink(tempFile).catch(() => {});
  }
  return true;
}

function scheduleSession(action) {
  const result = sessionQueue.then(action);
  sessionQueue = result.catch(() => {});
  return result;
}

function appendHistory(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || JSON.stringify(entry).length > 4096) {
    throw new Error('Некорректная запись истории.');
  }
  const result = historyQueue.then(async () => {
    const entries = await readState('history.bin', []);
    await writeState('history.bin', [entry, ...entries].slice(0, 100));
    return true;
  });
  historyQueue = result.catch(() => {});
  return result;
}

async function openSupport(topic) {
  if (topic === 'docs' || topic === 'ios-helper') {
    const helpPath = topic === 'docs' ? path.join(__dirname, 'guide.txt')
      : path.join(process.resourcesPath, 'tools', 'ios-helper');
    const failure = await shell.openPath(helpPath);
    if (failure) throw new Error('Не удалось открыть. Инструкция находится в папке приложения.');
    return true;
  }
  const url = supportUrls.get(topic);
  if (!url) throw new Error('Эта ссылка недоступна.');
  await shell.openExternal(url);
  return true;
}

async function chooseTool(kind) {
  const toolName = toolNames.get(kind);
  if (!toolName) throw new Error('Выберите adb.exe для Android.');
  if (usbWritePending) throw new Error('Дождитесь окончания записи на iPhone.');
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Выбрать ' + toolName,
    defaultPath: toolPaths[kind] || undefined,
    filters: [{ name: toolName, extensions: ['exe'] }],
    properties: ['openFile'],
  });
  if (picked.canceled || !picked.filePaths[0]) return { selected: false };
  const filename = picked.filePaths[0];
  if (path.basename(filename).toLowerCase() !== toolName.toLowerCase() || !(await fs.stat(filename)).isFile()) {
    throw new Error('Укажите файл ' + toolName + '.');
  }
  const updated = pathsQueue.then(async () => {
    const next = { ...toolPaths, [kind]: filename };
    await writeState('device-tools.bin', next);
    toolPaths = next;
  });
  pathsQueue = updated.catch(() => {});
  await updated;
  return { selected: true, name: toolName };
}

function registerCommands() {
  const devices = createDeviceServices({ app, getToolPaths: () => toolPaths });
  const commands = {
    status: () => devices.status(),
    readAndroid: () => devices.readAndroid(),
    installAndroid: () => devices.installAndroid(),
    readIphone: () => devices.readIphone(),
    connectIphone: (method, credentials) => devices.connectIphone(method, credentials),
    disconnectIphone: () => devices.disconnectIphone(),
    writeIphone: async (text) => {
      if (usbWritePending) throw new Error('Дождитесь окончания записи на iPhone.');
      usbWritePending = true;
      try {
        return await devices.writeIphone(vcardText(text), (verified, total) => {
          if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isCrashed()) return;
          mainWindow.setProgressBar(verified / total);
          mainWindow.webContents.send('contacts:write-progress', verified, total);
        });
      } finally {
        usbWritePending = false;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setProgressBar(-1);
          if (mainWindow.webContents.isCrashed()) {
            dialog.showErrorBox(title, 'Во время переноса окно закрылось. Перед новой записью перечитайте адресную книгу и сравните списки.');
            app.quit();
          }
        }
      }
    },
    openTelegramExport: () => devices.openTelegramExport(),
    readTelegram: () => devices.readTelegram(),
    chooseTool,
    chooseFiles,
    saveVcf,
    loadSession: () => scheduleSession(() => readState('transfer.bin', null)),
    saveSession: (data) => scheduleSession(() => writeState('transfer.bin', data)),
    clearSession: () => scheduleSession(async () => {
      await fs.unlink(dataPath('transfer.bin')).catch((error) => {
        if (error.code !== 'ENOENT') throw new Error('Не удалось удалить сохранённый сеанс.');
      });
      return true;
    }),
    loadHistory: async () => {
      await historyQueue;
      return readState('history.bin', []);
    },
    appendHistory,
    openSupport,
  };
  for (const [command, run] of Object.entries(commands)) {
    ipcMain.handle('contacts:' + command, async (event, ...args) => {
      const source = event.senderFrame;
      if (!mainWindow || source !== mainWindow.webContents.mainFrame || !isAppPage(source.url)) {
        return { ok: false, message: 'Источник действия не подтверждён.' };
      }
      try {
        return { ok: true, value: await run(...args) };
      } catch (error) {
        return { ok: false, message: typeof error?.message === 'string' ? error.message : 'Операцию не удалось завершить.' };
      }
    });
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    nativeTheme.themeSource = 'dark';
    protocol.handle('contactdesk', serveAsset);
    const deviceTools = await readState('device-tools.bin', {}).catch(() => ({}));
    if (typeof deviceTools?.adb === 'string') toolPaths = { adb: deviceTools.adb };
    registerCommands();
    createWindow();
  }).catch(() => {
    dialog.showErrorBox(title, 'Приложение не смогло запуститься.');
    app.quit();
  });
}
app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (usbWritePending) return event.preventDefault();
  if (stateWritesFinished) return;
  event.preventDefault();
  if (finishingStateWrites) return;
  finishingStateWrites = true;
  Promise.allSettled([sessionQueue, historyQueue, pathsQueue]).then(() => {
    stateWritesFinished = true;
    app.quit();
  });
});
