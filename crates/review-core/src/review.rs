//! Review operations against an existing database. Incomplete: not for production.
use crate::{
    error::{CoreError, Result},
    text::{byte_offset, js_trim, utf16_len},
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::Path, rc::Rc, time::Duration};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Decision {
    Accept,
    Reject,
}

pub struct ReviewStore {
    db: Rc<Connection>,
}
impl ReviewStore {
    pub fn open_existing(path: &Path) -> Result<Self> {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL")?;
        let layout: i64 = db.query_row(
            "SELECT version FROM cospace_data_layout WHERE id=1",
            [],
            |r| r.get(0),
        )?;
        if layout != 4 {
            return Err(CoreError::domain(
                "DATA_LAYOUT_MISMATCH",
                "Unsupported data layout",
            ));
        }
        Ok(Self { db: Rc::new(db) })
    }
    pub(crate) fn shared(db: Rc<Connection>) -> Self {
        Self { db }
    }

    pub fn create_document(&self, input: &Value, now: &str) -> Result<Value> {
        let id = input
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && utf16_len(s) <= 200);
        let content = input.get("content").and_then(Value::as_str);
        let (id, content) = id.zip(content).ok_or_else(|| {
            CoreError::domain(
                "INVALID_INPUT",
                "Document ID and Markdown text are required",
            )
        })?;
        let operation_id = input
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && utf16_len(s) <= 200)
            .ok_or_else(|| CoreError::domain("INVALID_INPUT", "Stable operationId required"))?;
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(
                &json!({"action":"create", "id":id, "content":content})
            )?)
        );
        let tx = crate::transaction::ScopedTransaction::begin(&self.db)?;
        let prior: Option<(String, String)> = tx
            .query_row(
                "SELECT fingerprint,result FROM review_operations WHERE id=?",
                [operation_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((previous, result)) = prior {
            if previous != fingerprint {
                return Err(CoreError::domain(
                    "OPERATION_ID_CONFLICT",
                    "Operation ID reused",
                ));
            }
            let result = serde_json::from_str(&result)?;
            tx.commit()?;
            return Ok(result);
        }
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM review_documents WHERE id=?)",
            [id],
            |r| r.get(0),
        )?;
        if exists {
            return Err(CoreError::domain("DOCUMENT_EXISTS", "Document exists"));
        }
        tx.execute("INSERT INTO review_documents(id,version,content,created_at,updated_at) VALUES(?,0,?,?,?)", params![id,content,now,now])?;
        let result = json!({"id":id,"version":0,"content":content});
        tx.execute(
            "INSERT INTO review_operations VALUES(?,?,?)",
            params![operation_id, fingerprint, serde_json::to_string(&result)?],
        )?;
        tx.commit()?;
        Ok(result)
    }
    pub fn propose(&self, input: &Value, now: &str) -> Result<Value> {
        let author = input
            .get("author")
            .and_then(Value::as_str)
            .map(js_trim)
            .unwrap_or("agent")
            .to_lowercase();
        let author = match author.as_str() {
            "workbuddy" | "claude" | "codex" | "deepseek" | "glm" | "agent" => author.as_str(),
            _ => "agent",
        };
        let explanation = match input.get("explanation") {
            None | Some(Value::Null) => "",
            Some(Value::String(s)) => js_trim(s),
            _ => {
                return Err(CoreError::domain(
                    "INVALID_INPUT",
                    "Suggestion explanation must be text",
                ))
            }
        };
        if utf16_len(explanation) > 200 {
            return Err(CoreError::domain(
                "INVALID_INPUT",
                "Suggestion explanation must be 200 characters or fewer",
            ));
        }
        let operation_id = input
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && utf16_len(s) <= 200)
            .ok_or_else(|| CoreError::domain("INVALID_INPUT", "Stable operationId required"))?;
        let mut payload = serde_json::Map::new();
        payload.insert("action".into(), json!("propose"));
        for key in [
            "docId",
            "baseVersion",
            "from",
            "to",
            "expected",
            "replacement",
        ] {
            if let Some(value) = input.get(key) {
                payload.insert(key.into(), value.clone());
            }
        }
        payload.insert("author".into(), json!(author));
        payload.insert("explanation".into(), json!(explanation));
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&Value::Object(payload))?)
        );
        let tx = crate::transaction::ScopedTransaction::begin(&self.db)?;
        let prior: Option<(String, String)> = tx
            .query_row(
                "SELECT fingerprint,result FROM review_operations WHERE id=?",
                [operation_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((previous, result)) = prior {
            if previous != fingerprint {
                return Err(CoreError::domain(
                    "OPERATION_ID_CONFLICT",
                    "Operation ID reused",
                ));
            }
            let result = serde_json::from_str(&result)?;
            tx.commit()?;
            return Ok(result);
        }
        let id = input.get("docId").and_then(Value::as_str).unwrap_or("");
        let document: Option<(i64, String)> = tx
            .query_row(
                "SELECT version,content FROM review_documents WHERE id=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (version, content) = document
            .ok_or_else(|| CoreError::domain("DOCUMENT_NOT_FOUND", "Document not found"))?;
        if input.get("baseVersion").and_then(Value::as_i64) != Some(version) {
            return Err(CoreError::with_details(
                "VERSION_CONFLICT",
                "Document changed",
                json!({"currentVersion":version}),
            ));
        }
        let from = input
            .get("from")
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok());
        let to = input
            .get("to")
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok());
        let (from, to) = from
            .zip(to)
            .filter(|(from, to)| from <= to)
            .ok_or_else(|| CoreError::domain("INVALID_RANGE", "Invalid UTF-16 range"))?;
        let (start, end) = byte_offset(&content, from)
            .zip(byte_offset(&content, to))
            .ok_or_else(|| CoreError::domain("INVALID_RANGE", "Invalid UTF-16 range"))?;
        let expected = input.get("expected").and_then(Value::as_str);
        let replacement = input.get("replacement").and_then(Value::as_str);
        let (expected, replacement) = expected
            .zip(replacement)
            .filter(|(a, b)| !a.is_empty() || !b.is_empty())
            .ok_or_else(|| {
                CoreError::domain("ANCHOR_STALE", "Expected text does not match document")
            })?;
        if &content[start..end] != expected {
            return Err(CoreError::domain(
                "ANCHOR_STALE",
                "Expected text does not match document",
            ));
        }
        {
            let mut stmt = tx.prepare("SELECT from_pos,to_pos,id FROM review_suggestions WHERE doc_id=? AND status='pending' ORDER BY created_order")?;
            let ranges = stmt.query_map([id], |r| {
                Ok((
                    r.get::<_, i64>(0)? as usize,
                    r.get::<_, i64>(1)? as usize,
                    r.get::<_, i64>(2)?,
                ))
            })?;
            for range in ranges {
                let (a, b, conflict_id) = range?;
                let hit = if from == to && a == to && b == to {
                    false
                } else if from == to {
                    from > a && from < b
                } else if a == b {
                    a > from && a < to
                } else {
                    from < b && a < to
                };
                if hit {
                    return Err(CoreError::with_details(
                        "OVERLAPPING_SUGGESTION",
                        "Suggestion overlaps pending suggestion",
                        json!({"conflicts":[conflict_id]}),
                    ));
                }
            }
        }
        let units: Vec<u16> = content.encode_utf16().collect();
        let before = String::from_utf16_lossy(&units[from.saturating_sub(32)..from]);
        let after = String::from_utf16_lossy(&units[to..(to + 32).min(units.len())]);
        let order: i64 = tx.query_row(
            "SELECT COALESCE(MAX(created_order),0)+1 FROM review_suggestions WHERE doc_id=?",
            [id],
            |r| r.get(0),
        )?;
        tx.execute("INSERT INTO review_suggestions(doc_id,status,base_version,from_pos,to_pos,expected,replacement,before_context,after_context,created_order,author,created_at,explanation) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", params![id,"pending",version,from as i64,to as i64,expected,replacement,before,after,order,author,now,explanation])?;
        let suggestion_id = tx.last_insert_rowid();
        let suggestion = json!({"id":suggestion_id,"from":from,"to":to,"expected":expected,"replacement":replacement,"author":author,"explanation":explanation,"createdAt":now});
        let result =
            json!({"docId":id,"id":suggestion_id,"version":version,"suggestion":suggestion});
        tx.execute(
            "INSERT INTO review_operations VALUES(?,?,?)",
            params![operation_id, fingerprint, serde_json::to_string(&result)?],
        )?;
        tx.commit()?;
        Ok(result)
    }
    pub fn update_content(&self, input: &Value, now: &str) -> Result<Value> {
        let doc_id = input
            .get("docId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && utf16_len(s) <= 200);
        let base = input
            .get("baseVersion")
            .and_then(Value::as_i64)
            .filter(|n| *n >= 0);
        let content = input.get("content").and_then(Value::as_str);
        let (doc_id, base, content) = doc_id
            .zip(base)
            .zip(content)
            .map(|((a, b), c)| (a, b, c))
            .ok_or_else(|| {
                CoreError::domain(
                    "INVALID_INPUT",
                    "Document, base version and Markdown content are required",
                )
            })?;
        let op_id = input
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && utf16_len(s) <= 200)
            .ok_or_else(|| CoreError::domain("INVALID_INPUT", "Stable operationId required"))?;
        let fp = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(
                &json!({"action":"edit","docId":doc_id,"baseVersion":base,"content":content})
            )?)
        );
        let tx = crate::transaction::ScopedTransaction::begin(&self.db)?;
        let prior: Option<(String, String)> = tx
            .query_row(
                "SELECT fingerprint,result FROM review_operations WHERE id=?",
                [op_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((old, result)) = prior {
            if old != fp {
                return Err(CoreError::domain(
                    "OPERATION_ID_CONFLICT",
                    "Operation ID reused",
                ));
            }
            let value = serde_json::from_str(&result)?;
            tx.commit()?;
            return Ok(value);
        }
        let (version, old_content): (i64, String) = tx
            .query_row(
                "SELECT version,content FROM review_documents WHERE id=?",
                [doc_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| CoreError::domain("DOCUMENT_NOT_FOUND", "Document not found"))?;
        if version != base {
            return Err(CoreError::with_details(
                "VERSION_CONFLICT",
                "Document changed",
                json!({"currentVersion":version}),
            ));
        }
        let annotated:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM review_suggestions WHERE doc_id=?1 AND status IN ('pending','conflicted')) OR EXISTS(SELECT 1 FROM space_comments WHERE doc_id=?1 AND status IN ('pending','sending','failed','unknown'))",[doc_id],|r|r.get(0))?;
        if annotated {
            return Err(CoreError::domain(
                "EDIT_REQUIRES_UNANNOTATED_DOCUMENT",
                "Direct editing is only available before suggestions or comments exist",
            ));
        }
        let result = if content == old_content {
            json!({"id":doc_id,"version":base,"content":content,"unchanged":true})
        } else {
            let next = version + 1;
            tx.execute(
                "UPDATE review_documents SET content=?,version=?,updated_at=? WHERE id=?",
                params![content, next, now, doc_id],
            )?;
            tx.execute("INSERT INTO review_changes(doc_id,version,from_pos,to_pos,inserted_length,suggestion_order) VALUES(?,?,?,?,?,0)",params![doc_id,next,0,utf16_len(&old_content) as i64,utf16_len(content) as i64])?;
            json!({"id":doc_id,"version":next,"content":content})
        };
        tx.execute(
            "INSERT INTO review_operations VALUES(?,?,?)",
            params![op_id, fp, serde_json::to_string(&result)?],
        )?;
        tx.commit()?;
        Ok(result)
    }
    pub fn decide(&self, input: &Value, now: &str) -> Result<Value> {
        let decision = match input.get("decision").and_then(Value::as_str) {
            Some("accept") => Decision::Accept,
            Some("reject") => Decision::Reject,
            _ => return Err(CoreError::domain("INVALID_INPUT", "Invalid decision")),
        };
        let operation_id = input
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && utf16_len(s) <= 200)
            .ok_or_else(|| CoreError::domain("INVALID_INPUT", "Stable operationId required"))?;
        let mut payload = serde_json::Map::new();
        payload.insert("action".into(), json!("decide"));
        for key in ["docId", "suggestionId", "decision"] {
            if let Some(value) = input.get(key) {
                payload.insert(key.into(), value.clone());
            }
        }
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&Value::Object(payload))?)
        );
        let tx = crate::transaction::ScopedTransaction::begin(&self.db)?;
        let prior: Option<(String, String)> = tx
            .query_row(
                "SELECT fingerprint,result FROM review_operations WHERE id=?",
                [operation_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((previous, result)) = prior {
            if previous != fingerprint {
                return Err(CoreError::domain(
                    "OPERATION_ID_CONFLICT",
                    "Operation ID reused",
                ));
            }
            let result = serde_json::from_str(&result)?;
            tx.commit()?;
            return Ok(result);
        }
        let doc_id = input.get("docId").and_then(Value::as_str).unwrap_or("");
        let suggestion_id = input
            .get("suggestionId")
            .and_then(Value::as_i64)
            .unwrap_or(-1);
        let (version, content): (i64, String) = tx
            .query_row(
                "SELECT version,content FROM review_documents WHERE id=?",
                [doc_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| CoreError::domain("DOCUMENT_NOT_FOUND", "Document not found"))?;
        let suggestion: Option<(i64,i64,i64,String,String,i64)> = tx.query_row("SELECT base_version,from_pos,to_pos,expected,replacement,created_order FROM review_suggestions WHERE doc_id=? AND id=? AND status='pending'",params![doc_id,suggestion_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).optional()?;
        let (base_version, mut from, mut to, expected, replacement, order) = suggestion
            .ok_or_else(|| {
                CoreError::domain("DECISION_CONFLICT", "Suggestion is no longer pending")
            })?;
        let result = match decision {
            Decision::Reject => {
                tx.execute(
                    "UPDATE review_suggestions SET status='rejected' WHERE id=?",
                    [suggestion_id],
                )?;
                json!({"id":suggestion_id,"status":"rejected","version":version})
            }
            Decision::Accept => {
                let changes = load_changes(&tx, doc_id, base_version, version)?;
                if !rebase(&mut from, &mut to, order, &changes) {
                    return Err(CoreError::with_details(
                        "ANCHOR_STALE",
                        "Suggestion target changed; review again",
                        json!({"suggestionId":suggestion_id}),
                    ));
                }
                let boundaries = usize::try_from(from)
                    .ok()
                    .and_then(|f| byte_offset(&content, f))
                    .zip(
                        usize::try_from(to)
                            .ok()
                            .and_then(|t| byte_offset(&content, t)),
                    );
                let (start, end) = boundaries.filter(|(a, b)| a <= b).ok_or_else(|| {
                    CoreError::with_details(
                        "ANCHOR_STALE",
                        "Suggestion target changed; review again",
                        json!({"suggestionId":suggestion_id}),
                    )
                })?;
                if content.get(start..end) != Some(expected.as_str()) {
                    return Err(CoreError::with_details(
                        "ANCHOR_STALE",
                        "Suggestion target changed; review again",
                        json!({"suggestionId":suggestion_id}),
                    ));
                }
                let new_content =
                    format!("{}{}{}", &content[..start], replacement, &content[end..]);
                let next_version = version + 1;
                tx.execute(
                    "UPDATE review_documents SET content=?,version=?,updated_at=? WHERE id=?",
                    params![new_content, next_version, now, doc_id],
                )?;
                tx.execute("INSERT INTO review_changes(doc_id,version,from_pos,to_pos,inserted_length,suggestion_order) VALUES(?,?,?,?,?,?)",params![doc_id,next_version,from,to,utf16_len(&replacement) as i64,order])?;
                tx.execute(
                    "UPDATE review_suggestions SET status='accepted' WHERE id=?",
                    [suggestion_id],
                )?;
                let pending: Vec<(i64, i64, i64, i64, String, i64)> = {
                    let mut stmt = tx.prepare("SELECT id,base_version,from_pos,to_pos,expected,created_order FROM review_suggestions WHERE doc_id=? AND status='pending'")?;
                    let rows = stmt.query_map([doc_id], |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                        ))
                    })?;
                    rows.collect::<std::result::Result<_, _>>()?
                };
                for (other_id, other_version, mut a, mut b, other_expected, other_order) in pending
                {
                    let history = load_changes(&tx, doc_id, other_version, next_version)?;
                    let valid = rebase(&mut a, &mut b, other_order, &history);
                    let boundaries = usize::try_from(a)
                        .ok()
                        .and_then(|x| byte_offset(&new_content, x))
                        .zip(
                            usize::try_from(b)
                                .ok()
                                .and_then(|x| byte_offset(&new_content, x)),
                        );
                    let matches = boundaries.and_then(|(start, end)| new_content.get(start..end))
                        == Some(other_expected.as_str());
                    if valid && matches {
                        tx.execute("UPDATE review_suggestions SET from_pos=?,to_pos=?,base_version=? WHERE id=?",params![a,b,next_version,other_id])?;
                    } else {
                        tx.execute(
                            "UPDATE review_suggestions SET status='conflicted' WHERE id=?",
                            [other_id],
                        )?;
                    }
                }
                json!({"id":suggestion_id,"status":"accepted","version":next_version,"content":new_content})
            }
        };
        tx.execute(
            "INSERT INTO review_operations VALUES(?,?,?)",
            params![operation_id, fingerprint, serde_json::to_string(&result)?],
        )?;
        tx.commit()?;
        Ok(result)
    }
    pub fn propose_with_comment(&self, input: &Value, now: &str) -> Result<Value> {
        let tx = crate::transaction::ScopedTransaction::begin(&self.db)?;
        let mut result = self.propose(input, now)?;
        let doc = input["docId"].as_str().unwrap_or("");
        let comment = input["commentId"].as_str().unwrap_or("");
        let ids = [input.get("operationId").cloned().unwrap_or(Value::Null)];
        let suggestion = result["suggestion"]["id"]
            .as_i64()
            .ok_or_else(|| CoreError::domain("INVALID_INPUT", "Missing suggestion ID"))?;
        let comments = crate::comments::CommentStore::shared(self.db.clone());
        let op = batch_operation_id("suggest-link", &input["docId"], &input["commentId"], &ids)?;
        let linked = comments.record_suggestions(doc, comment, &[suggestion], &op, now)?;
        let state = if linked["replay"] == true {
            let status = comments
                .list(doc)?
                .as_array()
                .and_then(|comments| {
                    comments
                        .iter()
                        .find(|row| row["id"] == input["commentId"])
                        .map(|row| row["status"].clone())
                })
                .unwrap_or(json!("processed"));
            json!({"commentId":comment,"suggestionIds":linked["suggestionIds"],"replay":true,"status":status})
        } else {
            let op = batch_operation_id(
                "suggest-complete",
                &input["docId"],
                &input["commentId"],
                &ids,
            )?;
            let completion=comments.complete_processing(&json!({"docId":doc,"operationId":op,"results":[{"commentId":comment,"suggestionIds":linked["suggestionIds"]}]}),now)?;
            let mut state = completion["results"][0].clone();
            state["suggestionIds"] = linked["suggestionIds"].clone();
            state["replay"] = json!(false);
            state["status"] = json!("processed");
            state
        };
        result["comment"] = state;
        tx.commit()?;
        Ok(result)
    }
    pub fn decide_batch(&self, input: &Value, now: &str) -> Result<Value> {
        let decisions = input
            .as_array()
            .filter(|items| !items.is_empty() && items.len() <= 50)
            .ok_or_else(|| {
                CoreError::domain("INVALID_INPUT", "Batch must contain 1 to 50 decisions")
            })?;
        for key in ["suggestionId", "operationId"] {
            let mut seen = std::collections::HashSet::new();
            if decisions
                .iter()
                .any(|item| !seen.insert(item.get(key).cloned().unwrap_or(Value::Null).to_string()))
            {
                return Err(CoreError::domain(
                    "INVALID_INPUT",
                    "Decision suggestion IDs and operation IDs must be unique",
                ));
            }
        }
        let mut documents = std::collections::HashSet::new();
        for item in decisions {
            documents.insert(
                item.get("docId")
                    .cloned()
                    .unwrap_or(Value::Null)
                    .to_string(),
            );
        }
        if documents.len() != 1 {
            return Err(CoreError::domain(
                "INVALID_INPUT",
                "All decisions must target one document",
            ));
        }
        let tx = crate::transaction::ScopedTransaction::begin(&self.db)?;
        let mut results = Vec::with_capacity(decisions.len());
        for decision in decisions {
            results.push(self.decide(decision, now)?);
        }
        tx.commit()?;
        Ok(Value::Array(results))
    }
    pub fn propose_batch(&self, input: &Value, now: &str) -> Result<Value> {
        let suggestions = input["suggestions"]
            .as_array()
            .filter(|items| !items.is_empty() && items.len() <= 50)
            .ok_or_else(|| {
                CoreError::domain("INVALID_INPUT", "Batch must contain 1 to 50 suggestions")
            })?;
        let mut ids = std::collections::HashSet::new();
        for suggestion in suggestions {
            let fields = suggestion
                .as_object()
                .ok_or_else(|| CoreError::domain("INVALID_INPUT", "Invalid batch suggestion"))?;
            if fields.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "operationId"
                        | "from"
                        | "to"
                        | "expected"
                        | "replacement"
                        | "author"
                        | "explanation"
                )
            }) {
                return Err(CoreError::domain(
                    "INVALID_INPUT",
                    "Invalid batch suggestion field",
                ));
            }
            if !ids.insert(
                suggestion
                    .get("operationId")
                    .cloned()
                    .unwrap_or(Value::Null)
                    .to_string(),
            ) {
                return Err(CoreError::domain(
                    "INVALID_INPUT",
                    "Suggestion operation IDs must be unique",
                ));
            }
        }
        let tx = crate::transaction::ScopedTransaction::begin(&self.db)?;
        let mut results = Vec::with_capacity(suggestions.len());
        for (index, item) in suggestions.iter().enumerate() {
            let mut args = serde_json::Map::new();
            for key in ["docId", "baseVersion"] {
                if let Some(value) = input.get(key) {
                    args.insert(key.to_string(), value.clone());
                }
            }
            if let Some(fields) = item.as_object() {
                for (key, value) in fields {
                    args.insert(key.clone(), value.clone());
                }
            }
            let value = self.propose(&Value::Object(args), now)?;
            let mut result = json!({"index":index});
            if let Some(id) = item.get("operationId") {
                result["operationId"] = id.clone();
            }
            result["success"] = json!(true);
            result["suggestion"] = value["suggestion"].clone();
            results.push(result);
        }
        let mut result = serde_json::Map::new();
        for key in ["docId", "baseVersion"] {
            if let Some(value) = input.get(key) {
                result.insert(key.to_string(), value.clone());
            }
        }
        if input.get("commentId").is_some_and(|v| {
            !v.is_null() && v != &json!(false) && v != &json!("") && v != &json!(0)
        }) {
            let doc = input["docId"].as_str().unwrap_or("");
            let comment = input["commentId"].as_str().unwrap_or("");
            let op_ids: Vec<Value> = suggestions
                .iter()
                .map(|item| item.get("operationId").cloned().unwrap_or(Value::Null))
                .collect();
            let suggestion_ids: Vec<i64> = results
                .iter()
                .filter_map(|result| result["suggestion"]["id"].as_i64())
                .collect();
            let comments = crate::comments::CommentStore::shared(self.db.clone());
            let link_id =
                batch_operation_id("batch-link", &input["docId"], &input["commentId"], &op_ids)?;
            let linked =
                comments.record_suggestions(doc, comment, &suggestion_ids, &link_id, now)?;
            let completion_id = batch_operation_id(
                "batch-complete",
                &input["docId"],
                &input["commentId"],
                &op_ids,
            )?;
            let completion=comments.complete_processing(&json!({"docId":doc,"operationId":completion_id,"results":[{"commentId":comment,"suggestionIds":linked["suggestionIds"]}]}),now)?;
            let mut state = completion["results"][0].clone();
            state["suggestionIds"] = linked["suggestionIds"].clone();
            state["replay"] = json!(linked["replay"] == true && completion["replay"] == true);
            state["status"] = json!("processed");
            result.insert("comment".into(), state);
        }
        result.insert("results".into(), Value::Array(results));
        // Preserve JavaScript object property order: results precedes comment.
        if let Some(comment) = result.shift_remove("comment") {
            result.insert("comment".into(), comment);
        }
        tx.commit()?;
        Ok(Value::Object(result))
    }
    pub fn delete_document(&self, id: &str) -> Result<Value> {
        if id.is_empty() {
            return Err(CoreError::without_details(
                "INVALID_INPUT",
                "Document ID is required",
            ));
        }
        let tx = crate::transaction::ScopedTransaction::begin(&self.db)?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM review_documents WHERE id=?)",
            [id],
            |r| r.get(0),
        )?;
        if !exists {
            return Err(CoreError::without_details(
                "DOCUMENT_NOT_FOUND",
                "Document not found",
            ));
        }
        let busy: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM space_comments WHERE doc_id=? AND status='sending')",
            [id],
            |r| r.get(0),
        )?;
        if busy {
            return Err(CoreError::without_details(
                "COMMENT_BUSY",
                "A comment for this document is being sent",
            ));
        }
        for table in [
            "space_comments",
            "space_comment_sends",
            "space_comment_results",
            "space_comment_completions",
            "review_suggestions",
            "review_changes",
        ] {
            tx.execute(&format!("DELETE FROM {table} WHERE doc_id=?"), [id])?;
        }
        tx.execute(
            "DELETE FROM collaboration_instructions WHERE scope=?",
            [format!("doc:{id}")],
        )?;
        tx.execute("DELETE FROM collaboration_operations WHERE json_extract(result, '$.scope')='document' AND json_extract(result, '$.docId')=?",[id])?;
        tx.execute("DELETE FROM review_operations WHERE CASE WHEN json_valid(result) THEN CASE WHEN json_type(result, '$.content')='text' THEN json_extract(result, '$.id') END END = ?", [id])?;
        tx.execute("DELETE FROM review_documents WHERE id=?", [id])?;
        tx.commit()?;
        Ok(json!({"id":id,"deleted":true}))
    }
    pub fn read_document(&self, id: &str) -> Result<Value> {
        let document = self.db.query_row("SELECT version,ui_revision,content,created_at,updated_at FROM review_documents WHERE id=?", [id], |r| Ok((r.get::<_,i64>(0)?, r.get::<_,i64>(1)?, r.get::<_,String>(2)?, r.get::<_,String>(3)?, r.get::<_,String>(4)?))).optional()?
            .ok_or_else(|| CoreError::domain("DOCUMENT_NOT_FOUND", "Document not found"))?;
        let mut stmt = self.db.prepare("SELECT id,status,created_order,base_version,from_pos,to_pos,expected,replacement,before_context,after_context,author,explanation,created_at FROM review_suggestions WHERE doc_id=? AND status IN ('pending','conflicted') ORDER BY created_order")?;
        let suggestions = stmt.query_map([id], |r| {
            let author: String = r.get(10)?;
            let author = match author.trim().to_lowercase().as_str() { "workbuddy"=>"workbuddy", "claude"=>"claude", "codex"=>"codex", "deepseek"=>"deepseek", "glm"=>"glm", _=>"agent" };
            let created: String = r.get(12)?;
            Ok(json!({"id":r.get::<_,i64>(0)?,"status":r.get::<_,String>(1)?,"order":r.get::<_,i64>(2)?,"baseVersion":r.get::<_,i64>(3)?,"from":r.get::<_,i64>(4)?,"to":r.get::<_,i64>(5)?,"expected":r.get::<_,String>(6)?,"replacement":r.get::<_,String>(7)?,"before":r.get::<_,String>(8)?,"after":r.get::<_,String>(9)?,"author":author,"explanation":r.get::<_,String>(11)?,"createdAt":if created.is_empty(){None}else{Some(created)}}))
        })?.collect::<std::result::Result<Vec<_>,_>>()?;
        let has_comments: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM space_comments WHERE doc_id=? AND status IN ('pending','sending','failed','unknown'))", [id], |r| r.get(0))?;
        Ok(
            json!({"id":id,"version":document.0,"revision":document.1,"content":document.2,"createdAt":if document.3.is_empty(){None}else{Some(document.3)},"updatedAt":if document.4.is_empty(){None}else{Some(document.4)},"editable":suggestions.is_empty() && !has_comments,"suggestions":suggestions}),
        )
    }
}

