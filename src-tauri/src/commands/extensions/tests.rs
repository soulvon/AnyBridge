use super::*;
use super::archive_and_config::*;


#[test]
fn plugins_section_survives_config_rewrite() {
    let dir = std::env::temp_dir().join(format!(
        "anybridge-cpa-plugins-test-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();

    // 旧版本 config.yaml：含插件启用状态与配置
    let old = dir.join("old-config.yaml");
    fs::write(
        &old,
        "host: \"127.0.0.1\"\nplugins:\n  enabled: true\n  dir: \"plugins\"\n  configs:\n    oc2cpa:\n      enabled: true\n      dynamic_models: true\n      usage_log: true\nws-auth: true\n",
    )
    .unwrap();

    // 1. 提取：plugins 段完整取出
    let section = extract_plugins_section(&old).expect("应提取到 plugins 段");
    let yaml = serde_yaml::to_string(&section).unwrap();
    assert!(yaml.contains("oc2cpa"), "提取结果应含插件配置");
    assert!(yaml.contains("dynamic_models: true"), "提取结果应含插件参数");

    // 2. 重写：模板 + 保留的 plugins 段，密钥同时刷新
    let new_dir = dir.join("new-version");
    fs::create_dir_all(&new_dir).unwrap();
    write_cpa_config(&new_dir, "mgmt-key-123", "sk-api-456", Some(&old)).unwrap();
    let written = fs::read_to_string(new_dir.join("config.yaml")).unwrap();
    assert!(written.contains("oc2cpa"), "新配置必须保留插件配置段");
    assert!(written.contains("dynamic_models: true"), "新配置必须保留插件参数");
    assert!(written.contains("mgmt-key-123"), "新配置必须写入当前管理密钥");
    assert!(written.contains("sk-api-456"), "新配置必须写入当前 API 密钥");
    // 保留段必须是顶层 plugins 键，不能被嵌套进别的键
    assert!(
        written.lines().any(|l| l == "plugins:"),
        "plugins 必须是顶层键"
    );
    // 旧配置内容可被重新解析
    let reparsed: serde_yaml::Value = serde_yaml::from_str(&written).unwrap();
    let plugins = reparsed
        .as_mapping()
        .unwrap()
        .iter()
        .find(|(k, _)| k.as_str() == Some("plugins"))
        .map(|(_, v)| v.clone())
        .expect("重写后应能解析出 plugins 段");
    assert!(plugins.is_mapping());

    // 3. 无旧配置（全新安装）：回落默认段
    let bare_dir = dir.join("bare-version");
    fs::create_dir_all(&bare_dir).unwrap();
    write_cpa_config(&bare_dir, "k", "k", None).unwrap();
    let bare = fs::read_to_string(bare_dir.join("config.yaml")).unwrap();
    assert!(bare.contains("plugins:"), "全新安装也应有 plugins 段");
    assert!(bare.contains("dir: plugins"), "默认段 dir 为 plugins");
    assert!(!bare.contains("oc2cpa"), "全新安装不应残留旧插件配置");

    // 4. 旧配置损坏/不存在：不 panic，回落默认段
    let broken = dir.join("broken.yaml");
    fs::write(&broken, "plugins: [这不是mapping").unwrap();
    assert!(extract_plugins_section(&broken).is_none());
    assert!(extract_plugins_section(&dir.join("not-exist.yaml")).is_none());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn version_comparison_handles_prerelease_and_graduation() {
    assert_eq!(is_newer_version("1.0.9-beta.2", "1.0.9-beta.1"), Some(true));
    assert_eq!(is_newer_version("1.0.9-beta.10", "1.0.9-beta.2"), Some(true));
    assert_eq!(is_newer_version("1.0.9-beta.1", "1.0.9-beta.1"), Some(false));
    assert_eq!(is_newer_version("1.0.9", "1.0.9-beta.1"), Some(true));
    assert_eq!(is_newer_version("1.0.9-beta.1", "1.0.9"), Some(false));
    assert_eq!(is_newer_version("1.0.10-beta.1", "1.0.9"), Some(true));
    assert_eq!(is_newer_version("v1.4.4", "1.4.3"), Some(true));
}

#[test]
fn release_redirect_path_requires_tag_segment() {
    assert_eq!(
        extract_release_tag_from_redirect_path("/nkjDSLcvanv/antigravity-codex-theme/releases/tag/v1.4.3").as_deref(),
        Some("v1.4.3")
    );
    assert_eq!(
        extract_release_tag_from_redirect_path("/gudaqi/antigravity-minimal-theme/releases"),
        None
    );
    assert_eq!(
        extract_release_tag_from_redirect_path("/gudaqi/antigravity-minimal-theme/releases/latest"),
        None
    );
    assert_eq!(
        extract_release_tag_from_redirect_path("/gudaqi/antigravity-minimal-theme/releases/tag/"),
        None
    );
}

#[tokio::test]
async fn download_from_url_rejects_html_and_truncated_zip_without_eocd() {
    use std::io::Write;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let mut valid_zip_buf = std::io::Cursor::new(Vec::<u8>::new());
    {
        let mut zw = zip::ZipWriter::new(&mut valid_zip_buf);
        let opts = zip::write::SimpleFileOptions::default();
        zw.start_file("pkg/package.json", opts).unwrap();
        zw.write_all(br#"{"version":"1.0.9-beta.1"}"#).unwrap();
        zw.finish().unwrap();
    }
    let valid_zip = valid_zip_buf.into_inner();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let valid_zip_srv = valid_zip.clone();
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let valid_zip_inner = valid_zip_srv.clone();
            tokio::spawn(async move {
                let mut req = [0u8; 2048];
                let n = sock.read(&mut req).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&req[..n]);
                let path = head
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                if path.contains("html") {
                    let body = b"<!DOCTYPE html><html>blocked</html>";
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(body).await;
                } else if path.contains("truncated") {
                    let body = b"PK\x03\x04truncated-archive-without-eocd";
                    let _ = sock
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nConnection: close\r\n\r\n",
                        )
                        .await;
                    let _ = sock.write_all(body).await;
                } else {
                    let _ = sock
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nConnection: close\r\n\r\n",
                        )
                        .await;
                    let _ = sock.write_all(&valid_zip_inner).await;
                }
                let _ = sock.shutdown().await;
            });
        }
    });

    let root = std::env::temp_dir().join(format!(
        "anybridge-test-dl-guard-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&root).unwrap();
    let noop = |_: &str, _: u8| {};

    let html_dst = root.join("html.zip");
    let html_res = github_download::download_from_url(
        &format!("http://{addr}/fake-html/main.zip"),
        &html_dst,
        &noop,
        0,
        100,
    )
    .await;
    assert!(
        html_res.is_err(),
        "镜像返回 HTTP 200 HTML 网页时必须拒绝下载并报错，而非写入 .zip 返回 Ok"
    );

    let trunc_dst = root.join("truncated.zip");
    let trunc_res = github_download::download_from_url(
        &format!("http://{addr}/truncated/main.zip"),
        &trunc_dst,
        &noop,
        0,
        100,
    )
    .await;
    assert!(
        trunc_res.is_err(),
        "流式 zip 缺失 EOCD 时必须在下载校验阶段拒绝并返回 Err，触发镜像切换"
    );

    let ok_dst = root.join("valid.zip");
    let ok_res = github_download::download_from_url(
        &format!("http://{addr}/valid/main.zip"),
        &ok_dst,
        &noop,
        0,
        100,
    )
    .await;
    assert!(ok_res.is_ok(), "合法流式 zip 应正常落盘校验通过：{ok_res:?}");
    assert_eq!(fs::read(&ok_dst).unwrap(), valid_zip);

    srv.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn speed_test_probe_accepts_streaming_zip_and_rejects_fake_html() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut req = [0u8; 2048];
                let n = sock.read(&mut req).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&req[..n]);
                let path = head
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                if path.contains("html") {
                    let body = b"<!DOCTYPE html><html>Cloudflare check</html>";
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(body).await;
                } else {
                    // 模拟 codeload 忽略 Range 直接返回 200 并发送大量 zip 字节，测速必须在读到首块后即返
                    let _ = sock
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nConnection: close\r\n\r\nPK\x03\x04",
                        )
                        .await;
                    let _ = sock.flush().await;
                    let pad = vec![0u8; 64 * 1024];
                    for _ in 0..32 {
                        if sock.write_all(&pad).await.is_err() {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    }
                }
                let _ = sock.shutdown().await;
            });
        }
    });

    let target_url = "https://github.com/gudaqi/antigravity-minimal-theme/archive/refs/heads/main.zip";
    let html_probe = probe_mirror_url_latency(
        &format!("http://{addr}/html/main.zip"),
        target_url,
    )
    .await;
    assert_eq!(
        html_probe, None,
        "测速遇到 HTTP 200 HTML 网页时必须判定为不可用"
    );

    let t0 = std::time::Instant::now();
    let zip_probe = probe_mirror_url_latency(
        &format!("http://{addr}/stream/main.zip"),
        target_url,
    )
    .await;
    assert!(
        zip_probe.is_some(),
        "忽略 Range 返回大流 ZIP 的有效镜像测速必须在首块即判定可用"
    );
    assert!(
        t0.elapsed() < std::time::Duration::from_secs(3),
        "测速只应读首块而非等全量 16s 下载完毕，实际耗时 {:?}",
        t0.elapsed()
    );

    srv.abort();
}

