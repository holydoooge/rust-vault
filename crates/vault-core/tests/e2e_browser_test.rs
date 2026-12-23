//! Real Full-Stack Browser E2E Test:
//! Boots a live Rustls HTTPS `LanServerController` serving the real embedded `ui/dist`
//! backed by a real encrypted `VaultManager` on disk, drives real headless Microsoft Edge
//! via CDP through login, Markdown creation/preview, dirty Escape confirmation, soft-delete,
//! Recycle Bin permanent-delete Cancel/Confirm safety, custom context menu, and logout,
//! and finally asserts ZERO leftover `.vblob` files remain on disk!
//!
//! Run with:
//!   cargo test -p vault-core --test e2e_browser_test -- --ignored --nocapture

use std::path::PathBuf;
use std::process::Command;
use tempfile::TempDir;
use vault_core::models::{KdfParams, VaultConfig};
use vault_core::server::LanServerController;
use vault_core::vault::VaultManager;

fn fast_kdf() -> KdfParams {
    KdfParams {
        algorithm: "argon2id".to_string(),
        m_cost_kib: 8 * 1024,
        t_cost: 1,
        p_cost: 1,
    }
}

#[tokio::test]
#[ignore]
async fn e2e_real_edge_browser_full_stack_qa() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("E2eMaster#2026").await.unwrap();

    // Pick a free ephemeral port by briefly binding and releasing
    let free_port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };

    vault
        .update_config(VaultConfig {
            lan_port: free_port,
            lan_read_only: false,
            allow_lan_unlock: false,
            ..Default::default()
        })
        .unwrap();

    let lan = LanServerController::new(vault.clone());
    let status = lan.start(Some(free_port)).await.unwrap();
    assert!(status.running);

    // Give TLS listener a moment to accept connections
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("e2e_edge_runner.mjs");
    let url = format!("https://127.0.0.1:{free_port}");

    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(&script)
            .arg(&url)
            .arg("E2eMaster#2026")
            .output()
            .expect("failed to execute node e2e_edge_runner.mjs")
    })
    .await
    .unwrap();

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    println!("--- E2E STDOUT ---\n{stdout}");
    if !stderr.is_empty() {
        eprintln!("--- E2E STDERR ---\n{stderr}");
    }

    assert!(
        output.status.success(),
        "Real Edge E2E test failed with status {:?}",
        output.status
    );

    // Verify on disk that permanently deleting the file via the browser left ZERO orphan `.vblob` files!
    let remaining_blobs: Vec<_> = std::fs::read_dir(vault.blobs_dir())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("vblob"))
        .collect();
    assert!(
        remaining_blobs.is_empty(),
        "Expected 0 .vblob files on disk after browser permanent delete, found {:?}",
        remaining_blobs
    );

    lan.stop();
}

#[tokio::test]
#[ignore]
async fn e2e_real_edge_live_hls_transcoding_resolution_switch() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("HlsMaster#2026").await.unwrap();

    // Synthesize a real 1280x720 H.264 + AAC 16-second MP4 (4 HLS segments) in RAM & encrypt it
    let mp4_bytes = vault_core::transcoder::generate_test_mp4_bytes(1280, 720, 16).unwrap();
    let entry = vault
        .import_from_reader(
            std::io::Cursor::new(mp4_bytes),
            "demo_720p.mp4",
            None,
            Some("video/mp4".to_string()),
        )
        .await
        .unwrap();

    // Start Desktop LocalMediaServer too so we also verify cross-origin Desktop CORS + Tauri CSP in real Edge!
    let local_media = vault_core::server::LocalMediaServer::start(vault.clone())
        .await
        .unwrap();
    let desktop_ticket = vault.issue_stream_ticket(&entry.id).unwrap();
    let desktop_hls_url = format!(
        "http://127.0.0.1:{}/local/files/{}/hls/480p/index.m3u8?ticket={}",
        local_media.port, entry.id, desktop_ticket
    );

    let free_port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    vault
        .update_config(VaultConfig {
            lan_port: free_port,
            lan_read_only: true, // Verify live HLS transcoding works even in Read-Only LAN mode!
            allow_lan_unlock: false,
            ..Default::default()
        })
        .unwrap();

    let lan = LanServerController::new(vault.clone());
    lan.start(Some(free_port)).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    let url = format!("https://127.0.0.1:{free_port}");
    let script = r##"
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(err => err ? reject(err) : resolve(port));
    });
  });
}

const [baseUrl, password, desktopHlsUrl] = process.argv.slice(1);
const edgeBin = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].find(p => fs.existsSync(p));
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-e2e-hls-"));
const debugPort = await allocateFreePort();
const browser = spawn(edgeBin, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--ignore-certificate-errors", "--autoplay-policy=no-user-gesture-required",
  "--window-size=1280,820", `--remote-debugging-port=${debugPort}`,
  `--user-data-dir=${userDataDir}`, "about:blank"
], { stdio: "ignore" });

const sleep = ms => new Promise(r => setTimeout(r, ms));
let wsUrl;
for (let i = 0; i < 80; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const list = await r.json();
    const p = list.find(x => x.type === "page" && x.webSocketDebuggerUrl);
    if (p) { wsUrl = p.webSocketDebuggerUrl; break; }
  } catch {}
  await sleep(100);
}
const ws = new WebSocket(wsUrl);
await new Promise(r => ws.addEventListener("open", r, { once: true }));
let seq = 1;
const pending = new Map();
const errors = [];
ws.addEventListener("message", ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(m.error.message)) : resolve(m.result);
  } else if (m.method === "Runtime.exceptionThrown") {
    errors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text);
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = seq++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const ev = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
  return r.result?.value;
};
const waitFor = async (fnStr, label, timeout = 25000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await ev(`(${fnStr})()`);
    if (v) return v;
    await sleep(150);
  }
  const diag = await ev(`(() => {
    const v = document.querySelector('.art-video-player video');
    const l = document.querySelector('.art-loading');
    const n = document.querySelector('.art-notice-inner');
    return {
      w: v?.videoWidth, h: v?.videoHeight, rs: v?.readyState, t: v?.currentTime,
      paused: v?.paused, src: v?.currentSrc, err: v?.error?.code,
      loadingVis: l ? getComputedStyle(l).display : null,
      notice: n?.textContent || ''
    };
  })()`);
  throw new Error("Timeout waiting for: " + label + " | diag=" + JSON.stringify(diag));
};

