const router = require("express").Router();
const asyncHandler = require("../utils/asyncHandler");
const pathology = require("../services/pathology.service");
const { pathologyAccountLimiter } = require("../middleware/security");

router.post("/login", pathologyAccountLimiter, asyncHandler(async (req, res) => {
  res.json({ success: true, ...await pathology.login(req.body) });
}));
router.use(asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization;
  req.pathologySession = await pathology.authenticate(typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : "");
  next();
}));
router.get("/session", (req, res) => {
  const { user, payload } = req.pathologySession;
  res.json({ success: true, user: { userId: user.userId, name: user.name, role: "admin" }, expiresAt: new Date(payload.exp * 1000), remainingSeconds: Math.max(0, payload.exp - Math.floor(Date.now() / 1000)) });
});
router.post("/logout", asyncHandler(async (req, res) => {
  await pathology.logout(req.pathologySession);
  res.json({ success: true });
}));
module.exports = router;
