import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { configDir } from './lib/config-dir.js';
import {
  createOutboundProxyAgent,
  parseProxyServer,
  proxyConnectHosts,
  proxyDefaultPort,
  redactProxyUrl,
  shouldBypassProxy,
} from './lib/proxy-agents.js';

export { parseProxyServer, shouldBypassProxy, redactProxyUrl };

function sharedSocketInt(names, fallback) {
  const list = Array.isArray(names) ? names : [names];
  for (const name of list) {
    const n = parseInt(process.env[name] || '', 10);
    if (Number.isFinite(n) && n >= 1) return n;
  }
  return fallback;
}

export const SHARED_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: sharedSocketInt(['BYOK_PROXY_MAX_SOCKETS', 'BYOK_MAX_SOCKETS'], 64),
  maxFreeSockets: sharedSocketInt(['BYOK_PROXY_MAX_FREE_SOCKETS', 'BYOK_MAX_FREE_SOCKETS'], 16),
});

export const SHARED_HTTP_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: sharedSocketInt(['BYOK_PROXY_MAX_SOCKETS', 'BYOK_MAX_SOCKETS'], 64),
  maxFreeSockets: sharedSocketInt(['BYOK_PROXY_MAX_FREE_SOCKETS', 'BYOK_MAX_FREE_SOCKETS'], 16),
});

/**
 * 单次查询 Windows Internet Settings 注册表键，同时提取 ProxyEnable/ProxyServer/ProxyOverride，
 * 避免每轮缓存过期连续 spawn 3 个 reg.exe 子进程阻塞事件循环。
 */
function readWindowsInternetSettings() {
  if (process.platform !== 'win32') return { enabled: false, server: '', override: '' };
  try {
    const output = execFileSync('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ], { encoding: 'utf8', windowsHide: true, timeout: 1500 });
    const values = {};
    for (const rawLine of output.split(/\r?\n/)) {
      const line = rawLine.trim();
      const match = line.match(/^(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_[A-Z0-9_]+\s*(.*)$/);
      if (match) values[match[1]] = (match[2] || '').trim();
    }
    const rawEnabled = values.ProxyEnable || '';
    const enabled = rawEnabled === '1' || /^0x0*1$/i.test(rawEnabled);
    return {
      enabled,
      server: values.ProxyServer || '',
      override: values.ProxyOverride || '',
    };
  } catch {
    return { enabled: false, server: '', override: '' };
  }
}

function readMacSystemProxy() {
  if (process.platform !== 'darwin') return { proxyUrl: '', noProxy: '' };
  try {
    const output = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 1500 });
    let proxyUrl = '';
    if (/HTTPSEnable\s*:\s*1/.test(output)) {
      const hostMatch = output.match(/HTTPSProxy\s*:\s*([^\s]+)/);
      const portMatch = output.match(/HTTPSPort\s*:\s*([0-9]+)/);
      if (hostMatch && portMatch) proxyUrl = `http://${hostMatch[1]}:${portMatch[1]}`;
    }
    if (!proxyUrl && /HTTPEnable\s*:\s*1/.test(output)) {
      const hostMatch = output.match(/HTTPProxy\s*:\s*([^\s]+)/);
      const portMatch = output.match(/HTTPPort\s*:\s*([0-9]+)/);
      if (hostMatch && portMatch) proxyUrl = `http://${hostMatch[1]}:${portMatch[1]}`;
    }
    if (!proxyUrl && /SOCKSEnable\s*:\s*1/.test(output)) {
      const hostMatch = output.match(/SOCKSProxy\s*:\s*([^\s]+)/);
      const portMatch = output.match(/SOCKSPort\s*:\s*([0-9]+)/);
      if (hostMatch && portMatch) proxyUrl = `socks5h://${hostMatch[1]}:${portMatch[1]}`;
    }
    const exceptions = [];
    const blockMatch = output.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/);
    if (blockMatch) {
      for (const m of blockMatch[1].matchAll(/\d+\s*:\s*([^\r\n]+)/g)) {
        const item = m[1].trim();
        if (item) exceptions.push(item);
      }
    }
    return { proxyUrl, noProxy: exceptions.join(',') };
  } catch {
    return { proxyUrl: '', noProxy: '' };
  }
}

