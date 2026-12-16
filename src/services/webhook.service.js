const mongoose = require("mongoose");
const crypto = require("crypto");
const Message = require("../models/Message");
const Template = require("../models/Template");
const Tenant = require("../models/Tenant");
const WebhookEvent = require("../models/WebhookEvent");
const Contact = require("../models/Contact");
const Conversation = require("../models/Conversation");
const InboxMessage = require("../models/InboxMessage");
const env = require("../config/env");
const HttpError = require("../utils/httpError");
const { publishInboxUpdated } = require("./realtime.service");
const automationService = require("./automation.service");
const automationQueue = require("./automationQueue.service");
const { suppressUndeliverableContact } = require("./contact.service");

function getWebhookAppSecret() {
  return env.facebookAppSecret || env.metaAppSecret;
}

function getWebhookAppSecrets() {
  return [...new Set([
    env.facebookAppSecret,
    env.metaAppSecret
  ].filter(Boolean))];
}

function getMetaWebhookSetup(req) {
  const publicBaseUrl = env.clientOrigin || `${req.protocol}://${req.get("host")}`;

  return {
    callbackUrl: `${publicBaseUrl.replace(/\/$/, "")}/api/webhooks/meta`,
    verifyTokenConfigured: Boolean(env.metaWebhookVerifyToken),
    appSecretConfigured: Boolean(getWebhookAppSecret()),
    requiredSubscriptionFields: [
      "messages",
      "message_template_status_update",
      // Coexistence: mirror messages the business sends from the WhatsApp Business app.
      "smb_message_echoes"
    ]
  };
}

function verifyMetaChallenge(query) {
  const mode = query["hub.mode"];
  const token = query["hub.verify_token"];
  const challenge = query["hub.challenge"];

  if (!env.metaWebhookVerifyToken) {
    throw new HttpError(500, "META_WEBHOOK_VERIFY_TOKEN is not configured");
  }

  if (mode === "subscribe" && token && token === env.metaWebhookVerifyToken) {
    return challenge;
  }

  throw new HttpError(403, "Webhook verification failed");
}

function verifyMetaSignature(req) {
  const appSecrets = getWebhookAppSecrets();

  if (!appSecrets.length) {
    if (env.nodeEnv === "production") {
      throw new HttpError(500, "FB_APP_SECRET or META_APP_SECRET is required for Meta webhook signature validation");
    }

    return;
  }

  const signature = req.headers["x-hub-signature-256"];
  if (!signature || !req.rawBody) {
    throw new HttpError(403, "Missing Meta webhook signature");
  }

  const signatureBuffer = Buffer.from(signature);
  const isValid = appSecrets.some((appSecret) => {
    const expected = `sha256=${crypto
      .createHmac("sha256", appSecret)
      .update(req.rawBody)
      .digest("hex")}`;
    const expectedBuffer = Buffer.from(expected);

    return signatureBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(signatureBuffer, expectedBuffer);
  });

  if (!isValid) {
    throw new HttpError(403, "Invalid Meta webhook signature");
  }
}

function extractEventType(change) {
  const value = change.value || {};

  if (change.field) return change.field;
  if (value.event) return value.event;
  if (value.statuses?.length) return "message_status";
  if (value.messages?.length) return "inbound_message";
  if (value.message_template_name || value.message_template_id) return "message_template_status_update";

  return "unknown";
}

async function resolveTenant(entry, change) {
  const value = change.value || {};
  const wabaId = entry.id || value.waba_id;
  const phoneNumberId = value.metadata?.phone_number_id || value.phone_number_id;
  const clauses = [];

  if (wabaId) clauses.push({ "meta.wabaId": wabaId });
  if (phoneNumberId) clauses.push({ "meta.phoneNumberId": phoneNumberId });

  const tenant = clauses.length
    ? await Tenant.findOne({ $or: clauses })
    : null;

  return {
    tenant,
    wabaId,
    phoneNumberId
  };
}

function mapTemplateStatus(status) {
  const normalized = String(status || "").toLowerCase();

  if (["approved", "active"].includes(normalized)) return "approved";
  if (["rejected"].includes(normalized)) return "rejected";
  if (["paused"].includes(normalized)) return "paused";
  if (["disabled"].includes(normalized)) return "disabled";
  if (["pending", "in_review"].includes(normalized)) return "in_review";

  return "in_review";
}

