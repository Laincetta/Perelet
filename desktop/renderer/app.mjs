import { matchContacts } from '../matching.mjs';
import { parseTelegram, parseVCard, writeVCard } from '../formats.mjs';

const api = window.desktop;
const byId = (id) => document.getElementById(id);
const within = (selector) => [...document.querySelectorAll(selector)];
const categories = ['fresh', 'review', 'duplicates'];
const views = {
  devices: 'Устройства', files: 'Файлы', review: 'Проверка', history: 'История', help: 'Как подключить',
};
const labels = { android: 'Android', telegram: 'Telegram', iphone: 'iPhone' };
const fileHints = {
  android: 'Файлы контактов .vcf',
  telegram: 'Экспорт списка контактов .json',
  iphone: 'Существующие контакты .vcf',
};
const states = {
  ready: 'Доступно', missing: 'Нет подключения', setup: 'Нужна настройка',
  unauthorized: 'Ждём разрешение', multiple: 'Несколько устройств', error: 'Ошибка',
};
const loaded = { android: [], telegram: [], iphone: [] };
const dialog = byId('transfer-dialog');
const iphoneDialog = byId('iphone-dialog');
let currentView = 'devices';
let iphoneMethod = 'icloud';
let connection = {};
let session;
let saved;
let category = 'fresh';
let visible = 25;
let busy = false;
let confirming = false;
let refreshInFlight;
let telegramAccount;
let telegramEnabled = true;
let telegramNeedsRead = false;

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}

function notice(id, text = '', error = false) {
  const element = byId(id);
  element.textContent = text;
  element.hidden = !text;
  element.dataset.error = String(error);
}

function errorText(error) {
  return String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': Error: /, '');
}

function showView(name, focus = true) {
  currentView = name;
  for (const key of Object.keys(views)) {
    byId(key + '-view').hidden = key !== name;
    const nav = document.querySelector('[data-nav="' + key + '"]');
    if (name === key) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }
  byId('route-label').textContent = views[name];
  if (name === 'devices') pollDevices();
  if (name === 'history') void renderHistory();
  if (name === 'review') renderReview();
  if (focus) {
    window.scrollTo(0, 0);
    byId(name + '-title').focus({ preventScroll: true });
  }
}

function updateBusyState() {
  for (const id of ['refresh', 'scan-usb', 'compare-files', 'preview', 'backup', 'transfer-save',
    'transfer-write', 'close-preview', 'install-android', 'choose-adb', 'connect-iphone', 'disconnect-iphone',
    'close-iphone-setup', 'demo', 'save-session', 'resume', 'forget-session', 'empty-iphone', 'country',
    'use-connected-iphone', 'refresh-target']) {
    byId(id).disabled = busy;
  }
  for (const element of within('[data-choose], [data-clear], [data-telegram], [data-iphone-setup], [data-iphone-mode], [data-nav], [data-view]')) element.disabled = busy;
  if (!busy) {
    byId('preview').disabled = !session || !readyItems().length;
    byId('backup').disabled = !session || !session.destination.length;
    byId('transfer-write').disabled = !session?.live || !readyItems().length;
    byId('transfer-save').disabled = !session || !readyItems().length;
  }
}

async function operation(target, progress, action) {
  if (busy) return;
  busy = true;
  updateBusyState();
  notice(target, progress);
  try {
    const text = await action();
    notice(target, typeof text === 'string' ? text : '');
  } catch (error) {
    notice(target, errorText(error), true);
  } finally {
    busy = false;
    updateBusyState();
  }
}

function connectionReady(key) {
  return connection[key]?.state === 'ready';
}

function directMode(mode) {
  return mode === 'usb' || mode === 'icloud';
}

