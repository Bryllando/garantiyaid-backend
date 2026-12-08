import { publishRealtimeEvent } from "./socket.js";
import { notifyStaffScope } from "../modules/staffNotifications/staffNotification.service.js";
import { announceStoredPickupNotices, notifyBeneficiaries, notifyScheduleChange } from "../modules/mobile/mobileUpdates.service.js";

// A completed identity check tells the beneficiary once, however staff did it (QR, face, signature or a manual
// review). At a wallet-paid event the check can also post the simulated credit; the beneficiary then hears that.
function publishClaimVerifiedNotices(distributionId, result, beneficiaryId) {
  const data = result.responseBody?.data;
  const claim = data?.claim;
  if (!claim?.claimId) return;
  const notice = { beneficiaryId: beneficiaryId ?? claim.beneficiaryId, claimId: claim.claimId, distributionId, scheduleId: claim.scheduleId ?? null };
  const types = [];
  if (data.verificationComplete || claim.claimStatus === "VERIFIED" || data.walletTransactionCreated) types.push("CLAIM_VERIFIED");
  const cashCredit = data.walletTransactionCreated && claim.claimStatus === "VERIFIED";
  if (data.walletTransactionCreated && !cashCredit) types.push("BENEFIT_CREDITED_SIMULATED");
  return Promise.all([
    notifyBeneficiaries(types.map(type => ({ ...notice, type, key: type + ":" + claim.claimId }))),
    cashCredit && announceStoredPickupNotices([{ ...notice, type: "CASH_PICKUP_CREDITED", key: claim.claimId }]),
  ]);
}

async function publishInboxNotification(notification) {
  try {
    await notifyStaffScope(notification);
  } catch (error) {
    if (process.env.NODE_ENV !== "test") {
      console.warn({ event: "STAFF_NOTIFICATION_CREATE_FAILED", errorName: error.name });
    }
  }
}

function claimFromResult(result) {
  return result.responseBody?.data?.claim ?? null;
}

function resultError(result) {
  return result.responseBody?.error ?? null;
}

export async function publishDistributionUpdated(distribution, change) {
  const statusLabel = String(change).toLowerCase().replaceAll("_", " ");
  await Promise.all([
    publishRealtimeEvent("distribution.updated", {
      distributionId: distribution.distributionId,
      barangayId: distribution.barangayId,
      data: {
        change,
        status: distribution.status,
        updatedAt: distribution.updatedAt,
      },
    }),
    publishRealtimeEvent("dashboard.metrics.updated", {
      distributionId: distribution.distributionId,
      barangayId: distribution.barangayId,
      data: { reason: `DISTRIBUTION_${change}` },
    }),
    change === "OPENED" ? notifyScheduleChange(distribution.distributionId, "OPENED") : null,
    publishInboxNotification({
      barangayId: distribution.barangayId,
      distributionId: distribution.distributionId,
      notificationType: `DISTRIBUTION_${change}`,
      title: "Distribution update",
      message: `A distribution was ${statusLabel}. Open the workspace to review the latest details.`,
      targetPaths: {
        SYSTEM_ADMIN: "/distributions/manage",
        DSWD_STAFF: "/dswd/live-dashboard",
        BARANGAY_FACILITATOR: "/facilitator/queue",
        PROGRAM_OFFICER: "/reports?section=distributions",
        PROGRAM_APPROVER: "/office/cash",
      },
      deduplicationKey: `DISTRIBUTION_${change}:${distribution.distributionId}:${new Date(distribution.updatedAt).toISOString()}`,
    }),
  ]);
}

export async function publishScheduleUpdated(distributionId, change, scheduleId = null) {
  await Promise.all([
    publishRealtimeEvent("schedule.updated", {
      distributionId,
      data: { change, ...(scheduleId ? { scheduleId } : {}) },
    }),
    publishRealtimeEvent("dashboard.metrics.updated", {
      distributionId,
      data: { reason: `SCHEDULE_${change}` },
    }),
    notifyScheduleChange(distributionId, change, scheduleId),
  ]);
}

