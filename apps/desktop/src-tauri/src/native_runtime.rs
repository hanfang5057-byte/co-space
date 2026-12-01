use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use sysinfo::{Pid, ProcessesToUpdate, System};

const LOCAL_PROTOCOL_VERSION: u64 = 3;

#[derive(Default)]
pub struct UpdateState(Mutex<CoordinatorState>);

#[derive(Default)]
struct CoordinatorState {
    active: bool,
    beginning: bool,
    owns_marker: bool,
    stopped: bool,
    ready: bool,
}

#[derive(Clone)]
pub(crate) struct Endpoint {
    pub host: String,
    pub port: u16,
    runtime_id: String,
    runtime_home: PathBuf,
    pid: u32,
    protocol_version: u64,
}

impl Endpoint {
    pub fn rpc_token(&self) -> Result<String, String> {
        let secrets: Value = serde_json::from_slice(&fs::read(self.runtime_home.join("secrets.json")).map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())?;
        secrets["rpcToken"].as_str().map(str::to_string).filter(|token| !token.is_empty()).ok_or_else(|| "CoSpace 服务凭据缺失。".into())
    }
}

pub fn user_home() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or_else(|| "无法确定用户目录".into())
}

fn canonical_path_including_missing_segments(path: &Path) -> PathBuf {
    let mut current = path.to_path_buf();
    let mut missing = Vec::new();
    loop {
        match fs::canonicalize(&current) {
            Ok(mut resolved) => {
                for segment in missing.iter().rev() { resolved.push(segment); }
                return resolved;
            }
            Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => {
                let Some(name) = current.file_name() else { return path.to_path_buf(); };
                missing.push(name.to_os_string());
                let Some(parent) = current.parent() else { return path.to_path_buf(); };
                current = parent.to_path_buf();
            }
            Err(_) => return path.to_path_buf(),
        }
    }
}

fn runtime_home(data_home: &Path) -> PathBuf {
    let canonical = canonical_path_including_missing_segments(data_home);
    let digest = Sha256::digest(canonical.to_string_lossy().as_bytes());
    let profile: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
    let home = user_home().unwrap_or_default();
    #[cfg(target_os = "macos")]
    let app_data = home.join("Library/Application Support");
    #[cfg(target_os = "windows")]
    let app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData/Local"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let app_data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".local/share"));
    app_data.join("CoSpace/local-server/profiles").join(profile)
}

pub fn runtime_home_for(data_home: &Path) -> Result<PathBuf, String> {
    let absolute = if data_home.is_absolute() { data_home.to_path_buf() } else { std::env::current_dir().map_err(|error| error.to_string())?.join(data_home) };
    Ok(runtime_home(&absolute))
}

fn endpoint(data_home: &Path) -> Result<Option<Endpoint>, String> {
    let runtime_home = runtime_home(data_home);
    let endpoint_path = runtime_home.join("endpoint.json");
    let endpoint_value = match fs::read(&endpoint_path) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).map_err(|_| "CoSpace 服务状态无法确认，请先检查运行中的服务。")?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let runtime_id = endpoint_value["runtimeId"].as_str().unwrap_or_default();
    let host = endpoint_value["host"].as_str().unwrap_or_default();
    let port = endpoint_value["port"].as_u64().and_then(|port| u16::try_from(port).ok()).unwrap_or_default();
    let pid = endpoint_value["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok()).unwrap_or_default();
    let protocol_version = endpoint_value["protocolVersion"].as_u64().unwrap_or_default();
    if runtime_id != runtime_home.file_name().and_then(|value| value.to_str()).unwrap_or_default()
        || host != "127.0.0.1" || port == 0 || pid == 0 || endpoint_value["version"].as_str().unwrap_or_default().is_empty()
    { return Ok(None); }
    Ok(Some(Endpoint { host: host.into(), port, runtime_id: runtime_id.into(), runtime_home, pid, protocol_version }))
}

async fn health(endpoint: &Endpoint) -> Result<Value, String> {
    let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_millis(900)).build().map_err(|error| error.to_string())?;
    let url = format!("http://{}:{}/__cospace/health", endpoint.host, endpoint.port);
    let response = client.get(url).send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() { return Err("CoSpace 服务暂时无法连接。".into()); }
    let value = response.json::<Value>().await.map_err(|error| error.to_string())?;
    if value["ready"] != true || value["runtimeId"] != endpoint.runtime_id { return Err("CoSpace 服务状态无法确认。".into()); }
    Ok(value)
}

async fn stop_idle_legacy_daemon(endpoint: &Endpoint) -> Result<(), String> {
    let token = endpoint.rpc_token()?;
    let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().map_err(|error| error.to_string())?;
    let url = format!("http://{}:{}/__cospace/control/stop", endpoint.host, endpoint.port);
    let response = client.post(url).header("content-type", "application/json")
        .header("x-cospace-rpc-token", token).json(&json!({})).send().await
        .map_err(|_| "SERVICE_STATE_UNCERTAIN:旧版 CoSpace 服务未确认退出，未启动新内核。".to_string())?;
    if response.status() == reqwest::StatusCode::CONFLICT {
        return Err("SERVICE_ACTIVE:旧版 CoSpace 仍有 Agent 或文档页面正在使用，请关闭会话后重试。".into());
    }
    if !response.status().is_success() {
        return Err("SERVICE_STATE_UNCERTAIN:旧版 CoSpace 拒绝安全退出，未启动新内核。".into());
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    while process_alive(endpoint.pid) && std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if process_alive(endpoint.pid) {
        return Err("SERVICE_STATE_UNCERTAIN:旧版 CoSpace 未在期限内退出，未启动新内核。".into());
    }
    Ok(())
}

pub fn process_alive(pid: u32) -> bool {
    if pid == 0 { return false; }
    let Ok(mut system) = System::new() else { return true; };
    let process = Pid::from_u32(pid);
    system.refresh_processes(ProcessesToUpdate::Some(&[process]), true);
    system.process(process).is_some()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(hex(&bytes))
}

fn ensure_secrets(runtime_home: &Path) -> Result<Value, String> {
    fs::create_dir_all(runtime_home).map_err(|error| error.to_string())?;
    let path = runtime_home.join("secrets.json");
    match fs::read(&path) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes).map_err(|_| "LOCAL_SERVER_CREDENTIALS_INVALID:CoSpace 服务凭据无法解析。".to_string())?;
            if value["uiToken"].as_str().is_none_or(str::is_empty) || value["rpcToken"].as_str().is_none_or(str::is_empty) {
                return Err("LOCAL_SERVER_CREDENTIALS_INVALID:CoSpace 服务凭据无效。".into());
            }
            #[cfg(unix)]
            { use std::os::unix::fs::PermissionsExt; fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?; }
            Ok(value)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let value = json!({"uiToken":random_token()? ,"rpcToken":random_token()?});
            // Publish only after the complete private file is durable. Opening
            // the final name and then writing lets another launcher parse an
            // empty or partial file before this process finishes the write.
            let staging = runtime_home.join(format!(".secrets-{}-{}.tmp", std::process::id(), random_token()?));
            let result = (|| -> Result<bool, String> {
                let mut file = private_options().open(&staging).map_err(|error| error.to_string())?;
                file.write_all(format!("{}\n", value).as_bytes()).and_then(|_| file.sync_all()).map_err(|error| error.to_string())?;
                drop(file);
                match fs::hard_link(&staging, &path) {
                    Ok(()) => Ok(true),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
                    Err(error) => Err(error.to_string()),
                }
            })();
            let _ = fs::remove_file(&staging);
            if result? { Ok(value) } else { ensure_secrets(runtime_home) }
        }
        Err(error) => Err(error.to_string()),
    }
}

