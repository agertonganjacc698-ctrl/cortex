use serde::Serialize;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

#[derive(Serialize)]
pub struct SystemInfo {
    pub os: String,
    pub arch: String,
    pub app_version: String,
}

#[tauri::command]
fn get_system_info() -> SystemInfo {
    SystemInfo {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

#[tauri::command]
fn check_cortex_core_status() -> bool {
    TcpStream::connect_timeout(
        &"127.0.0.1:8765".parse().unwrap(),
        Duration::from_millis(500),
    )
    .is_ok()
}

fn resolve_workspace(home: &str) -> PathBuf {
    // A user can point Cortex at another folder via ~/.cortex/workspace.
    if let Ok(configured) = std::fs::read_to_string(format!("{home}/.cortex/workspace")) {
        let path = configured.trim();
        if !path.is_empty() && Path::new(path).exists() {
            return PathBuf::from(path);
        }
    }
    let project = PathBuf::from(format!("{home}/Desktop/cortex"));
    if project.exists() {
        return project;
    }
    PathBuf::from(home)
}

#[tauri::command]
fn start_cortex_core(app: tauri::AppHandle) -> Result<bool, String> {
    if check_cortex_core_status() {
        return Ok(true);
    }

    let home = std::env::var("HOME").unwrap_or_default();
    let current_path = std::env::var("PATH").unwrap_or_default();
    let extended_path = format!(
        "/opt/homebrew/bin:/usr/local/bin:{}/.cargo/bin:{}",
        home, current_path
    );

    let (node_bin, script, workspace, engine_entry): (
        PathBuf,
        PathBuf,
        PathBuf,
        Option<PathBuf>,
    ) = if cfg!(debug_assertions) {
        // Dev: find the repository script and use the system Node.
        let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
        let candidates = [
            cwd.join("server/cortex-core.mjs"),
            cwd.join("../server/cortex-core.mjs"),
            cwd.join("../../server/cortex-core.mjs"),
            PathBuf::from(format!("{}/Desktop/cortex/server/cortex-core.mjs", home)),
        ];
        let script = candidates
            .iter()
            .find(|path| path.exists())
            .cloned()
            .ok_or_else(|| "找不到 Cortex Core 脚本: server/cortex-core.mjs".to_string())?;
        let project_root = script
            .parent()
            .and_then(|path| path.parent())
            .map(PathBuf::from)
            .unwrap_or_else(|| cwd.clone());
        let engine = project_root.join("runtime/packages/coding-agent/dist/bundle/rpc-entry.js");
        let node = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
            .iter()
            .map(PathBuf::from)
            .find(|path| path.exists())
            .unwrap_or_else(|| PathBuf::from("node"));
        (node, script, project_root, Some(engine))
    } else {
        // Packaged .app: everything lives under Contents/Resources/resources, with repo fallback
        let resource_dir = app
            .path()
            .resource_dir()
            .map_err(|e| format!("无法定位应用资源目录: {e}"))?;
        let base = resource_dir.join("resources");
        let script = if base.join("core").join("cortex-core.mjs").exists() {
            base.join("core").join("cortex-core.mjs")
        } else {
            let desktop_script = PathBuf::from(format!("{home}/Desktop/cortex/server/cortex-core.mjs"));
            if desktop_script.exists() {
                desktop_script
            } else {
                return Err(format!("应用资源缺失: {}", base.join("core").join("cortex-core.mjs").display()));
            }
        };
        let bundled_node = base.join("node");
        let node = if bundled_node.exists() {
            bundled_node
        } else {
            let sys_nodes = ["/opt/homebrew/bin/node", "/usr/local/bin/node"];
            sys_nodes
                .iter()
                .map(PathBuf::from)
                .find(|p| p.exists())
                .unwrap_or_else(|| PathBuf::from("node"))
        };
        let engine = if base.join("core").join("engine").join("rpc-entry.js").exists() {
            Some(base.join("core").join("engine").join("rpc-entry.js"))
        } else {
            let desktop_engine = PathBuf::from(format!("{home}/Desktop/cortex/runtime/packages/coding-agent/dist/bundle/rpc-entry.js"));
            if desktop_engine.exists() {
                Some(desktop_engine)
            } else {
                None
            }
        };
        (node, script, resolve_workspace(&home), engine)
    };

    let mut command = std::process::Command::new(&node_bin);
    command
        .arg(&script)
        .current_dir(&workspace)
        .env("PATH", extended_path)
        .env("CORTEX_WORKSPACE", &workspace)
        .env("CORTEX_NODE_BIN", &node_bin);
    if let Some(engine) = engine_entry {
        command.env("CORTEX_ENGINE_ENTRY", engine);
    }
    command
        .spawn()
        .map_err(|e| format!("无法启动 Cortex Core: {e}"))?;

    for _ in 0..30 {
        std::thread::sleep(Duration::from_millis(100));
        if check_cortex_core_status() {
            return Ok(true);
        }
    }

    Ok(check_cortex_core_status())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            // Start Cortex Core in the background on launch.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let _ = start_cortex_core(handle);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_system_info,
            check_cortex_core_status,
            start_cortex_core
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