export async function publishPhysicalReleaseResult(distributionId, result) {
  if (result.replayed) return;
  const { claim, lifecycle, release } = result.responseBody.data;
  await Promise.all([
    publishRealtimeEvent("claim.released", {
      distributionId,
      data: {
        claimId: lifecycle.claimId,
        beneficiaryId: claim.beneficiaryId,
        claimStatus: lifecycle.claimStatus,
        allocationStatus: lifecycle.allocationStatus,
        releaseMethod: release.method,
        releasedAt: release.releasedAt,
      },
    }),
    publishRealtimeEvent("dashboard.metrics.updated", {
      distributionId,
      data: { reason: "PHYSICAL_ASSISTANCE_RELEASED", claimId: lifecycle.claimId, queueNumber: claim.schedule?.queueNumber },
    }),
    announceStoredPickupNotices([{ type: release.method === "PHYSICAL_CASH" ? "CASH_PICKUP_COMPLETED" : "ASSISTANCE_RELEASED",
      key: lifecycle.claimId, claimId: lifecycle.claimId, distributionId, scheduleId: claim.scheduleId ?? null }]),
  ]);
}

function qrOutcome(result) {
  if (claimFromResult(result)) {
    return result.responseBody.data.verificationComplete === false ? "PENDING_BIOMETRIC" : "VERIFIED";
  }
  const errorCode = resultError(result)?.code;
  return {
    INVALID_QR_TOKEN: "INVALID_TOKEN",
    QR_TOKEN_ALREADY_USED: "DUPLICATE",
    QR_TOKEN_REVOKED: "REVOKED",
    QR_TOKEN_EXPIRED: "EXPIRED",
    DUPLICATE_CLAIM: "DUPLICATE",
    SCHEDULE_NOT_CLAIMABLE: "INVALID_SCHEDULE",
    ALLOCATION_NOT_CLAIMABLE: "INVALID_ALLOCATION",
  }[errorCode] ?? "REJECTED";
}

export async function publishQrVerificationResult(distributionId, result) {
  if (result.replayed) return;
  const claim = claimFromResult(result);
  const error = resultError(result);
  const outcome = qrOutcome(result);
  const common = {
    distributionId,
    data: {
      outcome,
      responseStatus: result.responseStatus,
      ...(claim?.claimId ? { claimId: claim.claimId } : {}),
      ...(error?.details?.claimId ? { claimId: error.details.claimId } : {}),
    },
  };
  const events = [publishRealtimeEvent("qr.scan.recorded", common)];
  if (claim) {
    events.push(
      publishRealtimeEvent("claim.updated", {
        distributionId,
        data: {
          claimId: claim.claimId,
          beneficiaryId: claim.beneficiaryId,
          claimStatus: claim.claimStatus,
          qrVerified: claim.qrVerified,
          biometricVerified: claim.biometricVerified,
        },
      }),
      publishRealtimeEvent("schedule.checked_in", {
        distributionId,
        data: {
          scheduleId: claim.scheduleId,
          beneficiaryId: claim.beneficiaryId,
          status: "CHECKED_IN",
        },
      }),
    );
  }
  if (error) {
    events.push(publishRealtimeEvent("anomaly.detected", {
      distributionId,
      data: {
        category: "QR_SCAN",
        outcome,
        errorCode: error.code,
        ...(error.details?.claimId ? { claimId: error.details.claimId } : {}),
      },
    }));
  }
  events.push(publishRealtimeEvent("dashboard.metrics.updated", {
    distributionId,
    data: { reason: error ? "QR_SCAN_ANOMALY" : "QR_CLAIM_UPDATED", claimId: claim?.claimId ?? error?.details?.claimId },
  }));
  events.push(publishClaimVerifiedNotices(distributionId, result));
  await Promise.all(events);
}

function biometricOutcome(result) {
  if (claimFromResult(result)) return "MATCHED";
  return resultError(result)?.code?.replace(/^BIOMETRIC_/, "") ?? "REJECTED";
}

