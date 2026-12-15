'use strict';

const { execFile, spawn } = require('node:child_process');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');

const execute = promisify(execFile);
const maximumBytes = 96 * 1024 * 1024;
const loopback = '127.0.0.1';

function under(directory, ...parts) {
  return directory ? path.join(directory, ...parts) : null;
}

async function firstFile(candidates) {
  for (const candidate of candidates) {
    if (!candidate || !path.isAbsolute(candidate) || /[\\/]WindowsApps[\\/]/i.test(candidate)) continue;
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch {
      // Check other installations.
    }
  }
  return null;
}

function onPath(filename) {
  return (process.env.PATH || '').split(path.delimiter)
    .map((directory) => under(directory.replace(/^"|"$/g, ''), filename));
}

async function findPython() {
  const candidates = [
    { file: under(process.resourcesPath, 'tools', 'telegram-runtime', 'python.exe'), args: [] },
    { file: process.env.CONTACTDESK_PYTHON, args: [] },
    { file: under(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312', 'python.exe'), args: [] },
    { file: await firstFile(onPath('python.exe')), args: [] },
    { file: await firstFile([under(process.env.WINDIR, 'py.exe'), ...onPath('py.exe')]), args: ['-3.12'] },
  ];
  for (const candidate of candidates) {
    if (!await firstFile([candidate.file])) continue;
    try {
      await execute(candidate.file, [...candidate.args, '-I', '-B', '-c', 'import telethon'], {
        timeout: 6000, windowsHide: true,
      });
      return candidate;
    } catch {
      // The bundled runtime and supported local Python installations can be used interchangeably.
    }
  }
  return null;
}

function parseResult(text) {
  const { contacts } = JSON.parse(text);
  if (!Array.isArray(contacts?.list)) throw new Error('Invalid Telegram contact data');
  const savedPhoneStatus = contacts.saved_phone_status === 'complete' ? 'complete' : 'partial';
  const seconds = contacts.saved_phone_wait_seconds;
  const savedPhoneWaitSeconds = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0;
  return { name: 'Telegram', text, empty: contacts.list.length === 0, savedPhoneStatus, savedPhoneWaitSeconds };
}

function receiveContacts(attempt, accept) {
  const tokenLine = Buffer.from(attempt.token + '\n', 'ascii');
  return net.createServer({ allowHalfOpen: true }, (socket) => {
    if (attempt.received) {
      socket.destroy();
      return;
    }
    attempt.sockets.add(socket);
    socket.setTimeout(30000, () => socket.destroy());
    socket.once('close', () => attempt.sockets.delete(socket));
    socket.on('error', () => {});

    let prefix = Buffer.alloc(0);
    let receivedBytes = 0;
    const chunks = [];
    socket.on('data', (data) => {
      if (prefix.length < tokenLine.length) {
        const remaining = tokenLine.length - prefix.length;
        prefix = Buffer.concat([prefix, data.subarray(0, remaining)]);
        if (prefix.length < tokenLine.length) return;
        if (!timingSafeEqual(prefix, tokenLine)) {
          socket.destroy();
          return;
        }
        data = data.subarray(remaining);
      }
      receivedBytes += data.length;
      if (receivedBytes > maximumBytes) {
        socket.destroy();
        return;
      }
      if (data.length) chunks.push(data);
    });
    socket.once('end', () => {
      if (attempt.received || prefix.length !== tokenLine.length || !timingSafeEqual(prefix, tokenLine) || !receivedBytes) {
        socket.destroy();
        return;
      }
      try {
        const data = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, receivedBytes));
        if (accept(parseResult(data))) {
          socket.end('OK\n');
          return;
        }
      } catch {
        // The helper reports delivery failure when a response is invalid.
      }
      socket.destroy();
    });
  });
}

