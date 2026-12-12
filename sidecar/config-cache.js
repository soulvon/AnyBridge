// config-cache.js — 进程内缓存 providers.json / model-map.json，消除同步读盘抖动
//
// 设计目标：
//   1. loadProviders() / loadSlots() 在每个 GetChatMessage 上被多次调用，
//      原实现每次 readFileSync + JSON.parse，Windows 上单次 1-5ms，
//      高并发下直接成为瓶颈。
//   2. 文件变更时（GUI 改了配置）需要能感知。使用 mtime 检测，TTL 兜底。
//   3. 同时提供"轻量 invalidate"接口供写入方主动通知。
//
// 接口：
//   getProviders()  -> Map<id, provider>
//   getSlots()      -> Map<modelUid, {kind, data}>
//   getProxyRoutes()-> { fileExists, defaultModelId, routes }
//   getCodexProxyRoutes()-> { fileExists, defaultModelId, routes }
//   invalidate('providers' | 'slots' | 'all')
//   markProvidersDirty()  // 写入方调用

import fs from 'node:fs';
import path from 'node:path';
import { configDir } from './lib/config-dir.js';
import { clearAll as clearTargetCooldowns } from './lib/provider-cooldown.js';
import { clearAntigravityCache } from './lib/antigravity-handler.js';
import { inferApiFormatFromEndpoint, isOfficialGoogleGeminiNativeOnlyEndpoint } from './lib/google-gemini.js';

function positiveInt(value, fallback, min = 0) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

const PROVIDERS_PATH = () => path.join(configDir(), 'providers.json');
const SLOTS_PATH = () => path.join(configDir(), 'model-map.json');
const PROXY_ROUTES_PATH = () => path.join(configDir(), 'proxy-routes.json');
const CODEX_PROXY_ROUTES_PATH = () => path.join(configDir(), 'codex-proxy-routes.json');

const TTL_MS = 2000; // 兜底 TTL：2s 内不重新读盘（即便 mtime 变化）

const cache = {
  providers: { file: '', mtimeMs: 0, size: -1, data: null, loadedAt: 0, dirty: true },
  slots:     { file: '', mtimeMs: 0, size: -1, data: null, loadedAt: 0, dirty: true },
  modelMap:  { file: '', mtimeMs: 0, size: -1, data: null, loadedAt: 0, dirty: true },
  proxyRoutes: { file: '', mtimeMs: 0, size: -1, data: null, loadedAt: 0, dirty: true },
  codexProxyRoutes: { file: '', mtimeMs: 0, size: -1, data: null, loadedAt: 0, dirty: true },
};

function statFile(file) {
  try {
    return { missing: false, stat: fs.statSync(file) };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { missing: true };
    console.error(`[config-cache] failed to stat ${file}: ${e.message}`);
    return { missing: false, error: e };
  }
}

function loadEntry(entry, file, transform, { clearAntigravityOnChange = false } = {}) {
  const now = Date.now();
  const sameFile = entry.file === file;
  if (sameFile && !entry.dirty && (now - entry.loadedAt) < TTL_MS && entry.data !== null) return entry.data;
  const s = statFile(file);
  if (s.missing) {
    const changed = entry.mtimeMs !== 0 || !sameFile;
    entry.file = file;
    entry.mtimeMs = 0;
    entry.size = -1;
    entry.loadedAt = now;
    entry.data = transform ? transform(null) : null;
    entry.dirty = false;
    if (changed && clearAntigravityOnChange) clearAntigravityCache();
    return entry.data;
  }
  if (s.error) {
    entry.loadedAt = now;
    entry.dirty = false;
    if (sameFile && entry.data !== null) return entry.data;
    entry.file = file;
    entry.mtimeMs = 0;
    entry.size = -1;
    entry.data = transform ? transform(null) : null;
    return entry.data;
  }
  // 先比对 mtime+size 再读盘：文件未变更时零 readFileSync、零 JSON.parse
  if (sameFile && !entry.dirty && entry.data !== null && s.stat.mtimeMs === entry.mtimeMs && s.stat.size === entry.size) {
    entry.loadedAt = now;
    entry.dirty = false;
    return entry.data;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`[config-cache] failed to read ${file}: ${e.message}`);
    // 坏盘/半写入解析失败：若有上一次有效快照，保留不覆写，防止毒化缓存
    entry.loadedAt = now;
    entry.dirty = false;
    if (sameFile && entry.data !== null) return entry.data;
    entry.file = file;
    entry.mtimeMs = 0;
    entry.size = -1;
    entry.data = transform ? transform(null) : null;
    return entry.data;
  }
  const changed = !sameFile || entry.mtimeMs !== s.stat.mtimeMs || entry.size !== s.stat.size || entry.dirty;
  // 配置真的被改过：旧的冷却记录可能已经不成立（比如换掉了坏掉的 key），
  // 否则用户改完配置还得干等冷却结束。
  if (sameFile && entry.mtimeMs !== 0 && (s.stat.mtimeMs !== entry.mtimeMs || s.stat.size !== entry.size)) {
    clearTargetCooldowns();
  }
  entry.file = file;
  entry.mtimeMs = s.stat.mtimeMs;
  entry.size = s.stat.size;
  entry.loadedAt = now;
  entry.data = transform ? transform(parsed) : parsed;
  entry.dirty = false;
  if (changed && clearAntigravityOnChange) clearAntigravityCache();
  return entry.data;
}

