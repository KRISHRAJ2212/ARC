use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WindowEvent,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_shell::ShellExt;

const WAV_ZEN_BYTES: &[u8] = include_bytes!("../../src/assets/alarm_zen.wav");
const WAV_PULSE_BYTES: &[u8] = include_bytes!("../../src/assets/alarm_pulse.wav");
const WAV_BELL_BYTES: &[u8] = include_bytes!("../../src/assets/alarm_bell.wav");
const WAV_LULLABY_BYTES: &[u8] = include_bytes!("../../src/assets/alarm_lullaby.wav");
const WAV_SUNRISE_BYTES: &[u8] = include_bytes!("../../src/assets/alarm_sunrise.wav");
const WAV_CRYSTAL_BYTES: &[u8] = include_bytes!("../../src/assets/alarm_crystal.wav");

#[derive(Clone, Default)]
struct MediaSnapshot {
    playing: bool,
    title: String,
    artist: String,
}

static MEDIA_STATE: OnceLock<Arc<Mutex<MediaSnapshot>>> = OnceLock::new();
static MEDIA_CMD_TX: OnceLock<Mutex<mpsc::Sender<String>>> = OnceLock::new();

#[derive(Serialize, Deserialize)]
struct ActiveWindowInfo {
    process: String,
    title: String,
    idle_seconds: f64,
    media_playing: bool,
    media_title: String,
    media_artist: String,
}

#[derive(Serialize, Deserialize)]
struct UpdateCheckResult {
    current_version: String,
    latest_version: String,
    update_available: bool,
    download_url: String,
    is_exe: bool,
    release_notes: String,
}

static BASE_DIR: OnceLock<PathBuf> = OnceLock::new();

fn get_base_dir() -> PathBuf {
    BASE_DIR
        .get_or_init(|| {
            let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".to_string());
            let dir = PathBuf::from(base).join("ArcWorkspace");
            let _ = fs::create_dir_all(dir.join("data"));
            let _ = fs::create_dir_all(dir.join("notes"));
            let _ = fs::create_dir_all(dir.join("audio"));
            let audio_dir = dir.join("audio");
            let wavs: [(&str, &[u8]); 6] = [
                ("alarm_zen.wav", WAV_ZEN_BYTES),
                ("alarm_pulse.wav", WAV_PULSE_BYTES),
                ("alarm_bell.wav", WAV_BELL_BYTES),
                ("alarm_lullaby.wav", WAV_LULLABY_BYTES),
                ("alarm_sunrise.wav", WAV_SUNRISE_BYTES),
                ("alarm_crystal.wav", WAV_CRYSTAL_BYTES),
            ];
            for (name, bytes) in wavs {
                let p = audio_dir.join(name);
                if !p.exists() {
                    let _ = fs::write(p, bytes);
                }
            }
            dir
        })
        .clone()
}

fn get_data_path() -> PathBuf {
    get_base_dir().join("data").join("arc_data.json")
}

#[cfg(windows)]
fn get_local_hhmm_key() -> (String, String) {
    use windows_sys::Win32::Foundation::SYSTEMTIME;
    use windows_sys::Win32::System::SystemInformation::GetLocalTime;
    let mut st = SYSTEMTIME {
        wYear: 0,
        wMonth: 0,
        wDayOfWeek: 0,
        wDay: 0,
        wHour: 0,
        wMinute: 0,
        wSecond: 0,
        wMilliseconds: 0,
    };
    unsafe {
        GetLocalTime(&mut st);
    }
    let hhmm = format!("{:02}:{:02}", st.wHour, st.wMinute);
    let key = format!("{:04}-{:02}-{:02}_{}", st.wYear, st.wMonth, st.wDay, hhmm);
    (hhmm, key)
}

#[cfg(windows)]
fn play_wav_internal(tone: &str, custom_path: &str) -> bool {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_FILENAME, SND_NODEFAULT};

    let dir = get_base_dir().join("audio");
    let target_path = if tone == "custom" && !custom_path.is_empty() && custom_path.to_lowercase().ends_with(".wav") {
        PathBuf::from(custom_path)
    } else if tone == "custom" && !custom_path.is_empty() {
        // Non-WAV custom audio (.mp3/.ogg/.m4a) is played by WebView HTML5 Audio
        return false;
    } else {
        let fname = match tone {
            "pulse" => "alarm_pulse.wav",
            "bell" => "alarm_bell.wav",
            "lullaby" => "alarm_lullaby.wav",
            "sunrise" => "alarm_sunrise.wav",
            "crystal" => "alarm_crystal.wav",
            _ => "alarm_zen.wav",
        };
        dir.join(fname)
    };

    if !target_path.exists() {
        return false;
    }
    let path_str = target_path.to_string_lossy().to_string();
    let wide: Vec<u16> = OsStr::new(&path_str)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        PlaySoundW(
            wide.as_ptr(),
            std::ptr::null_mut(),
            SND_FILENAME | SND_ASYNC | SND_NODEFAULT,
        ) != 0
    }
}

