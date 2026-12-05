use super::*;

#[test]
fn legacy_routes_receive_deterministic_uid() {
    let mut routes = ProxyRoutes {
        version: 1,
        default_model_id: String::new(),
        routes: vec![ProxyRoute {
            id: "gpt-4o".into(),
            targets: vec![ProxyRouteTarget {
                provider_id: "openai".into(),
                model: "gpt-4o-2024-08-06".into(),
                ..Default::default()
            }],
            ..Default::default()
        }],
        claude_desktop: None,
    };

    normalize_routes(&mut routes);
    assert!(!routes.routes[0].uid.is_empty());
    assert!(routes.routes[0].uid.starts_with("route-"));

    let first_uid = routes.routes[0].uid.clone();
    routes.routes[0].uid = String::new();
    normalize_routes(&mut routes);
    assert_eq!(routes.routes[0].uid, first_uid);
}

#[test]
fn existing_uid_is_preserved_even_when_id_renamed() {
    let mut routes = ProxyRoutes {
        version: 1,
        default_model_id: String::new(),
        routes: vec![ProxyRoute {
            uid: "route-custom-12345".into(),
            id: "gpt-4o-renamed".into(),
            targets: vec![ProxyRouteTarget {
                provider_id: "openai".into(),
                model: "gpt-4o".into(),
                ..Default::default()
            }],
            ..Default::default()
        }],
        claude_desktop: None,
    };

    normalize_routes(&mut routes);
    assert_eq!(routes.routes[0].uid, "route-custom-12345");
}

#[test]
fn different_targets_produce_different_uids() {
    let r1 = ProxyRoute {
        id: "model-a".into(),
        targets: vec![ProxyRouteTarget {
            provider_id: "p1".into(),
            model: "m1".into(),
            ..Default::default()
        }],
        ..Default::default()
    };
    let r2 = ProxyRoute {
        id: "model-a".into(),
        targets: vec![ProxyRouteTarget {
            provider_id: "p2".into(),
            model: "m1".into(),
            ..Default::default()
        }],
        ..Default::default()
    };
    assert_ne!(generate_route_uid(&r1), generate_route_uid(&r2));
}

#[test]
fn claude_desktop_bindings_roundtrip() {
    let mut routes = ProxyRoutes {
        version: 1,
        default_model_id: String::new(),
        routes: vec![],
        claude_desktop: Some(ClaudeDesktopBindings {
            sonnet: " route-sonnet ".into(),
            opus: "route-opus".into(),
            haiku: " route-haiku ".into(),
            fable: String::new(),
            sonnet_name: " Kimi K2.7 ".into(),
            opus_name: "GLM-5.1".into(),
            haiku_name: " DeepSeek V4 ".into(),
            fable_name: String::new(),
        }),
    };
    normalize_routes(&mut routes);
    let cd = routes.claude_desktop.as_ref().unwrap();
    assert_eq!(cd.sonnet, "route-sonnet");
    assert_eq!(cd.haiku, "route-haiku");
    assert_eq!(cd.fable, "");
    assert_eq!(cd.sonnet_name, "Kimi K2.7");
    assert_eq!(cd.haiku_name, "DeepSeek V4");
}

#[test]
fn write_routes_rejects_duplicate_route_ids() {
    let unique_id = format!("proxy-routes-dup-write-{}", rand::random::<u64>());
    let dir = std::env::temp_dir().join(unique_id);
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("proxy-routes.json");

    let routes = ProxyRoutes {
        version: 1,
        default_model_id: String::new(),
        routes: vec![
            ProxyRoute {
                uid: "route-vertex".into(),
                id: "gemini-4-hydrogen".into(),
                display_name: "gemini-4-hydrogen".into(),
                enabled: true,
                exposed_formats: vec!["openai".into()],
                targets: vec![ProxyRouteTarget {
                    provider_id: "p-google-vertex".into(),
                    model: "gemini-4-hydrogen".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
            ProxyRoute {
                uid: "route-cpa".into(),
                id: "gemini-4-hydrogen".into(),
                display_name: "gemini-4-hydrogen".into(),
                enabled: true,
                exposed_formats: vec!["openai".into()],
                targets: vec![ProxyRouteTarget {
                    provider_id: "cpa-local".into(),
                    model: "gemini-4-hydrogen".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
        ],
        claude_desktop: None,
    };

    let err = write_routes_to(path.clone(), &routes)
        .expect_err("write_routes_to 不得把重复 ID 写入磁盘");
    assert!(err.contains("内置模型 ID 重复"), "unexpected err: {err}");
    assert!(!path.exists(), "校验失败后不得生成目标路由文件");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn salvage_routes_renames_distinct_target_conflicts_and_preserves_uids() {
    let mut routes = ProxyRoutes {
        version: 1,
        default_model_id: String::new(),
        routes: vec![
            ProxyRoute {
                uid: "route-vertex".into(),
                id: "gemini-4-hydrogen".into(),
                display_name: "gemini-4-hydrogen".into(),
                enabled: true,
                exposed_formats: vec!["openai".into()],
                targets: vec![ProxyRouteTarget {
                    provider_id: "p-google-vertex".into(),
                    model: "gemini-4-hydrogen".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
            ProxyRoute {
                uid: "route-cpa".into(),
                id: "gemini-4-hydrogen".into(),
                display_name: "gemini-4-hydrogen".into(),
                enabled: true,
                exposed_formats: vec!["openai".into()],
                targets: vec![ProxyRouteTarget {
                    provider_id: "cpa-local".into(),
                    model: "gemini-4-hydrogen".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
        ],
        claude_desktop: None,
    };

    let (kept, fixed) = salvage_routes(&mut routes);
    normalize_routes(&mut routes);
    validate_routes(&routes).expect("抢救后路由必须合法");
    assert_eq!(kept, 2, "不同上游目标的同名路由应重命名保留而非丢弃");
    assert_eq!(fixed, 1, "应记录 1 条被重命名修复的冲突路由");
    assert_eq!(routes.routes[0].uid, "route-vertex");
    assert_eq!(routes.routes[0].id, "gemini-4-hydrogen");
    assert_eq!(routes.routes[1].uid, "route-cpa", "原有 uid 必须保留以免悬空 Cursor 绑定");
    assert_ne!(routes.routes[1].id, "gemini-4-hydrogen");
    assert!(routes.routes[1].id.contains("gemini-4-hydrogen("));
    assert!(routes.routes[1].id_from_rename_rule);
}