async function processTemplateStatus(tenantId, value) {
  const templateName = value.message_template_name || value.name;
  const metaTemplateId = value.message_template_id || value.id;
  const status = mapTemplateStatus(value.event || value.status);
  const qualityRating = String(value.reason || value.quality_score?.score || "unknown").toLowerCase();
  const rejectedReason = value.rejected_reason || value.reason_info?.reason || value.reason || "";

  if (!templateName && !metaTemplateId) {
    return;
  }

  const filter = {
    tenantId,
    $or: [
      templateName ? { name: templateName } : null,
      metaTemplateId ? { metaTemplateId } : null
    ].filter(Boolean)
  };

  await Template.findOneAndUpdate(
    filter,
    {
      $set: {
        status,
        ...(qualityRating ? { qualityRating: ["high", "medium", "low"].includes(qualityRating) ? qualityRating : "unknown" } : {}),
        ...(metaTemplateId ? { metaTemplateId } : {}),
        rejectedReason
      }
    },
    { returnDocument: "after" }
  );
}

async function processMessageStatuses(tenantId, statuses = []) {
  const messageOperations = [];
  const inboxOperations = [];
  const undeliverable = [];
  for (const status of statuses) {
    const metaMessageId = status.id;
    const mappedStatus = status.status;
    const predecessors = {
      sent: ["queued", "scheduled", "processing", "uncertain", "accepted", "sent"],
      delivered: ["queued", "scheduled", "processing", "uncertain", "accepted", "sent", "delivered", "failed"],
      read: ["queued", "scheduled", "processing", "uncertain", "accepted", "sent", "delivered", "read", "failed"],
      failed: ["queued", "scheduled", "processing", "uncertain", "accepted", "sent", "failed"]
    }[mappedStatus];

    if (!metaMessageId || !predecessors) continue;
    const error = status.errors?.[0];
    if (mappedStatus === "failed" && Number(error?.code) === 131026) undeliverable.push({ metaMessageId, error });
    const errorMessage = error
      ? [error.code, error.title || error.message, error.error_data?.details]
        .filter(Boolean)
        .join(" - ")
      : "";

    const update = {
      $set: {
        status: mappedStatus,
        error: errorMessage
      }
    };
    const providerTime = new Date(Number(status.timestamp) * 1000);
    if (Number.isFinite(providerTime.getTime())) update.$max = { providerStatusAt: providerTime };
    const filter = { tenantId, metaMessageId, status: { $in: predecessors } };
    messageOperations.push({ updateOne: { filter, update } });
    inboxOperations.push({
      updateOne: { filter: { ...filter, direction: "out" }, update }
    });
  }
  await Promise.all([
    messageOperations.length ? Message.bulkWrite(messageOperations, { ordered: false }) : null,
    inboxOperations.length ? InboxMessage.bulkWrite(inboxOperations, { ordered: false }) : null
  ]);
  for (const { metaMessageId, error } of undeliverable) {
    // Resolve the phone from our own outbound record, never from recipient_id.
    // A late failure cannot suppress a delivered/read message or another tenant.
    const [message, reply] = await Promise.all([
      Message.findOne({ tenantId, metaMessageId }).select("to status acceptedAt lastAttemptAt createdAt").lean(),
      InboxMessage.findOne({ tenantId, metaMessageId, direction: "out" }).select("customerPhone status sentAt").lean()
    ]);
    if ([message, reply].some(item => ["delivered", "read"].includes(item?.status))) continue;
    const failed = message?.status === "failed" ? message : reply?.status === "failed" ? reply : null;
    if (failed) await suppressUndeliverableContact(tenantId, failed.to || failed.customerPhone, error, {
      metaMessageId, sentAt: failed.acceptedAt || failed.lastAttemptAt || failed.sentAt || failed.createdAt
    });
  }
  if (inboxOperations.length) {
    const affected = await InboxMessage.find({
      tenantId, direction: "out", metaMessageId: { $in: inboxOperations.map(operation => operation.updateOne.filter.metaMessageId) }
    }).select("_id conversationId status").lean();
    // Publish the stored status, not the raw provider event (which may be late).
    for (const message of affected) await publishInboxUpdated(tenantId, {
      action: "status_updated", conversationId: String(message.conversationId),
      messageId: String(message._id), status: message.status
    });
  }
}