function readPersistedOutboundProxy() {
  try {
    const file = path.join(configDir(), 'byok-config.json');
    if (!fs.existsSync(file)) return { mode: 'system', customUrl: '' };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const values = parsed?.values && typeof parsed.values === 'object' ? parsed.values : {};
    const rawMode = String(values.UPSTREAM_PROXY_MODE || '').trim().toLowerCase();
    const mode = (rawMode === 'custom' || rawMode === 'direct' || rawMode === 'system')
      ? rawMode
      : 'system';
    const customUrl = String(values.UPSTREAM_PROXY_URL || '').trim();
    return { mode, customUrl };
  } catch {
    return { mode: 'system', customUrl: '' };
  }
}

function readEnvNoProxy() {
  return String(process.env.NO_PROXY || process.env.no_proxy || '').trim();
}

function detectSystemProxyInfo() {
  const envNoProxy = readEnvNoProxy();
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy
    || process.env.ALL_PROXY || process.env.all_proxy;
  if (envProxy) {
    return { proxyUrl: parseProxyServer(envProxy), noProxy: envNoProxy };
  }

  if (process.platform === 'darwin') {
    const mac = readMacSystemProxy();
    const noProxy = [envNoProxy, mac.noProxy].filter(Boolean).join(',');
    return { proxyUrl: parseProxyServer(mac.proxyUrl), noProxy };
  }

  if (process.platform === 'win32') {
    const win = readWindowsInternetSettings();
    if (!win.enabled) {
      return { proxyUrl: '', noProxy: envNoProxy };
    }
    const server = parseProxyServer(win.server);
    const noProxy = [envNoProxy, win.override].filter(Boolean).join(',');
    return { proxyUrl: server, noProxy };
  }

  return { proxyUrl: '', noProxy: envNoProxy };
}

export function getOutboundProxyConfig() {
  const explicitProxy = process.env.ANYBRIDGE_UPSTREAM_PROXY || process.env.BYOK_UPSTREAM_PROXY;
  if (explicitProxy) {
    return {
      mode: 'custom',
      proxyUrl: parseProxyServer(explicitProxy),
      noProxy: readEnvNoProxy(),
      source: 'env-explicit',
    };
  }

  const persisted = readPersistedOutboundProxy();
  if (persisted.mode === 'direct') {
    return { mode: 'direct', proxyUrl: '', noProxy: '', source: 'config-direct' };
  }
  if (persisted.mode === 'custom') {
    return {
      mode: 'custom',
      proxyUrl: parseProxyServer(persisted.customUrl),
      noProxy: readEnvNoProxy(),
      source: 'config-custom',
    };
  }

  const sys = detectSystemProxyInfo();
  return {
    mode: 'system',
    proxyUrl: sys.proxyUrl,
    noProxy: sys.noProxy,
    source: 'system',
  };
}

export function getSystemProxyUrl() {
  return getOutboundProxyConfig().proxyUrl;
}

const PROXY_CACHE_MS = Number(process.env.ANYBRIDGE_SYSTEM_PROXY_CACHE_MS || 1000);
let SYSTEM_HTTPS_AGENT = null;
let SYSTEM_HTTPS_AGENT_URL = '';
let SYSTEM_HTTP_AGENT = null;
let SYSTEM_HTTP_AGENT_URL = '';
let PROXY_CACHE_VALUE = null;
let PROXY_CACHE_EXPIRES_AT = 0;

// ─── 代理端口健康探测 ─────────────────────────────────────────────
// 系统代理注册表项（ProxyEnable/ProxyServer）会在代理软件退出后残留，
// 指向一个已无进程监听的死端口（2026-10-30 实测：FlClash 退出后 7897 残留，
// 本模块每秒重读到的仍是死代理，上游请求全部 proxyconnect ECONNREFUSED）。
// 重读解决不了这种场景，必须探测端口连通性：死端口降级直连，恢复后自动切回。
// 注意：仅在跟随系统代理（mode === 'system'）时自动降级；用户显式选 custom 时
// 保持 fail-closed，不静默降级直连。
const PROXY_HEALTH_INTERVAL_MS = Number(process.env.ANYBRIDGE_PROXY_HEALTH_INTERVAL_MS || 5000);
const PROXY_HEALTH_TIMEOUT_MS = Number(process.env.ANYBRIDGE_PROXY_HEALTH_TIMEOUT_MS || 1500);
let PROXY_HEALTHY = true; // 首次探测完成前假定可用，保持既有行为
let PROXY_HEALTH_LAST_URL = '';
let PROXY_HEALTH_LAST_AT = 0;
let PROXY_HEALTH_LOG_AT = 0;
// 测试注入的代理地址：设置后绕过系统/env 读取与缓存，并停掉后台探测——
// 否则测试结果依赖宿主机是否配置了系统代理（CI 上没有，实测两平台必挂）。
let PROXY_URL_OVERRIDE;

