//! MCP-to-extension transport client.
//!
//! One JSON object per line travels over a per-user local socket. The host
//! process (spawned by the browser) owns the socket and relays each request to
//! the extension over Native Messaging. This module implements only the client
//! half; it never speaks to a browser directly.
#![deny(missing_docs)]

use std::io::{BufReader, Write};
use std::sync::mpsc;
use std::time::Duration;

use serde_json::{json, Value};

use interprocess::local_socket::traits::Stream as _;

use crate::error::{extension_offline, ReviewError};
use crate::framing::{read_line_bounded, LineError, MAX_RESPONSE_LINE_BYTES};
use crate::ids::{create_id, is_bridge_request_id};
use crate::json::as_object;
use crate::paths;

/// How long one tool call may wait for the browser.
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(15);
/// How long opening the local socket may take.
#[cfg(unix)]
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Client for the browser bridge of the current profile.
#[derive(Debug, Clone)]
pub struct Bridge {
    profile: String,
}

/// Result of a bounded bridge probe that preserves why the probe failed.
///
/// Tool calls only need a [`ReviewError`]. Diagnostics additionally distinguish
/// a missing host from a host that accepted the connection and then stayed
/// silent, from a host that answered with its own error.
#[derive(Debug)]
pub enum BridgeProbe {
    /// The host returned a result.
    Answer(Value),
    /// The host answered with a protocol or request error.
    HostError(ReviewError),
    /// The host could not be reached before the deadline.
    HostOffline,
    /// The host accepted the request but did not answer before the deadline.
    Timeout,
    /// The host answered, but the reply was not a valid bridge response.
    InvalidResponse(ReviewError),
}

#[derive(Debug)]
enum ExchangeFailure {
    HostOffline,
    Timeout,
    Host(ReviewError),
    Invalid(ReviewError),
}

impl Bridge {
    /// Create a client for the profile selected by `COSPACE_BROWSER_PROFILE`.
    pub fn new() -> Self {
        Self {
            profile: paths::profile_name(),
        }
    }

    /// Create a client for an explicit profile (tests and `doctor`).
    pub fn for_profile(profile: impl Into<String>) -> Self {
        Self {
            profile: profile.into(),
        }
    }

    /// Invoke one kernel method on the extension and return its result.
    ///
    /// # Errors
    ///
    /// Returns `EXTENSION_OFFLINE` when the host cannot be reached or does not
    /// answer within the deadline, `RESULT_TOO_LARGE` when the reply exceeds the
    /// bridge limit, `INVALID_RESPONSE` when the reply is not a matching
    /// envelope, and otherwise the extension's own code and message.
    pub fn call(&self, method: &str, args: Value) -> Result<Value, ReviewError> {
        self.call_with_timeout(method, args, RESPONSE_TIMEOUT)
    }

    /// Invoke one kernel method with an explicit deadline.
    ///
    /// `doctor` uses a short deadline: a diagnostic must not hang for as long as
    /// a real tool call is allowed to.
    pub fn call_with_timeout(
        &self,
        method: &str,
        args: Value,
        timeout: Duration,
    ) -> Result<Value, ReviewError> {
        match self.probe(method, args, timeout) {
            BridgeProbe::Answer(value) => Ok(value),
            BridgeProbe::HostError(error) | BridgeProbe::InvalidResponse(error) => Err(error),
            BridgeProbe::HostOffline => Err(extension_offline()),
            BridgeProbe::Timeout => Err(ReviewError::new(
                "EXTENSION_OFFLINE",
                "Browser extension did not respond.",
            )),
        }
    }

    /// Probe one bridge method while preserving the failure classification.
    ///
    /// This is the diagnostic variant of [`Bridge::call_with_timeout`]. The
    /// caller still gets one deadline covering socket setup and the reply.
    pub fn probe(&self, method: &str, args: Value, timeout: Duration) -> BridgeProbe {
        let profile = self.profile.clone();
        let method = method.to_string();
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = sender.send(exchange(&profile, &method, args, timeout));
        });
        match receiver.recv_timeout(timeout) {
            Ok(Ok(value)) => BridgeProbe::Answer(value),
            Ok(Err(ExchangeFailure::HostOffline)) => BridgeProbe::HostOffline,
            Ok(Err(ExchangeFailure::Timeout)) => BridgeProbe::Timeout,
            Ok(Err(ExchangeFailure::Host(error))) => BridgeProbe::HostError(error),
            Ok(Err(ExchangeFailure::Invalid(error))) => BridgeProbe::InvalidResponse(error),
            Err(_) => BridgeProbe::Timeout,
        }
    }
}

impl Default for Bridge {
    fn default() -> Self {
        Self::new()
    }
}

