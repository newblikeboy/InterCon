const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createServer } = require("node:net");
const { setTimeout: sleep } = require("node:timers/promises");
const test = require("node:test");
const { createAutoscaler, workerSnapshot } = require("../src/scripts/scaleMessageWorkers");

function childWorker(t, source, extraEnv = {}) {
  const child = spawn(process.execPath, ["-e", source], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, NODE_ENV: "test", MONGODB_URI: "", REDIS_URL: "",
      WORKER_SHUTDOWN_TIMEOUT_MS: "2500", ...extraEnv }
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const exit = once(child, "exit");
  return {
    child, exit,
    output: () => output,
    async waitFor(marker) {
      const deadline = Date.now() + 5000;
      while (!output.includes(marker) && child.exitCode === null && Date.now() < deadline) await sleep(10);
      assert.ok(output.includes(marker), output);
    }
  };
}

const workerFixture = `
  const { runWorker } = require("./src/workers/runWorker");
  let release;
  process.on("message", value => {
    if (value === "SIGTERM" || value === "SIGINT") process.emit(value);
    if (value === "release") release?.();
  });
  void runWorker({
    name: "fixture", pollMs: 60000, start: async () => {},
    async poll() {
      console.log("fixture_poll");
      if (process.env.TEST_WORKER_BUSY) {
        await new Promise(resolve => { release = resolve; });
        console.log("fixture_job_complete");
      }
      return false;
    },
    resources: {
      mongo: async () => { console.log("fixture_mongo_cleanup"); },
      redis: async () => { console.log("fixture_redis_cleanup"); }
    }
  });
`;

test("idle worker interrupts its minute sleep and exits naturally", async t => {
  const worker = childWorker(t, workerFixture);
  await worker.waitFor("fixture_poll");
  const start = performance.now();
  worker.child.send("SIGINT");
  assert.deepEqual(await worker.exit, [0, null]);
  assert.ok(performance.now() - start < 1000);
  assert.match(worker.output(), /worker.shutdown_complete/);
  assert.match(worker.output(), /"activeJobs":0/);
});

test("busy worker finishes the current operation before cleanup and repeated signals stay idempotent", async t => {
  const worker = childWorker(t, workerFixture, { TEST_WORKER_BUSY: "1" });
  await worker.waitFor("fixture_poll");
  worker.child.send("SIGTERM");
  worker.child.send("shutdown");
  await worker.waitFor("worker.polling_stopped");
  assert.equal(worker.output().includes("fixture_mongo_cleanup"), false);
  worker.child.send("release");
  assert.deepEqual(await worker.exit, [0, null]);
  const output = worker.output();
  assert.match(output, /"activeJobs":1/);
  assert.ok(output.indexOf("fixture_job_complete") < output.indexOf("fixture_mongo_cleanup"));
  for (const marker of ["fixture_poll", "fixture_mongo_cleanup", "fixture_redis_cleanup", "worker.shutdown_requested"]) {
    assert.equal(output.split(marker).length, 2, output);
  }
});

test("stalled operation is given the shutdown window then exits nonzero with resource diagnostics", async t => {
  const worker = childWorker(t, workerFixture, { TEST_WORKER_BUSY: "1", WORKER_SHUTDOWN_TIMEOUT_MS: "200" });
  await worker.waitFor("fixture_poll");
  worker.child.send("shutdown");
  assert.deepEqual(await worker.exit, [1, null]);
  assert.match(worker.output(), /worker.shutdown_deadline_exceeded.*"activeJobs":1.*"activeResources"/);
  assert.equal(worker.output().includes("fixture_mongo_cleanup"), false);
});

