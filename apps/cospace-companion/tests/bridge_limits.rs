//! Channel limits of the browser bridge client.
//!
//! A reply above the documented ceiling must be rejected without buffering it,
//! and a peer that accepts the connection and then goes silent must be reported
//! as offline rather than blocking the caller.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Write};
use std::time::Duration;

use cospace_companion::bridge::Bridge;
use cospace_companion::framing::MAX_RESPONSE_LINE_BYTES;
use interprocess::local_socket::{prelude::*, GenericFilePath, ListenerOptions};
use interprocess::TryClone;
use serde_json::json;

#[test]
fn oversized_and_stalled_bridge_replies_are_reported_distinctly() {
    let home = std::env::temp_dir().join(format!("cospace-bridge-{}", std::process::id()));
    // macOS rejects Unix socket paths over 104 bytes; keep the root short.
    let home = if cfg!(unix) {
        std::path::PathBuf::from("/tmp").join(format!("cospace-bridge-{}", std::process::id()))
    } else {
        home
    };
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).expect("temporary home");
    std::env::set_var("HOME", &home);

    let profile = format!("bridgetest{}", std::process::id());
    let path = cospace_companion::paths::bridge_socket_path(&profile).expect("socket path");
    std::fs::create_dir_all(path.parent().expect("socket directory")).expect("socket directory");
    let name = path.to_fs_name::<GenericFilePath>().expect("socket name");
    let listener = ListenerOptions::new()
        .name(name)
        .create_sync()
        .expect("fake bridge");

    let server = std::thread::spawn(move || {
        for (index, connection) in listener.incoming().take(2).enumerate() {
            let Ok(mut connection) = connection else {
                break;
            };
            let mut reader = BufReader::new(connection.try_clone().expect("clone"));
            let mut request = String::new();
            let _ = reader.read_line(&mut request);
            if index == 0 {
                let mut oversized = "x".repeat(MAX_RESPONSE_LINE_BYTES + 1);
                oversized.push('\n');
                let _ = connection.write_all(oversized.as_bytes());
            } else {
                // Accept the request, then stall past the caller's deadline.
                std::thread::sleep(Duration::from_millis(800));
            }
        }
    });

    let bridge = Bridge::for_profile(&profile);
    let oversized = bridge
        .call_with_timeout("probe", json!({}), Duration::from_secs(5))
        .expect_err("an oversized reply must be rejected");
    assert_eq!(oversized.code, "RESULT_TOO_LARGE");
    let stalled = bridge
        .call_with_timeout("probe", json!({}), Duration::from_millis(200))
        .expect_err("a stalled peer must not block the caller");
    assert_eq!(stalled.code, "EXTENSION_OFFLINE");
    server.join().expect("fake bridge thread");
    let _ = std::fs::remove_dir_all(&home);
}
