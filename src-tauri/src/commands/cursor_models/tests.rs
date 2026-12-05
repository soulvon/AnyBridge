use super::*;

#[test]
fn empty_store_has_stable_revision() {
    let mut store = empty_cursor_store();
    assert_eq!(store.version, 1);
    assert!(!store.revision.is_empty());
    let rev1 = store.revision.clone();
    normalize_cursor_store(&mut store);
    assert_eq!(store.revision, rev1);
}

#[test]
fn migration_imports_only_openai_enabled_routes() {
    let unique_id = format!("cursor-test-{}", rand::random::<u64>());
    let dir = std::env::temp_dir().join(unique_id);
    fs::create_dir_all(&dir).unwrap();
    let routes_path = dir.join("proxy-routes.json");
    let cursor_path = dir.join("cursor-models.json");

    let routes_json = r#"{
        "version": 1,
        "routes": [
            {
                "uid": "route-1",
                "id": "gpt-4o",
                "displayName": "GPT 4o Main",
                "enabled": true,
                "exposedFormats": ["openai"],
                "targets": [{"providerId": "openai", "model": "gpt-4o"}]
            },
            {
                "uid": "route-2",
                "id": "claude-haiku",
                "displayName": "Haiku Anthropic Only",
                "enabled": true,
                "exposedFormats": ["anthropic"],
                "targets": [{"providerId": "anthropic", "model": "claude-haiku"}]
            },
            {
                "uid": "route-3",
                "id": "disabled-model",
                "displayName": "Disabled",
                "enabled": false,
                "exposedFormats": ["openai"],
                "targets": [{"providerId": "openai", "model": "disabled"}]
            }
        ]
    }"#;
    fs::write(&routes_path, routes_json).unwrap();

    let store = read_cursor_store_with_routes(cursor_path.clone(), routes_path.clone()).unwrap();
    assert_eq!(store.models.len(), 1);
    assert_eq!(store.models[0].route_uid, "route-1");
    assert_eq!(store.models[0].display_name, "GPT 4o Main");
    assert_eq!(store.models[0].exposed_model_id, "gpt-4o");
    assert!(store.migration_notice.is_some());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn removing_binding_preserves_shared_route() {
    let mut store = CursorModelsStore::default();
    store.models.push(CursorModelBinding {
        id: "cursor-1".into(),
        route_uid: "route-shared".into(),
        display_name: "Test".into(),
        exposed_model_id: "test".into(),
        enabled: true,
        ..Default::default()
    });

    store.models.retain(|m| m.id != "cursor-1");
    assert!(store.models.is_empty());
}

#[test]
fn provider_tag_style_normalization_and_default() {
    let mut store = empty_cursor_store();
    assert_eq!(store.provider_tag_style, "badge");

    store.provider_tag_style = "prefix".into();
    normalize_cursor_store(&mut store);
    assert_eq!(store.provider_tag_style, "prefix");

    store.provider_tag_style = "suffix".into();
    normalize_cursor_store(&mut store);
    assert_eq!(store.provider_tag_style, "suffix");

    store.provider_tag_style = "none".into();
    normalize_cursor_store(&mut store);
    assert_eq!(store.provider_tag_style, "none");

    store.provider_tag_style = "invalid_style".into();
    normalize_cursor_store(&mut store);
    assert_eq!(store.provider_tag_style, "badge");

    // 括号自定义测试
    store.provider_bracket_left = "【".into();
    store.provider_bracket_right = "】".into();
    normalize_cursor_store(&mut store);
    assert_eq!(store.provider_bracket_left, "【");
    assert_eq!(store.provider_bracket_right, "】");

    store.provider_bracket_left = "".into();
    store.provider_bracket_right = "".into();
    normalize_cursor_store(&mut store);
    assert_eq!(store.provider_bracket_left, "[");
    assert_eq!(store.provider_bracket_right, "]");
}

fn test_provider(id: &str, name: &str) -> crate::commands::config::Provider {
    serde_json::from_value(serde_json::json!({
        "id": id,
        "name": name,
        "apiHost": "https://example.com",
        "apiKey": "sk-test",
        "defaultModel": "gemini-4-hydrogen"
    }))
    .unwrap()
}

