import { Router } from "express";
import prisma from "../../lib/prisma.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate.js";
import { chatbotRateLimiter } from "../../middleware/rateLimit.js";
import { createMobileSupportRequest, getMobileSupportRequest, listMobileSupportRequests, replyMobileSupportRequest } from "./mobileSupport.service.js";
import { mobileSupportCreateSchema, mobileSupportReplySchema, mobileSupportParamsSchema, mobileSupportListSchema } from "./mobile.schemas.js";
import { uploadBeneficiaryDocument } from "../documents/beneficiaryDocument.upload.js";
import { beneficiaryDocumentParamsSchema } from "../documents/beneficiaryDocument.schemas.js";
import { downloadMobileDocument, listMobileDocuments, listMobileDocumentRequirements, uploadMobileDocument } from "./mobileDocuments.controller.js";
import { mobileDocumentRequirementQuerySchema } from "./mobile.schemas.js";
import { getMobileOverview } from "./mobileOverview.service.js";
import { issueMobileClaimPass } from "./mobileClaimPass.service.js";
import { getMobileWallet } from "./mobileWallet.service.js";
import { createMobileWallet, findTransferRecipient, mobileTransferEntry, mobileWalletSummary, sendMobileTransfer } from "./mobileWalletActions.service.js";
import { mobileWalletRecipientParamsSchema, mobileWalletTransferSchema } from "./mobile.schemas.js";
import { AppError } from "../../utils/AppError.js";
import { getMobileBiometrics, giveMobileBiometricConsent, revokeMobileBiometricConsent } from "./mobileBiometrics.service.js";
import { mobileBiometricConsentSchema, mobileBiometricConsentParamsSchema } from "./mobile.schemas.js";
import { getMobileNotifications, readMobileNotification } from "./mobileNotifications.service.js";
import { mobileNotificationParamsSchema, mobilePushDeviceSchema } from "./mobile.schemas.js";
import { getMobilePushDevice, registerMobilePushDevice, removeMobilePushDevice } from "./mobilePush.service.js";
import { notifyBeneficiaries } from "./mobileUpdates.service.js";
import { closeMobileSessionSockets } from "../../realtime/socket.js";
import { mobileAuthenticationRateLimiter } from "../../middleware/rateLimit.js";
import { mobileOtpRequestSchema, mobileOtpVerificationSchema, mobileProfileSchema, mobileRegistrationSchema } from "./mobile.schemas.js";
import { assertMobileBeneficiaryAccess, authenticateMobile, logoutMobile, mobileProfile, registerMobile, requestMobileOtp, updateMobileProfile, verifyMobileOtp } from "./mobile.service.js";

import { z } from "zod";
import { biometricRateLimiter } from "../../middleware/rateLimit.js";
import { uploadBiometricCapture } from "../biometrics/biometric.upload.js";
import { submitIdentity } from "./mobileIdentity.service.js";
import { enrollMobileFace } from "./mobileFaceEnrollment.service.js";
import mobileChatRoutes from "../chatbot/mobileChat.routes.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import { burialLetterRateLimiter } from "../../middleware/rateLimit.js";
import { burialIdSchema } from "../burial/burial.schemas.js";
import { burialLetterDownloadAction, getMobileBurialLetter, listMobileBurialReferrals } from "../burial/burialApplicant.service.js";
import { uploadMobileIntakeFiles } from "../documents/beneficiaryDocument.upload.js";
import { listOwnedIntakes, submitMobileIntake } from "./mobileIntake.service.js";
import { submitMobileEnrollment } from "./mobileEnrollment.service.js";
import { loginMobileWithPassword, requestMobilePasswordReset, resetMobilePassword, setMobilePassword } from "./mobilePassword.service.js";
import { mobilePasswordChangeSchema, mobilePasswordLoginSchema, mobilePasswordResetRequestSchema, mobilePasswordResetSchema } from "./mobile.schemas.js";

const mobileRoutes = Router();
mobileRoutes.use((_req,res,next) => { res.set("Cache-Control","private, no-store"); next(); });

