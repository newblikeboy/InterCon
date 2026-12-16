# InterCon worker reliability and production rollout

This release changes the outbound message workers, webhook and billing workers, and the message autoscaler. The live PM2 daemon, Atlas cluster, and customer data were outside the local test environment.

## Confirmed findings

- The autoscaler timed out its CLI command at 30 seconds. The PM2 daemon could continue trying to stop the worker for 60 seconds, as recorded in the production logs. The old autoscaler also skipped final worker-count verification. This explains how scale-down could succeed while the autoscaler reported failure.
- The old worker signal handlers set a flag, leaving idle and error-backoff sleeps to run their full duration. The webhook loop could enter automation after shutdown started. Connection cleanup had no application deadline. The old autoscaler also applied the idle hold before checking its worker count, delaying recovery from zero.
- The installed Redis 5 driver can keep reconnecting after the old initial connection timeout. The old shutdown used QUIT and waited for a reply. A local TCP fixture reproduced a live worker waiting on QUIT with a TCP resource still active. Production logs identify a forced exit and its timing. They do not establish which resource held the production worker open.
- Outbound recovery used a message's historical lastAttemptAt as evidence about its current claim. An expired claim could also resume after another worker acquired it. The new worker fences writes with a unique claim owner and records a dispatch marker before calling WhatsApp. A fresh claim clears that marker while retaining message history. Recovery retries an expired pre-dispatch claim and marks a possibly dispatched job uncertain. For legacy in-flight rows, recovery remains conservative.

## Implementation

- Workers handle SIGINT, SIGTERM and PM2 IPC shutdown. An interruptible timer stops polling immediately. The current operation can finish before MongoDB and Redis close. A signal during startup can cancel Redis reconnect attempts. Shutdown logs include the worker state, active poll or job count, cleanup results, duration and active resource types. The runner flushes its final log before disconnecting IPC. The normal path exits naturally. A stuck process exits nonzero at the application deadline, leaving recovery evidence intact.
- The default application deadline is 50 seconds under a 60-second PM2 termination window. Shorter supervisor windows are honored when exposed in the process environment. Verify the effective PM2 timeout in production. A MongoDB claim already in flight can finish and is treated as active work.
- Redis shutdown destroys the local Redis 5 socket after workers have drained their own operations. It removes reconnection state without waiting for a Redis QUIT response. The connector shares startup work and respects reconnects already owned by the driver. Its error output is rate-limited.
- In-flight HTTP work keeps the existing request timeouts and retry rules during drain. A WhatsApp POST uses the existing single-attempt HTTP path. If the worker reaches its shutdown deadline before it can persist the outcome, recovery leaves a delivery that may have reached the provider for review. Existing provider message IDs and trial reservation tokens still protect billing bookkeeping.
- The autoscaler counts online workers with a live PID separately from stopped, errored and transitional records. It restores the minimum before applying idle scale-down rules. It checks ready and processing work again before removing one worker. The removed worker can drain a claim that races the check. One scale operation can run at a time, and the result is checked against PM2 even if the CLI times out.
- The autoscaler uses the installed PM2 local RPC modules for status reads when available, with a CLI fallback. Changes use the installed CLI with at least a 75-second timeout, or the observed per-app kill timeout plus a margin. Status verification uses the current healthy count. Startup logs identify the active transport.
- The autoscaler uses the existing MongoDB driver without loading Mongoose application models or running index startup checks. Its pool is capped at two connections. Message and webhook workers use a five-connection pool with zero idle minimum. Billing uses a four-connection pool and skips unused Redis startup. API pool defaults are unchanged. Expired WABA status cache entries are pruned on use without introducing a timer.

## Local measurements

Windows Node 22.17.1, PM2 7.1.4, disposable MongoDB replica set, and a local TCP fixture using the installed Redis driver. Before was archived InterCon commit abfceab. Below is one matched run. These figures do not measure production RSS.

| Metric | Before | After |
| --- | ---: | ---: |
| Idle message-worker shutdown, 1-second poll | 828 ms | 28 ms |
| Worker shutdown with unanswered Redis QUIT | Still alive at 2.2 s, TCP handle open | 27 ms |
| Message-worker idle RSS | 96.9 MiB | 96.5 MiB |
| Autoscaler idle RSS | 77.8 MiB | 57.0 MiB |
| PM2 CLI processes for status reads in the sample | 2 | 0 |
| Autoscaler shutdown | 713 ms | 141 ms |

