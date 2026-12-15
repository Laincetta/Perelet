'use strict';

const { createIcloudContacts } = require('./icloud-contacts.cjs');
const { createIphoneUsb } = require('./iphone-usb.cjs');

function createIphoneServices({ usb = createIphoneUsb(), icloud = createIcloudContacts() } = {}) {
  const methods = new Map([['usb', usb], ['icloud', icloud]]);
  let mode = 'usb';
  let activeOperation = false;
  let comparisonReady = false;

  async function exclusive(operation) {
    if (activeOperation) throw new Error('Дождитесь окончания операции с iPhone.');
    activeOperation = true;
    try {
      return await operation();
    } finally {
      activeOperation = false;
    }
  }

  function connectIphone(method, values = {}) {
    return exclusive(async () => {
      const backend = methods.get(method);
      if (!backend || !values || typeof values !== 'object') throw new Error('Выберите способ подключения iPhone.');
      comparisonReady = false;
      const previous = methods.get(mode);
      const result = method === 'usb'
        ? await backend.connect(values.code)
        : await backend.connect(values.email, values.password);
      mode = method;
      if (previous !== backend) await previous.disconnect();
      return result;
    });
  }

  function disconnectIphone() {
    return exclusive(async () => {
      comparisonReady = false;
      await methods.get(mode).disconnect();
      mode = 'usb';
      return { message: 'Источник контактов iPhone отключён.' };
    });
  }

  async function iphoneStatus() {
    return { ...await methods.get(mode).status(), mode };
  }

  function readIphone() {
    return exclusive(async () => {
      comparisonReady = false;
      const bundle = await methods.get(mode).readIphone();
      if (typeof bundle.targetKey !== 'string' || !bundle.targetKey) {
        throw new Error('Не удалось подтвердить, какой список iPhone прочитан.');
      }
      comparisonReady = true;
      return { ...bundle, mode, targetKey: mode + ':' + bundle.targetKey };
    });
  }

  function writeIphone(vcfText, onProgress) {
    return exclusive(async () => {
      if (!comparisonReady) throw new Error('Сначала прочитайте контакты iPhone и повторите сравнение.');
      comparisonReady = false;
      return methods.get(mode).writeIphone(vcfText, onProgress);
    });
  }

  return { connectIphone, disconnectIphone, iphoneStatus, readIphone, writeIphone };
}

module.exports = { createIphoneServices };
