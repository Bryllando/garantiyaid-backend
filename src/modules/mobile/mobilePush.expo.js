import { env } from "../../config/env.js";

// Expo Push Service (https://docs.expo.dev/push-notifications/sending-notifications/).
const SEND_URL = "https://exp.host/--/api/v2/push/send";
const RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";
export const EXPO_MAX_MESSAGES = 100;
export const EXPO_MAX_RECEIPTS = 1000;

export class PushProviderError extends Error {
  constructor(code, retryable) {
    super("The push provider request failed.");
    this.name = "PushProviderError";
    this.code = code;
    this.retryable = retryable;
  }
}

// Provider messages can echo device tokens. Only short, known-shaped codes ever leave this module.
function providerCode(value, fallback) {
  return typeof value === "string" && /^[A-Za-z_]{3,40}$/.test(value) ? value : fallback;
}

async function post(url, body, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.mobilePushTimeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(env.mobilePushExpoAccessToken ? { Authorization: `Bearer ${env.mobilePushExpoAccessToken}` } : {}),
      },
      body: JSON.stringify(body),
    });
    // Keep the deadline active until the body is consumed, not just until headers arrive.
    if (response.status === 429 || response.status >= 500) throw new PushProviderError(`PUSH_PROVIDER_HTTP_${response.status}`, true);
    let payload;
    try { payload = await response.json(); } catch (error) {
      if (controller.signal.aborted) throw error;
      payload = null;
    }
    if (!response.ok || !payload || !("data" in payload)) {
      const code = providerCode(payload?.errors?.[0]?.code, `HTTP_${response.status}`);
      throw new PushProviderError(`PUSH_PROVIDER_${code}`.slice(0, 50), false);
    }
    return payload.data;
  } catch (error) {
    if (error instanceof PushProviderError) throw error;
    // A timeout may happen after Expo accepted the batch, so it is not retried (no duplicate alerts).
    const timedOut = controller.signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError";
    throw new PushProviderError(timedOut ? "PUSH_PROVIDER_TIMEOUT" : "PUSH_PROVIDER_UNREACHABLE", !timedOut);
  } finally {
    clearTimeout(timer);
  }
}

export async function sendExpoPushMessages(messages, { fetchImpl = fetch } = {}) {
  if (messages.length > EXPO_MAX_MESSAGES) throw new RangeError("Expo accepts at most 100 messages per request.");
  const tickets = await post(SEND_URL, messages, fetchImpl);
  if (!Array.isArray(tickets) || tickets.length !== messages.length) {
    throw new PushProviderError("PUSH_PROVIDER_INVALID_RESPONSE", false);
  }
  return tickets.map((ticket) => ticket?.status === "ok" && typeof ticket.id === "string"
    ? { ok: true, ticketId: ticket.id.slice(0, 100) }
    : { ok: false, errorCode: providerCode(ticket?.details?.error, "PushTicketError") });
}

export async function getExpoPushReceipts(ticketIds, { fetchImpl = fetch } = {}) {
  if (ticketIds.length > EXPO_MAX_RECEIPTS) throw new RangeError("Expo accepts at most 1000 receipt IDs per request.");
  const data = await post(RECEIPTS_URL, { ids: ticketIds }, fetchImpl);
  const receipts = new Map();
  for (const id of ticketIds) {
    const receipt = data?.[id];
    if (!receipt) continue;
    receipts.set(id, receipt.status === "ok"
      ? { ok: true }
      : { ok: false, errorCode: providerCode(receipt.details?.error, "PushReceiptError") });
  }
  return receipts;
}
