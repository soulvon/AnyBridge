use std::net::{SocketAddr, TcpStream};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use super::*;

pub(super) fn current_target_triple() -> Option<&'static str> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        return Some("x86_64-pc-windows-msvc");
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        return Some("aarch64-pc-windows-msvc");
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        return Some("x86_64-apple-darwin");
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        return Some("aarch64-apple-darwin");
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        return Some("x86_64-unknown-linux-gnu");
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        return Some("aarch64-unknown-linux-gnu");
    }
    #[allow(unreachable_code)]
    None
}

pub(super) fn sidecar_file_candidates() -> Vec<String> {
    let exe_suffix = if cfg!(target_os = "windows") {
        ".exe"
    } else {
        ""
    };
    let mut files = vec![
        format!("anybridge-proxy{}", exe_suffix),
        format!("ide-byok-proxy{}", exe_suffix),
    ];
    if let Some(triple) = current_target_triple() {
        files.push(format!("anybridge-proxy-{}{}", triple, exe_suffix));
        files.push(format!("ide-byok-proxy-{}{}", triple, exe_suffix));
    }
    files
}

/// 解析 sidecar 二进制路径。
/// 与 tauri_plugin_shell 的 relative_command_path 逻辑一致：
/// 基于 current_exe 所在目录查找，文件名不带 target triple 后缀
/// （Tauri 构建脚本会自动将 binaries/ 下带后缀的文件重命名后复制到 exe 旁边）。
pub(super) fn resolve_sidecar_path() -> Result<std::path::PathBuf, String> {
    let exe_path = std::env::current_exe().map_err(|e| format!("获取当前 exe 路径失败: {}", e))?;
    let exe_dir = exe_path.parent().ok_or("当前 exe 路径无父目录")?;

    // 测试模式下 exe 在 deps/ 子目录，需要上一级
    let base_dir = if exe_dir.ends_with("deps") {
        exe_dir.parent().unwrap_or(exe_dir)
    } else {
        exe_dir
    };

    let sidecar_files = sidecar_file_candidates();
    for sidecar_file in sidecar_files {
        let path = base_dir.join(&sidecar_file);
        if path.exists() {
            return Ok(path);
        }
    }

    Err(format!(
        "sidecar 二进制不存在: {}",
        base_dir
            .join(&sidecar_file_candidates()[0])
            .to_string_lossy()
    ))
}

#[tauri::command]
pub fn get_proxy_status(state: State<ProxyState>) -> ProxyStatus {
    let mut running = false;
    {
        let guard = lock_or_recover(&state.child);
        if let Some(managed) = guard.as_ref() {
            // child 存在但进程可能已退出（监控线程尚未清理），用 try_wait 确认
            running = managed.try_wait().ok().flatten().is_none();
        }
    }
    let target_ide = if running {
        lock_or_recover(&state.target_ide).clone()
    } else {
        String::new()
    };
    let ports = if running {
        active_or_configured_ports(&state)
    } else {
        configured_ports()
    };
    ProxyStatus {
        running,
        target_ide,
        api_port: ports.api_port,
        inference_port: ports.inference_port,
    }
}

/// 本地回环端口是否有进程在监听。
///
/// 用真实 TCP 连通性判断，而不是只看托管 child：sidecar 可能由上一轮进程或
/// 外部手工启动，child 句柄丢失但端口仍在服务。若按 child 状态误判为「未运行」
/// 再去 start_proxy_service_impl，会 kill 掉正在给其它客户端供流的 sidecar。
pub(crate) fn proxy_port_listening(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

/// 确保本地网关服务可用：端口已监听直接返回，未监听则拉起并复检。
///
/// **单一入口**：Cursor Core 启动、Codex Desktop CDP 注入等「必须依赖 sidecar」的链路
/// 一律调用本函数，禁止各自再复制一份「探测 + 启动」逻辑。
/// 事故背景（坑点 codex-inject-requires-proxy）：Codex 侧曾漏掉前置检查，网关服务
/// 未运行时直接向 7450 发注入请求，用户只看到 `os error 10061`，且客户端已被先 kill 重启。
pub(crate) fn ensure_proxy_service_ready(app: &AppHandle) -> Result<(), String> {
    let ports = configured_ports();
    if proxy_port_listening(ports.api_port) {
        return Ok(());
    }
    if get_proxy_status(app.state::<ProxyState>()).running {
        // 进程活着但端口不通：不能在这里重启（可能正处于 MITM 自检），如实报错交上层引导。
        return Err(format!(
            "本地网关服务进程在运行，但端口 {} 不可达",
            ports.api_port
        ));
    }
    start_proxy_service_impl(app.clone())?;
    if proxy_port_listening(ports.api_port) {
        Ok(())
    } else {
        Err(format!("本地网关服务启动后端口 {} 仍不可达", ports.api_port))
    }
}
