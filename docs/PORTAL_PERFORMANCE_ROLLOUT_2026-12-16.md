# InterCon dashboard performance and rollout

Implementation and local verification for the 15 December 2026 production incident.

## Incident and confirmed causes

The production evidence shows the 300-request General API bucket reached zero at 11:26:44 AM IST. The two /api/templates responses and the zero-remaining header support that conclusion. The operator increased production to 600 requests per 900 seconds. This release uses the existing environment-driven configuration.

The 306 requests were aggregated by public IP. They include Inbox GETs and Pathology session calls, which use independent limiter namespaces in the incident baseline. The source audit cannot attribute all 306 requests to a single General API bucket or establish whether the two observed IPs used one account.

| Source and execution path | Confirmed behavior and change |
| --- | --- |
| Public/js/customer-portal.js, startup and showPortalView | The same sidebar anchors were registered by the sidebar loop and the all-hash-anchor loop. Each listener called showPortalView and the view loader. A single delegated handler now resolves the route, and selecting the active route leaves its data initialization intact. |
| Customer portal, onPortalViewShown and startup | The Home and Setup markup contains launcher cards. Opening either screen fetched onboarding, full billing with payment history, the contact collection, templates, recent sends and developer keys. That work now happens in the views that consume it. The obsolete recent-send fetch is gated on a mounted history or counter target. |
| Customer portal, loadAuthenticatedProfile | Feature reads and the initial unread check started before the portal knew the signed-in user and tenant. The profile now establishes the session before feature data loads. A transient profile failure offers a retry and avoids a reload loop through the landing page. A restored browser history page establishes a new session before showing account data. Source has one profile bootstrap per portal load. The 17 production /api/auth/me requests alone cannot identify a same-page duplicate. |
| Customer portal, loadFacebookSdk and loadMetaOnboardingSession | The dashboard fetched SDK configuration on every full startup, and each visit to either connection view created another server-side signup session. Both resources are now prepared when a connection view needs them. One preparation per document can run at a time, and the unused state is reused while valid. A fresh state is acquired near expiry. The popup still opens from the user gesture. SDK failures can be retried. |
| Customer portal, loadBilling, loadContacts, loadGroups, loadTemplates, loadApprovedTemplates, loadApiKeys | Navigation reissued identical GETs, including approved templates used by multiple views and recipient delivery. Equivalent in-flight reads can now share a request, and eligible successful results have short endpoint-specific lifetimes. Full and summary billing keep distinct cache entries. Authoritative server actions continue to enforce plan and tenant access. |
| Customer portal, template library search | The debounce could fire after leaving the view. While a previous request was pending, a new search could be dropped. Leaving cancels the timer and outstanding browse request. A changed search supersedes the previous one. |
| Customer portal, pollInboxUnread, pollInboxView, WebSocket handlers | The rail badge started a REST check independently of the socket-open refresh and then ran every 30 seconds outside Inbox, including hidden tabs. Entering Inbox started a REST list load on each duplicate route event and ran a 15-second list timer even with a healthy socket. One scheduler now serializes its work, prioritizes WebSocket-triggered changes, pauses in hidden tabs and reconciles on foreground or reconnect. A healthy socket uses 60-second Inbox and 120-second badge fallback intervals. Without a healthy socket the fallback intervals are 15 and 30 seconds. Opening another thread cancels the earlier detail read. |
| Public/js/admin-portal.js, showView and loadRecords | Admin Overview loaded a hidden records table at startup. Operational alerts and revenue chart drill-downs sent an unfiltered list request followed by a filtered one. Records now load on entry with the filters already applied. Superseded table requests are cancelled. |
| Landing, privacy, admin Pathology, and the desktop integration | The landing countdown is a UI timer. Landing session checks run on entry and restored navigation. Privacy and admin Pathology requests are initiated by entry, filters, pagination, or user actions. The customer JavaScript has no caller for /api/v1/pathology/session. The source reviewed here does not establish how often the separately deployed desktop client calls that route. |

## Request handling and freshness