function showIphoneMethod(mode) {
  iphoneMethod = mode;
  for (const button of within('[data-iphone-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.iphoneMode === mode));
  }
  for (const panel of within('[data-iphone-panel]')) {
    panel.hidden = panel.dataset.iphonePanel !== mode;
    for (const field of panel.querySelectorAll('input')) {
      field.disabled = panel.hidden;
      field.required = !panel.hidden;
    }
  }
  byId('connect-iphone').textContent = mode === 'icloud' ? 'Подключить iCloud' : 'Подключить по USB';
  byId('icloud-password').value = '';
  byId('iphone-pair-code').value = '';
  notice('iphone-connect-notice');
}

function invalidateIphoneRead() {
  if (!session?.live) return;
  session.live = false;
  byId('session-label').textContent = 'Список требует обновления';
  if (currentView === 'review') renderReview();
}

function canReadTelegram() {
  return connectionReady('telegram') || Boolean(connection.telegram?.canRead);
}

function telegramHasUpdate() {
  if (!canReadTelegram()) return false;
  if (!telegramAccount) return true;
  const version = connection.telegram?.version;
  return version === undefined ? telegramNeedsRead && connectionReady('telegram')
    : version !== telegramAccount.version;
}

function needsTool(data) {
  return data?.missingTool ?? (data?.state === 'error' || (data?.state === 'setup' && !data.canInstall));
}

function renderDevices() {
  for (const key of Object.keys(labels)) {
    const data = connection[key] || { state: 'missing', detail: 'Подключите устройство кабелем передачи данных.' };
    const state = byId(key + '-state');
    state.textContent = states[data.state] || 'Нужна настройка';
    state.dataset.state = data.state;
    byId(key + '-detail').textContent = data.detail || '';
  }
  const manual = loaded.telegram.length;
  const hasAccount = Boolean(telegramEnabled && telegramAccount);
  const canAttach = canReadTelegram() && (!telegramEnabled || telegramHasUpdate());
  document.querySelector('[data-telegram]').textContent = canAttach ? 'Добавить в перенос'
    : connection.telegram?.state === 'unauthorized' ? 'Проверить вход'
      : hasAccount ? 'Обновить контакты' : 'Получить контакты';
  if ((manual || hasAccount) && connection.telegram?.state !== 'unauthorized' && !canAttach) {
    const badge = byId('telegram-state');
    badge.textContent = 'Контакты загружены';
    badge.dataset.state = 'ready';
    byId('telegram-detail').textContent = [
      manual ? 'Файлов JSON — ' + manual + '.' : '',
      hasAccount ? 'Из аккаунта — ' + telegramAccount.records.length + '.' : '',
      hasAccount && telegramAccount.savedPhoneStatus === 'partial'
        ? connection.telegram?.detail || '' : '',
    ].filter(Boolean).join(' ');
  }
  byId('android-actions').hidden = connectionReady('android');
  byId('install-android').hidden = !api.installAndroid || !connection.android?.canInstall;
  byId('choose-adb').hidden = !api.chooseTool || !needsTool(connection.android);
  const iphoneReady = connectionReady('iphone');
  const viaCloud = connection.iphone?.mode === 'icloud';
  byId('setup-iphone').textContent = iphoneReady ? 'Подключение iPhone' : 'Настроить iPhone';
  byId('disconnect-iphone').hidden = !iphoneReady;
  byId('use-connected-wrap').hidden = !iphoneReady;
  if (!iphoneReady) byId('use-connected-iphone').checked = false;
  byId('scan-usb-label').textContent = viaCloud ? 'Сравнить контакты' : 'Сравнить по USB';
  byId('usb-hint').textContent = connectionReady('android') && connectionReady('iphone')
    ? viaCloud ? 'Android доступен по USB, iPhone через iCloud.' : 'Оба телефона доступны по USB.'
    : 'Подключите Android и настройте источник контактов iPhone. Можно также сравнить готовые файлы.';
}

function refreshDevices() {
  if (!refreshInFlight) {
    refreshInFlight = api.status().then((snapshot) => {
      connection = snapshot;
      renderDevices();
    }).finally(() => {
      refreshInFlight = undefined;
    });
  }
  return refreshInFlight;
}

function pollDevices() {
  if (!api || currentView !== 'devices' || busy || refreshInFlight || document.hidden || !document.hasFocus()) return;
  void refreshDevices().catch(() => {});
}

function fileRecords(bundle, key) {
  try {
    const raw = bundle.text === undefined ? bundle.bytes : bundle.text;
    if (key === 'telegram') {
      const text = typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw);
      return parseTelegram(text).map((contact) => ({ ...contact, origin: labels[key] }));
    }
    if (bundle.empty === true) return [];
    return parseVCard(raw).map((contact) => ({ ...contact, origin: labels[key] }));
  } catch (error) {
    throw new Error(bundle.name + ' — ' + errorText(error));
  }
}

function storeFiles(key, files) {
  const parsed = files.map((file) => ({ name: file.name, records: fileRecords(file, key) }));
  loaded[key] = parsed;
  if (key === 'iphone') byId('empty-iphone').checked = false;
  renderFiles();
  if (Object.keys(connection).length) renderDevices();
}

function renderFiles() {
  for (const [key, files] of Object.entries(loaded)) {
    const p = byId(key + '-files');
    const names = files.map((entry) => entry.name);
    if (key === 'telegram' && telegramEnabled && telegramAccount) names.unshift('Контакты из аккаунта Telegram');
    p.textContent = names.length ? names.join(' · ') : fileHints[key];
    document.querySelector('[data-clear="' + key + '"]').hidden = !names.length;
  }
  document.querySelector('[data-drop="iphone"]').dataset.disabled = String(byId('empty-iphone').checked);
}

function readLoaded(key) {
  return loaded[key].flatMap((bundle) => bundle.records);
}