fn start_alarm_worker(app: AppHandle) {
    #[cfg(windows)]
    std::thread::spawn(move || {
        use std::time::Duration;
        let mut last_checked_key = String::new();
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let (hhmm, min_key) = get_local_hhmm_key();
            if min_key == last_checked_key {
                continue;
            }
            last_checked_key = min_key.clone();
            let Ok(raw) = fs::read_to_string(get_data_path()) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            let Some(alarms) = val.get("alarms").and_then(|a| a.as_array()) else {
                continue;
            };

            for alarm in alarms {
                let t = alarm.get("time").and_then(|x| x.as_str()).unwrap_or("");
                if t == hhmm {
                    let label = alarm
                        .get("label")
                        .and_then(|x| x.as_str())
                        .unwrap_or("Scheduled Alarm")
                        .to_string();
                    let kind = alarm
                        .get("kind")
                        .and_then(|x| x.as_str())
                        .unwrap_or("study")
                        .to_string();
                    let quiet = val.get("quietMode").and_then(|x| x.as_bool()).unwrap_or(false);
                    let tone = val.get("alarmTone").and_then(|x| x.as_str()).unwrap_or("zen");
                    let custom_path = val.get("customAlarmPath").and_then(|x| x.as_str()).unwrap_or("");
                    let flash_enabled = val.get("cornerFlashEnabled").and_then(|x| x.as_bool()).unwrap_or(true);
                    let flash_color = val
                        .get("cornerFlashColor")
                        .and_then(|x| x.as_str())
                        .unwrap_or("#4ade80")
                        .to_string();

                    let native_played = if !quiet {
                        play_wav_internal(tone, custom_path)
                    } else {
                        true
                    };

                    if let Some(pill) = app.get_webview_window("pill") {
                        let _ = pill.show();
                    }
                    let _ = app.emit(
                        "pill-alarm",
                        serde_json::json!({ "label": label, "kind": kind, "time": hhmm }),
                    );
                    if flash_enabled {
                        trigger_corner_flash(app.clone(), flash_color, true, Some(true));
                    }
                    let _ = app.emit(
                        "alarm-fired",
                        serde_json::json!({
                            "time": hhmm,
                            "label": label,
                            "kind": kind,
                            "nativePlayed": native_played
                        }),
                    );
                    break;
                }
            }
        }
    });
}

#[cfg(windows)]
fn send_hardware_media_key(key: &str) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP, VK_MEDIA_NEXT_TRACK, VK_MEDIA_PLAY_PAUSE, VK_MEDIA_PREV_TRACK,
    };
    let vk = match key {
        "play_pause" => VK_MEDIA_PLAY_PAUSE,
        "next" => VK_MEDIA_NEXT_TRACK,
        "prev" => VK_MEDIA_PREV_TRACK,
        _ => return,
    };
    unsafe {
        let inputs = [
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk,
                        wScan: 0,
                        dwFlags: KEYEVENTF_EXTENDEDKEY,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk,
                        wScan: 0,
                        dwFlags: KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
        ];
        SendInput(2, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32);
    }
}

