// platforms/antigravity_enhance_ops.js — 增强插件单项安装/更新/卸载执行态
// 职责：把「一次安装动作」变成卡片上可观测的执行态（阶段进度、失败原因、重试、批量串行更新）。

// ─── 单项执行态：后端进度事件 → 卡片内进度条；失败留在卡片上可重试 ───
function enhanceRunningOp(appId) {
  const state = appState(appId);
  for (const [itemId, op] of state.ops) {
    if (op?.status === 'running') return { itemId, op };
  }
  return null;
}

function setEnhanceOp(appId, itemId, op) {
  const state = appState(appId);
  if (op) state.ops.set(itemId, op);
  else state.ops.delete(itemId);
}

function patchEnhanceProgressDom(appId, itemId, op) {
  const list = document.getElementById(appCfg(appId).listId);
  const card = list?.querySelector(`.enhance-card[data-enhance-item="${itemId}"]`);
  const fill = card?.querySelector('.enhance-op-progress-fill');
  if (!card || !fill) {
    renderAntigravityEnhanceCards(appId);
    return;
  }
  const pct = Math.max(0, Math.min(100, Number(op.percent) || 0));
  fill.style.width = `${pct}%`;
  const stageEl = card.querySelector('.enhance-op-progress-stage');
  if (stageEl && op.message) stageEl.textContent = op.message;
  const pctEl = card.querySelector('.enhance-op-progress-pct');
  if (pctEl) pctEl.textContent = `${pct}%`;
}

let _enhanceProgressUnlisten = null;
function bindAntigravityEnhanceProgressEvents() {
  if (_enhanceProgressUnlisten) return;
  if (typeof tauriEvent === 'undefined' || !tauriEvent?.listen) return;
  tauriEvent.listen('enhance-progress', (event) => {
    const payload = event?.payload || {};
    const itemId = payload.id;
    if (!itemId) return;
    const op = appState('antigravity').ops.get(itemId);
    if (!op || op.status !== 'running') return;
    if (payload.stage) op.stage = payload.stage;
    if (payload.message) op.message = payload.message;
    const pct = Number(payload.percent);
    if (Number.isFinite(pct)) op.percent = pct;
    patchEnhanceProgressDom('antigravity', itemId, op);
  }).then((unlisten) => { _enhanceProgressUnlisten = unlisten; }).catch(() => {});
}

function isEnhanceModalActive(appId) {
  return Boolean(document.getElementById(appCfg(appId).modalId)?.classList.contains('active'));
}

async function runEnhanceItemOp(appId, itemId, opts) {
  const id = normalizeEnhanceApp(appId);
  const state = appState(id);
  if (!itemId || typeof invoke !== 'function') return false;
  if (enhanceRunningOp(id)) return false;
  bindAntigravityEnhanceProgressEvents();

  const btn = opts.triggerEl && typeof opts.triggerEl.querySelectorAll === 'function' ? opts.triggerEl : null;
  const before = (state.items || []).find((x) => x.id === itemId) || null;
  if (btn && typeof setLoading === 'function') setLoading(btn, et(opts.loadingKey || 'agEnhance.installing'));
  const retryOpts = { ...opts };
  delete retryOpts.triggerEl;
  state.lastAction.set(itemId, retryOpts);
  setEnhanceOp(id, itemId, {
    status: 'running',
    action: opts.action,
    stage: 'preparing',
    message: et('agEnhance.stagePreparing'),
    percent: 3,
    error: ''
  });
  appendAntigravityEnhanceLog(`${et(opts.startKey)}${itemId}`, 'info', id);
  renderAntigravityEnhanceCards(id);

  try {
    const output = await invoke(opts.command, opts.buildPayload(itemId));
    if (output && String(output).trim()) appendAntigravityEnhanceLog(String(output).trim(), 'ok', id);
    await loadAntigravityEnhanceData(id);
    const after = (state.items || []).find((x) => x.id === itemId) || null;
    // 生效判据：安装后状态必须真的变成已安装，卸载后必须真的消失，否则按失败暴露给用户重试
    if (opts.action === 'install' && after && !after.installed) {
      throw new Error(et('agEnhance.notEffectiveWarn'));
    }
    if (opts.action === 'uninstall' && after?.installed) {
      throw new Error(et('agEnhance.uninstallNotEffectiveWarn'));
    }
    if (opts.action === 'install' && before?.installed && before.version && after?.version
      && after.version === before.version && (before.hasUpdate || opts.forceUpdate)) {
      appendAntigravityEnhanceLog(et('agEnhance.versionUnchangedWarn'), 'warn', id);
    }
    setEnhanceOp(id, itemId, null);
    renderAntigravityEnhanceCards(id);
    appendAntigravityEnhanceLog(et(opts.doneKey), 'ok', id);
    if (!opts.skipToast && typeof showBottomToast === 'function') showBottomToast(et(opts.toastKey), 'success');
    if (!opts.skipRestart) await promptRestartAfterEnhanceChange(opts.restartKey, id);
    return true;
  } catch (err) {
    const rawMessage = String(err?.message || err || '').trim();
    const friendly = friendlyEnhanceError(rawMessage) || et(opts.failTitleKey);
    setEnhanceOp(id, itemId, {
      status: 'failed',
      action: opts.action,
      stage: '',
      message: '',
      percent: 0,
      error: friendly,
      rawError: rawMessage
    });
    renderAntigravityEnhanceCards(id);
    appendAntigravityEnhanceLog(rawMessage || et(opts.failTitleKey), 'err', id);
    if (typeof showBottomToast === 'function') showBottomToast(friendly, 'error');
    if (!isEnhanceModalActive(id) && typeof showCustomAlert === 'function') {
      showCustomAlert(rawMessage, et(opts.failTitleKey), 'error');
    }
    return false;
  } finally {
    if (btn && typeof clearLoading === 'function') clearLoading(btn);
  }
}

