use rusqlite::{backup::Backup, Connection, OpenFlags, OptionalExtension};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DATABASES: [&str; 2] = ["review.sqlite", "collaboration.sqlite"];

pub fn status(source: &Path, destination: &Path) -> serde_json::Value {
    serde_json::json!({
        "required": !destination.exists(),
        "hasLegacy": source.join("review.sqlite").is_file(),
        "sourceHome": source,
    })
}

pub fn migrate(
    source_home: &Path,
    destination_home: &Path,
    source_runtime: &Path,
    destination_runtime: &Path,
    data_layout_version: u64,
) -> Result<serde_json::Value, String> {
    let source = fs::canonicalize(source_home).map_err(|error| error.to_string())?;
    let destination = canonical_with_missing(destination_home)?;
    if source == destination || source.starts_with(&destination) || destination.starts_with(&source) {
        return Err("INVALID_DESTINATION:新旧数据目录不能相同或互相包含。".into());
    }
    let parent = destination.parent().ok_or("INVALID_DESTINATION:目标目录无效。")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let mut runtimes = vec![source_runtime.to_path_buf(), destination_runtime.to_path_buf()];
    runtimes.sort();
    runtimes.dedup();
    let mut locks = Vec::with_capacity(runtimes.len());
    for runtime in runtimes { locks.push(ProfileLock::acquire(&runtime)?); }

    if destination.exists() { return Err("DESTINATION_EXISTS:桌面数据目录已存在，未覆盖现有数据。".into()); }
    let entries = fs::read_dir(&source).map_err(|error| error.to_string())?;
    let allowed: BTreeSet<String> = DATABASES.iter().flat_map(|name| [name.to_string(), format!("{name}-wal"), format!("{name}-shm")]).collect();
    let mut found = BTreeSet::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let metadata = fs::symlink_metadata(entry.path()).map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !metadata.is_file() || metadata.file_type().is_symlink() || !allowed.contains(&name) {
            return Err(format!("UNSUPPORTED_SOURCE_FILE:旧数据目录包含未识别的项目：{name}"));
        }
        found.insert(name);
    }
    if !found.contains("review.sqlite") { return Err("SOURCE_NOT_FOUND:旧数据目录中没有 review.sqlite。".into()); }

    let staging = unique_staging(parent)?;
    let result = (|| {
        for name in DATABASES {
            if found.contains(name) { copy_database(&source.join(name), &staging.join(name))?; }
        }
        if read_data_layout(&staging)? > data_layout_version {
            return Err("DATA_LAYOUT_MISMATCH:旧数据来自不兼容的新版本，未进行导入。".into());
        }
        if destination.exists() { return Err("DESTINATION_EXISTS:桌面数据目录已存在，未覆盖现有数据。".into()); }
        fs::rename(&staging, &destination).map_err(|error| error.to_string())?;
        Ok(serde_json::json!({"source":source,"destination":destination}))
    })();
    if staging.exists() { let _ = fs::remove_dir_all(&staging); }
    drop(locks);
    result
}

struct ProfileLock { path: PathBuf, _file: File }

impl ProfileLock {
    fn acquire(runtime_home: &Path) -> Result<Self, String> {
        fs::create_dir_all(runtime_home).map_err(|error| error.to_string())?;
        let path = runtime_home.join("start.lock");
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists { "PROFILE_BUSY:CoSpace 正在启动或迁移，请关闭相关服务后重试。".into() }
            else { error.to_string() }
        })?;
        let lock_value = serde_json::json!({"pid":std::process::id(),"startedAt":now_millis()});
        if let Err(error) = file.write_all(lock_value.to_string().as_bytes()).and_then(|_| file.sync_all()) {
            drop(file); let _ = fs::remove_file(&path); return Err(error.to_string());
        }
        if runtime_home.join("endpoint.json").exists() {
            drop(file); let _ = fs::remove_file(&path);
            return Err("PROFILE_BUSY:请先关闭旧服务和所有 Agent，再重试迁移。".into());
        }
        Ok(Self { path, _file: file })
    }
}

impl Drop for ProfileLock {
    fn drop(&mut self) { let _ = fs::remove_file(&self.path); }
}

fn canonical_with_missing(path: &Path) -> Result<PathBuf, String> {
    let absolute = if path.is_absolute() { path.to_path_buf() } else { std::env::current_dir().map_err(|error| error.to_string())?.join(path) };
    let mut current = absolute.clone();
    let mut missing = Vec::new();
    loop {
        match fs::canonicalize(&current) {
            Ok(mut base) => { for part in missing.iter().rev() { base.push(part); } return Ok(base); }
            Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => {
                let name = current.file_name().ok_or_else(|| error.to_string())?.to_os_string();
                missing.push(name);
                current = current.parent().ok_or_else(|| error.to_string())?.to_path_buf();
            }
            Err(error) => return Err(error.to_string()),
        }
    }
}

