const { randomUUID } = require("node:crypto");
const { acquireLease, releaseLease } = require("../services/distributedLimit.service");
const HttpError = require("../utils/httpError");

function concurrencyLimit({ namespace, max, ttlMs, methods = ["POST"] }) {
  const allowedMethods = new Set(methods);
  return async function limitConcurrentRequests(req, res, next) {
    if (!allowedMethods.has(req.method)) return next();

    const owner = req.tenantId ? String(req.tenantId) : req.ip;
    const key = `${namespace}:${owner}`;
    const leaseId = randomUUID();
    try {
      const acquired = await acquireLease(key, leaseId, max, ttlMs);
      if (!acquired) {
        const error = new HttpError(429, "Too many concurrent operations. Wait for the current operation to finish.");
        error.rateLimit = { limiter: `concurrency-${namespace}`, limit: max, remaining: 0 };
        return next(error);
      }
    } catch (error) {
      return next(error);
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseLease(key, leaseId).catch(() => {});
    };
    if (res.destroyed || res.writableEnded) return release();
    res.once("finish", release);
    res.once("close", release);
    return next();
  };
}

module.exports = concurrencyLimit;