function loadProxyRoutesEntry(entry, file, label = 'proxy routes') {
  const now = Date.now();
  const sameFile = entry.file === file;
  if (sameFile && !entry.dirty && (now - entry.loadedAt) < TTL_MS && entry.data) return entry.data;
  const s = statFile(file);
  if (s.missing) {
    const removed = sameFile && entry.mtimeMs !== 0 && entry.data?.fileExists;
    if (removed) {
      console.info(`[config-cache] ${label} reloaded: file removed`);
      clearAntigravityCache();
    }
    entry.file = file;
    entry.mtimeMs = 0;
    entry.size = -1;
    entry.loadedAt = now;
    entry.data = transformProxyRoutes(null);
    entry.dirty = false;
    return entry.data;
  }
  try {
    if (s.error) throw s.error;
    const stat = s.stat;
    if (sameFile && !entry.dirty && entry.data && !entry.data.loadError && stat.mtimeMs === entry.mtimeMs && stat.size === entry.size) {
      entry.loadedAt = now;
      entry.dirty = false;
      return entry.data;
    }
    const previousMtime = entry.mtimeMs;
    const previousSize = entry.size;
    const wasDirty = entry.dirty;
    const raw = fs.readFileSync(file, 'utf8');
    entry.data = transformProxyRoutes(JSON.parse(raw));
    entry.file = file;
    entry.mtimeMs = stat.mtimeMs;
    entry.size = stat.size;
    entry.loadedAt = now;
    entry.dirty = false;
    if (!sameFile || previousMtime !== stat.mtimeMs || previousSize !== stat.size || wasDirty) {
      clearAntigravityCache();
      console.info(`[config-cache] ${label} reloaded`);
    }
    return entry.data;
  } catch (e) {
    console.error(`[config-cache] failed to read ${file}: ${e.message}`);
    entry.loadedAt = now;
    entry.dirty = false;
    // 保留上一次有效路由快照，不让瞬时半写入把整份路由表清零
    if (sameFile && entry.data && !entry.data.loadError) return entry.data;
    entry.file = file;
    entry.data = { fileExists: true, loadError: e.message || String(e), version: 1, defaultModelId: '', routes: [] };
    return entry.data;
  }
}

function loadDefaultProxyRoutesEntry() {
  return loadProxyRoutesEntry(cache.proxyRoutes, PROXY_ROUTES_PATH(), 'proxy routes');
}

function loadCodexProxyRoutesEntry() {
  return loadProxyRoutesEntry(cache.codexProxyRoutes, CODEX_PROXY_ROUTES_PATH(), 'codex proxy routes');
}

