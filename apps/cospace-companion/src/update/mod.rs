//! Signed, user-triggered Companion updates.
//!
//! A release manifest is interpreted only after its detached signature is
//! checked against the trust anchor compiled into this binary. Checking is
//! background and read-only; downloading, staging and switching require an
//! explicit user action. Nothing here touches Agent configuration, skills or
//! browser data.
//!
//! Staging writes a new immutable version directory and never touches the
//! active entry. Applying the staged version is a single atomic symlink rename
//! [`switch::flip_entry`], which is why no process has to be drained or killed
//! first, and why recovery only needs to compare the persisted status with the
//! link on the next start.

mod archive;
mod floor;
mod lock;
mod manifest;
mod plan;
mod service;
mod source;
mod stage;
mod state;
#[cfg(unix)]
mod switch;
mod trust;

pub use archive::extract_binary;
pub use floor::{read_release_floor, save_release_floor, AcceptedRelease};
pub use lock::{begin_update, UpdateOperation};
pub use manifest::{verify_manifest, ReleaseFloor, TrustedKey, VerifiedAsset, VerifiedRelease};
pub use plan::validate_update_plan;
pub use service::{UpdateCheck, UpdateService};
pub use source::{
    check_and_record_release, check_release, download_archive, FixedHttpsSource, UpdateSource,
};
pub use stage::{stage_release, validate_staged_release, StagedRelease};
pub use state::{read_update_state, write_update_state, UpdatePhase, UpdateState};
#[cfg(unix)]
pub use switch::{confirm_switch, entry_matches, entry_version, flip_entry, reconcile_startup};
pub use trust::configured_update_key;
