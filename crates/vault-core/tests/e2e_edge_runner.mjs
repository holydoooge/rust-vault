// Real Microsoft Edge (Chromium CDP) Full-Stack E2E QA Runner against live RustVault HTTPS Server
// Usage: node e2e_edge_runner.mjs <baseUrl> <password>

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { checkOrganization } from "./e2e_organization.mjs";

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function killScopedBrowserProcesses(pid, profileDir) {
  if (process.platform === "win32") {
    if (pid) {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
          stdio: "ignore",
          timeout: 5000,
        });
      } catch {}
    }
    const escaped = profileDir.replace(/'/g, "''");
    const ps = `$p = '${escaped}'; Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.IndexOf($p, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
        stdio: "ignore",
        timeout: 8000,
      });
    } catch {}
  } else if (pid) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

async function cleanupBrowserAndProfile(browserProc, cdpClient, wsClient, profileDir) {
  try {
    if (cdpClient) {
      await Promise.race([
        cdpClient.send("Browser.close").catch(() => {}),
        sleep(1500),
      ]);
    }
  } catch {}
  try {
    wsClient?.close();
  } catch {}

  const exited = await new Promise((resolve) => {
    if (browserProc.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), 2000);
    browserProc.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!exited) {
    try {
      browserProc.kill();
    } catch {}
  }
  killScopedBrowserProcesses(browserProc.pid, profileDir);

  let removed = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
      if (!fs.existsSync(profileDir)) {
        removed = true;
        break;
      }
    } catch {}
    await sleep(250);
  }
  if (!removed) {
    console.error(`[E2E] WARNING: failed to remove temp Edge profile dir: ${profileDir}`);
  }
}

const [baseUrl, password] = process.argv.slice(2);
if (!baseUrl || !password) {
  console.error("Usage: node e2e_edge_runner.mjs <baseUrl> <password>");
  process.exit(2);
}

const edgeCandidates = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
];
const browserBin = edgeCandidates.find((p) => fs.existsSync(p));
if (!browserBin) {
  console.error("No Edge/Chrome binary found for E2E test");
  process.exit(3);
}

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-e2e-edge-"));
const debugPort = await allocateFreePort();

const browser = spawn(
  browserBin,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--ignore-certificate-errors",
    "--window-size=1440,900",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ],
  { stdio: ["ignore", "pipe", "pipe"] }
);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForDevTools(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await sleep(150);
  }
  throw new Error("Timed out waiting for Edge CDP endpoint");
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    this.pageErrors = [];
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        this.pageErrors.push(d?.exception?.description || d?.text || "Runtime exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
        this.consoleErrors.push(txt);
      }
    });
  }

  send(method, params = {}) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        "JS eval error: " +
          (res.exceptionDetails.exception?.description || res.exceptionDetails.text)
      );
    }
    return res.result?.value;
  }

  async waitFor(fnExpr, label, timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval(`Boolean((${fnExpr})())`);
      if (ok) return;
      await sleep(100);
    }
    const bodySnap = await this.eval("document.body.innerText.slice(0, 600)");
    throw new Error(`Timed out waiting for [${label}]. Body snapshot:\n${bodySnap}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error("ASSERTION FAILED: " + msg);
}

