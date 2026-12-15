const crypto = require("crypto");
const path = require("path");
const express = require("express");
const compression = require("compression");
const cookieParser = require("cookie-parser");
const pinoHttp = require("pino-http");
const routes = require("./routes");
const securityMiddleware = require("./middleware/security");
const notFound = require("./middleware/notFound");
const errorHandler = require("./middleware/errorHandler");
const env = require("./config/env");
const metrics = require("./services/metrics.service");

const app = express();
const publicPath = path.resolve(process.cwd(), "Public");

app.use((req, res, next) => {
  const requestId = /^[A-Za-z0-9._-]{8,100}$/.test(String(req.headers["x-request-id"] || ""))
    ? String(req.headers["x-request-id"])
    : crypto.randomUUID();
  req.id = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
});
app.use(metrics.middleware);
app.use("/api", (req, res, next) => { res.set("Cache-Control", "no-store, private"); next(); });
app.use(cookieParser());
securityMiddleware(app);

app.use(compression());
app.use(express.json({
  limit: "5mb",
  verify: (req, res, buf) => {
    if (/^\/api\/webhooks(?:\/|$)/.test(req.originalUrl.split("?")[0])) {
      req.rawBody = Buffer.from(buf);
    }
  }
}));
app.use(express.urlencoded({ extended: false, limit: "256kb" }));

if (env.nodeEnv !== "test") {
  app.use(pinoHttp({
    level: env.nodeEnv === "production" ? "info" : "debug",
    redact: { paths: ["res.headers['set-cookie']"], censor: "[redacted]" },
    genReqId: (req) => req.id,
    customLogLevel: (_req, res) => res.statusCode === 429 ? "silent" : "info",
    autoLogging: {
      ignore: (req) => /^\/api\/health(?:\/|$)/.test(req.url.split("?")[0])
    },
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: String(req.url || "").split("?")[0],
          remoteAddress: req.remoteAddress
        };
      }
    }
  }));
}

app.get("/admin/login", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(path.join(__dirname, "views", "admin-login.html"));
});
app.get(["/admin", "/admin-portal.html"], (req, res, next) => {
  require("./middleware/authenticate")(req, res, error => {
    if (error?.statusCode === 401) return res.redirect("/admin/login");
    next(error);
  });
}, require("./middleware/platformAdmin"), (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(path.join(__dirname, "views", "admin-portal.html"));
});

app.use(express.static(publicPath, {
  maxAge: 0,
  etag: true,
  setHeaders(res, filePath) {
    if (filePath.endsWith(".html")) {
      res.setHeader("Cache-Control", "no-cache");
      return;
    }

    const isVersionedAsset = Boolean(res.req?.query?.v);
    if (isVersionedAsset && /\.(?:css|js|ico|png|jpg|jpeg|webp|svg|woff2?)$/i.test(filePath)) {
      res.setHeader("Cache-Control", "public, max-age=604800, immutable");
      return;
    }

    res.setHeader("Cache-Control", "no-cache");
  }
}));

// Serve the app shells with no-cache so the browser always revalidates the
// HTML and picks up new asset versions (the ?v= query on CSS/JS). Without
// this, res.sendFile lets the browser hold a stale HTML that still links the
// old stylesheet, so UI fixes appear not to take effect.
function sendHtml(res, file) {
  res.set("Cache-Control", "no-cache");
  res.sendFile(path.join(publicPath, file));
}

// Authenticated app shells use no-store so browsers that support back/forward
// cache do not restore a signed-in page's DOM after logout. The next load must
// re-check the current session before showing account data.
function sendAuthenticatedHtml(res, file) {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(publicPath, file));
}

app.get("/", (req, res) => {
  sendHtml(res, "index.html");
});

app.get("/customer", (req, res) => {
  sendAuthenticatedHtml(res, "customer-portal.html");
});

app.get("/whatsapp-business-api", (req, res) => {
  sendHtml(res, "whatsapp-business-api.html");
});

app.get("/whatsapp-team-inbox", (req, res) => {
  sendHtml(res, "whatsapp-team-inbox.html");
});

app.get("/whatsapp-bulk-messaging", (req, res) => {
  sendHtml(res, "whatsapp-bulk-messaging.html");
});

app.get("/privacy-policy", (req, res) => {
  sendHtml(res, "privacy-policy.html");
});
app.get("/data-processing-policy", (req, res) => sendHtml(res, "data-processing-policy.html"));
app.get("/privacy-center", require("./middleware/authenticate"), (req, res) => sendAuthenticatedHtml(res, "privacy-center.html"));

app.use("/api", routes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
