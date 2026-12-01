//! Thin Node-API binding from the DSH host service surface to the shared Rust core.
use cospace_review_core::service::SpaceService;
use napi_derive::napi;
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    path::Path,
};
thread_local! {
 static NEXT:Cell<u32>=const {Cell::new(1)};
 static STORES:RefCell<HashMap<u32,SpaceService>>=RefCell::new(HashMap::new());
}
#[napi]
pub fn open(home: String) -> napi::Result<u32> {
    let store = SpaceService::open(Path::new(&home))
        .map_err(|error| napi::Error::from_reason(error.to_string()))?;
    let id = NEXT.with(|next| {
        let id = next.get();
        next.set(id.checked_add(1).expect("handle limit reached"));
        id
    });
    STORES.with(|stores| stores.borrow_mut().insert(id, store));
    Ok(id)
}
#[napi]
pub fn close(handle: u32) -> bool {
    STORES.with(|stores| stores.borrow_mut().remove(&handle).is_some())
}
#[napi]
pub fn invoke(
    handle: u32,
    method: String,
    input: String,
    now: String,
    uuid: String,
) -> napi::Result<String> {
    let input = cospace_review_core::json::normalize_unpaired_surrogates(&input);
    let input: Value =
        serde_json::from_str(&input).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    STORES.with(|stores|{
  let stores=stores.borrow();let service=stores.get(&handle).ok_or_else(||napi::Error::from_reason("Invalid or closed CoSpace handle"))?;
  let output=match service.invoke(&method,&input,&now,&uuid) {
   Ok(value)=>json!({"value":value}),
   Err(error)=>json!({"error":error.as_json()}),
  };
  serde_json::to_string(&output).map_err(|e|napi::Error::from_reason(e.to_string()))
 })
}
