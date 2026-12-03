import { createHash } from 'node:crypto';
import prisma from '../../lib/prisma.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/AppError.js';
import { getBeneficiaryOrThrow } from '../beneficiaries/beneficiary.service.js';
import { biometricProfileStatus } from './biometric.service.js';
import { queueMobilePushDeliveries } from '../mobile/mobilePush.service.js';
import { mobileNotificationMessage } from '../mobile/mobileNotifications.service.js';
import { publishBeneficiaryEvent } from '../../realtime/socket.js';
import { mobileFaceAccess, mobileFaceProfileSelect, readMobileFaceAttempts } from '../mobile/mobileFaceEvidence.service.js';

const type = 'MOBILE_FACE_SETUP_REQUESTED';
const photoTypes = ['image/jpeg', 'image/png'];
const accountWhere = beneficiaryId => ({ beneficiaryId, status: 'LINKED', phoneLogin: { is: { deletedAt: null, verifiedAt: { not: null } } } });
const profileSelect = { ...mobileFaceProfileSelect, selfEnrolled: true, createdAt: true, lastVerifiedAt: true };
const hasLiveProfile = profile => ['ENROLLED', 'PENDING_DUPLICATE_REVIEW', 'DUPLICATE_BLOCKED'].includes(biometricProfileStatus(profile)) &&
  profile?.insightfaceModel === 'ArcFace' && profile.livenessPassed;
const needsFaceSetup = (account, profile) => account.identityStatus === 'APPROVED' ? !hasLiveProfile(profile) : account.identityStatus !== 'MATCHED';

export const getMobileFaceReview = asyncHandler(async (req, res) => {
  const { beneficiaryId, status } = await getBeneficiaryOrThrow(req.validatedParams.beneficiaryId, req.staffUser);
  const [account, profile] = await Promise.all([
    prisma.mobileBeneficiaryAccount.findFirst({ where: accountWhere(beneficiaryId), select: {
      accountId: true, identityStatus: true, identityDocumentId: true, status: true,
      intakes: { where: { kind: 'REGISTRATION' }, orderBy: { submittedAt: 'desc' },
        select: { intakeId: true, faceCheck: true, files: true, submittedAt: true }, take: 1 },
    } }),
    prisma.biometricData.findUnique({ where: { beneficiaryId }, select: { ...profileSelect,
      candidateDuplicateCases: { orderBy: { createdAt: 'desc' }, take: 1, select: { duplicateCaseId: true } },
    } }),
  ]);
  const intake = account?.intakes[0];
  const submittedPhoto = Array.isArray(intake?.files) && intake.files.find(file => file?.isPhotoId && photoTypes.includes(file.mimeType));
  const [compared, retainedImages, registrationPhotoId, attempts, enrollment, registrationEnrollment] = await Promise.all([account ? prisma.auditLog.findFirst({
    where: { action: 'MOBILE_IDENTITY_COMPARED', entityAffected: 'MOBILE_ACCOUNT', recordId: account.accountId,
      details: { path: ['beneficiaryId'], equals: beneficiaryId } },
    orderBy: { createdAt: 'desc' }, select: { createdAt: true },
  }) : null, intake ? prisma.mobileIntake.count({
    where: { intakeId: intake.intakeId, selfie: { not: null }, selfieExpiresAt: { gt: new Date() } },
  }) : 0, submittedPhoto ? prisma.beneficiaryDocument.findFirst({
    where: { beneficiaryId, checksum: submittedPhoto.checksum, documentType: submittedPhoto.documentType,
      documentName: submittedPhoto.documentName ?? null, mimeType: submittedPhoto.mimeType, reviewStatus: { in: ['SUBMITTED', 'ACCEPTED'] } },
    orderBy: { createdAt: 'desc' },
    select: { documentId: true, originalFileName: true, mimeType: true },
  }) : null, readMobileFaceAttempts(beneficiaryId), profile ? prisma.auditLog.findFirst({
    where: { OR: [
      { entityAffected: 'BIOMETRIC_DATA', recordId: profile.biometricId,
        action: { in: ['BIOMETRIC_PROFILE_ENROLLED', 'BIOMETRIC_PROFILE_REENROLLED'] } },
      ...(profile.candidateDuplicateCases.map(({ duplicateCaseId }) => ({
        entityAffected: 'BIOMETRIC_DUPLICATE_CASE', recordId: duplicateCaseId, action: 'BIOMETRIC_POSSIBLE_DUPLICATE_FLAGGED',
      }))),
    ] },
    orderBy: [{ createdAt: 'desc' }, { auditId: 'desc' }], select: { action: true, createdAt: true, details: true },
  }) : null, account && profile?.selfEnrolled ? prisma.auditLog.findFirst({
    where: { action: 'MOBILE_ACCOUNT_LINKED', entityAffected: 'MOBILE_ACCOUNT', recordId: account.accountId,
      OR: ['ENROLLED', 'PENDING_DUPLICATE_REVIEW'].map(result => ({ details: { path: ['pickupFaceStatus'], equals: result } })) },
    select: { createdAt: true }, orderBy: { createdAt: 'desc' },
  }) : null]);
  const access = account ? await mobileFaceAccess({ beneficiaryId, link: { ...account, beneficiary: { status } } }, profile, prisma, attempts) : null;
  const registrationSource = registrationEnrollment && enrollment?.action !== 'BIOMETRIC_PROFILE_REENROLLED'
    && +registrationEnrollment.createdAt === +enrollment?.createdAt;
  const source = enrollment?.details.enrollmentSource
    ?? (profile ? (profile.selfEnrolled ? (registrationSource ? 'REGISTRATION' : 'MOBILE') : 'STAFF') : null);
  const profileStatus = biometricProfileStatus(profile);
  res.set('Cache-Control', 'no-store').json({ success: true, data: {
    mobileLinked: Boolean(account), identityStatus: account?.identityStatus ?? null, identityCheckedAt: compared?.createdAt ?? null,
    registrationSelfie: intake ? { submittedAt: intake.submittedAt, imageRetained: retainedImages > 0,
      checkResult: intake.faceCheck?.result ?? null,
      previewIntakeId: retainedImages > 0 && req.staffUser.role === 'SYSTEM_ADMIN' ? intake.intakeId : null } : null,
    registrationPhotoId,
    pickupProfile: { status: profileStatus, liveCapture: Boolean(profile?.livenessPassed && profile.insightfaceModel === 'ArcFace'),
      source, recordedAt: enrollment?.createdAt ?? profile?.createdAt ?? null, lastVerifiedAt: profile?.lastVerifiedAt ?? null },
    lastMobileAttempt: attempts.lastMobileAttempt, failedAttempts24h: attempts.failedAttempts24h, attemptsLocked: attempts.attemptsLocked,
    setupReason: access?.reason ?? null,
    canRequestSetup: status === 'ACTIVE' && Boolean(account) && access?.reason !== 'STAFF_ENROLLMENT_REQUIRED' && needsFaceSetup(account, profile),
  } });
});

