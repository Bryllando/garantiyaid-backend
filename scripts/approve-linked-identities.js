import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import prisma from "../src/lib/prisma.js";
import { approveIdentityAtLink, intakePhotoIdDocument } from "../src/modules/mobile/mobileIntake.service.js";
import { notifyBeneficiaries } from "../src/modules/mobile/mobileUpdates.service.js";

/**
 * One-time catch-up for accounts linked before identities were approved at linking: a LINKED account whose link
 * rested on a MATCHED face check, or on a System Administrator's in-person review, gets the same approval a new
 * link gets now. Nothing else qualifies, so accounts linked some other way still go through the identity review.
 * Dry run by default; --apply writes. Prints account IDs and counts only, never names or numbers.
 */
export async function approveLinkedIdentities({ apply = false, database = prisma, now = new Date() } = {}) {
  const accounts = await database.mobileBeneficiaryAccount.findMany({
    where: { status: "LINKED", identityStatus: { not: "APPROVED" }, beneficiaryId: { not: null }, beneficiary: { is: { status: "ACTIVE" } } },
    select: { accountId: true, beneficiaryId: true, revision: true, identityStatus: true,
      intakes: { where: { kind: "REGISTRATION", status: "COMPLETED" }, select: { intakeId: true, files: true, faceCheck: true } } },
    orderBy: { createdAt: "asc" },
  });
  const result = { checked: accounts.length, approved: [], skipped: [] };
  for (const account of accounts) {
    const link = await database.auditLog.findFirst({ where: { action: "MOBILE_ACCOUNT_LINKED", entityAffected: "MOBILE_ACCOUNT", recordId: account.accountId },
      orderBy: { createdAt: "desc" }, select: { userId: true, details: true } });
    const inPerson = link?.details?.verificationMethod === "IN_PERSON";
    const intake = inPerson ? account.intakes.find(item => item.intakeId === link.details.intakeId)
      : account.intakes.length === 1 ? account.intakes[0] : null;
    const reason = !link || link.details?.beneficiaryId !== account.beneficiaryId ? "NO_LINK_RECORD"
      : !intake ? "NO_REGISTRATION_EVIDENCE"
      : !inPerson && intake.faceCheck?.result !== "MATCHED" ? "LINKED_WITHOUT_FACE_MATCH" : null;
    const photoId = reason ? null : await intakePhotoIdDocument(database, intake, account.beneficiaryId);
    if (reason || !photoId) {
      result.skipped.push({ accountId: account.accountId, reason: reason ?? "PHOTO_ID_NOT_AVAILABLE" });
      continue;
    }
    if (!apply) {
      result.approved.push({ accountId: account.accountId, from: account.identityStatus, check: inPerson ? "IN_PERSON" : "FACE_MATCHED" });
      continue;
    }
    const approved = await database.$transaction(async tx => {
      const current = await tx.mobileBeneficiaryAccount.findFirst({
        where: { accountId: account.accountId, beneficiaryId: account.beneficiaryId, status: "LINKED", revision: account.revision,
          identityStatus: { not: "APPROVED" }, beneficiary: { is: { status: "ACTIVE" } } },
        select: { accountId: true },
      });
      if (!current || (await intakePhotoIdDocument(tx, intake, account.beneficiaryId))?.documentId !== photoId.documentId) return false;
      if (!await approveIdentityAtLink(tx, { accountId: account.accountId, intake, photoIdDocumentId: photoId.documentId,
        staffUserId: link.userId, inPerson, now, revision: true })) return false;
      await tx.auditLog.create({ data: { actorType: "SYSTEM", action: "MOBILE_IDENTITY_APPROVED_FROM_LINK", entityAffected: "MOBILE_ACCOUNT",
        recordId: account.accountId, details: { beneficiaryId: account.beneficiaryId, previousIdentityStatus: account.identityStatus,
          identityDocumentId: photoId.documentId, identityCheck: inPerson ? "IN_PERSON" : "FACE_MATCHED", linkedBy: link.userId } } });
      return true;
    }, { isolationLevel: "Serializable" });
    if (!approved) {
      result.skipped.push({ accountId: account.accountId, reason: "CHANGED_DURING_RUN" });
      continue;
    }
    await notifyBeneficiaries([{ beneficiaryId: account.beneficiaryId, type: "IDENTITY_APPROVED", key: `identity:${account.accountId}:link` }], database, now);
    result.approved.push({ accountId: account.accountId, from: account.identityStatus, check: inPerson ? "IN_PERSON" : "FACE_MATCHED" });
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const apply = process.argv.includes("--apply");
  try {
    const result = await approveLinkedIdentities({ apply });
    console.log(JSON.stringify({ mode: apply ? "APPLIED" : "DRY_RUN", ...result }, null, 2));
    if (!apply) console.log("Dry run only. Re-run with --apply to approve the listed accounts.");
  } finally {
    await prisma.$disconnect();
  }
}
