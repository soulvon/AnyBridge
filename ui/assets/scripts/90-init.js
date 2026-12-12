// ES module (P3) — vars on globalThis; functions kept + mirrored for hoist + data-action.
// ═══════ INIT ═══════
async function syncAppVersionDisplay() {
  let label = 'v1.2.16';
  try {
    const v = await invoke('get_app_version');
    if (v) label = 'v' + v;
  } catch {}
  ['current-version-display', 'topbar-version-display', 'about-version-display'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = label;
  });
}

async function init() {
  const bridgeReady = await ensureTauriBridge();
  if (!bridgeReady) {
    console.error('[Init] Tauri bridge not ready');
    showCustomAlert('应用核心通道未就绪，按钮将无法响应。请从安装包版本启动，或重启应用后重试。', '启动异常', 'error');
  }

  // 启动时清理残留弹层状态，避免透明遮罩占用点击事件
  document.querySelectorAll('.modal-overlay.active').forEach(el => el.classList.remove('active'));
  _diag('cleared leftover active modal overlays');

  bindProxyButtonHandlers();
  bindWindowControlHandlers();

  // 恢复/初始化侧边栏接入平台顺序，并启用拖拽
  if (typeof initPlatformRailOrder === 'function') initPlatformRailOrder();

  try {
    const saved = localStorage.getItem('byok-theme');
    applyTheme(saved || currentThemeId());
  } catch {
    applyTheme(currentThemeId());
  }
  if (typeof syncIdeRestartPromptSetting === 'function') syncIdeRestartPromptSetting();

  // 单次加载配置并复用，消除初始化阶段连续 3 次重复 load_config IPC
  const config = (await loadAndFillConfig()) || {};
  if (config.target_ide) {
    const select = document.getElementById('targetIde');
    if (select) select.value = config.target_ide;
    updateFlowIdeTarget(config.target_ide);
  }
  // 同步初始化自定义选择器状态
  syncCustomSelector();
  if (typeof updateProxyPlatformCopy === 'function') {
    const target = typeof getTargetIde === 'function' ? getTargetIde() : 'windsurf';
    updateProxyPlatformCopy(target);
    if ((target === 'windsurf' || target === 'devin') && typeof setPlatformRailActive === 'function') {
      setPlatformRailActive(target);
    }
  }
  if (typeof renderEvalCheckPicker === 'function') {
    renderEvalCheckPicker();
  }

  // 第一批：无相互依赖的核心元数据与配置并行拉取
  await Promise.all([
    typeof loadAgentRegistry === 'function' ? loadAgentRegistry().catch(() => {}) : Promise.resolve(),
    loadProviders(),
    typeof loadProxyRoutes === 'function' ? loadProxyRoutes() : Promise.resolve(),
  ]);
  if (typeof renderModelMap === 'function') {
    await renderModelMap().catch(() => {});
  }
  if (typeof refreshPlatforms === 'function') {
    // 首屏不阻塞（借鉴 magpie pending 模式）：骨架占位防塌陷，检测完成后统一渲染。
    const grid = document.getElementById('platforms-grid');
    if (grid && !grid.childElementCount && typeof loadingHtml === 'function') {
      grid.innerHTML = `<div class="platforms-empty">${loadingHtml('正在检测平台…')}</div>`;
    }
    refreshPlatforms({ silent: true }).catch(e => console.error('[Init] 平台检测失败:', e));
  }
  if (typeof cursorRefreshConsole === 'function') {
    cursorRefreshConsole({ silent: true }).catch(() => {});
  }

  // 第二批：非首屏阻塞模块 + 状态 + 事件监听全并行初始化
  const listenerTasks = [];
  if (tauriEvent?.listen) {
    listenerTasks.push(
      tauriEvent.listen('proxy-log', (e) => {
        const p = e.payload || {};
        addLog(p.level || 'info', p.msg || '');
      }),
      tauriEvent.listen('proxy-stopped', () => {
        setStatusPill(false);
      }),
      // 后端直接写 providers.json 后前端内存快照会过期；收到事件就重读，
      // 避免「配置里已有、界面上却没有」的假没加好。
      tauriEvent.listen('providers-changed', () => {
        if (typeof loadProviders === 'function') {
          loadProviders().catch((e) => addLog('warn', String(e)));
        }
      }),
    );
    if (typeof bindEvalProgressListener === 'function') {
      listenerTasks.push(bindEvalProgressListener());
    }
    if (typeof bindSwitchProgressListener === 'function') {
      listenerTasks.push(bindSwitchProgressListener());
    }
  }

  const [proxyStatus] = await Promise.all([
    refreshStatus(),
    loadEvalReports(),
    loadUpdateSettings(),
    syncAppVersionDisplay(),
    typeof initExtensions === 'function' ? initExtensions() : Promise.resolve(),
    typeof initPluginSystem === 'function' ? initPluginSystem() : Promise.resolve(),
    refreshStats(),
    ...listenerTasks,
  ]);

  // 后端 setup 已按 AUTO_START_PROXY 启动网关；直接复用首轮 refreshStatus 结果，消除冗余 IPC
  if (invoke && config.AUTO_START_PROXY !== 'false' && proxyStatus?.running) {
    addLog('ok', '网关已随应用启动');
  }

  bindUpdateJumpModalHandlers();
  // 版本跳转与自动检查更新放后台非阻塞执行，不再卡住「AnyBridge 就绪」
  Promise.resolve()
    .then(async () => {
      const hasJumpModal = await checkVersionJump();
      if (!hasJumpModal) await autoCheckUpdate();
    })
    .catch(() => {});
  // 周期轮询更新检查（每 10 分钟 tick 一次）：应用长期运行也能及时收到更新弹窗。
  // 是否真正发起网络请求由后端 should_check_updates 的间隔抖动/失败退避调度决定，
  // 本地 tick 只是闹钟，不会对 GitHub 造成额外压力（借鉴 Cockpit-Tools 前端轮询模式）。
  if (typeof autoCheckUpdate === 'function') {
    setInterval(() => {
      autoCheckUpdate().catch(() => {});
    }, 10 * 60 * 1000);
  }

  setInterval(refreshStatus, 3000);
  setInterval(refreshStats, 3000);
  if (typeof loadStats === 'function') {
    loadStats({ silent: true }).catch(() => {});
  }
  addLog('info', 'AnyBridge 就绪');
  if (typeof maybeShowOnboardingGuide === 'function') {
    maybeShowOnboardingGuide();
  }
}

init().catch(e => console.error('init failed:', e));

// ---- P3 globalThis mirror (functions/classes) ----
(function mirrorFns(g) {
  g.syncAppVersionDisplay = syncAppVersionDisplay;
  g.init = init;
})(globalThis);
