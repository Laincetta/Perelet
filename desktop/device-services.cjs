'use strict';

const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { createTelegramServices } = require('./telegram-services.cjs');
const { createIphoneServices } = require('./iphone-services.cjs');

const execute = promisify(execFile);
const helperPackage = 'app.contactdesk.exporter';
const maximumBytes = 96 * 1024 * 1024;

function state(state, detail, extra = {}) {
  return { state, detail, ...extra };
}

async function existing(list) {
  for (const entry of list) {
    if (typeof entry !== 'string' || !path.isAbsolute(entry)) continue;
    try {
      if ((await fs.stat(entry)).isFile()) return entry;
    } catch {
      // Check other standard installations.
    }
  }
  return null;
}

function joinIf(directory, ...parts) {
  return directory ? path.join(directory, ...parts) : null;
}

async function run(binary, args, timeout = 12000) {
  return execute(binary, args, { timeout, maxBuffer: maximumBytes, windowsHide: true });
}

function createDeviceServices({ app, getToolPaths = () => ({}) }) {
  const resources = process.resourcesPath || '';
  const appPath = app.getAppPath();
  const { telegramStatus, openTelegramExport, readTelegram } = createTelegramServices({ app });
  const { connectIphone, disconnectIphone, iphoneStatus, readIphone, writeIphone } = createIphoneServices();
  let androidBusy = false;

  function localFile(name, extra = []) {
    return existing([
      joinIf(resources, name), joinIf(resources, 'tools', name), joinIf(resources, 'app', name),
      path.join(appPath, name), path.join(__dirname, name), path.join(__dirname, '..', name), ...extra,
    ]);
  }

  function pathTool(name, candidates) {
    return existing([...candidates, ...(process.env.PATH || '').split(path.delimiter).map((part) => joinIf(part.replace(/^"|"$/g, ''), name))]);
  }

  async function adbTool() {
    const configured = await getToolPaths();
    return (await existing([process.env.CONTACTDESK_ADB, configured?.adb])) || (await localFile('adb.exe', [
      joinIf(resources, 'platform-tools', 'adb.exe'), joinIf(resources, 'tools', 'platform-tools', 'adb.exe'),
      joinIf(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe'),
      joinIf(process.env.ANDROID_SDK_ROOT, 'platform-tools', 'adb.exe'),
      joinIf(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
      joinIf(process.env.LOCALAPPDATA, 'PrivacyDeskAndroidBuild', 'sdk', 'platform-tools', 'adb.exe'),
    ])) || pathTool('adb.exe', []);
  }

  async function androidTarget() {
    const tool = await adbTool();
    if (!tool) return state('setup', 'Нужны Android Platform Tools. Укажите adb.exe и включите отладку по USB на Android.', { missingTool: 'adb' });
    let output;
    try {
      output = await run(tool, ['devices', '-l']);
    } catch {
      return state('error', 'ADB не ответил. Проверьте Android Platform Tools и USB-кабель.');
    }
    const attached = output.stdout.split(/\r?\n/)
      .map((line) => /^(\S+)\s+(device|offline|unauthorized|recovery|sideload|bootloader)(?:\s|$)/.exec(line))
      .filter((item) => item && !item[1].startsWith('emulator-') && !item[1].includes(':')
        && !item[1].endsWith('._adb-tls-connect._tcp'))
      .filter((item) => /^[\w.-]{1,128}$/.test(item[1]));
    if (attached.length > 1) return state('multiple', 'Оставьте подключённым один Android.');
    if (!attached.length) return state('missing', 'Подключите Android по USB и включите отладку по USB.');
    const [, serial, deviceState] = attached[0];
    if (deviceState !== 'device') return state('unauthorized', 'Разблокируйте Android, разрешите отладку по USB и проверьте режим USB.');
    return state('ready', 'Android подключён по USB.', { serial, tool });
  }

  async function helperInstalled(target) {
    try {
      const check = await run(target.tool, ['-s', target.serial, 'shell', 'pm', 'path', helperPackage]);
      return check.stdout.split(/\r?\n/).some((line) => line.startsWith('package:'));
    } catch {
      return false;
    }
  }

  async function androidStatus() {
    const target = await androidTarget();
    if (target.state !== 'ready') return target;
    if (await helperInstalled(target)) return state('ready', target.detail);
    const apk = await helperFile();
    return state('setup', 'Android подключён. Установите помощник для чтения контактов.', { canInstall: Boolean(apk) });
  }

  async function helperFile() {
    return localFile('contactdesk-android.apk', [
      joinIf(resources, 'android', 'contactdesk-android.apk'),
      path.join(__dirname, 'android', 'contactdesk-android.apk'),
      path.join(__dirname, 'android-helper', 'contact-bridge.apk'),
    ]);
  }

  async function installAndroid() {
    const target = await androidTarget();
    if (target.state !== 'ready') throw new Error(target.detail);
    const apk = await helperFile();
    if (!apk) throw new Error('Файл Android-помощника не найден рядом с приложением.');
    try {
      const output = await run(target.tool, ['-s', target.serial, 'install', '-r', apk], 90000);
      if (!/^Success$/m.test(output.stdout.trim()) || !(await helperInstalled(target))) throw new Error('setup');
    } catch {
      throw new Error('Установка Android-помощника не завершилась. Разблокируйте телефон и подтвердите установку по USB.');
    }
    return { message: 'Помощник установлен. При первом чтении разрешите доступ к контактам на Android.' };
  }

  async function readAndroid() {
    if (androidBusy) throw new Error('Чтение контактов Android уже выполняется.');
    androidBusy = true;
    try {
      const target = await androidTarget();
      if (target.state !== 'ready') throw new Error(target.detail);
      if (!(await helperInstalled(target))) throw new Error('Сначала установите помощник на Android в разделе подключения.');
      const call = (args, timeout) => run(target.tool, ['-s', target.serial, ...args], timeout);
      const currentUser = await call(['shell', 'am', 'get-current-user']);
      if (currentUser.stdout.trim() !== '0') throw new Error('На Android переключитесь на основной пользовательский профиль.');
      const nonce = randomBytes(16).toString('hex');
      const filename = 'files/contact-' + nonce;
      const readPrivate = (extension) => call(['exec-out', 'run-as', helperPackage, 'cat', filename + extension], 4000)
        .then(({ stdout }) => stdout).catch(() => '');
      try {
        const command = await call(['shell', 'am', 'start', '-n', helperPackage + '/.MainActivity', '--es', 'request', nonce], 10000);
        if (/error|exception/i.test(command.stdout + command.stderr)) {
          throw new Error('Не удалось открыть Android-помощник. Разблокируйте Android и проверьте установку приложения.');
        }
        const expires = Date.now() + 55000;
        while (Date.now() < expires) {
          const vcf = await readPrivate('.vcf');
          if (vcf.trimStart().startsWith('BEGIN:VCARD')) {
            return { name: 'Android · USB', text: vcf };
          }
          const failure = (await readPrivate('.error')).trim();
          if (failure === 'EMPTY_CONTACTS') return { name: 'Android · USB', text: '', empty: true };
          if (failure === 'PERMISSION_DENIED') throw new Error('На Android разрешите помощнику доступ к контактам и обновите чтение.');
          if (failure === 'EXPORT_FAILED') throw new Error('Android-помощник не смог прочитать контакты. Попробуйте загрузить VCF.');
          if (failure === 'EXPORT_BUSY') throw new Error('Android-помощник занят. Завершите предыдущий запрос и повторите чтение.');
          await delay(700);
        }
        throw new Error('Ответ Android не получен. Разблокируйте телефон и подтвердите доступ к контактам.');
      } finally {
        await call(['exec-out', 'run-as', helperPackage, 'rm', '-f', filename + '.vcf', filename + '.error'], 4000).catch(() => {});
      }
    } finally {
      androidBusy = false;
    }
  }

  async function status() {
    const [android, iphone, telegram] = await Promise.all([androidStatus(), iphoneStatus(), telegramStatus()]);
    return { android, iphone, telegram };
  }

  return { status, installAndroid, readAndroid, connectIphone, disconnectIphone, readIphone, writeIphone, openTelegramExport, readTelegram };
}

module.exports = { createDeviceServices };
