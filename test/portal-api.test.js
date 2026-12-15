const assert = require("node:assert/strict");
const test = require("node:test");
const { setImmediate: yieldEventLoop } = require("node:timers/promises");
const createPortalApi = require("../Public/js/portal-api");

global.location = new URL("https://portal.example.test");
const json = (data, status = 200, headers) => Response.json(data, { status, headers });

test("only equivalent authenticated GETs share a request and cache entries are cloned", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const calls = [];
  const api = createPortalApi({ fetcher: async (path, options) => {
    calls.push({ path, options });
    return json({ templates: [{ name: "invoice" }], serial: calls.length });
  } });
  await Promise.all([api.request("/api/auth/me"), api.request("/api/auth/me")]);
  assert.equal(calls.length, 2);
  api.setIdentity("tenant-one", "user-one");
  const first = api.request("/api/templates?language=en");
  const second = api.request("/api/templates?language=en");
  const otherQuery = api.request("/api/templates?language=hi");
  const otherHeaders = api.request("/api/templates?language=en", { headers: { "X-Test": "different" } });
  const otherTimeout = api.request("/api/templates?language=en", { timeoutMs: 15000 });
  const [left, right, different, conditional, timed] = await Promise.all([first, second, otherQuery, otherHeaders, otherTimeout]);
  assert.equal(calls.length, 6);
  assert.deepEqual(left, right);
  assert.equal(new Set([left.serial, different.serial, conditional.serial, timed.serial]).size, 4);
  left.templates[0].name = "edited locally";
  assert.equal(right.templates[0].name, "invoice");
  assert.equal((await api.request("/api/templates?language=en")).templates[0].name, "invoice");
  assert.equal(calls[2].options.headers.get("X-InterCon-Account"), "tenant-one:user-one");
  t.mock.timers.tick(61000);
  await api.request("/api/templates?language=en");
  await api.request("/api/templates?language=en", { fresh: true });
  api.setIdentity("tenant-two", "user-one");
  await api.request("/api/templates?language=en");
  api.setIdentity("tenant-two", "user-two");
  await api.request("/api/templates?language=en");
  assert.equal(calls.length, 10);
  assert.equal(calls.at(-1).options.headers.get("X-InterCon-Account"), "tenant-two:user-two");
});

test("mutations run individually, invalidate dependent cache and cancel stale reads", async () => {
  let writes = 0, reads = 0, release;
  const api = createPortalApi({ fetcher: async (path, options) => {
    if (options.method === "POST") return json({ writes: ++writes });
    if (path === "/api/billing" && ++reads === 1) {
      await new Promise(resolve => { release = resolve; });
    }
    return json({ billing: { writes } });
  } });
  api.setIdentity("tenant", "user");
  const stale = api.request("/api/billing");
  const rejected = assert.rejects(stale, { name: "AbortError" });
  await Promise.all([
    api.request("/api/billing/verify-payment", { method: "POST" }),
    api.request("/api/billing/verify-payment", { method: "POST" })
  ]);
  release();
  await rejected;
  assert.equal((await api.request("/api/billing")).billing.writes, 2);
  await api.request("/api/messages/send-template-bulk", { method: "POST" });
  assert.equal((await api.request("/api/billing")).billing.writes, 3);
  api.setIdentity();
  assert.equal((await api.request("/api/billing")).billing.writes, 3);
  assert.equal(reads, 4);
});

test("SDK and key metadata are scoped, credentials are never reused, and paginated snapshots stay fresh", async () => {
  let number = 0;
  const api = createPortalApi({ fetcher: async (path, options) => json({
    serial: ++number,
    ...(path.startsWith("/api/contacts") && { nextCursor: "another-page" }),
    ...(options.method === "POST" && { key: "ephemeral-secret" })
  }) });
  api.setIdentity("tenant", "user");
  const metadata = await api.request("/api/developer/api-keys");
  assert.deepEqual(await api.request("/api/developer/api-keys"), metadata);
  assert.equal((await api.request("/api/developer/api-keys", { method: "POST" })).key, "ephemeral-secret");
  assert.equal((await api.request("/api/developer/api-keys")).key, undefined);
  const page = await api.request("/api/contacts?limit=500");
  assert.notEqual((await api.request("/api/contacts?limit=500")).serial, page.serial);
  const sdk = await api.request("/api/meta/facebook-sdk-config");
  await api.request("/api/meta/embedded-signup/complete", { method: "POST" });
  assert.deepEqual(await api.request("/api/meta/facebook-sdk-config"), sdk);
});

test("honours both reset headers, shares cooldown across the exhausted bucket and probes only once", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const notices = [];
  let requests = 0, releaseProbe;
  const api = createPortalApi({ onLimited: error => notices.push(error), fetcher: async path => {
    requests++;
    if (requests === 1) return json({}, 429, {
      "Retry-After": new Date(Date.now() + 10000).toUTCString(),
      "X-InterCon-Rate-Bucket": "general",
      RateLimit: '"general"; r=0; t=12'
    });
    if (path === "/api/billing") await new Promise(resolve => { releaseProbe = resolve; });
    return json({ ok: true });
  } });
  api.setIdentity("tenant", "user");
  await assert.rejects(api.request("/api/templates"), { status: 429 });
  assert.ok(notices[0].retryAt >= Date.now() + 12000);
  await assert.rejects(api.request("/api/billing"), { status: 429 });
  assert.equal(requests, 1);
  await api.request("/api/inbox/unread");
  t.mock.timers.tick(13000);
  const probe = api.request("/api/billing");
  await assert.rejects(api.request("/api/contacts"), { status: 429 });
  assert.equal(requests, 3);
  releaseProbe();
  await probe;
  await api.request("/api/contacts");
  assert.equal(requests, 4);
});

test("only a safe GET retries a short 429 and mutation or cancellation never retries", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let attempts = 0;
  const api = createPortalApi({ fetcher: async () => {
    attempts++;
    return attempts === 2 ? json({ ok: true }) : json({}, 429, { "Retry-After": "1" });
  } });
  api.setIdentity("tenant", "user");
  const read = api.request("/api/templates");
  await yieldEventLoop();
  assert.equal(attempts, 1);
  t.mock.timers.tick(1600);
  assert.equal((await read).ok, true);
  await assert.rejects(api.request("/api/inbox/conversations/one/reply", { method: "POST" }), { status: 429 });
  t.mock.timers.tick(1600);
  assert.equal(attempts, 3);
  const controller = new AbortController();
  const aborted = api.request("/api/meta/phone/status", { signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });
  assert.equal(attempts, 4);
});

test("deadlines cancel the transport and account switches reject pending responses", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const api = createPortalApi({ timeoutMs: 10, fetcher: (_path, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  });
  api.setIdentity("tenant", "user");
  const timeout = assert.rejects(api.request("/api/templates"), /timed out/);
  t.mock.timers.tick(11);
  await timeout;
  const read = api.request("/api/templates");
  api.setIdentity("other-tenant", "user");
  await assert.rejects(read, { name: "AbortError" });
});
