//! Command-line entry point for the CoSpace Companion.
//!
//! One executable serves both roles. A browser launches it with the extension
//! origin as the first argument (`chrome-extension://…/`); an Agent's MCP
//! configuration launches it with `mcp`. Every other verb is an explicit
//! maintenance command a user or Agent can copy from the install guide.
#![deny(missing_docs)]
#![deny(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use cospace_companion::doctor::RuntimeStatus;
use cospace_companion::mcp::skills::SKILL_MARKDOWN;
use cospace_companion::version::{BRIDGE_PROTOCOL_MAX_SUPPORTED, BRIDGE_PROTOCOL_MIN_SUPPORTED};
use cospace_companion::{diagnostics, doctor, host, install, mcp, version};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = run(&args);
    std::process::exit(code);
}

fn run(args: &[String]) -> i32 {
    let Some(first) = args.first() else {
        print_usage();
        return 0;
    };
    if first.starts_with("chrome-extension://") {
        return host::serve(first);
    }
    match first.as_str() {
        "mcp" => match parse_agent(&args[1..]) {
            Ok(agent) => mcp::serve(agent),
            Err(error) => {
                diagnostics::fail("INVALID_INPUT", error);
                EXIT_USAGE
            }
        },
        "host" => match args.get(1) {
            Some(origin) => host::serve(origin),
            None => {
                eprintln!("cospace-companion host requires the extension origin as an argument.");
                2
            }
        },
        "install-host" => install_host(&args[1..]),
        "uninstall-host" => uninstall_host(&args[1..]),
        "doctor" => doctor_command(&args[1..]),
        "show-skill" => {
            print!("{SKILL_MARKDOWN}");
            0
        }
        "version" | "--version" | "-V" => {
            println!("{}", version::COMPANION_VERSION);
            0
        }
        "--help" | "-h" | "help" => {
            print_usage();
            0
        }
        _ => {
            diagnostics::fail("INVALID_INPUT", format!("unknown command {first}"));
            print_usage();
            EXIT_USAGE
        }
    }
}

/// Exit code for an invalid invocation.
const EXIT_USAGE: i32 = 2;

/// Parse `mcp --agent <id>` into a validated Agent label.
///
/// The label is self-declared by whoever writes the Agent configuration, so it
/// is a display and diagnostics aid, never an authorization fact.
fn parse_agent(args: &[String]) -> Result<Option<String>, String> {
    let mut agent = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--agent" => {
                // A person or an Agent types this during setup, so accept the
                // name as written and normalize it instead of rejecting it.
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "--agent needs a value".to_string())?;
                agent = Some(
                    mcp::normalize_agent_label(value)
                        .ok_or_else(|| format!("{value:?} is not an agent id"))?,
                );
                index += 2;
            }
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok(agent)
}

/// Render a JSON value for display.
///
/// `serde_json::Value` serialization cannot fail for the values this CLI builds,
/// so the fallback keeps the process panic-free without hiding a real error path.
fn render_json(value: &serde_json::Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string())
}

fn print_usage() {
    println!(
        "CoSpace Companion {}\n\n\
         Usage:\n  \
         cospace-companion mcp [--agent <id>]        Run the MCP stdio server for an Agent\n  \
         cospace-companion host <extension-origin>   Run the browser Native Messaging Host\n  \
         cospace-companion install-host [--browser chrome,edge,brave,chromium|all] [--extension-id <id>]... [--agent <id>]\n  \
         cospace-companion uninstall-host [--browser ...]\n  \
         cospace-companion doctor [--json]           Report registration and bridge state\n  \
         cospace-companion show-skill                Print the CoSpace review skill\n  \
         cospace-companion version\n\n\
         --agent labels the session as <id> (for example claude-code or cursor).\n\
         It is a display hint only; it grants nothing.\n\n\
         Bridge protocol: {}-{}",
        version::COMPANION_VERSION,
        BRIDGE_PROTOCOL_MIN_SUPPORTED,
        BRIDGE_PROTOCOL_MAX_SUPPORTED
    );
}

struct InstallOptions {
    browsers: Option<Vec<install::Browser>>,
    extension_ids: Vec<String>,
    agent: Option<String>,
}

fn parse_install_options(args: &[String]) -> Result<InstallOptions, String> {
    let mut browsers: Option<Vec<install::Browser>> = None;
    let mut extension_ids: Vec<String> = Vec::new();
    let mut agent: Option<String> = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--browser" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "--browser needs a value".to_string())?;
                browsers = Some(install::parse_browser_list(value)?);
                index += 2;
            }
            "--agent" => {
                // A person or an Agent types this during setup, so accept the
                // name as written and normalize it instead of rejecting it.
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "--agent needs a value".to_string())?;
                agent = Some(
                    mcp::normalize_agent_label(value)
                        .ok_or_else(|| format!("{value:?} is not an agent id"))?,
                );
                index += 2;
            }
            "--extension-id" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "--extension-id needs a value".to_string())?;
                extension_ids.push(value.clone());
                index += 2;
            }
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok(InstallOptions {
        browsers,
        extension_ids,
        agent,
    })
}

