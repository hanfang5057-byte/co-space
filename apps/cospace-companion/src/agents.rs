//! Read-only inventory of the Agents installed on this computer.
//!
//! The popup wants to show which Agents exist, which of them already carry a
//! CoSpace MCP entry, and which of those pass an `--agent` label. Answering that
//! means reading configuration files that also hold unrelated secrets, so this
//! module is deliberately narrow:
//!
//! - it reports three booleans per known Agent and nothing else;
//! - it never copies, caches or forwards a configuration value;
//! - it reads at most [`MAX_CONFIG_BYTES`] and treats anything unreadable as
//!   "not configured" instead of guessing.
//!
//! The connector never writes these files. A missing entry stays missing until
//! the user (or their Agent) adds it.
#![deny(missing_docs)]

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// Environment variable naming the real user home for a debug Host's inventory.
pub const AGENT_HOME_ENV: &str = "COSPACE_AGENT_HOME";

/// Upper bound for one configuration file read.
///
/// Real files are a few kilobytes; the cap keeps a runaway file from turning a
/// popup refresh into a memory spike.
const MAX_CONFIG_BYTES: u64 = 1024 * 1024;

/// How a target stores its MCP servers.
#[derive(Clone, Copy)]
enum ConfigKind {
    /// `mcpServers` object in a JSON document.
    Json,
    /// `[mcp_servers.<name>]` table in TOML.
    Toml,
}

/// One Agent this binary knows how to recognise.
struct Target {
    /// Label reported to the popup, matching the persisted author vocabulary.
    id: &'static str,
    /// Directory whose presence means the Agent is installed.
    home: &'static str,
    /// MCP configuration file, relative to the user's home.
    config: &'static str,
    /// File format of `config`.
    kind: ConfigKind,
}

/// Agents the popup can list, in a stable display order.
const TARGETS: [Target; 4] = [
    Target {
        id: "claude-code",
        home: ".claude",
        config: ".claude.json",
        kind: ConfigKind::Json,
    },
    Target {
        id: "codex",
        home: ".codex",
        config: ".codex/config.toml",
        kind: ConfigKind::Toml,
    },
    Target {
        id: "cursor",
        home: ".cursor",
        config: ".cursor/mcp.json",
        kind: ConfigKind::Json,
    },
    Target {
        id: "workbuddy",
        home: ".workbuddy",
        config: ".workbuddy/mcp.json",
        kind: ConfigKind::Json,
    },
];

/// What the connector could observe about one Agent.
struct Observed {
    /// The Agent's directory or configuration exists.
    installed: bool,
    /// Its MCP configuration carries a `cospace` server for this environment.
    configured: bool,
    /// That entry passes `--agent`, so the session will have a label.
    labelled: bool,
}

/// Which CoSpace environment an Agent entry must target.
#[derive(Clone, Copy)]
enum Flavor<'a> {
    /// An installed release build; entries pointing at a dev launcher do not count.
    Release,
    /// A development Host; only entries pointing at this session's launcher count.
    Development { launcher: Option<&'a Path> },
}

/// Report every known Agent as `{ id, installed, configured, labelled }`.
///
/// Returns an empty list when the home directory cannot be resolved: the popup
/// then falls back to its session history instead of inventing results.
pub fn report(development: bool) -> Value {
    let launcher = if development {
        crate::paths::home_directory().map(|home| home.join("companion"))
    } else {
        None
    };
    let flavor = if development {
        Flavor::Development {
            launcher: launcher.as_deref(),
        }
    } else {
        Flavor::Release
    };
    let agents = inventory_home(development)
        .map(|home| report_from(&home, flavor))
        .unwrap_or_default();
    // A development Host must advertise its launcher, which carries the isolated
    // HOME and session lease, instead of the raw debug binary behind it.
    let executable = if development {
        launcher.and_then(|path| path.to_str().map(str::to_owned))
    } else {
        std::env::current_exe()
            .ok()
            .and_then(|path| path.to_str().map(str::to_owned))
    };
    json!({ "agents": agents, "executable": executable })
}

/// Pick the home whose Agent configuration files should be read.
///
/// A development Host runs with an isolated HOME so it never touches release
/// paths, but its popup still describes the Agents the user actually runs.
fn inventory_home(development: bool) -> Option<PathBuf> {
    let real_home = if development {
        std::env::var_os(AGENT_HOME_ENV)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    } else {
        None
    };
    real_home.or_else(crate::paths::home_directory)
}

