'use strict';

const http = require('node:http');
const net = require('node:net');
const { createHash } = require('node:crypto');

const muxPort = 27015;
const helperPort = 41920;
const muxHeaderLength = 16;
const muxMessageLimit = 1024 * 1024;
const contactLimit = 48 * 1024 * 1024;
const jsonLimit = 64 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

class UsbError extends Error {
  constructor(state, message) {
    super(message);
    this.state = state;
  }
}

function unexpectedMuxReply() {
  return new UsbError('error', 'Служба Apple вернула неизвестный ответ USB. Переподключите iPhone и обновите статус.');
}

function decodeXmlText(text) {
  if (/&(?!amp;|lt;|gt;|quot;|apos;)/.test(text)) throw unexpectedMuxReply();
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => entities[key]);
}

function parseMuxPlist(bytes) {
  const xml = decoder.decode(bytes).trim()
    .replace(/^<\?xml\s+version="1\.0"(?:\s+encoding="UTF-8")?\s*\?>\s*/i, '')
    .replace(/^<!DOCTYPE\s+plist\s+PUBLIC\s+"-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN"\s+"https?:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd"\s*>\s*/, '');
  const tokens = xml.match(/<[^>]*>|[^<]+/g) || [];
  if (tokens.join('') !== xml) throw unexpectedMuxReply();
  let cursor = 0;
  const peek = () => {
    while (cursor < tokens.length && !tokens[cursor].trim()) cursor += 1;
    return tokens[cursor];
  };
  const take = (expected) => {
    if (peek() !== expected) throw unexpectedMuxReply();
    cursor += 1;
  };
  const scalar = (type) => {
    take('<' + type + '>');
    let value = '';
    if (tokens[cursor] !== undefined && !tokens[cursor].startsWith('<')) value = tokens[cursor++];
    take('</' + type + '>');
    return decodeXmlText(value);
  };
  function value(depth) {
    if (depth > 20) throw unexpectedMuxReply();
    const tag = peek();
    if (tag === '<dict>') {
      cursor += 1;
      const dict = Object.create(null);
      while (peek() !== '</dict>') {
        const key = scalar('key');
        if (Object.hasOwn(dict, key)) throw unexpectedMuxReply();
        dict[key] = value(depth + 1);
      }
      cursor += 1;
      return dict;
    }
    if (tag === '<array>') {
      cursor += 1;
      const array = [];
      while (peek() !== '</array>') array.push(value(depth + 1));
      cursor += 1;
      return array;
    }
    if (/^<(true|false)\s*\/>$/.test(tag)) {
      cursor += 1;
      return tag.startsWith('<true');
    }
    if (/^<(dict|array|string|data)\s*\/>$/.test(tag)) {
      cursor += 1;
      if (tag.startsWith('<dict')) return Object.create(null);
      if (tag.startsWith('<array')) return [];
      return '';
    }
    if (tag === '<integer>') {
      const n = scalar('integer');
      if (!/^-?\d+$/.test(n.trim()) || !Number.isSafeInteger(Number(n))) throw unexpectedMuxReply();
      return Number(n);
    }
    const scalarTag = /^<(string|data|date|real)>$/.exec(tag);
    if (scalarTag) return scalar(scalarTag[1]);
    throw unexpectedMuxReply();
  }
  take('<plist version="1.0">');
  const result = value(0);
  take('</plist>');
  if (peek() !== undefined || !result || typeof result !== 'object' || Array.isArray(result)) throw unexpectedMuxReply();
  return result;
}

