const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const { createRequire } = require("node:module");
const env = require("../config/env");
const { runWorker, positiveInt, safeError, log } = require("../workers/runWorker");
const { createPm2Control } = require("./pm2WorkerControl");

function settings() {
  const minWorkers = positiveInt(process.env.MESSAGE_AUTOSCALE_MIN_WORKERS, 2);
  return {
    name: process.env.MESSAGE_WORKER_PM2_NAME || "intercon-worker",
    minWorkers,
    maxWorkers: Math.max(minWorkers, positiveInt(process.env.MESSAGE_AUTOSCALE_MAX_WORKERS, 50)),
    messagesPerWorker: positiveInt(process.env.MESSAGE_AUTOSCALE_MESSAGES_PER_WORKER, 100),
    workersPerActivePhone: positiveInt(process.env.MESSAGE_AUTOSCALE_WORKERS_PER_ACTIVE_PHONE, 1),
    intervalMs: positiveInt(process.env.MESSAGE_AUTOSCALE_INTERVAL_MS, 60000),
    idleMs: positiveInt(process.env.MESSAGE_AUTOSCALE_DOWN_IDLE_MS, 300000),
    operationMs: positiveInt(process.env.MESSAGE_AUTOSCALE_PM2_TIMEOUT_MS, 75000),
    verifyMs: 8000,
    killMs: 60000
  };
}

async function getQueueStats(messages) {
  const processing = { $eq: ["$status", "processing"] };
  const [stats] = await messages.aggregate([
    { $match: { $or: [
      { status: { $in: ["queued", "scheduled"] }, nextAttemptAt: { $lte: new Date() } },
      { status: "processing" }
    ] } },
    { $group: { _id: "$phoneNumberId",
      readyCount: { $sum: { $cond: [processing, 0, 1] } },
      processingCount: { $sum: { $cond: [processing, 1, 0] } }
    } },
    { $group: { _id: null, readyCount: { $sum: "$readyCount" }, processingCount: { $sum: "$processingCount" },
      activePhoneCount: { $sum: { $cond: [{ $and: [
        { $eq: [{ $type: "$_id" }, "string"] }, { $ne: ["$_id", ""] }
      ] }, 1, 0] } }
    } }
  ], { maxTimeMS: 5000 }).toArray();
  return stats || { readyCount: 0, processingCount: 0, activePhoneCount: 0 };
}

function workerSnapshot(rows, name) {
  const registered = rows.filter(row => row.name === name);
  const healthy = registered.filter(row => row.pm2_env?.status === "online" && row.pid > 0);
  const inactive = registered.filter(row => ["stopped", "errored"].includes(row.pm2_env?.status));
  return { registered, healthy, inactive, transitioning: registered.length - healthy.length - inactive.length,
    cluster: registered.every(row => row.pm2_env?.exec_mode === "cluster_mode") };
}

