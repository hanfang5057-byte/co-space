//! SQLite initialization and guarded migration of supported review schemas.
use crate::error::{CoreError, Result};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use std::{path::Path, time::Duration};
const SCHEMA: &str = include_str!("schema-v4.sql");
const TRIGGERS: &str = include_str!("revision-triggers-v4.sql");
const LEGACY: &str = "legacy-collaboration-v1";

fn has_table(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)",
        [name],
        |r| r.get(0),
    )?)
}
fn schema_version(db: &Connection) -> Result<Option<String>> {
    if !has_table(db, "space_meta")? {
        return Ok(None);
    }
    Ok(db
        .query_row("SELECT value FROM space_meta WHERE key='schema'", [], |r| {
            r.get(0)
        })
        .optional()?)
}
fn layout(db: &Connection) -> Result<Option<i64>> {
    if !has_table(db, "cospace_data_layout")? {
        return Ok(None);
    }
    let version: Option<i64> = db
        .query_row(
            "SELECT version FROM cospace_data_layout WHERE id=1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    match version {
        Some(version) if version >= 1 => Ok(Some(version)),
        _ => Err(CoreError::domain(
            "DATA_LAYOUT_MISMATCH",
            "Invalid CoSpace data layout marker",
        )),
    }
}
fn check(db: &Connection) -> Result<bool> {
    let version = schema_version(db)?;
    let layout = layout(db)?;
    if layout.is_some_and(|v| v > 4) {
        return Err(CoreError::domain(
            "DATA_LAYOUT_MISMATCH",
            "CoSpace data was created by a newer runtime",
        ));
    }
    if version.as_deref() == Some("markdown-text-v4") && layout == Some(4) {
        return Ok(true);
    }
    if has_table(db, "review_documents")? || has_table(db, "space_meta")? || layout.is_some() {
        if version.as_deref() == Some("markdown-text-v3") {
            return Ok(false);
        }
        if matches!(
            version.as_deref(),
            Some("markdown-text-v1" | "markdown-text-v2")
        ) {
            return Ok(false);
        }
        return Err(CoreError::with_details(
            "UNSUPPORTED_SCHEMA",
            "Unmarked or unsupported review database; original data was preserved",
            serde_json::json!({"schema":version}),
        ));
    }
    // Never replace unrelated, unrecognized SQLite tables.
    let count: i64 = db.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        [],
        |r| r.get(0),
    )?;
    if count != 0 {
        return Err(CoreError::domain(
            "UNSUPPORTED_SCHEMA",
            "Unmarked or unsupported review database; original data was preserved",
        ));
    }
    Ok(false)
}

/// Create a new v4 database, or open an existing v4 database and import the
/// legacy collaboration database. The caller manages the private home folder.
pub fn initialize(path: &Path, home: Option<&Path>) -> Result<Connection> {
    let mut db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch("PRAGMA foreign_keys=OFF; PRAGMA synchronous=FULL")?;
    {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !check(&tx)? {
            if schema_version(&tx)?.as_deref() == Some("markdown-text-v3") {
                migrate_v3(&tx, path)?;
            } else if matches!(
                schema_version(&tx)?.as_deref(),
                Some("markdown-text-v1" | "markdown-text-v2")
            ) {
                migrate_legacy_review(&tx, path)?;
            } else {
                tx.execute_batch(SCHEMA)?;
                tx.execute_batch(TRIGGERS)?;
                tx.execute(
                    "INSERT INTO space_meta(key,value) VALUES('schema','markdown-text-v4')",
                    [],
                )?;
                tx.execute(
                    "INSERT INTO cospace_data_layout(id,version) VALUES(1,4)",
                    [],
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO cospace_migrations(id) VALUES('sqlite-schema-v4')",
                    [],
                )?;
                validate(&tx)?;
            }
        }
        // Derived index: safe to add to existing v4 databases without changing
        // the data layout or rewriting operation history.
        tx.execute_batch("CREATE INDEX IF NOT EXISTS review_operations_document_idx ON review_operations(CASE WHEN json_valid(result) THEN CASE WHEN json_type(result, '$.content')='text' THEN json_extract(result, '$.id') END END)")?;
        tx.commit()?;
    }
    db.execute_batch("PRAGMA journal_mode=WAL")?;
    if let Some(home) = home {
        migrate_collaboration(&mut db, home)?;
    }
    db.execute_batch("PRAGMA foreign_keys=ON")?;
    Ok(db)
}

