// MAIN world content script:
// Intercepts <input type="file"> clicks (direct, <label>, and programmatic input.click()).
// - When the Windows Native Helper is installed: opens the native Windows file dialog directly
//   at each page's saved folder (works on both HTTP and HTTPS, zero extra browser windows).
// - If the Native Helper is not installed yet: uses Edge's showOpenFilePicker({ id }) on
//   HTTPS/localhost, or falls back cleanly to Edge's default file dialog on HTTP (no extra window).

(function () {
  if (window.__RUF_INITIALIZED__) return;
  window.__RUF_INITIALIZED__ = true;

  const MSG_SOURCE_MAIN = 'ruf-main-world';
  const MSG_SOURCE_BRIDGE = 'ruf-isolated-bridge';

  let settings = {
    enabled: true,
    defaultGranularity: 'full_hash',
    siteOverrides: {}
  };
  let nativeAvailable = null; // true | false | null

  const nativeInputClick = HTMLInputElement.prototype.click;
  const bypassInputs = new WeakSet();
  const pendingNativeInputs = new Map();
  let pickerInFlight = false;
  let reqCounter = 0;

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== MSG_SOURCE_BRIDGE) return;

    if (data.type === 'RUF_STATE') {
      if (data.settings) settings = data.settings;
      if (typeof data.nativeAvailable === 'boolean') {
        nativeAvailable = data.nativeAvailable;
      }
      return;
    }

    if (data.type === 'RUF_NATIVE_PICKER_RESULT') {
      pickerInFlight = false;
      const input = pendingNativeInputs.get(data.requestId);
      pendingNativeInputs.delete(data.requestId);
      if (!input) return;

      if (data.fallback) {
        // Native host is not installed -> fall back cleanly to browser default
        triggerNativeFallback(input);
        return;
      }

      if (data.cancelled || !data.files || data.files.length === 0) {
        input.dispatchEvent(new Event('cancel', { bubbles: false }));
        return;
      }

      try {
        const reconstructed = data.files.map((f) => {
          const byteArrays = (f.chunks || []).map((b64) => base64ToUint8Array(b64));
          return new File(byteArrays, f.name, {
            type: f.type || '',
            lastModified: f.lastModified || Date.now()
          });
        });
        applyFilesToInput(input, reconstructed);
      } catch (err) {
        console.warn('[Remember Upload Folder] Failed to apply files:', err);
      }
    }
  });

  window.postMessage({ source: MSG_SOURCE_MAIN, type: 'RUF_REQUEST_STATE' }, '*');

  function base64ToUint8Array(base64) {
    if (!base64) return new Uint8Array(0);
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function getEffectiveGranularity() {
    if (!settings || !settings.enabled) return 'disabled';
    const origin = location.origin;
    if (settings.siteOverrides && settings.siteOverrides[origin]) {
      return settings.siteOverrides[origin];
    }
    return settings.defaultGranularity || 'full_hash';
  }

  function computeMatchKey(granularity) {
    const normalizedPath =
      location.pathname.length > 1 && location.pathname.endsWith('/')
        ? location.pathname.slice(0, -1)
        : location.pathname;

    switch (granularity) {
      case 'origin':
        return location.origin;
      case 'full':
        return location.origin + normalizedPath + location.search;
      case 'full_hash':
        return location.origin + normalizedPath + location.search + location.hash;
      case 'path':
      default:
        return location.origin + normalizedPath;
    }
  }

  function hashToPickerId(key) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < key.length; i++) {
      const ch = key.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch + (i + 1) * 31;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    const p1 = (h1 >>> 0).toString(36).padStart(7, '0');
    const p2 = (h2 >>> 0).toString(36).padStart(7, '0');
    return 'ruf_' + p1 + '_' + p2;
  }

  const EXT_TO_MIME = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.zip': 'application/zip',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.mp4': 'video/mp4'
  };

  const WILDCARD_EXTS = {
    'image/*': ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif'],
    'video/*': ['.mp4', '.webm', '.mov', '.avi', '.mkv'],
    'audio/*': ['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac'],
    'text/*': ['.txt', '.csv', '.md', '.json', '.xml', '.html', '.log']
  };

  function parseAcceptToPickerTypes(acceptAttr) {
    if (!acceptAttr || typeof acceptAttr !== 'string') return null;
    const tokens = acceptAttr
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) return null;

    const acceptMap = {};
    for (const token of tokens) {
      if (token === '*/*') return null;
      if (WILDCARD_EXTS[token]) {
        acceptMap[token] = Array.from(new Set([...(acceptMap[token] || []), ...WILDCARD_EXTS[token]]));
      } else if (/^\.[a-z0-9]{1,16}$/.test(token)) {
        const mime = EXT_TO_MIME[token] || 'application/octet-stream';
        acceptMap[mime] = Array.from(new Set([...(acceptMap[mime] || []), token]));
      }
    }
    if (Object.keys(acceptMap).length === 0) return null;
    return [{ description: '允许的文件', accept: acceptMap }];
  }

  function applyFilesToInput(input, files) {
    const dt = new DataTransfer();
    for (const file of files) {
      dt.items.add(file);
    }
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  function triggerNativeFallback(input) {
    bypassInputs.add(input);
    try {
      nativeInputClick.call(input);
    } finally {
      setTimeout(() => bypassInputs.delete(input), 100);
    }
  }

  function shouldInterceptInput(input) {
    if (!(input instanceof HTMLInputElement)) return false;
    if (input.type !== 'file') return false;
    if (input.disabled) return false;
    if (input.webkitdirectory) return false;
    if (bypassInputs.has(input)) return false;
    if (getEffectiveGranularity() === 'disabled') return false;
    // If native helper is confirmed NOT installed AND we're on plain http://, let Edge's native picker run directly (no extra window)
    if (nativeAvailable === false && (!window.isSecureContext || typeof window.showOpenFilePicker !== 'function')) {
      return false;
    }
    return true;
  }

  async function openPickerForInput(input) {
    if (pickerInFlight) return;

    const granularity = getEffectiveGranularity();
    if (granularity === 'disabled') {
      triggerNativeFallback(input);
      return;
    }

    const matchKey = computeMatchKey(granularity);
    const multiple = !!input.multiple;
    const acceptAttr = input.getAttribute('accept') || '';

    // Primary path: Windows Native Helper (works on both HTTP & HTTPS, zero extra browser windows)
    if (nativeAvailable !== false) {
      pickerInFlight = true;
      const requestId = 'req_' + Date.now() + '_' + ++reqCounter;
      pendingNativeInputs.set(requestId, input);

      window.postMessage(
        {
          source: MSG_SOURCE_MAIN,
          type: 'RUF_NATIVE_PICKER_REQUEST',
          requestId,
          matchKey,
          multiple,
          accept: acceptAttr
        },
        '*'
      );
      return;
    }

    // Fallback when Native Helper is not installed on HTTPS/localhost: showOpenFilePicker({ id })
    if (window.isSecureContext && typeof window.showOpenFilePicker === 'function') {
      pickerInFlight = true;
      const baseOptions = {
        id: hashToPickerId(matchKey),
        multiple,
        excludeAcceptAllOption: false
      };
      const types = parseAcceptToPickerTypes(acceptAttr);
      const options = types ? { ...baseOptions, types } : baseOptions;

      try {
        let handles;
        try {
          handles = await window.showOpenFilePicker(options);
        } catch (err) {
          if (err && err.name === 'TypeError' && options.types) {
            handles = await window.showOpenFilePicker(baseOptions);
          } else {
            throw err;
          }
        }
        const files = await Promise.all(handles.map((h) => h.getFile()));
        applyFilesToInput(input, files);
      } catch (err) {
        if (err && err.name === 'AbortError') {
          input.dispatchEvent(new Event('cancel', { bubbles: false }));
        } else {
          triggerNativeFallback(input);
        }
      } finally {
        pickerInFlight = false;
      }
      return;
    }

    triggerNativeFallback(input);
  }

  window.addEventListener(
    'click',
    (event) => {
      const target = event.target;
      if (!shouldInterceptInput(target)) return;
      event.preventDefault();
      openPickerForInput(target);
    },
    true
  );

  HTMLInputElement.prototype.click = function () {
    if (shouldInterceptInput(this)) {
      openPickerForInput(this);
      return;
    }
    return nativeInputClick.apply(this, arguments);
  };
})();
