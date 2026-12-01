//! Host-neutral service interface. Hosts retain control of authorization,
//! comment sending and lifecycle; this object owns review state and events.
use crate::{
    collaboration::CollaborationStore,
    comments::CommentStore,
    error::{CoreError, Result},
    review::ReviewStore,
    storage,
    text::{js_trim, utf16_len},
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    path::Path,
    rc::Rc,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SuggestionFilter {
    All,
    Pending,
    Accepted,
    Rejected,
    Conflicted,
}
impl SuggestionFilter {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "all" => Some(Self::All),
            "pending" => Some(Self::Pending),
            "accepted" => Some(Self::Accepted),
            "rejected" => Some(Self::Rejected),
            "conflicted" => Some(Self::Conflicted),
            _ => None,
        }
    }
    fn includes(self, value: &str) -> bool {
        match self {
            Self::All => true,
            Self::Pending => value == "pending",
            Self::Accepted => value == "accepted",
            Self::Rejected => value == "rejected",
            Self::Conflicted => value == "conflicted",
        }
    }
}

pub struct SpaceService {
    db: Rc<Connection>,
    review: ReviewStore,
    comments: CommentStore,
    collaboration: CollaborationStore,
    cursor: Cell<u64>,
    events: RefCell<VecDeque<Value>>,
}
fn title(content: &str, id: &str) -> String {
    // Mirrors JS /^#{1,6}\s+(.+)$/m, including whitespace crossing
    // line boundaries and ECMAScript's four line terminators.
    static HEADING: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let expression=HEADING.get_or_init(||regex::Regex::new(r"(?:^|[\r\n\u{2028}\u{2029}])#{1,6}[\t-\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+([^\r\n\u{2028}\u{2029}]+)").expect("valid heading regex"));
    let heading = expression
        .captures(content)
        .and_then(|captures| captures.get(1))
        .map(|capture| capture.as_str());
    let fallback = js_trim(content)
        .split('\n')
        .next()
        .unwrap_or("")
        .trim_end_matches('\r');
    let chosen = heading
        .filter(|s| !s.is_empty())
        .or_else(|| (!fallback.is_empty()).then_some(fallback))
        .unwrap_or(id);
    let text: String = chosen
        .chars()
        .filter(|c| !matches!(c, '*' | '_' | '`' | '~' | '[' | ']' | '#' | '>'))
        .collect();
    String::from_utf16_lossy(&text.encode_utf16().take(100).collect::<Vec<_>>())
}
impl SpaceService {
    pub fn open(home: &Path) -> Result<Self> {
        let mut directory = std::fs::DirBuilder::new();
        directory.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            directory.mode(0o700);
        }
        directory.create(home)?;
        let db = Rc::new(storage::initialize(
            &home.join("review.sqlite"),
            Some(home),
        )?);
        Ok(Self {
            review: ReviewStore::shared(db.clone()),
            comments: CommentStore::shared(db.clone()),
            collaboration: CollaborationStore::shared(db.clone()),
            db,
            cursor: Cell::new(0),
            events: RefCell::new(VecDeque::new()),
        })
    }
    pub fn revision(&self, id: &str) -> Result<Option<i64>> {
        Ok(self
            .db
            .query_row(
                "SELECT ui_revision FROM review_documents WHERE id=?",
                [id],
                |r| r.get(0),
            )
            .optional()?)
    }
    fn publish(&self, id: &str, revision: Option<i64>, kinds: &[&str], deleted: bool) {
        let cursor = self.cursor.get() + 1;
        self.cursor.set(cursor);
        let mut event = json!({"cursor":cursor,"documentId":id,"revision":revision,"kinds":kinds});
        if deleted {
            event["deleted"] = json!(true);
        }
        let mut events = self.events.borrow_mut();
        events.push_back(event);
        if events.len() > 512 {
            events.pop_front();
        }
    }
    fn mutate<F>(&self, id: Option<&str>, kinds: &[&str], operation: F) -> Result<Value>
    where
        F: FnOnce() -> Result<Value>,
    {
        let Some(id) = id.filter(|id| !id.is_empty()) else {
            return operation();
        };
        let before = self.revision(id)?;
        let result = operation()?;
        let after = self.revision(id)?;
        if after.is_some() && (before.is_none() || after > before) {
            self.publish(id, after, kinds, false);
        }
        Ok(result)
    }
    pub fn changes_after(&self, cursor: Option<u64>) -> Value {
        let current = self.cursor.get();
        let events = self.events.borrow();
        let oldest = events
            .front()
            .and_then(|v| v["cursor"].as_u64())
            .unwrap_or(current + 1);
        match cursor {
            Some(c) if c <= current && c >= oldest - 1 => {
                json!({"reset":false,"cursor":current,"events":events.iter().filter(|v|v["cursor"].as_u64().unwrap_or(0)>c).collect::<Vec<_>>()})
            }
            _ => json!({"reset":true,"cursor":current,"events":[]}),
        }
    }
    pub fn list_documents(&self) -> Result<Value> {
        let mut stmt=self.db.prepare("SELECT id,content,version,ui_revision,created_at,updated_at,(SELECT COUNT(*) FROM review_suggestions s WHERE s.doc_id=d.id AND s.status IN ('pending','conflicted')) AS pending FROM review_documents d ORDER BY COALESCE(NULLIF(updated_at,''), NULLIF(created_at,'')) DESC, rowid DESC")?;
        let rows=stmt.query_map([],|r| {let id:String=r.get(0)?;let content:String=r.get(1)?;let created:String=r.get(4)?;let updated:String=r.get(5)?;Ok(json!({"id":id,"title":title(&content,&id),"version":r.get::<_,i64>(2)?,"revision":r.get::<_,i64>(3)?,"pending":r.get::<_,i64>(6)?,"createdAt":if created.is_empty(){None}else{Some(created)},"updatedAt":if updated.is_empty(){None}else{Some(updated)}}))})?;
        Ok(Value::Array(rows.collect::<std::result::Result<_, _>>()?))
    }
    pub fn list_suggestions(&self, id: &str, status: &str) -> Result<Value> {
        let doc = self.review.read_document(id)?;
        let status = SuggestionFilter::parse(status).ok_or_else(|| {
            CoreError::without_details("INVALID_INPUT", "Invalid suggestion status")
        })?;
        let mut stmt=self.db.prepare("SELECT id,status,base_version,from_pos,to_pos,expected,replacement,author,explanation,created_at,created_order FROM review_suggestions WHERE doc_id=? ORDER BY created_order")?;
        let rows=stmt.query_map([id],|r| {let status:String=r.get(1)?;let agent:String=r.get(7)?;let agent=agent.trim().to_lowercase();let author=if matches!(agent.as_str(),"workbuddy"|"claude"|"codex"|"deepseek"|"glm"|"agent"){agent}else{"agent".to_string()};let created:String=r.get(9)?;Ok(json!({"id":r.get::<_,i64>(0)?,"status":status,"baseVersion":r.get::<_,i64>(2)?,"from":r.get::<_,i64>(3)?,"to":r.get::<_,i64>(4)?,"expected":r.get::<_,String>(5)?,"replacement":r.get::<_,String>(6)?,"author":author,"explanation":r.get::<_,String>(8)?,"createdAt":if created.is_empty(){None}else{Some(created)},"order":r.get::<_,i64>(10)?}))})?;
        let rows = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(
            json!({"id":id,"version":doc["version"],"suggestions":rows.into_iter().filter(|r|status.includes(r["status"].as_str().unwrap_or(""))).collect::<Vec<_>>()}),
        )
    }
    /// Host generates clock and UUID, preserving determinism for conformance tests.
    pub fn invoke(&self, method: &str, input: &Value, now: &str, uuid: &str) -> Result<Value> {
        let id = input["docId"].as_str();
        match method {
            "listSpaces" => Ok(json!([{"id":"personal","name":"Space"}])),
            "listDocuments" => self.list_documents(),
            "getDocumentSummaries" => {
                let mut docs = self.list_documents()?;
                for row in docs.as_array_mut().unwrap() {
                    row.as_object_mut().unwrap().shift_remove("title");
                }
                Ok(docs)
            }
            "getDocumentRevision" => Ok(json!(self.revision(id.unwrap_or(""))?)),
            "getChangesAfter" => Ok(self.changes_after(
                input["cursor"]
                    .as_u64()
                    .filter(|n| *n <= 9_007_199_254_740_991),
            )),
            "createDocument" => {
                let doc = input["id"].as_str().unwrap_or("");
                let before = self.revision(doc)?;
                let mut result = self.review.create_document(input, now)?;
                let revision = self.revision(doc)?;
                if before.is_none() && revision.is_some() {
                    self.publish(doc, revision, &["document.created"], false);
                }
                result["title"] = json!(title(result["content"].as_str().unwrap_or(""), doc));
                Ok(result)
            }
            "readDocument" => {
                let doc = id.unwrap_or("");
                let mut result = self.review.read_document(doc)?;
                result["title"] = json!(title(result["content"].as_str().unwrap_or(""), doc));
                result["comments"] = self.comments.list(doc)?;
                Ok(result)
            }
            "listSuggestions" => {
                self.list_suggestions(id.unwrap_or(""), input["status"].as_str().unwrap_or("all"))
            }
            "deleteDocument" => {
                let doc = id.unwrap_or("");
                let value = self.review.delete_document(doc)?;
                self.publish(doc, None, &["document.deleted"], true);
                Ok(value)
            }
            "propose" => self.mutate(id, &["suggestions"], || self.review.propose(input, now)),
            "proposeWithComment" => self.mutate(id, &["suggestions", "comments"], || {
                self.review.propose_with_comment(input, now)
            }),
            "proposeBatch" => {
                let kinds = if input["commentId"].as_str().is_some_and(|s| !s.is_empty()) {
                    vec!["suggestions", "comments"]
                } else {
                    vec!["suggestions"]
                };
                self.mutate(id, &kinds, || self.review.propose_batch(input, now))
            }
            "decide" => {
                let kinds = if input["decision"] == "accept" {
                    vec!["content", "suggestions"]
                } else {
                    vec!["suggestions"]
                };
                self.mutate(id, &kinds, || self.review.decide(input, now))
            }
            "decideBatch" => {
                let items = input.as_array();
                let doc = items
                    .and_then(|v| v.first())
                    .and_then(|v| v["docId"].as_str());
                let kinds = if items.is_some_and(|v| v.iter().any(|v| v["decision"] == "accept")) {
                    vec!["content", "suggestions"]
                } else {
                    vec!["suggestions"]
                };
                self.mutate(doc, &kinds, || self.review.decide_batch(input, now))
            }
            "updateContent" => {
                self.mutate(id, &["content"], || self.review.update_content(input, now))
            }
            "createComment" => {
                self.mutate(id, &["comments"], || self.comments.create(input, uuid, now))
            }
            "deleteComment" => self.mutate(id, &["comments"], || self.comments.delete(input)),
            "listComments" => self.comments.list(id.unwrap_or("")),
            "completeCommentProcessing" => self.mutate(id, &["comments", "suggestions"], || {
                self.comments.complete_processing(input, now)
            }),
            "linkCommentSuggestion" => self.mutate(id, &["comments"], || {
                self.comments.link_suggestion(input, now)
            }),
            "prepareSend" => self.mutate(id, &["comments"], || self.comments.prepare_send(input)),
            "findSend" => self.comments.find_send(&input["operationId"]),
            "finishSend" => {
                let send = self.comments.find_send(&input["operationId"])?;
                self.mutate(send["docId"].as_str(), &["comments"], || {
                    self.comments.finish_send(input)
                })
            }
            "markInterruptedUnknown" => self.comments.mark_interrupted_unknown(),
            "readCollaboration" => self
                .collaboration
                .read_instructions(id.unwrap_or("undefined")),
            "saveInstructions" => self.collaboration.save_instructions(input, now),
            _ => Err(CoreError::domain(
                "METHOD_NOT_FOUND",
                "Unknown core operation",
            )),
        }
    }
}
pub fn document_with_title(title: &str) -> Result<String> {
    let title = js_trim(title);
    if title.is_empty() {
        return Err(CoreError::domain(
            "INVALID_INPUT",
            "title must be a non-empty string",
        ));
    }
    let title = if utf16_len(title) > 100 {
        String::from_utf16_lossy(&title.encode_utf16().take(100).collect::<Vec<_>>())
    } else {
        title.to_string()
    };
    Ok(format!("# {title}\n\n\n"))
}
