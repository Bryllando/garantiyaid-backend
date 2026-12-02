import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { io as createSocketClient } from "socket.io-client";
import {
  attachRealtimeServer,
  authenticateMobileSocket,
  clearRealtimePublisher,
  closeMobileSessionSockets,
  publishBeneficiaryEvent,
  publishMobileAccountUpdated,
  publishRealtimeEvent,
} from "../src/realtime/socket.js";
import { mobileNotificationMessage } from "../src/modules/mobile/mobileNotifications.service.js";
import { notifyBeneficiaries } from "../src/modules/mobile/mobileUpdates.service.js";

const beneficiaryA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const beneficiaryB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

test("beneficiaries get only their own updates on the mobile namespace, never staff events, and logout closes them", async () => {
  const httpServer = createServer();
  const sessions = {
    a: { sessionId: "session-a", accountId: "login-a", beneficiaryId: beneficiaryA, expiresAt: Date.now() + 60_000 },
    b: { sessionId: "session-b", accountId: "login-b", beneficiaryId: beneficiaryB, expiresAt: Date.now() + 60_000 },
    pending: { sessionId: "session-p", accountId: "login-p", beneficiaryId: null, expiresAt: Date.now() + 60_000 },
  };
  const io = attachRealtimeServer(httpServer, {
    authenticate: async () => { throw Object.assign(new Error("staff only"), { data: { code: "INVALID_TOKEN" } }); },
    authenticateMobileClient: async (socket) => {
      const session = sessions[socket.handshake.auth?.token];
      if (!session) throw Object.assign(new Error("expired"), { data: { code: "SESSION_EXPIRED" } });
      return session;
    },
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${httpServer.address().port}/mobile`;
  const connect = (token) => createSocketClient(url, { auth: { token }, transports: ["websocket"], forceNew: true, reconnection: false });
  try {
    const bad = connect("nope");
    assert.equal((await once(bad, "connect_error"))[0].data.code, "SESSION_EXPIRED");
    bad.close();

    const clients = { a: connect("a"), b: connect("b"), pending: connect("pending") };
    const ready = await Promise.all(Object.values(clients).map((client) => once(client, "realtime.ready")));
    assert.deepEqual(ready.map(([payload]) => payload.linked), [true, true, false]);
    const received = { a: [], b: [], pending: [] };
    for (const [name, client] of Object.entries(clients)) {
      client.onAny((event, payload) => received[name].push({ event, payload }));
    }

    // Staff events are never delivered on the mobile namespace, even unscoped ones.
    await publishRealtimeEvent("dashboard.metrics.updated", { data: { reason: "TEST" } });
    // Unknown kinds and missing beneficiaries are dropped.
    assert.equal(publishBeneficiaryEvent(beneficiaryA, { type: "STAFF_SECRET" }), false);
    assert.equal(publishBeneficiaryEvent(null, { type: "CLAIM_VERIFIED" }), false);
    assert.equal(publishBeneficiaryEvent(beneficiaryA, { type: "CLAIM_VERIFIED", claimId: "c1", distributionId: "d1" }), true);
    const pickupTypes = ["CASH_PICKUP_CREDITED", "CASH_PICKUP_COMPLETED", "PICKUP_RESCHEDULED", "PICKUP_CANCELLED"];
    for (const type of pickupTypes) {
      assert.equal(publishBeneficiaryEvent(beneficiaryA, { type, distributionId: "d1" }), true, type);
    }
    assert.equal(publishMobileAccountUpdated("login-p"), true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(received.a.map(({ payload }) => payload.data.type), ["CLAIM_VERIFIED", ...pickupTypes]);
    assert.deepEqual(received.a[0].event, "beneficiary.updated");
    assert.deepEqual(received.a[0].payload.data, { type: "CLAIM_VERIFIED", notificationId: null, claimId: "c1", distributionId: "d1", scheduleId: null });
    assert.equal(received.b.length, 0);
    assert.deepEqual(received.pending.map(({ payload }) => payload.data), [
      { type: "MOBILE_ACCOUNT_UPDATED", notificationId: null, claimId: null, distributionId: null, scheduleId: null },
    ]);

    // A client cannot publish.
    clients.b.emit("beneficiary.updated", { data: { type: "CLAIM_VERIFIED" } });
    const [error] = await once(clients.b, "realtime.error");
    assert.equal(error.code, "CLIENT_EVENT_PUBLICATION_FORBIDDEN");

    const closed = once(clients.a, "disconnect");
    closeMobileSessionSockets("session-a");
    await closed;
    assert.equal(clients.b.connected, true);
    Object.values(clients).forEach((client) => client.close());
  } finally {
    clearRealtimePublisher(io);
    io.close();
  }
});

test("the mobile socket accepts only a valid beneficiary session", async () => {
  const valid = await authenticateMobileSocket({ handshake: { auth: { token: " gya_mobile_x " } } }, async (authorization) => {
    assert.equal(authorization, "Bearer gya_mobile_x");
    return { sessionId: "s", expiresAt: new Date(1_000), account: { accountId: "login-a", beneficiaryId: beneficiaryA } };
  });
  assert.deepEqual(valid, { sessionId: "s", accountId: "login-a", beneficiaryId: beneficiaryA, expiresAt: 1_000 });
  await assert.rejects(authenticateMobileSocket({ handshake: { auth: {} } }, async () => { throw new Error("401"); }),
    (error) => error.data.code === "SESSION_EXPIRED" && !String(error.message).includes("401"));
});

test("notices are written once per event key, only for linked phone accounts, with the app's texts", async () => {
  const notifications = [];
  const database = {
    mobileBeneficiaryAccount: { findMany: async ({ where }) => where.beneficiaryId.in.filter((id) => id === beneficiaryA).map((beneficiaryId) => ({ beneficiaryId })) },
    notification: {
      findMany: async ({ where }) => notifications.filter((row) => where.deduplicationKey.in.includes(row.deduplicationKey))
        .map((row) => ({ ...row, notificationId: `n-${row.deduplicationKey.slice(0, 6)}` })),
      createMany: async ({ data }) => { notifications.push(...data); return { count: data.length }; },
    },
    beneficiaryMobilePushDevice: { findMany: async () => [] },
  };
  const update = { beneficiaryId: beneficiaryA, type: "ASSISTANCE_RELEASED", key: "ASSISTANCE_RELEASED:claim-1", claimId: "claim-1" };
  assert.equal(await notifyBeneficiaries([update, { ...update, beneficiaryId: beneficiaryB, key: "other" }], database), 1);
  assert.equal(await notifyBeneficiaries([update], database), 0, "a replayed staff action adds no second notice");
  assert.equal(await notifyBeneficiaries([{ ...update, type: "NOT_A_NOTICE", key: "x" }], database), 0);
  assert.equal(notifications.length, 1);
  assert.deepEqual(
    { channel: notifications[0].channel, status: notifications[0].status, message: notifications[0].message, messageBs: notifications[0].messageBs },
    { channel: "IN_APP", status: "SENT", ...mobileNotificationMessage("ASSISTANCE_RELEASED") },
  );
  assert.match(notifications[0].deduplicationKey, /^[0-9a-f]{64}$/);
  // A failing database never fails the staff request.
  assert.equal(await notifyBeneficiaries([update], { mobileBeneficiaryAccount: { findMany: async () => { throw new Error("down"); } } }), 0);
});

test("a cash handover publishes the existing notice without inserting another", async () => {
  const { announceStoredPickupNotices } = await import("../src/modules/mobile/mobileUpdates.service.js");
  const { pickupNoticeKey } = await import("../src/modules/notifications/pickupNotices.service.js");
  const update = { type: "CASH_PICKUP_COMPLETED", key: "c1", claimId: "c1", distributionId: "d1" };
  const key = pickupNoticeKey(update.type, update.key);
  const database = {
    notification: { findMany: async ({ where }) => {
      assert.deepEqual(where, { deduplicationKey: { in: [key] }, channel: "IN_APP" });
      return [{ notificationId: "n1", beneficiaryId: beneficiaryA, deduplicationKey: key }];
    } },
    beneficiaryMobilePushDevice: { findMany: async () => [] },
  };
  assert.equal(await announceStoredPickupNotices([update], database), 1);
  assert.equal(await announceStoredPickupNotices([update], { notification: { findMany: async () => [] } }), 0);
});
