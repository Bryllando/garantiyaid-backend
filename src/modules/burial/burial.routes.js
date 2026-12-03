import { Router } from 'express';
import { authenticateStaff } from '../../middleware/authenticate.js';
import { authorizeRoles } from '../../middleware/authorize.js';
import { validateBody, validateParams, validateQuery } from '../../middleware/validate.js';
import { createBurialSchema, editBurialSchema, burialIdSchema, burialListSchema, burialActionSchema } from './burial.schemas.js';
import { listBurialReferrals, getBurialReferral, listBurialOfficeOptions, mutateBurialReferral } from './burial.controller.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { burialVerificationRateLimiter } from '../../middleware/rateLimit.js';
import { verifyBurialLetter } from './burialApplicant.service.js';

const routes = Router();
routes.get('/verify', burialVerificationRateLimiter, asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.json({ success: true, data: await verifyBurialLetter(req.query.reference, req.query.code) });
}));
routes.use(authenticateStaff, authorizeRoles('SYSTEM_ADMIN', 'DSWD_STAFF', 'BARANGAY_FACILITATOR'));
routes.get('/', validateQuery(burialListSchema), listBurialReferrals);
routes.get('/office-options', listBurialOfficeOptions);
routes.post('/', validateBody(createBurialSchema), mutateBurialReferral);
routes.get('/:referralId', validateParams(burialIdSchema), getBurialReferral);
routes.patch('/:referralId', validateParams(burialIdSchema), validateBody(editBurialSchema), mutateBurialReferral);
routes.post('/:referralId/actions', validateParams(burialIdSchema), validateBody(burialActionSchema), mutateBurialReferral);
export default routes;
