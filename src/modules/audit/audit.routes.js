import { Router } from "express";
import { authenticateScopedStaff as authenticateStaff } from "../../middleware/authenticate.js";
import { authorizeRoles } from "../../middleware/authorize.js";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate.js";
import { exportAuditLogs, getAuditLog, listAuditLogs, recordAuditFlagReview } from "./audit.controller.js";
import { reportRateLimiter } from "../../middleware/rateLimit.js";
import { AUDIT_LOG_READ_ROLES } from "./audit.policy.js";
import { auditFlagReviewSchema, auditLogIdSchema, auditLogListQuerySchema } from "./audit.schemas.js";

const auditLogRoutes = Router();

auditLogRoutes.use(authenticateStaff, authorizeRoles(...AUDIT_LOG_READ_ROLES));
auditLogRoutes.get("/", validateQuery(auditLogListQuerySchema), listAuditLogs);
auditLogRoutes.get("/export", reportRateLimiter, validateQuery(auditLogListQuerySchema), exportAuditLogs);
auditLogRoutes.get("/:auditId", validateParams(auditLogIdSchema), getAuditLog);
auditLogRoutes.post("/:auditId/review", authorizeRoles("SYSTEM_ADMIN"), validateParams(auditLogIdSchema), validateBody(auditFlagReviewSchema), recordAuditFlagReview);

export default auditLogRoutes;
