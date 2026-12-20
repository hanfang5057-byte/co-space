//! Development-session lease for debug builds.
//!
//! `npm run dev:browser-extension` writes a heartbeat file and points the
//! generated launch wrappers at it with `COSPACE_DEV_SESSION`. Host and MCP
//! processes started through those wrappers stay valid only while the file's
//! owner PID still matches and its heartbeat is fresh. When the development
//! command stops, both processes exit instead of lingering next to the release
//! installation.
#![deny(missing_docs)]

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// Environment variable naming the active development-session heartbeat file.
pub const DEV_SESSION_ENV: &str = "COSPACE_DEV_SESSION";

/// Maximum age of a heartbeat before its development session is stale.
pub const HEARTBEAT_MAX_AGE_MS: u64 = 5_000;

#[derive(Debug, Clone, Copy)]
struct Snapshot {
    owner_pid: u64,
    heartbeat_at: u64,
}

/// The process was launched with a development-session lease that is not active.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InactiveDevSession;

impl std::fmt::Display for InactiveDevSession {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("the development session is no longer active")
    }
}

impl std::error::Error for InactiveDevSession {}

/// One validated development session owned by a running development command.
#[derive(Debug, Clone)]
pub struct DevSession {
    path: PathBuf,
    owner_pid: u64,
}

impl DevSession {
    /// Return `Ok(None)` for a release process. When the lease variable is set,
    /// the heartbeat must already be valid or the process must refuse to start.
    pub fn start() -> Result<Option<Self>, InactiveDevSession> {
        let Some(path) = session_path() else {
            return Ok(None);
        };
        let now = unix_ms().ok_or(InactiveDevSession)?;
        let snapshot = read_snapshot(&path).ok_or(InactiveDevSession)?;
        if !snapshot_matches(snapshot, snapshot.owner_pid, now) {
            return Err(InactiveDevSession);
        }
        Ok(Some(Self {
            path,
            owner_pid: snapshot.owner_pid,
        }))
    }

    /// Whether the owner heartbeat still names the same development command.
    pub fn active(&self) -> bool {
        let Some(now) = unix_ms() else {
            return false;
        };
        read_snapshot(&self.path)
            .is_some_and(|snapshot| snapshot_matches(snapshot, self.owner_pid, now))
    }
}

/// Whether this process was launched with a development-session lease.
pub fn requested() -> bool {
    session_path().is_some()
}

fn session_path() -> Option<PathBuf> {
    std::env::var_os(DEV_SESSION_ENV)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn unix_ms() -> Option<u64> {
    let duration = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(duration.as_millis()).ok()
}

fn read_snapshot(path: &Path) -> Option<Snapshot> {
    parse_snapshot(&fs::read(path).ok()?)
}

fn parse_snapshot(bytes: &[u8]) -> Option<Snapshot> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    if value.get("schema").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let owner_pid = value.get("ownerPid").and_then(Value::as_u64)?;
    let heartbeat_at = value.get("heartbeatAt").and_then(Value::as_u64)?;
    (owner_pid > 0 && heartbeat_at > 0).then_some(Snapshot {
        owner_pid,
        heartbeat_at,
    })
}

fn snapshot_matches(snapshot: Snapshot, owner_pid: u64, now_ms: u64) -> bool {
    snapshot.owner_pid == owner_pid
        && snapshot.heartbeat_at.abs_diff(now_ms) <= HEARTBEAT_MAX_AGE_MS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_schema_owner_and_freshness() {
        let good = br#"{"schema":1,"ownerPid":42,"heartbeatAt":10000}"#;
        let snapshot = parse_snapshot(good).expect("valid snapshot");
        assert!(snapshot_matches(snapshot, 42, 12000));
        assert!(!snapshot_matches(snapshot, 43, 12000));
        assert!(!snapshot_matches(snapshot, 42, 16000));
        assert!(parse_snapshot(br#"{"schema":2,"ownerPid":42,"heartbeatAt":10000}"#).is_none());
        assert!(parse_snapshot(br#"{"schema":1,"ownerPid":0,"heartbeatAt":10000}"#).is_none());
        assert!(parse_snapshot(b"not json").is_none());
    }
}
