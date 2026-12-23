// Run with Node's test runner and Playwright on the module path; see README.md.
// Regression test for native top-layer <dialog> deadlock when #modal opens:
// modalBackground(true) marks document.body siblings inert when #modal opens.
// If a native <dialog> (such as confirmAction / "Restart Claude Desktop?" or
// an artifacts <dialog>) is already on document.body when #modal opens (for
// example via tray/Cmd-Q window.askQuit() or window.askUpdate()), marking the
// <dialog> inert deadlocks the window: the top-layer <dialog> blocks clicks to
// #modal underneath while being inert itself so neither dialog can be closed.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { test } = require("node:test");
const { chromium, webkit } = require("playwright");

const assets = process.env.MAGPIE_ASSETS
  ? path.resolve(process.env.MAGPIE_ASSETS)
  : path.resolve(__dirname, "../assets");

const two = [
  { id: "codex", name: "Codex", icon: "generic" },
  { id: "claude-desktop", name: "Claude Desktop", icon: "generic" },
];

function server(lang) {
  return async (route) => {
    const req = route.request(), url = new URL(req.url());
    const json = (data, status = 200) => route.fulfill({ status, json: data });
    const state = { agents: [], profiles: [], settings: { lang, theme: "light" } };
    if (url.pathname === "/boot.js") return route.fulfill({ contentType: "text/javascript", body: `window.bootPrefs = {lang:"${lang}",theme:"light",web:false};` });
    if (url.pathname === "/wails/runtime.js") return route.fulfill({ contentType: "text/javascript", body: "export const Window = {};" });
    if (url.pathname === "/api/state") return json(state);
    if (url.pathname === "/api/quit") return json({ agents: two });
    if (url.pathname === "/api/usage/quotas") return json([]);
    if (url.pathname === "/api/groups") return json({ groups: [] });
    if (url.pathname === "/api/plugins") return json({ plugins: [] });
    if (url.pathname === "/api/agents/cli") return json({ agents: {}, pending: false });
    if (url.pathname === "/api/providers") return json({ providers: [], presets: [], excluded: [], gateway: { running: true, window: true } });
    if (url.pathname.startsWith("/api/")) return json({});
    const file = path.join(assets, url.pathname === "/" ? "index.html" : url.pathname);
    const contentType = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" }[path.extname(file)];
    await route.fulfill({ body: await fs.readFile(file), contentType });
  };
}

for (const engine of (process.env.BROWSER ? [process.env.BROWSER] : ["chromium", "webkit"])) {
  const open = async (t, lang = "en") => {
    const browser = await (engine === "webkit" ? webkit.launch() : chromium.launch({ channel: "chromium" }));
    t.after(() => browser.close());
    const page = await (await browser.newContext({ viewport: { width: 980, height: 560 }, reducedMotion: "reduce" })).newPage();
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(60000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", server(lang));
    await page.goto("http://magpie.test/");
    await page.locator("#status").waitFor({ state: "attached" });
    t.after(() => { assert.deepEqual(errors, []); });
    return { page };
  };

  test(`${engine}: opening #modal while confirmAction <dialog> is open does not deadlock either dialog`, async (t) => {
    const { page } = await open(t);

    // 1. Open native top-layer <dialog class="action-confirm"> (e.g. Restart Claude Desktop?)
    await page.evaluate(() => { window.__confirmResult = confirmRestart("Claude Desktop"); });
    const confirmDlg = page.locator("dialog.action-confirm[open]");
    await confirmDlg.waitFor();

    // 2. Open #modal underneath (e.g. Quit magpie? triggered from tray / Cmd-Q)
    await page.evaluate(() => window.askQuit());
    const quitSheet = page.locator(".editor.quit-ask");
    await quitSheet.waitFor();

    // The top-layer <dialog> must not be made inert by modalBackground(true).
    assert.equal(await confirmDlg.evaluate((el) => el.inert), false, "top-layer confirm dialog stays interactive");

    // 3. Clicking Cancel on the top-layer <dialog> must dismiss it.
    await confirmDlg.getByRole("button", { name: "Cancel", exact: true }).click();
    await confirmDlg.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => window.__confirmResult), false);

    // 4. Once the top-layer <dialog> closes, the underlying #modal must be interactive and dismissible.
    await quitSheet.getByRole("button", { name: "Cancel", exact: true }).click();
    await quitSheet.waitFor({ state: "detached" });
  });

  test(`${engine}: opening #modal during confirmAction rAF window keeps <dialog> interactive`, async (t) => {
    const { page } = await open(t);

    // confirmAction appends <dialog> synchronously and calls showModal() in rAF.
    // Opening #modal in the same tick must still leave <dialog> non-inert.
    await page.evaluate(() => {
      window.__confirmResult = confirmRestart("Claude Desktop");
      const ed = el("div", "editor test-sheet");
      const cancel = el("button", "text", "Close");
      cancel.onclick = cancelAsk;
      ed.append(cancel);
      confirmAsk = ed;
      openModal(ed);
    });

    const confirmDlg = page.locator("dialog.action-confirm[open]");
    await confirmDlg.waitFor();
    const sheet = page.locator(".editor.test-sheet");
    await sheet.waitFor();

    assert.equal(await confirmDlg.evaluate((el) => el.inert), false, "queued confirm dialog stays interactive");

    // First Escape closes the top-layer <dialog>; second Escape closes #modal.
    await page.keyboard.press("Escape");
    await confirmDlg.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => window.__confirmResult), false);

    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
  });

  test(`${engine}: opening #modal does not make sibling native <dialog> elements inert`, async (t) => {
    const { page } = await open(t);

    // Simulate a plugin native <dialog> appended to document.body (e.g. artifacts.js art-dialog).
    await page.evaluate(() => {
      const dlg = document.createElement("dialog");
      dlg.className = "art-dialog";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Close dialog";
      btn.onclick = () => { dlg.close(); dlg.remove(); };
      dlg.append(btn);
      document.body.append(dlg);
      dlg.showModal();
    });
    const artDlg = page.locator("dialog.art-dialog[open]");
    await artDlg.waitFor();

    await page.evaluate(() => window.askQuit());
    const quitSheet = page.locator(".editor.quit-ask");
    await quitSheet.waitFor();

    assert.equal(await artDlg.evaluate((el) => el.inert), false, "sibling native <dialog> stays interactive");

    await artDlg.getByRole("button", { name: "Close dialog", exact: true }).click();
    await artDlg.waitFor({ state: "detached" });

    await quitSheet.getByRole("button", { name: "Cancel", exact: true }).click();
    await quitSheet.waitFor({ state: "detached" });
  });
}
