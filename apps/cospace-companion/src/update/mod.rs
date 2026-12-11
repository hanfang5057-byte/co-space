//! Trusted metadata for explicit Companion updates.
//!
//! A release manifest is interpreted only after its detached signature is
//! checked against a caller-supplied trust set. No downloading or installation
//! occurs in this module.

mod archive;
mod floor;
#[cfg(any(unix, windows))]
mod helper;
mod lease;
mod manifest;
mod plan;
mod service;
mod source;
mod stage;
mod state;
#[cfg(any(unix, windows))]
mod switch;
mod trust;

pub use archive::extract_binary;
pub use floor::{read_release_floor, save_release_floor, AcceptedRelease};
#[cfg(windows)]
pub use helper::run_recovery_helper;
#[cfg(any(unix, windows))]
pub use helper::{recover_before_host, run_update_helper};
pub use lease::{
    acquire_process, begin_update, ProcessKind, ProcessLease, UpdateLease, UpdateOperation,
};
pub use manifest::{verify_manifest, ReleaseFloor, TrustedKey, VerifiedAsset, VerifiedRelease};
pub use plan::validate_update_plan;
pub use service::{UpdateCheck, UpdateService};
pub use source::{
    check_and_record_release, check_release, download_archive, FixedHttpsSource, UpdateSource,
};
pub use stage::{stage_release, validate_staged_release, StagedRelease};
pub use state::{read_update_state, write_update_state, UpdatePhase, UpdateState};
#[cfg(any(unix, windows))]
pub use switch::{
    confirm_switch, recover_switch, switch_entry, verify_pending_switch, RecoveryStatus,
};
pub use trust::configured_update_key;
