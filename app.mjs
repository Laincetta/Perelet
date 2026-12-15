import { parseVCard, parseTelegram, writeVCard } from './formats.mjs';
import { matchContacts } from './matching.mjs';

const byId = (id) => document.getElementById(id);
const form = byId('setup-form');
const compareButton = byId('compare');
const emptyIphone = byId('empty-iphone');
const country = byId('country');
const results = byId('results');
const search = byId('search');
const list = byId('contact-list');
const download = byId('download');
const downloadAgain = byId('download-again');
const more = byId('show-more');
const categories = Array.from(results.querySelectorAll('[data-category]'));
const sources = [
  { id: 'android', label: 'Android', parse: parseVCard },
  { id: 'telegram', label: 'Telegram', parse: parseTelegram },
  { id: 'iphone', label: 'iPhone', parse: parseVCard },
].map((source) => ({
  ...source,
  input: byId(source.id + '-file'),
  summary: byId(source.id + '-summary'),
  hint: byId(source.id + '-summary').textContent,
}));
const [android, telegram, iphone] = sources;
const pageSize = 30;
let revision = 0;
let comparing = false;
let session;
let activeCategory;
let visibleCount = pageSize;
let downloadUrl;

function node(tag, className, content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function message(id, text = '', kind = 'info') {
  const element = byId(id);
  element.textContent = text;
  element.dataset.kind = kind;
  element.hidden = !text;
}

function updateFileSummary(source) {
  const names = Array.from(source.input.files, (file) => file.name);
  source.summary.dataset.selected = String(names.length > 0);
  source.summary.textContent = names.join(', ') || source.hint;
}

function invalidateResult() {
  revision += 1;
  if (session) message('form-message', 'Файлы или настройки изменились. Сравните контакты заново.');
  else message('form-message');
  results.hidden = true;
  session = null;
  clearDownload();
  compareButton.disabled = comparing;
}

function clearDownload() {
  downloadAgain.hidden = true;
  downloadAgain.removeAttribute('href');
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = undefined;
}

for (const source of sources) {
  source.input.addEventListener('change', () => {
    updateFileSummary(source);
    invalidateResult();
  });
}
emptyIphone.addEventListener('change', () => {
  iphone.input.disabled = emptyIphone.checked;
  invalidateResult();
});
country.addEventListener('change', invalidateResult);

function decodeText(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 255 && bytes[1] === 254) return new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
  if (bytes[0] === 254 && bytes[1] === 255) return new TextDecoder('utf-16be', { fatal: true }).decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Сохраните файл в кодировке UTF-8 и повторите загрузку.');
  }
}

async function readContacts(source, files, origins) {
  const contacts = [];
  let omitted = 0;
  for (const file of files) {
    try {
      const buffer = await file.arrayBuffer();
      const records = source.parse(source.id === 'telegram' ? decodeText(buffer) : buffer);
      omitted += records.omittedCount || 0;
      for (const contact of records) {
        origins.set(contact, source.label);
        contacts.push(contact);
      }
    } catch (error) {
      throw new Error(file.name + ' — ' + error.message);
    }
  }
  return { contacts, omitted };
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (comparing || session) return;
  const androidFiles = Array.from(android.input.files);
  const telegramFiles = Array.from(telegram.input.files);
  const iphoneFiles = emptyIphone.checked ? [] : Array.from(iphone.input.files);
  if (!androidFiles.length && !telegramFiles.length) {
    message('form-message', 'Добавьте файл Android или Telegram.', 'error');
    android.input.focus();
    return;
  }
  if (!iphoneFiles.length && !emptyIphone.checked) {
    message('form-message', 'Добавьте контакты iPhone или подтвердите, что список пуст.', 'error');
    iphone.input.focus();
    return;
  }
  const thisRevision = revision;
  const defaultCountry = country.value;
  comparing = true;
  compareButton.disabled = true;
  message('form-message', 'Читаем файлы и сравниваем контакты…');
  try {
    const origins = new WeakMap();
    const [fromAndroid, fromTelegram, onIphone] = await Promise.all([
      readContacts(android, androidFiles, origins),
      readContacts(telegram, telegramFiles, origins),
      readContacts(iphone, iphoneFiles, origins),
    ]);
    if (thisRevision !== revision) return;
    fromTelegram.contacts.sort((left, right) => (right.usernames?.length || 0) - (left.usernames?.length || 0));
    const incoming = fromAndroid.contacts.concat(fromTelegram.contacts);
    const matches = matchContacts(incoming, onIphone.contacts, { defaultCountry });
    session = { matches, origins, decisions: new Map(), exported: new Set(), batches: 0 };
    const omitted = fromTelegram.omitted;
    byId('result-summary').textContent = 'Записей в источниках — ' + incoming.length + '. В списках iPhone — ' + onIphone.contacts.length + '.'
      + (omitted ? ' Пустых записей Telegram — ' + omitted + '.' : '');
    activeCategory = matches.review.length ? 'review' : 'fresh';
    visibleCount = pageSize;
    search.value = '';
    message('form-message');
    message('export-message');
    results.hidden = false;
    renderList();
    byId('results-title').focus();
    byId('results-title').scrollIntoView({ block: 'center' });
  } catch (error) {
    if (thisRevision === revision) {
      session = null;
      results.hidden = true;
      message('form-message', error.message || 'Не удалось прочитать контакты.', 'error');
    }
  } finally {
    comparing = false;
    compareButton.disabled = Boolean(session);
  }
});

