import { Router } from "express";
import { z } from "zod";
import prisma from "../../lib/prisma.js";
import { authenticateScopedStaff } from "../../middleware/authenticate.js";
import { authorizeRoles } from "../../middleware/authorize.js";
import { validateBody, validateParams } from "../../middleware/validate.js";
import { AppError } from "../../utils/AppError.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import { publishProgramRefresh } from "../mobile/mobileUpdates.service.js";
import { OFFICE_STAFF_ROLES } from "./office.policy.js";

const routes = Router();
const officeIdSchema = z.object({ officeId: z.uuid() });
const programIdSchema = z.object({ programId: z.uuid() });
const officeInput = z.object({
  officeCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{1,29}$/),
  officeName: z.string().trim().min(2).max(150),
}).strict();
const officeSelect = {
  officeId: true, officeCode: true, officeName: true,
  _count: { select: { programs: { where: { status: { not: "ARCHIVED" } } }, staff: { where: { archivedAt: null, isActive: true } } } },
};
const admin = authorizeRoles("SYSTEM_ADMIN");

routes.use(authenticateScopedStaff);
routes.get("/workspace", authorizeRoles(...OFFICE_STAFF_ROLES), asyncHandler(async (req, res) => {
  const office = await prisma.office.findUnique({ where: { officeId: req.staffUser.officeId }, select: officeSelect });
  if (!office) throw new AppError(404, "OFFICE_NOT_FOUND", "Your assigned office is unavailable.");
  res.json({ success: true, data: { office } });
}));
routes.get("/", admin, asyncHandler(async (_req, res) => {
  const offices = await prisma.office.findMany({ select: officeSelect, orderBy: [{ officeName: "asc" }, { officeId: "asc" }] });
  res.json({ success: true, data: { offices } });
}));

const saveOffice = asyncHandler(async (req, res) => {
  const officeId = req.validatedParams?.officeId;
  const { office, nameChanged } = await prisma.$transaction(async tx => {
    const previous = officeId ? await tx.office.findUnique({ where: { officeId }, select: officeSelect }) : null;
    if (officeId && !previous) throw new AppError(404, "OFFICE_NOT_FOUND", "Office was not found.");
    const data = req.validatedBody;
    if (previous?.officeName === data.officeName && previous.officeCode === data.officeCode) return { office: previous };
    const saved = previous
      ? await tx.office.update({ where: { officeId }, data, select: officeSelect })
      : await tx.office.create({ data, select: officeSelect });
    await tx.auditLog.create({ data: {
      userId: req.auth.userId, action: previous ? "OFFICE_UPDATED" : "OFFICE_CREATED",
      entityAffected: "OFFICE", recordId: saved.officeId, ipAddress: clientIpAddress(req),
      details: { officeCode: saved.officeCode, officeName: saved.officeName },
    } });
    return { office: saved, nameChanged: Boolean(previous && previous.officeName !== saved.officeName) };
  }, { isolationLevel: "Serializable" }).catch(error => {
    if (error.code === "P2002") throw new AppError(409, "OFFICE_CODE_IN_USE", "That office code is already in use.");
    if (error.code === "P2034") throw new AppError(409, "OFFICE_CHANGED", "Office records changed. Refresh and try again.");
    throw error;
  });
  if (nameChanged) await publishProgramRefresh({ program: { officeId } });
  res.status(officeId ? 200 : 201).json({ success: true, data: { office } });
});
routes.post("/", admin, validateBody(officeInput), saveOffice);
routes.patch("/:officeId", admin, validateParams(officeIdSchema), validateBody(officeInput), saveOffice);
routes.patch("/programs/:programId/owner", admin, validateParams(programIdSchema), validateBody(officeIdSchema.strict()), asyncHandler(async (req, res) => {
  const { programId } = req.validatedParams;
  const { officeId } = req.validatedBody;
  const { office, changed } = await prisma.$transaction(async tx => {
    const [program, office] = await Promise.all([
      tx.program.findUnique({ where: { programId }, select: { officeId: true, status: true, _count: { select: { enrollments: true, distributions: true } } } }),
      tx.office.findUnique({ where: { officeId }, select: officeSelect }),
    ]);
    if (!program) throw new AppError(404, "PROGRAM_NOT_FOUND", "Program was not found.");
    if (!office) throw new AppError(404, "OFFICE_NOT_FOUND", "Office was not found.");
    if (program.officeId === officeId) return { office };
    if (program.status === "ARCHIVED" || (program.officeId && (program.status !== "DRAFT" || program._count.enrollments || program._count.distributions))) {
      throw new AppError(409, "PROGRAM_OFFICE_LOCKED", "An assigned office can be changed while the program is a draft with no applications or distribution events.");
    }
    await tx.program.update({ where: { programId }, data: { officeId } });
    await tx.auditLog.create({ data: {
      userId: req.auth.userId, action: "PROGRAM_OFFICE_ASSIGNED", entityAffected: "PROGRAM",
      recordId: programId, programId, ipAddress: clientIpAddress(req),
      details: { previousOfficeId: program.officeId, officeId, officeName: office.officeName },
    } });
    return { office, changed: true };
  }, { isolationLevel: "Serializable" }).catch(error => {
    if (error.code === "P2034") throw new AppError(409, "PROGRAM_OFFICE_CHANGED", "Program ownership changed. Refresh and try again.");
    throw error;
  });
  if (changed) await publishProgramRefresh({ programId });
  res.json({ success: true, data: { office } });
}));
export default routes;
