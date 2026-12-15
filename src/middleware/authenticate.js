const asyncHandler = require("../utils/asyncHandler");
const HttpError = require("../utils/httpError");
const env = require("../config/env");
const { verifyAuthToken, verifyPortalCookie } = require("../services/authToken.service");
const sessionCache = require("../services/sessionCache.service");

const authenticate = asyncHandler(async (req, res, next) => {
  const bearerToken = req.headers.authorization?.startsWith("Bearer ")
    ? req.headers.authorization.slice(7)
    : null;
  const cookie = req.cookies?.[env.authCookieName];

  function invalidSession(message) {
    res.set("X-InterCon-Session-Invalid", "1");
    return new HttpError(401, message);
  }

  if (!cookie && !bearerToken) throw invalidSession("Authentication required");

  let payload;
  try {
    payload = cookie ? verifyPortalCookie(req) : verifyAuthToken(bearerToken);
  } catch (error) {
    throw invalidSession("Invalid or expired session");
  }
  if (!payload) throw invalidSession("Invalid or expired session");

  const user = await sessionCache.getUser(payload.sub);
  if (
    !user
    || user.status !== "active"
    || Number(payload.sv || 0) !== Number(user.sessionVersion || 0)
    || String(payload.tenantId) !== String(user.tenantId)
  ) {
    throw invalidSession("User account is not active");
  }

  const expectedAccount = req.get("X-InterCon-Account");
  if (expectedAccount && expectedAccount !== `${user.tenantId}:${user._id}`) {
    throw invalidSession("Your workspace session changed. Please sign in again.");
  }
  req.user = user;
  req.tenantId = user.tenantId;
  next();
});

module.exports = authenticate;
