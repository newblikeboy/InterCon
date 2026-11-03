const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  userId: { type: String, required: true, unique: true, trim: true, lowercase: true, maxlength: 64 },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  passwordHash: { type: String, required: true, select: false },
  durationMinutes: { type: Number, required: true, min: 1, max: 525600, validate: Number.isInteger },
  status: { type: String, enum: ["active", "disabled"], default: "active" },
  sessionVersion: { type: Number, default: 0, select: false },
  lastLoginAt: Date
}, { timestamps: true });

module.exports = mongoose.model("PathologyUser", schema);
