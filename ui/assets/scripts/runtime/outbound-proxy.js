// outbound-proxy.js — Global outbound proxy settings (gateway + connection probe + Cursor Core)

let outboundProxyDraft = {
  mode: 'system',
  customUrl: '',
  systemUrl: null,
  effectiveUrl: '',
  cursorCoreSynced: false,
};

function proxyText(key, fallback) {
  const fn = (window.ByokI18n && typeof window.ByokI18n.translate === 'function')
    ? window.ByokI18n.translate
    : (typeof window.t === 'function' ? window.t : null);
  if (fn) {
    const val = fn(key);
    if (val && val !== key) return val;
  }
  return fallback;
}

function renderOutboundProxyControls() {
  const mode = outboundProxyDraft.mode || 'system';
  document.querySelectorAll('[data-outbound-proxy-mode]').forEach((btn) => {
    const active = btn.getAttribute('data-outbound-proxy-mode') === mode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });

  const customRow = document.getElementById('outboundProxyCustomRow');
  if (customRow) {
    customRow.hidden = mode !== 'custom';
  }
  const customInput = document.getElementById('outboundProxyCustomInput');
  if (customInput && document.activeElement !== customInput) {
    customInput.value = outboundProxyDraft.customUrl || '';
  }

  const statusEl = document.getElementById('outboundProxyStatusText');
  if (!statusEl) return;
  if (mode === 'direct') {
    statusEl.textContent = proxyText('outboundProxy.statusDirect', 'Direct mode enabled; bypassing system proxy');
  } else if (mode === 'custom') {
    const addr = (customInput ? customInput.value : outboundProxyDraft.customUrl || '').trim();
    statusEl.textContent = addr
      ? `${proxyText('outboundProxy.statusCustomPrefix', 'Outbound via custom proxy: ')}${addr}`
      : proxyText('outboundProxy.statusCustomEmpty', 'Enter a local or LAN proxy URL, e.g. http://127.0.0.1:7897 or socks5://127.0.0.1:10808');
  } else if (outboundProxyDraft.systemUrl) {
    statusEl.textContent = `${proxyText('outboundProxy.statusSystemDetectedPrefix', 'System proxy detected: ')}${outboundProxyDraft.systemUrl}`;
  } else {
    statusEl.textContent = proxyText('outboundProxy.statusSystemMissing', 'No system proxy detected; switch to Custom if your VPN uses PAC or browser-only mode');
  }
}

function selectOutboundProxyMode(mode) {
  const normalized = ['system', 'custom', 'direct'].includes(String(mode)) ? String(mode) : 'system';
  outboundProxyDraft.mode = normalized;
  renderOutboundProxyControls();
}

async function loadOutboundProxySettings() {
  if (!invoke) {
    renderOutboundProxyControls();
    return outboundProxyDraft;
  }
  const statusEl = document.getElementById('outboundProxyStatusText');
  if (statusEl && typeof loadingHtml === 'function') {
    statusEl.innerHTML = loadingHtml(proxyText('outboundProxy.detecting', 'Detecting system proxy'));
  }
  try {
    const view = await invoke('get_outbound_proxy_settings');
    outboundProxyDraft = {
      mode: view?.mode || 'system',
      customUrl: view?.customUrl || '',
      systemUrl: view?.systemUrl || null,
      effectiveUrl: view?.effectiveUrl || '',
      cursorCoreSynced: Boolean(view?.cursorCoreSynced),
    };
    renderOutboundProxyControls();
    return outboundProxyDraft;
  } catch (e) {
    if (statusEl) {
      statusEl.textContent = `${proxyText('outboundProxy.loadFailedPrefix', 'Failed to read proxy status: ')}${e}`;
    }
    addLog('warn', `[outbound-proxy] load failed: ${e}`);
    return outboundProxyDraft;
  }
}

async function refreshOutboundProxySettings(triggerEl) {
  const btn = triggerEl || document.getElementById('outboundProxyRefreshBtn');
  if (btn && typeof setLoading === 'function') {
    setLoading(btn, proxyText('outboundProxy.detectingShort', 'Detecting'));
  }
  try {
    await loadOutboundProxySettings();
  } finally {
    if (btn && typeof clearLoading === 'function') clearLoading(btn);
  }
}

async function saveOutboundProxySettings(triggerEl) {
  if (!invoke) {
    if (typeof showCustomAlert === 'function') {
      showCustomAlert(
        proxyText('outboundProxy.bridgeMissing', 'Desktop bridge unavailable; cannot save proxy settings.'),
        proxyText('outboundProxy.saveFailedTitle', 'Save Failed'),
        'error',
      );
    }
    return;
  }
  const btn = triggerEl || document.getElementById('outboundProxySaveBtn');
  const customInput = document.getElementById('outboundProxyCustomInput');
  const customUrl = customInput ? customInput.value.trim() : (outboundProxyDraft.customUrl || '').trim();
  const mode = outboundProxyDraft.mode || 'system';
  if (btn && typeof setLoading === 'function') {
    setLoading(btn, proxyText('outboundProxy.savingShort', 'Saving'));
  }
  try {
    const view = await invoke('set_outbound_proxy_settings', { mode, customUrl });
    outboundProxyDraft = {
      mode: view?.mode || mode,
      customUrl: view?.customUrl ?? customUrl,
      systemUrl: view?.systemUrl || null,
      effectiveUrl: view?.effectiveUrl || '',
      cursorCoreSynced: Boolean(view?.cursorCoreSynced),
    };
    renderOutboundProxyControls();
    addLog('ok', `[outbound-proxy] updated: mode=${mode}${view?.effectiveUrl ? ` url=${view.effectiveUrl}` : ''}`);
    if (typeof showBottomToast === 'function') {
      showBottomToast(proxyText('outboundProxy.savedToast', 'Outbound proxy settings saved and applied'), 'success');
    }
  } catch (e) {
    addLog('err', `[outbound-proxy] save failed: ${e}`);
    if (typeof showCustomAlert === 'function') {
      showCustomAlert(String(e), proxyText('outboundProxy.saveFailedTitle', 'Save Failed'), 'error');
    }
  } finally {
    if (btn && typeof clearLoading === 'function') clearLoading(btn);
  }
}

(function bindOutboundProxyInputs() {
  const customInput = document.getElementById('outboundProxyCustomInput');
  if (!customInput || customInput.dataset.bound === '1') return;
  customInput.dataset.bound = '1';
  customInput.addEventListener('input', () => {
    outboundProxyDraft.customUrl = customInput.value;
    if (outboundProxyDraft.mode === 'custom') renderOutboundProxyControls();
  });
  customInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveOutboundProxySettings();
    }
  });
})();

(function mirrorFns(g) {
  g.loadOutboundProxySettings = loadOutboundProxySettings;
  g.selectOutboundProxyMode = selectOutboundProxyMode;
  g.refreshOutboundProxySettings = refreshOutboundProxySettings;
  g.saveOutboundProxySettings = saveOutboundProxySettings;
})(globalThis);
