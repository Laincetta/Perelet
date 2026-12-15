import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVCard, writeVCard } from '../formats.mjs';
import { matchContacts } from '../matching.mjs';

const vcf = (...lines) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD', ''].join('\r\n');
const card = (...lines) => parseVCard(vcf(...lines))[0];

function expectGroup(source, target, group, defaultCountry = '') {
  const result = matchContacts([source], [target], { defaultCountry });
  assert.equal(Object.values(result).flat().length, 1);
  assert.equal(result[group].length, 1, Object.keys(result).find(key => result[key].length));
  const item = result[group][0];
  assert.equal(item.contact, source);
  if (group !== 'fresh') assert.equal(item.candidates[0].contact, target);
  return item;
}

test('перестановка имени и фамилии сама по себе требует проверки, с тем же номером это дубль', () => {
  const target = card('FN:Тест Первый', 'TEL:+12025550101');
  const item = expectGroup(card('FN:  ПЕРВЫЙ   тест  '), target, 'review');
  assert.match(item.reason, /Совпадает имя/);
  expectGroup(card('FN:Первый тест', 'TEL:+1 (202) 555-0101'), target, 'duplicates');
  assert.match(expectGroup(card('FN:Тест Вторйо'), card('FN:Тест Второй'), 'review').reason, /Похожее имя/);
});

test('однофамильцы и разные имена с общим номером не объединяются автоматически', () => {
  const a = card('FN:Альфа Пример', 'TEL:+12025550101');
  const b = card('FN:Гамма Пример', 'TEL:+12025550101');
  assert.match(expectGroup(a, b, 'review').reason, /Разные имена/);
  expectGroup(a, card('FN:Гамма Пример', 'TEL:+12025550102'), 'fresh');
});

test('пустые поля не дают ложного совпадения, пустой FN восстанавливается из N или номера', () => {
  const named = card('FN:  ', 'N:Пример;Первый;;;', 'TEL: ', 'EMAIL:');
  assert.equal(named.name, 'Первый Пример');
  assert.equal(named.nameIsFallback, false);
  assert.deepEqual(named.phones, []);
  assert.deepEqual(named.emails, []);
  const unnamed = card('FN:', 'N:;;;;', 'TEL:+12025550103', 'EMAIL:  ');
  assert.equal(unnamed.name, '+12025550103');
  assert.equal(unnamed.nameIsFallback, true);
  expectGroup(named, unnamed, 'fresh');
  expectGroup(unnamed, card('FN:Другой', 'TEL:+12025550103'), 'duplicates');
  const exported = writeVCard([named, unnamed]);
  assert.equal(exported.match(/^FN:/gm).length, 2);
  assert.deepEqual(parseVCard(exported).map(record => record.name), [named.name, unnamed.name]);
});

test('файл только с пустыми карточками не считается подтверждением пустой книги iPhone', () => {
  const empty = vcf('UID:placeholder', 'REV:20000101T000000Z', 'PRODID:Fixture', 'FN:  ', 'N:;;;;',
    'ADR:;;;;;;', 'ORG:;', 'EMAIL: ', 'TEL:');
  assert.throws(() => parseVCard(vcf() + empty), /Все карточки пустые/);
  assert.throws(() => parseVCard(''), /нет контактов/);
  assert.throws(() => parseVCard(empty + vcf('ошибка')), /в контакте 2/);
});

test('в смешанном VCF пропускает пустые карточки и сохраняет контакты только с одним заполненным полем', () => {
  const data = ['FN:Пример', 'ORG:Тест', 'NOTE:Описание', 'PHOTO;ENCODING=b:QUJD', 'TEL:+12025550111',
    'EMAIL:case@example.invalid', 'X-CUSTOM:Данные'];
  const empty = vcf('FN:', 'N:;;;;', 'TEL:  ', 'EMAIL:');
  const parsed = parseVCard(empty + data.map(line => vcf(line)).join('') + empty);
  assert.equal(parsed.omittedCount, 2);
  assert.equal(parsed.length, data.length);
  const exported = writeVCard(parsed);
  for (const line of data) assert.ok(exported.includes(line), line);
  assert.equal(parseVCard(exported).length, data.length);
});

test('страна определяет, можно ли считать российские местные номера точными дублями +7', () => {
  const target = card('FN:Тест', 'TEL:+7 (900) 000-00-01');
  for (const number of ['8 900 000 00 01', '9000000001', '79000000001']) {
    const source = card('FN:Тест', 'TEL:' + number);
    expectGroup(source, target, 'duplicates', 'RU');
    assert.match(expectGroup(source, target, 'review').reason, /Похожий номер/);
  }
  expectGroup(card('TEL:+12025550123'), card('TEL:+442025550123'), 'fresh', 'RU');
});

