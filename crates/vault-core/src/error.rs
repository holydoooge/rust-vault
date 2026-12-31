#[cfg(feature = "http-server")]
use axum::http::StatusCode;
#[cfg(feature = "http-server")]
use axum::response::{IntoResponse, Response};
#[cfg(feature = "http-server")]
use serde_json::json;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("保险箱尚未初始化")]
    Uninitialized,
    #[error("保险箱已初始化，不能重复创建")]
    AlreadyInitialized,
    #[error("保险箱已锁定，请先解锁")]
    Locked,
    #[error("主密码错误")]
    InvalidPassword,
    #[error("未登录或会话已过期")]
    Unauthorized,
    #[error("当前模式不允许此操作：{0}")]
    Forbidden(String),
    #[error("密码尝试次数过多，请 {0} 秒后再试")]
    TooManyAttempts(u64),
    #[error("未找到目标对象：{0}")]
    NotFound(String),
    #[error("参数无效：{0}")]
    InvalidInput(String),
    #[error("状态冲突：{0}")]
    Conflict(String),
    #[error("{0}")]
    Cancelled(String),
    #[error("数据完整性校验失败或密文已损坏：{0}")]
    Crypto(String),
    #[error("请求范围无效")]
    RangeNotSatisfiable,
    #[error("IO 错误：{0}")]
    Io(#[from] std::io::Error),
    #[error("内部错误：{0}")]
    Internal(String),
}

pub type VaultResult<T> = Result<T, VaultError>;

/// Both clients consume structured feedback only for master-password login.
#[derive(Debug, serde::Serialize)]
pub struct LoginFailure {
    error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_limit: Option<crate::models::LoginLimit>,
}

impl LoginFailure {
    pub fn new(error: &VaultError, limit: Option<crate::models::LoginLimit>) -> Self {
        let login_limit = match error {
            VaultError::InvalidPassword | VaultError::TooManyAttempts(_) => limit,
            _ => None,
        };
        Self {
            error: error.to_string(),
            login_limit,
        }
    }
}

#[cfg(feature = "http-server")]
impl IntoResponse for VaultError {
    fn into_response(self) -> Response {
        let status = match &self {
            VaultError::Uninitialized => StatusCode::PRECONDITION_REQUIRED,
            VaultError::AlreadyInitialized => StatusCode::CONFLICT,
            VaultError::Locked => StatusCode::LOCKED,
            VaultError::InvalidPassword | VaultError::Unauthorized => StatusCode::UNAUTHORIZED,
            VaultError::Forbidden(_) => StatusCode::FORBIDDEN,
            VaultError::TooManyAttempts(_) => StatusCode::TOO_MANY_REQUESTS,
            VaultError::NotFound(_) => StatusCode::NOT_FOUND,
            VaultError::InvalidInput(_) => StatusCode::BAD_REQUEST,
            VaultError::Conflict(_) | VaultError::Cancelled(_) => StatusCode::CONFLICT,
            VaultError::RangeNotSatisfiable => StatusCode::RANGE_NOT_SATISFIABLE,
            VaultError::Crypto(_) | VaultError::Io(_) | VaultError::Internal(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        };
        let body = axum::Json(json!({
            "error": self.to_string(),
        }));
        (status, body).into_response()
    }
}
