import { Router } from "express";
import { authenticateStaff, authenticateScopedStaff } from "../../middleware/authenticate.js";
import { authorizeRoles } from "../../middleware/authorize.js";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate.js";
import {
  approveEnrollment,
  getEnrollment,
  listEnrollments,
  rejectEnrollment,
  requestEnrollmentCorrection,
  resubmitEnrollment,
  startEnrollmentReview,
  submitEnrollment,
} from "./enrollment.controller.js";
import {
  enrollmentApprovalSchema,
  enrollmentDecisionSchema,
  enrollmentIdSchema,
  enrollmentListQuerySchema,
  programEnrollmentParamsSchema,
  submitEnrollmentSchema,
} from "./enrollment.schemas.js";
import {
  ENROLLMENT_READ_ROLES,
  ENROLLMENT_APPROVAL_ROLES,
  ENROLLMENT_TRIAGE_ROLES,
  ENROLLMENT_SUBMIT_ROLES,
} from "./enrollment.policy.js";
import { downloadOfficeEvidence, officeEvidenceParams, reviewOfficeEvidence } from "./officeEvidence.controller.js";
import { beneficiaryDocumentReviewSchema } from "../documents/beneficiaryDocument.schemas.js";

export const programEnrollmentRoutes = Router({ mergeParams: true });
programEnrollmentRoutes.use(authenticateStaff, authorizeRoles(...ENROLLMENT_SUBMIT_ROLES));
programEnrollmentRoutes.post(
  "/",
  validateParams(programEnrollmentParamsSchema),
  validateBody(submitEnrollmentSchema),
  submitEnrollment,
);

const enrollmentRoutes = Router();
enrollmentRoutes.use(authenticateScopedStaff);
enrollmentRoutes.get(
  "/",
  authorizeRoles(...ENROLLMENT_READ_ROLES),
  validateQuery(enrollmentListQuerySchema),
  listEnrollments,
);
enrollmentRoutes.get(
  "/:enrollmentId",
  authorizeRoles(...ENROLLMENT_READ_ROLES),
  validateParams(enrollmentIdSchema),
  getEnrollment,
);
enrollmentRoutes.post(
  "/:enrollmentId/start-review",
  authorizeRoles(...ENROLLMENT_TRIAGE_ROLES),
  validateParams(enrollmentIdSchema),
  startEnrollmentReview,
);
enrollmentRoutes.post(
  "/:enrollmentId/request-correction",
  authorizeRoles(...ENROLLMENT_TRIAGE_ROLES),
  validateParams(enrollmentIdSchema),
  validateBody(enrollmentDecisionSchema),
  requestEnrollmentCorrection,
);
enrollmentRoutes.post(
  "/:enrollmentId/approve",
  authorizeRoles(...ENROLLMENT_APPROVAL_ROLES),
  validateParams(enrollmentIdSchema),
  validateBody(enrollmentApprovalSchema),
  approveEnrollment,
);
enrollmentRoutes.post(
  "/:enrollmentId/reject",
  authorizeRoles(...ENROLLMENT_APPROVAL_ROLES),
  validateParams(enrollmentIdSchema),
  validateBody(enrollmentDecisionSchema),
  rejectEnrollment,
);
enrollmentRoutes.get("/:enrollmentId/documents/:documentId/download", authorizeRoles("SYSTEM_ADMIN", "PROGRAM_OFFICER", "PROGRAM_APPROVER"), validateParams(officeEvidenceParams), downloadOfficeEvidence);
enrollmentRoutes.post("/:enrollmentId/documents/:documentId/review", authorizeRoles("SYSTEM_ADMIN", "PROGRAM_OFFICER"), validateParams(officeEvidenceParams), validateBody(beneficiaryDocumentReviewSchema), reviewOfficeEvidence);
enrollmentRoutes.post(
  "/:enrollmentId/resubmit",
  authorizeRoles(...ENROLLMENT_SUBMIT_ROLES),
  validateParams(enrollmentIdSchema),
  resubmitEnrollment,
);

export default enrollmentRoutes;
