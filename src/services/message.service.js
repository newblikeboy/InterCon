const MessageBatch = require("../models/MessageBatch");
const Contact = require("../models/Contact");
const ContactSegment = require("../models/ContactSegment");
const Message = require("../models/Message");
const MediaAsset = require("../models/MediaAsset");
const Template = require("../models/Template");
const Tenant = require("../models/Tenant");
const RecipientUsage = require("../models/RecipientUsage");
const mongoose = require("mongoose");
const crypto = require("crypto");
const env = require("../config/env");
const HttpError = require("../utils/httpError");
const { isMetaSampleTemplate } = require("./template.service");
const { requirePlatformAccess, sendWhatsAppWithAccess } = require("./platformAccess.service");
const { acquireSlot, releaseDailyRecipient, reserveDailyRecipient } = require("./distributedLimit.service");
const { lookup: privateLookup } = require("../utils/privateData");
const { fetchWithPolicy } = require("../utils/httpClient");

const wabaSendHealthCache = new Map();
const WABA_SEND_HEALTH_TTL_MS = 30 * 1000;
let nextHealthCacheSweep = 0;
let lastStaleRecoveryAt = 0;
const MESSAGE_REPORT_STATUSES = new Set(["queued", "scheduled", "processing", "accepted", "sent", "delivered", "read", "failed", "uncertain", "cancelled"]);

