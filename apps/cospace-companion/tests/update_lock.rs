//! The update operation lock admits exactly one local updater at a time.

use cospace_companion::update::begin_update;

#[test]
fn only_one_operation_may_own_the_update() {
    let root = std::env::temp_dir().join(format!("cospace-update-lock-{}", std::process::id()));
    let locks = root.join(".cospace-browser-bridge/update-locks");
    let operation = begin_update(&locks).expect("first operation owns the update");
    assert!(
        begin_update(&locks).is_err(),
        "a second operation must not start while one is running"
    );
    drop(operation);
    begin_update(&locks).expect("dropping the operation releases the lock");
    std::fs::remove_dir_all(root).expect("remove test home");
}

#[test]
fn releasing_the_lock_allows_a_retry() {
    let root = std::env::temp_dir().join(format!("cospace-update-retry-{}", std::process::id()));
    let locks = root.join("locks");
    for _ in 0..2 {
        let operation = begin_update(&locks).expect("every retry may acquire the lock");
        drop(operation);
    }
    std::fs::remove_dir_all(root).expect("remove test home");
}
