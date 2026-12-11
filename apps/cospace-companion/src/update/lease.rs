//! Cross-process leases coordinating Companion startup and replacement.
//!
//! The operation lock serializes updaters. The startup gate prevents new
//! processes from obtaining a role lease while an update drains existing ones.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use fs2::FileExt;

use crate::paths;

/// The long-lived role of a Companion process.
#[derive(Clone, Copy)]
pub enum ProcessKind {
    /// Browser Native Messaging Host.
    Host,
    /// Agent-facing MCP server.
    Mcp,
}

/// Holds a shared role lock for the lifetime of a running process.
pub struct ProcessLease {
    _role: File,
}

/// Holds the exclusive update and startup locks while processes drain.
pub struct UpdateLease {
    host: Option<File>,
    mcp: Option<File>,
    _gate: File,
    _operation: File,
    directory: PathBuf,
}

/// Serializes update operations without blocking normal process startup.
pub struct UpdateOperation {
    operation: File,
    directory: PathBuf,
}

fn open_lock(directory: &Path, name: &str) -> io::Result<File> {
    paths::create_private_directory(directory)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(directory.join(name))
}

/// Acquire a process role without waiting if an update is draining processes.
///
/// # Errors
/// Returns an I/O error if a lock cannot be opened or is held exclusively.
pub fn acquire_process(directory: &Path, kind: ProcessKind) -> io::Result<ProcessLease> {
    let gate = open_lock(directory, "startup.lock")?;
    FileExt::try_lock_shared(&gate)?;
    let role = open_lock(
        directory,
        match kind {
            ProcessKind::Host => "host.lock",
            ProcessKind::Mcp => "mcp.lock",
        },
    )?;
    FileExt::try_lock_shared(&role)?;
    drop(gate);
    Ok(ProcessLease { _role: role })
}

/// Serialize an update without blocking normal processes during staging.
///
/// # Errors
/// Returns an I/O error if another update owns a required lock.
pub fn begin_update(directory: &Path) -> io::Result<UpdateOperation> {
    let operation = open_lock(directory, "operation.lock")?;
    FileExt::try_lock_exclusive(&operation)?;
    Ok(UpdateOperation {
        operation,
        directory: directory.to_path_buf(),
    })
}

impl UpdateOperation {
    /// Close the startup gate after staging, keeping the operation lock.
    ///
    /// # Errors
    /// Returns an I/O error if the gate cannot be locked immediately.
    pub fn drain(self) -> io::Result<UpdateLease> {
        let gate = open_lock(&self.directory, "startup.lock")?;
        FileExt::try_lock_exclusive(&gate)?;
        Ok(UpdateLease {
            _operation: self.operation,
            _gate: gate,
            directory: self.directory,
            mcp: None,
            host: None,
        })
    }
}

impl UpdateLease {
    pub(super) fn fully_drained(&self) -> bool {
        self.mcp.is_some() && self.host.is_some()
    }

    /// Try to drain MCP processes; keep the lock after success.
    ///
    /// # Errors
    /// Returns an I/O error while any MCP process still holds its role lease.
    pub fn try_acquire_mcp(&mut self) -> io::Result<()> {
        if self.mcp.is_none() {
            let file = open_lock(&self.directory, "mcp.lock")?;
            FileExt::try_lock_exclusive(&file)?;
            self.mcp = Some(file);
        }
        Ok(())
    }

    /// Try to drain Host processes; keep the lock after success.
    ///
    /// # Errors
    /// Returns an I/O error while any Host process still holds its role lease.
    pub fn try_acquire_host(&mut self) -> io::Result<()> {
        if self.host.is_none() {
            let file = open_lock(&self.directory, "host.lock")?;
            FileExt::try_lock_exclusive(&file)?;
            self.host = Some(file);
        }
        Ok(())
    }
}