// The v1 property-list header and port byte order are described in libusbmuxd.
// Only ListDevices and a connection to this app's own loopback port are used.
function muxRequest(type, deviceId) {
  const port = ((helperPort & 0xFF) << 8) | (helperPort >> 8);
  const connectFields = type === 'Connect'
    ? '<key>DeviceID</key><integer>' + deviceId + '</integer><key>PortNumber</key><integer>' + port + '</integer>'
    : '';
  const xml = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    + '<plist version="1.0"><dict><key>MessageType</key><string>' + type + '</string>'
    + '<key>ClientVersionString</key><string>ContactDesk 1</string>'
    + '<key>ProgName</key><string>ContactDesk</string><key>kLibUSBMuxVersion</key><integer>3</integer>'
    + connectFields + '</dict></plist>';
  const body = Buffer.from(xml);
  const header = Buffer.alloc(muxHeaderLength);
  header.writeUInt32LE(muxHeaderLength + body.length, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(8, 8);
  header.writeUInt32LE(1, 12);
  return Buffer.concat([header, body]);
}

function muxExchange(type, deviceId) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: muxPort, family: 4 });
    const chunks = [];
    let received = 0;
    let length;
    let settled = false;
    const timer = setTimeout(() => fail(new UsbError('error', 'Служба Apple долго не отвечает. Проверьте подключение iPhone.')), 5000);
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
    };
    function fail(error) {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    }
    function onConnect() {
      socket.write(muxRequest(type, deviceId));
    }
    function onClose() {
      fail(new UsbError('error', 'Связь со службой Apple прервалась. Проверьте кабель и разблокируйте iPhone.'));
    }
    function onData(chunk) {
      chunks.push(chunk);
      received += chunk.length;
      if (received > muxMessageLimit) return fail(unexpectedMuxReply());
      if (received < muxHeaderLength) return;
      if (length === undefined) {
        const header = Buffer.concat(chunks, muxHeaderLength);
        length = header.readUInt32LE(0);
        if (length < muxHeaderLength || length > muxMessageLimit
            || header.readUInt32LE(4) !== 1 || header.readUInt32LE(8) !== 8 || header.readUInt32LE(12) !== 1) {
          return fail(unexpectedMuxReply());
        }
      }
      if (received > length) return fail(unexpectedMuxReply());
      if (received < length) return;
      try {
        const data = Buffer.concat(chunks, received);
        const result = parseMuxPlist(data.subarray(muxHeaderLength));
        if (type === 'Connect' && (result.MessageType !== 'Result' || result.Number !== 0)) {
          if (result.MessageType !== 'Result' || !Number.isInteger(result.Number)) return fail(unexpectedMuxReply());
          return fail(new UsbError('setup', 'Откройте помощник на разблокированном iPhone. Если телефон просит подтверждение, нажмите «Доверять».'));
        }
        settled = true;
        cleanup();
        if (type === 'Connect') {
          socket.pause();
          resolve(socket);
        } else {
          socket.destroy();
          resolve(result);
        }
      } catch {
        fail(unexpectedMuxReply());
      }
    }
    socket.once('connect', onConnect);
    socket.on('data', onData);
    socket.once('close', onClose);
    socket.on('error', (error) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'EACCES') {
        fail(new UsbError('setup', 'Установите «Устройства Apple» из Microsoft Store и подключите разблокированный iPhone.'));
      } else {
        onClose();
      }
    });
  });
}

async function connectedDevice() {
  const { DeviceList } = await muxExchange('ListDevices');
  if (!Array.isArray(DeviceList) || DeviceList.some((entry) => !entry?.Properties || typeof entry.Properties.ConnectionType !== 'string')) {
    throw unexpectedMuxReply();
  }
  const wired = DeviceList.filter((entry) => entry.Properties.ConnectionType === 'USB');
  if (wired.length === 0) throw new UsbError('missing', 'Подключите iPhone к компьютеру кабелем передачи данных.');
  if (wired.length !== 1) throw new UsbError('error', 'Оставьте подключённым только один iPhone, затем повторите операцию.');
  const entry = wired[0];
  const id = entry.DeviceID ?? entry.Properties.DeviceID;
  const serial = entry.Properties.SerialNumber;
  if (!Number.isInteger(id) || id < 1 || id > 0xFFFFFFFF || (entry.Properties.DeviceID !== undefined && entry.Properties.DeviceID !== id)
      || typeof serial !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{8}-[0-9a-f]{16})$/i.test(serial)) {
    throw unexpectedMuxReply();
  }
  return { id, targetKey: 'usb-' + createHash('sha256').update(serial.toUpperCase()).digest('hex') };
}

