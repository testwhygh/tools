// Background service worker:
// Maintains a single persistent Native Messaging connection to com.ruf.native_host
// so ruf-host.exe stays pre-warmed (0% CPU while idle, exits automatically when Edge closes)
// and file dialogs open instantaneously without spawning a new process on each click.

const NATIVE_HOST_NAME = 'com.ruf.native_host';

let sharedPort = null;
let portReady = false;
let rpcCounter = 0;

const pendingRpcs = new Map();  // requestId -> { resolve }
const pendingPicks = new Map(); // requestId -> { tabId, frameId, sendChain, ack }

function sendTabMessage(tabId, frameId, msg) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, msg, { frameId }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function failAllPending(errMsg) {
  for (const [, entry] of pendingRpcs) {
    entry.resolve({ ok: false, error: errMsg });
  }
  pendingRpcs.clear();

  for (const [reqId, pick] of pendingPicks) {
    if (pick.ack) {
      const ack = pick.ack;
      pick.ack = null;
      ack({ ok: false, fallback: true, error: errMsg });
    } else {
      pick.sendChain.then(() =>
        sendTabMessage(pick.tabId, pick.frameId, {
          type: 'NATIVE_PICKER_CANCELLED',
          requestId: reqId,
          error: errMsg
        })
      );
    }
  }
  pendingPicks.clear();
}

function getNativePort() {
  if (sharedPort) return sharedPort;

  let port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (err) {
    return null;
  }

  sharedPort = port;
  portReady = false;

  port.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    portReady = true;

    const reqId = msg.requestId || '';

    // 1. One-shot RPC responses (ping, get_folder, list_folders, delete_folder, clear_all)
    if (reqId && pendingRpcs.has(reqId)) {
      const entry = pendingRpcs.get(reqId);
      pendingRpcs.delete(reqId);
      entry.resolve(msg);
      return;
    }

    // 2. Streaming pick responses
    if (reqId && pendingPicks.has(reqId)) {
      const pick = pendingPicks.get(reqId);
      if (pick.ack) {
        const ack = pick.ack;
        pick.ack = null;
        ack({ ok: true });
      }

      if (msg.type === 'file_start') {
        pick.sendChain = pick.sendChain.then(() =>
          sendTabMessage(pick.tabId, pick.frameId, {
            type: 'NATIVE_PICKER_FILE_START',
            requestId: reqId,
            fileIndex: msg.fileIndex,
            name: msg.name,
            mimeType: msg.mimeType,
            lastModified: msg.lastModified
          })
        );
        return;
      }

      if (msg.type === 'file_chunk') {
        pick.sendChain = pick.sendChain.then(() =>
          sendTabMessage(pick.tabId, pick.frameId, {
            type: 'NATIVE_PICKER_FILE_CHUNK',
            requestId: reqId,
            fileIndex: msg.fileIndex,
            chunkBase64: msg.chunkBase64
          })
        );
        return;
      }

      if (msg.type === 'complete') {
        pendingPicks.delete(reqId);
        pick.sendChain.then(() =>
          sendTabMessage(pick.tabId, pick.frameId, {
            type: 'NATIVE_PICKER_COMPLETE',
            requestId: reqId,
            folder: msg.folder || ''
          })
        );
        return;
      }

      if (msg.type === 'cancelled') {
        pendingPicks.delete(reqId);
        pick.sendChain.then(() =>
          sendTabMessage(pick.tabId, pick.frameId, {
            type: 'NATIVE_PICKER_CANCELLED',
            requestId: reqId
          })
        );
        return;
      }

      if (msg.type === 'error') {
        pendingPicks.delete(reqId);
        pick.sendChain.then(() =>
          sendTabMessage(pick.tabId, pick.frameId, {
            type: 'NATIVE_PICKER_ERROR',
            requestId: reqId,
            error: msg.error || 'Native host error'
          })
        );
      }
    }
  });

  port.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError?.message || 'Native host not installed or disconnected.';
    if (sharedPort === port) {
      sharedPort = null;
      portReady = false;
    }
    failAllPending(errMsg);
  });

  return port;
}

function callNativeRpc(payload) {
  return new Promise((resolve) => {
    const port = getNativePort();
    if (!port) {
      resolve({ ok: false, error: 'Failed to connect native host.' });
      return;
    }

    const requestId = 'rpc_' + Date.now() + '_' + ++rpcCounter;
    pendingRpcs.set(requestId, { resolve });

    try {
      port.postMessage({ ...payload, requestId });
    } catch (err) {
      pendingRpcs.delete(requestId);
      sharedPort = null;
      portReady = false;
      resolve({ ok: false, error: String(err) });
    }
  });
}

