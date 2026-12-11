//! Persistence and untrusted-input checks for update status.

use cospace_companion::update::{read_update_state, write_update_state, UpdatePhase, UpdateState};

#[test]
fn persists_status_and_rejects_corrupt_or_unbounded_input() {
    let root = std::env::temp_dir().join(format!("cospace-update-state-{}", std::process::id()));
    std::fs::create_dir_all(&root).expect("create test directory");
    assert_eq!(read_update_state(&root).expect("missing state"), None);
    let mut state = UpdateState {
        schema_version: 1,
        operation_id: "AbCdEf0123456789".into(),
        version: "1.2.3".into(),
        previous_version: Some("1.2.2".into()),
        phase: UpdatePhase::Downloading,
        downloaded_bytes: Some(2),
        total_bytes: Some(10),
        error_code: None,
    };
    write_update_state(&root, &state).expect("write state");
    assert_eq!(
        read_update_state(&root).expect("read state"),
        Some(state.clone())
    );
    state.downloaded_bytes = Some(11);
    assert!(write_update_state(&root, &state).is_err());
    assert_eq!(
        read_update_state(&root)
            .expect("previous state retained")
            .expect("state exists")
            .downloaded_bytes,
        Some(2)
    );
    std::fs::write(root.join("update-state.json"), vec![b' '; 256 * 1024 + 1])
        .expect("write corrupt state");
    assert!(read_update_state(&root).is_err());
    std::fs::remove_dir_all(root).expect("remove test directory");
}