fn start_media_worker() {
    let state = MEDIA_STATE
        .get_or_init(|| Arc::new(Mutex::new(MediaSnapshot::default())))
        .clone();
    let (tx, rx) = mpsc::channel::<String>();
    let _ = MEDIA_CMD_TX.set(Mutex::new(tx));

    #[cfg(windows)]
    std::thread::spawn(move || {
        use std::time::Duration;
        use windows::Media::Control::{
            GlobalSystemMediaTransportControlsSessionManager,
            GlobalSystemMediaTransportControlsSessionPlaybackStatus,
        };
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }

        let mut mgr_opt = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
            .ok()
            .and_then(|op| op.get().ok());

        loop {
            if mgr_opt.is_none() {
                mgr_opt = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
                    .ok()
                    .and_then(|op| op.get().ok());
            }

            while let Ok(cmd) = rx.try_recv() {
                let mut handled = false;
                if let Some(ref mgr) = mgr_opt {
                    let target_sess = (|| {
                        if let Ok(sessions) = mgr.GetSessions() {
                            let count = sessions.Size().unwrap_or(0);
                            for i in 0..count {
                                if let Ok(s) = sessions.GetAt(i) {
                                    if let Ok(info) = s.GetPlaybackInfo() {
                                        if let Ok(st) = info.PlaybackStatus() {
                                            if st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing {
                                                return Some(s);
                                            }
                                        }
                                    }
                                }
                            }
                            if let Ok(cur) = mgr.GetCurrentSession() {
                                return Some(cur);
                            }
                            if count > 0 {
                                return sessions.GetAt(0).ok();
                            }
                        }
                        mgr.GetCurrentSession().ok()
                    })();

                    if let Some(sess) = target_sess {
                        handled = match cmd.as_str() {
                            "play_pause" => sess
                                .TryTogglePlayPauseAsync()
                                .ok()
                                .and_then(|op| op.get().ok())
                                .unwrap_or(false),
                            "next" => sess
                                .TrySkipNextAsync()
                                .ok()
                                .and_then(|op| op.get().ok())
                                .unwrap_or(false),
                            "prev" => sess
                                .TrySkipPreviousAsync()
                                .ok()
                                .and_then(|op| op.get().ok())
                                .unwrap_or(false),
                            _ => false,
                        };
                    }
                }
                if !handled {
                    send_hardware_media_key(&cmd);
                }
            }

            let mut snap = MediaSnapshot::default();
            if let Some(ref mgr) = mgr_opt {
                let mut chosen = None;
                if let Ok(sessions) = mgr.GetSessions() {
                    let count = sessions.Size().unwrap_or(0);
                    for i in 0..count {
                        if let Ok(s) = sessions.GetAt(i) {
                            if let Ok(info) = s.GetPlaybackInfo() {
                                if let Ok(st) = info.PlaybackStatus() {
                                    if st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing {
                                        snap.playing = true;
                                        chosen = Some(s);
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
                if chosen.is_none() {
                    if let Ok(cur) = mgr.GetCurrentSession() {
                        if let Ok(info) = cur.GetPlaybackInfo() {
                            if let Ok(st) = info.PlaybackStatus() {
                                snap.playing = st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing;
                            }
                        }
                        chosen = Some(cur);
                    }
                }
                if let Some(sess) = chosen {
                    if let Ok(op) = sess.TryGetMediaPropertiesAsync() {
                        if let Ok(props) = op.get() {
                            if let Ok(t) = props.Title() {
                                snap.title = t.to_string();
                            }
                            if let Ok(a) = props.Artist() {
                                snap.artist = a.to_string();
                            }
                        }
                    }
                }
            }

            if let Ok(mut guard) = state.lock() {
                *guard = snap;
            }

            if let Ok(cmd) = rx.recv_timeout(Duration::from_millis(400)) {
                let mut handled = false;
                if let Some(ref mgr) = mgr_opt {
                    if let Ok(sess) = mgr.GetCurrentSession() {
                        handled = match cmd.as_str() {
                            "play_pause" => sess.TryTogglePlayPauseAsync().ok().and_then(|o| o.get().ok()).unwrap_or(false),
                            "next" => sess.TrySkipNextAsync().ok().and_then(|o| o.get().ok()).unwrap_or(false),
                            "prev" => sess.TrySkipPreviousAsync().ok().and_then(|o| o.get().ok()).unwrap_or(false),
                            _ => false,
                        };
                    }
                }
                if !handled {
                    send_hardware_media_key(&cmd);
                }
            }
        }
    });
}

#[tauri::command]
fn load_user_data() -> String {
    let p = get_data_path();
    fs::read_to_string(p).unwrap_or_else(|_| "{}".to_string())
}

#[tauri::command]
fn save_user_data(json_str: String) -> Result<(), String> {
    let p = get_data_path();
    fs::write(p, json_str).map_err(|e| e.to_string())
}

#[tauri::command]
fn reset_user_data() -> Result<(), String> {
    let p = get_data_path();
    if p.exists() {
        fs::remove_file(p).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn save_chapter_file(rel_key: String, file_name: String, bytes: Vec<u8>) -> Result<String, String> {
    let safe_key = rel_key.replace(|c: char| !c.is_alphanumeric() && c != '_', "_");
    let dir = get_base_dir().join("notes").join(safe_key);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(&file_name);
    fs::write(&dest, bytes).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().to_string())
}

#[tauri::command]
fn save_custom_audio(file_name: String, bytes: Vec<u8>) -> Result<String, String> {
    let dir = get_base_dir().join("audio");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(&file_name);
    fs::write(&dest, bytes).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().to_string())
}

#[tauri::command]
fn read_file_bytes(file_path: String) -> Result<Vec<u8>, String> {
    fs::read(&file_path).map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(deprecated)]
fn open_external_target(target: String, mode: Option<String>, app: AppHandle) -> Result<(), String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let m = mode.unwrap_or_else(|| "link".to_string());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        if m == "pwa" && (trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
            let arg = format!("--app={}", trimmed);
            let launched = std::process::Command::new("msedge")
                .arg(&arg)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .or_else(|_| {
                    std::process::Command::new("chrome")
                        .arg(&arg)
                        .creation_flags(CREATE_NO_WINDOW)
                        .spawn()
                });
            if launched.is_ok() {
                return Ok(());
            }
        }

        let lower = trimmed.to_lowercase();
        if m == "exe" || m == "pwa" || lower.ends_with(".exe") || lower.ends_with(".lnk") {
            let _ = std::process::Command::new("cmd")
                .args(["/C", "start", "", trimmed])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
            return Ok(());
        }
    }

    app.shell().open(trimmed, None).map_err(|e| e.to_string())?;
    Ok(())
}

static PICKER_OPEN: AtomicBool = AtomicBool::new(false);

#[tauri::command]
async fn pick_launch_target(kind: String) -> String {
    if PICKER_OPEN
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return String::new();
    }

    let res = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let (filter, init_dir) = if kind == "pwa" {
                (
                    "Web App Shortcuts (*.lnk;*.url)|*.lnk;*.url|Applications (*.exe;*.apk)|*.exe;*.apk|All Files (*.*)|*.*",
                    r"$env:APPDATA\Microsoft\Windows\Start Menu\Programs",
                )
            } else {
                (
                    "Applications (*.exe;*.lnk;*.apk)|*.exe;*.lnk;*.apk|All Files (*.*)|*.*",
                    "$env:ProgramFiles",
                )
            };
            let ps = format!(
                concat!(
                    "Add-Type -AssemblyName System.Windows.Forms; ",
                    "[System.Windows.Forms.Application]::EnableVisualStyles(); ",
                    "$owner = New-Object System.Windows.Forms.Form; ",
                    "$owner.TopMost = $true; ",
                    "$owner.ShowInTaskbar = $false; ",
                    "$owner.StartPosition = 'CenterScreen'; ",
                    "$owner.Width = 1; $owner.Height = 1; $owner.Opacity = 0; ",
                    "$f = New-Object System.Windows.Forms.OpenFileDialog; ",
                    "$f.Title = 'Select App, Shortcut, or File for Arc.'; ",
                    "$f.Filter = '{}'; ",
                    "$f.RestoreDirectory = $true; ",
                    "$d = \"{}\"; ",
                    "if ($d -and (Test-Path $d)) {{ $f.InitialDirectory = $d }}; ",
                    "$owner.Show(); $owner.Activate(); ",
                    "if ($f.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {{ Write-Output $f.FileName }}; ",
                    "$owner.Close(); $owner.Dispose()"
                ),
                filter, init_dir
            );
            if let Ok(out) = std::process::Command::new("powershell")
                .args(["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", &ps])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
            {
                return String::from_utf8_lossy(&out.stdout).trim().to_string();
            }
        }
        String::new()
    })
    .await
    .unwrap_or_default();

    PICKER_OPEN.store(false, Ordering::SeqCst);
    res
}

