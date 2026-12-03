import { decideIdentity, identityReviewEvidence } from "../mobile/mobileIdentity.service.js";
import { randomBytes } from "node:crypto";
import { publishStaffNotificationCreated } from "../staffNotifications/staffNotification.service.js";
import { Router } from "express";
import { z } from "zod";
import prisma from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { authenticateStaff } from "../../middleware/authenticate.js";
import { authorizeRoles } from "../../middleware/authorize.js";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { AppError } from "../../utils/AppError.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import { closeMobileSessionSockets, publishBeneficiaryEvent, publishMobileAccountUpdated } from "../../realtime/socket.js";
import { publishMobileSessionRevocations } from "../../realtime/notification.relay.js";
import { biometricRateLimiter } from "../../middleware/rateLimit.js";
import { authenticateMobile } from "./mobileAccount.auth.js";
import { beneficiaryAccessScope, BENEFICIARY_CREATE_ROLES } from "./beneficiary.policy.js";
import { assertNoPotentialDuplicateBeneficiary, beneficiarySelect, createBeneficiaryRecord } from "./beneficiary.service.js";
import { createBeneficiarySchema } from "./beneficiary.schemas.js";
import { resolveBeneficiaryDocumentPath } from "../documents/beneficiaryDocument.service.js";
import { approveIdentityAtLink, assertIntakeMatch, burialIntakeDecisionSchema, compareIntakeFace, completeRegistrationIntake, enrollPickupFaceAtLink, finishIntake, getStaffIntake, intakeCorrectionSchema, intakeDetailsSelect, intakeStaffScope, intakeToResponse, readIntakeSelfie, reviewBurialIntake } from "../mobile/mobileIntake.service.js";
import { DELETED_MOBILE_LOGIN_ISSUER, lockMobileAccount } from "../mobile/mobile.service.js";
import { notifyBeneficiaries } from "../mobile/mobileUpdates.service.js";
import { getProfileChangeReview, reviewProfileChange } from "../mobile/mobileIntake.service.js";
import { profileChangeReviewSchema, profileChangeScope } from "../mobile/profileChange.service.js";
import { normalizeMobileContact, registrationIntakeDetails, verifiedMobileNumber } from "../mobile/mobileContact.js";

const requestSchema = createBeneficiarySchema.pick({ firstName: true, middleName: true, lastName: true, birthDate: true }).extend({
  barangayId: z.uuid(), revision: z.number().int().positive().optional(),
}).strict();
const listSchema = z.object({
  status: z.enum(["PENDING", "LINKED", "REJECTED"]).default("PENDING"),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
}).strict();
const staffListSchema = listSchema.extend({ identity: z.literal("MATCHED").optional() });
const paramsSchema = z.object({ accountId: z.uuid() });
const intakeParams = z.object({ intakeId: z.uuid() });
const intakeRevision = z.int().positive().optional();
const decisionSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("LINK"), beneficiaryId: z.uuid(), confirmedIdentity: z.literal(true), revision: z.number().int().positive(), intakeRevision, note: z.string().trim().min(5).max(2000) }).strict(),
  z.object({ decision: z.literal("REGISTER_AND_LINK"), beneficiary: createBeneficiarySchema, confirmedIdentity: z.literal(true), revision: z.number().int().positive(), intakeRevision, note: z.string().trim().min(5).max(2000), verificationMethod: z.literal("IN_PERSON").optional() }).strict(),
  z.object({ decision: z.literal("RECOVERY"), beneficiaryId: z.uuid(), revision: z.number().int().positive(), intakeRevision, note: z.string().trim().min(5).max(500) }).strict(),
  z.object({ decision: z.literal("TRANSFER"), beneficiaryId: z.uuid(), confirmedIdentity: z.literal(true), revision: z.int().positive(), intakeRevision: z.int().positive(), note: z.string().trim().min(5).max(2000) }).strict(),
  z.object({ decision: z.literal("REJECT"), revision: z.number().int().positive(), intakeRevision, note: z.string().trim().min(5).max(2000), targets: intakeCorrectionSchema.shape.targets }).strict(),
]);
const accountSelect = {
  accountId: true, status: true, revision: true, firstName: true, middleName: true, lastName: true,
  birthDate: true, barangayId: true, beneficiaryId: true, reviewNote: true, reviewedAt: true, createdAt: true,
};
const phoneContactSelect = { contactNumber: true, verifiedAt: true, deletedAt: true };
const staffAccountSelect = { ...accountSelect, identityStatus: true, identityNote: true, identityDocumentId: true, beneficiary: { select: beneficiarySelect },
  phoneLogin: { select: phoneContactSelect },
  intakes: { where: { kind: "REGISTRATION" }, select: { intakeId: true, status: true, submittedAt: true } } };