function createAutoscaler({ config, pm2, readStats, clock = Date.now, wait = sleep, report = log }) {
  let lastBusy = clock(), nextChangeAt = 0, pendingUntil = 0, inFlight;
  const inspect = async () => workerSnapshot(await pm2.list(), config.name);
  const summary = workers => ({
    healthy: workers.healthy.length, registered: workers.registered.length,
    inactive: workers.inactive.length, transitioning: workers.transitioning
  });
  const decision = (event, fields) => report(event, { worker: config.name, ...fields });

  async function change(args, desired, workers, isStopping) {
    const startedAt = clock();
    const timeout = Math.max(config.operationMs, config.killMs + 15000,
      ...workers.registered.map(row => (Number(row.pm2_env?.kill_timeout) || 0) + 15000));
    let commandError, actual;
    try {
      await pm2.operate(args, timeout);
    } catch (error) {
      commandError = error;
    }
    nextChangeAt = clock() + config.intervalMs;
    const verifyUntil = clock() + config.verifyMs;
    do {
      try { actual = await inspect(); } catch { actual = null; }
      if (actual?.healthy.length === desired && actual.transitioning === 0) break;
      if (isStopping() || clock() >= verifyUntil) break;
      await wait(500);
    } while (true);
    const reached = actual?.healthy.length === desired && actual.transitioning === 0;
    const timedOut = commandError?.killed || commandError?.code === "ETIMEDOUT";
    pendingUntil = reached ? 0 : Math.max(nextChangeAt, timedOut ? clock() + timeout : 0);
    decision(reached ? "autoscale.scaled" : "autoscale.target_pending", {
      operation: args[0], desired, actual: actual?.healthy.length ?? null,
      ...(actual && summary(actual)), durationMs: clock() - startedAt,
      ...(commandError && { command: timedOut ? "timeout" : "error",
        ...safeError(commandError) })
    });
  }

  async function evaluate(isStopping) {
    const workers = await inspect();
    let stats;
    try { stats = await readStats(); }
    catch (error) {
      lastBusy = clock();
      decision("autoscale.queue_unavailable", safeError(error));
    }
    if (isStopping()) return;

    const current = workers.healthy.length;
    const backlog = stats ? stats.readyCount + stats.processingCount : 0;
    if (backlog) lastBusy = clock();
    const desired = Math.min(config.maxWorkers, Math.max(config.minWorkers,
      Math.ceil(backlog / config.messagesPerWorker), (stats?.activePhoneCount || 0) * config.workersPerActivePhone));
    decision("autoscale.snapshot", { desired, ...summary(workers), ...(stats && {
      ready: stats.readyCount, processing: stats.processingCount, activePhones: stats.activePhoneCount
    }) });
    if (workers.transitioning || !workers.cluster || current === desired) return;
    if (clock() < pendingUntil || (current >= config.minWorkers && clock() < nextChangeAt)) return;
    if (current > desired && (!stats || backlog || clock() - lastBusy < config.idleMs)) return;

    if (current < desired) {
      if (!workers.registered.length) {
        // A deleted application has no PM2 entry to scale or restart.
        const count = config.minWorkers;
        return change(["start", path.resolve("src/workers/messageQueue.worker.js"), "--name", config.name,
          "-i", String(count), "--kill-timeout", String(config.killMs), "--wait-ready", "--listen-timeout", "30000"],
        count, workers, isStopping);
      }
      if (workers.inactive.length) {
        return change(["restart", String(workers.inactive[0].pm_id)], current + 1, workers, isStopping);
      }
      return change(["scale", config.name, String(desired)], desired, workers, isStopping);
    }

    // Check the queue immediately before asking PM2 to remove a worker.
    // The worker also drains any claim that races with the PM2 shutdown signal.
    const latest = await readStats();
    if (latest.readyCount || latest.processingCount) {
      lastBusy = clock();
      return;
    }
    if (isStopping()) return;
    const victim = workers.healthy.at(-1);
    return change(["delete", String(victim.pm_id)], current - 1, workers, isStopping);
  }

  return function tick(isStopping = () => false) {
    if (!inFlight) inFlight = evaluate(isStopping).finally(() => { inFlight = null; });
    return inFlight;
  };
}

if (require.main === module) {
  const config = settings();
  const pm2 = createPm2Control();
  // Use the driver already installed for Mongoose without loading application
  // models, encryption middleware, or running index checks from the autoscaler.
  const { MongoClient } = createRequire(require.resolve("mongoose"))("mongodb");
  let mongo, messages;
  const tick = createAutoscaler({ config, pm2, readStats: () => getQueueStats(messages) });
  void runWorker({
    name: "autoscaler", pollMs: config.intervalMs, errorDelayMs: config.intervalMs,
    start() {
      mongo = new MongoClient(env.mongoUri, { maxPoolSize: 2, minPoolSize: 0, maxIdleTimeMS: 30000, serverSelectionTimeoutMS: 10000 });
      messages = mongo.db().collection("messages");
      log("autoscale.started", { worker: config.name, min: config.minWorkers, max: config.maxWorkers, transport: pm2.transport });
    },
    async poll(isStopping) { await tick(isStopping); },
    resources: { mongo: () => mongo?.close() }
  });
}

module.exports = { createAutoscaler, workerSnapshot, settings, getQueueStats };