fn apply_windows_autostart(enable: bool) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let run_key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        if enable {
            if let Ok(exe) = std::env::current_exe() {
                let exe_quoted = format!("\"{}\"", exe.to_string_lossy());
                return std::process::Command::new("reg")
                    .args(["add", run_key, "/v", "ArcStudyWorkspace", "/t", "REG_SZ", "/d", &exe_quoted, "/f"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
            }
            return false;
        } else {
            let _ = std::process::Command::new("reg")
                .args(["delete", run_key, "/v", "ArcStudyWorkspace", "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
            return true;
        }
    }
    #[cfg(not(windows))]
    {
        let _ = enable;
        false
    }
}

#[tauri::command]
fn set_windows_autostart(enabled: bool) -> bool {
    apply_windows_autostart(enabled)
}

fn url_encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn decode_xml_entities(s: &str) -> String {
    let mut t = s.trim().to_string();
    if t.starts_with("<![CDATA[") && t.ends_with("]]>") {
        t = t[9..t.len() - 3].to_string();
    }
    t.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&apos;", "'")
}

fn extract_xml_tag(block: &str, tag: &str) -> String {
    let open_prefix = format!("<{}", tag);
    let close_tag = format!("</{}>", tag);
    if let Some(start_idx) = block.find(&open_prefix) {
        let after_open = &block[start_idx + open_prefix.len()..];
        if let Some(gt_idx) = after_open.find('>') {
            let content = &after_open[gt_idx + 1..];
            if let Some(end_idx) = content.find(&close_tag) {
                return decode_xml_entities(&content[..end_idx]);
            }
        }
    }
    String::new()
}

fn extract_source_url(block: &str) -> String {
    if let Some(s_idx) = block.find("<source") {
        let after = &block[s_idx..];
        if let Some(gt) = after.find('>') {
            let tag_header = &after[..gt];
            if let Some(u_idx) = tag_header.find("url=\"") {
                let rest = &tag_header[u_idx + 5..];
                if let Some(q_end) = rest.find('"') {
                    return decode_xml_entities(&rest[..q_end]);
                }
            }
        }
    }
    String::new()
}

fn extract_host(url_or_domain: &str) -> String {
    let s = url_or_domain.trim().to_lowercase();
    let without_scheme = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
        .unwrap_or(&s);
    let host_port = without_scheme.split('/').next().unwrap_or("");
    let host = host_port.split(':').next().unwrap_or("");
    host.strip_prefix("www.").unwrap_or(host).to_string()
}

fn is_blocked_aggregator(text: &str) -> bool {
    let low = text.to_lowercase();
    let blocked = [
        "shiksha", "careers360", "career360", "careerindia", "moneycontrol",
        "umeed", "collegedunia", "collegedekho", "jagran", "livemint",
        "hindustantimes", "timesofindia", "indiatimes", "ndtv", "indianexpress",
        "news18", "india.com", "abplive", "zeenews", "aajtak", "oneindia",
        "financialexpress", "business-standard", "republicworld", "msn.com",
        "yahoo.com", "youtube.com", "quora.com", "reddit.com", "adda247",
        "testbook", "byjus", "vedantu", "allen.ac.in", "aakash", "pw.live",
        "toppr", "embibe", "aglasem", "sarvgyan", "getmyuni", "leverageedu",
        "telegraphindia", "deccanherald", "tribuneindia", "thehindu", "scroll.in",
        "firstpost", "news9live", "freepressjournal", "indiatoday", "cnbctv18",
        "economictimes", "businessinsider", "zeebiz", "amarujala", "bhaskar",
        "livehindustan", "navbharattimes", "patrika"
    ];
    blocked.iter().any(|b| low.contains(b))
}

fn is_verified_official_host(host: &str) -> bool {
    if host.is_empty() || is_blocked_aggregator(host) {
        return false;
    }
    if host.ends_with(".gov.in")
        || host.ends_with(".nic.in")
        || host.ends_with(".gov")
        || host.ends_with(".edu.in")
        || host.ends_with(".ac.in")
    {
        return true;
    }
    let exact_official = [
        "nta.ac.in", "exams.nta.ac.in", "exams.nta.nic.in", "nta.nic.in",
        "ibps.in", "nmc.org.in", "rbi.org.in", "sbi.co.in", "ncert.nic.in",
        "cbse.gov.in", "ssc.gov.in", "upsc.gov.in", "pib.gov.in", "ugc.gov.in",
        "mcc.nic.in", "josaa.nic.in", "csab.nic.in", "nios.ac.in", "aiimsexams.ac.in",
        "jeeadv.ac.in", "iimcat.ac.in"
    ];
    exact_official
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{}", d)))
}

fn is_verified_official_item(source_url: &str, link: &str, source_name: &str) -> bool {
    if is_blocked_aggregator(source_name) || is_blocked_aggregator(source_url) || is_blocked_aggregator(link) {
        return false;
    }
    let h1 = extract_host(source_url);
    if is_verified_official_host(&h1) {
        return true;
    }
    let h2 = extract_host(link);
    if h2 != "news.google.com" && is_verified_official_host(&h2) {
        return true;
    }
    let h3 = extract_host(source_name);
    if h3.contains('.') && is_verified_official_host(&h3) {
        return true;
    }
    let sn = source_name.to_lowercase();
    sn.contains("national testing agency")
        || sn.contains("press information bureau")
        || sn.contains("pib")
        || sn.contains("staff selection commission")
        || sn.contains("union public service commission")
        || sn.contains("central board of secondary education")
        || sn.contains("national medical commission")
}

#[tauri::command]
async fn fetch_exam_notifications(
    exams: Vec<String>,
    gemini_api_key: Option<String>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::collections::HashSet;
        use std::time::Duration;

        let queries: Vec<String> = exams
            .into_iter()
            .map(|e| e.trim().to_string())
            .filter(|e| !e.is_empty())
            .take(3)
            .collect();

        if queries.is_empty() {
            return Ok(serde_json::json!({
                "items": [],
                "aiSummary": serde_json::Value::Null,
                "aiError": serde_json::Value::Null,
                "noExams": true
            }));
        }

        let agent = ureq::AgentBuilder::new()
            .timeout_read(Duration::from_secs(16))
            .timeout_write(Duration::from_secs(10))
            .timeout_connect(Duration::from_secs(8))
            .build();

        let mut seen_titles: HashSet<String> = HashSet::new();
        let mut items: Vec<serde_json::Value> = Vec::new();

        // 1. Pull strictly official-domain RSS notices for the selected exam(s)
        for exam in &queries {
            let q = format!(
                "\"{}\" (site:nta.ac.in OR site:exams.nta.nic.in OR site:nic.in OR site:gov.in OR site:pib.gov.in OR site:ac.in OR site:ibps.in OR site:nmc.org.in)",
                exam
            );
            let url = format!(
                "https://news.google.com/rss/search?q={}&hl=en-IN&gl=IN&ceid=IN:en",
                url_encode_query(&q)
            );
            let resp = agent
                .get(&url)
                .set("User-Agent", "ArcWorkspace/1.0.6")
                .call();
            if let Ok(r) = resp {
                if let Ok(xml) = r.into_string() {
                    let mut count_for_exam = 0;
                    for chunk in xml.split("<item>").skip(1) {
                        if count_for_exam >= 5 || items.len() >= 10 {
                            break;
                        }
                        let item_block = chunk.split("</item>").next().unwrap_or("");
                        let title = extract_xml_tag(item_block, "title");
                        let link = extract_xml_tag(item_block, "link");
                        let pub_date = extract_xml_tag(item_block, "pubDate");
                        let source = extract_xml_tag(item_block, "source");
                        let source_url = extract_source_url(item_block);
                        if title.is_empty() || link.is_empty() {
                            continue;
                        }
                        if !is_verified_official_item(&source_url, &link, &source) {
                            continue;
                        }
                        let norm = title.to_lowercase();
                        if seen_titles.contains(&norm) {
                            continue;
                        }
                        seen_titles.insert(norm);
                        let display_source = if !source.is_empty() {
                            source
                        } else {
                            extract_host(&source_url)
                        };
                        items.push(serde_json::json!({
                            "exam": exam,
                            "title": title,
                            "link": link,
                            "pubDate": pub_date,
                            "source": display_source,
                            "verified": true
                        }));
                        count_for_exam += 1;
                    }
                }
            }
        }

        // 2. If user provided a Gemini API key, run live Google Search Grounding strictly on official sources
        let mut ai_summary: Option<String> = None;
        let mut ai_error: Option<String> = None;

        if let Some(raw_key) = gemini_api_key {
            let api_key = raw_key.trim();
            if !api_key.is_empty() {
                let exam_list_str = queries.join(", ");
                let mut rss_context = String::new();
                for it in &items {
                    let ex = it["exam"].as_str().unwrap_or("");
                    let ti = it["title"].as_str().unwrap_or("");
                    let sr = it["source"].as_str().unwrap_or("");
                    let dt = it["pubDate"].as_str().unwrap_or("");
                    rss_context.push_str(&format!("- [{}] {} ({}, {})\n", ex, ti, sr, dt));
                }

                let grounded_prompt = format!(
                    "You are an official exam notification assistant. Search ONLY official government and conducting-body websites (.gov.in, .nic.in, nta.ac.in, exams.nta.nic.in, ssc.gov.in, upsc.gov.in, cbse.gov.in, pib.gov.in, nmc.org.in, mcc.nic.in, ibps.in, nios.ac.in) for the latest verified notices about: {}.\n\nSTRICT RULES:\n- IGNORE third-party news, media, and coaching/aggregator sites (Shiksha, Careers360, Moneycontrol, Umeed, Jagran Josh, Collegedunia, TOI, NDTV, etc.).\n- Give up to 3 crisp bullet points (under 22 words each) covering verified exam dates, registration forms, admit cards, or official syllabus notices.\n- If no new official notice is published yet, state that clearly in 1 short bullet.\n- No intro or outro.\n{}",
                    exam_list_str,
                    if rss_context.is_empty() {
                        String::new()
                    } else {
                        format!("\nVerified RSS items already found:\n{}", rss_context)
                    }
                );

                let grounded_body = serde_json::json!({
                    "contents": [{ "parts": [{ "text": grounded_prompt }] }],
                    "tools": [{ "google_search": {} }]
                });

                let models = ["gemini-2.5-flash", "gemini-3.5-flash-lite"];
                for model in models {
                    let g_url = format!(
                        "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent?key={}",
                        model, api_key
                    );
                    match agent
                        .post(&g_url)
                        .set("Content-Type", "application/json")
                        .send_json(grounded_body.clone())
                    {
                        Ok(resp) => {
                            if let Ok(json_val) = resp.into_json::<serde_json::Value>() {
                                if let Some(text) = json_val["candidates"][0]["content"]["parts"][0]["text"].as_str() {
                                    ai_summary = Some(text.trim().to_string());
                                    ai_error = None;
                                }
                                // Extract verified official links from Google Search grounding chunks
                                if let Some(chunks) = json_val["candidates"][0]["groundingMetadata"]["groundingChunks"].as_array() {
                                    let primary_exam = queries.first().cloned().unwrap_or_default();
                                    for ch in chunks {
                                        if items.len() >= 10 {
                                            break;
                                        }
                                        let uri = ch["web"]["uri"].as_str().unwrap_or("");
                                        let title = ch["web"]["title"].as_str().unwrap_or("");
                                        if uri.is_empty() || title.is_empty() {
                                            continue;
                                        }
                                        if !is_verified_official_item(title, uri, title) {
                                            continue;
                                        }
                                        let norm = title.to_lowercase();
                                        if seen_titles.contains(&norm) {
                                            continue;
                                        }
                                        seen_titles.insert(norm);
                                        items.push(serde_json::json!({
                                            "exam": primary_exam,
                                            "title": format!("Official Notice — {}", title),
                                            "link": uri,
                                            "pubDate": "Official Portal",
                                            "source": title,
                                            "verified": true
                                        }));
                                    }
                                }
                                if ai_summary.is_some() {
                                    break;
                                }
                            }
                        }
                        Err(e) => {
                            ai_error = Some(format!("AI briefing unavailable ({})", e));
                        }
                    }
                }
            }
        }

        Ok(serde_json::json!({
            "items": items,
            "aiSummary": ai_summary,
            "aiError": ai_error,
            "noExams": false
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn send_media_key(key: String) {
    if let Some(tx_lock) = MEDIA_CMD_TX.get() {
        if let Ok(tx) = tx_lock.lock() {
            let _ = tx.send(key);
        }
    }
}

#[tauri::command]
fn get_active_window_info() -> ActiveWindowInfo {
    let snap = MEDIA_STATE
        .get()
        .and_then(|s| s.lock().ok())
        .map(|g| g.clone())
        .unwrap_or_default();

    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::ProcessStatus::GetModuleBaseNameW;
        use windows_sys::Win32::System::SystemInformation::GetTickCount;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
        };
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
        };

        let mut idle_sec = 0.0;
        let mut lii = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut lii) != 0 {
            let tick = GetTickCount();
            idle_sec = (tick.saturating_sub(lii.dwTime)) as f64 / 1000.0;
        }

        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return ActiveWindowInfo {
                process: "".into(),
                title: "".into(),
                idle_seconds: idle_sec,
                media_playing: snap.playing,
                media_title: snap.title,
                media_artist: snap.artist,
            };
        }

        let len = GetWindowTextLengthW(hwnd);
        let mut title = String::new();
        if len > 0 {
            let mut buf = vec![0u16; (len + 1) as usize];
            let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if copied > 0 {
                title = String::from_utf16_lossy(&buf[..copied as usize]);
            }
        }

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let mut proc_name = String::new();
        if pid != 0 {
            let hproc = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
            if !hproc.is_null() {
                let mut pbuf = [0u16; 260];
                let plen = GetModuleBaseNameW(hproc, std::ptr::null_mut(), pbuf.as_mut_ptr(), 260);
                if plen > 0 {
                    proc_name = String::from_utf16_lossy(&pbuf[..plen as usize]);
                }
                CloseHandle(hproc);
            }
        }

        return ActiveWindowInfo {
            process: proc_name,
            title,
            idle_seconds: idle_sec,
            media_playing: snap.playing,
            media_title: snap.title,
            media_artist: snap.artist,
        };
    }

    #[cfg(not(windows))]
    ActiveWindowInfo {
        process: "".into(),
        title: "".into(),
        idle_seconds: 0.0,
        media_playing: snap.playing,
        media_title: snap.title,
        media_artist: snap.artist,
    }
}


#[tauri::command]
fn open_file_in_main_viewer(app: AppHandle, chap_key: String, sec_id: String, file_name: String) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
    let _ = app.emit(
        "open-pdf-from-widget",
        serde_json::json!({
            "chapKey": chap_key,
            "secId": sec_id,
            "fileName": file_name
        }),
    );
}

