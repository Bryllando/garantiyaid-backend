import { Router } from "express";
import prisma from "../../lib/prisma.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { chatbotRateLimiter } from "../../middleware/rateLimit.js";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate.js";
import {
  createChatbotSession, endChatbotSession, escalateChatbotSession, getChatbotSession,
  listChatbotMessages, submitChatbotMessage,
} from "./chatbot.controller.js";
import {
  chatbotEscalateSchema, chatbotMessageListQuerySchema, chatbotMessageSchema, chatbotSessionParamsSchema,
  createChatbotSessionSchema, endChatbotSessionSchema,
} from "./chatbot.schemas.js";

const routes = Router();
const own = req => ({ mobileAccountId: req.mobileSession.accountId, mobileHiddenAt: null });

routes.get("/sessions", asyncHandler(async (req, res) => {
  const sessions = await prisma.chatbotSession.findMany({
    where: { ...own(req), retentionUntil: { gt: new Date() } },
    select: { sessionId: true, startedAt: true },
    orderBy: [{ startedAt: "desc" }, { sessionId: "desc" }], take: 10,
  });
  res.json({ success: true, data: { sessions: sessions.reverse() } });
}));
routes.delete("/sessions", chatbotRateLimiter, asyncHandler(async (req, res) => {
  await prisma.chatbotSession.updateMany({ where: own(req), data: { mobileHiddenAt: new Date() } });
  res.status(204).end();
}));
routes.post("/sessions", chatbotRateLimiter, validateBody(createChatbotSessionSchema), createChatbotSession);
routes.get("/sessions/:sessionId", chatbotRateLimiter, validateParams(chatbotSessionParamsSchema), getChatbotSession);
routes.get("/sessions/:sessionId/messages", chatbotRateLimiter, validateParams(chatbotSessionParamsSchema),
  validateQuery(chatbotMessageListQuerySchema), listChatbotMessages);
routes.post("/sessions/:sessionId/messages", chatbotRateLimiter, validateParams(chatbotSessionParamsSchema),
  validateBody(chatbotMessageSchema), submitChatbotMessage);
routes.post("/sessions/:sessionId/escalate", chatbotRateLimiter, validateParams(chatbotSessionParamsSchema),
  validateBody(chatbotEscalateSchema), escalateChatbotSession);
routes.post("/sessions/:sessionId/end", chatbotRateLimiter, validateParams(chatbotSessionParamsSchema),
  validateBody(endChatbotSessionSchema), endChatbotSession);

export default routes;
