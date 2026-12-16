// Offline benchmark. Requires a disposable PM2 installation and an archived baseline.
const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify } = require("node:util");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const exec = promisify(execFile);
const cwd = process.cwd();
const baseline = path.resolve(process.argv[2] || "");
const cli = path.resolve(process.argv[3] || "");
const name = "intercon-drain-fixture";
const pm2Home = fs.mkdtempSync(path.join(os.tmpdir(), "intercon-pm2-smoke-"));
assert.notEqual(baseline, cwd, "Supply a separate baseline checkout");
assert.ok(fs.existsSync(path.join(baseline, "src/workers/messageQueue.worker.js")));
assert.ok(fs.statSync(cli).isFile(), "Supply the test PM2 JavaScript executable");

const settings = {
  NODE_ENV: "test", REDIS_URL: "", FB_APP_ID: "", FB_APP_SECRET: "", META_APP_SECRET: "",
  JWT_SECRET: "fixture-jwt-key-only-for-local-worker-tests",
  DATA_ENCRYPTION_KEY: "fixture-data-key-only-for-local-worker-tests",
  PM2_HOME: pm2Home, PM2_KILL_USE_MESSAGE: "true", INTERCON_TEST_PM2: cli,
  MESSAGE_AUTOSCALE_PM2_CLI: cli, MESSAGE_WORKER_PM2_NAME: name, MESSAGE_AUTOSCALE_MIN_WORKERS: "1",
  MESSAGE_AUTOSCALE_MAX_WORKERS: "2", MESSAGE_AUTOSCALE_INTERVAL_MS: "1000", MESSAGE_AUTOSCALE_DOWN_IDLE_MS: "1",
  MESSAGE_WORKER_POLL_MS: "1000", MESSAGE_AUTOSCALE_PM2_TIMEOUT_MS: "75000"
};
Object.assign(process.env, settings);
const installed = createRequire(cli);
const endpoint = installed("../paths.js")().DAEMON_RPC_PORT;
if (process.platform === "win32") assert.match(endpoint, /intercon-fixture-rpc/, "Use an isolated Windows fixture pipe");

function pingPipe() {
  return new Promise(resolve => {
    const socket = net.createConnection(endpoint);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}

function redisFixture() {
  const sockets = new Set();
  const state = { stallQuit: false };
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {}); // The stalled fixture may be killed mid-connection.
    let input = "";
    socket.on("data", data => {
      input += data.toString();
      for (;;) {
        const lines = input.split("\r\n");
        const count = Number(lines[0].slice(1));
        if (!count || lines.length < 2 * count + 2) return;
        const command = lines[2].toUpperCase();
        input = lines.slice(count * 2 + 1).join("\r\n");
        if (command !== "QUIT" || !state.stallQuit) socket.write("+OK\r\n");
      }
    });
  });
  return { state, server, async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  } };
}

const probe = `
  const childProcess = require("node:child_process");
  const original = childProcess.execFile;
  const custom = require("node:util").promisify.custom;
  childProcess.execFile = (file, args, options, cb) => original(file, args, options, cb);
  childProcess.execFile[custom] = (file, args, options) => {
    if (file === "pm2") {
      process.send({ cliSpawn: 1 });
      return original[custom](process.execPath, [process.env.INTERCON_TEST_PM2, ...args], options);
    }
    return original[custom](file, args, options);
  };
  global.fetch = async () => { throw new Error("Offline worker benchmark"); };
  process.on("message", value => {
    if (value === "sample") process.send({ rss: process.memoryUsage.rss(), resources: process.getActiveResourcesInfo() });
    if (value === "stop") process.emit("SIGINT");
  });
  // The sampler itself must not keep a baseline worker alive.
  process.channel.unref();
  require("node:module")._load(require("node:path").resolve(process.argv[1]), null, true);
`;

async function until(condition, milliseconds = 30000) {
  const finish = performance.now() + milliseconds;
  while (performance.now() < finish) {
    const result = await condition();
    if (result) return result;
    await delay(100);
  }
  throw new Error("Fixture did not reach the expected state");
}