try {
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.navigate", { url: baseUrl });

  await waitFor(`() => !!document.querySelector('input[type="password"]')`, "login input");
  await ev(`(() => {
    const inp = document.querySelector('input[type="password"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inp, ${JSON.stringify(password)});
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('button[type="submit"]').click();
  })()`);

  await waitFor(`() => [...document.querySelectorAll('*')].some(e => e.textContent?.trim() === 'demo_720p.mp4')`, "demo_720p.mp4 card");
  await ev(`[...document.querySelectorAll('*')].find(e => e.textContent?.trim() === 'demo_720p.mp4').click()`);

  // 1. Wait for original 1280x720 video to decode
  const origDims = await waitFor(`() => {
    const v = document.querySelector('.art-video-player video');
    return v && v.videoWidth === 1280 && v.videoHeight === 720 ? { w: v.videoWidth, h: v.videoHeight, rs: v.readyState } : null;
  }`, "original 1280x720 decode");
  console.log("[HLS-E2E] Original stream decoded:", JSON.stringify(origDims));

  // 1b. Right-click video player -> open custom YouTube-style Stats for Nerds HUD!
  await ev(`(() => {
    const p = document.querySelector('.art-video-player');
    const r = p.getBoundingClientRect();
    p.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 120, clientY: r.top + 120 }));
  })()`);
  await waitFor(`() => !!document.querySelector('[data-testid="video-context-menu"]')`, "player custom context menu");
  await ev(`[...document.querySelectorAll('[data-testid="video-context-menu"] button')].find(b => b.textContent?.includes('详细统计信息')).click()`);
  const origStatsText = await waitFor(`() => {
    const hud = document.querySelector('[data-testid="video-stats-overlay"]');
    const t = hud?.textContent || '';
    return t.includes('demo_720p.mp4') && t.includes('原画直出') && t.includes('1280×720') ? t : null;
  }`, "live stats HUD in original mode");
  console.log("[HLS-E2E] Stats HUD opened via right-click (Original):", origStatsText.slice(0, 140));

  // 2. Open Artplayer Settings gear -> 画质 -> verify 480P/360P present and 1080P absent -> click 480P!
  await waitFor(`() => !!document.querySelector('.art-control-setting')`, "setting gear");
  await ev(`document.querySelector('.art-control-setting').click()`);
  await waitFor(`() => [...document.querySelectorAll('.art-setting-item')].some(e => e.textContent?.includes('画质'))`, "quality menu");
  await ev(`[...document.querySelectorAll('.art-setting-item')].find(e => e.textContent?.includes('画质')).click()`);

  const menuText = await waitFor(`() => {
    const s = document.querySelector('.art-settings')?.textContent || '';
    return s.includes('480P') && s.includes('360P') ? s : null;
  }`, "quality options 480P & 360P");
  if (menuText.includes("1080P")) throw new Error("1080P must not appear for 720P source! " + menuText);

  await ev(`[...document.querySelectorAll('.art-setting-item')].find(e => e.textContent?.includes('480P')).click()`);

  // 3. Verify 854x480 decodes, spinner hides, Stats HUD updates live to HLS/480P/seg_N, AND playback crosses seg_0 -> seg_1!
  const hls480 = await waitFor(`() => {
    const v = document.querySelector('.art-video-player video');
    const l = document.querySelector('.art-loading');
    const hud = document.querySelector('[data-testid="video-stats-overlay"]');
    const hudText = hud?.textContent || '';
    const spinnerHidden = !l || getComputedStyle(l).display === 'none';
    const hudLiveHls = hudText.includes('转码 480P') && hudText.includes('854×480') && hudText.includes('seg_');
    if (v && v.readyState >= 3 && v.videoWidth === 854 && v.videoHeight === 480 && spinnerHidden && !v.paused && hudLiveHls) {
      if (v.playbackRate < 2) v.playbackRate = 2; // speed up crossing seg_0 -> seg_1 boundary
      if (v.currentTime >= 5.0) {
        return { w: v.videoWidth, h: v.videoHeight, t: Number(v.currentTime.toFixed(2)), spinnerHidden, hudSample: hudText.slice(0, 160) };
      }
    }
    return null;
  }`, "live 480P advancing past seg_0->seg_1 (>=5.0s) with live Stats HUD");
  console.log("[HLS-E2E] 480P + live Stats HUD crossed seg_0->seg_1 smoothly:", JSON.stringify(hls480));

  // Verify closing Stats HUD via its × button
  await ev(`document.querySelector('[data-testid="video-stats-overlay"] button[aria-label="关闭统计信息"]').click()`);
  await waitFor(`() => !document.querySelector('[data-testid="video-stats-overlay"]')`, "Stats HUD closed cleanly");

  // 4. Mid-video quality switch at t >= 5.0s: 480P -> 360P (verifies startPosition seek & mid-video transcode!)
  await ev(`document.querySelector('.art-control-setting').click()`);
  await waitFor(`() => [...document.querySelectorAll('.art-setting-item')].some(e => e.textContent?.includes('画质'))`, "quality menu 2");
  await ev(`[...document.querySelectorAll('.art-setting-item')].find(e => e.textContent?.includes('画质')).click()`);
  await waitFor(`() => [...document.querySelectorAll('.art-setting-item')].some(e => e.textContent?.includes('360P'))`, "360P item");
  await ev(`[...document.querySelectorAll('.art-setting-item')].find(e => e.textContent?.includes('360P')).click()`);

  const hls360 = await waitFor(`() => {
    const v = document.querySelector('.art-video-player video');
    const l = document.querySelector('.art-loading');
    const spinnerHidden = !l || getComputedStyle(l).display === 'none';
    if (v && v.readyState >= 3 && v.videoWidth === 640 && v.videoHeight === 360 && spinnerHidden && v.currentTime >= 6.5) {
      return { w: v.videoWidth, h: v.videoHeight, t: Number(v.currentTime.toFixed(2)), spinnerHidden };
    }
    return null;
  }`, "mid-video switch to 360P resuming & advancing >= 6.5s");
  console.log("[HLS-E2E] Mid-video 360P switch succeeded:", JSON.stringify(hls360));

  // 5. Switch back to 原画 and confirm original 1280x720 resumes cleanly!
  await ev(`document.querySelector('.art-control-setting').click()`);
  await waitFor(`() => [...document.querySelectorAll('.art-setting-item')].some(e => e.textContent?.includes('画质'))`, "quality menu 3");
  await ev(`[...document.querySelectorAll('.art-setting-item')].find(e => e.textContent?.includes('画质')).click()`);
  await waitFor(`() => [...document.querySelectorAll('.art-setting-item')].some(e => e.textContent?.includes('原画'))`, "original item");
  await ev(`[...document.querySelectorAll('.art-setting-item')].find(e => e.textContent?.includes('原画')).click()`);

  const backOrig = await waitFor(`() => {
    const v = document.querySelector('.art-video-player video');
    const l = document.querySelector('.art-loading');
    const spinnerHidden = !l || getComputedStyle(l).display === 'none';
    return v && v.readyState >= 2 && v.videoWidth === 1280 && v.videoHeight === 720 && spinnerHidden
      ? { w: v.videoWidth, h: v.videoHeight, t: Number(v.currentTime.toFixed(2)), spinnerHidden }
      : null;
  }`, "switch back to original 1280x720");
  console.log("[HLS-E2E] Switched back to Original smoothly:", JSON.stringify(backOrig));

  // 5b. Close preview modal and verify frontend triggers backend release cleanly!
  await ev(`document.querySelector('button[aria-label="关闭预览"]')?.click()`);
  await waitFor(`() => !document.querySelector('.art-video-player')`, "preview modal closed");
  await sleep(350);

  // 6. Verify EXACT Desktop Tauri cross-origin CORS (http://localhost:5173 -> LocalMediaServer)
  //    + EXACT src-tauri/tauri.conf.json CSP (including `worker-src 'self' blob:` for hls.js Worker!)
  const repoRoot = fs.existsSync("src-tauri/tauri.conf.json") ? "." : "../..";
  const tauriConf = JSON.parse(fs.readFileSync(path.join(repoRoot, "src-tauri/tauri.conf.json"), "utf8"));
  const tauriCsp = tauriConf.app?.security?.csp || "";
  if (!tauriCsp.includes("worker-src 'self' blob:")) {
    throw new Error("tauri.conf.json CSP must allow blob: workers for hls.js! csp=" + tauriCsp);
  }
  const http = await import("node:http");
  const hlsBundlePath = path.resolve(repoRoot, "ui/node_modules/hls.js/dist/hls.min.js");
  const hlsJsCode = fs.readFileSync(hlsBundlePath, "utf8");
  const desktopHost = http.createServer((req, res) => {
    if (req.url === "/hls.min.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(hlsJsCode);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": tauriCsp,
    });
    res.end(`<!doctype html><html><body><video id="dv" muted playsinline autoplay></video><script src="/hls.min.js"></script></body></html>`);
  });
  await new Promise((resolve, reject) => {
    desktopHost.once("error", reject);
    desktopHost.listen(5173, "127.0.0.1", resolve);
  });
  try {
    await send("Page.navigate", { url: "http://localhost:5173/" });
    await waitFor(`() => typeof window.Hls === 'function'`, "hls.min.js loaded under Tauri CSP");
    await ev(`(() => {
      const v = document.getElementById('dv');
      const hls = new window.Hls({ enableWorker: true });
      window.__desktopHlsErr = null;
      hls.on(window.Hls.Events.ERROR, (_e, d) => { if (d.fatal) window.__desktopHlsErr = d; });
      hls.on(window.Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(${JSON.stringify(desktopHlsUrl)}));
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => v.play().catch(() => {}));
      hls.attachMedia(v);
    })()`);
    const desktopRes = await waitFor(`() => {
      if (window.__desktopHlsErr) throw new Error('Desktop HLS fatal: ' + JSON.stringify(window.__desktopHlsErr));
      const v = document.getElementById('dv');
      return v && v.readyState >= 3 && v.videoWidth === 854 && v.videoHeight === 480 && v.currentTime > 0.3
        ? { w: v.videoWidth, h: v.videoHeight, t: Number(v.currentTime.toFixed(2)) }
        : null;
    }`, "Desktop cross-origin LocalMediaServer HLS under exact Tauri CSP");
    console.log("[HLS-E2E] Desktop cross-origin + Tauri CSP HLS verified in Edge:", JSON.stringify(desktopRes));
  } finally {
    desktopHost.close();
  }

  if (errors.length > 0) throw new Error("Page errors: " + JSON.stringify(errors));
  console.log("[HLS-E2E] ALL MULTI-SEGMENT, MID-VIDEO SEEK, DESKTOP CORS/CSP & SWITCH-BACK CHECKS PASSED!");
} finally {
  try { await Promise.race([send("Browser.close").catch(() => {}), sleep(1500)]); } catch {}
  try { ws.close(); } catch {}
  const exited = await new Promise((resolve) => {
    if (browser.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), 2000);
    browser.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
  if (!exited) {
    try { browser.kill(); } catch {}
  }
  if (process.platform === "win32") {
    if (browser.pid) {
      try { execFileSync("taskkill", ["/F", "/T", "/PID", String(browser.pid)], { stdio: "ignore", timeout: 5000 }); } catch {}
    }
    const escaped = userDataDir.replace(/'/g, "''");
    const ps = `$p = '${escaped}'; Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.IndexOf($p, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    try { execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore", timeout: 8000 }); } catch {}
  }
  let removed = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
      if (!fs.existsSync(userDataDir)) { removed = true; break; }
    } catch {}
    await sleep(250);
  }
  if (!removed) {
    console.error("[HLS-E2E] WARNING: failed to remove temp Edge profile dir:", userDataDir);
  }
}
"##;

    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg("--input-type=module")
            .arg("-e")
            .arg(script)
            .arg(&url)
            .arg("HlsMaster#2026")
            .arg(&desktop_hls_url)
            .output()
            .expect("failed to execute live HLS Edge test")
    })
    .await
    .unwrap();

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    println!("--- HLS E2E STDOUT ---\n{stdout}");
    if !stderr.is_empty() {
        eprintln!("--- HLS E2E STDERR ---\n{stderr}");
    }
    assert!(output.status.success(), "Live HLS Edge E2E failed!");

    // Confirm ZERO temp files created anywhere inside vault directory
    for entry in std::fs::read_dir(dir.path()).unwrap().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        assert!(!name.ends_with(".ts") && !name.ends_with(".mp4") && !name.ends_with(".m3u8"));
    }

    lan.stop();
}

#[tokio::test]
#[ignore]
async fn e2e_real_edge_music_player_desktop_and_mobile() {
    fn synchsafe(n: u32) -> [u8; 4] {
        [
            ((n >> 21) & 0x7F) as u8,
            ((n >> 14) & 0x7F) as u8,
            ((n >> 7) & 0x7F) as u8,
            (n & 0x7F) as u8,
        ]
    }
    fn id3_frame(id: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(10 + body.len());
        out.extend_from_slice(id);
        out.extend_from_slice(&synchsafe(body.len() as u32));
        out.extend_from_slice(&[0x00, 0x00]);
        out.extend_from_slice(body);
        out
    }
    fn synth_mp3(
        title: &str,
        artist: &str,
        album: &str,
        lyrics: Option<&str>,
        cover: Option<&[u8]>,
    ) -> Vec<u8> {
        let mut frames = Vec::new();
        for (id, val) in [(b"TIT2", title), (b"TPE1", artist), (b"TALB", album)] {
            let mut b = vec![0x03];
            b.extend_from_slice(val.as_bytes());
            frames.extend_from_slice(&id3_frame(id, &b));
        }
        if let Some(lyr) = lyrics {
            let mut b = vec![0x03];
            b.extend_from_slice(b"zho");
            b.push(0x00);
            b.extend_from_slice(lyr.as_bytes());
            frames.extend_from_slice(&id3_frame(b"USLT", &b));
        }
        if let Some(jpg) = cover {
            let mut b = vec![0x03];
            b.extend_from_slice(b"image/jpeg\0");
            b.push(0x03);
            b.push(0x00);
            b.extend_from_slice(jpg);
            frames.extend_from_slice(&id3_frame(b"APIC", &b));
        }
        let mut mp3 = Vec::new();
        mp3.extend_from_slice(b"ID3");
        mp3.extend_from_slice(&[0x04, 0x00, 0x00]);
        mp3.extend_from_slice(&synchsafe(frames.len() as u32));
        mp3.extend_from_slice(&frames);
        // ~4 seconds of valid silent MPEG-1 Layer III 128 kbps 44.1 kHz audio (~154 frames)
        for _ in 0..160 {
            mp3.extend_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
            mp3.resize(mp3.len() + 413, 0);
        }
        mp3
    }

    let mut jpg_bytes = Vec::new();
    // Use a non-square 16:9 cover (160x90) to verify adaptive cover framing (complete image, zero black bars)
    let img = image::RgbImage::from_fn(160, 90, |x, y| image::Rgb([(x) as u8, (y * 2) as u8, 160]));
    image::DynamicImage::ImageRgb8(img)
        .write_to(
            &mut std::io::Cursor::new(&mut jpg_bytes),
            image::ImageFormat::Jpeg,
        )
        .unwrap();

    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("MusicE2e#2026").await.unwrap();

    let mp3_1 = synth_mp3(
        "晴天",
        "周杰伦",
        "叶惠美",
        Some(
            "[00:00.50] 故事的小黄花\n[00:00.50] Little yellow flower\n[00:02.00] 从出生那年就飘着",
        ),
        Some(&jpg_bytes),
    );
    let mp3_2 = synth_mp3("夜曲", "周杰伦", "十一月的萧邦", None, None);

    vault
        .import_from_reader(std::io::Cursor::new(mp3_1), "周杰伦 - 晴天.mp3", None, None)
        .await
        .unwrap();
    vault
        .import_from_reader(std::io::Cursor::new(mp3_2), "夜曲.mp3", None, None)
        .await
        .unwrap();

    let free_port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    vault
        .update_config(VaultConfig {
            lan_port: free_port,
            lan_read_only: true,
            allow_lan_unlock: false,
            ..Default::default()
        })
        .unwrap();
    let lan = LanServerController::new(vault.clone());
    lan.start(Some(free_port)).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    let url = format!("https://127.0.0.1:{free_port}");
    let script = r##"
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(err => err ? reject(err) : resolve(port));
    });
  });
}

const [baseUrl, password] = process.argv.slice(1);
const edgeBin = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].find(p => fs.existsSync(p));
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-e2e-music-"));
const debugPort = await allocateFreePort();
const browser = spawn(edgeBin, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--ignore-certificate-errors", "--autoplay-policy=no-user-gesture-required",
  "--window-size=1280,820", `--remote-debugging-port=${debugPort}`,
  `--user-data-dir=${userDataDir}`, "about:blank"
], { stdio: "ignore" });

const sleep = ms => new Promise(r => setTimeout(r, ms));
let wsUrl;
for (let i = 0; i < 80; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const list = await r.json();
    const p = list.find(x => x.type === "page" && x.webSocketDebuggerUrl);
    if (p) { wsUrl = p.webSocketDebuggerUrl; break; }
  } catch {}
  await sleep(100);
}
const ws = new WebSocket(wsUrl);
await new Promise(r => ws.addEventListener("open", r, { once: true }));
let seq = 1;
const pending = new Map();
const errors = [];
ws.addEventListener("message", ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(m.error.message)) : resolve(m.result);
  } else if (m.method === "Runtime.exceptionThrown") {
    errors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text);
  } else if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") {
    errors.push(m.params.args?.map(a => a.value || a.description).join(" "));
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = seq++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const ev = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
  return r.result?.value;
};
const waitFor = async (fnStr, label, timeout = 15000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await ev(`(${fnStr})()`);
    if (v) return v;
    await sleep(120);
  }
  throw new Error("Timeout waiting for: " + label);
};

try {
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.navigate", { url: baseUrl });

  await waitFor(`() => !!document.querySelector('input[type="password"]')`, "login input");
  await ev(`(() => {
    const inp = document.querySelector('input[type="password"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inp, ${JSON.stringify(password)});
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('button[type="submit"]').click();
  })()`);

  // Verify grid audio card automatically displays extracted encrypted album cover thumbnail!
  await waitFor(`() => {
    const img = document.querySelector('img[alt="周杰伦 - 晴天.mp3"]');
    return img && img.complete && img.naturalWidth > 0;
  }`, "grid audio card album cover thumbnail");
  console.log("[MUSIC-E2E] ✓ Grid card displays embedded album cover thumbnail!");

  // Click audio card to open MusicPlayer on Desktop 1280x820
  await ev(`document.querySelector('[title="周杰伦 - 晴天.mp3"]').click()`);
  await waitFor(`() => {
    const p = document.querySelector('[data-testid="music-player"]');
    const frame = p?.querySelector('[data-testid="desktop-cover-frame"]');
    const cov = frame?.querySelector('img[alt="晴天"]');
    const lyr = p?.querySelector('[data-testid="desktop-lyrics-panel"]');
    if (!p || !frame || !cov || !cov.complete || cov.naturalWidth < 160 || !lyr) return false;
    const r = frame.getBoundingClientRect();
    const ratioDiff = Math.abs((r.width / r.height) - (160 / 90));
    return ratioDiff < 0.08 && lyr.innerText.includes('故事的小黄花') && lyr.innerText.includes('Little yellow flower');
  }`, "desktop MusicPlayer adaptive 16:9 cover & bilingual lyrics");

  // Click lyric line 2 -> verifies real HTMLAudioElement seek!
  await ev(`document.querySelector('[data-testid="desktop-lyrics-panel"] [data-lyric-cue="1"]').click()`);
  const seekedTime = await waitFor(`() => {
    const a = document.querySelector('[data-testid="music-player"] audio');
    return a && a.currentTime >= 1.8 ? a.currentTime : null;
  }`, "click-to-seek lyric line");
  console.log("[MUSIC-E2E] ✓ Desktop cover, bilingual lyrics & click-to-seek verified! t=" + seekedTime.toFixed(2));

  // Verify Apple-style physically continuous FLIP transitions across 仅封面 / 封面+歌词 / 仅歌词 on Desktop!
  const flipCheck = await ev(`(() => {
    const coverBefore = document.querySelector('[data-testid="desktop-cover-frame"]');
    document.querySelector('[role="tablist"][aria-label="桌面音乐视图模式"] [aria-label="仅封面"]').click();
    return new Promise((resolve) => requestAnimationFrame(() => {
      const coverInCover = document.querySelector('[data-testid="desktop-cover-frame"]');
      const coverAnims1 = coverInCover ? coverInCover.getAnimations().length : 0;
      document.querySelector('[role="tablist"][aria-label="桌面音乐视图模式"] [aria-label="仅歌词"]').click();
      requestAnimationFrame(() => {
        const coverInLyrics = document.querySelector('[data-testid="desktop-cover-frame"]');
        const coverAnims2 = coverInLyrics ? coverInLyrics.getAnimations().length : 0;
        const thumb = document.querySelector('[data-testid="desktop-view-pill-thumb"]');
        document.querySelector('[role="tablist"][aria-label="桌面音乐视图模式"] [aria-label="封面 + 歌词"]').click();
        resolve({
          sameNode1: coverBefore === coverInCover,
          sameNode2: coverBefore === coverInLyrics,
          coverAnims1,
          coverAnims2,
          thumbTransform: thumb?.style.transform || "",
        });
      });
    }));
  })()`);
  if (!flipCheck.sameNode1 || !flipCheck.sameNode2 || flipCheck.coverAnims1 < 1 || flipCheck.coverAnims2 < 1 || !flipCheck.thumbTransform.startsWith("translate3d(200%")) {
    throw new Error("Desktop Apple FLIP continuity check failed: " + JSON.stringify(flipCheck));
  }
  console.log("[MUSIC-E2E] ✓ Desktop Apple-style FLIP shared-element transitions verified:", JSON.stringify(flipCheck));

  // Verify ZERO end-of-animation micro-snap when switching 仅歌词 (lyrics) -> 仅封面 (cover):
  // - desktop-music-canvas.clientWidth MUST stay 100% constant across 36 frames (no transient scrollbar from exiting ghost!)
  // - cover centerX MUST converge smoothly with zero late snap/reversal!
  await ev(`document.querySelector('[role="tablist"][aria-label="桌面音乐视图模式"] [aria-label="仅歌词"]').click()`);
  await sleep(160);
  const lyricsToCoverSmooth = await ev(`(async () => {
    const canvas = document.querySelector('[data-testid="desktop-music-canvas"]');
    const cover = document.querySelector('[data-testid="desktop-cover-frame"]');
    document.querySelector('[role="tablist"][aria-label="桌面音乐视图模式"] [aria-label="仅封面"]').click();
    const widths = [];
    const centers = [];
    await new Promise((resolve) => {
      let i = 0;
      const tick = () => {
        const cr = cover.getBoundingClientRect();
        widths.push(canvas.clientWidth);
        centers.push(+(cr.left + cr.width / 2).toFixed(2));
        if (++i < 38) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    const minW = Math.min(...widths);
    const maxW = Math.max(...widths);
    const finalCenter = centers[centers.length - 1];
    // After animation settles (last 6 frames), max drift from final resting center must be <= 0.5px
    const tailDrift = Math.max(...centers.slice(-6).map((c) => Math.abs(c - finalCenter)));
    // Starting from left of center (mini cover in lyrics header) moving right to center -> check for any backward jump > 0.75px
    let maxBackwardJump = 0;
    for (let k = 1; k < centers.length; k++) {
      const delta = centers[k] - centers[k - 1];
      if (delta < -maxBackwardJump) maxBackwardJump = -delta;
    }
    return { minW, maxW, finalCenter, tailDrift: +tailDrift.toFixed(2), maxBackwardJump: +maxBackwardJump.toFixed(2) };
  })()`);
  if (
    lyricsToCoverSmooth.minW !== lyricsToCoverSmooth.maxW ||
    lyricsToCoverSmooth.tailDrift > 0.5 ||
    lyricsToCoverSmooth.maxBackwardJump > 0.75
  ) {
    throw new Error("Lyrics -> Cover end-of-animation micro-snap detected: " + JSON.stringify(lyricsToCoverSmooth));
  }
  console.log("[MUSIC-E2E] ✓ Zero-snap 仅歌词 -> 仅封面 FLIP convergence verified:", JSON.stringify(lyricsToCoverSmooth));
  await ev(`document.querySelector('[role="tablist"][aria-label="桌面音乐视图模式"] [aria-label="封面 + 歌词"]').click()`);
  await sleep(100);

  // Verify ZERO horizontal layout shift on bottom dock when cycling Play Mode (列表循环/单曲循环/随机播放) & Speed!
  const dockStability = await ev(`(async () => {
    const nextFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const snap = () => {
      const modeBtn = document.querySelector('[data-testid="music-play-mode-btn"]');
      const speedBtn = document.querySelector('[data-testid="music-speed-btn"]');
      const center = document.querySelector('[data-testid="music-center-transport"]');
      return {
        modeText: modeBtn.textContent.trim(),
        modeLabel: modeBtn.getAttribute('aria-label') || '',
        speedText: speedBtn.textContent.trim(),
        modeW: Math.round(modeBtn.getBoundingClientRect().width),
        speedX: Math.round(speedBtn.getBoundingClientRect().left),
        centerX: Math.round(center.getBoundingClientRect().left),
      };
    };
    const clickMode = async () => { document.querySelector('[data-testid="music-play-mode-btn"]').click(); await nextFrames(); };
    const clickSpeed = async () => { document.querySelector('[data-testid="music-speed-btn"]').click(); await nextFrames(); };
    const s0 = snap(); // 列表循环 / 1x
    await clickMode();
    const s1 = snap(); // 单曲循环
    await clickMode();
    const s2 = snap(); // 随机播放
    await clickMode();
    const sBack = snap(); // 列表循环
    await clickSpeed();
    const s3 = snap(); // 1.25x
    await clickSpeed(); // 1.5x
    await clickSpeed(); // 2x
    await clickSpeed(); // 0.75x
    await clickSpeed(); // 1x
    const sSpeedBack = snap();
    return { s0, s1, s2, sBack, s3, sSpeedBack };
  })()`);
  const { s0, s1, s2, sBack, s3, sSpeedBack } = dockStability;
  if (
    !s1.modeText.includes("单曲循环") || !s2.modeText.includes("随机播放") || !sBack.modeText.includes("列表循环") ||
    s3.speedText !== "1.25x" || sSpeedBack.speedText !== "1x" ||
    s0.modeW !== s1.modeW || s0.modeW !== s2.modeW || s0.modeW !== sBack.modeW ||
    s0.speedX !== s1.speedX || s0.speedX !== s2.speedX || s0.speedX !== sBack.speedX ||
    s0.centerX !== s1.centerX || s0.centerX !== s2.centerX || s0.centerX !== s3.centerX
  ) {
    throw new Error("Bottom dock layout shift or cycle mismatch detected: " + JSON.stringify(dockStability));
  }
  console.log("[MUSIC-E2E] ✓ Zero-shift bottom dock verified across all real rendered modes & speeds:", JSON.stringify({ s0, s1, s2, s3 }));

  // Verify ZERO-FLASH Desktop track switch (Next -> Track 2, then Prev -> Track 1):
  // - ambient blurred backdrop stays mounted & glowing continuously (never drops to black!)
  // - cover frame never drops below opacity 0.8 (no dark stage flash)
  // - switching back to Track 1 (from cache) keeps split view continuously without 1-frame teleport to cover!
  await ev(`document.querySelector('[role="tab"][aria-label="封面 + 歌词"]').click()`);
  await waitFor(`() => document.querySelector('[data-testid="desktop-music-stage"]')?.getAttribute('data-desktop-view') === 'split'`, "restored split view");
  await sleep(260); // let adjacent prefetch warm cache cleanly
  const flashAudit = await ev(`(async () => {
    const stage = document.querySelector('[data-testid="desktop-music-stage"]');
    const cover = document.querySelector('[data-testid="desktop-cover-frame"]');
    const samples = [];
    const sampleFrames = (count) => new Promise((resolve) => {
      let i = 0;
      const step = () => {
        const op = parseFloat(getComputedStyle(cover).opacity);
        const ambientImgs = [...document.querySelectorAll('[data-testid="music-ambient-backdrop"] img')];
        const maxAmbientOpacity = ambientImgs.reduce((m, el) => Math.max(m, parseFloat(getComputedStyle(el).opacity) || 0), 0);
        const hasSpinner = (document.body.innerText || "").includes("正在解析封面与歌词");
        samples.push({
          view: stage.getAttribute("data-desktop-view"),
          coverOpacity: +op.toFixed(2),
          ambientCount: ambientImgs.length,
          maxAmbientOpacity: +maxAmbientOpacity.toFixed(2),
          hasSpinner,
          title: document.querySelector('[data-testid="music-track-title"]')?.textContent?.trim() || "",
        });
        if (++i < count) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
    document.querySelector('[aria-label="下一首"]').click();
    await sampleFrames(10);
    document.querySelector('[aria-label="上一首"]').click();
    await sampleFrames(10);
    return {
      minCoverOpacity: Math.min(...samples.map((s) => s.coverOpacity)),
      minAmbientCount: Math.min(...samples.map((s) => s.ambientCount)),
      anySpinnerFlash: samples.some((s) => s.hasSpinner),
      finalTitle: samples[samples.length - 1]?.title || "",
      finalView: samples[samples.length - 1]?.view || "",
    };
  })()`);
  if (
    flashAudit.minCoverOpacity < 0.8 ||
    flashAudit.minAmbientCount < 1 ||
    flashAudit.anySpinnerFlash ||
    !flashAudit.finalTitle.includes("晴天") ||
    flashAudit.finalView !== "split"
  ) {
    throw new Error("Desktop track-switch flash detected: " + JSON.stringify(flashAudit));
  }
  console.log("[MUSIC-E2E] ✓ Zero-flash Desktop track switch (Next -> Prev) verified:", JSON.stringify(flashAudit));

  // The details drawer and music stage should share one moving edge. Keep
  // the cover mounted throughout and restore its position when closed.
  await sleep(240);
  const detailsAnim = await ev(`(async () => {
    const stage = document.querySelector('[data-testid="preview-stage"]');
    const cover = document.querySelector('[data-testid="desktop-cover-frame"]');
    const drawer = () => document.querySelector('[data-testid="file-details-drawer"]');
    const measure = () => {
      const rect = stage.getBoundingClientRect();
      const panel = drawer()?.getBoundingClientRect();
      return {
        width: rect.width, coverLeft: cover.getBoundingClientRect().left,
        drawerWidth: panel?.width ?? 0, gap: (panel?.left ?? rect.right) - rect.right
      };
    };
    const transition = async (label, open) => {
      document.querySelector('button[aria-label="' + label + '"]').click();
      const frames = [];
      const deadline = performance.now() + 1500;
      do {
        await new Promise(requestAnimationFrame);
        const frame = measure();
        frames.push(frame);
        if (open ? drawer()?.dataset.drawerState === 'open' &&
          Math.abs(frame.width + frame.drawerWidth - before.width) < 0.5 : !drawer()) break;
      } while (performance.now() < deadline);
      return frames;
    };
    const before = measure();
    const opening = await transition('详情', true);
    const during = opening.at(-1);
    const closing = await transition('收起详情面板', false);
    const after = closing.at(-1);
    const moving = frames => frames.some(f => f.width < before.width - 1 && f.width > during.width + 1);
    return {
      before, during, after, sameCover: cover.isConnected, unmounted: !drawer(),
      aligned: [...opening, ...closing].every(f => Math.abs(f.gap) < 1),
      animated: matchMedia('(prefers-reduced-motion: reduce)').matches || (moving(opening) && moving(closing))
    };
  })()`);
  const { before, during, after } = detailsAnim;
  if (
    !detailsAnim.aligned || !detailsAnim.animated || !detailsAnim.sameCover || !detailsAnim.unmounted ||
    !during.drawerWidth || Math.abs(before.width - during.width - during.drawerWidth) > 1 ||
    during.coverLeft >= before.coverLeft || Math.abs(after.coverLeft - before.coverLeft) > 1 ||
    after.width !== before.width
  ) {
    throw new Error("Music preview and details drawer did not move together: " + JSON.stringify(detailsAnim));
  }
  console.log("[MUSIC-E2E] ✓ Music preview shifts with details and returns:", JSON.stringify(detailsAnim));

  const playlistCloseAnim = await ev(`(async () => {
    document.querySelector('[data-testid="music-playlist-btn"]').click();
    await new Promise((r) => setTimeout(r, 320));
    const panel = document.querySelector('[data-testid="music-playlist-panel"]');
    const openTop = panel.getBoundingClientRect().top;
    const openState = panel.getAttribute('data-playlist-state');
    document.querySelector('button[aria-label="关闭播放列表"]').click();
    await new Promise((r) => setTimeout(r, 65));
    const closingPanel = document.querySelector('[data-testid="music-playlist-panel"]');
    const midTop = closingPanel ? closingPanel.getBoundingClientRect().top : -1;
    const midOpacity = closingPanel ? parseFloat(getComputedStyle(closingPanel).opacity) : -1;
    const transProps = closingPanel ? getComputedStyle(closingPanel).transitionProperty : "";
    await new Promise((r) => setTimeout(r, 290));
    const unmounted = !document.querySelector('[data-testid="music-playlist-panel"]');
    return { openState, openTop: +openTop.toFixed(1), midTop: +midTop.toFixed(1), midOpacity: +midOpacity.toFixed(2), transProps, unmounted };
  })()`);
  if (
    playlistCloseAnim.openState !== "open" ||
    !playlistCloseAnim.transProps.includes("translate") ||
    !playlistCloseAnim.transProps.includes("scale") ||
    !(playlistCloseAnim.midOpacity > 0.02 && playlistCloseAnim.midOpacity < 0.98) ||
    !(playlistCloseAnim.midTop > playlistCloseAnim.openTop + 1) ||
    !playlistCloseAnim.unmounted
  ) {
    throw new Error("Playlist desktop close animation did not smoothly interpolate translate/scale/opacity: " + JSON.stringify(playlistCloseAnim));
  }
  console.log("[MUSIC-E2E] ✓ Desktop Playlist pixel-interpolated translate+scale+opacity close verified:", JSON.stringify(playlistCloseAnim));

  // Verify Minimum Desktop Window size (760x560 — just below md:768px):
  // - Switcher pill stays ICON-ONLY (zero visible text!)
  // - Cover-mode single-line lyrics keeps rounded-full pill style & >= 14px gap below track metadata!
  await send("Emulation.setDeviceMetricsOverride", {
    width: 760, height: 560, deviceScaleFactor: 1, mobile: false
  });
  await sleep(160);
  const minDeskGeom = await waitFor(`() => {
    const tabs = document.querySelector('[role="tablist"][aria-label="音乐视图切换"]');
    const meta = document.querySelector('[data-testid="mobile-track-meta"]');
    const mini = document.querySelector('[data-testid="mobile-mini-lyrics"]');
    if (!tabs || !meta || !mini) return null;
    const tabBtns = [...tabs.querySelectorAll('[role="tab"]')];
    const mr = meta.getBoundingClientRect();
    const lr = mini.getBoundingClientRect();
    if (mr.height === 0 || lr.height === 0) return null;
    return {
      tabTexts: tabBtns.map((b) => b.innerText.trim()),
      tabIcons: tabBtns.map((b) => !!b.querySelector("svg")),
      miniRadius: parseFloat(getComputedStyle(mini).borderTopLeftRadius) || 0,
      gapPx: Math.round(lr.top - mr.bottom),
      miniBottom: Math.round(lr.bottom),
    };
  }`, "760x560 min desktop window narrow MusicPlayer check");
  if (
    minDeskGeom.tabTexts.some((t) => t !== "") ||
    !minDeskGeom.tabIcons.every(Boolean) ||
    minDeskGeom.miniRadius < 16 ||
    minDeskGeom.gapPx < 14
  ) {
    throw new Error("760x560 min-desktop MusicPlayer icon-pill / mini-lyric spacing check failed: " + JSON.stringify(minDeskGeom));
  }
  console.log("[MUSIC-E2E] ✓ Minimum Desktop 760x560 icon-only switcher & spaced rounded-full mini-lyric verified:", JSON.stringify(minDeskGeom));

  // Switch to 360x800 Mobile Phone viewport & inspect MusicPlayer geometry!
  await send("Emulation.setDeviceMetricsOverride", {
    width: 360, height: 800, deviceScaleFactor: 2, mobile: true
  });
  await sleep(180);

  const mobileCoverGeom = await waitFor(`() => {
    const tabs = document.querySelector('[role="tablist"][aria-label="音乐视图切换"]');
    const modeBtn = document.querySelector('[data-testid="music-play-mode-btn"]');
    const listBtn = document.querySelector('[data-testid="music-playlist-btn"]');
    const miniLyr = document.querySelector('[data-testid="mobile-mini-lyrics"]');
    if (!tabs || !modeBtn || !listBtn || !miniLyr) return null;
    const mr = modeBtn.getBoundingClientRect();
    const lr = listBtn.getBoundingClientRect();
    const tr = tabs.getBoundingClientRect();
    if (tr.width === 0 || mr.width === 0) return null;
    return {
      vw: window.innerWidth,
      scrollW: document.documentElement.scrollWidth,
      modeLeft: Math.round(mr.left),
      listRight: Math.round(lr.right),
      dockBottom: Math.round(lr.bottom),
      miniText: miniLyr.innerText.trim(),
    };
  }`, "mobile 360x800 MusicPlayer cover & dock geometry");

  if (mobileCoverGeom.scrollW > 360 || mobileCoverGeom.listRight > 360 || mobileCoverGeom.dockBottom > 800) {
    throw new Error("Mobile 360x800 MusicPlayer overflow detected: " + JSON.stringify(mobileCoverGeom));
  }
  console.log("[MUSIC-E2E] ✓ Mobile 360x800 cover & dock fit cleanly:", JSON.stringify(mobileCoverGeom));

  // Tap 歌词 icon tab on mobile -> verify SAME persistent mobile cover DOM node + active FLIP animation + sliding thumb + full lyrics!
  const mobileFlip = await ev(`(() => {
    const coverBefore = document.querySelector('[data-testid="mobile-cover-frame"]');
    document.querySelector('[role="tablist"][aria-label="音乐视图切换"] [role="tab"][aria-label="歌词"]').click();
    return new Promise((resolve) => requestAnimationFrame(() => {
      const coverAfter = document.querySelector('[data-testid="mobile-cover-frame"]');
      const thumb = document.querySelector('[data-testid="mobile-view-pill-thumb"]');
      resolve({
        sameNode: coverBefore === coverAfter,
        anims: coverAfter ? coverAfter.getAnimations().length : 0,
        thumbTransform: thumb?.style.transform || "",
      });
    }));
  })()`);
  if (!mobileFlip.sameNode || mobileFlip.anims < 1 || !mobileFlip.thumbTransform.startsWith("translate3d(100%")) {
    throw new Error("Mobile/narrow FLIP transition failed: " + JSON.stringify(mobileFlip));
  }
  console.log("[MUSIC-E2E] ✓ Mobile 360x800 FLIP shared-element cover morph verified:", JSON.stringify(mobileFlip));
  await waitFor(`() => {
    const pane = document.querySelector('[data-testid="mobile-lyrics-panel"]');
    return pane && pane.getBoundingClientRect().height > 200 && pane.innerText.includes('从出生那年就飘着');
  }`, "mobile full-screen lyrics panel");

  // Toggle Single-Loop on mobile & switch track via mobile Playlist Sheet -> Single-Loop persists AND MusicPlayer stays continuously mounted!
  await ev(`document.querySelector('[data-testid="music-play-mode-btn"]').click()`);
  await waitFor(`() => document.querySelector('[data-testid="music-play-mode-btn"]')?.getAttribute('aria-label')?.includes('单曲循环')`, "single-loop enabled");
  await ev(`window.__rvPlayerRefBeforeSwitch = document.querySelector('[data-testid="music-player"]'); document.querySelector('[data-testid="music-playlist-btn"]').click()`);
  await waitFor(`() => !!document.querySelector('[role="dialog"][aria-label="播放列表"]')`, "mobile playlist sheet");
  const sheetRect = await waitFor(`() => {
    const dlg = document.querySelector('[role="dialog"][aria-label="播放列表"]');
    if (!dlg) return null;
    const r = dlg.getBoundingClientRect();
    if (Math.round(r.bottom) > 800) return null;
    return { left: Math.round(r.left), right: Math.round(r.right), bottom: Math.round(r.bottom) };
  }`, "mobile playlist sheet settled inside 360x800 viewport");
  if (sheetRect.right > 360 || sheetRect.bottom > 800) {
    throw new Error("Mobile playlist sheet overflow: " + JSON.stringify(sheetRect));
  }
  await ev(`[...document.querySelectorAll('[role="dialog"][aria-label="播放列表"] button')].find(b => b.textContent.includes('夜曲')).click()`);
  await waitFor(`() => document.querySelector('[data-testid="music-player"]')?.innerText.includes('夜曲') && document.querySelector('[data-testid="music-play-mode-btn"]')?.getAttribute('aria-label')?.includes('单曲循环')`, "switched track via mobile playlist with single-loop preserved");
  const playerPersisted = await ev(`window.__rvPlayerRefBeforeSwitch === document.querySelector('[data-testid="music-player"]')`);
  if (!playerPersisted) {
    throw new Error("MusicPlayer unmounted during audio->audio track switch!");
  }
  console.log("[MUSIC-E2E] ✓ Mobile full lyrics, seamless track switch, single-loop persistence & playlist sheet verified:", JSON.stringify(sheetRect));

  if (errors.length > 0) throw new Error("Page/console errors: " + JSON.stringify(errors));
  console.log("[MUSIC-E2E] ALL DESKTOP & 360x800 MOBILE MUSIC PLAYER CHECKS PASSED!");
} finally {
  try { await Promise.race([send("Browser.close").catch(() => {}), sleep(1500)]); } catch {}
  try { ws.close(); } catch {}
  const exited = await new Promise((resolve) => {
    if (browser.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), 2000);
    browser.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
  if (!exited) { try { browser.kill(); } catch {} }
  if (process.platform === "win32") {
    if (browser.pid) {
      try { execFileSync("taskkill", ["/F", "/T", "/PID", String(browser.pid)], { stdio: "ignore", timeout: 5000 }); } catch {}
    }
    const escaped = userDataDir.replace(/'/g, "''");
    const ps = `$p = '${escaped}'; Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.IndexOf($p, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    try { execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore", timeout: 8000 }); } catch {}
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
      if (!fs.existsSync(userDataDir)) break;
    } catch {}
    await sleep(250);
  }
}
"##;

    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg("--input-type=module")
            .arg("-e")
            .arg(script)
            .arg(&url)
            .arg("MusicE2e#2026")
            .output()
            .expect("failed to execute music player Edge E2E test")
    })
    .await
    .unwrap();

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    println!("--- MUSIC E2E STDOUT ---\n{stdout}");
    if !stderr.is_empty() {
        eprintln!("--- MUSIC E2E STDERR ---\n{stderr}");
    }
    assert!(
        output.status.success(),
        "Live Music Player Edge E2E failed!"
    );

    lan.stop();
}

#[tokio::test]
#[ignore]
async fn e2e_real_edge_lazy_preview_and_playback_smoke() {
    fn synth_mp3_silent(title: &str) -> Vec<u8> {
        let mut mp3 = Vec::new();
        let body = {
            let mut b = vec![0x03];
            b.extend_from_slice(title.as_bytes());
            b
        };
        let frame_len = body.len() as u32;
        let synchsafe = |n: u32| -> [u8; 4] {
            [
                ((n >> 21) & 0x7F) as u8,
                ((n >> 14) & 0x7F) as u8,
                ((n >> 7) & 0x7F) as u8,
                (n & 0x7F) as u8,
            ]
        };
        let mut frame = Vec::new();
        frame.extend_from_slice(b"TIT2");
        frame.extend_from_slice(&synchsafe(frame_len));
        frame.extend_from_slice(&[0x00, 0x00]);
        frame.extend_from_slice(&body);
        mp3.extend_from_slice(b"ID3");
        mp3.extend_from_slice(&[0x04, 0x00, 0x00]);
        mp3.extend_from_slice(&synchsafe(frame.len() as u32));
        mp3.extend_from_slice(&frame);
        // ~6 seconds of silent valid MPEG-1 Layer III 128 kbps 44.1 kHz frames
        for _ in 0..240 {
            mp3.extend_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
            mp3.resize(mp3.len() + 413, 0);
        }
        mp3
    }

    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("LazySmoke#2026").await.unwrap();

    // Two real MP4 videos (8s each), two real MP3 audio tracks, and one Markdown document
    let mp4_1 = vault_core::transcoder::generate_test_mp4_bytes(640, 360, 8).unwrap();
    let mp4_2 = vault_core::transcoder::generate_test_mp4_bytes(360, 640, 8).unwrap();
    vault
        .import_from_reader(
            std::io::Cursor::new(mp4_1),
            "clip_one.mp4",
            None,
            Some("video/mp4".to_string()),
        )
        .await
        .unwrap();
    vault
        .import_from_reader(
            std::io::Cursor::new(mp4_2),
            "clip_two.mp4",
            None,
            Some("video/mp4".to_string()),
        )
        .await
        .unwrap();
    vault
        .import_from_reader(
            std::io::Cursor::new(synth_mp3_silent("Smoke Song 1")),
            "song_one.mp3",
            None,
            Some("audio/mpeg".to_string()),
        )
        .await
        .unwrap();
    vault
        .import_from_reader(
            std::io::Cursor::new(synth_mp3_silent("Smoke Song 2")),
            "song_two.mp3",
            None,
            Some("audio/mpeg".to_string()),
        )
        .await
        .unwrap();
    vault
        .create_text_file("guide.md", None, "# Lazy Markdown\n\nLoaded on demand.")
        .await
        .unwrap();

    let free_port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    vault
        .update_config(VaultConfig {
            lan_port: free_port,
            lan_read_only: false,
            allow_lan_unlock: false,
            ..Default::default()
        })
        .unwrap();

    let lan = LanServerController::new(vault.clone());
    lan.start(Some(free_port)).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    let url = format!("https://127.0.0.1:{free_port}");
    let script = r##"
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(err => err ? reject(err) : resolve(port));
    });
  });
}

const [baseUrl, password] = process.argv.slice(1);
const edgeBin = process.env.RV_E2E_BROWSER || [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].find(p => fs.existsSync(p));
if (!edgeBin) throw new Error("Microsoft Edge not installed");

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-e2e-lazy-"));
const debugPort = await allocateFreePort();
const browser = spawn(edgeBin, [
  "--headless=new",
  "--disable-gpu",
  "--ignore-certificate-errors",
  "--autoplay-policy=no-user-gesture-required",
  "--no-first-run",
  "--no-default-browser-check",
  "--window-size=1280,820",
  `--remote-debugging-port=${debugPort}`,
  `--user-data-dir=${userDataDir}`,
  "about:blank",
], { stdio: "ignore" });

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getTargetWs() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const list = await res.json();
      const page = list.find(t => t.type === "page");
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(150);
  }
  throw new Error("Timed out waiting for Edge CDP target");
}

const ws = new WebSocket(await getTargetWs());
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const pending = new Map();
const errors = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(m.error.message)) : resolve(m.result);
  } else if (m.method === "Runtime.exceptionThrown") {
    errors.push(m.params?.exceptionDetails?.text || "Runtime exception");
  }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const ev = async expr => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  }
  return r.result?.value;
};
const waitFor = async (fnSrc, desc, timeoutMs = 15000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    // Navigation can replace the initial blank page between Page.navigate
    // and the first poll. Retry only a discarded execution context.
    try {
      const v = await ev(`(${fnSrc})()`);
      if (v) return v;
    } catch (err) {
      if (!/Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/.test(err.message)) throw err;
    }
    await sleep(120);
  }
  throw new Error("Timeout waiting for: " + desc);
};