Real PM2 cluster mode completed three scale-ups, three scale-downs and recovery from zero registered workers. Workers reported 27–30 ms to drain at idle. The three PM2 scale-down commands took 1.63–1.69 s, including CLI and status verification. PM2 emitted no forced-kill message in that fixture. The observed reduction in combined worker RSS was about 89–90 MiB per two-to-one cycle. The Windows test changed the PM2 fixture's pipe names for isolation and used PM2's IPC shutdown message. SIGINT and SIGTERM handling was tested separately. Production Atlas latency, Linux supervisor behavior at load, and the live provider path remain operational checks.

## Verification

`npm test` ran 214 tests with 213 passes, zero failures, and one skip. The skipped pre-existing test requires a disposable full Redis instance to verify shared limiter quotas. Worker reconnect and shutdown exercised the installed Redis 5 client against a local TCP fixture. `npm run check` passed for 152 JavaScript files.

- Lifecycle fixtures covered idle shutdown, busy drain, repeated signals, the nonzero deadline path, and Redis reconnection.
- Disposable MongoDB tests covered shutdown during stale-claim recovery, expired claims from both sides of the dispatch marker, and prevention of a provider call by a worker that lost its claim.
- Autoscaler tests covered worker status filtering, recovery from zero with a temporary database error, scale-up, busy queue protection, idle scale-down, CLI timeout reconciliation and retry after a failed command. The separate PM2 smoke run exercised actual cluster subprocesses and sampled RSS during three complete cycles.

Use the following reproduction commands on Linux with development dependencies installed. Use a separate disposable PM2 installation. The Windows harness also requires isolated PM2 named pipes and checks this before starting PM2.

~~~bash
npm test
npm run check
fixture="$(mktemp -d)"
mkdir "$fixture/baseline"
git archive abfceab | tar -x -C "$fixture/baseline"
ln -s "$PWD/node_modules" "$fixture/baseline/node_modules"
npm install --prefix "$fixture/tools" --ignore-scripts --no-audit --no-fund pm2@7.1.4
node test-support/worker-reliability-smoke.js "$fixture/baseline" "$fixture/tools/node_modules/pm2/bin/pm2"
~~~

## Files changed

- Worker entry points and runtime. `src/workers/messageQueue.worker.js`, `src/workers/webhookQueue.worker.js`, `src/workers/billing.worker.js`, `src/workers/runWorker.js`.
- Queue ownership and drain. `src/models/Message.js`, `src/services/message.service.js`, `src/services/webhook.service.js`, `src/services/automationQueue.service.js`, `src/services/billing.service.js`.
- Connections and scaling. `src/config/database.js`, `src/config/redis.js`, `src/scripts/scaleMessageWorkers.js`, `src/scripts/pm2WorkerControl.js`.
- Tests and rollout. `test/worker-lifecycle.test.js`, `test/regressions.test.js`, `test-support/worker-reliability-smoke.js`, `docs/MESSAGE_WORKER_AUTOSCALING.md`, `docs/WORKER_RELIABILITY_ROLLOUT.md`.

## Deployment

Run after explicit approval, on the droplet as the PM2 application user. Take a recoverable Atlas snapshot under the existing backup policy. Choose a low-traffic window. Ingress can continue accepting requests into durable queues while consumers are stopped. Keep the rollback state private because the PM2 snapshot and .env contain secrets.

### 1. Save the release state and verify the settings

~~~bash
set -euo pipefail
cd /opt/InterCon
umask 077
export RELEASE_COMMIT='PASTE_APPROVED_RELEASE_SHA'
export MESSAGE_APP='intercon-worker'
export AUTOSCALER_APP='intercon-worker-autoscaler'
export WEBHOOK_APP='PASTE_LIVE_WEBHOOK_PM2_NAME'
export BILLING_APP='' # Set only if a billing worker exists.
export ROLLOUT_STATE="$(mktemp -d "$HOME/.intercon-worker-rollout.XXXXXX")"

