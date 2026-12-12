//! One-line failure diagnostics on stderr.
//!
//! Every failure that a user or a support thread may need to quote carries a
//! stable `SCREAMING_SNAKE_CASE` code. The line stays free of document content,
//! paths, arguments and raw error text: the code is what identifies the
//! failure, the detail is only a short human hint.
//!
//! Format: `CoSpace {code}: {detail}`
#![deny(missing_docs)]

/// Print one diagnostics line for a failed operation.
pub fn fail(code: &str, detail: impl std::fmt::Display) {
    eprintln!("CoSpace {code}: {detail}");
}

/// Print one diagnostics line without a failure code (progress or advice).
pub fn note(detail: impl std::fmt::Display) {
    eprintln!("CoSpace: {detail}");
}
