import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// Invoked only by the synthetic, temporary-vault Edge integration test.
export async function checkOrganization(cdp) {
  const wait = (expr, title = expr) => cdp.waitFor(`() => (${expr})`, title);
  const click = async (expr) => {
    await wait(expr);
    await cdp.eval(`(${expr}).click()`);
  };
  const button = (selector, text) =>
    `[...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled && b.offsetWidth)`;
  const by = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const named = (name) => by(`[title="${name}"]`);
  const option = (label) => button('[role="option"]', label);
  const dialogButton = (label) => button('[role="dialog"] button', label);

  const workspace = await cdp.eval(`(async () => {
    const create = async (path, params) => {
      const response = await fetch(path, { method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify(params) });
      if (!response.ok) throw Error("Fixture creation " + response.status);
      return await response.json();
    };
    const root = await create("/api/folders", { name: "Organization" });
    const from = await create("/api/folders", { name: "From", parent_id: root.id });
    const into = await create("/api/folders", { name: "Into", parent_id: root.id });
    await create("/api/folders", { name: "Nested", parent_id: from.id });
    for (let i = 1; i <= 102; i++) {
      await create("/api/files/text", { name: "proof_" + String(i).padStart(3, "0") + ".txt",
        folder_id: root.id, content: i < 3 ? "same bytes" : "unique" + i });
    }
    return { id: root.id, from: from.id, into: into.id };
  })()`);
  await click(`[...document.querySelectorAll("aside button")].find(b => b.textContent.includes("回收站"))`);
  await wait(`document.body.innerText.includes("加密回收站")`);
  await click(`[...document.querySelectorAll("aside button")].find(b => b.textContent.includes("全部文件"))`);
  await click(named("Organization"));
  await wait(named("proof_001.txt"));
  if (!await cdp.eval(`!!document.querySelector("table")`)) await click(by('header [aria-label="切换列表视图"]'));
  await wait(`document.querySelectorAll("tbody tr").length === 100`, "first mixed page");
  assert.equal(await cdp.eval(`document.querySelector("header [role=combobox]").textContent.trim()`), "名称");
  assert.equal(await cdp.eval(`!!document.querySelector("[role=checkbox]")`), false);
  await click(by('nav button[aria-label="下一页"]'));
  await wait(`document.querySelectorAll("tbody tr").length === 4 && ${named("proof_099.txt")}`);
  await click(by('nav [role=combobox]'));
  await click(option("每页 50 项"));
  await wait(`document.querySelectorAll("tbody tr").length === 50 && ${named("proof_001.txt")}`);
  await wait('document.querySelector("nav input:not(:disabled)")?.value === "1"');
  await cdp.eval('document.querySelector("nav input").focus()');
  await cdp.send("Input.insertText", { text: "3" });
  await wait('document.querySelector("nav input").value === "3"', "entered page number");
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await wait(`document.querySelectorAll("tbody tr").length === 4 && ${named("proof_102.txt")}`, "jump to page 3");
  await click(by('nav button[aria-label="第一页"]'));
  await wait(named("proof_001.txt"));

  // Reveal an off-screen result in a later page, accounting for the two folder rows.
  await cdp.eval(`(() => {
    const field = [...document.querySelectorAll('header input[data-search-input]')].find(el => el.offsetWidth);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, "proof_095.txt");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await wait(`document.querySelectorAll("tbody tr").length === 1 && ${named("proof_095.txt")}`, "single search result");
  await cdp.eval(`${named("proof_095.txt")}.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true, cancelable:true, clientX:400, clientY:180}))`);
  await click(button("button", "定位到所在目录（Organization）"));
  await wait(`(() => {
    const row = ${named("proof_095.txt")}?.closest("tr[data-located]");
    if (!row || row !== document.activeElement || document.querySelector("nav input")?.value !== "2") return false;
    const box = row.getBoundingClientRect(), viewport = row.closest("table").parentElement.getBoundingClientRect();
    return box.top >= viewport.top && box.bottom <= viewport.bottom;
  })()`, "visible, focused file on page 2");
  await click(by('nav button[aria-label="第一页"]'));
  await wait(named("proof_001.txt"));

  await click(button("header button", "多选"));
  for (const name of ["proof_002.txt", "proof_001.txt"]) await click(named(name));
  await click(button('[role="toolbar"] button', "批量重命名"));
  await click(dialogButton("名称加序号"));
  await cdp.eval(`(() => {
    const p = document.querySelector('[role="dialog"] input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(p, "Series");
    p.dispatchEvent(new Event("input", {bubbles:true}));
  })()`);
  await wait(`document.querySelector('[role="dialog"]').innerText.includes("Series-001.txt")`);
  await click(dialogButton("应用改名"));
  await click(dialogButton("确认改名"));
  await wait(`!document.querySelector('[role="dialog"]') && !${named("proof_001.txt")}`, "committed batch rename");
  const names = await cdp.eval(`(async () => {
    const list = await (await fetch("/api/list?folder_id=${workspace.id}")).json();
    return list.files.map(f => f.name).filter(n => n.startsWith("Series-")).sort();
  })()`);
  assert.deepEqual(names, ["Series-001.txt", "Series-002.txt"]);

  await cdp.eval(`${named("From")}.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true, cancelable:true, clientX:400, clientY:180}))`);
  await click(button("button", "移动到目录..."));
  await click(by('[role="tree"] button[aria-label="/Organization"]'));
  assert.equal(await cdp.eval(`!!document.querySelector('[role="tree"] button[aria-label*="/From"]')`), false);
  await click(by('[role="tree"] button[aria-label="/Organization/Into"]'));
  await click(dialogButton("移动到这里"));
  await wait(`!${named("From")} && !document.querySelector('[role="dialog"]')`, "moved a single folder");
  assert.equal(await cdp.eval(`(async () => {
    const listing = await (await fetch("/api/list?folder_id=${workspace.into}")).json();
    return listing.folders[0]?.id;
  })()`), workspace.from);

  await click(button("aside button", "文件工具"));
  const toolTab = label => button('main [role="tab"]', label);
  const panelButton = label => button('main [role="tabpanel"] button', label);
  await click(toolTab("重名修复"));
  await wait('document.querySelector(\'main [role="tabpanel"]\')?.innerText.includes("未发现同目录下的重名项")');
  await click(toolTab("重复文件"));
  await click(panelButton("开始扫描"));
  await wait(`document.querySelectorAll('main [role="tabpanel"] input[type=checkbox]').length === 2`);
  await click(by('main [role="tabpanel"] input[aria-label="/Organization/Series-002.txt"]'));
  await wait(`document.querySelector('input[aria-label="/Organization/Series-001.txt"]')?.disabled`, "one duplicate must be retained");
  await click(panelButton("移入回收站"));
  await click(button('[aria-labelledby="app-confirm-title"] button', "移入回收站"));
  await wait(`!document.querySelector('[aria-labelledby="app-confirm-title"]') &&
    !document.querySelector('input[aria-label="/Organization/Series-002.txt"]')`, "soft deleted the chosen copy");
  const removed = await cdp.eval(`(async () => {
    const bin = await (await fetch("/api/trash")).json();
    return bin.files.find(f => f.name === "Series-002.txt");
  })()`);
  assert.ok(removed?.id);
  assert.equal(await cdp.eval(`(async () => (await fetch("/api/trash/files/${removed.id}/restore", {method:"POST"})).ok)()`), true);
  console.log("[E2E]    ✓ Indexed pages, rename, tree move, duplicate selection and restoration on a real temporary vault");

  await click(by('header button[aria-label="返回之前的文件列表"]'));
  await wait(named("Into"), "file tools returns to the previous folder");

  // Check control geometry in all three locales with a four-character date label.
  const failures = [];
  for (const language of ["en", "ja", "zh-CN"]) {
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await delay(200);
    await click(by('[data-testid="sidebar-language-selector"]'));
    await click(by(`[data-testid="lang-opt-${language}"]`));
    await wait(`!document.querySelector('[data-testid="sidebar-language-selector"][aria-expanded="true"]')`);
    await click(by("header [role=combobox]"));
    await click('document.querySelectorAll("[role=listbox] [role=option]:not(:disabled)")[4]');
    await wait('document.querySelector("thead th[aria-sort=descending]")');
    for (const width of [320, 360, 390, 412, 480, 530, 640, 740, 768, 1024, 1260]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width, height: 780, deviceScaleFactor: 1, mobile: width < 620,
      });
      await delay(200);
      const geometry = await cdp.eval(`(() => {
        const vw = window.innerWidth;
        const table = document.querySelector("[data-list-scroller]");
        const sort = document.querySelector("header [role=combobox]");
        const date = document.querySelector("thead th[aria-sort=descending]");
        const visible = e => e.offsetWidth && getComputedStyle(e).visibility !== "hidden" && getComputedStyle(e).opacity !== "0";
        const clipped = [...document.querySelectorAll("header button, nav button, nav input")].filter(visible)
          .filter(el => {
            const b = el.getBoundingClientRect();
            return b.left < -1 || b.right > vw + 1;
          }).map(el => el.title || el.ariaLabel || el.innerText);
        const headers = [...document.querySelectorAll("thead th")].filter(visible);
        return {
          width: vw, main: document.querySelector("main").clientWidth,
          pageOverflow: document.documentElement.scrollWidth - vw,
          tableOverflow: table.scrollWidth - table.clientWidth,
          sortWidth: sort.clientWidth, sortOverflow: sort.scrollWidth - sort.clientWidth,
          clipped, headers: headers.map(h => h.innerText),
          active: date && visible(date) && date.innerText.trim() === sort.innerText.trim(),
          headerHeight: Math.max(...headers.map(h => h.offsetHeight)),
          pageControlHeight: document.querySelector('nav').offsetHeight,
        };
      })()`);
      if (geometry.pageOverflow > 0 || geometry.sortOverflow > 1 || geometry.tableOverflow > 1
        || geometry.clipped.length || !geometry.active || geometry.headerHeight > 48
        || (geometry.main < 720 && geometry.headers.length !== 3)) {
        failures.push({ language, ...geometry });
      }
      if (width === 360) {
        // In narrow mode users can change the visible detail field without going back to the toolbar.
        await click('[...document.querySelectorAll("th [role=combobox]")].find(b => b.offsetWidth > 0)');
        await click('document.querySelectorAll("[role=listbox] [role=option]:not(:disabled)")[0]');
        await wait('document.querySelector("thead th[aria-sort=descending]")?.innerText.trim() === document.querySelector("header [role=combobox]").innerText.trim()');
        await click(by("header [role=combobox]"));
        await click('document.querySelectorAll("[role=listbox] [role=option]:not(:disabled)")[4]');
        await delay(100);
      }
    }
    await click(by("thead th:first-child button"));
    await wait('document.querySelector("thead th:first-child[aria-sort=ascending]")');
  }
  await cdp.send("Emulation.clearDeviceMetricsOverride");
  await delay(200);
  // Only remove the fixture made in this temporary vault by this test.
  const clean = await cdp.eval(`(async () => {
    const removed = await fetch('/api/folders/${workspace.id}', { method: 'DELETE' });
    if (!removed.ok) return false;
    const purged = await fetch('/api/trash/folders/${workspace.id}', { method: 'DELETE' });
    return purged.ok;
  })()`);
  assert.ok(clean);
  assert.equal(failures.length, 0, `Responsive failures: ${JSON.stringify(failures)}`);
  console.log("[E2E]    ✓ English, Japanese and Chinese sorting and pagination across 33 viewport combinations");
}
