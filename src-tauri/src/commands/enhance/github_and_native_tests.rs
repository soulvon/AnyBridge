use super::github_detail::{
    build_raw_base_url, detect_image_mime, extract_markdown_article, extract_page_meta,
    html_has_significant_chinese, is_allowed_enhance_image_url, is_allowed_enhance_repo,
    LOC_UPSTREAM_REPO,
};
use super::native_plugins::{
    build_native_plugin_status_with_root, find_native_plugin_spec, plugin_config_file_under,
    plugin_dir_under, set_plugin_registration_in_config, should_keep_native_plugin_entry,
    USAGE_MONITOR_ID,
};
use super::*;

#[test]
fn github_detail_whitelist_allows_registered_repos_and_rejects_arbitrary_ones() {
    assert!(is_allowed_enhance_repo(CONTEXT_VIEWER_REPO));
    assert!(is_allowed_enhance_repo(LOC_UPSTREAM_REPO));
    assert!(is_allowed_enhance_repo("yuhuan-dev/antigravity-usage-monitor"));
    assert!(is_allowed_enhance_repo("nkjDSLcvanv/antigravity-codex-theme"));
    assert!(is_allowed_enhance_repo(
        "Anarcadia/chuanban-antigravity-theme-patch"
    ));
    assert!(is_allowed_enhance_repo("gudaqi/antigravity-minimal-theme"));
    assert!(!is_allowed_enhance_repo("evil/arbitrary-repo"));
    assert!(!is_allowed_enhance_repo(""));
    assert_eq!(
        build_raw_base_url("yuhuan-dev/antigravity-usage-monitor", "main"),
        "https://raw.githubusercontent.com/yuhuan-dev/antigravity-usage-monitor/main"
    );
}

#[test]
fn github_image_proxy_whitelist_and_html_extractors_work() {
    assert!(is_allowed_enhance_image_url(
        "https://raw.githubusercontent.com/nkjDSLcvanv/antigravity-codex-theme/main/assets/demo.png"
    ));
    assert!(is_allowed_enhance_image_url(
        "https://img.shields.io/static/v1?label=Node.js&message=%3E%3D%2022.13.0"
    ));
    assert!(is_allowed_enhance_image_url(
        "https://camo.githubusercontent.com/abc123/6874747073"
    ));
    assert!(is_allowed_enhance_image_url(
        "https://github.com/user-attachments/assets/e27c7621-b605-4fdf-9bc3-4fc12da85484"
    ));
    assert!(!is_allowed_enhance_image_url(
        "http://raw.githubusercontent.com/a/b.png"
    ));
    assert!(!is_allowed_enhance_image_url(
        "https://127.0.0.1/secret.png"
    ));
    assert!(!is_allowed_enhance_image_url(
        "https://evil.example.com/a.png"
    ));
    assert!(!is_allowed_enhance_image_url(
        "https://img.shields.io@evil.com/a.png"
    ));
    assert!(!is_allowed_enhance_image_url(
        "https://img.shields.io:8443/a.png"
    ));

    let sample_html = r#"<html><head><meta name="description" content="Codex 主题插件 &amp; 工具 - a/b"></head><body data-default-branch="main"><a href="/a/b/stargazers"><strong>1.2k</strong></a><a href="/a/b/blob/main/LICENSE">MIT license</a><article class="markdown-body entry-content"><div align="center"><h1>Title</h1><article>nested</article></div></article></body></html>"#;
    let article = extract_markdown_article(sample_html).expect("应提取出完整 markdown-body");
    assert!(article.contains("<h1>Title</h1>"));
    assert!(article.contains("<article>nested</article>"));
    let meta = extract_page_meta(sample_html, "a/b");
    assert_eq!(meta.default_branch.as_deref(), Some("main"));
    assert_eq!(meta.description.as_deref(), Some("Codex 主题插件 & 工具"));
    assert_eq!(meta.stars, Some(1200));
    assert_eq!(meta.license.as_deref(), Some("MIT"));

    assert!(html_has_significant_chinese(
        "Google Antigravity 的 Codex 昼夜主题、自定义字体、模型额度、中文界面与实时会话统计插件"
    ));
    assert!(!html_has_significant_chinese(
        "<h1>English Only README</h1><p>Hello world</p>"
    ));

    assert_eq!(
        detect_image_mime(
            Some("image/svg+xml; charset=utf-8"),
            b"<svg></svg>",
            "https://img.shields.io/a"
        ),
        Some("image/svg+xml")
    );
    assert_eq!(
        detect_image_mime(
            Some("application/octet-stream"),
            b"\x89PNG\r\n\x1a\nrest",
            "https://raw.githubusercontent.com/a"
        ),
        Some("image/png")
    );
    assert_eq!(
        detect_image_mime(Some("text/html"), b"<html>not image</html>", "https://github.com/a"),
        None
    );
}

