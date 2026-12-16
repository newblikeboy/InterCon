const { createClient } = require("redis");
const env = require("./env");

let client = null;
let connectPromise = null;
let cancelConnect = null;

const REDIS_CONNECT_TIMEOUT_MS = 10 * 1000;

function getRedisClient() {
  if (!env.redisUrl) return null;
  if (!client) {
    client = createClient({ url: env.redisUrl });
    let lastLoggedAt = 0;
    client.on("error", (error) => {
      if (Date.now() - lastLoggedAt < 30000) return;
      lastLoggedAt = Date.now();
      console.error("Redis connection error", { name: error.name, code: error.code });
    });
  }
  return client;
}

async function connectRedis({ signal } = {}) {
  const redis = getRedisClient();
  if (!redis) return null;
  if (redis.isReady) return redis;
  if (!connectPromise) {
    const initial = !redis.isOpen;
    connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const clear = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        cancelConnect = null;
        redis.off("ready", ready);
        redis.off("end", closed);
        return true;
      };
      const ready = () => {
        if (!clear()) return;
        if (initial) console.log("Redis connected");
        resolve(redis);
      };
      const fail = error => {
        if (!clear()) return;
        reject(error);
      };
      const closed = () => fail(new Error("Redis connection closed"));
      const timer = setTimeout(() => {
        fail(new Error("Redis did not become ready within 10 seconds"));
        if (initial && redis.isOpen && !redis.isReady) redis.destroy();
      }, REDIS_CONNECT_TIMEOUT_MS);
      timer.unref();
      cancelConnect = closed;
      redis.once("ready", ready);
      redis.once("end", closed);
      // A live node-redis socket already owns its reconnect loop.
      if (initial) redis.connect().catch(fail);
    }).finally(() => {
      connectPromise = null;
    });
  }
  if (!signal) return connectPromise;
  const cancel = () => { void closeRedis().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try { return await connectPromise; }
  finally { signal.removeEventListener("abort", cancel); }
}

async function closeRedis() {
  cancelConnect?.();
  // Callers drain their work first. Redis v5 destroy closes the socket and
  // cancels reconnection without waiting for a network round trip for QUIT.
  if (client?.isOpen) client.destroy();
}

module.exports = {
  closeRedis,
  connectRedis,
  getRedisClient
};