function mergeSourceProviderEntry(config, baseProviders, { forcedApiFormat = '', isAntigravity = false } = {}) {
  const hasSourceId = Boolean(String(config?.sourceProviderId || '').trim());
  const source = hasSourceId ? (baseProviders.get(config.sourceProviderId) || null) : null;
  const sourceMissingOrDisabled = hasSourceId && (!source || source.enabled === false);

  const normalizeFmt = (v) => {
    const f = String(v || '').trim().toLowerCase();
    return f === 'openai' || f === 'anthropic' || f === 'gemini' ? f : '';
  };

  let entry;
  if (source) {
    const {
      apiHost: _sh,
      apiPath: _sp,
      apiKey: _sk,
      apiKeys: _sks,
      apiFormat: _sf,
      wireApi: _sw,
      unlocks: _su,
      codexChatReasoning: _scr,
      capabilities: _scap,
      modelCaps: _smc,
      headers: _shd,
      baseUrl: _sbu,
      url: _surl,
      ...configOwnFields
    } = config;
    const effectiveKeys = Array.isArray(source.apiKeys) && source.apiKeys.length > 0
      ? [...source.apiKeys]
      : (Array.isArray(config.apiKeys) ? [...config.apiKeys] : undefined);
    entry = {
      ...source,
      ...configOwnFields,
      apiHost: source.apiHost || '',
      apiKey: source.apiKey || '',
      ...(effectiveKeys ? { apiKeys: effectiveKeys } : {}),
      ...(source.apiPath !== undefined ? { apiPath: source.apiPath } : {}),
      enabled: !sourceMissingOrDisabled && config.enabled !== false,
    };
    if (source.apiPath === undefined) delete entry.apiPath;
  } else {
    entry = {
      ...config,
      enabled: sourceMissingOrDisabled ? false : (config.enabled !== false),
    };
  }

  if (forcedApiFormat) {
    entry.apiFormat = forcedApiFormat;
  } else if (isAntigravity) {
    const effectiveHost = entry.apiHost || '';
    const effectivePath = entry.apiPath ?? undefined;
    const overrideFormat = normalizeFmt(config.apiFormatOverride);
    const sourceFormat = source ? normalizeFmt(source.apiFormat) : '';
    const legacyFormat = normalizeFmt(config.apiFormat);
    const inferredFormat = inferApiFormatFromEndpoint(effectiveHost, effectivePath);
    const effectiveFormat = isOfficialGoogleGeminiNativeOnlyEndpoint(effectiveHost, effectivePath)
      ? 'gemini'
      : (source
          ? (overrideFormat || sourceFormat || inferredFormat || legacyFormat || undefined)
          : (overrideFormat || legacyFormat || inferredFormat || undefined));
    if (effectiveFormat) entry.apiFormat = effectiveFormat;
    else delete entry.apiFormat;
  }

  entry.capabilities = {
    text: true,
    stream: true,
    ...(source?.capabilities && typeof source.capabilities === 'object' ? source.capabilities : {}),
    ...(!source && config.capabilities && typeof config.capabilities === 'object' ? config.capabilities : {}),
  };
  entry.modelCaps = {
    ...(source?.modelCaps && typeof source.modelCaps === 'object' ? source.modelCaps : {}),
    ...(!source && config.modelCaps && typeof config.modelCaps === 'object' ? config.modelCaps : {}),
  };
  return entry;
}

function transformProvidersBundle(json) {
  const raw = json && typeof json === 'object' ? json : {};
  const list = Array.isArray(raw.providers) ? raw.providers : [];
  const baseProviders = new Map();
  const m = new Map();
  for (const p of list) {
    if (p && p.id) {
      baseProviders.set(p.id, p);
      m.set(p.id, p);
    }
  }

  for (const config of (Array.isArray(raw.codexConfigs) ? raw.codexConfigs : [])) {
    if (!config || !config.id) continue;
    m.set(config.id, mergeSourceProviderEntry(config, baseProviders, { forcedApiFormat: 'openai' }));
  }

  for (const config of (Array.isArray(raw.antigravityConfigs) ? raw.antigravityConfigs : [])) {
    if (!config || !config.id) continue;
    m.set(config.id, mergeSourceProviderEntry(config, baseProviders, { isAntigravity: true }));
  }

  // 所有其余带 sourceProviderId 的平台配置数组，实时合并主供应商并继承多密钥与启停态
  for (const [key, val] of Object.entries(raw)) {
    if (key === 'providers' || key === 'codexConfigs' || key === 'antigravityConfigs' || !Array.isArray(val)) continue;
    for (const config of val) {
      if (!config || !config.id || !config.sourceProviderId) continue;
      m.set(config.id, mergeSourceProviderEntry(config, baseProviders));
    }
  }

  if (!m.has('anybridge-local-proxy')) {
    const port = Number(process.env.API_PORT || 7450);
    const key = process.env.API_KEY || '';
    m.set('anybridge-local-proxy', {
      id: 'anybridge-local-proxy',
      name: 'AnyBridge',
      apiHost: `http://127.0.0.1:${port}`,
      apiPath: '/v1/chat/completions',
      apiFormat: 'openai',
      apiKey: key,
      enabled: true,
      capabilities: { text: true, stream: true, tools: true, vision: true },
      meta: { builtin: true, localProxy: true }
    });
  }
  return { map: m, json: raw };
}