function staffAccountResponse({ phoneLogin, ...account }) {
  const mobileNumber = verifiedMobileNumber(phoneLogin);
  return { ...account, phoneVerified: Boolean(phoneLogin?.verifiedAt), awaitingEvidence: account.status === "PENDING" && Boolean(phoneLogin) && account.intakes.length === 0,
    contact: { mobileNumber, mobileVerified: Boolean(mobileNumber), email: null, emailVerified: false } };
}
const conflict = () => new AppError(409, "MOBILE_LINK_CONFLICT", "This request or beneficiary link has changed. Refresh the requests before continuing.");
const movedAccountIssuer = "garantiyaid:transferred-login";
const movedAccountNotice = "This record now opens with another mobile number. Contact the barangay office if this was not you.";

export const mobileAccountRoutes = Router();
mobileAccountRoutes.use(authenticateMobile);
mobileAccountRoutes.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

mobileAccountRoutes.get("/barangays", validateQuery(listSchema.pick({ page: true, pageSize: true })), asyncHandler(async (req, res) => {
  const { page, pageSize } = req.validatedQuery;
  const where = { isActive: true };
  const [barangays, total] = await Promise.all([
    prisma.barangay.findMany({ where, select: { barangayId: true, barangayName: true, city: true, province: true }, orderBy: [{ barangayName: "asc" }, { barangayId: "asc" }], skip: (page - 1) * pageSize, take: pageSize }),
    prisma.barangay.count({ where }),
  ]);
  res.json({ success: true, data: { barangays, pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } } });
}));

mobileAccountRoutes.get("/me", asyncHandler(async (req, res) => {
  const account = await prisma.mobileBeneficiaryAccount.findUnique({
    where: { issuer_subject: req.mobileIdentity }, select: accountSelect,
  });
  // Mobile callers never receive a directory of other beneficiaries or possible matches.
  const found = account?.status === "LINKED" ? await prisma.beneficiary.findFirst({
    where: { beneficiaryId: account.beneficiaryId, status: { in: ["ACTIVE", "ARCHIVED"] } },
    select: { beneficiaryId: true, firstName: true, middleName: true, lastName: true, birthDate: true, barangayId: true, status: true, archiveReason: true },
  }) : null;
  if (!found) return res.json({ success: true, data: { account, beneficiary: null } });
  const { archiveReason, ...beneficiary } = found;
  if (beneficiary.status === "ARCHIVED") {
    return res.json({ success: true, data: { account: { ...account, status: "REJECTED", beneficiaryId: null,
      reviewNote: `Staff removed your beneficiary access. Reason: ${archiveReason} Contact your barangay office.` }, beneficiary: null } });
  }
  res.json({ success: true, data: { account, beneficiary } });
}));

mobileAccountRoutes.post("/link-request", validateBody(requestSchema), asyncHandler(async (req, res) => {
  const { revision, ...submitted } = req.validatedBody;
  const profile = { ...submitted, middleName: submitted.middleName ?? null };
  const barangay = await prisma.barangay.findFirst({ where: { barangayId: profile.barangayId, isActive: true }, select: { barangayId: true } });
  if (!barangay) throw new AppError(400, "INVALID_BARANGAY", "Choose an active service barangay.");
  try {
    const account = await prisma.$transaction(async tx => {
      const existing = await tx.mobileBeneficiaryAccount.findUnique({ where: { issuer_subject: req.mobileIdentity }, select: accountSelect });
      if (existing?.status === "LINKED") throw new AppError(409, "MOBILE_ACCOUNT_ALREADY_LINKED", "Your account is already linked. Contact the barangay office to correct your record.");
      if (existing?.status === "PENDING") {
        const unchanged = Object.entries(profile).every(([key, value]) => key === "birthDate"
          ? existing.birthDate.getTime() === value.getTime() : (existing[key] ?? null) === (value ?? null));
        if (unchanged) return existing;
      }
      let saved;
      if (existing) {
        if (revision !== existing.revision) throw conflict();
        const updated = await tx.mobileBeneficiaryAccount.updateMany({
          where: { accountId: existing.accountId, revision, status: { not: "LINKED" } },
          data: { ...profile, middleName: profile.middleName ?? null, status: "PENDING", revision: { increment: 1 }, reviewNote: null, reviewedAt: null, reviewedById: null },
        });
        if (updated.count !== 1) throw conflict();
        saved = await tx.mobileBeneficiaryAccount.findUniqueOrThrow({ where: { accountId: existing.accountId }, select: accountSelect });
      } else {
        if (revision !== undefined) throw conflict();
        saved = await tx.mobileBeneficiaryAccount.create({ data: { ...req.mobileIdentity, ...profile }, select: accountSelect });
      }
      await tx.auditLog.create({ data: {
        actorType: "BENEFICIARY", action: "MOBILE_LINK_REQUESTED", entityAffected: "MOBILE_ACCOUNT", recordId: saved.accountId,
        ipAddress: clientIpAddress(req), details: { revision: saved.revision },
      } });
      return saved;
    });
    res.json({ success: true, data: { account } });
  } catch (error) { if (error.code === "P2002") throw conflict(); throw error; }
}));