function normalizeVariables(variables) {
  if (Array.isArray(variables)) {
    return variables.map((value) => String(value).trim()).filter(Boolean);
  }

  return String(variables || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function normalizePhone(phone) {
  const digits = String(phone || "").replace(/[^\d+]/g, "").replace(/^\+/, "").trim();

  if (/^[6-9]\d{9}$/.test(digits)) {
    return `91${digits}`;
  }

  return digits;
}

function normalizeSingleTag(tags, fallback = "") {
  const normalized = (Array.isArray(tags) ? tags : String(tags || fallback).split(","))
    .map((tag) => String(tag).trim())
    .filter(Boolean);
  const latestTag = normalized.at(-1);
  return latestTag ? [latestTag] : [];
}

function isMetaProvided555Number(value) {
  return /^\+?1\s*555[\s-]?/i.test(String(value || ""));
}

function buildTemplateComponents(message, template = {}) {
  const variables = message.variables || [];
  const components = [];

  if (template.headerType && template.headerType !== "none") {
    components.push({
      type: "header",
      parameters: [{
        type: template.headerType,
        [template.headerType]: {
          ...(message.metaMediaId ? { id: message.metaMediaId } : { link: message.mediaUrl })
        }
      }]
    });
  }

  if (template.category === "authentication") {
    components.push(
      {
        type: "body",
        parameters: [
          {
            type: "text",
            text: variables[0]
          }
        ]
      },
      {
        type: "button",
        sub_type: "url",
        index: "0",
        parameters: [
          {
            type: "text",
            text: variables[0]
          }
        ]
      }
    );
    return components;
  }

  if (variables.length) {
    components.push({
      type: "body",
      parameters: variables.map((value) => ({
        type: "text",
        text: value
      }))
    });
  }
  return components.length ? components : undefined;
}

function assertSendMediaCompatible(asset, headerType) {
  if (!asset || asset.mediaType !== headerType) {
    throw new HttpError(400, `Choose a ${headerType} from the Media Library for this template`);
  }
  const valid = headerType === "image"
    ? ["image/jpeg", "image/png"].includes(asset.mimeType)
    : headerType === "document"
      ? asset.mimeType === "application/pdf"
      : ["video/mp4", "video/3gpp"].includes(asset.mimeType);
  if (!valid) {
    throw new HttpError(400, headerType === "image"
      ? "WhatsApp image headers require a JPG or PNG asset"
      : headerType === "document"
        ? "WhatsApp document headers require a PDF asset"
        : "WhatsApp video headers require an MP4 or 3GP asset");
  }
  const maximumBytes = headerType === "image" ? 5 * 1024 * 1024 : headerType === "document" ? 100 * 1024 * 1024 : 16 * 1024 * 1024;
  if (Number(asset.bytes || 0) > maximumBytes) {
    throw new HttpError(400, `WhatsApp ${headerType} headers must be ${headerType === "image" ? "5" : headerType === "document" ? "100" : "16"} MB or smaller`);
  }
}

function assertTemplateParameterCount(template, variables) {
  if (!Number.isInteger(template.parameterCount)) return;

  const expectedCount = template.parameterCount;
  if (variables.length === expectedCount) return;

  throw new HttpError(
    400,
    `Template "${template.name}" expects ${expectedCount} body parameter${expectedCount === 1 ? "" : "s"}, but ${variables.length} ${variables.length === 1 ? "was" : "were"} provided.`,
    {
      code: "TEMPLATE_PARAMETER_COUNT_MISMATCH",
      expectedCount,
      providedCount: variables.length,
      templateName: template.name,
      language: template.language
    }
  );
}

function personalizeVariables(variables, contact) {
  return variables.map((value) => String(value).replace(
    /\{\{\s*(?:contact\.)?(name|phone|email|city|tag)\s*\}\}/gi,
    (match, field) => {
      const normalizedField = field.toLowerCase();
      if (normalizedField === "tag") return String(contact?.tags?.[0] || "");
      return String(contact?.[normalizedField] || "");
    }
  ));
}

function hasResolvedTemplateVariables(variables, contact) {
  return personalizeVariables(variables, contact).every((value) => String(value).trim());
}

async function resolveTemplateSendContext(tenantId, body = {}, options = {}) {
  await requirePlatformAccess(tenantId);

  const templateName = String(body.templateName || body.template_name || "").trim();
  const language = String(body.language || "").trim();
  const variables = normalizeVariables(body.variables ?? body.parameters ?? body.templateParams);

  if (!templateName) {
    throw new HttpError(400, "Approved template is required");
  }
  if (isMetaSampleTemplate(templateName)) {
    throw new HttpError(400, "Meta's hello_world sample template can only be sent from public test numbers. Create and use your own approved template for this WhatsApp number.", { code: 131058 });
  }

  const templateFilter = {
    tenantId,
    name: templateName,
    status: "approved"
  };
  if (language) templateFilter.language = language;

  const [tenant, template] = await Promise.all([
    Tenant.findById(tenantId).select("+meta.accessToken"),
    Template.findOne(templateFilter).select("name language category status body parameterCount headerType headerMediaId mediaMode").lean()
  ]);

  if (!template) {
    throw new HttpError(400, language
      ? `Select a Meta-approved template for language ${language}`
      : "Select a Meta-approved template");
  }
  if (!options.perRecipientVariables) {
    assertTemplateParameterCount(template, variables);
  }

  let mediaAsset = null;
  if (!options.skipMedia && template.headerType && template.headerType !== "none") {
    const mediaId = String(body.mediaId || body.media_id || (template.mediaMode === "unique" ? "" : template.headerMediaId) || "").trim();
    if (!mediaId) {
      throw new HttpError(400, `This template requires a ${template.headerType} from the Media Library`);
    }
    mediaAsset = await MediaAsset.findOne({ tenantId, mediaId }).select("+recipientHash").lean();
    assertSendMediaCompatible(mediaAsset, template.headerType);
    require("./media.service").assertTemplateMediaMode(mediaAsset, template);
    if (require("./metaMedia.service").isMeta(mediaAsset)) require("./metaMedia.service").assertAvailable(mediaAsset, tenant);
  }

  const accessToken = tenant?.getMetaAccessToken();
  if (!tenant?.meta?.phoneNumberId || !accessToken) {
    throw new HttpError(409, "Connect WhatsApp first. Phone number ID and Meta access token are required before sending messages.");
  }

  return {
    tenant,
    template,
    templateName,
    language: language || template.language || "en",
    variables: options.perRecipientVariables ? [] : variables,
    mediaAsset
  };
}

function assertTemplatePermission(contact, template, mediaPurpose) {
  if (template.category === "marketing" && contact.optIn?.scope === "service_only") throw new HttpError(400, "Service-only permission does not allow marketing messages");
  if (contact.reportOnlyOptIn && mediaPurpose !== "patient_report") throw new HttpError(403, "This recipient's permission covers patient reports only");
}

function buildQueuedMessage(context, tenantId, contact, extra = {}) {
  assertTemplatePermission(contact, context.template, context.mediaAsset?.purpose);
  if (context.mediaAsset) require("./media.service").assertReportRecipient(context.mediaAsset, contact, context.template);
  return {
    tenantId,
    contactId: contact._id,
    to: contact.phone,
    wabaId: context.tenant.meta.wabaId,
    phoneNumberId: context.tenant.meta.phoneNumberId,
    templateName: context.templateName,
    language: context.language,
    variables: personalizeVariables(context.variables, contact),
    ...(context.mediaAsset ? {
      mediaId: context.mediaAsset.mediaId,
      mediaType: context.mediaAsset.mediaType,
      ...(context.mediaAsset.storageProvider === "meta" ? { metaMediaId: context.mediaAsset.metaMediaId } : { mediaUrl: context.mediaAsset.secureUrl })
    } : {}),
    status: "queued",
    nextAttemptAt: new Date(),
    maxAttempts: env.messageQueueMaxRetries,
    ...extra
  };
}

function normalizeBulkSelection(body = {}) {
  const contactIds = [...new Set(
    (Array.isArray(body.contactIds) ? body.contactIds : [])
      .map((value) => String(value).trim())
      .filter(Boolean)
  )];
  const groupIds = [...new Set(
    (Array.isArray(body.groupIds) ? body.groupIds : [])
      .map((value) => String(value).trim())
      .filter(Boolean)
  )];

  if (!contactIds.length && !groupIds.length) {
    throw new HttpError(400, "Select at least one contact or group");
  }
  if ([...contactIds, ...groupIds].some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    throw new HttpError(400, "One or more selected contacts or groups are invalid");
  }
  return { contactIds, groupIds };
}

async function resolveBulkRecipients(tenantId, body = {}) {
  const { contactIds, groupIds } = normalizeBulkSelection(body);
  const groups = groupIds.length
    ? await ContactSegment.find({ tenantId, _id: { $in: groupIds } }).select("_id tag name").lean()
    : [];
  if (groups.length !== groupIds.length) {
    throw new HttpError(400, "One or more selected groups no longer exist");
  }

  const recipientClauses = [];
  if (contactIds.length) recipientClauses.push({ _id: { $in: contactIds } });
  const groupTags = groups.map((group) => group.tag).filter(Boolean);
  if (groupTags.length) recipientClauses.push({ tags: { $in: groupTags } });

  const selectedContacts = await Contact.find({
    tenantId,
    $or: recipientClauses
  }).select("_id name phone status optIn reportOnlyOptIn tags").lean();
  const eligibleContacts = selectedContacts.filter(
    (contact) => contact.status === "active" && contact.optIn?.status
  );
  if (!eligibleContacts.length) {
    throw new HttpError(400, "No active opted-in contacts were found in this selection");
  }
  if (eligibleContacts.length > 500) {
    throw new HttpError(400, "A bulk send can include at most 500 eligible contacts");
  }

  const foundDirectIds = new Set(selectedContacts.map((contact) => String(contact._id)));
  const missingDirectCount = contactIds.filter((id) => !foundDirectIds.has(id)).length;
  return {
    contactIds,
    groupIds,
    selectedContacts,
    eligibleContacts,
    missingDirectCount,
    ineligibleCount: selectedContacts.length - eligibleContacts.length
  };
}

function buildRecipientVariableMap(rows, expectedCount) {
  if (!expectedCount) return new Map();
  if (expectedCount > 10) {
    throw new HttpError(400, "Bulk CSV sending supports templates with a maximum of 10 variables");
  }
  if (!Array.isArray(rows) || !rows.length) {
    throw new HttpError(400, "Upload recipient variable data keyed by phone number");
  }
  if (rows.length > 1000) {
    throw new HttpError(400, "Recipient variable data can contain at most 1000 rows");
  }

  const variableMap = new Map();
  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const phone = normalizePhone(row?.phone);
    const variables = Array.isArray(row?.variables)
      ? row.variables.map((value) => String(value ?? "").trim())
      : [];
    if (!/^\d{11,15}$/.test(phone)) {
      throw new HttpError(400, `Variable row ${rowNumber} has an invalid phone number`);
    }
    if (variableMap.has(phone)) {
      throw new HttpError(400, `Phone ${phone} appears more than once in the variable data`);
    }
    if (variables.length !== expectedCount || variables.some((value) => !value)) {
      throw new HttpError(400, `Variable row ${rowNumber} must contain all ${expectedCount} template values`);
    }
    if (variables.some((value) => value.length > 300)) {
      throw new HttpError(400, `Variable row ${rowNumber} contains a value longer than 300 characters`);
    }
    variableMap.set(phone, variables);
  });
  return variableMap;
}