mobileRoutes.get("/auth/barangays", asyncHandler(async (_req, res) => {
  const barangays = await prisma.barangay.findMany({
    where: { isActive: true }, orderBy: [{ city: "asc" }, { barangayName: "asc" }],
    select: { barangayId: true, barangayCode: true, barangayName: true, city: true, province: true },
  });
  res.json({ success: true, data: barangays.map(({ barangayId, ...area }) => ({ id: barangayId, ...area })) });
}));

mobileRoutes.post("/auth/register", mobileAuthenticationRateLimiter, validateBody(mobileRegistrationSchema), asyncHandler(async (req, res) => {
  res.status(201).json({ success: true, data: await registerMobile(req.validatedBody) });
}));
mobileRoutes.post("/auth/otp/request", mobileAuthenticationRateLimiter, validateBody(mobileOtpRequestSchema), asyncHandler(async (req, res) => {
  res.status(202).json({ success: true, data: await requestMobileOtp(req.validatedBody) });
}));
mobileRoutes.post("/auth/otp/verify", mobileAuthenticationRateLimiter, validateBody(mobileOtpVerificationSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await verifyMobileOtp(req.validatedBody) });
}));
mobileRoutes.post("/auth/password/login", mobileAuthenticationRateLimiter, validateBody(mobilePasswordLoginSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await loginMobileWithPassword(req.validatedBody) });
}));
mobileRoutes.post("/auth/password/reset/request", mobileAuthenticationRateLimiter, validateBody(mobilePasswordResetRequestSchema), asyncHandler(async (req, res) => {
  res.status(202).json({ success: true, data: await requestMobilePasswordReset(req.validatedBody) });
}));
mobileRoutes.post("/auth/password/reset", mobileAuthenticationRateLimiter, validateBody(mobilePasswordResetSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await resetMobilePassword(req.validatedBody) });
}));

mobileRoutes.use(["/beneficiaries/me", "/auth/logout", "/intakes"], asyncHandler(async (req, _res, next) => {
  req.mobileSession = await authenticateMobile(req.get("authorization"));
  next();
}));
mobileRoutes.get("/intakes", asyncHandler(async (req, res) => {
  res.json({ success: true, data: { intakes: await listOwnedIntakes(req.mobileSession) } });
}));
mobileRoutes.post("/intakes", (req, _res, next) => { assertMobileBeneficiaryAccess(req.mobileSession.account); next(); }, biometricRateLimiter, uploadMobileIntakeFiles, asyncHandler(async (req, res) => {
  res.json({ success: true, data: { intake: await submitMobileIntake(req.mobileSession, req.body?.submission, req.files) } });
}));
mobileRoutes.get("/beneficiaries/me", (req, res) => {
  res.json({ success: true, data: mobileProfile(req.mobileSession.account) });
});
mobileRoutes.get("/beneficiaries/me/document-requirements", validateQuery(mobileDocumentRequirementQuerySchema), listMobileDocumentRequirements);
// A password can be set before the office links the account.
mobileRoutes.put("/beneficiaries/me/password", mobileAuthenticationRateLimiter, validateBody(mobilePasswordChangeSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await setMobilePassword(req.mobileSession, req.validatedBody) });
}));
// Phone alerts are registered for the current session only, before or after the link; the token is never returned.
mobileRoutes.get("/beneficiaries/me/push-device", asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getMobilePushDevice(req.mobileSession) });
}));
mobileRoutes.put("/beneficiaries/me/push-device", mobileAuthenticationRateLimiter, validateBody(mobilePushDeviceSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await registerMobilePushDevice(req.mobileSession, req.validatedBody) });
}));
mobileRoutes.delete("/beneficiaries/me/push-device", asyncHandler(async (req, res) => {
  res.json({ success: true, data: await removeMobilePushDevice(req.mobileSession) });
}));
mobileRoutes.get("/beneficiaries/me/notifications", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await getMobileNotifications(req.mobileSession) });
}));
mobileRoutes.patch("/beneficiaries/me/notifications/:notificationId/read", validateParams(mobileNotificationParamsSchema), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await readMobileNotification(req.mobileSession, req.validatedParams.notificationId) });
}));
// The beneficiary's own chatbot conversations, kept with the account (not the phone); signed in, linked or not.
mobileRoutes.use("/beneficiaries/me/chat", mobileChatRoutes);
mobileRoutes.use("/beneficiaries/me", (req, res, next) => {
  assertMobileBeneficiaryAccess(req.mobileSession.account);
  if (req.method === "PATCH" && req.path === "/") return next();
  if (!req.mobileSession.account.beneficiaryId) return res.status(409).json({ success: false, error: { code: "LINK_REQUIRED", message: "Your barangay must link your account to its beneficiary record first." } });
  next();
});
mobileRoutes.get("/beneficiaries/me/burial-referrals", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: { referrals: await listMobileBurialReferrals(req.mobileSession.account.beneficiaryId) } });
}));
mobileRoutes.get("/beneficiaries/me/burial-referrals/:referralId/letter.pdf", burialLetterRateLimiter, validateParams(burialIdSchema), asyncHandler(async (req, res) => {
  const { referralId } = req.validatedParams;
  const { beneficiaryId } = req.mobileSession.account;
  const { reference, bytes } = await getMobileBurialLetter(beneficiaryId, referralId);
  await prisma.auditLog.create({ data: { actorType: "BENEFICIARY", action: burialLetterDownloadAction,
    entityAffected: "BURIAL_REFERRAL", recordId: referralId, ipAddress: clientIpAddress(req), details: { beneficiaryId } } });
  res.set("Cache-Control", "no-store").attachment(`garantiyaid-${reference}.pdf`).type("application/pdf").send(bytes);
}));
mobileRoutes.post("/beneficiaries/me/identity", biometricRateLimiter, uploadBiometricCapture,
  validateBody(z.object({ documentId: z.uuid(), consentId: z.uuid(), consentVersion: z.literal("id-selfie-v1") }).strict()), asyncHandler(async (req, res) => {
    res.json({ success: true, data: await submitIdentity(req.mobileSession, req.validatedBody, req.file) });
  }));
