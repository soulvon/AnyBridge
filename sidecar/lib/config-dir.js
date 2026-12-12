// config-dir.js — AnyBridge 配置目录的唯一定义处
//
// 之前每个模块各抄一份 appConfigDir / configDir（共 10 份），改一处漏九处就会让
// sidecar 与 Rust 端读到不同目录，表现为「改了配置不生效」这类极难排查的问题。
// 这里收敛为单一实现，语义必须与 Rust commands::config::config_dir() 严格一致：
//   Windows: %APPDATA%\<name>        (dirs::config_dir)
//   macOS:   ~/Library/Application Support/<name>  (dirs::data_dir)
//   Linux:   $XDG_CONFIG_HOME/<name> 或 ~/.config/<name>
// 目录名为 anybridge；旧版 ide-byok 仅在 anybridge 不存在时回退
// （真正的迁移由 Rust 侧 migrate_legacy_config_dir 完成）。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const APP_CONFIG_DIR_NAME = 'anybridge';
export const LEGACY_CONFIG_DIR_NAME = 'ide-byok';

export function appConfigDir(name) {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', name);
  if (process.platform === 'linux') return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), name);
  return process.env.APPDATA ? path.join(process.env.APPDATA, name) : path.join(os.homedir(), 'AppData', 'Roaming', name);
}

let _cachedDefaultDir = null;
let _cachedDefaultEnvKey = '';

export function configDir() {
  if (process.env.BYOK_CONFIG_DIR) return process.env.BYOK_CONFIG_DIR;
  const envKey = `${process.env.APPDATA || ''}|${process.env.XDG_CONFIG_HOME || ''}`;
  if (_cachedDefaultDir && _cachedDefaultEnvKey === envKey) return _cachedDefaultDir;
  const next = appConfigDir(APP_CONFIG_DIR_NAME);
  let resolved;
  if (fs.existsSync(next)) {
    resolved = next;
  } else {
    const legacy = appConfigDir(LEGACY_CONFIG_DIR_NAME);
    resolved = fs.existsSync(legacy) ? legacy : next;
  }
  _cachedDefaultDir = resolved;
  _cachedDefaultEnvKey = envKey;
  return resolved;
}

const _byokConfigCache = {
  file: '',
  mtimeNs: -1n,
  size: -1n,
  values: {},
};

/**
 * 权威读取 <configDir>/byok-config.json 的 values 对象（带纳秒级 mtime+size 缓存）。
 * 改写文件零延迟感知，未变更时跳过 readFileSync + JSON.parse。
 */
export function readByokConfigValues({ warnLabel = '' } = {}) {
  const file = path.join(configDir(), 'byok-config.json');
  let stat;
  try {
    stat = fs.statSync(file, { bigint: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      _byokConfigCache.file = file;
      _byokConfigCache.mtimeNs = -1n;
      _byokConfigCache.size = -1n;
      _byokConfigCache.values = {};
      return {};
    }
    if (warnLabel) console.warn(`[${warnLabel}] failed to stat config: ${e.message}`);
    return {};
  }
  if (
    _byokConfigCache.file === file
    && _byokConfigCache.mtimeNs === stat.mtimeNs
    && _byokConfigCache.size === stat.size
  ) {
    return _byokConfigCache.values;
  }
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const values = json && json.values && typeof json.values === 'object' ? json.values : {};
    _byokConfigCache.file = file;
    _byokConfigCache.mtimeNs = stat.mtimeNs;
    _byokConfigCache.size = stat.size;
    _byokConfigCache.values = values;
    return values;
  } catch (e) {
    if (warnLabel) console.warn(`[${warnLabel}] failed to read config: ${e.message}`);
    return {};
  }
}