function transformSlots(json) {
  const slots = (json && Array.isArray(json.slots)) ? json.slots : [];
  const injected = (json && Array.isArray(json.injected)) ? json.injected : [];
  const m = new Map();
  for (const s of slots) {
    if (s && s.modelUid) m.set(s.modelUid, { kind: 'slot', data: s });
  }
  for (const i of injected) {
    if (i && i.modelUid) m.set(i.modelUid, { kind: 'injected', data: i });
  }
  return m;
}

function transformModelMap(json) {
  const enhancement = (json && json.enhancement && typeof json.enhancement === 'object')
    ? json.enhancement
    : {};
  const selfHeal = (enhancement.selfHeal && typeof enhancement.selfHeal === 'object')
    ? {
        enabled: enhancement.selfHeal.enabled !== false,
        signature: enhancement.selfHeal.signature !== false,
        budget: enhancement.selfHeal.budget !== false,
        media: enhancement.selfHeal.media !== false,
      }
    : undefined;
  const visionModels = (json && json.visionModels && typeof json.visionModels === 'object')
    ? json.visionModels
    : {};
  const searchModels = (json && json.searchModels && typeof json.searchModels === 'object')
    ? json.searchModels
    : {};
  const renameRule = (json && json.proxyRouteRenameRule && typeof json.proxyRouteRenameRule === 'object')
    ? json.proxyRouteRenameRule
    : {};
  const normalizedEnhancement = {
    retry: enhancement.retry !== false,
    retryMaxRetries: positiveInt(enhancement.retryMaxRetries, 5, 0),
    retryBaseMs: positiveInt(enhancement.retryBaseMs, 600, 1),
    retryCapMs: positiveInt(enhancement.retryCapMs, 8000, 1),
    retryTotalSeconds: positiveInt(enhancement.retryTotalSeconds, 60, 1),
    codexRequestMaxRetries: positiveInt(enhancement.codexRequestMaxRetries, 10, 0),
    codexStreamMaxRetries: positiveInt(enhancement.codexStreamMaxRetries, 10, 0),
    claudeMaxRetries: positiveInt(enhancement.claudeMaxRetries, 10, 0),
    imageFallback: enhancement.imageFallback !== false,
    visionMaxTokens: positiveInt(enhancement.visionMaxTokens, 2048, 64),
    visionContextMode: ['current', 'summary', 'full'].includes(String(enhancement.visionContextMode || ''))
      ? String(enhancement.visionContextMode)
      : 'current',
    visionContextMaxChars: positiveInt(enhancement.visionContextMaxChars, 8000, 500),
    visionMultiImageMode: ['single', 'batch', 'chunk'].includes(String(enhancement.visionMultiImageMode || ''))
      ? String(enhancement.visionMultiImageMode)
      : 'single',
    visionBatchSize: positiveInt(enhancement.visionBatchSize, 3, 1),
    webSearchEnabled: enhancement.webSearchEnabled === true,
    webSearchMaxResults: positiveInt(enhancement.webSearchMaxResults, 5, 1),
    webSearchMaxRounds: positiveInt(enhancement.webSearchMaxRounds, 3, 1),
    autoRouting: enhancement.autoRouting !== false,
    // 上游首字节超时：挂起多久判定目标失败并切换下一个（秒）。
    failoverTtfbSeconds: positiveInt(enhancement.failoverTtfbSeconds, 120, 1),
    cooldownEnabled: enhancement.cooldownEnabled !== false,
    // 瞬时错误首次冷却秒数（0 = 不冷却）；反复失败按 2 倍递增到上限。
    cooldownTransientSeconds: positiveInt(enhancement.cooldownTransientSeconds, 60, 0),
    cooldownMaxSeconds: positiveInt(enhancement.cooldownMaxSeconds, 600, 1),
    // 鉴权/权限/模型不可用类：一次失败即按此值冷却（0 = 不冷却）。
    cooldownAuthSeconds: positiveInt(enhancement.cooldownAuthSeconds, 600, 0),
    unlockModels: enhancement.unlockModels !== false,
    systemPromptPrefix: String(enhancement.systemPromptPrefix || ''),
    systemPromptPrefixEnabled: enhancement.systemPromptPrefixEnabled === true,
    customHeaders: Array.isArray(enhancement.customHeaders) ? enhancement.customHeaders.filter(h => h && h.key) : [],
    customHeadersEnabled: enhancement.customHeadersEnabled === true,
    responseHeaders: Array.isArray(enhancement.responseHeaders) ? enhancement.responseHeaders.filter(h => h && h.key) : [],
    paramOverrides: enhancement.paramOverrides && typeof enhancement.paramOverrides === 'object' ? enhancement.paramOverrides : {},
    paramOverridesEnabled: enhancement.paramOverridesEnabled === true,
    toolFilterMode: String(enhancement.toolFilterMode || ''),
    toolFilterList: Array.isArray(enhancement.toolFilterList) ? enhancement.toolFilterList.map(String) : [],
    forceToolChoice: String(enhancement.forceToolChoice || ''),
    toolFilterEnabled: enhancement.toolFilterEnabled === true,
    rateLimitRpm: positiveInt(enhancement.rateLimitRpm, 0, 0),
    rateLimitEnabled: enhancement.rateLimitEnabled === true,
    requestLogging: enhancement.requestLogging === true,
  };
  if (selfHeal) normalizedEnhancement.selfHeal = selfHeal;
  return {
    enhancement: normalizedEnhancement,
    visionModels: {
      imageModels: Array.isArray(visionModels.imageModels) ? visionModels.imageModels : [],
    },
    searchModels: {
      searchSources: Array.isArray(searchModels.searchSources) ? searchModels.searchSources : [],
    },
    proxyRouteRenameRule: {
      enabled: renameRule.enabled !== false,
      mode: String(renameRule.mode || ''),
      prefix: String(renameRule.prefix || ''),
      suffix: String(renameRule.suffix || ''),
      template: String(renameRule.template || ''),
    },
  };
}