#[test]
fn native_plugin_zip_staging_and_reinstall_roundtrip_outside_plugins_dir() {
    use std::io::Write;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "anybridge-test-native-zip-roundtrip-{}-{stamp}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&root);
    let cfg_dir = root.join(".gemini").join("config");
    fs::create_dir_all(&cfg_dir).unwrap();
    let spec = find_native_plugin_spec(USAGE_MONITOR_ID).unwrap();

    let zip_path = root.join("usage-monitor.zip");
    {
        let file = fs::File::create(&zip_path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, body) in [
            (
                "usage-monitor/plugin.json",
                r#"{"name":"usage-monitor","version":"1.5.6"}"#,
            ),
            ("usage-monitor/mcp_config.json", "{}"),
            ("usage-monitor/assets/logo.svg", "<svg/>"),
            ("usage-monitor/sidecars/panel/app.js", "console.log('ok');"),
            ("usage-monitor/assets/demo.mp4", "ignored-video"),
            ("usage-monitor/.github/workflows/ci.yml", "ignored-ci"),
        ] {
            zw.start_file(name, opts).unwrap();
            zw.write_all(body.as_bytes()).unwrap();
        }
        zw.finish().unwrap();
    }

    let staging = cfg_dir.join(format!(".{}-staging-test", spec.plugin_dir_name));
    fs::create_dir_all(&staging).unwrap();
    crate::commands::plugin_asset::extract_zip_filtered(
        &zip_path,
        &staging,
        1,
        should_keep_native_plugin_entry,
    )
    .unwrap();
    super::native_plugins::validate_native_plugin_tree(&staging).unwrap();
    assert!(
        !cfg_dir.join("plugins").exists(),
        "校验通过前不应污染 plugins 目录"
    );

    let target = plugin_dir_under(&cfg_dir, spec);
    replace_dir_atomically(spec.plugin_dir_name, &staging, &target).unwrap();
    set_plugin_registration_in_config(&plugin_config_file_under(&cfg_dir), spec.plugin_dir_name, true)
        .unwrap();

    let st = build_native_plugin_status_with_root(spec, true, Some("2.35.2".into()), Some(&cfg_dir));
    assert!(st.installed);
    assert_eq!(st.version.as_deref(), Some("1.5.6"));
    assert!(target.join("assets").join("logo.svg").is_file());
    assert!(!target.join("assets").join("demo.mp4").exists());

    // 对称卸载后状态归零
    remove_dir_with_retry(&target).unwrap();
    set_plugin_registration_in_config(
        &plugin_config_file_under(&cfg_dir),
        spec.plugin_dir_name,
        false,
    )
    .unwrap();
    let st_after =
        build_native_plugin_status_with_root(spec, true, Some("2.35.2".into()), Some(&cfg_dir));
    assert!(!st_after.installed);
    assert_eq!(st_after.version, None);

    let _ = fs::remove_dir_all(&root);
}
