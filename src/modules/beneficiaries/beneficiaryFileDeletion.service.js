import { rm } from "node:fs/promises";
import prisma from "../../lib/prisma.js";
import { resolveBeneficiaryDocumentPath } from "../documents/beneficiaryDocument.service.js";

const retryDelayMs = 60_000;

export async function removeQueuedBeneficiaryFiles() {
  const files = await prisma.pendingBeneficiaryFileDeletion.findMany({
    where: { nextAttemptAt: { lte: new Date() } },
    orderBy: { nextAttemptAt: "asc" }, take: 50, select: { filePath: true },
  });
  for (const { filePath } of files) {
    try {
      const [documents, intake] = await Promise.all([
        prisma.beneficiaryDocument.findFirst({ where: { filePath }, select: { documentId: true } }),
        prisma.mobileIntake.findFirst({ where: { files: { array_contains: [{ filePath }] } }, select: { intakeId: true } }),
      ]);
      if (!documents && !intake) await rm(resolveBeneficiaryDocumentPath(filePath), { force: true });
      await prisma.pendingBeneficiaryFileDeletion.deleteMany({ where: { filePath } });
    } catch (error) {
      console.warn({ event: "BENEFICIARY_FILE_DELETE_RETRY", code: error.code ?? error.name });
      await prisma.pendingBeneficiaryFileDeletion.updateMany({ where: { filePath }, data: { nextAttemptAt: new Date(Date.now() + retryDelayMs) } });
    }
  }
}

export function startBeneficiaryFileDeletionWorker() {
  let active;
  const tick = () => {
    if (active) return;
    active = removeQueuedBeneficiaryFiles()
      .catch(error => console.warn({ event: "BENEFICIARY_FILE_DELETE_WORKER_ERROR", code: error.code ?? error.name }))
      .finally(() => { active = null; });
  };
  tick();
  const timer = setInterval(tick, retryDelayMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await active;
  };
}
