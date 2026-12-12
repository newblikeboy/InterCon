# Embedded Signup v5

InterCon launches Embedded Signup with `extras.version: "v5"` from both the
JavaScript SDK and the signup URL endpoint. Legacy `featureType` and
`sessionInfoVersion` parameters are removed. Business prefill and configured
feature opt-outs are preserved. The dedicated Coexistence button removes a
Business app onboarding opt-out for that launch.

The standard Connect button allows WhatsApp Business app onboarding, which is
enabled by default in v5. InterCon determines the resulting connection mode from
`is_on_biz_app` and the completion event, and skips automatic Cloud API phone
registration for Coexistence connections.

The backend accepts v5 `messaging_account_ids` and legacy `waba_id` callbacks.
Existing WABA IDs remain stored as `meta.wabaId` because they are the messaging
account IDs used by current templates, billing and webhook API calls. With
multiple messaging accounts, the backend verifies which account owns the
returned phone number using the exchanged token, including paginated results.
`primary_waac_ids` identify different assets and are never used as WABA IDs.
Workspace ownership checks and webhook subscription must succeed before assets
are saved.

## Meta configuration and live verification

Use `FB_LOGIN_CONFIG_ID`, or the `config_id` in `EMBED_SIGN_UP`, for a Facebook
Login for Business configuration that selects the required WhatsApp products
and permissions. v5 uses the same product configuration model as v4; changing
the launch version does not grant app permissions or change Dashboard settings.
Confirm the configuration under **Facebook Login for Business > Configurations**
and check the launch using **WhatsApp > Embedded Signup Builder > Check a launch
config**. The Embedded Signup version is separate from `FACEBOOK_SDK_VERSION`
and `META_GRAPH_API_VERSION`.

After deployment, complete a live signup for a Cloud API number and a WhatsApp
Business app number. Confirm the saved account/phone IDs, event subscription,
and connection mode. The Business app number should remain usable in the app.
Local checks simulate Meta responses and do not establish that the app has the
required approval or that a live signup succeeds.

## Local checks

- `npm test` covers v5 and legacy callbacks, account selection, phone ownership,
  invalid IDs and automatic registration behavior.
- `npm run check:signup` runs the portal in Chrome with simulated SDK and API
  responses, checking launch parameters, origin validation, callback ordering,
  opt-outs and the completion message for both onboarding modes.
- `npm run check` checks JavaScript syntax.

Official references: [v5](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/version-5),
[implementation](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation),
[versions](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/versions).