| Data | Customer portal policy |
| --- | --- |
| Profile | Fetch once for a new document and retain the authenticated profile in memory. A restored or switched session clears the previous state and establishes identity again. |
| Meta SDK configuration | Five-minute response lifetime. A successfully initialized SDK is reused for that document. |
| Billing and payment history | 30 seconds on navigation. Explicit refresh bypasses the cached response. Payment creation and verification invalidate billing. Verification renders the returned plan immediately and reloads payment history when its view is open. |
| Developer API key metadata, templates, approved templates, onboarding, contact segments | 60 seconds. Successful edits, deletes, setup and key changes invalidate dependent reads. Key creation secrets stay in the existing one-time display. Local storage carries an opaque account-change signal. A same-account BroadcastChannel carries resource names for invalidation. |
| Contacts | 60 seconds for a complete first page. Larger listings fetch cursor pages and reject a traversal invalidated by a concurrent change. |
| Inbox, report searches, template catalogue | Fresh reads. Incoming messages and visible delivery-status ticks continue through the existing WebSocket. The server remains the source of unread counts and read acknowledgements. |

The GET cache is memory-only and bounded to 32 entries. Reuse requires a verified portal account, the exact URL and query, the same timeout and the default request options. Reads with custom headers or independent cancellation signals go directly to the transport. A customer request also sends its expected workspace and user IDs. Authentication rejects a request if its valid cookie now belongs to a different account. Hidden tabs pause duplicate scheduled traffic. Two simultaneously visible tabs can make independent reads.

The transport uses 30-second read and 180-second mutation deadlines, with caller overrides for individual operations. An aborted or timed-out mutation can still finish on the server. No mutation is automatically retried. Recipient media sends retain their existing idempotency key. HTTP 429 handling uses Retry-After in either standard form, exhausted RateLimit reset values, and bounded exponential backoff with jitter when needed. A short wait can trigger one automatic retry of a safe read. Longer waits leave the page usable and allow a view refresh after cooldown. The first request after a cooldown probes that limiter before other reads proceed.

## Security and observability

- The ingress layer still controls proxy trust. Local integration tests verified Express loopback trust and last-hop forwarded IP selection, anonymous IPv6 subnet handling, separate users and tenants on a shared IP, and one authenticated bucket across source addresses. Signed-cookie verification is reused during the same request. Session version and tenant membership are still checked before protected actions.
- Authenticated profile, session and logout calls now use the signed account bucket. Credential entry routes, password routes and native Pathology authentication retain their existing IP or account protections. Category quotas and Redis key namespaces are unchanged. Webhooks, media upload and public API limits remain independent where previously configured. The media concurrency limiter now uses a server-generated lease ID distinct from the externally supplied request ID.
- A quota rejection logs an event directly from its limiter handler, before the normal application logger if necessary. Application and concurrency 429s log from the error handler. The event includes the UTC timestamp, request ID, HTTP method, path with unrecognized segments replaced, HMAC fingerprints of effective IP, user and tenant, limiter name, quota, remaining and reset time where available. Concurrency reset time is unknown because the current operation can release its slot early. Each process emits up to 120 detailed records per minute and a suppression total beyond that. Metrics count each rejection regardless of the log cap.
- Source inspection confirms Redis stores are selected when REDIS_URL is present and use fixed per-policy prefixes. The disposable Redis integration test exercises shared quotas across two Express instances. Production PM2 store sharing, proxy/firewall ingress and the actual PM2 environment are operational checks on the droplet.

## Benchmark and regression results

The initial intercepted-browser baseline identified 170 requests and a median of 57 overlapping duplicates. The comparison below uses a separate controlled benchmark. It ran the same 15-minute virtual-clock itinerary three times per revision in Chromium against local Express and a seeded disposable MongoDB replica set. The baseline was commit 9e402d5. Both runs used the same isolated 600-request quota, the same synthetic data and a simulated WebSocket notification channel. All API responses in the measured itinerary succeeded. Provider calls were blocked. Values are medians across the three runs.