async function listBulkRecipients(tenantId, body = {}) {
  const result = await resolveBulkRecipients(tenantId, body);
  return {
    contacts: result.eligibleContacts.map((contact) => ({
      id: String(contact._id),
      name: contact.name,
      phone: contact.phone
    })),
    eligibleCount: result.eligibleContacts.length,
    skippedCount: result.ineligibleCount + result.missingDirectCount
  };
}

function renderTemplateBody(body, variables) {
  return String(body || "").replace(/\{\{\s*(\d+)\s*\}\}/g, (match, position) => (
    variables[Number(position) - 1] ?? match
  ));
}

async function previewBulkTemplateMessages(tenantId, body = {}) {
  const templateName = String(body.templateName || body.template_name || "").trim();
  const language = String(body.language || "").trim();
  if (!templateName) throw new HttpError(400, "Select an approved template");

  const templateFilter = { tenantId, name: templateName, status: "approved" };
  if (language) templateFilter.language = language;
  const [template, recipients] = await Promise.all([
    Template.findOne(templateFilter).select("name language category body parameterCount headerType").lean(),
    resolveBulkRecipients(tenantId, body)
  ]);
  if (!template) throw new HttpError(400, "The selected template is not approved or no longer exists");

  const expectedVariableCount = Number(template.parameterCount || 0);
  const recipientVariableMap = buildRecipientVariableMap(body.recipientVariables, expectedVariableCount);
  const tags = [...new Set(recipients.eligibleContacts.flatMap((contact) => contact.tags || []).filter(Boolean))];
  const segments = tags.length
    ? await ContactSegment.find({ tenantId, tag: { $in: tags } }).select("name tag").lean()
    : [];
  const groupByTag = new Map(segments.map((segment) => [segment.tag, segment.name]));
  const selectedPhones = new Set(recipients.eligibleContacts.map((contact) => normalizePhone(contact.phone)));

  const rows = recipients.eligibleContacts.map((contact) => {
    const phone = normalizePhone(contact.phone);
    const variables = expectedVariableCount ? recipientVariableMap.get(phone) || [] : [];
    const matched = !expectedVariableCount || variables.length === expectedVariableCount;
    const tag = contact.tags?.[0] || "";
    return {
      contactId: String(contact._id),
      phone,
      name: contact.name || "",
      group: groupByTag.get(tag) || "",
      tag,
      variables,
      matched,
      finalMessage: matched ? renderTemplateBody(template.body, variables) : ""
    };
  });

  return {
    template: {
      name: template.name,
      language: template.language,
      category: template.category,
      headerType: template.headerType || "none",
      parameterCount: expectedVariableCount
    },
    rows,
    summary: {
      selectedCount: rows.length,
      matchedCount: rows.filter((row) => row.matched).length,
      missingCount: rows.filter((row) => !row.matched).length,
      unmatchedVariableRowCount: [...recipientVariableMap.keys()].filter((phone) => !selectedPhones.has(phone)).length,
      skippedContactCount: recipients.ineligibleCount + recipients.missingDirectCount
    }
  };
}

async function assertWabaCanSendTemplates(tenant, accessToken) {
  if (!tenant?.meta?.wabaId || !accessToken) return;

  const now = Date.now();
  if (now >= nextHealthCacheSweep) {
    nextHealthCacheSweep = now + WABA_SEND_HEALTH_TTL_MS;
    for (const [key, entry] of wabaSendHealthCache) {
      if (entry.expiresAt <= now) wabaSendHealthCache.delete(key);
    }
  }
  const cacheKey = String(tenant.meta.wabaId);
  const cached = wabaSendHealthCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.promise;
  }

  const promise = fetchWabaCanSendTemplates(tenant, accessToken).catch((error) => {
    if (wabaSendHealthCache.get(cacheKey)?.promise === promise) wabaSendHealthCache.delete(cacheKey);
    throw error;
  });

  wabaSendHealthCache.set(cacheKey, {
    expiresAt: now + WABA_SEND_HEALTH_TTL_MS,
    promise
  });

  return promise;
}

