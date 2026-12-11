// Extension toolbar popup logic (zh-CN)

(function () {
  const globalToggle = document.getElementById('globalToggle');
  const nativeBadge = document.getElementById('nativeBadge');
  const nativeSetupBox = document.getElementById('nativeSetupBox');
  const nativeConnectedBox = document.getElementById('nativeConnectedBox');
  const recheckNativeBtn = document.getElementById('recheckNativeBtn');
  const savedCountText = document.getElementById('savedCountText');
  const clearAllFoldersBtn = document.getElementById('clearAllFoldersBtn');

  const modeBadge = document.getElementById('modeBadge');
  const currentOriginEl = document.getElementById('currentOrigin');
  const siteRuleSelect = document.getElementById('siteRuleSelect');
  const previewBox = document.getElementById('previewBox');
  const matchKeyPreview = document.getElementById('matchKeyPreview');
  const savedFolderRow = document.getElementById('savedFolderRow');
  const savedFolderPreview = document.getElementById('savedFolderPreview');
  const clearCurrentFolderBtn = document.getElementById('clearCurrentFolderBtn');

  const defaultGranularitySelect = document.getElementById('defaultGranularitySelect');
  const overrideCountEl = document.getElementById('overrideCount');
  const overrideListEl = document.getElementById('overrideList');
  const emptyOverridesEl = document.getElementById('emptyOverrides');

  const RULE_LABELS = {
    path: '域名 + 路径',
    full: '完整 URL（含 ? 参数）',
    full_hash: '完整 URL + 锚点（含 #）',
    origin: '仅按域名',
    disabled: '已禁用'
  };

  let settings = { ...DEFAULT_SETTINGS, siteOverrides: {} };
  let activeTabUrl = null;
  let activeOrigin = null;
  let activeMatchKey = null;
  let isWebPage = false;
  let isSecurePage = false;
  let nativeConnected = false;
  let nativeVersion = '';
  let savedFoldersMap = {};

  // Fixed extension ID is embedded in manifest.json & install.bat

  function sendBg(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        void chrome.runtime.lastError;
        resolve(resp || {});
      });
    });
  }

  function saveSettings() {
    chrome.storage.sync.set(settings, () => {
      render();
    });
  }

  async function refreshNativeStatus() {
    const ping = await sendBg({ type: 'NATIVE_PING' });
    nativeConnected = !!(ping && ping.ok);
    nativeVersion = ping.version || '';

    if (nativeConnected) {
      const listResp = await sendBg({ type: 'NATIVE_LIST_FOLDERS' });
      savedFoldersMap = (listResp && listResp.folders) || {};
    } else {
      savedFoldersMap = {};
    }
    render();
  }

  function render() {
    globalToggle.checked = !!settings.enabled;
    defaultGranularitySelect.value = settings.defaultGranularity || 'full_hash';
    defaultGranularitySelect.disabled = !settings.enabled;

    // Native Helper status
    if (nativeConnected) {
      nativeBadge.textContent = nativeVersion ? `已连接 v${nativeVersion}` : '已连接';
      nativeBadge.className = 'mode-badge direct';
      nativeSetupBox.hidden = true;
      nativeConnectedBox.hidden = false;
      const count = Object.keys(savedFoldersMap).length;
      savedCountText.textContent = `已记忆 ${count} 个目录`;
      clearAllFoldersBtn.hidden = count === 0;
    } else {
      nativeBadge.textContent = '未安装';
      nativeBadge.className = 'mode-badge warn';
      nativeSetupBox.hidden = false;
      nativeConnectedBox.hidden = true;
    }

    // Current page card
    if (!isWebPage || !activeOrigin) {
      currentOriginEl.textContent = '非普通网页';
      siteRuleSelect.disabled = true;
      siteRuleSelect.value = '__default__';
      modeBadge.textContent = '未激活';
      modeBadge.className = 'mode-badge disabled';
      previewBox.hidden = true;
      activeMatchKey = null;
    } else {
      currentOriginEl.textContent = activeOrigin;
      siteRuleSelect.disabled = !settings.enabled;
      const override = settings.siteOverrides[activeOrigin];
      siteRuleSelect.value = override || '__default__';

      const effective = getEffectiveGranularity(settings, activeOrigin);
      if (effective === 'disabled') {
        modeBadge.textContent = '已禁用';
        modeBadge.className = 'mode-badge disabled';
        previewBox.hidden = true;
        activeMatchKey = null;
      } else {
        activeMatchKey = computeMatchKey(activeTabUrl, effective);
        matchKeyPreview.textContent = activeMatchKey;
        previewBox.hidden = false;

        if (nativeConnected) {
          modeBadge.textContent = '原生文件框';
          modeBadge.className = 'mode-badge direct';
          savedFolderRow.hidden = false;
          const savedPath = savedFoldersMap[activeMatchKey] || '';
          if (savedPath) {
            savedFolderPreview.textContent = savedPath;
            savedFolderPreview.className = 'preview-folder';
            clearCurrentFolderBtn.hidden = false;
          } else {
            savedFolderPreview.textContent = '尚未记录（下次上传后自动保存）';
            savedFolderPreview.className = 'preview-folder empty';
            clearCurrentFolderBtn.hidden = true;
          }
        } else if (isSecurePage) {
          modeBadge.textContent = '浏览器兼容模式';
          modeBadge.className = 'mode-badge warn';
          savedFolderRow.hidden = true;
        } else {
          modeBadge.textContent = '需安装本地助手';
          modeBadge.className = 'mode-badge warn';
          savedFolderRow.hidden = true;
        }
      }
    }

    // Site overrides list
    const entries = Object.entries(settings.siteOverrides || {});
    overrideCountEl.textContent = String(entries.length);
    overrideListEl.innerHTML = '';

    if (entries.length === 0) {
      emptyOverridesEl.hidden = false;
    } else {
      emptyOverridesEl.hidden = true;
      for (const [origin, rule] of entries) {
        const li = document.createElement('li');
        li.className = 'override-item';

        const info = document.createElement('div');
        info.className = 'override-info';

        const origDiv = document.createElement('div');
        origDiv.className = 'override-origin';
        origDiv.textContent = origin;
        origDiv.title = origin;

        const modeDiv = document.createElement('div');
        modeDiv.className = 'override-mode';
        modeDiv.textContent = RULE_LABELS[rule] || rule;

        info.appendChild(origDiv);
        info.appendChild(modeDiv);

        const removeBtn = document.createElement('button');
        removeBtn.className = 'remove-btn';
        removeBtn.type = 'button';
        removeBtn.title = '删除此规则';
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', () => {
          delete settings.siteOverrides[origin];
          saveSettings();
        });

        li.appendChild(info);
        li.appendChild(removeBtn);
        overrideListEl.appendChild(li);
      }
    }
  }

  globalToggle.addEventListener('change', () => {
    settings.enabled = globalToggle.checked;
    saveSettings();
  });

  defaultGranularitySelect.addEventListener('change', () => {
    settings.defaultGranularity = defaultGranularitySelect.value;
    saveSettings();
  });

  siteRuleSelect.addEventListener('change', () => {
    if (!activeOrigin) return;
    const val = siteRuleSelect.value;
    if (val === '__default__') {
      delete settings.siteOverrides[activeOrigin];
    } else {
      settings.siteOverrides[activeOrigin] = val;
    }
    saveSettings();
  });

  recheckNativeBtn.addEventListener('click', async () => {
    recheckNativeBtn.disabled = true;
    recheckNativeBtn.textContent = '检测中...';
    await refreshNativeStatus();
    recheckNativeBtn.disabled = false;
    recheckNativeBtn.textContent = '重新检测';
  });

  clearCurrentFolderBtn.addEventListener('click', async () => {
    if (!activeMatchKey) return;
    await sendBg({ type: 'NATIVE_DELETE_FOLDER', matchKey: activeMatchKey });
    delete savedFoldersMap[activeMatchKey];
    render();
  });

  clearAllFoldersBtn.addEventListener('click', async () => {
    await sendBg({ type: 'NATIVE_CLEAR_ALL' });
    savedFoldersMap = {};
    render();
  });

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (tab && tab.url) {
      try {
        const u = new URL(tab.url);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          isWebPage = true;
          activeTabUrl = tab.url;
          activeOrigin = u.origin;
          isSecurePage =
            u.protocol === 'https:' ||
            u.hostname === 'localhost' ||
            u.hostname === '127.0.0.1' ||
            u.hostname === '[::1]';
        }
      } catch {
        // ignore
      }
    }

    chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => {
      settings = {
        enabled: items.enabled !== false,
        defaultGranularity: items.defaultGranularity || 'full_hash',
        siteOverrides: items.siteOverrides || {}
      };
      render();
      refreshNativeStatus();
    });
  });
})();