| Metric | Before | After |
| --- | ---: | ---: |
| Dashboard startup API requests | 10 | 2 |
| API requests over the 15-minute itinerary | 168 | 30 |
| Requests in the General limiter namespace | 132 | 19 |
| Overlapping requests with the same method, path and query | 70 | 0 |
| Browser time to profile ready | 429 ms | 388 ms |
| Browser time to profile and unread badge ready | 434 ms | 420 ms |
| Browser-observed API response p50 during the itinerary | 77 ms | 40 ms |
| MongoDB read commands | 261 | 45 |
| MongoDB write commands | 85 | 17 |
| API process CPU time per itinerary | 1,688 ms | 470 ms |
| API process RSS at the end of the itinerary | 172 MiB | 155 MiB |
| Redis command volume | Unmeasured | Unmeasured |

The same itinerary eliminated 138 API requests (82.1%), including 113 General-bucket requests (85.6%). Unread requests fell from 23 to 6, inbox list reads from 13 to 5, combined billing reads from 26 to 4, contacts from 21 to 2, main template-list reads from 17 to 2, developer-key metadata from 17 to 2, and onboarding status from 17 to 1. The itinerary covers representative navigation and background activity. It does not represent all production customer traffic. CPU, RSS and browser timing varied between runs.

The full Node regression suite recorded 200 passes and one skip. The skipped test needs a disposable local Redis server. Existing tests cover tenant isolation, authentication, media, campaigns, billing, automation, Pathology and webhooks. Browser checks passed for 40 portal/admin scenarios, Meta Embedded Signup v5, chatbot, Pathology, report mapping, and media upload and delivery. The real Inbox regression ran Chromium against local Express, MongoDB and a WebSocket. It verified live inbound messages, delivered and read ticks, and recovery of a message stored during reconnection. The focused portal browser regression checks hidden-tab polling, resume, 429 recovery, duplicate navigation, cross-tab invalidation, account switching, superseded catalogue search and a repeated reply submission.

Real Meta and Razorpay transactions, production traffic and the live Redis/PM2 topology remain outside these local results. Redis command volume and the shared-instance check need a disposable Redis service or equivalent staging setup. Large tenants still retrieve all pages in the views that require all selected contacts or conversations. The customer dashboard and Admin Overview no longer preload those unrelated datasets.

### Reproducing the comparison

Run both sides with the same Node and Chromium installation. This Bash example uses installed development dependencies and disposable loopback services.

~~~bash
set -euo pipefail
workdir="$PWD"
baseline="$(mktemp -d)"
git archive 9e402d5 | tar -xf - -C "$baseline"
ln -s "$workdir/node_modules" "$baseline/node_modules"
(cd "$baseline"; node "$workdir/test-support/portal-benchmark.js" --database)
node test-support/portal-benchmark.js --database
node test-support/portal-benchmark.js --verify
npm test
~~~

To verify the Redis store against an already-running, disposable loopback Redis instance on port 6379, run the focused suite with its explicit test URL. The supplied test uses new account keys and leaves them to expire under the test window.

~~~bash
REDIS_TEST_URL=redis://127.0.0.1:6379 node --test test/portal-rate-limit.test.js
~~~

## Files changed

- Customer frontend and transport. Public/customer-portal.html, Public/index.html, Public/js/customer-portal.js, Public/js/portal-api.js, Public/js/landing.js and Public/js/recipient-delivery.js.
- Admin frontend. Public/js/admin-portal.js, Public/js/admin-login.js, src/views/admin-portal.html and src/views/admin-login.html.
- Backend. src/app.js, src/controllers/auth.controller.js, src/middleware/authenticate.js, src/middleware/concurrencyLimit.js, src/middleware/errorHandler.js, src/middleware/security.js, src/services/authToken.service.js and src/services/rateLimitLog.service.js.
- Verification. test/portal-api.test.js, test/portal-rate-limit.test.js, test-support/portal-benchmark.js, src/scripts/checkUi.js, src/scripts/checkEmbeddedSignupUi.js and src/scripts/checkInboxRealtime.js.

## Production deployment after explicit approval

Run on the droplet as the PM2 application user. Publish a reviewed release commit first, then replace the placeholder with its full SHA. This runbook expects a Git checkout at /opt/InterCon with both HTTP processes managed from that checkout. It checks the deployed dependencies and current production configuration before modifying the checkout. Keep the state directory printed at the end for rollback.

