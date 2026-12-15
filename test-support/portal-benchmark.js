const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { chromium } = require("playwright");
const { execFileSync, fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const verify = process.argv[2] === "--verify";
const databaseMode = process.argv[2] === "--database";
const ref = verify || databaseMode ? null : process.argv[2];
const readAsset = file => ref ? execFileSync("git", ["show", ref + ":" + file]) : readFileSync(file);
const mime = { html: "text/html", js: "application/javascript", css: "text/css" };
const tenant = { id: "tenant-1", businessName: "Benchmark Workspace", onboardingStatus: "account_created", billing: { status: "active", plan: "monthly", currentPeriodEnd: "2099-01-01T00:00:00Z" }, meta: {} };
const user = { id: "user-1", tenantId: tenant.id, name: "Owner", role: "owner", tenant };
const responses = {
  "/api/auth/me": { user }, "/api/meta/onboarding": { tenant },
  "/api/billing": { billing: tenant.billing, plans: [], payments: [] },
  "/api/contacts": { contacts: [] }, "/api/contacts/segments": { segments: [] },
  "/api/templates": { templates: [] }, "/api/templates/approved": { templates: [] },
  "/api/messages": { messages: [] }, "/api/developer/api-keys": { apiKeys: [] },
  "/api/inbox/unread": { totalUnread: 3 }, "/api/inbox/conversations": { conversations: [], totalUnread: 3 },
  "/api/meta/facebook-sdk-config": { config: { appId: "fixture", loginConfigId: "fixture" } },
  "/api/meta/onboarding-session": { state: "fixture", expiresAt: "2099-01-01T00:00:00Z" },
  "/api/media": { assets: [] }
};
const assets = new Map();
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  if (pathname.startsWith("/api/")) {
    await delay(25);
    res.writeHead(responses[pathname] ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(responses[pathname] || { message: "Missing fixture" }));
    return;
  }
  const file = "Public" + (pathname === "/customer" ? "/customer-portal.html" : pathname);
  try {
    if (!assets.has(file)) assets.set(file, readAsset(file));
    res.writeHead(200, { "Content-Type": mime[file.split(".").pop()] || "application/octet-stream" });
    res.end(assets.get(file));
  } catch {
    res.writeHead(404).end();
  }
});

function summarize(calls) {
  const byPath = {};
  let overlapping = 0;
  const previous = new Map();
  const timings = [];
  for (const call of calls) {
    byPath[call.key] = (byPath[call.key] || 0) + 1;
    if ((previous.get(call.key) || 0) > call.start) overlapping++;
    previous.set(call.key, Math.max(previous.get(call.key) || 0, call.end || 0));
    if (call.end) timings.push(call.end - call.start);
  }
  timings.sort((a, b) => a - b);
  return { requests: calls.length, overlapping, browserResponseP50Ms: Math.round(timings[Math.floor(timings.length / 2)] || 0), byPath };
}

async function configureBrowser(context, origin) {
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.hostname === "connect.facebook.net") return route.fulfill({ contentType: "application/javascript", body: "window.FB={init(){}};window.fbAsyncInit();" });
    return route.abort();
  });
  await context.addInitScript(() => {
    class FixtureSocket extends EventTarget {
      static OPEN = 1;
      readyState = 0;
      constructor() {
        super();
        setTimeout(() => { this.readyState = 1; this.dispatchEvent(new Event("open")); }, 5);
      }
      close() { this.readyState = 3; this.dispatchEvent(new CloseEvent("close")); }
    }
    window.WebSocket = FixtureSocket;
  });
}

