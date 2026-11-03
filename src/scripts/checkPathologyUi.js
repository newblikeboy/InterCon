// Local synthetic records only; all admin APIs are intercepted by Playwright.
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
Object.assign(process.env, { NODE_ENV: "test", REDIS_URL: "", CLIENT_ORIGIN: "http://localhost:5000" });
const app = require("../app");
let browser, server;
async function run() {
  server = await new Promise(resolve => { const instance = app.listen(0, "127.0.0.1", () => resolve(instance)); });
  const base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [], changes = [];
  page.on("pageerror", error => errors.push(error.message));
  let users = [], failSave = false, failList = false;
  await page.route("**/admin", route => route.fulfill({ contentType: "text/html", body: fs.readFileSync(path.resolve("src/views/admin-portal.html"), "utf8") }));
  await page.route("**/api/admin/**", async route => {
    const req = route.request(), url = new URL(req.url());
    const send = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname === "/api/admin/me") return send({ user: { email: "synthetic-admin@example.test" } });
    if (url.pathname.startsWith("/api/admin/pathology/users")) {
      if (req.method() === "GET") {
        if (failList) return send({ message: "Synthetic listing unavailable" }, 503);
        const query = (url.searchParams.get("q") || "").toLowerCase(), status = url.searchParams.get("status");
        return send({ users: users.filter(user => (!query || user.userId.includes(query) || user.name.toLowerCase().includes(query)) && (!status || user.status === status)), nextCursor: null });
      }
      const body = req.postDataJSON(); changes.push({ method: req.method(), body });
      if (failSave) return send({ message: "Synthetic save denied" }, 400);
      if (req.method() === "POST") users.push({ ...body, _id: "000000000000000000000123", createdAt: new Date().toISOString() });
      else Object.assign(users.find(user => user._id === url.pathname.split("/").at(-1)), body);
      return send({ success: true, message: "Pathology user saved." });
    }
    if (url.pathname === "/api/admin/overview") return send({ counts: {}, revenue: { currencies: ["INR"] }, health: {}, plans: [], period: { from: "2026-01-01", to: "2026-11-03" } });
    return send({ records: [], fields: [], nextCursor: null });
  });
  await page.goto(base + "/admin");
  await page.locator('[data-admin-view="pathology"]').click();
  await page.getByText("No pathology users found.", { exact: false }).waitFor();
  assert.equal(await page.locator("[data-admin-overview]").isVisible(), false);
  assert.equal(await page.locator("[data-admin-heading]").innerText(), "Pathology");
  await page.locator("[data-pathology-create]").click();
  const field = name => page.locator(`[data-pathology-form] [name="${name}"]`);
  await field("userId").fill("lab.demo"); await field("name").fill('<img src=x onerror="alert(1)"> Synthetic lab');
  await field("password").fill("SyntheticPass123!"); await field("durationMinutes").fill("15"); await field("reason").fill("Provision synthetic lab");
  await page.locator("[data-pathology-save]").click();
  await page.waitForFunction(() => !document.querySelector("[data-pathology-dialog]").open);
  await page.locator("[data-pathology-edit]").waitFor();
  assert.equal(changes[0].method, "POST"); assert.equal(changes[0].body.durationMinutes, 15);
  assert.equal(await page.locator("[data-pathology-users] img").count(), 0);
  assert.equal(await field("password").inputValue(), "");
  await page.locator("[data-pathology-edit]").click();
  assert.equal(await field("userId").isDisabled(), true);
  assert.equal(await field("password").inputValue(), "");
  await field("name").fill("Synthetic pathology lab");
  await field("durationMinutes").fill("30"); await field("status").selectOption("disabled"); await field("reason").fill("Adjust and disable lab");
  failSave = true; await page.locator("[data-pathology-save]").click();
  await page.getByText("Synthetic save denied", { exact: true }).waitFor();
  assert.equal(await page.locator("[data-pathology-dialog]").isVisible(), true);
  failSave = false; await page.locator("[data-pathology-save]").click();
  await page.waitForFunction(() => !document.querySelector("[data-pathology-dialog]").open);
  assert.equal(changes.at(-1).body.userId, undefined); assert.equal(changes.at(-1).body.password, undefined);
  await page.waitForFunction(() => document.querySelector("[data-pathology-users]").textContent.includes("30 minutes"));
  await page.locator("[data-pathology-revoke]").click();
  assert.equal(await field("revokeSessions").isChecked(), true);
  await field("password").fill("ResetSynthetic123!"); await field("reason").fill("Reset and revoke sessions");
  await page.locator("[data-pathology-save]").click(); await page.waitForFunction(() => !document.querySelector("[data-pathology-dialog]").open);
  assert.equal(changes.at(-1).body.revokeSessions, true); assert.equal(changes.at(-1).body.password, "ResetSynthetic123!");
  await page.locator('[data-pathology-filters] [name="status"]').selectOption("active");
  await page.locator('[data-pathology-filters] button').click();
  await page.getByText("No pathology users found.", { exact: false }).waitFor();
  await page.locator('[data-pathology-filters] [name="status"]').selectOption(""); await page.locator('[data-pathology-filters] button').click();
  await page.locator("[data-pathology-edit]").waitFor();
  const output = path.resolve("docs/pathology-verification"); fs.mkdirSync(output, { recursive: true });
  await page.screenshot({ path: path.join(output, "admin-pathology-desktop.png") });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Pathology page fits mobile");
    await page.locator("[data-pathology-edit]").click();
    assert.ok(await page.evaluate(() => { const dialog = document.querySelector("[data-pathology-dialog]"); return dialog.scrollWidth <= dialog.clientWidth + 1; }), "Pathology dialog fits mobile");
    assert.ok(await field("name").isVisible()); await page.keyboard.press("Escape");
  }
  await page.screenshot({ path: path.join(output, "admin-pathology-mobile.png") });
  failList = true; await page.locator("[data-admin-refresh]").click();
  await page.getByText("Synthetic listing unavailable", { exact: true }).waitFor();
  failList = false; await page.locator("[data-admin-refresh]").click(); await page.locator("[data-pathology-edit]").waitFor();
  await page.locator('[data-admin-view="overview"]').click();
  assert.equal(await page.locator("[data-admin-pathology-panel]").isVisible(), false);
  assert.equal(await page.locator("[data-admin-overview]").isVisible(), true);
  assert.deepEqual(errors, []);
  console.log("Pathology UI passed: create, edit, reset, revoke, disable, filtering, errors, view switching, secret clearing, escaped text and desktop/mobile layouts.");
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { if (browser) await browser.close(); if (server) await new Promise(resolve => server.close(resolve)); });