async function attachTelegramAccount() {
  const bundle = await api.readTelegram();
  telegramAccount = {
    records: fileRecords(bundle, 'telegram'), version: bundle.version, savedPhoneStatus: bundle.savedPhoneStatus,
  };
  telegramEnabled = true;
  telegramNeedsRead = false;
  renderFiles();
  renderDevices();
}

async function telegramContacts() {
  if (telegramEnabled && api.readTelegram) {
    if (telegramNeedsRead) await refreshDevices();
    if (telegramHasUpdate()) await attachTelegramAccount();
  }
  return [...(telegramEnabled && telegramAccount ? telegramAccount.records : []), ...readLoaded('telegram')];
}

function getDefaultCountry() {
  return byId('country').value;
}

function orderedEntries(current) {
  const byContact = new Map(Object.values(current.entries).flat().map((item) => [item.contact, item]));
  return current.incoming.map((contact) => byContact.get(contact));
}

function carryTransferState(previous, next) {
  const keys = new WeakMap();
  const recordKey = (contact) => {
    if (!keys.has(contact)) keys.set(contact, JSON.stringify(contact));
    return keys.get(contact);
  };
  const candidateKey = (item) => item.candidates
    .map(({ contact, reason }) => JSON.stringify([recordKey(contact), reason])).sort().join('\n');
  const previousEntries = new Map();
  for (const item of orderedEntries(previous)) {
    const key = recordKey(item.contact);
    if (!previousEntries.has(key)) previousEntries.set(key, { items: [], used: 0 });
    previousEntries.get(key).items.push(item);
  }
  for (const item of orderedEntries(next)) {
    const group = previousEntries.get(recordKey(item.contact));
    const old = group?.items[group.used++];
    if (!old) continue;
    if (previous.completed[old.id]) next.completed[item.id] = previous.completed[old.id];
    if (previous.decisions[old.id] && item.id.startsWith('review-')
      && previous.defaultCountry === next.defaultCountry && !old.moreCandidates && !item.moreCandidates
      && candidateKey(old) === candidateKey(item)) {
      next.decisions[item.id] = previous.decisions[old.id];
    }
  }
  next.id = previous.id;
  next.batches = previous.batches;
}

function mountSession(state, previous) {
  const matches = matchContacts(state.incoming, state.destination, { defaultCountry: state.defaultCountry });
  session = {
    ...state, id: state.id || crypto.randomUUID(), matches, entries: {},
    decisions: state.decisions || {}, completed: state.completed || {}, batches: state.batches || 0,
  };
  for (const type of categories) {
    session.entries[type] = matches[type].map((item, index) => ({ ...item, id: type + '-' + index }));
  }
  const refresh = state.targetKey && previous?.targetKey === state.targetKey;
  if (refresh) carryTransferState(previous, session);
  category = session.entries.review.length ? 'review' : 'fresh';
  byId('search').value = '';
  byId('decision-filter').value = 'all';
  byId('session-label').textContent = session.mode === 'demo' ? 'Учебный пример'
    : session.live ? session.mode === 'icloud' ? 'Сеанс iCloud' : 'Сеанс USB' : 'Локальный сеанс';
  byId('session-label').hidden = false;
  notice('review-notice');
  visible = 25;
  showView('review');
  return refresh;
}

function loadComparison(incoming, destination, mode, targetKey, extraCount = 0) {
  return mountSession({
    incoming, destination, mode, targetKey, extraCount, live: directMode(mode), defaultCountry: getDefaultCountry(),
  }, mode === session?.mode && directMode(mode) ? session : undefined);
}

function refreshTarget() {
  if (!session?.targetKey || !directMode(session.mode) || !Number.isInteger(session.extraCount)) return;
  return operation('review-notice', 'Перечитываем адресную книгу…', async () => {
    const previous = session;
    invalidateIphoneRead();
    const bundle = await api.readIphone();
    if (previous.targetKey !== bundle.targetKey || previous.mode !== bundle.mode) {
      throw new Error('Подключён другой список. Выберите прежний аккаунт или начните новое сравнение.');
    }
    const extras = previous.extraCount ? previous.destination.slice(-previous.extraCount) : [];
    const current = fileRecords(bundle, 'iphone');
    mountSession({
      incoming: previous.incoming, destination: [...current, ...extras], mode: previous.mode,
      targetKey: previous.targetKey, extraCount: extras.length, live: true, defaultCountry: previous.defaultCountry,
    }, previous);
    return 'Список обновлён. Решения по неизменившимся совпадениям сохранены.' + await updateSavedSession();
  });
}

