//! Filesystem locations owned by the Companion.
//!
//! Every path is per-user: the Companion never asks for administrator rights and
//! never scans a browser profile. The bridge socket directory is private to the
//! current user (0700 on Unix, a named pipe on Windows).
#![deny(missing_docs)]

use std::path::{Path, PathBuf};

/// Bridge directory name under the user's home.
const BRIDGE_DIRECTORY: &str = ".cospace-browser-bridge";
/// Stable companion installation directory under the user's home.
const INSTALL_DIRECTORY: &str = ".cospace-companion";

/// Resolve the user's home directory from the environment.
///
/// Beta builds run under a real user session on every supported platform, so
/// reading the environment is enough; `None` means the caller must report a
/// configuration failure instead of guessing a path.
pub fn home_directory() -> Option<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    } else {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

/// Local data root for installed companion versions.
pub fn install_root() -> Option<PathBuf> {
    if cfg!(windows) {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| home_directory().map(|home| home.join("AppData/Local")))?;
        Some(base.join("CoSpace/companion"))
    } else if cfg!(target_os = "linux") {
        let base = std::env::var_os("XDG_DATA_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| home_directory().map(|home| home.join(".local/share")))?;
        Some(base.join("cospace-companion"))
    } else {
        Some(home_directory()?.join(INSTALL_DIRECTORY))
    }
}

/// Sanitise the requested profile name exactly like the extension does.
pub fn profile_name() -> String {
    let requested = std::env::var("COSPACE_BROWSER_PROFILE").unwrap_or_default();
    let profile: String = requested
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
                character
            } else {
                '_'
            }
        })
        .collect();
    if profile.is_empty() {
        "default".to_string()
    } else {
        profile
    }
}

/// Private directory holding the bridge socket for one profile.
pub fn bridge_directory(profile: &str) -> Option<PathBuf> {
    Some(home_directory()?.join(BRIDGE_DIRECTORY).join(profile))
}

/// Shared update coordination directory, independent of browser profile.
///
/// It holds the single `operation.lock`; updating needs no per-process leases
/// because the stable entry is a symlink and running binaries are never
/// replaced in place.
pub fn update_lock_directory() -> Option<PathBuf> {
    Some(
        home_directory()?
            .join(BRIDGE_DIRECTORY)
            .join("update-locks"),
    )
}

/// Unix socket path for one profile.
#[cfg(unix)]
pub fn bridge_socket_path(profile: &str) -> Option<PathBuf> {
    Some(bridge_directory(profile)?.join("bridge.sock"))
}

/// Named pipe name for one profile (without the `\\.\pipe\` prefix so it can be
/// used as an interprocess namespaced name).
pub fn bridge_pipe_name(profile: &str) -> String {
    format!("cospace-browser-{profile}")
}

/// Display form of the bridge endpoint, used by `doctor` and error messages.
pub fn bridge_endpoint(profile: &str) -> String {
    #[cfg(windows)]
    {
        format!(r"\\.\pipe\{}", bridge_pipe_name(profile))
    }
    #[cfg(unix)]
    {
        bridge_socket_path(profile)
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "<unknown home>".to_string())
    }
}

/// Create a directory with owner-only permissions when possible.
///
/// # Errors
///
/// Returns the underlying I/O error when the directory cannot be created.
pub fn create_private_directory(directory: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(directory)
    }
    #[cfg(windows)]
    {
        std::fs::create_dir_all(directory)
    }
}

/// Restrict a Unix socket file or directory to the current user.
///
/// # Errors
///
/// Returns the underlying I/O error when the permissions cannot be changed. On
/// Windows this is a no-op that always succeeds.
pub fn restrict_to_owner(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
    }
    #[cfg(windows)]
    {
        let _ = path;
        Ok(())
    }
}
