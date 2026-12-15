'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIcloudContacts } = require('../desktop/icloud-contacts.cjs');

const card = (name, uid = 'source') => [
  'BEGIN:VCARD', 'VERSION:3.0', 'FN:' + name, 'TEL:12345', 'UID:' + uid, 'END:VCARD', '',
].join('\r\n');
const row = (path, props) => '<D:response><D:href>' + path + '</D:href><D:propstat><D:prop>' + props
  + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
const multi = (rows) => new Response('<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">'
  + rows + '</D:multistatus>', { status: 207 });
const status = (code) => new Response(null, { status: code });

async function fixture() {
  const server = {
    book: '/carddavhome/card/', stored: new Map(), puts: [], gets: [], reports: 0,
    read: (body) => new Response(body),
  };
  const client = createIcloudContacts({
    async fetchImpl(url, { method, headers, body }) {
      const path = new URL(url).pathname;
      if (method === 'PROPFIND' && path === '/') {
        return multi(row('/', '<C:addressbook-home-set><D:href>/carddavhome/</D:href></C:addressbook-home-set>'));
      }
      if (method === 'PROPFIND' && path === '/carddavhome/') {
        return multi(row(server.book, '<D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>'));
      }
      if (method === 'REPORT' && path === server.book) {
        server.reports += 1;
        return multi(server.stale ? '' : [...server.stored].map(([href, vcf]) =>
          row(href, '<C:address-data><![CDATA[' + vcf + ']]></C:address-data>')).join(''));
      }
      if (method === 'PUT' && path.startsWith(server.book)) {
        server.puts.push({ path, condition: headers['If-None-Match'] });
        if (server.stored.has(path) && headers['If-None-Match'] === '*') return status(412);
        if (server.rejectAt === server.puts.length) return status(507);
        server.stored.set(path, body);
        if (server.loseResponse) throw new Error('test disconnect');
        return status(201);
      }
      if (method === 'GET' && server.stored.has(path)) {
        server.gets.push(path);
        return server.read(server.stored.get(path), server.gets.length);
      }
      return status(500);
    },
  });
  await client.connect('fixture@example.invalid', 'abcd-efgh-ijkl-mnop');
  await client.readIphone();
  return { client, server };
}

test('после PUT сверяет каждый UID и поля, допускает пробелы в FN и форматирование iCloud', async () => {
  const { client, server } = await fixture();
  server.read = (body) => new Response(body.replace('TEL:12345', 'item1.TEL;TYPE=CELL:12 3-45')
    .replace('UID:', 'UID:urn:uuid:').replace('FN:   ', 'FN:'));
  const progress = [];
  const result = await client.writeIphone(card('   Тест А') + card('\r\n Тест Б'), (...values) => progress.push(values));
  assert.deepEqual(progress, [[1, 2], [2, 2]]);
  assert.equal(result.verifiedCount, 2);
  assert.equal(result.totalCount, 2);
  assert.match(result.message, /iCloud.*2.*синхронизации/);
  assert.equal(server.reports, 2);
  assert.equal(server.stored.size, 2);
  assert.deepEqual(server.gets, [...server.stored.keys()]);
  for (const [path, body] of server.stored) {
    assert.doesNotMatch(body, /source/);
    assert.equal(path, server.book + /^UID:(.+)$/m.exec(body)[1] + '.vcf');
  }
  await assert.rejects(client.writeIphone(card('Тест А')), /прочитайте/);
});

test('не отправляет пустое имя или дважды включённый контакт с разными исходными UID', async () => {
  const { client, server } = await fixture();
  await assert.rejects(client.writeIphone(card(' \t ')), /именем/);
  await client.readIphone();
  await assert.rejects(client.writeIphone(card('А', 'first') + card('А', 'second')), /повторы/);
  assert.equal(server.puts.length, 0);
});

test('при смене пустой адресной книги отменяет запись до первого PUT', async () => {
  const { client, server } = await fixture();
  server.book = '/carddavhome/other/';
  await assert.rejects(client.writeIphone(card('Тест')), /изменились/);
  assert.equal(server.puts.length, 0);
});

test('при задержке повторяет только чтение', async () => {
  const { client, server } = await fixture();
  server.read = (body, n) => n === 1 ? status(404) : new Response(body);
  assert.equal((await client.writeIphone(card('Тест'))).verifiedCount, 1);
  assert.equal(server.puts.length, 1);
  assert.equal(server.gets.length, 2);
});

test('если карточка не появилась, останавливает пакет и требует нового чтения', async () => {
  const { client, server } = await fixture();
  server.read = () => status(404);
  await assert.rejects(client.writeIphone(card('А') + card('Б')), /0 из 2.*недоступна.*перечитайте/);
  await assert.rejects(client.writeIphone(card('А')), /прочитайте/);
  assert.equal(server.gets.length, 3);
  assert.equal(server.puts.length, 1);
});

test('не подтверждает другой UID, чужую карточку с верным UID или потерю телефона', async () => {
  for (const [from, to] of [['UID:', 'UID:wrong-'], ['FN:А', 'FN:Б'], ['TEL:12345', 'TEL:']]) {
    const { client, server } = await fixture();
    server.read = (body) => new Response(body.replace(from, to));
    await assert.rejects(client.writeIphone(card('А')), /0 из 1.*не совпали/);
  }
});

test('считает только проверенные карточки при обрыве пакета, разрешает отправить остаток после сравнения', async () => {
  const { client, server } = await fixture();
  server.rejectAt = 2;
  const bundle = card('А') + card('Б') + card('В');
  await assert.rejects(client.writeIphone(bundle), /1 из 3.*переполнено/);
  assert.equal(server.puts.length, 2);
  await assert.rejects(client.writeIphone(bundle), /прочитайте/);
  assert.match((await client.readIphone()).text, /FN:А/);
  await assert.rejects(client.writeIphone(bundle), /уже есть/);
  assert.equal(server.puts.length, 2);
  await client.readIphone();
  assert.equal((await client.writeIphone(card('Б') + card('В'))).verifiedCount, 2);
  assert.equal(server.stored.size, 3);
});

test('после потери ответа и устаревшего REPORT повторная попытка не создаёт дубликат', async () => {
  const { client, server } = await fixture();
  server.loseResponse = true;
  await assert.rejects(client.writeIphone(card('А')), /0 из 1.*могла сохраниться/);
  server.loseResponse = false;
  server.stale = true;
  await client.readIphone();
  await assert.rejects(client.writeIphone(card('А', 'other')), /уже появилась/);
  assert.equal(server.puts.length, 2);
  assert.deepEqual(server.puts[0], server.puts[1]);
  assert.equal(server.puts[0].condition, '*');
  assert.equal(server.stored.size, 1);
});

test('при ошибке авторизации во время проверки отключает аккаунт', async () => {
  const { client, server } = await fixture();
  server.read = () => status(401);
  await assert.rejects(client.writeIphone(card('А')), /0 из 1.*пароль/);
  assert.equal(client.status().state, 'setup');
});