function scanFiles() {
  return operation('file-notice', 'Сравниваем контакты…', async () => {
    const useConnected = byId('use-connected-iphone').checked;
    if (!loaded.iphone.length && !byId('empty-iphone').checked && !useConnected) {
      throw new Error('Загрузите контакты iPhone, выберите подключённый iPhone или подтвердите, что список пуст.');
    }
    const telegram = await telegramContacts();
    if (!loaded.android.length && !loaded.telegram.length && !(telegramEnabled && telegramAccount)) {
      throw new Error('Выберите файл Android или добавьте контакты Telegram.');
    }
    const incoming = [...readLoaded('android'), ...telegram];
    const destination = byId('empty-iphone').checked ? [] : readLoaded('iphone');
    if (useConnected) invalidateIphoneRead();
    const bundle = useConnected ? await api.readIphone() : undefined;
    const comparison = bundle ? [...fileRecords(bundle, 'iphone'), ...destination] : destination;
    loadComparison(incoming, comparison, bundle?.mode || 'files', bundle?.targetKey, bundle ? destination.length : 0);
  });
}

function scanUsb() {
  return operation('device-notice', 'Проверяем подключение…', async () => {
    await refreshDevices();
    if (!connectionReady('android') || !connectionReady('iphone')) {
      throw new Error('Подключите Android по USB и настройте iPhone. Проверьте карточки устройств.');
    }
    notice('device-notice', 'Читаем Android. При запросе разрешите приложению доступ к контактам.');
    const android = fileRecords(await api.readAndroid(), 'android');
    notice('device-notice', connection.iphone.mode === 'icloud' ? 'Читаем контакты iCloud…' : 'Читаем iPhone. Оставьте телефон подключённым.');
    invalidateIphoneRead();
    const iphoneBundle = await api.readIphone();
    const extras = readLoaded('iphone');
    const iphone = [...fileRecords(iphoneBundle, 'iphone'), ...extras];
    if (telegramEnabled && telegramHasUpdate()) {
      notice('device-notice', 'Читаем контакты Telegram…');
    }
    const telegram = await telegramContacts();
    if (loadComparison([...android, ...telegram], iphone, iphoneBundle.mode || 'usb', iphoneBundle.targetKey, extras.length)) {
      const sessionNotice = await updateSavedSession();
      notice('review-notice', 'Список обновлён. Решения по неизменившимся совпадениям сохранены.' + sessionNotice);
    }
  });
}

function demo() {
  const card = (name, phone, origin, usernames = []) => ({ name, phones: [phone], emails: [], usernames, origin });
  const incoming = [
    card('Анна Орлова', '+7 900 000-01-01', 'Android'),
    card('Михаил Сокол', '8 900 000-01-02', 'Android'),
    card('Ирина Петрова', '+7 900 000-01-03', 'Telegram', ['irinapetrov']),
    card('Роман Белый', '+7 900 000-01-04', 'Telegram', ['roman_bely']),
    card('Дмитрий Волков', '+7 900 000-01-05', 'Android'),
  ];
  const destination = [
    card('Михаил Сокол', '+7 900 000-01-02', 'iPhone'),
    card('Ирина Петрова', '+7 900 000-11-03', 'iPhone', ['irinapetrova']),
    card('Роман Белый', '+7 900 000-11-04', 'iPhone'),
  ];
  loadComparison(incoming, destination, 'demo');
}

function contactFields(contact) {
  return [
    ...(contact.phones || []), ...(contact.emails || []),
    ...(contact.usernames || []).map((name) => '@' + name.replace(/^@/, '')),
    ...(contact.nicknames || []),
  ].filter(Boolean);
}

function decision(item) {
  return session.decisions[item.id] || 'pending';
}

function readyItems() {
  if (!session) return [];
  return [
    ...session.entries.fresh,
    ...session.entries.review.filter((item) => decision(item) === 'include'),
  ].filter((item) => !session.completed[item.id]);
}

function describeContact(contact) {
  const fields = contactFields(contact);
  const content = [contact.name || 'Без имени', ...fields].join(' · ');
  return content;
}

function candidatePanel(item) {
  const panel = node('div', 'compare-fields');
  const source = node('div');
  source.append(node('h4', '', 'Входящая запись'), node('p', 'contact-fields', describeContact(item.contact)));
  const target = node('div');
  target.append(node('h4', '', 'Возможные совпадения'));
  const list = node('ul');
  const short = item.candidates.slice(0, 2);
  for (const candidate of short) {
    const origin = candidate.contact.origin ? ' (' + candidate.contact.origin + ')' : '';
    list.append(node('li', '', describeContact(candidate.contact) + origin));
  }
  target.append(list);
  if (item.candidates.length > short.length || item.moreCandidates) {
    const details = node('details', 'comparison-more');
    details.append(node('summary', '', 'Другие совпадения'));
    const rest = node('ul');
    for (const { contact } of item.candidates.slice(short.length)) rest.append(node('li', '', describeContact(contact)));
    details.append(rest);
    if (item.moreCandidates) details.append(node('p', '', 'Показаны ближайшие совпадения.'));
    target.append(details);
  }
  panel.append(source, target);
  return panel;
}