try {
  await send("Page.enable");
  await send("Runtime.enable");

  // 1. Cold start -> Login -> Grid visible, verify ZERO preview chunks loaded before preview!
  const coldStartMs = Date.now();
  await send("Page.navigate", { url: baseUrl });
  await waitFor(`() => !!document.querySelector('input[type="password"]')`, "login input");
  const coldLoginReadyMs = Date.now() - coldStartMs;

  await ev(`(() => {
    const inp = document.querySelector('input[type="password"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, ${JSON.stringify(password)});
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('button[type="submit"]').click();
  })()`);
  await waitFor(`() => [...document.querySelectorAll('[title]')].some(el => el.getAttribute('title') === 'clip_one.mp4')`, "file grid loaded");
  const coldGridMs = Date.now() - coldStartMs;

  const initialJsChunks = await ev(`performance.getEntriesByType('resource')
    .filter(r => r.name.endsWith('.js'))
    .map(r => r.name.split('/').pop())`);
  const forbiddenInitial = initialJsChunks.filter(n => /PreviewModal|ArtVideoPlayer|MusicPlayer|TextRichViewer|hls-/i.test(n));
  if (forbiddenInitial.length > 0) {
    throw new Error("Preview chunks eagerly loaded before opening preview: " + JSON.stringify(forbiddenInitial));
  }
  console.log("[LAZY-E2E] ✓ Cold start verified (zero preview chunks preloaded):", JSON.stringify({
    coldLoginReadyMs,
    coldGridMs,
    initialJsChunks,
  }));

  // 2. First preview open (Video clip_one.mp4): verify lazy chunk load, playback advance, seek, sibling switch & close stop
  const firstVideoClickMs = Date.now();
  await ev(`document.querySelector('[title="clip_one.mp4"]').click()`);
  const videoPlaying = await waitFor(`async () => {
    const v = document.querySelector('.rv-art-player video');
    if (!v || v.readyState < 2) return null;
    if (v.paused) { try { await v.play(); } catch {} }
    return v.currentTime > 0.25 ? { t: Number(v.currentTime.toFixed(2)), w: v.videoWidth, h: v.videoHeight } : null;
  }`, "first video lazy load & playback advance");
  const firstVideoPlayMs = Date.now() - firstVideoClickMs;

  // Side buttons may overflow the player, so the control gradient itself
  // must follow the picture corners when the controls fade in.
  const roundedLayers = await ev(`(() => {
    const player = document.querySelector('.art-video-player');
    const radius = getComputedStyle(player).borderBottomLeftRadius;
    return parseFloat(radius) > 0 && ['.art-video', '.art-bottom'].every(selector => {
      const style = getComputedStyle(player.querySelector(selector));
      return style.borderBottomLeftRadius === radius && style.borderBottomRightRadius === radius;
    });
  })()`);
  if (!roundedLayers) throw new Error("Video and control bar corners do not match");

  const afterVideoChunks = await ev(`performance.getEntriesByType('resource')
    .filter(r => r.name.endsWith('.js'))
    .map(r => r.name.split('/').pop())`);
  if (!afterVideoChunks.some(n => /^PreviewModal-/.test(n)) || !afterVideoChunks.some(n => /^ArtVideoPlayer-/.test(n))) {
    throw new Error("Expected PreviewModal & ArtVideoPlayer lazy chunks after video open: " + JSON.stringify(afterVideoChunks));
  }
  if (afterVideoChunks.some(n => /^hls-/.test(n) || /^MusicPlayer-/.test(n) || /^TextRichViewer-/.test(n))) {
    throw new Error("Unrelated chunks loaded during original MP4 preview: " + JSON.stringify(afterVideoChunks));
  }

  // Seek to 4.0s and confirm playback advances beyond 4.3s
  await ev(`(() => { const v = document.querySelector('.rv-art-player video'); v.currentTime = 4.0; })()`);
  const videoAfterSeek = await waitFor(`() => {
    const v = document.querySelector('.rv-art-player video');
    return v && !v.paused && v.currentTime > 4.3 ? Number(v.currentTime.toFixed(2)) : null;
  }`, "video seek & playback advance");

  // Save current opaque preview URL hash for direct-entry refresh check
  const directPreviewUrl = await ev(`window.location.href`);
  if (!directPreviewUrl.includes("#/?p=")) {
    throw new Error("Expected opaque WebUI preview hash: " + directPreviewUrl);
  }

  // Exercise wide-screen controls with real pointer input, including window fullscreen.
  const clickEpisode = async (label) => {
    const wake = await ev(`(() => {
      const r = document.querySelector('.art-video-player').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 3 };
    })()`);
    const mouse = (type, point, button = "none") =>
      send("Input.dispatchMouseEvent", { type, ...point, button, clickCount: button === "none" ? 0 : 1 });
    await mouse("mouseMoved", wake);
    const point = await waitFor(`() => {
      const b = document.querySelector('.rv-episode-controls button[aria-label="${label}"]:enabled');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      return r.width >= 44 && r.height >= 44 && b.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    }`, "desktop pointer target " + label);
    await mouse("mouseMoved", point);
    await mouse("mousePressed", point, "left");
    await mouse("mouseReleased", point, "left");
    return point;
  };
  await ev(`window.desktopVideo = document.querySelector('.art-video-player video'); true`);
  const landscapeNext = await clickEpisode("下一集");
  await waitFor(`() => {
    const v = document.querySelector('.art-video-player video');
    return v === window.desktopVideo && v.videoHeight > v.videoWidth && !v.paused && v.currentTime > 0.1;
  }`, "desktop in-player next video");
  const checkPortraitMargins = async (withDetails) => waitFor(`() => {
    const p = document.querySelector('.rv-video-frame[data-video-orientation="portrait"] .art-video-player');
    const drawer = document.querySelector('[data-testid="file-details-drawer"]');
    if (!p || Boolean(drawer) !== ${withDetails}) return false;
    if (drawer && !drawer.innerText.includes('clip_two.mp4')) return false;
    const frame = p.getBoundingClientRect();
    const [prev, next] = p.querySelectorAll('.rv-episode-controls button');
    const left = prev.getBoundingClientRect(), right = next.getBoundingClientRect();
    const availableWidth = innerWidth - (drawer?.offsetWidth ?? 0);
    const x = right.left + right.width / 2, y = right.top + right.height / 2;
    if (Math.abs(left.left + left.width / 2 - availableWidth * 0.09) > 1) return false;
    if (Math.abs(x - availableWidth * 0.91) > 1) return false;
    if (!drawer && Math.hypot(x - ${landscapeNext.x}, y - ${landscapeNext.y}) > 1) return false;
    return left.right < frame.left && right.left > frame.right && left.left >= 0 && right.right <= availableWidth &&
      prev.contains(document.elementFromPoint(left.left + left.width / 2, left.top + left.height / 2));
  }`, "portrait episode controls clear of video and details drawer");
  await checkPortraitMargins(false);
  await ev(`document.querySelector('button[aria-label="详情"]').click()`);
  await checkPortraitMargins(true);
  await ev(`document.querySelector('button[aria-label="详情"]').click()`);
  await checkPortraitMargins(false);
  await ev(`document.querySelector('.art-control-fullscreenWeb').click()`);
  await waitFor(`() => !!document.querySelector('.art-fullscreen-web')`, "desktop window fullscreen");
  await clickEpisode("上一集");
  await waitFor(`() => {
    const v = document.querySelector('.art-fullscreen-web video');
    return v === window.desktopVideo && v.videoWidth > v.videoHeight && !v.paused && v.currentTime > 0.1;
  }`, "desktop previous video keeps fullscreen");
  await ev(`document.querySelector('.art-control-fullscreenWeb').click()`);
  console.log("[LAZY-E2E] Desktop mouse navigation and window fullscreen verified");

  // The original header remains available outside fullscreen.
  await waitFor(`() => !!document.querySelector('button[title="下一个"]:enabled')`, "desktop header next");
  await ev(`document.querySelector('button[title="下一个"]').click()`);
  const switchedVideo = await waitFor(`async () => {
    const hdr = document.body.innerText.includes('clip_two.mp4');
    const v = document.querySelector('.rv-art-player video');
    if (!hdr || !v || v.readyState < 2) return null;
    if (v.paused) { try { await v.play(); } catch {} }
    return v.currentTime > 0.2 ? Number(v.currentTime.toFixed(2)) : null;
  }`, "sibling video switch & playback advance");

  // Close preview -> confirm zero active/playing video elements remain and hash settled
  await ev(`document.querySelector('button[aria-label="关闭预览"]').click()`);
  await waitFor(`() => document.querySelectorAll('video').length === 0`, "video unmounted & stopped on close");
  await waitFor(`() => !window.location.hash.includes('p=')`, "hash settled after preview close");
  console.log("[LAZY-E2E] ✓ Video lazy load, play advance, seek, switch & close stop verified:", JSON.stringify({
    firstVideoPlayMs,
    videoPlaying,
    videoAfterSeek,
    switchedVideo,
  }));

  // 3. Direct-entry reload straight into preview URL hash -> lazy PreviewModal + ArtVideoPlayer hydrate directly!
  await send("Emulation.setDeviceMetricsOverride", {
    width: 360, height: 800, deviceScaleFactor: 2, mobile: true
  });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  const desktopAgent = await ev(`navigator.userAgent`);
  await send("Emulation.setUserAgentOverride", { userAgent: desktopAgent + " Android Mobile" });
  const directStartMs = Date.now();
  await send("Page.navigate", { url: directPreviewUrl });
  await waitFor(`() => window.location.hash.includes('p=')`, "direct preview hash applied before reload");
  await send("Page.reload", { ignoreCache: false });
  const directResumed = await waitFor(`async () => {
    const v = document.querySelector('.rv-art-player video');
    if (!v || v.readyState < 2) return null;
    if (v.paused) { try { await v.play(); } catch {} }
    return v.currentTime > 0.2 ? { t: Number(v.currentTime.toFixed(2)), hash: window.location.hash } : null;
  }`, "direct-entry preview reload & playback");
  const directPreviewMs = Date.now() - directStartMs;

  // Use actual touch input in a portrait viewport, including the rotated fullscreen player.
  const touchEpisode = async (label) => {
    const point = await waitFor(`() => {
      const p = document.querySelector('.art-video-player');
      const b = p?.querySelector('button[aria-label="${label}"]');
      if (!b || b.disabled) return null;
      if (!p.classList.contains('art-control-show')) {
        p.querySelector('video').pause();
        p.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
        return null;
      }
      const r = b.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (r.width < 43 || r.height < 43 || r.left < 0 || r.top < 0 ||
          r.right > innerWidth || r.bottom > innerHeight || !b.contains(document.elementFromPoint(x, y))) return null;
      return { x, y };
    }`, "visible touch target " + label);
    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  await waitFor(`() => document.querySelector('.rv-episode-controls [aria-label="上一集"]')?.disabled`,
    "first episode has no previous sibling");
  await waitFor(`() => {
    const player = document.querySelector('.art-video-player');
    if (!player.classList.contains('art-control-show')) {
      player.querySelector('video').pause();
      player.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      return false;
    }
    const controls = player.querySelector('.art-controls').getBoundingClientRect();
    const buttons = [...player.querySelectorAll('.rv-episode-controls button')];
    return buttons.length === 2 && buttons.every(b => {
      const r = b.getBoundingClientRect();
      return r.width >= 43 && r.height >= 43 && r.left >= 0 && r.right <= innerWidth &&
        r.bottom < controls.top && b.contains(document.elementFromPoint(r.left + r.width/2, r.top + r.height/2));
    });
  }`, "both 44px episode controls fit above the portrait phone toolbar");
  await ev(`window.initialPlayerVideo = document.querySelector('.art-video-player video');
    window.firstSource = window.initialPlayerVideo.currentSrc;
    document.querySelector('.art-control-fullscreenWeb').click()`);
  await waitFor(`() => !!document.querySelector('.art-fullscreen-web.art-auto-orientation')`, "mobile rotated fullscreen");
  await touchEpisode("下一集");
  await waitFor(`() => {
    const v = document.querySelector('.art-fullscreen-web video');
    return v && v === window.initialPlayerVideo && v.currentSrc !== window.firstSource &&
      v.videoHeight > v.videoWidth && !v.closest('.art-auto-orientation') &&
      v.readyState >= 2 && !v.paused && v.currentTime > 0.1 &&
      document.querySelector('.rv-episode-controls [aria-label="下一集"]')?.disabled;
  }`, "next episode plays in the same fullscreen player");

  // Turn the phone sideways while the portrait episode is still playing.
  await send("Emulation.setDeviceMetricsOverride", {
    width: 868, height: 400, deviceScaleFactor: 2, mobile: true
  });
  const landscapeControls = portraitClip => waitFor(`() => {
    const p = document.querySelector('.art-fullscreen-web');
    const v = p?.querySelector('video');
    if (!v || v.readyState < 2 || (v.videoHeight > v.videoWidth) !== ${portraitClip} ||
        p.clientWidth !== 868 || p.clientHeight !== 400) return false;
    if (!p.classList.contains('art-control-show')) {
      p.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      return false;
    }
    const center = el => {
      const r = el.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    };
    const [prev, next] = [...p.querySelectorAll('.rv-episode-controls button')].map(center);
    const lock = center(p.querySelector('.art-layer-lock'));
    if (Math.abs(prev[0] - innerWidth * 0.09) > 1 || Math.abs(next[0] - innerWidth * 0.91) > 1 ||
        Math.abs(prev[1] - next[1]) > 1 || Math.abs(lock[0] - prev[0]) > 1 || prev[1] - lock[1] < 48) return false;
    return [...prev, ...next, ...lock];
  }`, "landscape phone has screen-aligned episode and lock buttons");
  const portraitPositions = await landscapeControls(true);
  await touchEpisode("上一集");
  const landscapePositions = await landscapeControls(false);
  if (portraitPositions.some((value, i) => Math.abs(value - landscapePositions[i]) > 1)) {
    throw new Error("Episode or lock buttons moved when the video aspect ratio changed");
  }
  await send("Emulation.setDeviceMetricsOverride", {
    width: 360, height: 800, deviceScaleFactor: 2, mobile: true
  });
  await waitFor(`() => {
    const v = document.querySelector('.art-fullscreen-web video');
    return v && v === window.initialPlayerVideo && v.currentSrc === window.firstSource &&
      v.videoWidth > v.videoHeight && v.closest('.art-auto-orientation') &&
      v.readyState >= 2 && !v.paused && v.currentTime > 0.1;
  }`, "previous episode plays without leaving fullscreen");
  await ev(`document.querySelector('.art-control-fullscreenWeb').click()`);
  await waitFor(`() => !!document.querySelector('button[aria-label="关闭预览"]')`, "exited web fullscreen");
  console.log("[LAZY-E2E] Mobile touch navigation and uninterrupted fullscreen verified");

  const { checkFullscreenSwipe } = await import("./tests/e2e_video_seek.mjs");
  await checkFullscreenSwipe({ send, ev, waitFor, sleep });

  await ev(`document.querySelector('button[aria-label="关闭预览"]').click()`);
  await waitFor(`() => document.querySelectorAll('video').length === 0`, "direct preview closed");
  await send("Emulation.setUserAgentOverride", { userAgent: desktopAgent });
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await send("Emulation.clearDeviceMetricsOverride");
  console.log("[LAZY-E2E] ✓ Direct-entry preview reload verified:", JSON.stringify({
    directPreviewMs,
    directResumed,
  }));

  // 4. Audio lazy load (song_one.mp3): play advance, seek, switch to song_two.mp3, close stops audio cleanly
  await ev(`document.querySelector('[title="song_one.mp3"]').click()`);
  const audioPlaying = await waitFor(`async () => {
    const a = document.querySelector('audio');
    if (!a || a.readyState < 2) return null;
    if (a.paused) { try { await a.play(); } catch {} }
    return a.currentTime > 0.2 ? Number(a.currentTime.toFixed(2)) : null;
  }`, "audio lazy load & playback advance");

  await ev(`(() => { const a = document.querySelector('audio'); a.currentTime = 2.0; })()`);
  const audioAfterSeek = await waitFor(`() => {
    const a = document.querySelector('audio');
    return a && !a.paused && a.currentTime > 2.25 ? Number(a.currentTime.toFixed(2)) : null;
  }`, "audio seek & playback advance");

  await ev(`document.querySelector('button[aria-label="下一首"]').click()`);
  await waitFor(`() => document.querySelector('[data-testid="music-track-title"]')?.textContent?.includes('Smoke Song 2')`, "audio track switched");
  await ev(`document.querySelector('button[aria-label="关闭预览"]').click()`);
  await waitFor(`() => document.querySelectorAll('audio').length === 0`, "audio unmounted & stopped on close");

  // 5. Text rich viewer lazy load (guide.md)
  await ev(`document.querySelector('[title="guide.md"]').click()`);
  await waitFor(`() => document.body.innerText.includes('Lazy Markdown') && document.body.innerText.includes('Loaded on demand.')`, "lazy markdown rendered");
  const finalChunks = await ev(`performance.getEntriesByType('resource')
    .filter(r => r.name.endsWith('.js'))
    .map(r => r.name.split('/').pop())`);
  if (!finalChunks.some(n => /^MusicPlayer-/.test(n)) || !finalChunks.some(n => /^TextRichViewer-/.test(n))) {
    throw new Error("Expected MusicPlayer & TextRichViewer chunks loaded on demand: " + JSON.stringify(finalChunks));
  }
  console.log("[LAZY-E2E] ✓ Audio & Markdown lazy playback/render verified:", JSON.stringify({
    audioPlaying,
    audioAfterSeek,
    loadedPreviewChunks: finalChunks.filter(n => /PreviewModal|ArtVideoPlayer|MusicPlayer|TextRichViewer|hls-/i.test(n)),
  }));

  if (errors.length > 0) throw new Error("Page errors: " + JSON.stringify(errors));
  console.log("[LAZY-E2E] ALL LAZY PREVIEW & REAL PLAYBACK SMOKE CHECKS PASSED!");
} finally {
  try { await Promise.race([send("Browser.close").catch(() => {}), sleep(1500)]); } catch {}
  try { ws.close(); } catch {}
  const exited = await new Promise((resolve) => {
    if (browser.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), 2000);
    browser.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
  if (!exited) { try { browser.kill(); } catch {} }
  if (process.platform === "win32") {
    if (browser.pid) {
      try { execFileSync("taskkill", ["/F", "/T", "/PID", String(browser.pid)], { stdio: "ignore", timeout: 5000 }); } catch {}
    }
    const escaped = userDataDir.replace(/'/g, "''");
    const ps = `$p = '${escaped}'; Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.IndexOf($p, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    try { execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore", timeout: 8000 }); } catch {}
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
      if (!fs.existsSync(userDataDir)) break;
    } catch {}
    await sleep(250);
  }
}
"##;

    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg("--input-type=module")
            .arg("-e")
            .arg(script)
            .arg(&url)
            .arg("LazySmoke#2026")
            .output()
            .expect("failed to execute lazy preview Edge E2E test")
    })
    .await
    .unwrap();

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    println!("--- LAZY PREVIEW E2E STDOUT ---\n{stdout}");
    if !stderr.is_empty() {
        eprintln!("--- LAZY PREVIEW E2E STDERR ---\n{stderr}");
    }
    assert!(
        output.status.success(),
        "Lazy Preview & Playback Edge E2E failed!"
    );

    lan.stop();
}
