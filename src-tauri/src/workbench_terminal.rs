use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    io::{Read, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::{State, WebviewWindow};

const MAX_SESSIONS: usize = 12;
const MAX_RETAINED_BYTES: usize = 256 * 1024;
const MAX_READ_BYTES: usize = 32 * 1024;
type TerminalKey = (String, String, String, Option<PathBuf>);

#[derive(Default)]
pub struct Terminals(Mutex<HashMap<TerminalKey, TerminalSession>>);

#[derive(Default)]
struct Transcript {
    bytes: VecDeque<u8>,
    offset: u64,
    closed: bool,
}

struct TerminalSession {
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    child: Box<dyn Child + Send + Sync>,
    transcript: Arc<Mutex<Transcript>>,
    cwd: PathBuf,
    finished: bool,
}

impl TerminalSession {
    fn running(&mut self) -> Result<bool, String> {
        if !self.finished {
            self.finished = self.child.try_wait().map_err(as_error)?.is_some();
        }
        Ok(!self.finished)
    }
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.child.kill();
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRead {
    cwd: String,
    start: u64,
    next: u64,
    data: Vec<u8>,
    running: bool,
    drained: bool,
}

fn as_error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn key(
    window: &WebviewWindow,
    profile_id: String,
    session_id: String,
    workspace_path: Option<String>,
) -> Result<TerminalKey, String> {
    let valid = |value: &str, max| {
        !value.is_empty()
            && value.len() <= max
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    };
    if !valid(&profile_id, 64) || !valid(&session_id, 160) {
        return Err("无效的终端会话".into());
    }
    let workspace = workspace_path.map(PathBuf::from);
    if workspace.as_ref().is_some_and(|path| !path.is_absolute()) {
        return Err("工作目录不可用".into());
    }
    Ok((window.label().to_owned(), profile_id, session_id, workspace))
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(12, 400),
        rows: rows.clamp(4, 160),
        ..PtySize::default()
    }
}

fn shell_command(cwd: &PathBuf) -> CommandBuilder {
    #[cfg(windows)]
    let mut command =
        CommandBuilder::new(std::env::var_os("COMSPEC").unwrap_or_else(|| "cmd.exe".into()));
    #[cfg(not(windows))]
    let mut command = {
        let mut shell = CommandBuilder::new(if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/sh"
        });
        if cfg!(target_os = "macos") {
            shell.arg("-f");
        }
        let path = std::env::var("PATH").unwrap_or_default();
        shell.env(
            "PATH",
            format!("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:{path}"),
        );
        shell
    };
    command.cwd(cwd);
    command.env("TERM", "xterm-256color");
    command
}

fn open_session(cwd: PathBuf, cols: u16, rows: u16) -> Result<TerminalSession, String> {
    let pty = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(as_error)?;
    let mut reader = pty.master.try_clone_reader().map_err(as_error)?;
    let writer = pty.master.take_writer().map_err(as_error)?;
    let child = pty
        .slave
        .spawn_command(shell_command(&cwd))
        .map_err(as_error)?;
    drop(pty.slave);
    let transcript = Arc::new(Mutex::new(Transcript::default()));
    let reader_output = Arc::clone(&transcript);
    std::thread::spawn(move || {
        let mut chunk = [0; 8192];
        while let Ok(count) = reader.read(&mut chunk) {
            if count == 0 {
                break;
            }
            let Ok(mut output) = reader_output.lock() else {
                break;
            };
            output.bytes.extend(&chunk[..count]);
            let excess = output.bytes.len().saturating_sub(MAX_RETAINED_BYTES);
            output.bytes.drain(..excess);
            output.offset += excess as u64;
        }
        if let Ok(mut output) = reader_output.lock() {
            output.closed = true;
        }
    });
    Ok(TerminalSession {
        master: pty.master,
        writer: Arc::new(Mutex::new(writer)),
        child,
        transcript,
        cwd,
        finished: false,
    })
}

