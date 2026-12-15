use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};
use std::sync::{Arc, Mutex};
use std::thread;
use std::io::{Read, Write};
use std::process::{Child, Command};
use tauri::{AppHandle, Emitter, State};

struct AppState {
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    master: Arc<Mutex<Option<Box<dyn portable_pty::MasterPty + Send>>>>,
    recording_process: Arc<Mutex<Option<Child>>>,
}

#[tauri::command]
fn init_pty(app_handle: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    // Only init once
    if state.writer.lock().unwrap().is_some() {
        return Ok(());
    }

    let pty_system = NativePtySystem::default();
    let pair = pty_system.openpty(PtySize {
        rows: 24,
        cols: 80,
        pixel_width: 0,
        pixel_height: 0,
    }).map_err(|e| e.to_string())?;

    let mut cmd = CommandBuilder::new("bash");
    cmd.env("TERM", "xterm-256color");
    // Start bash as an interactive login shell so it loads .bashrc and sets up the prompt
    cmd.arg("-l");

    let _child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let master = pair.master;

    *state.writer.lock().unwrap() = Some(writer);
    *state.master.lock().unwrap() = Some(master);

    thread::spawn(move || {
        let mut buf = [0; 2048];
        // Bytes of a multi-byte UTF-8 char split across reads, carried to the next read
        let mut pending: Vec<u8> = Vec::new();
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 { break; }
            pending.extend_from_slice(&buf[..n]);
            let emit_len = match std::str::from_utf8(&pending) {
                Ok(_) => pending.len(),
                // error_len() == None means the data ends mid-character: hold back the tail
                Err(e) if e.error_len().is_none() => e.valid_up_to(),
                // Genuinely invalid bytes: emit everything lossily
                Err(_) => pending.len(),
            };
            if emit_len == 0 { continue; }
            let output = String::from_utf8_lossy(&pending[..emit_len]).to_string();
            pending.drain(..emit_len);
            let _ = app_handle.emit("pty-output", output);
        }
    });

    Ok(())
}

#[tauri::command]
fn pty_write(state: State<'_, AppState>, data: String) {
    if let Some(writer) = state.writer.lock().unwrap().as_mut() {
        let _ = write!(writer, "{}", data);
    }
}

#[tauri::command]
fn pty_resize(state: State<'_, AppState>, rows: u16, cols: u16) {
    if let Some(master) = state.master.lock().unwrap().as_mut() {
        let _ = master.resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        });
    }
}

/// Per-process recording file, so several app instances never overwrite each other's audio.
fn record_path() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("smart_voice_record_{}.wav", std::process::id()))
}

#[tauri::command]
fn start_recording(state: State<'_, AppState>, stt_model: Option<String>) -> Result<(), String> {
    let child = Command::new("arecord")
        .args(&["-f", "S16_LE", "-c", "1", "-r", "16000"])
        .arg(record_path())
        .spawn()
        .map_err(|e| e.to_string())?;
    
    let mut proc = state.recording_process.lock().unwrap();
    *proc = Some(child);
    // Normally running since the model was selected; this restarts it if it died
    thread::spawn(move || ensure_whisper_server(stt_model_by_id(stt_model.as_deref())));
    Ok(())
}

/// whisper.cpp checkout: $SMART_VOICE_WHISPER_DIR, else `whisper_stt/` next to `src-tauri/`
/// (resolved at compile time, so the built binary works from anywhere).
fn whisper_dir() -> std::path::PathBuf {
    std::env::var_os("SMART_VOICE_WHISPER_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../whisper_stt"))
}

// First existing entry wins: GPU build before CPU build, larger model before base
const WHISPER_BINS: &[&str] = &["build-cuda/bin/whisper-cli", "build/bin/whisper-cli"];

/// A speech model the user can choose. Each has its own server port, so windows using
/// different models don't disturb each other.
struct SttModel {
    id: &'static str,
    files: &'static [&'static str],
    port: u16,
}

/// The first one is the default
const STT_MODELS: &[SttModel] = &[
    SttModel { id: "whisper", files: &["models/ggml-large-v3-turbo.bin", "models/ggml-base.bin"], port: 8722 },
    // Whisper large-v2 fine-tuned by MediaTek for Taiwanese Mandarin mixed with English
    SttModel { id: "breeze", files: &["models/ggml-breeze-asr-25-q5_0.bin"], port: 8723 },
];