export async function publishBiometricVerificationResult(
  distributionId,
  beneficiaryId,
  result,
) {
  if (result.replayed) return;
  const claim = claimFromResult(result);
  const error = resultError(result);
  const attemptId = result.responseBody?.data?.biometricVerification?.attemptId
    ?? error?.details?.attemptId
    ?? null;
  const outcome = biometricOutcome(result);
  const events = [publishRealtimeEvent("biometric.attempt.recorded", {
    distributionId,
    data: {
      attemptId,
      beneficiaryId,
      outcome,
      ...(claim?.claimId ? { claimId: claim.claimId } : {}),
    },
  })];
  if (claim) {
    events.push(
      publishRealtimeEvent("claim.updated", {
        distributionId,
        data: {
          claimId: claim.claimId,
          beneficiaryId,
          claimStatus: claim.claimStatus,
          qrVerified: claim.qrVerified,
          biometricVerified: claim.biometricVerified,
        },
      }),
      publishRealtimeEvent("schedule.checked_in", {
        distributionId,
        data: { scheduleId: claim.scheduleId, beneficiaryId, status: "CHECKED_IN" },
      }),
    );
  }
  if (error) {
    events.push(publishRealtimeEvent("anomaly.detected", {
      distributionId,
      data: {
        category: "BIOMETRIC",
        attemptId,
        beneficiaryId,
        outcome,
        errorCode: error.code,
      },
    }));
  }
  events.push(publishRealtimeEvent("dashboard.metrics.updated", {
    distributionId,
    data: { reason: error ? "BIOMETRIC_ANOMALY" : "BIOMETRIC_CLAIM_UPDATED", claimId: claim?.claimId },
  }));
  events.push(publishClaimVerifiedNotices(distributionId, result, beneficiaryId));
  await Promise.all(events);
}

export async function publishClaimSignatureResult(distributionId, result) {
  if (result.replayed) return;
  const claim = claimFromResult(result);
  if (!claim) return;
  await Promise.all([
    publishRealtimeEvent("claim.updated", {
      distributionId,
      data: {
        claimId: claim.claimId,
        beneficiaryId: claim.beneficiaryId,
        claimStatus: claim.claimStatus,
        biometricVerified: claim.biometricVerified,
        signatureVerified: claim.signatureVerified,
      },
    }),
    publishRealtimeEvent("dashboard.metrics.updated", {
      distributionId,
      data: { reason: claim.verificationMethod === "MANUAL" && !claim.signatureVerified ? "MANUAL_IDENTITY_REVIEW_RECORDED" : "CLAIM_SIGNATURE_COMPLETED", claimId: claim.claimId },
    }),
    publishClaimVerifiedNotices(distributionId, result),
  ]);
}

export async function publishWalletCreditResult(distributionId, result) {
  if (result.replayed || !result.responseBody?.data?.transaction) return;
  const transaction = result.responseBody.data.transaction;
  const lifecycle = result.responseBody.data.lifecycle;
  const creditNotice = { claimId: lifecycle.claimId, distributionId };
  await Promise.all([
    publishRealtimeEvent("wallet.transaction.completed", {
      distributionId,
      data: {
        transactionId: transaction.transactionId,
        claimId: transaction.claimId,
        beneficiaryId: transaction.beneficiaryId,
        transactionType: transaction.transactionType,
        status: transaction.status,
        amount: transaction.amount,
        simulated: true,
        realFundsMoved: false,
      },
    }),
    publishRealtimeEvent("claim.updated", {
      distributionId,
      data: {
        claimId: lifecycle.claimId,
        claimStatus: lifecycle.claimStatus,
        allocationId: lifecycle.allocationId,
        allocationStatus: lifecycle.allocationStatus,
      },
    }),
    publishRealtimeEvent("dashboard.metrics.updated", {
      distributionId,
      data: { reason: "SIMULATED_BENEFIT_CREDIT_COMPLETED", claimId: lifecycle.claimId },
    }),
    lifecycle.claimStatus === "VERIFIED"
      ? announceStoredPickupNotices([{ ...creditNotice, type: "CASH_PICKUP_CREDITED", key: lifecycle.claimId }])
      : notifyBeneficiaries([{ ...creditNotice, beneficiaryId: transaction.beneficiaryId, type: "BENEFIT_CREDITED_SIMULATED",
        key: "BENEFIT_CREDITED_SIMULATED:" + lifecycle.claimId }]),
  ]);
}

