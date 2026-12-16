const { setTimeout: sleep } = require("node:timers/promises");
const { writeSync } = require("node:fs");

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function safeError(error) {
  const safe = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,60}$/.test(value) ? value : undefined;
  return { errorName: safe(error?.name), errorCode: safe(error?.code) };
}

function logLine(event, fields) {
  return JSON.stringify({ timestamp: new Date().toISOString(), event, pid: process.pid, ...fields }) + "\n";
}

function log(event, fields = {}) {
  process.stdout.write(logLine(event, fields));
}

async function runWorker({ name, start, poll, resources, pollMs, errorDelayMs = Math.max(pollMs, 1000) }) {
  const pause = new AbortController();
  const pm2Ms = positiveInt(process.env.kill_timeout || process.env.PM2_KILL_TIMEOUT, 60000);
  const shutdownMs = Math.min(positiveInt(process.env.WORKER_SHUTDOWN_TIMEOUT_MS, 50000),
    pm2Ms - Math.ceil(Math.min(1000, pm2Ms / 5)));
  let state = "starting", activeJobs = 0, stoppedAt, deadline;
  const isStopping = () => pause.signal.aborted;
  const diagnostics = () => ({
    worker: name, state, activeJobs,
    ...(stoppedAt && { durationMs: Math.round(performance.now() - stoppedAt) }),
    activeResources: process.getActiveResourcesInfo?.() || []
  });

  function stop(signal) {
    if (isStopping()) return;
    stoppedAt = performance.now();
    log("worker.shutdown_requested", { signal, deadlineMs: shutdownMs, ...diagnostics() });
    pause.abort();
    log("worker.polling_stopped", { worker: name, activeJobs });
    deadline = setTimeout(() => {
      try { writeSync(2, logLine("worker.shutdown_deadline_exceeded", diagnostics())); } catch { /* The supervisor may have closed stderr. */ }
      // Queue ownership is left intact. Recovery decides what can be retried.
      process.exit(1);
    }, shutdownMs);
  }

  const onInt = () => stop("SIGINT");
  const onTerm = () => stop("SIGTERM");
  const onMessage = message => { if (message === "shutdown") stop("PM2_SHUTDOWN"); };
  const onDisconnect = () => stop("IPC_DISCONNECTED");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  if (process.send) {
    process.on("message", onMessage);
    process.on("disconnect", onDisconnect);
  }

  try {
    await start(pause.signal);
    if (!isStopping()) {
      log("worker.ready", { worker: name, rssBytes: process.memoryUsage.rss() });
      if (process.connected) process.send("ready", () => {});
    }
    while (!isStopping()) {
      let delayMs = 0;
      state = "polling";
      activeJobs = 1;
      try {
        if (!await poll(isStopping)) delayMs = pollMs;
      } catch (error) {
        log("worker.poll_failed", { worker: name, ...safeError(error) });
        delayMs = errorDelayMs;
      } finally {
        activeJobs = 0;
      }
      state = "idle";
      if (delayMs && !isStopping()) await sleep(delayMs, undefined, { signal: pause.signal }).catch(error => {
        if (error.name !== "AbortError") throw error;
      });
    }
  } catch (error) {
    if (!isStopping()) {
      log("worker.run_failed", { worker: name, ...safeError(error) });
      process.exitCode = 1;
      stop("RUN_FAILED");
    }
  } finally {
    state = "closing";
    await Promise.all(Object.entries(resources).map(async ([resource, close]) => {
      try {
        await close();
        log("worker.resource_closed", { worker: name, resource });
      } catch (error) {
        process.exitCode = 1;
        log("worker.resource_close_failed", { worker: name, resource, ...safeError(error) });
      }
    }));
    state = "closed";
    // PM2 cluster logging can buffer writes. Give the completion record and
    // earlier cleanup diagnostics a chance to flush before closing IPC.
    await new Promise(resolve => {
      const fallback = setTimeout(resolve, 200);
      const flushed = () => { clearTimeout(fallback); resolve(); };
      process.stdout.write(logLine("worker.shutdown_complete", diagnostics()), "utf8", flushed);
    });
    process.removeListener("disconnect", onDisconnect);
    // PM2's cluster channel must be released after the job and connection drains.
    if (process.connected) process.disconnect();
    // Leave the deadline armed without holding the event loop open. A leaked
    // handle still triggers diagnostics and a nonzero bounded exit.
    deadline?.unref();
    process.once("beforeExit", () => {
      clearTimeout(deadline);
      process.removeListener("SIGINT", onInt);
      process.removeListener("SIGTERM", onTerm);
      process.removeListener("message", onMessage);
    });
  }
}

module.exports = { runWorker, positiveInt, safeError, log };