fn unique_staging(parent: &Path) -> Result<PathBuf, String> {
    for _ in 0..8 {
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).map_err(|error| error.to_string())?;
        let suffix: String = random.iter().map(|value| format!("{value:02x}")).collect();
        let candidate = parent.join(format!(".cospace-migration-{}-{suffix}", std::process::id()));
        match fs::create_dir(&candidate) {
            Ok(()) => {
                #[cfg(unix)]
                { use std::os::unix::fs::PermissionsExt; fs::set_permissions(&candidate, fs::Permissions::from_mode(0o700)).map_err(|error| error.to_string())?; }
                return Ok(candidate);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("无法创建数据迁移暂存目录。".into())
}

fn open_read_only(path: &Path) -> Result<Connection, String> {
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|error| error.to_string())?;
    connection.busy_timeout(Duration::from_secs(5)).map_err(|error| error.to_string())?;
    Ok(connection)
}

fn copy_database(source: &Path, destination: &Path) -> Result<(), String> {
    let source_db = open_read_only(source)?;
    let mut destination_db = Connection::open(destination).map_err(|error| error.to_string())?;
    destination_db.busy_timeout(Duration::from_secs(5)).map_err(|error| error.to_string())?;
    Backup::new(&source_db, &mut destination_db).map_err(|error| error.to_string())?
        .run_to_completion(100, Duration::from_millis(5), None).map_err(|error| error.to_string())?;
    drop(destination_db);
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; fs::set_permissions(destination, fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?; }
    let copied = open_read_only(destination)?;
    let integrity: String = copied.pragma_query_value(None, "integrity_check", |row| row.get(0)).map_err(|error| error.to_string())?;
    if integrity != "ok" { return Err("BACKUP_INVALID:备份数据库完整性检查失败。".into()); }
    if table_summary(&source_db)? != table_summary(&copied)? { return Err("SOURCE_CHANGED:旧数据在备份期间发生变化，请关闭旧服务后重试。".into()); }
    Ok(())
}

fn table_summary(connection: &Connection) -> Result<BTreeMap<String, u64>, String> {
    let mut statement = connection.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map_err(|error| error.to_string())?;
    let names = statement.query_map([], |row| row.get::<_, String>(0)).map_err(|error| error.to_string())?;
    let mut summary = BTreeMap::new();
    for name in names {
        let name = name.map_err(|error| error.to_string())?;
        let quoted = format!("\"{}\"", name.replace('"', "\"\""));
        let count: i64 = connection.query_row(&format!("SELECT count(*) FROM {quoted}"), [], |row| row.get(0)).map_err(|error| error.to_string())?;
        summary.insert(name, count.max(0) as u64);
    }
    Ok(summary)
}

pub fn read_data_layout(home: &Path) -> Result<u64, String> {
    let database = home.join("review.sqlite");
    if !database.exists() { return Ok(1); }
    let connection = open_read_only(&database)?;
    let has_table = |name: &str| -> Result<bool, String> {
        connection.query_row("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1", [name], |_| Ok(())).optional().map(|value| value.is_some()).map_err(|error| error.to_string())
    };
    if has_table("cospace_data_layout")? {
        let version: i64 = connection.query_row("SELECT version FROM cospace_data_layout WHERE id=1", [], |row| row.get(0)).map_err(|error| error.to_string())?;
        if version < 1 { return Err("DATA_LAYOUT_INVALID:数据版本标记无效。".into()); }
        Ok(version as u64)
    } else if has_table("collaboration_instructions")? { Ok(2) } else { Ok(1) }
}

pub fn backup_before_version_change(home: &Path, version: &str, layout_version: u64) -> Result<(), String> {
    let layout = read_data_layout(home)?;
    if layout > layout_version { return Err("DATA_LAYOUT_MISMATCH:数据由更新版本创建，当前桌面版本无法安全打开。".into()); }
    let marker_path = home.join("desktop-runtime.json");
    let marker: Option<serde_json::Value> = match fs::read(&marker_path) {
        Ok(bytes) => Some(serde_json::from_slice(&bytes).map_err(|_| "RUNTIME_MARKER_INVALID:桌面数据版本标记无法解析。".to_string())?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.to_string()),
    };
    if marker.as_ref().is_some_and(|value| value["schema"] != 1 || value["version"].as_str().is_none()) {
        return Err("RUNTIME_MARKER_INVALID:桌面数据版本标记无效。".into());
    }
    let databases: Vec<&str> = DATABASES.iter().copied().filter(|name| home.join(name).is_file()).collect();
    if databases.is_empty() || marker.as_ref().and_then(|value| value["version"].as_str()) == Some(version) { return Ok(()); }

    let backup_root = home.join("backups");
    fs::create_dir_all(&backup_root).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; fs::set_permissions(&backup_root, fs::Permissions::from_mode(0o700)).map_err(|error| error.to_string())?; }
    let staging = unique_staging(&backup_root)?;
    let result = (|| {
        for name in &databases { copy_database(&home.join(name), &staging.join(name))?; }
        let previous = marker.as_ref().and_then(|value| value["version"].as_str());
        let metadata = serde_json::json!({"schema":1,"previousVersion":previous,"targetVersion":version,"dataLayoutVersion":layout,"createdAt":now_millis()});
        let mut options = OpenOptions::new(); options.write(true).create_new(true);
        #[cfg(unix)]
        { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let mut file = options.open(staging.join("metadata.json")).map_err(|error| error.to_string())?;
        file.write_all(format!("{metadata}\n").as_bytes()).and_then(|_| file.sync_all()).map_err(|error| error.to_string())?;
        let mut random = [0u8; 6]; getrandom::fill(&mut random).map_err(|error| error.to_string())?;
        let final_path = backup_root.join(format!("{}-{}", now_millis(), random.iter().map(|byte| format!("{byte:02x}")).collect::<String>()));
        fs::rename(&staging, final_path).map_err(|error| error.to_string())?;
        Ok(())
    })();
    if staging.exists() { let _ = fs::remove_dir_all(staging); }
    result
}

pub fn record_healthy_version(home: &Path, version: &str) -> Result<(), String> {
    let target = home.join("desktop-runtime.json");
    let mut random = [0u8; 8]; getrandom::fill(&mut random).map_err(|error| error.to_string())?;
    let suffix: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let temporary = home.join(format!("desktop-runtime.json.{suffix}.tmp"));
    let result = (|| {
        let mut options = OpenOptions::new(); options.write(true).create_new(true);
        #[cfg(unix)]
        { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let mut file = options.open(&temporary).map_err(|error| error.to_string())?;
        file.write_all(format!("{}\n", serde_json::json!({"schema":1,"version":version})).as_bytes())
            .and_then(|_| file.sync_all()).map_err(|error| error.to_string())?;
        fs::rename(&temporary, target).map_err(|error| error.to_string())?;
        Ok(())
    })();
    if temporary.exists() { let _ = fs::remove_file(temporary); }
    result
}

fn now_millis() -> u128 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() }

#[cfg(test)]
mod tests {
    use super::*;

    fn test_home(name: &str) -> PathBuf {
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("cospace-native-migration-{name}-{}-{nonce}", std::process::id()))
    }

    #[test]
    fn migrates_sqlite_snapshot_without_removing_source() {
        let root = test_home("copy");
        let source = root.join("legacy");
        let destination = root.join("desktop").join("profile");
        fs::create_dir_all(&source).unwrap();
        let connection = Connection::open(source.join("review.sqlite")).unwrap();
        connection.execute_batch("CREATE TABLE documents(id TEXT PRIMARY KEY, body TEXT); INSERT INTO documents VALUES ('doc-1', 'kept');").unwrap();
        connection.close().unwrap();

        let result = migrate(&source, &destination, &root.join("runtime-source"), &root.join("runtime-destination"), 4).unwrap();
        assert_eq!(result["source"], fs::canonicalize(&source).unwrap().to_string_lossy().as_ref());
        assert!(source.join("review.sqlite").is_file());
        let copied = open_read_only(&destination.join("review.sqlite")).unwrap();
        let body: String = copied.query_row("SELECT body FROM documents WHERE id='doc-1'", [], |row| row.get(0)).unwrap();
        assert_eq!(body, "kept");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn refuses_unknown_profile_entries_and_keeps_destination_absent() {
        let root = test_home("reject");
        let source = root.join("legacy");
        let destination = root.join("desktop");
        fs::create_dir_all(&source).unwrap();
        Connection::open(source.join("review.sqlite")).unwrap().close().unwrap();
        fs::write(source.join("notes.txt"), "keep").unwrap();

        let result = migrate(&source, &destination, &root.join("runtime-source"), &root.join("runtime-destination"), 4);
        assert!(result.unwrap_err().contains("UNSUPPORTED_SOURCE_FILE"));
        assert!(source.join("notes.txt").exists());
        assert!(!destination.exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn creates_verified_backup_before_version_change_and_records_only_healthy_version() {
        let root = test_home("backup");
        fs::create_dir_all(&root).unwrap();
        let db = Connection::open(root.join("review.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE documents(id TEXT PRIMARY KEY, body TEXT); INSERT INTO documents VALUES ('doc-1', 'safe');").unwrap();
        fs::write(root.join("desktop-runtime.json"), "{\"schema\":1,\"version\":\"0.2.0\"}\n").unwrap();

        backup_before_version_change(&root, "0.2.1", 4).unwrap();
        let backup_root = root.join("backups");
        let backup = fs::read_dir(&backup_root).unwrap().next().unwrap().unwrap().path();
        assert!(backup.join("metadata.json").is_file());
        let copied = open_read_only(&backup.join("review.sqlite")).unwrap();
        let body: String = copied.query_row("SELECT body FROM documents WHERE id='doc-1'", [], |row| row.get(0)).unwrap();
        assert_eq!(body, "safe");

        record_healthy_version(&root, "0.2.1").unwrap();
        let marker: serde_json::Value = serde_json::from_slice(&fs::read(root.join("desktop-runtime.json")).unwrap()).unwrap();
        assert_eq!(marker["version"], "0.2.1");
        assert_eq!(fs::read_dir(&backup_root).unwrap().count(), 1);
        let _ = fs::remove_dir_all(root);
    }
}