#[derive(Debug)]
struct Change {
    from: i64,
    to: i64,
    inserted: i64,
    order: i64,
}
fn load_changes(db: &Connection, doc_id: &str, base: i64, version: i64) -> Result<Vec<Change>> {
    let mut stmt = db.prepare("SELECT from_pos,to_pos,inserted_length,suggestion_order FROM review_changes WHERE doc_id=? AND version>? AND version<=? ORDER BY version")?;
    let rows = stmt.query_map(params![doc_id, base, version], |r| {
        Ok(Change {
            from: r.get(0)?,
            to: r.get(1)?,
            inserted: r.get(2)?,
            order: r.get(3)?,
        })
    })?;
    Ok(rows.collect::<std::result::Result<_, _>>()?)
}
fn rebase(from: &mut i64, to: &mut i64, order: i64, changes: &[Change]) -> bool {
    for change in changes {
        if change.from == change.to && *from == *to && *from == change.from {
            if change.order <= order {
                *from += change.inserted;
                *to += change.inserted;
            }
            continue;
        }
        if change.from < *to && change.to > *from {
            return false;
        }
        if change.to <= *from {
            let delta = change.inserted - (change.to - change.from);
            *from += delta;
            *to += delta;
        }
    }
    true
}

fn batch_operation_id(kind: &str, doc: &Value, comment: &Value, ids: &[Value]) -> Result<String> {
    let hash = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&json!([doc, comment, ids]))?)
    );
    Ok(format!("{}:{}", kind, &hash[..48]))
}
