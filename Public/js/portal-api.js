/* Customer portal API transport. All reusable data lives in this document. */
function createPortalApi({ fetcher = fetch, timeoutMs = 30000, mutationTimeoutMs = 180000,
  onLimited = () => {}, openChannel = () => null } = {}) {
  const cache = new Map();
  const pending = new Map();
  const active = new Set();
  const cooldowns = new Map();
  const revisions = new Map();
  let identity = "";
  let expectedAccount = "";
  let session = 0;
  let channel;
  const clone = data => typeof structuredClone === "function" ? structuredClone(data) : JSON.parse(JSON.stringify(data));

  function resource(path) {
    if (path === "/api/meta/facebook-sdk-config") return "sdk";
    if (path.startsWith("/api/meta/")) return "meta";
    return path.split("/")[2];
  }

  function ttl(url, data) {
    switch (url.pathname) {
      case "/api/meta/facebook-sdk-config": return 300000;
      case "/api/meta/onboarding":
      case "/api/developer/api-keys":
      case "/api/templates":
      case "/api/templates/approved":
      case "/api/contacts/segments": return 60000;
      case "/api/billing": return 30000;
      case "/api/contacts": return (!url.searchParams.has("after") && !data?.nextCursor) ? 60000 : 0;
      case "/api/messages": return url.search === "?limit=25" ? 20000 : 0;
      default: return 0;
    }
  }

  function invalidate(...resources) {
    for (const name of resources) {
      revisions.set(name, (revisions.get(name) || 0) + 1);
      for (const [key, entry] of cache) if (entry.resource === name) cache.delete(key);
      for (const entry of active) {
        if (entry.read && entry.resource === name) entry.controller.abort();
      }
    }
  }

  function setIdentity(tenantId, userId) {
    const next = tenantId && userId ? JSON.stringify([tenantId, userId]) : "";
    if (next === identity && next) return;
    session++;
    identity = next;
    expectedAccount = next ? tenantId + ":" + userId : "";
    channel?.close();
    channel = next ? openChannel(next) : null;
    channel?.addEventListener("message", event => {
      const names = event.data;
      if (Array.isArray(names) && names.length <= 4 && names.every(name => typeof name === "string" && /^[a-z]+$/.test(name))) {
        invalidate(...names);
      }
    });
    for (const entry of active) entry.controller.abort();
    cache.clear();
    pending.clear();
    cooldowns.clear();
    revisions.clear();
  }

  function mutationResources(path, method) {
    if (method === "GET" && path !== "/api/meta/phone/status") return [];
    if (path === "/api/meta/onboarding-session" || path.endsWith("/bulk-preview") || path.endsWith("/bulk-recipients")) return [];
    if (path.startsWith("/api/meta/")) return ["meta", "billing", "templates", "messages"];
    if (path.startsWith("/api/messages/")) return ["messages", "billing"];
    if (path.startsWith("/api/inbox/")) {
      if (path.endsWith("/read")) return [];
      return path.endsWith("/reply") ? ["inbox", "billing"] : ["inbox"];
    }
    if (path.startsWith("/api/contacts")) return ["contacts", "inbox"];
    return [resource(path)];
  }

  function buckets(path, method) {
    const specific = "request:" + method + ":" + path;
    if (path.startsWith("/api/v1/")) return ["public-api", specific];
    if (method === "GET" && path.startsWith("/api/inbox/")) return ["inbox-read", specific];
    if (method === "POST" && path === "/api/media") return ["general", "media-upload", specific];
    return ["general", specific];
  }

  function limited(until) {
    const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
    const wait = seconds < 60 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`;
    const error = new Error(`Too many requests. Please try again in about ${wait}.`);
    error.status = 429;
    error.retryAt = until;
    onLimited(error);
    return error;
  }

  function retryDelay(headers, attempt) {
    const retryAfter = headers.get("Retry-After")?.trim();
    const date = headers.get("Date");
    const retryMs = retryAfter && (/^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - (Date.parse(date) || Date.now()));
    const rateLimit = headers.get("RateLimit") || "";
    const reset = Number(headers.get("RateLimit-Reset"));
    const exhausted = Array.from(rateLimit.matchAll(/;\s*r=0\s*;\s*t=(\d+)/g), match => Number(match[1]));
    const resetMs = Math.max(0, ...exhausted, Number.isFinite(reset) ? reset : 0) * 1000;
    const serverDelay = Math.max(Number.isFinite(retryMs) ? retryMs : 0, resetMs);
    return (serverDelay || Math.min(60000, 1000 * 2 ** attempt)) + 150 + Math.random() * 350;
  }

  async function run(url, init, entry, retryable) {
    const signal = entry.controller.signal;
    const path = url.pathname;
    const relevant = buckets(path, init.method);
    let retried = false;
    while (true) {
      if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      const now = Date.now();
      const states = relevant.map(key => cooldowns.get(key)).filter(Boolean);
      const blockedUntil = Math.max(0, ...states.map(state => state.probing ? Math.max(state.until, now + 1000) : state.until));
      if (blockedUntil > now) throw limited(blockedUntil);
      states.forEach(state => { state.probing = true; });
      let response, data, timer;
      const deadline = new AbortController();
      let timedOut = false;
      const cancelFetch = () => deadline.abort();
      signal.addEventListener("abort", cancelFetch, { once: true });
      try {
        timer = setTimeout(() => { timedOut = true; deadline.abort(); }, entry.timeoutMs);
        response = await fetcher(url.pathname + url.search, { ...init, signal: deadline.signal });
        data = await response.json().catch(error => {
          if (signal.aborted || deadline.signal.aborted) throw error;
          return {};
        });
      } catch (error) {
        if (timedOut) {
          throw new Error(entry.read ? "The request timed out. Please refresh and try again." : "The request timed out. Check whether it completed before trying again.");
        }
        throw error;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancelFetch);
        states.forEach(state => { state.probing = false; });
      }
      if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (response.status !== 429) {
        for (const key of relevant) {
          if (states.includes(cooldowns.get(key))) cooldowns.delete(key);
        }
        if (response.ok) return data;
        const error = new Error(data?.message || "Request failed");
        error.status = response.status;
        error.details = data?.details || data?.error || null;
        error.sessionInvalid = response.headers.get("X-InterCon-Session-Invalid") === "1";
        throw error;
      }

      const reported = response.headers.get("X-InterCon-Rate-Bucket");
      const key = relevant.includes(reported) ? reported
        : !reported && (response.headers.has("Retry-After") || response.headers.has("RateLimit")) ? relevant[0] : relevant.at(-1);
      const previous = cooldowns.get(key);
      const attempt = previous?.until > now ? previous.attempt : (previous?.attempt || 0) + 1;
      const duration = retryDelay(response.headers, attempt);
      const until = Math.max(previous?.until || 0, Date.now() + duration);
      cooldowns.set(key, { attempt, until, probing: false });
      const error = limited(until);
      if (!retryable || retried || previous || duration > 2000) throw error;
      retried = true;
      await new Promise(resolve => {
        const wake = () => {
          clearTimeout(wait);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        const wait = setTimeout(wake, Math.max(0, until - Date.now()));
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }

  function request(path, options = {}) {
    const { fresh = false, signal, timeoutMs: customTimeout, ...init } = options;
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin) throw new Error("Unexpected API origin");
    const method = (init.method || "GET").toUpperCase();
    const affected = mutationResources(url.pathname, method);
    const read = method === "GET" && !affected.length;
    const requestTimeout = customTimeout ?? (read ? timeoutMs : mutationTimeoutMs);
    const headers = new Headers(init.headers);
    if (!(init.body instanceof FormData) && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (expectedAccount) headers.set("X-InterCon-Account", expectedAccount);
    const reusable = Boolean(identity && read
      && !signal && !init.headers && Object.keys(init).every(key => key === "method"));
    const key = JSON.stringify([identity, url.pathname, url.search, requestTimeout]);
    const existing = cache.get(key);
    const name = resource(url.pathname);
    const revision = revisions.get(name);
    const current = pending.get(key);
    // An explicit refresh can join a matching network read already underway.
    if (reusable && current && !current.controller.signal.aborted) return current.promise.then(clone);
    if (reusable && !fresh && existing?.until > Date.now()) return Promise.resolve(clone(existing.data));
    if (fresh) cache.delete(key);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    const entry = { controller, resource: name, read, timeoutMs: requestTimeout };
    const requestSession = session;
    let sent = false;
    entry.promise = run(url, { credentials: "include", ...init, method, headers }, entry, entry.read && affected.length === 0)
      .then(data => {
        sent = true;
        if (session !== requestSession || (reusable && revisions.get(name) !== revision)) throw new DOMException("Request cancelled", "AbortError");
        const lifetime = reusable ? ttl(url, data) : 0;
        if (lifetime) {
          if (cache.size >= 32) cache.delete(cache.keys().next().value);
          cache.set(key, { data, until: Date.now() + lifetime, resource: name });
        }
        return data;
      }).catch(error => {
        sent = error.status !== 429;
        throw error;
      }).finally(() => {
        if (sent && affected.length && session === requestSession) {
          invalidate(...affected);
          channel?.postMessage(affected);
        }
        signal?.removeEventListener("abort", cancel);
        active.delete(entry);
        if (pending.get(key) === entry) pending.delete(key);
      });
    active.add(entry);
    if (reusable) pending.set(key, entry);
    return reusable ? entry.promise.then(clone) : entry.promise;
  }

  function availableAt(path) {
    return Math.max(0, ...buckets(path, "GET").map(key => cooldowns.get(key)?.until || 0));
  }

  return { request, setIdentity, invalidate, availableAt, revision: path => [session, revisions.get(resource(path)) || 0].join(":") };
}

if (typeof module !== "undefined") module.exports = createPortalApi;
