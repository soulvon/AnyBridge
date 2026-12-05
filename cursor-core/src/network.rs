//! Owns reusable outbound HTTP clients configured from persisted proxy settings.

use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;

use crate::{
    store::{ProxyMode, ProxySettingsSecret, Store},
    Error, Result,
};

mod system_proxy;
#[cfg(test)]
mod tests;

use system_proxy::{
    configured_system_no_proxy, configured_system_proxy, system_proxy_fingerprint, LOCAL_NO_PROXY,
};

/// 系统代理配置的轮询间隔（对齐上游 haxsd-byok v1.9.0）。
const SYSTEM_PROXY_POLL_INTERVAL: Duration = Duration::from_secs(5);

/// 默认模式下系统代理连接失败后绕开它直连的兜底窗口。
const SYSTEM_PROXY_BYPASS: Duration = Duration::from_secs(5 * 60);

/// 控制面默认请求超时上界。
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Cursor 官方转发的建连超时上界：防止黑洞代理无限挂死。
const CURSOR_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Cursor 官方转发单次读空闲上界。
const CURSOR_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);

static SYSTEM_PROXY_BYPASS_UNTIL: parking_lot::Mutex<Option<std::time::Instant>> =
    parking_lot::Mutex::new(None);

static ROUTE_GENERATION: AtomicU64 = AtomicU64::new(0);

fn bypassing_system_proxy() -> bool {
    SYSTEM_PROXY_BYPASS_UNTIL
        .lock()
        .is_some_and(|until| std::time::Instant::now() < until)
}

pub fn system_proxy_bypassed() -> bool {
    bypassing_system_proxy()
}

pub fn route_generation() -> u64 {
    ROUTE_GENERATION.load(Ordering::Relaxed)
}

#[derive(Clone)]
pub struct NetworkClients {
    store: Store,
    cache: Arc<RwLock<ClientCache>>,
}

#[derive(Default)]
struct ClientCache {
    default: Option<reqwest::Client>,
    cursor: Option<reqwest::Client>,
    provider: Option<(Duration, reqwest::Client)>,
    local_provider: Option<(Duration, reqwest::Client)>,
    route: Option<RouteSnapshot>,
}

#[derive(Clone, PartialEq, Eq)]
struct RouteSnapshot {
    mode: ProxyMode,
    address: String,
    system_fingerprint: Option<String>,
    bypass_system_proxy: bool,
}

impl RouteSnapshot {
    fn of(settings: &ProxySettingsSecret) -> Self {
        let uses_system_proxy = settings.mode == ProxyMode::Default;
        Self {
            mode: settings.mode,
            address: settings.address.clone(),
            system_fingerprint: uses_system_proxy.then(system_proxy_fingerprint),
            bypass_system_proxy: uses_system_proxy && bypassing_system_proxy(),
        }
    }
}