function decisionButtons(item) {
  const group = node('div', 'button-group');
  const buttons = [
    ['include', 'Перенести'], ['skip', 'Пропустить'], ['pending', 'Оставить под вопросом'],
  ];
  for (const [choice, label] of buttons) {
    const button = node('button', 'button outline decision', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(decision(item) === choice));
    button.addEventListener('click', () => {
      if (busy) return;
      session.decisions[item.id] = choice;
      if (saved?.id === session.id) {
        const sessionId = session.id;
        void updateSavedSession().then((warning) => {
          if (warning && session?.id === sessionId) notice('review-notice', warning.trim(), true);
        });
      }
      if (byId('decision-filter').value !== 'all') renderReview();
      else {
        for (const control of group.children) control.setAttribute('aria-pressed', String(control === button));
        renderReviewCounts();
      }
    });
    group.append(button);
  }
  return group;
}

function reviewRow(item) {
  const root = node('article', 'contact-entry');
  const heading = node('div', 'contact-title');
  heading.append(
    node('h3', '', item.contact.name || 'Без имени'),
    node('span', '', { usb: 'Записан на iPhone', icloud: 'Проверен в iCloud', file: 'Сохранён в VCF' }[session.completed[item.id]] || item.contact.origin),
  );
  root.append(heading);
  if (category !== 'review') {
    const fields = contactFields(item.contact);
    if (fields.length) root.append(node('p', 'contact-fields', fields.join(' · ')));
  }
  if (category !== 'fresh' && item.reason) root.append(node('p', 'reason', item.reason));
  if (item.candidates.length && category === 'review') {
    root.append(candidatePanel(item));
  } else if (item.candidates.length) {
    const details = node('details', 'comparison-more');
    details.append(node('summary', '', 'Посмотреть совпадения'), candidatePanel(item));
    root.append(details);
  }
  if (category === 'review' && !session.completed[item.id]) root.append(decisionButtons(item));
  return root;
}

function normalized(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е');
}

function matchesSearch(item, query) {
  const contacts = [item.contact, ...item.candidates.map((candidate) => candidate.contact)];
  return contacts.some((contact) => {
    if (normalized(describeContact(contact)).includes(query)) return true;
    const digits = query.replace(/\D/g, '');
    return /^\+?[\d\s()-]+$/.test(query) && digits.length > 1
      && (contact.phones || []).some((phone) => phone.replace(/\D/g, '').includes(digits));
  });
}

function renderReviewCounts() {
  const pending = session.entries.review.filter((item) => decision(item) === 'pending').length;
  const ready = readyItems().length;
  for (const name of categories) byId(name + '-count').textContent = session.entries[name].length;
  byId('nav-count').textContent = pending;
  byId('nav-count').hidden = !pending;
  byId('review-count-note').textContent = pending ? 'Ожидают решения — ' + pending : 'Все решения приняты';
  byId('ready-count').textContent = 'Готово к переносу — ' + ready;
  byId('ready-detail').textContent = session.mode === 'demo'
    ? 'Учебные записи можно просмотреть и сохранить как VCF.'
    : pending ? 'Нерешённые совпадения останутся на проверке.' : 'Проверьте состав пакета перед записью.';
  updateBusyState();
}

function renderReview() {
  byId('no-review').hidden = Boolean(session);
  byId('review-content').hidden = !session;
  byId('save-session').hidden = !session || session.mode === 'demo';
  byId('refresh-target').hidden = !(session?.targetKey && directMode(session.mode) && Number.isInteger(session.extraCount));
  byId('review-summary').textContent = '';
  if (!session) return;
  const extra = session.extraCount || 0;
  const target = session.mode === 'icloud' && Number.isInteger(session.extraCount) ? 'iCloud'
    : session.mode === 'usb' && Number.isInteger(session.extraCount) ? 'iPhone' : 'Для сравнения';
  byId('review-summary').textContent = 'В источниках — ' + session.incoming.length + '. '
    + target + ' на момент сравнения — ' + (session.destination.length - extra)
    + (extra ? '. Дополнительно из VCF — ' + extra : '') + '.';
  byId('backup').textContent = session.mode === 'icloud' && !extra ? 'Копия iCloud' : 'Копия списка';
  for (const button of within('[data-category]')) button.setAttribute('aria-pressed', String(button.dataset.category === category));
  byId('decision-filter').hidden = category !== 'review';
  const query = normalized(byId('search').value).trim();
  const filter = byId('decision-filter').value;
  const items = session.entries[category].filter((item) => (!query || matchesSearch(item, query))
    && (category !== 'review' || filter === 'all' || decision(item) === filter));
  const display = items.slice(0, visible).map(reviewRow);
  if (!display.length) display.push(node('p', 'empty-list', 'В этой выборке нет контактов.'));
  byId('contact-list').replaceChildren(...display);
  byId('more').hidden = visible >= items.length;
  renderReviewCounts();
}