test('короткие номера и разные добавочные отправляются на проверку', () => {
  expectGroup(card('TEL:12345'), card('TEL:12345'), 'review');
  const extension = card('TEL;VALUE=uri:tel:+12025550104;ext=17');
  expectGroup(extension, card('TEL:+12025550104 доб. 17'), 'duplicates');
  expectGroup(extension, card('TEL:+12025550104;ext=18'), 'review');
  expectGroup(extension, card('TEL:+12025550104'), 'review');
});

test('почта без совпавшего имени требует проверки, регистр почты не влияет на результат', () => {
  const target = card('FN:Почта', 'EMAIL:case@example.invalid');
  expectGroup(card('FN:почта', 'EMAIL:CASE@example.invalid'), target, 'duplicates');
  expectGroup(card('EMAIL:CASE@example.invalid'), target, 'review');
  expectGroup(card('FN:Другой', 'EMAIL:case@example.invalid'), target, 'review');
});

test('новая информация в исходной карточке не теряется при совпадении номера', () => {
  const target = card('FN:Тест', 'TEL:+12025550105');
  for (const extra of ['TEL:+12025550106', 'EMAIL:test@example.invalid', 'NOTE:Вторая запись']) {
    const source = card('FN:Тест', 'TEL:+12025550105', extra);
    assert.match(expectGroup(source, target, 'review').reason, /дополнительные данные/);
    expectGroup(target, source, 'duplicates');
  }
});

test('в списке с повторами сохраняется порядок и каждая запись получает ровно одну категорию', () => {
  const existing = card('FN:Есть', 'TEL:+12025550107');
  const incoming = [
    card('FN:Новый', 'TEL:+12025550108'),
    card('FN:Есть', 'TEL:+12025550107'),
    card('FN:Спорный', 'TEL:+12025550108'),
    card('FN:Новый', 'TEL:+12025550108'),
    card('FN:Третий', 'TEL:+12025550109'),
  ];
  const result = matchContacts(incoming, [existing]);
  const indices = group => result[group].map(item => incoming.indexOf(item.contact));
  assert.deepEqual(indices('fresh'), [0, 4]);
  assert.deepEqual(indices('review'), [2]);
  assert.deepEqual(indices('duplicates'), [1, 3]);
  assert.equal(result.duplicates[1].candidates[0].contact, incoming[0]);
});

test('длинные UTF-8 имена, заметки и параметры VCF переживают перенос строк и повторный импорт', () => {
  const name = 'Ж'.repeat(35) + '🪶 Тест Ё';
  const note = 'Строка\\nПроба\\, тест\\; ' + 'Кириллица 漢字 🛫 '.repeat(12).trim();
  const source = card('FN:' + name, 'NOTE:' + note, 'item1.TEL;TYPE=CELL:+12025550110', 'item1.X-ABLabel:Пример');
  const exported = writeVCard([source]);
  assert.match(exported, /\r\n /);
  for (const line of exported.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75);
    assert.doesNotMatch(line, /[\r\n\uFFFD]/);
  }
  const [restored] = parseVCard(Buffer.from(exported, 'utf8'));
  assert.equal(restored.name, name);
  assert.deepEqual(restored.details, source.details);
  assert.deepEqual(restored.phones, source.phones);
  assert.equal(restored.vcardProperties.find(prop => prop.name === 'NOTE').value, note);
  assert.match(exported, /item1\.TEL;TYPE=CELL:\+12025550110/);
});

test('старое имя в Windows-1251 и quoted-printable переносится в VCF 3.0 в UTF-8', () => {
  const input = vcf('FN;CHARSET=WINDOWS-1251;ENCODING=QUOTED-PRINTABLE:=D2=E5=\r\n=F1=F2', 'TEL;CELL:12345')
    .replace('VERSION:3.0', 'VERSION:2.1');
  const exported = writeVCard(parseVCard(Buffer.from(input, 'ascii')));
  assert.match(exported, /VERSION:3\.0\r\n/);
  assert.match(exported, /\r\nFN:Тест\r\n/);
  assert.match(exported, /TEL;TYPE=CELL:12345/);
  assert.doesNotMatch(exported, /CHARSET|QUOTED-PRINTABLE/);
});

test('оборванный VCF не выдаётся за частично успешный импорт', () => {
  assert.throws(() => parseVCard(vcf('FN:Целый') + 'BEGIN:VCARD\r\nFN:Обрыв'), /не закрыт/);
  assert.throws(() => parseVCard(vcf('FN:Повреждение\uFFFD')), /повреждённые символы/);
  assert.throws(() => parseVCard(vcf('FN:Неверный', 'без разделителя')), /Некорректная строка/);
});
