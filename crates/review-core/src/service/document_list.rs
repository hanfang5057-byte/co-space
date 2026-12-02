//! Document list projection and its process-local title cache.
use crate::{error::Result, text::js_trim};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
};

pub(super) struct DocumentList {
    titles: RefCell<HashMap<String, (i64, String)>>,
    data_version: Cell<i64>,
}

pub(super) fn title(content: &str, id: &str) -> String {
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
impl DocumentList {
    pub(super) fn new(db: &Connection) -> Result<Self> {
        Ok(Self {
            titles: RefCell::new(HashMap::new()),
            data_version: Cell::new(db.query_row("PRAGMA data_version", [], |row| row.get(0))?),
        })
    }

    pub(super) fn remove(&self, id: &str) {
        self.titles.borrow_mut().remove(id);
    }

    pub(super) fn list(&self, db: &Connection, include_title: bool) -> Result<Value> {
        if include_title {
            let version = db.query_row("PRAGMA data_version", [], |row| row.get(0))?;
            if version != self.data_version.get() {
                self.titles.borrow_mut().clear();
                self.data_version.set(version);
            }
        }
        let mut stmt=db.prepare("SELECT id,version,ui_revision,created_at,updated_at,(SELECT COUNT(*) FROM review_suggestions s WHERE s.doc_id=d.id AND s.status IN ('pending','conflicted')) AS pending FROM review_documents d ORDER BY COALESCE(NULLIF(updated_at,''), NULLIF(created_at,'')) DESC, rowid DESC")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })?;
        let mut documents = Vec::new();
        let mut titles = self.titles.borrow_mut();
        let mut present = std::collections::HashSet::new();
        for row in rows {
            let (id, version, revision, created, updated, pending) = row?;
            let mut document = json!({"id":id,"version":version,"revision":revision,"pending":pending,"createdAt":if created.is_empty(){None}else{Some(created)},"updatedAt":if updated.is_empty(){None}else{Some(updated)}});
            if include_title {
                let name = match titles.get(&id) {
                    Some((cached_revision, name)) if *cached_revision == revision => name.clone(),
                    _ => {
                        let content: String = db.query_row(
                            "SELECT content FROM review_documents WHERE id=?",
                            [&id],
                            |r| r.get(0),
                        )?;
                        let name = title(&content, &id);
                        titles.insert(id.clone(), (revision, name.clone()));
                        name
                    }
                };
                document["title"] = json!(name);
                present.insert(id);
            }
            documents.push(document);
        }
        if include_title {
            titles.retain(|id, _| present.contains(id));
        }
        Ok(Value::Array(documents))
    }
}
