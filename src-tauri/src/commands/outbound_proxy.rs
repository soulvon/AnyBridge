use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::config::{configured_proxy_ports, read_config_value, write_config_value};
use crate::commands::cursor_core::CursorCoreState;

pub(crate) const UPSTREAM_PROXY_MODE_KEY: &str = "UPSTREAM_PROXY_MODE";
pub(crate) const UPSTREAM_PROXY_URL_KEY: &str = "UPSTREAM_PROXY_URL";
pub(crate) const LOCAL_NO_PROXY: &str = "localhost,127.0.0.0/8,::1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum OutboundProxyMode {
    #[default]
    System,
    Custom,
    Direct,
}

impl OutboundProxyMode {
    pub fn from_config_str(raw: Option<&str>) -> Self {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("custom") => Self::Custom,
            Some("direct") | Some("off") => Self::Direct,
            _ => Self::System,
        }
    }

    pub fn as_config_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Custom => "custom",
            Self::Direct => "direct",
        }
    }

    pub fn as_cursor_core_mode(self) -> &'static str {
        match self {
            Self::System => "default",
            Self::Custom => "custom",
            Self::Direct => "direct",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundProxyView {
    pub mode: OutboundProxyMode,
    pub custom_url: String,
    pub system_url: Option<String>,
    pub effective_url: String,
    pub cursor_core_synced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedOutboundProxy {
    pub mode: OutboundProxyMode,
    pub proxy_url: Option<String>,
    pub no_proxy: String,
}

/// 解析环境变量或 Windows ProxyServer 字符串为带协议的合法代理 URL。
/// 保留 http/https/socks5/socks5h 协议，遇到 `socks=` 映射为 `socks5h://` 而绝不强拼 `http://`。
pub(crate) fn parse_proxy_server(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }

    let lower = raw.to_ascii_lowercase();
    if !raw.contains(';')
        && (lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("socks5://")
            || lower.starts_with("socks5h://")
            || lower.starts_with("socks4://")
            || lower.starts_with("socks4a://"))
    {
        return Some(raw.to_string());
    }

    let mut https_entry: Option<&str> = None;
    let mut http_entry: Option<&str> = None;
    let mut socks_entry: Option<&str> = None;
    let mut bare_entry: Option<&str> = None;
    let mut first_kv: Option<(&str, &str)> = None;

    for part in raw.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        if let Some((k, v)) = part.split_once('=') {
            let k_trim = k.trim();
            let v_trim = v.trim();
            if !k_trim.contains("://") && !v_trim.is_empty() {
                if first_kv.is_none() {
                    first_kv = Some((k_trim, v_trim));
                }
                match k_trim.to_ascii_lowercase().as_str() {
                    "https" => https_entry = Some(v_trim),
                    "http" => http_entry = Some(v_trim),
                    "socks" | "socks5" | "socks5h" => {
                        if socks_entry.is_none() {
                            socks_entry = Some(v_trim);
                        }
                    }
                    _ => {}
                }
                continue;
            }
        }
        if bare_entry.is_none() {
            bare_entry = Some(part);
        }
    }

    let format_addr = |addr: &str, default_scheme: &str| -> Option<String> {
        let addr = addr.trim();
        if addr.is_empty() {
            return None;
        }
        let lower_addr = addr.to_ascii_lowercase();
        if lower_addr.starts_with("http://")
            || lower_addr.starts_with("https://")
            || lower_addr.starts_with("socks5://")
            || lower_addr.starts_with("socks5h://")
            || lower_addr.starts_with("socks4://")
            || lower_addr.starts_with("socks4a://")
        {
            Some(addr.to_string())
        } else {
            Some(format!("{default_scheme}://{addr}"))
        }
    };

    if let Some(v) = https_entry {
        return format_addr(v, "http");
    }
    if let Some(v) = http_entry {
        return format_addr(v, "http");
    }
    if let Some(v) = socks_entry {
        return format_addr(v, "socks5h");
    }
    if let Some(v) = bare_entry {
        return format_addr(v, "http");
    }
    if let Some((k, v)) = first_kv {
        let scheme = if k.to_ascii_lowercase().starts_with("socks") {
            "socks5h"
        } else {
            "http"
        };
        return format_addr(v, scheme);
    }
    None
}