#[test]
fn cursor_add_models_disambiguates_colliding_route_id_and_aligns_exposed_id() {
    let mut cursor_store = empty_cursor_store();
    let mut routes = crate::commands::proxy_routes::ProxyRoutes {
        version: 1,
        default_model_id: String::new(),
        routes: vec![crate::commands::proxy_routes::ProxyRoute {
            uid: "route-vertex".into(),
            id: "gemini-4-hydrogen".into(),
            display_name: "gemini-4-hydrogen".into(),
            enabled: true,
            exposed_formats: vec!["openai".into()],
            targets: vec![crate::commands::proxy_routes::ProxyRouteTarget {
                provider_id: "p-google-vertex".into(),
                model: "gemini-4-hydrogen".into(),
                ..Default::default()
            }],
            ..Default::default()
        }],
        claude_desktop: None,
    };
    let providers = vec![
        test_provider("p-google-vertex", "Google Vertex"),
        test_provider("cpa-local", "CPA"),
        test_provider("cpa-backup", "CPA"),
    ];

    let req1 = CursorAddModelsRequest {
        models: vec![CursorAddModelPayload {
            provider_id: "cpa-local".into(),
            model_id: "gemini-4-hydrogen".into(),
        }],
        prefix: None,
        suffix: None,
    };
    let (added, skipped) =
        commands::apply_cursor_add_models(&mut cursor_store, &mut routes, &providers, &req1);
    assert_eq!((added, skipped), (1, 0));
    crate::commands::proxy_routes::validate_routes(&routes)
        .expect("添加跨供应商同名模型后 proxy-routes 必须保持合法无重复 ID");

    assert_eq!(routes.routes.len(), 2);
    assert_eq!(routes.routes[0].id, "gemini-4-hydrogen");
    assert_eq!(routes.routes[1].id, "gemini-4-hydrogen(CPA)");
    assert!(routes.routes[1].id_from_rename_rule);

    assert_eq!(cursor_store.models.len(), 1);
    let cpa_binding = &cursor_store.models[0];
    assert_eq!(cpa_binding.route_uid, routes.routes[1].uid);
    assert_eq!(
        cpa_binding.exposed_model_id, "gemini-4-hydrogen(CPA)",
        "exposed_model_id 必须对齐新路由 id，避免网关转发串台到 Google Vertex 或 404"
    );
    assert_eq!(cpa_binding.display_name, "gemini-4-hydrogen");

    // 同一展示名的第三个供应商再添加同名模型时，递增序号兜底
    let req2 = CursorAddModelsRequest {
        models: vec![CursorAddModelPayload {
            provider_id: "cpa-backup".into(),
            model_id: "gemini-4-hydrogen".into(),
        }],
        prefix: None,
        suffix: None,
    };
    let (added2, skipped2) =
        commands::apply_cursor_add_models(&mut cursor_store, &mut routes, &providers, &req2);
    assert_eq!((added2, skipped2), (1, 0));
    crate::commands::proxy_routes::validate_routes(&routes).unwrap();
    assert_eq!(routes.routes[2].id, "gemini-4-hydrogen(CPA)-2");
    assert_eq!(
        cursor_store.models[1].exposed_model_id,
        "gemini-4-hydrogen(CPA)-2"
    );
}

#[test]
fn cursor_add_models_reuses_existing_target_route_and_ensures_openai_format() {
    let mut cursor_store = empty_cursor_store();
    let mut routes = crate::commands::proxy_routes::ProxyRoutes {
        version: 1,
        default_model_id: String::new(),
        routes: vec![crate::commands::proxy_routes::ProxyRoute {
            uid: "route-existing-gemini".into(),
            id: "gemini-4-hydrogen(Google Gemini)".into(),
            display_name: "gemini-4-hydrogen(Google Gemini)".into(),
            id_from_rename_rule: true,
            enabled: true,
            exposed_formats: vec!["gemini".into()],
            targets: vec![crate::commands::proxy_routes::ProxyRouteTarget {
                provider_id: "p-gemini".into(),
                model: "gemini-4-hydrogen".into(),
                ..Default::default()
            }],
            ..Default::default()
        }],
        claude_desktop: None,
    };
    let providers = vec![test_provider("p-gemini", "Google Gemini")];

    let req = CursorAddModelsRequest {
        models: vec![CursorAddModelPayload {
            provider_id: "p-gemini".into(),
            model_id: "gemini-4-hydrogen".into(),
        }],
        prefix: None,
        suffix: None,
    };
    let (added, skipped) =
        commands::apply_cursor_add_models(&mut cursor_store, &mut routes, &providers, &req);
    assert_eq!((added, skipped), (1, 0));
    assert_eq!(routes.routes.len(), 1, "同供应商同模型应复用已有共享路由");
    assert!(
        routes.routes[0]
            .exposed_formats
            .iter()
            .any(|f| f.eq_ignore_ascii_case("openai")),
        "被 Cursor 复用时必须确保该路由暴露 openai 格式"
    );
    assert_eq!(
        cursor_store.models[0].exposed_model_id,
        "gemini-4-hydrogen(Google Gemini)",
        "复用已有路由时 exposed_model_id 必须对齐该路由的实际 route.id"
    );
}

#[test]
fn sync_renamed_routes_updates_matching_cursor_binding_exposed_id() {
    let unique_id = format!("cursor-sync-rename-{}", rand::random::<u64>());
    let dir = std::env::temp_dir().join(unique_id);
    fs::create_dir_all(&dir).unwrap();
    let cursor_path = dir.join("cursor-models.json");

    let mut store = empty_cursor_store();
    store.models.push(CursorModelBinding {
        id: "cursor-route-cpa".into(),
        route_uid: "route-cpa".into(),
        display_name: "gemini-4-hydrogen".into(),
        exposed_model_id: "gemini-4-hydrogen".into(),
        enabled: true,
        sort_order: 1,
        ..Default::default()
    });
    normalize_cursor_store(&mut store);
    write_cursor_store_to(cursor_path.clone(), &store).unwrap();

    let updated = sync_renamed_routes_into_cursor_store_at(
        &cursor_path,
        &[(
            "route-cpa".into(),
            "gemini-4-hydrogen".into(),
            "gemini-4-hydrogen(CPA)".into(),
        )],
    )
    .unwrap();
    assert_eq!(updated, 1);

    let reloaded: CursorModelsStore =
        serde_json::from_str(&fs::read_to_string(&cursor_path).unwrap()).unwrap();
    assert_eq!(reloaded.models[0].route_uid, "route-cpa");
    assert_eq!(reloaded.models[0].exposed_model_id, "gemini-4-hydrogen(CPA)");
    assert_eq!(reloaded.models[0].display_name, "gemini-4-hydrogen");

    let _ = fs::remove_dir_all(&dir);
}