~~~bash
set -euo pipefail
cd /opt/InterCon

RELEASE_COMMIT='PASTE_APPROVED_RELEASE_SHA'
[[ "$RELEASE_COMMIT" =~ ^[0-9a-f]{40}$ ]]
test -z "$(git status --porcelain --untracked-files=no)"
git fetch origin --prune
git cat-file -e "$RELEASE_COMMIT^{commit}"
PREVIOUS_COMMIT="$(git rev-parse HEAD)"
git merge-base --is-ancestor "$PREVIOUS_COMMIT" "$RELEASE_COMMIT"
git diff --quiet "$PREVIOUS_COMMIT" "$RELEASE_COMMIT" -- package.json package-lock.json
test -z "$(git ls-tree --name-only "$RELEASE_COMMIT" -- .env)"
git check-ignore -q .env

umask 077
ROLLOUT_STATE="$(mktemp -d "$HOME/.intercon-portal-rollout.XXXXXX")"
printf '%s\n' "$PREVIOUS_COMMIT" > "$ROLLOUT_STATE/previous-commit"
sha256sum .env > "$ROLLOUT_STATE/env.sha256"
printf 'Rollback state: %s\n' "$ROLLOUT_STATE"

pm2 jlist | node -e '
const fs = require("node:fs");
const cfg = require("dotenv").parse(fs.readFileSync(".env"));
const list = JSON.parse(fs.readFileSync(0, "utf8"));
const fail = message => { console.error(message); process.exit(1); };
if (cfg.RATE_LIMIT_MAX !== "600" || cfg.RATE_LIMIT_WINDOW_MS !== "900000") {
  fail("Expected the operator-managed 600/900000 settings in /opt/InterCon/.env");
}
const found = [5000, 5001].map(port => {
  const apps = list.filter(({ pm2_env: e }) => e.status === "online"
    && e.pm_cwd === "/opt/InterCon" && e.pm_exec_path === "/opt/InterCon/src/server.js"
    && Number(e.PORT ?? e.env?.PORT ?? cfg.PORT ?? 5000) === port);
  if (!apps.length) fail("Expected an online InterCon HTTP process on " + port);
  if (port === 5000) for (const { pm2_env: e } of apps) {
    const effective = key => String(e[key] ?? e.env?.[key] ?? cfg[key] ?? "");
    if (effective("RATE_LIMIT_MAX") !== "600" || effective("RATE_LIMIT_WINDOW_MS") !== "900000"
      || effective("TRUST_PROXY") !== "loopback") fail("Unexpected main API PM2 configuration");
  }
  return apps.map(app => app.pm_id);
});
console.log(found.flat().join("\n"));
' > "$ROLLOUT_STATE/http-pm2-ids"

git switch --detach "$RELEASE_COMMIT"
sha256sum --check "$ROLLOUT_STATE/env.sha256"
node --check Public/js/portal-api.js
node --check Public/js/customer-portal.js
node --check src/app.js
while IFS= read -r id; do
  pm2 reload "$id"
done < "$ROLLOUT_STATE/http-pm2-ids"
pm2 list
~~~

The release requires the application code and versioned static assets together. The dependency, MongoDB index, worker and Nginx configuration are the same for these two revisions. Keep the .env preflight in future rollouts and carry it over to any external deployment automation. This checkout contains no PM2 ecosystem file or deployment workflow to edit.

## Production verification

~~~bash
set -euo pipefail
cd /opt/InterCon
sha256sum --check "$ROLLOUT_STATE/env.sha256"
git rev-parse HEAD
pm2 list

for port in 5000 5001; do
  curl --fail --silent --show-error --retry 8 --retry-connrefused \
    "http://127.0.0.1:$port/api/health/ready"
  printf '\n'
done
curl --fail --silent --show-error https://intercon.in/api/health/ready
printf '\n'
curl --fail --silent --show-error --output /dev/null https://admin.intercon.in/admin/login

