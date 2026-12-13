//! Platform-specific bridge socket and origin handling.
//!
//! Unix uses a filesystem socket and Windows a named pipe; both are cleaned up
//! when the host exits. Origin parsing stays here so every entry point applies
//! the same extension-id rule.

use std::sync::{Arc, Mutex};

use interprocess::local_socket::prelude::*;
use interprocess::local_socket::ListenerOptions;
use serde_json::json;

use crate::paths;

use super::write_native;

pub(super) fn report_bridge_in_use() {
    let output = Arc::new(Mutex::new(std::io::stdout()));
    write_native(
        &output,
        &json!({ "kind": "lifecycle", "event": "bridge-in-use" }),
    );
}

#[cfg(windows)]
pub(super) fn pipe_is_live(profile: &str) -> bool {
    use interprocess::local_socket::{ConnectOptions, GenericNamespaced};
    use interprocess::ConnectWaitMode;
    use std::time::Duration;
    let name = paths::bridge_pipe_name(profile);
    let Ok(name) = name.to_ns_name::<GenericNamespaced>() else {
        return false;
    };
    ConnectOptions::new()
        .name(name)
        .wait_mode(ConnectWaitMode::Timeout(Duration::from_millis(250)))
        .connect_sync()
        .is_ok()
}

pub(super) fn cleanup(profile: &str) {
    #[cfg(unix)]
    if let Some(path) = paths::bridge_socket_path(profile) {
        let _ = std::fs::remove_file(path);
    }
    #[cfg(windows)]
    {
        let _ = profile;
    }
}

pub(super) fn valid_origin(origin: &str) -> bool {
    let Some(rest) = origin.strip_prefix("chrome-extension://") else {
        return false;
    };
    let Some(id) = rest.strip_suffix('/') else {
        return false;
    };
    id.len() == 32 && id.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
}

#[cfg(unix)]
pub(super) fn create_listener(
    profile: &str,
) -> std::io::Result<interprocess::local_socket::Listener> {
    use interprocess::local_socket::GenericFilePath;
    let path = paths::bridge_socket_path(profile)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no home"))?;
    let name = path.as_path().to_fs_name::<GenericFilePath>()?;
    ListenerOptions::new().name(name).create_sync()
}

#[cfg(windows)]
pub(super) fn create_listener(
    profile: &str,
) -> std::io::Result<interprocess::local_socket::Listener> {
    use interprocess::local_socket::GenericNamespaced;
    let name = paths::bridge_pipe_name(profile).to_ns_name::<GenericNamespaced>()?;
    ListenerOptions::new().name(name).create_sync()
}

#[cfg(unix)]
pub(super) fn socket_is_live(path: &std::path::Path) -> bool {
    use interprocess::local_socket::{ConnectOptions, GenericFilePath};
    use interprocess::ConnectWaitMode;
    use std::time::Duration;
    let Ok(name) = path.to_fs_name::<GenericFilePath>() else {
        return false;
    };
    ConnectOptions::new()
        .name(name)
        .wait_mode(ConnectWaitMode::Timeout(Duration::from_millis(250)))
        .connect_sync()
        .is_ok()
}
