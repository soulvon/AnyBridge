//! Implements outbound proxy settings endpoints.
use axum::{extract::State, Json};

use crate::{
    store::{ProxySettings, ProxySettingsInput},
    Result,
};

use super::ControlService;

pub async fn get_proxy(State(service): State<ControlService>) -> Result<Json<ProxySettings>> {
    Ok(Json(service.proxy_settings().await?))
}

pub async fn update_proxy(
    State(service): State<ControlService>,
    Json(settings): Json<ProxySettingsInput>,
) -> Result<Json<ProxySettings>> {
    Ok(Json(service.set_proxy_settings(settings).await?))
}
