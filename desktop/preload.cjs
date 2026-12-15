'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const commands = [
  'status', 'readAndroid', 'installAndroid', 'readIphone', 'connectIphone', 'disconnectIphone', 'writeIphone',
  'openTelegramExport', 'readTelegram', 'openSupport', 'chooseFiles', 'chooseTool', 'saveVcf',
  'loadSession', 'saveSession', 'clearSession', 'loadHistory', 'appendHistory',
];
const api = {
  onWriteProgress(callback) {
    if (typeof callback !== 'function') return;
    const handler = (_event, verified, total) => callback(verified, total);
    ipcRenderer.on('contacts:write-progress', handler);
    return () => ipcRenderer.removeListener('contacts:write-progress', handler);
  },
};
for (const command of commands) {
  api[command] = async (...args) => {
    const reply = await ipcRenderer.invoke('contacts:' + command, ...args);
    if (!reply.ok) throw new Error(reply.message);
    return reply.value;
  };
}
contextBridge.exposeInMainWorld('desktop', Object.freeze(api));
