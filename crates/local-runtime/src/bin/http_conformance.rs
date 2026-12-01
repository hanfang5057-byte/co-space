//! Temporary integration harness; not a shipped Desktop daemon.
use cospace_local_runtime::{
    http::{self, HttpState},
    Runtime,
};
use std::{env, future::pending, path::PathBuf};
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let home = PathBuf::from(env::args().nth(1).ok_or("home required")?);
    let runtime = Runtime::start(home).map_err(|e| e.message)?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let state = HttpState::new(
        runtime.client(),
        address,
        "test-ui-token".into(),
        "test-rpc-token".into(),
        "test-runtime".into(),
        "test-version".into(),
    )?
    .with_web_root(PathBuf::from(
        env::args().nth(2).ok_or("web root required")?,
    ));
    println!("{address}");
    http::serve(listener, state, pending()).await?;
    runtime.shutdown();
    Ok(())
}
