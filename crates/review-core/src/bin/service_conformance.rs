//! Test-only service line protocol; not a production transport.
use cospace_review_core::service::SpaceService;
use serde_json::{json, Value};
use std::{
    env,
    io::{self, BufRead},
    path::Path,
};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let home = env::args().nth(1).ok_or("home required")?;
    let service = SpaceService::open(Path::new(&home))?;
    for line in io::stdin().lock().lines() {
        let req: Value = serde_json::from_str(&line?)?;
        let result = service.invoke(
            req["method"].as_str().unwrap_or(""),
            &req["input"],
            req["now"].as_str().unwrap_or("2000-01-01T00:00:00.000Z"),
            req["uuid"].as_str().unwrap_or("test-uuid"),
        );
        let output = match result {
            Ok(value) => json!({"value":value}),
            Err(error) => {
                json!({"error":error.as_json()})
            }
        };
        println!("{}", serde_json::to_string(&output)?);
    }
    Ok(())
}