/// The chosen model if it is installed, else the default
fn stt_model_by_id(id: Option<&str>) -> &'static SttModel {
    STT_MODELS
        .iter()
        .find(|m| Some(m.id) == id && first_existing(m.files).is_some())
        .unwrap_or(&STT_MODELS[0])
}

fn first_existing(candidates: &[&str]) -> Option<std::path::PathBuf> {
    candidates
        .iter()
        .map(|rel| whisper_dir().join(rel))
        .find(|p| p.exists())
}

/// The meaningful line of whisper-cli's stderr. On a crash ggml appends a gdb backtrace,
/// so the last line is noise (e.g. "wait4.c: No such file or directory"): prefer the
/// first line mentioning an error, and only then fall back to the last line.
fn whisper_error_line(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    lines
        .iter()
        .find(|l| l.to_lowercase().contains("error") && !l.starts_with('#'))
        .or_else(|| lines.last())
        .map(|l| l.to_string())
        .unwrap_or_else(|| "unknown error".to_string())
}

#[derive(serde::Serialize)]
struct SttModelInfo {
    id: &'static str,
    label: String,
}

/// Installed speech models for the UI, the default first.
#[tauri::command]
fn stt_models() -> Vec<SttModelInfo> {
    let backend = match first_existing(WHISPER_BINS) {
        Some(p) if p.to_string_lossy().contains("build-cuda") => "CUDA",
        Some(_) => "CPU",
        None => "no whisper-cli",
    };
    STT_MODELS
        .iter()
        .enumerate()
        .filter_map(|(i, m)| {
            let file = first_existing(m.files);
            // Others need the GPU: the CPU build always uses the small base model
            if i > 0 && (file.is_none() || backend != "CUDA") {
                return None;
            }
            let name = match &file {
                _ if m.id == "breeze" => "Breeze-ASR-25".to_string(),
                Some(p) => format!("Whisper {}", p.file_stem().unwrap_or_default().to_string_lossy().trim_start_matches("ggml-")),
                None => "no model".to_string(),
            };
            Some(SttModelInfo { id: m.id, label: format!("{} · {}", name, backend) })
        })
        .collect()
}

/// Load the model the user selected, so the first recording doesn't wait for it.
#[tauri::command]
fn prepare_stt(stt_model: Option<String>) {
    thread::spawn(move || ensure_whisper_server(stt_model_by_id(stt_model.as_deref())));
}

// ---- whisper-server (keeps a model loaded, shared by all instances) -----------
fn port_open(port: u16) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(300)).is_ok()
}

/// Start this model's whisper-server if it isn't running. Best effort: without it (or while it is still
/// loading) transcription uses whisper-cli. GPU build only; a CPU server gains nothing.
fn ensure_whisper_server(stt: &SttModel) {
    let dir = whisper_dir();
    if port_open(stt.port) || !dir.join("build-cuda/bin/whisper-server").exists() {
        return;
    }
    let (Some(model), Ok(app)) = (first_existing(stt.files), std::env::current_exe()) else { return };
    // Linux appends " (deleted)" once a rebuild has replaced the running binary
    let app = app.to_string_lossy().trim_end_matches(" (deleted)").to_string();
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/whisper_server.sh");
    let home = std::env::var_os("HOME").unwrap_or_default();
    let log_dir = std::path::Path::new(&home).join(".cache/smart-voice-terminal");
    let _ = std::fs::create_dir_all(&log_dir);
    let Ok(log) = std::fs::File::create(log_dir.join(format!("whisper-server-{}.log", stt.id))) else { return };
    let Ok(log_err) = log.try_clone() else { return };
    // setsid: the server outlives this instance while others are still open
    let started = Command::new("setsid")
        .arg(script)
        .arg(dir)
        .arg(model)
        .arg(stt.port.to_string())
        .arg(app)
        .stdin(std::process::Stdio::null())
        .stdout(log)
        .stderr(log_err)
        .spawn();
    match started {
        // Reap it when it exits
        Ok(mut child) => { thread::spawn(move || child.wait()); }
        Err(e) => eprintln!("could not start whisper-server: {}", e),
    }
}

