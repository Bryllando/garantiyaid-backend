# Mobile verification through SMSGate

SMSGate (`sms-gate.app`, Android Cloud Server with a username/password) and SimGate
(`simgate.app`, API key and paired device) are different services. The mobile APK
using `/api/v1/mobile` reads this shared backend's settings, not the separate
mobile demo backend's `SMS_PROVIDER` setting.

For SMSGate, set these private variables on the shared Railway **API** service:

```dotenv
MOBILE_AUTH_MODE=SMS
MOBILE_SMS_PROVIDER=SMSGATE
SMSGATE_USERNAME=<Cloud server username>
SMSGATE_PASSWORD=<Cloud server password>
SMSGATE_DEVICE_ID=<Cloud server Device ID>
```

Keep the existing `MOBILE_AUTH_SECRET`. Deploy the SMSGate adapter with these
variables. No database migration or APK rebuild is required for this change.
Credentials remain on the server. The gateway phone must have its cloud service
running, internet, cellular signal, SMS permission and an active SIM with texting
allowance. See the [SMSGate cloud setup](https://docs.sms-gate.app/getting-started/public-cloud-server/).

`MOBILE_SMS_PROVIDER=AUTO` preserves the previous Semaphore-first, then SimGate
selection. `SMSGATE` explicitly selects SMSGate even when legacy credentials exist.
Staff notification worker settings (`SMS_PROVIDER_MODE`) remain independent.

The request selects the configured device, uses international phone numbers and
expires after five minutes. Provider rejection, timeout or an unrecognized reply
returns `OTP_DELIVERY_FAILED`; no raw provider response or code is exposed. A
queued message is not proof of delivery. After deployment, request one code in the
APK, confirm receipt and enter it. Failed requests retain the existing one-minute
retry cooldown. Do not switch authentication to DEVELOPMENT to bypass delivery.

Validation: `node --import ./scripts/test-environment.js --test test/mobileSms.test.js test/simgateSms.test.js`.