impl NetworkClients {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            cache: Arc::new(RwLock::new(ClientCache::default())),
        }
    }

    pub async fn default_client(&self) -> Result<reqwest::Client> {
        if let Some(client) = self.cache.read().await.default.clone() {
            return Ok(client);
        }
        let mut cache = self.cache.write().await;
        if let Some(client) = cache.default.clone() {
            return Ok(client);
        }
        let settings = self.store.proxy_settings_secret().await?;
        let client = settings_builder(&settings)?
            .timeout(DEFAULT_REQUEST_TIMEOUT)
            .build()?;
        cache.default = Some(client.clone());
        cache.route = Some(RouteSnapshot::of(&settings));
        Ok(client)
    }

    pub async fn cursor_client(&self) -> Result<reqwest::Client> {
        if let Some(client) = self.cache.read().await.cursor.clone() {
            return Ok(client);
        }
        let mut cache = self.cache.write().await;
        if let Some(client) = cache.cursor.clone() {
            return Ok(client);
        }
        let settings = self.store.proxy_settings_secret().await?;
        let client = settings_builder(&settings)?
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CURSOR_CONNECT_TIMEOUT)
            .read_timeout(CURSOR_IDLE_TIMEOUT)
            .build()?;
        cache.cursor = Some(client.clone());
        cache.route = Some(RouteSnapshot::of(&settings));
        Ok(client)
    }

    pub async fn provider_client(&self, timeout: Duration) -> Result<reqwest::Client> {
        if let Some((_, client)) = self
            .cache
            .read()
            .await
            .provider
            .as_ref()
            .filter(|(cached_timeout, _)| *cached_timeout == timeout)
        {
            return Ok(client.clone());
        }
        let mut cache = self.cache.write().await;
        if let Some((_, client)) = cache
            .provider
            .as_ref()
            .filter(|(cached_timeout, _)| *cached_timeout == timeout)
        {
            return Ok(client.clone());
        }
        let settings = self.store.proxy_settings_secret().await?;
        let client = settings_builder(&settings)?.timeout(timeout).build()?;
        cache.provider = Some((timeout, client.clone()));
        cache.route = Some(RouteSnapshot::of(&settings));
        Ok(client)
    }

    /// 按目标地址选择 provider 客户端：
    /// 发往本机回环（如 AnyBridge 本地网关 `http://127.0.0.1:7450`）的请求强制 `.no_proxy()`，
    /// 彻底杜绝 Windows 系统代理 `ProxyOverride` 含 `127.*`/`<local>` 时将本地网关流量劫持进 VPN。
    pub async fn provider_client_for(
        &self,
        request_url: &str,
        timeout: Duration,
    ) -> Result<reqwest::Client> {
        if url_is_loopback(request_url) {
            return self.loopback_provider_client(timeout).await;
        }
        self.provider_client(timeout).await
    }

    async fn loopback_provider_client(&self, timeout: Duration) -> Result<reqwest::Client> {
        if let Some((_, client)) = self
            .cache
            .read()
            .await
            .local_provider
            .as_ref()
            .filter(|(cached_timeout, _)| *cached_timeout == timeout)
        {
            return Ok(client.clone());
        }
        let mut cache = self.cache.write().await;
        if let Some((_, client)) = cache
            .local_provider
            .as_ref()
            .filter(|(cached_timeout, _)| *cached_timeout == timeout)
        {
            return Ok(client.clone());
        }
        let client = reqwest::Client::builder()
            .use_native_tls()
            .no_proxy()
            .timeout(timeout)
            .build()?;
        cache.local_provider = Some((timeout, client.clone()));
        Ok(client)
    }

    pub async fn invalidate(&self) {
        ROUTE_GENERATION.fetch_add(1, Ordering::Relaxed);
        *self.cache.write().await = ClientCache::default();
    }

    /// 保存出网代理设置后：立刻清除系统代理兜底窗口并清空缓存客户端。
    pub async fn settings_saved(&self) {
        self.clear_system_proxy_bypass().await;
        self.invalidate().await;
    }

    pub async fn outbound_route_changed(&self) -> bool {
        let Some(cached) = self.cache.read().await.route.clone() else {
            return false;
        };
        match self.store.proxy_settings_secret().await {
            Ok(settings) => cached != RouteSnapshot::of(&settings),
            Err(error) => {
                tracing::warn!(%error, "cannot read proxy settings; keeping cached outbound clients");
                false
            }
        }
    }

    async fn rebuild_cached_client(&self, cached: &CachedClient) -> Option<reqwest::Client> {
        if self.cache.read().await.route.is_some() && !self.outbound_route_changed().await {
            return None;
        }
        self.invalidate().await;
        let rebuilt = match cached {
            CachedClient::Provider(timeout) => self.provider_client(*timeout).await,
            CachedClient::Cursor => self.cursor_client().await,
        };
        match rebuilt {
            Ok(client) => Some(client),
            Err(error) => {
                tracing::warn!(%error, "failed to rebuild outbound client after connection failure");
                None
            }
        }
    }

    pub async fn bypass_system_proxy(&self) -> bool {
        self.bypass_system_proxy_if(configured_system_proxy).await
    }

    async fn bypass_system_proxy_if<F>(&self, system_proxy: F) -> bool
    where
        F: Fn() -> Option<String>,
    {
        match self.store.proxy_settings_secret().await {
            Ok(settings) if settings.mode == ProxyMode::Default => {}
            Ok(_) => return false,
            Err(error) => {
                tracing::warn!(%error, "cannot read proxy settings; not bypassing system proxy");
                return false;
            }
        }
        if system_proxy().is_none() {
            return false;
        }
        {
            let mut until = SYSTEM_PROXY_BYPASS_UNTIL.lock();
            if until.is_some_and(|deadline| std::time::Instant::now() < deadline) {
                return false;
            }
            *until = Some(std::time::Instant::now() + SYSTEM_PROXY_BYPASS);
        }
        self.invalidate().await;
        tracing::warn!(
            seconds = SYSTEM_PROXY_BYPASS.as_secs(),
            "system proxy is unreachable; sending requests directly until it recovers"
        );
        true
    }

    pub async fn expire_system_proxy_bypass(&self) -> bool {
        {
            let mut until = SYSTEM_PROXY_BYPASS_UNTIL.lock();
            match *until {
                Some(deadline) if std::time::Instant::now() >= deadline => {
                    *until = None;
                }
                _ => return false,
            }
        }
        self.invalidate().await;
        tracing::info!("system proxy bypass expired; trying configured proxy again");
        true
    }

    pub async fn clear_system_proxy_bypass(&self) -> bool {
        if SYSTEM_PROXY_BYPASS_UNTIL.lock().take().is_none() {
            return false;
        }
        self.invalidate().await;
        tracing::info!("system proxy configuration changed; trying it again");
        true
    }
}

