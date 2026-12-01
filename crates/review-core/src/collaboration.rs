//! Collaboration instructions, operating against the existing v4 schema.
//!
//! The timestamp is supplied by the caller so production can use a clock and
//! conformance tests can compare deterministic results. Each save and its
//! idempotency record are committed together.
use crate::{
    error::{CoreError, Result},
    text::{js_trim, utf16_len},
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::Path, rc::Rc, time::Duration};

const MAX_INSTRUCTIONS: usize = 12_000;

pub struct CollaborationStore {
    db: Rc<Connection>,
}

impl CollaborationStore {
    /// Open an existing database only. Schema migration is not implemented yet.
    pub fn open_existing(path: &Path) -> Result<Self> {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL")?;
        let layout: i64 = db.query_row(
            "SELECT version FROM cospace_data_layout WHERE id=1",
            [],
            |row| row.get(0),
        )?;
        if layout != 4 {
            return Err(CoreError::without_details(
                "DATA_LAYOUT_MISMATCH",
                "Unsupported data layout",
            ));
        }
        Ok(Self { db: Rc::new(db) })
    }

    pub(crate) fn shared(db: Rc<Connection>) -> Self {
        Self { db }
    }

    pub fn read_instructions(&self, doc_id: &str) -> Result<Value> {
        let read = |scope: &str| -> Result<Value> {
            Ok(self.db.query_row("SELECT content,version,updated_at FROM collaboration_instructions WHERE scope=?", [scope], |row| {
                Ok(json!({"content":row.get::<_, String>(0)?, "version":row.get::<_, i64>(1)?, "updatedAt":row.get::<_, String>(2)?}))
            }).optional()?.unwrap_or(Value::Null))
        };
        Ok(json!({ "global":read("global")?, "document":read(&format!("doc:{doc_id}"))? }))
    }

    pub fn save_instructions(&self, input: &Value, updated_at: &str) -> Result<Value> {
        let scope = match input.get("scope") {
            None => "global",
            Some(value) => value.as_str().unwrap_or(""),
        };
        let doc_id = input.get("docId").and_then(Value::as_str);
        if !matches!(scope, "global" | "document")
            || (scope == "document" && doc_id.is_none_or(str::is_empty))
        {
            return Err(CoreError::without_details(
                "INVALID_INPUT",
                "Invalid instruction scope",
            ));
        }
        let content = input
            .get("content")
            .and_then(Value::as_str)
            .filter(|value| utf16_len(value) <= MAX_INSTRUCTIONS)
            .ok_or_else(|| {
                CoreError::without_details(
                    "INVALID_INPUT",
                    "Instructions must be text under 12000 characters",
                )
            })?;
        let base_version = input
            .get("baseVersion")
            .and_then(Value::as_i64)
            .filter(|version| *version >= 0)
            .ok_or_else(|| CoreError::without_details("INVALID_INPUT", "Instruction version required"))?;
        let operation_id = input
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| CoreError::without_details("INVALID_INPUT", "Operation ID required"))?;
        let key = if scope == "global" {
            "global".to_string()
        } else {
            format!("doc:{}", doc_id.unwrap())
        };
        // Ordering matches JSON.stringify({ key, content, baseVersion }).
        let payload = json!({"key":key, "content":content, "baseVersion":base_version});
        let fingerprint = format!("{:x}", Sha256::digest(serde_json::to_vec(&payload)?));
        let tx = crate::transaction::ScopedTransaction::begin(&self.db)?;
        let previous: Option<(String, String)> = tx
            .query_row(
                "SELECT fingerprint,result FROM collaboration_operations WHERE id=?",
                [operation_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((previous_fingerprint, result)) = previous {
            if previous_fingerprint != fingerprint {
                return Err(CoreError::without_details(
                    "OPERATION_ID_CONFLICT",
                    "Operation ID reused with different input",
                ));
            }
            let result = serde_json::from_str(&result)?;
            tx.commit()?;
            return Ok(result);
        }
        let version: i64 = tx
            .query_row(
                "SELECT version FROM collaboration_instructions WHERE scope=?",
                [&key],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0);
        if version != base_version {
            return Err(CoreError::without_details(
                "VERSION_CONFLICT",
                "Instructions changed; reload before saving",
            ));
        }
        let next = js_trim(content);
        tx.execute("INSERT INTO collaboration_instructions(scope,content,version,updated_at) VALUES(?,?,?,?) ON CONFLICT(scope) DO UPDATE SET content=excluded.content,version=excluded.version,updated_at=excluded.updated_at", params![key, next, version + 1, updated_at])?;
        let mut result = json!({"scope":scope});
        if scope == "document" {
            result["docId"] = json!(doc_id.unwrap());
        }
        result["content"] = json!(next);
        result["version"] = json!(version + 1);
        result["updatedAt"] = json!(updated_at);
        tx.execute(
            "INSERT INTO collaboration_operations(id,fingerprint,result) VALUES(?,?,?)",
            params![operation_id, fingerprint, serde_json::to_string(&result)?],
        )?;
        tx.commit()?;
        Ok(result)
    }
}
