import { randomUUID } from "node:crypto";
import { Server } from "socket.io";
import { env } from "../config/env.js";
import prisma from "../lib/prisma.js";
import { verifyAccessToken } from "../modules/auth/auth.service.js";
import { assertDevAdminAccount, assertDevAdminRequest, isDeveloperAdmin } from "../modules/auth/devAdmin.policy.js";
import { authenticateMobile } from "../modules/mobile/mobile.service.js";

// Beneficiaries connect to their own namespace with their mobile session. They join only their own room and receive
// only "beneficiary.updated" events about their own records, never the staff events above.
export const MOBILE_REALTIME_NAMESPACE = "/mobile";
export const MOBILE_REALTIME_EVENT = "beneficiary.updated";
const MOBILE_UPDATE_TYPES = new Set([
  "ENROLLMENT_FOR_VALIDATION", "ENROLLMENT_NEEDS_CORRECTION", "ENROLLMENT_APPROVED", "ENROLLMENT_REJECTED",
  "SCHEDULE_PUBLISHED", "SCHEDULE_CHANGED", "SCHEDULE_CANCELLED",
  "CLAIM_VERIFIED", "ASSISTANCE_RELEASED", "BENEFIT_CREDITED_SIMULATED", "BENEFIT_REVERSED_SIMULATED",
  "TRANSFER_RECEIVED_SIMULATED", "SIMULATED_PAYOUT_COMPLETED",
  "BENEFICIARY_ACCESS_REMOVED",
  "MOBILE_ACCOUNT_UPDATED", "PROGRAM_UPDATED",
  "BURIAL_REFERRAL_UPDATED", "MOBILE_FACE_SETUP_REQUESTED",
  "CASH_PICKUP_CREDITED", "CASH_PICKUP_COMPLETED", "PICKUP_RESCHEDULED", "PICKUP_CANCELLED",
]);

export const REALTIME_EVENT_NAMES = Object.freeze([
  "distribution.updated",
  "schedule.updated",
  "schedule.checked_in",
  "qr.scan.recorded",
  "claim.updated",
  "claim.released",
  "biometric.attempt.recorded",
  "wallet.transaction.completed",
  "wallet.transaction.reversed",
  "dashboard.metrics.updated",
  "anomaly.detected",
  "notification.queued",
  "notification.sent",
  "notification.failed",
  "notification.metrics.updated",
  "staff.notification.created",
  "chatbot.session.escalated",
  "chatbot.session.referred",
  "chatbot.staff_reply.created",
  "chatbot.session.resolved",
  "chatbot.metrics.updated",
]);

const REALTIME_EVENTS = new Set(REALTIME_EVENT_NAMES);
const GLOBAL_REALTIME_ROLES = Object.freeze(["SYSTEM_ADMIN", "DSWD_STAFF"]);
const GLOBAL_ONLY_EVENTS = new Set([
  "wallet.transaction.completed",
  "wallet.transaction.reversed",
]);
const ADMIN_ONLY_WHEN_UNSCOPED_EVENTS = new Set([
  "chatbot.session.escalated",
  "chatbot.session.referred",
  "chatbot.staff_reply.created",
  "chatbot.session.resolved",
  "chatbot.metrics.updated",
]);
const SENSITIVE_KEY_FRAGMENTS = Object.freeze([
  "password",
  "secret",
  "token",
  "hash",
  "embedding",
  "facecapture",
  "biometrictemplate",
  "totp",
  "otp",
  "authorization",
  "cookie",
  "contactnumber",
  "recipient",
  "message",
  "philsys",
]);

let activeIo = null;
const handshakeRequests = new WeakMap();

function normalizedKey(key) {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function sensitiveKey(key) {
  const normalized = normalizedKey(key);
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

export function sanitizeRealtimePayload(value) {
  if (value == null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => sanitizeRealtimePayload(item));
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !sensitiveKey(key))
        .map(([key, nested]) => [
          key,
          normalizedKey(key) === "realfundsmoved" ? false : sanitizeRealtimePayload(nested),
        ]),
    );
  }
  return undefined;
}

function handshakeToken(socket) {
  const authToken = socket.handshake.auth?.accessToken ?? socket.handshake.auth?.token;
  if (typeof authToken === "string" && authToken.trim()) return authToken.trim();
  const authorization = socket.handshake.headers.authorization;
  if (typeof authorization !== "string") return null;
  const [scheme, token] = authorization.split(" ");
  return scheme === "Bearer" && token ? token : null;
}

