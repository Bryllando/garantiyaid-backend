import { Router } from "express";
import { authenticateScopedStaff as authenticateStaff } from "../../middleware/authenticate.js";
import { authorizeRoles } from "../../middleware/authorize.js";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate.js";
import {
  activateProgram,
  addProgramFunding,
  archiveProgram,
  cancelProgram,
  closeProgram,
  createCriterion,
  createProgram,
  deleteCriterion,
  getProgram,
  getProgramEligibilityPreview,
  listPrograms,
  restoreProgram,
  updateCriterion,
  updateProgram,
  updateProgramIntake,
} from "./program.controller.js";
import {
  createProgramCriterionSchema,
  createProgramSchema,
  programEligibilityPreviewQuerySchema,
  programCriterionParamsSchema,
  programIdSchema,
  programFundingSchema,
  programIntakeSchema,
  programLifecycleSchema,
  programListQuerySchema,
  updateProgramCriterionSchema,
  updateProgramSchema,
} from "./program.schemas.js";
import { PROGRAM_MANAGE_ROLES, PROGRAM_READ_ROLES } from "./program.policy.js";

import programImportRoutes from "./programImport.routes.js";

const programRoutes = Router();

programRoutes.use(authenticateStaff);
programRoutes.use("/import", programImportRoutes);
programRoutes.get(
  "/",
  authorizeRoles(...PROGRAM_READ_ROLES),
  validateQuery(programListQuerySchema),
  listPrograms,
);
programRoutes.post(
  "/",
  authorizeRoles(...PROGRAM_MANAGE_ROLES),
  validateBody(createProgramSchema),
  createProgram,
);
programRoutes.get(
  "/:programId",
  authorizeRoles(...PROGRAM_READ_ROLES),
  validateParams(programIdSchema),
  getProgram,
);
programRoutes.get(
  "/:programId/eligibility-preview",
  authorizeRoles(...PROGRAM_MANAGE_ROLES),
  validateParams(programIdSchema),
  validateQuery(programEligibilityPreviewQuerySchema),
  getProgramEligibilityPreview,
);
programRoutes.patch(
  "/:programId",
  authorizeRoles(...PROGRAM_MANAGE_ROLES),
  validateParams(programIdSchema),
  validateBody(updateProgramSchema),
  updateProgram,
);
programRoutes.post(
  "/:programId/activate",
  authorizeRoles(...PROGRAM_MANAGE_ROLES),
  validateParams(programIdSchema),
  activateProgram,
);
programRoutes.post(
  "/:programId/close",
  authorizeRoles(...PROGRAM_MANAGE_ROLES),
  validateParams(programIdSchema),
  closeProgram,
);
programRoutes.post(
  "/:programId/cancel",
  authorizeRoles(...PROGRAM_MANAGE_ROLES),
  validateParams(programIdSchema),
  cancelProgram,
);
programRoutes.post("/:programId/funding", authorizeRoles(...PROGRAM_MANAGE_ROLES), validateParams(programIdSchema), validateBody(programFundingSchema), addProgramFunding);
programRoutes.patch("/:programId/intake", authorizeRoles(...PROGRAM_MANAGE_ROLES), validateParams(programIdSchema), validateBody(programIntakeSchema), updateProgramIntake);
programRoutes.post("/:programId/archive", authorizeRoles("SYSTEM_ADMIN"), validateParams(programIdSchema), validateBody(programLifecycleSchema), archiveProgram);
programRoutes.post("/:programId/restore", authorizeRoles("SYSTEM_ADMIN"), validateParams(programIdSchema), validateBody(programLifecycleSchema), restoreProgram);
programRoutes.post(
  "/:programId/criteria",
  authorizeRoles(...PROGRAM_MANAGE_ROLES),
  validateParams(programIdSchema),
  validateBody(createProgramCriterionSchema),
  createCriterion,
);
programRoutes.patch(
  "/:programId/criteria/:criterionId",
  authorizeRoles(...PROGRAM_MANAGE_ROLES),
  validateParams(programCriterionParamsSchema),
  validateBody(updateProgramCriterionSchema),
  updateCriterion,
);
programRoutes.delete(
  "/:programId/criteria/:criterionId",
  authorizeRoles(...PROGRAM_MANAGE_ROLES),
  validateParams(programCriterionParamsSchema),
  deleteCriterion,
);

export default programRoutes;
