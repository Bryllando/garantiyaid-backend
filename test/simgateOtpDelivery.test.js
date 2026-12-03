import assert from "node:assert/strict";
import test from "node:test";
import { confirmSimgateOtp } from "../src/modules/mobile/simgateOtpDelivery.js";

// A fake clock: each sleep moves time forward, so the test runs instantly.
function run(statuses, sent = { providerReference: "m-1", queued: false }) {
  let clock = 0;
  const logs = [];
  const provider = { status: async (id) => { assert.equal(id, sent.providerReference); return statuses.length > 1 ? statuses.shift() : statuses[0]; } };
  return confirmSimgateOtp(provider, sent, { timeoutMs: 8_000, intervalMs: 1_000, sleep: async (ms) => { clock += ms; }, now: () => clock, log: (entry) => logs.push(entry) })
    .then((delivered) => ({ delivered, log: logs[0], waited: clock }));
}

test("a code the gateway phone accepted, or has in hand, counts as sent", async () => {
  assert.equal((await run([{ status: "dispatching", terminal: false }])).delivered, true);
  const { delivered, log } = await run([{ status: "queued", terminal: false }, { status: "accepted", terminal: true }], { providerReference: "m-1", queued: true });
  assert.equal(delivered, true);
  assert.equal(log.queuedAtSend, true);
  assert.equal(log.status, "accepted");
});

test("a code the phone rejected, that expired, or that still waits for the phone after the wait is not sent", async () => {
  assert.equal((await run([{ status: "failed", terminal: true, errorCode: "device_rejected" }])).delivered, false);
  assert.equal((await run([{ status: "expired", terminal: true, errorCode: "expired" }])).delivered, false);
  const waiting = await run([{ status: "queued", terminal: false }], { providerReference: "m-1", queued: true });
  assert.equal(waiting.delivered, false);
  assert.ok(waiting.waited <= 8_000, "it stops within the gateway timeout, so the app's 20 s request does not time out");
});

test("when SimGate cannot say, the code is treated as sent (as before), and the log never holds the number or code", async () => {
  const { delivered, log } = await run([null]);
  assert.equal(delivered, true);
  assert.equal(log.status, "unknown");
  assert.deepEqual(Object.keys(log).sort(), ["delivered", "errorCode", "event", "messageId", "provider", "queuedAtSend", "status", "waitedMs"]);
});

test("a slow status lookup gets only the remaining polling time", async () => {
  let clock = 0;
  const budgets = [];
  const provider = { status: async (_id, { remainingMs }) => {
    budgets.push(remainingMs);
    clock += Math.min(5_500, remainingMs);
    return budgets.length === 1 ? { status: "queued" } : null;
  } };
  assert.equal(await confirmSimgateOtp(provider, { providerReference: "m-1" }, {
    timeoutMs: 8_000, now: () => clock, sleep: async ms => { clock += ms; }, log: () => {},
  }), false);
  assert.deepEqual(budgets, [8_000, 1_500]);
  assert.equal(clock, 8_000);
});