function openPreview() {
  const items = readyItems();
  if (!items.length || busy) return;
  confirming = false;
  notice('preview-notice');
  byId('transfer-write').hidden = !session.live;
  byId('transfer-write').textContent = session.mode === 'icloud' ? 'Записать в iCloud' : 'Записать на iPhone';
  byId('transfer-summary').textContent = [
    'Контактов в пакете — ' + items.length + '.',
    session.live ? session.mode === 'icloud' ? 'Запишем в iCloud и перечитаем каждую карточку. Для появления на iPhone включите синхронизацию контактов.'
      : 'Получатель — iPhone по USB.' : 'Пакет можно сохранить как файл VCF.',
  ].join(' ');
  const list = node('ol');
  for (const { contact } of items.slice(0, 60)) list.append(node('li', '', describeContact(contact)));
  if (items.length > 60) list.append(node('li', '', 'И ещё ' + (items.length - 60) + ' контактов'));
  byId('preview-list').replaceChildren(list);
  dialog.showModal();
  updateBusyState();
}

function sessionSnapshot() {
  return {
    version: 1,
    id: session.id,
    mode: session.mode,
    incoming: session.incoming,
    destination: session.destination,
    defaultCountry: session.defaultCountry,
    targetKey: session.targetKey,
    extraCount: session.extraCount,
    decisions: { ...session.decisions },
    completed: { ...session.completed },
    batches: session.batches,
  };
}

async function saveContactSession() {
  const snapshot = sessionSnapshot();
  await api.saveSession(snapshot);
  saved = snapshot;
}

async function updateSavedSession() {
  if (!saved) return '';
  if (saved.id !== session.id) return '';
  try {
    await saveContactSession();
  } catch {
    return ' Сохранённый сеанс не удалось обновить.';
  }
  return '';
}

async function record(type, count) {
  if (session?.mode === 'demo') return '';
  try {
    await api.appendHistory({ type, count, at: new Date().toISOString() });
    return '';
  } catch {
    return ' История операции недоступна.';
  }
}

async function completeTransfer(items, method, result) {
  for (const item of items) session.completed[item.id] = method;
  if (directMode(method)) invalidateIphoneRead();
  session.batches += 1;
  dialog.close();
  renderReview();
  const historyNotice = await record(method, items.length);
  const sessionNotice = await updateSavedSession();
  const message = directMode(method)
    ? (result?.message || 'Контакты добавлены.') + ' Перед следующей записью обновите сравнение.'
    : 'VCF сохранён. Контактов в пакете — ' + items.length + '.';
  notice('review-notice', message + historyNotice + sessionNotice);
}

function exportPreview() {
  return operation('preview-notice', 'Готовим файл…', async () => {
    const items = readyItems();
    if (!items.length) return;
    const name = (session.mode === 'demo' ? 'contacts-demo-' : 'contacts-iphone-') + (session.batches + 1) + '.vcf';
    const result = await api.saveVcf(name, writeVCard(items.map(({ contact }) => contact)));
    if (result?.saved) await completeTransfer(items, 'file');
  });
}

function writePreview() {
  if (!session?.live || !readyItems().length || busy) return;
  if (!confirming) {
    confirming = true;
    byId('transfer-write').textContent = 'Подтвердить запись';
    notice('preview-notice', session.mode === 'icloud'
      ? 'Подтвердите добавление контактов в iCloud.' : 'Подтвердите добавление контактов на подключённый iPhone.');
    return;
  }
  const mode = session.mode;
  const progress = mode === 'icloud' ? 'Добавляем контакты в iCloud…' : 'Записываем контакты. Оставьте помощник iPhone открытым.';
  void operation('preview-notice', progress, async () => {
    const items = readyItems();
    const meter = byId('write-progress');
    meter.removeAttribute('value');
    meter.hidden = mode !== 'icloud';
    const unsubscribe = api.onWriteProgress?.((verified, total) => {
      meter.max = total;
      meter.value = verified;
      notice('preview-notice', 'Проверено в iCloud — ' + verified + ' из ' + total);
    });
    let result;
    try {
      result = await api.writeIphone(writeVCard(items.map(({ contact }) => contact)));
    } catch (error) {
      invalidateIphoneRead();
      byId('transfer-write').hidden = true;
      notice('review-notice', 'Перед следующей записью обновите сравнение.');
      throw new Error(errorText(error) + ' Закройте окно и нажмите «Обновить сравнение».');
    } finally {
      unsubscribe?.();
      meter.hidden = true;
    }
    await completeTransfer(items, mode, result);
  });
}