[[ "$RELEASE_COMMIT" =~ ^[0-9a-f]{40}$ ]]
test -n "$WEBHOOK_APP"
test -z "$(git status --porcelain --untracked-files=no)"
git fetch origin main
git cat-file -e "$RELEASE_COMMIT^{commit}"
git merge-base --is-ancestor HEAD "$RELEASE_COMMIT"
git diff --quiet HEAD "$RELEASE_COMMIT" -- package.json package-lock.json
test -z "$(git ls-tree --name-only "$RELEASE_COMMIT" -- .env)"
git check-ignore -q .env
git rev-parse HEAD > "$ROLLOUT_STATE/previous-commit"
install -m 600 .env "$ROLLOUT_STATE/dotenv.backup"
sha256sum .env > "$ROLLOUT_STATE/env.sha256"
pm2 jlist > "$ROLLOUT_STATE/pm2-private.json"
PM2_DUMP="${PM2_HOME:-$HOME/.pm2}/dump.pm2"
if [ -r "$PM2_DUMP" ]; then install -m 600 "$PM2_DUMP" "$ROLLOUT_STATE/previous-dump.pm2"; fi
printf 'Private rollback state: %s\n' "$ROLLOUT_STATE"
~~~

The preflight builds private PM2 definitions for running the autoscaler directly under Node. Confirm the app names and effective PM2 termination windows in `pm2 list` and `pm2 describe "$MESSAGE_APP"`. The incident's 60-second worker window accommodates the default 50-second application drain. If the PM2 entry is ever fully deleted, the recreated worker takes its environment from the autoscaler and the shared `.env`. Confirm those sources contain the worker settings required for recovery.

~~~bash
node <<'NODE'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.ROLLOUT_STATE;
const file = name => path.join(dir, name);
const cfg = require("dotenv").parse(fs.readFileSync(".env"));
const rows = JSON.parse(fs.readFileSync(file("pm2-private.json"), "utf8"));
const named = name => rows.filter(row => row.name === name);
const online = apps => apps.filter(row => row.pm2_env.status === "online" && row.pid > 0);
const value = (row, key) => String(row.pm2_env[key] ?? row.pm2_env.env?.[key] ?? cfg[key] ?? "");
const http = online(rows.filter(row => row.pm2_env.pm_cwd === "/opt/InterCon" &&
  row.pm2_env.pm_exec_path === "/opt/InterCon/src/server.js"));
const port = row => value(row, "PORT") || "5000";
for (const expected of ["5000", "5001"]) assert.ok(http.some(row => port(row) === expected), "Missing HTTP process on " + expected);
for (const row of http.filter(row => port(row) === "5000")) {
  assert.equal(value(row, "RATE_LIMIT_MAX"), "600");
  assert.equal(value(row, "RATE_LIMIT_WINDOW_MS"), "900000");
}
const workers = named(process.env.MESSAGE_APP);
const oldCount = online(workers).length;
assert.ok(oldCount >= 1 && oldCount <= 2);
assert.ok(workers.every(row => row.pm2_env.exec_mode === "cluster_mode"
  && row.pm2_env.pm_exec_path === "/opt/InterCon/src/workers/messageQueue.worker.js"));
assert.ok(online(named(process.env.WEBHOOK_APP)).length);
if (process.env.BILLING_APP) assert.ok(named(process.env.BILLING_APP).length);

const auto = online(named(process.env.AUTOSCALER_APP));
assert.equal(auto.length, 1);
const autoscaleEnv = { MESSAGE_AUTOSCALE_MIN_WORKERS: "1", MESSAGE_AUTOSCALE_MAX_WORKERS: "2",
  MESSAGE_AUTOSCALE_DOWN_IDLE_MS: "120000" };
for (const [key, expected] of Object.entries(autoscaleEnv)) assert.equal(value(auto[0], key), expected, key);
const e = auto[0].pm2_env;
assert.equal(e.pm_cwd, "/opt/InterCon");
const prior = {
  name: auto[0].name, script: e.pm_exec_path, args: e.args, cwd: e.pm_cwd, env: e.env || {},
  interpreter: e.exec_interpreter, exec_mode: "fork", instances: 1, namespace: e.namespace,
  out_file: e.pm_out_log_path, error_file: e.pm_err_log_path, autorestart: e.autorestart,
  node_args: e.node_args, kill_timeout: e.kill_timeout, restart_delay: e.restart_delay,
  exp_backoff_restart_delay: e.exp_backoff_restart_delay, merge_logs: e.merge_logs, log_date_format: e.log_date_format
};
const next = { ...prior, interpreter: process.execPath, script: "/opt/InterCon/src/scripts/scaleMessageWorkers.js",
  args: [], kill_timeout: 60000, wait_ready: true, listen_timeout: 30000,
  env: { ...prior.env, ...autoscaleEnv } };
