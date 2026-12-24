use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, thiserror::Error, Serialize, Deserialize)]
#[error("{message}")]
#[serde(rename_all = "camelCase")]
pub struct CoreError {
    pub status: u16,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preflight: Option<Value>,
}

impl CoreError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
            details: None,
            preflight: None,
        }
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(400, message)
    }
    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(401, message)
    }
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(403, message)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(404, message)
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(409, message)
    }
    pub fn unprocessable(message: impl Into<String>) -> Self {
        Self::new(422, message)
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(500, message)
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn with_preflight(mut self, preflight: Value) -> Self {
        self.details = Some(json!({ "preflight": preflight }));
        self.preflight = Some(preflight);
        self
    }

    /// Mirror server/app.ts Express error middleware payload.
    pub fn to_body(&self, expose_internal: bool) -> Value {
        let status = if self.status >= 400 && self.status <= 599 {
            self.status
        } else {
            500
        };
        let message = if status >= 500 && !expose_internal {
            "服务器内部错误".to_string()
        } else {
            self.message.clone()
        };
        let mut out = Map::new();
        out.insert("error".to_string(), Value::String(message));
        if let Some(details) = &self.details {
            out.insert("details".to_string(), details.clone());
        }
        let preflight = self
            .preflight
            .clone()
            .or_else(|| self.details.as_ref().and_then(|d| d.get("preflight").cloned()));
        if let Some(preflight) = preflight {
            out.insert("preflight".to_string(), preflight);
        }
        Value::Object(out)
    }
}

impl From<rusqlite::Error> for CoreError {
    fn from(err: rusqlite::Error) -> Self {
        CoreError::internal(err.to_string())
    }
}

impl From<std::io::Error> for CoreError {
    fn from(err: std::io::Error) -> Self {
        CoreError::internal(err.to_string())
    }
}

impl From<serde_json::Error> for CoreError {
    fn from(err: serde_json::Error) -> Self {
        CoreError::internal(err.to_string())
    }
}

pub type CoreResult<T> = Result<T, CoreError>;
