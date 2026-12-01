import { AppError } from "../../utils/AppError.js";

// SMSGate (sms-gate.app) uses Basic auth, unlike SimGate (simgate.app).
// Keep the endpoint fixed so gateway credentials cannot be redirected elsewhere.
export const SMSGATE_MESSAGES_URL = "https://api.sms-gate.app/3rdparty/v1/messages";

export async function sendSmsGateOtp({ contactNumber, message, username, password, deviceId, timeoutMs }, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(SMSGATE_MESSAGES_URL, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
      },
      body: JSON.stringify({
        textMessage: { text: message }, phoneNumbers: [contactNumber], deviceId,
        ttl: 300, priority: 100,
      }),
    });
    if (!response.ok) throw new Error("Gateway rejected request");
    const result = await response.json();
    if (typeof result?.id !== "string" || !result.id.trim()
      || !["pending", "processed", "sent", "delivered"].includes(String(result.state).toLowerCase())) {
      throw new Error("Gateway did not confirm acceptance");
    }
    // Acceptance is not delivery. Never log/return the provider body, code or credentials.
  } catch {
    throw new AppError(503, "OTP_DELIVERY_FAILED", "The verification text could not be sent. Wait one minute, then request a new code.");
  }
}
