'use strict';
const { app, dialog, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const run = path.dirname(process.execPath);
const log = (line) => fs.appendFileSync(path.join(run, 'smoke.txt'), line + '\n');
const fail = (err) => {
  log('FAIL ' + String(err.stack || err).replaceAll(run, '[test]'));
  app.exit(1);
};
app.setPath('appData', run);
dialog.showErrorBox = (_, message) => fail(new Error(message));
dialog.showMessageBoxSync = (options) => fail(new Error(options.message || 'Unexpected dialog'));
dialog.showSaveDialog = async () => ({ canceled: false, filePath: path.join(run, 'sample.vcf') });
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
setTimeout(() => fail(new Error('Timeout')), 40000);
const vcard = (name, number) => ['BEGIN:VCARD', 'VERSION:3.0', 'FN:' + name, 'TEL:+12025550' + number, 'END:VCARD', ''].join('\r\n');
let destination = vcard('Test Duplicate', '100') + vcard('Test Review', '101');
let writes = 0;
let targetKey = 'icloud:mock';
const fake = {
  status: async () => ({
    android: { state: 'ready', detail: 'Телефон подключён по USB. Контакты доступны для чтения.' },
    iphone: { mode: 'icloud', state: 'ready', detail: 'Контакты iCloud доступны для сравнения и записи.' },
    telegram: { state: 'setup', detail: 'Подключите аккаунт или выберите файл с контактами.' },
  }),
  readAndroid: async () => ({ text: vcard('Test Duplicate', '100') + vcard('Test Review', '102') + vcard('Example', '103') }),
  readIphone: async () => ({ text: destination, targetKey, mode: 'icloud' }),
  writeIphone: async (data, notify) => {
    writes++;
    assert.match(data, /FN:Example/);
    assert.doesNotMatch(data, /FN:Test/);
    destination += data;
    notify(1, 1);
    await delay(350);
    return { verifiedCount: 1, totalCount: 1, message: 'Проверено в iCloud — 1.' };
  },
};
require('./product/device-services.cjs').createDeviceServices = () => fake;
app.once('browser-window-created', (_, win) => {
  win.show = () => {};
  const contents = win.webContents;
  contents.on('did-fail-load', (_ev, code, reason, url) => log('LOAD: ' + [code, reason, url].join(' ')));
  contents.on('render-process-gone', (_ev, info) => log('RENDERER: ' + JSON.stringify(info)));
  const js = (code) => contents.executeJavaScript(code);
  const click = (id) => js('document.getElementById(' + JSON.stringify(id) + ').click()');
  const until = async (condition) => {
    for (let i = 0; i < 160; i++) {
      if (await js(condition)) return;
      await delay(40);
    }
    throw new Error('Failed condition: ' + condition + ' | ' + await js("Array.from(document.querySelectorAll('.notice:not([hidden])'), p=>p.textContent).join(' ')"));
  };
  const capture = async (name) => {
    await delay(250);
    fs.writeFileSync(path.join(run, name + '.png'), (await contents.capturePage()).toPNG());
  };
  contents.on('console-message', (event) => {
    log('Renderer ' + event.level + ' ' + event.message);
  });
  contents.once('did-finish-load', async () => {
    await until("document.getElementById('android-state').dataset.state === 'ready' && !document.getElementById('demo').disabled");
    assert.equal(await js('document.title'), 'Перелёт');
    assert.ok(await js('document.querySelector(".brand img").naturalWidth > 0'));
    assert.equal(await js('typeof require'), 'undefined');
    win.setContentSize(1280, 850);
    await capture('home');
    await click('demo');
    assert.deepEqual(await js("['fresh','review','duplicates'].map(x=>document.getElementById(x+'-count').textContent)"), ['2','2','1']);
    await capture('review');
    win.setContentSize(850, 600);
    await delay(150);
    assert.equal(await js('document.body.scrollWidth <= window.innerWidth'), true);
    await js("document.querySelector('.decision').click()");
    await click('preview');
    assert.ok(await js("document.getElementById('transfer-write').hidden"));
    await click('transfer-save');
    await until("!document.getElementById('transfer-dialog').open && !document.getElementById('demo').disabled");
    assert.equal(fs.readFileSync(path.join(run, 'sample.vcf'), 'utf8').match(/BEGIN:VCARD/g)?.length, 3);
    log('PASS demo, decisions, VCF, minimum width');
    await js("document.querySelector('[data-nav=devices]').click()");
    await click('scan-usb');
    await until("!document.getElementById('review-view').hidden && !document.getElementById('preview').disabled");
    await click('save-session');
    await until("document.getElementById('review-notice').textContent.includes('Сеанс сохранён')");
    await click('preview');
    await click('transfer-write');
    assert.equal(writes, 0);
    await click('transfer-write');
    await until("document.getElementById('write-progress').value === 1");
    await until("!document.getElementById('transfer-dialog').open && !document.getElementById('refresh-target').disabled");
    assert.equal(writes, 1);
    log('PASS account simulation, session, confirmation, progress, pending excluded');
    targetKey = 'icloud:other';
    await click('refresh-target');
    await until("document.getElementById('review-notice').textContent.includes('другой список')");
    targetKey = 'icloud:mock';
    await click('refresh-target');
    await until("document.getElementById('review-notice').textContent.includes('Список обновлён')");
    assert.equal(await js("document.getElementById('duplicates-count').textContent"), '2');
    assert.ok(await js("document.getElementById('preview').disabled"));
    await js("document.querySelector('[data-nav=history]').click()");
    await until("!document.getElementById('saved-box').hidden && document.getElementById('history-list').textContent.includes('iCloud')");
    log('PASS changed account, refresh without duplicates, encrypted history');
    const browser = new BrowserWindow({
      show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    await browser.loadFile(path.join(run, 'Perelet.html'));
    const count = await browser.webContents.executeJavaScript(`(async () => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([handmade()], 'example.vcf', {type: 'text/vcard'}));
      const input = document.getElementById('android-file');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change'));
      document.getElementById('empty-iphone').click();
      document.getElementById('compare').click();
      for (let i = 0; i < 50 && document.getElementById('results').hidden; i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return document.querySelector('[data-category=fresh] span').textContent.trim();
      function handmade() { return ${JSON.stringify(vcard('Browser', '110'))}; }
    })()`);
    assert.equal(count, '1');
    log('PASS offline HTML with synthetic VCF');
    log('PASS');
    app.exit(0);
  });
});
require('./product/main.cjs');