#[tauri::command]
fn show_main_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn snap_pill_dock(app: AppHandle, edge: String, expanded: Option<bool>, mode: Option<String>) {
    if let Some(pill) = app.get_webview_window("pill") {
        let is_exp = expanded.unwrap_or(false);
        let m = mode.unwrap_or_else(|| if is_exp { "expanded".to_string() } else { "compact".to_string() });
        let scale = pill.scale_factor().unwrap_or(1.0);
        let (logical_w, logical_h) = match m.as_str() {
            "expanded" => (900.0, 480.0),
            "alarm" => (336.0, 84.0),
            "hover" => (304.0, 46.0),
            _ => (168.0, 46.0),
        };
        let pill_w = (logical_w * scale) as i32;
        let pill_h = (logical_h * scale) as i32;

        let (wa_x, wa_y, wa_w, wa_h) = if let Ok(Some(mon)) = pill.primary_monitor() {
            let wa = mon.work_area();
            (wa.position.x, wa.position.y, wa.size.width as i32, wa.size.height as i32)
        } else {
            (0, 0, 1920, 1040)
        };

        let x = wa_x + (wa_w - pill_w) / 2;
        let y = if edge == "bottom" {
            let gap_bottom = (19.0 * scale) as i32;
            wa_y + wa_h - pill_h - gap_bottom
        } else {
            wa_y + (7.0 * scale) as i32
        };

        let _ = app.emit("pill-dock-edge", serde_json::json!({ "edge": edge }));
        let _ = pill.set_size(PhysicalSize::new(pill_w as u32, pill_h as u32));
        let _ = pill.set_position(PhysicalPosition::new(x, y));
        if m == "expanded" {
            let _ = pill.set_focus();
        }
    }
}