export async function publishWalletReversalResult(result) {
  if (result.replayed || !result.responseBody?.data?.reversalTransaction) return;
  const transaction = result.responseBody.data.reversalTransaction;
  const lifecycle = result.responseBody.data.lifecycle;
  const distributionId = transaction.distributionId;
  await Promise.all([
    publishRealtimeEvent("wallet.transaction.reversed", {
      distributionId,
      data: {
        transactionId: transaction.transactionId,
        originalTransactionId: transaction.reversalOfId,
        claimId: transaction.claimId,
        beneficiaryId: transaction.beneficiaryId,
        amount: transaction.amount,
        status: transaction.status,
        simulated: true,
        realFundsMoved: false,
      },
    }),
    publishRealtimeEvent("claim.updated", {
      distributionId,
      data: {
        claimId: lifecycle.claimId,
        claimStatus: lifecycle.claimStatus,
        allocationId: lifecycle.allocationId,
        allocationStatus: lifecycle.allocationStatus,
      },
    }),
    publishRealtimeEvent("anomaly.detected", {
      distributionId,
      data: {
        category: "SIMULATED_TRANSACTION_REVERSAL",
        transactionId: transaction.transactionId,
        claimId: transaction.claimId,
      },
    }),
    publishRealtimeEvent("dashboard.metrics.updated", {
      distributionId,
      data: { reason: "SIMULATED_BENEFIT_CREDIT_REVERSED", claimId: lifecycle.claimId },
    }),
    notifyBeneficiaries([{ beneficiaryId: transaction.beneficiaryId, type: "BENEFIT_REVERSED_SIMULATED",
      key: `BENEFIT_REVERSED_SIMULATED:${transaction.transactionId}`, claimId: lifecycle.claimId, distributionId }]),
  ]);
}

export async function publishNotificationLifecycle(eventName, notification, data = {}) {
  const barangayId = notification.beneficiary?.barangayId ?? null;
  const events = [
    publishRealtimeEvent(eventName, {
      distributionId: notification.distributionId,
      barangayId,
      data: {
        notificationId: notification.notificationId,
        beneficiaryId: notification.beneficiaryId,
        scheduleId: notification.scheduleId,
        notificationType: notification.notificationType,
        channel: notification.channel,
        ...data,
      },
    }),
    publishRealtimeEvent("notification.metrics.updated", {
      distributionId: notification.distributionId,
      barangayId,
      data: {
        reason: eventName.toUpperCase().replaceAll(".", "_"),
      },
    }),
  ];
  if (eventName === "notification.failed") {
    const contactInvalid = ["INVALID_RECIPIENT", "MISSING_RECIPIENT"].includes(data.errorCode);
    events.push(publishInboxNotification({
      barangayId,
      distributionId: notification.distributionId,
      notificationType: "SMS_DELIVERY_FAILED",
      title: contactInvalid ? "Beneficiary mobile number needs updating" : "SMS delivery needs attention",
      message: contactInvalid
        ? "An SMS could not be sent. Open the failed notice in Notifications and update the beneficiary's registered mobile number."
        : "A beneficiary SMS could not be processed. Review the delivery console for details.",
      targetPaths: {
        SYSTEM_ADMIN: "/notifications",
        DSWD_STAFF: "/notifications",
        BARANGAY_FACILITATOR: "/notifications",
      },
      deduplicationKey: `SMS_DELIVERY_FAILED:${notification.notificationId}:${notification.attemptCount}`,
    }));
  }
  await Promise.all(events);
}

async function publishChatbotLifecycle(eventName, session, data = {}) {
  await Promise.all([
    publishRealtimeEvent(eventName, {
      barangayId: session.barangayId,
      data: {
        sessionId: session.sessionId,
        status: session.status,
        ...data,
      },
    }),
    publishRealtimeEvent("chatbot.metrics.updated", {
      barangayId: session.barangayId,
      data: { reason: eventName.toUpperCase().replaceAll(".", "_") },
    }),
  ]);
}

export async function publishChatbotSessionEscalated(session, data = {}) {
  return publishChatbotLifecycle("chatbot.session.escalated", session, data);
}

export async function publishChatbotSessionReferred(session) {
  return publishChatbotLifecycle("chatbot.session.referred", session);
}

export async function publishChatbotStaffReplyCreated(session, data = {}) {
  return publishChatbotLifecycle("chatbot.staff_reply.created", session, data);
}

export async function publishChatbotSessionResolved(session, data = {}) {
  return publishChatbotLifecycle("chatbot.session.resolved", session, data);
}