// Face registration from the app: the same biometric profile the facilitator's face check reads at claiming.
const faceEnrollmentBody = z.object({ consentId: z.preprocess((value) => (value === "" ? undefined : value), z.uuid().optional()) }).strict();
for (const [path, reenroll] of [["/beneficiaries/me/biometrics/enroll", false], ["/beneficiaries/me/biometrics/re-enroll", true]]) {
  mobileRoutes.post(path, biometricRateLimiter, uploadBiometricCapture, validateBody(faceEnrollmentBody), asyncHandler(async (req, res) => {
    const result = await enrollMobileFace(req.mobileSession, req.validatedBody, req.file, { ipAddress: clientIpAddress(req), reenroll });
    res.status(reenroll ? 200 : 201).json({ success: true, data: result });
  }));
}
mobileRoutes.get("/beneficiaries/me/overview", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await getMobileOverview(req.mobileSession) });
}));
mobileRoutes.post("/beneficiaries/me/enrollments", validateBody(z.object({ programId: z.uuid() }).strict()), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await submitMobileEnrollment(req.mobileSession, req.validatedBody.programId) });
}));
mobileRoutes.get("/beneficiaries/me/wallet", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await getMobileWallet(req.mobileSession) });
}));
mobileRoutes.post("/beneficiaries/me/wallet/payouts", () => {
  throw new AppError(410, "GCASH_PAYOUT_RETIRED", "New payouts are released at the pickup counter. Check My Assistance.");
});
mobileRoutes.post("/beneficiaries/me/wallet", asyncHandler(async (req, res) => {
  const { wallet, created } = await createMobileWallet(req.mobileSession);
  res.status(created ? 201 : 200).set("Cache-Control", "private, no-store").json({ success: true, data: { wallet: mobileWalletSummary(wallet), created } });
}));
mobileRoutes.get("/beneficiaries/me/wallet/recipients/:walletNumber", mobileAuthenticationRateLimiter, validateParams(mobileWalletRecipientParamsSchema), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await findTransferRecipient(req.mobileSession, req.validatedParams.walletNumber) });
}));
mobileRoutes.post("/beneficiaries/me/wallet/simulated-transfers", mobileAuthenticationRateLimiter, validateBody(mobileWalletTransferSchema), asyncHandler(async (req, res) => {
  const result = await sendMobileTransfer(req.mobileSession, req.validatedBody);
  if (!result.replayed) {
    await notifyBeneficiaries([{ beneficiaryId: result.recipientBeneficiaryId, type: "TRANSFER_RECEIVED_SIMULATED",
      key: "TRANSFER_RECEIVED_SIMULATED:" + result.transaction.transferGroupId }]);
  }
  res.status(result.replayed ? 200 : 201).set("Cache-Control", "private, no-store").json({ success: true, data: {
    transaction: mobileTransferEntry(result.transaction, result.counterpartyWalletNumber), wallet: mobileWalletSummary(result.wallet),
  } });
}));
mobileRoutes.get("/beneficiaries/me/support", validateQuery(mobileSupportListSchema), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await listMobileSupportRequests(req.mobileSession, req.validatedQuery) });
}));
mobileRoutes.post("/beneficiaries/me/support", chatbotRateLimiter, validateBody(mobileSupportCreateSchema), asyncHandler(async (req, res) => {
  res.status(201).set("Cache-Control", "private, no-store").json({ success: true, data: await createMobileSupportRequest(req.mobileSession, req.validatedBody) });
}));
mobileRoutes.get("/beneficiaries/me/support/:requestId", validateParams(mobileSupportParamsSchema), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await getMobileSupportRequest(req.mobileSession, req.validatedParams.requestId) });
}));
mobileRoutes.post("/beneficiaries/me/support/:requestId/messages", chatbotRateLimiter, validateParams(mobileSupportParamsSchema), validateBody(mobileSupportReplySchema), asyncHandler(async (req, res) => {
  res.status(201).set("Cache-Control", "private, no-store").json({ success: true, data: await replyMobileSupportRequest(req.mobileSession, req.validatedParams.requestId, req.validatedBody) });
}));
mobileRoutes.get("/beneficiaries/me/biometrics", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await getMobileBiometrics(req.mobileSession) });
}));
mobileRoutes.post("/beneficiaries/me/biometric-consents", validateBody(mobileBiometricConsentSchema), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await giveMobileBiometricConsent(req.mobileSession, req.validatedBody) });
}));
mobileRoutes.post("/beneficiaries/me/biometric-consents/:consentId/revoke", validateParams(mobileBiometricConsentParamsSchema), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await revokeMobileBiometricConsent(req.mobileSession, req.validatedParams.consentId) });
}));
mobileRoutes.post("/beneficiaries/me/claim-pass", mobileAuthenticationRateLimiter,
  validateQuery(z.object({ distributionId: z.uuid().optional() }).passthrough()), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await issueMobileClaimPass(req.mobileSession, req.validatedQuery.distributionId) });
}));
mobileRoutes.get("/beneficiaries/me/documents", listMobileDocuments);
mobileRoutes.post("/beneficiaries/me/documents", uploadBeneficiaryDocument, uploadMobileDocument);
mobileRoutes.post("/beneficiaries/me/documents/:documentId/replacement", validateParams(beneficiaryDocumentParamsSchema.pick({ documentId: true })), uploadBeneficiaryDocument, uploadMobileDocument);
mobileRoutes.get("/beneficiaries/me/documents/:documentId/content", validateParams(beneficiaryDocumentParamsSchema.pick({ documentId: true })), downloadMobileDocument);
mobileRoutes.patch("/beneficiaries/me", validateBody(mobileProfileSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await updateMobileProfile(req.mobileSession, req.validatedBody) });
}));
mobileRoutes.post("/auth/logout", asyncHandler(async (req, res) => {
  await logoutMobile(req.mobileSession);
  closeMobileSessionSockets(req.mobileSession.sessionId);
  res.sendStatus(204);
}));

// Keep authenticated mobile requests within their own session protocol.
mobileRoutes.use("/beneficiaries/me", (_req, res) => res.status(404).json({
  success: false, error: { code: "NOT_FOUND", message: "This mobile feature is unavailable." },
}));

export default mobileRoutes;