fn migrate_collaboration(db: &mut Connection, home: &Path) -> Result<()> {
    let legacy_path = home.join("collaboration.sqlite");
    if !legacy_path.exists() {
        return Ok(());
    }
    let completed: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM cospace_migrations WHERE id=?)",
        [LEGACY],
        |r| r.get(0),
    )?;
    if completed {
        return Ok(());
    }
    let legacy = Connection::open_with_flags(&legacy_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    legacy.busy_timeout(Duration::from_secs(5))?;
    if !has_table(&legacy, "collaboration_instructions")?
        || !has_table(&legacy, "collaboration_operations")?
    {
        return Err(CoreError::domain(
            "DATA_MIGRATION_INVALID",
            "Legacy collaboration database has an unsupported schema",
        ));
    }
    legacy.execute_batch("BEGIN")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let completed: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM cospace_migrations WHERE id=?)",
        [LEGACY],
        |r| r.get(0),
    )?;
    if !completed {
        let mut stmt = legacy
            .prepare("SELECT scope,content,version,updated_at FROM collaboration_instructions")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        for row in rows {
            let (scope, content, version, updated) = row?;
            tx.execute("INSERT OR IGNORE INTO collaboration_instructions(scope,content,version,updated_at) VALUES(?,?,?,?)",params![scope,content,version,updated])?;
        }
        let mut stmt =
            legacy.prepare("SELECT id,fingerprint,result FROM collaboration_operations")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for row in rows {
            let (id, fp, result) = row?;
            tx.execute("INSERT OR IGNORE INTO collaboration_operations(id,fingerprint,result) VALUES(?,?,?)",params![id,fp,result])?;
        }
        tx.execute("INSERT INTO cospace_migrations(id) VALUES(?)", [LEGACY])?;
    }
    tx.commit()?;
    legacy.execute_batch("COMMIT")?;
    Ok(())
}

fn validate(db: &Connection) -> Result<()> {
    let violations: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)",
        [],
        |r| r.get(0),
    )?;
    if violations {
        return Err(CoreError::domain(
            "DATA_MIGRATION_INVALID",
            "Foreign key validation failed after migration",
        ));
    }
    let integrity: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if integrity != "ok" {
        return Err(CoreError::domain(
            "DATA_MIGRATION_INVALID",
            "SQLite integrity validation failed after migration",
        ));
    }
    Ok(())
}
fn verified_backup(db: &Connection, path: &Path, suffix: &str) -> Result<()> {
    let backup_path =
        std::path::PathBuf::from(format!("{}.{}.bak", path.to_string_lossy(), suffix));
    if !backup_path.exists() {
        let source = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        source.busy_timeout(Duration::from_secs(5))?;
        let result = source.execute("VACUUM INTO ?", [backup_path.to_string_lossy().as_ref()]);
        if let Err(error) = result {
            if !backup_path.exists() {
                return Err(error.into());
            }
        }
    }
    let backup = Connection::open_with_flags(&backup_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let integrity: String = backup.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if integrity != "ok" {
        return Err(CoreError::domain(
            "DATA_MIGRATION_INVALID",
            "Migration backup failed integrity validation",
        ));
    }
    for table in ["review_documents", "review_suggestions", "space_comments"] {
        let count = |conn: &Connection| -> Result<i64> {
            if has_table(conn, table)? {
                Ok(conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?)
            } else {
                Ok(0)
            }
        };
        if count(db)? != count(&backup)? {
            return Err(CoreError::domain(
                "DATA_MIGRATION_INVALID",
                "Migration backup row counts do not match the source database",
            ));
        }
    }
    Ok(())
}
fn migrate_v3(db: &Connection, path: &Path) -> Result<()> {
    verified_backup(db, path, "pre-v4")?;
    let has_revision:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('review_documents') WHERE name='ui_revision')",[],|r|r.get(0))?;
    if !has_revision {
        db.execute_batch("ALTER TABLE review_documents ADD COLUMN ui_revision INTEGER NOT NULL DEFAULT 0 CHECK(typeof(ui_revision)='integer' AND ui_revision >= 0)")?;
    }
    for name in [
        "review_documents_revision",
        "review_suggestions_revision_insert",
        "review_suggestions_revision_update",
        "review_suggestions_revision_delete",
        "space_comments_revision_insert",
        "space_comments_revision_update",
        "space_comments_revision_delete",
        "comment_results_revision_insert",
        "comment_results_revision_update",
        "comment_results_revision_delete",
    ] {
        db.execute_batch(&format!("DROP TRIGGER IF EXISTS {name}"))?;
    }
    db.execute_batch(TRIGGERS)?;
    db.execute(
        "UPDATE space_meta SET value='markdown-text-v4' WHERE key='schema'",
        [],
    )?;
    if has_table(db, "cospace_data_layout")? {
        db.execute("UPDATE cospace_data_layout SET version=4 WHERE id=1", [])?;
    } else {
        db.execute_batch("CREATE TABLE cospace_data_layout (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL); INSERT INTO cospace_data_layout VALUES(1,4)")?;
    }
    if !has_table(db, "cospace_migrations")? {
        db.execute_batch("CREATE TABLE cospace_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)")?;
    }
    db.execute(
        "INSERT OR IGNORE INTO cospace_migrations(id) VALUES('sqlite-schema-v4')",
        [],
    )?;
    validate(db)?;
    Ok(())
}

