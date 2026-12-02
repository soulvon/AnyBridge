//! 白色 Antigravity 桌面端零改包主题/光学增强套件管理。
//!
//! 收敛管理：
//! - `antigravity-codex-theme`（`nkjDSLcvanv/antigravity-codex-theme`）
//! - `chuanban-antigravity-theme-patch`（`Anarcadia/chuanban-antigravity-theme-patch`）
//! - `antigravity-minimal-theme`（`gudaqi/antigravity-minimal-theme`，托管同步至 `~/.gemini/config/plugins/obsidian-prism`）
//!
//! 三者均走本地 CDP 调试通道实时注入主题与统计，不改 `app.asar`；
//! 守护进程互斥，安装任一款前需先卸载已生效的其他互斥主题。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::commands::extensions::{is_newer_version, normalize_version};
use crate::commands::system::HideWindow;

use super::native_plugins::{
    read_plugin_enable_state, should_keep_native_plugin_entry, NativePluginEnableState,
};
use super::{
    cached_latest_version, enhance_installer_dir, should_keep_archive_entry, EnhanceItemStatus,
};

pub const CODEX_THEME_ID: &str = "antigravity-codex-theme";
pub const CHUANBAN_THEME_ID: &str = "chuanban-antigravity-theme-patch";
pub const MINIMAL_THEME_ID: &str = "antigravity-minimal-theme";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VersionSource {
    PackageJson,
    CoreManifest,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DeployTarget {
    AntigravitySubdir(&'static str),
    GeminiPluginDir(&'static str),
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum ThemeInstallerKind {
    InstallMjs {
        version_source: VersionSource,
        win_vbs_name: &'static str,
        mac_plists: &'static [&'static str],
        linux_service: &'static str,
        supports_without_i18n: bool,
    },
    MinimalPluginCli {
        plugin_key: &'static str,
        fallback_branch: &'static str,
    },
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct CdpThemeSpec {
    pub id: &'static str,
    pub repo: &'static str,
    pub description: &'static str,
    pub deploy_target: DeployTarget,
    pub min_node: (u32, u32, u32),
    pub installer: ThemeInstallerKind,
}

pub(crate) const CDP_THEME_SPECS: &[CdpThemeSpec] = &[
    CdpThemeSpec {
        id: CODEX_THEME_ID,
        repo: "nkjDSLcvanv/antigravity-codex-theme",
        description: "不修改安装包，通过本地 CDP 注入 Codex 纯白/炭灰昼夜双主题、原生设置页、中文界面与底部四态会话用量监控。",
        deploy_target: DeployTarget::AntigravitySubdir("codex-theme"),
        min_node: (22, 13, 0),
        installer: ThemeInstallerKind::InstallMjs {
            version_source: VersionSource::PackageJson,
            win_vbs_name: "AntigravityCodexThemeDaemon.vbs",
            mac_plists: &["com.antigravity.codex-theme.plist"],
            linux_service: "antigravity-codex-theme.service",
            supports_without_i18n: true,
        },
    },
    CdpThemeSpec {
        id: CHUANBAN_THEME_ID,
        repo: "Anarcadia/chuanban-antigravity-theme-patch",
        description: "不修改安装包，通过本地 CDP 注入莫兰迪与书卷暖纸五段主题、字体排版优化、中英双切与多维 Token 统计面板。",
        deploy_target: DeployTarget::AntigravitySubdir("theme-patch"),
        min_node: (22, 0, 0),
        installer: ThemeInstallerKind::InstallMjs {
            version_source: VersionSource::CoreManifest,
            win_vbs_name: "AntigravityThemeDaemon.vbs",
            mac_plists: &[
                "com.antigravity.theme.plist",
                "com.antigravity.customfont.plist",
            ],
            linux_service: "antigravity-theme.service",
            supports_without_i18n: false,
        },
    },
    CdpThemeSpec {
        id: MINIMAL_THEME_ID,
        repo: "gudaqi/antigravity-minimal-theme",
        description: "不修改安装包，集成极简灰白与 Codex 极简模式、左侧精密刻度导航、五宠 Q 版桌宠舞台及 custom.css 热加载。",
        deploy_target: DeployTarget::GeminiPluginDir("obsidian-prism"),
        min_node: (22, 0, 0),
        installer: ThemeInstallerKind::MinimalPluginCli {
            plugin_key: "obsidian-prism",
            fallback_branch: "main",
        },
    },
];

pub(crate) fn find_cdp_theme_spec(id: &str) -> Option<&'static CdpThemeSpec> {
    CDP_THEME_SPECS.iter().find(|s| s.id == id)
}

/// 同一宿主下互斥的 CDP 主题插件 ID（收敛委托至 `conflicts` 单一真源）。
pub(crate) fn conflict_peer_ids(id: &str) -> Vec<String> {
    super::conflicts::exclusive_peer_ids(id)
}

pub(crate) fn default_deploy_dir(spec: &CdpThemeSpec) -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    Some(match spec.deploy_target {
        DeployTarget::AntigravitySubdir(dir) => home.join(".gemini").join("antigravity").join(dir),
        DeployTarget::GeminiPluginDir(dir) => {
            home.join(".gemini").join("config").join("plugins").join(dir)
        }
    })
}

pub(crate) fn parse_node_version_output(raw: &str) -> Option<(u32, u32, u32)> {
    let cleaned = raw.trim().trim_start_matches(['v', 'V']);
    let mut parts = cleaned.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let patch_raw = parts.next().unwrap_or("0");
    let patch_digits: String = patch_raw.chars().take_while(|c| c.is_ascii_digit()).collect();
    let patch = if patch_digits.is_empty() {
        0
    } else {
        patch_digits.parse::<u32>().unwrap_or(0)
    };
    Some((major, minor, patch))
}

pub(crate) fn node_meets_min(ver: (u32, u32, u32), min: (u32, u32, u32)) -> bool {
    ver >= min
}

pub(super) fn ensure_node_version_at_least(min: (u32, u32, u32)) -> Result<(u32, u32, u32), String> {
    let mut cmd = Command::new("node");
    cmd.arg("-v")
        .env_remove("ELECTRON_RUN_AS_NODE")
        .hide_window();
    let out = cmd.output().map_err(|e| {
        format!(
            "未检测到可用 Node.js（{e}）。该插件要求 Node.js >= {}.{}.{}。",
            min.0, min.1, min.2
        )
    })?;
    if !out.status.success() {
        return Err(format!(
            "检查 Node.js 版本失败，请确认已安装 Node.js >= {}.{}.{}。",
            min.0, min.1, min.2
        ));
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    let ver = parse_node_version_output(&raw).ok_or_else(|| {
        format!(
            "无法解析 Node.js 版本 `{}`，请确认已安装 Node.js >= {}.{}.{}。",
            raw.trim(),
            min.0,
            min.1,
            min.2
        )
    })?;
    if !node_meets_min(ver, min) {
        return Err(format!(
            "当前 Node.js 版本为 v{}.{}.{}，该插件要求 >= {}.{}.{}，请升级 Node.js 后重试。",
            ver.0, ver.1, ver.2, min.0, min.1, min.2
        ));
    }
    Ok(ver)
}

impl CdpThemeSpec {
    pub(super) fn entry_script(&self) -> &'static str {
        match self.installer {
            ThemeInstallerKind::InstallMjs { .. } => "install.mjs",
            ThemeInstallerKind::MinimalPluginCli { .. } => "tools/install-plugin.cjs",
        }
    }

    pub(super) fn has_entry_script(&self, dir: &Path) -> bool {
        dir.join(self.entry_script()).is_file()
    }
}

fn read_json_version_field(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let json: serde_json::Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
    json.get("version")
        .and_then(|v| v.as_str())
        .map(normalize_version)
        .filter(|s| !s.is_empty())
}

pub(crate) fn read_cdp_theme_version(dir: &Path, spec: &CdpThemeSpec) -> Option<String> {
    match spec.installer {
        ThemeInstallerKind::InstallMjs { version_source, .. } => {
            if !dir.join("install.mjs").is_file() || !dir.join("core").join("daemon.mjs").is_file()
            {
                return None;
            }
            let ver_file = match version_source {
                VersionSource::PackageJson => dir.join("package.json"),
                VersionSource::CoreManifest => dir.join("core").join("manifest.json"),
            };
            read_json_version_field(&ver_file)
        }
        ThemeInstallerKind::MinimalPluginCli { .. } => {
            if !dir.join("plugin.json").is_file()
                || !dir.join("sidecars").join("daemon").join("sidecar.json").is_file()
            {
                return None;
            }
            read_json_version_field(&dir.join("package.json"))
                .or_else(|| read_json_version_field(&dir.join("plugin.json")))
        }
    }
}

pub(crate) fn user_config_enabled(deploy_dir: &Path) -> bool {
    let cfg_path = deploy_dir.join("user").join("config.json");
    let Ok(raw) = fs::read_to_string(cfg_path) else {
        return true;
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(raw.trim_start_matches('\u{feff}'))
    else {
        return true;
    };
    json.get("enabled").and_then(|v| v.as_bool()) != Some(false)
}

/// 解析 `~/.gemini/config/config.json` 路径（若部署目录位于 `.../plugins/<name>` 下则优先反推同根 `config.json` 便于隔离测试）。
fn resolve_gemini_config_file(deploy_dir: &Path, home_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(plugins_dir) = deploy_dir.parent() {
        if plugins_dir
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case("plugins"))
            .unwrap_or(false)
        {
            if let Some(cfg_dir) = plugins_dir.parent() {
                return Some(cfg_dir.join("config.json"));
            }
        }
    }
    home_dir.map(|h| h.join(".gemini").join("config").join("config.json"))
}

/// 检查对应操作系统的守护进程注册文件是否在位，避免卸载残留目录误判为“已安装”。
pub(crate) fn service_registration_present_with_roots(
    spec: &CdpThemeSpec,
    deploy_dir: &Path,
    home_dir: Option<&Path>,
    roaming_dir: Option<&Path>,
) -> bool {
    let ThemeInstallerKind::InstallMjs {
        win_vbs_name,
        mac_plists,
        linux_service,
        ..
    } = spec.installer
    else {
        return true;
    };
    #[cfg(target_os = "windows")]
    {
        let _ = (home_dir, mac_plists, linux_service);
        if deploy_dir.join(win_vbs_name).is_file() {
            return true;
        }
        return roaming_dir
            .map(|r| {
                r.join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs")
                    .join("Startup")
                    .join(win_vbs_name)
                    .is_file()
            })
            .unwrap_or(false);
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (deploy_dir, roaming_dir, win_vbs_name, linux_service);
        let Some(home) = home_dir else {
            return false;
        };
        let agents_dir = home.join("Library").join("LaunchAgents");
        return mac_plists
            .iter()
            .any(|plist| agents_dir.join(plist).is_file());
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (deploy_dir, roaming_dir, win_vbs_name, mac_plists);
        let Some(home) = home_dir else {
            return false;
        };
        return home
            .join(".config")
            .join("systemd")
            .join("user")
            .join(linux_service)
            .is_file();
    }
}

pub(crate) fn is_cdp_theme_installed_at(
    spec: &CdpThemeSpec,
    deploy_dir: &Path,
    home_dir: Option<&Path>,
    roaming_dir: Option<&Path>,
) -> bool {
    match spec.installer {
        ThemeInstallerKind::InstallMjs { .. } => {
            deploy_dir.join("core").join("daemon.mjs").is_file()
                && user_config_enabled(deploy_dir)
                && service_registration_present_with_roots(spec, deploy_dir, home_dir, roaming_dir)
        }
        ThemeInstallerKind::MinimalPluginCli { plugin_key, .. } => {
            if !deploy_dir.join("plugin.json").is_file()
                || !deploy_dir
                    .join("sidecars")
                    .join("daemon")
                    .join("sidecar.json")
                    .is_file()
            {
                return false;
            }
            resolve_gemini_config_file(deploy_dir, home_dir)
                .map(|cfg| {
                    read_plugin_enable_state(&cfg, plugin_key) == NativePluginEnableState::Enabled
                })
                .unwrap_or(false)
        }
    }
}

pub(super) fn is_spec_installed_live(spec: &CdpThemeSpec) -> bool {
    let Some(deploy_dir) = default_deploy_dir(spec) else {
        return false;
    };
    let home = dirs::home_dir();
    let roaming = dirs::config_dir();
    is_cdp_theme_installed_at(spec, &deploy_dir, home.as_deref(), roaming.as_deref())
}

/// 供 IDE 重启链路复用：若白色 Antigravity 装了任一 CDP 主题，重启时保留 `--remote-debugging-port=0`。
pub(crate) fn has_active_hub_cdp_theme() -> bool {
    CDP_THEME_SPECS.iter().any(is_spec_installed_live)
}

pub(crate) fn build_cdp_theme_install_args(
    spec: &CdpThemeSpec,
    context_viewer_installed: bool,
) -> Vec<&'static str> {
    match spec.installer {
        ThemeInstallerKind::InstallMjs {
            supports_without_i18n,
            ..
        } => {
            if supports_without_i18n && context_viewer_installed {
                vec!["install", "--without", "i18n"]
            } else {
                vec!["install"]
            }
        }
        ThemeInstallerKind::MinimalPluginCli { .. } => vec!["--install"],
    }
}

pub(crate) fn build_cdp_theme_status_with_roots(
    spec: &CdpThemeSpec,
    host_installed: bool,
    host_version: Option<String>,
    deploy_override: Option<&Path>,
    installer_override: Option<&Path>,
    home_override: Option<&Path>,
    roaming_override: Option<&Path>,
) -> EnhanceItemStatus {
    let installer_dir = installer_override
        .map(PathBuf::from)
        .unwrap_or_else(|| enhance_installer_dir(spec.id));
    let deploy_dir = deploy_override
        .map(PathBuf::from)
        .or_else(|| default_deploy_dir(spec));
    let installer_version = read_cdp_theme_version(&installer_dir, spec);
    let deploy_version = deploy_dir
        .as_deref()
        .and_then(|d| read_cdp_theme_version(d, spec));
    let installed = deploy_dir
        .as_deref()
        .map(|d| is_cdp_theme_installed_at(spec, d, home_override, roaming_override))
        .unwrap_or(false);

    let latest_version = cached_latest_version(spec.id);
    let effective_ver = if installed {
        deploy_version.clone().or_else(|| installer_version.clone())
    } else {
        installer_version.clone().or_else(|| deploy_version.clone())
    };
    let compare_base = effective_ver.as_deref();
    let has_update = match (latest_version.as_deref(), compare_base) {
        (Some(latest), Some(cur)) => is_newer_version(latest, cur).unwrap_or(false),
        _ => false,
    };

    let detail = if !host_installed {
        "未检测到 Antigravity 桌面端安装目录。".to_string()
    } else {
        String::new()
    };

    EnhanceItemStatus {
        id: spec.id.to_string(),
        name: spec.id.to_string(),
        description: spec.description.to_string(),
        repo: spec.repo.to_string(),
        installed,
        version: effective_ver,
        installer_version,
        latest_version,
        has_update,
        host_installed,
        host_version,
        compatible: host_installed,
        conflicts_with: conflict_peer_ids(spec.id),
        conflicts: Vec::new(),
        detail,
    }
}

pub(crate) fn build_cdp_theme_status(
    spec: &CdpThemeSpec,
    host_installed: bool,
    host_version: Option<String>,
) -> EnhanceItemStatus {
    let home = dirs::home_dir();
    let roaming = dirs::config_dir();
    build_cdp_theme_status_with_roots(
        spec,
        host_installed,
        host_version,
        None,
        None,
        home.as_deref(),
        roaming.as_deref(),
    )
}

pub(crate) fn should_keep_theme_archive_entry(spec: &CdpThemeSpec, rel: &Path) -> bool {
    match spec.installer {
        ThemeInstallerKind::InstallMjs { .. } => should_keep_archive_entry(rel),
        ThemeInstallerKind::MinimalPluginCli { .. } => {
            if !should_keep_native_plugin_entry(rel) {
                return false;
            }
            let norm = rel
                .to_string_lossy()
                .replace('\\', "/")
                .to_ascii_lowercase();
            let trimmed = norm.trim_start_matches('/');
            !trimmed.starts_with("docs/")
                && trimmed != "docs"
                && !trimmed.starts_with("test/")
                && trimmed != "test"
                && !trimmed.starts_with("assets/screenshots/")
                && trimmed != "assets/screenshots"
        }
    }
}

pub(crate) fn validate_theme_installer_tree(dir: &Path, spec: &CdpThemeSpec) -> Result<(), String> {
    match spec.installer {
        ThemeInstallerKind::InstallMjs { version_source, .. } => {
            if !dir.join("install.mjs").is_file() || !dir.join("core").join("daemon.mjs").is_file()
            {
                return Err("下载的源码包结构异常，缺少 install.mjs 或 core/daemon.mjs".to_string());
            }
            let ver_ok = match version_source {
                VersionSource::PackageJson => dir.join("package.json").is_file(),
                VersionSource::CoreManifest => dir.join("core").join("manifest.json").is_file(),
            };
            if !ver_ok {
                return Err("下载的源码包结构异常，缺少版本清单文件".to_string());
            }
            Ok(())
        }
        ThemeInstallerKind::MinimalPluginCli { .. } => {
            let required = [
                "tools/install-plugin.cjs",
                "cdp.js",
                "inject.js",
                "remove.js",
                "plugin.json",
                "package.json",
                "assets/logo.svg",
                "sidecars/daemon/main.mjs",
                "sidecars/daemon/sidecar.json",
            ];
            for rel in required {
                if !dir.join(rel).is_file() {
                    return Err(format!("下载的源码包结构异常，缺少 {rel}"));
                }
            }
            Ok(())
        }
    }
}
