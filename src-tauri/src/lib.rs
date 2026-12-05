#[allow(dead_code)]
mod antidebug;
mod commands;
#[allow(dead_code)]
mod integrity;

use commands::{
    cursor_core::CursorCoreState, plugins::PluginState,
    provider_import::ProviderImportScanState, proxy::ProxyState,
};
use tauri::{Emitter, Manager, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 启动反调试巡逻（仅 release 模式）
    #[cfg(not(debug_assertions))]
    {
        antidebug::clear_hardware_breakpoints();
        antidebug::start_patrol();
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(ProxyState::default())
        .manage(CursorCoreState::default())
        .manage(ProviderImportScanState::default())
        .manage(PluginState::new())
        .setup(|app| {
            // panic 落盘：tauri dev 下 stderr 可能被缓冲吞掉，进程异常退出
            // （实测 exit code 0xffffffff）时拿不到任何线索。写文件最可靠。
            std::panic::set_hook(Box::new(|info| {
                let msg = format!(
                    "[panic] {}\nlocation: {}\ninfo: {}\n",
                    chrono::Local::now().to_rfc3339(),
                    info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default(),
                    info.payload().downcast_ref::<String>().cloned().unwrap_or_else(|| {
                        info.payload().downcast_ref::<&str>().map(|s| s.to_string()).unwrap_or_default()
                    }),
                );
                eprintln!("{}", msg);
                let _ = std::fs::write(
                    std::env::temp_dir().join("anybridge-panic.log"),
                    msg,
                );
            }));

            // 启动时先清理上一轮崩溃或异常退出后残留的孤儿 sidecar 进程，
            // 避免旧进程锁住 anybridge-proxy.exe 导致升级安装失败。
            commands::proxy::kill_sidecar_process();

            // 历史遗留自愈：清掉旧版本留下的备份二进制与死日志，并在核心配置
            // 损坏时从备份恢复（后台线程，不拖慢窗口显示）
            commands::housekeeping::run_startup_housekeeping();

            // 运行时完整性校验（仅 release 模式）
            // 校验失败只打印警告，不退出，避免开发/测试环境误杀
            #[cfg(not(debug_assertions))]
            {
                if let Err(e) = integrity::verify_sidecar() {
                    eprintln!("[integrity] sidecar 校验警告: {}", e);
                }
                let resource_dir = app.path().resource_dir().unwrap_or_default();
                if let Err(e) = integrity::verify_resources(&resource_dir) {
                    eprintln!("[integrity] 资源校验警告: {}", e);
                }
            }

            commands::system::build_tray(app.handle())?;

            // 启动 Codex Desktop 常驻 watcher：检测到 Desktop UI 在跑但无 CDP 时自动接管注入。
            // 仅在 injectModels=true 且 preserveOfficialAuth=false 时工作；不会因 CLI/app-server 残留凭空启动 Desktop。
            commands::codex_desktop::spawn_codex_desktop_watcher(app.handle().clone());

            // 启动 Windsurf/Devin 汉化保活 keeper：客户端升级覆盖注入后自动重注入。
            // 未开启过汉化时零开销（仅一次文件存在性判断）。
            commands::app_localization::spawn_localization_keeper(app.handle().clone());

            // Antigravity IDE 设置页/Agent 面板的运行期补注入（CDP）。
            // 这两块界面由本地 Web 应用渲染，文件注入够不到；仅在 IDE 以
            // 汉化模式（带调试端口）启动且已启用汉化时工作，否则静默跳过。
            commands::antigravity_cdp::spawn_cdp_keeper();

            // Antigravity 端点补丁保活：白底客户端启动即自更新，会整包覆盖
            // app.asar；黑底 IDE 升级也会覆盖 extension.js。检测到配置仍指向
            // 本地网关时幂等重打补丁，避免升级后 LS 直连官方造成假接入。
            commands::platforms::spawn_antigravity_endpoint_keeper();

            // 默认启动网关（AUTO_START_PROXY 默认为 true，可在设置里关闭）。
            // 启动前已通过 kill_sidecar_process 清理孤儿 sidecar，
            // dev 模式额外清理残留 node 进程。
            if commands::config::is_auto_start_proxy_enabled() {
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(e) = commands::proxy::start_proxy_service_impl(app_handle.clone()) {
                        eprintln!("[auto-start] 启动网关失败: {}", e);
                        let _ = app_handle.emit(
                            "proxy-log",
                            commands::proxy::LogLine {
                                level: "warn".into(),
                                msg: format!("⚠ 自动启动网关失败: {}", e),
                            },
                        );
                    }
                });
            }

            // CPA 套件：已安装且开启「跟随软件启动」时自动拉起（默认开启）。
            commands::extensions::maybe_auto_start_cpa_suite();

            // 插件供应商热插拔对账：补齐被覆盖抹掉的登记、清掉孤立条目，
            // 并给仍在监听的网关补一次模型目录（后台线程，不拖慢窗口显示）。
            commands::plugins::reconcile_plugin_providers(app.handle().clone());

            // Agent 声明表自检：内置声明写错会让平台列表 / 探测静默失准，
            // 启动时校验一次并落到 stderr（编译期字段完整，这里兜路径语义）。
            if let Err(e) = commands::agent_spec::validate_registry() {
                eprintln!("[agent_spec] 声明表校验失败: {e}");
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    // Windows + WebView2 下 hide() 后 show() 无法恢复窗口（tauri/tray 已知问题），
                    // 改用 minimize() + skip_taskbar 保证托盘还原时 unminimize() 可靠工作。
                    #[cfg(target_os = "windows")]
                    {
                        let _ = window.set_skip_taskbar(true);
                        let _ = window.minimize();
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::config::load_config,
            commands::config::save_config,
            commands::outbound_proxy::get_outbound_proxy_settings,
            commands::outbound_proxy::set_outbound_proxy_settings,
            commands::config::load_providers,
            commands::config::save_providers,
            commands::config::set_provider_enabled,
            commands::config::set_provider_unlock,
            commands::config::test_connection,
            commands::provider_balance::query_provider_balance,
            commands::config::test_vision,
            commands::config::fetch_models,
            commands::provider_import::scan_importable_providers,
            commands::provider_import::start_provider_import_scan,
            commands::provider_import::cancel_provider_import_scan,
            commands::provider_import::import_providers,
            commands::eval::run_provider_eval,
            commands::eval::list_eval_reports,
            commands::eval::delete_eval_report,
            commands::extensions::extension_list_managed_services,
            commands::extensions::extension_check_cpa_updates,
            commands::extensions::extension_list_cpa_versions,
            commands::extensions::extension_switch_cpa_version,
            commands::extensions::extension_install_cpa_version,
            commands::extensions::extension_deploy_cpa_suite,
            commands::extensions::extension_stop_cpa_suite,
            commands::extensions::extension_start_cpa_suite,
            commands::extensions::extension_uninstall_cpa_suite,
            commands::extensions::extension_restart_cpa_suite,
            commands::extensions::extension_update_cpa_suite,
            commands::extensions::extension_cpa_default_install_dir,
            commands::extensions::extension_cpa_install_dir,
            commands::extensions::extension_set_cpa_install_dir,
            commands::extensions::extension_cpa_auto_start,
            commands::extensions::extension_set_cpa_auto_start,
            commands::extensions::extension_cpa_proxy_settings,
            commands::extensions::extension_set_cpa_proxy_settings,
            commands::extensions::extension_list_mirrors,
            commands::extensions::extension_save_mirrors,
            commands::extensions::extension_speed_test_mirrors,
            commands::plugins::plugin_list,
            commands::plugins::plugin_get_manifest,
            commands::plugins::plugin_get_status,
            commands::plugins::plugin_get_config,
            commands::plugins::plugin_set_config,
            commands::plugins::plugin_adapter_call,
            commands::plugins::plugin_check_environment,
            commands::plugins::plugin_start,
            commands::plugins::plugin_stop,
            commands::plugins::plugin_restart,
            commands::plugins::plugin_health_check,
            commands::plugins::plugin_uninstall,
            commands::plugins::plugin_check_update,
            commands::plugins::plugin_upgrade,
            commands::plugins::plugin_deploy,
            commands::plugins::plugin_generate_config,
            commands::plugins::plugin_restore_state,
            commands::plugins::plugin_read_logs,
            commands::model_map::load_model_map,
            commands::model_map::save_model_map,
            commands::model_map::validate_model_map,
            commands::proxy_routes::load_proxy_routes,
            commands::proxy_routes::save_proxy_routes,
            commands::proxy_routes::repair_proxy_routes,
            commands::proxy_routes::load_claude_desktop_bindings,
            commands::proxy_routes::save_claude_desktop_bindings,
            commands::claude_desktop::get_claude_desktop_status,
            commands::claude_desktop::apply_claude_desktop,
            commands::claude_desktop::restore_claude_desktop,
            commands::claude_desktop::preview_claude_desktop,
            commands::ide_models::list_ide_models,
            commands::ide_models::refresh_ide_models,
            commands::windsurf_catalog::list_windsurf_catalog,
            commands::platforms::detect_platforms,
            commands::agent_spec::get_agent_registry,
            commands::declared_apply::apply_declared_agent,
            commands::declared_apply::apply_declared_platform,
            commands::declared_apply::restore_declared_platform,
            commands::declared_apply::restore_declared_agent,
            commands::agent_spec::read_agent_config_file,
            commands::platforms::check_platform_update,
            commands::platforms::update_platform_agent,
            commands::platforms::preview_platform_switch,
            commands::platforms::switch_platform,
            commands::platforms::remove_opencode_config_from_live,
            commands::platforms::restore_platform,
            commands::platforms::restore_antigravity_official_config,
            commands::antigravity_localization::get_antigravity_localization_status,
            commands::antigravity_localization::apply_antigravity_localization,
            commands::antigravity_localization::restore_antigravity_localization,
            commands::antigravity_localization::check_antigravity_localization_update,
            commands::antigravity_localization::download_antigravity_localization_update,
            commands::enhance::get_antigravity_enhance_status,
            commands::enhance::check_antigravity_enhance_update,
            commands::enhance::install_antigravity_enhance,
            commands::enhance::uninstall_antigravity_enhance,
            commands::enhance::get_enhance_github_detail,
            commands::enhance::get_enhance_github_image,
            commands::app_localization::get_app_localization_status,
            commands::app_localization::apply_app_localization,
            commands::app_localization::restore_app_localization,
            commands::app_localization::check_app_localization_update,
            commands::app_localization::download_app_localization_update,
            commands::platforms::restore_claude_official_config,
            commands::platforms::restore_codex_official_config,
            commands::platforms::restore_grok_official_config,
            commands::platforms::restore_opencode_official_config,
            commands::platforms::repair_codex_session_visibility,
            commands::platforms::read_platform_config_file,
            commands::platforms::write_platform_config_file,
            commands::codex_desktop::restart_codex_desktop,
            commands::codex_desktop::start_codex_with_cdp,
            commands::platforms::load_codebuddy_models,
            commands::platforms::save_codebuddy_models,
            commands::platforms::load_pi_models,
            commands::platforms::save_pi_models,
            commands::platforms::load_hermes_models,
            commands::platforms::save_hermes_models,
            commands::platforms::load_deepseek_harness_models,
            commands::platforms::save_deepseek_harness_models,
            commands::platforms::list_provider_models,
            commands::proxy::preflight_proxy,
            commands::proxy::healthcheck_grouped,
            commands::proxy::start_proxy,
            commands::proxy::start_proxy_service,
            commands::proxy::stop_proxy_service,
            commands::proxy::restart_proxy_service,
            commands::proxy::switch_ide_to_proxy,
            commands::proxy::restore_ide_direct,
            commands::proxy::stop_proxy,
            commands::proxy::get_proxy_status,
            commands::proxy::get_takeover_state,
            commands::proxy::get_stats,
            commands::cursor_core::cursor_get_status,
            commands::cursor_core::cursor_preflight,
            commands::cursor_core::cursor_enable,
            commands::cursor_core::cursor_sync_routes,
            commands::cursor_core::cursor_disable,
            commands::cursor_core::cursor_restart,
            commands::cursor_models::cursor_list_models,
            commands::cursor_models::cursor_list_provider_models,
            commands::cursor_models::cursor_add_models,
            commands::cursor_models::cursor_update_model,
            commands::cursor_models::cursor_remove_models,
            commands::cursor_models::cursor_set_models_enabled,
            commands::cursor_models::cursor_set_models_third_party_vision,
            commands::cursor_models::cursor_get_provider_tag_style,
            commands::cursor_models::cursor_set_provider_tag_style,
            commands::system::set_autostart,
            commands::system::get_autostart,
            commands::system::export_proxy_logs,
            commands::system::open_config_dir,
            commands::system::reveal_path,
            commands::system::pick_directory,
            commands::system::pick_file,
            commands::system::generate_certs,
            commands::system::restart_ide,
            commands::system::restart_antigravity_ide_with_cdp,
            commands::antigravity_cdp::get_antigravity_cdp_status,
            commands::antigravity_cdp::apply_antigravity_cdp_localization,
            commands::system::detect_ide_path,
            commands::system::set_ide_path,
            commands::system::detect_windsurf_path,
            commands::system::set_windsurf_path,
            commands::system::is_ide_running,
            commands::system::detect_target_ide,
            commands::cert_install::cert_check_status,
            commands::cert_install::cert_install,
            commands::cert_install::cert_reinstall_clean,
            commands::cert_install::cert_uninstall,
            commands::cert_install::cert_cleanup_legacy,
            commands::ide_config::patch_ide_config,
            commands::ide_config::restore_ide_config,
            commands::ide_config::patch_ide_settings,
            commands::ide_config::restore_ide_settings,
            commands::ide_config::get_ide_proxy_status,
            commands::update::get_update_settings,
            commands::update::save_update_settings,
            commands::update::patch_update_settings,
            commands::update::should_check_updates,
            commands::update::update_log,
            commands::update::save_pending_update_notes,
            commands::update::check_version_jump,
            commands::update::get_app_version,
            commands::update::update_last_check_time,
            commands::update::mark_check_failed,
            commands::update::check_for_update,
            commands::update::download_and_install_update,
            commands::update::restart_app,
            commands::update::open_download_page,
            commands::update::open_url,
            commands::usage_scan::scan_local_usage,
            commands::usage_scan::get_local_usage,
            commands::usage_scan::get_stats_history,
            commands::usage_scan::get_stats_settings,
            commands::usage_scan::set_stats_settings,
            ])
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event {
                // App 退出兜底：只清理 sidecar。IDE 是否切到网关由平台页按钮管理。
                // 不在退出时自动还原 IDE 配置，避免撤销用户显式的“切换到网关”。
                if let Some(state) = app.try_state::<ProxyState>() {
                    let child = commands::proxy::lock_or_recover(&state.child).take();
                    if let Some(c) = child {
                        let _ = c.kill();
                    }
                }
                if let Some(state) = app.try_state::<CursorCoreState>() {
                    commands::cursor_core::stop_on_exit(state.inner());
                }
                // 双保险：按进程名全盘清理，确保不残留
                commands::proxy::kill_sidecar_process();
            }
        });
}