const OLD_TABLES: &[&str] = &[
    "review_documents",
    "review_suggestions",
    "review_operations",
    "review_changes",
    "space_comments",
    "space_comment_sends",
    "space_comment_completions",
    "space_comment_results",
    "collaboration_instructions",
    "collaboration_operations",
    "cospace_migrations",
    "space_comment_processing",
];
fn snapshot_column(db: &Connection, table: &str, column: &str) -> Result<bool> {
    Ok(db.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM pragma_table_info('old_{table}') WHERE name=?)"),
        [column],
        |r| r.get(0),
    )?)
}
fn copy_old(db: &Connection, table: &str, cols: &[(&str, Option<&str>)]) -> Result<()> {
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name=?)",
        [format!("old_{table}")],
        |r| r.get(0),
    )?;
    if !exists {
        return Ok(());
    }
    let mut expressions = Vec::new();
    for (col, default) in cols {
        if snapshot_column(db, table, col)? {
            expressions.push(match default {
                Some(value) => format!("COALESCE(\"{col}\",{value})"),
                None => format!("\"{col}\""),
            });
        } else if let Some(value) = default {
            expressions.push((*value).to_string());
        } else {
            return Err(CoreError::domain(
                "DATA_MIGRATION_INVALID",
                "Legacy database is missing required columns",
            ));
        }
    }
    let names = cols
        .iter()
        .map(|(col, _)| format!("\"{col}\""))
        .collect::<Vec<_>>()
        .join(",");
    db.execute_batch(&format!(
        "INSERT INTO \"{table}\" ({names}) SELECT {} FROM temp.\"old_{table}\"",
        expressions.join(",")
    ))
    .map_err(|_| CoreError::domain("DATA_MIGRATION_INVALID", "Invalid legacy database rows"))?;
    Ok(())
}
fn validate_result_ids(db: &Connection, table: &str) -> Result<()> {
    let invalid:bool=db.query_row(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE CASE WHEN json_valid(suggestion_ids)=0 THEN 1 WHEN json_type(suggestion_ids)!='array' THEN 1 ELSE EXISTS(SELECT 1 FROM json_each(suggestion_ids) WHERE type!='integer' OR value<=0 OR value>9007199254740991) END)"),[],|r|r.get(0))?;
    if invalid {
        return Err(CoreError::domain(
            "DATA_MIGRATION_INVALID",
            "Comment suggestion IDs are invalid",
        ));
    }
    Ok(())
}
fn migrate_legacy_review(db: &Connection, path: &Path) -> Result<()> {
    verified_backup(db, path, "pre-v3")?;
    validate_legacy_source(db)?;
    for name in OLD_TABLES {
        if has_table(db, name)? {
            db.execute_batch(&format!(
                "CREATE TEMP TABLE \"old_{name}\" AS SELECT * FROM main.\"{name}\""
            ))?;
        }
    }
    for name in OLD_TABLES
        .iter()
        .copied()
        .chain(["space_meta", "cospace_data_layout"])
    {
        if has_table(db, name)? {
            db.execute_batch(&format!("DROP TABLE main.\"{name}\""))?;
        }
    }
    db.execute_batch(SCHEMA)?;
    type ColumnSpec<'a> = (&'a str, Option<&'a str>);
    type TableSpec<'a> = (&'a str, &'a [ColumnSpec<'a>]);
    let specs: &[TableSpec<'_>] = &[
        (
            "review_documents",
            &[
                ("id", None),
                ("version", None),
                ("content", None),
                ("created_at", Some("''")),
                ("updated_at", Some("''")),
                ("ui_revision", Some("0")),
            ],
        ),
        (
            "review_suggestions",
            &[
                ("id", None),
                ("doc_id", None),
                ("status", None),
                ("base_version", None),
                ("from_pos", None),
                ("to_pos", None),
                ("expected", None),
                ("replacement", None),
                ("before_context", None),
                ("after_context", None),
                ("created_order", None),
                ("author", Some("'Agent'")),
                ("created_at", Some("''")),
                ("explanation", Some("''")),
            ],
        ),
        (
            "review_operations",
            &[("id", None), ("fingerprint", None), ("result", None)],
        ),
        (
            "review_changes",
            &[
                ("doc_id", None),
                ("version", None),
                ("from_pos", None),
                ("to_pos", None),
                ("inserted_length", None),
                ("suggestion_order", Some("0")),
            ],
        ),
        (
            "space_comment_sends",
            &[
                ("id", None),
                ("fingerprint", None),
                ("session_id", None),
                ("doc_id", None),
                ("payload", None),
                ("status", None),
                ("error", Some("NULL")),
            ],
        ),
        (
            "space_comments",
            &[
                ("id", None),
                ("doc_id", None),
                ("quote", None),
                ("body", None),
                ("from_pos", None),
                ("to_pos", None),
                ("doc_version", None),
                ("status", None),
                ("request_id", Some("NULL")),
                ("context_before", Some("''")),
                ("context_after", Some("''")),
                ("created_at", Some("NULL")),
            ],
        ),
        (
            "space_comment_completions",
            &[
                ("id", None),
                ("fingerprint", None),
                ("doc_id", None),
                ("result", None),
                ("created_at", None),
            ],
        ),
        (
            "space_comment_results",
            &[
                ("comment_id", None),
                ("doc_id", None),
                ("suggestion_ids", None),
                ("operation_id", None),
                ("updated_at", None),
                ("status", Some("'processed'")),
                ("reason", Some("NULL")),
            ],
        ),
        (
            "collaboration_instructions",
            &[
                ("scope", None),
                ("content", None),
                ("version", None),
                ("updated_at", None),
            ],
        ),
        (
            "collaboration_operations",
            &[("id", None), ("fingerprint", None), ("result", None)],
        ),
    ];
    for (table, columns) in specs {
        copy_old(db, table, columns)?;
    }
    let old_migrations: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_temp_master WHERE name='old_cospace_migrations')",
        [],
        |r| r.get(0),
    )?;
    if old_migrations {
        db.execute_batch(
            "INSERT OR IGNORE INTO cospace_migrations(id) SELECT id FROM old_cospace_migrations",
        )?;
    }
    let processing: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_temp_master WHERE name='old_space_comment_processing')",
        [],
        |r| r.get(0),
    )?;
    if processing {
        validate_result_ids(db, "old_space_comment_processing")?;
        let bad:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM old_space_comment_processing p LEFT JOIN space_comments c ON c.id=p.comment_id AND c.doc_id=p.doc_id WHERE c.id IS NULL OR p.status NOT IN ('processed','needs_clarification'))",[],|r|r.get(0))?;
        if bad {
            return Err(CoreError::domain(
                "DATA_MIGRATION_INVALID",
                "Invalid legacy comment processing row",
            ));
        }
        db.execute_batch("UPDATE space_comments SET status='processed' WHERE id IN (SELECT comment_id FROM old_space_comment_processing WHERE status='processed'); INSERT INTO space_comment_results(comment_id,doc_id,suggestion_ids,operation_id,updated_at,status,reason) SELECT comment_id,doc_id,suggestion_ids,operation_id,updated_at,status,reason FROM old_space_comment_processing")
            .map_err(|_|CoreError::domain("DATA_MIGRATION_INVALID","Invalid legacy comment processing row"))?;
    }
    validate_result_ids(db, "space_comment_results")?;
    db.execute_batch(TRIGGERS)?;
    db.execute(
        "INSERT INTO space_meta(key,value) VALUES('schema','markdown-text-v4')",
        [],
    )?;
    db.execute(
        "INSERT INTO cospace_data_layout(id,version) VALUES(1,4)",
        [],
    )?;
    db.execute(
        "INSERT OR IGNORE INTO cospace_migrations(id) VALUES('sqlite-schema-v4')",
        [],
    )?;
    validate(db)?;
    for name in OLD_TABLES {
        db.execute_batch(&format!("DROP TABLE IF EXISTS temp.\"old_{name}\""))?;
    }
    Ok(())
}

