const { createHmac, randomBytes } = require("node:crypto");
const pino = require("pino");
const env = require("../config/env");
const metrics = require("./metrics.service");
const { verifyPortalCookie } = require("./authToken.service");

const logger = pino({ name: "intercon-rate-limit" });
const hashSecret = env.dataEncryptionKey || randomBytes(32);
const pathSegments = new Set((`api admin auth automations billing campaigns contacts developer health inbox media
  messages meta privacy templates v1 webhooks login logout signup session me verify-email resend-verification
  forgot-password reset-password select-plan verify-payment segments members group suppress import opt-outs
  api-keys ready metrics unread conversations read reply automation content send-template send-template-bulk
  send-media bulk-recipients bulk-preview embedded-signup-url facebook-sdk-config onboarding onboarding-session
  diagnostics embedded-signup complete phone status request-code verify-code register deregister drafts
  approved library report-mapping razorpay setup integration send-report reports pathology users overview
  requests terms erase export suppressions restore records tenants actions executions simulate`).split(/\s+/));

// Bound disk usage during a rejection burst. The counter records every 429.
const maxDetailedPerMinute = 120;
let detailed = 0;
let suppressed = 0;
let resetTimer;

function safePath(url) {
  return url.split("?")[0].split("/").filter(Boolean).slice(0, 8)
    .map(segment => pathSegments.has(segment.toLowerCase()) ? segment.toLowerCase() : ":value").join("/");
}

function fingerprint(kind, value) {
  return value ? createHmac("sha256", hashSecret).update(kind + ":" + value).digest("hex").slice(0, 24) : null;
}

function logRateLimit(req, limiter, { limit, remaining, resetTime } = {}) {
  metrics.increment(`http.rate_limited.${limiter}`);
  if (!resetTimer) {
    resetTimer = setTimeout(() => {
      if (suppressed) logger.warn({ event: "rate_limit_logs_suppressed", count: suppressed });
      detailed = 0;
      suppressed = 0;
      resetTimer = null;
    }, 60000).unref();
  }
  if (detailed >= maxDetailedPerMinute) {
    suppressed++;
    return;
  }
  detailed++;
  const payload = req.user ? null : verifyPortalCookie(req);
  logger.warn({
    event: "http_rate_limited",
    statusCode: 429,
    requestId: req.id,
    method: req.method,
    path: "/" + safePath(req.originalUrl),
    clientIpHash: fingerprint("ip", req.ip),
    userHash: fingerprint("user", req.user?._id || payload?.sub),
    tenantHash: fingerprint("tenant", req.tenantId || payload?.tenantId),
    limiter,
    quota: limit ?? null,
    remaining: remaining ?? null,
    resetAt: resetTime?.toISOString() || null
  });
}

module.exports = { logRateLimit };
