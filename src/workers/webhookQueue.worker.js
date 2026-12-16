const os = require("node:os");
const mongoose = require("mongoose");
const { connectDatabase } = require("../config/database");
const { connectRedis, closeRedis } = require("../config/redis");
const { assertProductionEnvironment } = require("../config/validate");
const env = require("../config/env");
const webhookService = require("../services/webhook.service");
const automationQueue = require("../services/automationQueue.service");
const { runWorker } = require("./runWorker");

const workerId = `webhook-worker-${os.hostname()}-${process.pid}`;

void runWorker({
  name: "webhook",
  pollMs: env.webhookWorkerPollMs,
  start(signal) {
    assertProductionEnvironment();
    return Promise.all([connectDatabase({ maxPoolSize: 5, minPoolSize: 0 }), connectRedis({ signal })]);
  },
  async poll(isStopping) {
    const webhook = await webhookService.processNextWebhookEvent(workerId, isStopping);
    if (isStopping()) return Boolean(webhook);
    const automation = await automationQueue.processNextAutomationJob(isStopping);
    return Boolean(webhook || automation);
  },
  resources: { mongo: () => mongoose.disconnect(), redis: closeRedis }
});
