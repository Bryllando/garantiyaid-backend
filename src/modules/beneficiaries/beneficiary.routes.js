import { Router } from "express";
import beneficiaryImportRoutes from "./beneficiaryImport.routes.js";
import { authenticateStaff } from "../../middleware/authenticate.js";
import { authorizeRoles } from "../../middleware/authorize.js";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate.js";
import { biometricRateLimiter } from "../../middleware/rateLimit.js";
import {
  archiveBeneficiary,
  createBeneficiary,
  deleteBeneficiary,
  getBeneficiary,
  getBeneficiaryDeletionPreview,
  listBeneficiaries,
  recordBiometricConsent,
  restoreBeneficiary,
  updateBeneficiary,
} from "./beneficiary.controller.js";
import {
  beneficiaryIdSchema,
  beneficiaryDeletionSchema,
  beneficiaryLifecycleReasonSchema,
  beneficiaryListQuerySchema,
  createBeneficiarySchema,
  createBiometricConsentSchema,
  updateBeneficiarySchema,
} from "./beneficiary.schemas.js";
import {
  BENEFICIARY_CREATE_ROLES,
  BENEFICIARY_READ_ROLES,
  BENEFICIARY_UPDATE_ROLES,
  BIOMETRIC_CONSENT_RECORD_ROLES,
} from "./beneficiary.policy.js";
import {
  deleteBiometricProfile,
  enrollBiometricProfile,
  getBiometricStatus,
  listBiometricConsents,
  reenrollBiometricProfile,
  revokeBiometricConsent,
} from "../biometrics/biometric.controller.js";
import {
  BIOMETRIC_CONSENT_MANAGE_ROLES,
  BIOMETRIC_DELETE_ROLES,
  BIOMETRIC_ENROLL_ROLES,
  BIOMETRIC_REENROLL_ROLES,
  BIOMETRIC_READ_ROLES,
} from "../biometrics/biometric.policy.js";
import {
  biometricConsentListQuerySchema,
  biometricConsentParamsSchema,
  biometricEnrollmentSchema,
} from "../biometrics/biometric.schemas.js";
import { uploadBiometricCapture } from "../biometrics/biometric.upload.js";
import { getMobileFaceReview, requestMobileFaceSetup } from "../biometrics/mobileFaceReview.controller.js";

const beneficiaryRoutes = Router();

beneficiaryRoutes.use(authenticateStaff);
beneficiaryRoutes.use("/import", beneficiaryImportRoutes);
beneficiaryRoutes.get(
  "/",
  authorizeRoles(...BENEFICIARY_READ_ROLES),
  validateQuery(beneficiaryListQuerySchema),
  listBeneficiaries,
);
beneficiaryRoutes.post(
  "/",
  authorizeRoles(...BENEFICIARY_CREATE_ROLES),
  validateBody(createBeneficiarySchema),
  createBeneficiary,
);
beneficiaryRoutes.get(
  "/:beneficiaryId",
  authorizeRoles(...BENEFICIARY_READ_ROLES),
  validateParams(beneficiaryIdSchema),
  getBeneficiary,
);
beneficiaryRoutes.patch(
  "/:beneficiaryId",
  authorizeRoles(...BENEFICIARY_UPDATE_ROLES),
  validateParams(beneficiaryIdSchema),
  validateBody(updateBeneficiarySchema),
  updateBeneficiary,
);
beneficiaryRoutes.post(
  "/:beneficiaryId/archive",
  authorizeRoles("SYSTEM_ADMIN"),
  validateParams(beneficiaryIdSchema),
  validateBody(beneficiaryLifecycleReasonSchema),
  archiveBeneficiary,
);
beneficiaryRoutes.post(
  "/:beneficiaryId/restore",
  authorizeRoles("SYSTEM_ADMIN"),
  validateParams(beneficiaryIdSchema),
  validateBody(beneficiaryLifecycleReasonSchema),
  restoreBeneficiary,
);
beneficiaryRoutes.get(
  "/:beneficiaryId/permanent-deletion",
  authorizeRoles("SYSTEM_ADMIN"),
  validateParams(beneficiaryIdSchema),
  getBeneficiaryDeletionPreview,
);
beneficiaryRoutes.delete(
  "/:beneficiaryId",
  authorizeRoles("SYSTEM_ADMIN"),
  validateParams(beneficiaryIdSchema),
  validateBody(beneficiaryDeletionSchema),
  deleteBeneficiary,
);
beneficiaryRoutes.post(
  "/:beneficiaryId/biometric-consents",
  authorizeRoles(...BIOMETRIC_CONSENT_RECORD_ROLES),
  validateParams(beneficiaryIdSchema),
  validateBody(createBiometricConsentSchema),
  recordBiometricConsent,
);
beneficiaryRoutes.get(
  "/:beneficiaryId/biometric-consents",
  authorizeRoles(...BIOMETRIC_READ_ROLES),
  validateParams(beneficiaryIdSchema),
  validateQuery(biometricConsentListQuerySchema),
  listBiometricConsents,
);
beneficiaryRoutes.post(
  "/:beneficiaryId/biometric-consents/:consentId/revoke",
  authorizeRoles(...BIOMETRIC_CONSENT_MANAGE_ROLES),
  biometricRateLimiter,
  validateParams(biometricConsentParamsSchema),
  revokeBiometricConsent,
);
beneficiaryRoutes.get(
  "/:beneficiaryId/biometrics/status",
  authorizeRoles(...BIOMETRIC_READ_ROLES),
  validateParams(beneficiaryIdSchema),
  getBiometricStatus,
);
beneficiaryRoutes.get("/:beneficiaryId/biometrics/mobile-face", authorizeRoles(...BIOMETRIC_READ_ROLES),
  validateParams(beneficiaryIdSchema), getMobileFaceReview);
beneficiaryRoutes.post("/:beneficiaryId/biometrics/mobile-face/reminder", authorizeRoles(...BIOMETRIC_READ_ROLES),
  biometricRateLimiter, validateParams(beneficiaryIdSchema), requestMobileFaceSetup);
beneficiaryRoutes.post(
  "/:beneficiaryId/biometrics/enroll",
  authorizeRoles(...BIOMETRIC_ENROLL_ROLES),
  biometricRateLimiter,
  validateParams(beneficiaryIdSchema),
  uploadBiometricCapture,
  validateBody(biometricEnrollmentSchema),
  enrollBiometricProfile,
);
beneficiaryRoutes.post(
  "/:beneficiaryId/biometrics/re-enroll",
  authorizeRoles(...BIOMETRIC_REENROLL_ROLES),
  biometricRateLimiter,
  validateParams(beneficiaryIdSchema),
  uploadBiometricCapture,
  validateBody(biometricEnrollmentSchema),
  reenrollBiometricProfile,
);
beneficiaryRoutes.delete(
  "/:beneficiaryId/biometrics",
  authorizeRoles(...BIOMETRIC_DELETE_ROLES),
  biometricRateLimiter,
  validateParams(beneficiaryIdSchema),
  deleteBiometricProfile,
);

export default beneficiaryRoutes;