fn validate_legacy_source(db: &Connection) -> Result<()> {
    // Match JavaScript Number.isSafeInteger, rather than letting SQLite's
    // column affinity silently turn malformed legacy values into integers.
    for (table, columns) in [
        ("review_documents", &["version"][..]),
        (
            "review_suggestions",
            &["base_version", "from_pos", "to_pos", "created_order"][..],
        ),
        (
            "review_changes",
            &["version", "from_pos", "to_pos", "inserted_length"][..],
        ),
        ("space_comments", &["from_pos", "to_pos", "doc_version"][..]),
        ("collaboration_instructions", &["version"][..]),
    ] {
        if !has_table(db, table)? {
            continue;
        }
        let expr=columns.iter().map(|column|format!("typeof(\"{column}\")!='integer' OR \"{column}\" < 0 OR \"{column}\" > 9007199254740991")).collect::<Vec<_>>().join(" OR ");
        let invalid: bool = db.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM \"{table}\" WHERE {expr})"),
            [],
            |r| r.get(0),
        )?;
        if invalid {
            return Err(CoreError::domain(
                "DATA_MIGRATION_INVALID",
                "Invalid legacy integer value",
            ));
        }
    }
    for (table, columns) in [
        ("review_documents", &["id", "content"][..]),
        ("collaboration_instructions", &["scope", "content"][..]),
    ] {
        if !has_table(db, table)? {
            continue;
        }
        let expr = columns
            .iter()
            .map(|column| format!("typeof(\"{column}\")!='text'"))
            .collect::<Vec<_>>()
            .join(" OR ");
        let invalid: bool = db.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM \"{table}\" WHERE {expr})"),
            [],
            |r| r.get(0),
        )?;
        if invalid {
            return Err(CoreError::domain(
                "DATA_MIGRATION_INVALID",
                "Invalid legacy text value",
            ));
        }
    }
    if has_table(db, "review_changes")? {
        let column:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('review_changes') WHERE name='suggestion_order')",[],|r|r.get(0))?;
        if column {
            let invalid:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM review_changes WHERE suggestion_order IS NOT NULL AND (typeof(suggestion_order)!='integer' OR suggestion_order<0 OR suggestion_order>9007199254740991))",[],|r|r.get(0))?;
            if invalid {
                return Err(CoreError::domain(
                    "DATA_MIGRATION_INVALID",
                    "Invalid legacy change mapping",
                ));
            }
        }
    }
    Ok(())
}