/// Report every known Agent for an explicit home directory.
fn report_from(home: &Path, flavor: Flavor<'_>) -> Vec<Value> {
    TARGETS
        .iter()
        .map(|target| {
            let observed = observe(home, target, flavor);
            json!({
                "id": target.id,
                "installed": observed.installed,
                "configured": observed.configured,
                "labelled": observed.labelled,
            })
        })
        .collect()
}

/// Observe one Agent without exposing anything it stores.
fn observe(home: &Path, target: &Target, flavor: Flavor<'_>) -> Observed {
    let config_path: PathBuf = home.join(target.config);
    let installed = home.join(target.home).exists() || config_path.exists();
    let text = read_bounded(&config_path);
    let entry = text.as_deref().and_then(|source| match target.kind {
        ConfigKind::Json => json_entry(source, flavor),
        ConfigKind::Toml => toml_entry(source, flavor),
    });
    Observed {
        installed,
        configured: entry.is_some(),
        labelled: entry.is_some_and(|value| passes_agent_flag(&value)),
    }
}

/// Read a file only when it is small enough to be a configuration document.
fn read_bounded(path: &Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_CONFIG_BYTES {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

/// Whether a server name belongs to CoSpace.
///
/// Installers and Agents have used several names over time (`cospace`,
/// `cospace-browser-test`), so the prefix is the stable part.
fn is_cospace_server(name: &str) -> bool {
    name.to_ascii_lowercase().starts_with("cospace")
}

/// The CoSpace entry of a JSON configuration's `mcpServers` for this environment.
fn json_entry(source: &str, flavor: Flavor<'_>) -> Option<Value> {
    let document: Value = serde_json::from_str(source).ok()?;
    let servers = document.get("mcpServers")?.as_object()?;
    servers
        .iter()
        .filter(|(name, _)| is_cospace_server(name))
        .map(|(_, entry)| entry)
        .find(|entry| entry_matches_flavor(entry, flavor))
        .cloned()
}

/// Whether one parsed entry targets the environment being inspected.
fn entry_matches_flavor(entry: &Value, flavor: Flavor<'_>) -> bool {
    entry
        .get("command")
        .and_then(Value::as_str)
        .is_some_and(|command| command_matches_flavor(command, flavor))
}

/// Match an entry command against the current build's installation path.
fn command_matches_flavor(command: &str, flavor: Flavor<'_>) -> bool {
    match flavor {
        Flavor::Release => !is_development_launcher(command),
        Flavor::Development {
            launcher: Some(launcher),
        } => Path::new(command) == launcher,
        Flavor::Development { launcher: None } => false,
    }
}

/// Whether a command points at the generated development launcher.
fn is_development_launcher(command: &str) -> bool {
    let path = Path::new(command);
    path.file_name().and_then(|name| name.to_str()) == Some("companion")
        && path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("cospace-dev-"))
}

/// One parsed `[mcp_servers.<name>]` section.
struct TomlEntry {
    command: Option<String>,
    args: Option<Vec<String>>,
}

/// The CoSpace table of a TOML configuration for this environment.
///
/// This is a section scan rather than a TOML parse: the report only needs the
/// entry's command and args, and a full parser would be a dependency for one
/// question.
fn toml_entry(source: &str, flavor: Flavor<'_>) -> Option<Value> {
    toml_entries(source)
        .into_iter()
        .find(|entry| {
            entry
                .command
                .as_deref()
                .is_some_and(|command| command_matches_flavor(command, flavor))
        })
        .map(|entry| {
            let mut value = serde_json::Map::new();
            if let Some(command) = entry.command {
                value.insert("command".into(), Value::String(command));
            }
            if let Some(args) = entry.args {
                value.insert("args".into(), json!(args));
            }
            Value::Object(value)
        })
}

/// Scan all `[mcp_servers.cospace*]` tables without copying unrelated settings.
fn toml_entries(source: &str) -> Vec<TomlEntry> {
    let mut entries = Vec::new();
    let mut current: Option<TomlEntry> = None;
    for line in source.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            if let Some(entry) = current.take() {
                entries.push(entry);
            }
            let name = trimmed
                .strip_prefix("[mcp_servers.")
                .and_then(|rest| rest.split(']').next());
            if name.is_some_and(is_cospace_server) {
                current = Some(TomlEntry {
                    command: None,
                    args: None,
                });
            }
            continue;
        }
        let Some(entry) = current.as_mut() else {
            continue;
        };
        if let Some(rest) = trimmed.strip_prefix("command") {
            if let Some(rest) = rest.trim_start().strip_prefix('=') {
                entry.command = toml_strings(rest).into_iter().next();
            }
        } else if let Some(rest) = trimmed.strip_prefix("args") {
            if let Some(rest) = rest.trim_start().strip_prefix('=') {
                entry.args = Some(toml_strings(rest));
            }
        }
    }
    if let Some(entry) = current {
        entries.push(entry);
    }
    entries
}