async function renderHistory() {
  try {
    const [entries, stored] = await Promise.all([api.loadHistory(), api.loadSession()]);
    if (currentView !== 'history') return;
    saved = stored?.version === 1 && Array.isArray(stored.incoming) && Array.isArray(stored.destination) ? stored : undefined;
    byId('saved-box').hidden = !saved;
    const historyNames = { usb: 'Запись на iPhone', icloud: 'Запись в контакты iCloud', file: 'Пакет VCF', backup: 'Копия контактов iPhone' };
    const formatDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
    const rows = (entries || []).map(({ type, count, at }) => {
      const date = new Date(at);
      const row = node('div', 'history-row');
      const head = node('div');
      head.append(node('h3', '', historyNames[type] || 'Перенос контактов'), node('p', '', 'Контактов — ' + count));
      const time = node('time', '', Number.isNaN(date.getTime()) ? '' : formatDate.format(date));
      time.dateTime = at;
      row.append(head, time);
      return row;
    });
    byId('history-list').replaceChildren(...(rows.length ? rows : [node('p', 'empty-list', 'Переносов пока нет.')]));
    notice('history-notice');
  } catch (error) {
    if (currentView === 'history') notice('history-notice', errorText(error), true);
  }
}

for (const control of within('[data-nav], [data-view]')) {
  control.addEventListener('click', () => showView(control.dataset.nav || control.dataset.view));
}
for (const control of within('[data-choose]')) {
  control.addEventListener('click', () => {
    const key = control.dataset.choose;
    const target = currentView === 'devices' ? 'device-notice' : 'file-notice';
    void operation(target, '', async () => {
      const files = await api.chooseFiles(key === 'telegram' ? 'json' : 'vcf');
      if (files?.length) storeFiles(key, files);
    });
  });
}
for (const control of within('[data-clear]')) {
  control.addEventListener('click', () => {
    const key = control.dataset.clear;
    loaded[key] = [];
    if (key === 'telegram') {
      telegramEnabled = false;
      telegramAccount = undefined;
      telegramNeedsRead = false;
    }
    renderFiles();
    if (Object.keys(connection).length) renderDevices();
  });
}
window.addEventListener('dragover', (event) => {
  if ([...event.dataTransfer.types].includes('Files')) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if ([...event.dataTransfer.types].includes('Files')) event.preventDefault();
});
for (const row of within('[data-drop]')) {
  row.addEventListener('dragover', (event) => {
    if (![...event.dataTransfer.types].includes('Files')) return;
    event.preventDefault();
    if (!busy) row.dataset.drag = 'true';
  });
  row.addEventListener('dragleave', (event) => {
    if (!row.contains(event.relatedTarget)) delete row.dataset.drag;
  });
  row.addEventListener('drop', (event) => {
    event.preventDefault();
    delete row.dataset.drag;
    if (busy) return;
    const files = [...event.dataTransfer.files];
    if (files.length) {
      void operation('file-notice', 'Читаем файлы…', async () => {
        const bundles = await Promise.all(files.map(async (file) => ({ name: file.name, bytes: await file.arrayBuffer() })));
        storeFiles(row.dataset.drop, bundles);
      });
    }
  });
}
for (const button of within('[data-support]')) button.addEventListener('click', () => {
  const target = iphoneDialog.open ? 'iphone-connect-notice'
    : currentView === 'devices' ? 'device-notice' : 'help-notice';
  void operation(target, '', async () => { await api.openSupport(button.dataset.support); });
});
for (const button of within('[data-iphone-setup]')) button.addEventListener('click', () => {
  const preferred = button.dataset.mode || (connectionReady('iphone') ? connection.iphone.mode : 'icloud');
  showIphoneMethod(preferred);
  byId('disconnect-iphone').hidden = !connectionReady('iphone');
  iphoneDialog.showModal();
});
for (const button of within('[data-iphone-mode]')) {
  button.addEventListener('click', () => showIphoneMethod(button.dataset.iphoneMode));
}
byId('close-iphone-setup').addEventListener('click', () => iphoneDialog.close());
iphoneDialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
iphoneDialog.addEventListener('close', () => {
  byId('icloud-password').value = '';
  byId('iphone-pair-code').value = '';
});
byId('iphone-connect-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (busy) return;
  const method = iphoneMethod;
  const values = method === 'icloud'
    ? { email: byId('icloud-email').value.trim(), password: byId('icloud-password').value.trim() }
    : { code: byId('iphone-pair-code').value.trim() };
  byId('icloud-password').value = '';
  byId('iphone-pair-code').value = '';
  void operation('iphone-connect-notice', 'Проверяем подключение…', async () => {
    invalidateIphoneRead();
    const result = await api.connectIphone(method, values);
    await refreshDevices();
    iphoneDialog.close();
    showView('devices');
    notice('device-notice', result?.message || 'iPhone подключён.');
  });
});
byId('disconnect-iphone').addEventListener('click', () => {
  void operation('iphone-connect-notice', 'Отключаем iPhone…', async () => {
    invalidateIphoneRead();
    const result = await api.disconnectIphone();
    await refreshDevices();
    return result?.message;
  });
});
for (const button of within('[data-telegram]')) button.addEventListener('click', () => {
  if (api.readTelegram && canReadTelegram() && (!telegramEnabled || telegramHasUpdate())) {
    void operation('device-notice', 'Читаем контакты Telegram…', async () => {
      await attachTelegramAccount();
      return 'Контакты Telegram добавлены к спискам для сравнения.';
    });
    return;
  }
  if (connection.telegram?.state === 'unauthorized') {
    void operation('device-notice', 'Проверяем вход в Telegram…', async () => {
      await refreshDevices();
      if (api.readTelegram && telegramHasUpdate()) {
        await attachTelegramAccount();
        return 'Контакты Telegram добавлены к спискам для сравнения.';
      }
      return connection.telegram?.detail;
    });
    return;
  }
  void operation('device-notice', 'Открываем помощник Telegram…', async () => {
    const result = await api.openTelegramExport();
    telegramEnabled = true;
    telegramNeedsRead = true;
    await refreshDevices();
    return result?.message || 'Завершите вход в Telegram, затем нажмите «Обновить».';
  });
});
for (const button of within('[data-category]')) button.addEventListener('click', () => {
  category = button.dataset.category;
  visible = 25;
  renderReview();
});

