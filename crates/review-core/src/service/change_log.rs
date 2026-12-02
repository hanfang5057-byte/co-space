//! Bounded in-memory change history for cursor-based consumers.
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
};

#[derive(Default)]
pub(super) struct ChangeLog {
    cursor: Cell<u64>,
    events: RefCell<VecDeque<Value>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_capacity_and_reset_boundaries() {
        let log = ChangeLog::default();
        assert_eq!(
            log.changes_after(Some(0)),
            json!({"reset":false,"cursor":0,"events":[]})
        );
        assert_eq!(log.changes_after(None)["reset"], true);
        for i in 1..=512 {
            log.publish("doc", Some(i), &["content"], false);
        }
        let full = log.changes_after(Some(0));
        assert_eq!(full["reset"], false);
        assert_eq!(full["events"].as_array().unwrap().len(), 512);
        assert_eq!(full["events"][0]["cursor"], 1);
        log.publish("doc", None, &["document.deleted"], true);
        assert_eq!(
            log.changes_after(Some(0)),
            json!({"reset":true,"cursor":513,"events":[]})
        );
        let replay = log.changes_after(Some(1));
        assert_eq!(replay["events"].as_array().unwrap().len(), 512);
        assert_eq!(replay["events"][0]["cursor"], 2);
        assert_eq!(
            replay["events"][511],
            json!({"cursor":513,"documentId":"doc","revision":null,"kinds":["document.deleted"],"deleted":true})
        );
        assert_eq!(log.changes_after(Some(514))["reset"], true);
        assert_eq!(log.changes_after(Some(513))["events"], json!([]));
    }
}

impl ChangeLog {
    pub(super) fn cursor(&self) -> u64 {
        self.cursor.get()
    }

    pub(super) fn publish(&self, id: &str, revision: Option<i64>, kinds: &[&str], deleted: bool) {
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
    pub(super) fn changes_after(&self, cursor: Option<u64>) -> Value {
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
}