function launchTerminal(python, script, port, token) {
  const quote = (value) => "'" + value.replace(/'/g, "''") + "'";
  const args = [...python.args, '-I', '-B', '-X', 'utf8', script, '--desktop-port', String(port), '--desktop-token', token];
  const commandText = '& ' + quote(python.file) + ' ' + args.map(quote).join(' ')
    + '\n$result = $LASTEXITCODE\nif ($result -ne 0) { Read-Host "Нажмите Enter, чтобы закрыть окно" }\nexit $result';
  const encoded = Buffer.from(commandText, 'utf16le').toString('base64');
  const cmd = under(process.env.SystemRoot, 'System32', 'cmd.exe') || 'cmd.exe';
  const terminal = under(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') || 'powershell.exe';
  const launch = 'start "" /wait "' + terminal + '" -NoProfile -NoLogo -EncodedCommand ' + encoded;
  return spawn(cmd, ['/d', '/s', '/c', launch], {
    windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore',
  });
}

function createTelegramServices({ app }) {
  let active;
  let cache;
  let version = 0;
  let failed = false;

  function findHelper() {
    return firstFile([
      under(process.resourcesPath, 'app', 'telegram_export.py'),
      path.join(app.getAppPath(), 'telegram_export.py'),
      path.join(__dirname, '..', 'telegram_export.py'),
    ]);
  }

  function finish(attempt) {
    if (active !== attempt) return;
    active = undefined;
    failed = !attempt.received;
    if (attempt.server?.listening) attempt.server.close();
    for (const socket of attempt.sockets) socket.destroy();
  }

  app.once?.('before-quit', () => {
    if (active) finish(active);
  });

  async function telegramStatus() {
    const fields = { version, canRead: Boolean(cache), canExport: !active, savedPhoneStatus: cache?.savedPhoneStatus };
    if (active && !active.received) {
      const detail = cache
        ? 'Обновление в процессе. Предыдущий список доступен.'
        : 'Завершите вход в Telegram в открытом окне.';
      return { state: 'unauthorized', detail, ...fields };
    }
    if (cache) {
      let detail = 'Контакты Telegram готовы для сравнения.';
      if (cache.savedPhoneStatus === 'partial') {
        const seconds = cache.savedPhoneWaitSeconds;
        detail = seconds
          ? 'Контакты аккаунта готовы. Telegram отложил выгрузку сохранённых номеров на ' + seconds + ' с. Можно добавить их из JSON.'
          : 'Контакты аккаунта готовы. Дополните сохранённые номера из JSON Telegram Desktop.';
      }
      if (failed) detail = 'Обновление не завершилось. Используется предыдущий список. ' + detail;
      return { state: 'ready', detail, ...fields };
    }
    if (failed) return { state: 'error', detail: 'Вход или выгрузка не завершились. Повторите вход либо выберите JSON.', ...fields };
    if (!await findHelper()) {
      return { state: 'setup', detail: 'Загрузите JSON или восстановите комплект приложения Telegram.', ...fields, canExport: false };
    }
    return { state: 'missing', detail: 'Войдите в Telegram через помощник или загрузите JSON.', ...fields };
  }

  async function openTelegramExport() {
    if (active) return { message: 'Окно входа уже открыто. Завершите вход или закройте окно.' };
    const attempt = { token: randomBytes(24).toString('hex'), sockets: new Set(), received: false };
    active = attempt;
    try {
      const [python, script] = await Promise.all([findPython(), findHelper()]);
      if (active !== attempt) throw new Error('Выгрузка Telegram отменена.');
      if (!script) throw new Error('Помощник Telegram недоступен. Добавьте JSON из Telegram Desktop.');
      if (!python) throw new Error('Среда Python для Telegram не найдена. Распакуйте приложение целиком или выберите JSON.');
      const server = receiveContacts(attempt, (result) => {
        if (active !== attempt || attempt.received) return false;
        version += 1;
        cache = { ...result, version };
        attempt.received = true;
        failed = false;
        server.close();
        return true;
      });
      attempt.server = server;
      server.maxConnections = 4;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, loopback, resolve);
      });
      const child = launchTerminal(python, script, server.address().port, attempt.token);
      child.once('close', () => finish(attempt));
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', () => reject(new Error('Не удалось открыть PowerShell для входа в Telegram.')));
      });
      return { message: 'Введите данные в окне Telegram. Контакты появятся в приложении автоматически.' };
    } catch (error) {
      finish(attempt);
      throw error;
    }
  }

  async function readTelegram() {
    if (!cache) throw new Error('Контакты Telegram ещё не загружены. Завершите вход или выберите JSON.');
    return cache;
  }

  return { telegramStatus, openTelegramExport, readTelegram };
}

module.exports = { createTelegramServices };
