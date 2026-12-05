use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

use super::system_proxy::{merge_no_proxy, parse_proxy_server};
use super::{
    custom_proxy, reject_self_proxy, watch_system_proxy_with, NetworkClients,
};
use crate::store::{ProxyMode, ProxySettingsInput, ProxySettingsSecret, Store};

fn custom_settings(address: String) -> ProxySettingsSecret {
    ProxySettingsSecret {
        mode: ProxyMode::Custom,
        address,
        auth_enabled: false,
        username: String::new(),
        password: String::new(),
    }
}

async fn test_store() -> Store {
    let directory = tempfile::tempdir().unwrap();
    let url = format!("sqlite://{}", directory.path().join("test.db").display());
    Store::connect(&url).await.unwrap()
}

async fn cached_clients(clients: &NetworkClients) -> usize {
    let cache = clients.cache.read().await;
    [
        cache.default.is_some(),
        cache.cursor.is_some(),
        cache.provider.is_some(),
    ]
    .iter()
    .filter(|cached| **cached)
    .count()
}

#[test]
fn rejects_only_own_loopback_proxy_port() {
    for address in [
        "http://localhost:15721",
        "http://localhost.:15721",
        "http://127.0.0.2:15721",
        "http://[::1]:15721",
    ] {
        assert!(reject_self_proxy(address, 15721).is_err(), "{address}");
    }
    assert!(reject_self_proxy("http://127.0.0.1:7890", 15721).is_ok());
    assert!(reject_self_proxy("http://192.168.1.2:15721", 15721).is_ok());
    assert!(reject_self_proxy("http://127.0.0.1:15721", 0).is_ok());
}

#[test]
fn parse_proxy_server_and_merge_no_proxy_handle_windows_formats() {
    assert_eq!(
        parse_proxy_server("socks=127.0.0.1:1080").as_deref(),
        Some("socks5h://127.0.0.1:1080")
    );
    assert_eq!(
        parse_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891").as_deref(),
        Some("http://127.0.0.1:7891")
    );
    let merged = merge_no_proxy("localhost;127.*;*.corp.local;<local>");
    assert!(merged.contains("127.0.0.0/8"));
    assert!(merged.contains(".corp.local"));
    assert!(!merged.contains("127.*"));
    assert!(!merged.contains("<local>"));
}

#[tokio::test]
async fn custom_proxy_bypasses_loopback_destinations() {
    let proxy_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_address = proxy_listener.local_addr().unwrap();
    let target_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target_address = target_listener.local_addr().unwrap();
    let target = tokio::spawn(async move {
        let (mut socket, _) = target_listener.accept().await.unwrap();
        let mut request = [0_u8; 1024];
        let _ = socket.read(&mut request).await.unwrap();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .await
            .unwrap();
    });
    let settings = custom_settings(format!("http://{proxy_address}"));
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(custom_proxy(&settings).unwrap())
        .build()
        .unwrap();

    let body = client
        .get(format!("http://{target_address}"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();

    assert_eq!(body, "ok");
    target.await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(50), proxy_listener.accept())
            .await
            .is_err(),
        "loopback destination unexpectedly reached the configured proxy"
    );
}

#[tokio::test]
async fn provider_client_for_loopback_gateway_always_bypasses_configured_proxy() {
    let proxy_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_address = proxy_listener.local_addr().unwrap();
    let gateway_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gateway_address = gateway_listener.local_addr().unwrap();
    let gateway = tokio::spawn(async move {
        let (mut socket, _) = gateway_listener.accept().await.unwrap();
        let mut request = [0_u8; 1024];
        let _ = socket.read(&mut request).await.unwrap();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .await
            .unwrap();
    });

    let store = test_store().await;
    store
        .set_proxy_settings(ProxySettingsInput {
            mode: ProxyMode::Custom,
            address: format!("http://{proxy_address}"),
            auth_enabled: false,
            username: String::new(),
            password: None,
        })
        .await
        .unwrap();
    let clients = NetworkClients::new(store);
    let url = format!("http://{gateway_address}/v1/responses");
    let client = clients
        .provider_client_for(&url, Duration::from_secs(5))
        .await
        .unwrap();
    let body = client.get(&url).send().await.unwrap().text().await.unwrap();
    assert_eq!(body, "ok");
    gateway.await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(50), proxy_listener.accept())
            .await
            .is_err(),
        "loopback AnyBridge gateway request must never hit outbound proxy"
    );
}