// Reduce a Cloud API inbound message object to a short, displayable summary.
function describeIncomingMessage(message = {}) {
  const type = message.type || "text";

  if (type === "text") {
    return { type, text: message.text?.body || "", caption: "" };
  }

  if (type === "button") {
    return { type, text: message.button?.text || "", caption: "" };
  }

  if (type === "interactive") {
    const interactive = message.interactive || {};
    const reply = interactive.button_reply || interactive.list_reply || {};
    return { type, text: reply.title || reply.description || "", caption: "" };
  }

  if (["image", "video", "document", "audio", "sticker"].includes(type)) {
    const media = message[type] || {};
    const caption = media.caption || media.filename || "";
    return { type, text: caption, caption: `[${type}]` };
  }

  if (type === "location") {
    const location = message.location || {};
    return { type, text: location.name || location.address || "Shared location", caption: "[location]" };
  }

  if (type === "contacts") {
    return { type, text: "Shared a contact card", caption: "[contact]" };
  }

  if (type === "reaction") {
    const emoji = message.reaction?.emoji || "";
    return { type, text: emoji ? `Reacted ${emoji}` : "Reaction", caption: "[reaction]" };
  }

  // Meta labels a message `type: "unsupported"` (error 131051) when the
  // customer sent something the Cloud API cannot forward (polls, view-once,
  // newer client features, etc.). Meta strips the content entirely — there is
  // no text or media id to recover — and usually reports the subtype as
  // literally "unknown", so its own error title ("Message type unknown") tells
  // an inbox agent nothing actionable. Show them what to do instead; the
  // machine-readable code is preserved separately via describeMessageError().
  if (type === "unsupported") {
    const subtype = String(message.unsupported?.type || "").trim().toLowerCase();
    const namedSubtype = subtype && subtype !== "unknown" ? ` (${subtype})` : "";
    return {
      type,
      text: "",
      caption: `Unsupported message${namedSubtype} — WhatsApp could not forward this content. Ask the customer to resend it as text or media.`
    };
  }

  return { type, text: message.text?.body || "", caption: `[${type}]` };
}

// Meta attaches an `errors` array to any message it could not fully deliver.
// Keep the machine-readable detail (code + Meta's own wording + the unsupported
// subtype) so these can be aggregated and triaged later — the inbox bubble only
// ever shows the human sentence, so without this the code is lost.
function describeMessageError(message = {}) {
  const err = Array.isArray(message.errors) ? message.errors[0] : null;
  if (!err) return "";

  const parts = [];
  if (err.code) parts.push(`code ${err.code}`);
  const detail = err.error_data?.details || err.message || err.title || "";
  if (detail) parts.push(detail);
  const subtype = message.unsupported?.type;
  if (subtype) parts.push(`unsupported.type=${subtype}`);

  return parts.join(" | ").slice(0, 1000);
}

function buildPreviewText(summary) {
  if (summary.text) return summary.text.slice(0, 1000);
  if (summary.caption) return summary.caption;
  return "";
}

async function resolveInboundContact(tenantId, phone, profileName) {
  const erased = await require("../models/SuppressionEntry").exists({ tenantId,
    recipientHash: require("./privacy.service").suppressionHash(tenantId, phone) });
  const update = {
    $setOnInsert: {
      tenantId,
      phone,
      name: profileName || phone,
      source: "whatsapp_inbound",
      status: erased ? "opted_out" : "active",
      optIn: {
        // An enquiry opens the service window; it does not grant marketing consent.
        status: false,
        proof: "Inbound enquiry only; no business-initiated opt-in recorded",
        capturedAt: new Date()
      }
    }
  };

  return Contact.findOneAndUpdate(
    { tenantId, phone },
    update,
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  ).lean();
}