async function run(browser, origin, cookie, snapshot) {
  const context = await browser.newContext();
  await configureBrowser(context, origin);
  if (cookie) await context.addCookies([{ ...cookie, url: origin }]);
  const page = await context.newPage();
  const errors = [];
  const calls = new Map();
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin === origin && url.pathname.startsWith("/api/")) calls.set(request, { key: request.method() + " " + url.pathname + url.search, start: performance.now() });
  });
  page.on("requestfinished", request => {
    if (calls.has(request)) calls.get(request).end = performance.now();
  });
  const unsuccessful = [];
  page.on("response", response => {
    if (response.url().startsWith(origin + "/api/") && !response.ok()) unsuccessful.push([response.status(), response.url()]);
  });
  await page.clock.install();
  const backendStart = await snapshot?.();
  const start = performance.now();
  await page.goto(origin + "/customer#home");
  await page.waitForFunction(() => setupState.user && setupState.tenant);
  const profileReadyMs = Math.round(performance.now() - start);
  await page.waitForFunction(() => setupState.billing.active && document.querySelector("[data-inbox-rail-badge]").textContent.trim() === "3");
  const readyMs = Math.round(performance.now() - start);
  await delay(140);
  const startup = summarize([...calls.values()]);
  const itinerary = new Map([
    [30, "setup"], [60, "home"], [90, "send-whatsapp"], [120, "contacts"],
    [150, "templates"], [180, "developer-api"], [210, "home"], [240, "connect"],
    [270, "coexistence"], [300, "inbox"], [480, "home"], [510, "setup"],
    [540, "send-whatsapp"], [570, "contacts"], [600, "templates"], [630, "developer-api"],
    [660, "billing"], [690, "payments"], [720, "reports"], [750, "home"], [780, "inbox"], [870, "home"]
  ]);
  for (let second = 30; second <= 900; second += 30) {
    await page.clock.runFor(30000);
    if (itinerary.has(second)) {
      const view = itinerary.get(second);
      await page.evaluate(view => {
        const link = document.querySelector(".portal-nav a[href='#" + view + "']") || document.querySelector("a[href='#" + view + "']");
        if (link) link.click();
        else showPortalView(view);
      }, view);
    }
    await delay(90);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(unsuccessful, []);
  const usage = summarize([...calls.values()]);
  const backendEnd = await snapshot?.();
  await context.close();
  const backend = backendStart && {
    mongoReads: backendEnd.mongoReads - backendStart.mongoReads,
    mongoWrites: backendEnd.mongoWrites - backendStart.mongoWrites,
    cpuMs: (backendEnd.cpuMicros - backendStart.cpuMicros) / 1000,
    rssMiB: Math.round(backendEnd.rssBytes / 1048576)
  };
  return { readyMs, profileReadyMs, startup, usage, ...(backend && { backend }) };
}

