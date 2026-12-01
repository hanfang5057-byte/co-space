use std::fmt;

#[derive(Debug)]
pub enum CoreError {
    Domain {
        code: &'static str,
        message: &'static str,
        details: Option<serde_json::Value>,
    },
    Storage(rusqlite::Error),
    Json(serde_json::Error),
    Io(std::io::Error),
}

impl CoreError {
    pub fn domain(code: &'static str, message: &'static str) -> Self {
        Self::Domain {
            code,
            message,
            details: Some(serde_json::json!({})),
        }
    }
    pub fn without_details(code: &'static str, message: &'static str) -> Self {
        Self::Domain { code, message, details: None }
    }
    pub fn with_details(
        code: &'static str,
        message: &'static str,
        details: serde_json::Value,
    ) -> Self {
        Self::Domain {
            code,
            message,
            details: Some(details),
        }
    }
    pub fn details(&self) -> Option<&serde_json::Value> {
        match self {
            Self::Domain { details, .. } => details.as_ref(),
            _ => None,
        }
    }
    pub fn code(&self) -> Option<&'static str> {
        match self {
            Self::Domain { code, .. } => Some(code),
            _ => None,
        }
    }
    pub fn as_json(&self) -> serde_json::Value {
        let mut value = serde_json::json!({"code": self.code(), "message": self.to_string()});
        if let Some(details) = self.details() {
            value["details"] = details.clone();
        }
        value
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Domain { message, .. } => f.write_str(message),
            Self::Storage(error) => error.fmt(f),
            Self::Json(error) => error.fmt(f),
            Self::Io(error) => error.fmt(f),
        }
    }
}
impl std::error::Error for CoreError {}
impl From<rusqlite::Error> for CoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(error)
    }
}
impl From<serde_json::Error> for CoreError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}
pub type Result<T> = std::result::Result<T, CoreError>;

impl From<std::io::Error> for CoreError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}
