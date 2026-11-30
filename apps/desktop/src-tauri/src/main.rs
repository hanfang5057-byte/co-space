#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

mod native_runtime;
mod native_migration;
mod workbuddy;

struct TrustedOrigin(Mutex<Option<Url>>);
struct PendingUpdate(Mutex<Option<(Update, Vec<u8>)>>);

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn app_resources(context: &tauri::Context<tauri::Wry>) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let environment = tauri::utils::Env::default();
    Ok(tauri::utils::platform::resource_dir(context.package_info(), &environment)?)
}

fn node_binary() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let executable = tauri::utils::platform::current_exe()?;
    let directory = executable.parent().ok_or("应用路径无效")?;
    Ok(directory.join(if cfg!(windows) {
        "cospace-node.exe"
    } else {
        "cospace-node"
    }))
}

// The installed app is the MCP launcher. For AppImage this keeps the image
// mounted until Node's MCP stdio adapter exits.
fn run_mcp(context: tauri::Context<tauri::Wry>) -> Result<i32, Box<dyn std::error::Error>> {
    let resources = app_resources(&context)?;
    let data_home = desktop_home()?;
    let migration = migration_paths()?;
    if !migration.1.exists() { return Err("请先打开 CoSpace 桌面应用并完成本地空间设置。".into()); }
    let version = context.package_info().version.to_string();
    let node = node_binary()?;
    let runtime = resources.join("desktop/runtime");
    let service = tauri::async_runtime::block_on(async {
        native_runtime::recover_desktop_update(&data_home, &version, &runtime).await?;
        native_runtime::ensure_local_daemon(&data_home, &runtime, &version, &node).await
    })?;
    let status = Command::new(node)
        .arg(resources.join("desktop/mcp-entry.bundle.cjs"))
        .env("COSPACE_DESKTOP_MCP_URL", format!("http://{}:{}/", service.host, service.port))
        .env("COSPACE_DESKTOP_MCP_RPC_TOKEN", service.rpc_token()?)
        .env("COSPACE_DESKTOP_MCP_VERSION", version)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()?;
    Ok(status.code().unwrap_or(1))
}

fn trusted_window(window: &tauri::WebviewWindow) -> Result<Url, String> {
    let url = window.url().map_err(|e| e.to_string())?;
    let state = window.state::<TrustedOrigin>();
    let expected = state.0.lock().map_err(|_| "窗口状态不可用")?;
    let allowed = expected.as_ref().ok_or("桌面页面尚未就绪")?;
    if url.scheme() != allowed.scheme()
        || url.host_str() != allowed.host_str()
        || url.port() != allowed.port()
    {
        return Err("不允许此页面执行更新".into());
    }
    Ok(url)
}

fn trusted_local_or_service(window: &tauri::WebviewWindow) -> Result<Url, String> {
    let url = window.url().map_err(|error| error.to_string())?;
    let expected = window.state::<TrustedOrigin>().0.lock().map_err(|_| "窗口状态不可用")?.clone();
    if let Some(expected) = expected {
        if url.scheme() == expected.scheme() && url.host_str() == expected.host_str() && url.port_or_known_default() == expected.port_or_known_default() { return Ok(url); }
    } else if url.scheme() == "tauri" && url.host_str() == Some("localhost") {
        return Ok(url);
    } else if is_tauri_dev_server(&url) {
        return Ok(url);
    }
    Err("不允许此页面执行本地操作".into())
}

fn is_tauri_dev_server(url: &Url) -> bool {
    #[cfg(debug_assertions)]
    {
        return url.scheme() == "http"
            && url.host_str().is_some_and(|host| matches!(host, "localhost" | "127.0.0.1"))
            && url.port().is_some();
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = url;
        false
    }
}

fn desktop_home() -> Result<PathBuf, String> {
    let path = if let Some(value) = std::env::var_os("COSPACE_DESKTOP_HOME") {
        PathBuf::from(value)
    } else {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .ok_or("无法确定用户目录")?;
        home.join(".cospace").join("desktop")
    };
    if path.is_absolute() { Ok(path) } else { std::env::current_dir().map(|cwd| cwd.join(path)).map_err(|error| error.to_string()) }
}

fn migration_paths() -> Result<(PathBuf, PathBuf), String> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).ok_or("无法确定用户目录")?;
    let source = std::env::var_os("COSPACE_WEB_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".cospace").join("webapp"));
    let destination = desktop_home()?;
    let absolute = |path: PathBuf| -> Result<PathBuf, String> {
        if path.is_absolute() { Ok(path) } else { std::env::current_dir().map(|cwd| cwd.join(path)).map_err(|error| error.to_string()) }
    };
    Ok((absolute(source)?, absolute(destination)?))
}