/// 合并回环免代理基线与外部 NO_PROXY / Windows ProxyOverride 规则。
/// 将 Windows 通配段（`127.*` / `10.*` / `192.168.*` / `*.corp`）规范化为 reqwest 可识别的语法，
/// 并确保 `localhost,127.0.0.0/8,::1` 始终存在。
pub(crate) fn merge_no_proxy(extra: &str) -> String {
    let mut items: Vec<String> = LOCAL_NO_PROXY
        .split(',')
        .map(|s| s.to_string())
        .collect();

    for raw in extra.split(|c: char| c == ',' || c == ';' || c.is_whitespace()) {
        let token = raw.trim();
        if token.is_empty() || token.eq_ignore_ascii_case("<local>") {
            continue;
        }
        let normalized = if token == "127.*" {
            "127.0.0.0/8".to_string()
        } else if token == "10.*" {
            "10.0.0.0/8".to_string()
        } else if token == "192.168.*" {
            "192.168.0.0/16".to_string()
        } else if let Some(rest) = token.strip_prefix("*.") {
            if rest.is_empty() || rest.contains('*') {
                continue;
            }
            format!(".{rest}")
        } else if token.contains('*') {
            continue;
        } else {
            token.to_string()
        };

        if !items.iter().any(|existing| existing.eq_ignore_ascii_case(&normalized)) {
            items.push(normalized);
        }
    }

    items.join(",")
}

/// 脱敏代理 URL 里的凭据，供日志与错误提示展示。
pub(crate) fn redact_proxy_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let Ok(mut url) = reqwest::Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    if !url.username().is_empty() {
        let _ = url.set_username("***");
    }
    if url.password().is_some() {
        let _ = url.set_password(Some("***"));
    }
    url.to_string()
}

/// 校验用户输入的自定义出站代理地址。
pub(crate) fn validate_custom_proxy_url(raw: &str, own_ports: &[u16]) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("自定义代理模式下请填写代理地址".to_string());
    }
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|e| format!("代理地址格式无效: {e}"))?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if !matches!(scheme.as_str(), "http" | "https" | "socks5" | "socks5h") {
        return Err("代理地址仅支持 http://、https://、socks5:// 或 socks5h:// 协议".to_string());
    }
    let Some(host) = parsed.host_str() else {
        return Err("代理地址缺少主机名，例如 http://127.0.0.1:7897".to_string());
    };
    if parsed.port() == Some(0) {
        return Err("代理端口不能为 0".to_string());
    }
    let clean_host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    let is_loopback = clean_host.eq_ignore_ascii_case("localhost")
        || clean_host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if is_loopback {
        if let Some(port) = parsed.port_or_known_default() {
            if own_ports.contains(&port) {
                return Err(format!(
                    "代理地址不能指向 AnyBridge 自身监听端口（{port}），否则会形成回环死循环"
                ));
            }
        }
    }
    Ok(trimmed.to_string())
}

#[cfg(target_os = "windows")]
struct WindowsInternetSettings {
    enabled: bool,
    server: String,
    override_list: String,
}

#[cfg(target_os = "windows")]
fn read_windows_internet_settings() -> Option<WindowsInternetSettings> {
    use std::os::windows::process::CommandExt;

    let output = std::process::Command::new("reg")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ])
        .creation_flags(0x0800_0000)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut enabled_raw = String::new();
    let mut server = String::new();
    let mut override_list = String::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        let mut parts = trimmed.split_whitespace();
        let Some(name) = parts.next() else { continue };
        let Some(reg_type) = parts.next() else { continue };
        if !reg_type.starts_with("REG_") {
            continue;
        }
        let val = parts.collect::<Vec<_>>().join(" ");
        match name {
            "ProxyEnable" => enabled_raw = val,
            "ProxyServer" => server = val,
            "ProxyOverride" => override_list = val,
            _ => {}
        }
    }
    let enabled = enabled_raw == "1" || enabled_raw.eq_ignore_ascii_case("0x1");
    Some(WindowsInternetSettings {
        enabled,
        server,
        override_list,
    })
}