/// Transcribe through whisper-server: one segment per line, like whisper-cli.
fn transcribe_with_server(port: u16, language: &str, prompt: Option<&str>) -> Result<String, String> {
    if !port_open(port) {
        return Err("not running".to_string());
    }
    let mut cmd = Command::new("curl");
    cmd.args(["-sS", "--fail", "-m", "30"])
        .arg(format!("http://127.0.0.1:{}/inference", port))
        .arg("-F").arg(format!("file=@{}", record_path().display()))
        .args(["-F", "response_format=json"])
        // --form-string: terminal text may start with "@" or "<", which -F would treat as a file
        .arg("--form-string").arg(format!("language={}", language));
    if let Some(p) = prompt {
        cmd.arg("--form-string").arg(format!("prompt={}", p));
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let reply: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    reply["text"].as_str().map(str::to_string).ok_or_else(|| format!("unexpected reply: {}", reply))
}

/// Stop arecord with SIGINT so it finalizes the WAV header; SIGKILL only as a fallback.
fn stop_arecord(mut child: Child) {
    let _ = Command::new("kill").args(["-INT", &child.id().to_string()]).status();
    for _ in 0..40 {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// A line is a whisper special token like [BLANK_AUDIO] or [Music] only if it is fully bracketed.
fn is_special_token(line: &str) -> bool {
    line.starts_with('[') && line.ends_with(']')
}

/// "[00:00:00.000 --> 00:00:10.000]  text" -> "  text"
fn strip_timestamp(line: &str) -> &str {
    let t = line.trim_start();
    if t.starts_with('[') {
        if let Some(end) = t.find(']') {
            if t[..end].contains("-->") {
                return &t[end + 1..];
            }
        }
    }
    line
}

/// Remove decoder tokens such as <|4.59|>, which Breeze writes for silence
fn strip_decoder_tokens(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(start) = rest.find("<|") {
        let Some(len) = rest[start..].find("|>") else { break };
        out.push_str(&rest[..start]);
        rest = &rest[start + len + 2..];
    }
    out + rest
}

/// One segment per line: strip timestamps and decoder tokens, drop empty lines and special tokens
fn clean_transcript(text: &str) -> String {
    text.lines()
        .map(|l| strip_decoder_tokens(strip_timestamp(l)).trim().to_string())
        .filter(|l| !l.is_empty())
        .filter(|l| !is_special_token(l))
        .collect::<Vec<_>>()
        .join("\n")
}

#[tauri::command]
async fn stop_recording_and_transcribe(
    state: State<'_, AppState>,
    language: Option<String>,
    prompt: Option<String>,
    stt_model: Option<String>,
) -> Result<String, String> {
    // 1. Stop recording
    let child = state
        .recording_process
        .lock()
        .unwrap()
        .take()
        .ok_or_else(|| "Not recording".to_string())?;

    // 2. Run whisper off the async runtime so the UI stays responsive
    tauri::async_runtime::spawn_blocking(move || {
        stop_arecord(child);

        let stt = stt_model_by_id(stt_model.as_deref());
        let language = language.filter(|l| !l.trim().is_empty()).unwrap_or_else(|| "auto".to_string());
        let prompt = prompt.filter(|p| !p.trim().is_empty());

        // Fast path: the server that keeps the model loaded
        match transcribe_with_server(stt.port, &language, prompt.as_deref()) {
            Ok(text) => {
                let _ = std::fs::remove_file(record_path());
                return Ok(clean_transcript(&text));
            }
            Err(e) => eprintln!("whisper-server: {}; using whisper-cli", e),
        }

        // All existing builds, GPU first: if the CUDA build fails (e.g. CUDA can't get
        // memory because LLMs + page cache fill the GB10's unified memory), retry on CPU.
        let bins: Vec<std::path::PathBuf> = WHISPER_BINS
            .iter()
            .map(|rel| whisper_dir().join(rel))
            .filter(|p| p.exists())
            .collect();
        if bins.is_empty() {
            let _ = std::fs::remove_file(record_path());
            return Err("whisper-cli not found (build whisper_stt first)".to_string());
        }
        let model = first_existing(stt.files).ok_or("No whisper model found in whisper_stt/models")?;

        // Attempts: GPU build, the GPU build again after a pause (the OOM is often
        // momentary), then the CPU build with the small base model (large-v3-turbo on CPU
        // takes ~1 min for 10 s of audio, base ~4 s).
        let base = whisper_dir().join("models/ggml-base.bin");
        let mut attempts: Vec<(&std::path::PathBuf, &std::path::PathBuf)> = Vec::new();
        for bin in &bins {
            if bin.to_string_lossy().contains("build-cuda") {
                attempts.push((bin, &model));
                attempts.push((bin, &model));
            } else {
                attempts.push((bin, if base.exists() { &base } else { &model }));
            }
        }

        let mut last_err = String::new();
        let mut output = None;
        for (i, (bin, model)) in attempts.iter().enumerate() {
            if i > 0 {
                std::thread::sleep(std::time::Duration::from_millis(1000));
            }
            let mut cmd = Command::new(bin);
            cmd.arg("-m").arg(model)
                .arg("-f").arg(record_path())
                // Timestamps kept on purpose: one line per segment, so the pauses between
                // segments survive and the frontend can punctuate them (Chinese has no spaces)
                .arg("-np") // no prints/headers
                .args(["-l", &language]);
            // Initial prompt biases decoding toward vocabulary seen in the terminal
            if let Some(p) = &prompt {
                cmd.args(["--prompt", p]);
            }
            match cmd.output() {
                Ok(o) if o.status.success() => {
                    output = Some(o);
                    break;
                }
                Ok(o) => {
                    last_err = whisper_error_line(&String::from_utf8_lossy(&o.stderr));
                    eprintln!("whisper-cli failed ({}): {}", bin.display(), last_err);
                }
                Err(e) => last_err = e.to_string(),
            }
        }
        let _ = std::fs::remove_file(record_path());
        let output = output.ok_or_else(|| format!("whisper-cli failed: {}", last_err))?;

        Ok(clean_transcript(&String::from_utf8_lossy(&output.stdout)))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---- Read-aloud TTS (Kokoro sidecar, shared by all instances) ----------------
const TTS_PORT: u16 = 8721;

fn tts_server_up() -> bool {
    port_open(TTS_PORT)
}

/// Python with kokoro_onnx: $SMART_VOICE_TTS_PYTHON, else EchoMentor's venv.
fn tts_python() -> std::path::PathBuf {
    std::env::var_os("SMART_VOICE_TTS_PYTHON")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            let home = std::env::var_os("HOME").unwrap_or_default();
            std::path::Path::new(&home).join("proj_English_EchoMentor/.venv/bin/python")
        })
}

/// Start the TTS server if nothing listens on its port yet. Returns the base URL; the
/// frontend polls /health because loading the model takes a few seconds.
#[tauri::command]
fn ensure_tts_server() -> Result<String, String> {
    let url = format!("http://127.0.0.1:{}", TTS_PORT);
    if tts_server_up() {
        return Ok(url);
    }
    let python = tts_python();
    if !python.exists() {
        return Err(format!("TTS python not found: {} (set SMART_VOICE_TTS_PYTHON)", python.display()));
    }
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/tts_server.py");
    let home = std::env::var_os("HOME").unwrap_or_default();
    let log_dir = std::path::Path::new(&home).join(".cache/smart-voice-terminal");
    let _ = std::fs::create_dir_all(&log_dir);
    let log = std::fs::File::create(log_dir.join("tts-server.log")).map_err(|e| e.to_string())?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;
    // setsid: the server outlives this instance so other instances keep using it
    Command::new("setsid")
        .arg(python)
        .arg("-I")
        .arg(script)
        .args(["--port", &TTS_PORT.to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(log)
        .stderr(log_err)
        .spawn()
        .map_err(|e| format!("could not start TTS server: {}", e))?;
    Ok(url)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // WebKitGTK's DMA-BUF renderer fails on NVIDIA (KMS "Permission denied") and leaves a blank window
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    let app_state = AppState {
        writer: Arc::new(Mutex::new(None)),
        master: Arc::new(Mutex::new(None)),
        recording_process: Arc::new(Mutex::new(None)),
    };

    tauri::Builder::default()
        .manage(app_state)
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![init_pty, pty_write, pty_resize, start_recording, stop_recording_and_transcribe, stt_models, prepare_stt, ensure_tts_server])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::clean_transcript;

    #[test]
    fn drops_decoder_tokens_and_keeps_speech() {
        assert_eq!(clean_transcript("<|4.59|>\n"), "");
        assert_eq!(clean_transcript(" git status <|2.00|>\n[BLANK_AUDIO]\n"), "git status");
        assert_eq!(clean_transcript("[00:00:00.000 --> 00:00:02.000]  a <| b |> c"), "a  c");
        assert_eq!(clean_transcript("cat <| file"), "cat <| file");
    }
}