headers="$(curl --silent --show-error --dump-header - --output /dev/null https://intercon.in/api/templates)"
printf '%s\n' "$headers" | tr -d '\r' | grep -iE '^(HTTP/|RateLimit[-:]|X-Request-Id:)'
printf '%s\n' "$headers" | grep -Eq '^HTTP/[^ ]+ 401 '
printf '%s\n' "$headers" | grep -Ei '^RateLimit-Policy:.*q=600;[[:space:]]*w=900'

sudo nginx -t
sudo nginx -T 2>/dev/null | grep -E 'server_name .*intercon\.in|proxy_pass.*(5000|5001)|proxy_set_header (X-Forwarded-For|X-Real-IP|X-Forwarded-Proto|Upgrade)|real_ip_header|set_real_ip_from'
sudo ss -ltn '( sport = :5000 or sport = :5001 )'
~~~

In the effective Nginx configuration, check that the last trusted hop supplies the actual client address to Express and that the HTTP ports are reachable through the intended ingress only. If the listener binds all interfaces, confirm the host and DigitalOcean firewall rules protect both ports. Verify the Nginx WebSocket upgrade still works through /ws with an approved test workspace. In the browser, check login, Home, Setup, Send WhatsApp, Templates, Billing, Developer API and the inbox badge in a second tab. Open Inbox and confirm the socket upgrades and delivery/status updates appear. Confirm admin login and the Pathology management view separately. Avoid generating quota failures on production.

For natural 429s, inspect the structured log stream and keep PM2 log rotation enabled. Restricted metrics can be read from the droplet without passing the token as a process argument.

~~~bash
pm2 logs --nostream --lines 300 | grep -E 'http_rate_limited|rate_limit_logs_suppressed' || true
node <<'NODE'
const { metricsToken } = require("./src/config/env");
(async () => {
  for (const port of [5000, 5001]) {
    const res = await fetch("http://127.0.0.1:" + port + "/api/health/metrics", {
      headers: { Authorization: "Bearer " + metricsToken }
    });
    if (!res.ok) throw new Error("Metrics unavailable on " + port + " (" + res.status + ")");
    const { metrics } = await res.json();
    const rateLimited = Object.fromEntries(
      Object.entries(metrics.counters).filter(([key]) => key.startsWith("http.rate_limited."))
    );
    console.log({ port, rateLimited, process: metrics.process });
  }
})().catch(err => { console.error(err.message); process.exitCode = 1; });
NODE
~~~

For a post-rollout comparison, measure the same representative navigation sequence in a test workspace and compare the same traffic periods for route volume, 429 count by limiter, HTTP latency, Atlas query volume, Redis command rate, and PM2 CPU/RSS. The controlled benchmark covers the implementation and the production measurements establish the fleet effect.

## Rollback

Use the saved directory for this deployment. The prior commit restores both the app entry points and the old versioned asset references. The .env and the shared Redis keys remain in place. The existing General quota remains 600 per 15 minutes after rollback.

~~~bash
set -euo pipefail
cd /opt/InterCon
ROLLOUT_STATE='PASTE_ROLLOUT_STATE_DIRECTORY'
test -r "$ROLLOUT_STATE/previous-commit"
test -r "$ROLLOUT_STATE/http-pm2-ids"
test -z "$(git status --porcelain --untracked-files=no)"
sha256sum --check "$ROLLOUT_STATE/env.sha256"
PREVIOUS_COMMIT="$(cat "$ROLLOUT_STATE/previous-commit")"
git cat-file -e "$PREVIOUS_COMMIT^{commit}"
git switch --detach "$PREVIOUS_COMMIT"
sha256sum --check "$ROLLOUT_STATE/env.sha256"
while IFS= read -r id; do
  pm2 reload "$id"
done < "$ROLLOUT_STATE/http-pm2-ids"
pm2 list
curl --fail --silent --show-error https://intercon.in/api/health/ready
printf '\n'
curl --fail --silent --show-error --output /dev/null https://admin.intercon.in/admin/login
curl --silent --show-error --dump-header - --output /dev/null https://intercon.in/api/templates \
  | grep -Ei '^(HTTP/|RateLimit-Policy:)'
~~~
