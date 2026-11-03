const test = require("node:test");
const request = require("supertest");
Object.assign(process.env, { NODE_ENV: "test", REDIS_URL: "", CLIENT_ORIGIN: "http://localhost:5000", AUTH_LOGIN_RATE_LIMIT_MAX: "2" });
const app = require("../src/app");
test("pathology login shares an IP limit across attempted user IDs without needing MongoDB", async () => {
  // Invalid IDs never query MongoDB, but still do password work and consume the IP bucket.
  for (const userId of ["!first", "!second"]) await request(app).post("/api/v1/pathology/login").send({ userId, password: "invalid" }).expect(401);
  await request(app).post("/api/v1/pathology/login").send({ userId: "!third", password: "invalid" }).expect(429);
});