export async function authenticateSocketConnection(socket, database = prisma) {
  const token = handshakeToken(socket);
  if (!token) {
    const error = new Error("A staff access token is required.");
    error.data = { code: "AUTHENTICATION_REQUIRED" };
    throw error;
  }
  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    const error = new Error("The staff access token is invalid or expired.");
    error.data = { code: "INVALID_TOKEN" };
    throw error;
  }
  const [user, session] = await Promise.all([
    database.user.findUnique({
      where: { userId: payload.sub },
      select: {
        userId: true,
        role: true,
        barangayId: true,
        isActive: true,
        employeeId: true,
        username: true,
        archivedAt: true,
      },
    }),
    database.staffSession.findFirst({
      where: {
        sessionId: payload.jti,
        userId: payload.sub,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { sessionId: true },
    }),
  ]);
  if (!user?.isActive || !session) {
    const error = new Error("This staff session is invalid, expired, or inactive.");
    error.data = { code: "INVALID_SESSION" };
    throw error;
  }
  if (user.role === "BARANGAY_FACILITATOR" && !user.barangayId) {
    const error = new Error("This facilitator has no assigned barangay.");
    error.data = { code: "BARANGAY_ASSIGNMENT_REQUIRED" };
    throw error;
  }
  if (isDeveloperAdmin(user)) {
    assertDevAdminRequest(handshakeRequests.get(socket.request) ?? socket.request, env);
    assertDevAdminAccount(user);
  }
  return { ...user, tokenExpiresAt: payload.exp * 1000 };
}

export async function authenticateMobileSocket(socket, authenticate = authenticateMobile) {
  const token = socket.handshake.auth?.token;
  try {
    const session = await authenticate(typeof token === "string" ? `Bearer ${token.trim()}` : "");
    return { sessionId: session.sessionId, accountId: session.account.accountId, beneficiaryId: session.account.beneficiaryId, expiresAt: session.expiresAt.getTime() };
  } catch {
    const error = new Error("The beneficiary session is invalid or expired.");
    error.data = { code: "SESSION_EXPIRED" };
    throw error;
  }
}

/** Tells the beneficiary's open app that one of their records changed, so it reads it again. */
export function publishBeneficiaryEvent(beneficiaryId, { type, notificationId = null, claimId = null, distributionId = null, scheduleId = null, referralId, status }) {
  if (!beneficiaryId) return false;
  return publishMobileEvent(`beneficiary:${beneficiaryId}`, { type, notificationId, claimId, distributionId, scheduleId,
    ...(type === "BURIAL_REFERRAL_UPDATED" && { referralId, status }) });
}

export function publishMobileAccountUpdated(accountId) {
  if (!accountId) return false;
  return publishMobileEvent(`mobile-account:${accountId}`, {
    type: "MOBILE_ACCOUNT_UPDATED", notificationId: null, claimId: null, distributionId: null, scheduleId: null,
  });
}

function publishMobileEvent(room, data) {
  if (!activeIo || !MOBILE_UPDATE_TYPES.has(data.type)) return false;
  activeIo.of(MOBILE_REALTIME_NAMESPACE).to(room).emit(MOBILE_REALTIME_EVENT, {
    eventId: randomUUID(), event: MOBILE_REALTIME_EVENT, occurredAt: new Date().toISOString(),
    data,
  });
  return true;
}

/** Closes the live connections of a session that signed out. */
export function closeMobileSessionSockets(sessionId) {
  if (activeIo && sessionId) activeIo.of(MOBILE_REALTIME_NAMESPACE).in(`mobile-session:${sessionId}`).disconnectSockets(true);
}

export function leaveBeneficiaryRoom(beneficiaryId) {
  const room = `beneficiary:${beneficiaryId}`;
  activeIo?.of(MOBILE_REALTIME_NAMESPACE).in(room).socketsLeave(room);
}

function attachMobileNamespace(io, authenticate) {
  const mobile = io.of(MOBILE_REALTIME_NAMESPACE);
  mobile.use(async (socket, next) => {
    try {
      socket.data.mobile = await authenticate(socket);
      return next();
    } catch (error) {
      return next(error);
    }
  });
  mobile.on("connection", (socket) => {
    const { sessionId, accountId, beneficiaryId, expiresAt } = socket.data.mobile;
    const expiry = setTimeout(() => socket.disconnect(true), Math.max(0, Math.min(expiresAt - Date.now(), 2_147_000_000)));
    socket.once("disconnect", () => clearTimeout(expiry));
    socket.join(`mobile-session:${sessionId}`);
    if (accountId) socket.join(`mobile-account:${accountId}`);
    // Before the office links the account there are no records to follow; the app reconnects after the link.
    if (beneficiaryId) socket.join(`beneficiary:${beneficiaryId}`);
    socket.emit("realtime.ready", { connected: true, linked: Boolean(beneficiaryId), serverEventsOnly: true });
    socket.onAny((eventName) => {
      socket.emit("realtime.error", {
        code: "CLIENT_EVENT_PUBLICATION_FORBIDDEN",
        message: `Clients cannot publish trusted event ${String(eventName).slice(0, 80)}.`,
      });
    });
  });
}