export const staffMobileAccountRoutes = Router();
staffMobileAccountRoutes.use(authenticateStaff, authorizeRoles(...BENEFICIARY_CREATE_ROLES));
staffMobileAccountRoutes.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

staffMobileAccountRoutes.get("/", validateQuery(staffListSchema), asyncHandler(async (req, res) => {
  const { status, identity, page, pageSize } = req.validatedQuery;
  const scope = beneficiaryAccessScope(req.staffUser);
  const where = { status, ...(status === "LINKED" ? {
    beneficiary: { is: { ...scope, status: { not: "ARCHIVED" } } }, ...(identity && { identityStatus: identity }),
  } : scope), ...(status === "REJECTED" && { issuer: { notIn: [movedAccountIssuer, DELETED_MOBILE_LOGIN_ISSUER] } }) };
  const [accounts, total] = await Promise.all([
    prisma.mobileBeneficiaryAccount.findMany({ where, select: staffAccountSelect, orderBy: [{ createdAt: "asc" }, { accountId: "asc" }], skip: (page - 1) * pageSize, take: pageSize }),
    prisma.mobileBeneficiaryAccount.count({ where }),
  ]);
  res.json({ success: true, data: { accounts: accounts.map(staffAccountResponse), mobileAuthenticationConfigured: Boolean(env.mobileAuthPublicKey || env.mobileAuthMode !== "DISABLED" && env.mobileAuthSecret), pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } } });
}));

staffMobileAccountRoutes.get("/summary", asyncHandler(async (req, res) => {
  const [accounts, burials, profileChangePendingCount] = await Promise.all([
    prisma.mobileBeneficiaryAccount.count({ where: { status: "PENDING", ...beneficiaryAccessScope(req.staffUser) } }),
    prisma.mobileIntake.count({ where: { kind: "BURIAL", status: "SUBMITTED", ...intakeStaffScope(req.staffUser) } }),
    prisma.mobileIntake.count({ where: { ...profileChangeScope(req.staffUser), status: "SUBMITTED" } }),
  ]);
  res.json({ success: true, data: { pendingCount: accounts + burials, profileChangePendingCount } });
}));

const profileChangeListSchema = listSchema.pick({ page: true, pageSize: true }).extend({
  status: z.enum(["SUBMITTED", "CORRECTION", "COMPLETED", "REJECTED"]).default("SUBMITTED"),
});
staffMobileAccountRoutes.get("/profile-changes", validateQuery(profileChangeListSchema), asyncHandler(async (req, res) => {
  const { status, page, pageSize } = req.validatedQuery;
  const where = { ...profileChangeScope(req.staffUser), status };
  const [intakes, total] = await Promise.all([
    prisma.mobileIntake.findMany({ where, select: { intakeId: true, status: true, submittedAt: true,
      account: { select: { beneficiary: { select: { beneficiaryId: true, firstName: true, middleName: true, lastName: true,
        barangay: { select: { barangayName: true, city: true } } } } } } },
      orderBy: [{ submittedAt: status === "SUBMITTED" ? "asc" : "desc" }, { intakeId: "asc" }],
      skip: (page - 1) * pageSize, take: pageSize }),
    prisma.mobileIntake.count({ where }),
  ]);
  res.json({ success: true, data: { intakes: intakes.map(({ account, ...intake }) => ({ ...intake, beneficiary: account.beneficiary })),
    pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } } });
}));

staffMobileAccountRoutes.get("/profile-changes/:intakeId", validateParams(intakeParams), asyncHandler(async (req, res) => {
  const intake = await getProfileChangeReview(req.validatedParams.intakeId, req.staffUser);
  res.json({ success: true, data: { intake } });
}));

