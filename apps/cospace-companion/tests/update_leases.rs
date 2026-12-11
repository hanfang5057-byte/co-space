//! Cross-process update coordination tests.

use std::io::Write;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use cospace_companion::update::{acquire_process, begin_update, ProcessKind};

#[test]
fn updater_blocks_new_processes_and_drains_running_mcp() {
    let root = std::env::temp_dir().join(format!("cospace-update-lease-{}", std::process::id()));
    std::fs::create_dir_all(&root).expect("create test home");
    let locks = root.join(".cospace-browser-bridge/update-locks");
    let mut child = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .arg("mcp")
        .env("HOME", &root)
        .env("USERPROFILE", &root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start MCP process");
    let mut input = child.stdin.take().expect("child stdin");
    input
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n")
        .expect("send ping");
    use std::io::BufRead;
    let mut output = std::io::BufReader::new(child.stdout.take().expect("child stdout"));
    let mut line = String::new();
    output.read_line(&mut line).expect("receive ping");
    assert!(line.contains("result"));
    let operation = begin_update(&locks).expect("start update");
    assert!(begin_update(&locks).is_err());
    assert!(acquire_process(&locks, ProcessKind::Host).is_ok());
    let mut update = operation.drain().expect("close startup gate");
    assert!(acquire_process(&locks, ProcessKind::Host).is_err());
    assert!(update.try_acquire_mcp().is_err());
    drop(input);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if child.try_wait().expect("wait for MCP").is_some() {
            break;
        }
        assert!(Instant::now() < deadline, "MCP failed to exit");
        std::thread::sleep(Duration::from_millis(20));
    }
    update.try_acquire_mcp().expect("drain MCP");
    update.try_acquire_host().expect("drain host");
    drop(update);
    assert!(acquire_process(&locks, ProcessKind::Host).is_ok());
    std::fs::remove_dir_all(root).expect("remove test home");
}

#[test]
fn crashed_process_releases_its_role_lease() {
    let root = std::env::temp_dir().join(format!("cospace-update-crash-{}", std::process::id()));
    std::fs::create_dir_all(&root).expect("create test home");
    let locks = root.join(".cospace-browser-bridge/update-locks");
    let mut child = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .arg("mcp")
        .env("HOME", &root)
        .env("USERPROFILE", &root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start MCP process");
    child
        .stdin
        .as_mut()
        .expect("child stdin")
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n")
        .expect("send ping");
    use std::io::BufRead;
    let mut output = std::io::BufReader::new(child.stdout.take().expect("child stdout"));
    let mut line = String::new();
    output.read_line(&mut line).expect("receive ping");
    assert!(line.contains("result"));
    let mut update = begin_update(&locks)
        .expect("start update")
        .drain()
        .expect("close startup gate");
    assert!(update.try_acquire_mcp().is_err());
    child.kill().expect("terminate MCP");
    child.wait().expect("reap MCP");
    update
        .try_acquire_mcp()
        .expect("crashed process releases lease");
    drop(update);
    std::fs::remove_dir_all(root).expect("remove test home");
}