test("Redis startup failure cancels a real node-redis reconnect loop on shutdown", async t => {
  const server = createServer(socket => socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const source = `
    const { runWorker } = require("./src/workers/runWorker");
    const { getRedisClient, connectRedis, closeRedis } = require("./src/config/redis");
    getRedisClient().on("reconnecting", () => console.log("fixture_reconnecting"));
    void runWorker({ name: "redis-fixture", start: signal => connectRedis({ signal }),
      poll: () => { throw new Error("must not poll"); }, pollMs: 1000, resources: { redis: closeRedis } });
  `;
  const worker = childWorker(t, source, { REDIS_URL: `redis://127.0.0.1:${server.address().port}` });
  await worker.waitFor("fixture_reconnecting");
  worker.child.send("shutdown");
  assert.deepEqual(await worker.exit, [0, null]);
  assert.match(worker.output(), /worker.resource_closed.*"resource":"redis"/);
  assert.doesNotMatch(worker.output(), /worker.poll_failed/);
});

const row = (id, status = "online", killTimeout = 60000) => ({
  pm_id: id, name: "intercon-test", pid: status === "online" ? 1000 + id : 0,
  pm2_env: { exec_mode: "cluster_mode", status, kill_timeout: killTimeout }
});
const idle = { readyCount: 0, processingCount: 0, activePhoneCount: 0 };

function autoscalerFixture(initial) {
  let now = 1, rows = initial, stats = idle;
  const operations = [], logs = [];
  const pm2 = {
    list: async () => rows,
    operate: async (args, timeout) => {
      operations.push({ args, timeout });
      if (args[0] === "scale" || args[0] === "start") rows = [row(1), ...(args.at(-1) === "2" ? [row(2)] : [])];
      if (args[0] === "delete") rows = rows.filter(worker => worker.pm_id !== Number(args[1]));
      if (args[0] === "restart") rows = rows.map(worker => worker.pm_id === Number(args[1]) ? row(worker.pm_id) : worker);
    }
  };
  const tick = createAutoscaler({
    config: { name: "intercon-test", minWorkers: 1, maxWorkers: 2, intervalMs: 500,
      idleMs: 1000, messagesPerWorker: 100, workersPerActivePhone: 1, operationMs: 30000, verifyMs: 1000, killMs: 60000 },
    pm2, readStats: async () => {
      if (stats instanceof Error) throw stats;
      return stats;
    },
    clock: () => now, wait: async delay => { now += delay; },
    report: (event, fields) => logs.push({ event, ...fields })
  });
  return { tick, operations, pm2, logs, setStats: value => { stats = value; },
    setRows: value => { rows = value; }, advance: time => { now += time; } };
}

test("loads only healthy PM2 processes as available capacity", () => {
  const workers = workerSnapshot([row(1), row(2, "stopping"), row(3, "launching"), row(4, "errored"), row(5, "stopped")], "intercon-test");
  assert.equal(workers.healthy.length, 1);
  assert.equal(workers.inactive.length, 2);
  assert.equal(workers.transitioning, 2);
});

test("two-worker burst scales up then scales down only after idle and never while processing", async () => {
  const f = autoscalerFixture([row(1)]);
  f.setStats({ ...idle, readyCount: 200 });
  await f.tick();
  assert.deepEqual(f.operations[0].args, ["scale", "intercon-test", "2"]);
  assert.ok(f.operations[0].timeout > 60000);
  f.advance(1000);
  f.setStats({ ...idle, processingCount: 1 });
  await f.tick();
  f.setStats(idle);
  await f.tick();
  assert.equal(f.operations.length, 1);
  f.advance(1000);
  await f.tick();
  assert.deepEqual(f.operations[1].args, ["delete", "2"]);
});

test("zero healthy workers are recovered immediately when the queue is small or unavailable", async () => {
  const f = autoscalerFixture([row(1, "errored")]);
  f.setStats(new Error("local database temporarily unreachable"));
  await f.tick();
  assert.deepEqual(f.operations[0].args, ["restart", "1"]);
  f.setRows([]);
  f.setStats({ ...idle, readyCount: 1 });
  await f.tick();
  assert.equal(f.operations[1].args[0], "start");
  assert.equal(f.operations[1].args[f.operations[1].args.indexOf("-i") + 1], "1");
});

test("concurrent calls share a single operation and a timed-out CLI is reconciled from PM2", async () => {
  const f = autoscalerFixture([row(1), row(2)]);
  f.advance(2000);
  let settle;
  f.pm2.operate = async () => {
    await new Promise(resolve => { settle = resolve; });
    f.setRows([row(1)]);
    throw Object.assign(new Error("Timed out"), { killed: true });
  };
  const first = f.tick();
  const parallel = f.tick();
  assert.equal(first, parallel);
  while (!settle) await sleep(1);
  settle();
  await first;
  const result = f.logs.at(-1);
  assert.equal(result.event, "autoscale.scaled");
  assert.equal(result.command, "timeout");
  assert.equal(result.actual, 1);
});

test("temporary PM2 command failures are logged and a later tick can reconcile", async () => {
  const f = autoscalerFixture([row(1), row(2)]);
  const operate = f.pm2.operate;
  f.pm2.operate = async () => { throw new Error("temporary command failure"); };
  f.advance(2000);
  await f.tick();
  assert.equal(f.logs.at(-1).event, "autoscale.target_pending");
  f.pm2.operate = operate;
  await f.tick();
  assert.equal(f.logs.at(-1).event, "autoscale.scaled");
});
