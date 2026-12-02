//! Native Desktop daemon, launched and coordinated by the lifecycle manager.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use cospace_local_runtime::{
    http::{self, HttpState},
    Runtime,
};
use serde_json::{json, Value};
use std::{
    env,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};

fn private_dir(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}
fn write_new_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}
fn secrets(home: &Path) -> Result<(String, String), Box<dyn std::error::Error>> {
    let path = home.join("secrets.json");
    let read = || -> Result<(String, String), Box<dyn std::error::Error>> {
        let value: Value = serde_json::from_slice(&fs::read(&path)?)?;
        let ui = value["uiToken"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Invalid UI token")?
            .to_owned();
        let rpc = value["rpcToken"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Invalid RPC token")?
            .to_owned();
        if ui == rpc {
            return Err("Tokens must be distinct".into());
        }
        Ok((ui, rpc))
    };
    if path.exists() {
        return read();
    }
    let mut bytes = [0u8; 64];
    getrandom::fill(&mut bytes)?;
    let ui = URL_SAFE_NO_PAD.encode(&bytes[..32]);
    let rpc = URL_SAFE_NO_PAD.encode(&bytes[32..]);
    let content = format!("{}\n", json!({"uiToken":ui,"rpcToken":rpc}));
    match write_new_private(&path, content.as_bytes()) {
        Ok(()) => Ok((ui, rpc)),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => read(),
        Err(e) => Err(e.into()),
    }
}
fn endpoint(
    home: &Path,
    address: std::net::SocketAddr,
    version: &str,
    runtime_id: &str,
) -> io::Result<()> {
    let target = home.join("endpoint.json");
    let temporary = home.join(format!("endpoint.json.{}.tmp", std::process::id()));
    let content = format!(
        "{}\n",
        json!({"pid":std::process::id(),"runtimeId":runtime_id,"host":"127.0.0.1","port":address.port(),"version":version,"protocolVersion":3})
    );
    write_new_private(&temporary, content.as_bytes())?;
    if let Err(error) = fs::rename(&temporary, &target) {
        let _ = fs::remove_file(temporary);
        return Err(error);
    }
    Ok(())
}
fn remove_own_endpoint(home: &Path) {
    let path = home.join("endpoint.json");
    if let Ok(content) = fs::read(&path) {
        if let Ok(value) = serde_json::from_slice::<Value>(&content) {
            if value["pid"].as_u64() == Some(u64::from(std::process::id())) {
                let _ = fs::remove_file(path);
            }
        }
    }
}
async fn signal() {
    #[cfg(unix)]
    {
        if let Ok(mut terminate) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! {_=tokio::signal::ctrl_c()=>{},_=terminate.recv()=>{}};
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    if env::var("COSPACE_NATIVE_MANAGER").as_deref() != Ok("1") {
        return Err("Experimental daemon requires a native lifecycle manager".into());
    }
    let data = PathBuf::from(env::var_os("COSPACE_DATA_HOME").ok_or("COSPACE_DATA_HOME required")?);
    let runtime_home =
        PathBuf::from(env::var_os("COSPACE_RUNTIME_HOME").ok_or("COSPACE_RUNTIME_HOME required")?);
    let version_home =
        PathBuf::from(env::var_os("COSPACE_VERSION_HOME").ok_or("COSPACE_VERSION_HOME required")?);
    let version = env::var("COSPACE_PACKAGE_VERSION").unwrap_or_else(|_| "0.0.0".into());
    let runtime_id = runtime_home
        .file_name()
        .ok_or("Invalid runtime home")?
        .to_string_lossy()
        .into_owned();
    private_dir(&data)?;
    private_dir(&runtime_home)?;
    let (ui, rpc) = secrets(&runtime_home)?;
    let runtime = Runtime::start(data).map_err(|e| e.message)?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let state = HttpState::new(
        runtime.client(),
        address,
        ui,
        rpc,
        runtime_id.clone(),
        version.clone(),
    )?
    .with_web_root(version_home.join("web"));
    endpoint(&runtime_home, address, &version, &runtime_id)?;
    let result = http::serve(listener, state, signal()).await;
    remove_own_endpoint(&runtime_home);
    runtime.shutdown();
    result?;
    Ok(())
}
