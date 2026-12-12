//! Exposes the local control API used by AnyBridge desktop.
mod harness;
mod service;
mod settings;

use axum::{
    routing::{get, post, put},
    Router,
};

pub use service::ControlService;

pub fn api_router(service: ControlService) -> Router {
    Router::new()
        .route(
            "/__byok-api__/api/settings/proxy",
            get(settings::get_proxy).put(settings::update_proxy),
        )
        .route(
            "/__byok-api__/api/harness/cursor/status",
            get(harness::status),
        )
        .route(
            "/__byok-api__/api/harness/cursor/routes/sync",
            post(harness::sync_routes),
        )
        .route(
            "/__byok-api__/api/harness/cursor/ca/initialize",
            post(harness::initialize_ca),
        )
        .route(
            "/__byok-api__/api/harness/cursor/enabled",
            put(harness::set_enabled),
        )
        .with_state(service)
}