/// 读取当前 Windows 用户的 WinINET 系统代理设置（支持 HTTP/HTTPS/SOCKS）。
#[cfg(target_os = "windows")]
pub(crate) fn windows_user_proxy_url() -> Option<String> {
    let win = read_windows_internet_settings()?;
    if !win.enabled {
        return None;
    }
    parse_proxy_server(&win.server)
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn windows_user_proxy_url() -> Option<String> {
    None
}

#[cfg(target_os = "macos")]
fn macos_system_proxy_url() -> Option<String> {
    let output = std::process::Command::new("scutil")
        .arg("--proxy")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let pick = |enable_key: &str, host_key: &str, port_key: &str, scheme: &str| -> Option<String> {
        let enabled = text.lines().any(|l| {
            l.trim().starts_with(enable_key) && l.trim().ends_with(": 1")
        });
        if !enabled {
            return None;
        }
        let host = text.lines().find_map(|l| {
            let t = l.trim();
            t.starts_with(host_key)
                .then(|| t.split_once(':').map(|(_, v)| v.trim().to_string()))
                .flatten()
        })?;
        let port = text.lines().find_map(|l| {
            let t = l.trim();
            t.starts_with(port_key)
                .then(|| t.split_once(':').map(|(_, v)| v.trim().to_string()))
                .flatten()
        })?;
        if host.is_empty() || port.is_empty() {
            None
        } else {
            Some(format!("{scheme}://{host}:{port}"))
        }
    };
    pick("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http")
        .or_else(|| pick("HTTPEnable", "HTTPProxy", "HTTPPort", "http"))
        .or_else(|| pick("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5h"))
}

#[cfg(not(target_os = "macos"))]
fn macos_system_proxy_url() -> Option<String> {
    None
}

fn env_proxy_url() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(val) = std::env::var(key) {
            if let Some(parsed) = parse_proxy_server(&val) {
                return Some(parsed);
            }
        }
    }
    None
}

fn env_no_proxy() -> String {
    std::env::var("NO_PROXY")
        .or_else(|_| std::env::var("no_proxy"))
        .unwrap_or_default()
}

/// 探测系统级代理（环境变量优先，其次 Windows 注册表 / macOS scutil）。
pub(crate) fn detect_system_proxy_url() -> Option<String> {
    env_proxy_url()
        .or_else(windows_user_proxy_url)
        .or_else(macos_system_proxy_url)
}

fn should_read_persisted_config() -> bool {
    #[cfg(test)]
    {
        std::env::var("BYOK_CONFIG_DIR")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
    }
    #[cfg(not(test))]
    {
        true
    }
}

fn read_persisted_proxy_pair() -> (OutboundProxyMode, String) {
    if !should_read_persisted_config() {
        return (OutboundProxyMode::System, String::new());
    }
    let mode = OutboundProxyMode::from_config_str(read_config_value(UPSTREAM_PROXY_MODE_KEY).as_deref());
    let custom_url = read_config_value(UPSTREAM_PROXY_URL_KEY)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    (mode, custom_url)
}