/// Extract the string literals of one TOML array, stopping at the closing bracket.
fn toml_strings(source: &str) -> Vec<String> {
    let mut values = Vec::new();
    let mut current: Option<String> = None;
    let mut quote: Option<char> = None;
    for character in source.chars() {
        match (quote, character) {
            (None, '"' | '\'') => {
                quote = Some(character);
                current = Some(String::new());
            }
            (Some(open), close) if open == close => {
                quote = None;
                if let Some(value) = current.take() {
                    values.push(value);
                }
            }
            (Some(_), other) => {
                if let Some(value) = current.as_mut() {
                    value.push(other);
                }
            }
            (None, ']') => break,
            (None, _) => {}
        }
    }
    values
}

/// Whether a server entry passes the `--agent` label.
fn passes_agent_flag(entry: &Value) -> bool {
    let Some(args) = entry.get("args").and_then(Value::as_array) else {
        return false;
    };
    args.iter()
        .filter_map(Value::as_str)
        .any(|argument| argument == "--agent" || argument.starts_with("--agent="))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway home directory under the platform temp root.
    fn home(name: &str) -> PathBuf {
        let base =
            std::env::temp_dir().join(format!("cospace-agents-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).expect("create temp home");
        base
    }

    fn write(home: &Path, relative: &str, contents: &str) {
        let path = home.join(relative);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("create dir");
        std::fs::write(path, contents).expect("write fixture");
    }

    fn field(report: &[Value], id: &str, key: &str) -> bool {
        report
            .iter()
            .find(|agent| agent["id"] == id)
            .and_then(|agent| agent[key].as_bool())
            .expect("field")
    }

    #[test]
    fn a_json_entry_reports_configured_and_labelled() {
        let home = home("json");
        write(
            &home,
            ".claude.json",
            r#"{"mcpServers":{"cospace":{"command":"x","args":["mcp","--agent","claude-code"]}}}"#,
        );
        let report = report_from(&home, Flavor::Release);
        assert!(field(&report, "claude-code", "installed"));
        assert!(field(&report, "claude-code", "configured"));
        assert!(field(&report, "claude-code", "labelled"));
        // An Agent with no files at all is reported as absent, not as unknown.
        assert!(!field(&report, "codex", "installed"));
    }

    #[test]
    fn a_json_entry_without_the_flag_is_configured_but_unlabelled() {
        let home = home("unlabelled");
        write(
            &home,
            ".workbuddy/mcp.json",
            r#"{"mcpServers":{"cospace":{"command":"x","args":["mcp"]}}}"#,
        );
        let report = report_from(&home, Flavor::Release);
        assert!(field(&report, "workbuddy", "configured"));
        assert!(!field(&report, "workbuddy", "labelled"));
    }

    #[test]
    fn the_installer_server_name_still_counts_as_configured() {
        let home = home("legacy-name");
        write(
            &home,
            ".workbuddy/mcp.json",
            r#"{"mcpServers":{"cospace-browser-test":{"command":"x","args":["mcp","--agent","workbuddy"]}}}"#,
        );
        let report = report_from(&home, Flavor::Release);
        assert!(field(&report, "workbuddy", "configured"));
        assert!(field(&report, "workbuddy", "labelled"));
    }

    #[test]
    fn a_foreign_entry_does_not_count_as_configured() {
        let home = home("foreign");
        write(
            &home,
            ".cursor/mcp.json",
            r#"{"mcpServers":{"other":{"command":"x","args":["--agent","cursor"]}}}"#,
        );
        let report = report_from(&home, Flavor::Release);
        assert!(field(&report, "cursor", "installed"));
        assert!(!field(&report, "cursor", "configured"));
    }

    #[test]
    fn a_toml_entry_is_detected_before_its_subsections() {
        let home = home("toml");
        write(
            &home,
            ".codex/config.toml",
            "[mcp_servers.cospace]\ncommand = \"x\"\nargs = [\"mcp\", \"--agent\", \"codex\"]\n\n[mcp_servers.cospace.env]\nKEY = \"value\"\n",
        );
        let report = report_from(&home, Flavor::Release);
        assert!(field(&report, "codex", "configured"));
        assert!(field(&report, "codex", "labelled"));
    }

    #[test]
    fn an_unreadable_config_is_not_reported_as_configured() {
        let home = home("broken");
        write(&home, ".claude.json", "{ not json");
        let report = report_from(&home, Flavor::Release);
        assert!(field(&report, "claude-code", "installed"));
        assert!(!field(&report, "claude-code", "configured"));
    }

    #[test]
    fn a_report_carries_only_booleans_and_the_id() {
        let home = home("shape");
        write(
            &home,
            ".claude.json",
            r#"{"mcpServers":{"cospace":{"command":"secret","args":["mcp"],"env":{"TOKEN":"hunter2"}}}}"#,
        );
        let report = report_from(&home, Flavor::Release);
        let claude = report
            .iter()
            .find(|agent| agent["id"] == "claude-code")
            .expect("entry");
        let keys: Vec<&str> = claude
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys, ["id", "installed", "configured", "labelled"]);
        assert!(report_from(&home, Flavor::Release).len() == 4);
        assert!(!claude.to_string().contains("hunter2"));
    }

    #[test]
    fn development_counts_only_entries_for_its_launcher() {
        let home = home("dev-flavor");
        let launcher = PathBuf::from("/tmp/cospace-dev-0123456789abcdef/companion");
        write(
            &home,
            ".workbuddy/mcp.json",
            r#"{"mcpServers":{"cospace":{"command":"/Users/person/.cospace-companion/bin/cospace-companion","args":["mcp","--agent","workbuddy"]}}}"#,
        );
        let release_only = report_from(
            &home,
            Flavor::Development {
                launcher: Some(&launcher),
            },
        );
        assert!(!field(&release_only, "workbuddy", "configured"));

        write(
            &home,
            ".workbuddy/mcp.json",
            r#"{"mcpServers":{"cospace":{"command":"/Users/person/.cospace-companion/bin/cospace-companion","args":["mcp","--agent","workbuddy"]},"cospace-browser-test":{"command":"/tmp/cospace-dev-0123456789abcdef/companion","args":["mcp","--agent","workbuddy"]}}}"#,
        );
        let configured = report_from(
            &home,
            Flavor::Development {
                launcher: Some(&launcher),
            },
        );
        assert!(field(&configured, "workbuddy", "configured"));
        assert!(field(&configured, "workbuddy", "labelled"));
    }

    #[test]
    fn release_ignores_development_launcher_entries() {
        let home = home("release-flavor");
        write(
            &home,
            ".codex/config.toml",
            "[mcp_servers.cospace-browser-test]\ncommand = \"/tmp/cospace-dev-0123456789abcdef/companion\"\nargs = [\"mcp\", \"--agent\", \"codex\"]\n",
        );
        let dev_only = report_from(&home, Flavor::Release);
        assert!(!field(&dev_only, "codex", "configured"));

        write(
            &home,
            ".codex/config.toml",
            "[mcp_servers.cospace-browser-test]\ncommand = \"/tmp/cospace-dev-0123456789abcdef/companion\"\nargs = [\"mcp\", \"--agent\", \"codex\"]\n\n[mcp_servers.cospace]\ncommand = \"/Users/person/.cospace-companion/bin/cospace-companion\"\nargs = [\"mcp\", \"--agent\", \"codex\"]\n",
        );
        let configured = report_from(&home, Flavor::Release);
        assert!(field(&configured, "codex", "configured"));
        assert!(field(&configured, "codex", "labelled"));
    }
}