fn file_sha256(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    Ok(hex(&Sha256::digest(bytes)))
}

fn native_name(name: &str) -> String { format!("{name}{}", if cfg!(windows) { ".exe" } else { "" }) }
fn runtime_hashes(home: &Path) -> Result<Value, String> {
    let metadata: Value = serde_json::from_slice(&fs::read(home.join("package.json")).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    if metadata["backend"] != "rust" { return Err("DESKTOP_RUNTIME_BACKEND_UNSUPPORTED:桌面运行包必须使用 Rust 内核。".into()); }
    let mut hashes = serde_json::Map::new();
    let binaries = vec![native_name("daemon"), native_name("mcp"), "package.json".to_string()];
    for name in binaries.into_iter().chain(["web/index.html".into(),"web/app.js".into(),"web/app.css".into()]) { hashes.insert(name.clone(),json!(file_sha256(&home.join(&name))?)); }
    Ok(Value::Object(hashes))
}

fn valid_runtime(home: &Path, version: &str, expected: &Value) -> bool {
    let marker = fs::read(home.join("runtime.json")).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    marker.is_some_and(|marker| marker["version"] == version && marker["protocolVersion"] == LOCAL_PROTOCOL_VERSION && marker["hashes"] == *expected)
        && runtime_hashes(home).is_ok_and(|hashes| hashes == *expected)
}

fn install_runtime(source: &Path, runtime_home: &Path, version: &str) -> Result<PathBuf, String> {
    if version.contains(['/', '\\']) || version.is_empty() { return Err("Desktop 版本号无效。".into()); }
    let metadata: Value = serde_json::from_slice(&fs::read(source.join("package.json")).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    if metadata["version"] != version || metadata["protocolVersion"] != LOCAL_PROTOCOL_VERSION {
        return Err("打包的本地服务版本或协议版本不匹配。".into());
    }
    let expected = runtime_hashes(source)?;
    if metadata["backend"] != "rust" { return Err("DESKTOP_RUNTIME_BACKEND_UNSUPPORTED:桌面运行包必须使用 Rust 内核。".into()); }
    let version_home = runtime_home.join("versions").join(format!("{version}-rust"));
    if valid_runtime(&version_home, version, &expected) { return Ok(version_home); }
    if version_home.exists() { return Err(format!("已安装的 CoSpace runtime {version} 校验失败，已停止启动以保护数据。")); }
    fs::create_dir_all(version_home.parent().ok_or("Runtime 路径无效")?).map_err(|error| error.to_string())?;
    let random = random_token()?;
    let staging = version_home.with_file_name(format!("{version}.staging-{}-{}", std::process::id(), &random[..12]));
    fs::create_dir(&staging).map_err(|error| error.to_string())?;
    let result = (|| {
        fs::create_dir(staging.join("web")).map_err(|error| error.to_string())?;
        let binaries = [native_name("daemon"), native_name("mcp")];
        for name in binaries.iter().map(String::as_str).chain(["package.json"]) { fs::copy(source.join(name), staging.join(name)).map_err(|error| error.to_string())?; }
        for name in ["index.html", "app.js", "app.css"] { fs::copy(source.join("web").join(name), staging.join("web").join(name)).map_err(|error| error.to_string())?; }
        let copied_hashes = runtime_hashes(&staging)?;
        if copied_hashes != expected { return Err("CoSpace runtime 文件完整性校验失败。".into()); }
        let marker = json!({"version":version,"protocolVersion":LOCAL_PROTOCOL_VERSION,"hashes":copied_hashes});
        fs::write(staging.join("runtime.json"), format!("{marker}\n")).map_err(|error| error.to_string())?;
        match fs::rename(&staging, &version_home) {
            Ok(()) => {}
            Err(_error) if version_home.exists() && valid_runtime(&version_home, version, &expected) => {
                let _ = fs::remove_dir_all(&staging);
            }
            Err(error) => return Err(error.to_string()),
        }
        Ok(())
    })();
    if result.is_err() { let _ = fs::remove_dir_all(&staging); }
    result.map(|_| version_home)
}

pub fn native_mcp_binary(data_home: &Path, source: &Path, version: &str) -> Result<PathBuf, String> {
    let home = install_runtime(source, &runtime_home(data_home), version)?;
    Ok(home.join(native_name("mcp")))
}

fn read_lock_pid(path: &Path) -> Result<Option<u32>, String> {
    match fs::read(path) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes).map_err(|_| "CoSpace 启动锁无法解析，请检查服务状态。".to_string())?;
            Ok(value["pid"].as_u64().and_then(|value| u32::try_from(value).ok()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

struct OwnedStartLock { path: PathBuf, nonce: String, file: Option<File> }

impl OwnedStartLock {
    fn release(&mut self) {
        self.file.take();
        remove_owned_lock(&self.path, &self.nonce);
    }
}

impl Drop for OwnedStartLock {
    fn drop(&mut self) { self.release(); }
}

pub async fn ensure_local_daemon(data_home: &Path, source_runtime: &Path, version: &str) -> Result<Endpoint, String> {
    let metadata: Value = serde_json::from_slice(&fs::read(source_runtime.join("package.json")).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    if metadata["backend"] != "rust" { return Err("DESKTOP_RUNTIME_BACKEND_UNSUPPORTED:桌面运行包必须使用 Rust 内核。".into()); }
    ensure_local_daemon_rust(data_home, source_runtime, version).await
}

// New Desktop launches always use the Rust daemon. The only legacy-JS path is
// stop_idle_legacy_daemon, which lets upgrades retire an already-running daemon.
async fn ensure_local_daemon_rust(data_home: &Path, source_runtime: &Path, version: &str) -> Result<Endpoint, String> {
    let runtime_home = runtime_home(data_home);
    let update_marker = runtime_home.join("desktop-update.json");
    if update_marker.exists() { return Err("DESKTOP_UPDATE_IN_PROGRESS:CoSpace 正在更新，请等待桌面应用完成更新后再连接。".into()); }
    let version_home = install_runtime(source_runtime, &runtime_home, version)?;
    let expected_implementation = "rust";
    let _secrets = ensure_secrets(&runtime_home)?;
    let package: Value = serde_json::from_slice(&fs::read(version_home.join("package.json")).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    let data_layout_version = package["dataLayoutVersion"].as_u64().ok_or("桌面数据版本缺失。")?;

    if let Some(current) = endpoint(data_home)? {
        match health(&current).await {
            Ok(status) => {
                if status["implementation"] != expected_implementation {
                    if status["implementation"] != expected_implementation && status["protocolVersion"] == LOCAL_PROTOCOL_VERSION { /* transition under the start lock below */ }
                    else { return Err("DESKTOP_SERVICE_IMPLEMENTATION_MISMATCH:旧服务仍在运行，请先停止服务。".into()); }
                }
                if status["protocolVersion"] != LOCAL_PROTOCOL_VERSION { return Err("LOCAL_SERVER_PROTOCOL_MISMATCH:CoSpace 服务协议不兼容，请重新打开桌面应用。".into()); }
                if status["implementation"] == expected_implementation && status["version"] == version {
                    super::native_migration::record_healthy_version(data_home, version)?;
                    return Ok(current);
                }
            }
            Err(_) if process_alive(current.pid) => return Err("SERVICE_STATE_UNCERTAIN:CoSpace 服务仍在运行但暂时无法连接，请稍后重试。".into()),
            Err(_) => {
                let path = runtime_home.join("endpoint.json");
                fs::remove_file(path).map_err(|error| error.to_string())?;
            }
        }
    }
    let lock_path = runtime_home.join("start.lock");
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let (lock_file, lock_nonce) = loop {
        if std::time::Instant::now() >= deadline { return Err("LOCAL_SERVER_START_TIMEOUT:CoSpace 正在启动，请稍后重试。".into()); }
        match private_options().open(&lock_path) {
            Ok(mut file) => {
                let nonce = random_token()?;
                let value = json!({"pid":std::process::id(),"nonce":nonce,"startedAt":now_millis()});
                if let Err(error) = file.write_all(value.to_string().as_bytes()).and_then(|_| file.sync_all()) {
                    drop(file); let _ = fs::remove_file(&lock_path); return Err(error.to_string());
                }
                break (file, nonce);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Some(current) = endpoint(data_home)? {
                    if let Ok(status) = health(&current).await {
                        if status["version"] == version && status["protocolVersion"] == LOCAL_PROTOCOL_VERSION && (status["implementation"] == expected_implementation) {
                            super::native_migration::record_healthy_version(data_home, version)?;
                            return Ok(current);
                        }
                        if status["implementation"] != expected_implementation && status["protocolVersion"] == LOCAL_PROTOCOL_VERSION { tokio::time::sleep(Duration::from_millis(200)).await; continue; }
                        return Err("CoSpace 本地服务版本与桌面不匹配。".into());
                    }
                }
                if let Some(pid) = read_lock_pid(&lock_path)? {
                    if !process_alive(pid) { fs::remove_file(&lock_path).map_err(|error| error.to_string())?; continue; }
                } else { return Err("CoSpace 启动锁无效，请检查服务状态。".into()); }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Err(error) => return Err(error.to_string()),
        }
    };
    let mut start_lock = OwnedStartLock { path: lock_path.clone(), nonce: lock_nonce.clone(), file: Some(lock_file) };

    // A previous launcher can finish its startup and exit between our lock
    // waiter's endpoint check and stale-lock check. Recheck after acquiring
    // the lock so the live core daemon is reused instead of duplicated.
    if let Some(current) = endpoint(data_home)? {
        match health(&current).await {
            Ok(status) if status["version"] == version && status["protocolVersion"] == LOCAL_PROTOCOL_VERSION && (status["implementation"] == expected_implementation) => {
                if let Err(error) = super::native_migration::record_healthy_version(data_home, version) {
                    start_lock.release();
                    return Err(error);
                }
                start_lock.release();
                return Ok(current);
            }
            Ok(status) => {
                if status["implementation"] != expected_implementation && status["protocolVersion"] == LOCAL_PROTOCOL_VERSION {
                    if let Err(error) = stop_idle_legacy_daemon(&current).await { start_lock.release(); return Err(error); }
                } else {
                    start_lock.release();
                    return Err("CoSpace 本地服务版本与桌面不匹配。".into());
                }
            }
            Err(_) if process_alive(current.pid) => {
                start_lock.release();
                return Err("SERVICE_STATE_UNCERTAIN:CoSpace 服务仍在运行但暂时无法连接，请稍后重试。".into());
            }
            Err(_) => {
                let endpoint_path = runtime_home.join("endpoint.json");
                if endpoint_path.exists() {
                    if let Err(error) = fs::remove_file(endpoint_path) { start_lock.release(); return Err(error.to_string()); }
                }
            }
        }
    }

    super::native_migration::backup_before_version_change(data_home, version, data_layout_version)?;

    let log_path = runtime_home.join("daemon.log");
    let log = OpenOptions::new().create(true).append(true).open(&log_path).map_err(|error| error.to_string())?;
    let stderr = log.try_clone().map_err(|error| error.to_string())?;
    let mut command = Command::new(version_home.join(native_name("daemon")));
    command
        .env("COSPACE_DATA_HOME", data_home)
        .env("COSPACE_RUNTIME_HOME", &runtime_home)
        .env("COSPACE_VERSION_HOME", &version_home)
        .env("COSPACE_PACKAGE_VERSION", version)
        .env("COSPACE_NATIVE_MANAGER", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(stderr));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x00000008 | 0x08000000); // DETACHED_PROCESS | CREATE_NO_WINDOW
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            start_lock.release();
            return Err(format!("CoSpace Local Server 启动失败：{error}"));
        }
    };
    loop {
        if let Some(current) = endpoint(data_home)? {
            match health(&current).await {
                Ok(status) if status["version"] == version && status["protocolVersion"] == LOCAL_PROTOCOL_VERSION && (status["implementation"] == expected_implementation) => {
                    if let Err(error) = super::native_migration::record_healthy_version(data_home, version) {
                        remove_owned_lock(&lock_path, &lock_nonce);
                        return Err(error);
                    }
                    start_lock.release();
                    return Ok(current);
                },
                Ok(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    start_lock.release();
                    return Err("新启动的 CoSpace 服务协议或版本不匹配。".into());
                },
                Err(_) if !process_alive(current.pid) => {
                    let _ = child.try_wait();
                    start_lock.release();
                    return Err("LOCAL_SERVER_START_FAILED:CoSpace 服务启动后意外退出，请检查 daemon.log。".into());
                }
                Err(_) => {}
            }
        }
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            start_lock.release();
            return Err(format!("LOCAL_SERVER_START_FAILED:CoSpace 服务启动后退出（{status}），请检查 daemon.log。"));
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            start_lock.release();
            return Err("LOCAL_SERVER_START_TIMEOUT:CoSpace 服务未能及时启动，请检查 daemon.log。".into());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

fn remove_owned_lock(path: &Path, nonce: &str) {
    if let Ok(bytes) = fs::read(path) {
        if serde_json::from_slice::<Value>(&bytes).ok().and_then(|value| value["nonce"].as_str().map(str::to_string)).as_deref() == Some(nonce) {
            let _ = fs::remove_file(path);
        }
    }
}

fn now_millis() -> u128 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() }

pub async fn service_status(data_home: &Path) -> Result<Value, String> {
    let Some(endpoint) = endpoint(data_home)? else {
        return Ok(json!({"running":false,"compatible":false,"version":null,"activeMcpClients":0,"activeUiSessions":0}));
    };
    let health = match health(&endpoint).await {
        Ok(health) => health,
        Err(_) => return Ok(json!({"running":false,"compatible":false,"version":null,"activeMcpClients":0,"activeUiSessions":0})),
    };
    Ok(json!({
        "running": true,
        "compatible": health["protocolVersion"] == LOCAL_PROTOCOL_VERSION && endpoint.protocol_version == LOCAL_PROTOCOL_VERSION,
        "version": health["version"],
        "activeMcpClients": health["activeMcpClients"].as_u64().unwrap_or(0),
        "activeUiSessions": health["activeUiSessions"].as_u64().unwrap_or(0)
    }))
}

async fn drain(endpoint: &Endpoint, action: &str) -> Result<Value, String> {
    let secrets: Value = fs::read(endpoint.runtime_home.join("secrets.json"))
        .map_err(|error| format!("CoSpace 服务凭据无法读取：{error}"))
        .and_then(|bytes| serde_json::from_slice(&bytes).map_err(|_| "CoSpace 服务凭据无法解析。".to_string()))?;
    let rpc_token = secrets["rpcToken"].as_str().filter(|value| !value.is_empty()).ok_or("CoSpace 服务凭据缺失。")?;
    let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().map_err(|error| error.to_string())?;
    let url = format!("http://{}:{}/__cospace/control/drain", endpoint.host, endpoint.port);
    let response = client.post(url)
        .header("content-type", "application/json")
        .header("x-cospace-rpc-token", rpc_token)
        .json(&json!({"action":action}))
        .send().await.map_err(|error| error.to_string())?;
    let status = response.status();
    let body = response.json::<Value>().await.map_err(|error| error.to_string())?;
    if !status.is_success() || !body.get("error").unwrap_or(&Value::Null).is_null() {
        return Err(body["error"]["message"].as_str().unwrap_or("本地服务拒绝此操作。").to_string());
    }
    Ok(body["result"].clone())
}

fn create_private(path: &Path) -> std::io::Result<File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn create_marker(path: &Path, contents: &Value) -> std::io::Result<()> {
    if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
    let mut file = create_private(path)?;
    let result = file.write_all(serde_json::to_string(contents).unwrap_or_default().as_bytes()).and_then(|_| file.sync_all());
    if result.is_err() {
        drop(file);
        let _ = fs::remove_file(path);
    }
    result
}

fn remove_owned(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub async fn update_request(data_home: &Path, version: &str, state: &UpdateState, action: &str) -> Result<Value, String> {
    let endpoint = endpoint(data_home)?.ok_or_else(|| "CoSpace 服务未运行，请重新打开桌面应用。".to_string())?;
    let marker_path = endpoint.runtime_home.join("desktop-update.json");
    let lock_path = endpoint.runtime_home.join("start.lock");
    match action {
        "begin" => {
            {
                let mut current = state.0.lock().map_err(|_| "更新状态不可用")?;
                if current.active || current.beginning { return Err("更新已在进行中。".into()); }
                current.beginning = true;
            }
            let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
            let mut lock = match create_private(&lock_path) {
                Ok(lock) => lock,
                Err(error) => {
                    let mut current = state.0.lock().map_err(|_| "更新状态不可用")?;
                    current.beginning = false;
                    return Err(if error.kind() == std::io::ErrorKind::AlreadyExists { "CoSpace 正在启动或更新，请稍后重试。".to_string() } else { error.to_string() });
                }
            };
            let lock_content = json!({"pid":std::process::id(),"nonce":nonce.to_string(),"startedAt":now_millis()});
            if let Err(error) = lock.write_all(serde_json::to_string(&lock_content).unwrap_or_default().as_bytes()).and_then(|_| lock.sync_all()) {
                drop(lock);
                let _ = remove_owned(&lock_path);
                let mut current = state.0.lock().map_err(|_| "更新状态不可用")?;
                current.beginning = false;
                return Err(error.to_string());
            }
            if let Err(error) = create_marker(&marker_path, &json!({"pid":std::process::id(),"version":version,"startedAt":now_millis()})) {
                drop(lock);
                let _ = remove_owned(&lock_path);
                let mut current = state.0.lock().map_err(|_| "更新状态不可用")?;
                current.beginning = false;
                return Err(if error.kind() == std::io::ErrorKind::AlreadyExists { "CoSpace 正在更新，请等待桌面应用完成更新后再连接。".into() } else { error.to_string() });
            }
            state.0.lock().map_err(|_| "更新状态不可用")?.owns_marker = true;
            let started = drain(&endpoint, "start").await;
            if let Err(error) = started {
                let cancelled = drain(&endpoint, "cancel").await.is_ok();
                if cancelled {
                    let _ = remove_owned(&marker_path);
                    state.0.lock().map_err(|_| "更新状态不可用")?.owns_marker = false;
                }
                drop(lock);
                let _ = remove_owned(&lock_path);
                let mut current = state.0.lock().map_err(|_| "更新状态不可用")?;
                current.beginning = false;
                return Err(error);
            }
            drop(lock);
            remove_owned(&lock_path)?;
            let mut current = state.0.lock().map_err(|_| "更新状态不可用")?;
            current.beginning = false;
            current.active = true;
            Ok(started.unwrap_or(Value::Null))
        }
        "status" => {
            {
                let current = state.0.lock().map_err(|_| "更新状态不可用")?;
                if !current.active || current.stopped { return Err("没有正在等待的更新。".into()); }
            }
            drain(&endpoint, "status").await
        }
        "cancel" => {
            let active = {
                let current = state.0.lock().map_err(|_| "更新状态不可用")?;
                if current.beginning { return Err("更新正在准备，请稍后重试。".into()); }
                if current.stopped { return Err("服务已停止，请重新打开 CoSpace 恢复。".into()); }
                current.active
            };
            if active { drain(&endpoint, "cancel").await?; }
            let mut current = state.0.lock().map_err(|_| "更新状态不可用")?;
            if current.owns_marker {
                remove_owned(&marker_path)?;
                current.owns_marker = false;
            }
            current.active = false;
            Ok(Value::Null)
        }
        "finish" => {
            {
                let current = state.0.lock().map_err(|_| "更新状态不可用")?;
                if !current.active || current.stopped { return Err("没有正在等待的更新。".into()); }
            }
            let result = drain(&endpoint, "finish").await?;
            state.0.lock().map_err(|_| "更新状态不可用")?.stopped = true;
            let endpoint_path = endpoint.runtime_home.join("endpoint.json");
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while std::time::Instant::now() < deadline {
                if !endpoint_path.exists() {
                    let mut current = state.0.lock().map_err(|_| "更新状态不可用")?;
                    current.ready = true;
                    return Ok(result);
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err("本地服务未能及时停止，更新未安装。".into())
        }
        _ => Err("无效的更新操作。".into()),
    }
}

pub async fn recover_desktop_update(data_home: &Path, version: &str, source_runtime: &Path) -> Result<bool, String> {
    let runtime_home = runtime_home(data_home);
    let marker_path = runtime_home.join("desktop-update.json");
    let marker: Value = match fs::read(&marker_path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "UPDATE_RECOVERY_REQUIRED:更新状态无法读取，请保留数据并联系支持。".to_string())?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.to_string()),
    };
    let marker_pid = marker["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok()).filter(|pid| *pid > 0)
        .ok_or("UPDATE_RECOVERY_REQUIRED:更新状态无效，请保留数据并联系支持。")?;
    if marker["version"].as_str().is_none() { return Err("UPDATE_RECOVERY_REQUIRED:更新状态无效，请保留数据并联系支持。".into()); }
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while process_alive(marker_pid) {
        if std::time::Instant::now() >= deadline { return Err("DESKTOP_UPDATE_IN_PROGRESS:另一个 CoSpace 更新仍在进行。".into()); }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let layout_metadata: Value = serde_json::from_slice(&fs::read(source_runtime.join("package.json")).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    let layout_version = layout_metadata["dataLayoutVersion"].as_u64().ok_or("本地服务数据版本缺失。")?;
    if crate::native_migration::read_data_layout(data_home)? > layout_version {
        return Err("DATA_LAYOUT_MISMATCH:现有数据来自更新的版本，无法启动。".into());
    }

    fs::create_dir_all(&runtime_home).map_err(|error| error.to_string())?;
    let lock_path = runtime_home.join("start.lock");
    if lock_path.exists() {
        let old_contents = fs::read(&lock_path).map_err(|error| error.to_string())?;
        let old_lock: Value = serde_json::from_slice(&old_contents).map_err(|_| "UPDATE_RECOVERY_BUSY:启动锁无法确认，请检查 CoSpace 状态。".to_string())?;
        if old_lock["pid"].as_u64() != Some(u64::from(marker_pid)) || fs::read(&lock_path).map_err(|error| error.to_string())? != old_contents {
            return Err("UPDATE_RECOVERY_BUSY:另一个 CoSpace 正在启动。".into());
        }
        fs::remove_file(&lock_path).map_err(|error| error.to_string())?;
    }
    let mut lock = private_options().open(&lock_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists { "UPDATE_RECOVERY_BUSY:CoSpace 正在启动或恢复更新，请稍后重试。".into() }
        else { error.to_string() }
    })?;
    let lock_json = json!({"pid":std::process::id(),"nonce":random_token()? ,"startedAt":now_millis()});
    if let Err(error) = lock.write_all(lock_json.to_string().as_bytes()).and_then(|_| lock.sync_all()) {
        drop(lock); let _ = fs::remove_file(&lock_path); return Err(error.to_string());
    }

    let result = async {
        if let Some(current) = endpoint(data_home)? {
            match health(&current).await {
                Ok(status) => {
                    if status["version"] != version { return Err("DESKTOP_SERVICE_VERSION_MISMATCH:旧版服务仍在运行，请先断开 Agent 并停止旧服务。".into()); }
                    drain(&current, "cancel").await?;
                }
                Err(_) if process_alive(current.pid) => return Err("UPDATE_RECOVERY_UNCERTAIN:无法确认旧服务已停止，请关闭 CoSpace 后检查。".into()),
                Err(_) => return Err("UPDATE_RECOVERY_UNCERTAIN:无法确认旧服务已停止，请关闭 CoSpace 后检查。".into()),
            }
        }
        fs::remove_file(&marker_path).map_err(|error| error.to_string())?;
        Ok(true)
    }.await;
    drop(lock);
    let _ = fs::remove_file(&lock_path);
    result
}

pub fn update_ready(state: &UpdateState) -> bool {
    state.0.lock().map(|current| current.ready).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::sync::MutexGuard;

    static TEST_HOME_LOCK: Mutex<()> = Mutex::new(());

    struct TestHome {
        path: PathBuf,
        saved: Vec<(&'static str, Option<OsString>)>,
        _guard: MutexGuard<'static, ()>,
    }

    impl TestHome {
        fn new(label: &str) -> Self {
            let guard = TEST_HOME_LOCK.lock().unwrap_or_else(|error| error.into_inner());
            let path = std::env::temp_dir().join(format!("cospace-runtime-test-{label}-{}-{}", std::process::id(), now_millis()));
            fs::create_dir_all(&path).unwrap();
            let saved = ["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_DATA_HOME"]
                .into_iter()
                .map(|key| (key, std::env::var_os(key)))
                .collect();
            for key in ["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_DATA_HOME"] { std::env::set_var(key, &path); }
            Self { path, saved, _guard: guard }
        }
    }

    impl Drop for TestHome {
        fn drop(&mut self) {
            for (key, value) in &self.saved {
                if let Some(value) = value { std::env::set_var(key, value); }
                else { std::env::remove_var(key); }
            }
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn concurrent_launchers_publish_one_complete_credentials_file() {
        let home = TestHome::new("credentials-race");
        for attempt in 0..10 {
            let runtime = home.path.join(format!("runtime-{attempt}"));
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(16));
            let workers: Vec<_> = (0..16).map(|_| {
                let barrier = barrier.clone();
                let runtime = runtime.clone();
                std::thread::spawn(move || { barrier.wait(); ensure_secrets(&runtime) })
            }).collect();
            let values: Vec<_> = workers.into_iter().map(|worker| worker.join().unwrap().unwrap()).collect();
            assert!(values.iter().all(|value| value == &values[0]));
            assert_ne!(values[0]["uiToken"], values[0]["rpcToken"]);
            assert_eq!(fs::read_dir(&runtime).unwrap().count(), 1);
            #[cfg(unix)]
            { use std::os::unix::fs::PermissionsExt; assert_eq!(fs::metadata(runtime.join("secrets.json")).unwrap().permissions().mode() & 0o777, 0o600); }
        }
    }

    #[test]
    #[ignore = "subprocess entry point for the credential race test"]
    fn credentials_child_process() {
        let root = PathBuf::from(std::env::var_os("COSPACE_TEST_CREDENTIALS_ROOT").expect("test root required"));
        let pid = std::process::id();
        fs::write(root.join(format!("ready-{pid}")), b"").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while !root.join("start").exists() {
            assert!(std::time::Instant::now() < deadline, "parent did not start test");
            std::thread::sleep(Duration::from_millis(5));
        }
        let credentials = ensure_secrets(&root.join("runtime")).unwrap();
        let digest = hex(&Sha256::digest(serde_json::to_vec(&credentials).unwrap()));
        fs::write(root.join(format!("result-{pid}")), digest).unwrap();
    }

    #[test]
    fn concurrent_processes_share_one_complete_credentials_file() {
        let home = TestHome::new("credentials-process-race");
        let root = home.path.join("race");
        fs::create_dir_all(&root).unwrap();
        let executable = std::env::current_exe().unwrap();
        let mut children: Vec<_> = (0..8).map(|_| {
            Command::new(&executable)
                .args(["--ignored", "--exact", "native_runtime::tests::credentials_child_process"])
                .env("COSPACE_TEST_CREDENTIALS_ROOT", &root)
                .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap()
        }).collect();
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while fs::read_dir(&root).unwrap().filter_map(Result::ok).filter(|item| item.file_name().to_string_lossy().starts_with("ready-")).count() != children.len() {
            if std::time::Instant::now() >= deadline {
                for child in &mut children { let _ = child.kill(); let _ = child.wait(); }
                panic!("credential race workers failed to start");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        fs::write(root.join("start"), b"").unwrap();
        for child in children {
            let output = child.wait_with_output().unwrap();
            assert!(output.status.success(), "credential worker failed: {}", String::from_utf8_lossy(&output.stdout));
        }
        let results: Vec<_> = fs::read_dir(&root).unwrap().filter_map(Result::ok)
            .filter(|item| item.file_name().to_string_lossy().starts_with("result-"))
            .map(|item| fs::read_to_string(item.path()).unwrap()).collect();
        assert_eq!(results.len(), 8);
        assert!(results.iter().all(|value| value == &results[0]));
        assert_eq!(fs::read_dir(root.join("runtime")).unwrap().count(), 1);
    }

    fn runtime_fixture(home: &Path, version: &str) -> PathBuf {
        let source = home.join("source-runtime");
        fs::create_dir_all(source.join("web")).unwrap();
        fs::write(source.join("daemon.cjs"), r#"
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const runtimeHome = process.env.COSPACE_RUNTIME_HOME;
const endpointFile = path.join(runtimeHome, 'endpoint.json');
const version = process.env.COSPACE_PACKAGE_VERSION;
const server = http.createServer((request, response) => {
  if (request.url === '/__cospace/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ready: true, runtimeId: path.basename(runtimeHome), version, protocolVersion: 3, implementation: 'js', activeMcpClients: 0, activeUiSessions: 0 }));
    return;
  }
  if (request.url === '/__cospace/control/stop' && request.method === 'POST') {
    const secrets = JSON.parse(fs.readFileSync(path.join(runtimeHome, 'secrets.json'), 'utf8'));
    if (request.headers['x-cospace-rpc-token'] !== secrets.rpcToken || !String(request.headers['content-type'] || '').startsWith('application/json')) {
      response.writeHead(401); response.end(); return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ result: { stopping: true } }));
    setTimeout(() => server.close(() => { try { fs.unlinkSync(endpointFile); } catch {} process.exit(0); }), 30);
    return;
  }
  if (request.url === '/__cospace/control/drain') {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const action = JSON.parse(body).action;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: { draining: action === 'start' || action === 'status', activeMcpClients: 0, activeUiSessions: 0, inFlight: 0 } }));
      if (action === 'finish') setTimeout(() => {
        server.close(() => {
          try { fs.unlinkSync(endpointFile); } catch {}
          process.exit(0);
        });
        server.closeAllConnections();
      }, 50);
    });
    return;
  }
  response.writeHead(404);
  response.end();
});
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(endpointFile, JSON.stringify({ host: '127.0.0.1', port: server.address().port, runtimeId: path.basename(runtimeHome), pid: process.pid, protocolVersion: 3, version }));
});
process.on('SIGTERM', () => {
  try { fs.unlinkSync(endpointFile); } catch {}
  server.close();
  server.closeAllConnections();
  process.exit(0);
});
"#).unwrap();
        fs::write(source.join("web/index.html"), "index").unwrap();
        fs::write(source.join("web/app.js"), "app").unwrap();
        fs::write(source.join("web/app.css"), "style").unwrap();
        fs::write(source.join(native_name("daemon")), b"native-daemon-fixture").unwrap();
        fs::write(source.join(native_name("mcp")), b"native-mcp-fixture").unwrap();
        fs::write(source.join("package.json"), json!({
            "version": version,
            "protocolVersion": LOCAL_PROTOCOL_VERSION,
            "dataLayoutVersion": 4,
            "backend": "rust"
        }).to_string()).unwrap();
        source
    }

    #[test]
    fn installed_runtime_is_versioned_and_rejects_modified_assets() {
        let home = std::env::temp_dir().join(format!("cospace-runtime-integrity-{}-{}", std::process::id(), now_millis()));
        let source = runtime_fixture(&home, "0.2.1-test");
        let runtime_home = home.join("managed-runtime");
        let installed = install_runtime(&source, &runtime_home, "0.2.1-test").unwrap();
        let expected = runtime_hashes(&source).unwrap();
        assert!(valid_runtime(&installed, "0.2.1-test", &expected));
        assert!(install_runtime(&source, &runtime_home, "0.2.2-test").unwrap_err().contains("版本"));
        fs::write(installed.join("web/app.js"), "modified").unwrap();
        assert!(!valid_runtime(&installed, "0.2.1-test", &expected));
        assert!(install_runtime(&source, &runtime_home, "0.2.1-test").is_err());
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn stale_update_marker_and_lock_are_recovered_after_owner_exit() {
        let home = TestHome::new("update-recovery");
        let version = "0.2.1-test";
        let data_home = home.path.join("profile");
        fs::create_dir_all(&data_home).unwrap();
        let source = runtime_fixture(&home.path, version);
        let runtime_home = runtime_home(&data_home);
        fs::create_dir_all(&runtime_home).unwrap();
        let dead_pid = u32::MAX - 10;
        fs::write(runtime_home.join("desktop-update.json"), json!({"pid":dead_pid,"version":version}).to_string()).unwrap();
        fs::write(runtime_home.join("start.lock"), json!({"pid":dead_pid,"nonce":"stale"}).to_string()).unwrap();

        let recovered = tauri::async_runtime::block_on(recover_desktop_update(&data_home, version, &source)).unwrap();
        assert!(recovered);
        assert!(!runtime_home.join("desktop-update.json").exists());
        assert!(!runtime_home.join("start.lock").exists());
    }

    #[test]
    fn update_state_starts_closed_and_lock_cleanup_checks_ownership() {
        let home = std::env::temp_dir().join(format!("cospace-runtime-lock-{}-{}", std::process::id(), now_millis()));
        fs::create_dir_all(&home).unwrap();
        let lock = home.join("start.lock");
        fs::write(&lock, json!({"nonce":"owner-a"}).to_string()).unwrap();
        let state = UpdateState::default();
        assert!(!update_ready(&state));
        remove_owned_lock(&lock, "owner-b");
        assert!(lock.exists());
        remove_owned_lock(&lock, "owner-a");
        assert!(!lock.exists());
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    #[ignore = "requires separately built native daemon and MCP binaries"]
    fn native_daemon_uses_existing_manager_lock_health_and_drain() {
        let binary = PathBuf::from(std::env::var_os("COSPACE_TEST_RUST_DAEMON").expect("native daemon path required"));
        let home = TestHome::new("native-backend");
        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = home.path.join("profile");
        fs::create_dir_all(&data).unwrap();
        let version = "0.2.1-test";
        let source = runtime_fixture(&home.path, version);
        fs::write(source.join("package.json"),json!({"version":version,"protocolVersion":LOCAL_PROTOCOL_VERSION,"dataLayoutVersion":4,"backend":"rust"}).to_string()).unwrap();
        fs::copy(&binary,source.join(native_name("daemon"))).unwrap();
        let mcp_source=PathBuf::from(std::env::var_os("COSPACE_TEST_RUST_MCP").expect("native MCP path required"));
        fs::copy(&mcp_source,source.join(native_name("mcp"))).unwrap();
        let barrier=std::sync::Arc::new(std::sync::Barrier::new(2));
        let endpoints:Vec<_>=(0..2).map(|_|{let barrier=barrier.clone();let data=data.clone();let source=source.clone();std::thread::spawn(move||{barrier.wait();tauri::async_runtime::block_on(ensure_local_daemon_rust(&data,&source,version))})}).collect::<Vec<_>>().into_iter().map(|thread|thread.join().unwrap().unwrap()).collect();
        assert_eq!(endpoints[0].pid,endpoints[1].pid);
        assert!(!endpoints[0].runtime_home.join("start.lock").exists());
        let js_source=runtime_fixture(&home.path.join("js"),version);
        fs::write(js_source.join("package.json"),json!({"version":version,"protocolVersion":LOCAL_PROTOCOL_VERSION,"dataLayoutVersion":4,"backend":"javascript"}).to_string()).unwrap();
        let mismatch=tauri::async_runtime::block_on(ensure_local_daemon(&data,&js_source,version)).err().unwrap();
        assert!(mismatch.contains("DESKTOP_RUNTIME_BACKEND_UNSUPPORTED"));
        assert_eq!(tauri::async_runtime::block_on(health(&endpoints[0])).unwrap()["implementation"],"rust");
        if let Some(mcp) = std::env::var_os("COSPACE_TEST_RUST_MCP") {
            use std::io::{BufRead, BufReader};
            let installed_mcp=native_mcp_binary(&data,&source,version).unwrap();
            assert_ne!(installed_mcp,PathBuf::from(mcp));
            let mut child=Command::new(installed_mcp)
                .env("COSPACE_DESKTOP_MCP_URL",format!("http://{}:{}/",endpoints[0].host,endpoints[0].port))
                .env("COSPACE_DESKTOP_MCP_RPC_TOKEN",endpoints[0].rpc_token().unwrap())
                .env("COSPACE_DESKTOP_MCP_VERSION",version)
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
            let mut input=child.stdin.take().unwrap();
            let mut output=BufReader::new(child.stdout.take().unwrap());
            writeln!(input,"{}",json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}})).unwrap();
            let mut line=String::new(); output.read_line(&mut line).unwrap();
            let initialized:Value=serde_json::from_str(&line).unwrap();assert_eq!(initialized["result"]["serverInfo"]["name"],"CoSpace");
            writeln!(input,"{}",json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}})).unwrap();
            line.clear();output.read_line(&mut line).unwrap();let tools:Value=serde_json::from_str(&line).unwrap();assert_eq!(tools["result"]["tools"].as_array().unwrap().len(),10);
            let health=tauri::async_runtime::block_on(health(&endpoints[0])).unwrap();assert_eq!(health["activeMcpClients"],1);
            drop(input);assert!(child.wait().unwrap().success());
        }
        let installed_mcp=native_mcp_binary(&data,&source,version).unwrap();
        fs::write(&installed_mcp,b"tampered").unwrap();
        assert!(native_mcp_binary(&data,&source,version).is_err(),"modified native runtime must not be executed");
        let state=UpdateState::default();
        let started=tauri::async_runtime::block_on(update_request(&data,version,&state,"begin")).unwrap();
        assert_eq!(started["draining"],true);
        tauri::async_runtime::block_on(update_request(&data,version,&state,"finish")).unwrap();
        assert!(update_ready(&state));
        let deadline=std::time::Instant::now()+Duration::from_secs(5);
        while process_alive(endpoints[0].pid) && std::time::Instant::now()<deadline {std::thread::sleep(Duration::from_millis(50));}
        assert!(!process_alive(endpoints[0].pid));
        assert!(!endpoints[0].runtime_home.join("endpoint.json").exists());

        // Upgrade an idle legacy JS daemon through its authenticated graceful
        // stop route, then verify the Rust backend owns the same profile.
        let legacy_home = home.path.join("legacy-profile");
        fs::create_dir_all(&legacy_home).unwrap();
        let legacy_source = runtime_fixture(&home.path.join("legacy-source"), version);
        let legacy_runtime = runtime_home(&legacy_home);
        fs::create_dir_all(&legacy_runtime).unwrap();
        ensure_secrets(&legacy_runtime).unwrap();
        let legacy_node = PathBuf::from(std::env::var_os("COSPACE_TEST_NODE").unwrap_or_else(|| "node".into()));
        let mut legacy_child = Command::new(&legacy_node).arg(legacy_source.join("daemon.cjs"))
            .env("COSPACE_RUNTIME_HOME", &legacy_runtime).env("COSPACE_PACKAGE_VERSION", version)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let legacy_deadline = std::time::Instant::now() + Duration::from_secs(5);
        let legacy = loop {
            if let Some(value) = endpoint(&legacy_home).unwrap() { break value; }
            assert!(std::time::Instant::now() < legacy_deadline, "legacy fixture should publish endpoint");
            std::thread::sleep(Duration::from_millis(25));
        };
        assert_eq!(tauri::async_runtime::block_on(health(&legacy)).unwrap()["implementation"], "js");
        let rust_upgrade = runtime_fixture(&home.path.join("rust-upgrade"), version);
        fs::write(rust_upgrade.join("package.json"), json!({"version":version,"protocolVersion":LOCAL_PROTOCOL_VERSION,"dataLayoutVersion":4,"backend":"rust"}).to_string()).unwrap();
        fs::copy(&binary, rust_upgrade.join(native_name("daemon"))).unwrap();
        fs::copy(&mcp_source, rust_upgrade.join(native_name("mcp"))).unwrap();
        let upgraded = tauri::async_runtime::block_on(ensure_local_daemon(&legacy_home, &rust_upgrade, version)).unwrap();
        assert_eq!(tauri::async_runtime::block_on(health(&upgraded)).unwrap()["implementation"], "rust");
        let stop_deadline = std::time::Instant::now() + Duration::from_secs(5);
        while process_alive(legacy.pid) && std::time::Instant::now() < stop_deadline { std::thread::sleep(Duration::from_millis(50)); }
        assert!(!process_alive(legacy.pid), "legacy daemon should exit before Rust starts");
        let _ = tauri::async_runtime::block_on(update_request(&legacy_home, version, &UpdateState::default(), "finish"));
        let _ = legacy_child.wait();
    }

}