export function realtimeRoomsForStaff(staffUser) {
  const rooms = staffUser.userId ? [`user:${staffUser.userId}`] : [];
  if (GLOBAL_REALTIME_ROLES.includes(staffUser.role)) {
    rooms.push(`role:${staffUser.role}`);
  }
  if (staffUser.role === "BARANGAY_FACILITATOR" && staffUser.barangayId) {
    rooms.push(`barangay:${staffUser.barangayId}`);
  }
  if (staffUser.officeId) rooms.push(`office:${staffUser.officeId}`);
  return rooms;
}

export function configureRealtimePublisher(io) {
  activeIo = io;
}

export function clearRealtimePublisher(io) {
  if (activeIo === io) activeIo = null;
}

async function resolveDistributionScope(distributionId, barangayId, database) {
  const distribution = distributionId && await database.distribution.findUnique({
    where: { distributionId },
    select: { barangayId: true, program: { select: { officeId: true } } },
  });
  return { resolvedBarangayId: barangayId ?? distribution?.barangayId, officeId: distribution?.program?.officeId };
}

export async function publishRealtimeEvent(
  eventName,
  { distributionId = null, barangayId = null, userId = null, data = {} } = {},
  database = prisma,
) {
  if (!activeIo) return false;
  if (!REALTIME_EVENTS.has(eventName)) {
    throw new TypeError(`Unsupported realtime event: ${eventName}`);
  }
  try {
    const { resolvedBarangayId, officeId } = userId ? {} : await resolveDistributionScope(distributionId, barangayId, database);
    const envelope = {
      eventId: randomUUID(),
      event: eventName,
      occurredAt: new Date().toISOString(),
      ...(distributionId ? { distributionId } : {}),
      ...(resolvedBarangayId ? { barangayId: resolvedBarangayId } : {}),
      data: sanitizeRealtimePayload(data),
    };
    let target = userId
      ? activeIo.to(`user:${userId}`)
      : activeIo.to("role:SYSTEM_ADMIN");
    if (officeId) {
      target = target.to(`office:${officeId}`);
    } else if (!userId && (resolvedBarangayId || !ADMIN_ONLY_WHEN_UNSCOPED_EVENTS.has(eventName))) {
      target = target.to("role:DSWD_STAFF");
    }
    if (!userId && resolvedBarangayId && !GLOBAL_ONLY_EVENTS.has(eventName)) {
      target = target.to(`barangay:${resolvedBarangayId}`);
    }
    target.emit(eventName, envelope);
    return true;
  } catch (error) {
    if (env.nodeEnv !== "test") {
      console.warn({
        event: "REALTIME_PUBLISH_FAILED",
        eventName,
        distributionId,
        errorName: error.name,
      });
    }
    return false;
  }
}

export function attachRealtimeServer(
  httpServer,
  { authenticate = authenticateSocketConnection, authenticateMobileClient = authenticateMobileSocket } = {},
) {
  const io = new Server(httpServer, {
    serveClient: false,
    transports: ["websocket", "polling"],
    allowRequest(request, done) {
      if (env.devQuickLoginEnabled) {
        // The first polling connection can close before Socket.IO authenticates the staff session.
        const { localAddress, remoteAddress } = request.socket;
        handshakeRequests.set(request, { headers: request.headers, socket: { localAddress, remoteAddress } });
      }
      done(null, true);
    },
    cors: {
      origin: env.corsOrigins,
      methods: ["GET", "POST"],
      allowedHeaders: ["Authorization"],
      credentials: false,
    },
  });
  io.use(async (socket, next) => {
    try {
      socket.data.staffUser = await authenticate(socket);
      return next();
    } catch (error) {
      return next(error);
    }
  });
  io.on("connection", (socket) => {
    const staffUser = socket.data.staffUser;
    if (staffUser.tokenExpiresAt) {
      // Closing the transport lets Socket.IO reconnect using the tab's current credential.
      const expiry = setTimeout(() => socket.conn.close(), Math.max(0, staffUser.tokenExpiresAt - Date.now()));
      socket.once("disconnect", () => clearTimeout(expiry));
    }
    const rooms = realtimeRoomsForStaff(staffUser);
    for (const room of rooms) socket.join(room);
    socket.emit("realtime.ready", {
      connected: true,
      role: staffUser.role,
      barangayId: staffUser.role === "BARANGAY_FACILITATOR" ? staffUser.barangayId : null,
      serverEventsOnly: true,
    });
    socket.onAny((eventName) => {
      socket.emit("realtime.error", {
        code: "CLIENT_EVENT_PUBLICATION_FORBIDDEN",
        message: `Clients cannot publish trusted event ${String(eventName).slice(0, 80)}.`,
      });
    });
  });
  attachMobileNamespace(io, authenticateMobileClient);
  configureRealtimePublisher(io);
  return io;
}
