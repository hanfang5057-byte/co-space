use jsonc_parser::cst::{CstInputValue, CstRootNode};
use jsonc_parser::{parse_to_serde_value, ParseOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const SKILL_NAME: &str = "cospace-review";

pub fn detect(home: &Path, launcher: &Path, data_home: &Path) -> Value {
    let root = workbuddy_root(home);
    let mcp_config = root.join("mcp.json");
    let skill_dir = root.join("skills").join(SKILL_NAME);
    let detected = mcp_config.exists() || app_candidates(home).iter().any(|path| path.exists()) || root.exists();
    let mcp = inspect_mcp(&mcp_config, launcher, data_home);
    let skill_detected = fs::metadata(skill_dir.join("SKILL.md"))
        .map(|info| info.is_file())
        .unwrap_or(false);

    json!([{
        "id": "workbuddy",
        "name": "WorkBuddy",
        "detected": detected,
        "mcpDetected": mcp["configured"].as_bool().unwrap_or(false),
        "mcpNeedsRepair": mcp["needsRepair"].as_bool().unwrap_or(false),
        "mcpConflict": mcp["conflict"].as_bool().unwrap_or(false),
        "skillDetected": skill_detected
    }])
}

pub fn connect(home: &Path, launcher: &Path, data_home: &Path, skill_source: &Path) -> Result<Value, String> {
    if !app_candidates(home).iter().any(|path| path.exists())
        && !workbuddy_root(home).exists()
    {
        return Err("未检测到 WorkBuddy，暂不能自动接入".into());
    }
    let root = workbuddy_root(home);
    let mcp_config = root.join("mcp.json");
    let skills_dir = root.join("skills");
    let skill_dir = skills_dir.join(SKILL_NAME);
    let skill_path = skill_dir.join("SKILL.md");
    let marker_path = skill_dir.join(".cospace-install.json");
    for path in [&root, &mcp_config, &skills_dir, &skill_dir, &skill_path, &marker_path] {
        reject_symlink(path)?;
    }

    let source = fs::read(skill_source.join("SKILL.md"))
        .map_err(|error| format!("无法读取 CoSpace Skill：{error}"))?;
    let previous = read_optional(&skill_path)?;
    let marker_bytes = read_optional(&marker_path)?;
    let marker = match marker_bytes.as_deref() {
        Some(bytes) => Some(serde_json::from_slice::<Value>(bytes)
            .map_err(|_| "现有 Skill 标记无法解析，请先检查。".to_string())?),
        None => None,
    };
    let digest = sha256(&source);
    if let Some(old) = previous.as_deref() {
        if old != source && marker.as_ref().and_then(|value| value["sha256"].as_str()) != Some(sha256(old).as_str()) {
            return Err("现有协作 Skill 已修改，请先检查后再替换。".into());
        }
    } else if marker_bytes.is_some() {
        return Err("现有协作 Skill 不完整，请先检查。".into());
    } else if skill_dir.exists() && fs::read_dir(&skill_dir).map(|mut entries| entries.next().is_some()).unwrap_or(true) {
        return Err("现有协作 Skill 目录不为空，请先检查。".into());
    }

    let config = mcp_server_config(launcher, data_home);
    let mcp = upsert_mcp(&mcp_config, &config)?;
    let install_result = (|| {
        fs::create_dir_all(&skill_dir).map_err(|error| error.to_string())?;
        for path in [&skills_dir, &skill_dir, &skill_path, &marker_path] {
            reject_symlink(path)?;
        }
        let current = read_optional(&skill_path)?;
        let current_marker = read_optional(&marker_path)?;
        if current != previous || current_marker != marker_bytes {
            return Err("协作 Skill 在接入时发生变化，请重试。".to_string());
        }
        atomic_write(&skill_path, &source, Some(0o600)).map_err(|error| error.to_string())?;
        let marker = serde_json::to_vec_pretty(&json!({"schema":1,"sha256":digest}))
            .map_err(|error| error.to_string())?;
        atomic_write(&marker_path, &[marker.as_slice(), b"\n"].concat(), Some(0o600)).map_err(|error| error.to_string())?;
        Ok::<(), String>(())
    })();
    if let Err(error) = install_result {
        return Err(format!("MCP 已配置，但 WorkBuddy Skill 安装失败：{error}。可再次点击接入重试。"));
    }

    Ok(json!({"id":"workbuddy","mcpPath":mcp.display().to_string(),"skillCount":1,"restartRequired":true}))
}

fn workbuddy_root(home: &Path) -> PathBuf {
    home.join(".workbuddy")
}

fn app_candidates(home: &Path) -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    { vec![PathBuf::from("/Applications/WorkBuddy.app"), home.join("Applications/WorkBuddy.app")] }
    #[cfg(target_os = "windows")]
    {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData/Local"));
        let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("C:\\Program Files"));
        vec![local.join("Programs/WorkBuddy"), program_files.join("WorkBuddy")]
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    { vec![home.join(".local/share/applications/workbuddy.desktop"), PathBuf::from("/usr/share/applications/workbuddy.desktop"), PathBuf::from("/opt/WorkBuddy")] }
}

