const os = require("node:os");
const mongoose = require("mongoose");
const { connectDatabase } = require("../config/database");
const { connectRedis, closeRedis } = require("../config/redis");
const { assertProductionEnvironment } = require("../config/validate");
const env = require("../config/env");
const messageService = require("../services/message.service");
const { runWorker, log } = require("./runWorker");

const workerId = `message-worker-${os.hostname()}-${process.pid}`;

void runWorker({
  name: "message",
  pollMs: env.messageWorkerPollMs,
  start(signal) {
    assertProductionEnvironment();
    return Promise.all([connectDatabase({ maxPoolSize: 5, minPoolSize: 0 }), connectRedis({ signal })]);
  },
  async poll(isStopping) {
    const result = await messageService.processNextQueuedMessage(workerId, isStopping);
    if (result && result.action !== "scheduled") {
      log("message_worker.result", { action: result.action, messageId: String(result.messageId) });
    }
    return Boolean(result);
  },
  resources: { mongo: () => mongoose.disconnect(), redis: closeRedis }
});
