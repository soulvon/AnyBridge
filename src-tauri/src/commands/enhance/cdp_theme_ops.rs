//! 白色 Antigravity 桌面端主题插件拉取、安装与卸载执行流水线。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::commands::extensions::{
    download_asset_with, is_newer_version, latest_release_tag, normalize_version,
};
use crate::commands::plugin_asset::extract_zip_filtered;
use crate::commands::system::HideWindow;

use super::cdp_themes::{
    build_cdp_theme_install_args, conflict_peer_ids, default_deploy_dir,
    ensure_node_version_at_least, find_cdp_theme_spec, is_spec_installed_live,
    read_cdp_theme_version, should_keep_theme_archive_entry, validate_theme_installer_tree,
    CdpThemeSpec, ThemeInstallerKind,
};
use super::{
    cached_latest_version, enhance_installer_dir, inspect_hub_asar_context_viewer,
    remove_dir_with_retry, replace_dir_atomically, set_cached_latest_version,
    EnhanceProgressEmitter,
};

struct ThemeUpstreamSource {
    version_label: String,
    archive_url: String,
}

async fn resolve_theme_upstream_source(spec: &CdpThemeSpec) -> Result<ThemeUpstreamSource, String> {
    match latest_release_tag(spec.repo).await {
        Ok(tag) => {
            let clean_tag = tag.trim().to_string();
            if clean_tag.is_empty() {
                return Err(format!("未能获取 {} 的最新版本号", spec.id));
            }
            let version_label = normalize_version(&clean_tag);
            let archive_url = format!(
                "https://github.com/{}/archive/refs/tags/{}.zip",
                spec.repo, clean_tag
            );
            Ok(ThemeUpstreamSource {
                version_label,
                archive_url,
            })
        }
        Err(release_err) => {
            let ThemeInstallerKind::MinimalPluginCli {
                fallback_branch, ..
            } = spec.installer
            else {
                return Err(release_err);
            };
            let raw_pkg = super::github_detail::fetch_raw_text_public(
                spec.repo,
                fallback_branch,
                "package.json",
            )
            .await
            .ok_or_else(|| {
                format!(
                    "{}；回退读取 {} 分支 package.json 也失败",
                    release_err.trim_end_matches('。'),
                    fallback_branch
                )
            })?;
            let json: serde_json::Value =
                serde_json::from_str(raw_pkg.trim_start_matches('\u{feff}')).map_err(|e| {
                    format!("解析 {} 分支 package.json 失败：{e}", fallback_branch)
                })?;
            let ver = json
                .get("version")
                .and_then(|v| v.as_str())
                .map(normalize_version)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    format!("{} 分支 package.json 缺少 version 字段", fallback_branch)
                })?;
            Ok(ThemeUpstreamSource {
                version_label: ver,
                archive_url: format!(
                    "https://github.com/{}/archive/refs/heads/{}.zip",
                    spec.repo, fallback_branch
                ),
            })
        }
    }
}

pub(crate) async fn fetch_cdp_theme_latest_version(spec: &CdpThemeSpec) -> Result<String, String> {
    Ok(resolve_theme_upstream_source(spec).await?.version_label)
}