fn mcp_server_config(launcher: &Path, data_home: &Path) -> Value {
    json!({
        "command": launcher,
        "args": ["--mcp"],
        "env": {
            "COSPACE_DESKTOP_MCP": "1",
            "COSPACE_DESKTOP_HOME": data_home
        }
    })
}

fn is_owned_server(value: &Value, expected: Option<&Value>) -> bool {
    if !value.is_object() { return false; }
    if expected.is_some_and(|expected| value == expected) { return true; }
    let args = value["args"].as_array();
    if args.is_some_and(|args| args.len() == 1 && args[0] == "--mcp")
        && value["env"]["COSPACE_DESKTOP_MCP"] == "1"
        && value["command"].is_string()
    { return true; }
    if value["command"] == "npx" && args.is_some_and(|args| args.len() == 3 && args[0] == "-y" && args[1] == "@hanfang5057/co-space@latest" && args[2] == "mcp") {
        return true;
    }
    let command = value["command"].as_str().unwrap_or("").replace('\\', "/");
    let executable = command.rsplit('/').next().unwrap_or("");
    let entry = args.and_then(|args| (args.len() == 1).then(|| args[0].as_str()).flatten()).unwrap_or("").replace('\\', "/");
    (executable.eq_ignore_ascii_case("cospace-node") || executable.eq_ignore_ascii_case("cospace-node.exe"))
        && entry.ends_with("/desktop/mcp-entry.bundle.cjs")
}

fn inspect_mcp(path: &Path, launcher: &Path, data_home: &Path) -> Value {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return json!({"configured":false,"needsRepair":false,"conflict":false}),
        Err(_) => return json!({"configured":false,"needsRepair":false,"conflict":true}),
    };
    let config = match parse_root(&String::from_utf8_lossy(&bytes)) {
        Ok(value) => value,
        Err(_) => return json!({"configured":false,"needsRepair":false,"conflict":true}),
    };
    let servers = match config.get("mcpServers") {
        None => return json!({"configured":false,"needsRepair":false,"conflict":false}),
        Some(value) if value.is_object() => value,
        Some(_) => return json!({"configured":false,"needsRepair":false,"conflict":true}),
    };
    let Some(entry) = servers.get("cospace") else { return json!({"configured":false,"needsRepair":false,"conflict":false}); };
    if !is_owned_server(entry, None) { return json!({"configured":false,"needsRepair":false,"conflict":true}); }
    let matches = entry["command"] == launcher.to_string_lossy().as_ref()
        && entry["args"] == json!(["--mcp"])
        && entry["env"]["COSPACE_DESKTOP_MCP"] == "1"
        && entry["env"]["COSPACE_DESKTOP_HOME"] == data_home.to_string_lossy().as_ref();
    let executable = matches && launcher.is_file();
    json!({"configured":executable,"needsRepair":!executable,"conflict":false})
}

fn parse_root(source: &str) -> Result<Value, String> {
    let value = parse_to_serde_value::<Value>(source, &ParseOptions::default()).map_err(|error| error.to_string())?;
    if !value.is_object() { return Err("配置根值必须是对象".into()); }
    Ok(value)
}