pub(crate) fn resolve_effective_outbound_proxy() -> ResolvedOutboundProxy {
    let env_no = env_no_proxy();
    if let Ok(explicit) = std::env::var("ANYBRIDGE_UPSTREAM_PROXY")
        .or_else(|_| std::env::var("BYOK_UPSTREAM_PROXY"))
    {
        if let Some(url) = parse_proxy_server(&explicit) {
            return ResolvedOutboundProxy {
                mode: OutboundProxyMode::Custom,
                proxy_url: Some(url),
                no_proxy: merge_no_proxy(&env_no),
            };
        }
    }

    let (mode, custom_url) = read_persisted_proxy_pair();
    match mode {
        OutboundProxyMode::Direct => ResolvedOutboundProxy {
            mode,
            proxy_url: None,
            no_proxy: LOCAL_NO_PROXY.to_string(),
        },
        OutboundProxyMode::Custom => ResolvedOutboundProxy {
            mode,
            proxy_url: parse_proxy_server(&custom_url),
            no_proxy: merge_no_proxy(&env_no),
        },
        OutboundProxyMode::System => {
            #[cfg(target_os = "windows")]
            let (proxy_url, sys_override) = if let Some(env_url) = env_proxy_url() {
                (Some(env_url), String::new())
            } else if let Some(win) = read_windows_internet_settings().filter(|w| w.enabled) {
                (parse_proxy_server(&win.server), win.override_list)
            } else {
                (None, String::new())
            };
            #[cfg(not(target_os = "windows"))]
            let (proxy_url, sys_override) = (detect_system_proxy_url(), String::new());
            let extra = if env_no.is_empty() {
                sys_override
            } else if sys_override.is_empty() {
                env_no
            } else {
                format!("{env_no},{sys_override}")
            };
            ResolvedOutboundProxy {
                mode,
                proxy_url,
                no_proxy: merge_no_proxy(&extra),
            }
        }
    }
}

fn build_reqwest_proxy(proxy_url: &str, no_proxy: &str) -> Option<reqwest::Proxy> {
    let mut proxy = reqwest::Proxy::all(proxy_url).ok()?;
    if let Some(np) = reqwest::NoProxy::from_string(no_proxy) {
        proxy = proxy.no_proxy(Some(np));
    }
    Some(proxy)
}

/// 为异步 `reqwest::ClientBuilder` 应用全局出站代理（跟随系统 / 自定义 / 直连），并强制回环直连。
pub(crate) fn apply_system_proxy(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    let resolved = resolve_effective_outbound_proxy();
    if resolved.mode == OutboundProxyMode::Direct {
        return builder.no_proxy();
    }
    let Some(proxy_url) = resolved.proxy_url else {
        return builder.no_proxy();
    };
    match build_reqwest_proxy(&proxy_url, &resolved.no_proxy) {
        Some(proxy) => builder.no_proxy().proxy(proxy),
        None => builder.no_proxy(),
    }
}

/// 为同步 `reqwest::blocking::ClientBuilder` 应用同一份全局出站代理策略。
pub(crate) fn apply_blocking_system_proxy(
    builder: reqwest::blocking::ClientBuilder,
) -> reqwest::blocking::ClientBuilder {
    let resolved = resolve_effective_outbound_proxy();
    if resolved.mode == OutboundProxyMode::Direct {
        return builder.no_proxy();
    }
    let Some(proxy_url) = resolved.proxy_url else {
        return builder.no_proxy();
    };
    match build_reqwest_proxy(&proxy_url, &resolved.no_proxy) {
        Some(proxy) => builder.no_proxy().proxy(proxy),
        None => builder.no_proxy(),
    }
}

/// 返回用户可读的当前出站代理诊断摘要（密码已脱敏），用于连接报错排查。
pub(crate) fn outbound_proxy_diagnostic_label() -> String {
    let resolved = resolve_effective_outbound_proxy();
    match resolved.mode {
        OutboundProxyMode::Direct => "直连（已手动关闭代理）".to_string(),
        OutboundProxyMode::Custom => match resolved.proxy_url {
            Some(url) => format!("自定义代理（{}）", redact_proxy_url(&url)),
            None => "自定义代理（未填写地址，当前直连）".to_string(),
        },
        OutboundProxyMode::System => match resolved.proxy_url {
            Some(url) => format!("跟随系统代理（{}）", redact_proxy_url(&url)),
            None => "直连（未检测到系统代理；如 VPN 使用 PAC 或局部模式，请在设置→网络代理改用自定义）".to_string(),
        },
    }
}

