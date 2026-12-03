import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
export const BENEFICIARY_REMOVED_NOTICE = "BENEFICIARY_ACCESS_REMOVED";
const events = {
  BURIAL_REFERRAL_READY: ["burial_referral", "Burial referral prepared", "Andam na ang burial referral", "Your referral was prepared for signing. Check My requests for the next update.", "Giandam na ang referral para pirmahan. Susiha ang Akong mga request para sa sunod nga update."],
  BURIAL_REFERRAL_ISSUED: ["burial_referral", "Burial referral issued", "Na-isyu na ang burial referral", "Your referral letter is available in My requests.", "Makita na ang referral letter sa Akong mga request."],
  BURIAL_REFERRAL_CLOSED: ["burial_referral", "Burial referral closed", "Gisirado ang burial referral", "Your referral was closed. Open My requests to see the recorded outcome.", "Gisirado ang imong referral. Ablihi ang Akong mga request aron makita ang resulta."],
  MOBILE_FACE_SETUP_REQUESTED: ["face_setup", "Complete your face setup", "Kompletoha ang face setup", "Your barangay office requested face setup. Open Profile and follow the steps under Verify your identity or Face setup for pickup.", "Gihangyo sa barangay ang face setup. Ablihi ang Profile ug sunda ang mga lakang sa pag-verify sa imong identidad o sa Face setup para sa pickup."],
  [BENEFICIARY_REMOVED_NOTICE]: ["account", "Beneficiary access removed", "Gitangtang ang access sa benepisyaryo"],
  IDENTITY_APPROVED: ["account", "Identity approved", "Naaprubahan ang imong identidad",
    "Your identity was approved. You can open your QR claim pass when you have a QR claiming schedule.",
    "Naaprubahan ang imong identidad. Maablihan nimo ang QR claim pass kung naa kay iskedyul sa pag-claim gamit ang QR."],
  IDENTITY_RETURNED: ["account", "Identity check returned", "Gibalik ang pagsusi sa imong identidad",
    "The Admin returned your identity check. Open Verify your identity to see the reason and whether you need a new photo ID or selfie.",
    "Gibalik sa Admin ang pagsusi sa imong identidad. Ablihi ang Verify your identity aron makita ang rason ug kung kinahanglan ba og bag-ong photo ID o selfie."],
  PROFILE_CHANGE_APPROVED: ["profile_change", "Profile change approved", "Naaprubahan ang kausaban sa rekord",
    "Staff updated your official record. Open My requests for details.", "Gi-update sa staff ang imong opisyal nga rekord. Ablihi ang Akong mga hangyo aron makita ang detalye."],
  PROFILE_CHANGE_RETURNED: ["profile_change", "Profile change needs correction", "Kinahanglang tul-iron ang hangyo",
    "Open My requests to see what needs to be corrected and send your request again.", "Ablihi ang Akong mga hangyo aron makita ang angay tul-iron ug ipadala pag-usab ang hangyo."],
  PROFILE_CHANGE_REJECTED: ["profile_change", "Profile change declined", "Wala maaprubahan ang kausaban sa rekord",
    "Open My requests to see the staff decision.", "Ablihi ang Akong mga hangyo aron makita ang desisyon sa staff."],
  ENROLLMENT_FOR_VALIDATION: ["account", "Enrollment under review", "Gisusi ang enrollment", "Staff are reviewing your enrollment. Open Enrollment status for details.", "Gisusi sa staff ang imong enrollment. Ablihi ang Kahimtang sa enrollment alang sa detalye."],
  ENROLLMENT_NEEDS_CORRECTION: ["account", "Enrollment needs correction", "Kinahanglang tul-iron ang enrollment", "Staff requested a correction. Open Enrollment status and Enrollment documents for details.", "Naghangyo ang staff og pagtul-id. Ablihi ang Kahimtang sa enrollment ug Mga dokumento sa enrollment."],
  ENROLLMENT_APPROVED: ["account", "Enrollment approved", "Naaprubahan ang enrollment", "Your enrollment was approved. Staff will assign a claiming schedule separately.", "Naaprubahan ang imong enrollment. Ang staff maoy mo-assign sa iskedyul sa pag-claim."],
  ENROLLMENT_REJECTED: ["account", "Enrollment not approved", "Wala maaprubahan ang enrollment", "Your enrollment was not approved. Open Enrollment status for staff feedback.", "Wala maaprubahan ang imong enrollment. Ablihi ang Kahimtang sa enrollment alang sa tubag sa staff."],
  SCHEDULE_PUBLISHED: ["schedule", "Claiming schedule available", "Anaa na ang iskedyul sa pag-claim", "Your claiming schedule is available. Open Home and refresh your schedule to check the date, time, venue and queue number.", "Anaa na ang imong iskedyul sa pag-claim. Ablihi ang Home ug i-refresh ang iskedyul aron makita ang petsa, oras, lugar ug numero sa pila."],
  CLAIM_VERIFIED: ["claim", "Claim identity verified", "Napamatud-an ang identidad sa claim", "Staff completed your claim verification. Release is recorded separately. Check Wallet for the current status.", "Nakompleto sa staff ang pag-verify sa imong claim. Gilain og rekord ang paghatag sa ayuda. Susihon ang Wallet alang sa kasamtangang kahimtang."],
  ASSISTANCE_RELEASED: ["claim", "Assistance release recorded", "Narekord ang paghatag sa ayuda", "Staff recorded a physical assistance handover. Open Wallet to check the package, release time and available receipt number.", "Girekord sa staff ang paghatag sa pisikal nga ayuda. Ablihi ang Wallet aron makita ang pakete, oras sa paghatag ug anaa nga numero sa resibo."],
  BENEFIT_CREDITED_SIMULATED: ["claim", "Simulated benefit credit recorded", "Narekord ang simulated benefit credit", "A prototype benefit credit was recorded. No real funds moved. Open Wallet for the ledger entry.", "Narekord ang prototype benefit credit. Walay tinuod nga kuwarta nga gibalhin. Ablihi ang Wallet alang sa rekord."],
  BENEFIT_REVERSED_SIMULATED: ["claim", "Simulated benefit credit reversed", "Gibali ang simulated benefit credit", "Staff reversed a prototype benefit credit. No real funds moved. Open Wallet for the updated ledger.", "Gibali sa staff ang prototype benefit credit. Walay tinuod nga kuwarta nga gibalhin. Ablihi ang Wallet alang sa bag-ong rekord."],
  SIMULATED_PAYOUT_COMPLETED: ["claim", "Simulated GCash payout completed", "Kompleto ang simulated GCash payout"],
  SCHEDULE_CHANGED: ["schedule", "Claiming schedule changed", "Nausab ang iskedyul sa pag-claim", "Staff changed your claiming schedule. Open Home to check the new date, time, venue and queue number.", "Giusab sa staff ang imong iskedyul sa pag-claim. Ablihi ang Home aron makita ang bag-ong petsa, oras, lugar ug numero sa pila."],
  SCHEDULE_CANCELLED: ["schedule", "Claiming schedule cancelled", "Gikansela ang iskedyul sa pag-claim", "Staff cancelled one of your claiming schedules. Open Home to check your current schedule.", "Gikansela sa staff ang usa sa imong iskedyul sa pag-claim. Ablihi ang Home aron makita ang imong kasamtangang iskedyul."],
  TRANSFER_RECEIVED_SIMULATED: ["claim", "Simulated transfer received", "Nakadawat og simulated transfer", "Another beneficiary sent you a simulated wallet transfer. No real funds moved. Open Wallet for the ledger entry.", "Ang laing benepisyaryo nagpadala kanimo og simulated wallet transfer. Walay tinuod nga kuwarta nga gibalhin. Ablihi ang Wallet alang sa rekord."],
  CASH_PICKUP_CREDITED: ["claim", "Cash pickup ready", "Andam na ang cash pickup",
    "Your cash credit was authorized. Show your claim at the assigned counter to receive your cash.",
    "Gi-awtorisar ang imong cash credit. Ipakita ang claim sa gi-assign nga counter aron madawat ang cash."],
  CASH_PICKUP_COMPLETED: ["claim", "Cash handover recorded", "Narekord ang paghatag sa cash"],
  PICKUP_RESCHEDULED: ["schedule", "Pickup schedule updated", "Giusab ang iskedyul sa pickup"],
  PICKUP_CANCELLED: ["schedule", "Pickup cancelled", "Gikansela ang pickup"],
};

