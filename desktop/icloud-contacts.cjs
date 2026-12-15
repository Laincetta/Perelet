'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const BOOTSTRAP = new URL('https://contacts.icloud.com/');
const DAV = 'DAV:';
const CARDDAV = 'urn:ietf:params:xml:ns:carddav';
const MAX_REPLY = 128 * 1024 * 1024;
const MAX_CARD = 256 * 1024;
const MAX_BOOKS = 64;
const MAX_CONTACTS = 50_000;
const XML_ERROR = 'iCloud вернул неподдерживаемый ответ CardDAV.';

function contactUrl(value, base = BOOTSTRAP) {
  let url;
  try {
    url = new URL(value, base);
  } catch {
    throw new Error('iCloud вернул неверный адрес контактов.');
  }
  if (url.protocol !== 'https:' || !/^(?:p\d{1,4}-)?contacts\.icloud\.com$/i.test(url.hostname)
      || url.port || url.username || url.password || url.search || url.hash) {
    throw new Error('iCloud вернул адрес вне сервиса Apple Contacts.');
  }
  return url;
}

function decodeXmlText(value) {
  return value.replace(/&([^;\s<]{1,14});|&/g, (entity, word) => {
    if (word === 'amp') return '&';
    if (word === 'lt') return '<';
    if (word === 'gt') return '>';
    if (word === 'quot') return '"';
    if (word === 'apos') return "'";
    let code;
    if (/^#\d+$/.test(word || '')) code = Number(word.slice(1));
    if (/^#x[0-9a-f]+$/i.test(word || '')) code = Number.parseInt(word.slice(2), 16);
    if (code === 9 || code === 10 || code === 13 || code >= 32 && code <= 0x10ffff
        && !(code >= 0xd800 && code <= 0xdfff) && code !== 0xfffe && code !== 0xffff) {
      return String.fromCodePoint(code);
    }
    throw new Error(XML_ERROR);
  });
}

// CardDAV needs a small, bounded XML tree. DTDs and external entities are never parsed.
function parseXml(xml) {
  const root = { children: [], text: [], ns: new Map() };
  const stack = [root];
  const tagName = /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/;
  const attr = /\s+([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  let cursor = 0;
  let count = 0;
  const requireEnd = (needle, start) => {
    const stop = xml.indexOf(needle, start);
    if (stop < 0) throw new Error(XML_ERROR);
    return stop;
  };
  while (cursor < xml.length) {
    const parent = stack[stack.length - 1];
    if (xml[cursor] !== '<') {
      let end = xml.indexOf('<', cursor);
      if (end < 0) end = xml.length;
      const part = xml.slice(cursor, end);
      if (part.trim()) parent.text.push(decodeXmlText(part));
      cursor = end;
      continue;
    }
    if (xml.startsWith('<!--', cursor)) {
      cursor = requireEnd('-->', cursor + 4) + 3;
      continue;
    }
    if (xml.startsWith('<?', cursor)) {
      cursor = requireEnd('?>', cursor + 2) + 2;
      continue;
    }
    if (xml.startsWith('<![CDATA[', cursor) && stack.length > 1) {
      const end = requireEnd(']]>', cursor + 9);
      parent.text.push(xml.slice(cursor + 9, end));
      cursor = end + 3;
      continue;
    }
    if (xml.startsWith('</', cursor)) {
      const end = requireEnd('>', cursor + 2);
      if (stack.length === 1 || xml.slice(cursor + 2, end).trim() !== parent.qualified) throw new Error(XML_ERROR);
      stack.pop();
      cursor = end + 1;
      continue;
    }
    const qualified = tagName.exec(xml.slice(cursor + 1, cursor + 200))?.[0];
    if (!qualified || ++count > 1_000_000 || stack.length > 48) throw new Error(XML_ERROR);
    let index = cursor + 1 + qualified.length;
    let ns = parent.ns;
    attr.lastIndex = index;
    for (let match = attr.exec(xml); match; match = attr.exec(xml)) {
      const [, name, value1, value2] = match;
      if (name === 'xmlns' || name.startsWith('xmlns:')) {
        if (ns === parent.ns) ns = new Map(ns);
        ns.set(name === 'xmlns' ? '' : name.slice(6), decodeXmlText(value1 ?? value2));
      }
      index = attr.lastIndex;
    }
    while (index < xml.length && /\s/.test(xml[index])) index += 1;
    const closed = xml.startsWith('/>', index);
    if (!closed && xml[index] !== '>') throw new Error(XML_ERROR);
    const parts = qualified.split(':');
    const prefix = parts.length === 2 ? parts[0] : '';
    if (prefix && !ns.has(prefix)) throw new Error(XML_ERROR);
    const entry = { qualified, name: parts.at(-1), space: ns.get(prefix) || '', ns, children: [], text: [] };
    parent.children.push(entry);
    if (!closed) stack.push(entry);
    cursor = index + (closed ? 2 : 1);
  }
  if (stack.length !== 1 || root.children.length !== 1 || root.text.length) throw new Error(XML_ERROR);
  return root.children[0];
}

const children = (node, space, name) => node?.children.filter((child) => child.space === space && child.name === name) || [];
const child = (node, space, name) => children(node, space, name)[0];
const textOf = (node) => node?.text.join('') || '';
const nodeStatus = (node) => Number(/HTTP\/\S+\s+(\d{3})(?:\s|$)/.exec(textOf(child(node, DAV, 'status')))?.[1]);
const succeeded = (code) => code >= 200 && code < 300;

function responseRows(xml) {
  const root = parseXml(xml);
  if (root.space !== DAV || root.name !== 'multistatus' || child(root, DAV, 'error')) throw new Error(XML_ERROR);
  return children(root, DAV, 'response').map((response) => {
    const props = children(response, DAV, 'propstat')
      .filter((entry) => succeeded(nodeStatus(entry)))
      .map((entry) => child(entry, DAV, 'prop'));
    return {
      href: textOf(child(response, DAV, 'href')).trim(),
      status: nodeStatus(response),
      all: (space, name) => props.flatMap((prop) => children(prop, space, name)),
      hasFailedProp(name) {
        return children(response, DAV, 'propstat').some((entry) => {
          const code = nodeStatus(entry);
          return Number.isFinite(code) && !succeeded(code) && code !== 404
            && children(child(entry, DAV, 'prop'), CARDDAV, name).length > 0;
        });
      },
    };
  });
}

function davDoc(type, props, tail = '') {
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<' + type + ' xmlns:D="DAV:" xmlns:C="' + CARDDAV + '">'
    + '<D:prop>' + props + '</D:prop>' + tail + '</' + type + '>';
}

class ContactHttpError extends Error {
  constructor(status) {
    const errors = {
      401: 'iCloud не принял пароль для приложения. Проверьте адрес Аккаунта Apple и создайте новый пароль на account.apple.com.',
      403: 'iCloud не разрешил доступ. Проверьте, включены ли Контакты iCloud и разрешён ли доступ этому паролю.',
      409: 'iCloud отклонил карточку или папка контактов изменилась.',
      412: 'Карточка уже появилась в iCloud. Сравните списки заново.',
      413: 'Размер карточки или списка превышает ограничение iCloud.',
      429: 'iCloud ограничил число запросов. Повторите сравнение позже.',
      507: 'Хранилище iCloud переполнено.',
    };
    super(errors[status] || 'iCloud не выполнил запрос к контактам (HTTP ' + status + ').');
    this.status = status;
  }
}

async function responseText(response, limit) {
  const length = Number(response.headers.get('content-length'));
  if (length > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Список контактов iCloud слишком велик для одного запроса.');
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error('Список контактов iCloud слишком велик для одного запроса.');
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof TypeError) throw new Error('Соединение с iCloud прервано или ответ повреждён.');
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function cardList(vcf) {
  if (typeof vcf !== 'string' || Buffer.byteLength(vcf, 'utf8') > MAX_REPLY) {
    throw new Error('Объём карточек превышает допустимый размер.');
  }
  const lines = vcf.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const cards = [];
  let card;
  for (const line of lines) {
    if (/^BEGIN:VCARD[ \t]*$/i.test(line)) {
      if (card) throw new Error('Найдена незавершённая карточка vCard.');
      card = ['BEGIN:VCARD'];
      continue;
    }
    if (/^END:VCARD[ \t]*$/i.test(line)) {
      if (!card || cards.length >= MAX_CONTACTS) throw new Error('Неверные границы списка vCard.');
      card.push('END:VCARD');
      cards.push(card.join('\r\n') + '\r\n');
      card = undefined;
      continue;
    }
    if (card) {
      card.push(line);
    } else if (line.trim()) {
      throw new Error('В списке есть данные вне карточек vCard.');
    }
  }
  if (card) throw new Error('Найдена незавершённая карточка vCard.');
  return cards;
}

function groupCard(card) {
  return /(?:^|\r\n)(?:KIND|X-ADDRESSBOOKSERVER-KIND)(?:;[^:\r\n]*)?:group\s*(?:\r\n|$)/i
    .test(card.replace(/\r\n[ \t]/g, ''));
}

function cardIdentity(card) {
  const uids = [];
  const fields = [];
  for (const line of card.replace(/\r\n[ \t]/g, '').split('\r\n')) {
    const match = /^(?:[\w-]+\.)?(UID|FN|TEL|EMAIL|URL|X-TELEGRAM-ID)(?:;[^:]*)?:(.*)$/i.exec(line);
    if (!match) continue;
    const name = match[1].toUpperCase();
    let value = match[2].trim().normalize('NFC');
    if (name === 'UID') {
      uids.push(value.replace(/^urn:uuid:/i, '').toLowerCase());
      continue;
    }
    if (name === 'TEL') value = value.replace(/^tel:/i, '').replace(/[\s().-]/g, '');
    if (name === 'EMAIL') value = value.replace(/^mailto:/i, '').toLowerCase();
    if (value) fields.push(name + ':' + value);
  }
  return { uids, fields: fields.sort().join('\n') };
}

function newCard(card, accountKey) {
  const { fields } = cardIdentity(card);
  if (groupCard(card) || !/\r\nVERSION:3\.0\r\n/i.test(card) || !/^FN:/m.test(fields)) {
    throw new Error('Для записи iCloud нужны отдельные карточки vCard 3.0 с именем.');
  }
  const stripped = card.replace(/\r\n(?:[\w-]+\.)?UID(?:;[^:\r\n]*)?:[^\r\n]*(?:\r\n[ \t][^\r\n]*)*/gi, '');
  // A retry after a lost response must target the same resource, even if REPORT still lags.
  const bytes = createHash('sha256').update(accountKey + '\0' + stripped.replace(/\r\n[ \t]/g, '')).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const uid = bytes.toString('hex', 0, 16).replace(/^(........)(....)(....)(....)(.+)$/, '$1-$2-$3-$4-$5');
  const body = stripped.replace(/\r\nEND:VCARD\r\n$/i, '\r\nUID:' + uid + '\r\nEND:VCARD\r\n');
  if (Buffer.byteLength(body, 'utf8') > MAX_CARD) throw new Error('Размер одной из карточек превышает лимит iCloud 256 КБ.');
  return { uid, body, fields };
}

function chooseBook(books) {
  const writable = books.filter((book) => book.canAdd !== false);
  const primary = writable.filter((book) => /\/carddavhome\/card\/?$/i.test(book.url.pathname));
  if (primary.length === 1) return primary[0].url;
  if (writable.length === 1 && (writable[0].canAdd || books.length === 1)) return writable[0].url;
  return undefined;
}

function createIcloudContacts({ fetchImpl = globalThis.fetch } = {}) {
  let session;
  let snapshot;
  let busy = false;

  async function exclusive(operation) {
    if (busy) throw new Error('Дождитесь окончания операции с iCloud.');
    busy = true;
    try {
      return await operation();
    } catch (error) {
      if (error.status === 401) {
        session = undefined;
        snapshot = undefined;
      }
      throw error;
    } finally {
      busy = false;
    }
  }

  async function request(account, address, method, { body, depth, isCard = false, result = true } = {}) {
    let url = contactUrl(address);
    const headers = { Authorization: account.authorization };
    if (depth !== undefined) headers.Depth = String(depth);
    if (body !== undefined) headers['Content-Type'] = isCard ? 'text/vcard; charset=utf-8' : 'application/xml; charset=utf-8';
    if (method === 'PUT') headers['If-None-Match'] = '*';
    const signal = AbortSignal.timeout(method === 'REPORT' ? 60_000 : 25_000);
    for (let hop = 0; hop <= 4; hop += 1) {
      let response;
      try {
        response = await fetchImpl(url.href, { method, headers, body, redirect: 'manual', signal });
      } catch {
        throw new Error('Не удалось связаться с Контактами iCloud. Проверьте интернет и повторите попытку.');
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const next = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!next || method === 'PUT' || hop === 4) throw new Error('Адрес Контактов iCloud изменился. Подключите аккаунт заново.');
        url = contactUrl(next, url);
        continue;
      }
      const expected = method === 'PUT' ? [201, 204] : method === 'GET' ? [200] : [207];
      if (!expected.includes(response.status)) {
        await response.body?.cancel().catch(() => {});
        throw new ContactHttpError(response.status);
      }
      if (!result) {
        await response.body?.cancel().catch(() => {});
        return { url };
      }
      const text = await responseText(response, isCard ? MAX_CARD * 4 : MAX_REPLY);
      return { url, text };
    }
    throw new Error('Адрес Контактов iCloud изменился. Подключите аккаунт заново.');
  }

  async function findProps(account, url, props, depth = 0) {
    const response = await request(account, url, 'PROPFIND', { depth, body: davDoc('D:propfind', props) });
    return { url: response.url, rows: responseRows(response.text) };
  }

  function locations(query, space, name) {
    return query.rows
      .flatMap((row) => row.all(space, name))
      .flatMap((prop) => children(prop, DAV, 'href'))
      .map((element) => textOf(element).trim())
      .filter(Boolean)
      .map((value) => contactUrl(value, query.url));
  }

  async function discover(account) {
    const entries = '<D:current-user-principal/><C:addressbook-home-set/>';
    let root;
    try {
      root = await findProps(account, BOOTSTRAP, entries);
    } catch (error) {
      if (![404, 405, 501].includes(error.status)) throw error;
    }
    if (!root || !locations(root, DAV, 'current-user-principal').length && !locations(root, CARDDAV, 'addressbook-home-set').length) {
      root = await findProps(account, new URL('/.well-known/carddav', BOOTSTRAP), entries);
    }
    const principal = locations(root, DAV, 'current-user-principal')[0];
    let homes = locations(root, CARDDAV, 'addressbook-home-set');
    if (!homes.length && principal) {
      const accountInfo = await findProps(account, principal, '<C:addressbook-home-set/>');
      homes = locations(accountInfo, CARDDAV, 'addressbook-home-set');
    }
    if (!homes.length) throw new Error('iCloud не показал папку контактов. Проверьте, включены ли Контакты iCloud на iPhone.');
    const uniqueHomes = [...new Set(homes.map((home) => home.href))].sort();
    const key = createHash('sha256').update('icloud\0' + account.email.toLowerCase() + '\0'
      + (principal?.pathname || homes[0].pathname)).digest('hex');
    return { homes: uniqueHomes, key };
  }

  async function findBooks(account) {
    const pending = [...account.homes];
    const checked = new Set();
    const books = new Map();
    while (pending.length) {
      const next = pending.shift();
      if (checked.has(next)) continue;
      if (checked.size >= MAX_BOOKS) throw new Error('iCloud вернул слишком много папок контактов.');
      checked.add(next);
      const listing = await findProps(account, next, '<D:resourcetype/><D:current-user-privilege-set/>', 1);
      for (const row of listing.rows) {
        if (!row.href || Number.isFinite(row.status) && !succeeded(row.status) && row.status !== 404) throw new Error(XML_ERROR);
        const resource = row.all(DAV, 'resourcetype')[0];
        if (!child(resource, DAV, 'collection')) continue;
        const url = contactUrl(row.href, listing.url);
        if (child(resource, CARDDAV, 'addressbook')) {
          if (!books.has(url.href) && books.size >= MAX_BOOKS) throw new Error('iCloud вернул слишком много адресных книг.');
          const privileges = row.all(DAV, 'current-user-privilege-set')[0];
          const canAdd = privileges ? children(privileges, DAV, 'privilege').some((item) =>
            ['all', 'write', 'bind'].some((mode) => child(item, DAV, mode))) : undefined;
          books.set(url.href, { url, canAdd });
        } else if (url.origin === listing.url.origin && url.pathname.startsWith(listing.url.pathname.replace(/\/?$/, '/'))
            && url.pathname.replace(/\/$/, '') !== listing.url.pathname.replace(/\/$/, '')) {
          pending.push(url.href);
        }
      }
    }
    if (!books.size) throw new Error('iCloud не показал ни одной адресной книги. Проверьте, включены ли Контакты iCloud.');
    return [...books.values()];
  }

  async function pullContacts(account) {
    const books = await findBooks(account);
    const cards = new Map();
    let total = 0;
    for (const book of books) {
      const response = await request(account, book.url, 'REPORT', {
        depth: 1,
        body: davDoc('C:addressbook-query', '<D:getetag/><C:address-data/>', '<C:filter/>'),
      });
      for (const row of responseRows(response.text)) {
        if (row.status === 404) continue;
        if (!row.href || row.hasFailedProp('address-data') || Number.isFinite(row.status) && !succeeded(row.status)) throw new Error(XML_ERROR);
        const url = contactUrl(row.href, response.url);
        if (url.href === response.url.href) continue;
        if (url.origin !== response.url.origin || !url.pathname.startsWith(response.url.pathname.replace(/\/?$/, '/'))) {
          throw new Error('iCloud вернул карточку за пределами выбранной адресной книги.');
        }
        let data = textOf(row.all(CARDDAV, 'address-data')[0]);
        if (!data.trim()) data = (await request(account, url, 'GET', { isCard: true })).text;
        const collection = cardList(data);
        if (collection.length !== 1) throw new Error('iCloud вернул неверную карточку контакта.');
        const card = collection[0];
        if (groupCard(card) || cards.has(url.href)) continue;
        total += Buffer.byteLength(card, 'utf8');
        if (total > MAX_REPLY || cards.size >= MAX_CONTACTS) throw new Error('Суммарный размер контактов iCloud слишком велик.');
        cards.set(url.href, card);
      }
    }
    const writable = chooseBook(books);
    const hash = createHash('sha256').update(writable?.href || '');
    const ordered = [...cards].sort(([first], [second]) => first.localeCompare(second));
    for (const [url, card] of ordered) hash.update('\0' + url + '\0' + card);
    return { cards: ordered.map(([, card]) => card), hash: hash.digest('hex'), writable };
  }

  function connect(email, appPassword) {
    return exclusive(async () => {
      const address = typeof email === 'string' ? email.trim() : '';
      const pass = typeof appPassword === 'string' ? appPassword.trim().replace(/[- \t]/g, '') : '';
      if (address.length > 254 || !/^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/.test(address) || !/^[a-z0-9]{16}$/i.test(pass)) {
        throw new Error('Укажите адрес Аккаунта Apple и пароль для приложения из account.apple.com.');
      }
      session = undefined;
      snapshot = undefined;
      const authorization = 'Basic ' + Buffer.from(address + ':' + pass.match(/.{4}/g).join('-')).toString('base64');
      const account = { email: address, authorization };
      const discovery = await discover(account);
      const candidate = { ...account, ...discovery };
      await findBooks(candidate);
      session = candidate;
      return { message: 'Контакты iCloud подключены. Теперь можно сравнить контактные книги.' };
    });
  }

  function disconnect() {
    return exclusive(async () => {
      snapshot = undefined;
      session = undefined;
      return { message: 'Аккаунт iCloud отключён.' };
    });
  }

  function status() {
    return session
      ? { state: 'ready', detail: 'Подключены Контакты iCloud. Для синхронизации включите Контакты iCloud на iPhone.', mode: 'icloud' }
      : { state: 'setup', detail: 'Подключите Аккаунт Apple и введите пароль для приложения. Кабель iPhone для iCloud не нужен.', mode: 'icloud' };
  }

  function readIphone() {
    return exclusive(async () => {
      if (!session) throw new Error('Сначала подключите Контакты iCloud.');
      snapshot = undefined;
      const current = await pullContacts(session);
      snapshot = { key: session.key, hash: current.hash };
      return { name: 'iPhone · iCloud', text: current.cards.join(''), empty: !current.cards.length, targetKey: session.key };
    });
  }

  async function verifyCard(url, card) {
    for (const wait of [0, 400, 1200]) {
      if (wait) await delay(wait);
      let response;
      try {
        response = await request(session, url, 'GET', { isCard: true });
      } catch (error) {
        if (error.status === 404) continue;
        throw error;
      }
      const saved = cardList(response.text);
      if (response.url.href === url.href && saved.length === 1 && !groupCard(saved[0])) {
        const { uids, fields } = cardIdentity(saved[0]);
        if (uids.length === 1 && uids[0] === card.uid && fields === card.fields) return;
      }
      throw new Error('Данные при проверке карточки iCloud не совпали.');
    }
    throw new Error('Карточка пока недоступна для чтения в iCloud.');
  }

  function writeIphone(vcfText, onProgress) {
    return exclusive(async () => {
      if (!session || snapshot?.key !== session.key) throw new Error('Перед записью прочитайте контакты этого аккаунта iCloud и сравните списки.');
      const previous = snapshot;
      snapshot = undefined;
      const cards = cardList(vcfText).map((card) => newCard(card, session.key));
      const totalCount = cards.length;
      if (!totalCount) throw new Error('Нет подходящих карточек для записи в iCloud.');
      const ids = new Set(cards.map((card) => card.uid));
      if (ids.size !== totalCount) throw new Error('В списке есть одинаковые карточки. Уберите повторы перед записью.');
      const current = await pullContacts(session);
      if (current.hash !== previous.hash) throw new Error('Контакты iCloud изменились. Прочитайте их и повторите сравнение.');
      if (!current.writable) throw new Error('Не удалось однозначно определить адресную книгу iCloud для записи. Сохраните VCF для импорта.');
      if (current.cards.some((card) => cardIdentity(card).uids.some((id) => ids.has(id)))) {
        throw new Error('Карточка из списка уже есть в iCloud. Сравните списки заново.');
      }
      if (current.cards.length + cards.length > MAX_CONTACTS) throw new Error('Перенос превысит лимит iCloud в 50 000 контактных карточек.');
      const base = contactUrl(current.writable.href.replace(/\/?$/, '/'));
      let verifiedCount = 0;
      try {
        for (const card of cards) {
          const url = new URL(card.uid + '.vcf', base);
          await request(session, url, 'PUT', { body: card.body, isCard: true, result: false });
          await verifyCard(url, card);
          verifiedCount += 1;
          onProgress?.(verifiedCount, totalCount);
        }
      } catch (error) {
        error.message = 'Чтением из iCloud подтверждено контактов — ' + verifiedCount + ' из ' + totalCount
          + '. ' + error.message + ' Часть данных могла сохраниться. Перед повтором перечитайте контакты iCloud и сравните списки.';
        throw error;
      }
      return {
        verifiedCount, totalCount,
        message: 'В iCloud записано и проверено контактов — ' + verifiedCount
          + '. После синхронизации проверьте их в приложении «Контакты» на iPhone.',
      };
    });
  }

  return { connect, disconnect, status, readIphone, writeIphone };
}

module.exports = { createIcloudContacts };
