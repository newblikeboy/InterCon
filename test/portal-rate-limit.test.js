const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const request = require("supertest");
const cookieParser = require("cookie-parser");

Object.assign(process.env, {
  NODE_ENV: "test", REDIS_URL: "", MONGODB_URI: "", TRUST_PROXY: "loopback",
  CLIENT_ORIGIN: "http://127.0.0.1:5000", AUTH_COOKIE_NAME: "portal_test_session",
  JWT_SECRET: "intercon-local-rate-test-key-do-not-use-outside-tests", RATE_LIMIT_MAX: "2",
  RATE_LIMIT_WINDOW_MS: "900000", INBOX_READ_RATE_LIMIT_MAX: "1", AUTH_LOGIN_RATE_LIMIT_MAX: "1"
});
const app = require("../src/app");
const security = require("../src/middleware/security");
const { signAuthToken } = require("../src/services/authToken.service");
const metrics = require("../src/services/metrics.service");
const sessionCache = require("../src/services/sessionCache.service");

function token(user, tenant) {
  return "portal_test_session=" + signAuthToken({ _id: user, tenantId: tenant });
}

test("a trusted last hop sets effective IP, with separate general and inbox buckets", async () => {
  const api = request(app);
  await api.get("/api/templates").set("X-Forwarded-For", "198.51.100.41, 203.0.113.41").expect(401);
  await api.get("/api/templates").set("X-Forwarded-For", "198.51.100.42, 203.0.113.41").expect(401);
  const rejected = await api.get("/api/templates/opaque-record?secret=private")
    .set("X-Forwarded-For", "198.51.100.43, 203.0.113.41")
    .set("X-Request-Id", "local-quota-test").expect(429);
  assert.equal(rejected.headers["x-intercon-rate-bucket"], "general");
  assert.equal(rejected.headers["x-request-id"], "local-quota-test");
  assert.match(rejected.headers["ratelimit-policy"], /q=2; w=900/);
  assert.match(rejected.headers.ratelimit, /r=0/);
  assert.ok(Number(rejected.headers["retry-after"]) > 0);
  assert.equal(metrics.snapshot().counters["http.rate_limited.general"], 1);
  await api.get("/api/templates").set("X-Forwarded-For", "203.0.113.42").expect(401);
  await api.get("/api/INBOX/unread").set("X-Forwarded-For", "203.0.113.41").expect(401);
  await api.get("/api/inbox/unread").set("X-Forwarded-For", "203.0.113.41").expect(429)
    .expect("X-InterCon-Rate-Bucket", "inbox-read");
});

test("a signed account shares quota across networks, while other users and tenants on the same IP are independent", async () => {
  const api = request(app);
  const subject = token("user-one", "tenant-one");
  const separateUser = token("user-two", "tenant-one");
  const separateTenant = token("user-one", "tenant-two");
  await api.get("/api/does-not-exist").set("Cookie", subject).set("X-Forwarded-For", "203.0.113.50").expect(404);
  await api.get("/api/does-not-exist").set("Cookie", subject).set("X-Forwarded-For", "203.0.113.51").expect(404);
  await api.get("/api/auth/me").set("Cookie", subject).set("X-Forwarded-For", "203.0.113.52").expect(429);
  await api.get("/api/does-not-exist").set("Cookie", separateUser).set("X-Forwarded-For", "203.0.113.50").expect(404);
  await api.get("/api/does-not-exist").set("Cookie", separateTenant).set("X-Forwarded-For", "203.0.113.50").expect(404);
  await api.get("/api/templates").set("Cookie", "portal_test_session=bad").set("X-Forwarded-For", "203.0.113.50").expect(401);
});

test("IPv6 address rotation within a subnet shares an anonymous bucket", async () => {
  const api = request(app);
  await api.get("/api/templates").set("X-Forwarded-For", "2001:db8:100:11::1").expect(401);
  await api.get("/api/templates").set("X-Forwarded-For", "2001:db8:100:12::2").expect(401);
  await api.get("/api/templates").set("X-Forwarded-For", "2001:db8:100:13::3").expect(429);
});

test("credential entry remains IP-limited even with a signed cookie and query string", async () => {
  const api = request(app);
  const login = cookie => api.post("/api/AUTH/LOGIN?client=test")
    .set("Origin", process.env.CLIENT_ORIGIN).set("Cookie", cookie)
    .set("X-Forwarded-For", "203.0.113.61").send({});
  await login(token("one", "test")).expect(400);
  await login(token("two", "test")).expect(429).expect("X-InterCon-Rate-Bucket", "auth-login");
});

test("a stale browser account header cannot use the new account's valid cookie", async t => {
  const user = { _id: "user-new", tenantId: "tenant-new", status: "active", sessionVersion: 0 };
  t.mock.method(sessionCache, "getUser", async () => user);
  await request(app).post("/api/billing/select-plan")
    .set("Origin", process.env.CLIENT_ORIGIN)
    .set("Cookie", token(user._id, user.tenantId))
    .set("X-InterCon-Account", "tenant-old:user-old").send({ plan: "monthly" })
    .expect(401).expect("X-InterCon-Session-Invalid", "1");
});

test("concurrency leases do not share a client-supplied request ID", async () => {
  const route = express();
  route.use((req, _res, next) => { req.id = "same-client-request"; next(); });
  const entered = [];
  route.post("/", require("../src/middleware/concurrencyLimit")({ namespace: "test", max: 2, ttlMs: 1000 }),
    (_req, res) => entered.push(res));
  route.use(require("../src/middleware/errorHandler"));
  const api = request(route);
  const first = api.post("/").expect(200).then(response => response);
  const second = api.post("/").expect(200).then(response => response);
  try {
    const deadline = Date.now() + 800;
    while (entered.length !== 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(entered.length, 2);
    await api.post("/").expect(429).expect("X-InterCon-Rate-Bucket", "concurrency-test");
  } finally {
    for (const res of entered) res.sendStatus(200);
    await Promise.all([first, second]);
  }
});

test("separate limiter instances use the same Redis quota and keep namespaces independent", {
  skip: !process.env.REDIS_TEST_URL && "requires a disposable loopback Redis instance"
}, async () => {
  const address = new URL(process.env.REDIS_TEST_URL);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(address.hostname));
  require("../src/config/env").redisUrl = address.toString();
  const redis = require("../src/config/redis");
  await redis.connectRedis();
  const makeApp = () => {
    const app = express();
    app.use(cookieParser());
    security(app);
    app.use("/api", (_req, res) => res.sendStatus(200));
    return app.listen(0, "127.0.0.1");
  };
  const servers = [makeApp(), makeApp()];
  await Promise.all(servers.map(server => once(server, "listening")));
  try {
    const cookie = token(randomUUID(), randomUUID());
    await request(servers[0]).get("/api/templates").set("Cookie", cookie).expect(200);
    await request(servers[1]).get("/api/templates").set("Cookie", cookie).expect(200);
    await request(servers[0]).get("/api/templates").set("Cookie", cookie).expect(429);
    await request(servers[1]).get("/api/inbox/unread").set("Cookie", cookie).expect(200);
    await request(servers[0]).get("/api/inbox/unread").set("Cookie", cookie).expect(429);
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    await redis.closeRedis();
  }
});