async function probeProcess(directory, script, ready, environment, deadlineMs = 5000) {
  const child = spawn(process.execPath, ["-e", probe, script], {
    cwd: directory, env: { ...process.env, ...environment }, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true
  });
  let output = "", cliSpawns = 0;
  child.stdout.on("data", buffer => { output += buffer; });
  child.stderr.on("data", buffer => { output += buffer; });
  child.on("message", message => { cliSpawns += message.cliSpawn || 0; });
  const exited = once(child, "exit");
  const sample = () => new Promise((resolve, reject) => {
      const receive = message => {
        if (!message.rss) return;
        clearTimeout(timeout);
        child.removeListener("message", receive);
        resolve(message);
      };
      const timeout = setTimeout(() => {
        child.removeListener("message", receive);
        reject(new Error("Worker RSS probe timed out"));
      }, 3000);
      child.on("message", receive);
      child.send("sample");
  });
  try {
    await until(() => {
      if (child.exitCode !== null) throw new Error(output);
      return ready.test(output);
    });
    await delay(script.startsWith("src/scripts") ? 2400 : 150);
    const snapshot = await sample();
    const startedAt = performance.now();
    child.send("stop");
    const result = await Promise.race([exited, delay(deadlineMs).then(() => null)]);
    const stuck = result ? null : await sample();
    return { rssMiB: Math.round(snapshot.rss / 1048576 * 10) / 10, cliSpawns, exit: result,
      shutdownMs: result ? Math.round(performance.now() - startedAt) : null,
      ...(stuck && { observationMs: deadlineMs, activeResources: stuck.resources }) };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

async function run() {
  assert.equal(await pingPipe(), false, "The fixture PM2 endpoint must be unused");
  const database = await MongoMemoryReplSet.create({ replSet: { count: 1, ip: "127.0.0.1" } });
  process.env.MONGODB_URI = database.getUri("worker_fixture");
  const redis = redisFixture();
  redis.server.listen(0, "127.0.0.1");
  await once(redis.server, "listening");
  const redisEnv = { REDIS_URL: `redis://127.0.0.1:${redis.server.address().port}` };
  let daemonStarted = false;
  const pm = async (...args) => (await exec(process.execPath, [cli, ...args], { timeout: 90000, windowsHide: true })).stdout;
  try {
    const results = {};
    for (const [label, directory] of [["before", baseline], ["after", cwd]]) {
      results[label] = await probeProcess(directory, "src/workers/messageQueue.worker.js", /started\. Poll|worker.ready/, redisEnv);
    }
    redis.state.stallQuit = true;
    for (const [label, directory] of [["before", baseline], ["after", cwd]]) {
      results[label].stalledRedisQuit = await probeProcess(directory, "src/workers/messageQueue.worker.js",
        /started\. Poll|worker.ready/, redisEnv, 2200);
    }
    redis.state.stallQuit = false;

    daemonStarted = true;
    await pm("start", "src/workers/messageQueue.worker.js", "--name", name, "-i", "1", "--wait-ready",
      "--listen-timeout", "30000", "--kill-timeout", "60000");
    const { createPm2Control } = require("../src/scripts/pm2WorkerControl");
    const { createAutoscaler, settings: autoSettings, workerSnapshot } = require("../src/scripts/scaleMessageWorkers");
    const control = createPm2Control();
    const online = async () => workerSnapshot(await control.list(), name).healthy.length;
    await until(async () => await online() === 1);
    for (const [label, directory] of [["before", baseline], ["after", cwd]]) {
      results[label].autoscaler = await probeProcess(directory, "src/scripts/scaleMessageWorkers.js",
        /started for|worker.ready/, {});
    }

    let clock = 1, demand = true;
    const actions = [];
    const tick = createAutoscaler({ config: autoSettings(), pm2: control, clock: () => clock,
      readStats: async () => ({ readyCount: demand ? 200 : 0, processingCount: 0, activePhoneCount: demand ? 2 : 0 }),
      wait: async ms => { await delay(ms); clock += ms; },
      report: (event, fields) => { if (event !== "autoscale.snapshot") actions.push({ event, ...fields }); }
    });
    const clusterCycles = [];
    const rss = async () => (await control.list()).filter(row => row.name === name && row.pm2_env.status === "online")
      .map(row => Math.round(row.monit.memory / 1048576 * 10) / 10);
    for (let pass = 0; pass < 3; pass++) {
      demand = true;
      clock += 5000;
      await tick();
      assert.equal(await online(), 2);
      const twoWorkerRssMiB = await rss();
      clock += 5000;
      demand = false;
      const started = performance.now();
      await tick();
      assert.equal(await online(), 1);
      clusterCycles.push({ twoWorkerRssMiB, oneWorkerRssMiB: await rss(), scaleDownMs: Math.round(performance.now() - started) });
    }
    await pm("delete", name);
    clock += 5000;
    await tick();
    assert.equal(await online(), 1);
    assert.ok(actions.every(entry => entry.event === "autoscale.scaled"), JSON.stringify(actions));
    const workerLogs = fs.readdirSync(path.join(pm2Home, "logs")).filter(file => file.includes(name))
      .map(file => fs.readFileSync(path.join(pm2Home, "logs", file), "utf8")).join("\n");
    const daemonLog = fs.readFileSync(path.join(pm2Home, "pm2.log"), "utf8");
    const cleanShutdowns = workerLogs.split("\n").flatMap(line => {
      try {
        const entry = JSON.parse(line);
        return entry.event === "worker.shutdown_complete" ? [entry.durationMs] : [];
      } catch { return []; }
    });
    assert.ok(cleanShutdowns.length >= 3);
    assert.doesNotMatch(daemonLog, /sending SIGKILL|still alive after/);
    console.log(JSON.stringify({ ...results, cluster: { pm2Version: installed("../package.json").version,
      transport: control.transport, clusterCycles, cleanShutdowns, zeroRecovered: true } }, null, 2));
  } finally {
    if (daemonStarted) await pm("kill").catch(() => {});
    await redis.close();
    await database.stop();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