fn upsert_mcp(path: &Path, expected: &Value) -> Result<PathBuf, String> {
    reject_symlink(path)?;
    let source_bytes = read_optional(path)?;
    let existed = source_bytes.is_some();
    let source = source_bytes.as_ref().map(|bytes| String::from_utf8_lossy(bytes).into_owned()).unwrap_or_else(|| "{}\n".into());
    let parsed = parse_root(&source).map_err(|_| format!("WorkBuddy MCP 配置无法解析：{}", path.display()))?;
    if let Some(servers) = parsed.get("mcpServers") {
        if !servers.is_object() { return Err(format!("WorkBuddy 配置中的 mcpServers 不是对象：{}", path.display())); }
        if let Some(entry) = servers.get("cospace") {
            if !is_owned_server(entry, Some(expected)) {
                return Err("WorkBuddy 已有不同的 cospace 配置，请先检查后再接入。".into());
            }
        }
    }

    let root = CstRootNode::parse(&source, &ParseOptions::default()).map_err(|error| format!("WorkBuddy MCP 配置无法解析：{error}"))?;
    let object = root.object_value_or_create().ok_or_else(|| format!("WorkBuddy MCP 配置无法解析：{}", path.display()))?;
    let servers = object.object_value_or_create("mcpServers").ok_or_else(|| format!("WorkBuddy 配置中的 mcpServers 不是对象：{}", path.display()))?;
    let input = cst_input(expected);
    if let Some(entry) = servers.get("cospace") { entry.set_value(input); }
    else { servers.append("cospace", input); }
    let updated = root.to_string();
    if updated == source { return Ok(path.to_path_buf()); }

    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|error| error.to_string())?; }
    reject_symlink(path)?;
    let current = read_optional(path)?;
    if (existed && current.as_deref() != source_bytes.as_deref()) || (!existed && current.is_some()) {
        return Err("WorkBuddy 配置在接入时发生变化，请重试。".into());
    }
    let mode = current_mode(path).unwrap_or(0o600);
    if existed {
        let backup = unique_path(path, "cospace-backup");
        atomic_write(&backup, source.as_bytes(), Some(mode)).map_err(|error| error.to_string())?;
    }
    atomic_write(path, updated.as_bytes(), Some(mode)).map_err(|error| error.to_string())?;
    Ok(path.to_path_buf())
}

fn reject_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(format!("拒绝修改符号链接：{}", path.display())),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn atomic_write(path: &Path, content: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    let temporary = unique_path(path, "tmp");
    let mut file = private_create(&temporary, mode)?;
    let result = file.write_all(content).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    #[cfg(unix)]
    if let Some(parent) = path.parent() { File::open(parent)?.sync_all()?; }
    Ok(())
}

fn private_create(path: &Path, mode: Option<u32>) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode.unwrap_or(0o600));
    }
    let file = options.open(path)?;
    #[cfg(not(unix))]
    if let Some(mode) = mode { let _ = mode; }
    Ok(file)
}

fn current_mode(path: &Path) -> Option<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path).ok().map(|metadata| metadata.permissions().mode() & 0o777)
    }
    #[cfg(not(unix))]
    { let _ = path; None }
}

fn unique_path(path: &Path, suffix: &str) -> PathBuf {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    path.with_file_name(format!(".{name}.{suffix}-{}-{now}", std::process::id()))
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn cst_input(value: &Value) -> CstInputValue {
    match value {
        Value::Null => CstInputValue::Null,
        Value::Bool(value) => CstInputValue::Bool(*value),
        Value::Number(value) => CstInputValue::Number(value.to_string()),
        Value::String(value) => CstInputValue::String(value.clone()),
        Value::Array(values) => CstInputValue::Array(values.iter().map(cst_input).collect()),
        Value::Object(values) => CstInputValue::Object(values.iter().map(|(key, value)| (key.clone(), cst_input(value))).collect()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn updates_jsonc_while_preserving_comments_and_other_servers() {
        let source = "{\n  // keep this comment\n  \"mcpServers\": {\n    \"other\": {\"command\": \"other-agent\"},\n  },\n}\n";
        let root = CstRootNode::parse(source, &ParseOptions::default()).unwrap();
        let object = root.object_value_or_create().unwrap();
        let servers = object.object_value_or_create("mcpServers").unwrap();
        servers.append("cospace", cst_input(&json!({"command":"/Applications/CoSpace","args":["--mcp"],"env":{"COSPACE_DESKTOP_MCP":"1","COSPACE_DESKTOP_HOME":"/tmp/cospace"}})));
        let result = root.to_string();
        assert!(result.contains("// keep this comment"));
        assert!(result.contains("\"other-agent\""));
        assert!(result.contains("\"cospace\""));
    }

    #[test]
    fn refuses_an_unowned_cospace_entry() {
        let dir = std::env::temp_dir().join(format!("cospace-workbuddy-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let config = dir.join("mcp.json");
        fs::write(&config, r#"{"mcpServers":{"cospace":{"command":"other"}}}"#).unwrap();
        let expected = json!({"command":"/Applications/CoSpace","args":["--mcp"],"env":{"COSPACE_DESKTOP_MCP":"1","COSPACE_DESKTOP_HOME":"/tmp/cospace"}});
        assert!(upsert_mcp(&config, &expected).unwrap_err().contains("已有不同的 cospace 配置"));
        let _ = fs::remove_dir_all(&dir);
    }
}
