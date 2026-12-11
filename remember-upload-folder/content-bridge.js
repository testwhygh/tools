// ISOLATED world content script:
// 1. Loads settings from chrome.storage.sync + checks native host availability.
// 2. Relays native Windows file picker requests and file chunks between MAIN world and background.js.

(function () {
  const MSG_SOURCE_MAIN = 'ruf-main-world';
  const MSG_SOURCE_BRIDGE = 'ruf-isolated-bridge';

  const DEFAULT_SETTINGS = {
    enabled: true,
    defaultGranularity: 'full_hash',
    siteOverrides: {}
  };

  let currentSettings = { ...DEFAULT_SETTINGS };
  let nativeAvailable = null; // true | false | null (unknown)

  function pushStateToMain() {
    window.postMessage(
      {
        source: MSG_SOURCE_BRIDGE,
        type: 'RUF_STATE',
        settings: currentSettings,
        nativeAvailable
      },
      '*'
    );
  }

  function computeLocalMatchKey(settings) {
    if (!settings || !settings.enabled) return '';
    const origin = location.origin;
    const gran =
      (settings.siteOverrides && settings.siteOverrides[origin]) ||
      settings.defaultGranularity ||
      'full_hash';
    if (gran === 'disabled') return '';
    const normPath =
      location.pathname.length > 1 && location.pathname.endsWith('/')
        ? location.pathname.slice(0, -1)
        : location.pathname;
    if (gran === 'origin') return origin;
    if (gran === 'full') return origin + normPath + location.search;
    if (gran === 'full_hash') return origin + normPath + location.search + location.hash;
    return origin + normPath;
  }

  function loadSettings() {
    try {
      chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => {
        if (chrome.runtime.lastError) return;
        currentSettings = {
          enabled: items.enabled !== false,
          defaultGranularity: items.defaultGranularity || 'full_hash',
          siteOverrides: items.siteOverrides || {}
        };
        pushStateToMain();
        prewarmNativeHost();
      });
    } catch {
      // ignore if extension reloaded
    }
  }

  function prewarmNativeHost() {
    try {
      const matchKey = computeLocalMatchKey(currentSettings);
      chrome.runtime.sendMessage({ type: 'NATIVE_PREWARM', matchKey }, (resp) => {
        if (chrome.runtime.lastError) return;
        nativeAvailable = !!(resp && resp.ok);
        pushStateToMain();
      });
    } catch {
      // ignore
    }
  }

  chrome.storage.onChanged.addListener((_changes, areaName) => {
    if (areaName !== 'sync') return;
    loadSettings();
  });

  // Listen for messages from MAIN world
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== MSG_SOURCE_MAIN) return;

    if (data.type === 'RUF_REQUEST_STATE') {
      pushStateToMain();
      return;
    }

    if (data.type === 'RUF_NATIVE_PICKER_REQUEST') {
      try {
        chrome.runtime.sendMessage(
          {
            type: 'OPEN_NATIVE_PICKER',
            requestId: data.requestId,
            matchKey: data.matchKey,
            multiple: !!data.multiple,
            accept: data.accept || ''
          },
          (resp) => {
            if (chrome.runtime.lastError || (resp && resp.fallback)) {
              nativeAvailable = false;
              pushStateToMain();
              window.postMessage(
                {
                  source: MSG_SOURCE_BRIDGE,
                  type: 'RUF_NATIVE_PICKER_RESULT',
                  requestId: data.requestId,
                  fallback: true,
                  error: (resp && resp.error) || chrome.runtime.lastError?.message || 'Native host unavailable'
                },
                '*'
              );
            }
          }
        );
      } catch (err) {
        window.postMessage(
          {
            source: MSG_SOURCE_BRIDGE,
            type: 'RUF_NATIVE_PICKER_RESULT',
            requestId: data.requestId,
            fallback: true,
            error: String(err)
          },
          '*'
        );
      }
    }
  });

  // Receive streamed file chunks from background.js
  const incomingTransfers = new Map();

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return;

    if (message.type === 'NATIVE_PICKER_CANCELLED' || message.type === 'NATIVE_PICKER_ERROR') {
      incomingTransfers.delete(message.requestId);
      window.postMessage(
        {
          source: MSG_SOURCE_BRIDGE,
          type: 'RUF_NATIVE_PICKER_RESULT',
          requestId: message.requestId,
          cancelled: true,
          error: message.error || ''
        },
        '*'
      );
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'NATIVE_PICKER_FILE_START') {
      if (!incomingTransfers.has(message.requestId)) {
        incomingTransfers.set(message.requestId, { files: [] });
      }
      const entry = incomingTransfers.get(message.requestId);
      entry.files[message.fileIndex] = {
        name: message.name,
        type: message.mimeType,
        lastModified: message.lastModified,
        chunks: []
      };
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'NATIVE_PICKER_FILE_CHUNK') {
      const entry = incomingTransfers.get(message.requestId);
      if (entry && entry.files[message.fileIndex]) {
        entry.files[message.fileIndex].chunks.push(message.chunkBase64);
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'NATIVE_PICKER_COMPLETE') {
      const entry = incomingTransfers.get(message.requestId);
      incomingTransfers.delete(message.requestId);
      window.postMessage(
        {
          source: MSG_SOURCE_BRIDGE,
          type: 'RUF_NATIVE_PICKER_RESULT',
          requestId: message.requestId,
          cancelled: false,
          files: entry ? entry.files : []
        },
        '*'
      );
      sendResponse({ ok: true });
      return;
    }
  });

  loadSettings();
})();