/** The stored text of an in-app notice, or null for a type the app does not list. */
export function mobileNotificationMessage(notificationType) {
  const event = events[notificationType];
  // Some notices (a completed payout) are written with their own text by the module that saves them.
  return event?.[3] ? { message: event[3], messageBs: event[4] } : null;
}

function visibleWhere(session, now = new Date()) {
  const archived = session.account.link?.beneficiary;
  const removed = archived?.status === "ARCHIVED";
  const beneficiaryId = removed ? archived.beneficiaryId : session.account.beneficiaryId;
  if (!beneficiaryId) throw new AppError(409, "LINK_REQUIRED", "Your barangay must link your account to its beneficiary record first.");
  return { beneficiaryId, channel: "IN_APP", status: { in: ["SENT", "READ"] }, sentAt: { lte: now },
    ...(removed && { notificationType: BENEFICIARY_REMOVED_NOTICE }),
    OR: [{ scheduleId: null }, { schedule: { beneficiaryId } }] };
}

export async function getMobileNotifications(session) {
  // ponytail: own-account prototype inbox is unpaginated; add cursors before a large pilot.
  const rows = await prisma.notification.findMany({ where: visibleWhere(session),
    select: { notificationId: true, distributionId: true, scheduleId: true, notificationType: true, message: true, messageBs: true, sentAt: true, readAt: true, providerReference: true },
    orderBy: [{ sentAt: "desc" }, { notificationId: "desc" }] });
  return rows.map(row => {
    const event = events[row.notificationType];
    return { id: row.notificationId, scheduleId: row.scheduleId, distributionId: row.distributionId,
      title: event?.[1] ?? "Account update", titleBs: event?.[2] ?? "Update sa account",
      message: row.message, messageBs: row.messageBs, notificationType: event?.[0] ?? "account",
      ...(row.notificationType === "SIMULATED_PAYOUT_COMPLETED" && { payoutReference: row.providerReference }),
      sentAt: row.sentAt.toISOString(), readAt: row.readAt?.toISOString() ?? null };
  });
}

export async function readMobileNotification(session, notificationId) {
  const where = { ...visibleWhere(session), notificationId };
  await prisma.notification.updateMany({ where: { ...where, readAt: null }, data: { readAt: new Date() } });
  const row = await prisma.notification.findFirst({ where, select: { notificationId: true, readAt: true } });
  if (!row) throw new AppError(404, "NOTIFICATION_NOT_FOUND", "Notification not found.");
  return { id: row.notificationId, readAt: row.readAt.toISOString() };
}