function helperError(statusCode) {
  if (statusCode === 401) throw new UsbError('unauthorized', 'Код помощника изменился или введён неверно. Введите новый код с экрана iPhone.');
  if (statusCode === 403) throw new UsbError('unauthorized', 'Дайте помощнику полный доступ к контактам iPhone и повторите подключение.');
  if (statusCode === 409 || statusCode === 412 || statusCode === 428) {
    throw new UsbError('error', 'Контакты iPhone изменились. Прочитайте их ещё раз перед переносом.');
  }
  if (statusCode === 413) throw new UsbError('error', 'Список контактов слишком велик для передачи через помощник.');
  if (statusCode === 404) throw new UsbError('setup', 'Откройте актуальную версию помощника на iPhone.');
  throw new UsbError('error', 'Помощник iPhone не подтвердил операцию. Проверьте его экран и повторите сравнение.');
}

async function helperRequest(device, code, method, path, body, etag) {
  const socket = await muxExchange('Connect', device.id);
  return new Promise((resolve, reject) => {
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => socket;
    const headers = { 'Authorization': 'Bearer ' + code, 'Connection': 'close' };
    const expectVCard = method === 'GET' && path === '/contacts';
    const limit = expectVCard ? contactLimit : jsonLimit;
    if (body) {
      headers['Content-Type'] = 'text/vcard; charset=utf-8';
      headers['Content-Length'] = body.length;
    }
    if (etag) headers['If-Match'] = etag;
    let request;
    let settled = false;
    const timer = setTimeout(() => finish(new UsbError('error', 'Помощник iPhone не успел ответить. Оставьте приложение открытым и повторите сравнение.')), 45000);
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      agent.destroy();
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    }
    function responseError() {
      finish(new UsbError('error', 'Получен неполный или некорректный ответ от помощника iPhone. Повторите сравнение.'));
    }
    try {
      request = http.request({
        host: '127.0.0.1', port: helperPort, path, method, headers, agent, maxHeaderSize: 16384,
      }, (response) => {
        if (response.statusCode !== 200) {
          try { helperError(response.statusCode); } catch (error) { finish(error); }
          return;
        }
        const contentType = (response.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
        if (contentType !== (expectVCard ? 'text/vcard' : 'application/json')) return responseError();
        const declared = response.headers['content-length'];
        if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) return responseError();
        const chunks = [];
        let length = 0;
        response.on('data', (chunk) => {
          length += chunk.length;
          if (length > limit) responseError();
          else chunks.push(chunk);
        });
        response.once('error', responseError);
        response.once('aborted', responseError);
        response.once('end', () => {
          if (settled) return;
          try {
            if (!response.complete || (declared !== undefined && Number(declared) !== length)) return responseError();
            const text = decoder.decode(Buffer.concat(chunks, length));
            const tag = response.headers.etag;
            if (expectVCard && !/^"[a-f\d]{64}"$/.test(tag)) return responseError();
            finish(null, expectVCard ? { text, etag: tag } : JSON.parse(text));
          } catch {
            responseError();
          }
        });
      });
      request.once('error', responseError);
      request.end(body);
      socket.resume();
    } catch {
      responseError();
    }
  });
}

function cardsIn(text) {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  const cards = normalized.split(/(?=^BEGIN:VCARD[ \t]*$)/im).map((part) => part.trim());
  if (!cards.every((card) => /^BEGIN:VCARD[ \t]*\n(?:[^\n]*\n)+END:VCARD$/i.test(card)
      && !/^END:VCARD\s*\n/im.test(card))) {
    throw new UsbError('error', 'Не удалось прочитать карточки vCard от помощника iPhone.');
  }
  return cards;
}

function fingerprint(cards) {
  const hash = createHash('sha256');
  const canonical = cards.map((card) => card.replace(/\n[ \t]/g, '').replace(/^(?:REV|PRODID)[;:][^\n]*\n/gim, ''));
  for (const card of canonical.sort()) hash.update(card).update('\n');
  return hash.digest('hex');
}

function pairingCode(input) {
  const code = typeof input === 'string' ? input.trim().toUpperCase().replace(/^([A-Z\d]{4})-([A-Z\d]{4})$/, '$1$2') : '';
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(code)) throw new UsbError('setup', 'Введите код из восьми символов с экрана помощника iPhone.');
  return code;
}