async function fetchWabaCanSendTemplates(tenant, accessToken) {
  const response = await fetchWithPolicy(`https://graph.facebook.com/${env.metaGraphApiVersion}/${tenant.meta.wabaId}?fields=health_status`, {
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    }
  });
  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.error) {
    throw new HttpError(response.status || 400, data.error?.message || "Unable to verify WABA health before sending", data.error || data);
  }

  const entities = data.health_status?.entities || [];
  const wabaEntity = entities.find((entity) => String(entity.entity_type || "").toUpperCase() === "WABA");
  const paymentError = wabaEntity?.errors?.find((error) => {
    const description = `${error.error_description || ""} ${error.possible_solution || ""}`.toLowerCase();
    return description.includes("payment method") || description.includes("payment");
  });

  if (paymentError) {
    wabaSendHealthCache.delete(String(tenant.meta.wabaId));
    throw new HttpError(403, paymentError.possible_solution || "Add a valid payment method in WhatsApp Manager before sending template messages.", paymentError);
  }
}

function parseMessageReportDate(value, fieldName, endOfDay = false) {
  const raw = String(value || "").trim();
  if (!raw) return null;

  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? `${raw}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`
    : raw;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid date`);
  }
  return date;
}

function parseMessagePagination(query = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(Math.max(1, Number.parseInt(query.limit, 10) || 25), 100);
  return {
    page,
    limit,
    skip: (page - 1) * limit
  };
}

function buildMessageFilter(tenantId, query = {}) {
  const filter = { tenantId };

  const status = String(query.status || "").trim().toLowerCase();
  if (status && status !== "all") {
    if (!MESSAGE_REPORT_STATUSES.has(status)) {
      throw new HttpError(400, "Message status filter is invalid");
    }
    filter.status = status === "delivered" ? { $in: ["delivered", "read"] } : status;
  }

  if (query.to || query.phone || query.mobile) {
    filter.to = normalizePhone(query.to || query.phone || query.mobile);
  }

  if (query.from || query.to_date || query.until) {
    filter.createdAt = {};
    const from = parseMessageReportDate(query.from, "From date");
    const to = parseMessageReportDate(query.to_date || query.until, "To date", true);
    if (from) filter.createdAt.$gte = from;
    if (to) filter.createdAt.$lte = to;
    if (from && to && from > to) {
      throw new HttpError(400, "From date must be before or equal to To date");
    }
  }

  return filter;
}

async function listMessages(tenantId, query = {}) {
  const limit = Math.min(Number(query.limit) || 100, 500);
  return Message.find(buildMessageFilter(tenantId, query)).sort({ createdAt: -1 }).limit(limit).lean();
}

async function listMessagesPage(tenantId, query = {}) {
  const filter = buildMessageFilter(tenantId, query);
  const { page, limit, skip } = parseMessagePagination(query);
  const [messages, total] = await Promise.all([
    Message.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Message.countDocuments(filter)
  ]);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return {
    messages,
    pagination: {
      page,
      limit,
      total,
      totalPages,
      hasPrevious: page > 1,
      hasNext: page < totalPages
    }
  };
}

async function getMessage(tenantId, messageId) {
  const clauses = [{ metaMessageId: messageId }];
  if (mongoose.Types.ObjectId.isValid(messageId)) {
    clauses.push({ _id: messageId });
  }

  const message = await Message.findOne({ tenantId, $or: clauses }).lean();

  if (!message) {
    throw new HttpError(404, "Message not found");
  }

  return message;
}

function summarizeMessages(messages = []) {
  return messages.reduce((summary, message) => {
    const status = message.status || "queued";
    summary.total += 1;
    summary[status] = (summary[status] || 0) + 1;
    return summary;
  }, {
    total: 0,
    queued: 0,
    scheduled: 0,
    processing: 0,
    accepted: 0,
    sent: 0,
    delivered: 0,
    read: 0,
    failed: 0,
    uncertain: 0
  });
}

async function resolveContact(tenantId, body, { reportOnlyOptIn = false } = {}) {
  const contactId = body.contactId || body.contact_id;
  if (contactId) {
    if (!mongoose.Types.ObjectId.isValid(contactId)) {
      throw new HttpError(400, "Contact ID is invalid");
    }

    const contact = await Contact.findOne({ _id: contactId, tenantId }).select("phone name email city tags status optIn reportOnlyOptIn").lean();
    if (!contact) {
      throw new HttpError(404, "Contact not found");
    }
    return contact;
  }

  const phone = normalizePhone(body.phone || body.mobile || body.whatsapp_number || body.to);
  if (!phone) {
    throw new HttpError(400, "Contact or customer phone number is required");
  }

  if (!/^\d{11,15}$/.test(phone)) {
    throw new HttpError(400, "Customer WhatsApp number must include country code, for example 919210699076");
  }

  const optInValue = body.optIn ?? body.opt_in ?? body.consent;
  if (await require("../models/SuppressionEntry").exists({ tenantId, recipientHash: require("./privacy.service").suppressionHash(tenantId, phone) })) throw new HttpError(403, "This recipient was erased. Fresh verified permission must be recorded before messaging resumes");
  const hasOptIn = optInValue === true || ["true", "yes", "1"].includes(String(optInValue).trim().toLowerCase());
  if (!hasOptIn) {
    throw new HttpError(400, "Customer WhatsApp opt-in is required before sending");
  }
  const capturedAt = body.optInAt || body.opt_in_at ? new Date(body.optInAt || body.opt_in_at) : new Date();
  if (!Number.isFinite(capturedAt.getTime()) || capturedAt.getTime() > Date.now() + 300000) throw new HttpError(400, "Consent date must be valid and cannot be in the future");
  const consentScope = body.consentScope || body.consent_scope || "business_messages";
  if (!["business_messages", "service_only"].includes(consentScope)) throw new HttpError(400, "Choose a valid consent scope");

  return Contact.findOneAndUpdate(
    { tenantId, phone },
    {
      $setOnInsert: {
        tenantId,
        phone,
        name: String(body.name || body.customer_name || body.customerName || phone).trim(),
        email: body.email || "",
        city: body.city || "",
        source: body.source || "api",
        tags: normalizeSingleTag(body.tags, "api"),
        ...(reportOnlyOptIn ? { reportOnlyOptIn: true, createdAt: capturedAt, updatedAt: capturedAt } : {}),
        optIn: {
          status: true,
          proof: body.optInProof || body.opt_in_proof || body.proof || "Client API declaration: permission obtained; evidence retained by the client",
          purpose: reportOnlyOptIn ? "WhatsApp patient report delivery" : body.consentPurpose || "WhatsApp business messages requested by the client",
          noticeVersion: body.consentNoticeVersion || "",
          scope: consentScope,
          capturedAt
        },
        status: "active"
      }
    },
    { returnDocument: "after", upsert: true, setDefaultsOnInsert: true, timestamps: !reportOnlyOptIn }
  ).lean();
}

function getIdempotencyKey(body = {}) {
  return String(body.idempotencyKey || body.idempotency_key || body.requestId || body.request_id || "").trim();
}

function buildMetaMessagePayload(message, template) {
  const payload = {
    messaging_product: "whatsapp",
    to: message.to.replace(/^\+/, ""),
    type: "template",
    template: {
      name: template.name,
      language: {
        code: message.language || template.language || "en"
      }
    }
  };

  const components = buildTemplateComponents(message, template);
  if (components) {
    payload.template.components = components;
  }

  return payload;
}

function getMetaSendErrorMessage(metaError = {}, tenant = {}) {
  if (Number(metaError.code) === 133010) {
    return "Phone number is not registered for WhatsApp Cloud API. Register the connected phone number before sending messages.";
  }

  if (Number(metaError.code) === 131058) {
    return "Meta's hello_world sample template can only be sent from public test numbers. Create and use your own approved template for this WhatsApp number.";
  }

  if (Number(metaError.code) === 131037) {
    return isMetaProvided555Number(tenant.meta?.displayPhoneNumber)
      ? "Meta blocked this send because the sender is a Meta-provided +1 555 number without an approved display name. Use your own business phone number, or change/submit the 555 number display name in WhatsApp Manager and wait for approval."
      : "Meta blocked this send because the sender display name still needs approval. Check the phone number display name status in WhatsApp Manager, then refresh and retry.";
  }

  return metaError.message || "Meta message send failed";
}

function isRetryableMetaError(statusCode, metaError = {}) {
  const code = Number(metaError.code);
  return statusCode >= 500
    || [1, 2, 4, 17, 32, 613, 130429, 131048, 131056, 131057].includes(code);
}

function getRetryDelayMs(attempts) {
  const baseDelayMs = 30 * 1000;
  const maxDelayMs = 30 * 60 * 1000;
  const base = Math.min(baseDelayMs * Math.max(1, 2 ** Math.max(0, attempts - 1)), maxDelayMs);
  return base + Math.floor(Math.random() * Math.max(1000, base * 0.2));
}

async function sendTemplateMessage(tenantId, body = {}) {
  const idempotencyKey = getIdempotencyKey(body);
  const context = await resolveTemplateSendContext(tenantId, body);

  if (idempotencyKey) {
    const existingMessage = await Message.findOne({ tenantId, idempotencyKey }).lean();
    if (existingMessage) {
      return {
        queued: true,
        message: existingMessage
      };
    }
  }

  const contact = await resolveContact(tenantId, body);

  if (contact.status !== "active" || !contact.optIn?.status) {
    throw new HttpError(400, "Only active opted-in contacts can receive WhatsApp messages");
  }
  if (!hasResolvedTemplateVariables(context.variables, contact)) {
    throw new HttpError(400, "This contact is missing data required by the selected template variable mapping");
  }

  let message;
  try {
    message = await Message.create({
      ...buildQueuedMessage(context, tenantId, contact),
      ...(idempotencyKey ? { idempotencyKey } : {})
    });
  } catch (error) {
    if (error?.code === 11000 && idempotencyKey) {
      message = await Message.findOne({ tenantId, idempotencyKey });
    } else {
      throw error;
    }
  }

  return {
    queued: true,
    message
  };
}

function bulkRequestHash(body) {
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().filter(key => !["idempotencyKey", "idempotency_key", "requestId", "request_id"].includes(key)).map(key => [key, canonical(value[key])]));
    return value;
  }
  return crypto.createHash("sha256").update(JSON.stringify(canonical(body))).digest("hex");
}

async function sendTemplateMessages(tenantId, body = {}) {
  const key = getIdempotencyKey(body);
  if (!key || key.length > 160) throw new HttpError(400, "A unique idempotency key of 1 to 160 characters is required for a bulk send.");
  const requestHash = bulkRequestHash(body);
  function previousResult(batch) {
    if (batch.result?.privacyErased) throw new HttpError(410, "This request result was removed following a privacy request; the original request will not be sent again");
    if (batch.requestHash !== requestHash) throw new HttpError(409, "This request key was already used with different message details.");
    return { ...batch.result, idempotent: true };
  }
  const previous = await MessageBatch.findOne({ tenantId, key }).lean();
  if (previous) return previousResult(previous);
  const context = await resolveTemplateSendContext(tenantId, body, { perRecipientVariables: true });
  if (context.template.mediaMode === "unique") throw new HttpError(400, "Unique Media templates require one recipient's file per delivery; use the Unique Media send flow");
  const recipients = await resolveBulkRecipients(tenantId, body);
  const expectedVariableCount = Number(context.template.parameterCount || 0);
  const recipientVariableMap = buildRecipientVariableMap(body.recipientVariables, expectedVariableCount);
  const sendableContacts = expectedVariableCount
    ? recipients.eligibleContacts.filter((contact) => recipientVariableMap.has(normalizePhone(contact.phone)))
    : recipients.eligibleContacts;
  const missingVariableCount = recipients.eligibleContacts.length - sendableContacts.length;
  if (!sendableContacts.length) {
    throw new HttpError(400, "No selected contact has a matching phone row in the recipient variable data");
  }
  if (missingVariableCount) {
    throw new HttpError(
      400,
      `${missingVariableCount} selected recipient${missingVariableCount === 1 ? " does" : "s do"} not have a matching phone row in the variable data`,
      { code: "RECIPIENT_VARIABLE_ROWS_MISSING", missingVariableCount }
    );
  }
  const selectedPhones = new Set(recipients.selectedContacts.map((contact) => normalizePhone(contact.phone)));
  const unmatchedVariableRowCount = [...recipientVariableMap.keys()]
    .filter((phone) => !selectedPhones.has(phone))
    .length;
  const batchId = `BATCH-${crypto.randomUUID()}`;
  const queuedMessages = sendableContacts.map((contact) => ({
    _id: new mongoose.Types.ObjectId(),
    ...buildQueuedMessage(context, tenantId, contact, {
      batchId,
      variables: expectedVariableCount ? recipientVariableMap.get(normalizePhone(contact.phone)) : []
    })
  }));
  const result = {
    batchId,
    requestedContactCount: recipients.contactIds.length,
    requestedGroupCount: recipients.groupIds.length,
    selectedCount: recipients.selectedContacts.length + recipients.missingDirectCount,
    queuedCount: queuedMessages.length,
    skippedCount: recipients.ineligibleCount + recipients.missingDirectCount + missingVariableCount,
    missingVariableCount, unmatchedVariableRowCount,
    messageIds: queuedMessages.map(message => String(message._id))
  };
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await MessageBatch.create([{ tenantId, key, requestHash, result }], { session });
      await Message.insertMany(queuedMessages, { session, ordered: true });
    });
    return result;
  } catch (error) {
    if (error.code === 11000) {
      const existing = await MessageBatch.findOne({ tenantId, key }).lean();
      if (existing) return previousResult(existing);
    }
    throw error;
  } finally { await session.endSession(); }

}

async function hasDailyUniqueCapacity(message) {
  if (!env.whatsappDailyUniqueLimit || env.whatsappDailyUniqueLimit <= 0) {
    return { allowed: true, newlyReserved: false };
  }

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const sentStatuses = ["accepted", "sent", "delivered", "read"];
  const key = `${message.tenantId}:${message.phoneNumberId}`;
  const distributed = await reserveDailyRecipient(key, message.to, env.whatsappDailyUniqueLimit);
  if (distributed) return distributed;

  let existing = await RecipientUsage.findOne({
    tenantId: message.tenantId,
    phoneNumberId: message.phoneNumberId,
    recipient: message.to,
    lastAcceptedAt: { $gte: since }
  }).select("_id").lean();

  if (!existing) {
    const historical = await Message.exists({
      tenantId: message.tenantId,
      phoneNumberId: message.phoneNumberId,
      to: message.to,
      status: { $in: sentStatuses },
      acceptedAt: { $gte: since }
    });
    if (historical) {
      existing = await RecipientUsage.findOneAndUpdate(
        { tenantId: message.tenantId, phoneNumberId: message.phoneNumberId, recipient: message.to },
        { $set: { lastAcceptedAt: new Date() } },
        { upsert: true, returnDocument: "after" }
      ).lean();
    }
  }

  if (existing) return { allowed: true, newlyReserved: false };
  const count = await RecipientUsage.countDocuments({
    tenantId: message.tenantId,
    phoneNumberId: message.phoneNumberId,
    lastAcceptedAt: { $gte: since }
  });
  if (count >= env.whatsappDailyUniqueLimit) return { allowed: false, newlyReserved: false };

  await RecipientUsage.findOneAndUpdate(
    { tenantId: message.tenantId, phoneNumberId: message.phoneNumberId, recipient: message.to },
    { $set: { lastAcceptedAt: new Date() } },
    { upsert: true, returnDocument: "after" }
  );
  return { allowed: true, newlyReserved: true };
}

async function getSendSlotDelayMs(message) {
  const phoneInterval = Math.ceil(1000 / Math.max(0.1, Number(env.whatsappDefaultMps || 1)));
  const phoneDelay = await acquireSlot(`phone:${message.phoneNumberId}`, phoneInterval);
  const pairDelay = env.whatsappPairMinIntervalMs > 0
    ? await acquireSlot(`pair:${message.phoneNumberId}:${privateLookup(message.to, "redis.pair")}`, env.whatsappPairMinIntervalMs)
    : 0;
  return Math.max(phoneDelay, pairDelay);
}

function updateOwnedMessage(message, fields) {
  return Message.updateOne(
    { _id: message._id, status: "processing", lockedBy: message.lockedBy },
    { $set: fields, ...(fields.status && { $unset: { dispatchStartedAt: "" } }) }
  ).then(result => result.matchedCount === 1);
}

async function rescheduleMessage(message, delayMs, error = "") {
  const nextAttemptAt = new Date(Date.now() + Math.max(delayMs, 1000));
  if (!await updateOwnedMessage(message, {
    status: "scheduled", nextAttemptAt, lockedAt: null, lockedBy: "", ...(error ? { error } : {})
  })) return null;

  return {
    action: "scheduled",
    messageId: message._id,
    nextAttemptAt
  };
}

async function failMessage(message, error, metaError = {}) {
  if (!await updateOwnedMessage(message, {
    status: "failed", error, metaErrorCode: metaError.code ? String(metaError.code) : "", lockedAt: null, lockedBy: ""
  })) return null;

  return {
    action: "failed",
    messageId: message._id,
    phoneNumberId: message.phoneNumberId,
    error
  };
}

async function markMessageUncertain(message, error) {
  if (!await updateOwnedMessage(message, { status: "uncertain", error, lockedAt: null, lockedBy: "" })) return null;
  return {
    action: "uncertain",
    messageId: message._id,
    phoneNumberId: message.phoneNumberId,
    error
  };
}

async function acceptMessage(message, metaResponse = {}, trialReservationToken) {
  const metaMessageId = metaResponse.messages?.[0]?.id || "";
  if (!await updateOwnedMessage(message, {
    status: "accepted", metaMessageId, acceptedAt: new Date(),
    ...(trialReservationToken ? { trialReservationToken } : {}), lockedAt: null, lockedBy: "", error: ""
  })) return null;
  try {
    await RecipientUsage.findOneAndUpdate(
      { tenantId: message.tenantId, phoneNumberId: message.phoneNumberId, recipient: message.to },
      { $set: { lastAcceptedAt: new Date() } },
      { upsert: true }
    );
  } catch (error) {
    // The accepted Message is the durable source for recipient-usage recovery.
    // Bookkeeping failure must never repeat a successful provider delivery.
    console.error("Recipient usage update failed for accepted message", String(message._id), error.message);
  }

  return {
    action: "accepted",
    messageId: message._id,
    phoneNumberId: message.phoneNumberId,
    metaMessageId
  };
}

async function claimNextQueuedMessage(workerId, isStopping) {
  const now = new Date();
  const staleLockCutoff = new Date(Date.now() - env.messageQueueLockMs);
  const staleClaim = { status: "processing", lockedAt: { $lt: staleLockCutoff } };
  // Legacy claims without a dispatch field retain their conservative recovery.
  const attempted = [
    { dispatchStartedAt: { $type: "date" } },
    { dispatchStartedAt: { $exists: false }, lastAttemptAt: { $exists: true } }
  ];

  if (Date.now() - lastStaleRecoveryAt > 10000) {
    lastStaleRecoveryAt = Date.now();
    await Message.updateMany(
      {
        ...staleClaim,
        $or: attempted
      },
      {
        $set: {
          status: "uncertain",
          error: "Worker stopped after starting provider delivery. Automatic retry was suppressed to prevent a duplicate message.",
          lockedAt: null,
          lockedBy: ""
        },
        $unset: { dispatchStartedAt: "" }
      }
    );
  }

  if (isStopping()) return null;
  return Message.findOneAndUpdate(
    {
      $or: [
        {
          status: { $in: ["queued", "scheduled"] },
          nextAttemptAt: { $lte: now }
        },
        {
          ...staleClaim,
          $nor: attempted
        }
      ]
    },
    {
      $set: {
        status: "processing",
        lockedAt: new Date(),
        lockedBy: `${workerId.slice(0, 80)}:${crypto.randomUUID()}`,
        dispatchStartedAt: null
      }
    },
    {
      returnDocument: "after",
      sort: { nextAttemptAt: 1, createdAt: 1 }
    }
  ).lean();
}

async function processQueuedMessage(message) {
  const [tenant, template, contact] = await Promise.all([
    Tenant.findById(message.tenantId).select("+meta.accessToken"),
    Template.findOne({
      tenantId: message.tenantId,
      name: message.templateName,
      language: message.language,
      status: "approved"
    }).select("name language category status body parameterCount headerType mediaMode").lean(),
    Contact.findOne({ tenantId: message.tenantId, phone: message.to }).select("_id phone status optIn reportOnlyOptIn").lean()
  ]);

  if (!tenant) {
    return failMessage(message, "Tenant not found for queued message.");
  }
  await requirePlatformAccess(message.tenantId, { tenant });
  if (!contact || contact.status !== "active" || !contact.optIn?.status) {
    return failMessage(message, "Recipient is no longer active and opted in. Message was not sent.");
  }
  if (await require("../models/SuppressionEntry").exists({ tenantId: message.tenantId,
    recipientHash: require("./privacy.service").suppressionHash(message.tenantId, message.to) })) {
    return failMessage(message, "Recipient erasure suppression remains active. Message was not sent.");
  }
  if (String(message.phoneNumberId) !== String(tenant.meta?.phoneNumberId)) {
    return failMessage(message, "The connected sending number changed after this message was queued.");
  }

  const accessToken = tenant.getMetaAccessToken();
  if (!tenant.meta?.phoneNumberId || !accessToken) {
    return failMessage(message, "Connect WhatsApp first. Phone number ID and Meta access token are required before sending messages.");
  }

  if (!template) {
    return failMessage(message, `Template "${message.templateName}" is not approved for language ${message.language}.`);
  }

  if (template.headerType && template.headerType !== "none" && !message.mediaId) {
    return failMessage(message, `Template "${message.templateName}" requires a ${template.headerType}, but this queued message has no media.`);
  }

  const asset = message.mediaId
    ? await MediaAsset.findOne({ tenantId: message.tenantId, mediaId: message.mediaId }).select("+recipientHash").lean()
    : null;
  if (message.mediaId && !asset) return failMessage(message, "The attached media was removed before delivery");
  try {
    assertTemplatePermission(contact, template, asset?.purpose);
    if (asset) {
      require("./media.service").assertTemplateMediaMode(asset, template);
      require("./media.service").assertReportRecipient(asset, contact, template);
      if (require("./media.service").isRecipientMedia(asset)) {
        await MediaAsset.updateOne({ _id: asset._id }, { $max: { lastProcessedAt: new Date() } });
        await require("../models/SecurityAudit").create({ tenantId: message.tenantId, action: "report.delivery.attempt", resourceId: asset.mediaId });
      }
      if (require("./metaMedia.service").isMeta(asset)) {
        require("./metaMedia.service").assertAvailable(asset, tenant);
        message.metaMediaId = asset.metaMediaId;
        message.mediaUrl = undefined;
      } else {
        message.metaMediaId = undefined;
        message.mediaUrl = require("./media.service").downloadUrl(asset);
      }
    }
  } catch (error) { return failMessage(message, error.message); }
  const capacity = await hasDailyUniqueCapacity(message);
  if (!capacity.allowed) {
    return rescheduleMessage(
      message,
      15 * 60 * 1000,
      `Daily unique customer limit reached for this phone. Message will retry automatically. Current safety limit: ${env.whatsappDailyUniqueLimit}.`
    );
  }

  const sendSlotDelayMs = await getSendSlotDelayMs(message);
  if (sendSlotDelayMs > 0) {
    return rescheduleMessage(message, sendSlotDelayMs, "Waiting for the provider-safe send rate.");
  }

  await assertWabaCanSendTemplates(tenant, accessToken);

  const attempts = Number(message.attempts || 0) + 1;
  const dispatchStartedAt = new Date();
  // Fence the provider request before it can consume quota or send a message.
  // A different worker may have reclaimed a slow preflight.
  if (!await updateOwnedMessage(message, {
    attempts, lastAttemptAt: dispatchStartedAt, dispatchStartedAt, lockedAt: dispatchStartedAt,
    wabaId: tenant.meta.wabaId, phoneNumberId: tenant.meta.phoneNumberId
  })) return null;

  let response, metaResponse, trialReservationToken;
  try {
    ({ response, metaResponse, trialReservationToken } = await sendWhatsAppWithAccess(message.tenantId, message.to, `https://graph.facebook.com/${env.metaGraphApiVersion}/${tenant.meta.phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(buildMetaMessagePayload(message, template))
    }));
  } catch (error) {
    if (["UPSTREAM_TIMEOUT", "UPSTREAM_UNAVAILABLE"].includes(error.details?.code)) {
      return markMessageUncertain(
        message,
        "Meta delivery outcome is unknown. Automatic retry was suppressed to prevent a duplicate message."
      );
    }
    throw error;
  }

  if (!response.ok || metaResponse.error) {
    const metaError = metaResponse.error || {};
    const errorMessage = getMetaSendErrorMessage(metaError, tenant);

    if (isRetryableMetaError(response.status, metaError) && attempts < message.maxAttempts) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const delay = Number.isFinite(retryAfter) && retryAfter >= 0
        ? Math.min(retryAfter * 1000, 30 * 60 * 1000)
        : getRetryDelayMs(attempts);
      return rescheduleMessage(message, delay, errorMessage);
    }

    if (capacity.newlyReserved) {
      await releaseDailyRecipient(`${message.tenantId}:${message.phoneNumberId}`, message.to);
      await RecipientUsage.deleteOne({
        tenantId: message.tenantId,
        phoneNumberId: message.phoneNumberId,
        recipient: message.to
      });
    }
    return failMessage(message, errorMessage, metaError);
  }

  // Once the provider accepts delivery, only local bookkeeping may be retried.
  // Leave the processing lock for stale recovery if even the uncertainty write fails.
  message.providerAccepted = true;
  if (!metaResponse.messages?.[0]?.id) {
    return markMessageUncertain(message, "Provider returned success without a message reference. Review before retrying.");
  }
  return acceptMessage(message, metaResponse, trialReservationToken);
}