#[derive(Clone)]
enum CachedClient {
    Provider(Duration),
    Cursor,
}

#[derive(Clone)]
pub struct OutboundClient {
    client: reqwest::Client,
    recovery: Option<(NetworkClients, CachedClient)>,
}

impl OutboundClient {
    pub async fn cursor(clients: NetworkClients) -> Result<Self> {
        let client = clients.cursor_client().await?;
        Ok(Self {
            client,
            recovery: Some((clients, CachedClient::Cursor)),
        })
    }

    pub async fn provider(clients: NetworkClients, timeout: Duration) -> Result<Self> {
        let client = clients.provider_client(timeout).await?;
        Ok(Self {
            client,
            recovery: Some((clients, CachedClient::Provider(timeout))),
        })
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }

    pub async fn rebuild_after(&self, error: &reqwest::Error) -> Option<reqwest::Client> {
        let (clients, cached) = self.recovery.as_ref()?;
        if !error.is_connect() && !error.is_timeout() {
            return None;
        }
        if let Some(client) = clients.rebuild_cached_client(cached).await {
            return Some(client);
        }
        if error.is_connect() && clients.bypass_system_proxy().await {
            return clients.rebuild_cached_client(cached).await;
        }
        None
    }
}

/// 轮询监听系统代理指纹，用户运行期间开关/切换 VPN 时自动重建出网客户端。
pub async fn watch_system_proxy(clients: NetworkClients, shutdown: CancellationToken) {
    watch_system_proxy_with(
        clients,
        shutdown,
        SYSTEM_PROXY_POLL_INTERVAL,
        system_proxy_fingerprint,
    )
    .await
}

async fn watch_system_proxy_with<F>(
    clients: NetworkClients,
    shutdown: CancellationToken,
    interval: Duration,
    fingerprint: F,
) where
    F: Fn() -> String,
{
    let cancelled = shutdown.cancelled();
    tokio::pin!(cancelled);
    let mut previous = fingerprint();
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ticker.tick().await;
    loop {
        tokio::select! {
            _ = ticker.tick() => {}
            () = &mut cancelled => return,
        }
        clients.expire_system_proxy_bypass().await;
        let current = fingerprint();
        if current == previous {
            continue;
        }
        previous = current;
        clients.clear_system_proxy_bypass().await;
        match clients.store.proxy_settings_secret().await {
            Ok(settings) if settings.mode != ProxyMode::Default => continue,
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(
                    %error,
                    "proxy settings unreadable after system proxy change; rebuilding outbound clients"
                );
            }
        }
        clients.invalidate().await;
        tracing::info!("system proxy configuration changed; rebuilding outbound clients");
    }
}

