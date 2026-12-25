//! One-time upgrade of the preview port record written before Host locators.
//!
//! The Host runs this before the preview service reads its address. The
//! preview code after the upgrade only understands the current record.

use std::path::Path;

use serde::Deserialize;

use crate::preview::{new_locator, port_record_path, read_port_record, write_port_record};

const LEGACY_PORT_RECORD_SCHEMA: u32 = 1;
const PORT_RECORD_LIMIT: u64 = 256;

#[derive(Deserialize)]
struct LegacyPortRecord {
    schema: u32,
    port: u16,
}

/// Keep the saved port of a pre-locator record and assign the first locator.
///
/// A missing, current, malformed, or unwritable record is left for the normal
/// preview startup path, which creates a fresh record.
pub(crate) fn upgrade_legacy_port_record(bridge_directory: &Path, debug_host: bool) {
    let path = port_record_path(bridge_directory, debug_host);
    if read_port_record(&path).is_some() {
        return;
    }
    let Ok(metadata) = std::fs::symlink_metadata(&path) else {
        return;
    };
    if !metadata.file_type().is_file() || metadata.len() > PORT_RECORD_LIMIT {
        return;
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return;
    };
    let Ok(legacy) = serde_json::from_slice::<LegacyPortRecord>(&bytes) else {
        return;
    };
    if legacy.schema != LEGACY_PORT_RECORD_SCHEMA || legacy.port == 0 {
        return;
    }
    let Some(locator) = new_locator() else {
        return;
    };
    let _ = write_port_record(&path, legacy.port, &locator);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temporary_directory(name: &str) -> std::path::PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "cospace-preview-upgrade-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(&directory).expect("create upgrade test directory");
        directory
    }

    #[test]
    fn legacy_record_keeps_its_port_and_gains_one_locator() {
        let directory = temporary_directory("legacy");
        let path = port_record_path(&directory, false);
        std::fs::write(&path, br#"{"schema":1,"port":43127}"#).expect("write legacy record");
        upgrade_legacy_port_record(&directory, false);
        let record = read_port_record(&path).expect("upgraded record");
        assert_eq!(record.port, 43127);
        assert_eq!(record.locator.len(), 32);
        let locator = record.locator;
        upgrade_legacy_port_record(&directory, false);
        let again = read_port_record(&path).expect("upgraded record after second run");
        assert_eq!(again.locator, locator);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn current_record_is_untouched_by_the_upgrade() {
        let directory = temporary_directory("current");
        let path = port_record_path(&directory, true);
        let locator = "E".repeat(32);
        write_port_record(&path, 43128, &locator).expect("write current record");
        upgrade_legacy_port_record(&directory, true);
        let record = read_port_record(&path).expect("current record");
        assert_eq!(record.port, 43128);
        assert_eq!(record.locator, locator);
    }

    #[test]
    fn bad_legacy_record_is_ignored() {
        let directory = temporary_directory("invalid");
        let path = port_record_path(&directory, false);
        std::fs::write(&path, br#"{"schema":1,"port":0}"#).expect("write invalid legacy");
        upgrade_legacy_port_record(&directory, false);
        assert_eq!(read_port_record(&path), None);
        let _ = std::fs::remove_dir_all(&directory);
    }
}