function handleNativePick(message, sender, sendResponse) {
  const tabId = sender.tab && sender.tab.id;
  const frameId = typeof sender.frameId === 'number' ? sender.frameId : 0;
  if (typeof tabId !== 'number') {
    sendResponse({ ok: false, fallback: true, error: 'No source tab found.' });
    return;
  }

  const port = getNativePort();
  if (!port) {
    sendResponse({ ok: false, fallback: true, error: 'Native host unavailable.' });
    return;
  }

  const reqId = message.requestId;
  const pickEntry = {
    tabId,
    frameId,
    sendChain: Promise.resolve(),
    ack: portReady ? null : sendResponse
  };
  pendingPicks.set(reqId, pickEntry);

  try {
    port.postMessage({
      action: 'pick',
      requestId: reqId,
      matchKey: message.matchKey,
      multiple: !!message.multiple,
      accept: message.accept || ''
    });

    if (portReady) {
      // Already connected and warm -> ack immediately with zero delay
      sendResponse({ ok: true });
    } else {
      // First connection: wait briefly so immediate onDisconnect triggers clean fallback
      setTimeout(() => {
        if (pickEntry.ack) {
          const ack = pickEntry.ack;
          pickEntry.ack = null;
          ack({ ok: true });
        }
      }, 120);
    }
  } catch (err) {
    pendingPicks.delete(reqId);
    sharedPort = null;
    portReady = false;
    sendResponse({ ok: false, fallback: true, error: String(err) });
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === 'OPEN_NATIVE_PICKER') {
    handleNativePick(message, sender, sendResponse);
    return true;
  }

  if (message.type === 'NATIVE_PREWARM') {
    const port = getNativePort();
    if (port) {
      try {
        port.postMessage({
          action: 'prewarm',
          matchKey: message.matchKey || ''
        });
      } catch {
        // ignore
      }
    }
    if (portReady) {
      sendResponse({ ok: true });
    } else {
      callNativeRpc({ action: 'ping' }).then(sendResponse);
    }
    return true;
  }

  if (message.type === 'NATIVE_PING') {
    callNativeRpc({ action: 'ping' }).then(sendResponse);
    return true;
  }

  if (message.type === 'NATIVE_GET_FOLDER') {
    callNativeRpc({ action: 'get_folder', matchKey: message.matchKey || '' }).then(sendResponse);
    return true;
  }

  if (message.type === 'NATIVE_LIST_FOLDERS') {
    callNativeRpc({ action: 'list_folders' }).then(sendResponse);
    return true;
  }

  if (message.type === 'NATIVE_DELETE_FOLDER') {
    callNativeRpc({ action: 'delete_folder', matchKey: message.matchKey || '' }).then(sendResponse);
    return true;
  }

  if (message.type === 'NATIVE_CLEAR_ALL') {
    callNativeRpc({ action: 'clear_all' }).then(sendResponse);
    return true;
  }
});

let restoringSettings = false;

async function syncOrRestoreSettings() {
  try {
    const localItems = await new Promise((resolve) => {
      chrome.storage.sync.get(null, (items) => {
        void chrome.runtime.lastError;
        resolve(items || {});
      });
    });

    const hasLocalSettings =
      typeof localItems.defaultGranularity === 'string' ||
      (localItems.siteOverrides && Object.keys(localItems.siteOverrides).length > 0) ||
      typeof localItems.enabled === 'boolean';

    if (!hasLocalSettings) {
      // Fresh install or reinstall -> restore persisted settings from settings.json if present
      const resp = await callNativeRpc({ action: 'get_settings' });
      if (resp && resp.ok && resp.settings && typeof resp.settings === 'object') {
        const restored = {
          enabled: resp.settings.enabled !== false,
          defaultGranularity: resp.settings.defaultGranularity || 'full_hash',
          siteOverrides: resp.settings.siteOverrides || {}
        };
        restoringSettings = true;
        chrome.storage.sync.set(restored, () => {
          void chrome.runtime.lastError;
          restoringSettings = false;
        });
      }
    } else {
      // Ensure local disk backup stays in sync with existing browser settings
      callNativeRpc({
        action: 'save_settings',
        settings: {
          enabled: localItems.enabled !== false,
          defaultGranularity: localItems.defaultGranularity || 'full_hash',
          siteOverrides: localItems.siteOverrides || {}
        }
      });
    }
  } catch {
    // ignore
  }
}

chrome.storage.onChanged.addListener((_changes, areaName) => {
  if (areaName !== 'sync' || restoringSettings) return;
  chrome.storage.sync.get(
    { enabled: true, defaultGranularity: 'full_hash', siteOverrides: {} },
    (items) => {
      if (chrome.runtime.lastError) return;
      callNativeRpc({
        action: 'save_settings',
        settings: {
          enabled: items.enabled !== false,
          defaultGranularity: items.defaultGranularity || 'full_hash',
          siteOverrides: items.siteOverrides || {}
        }
      });
    }
  );
});

chrome.runtime.onInstalled.addListener(() => {
  syncOrRestoreSettings();
});

// Pre-warm the native host and restore settings if this is a fresh reinstall
callNativeRpc({ action: 'ping' }).then((resp) => {
  if (resp && resp.ok) {
    syncOrRestoreSettings();
  }
});
