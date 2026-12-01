//! Test-only line protocol; not a supported runtime or host API.
use cospace_review_core::{
    collaboration::CollaborationStore, comments::CommentStore, review::ReviewStore,
};
use serde_json::{json, Value};
use std::{
    env,
    io::{self, BufRead},
    path::Path,
};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = env::args().nth(1).ok_or("database path required")?;
    let store = CollaborationStore::open_existing(Path::new(&path))?;
    let review = ReviewStore::open_existing(Path::new(&path))?;
    let comments = CommentStore::open_existing(Path::new(&path))?;
    for line in io::stdin().lock().lines() {
        let line = line?;
        let line = cospace_review_core::json::normalize_unpaired_surrogates(&line);
        let request: Value = serde_json::from_str(&line)?;
        let result = match request["method"].as_str() {
            Some("createDocument") => review.create_document(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("propose") => review.propose(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("updateContent") => review.update_content(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("decide") => review.decide(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("createComment") => comments.create(
                &request["input"],
                request["id"].as_str().unwrap_or("test-id"),
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("deleteComment") => comments.delete(&request["input"]),
            Some("linkSuggestion") => comments.link_suggestion(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("completeProcessing") => comments.complete_processing(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("listComments") => comments.list(request["docId"].as_str().unwrap_or("undefined")),
            Some("prepareSend") => comments.prepare_send(&request["input"]),
            Some("findSend") => comments.find_send(&request["operationId"]),
            Some("finishSend") => comments.finish_send(&request["input"]),
            Some("markInterruptedUnknown") => comments.mark_interrupted_unknown(),
            Some("proposeWithComment") => review.propose_with_comment(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("proposeBatch") => review.propose_batch(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("decideBatch") => review.decide_batch(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            Some("deleteDocument") => {
                review.delete_document(request["docId"].as_str().unwrap_or(""))
            }
            Some("readDocument") => {
                review.read_document(request["docId"].as_str().unwrap_or("undefined"))
            }
            Some("read") => {
                store.read_instructions(request["docId"].as_str().unwrap_or("undefined"))
            }
            Some("save") => store.save_instructions(
                &request["input"],
                request["now"]
                    .as_str()
                    .unwrap_or("2000-01-01T00:00:00.000Z"),
            ),
            _ => return Err("unknown operation".into()),
        };
        let output = match result {
            Ok(value) => json!({"value": value}),
            Err(error)
                if matches!(
                    request["method"].as_str(),
                    Some(
                        "createDocument"
                            | "readDocument"
                            | "propose"
                            | "decide"
                            | "updateContent"
                            | "linkSuggestion"
                            | "completeProcessing"
                            | "markInterruptedUnknown"
                            | "prepareSend"
                            | "proposeWithComment"
                            | "proposeBatch"
                            | "decideBatch"
                            | "deleteDocument"
                            | "listComments"
                            | "createComment"
                            | "deleteComment"
                            | "findSend"
                            | "finishSend"
                    )
                ) =>
            {
                json!({"error":error.as_json()})
            }
            Err(error) => json!({"error":{"code":error.code(),"message":error.to_string()}}),
        };
        println!("{}", serde_json::to_string(&output)?);
    }
    Ok(())
}