#[tauri::command]
fn sync_pill_state(
    app: AppHandle,
    time_text: String,
    playing: bool,
    dock_edge: String,
    media_title: String,
    media_artist: String,
) {
    let _ = app.emit(
        "pill-update",
        serde_json::json!({
            "time": time_text,
            "playing": playing,
            "dockEdge": dock_edge,
            "mediaTitle": media_title,
            "mediaArtist": media_artist
        }),
    );
}

#[tauri::command]
fn play_builtin_or_custom_wav(tone: String, custom_path: String) -> bool {
    #[cfg(windows)]
    {
        return play_wav_internal(&tone, &custom_path);
    }
    #[cfg(not(windows))]
    false
}

#[tauri::command]
fn stop_native_wav() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_ASYNC};
        unsafe {
            PlaySoundW(std::ptr::null(), std::ptr::null_mut(), SND_ASYNC);
        }
    }
}

#[tauri::command]
fn trigger_corner_flash(app: AppHandle, color: String, enabled: bool, persistent: Option<bool>) {
    if !enabled {
        return;
    }
    if let Some(flash) = app.get_webview_window("flash") {
        if let Ok(Some(mon)) = flash.primary_monitor() {
            let _ = flash.set_position(PhysicalPosition::new(0, 0));
            let _ = flash.set_size(PhysicalSize::new(mon.size().width, mon.size().height));
        }
        let _ = flash.set_ignore_cursor_events(true);
        let _ = flash.show();
        let _ = app.emit(
            "corner-flash-run",
            serde_json::json!({ "color": color, "persistent": persistent.unwrap_or(true) }),
        );
    }
}

