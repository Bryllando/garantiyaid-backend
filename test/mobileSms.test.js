import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { env } from "../src/config/env.js";
import { mobileSmsConfigured, sendMobileOtpSms } from "../src/modules/mobile/mobileSms.service.js";
import { sendSmsGateOtp, SMSGATE_MESSAGES_URL } from "../src/modules/mobile/smsGateOtp.provider.js";

const input = { contactNumber: "+639171234567", message: "GarantiyAid verification code: 012345. Expires in 5 minutes. Keep this code private.", username: "fixture-user", password: "fixture-password", deviceId: "fixture-device", timeoutMs: 1000 };

test("SMSGate sends one expiring OTP to the selected device using cloud Basic auth", async () => {
  for (const state of ["Pending", "Processed", "Sent", "Delivered"]) {
    await sendSmsGateOtp(input, async (url, request) => {
      assert.equal(url, SMSGATE_MESSAGES_URL);
      assert.equal(request.method, "POST");
      assert.equal(request.redirect, "error");
      assert.equal(request.headers.Authorization, `Basic ${Buffer.from("fixture-user:fixture-password").toString("base64")}`);
      assert.ok(request.signal instanceof AbortSignal);
      assert.deepEqual(JSON.parse(request.body), {
        textMessage: { text: input.message }, phoneNumbers: [input.contactNumber], deviceId: input.deviceId, ttl: 300, priority: 100,
      });
      return Response.json({ id: "fixture-message", state }, { status: 202 });
    });
  }
});

test("SMSGate errors and ambiguous replies fail closed without exposing gateway details or retrying", async () => {
  for (const respond of [
    () => Response.json({ secret: input.password }, { status: 401 }),
    () => Response.json({ error: "quota" }, { status: 429 }),
    () => Response.json({ id: "fixture", state: "Failed" }, { status: 202 }),
    () => Response.json({ id: "fixture", state: "Cancelled" }, { status: 202 }),
    () => Response.json({ state: "Pending" }),
    () => Response.json({ id: "fixture" }),
    () => Response.json(null),
    () => new Response("not JSON"),
    () => { throw new DOMException(input.password, "TimeoutError"); },
  ]) {
    let calls = 0;
    await assert.rejects(sendSmsGateOtp(input, async () => { calls++; return respond(); }), error => {
      assert.equal(error.code, "OTP_DELIVERY_FAILED");
      assert.equal(error.statusCode, 503);
      assert.ok(!error.message.includes(input.password));
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("mobile SMSGate selection overrides legacy providers and requires its own complete configuration", async t => {
  const previous = { ...env };
  const realFetch = globalThis.fetch;
  t.after(() => { Object.assign(env, previous); globalThis.fetch = realFetch; });
  Object.assign(env, { mobileAuthMode: "SMS", mobileSmsProvider: "SMSGATE", mobileSmsSemaphoreApiKey: "old-key", smsProviderMode: "SIMGATE", simgateApiKey: "old-key", simgateDeviceId: "old-device", smsGateUsername: input.username, smsGatePassword: input.password, smsGateDeviceId: input.deviceId });
  assert.equal(mobileSmsConfigured(), true);
  let calls = 0;
  globalThis.fetch = async (url, request) => {
    calls++;
    assert.equal(url, SMSGATE_MESSAGES_URL);
    assert.equal(JSON.parse(request.body).deviceId, input.deviceId);
    assert.match(JSON.parse(request.body).textMessage.text, /012345/);
    return Response.json({ id: "fixture-message", state: "Pending" }, { status: 202 });
  };
  assert.equal(await sendMobileOtpSms(input.contactNumber, "012345"), undefined);
  assert.equal(calls, 1);
  env.smsGatePassword = undefined;
  assert.equal(mobileSmsConfigured(), false);
  await assert.rejects(sendMobileOtpSms(input.contactNumber, "012345"), { code: "MOBILE_AUTH_UNAVAILABLE" });
  assert.equal(calls, 1);
  env.mobileSmsProvider = "AUTO";
  assert.equal(mobileSmsConfigured(), true, "Legacy provider selection remains available");
});

test("explicit SMSGate configuration rejects missing credentials at startup", () => {
  const base = { ...process.env, NODE_ENV: "test", SMS_PROVIDER_MODE: "SIMULATED", MOBILE_SMS_PROVIDER: "SMSGATE", SMSGATE_USERNAME: "", SMSGATE_PASSWORD: "", SMSGATE_DEVICE_ID: "" };
  const run = overrides => spawnSync(process.execPath, ["--input-type=module", "-e", "import './src/config/env.js'"], { env: { ...base, ...overrides }, encoding: "utf8" });
  assert.notEqual(run({}).status, 0);
  assert.equal(run({ MOBILE_SMS_PROVIDER: "AUTO" }).status, 0);
  assert.equal(run({ SMSGATE_USERNAME: input.username, SMSGATE_PASSWORD: input.password, SMSGATE_DEVICE_ID: input.deviceId }).status, 0);
});