function normalizeTargetApiKeys(rawKeys) {
  if (!Array.isArray(rawKeys)) return [];
  const out = [];
  for (const item of rawKeys) {
    if (item && typeof item === 'object') {
      if (item.enabled === false) continue;
      const key = String(item.key ?? item.apiKey ?? item.value ?? '').trim();
      if (key) out.push(key);
    } else {
      const key = String(item || '').trim();
      if (key) out.push(key);
    }
  }
  return out;
}

function normalizeProxyRouteTarget(target) {
  const rawApiFormat = String(target?.apiFormat || target?.api_format || '').trim();
  return {
    providerId: String(target?.providerId || target?.provider_id || '').trim(),
    model: String(target?.model || '').trim(),
    apiFormat: rawApiFormat.toLowerCase() === 'auto' ? '' : rawApiFormat,
    apiPath: String(target?.apiPath || target?.api_path || '').trim(),
    unlock: String(target?.unlock || '').trim(),
    apiKeys: normalizeTargetApiKeys(target?.apiKeys || target?.api_keys),
  };
}

function validateProxyRoutes(routes) {
  const seen = new Set();
  for (const route of routes) {
    if (!route.id) throw new Error('内置模型名不能为空');
    if (seen.has(route.id)) throw new Error(`内置模型名重复: ${route.id}`);
    seen.add(route.id);
    if (!route.exposedFormats.length) throw new Error(`模型 ${route.id} 至少需要暴露一个入口`);
    for (const fmt of route.exposedFormats) {
      if (fmt !== 'openai' && fmt !== 'anthropic' && fmt !== 'gemini') {
        throw new Error(`模型 ${route.id} 的暴露入口必须是 openai、anthropic 或 gemini`);
      }
    }
    if (route.enabled !== false && !route.targets.length) {
      throw new Error(`模型 ${route.id} 已启用但没有上游目标`);
    }
    for (const target of route.targets) {
      if (!target.providerId) throw new Error(`模型 ${route.id} 的目标供应商不能为空`);
      if (!target.model) throw new Error(`模型 ${route.id} 的上游模型不能为空`);
      if (target.apiFormat && target.apiFormat !== 'openai' && target.apiFormat !== 'anthropic' && target.apiFormat !== 'gemini') {
        throw new Error(`模型 ${route.id} 的目标 apiFormat 必须是 openai、anthropic、gemini 或留空自动`);
      }
    }
  }
}