byId('empty-iphone').addEventListener('change', () => {
  if (byId('empty-iphone').checked) byId('use-connected-iphone').checked = false;
  renderFiles();
});
byId('use-connected-iphone').addEventListener('change', () => {
  if (byId('use-connected-iphone').checked) byId('empty-iphone').checked = false;
  renderFiles();
});
byId('refresh').addEventListener('click', () => {
  void operation('device-notice', 'Проверяем подключения…', refreshDevices);
});
byId('install-android').addEventListener('click', () => {
  void operation('device-notice', 'Подготавливаем Android…', async () => {
    const result = await api.installAndroid();
    await refreshDevices();
    return result?.message || 'Помощник Android установлен.';
  });
});
byId('choose-adb').addEventListener('click', () => {
  void operation('device-notice', '', async () => {
    const result = await api.chooseTool('adb');
    if (!result?.selected) return;
    await refreshDevices();
    return 'ADB подключён. Проверьте статус Android.';
  });
});
byId('scan-usb').addEventListener('click', scanUsb);
byId('compare-files').addEventListener('click', scanFiles);
byId('refresh-target').addEventListener('click', refreshTarget);
byId('demo').addEventListener('click', demo);
byId('search').addEventListener('input', () => {
  visible = 25;
  renderReview();
});
byId('decision-filter').addEventListener('change', () => {
  visible = 25;
  renderReview();
});
byId('more').addEventListener('click', () => {
  visible += 25;
  renderReview();
});
byId('preview').addEventListener('click', openPreview);
byId('close-preview').addEventListener('click', () => dialog.close());
dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
byId('transfer-save').addEventListener('click', exportPreview);
byId('transfer-write').addEventListener('click', writePreview);
byId('backup').addEventListener('click', () => {
  void operation('review-notice', 'Готовим копию контактов iPhone…', async () => {
    if (!session?.destination.length) return;
    const name = session.mode === 'demo' ? 'iphone-demo-backup.vcf' : 'iphone-backup.vcf';
    const result = await api.saveVcf(name, writeVCard(session.destination));
    if (result?.saved) return 'Копия прочитанного списка сохранена.' + await record('backup', session.destination.length);
  });
});
byId('save-session').addEventListener('click', () => {
  void operation('review-notice', 'Сохраняем сеанс…', async () => {
    await saveContactSession();
    return 'Сеанс сохранён. Его можно открыть в истории.';
  });
});
byId('resume').addEventListener('click', () => {
  if (saved) {
    mountSession({ ...saved, live: false });
    byId('country').value = saved.defaultCountry;
    notice('review-notice', directMode(saved.mode)
      ? 'Решения восстановлены. Для записи подключите тот же источник iPhone и обновите сравнение.'
      : 'Решения восстановлены.');
  }
});
byId('forget-session').addEventListener('click', () => {
  void operation('history-notice', 'Удаляем сохранение…', async () => {
    await api.clearSession();
    saved = undefined;
    byId('saved-box').hidden = true;
    return 'Сохранение удалено.';
  });
});

renderFiles();
if (api) {
  void operation('device-notice', '', refreshDevices);
  window.setInterval(pollDevices, 8000);
  window.addEventListener('focus', pollDevices);
} else notice('device-notice', 'Запустите приложение через Perelet.exe.', true);