let ws;
let cdp;
try {
  const wsUrl = await waitForDevTools(debugPort);
  ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  cdp = new CdpClient(ws);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Security.setIgnoreCertificateErrors", { ignore: true });

  // 1. Navigate to real HTTPS RustVault WebUI
  console.log("[E2E] 1. Loading HTTPS WebUI:", baseUrl);
  await cdp.send("Page.navigate", { url: baseUrl });
  await cdp.waitFor(
    `() => !!document.querySelector('input[type="password"]')`,
    "LockScreen password input"
  );
  const hasThemeOnLock = await cdp.eval(
    `!!document.querySelector('[role="radiogroup"][aria-label="外观主题"]')`
  );
  assert(!hasThemeOnLock, "Theme switcher must NOT be shown on unauthenticated LockScreen!");

  // 2. Wrong password rejected with error banner
  console.log("[E2E] 2. Verifying wrong password rejection...");
  await cdp.eval(`(() => {
    const inp = document.querySelector('input[type="password"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'WrongPwd!999');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('button[type="submit"]').click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('密码错误') || document.body.innerText.includes('无效') || document.body.innerText.includes('Invalid')`,
    "Wrong password error"
  );

  // 3. Correct password logs in cleanly
  console.log("[E2E] 3. Logging in with valid master password...");
  await cdp.eval(`(() => {
    const inp = document.querySelector('input[type="password"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, ${JSON.stringify(password)});
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('button[type="submit"]').click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('新建文本') && document.body.innerText.includes('回收站')`,
    "Main workspace loaded"
  );

  // Clear expected 401 console error from wrong password test
  cdp.consoleErrors = [];

  // 4. Create Markdown text file & verify rich Markdown preview + dirty Escape confirm guard
  console.log("[E2E] 4. Creating Markdown file & testing rich preview + dirty Escape safety...");
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('新建文本'));
    btn.click();
  })()`);
  await cdp.waitFor(
    `() => !!document.querySelector('textarea')`,
    "New Text modal open"
  );
  await cdp.eval(`(() => {
    const form = document.querySelector('form');
    const nameInp = form.querySelector('input[type="text"]');
    const area = form.querySelector('textarea');
    const setInp = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const setArea = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setInp.call(nameInp, 'e2e_secret.md');
    nameInp.dispatchEvent(new Event('input', { bubbles: true }));
    setArea.call(area, '# E2E 加密标题\\n\\n- [x] 验证通过');
    area.dispatchEvent(new Event('input', { bubbles: true }));
    form.querySelector('button[type="submit"]').click();
  })()`);
  await cdp.waitFor(
    `() => {
      const h1 = document.querySelector('article.md-prose h1');
      return h1 && h1.textContent.trim() === 'E2E 加密标题';
    }`,
    "Markdown h1 rendered in PreviewModal"
  );

  // Verify privacy-safe opaque URL hash (no plaintext filename) & full browser Page.reload restoration!
  const hashBeforeReload = await cdp.eval(`window.location.hash`);
  assert(
    /^#\/\?p=[A-Za-z0-9_-]+$/.test(hashBeforeReload) && !hashBeforeReload.includes("e2e_secret"),
    `Expected opaque preview hash without filename, got: ${hashBeforeReload}`
  );
  await cdp.send("Page.reload");
  await cdp.waitFor(
    `() => {
      const h1 = document.querySelector('article.md-prose h1');
      return h1 && h1.textContent.trim() === 'E2E 加密标题';
    }`,
    "Markdown preview auto-restored after full browser Page.reload"
  );
  console.log("[E2E]    ✓ Verified opaque URL hash & full browser reload restoration:", hashBeforeReload);

  // Open File Details Drawer inside PreviewModal & verify real backend /api/files/{id}/details response!
  await cdp.eval(`(() => {
    const infoBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '详情');
    infoBtn.click();
  })()`);
  await cdp.waitFor(
    `() => {
      const aside = document.querySelector('aside[aria-label="文件详细信息侧栏"]');
      return aside && aside.innerText.includes('XChaCha20-Poly1305 AEAD') && aside.innerText.includes('UTF-8');
    }`,
    "File details drawer rendered real live metadata"
  );
  console.log("[E2E]    ✓ Verified live File Details drawer inside PreviewModal!");
  // Use real browser History Back to close Details Drawer while keeping PreviewModal open!
  await cdp.eval(`window.history.back()`);
  await cdp.waitFor(
    `() => !document.querySelector('aside[aria-label="文件详细信息侧栏"]') && !!document.querySelector('article.md-prose h1')`,
    "File details drawer collapsed via browser Back while keeping PreviewModal open"
  );
  console.log("[E2E]    ✓ Verified real browser Back closes Details drawer without exiting Preview!");

  // Switch to edit mode, make it dirty, press Escape -> confirm dialog MUST appear & NOT close PreviewModal
  await cdp.eval(`(() => {
    const editBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '编辑');
    editBtn.click();
  })()`);
  await cdp.waitFor(`() => !!document.querySelector('textarea')`, "PreviewModal edit textarea");
  await cdp.eval(`(() => {
    const area = document.querySelector('textarea');
    const setArea = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setArea.call(area, '# E2E 加密标题\\n\\n未保存的修改');
    area.dispatchEvent(new Event('input', { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  })()`);
  await cdp.waitFor(
    `() => !!document.querySelector('[role="dialog"]') && document.body.innerText.includes('放弃未保存的更改')`,
    "Dirty close confirm dialog"
  );
  // Press Escape again -> ONLY confirm dialog closes, textarea stays open with unsaved content!
  await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
  await cdp.waitFor(
    `() => !document.querySelector('[role="dialog"]') && !!document.querySelector('textarea')`,
    "Confirm dialog dismissed while PreviewModal stayed open"
  );
  // Save & close cleanly
  await cdp.eval(`(() => {
    const saveBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('加密保存'));
    saveBtn.click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('已加密保存')`,
    "Text encrypted & saved"
  );
  await cdp.eval(`document.querySelector('button[aria-label="关闭预览"]').click()`);
  await cdp.waitFor(
    `() => !document.querySelector('button[aria-label="关闭预览"]')`,
    "PreviewModal closed"
  );

  // 5. Soft-delete file -> enter Recycle Bin -> verify permanent delete NEVER runs before confirm!
  console.log("[E2E] 5. Moving file to Recycle Bin & verifying permanent-delete confirmation safety...");
  await cdp.eval(`(() => {
    const delBtn = document.querySelector('button[title="移入回收站"]');
    delBtn.click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('当前目录为空')`,
    "File moved to trash"
  );

  // Open Recycle Bin
  await cdp.eval(`(() => {
    const trashBtn = [...document.querySelectorAll('aside button')].find(b => b.textContent.includes('回收站'));
    trashBtn.click();
  })()`);
  await cdp.waitFor(
    `() => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === '彻底删除') && document.body.innerText.includes('e2e_secret.md')`,
    "Trashed file & purge button visible in Recycle Bin"
  );

  // Click '彻底删除' -> confirm dialog opens -> check server API WHILE dialog is still open!
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '彻底删除');
    btn.click();
  })()`);
  await cdp.waitFor(
    `() => !!document.querySelector('[role="dialog"]') && document.body.innerText.includes('彻底粉碎删除文件')`,
    "Purge confirm modal open"
  );

  // CRITICAL ASSERTION: File MUST STILL EXIST on the live Rust backend while confirm modal is open!
  const trashCountWhileOpen = await cdp.eval(`(async () => {
    const r = await fetch('/api/trash', { credentials: 'include' });
    const data = await r.json();
    return data.files.length;
  })()`);
  assert(
    trashCountWhileOpen === 1,
    `File was prematurely deleted while confirm dialog was still open! count=${trashCountWhileOpen}`
  );
  console.log("[E2E]    ✓ Verified live backend STILL has file while confirm modal is open!");

  // Verify Cancel button has default focus (safe against accidental Enter)
  const activeTagText = await cdp.eval(`document.activeElement?.textContent?.trim()`);
  assert(activeTagText === "取消", `Expected default focus on '取消', got '${activeTagText}'`);

  // Click Cancel -> file MUST STILL exist on live backend!
  await cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const cancel = [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === '取消');
    cancel.click();
  })()`);
  await cdp.waitFor(`() => !document.querySelector('[role="dialog"]')`, "Purge dialog cancelled");
  const trashCountAfterCancel = await cdp.eval(`(async () => {
    const r = await fetch('/api/trash', { credentials: 'include' });
    const data = await r.json();
    return data.files.length;
  })()`);
  assert(trashCountAfterCancel === 1, "File vanished after clicking Cancel!");
  console.log("[E2E]    ✓ Verified Cancel preserves file on live backend!");

  // Now click '彻底删除' again AND explicitly confirm inside the modal -> MUST delete now!
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '彻底删除');
    btn.click();
  })()`);
  await cdp.waitFor(`() => !!document.querySelector('[role="dialog"]')`, "Second purge modal open");
  await cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const okBtn = [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === '彻底删除');
    okBtn.click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('回收站为空')`,
    "Recycle Bin empty after confirmed purge"
  );
  console.log("[E2E]    ✓ Verified explicit Confirm permanently deleted file!");

  // 6. Multi-select batch delete + Recycle Bin List View + Batch Purge confirmation safety
  console.log("[E2E] 6. Testing Multi-Select Batch Operations & Recycle Bin List View...");
  await cdp.eval(`(() => {
    const allBtn = [...document.querySelectorAll('aside button')].find(b => b.textContent.includes('全部文件'));
    allBtn.click();
  })()`);
  await cdp.waitFor(`() => document.body.innerText.includes('当前目录为空')`, "Back to root workspace");

  // Create 20 encrypted text files (for real scroll + sticky header + multi-select tests) & refresh
  await cdp.eval(`(async () => {
    await Promise.all([
      fetch('/api/files/text', { method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ name: 'batch_a.txt', content: 'AAA' }) }),
      fetch('/api/files/text', { method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ name: 'batch_b.txt', content: 'BBB' }) }),
      ...Array.from({ length: 18 }, (_, i) =>
        fetch('/api/files/text', {
          method: 'POST',
          credentials: 'include',
          headers: {'Content-Type':'application/json'},
          body: JSON.stringify({ name: 'scroll_row_' + String(i + 1).padStart(2, '0') + '_very_long_filename_to_verify_column_stability.txt', content: 'row ' + i })
        })
      ),
    ]);
  })()`);
  // Trigger refresh via custom workspace context menu (tests custom menu at the same time!)
  await cdp.eval(`(() => {
    const wsArea = document.querySelector('main > div.flex-1');
    wsArea.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 300 }));
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('刷新当前列表') && document.body.innerText.includes('新建加密目录')`,
    "Custom workspace context menu rendered"
  );
  await cdp.eval(`(() => {
    const refBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('刷新当前列表'));
    refBtn.click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('batch_a.txt') && document.body.innerText.includes('batch_b.txt')`,
    "Batch & scroll test files visible"
  );

  // 6-pre: Verify Fluid AnimatedGrid FLIP GPU animation fires smoothly when window resize changes column count!
  const gridColsWide = await cdp.eval(`(() => {
    const g = document.querySelector('[data-animated-grid]');
    return getComputedStyle(g).gridTemplateColumns.trim().split(/\\s+/).length;
  })()`);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 820,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(60);
  const gridReflow = await cdp.eval(`(() => {
    const g = document.querySelector('[data-animated-grid]');
    const colsNarrow = getComputedStyle(g).gridTemplateColumns.trim().split(/\\s+/).length;
    const anims = [...g.children].reduce((acc, el) => acc + el.getAnimations().length, 0);
    return { colsNarrow, anims };
  })()`);
  assert(
    gridColsWide > gridReflow.colsNarrow,
    `Expected fluid grid columns to decrease on resize: wide=${gridColsWide}, narrow=${gridReflow.colsNarrow}`
  );
  assert(
    gridReflow.anims > 0,
    `Expected FLIP GPU animations to run on grid column reflow! ${JSON.stringify(gridReflow)}`
  );
  await cdp.send("Emulation.clearDeviceMetricsOverride");
  await sleep(280);
  console.log("[E2E]    ✓ Verified Fluid AnimatedGrid FLIP reflow animations on resize:", JSON.stringify({
    colsWide: gridColsWide,
    colsNarrow: gridReflow.colsNarrow,
    runningFlipAnimations: gridReflow.anims,
  }));

  // 6a. Real Chromium UI geometry verification:
  //   - Sort asc/desc button has inset margin inside outer pill matching the view toggle height
  //   - List table header '类型' (and all columns) NEVER wrap vertically
  //   - Scrolling 450px freezes <thead> at the top edge of the scroll container!
  //   - Checkbox hit buttons are >= 32x32px
  await cdp.eval(`document.querySelector('header button[aria-label="切换列表视图"]').click()`);
  await cdp.waitFor(
    `() => document.querySelectorAll('table tbody tr').length === 20`,
    "20 rows rendered in Main List View"
  );
  // List view animates the workspace in from 7px below. Measure selection
  // independently, after the view switch finishes, with no timing tolerance.
  await cdp.eval(`(async () => {
    await document.fonts.ready;
    const pane = document.querySelector('[data-file-workspace]');
    await Promise.allSettled(pane.getAnimations().map(animation => animation.finished));
  })()`);
  const uiGeom = await cdp.eval(`(() => {
    const sortBtn = document.querySelector('button[title*="当前："]');
    const sortPill = sortBtn.parentElement;
    const viewToggle = document.querySelector('header [data-view-toggle]');
    const sp = sortPill.getBoundingClientRect();
    const sb = sortBtn.getBoundingClientRect();
    const vp = viewToggle.getBoundingClientRect();

    const thMetrics = [...document.querySelectorAll('table thead th')].map(th => {
      const r = th.getBoundingClientRect();
      return { text: th.textContent.trim(), width: Math.round(r.width), height: Math.round(r.height) };
    });
    const visibleCheckboxes = document.querySelectorAll('table [role="checkbox"]').length;

    const scroller = document.querySelector('[data-list-scroller]');
    scroller.scrollTop = 450;
    const scrollerTop = scroller.getBoundingClientRect().top;
    const theadTop = document.querySelector('table thead').getBoundingClientRect().top;
    const actualScrollTop = scroller.scrollTop;
    scroller.scrollTop = 0;

    return {
      sortInsetTop: Math.round(sb.top - sp.top),
      sortInsetRight: Math.round(sp.right - sb.right),
      sortPillH: Math.round(sp.height),
      viewToggleH: Math.round(vp.height),
      thMetrics,
      visibleCheckboxes,
      actualScrollTop: Math.round(actualScrollTop),
      stickyDelta: Math.round(Math.abs(theadTop - scrollerTop)),
    };
  })()`);
  assert(uiGeom.sortInsetTop >= 2 && uiGeom.sortInsetRight >= 2, `Sort asc/desc button not inset inside pill: ${JSON.stringify(uiGeom)}`);
  assert(Math.abs(uiGeom.sortPillH - uiGeom.viewToggleH) <= 2, `Sort pill & view toggle height mismatch: ${JSON.stringify(uiGeom)}`);
  for (const th of uiGeom.thMetrics) {
    if (th.text) {
      assert(th.height <= 49, `Table header "${th.text}" wrapped vertically! ${JSON.stringify(th)}`);
    }
  }
  assert(uiGeom.visibleCheckboxes === 0, "Selection checkboxes appeared outside explicit selection mode");
  assert(uiGeom.actualScrollTop > 100 && uiGeom.stickyDelta <= 2, `Sticky thead did NOT freeze on scroll! ${JSON.stringify(uiGeom)}`);
  console.log("[E2E]    ✓ Verified Sort pill inset, single-line '类型' header, hidden checkboxes & sticky frozen thead on scroll:", JSON.stringify({
    sortInset: [uiGeom.sortInsetTop, uiGeom.sortInsetRight],
    controlHeights: [uiGeom.sortPillH, uiGeom.viewToggleH],
    selectionControlsBeforeMode: uiGeom.visibleCheckboxes,
    stickyDelta: uiGeom.stickyDelta,
  }));

  // Use '多选' button -> verify ZERO layout shift (0px) + bottom floating dock -> select row -> batch delete ALL 20 files!
  const firstRowTopBefore = await cdp.eval(
    `Math.round(document.querySelector('table tbody tr').getBoundingClientRect().top)`
  );
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('header button')].find(b => b.textContent.trim() === '多选');
    btn.click();
  })()`);
  await cdp.waitFor(
    `() => !!document.querySelector('[role="toolbar"][aria-label="批量操作栏"]')`,
    "Floating bottom dock opened via 多选 button"
  );
  const dockGeom = await cdp.eval(`(() => {
    const rowTop = Math.round(document.querySelector('table tbody tr').getBoundingClientRect().top);
    const dock = document.querySelector('[role="toolbar"][aria-label="批量操作栏"]');
    const r = dock.getBoundingClientRect();
    const pager = document.querySelector('nav[aria-label="翻页"]').getBoundingClientRect();
    const cb = document.querySelector('table tbody [role="checkbox"]').getBoundingClientRect();
    return {
      rowTop,
      pagerBottom: Math.round(pager.bottom),
      cbW: Math.round(cb.width),
      cbH: Math.round(cb.height),
      dockTop: Math.round(r.top),
      dockBottom: Math.round(r.bottom),
      vh: window.innerHeight,
    };
  })()`);
  assert(
    dockGeom.rowTop === firstRowTopBefore,
    `Layout shift detected when opening multi-select! before=${firstRowTopBefore}, after=${dockGeom.rowTop}`
  );
  assert(
    dockGeom.pagerBottom <= dockGeom.dockTop && dockGeom.dockTop > dockGeom.vh - 140 && dockGeom.dockBottom <= dockGeom.vh,
    `Batch toolbar is not floating at bottom edge! ${JSON.stringify(dockGeom)}`
  );
  assert(dockGeom.cbW >= 32 && dockGeom.cbH >= 32, `Checkbox hit target too small: ${JSON.stringify(dockGeom)}`);
  // Plain-click first row directly (no checkbox needed!) -> selects 1 file with STILL 0px layout shift
  await cdp.eval(`document.querySelector('table tbody tr').click()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('已选 1 个文件')`,
    "Direct row click selected file in multi-select mode"
  );
  const firstRowTopAfterPick = await cdp.eval(
    `Math.round(document.querySelector('table tbody tr').getBoundingClientRect().top)`
  );
  assert(
    firstRowTopAfterPick === firstRowTopBefore,
    `Layout shift detected after selecting first item! before=${firstRowTopBefore}, after=${firstRowTopAfterPick}`
  );
  console.log("[E2E]    ✓ Verified 0px layout shift & bottom floating multi-select dock:", JSON.stringify({
    rowTopBefore: firstRowTopBefore,
    rowTopAfter: firstRowTopAfterPick,
    dockBottomOffset: dockGeom.vh - dockGeom.dockBottom,
  }));
  // Click '全选全部' -> selects all 20 files -> batch move to Recycle Bin
  await cdp.eval(`(() => {
    const tb = document.querySelector('[role="toolbar"][aria-label="批量操作栏"]');
    [...tb.querySelectorAll('button')].find(b => b.textContent.includes('全选全部')).click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('已选 20 个文件')`,
    "All 20 files selected"
  );
  await cdp.eval(`(() => {
    const tb = document.querySelector('[role="toolbar"][aria-label="批量操作栏"]');
    [...tb.querySelectorAll('button')].find(b => b.textContent.includes('批量移入回收站')).click();
  })()`);
  await cdp.waitFor(`() => !!document.querySelector('[role="dialog"]')`, "Batch soft-delete confirm");
  await cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === '移入回收站').click();
  })()`);
  await cdp.waitFor(`() => document.body.innerText.includes('当前目录为空')`, "All 20 files moved to trash");

  // Open Recycle Bin (already in List View) -> verify real table renders, single-line buttons & sticky thead, then Select All -> Batch Purge with Cancel/Confirm guard!
  await cdp.eval(`(() => {
    const trashBtn = [...document.querySelectorAll('aside button')].find(b => b.textContent.includes('回收站'));
    trashBtn.click();
  })()`);
  await cdp.waitFor(
    `() => document.querySelectorAll('table tbody tr').length === 20`,
    "20 trashed rows rendered in Recycle Bin List View"
  );
  // Real browser geometry check: Verify '还原' and '彻底删除' buttons NEVER wrap or get squished AND Trash thead freezes on scroll!
  const trashGeom = await cdp.eval(`(() => {
    const btns = [...document.querySelectorAll('table tbody button')].filter(b => {
      const t = b.textContent.trim();
      return t === '还原' || t === '彻底删除';
    });
    const btnMetrics = btns.slice(0, 4).map(b => {
      const r = b.getBoundingClientRect();
      return { text: b.textContent.trim(), width: Math.round(r.width), height: Math.round(r.height) };
    });
    const thMetrics = [...document.querySelectorAll('table thead th')].map(th => {
      const r = th.getBoundingClientRect();
      return { text: th.textContent.trim(), height: Math.round(r.height) };
    });
    const scroller = document.querySelector('[data-list-scroller]');
    scroller.scrollTop = 450;
    const scrollerTop = scroller.getBoundingClientRect().top;
    const theadTop = document.querySelector('table thead').getBoundingClientRect().top;
    scroller.scrollTop = 0;
    return { btnMetrics, thMetrics, stickyDelta: Math.round(Math.abs(theadTop - scrollerTop)) };
  })()`);
  assert(trashGeom.btnMetrics.length >= 4, `Expected restore/purge buttons in trash table, got ${JSON.stringify(trashGeom)}`);
  for (const m of trashGeom.btnMetrics) {
    assert(
      m.height <= 32 && m.width >= 48,
      `Button "${m.text}" wrapped or squished in Recycle Bin List View! metrics=${JSON.stringify(m)}`
    );
  }
  for (const th of trashGeom.thMetrics) {
    if (th.text) assert(th.height <= 49, `Trash table header "${th.text}" wrapped! ${JSON.stringify(th)}`);
  }
  assert(trashGeom.stickyDelta <= 2, `Trash sticky thead did NOT freeze on scroll! delta=${trashGeom.stickyDelta}`);
  console.log("[E2E]    ✓ Verified Recycle Bin List View single-line buttons & sticky frozen thead:", JSON.stringify(trashGeom.btnMetrics.slice(0, 2)));

  // Select All in Recycle Bin table header -> click Batch Purge -> verify live backend keeps all 20 files while modal open!
  await cdp.eval(`[...document.querySelectorAll('header button')].find(b => b.textContent.trim() === '多选').click()`);
  await cdp.waitFor(`() => !!document.querySelector('[role="checkbox"][aria-label="全选回收站"]')`, "Selection mode in trash");
  await cdp.eval(`document.querySelector('[role="checkbox"][aria-label="全选回收站"]').click()`);
  await cdp.waitFor(`() => document.body.innerText.includes('批量彻底删除')`, "Trash batch toolbar open");
  await cdp.eval(`(() => {
    const tb = document.querySelector('[role="toolbar"][aria-label="批量操作栏"]');
    [...tb.querySelectorAll('button')].find(b => b.textContent.includes('批量彻底删除')).click();
  })()`);
  await cdp.waitFor(`() => !!document.querySelector('[role="dialog"]')`, "Batch purge confirm modal open");
  const countBeforeBatchConfirm = await cdp.eval(`(async () => {
    const r = await fetch('/api/trash', { credentials: 'include' });
    return (await r.json()).files.length;
  })()`);
  assert(countBeforeBatchConfirm === 20, `Premature batch purge before confirm! count=${countBeforeBatchConfirm}`);
  await cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === '彻底删除').click();
  })()`);
  await cdp.waitFor(`() => document.body.innerText.includes('回收站为空')`, "Both files batch-purged cleanly");
  console.log("[E2E]    ✓ Verified Multi-Select Batch Purge safety & execution!");

  // 6b. Trashed-Folder Drill-Down: delete a folder with 2 files -> open it in Recycle Bin -> permanently delete ONLY 1 file inside it!
  console.log("[E2E] 6b. Testing trashed-folder drill-down & single nested file purge...");
  const trashedAlbumId = await cdp.eval(`(async () => {
    const fRes = await fetch('/api/folders', {
      method: 'POST', credentials: 'include',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ name: 'TrashedAlbum', parent_id: null })
    });
    const folder = await fRes.json();
    await Promise.all([
      fetch('/api/files/text', {
        method: 'POST', credentials: 'include',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ name: 'keep_me.txt', folder_id: folder.id, content: 'keep inside trash' })
      }),
      fetch('/api/files/text', {
        method: 'POST', credentials: 'include',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ name: 'delete_only_me.txt', folder_id: folder.id, content: 'purge only me' })
      }),
    ]);
    await fetch('/api/folders/' + folder.id, { method: 'DELETE', credentials: 'include' });
    return folder.id;
  })()`);

  // Refresh Recycle Bin via sidebar button so TrashedAlbum appears
  await cdp.eval(`(() => {
    const allBtn = [...document.querySelectorAll('aside button')].find(b => b.textContent.includes('全部文件'));
    allBtn.click();
  })()`);
  await sleep(150);
  await cdp.eval(`(() => {
    const trashBtn = [...document.querySelectorAll('aside button')].find(b => b.textContent.includes('回收站'));
    trashBtn.click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('TrashedAlbum') && document.body.innerText.includes('(2 个文件)')`,
    "TrashedAlbum visible in Recycle Bin with 2 nested files"
  );

  // Click into TrashedAlbum -> verify breadcrumb & both nested files appear!
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('table tbody tr')].find(r => r.textContent.includes('TrashedAlbum'));
    row.click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('keep_me.txt') && document.body.innerText.includes('delete_only_me.txt') && document.body.innerText.includes('返回上级')`,
    "Drilled into TrashedAlbum showing both nested files and 返回上级"
  );

  // Permanently delete ONLY delete_only_me.txt -> verify confirm modal safety BEFORE confirming!
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('table tbody tr')].find(r => r.textContent.includes('delete_only_me.txt'));
    const delBtn = [...row.querySelectorAll('button')].find(b => b.textContent.trim() === '彻底删除');
    delBtn.click();
  })()`);
  await cdp.waitFor(`() => !!document.querySelector('[role="dialog"]')`, "Nested file purge confirm dialog open");
  const nestedCountBeforeConfirm = await cdp.eval(`(async () => {
    const r = await fetch('/api/trash?folder_id=${trashedAlbumId}', { credentials: 'include' });
    return (await r.json()).files.length;
  })()`);
  assert(
    nestedCountBeforeConfirm === 2,
    `Premature nested file purge before confirm! count=${nestedCountBeforeConfirm}`
  );

  // Confirm purge of delete_only_me.txt
  await cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === '彻底删除').click();
  })()`);
  await cdp.waitFor(
    `() => !document.body.innerText.includes('delete_only_me.txt') && document.body.innerText.includes('keep_me.txt')`,
    "Only delete_only_me.txt purged while keep_me.txt remains inside TrashedAlbum"
  );
  const nestedCountAfterSinglePurge = await cdp.eval(`(async () => {
    const r = await fetch('/api/trash?folder_id=${trashedAlbumId}', { credentials: 'include' });
    return (await r.json()).files.length;
  })()`);
  assert(
    nestedCountAfterSinglePurge === 1,
    `Expected exactly 1 file remaining inside TrashedAlbum, got ${nestedCountAfterSinglePurge}`
  );

  // Return to Recycle Bin root via breadcrumb -> verify TrashedAlbum now shows (1 个文件) -> purge it cleanly
  await cdp.eval(`(() => {
    const rootBtn = [...document.querySelectorAll('header button')].find(b => b.textContent.trim() === '加密回收站');
    rootBtn.click();
  })()`);
  await cdp.waitFor(
    `() => document.body.innerText.includes('TrashedAlbum') && document.body.innerText.includes('(1 个文件)')`,
    "Returned to Recycle Bin root with updated nested file count (1 个文件)"
  );
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('table tbody tr')].find(r => r.textContent.includes('TrashedAlbum'));
    const delBtn = [...row.querySelectorAll('button')].find(b => b.textContent.trim() === '彻底删除');
    delBtn.click();
  })()`);
  await cdp.waitFor(`() => !!document.querySelector('[role="dialog"]')`, "TrashedAlbum purge confirm modal open");
  await cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === '彻底删除').click();
  })()`);
  await cdp.waitFor(`() => document.body.innerText.includes('回收站为空')`, "TrashedAlbum purged cleanly");
  console.log("[E2E]    ✓ Verified Trashed-Folder drill-down, single nested file purge & breadcrumb navigation!");

  // Independent layout/viewport scenario runner so one layout regression doesn't mask later checks
  const scenarioFailures = [];
  const runScenario = async (name, fn) => {
    try {
      await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[E2E] ✗ Scenario "${name}" failed: ${msg}`);
      scenarioFailures.push({ name, error: msg });
      try {
        await cdp.send("Emulation.clearDeviceMetricsOverride");
      } catch {}
    }
  };

  // 6c. Verify Sidebar Footer 3-Way Sliding Theme Capsule geometry (placed above capacity card) & smooth stop positions
  await runScenario("sidebar-theme-capsule", async () => {
    const themeCheck = await cdp.eval(`(async () => {
      const aside = document.querySelector('aside');
      const capsule = aside.querySelector('[role="radiogroup"][aria-label="外观主题"]');
      const footer = capsule.parentElement;
      const slider = capsule.querySelector('[data-theme-slider]');
      const ar = aside.getBoundingClientRect();
      const fr = footer.getBoundingClientRect();
      const cr = capsule.getBoundingClientRect();
      const capEl = [...footer.querySelectorAll('span')].find(el => el.textContent?.trim() === '已加密容量');
      const capCard = capEl ? capEl.closest('div.rounded-xl') : null;
      const capRect = capCard ? capCard.getBoundingClientRect() : null;

      const lightBtn = capsule.querySelector('[role="radio"][aria-label="浅色模式"]');
      const sysBtn = capsule.querySelector('[role="radio"][aria-label="跟随系统"]');
      const darkBtn = capsule.querySelector('[role="radio"][aria-label="深色模式"]');

      lightBtn.click();
      await new Promise(r => setTimeout(r, 260));
      const lightX = Math.round(slider.getBoundingClientRect().left);
      const lightTheme = document.documentElement.dataset.theme;

      sysBtn.click();
      await new Promise(r => setTimeout(r, 260));
      const sysX = Math.round(slider.getBoundingClientRect().left);

      darkBtn.click();
      await new Promise(r => setTimeout(r, 260));
      const darkX = Math.round(slider.getBoundingClientRect().left);
      const darkTheme = document.documentElement.dataset.theme;

      sysBtn.click();
      return {
        insideSidebar: cr.left >= ar.left && cr.right <= ar.right && cr.top >= ar.top && cr.bottom <= ar.bottom,
        footerAlignedToSidebarBottom: Math.abs(fr.bottom - ar.bottom) <= 4,
        aboveCapacityCard: capRect ? cr.bottom <= capRect.top + 4 : true,
        lightX, sysX, darkX,
        lightTheme, darkTheme,
        singleLine: Math.round(cr.height) <= 44,
      };
    })()`);
    assert(
      themeCheck.insideSidebar &&
        themeCheck.footerAlignedToSidebarBottom &&
        themeCheck.aboveCapacityCard &&
        themeCheck.singleLine,
      `Theme capsule not cleanly placed inside sidebar footer above capacity card! ${JSON.stringify(themeCheck)}`
    );
    assert(
      themeCheck.lightX < themeCheck.sysX && themeCheck.sysX < themeCheck.darkX,
      `Theme capsule slider did not slide across all 3 stops! ${JSON.stringify(themeCheck)}`
    );
    assert(
      themeCheck.lightTheme === "light" && themeCheck.darkTheme === "dark",
      `Theme capsule did not switch data-theme cleanly! ${JSON.stringify(themeCheck)}`
    );
    console.log("[E2E]    ✓ Verified Sidebar Footer 3-way sliding Theme Capsule:", JSON.stringify({
      sliderStopsX: [themeCheck.lightX, themeCheck.sysX, themeCheck.darkX],
    }));
  });

  // 6d. Verify Responsive Header on BOTH sides of the main-container 720px breakpoint:
  //     - 760px viewport (sidebar hidden -> main=760px >= 720px): full inline search visible, 0 clipped controls
  //     - 768px viewport (sidebar shown  -> main=544px < 620px < 720px): compact magnifying glass + icon-only actions, 0 clipped controls
  await runScenario("responsive-header-breakpoints", async () => {
    await cdp.eval(`(() => {
      const allBtn = [...document.querySelectorAll('aside button')].find(b => b.textContent.includes('全部文件'));
      allBtn.click();
    })()`);
    await sleep(150);

    // 1) 760px viewport: no sidebar, main container is 760px (>= 720px) -> full inline search input
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 760,
      height: 600,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(300);
    const tablet760 = await cdp.eval(`(() => {
      const vw = window.innerWidth;
      const mainW = Math.round(document.querySelector('main').getBoundingClientRect().width);
      const searchInput = document.querySelector('header input[data-search-input]');
      const sortSelect = document.querySelector('header [role="combobox"][aria-label="排序依据"]');
      const sortDirBtn = document.querySelector('header button[title*="当前："]');
      const viewToggle = document.querySelector('header [data-view-toggle]');
      const rectOf = (el) => {
        const r = el.getBoundingClientRect();
        return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) };
      };
      return {
        vw,
        mainW,
        searchInput: rectOf(searchInput),
        searchOpacity: parseFloat(getComputedStyle(searchInput).opacity),
        sortSelect: rectOf(sortSelect),
        sortDirBtn: rectOf(sortDirBtn),
        viewToggle: rectOf(viewToggle),
      };
    })()`);
    assert(
      tablet760.mainW >= 720 && tablet760.searchInput.width >= 140 && tablet760.searchOpacity >= 0.9,
      `Expected inline full search at 760px (mainW=${tablet760.mainW})! ${JSON.stringify(tablet760)}`
    );
    for (const key of ["sortSelect", "sortDirBtn", "viewToggle"]) {
      const r = tablet760[key];
      assert(
        r.width >= 20 && r.left >= 0 && r.right <= tablet760.vw,
        `Control "${key}" clipped outside 760px viewport! ${JSON.stringify(tablet760)}`
      );
    }

    // 2) 768px viewport: sidebar shown, main container is ~512-544px (< 620px < 720px) -> compact magnifying glass + icon-only actions
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 768,
      height: 600,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(320);

    const narrowCheck = await cdp.eval(`(() => {
      const vw = window.innerWidth;
      const mainW = Math.round(document.querySelector('main').getBoundingClientRect().width);
      const searchBtn = document.querySelector('[data-compact-search-btn]');
      const searchPill = searchBtn.parentElement;
      const newFolderBtn = document.querySelector('header button[aria-label="新建目录"]');
      const newFolderLabel = newFolderBtn.querySelector('span');
      const sortSelect = document.querySelector('header [role="combobox"][aria-label="排序依据"]');
      const sortDirBtn = document.querySelector('header button[title*="当前："]');
      const viewToggle = document.querySelector('header [data-view-toggle]');
      const rectOf = (el) => {
        const r = el.getBoundingClientRect();
        return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) };
      };
      return {
        vw,
        mainW,
        searchTransition: getComputedStyle(searchPill).transitionProperty,
        labelTransition: getComputedStyle(newFolderLabel).transitionProperty,
        searchBtn: rectOf(searchBtn),
        newFolderBtn: rectOf(newFolderBtn),
        sortSelect: rectOf(sortSelect),
        sortDirBtn: rectOf(sortDirBtn),
        viewToggle: rectOf(viewToggle),
      };
    })()`);
    assert(
      narrowCheck.mainW < 620,
      `Expected main container < 620px at 768px with sidebar! ${JSON.stringify(narrowCheck)}`
    );
    assert(
      narrowCheck.searchTransition.includes("width") && narrowCheck.labelTransition.includes("grid-template-columns"),
      `Smooth responsive CSS transitions missing! ${JSON.stringify(narrowCheck)}`
    );
    assert(
      narrowCheck.searchBtn.width >= 28 && narrowCheck.searchBtn.width <= 38,
      `Search did NOT collapse to magnifying glass at 768px (mainW=${narrowCheck.mainW})! ${JSON.stringify(narrowCheck)}`
    );
    assert(
      narrowCheck.newFolderBtn.width > 0 && narrowCheck.newFolderBtn.width <= 42,
      `Action button did NOT collapse to icon-only at 768px (mainW=${narrowCheck.mainW})! ${JSON.stringify(narrowCheck)}`
    );
    for (const key of ["sortSelect", "sortDirBtn", "viewToggle"]) {
      const r = narrowCheck[key];
      assert(
        r.width >= 20 && r.left >= 0 && r.right <= narrowCheck.vw,
        `Control "${key}" clipped outside 768px viewport! ${JSON.stringify(narrowCheck)}`
      );
    }
    // Click magnifying glass -> verify expandable search bar fits cleanly inside 768px
    await cdp.eval(`document.querySelector('[data-compact-search-btn]').click()`);
    await cdp.waitFor(
      `() => !!document.querySelector('[data-compact-search-overlay] input')`,
      "Compact search overlay expanded"
    );
    const overlayRight = await cdp.eval(
      `Math.round(document.querySelector('[data-compact-search-overlay]').getBoundingClientRect().right)`
    );
    assert(overlayRight <= 768, `Expanded compact search overflowed 768px viewport! right=${overlayRight}`);
    await cdp.eval(`(() => {
      const inp = document.querySelector('[data-compact-search-overlay] input');
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    })()`);
    await cdp.waitFor(
      `() => !document.querySelector('[data-compact-search-overlay]')`,
      "Compact search overlay closed on Escape"
    );
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await sleep(100);
    console.log("[E2E]    ✓ Verified Responsive Header across 760px (full search) & 768px (compact magnifying glass + icon-only actions):", JSON.stringify({
      tabletMainW: tablet760.mainW,
      narrowMainW: narrowCheck.mainW,
      searchBtnW: narrowCheck.searchBtn.width,
      actionBtnW: narrowCheck.newFolderBtn.width,
      viewToggleRight: narrowCheck.viewToggle.right,
      vw: narrowCheck.vw,
    }));
  });

  // 6e. Verify Mobile Phone WebUI (360x800 Android viewport):
  //     - Desktop sidebar hidden, <main> occupies full 360px width, 0px horizontal overflow
  //     - Hamburger menu, search magnifying glass, '+' sheet button, Sort & View toggle ALL fit inside 360px
  //     - Slide-over drawer & '+' quick sheet open/close cleanly inside 360px
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 360,
    height: 800,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await sleep(250);

  const mobileGeom = await cdp.eval(`(() => {
    const vw = window.innerWidth;
    const scrollW = document.documentElement.scrollWidth;
    const mainW = Math.round(document.querySelector('main').getBoundingClientRect().width);
    const menuBtn = document.querySelector('[data-mobile-menu-btn]');
    const searchBtn = document.querySelector('[data-compact-search-btn]');
    const createBtn = document.querySelector('[data-mobile-create-btn]');
    const sortSelect = document.querySelector('header [role="combobox"][aria-label="排序依据"]');
    const viewToggle = document.querySelector('header [data-view-toggle]');
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
    };
    return {
      vw,
      scrollW,
      mainW,
      menuBtn: rectOf(menuBtn),
      searchBtn: rectOf(searchBtn),
      createBtn: rectOf(createBtn),
      sortSelect: rectOf(sortSelect),
      viewToggle: rectOf(viewToggle),
    };
  })()`);
  assert(
    mobileGeom.scrollW <= mobileGeom.vw && mobileGeom.mainW === mobileGeom.vw,
    `Mobile 360px layout overflowed or sidebar not hidden! ${JSON.stringify(mobileGeom)}`
  );
  for (const key of ["menuBtn", "searchBtn", "createBtn", "sortSelect", "viewToggle"]) {
    const r = mobileGeom[key];
    assert(
      r && r.width >= 24 && r.left >= 0 && r.right <= mobileGeom.vw,
      `Mobile 360px control "${key}" clipped or missing! ${JSON.stringify(mobileGeom)}`
    );
  }
  // Open mobile slide-over drawer -> navigate to Recycle Bin -> verify drawer auto-closes
  await cdp.eval(`document.querySelector('[data-mobile-menu-btn]').click()`);
  await cdp.waitFor(
    `() => !!document.querySelector('[role="dialog"][aria-label="导航菜单"]')`,
    "Mobile navigation drawer opened"
  );
  await cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-label="导航菜单"]');
    [...dlg.querySelectorAll('button')].find(b => b.textContent.includes('回收站')).click();
  })()`);
  await cdp.waitFor(
    `() => !document.querySelector('[role="dialog"][aria-label="导航菜单"]') && document.body.innerText.includes('加密回收站')`,
    "Mobile drawer navigated to Recycle Bin and auto-closed"
  );
  // Open mobile '+' sheet on Main view
  await cdp.eval(`document.querySelector('[data-mobile-menu-btn]').click()`);
  await cdp.waitFor(
    `() => !!document.querySelector('[role="dialog"][aria-label="导航菜单"]')`,
    "Mobile drawer reopened"
  );
  await cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-label="导航菜单"]');
    [...dlg.querySelectorAll('button')].find(b => b.textContent.includes('全部文件')).click();
  })()`);
  await cdp.waitFor(
    `() => !document.querySelector('[role="dialog"][aria-label="导航菜单"]')`,
    "Returned to Main view on mobile"
  );
  await cdp.eval(`document.querySelector('[data-mobile-create-btn]').click()`);
  await cdp.waitFor(
    `() => !!document.querySelector('[role="dialog"][aria-label="快捷新建与上传"]')`,
    "Mobile quick create/upload sheet opened"
  );
  await cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-label="快捷新建与上传"]');
    [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === '取消').click();
  })()`);
  await cdp.waitFor(
    `() => !document.querySelector('[role="dialog"][aria-label="快捷新建与上传"]')`,
    "Mobile quick create sheet closed"
  );
  await cdp.send("Emulation.clearDeviceMetricsOverride");
  await sleep(120);
  // Verify PWA standalone manifest is served with correct MIME type
  const manifestCheck = await cdp.eval(`(async () => {
    const r = await fetch('/manifest.webmanifest', { credentials: 'include' });
    const ct = r.headers.get('content-type') || '';
    const json = await r.json();
    return { status: r.status, ct, display: json.display, name: json.short_name };
  })()`);
  assert(
    manifestCheck.status === 200 &&
      manifestCheck.ct.includes("application/manifest+json") &&
      manifestCheck.display === "standalone",
    `Invalid PWA manifest response! ${JSON.stringify(manifestCheck)}`
  );
  console.log("[E2E]    ✓ Verified 360x800 Mobile Phone WebUI & standalone PWA manifest:", JSON.stringify({
    vw: mobileGeom.vw,
    scrollW: mobileGeom.scrollW,
    viewToggleRight: mobileGeom.viewToggle.right,
    pwaDisplay: manifestCheck.display,
  }));

  await runScenario("file-organization", () => checkOrganization(cdp));

  // 7. Logout & verify session revoked (401 on /api/list)
  console.log("[E2E] 7. Verifying logout & immediate session revocation...");
  await cdp.eval(`(() => {
    const logoutBtn = [...document.querySelectorAll('button')].find(b => ['退出登录', 'Sign Out', 'サインアウト'].includes(b.textContent.trim()));
    logoutBtn.click();
  })()`);
  await cdp.waitFor(
    `() => !!document.querySelector('input[type="password"]')`,
    "Returned to LockScreen after logout"
  );
  const hashAfterLogout = await cdp.eval(`window.location.hash`);
  assert(hashAfterLogout === "", `Expected URL hash scrubbed on logout, got: ${hashAfterLogout}`);
  const apiStatusAfterLogout = await cdp.eval(`(async () => {
    const r = await fetch('/api/list', { credentials: 'include' });
    return r.status;
  })()`);
  assert(apiStatusAfterLogout === 401, `Expected 401 after logout, got ${apiStatusAfterLogout}`);

  assert(
    cdp.pageErrors.length === 0,
    "Uncaught page errors detected: " + JSON.stringify(cdp.pageErrors)
  );
  assert(
    cdp.consoleErrors.length === 0,
    "Console errors detected: " + JSON.stringify(cdp.consoleErrors)
  );
  assert(
    scenarioFailures.length === 0,
    "One or more layout scenarios failed: " + JSON.stringify(scenarioFailures)
  );

  console.log("[E2E] ALL FULL-STACK REAL BROWSER CHECKS PASSED (0 console/page errors)!");
} finally {
  await cleanupBrowserAndProfile(browser, cdp, ws, userDataDir);
}
