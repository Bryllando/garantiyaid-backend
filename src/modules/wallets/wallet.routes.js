import { Router } from "express";
import { z } from "zod";
import { authenticateStaff } from "../../middleware/authenticate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import { cancelLegacyPayout, listSimulatedPayouts } from "./simulatedPayout.service.js";
import { AppError } from "../../utils/AppError.js";
import { authorizeRoles } from "../../middleware/authorize.js";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate.js";
import {
  WALLET_CREATE_ROLES,
  WALLET_MANAGE_ROLES,
  WALLET_READ_ROLES,
} from "../distributions/distribution.policy.js";
import {
  createSimulatedTransfer,
  createSimulatedWallet,
  getSimulatedWallet,
  getSimulatedWalletByBeneficiary,
  getTransactionReceipt,
  listWalletTransactions,
  reverseBenefitCredit,
} from "./wallet.controller.js";
import {
  beneficiaryWalletParamsSchema,
  createWalletSchema,
  reverseBenefitCreditSchema,
  simulatedTransferSchema,
  walletParamsSchema,
  walletTransactionListQuerySchema,
  walletTransactionParamsSchema,
} from "./wallet.schemas.js";

const walletRoutes = Router();

walletRoutes.use(authenticateStaff);
walletRoutes.get("/payouts", authorizeRoles(...WALLET_READ_ROLES), validateQuery(z.object({
  distributionId: z.uuid(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  status: z.enum(["PENDING", "FAILED", "COMPLETED", "REVERSED"]).optional(),
}).strict()), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ success: true, data: await listSimulatedPayouts(req.validatedQuery) });
}));
walletRoutes.post("/payouts/:claimId/approve", authorizeRoles(...WALLET_MANAGE_ROLES), () => {
  throw new AppError(410, "GCASH_PAYOUT_RETIRED", "GCash payouts are retired. Review existing reservations in the distribution ledger.");
});
walletRoutes.post("/payouts/:claimId/cancel", authorizeRoles(...WALLET_MANAGE_ROLES),
  validateParams(z.object({ claimId: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(5).max(500) }).strict()),
  asyncHandler(async (req, res) => {
    const payout = await cancelLegacyPayout(req.validatedParams.claimId, req.auth.userId, clientIpAddress(req), req.validatedBody.reason);
    res.set("Cache-Control", "private, no-store").json({ success: true, data: { payout } });
  }));
walletRoutes.post(
  "/",
  authorizeRoles(...WALLET_CREATE_ROLES),
  validateBody(createWalletSchema),
  createSimulatedWallet,
);
walletRoutes.get(
  "/beneficiaries/:beneficiaryId",
  authorizeRoles(...WALLET_READ_ROLES),
  validateParams(beneficiaryWalletParamsSchema),
  getSimulatedWalletByBeneficiary,
);
walletRoutes.get(
  "/:walletId",
  authorizeRoles(...WALLET_READ_ROLES),
  validateParams(walletParamsSchema),
  getSimulatedWallet,
);
walletRoutes.get(
  "/:walletId/transactions",
  authorizeRoles(...WALLET_READ_ROLES),
  validateParams(walletParamsSchema),
  validateQuery(walletTransactionListQuerySchema),
  listWalletTransactions,
);
walletRoutes.post(
  "/:walletId/transfers",
  authorizeRoles(...WALLET_MANAGE_ROLES),
  validateParams(walletParamsSchema),
  validateBody(simulatedTransferSchema),
  createSimulatedTransfer,
);
walletRoutes.get(
  "/:walletId/transactions/:transactionId/receipt",
  authorizeRoles(...WALLET_READ_ROLES),
  validateParams(walletTransactionParamsSchema),
  getTransactionReceipt,
);
walletRoutes.post(
  "/:walletId/transactions/:transactionId/reverse",
  authorizeRoles(...WALLET_MANAGE_ROLES),
  validateParams(walletTransactionParamsSchema),
  validateBody(reverseBenefitCreditSchema),
  reverseBenefitCredit,
);

export default walletRoutes;
