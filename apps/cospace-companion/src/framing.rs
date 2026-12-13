//! Bounded line framing shared by every channel of the companion.
//!
//! Three transports speak newline-delimited JSON: MCP over stdio, the host's
//! local socket, and the bridge client. Each used to read a whole line first and
//! check its size afterwards, so a peer could make the process allocate an
//! arbitrary buffer before any validation ran. `read_line_bounded` checks the
//! limit while reading and refuses to keep going once it is crossed.
//!
//! A refused line cannot be resynchronised, so callers must close that
//! connection after reporting the error.

use std::io::{BufRead, ErrorKind, Read};

/// Largest MCP request line accepted from an Agent.
///
/// The bridge message limit is 900 KiB after re-encoding, so this leaves room
/// for JSON escaping in the original line without allowing unbounded input.
pub const MAX_MCP_LINE_BYTES: usize = 2 * 1024 * 1024;

/// Largest request line accepted from a local bridge client.
pub const MAX_CLIENT_LINE_BYTES: usize = 1024 * 1024 + 64 * 1024;

/// Largest response line accepted by the bridge client.
pub const MAX_RESPONSE_LINE_BYTES: usize = 1024 * 1024 + 8 * 1024;

/// Largest number of browser requests one host keeps in flight.
pub const MAX_PENDING_REPLIES: usize = 64;

/// Largest number of local bridge clients one host serves at once.
pub const MAX_BRIDGE_CLIENTS: usize = 64;

/// How long the host waits for the browser before failing the request.
pub const BROWSER_REPLY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// Read timeout for one local client connection.
pub const CLIENT_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// Write timeout for one local client connection.
pub const CLIENT_WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Why a bounded line could not be read.
pub enum LineError {
    /// The line exceeded the channel's limit; the stream is now out of sync.
    TooLong,
    /// The line was not valid UTF-8.
    Malformed,
    /// The transport failed.
    Io(std::io::Error),
}

impl From<std::io::Error> for LineError {
    fn from(error: std::io::Error) -> Self {
        LineError::Io(error)
    }
}

impl LineError {
    /// True when the transport stalled rather than broke.
    pub fn is_timeout(&self) -> bool {
        matches!(self, LineError::Io(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut))
    }
}

/// Read one newline-terminated line, refusing anything longer than `limit`.
///
/// Returns `Ok(None)` at end of stream. The returned text keeps its trailing
/// newline; callers already trim before parsing.
pub fn read_line_bounded<R: BufRead>(
    reader: &mut R,
    limit: usize,
) -> Result<Option<String>, LineError> {
    let mut buffer = Vec::new();
    let read = (&mut *reader)
        .take(limit as u64 + 1)
        .read_until(b'\n', &mut buffer)?;
    if read == 0 {
        return Ok(None);
    }
    if buffer.len() > limit {
        return Err(LineError::TooLong);
    }
    String::from_utf8(buffer)
        .map(Some)
        .map_err(|_| LineError::Malformed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn reads_a_line_that_fits() {
        let mut reader = Cursor::new(b"{\"a\":1}\n{\"b\":2}\n".to_vec());
        assert_eq!(
            read_line_bounded(&mut reader, 64).ok().flatten().as_deref(),
            Some("{\"a\":1}\n")
        );
        assert_eq!(
            read_line_bounded(&mut reader, 64).ok().flatten().as_deref(),
            Some("{\"b\":2}\n")
        );
    }

    #[test]
    fn reports_end_of_stream() {
        let mut reader = Cursor::new(Vec::new());
        assert!(matches!(read_line_bounded(&mut reader, 8), Ok(None)));
    }

    #[test]
    fn refuses_a_line_one_byte_over_the_limit() {
        let mut reader = Cursor::new(vec![b'a'; 9]);
        assert!(matches!(
            read_line_bounded(&mut reader, 8),
            Err(LineError::TooLong)
        ));
        let mut reader = Cursor::new(vec![b'a'; 8]);
        assert!(matches!(read_line_bounded(&mut reader, 8), Ok(Some(_))));
    }

    #[test]
    fn refuses_invalid_utf8() {
        let mut reader = Cursor::new(vec![0xff, 0xfe, b'\n']);
        assert!(matches!(
            read_line_bounded(&mut reader, 32),
            Err(LineError::Malformed)
        ));
    }

    #[test]
    fn a_timed_out_read_is_reported_as_a_timeout() {
        let error = LineError::Io(std::io::Error::new(ErrorKind::WouldBlock, "stalled"));
        assert!(error.is_timeout());
        let error = LineError::Io(std::io::Error::new(ErrorKind::BrokenPipe, "closed"));
        assert!(!error.is_timeout());
    }
}