async function confirmAndRunEnhanceOp(triggerEl, itemId, opts) {
  const btn = typeof triggerEl === 'string' ? null : triggerEl;
  const appId = resolveEnhanceApp(btn, 'antigravity');
  if (!itemId || typeof invoke !== 'function') return false;
  if (enhanceRunningOp(appId)) {
    if (typeof showBottomToast === 'function') showBottomToast(et('agEnhance.waitingOtherOp'), 'info');
    return false;
  }
  const confirmMessage = opts.confirmText || et(opts.confirmKey);
  const confirmed = typeof showCustomConfirm === 'function'
    ? await showCustomConfirm(confirmMessage, et(opts.confirmTitleKey), 'warn')
    : true;
  if (!confirmed) return false;
  return runEnhanceItemOp(appId, itemId, { ...opts, triggerEl: btn });
}

function installAntigravityEnhance(triggerEl, id) {
  const itemId = typeof triggerEl === 'string' ? triggerEl : id;
  const items = appState('antigravity').items || [];
  const item = items.find((x) => x.id === itemId) || { id: itemId };
  // 未安装时强制拉上游最新安装器，避免装到本地缓存的旧版本
  const forceUpdate = !item?.installed || Boolean(item?.hasUpdate);
  return confirmAndRunEnhanceOp(triggerEl, itemId, {
    confirmText: buildEnhanceInstallConfirmText(items, item, et),
    confirmKey: getBaseInstallConfirmKey(itemId),
    confirmTitleKey: 'agEnhance.installTitle',
    loadingKey: 'agEnhance.installing',
    startKey: 'agEnhance.installStart',
    failTitleKey: 'agEnhance.installFailTitle',
    command: 'install_antigravity_enhance',
    buildPayload: (argId) => ({ id: argId, forceUpdate }),
    forceUpdate,
    doneKey: 'agEnhance.installDone',
    toastKey: 'agEnhance.installToast',
    restartKey: 'agEnhance.installRestartPrompt',
    action: 'install'
  });
}

function uninstallAntigravityEnhance(triggerEl, id) {
  const itemId = typeof triggerEl === 'string' ? triggerEl : id;
  return confirmAndRunEnhanceOp(triggerEl, itemId, {
    confirmKey: getBaseUninstallConfirmKey(itemId),
    confirmTitleKey: 'agEnhance.uninstallTitle',
    loadingKey: 'agEnhance.uninstalling',
    startKey: 'agEnhance.uninstallStart',
    failTitleKey: 'agEnhance.uninstallFailTitle',
    command: 'uninstall_antigravity_enhance',
    buildPayload: (argId) => ({ id: argId }),
    doneKey: 'agEnhance.uninstallDone',
    toastKey: 'agEnhance.uninstallToast',
    restartKey: 'agEnhance.uninstallRestartPrompt',
    action: 'uninstall'
  });
}

async function retryAntigravityEnhanceAction(triggerEl, itemId) {
  const appId = resolveEnhanceApp(triggerEl, 'antigravity');
  const opts = appState(appId).lastAction.get(itemId);
  if (!opts) return false;
  setEnhanceOp(appId, itemId, null);
  renderAntigravityEnhanceCards(appId);
  return runEnhanceItemOp(appId, itemId, { ...opts, triggerEl: null });
}

async function updateAllAntigravityEnhance(triggerEl, appArg = null) {
  const appId = resolveEnhanceApp(triggerEl, appArg);
  const state = appState(appId);
  const targets = (state.items || []).filter((x) => x && x.hasUpdate && x.latestVersion && x.compatible !== false);
  if (!targets.length) return;
  const confirmed = typeof showCustomConfirm === 'function'
    ? await showCustomConfirm(et('agEnhance.updateAllConfirm'), et('agEnhance.updateAllTitle'), 'warn')
    : true;
  if (!confirmed) return;

  let okCount = 0;
  for (const item of targets) {
    const ok = await runEnhanceItemOp(appId, item.id, {
      loadingKey: 'agEnhance.updatingShort',
      startKey: 'agEnhance.installStart',
      failTitleKey: 'agEnhance.installFailTitle',
      command: 'install_antigravity_enhance',
      buildPayload: (argId) => ({ id: argId, forceUpdate: true }),
      forceUpdate: true,
      doneKey: 'agEnhance.installDone',
      toastKey: 'agEnhance.installToast',
      restartKey: 'agEnhance.installRestartPrompt',
      action: 'install',
      skipToast: true,
      skipRestart: true
    });
    if (ok) okCount += 1;
  }
  if (typeof showBottomToast === 'function') {
    const key = okCount === targets.length ? 'agEnhance.updateAllDone' : 'agEnhance.updateAllPartial';
    showBottomToast(et(key), okCount === targets.length ? 'success' : 'warn');
  }
  await promptRestartAfterEnhanceChange('agEnhance.installRestartPrompt', appId);
}

Object.assign(globalThis, {
  enhanceRunningOp,
  setEnhanceOp,
  patchEnhanceProgressDom,
  bindAntigravityEnhanceProgressEvents,
  isEnhanceModalActive,
  runEnhanceItemOp,
  confirmAndRunEnhanceOp,
  installAntigravityEnhance,
  uninstallAntigravityEnhance,
  retryAntigravityEnhanceAction,
  updateAllAntigravityEnhance
});