staffMobileAccountRoutes.post("/profile-changes/:intakeId/decision", validateParams(intakeParams), validateBody(profileChangeReviewSchema),
  asyncHandler(async (req, res) => {
    const { intakeId } = req.validatedParams;
    const { status, beneficiaryId, notificationType } = await reviewProfileChange(intakeId, req.staffUser, req.validatedBody, clientIpAddress(req));
    await notifyBeneficiaries([{ beneficiaryId, type: notificationType, key: `profile-change:${intakeId}:${req.validatedBody.revision}` }]);
    publishBeneficiaryEvent(beneficiaryId, { type: "MOBILE_ACCOUNT_UPDATED" });
    res.json({ success: true, data: { intakeId, status } });
  }));

staffMobileAccountRoutes.get("/intakes", validateQuery(listSchema), asyncHandler(async (req, res) => {
  const { status, page, pageSize } = req.validatedQuery;
  const where = { kind: "BURIAL", status: { PENDING: "SUBMITTED", LINKED: "COMPLETED", REJECTED: "CORRECTION" }[status], ...intakeStaffScope(req.staffUser) };
  const [intakes, total] = await Promise.all([
    prisma.mobileIntake.findMany({ where, select: { intakeId: true, status: true, submittedAt: true, account: { select: accountSelect } },
      orderBy: [{ submittedAt: "desc" }, { intakeId: "asc" }], skip: (page - 1) * pageSize, take: pageSize }),
    prisma.mobileIntake.count({ where }),
  ]);
  res.json({ success: true, data: { intakes, pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } } });
}));

staffMobileAccountRoutes.get("/intakes/:intakeId", validateParams(intakeParams), asyncHandler(async (req, res) => {
  const { account: { phoneLogin, beneficiary, ...account }, ...intake } = await getStaffIntake(req.validatedParams.intakeId, req.staffUser,
    { ...intakeDetailsSelect, account: { select: { ...accountSelect, phoneLogin: { select: phoneContactSelect },
      beneficiary: { select: { barangay: { select: { barangayName: true, city: true } } } },
    } } });
  const details = intake.kind === "REGISTRATION" ? registrationIntakeDetails(intake.details, phoneLogin) : intake.details;
  res.json({ success: true, data: { intake: { ...intakeToResponse(intake, true), details, account,
    ...(intake.kind === "BURIAL" && { applicantBarangay: beneficiary?.barangay ?? null }),
  } } });
}));

staffMobileAccountRoutes.get("/intakes/:intakeId/documents/:fileId", validateParams(intakeParams.extend({ fileId: z.uuid() })), asyncHandler(async (req, res) => {
  const { intakeId, fileId } = req.validatedParams;
  const { files } = await getStaffIntake(intakeId, req.staffUser, { files: true });
  const file = files.find(item => item.fileId === fileId);
  if (!file) throw new AppError(404, "DOCUMENT_NOT_FOUND", "Submitted document was not found.");
  res.type(file.mimeType).sendFile(resolveBeneficiaryDocumentPath(file.filePath));
}));

staffMobileAccountRoutes.get("/intakes/:intakeId/selfie", authorizeRoles("SYSTEM_ADMIN"), validateParams(intakeParams), asyncHandler(async (req, res) => {
  const intake = await getStaffIntake(req.validatedParams.intakeId, req.staffUser, { intakeId: true, selfie: true, selfieExpiresAt: true });
  const { mimeType, buffer } = readIntakeSelfie(intake);
  try {
    await prisma.auditLog.create({ data: { userId: req.auth.userId, action: "MOBILE_SELFIE_PREVIEWED", entityAffected: "MOBILE_ACCOUNT", recordId: intake.intakeId } });
    res.once("close", () => buffer.fill(0));
    res.type(mimeType).send(buffer);
  } catch (error) { buffer.fill(0); throw error; }
}));

staffMobileAccountRoutes.post("/intakes/:intakeId/face-check", biometricRateLimiter, validateParams(intakeParams),
  validateBody(z.object({ revision: z.int().positive(), beneficiaryId: z.uuid().optional() }).strict()),
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await compareIntakeFace(req.validatedParams.intakeId, req.staffUser, req.validatedBody) });
  }));

staffMobileAccountRoutes.post("/intakes/:intakeId/burial-review", validateParams(intakeParams), validateBody(burialIntakeDecisionSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await reviewBurialIntake(req.validatedParams.intakeId, req.staffUser, req.validatedBody) });
}));