pub(crate) async fn ensure_cdp_theme_installer(
    spec: &CdpThemeSpec,
    force_download: bool,
    progress: &EnhanceProgressEmitter,
) -> Result<(PathBuf, Option<String>), String> {
    let dir = enhance_installer_dir(spec.id);
    if !force_download && validate_theme_installer_tree(&dir, spec).is_ok() {
        return Ok((dir, None));
    }

    progress.report("resolve", "正在获取上游最新版本…", 6);
    let upstream = resolve_theme_upstream_source(spec).await?;
    let safe_label: String = upstream
        .version_label
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let filename = format!("anybridge_{}_{}.zip", spec.id, safe_label);
    let on_progress = |msg: &str, pct: u8| progress.report("download", msg, pct);
    let archive_path =
        download_asset_with(&upstream.archive_url, &filename, &on_progress, 10, 85).await?;

    progress.report("extract", "正在解压并校验主题安装器…", 88);
    let parent = dir
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let staging = parent.join(format!(".{}-staging-{}", spec.id, std::process::id()));
    if staging.exists() {
        let _ = remove_dir_with_retry(&staging);
    }

    let extract_res = (|| -> Result<(), String> {
        fs::create_dir_all(&staging)
            .map_err(|e| format!("创建临时解压目录失败 {}：{e}", staging.display()))?;
        extract_zip_filtered(&archive_path, &staging, 1, |rel| {
            should_keep_theme_archive_entry(spec, rel)
        })?;
        validate_theme_installer_tree(&staging, spec)?;
        replace_dir_atomically(spec.id, &staging, &dir)
    })();

    let _ = fs::remove_file(&archive_path);
    if extract_res.is_err() {
        let _ = remove_dir_with_retry(&staging);
    }
    extract_res?;

    let ver = read_cdp_theme_version(&dir, spec).unwrap_or(upstream.version_label);
    set_cached_latest_version(spec.id, &ver);
    progress.report("deploy", format!("主题安装器已就绪 v{ver}"), 90);
    Ok((dir, Some(ver)))
}

fn run_installer_cli(
    spec: &CdpThemeSpec,
    work_dir: &Path,
    args: &[&str],
) -> Result<(bool, String), String> {
    let mut command = Command::new("node");
    command
        .arg("--disable-warning=ExperimentalWarning")
        .arg(spec.entry_script())
        .args(args)
        .current_dir(work_dir)
        .env_remove("ELECTRON_RUN_AS_NODE")
        .hide_window();
    let output = command.output().map_err(|e| {
        format!("启动 Node.js 失败：{e}。请确认已安装 Node.js >= 22 并在 PATH 中。")
    })?;
    let mut text = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stderr.trim().is_empty() {
        if !text.trim().is_empty() {
            text.push('\n');
        }
        text.push_str(&stderr);
    }
    Ok((output.status.success(), text))
}

fn resolve_existing_installer_dir(spec: &CdpThemeSpec) -> Option<PathBuf> {
    // 优先复用隔离的 AnyBridge 安装器目录，避免卸载时工作目录落入被删除的目标目录自身导致 Windows EBUSY
    let cached = enhance_installer_dir(spec.id);
    if validate_theme_installer_tree(&cached, spec).is_ok() {
        return Some(cached);
    }
    if matches!(spec.installer, ThemeInstallerKind::InstallMjs { .. }) {
        if let Some(deploy) = default_deploy_dir(spec) {
            if spec.has_entry_script(&deploy) {
                return Some(deploy);
            }
        }
    }
    None
}

fn run_uninstall_without_lock(
    spec: &CdpThemeSpec,
    fallback_dir: Option<&Path>,
) -> Result<String, String> {
    let deploy_dir = default_deploy_dir(spec).ok_or_else(|| "无法定位用户主目录".to_string())?;
    let cli_dir = if let Some(fb) = fallback_dir {
        fb.to_path_buf()
    } else if let Some(existing) = resolve_existing_installer_dir(spec) {
        existing
    } else {
        return Err(format!("未找到 {} 的卸载脚本 {}", spec.id, spec.entry_script()));
    };
    let target_str = deploy_dir.to_string_lossy().to_string();
    let args = match spec.installer {
        ThemeInstallerKind::InstallMjs { .. } => vec!["uninstall", "--target-dir", &target_str],
        ThemeInstallerKind::MinimalPluginCli { .. } => vec!["--uninstall", "--target", &target_str],
    };
    let (ok, text) = run_installer_cli(spec, &cli_dir, &args)?;
    if !ok {
        return Err(if text.trim().is_empty() {
            format!("卸载 {} 失败，未返回输出。", spec.id)
        } else {
            text
        });
    }
    Ok(text)
}