fn percent_decode_component(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| -> Option<u8> {
                match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                }
            };
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

fn build_cursor_core_proxy_payload(mode: OutboundProxyMode, custom_url: &str) -> serde_json::Value {
    if mode != OutboundProxyMode::Custom {
        return serde_json::json!({
            "mode": mode.as_cursor_core_mode(),
            "address": "",
            "auth_enabled": false,
            "username": "",
            "password": serde_json::Value::Null
        });
    }
    let parsed_opt = parse_proxy_server(custom_url).and_then(|u| reqwest::Url::parse(&u).ok());
    if let Some(mut url) = parsed_opt {
        let raw_user = percent_decode_component(url.username());
        let raw_pass = url.password().map(percent_decode_component);
        let auth_enabled = !raw_user.is_empty() || raw_pass.is_some();
        if auth_enabled {
            let _ = url.set_username("");
            let _ = url.set_password(None);
        }
        serde_json::json!({
            "mode": "custom",
            "address": url.as_str().trim_end_matches('/'),
            "auth_enabled": auth_enabled,
            "username": raw_user,
            "password": raw_pass
        })
    } else {
        serde_json::json!({
            "mode": "custom",
            "address": custom_url.trim(),
            "auth_enabled": false,
            "username": "",
            "password": serde_json::Value::Null
        })
    }
}

/// 将当前全局出站代理配置同步到运行中的 Cursor Core。
pub(crate) async fn sync_outbound_proxy_to_cursor_core(state: &CursorCoreState) -> bool {
    if !state.running() {
        return false;
    }
    let Ok((mode, custom_url)) = tauri::async_runtime::spawn_blocking(read_persisted_proxy_pair).await else {
        return false;
    };
    let payload = build_cursor_core_proxy_payload(mode, &custom_url);
    crate::commands::cursor_core::put_cursor_core_proxy_settings(payload)
        .await
        .is_ok()
}

fn build_view(cursor_core_synced: bool) -> OutboundProxyView {
    let (mode, custom_url) = read_persisted_proxy_pair();
    let system_url = detect_system_proxy_url().map(|u| redact_proxy_url(&u));
    let effective_url = match mode {
        OutboundProxyMode::Direct => String::new(),
        OutboundProxyMode::Custom => redact_proxy_url(&custom_url),
        OutboundProxyMode::System => system_url.clone().unwrap_or_default(),
    };
    OutboundProxyView {
        mode,
        custom_url,
        system_url,
        effective_url,
        cursor_core_synced,
    }
}