fn set_trusted_origin(window: &tauri::WebviewWindow, url: &str) -> Result<Url, String> {
    let url = Url::parse(url).map_err(|error| error.to_string())?;
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.port().is_none() { return Err("CoSpace 本地服务地址无效。".into()); }
    *window.state::<TrustedOrigin>().0.lock().map_err(|_| "窗口状态不可用")? = Some(url.clone());
    Ok(url)
}

fn runtime_data_layout_version(runtime: &Path) -> Result<u64, String> {
    let metadata: serde_json::Value = serde_json::from_slice(&std::fs::read(runtime.join("package.json")).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    metadata["dataLayoutVersion"].as_u64().ok_or_else(|| "本地服务数据版本缺失。".into())
}

fn app_launcher() -> Result<PathBuf, String> {
    #[cfg(target_os = "linux")]
    if let Some(image) = std::env::var_os("APPIMAGE") {
        return Ok(PathBuf::from(image));
    }
    tauri::utils::platform::current_exe().map_err(|error| error.to_string())
}

async fn open_local_service(
    window: Option<&tauri::WebviewWindow>,
    app: &tauri::AppHandle,
    data_home: &Path,
) -> Result<Url, String> {
    let resources = app.path().resource_dir().map_err(|error| error.to_string())?;
    let runtime = resources.join("desktop/runtime");
    let version = app.package_info().version.to_string();
    let node = node_binary().map_err(|error| error.to_string())?;
    native_runtime::recover_desktop_update(data_home, &version, &runtime).await?;
    let service = native_runtime::ensure_local_daemon(data_home, &runtime, &version, &node).await?;
    let address = format!("http://{}:{}/", service.host, service.port);
    if let Some(window) = window {
        let current = window.url().map_err(|error| error.to_string())?;
        let destination = set_trusted_origin(window, &address)?;
        let same_origin = current.scheme() == destination.scheme()
            && current.host_str() == destination.host_str()
            && current.port_or_known_default() == destination.port_or_known_default();
        if !same_origin { window.navigate(destination.clone()).map_err(|error| error.to_string())?; }
        Ok(destination)
    } else {
        Url::parse(&address).map_err(|error| error.to_string())
    }
}

#[tauri::command]
fn detect_workbuddy(
    window: tauri::WebviewWindow,
    _app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    trusted_window(&window)?;
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or("无法确定用户目录")?;
    let data_home = desktop_home()?;
    Ok(workbuddy::detect(&home, &app_launcher()?, &data_home))
}

#[tauri::command]
async fn desktop_migration_status(window: tauri::WebviewWindow, app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    trusted_local_or_service(&window)?;
    let (source, destination) = migration_paths()?;
    let status = native_migration::status(&source, &destination);
    if !status["required"].as_bool().unwrap_or(true) {
        open_local_service(Some(&window), &app, &destination).await?;
    }
    Ok(status)
}

#[tauri::command]
async fn desktop_complete_migration(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    action: String,
    source_home: Option<String>,
) -> Result<serde_json::Value, String> {
    trusted_local_or_service(&window)?;
    let (_legacy_home, data_home) = migration_paths()?;
    let resources = app.path().resource_dir().map_err(|error| error.to_string())?;
    let runtime = resources.join("desktop/runtime");
    let data_layout_version = runtime_data_layout_version(&runtime)?;
    match action.as_str() {
        "migrate" => {
            let source = source_home.ok_or("INVALID_DESTINATION:请填写旧数据目录。")?;
            let source = PathBuf::from(source);
            let source_runtime = native_runtime::runtime_home_for(&source)?;
            let destination_runtime = native_runtime::runtime_home_for(&data_home)?;
            let destination_for_migration = data_home.clone();
            tauri::async_runtime::spawn_blocking(move || native_migration::migrate(&source, &destination_for_migration, &source_runtime, &destination_runtime, data_layout_version))
                .await.map_err(|error| error.to_string())??;
        }
        "new" => {
            if data_home.exists() { return Err("DESTINATION_EXISTS:桌面数据目录已存在，未覆盖现有数据。".into()); }
            if let Some(parent) = data_home.parent() { std::fs::create_dir_all(parent).map_err(|error| error.to_string())?; }
            #[cfg(unix)]
            { use std::os::unix::fs::DirBuilderExt; let mut builder = std::fs::DirBuilder::new(); builder.mode(0o700).create(&data_home).map_err(|error| error.to_string())?; }
            #[cfg(not(unix))]
            std::fs::create_dir(&data_home).map_err(|error| error.to_string())?;
        }
        _ => return Err("INVALID_MIGRATION_CHOICE:请选择迁移旧数据或创建新空间。".into()),
    }
    open_local_service(Some(&window), &app, &data_home).await?;
    Ok(serde_json::json!({"ready":true}))
}

#[tauri::command]
fn connect_workbuddy(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    id: String,
) -> Result<serde_json::Value, String> {
    trusted_window(&window)?;
    if id != "workbuddy" {
        return Err("不支持的 Agent".into());
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or("无法确定用户目录")?;
    let data_home = desktop_home()?;
    let resources = app.path().resource_dir().map_err(|error| error.to_string())?;
    let packaged_skill = resources.join("desktop").join("skill");
    let skill_source = if packaged_skill.join("SKILL.md").is_file() {
        packaged_skill
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src/agent/skill")
    };
    workbuddy::connect(&home, &app_launcher()?, &data_home, &skill_source)
}

#[tauri::command]
async fn prepare_update(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<Option<String>, String> {
    trusted_window(&window)?;
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPIMAGE").is_none() {
        return Err("此 Linux 安装包请使用包管理器或手动安装更新。".into());
    }
    *app.state::<PendingUpdate>()
        .0
        .lock()
        .map_err(|_| "更新状态不可用")? = None;
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    let Some(update) = update else {
        return Ok(None);
    };
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;
    let version = update.version.clone();
    *app.state::<PendingUpdate>()
        .0
        .lock()
        .map_err(|_| "更新状态不可用")? = Some((update, bytes));
    Ok(Some(version))
}

#[tauri::command]
async fn install_prepared_update(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<(), String> {
    trusted_window(&window)?;
    if !native_runtime::update_ready(&app.state::<native_runtime::UpdateState>()) {
        return Err("本地服务尚未安全停止，不能安装更新。".into());
    }
    let update = app
        .state::<PendingUpdate>()
        .0
        .lock()
        .map_err(|_| "更新状态不可用")?
        .take()
        .ok_or("没有已验证的更新")?;
    update.0.install(&update.1).map_err(|e| e.to_string())?;
    app.restart();
}

#[tauri::command]
async fn desktop_service_status(window: tauri::WebviewWindow) -> Result<serde_json::Value, String> {
    trusted_window(&window)?;
    native_runtime::service_status(&desktop_home()?).await
}

#[tauri::command]
async fn desktop_update_request(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    action: String,
) -> Result<serde_json::Value, String> {
    trusted_window(&window)?;
    let version = app.package_info().version.to_string();
    native_runtime::update_request(&desktop_home()?, &version, &app.state::<native_runtime::UpdateState>(), &action).await
}

#[tauri::command]
async fn save_export(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    name: String,
    bytes: Vec<u8>,
) -> Result<bool, String> {
    trusted_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = app.dialog().file().set_file_name(&name);
        let Some(path) = dialog.blocking_save_file() else {
            return Ok(true);
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        std::fs::write(path, bytes).map_err(|error| error.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn main() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--mcp")) {
        match run_mcp(app_context()) {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("CoSpace MCP: {error}");
                std::process::exit(1);
            }
        }
    }
    tauri::Builder::default()
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("navigation-guard")
                .on_navigation(|webview, url| {
                    let state = webview.try_state::<TrustedOrigin>();
                    let trusted = state.as_ref().and_then(|s| s.0.lock().ok());
                    let allowed = if let Some(Some(origin)) = trusted.as_deref() {
                        url.scheme() == origin.scheme()
                            && url.host_str() == origin.host_str()
                            && url.port_or_known_default() == origin.port_or_known_default()
                    } else {
                        // Tauri loads its bundled startup page before the local
                        // service reports the authenticated workbench origin.
                        url.scheme() == "tauri"
                        || is_tauri_dev_server(url)
                        || (matches!(url.scheme(), "http" | "https")
                            && url.host_str() == Some("tauri.localhost"))
                        || url.as_str() == "about:blank"
                    };
                    allowed
                })
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            save_export,
            detect_workbuddy,
            connect_workbuddy,
            desktop_migration_status,
            desktop_complete_migration,
            desktop_service_status,
            desktop_update_request,
            prepare_update,
            install_prepared_update
        ])
        .setup(|app| {
            app.manage(TrustedOrigin(Mutex::new(None)));
            app.manage(PendingUpdate(Mutex::new(None)));
            app.manage(native_runtime::UpdateState::default());
            Ok(())
        })
        .build(app_context())
        .expect("failed to build CoSpace Tauri application")
        .run(|_, _event| {});
}
