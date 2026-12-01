//! The shared CoSpace review core used by Desktop and DSH.
//!
//! This crate owns review semantics, SQLite persistence and schema upgrades.
//! DSH reaches it through the Node-API binding; Desktop links it directly.

pub mod collaboration;
pub mod error;
pub mod text;

pub mod review;

pub mod comments;

pub mod comment_anchor;

mod transaction;

pub mod storage;

pub mod json;

pub mod service;
