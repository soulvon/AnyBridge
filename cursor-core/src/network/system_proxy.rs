//! System proxy detection, normalization, NO_PROXY merging, and change fingerprinting.

pub(super) const LOCAL_NO_PROXY: &str = "localhost,127.0.0.0/8,::1";

/// 解析环境变量或 Windows ProxyServer（保留 socks= 为 socks5h://，兼容分协议分号格式）。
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
    for part in raw.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        if let Some((k, v)) = part.split_once('=') {
            let k_trim = k.trim();
            let v_trim = v.trim();
            if !k_trim.contains("://") && !v_trim.is_empty() {
                match k_trim.to_ascii_lowercase().as_str() {
                    "https" => https_entry = Some(v_trim),
                    "http" => http_entry = Some(v_trim),
                    "socks" | "socks5" | "socks5h" if socks_entry.is_none() => {
                        socks_entry = Some(v_trim);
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
    bare_entry.and_then(|v| format_addr(v, "http"))
}

/// 合并回环免代理与系统 ProxyOverride / NO_PROXY，规范化 Windows 通配符（127.* / <local>）。
pub(crate) fn merge_no_proxy(extra: &str) -> String {
    let mut items: Vec<String> = LOCAL_NO_PROXY.split(',').map(str::to_string).collect();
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
        if !items
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(&normalized))
        {
            items.push(normalized);
        }
    }
    items.join(",")
}

#[cfg(windows)]
struct WindowsProxySettings {
    enabled: u32,
    server: String,
    bypass: String,
}

#[cfg(windows)]
fn windows_proxy_settings() -> Option<WindowsProxySettings> {
    const INTERNET_SETTINGS: &str =
        "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    let settings = windows_registry::CURRENT_USER
        .open(INTERNET_SETTINGS)
        .ok()?;
    Some(WindowsProxySettings {
        enabled: settings.get_u32("ProxyEnable").unwrap_or(0),
        server: settings.get_string("ProxyServer").unwrap_or_default(),
        bypass: settings.get_string("ProxyOverride").unwrap_or_default(),
    })
}

pub(crate) fn configured_system_proxy() -> Option<String> {
    for name in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(value) = std::env::var(name) {
            if let Some(parsed) = parse_proxy_server(&value) {
                return Some(parsed);
            }
        }
    }
    #[cfg(windows)]
    {
        let settings = windows_proxy_settings()?;
        if settings.enabled != 0 {
            parse_proxy_server(&settings.server)
        } else {
            None
        }
    }
    #[cfg(not(windows))]
    {
        None
    }
}

pub(super) fn configured_system_no_proxy() -> String {
    let env_no = std::env::var("NO_PROXY")
        .or_else(|_| std::env::var("no_proxy"))
        .unwrap_or_default();
    #[cfg(windows)]
    {
        let win_bypass = windows_proxy_settings()
            .map(|s| s.bypass)
            .unwrap_or_default();
        if env_no.is_empty() {
            merge_no_proxy(&win_bypass)
        } else if win_bypass.is_empty() {
            merge_no_proxy(&env_no)
        } else {
            merge_no_proxy(&format!("{env_no},{win_bypass}"))
        }
    }
    #[cfg(not(windows))]
    {
        merge_no_proxy(&env_no)
    }
}

pub(crate) fn system_proxy_fingerprint() -> String {
    let mut parts = Vec::new();
    for name in [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ] {
        parts.push(format!(
            "{name}={}",
            fingerprint_value(std::env::var(name).ok().as_deref())
        ));
    }
    #[cfg(windows)]
    parts.push(windows_registry_fingerprint());
    parts.join("\n")
}

fn fingerprint_value(value: Option<&str>) -> String {
    match value {
        None => "unset".to_owned(),
        Some(value) => format!("set({},{})", value.len(), short_hash(value)),
    }
}

fn short_hash(value: &str) -> String {
    use sha2::Digest;

    let digest = sha2::Sha256::digest(value.as_bytes());
    hex::encode(&digest[..4])
}

#[cfg(windows)]
fn windows_registry_fingerprint() -> String {
    match windows_proxy_settings() {
        Some(settings) => format!(
            "registry={}|server={}|bypass={}",
            settings.enabled,
            fingerprint_value(Some(&settings.server)),
            fingerprint_value(Some(&settings.bypass))
        ),
        None => "registry=<unreadable>".into(),
    }
}