#[tokio::test]
async fn system_proxy_change_drops_cached_clients_automatically() {
    let clients = NetworkClients::new(test_store().await);
    clients.default_client().await.unwrap();
    assert_eq!(cached_clients(&clients).await, 1);

    let fingerprint = Arc::new(std::sync::Mutex::new("before".to_string()));
    let shutdown = CancellationToken::new();
    let watcher = tokio::spawn(watch_system_proxy_with(
        clients.clone(),
        shutdown.clone(),
        Duration::from_millis(5),
        {
            let fingerprint = fingerprint.clone();
            move || fingerprint.lock().unwrap().clone()
        },
    ));

    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(cached_clients(&clients).await, 1);

    *fingerprint.lock().unwrap() = "after".into();
    tokio::time::timeout(Duration::from_secs(2), async {
        while cached_clients(&clients).await != 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("cached clients should be invalidated after system proxy change");

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(1), watcher).await;
}

#[tokio::test]
async fn direct_mode_bypasses_all_proxies() {
    let store = test_store().await;
    let saved = store
        .set_proxy_settings(ProxySettingsInput {
            mode: ProxyMode::Direct,
            address: String::new(),
            auth_enabled: false,
            username: String::new(),
            password: None,
        })
        .await
        .unwrap();
    assert_eq!(saved.mode, ProxyMode::Direct);
    let clients = NetworkClients::new(store);
    assert!(clients.cursor_client().await.is_ok());
}

#[tokio::test]
async fn custom_socks5_proxy_sends_rfc1929_credentials() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        // 1. Greeting: VER(5), NMETHODS, METHODS...
        let mut head = [0u8; 2];
        sock.read_exact(&mut head).await.unwrap();
        assert_eq!(head[0], 0x05);
        let mut methods = vec![0u8; head[1] as usize];
        sock.read_exact(&mut methods).await.unwrap();
        assert!(
            methods.contains(&0x02),
            "reqwest SOCKS5 client must advertise RFC 1929 user/pass method (0x02), got {methods:?}"
        );
        sock.write_all(&[0x05, 0x02]).await.unwrap();

        // 2. RFC 1929 auth sub-negotiation
        let mut auth_head = [0u8; 2];
        sock.read_exact(&mut auth_head).await.unwrap();
        assert_eq!(auth_head[0], 0x01);
        let mut u_bytes = vec![0u8; auth_head[1] as usize];
        sock.read_exact(&mut u_bytes).await.unwrap();
        let mut plen = [0u8; 1];
        sock.read_exact(&mut plen).await.unwrap();
        let mut p_bytes = vec![0u8; plen[0] as usize];
        sock.read_exact(&mut p_bytes).await.unwrap();
        assert_eq!(String::from_utf8(u_bytes).unwrap(), "alice@corp");
        assert_eq!(String::from_utf8(p_bytes).unwrap(), "p@ss:word");
        sock.write_all(&[0x01, 0x00]).await.unwrap();

        // 3. CONNECT request (ATYP=0x03 domain for socks5h)
        let mut req_head = [0u8; 4];
        sock.read_exact(&mut req_head).await.unwrap();
        assert_eq!(req_head[0], 0x05);
        assert_eq!(req_head[1], 0x01);
        assert_eq!(req_head[3], 0x03);
        let mut dlen = [0u8; 1];
        sock.read_exact(&mut dlen).await.unwrap();
        let mut domain = vec![0u8; dlen[0] as usize];
        sock.read_exact(&mut domain).await.unwrap();
        let mut port = [0u8; 2];
        sock.read_exact(&mut port).await.unwrap();
        assert_eq!(String::from_utf8(domain).unwrap(), "socks-auth-test.invalid");
        assert_eq!(u16::from_be_bytes(port), 80);
        sock.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80])
            .await
            .unwrap();

        // 4. Plain HTTP response over the authenticated tunnel
        let mut http_buf = [0u8; 1024];
        let _ = sock.read(&mut http_buf).await.unwrap();
        sock.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nsocks5-ok",
        )
        .await
        .unwrap();
    });

    let settings = ProxySettingsSecret {
        mode: ProxyMode::Custom,
        address: format!("socks5h://{proxy_addr}"),
        auth_enabled: true,
        username: "alice@corp".into(),
        password: "p@ss:word".into(),
    };
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(custom_proxy(&settings).unwrap())
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();

    let body = client
        .get("http://socks-auth-test.invalid/check")
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(body, "socks5-ok");
    server.await.unwrap();
}