fn settings_builder(settings: &ProxySettingsSecret) -> Result<reqwest::ClientBuilder> {
    // Use the platform TLS stack for compatibility with provider gateways that
    // only offer legacy TLS 1.2 cipher suites unsupported by rustls.
    let builder = reqwest::Client::builder().use_native_tls();
    match settings.mode {
        ProxyMode::Direct => Ok(builder.no_proxy()),
        ProxyMode::Custom => Ok(builder.no_proxy().proxy(custom_proxy(settings)?)),
        ProxyMode::Default => {
            if bypassing_system_proxy() {
                return Ok(builder.no_proxy());
            }
            if let Some(sys_proxy_url) = configured_system_proxy() {
                let no_proxy = configured_system_no_proxy();
                let proxy = reqwest::Proxy::all(&sys_proxy_url)?
                    .no_proxy(reqwest::NoProxy::from_string(&no_proxy));
                return Ok(builder.no_proxy().proxy(proxy));
            }
            Ok(builder)
        }
    }
}

pub async fn client_builder(store: &Store) -> Result<reqwest::ClientBuilder> {
    let settings = store.proxy_settings_secret().await?;
    settings_builder(&settings)
}

pub async fn client(store: &Store) -> Result<reqwest::Client> {
    Ok(client_builder(store).await?.build()?)
}

pub async fn blocking_client_builder(store: &Store) -> Result<reqwest::blocking::ClientBuilder> {
    let settings = store.proxy_settings_secret().await?;
    let builder = reqwest::blocking::Client::builder().use_native_tls();
    match settings.mode {
        ProxyMode::Direct => Ok(builder.no_proxy()),
        ProxyMode::Custom => Ok(builder.no_proxy().proxy(custom_proxy(&settings)?)),
        ProxyMode::Default => {
            if bypassing_system_proxy() {
                return Ok(builder.no_proxy());
            }
            if let Some(sys_proxy_url) = configured_system_proxy() {
                let no_proxy = configured_system_no_proxy();
                let proxy = reqwest::Proxy::all(&sys_proxy_url)?
                    .no_proxy(reqwest::NoProxy::from_string(&no_proxy));
                return Ok(builder.no_proxy().proxy(proxy));
            }
            Ok(builder)
        }
    }
}

fn custom_proxy(settings: &ProxySettingsSecret) -> Result<reqwest::Proxy> {
    let mut is_socks5 = false;
    let address = if settings.auth_enabled {
        let mut parsed = url::Url::parse(&settings.address)
            .map_err(|error| Error::Config(format!("invalid proxy address: {error}")))?;
        if matches!(parsed.scheme(), "socks5" | "socks5h") {
            is_socks5 = true;
            // reqwest 0.12 对 SOCKS5 仅从 URL 内嵌凭据读取 raw_auth()，忽略 Proxy::basic_auth()
            parsed
                .set_username(&settings.username)
                .map_err(|()| Error::Config("invalid SOCKS5 proxy username".into()))?;
            parsed
                .set_password(Some(&settings.password))
                .map_err(|()| Error::Config("invalid SOCKS5 proxy password".into()))?;
            parsed.to_string()
        } else {
            settings.address.clone()
        }
    } else {
        settings.address.clone()
    };
    let mut proxy = reqwest::Proxy::all(&address)?
        .no_proxy(reqwest::NoProxy::from_string(LOCAL_NO_PROXY));
    if settings.auth_enabled && !is_socks5 {
        proxy = proxy.basic_auth(&settings.username, &settings.password);
    }
    Ok(proxy)
}

pub fn reject_self_proxy(address: &str, local_proxy_port: u16) -> Result<()> {
    if local_proxy_port == 0 {
        return Ok(());
    }
    let url = url::Url::parse(address)
        .map_err(|error| Error::Config(format!("invalid proxy address: {error}")))?;
    if url.port_or_known_default() == Some(local_proxy_port) && url_host_is_loopback(&url) {
        return Err(Error::Config(
            "proxy address cannot point to the Cursor BYOK local proxy".into(),
        ));
    }
    Ok(())
}

pub(crate) fn url_is_loopback(raw: &str) -> bool {
    url::Url::parse(raw).is_ok_and(|url| url_host_is_loopback(&url))
}

fn url_host_is_loopback(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(host)) => {
            host.trim_end_matches('.').eq_ignore_ascii_case("localhost")
        }
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}