async function storeConversationMessage(tenantId, customerPhone, contact, profileName, wabaId, phoneNumberId, messageData) {
  const session = await mongoose.startSession();
  let result = null;
  try {
    await session.withTransaction(async () => {
      result = null;
      if (await InboxMessage.exists({ tenantId, metaMessageId: messageData.metaMessageId }).session(session)) return;
      let conversation = await Conversation.findOne({ tenantId, customerPhone }).session(session);
      if (!conversation) conversation = new Conversation({ tenantId, customerPhone, lastMessageAt: messageData.sentAt });
      conversation.contactId = contact?._id;
      if (profileName) conversation.customerName = profileName;
      if (wabaId) conversation.wabaId = wabaId;
      if (phoneNumberId) conversation.phoneNumberId = phoneNumberId;
      if (messageData.sentAt >= conversation.lastMessageAt) {
        conversation.lastMessageAt = messageData.sentAt;
        conversation.lastMessageText = (messageData.text || messageData.mediaCaption || "").slice(0, 1000);
        conversation.lastDirection = messageData.direction;
      }
      if (messageData.direction === "in") {
        conversation.automationSequence = Number(conversation.automationSequence || 0) + 1;
        conversation.unreadCount += 1;
        if (!conversation.lastInboundAt || messageData.sentAt > conversation.lastInboundAt) conversation.lastInboundAt = messageData.sentAt;
      }
      const [inboxMessage] = await InboxMessage.create([{
        tenantId, conversationId: conversation._id, contactId: contact?._id, customerPhone, ...messageData
      }], { session });
      conversation.lastStoredMessageId = inboxMessage._id;
      await conversation.save({ session });
      if (messageData.direction === "in") {
        await automationQueue.enqueueInbound({ tenantId, conversationId: conversation._id,
          inboundMessageId: inboxMessage._id, text: messageData.text, receivedAt: messageData.sentAt, sequence: conversation.automationSequence }, session);
      } else {
        // Business-app messages constitute human takeover, committed with the echo.
        await Conversation.updateOne({ _id: conversation._id, tenantId }, { $set: {
          "automationControl.held": true, "automationControl.changedAt": new Date(),
          "automationControl.throughSequence": conversation.automationSequence || 0,
          "automation.status": "handoff", "automation.routeTo": "human_agent", "automation.updatedAt": new Date()
        } }, { session });
      }
      result = { conversation, inboxMessage };
    });
    return result;
  } catch (error) {
    if (error.code === 11000 && await InboxMessage.exists({ tenantId, metaMessageId: messageData.metaMessageId })) return null;
    throw error;
  } finally { await session.endSession(); }
}

async function processInboundMessages(tenantId, value = {}, wabaId, phoneNumberId, isStopping) {
  const messages = Array.isArray(value.messages) ? value.messages : [];
  if (!messages.length) return;

  const profiles = Array.isArray(value.contacts) ? value.contacts : [];
  const profileByWaId = new Map(
    profiles.map((profile) => [String(profile.wa_id || ""), profile.profile?.name || ""])
  );

  for (const message of messages) {
    const fromPhone = String(message.from || "").replace(/^\+/, "").trim();
    const metaMessageId = message.id || "";
    if (!fromPhone || !metaMessageId) continue;

    // Skip duplicates Meta may redeliver.
    const existing = await InboxMessage.findOne({ tenantId, metaMessageId }).select("_id").lean();
    if (existing) continue;

    const summary = describeIncomingMessage(message);
    const previewText = buildPreviewText(summary);
    const profileName = profileByWaId.get(fromPhone) || "";
    const sentAt = message.timestamp
      ? new Date(Number(message.timestamp) * 1000)
      : new Date();

    let contact = await resolveInboundContact(tenantId, fromPhone, profileName);
    if (/^(stop|unsubscribe|opt[ -]?out|stop all|बंद)$/iu.test(summary.text.trim())) {
      contact = await require("./contact.service").suppressContact(tenantId, { phone: fromPhone, status: "opted_out", reason: "Customer requested WhatsApp opt-out" });
    }

    const stored = await storeConversationMessage(tenantId, fromPhone, contact, profileName, wabaId, phoneNumberId, {
      direction: "in", type: summary.type, text: summary.text, mediaCaption: summary.caption,
      error: describeMessageError(message), metaMessageId, status: "received", sentAt
    });
    if (!stored) continue;
    const { conversation, inboxMessage } = stored;

    await publishInboxUpdated(tenantId, {
      action: "message_received",
      conversationId: String(conversation._id),
      messageId: String(inboxMessage._id),
      customerPhone: fromPhone,
      lastMessageAt: sentAt
    });

    try {
      await automationService.runAutomationForInboundMessage({
        tenantId,
        conversationId: conversation._id,
        inboundMessageId: inboxMessage._id,
        receivedAt: sentAt,
        text: summary.text
      }, isStopping);
    } catch (error) {
      console.error("Chatbot automation failed:", error.message);
    }
  }
}