#[tauri::command]
fn hide_corner_flash(app: AppHandle) {
    let _ = app.emit("corner-flash-stop", serde_json::json!({}));
    let _ = app.emit("pill-alarm-dismiss", serde_json::json!({}));
    if let Some(flash) = app.get_webview_window("flash") {
        let _ = flash.hide();
        let _ = flash.set_size(PhysicalSize::new(1, 1));
    }
}

#[tauri::command]
fn trigger_pill_alarm(app: AppHandle, label: String, kind: String, flash_color: String, flash_enabled: bool) {
    if let Some(pill) = app.get_webview_window("pill") {
        let _ = pill.show();
    }
    snap_pill_dock(app.clone(), "top".to_string(), Some(false), Some("alarm".to_string()));
    let _ = app.emit("pill-alarm", serde_json::json!({ "label": label, "kind": kind }));
    trigger_corner_flash(app, flash_color, flash_enabled, Some(true));
}

#[tauri::command]
fn check_github_update() -> Result<UpdateCheckResult, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let resp = ureq::get("https://api.github.com/repos/KRISHRAJ2212/ARC/releases/latest")
        .set("User-Agent", "Arc-Windows-Updater")
        .call()
        .map_err(|e| format!("Could not reach GitHub Releases: {}", e))?;

    let json_val: serde_json::Value = resp
        .into_json()
        .map_err(|e| format!("Failed to parse release info: {}", e))?;

    let tag = json_val["tag_name"]
        .as_str()
        .unwrap_or(&current)
        .trim_start_matches('v')
        .to_string();

    let mut dl_url = json_val["html_url"]
        .as_str()
        .unwrap_or("https://github.com/KRISHRAJ2212/ARC/releases/latest")
        .to_string();
    let mut is_exe = false;

    if let Some(assets) = json_val["assets"].as_array() {
        for a in assets {
            if let Some(name) = a["name"].as_str() {
                if name.to_lowercase().ends_with(".exe") {
                    if let Some(dl) = a["browser_download_url"].as_str() {
                        dl_url = dl.to_string();
                        is_exe = true;
                        break;
                    }
                }
            }
        }
    }

    let notes = json_val["body"].as_str().unwrap_or("").to_string();
    let is_newer = tag != current && !tag.is_empty();

    Ok(UpdateCheckResult {
        current_version: current,
        latest_version: tag,
        update_available: is_newer,
        download_url: dl_url,
        is_exe,
        release_notes: notes,
    })
}

