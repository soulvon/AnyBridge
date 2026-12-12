//! 增强插件安装/更新进度事件：前端按 `id` 定位卡片实时刷新阶段文案与进度条。

use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// 进度事件载荷（事件名 `enhance-progress`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnhanceProgress {
    pub id: String,
    pub stage: String,
    pub message: String,
    pub percent: u8,
}

/// 进度上报器：持有窗口句柄时向前端发事件，测试/无窗口场景退化为静默。
#[derive(Clone)]
pub(crate) struct EnhanceProgressEmitter {
    app: Option<AppHandle>,
    id: String,
}

impl EnhanceProgressEmitter {
    pub(crate) fn new(app: Option<AppHandle>, id: &str) -> Self {
        Self {
            app,
            id: id.to_string(),
        }
    }

    pub(crate) fn silent(id: &str) -> Self {
        Self {
            app: None,
            id: id.to_string(),
        }
    }

    pub(crate) fn report(&self, stage: &str, message: impl Into<String>, percent: u8) {
        let Some(app) = &self.app else {
            return;
        };
        let _ = app.emit(
            "enhance-progress",
            EnhanceProgress {
                id: self.id.clone(),
                stage: stage.to_string(),
                message: message.into(),
                percent: percent.min(100),
            },
        );
    }
}