#[tauri::command]
pub async fn get_outbound_proxy_settings(
    state: State<'_, CursorCoreState>,
) -> Result<OutboundProxyView, String> {
    let running = state.running();
    tauri::async_runtime::spawn_blocking(move || build_view(running))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_outbound_proxy_settings(
    mode: OutboundProxyMode,
    custom_url: Option<String>,
    state: State<'_, CursorCoreState>,
) -> Result<OutboundProxyView, String> {
    let custom_raw = custom_url.unwrap_or_default();
    let mode_str = mode.as_config_str().to_string();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let ports = configured_proxy_ports();
        let cursor_port = crate::commands::cursor_core::configured_control_port();
        let own_ports = [
            ports.api_port,
            ports.inference_port,
            ports.antigravity_https_port,
            cursor_port,
        ];
        let normalized_custom = if mode == OutboundProxyMode::Custom {
            validate_custom_proxy_url(&custom_raw, &own_ports)?
        } else {
            custom_raw.trim().to_string()
        };
        write_config_value(UPSTREAM_PROXY_MODE_KEY, &mode_str)?;
        write_config_value(UPSTREAM_PROXY_URL_KEY, &normalized_custom)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    let synced = sync_outbound_proxy_to_cursor_core(state.inner()).await;
    tauri::async_runtime::spawn_blocking(move || build_view(synced))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn parse_proxy_server_preserves_socks_scheme_and_picks_https_first() {
        assert_eq!(
            parse_proxy_server("socks=127.0.0.1:1080").as_deref(),
            Some("socks5h://127.0.0.1:1080")
        );
        assert_eq!(
            parse_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892")
                .as_deref(),
            Some("http://127.0.0.1:7891")
        );
        assert_eq!(
            parse_proxy_server("socks5://alice:pw@127.0.0.1:10808").as_deref(),
            Some("socks5://alice:pw@127.0.0.1:10808")
        );
        assert_eq!(
            parse_proxy_server("127.0.0.1:7897").as_deref(),
            Some("http://127.0.0.1:7897")
        );
    }

    #[test]
    fn merge_no_proxy_normalizes_windows_wildcards_and_keeps_loopback() {
        let merged = merge_no_proxy("localhost;127.*;10.*;192.168.*;*.corp.local;<local>");
        assert!(merged.contains("127.0.0.0/8"));
        assert!(merged.contains("localhost"));
        assert!(merged.contains("::1"));
        assert!(merged.contains("10.0.0.0/8"));
        assert!(merged.contains("192.168.0.0/16"));
        assert!(merged.contains(".corp.local"));
        assert!(!merged.contains("127.*"));
        assert!(!merged.contains("<local>"));
    }

    #[test]
    fn validate_custom_proxy_url_accepts_http_socks5_and_rejects_self_ports() {
        assert!(validate_custom_proxy_url("http://127.0.0.1:7897", &[7450, 7451, 17650]).is_ok());
        assert!(validate_custom_proxy_url("socks5://127.0.0.1:10808", &[7450, 7451, 17650]).is_ok());
        assert!(validate_custom_proxy_url("socks5h://u:p@127.0.0.1:10808", &[7450]).is_ok());
        assert!(validate_custom_proxy_url("ftp://127.0.0.1:21", &[7450]).is_err());
        assert!(validate_custom_proxy_url("http://127.0.0.1:0", &[7450]).is_err());
        assert!(validate_custom_proxy_url("http://127.0.0.1:7450", &[7450, 17650]).is_err());
        assert!(validate_custom_proxy_url("http://localhost.:17650", &[7450, 17650]).is_err());
        assert!(validate_custom_proxy_url("http://[0:0:0:0:0:0:0:1]:7450", &[7450, 17650]).is_err());
    }

    #[test]
    fn cursor_core_proxy_payload_decodes_percent_encoded_credentials() {
        let payload = build_cursor_core_proxy_payload(
            OutboundProxyMode::Custom,
            "socks5h://alice%40corp:p%40ss%3A1@127.0.0.1:10808",
        );
        assert_eq!(payload["mode"], "custom");
        assert_eq!(payload["address"], "socks5h://127.0.0.1:10808");
        assert_eq!(payload["auth_enabled"], true);
        assert_eq!(payload["username"], "alice@corp");
        assert_eq!(payload["password"], "p@ss:1");
    }

    #[tokio::test]
    async fn custom_proxy_builder_always_bypasses_loopback_targets() {
        let proxy_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        let target_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();

        let target = tokio::spawn(async move {
            let (mut sock, _) = target_listener.accept().await.unwrap();
            let mut req = [0u8; 512];
            let _ = sock.read(&mut req).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await;
        });

        let proxy = build_reqwest_proxy(&format!("http://{proxy_addr}"), &merge_no_proxy("127.*;<local>"))
            .unwrap();
        let client = reqwest::Client::builder()
            .no_proxy()
            .proxy(proxy)
            .build()
            .unwrap();

        let body = client
            .get(format!("http://{target_addr}/health"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, "ok");
        target.await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(80), proxy_listener.accept())
                .await
                .is_err(),
            "loopback request must never hit outbound proxy"
        );
    }
}