async function verifyPortal(browser, origin) {
  const context = await browser.newContext();
  await configureBrowser(context, origin);
  const foreground = await context.newPage();
  const background = await context.newPage();
  const unread = new Map();
  const calls = [];
  const errors = [];
  let limitKeyList = true;
  let keyVersion = 1;
  let profile = user;
  await context.route("**/api/auth/me", route => route.fulfill({ json: { user: profile } }));
  await context.route(/\/api\/templates\/library(?:\?.*)?$/, route => route.fulfill({ json: { items: [] } }));
  await context.route("**/api/inbox/conversations/fixture/reply", async route => {
    await delay(50);
    return route.fulfill({ json: { success: true } });
  });
  await context.route("**/api/inbox/conversations/fixture/messages", route => route.fulfill({ json: { messages: [] } }));
  await context.route("**/api/developer/api-keys", route => {
    if (route.request().method() === "POST") {
      keyVersion++;
      return route.fulfill({ json: { key: "transient-key" } });
    }
    if (limitKeyList) {
      limitKeyList = false;
      return route.fulfill({ status: 429, headers: { "Retry-After": "5", "X-InterCon-Rate-Bucket": "general" }, json: {} });
    }
    return route.fulfill({ json: { apiKeys: [{ id: "key", name: "Key " + keyVersion, status: "active" }] } });
  });
  for (const page of [foreground, background]) {
    unread.set(page, 0);
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => {
      const endpoint = new URL(request.url()).pathname;
      if (endpoint === "/api/inbox/unread") unread.set(page, unread.get(page) + 1);
      calls.push({ page, endpoint, method: request.method() });
    });
    await page.clock.install();
    await page.goto(origin + "/customer#home");
    await page.waitForFunction(() => setupState.user && document.querySelector("[data-inbox-rail-badge]").textContent === "3");
  }

  const setHidden = (page, hidden) => page.evaluate(hidden => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await setHidden(background, true);
  const count = unread.get(background);
  await background.clock.runFor(240000);
  await delay(100);
  assert.equal(unread.get(background), count, "Hidden tab performs no unread polling");
  await setHidden(background, false);
  await background.waitForRequest("**/api/inbox/unread");
  assert.equal(unread.get(background), count + 1);

  await foreground.evaluate(() => showPortalView("developer-api"));
  await foreground.getByText(/Too many requests. Please try again/).first().waitFor();
  const keyReads = () => calls.filter(call => call.page === foreground && call.endpoint === "/api/developer/api-keys" && call.method === "GET").length;
  assert.equal(keyReads(), 1);
  await foreground.evaluate(() => loadApiKeys(true).catch(() => {}));
  assert.equal(keyReads(), 1, "Forced refresh respects the exhausted bucket");
  await foreground.clock.runFor(5500);
  await foreground.locator("[data-portal-request-retry]").click();
  await foreground.getByText("Key 1", { exact: true }).waitFor();
  assert.equal(keyReads(), 2);
  await foreground.evaluate(() => showPortalView("developer-api"));
  assert.equal(keyReads(), 2, "The active view is initialized once");
  await background.evaluate(() => showPortalView("developer-api"));
  await background.getByText("Key 1", { exact: true }).waitFor();
  await foreground.evaluate(() => createApiKey());
  await foreground.getByText("Key 2", { exact: true }).waitFor();
  await background.waitForFunction(() => portalApi.revision("/api/developer/api-keys").endsWith(":1"));
  await background.evaluate(() => loadApiKeys());
  await background.getByText("Key 2", { exact: true }).waitFor();
  assert.equal(await background.getByText("transient-key", { exact: true }).count(), 0);

  await foreground.evaluate(() => showPortalView("template-library"));
  await foreground.waitForFunction(() => templateLibraryState.loaded);
  const libraryReads = () => calls.filter(call => call.page === foreground && call.endpoint === "/api/templates/library").length;
  assert.equal(libraryReads(), 1);
  await foreground.locator("[data-lib-search]").fill("abandoned search");
  await foreground.evaluate(() => showPortalView("home"));
  await foreground.clock.runFor(600);
  assert.equal(libraryReads(), 1, "Leaving the catalogue cancels the pending search");
  await foreground.evaluate(() => showPortalView("template-library"));
  await foreground.waitForFunction(() => templateLibraryState.loaded);
  assert.equal(libraryReads(), 2, "The search is loaded on return to the catalogue");

  await foreground.evaluate(async () => {
    showPortalView("inbox");
    inboxState.activeId = "fixture";
    inboxInput.value = "A single reply";
    await Promise.all([sendInboxReply(), sendInboxReply()]);
  });
  assert.equal(calls.filter(call => call.endpoint === "/api/inbox/conversations/fixture/reply").length, 1);

  const otherTenant = { ...tenant, id: "tenant-2", businessName: "Second Workspace" };
  profile = { ...user, id: "user-2", tenantId: otherTenant.id, tenant: otherTenant };
  const reloaded = background.waitForEvent("framenavigated", { predicate: frame => frame === background.mainFrame() });
  await foreground.evaluate(() => localStorage.setItem("intercon_portal_session_changed", "fixture-account-switch"));
  await reloaded;
  await background.waitForFunction(() => typeof setupState !== "undefined" && setupState.user?.tenantId === "tenant-2");
  await background.waitForFunction(() => !document.querySelector("[data-api-generated-key]")?.textContent);
  assert.equal(await background.locator("[data-profile-business-name]").textContent(), "Second Workspace");
  assert.deepEqual(errors, []);
  await context.close();
  console.log("Portal browser checks passed: hidden-tab polling, resume, 429 cooldown and recovery, single navigation, cross-tab invalidation and account switch.");
}