export const requestMobileFaceSetup = asyncHandler(async (req, res) => {
  const { beneficiaryId } = req.validatedParams;
  const notice = await prisma.$transaction(async tx => {
    const beneficiary = await getBeneficiaryOrThrow(beneficiaryId, req.staffUser, tx);
    const [account, profile] = await Promise.all([
      tx.mobileBeneficiaryAccount.findFirst({ where: accountWhere(beneficiaryId), select: { identityStatus: true, accountId: true, identityDocumentId: true, status: true } }),
      tx.biometricData.findUnique({ where: { beneficiaryId }, select: profileSelect }),
    ]);
    if (beneficiary.status !== 'ACTIVE' || !account) throw new AppError(409, 'FACE_SETUP_LINK_REQUIRED', 'Link an active mobile account before sending a face setup request.');
    if (!needsFaceSetup(account, profile)) throw new AppError(409, 'FACE_SETUP_ALREADY_SUBMITTED', 'Face evidence is already saved or awaiting staff review.');
    const access = await mobileFaceAccess({ beneficiaryId, link: { ...account, beneficiary } }, profile, tx);
    if (access.reason === 'STAFF_ENROLLMENT_REQUIRED') throw new AppError(409, access.reason, 'Register the beneficiary’s face at the barangay office.');
    const day = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
    const deduplicationKey = createHash('sha256').update(`face-setup:${account.accountId}:${day}`).digest('hex');
    const result = await tx.notification.createMany({ skipDuplicates: true, data: [{
      beneficiaryId, initiatedById: req.auth.userId, channel: 'IN_APP', notificationType: type, ...mobileNotificationMessage(type),
      status: 'SENT', providerMode: 'IN_APP', simulated: false, sentAt: new Date(), deduplicationKey,
    }] });
    if (!result.count) return null;
    const saved = await tx.notification.findUniqueOrThrow({ where: { deduplicationKey }, select: { notificationId: true, beneficiaryId: true } });
    await queueMobilePushDeliveries(tx, [saved]);
    return saved;
  }, { isolationLevel: 'Serializable' }).catch(error => {
    if (error.code === 'P2034') throw new AppError(409, 'FACE_SETUP_CHANGED', 'The face setup changed. Refresh and try again.');
    throw error;
  });
  if (notice) publishBeneficiaryEvent(beneficiaryId, { type, notificationId: notice.notificationId });
  res.json({ success: true, data: { sent: Boolean(notice) } });
});