fn selected_browsers(requested: Option<Vec<install::Browser>>) -> Vec<install::Browser> {
    requested.unwrap_or_else(|| {
        let installed: Vec<install::Browser> = install::BROWSERS
            .iter()
            .copied()
            .filter(install::Browser::is_installed)
            .collect();
        if installed.is_empty() {
            // Never leave a user with no registration at all: Chrome is the
            // baseline every Chromium user can install afterwards.
            vec![install::BROWSERS[0]]
        } else {
            installed
        }
    })
}

fn install_host(args: &[String]) -> i32 {
    let options = match parse_install_options(args) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("{error}");
            return 2;
        }
    };
    let executable = match std::env::current_exe() {
        Ok(path) => install::stable_executable(&path),
        Err(error) => {
            eprintln!("Cannot resolve the Companion path: {error}");
            return 1;
        }
    };
    let browsers = selected_browsers(options.browsers);
    match install::install(&browsers, &options.extension_ids, &executable) {
        Ok(report) => {
            for browser in &report.registered {
                println!("Registered the browser bridge for {browser}.");
            }
            for browser in &report.skipped {
                println!("Skipped {browser}: not installed on this computer.");
            }
            if report.registered.is_empty() {
                eprintln!(
                    "No installed browser accepted the registration. Install Chrome, Edge, Brave or Chromium and run this command again."
                );
                return 1;
            }
            println!();
            println!("Allowed extension origins:");
            for origin in &report.origins {
                println!("  {origin}");
            }
            println!();
            println!("Merge this into your Agent's MCP configuration (keep other servers):");
            let mut args: Vec<String> = vec!["mcp".to_string()];
            if let Some(agent) = options.agent.as_deref() {
                args.push("--agent".to_string());
                args.push(agent.to_string());
            }
            println!(
                "{}",
                render_json(&serde_json::json!({
                    "mcpServers": {
                        "cospace": {
                            "command": executable.display().to_string(),
                            "args": args,
                        }
                    }
                }))
            );
            println!();
            println!("Restart the AI assistant, then reopen the CoSpace popup to confirm the connection.");
            0
        }
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}

fn uninstall_host(args: &[String]) -> i32 {
    let options = match parse_install_options(args) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("{error}");
            return 2;
        }
    };
    let executable = match std::env::current_exe() {
        Ok(path) => install::stable_executable(&path),
        Err(error) => {
            eprintln!("Cannot resolve the Companion path: {error}");
            return 1;
        }
    };
    let browsers: Vec<install::Browser> = options
        .browsers
        .unwrap_or_else(|| install::BROWSERS.to_vec());
    match install::uninstall(&browsers, &executable) {
        Ok(report) => {
            for entry in &report.entries {
                match entry.state {
                    install::UninstallState::Removed => println!(
                        "{} ({}): removed the CoSpace registration at {}.",
                        entry.name,
                        entry.browser,
                        entry.manifest.display()
                    ),
                    install::UninstallState::Absent => println!(
                        "{} ({}): no CoSpace-owned registration found.",
                        entry.name, entry.browser
                    ),
                    install::UninstallState::Preserved => {
                        println!(
                            "{} ({}): kept the existing registration at {} because it is not provably CoSpace-owned.",
                            entry.name,
                            entry.browser,
                            entry.manifest.display()
                        );
                        if let Some(detail) = entry.detail.as_deref() {
                            println!("  {detail}.");
                        }
                        println!(
                            "  Inspect or remove this registration manually, then run this command again."
                        );
                    }
                    install::UninstallState::Failed => {
                        eprintln!(
                            "{} ({}): could not remove the CoSpace registration at {}; it was kept for retry.",
                            entry.name,
                            entry.browser,
                            entry.manifest.display()
                        );
                        if let Some(detail) = entry.detail.as_deref() {
                            eprintln!("  {detail}.");
                        }
                    }
                    install::UninstallState::Shared => {
                        println!(
                            "{} ({}): kept the shared registration at {} for other browsers.",
                            entry.name,
                            entry.browser,
                            entry.manifest.display()
                        );
                    }
                }
            }
            if let Some(shared) = &report.shared {
                match shared.state {
                    install::UninstallState::Removed => println!(
                        "Removed the shared browser registration manifest at {}.",
                        shared.path.display()
                    ),
                    install::UninstallState::Absent | install::UninstallState::Shared => {
                        if shared.state == install::UninstallState::Shared {
                            println!(
                                "Kept the shared browser registration manifest at {} for: {}.",
                                shared.path.display(),
                                shared.retained_for.join(", ")
                            );
                        }
                    }
                    install::UninstallState::Preserved => {
                        println!(
                            "Kept the shared browser registration manifest at {} because it is not provably CoSpace-owned.",
                            shared.path.display()
                        );
                        if let Some(detail) = shared.detail.as_deref() {
                            println!("  {detail}.");
                        }
                        println!(
                            "  Inspect or remove this registration manually, then run this command again."
                        );
                    }
                    install::UninstallState::Failed => {
                        eprintln!(
                            "Could not remove the shared browser registration manifest at {}; it was kept for retry.",
                            shared.path.display()
                        );
                        if let Some(detail) = shared.detail.as_deref() {
                            eprintln!("  {detail}.");
                        }
                    }
                }
            }
            if !report.remaining.is_empty() {
                println!(
                    "Still registered for unselected browsers: {}. Those registrations were left unchanged.",
                    report.remaining.join(", ")
                );
            }
            if report.clean() {
                if report.complete() {
                    println!("No CoSpace-owned browser bridge registration remains.");
                } else {
                    println!(
                        "The selected browser registrations were handled; other registrations remain, so the Companion installation must be kept."
                    );
                }
                0
            } else {
                eprintln!(
                    "Some browser registrations were kept. Resolve the paths above, then run this command again."
                );
                1
            }
        }
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}