export function _setProxyHealthForTest(ok, proxyUrl = undefined) {
  PROXY_HEALTHY = ok;
  PROXY_CACHE_VALUE = null;
  PROXY_CACHE_EXPIRES_AT = 0;
  clearProxyAgents();
  if (proxyUrl !== undefined) {
    PROXY_URL_OVERRIDE = proxyUrl;
    if (PROXY_HEALTH_TIMER) {
      clearInterval(PROXY_HEALTH_TIMER);
      PROXY_HEALTH_TIMER = null;
    }
  } else {
    PROXY_URL_OVERRIDE = undefined;
  }
}

function probeHostList(hosts, port, timeoutMs, onResult, attempt = 0) {
  if (attempt >= hosts.length) {
    onResult(false);
    return;
  }
  const host = hosts[attempt];
  const socket = net.connect({ host, port });
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    socket.destroy();
    if (ok) onResult(true);
    else probeHostList(hosts, port, timeoutMs, onResult, attempt + 1);
  };
  socket.setTimeout(timeoutMs, () => finish(false));
  socket.once('connect', () => finish(true));
  socket.once('error', () => finish(false));
}

function probeProxyHealth() {
  const cfg = cachedOutboundProxyConfig();
  const proxyUrl = cfg.proxyUrl;
  if (!proxyUrl || cfg.mode !== 'system') {
    PROXY_HEALTHY = true;
    PROXY_HEALTH_LAST_URL = '';
    return;
  }
  const now = Date.now();
  if (proxyUrl === PROXY_HEALTH_LAST_URL && now - PROXY_HEALTH_LAST_AT < PROXY_HEALTH_INTERVAL_MS) {
    return;
  }
  // 代理地址切换时重置健康态，避免旧死代理残留的 false 阻塞新代理
  if (proxyUrl !== PROXY_HEALTH_LAST_URL) {
    PROXY_HEALTHY = true;
  }
  const probedUrl = proxyUrl;
  PROXY_HEALTH_LAST_URL = probedUrl;
  PROXY_HEALTH_LAST_AT = now;
  let hosts;
  let port;
  try {
    const url = new URL(probedUrl);
    hosts = proxyConnectHosts(url.hostname);
    port = Number(url.port || proxyDefaultPort(url.protocol));
  } catch {
    PROXY_HEALTHY = true;
    return;
  }

  probeHostList(hosts, port, PROXY_HEALTH_TIMEOUT_MS, (ok) => {
    if (PROXY_HEALTH_LAST_URL !== probedUrl) return;
    if (PROXY_HEALTHY === ok) return;
    PROXY_HEALTHY = ok;
    const at = Date.now();
    if (at - PROXY_HEALTH_LOG_AT > 30_000) {
      PROXY_HEALTH_LOG_AT = at;
      console.log(ok
        ? `[proxy] system proxy back online: ${redactProxyUrl(probedUrl)}`
        : `[proxy] system proxy unreachable (${hosts[0]}:${port}), falling back to direct upstream`);
    }
  });
}

probeProxyHealth();
let PROXY_HEALTH_TIMER = setInterval(probeProxyHealth, Math.max(1000, PROXY_HEALTH_INTERVAL_MS));
if (PROXY_HEALTH_TIMER && typeof PROXY_HEALTH_TIMER.unref === 'function') PROXY_HEALTH_TIMER.unref();