async function processNextQueuedMessage(workerId, isStopping = () => false) {
  if (isStopping()) return null;
  const message = await claimNextQueuedMessage(workerId, isStopping);
  if (!message) return null;

  try {
    return await processQueuedMessage(message);
  } catch (error) {
    if (message.providerAccepted) {
      return markMessageUncertain(message, "Provider accepted delivery, but saving the result failed. Do not resend automatically.");
    }
    if (error.details?.code === "INTERCON_TRIAL_BUSY") {
      return rescheduleMessage(message, 15000, error.message);
    }
    const attempts = Number(message.attempts || 0) + 1;
    const errorDetails = error.details || {};
    if (!await updateOwnedMessage(message, { attempts, lastAttemptAt: new Date() })) return null;

    if (isRetryableMetaError(error.statusCode || 500, errorDetails) && attempts < Number(message.maxAttempts || env.messageQueueMaxRetries)) {
      return rescheduleMessage(message, getRetryDelayMs(attempts), error.message);
    }

    if ((!error.statusCode || error.statusCode >= 500) && attempts < Number(message.maxAttempts || env.messageQueueMaxRetries)) {
      return rescheduleMessage(message, getRetryDelayMs(attempts), error.message);
    }

    return failMessage(message, error.message, errorDetails);
  }
}

module.exports = {
  resolveContact, resolveTemplateSendContext, assertSendMediaCompatible, assertTemplatePermission, hasResolvedTemplateVariables,
  buildMetaMessagePayload,
  getMessage,
  listBulkRecipients,
  listMessages,
  listMessagesPage,
  previewBulkTemplateMessages,
  processNextQueuedMessage,
  summarizeMessages,
  sendTemplateMessage,
  sendTemplateMessages
};