function contactFields(contact) {
  return [
    ...(contact.phones || []),
    ...(contact.emails || []),
    ...(contact.usernames || []).map((name) => '@' + name.replace(/^@/, '')),
    ...(contact.nicknames || []),
    ...(contact.telegramId ? ['Telegram ID ' + contact.telegramId] : []),
  ];
}

function readyToExport() {
  const { matches, decisions, exported } = session;
  return matches.fresh
    .concat(matches.review.filter((item) => decisions.get(item) === 'include'))
    .filter((item) => !exported.has(item));
}

function updateDownloadButton() {
  const count = readyToExport().length;
  download.textContent = count ? 'Скачать VCF (' + count + ')' : 'Скачать VCF';
  download.disabled = !count;
}

function candidatesBlock(item) {
  const details = node('details', 'contact-candidates');
  const count = item.candidates.length + (item.moreCandidates ? '+' : '');
  details.append(node('summary', '', 'Похожие записи (' + count + ')'));
  details.open = activeCategory === 'review';
  const ul = node('ul', 'candidate-list');
  for (const { contact, reason } of item.candidates) {
    const li = node('li');
    const matchingFields = contactFields(contact);
    const origin = session.origins.get(contact);
    li.append(node('strong', '', contact.name || 'Без имени'));
    if (origin) li.append(document.createTextNode(' · ' + origin));
    if (matchingFields.length) li.append(node('p', 'contact-data', matchingFields.join(' · ')));
    if (reason && reason !== item.reason) li.append(node('p', 'contact-reason', reason));
    ul.append(li);
  }
  details.append(ul);
  return details;
}

function reviewActions(item) {
  const actions = node('div', 'review-actions');
  const choices = [
    ['include', 'Перенести'],
    ['skip', 'Пропустить'],
    ['pending', 'Оставить под вопросом'],
  ];
  const buttons = new Map();
  for (const [decision, label] of choices) {
    const button = node('button', 'button secondary', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(decision === (session.decisions.get(item) || 'pending')));
    button.addEventListener('click', () => {
      session.decisions.set(item, decision);
      for (const [choice, control] of buttons) {
        control.setAttribute('aria-pressed', String(choice === decision));
      }
      updateDownloadButton();
    });
    buttons.set(decision, button);
    actions.append(button);
  }
  return actions;
}

function contactRow(item) {
  const { contact, candidates, reason } = item;
  const article = node('article', 'contact-entry');
  const head = node('div', 'contact-head');
  head.append(node('h3', '', contact.name || 'Без имени'));
  head.append(node('span', 'contact-origin', session.origins.get(contact)));
  article.append(head);
  const fields = contactFields(contact);
  if (fields.length) article.append(node('p', 'contact-data', fields.join(' · ')));
  if (reason && activeCategory !== 'fresh') article.append(node('p', 'contact-reason', reason));
  if (candidates.length) article.append(candidatesBlock(item));
  if (session.exported.has(item)) {
    const action = node('div', 'review-actions');
    action.append(node('span', 'contact-tag', 'Выгружен в VCF'));
    article.append(action);
  } else if (activeCategory === 'review') {
    article.append(reviewActions(item));
  }
  return article;
}

function renderList() {
  const { matches } = session;
  for (const button of categories) {
    const category = button.dataset.category;
    button.setAttribute('aria-pressed', String(category === activeCategory));
    button.querySelector('span').textContent = matches[category].length;
  }
  const query = search.value.trim().toLocaleLowerCase('ru');
  const matchesSearch = (contact) => [contact.name, ...contactFields(contact)]
    .join(' ').toLocaleLowerCase('ru').includes(query);
  const items = query ? matches[activeCategory].filter((item) =>
    matchesSearch(item.contact) || item.candidates.some(({ contact }) => matchesSearch(contact)))
    : matches[activeCategory];
  const fragment = document.createDocumentFragment();
  const emptyLabel = {
    review: 'Спорных совпадений нет.',
    fresh: 'Новых контактов нет.',
    duplicates: 'Точных дублей нет.',
  };
  if (!items.length) fragment.append(node('p', 'empty-list', query ? 'Контакты не найдены.' : emptyLabel[activeCategory]));
  for (const item of items.slice(0, visibleCount)) fragment.append(contactRow(item));
  list.replaceChildren(fragment);
  more.hidden = visibleCount >= items.length;
  updateDownloadButton();
}

for (const button of categories) {
  button.addEventListener('click', () => {
    activeCategory = button.dataset.category;
    visibleCount = pageSize;
    renderList();
  });
}
search.addEventListener('input', () => {
  visibleCount = pageSize;
  renderList();
});
more.addEventListener('click', () => {
  visibleCount += pageSize;
  renderList();
});

download.addEventListener('click', () => {
  const items = readyToExport();
  if (!items.length) return;
  try {
    const vcf = writeVCard(items.map(({ contact }) => contact));
    const nextUrl = URL.createObjectURL(new Blob([vcf], { type: 'text/vcard;charset=utf-8' }));
    clearDownload();
    downloadUrl = nextUrl;
    session.batches += 1;
    downloadAgain.href = downloadUrl;
    downloadAgain.download = 'contacts-iphone-' + session.batches + '.vcf';
    downloadAgain.hidden = false;
    downloadAgain.click();
    for (const item of items) session.exported.add(item);
    const pending = session.matches.review.filter((item) => !session.decisions.has(item) || session.decisions.get(item) === 'pending').length;
    message('export-message', 'Контактов в скачанном VCF — ' + items.length + '. Под вопросом — ' + pending + '.');
    renderList();
    downloadAgain.focus();
  } catch (error) {
    message('export-message', error.message || 'Не удалось подготовить VCF.', 'error');
  }
});
