const mongoose = require("mongoose");
const { connectDatabase } = require("../config/database");
const { assertProductionEnvironment } = require("../config/validate");
const { reconcilePendingOrders } = require("../services/billing.service");
const { runWorker } = require("./runWorker");

void runWorker({
  name: "billing",
  pollMs: 60000,
  start() {
    assertProductionEnvironment();
    return connectDatabase({ maxPoolSize: 4, minPoolSize: 0 });
  },
  async poll(isStopping) {
    await reconcilePendingOrders(isStopping);
  },
  resources: { mongo: () => mongoose.disconnect() }
});
