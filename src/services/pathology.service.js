const crypto = require("crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const env = require("../config/env");
const PathologyUser = require("../models/PathologyUser");
const PlatformAudit = require("../models/PlatformAudit");
const HttpError = require("../utils/httpError");
const { cursorFilter, pageSize } = require("../utils/pagination");

const publicFields = "userId name durationMinutes status lastLoginAt createdAt updatedAt";
const dummyHash = bcrypt.hashSync("not-a-pathology-password", 12);
function signingKey() {
  if (!env.jwtSecret) throw new HttpError(500, "JWT_SECRET is not configured");
  return crypto.createHmac("sha256", env.jwtSecret).update("intercon-pathology-access-v1").digest();
}
function text(value, max, label) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) throw new HttpError(400, `Invalid ${label}`);
  return value.trim();
}
function normalizedUserId(value) {
  const id = text(value, 64, "user ID").toLowerCase();
  if (!/^[a-z0-9][a-z0-9._@-]{2,63}$/.test(id)) throw new HttpError(400, "User ID must be 3–64 letters, numbers, dots, underscores, @ or hyphens");
  return id;
}
function duration(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 525600) throw new HttpError(400, "Duration must be a whole number from 1 to 525600 minutes");
  return value;
}
async function passwordHash(value) {
  if (typeof value !== "string" || value.length < 8 || Buffer.byteLength(value, "utf8") > 72 || !/[a-z]/i.test(value) || !/\d/.test(value)) throw new HttpError(400, "Use a password of at least 8 characters with letters and numbers, up to 72 UTF-8 bytes");
  return bcrypt.hash(value, 12);
}
function publicUser(user) {
  return { _id: user._id, userId: user.userId, name: user.name, durationMinutes: user.durationMinutes, status: user.status, lastLoginAt: user.lastLoginAt, createdAt: user.createdAt, updatedAt: user.updatedAt };
}
async function listUsers(query = {}) {
  const filter = { ...cursorFilter(query.after) };
  if (query.status) {
    if (!["active", "disabled"].includes(query.status)) throw new HttpError(400, "Invalid status");
    filter.status = query.status;
  }
  if (query.q) {
    const search = text(query.q, 120, "search").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = ["userId", "name"].map(key => ({ [key]: { $regex: search, $options: "i" } }));
  }
  const limit = pageSize(query.limit, 50, 100);
  const rows = await PathologyUser.find(filter).select(publicFields).sort({ _id: -1 }).limit(limit + 1).lean();
  return { users: rows.slice(0, limit), nextCursor: rows.length > limit ? String(rows[limit - 1]._id) : null };
}
async function saveUser(actor, id, body = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object");
  const reason = text(body.reason, 1000, "reason");
  if (reason.length < 5) throw new HttpError(400, "Enter a reason of at least 5 characters");
  if (id && (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id))) throw new HttpError(400, "Invalid pathology user ID");
  const creating = !id;
  const changes = {};
  if (creating) changes.userId = normalizedUserId(body.userId);
  else if (body.userId !== undefined) throw new HttpError(400, "User ID cannot be changed");
  if (creating || body.name !== undefined) changes.name = text(body.name, 120, "name");
  if (creating || body.durationMinutes !== undefined) changes.durationMinutes = duration(body.durationMinutes);
  if (creating || body.password !== undefined) changes.passwordHash = await passwordHash(body.password);
  if (body.status !== undefined) {
    if (!["active", "disabled"].includes(body.status)) throw new HttpError(400, "Invalid status");
    changes.status = body.status;
  }
  if (body.revokeSessions !== undefined && body.revokeSessions !== true) throw new HttpError(400, "Invalid revokeSessions flag");
  if (!creating && !Object.keys(changes).length && !body.revokeSessions) throw new HttpError(400, "No changes supplied");
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const before = creating ? null : await PathologyUser.findById(id).select(publicFields).session(session).lean();
      if (!creating && !before) throw new HttpError(404, "Pathology user not found");
      let saved;
      if (creating) [saved] = await PathologyUser.create([changes], { session });
      else saved = await PathologyUser.findByIdAndUpdate(id, { $set: changes, $inc: { sessionVersion: 1 } }, { session, runValidators: true, returnDocument: "after" }).select(publicFields);
      result = publicUser(saved);
      await PlatformAudit.create([{
        actorId: actor._id, actorEmail: actor.email, action: creating ? "pathology.create" : "pathology.update",
        targetType: "pathology-user", targetId: saved._id, reason, before,
        after: { ...result, ...(creating ? {} : { sessionsRevoked: true }), ...(changes.passwordHash ? { passwordChanged: true } : {}) }
      }], { session });
    });
  } catch (error) {
    if (error.code === 11000) throw new HttpError(409, "That pathology user ID already exists");
    throw error;
  } finally { await session.endSession(); }
  return { user: result, message: creating ? "Pathology user created." : "Pathology user updated. Existing sessions will be rejected when checked online; offline sessions end at their original expiry." };
}
async function login(body = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) body = {};
  // Malformed credentials get the same response and password work as unknown accounts.
  const id = typeof body.userId === "string" && body.userId.length <= 64 ? body.userId.trim().toLowerCase() : "";
  const validPassword = typeof body.password === "string" && body.password.length <= 72 && Buffer.byteLength(body.password, "utf8") <= 72;
  const user = /^[a-z0-9][a-z0-9._@-]{2,63}$/.test(id) ? await PathologyUser.findOne({ userId: id }).select("+passwordHash +sessionVersion") : null;
  const matches = await bcrypt.compare(validPassword ? body.password : "", user?.passwordHash || dummyHash);
  if (!user || !matches || !validPassword || user.status !== "active") throw new HttpError(401, "Invalid user ID or password");
  const issuedAt = Math.floor(Date.now() / 1000), expiresAt = issuedAt + user.durationMinutes * 60;
  const token = jwt.sign({ sub: String(user._id), role: "admin", sv: user.sessionVersion, iat: issuedAt, exp: expiresAt, jti: crypto.randomUUID() }, signingKey(), { algorithm: "HS256", issuer: "intercon-api", audience: "intercon-pathology" });
  // Do not issue access if an administrator changed the account during password verification.
  const updated = await PathologyUser.updateOne({ _id: user._id, status: "active", sessionVersion: user.sessionVersion }, { $set: { lastLoginAt: new Date() } });
  if (!updated.matchedCount) throw new HttpError(401, "Account changed. Sign in again.");
  return { token, tokenType: "Bearer", issuedAt: new Date(issuedAt * 1000), expiresAt: new Date(expiresAt * 1000), expiresInSeconds: expiresAt - issuedAt, user: { userId: user.userId, name: user.name, role: "admin" }, offlinePolicy: "logout-at-expiry" };
}
async function authenticate(token) {
  let payload;
  try {
    payload = jwt.verify(token, signingKey(), { algorithms: ["HS256"], issuer: "intercon-api", audience: "intercon-pathology" });
    if (typeof payload.sub !== "string" || !/^[a-f\d]{24}$/i.test(payload.sub) || payload.role !== "admin" || !Number.isInteger(payload.exp) || !Number.isInteger(payload.iat) || !Number.isInteger(payload.sv)) throw new Error("Invalid claims");
  } catch { throw new HttpError(401, "Invalid or expired pathology session"); }
  const user = await PathologyUser.findById(payload.sub).select("+sessionVersion");
  if (!user || user.status !== "active" || user.sessionVersion !== payload.sv) throw new HttpError(401, "Pathology session revoked. Sign in again.");
  return { user, payload };
}
async function logout({ user, payload }) {
  await PathologyUser.updateOne({ _id: user._id, sessionVersion: payload.sv }, { $inc: { sessionVersion: 1 } });
}
module.exports = { listUsers, saveUser, login, authenticate, logout };