// Upsert a contact touched by a business-app echo. Unlike an inbound reply,
// a business-initiated message is NOT proof of opt-in, so we don't claim it.
async function resolveEchoContact(tenantId, phone, name) {
  const erased = await require("../models/SuppressionEntry").exists({ tenantId,
    recipientHash: require("./privacy.service").suppressionHash(tenantId, phone) });
  return Contact.findOneAndUpdate(
    { tenantId, phone },
    {
      $setOnInsert: {
        tenantId,
        phone,
        name: name || phone,
        source: "whatsapp_coexistence",
        status: erased ? "opted_out" : "active"
      }
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  ).lean();
}

// Coexistence: messages the business sends from the WhatsApp Business app are
// mirrored to the webhook as `smb_message_echoes`. Store them as outbound
// inbox messages so the InterCon inbox reflects the full conversation.
async function processMessageEchoes(tenantId, value = {}, wabaId, phoneNumberId) {
  const echoes = Array.isArray(value.message_echoes) ? value.message_echoes : [];
  if (!echoes.length) return;

  for (const echo of echoes) {
    // In an echo, `from` is the business number and `to` is the customer.
    const customerPhone = String(echo.to || "").replace(/^\+/, "").trim();
    if (!customerPhone) continue;
    const type = echo.type || "text";

    // The business deleted a message from the app.
    if (type === "revoke") {
      const originalId = echo.revoke?.original_message_id;
      if (originalId) {
        const updated = await InboxMessage.findOneAndUpdate(
          { tenantId, metaMessageId: originalId },
          { $set: { revoked: true, text: "", mediaCaption: "", type: "revoke" } }
        ).select("_id conversationId");
        if (updated) await publishInboxUpdated(tenantId, { action: "message_updated", conversationId: String(updated.conversationId), messageId: String(updated._id) });
      }
      continue;
    }

    // The business edited a message from the app.
    if (type === "edit") {
      const originalId = echo.edit?.original_message_id;
      if (originalId) {
        const edited = describeIncomingMessage(echo.edit?.message || {});
        const updated = await InboxMessage.findOneAndUpdate(
          { tenantId, metaMessageId: originalId },
          { $set: { edited: true, type: edited.type, text: edited.text, mediaCaption: edited.caption } }
        ).select("_id conversationId");
        if (updated) await publishInboxUpdated(tenantId, { action: "message_updated", conversationId: String(updated.conversationId), messageId: String(updated._id) });
      }
      continue;
    }

    const metaMessageId = echo.id || "";
    if (!metaMessageId) continue;

    // Skip duplicates Meta may redeliver.
    const existing = await InboxMessage.findOne({ tenantId, metaMessageId }).select("_id").lean();
    if (existing) continue;

    const summary = describeIncomingMessage(echo);
    const previewText = buildPreviewText(summary);
    const sentAt = echo.timestamp
      ? new Date(Number(echo.timestamp) * 1000)
      : new Date();

    const contact = await resolveEchoContact(tenantId, customerPhone, "");

    const stored = await storeConversationMessage(tenantId, customerPhone, contact, "", wabaId, phoneNumberId, {
      direction: "out", type: summary.type, text: summary.text, mediaCaption: summary.caption,
      error: describeMessageError(echo), metaMessageId, status: "sent", sentAt
    });
    if (stored) {
      await publishInboxUpdated(tenantId, { action: "message_sent", conversationId: String(stored.conversation._id), messageId: String(stored.inboxMessage._id) });
    }
  }
}

async function processPhoneNameUpdate(tenantId, value = {}) {
  const requestedName = value.requested_verified_name || value.verified_name || "";

  if (!tenantId) throw new HttpError(400, "Workspace is required for phone updates");
  const filter = { _id: tenantId };

  await Tenant.findOneAndUpdate(
    filter,
    {
      $set: {
        ...(requestedName ? { "meta.verifiedName": requestedName } : {}),
        ...(value.decision ? { "meta.displayNameDecision": value.decision } : {}),
        ...(value.rejection_reason ? { "meta.displayNameRejectionReason": value.rejection_reason } : {})
      }
    }
  );
}

async function processStoredEvent(event, isStopping) {
  const entry = { id: event.wabaId };
  const change = event.payload;
  const { tenant, wabaId, phoneNumberId } = await resolveTenant(entry, change);
  const eventType = extractEventType(change);

  if (tenant && !event.tenantId) {
    await WebhookEvent.updateOne({ _id: event._id }, { $set: { tenantId: tenant._id, eventType } });
  }
  if (tenant && eventType === "message_template_status_update") {
    await processTemplateStatus(tenant._id, change.value || {});
  }
  if (tenant && eventType === "phone_number_name_update") {
    await processPhoneNameUpdate(tenant._id, change.value || {});
  }
  if (tenant && change.value?.statuses?.length) {
    await processMessageStatuses(tenant._id, change.value.statuses);
  }
  if (tenant && change.value?.messages?.length) {
    await processInboundMessages(tenant._id, change.value, wabaId, phoneNumberId, isStopping);
  }
  if (tenant && change.value?.message_echoes?.length) {
    await processMessageEchoes(tenant._id, change.value, wabaId, phoneNumberId);
  }
}

function eventKey(entry, change) {
  return crypto.createHash("sha256")
    .update(String(entry.id || ""))
    .update("\0")
    .update(JSON.stringify(change))
    .digest("hex");
}

async function enqueueMetaWebhook(req) {
  verifyMetaSignature(req);

  const payload = req.body;
  const entries = payload.entry || [];
  const events = [];

  for (const entry of entries) {
    const changes = entry.changes || [];
    for (const change of changes) {
      const value = change.value || {};
      events.push({
        provider: "meta",
        eventKey: eventKey(entry, change),
        object: payload.object,
        eventType: extractEventType(change),
        wabaId: entry.id || value.waba_id,
        phoneNumberId: value.metadata?.phone_number_id || value.phone_number_id,
        payload: change,
        status: "queued",
        nextAttemptAt: new Date()
      });
    }
  }

  if (!events.length) return { queued: 0 };
  try {
    const inserted = await WebhookEvent.insertMany(events, { ordered: false });
    return { queued: inserted.length };
  } catch (error) {
    if (error?.code === 11000 || error?.writeErrors?.every((item) => item.code === 11000)) {
      return { queued: error.insertedDocs?.length || 0 };
    }
    throw error;
  }
}

async function claimNextWebhookEvent(workerId) {
  const now = new Date();
  const stale = new Date(Date.now() - env.webhookQueueLockMs);
  return WebhookEvent.findOneAndUpdate(
    {
      $or: [
        { status: { $in: ["queued", "retry"] }, nextAttemptAt: { $lte: now } },
        { status: "processing", lockedAt: { $lt: stale } }
      ]
    },
    {
      $set: {
        status: "processing",
        lockedAt: now,
        lockedBy: workerId
      }
    },
    { returnDocument: "after", sort: { nextAttemptAt: 1, createdAt: 1 } }
  ).lean();
}

async function processNextWebhookEvent(workerId, isStopping = () => false) {
  if (isStopping()) return null;
  const event = await claimNextWebhookEvent(workerId);
  if (!event) return null;

  const attempts = Number(event.attempts || 0) + 1;
  try {
    await processStoredEvent(event, isStopping);
    await WebhookEvent.updateOne(
      { _id: event._id, lockedBy: workerId },
      {
        $set: {
          status: "processed",
          attempts,
          error: "",
          lockedAt: null,
          lockedBy: ""
        }
      }
    );
    return { action: "processed", eventId: event._id };
  } catch (error) {
    const dead = attempts >= 10;
    const base = Math.min(1000 * (2 ** Math.max(0, attempts - 1)), 10 * 60 * 1000);
    const delay = base + Math.floor(Math.random() * Math.max(100, base * 0.25));
    await WebhookEvent.updateOne(
      { _id: event._id, lockedBy: workerId },
      {
        $set: {
          status: dead ? "dead" : "retry",
          attempts,
          nextAttemptAt: new Date(Date.now() + delay),
          error: String(error.message || "Webhook processing failed").slice(0, 500),
          lockedAt: null,
          lockedBy: ""
        }
      }
    );
    return { action: dead ? "dead" : "retry", eventId: event._id };
  }
}

module.exports = {
  processInboundMessages,
  processPhoneNameUpdate,
  processMessageStatuses,
  getMetaWebhookSetup,
  verifyMetaChallenge,
  enqueueMetaWebhook,
  processNextWebhookEvent
};