#[tauri::command]
fn download_and_run_update(url: String, app: AppHandle) -> Result<(), String> {
    let resp = ureq::get(&url)
        .set("User-Agent", "Arc-Windows-Updater")
        .call()
        .map_err(|e| format!("Download failed: {}", e))?;

    let dest = std::env::temp_dir().join("Arc_Update_Setup.exe");
    let mut file = fs::File::create(&dest).map_err(|e| e.to_string())?;
    let mut reader = resp.into_reader();
    io::copy(&mut reader, &mut file).map_err(|e| e.to_string())?;
    drop(file);

    #[cfg(windows)]
    {
        use std::process::Command;
        Command::new(&dest).spawn().map_err(|e| e.to_string())?;
    }

    app.exit(0);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = get_base_dir();
    start_media_worker();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        let target = Shortcut::new(Some(Modifiers::ALT), Code::KeyA);
                        if shortcut == &target {
                            if let Some(win) = app.get_webview_window("main") {
                                if win.is_visible().unwrap_or(false) {
                                    let _ = win.hide();
                                } else {
                                    let _ = win.show();
                                    let _ = win.unminimize();
                                    let _ = win.set_focus();
                                }
                            }
                        }
                    }
                })
                .build(),
        )
        .setup(|app| {
            let shortcut = Shortcut::new(Some(Modifiers::ALT), Code::KeyA);
            let _ = app.global_shortcut().register(shortcut);

            snap_pill_dock(app.handle().clone(), "top".to_string(), Some(false), Some("compact".to_string()));
            if let Some(flash) = app.get_webview_window("flash") {
                let _ = flash.set_ignore_cursor_events(true);
            }
            // Ensure Arc. launches at Windows startup unless user turned it off in Settings
            let should_autostart = fs::read_to_string(get_data_path())
                .ok()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                .and_then(|v| v.get("autoStart").and_then(|b| b.as_bool()))
                .unwrap_or(true);
            if should_autostart {
                apply_windows_autostart(true);
            }
            start_alarm_worker(app.handle().clone());

            let open_i = MenuItem::with_id(app, "open", "Open Arc.", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit Arc.", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_i, &quit_i])?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .tooltip("Arc.")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(win) = tray.app_handle().get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            load_user_data,
            save_user_data,
            reset_user_data,
            save_chapter_file,
            save_custom_audio,
            read_file_bytes,
            open_external_target,
            pick_launch_target,
            set_windows_autostart,
            fetch_exam_notifications,
            send_media_key,
            get_active_window_info,
            show_main_window,
            open_file_in_main_viewer,
            snap_pill_dock,
            sync_pill_state,
            play_builtin_or_custom_wav,
            stop_native_wav,
            trigger_corner_flash,
            hide_corner_flash,
            trigger_pill_alarm,
            check_github_update,
            download_and_run_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running Arc.");
}
