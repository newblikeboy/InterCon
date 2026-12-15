// Local browser verification: every API and Facebook response is simulated.
const assert = require("node:assert/strict");
const fs = require("fs");
const { chromium } = require("playwright");
Object.assign(process.env, { NODE_ENV: "test", REDIS_URL: "", CLIENT_ORIGIN: "https://signup.example.test" });
const app = require("../app");
let server, browser;

async function run() {
  server = await new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const localOrigin = "http://127.0.0.1:" + server.address().port;
  const origin = "https://signup.example.test";
  const chrome = process.env.UI_BROWSER_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
  browser = await chromium.launch({ headless: true, ...(fs.existsSync(chrome) ? { executablePath: chrome } : {}) });
  const page = await browser.newPage();
  const errors = [], completions = [];
  const tenant = { id: "000000000000000000000001", businessName: "Test Shop", status: "active", onboardingStatus: "account_created", meta: {}, billing: {} };
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) {
      return route.fulfill({ response: await route.fetch({ url: localOrigin + url.pathname + url.search }) });
    }
    const data = { success: true, contacts: [], templates: [], groups: [], media: [], keys: [], messages: [], authenticated: true };
    if (url.pathname === "/api/auth/me") data.user = { id: "000000000000000000000002", name: "Owner", email: "owner@example.test", role: "owner", tenant };
    if (url.pathname === "/api/meta/onboarding") data.tenant = tenant;
    if (url.pathname === "/api/meta/embedded-signup/complete") {
      const body = route.request().postDataJSON();
      completions.push(body);
      data.tenant = { ...tenant, onboardingStatus: "meta_connected", meta: { phoneNumberId: "555", wabaId: "444", onboardingType: body.sessionInfo.data.is_on_biz_app ? "coexistence" : "cloud_api" } };
      data.meta = { phoneRegistration: body.sessionInfo.data.is_on_biz_app ? null : { success: true } };
    }
    return route.fulfill({ json: data });
  });
  await page.goto(origin + "/customer#setup");
  await page.waitForFunction(() => setupState.user?.id);

  const parsed = await page.evaluate(() => {
    const config = { loginExtras: { version: "v3", sessionInfoVersion: "3", featureType: "only_waba_sharing", setup: { business: { name: "Test Shop" } }, features: [{ name: "whatsapp_business_app_onboarding", enabled: false }, { name: "app_only_install" }] } };
    const standard = getEmbeddedSignupExtras(config);
    const coexistence = getEmbeddedSignupExtras(config, { onboardingType: "coexistence" });
    const payload = { type: "WA_EMBEDDED_SIGNUP", event: "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING", data: { messaging_account_ids: ["444"] } };
    return {
      standard, coexistence, original: config.loginExtras,
      completed: isCompletedEmbeddedSignupPayload(payload),
      cancelled: isCompletedEmbeddedSignupPayload({ ...payload, event: "CANCEL" }),
      failed: isCompletedEmbeddedSignupPayload({ ...payload, event: "ERROR" }),
      trusted: parseEmbeddedSignupMessage({ origin: "https://business.facebook.com", data: JSON.stringify(payload) }),
      untrusted: ["https://evilfacebook.com", "https://facebook.com.evil.test", "http://facebook.com"].map(origin => parseEmbeddedSignupMessage({ origin, data: payload }))
    };
  });
  assert.equal(parsed.standard.version, "v5");
  assert.equal(parsed.standard.sessionInfoVersion, undefined);
  assert.equal(parsed.standard.featureType, undefined);
  assert.equal(parsed.standard.features[0].enabled, false);
  assert.deepEqual(parsed.coexistence.features, [{ name: "app_only_install" }]);
  assert.deepEqual(parsed.standard.setup, parsed.original.setup);
  assert.equal(parsed.original.version, "v3");
  assert.equal(parsed.completed, true);
  assert.equal(parsed.cancelled, false);
  assert.equal(parsed.failed, false);
  assert.equal(parsed.trusted.data.messaging_account_ids[0], "444");
  assert.deepEqual(parsed.untrusted, [null, null, null]);

  for (const [index, scenario] of [
    { isOnBizApp: true, onboardingType: "cloud_api", eventFirst: false },
    { isOnBizApp: false, onboardingType: "cloud_api", eventFirst: true },
    { isOnBizApp: true, onboardingType: "coexistence", eventFirst: true }
  ].entries()) {
    await page.evaluate(({ scenario, index }) => {
      window.signupMessages = [];
      window.signupButton = document.createElement("button");
      signupButton.textContent = "Connect";
      metaOnboardingSession = { state: "test-state-" + index, expiresAt: new Date(Date.now() + 600000).toISOString() };
      facebookSdk = {
        config: { loginConfigId: "test-config", loginExtras: { version: "v3", sessionInfoVersion: "3" } },
        FB: { login(callback, options) {
          window.signupLaunchOptions = options;
          const sendEvent = () => window.dispatchEvent(new MessageEvent("message", {
            origin: "https://www.facebook.com", data: JSON.stringify({ type: "WA_EMBEDDED_SIGNUP",
              event: scenario.isOnBizApp ? "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING" : "FINISH",
              data: { messaging_account_ids: ["444"], phone_number_id: "555", is_on_biz_app: scenario.isOnBizApp, primary_waac_ids: [] } })
          }));
          if (scenario.eventFirst) sendEvent();
          callback({ authResponse: { code: "simulated-code" } });
          if (!scenario.eventFirst) setTimeout(sendEvent, 10);
        } }
      };
      runEmbeddedSignup({ button: signupButton, onboardingType: scenario.onboardingType, setMessage: (message, error) => signupMessages.push({ message, error }) });
    }, { scenario, index });
    await page.waitForFunction(() => !signupButton.disabled);
    const result = await page.evaluate(() => ({ messages: signupMessages, options: signupLaunchOptions }));
    assert.equal(completions.length, index + 1);
    assert.equal(completions[index].state, "test-state-" + index);
    assert.equal(completions[index].sessionInfo.data.is_on_biz_app, scenario.isOnBizApp);
    assert.equal(result.options.extras.version, "v5");
    assert.equal(result.options.config_id, "test-config");
    assert.equal(result.options.response_type, "code");
    assert.ok(!result.messages.some(item => item.error), JSON.stringify(result.messages));
    assert.match(result.messages.at(-1).message, scenario.isOnBizApp ? /coexistence mode/ : /phone registered for Cloud API/);
  }
  assert.deepEqual(errors, []);
  console.log("Embedded Signup UI checks passed: v5 launch, opt-outs, trusted origins, callback ordering, Cloud API and Coexistence.");
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
});