function transformProxyRoutes(json) {
  if (!json || typeof json !== 'object') {
    return { fileExists: false, version: 1, defaultModelId: '', routes: [], claudeDesktop: null };
  }
  const routes = Array.isArray(json.routes) ? json.routes : [];
  const normalizedRoutes = routes.map(route => ({
    uid: String(route?.uid || '').trim(),
    id: String(route?.id || '').trim(),
    displayName: String(route?.displayName || route?.display_name || '').trim(),
    idFromRenameRule: route?.idFromRenameRule === true || route?.id_from_rename_rule === true,
    enabled: route?.enabled !== false,
    exposedFormats: Array.isArray(route?.exposedFormats)
      ? route.exposedFormats.map(x => String(x || '').trim()).filter(Boolean)
      : ['openai', 'anthropic'],
    source: String(route?.source || 'manual').trim() || 'manual',
    capabilities: route?.capabilities && typeof route.capabilities === 'object' ? route.capabilities : {},
    enhancement: route?.enhancement && typeof route.enhancement === 'object' ? route.enhancement : {},
    targets: Array.isArray(route?.targets) ? route.targets.map(normalizeProxyRouteTarget) : [],
  }));
  validateProxyRoutes(normalizedRoutes);
  const cd = json.claudeDesktop || json.claude_desktop;
  const claudeDesktop = cd && typeof cd === 'object' ? {
    sonnet: String(cd.sonnet || '').trim(),
    opus: String(cd.opus || '').trim(),
    haiku: String(cd.haiku || '').trim(),
    fable: String(cd.fable || '').trim(),
  } : null;
  return {
    fileExists: true,
    version: Number(json.version) || 1,
    defaultModelId: '',
    routes: normalizedRoutes,
    claudeDesktop,
  };
}

export function getProviders() {
  return loadEntry(cache.providers, PROVIDERS_PATH(), transformProvidersBundle, { clearAntigravityOnChange: true }).map;
}

export function getProvidersJson() {
  return loadEntry(cache.providers, PROVIDERS_PATH(), transformProvidersBundle, { clearAntigravityOnChange: true }).json;
}

export function getSlots() {
  return loadEntry(cache.slots, SLOTS_PATH(), transformSlots, { clearAntigravityOnChange: true });
}

export function getModelMapConfig() {
  return loadEntry(cache.modelMap, SLOTS_PATH(), transformModelMap, { clearAntigravityOnChange: true });
}

export function getProxyRoutes() {
  return loadDefaultProxyRoutesEntry();
}

export function getCodexProxyRoutes() {
  return loadCodexProxyRoutesEntry();
}

export function invalidate(what = 'all') {
  if (what === 'all' || what === 'providers') cache.providers.dirty = true;
  if (what === 'all' || what === 'slots') {
    cache.slots.dirty = true;
    cache.modelMap.dirty = true;
  }
  if (what === 'all' || what === 'proxyRoutes') cache.proxyRoutes.dirty = true;
  if (what === 'all' || what === 'codexProxyRoutes') cache.codexProxyRoutes.dirty = true;
  if (what === 'all' || what === 'providers' || what === 'proxyRoutes' || what === 'slots') {
    clearAntigravityCache();
  }
}

export function markProvidersDirty() {
  cache.providers.dirty = true;
  clearAntigravityCache();
}
export function markSlotsDirty() {
  cache.slots.dirty = true;
  cache.modelMap.dirty = true;
  clearAntigravityCache();
}
export function markProxyRoutesDirty() {
  cache.proxyRoutes.dirty = true;
  clearAntigravityCache();
}
export function markCodexProxyRoutesDirty() { cache.codexProxyRoutes.dirty = true; }