staffMobileAccountRoutes.get("/:accountId", validateParams(paramsSchema), asyncHandler(async (req, res) => {
  const scope = beneficiaryAccessScope(req.staffUser);
  const account = await prisma.mobileBeneficiaryAccount.findFirst({ where: { accountId: req.validatedParams.accountId,
    issuer: { not: DELETED_MOBILE_LOGIN_ISSUER },
    OR: [{ status: { not: "LINKED" }, ...scope }, { status: "LINKED", beneficiary: { is: { ...scope, status: { not: "ARCHIVED" } } } }] }, select: { ...staffAccountSelect, identityConsentId: true } });
  if (!account) throw new AppError(404, "MOBILE_REQUEST_NOT_FOUND", "Mobile account request was not found.");
  const { identityConsentId, ...publicAccount } = account;
  const identityEvidence = account.status === "LINKED" ? await identityReviewEvidence({ ...publicAccount, identityConsentId }) : null;
  res.json({ success: true, data: { account: { ...staffAccountResponse(publicAccount), identityEvidence } } });
}));

staffMobileAccountRoutes.post("/:accountId/delete", authorizeRoles("SYSTEM_ADMIN"), validateParams(paramsSchema),
  validateBody(z.object({ revision: z.int().positive(), reason: z.string().trim().min(5).max(500) }).strict()), asyncHandler(async (req, res) => {
    const { accountId } = req.validatedParams;
    const { revision, reason } = req.validatedBody;
    let sessionIds;
    try {
      sessionIds = await prisma.$transaction(async tx => {
        const request = await tx.mobileBeneficiaryAccount.findUnique({ where: { accountId }, select: {
          issuer: true, revision: true, beneficiaryId: true, phoneLogin: { select: { accountId: true } },
        } });
        if (request?.issuer === DELETED_MOBILE_LOGIN_ISSUER) return [];
        if (!request?.phoneLogin) throw new AppError(404, "MOBILE_LOGIN_NOT_FOUND", "This request has no mobile phone login to delete.");
        if (request.revision !== revision) throw conflict();
        const login = await lockMobileAccount(tx, request.phoneLogin.accountId);
        if (login.linkId !== accountId) throw conflict();

        const now = new Date();
        const sessions = await tx.beneficiaryMobileSession.updateManyAndReturn({
          where: { accountId: login.accountId, revokedAt: null }, data: { revokedAt: now }, select: { sessionId: true },
        });
        await tx.beneficiaryMobilePushDevice.deleteMany({ where: { accountId: login.accountId } });
        await tx.beneficiaryMobileOtp.updateMany({ where: { accountId: login.accountId, consumedAt: null }, data: { consumedAt: now } });
        await tx.beneficiaryMobileAccount.update({ where: { accountId: login.accountId }, data: {
          contactNumber: `deleted:${randomBytes(9).toString("base64url")}`, registration: {}, linkId: null,
          deletedAt: now, verifiedAt: null, passwordHash: null, failedPasswordAttempts: 0, passwordLockedUntil: null,
        } });
        await tx.mobileBeneficiaryAccount.update({ where: { accountId }, data: {
          issuer: DELETED_MOBILE_LOGIN_ISSUER, subject: accountId, status: "REJECTED", beneficiaryId: null,
          revision: { increment: 1 }, reviewedAt: now, reviewedById: req.auth.userId,
        } });
        await tx.auditLog.create({ data: {
          userId: req.auth.userId, action: "MOBILE_ACCOUNT_DELETED", entityAffected: "MOBILE_ACCOUNT", recordId: accountId,
          ipAddress: clientIpAddress(req), details: { beneficiaryId: request.beneficiaryId, reason, revokedSessions: sessions.length },
        } });
        return sessions.map(session => session.sessionId);
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      if (error.code === "P2034" || error.code === "MOBILE_ACCOUNT_DELETED") throw conflict();
      throw error;
    }
    for (const sessionId of sessionIds) closeMobileSessionSockets(sessionId);
    if (sessionIds.length) void publishMobileSessionRevocations(sessionIds);
    res.json({ success: true, data: { deleted: true } });
  }));

async function transferLinkedAccount(tx, { existing, intake, beneficiaryId, scope, userId, note, ipAddress }) {
  if (!existing.phoneLogin?.verifiedAt || !intake?.files.some(file => file.isPhotoId)) {
    throw new AppError(409, "MOBILE_TRANSFER_EVIDENCE_REQUIRED", "The new number must be OTP verified and submit a photo ID and live selfie.");
  }
  await assertIntakeMatch(tx, intake, beneficiaryId);
  const target = await tx.mobileBeneficiaryAccount.findFirst({
    where: { beneficiaryId, status: "LINKED", beneficiary: { is: { ...scope, barangayId: existing.barangayId, status: "ACTIVE" } } },
    select: { ...accountSelect, phoneLogin: { select: { accountId: true, verifiedAt: true } } },
  });
  if (!target?.phoneLogin?.verifiedAt) {
    throw new AppError(409, "MOBILE_TRANSFER_TARGET_NOT_FOUND", "Select an active beneficiary with a verified linked number in this barangay.");
  }
  const { phoneLogin: oldPhone, ...account } = target;
  const now = new Date();
  // Separate the old login from both the official record and the new number's recovery evidence.
  const removedLink = await tx.mobileBeneficiaryAccount.create({ data: {
    issuer: movedAccountIssuer, subject: existing.accountId, status: "REJECTED", reviewNote: movedAccountNotice,
    firstName: target.firstName, middleName: target.middleName, lastName: target.lastName,
    birthDate: target.birthDate, barangayId: existing.barangayId, reviewedById: userId, reviewedAt: now,
  }, select: { accountId: true } });
  await tx.beneficiaryMobileAccount.update({ where: { accountId: oldPhone.accountId }, data: { linkId: removedLink.accountId } });
  await tx.beneficiaryMobileAccount.update({ where: { accountId: existing.phoneLogin.accountId }, data: { linkId: target.accountId } });
  await tx.mobileBeneficiaryAccount.update({ where: { accountId: target.accountId }, data: { revision: { increment: 1 } } });
  const sessions = await tx.beneficiaryMobileSession.findMany({ where: { accountId: oldPhone.accountId, revokedAt: null }, select: { sessionId: true } });
  await tx.beneficiaryMobileSession.updateMany({ where: { accountId: oldPhone.accountId, revokedAt: null }, data: { revokedAt: now } });
  await tx.beneficiaryMobilePushDevice.deleteMany({ where: { accountId: oldPhone.accountId } });

  const changed = await tx.mobileBeneficiaryAccount.updateMany({ where: { accountId: existing.accountId, status: "PENDING", revision: existing.revision },
    data: { status: "REJECTED", reviewNote: "Account recovery completed. The verified number now opens the existing record.",
      reviewedById: userId, reviewedAt: now, revision: { increment: 1 } } });
  if (changed.count !== 1) throw conflict();
  await finishIntake(tx, intake, "COMPLETED");
  await tx.auditLog.create({ data: { userId, action: "MOBILE_ACCOUNT_TRANSFERRED", entityAffected: "MOBILE_ACCOUNT", recordId: target.accountId, ipAddress,
    details: { beneficiaryId, requestId: existing.accountId, intakeId: intake.intakeId, faceCheckSource: intake.faceCheck.source, revokedSessions: sessions.length, note } } });
  return { account: { ...account, revision: account.revision + 1 }, notifications: [], transferredSessions: sessions, mobileLoginId: existing.phoneLogin.accountId };
}

staffMobileAccountRoutes.post("/:accountId/decision", validateParams(paramsSchema), validateBody(decisionSchema), asyncHandler(async (req, res) => {
  const { accountId } = req.validatedParams;
  const { decision, revision, note, targets, intakeRevision: evidenceRevision, beneficiary: registration, verificationMethod } = req.validatedBody;
  const registering = decision === "REGISTER_AND_LINK";
  const linking = decision === "LINK" || registering;
  const inPerson = verificationMethod === "IN_PERSON";
  if (inPerson && req.staffUser.role !== "SYSTEM_ADMIN") {
    throw new AppError(403, "IN_PERSON_REVIEW_FORBIDDEN", "A System Administrator must complete the in-person identity review.");
  }
  if (decision === "TRANSFER" && req.staffUser.role !== "SYSTEM_ADMIN") {
    throw new AppError(403, "MOBILE_TRANSFER_FORBIDDEN", "A System Administrator must approve a move to another mobile number.");
  }
  const scope = beneficiaryAccessScope(req.staffUser);
  const ipAddress = clientIpAddress(req);
  try {
    const { account, registrationProgram, notifications, transferredSessions = [], mobileLoginId, identityApproved, contactMismatch } = await prisma.$transaction(async tx => {
      let { beneficiaryId } = req.validatedBody;
      const existing = await tx.mobileBeneficiaryAccount.findFirst({ where: { accountId, ...scope }, select: {
        ...accountSelect, phoneLogin: { select: { accountId: true, ...phoneContactSelect } },
        intakes: { where: { kind: "REGISTRATION" }, select: { intakeId: true, kind: true, status: true, revision: true, details: true, faceCheck: true, files: true, submittedAt: true } },
      } });
      if (!existing) throw new AppError(404, "MOBILE_REQUEST_NOT_FOUND", "Mobile account request was not found.");
      if (existing.status !== "PENDING" || existing.revision !== revision) throw conflict();
      const intake = existing.intakes?.[0];
      if (linking && existing.phoneLogin && !intake) {
        throw new AppError(409, "MOBILE_REGISTRATION_EVIDENCE_REQUIRED", "The beneficiary must submit their photo ID and live selfie from the mobile app before you can link this request.");
      }
      if (intake && (intake.status !== "SUBMITTED" || intake.revision !== evidenceRevision)) throw conflict();
      if (decision === "TRANSFER") {
        return transferLinkedAccount(tx, { existing, intake, beneficiaryId, scope, userId: req.auth.userId, note, ipAddress });
      }
      if (decision === "RECOVERY") {
        const occupied = await tx.beneficiary.findFirst({ where: { beneficiaryId, ...scope, barangayId: existing.barangayId,
          mobileAccount: { is: { status: "LINKED" } } }, select: { beneficiaryId: true } });
        if (!occupied) throw conflict();
      }
      let linkTarget;
      if (decision === "LINK") {
        linkTarget = await tx.beneficiary.findFirst({ where: { beneficiaryId, status: "ACTIVE", ...scope },
          select: { beneficiaryId: true, barangayId: true, contactNumber: true } });
        if (!linkTarget) throw new AppError(404, "BENEFICIARY_NOT_FOUND", "An active beneficiary in your authorized area was not found.");
        if (linkTarget.barangayId !== existing.barangayId) throw new AppError(409, "MOBILE_BARANGAY_MISMATCH", "The requested barangay differs from the beneficiary record. Correct the request or verified record before linking.");
      }
      if (inPerson) {
        if (!existing.phoneLogin?.verifiedAt || !intake?.files.some(file => file.isPhotoId)) {
          throw new AppError(409, "IN_PERSON_REVIEW_EVIDENCE_REQUIRED", "In-person review requires a phone-verified request with a submitted photo ID.");
        }
        if (!["NOT_CHECKED", "UNAVAILABLE"].includes(intake.faceCheck?.result)) {
          throw new AppError(409, "IN_PERSON_REVIEW_UNAVAILABLE", "Review the latest face-check result. A failed match requires a correction.");
        }
      } else if (intake && linking) {
        await assertIntakeMatch(tx, intake, beneficiaryId);
      }
      const verifiedNumber = verifiedMobileNumber(existing.phoneLogin);
      let contactNumber, contactSource, contactMismatch;
      if (registering) {
        if (registration.barangayId && registration.barangayId !== existing.barangayId) {
          throw new AppError(409, "MOBILE_BARANGAY_MISMATCH", "The new record must use the request's barangay. Request a correction if the barangay is wrong.");
        }
        const identityChanged = registration.birthDate.getTime() !== existing.birthDate.getTime()
          || ["firstName", "middleName", "lastName"].some(field => (registration[field] ?? null) !== existing[field]);
        if (identityChanged) await assertNoPotentialDuplicateBeneficiary(existing, tx);
        contactNumber = registration.contactNumber ?? verifiedNumber;
        if (contactNumber) contactSource = contactNumber === verifiedNumber ? "MOBILE_VERIFIED" : "STAFF_EDIT";
        beneficiaryId = await createBeneficiaryRecord(tx, { ...registration, barangayId: existing.barangayId, contactNumber }, req.staffUser, {
          ipAddress, source: "MOBILE_ACCOUNT_REQUEST",
        });
      }
      if (linkTarget && verifiedNumber) {
        contactNumber = linkTarget.contactNumber?.trim() ? linkTarget.contactNumber : verifiedNumber;
        if (!linkTarget.contactNumber?.trim()) {
          await tx.beneficiary.update({ where: { beneficiaryId }, data: { contactNumber } });
        }
        if (normalizeMobileContact(contactNumber) === verifiedNumber) contactSource = "MOBILE_VERIFIED";
        else {
          contactSource = "EXISTING_RECORD";
          contactMismatch = { record: contactNumber, mobile: verifiedNumber };
        }
      }
      const updated = await tx.mobileBeneficiaryAccount.updateMany({
        where: { accountId, status: "PENDING", revision, ...scope },
        data: { status: linking ? "LINKED" : "REJECTED", beneficiaryId: linking ? beneficiaryId : null, revision: { increment: 1 }, reviewNote: registering ? null : decision === "RECOVERY" ? "Contact the barangay office for assisted account recovery using your existing record." : note, reviewedAt: new Date(), reviewedById: req.auth.userId },
      });
      if (updated.count !== 1) throw conflict();
      const completion = intake && linking ? await completeRegistrationIntake(tx, intake, beneficiaryId) : null;
      const identityApproved = Boolean(completion) && await approveIdentityAtLink(tx, {
        accountId, intake, photoIdDocumentId: completion.photoIdDocumentId, staffUserId: req.auth.userId, inPerson });
      const pickupFaceStatus = identityApproved && !inPerson && await enrollPickupFaceAtLink(tx, intake, beneficiaryId, ipAddress);
      if (completion) await finishIntake(tx, intake, "COMPLETED", {}, undefined, completion.details);
      if (intake && !linking) await finishIntake(tx, intake, "CORRECTION", { note: decision === "RECOVERY" ? "Contact the barangay office for account recovery." : note, targets: targets ?? [] });
      await tx.auditLog.create({ data: {
        userId: req.auth.userId, action: linking ? "MOBILE_ACCOUNT_LINKED" : decision === "RECOVERY" ? "MOBILE_ACCOUNT_RECOVERY_REFERRED" : "MOBILE_LINK_REJECTED", entityAffected: "MOBILE_ACCOUNT", recordId: accountId,
        ipAddress, details: { beneficiaryId: beneficiaryId ?? null, revision: revision + 1, note,
          ...(contactSource && { contactSource, contactNumber, verifiedMobileNumber: verifiedNumber }),
          ...(inPerson && { verificationMethod, intakeId: intake.intakeId, intakeRevision: evidenceRevision, faceCheckResult: intake.faceCheck.result }),
          ...(pickupFaceStatus && { pickupFaceStatus }),
          ...(identityApproved && { identityAutoApproved: true, identityDocumentId: completion.photoIdDocumentId,
            ...(inPerson ? { identityCheck: "IN_PERSON" } : { faceCheckSource: intake.faceCheck.source }) }) },
      } });
      const account = await tx.mobileBeneficiaryAccount.findUniqueOrThrow({ where: { accountId }, select: accountSelect });
      return { account, registrationProgram: completion?.registrationProgram, notifications: completion?.notifications ?? [], mobileLoginId: existing.phoneLogin?.accountId,
        identityApproved: identityApproved ? { beneficiaryId } : null, contactMismatch };
    }, { isolationLevel: "Serializable" });
    for (const session of transferredSessions) closeMobileSessionSockets(session.sessionId);
    publishMobileAccountUpdated(mobileLoginId);
    for (const notice of notifications) publishStaffNotificationCreated(notice);
    if (identityApproved) await notifyBeneficiaries([{ beneficiaryId: identityApproved.beneficiaryId, type: "IDENTITY_APPROVED", key: `identity:${accountId}:link` }]);
    res.json({ success: true, data: { account: { ...account, registrationProgram }, ...(contactMismatch && { contactMismatch }) } });
  } catch (error) {
    if (error.code === "P2034" || (decision === "TRANSFER" && error.code === "P2002")) throw conflict();
    if (registering && error.code === "P2002") throw new AppError(409, "POSSIBLE_DUPLICATE_BENEFICIARY", "The email or PhilSys number may belong to an existing beneficiary. Search the records before continuing.");
    if (error.code === "P2002") throw new AppError(409, "BENEFICIARY_ALREADY_LINKED", "This beneficiary already has a linked mobile account. Do not create another beneficiary; ask the administrator to review account ownership.");
    throw error;
  }
}));

staffMobileAccountRoutes.post("/:accountId/identity", authorizeRoles("SYSTEM_ADMIN"), validateParams(paramsSchema),
  validateBody(z.object({ decision: z.enum(["APPROVE","RETURN"]), revision: z.number().int().positive(), note: z.string().trim().min(5).max(500) }).strict()),
  asyncHandler(async (req,res) => {
    res.json({ success: true, data: await decideIdentity(req.validatedParams.accountId, req.auth.userId, req.validatedBody) });
  }));