fn exchange(
    profile: &str,
    method: &str,
    args: Value,
    timeout: Duration,
) -> Result<Value, ExchangeFailure> {
    let id = create_id();
    if !is_bridge_request_id(&id) {
        return Err(ExchangeFailure::Invalid(ReviewError::new(
            "INVALID_INPUT",
            "Invalid bridge request ID.",
        )));
    }
    let mut stream = connect(profile).map_err(|_| ExchangeFailure::HostOffline)?;
    // Stop a peer that accepts the connection and then goes silent. The caller's
    // `recv_timeout` remains the guarantee for transports without this support.
    let _ = stream.set_recv_timeout(Some(timeout));
    let request = json!({ "id": id, "method": method, "args": args });
    let mut line = crate::json::compact(&request);
    line.push('\n');
    stream
        .write_all(line.as_bytes())
        .map_err(|_| ExchangeFailure::HostOffline)?;
    stream.flush().map_err(|_| ExchangeFailure::HostOffline)?;

    let mut reader = BufReader::new(stream);
    // Bound the read itself: the old code read the whole line before deciding it
    // was too large. A stalled peer is a timeout for diagnostics, and still maps
    // to `EXTENSION_OFFLINE` for tool calls, not to a bad reply.
    let buffer = match read_line_bounded(&mut reader, MAX_RESPONSE_LINE_BYTES) {
        Ok(Some(buffer)) => buffer,
        Ok(None) => return Err(ExchangeFailure::HostOffline),
        Err(LineError::TooLong) => {
            return Err(ExchangeFailure::Invalid(ReviewError::new(
                "RESULT_TOO_LARGE",
                "Browser bridge response is too large.",
            )))
        }
        Err(LineError::Malformed) => {
            return Err(ExchangeFailure::Invalid(ReviewError::new(
                "INVALID_RESPONSE",
                "Invalid bridge response",
            )))
        }
        Err(error) if error.is_timeout() => return Err(ExchangeFailure::Timeout),
        Err(_) => {
            return Err(ExchangeFailure::Invalid(ReviewError::new(
                "INVALID_RESPONSE",
                "Invalid bridge response",
            )))
        }
    };
    let parsed: Value = serde_json::from_str(buffer.trim_end()).map_err(|_| {
        ExchangeFailure::Invalid(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid bridge response",
        ))
    })?;
    let envelope = as_object(&parsed).ok_or_else(|| {
        ExchangeFailure::Invalid(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid bridge response",
        ))
    })?;
    match envelope.get("id") {
        Some(Value::String(reply_id)) if *reply_id == id => {}
        _ => {
            return Err(ExchangeFailure::Invalid(ReviewError::new(
                "INVALID_RESPONSE",
                "Invalid bridge response",
            )))
        }
    }
    if let Some(error) = envelope.get("error") {
        let error = as_object(error).ok_or_else(|| {
            ExchangeFailure::Invalid(ReviewError::new("INVALID_RESPONSE", "Invalid bridge error"))
        })?;
        let code = error.get("code").and_then(Value::as_str);
        let message = error.get("message").and_then(Value::as_str);
        if code.is_none() || message.is_none() {
            return Err(ExchangeFailure::Invalid(ReviewError::new(
                "INVALID_RESPONSE",
                "Invalid bridge error",
            )));
        }
        return Err(ExchangeFailure::Host(ReviewError::from_bridge(
            code, message,
        )));
    }
    match envelope.get("result") {
        Some(result) => Ok(result.clone()),
        None => Err(ExchangeFailure::Invalid(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid bridge response",
        ))),
    }
}

#[cfg(unix)]
fn connect(profile: &str) -> std::io::Result<interprocess::local_socket::Stream> {
    use interprocess::local_socket::{prelude::*, ConnectOptions, GenericFilePath};
    use interprocess::ConnectWaitMode;
    let path = paths::bridge_socket_path(profile)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no home directory"))?;
    let name = path.as_path().to_fs_name::<GenericFilePath>()?;
    ConnectOptions::new()
        .name(name)
        .wait_mode(ConnectWaitMode::Timeout(CONNECT_TIMEOUT))
        .connect_sync()
}

#[cfg(windows)]
fn connect(profile: &str) -> std::io::Result<interprocess::local_socket::Stream> {
    use interprocess::local_socket::{prelude::*, ConnectOptions, GenericNamespaced};
    let name = paths::bridge_pipe_name(profile).to_ns_name::<GenericNamespaced>()?;
    ConnectOptions::new().name(name).connect_sync()
}

/// Pack positional kernel arguments into the versioned bridge envelope.
///
/// # Errors
///
/// Returns `INVALID_INPUT` when more than four positional arguments are supplied,
/// because the envelope has no slot for them.
pub fn pack_kernel_arguments(arguments: &[Value]) -> Result<Value, ReviewError> {
    if arguments.len() > crate::mcp_contract_generated::KERNEL_BRIDGE_MAX_ARGUMENTS {
        return Err(
            ReviewError::new("INVALID_INPUT", "Invalid kernel bridge arguments").in_domain("edge"),
        );
    }
    Ok(json!({
        "kernelBridgeVersion": crate::mcp_contract_generated::KERNEL_BRIDGE_VERSION,
        "kernelArguments": arguments,
    }))
}