function createIphoneUsb() {
  let paired;
  let lastSnapshot;
  let busy = false;

  async function perform(action) {
    if (busy) throw new UsbError('error', 'Операция с iPhone уже выполняется.');
    busy = true;
    try { return await action(); } finally { busy = false; }
  }

  function requirePaired(device) {
    if (!paired || device.targetKey !== paired.targetKey) {
      throw new UsbError('unauthorized', 'Откройте помощник на этом iPhone и введите его код на компьютере.');
    }
    return paired.code;
  }

  async function checkHelper(device, code) {
    const result = await helperRequest(device, code, 'GET', '/status');
    if (!result || result.ready !== true || result.version !== 1) {
      throw new UsbError('error', 'Помощник не подтвердил доступ к контактам. Проверьте разрешение и версию приложения на iPhone.');
    }
  }

  async function connect(input) {
    return perform(async () => {
      const code = pairingCode(input);
      const device = await connectedDevice();
      await checkHelper(device, code);
      paired = { code, targetKey: device.targetKey };
      lastSnapshot = undefined;
      return { message: 'Помощник iPhone подключён по USB.' };
    });
  }

  async function disconnect() {
    return perform(async () => {
      paired = undefined;
      lastSnapshot = undefined;
      return { message: 'Соединение с помощником iPhone закрыто.' };
    });
  }

  async function status() {
    try {
      const device = await connectedDevice();
      if (!paired) {
        return { state: 'setup', detail: 'Откройте помощник на iPhone и введите показанный код.', mode: 'usb' };
      }
      await checkHelper(device, requirePaired(device));
      return { state: 'ready', detail: 'Контакты iPhone доступны по USB.', mode: 'usb' };
    } catch (error) {
      const { state = 'error', message = 'Проверьте USB-подключение iPhone.' } = error;
      return { state, detail: message, mode: 'usb' };
    }
  }

  async function readIphone() {
    return perform(async () => {
      lastSnapshot = undefined;
      const device = await connectedDevice();
      const response = await helperRequest(device, requirePaired(device), 'GET', '/contacts');
      const cards = cardsIn(response.text);
      lastSnapshot = { targetKey: device.targetKey, fingerprint: fingerprint(cards), etag: response.etag };
      return { name: 'iPhone · USB', text: response.text, empty: cards.length === 0, targetKey: device.targetKey };
    });
  }

  async function writeIphone(vcfText) {
    return perform(async () => {
      if (typeof vcfText !== 'string' || Buffer.byteLength(vcfText) > contactLimit) {
        throw new UsbError('error', 'Размер файла контактов превышает допустимый.');
      }
      const count = cardsIn(vcfText).length;
      if (count === 0 || !lastSnapshot) throw new UsbError('setup', 'Сначала прочитайте контакты iPhone и проверьте список для переноса.');
      const device = await connectedDevice();
      if (lastSnapshot.targetKey !== device.targetKey) {
        throw new UsbError('error', 'Подключён другой iPhone. Сравните контакты заново.');
      }
      const code = requirePaired(device);
      const snapshot = lastSnapshot;
      lastSnapshot = undefined;
      const current = await helperRequest(device, code, 'GET', '/contacts');
      if (snapshot.etag !== current.etag || snapshot.fingerprint !== fingerprint(cardsIn(current.text))) {
        throw new UsbError('error', 'Контакты iPhone изменились. Сравните списки заново.');
      }
      const verified = await connectedDevice();
      if (verified.id !== device.id || verified.targetKey !== device.targetKey) {
        throw new UsbError('error', 'Подключение iPhone изменилось. Сравните списки заново.');
      }
      const result = await helperRequest(verified, code, 'POST', '/contacts', Buffer.from(vcfText), current.etag);
      if (!result || !Number.isInteger(result.added) || result.added < 0 || result.added > count) {
        throw new UsbError('error', 'Помощник не подтвердил количество записанных контактов. Прочитайте iPhone повторно перед новой попыткой.');
      }
      if (result.added !== count) {
        throw new UsbError('error', 'Помощник подтвердил добавление ' + result.added + ' из ' + count + ' контактов. Сравните списки заново.');
      }
      return { message: 'По USB добавлено контактов — ' + count + '.' };
    });
  }

  return { connect, disconnect, status, readIphone, writeIphone };
}

module.exports = { createIphoneUsb };
