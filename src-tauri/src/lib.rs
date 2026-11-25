mod workbench_terminal;

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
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

static CORE_STARTUP: Mutex<()> = Mutex::new(());

fn resolve_workspace(home: &str) -> PathBuf {
    // A user can point Cortex at another folder via ~/.cortex/workspace.
    if let Ok(configured) = std::fs::read_to_string(format!("{home}/.cortex/workspace")) {
        let path = configured.trim();
        if !path.is_empty() && Path::new(path).exists() {
            return PathBuf::from(path);
        }
    }
    // Match the documented default, then fall back to home.
    let desktop = PathBuf::from(format!("{home}/Desktop/cortex"));
    if desktop.is_dir() {
        return desktop;
    }
    PathBuf::from(home)
}

fn is_trusted_app_page(url: &tauri::Url) -> bool {
    (url.scheme() == "tauri" && url.host_str() == Some("localhost") && url.port().is_none())
        || ((url.scheme() == "http" || url.scheme() == "https") && url.host_str() == Some("tauri.localhost") && url.port().is_none())
        || (cfg!(debug_assertions) && url.scheme() == "http" && url.host_str() == Some("localhost") && url.port() == Some(1420))
}

#[tauri::command]
fn get_workbench_agent_secret(window: tauri::WebviewWindow) -> Result<String, String> {
    let url = window.url().map_err(|_| "无法验证当前窗口".to_string())?;
    if !is_trusted_app_page(&url) { return Err("当前页面无权读取宿主身份".into()); }
    let home = std::env::var("HOME").map_err(|_| "无法定位用户主目录".to_string())?;
    let token_path = PathBuf::from(&home).join(".cortex").join("runtime").join("workbench-ui.token");
    let meta = std::fs::symlink_metadata(&token_path)
        .map_err(|_| "工作台身份凭据尚未就绪，请先连接 Cortex Core".to_string())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("工作台身份凭据文件无效".to_string());
    }
    let secret = std::fs::read_to_string(&token_path)
        .map_err(|_| "无法读取工作台身份凭据".to_string())?;
    let trimmed = secret.trim();
    if trimmed.len() < 32 {
        return Err("工作台身份凭据格式无效".to_string());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
async fn start_cortex_core(
    app: tauri::AppHandle,
    confirm_legacy_restart: Option<bool>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = CORE_STARTUP.lock().map_err(|error| error.to_string())?;
        ensure_cortex_core(app, confirm_legacy_restart.unwrap_or(false))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn ensure_cortex_core(
    app: tauri::AppHandle,
    confirm_legacy_restart: bool,
) -> Result<serde_json::Value, String> {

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
        // Release must be self-contained. Falling back to a writable dev
        // checkout makes a broken bundle silently run unrelated code.
        let script = base.join("core").join("cortex-core.mjs");
        if !script.exists() {
            return Err(format!("应用资源缺失: {}", script.display()));
        }
        let node = base.join("node");
        if !node.is_file() {
            return Err("Cortex 自带的 Node 运行时缺失，请重新安装。".into());
        }
        let engine = base.join("core").join("engine").join("rpc-entry.js");
        if !engine.exists() {
            return Err(format!("引擎资源缺失: {}", engine.display()));
        }
        (node, script, resolve_workspace(&home), Some(engine))
    };

    let mut command = Command::new(&node_bin);
    command
        .arg(script.with_file_name("desktop-core-manager.mjs"))
        .current_dir(&workspace)
        .env("PATH", extended_path)
        .env("CORTEX_WORKSPACE", &workspace)
        .env("CORTEX_NODE_BIN", &node_bin)
        .env("CORTEX_PORT", "8765")
        .env("CORTEX_APP_VERSION", env!("CARGO_PKG_VERSION"));
    if cfg!(debug_assertions) {
        command.env("CORTEX_DEV_UI_ORIGIN", "http://localhost:1420");
    } else {
        command.env_remove("CORTEX_DEV_UI_ORIGIN");
    }
    if let Some(engine) = engine_entry {
        command.env("CORTEX_ENGINE_ENTRY", engine);
    }
    if confirm_legacy_restart {
        command.arg("--confirm-legacy-restart");
    }
    let output = command
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("无法启动 Cortex Core: {e}"))?;
    if !output.status.success() {
        return Err("Cortex Core 启动程序异常退出，请重试连接。".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "Cortex Core 启动程序返回无效状态。".into())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(workbench_terminal::Terminals::default())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // A second launch must activate the existing window, not create a
            // second transparent window with its own state.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let config = app.config().app.windows.iter().find(|window| window.label == "main")
                .ok_or("缺少主窗口配置")?;
            tauri::WebviewWindowBuilder::from_config(app, config)?
                .on_navigation(is_trusted_app_page)
                .on_new_window(|url, _features| {
                    if is_trusted_app_page(&url) {
                        tauri::webview::NewWindowResponse::Allow
                    } else {
                        tauri::webview::NewWindowResponse::Deny
                    }
                })
                .build()?;
            // Core remains started by the window JS through start_cortex_core.
            Ok(())
        })
        .invoke_handler(|invoke| {
            let trusted = invoke.message.webview_ref().url().ok()
                .is_some_and(|url| is_trusted_app_page(&url));
            if !trusted {
                invoke.resolver.reject("当前页面无权使用桌面接口");
                return true;
            }
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
            get_system_info,
            get_workbench_agent_secret,
            start_cortex_core,
            workbench_terminal::terminal_open,
            workbench_terminal::terminal_read,
            workbench_terminal::terminal_input,
            workbench_terminal::terminal_resize,
            workbench_terminal::terminal_stop
            ];
            handler(invoke)
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