for (const [name, app] of [["autoscaler-previous", prior], ["autoscaler-release", next]]) {
  fs.writeFileSync(file(name + ".config.json"), JSON.stringify({ apps: [app] }, null, 2), { mode: 0o600 });
}
const write = (name, values) => fs.writeFileSync(file(name), values.join("\n") + "\n");
write("http-ids", http.map(row => row.pm_id));
write("previous-worker-count", [oldCount]);
write("message-first-id", [Math.min(...online(workers).map(row => row.pm_id))]);
console.log("Verified main API quota, message-worker mode and autoscaler settings");
NODE
~~~

### 2. Pause scaling and drain

Future-scheduled jobs stay in their queues. The check below waits for two quiet observations. If it times out, keep the current release and bring the existing autoscaler back online before choosing a quieter window. Keep ambiguous deliveries for review.

~~~bash
pm2 stop "$AUTOSCALER_APP"

node <<'NODE'
const fs = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const { MongoClient } = require("mongoose").mongo;
const rows = JSON.parse(fs.readFileSync(process.env.ROLLOUT_STATE + "/pm2-private.json", "utf8"));
const e = rows.find(row => row.name === process.env.MESSAGE_APP).pm2_env;
const cfg = require("dotenv").parse(fs.readFileSync(".env"));
const uri = e.MONGODB_URI ?? e.env?.MONGODB_URI ?? cfg.MONGODB_URI;
const mongo = new MongoClient(uri, { maxPoolSize: 2, serverSelectionTimeoutMS: 10000 });
(async () => {
  try {
    const db = mongo.db(), until = Date.now() + 120000;
    let quiet = 0;
    while (Date.now() < until) {
      const now = new Date();
      const [outbound, webhook, automation] = await Promise.all([
        db.collection("messages").countDocuments({ $or: [
          { status: "processing" }, { status: { $in: ["queued", "scheduled"] }, nextAttemptAt: { $lte: now } }
        ] }, { maxTimeMS: 5000 }),
        db.collection("webhookevents").countDocuments({ $or: [
          { status: "processing" }, { status: { $in: ["queued", "retry"] }, nextAttemptAt: { $lte: now } }
        ] }, { maxTimeMS: 5000 }),
        db.collection("conversations").countDocuments({ "automationLock.expiresAt": { $gt: now } }, { maxTimeMS: 5000 })
      ]);
      console.log({ outbound, webhook, automation });
      quiet = outbound + webhook + automation === 0 ? quiet + 1 : 0;
      if (quiet === 2) return;
      await delay(2000);
    }
    throw new Error("Queues did not settle");
  } finally { await mongo.close(); }
})().catch(error => { console.error("Drain check failed", error.name, error.code || ""); process.exitCode = 1; });
NODE
~~~

### 3. Switch code and bring consumers up

Start one message worker first to limit peak RSS. PM2 reuses the existing environment for restarted definitions. The HTTP processes are restarted sequentially because they load the shared Redis and queue services. The normal production deployment script can retain its existing worker-related guard.

~~~bash
pm2 stop "$MESSAGE_APP"
pm2 stop "$WEBHOOK_APP"
if [ -n "$BILLING_APP" ]; then pm2 stop "$BILLING_APP"; fi

git switch --detach "$RELEASE_COMMIT"
sha256sum --check "$ROLLOUT_STATE/env.sha256"
node --check src/workers/messageQueue.worker.js
node --check src/scripts/scaleMessageWorkers.js

pm2 restart "$(cat "$ROLLOUT_STATE/message-first-id")"
pm2 restart "$WEBHOOK_APP"
if [ -n "$BILLING_APP" ]; then pm2 restart "$BILLING_APP"; fi
while IFS= read -r id; do
  pm2 restart "$id"