pub(crate) async fn install_cdp_theme(
    spec: &'static CdpThemeSpec,
    force_update: bool,
    progress: &EnhanceProgressEmitter,
) -> Result<String, String> {
    ensure_node_version_at_least(spec.min_node)?;

    let local_dir = enhance_installer_dir(spec.id);
    let has_cli = validate_theme_installer_tree(&local_dir, spec).is_ok();
    let local_ver = read_cdp_theme_version(&local_dir, spec);
    let cached_newer = match (cached_latest_version(spec.id), local_ver.as_deref()) {
        (Some(latest), Some(cur)) => is_newer_version(&latest, cur) == Some(true),
        _ => false,
    };
    let need_download = force_update || !has_cli || cached_newer;
    let (dir, downloaded_ver) = ensure_cdp_theme_installer(spec, need_download, progress).await?;

    // 在持有 inject_lock 之前预备互斥插件的卸载器（如已安装但意外缺少本地安装器），避免持锁后再做异步下载。
    let mut peer_fallback_dirs: Vec<(CdpThemeSpec, Option<PathBuf>)> = Vec::new();
    for peer_id in conflict_peer_ids(spec.id) {
        if let Some(peer) = find_cdp_theme_spec(&peer_id) {
            if is_spec_installed_live(peer) {
                let fb = if resolve_existing_installer_dir(peer).is_none() {
                    Some(ensure_cdp_theme_installer(peer, false, progress).await?.0)
                } else {
                    None
                };
                peer_fallback_dirs.push((*peer, fb));
            }
        }
    }

    let blocking_progress = progress.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::commands::inject_lock();
        let asar = super::hub_asar_path()
            .ok_or_else(|| "未检测到 Antigravity 桌面端安装目录，请先安装客户端。".to_string())?;
        let viewer_installed = inspect_hub_asar_context_viewer(&asar)
            .map(|p| p.installed)
            .unwrap_or(false);

        let mut logs: Vec<String> = Vec::new();
        for (peer, fb) in peer_fallback_dirs {
            if is_spec_installed_live(&peer) {
                blocking_progress.report(
                    "install",
                    format!("正在卸载互斥插件 {}…", peer.id),
                    92,
                );
                run_uninstall_without_lock(&peer, fb.as_deref())
                    .map_err(|e| format!("无法自动卸载互斥插件 {}：{e}", peer.id))?;
                logs.push(format!("已自动卸载互斥插件：{}", peer.id));
            }
        }

        blocking_progress.report("install", "正在注入主题与功能模块…", 94);
        let install_args = build_cdp_theme_install_args(spec, viewer_installed);
        let skipped_i18n = install_args.contains(&"--without");
        let (ok, text) = run_installer_cli(spec, &dir, &install_args)?;
        if !ok {
            return Err(if text.trim().is_empty() {
                format!("安装 {} 执行失败，且没有输出。", spec.id)
            } else {
                text
            });
        }

        if let Some(ver) = downloaded_ver {
            logs.push(format!("已拉取 {} v{ver}", spec.id));
        }
        if !text.trim().is_empty() {
            logs.push(text.trim().to_string());
        }
        if skipped_i18n {
            logs.push(
                "检测到已安装 antigravity-context-viewer，已跳过重复汉化模块（可在客户端设置页随时开启）。"
                    .to_string(),
            );
        }
        blocking_progress.report("done", "安装完成", 100);
        Ok(logs.join("\n"))
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) async fn uninstall_cdp_theme(spec: &'static CdpThemeSpec) -> Result<String, String> {
    let silent = EnhanceProgressEmitter::silent(spec.id);
    let fallback_dir = if resolve_existing_installer_dir(spec).is_some() {
        None
    } else {
        Some(ensure_cdp_theme_installer(spec, false, &silent).await?.0)
    };

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::commands::inject_lock();
        run_uninstall_without_lock(spec, fallback_dir.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}