async function startDatabaseServer() {
  const httpServer = createServer();
  await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + httpServer.address().port;
  Object.assign(process.env, {
    NODE_ENV: "test", REDIS_URL: "", MONGODB_URI: "", CLIENT_ORIGIN: origin, TRUST_PROXY: "0",
    RATE_LIMIT_MAX: "600", RATE_LIMIT_WINDOW_MS: "900000", INBOX_READ_RATE_LIMIT_MAX: "1200",
    FB_APP_ID: "benchmark-app", FB_APP_SECRET: "benchmark-app-secret", FACEBOOK_LOGIN_CONFIG_ID: "benchmark-login",
    EMBED_SIGN_UP: "",
    JWT_SECRET: "local-portal-benchmark-jwt-key-use-only-in-tests",
    DATA_ENCRYPTION_KEY: "local-portal-benchmark-private-data-key", AUTH_COOKIE_NAME: "portal_benchmark"
  });
  global.fetch = async () => { throw new Error("Benchmark fixtures have no external provider access"); };
  const mongoose = require("mongoose");
  const { MongoMemoryReplSet } = require("mongodb-memory-server");
  const load = relative => require(path.resolve(relative));
  const database = await MongoMemoryReplSet.create({ replSet: { count: 1, ip: "127.0.0.1" } });
  try {
    httpServer.on("request", load("src/app"));
    await mongoose.connect(database.getUri(), { monitorCommands: true, autoIndex: false });
    await load("src/config/indexes").ensureCriticalIndexes();
    const account = await load("src/models/Tenant").create({
      businessName: tenant.businessName, contactPerson: "Owner",
      businessEmail: "owner@example.test", whatsappNumber: "919990000000", billing: tenant.billing
    });
    const member = await load("src/models/User").create({
      tenantId: account._id, name: "Owner", email: "owner@example.test", passwordHash: "unused", isVerified: true
    });
    await load("src/models/Conversation").create({
      tenantId: account._id, customerPhone: "919990000001", customerName: "Synthetic customer", unreadCount: 3
    });
    let mongoReads = 0, mongoWrites = 0;
    const readCommands = new Set(["aggregate", "count", "distinct", "find", "getMore"]);
    const writeCommands = new Set(["delete", "findAndModify", "insert", "update"]);
    mongoose.connection.getClient().on("commandStarted", ({ commandName }) => {
      if (readCommands.has(commandName)) mongoReads++;
      if (writeCommands.has(commandName)) mongoWrites++;
    });
    process.on("message", message => {
      if (message === "stop") return httpServer.close();
      const { user, system } = process.cpuUsage();
      process.send({ mongoReads, mongoWrites, cpuMicros: user + system, rssBytes: process.memoryUsage().rss });
    });
    const value = load("src/services/authToken.service").signAuthToken(member);
    process.send({ origin, cookie: { name: "portal_benchmark", value, httpOnly: true, sameSite: "Lax" } });
    await once(httpServer, "close");
  } finally {
    httpServer.close();
    await mongoose.disconnect();
    await database.stop();
    process.disconnect();
  }
}

async function runBrowser() {
  let origin, cookie, snapshot, child;
  if (databaseMode) {
    child = fork(__filename, ["--database-server"], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const ready = await Promise.race([
      once(child, "message"),
      once(child, "exit").then(([code]) => { throw new Error("Benchmark server exited with " + code); })
    ]);
    [{ origin, cookie }] = ready;
    snapshot = async () => {
      const received = once(child, "message");
      child.send("sample");
      return (await received)[0];
    };
  } else {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.UI_BROWSER_PATH });
    if (verify) {
      await verifyPortal(browser, origin);
      return;
    }
    const results = [];
    for (let runIndex = 0; runIndex < 3; runIndex++) results.push(await run(browser, origin, cookie, snapshot));
    console.log(JSON.stringify(results, null, 2));
  } finally {
    if (browser) await browser.close();
    if (child?.connected) {
      const exited = once(child, "exit");
      child.send("stop");
      await exited;
    } else server.close();
  }
}

const work = process.argv[2] === "--database-server" ? startDatabaseServer : runBrowser;
work().catch(error => { console.error(error); process.exitCode = 1; });