fn doctor_command(args: &[String]) -> i32 {
    let report = doctor::inspect();
    if args.iter().any(|argument| argument == "--json") {
        println!("{}", render_json(&report.to_json()));
    } else {
        println!("CoSpace Companion {}", report.version);
        println!("Platform: {} {}", report.platform, report.architecture);
        println!("Executable: {}", report.executable);
        println!("Bridge endpoint: {}", report.bridge_endpoint);
        match report.runtime.status {
            RuntimeStatus::Connected
            | RuntimeStatus::ExtensionOffline
            | RuntimeStatus::ExtensionProtocolMismatch
            | RuntimeStatus::ExtensionError => {
                let runtime = &report.runtime;
                let version = runtime.companion_version.as_deref().unwrap_or("unknown");
                let protocol = runtime
                    .protocol_version
                    .map_or_else(|| "unknown".to_string(), |value| value.to_string());
                println!(
                    "Bridge: answering as {version}, protocol {protocol}, update {}",
                    runtime.update_state.as_deref().unwrap_or("unknown")
                );
                match runtime.status {
                    RuntimeStatus::Connected => {
                        let mut details = Vec::new();
                        if let Some(version) = &runtime.extension_version {
                            details.push(format!("version {version}"));
                        }
                        if let Some(protocol) = runtime.extension_protocol_version {
                            details.push(format!("protocol {protocol}"));
                        }
                        if details.is_empty() {
                            println!("Extension: connected");
                        } else {
                            println!("Extension: connected ({})", details.join(", "));
                        }
                    }
                    RuntimeStatus::ExtensionOffline => println!("Extension: not connected"),
                    RuntimeStatus::ExtensionProtocolMismatch | RuntimeStatus::ExtensionError => {
                        println!(
                            "Extension: handshake failed ({})",
                            runtime.extension_error_code.as_deref().unwrap_or("unknown")
                        );
                    }
                    _ => {}
                }
            }
            RuntimeStatus::HostOffline => println!("Bridge: not answering (host offline)"),
            RuntimeStatus::Timeout => println!("Bridge: not answering (timed out)"),
            RuntimeStatus::ProtocolMismatch => println!(
                "Bridge: host protocol incompatible ({})",
                report.runtime.error_code.as_deref().unwrap_or("unknown")
            ),
            RuntimeStatus::HostError => println!(
                "Bridge: host answered with an error ({})",
                report.runtime.error_code.as_deref().unwrap_or("unknown")
            ),
            RuntimeStatus::InvalidResponse => println!(
                "Bridge: invalid diagnostic reply ({})",
                report.runtime.error_code.as_deref().unwrap_or("unknown")
            ),
        }
        for browser in &report.browsers {
            let state = match (browser.registered, browser.launcher_present) {
                (true, true) => "registered",
                (true, false) => "registered, launcher missing",
                (false, _) => "not registered",
            };
            let installed = if browser.installed {
                ""
            } else {
                " (not installed)"
            };
            println!("  {}{installed}: {state}", browser.id);
        }
        if !report.ready {
            println!();
            println!("Run `cospace-companion install-host --extension-id <id>` to rebuild the registration.");
        }
    }
    if report.ready {
        0
    } else {
        1
    }
}
