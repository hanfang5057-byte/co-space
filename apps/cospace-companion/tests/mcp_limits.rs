//! Channel limits of the MCP stdio server.
//!
//! A line above the documented ceiling must be refused without being buffered in
//! full, and the session must end: the stream cannot be resynchronised after a
//! refused line.
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use cospace_companion::framing::MAX_MCP_LINE_BYTES;

#[test]
fn an_oversized_mcp_line_is_refused_and_the_session_ends() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn the MCP server");
    {
        let mut stdin = child.stdin.take().expect("stdin");
        // The server stops reading after the limit, so this write ends with a
        // broken pipe once it exits; that is expected.
        let _ = stdin.write_all(&vec![b'a'; MAX_MCP_LINE_BYTES + 1]);
        let _ = stdin.flush();
    }
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let mut line = String::new();
    stdout.read_line(&mut line).expect("refusal line");
    let reply: serde_json::Value = serde_json::from_str(line.trim_end()).expect("refusal JSON");
    assert_eq!(
        reply["error"]["message"], "Request line exceeds the MCP limit",
        "{reply}"
    );
    assert_eq!(child.wait().expect("wait").code(), Some(2));
}