#[tauri::command]
pub fn terminal_open(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
    profile_id: String,
    session_id: String,
    workspace_path: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<bool, String> {
    let id = key(&window, profile_id, session_id, workspace_path.clone())?;
    let cwd = workspace_path
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::resolve_workspace(&std::env::var("HOME").unwrap_or_default()));
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("工作目录不可用".into());
    }
    let cwd = cwd.canonicalize().map_err(as_error)?;
    let mut sessions = terminals.0.lock().map_err(as_error)?;
    if let Some(previous) = sessions.get_mut(&id) {
        if previous.running()? {
            return Ok(false);
        }
    }
    if sessions.len() >= MAX_SESSIONS && !sessions.contains_key(&id) {
        sessions.retain(|_, session| session.running().unwrap_or(false));
        if sessions.len() >= MAX_SESSIONS {
            return Err("已达到同时打开的终端上限".into());
        }
    }
    sessions.insert(id, open_session(cwd, cols, rows)?);
    Ok(true)
}

#[tauri::command]
pub fn terminal_read(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
    profile_id: String,
    session_id: String,
    workspace_path: Option<String>,
    cursor: u64,
) -> Result<Option<TerminalRead>, String> {
    let id = key(&window, profile_id, session_id, workspace_path)?;
    let mut sessions = terminals.0.lock().map_err(as_error)?;
    let Some(session) = sessions.get_mut(&id) else {
        return Ok(None);
    };
    let running = session.running()?;
    let output = session.transcript.lock().map_err(as_error)?;
    let tail = output.offset + output.bytes.len() as u64;
    let start = cursor.clamp(output.offset, tail);
    let data: Vec<_> = output
        .bytes
        .iter()
        .skip((start - output.offset) as usize)
        .take(MAX_READ_BYTES)
        .copied()
        .collect();
    let next = start + data.len() as u64;
    Ok(Some(TerminalRead {
        cwd: session.cwd.display().to_string(),
        start,
        next,
        data,
        running,
        drained: output.closed && next == tail,
    }))
}

#[tauri::command]
pub async fn terminal_input(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
    profile_id: String,
    session_id: String,
    workspace_path: Option<String>,
    data: String,
) -> Result<(), String> {
    if data.len() > 65536 {
        return Err("终端输入过长".into());
    }
    let id = key(&window, profile_id, session_id, workspace_path)?;
    let writer = {
        let mut sessions = terminals.0.lock().map_err(as_error)?;
        let session = sessions.get_mut(&id).ok_or("终端未打开")?;
        if !session.running()? {
            return Err("终端已关闭".into());
        }
        Arc::clone(&session.writer)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut writer = writer.lock().map_err(as_error)?;
        writer.write_all(data.as_bytes()).map_err(as_error)?;
        writer.flush().map_err(as_error)
    })
    .await
    .map_err(as_error)?
}

#[tauri::command]
pub fn terminal_resize(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
    profile_id: String,
    session_id: String,
    workspace_path: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let id = key(&window, profile_id, session_id, workspace_path)?;
    let sessions = terminals.0.lock().map_err(as_error)?;
    if let Some(session) = sessions.get(&id) {
        return session.master.resize(size(cols, rows)).map_err(as_error);
    }
    Ok(())
}

#[tauri::command]
pub fn terminal_stop(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
    profile_id: String,
    session_id: String,
    workspace_path: Option<String>,
) -> Result<(), String> {
    let id = key(&window, profile_id, session_id, workspace_path)?;
    let mut sessions = terminals.0.lock().map_err(as_error)?;
    if let Some(session) = sessions.get_mut(&id) {
        if session.running()? {
            session.child.kill().map_err(as_error)?;
        }
    }
    Ok(())
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn interactive_shell_returns_output_and_accepts_resize() {
        let session = open_session(std::env::temp_dir(), 80, 24).unwrap();
        session.master.resize(size(96, 28)).unwrap();
        assert_eq!(session.master.get_size().unwrap().cols, 96);
        session
            .writer
            .lock()
            .unwrap()
            .write_all(b"printf '%s%s\\n' 'CORTEX-' 'PTY-FIXTURE'\n")
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let bytes: Vec<_> = session
                .transcript
                .lock()
                .unwrap()
                .bytes
                .iter()
                .copied()
                .collect();
            if String::from_utf8_lossy(&bytes).contains("CORTEX-PTY-FIXTURE") {
                return;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        panic!("interactive output did not arrive");
    }
}
