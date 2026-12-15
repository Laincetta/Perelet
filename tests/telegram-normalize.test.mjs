import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTelegram, parseVCard, writeVCard } from '../formats.mjs';
import { matchContacts } from '../matching.mjs';

const international = '+12025550123';
const alternate = '00 1 (202) 555-0123';
const telegram = (...list) => parseTelegram(JSON.stringify({ contacts: { list } }));
const vcard = (phone, name = 'Тест') => parseVCard(
  ['BEGIN:VCARD', 'VERSION:3.0', 'FN:' + name, 'TEL:' + phone, 'END:VCARD', ''].join('\r\n'),
)[0];

test('экспорт полного номера с префиксом 00 сохраняет исходную запись, Telegram ID и имя', () => {
  const [record] = telegram({ first_name: 'Тест', phone_number: alternate, telegram_id: '12345678901234567890' });
  const snapshot = JSON.stringify(record);
  const [saved] = parseVCard(writeVCard([record]));
  assert.equal(record.phones[0], alternate);
  assert.equal(JSON.stringify(record), snapshot);
  assert.deepEqual(saved.phones, [international]);
  assert.equal(saved.name, 'Тест');
  assert.equal(saved.telegramId, '12345678901234567890');
  assert.equal(matchContacts([record], [saved]).duplicates.length, 1);
});

test('для контакта без имени номер с + попадает в TEL и в подпись', () => {
  const [record] = telegram({ phone_number: '0012025550123' });
  assert.equal(record.nameIsFallback, true);
  const [saved] = parseVCard(writeVCard([record]));
  assert.deepEqual(saved.phones, [international]);
  assert.equal(saved.name, international);
});

test('устраняет лишний + перед 00 из старой выгрузки и сопоставляет с iPhone', () => {
  const [record] = telegram({ first_name: 'Тест', phone_number: '+' + alternate, user_id: 123 });
  assert.equal(record.telegramId, '123');
  assert.deepEqual(record.phones, [international]);
  assert.equal(matchContacts([record], [vcard(international)]).duplicates.length, 1);
  const legacy = { ...record, phones: ['+' + alternate] };
  assert.deepEqual(parseVCard(writeVCard([legacy]))[0].phones, [international]);
});

test('не меняет местные номера, короткие коды, добавочные, обычные + и номера VCF', () => {
  const phones = ['8 (900) 000-00-01', '+1 (202) 555-0123', '00123', '00012345678', '001234567890123456',
    '0012025550123 доб. 7', '0012025550123;ext=7'];
  const records = telegram(...phones.map(phone_number => ({ first_name: 'Тест', phone_number })));
  assert.deepEqual(parseVCard(writeVCard(records)).map(record => record.phones[0]), phones);
  assert.deepEqual(parseVCard(writeVCard([vcard(alternate)]))[0].phones, [alternate]);
});

test('один номер из Android, аккаунта Telegram и файла Telegram переносится один раз', () => {
  const android = vcard(international);
  const [account] = telegram({ first_name: 'Тест', phone_number: international, user_id: 123 });
  const [file] = telegram({ first_name: 'Тест', phone_number: alternate, telegram_id: '123' });
  const incoming = [android, account, file];
  const matches = matchContacts(incoming, []);
  assert.deepEqual(matches.fresh.map(item => item.contact), [android]);
  assert.deepEqual(matches.duplicates.map(item => item.contact), [account, file]);
  assert.equal(matches.review.length, 0);
  assert.equal(matchContacts(incoming, [vcard(international)]).duplicates.length, 3);
});

test('спорные имена и разные Telegram ID остаются на проверке в исходном порядке', () => {
  const incoming = telegram(
    { first_name: 'Тест', phone_number: international, user_id: 123 },
    { first_name: 'Другой', phone_number: alternate, telegram_id: '123' },
    { first_name: 'Тест', phone_number: alternate, user_id: 456 },
  );
  const first = matchContacts(incoming, []);
  assert.equal(first.fresh.length, 1);
  assert.equal(first.duplicates.length, 0);
  assert.match(first.review[0].reason, /Разные имена/);
  assert.match(first.review[1].reason, /Разные Telegram ID/);
  const snapshot = JSON.stringify(incoming);
  writeVCard(incoming);
  assert.equal(JSON.stringify(incoming), snapshot);
  assert.deepEqual(matchContacts(JSON.parse(snapshot), []), first);
});