function cachedOutboundProxyConfig() {
  if (PROXY_URL_OVERRIDE !== undefined) {
    return {
      mode: PROXY_URL_OVERRIDE ? 'system' : 'direct',
      proxyUrl: parseProxyServer(PROXY_URL_OVERRIDE),
      noProxy: readEnvNoProxy(),
      source: 'test-override',
    };
  }
  const now = Date.now();
  if (PROXY_CACHE_MS > 0 && PROXY_CACHE_VALUE && now < PROXY_CACHE_EXPIRES_AT) {
    return PROXY_CACHE_VALUE;
  }
  PROXY_CACHE_VALUE = getOutboundProxyConfig();
  PROXY_CACHE_EXPIRES_AT = PROXY_CACHE_MS > 0 ? now + PROXY_CACHE_MS : 0;
  return PROXY_CACHE_VALUE;
}

function clearProxyAgents() {
  if (SYSTEM_HTTPS_AGENT) {
    try { SYSTEM_HTTPS_AGENT.destroy(); } catch {}
  }
  if (SYSTEM_HTTP_AGENT) {
    try { SYSTEM_HTTP_AGENT.destroy(); } catch {}
  }
  SYSTEM_HTTPS_AGENT = null;
  SYSTEM_HTTPS_AGENT_URL = '';
  SYSTEM_HTTP_AGENT = null;
  SYSTEM_HTTP_AGENT_URL = '';
}

function activeProxyUrlForTarget(targetHost = '') {
  const cfg = cachedOutboundProxyConfig();
  if (!cfg.proxyUrl) {
    clearProxyAgents();
    return '';
  }
  if (targetHost && shouldBypassProxy(targetHost, cfg.noProxy)) {
    return '';
  }
  if (cfg.mode === 'system' && !PROXY_HEALTHY) {
    // 死端口场景：注册表仍指向系统代理但端口无进程监听，
    // 必须降级直连，否则上游请求全部 proxyconnect ECONNREFUSED（坑点 #508 同款）。
    clearProxyAgents();
    return '';
  }
  return cfg.proxyUrl;
}

function proxyAgentPoolOptions() {
  return {
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: sharedSocketInt(['BYOK_PROXY_MAX_SOCKETS', 'BYOK_MAX_SOCKETS'], 64),
    maxFreeSockets: sharedSocketInt(['BYOK_PROXY_MAX_FREE_SOCKETS', 'BYOK_MAX_FREE_SOCKETS'], 16),
  };
}

export function httpAgentFor(directAgent = SHARED_HTTP_AGENT, targetHost = '') {
  const proxyUrl = activeProxyUrlForTarget(targetHost);
  if (!proxyUrl) return directAgent;
  if (!SYSTEM_HTTP_AGENT || SYSTEM_HTTP_AGENT_URL !== proxyUrl) {
    if (SYSTEM_HTTP_AGENT) {
      try { SYSTEM_HTTP_AGENT.destroy(); } catch {}
    }
    SYSTEM_HTTP_AGENT_URL = proxyUrl;
    SYSTEM_HTTP_AGENT = createOutboundProxyAgent('http', proxyUrl, proxyAgentPoolOptions());
  }
  return SYSTEM_HTTP_AGENT;
}

export function httpsAgentFor(directAgent = undefined, targetHost = '') {
  const proxyUrl = activeProxyUrlForTarget(targetHost);
  if (!proxyUrl) return directAgent;
  if (!SYSTEM_HTTPS_AGENT || SYSTEM_HTTPS_AGENT_URL !== proxyUrl) {
    if (SYSTEM_HTTPS_AGENT) {
      try { SYSTEM_HTTPS_AGENT.destroy(); } catch {}
    }
    SYSTEM_HTTPS_AGENT_URL = proxyUrl;
    console.log(`[proxy] upstream proxy enabled: ${redactProxyUrl(proxyUrl)}`);
    SYSTEM_HTTPS_AGENT = createOutboundProxyAgent('https', proxyUrl, proxyAgentPoolOptions());
  }
  return SYSTEM_HTTPS_AGENT;
}

export function getOutboundProxyDiagnostic() {
  const cfg = cachedOutboundProxyConfig();
  return {
    mode: cfg.mode,
    proxyUrl: redactProxyUrl(cfg.proxyUrl),
    healthy: cfg.mode === 'system' ? PROXY_HEALTHY : true,
    source: cfg.source,
  };
}
