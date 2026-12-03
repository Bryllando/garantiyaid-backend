const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * SimGate answers 200/202 as soon as its cloud takes a text; the gateway phone sends it afterwards. A phone that is
 * reconnecting gets the text queued, and the text expires unsent after 10 minutes if the phone stays away, so a
 * beneficiary waits for a code that never comes. Ask SimGate what the phone did for a few seconds:
 * - accepted, or handed to the phone (dispatching): sent;
 * - failed or expired, or still waiting for the phone when the time is up: not sent (the app says the office's SMS
 *   service is not working and offers a retry after one minute);
 * - the status cannot be read: keep the old behaviour and treat the text as sent.
 * Every outcome is logged without the number or the code, so staff can see in the logs why codes do not arrive.
 */
export async function confirmSimgateOtp(provider, sent, { timeoutMs, intervalMs = 1_000, sleep = sleepFor, log = (entry) => console.info(entry), now = () => performance.now() } = {}) {
  const started = now();
  let last = null;
  for (let remaining = timeoutMs; remaining > 0; remaining = timeoutMs - (now() - started)) {
    last = await provider.status(sent.providerReference, { remainingMs: Math.ceil(remaining) }) ?? last;
    if (last && last.status !== "queued") break;
    const wait = Math.min(intervalMs, timeoutMs - (now() - started));
    if (wait > 0) await sleep(wait);
  }
  const status = last?.status ?? "unknown";
  const delivered = status === "accepted" || status === "dispatching" || status === "unknown";
  log({ event: "MOBILE_OTP_SMS", provider: "SIMGATE", messageId: sent.providerReference, queuedAtSend: sent.queued === true,
    status, errorCode: last?.errorCode ?? null, delivered, waitedMs: Math.round(now() - started) });
  return delivered;
}