done < "$ROLLOUT_STATE/http-ids"

pm2 delete "$AUTOSCALER_APP"
pm2 start "$ROLLOUT_STATE/autoscaler-release.config.json"
~~~

### 4. Verify production

~~~bash
cd /opt/InterCon
sha256sum --check "$ROLLOUT_STATE/env.sha256"
git rev-parse HEAD
pm2 list
for port in 5000 5001; do
  curl -fsS --retry 8 --retry-connrefused "http://127.0.0.1:$port/api/health/ready"
  printf '\n'
done
headers="$(curl -sS -D - -o /dev/null https://intercon.in/api/templates)"
printf '%s\n' "$headers" | grep -Eq '^HTTP/[^ ]+ 401 '
printf '%s\n' "$headers" | grep -Ei '^RateLimit-Policy:.*q=600;[[:space:]]*w=900'

pm2 logs "$MESSAGE_APP" --nostream --lines 80 | grep -E 'worker\.(ready|shutdown_requested|polling_stopped|resource_closed|shutdown_complete|shutdown_deadline_exceeded)' || true
pm2 logs "$AUTOSCALER_APP" --nostream --lines 80 | grep -E 'autoscale\.(started|snapshot|scaled|target_pending|queue_unavailable)' || true
free -m
pm2 save
~~~

Confirm one healthy message worker while idle and a configured ceiling of two. Confirm the autoscaler logs show the minimum and maximum and identify the PM2 status transport. Observe a natural scale-down and compare the worker's shutdown events with the daemon log. A deadline event or an uncertain message needs review against the provider and billing records before anyone retries delivery. Use the existing queue metrics and host monitoring for actual RSS on the 1 GB droplet.

## Code rollback

Re-export the same app names and the printed private ROLLOUT_STATE path if running in a new shell. Pause scaling and use the same drain check. Restore the earlier commit and the captured autoscaler definition. Keep MongoDB message and payment evidence intact. Restoring an Atlas snapshot over an active queue is a separate recovery procedure and can cause replay.

~~~bash
set -euo pipefail
cd /opt/InterCon
test -n "$ROLLOUT_STATE" && test -r "$ROLLOUT_STATE/previous-commit"
test -z "$(git status --porcelain --untracked-files=no)"
sha256sum --check "$ROLLOUT_STATE/env.sha256"

if pm2 describe "$AUTOSCALER_APP" >/dev/null 2>&1; then pm2 stop "$AUTOSCALER_APP"; fi
# Run the read-only drain command in step 2 and confirm that it succeeds.
pm2 stop "$MESSAGE_APP"
pm2 stop "$WEBHOOK_APP"
if [ -n "$BILLING_APP" ]; then pm2 stop "$BILLING_APP"; fi

git switch --detach "$(cat "$ROLLOUT_STATE/previous-commit")"
sha256sum --check "$ROLLOUT_STATE/env.sha256"
pm2 restart "$MESSAGE_APP"
previous_count="$(cat "$ROLLOUT_STATE/previous-worker-count")"
current_count="$(pm2 jlist | node -e '
  const rows = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  console.log(rows.filter(row => row.name === process.env.MESSAGE_APP).length);
')"
if [ "$current_count" -ne "$previous_count" ]; then pm2 scale "$MESSAGE_APP" "$previous_count"; fi
pm2 restart "$WEBHOOK_APP"
if [ -n "$BILLING_APP" ]; then pm2 restart "$BILLING_APP"; fi
while IFS= read -r id; do
  pm2 restart "$id"
done < "$ROLLOUT_STATE/http-ids"
if pm2 describe "$AUTOSCALER_APP" >/dev/null 2>&1; then pm2 delete "$AUTOSCALER_APP"; fi
pm2 start "$ROLLOUT_STATE/autoscaler-previous.config.json"
for port in 5000 5001; do
  curl -fsS --retry 8 --retry-connrefused "http://127.0.0.1:$port/api/health/ready"
  printf '\n'
done
headers="$(curl -sS -D - -o /dev/null https://intercon.in/api/templates)"
printf '%s\n' "$headers" | grep -Ei '^RateLimit-Policy:.*q=600;[[:space:]]*w=900'
pm2 list
pm2 save
~~~
